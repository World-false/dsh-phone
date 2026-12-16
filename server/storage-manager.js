import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ensureDir,
  getDirSizeBytes,
  readJsonSafe,
  readJsonStrict,
  removeDirSafe,
  resolveSafePath,
  writeJsonAtomic
} from './utils/fs-safe.js';

const APP_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
const MIGRATION_META_KEY = '__dshPhoneMigrationRevisions';
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype', MIGRATION_META_KEY]);

function createStorageError(code, message, statusCode = 400) {
  const err = new Error(message);
  err.code = code;
  err.statusCode = statusCode;
  return err;
}

function assertAppId(appId) {
  if (typeof appId !== 'string' || !APP_ID_PATTERN.test(appId)) {
    throw createStorageError('INVALID_APP_ID', `非法的应用 ID：${appId}`);
  }
}

function assertKvKey(key) {
  if (typeof key !== 'string' || key.length === 0 || FORBIDDEN_KEYS.has(key)) {
    throw createStorageError('INVALID_PARAMS', `非法的存储键名：${String(key)}`);
  }
}

function countFiles(dirPath) {
  if (!fs.existsSync(dirPath)) {
    return 0;
  }
  let count = 0;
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
        count += 1;
      }
    }
  }
  return count;
}

function collectCacheEntries(cacheRoot) {
  if (!fs.existsSync(cacheRoot)) {
    return [];
  }
  const results = [];
  const stack = [cacheRoot];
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
        const stat = fs.statSync(fullPath);
        results.push({
          filePath: fullPath,
          relPath: path.relative(cacheRoot, fullPath).split(path.sep).join('/'),
          size: stat.size,
          lastUsedMs: Math.max(stat.mtimeMs || 0, stat.atimeMs || 0)
        });
      }
    }
  }
  results.sort((a, b) => {
    if (a.lastUsedMs !== b.lastUsedMs) {
      return a.lastUsedMs - b.lastUsedMs;
    }
    return a.relPath.localeCompare(b.relPath);
  });
  return results;
}

function pruneEmptyParentDirs(filePath, stopRoot) {
  const resolvedRoot = path.resolve(stopRoot);
  let current = path.dirname(path.resolve(filePath));
  while (current !== resolvedRoot && current.startsWith(`${resolvedRoot}${path.sep}`)) {
    try {
      const remaining = fs.readdirSync(current);
      if (remaining.length > 0) {
        break;
      }
      fs.rmdirSync(current);
      current = path.dirname(current);
    } catch {
      break;
    }
  }
}

/**
 * Manage per-app isolated KV storage, private files, window state, and cache directories.
 */
