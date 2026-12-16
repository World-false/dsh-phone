import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTempEnv } from '../helpers/test-env.js';
import { createBackupManager } from '../../server/backup-manager.js';
import { createConfigStore } from '../../server/config-store.js';
import { createStorageManager } from '../../server/storage-manager.js';
import { createPermissionEngine } from '../../server/permission-engine.js';
import { createAppManager } from '../../server/app-manager.js';
import { createZipBuffer } from '../../server/utils/zip.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '../..');
const APPS_DIR = path.join(PROJECT_ROOT, 'apps');
const JSON_HEADERS = { 'Content-Type': 'application/json' };

test('整机导出导入搬家：overwrite / skip / merge 冲突策略与配置/布局/权限/数据恢复', async (t) => {
  const srcEnv = await createTempEnv();
  t.after(() => srcEnv.cleanup());

  // 1. 在源小手机安装便签并写入配置、桌面文件夹、权限、窗口记忆、私有 KV/文件、缓存
  await fetch(`${srcEnv.url}/api/apps/install`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ sourcePath: path.join(APPS_DIR, 'note-book') })
  });
  await fetch(`${srcEnv.url}/api/config`, {
    method: 'PATCH',
    headers: JSON_HEADERS,
    body: JSON.stringify({
      theme: 'dark',
      maxBackgroundApps: 4,
      desktopLayout: {
        order: ['note-book'],
        folders: [{ id: 'f_work', name: '效率', appIds: ['note-book'] }],
        categories: { 'note-book': 'productivity' },
        recentApps: ['note-book']
      }
    })
  });
  await fetch(`${srcEnv.url}/api/apps/note-book/permissions`, {
    method: 'PATCH',
    headers: JSON_HEADERS,
    body: JSON.stringify({ permissions: { 'clipboard.write': 'allow' } })
  });
  await fetch(`${srcEnv.url}/api/apps/note-book/window`, {
    method: 'PATCH',
    headers: JSON_HEADERS,
    body: JSON.stringify({ mode: 'large', width: 580, height: 780 })
  });
  await fetch(`${srcEnv.url}/api/apps/note-book/storage/notes`, {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify({ value: [{ id: 'from-src', text: '源手机便签' }] })
  });
  await fetch(`${srcEnv.url}/api/apps/note-book/files/doc.txt`, {
    method: 'PUT',
    headers: { 'Content-Type': 'text/plain' },
    body: 'src-file'
  });

  // 2. 通过网关导出搬家包（二进制下载模式）
  const exportRes = await fetch(`${srcEnv.url}/api/backup/export?download=1`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ includeCache: false })
  });
  assert.equal(exportRes.status, 200);
  const backupZip = Buffer.from(await exportRes.arrayBuffer());
  assert.equal(backupZip.readUInt32LE(0), 0x04034b50);

  // 3. 在全新空目标小手机测试 overwrite 导入：完整恢复应用、配置、文件夹、权限、窗口、存储
  const targetOverwrite = await createTempEnv();
  t.after(() => targetOverwrite.cleanup());

  const importOverRes = await fetch(`${targetOverwrite.url}/api/backup/import?strategy=overwrite`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/zip' },
    body: backupZip
  });
  assert.equal(importOverRes.status, 200);
  const importOverJson = await importOverRes.json();
  assert.equal(importOverJson.strategy, 'overwrite');
  assert.ok(importOverJson.restoredCount >= 5);

  const cfgAfter = await (await fetch(`${targetOverwrite.url}/api/config`)).json();
  assert.equal(cfgAfter.config.theme, 'dark');
  assert.equal(cfgAfter.config.maxBackgroundApps, 4);
  assert.equal(cfgAfter.desktopLayout.folders[0].name, '效率');

  const appAfter = await (await fetch(`${targetOverwrite.url}/api/apps/note-book`)).json();
  assert.equal(appAfter.app.windowState.width, 580);
  assert.equal(appAfter.app.permissions.permissions['clipboard.write'], 'allow');

  const kvAfter = await (await fetch(`${targetOverwrite.url}/api/apps/note-book/storage/notes`)).json();
  assert.equal(kvAfter.value[0].id, 'from-src');
  const fileAfter = await fetch(`${targetOverwrite.url}/api/apps/note-book/files/doc.txt`);
  assert.equal(await fileAfter.text(), 'src-file');

  // 4. 在已有数据的新小手机测试 skip 与 merge 冲突策略
  const targetMerge = await createTempEnv();
  t.after(() => targetMerge.cleanup());
  await fetch(`${targetMerge.url}/api/apps/install`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ sourcePath: path.join(APPS_DIR, 'music') })
  });
  await fetch(`${targetMerge.url}/api/config`, {
    method: 'PATCH',
    headers: JSON_HEADERS,
    body: JSON.stringify({ theme: 'light' })
  });
  await fetch(`${targetMerge.url}/api/apps/install`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ sourcePath: path.join(APPS_DIR, 'note-book') })
  });
  await fetch(`${targetMerge.url}/api/apps/note-book/storage/local_only`, {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify({ value: 'keep-me' })
  });

  // skip：不覆盖已存在文件，但补齐缺失文件（doc.txt）
  const skipRes = await fetch(`${targetMerge.url}/api/backup/import?strategy=skip`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/zip' },
    body: backupZip
  });
  assert.equal(skipRes.status, 200);
  const skipJson = await skipRes.json();
  assert.ok(skipJson.skippedCount > 0);
  const skipKvLocal = await (await fetch(`${targetMerge.url}/api/apps/note-book/storage/local_only`)).json();
  assert.equal(skipKvLocal.value, 'keep-me');
  const skipNotes = await (await fetch(`${targetMerge.url}/api/apps/note-book/storage/notes`)).json();
  assert.equal(skipNotes.exists, false, 'skip 模式不应覆盖已存在 kv.json');
  const skipDoc = await fetch(`${targetMerge.url}/api/apps/note-book/files/doc.txt`);
  assert.equal(await skipDoc.text(), 'src-file');

  // merge：保留本地 local_only 与本地 theme='light'，同时合并源包中的 notes 与文件夹
  const mergeRes = await fetch(`${targetMerge.url}/api/backup/import?strategy=merge`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/zip' },
    body: backupZip
  });
  assert.equal(mergeRes.status, 200);
  const mergedCfg = await (await fetch(`${targetMerge.url}/api/config`)).json();
  assert.equal(mergedCfg.config.theme, 'light', 'merge 模式应保留本地已有 config 字段');
  assert.ok(mergedCfg.desktopLayout.order.includes('music'));
  assert.ok(mergedCfg.desktopLayout.order.includes('note-book'));
  assert.equal(mergedCfg.desktopLayout.folders[0].id, 'f_work');

  const mergedLocal = await (await fetch(`${targetMerge.url}/api/apps/note-book/storage/local_only`)).json();
  assert.equal(mergedLocal.value, 'keep-me');
  const mergedNotes = await (await fetch(`${targetMerge.url}/api/apps/note-book/storage/notes`)).json();
  assert.equal(mergedNotes.value[0].id, 'from-src');
});

