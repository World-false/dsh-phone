import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { connectSse, createTempEnv, writeTempAppDir } from '../helpers/test-env.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BACKEND_SDK_PATH = path.resolve(__dirname, '../../sdk/backend-sdk.js');

function isPidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntilPidDead(pid, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !isPidAlive(pid);
}

test('集成：backend-host 权限拦截、真实子进程拉起 /health、Token 校验 403、代理 200 与强杀/卸载彻底退出', async (t) => {
  const env = await createTempEnv();
  t.after(() => env.cleanup());

  const sse = await connectSse(env.url, env.trackCleanup);
  await sse.waitForEvent('connected');

  const backendSdkUrl = pathToFileURL(BACKEND_SDK_PATH).href;

  const appSrc = writeTempAppDir(path.join(env.tempDir, 'backend-app-src'), {
    'manifest.json': JSON.stringify({
      id: 'backend-demo',
      name: '带本地后台应用',
      version: '1.0.0',
      entry: 'index.html',
      backend: {
        enabled: true,
        entry: 'backend/index.js',
        healthPath: '/health'
      },
      permissions: {
        required: [{ id: 'ui.window', reason: '界面展示' }],
        optional: [{ id: 'system.localBackend', reason: '运行应用自带本地后台服务' }]
      }
    }),
    'index.html': '<!doctype html><html><body>ok</body></html>',
    'backend/index.js': `import { createBackendApp } from ${JSON.stringify(backendSdkUrl)};

const app = createBackendApp({
  async onRequest(req, res, { env, url }) {
    if (req.method === 'GET' && url.pathname === '/whoami') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        ok: true,
        appId: env.appId,
        port: env.port,
        dataDir: env.dataDir,
        pid: process.pid,
        seenTokenHeader: req.headers['x-dsh-ipc-token'] ? 'present' : 'missing'
      }));
      return;
    }
  }
});

await app.start();
`
  });

  // 1. Install app (high-risk system.localBackend defaults to deny)
  const installRes = await fetch(`${env.url}/api/apps/install`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sourcePath: appSrc })
  });
  assert.equal(installRes.status, 200);
  const installJson = await installRes.json();
  assert.equal(installJson.permissions.permissions['system.localBackend'], 'deny');

  // 2. Starting backend without system.localBackend permission returns 403
  const deniedStart = await fetch(`${env.url}/api/apps/backend-demo/backend/start`, {
    method: 'POST'
  });
  assert.equal(deniedStart.status, 403);

  // 3. Grant system.localBackend via hot-switch
  const grantRes = await fetch(`${env.url}/api/apps/backend-demo/permissions`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ permissions: { 'system.localBackend': 'allow' } })
  });
  assert.equal(grantRes.status, 200);

  // 4. Start backend -> passes /health and emits backend.status running
  const startRes = await fetch(`${env.url}/api/apps/backend-demo/backend/start`, {
    method: 'POST'
  });
  assert.equal(startRes.status, 200);
  const startJson = await startRes.json();
  assert.equal(startJson.running, true);
  assert.ok(Number.isInteger(startJson.pid) && startJson.pid > 0);
  assert.ok(Number.isInteger(startJson.port) && startJson.port > 0);
  assert.equal(isPidAlive(startJson.pid), true);

  await sse.waitForEvent(
    'backend.status',
    (e) => e.data?.appId === 'backend-demo' && e.data?.status === 'running'
  );

  // 5. Proxy request through PhoneServer succeeds (token injected by host)
  const proxyRes = await fetch(`${env.url}/api/apps/backend-demo/backend/proxy/whoami`);
  assert.equal(proxyRes.status, 200);
  const proxyJson = await proxyRes.json();
  assert.equal(proxyJson.appId, 'backend-demo');
  assert.equal(proxyJson.seenTokenHeader, 'present');
  assert.ok(proxyJson.dataDir.endsWith(path.join('storage', 'backend-demo', 'backend')));

  // 6. Direct request to backend port WITHOUT token or with wrong token returns 403 FORBIDDEN
  const directNoToken = await fetch(`http://127.0.0.1:${startJson.port}/whoami`);
  assert.equal(directNoToken.status, 403);
  const directNoTokenJson = await directNoToken.json();
  assert.equal(directNoTokenJson.error.code, 'FORBIDDEN');

  const directBadToken = await fetch(`http://127.0.0.1:${startJson.port}/health`, {
    headers: { 'x-dsh-ipc-token': 'wrong-token' }
  });
  assert.equal(directBadToken.status, 403);

  // 7. Kill backend -> process exits completely
  const killRes = await fetch(`${env.url}/api/apps/backend-demo/backend/kill`, {
    method: 'POST'
  });
  assert.equal(killRes.status, 200);
  assert.equal(await waitUntilPidDead(startJson.pid), true);

  const statusAfterKill = await fetch(`${env.url}/api/apps/backend-demo/backend/status`);
  assert.equal(statusAfterKill.status, 200);
  assert.equal((await statusAfterKill.json()).running, false);

  // 8. Re-start backend, then uninstall app -> hooks.onBeforeUninstall kills process & wipes files
  const restartRes = await fetch(`${env.url}/api/apps/backend-demo/backend/start`, {
    method: 'POST'
  });
  assert.equal(restartRes.status, 200);
  const restartJson = await restartRes.json();
  assert.equal(isPidAlive(restartJson.pid), true);

  const uninstallRes = await fetch(`${env.url}/api/apps/backend-demo`, {
    method: 'DELETE'
  });
  assert.equal(uninstallRes.status, 200);
  assert.equal(await waitUntilPidDead(restartJson.pid), true);

  sse.close();
});
