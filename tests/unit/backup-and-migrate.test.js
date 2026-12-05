import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTempEnv } from '../helpers/test-env.js';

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

  // 验证目标应用私有 KV 与文件已落盘
  const nbNotes = await (await fetch(`${env.url}/api/apps/note-book/storage/notes`)).json();
  assert.equal(nbNotes.value[0].id, 'old-1');
  const nbFile = await fetch(`${env.url}/api/apps/note-book/files/migrated/my-notes.json`);
  assert.equal(await nbFile.text(), notesText);

  const musicPlaylist = await (await fetch(`${env.url}/api/apps/music/storage/playlist`)).json();
  assert.equal(musicPlaylist.value[0].id, 't1');

  const hgHistory = await (await fetch(`${env.url}/api/apps/hongguo/storage/history`)).json();
  assert.equal(hgHistory.value[0].dramaId, 'drama-time-loop');

  // 3. 再次执行相同迁移 -> 幂等跳过（不会重复写入）
  const runAgainRes = await fetch(`${env.url}/api/migrate/run`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ oldDirPath: oldDir })
  });
  const runAgainJson = await runAgainRes.json();
  assert.equal(runAgainJson.migratedCount, 0);
  assert.equal(runAgainJson.skippedCount, 3);

  const nbNotesAfter = await (await fetch(`${env.url}/api/apps/note-book/storage/notes`)).json();
  assert.equal(nbNotesAfter.value.length, 1);
});
