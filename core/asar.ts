import * as nodeFs from 'node:fs';
import { createRequire } from 'node:module';
import type { FileHandle } from 'node:fs/promises';
import { bt } from './i18n.js';

const require = createRequire(import.meta.url);

/**
 * 在 Electron 运行时中通过 original-fs 绕过内置 ASAR 虚拟文件系统补丁，
 * 以便把目标应用的 app.asar 当作普通字节文件进行校验与只读解包；
 * 在纯 Node.js 环境（CLI / 单元测试）下回退到标准 node:fs。
 */
function loadRawFs(): typeof nodeFs {
  try {
    if (process.versions?.electron) {
      return require('original-fs') as typeof nodeFs;
    }
  } catch { /* 非 Electron 环境回退 node:fs */ }
  return nodeFs;
}

const rawFs = loadRawFs();

/** 查询目标 app.asar 真实文件状态（绕过 Electron ASAR 拦截）。 */
export async function statAsarFile(asarPath: string): Promise<nodeFs.Stats> {
  return rawFs.promises.stat(asarPath);
}

/** 同步检查目标 app.asar 文件是否存在且可访问（绕过 Electron ASAR 拦截）。 */
export function existsAsarFileSync(asarPath: string): boolean {
  return rawFs.existsSync(asarPath);
}

export interface AsarFileEntry {
  size?: number | string;
  offset?: number | string;
  unpacked?: boolean;
  link?: string;
  files?: Record<string, AsarFileEntry>;
}

export interface AsarHeader {
  files?: Record<string, AsarFileEntry>;
}

export interface ParsedAsarHeaderPrefix {
  headerSize: number;
  jsonSize: number;
  dataOffset: number;
}

/** Parse and validate the 16-byte ASAR preamble before reading its JSON header. */
export function parseAsarHeaderPrefix(prefix: Buffer, maxHeaderBytes = 16_000_000): ParsedAsarHeaderPrefix {
  if (prefix.length < 16) throw new Error(bt('asar.header_incomplete'));
  const sizePickleLen = prefix.readUInt32LE(0);
  const headerSize = prefix.readUInt32LE(4);
  const headerPickleLen = prefix.readUInt32LE(8);
  const jsonSize = prefix.readUInt32LE(12);
  const validPicklePrefix = sizePickleLen === 4 || (sizePickleLen === 0 && headerPickleLen === 0);
  if (
    !validPicklePrefix ||
    jsonSize <= 0 ||
    jsonSize > maxHeaderBytes ||
    headerSize < jsonSize + 8 ||
    headerSize > maxHeaderBytes + 64
  ) {
    throw new Error(bt('asar.index_invalid'));
  }
  return { headerSize, jsonSize, dataOffset: 8 + headerSize };
}

/** Validate and resolve a single ASAR file entry range within archive bounds. */
export function resolveAsarEntryRange(
  entry: AsarFileEntry | undefined,
  dataOffset: number,
  maxSize: number,
  options: { fileSize?: number; minSize?: number } = {}
): { size: number; offset: number } | null {
  if (!entry || entry.unpacked || entry.link || entry.files) return null;
  const size = Number(entry.size);
  const relOffset = Number(entry.offset);
  const minSize = options.minSize ?? 0;
  if (
    !Number.isSafeInteger(size) ||
    !Number.isSafeInteger(relOffset) ||
    size < minSize ||
    relOffset < 0 ||
    size > maxSize
  ) {
    throw new Error(bt('asar.offset_invalid'));
  }
  const offset = dataOffset + relOffset;
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(offset + size) || offset < dataOffset) {
    throw new Error(bt('asar.offset_invalid'));
  }
  if (options.fileSize !== undefined && offset + size > options.fileSize) {
    throw new Error(bt('asar.offset_invalid'));
  }
  return { size, offset };
}

function parseValidatedAsarHeaderJson(rawBytes: Buffer): AsarHeader {
  const parsed = JSON.parse(rawBytes.toString('utf8')) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(bt('asar.index_invalid'));
  }
  return parsed as AsarHeader;
}

