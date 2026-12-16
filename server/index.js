import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConfigStore } from './config-store.js';
import { createStorageManager } from './storage-manager.js';
import { createPermissionEngine } from './permission-engine.js';
import { createAppManager } from './app-manager.js';
import { createSseBus } from './sse-bus.js';
import { createRouter } from './router.js';
import { createBackendHost } from './backend-host.js';
import { createNetProxy } from './net-proxy.js';
import { createToolRunner } from './tool-runner.js';
import { createResourceMonitor } from './resource-monitor.js';
import { createBackupManager } from './backup-manager.js';
import * as fsSafe from './utils/fs-safe.js';
import * as zip from './utils/zip.js';
import { createDshMockAdapter } from '../adapters/dsh-mock-adapter.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

function loadCatalog() {
  const catalogPath = path.join(PROJECT_ROOT, 'config', 'permissions.catalog.json');
  const raw = fs.readFileSync(catalogPath, 'utf8');
  return JSON.parse(raw);
}

/**
 * 创建小手机完整服务端运行时（不绑定独立 HTTP 端口），
 * 既可供 `createPhoneServer` 独立监听端口使用，也可供 `dsh-plugin-entry.js` 挂入 DSH `ctx.webServer`。
 */
export async function createPhoneRuntime({
  dataDir,
  preview = false,
  bridge,
  bridgeFactory,
  extensions = {},
  getHostUrl = () => '',
} = {}) {
  const resolvedDataDir = path.resolve(
    dataDir || process.env.DSH_PHONE_DATA_DIR || path.join(PROJECT_ROOT, 'data')
  );

  const catalog = loadCatalog();
  const configStore = createConfigStore({ dataDir: resolvedDataDir, catalog });
  if (typeof configStore.load === 'function') {
    await configStore.load();
  }
  const storageManager = createStorageManager({ dataDir: resolvedDataDir });
  const permissionEngine = createPermissionEngine({
    dataDir: resolvedDataDir,
    configStore,
    catalog,
  });
  const sseBus = createSseBus();
  const activeBridge =
    bridge ??
    (typeof bridgeFactory === 'function'
      ? bridgeFactory({ sseBus, dataDir: resolvedDataDir })
      : preview
        ? createDshMockAdapter({ sseBus })
        : null);

  let backendHost = extensions?.backendHost;
  let resourceMonitor = extensions?.resourceMonitor;

  const hooks = {
    async onBeforeUninstall(appId) {
      if (backendHost?.stopAndCleanup) {
        await backendHost.stopAndCleanup(appId);
      } else if (backendHost?.kill) {
        await backendHost.kill(appId);
      }
      if (resourceMonitor?.untrack) {
        await resourceMonitor.untrack(appId);
      }
    },
    async onBeforeUpgrade(appId) {
      if (backendHost?.stop) {
        await backendHost.stop(appId);
      }
    },
  };

  const appManager = createAppManager({
    dataDir: resolvedDataDir,
    permissionEngine,
    storageManager,
    configStore,
    hooks,
  });

  if (backendHost === undefined) {
    backendHost = createBackendHost({
      dataDir: resolvedDataDir,
      appManager,
      permissionEngine,
      storageManager,
      configStore,
      sseBus,
      getHostUrl,
    });
  }

  const netProxy =
    extensions?.netProxy !== undefined
      ? extensions.netProxy
      : createNetProxy({
          appManager,
          permissionEngine,
        });

  const toolRunner =
    extensions?.toolRunner !== undefined
      ? extensions.toolRunner
      : createToolRunner({
          dataDir: resolvedDataDir,
          appManager,
          permissionEngine,
          storageManager,
          configStore,
        });

  if (resourceMonitor === undefined) {
    resourceMonitor = createResourceMonitor({
      backendHost,
      sseBus,
      configStore,
    });
  }
  if (resourceMonitor?.start) {
    resourceMonitor.start();
  }

  const backupManager =
    extensions?.backupManager !== undefined
      ? extensions.backupManager
      : createBackupManager({
          dataDir: resolvedDataDir,
          zip,
          fsSafe,
          configStore,
          storageManager,
          permissionEngine,
          appManager,
          hooks: {
            async onBeforeImport() {
              if (backendHost?.stopAll) {
                await backendHost.stopAll();
              }
              if (activeBridge?.unregisterQuickButtons) {
                await activeBridge.unregisterQuickButtons().catch(() => {});
              }
              if (activeBridge?.unregisterTools) {
                await activeBridge.unregisterTools().catch(() => {});
              }
            },
            async onAfterImport() {
              const apps = appManager.listApps({ includeCache: false });
              for (const app of apps) {
                resourceMonitor?.untrack?.(app.id);
              }
            },
          },
        });

  const resolvedExtensions = {
    ...extensions,
    backendHost,
    netProxy,
    toolRunner,
    resourceMonitor,
    backupManager,
  };

  const requestHandler = createRouter({
    dataDir: resolvedDataDir,
    catalog,
    configStore,
    storageManager,
    permissionEngine,
    appManager,
    sseBus,
    bridge: activeBridge,
    extensions: resolvedExtensions,
    preview,
  });

  let disposed = false;
  async function dispose() {
    if (disposed) return;
    disposed = true;
    sseBus.closeAll();
    if (typeof activeBridge?.dispose === 'function') {
      await activeBridge.dispose();
    }
    if (resolvedExtensions?.resourceMonitor?.stop) {
      await resolvedExtensions.resourceMonitor.stop();
    }
    if (resolvedExtensions?.backendHost?.stopAll) {
      await resolvedExtensions.backendHost.stopAll();
    }
  }

  return {
    dataDir: resolvedDataDir,
    catalog,
    configStore,
    storageManager,
    permissionEngine,
    sseBus,
    appManager,
    bridge: activeBridge,
    extensions: resolvedExtensions,
    requestHandler,
    dispose,
  };
}

