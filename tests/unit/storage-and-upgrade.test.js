import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createConfigStore } from '../../server/config-store.js';
import { createStorageManager } from '../../server/storage-manager.js';
import { createPermissionEngine } from '../../server/permission-engine.js';
import { createAppManager } from '../../server/app-manager.js';
import { createZipBuffer } from '../../server/utils/zip.js';
import { connectSse, createTempEnv, writeTempAppDir } from '../helpers/test-env.js';

function createKernel(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-storage-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  const configStore = createConfigStore({ dataDir });
  configStore.load();
  const storageManager = createStorageManager({ dataDir });
  const permissionEngine = createPermissionEngine({ dataDir, configStore });
  const hookEvents = [];
  const appManager = createAppManager({
    dataDir,
    permissionEngine,
    storageManager,
    configStore,
    hooks: {
      async onBeforeUninstall(appId) {
        hookEvents.push(`beforeUninstall:${appId}`);
      },
      async onBeforeUpgrade(appId) {
        hookEvents.push(`beforeUpgrade:${appId}`);
      }
    }
  });
  return { root, dataDir, configStore, storageManager, permissionEngine, appManager, hookEvents };
}

test('私有 KV 与私有文件空间按应用隔离并严格拦截路径逃逸', (t) => {
  const { storageManager } = createKernel(t);

  // KV isolation between app-a and app-b
  storageManager.setValue('app-a', 'secret', { token: 'alpha' });
  storageManager.setValue('app-b', 'secret', { token: 'beta' });
  assert.deepEqual(storageManager.getValue('app-a', 'secret'), { token: 'alpha' });
  assert.deepEqual(storageManager.getValue('app-b', 'secret'), { token: 'beta' });
  assert.deepEqual(storageManager.listKeys('app-a'), ['secret']);

  storageManager.removeValue('app-a', 'secret');
  assert.equal(storageManager.getValue('app-a', 'secret'), undefined);
  assert.deepEqual(storageManager.getValue('app-b', 'secret'), { token: 'beta' });

  // Prototype pollution / invalid appId blocked
  assert.throws(() => storageManager.setValue('app-a', '__proto__', 'x'), (e) => e.code === 'INVALID_PARAMS');
  assert.throws(() => storageManager.getValue('../evil', 'k'), (e) => e.code === 'INVALID_APP_ID');

  // Private files isolation
  storageManager.writeFile('app-a', 'notes/today.txt', 'hello a');
  assert.equal(storageManager.readFile('app-a', 'notes/today.txt').toString('utf8'), 'hello a');
  assert.throws(() => storageManager.readFile('app-b', 'notes/today.txt'), (e) => e.code === 'ENOENT');

  // Path escape attempts MUST be rejected
  for (const badPath of ['../kv.json', '../../app-b/files/x.txt', '/etc/passwd', 'C:\\Windows\\win.ini']) {
    assert.throws(
      () => storageManager.writeFile('app-a', badPath, 'evil'),
      (err) => err && err.code === 'PATH_TRAVERSAL'
    );
    assert.throws(
      () => storageManager.readFile('app-a', badPath),
      (err) => err && err.code === 'PATH_TRAVERSAL'
    );
  }

  // Cache stats & clearCache never affect private storage
  storageManager.writeCacheFile('app-a', 'thumbs/1.bin', Buffer.alloc(128, 1));
  assert.equal(storageManager.getCacheStats('app-a').bytes, 128);
  storageManager.clearCache('app-a');
  assert.equal(storageManager.getCacheStats('app-a').bytes, 0);
  assert.equal(storageManager.readFile('app-a', 'notes/today.txt').toString('utf8'), 'hello a');
});