/** Synchronously inspect ASAR header and read individual entries without loading the whole archive. */
export function openAsarSync(asarPath: string, maxHeaderBytes = 16_000_000): {
  header: AsarHeader;
  dataOffset: number;
  readEntryBuffer(entry: AsarFileEntry | undefined, maxSize: number, minSize?: number): Buffer | null;
  close(): void;
} {
  const fd = rawFs.openSync(asarPath, 'r');
  try {
    const fileStat = rawFs.fstatSync(fd);
    const prefix = Buffer.alloc(16);
    if (rawFs.readSync(fd, prefix, 0, 16, 0) !== 16) {
      throw new Error(bt('asar.header_incomplete'));
    }
    const { jsonSize, dataOffset } = parseAsarHeaderPrefix(prefix, maxHeaderBytes);
    if (16 + jsonSize > fileStat.size || dataOffset > fileStat.size) {
      throw new Error(bt('asar.index_invalid'));
    }
    const headerBytes = Buffer.alloc(jsonSize);
    if (rawFs.readSync(fd, headerBytes, 0, jsonSize, 16) !== jsonSize) {
      throw new Error(bt('asar.index_invalid'));
    }
    const header = parseValidatedAsarHeaderJson(headerBytes);
    return {
      header,
      dataOffset,
      readEntryBuffer(entry, maxSize, minSize = 1) {
        const range = resolveAsarEntryRange(entry, dataOffset, maxSize, { fileSize: fileStat.size, minSize });
        if (!range) return null;
        const buf = Buffer.alloc(range.size);
        if (rawFs.readSync(fd, buf, 0, range.size, range.offset) !== range.size) {
          return null;
        }
        return buf;
      },
      close() {
        try { rawFs.closeSync(fd); } catch {}
      },
    };
  } catch (error) {
    try { rawFs.closeSync(fd); } catch {}
    throw error;
  }
}

/** Open an ASAR archive asynchronously for header inspection and bounded range reads. */
export async function openAsarArchive(asarPath: string, maxHeaderBytes = 16_000_000): Promise<{
  header: AsarHeader;
  dataOffset: number;
  fileSize: number;
  readEntryBuffer(entry: AsarFileEntry | undefined, maxSize: number, minSize?: number): Promise<Buffer | null>;
  close(): Promise<void>;
}> {
  const handle: FileHandle = await rawFs.promises.open(asarPath, 'r');
  try {
    const stat = await handle.stat();
    const prefix = Buffer.alloc(16);
    const prefixRead = await handle.read(prefix, 0, 16, 0);
    if (prefixRead.bytesRead !== 16) {
      throw new Error(bt('asar.header_incomplete'));
    }
    const { jsonSize, dataOffset } = parseAsarHeaderPrefix(prefix, maxHeaderBytes);
    if (16 + jsonSize > stat.size || dataOffset > stat.size) {
      throw new Error(bt('asar.index_invalid'));
    }
    const headerBytes = Buffer.alloc(jsonSize);
    const headerRead = await handle.read(headerBytes, 0, jsonSize, 16);
    if (headerRead.bytesRead !== jsonSize) {
      throw new Error(bt('asar.index_invalid'));
    }
    const header = parseValidatedAsarHeaderJson(headerBytes);
    return {
      header,
      dataOffset,
      fileSize: stat.size,
      async readEntryBuffer(entry, maxSize, minSize = 0) {
        const range = resolveAsarEntryRange(entry, dataOffset, maxSize, { fileSize: stat.size, minSize });
        if (!range) return null;
        if (range.size === 0) return Buffer.alloc(0);
        const bytes = Buffer.alloc(range.size);
        const { bytesRead } = await handle.read(bytes, 0, range.size, range.offset);
        if (bytesRead !== range.size) {
          throw new Error(bt('asar.read_incomplete'));
        }
        return bytes;
      },
      async close() {
        await handle.close();
      },
    };
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}