test('老插件数据迁移助手：严格只读扫描、不改动或删除原目录文件、幂等迁入目标应用存储', async (t) => {
  const env = await createTempEnv();
  t.after(() => env.cleanup());

  const oldDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-legacy-plugin-'));
  t.after(() => fs.rmSync(oldDir, { recursive: true, force: true }));

  const notesFile = path.join(oldDir, 'my-notes.json');
  const playlistFile = path.join(oldDir, 'music-playlist.json');
  const hongguoFile = path.join(oldDir, 'hongguo-history.json');

  const notesText = JSON.stringify({ notes: [{ id: 'old-1', title: '老便签', content: '不能坏' }] });
  const playlistText = JSON.stringify({ playlist: [{ id: 't1', title: '老歌单曲目' }] });
  const hongguoText = JSON.stringify({
    history: [{ dramaId: 'drama-time-loop', ep: 2 }],
    favorites: ['drama-palace-echo']
  });

  fs.writeFileSync(notesFile, notesText, 'utf8');
  fs.writeFileSync(playlistFile, playlistText, 'utf8');
  fs.writeFileSync(hongguoFile, hongguoText, 'utf8');

  // 安装目标应用以便后续通过 API 检查
  for (const appId of ['note-book', 'music', 'hongguo']) {
    await fetch(`${env.url}/api/apps/install`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ sourcePath: path.join(APPS_DIR, appId) })
    });
  }

  // 1. 只读扫描预览
  const scanRes = await fetch(`${env.url}/api/migrate/scan`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ oldDirPath: oldDir })
  });
  assert.equal(scanRes.status, 200);
  const scanJson = await scanRes.json();
  assert.equal(scanJson.summary.totalFiles, 3);
  assert.equal(scanJson.summary.byTargetApp['note-book'], 1);
  assert.equal(scanJson.summary.byTargetApp['music'], 1);
  assert.equal(scanJson.summary.byTargetApp['hongguo'], 1);

  // 2. 执行迁移
  const runRes = await fetch(`${env.url}/api/migrate/run`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ oldDirPath: oldDir })
  });
  assert.equal(runRes.status, 200);
  const runJson = await runRes.json();
  assert.equal(runJson.migratedCount, 3);
  assert.equal(runJson.skippedCount, 0);

  // 验证原目录文件原封不动
  assert.equal(fs.readFileSync(notesFile, 'utf8'), notesText);
  assert.equal(fs.readFileSync(playlistFile, 'utf8'), playlistText);
  assert.equal(fs.readFileSync(hongguoFile, 'utf8'), hongguoText);

  // 验证目标应用私有 KV 已按实际读取键写入（notes_v1 / music_prefs_v2 / hongguo_state_v1）
  const nbNotes = await (await fetch(`${env.url}/api/apps/note-book/storage/notes_v1`)).json();
  assert.equal(nbNotes.value.initialized, true);
  assert.equal(nbNotes.value.notes[0].id, 'old-1');
  const nbFile = await fetch(`${env.url}/api/apps/note-book/files/migrated/my-notes.json`);
  assert.equal(await nbFile.text(), notesText);

  const musicPrefs = await (await fetch(`${env.url}/api/apps/music/storage/music_prefs_v2`)).json();
  assert.equal(musicPrefs.value.favorites[0].id, 't1');

  const hgState = await (await fetch(`${env.url}/api/apps/hongguo/storage/hongguo_state_v1`)).json();
  assert.equal(hgState.value.history.hongguo[0].seriesId, 'drama-time-loop');

  // 3. 再次执行相同迁移 -> 幂等跳过（不会重复写入）
  const runAgainRes = await fetch(`${env.url}/api/migrate/run`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ oldDirPath: oldDir })
  });
  const runAgainJson = await runAgainRes.json();
  assert.equal(runAgainJson.migratedCount, 0);
  assert.equal(runAgainJson.skippedCount, 3);

  const nbNotesAfter = await (await fetch(`${env.url}/api/apps/note-book/storage/notes_v1`)).json();
  assert.equal(nbNotesAfter.value.notes.length, 1);
});

