import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ensureDir, resolveSafePath } from './utils/fs-safe.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BACKEND_SDK_PATH = path.resolve(__dirname, '../sdk/backend-sdk.js');

function createBackendError(code, message, statusCode = 500, extra = {}) {
  const err = new Error(message);
  err.code = code;
  err.statusCode = statusCode;
  Object.assign(err, extra);
  return err;
}

async function allocateFreePort(host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.once('error', reject);
    probe.listen(0, host, () => {
      const addr = probe.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      probe.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

function forceKillProcessTree(pid, child) {
  if (!pid) return;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch {
      // 忽略 taskkill 失败并回退到 child.kill
    }
  } else {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // 进程组不存在时回退到直接杀子进程
    }
  }
  try {
    child?.kill('SIGKILL');
  } catch {
    // 忽略已退出进程
  }
}

async function waitForHealth({ port, healthPath, token, child, timeoutMs, getLogs }) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw createBackendError(
        'BACKEND_UNAVAILABLE',
        `应用本地后台进程提前退出 (code=${child.exitCode}, signal=${child.signalCode}): ${getLogs()}`,
        503
      );
    }

    const ok = await new Promise((resolve) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: healthPath,
          method: 'GET',
          headers: {
            'x-dsh-ipc-token': token,
          },
          timeout: 800,
        },
        (res) => {
          res.resume();
          resolve(res.statusCode >= 200 && res.statusCode < 300);
        }
      );
      req.on('error', () => resolve(false));
      req.on('timeout', () => {
        req.destroy();
        resolve(false);
      });
      req.end();
    });

    if (ok) return;
    await new Promise((r) => setTimeout(r, 80));
  }

  throw createBackendError(
    'BACKEND_UNAVAILABLE',
    `应用本地后台健康检查超时 (${timeoutMs}ms): ${getLogs()}`,
    503
  );
}

/**
 * 托管应用自带的本地 Node 后台进程（backend/index.js）：
 * - 校验高风险权限 `system.localBackend`
 * - 探测空闲端口、生成 32 字节 hex `IPC_TOKEN`、隔离数据目录
 * - `/health` 健康探测、反向代理请求头注入、停服与整树强杀
 */
