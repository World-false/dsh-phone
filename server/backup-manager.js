import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as defaultZip from './utils/zip.js';
import * as defaultFsSafe from './utils/fs-safe.js';

const VALID_IMPORT_STRATEGIES = new Set(['overwrite', 'skip', 'merge']);
const VALID_APP_ID = /^[a-z][a-z0-9-]{1,39}$/;

function createBackupError(code, message, statusCode = 400) {
  const err = new Error(message);
  err.code = code;
  err.statusCode = statusCode;
  return err;
}

function collectFilesRecursive(baseDir, prefixPosix, entries) {
  if (!fs.existsSync(baseDir)) return;
  const root = path.resolve(baseDir);

  function walk(currentDir) {
    const dirents = fs.readdirSync(currentDir, { withFileTypes: true });
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    for (const dirent of dirents) {
      if (dirent.isSymbolicLink() || dirent.name.startsWith('.')) continue;
      const fullPath = path.join(currentDir, dirent.name);
      const rel = path.relative(root, fullPath).split(path.sep).join('/');
      const entryName = prefixPosix ? `${prefixPosix}/${rel}` : rel;
      if (dirent.isDirectory()) {
        walk(fullPath);
      } else if (dirent.isFile()) {
        entries.push({
          name: entryName,
          data: fs.readFileSync(fullPath),
        });
      }
    }
  }

  walk(root);
}

function deepMergeObjects(baseObj, incomingObj) {
  const base = baseObj && typeof baseObj === 'object' && !Array.isArray(baseObj) ? { ...baseObj } : {};
  const inc = incomingObj && typeof incomingObj === 'object' && !Array.isArray(incomingObj) ? incomingObj : {};
  for (const [k, v] of Object.entries(inc)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object' && !Array.isArray(base[k])) {
      base[k] = deepMergeObjects(base[k], v);
    } else if (!Object.hasOwn(base, k)) {
      base[k] = v;
    }
  }
  return base;
}

function mergeDesktopLayouts(existing, incoming) {
  const cur = existing && typeof existing === 'object' ? existing : {};
  const inc = incoming && typeof incoming === 'object' ? incoming : {};
  const order = [...new Set([...(Array.isArray(cur.order) ? cur.order : []), ...(Array.isArray(inc.order) ? inc.order : [])])];
  const recentApps = [
    ...new Set([...(Array.isArray(cur.recentApps) ? cur.recentApps : []), ...(Array.isArray(inc.recentApps) ? inc.recentApps : [])]),
  ];
  const categories = { ...(inc.categories || {}), ...(cur.categories || {}) };

  const folderMap = new Map();
  for (const f of Array.isArray(cur.folders) ? cur.folders : []) {
    if (f?.id) folderMap.set(f.id, { ...f, appIds: [...(f.appIds || [])] });
  }
  for (const f of Array.isArray(inc.folders) ? inc.folders : []) {
    if (!f?.id) continue;
    if (folderMap.has(f.id)) {
      const prev = folderMap.get(f.id);
      prev.appIds = [...new Set([...prev.appIds, ...(f.appIds || [])])];
    } else {
      folderMap.set(f.id, { ...f, appIds: [...(f.appIds || [])] });
    }
  }

  return {
    schemaVersion: 1,
    order,
    folders: Array.from(folderMap.values()),
    categories,
    recentApps,
  };
}