test('整机搬家 merge 策略：同 ID 便签内容不同时保留双方为备份副本而不覆盖', async (t) => {
  const envA = await createTempEnv();
  const envB = await createTempEnv();
  t.after(async () => {
    await envA.cleanup();
    await envB.cleanup();
  });

  await fetch(`${envA.url}/api/apps/install`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ sourcePath: path.join(APPS_DIR, 'note-book') })
  });
  await fetch(`${envB.url}/api/apps/install`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ sourcePath: path.join(APPS_DIR, 'note-book') })
  });

  await fetch(`${envA.url}/api/apps/note-book/storage/notes_v1`, {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify({
      value: { initialized: true, notes: [{ id: 'shared-1', title: '日程', content: 'A 版本内容', updatedAt: 100 }] }
    })
  });
  await fetch(`${envB.url}/api/apps/note-book/storage/notes_v1`, {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify({
      value: { initialized: true, notes: [{ id: 'shared-1', title: '日程', content: 'B 版本不同内容', updatedAt: 200 }] }
    })
  });

  const exportRes = await fetch(`${envA.url}/api/backup/export`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ includeCache: false })
  });
  const exportJson = await exportRes.json();

  const importRes = await fetch(`${envB.url}/api/backup/import`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ zipBase64: exportJson.zipBase64, strategy: 'merge' })
  });
  assert.equal(importRes.status, 200);

  const merged = await (await fetch(`${envB.url}/api/apps/note-book/storage/notes_v1`)).json();
  assert.equal(merged.value.notes.length, 2);
  assert.ok(merged.value.notes.some((n) => n.content === 'B 版本不同内容'));
  assert.ok(merged.value.notes.some((n) => n.content === 'A 版本内容' && String(n.title).includes('备份副本')));
});

