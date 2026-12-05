import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createConfigStore } from '../../server/config-store.js';
import { createStorageManager } from '../../server/storage-manager.js';
import { createPermissionEngine } from '../../server/permission-engine.js';
import { createAppManager } from '../../server/app-manager.js';
import { createNetProxy } from '../../server/net-proxy.js';
import { createTempEnv, writeTempAppDir } from '../helpers/test-env.js';

function startLocalHttpServer(handler) {
  const server = http.createServer(handler);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        port: addr.port,
        url: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise((res) => {
            server.closeAllConnections?.();
            server.close(() => res());
          })
      });
    });
  });
}

test('集成：net-proxy 白名单放行、非白名单拦截、未授权内网/重定向拦截与 Range 206 媒体流代理', async (t) => {
  const mediaPayload = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ');

  // 1. Simulated whitelisted external API & redirector
  let lanServerUrl = '';
  const apiServer = await startLocalHttpServer((req, res) => {
    if (req.url === '/hello') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, from: 'api.example.com' }));
      return;
    }
    if (req.url === '/redirect-to-lan') {
      res.writeHead(302, { Location: `${lanServerUrl}/secret` });
      res.end();
      return;
    }
    res.writeHead(404).end();
  });
  t.after(() => apiServer.close());

  // 2. Simulated whitelisted CDN media server supporting HTTP Range
  const cdnServer = await startLocalHttpServer((req, res) => {
    const rangeHeader = req.headers.range;
    if (rangeHeader) {
      const match = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader);
      if (match) {
        const start = Number(match[1]);
        const end = match[2] ? Math.min(Number(match[2]), mediaPayload.length - 1) : mediaPayload.length - 1;
        const slice = mediaPayload.subarray(start, end + 1);
        res.writeHead(206, {
          'Content-Type': 'video/mp4',
          'Accept-Ranges': 'bytes',
          'Content-Range': `bytes ${start}-${end}/${mediaPayload.length}`,
          'Content-Length': slice.length
        });
        res.end(slice);
        return;
      }
    }
    res.writeHead(200, {
      'Content-Type': 'video/mp4',
      'Accept-Ranges': 'bytes',
      'Content-Length': mediaPayload.length
    });
    res.end(mediaPayload);
  });
  t.after(() => cdnServer.close());

  // 3. Simulated non-whitelisted external server
  const evilServer = await startLocalHttpServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('from-evil-domain');
  });
  t.after(() => evilServer.close());

  // 4. Simulated local/LAN internal server
  const lanServer = await startLocalHttpServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ secret: 'local-lan-service' }));
  });
  lanServerUrl = lanServer.url;
  t.after(() => lanServer.close());

  // Wire TempEnv with custom localTestDomains so zero real DNS/internet calls occur
  const localTestDomains = new Map([
    ['api.example.com', apiServer.url],
    ['cdn.example.com', cdnServer.url],
    ['evil.example.org', evilServer.url]
  ]);

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-netproxy-test-'));
  const dataDir = path.join(tempRoot, 'data');
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

  const configStore = createConfigStore({ dataDir });
  configStore.load();
  const storageManager = createStorageManager({ dataDir });
  const permissionEngine = createPermissionEngine({ dataDir, configStore });
  const appManager = createAppManager({ dataDir, permissionEngine, storageManager, configStore });
  const customNetProxy = createNetProxy({
    appManager,
    permissionEngine,
    localTestDomains,
    lookup: async () => ['93.184.216.34']
  });

  const netEnv = await createTempEnv({
    dataDir,
    extensions: { netProxy: customNetProxy }
  });
  t.after(() => netEnv.cleanup());

  const appSrc = writeTempAppDir(path.join(tempRoot, 'net-app'), {
    'manifest.json': JSON.stringify({
      id: 'net-app',
      name: '联网测试应用',
      version: '1.0.0',
      entry: 'index.html',
      permissions: {
        required: [{ id: 'ui.window', reason: '展示界面' }],
        optional: [
          { id: 'net.whitelist', reason: '请求白名单接口' },
          { id: 'net.mediaProxy', reason: '代理播放媒体流' },
          { id: 'net.unrestricted', reason: '无限制联网' },
          { id: 'net.localLan', reason: '访问局域网服务' }
        ]
      },
      whitelistDomains: ['api.example.com', 'cdn.example.com']
    }),
    'index.html': '<!doctype html><html><body>ok</body></html>'
  });

  const installRes = await fetch(`${netEnv.url}/api/apps/install`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sourcePath: appSrc,
      decisions: {
        'net.whitelist': 'allow',
        'net.mediaProxy': 'allow'
      }
    })
  });
  assert.equal(installRes.status, 200);

  // 1. Whitelisted domain succeeds
  const okRes = await fetch(`${netEnv.url}/api/apps/net-app/net/request`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://api.example.com/hello' })
  });
  assert.equal(okRes.status, 200);
  const okJson = await okRes.json();
  assert.equal(okJson.status, 200);
  assert.equal(okJson.json.from, 'api.example.com');

  // 2. Non-whitelisted domain blocked with 403 DOMAIN_NOT_WHITELISTED
  const nonWhiteRes = await fetch(`${netEnv.url}/api/apps/net-app/net/request`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://evil.example.org/steal' })
  });
  assert.equal(nonWhiteRes.status, 403);
  const nonWhiteJson = await nonWhiteRes.json();
  assert.equal(nonWhiteJson.error.code, 'DOMAIN_NOT_WHITELISTED');

  // 3. Localhost / loopback blocked when net.localLan is denied
  const lanBlockedRes = await fetch(`${netEnv.url}/api/apps/net-app/net/request`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: `${lanServer.url}/secret` })
  });
  assert.equal(lanBlockedRes.status, 403);

  // 4. Redirect from whitelisted domain to localhost MUST also be blocked
  const redirectBlockedRes = await fetch(`${netEnv.url}/api/apps/net-app/net/request`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://api.example.com/redirect-to-lan' })
  });
  assert.equal(redirectBlockedRes.status, 403);

  // 5. Media proxy supports full stream and Range 206 partial content
  const mediaFullRes = await fetch(
    `${netEnv.url}/api/apps/net-app/net/media-proxy?url=${encodeURIComponent('https://cdn.example.com/video.mp4')}`
  );
  assert.equal(mediaFullRes.status, 200);
  assert.equal(await mediaFullRes.text(), mediaPayload.toString('utf8'));

  const mediaRangeRes = await fetch(
    `${netEnv.url}/api/apps/net-app/net/media-proxy?url=${encodeURIComponent('https://cdn.example.com/video.mp4')}`,
    { headers: { Range: 'bytes=10-19' } }
  );
  assert.equal(mediaRangeRes.status, 206);
  assert.equal(mediaRangeRes.headers.get('content-range'), `bytes 10-19/${mediaPayload.length}`);
  assert.equal(await mediaRangeRes.text(), 'ABCDEFGHIJ');

  // 6. Enabling net.unrestricted allows non-whitelisted domain, still blocks localhost until net.localLan is allowed
  await fetch(`${netEnv.url}/api/apps/net-app/permissions`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ permissions: { 'net.unrestricted': 'allow' } })
  });

  const evilNowOk = await fetch(`${netEnv.url}/api/apps/net-app/net/request`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://evil.example.org/open' })
  });
  assert.equal(evilNowOk.status, 200);
  assert.equal((await evilNowOk.json()).bodyText, 'from-evil-domain');

  const lanStillBlocked = await fetch(`${netEnv.url}/api/apps/net-app/net/request`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: `${lanServer.url}/secret` })
  });
  assert.equal(lanStillBlocked.status, 403);

  // Enable net.localLan -> local loopback succeeds
  await fetch(`${netEnv.url}/api/apps/net-app/permissions`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ permissions: { 'net.localLan': 'allow' } })
  });

  const lanOkRes = await fetch(`${netEnv.url}/api/apps/net-app/net/request`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: `${lanServer.url}/secret` })
  });
  assert.equal(lanOkRes.status, 200);
  assert.equal((await lanOkRes.json()).json.secret, 'local-lan-service');
});
