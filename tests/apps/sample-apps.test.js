import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkApp } from '../../tools/check-app.js';
import { packApp } from '../../tools/pack-app.js';
import { connectSse, createTempEnv } from '../helpers/test-env.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '../..');
const APPS_DIR = path.join(PROJECT_ROOT, 'apps');
const SAMPLE_IDS = ['note-book', 'music', 'hongguo'];

const JSON_HEADERS = { 'Content-Type': 'application/json' };

async function installFromDir(env, appId, extra = {}) {
  const res = await fetch(`${env.url}/api/apps/install`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ sourcePath: path.join(APPS_DIR, appId), ...extra })
  });
  const json = await res.json();
  assert.equal(res.status, 200, `安装 ${appId} 失败: ${JSON.stringify(json)}`);
  return json;
}

async function patchPermissions(env, appId, permissions, extra = {}) {
  const res = await fetch(`${env.url}/api/apps/${appId}/permissions`, {
    method: 'PATCH',
    headers: JSON_HEADERS,
    body: JSON.stringify({ permissions, ...extra })
  });
  assert.equal(res.status, 200, `热开关 ${appId} 失败: ${await res.clone().text()}`);
  return res.json();
}

async function postJson(env, urlPath, body = {}) {
  const res = await fetch(`${env.url}${urlPath}`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(body)
  });
  return { status: res.status, json: await res.json() };
}

function readManifest(appId) {
  return JSON.parse(fs.readFileSync(path.join(APPS_DIR, appId, 'manifest.json'), 'utf8'));
}

test('三款样本应用全部通过 check-app 自检，并能打成 .dshphone 包再自检', (t) => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-sample-pack-'));
  t.after(() => fs.rmSync(outDir, { recursive: true, force: true }));

  for (const appId of SAMPLE_IDS) {
    const dirCheck = checkApp(path.join(APPS_DIR, appId));
    assert.equal(dirCheck.ok, true, `${appId} 目录自检失败: ${dirCheck.errors.join('; ')}`);

    const outPkg = path.join(outDir, `${appId}.dshphone`);
    const packed = packApp(path.join(APPS_DIR, appId), { outPath: outPkg });
    assert.equal(packed.ok, true);

    const pkgCheck = checkApp(outPkg);
    assert.equal(pkgCheck.ok, true, `${appId} 包自检失败: ${pkgCheck.errors.join('; ')}`);
  }
});

test('三款样本应用装入后：低风险默认开、中风险走默认规则、高风险强制关，基础页面与静态资源照常打开', async (t) => {
  const env = await createTempEnv();
  t.after(() => env.cleanup());

  for (const appId of SAMPLE_IDS) {
    const installJson = await installFromDir(env, appId);
    const manifest = readManifest(appId);
    const states = installJson.permissions.permissions;
    const declared = [...manifest.permissions.required, ...manifest.permissions.optional].map((p) => p.id);

    // 清单声明的每项权限都必须有初始状态，并严格遵循三档规则
    assert.deepEqual(Object.keys(states).sort(), [...declared].sort());
    for (const permId of declared) {
      if (['ui.window', 'ui.fullscreen', 'ui.pip', 'storage.private', 'device.appearance'].includes(permId)) {
        assert.equal(states[permId], 'allow', `${appId} 低风险 ${permId} 应默认 allow`);
      }
      if (permId === 'system.localBackend') {
        assert.equal(states[permId], 'deny', `${appId} 高风险 ${permId} 必须默认 deny`);
      }
    }
    assert.equal(states['ui.window'], 'allow');
    assert.equal(states['storage.private'], 'allow');

    // 入口页与脚本样式都能打开，且带严格隔离 CSP
    const pageRes = await fetch(`${env.url}/app-runtime/${appId}/index.html`);
    assert.equal(pageRes.status, 200);
    assert.match(pageRes.headers.get('content-security-policy') || '', /connect-src 'none'/);
    for (const asset of ['app.js', 'style.css', 'icon.svg']) {
      const assetRes = await fetch(`${env.url}/app-runtime/${appId}/${asset}`);
      assert.equal(assetRes.status, 200, `${appId}/${asset} 无法访问`);
    }
  }

  // 红果默认偏好紧凑小屏形态（可由用户随时切换到大手机或居中平板）
  const listRes = await fetch(`${env.url}/api/apps`);
  const listJson = await listRes.json();
  assert.deepEqual(listJson.apps.map((a) => a.id).sort(), [...SAMPLE_IDS].sort());
  const hongguo = listJson.apps.find((a) => a.id === 'hongguo');
  assert.equal(hongguo.manifest.window.defaultMode, 'mini');
});