test('整机搬家 overwrite 事务性回滚：暂存写盘或提交换目录失败时原数据完整保留', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-backup-rollback-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  const configStore = createConfigStore({ dataDir });
  configStore.load();
  const storageManager = createStorageManager({ dataDir });
  const permissionEngine = createPermissionEngine({ dataDir, configStore });
  const appManager = createAppManager({ dataDir, permissionEngine, storageManager, configStore });
  await appManager.installApp({ sourcePath: path.join(APPS_DIR, 'note-book') });
  configStore.update({ theme: 'dark', masterVolume: 0.42 });
  storageManager.setValue('note-book', 'notes_v1', {
    initialized: true,
    notes: [{ id: 'orig-1', title: '原始便签', content: '绝不能丢', updatedAt: 100 }],
  });

  // 制造一份合法备份（来自源环境）
  const srcRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-backup-src-'));
  t.after(() => fs.rmSync(srcRoot, { recursive: true, force: true }));
  const srcData = path.join(srcRoot, 'data');
  const srcCfg = createConfigStore({ dataDir: srcData });
  srcCfg.load();
  srcCfg.update({ theme: 'light', masterVolume: 0.99 });
  const srcStore = createStorageManager({ dataDir: srcData });
  const srcPerm = createPermissionEngine({ dataDir: srcData, configStore: srcCfg });
  const srcApps = createAppManager({ dataDir: srcData, permissionEngine: srcPerm, storageManager: srcStore, configStore: srcCfg });
  await srcApps.installApp({ sourcePath: path.join(APPS_DIR, 'note-book') });
  srcStore.setValue('note-book', 'notes_v1', {
    initialized: true,
    notes: [{ id: 'new-1', title: '新便签', content: '覆盖包内容', updatedAt: 200 }],
  });
  const srcMgr = createBackupManager({
    dataDir: srcData,
    configStore: srcCfg,
    storageManager: srcStore,
    permissionEngine: srcPerm,
    appManager: srcApps,
  });
  const { zipBase64 } = await srcMgr.exportBackup({ saveToDisk: false });

  // 1) 暂存写盘阶段模拟 ENOSPC 磁盘空间不足
  let writeCount = 0;
  const failStageFs = {
    ...fs,
    writeFileSync(filePath, data, opts) {
      writeCount += 1;
      if (writeCount >= 2) {
        const err = new Error('ENOSPC: no space left on device');
        err.code = 'ENOSPC';
        throw err;
      }
      return fs.writeFileSync(filePath, data, opts);
    },
  };
  const mgrStageFail = createBackupManager({
    dataDir,
    fsOps: failStageFs,
    configStore,
    storageManager,
    permissionEngine,
    appManager,
  });
  await assert.rejects(
    () => mgrStageFail.importBackup({ zipBase64 }, { strategy: 'overwrite' }),
    (err) => err.code === 'ENOSPC'
  );
  assert.equal(configStore.get().theme, 'dark');
  assert.equal(storageManager.getValue('note-book', 'notes_v1').notes[0].id, 'orig-1');

  // 2) 提交 swap 阶段模拟正向提交 renameSync 失败（回滚移动不受阻），验证已挪动目录按逆序完整回滚且无残留临时目录
  let renameCount = 0;
  const failCommitFs = {
    ...fs,
    renameSync(src, dest) {
      if (!String(src).includes('.restore-backup-')) {
        renameCount += 1;
        if (renameCount >= 3) {
          const err = new Error('EXDEV/ENOSPC commit failure');
          err.code = 'ENOSPC';
          throw err;
        }
      }
      return fs.renameSync(src, dest);
    },
  };
  const mgrCommitFail = createBackupManager({
    dataDir,
    fsOps: failCommitFs,
    configStore,
    storageManager,
    permissionEngine,
    appManager,
  });
  await assert.rejects(
    () => mgrCommitFail.importBackup({ zipBase64 }, { strategy: 'overwrite' }),
    (err) => err.code === 'ENOSPC'
  );
  assert.equal(configStore.get().theme, 'dark');
  assert.equal(configStore.get().masterVolume, 0.42);
  assert.equal(storageManager.getValue('note-book', 'notes_v1').notes[0].content, '绝不能丢');
  const leftovers = fs.readdirSync(dataDir).filter((n) => n.startsWith('.restore-'));
  assert.deepEqual(leftovers, []);
});

