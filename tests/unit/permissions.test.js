import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConfigStore } from '../../server/config-store.js';
import { createStorageManager } from '../../server/storage-manager.js';
import { createPermissionEngine } from '../../server/permission-engine.js';
import { createAppManager } from '../../server/app-manager.js';
import { writeTempAppDir } from '../helpers/test-env.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CATALOG_PATH = path.resolve(__dirname, '../../config/permissions.catalog.json');

const EXPECTED_CATEGORIES = [
  { id: 'ui', risk: 'low', permissions: ['ui.window', 'ui.fullscreen', 'ui.pip'] },
  { id: 'storage', risk: 'low', permissions: ['storage.private'] },
  { id: 'device', risk: 'low', permissions: ['device.appearance', 'device.basicState'] },
  {
    id: 'lifecycle',
    risk: 'medium',
    permissions: [
      'lifecycle.background',
      'lifecycle.autostart',
      'lifecycle.alarm',
      'lifecycle.sound',
      'lifecycle.notify'
    ]
  },
  {
    id: 'net_scoped',
    risk: 'medium',
    permissions: ['net.whitelist', 'net.mediaProxy', 'net.openExternal']
  },
  {
    id: 'transfer',
    risk: 'medium',
    permissions: ['clipboard.write', 'files.pickSingle', 'files.saveSingle', 'apps.shareData']
  },
  {
    id: 'dsh_shallow',
    risk: 'medium',
    permissions: ['dsh.readStatus', 'dsh.fillInput', 'dsh.quickButton', 'apps.launchOther']
  },
  { id: 'tools_controlled', risk: 'medium', permissions: ['tools.mediaRun'] },
  {
    id: 'privacy_hw',
    risk: 'high',
    permissions: [
      'clipboard.read',
      'hardware.mic',
      'hardware.camera',
      'hardware.screenCapture',
      'hardware.location'
    ]
  },
  {
    id: 'net_open',
    risk: 'high',
    permissions: ['net.unrestricted', 'net.localLan', 'net.listenPort']
  },
  {
    id: 'dsh_ai',
    risk: 'high',
    permissions: ['dsh.sendMessage', 'dsh.llmSilent', 'dsh.registerTool']
  },
  {
    id: 'dsh_data',
    risk: 'high',
    permissions: ['dsh.readChats', 'dsh.modifyChats', 'dsh.readMemory', 'dsh.globalConfig']
  },
  {
    id: 'system_host',
    risk: 'high',
    permissions: ['system.hostFiles', 'system.localBackend', 'system.exec']
  }
];

function createKernel(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-perm-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  const catalog = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8'));
  const configStore = createConfigStore({ dataDir, catalog });
  configStore.load();
  const storageManager = createStorageManager({ dataDir });
  const permissionEngine = createPermissionEngine({ dataDir, configStore, catalog });
  const appManager = createAppManager({ dataDir, permissionEngine, storageManager, configStore });
  return { root, dataDir, catalog, configStore, storageManager, permissionEngine, appManager };
}

function buildSampleManifest(overrides = {}) {
  return {
    id: 'demo-app',
    name: '测试应用',
    version: '1.0.0',
    entry: 'index.html',
    permissions: {
      required: [
        { id: 'ui.window', reason: '展示窗口界面' },
        { id: 'storage.private', reason: '保存应用自己的数据' }
      ],
      optional: [
        { id: 'dsh.fillInput', reason: '把内容填进输入框' },
        { id: 'lifecycle.notify', reason: '发送桌面提醒' },
        { id: 'dsh.sendMessage', reason: '直接代发消息给助手' },
        { id: 'system.exec', reason: '执行系统命令' }
      ]
    },
    ...overrides
  };
}