test('便签样本：缺权限被拦、热开关后填 DSH 输入框不自动发、快捷按钮点击回传、写剪贴板、单文件导入导出与跨应用传数据权限', async (t) => {
  const env = await createTempEnv();
  t.after(() => env.cleanup());
  const sse = await connectSse(env.url, env.trackCleanup);
  await sse.waitForEvent('connected');

  await installFromDir(env, 'note-book');

  // 1. 私有存储是低风险，默认可用，基础功能无需任何弹窗
  const kvRes = await fetch(`${env.url}/api/apps/note-book/storage/notes`, {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify({ value: [{ id: 'n1', title: '买牛奶', content: '2 盒' }] })
  });
  assert.equal(kvRes.status, 200);

  // 2. 中风险默认 ask：未批准前调用填框被拦（403），草稿不变
  const blocked = await postJson(env, '/api/apps/note-book/dsh/fillInput', { text: '未授权草稿' });
  assert.equal(blocked.status, 403);
  const draftBefore = await (await fetch(`${env.url}/api/preview/dsh-state`)).json();
  assert.equal(draftBefore.state.inputDraft, '');

  // 3. 便签没有声明高风险读剪贴板与直接发消息，请求返回 NOT_DECLARED（403）
  const notDeclaredRead = await postJson(env, '/api/apps/note-book/bridge/clipboard', { action: 'read' });
  assert.equal(notDeclaredRead.status, 403);
  assert.equal(notDeclaredRead.json.error.code, 'NOT_DECLARED');
  const notDeclaredSend = await postJson(env, '/api/apps/note-book/dsh/sendMessage', { text: '偷偷发' });
  assert.equal(notDeclaredSend.status, 403);
  assert.equal(notDeclaredSend.json.error.code, 'NOT_DECLARED');

  // 4. 热开关批准浅层 DSH 配合后，填框只填不发
  await patchPermissions(env, 'note-book', {
    'dsh.fillInput': 'allow',
    'dsh.quickButton': 'allow',
    'clipboard.write': 'allow',
    'files.pickSingle': 'allow',
    'files.saveSingle': 'allow',
    'apps.shareData': 'allow'
  });

  const fillOk = await postJson(env, '/api/apps/note-book/dsh/fillInput', { text: '便签：买牛奶 2 盒' });
  assert.equal(fillOk.status, 200);
  const draftAfter = await (await fetch(`${env.url}/api/preview/dsh-state`)).json();
  assert.equal(draftAfter.state.inputDraft, '便签：买牛奶 2 盒');
  assert.equal(draftAfter.state.quotaUsed.calls, 0, '填框不应触发任何大模型额度消耗');
  assert.equal(draftAfter.state.chats.filter((c) => c.appId === 'note-book').length, 0, '填框不应自动发送消息');

  // 5. 快捷按钮：挂载 -> 在预览台点击 -> SSE 回传到应用
  const mount = await postJson(env, '/api/apps/note-book/dsh/registerQuickButton', {
    id: 'quick-note',
    label: '记一条便签'
  });
  assert.equal(mount.status, 200);
  const clickRes = await postJson(env, '/api/preview/dsh-state', {
    action: 'triggerQuickButton',
    appId: 'note-book',
    actionId: 'quick-note'
  });
  assert.equal(clickRes.status, 200);
  const clickEvt = await sse.waitForEvent(
    'dsh.quickClick',
    (e) => e.data?.appId === 'note-book' && e.data?.actionId === 'quick-note'
  );
  assert.equal(clickEvt.data.actionId, 'quick-note');

  // 6. 写剪贴板
  const clip = await postJson(env, '/api/apps/note-book/bridge/clipboard', {
    action: 'write',
    text: '复制这条便签'
  });
  assert.equal(clip.status, 200);

  // 7. 单文件导入（手选）与导出（手选保存）
  const pickRes = await fetch(`${env.url}/api/apps/note-book/bridge/file-pick`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ name: '导入.md', mime: 'text/markdown', content: '# 导入的便签' })
  });
  assert.equal(pickRes.status, 200);
  const picked = await pickRes.json();
  assert.match(picked.handle, /^pick_/);
  const pickedBack = await fetch(`${env.url}/api/apps/note-book/bridge/file-pick/${picked.handle}`);
  assert.equal(await pickedBack.text(), '# 导入的便签');

  const saveRes = await postJson(env, '/api/apps/note-book/bridge/file-save', {
    suggestedName: 'export.md',
    content: '# 导出的便签'
  });
  assert.equal(saveRes.status, 200);
  const downloaded = await fetch(`${env.url}/api/apps/note-book/bridge/file-save/${saveRes.json.token}`);
  assert.equal(downloaded.status, 200);
  assert.equal(await downloaded.text(), '# 导出的便签');

  // 8. 另一个应用拿不到便签的句柄
  await installFromDir(env, 'music');
  await patchPermissions(env, 'music', { 'files.pickSingle': 'allow' });
  const foreign = await fetch(`${env.url}/api/apps/music/bridge/file-pick/${picked.handle}`);
  assert.equal(foreign.status, 404);

  sse.close();
});