test('整机搬家 merge 幂等性：重复导入同一份含冲突与无标题便签的备份不会产生多余副本，且排除仅本次收藏', async (t) => {
  const envA = await createTempEnv();
  const envB = await createTempEnv();
  t.after(async () => {
    await envA.cleanup();
    await envB.cleanup();
  });

  for (const env of [envA, envB]) {
    for (const appId of ['note-book', 'music', 'hongguo']) {
      await fetch(`${env.url}/api/apps/install`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ sourcePath: path.join(APPS_DIR, appId) }),
      });
    }
  }

  await fetch(`${envA.url}/api/apps/note-book/storage/notes_v1`, {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify({
      value: {
        initialized: true,
        notes: [
          { id: 'c1', title: '日程', content: 'A 版本内容', updatedAt: 100 },
          { id: 'c2', title: '', content: '无标题 A 内容', updatedAt: 101 },
        ],
      },
    }),
  });
  await fetch(`${envA.url}/api/apps/music/storage/music_prefs_v2`, {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify({
      value: {
        favorites: [
          { id: 'keep-fav', title: '持久歌曲', artist: '歌手', sourceType: 'builtin', src: '/a.mp3' },
          { id: 'tmp-fav', title: '临时本地', artist: '本地', sourceType: 'picked', sessionOnlyLocal: true },
        ],
      },
    }),
  });

  await fetch(`${envB.url}/api/apps/note-book/storage/notes_v1`, {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify({
      value: {
        initialized: true,
        notes: [
          { id: 'c1', title: '日程', content: 'B 版本不同内容', updatedAt: 200 },
          { id: 'c2', title: '', content: '无标题 B 不同内容', updatedAt: 201 },
        ],
      },
    }),
  });

  const exportJson = await (
    await fetch(`${envA.url}/api/backup/export`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ includeCache: false }),
    })
  ).json();

  // 连续 merge 导入 3 次同一备份
  for (let i = 0; i < 3; i += 1) {
    const res = await fetch(`${envB.url}/api/backup/import`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ zipBase64: exportJson.zipBase64, strategy: 'merge' }),
    });
    assert.equal(res.status, 200);
  }

  const notesAfter = await (await fetch(`${envB.url}/api/apps/note-book/storage/notes_v1`)).json();
  assert.equal(notesAfter.value.notes.length, 4);
  assert.equal(notesAfter.value.notes.filter((n) => n.content === 'A 版本内容').length, 1);
  assert.equal(notesAfter.value.notes.filter((n) => n.content === '无标题 A 内容').length, 1);
  assert.ok(!notesAfter.value.notes.some((n) => String(n.id).includes('_backup_')));

  const musicAfter = await (await fetch(`${envB.url}/api/apps/music/storage/music_prefs_v2`)).json();
  assert.equal(musicAfter.value.favorites.length, 1);
  assert.equal(musicAfter.value.favorites[0].id, 'keep-fav');
});