/**
 * 创建并装配 DSH 小手机独立 HTTP 服务实例（供本地预览与自动化测试使用）。
 */
export function createPhoneServer({
  port = 0,
  host = '127.0.0.1',
  dataDir,
  preview = false,
  bridge,
  extensions = {},
} = {}) {
  async function start() {
    let serverUrl = '';
    const runtime = await createPhoneRuntime({
      dataDir,
      preview,
      bridge,
      extensions,
      getHostUrl: () => serverUrl,
    });

    const server = http.createServer(runtime.requestHandler);
    server.keepAliveTimeout = 1000;
    const activeSockets = new Set();
    server.on('connection', (socket) => {
      activeSockets.add(socket);
      socket.on('close', () => {
        activeSockets.delete(socket);
      });
    });

    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });

    const address = server.address();
    const actualPort = typeof address === 'object' && address ? address.port : port;
    serverUrl = `http://${host}:${actualPort}`;
    let closed = false;

    async function close() {
      if (closed) return;
      closed = true;
      await runtime.dispose();
      for (const socket of activeSockets) {
        socket.destroy();
      }
      activeSockets.clear();
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
      await new Promise((resolve) => {
        server.close(() => resolve());
      });
    }

    return {
      server,
      port: actualPort,
      host,
      url: serverUrl,
      dataDir: runtime.dataDir,
      appManager: runtime.appManager,
      extensions: runtime.extensions,
      close,
    };
  }

  return { start };
}

async function seedBundledAppsOnceForCli(appManager, dataDir) {
  const markerPath = path.join(dataDir, '.bundled-apps-seeded');
  if (fs.existsSync(markerPath)) return;
  const existing = appManager.listApps({ includeCache: false });
  if (existing.length === 0) {
    for (const appId of ['note-book', 'music', 'hongguo']) {
      const sourcePath = path.join(PROJECT_ROOT, 'apps', appId);
      if (fs.existsSync(path.join(sourcePath, 'manifest.json'))) {
        try {
          await appManager.installApp({ sourcePath });
        } catch {
          // ignore single seed error
        }
      }
    }
  }
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(markerPath, new Date().toISOString() + '\n', 'utf8');
}

function parseCliArgs(argv) {
  const args = {
    port: Number(process.env.DSH_PHONE_PORT || 4170),
    host: process.env.DSH_PHONE_HOST || '127.0.0.1',
    dataDir: process.env.DSH_PHONE_DATA_DIR || undefined,
    preview: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--preview') {
      args.preview = true;
    } else if (token === '--port' && argv[i + 1]) {
      args.port = Number(argv[++i]);
    } else if (token.startsWith('--port=')) {
      args.port = Number(token.slice('--port='.length));
    } else if (token === '--host' && argv[i + 1]) {
      args.host = argv[++i];
    } else if (token.startsWith('--host=')) {
      args.host = token.slice('--host='.length);
    } else if (token === '--data-dir' && argv[i + 1]) {
      args.dataDir = argv[++i];
    } else if (token.startsWith('--data-dir=')) {
      args.dataDir = token.slice('--data-dir='.length);
    }
  }
  return args;
}

function isDirectCliExecution() {
  if (!process.argv[1]) return false;
  return path.resolve(process.argv[1]) === path.resolve(__filename);
}

if (isDirectCliExecution()) {
  const opts = parseCliArgs(process.argv.slice(2));
  const phoneServer = createPhoneServer(opts);
  const instance = await phoneServer.start();
  await seedBundledAppsOnceForCli(instance.appManager, instance.dataDir);
  console.log(
    `[DSH Phone] 服务已启动: ${instance.url} (mode=${opts.preview ? 'preview' : 'standard'}, dataDir=${instance.dataDir})`
  );

  const shutdown = async () => {
    await instance.close();
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