test('permissions.catalog.json 必须完整包含 3 档风险、13 大项、全部 41 个子项及中文警告文案', () => {
  const catalog = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8'));

  assert.equal(Array.isArray(catalog.riskLevels), true);
  assert.deepEqual(
    catalog.riskLevels.map((r) => r.id),
    ['low', 'medium', 'high']
  );
  const highTier = catalog.riskLevels.find((r) => r.id === 'high');
  assert.equal(highTier.defaultPolicy, 'deny');
  assert.equal(highTier.forceDefaultDeny, true);

  assert.equal(catalog.categories.length, 13);

  const permIndex = new Map();
  for (let i = 0; i < EXPECTED_CATEGORIES.length; i += 1) {
    const expected = EXPECTED_CATEGORIES[i];
    const actual = catalog.categories[i];
    assert.equal(actual.id, expected.id);
    assert.equal(actual.order, i + 1);
    assert.equal(actual.risk, expected.risk);
    assert.equal(typeof actual.name, 'string');
    assert.match(actual.name, /[\u4e00-\u9fa5]/);
    assert.deepEqual(
      actual.permissions.map((p) => p.id),
      expected.permissions
    );

    for (const perm of actual.permissions) {
      permIndex.set(perm.id, perm);
      assert.equal(typeof perm.name, 'string');
      assert.match(perm.name, /[\u4e00-\u9fa5]/);
      assert.equal(typeof perm.description, 'string');
      assert.match(perm.description, /[\u4e00-\u9fa5]/);
      assert.equal(perm.risk, expected.risk);
      if (expected.risk === 'high') {
        assert.equal(perm.defaultState, 'deny');
        assert.equal(typeof perm.warning, 'string');
        assert.ok(perm.warning.length >= 10, `高风险权限 ${perm.id} 必须有清晰中文后果警告`);
        assert.match(perm.warning, /[\u4e00-\u9fa5]/);
      }
    }
  }

  assert.equal(permIndex.size, 41);

  // Specific quota and highest safety warnings required by spec
  assert.match(permIndex.get('dsh.sendMessage').warning, /额度/);
  assert.match(permIndex.get('dsh.llmSilent').warning, /额度/);
  assert.equal(permIndex.get('system.exec').criticalWarning, true);
  assert.match(permIndex.get('system.exec').warning, /最高级|命令行|删除/);
});

test('低风险默认 allow、中风险走手机默认规则、高风险强制初始化为 deny', (t) => {
  const { configStore, permissionEngine } = createKernel(t);
  const manifest = buildSampleManifest();

  // Default medium rule is 'ask', override category 'lifecycle' to 'allow', and try sneaking high-risk 'dsh_ai' to 'allow'
  const updatedCfg = configStore.update({
    defaultPermissionRules: {
      medium: 'ask',
      categories: {
        lifecycle: 'allow',
        dsh_ai: 'allow',
        system_host: 'allow'
      }
    }
  });

  // ConfigStore itself must lock high-risk category policies back to 'deny'
  assert.equal(updatedCfg.defaultPermissionRules.high, 'deny');
  assert.equal(updatedCfg.defaultPermissionRules.categories.dsh_ai, 'deny');
  assert.equal(updatedCfg.defaultPermissionRules.categories.system_host, 'deny');
  assert.equal(updatedCfg.defaultPermissionRules.categories.lifecycle, 'allow');

  const preview = permissionEngine.buildInstallPreview(manifest);
  const previewMap = Object.fromEntries(preview.permissions.map((p) => [p.id, p]));
  assert.equal(previewMap['ui.window'].defaultState, 'allow');
  assert.equal(previewMap['storage.private'].defaultState, 'allow');
  assert.equal(previewMap['dsh.fillInput'].defaultState, 'ask');
  assert.equal(previewMap['lifecycle.notify'].defaultState, 'allow');
  assert.equal(previewMap['dsh.sendMessage'].defaultState, 'deny');
  assert.equal(previewMap['dsh.sendMessage'].highlightRed, true);
  assert.equal(previewMap['system.exec'].defaultState, 'deny');

  // Initialize without explicit decisions -> strictly follows 3-tier defaults
  const initialized = permissionEngine.initAppPermissions('demo-app', manifest);
  assert.deepEqual(initialized.permissions, {
    'ui.window': 'allow',
    'storage.private': 'allow',
    'dsh.fillInput': 'ask',
    'lifecycle.notify': 'allow',
    'dsh.sendMessage': 'deny',
    'system.exec': 'deny'
  });
});

test('未声明权限请求返回 NOT_DECLARED，设置页热开关开启未声明权限必须报错拦截', (t) => {
  const { permissionEngine } = createKernel(t);
  const manifest = buildSampleManifest();
  permissionEngine.initAppPermissions('demo-app', manifest);

  // Check undeclared valid catalog permission
  const undeclaredCheck = permissionEngine.checkPermission('demo-app', manifest, 'hardware.camera');
  assert.equal(undeclaredCheck.allowed, false);
  assert.equal(undeclaredCheck.code, 'NOT_DECLARED');

  // Check completely unknown permission ID
  const unknownCheck = permissionEngine.checkPermission('demo-app', manifest, 'nonexistent.perm');
  assert.equal(unknownCheck.allowed, false);
  assert.equal(unknownCheck.code, 'NOT_DECLARED');

  // Hot-switch attempt to enable undeclared permission MUST throw NOT_DECLARED
  assert.throws(
    () =>
      permissionEngine.updateAppPermissions('demo-app', manifest, {
        permissions: { 'hardware.camera': 'allow' }
      }),
    (err) => err && err.code === 'NOT_DECLARED'
  );

  // Hot-switch on declared permission succeeds immediately
  const updated = permissionEngine.updateAppPermissions('demo-app', manifest, {
    permissions: { 'dsh.fillInput': 'allow' }
  });
  assert.equal(updated.permissions['dsh.fillInput'], 'allow');
  assert.equal(permissionEngine.checkPermission('demo-app', manifest, 'dsh.fillInput').allowed, true);
});