export function createStorageManager({ dataDir } = {}) {
  if (typeof dataDir !== 'string' || dataDir.length === 0) {
    throw createStorageError('INVALID_PARAMS', 'dataDir 不能为空');
  }

  const storageBaseDir = path.join(dataDir, 'storage');
  const cacheBaseDir = path.join(dataDir, 'cache');
  const windowStatePath = path.join(dataDir, 'window-state.json');
  const appVolumesPath = path.join(dataDir, 'app-volumes.json');

  function getKvPath(appId) {
    assertAppId(appId);
    const appStorageDir = resolveSafePath(storageBaseDir, appId);
    return path.join(appStorageDir, 'kv.json');
  }

  function getFilesRoot(appId) {
    assertAppId(appId);
    return path.join(resolveSafePath(storageBaseDir, appId), 'files');
  }

  function getCacheRoot(appId) {
    assertAppId(appId);
    return resolveSafePath(cacheBaseDir, appId);
  }

  function readKvMap(appId) {
    const { exists, data: raw } = readJsonStrict(getKvPath(appId));
    const safeObj = Object.create(null);
    if (!exists) {
      return safeObj;
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw createStorageError('STORAGE_CORRUPTED', `应用 ${appId} 的存储索引结构损坏，已阻止读取以免覆盖原始数据`, 500);
    }
    for (const [k, v] of Object.entries(raw)) {
      if (k === MIGRATION_META_KEY || !FORBIDDEN_KEYS.has(k)) {
        safeObj[k] = v;
      }
    }
    return safeObj;
  }

  function listKeys(appId) {
    return Object.keys(readKvMap(appId)).filter((key) => key !== MIGRATION_META_KEY);
  }

  function migrationRevisionFor(map, key) {
    const revisions = map[MIGRATION_META_KEY];
    return typeof revisions?.[key] === 'string' ? revisions[key] : '';
  }

  function getValueWithMigrationRevision(appId, key) {
    assertKvKey(key);
    const map = readKvMap(appId);
    return { value: map[key], migrationRevision: migrationRevisionFor(map, key) };
  }

  function getValue(appId, key) {
    return getValueWithMigrationRevision(appId, key).value;
  }

  function assertMigrationRevision(map, key, options) {
    if (options?.checkMigrationRevision === true &&
        migrationRevisionFor(map, key) !== (options.expectedMigrationRevision ?? '')) {
      throw createStorageError('STORAGE_MIGRATED', '数据已在其他窗口迁移，未覆盖磁盘记录。请先导出未保存的修改，再关闭并重开应用。', 409);
    }
  }

  function setValue(appId, key, val, options) {
    assertKvKey(key);
    const map = readKvMap(appId);
    assertMigrationRevision(map, key, options);
    map[key] = val === undefined ? null : val;
    writeJsonAtomic(getKvPath(appId), { ...map });
    return { key, saved: true };
  }

  function removeValue(appId, key, options) {
    assertKvKey(key);
    const map = readKvMap(appId);
    assertMigrationRevision(map, key, options);
    const existed = Object.hasOwn(map, key);
    if (existed) {
      delete map[key];
      writeJsonAtomic(getKvPath(appId), { ...map });
    }
    return existed;
  }

  function writeMigratedValues(appId, values, protectedKey = null) {
    const map = readKvMap(appId);
    for (const [key, value] of Object.entries(values)) {
      assertKvKey(key);
      map[key] = value;
    }
    if (protectedKey && Object.hasOwn(values, protectedKey)) {
      map[MIGRATION_META_KEY] = { ...map[MIGRATION_META_KEY], [protectedKey]: crypto.randomUUID() };
    }
    writeJsonAtomic(getKvPath(appId), { ...map });
  }

  function listFiles(appId, relDir = '') {
    const filesRoot = getFilesRoot(appId);
    const targetDir = resolveSafePath(filesRoot, relDir || '.');
    if (!fs.existsSync(targetDir)) {
      return [];
    }
    const stat = fs.statSync(targetDir);
    if (!stat.isDirectory()) {
      throw createStorageError('ENOTDIR', `目标路径不是目录：${relDir}`);
    }

    const dirents = fs.readdirSync(targetDir, { withFileTypes: true });
    return dirents
      .filter((d) => !d.isSymbolicLink())
      .map((d) => {
        const fullPath = path.join(targetDir, d.name);
        const relPath = path.relative(filesRoot, fullPath).split(path.sep).join('/');
        return {
          name: d.name,
          path: relPath,
          type: d.isDirectory() ? 'dir' : 'file',
          size: d.isFile() ? fs.statSync(fullPath).size : 0
        };
      });
  }

  function readFile(appId, relPath) {
    const filesRoot = getFilesRoot(appId);
    const targetPath = resolveSafePath(filesRoot, relPath);
    if (!fs.existsSync(targetPath)) {
      throw createStorageError('ENOENT', `应用私有文件不存在：${relPath}`);
    }
    const stat = fs.statSync(targetPath);
    if (!stat.isFile()) {
      throw createStorageError('EISDIR', `目标路径不是文件：${relPath}`);
    }
    return fs.readFileSync(targetPath);
  }

  function writeFile(appId, relPath, bufOrStr) {
    const filesRoot = getFilesRoot(appId);
    const targetPath = resolveSafePath(filesRoot, relPath);
    if (targetPath === path.resolve(filesRoot)) {
      throw createStorageError('INVALID_PATH', '必须指定具体的私有文件名');
    }
    ensureDir(path.dirname(targetPath));

    let data;
    if (Buffer.isBuffer(bufOrStr)) {
      data = bufOrStr;
    } else if (bufOrStr instanceof Uint8Array) {
      data = Buffer.from(bufOrStr.buffer, bufOrStr.byteOffset, bufOrStr.byteLength);
    } else {
      data = Buffer.from(String(bufOrStr ?? ''), 'utf8');
    }

    fs.writeFileSync(targetPath, data);
    return {
      path: path.relative(filesRoot, targetPath).split(path.sep).join('/'),
      sizeBytes: data.length
    };
  }

  function deleteFile(appId, relPath) {
    const filesRoot = getFilesRoot(appId);
    const targetPath = resolveSafePath(filesRoot, relPath);
    if (targetPath === path.resolve(filesRoot)) {
      throw createStorageError('INVALID_PATH', '不能直接删除应用私有文件根目录');
    }
    if (!fs.existsSync(targetPath)) {
      return false;
    }
    fs.rmSync(targetPath, { recursive: true, force: true });
    return true;
  }

  function getAllWindowStates() {
    const raw = readJsonSafe(windowStatePath, {});
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  }

  function getWindowState(appId) {
    assertAppId(appId);
    const all = getAllWindowStates();
    return Object.hasOwn(all, appId) ? all[appId] : null;
  }

  function setWindowState(appId, state) {
    assertAppId(appId);
    if (!state || typeof state !== 'object' || Array.isArray(state)) {
      throw createStorageError('INVALID_PARAMS', '窗口状态必须是对象');
    }
    const all = getAllWindowStates();
    const prev = Object.hasOwn(all, appId) ? all[appId] : {};
    const next = {
      ...prev,
      ...state,
      updatedAt: new Date().toISOString()
    };
    all[appId] = next;
    writeJsonAtomic(windowStatePath, all);
    return next;
  }

  function getAllAppVolumes() {
    const raw = readJsonSafe(appVolumesPath, {});
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  }

  function getAppVolume(appId) {
    assertAppId(appId);
    const all = getAllAppVolumes();
    const entry = Object.hasOwn(all, appId) ? all[appId] : null;
    if (!entry || typeof entry !== 'object') {
      return { volume: 1, muted: false };
    }
    const vol = typeof entry.volume === 'number' && Number.isFinite(entry.volume)
      ? Math.min(1, Math.max(0, entry.volume))
      : 1;
    return { volume: vol, muted: Boolean(entry.muted) };
  }

  function setAppVolume(appId, patch = {}) {
    assertAppId(appId);
    const all = getAllAppVolumes();
    const current = getAppVolume(appId);
    const next = {
      volume: typeof patch.volume === 'number' && Number.isFinite(patch.volume)
        ? Math.min(1, Math.max(0, patch.volume))
        : current.volume,
      muted: typeof patch.muted === 'boolean' ? patch.muted : current.muted,
      updatedAt: new Date().toISOString(),
    };
    all[appId] = next;
    writeJsonAtomic(appVolumesPath, all);
    return { volume: next.volume, muted: next.muted };
  }

  function getCacheLimitBytes(appId, configStore) {
    const cfg = configStore?.get?.() || {};
    const mb = cfg?.perAppCacheLimitsMb?.[appId] ?? cfg?.cacheLimitMbPerApp ?? 512;
    const num = Number(mb);
    return Number.isFinite(num) && num > 0 ? Math.round(num * 1024 * 1024) : null;
  }

  function enforceCacheQuota(appId, limitBytes, { keepFilePath = null } = {}) {
    const cacheRoot = getCacheRoot(appId);
    if (typeof limitBytes !== 'number' || !Number.isFinite(limitBytes) || limitBytes < 0) {
      return { evicted: [], totalBytes: getDirSizeBytes(cacheRoot) };
    }
    const resolvedKeep = keepFilePath ? path.resolve(keepFilePath) : null;
    if (resolvedKeep && fs.existsSync(resolvedKeep)) {
      const keepSize = fs.statSync(resolvedKeep).size;
      if (keepSize > limitBytes) {
        try {
          fs.unlinkSync(resolvedKeep);
          pruneEmptyParentDirs(resolvedKeep, cacheRoot);
        } catch {
          // ignore
        }
        throw createStorageError(
          'CACHE_LIMIT_EXCEEDED',
          `缓存文件大小 (${keepSize} B) 超过单应用上限 (${limitBytes} B)`,
          400
        );
      }
    }

    const entries = collectCacheEntries(cacheRoot);
    let total = entries.reduce((sum, item) => sum + item.size, 0);
    const evicted = [];
    for (const item of entries) {
      if (total <= limitBytes) break;
      if (resolvedKeep && path.resolve(item.filePath) === resolvedKeep) continue;
      try {
        fs.unlinkSync(item.filePath);
        pruneEmptyParentDirs(item.filePath, cacheRoot);
        total -= item.size;
        evicted.push({ path: item.relPath, bytes: item.size });
      } catch {
        // Best-effort eviction
      }
    }
    return { evicted, totalBytes: total };
  }

  function getCacheStats(appId, limitBytes = null) {
    const cacheRoot = getCacheRoot(appId);
    const bytes = getDirSizeBytes(cacheRoot);
    const hasLimit = typeof limitBytes === 'number' && Number.isFinite(limitBytes) && limitBytes >= 0;
    return {
      appId,
      bytes,
      fileCount: countFiles(cacheRoot),
      limitBytes: hasLimit ? limitBytes : null,
      exceeded: hasLimit ? bytes > limitBytes : false
    };
  }

  function listAllCacheStats(perAppLimits = {}, defaultLimitBytes = null) {
    if (!fs.existsSync(cacheBaseDir)) {
      return [];
    }
    const dirents = fs.readdirSync(cacheBaseDir, { withFileTypes: true });
    const list = [];
    for (const dirent of dirents) {
      if (!dirent.isDirectory() || dirent.isSymbolicLink() || !APP_ID_PATTERN.test(dirent.name)) {
        continue;
      }
      const appId = dirent.name;
      const limit = Object.hasOwn(perAppLimits || {}, appId)
        ? perAppLimits[appId]
        : defaultLimitBytes;
      list.push(getCacheStats(appId, limit));
    }
    list.sort((a, b) => b.bytes - a.bytes || a.appId.localeCompare(b.appId));
    return list;
  }

  function writeCacheFile(appId, relPath, buf, options = {}) {
    const cacheRoot = getCacheRoot(appId);
    const targetPath = resolveSafePath(cacheRoot, relPath);
    if (targetPath === path.resolve(cacheRoot)) {
      throw createStorageError('INVALID_PATH', '必须指定具体的缓存文件名');
    }

    let data;
    if (Buffer.isBuffer(buf)) {
      data = buf;
    } else if (buf instanceof Uint8Array) {
      data = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
    } else {
      data = Buffer.from(String(buf ?? ''), 'utf8');
    }

    const limitBytes = options?.limitBytes;
    const hasLimit = typeof limitBytes === 'number' && Number.isFinite(limitBytes) && limitBytes >= 0;
    const evicted = [];

    if (hasLimit) {
      if (data.length > limitBytes) {
        throw createStorageError(
          'CACHE_LIMIT_EXCEEDED',
          `缓存文件大小 (${data.length} B) 超过单应用上限 (${limitBytes} B)`,
          400
        );
      }

      const existing = collectCacheEntries(cacheRoot).filter((item) => path.resolve(item.filePath) !== targetPath);
      let currentOtherBytes = existing.reduce((sum, item) => sum + item.size, 0);

      for (const oldest of existing) {
        if (currentOtherBytes + data.length <= limitBytes) {
          break;
        }
        try {
          fs.unlinkSync(oldest.filePath);
          pruneEmptyParentDirs(oldest.filePath, cacheRoot);
          currentOtherBytes -= oldest.size;
          evicted.push({ path: oldest.relPath, bytes: oldest.size });
        } catch {
          // Best-effort eviction.
        }
      }
    }

    ensureDir(path.dirname(targetPath));
    fs.writeFileSync(targetPath, data);
    const statsAfter = getCacheStats(appId, hasLimit ? limitBytes : null);
    return {
      path: path.relative(cacheRoot, targetPath).split(path.sep).join('/'),
      bytes: data.length,
      evicted,
      totalBytes: statsAfter.bytes
    };
  }

  function clearCache(appId) {
    const cacheRoot = getCacheRoot(appId);
    if (fs.existsSync(cacheRoot)) {
      removeDirSafe(cacheRoot, cacheBaseDir);
    }
    return { cleared: true, bytes: 0 };
  }

  function deleteAllAppData(appId) {
    assertAppId(appId);

    const appStorageDir = resolveSafePath(storageBaseDir, appId);
    if (fs.existsSync(appStorageDir)) {
      removeDirSafe(appStorageDir, storageBaseDir);
    }

    const appCacheDir = resolveSafePath(cacheBaseDir, appId);
    if (fs.existsSync(appCacheDir)) {
      removeDirSafe(appCacheDir, cacheBaseDir);
    }

    if (fs.existsSync(windowStatePath)) {
      const all = getAllWindowStates();
      if (Object.hasOwn(all, appId)) {
        delete all[appId];
        writeJsonAtomic(windowStatePath, all);
      }
    }

    if (fs.existsSync(appVolumesPath)) {
      const vols = getAllAppVolumes();
      if (Object.hasOwn(vols, appId)) {
        delete vols[appId];
        writeJsonAtomic(appVolumesPath, vols);
      }
    }

    return { deleted: true, appId };
  }

  return {
    listKeys,
    getValue,
    getValueWithMigrationRevision,
    writeMigratedValues,
    setValue,
    removeValue,
    listFiles,
    readFile,
    writeFile,
    deleteFile,
    getWindowState,
    setWindowState,
    getAllWindowStates,
    getAppVolume,
    setAppVolume,
    getAllAppVolumes,
    getCacheLimitBytes,
    enforceCacheQuota,
    getCacheStats,
    listAllCacheStats,
    writeCacheFile,
    clearCache,
    deleteAllAppData
  };
}
