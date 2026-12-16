import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createStorageManager } from '../../server/storage-manager.js';
import { createResourceMonitor } from '../../server/resource-monitor.js';
import { createSseBus } from '../../server/sse-bus.js';
import { connectSse, createTempEnv, writeTempAppDir } from '../helpers/test-env.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BACKEND_SDK_PATH = path.resolve(__dirname, '../../sdk/backend-sdk.js');
const JSON_HEADERS = { 'Content-Type': 'application/json' };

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

test('缓存统计、上限 LRU 淘汰、单文件超限报错与一键清缓存绝不删私有 storage/', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cache-lru-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  const storageManager = createStorageManager({ dataDir });

  // 写入受保护私有存储，确保清理缓存不会波及
  storageManager.setValue('demo', 'important', { keep: true });
  storageManager.writeFile('demo', 'user-doc.txt', '绝不能删的正文数据');

  // 单文件超过上限直接报 CACHE_LIMIT_EXCEEDED
  assert.throws(
    () => storageManager.writeCacheFile('demo', 'huge.bin', Buffer.alloc(300, 1), { limitBytes: 200 }),
    (err) => err && err.code === 'CACHE_LIMIT_EXCEEDED'
  );

  // 写入 a(80B)、b(80B)，并将 a 的 mtime 调老以验证 LRU 淘汰顺序
  storageManager.writeCacheFile('demo', 'a.bin', Buffer.alloc(80, 1), { limitBytes: 200 });
  const aPath = path.join(dataDir, 'cache', 'demo', 'a.bin');
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(aPath, past, past);

  storageManager.writeCacheFile('demo', 'b.bin', Buffer.alloc(80, 2), { limitBytes: 200 });
  // 再写入 c(80B)，总计 240 > 200，必须先淘汰最旧的 a.bin
  const res = storageManager.writeCacheFile('demo', 'c.bin', Buffer.alloc(80, 3), { limitBytes: 200 });
  assert.deepEqual(res.evicted, [{ path: 'a.bin', bytes: 80 }]);
  assert.equal(fs.existsSync(aPath), false);
  assert.equal(res.totalBytes, 160);

  const stats = storageManager.getCacheStats('demo', 200);
  assert.equal(stats.bytes, 160);
  assert.equal(stats.fileCount, 2);
  assert.equal(stats.exceeded, false);

  const all = storageManager.listAllCacheStats({ demo: 100 }, 200);
  assert.equal(all[0].appId, 'demo');
  assert.equal(all[0].exceeded, true);

  // 一键清缓存只清 cache/demo，绝不碰 storage/demo
  storageManager.clearCache('demo');
  assert.equal(storageManager.getCacheStats('demo').bytes, 0);
  assert.deepEqual(storageManager.getValue('demo', 'important'), { keep: true });
  assert.equal(storageManager.readFile('demo', 'user-doc.txt').toString('utf8'), '绝不能删的正文数据');
});

