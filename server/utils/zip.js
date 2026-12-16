import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { ensureDir, resolveSafePath } from './fs-safe.js';

const SIG_LOCAL_FILE_HEADER = 0x04034b50;
const SIG_CENTRAL_DIR_HEADER = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const FLAG_UTF8 = 0x0800;
const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;
const MAX_ZIP_ENTRY_BYTES = 128 * 1024 * 1024;
const MAX_ZIP_TOTAL_BYTES = 512 * 1024 * 1024;

function createZipError(code, message, statusCode = 400) {
  const err = new Error(message);
  err.code = code;
  err.statusCode = statusCode;
  return err;
}

/**
 * Validate and normalize a ZIP entry name, rejecting traversal (`..`), absolute paths, and null bytes.
 */
function validateZipEntryName(rawName) {
  if (typeof rawName !== 'string' || rawName.length === 0) {
    throw createZipError('INVALID_ZIP_ENTRY', 'ZIP 条目名称不能为空');
  }
  if (rawName.includes('\0')) {
    throw createZipError('INVALID_ZIP_ENTRY', 'ZIP 条目名称包含非法空字符');
  }

  let normalized = rawName.replaceAll('\\', '/');
  while (normalized.startsWith('./')) {
    normalized = normalized.slice(2);
  }

  if (
    normalized.startsWith('/') ||
    /^[a-zA-Z]:/.test(normalized)
  ) {
    throw createZipError('PATH_TRAVERSAL', `ZIP 包含非法绝对路径：${rawName}`);
  }

  const parts = normalized.split('/');
  for (const part of parts) {
    if (part === '..') {
      throw createZipError('PATH_TRAVERSAL', `ZIP 包含非法路径穿越条目：${rawName}`);
    }
  }

  if (normalized === '' || normalized === '.') {
    throw createZipError('INVALID_ZIP_ENTRY', `ZIP 条目路径无效：${rawName}`);
  }

  return normalized;
}

function toDosDateTime(date = new Date()) {
  const year = Math.max(1980, date.getFullYear());
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);

  const dosTime = (hours << 11) | (minutes << 5) | seconds;
  const dosDate = ((year - 1980) << 9) | (month << 5) | day;
  return { dosTime, dosDate };
}

function toBufferInput(zipInput) {
  if (Buffer.isBuffer(zipInput)) {
    return zipInput;
  }
  if (zipInput instanceof Uint8Array) {
    return Buffer.from(zipInput.buffer, zipInput.byteOffset, zipInput.byteLength);
  }
  if (typeof zipInput === 'string') {
    return fs.readFileSync(zipInput);
  }
  throw createZipError('INVALID_ZIP_INPUT', 'ZIP 输入必须是 Buffer 或文件路径');
}

function findEocdOffset(buf) {
  const minOffset = Math.max(0, buf.length - 22 - 65535);
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) === SIG_EOCD) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.length) {
        return i;
      }
    }
  }
  throw createZipError('INVALID_ZIP', '无效的 ZIP 文件：未找到中央目录结束标记');
}

function readCentralDirectoryRecords(buf) {
  if (buf.length < 22) {
    throw createZipError('INVALID_ZIP', '无效的 ZIP 文件：长度过短');
  }

  const eocdOffset = findEocdOffset(buf);
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  if (cdOffset + cdSize > eocdOffset) {
    throw createZipError('INVALID_ZIP', '无效的 ZIP 文件：中央目录越界');
  }

  const records = [];
  let cursor = cdOffset;

  for (let idx = 0; idx < totalEntries; idx += 1) {
    if (cursor + 46 > cdOffset + cdSize || buf.readUInt32LE(cursor) !== SIG_CENTRAL_DIR_HEADER) {
      throw createZipError('INVALID_ZIP', '无效的 ZIP 文件：中央目录条目损坏');
    }

    const flags = buf.readUInt16LE(cursor + 8);
    const method = buf.readUInt16LE(cursor + 10);
    const crc32 = buf.readUInt32LE(cursor + 16) >>> 0;
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);

    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd + extraLen + commentLen > cdOffset + cdSize) {
      throw createZipError('INVALID_ZIP', '无效的 ZIP 文件：条目长度越界');
    }

    const rawName = buf.subarray(nameStart, nameEnd).toString('utf8');
    const isDirectory = rawName.endsWith('/');

    records.push({
      rawName,
      flags,
      method,
      crc32,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      isDirectory
    });

    cursor = nameEnd + extraLen + commentLen;
  }

  return records;
}

/**
 * Create a standard ZIP buffer from `entries` (`[{ name, data }]`).
 */