test('覆盖安装新版本保留私有存储、已有权限（并按默认规则补充新权限）与窗口记忆；彻底卸载 6 处全清零', async (t) => {
  const { root, dataDir, configStore, storageManager, permissionEngine, appManager, hookEvents } =
    createKernel(t);

  // Set medium default policy to 'ask'
  configStore.update({ defaultPermissionRules: { medium: 'ask' } });

  // Install v1.0.0
  const v1Dir = writeTempAppDir(path.join(root, 'note-v1'), {
    'manifest.json': JSON.stringify({
      id: 'note-test',
      name: '便签测试',
      version: '1.0.0',
      category: 'tools',
      entry: 'index.html',
      permissions: {
        required: [
          { id: 'ui.window', reason: '显示界面' },
          { id: 'storage.private', reason: '保存便签' }
        ],
        optional: [
          { id: 'dsh.fillInput', reason: '填进输入框' },
          { id: 'dsh.sendMessage', reason: '直接发送给助手' }
        ]
      }
    }),
    'index.html': '<h1>v1</h1>',
    'app.js': 'console.log("v1");\n'
  });

  await appManager.installApp({ sourcePath: v1Dir });

  // User creates private data, cache, window memory, folder layout, and customizes permissions
  storageManager.setValue('note-test', 'notes', [{ id: 1, text: '别丢了这条便签' }]);
  storageManager.writeFile('note-test', 'export/note.md', '# 重要内容');
  storageManager.writeCacheFile('note-test', 'tmp.cache', 'cached');
  storageManager.setWindowState('note-test', { mode: 'large', width: 520, height: 760 });

  permissionEngine.updateAppPermissions(
    'note-test',
    appManager.getApp('note-test').manifest,
    {
      permissions: {
        'dsh.fillInput': 'allow',
        'dsh.sendMessage': 'allow',
        'ui.window': 'deny'
      },
      promptAfterDeny: false
    }
  );

  const layoutBefore = configStore.getDesktopLayout();
  layoutBefore.folders.push({ id: 'f1', name: '常用', appIds: ['note-test'] });
  layoutBefore.recentApps.push('note-test');
  configStore.saveDesktopLayout(layoutBefore);

  // Overwrite upgrade with v2.0.0 declaring two NEW permissions (medium + high)
  const v2Dir = writeTempAppDir(path.join(root, 'note-v2'), {
    'manifest.json': JSON.stringify({
      id: 'note-test',
      name: '便签测试 v2',
      version: '2.0.0',
      category: 'tools',
      entry: 'index.html',
      permissions: {
        required: [
          { id: 'ui.window', reason: '显示界面' },
          { id: 'storage.private', reason: '保存便签' }
        ],
        optional: [
          { id: 'dsh.fillInput', reason: '填进输入框' },
          { id: 'dsh.sendMessage', reason: '直接发送给助手' },
          { id: 'clipboard.write', reason: '新增：一键复制便签' },
          { id: 'clipboard.read', reason: '新增高风险：读剪贴板' }
        ]
      }
    }),
    'index.html': '<h1>v2</h1>',
    'app.js': 'console.log("v2");\n'
  });

  const upgraded = await appManager.installApp({ sourcePath: v2Dir });
  assert.equal(upgraded.isUpgrade, true);
  assert.equal(upgraded.manifest.version, '2.0.0');
  assert.ok(hookEvents.includes('beforeUpgrade:note-test'));

  // Code replaced, private storage + window memory + existing permissions preserved, new ones defaulted
  assert.equal(
    fs.readFileSync(path.join(appManager.getAppDir('note-test'), 'index.html'), 'utf8'),
    '<h1>v2</h1>'
  );
  assert.deepEqual(storageManager.getValue('note-test', 'notes'), [{ id: 1, text: '别丢了这条便签' }]);
  assert.equal(storageManager.readFile('note-test', 'export/note.md').toString('utf8'), '# 重要内容');
  assert.equal(storageManager.getWindowState('note-test').width, 520);
  assert.equal(storageManager.getWindowState('note-test').mode, 'large');

  const permsAfterUpgrade = permissionEngine.getAppPermissions('note-test', upgraded.manifest);
  assert.equal(permsAfterUpgrade.promptAfterDeny, false);
  assert.deepEqual(permsAfterUpgrade.permissions, {
    'ui.window': 'deny',
    'storage.private': 'allow',
    'dsh.fillInput': 'allow',
    'dsh.sendMessage': 'allow',
    'clipboard.write': 'ask',
    'clipboard.read': 'deny'
  });

  // Thorough uninstall MUST wipe all 6 locations cleanly
  await appManager.uninstallApp('note-test');
  assert.ok(hookEvents.includes('beforeUninstall:note-test'));
  assert.equal(appManager.getApp('note-test'), null);
  assert.equal(fs.existsSync(path.join(dataDir, 'apps-installed', 'note-test')), false);
  assert.equal(fs.existsSync(path.join(dataDir, 'storage', 'note-test')), false);
  assert.equal(fs.existsSync(path.join(dataDir, 'cache', 'note-test')), false);
  assert.equal(fs.existsSync(path.join(dataDir, 'permissions', 'note-test.json')), false);
  assert.equal(storageManager.getWindowState('note-test'), null);

  const layoutAfter = configStore.getDesktopLayout();
  assert.equal(layoutAfter.order.includes('note-test'), false);
  assert.equal(layoutAfter.recentApps.includes('note-test'), false);
  assert.equal(layoutAfter.categories['note-test'], undefined);
  assert.equal(layoutAfter.folders[0].appIds.includes('note-test'), false);
});