test('音乐应用：本地音轨/媒体探测保留完整，开启高风险本地后台后自动拉起并返回真实曲库服务', async (t) => {
  const env = await createTempEnv();
  t.after(() => env.cleanup());

  await installFromDir(env, 'music');

  // 1. 内置离线 WAV 音轨可直接取得且体积正确
  for (const name of ['morning-breeze.wav', 'night-lofi.wav']) {
    const wavRes = await fetch(`${env.url}/app-runtime/music/assets/${name}`);
    assert.equal(wavRes.status, 200);
    assert.match(wavRes.headers.get('content-type') || '', /audio\/wav/);
    const bytes = Buffer.from(await wavRes.arrayBuffer());
    assert.equal(bytes.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.equal(bytes.length, 176444);
  }

  // 2. 清单与页面不再包含任何 example.com / example.org 占位域名
  const musicHtml = await (await fetch(`${env.url}/app-runtime/music/index.html`)).text();
  const musicManifest = await (await fetch(`${env.url}/app-runtime/music/manifest.json`)).text();
  assert.doesNotMatch(musicHtml, /example\.(com|org)/i);
  assert.doesNotMatch(musicManifest, /example\.(com|org)/i);

  // 3. 未批准 files.pickSingle 时不能手选文件；批准后可执行 ffprobe 探测
  const wavBytes = fs.readFileSync(path.join(APPS_DIR, 'music', 'assets', 'morning-breeze.wav'));
  const pickRes = await fetch(`${env.url}/api/apps/music/bridge/file-pick`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ name: 'track.wav', mime: 'audio/wav', contentBase64: wavBytes.toString('base64') })
  });
  assert.equal(pickRes.status, 403, '未批准 files.pickSingle 时不能手选文件');

  await patchPermissions(env, 'music', {
    'files.pickSingle': 'allow',
    'lifecycle.background': 'allow'
  });
  const pick2 = await fetch(`${env.url}/api/apps/music/bridge/file-pick`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ name: 'track.wav', mime: 'audio/wav', contentBase64: wavBytes.toString('base64') })
  });
  assert.equal(pick2.status, 200);
  const picked = await pick2.json();
  assert.equal(picked.size, 176444);

  const denied = await postJson(env, '/api/apps/music/tools/run', {
    action: 'media.probe',
    input: picked.handle
  });
  assert.equal(denied.status, 403);

  const perms = await (await fetch(`${env.url}/api/apps/music/permissions`)).json();
  assert.equal(perms.permissions.permissions['lifecycle.background'], 'allow');

  // 4. 开启高风险 system.localBackend 后，代理请求直接自动拉起音乐后台并响应 ping
  await patchPermissions(env, 'music', { 'system.localBackend': 'allow' });
  const ping = await postJson(env, '/api/apps/music/backend/proxy/api', { method: 'ping', params: {} });
  assert.equal(ping.status, 200, JSON.stringify(ping.json));
  assert.equal(ping.json.ok, true);
  assert.equal(ping.json.data.alive, true);
  await postJson(env, '/api/apps/music/backend/kill');

  // 5. 批准 tools.mediaRun 后，用本机真实 ffprobe 读取手选音轨
  const toolsStatus = await (await fetch(`${env.url}/api/tools/status`)).json();
  if (!toolsStatus.tools?.ffprobe?.available) {
    t.diagnostic('本机无 ffprobe，跳过真实音轨探测');
    return;
  }
  await patchPermissions(env, 'music', { 'tools.mediaRun': 'allow' });
  const probe = await postJson(env, '/api/apps/music/tools/run', {
    action: 'media.probe',
    input: picked.handle
  });
  assert.equal(probe.status, 200, JSON.stringify(probe.json));
  const audioStream = probe.json.probe.streams.find((s) => s.codec_type === 'audio');
  assert.ok(audioStream, '应能探测到音频流');
  assert.equal(Number(audioStream.sample_rate), 22050);
  assert.ok(Math.abs(Number(probe.json.probe.format.duration) - 4) < 0.2);

  // 6. 音乐未声明 media.transcode，请求必须被拒
  const undeclared = await postJson(env, '/api/apps/music/tools/run', {
    action: 'media.transcode',
    input: picked.handle,
    options: { format: 'mp3' }
  });
  assert.equal(undeclared.status, 403);
  assert.equal(undeclared.json.error.code, 'NOT_DECLARED');
});

