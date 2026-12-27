import { createHash, randomUUID } from 'node:crypto';
import { cpSync, lstatSync, rmSync } from 'node:fs';
import { lstat, mkdir, readFile, readdir, open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { atomicJson } from './files.js';
import { bt } from './i18n.js';
import { atomicRenameWithRetry, isOwnedByCurrentUser, isWindows } from './platform/index.js';
export interface JournalMove {
    from: string;
    to: string;
    identity?: string;
    destIdentity?: string;
    size?: number;
    digest?: string;
}
interface MoveTransaction {
    phase: 'prepared' | 'committed' | 'rolled-back' | 'recovery-required';
    purpose: 'clear' | 'restore';
    moves: JournalMove[];
}
export type MaintenanceManifest = Record<string, any> & {
    transaction?: MoveTransaction;
};
export type JournalMoveFn = (from: string, to: string) => Promise<void>;

const MAX_FULL_HASH_BYTES = 4 * 1024 * 1024;
const SAMPLE_CHUNK_BYTES = 64 * 1024;
const MAX_DIR_FINGERPRINT_ENTRIES = 5000;
const WINDOWS_RETRYABLE_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

function assertNotSymlinkSync(targetPath: string, requireDirectory = false): void {
    const st = lstatSync(targetPath);
    if (st.isSymbolicLink()) {
        throw Error(bt('maintenance.journal.err.symlink'));
    }
    if (requireDirectory && !st.isDirectory()) {
        throw Error(bt('maintenance.journal.err.symlink'));
    }
}

/**
 * 优先执行同卷原子重命名；仅当内核返回 EXDEV（跨卷）时回退至
 * “拒绝符号链接的受控暂存复制 -> 目的卷同卷原子提交 -> 校验后删源”，最大限度收窄 TOCTOU 窗口。
 */
export async function movePathPreferSameVolume(
    from: string,
    to: string,
    options?: {
        renameFn?: (src: string, dest: string) => void;
        cpFn?: typeof cpSync;
        rmFn?: (
            targetPath: string,
            rmOptions: { recursive: boolean; force: boolean; maxRetries?: number; retryDelay?: number },
        ) => void;
    }
): Promise<void> {
    try {
        await atomicRenameWithRetry(from, to, {
            allowCrossDevice: false,
            ...(options?.renameFn ? { renameFn: options.renameFn } : {}),
        });
        return;
    } catch (error) {
        if ((error as NodeJS.ErrnoException | undefined)?.code !== 'EXDEV') {
            throw error;
        }
    }

    const cpFn = options?.cpFn ?? cpSync;
    const rmFn = options?.rmFn ?? rmSync;
    const win32 = isWindows();
    const maxRetries = win32 ? 8 : 0;
    const rmOpts = win32
        ? { recursive: true, force: true, maxRetries: Math.max(1, maxRetries), retryDelay: 20 }
        : { recursive: true, force: true };

    assertNotSymlinkSync(from, false);
    assertNotSymlinkSync(dirname(to), true);

    const suffix = `${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}`;
    const staging = `${to}.exdev-${suffix}.tmp`;
    const sameVolOpts = {
        allowCrossDevice: false,
        ...(options?.renameFn ? { renameFn: options.renameFn } : {}),
    };

    try {
        for (let attempt = 0; ; attempt++) {
            try {
                cpFn(from, staging, {
                    recursive: true,
                    force: true,
                    errorOnExist: true,
                    filter: (srcPath: string) => {
                        if (lstatSync(srcPath).isSymbolicLink()) {
                            throw Error(bt('maintenance.journal.err.symlink'));
                        }
                        return true;
                    },
                });
                break;
            } catch (cpErr) {
                const code = (cpErr as NodeJS.ErrnoException | undefined)?.code;
                if (attempt >= maxRetries || !code || !WINDOWS_RETRYABLE_CODES.has(code)) {
                    throw cpErr;
                }
                try { rmFn(staging, rmOpts); } catch {}
                await new Promise(r => setTimeout(r, Math.min(300, 20 * (2 ** attempt))));
            }
        }

        // 提交前再次核验源与目的父目录均未被替换为符号链接/重解析点
        assertNotSymlinkSync(from, false);
        assertNotSymlinkSync(dirname(to), true);

        let destIsDir = false;
        try {
            const destStat = lstatSync(to);
            if (destStat.isSymbolicLink()) throw Error(bt('maintenance.journal.err.symlink'));
            destIsDir = destStat.isDirectory();
        } catch (stErr) {
            if ((stErr as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') throw stErr;
        }

        if (destIsDir) {
            const backup = `${to}.exdev-bak-${suffix}.tmp`;
            await atomicRenameWithRetry(to, backup, sameVolOpts);
            try {
                await atomicRenameWithRetry(staging, to, sameVolOpts);
            } catch (commitErr) {
                try { await atomicRenameWithRetry(backup, to, sameVolOpts); } catch {}
                throw commitErr;
            }
            try { rmFn(backup, rmOpts); } catch {}
        } else {
            await atomicRenameWithRetry(staging, to, sameVolOpts);
        }
    } catch (stageErr) {
        try { rmFn(staging, rmOpts); } catch {}
        throw stageErr;
    }

    const srcRmRetries = win32 ? Math.max(3, maxRetries) : 2;
    for (let rmAttempt = 0; ; rmAttempt++) {
        try {
            assertNotSymlinkSync(from, false);
            rmFn(from, rmOpts);
            return;
        } catch (rmErr) {
            const code = (rmErr as NodeJS.ErrnoException | undefined)?.code;
            if (code === 'ENOENT') return;
            const retryable = code === 'EBUSY' || code === 'EAGAIN' || code === 'EPERM' || (win32 && code === 'EACCES');
            if (rmAttempt >= srcRmRetries || !retryable) {
                if (rmErr && typeof rmErr === 'object') {
                    (rmErr as { destCommitted?: boolean }).destCommitted = true;
                }
                throw rmErr;
            }
            await new Promise(r => setTimeout(r, Math.min(300, 20 * (2 ** rmAttempt))));
        }
    }
}

async function defaultMovePath(from: string, to: string): Promise<void> {
    await movePathPreferSameVolume(from, to);
}

async function hashFileContent(filePath: string, size: number): Promise<string> {
    const hash = createHash('sha256');
    hash.update(`file:${size}:`);
    if (size === 0) {
        return hash.digest('hex');
    }
    if (size <= MAX_FULL_HASH_BYTES) {
        hash.update(await readFile(filePath));
        return hash.digest('hex');
    }
    const fh = await open(filePath, 'r');
    try {
        const headBuf = Buffer.allocUnsafe(SAMPLE_CHUNK_BYTES);
        const headRead = await fh.read(headBuf, 0, SAMPLE_CHUNK_BYTES, 0);
        hash.update(headBuf.subarray(0, headRead.bytesRead));
        const midOffset = Math.max(0, Math.floor((size - SAMPLE_CHUNK_BYTES) / 2));
        const midBuf = Buffer.allocUnsafe(SAMPLE_CHUNK_BYTES);
        const midRead = await fh.read(midBuf, 0, SAMPLE_CHUNK_BYTES, midOffset);
        hash.update(midBuf.subarray(0, midRead.bytesRead));
        const tailOffset = Math.max(0, size - SAMPLE_CHUNK_BYTES);
        const tailBuf = Buffer.allocUnsafe(SAMPLE_CHUNK_BYTES);
        const tailRead = await fh.read(tailBuf, 0, SAMPLE_CHUNK_BYTES, tailOffset);
        hash.update(tailBuf.subarray(0, tailRead.bytesRead));
    } finally {
        await fh.close().catch(() => {});
    }
    return hash.digest('hex');
}

async function computePathFingerprint(targetPath: string): Promise<{ size: number; digest: string } | null> {
    let rootStat;
    try {
        rootStat = await lstat(targetPath);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
    }
    if (rootStat.isSymbolicLink()) {
        throw Error(bt('maintenance.journal.err.symlink'));
    }
    if (rootStat.isFile()) {
        return {
            size: rootStat.size,
            digest: await hashFileContent(targetPath, rootStat.size),
        };
    }
    if (!rootStat.isDirectory()) {
        return null;
    }
    let totalBytes = 0;
    let hashedBytes = 0;
    let count = 0;
    const entries: string[] = [];
    const walk = async (dir: string, relPrefix: string): Promise<boolean> => {
        const names = (await readdir(dir)).sort();
        for (const name of names) {
            if (++count > MAX_DIR_FINGERPRINT_ENTRIES) return false;
            const full = join(dir, name);
            const rel = relPrefix ? `${relPrefix}/${name}` : name;
            const st = await lstat(full);
            if (st.isSymbolicLink()) {
                throw Error(bt('maintenance.journal.err.symlink'));
            }
            if (st.isDirectory()) {
                entries.push(`d:${rel}`);
                const ok = await walk(full, rel);
                if (!ok) return false;
            } else if (st.isFile()) {
                totalBytes += st.size;
                let filePart = '';
                if (hashedBytes + st.size <= MAX_FULL_HASH_BYTES) {
                    hashedBytes += st.size;
                    filePart = `:${await hashFileContent(full, st.size)}`;
                }
                entries.push(`f:${rel}:${st.size}${filePart}`);
            } else {
                entries.push(`o:${rel}`);
            }
        }
        return true;
    };
    const complete = await walk(targetPath, '');
    if (!complete) return null;
    const hash = createHash('sha256');
    hash.update(`dir:${totalBytes}:${entries.length}:`);
    for (const line of entries) {
        hash.update(line).update('\n');
    }
    return { size: totalBytes, digest: hash.digest('hex') };
}

async function identity(path: string): Promise<string | null> {
    try {
        const stat = await (process.platform === 'win32' ? lstat(path, { bigint: true }) : lstat(path));
        if (stat.isSymbolicLink())
            throw Error(bt('maintenance.journal.err.symlink'));
        return `${stat.dev}:${stat.ino}`;
    }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT')
            return null;
        throw error;
    }
}
async function persistDirectories(...paths: string[]) {
    const ignoredCodes = new Set(['EINVAL', 'ENOTSUP', 'EPERM', 'EACCES', 'EISDIR', 'EBADF', 'ENOENT']);
    for (const path of new Set(paths.map(dirname))) {
        let handle;
        try {
            handle = await open(path, 'r');
            await handle.sync();
        }
        catch (error) {
            if (!ignoredCodes.has((error as NodeJS.ErrnoException).code ?? ''))
                throw error;
        }
        finally {
            await handle?.close().catch(() => {});
        }
    }
}
/** Roll back only exact objects moved by this transaction; never overwrite a regenerated path. */
export async function reconcileMoves(
    path: string,
    manifest: MaintenanceManifest,
    guard: (move: JournalMove) => Promise<void>,
    moveImpl: JournalMoveFn = defaultMovePath
): Promise<void> {
    const transaction = manifest.transaction;
    if (!transaction || ['committed', 'rolled-back'].includes(transaction.phase))
        return;
    let complete = true;
    for (const move of [...transaction.moves].reverse()) {
        try {
            await guard(move);
            const [from, to] = await Promise.all([identity(move.from), identity(move.to)]);
            if (from === move.identity && to === null)
                continue;
            if (from !== null && to !== null) {
                // 7-02: 跨盘移动已落盘目的副本但删源中途失败时，源目录根 inode 可能未变但内部已残缺。
                // 仅当源对象 identity 未变、完整内容指纹严格匹配且目的端不是本次移动副本（如移动前已有外部占位文件）时，
                // 才说明源端从未受损可安全跳过；否则必须标记 recovery-required 并保留副本。
                const fromFp = (typeof move.size === 'number' && typeof move.digest === 'string')
                    ? await computePathFingerprint(move.from)
                    : null;
                const sourceIntact = Boolean(
                    from === move.identity &&
                    fromFp &&
                    fromFp.size === move.size &&
                    fromFp.digest === move.digest
                );
                if (sourceIntact) {
                    const toFp = (typeof move.size === 'number' && typeof move.digest === 'string')
                        ? await computePathFingerprint(move.to)
                        : null;
                    const toLooksLikeOurCopy = Boolean(
                        (typeof move.destIdentity === 'string' && to === move.destIdentity) ||
                        (toFp && toFp.size === move.size && toFp.digest === move.digest)
                    );
                    if (!toLooksLikeOurCopy) {
                        continue;
                    }
                }
                complete = false;
                continue;
            }
            if (
                from !== null &&
                to === null &&
                typeof move.size === 'number' &&
                typeof move.digest === 'string'
            ) {
                const fromFp = await computePathFingerprint(move.from);
                if (fromFp && fromFp.size === move.size && fromFp.digest === move.digest) {
                    move.identity = from;
                    continue;
                }
            }
            let matchesDest = to !== null && (
                to === move.identity ||
                (typeof move.destIdentity === 'string' && to === move.destIdentity)
            );
            if (
                !matchesDest &&
                from === null &&
                to !== null &&
                move.destIdentity === undefined &&
                typeof move.size === 'number' &&
                typeof move.digest === 'string'
            ) {
                const toFp = await computePathFingerprint(move.to);
                if (toFp && toFp.size === move.size && toFp.digest === move.digest) {
                    move.destIdentity = to;
                    matchesDest = true;
                }
            }
            if (from !== null || !matchesDest) {
                complete = false;
                continue;
            }
            await mkdir(dirname(move.from), { recursive: true });
            await guard(move);
            await moveImpl(move.to, move.from);
            const restoredFromId = await identity(move.from);
            if (restoredFromId && restoredFromId !== move.identity) {
                move.identity = restoredFromId;
            }
            await persistDirectories(move.to, move.from);
        }
        catch {
            complete = false;
        }
    }
    transaction.phase = complete ? 'rolled-back' : 'recovery-required';
    await atomicJson(path, manifest);
    if (!complete)
        throw Error(bt('maintenance.journal.err.reconcile_blocked'));
}
export async function executeMoves(
    path: string,
    manifest: MaintenanceManifest,
    moves: JournalMove[],
    guard: (move: JournalMove) => Promise<void>,
    committedPatch: Record<string, unknown> = {},
    persist = atomicJson,
    moveImpl: JournalMoveFn = defaultMovePath
): Promise<void> {
    const simulated = new Map<string, string | null>();
    for (const move of moves)
        for (const targetPath of [move.from, move.to]) {
            if (!simulated.has(targetPath))
                simulated.set(targetPath, await identity(targetPath));
        }
    for (const move of moves) {
        await guard(move);
        const source = simulated.get(move.from);
        if (!source || simulated.get(move.to) !== null)
            throw Error(bt('maintenance.journal.err.path_changed_before'));
        move.identity = source;
        const fp = await computePathFingerprint(move.from);
        if (fp) {
            move.size = fp.size;
            move.digest = fp.digest;
        }
        simulated.set(move.from, null);
        simulated.set(move.to, source);
    }
    manifest.transaction = { phase: 'prepared', purpose: committedPatch.restoredAt ? 'restore' : 'clear', moves };
    // Durable write-ahead plan covers crashes after rename but before the next status write.
    await persist(path, manifest);
    try {
        for (const move of moves) {
            await guard(move);
            await mkdir(dirname(move.to), { recursive: true, mode: 0o700 });
            // 创建目的父目录后紧贴 moveImpl 前再次复核边界与身份，收窄 TOCTOU 窗口
            await guard(move);
            if (await identity(move.from) !== move.identity || await identity(move.to) !== null)
                throw Error(bt('maintenance.journal.err.path_changed_during'));
            await moveImpl(move.from, move.to);
            const movedDestId = await identity(move.to);
            if (movedDestId && movedDestId !== move.identity) {
                move.destIdentity = movedDestId;
                await persist(path, manifest);
            }
            await persistDirectories(move.from, move.to);
        }
        await persist(path, { ...manifest, ...committedPatch, transaction: { ...manifest.transaction, phase: 'committed' } });
    }
    catch (error) {
        try {
            await reconcileMoves(path, manifest, guard, moveImpl);
        }
        catch {
            throw Error(bt('maintenance.journal.err.incomplete_recovery'));
        }
        throw error;
    }
}
export async function readMaintenanceManifest(path: string): Promise<MaintenanceManifest> {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink() || !isOwnedByCurrentUser(stat))
        throw Error(bt('maintenance.journal.err.manifest_identity'));
    const manifest = JSON.parse(await readFile(path, 'utf8')) as MaintenanceManifest;
    if (manifest.transaction && (!Array.isArray(manifest.transaction.moves) || !['prepared', 'committed', 'rolled-back', 'recovery-required'].includes(manifest.transaction.phase)
        || manifest.transaction.moves.some(move =>
            typeof move.from !== 'string'
            || typeof move.to !== 'string'
            || !/^\d+:\d+$/.test(move.identity ?? '')
            || (move.destIdentity !== undefined && (typeof move.destIdentity !== 'string' || !/^\d+:\d+$/.test(move.destIdentity)))
            || (move.size !== undefined && (typeof move.size !== 'number' || !Number.isSafeInteger(move.size) || move.size < 0))
            || (move.digest !== undefined && (typeof move.digest !== 'string' || !/^[a-f0-9]{64}$/.test(move.digest)))
        )))
        throw Error(bt('maintenance.journal.err.manifest_invalid'));
    return manifest;
}