export function createZipBuffer(entries = []) {
  if (!Array.isArray(entries)) {
    throw createZipError('INVALID_ZIP_INPUT', 'entries 必须是数组');
  }

  const { dosTime, dosDate } = toDosDateTime(new Date());
  const localChunks = [];
  const cdChunks = [];
  let localOffset = 0;

  for (const entry of entries) {
    const cleanName = validateZipEntryName(entry?.name);
    const isDirectory = cleanName.endsWith('/') && (entry.data === undefined || entry.data === null);
    const nameBuf = Buffer.from(cleanName, 'utf8');

    let rawData;
    if (isDirectory) {
      rawData = Buffer.alloc(0);
    } else if (Buffer.isBuffer(entry.data)) {
      rawData = entry.data;
    } else if (entry.data instanceof Uint8Array) {
      rawData = Buffer.from(entry.data.buffer, entry.data.byteOffset, entry.data.byteLength);
    } else {
      rawData = Buffer.from(String(entry.data ?? ''), 'utf8');
    }

    const crc32 = zlib.crc32(rawData) >>> 0;
    let method = METHOD_STORE;
    let payload = rawData;

    if (!isDirectory && rawData.length > 0) {
      const deflated = zlib.deflateRawSync(rawData);
      if (deflated.length < rawData.length) {
        method = METHOD_DEFLATE;
        payload = deflated;
      }
    }

    // Local file header (30 bytes + name)
    const localHeader = Buffer.alloc(30 + nameBuf.length);
    localHeader.writeUInt32LE(SIG_LOCAL_FILE_HEADER, 0);
    localHeader.writeUInt16LE(20, 4); // version needed
    localHeader.writeUInt16LE(FLAG_UTF8, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc32, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(rawData.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra len
    nameBuf.copy(localHeader, 30);

    // Central directory header (46 bytes + name)
    const cdHeader = Buffer.alloc(46 + nameBuf.length);
    cdHeader.writeUInt32LE(SIG_CENTRAL_DIR_HEADER, 0);
    cdHeader.writeUInt16LE((3 << 8) | 20, 4); // version made by
    cdHeader.writeUInt16LE(20, 6); // version needed
    cdHeader.writeUInt16LE(FLAG_UTF8, 8);
    cdHeader.writeUInt16LE(method, 10);
    cdHeader.writeUInt16LE(dosTime, 12);
    cdHeader.writeUInt16LE(dosDate, 14);
    cdHeader.writeUInt32LE(crc32, 16);
    cdHeader.writeUInt32LE(payload.length, 20);
    cdHeader.writeUInt32LE(rawData.length, 24);
    cdHeader.writeUInt16LE(nameBuf.length, 28);
    cdHeader.writeUInt16LE(0, 30); // extra len
    cdHeader.writeUInt16LE(0, 32); // comment len
    cdHeader.writeUInt16LE(0, 34); // disk start
    cdHeader.writeUInt16LE(0, 36); // internal attrs
    cdHeader.writeUInt32LE(isDirectory ? 0x10 : 0, 38); // external attrs
    cdHeader.writeUInt32LE(localOffset, 42);
    nameBuf.copy(cdHeader, 46);

    localChunks.push(localHeader, payload);
    cdChunks.push(cdHeader);
    localOffset += localHeader.length + payload.length;
  }

  const cdBuf = Buffer.concat(cdChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(SIG_EOCD, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(localOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, cdBuf, eocd]);
}

/**
 * Parse and inflate all entries from a ZIP buffer, verifying CRC32 and blocking unsafe paths.
 */
export function parseZipBuffer(buf) {
  const zipBuf = toBufferInput(buf);
  const records = readCentralDirectoryRecords(zipBuf);
  const entries = [];
  let totalUncompressed = 0;

  for (const rec of records) {
    const cleanName = validateZipEntryName(rec.rawName);
    if (rec.uncompressedSize > MAX_ZIP_ENTRY_BYTES) {
      throw createZipError('ZIP_TOO_LARGE', `ZIP 单文件超出安全上限 (128MB)：${cleanName}`);
    }
    totalUncompressed += rec.uncompressedSize;
    if (totalUncompressed > MAX_ZIP_TOTAL_BYTES) {
      throw createZipError('ZIP_TOO_LARGE', 'ZIP 解压总体积超出安全上限 (512MB)');
    }
    const offset = rec.localHeaderOffset;

    if (offset + 30 > zipBuf.length || zipBuf.readUInt32LE(offset) !== SIG_LOCAL_FILE_HEADER) {
      throw createZipError('INVALID_ZIP', `ZIP 本地文件头损坏：${cleanName}`);
    }

    const localNameLen = zipBuf.readUInt16LE(offset + 26);
    const localExtraLen = zipBuf.readUInt16LE(offset + 28);
    const dataStart = offset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + rec.compressedSize;

    if (dataEnd > zipBuf.length) {
      throw createZipError('INVALID_ZIP', `ZIP 条目数据越界：${cleanName}`);
    }

    const compressedSlice = zipBuf.subarray(dataStart, dataEnd);
    let data;

    if (rec.method === METHOD_STORE) {
      data = Buffer.from(compressedSlice);
    } else if (rec.method === METHOD_DEFLATE) {
      data = zlib.inflateRawSync(compressedSlice, { maxOutputLength: MAX_ZIP_ENTRY_BYTES });
    } else {
      throw createZipError('UNSUPPORTED_ZIP_METHOD', `不支持的 ZIP 压缩方式 (${rec.method})：${cleanName}`);
    }

    if (data.length !== rec.uncompressedSize) {
      throw createZipError('ZIP_CORRUPT', `ZIP 条目解压长度不匹配：${cleanName}`);
    }

    const actualCrc = zlib.crc32(data) >>> 0;
    if (actualCrc !== rec.crc32) {
      throw createZipError('ZIP_CRC_MISMATCH', `ZIP 条目 CRC32 校验失败：${cleanName}`);
    }

    entries.push({
      name: cleanName,
      data,
      size: rec.uncompressedSize,
      compressedSize: rec.compressedSize,
      method: rec.method,
      crc32: rec.crc32,
      isDirectory: rec.isDirectory
    });
  }

  return entries;
}

/**
 * List metadata of entries in a ZIP buffer or file path.
 */
export function listZipEntries(zipInput) {
  const zipBuf = toBufferInput(zipInput);
  const records = readCentralDirectoryRecords(zipBuf);
  return records.map((rec) => ({
    name: rec.rawName.replaceAll('\\', '/'),
    size: rec.uncompressedSize,
    compressedSize: rec.compressedSize,
    method: rec.method,
    crc32: rec.crc32,
    isDirectory: rec.isDirectory
  }));
}

/**
 * Pack all files in `sourceDir` into a ZIP archive at `outZipPath`.
 */
export function packZip(sourceDir, outZipPath) {
  if (!fs.existsSync(sourceDir)) {
    throw createZipError('ENOENT', `打包源目录不存在：${sourceDir}`);
  }

  const root = path.resolve(sourceDir);
  const entries = [];

  function walk(currentDir) {
    const dirents = fs.readdirSync(currentDir, { withFileTypes: true });
    dirents.sort((a, b) => a.name.localeCompare(b.name));

    for (const dirent of dirents) {
      if (dirent.isSymbolicLink()) {
        continue;
      }
      const fullPath = path.join(currentDir, dirent.name);
      const relPosix = path.relative(root, fullPath).split(path.sep).join('/');

      if (dirent.isDirectory()) {
        const subEntries = fs.readdirSync(fullPath);
        if (subEntries.length === 0) {
          entries.push({ name: `${relPosix}/`, data: undefined });
        } else {
          walk(fullPath);
        }
      } else if (dirent.isFile()) {
        entries.push({
          name: relPosix,
          data: fs.readFileSync(fullPath)
        });
      }
    }
  }

  walk(root);

  const zipBuf = createZipBuffer(entries);
  ensureDir(path.dirname(outZipPath));
  fs.writeFileSync(outZipPath, zipBuf);

  return {
    outZipPath: path.resolve(outZipPath),
    entryCount: entries.length,
    sizeBytes: zipBuf.length
  };
}

/**
 * Unpack a ZIP buffer or file path into `destDir`, blocking any path traversal before writing.
 */
export function unpackZip(zipInput, destDir) {
  const parsedEntries = parseZipBuffer(toBufferInput(zipInput));
  const resolvedDest = path.resolve(destDir);

  // Pre-validate every entry target against `destDir` before touching the disk.
  const plannedWrites = parsedEntries.map((entry) => {
    const cleanRel = entry.isDirectory ? entry.name.replace(/\/+$/, '') : entry.name;
    const targetPath = resolveSafePath(resolvedDest, cleanRel);
    return { entry, targetPath };
  });

  ensureDir(resolvedDest);
  const writtenFiles = [];

  for (const { entry, targetPath } of plannedWrites) {
    if (entry.isDirectory) {
      ensureDir(targetPath);
    } else {
      ensureDir(path.dirname(targetPath));
      fs.writeFileSync(targetPath, entry.data);
      writtenFiles.push(entry.name);
    }
  }

  return {
    destDir: resolvedDest,
    files: writtenFiles
  };
}