function classifyLegacyItem(relPosix, contentBuf) {
  const lower = relPosix.toLowerCase();
  const ext = path.extname(lower);
  let parsedJson = null;

  if (ext === '.json') {
    try {
      parsedJson = JSON.parse(contentBuf.toString('utf8'));
    } catch {
      parsedJson = null;
    }
  }

  // 1. 识别便签类数据
  if (
    lower.includes('note') ||
    lower.includes('memo') ||
    lower.includes('bianqian') ||
    (parsedJson && (Array.isArray(parsedJson.notes) || (Array.isArray(parsedJson) && parsedJson[0]?.content !== undefined)))
  ) {
    return {
      targetAppId: 'note-book',
      kind: 'notes',
      parsedJson,
      summary: parsedJson?.notes
        ? `${parsedJson.notes.length} 条便签记录`
        : Array.isArray(parsedJson)
          ? `${parsedJson.length} 条便签记录`
          : `便签文件 (${relPosix})`,
    };
  }

  // 2. 识别音乐类数据
  if (
    lower.includes('music') ||
    lower.includes('playlist') ||
    lower.includes('song') ||
    lower.includes('audio') ||
    ['.mp3', '.wav', '.flac', '.m4a', '.ogg'].includes(ext) ||
    (parsedJson && (Array.isArray(parsedJson.playlist) || Array.isArray(parsedJson.tracks) || Array.isArray(parsedJson.songs)))
  ) {
    const count =
      parsedJson?.playlist?.length ?? parsedJson?.tracks?.length ?? parsedJson?.songs?.length ?? null;
    return {
      targetAppId: 'music',
      kind: ext === '.json' ? 'playlist' : 'audio_file',
      parsedJson,
      summary: count !== null ? `${count} 首曲目/歌单配置` : `音频或歌单文件 (${relPosix})`,
    };
  }

  // 3. 识别红果/视频类数据
  if (
    lower.includes('hongguo') ||
    lower.includes('video') ||
    lower.includes('drama') ||
    lower.includes('favorites') ||
    (parsedJson && (Array.isArray(parsedJson.history) || Array.isArray(parsedJson.videos) || Array.isArray(parsedJson.favorites)))
  ) {
    return {
      targetAppId: 'hongguo',
      kind: 'media_data',
      parsedJson,
      summary: `媒体历史/收藏数据 (${relPosix})`,
    };
  }

  return {
    targetAppId: 'note-book',
    kind: ext === '.json' ? 'generic_json' : 'generic_file',
    parsedJson,
    summary: `通用数据文件 (${relPosix})`,
  };
}

/**
 * 整机搬家导出/导入与老插件只读迁移助手。
 */
