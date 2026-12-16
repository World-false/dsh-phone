import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createBackupManager } from '../../server/backup-manager.js';
import { createStorageManager } from '../../server/storage-manager.js';
import { createTempEnv } from '../helpers/test-env.js';
import { fileURLToPath } from 'node:url';
const APPS_DIR = fileURLToPath(new URL('../../apps', import.meta.url));

function tempRoot(t, prefix) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function simpleNote(id, content) {
  return { id, title: id || '无 ID 便签', content, tags: [], pinned: false, createdAt: 42, updatedAt: 42 };
}

const hash = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const jsonOpts = (body, method = 'POST', headers = {}) => ({
  method, headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
});

test('旧迁移日志按实际记录判断并补迁同目录原件；新旧窗口并存时拒绝旧快照覆盖', async (t) => {
  const env = await createTempEnv();
  t.after(env.cleanup);
  const oldDir = tempRoot(t, 'dsh-repair-source-');
  const oldNote = simpleNote('old-record', '来自旧便签');
  const preexisting = simpleNote('local-record', '刚保存的编辑');
  const label = 'notes.json';
  const oldBytes = Buffer.from(JSON.stringify({ notes: [oldNote, simpleNote(null, '无 ID 迁入')] }));
  fs.writeFileSync(path.join(oldDir, label), oldBytes);

  const install = await fetch(`${env.url}/api/apps/install`, jsonOpts({ sourcePath: path.join(APPS_DIR, 'note-book') }));
  assert.equal(install.status, 200);
  const byStorage = `${env.url}/api/apps/note-book/storage/notes_v1`;
  const oldState = { initialized: true, notes: [preexisting], extra: '保留附加字段' };
  assert.equal((await fetch(byStorage, jsonOpts({ value: oldState }, 'PUT'))).status, 200);
  const before = await (await fetch(byStorage)).json();
  const storage = createStorageManager({ dataDir: env.dataDir });
  storage.writeFile('note-book', `migrated/${label}`, oldBytes);
  fs.writeFileSync(path.join(env.dataDir, 'migration-log.json'), JSON.stringify({
    migrated: { [`${oldDir}::${label}::note-book`]: { sha256: hash(oldBytes), targetAppId: 'note-book', relPath: label } },
  }));

  const scan = async (targetAppId) => (await fetch(`${env.url}/api/migrate/scan`, jsonOpts({ oldDirPath: oldDir, targetAppId }))).json();
  const run = async (itemIds, targetAppId) => (await fetch(`${env.url}/api/migrate/run`, jsonOpts({ oldDirPath: oldDir, itemIds, targetAppId }))).json();
  const [recoverable] = (await scan()).items;
  assert.equal(recoverable.alreadyMigrated, false);
  assert.equal(recoverable.needsRecovery, true);
  assert.equal((await run([])).migratedCount, 0, '空选择不能被解释成迁移全部');
  const result = await run([recoverable.id]);
  assert.equal(result.migratedCount, 1);
  assert.equal(result.failedCount, 0);

  const current = await (await fetch(byStorage)).json();
  assert.notEqual(current.migrationRevision, before.migrationRevision);
  assert.deepEqual(current.value.notes.map((n) => n.content), ['刚保存的编辑', '来自旧便签', '无 ID 迁入']);
  assert.equal(current.value.extra, '保留附加字段');
  const denied = await fetch(byStorage, jsonOpts({ value: oldState }, 'PUT'));
  assert.equal(denied.status, 409);
  assert.equal((await denied.json()).error.code, 'STORAGE_MIGRATED');
  assert.equal((await fetch(byStorage, { method: 'DELETE' })).status, 409);
  current.value.notes[1].content = '迁移之后用户又改过';
  const edited = await fetch(byStorage, jsonOpts({ value: current.value }, 'PUT', {
    'x-dsh-storage-revision': current.migrationRevision,
  }));
  assert.equal(edited.status, 200);
  assert.equal((await run([recoverable.id])).skippedCount, 1, '同 ID 的后续编辑不是数据缺失');
  assert.equal((await scan()).items[0].alreadyMigrated, true);
  const differentTarget = (await scan('music')).items[0];
  assert.equal(differentTarget.targetAppId, 'music');
  assert.equal(differentTarget.alreadyMigrated, false);
  assert.equal(differentTarget.fileOnly, true);

  const final = await (await fetch(byStorage)).json();
  assert.equal(final.value.notes.length, 3);
  assert.equal(final.value.notes[1].content, '迁移之后用户又改过');
  assert.deepEqual(fs.readFileSync(path.join(oldDir, label)), oldBytes);
});

test('暂时写入失败仍可重试；文件改版保留两个可核验原件副本', async (t) => {
  const root = tempRoot(t, 'dsh-repair-stage-');
  const old = path.join(root, 'old');
  const dataDir = path.join(root, 'phone');
  fs.mkdirSync(old);
  const file = path.join(old, 'playlist.json');
  const older = JSON.stringify({ tracks: [{ title: '合成曲 A' }] });
  fs.writeFileSync(file, older);
  const storage = createStorageManager({ dataDir });
  let blocked = true;
  const mgr = createBackupManager({ dataDir, storageManager: {
    ...storage,
    writeMigratedValues(...args) {
      if (blocked) throw new Error('模拟磁盘暂不可写');
      return storage.writeMigratedValues(...args);
    },
  } });

  const failed = await mgr.runOldPluginMigration({ oldDirPath: old });
  assert.equal(failed.failedCount, 1);
  assert.equal(failed.migratedCount, 0);
  assert.equal((await mgr.scanOldPluginData(old)).items[0].alreadyMigrated, false);
  assert.equal(fs.readFileSync(file, 'utf8'), older);
  blocked = false;
  assert.equal((await mgr.runOldPluginMigration({ oldDirPath: old })).migratedCount, 1);
  assert.equal((await mgr.runOldPluginMigration({ oldDirPath: old })).skippedCount, 1);

  const newer = JSON.stringify({ tracks: [{ title: '合成曲 A' }, { title: '合成曲 B' }] });
  fs.writeFileSync(file, newer);
  const revised = await mgr.runOldPluginMigration({ oldDirPath: old });
  assert.equal(revised.migratedCount, 1);
  assert.match(revised.migratedItems[0].archivePath, /^migrated\/versions\//);
  assert.equal(storage.readFile('music', revised.migratedItems[0].archivePath).toString(), newer);
  assert.equal(storage.readFile('music', 'migrated/playlist.json').toString(), older);
  assert.deepEqual(storage.getValue('music', 'music_prefs_v2').favorites.map(({ title }) => title), ['合成曲 A', '合成曲 B']);
  assert.equal(fs.readFileSync(file, 'utf8'), newer);
  await assert.rejects(mgr.scanOldPluginData(root), /数据目录不重叠/);
});