test('红果应用：不含 example.com 占位，未开高风险本地后台被拒，开启后经代理自动拉起真实片源后端并正常停杀', async (t) => {
  const env = await createTempEnv();
  t.after(() => env.cleanup());
  const sse = await connectSse(env.url, env.trackCleanup);
  await sse.waitForEvent('connected');

  const installJson = await installFromDir(env, 'hongguo');
  assert.equal(installJson.permissions.permissions['system.localBackend'], 'deny');

  // 1. 基础界面照常打开，且不再包含 example.com / example.org
  const pageRes = await fetch(`${env.url}/app-runtime/hongguo/index.html`);
  assert.equal(pageRes.status, 200);
  const manifestText = await (await fetch(`${env.url}/app-runtime/hongguo/manifest.json`)).text();
  assert.doesNotMatch(manifestText, /example\.(com|org)/i);

  // 2. 高风险未批准：启动后台与代理均被拒
  const denyStart = await postJson(env, '/api/apps/hongguo/backend/start');
  assert.equal(denyStart.status, 403);
  const denyProxy = await postJson(env, '/api/apps/hongguo/backend/proxy/api', { method: 'ping' });
  assert.equal(denyProxy.status, 403);

  // 3. 批准高风险本地后台后，无需手调 start，经小手机代理直接自动拉起红果真后端并响应 ping
  await patchPermissions(env, 'hongguo', { 'system.localBackend': 'allow' });
  const pingRes = await postJson(env, '/api/apps/hongguo/backend/proxy/api', { method: 'ping', params: {} });
  assert.equal(pingRes.status, 200, JSON.stringify(pingRes.json));
  assert.equal(pingRes.json.ok, true);
  assert.equal(pingRes.json.data.alive, true);
  assert.equal(pingRes.json.data.source, 'hongguo');

  await sse.waitForEvent(
    'backend.status',
    (e) => e.data?.appId === 'hongguo' && e.data?.status === 'running'
  );

  // 4. 热关闭高风险权限后，代理立即被拒；再强杀确认干净
  await patchPermissions(env, 'hongguo', { 'system.localBackend': 'deny' });
  const deniedAgain = await postJson(env, '/api/apps/hongguo/backend/proxy/api', { method: 'ping' });
  assert.equal(deniedAgain.status, 403);
  const killRes = await postJson(env, '/api/apps/hongguo/backend/kill');
  assert.equal(killRes.status, 200);
  const status = await (await fetch(`${env.url}/api/apps/hongguo/backend/status`)).json();
  assert.equal(status.running, false);

  sse.close();
});

