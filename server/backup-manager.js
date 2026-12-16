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

function normalizeNoteRecord(raw, idx = 0) {
  const now = Date.now();
  const obj = raw && typeof raw === 'object' ? raw : { content: String(raw ?? '') };
  const id = String(obj.id || `migrated_${now}_${idx}`);
  const title = typeof obj.title === 'string' && obj.title.trim() ? obj.title.trim() : '未命名便签';
  const content = typeof obj.content === 'string'
    ? obj.content
    : (typeof obj.text === 'string' ? obj.text : '');
  const tags = Array.isArray(obj.tags)
    ? obj.tags.map((t) => String(t).trim()).filter(Boolean)
    : [];
  return {
    id,
    title,
    content,
    tags,
    pinned: Boolean(obj.pinned),
    createdAt: Number(obj.createdAt) || now,
    updatedAt: Number(obj.updatedAt) || Number(obj.createdAt) || now,
  };
}

function noteSignature(note) {
  const tags = Array.isArray(note.tags) ? [...note.tags].sort().join(',') : '';
  return `${note.title || ''}\n${note.content || ''}\n${tags}\n${Boolean(note.pinned)}`;
}

function stripBackupTitleSuffix(title) {
  return String(title || '').replace(/(?:（备份副本）)+$/g, '').trim();
}

function canonicalNoteSignature(note) {
  const tags = Array.isArray(note.tags) ? [...note.tags].sort().join(',') : '';
  return `${stripBackupTitleSuffix(note.title) || '未命名便签'}\n${note.content || ''}\n${tags}\n${Boolean(note.pinned)}`;
}

function mergeNoteLists(curNotes, incNotes) {
  const result = (Array.isArray(curNotes) ? curNotes : []).map((n, i) => normalizeNoteRecord(n, i));
  const byId = new Map();
  const usedIds = new Set();
  const existingCanonicalSigs = new Set();
  for (const note of result) {
    byId.set(note.id, note);
    usedIds.add(note.id);
    existingCanonicalSigs.add(canonicalNoteSignature(note));
  }
  for (let i = 0; i < (Array.isArray(incNotes) ? incNotes.length : 0); i += 1) {
    const incoming = normalizeNoteRecord(incNotes[i], i);
    const existing = byId.get(incoming.id);
    if (!existing) {
      result.push(incoming);
      byId.set(incoming.id, incoming);
      usedIds.add(incoming.id);
      existingCanonicalSigs.add(canonicalNoteSignature(incoming));
      continue;
    }
    if (noteSignature(existing) === noteSignature(incoming)) {
      continue;
    }
    // 重复导入同一份备份时，如果相同规范内容的备份副本已经存在，不再生成 _backup_1 / _backup_2
    const incCanonical = canonicalNoteSignature(incoming);
    if (existingCanonicalSigs.has(incCanonical)) {
      continue;
    }
    let copyId = `${incoming.id}_backup`;
    let seq = 1;
    while (usedIds.has(copyId)) {
      copyId = `${incoming.id}_backup_${seq++}`;
    }
    const baseTitle = stripBackupTitleSuffix(incoming.title) || '未命名便签';
    const copyTitle = `${baseTitle}（备份副本）`;
    const copyNote = {
      ...incoming,
      id: copyId,
      title: copyTitle,
    };
    result.push(copyNote);
    usedIds.add(copyId);
    existingCanonicalSigs.add(incCanonical);
  }
  return result;
}

function trackMergeKey(track) {
  if (!track || typeof track !== 'object') return String(track || '');
  if (track.platform && track.id) return `net:${track.platform}:${track.id}`;
  if (track.sourceType && track.id) return `${track.sourceType}:${track.id}`;
  if (track.id) return `id:${track.id}`;
  return `meta:${track.title || ''}:${track.artist || ''}`;
}

function normalizeTrackRecord(raw, idx = 0) {
  if (typeof raw === 'string') {
    return {
      id: `track_${idx}_${Date.now()}`,
      title: raw,
      artist: '历史导入',
      sourceType: 'legacy',
      src: '',
    };
  }
  const obj = raw && typeof raw === 'object' ? raw : {};
  return {
    ...obj,
    id: String(obj.id || `track_${idx}_${Date.now()}`),
    title: String(obj.title || obj.name || '未知曲目'),
    artist: String(obj.artist || obj.singer || '未知歌手'),
  };
}

function mergeTrackLists(curList, incList) {
  const out = [];
  const seen = new Set();
  for (const item of [...(Array.isArray(curList) ? curList : []), ...(Array.isArray(incList) ? incList : [])]) {
    if (item && typeof item === 'object') {
      if (item.sessionOnlyLocal === true) continue;
      if (item.sourceType === 'picked' && !item.persistentLocal && !item.storageFile) continue;
    }
    const norm = normalizeTrackRecord(item, out.length);
    const key = trackMergeKey(norm);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(norm);
  }
  return out;
}

function normalizeHongguoHistoryItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const seriesId = String(raw.seriesId || raw.dramaId || raw.id || '');
  if (!seriesId) return null;
  return {
    seriesId,
    title: String(raw.title || raw.name || seriesId),
    cover: String(raw.cover || ''),
    episodes: Number(raw.episodes || raw.totalEpisodes || 0) || 0,
    episodeId: String(raw.episodeId || ''),
    number: Number(raw.number || raw.ep || 1) || 1,
    position: Number(raw.position || 0) || 0,
    updatedAt: Number(raw.updatedAt || Date.now()) || Date.now(),
  };
}

function mergeHongguoHistoryLists(curList, incList) {
  const bySeries = new Map();
  for (const raw of [...(Array.isArray(curList) ? curList : []), ...(Array.isArray(incList) ? incList : [])]) {
    const item = normalizeHongguoHistoryItem(raw);
    if (!item) continue;
    const prev = bySeries.get(item.seriesId);
    if (!prev || item.updatedAt > prev.updatedAt || (item.updatedAt === prev.updatedAt && item.position > prev.position)) {
      bySeries.set(item.seriesId, item);
    }
  }
  return Array.from(bySeries.values()).sort((a, b) => b.updatedAt - a.updatedAt);
}

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function mergeAppKvMaps(appId, curRaw, incRaw) {
  if (!isPlainObject(curRaw)) {
    throw createBackupError('STORAGE_CORRUPTED', `应用 ${appId || '未知'} 本地存储结构异常，已停止合并以保护原有数据`, 500);
  }
  if (!isPlainObject(incRaw)) {
    throw createBackupError('INVALID_BACKUP', `备份中的应用 ${appId || '未知'} 存储格式无效`);
  }
  const cur = { ...curRaw };
  const inc = incRaw;
  const merged = { ...inc, ...cur };

  if (appId === 'note-book') {
    if (cur.notes_v1 !== undefined && cur.notes_v1 !== null) {
      if (!isPlainObject(cur.notes_v1) || !Array.isArray(cur.notes_v1.notes)) {
        throw createBackupError('STORAGE_CORRUPTED', '本地便签数据 (notes_v1) 结构异常，已停止合并以保护原有数据', 500);
      }
    }
    if (inc.notes_v1 !== undefined && inc.notes_v1 !== null) {
      if (!isPlainObject(inc.notes_v1) || !Array.isArray(inc.notes_v1.notes)) {
        throw createBackupError('INVALID_BACKUP', '备份便签数据 (notes_v1) 结构无效');
      }
    }
    if (cur.notes_v1 && inc.notes_v1) {
      merged.notes_v1 = {
        initialized: true,
        notes: mergeNoteLists(cur.notes_v1.notes, inc.notes_v1.notes),
      };
    }
  }
  if (appId === 'music') {
    if (cur.music_prefs_v2 !== undefined && cur.music_prefs_v2 !== null) {
      if (!isPlainObject(cur.music_prefs_v2) || (cur.music_prefs_v2.favorites !== undefined && !Array.isArray(cur.music_prefs_v2.favorites))) {
        throw createBackupError('STORAGE_CORRUPTED', '本地音乐偏好 (music_prefs_v2) 结构异常，已停止合并以保护原有数据', 500);
      }
    }
    if (inc.music_prefs_v2 !== undefined && inc.music_prefs_v2 !== null) {
      if (!isPlainObject(inc.music_prefs_v2) || (inc.music_prefs_v2.favorites !== undefined && !Array.isArray(inc.music_prefs_v2.favorites))) {
        throw createBackupError('INVALID_BACKUP', '备份音乐偏好 (music_prefs_v2) 结构无效');
      }
    }
    if (cur.music_prefs_v2 && inc.music_prefs_v2) {
      merged.music_prefs_v2 = {
        loopTrack: typeof cur.music_prefs_v2.loopTrack === 'boolean'
          ? cur.music_prefs_v2.loopTrack
          : Boolean(inc.music_prefs_v2.loopTrack),
        bgKeepAliveWanted: typeof cur.music_prefs_v2.bgKeepAliveWanted === 'boolean'
          ? cur.music_prefs_v2.bgKeepAliveWanted
          : Boolean(inc.music_prefs_v2.bgKeepAliveWanted),
        favorites: mergeTrackLists(cur.music_prefs_v2.favorites, inc.music_prefs_v2.favorites),
      };
    }
  }
  if (appId === 'hongguo') {
    const checkHongguoState = (st, code, label, statusCode = 400) => {
      if (st === undefined || st === null) return;
      if (!isPlainObject(st)) {
        throw createBackupError(code, `${label} (hongguo_state_v1) 结构异常`, statusCode);
      }
      if (st.history !== undefined) {
        if (
          !isPlainObject(st.history) ||
          (st.history.hongguo !== undefined && !Array.isArray(st.history.hongguo)) ||
          (st.history.hghub !== undefined && !Array.isArray(st.history.hghub))
        ) {
          throw createBackupError(code, `${label}观看历史 (hongguo_state_v1.history) 结构异常`, statusCode);
        }
      }
    };
    checkHongguoState(cur.hongguo_state_v1, 'STORAGE_CORRUPTED', '本地红果数据', 500);
    checkHongguoState(inc.hongguo_state_v1, 'INVALID_BACKUP', '备份红果数据', 400);
    if (cur.hongguo_state_v1 && inc.hongguo_state_v1) {
      const curHist = cur.hongguo_state_v1.history || {};
      const incHist = inc.hongguo_state_v1.history || {};
      merged.hongguo_state_v1 = {
        version: 1,
        source: cur.hongguo_state_v1.source || inc.hongguo_state_v1.source || 'hongguo',
        rate: Number(cur.hongguo_state_v1.rate || inc.hongguo_state_v1.rate || 1) || 1,
        history: {
          hongguo: mergeHongguoHistoryLists(curHist.hongguo, incHist.hongguo),
          hghub: mergeHongguoHistoryLists(curHist.hghub, incHist.hghub),
        },
      };
    }
  }
  return merged;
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
    (parsedJson &&
      (Array.isArray(parsedJson.history) ||
        (parsedJson.history && typeof parsedJson.history === 'object') ||
        Array.isArray(parsedJson.videos) ||
        Array.isArray(parsedJson.favorites)))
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

function sha256Of(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function stableLegacyId(prefix, value) {
  return `legacy_${prefix}_${sha256Of(JSON.stringify(value)).slice(0, 24)}`;
}

function readLegacyJson(itemPath, buffer) {
  if (!itemPath.toLowerCase().endsWith('.json')) return undefined;
  try {
    return JSON.parse(buffer.toString('utf8'));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return undefined; // 不可识别的文件仅保存原样副本
  }
}

function firstArray(...values) {
  return values.find((value) => Array.isArray(value)) || [];
}

function legacyProjection(appId, parsed) {
  if (!parsed || typeof parsed !== 'object') return null;
  if (appId === 'note-book') {
    const notes = firstArray(parsed, parsed.notes, parsed.notes_v1?.notes).map((raw, index) => {
      const note = normalizeNoteRecord(raw, index);
      return { ...note, id: raw?.id ? note.id : stableLegacyId('note', canonicalNoteSignature(note)) };
    });
    return notes.length ? { key: 'notes_v1', lists: { notes } } : null;
  }
  if (appId === 'music') {
    const favorites = firstArray(parsed, parsed.favorites, parsed.playlist, parsed.tracks, parsed.songs, parsed.music_prefs_v2?.favorites)
      .filter((track) => !track?.sessionOnlyLocal && (track?.sourceType !== 'picked' || track.persistentLocal || track.storageFile))
      .map((raw, index) => {
        const track = normalizeTrackRecord(raw, index);
        const noId = !raw?.id;
        if (noId) track.id = stableLegacyId('track', [track.sourceType, track.title, track.artist]);
        return track;
      });
    return favorites.length ? { key: 'music_prefs_v2', lists: { favorites } } : null;
  }
  if (appId === 'hongguo') {
    const hongguo = firstArray(parsed.history, parsed.history?.hongguo, parsed.hongguo_state_v1?.history?.hongguo)
      .map(normalizeHongguoHistoryItem).filter(Boolean);
    const hghub = firstArray(parsed.history?.hghub, parsed.hongguo_state_v1?.history?.hghub)
      .map(normalizeHongguoHistoryItem).filter(Boolean);
    return hongguo.length || hghub.length ? { key: 'hongguo_state_v1', lists: { hongguo, hghub } } : null;
  }
  return null;
}

function currentLegacyLists(current, projection) {
  const data = projection.key === 'hongguo_state_v1' ? current?.history : current;
  return Object.fromEntries(Object.keys(projection.lists).map((name) => [name, firstArray(data?.[name])]));
}

function findMigratedEntries(current, projection, previous = {}) {
  if (!projection) return {};
  const lists = currentLegacyLists(current, projection);
  const result = {};
  for (const [collection, incoming] of Object.entries(projection.lists)) {
    const rows = lists[collection];
    result[collection] = incoming.map((item, index) => {
      const known = Array.isArray(previous?.[collection]) ? previous[collection][index] : null;
      if (collection === 'notes') {
        const match = rows.find((row) => row?.id && row.id === known) ||
          rows.find((row) => row?.id && canonicalNoteSignature(normalizeNoteRecord(row)) === canonicalNoteSignature(item));
        return match?.id || null;
      }
      if (collection === 'favorites') {
        const key = trackMergeKey(item);
        const match = rows.find((row) => trackMergeKey(row) === key) ||
          rows.find((row) => item.id.startsWith('legacy_track_') &&
            row?.title === item.title && row.artist === item.artist && row.sourceType === item.sourceType);
        return match ? trackMergeKey(match) : null;
      }
      return rows.some((row) => String(row?.seriesId) === item.seriesId) ? item.seriesId : null;
    });
  }
  return result;
}

function hasAllMigratedEntries(matches) {
  return Object.values(matches).every((ids) => ids.every(Boolean));
}

function mergeLegacyValue(current, projection, matches, parsed) {
  // 不覆盖已经存在的未识别字段，也不把损坏的数据索引悄悄改成空列表。
  if (current != null && !isPlainObject(current)) {
    throw createBackupError('STORAGE_CORRUPTED', '目标应用数据格式异常，已保留原数据并停止迁移', 500);
  }
  const missing = (name) => projection.lists[name].filter((_row, i) => !matches[name][i]);
  const validateList = (value) => {
    if (value !== undefined && !Array.isArray(value)) {
      throw createBackupError('STORAGE_CORRUPTED', '目标数据列表格式异常，已保留原数据并停止迁移', 500);
    }
  };
  if (projection.key === 'notes_v1') {
    validateList(current?.notes);
    return { ...current, initialized: true, notes: mergeNoteLists(current?.notes, missing('notes')) };
  }
  if (projection.key === 'music_prefs_v2') {
    validateList(current?.favorites);
    return {
      loopTrack: Boolean(current?.loopTrack), bgKeepAliveWanted: Boolean(current?.bgKeepAliveWanted),
      ...current,
      favorites: mergeTrackLists(current?.favorites, missing('favorites')),
    };
  }
  if (current?.history !== undefined && !isPlainObject(current.history)) {
    throw createBackupError('STORAGE_CORRUPTED', '目标观看历史格式异常，已保留原数据并停止迁移', 500);
  }
  validateList(current?.history?.hongguo);
  validateList(current?.history?.hghub);
  return {
    version: 1, source: current?.source || parsed?.source || 'hongguo',
    rate: Number(current?.rate || parsed?.rate || 1) || 1, ...current,
    history: {
      ...current?.history,
      hongguo: mergeHongguoHistoryLists(current?.history?.hongguo, missing('hongguo')),
      hghub: mergeHongguoHistoryLists(current?.history?.hghub, missing('hghub')),
    },
  };
}

/**
 * 整机搬家导出/导入与老插件只读迁移助手。
 */
export function createBackupManager({
  dataDir,
  zip = defaultZip,
  fsSafe = defaultFsSafe,
  fsOps = fs,
  configStore,
  storageManager,
  permissionEngine,
  appManager,
  hooks,
} = {}) {
  if (!dataDir || typeof dataDir !== 'string') {
    throw createBackupError('INVALID_PARAMS', 'dataDir 不能为空');
  }

  const migrationLogPath = path.join(dataDir, 'migration-log.json');

  async function exportBackup({ includeCache = false, saveToDisk = true } = {}) {
    const entries = [];
    const topFiles = ['config.json', 'desktop-layout.json', 'window-state.json', 'apps-meta.json', 'app-volumes.json'];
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

  async function importBackup(zipBufferOrPath, options) {
    const strategy = options?.strategy ?? (
      zipBufferOrPath && typeof zipBufferOrPath === 'object' && !Buffer.isBuffer(zipBufferOrPath) && !(zipBufferOrPath instanceof Uint8Array)
        ? (zipBufferOrPath.strategy || 'merge')
        : 'merge'
    );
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
    const allowedTopFiles = new Set(['config.json', 'desktop-layout.json', 'window-state.json', 'apps-meta.json', 'app-volumes.json']);
    const fileEntries = entries.filter((e) => !e.isDirectory);
    const entryNames = new Set(fileEntries.map((e) => e.name));

    // 校验清单与包内实际内容的一致性，拒绝明显残缺、计数不符或仅含清单的空壳覆盖恢复
    if (manifest.fileCount !== undefined) {
      if (!Number.isInteger(manifest.fileCount) || manifest.fileCount < 1 || fileEntries.length !== manifest.fileCount) {
        throw createBackupError(
          'INVALID_BACKUP',
          `备份包文件不完整：清单声明 ${manifest.fileCount} 个文件，实际为 ${fileEntries.length} 个`
        );
      }
    }
    if (Array.isArray(manifest.appIds) && manifest.appIds.length > 0) {
      const missingApps = manifest.appIds.filter((id) => !entryNames.has(`apps-installed/${id}/manifest.json`));
      if (missingApps.length > 0) {
        throw createBackupError(
          'INVALID_BACKUP',
          `备份包缺少清单声明的应用内容：${missingApps.join(', ')}`
        );
      }
    }
    const recognizedDataCount = fileEntries.filter(
      (e) =>
        e.name !== 'backup-manifest.json' &&
        (allowedTopFiles.has(e.name) || allowedPrefixes.some((p) => e.name.startsWith(p)))
    ).length;
    if (strategy === 'overwrite' && recognizedDataCount === 0 && manifest.allowEmptyOverwrite !== true) {
      throw createBackupError(
        'INVALID_BACKUP',
        '备份包仅包含清单文件，缺少配置与应用数据，已拒绝覆盖恢复以保护现有数据'
      );
    }

    // 预校验 JSON 条目完整性，避免写到一半才因损坏包报错
    for (const entry of entries) {
      if (entry.isDirectory || entry.name === 'backup-manifest.json') continue;
      if (
        allowedTopFiles.has(entry.name) ||
        (entry.name.startsWith('permissions/') && entry.name.endsWith('.json')) ||
        (entry.name.startsWith('storage/') && entry.name.endsWith('/kv.json')) ||
        (entry.name.startsWith('apps-installed/') && entry.name.endsWith('/manifest.json'))
      ) {
        try {
          const parsed = JSON.parse(entry.data.toString('utf8'));
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('JSON 根节点必须为对象');
          }
        } catch {
          throw createBackupError('INVALID_BACKUP', `备份条目 JSON 损坏：${entry.name}`);
        }
      }
    }

    await hooks?.onBeforeImport?.({ strategy, manifest });

    const restoredFiles = [];
    const skippedFiles = [];
    const resolvedDataDir = path.resolve(dataDir);
    const txId = `${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
    const stageDir = path.join(resolvedDataDir, `.restore-stage-${txId}`);
    const backupDir = path.join(resolvedDataDir, `.restore-backup-${txId}`);

    const stageTargets = []; // { relPosix, stagedPath, livePath, isTopDirReplace }
    const movedBackups = []; // { livePath, backupPath, existed, createdNew }

    const readExistingJsonStrict = (filePath, relName) => {
      let rawText;
      try {
        rawText = fsOps.readFileSync(filePath, 'utf8');
      } catch (readErr) {
        throw createBackupError('STORAGE_CORRUPTED', `读取已有数据失败（${relName}）：${readErr?.message || 'IO 错误'}`, 500);
      }
      let parsed;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        throw createBackupError('STORAGE_CORRUPTED', `已有数据文件 JSON 损坏（${relName}），已停止合并以保护原数据`, 500);
      }
      if (!isPlainObject(parsed)) {
        throw createBackupError('STORAGE_CORRUPTED', `已有数据文件根节点异常（${relName}），已停止合并以保护原数据`, 500);
      }
      return parsed;
    };

    const writeStagedFile = (targetPath, buf) => {
      fsOps.mkdirSync(path.dirname(targetPath), { recursive: true });
      fsOps.writeFileSync(targetPath, buf);
    };

    const writeStagedJson = (targetPath, obj) => {
      writeStagedFile(targetPath, Buffer.from(`${JSON.stringify(obj, null, 2)}\n`, 'utf8'));
    };

    try {
      fsOps.mkdirSync(stageDir, { recursive: true });

      if (strategy === 'overwrite') {
        const managedRoots = ['permissions', 'apps-installed', 'storage', ...(manifest.includeCache ? ['cache'] : [])];
        for (const rootName of managedRoots) {
          fsOps.mkdirSync(path.join(stageDir, rootName), { recursive: true });
          stageTargets.push({
            relPosix: rootName,
            stagedPath: path.join(stageDir, rootName),
            livePath: path.join(resolvedDataDir, rootName),
            isTopDirReplace: true,
          });
        }
      }

      const seenTopLevelFiles = new Set();
      for (const entry of entries) {
        if (entry.isDirectory || entry.name === 'backup-manifest.json') continue;
        const isAllowedTop = allowedTopFiles.has(entry.name);
        const isAllowedSub = allowedPrefixes.some((p) => entry.name.startsWith(p));
        if (!isAllowedTop && !isAllowedSub) continue;

        const liveTargetPath = fsSafe.resolveSafePath(resolvedDataDir, entry.name);
        const stagedTargetPath = fsSafe.resolveSafePath(stageDir, entry.name);
        const exists = fsOps.existsSync(liveTargetPath);

        if (strategy !== 'overwrite' && exists && strategy === 'skip') {
          skippedFiles.push(entry.name);
          continue;
        }

        if (strategy !== 'overwrite' && exists && strategy === 'merge') {
          if (entry.name === 'desktop-layout.json') {
            const cur = readExistingJsonStrict(liveTargetPath, entry.name);
            const inc = JSON.parse(entry.data.toString('utf8'));
            writeStagedJson(stagedTargetPath, mergeDesktopLayouts(cur, inc));
            restoredFiles.push(entry.name);
            stageTargets.push({ relPosix: entry.name, stagedPath: stagedTargetPath, livePath: liveTargetPath });
            continue;
          }
          if (
            entry.name === 'config.json' ||
            entry.name === 'window-state.json' ||
            entry.name === 'apps-meta.json' ||
            entry.name === 'app-volumes.json'
          ) {
            const cur = readExistingJsonStrict(liveTargetPath, entry.name);
            const inc = JSON.parse(entry.data.toString('utf8'));
            writeStagedJson(stagedTargetPath, deepMergeObjects(cur, inc));
            restoredFiles.push(entry.name);
            stageTargets.push({ relPosix: entry.name, stagedPath: stagedTargetPath, livePath: liveTargetPath });
            continue;
          }
          if (entry.name.startsWith('permissions/') && entry.name.endsWith('.json')) {
            const cur = readExistingJsonStrict(liveTargetPath, entry.name);
            const inc = JSON.parse(entry.data.toString('utf8'));
            const mergedPerms = { ...(inc.permissions || {}), ...(cur.permissions || {}) };
            writeStagedJson(stagedTargetPath, {
              ...inc,
              ...cur,
              permissions: mergedPerms,
              updatedAt: new Date().toISOString(),
            });
            restoredFiles.push(entry.name);
            stageTargets.push({ relPosix: entry.name, stagedPath: stagedTargetPath, livePath: liveTargetPath });
            continue;
          }
          if (entry.name.startsWith('storage/') && entry.name.endsWith('/kv.json')) {
            const cur = readExistingJsonStrict(liveTargetPath, entry.name);
            const inc = JSON.parse(entry.data.toString('utf8'));
            const appIdMatch = entry.name.match(/^storage\/([^/]+)\/kv\.json$/);
            const targetAppId = appIdMatch ? appIdMatch[1] : '';
            writeStagedJson(stagedTargetPath, mergeAppKvMaps(targetAppId, cur, inc));
            restoredFiles.push(entry.name);
            stageTargets.push({ relPosix: entry.name, stagedPath: stagedTargetPath, livePath: liveTargetPath });
            continue;
          }
          skippedFiles.push(entry.name);
          continue;
        }

        // overwrite 模式或新文件补齐：先完整写入暂存区，若空间不足不会破坏现网数据
        writeStagedFile(stagedTargetPath, entry.data);
        restoredFiles.push(entry.name);
        if (strategy === 'overwrite') {
          if (isAllowedTop && !seenTopLevelFiles.has(entry.name)) {
            seenTopLevelFiles.add(entry.name);
            stageTargets.push({ relPosix: entry.name, stagedPath: stagedTargetPath, livePath: liveTargetPath });
          }
        } else {
          stageTargets.push({ relPosix: entry.name, stagedPath: stagedTargetPath, livePath: liveTargetPath });
        }
      }

      // 提交阶段：先把将被替换的现网目录/文件挪入 .restore-backup-*，再把暂存区原子挪入现网目录
      fsOps.mkdirSync(backupDir, { recursive: true });
      for (const item of stageTargets) {
        const backupPath = fsSafe.resolveSafePath(backupDir, item.relPosix);
        const existed = fsOps.existsSync(item.livePath);
        if (existed) {
          fsOps.mkdirSync(path.dirname(backupPath), { recursive: true });
          fsOps.renameSync(item.livePath, backupPath);
        }
        movedBackups.push({
          livePath: item.livePath,
          backupPath,
          existed,
          createdNew: false,
        });
        fsOps.mkdirSync(path.dirname(item.livePath), { recursive: true });
        fsOps.renameSync(item.stagedPath, item.livePath);
        movedBackups[movedBackups.length - 1].createdNew = true;
      }

      if (typeof configStore?.load === 'function') {
        await configStore.load();
      }
      await hooks?.onAfterImport?.({ strategy, manifest, restoredFiles });

      try { fsOps.rmSync(backupDir, { recursive: true, force: true }); } catch {}
      try { fsOps.rmSync(stageDir, { recursive: true, force: true }); } catch {}

      return {
        strategy,
        manifest,
        restoredFiles,
        skippedFiles,
        restoredCount: restoredFiles.length,
        skippedCount: skippedFiles.length,
      };
    } catch (err) {
      // 提交失败立即按逆序回滚现网旧数据；若回滚再次遇到占用或移动失败，严禁删除 backupDir
      const rollbackFailures = [];
      for (let i = movedBackups.length - 1; i >= 0; i -= 1) {
        const rec = movedBackups[i];
        try {
          if (rec.createdNew && fsOps.existsSync(rec.livePath)) {
            fsOps.rmSync(rec.livePath, { recursive: true, force: true });
          }
        } catch (rbErr) {
          rollbackFailures.push({
            step: 'remove_partial',
            livePath: rec.livePath,
            backupPath: rec.backupPath,
            error: rbErr?.message || String(rbErr),
          });
        }
        try {
          if (rec.existed && fsOps.existsSync(rec.backupPath)) {
            fsOps.mkdirSync(path.dirname(rec.livePath), { recursive: true });
            fsOps.renameSync(rec.backupPath, rec.livePath);
          }
        } catch (rbErr) {
          rollbackFailures.push({
            step: 'restore_backup',
            livePath: rec.livePath,
            backupPath: rec.backupPath,
            error: rbErr?.message || String(rbErr),
          });
        }
      }
      try { fsOps.rmSync(stageDir, { recursive: true, force: true }); } catch {}
      if (rollbackFailures.length === 0) {
        try { fsOps.rmSync(backupDir, { recursive: true, force: true }); } catch {}
      }
      if (movedBackups.length > 0 && typeof configStore?.load === 'function') {
        try {
          await configStore.load();
        } catch {}
      }
      if (rollbackFailures.length > 0) {
        const rbErrOut = createBackupError(
          'RESTORE_ROLLBACK_INCOMPLETE',
          `恢复失败且自动回滚未能完整恢复（原错误：${err?.message || '写入或替换失败'}）。已保留未恢复的原始数据副本于：${backupDir}`,
          500
        );
        rbErrOut.backupDir = backupDir;
        rbErrOut.rollbackFailures = rollbackFailures;
        rbErrOut.cause = err;
        throw rbErrOut;
      }
      throw err;
    }
  }

  let mutationQueue = Promise.resolve();
  function queueMutation(operation) {
    const next = mutationQueue.then(operation);
    mutationQueue = next.catch(() => {});
    return next;
  }

  function readMigrationLog() {
    const { data } = fsSafe.readJsonStrict(migrationLogPath);
    return isPlainObject(data?.migrated) ? Object.assign(Object.create(null), data.migrated) : Object.create(null);
  }

  function validateMigrationTarget(targetAppId) {
    if (targetAppId && (typeof targetAppId !== 'string' || !VALID_APP_ID.test(targetAppId))) {
      throw createBackupError('INVALID_PARAMS', `非法的目标应用 ID: ${targetAppId}`);
    }
  }

  function getLegacyRoot(oldDirPath) {
    if (!oldDirPath || typeof oldDirPath !== 'string') {
      throw createBackupError('INVALID_PARAMS', '请提供有效的老插件数据目录路径');
    }
    const resolved = path.resolve(oldDirPath);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw createBackupError('ENOENT', `老插件目录不存在: ${oldDirPath}`, 404);
    }
    const oldRoot = fs.realpathSync(resolved);
    const phoneRoot = fs.existsSync(dataDir) ? fs.realpathSync(dataDir) : path.resolve(dataDir);
    const includes = (root, child) => child === root || child.startsWith(root + path.sep);
    if (includes(oldRoot, phoneRoot) || includes(phoneRoot, oldRoot)) {
      throw createBackupError('INVALID_PARAMS', '请选择与小手机当前数据目录不重叠的旧插件数据目录');
    }
    return oldRoot;
  }

  function migrationItemStatus(appId, record, relPath, checksum, projection) {
    if (record?.sha256 !== checksum) return { alreadyMigrated: false, needsRecovery: false };
    const lastArchivePath = record.archivePath || `migrated/${relPath}`;
    let archiveOK = false;
    let entriesOK = false;
    try {
      archiveOK = sha256Of(storageManager.readFile(appId, lastArchivePath)) === checksum;
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    if (projection) {
      const value = storageManager.getValue(appId, projection.key);
      entriesOK = hasAllMigratedEntries(findMigratedEntries(value, projection, record.receipt));
    } else {
      entriesOK = true;
    }
    return { alreadyMigrated: archiveOK && entriesOK, needsRecovery: !archiveOK || !entriesOK };
  }

  async function scanOldPluginData(oldDirPath, { targetAppId } = {}) {
    validateMigrationTarget(targetAppId);
    const resolvedOldDir = getLegacyRoot(oldDirPath);
    const migratedMap = readMigrationLog();
    const items = [];
    const byTargetApp = Object.create(null);

    function walkReadOnly(currentDir) {
      const dirents = fs.readdirSync(currentDir, { withFileTypes: true });
      dirents.sort((a, b) => a.name.localeCompare(b.name));
      for (const dirent of dirents) {
        if (dirent.isSymbolicLink() || dirent.name === '.git' || dirent.name === 'node_modules') continue;
        const fullPath = path.join(currentDir, dirent.name);
        if (dirent.isDirectory()) {
          walkReadOnly(fullPath);
        } else if (dirent.isFile()) {
          const relPosix = path.relative(resolvedOldDir, fullPath).split(path.sep).join('/');
          const buf = fs.readFileSync(fullPath);
          const sha256 = sha256Of(buf);
          const classified = classifyLegacyItem(relPosix, buf);
          const destAppId = targetAppId || classified.targetAppId;
          const itemId = `${classified.targetAppId}:${relPosix}`;
          const logKey = `${resolvedOldDir}::${relPosix}::${destAppId}`;
          const projection = legacyProjection(destAppId, readLegacyJson(relPosix, buf));
          const status = migrationItemStatus(destAppId, migratedMap[logKey], relPosix, sha256, projection);
          byTargetApp[destAppId] = (byTargetApp[destAppId] || 0) + 1;
          items.push({
            id: itemId, relPath: relPosix, sizeBytes: buf.length, sha256,
            targetAppId: destAppId, kind: classified.kind, summary: classified.summary,
            fileOnly: !projection,
            ...status,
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
        pendingCount: items.filter((item) => !item.alreadyMigrated).length,
        byTargetApp,
      },
    };
  }

  function saveLegacyArchive(appId, relPath, checksum, bytes) {
    let archivePath = `migrated/${relPath}`;
    try {
      if (sha256Of(storageManager.readFile(appId, archivePath)) !== checksum) {
        archivePath = `migrated/versions/${checksum}/${relPath}`;
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    storageManager.writeFile(appId, archivePath, bytes);
    if (sha256Of(storageManager.readFile(appId, archivePath)) !== checksum) {
      throw createBackupError('MIGRATION_VERIFY_FAILED', '旧文件副本校验失败，本项未记为完成', 500);
    }
    return archivePath;
  }

  async function runOldPluginMigration({ oldDirPath, targetAppId, itemIds } = {}) {
    validateMigrationTarget(targetAppId);
    const scanned = await scanOldPluginData(oldDirPath, { targetAppId });
    const resolvedOldDir = scanned.oldDirPath;
    const filterIds = Array.isArray(itemIds) ? new Set(itemIds) : null;
    const migratedMap = readMigrationLog();
    const migratedItems = [];
    const skippedItems = [];
    const failedItems = [];

    for (const item of scanned.items) {
      if (filterIds && !filterIds.has(item.id) && !filterIds.has(item.relPath)) continue;
      const destAppId = item.targetAppId;
      if (item.alreadyMigrated) {
        skippedItems.push({ ...item, reason: 'already_migrated' });
        continue;
      }
      const logKey = `${resolvedOldDir}::${item.relPath}::${destAppId}`;
      try {
        const srcFilePath = fsSafe.resolveSafePath(resolvedOldDir, item.relPath);
        const buf = fs.readFileSync(srcFilePath);
        if (sha256Of(buf) !== item.sha256) {
          throw createBackupError('LEGACY_SOURCE_CHANGED', '读取期间原件发生变化，请重新扫描', 409);
        }

        const parsed = readLegacyJson(item.relPath, buf);
        const projection = legacyProjection(destAppId, parsed);
        const receiptBefore = migratedMap[logKey]?.sha256 === item.sha256 ? migratedMap[logKey]?.receipt : undefined;
        const values = {};
        if (parsed !== undefined) {
          values[`migrated_${item.relPath.replace(/[^a-zA-Z0-9_-]/g, '_')}`] = parsed;
        }
        if (projection) {
          const current = storageManager.getValue(destAppId, projection.key);
          const before = findMigratedEntries(current, projection, receiptBefore);
          if (!hasAllMigratedEntries(before)) {
            values[projection.key] = mergeLegacyValue(current, projection, before, parsed);
          }
        }

        const archivePath = saveLegacyArchive(destAppId, item.relPath, item.sha256, buf);
        if (Object.keys(values).length) {
          storageManager.writeMigratedValues(destAppId, values, projection?.key);
        }
        const receipt = projection ? findMigratedEntries(
          storageManager.getValue(destAppId, projection.key), projection, receiptBefore
        ) : null;
        if (receipt && !hasAllMigratedEntries(receipt)) {
          throw createBackupError('MIGRATION_VERIFY_FAILED', '从目标应用重新读取时缺少迁入的数据，本项可重试', 500);
        }
        const nextLog = {
          sha256: item.sha256, targetAppId: destAppId, relPath: item.relPath,
          archivePath, receipt, migratedAt: new Date().toISOString(),
        };
        fsSafe.writeJsonAtomic(migrationLogPath, { migrated: { ...migratedMap, [logKey]: nextLog } });
        migratedMap[logKey] = nextLog;
        migratedItems.push({ ...item, archivePath });
      } catch (error) {
        failedItems.push({
          ...item, reason: error?.code || 'MIGRATION_WRITE_FAILED',
          message: error?.message || '写入或校验失败',
        });
      }
    }

    return {
      oldDirPath: resolvedOldDir, migratedCount: migratedItems.length, skippedCount: skippedItems.length,
      failedCount: failedItems.length, migratedItems, skippedItems, failedItems,
    };
  }

  return {
    exportBackup,
    importBackup: (...args) => queueMutation(() => importBackup(...args)),
    scanOldPluginData,
    runOldPluginMigration: (input) => queueMutation(() => runOldPluginMigration(input)),
    scanLegacy: (input) => scanOldPluginData(typeof input === 'string' ? input : input?.oldDirPath, input || {}),
    runMigration: (input) => queueMutation(() => runOldPluginMigration(input)),
  };
}