test('整机搬家 overwrite 回滚二次失败时保留救援副本目录，且不吞掉错误 (#1)', async (t) => {
  const dstRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-rollback2-dst-'));
  const srcRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-rollback2-src-'));
  t.after(() => {
    fs.rmSync(dstRoot, { recursive: true, force: true });
    fs.rmSync(srcRoot, { recursive: true, force: true });
  });

  const dataDir = path.join(dstRoot, 'data');
  const configStore = createConfigStore({ dataDir });
  configStore.load();
  configStore.update({ theme: 'dark', masterVolume: 0.42 });
  const storageManager = createStorageManager({ dataDir });
  const permissionEngine = createPermissionEngine({ dataDir, configStore });
  const appManager = createAppManager({ dataDir, permissionEngine, storageManager, configStore });
  await appManager.installApp({ sourcePath: path.join(APPS_DIR, 'note-book') });
  storageManager.setValue('note-book', 'notes_v1', {
    initialized: true,
    notes: [{ id: 'orig-save', title: '珍贵数据', content: '二次失败也必须留下备份副本', updatedAt: 100 }],
  });

  const srcData = path.join(srcRoot, 'data');
  const srcCfg = createConfigStore({ dataDir: srcData });
  srcCfg.load();
  srcCfg.update({ theme: 'light', masterVolume: 0.9 });
  const srcStore = createStorageManager({ dataDir: srcData });
  const srcPerm = createPermissionEngine({ dataDir: srcData, configStore: srcCfg });
  const srcApps = createAppManager({ dataDir: srcData, permissionEngine: srcPerm, storageManager: srcStore, configStore: srcCfg });
  await srcApps.installApp({ sourcePath: path.join(APPS_DIR, 'note-book') });
  const srcMgr = createBackupManager({
    dataDir: srcData,
    configStore: srcCfg,
    storageManager: srcStore,
    permissionEngine: srcPerm,
    appManager: srcApps,
  });
  const { zipBase64 } = await srcMgr.exportBackup({ saveToDisk: false });

  let forwardRenameCount = 0;
  const failCommitAndRollbackFs = {
    ...fs,
    renameSync(src, dest) {
      if (String(src).includes('.restore-backup-')) {
        const err = new Error('EBUSY: rollback target locked');
        err.code = 'EBUSY';
        throw err;
      }
      forwardRenameCount += 1;
      if (forwardRenameCount >= 3) {
        const err = new Error('ENOSPC commit swap failed');
        err.code = 'ENOSPC';
        throw err;
      }
      return fs.renameSync(src, dest);
    },
  };

  const mgr = createBackupManager({
    dataDir,
    fsOps: failCommitAndRollbackFs,
    configStore,
    storageManager,
    permissionEngine,
    appManager,
  });

  let caught = null;
  try {
    await mgr.importBackup({ zipBase64 }, { strategy: 'overwrite' });
  } catch (err) {
    caught = err;
  }
  assert.ok(caught);
  assert.equal(caught.code, 'RESTORE_ROLLBACK_INCOMPLETE');
  assert.equal(caught.statusCode, 500);
  assert.ok(caught.backupDir && fs.existsSync(caught.backupDir), '回滚失败后必须保留救援副本目录');
  assert.ok(Array.isArray(caught.rollbackFailures) && caught.rollbackFailures.length >= 1);
  assert.ok(fs.readdirSync(caught.backupDir).length >= 1, '救援副本目录中应保留未恢复的原始文件或目录');
  const leftoverStages = fs.readdirSync(dstRoot).filter((name) => name.includes('.restore-stage-'));
  assert.equal(leftoverStages.length, 0);
});