test('Phase 1 HTTP + SSE 端到端网关验证：字典、ZIP 安装、热开关、存储、预览台、501 扩展占位与卸载', async (t) => {
  // 显式不装配扩展模块，验证未装配时统一返回 501 兜底
  const env = await createTempEnv({
    extensions: { resourceMonitor: null, backupManager: null, toolRunner: null }
  });
  t.after(() => env.cleanup());

  // 1. /api/catalog/permissions
  const catalogRes = await fetch(`${env.url}/api/catalog/permissions`);
  assert.equal(catalogRes.status, 200);
  const catalogJson = await catalogRes.json();
  assert.equal(catalogJson.ok, true);
  assert.equal(catalogJson.catalog.categories.length, 13);

  // 2. Connect SSE /api/events
  const sse = await connectSse(env.url, env.trackCleanup);
  await sse.waitForEvent('connected');

  // 3. Build a ZIP app package and install via POST /api/apps/install (application/zip)
  const zipBuf = createZipBuffer([
    {
      name: 'manifest.json',
      data: JSON.stringify({
        id: 'e2e-app',
        name: '端到端测试应用',
        version: '1.0.0',
        entry: 'index.html',
        permissions: {
          required: [
            { id: 'ui.window', reason: '界面展示' },
            { id: 'storage.private', reason: '私有存储' }
          ],
          optional: [{ id: 'dsh.fillInput', reason: '填写 DSH 输入框' }]
        }
      })
    },
    {
      name: 'index.html',
      data: '<!doctype html><html><body><script src="/sdk/phone-sdk.js"></script></body></html>'
    }
  ]);

  const installRes = await fetch(`${env.url}/api/apps/install`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/zip' },
    body: zipBuf
  });
  assert.equal(installRes.status, 200);
  const installJson = await installRes.json();
  assert.equal(installJson.ok, true);
  assert.equal(installJson.app.id, 'e2e-app');

  const installedEvt = await sse.waitForEvent('app.installed', (e) => e.data?.appId === 'e2e-app');
  assert.equal(installedEvt.data.appId, 'e2e-app');

  // 4. Verify runtime CSP header & SDK static route
  const runtimeRes = await fetch(`${env.url}/app-runtime/e2e-app/index.html`);
  assert.equal(runtimeRes.status, 200);
  assert.match(runtimeRes.headers.get('content-security-policy') || '', /connect-src 'none'/);
  const sdkRes = await fetch(`${env.url}/sdk/phone-sdk.js`);
  assert.equal(sdkRes.status, 200);
  assert.match(await sdkRes.text(), /PhoneSDK/);

  // 5. Permission hot-switch: undeclared blocked (400 NOT_DECLARED), declared succeeds & emits SSE
  const badPatchRes = await fetch(`${env.url}/api/apps/e2e-app/permissions`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ permissions: { 'system.exec': 'allow' } })
  });
  assert.equal(badPatchRes.status, 400);
  const badPatchJson = await badPatchRes.json();
  assert.equal(badPatchJson.ok, false);
  assert.equal(badPatchJson.error.code, 'NOT_DECLARED');

  const goodPatchRes = await fetch(`${env.url}/api/apps/e2e-app/permissions`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ permissions: { 'dsh.fillInput': 'allow' } })
  });
  assert.equal(goodPatchRes.status, 200);
  const goodPatchJson = await goodPatchRes.json();
  assert.equal(goodPatchJson.permissions.permissions['dsh.fillInput'], 'allow');

  const permEvt = await sse.waitForEvent('permission.changed', (e) => e.data?.appId === 'e2e-app');
  assert.equal(permEvt.data.permissions.permissions['dsh.fillInput'], 'allow');

  // 6. DSH shallow bridge via preview mock adapter + preview state endpoint
  const fillRes = await fetch(`${env.url}/api/apps/e2e-app/dsh/fillInput`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: '来自单元测试的草稿' })
  });
  assert.equal(fillRes.status, 200);
  const previewStateRes = await fetch(`${env.url}/api/preview/dsh-state`);
  assert.equal(previewStateRes.status, 200);
  const previewStateJson = await previewStateRes.json();
  assert.equal(previewStateJson.state.inputDraft, '来自单元测试的草稿');

  // 7. KV storage + private file HTTP routes
  const putKvRes = await fetch(`${env.url}/api/apps/e2e-app/storage/draft`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ value: { title: '草稿1' } })
  });
  assert.equal(putKvRes.status, 200);
  const listKvRes = await fetch(`${env.url}/api/apps/e2e-app/storage`);
  assert.deepEqual((await listKvRes.json()).keys, ['draft']);

  const putFileRes = await fetch(`${env.url}/api/apps/e2e-app/files/hello.txt`, {
    method: 'PUT',
    headers: { 'Content-Type': 'text/plain' },
    body: 'hello gateway'
  });
  assert.equal(putFileRes.status, 200);
  const getFileRes = await fetch(`${env.url}/api/apps/e2e-app/files/hello.txt`);
  assert.equal(getFileRes.status, 200);
  assert.equal(await getFileRes.text(), 'hello gateway');

  // 8. Unmounted Phase 5 extensions return 501 NOT_IMPLEMENTED_YET
  for (const [method, endpoint] of [
    ['GET', '/api/monitor/resources'],
    ['POST', '/api/backup/export'],
    ['POST', '/api/migrate/scan']
  ]) {
    const extRes = await fetch(`${env.url}${endpoint}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: method === 'POST' ? '{}' : undefined
    });
    assert.equal(extRes.status, 501);
    const extJson = await extRes.json();
    assert.equal(extJson.error.code, 'NOT_IMPLEMENTED_YET');
  }

  // 9. Uninstall via DELETE /api/apps/:id emits SSE and cleans everything
  const delRes = await fetch(`${env.url}/api/apps/e2e-app`, { method: 'DELETE' });
  assert.equal(delRes.status, 200);
  await sse.waitForEvent('app.uninstalled', (e) => e.data?.appId === 'e2e-app');

  const afterDelRes = await fetch(`${env.url}/api/apps/e2e-app`);
  assert.equal(afterDelRes.status, 404);
  sse.close();
});

test('升级预览保留旧权限与 promptAfterDeny + 单应用音量持久化重启后不丢失', async (t) => {
  const { root, dataDir, configStore, storageManager, permissionEngine, appManager } = createKernel(t);

  const v1Dir = writeTempAppDir(path.join(root, 'upg-v1'), {
    'manifest.json': JSON.stringify({
      id: 'upg-demo',
      name: '升级测试',
      version: '1.0.0',
      entry: 'index.html',
      permissions: {
        required: [{ id: 'ui.window', reason: '界面' }],
        optional: [{ id: 'dsh.fillInput', reason: '填入草稿' }],
      },
    }),
    'index.html': '<p>v1</p>',
  });
  await appManager.installApp({ sourcePath: v1Dir });
  permissionEngine.updateAppPermissions('upg-demo', appManager.getApp('upg-demo').manifest, {
    permissions: { 'dsh.fillInput': 'allow' },
    promptAfterDeny: false,
  });

  // Volume persists across storageManager reload
  storageManager.setAppVolume('upg-demo', { volume: 0.35, muted: true });
  const reloadedStorage = createStorageManager({ dataDir });
  assert.deepEqual(reloadedStorage.getAppVolume('upg-demo'), { volume: 0.35, muted: true });

  // Inspect v2 inherits dsh.fillInput=allow and promptAfterDeny=false
  const v2Dir = writeTempAppDir(path.join(root, 'upg-v2'), {
    'manifest.json': JSON.stringify({
      id: 'upg-demo',
      name: '升级测试',
      version: '2.0.0',
      entry: 'index.html',
      permissions: {
        required: [{ id: 'ui.window', reason: '界面' }],
        optional: [
          { id: 'dsh.fillInput', reason: '填入草稿' },
          { id: 'clipboard.write', reason: '新权限' },
        ],
      },
    }),
    'index.html': '<p>v2</p>',
  });
  const preview = await appManager.inspectPackage({ sourcePath: v2Dir });
  assert.equal(preview.isUpgrade, true);
  assert.equal(preview.existingPromptAfterDeny, false);
  const fillItem = preview.preview.permissions.find((p) => p.id === 'dsh.fillInput');
  assert.equal(fillItem.inherited, true);
  assert.equal(fillItem.defaultState, 'allow');
  const clipItem = preview.preview.permissions.find((p) => p.id === 'clipboard.write');
  assert.equal(clipItem.inherited, false);
});

test('存储文件损坏或根节点结构异常时必须显式返回 STORAGE_CORRUPTED，不得静默当空或覆盖原文件', async (t) => {
  const env = await createTempEnv();
  t.after(() => env.cleanup());

  const appSource = writeTempAppDir(path.join(env.tempDir, 'corrupt-kv-app'), {
    'manifest.json': JSON.stringify({
      id: 'corrupt-demo',
      name: '损坏存储校验',
      version: '1.0.0',
      entry: 'index.html',
      permissions: {
        required: [
          { id: 'ui.window', reason: '界面' },
          { id: 'storage.private', reason: '保存私有数据' },
        ],
      },
    }),
    'index.html': '<p>ok</p>',
  });
  await fetch(`${env.url}/api/apps/install`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sourcePath: appSource }),
  });

  const kvDir = path.join(env.dataDir, 'storage', 'corrupt-demo');
  fs.mkdirSync(kvDir, { recursive: true });
  const kvFile = path.join(kvDir, 'kv.json');

  // 1) 损坏的非 JSON 内容
  fs.writeFileSync(kvFile, '{broken_json: [', 'utf8');
  const brokenRes = await fetch(`${env.url}/api/apps/corrupt-demo/storage/notes_v1`);
  assert.equal(brokenRes.status, 500);
  const brokenJson = await brokenRes.json();
  assert.equal(brokenJson.error.code, 'STORAGE_CORRUPTED');
  assert.equal(fs.readFileSync(kvFile, 'utf8'), '{broken_json: [');

  // 2) 非对象根节点（例如数组 []）同样报 STORAGE_CORRUPTED，不改写磁盘文件
  fs.writeFileSync(kvFile, '[{"legacy":true}]', 'utf8');
  const arrRes = await fetch(`${env.url}/api/apps/corrupt-demo/storage/notes_v1`);
  assert.equal(arrRes.status, 500);
  const arrJson = await arrRes.json();
  assert.equal(arrJson.error.code, 'STORAGE_CORRUPTED');
  assert.equal(fs.readFileSync(kvFile, 'utf8'), '[{"legacy":true}]');
});