export function createBackupManager({
  dataDir,
  zip = defaultZip,
  fsSafe = defaultFsSafe,
  configStore,
  storageManager,
  permissionEngine,
  appManager,
} = {}) {
  if (!dataDir || typeof dataDir !== 'string') {
    throw createBackupError('INVALID_PARAMS', 'dataDir 不能为空');
  }

  const migrationLogPath = path.join(dataDir, 'migration-log.json');

  async function exportBackup({ includeCache = false, saveToDisk = true } = {}) {
    const entries = [];
    const topFiles = ['config.json', 'desktop-layout.json', 'window-state.json', 'apps-meta.json'];
    for (const fileName of topFiles) {
      const fullPath = path.join(dataDir, fileName);
      if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
        entries.push({
          name: fileName,
          data: fs.readFileSync(fullPath),
        });
      }
    }

    collectFilesRecursive(path.join(dataDir, 'permissions'), 'permissions', entries);
    collectFilesRecursive(path.join(dataDir, 'apps-installed'), 'apps-installed', entries);
    collectFilesRecursive(path.join(dataDir, 'storage'), 'storage', entries);
    if (includeCache) {
      collectFilesRecursive(path.join(dataDir, 'cache'), 'cache', entries);
    }

    const apps = appManager?.listApps ? await appManager.listApps() : [];
    const manifest = {
      schemaVersion: 1,
      format: 'dsh-phone-backup',
      createdAt: new Date().toISOString(),
      includeCache: Boolean(includeCache),
      appIds: apps.map((a) => a.id),
      fileCount: entries.length + 1,
    };

    entries.unshift({
      name: 'backup-manifest.json',
      data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'),
    });

    const buffer = zip.createZipBuffer(entries);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const fileName = `dsh-phone-backup-${stamp}.dshphone-backup.zip`;

    let backupPath = null;
    if (saveToDisk) {
      const backupsDir = path.join(dataDir, 'backups');
      fsSafe.ensureDir(backupsDir);
      backupPath = fsSafe.resolveSafePath(backupsDir, fileName);
      fs.writeFileSync(backupPath, buffer);
    }

    return {
      fileName,
      backupPath,
      sizeBytes: buffer.length,
      zipBase64: buffer.toString('base64'),
      buffer,
      manifest,
    };
  }

  async function importBackup(zipBufferOrPath, { strategy = 'merge' } = {}) {
    if (!VALID_IMPORT_STRATEGIES.has(strategy)) {
      throw createBackupError('INVALID_PARAMS', `不支持的导入冲突策略: ${strategy}（仅支持 overwrite/skip/merge）`);
    }

    let input = zipBufferOrPath;
    if (zipBufferOrPath && typeof zipBufferOrPath === 'object' && !Buffer.isBuffer(zipBufferOrPath) && !(zipBufferOrPath instanceof Uint8Array)) {
      if (zipBufferOrPath.zipBuffer) {
        input = zipBufferOrPath.zipBuffer;
      } else if (zipBufferOrPath.zipBase64) {
        input = Buffer.from(zipBufferOrPath.zipBase64, 'base64');
      } else if (zipBufferOrPath.zipPath) {
        input = zipBufferOrPath.zipPath;
      }
    }

    const entries = zip.parseZipBuffer(input);
    const manifestEntry = entries.find((e) => e.name === 'backup-manifest.json');
    if (!manifestEntry) {
      throw createBackupError('INVALID_BACKUP', '备份包缺少 backup-manifest.json');
    }

    let manifest;
    try {
      manifest = JSON.parse(manifestEntry.data.toString('utf8'));
    } catch {
      throw createBackupError('INVALID_BACKUP', 'backup-manifest.json 不是合法 JSON');
    }
    if (manifest?.format !== 'dsh-phone-backup') {
      throw createBackupError('INVALID_BACKUP', '备份包格式不匹配 (期望 dsh-phone-backup)');
    }

    const allowedPrefixes = ['permissions/', 'apps-installed/', 'storage/', 'cache/'];
    const allowedTopFiles = new Set(['config.json', 'desktop-layout.json', 'window-state.json', 'apps-meta.json']);

    const restoredFiles = [];
    const skippedFiles = [];
    const resolvedDataDir = path.resolve(dataDir);

    for (const entry of entries) {
      if (entry.isDirectory || entry.name === 'backup-manifest.json') continue;
      const isAllowedTop = allowedTopFiles.has(entry.name);
      const isAllowedSub = allowedPrefixes.some((p) => entry.name.startsWith(p));
      if (!isAllowedTop && !isAllowedSub) {
        continue;
      }

      const targetPath = fsSafe.resolveSafePath(resolvedDataDir, entry.name);
      const exists = fs.existsSync(targetPath);

      if (exists && strategy === 'skip') {
        skippedFiles.push(entry.name);
        continue;
      }

      if (exists && strategy === 'merge') {
        if (entry.name === 'desktop-layout.json') {
          const cur = fsSafe.readJsonSafe(targetPath, {});
          const inc = JSON.parse(entry.data.toString('utf8'));
          fsSafe.writeJsonAtomic(targetPath, mergeDesktopLayouts(cur, inc));
          restoredFiles.push(entry.name);
          continue;
        }
        if (entry.name === 'config.json' || entry.name === 'window-state.json' || entry.name === 'apps-meta.json') {
          const cur = fsSafe.readJsonSafe(targetPath, {});
          const inc = JSON.parse(entry.data.toString('utf8'));
          fsSafe.writeJsonAtomic(targetPath, deepMergeObjects(cur, inc));
          restoredFiles.push(entry.name);
          continue;
        }
        if (entry.name.startsWith('permissions/') && entry.name.endsWith('.json')) {
          const cur = fsSafe.readJsonSafe(targetPath, {});
          const inc = JSON.parse(entry.data.toString('utf8'));
          const mergedPerms = { ...(inc.permissions || {}), ...(cur.permissions || {}) };
          fsSafe.writeJsonAtomic(targetPath, {
            ...inc,
            ...cur,
            permissions: mergedPerms,
            updatedAt: new Date().toISOString(),
          });
          restoredFiles.push(entry.name);
          continue;
        }
        if (entry.name.startsWith('storage/') && entry.name.endsWith('/kv.json')) {
          const cur = fsSafe.readJsonSafe(targetPath, {});
          const inc = JSON.parse(entry.data.toString('utf8'));
          fsSafe.writeJsonAtomic(targetPath, { ...inc, ...cur });
          restoredFiles.push(entry.name);
          continue;
        }
        // 已存在的安装代码或普通文件在 merge 模式下保留本地已有版本，缺失文件继续补齐
        skippedFiles.push(entry.name);
        continue;
      }

      fsSafe.ensureDir(path.dirname(targetPath));
      fs.writeFileSync(targetPath, entry.data);
      restoredFiles.push(entry.name);
    }

    if (typeof configStore?.load === 'function') {
      await configStore.load();
    }

    return {
      strategy,
      manifest,
      restoredFiles,
      skippedFiles,
      restoredCount: restoredFiles.length,
      skippedCount: skippedFiles.length,
    };
  }

  async function scanOldPluginData(oldDirPath) {
    if (!oldDirPath || typeof oldDirPath !== 'string') {
      throw createBackupError('INVALID_PARAMS', '请提供有效的老插件数据目录路径');
    }
    const resolvedOldDir = path.resolve(oldDirPath);
    if (!fs.existsSync(resolvedOldDir) || !fs.statSync(resolvedOldDir).isDirectory()) {
      throw createBackupError('ENOENT', `老插件目录不存在: ${oldDirPath}`, 404);
    }

    const migrationLog = fsSafe.readJsonSafe(migrationLogPath, { migrated: {} });
    const migratedMap = migrationLog?.migrated || {};
    const items = [];
    const byTargetApp = {};

    function walkReadOnly(currentDir) {
      const dirents = fs.readdirSync(currentDir, { withFileTypes: true });
      dirents.sort((a, b) => a.name.localeCompare(b.name));
      for (const dirent of dirents) {
        if (dirent.isSymbolicLink() || dirent.name === '.git' || dirent.name === 'node_modules') {
          continue;
        }
        const fullPath = path.join(currentDir, dirent.name);
        if (dirent.isDirectory()) {
          walkReadOnly(fullPath);
        } else if (dirent.isFile()) {
          const relPosix = path.relative(resolvedOldDir, fullPath).split(path.sep).join('/');
          const buf = fs.readFileSync(fullPath);
          const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
          const classified = classifyLegacyItem(relPosix, buf);
          const itemId = `${classified.targetAppId}:${relPosix}`;
          const logKey = `${resolvedOldDir}::${relPosix}::${classified.targetAppId}`;
          const alreadyMigrated = migratedMap[logKey]?.sha256 === sha256;

          byTargetApp[classified.targetAppId] = (byTargetApp[classified.targetAppId] || 0) + 1;
          items.push({
            id: itemId,
            relPath: relPosix,
            sizeBytes: buf.length,
            sha256,
            targetAppId: classified.targetAppId,
            kind: classified.kind,
            summary: classified.summary,
            alreadyMigrated,
          });
        }
      }
    }

    walkReadOnly(resolvedOldDir);

    return {
      oldDirPath: resolvedOldDir,
      items,
      summary: {
        totalFiles: items.length,
        pendingCount: items.filter((i) => !i.alreadyMigrated).length,
        byTargetApp,
      },
    };
  }

  async function runOldPluginMigration({ oldDirPath, targetAppId, itemIds } = {}) {
    if (targetAppId && !VALID_APP_ID.test(targetAppId)) {
      throw createBackupError('INVALID_PARAMS', `非法的目标应用 ID: ${targetAppId}`);
    }

    const scanned = await scanOldPluginData(oldDirPath);
    const resolvedOldDir = scanned.oldDirPath;
    const filterIds = Array.isArray(itemIds) && itemIds.length > 0 ? new Set(itemIds) : null;

    const migrationLog = fsSafe.readJsonSafe(migrationLogPath, { migrated: {} });
    const migratedMap = migrationLog?.migrated && typeof migrationLog.migrated === 'object'
      ? { ...migrationLog.migrated }
      : {};

    const migratedItems = [];
    const skippedItems = [];

    for (const item of scanned.items) {
      if (filterIds && !filterIds.has(item.id) && !filterIds.has(item.relPath)) {
        continue;
      }

      const destAppId = targetAppId || item.targetAppId;
      const logKey = `${resolvedOldDir}::${item.relPath}::${destAppId}`;
      if (migratedMap[logKey]?.sha256 === item.sha256) {
        skippedItems.push({ ...item, targetAppId: destAppId, reason: 'already_migrated' });
        continue;
      }

      const srcFilePath = fsSafe.resolveSafePath(resolvedOldDir, item.relPath);
      const buf = fs.readFileSync(srcFilePath);

      // 1. 保留原样拷贝到目标应用私有文件目录 `migrated/<relPath>`
      if (storageManager?.writeFile) {
        await storageManager.writeFile(destAppId, `migrated/${item.relPath}`, buf);
      }

      // 2. 如果是结构化 JSON，按应用类型合并写入私有 KV，便于应用直接读取
      if (item.relPath.toLowerCase().endsWith('.json') && storageManager?.getValue && storageManager?.setValue) {
        try {
          const parsed = JSON.parse(buf.toString('utf8'));
          if (destAppId === 'note-book') {
            const incomingNotes = Array.isArray(parsed)
              ? parsed
              : Array.isArray(parsed?.notes)
                ? parsed.notes
                : null;
            if (incomingNotes) {
              const existing = (await storageManager.getValue(destAppId, 'notes')) || [];
              const existingList = Array.isArray(existing) ? existing : [];
              const seenIds = new Set(existingList.map((n) => n?.id).filter(Boolean));
              const merged = [...existingList];
              for (const n of incomingNotes) {
                if (n && typeof n === 'object' && n.id && seenIds.has(n.id)) continue;
                merged.push(n);
              }
              await storageManager.setValue(destAppId, 'notes', merged);
            }
          } else if (destAppId === 'music') {
            const incomingTracks = Array.isArray(parsed)
              ? parsed
              : parsed?.playlist || parsed?.tracks || parsed?.songs || null;
            if (Array.isArray(incomingTracks)) {
              const existing = (await storageManager.getValue(destAppId, 'playlist')) || [];
              const merged = [...(Array.isArray(existing) ? existing : []), ...incomingTracks];
              await storageManager.setValue(destAppId, 'playlist', merged);
            }
          } else if (destAppId === 'hongguo' && parsed && typeof parsed === 'object') {
            if (Array.isArray(parsed.history)) {
              const existing = (await storageManager.getValue(destAppId, 'history')) || [];
              await storageManager.setValue(destAppId, 'history', [...(Array.isArray(existing) ? existing : []), ...parsed.history]);
            }
            if (Array.isArray(parsed.favorites)) {
              const existing = (await storageManager.getValue(destAppId, 'favorites')) || [];
              await storageManager.setValue(destAppId, 'favorites', [...(Array.isArray(existing) ? existing : []), ...parsed.favorites]);
            }
          }
          const kvKey = `migrated_${item.relPath.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
          await storageManager.setValue(destAppId, kvKey, parsed);
        } catch {
          // 非标准 JSON 仅保留私有文件拷贝
        }
      }

      migratedMap[logKey] = {
        sha256: item.sha256,
        targetAppId: destAppId,
        relPath: item.relPath,
        migratedAt: new Date().toISOString(),
      };
      migratedItems.push({ ...item, targetAppId: destAppId });
    }

    fsSafe.writeJsonAtomic(migrationLogPath, { migrated: migratedMap });

    return {
      oldDirPath: resolvedOldDir,
      migratedCount: migratedItems.length,
      skippedCount: skippedItems.length,
      migratedItems,
      skippedItems,
    };
  }

  return {
    exportBackup,
    importBackup,
    scanOldPluginData,
    runOldPluginMigration,
    scanLegacy: (input) => scanOldPluginData(typeof input === 'string' ? input : input?.oldDirPath),
    runMigration: runOldPluginMigration,
  };
}