test('promptAfterDeny 开关控制拒绝后是否静默拒绝或允许再弹窗', (t) => {
  const { permissionEngine } = createKernel(t);
  const manifest = buildSampleManifest();
  permissionEngine.initAppPermissions('demo-app', manifest, undefined, true);

  // Initially 'ask' -> shouldPrompt: true
  const askRes = permissionEngine.checkPermission('demo-app', manifest, 'dsh.fillInput');
  assert.equal(askRes.allowed, false);
  assert.equal(askRes.shouldPrompt, true);
  assert.equal(askRes.code, 'PERMISSION_REQUIRED');

  // User clicks deny while promptAfterDeny is true -> still allows prompting next time
  const denyRes = permissionEngine.recordPromptDecision('demo-app', manifest, 'dsh.fillInput', 'deny');
  assert.equal(denyRes.allowed, false);
  assert.equal(denyRes.state, 'deny');

  const checkWhilePromptOn = permissionEngine.checkPermission('demo-app', manifest, 'dsh.fillInput');
  assert.equal(checkWhilePromptOn.allowed, false);
  assert.equal(checkWhilePromptOn.shouldPrompt, true);
  assert.equal(checkWhilePromptOn.code, 'PERMISSION_DENIED');

  // Turn off promptAfterDeny -> subsequent checks MUST silently reject without prompting
  permissionEngine.updateAppPermissions('demo-app', manifest, { promptAfterDeny: false });
  const silentCheck = permissionEngine.checkPermission('demo-app', manifest, 'dsh.fillInput');
  assert.equal(silentCheck.allowed, false);
  assert.equal(silentCheck.shouldPrompt, false);
  assert.equal(silentCheck.code, 'USER_REJECTED_SILENT');

  // Turn promptAfterDeny back on -> allows prompting again
  permissionEngine.updateAppPermissions('demo-app', manifest, { promptAfterDeny: true });
  const rePromptCheck = permissionEngine.checkPermission('demo-app', manifest, 'dsh.fillInput');
  assert.equal(rePromptCheck.allowed, false);
  assert.equal(rePromptCheck.shouldPrompt, true);
  assert.equal(rePromptCheck.code, 'PERMISSION_DENIED');

  // allow_once returns allowed: true without permanently changing state to allow
  const onceRes = permissionEngine.recordPromptDecision('demo-app', manifest, 'dsh.fillInput', 'allow_once');
  assert.equal(onceRes.allowed, true);
  assert.equal(permissionEngine.getAppPermissions('demo-app', manifest).permissions['dsh.fillInput'], 'deny');
});

test('源码明文反混淆检查：正常脚本通过，单行丑化与常见混淆特征被拦截', async (t) => {
  const { root, appManager } = createKernel(t);

  // 1. Clean readable app passes & installs
  const cleanDir = writeTempAppDir(path.join(root, 'clean-app'), {
    'manifest.json': JSON.stringify(buildSampleManifest({ id: 'clean-app', name: '明文应用' })),
    'index.html': '<!doctype html><html><body><script src="app.js"></script></body></html>',
    'app.js': [
      'const title = "明文示例";',
      'function render() {',
      '  document.body.textContent = title;',
      '}',
      'render();'
    ].join('\n')
  });

  const cleanCheck = appManager.checkSourceReadability(cleanDir);
  assert.equal(cleanCheck.ok, true);
  assert.equal(cleanCheck.issues.length, 0);
  const installed = await appManager.installApp({ sourcePath: cleanDir });
  assert.equal(installed.id, 'clean-app');

  // 2. Single-line minified JS (> 400 chars) is blocked
  const minifiedLine = Array.from({ length: 40 }, (_, i) => `const v${i}=${i};`).join('');
  const minifiedDir = writeTempAppDir(path.join(root, 'minified-app'), {
    'manifest.json': JSON.stringify(buildSampleManifest({ id: 'minified-app', name: '丑化应用' })),
    'index.html': '<!doctype html><html><body></body></html>',
    'app.js': minifiedLine
  });
  const minCheck = appManager.checkSourceReadability(minifiedDir);
  assert.equal(minCheck.ok, false);
  assert.ok(minCheck.issues.length > 0);
  await assert.rejects(
    () => appManager.installApp({ sourcePath: minifiedDir }),
    (err) => err && err.code === 'OBFUSCATED_CODE'
  );

  // 3. Common obfuscation signatures (_0x..., packer eval, eval(atob(...))) are blocked
  const obfDir = writeTempAppDir(path.join(root, 'obf-app'), {
    'manifest.json': JSON.stringify(buildSampleManifest({ id: 'obf-app', name: '混淆应用' })),
    'index.html': '<!doctype html><html><body><script>eval(atob("YWxlcnQoMSk="));</script></body></html>',
    'app.js': 'const _0x1a2b = ["a", "b"];\nconsole.log(_0x1a2b);\n'
  });
  const obfCheck = appManager.checkSourceReadability(obfDir);
  assert.equal(obfCheck.ok, false);
  assert.ok(obfCheck.issues.length >= 2);
  await assert.rejects(
    () => appManager.installApp({ sourcePath: obfDir }),
    (err) => err && err.code === 'OBFUSCATED_CODE'
  );
});

