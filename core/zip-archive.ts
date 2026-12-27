/**
 * AntigravityBox — Zero-dependency standard ZIP packer & unpacker (Node 22 built-in `node:zlib`).
 * Implements PKZIP 2.0 (STORE/DEFLATE + IEEE CRC-32 + UTF-8 flag) with strict security hardening:
 * - Zip Slip protection (rejects `..`, `.`, backslashes, leading `/`, drive letters, UNC, control chars, symlinks)
 * - Zip Bomb protection (entry count cap, per-entry & total uncompressed byte caps, `maxOutputLength` inflate guard, ratio cap)
 * - Full structural bounds validation, local/central header cross-checks, and CRC-32 verification.
 */
import * as zlib from 'node:zlib';
import { dirname } from 'node:path';
import { mkdir, open, readFile } from 'node:fs/promises';
import { renameSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { atomicRenameWithRetry, isWindows, unlinkWithRetry } from './platform/index.js';

const LOCAL_FILE_HEADER_SIG = 0x04034b50;
const CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;
const FLAG_ENCRYPTED = 0x0001;
const FLAG_DATA_DESCRIPTOR = 0x0008;
const FLAG_UTF8 = 0x0800;
const MAX_UINT32 = 0xffffffff;
const MAX_UINT16 = 0xffff;

export type ZipSecurityErrorCode =
  | 'ZIP_SLIP'
  | 'ZIP_BOMB'
  | 'ZIP_CORRUPT'
  | 'ZIP_UNSUPPORTED'
  | 'ZIP_DUPLICATE_ENTRY';

export class ZipSecurityError extends Error {
  readonly code: ZipSecurityErrorCode;

  constructor(code: ZipSecurityErrorCode, message: string) {
    super(message);
    this.name = 'ZipSecurityError';
    this.code = code;
  }
}

export interface ZipInputEntry {
  path: string;
  data: Buffer | Uint8Array | string;
  mtime?: Date | number;
  storeOnly?: boolean;
}

export interface ZipExtractedEntry {
  path: string;
  data: Buffer;
  compressedSize: number;
  uncompressedSize: number;
  crc32: number;
  method: number;
  mtime: Date;
}

export interface ZipReadLimits {
  maxEntries?: number;
  maxTotalUncompressedBytes?: number;
  maxEntryUncompressedBytes?: number;
  maxCompressionRatio?: number;
  ratioCheckMinBytes?: number;
}

export const DEFAULT_ZIP_READ_LIMITS: Required<ZipReadLimits> = {
  maxEntries: 5_000,
  maxTotalUncompressedBytes: 1024 * 1024 * 1024, // 1 GiB
  maxEntryUncompressedBytes: 512 * 1024 * 1024,  // 512 MiB
  maxCompressionRatio: 500,
  ratioCheckMinBytes: 1024 * 1024,               // 1 MiB
};

let fallbackCrcTable: Uint32Array | null = null;

function getFallbackCrcTable(): Uint32Array {
  if (fallbackCrcTable) return fallbackCrcTable;
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  fallbackCrcTable = table;
  return table;
}

/** Compute standard IEEE 802.3 CRC-32 (unsigned 32-bit integer). */
export function computeCrc32(data: Uint8Array): number {
  const nativeCrc32 = (zlib as unknown as { crc32?: (buf: Uint8Array, value?: number) => number }).crc32;
  if (typeof nativeCrc32 === 'function') {
    return nativeCrc32(data) >>> 0;
  }
  const table = getFallbackCrcTable();
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc = (table[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const WINDOWS_RESERVED_SEGMENT_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

/**
 * Validate a ZIP archive entry path strictly against Zip Slip and cross-platform traversal attacks.
 * Rejects backslashes, leading slashes, Windows drive letters, UNC paths, `.` / `..` segments,
 * control characters, empty segments, and Windows reserved device names.
 */
export function validateZipEntryPath(rawPath: string): string {
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    throw new ZipSecurityError('ZIP_SLIP', 'ZIP 条目路径为空');
  }
  if (rawPath.length > 1024) {
    throw new ZipSecurityError('ZIP_SLIP', 'ZIP 条目路径过长');
  }
  if (/[\x00-\x1f\x7f]/.test(rawPath)) {
    throw new ZipSecurityError('ZIP_SLIP', 'ZIP 条目路径包含非法控制字符');
  }
  if (rawPath.includes('\\')) {
    throw new ZipSecurityError('ZIP_SLIP', `ZIP 条目路径包含非法反斜杠: ${rawPath}`);
  }
  if (rawPath.startsWith('/') || rawPath.endsWith('/')) {
    throw new ZipSecurityError('ZIP_SLIP', `ZIP 条目路径不能以斜杠开头或结尾: ${rawPath}`);
  }
  if (/^[a-zA-Z]:/.test(rawPath)) {
    throw new ZipSecurityError('ZIP_SLIP', `ZIP 条目路径包含非法盘符: ${rawPath}`);
  }
  const segments = rawPath.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      throw new ZipSecurityError('ZIP_SLIP', `ZIP 条目路径存在目录穿越或空段: ${rawPath}`);
    }
    if (seg.includes(':')) {
      throw new ZipSecurityError('ZIP_SLIP', `ZIP 条目路径包含非法冒号: ${rawPath}`);
    }
    if (WINDOWS_RESERVED_SEGMENT_RE.test(seg)) {
      throw new ZipSecurityError('ZIP_SLIP', `ZIP 条目路径包含系统保留设备名: ${rawPath}`);
    }
  }
  return rawPath;
}

function encodeDosDateTime(input?: Date | number): { dosTime: number; dosDate: number } {
  const date = input instanceof Date ? input : typeof input === 'number' && Number.isFinite(input) ? new Date(input) : new Date();
  const valid = Number.isNaN(date.getTime()) ? new Date(1980, 0, 1) : date;
  const year = Math.max(1980, Math.min(2107, valid.getFullYear()));
  const month = valid.getMonth() + 1;
  const day = valid.getDate();
  const hours = valid.getHours();
  const minutes = valid.getMinutes();
  const seconds = Math.floor(valid.getSeconds() / 2);
  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

function decodeDosDateTime(dosTime: number, dosDate: number): Date {
  const year = ((dosDate >> 9) & 0x7f) + 1980;
  const month = Math.max(1, Math.min(12, (dosDate >> 5) & 0x0f)) - 1;
  const day = Math.max(1, Math.min(31, dosDate & 0x1f));
  const hours = Math.min(23, (dosTime >> 11) & 0x1f);
  const minutes = Math.min(59, (dosTime >> 5) & 0x3f);
  const seconds = Math.min(59, (dosTime & 0x1f) * 2);
  return new Date(year, month, day, hours, minutes, seconds);
}

/** Pack entries into a standard PKZIP 2.0 Buffer (zero external dependencies). */
export function createZipBuffer(entries: readonly ZipInputEntry[]): Buffer {
  if (!Array.isArray(entries)) {
    throw new ZipSecurityError('ZIP_CORRUPT', 'ZIP 条目列表无效');
  }
  if (entries.length > MAX_UINT16) {
    throw new ZipSecurityError('ZIP_UNSUPPORTED', `ZIP 条目数量超过标准上限 (${MAX_UINT16})`);
  }

  const seenPathsLower = new Set<string>();
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const cleanPath = validateZipEntryPath(entry.path);
    const lowerKey = cleanPath.toLowerCase();
    if (seenPathsLower.has(lowerKey)) {
      throw new ZipSecurityError('ZIP_DUPLICATE_ENTRY', `ZIP 存在重复条目路径: ${cleanPath}`);
    }
    seenPathsLower.add(lowerKey);

    const rawBuf = typeof entry.data === 'string'
      ? Buffer.from(entry.data, 'utf8')
      : Buffer.isBuffer(entry.data)
        ? entry.data
        : Buffer.from(entry.data.buffer, entry.data.byteOffset, entry.data.byteLength);

    if (rawBuf.byteLength > MAX_UINT32) {
      throw new ZipSecurityError('ZIP_UNSUPPORTED', `单个条目超过标准 ZIP 4GB 上限: ${cleanPath}`);
    }

    const nameBuf = Buffer.from(cleanPath, 'utf8');
    if (nameBuf.byteLength > MAX_UINT16) {
      throw new ZipSecurityError('ZIP_SLIP', `条目路径 UTF-8 字节过长: ${cleanPath}`);
    }

    const crc = computeCrc32(rawBuf);
    const { dosTime, dosDate } = encodeDosDateTime(entry.mtime);

    let method = METHOD_STORE;
    let payload: Buffer = rawBuf;
    if (!entry.storeOnly && rawBuf.byteLength > 0) {
      const deflated = zlib.deflateRawSync(rawBuf, { level: 6 });
      if (deflated.byteLength < rawBuf.byteLength) {
        method = METHOD_DEFLATE;
        payload = deflated;
      }
    }

    if (offset > MAX_UINT32) {
      throw new ZipSecurityError('ZIP_UNSUPPORTED', 'ZIP 归档总大小超过标准 4GB 上限');
    }

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(LOCAL_FILE_HEADER_SIG, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(FLAG_UTF8, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(payload.byteLength, 18);
    localHeader.writeUInt32LE(rawBuf.byteLength, 22);
    localHeader.writeUInt16LE(nameBuf.byteLength, 26);
    localHeader.writeUInt16LE(0, 28);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(CENTRAL_DIR_HEADER_SIG, 0);
    centralHeader.writeUInt16LE(0x0014, 4); // MS-DOS / PKZIP 2.0
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(FLAG_UTF8, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(payload.byteLength, 20);
    centralHeader.writeUInt32LE(rawBuf.byteLength, 24);
    centralHeader.writeUInt16LE(nameBuf.byteLength, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    localParts.push(localHeader, nameBuf, payload);
    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.byteLength + nameBuf.byteLength + payload.byteLength;
  }

  const centralSize = centralParts.reduce((sum, part) => sum + part.byteLength, 0);
  if (offset > MAX_UINT32 || centralSize > MAX_UINT32) {
    throw new ZipSecurityError('ZIP_UNSUPPORTED', 'ZIP 归档总大小超过标准 4GB 上限');
  }

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIG, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

/** Atomically write a ZIP archive to disk (temp file + fsync + atomic rename). */
export async function writeZipFile(
  targetPath: string,
  entries: readonly ZipInputEntry[],
): Promise<{ bytes: number; entryCount: number }> {
  const zipBuf = createZipBuffer(entries);
  await mkdir(dirname(targetPath), { recursive: true, mode: 0o700 });
  const tempPath = `${targetPath}.${randomUUID()}.tmp`;
  try {
    const handle = await open(tempPath, 'wx', 0o600);
    try {
      await handle.writeFile(zipBuf);
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (isWindows()) {
      await atomicRenameWithRetry(tempPath, targetPath);
    } else {
      renameSync(tempPath, targetPath);
    }
  } finally {
    await unlinkWithRetry(tempPath).catch(() => {});
  }
  return { bytes: zipBuf.byteLength, entryCount: entries.length };
}

function findEocdOffset(buf: Buffer): number {
  if (buf.byteLength < 22) {
    throw new ZipSecurityError('ZIP_CORRUPT', 'ZIP 文件过短或已损坏');
  }
  const minOffset = Math.max(0, buf.byteLength - 22 - MAX_UINT16);
  for (let pos = buf.byteLength - 22; pos >= minOffset; pos--) {
    if (buf.readUInt32LE(pos) === EOCD_SIG) {
      const commentLen = buf.readUInt16LE(pos + 20);
      if (pos + 22 + commentLen === buf.byteLength) {
        return pos;
      }
    }
  }
  throw new ZipSecurityError('ZIP_CORRUPT', '未找到合法的 ZIP EOCD 尾记录');
}

function resolveLimits(limits?: ZipReadLimits): Required<ZipReadLimits> {
  return {
    maxEntries: Math.max(1, Math.floor(limits?.maxEntries ?? DEFAULT_ZIP_READ_LIMITS.maxEntries)),
    maxTotalUncompressedBytes: Math.max(
      1,
      Math.floor(limits?.maxTotalUncompressedBytes ?? DEFAULT_ZIP_READ_LIMITS.maxTotalUncompressedBytes),
    ),
    maxEntryUncompressedBytes: Math.max(
      1,
      Math.floor(limits?.maxEntryUncompressedBytes ?? DEFAULT_ZIP_READ_LIMITS.maxEntryUncompressedBytes),
    ),
    maxCompressionRatio: Math.max(
      1,
      Number(limits?.maxCompressionRatio ?? DEFAULT_ZIP_READ_LIMITS.maxCompressionRatio),
    ),
    ratioCheckMinBytes: Math.max(
      1,
      Math.floor(limits?.ratioCheckMinBytes ?? DEFAULT_ZIP_READ_LIMITS.ratioCheckMinBytes),
    ),
  };
}

/**
 * Parse and unpack a standard ZIP buffer with full Zip Slip, Zip Bomb, and CRC-32 verification.
 */
export function parseZipBuffer(input: Buffer | Uint8Array, limits?: ZipReadLimits): ZipExtractedEntry[] {
  const buf = Buffer.isBuffer(input)
    ? input
    : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  const resolved = resolveLimits(limits);

  const eocdOffset = findEocdOffset(buf);
  const diskNum = buf.readUInt16LE(eocdOffset + 4);
  const cdStartDisk = buf.readUInt16LE(eocdOffset + 6);
  const diskEntries = buf.readUInt16LE(eocdOffset + 8);
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  if (diskNum !== 0 || cdStartDisk !== 0 || diskEntries !== totalEntries) {
    throw new ZipSecurityError('ZIP_UNSUPPORTED', '不支持分卷 ZIP 归档');
  }
  if (totalEntries === MAX_UINT16 || cdSize === MAX_UINT32 || cdOffset === MAX_UINT32) {
    throw new ZipSecurityError('ZIP_UNSUPPORTED', '不支持 ZIP64 扩展归档');
  }
  if (totalEntries > resolved.maxEntries) {
    throw new ZipSecurityError(
      'ZIP_BOMB',
      `ZIP 条目总数 (${totalEntries}) 超过安全上限 (${resolved.maxEntries})`,
    );
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new ZipSecurityError('ZIP_CORRUPT', 'ZIP 中央目录偏移越界');
  }

  const results: ZipExtractedEntry[] = [];
  const seenPathsLower = new Set<string>();
  let cursor = cdOffset;
  let totalUncompressed = 0;

  for (let idx = 0; idx < totalEntries; idx++) {
    if (cursor + 46 > cdOffset + cdSize) {
      throw new ZipSecurityError('ZIP_CORRUPT', 'ZIP 中央目录记录截断');
    }
    if (buf.readUInt32LE(cursor) !== CENTRAL_DIR_HEADER_SIG) {
      throw new ZipSecurityError('ZIP_CORRUPT', 'ZIP 中央目录签名无效');
    }

    const versionMadeBy = buf.readUInt16LE(cursor + 4);
    const flags = buf.readUInt16LE(cursor + 8);
    const method = buf.readUInt16LE(cursor + 10);
    const dosTime = buf.readUInt16LE(cursor + 12);
    const dosDate = buf.readUInt16LE(cursor + 14);
    const expectedCrc = buf.readUInt32LE(cursor + 16);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const externalAttrs = buf.readUInt32LE(cursor + 38);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);

    const recordEnd = cursor + 46 + nameLen + extraLen + commentLen;
    if (recordEnd > cdOffset + cdSize) {
      throw new ZipSecurityError('ZIP_CORRUPT', 'ZIP 中央目录变长字段越界');
    }

    const rawName = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    cursor = recordEnd;

    if ((flags & FLAG_ENCRYPTED) !== 0) {
      throw new ZipSecurityError('ZIP_UNSUPPORTED', `不支持加密 ZIP 条目: ${rawName}`);
    }

    // Reject UNIX symlink entries embedded in ZIP archives.
    const hostOs = versionMadeBy >> 8;
    const unixMode = (externalAttrs >>> 16) & 0o170000;
    if (hostOs === 3 && unixMode === 0o120000) {
      throw new ZipSecurityError('ZIP_SLIP', `拒绝解压 ZIP 内的符号链接条目: ${rawName}`);
    }

    // Pure directory entry: still validate path traversal before skipping.
    if (rawName.endsWith('/')) {
      const stripped = rawName.slice(0, -1);
      if (stripped.length === 0) {
        throw new ZipSecurityError('ZIP_SLIP', `ZIP 条目路径无效: ${rawName}`);
      }
      validateZipEntryPath(stripped);
      continue;
    }

    const safePath = validateZipEntryPath(rawName);
    const lowerKey = safePath.toLowerCase();
    if (seenPathsLower.has(lowerKey)) {
      throw new ZipSecurityError('ZIP_DUPLICATE_ENTRY', `ZIP 包含重复条目路径: ${safePath}`);
    }
    seenPathsLower.add(lowerKey);

    if (uncompressedSize > resolved.maxEntryUncompressedBytes) {
      throw new ZipSecurityError(
        'ZIP_BOMB',
        `ZIP 条目解压体积 (${uncompressedSize}) 超过单文件上限 (${resolved.maxEntryUncompressedBytes}): ${safePath}`,
      );
    }
    if (totalUncompressed + uncompressedSize > resolved.maxTotalUncompressedBytes) {
      throw new ZipSecurityError(
        'ZIP_BOMB',
        `ZIP 累计解压总字节超过安全上限 (${resolved.maxTotalUncompressedBytes})`,
      );
    }
    if (
      method === METHOD_DEFLATE &&
      uncompressedSize >= resolved.ratioCheckMinBytes &&
      (compressedSize === 0 || uncompressedSize / compressedSize > resolved.maxCompressionRatio)
    ) {
      throw new ZipSecurityError(
        'ZIP_BOMB',
        `检测到异常高压缩比条目，疑似 Zip Bomb: ${safePath}`,
      );
    }

    if (localHeaderOffset + 30 > cdOffset) {
      throw new ZipSecurityError('ZIP_CORRUPT', `本地文件头偏移越界: ${safePath}`);
    }
    if (buf.readUInt32LE(localHeaderOffset) !== LOCAL_FILE_HEADER_SIG) {
      throw new ZipSecurityError('ZIP_CORRUPT', `本地文件头签名无效: ${safePath}`);
    }
    const localFlags = buf.readUInt16LE(localHeaderOffset + 6);
    const localMethod = buf.readUInt16LE(localHeaderOffset + 8);
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    if (dataStart > cdOffset || dataStart + compressedSize > cdOffset) {
      throw new ZipSecurityError('ZIP_CORRUPT', `条目压缩数据越界: ${safePath}`);
    }
    const localName = buf.subarray(localHeaderOffset + 30, localHeaderOffset + 30 + localNameLen).toString('utf8');
    if (localName !== rawName || localMethod !== method) {
      throw new ZipSecurityError('ZIP_CORRUPT', `本地文件头与中央目录不一致: ${safePath}`);
    }
    if ((localFlags & FLAG_DATA_DESCRIPTOR) === 0) {
      const localCrc = buf.readUInt32LE(localHeaderOffset + 14);
      const localComp = buf.readUInt32LE(localHeaderOffset + 18);
      const localUncomp = buf.readUInt32LE(localHeaderOffset + 22);
      if (localCrc !== expectedCrc || localComp !== compressedSize || localUncomp !== uncompressedSize) {
        throw new ZipSecurityError('ZIP_CORRUPT', `本地文件头元数据与中央目录不一致: ${safePath}`);
      }
    }

    const compressedSlice = buf.subarray(dataStart, dataStart + compressedSize);
    const remainingBudget = Math.min(
      resolved.maxEntryUncompressedBytes,
      resolved.maxTotalUncompressedBytes - totalUncompressed,
    );

    let extracted: Buffer;
    if (method === METHOD_STORE) {
      if (compressedSize !== uncompressedSize) {
        throw new ZipSecurityError('ZIP_CORRUPT', `STORE 条目压缩与原始长度不匹配: ${safePath}`);
      }
      if (compressedSize > remainingBudget) {
        throw new ZipSecurityError('ZIP_BOMB', `ZIP 累计解压总字节超过安全上限 (${resolved.maxTotalUncompressedBytes})`);
      }
      extracted = Buffer.from(compressedSlice);
    } else if (method === METHOD_DEFLATE) {
      try {
        extracted = zlib.inflateRawSync(compressedSlice, { maxOutputLength: remainingBudget });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code === 'ERR_BUFFER_TOO_LARGE') {
          throw new ZipSecurityError(
            'ZIP_BOMB',
            `条目实际解压体积超过安全上限 (${remainingBudget} 字节)，已拦截疑似 Zip Bomb: ${safePath}`,
          );
        }
        throw new ZipSecurityError(
          'ZIP_CORRUPT',
          `DEFLATE 解压失败 (${safePath}): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (
        extracted.byteLength >= resolved.ratioCheckMinBytes &&
        (compressedSize === 0 || extracted.byteLength / compressedSize > resolved.maxCompressionRatio)
      ) {
        throw new ZipSecurityError('ZIP_BOMB', `解压后压缩比超过安全阈值，疑似 Zip Bomb: ${safePath}`);
      }
    } else {
      throw new ZipSecurityError('ZIP_UNSUPPORTED', `不支持的 ZIP 压缩算法 (${method}): ${safePath}`);
    }

    if (extracted.byteLength !== uncompressedSize) {
      if (extracted.byteLength > uncompressedSize) {
        throw new ZipSecurityError('ZIP_BOMB', `条目实际解压体积大于声明值: ${safePath}`);
      }
      throw new ZipSecurityError('ZIP_CORRUPT', `条目实际解压体积与声明不符: ${safePath}`);
    }

    const actualCrc = computeCrc32(extracted);
    if (actualCrc !== expectedCrc) {
      throw new ZipSecurityError('ZIP_CORRUPT', `条目 CRC-32 校验失败: ${safePath}`);
    }

    totalUncompressed += extracted.byteLength;
    if (totalUncompressed > resolved.maxTotalUncompressedBytes) {
      throw new ZipSecurityError(
        'ZIP_BOMB',
        `ZIP 累计解压总字节超过安全上限 (${resolved.maxTotalUncompressedBytes})`,
      );
    }

    results.push({
      path: safePath,
      data: extracted,
      compressedSize,
      uncompressedSize,
      crc32: expectedCrc,
      method,
      mtime: decodeDosDateTime(dosTime, dosDate),
    });
  }

  return results;
}

/** Read and unpack a ZIP file from disk with strict Zip Slip / Zip Bomb protection. */
export async function readZipFile(
  zipPath: string,
  limits?: ZipReadLimits,
): Promise<ZipExtractedEntry[]> {
  const buf = await readFile(zipPath);
  return parseZipBuffer(buf, limits);
}