export function createBackendHost({
  dataDir,
  appManager,
  permissionEngine,
  storageManager,
  configStore,
  sseBus,
  hostUrl = '',
  getHostUrl,
  healthTimeoutMs = 10000,
} = {}) {
  const processes = new Map();
  const startingPromises = new Map();
  const abortedStarts = new Set();

  function refreshIdleTimer(entry) {
    if (!entry) return;
    entry.lastActivityAt = Date.now();
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    if (entry.idleTimeoutMs > 0 && !entry.stopping) {
      entry.idleTimer = setTimeout(() => {
        const current = processes.get(entry.appId);
        if (current === entry && !entry.stopping) {
          stopOrKill(entry.appId, false, 'idle_timeout').catch(() => {});
        }
      }, entry.idleTimeoutMs);
      if (typeof entry.idleTimer.unref === 'function') {
        entry.idleTimer.unref();
      }
    }
  }

  function ensureStarted(appId, options = {}) {
    const existing = processes.get(appId);
    if (existing && existing.child.exitCode === null) {
      refreshIdleTimer(existing);
      return Promise.resolve({
        appId,
        running: true,
        pid: existing.pid,
        port: existing.port,
        alreadyRunning: true,
      });
    }
    if (startingPromises.has(appId)) {
      return startingPromises.get(appId);
    }
    abortedStarts.delete(appId);
    const p = start(appId, options).finally(() => {
      if (startingPromises.get(appId) === p) {
        startingPromises.delete(appId);
      }
    });
    startingPromises.set(appId, p);
    return p;
  }

  function getStatus(appId) {
    const entry = processes.get(appId);
    if (!entry) {
      return { appId, running: false, pid: null, port: null };
    }
    return {
      appId,
      running: true,
      pid: entry.pid,
      port: entry.port,
      startedAt: entry.startedAt,
      healthPath: entry.healthPath,
    };
  }

  function listStatuses() {
    return Array.from(processes.values()).map((entry) => ({
      appId: entry.appId,
      running: true,
      pid: entry.pid,
      port: entry.port,
      startedAt: entry.startedAt,
    }));
  }

  async function requireBackendPermission(appId, manifest, grantToken = null) {
    const perm = await permissionEngine.checkPermission(appId, manifest, 'system.localBackend', {
      grantToken,
      consumeGrant: true,
    });
    if (!perm?.allowed) {
      throw createBackendError(
        perm?.code || 'PERMISSION_DENIED',
        perm?.message || '未授权运行本地后台程序 (system.localBackend)',
        403,
        { permissionId: 'system.localBackend', details: perm }
      );
    }
  }

  async function start(appId, { grantToken = null } = {}) {
    const app = await appManager.getApp(appId);
    if (!app) {
      throw createBackendError('APP_NOT_FOUND', `应用不存在: ${appId}`, 404);
    }
    if (!app.manifest?.backend?.enabled) {
      throw createBackendError('INVALID_PARAMS', `应用 ${appId} 未声明启用本地后台`, 400);
    }

    await requireBackendPermission(appId, app.manifest, grantToken);

    const existing = processes.get(appId);
    if (existing && existing.child.exitCode === null) {
      refreshIdleTimer(existing);
      return {
        appId,
        running: true,
        pid: existing.pid,
        port: existing.port,
        alreadyRunning: true,
      };
    }

    const appDir = await appManager.getAppDir(appId);
    const entryRel = app.manifest.backend.entry || 'backend/index.js';
    const entryFile = resolveSafePath(appDir, entryRel);
    if (!fs.existsSync(entryFile)) {
      throw createBackendError('ENOENT', `应用本地后台入口文件不存在: ${entryRel}`, 404);
    }

    const healthPath = String(app.manifest.backend.healthPath || '/health');
    const idleTimeoutMs =
      typeof app.manifest.backend.idleTimeoutMs === 'number' && app.manifest.backend.idleTimeoutMs > 0
        ? Math.round(app.manifest.backend.idleTimeoutMs)
        : 0;
    const backendDataDir = path.join(dataDir, 'storage', appId, 'backend');
    const backendCacheDir = path.join(dataDir, 'cache', appId);
    const cacheLimitBytes = storageManager?.getCacheLimitBytes
      ? storageManager.getCacheLimitBytes(appId, configStore)
      : 512 * 1024 * 1024;
    ensureDir(backendDataDir);
    ensureDir(backendCacheDir);

    const port = await allocateFreePort('127.0.0.1');
    if (abortedStarts.has(appId)) {
      abortedStarts.delete(appId);
      throw createBackendError('BACKEND_UNAVAILABLE', `应用 ${appId} 后台启动已取消`, 503);
    }
    const token = crypto.randomBytes(32).toString('hex');

    const resolvedHostUrl = typeof getHostUrl === 'function' ? getHostUrl() : hostUrl;
    const child = spawn(process.execPath, [entryFile], {
      cwd: appDir,
      env: {
        ...process.env,
        ...(process.versions?.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
        DSH_PHONE_APP_ID: appId,
        DSH_PHONE_PORT: String(port),
        DSH_PHONE_IPC_TOKEN: token,
        DSH_PHONE_DATA_DIR: backendDataDir,
        DSH_PHONE_CACHE_DIR: backendCacheDir,
        DSH_PHONE_CACHE_LIMIT_BYTES: cacheLimitBytes ? String(cacheLimitBytes) : '',
        DSH_PHONE_HOST_URL: resolvedHostUrl || '',
        DSH_PHONE_BACKEND_SDK: BACKEND_SDK_PATH,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    });

    let logBuffer = '';
    const appendLog = (chunk) => {
      logBuffer = (logBuffer + chunk.toString('utf8')).slice(-4096);
    };
    child.stdout?.on('data', appendLog);
    child.stderr?.on('data', appendLog);

    let spawnErr = null;
    const entry = {
      appId,
      child,
      pid: child.pid,
      port,
      token,
      healthPath,
      idleTimeoutMs,
      lastActivityAt: Date.now(),
      idleTimer: null,
      startedAt: new Date().toISOString(),
      stopping: false,
      exitPromise: new Promise((resolve) => {
        child.once('exit', (code, signal) => {
          resolve({ code, signal });
        });
        child.once('error', (err) => {
          spawnErr = err;
          resolve({ code: -1, signal: null, error: err });
        });
      }),
    };
    child.on('error', (err) => {
      spawnErr = err;
      appendLog(err?.message || String(err));
    });
    processes.set(appId, entry);

    child.once('exit', (code, signal) => {
      const current = processes.get(appId);
      if (current === entry) {
        if (entry.idleTimer) {
          clearTimeout(entry.idleTimer);
          entry.idleTimer = null;
        }
        processes.delete(appId);
        if (!entry.stopping) {
          sseBus?.emit('backend.status', {
            appId,
            status: 'stopped',
            code,
            signal,
          });
        }
      }
    });

    try {
      if (spawnErr) throw spawnErr;
      await waitForHealth({
        port,
        healthPath,
        token,
        child,
        timeoutMs: healthTimeoutMs,
        getLogs: () => logBuffer.trim(),
      });
    } catch (err) {
      entry.stopping = true;
      if (entry.idleTimer) clearTimeout(entry.idleTimer);
      forceKillProcessTree(entry.pid, child);
      processes.delete(appId);
      throw err;
    }

    refreshIdleTimer(entry);
    sseBus?.emit('backend.status', {
      appId,
      status: 'running',
      pid: entry.pid,
      port: entry.port,
    });

    return {
      appId,
      running: true,
      pid: entry.pid,
      port: entry.port,
      healthPath,
    };
  }

  async function stopOrKill(appId, force = false, reason = 'manual') {
    if (startingPromises.has(appId)) {
      abortedStarts.add(appId);
    }
    const entry = processes.get(appId);
    if (!entry) {
      return { appId, stopped: true, wasRunning: false, pid: null };
    }

    entry.stopping = true;
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    const { child, pid, exitPromise } = entry;

    if (child.exitCode === null && child.signalCode === null) {
      if (!force) {
        try {
          child.kill('SIGTERM');
        } catch {
          // 忽略并走强杀
        }
        const exitedGracefully = await Promise.race([
          exitPromise.then(() => true),
          new Promise((r) => setTimeout(() => r(false), 1200)),
        ]);
        if (!exitedGracefully) {
          forceKillProcessTree(pid, child);
        }
      } else {
        forceKillProcessTree(pid, child);
      }
      await Promise.race([
        exitPromise,
        new Promise((r) => setTimeout(r, 2000)),
      ]);
    }

    processes.delete(appId);
    sseBus?.emit('backend.status', { appId, status: 'stopped', pid, reason });

    return {
      appId,
      stopped: true,
      wasRunning: true,
      pid,
      reason,
    };
  }

  async function stop(appId) {
    return stopOrKill(appId, false);
  }

  async function kill(appId) {
    return stopOrKill(appId, true);
  }

  async function stopAll() {
    const ids = Array.from(processes.keys());
    await Promise.all(ids.map((id) => stopOrKill(id, true)));
  }

  async function proxyRequest(appId, subPath, req, res, urlObj, { grantToken = null } = {}) {
    const app = await appManager.getApp(appId);
    if (!app) {
      throw createBackendError('APP_NOT_FOUND', `应用不存在: ${appId}`, 404);
    }
    await requireBackendPermission(appId, app.manifest, grantToken);

    let entry = processes.get(appId);
    if ((!entry || entry.child.exitCode !== null) && app.manifest?.backend?.enabled) {
      await ensureStarted(appId, { grantToken });
      entry = processes.get(appId);
    }
    if (!entry || entry.child.exitCode !== null) {
      throw createBackendError('BACKEND_UNAVAILABLE', `应用 ${appId} 本地后台尚未启动`, 503);
    }

    refreshIdleTimer(entry);

    const targetPath = `/${String(subPath || '').replace(/^\/+/, '')}${urlObj?.search || ''}`;
    const headers = { ...req.headers };
    delete headers.host;
    delete headers.connection;
    delete headers['x-dsh-perm-grant'];
    headers['x-dsh-ipc-token'] = entry.token;
    headers['x-dsh-app-id'] = appId;

    await new Promise((resolve, reject) => {
      let settled = false;
      const done = (err) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve();
      };

      const upstreamReq = http.request(
        {
          hostname: '127.0.0.1',
          port: entry.port,
          path: targetPath,
          method: req.method || 'GET',
          headers,
        },
        (upstreamRes) => {
          if (!res.headersSent) {
            res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
          }
          upstreamRes.pipe(res);
          upstreamRes.on('end', () => done());
          upstreamRes.on('error', (err) => {
            if (res.headersSent) {
              res.destroy();
              done();
            } else {
              done(err);
            }
          });
        }
      );

      const onClientClose = () => {
        upstreamReq.destroy();
        done();
      };
      req.once('aborted', onClientClose);
      res.once('close', onClientClose);

      upstreamReq.on('error', (err) => {
        if (res.headersSent) {
          res.destroy();
          done();
        } else {
          done(createBackendError('BACKEND_UNAVAILABLE', `代理请求本地后台失败: ${err.message}`, 503));
        }
      });

      req.pipe(upstreamReq);
    });
  }

  return {
    start,
    stop,
    kill,
    stopAndCleanup: kill,
    stopAll,
    getStatus,
    listStatuses,
    proxyRequest,
  };
}
