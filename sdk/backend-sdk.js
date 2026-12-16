import http from 'node:http';

/**
 * 读取小手机宿主注入到应用本地后台进程的环境变量。
 */
export function readHostEnv() {
  return {
    appId: process.env.DSH_PHONE_APP_ID || '',
    port: Number(process.env.DSH_PHONE_PORT || 0),
    ipcToken: process.env.DSH_PHONE_IPC_TOKEN || '',
    dataDir: process.env.DSH_PHONE_DATA_DIR || '',
    cacheDir: process.env.DSH_PHONE_CACHE_DIR || '',
    cacheLimitBytes: Number(process.env.DSH_PHONE_CACHE_LIMIT_BYTES || 0) || 0,
    hostUrl: process.env.DSH_PHONE_HOST_URL || '',
  };
}

function sendJson(res, statusCode, payload) {
  if (res.writableEnded) return;
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

/**
 * 为应用自带本地后台提供零依赖 HTTP 服务封装：
 * 1. 强制校验 `x-dsh-ipc-token` 请求头，非宿主转发请求返回 403；
 * 2. 自动提供 `/health` 健康检查；
 * 3. 默认仅监听 `127.0.0.1`。
 */
export function createBackendApp({ onRequest, onHealth } = {}) {
  const env = readHostEnv();

  const server = http.createServer(async (req, res) => {
    try {
      const tokenHeader = req.headers['x-dsh-ipc-token'];
      if (env.ipcToken && tokenHeader !== env.ipcToken) {
        sendJson(res, 403, {
          ok: false,
          error: {
            code: 'FORBIDDEN',
            message: '缺少或无效的 x-dsh-ipc-token',
          },
        });
        return;
      }

      const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
      if (req.method === 'GET' && urlObj.pathname === '/health') {
        if (typeof onHealth === 'function') {
          const custom = await onHealth(req, res, { env, url: urlObj });
          if (!res.writableEnded) {
            sendJson(res, 200, custom && typeof custom === 'object' ? custom : { ok: true });
          }
          return;
        }
        sendJson(res, 200, { ok: true, appId: env.appId, pid: process.pid });
        return;
      }

      if (typeof onRequest === 'function') {
        await onRequest(req, res, { env, url: urlObj });
        if (!res.writableEnded) {
          sendJson(res, 404, {
            ok: false,
            error: { code: 'NOT_FOUND', message: `未找到路由: ${urlObj.pathname}` },
          });
        }
        return;
      }

      sendJson(res, 200, { ok: true, appId: env.appId });
    } catch (err) {
      if (!res.writableEnded) {
        sendJson(res, 500, {
          ok: false,
          error: {
            code: err?.code || 'INTERNAL_ERROR',
            message: err?.message || '应用后台处理失败',
          },
        });
      }
    }
  });

  async function start({ host = '127.0.0.1', port = env.port } = {}) {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    const addr = server.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : port;
    return {
      server,
      port: actualPort,
      host,
      env,
      close,
    };
  }

  async function close() {
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
    if (!server.listening) return;
    await new Promise((resolve) => server.close(() => resolve()));
  }

  return {
    server,
    env,
    start,
    close,
  };
}