test('整机搬家 merge 遇到损坏或结构异常本地存储时拒绝覆盖并报错 (#2)', async (t) => {
  const srcEnv = await createTempEnv();
  const dstEnv = await createTempEnv();
  t.after(() => srcEnv.cleanup());
  t.after(() => dstEnv.cleanup());

  await fetch(`${srcEnv.url}/api/apps/install`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ sourcePath: path.join(APPS_DIR, 'note-book') }),
  });
  await fetch(`${srcEnv.url}/api/apps/note-book/storage/notes_v1`, {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify({ value: { initialized: true, notes: [{ id: 's1', title: '新', content: '新内容', updatedAt: 1 }] } }),
  });
  await fetch(`${srcEnv.url}/api/apps/install`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ sourcePath: path.join(APPS_DIR, 'music') }),
  });
  await fetch(`${srcEnv.url}/api/apps/music/storage/music_prefs_v2`, {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify({ value: { favorites: [{ id: 'f1', title: '新歌' }] } }),
  });
  await fetch(`${srcEnv.url}/api/apps/install`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ sourcePath: path.join(APPS_DIR, 'hongguo') }),
  });
  await fetch(`${srcEnv.url}/api/apps/hongguo/storage/hongguo_state_v1`, {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify({ value: { version: 1, history: { hongguo: [{ seriesId: 'h1', title: '新剧', updatedAt: 1 }], hghub: [] } } }),
  });
  const backupJson = await (
    await fetch(`${srcEnv.url}/api/backup/export`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ includeCache: false }),
    })
  ).json();

  await fetch(`${dstEnv.url}/api/apps/install`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ sourcePath: path.join(APPS_DIR, 'note-book') }),
  });
  await fetch(`${dstEnv.url}/api/apps/install`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ sourcePath: path.join(APPS_DIR, 'music') }),
  });
  await fetch(`${dstEnv.url}/api/apps/install`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ sourcePath: path.join(APPS_DIR, 'hongguo') }),
  });

  const nbKvFile = path.join(dstEnv.dataDir, 'storage', 'note-book', 'kv.json');
  const musicKvFile = path.join(dstEnv.dataDir, 'storage', 'music', 'kv.json');
  const hgKvFile = path.join(dstEnv.dataDir, 'storage', 'hongguo', 'kv.json');

  // 1) 便签 kv.json 语法损坏
  fs.mkdirSync(path.dirname(nbKvFile), { recursive: true });
  const brokenRaw = '{"notes_v1": { broken json';
  fs.writeFileSync(nbKvFile, brokenRaw, 'utf8');
  let res = await fetch(`${dstEnv.url}/api/backup/import`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ zipBase64: backupJson.zipBase64, strategy: 'merge' }),
  });
  assert.equal(res.status, 500);
  let body = await res.json();
  assert.equal(body.error.code, 'STORAGE_CORRUPTED');
  assert.equal(fs.readFileSync(nbKvFile, 'utf8'), brokenRaw);

  // 2) 便签 notes_v1.notes 结构异常
  const malformedNotes = JSON.stringify({ notes_v1: { initialized: true, notes: 'corrupted-not-array' } });
  fs.writeFileSync(nbKvFile, malformedNotes, 'utf8');
  res = await fetch(`${dstEnv.url}/api/backup/import`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ zipBase64: backupJson.zipBase64, strategy: 'merge' }),
  });
  assert.equal(res.status, 500);
  assert.equal((await res.json()).error.code, 'STORAGE_CORRUPTED');
  assert.equal(fs.readFileSync(nbKvFile, 'utf8'), malformedNotes);
  fs.rmSync(nbKvFile, { force: true });

  // 3) 音乐 favorites 结构异常
  fs.mkdirSync(path.dirname(musicKvFile), { recursive: true });
  const malformedMusic = JSON.stringify({ music_prefs_v2: { favorites: 'bad' } });
  fs.writeFileSync(musicKvFile, malformedMusic, 'utf8');
  res = await fetch(`${dstEnv.url}/api/backup/import`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ zipBase64: backupJson.zipBase64, strategy: 'merge' }),
  });
  assert.equal(res.status, 500);
  assert.equal((await res.json()).error.code, 'STORAGE_CORRUPTED');
  assert.equal(fs.readFileSync(musicKvFile, 'utf8'), malformedMusic);
  fs.rmSync(musicKvFile, { force: true });

  // 4) 红果 history 结构异常
  fs.mkdirSync(path.dirname(hgKvFile), { recursive: true });
  const malformedHg = JSON.stringify({ hongguo_state_v1: { history: { hongguo: 'bad' } } });
  fs.writeFileSync(hgKvFile, malformedHg, 'utf8');
  res = await fetch(`${dstEnv.url}/api/backup/import`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ zipBase64: backupJson.zipBase64, strategy: 'merge' }),
  });
  assert.equal(res.status, 500);
  assert.equal((await res.json()).error.code, 'STORAGE_CORRUPTED');
  assert.equal(fs.readFileSync(hgKvFile, 'utf8'), malformedHg);
});

