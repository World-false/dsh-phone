import fs from 'node:fs';
import path from 'node:path';

/**
 * Create a standardized filesystem/path error with a machine-readable code.
 */
function createFsError(code, message, statusCode = 400) {
  const err = new Error(message);
  err.code = code;
  err.statusCode = statusCode;
  return err;
}

/**
 * Resolve `relPath` strictly inside `baseDir`.
 * Rejects null bytes, absolute paths, drive-letter prefixes, and `..` escapes.
 */
export function resolveSafePath(baseDir, relPath = '.') {
  if (typeof baseDir !== 'string' || baseDir.length === 0) {
    throw createFsError('INVALID_PATH', '无效的基础目录路径');
  }
  if (typeof relPath !== 'string') {
    throw createFsError('INVALID_PATH', '相对路径必须是字符串');
  }
  if (relPath.includes('\0')) {
    throw createFsError('INVALID_PATH', '路径包含非法空字符');
  }

  const normalizedInput = relPath.trim();
  if (
    path.isAbsolute(normalizedInput) ||
    normalizedInput.startsWith('/') ||
    normalizedInput.startsWith('\\') ||
    /^[a-zA-Z]:/.test(normalizedInput)
  ) {
    throw createFsError('PATH_TRAVERSAL', `非法绝对路径：${relPath}`);
  }

  const root = path.resolve(baseDir);
  const target = normalizedInput === '' || normalizedInput === '.'
    ? root
    : path.resolve(root, normalizedInput);

  const relative = path.relative(root, target);
  if (
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw createFsError('PATH_TRAVERSAL', `禁止越界访问目录外部：${relPath}`);
  }

  // Guard against symlink escapes when both root and target exist on disk.
  if (fs.existsSync(root) && fs.existsSync(target)) {
    const realRoot = fs.realpathSync(root);
    const realTarget = fs.realpathSync(target);
    const realRel = path.relative(realRoot, realTarget);
    if (
      realRel === '..' ||
      realRel.startsWith(`..${path.sep}`) ||
      path.isAbsolute(realRel)
    ) {
      throw createFsError('PATH_TRAVERSAL', `禁止通过软链接越界访问：${relPath}`);
    }
  }

  return target;
}

/**
 * Ensure a directory exists recursively.
 */
export function ensureDir(dirPath) {
  if (typeof dirPath !== 'string' || dirPath.length === 0) {
    throw createFsError('INVALID_PATH', '目录路径不能为空');
  }
  fs.mkdirSync(dirPath, { recursive: true });
  return dirPath;
}

/**
 * Safely read and parse a JSON file, returning `fallback` when missing or unreadable.
 */
export function readJsonSafe(filePath, fallback = null) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

/**
 * Strictly read and parse a JSON file: returns `{ exists: false, data: undefined }` if missing,
 * or throws `STORAGE_CORRUPTED` / `STORAGE_READ_ERROR` if present on disk but unreadable/invalid JSON.
 */
export function readJsonStrict(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { exists: false, data: undefined };
    }
    const readErr = new Error(`读取存储文件失败：${err?.message || filePath}`);
    readErr.code = 'STORAGE_READ_ERROR';
    readErr.statusCode = 500;
    throw readErr;
  }
  try {
    return { exists: true, data: JSON.parse(raw) };
  } catch (err) {
    const parseErr = new Error(`存储文件 JSON 已损坏：${err?.message || filePath}`);
    parseErr.code = 'STORAGE_CORRUPTED';
    parseErr.statusCode = 500;
    throw parseErr;
  }
}

/**
 * Atomically write JSON by staging a temporary file in the same directory and renaming.
 */
export function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  ensureDir(dir);

  const tmpName = `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  const tmpPath = path.join(dir, tmpName);
  const payload = `${JSON.stringify(data, null, 2)}\n`;

  try {
    fs.writeFileSync(tmpPath, payload, 'utf8');
    let lastErr = null;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        fs.renameSync(tmpPath, filePath);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (err?.code !== 'EPERM' && err?.code !== 'EBUSY' && err?.code !== 'EACCES') {
          throw err;
        }
        // Brief busy-wait fallback for transient Windows file locks.
        const waitUntil = Date.now() + 15 * (attempt + 1);
        while (Date.now() < waitUntil) {
          // spin briefly
        }
      }
    }
    if (lastErr) {
      fs.copyFileSync(tmpPath, filePath);
      fs.unlinkSync(tmpPath);
    }
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // Best-effort cleanup of temp file.
    }
    throw err;
  }
}

/**
 * Recursively remove `targetPath` only if it is strictly inside `allowedRoot` (and not `allowedRoot` itself).
 */
export function removeDirSafe(targetPath, allowedRoot) {
  if (typeof targetPath !== 'string' || typeof allowedRoot !== 'string' || !targetPath || !allowedRoot) {
    throw createFsError('INVALID_PATH', '删除目录时必须提供有效目标与允许根目录');
  }

  const root = path.resolve(allowedRoot);
  const target = path.resolve(targetPath);
  const relative = path.relative(root, target);

  if (
    relative === '' ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw createFsError('PATH_TRAVERSAL', `拒绝删除根目录或越界目录：${targetPath}`);
  }

  fs.rmSync(target, { recursive: true, force: true });
  return true;
}

/**
 * Calculate total byte size of regular files inside `dirPath`. Returns 0 if absent.
 */
export function getDirSizeBytes(dirPath) {
  if (typeof dirPath !== 'string' || !fs.existsSync(dirPath)) {
    return 0;
  }

  let total = 0;
  const stack = [dirPath];

  while (stack.length > 0) {
    const current = stack.pop();
    const entries = fs.readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile()) {
        total += fs.statSync(fullPath).size;
      }
    }
  }

  return total;
}