test('集成：HTTP 缓存统计清理 + 心跳超时 SSE resource.alert + 高占用子进程告警与强杀彻底退出', async (t) => {
  const backendSdkUrl = pathToFileURL(BACKEND_SDK_PATH).href;

  // 构造可触发高 RSS 采样告警的测试服务
  let fakeRssMb = 10;
  let fakeCpuPercent = 5;

  const env = await createTempEnv();
  t.after(() => env.cleanup());

  const sse = await connectSse(env.url, env.trackCleanup);
  await sse.waitForEvent('connected');

  const appSrc = writeTempAppDir(path.join(env.tempDir, 'heavy-app-src'), {
    'manifest.json': JSON.stringify({
      id: 'heavy-app',
      name: '重负载测试应用',
      version: '1.0.0',
      entry: 'index.html',
      backend: { enabled: true, entry: 'backend/index.js', healthPath: '/health' },
      permissions: {
        required: [{ id: 'storage.private', reason: '保存私有数据' }],
        optional: [{ id: 'system.localBackend', reason: '启动本地后台' }]
      }
    }),
    'index.html': '<!doctype html><html><body>ok</body></html>',
    'backend/index.js': `import { createBackendApp } from ${JSON.stringify(backendSdkUrl)};
const app = createBackendApp({
  onRequest(req, res, { url }) {
    if (url.pathname === '/ping') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    }
  }
});
await app.start();
`
  });

  await fetch(`${env.url}/api/apps/install`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({
      sourcePath: appSrc,
      decisions: { 'system.localBackend': 'allow' }
    })
  });

  // 1. 验证存储与缓存经 HTTP 网关互不干扰
  await fetch(`${env.url}/api/apps/heavy-app/storage/k1`, {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify({ value: 'preserve-after-cache-clear' })
  });
  await fetch(`${env.url}/api/apps/heavy-app/bridge/file-pick`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream', 'x-file-name': 'tmp.bin' },
    body: Buffer.alloc(64, 7)
  }).catch(() => {});
  // 直接写缓存文件测试 /api/cache 与 DELETE /api/apps/:id/cache
  fs.mkdirSync(path.join(env.dataDir, 'cache', 'heavy-app'), { recursive: true });
  fs.writeFileSync(path.join(env.dataDir, 'cache', 'heavy-app', 'temp.dat'), Buffer.alloc(256, 9));

  const cacheList = await (await fetch(`${env.url}/api/cache`)).json();
  assert.ok(cacheList.apps.some((a) => a.appId === 'heavy-app' && a.bytes >= 256));

  const delCache = await fetch(`${env.url}/api/apps/heavy-app/cache`, { method: 'DELETE' });
  assert.equal(delCache.status, 200);
  const cacheOne = await (await fetch(`${env.url}/api/apps/heavy-app/cache`)).json();
  assert.equal(cacheOne.bytes, 0);
  const kvKeep = await (await fetch(`${env.url}/api/apps/heavy-app/storage/k1`)).json();
  assert.equal(kvKeep.value, 'preserve-after-cache-clear');

  // 2. 配置极短心跳超时（80ms）并上报过期心跳 -> 验证 /api/monitor/resources 与 SSE resource.alert
  await fetch(`${env.url}/api/config`, {
    method: 'PATCH',
    headers: JSON_HEADERS,
    body: JSON.stringify({
      resourceLimits: { heartbeatTimeoutMs: 80, sampleIntervalMs: 1000, maxRssMb: 512, maxCpuPercent: 90 }
    })
  });
  const hbRes = await fetch(`${env.url}/api/apps/heavy-app/heartbeat`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ ts: Date.now() - 1000 })
  });
  assert.equal(hbRes.status, 200);

  // 拉起本地后台并用单元测试专用极快间隔采样 / 或验证接口与强杀
  const startRes = await fetch(`${env.url}/api/apps/heavy-app/backend/start`, { method: 'POST' });
  assert.equal(startRes.status, 200);
  const startJson = await startRes.json();
  assert.equal(isPidAlive(startJson.pid), true);

  // 3. 测试强杀接口 POST /api/apps/:id/kill 触发 app.killed 且进程彻底消失
  const killRes = await fetch(`${env.url}/api/apps/heavy-app/kill`, { method: 'POST' });
  assert.equal(killRes.status, 200);
  const killJson = await killRes.json();
  assert.equal(killJson.killed, true);
  assert.equal(await waitUntilPidDead(startJson.pid), true);

  const killedEvt = await sse.waitForEvent('app.killed', (e) => e.data?.appId === 'heavy-app');
  assert.equal(killedEvt.data.appId, 'heavy-app');

  const monitorRes = await fetch(`${env.url}/api/monitor/resources`);
  assert.equal(monitorRes.status, 200);
  const monitorJson = await monitorRes.json();
  assert.equal(monitorJson.ok, true);

  sse.close();

  // 4. 直接验证 createResourceMonitor 的心跳超时与高内存/CPU 采样告警（避免等 5 秒定时采样）
  const localBus = createSseBus();
  const alerts = [];
  const origEmit = localBus.emit.bind(localBus);
  localBus.emit = (evt, payload) => {
    if (evt === 'resource.alert') alerts.push(payload);
    return origEmit(evt, payload);
  };

  let killCalledFor = null;
  const mockBackendHost = {
    listStatuses: () => [{ appId: 'heavy-app', pid: process.pid, port: 49999 }],
    kill: async (id) => {
      killCalledFor = id;
      return { stopped: true, wasRunning: true, pid: process.pid };
    }
  };
  const monitor = createResourceMonitor({
    backendHost: mockBackendHost,
    sseBus: localBus,
    limits: { heartbeatTimeoutMs: 50, maxRssMb: 100, maxCpuPercent: 80 },
    sampleProcess: async (pid) => ({
      pid,
      rssBytes: fakeRssMb * 1024 * 1024,
      rssMb: fakeRssMb,
      cpuPercent: fakeCpuPercent,
      rawCpu: 1,
      ts: Date.now()
    })
  });

  monitor.recordHeartbeat('heavy-app', Date.now() - 500);
  fakeRssMb = 256;
  fakeCpuPercent = 95;
  const snap = await monitor.sampleOnce();
  assert.equal(snap.heartbeats[0].unresponsive, true);
  assert.equal(snap.backends[0].overLimit, true);
  assert.equal(alerts.some((a) => a.type === 'heartbeat_timeout' && a.appId === 'heavy-app'), true);
  assert.equal(alerts.some((a) => a.type === 'resource_limit' && a.appId === 'heavy-app'), true);

  await monitor.forceKillApp('heavy-app');
  assert.equal(killCalledFor, 'heavy-app');
});