test('整机搬家 overwrite 拒绝残缺空包与清单不一致备份，同时兼容合法空手机备份 (#3)', async (t) => {
  const dstEnv = await createTempEnv();
  const emptySrcEnv = await createTempEnv();
  t.after(() => dstEnv.cleanup());
  t.after(() => emptySrcEnv.cleanup());

  await fetch(`${dstEnv.url}/api/apps/install`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ sourcePath: path.join(APPS_DIR, 'note-book') }),
  });
  await fetch(`${dstEnv.url}/api/apps/note-book/storage/notes_v1`, {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify({ value: { initialized: true, notes: [{ id: 'safe-1', title: '守护', content: '不能被空包清空', updatedAt: 1 }] } }),
  });

  // 1) 只有 backup-manifest.json 的空壳备份（即使 fileCount 写成 1）
  const manifestOnlyZip = createZipBuffer([
    {
      name: 'backup-manifest.json',
      data: Buffer.from(JSON.stringify({ format: 'dsh-phone-backup', schemaVersion: 1, exportedAt: Date.now(), appIds: [], fileCount: 1 })),
    },
  ]);
  let res = await fetch(`${dstEnv.url}/api/backup/import`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ zipBase64: manifestOnlyZip.toString('base64'), strategy: 'overwrite' }),
  });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, 'INVALID_BACKUP');

  // 2) fileCount 与实际条目数不一致
  const badCountZip = createZipBuffer([
    {
      name: 'backup-manifest.json',
      data: Buffer.from(JSON.stringify({ format: 'dsh-phone-backup', schemaVersion: 1, exportedAt: Date.now(), appIds: [], fileCount: 9 })),
    },
    { name: 'config.json', data: Buffer.from(JSON.stringify({ theme: 'light' })) },
  ]);
  res = await fetch(`${dstEnv.url}/api/backup/import`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ zipBase64: badCountZip.toString('base64'), strategy: 'overwrite' }),
  });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, 'INVALID_BACKUP');

  // 3) 声明了 appIds 但缺少 apps-installed/<id>/manifest.json
  const missingAppZip = createZipBuffer([
    {
      name: 'backup-manifest.json',
      data: Buffer.from(JSON.stringify({ format: 'dsh-phone-backup', schemaVersion: 1, exportedAt: Date.now(), appIds: ['note-book'], fileCount: 2 })),
    },
    { name: 'config.json', data: Buffer.from(JSON.stringify({ theme: 'light' })) },
  ]);
  res = await fetch(`${dstEnv.url}/api/backup/import`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ zipBase64: missingAppZip.toString('base64'), strategy: 'overwrite' }),
  });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, 'INVALID_BACKUP');

  // 验证原有便签完整无损
  const stillThere = await (await fetch(`${dstEnv.url}/api/apps/note-book/storage/notes_v1`)).json();
  assert.equal(stillThere.value.notes[0].id, 'safe-1');

  // 4) 合法零应用新手机导出包应正常通过覆盖导入
  await fetch(`${emptySrcEnv.url}/api/config`, {
    method: 'PATCH',
    headers: JSON_HEADERS,
    body: JSON.stringify({ theme: 'dark' }),
  });
  const emptyExport = await (
    await fetch(`${emptySrcEnv.url}/api/backup/export`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ includeCache: false }),
    })
  ).json();
  res = await fetch(`${dstEnv.url}/api/backup/import`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ zipBase64: emptyExport.zipBase64, strategy: 'overwrite' }),
  });
  assert.equal(res.status, 200);
  const cfgAfter = await (await fetch(`${dstEnv.url}/api/config`)).json();
  assert.equal(cfgAfter.config.theme, 'dark');
});