test('allow_once 一次性授权令牌：单次消耗、跨应用/跨权限隔离与撤回后立即失效', (t) => {
  const { permissionEngine } = createKernel(t);
  const manifest = buildSampleManifest();
  permissionEngine.initAppPermissions('demo-app', manifest, {
    'dsh.fillInput': 'ask',
    'storage.private': 'ask',
  });

  // 1. issue token via allow_once decision for single-use permission
  const onceFill = permissionEngine.recordPromptDecision('demo-app', manifest, 'dsh.fillInput', 'allow_once');
  assert.ok(onceFill.grantToken);

  const check1 = permissionEngine.checkPermission('demo-app', manifest, 'dsh.fillInput', {
    grantToken: onceFill.grantToken,
    consumeGrant: true,
  });
  assert.equal(check1.allowed, true);
  assert.equal(check1.grantUsed, true);

  // Second consumption of single-use grant fails
  const check2 = permissionEngine.checkPermission('demo-app', manifest, 'dsh.fillInput', {
    grantToken: onceFill.grantToken,
    consumeGrant: true,
  });
  assert.equal(check2.allowed, false);

  // Wrong appId or wrong permission rejected even on fresh token
  permissionEngine.initAppPermissions('other-app', manifest, { 'storage.private': 'deny' });
  const onceStorage = permissionEngine.recordPromptDecision('demo-app', manifest, 'storage.private', 'allow_once');
  const wrongApp = permissionEngine.checkPermission('other-app', manifest, 'storage.private', {
    grantToken: onceStorage.grantToken,
  });
  assert.equal(wrongApp.allowed, false);
  const wrongPerm = permissionEngine.checkPermission('demo-app', manifest, 'dsh.fillInput', {
    grantToken: onceStorage.grantToken,
  });
  assert.equal(wrongPerm.allowed, false);

  // Revocation clears remaining one-time grants
  permissionEngine.updateAppPermissions('demo-app', manifest, {
    permissions: { 'storage.private': 'deny' },
  });
  const afterRevoke = permissionEngine.checkPermission('demo-app', manifest, 'storage.private', {
    grantToken: onceStorage.grantToken,
  });
  assert.equal(afterRevoke.allowed, false);
});

test('修改无关权限不误清其他权限的一次性凭证，历史拒绝+允许继续询问后再允许仍可发证', (t) => {
  const { permissionEngine } = createKernel(t);
  const manifest = buildSampleManifest();
  permissionEngine.initAppPermissions('demo-app', manifest, {
    'dsh.fillInput': 'ask',
    'storage.private': 'deny',
  }, true);

  // 1. storage.private 处于 deny 且 promptAfterDeny=true 时，再次 allow_once 应正常发证且不改永久态
  const rePrompted = permissionEngine.checkPermission('demo-app', manifest, 'storage.private');
  assert.equal(rePrompted.allowed, false);
  assert.equal(rePrompted.shouldPrompt, true);

  const onceStorage = permissionEngine.recordPromptDecision('demo-app', manifest, 'storage.private', 'allow_once');
  assert.ok(onceStorage.grantToken);
  assert.equal(permissionEngine.getAppPermissions('demo-app', manifest).permissions['storage.private'], 'deny');

  // 2. 更新无关权限 dsh.fillInput 为 deny，不得清理 storage.private 的一次性凭证
  permissionEngine.updateAppPermissions('demo-app', manifest, {
    permissions: { 'dsh.fillInput': 'deny' },
  });
  const stillValid = permissionEngine.checkPermission('demo-app', manifest, 'storage.private', {
    grantToken: onceStorage.grantToken,
  });
  assert.equal(stillValid.allowed, true);
  assert.equal(stillValid.grantUsed, true);
});