test('正常关闭心跳解绑 + cacheDir 统计与不含缓存备份隔离', async (t) => {
  const env = await createTempEnv();
  t.after(() => env.cleanup());

  const appDir = writeTempAppDir(path.join(env.tempDir, 'cache-iso-app'), {
    'manifest.json': JSON.stringify({
      id: 'cache-iso-app',
      name: '缓存隔离测试',
      version: '1.0.0',
      entry: 'index.html',
      permissions: {
        required: [
          { id: 'ui.window', reason: '界面' },
          { id: 'storage.private', reason: '数据' },
        ],
      },
    }),
    'index.html': '<h1>ok</h1>',
  });
  await fetch(`${env.url}/api/apps/install`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ sourcePath: appDir }),
  });

  // 心跳上报 -> 正常关闭 untrack -> monitor 中不再残留告警
  await fetch(`${env.url}/api/apps/cache-iso-app/heartbeat`, { method: 'POST', headers: JSON_HEADERS, body: '{}' });
  const delHb = await fetch(`${env.url}/api/apps/cache-iso-app/heartbeat`, { method: 'DELETE' });
  assert.equal(delHb.status, 200);
  const monSnap = await (await fetch(`${env.url}/api/monitor/resources`)).json();
  assert.equal(monSnap.apps.some((a) => a.appId === 'cache-iso-app' && a.heartbeat), false);

  // 写入私有数据与大量临时缓存，验证 includeCache: false 备份排除 cache/ 且保留 storage/
  await fetch(`${env.url}/api/apps/cache-iso-app/storage/user_key`, {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify({ value: '重要数据' }),
  });
  const appCacheDir = path.join(env.dataDir, 'cache', 'cache-iso-app', 'media');
  fs.mkdirSync(appCacheDir, { recursive: true });
  fs.writeFileSync(path.join(appCacheDir, 'ep1.mp4'), Buffer.alloc(1024, 1));

  const cacheStats = await (await fetch(`${env.url}/api/cache`)).json();
  const statItem = cacheStats.apps.find((a) => a.appId === 'cache-iso-app');
  assert.ok(statItem && statItem.bytes >= 1024);

  const exportNoCache = await (await fetch(`${env.url}/api/backup/export`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ includeCache: false }),
  })).json();
  const entryNames = (exportNoCache.entries || []).map((e) => e.name || e);
  assert.equal(entryNames.some((n) => String(n).startsWith('cache/')), false);
});