test('样本应用覆盖升级：私有存储、权限选择、窗口记忆全部保留，新增权限按默认规则补齐，卸载后清零', async (t) => {
  const env = await createTempEnv();
  t.after(() => env.cleanup());

  // 复制便签作为 v1.0.0，再复制一份改成 v1.1.0 并新增两条权限
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-sample-upgrade-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const v2Dir = path.join(workDir, 'note-book-v2');
  fs.cpSync(path.join(APPS_DIR, 'note-book'), v2Dir, { recursive: true });
  const v2Manifest = readManifest('note-book');
  v2Manifest.version = '1.1.0';
  v2Manifest.permissions.optional.push(
    { id: 'lifecycle.notify', reason: '新版本：到点用桌面通知提醒你' },
    { id: 'clipboard.read', reason: '新版本：读取剪贴板快速新建便签（高风险）' }
  );
  fs.writeFileSync(path.join(v2Dir, 'manifest.json'), JSON.stringify(v2Manifest, null, 2), 'utf8');

  await installFromDir(env, 'note-book');

  // 用户产生数据：便签内容、窗口记忆、手动改过的权限（关掉一个低风险、开一个中风险）
  await fetch(`${env.url}/api/apps/note-book/storage/notes`, {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify({ value: [{ id: 'keep-1', title: '升级后也要在', content: '不能丢' }] })
  });
  await fetch(`${env.url}/api/apps/note-book/files/备份/说明.txt`, {
    method: 'PUT',
    headers: { 'Content-Type': 'text/plain' },
    body: '私有文件内容'
  });
  const winRes = await fetch(`${env.url}/api/apps/note-book/window`, {
    method: 'PATCH',
    headers: JSON_HEADERS,
    body: JSON.stringify({ mode: 'large', width: 640, height: 820 })
  });
  assert.equal(winRes.status, 200);
  await patchPermissions(
    env,
    'note-book',
    { 'clipboard.write': 'allow', 'device.appearance': 'deny' },
    { promptAfterDeny: false }
  );

  // 覆盖升级
  const upgradeRes = await fetch(`${env.url}/api/apps/install`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ sourcePath: v2Dir })
  });
  assert.equal(upgradeRes.status, 200);
  const upgradeJson = await upgradeRes.json();
  assert.equal(upgradeJson.app.manifest.version, '1.1.0');
  assert.equal(upgradeJson.app.id, 'note-book');

  // 数据与窗口记忆保留
  const notes = await (await fetch(`${env.url}/api/apps/note-book/storage/notes`)).json();
  assert.equal(notes.value[0].id, 'keep-1');
  const priv = await fetch(`${env.url}/api/apps/note-book/files/${encodeURIComponent('备份')}/${encodeURIComponent('说明.txt')}`);
  assert.equal(await priv.text(), '私有文件内容');
  const appInfo = await (await fetch(`${env.url}/api/apps/note-book`)).json();
  assert.equal(appInfo.app.windowState.width, 640);
  assert.equal(appInfo.app.windowState.mode, 'large');

  // 旧权限选择保留，新权限按默认规则补齐（中风险 ask、高风险 deny）
  const perms = (await (await fetch(`${env.url}/api/apps/note-book/permissions`)).json()).permissions;
  assert.equal(perms.promptAfterDeny, false);
  assert.equal(perms.permissions['clipboard.write'], 'allow');
  assert.equal(perms.permissions['device.appearance'], 'deny');
  assert.equal(perms.permissions['lifecycle.notify'], 'ask');
  assert.equal(perms.permissions['clipboard.read'], 'deny');

  // 彻底卸载：代码、存储、权限、窗口记忆全清
  const delRes = await fetch(`${env.url}/api/apps/note-book`, { method: 'DELETE' });
  assert.equal(delRes.status, 200);
  for (const rel of [
    path.join('apps-installed', 'note-book'),
    path.join('storage', 'note-book'),
    path.join('cache', 'note-book'),
    path.join('permissions', 'note-book.json')
  ]) {
    assert.equal(fs.existsSync(path.join(env.dataDir, rel)), false, `${rel} 应已被删除`);
  }
  const windowState = JSON.parse(fs.readFileSync(path.join(env.dataDir, 'window-state.json'), 'utf8'));
  assert.equal(Object.hasOwn(windowState, 'note-book'), false);
});
