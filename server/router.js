import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { DSH_ACTION_PERMISSION_MAP } from '../adapters/bridge-interface.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
});

const APP_RUNTIME_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'none'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'self'",
].join('; ');

function safeResolveUnder(baseDir, relPath) {
  const root = path.resolve(baseDir);
  const decoded = decodeURIComponent(String(relPath || '')).replaceAll('\\', '/');
  if (decoded.includes('\0') || path.isAbsolute(decoded) || /^[a-zA-Z]:/.test(decoded)) {
    const err = new Error('非法路径：禁止绝对路径或空字符');
    err.code = 'INVALID_PARAMS';
    err.statusCode = 400;
    throw err;
  }
  const normalizedRel = decoded.replace(/^\/+/, '');
  const resolved = path.resolve(root, normalizedRel);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    const err = new Error('非法路径：禁止目录逃逸');
    err.code = 'PATH_ESCAPE';
    err.statusCode = 403;
    throw err;
  }
  return resolved;
}

function getStatusCodeForError(err) {
  if (typeof err?.statusCode === 'number') return err.statusCode;
  switch (err?.code) {
    case 'NOT_FOUND':
    case 'APP_NOT_FOUND':
    case 'ENOENT':
      return 404;
    case 'PERMISSION_DENIED':
    case 'PERMISSION_REQUIRED':
    case 'USER_REJECTED_SILENT':
    case 'PATH_ESCAPE':
    case 'PREVIEW_DISABLED':
    case 'DOMAIN_NOT_WHITELISTED':
    case 'LOCAL_LAN_FORBIDDEN':
    case 'FORBIDDEN':
      return 403;
    case 'NOT_DECLARED':
    case 'INVALID_PARAMS':
    case 'INVALID_PATH':
    case 'INVALID_APP_ID':
    case 'INVALID_BACKUP':
    case 'CACHE_LIMIT_EXCEEDED':
    case 'EISDIR':
    case 'ENOTDIR':
    case 'INVALID_MANIFEST':
    case 'OBFUSCATED_CODE':
    case 'UNSAFE_ZIP_PATH':
      return 400;
    case 'DSH_NO_WORKSPACE':
    case 'DSH_DRAFT_CHANGED':
    case 'DSH_DRAFT_BUSY':
      return 409;
    case 'NOT_IMPLEMENTED_YET':
      return 501;
    case 'DSH_UNAVAILABLE':
    case 'BACKEND_UNAVAILABLE':
    case 'TOOL_UNAVAILABLE':
      return 503;
    case 'NET_REQUEST_FAILED':
    case 'TOO_MANY_REDIRECTS':
    case 'RESPONSE_TOO_LARGE':
      return 502;
    case 'TIMEOUT':
    case 'AUTHORIZATION_TIMEOUT':
      return 504;
    default:
      return 500;
  }
}

function sendJson(res, statusCode, data) {
  if (res.headersSent || res.writableEnded) return;
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function sendError(res, err, fallbackCode = 'INTERNAL_ERROR') {
  const status = getStatusCodeForError(err);
  const code = err?.code || fallbackCode;
  const payload = {
    ok: false,
    error: {
      code,
      message: err?.message || '服务端处理失败',
    },
  };
  if (err?.permissionId) payload.error.permissionId = err.permissionId;
  if (err?.details !== undefined) payload.error.details = err.details;
  if (err?.module) payload.error.module = err.module;
  if (err?.backupDir) payload.error.backupDir = err.backupDir;
  if (err?.rollbackFailures) payload.error.rollbackFailures = err.rollbackFailures;
  sendJson(res, status, payload);
}

function sendNotImplemented(res, moduleName) {
  sendJson(res, 501, {
    ok: false,
    error: {
      code: 'NOT_IMPLEMENTED_YET',
      message: `扩展模块 ${moduleName} 尚未挂载`,
      module: moduleName,
    },
  });
}

async function readRequestBuffer(req, maxBytes = 64 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      const err = new Error('请求体过大');
      err.code = 'INVALID_PARAMS';
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJsonBody(req) {
  const buf = await readRequestBuffer(req);
  if (buf.length === 0) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    const err = new Error('请求体不是合法 JSON');
    err.code = 'INVALID_PARAMS';
    err.statusCode = 400;
    throw err;
  }
}

async function serveStaticFile(res, filePath, extraHeaders = {}, method = 'GET') {
  let stat;
  try {
    stat = await fs.stat(filePath);
  } catch {
    return false;
  }
  if (!stat.isFile()) return false;

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const headers = {
    'Content-Type': contentType,
    'Content-Length': stat.size,
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  };
  res.writeHead(200, headers);
  if (method === 'HEAD') {
    res.end();
    return true;
  }
  const content = await fs.readFile(filePath);
  res.end(content);
  return true;
}

function parseUrlSegments(pathname) {
  return pathname
    .split('/')
    .filter((s) => s.length > 0)
    .map((s) => decodeURIComponent(s));
}

function sanitizeFileName(name) {
  return String(name || 'file.bin').replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5]/g, '_');
}

/**
 * 创建 Phase 1+ 统一 HTTP 网关处理器。
 */
export function createRouter({
  dataDir,
  catalog,
  configStore,
  storageManager,
  permissionEngine,
  appManager,
  sseBus,
  bridge,
  extensions = {},
  preview = false,
} = {}) {
  const pickedHandles = new Map();
  const saveTokens = new Map();
  const TEMP_HANDLE_TTL_MS = 30 * 60 * 1000;
  let mockClipboardText = '';

  function pruneTempHandles() {
    const cutoff = Date.now() - TEMP_HANDLE_TTL_MS;
    for (const [k, v] of pickedHandles.entries()) {
      if ((v.createdAt || 0) < cutoff) pickedHandles.delete(k);
    }
    for (const [k, v] of saveTokens.entries()) {
      if ((v.createdAt || 0) < cutoff) saveTokens.delete(k);
    }
  }

  function clearAppHandles(appId) {
    for (const [handle, info] of pickedHandles.entries()) {
      if (info.appId === appId) pickedHandles.delete(handle);
    }
    for (const [token, info] of saveTokens.entries()) {
      if (info.appId === appId) saveTokens.delete(token);
    }
  }

  function extractGrantToken(req, urlObj) {
    const headerVal = req?.headers?.['x-dsh-perm-grant'];
    if (typeof headerVal === 'string' && headerVal.trim()) return headerVal.trim();
    const queryVal = urlObj?.searchParams?.get('_permGrant');
    if (typeof queryVal === 'string' && queryVal.trim()) return queryVal.trim();
    return null;
  }

  function getAppVolumeEntry(appId) {
    if (storageManager?.getAppVolume) {
      return storageManager.getAppVolume(appId);
    }
    return { volume: 1, muted: false };
  }

  async function enforcePermissionSideEffects(appId, permStateMap = {}) {
    if (!permStateMap || typeof permStateMap !== 'object') return;
    if (Object.hasOwn(permStateMap, 'system.localBackend') && permStateMap['system.localBackend'] !== 'allow') {
      await extensions?.backendHost?.stop?.(appId).catch(() => {});
    }
    if (Object.hasOwn(permStateMap, 'dsh.quickButton') && permStateMap['dsh.quickButton'] !== 'allow') {
      await bridge?.unregisterQuickButtons?.(appId)?.catch?.(() => {});
    }
    if (Object.hasOwn(permStateMap, 'dsh.registerTool') && permStateMap['dsh.registerTool'] !== 'allow') {
      await bridge?.unregisterTools?.(appId)?.catch?.(() => {});
    }
  }

  async function requireApp(appId, { includeCache = false } = {}) {
    const app = await appManager.getApp(appId, { includeCache });
    if (!app) {
      const err = new Error(`应用不存在: ${appId}`);
      err.code = 'APP_NOT_FOUND';
      err.statusCode = 404;
      throw err;
    }
    return app;
  }

  async function requirePermission(appId, manifest, permissionId, req = null, urlObj = null) {
    const grantToken = extractGrantToken(req, urlObj);
    const res = await permissionEngine.checkPermission(appId, manifest, permissionId, {
      grantToken,
      consumeGrant: true,
    });
    if (!res?.allowed) {
      const err = new Error(res?.message || `权限未授权: ${permissionId}`);
      err.code = res?.code || 'PERMISSION_DENIED';
      err.statusCode = 403;
      err.permissionId = permissionId;
      err.details = res;
      throw err;
    }
    return res;
  }

  return async function router(req, res) {
    try {
      const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = urlObj.pathname;
      const method = (req.method || 'GET').toUpperCase();

      if (method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type,Authorization,x-dsh-ipc-token,x-file-name,x-file-mime,x-dsh-perm-grant',
        });
        res.end();
        return;
      }

      // 1. SSE 事件总线
      if (method === 'GET' && pathname === '/api/events') {
        sseBus.attach(req, res);
        return;
      }

      // 2. 权限字典与全局配置
      if (method === 'GET' && pathname === '/api/catalog/permissions') {
        const currentCatalog = permissionEngine?.getCatalog?.() ?? catalog;
        sendJson(res, 200, { ok: true, catalog: currentCatalog });
        return;
      }

      if (pathname === '/api/config') {
        if (method === 'GET') {
          const config = await configStore.get();
          const desktopLayout = (await configStore.getDesktopLayout?.()) ?? null;
          sendJson(res, 200, { ok: true, config, desktopLayout });
          return;
        }
        if (method === 'PATCH') {
          const patch = await readJsonBody(req);
          const prev = await configStore.get();
          let desktopLayout = null;
          const configPatch = { ...patch };
          if (configPatch.desktopLayout !== undefined) {
            desktopLayout = (await configStore.saveDesktopLayout?.(configPatch.desktopLayout)) ?? configPatch.desktopLayout;
            delete configPatch.desktopLayout;
          }
          const config =
            Object.keys(configPatch).length > 0
              ? await configStore.update(configPatch)
              : await configStore.get();
          if (sseBus) {
            sseBus.emit('config.changed', { config, ...(desktopLayout ? { desktopLayout } : {}) });
            if (
              (patch.masterVolume !== undefined && patch.masterVolume !== prev?.masterVolume) ||
              (patch.masterMuted !== undefined && patch.masterMuted !== prev?.masterMuted)
            ) {
              sseBus.emit('volume.changed', {
                scope: 'master',
                masterVolume: config.masterVolume ?? 1,
                masterMuted: Boolean(config.masterMuted),
              });
            }
          }
          sendJson(res, 200, { ok: true, config, ...(desktopLayout ? { desktopLayout } : {}) });
          return;
        }
      }

      if (pathname === '/api/desktop-layout') {
        if (method === 'GET') {
          const layout = (await configStore.getDesktopLayout?.()) ?? { folders: [], order: [], categories: {} };
          sendJson(res, 200, { ok: true, layout });
          return;
        }
        if (method === 'PUT' || method === 'PATCH') {
          const layout = await readJsonBody(req);
          const saved = (await configStore.saveDesktopLayout?.(layout)) ?? layout;
          sseBus?.emit('config.changed', { desktopLayout: saved });
          sendJson(res, 200, { ok: true, layout: saved });
          return;
        }
      }

      // 3. 预览模拟台接口
      if (pathname === '/api/preview/dsh-state') {
        const previewEnabled = Boolean(preview || bridge?.isMock);
        if (!previewEnabled || !bridge?.getPreviewState) {
          sendError(res, {
            code: 'PREVIEW_DISABLED',
            statusCode: 403,
            message: '当前非预览模式或宿主不支持模拟状态',
          });
          return;
        }
        if (method === 'GET') {
          const state = await bridge.getPreviewState();
          sendJson(res, 200, { ok: true, state });
          return;
        }
        if (method === 'POST') {
          const body = await readJsonBody(req);
          let state;
          if (body?.action === 'triggerQuickButton') {
            const triggerResult = await bridge.triggerQuickButton(body);
            state = await bridge.getPreviewState();
            sendJson(res, 200, { ok: true, triggered: triggerResult, state });
            return;
          }
          state = await bridge.setPreviewState(body);
          sendJson(res, 200, { ok: true, state });
          return;
        }
      }

      // 3.5 DSH 前端宿主双向桥接（dsh-client-entry.js <-> dsh-host-adapter.js）
      if (pathname.startsWith('/api/host-bridge/')) {
        const fb = bridge?.frontendBridge;
        if (!fb) {
          sendError(res, {
            code: 'DSH_UNAVAILABLE',
            statusCode: 503,
            message: '当前模式未启用 DSH 前端双向桥接通道',
          });
          return;
        }
        if (pathname === '/api/host-bridge/state') {
          if (method === 'GET') {
            sendJson(res, 200, { ok: true, state: fb.getClientState() });
            return;
          }
          if (method === 'POST') {
            const body = await readJsonBody(req);
            const state = fb.updateClientState(body);
            sendJson(res, 200, { ok: true, state });
            return;
          }
        }
        if (pathname === '/api/host-bridge/commands' && method === 'GET') {
          fb.attachCommandStream(req, res, urlObj.searchParams.get('clientId'));
          return;
        }
        if (pathname === '/api/host-bridge/result' && method === 'POST') {
          const body = await readJsonBody(req);
          const result = fb.resolveCommandResult(body);
          sendJson(res, 200, { ok: true, ...result });
          return;
        }
        if (pathname === '/api/host-bridge/quick-button' && method === 'POST') {
          const body = await readJsonBody(req);
          const result = await bridge.triggerQuickButton(body);
          sendJson(res, 200, { ok: true, ...result });
          return;
        }
      }

      if (pathname === '/api/dsh/quick-buttons/temporary' && method === 'DELETE') {
        const result = (await bridge?.unregisterQuickButtons?.(null, null, { temporaryOnly: true })) || {
          unregistered: true,
        };
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      // 4. 应用集合操作
      if (method === 'GET' && pathname === '/api/apps') {
        const rawApps = await appManager.listApps({ includeCache: true });
        const apps = await Promise.all(
          rawApps.map(async (app) => {
            const volume = getAppVolumeEntry(app.id);
            const backendStatus = extensions?.backendHost?.getStatus
              ? await extensions.backendHost.getStatus(app.id)
              : null;
            return {
              ...app,
              volume,
              backendStatus,
            };
          })
        );
        sendJson(res, 200, { ok: true, apps });
        return;
      }

      if (method === 'GET' && pathname === '/api/apps/bundled') {
        const items = appManager.listBundledUpdates ? appManager.listBundledUpdates() : [];
        sendJson(res, 200, { ok: true, items, apps: items });
        return;
      }

      if (pathname.startsWith('/api/apps/bundled/') && pathname.endsWith('/upgrade') && method === 'POST') {
        const segments = parseUrlSegments(pathname);
        const targetId = segments[3];
        const items = appManager.listBundledUpdates ? appManager.listBundledUpdates() : [];
        const match = items.find((item) => item.id === targetId);
        if (!match) {
          sendError(res, { code: 'APP_NOT_FOUND', statusCode: 404, message: `未找到内置应用: ${targetId}` });
          return;
        }
        const installed = await appManager.installApp({ sourcePath: match.sourcePath });
        sseBus?.emit('app.installed', {
          appId: installed.id,
          app: installed,
          isUpgrade: Boolean(installed.isUpgrade),
        });
        sendJson(res, 200, {
          ok: true,
          app: installed,
          permissions: installed.permissions,
          isUpgrade: Boolean(installed.isUpgrade),
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/apps/inspect') {
        const body = await readJsonBody(req);
        const result = await appManager.inspectPackage(body);
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (method === 'POST' && pathname === '/api/apps/install') {
        const contentType = String(req.headers['content-type'] || '').toLowerCase();
        let installInput;
        if (
          contentType.includes('application/zip') ||
          contentType.includes('application/octet-stream')
        ) {
          const zipBuffer = await readRequestBuffer(req);
          installInput = { zipBuffer };
        } else {
          installInput = await readJsonBody(req);
        }
        const installed = await appManager.installApp(installInput);
        const appId = installed?.id || installed?.app?.id || installed?.manifest?.id;
        const app = installed?.app || (appId ? await appManager.getApp(appId, { includeCache: true }) : installed);
        const permissions =
          installed?.permissions ||
          (app ? await permissionEngine.getAppPermissions(app.id, app.manifest) : null);
        const isUpgrade = Boolean(installed?.isUpgrade);
        sseBus?.emit('app.installed', { appId: app?.id || appId, app, isUpgrade });
        sendJson(res, 200, { ok: true, app, permissions, isUpgrade });
        return;
      }

      if (method === 'GET' && pathname === '/api/tools/status') {
        if (!extensions?.toolRunner?.probeTools) {
          sendNotImplemented(res, 'toolRunner');
          return;
        }
        const tools = extensions.toolRunner.probeTools();
        sendJson(res, 200, { ok: true, tools });
        return;
      }

      if (method === 'GET' && pathname === '/api/cache') {
        const cfg = await configStore.get();
        const defaultLimitBytes = (Number(cfg?.cacheLimitMbPerApp) || 512) * 1024 * 1024;
        const perAppLimits = {};
        if (cfg?.perAppCacheLimitsMb && typeof cfg.perAppCacheLimitsMb === 'object') {
          for (const [id, mb] of Object.entries(cfg.perAppCacheLimitsMb)) {
            if (typeof mb === 'number' && mb > 0) {
              perAppLimits[id] = mb * 1024 * 1024;
            }
          }
        }
        const stats = storageManager.listAllCacheStats
          ? await storageManager.listAllCacheStats(perAppLimits, defaultLimitBytes)
          : [];
        sendJson(res, 200, { ok: true, apps: stats, defaultLimitBytes });
        return;
      }

      // 5. Phase 3/5 全局监控、备份与迁移（扩展模块未装配返回 501）
      if (method === 'GET' && pathname === '/api/monitor/resources') {
        const monitor = extensions?.resourceMonitor;
        if (!monitor?.getStatuses && !monitor?.getSnapshot) {
          sendNotImplemented(res, 'resourceMonitor');
          return;
        }
        const snapshot = monitor.getStatuses ? await monitor.getStatuses() : await monitor.getSnapshot();
        sendJson(res, 200, { ok: true, ...snapshot });
        return;
      }

      if (method === 'POST' && pathname === '/api/backup/export') {
        if (!extensions?.backupManager?.exportBackup) {
          sendNotImplemented(res, 'backupManager');
          return;
        }
        const body = await readJsonBody(req);
        const result = await extensions.backupManager.exportBackup(body);
        if (urlObj.searchParams.get('download') === '1' && result?.buffer) {
          res.writeHead(200, {
            'Content-Type': 'application/zip',
            'Content-Disposition': `attachment; filename="${result.fileName || 'backup.dshphone-backup.zip'}"`,
            'Content-Length': result.buffer.length,
          });
          res.end(result.buffer);
          return;
        }
        const { buffer: _buf, ...jsonResult } = result || {};
        sendJson(res, 200, { ok: true, ...jsonResult });
        return;
      }

      if (method === 'POST' && pathname === '/api/backup/import') {
        if (!extensions?.backupManager?.importBackup) {
          sendNotImplemented(res, 'backupManager');
          return;
        }
        const contentType = String(req.headers['content-type'] || '').toLowerCase();
        let result;
        if (
          contentType.includes('application/zip') ||
          contentType.includes('application/octet-stream')
        ) {
          const zipBuffer = await readRequestBuffer(req);
          const strategy = urlObj.searchParams.get('strategy') || 'merge';
          result = await extensions.backupManager.importBackup(zipBuffer, { strategy });
        } else {
          const body = await readJsonBody(req);
          const strategy = body?.strategy || 'merge';
          result = await extensions.backupManager.importBackup(body, { strategy });
        }
        pickedHandles.clear();
        saveTokens.clear();
        const freshConfig = await configStore.get();
        const freshLayout = (await configStore.getDesktopLayout?.()) ?? null;
        sseBus?.emit('backup.imported', {
          strategy: result.strategy,
          restoredCount: result.restoredCount,
        });
        sseBus?.emit('config.changed', {
          backupImported: true,
          strategy: result.strategy,
          config: freshConfig,
          ...(freshLayout ? { desktopLayout: freshLayout } : {}),
        });
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (method === 'POST' && pathname === '/api/migrate/scan') {
        const bm = extensions?.backupManager;
        if (!bm?.scanOldPluginData && !bm?.scanLegacy) {
          sendNotImplemented(res, 'backupManager');
          return;
        }
        const body = await readJsonBody(req);
        const result = bm.scanOldPluginData
          ? await bm.scanOldPluginData(body?.oldDirPath, { targetAppId: body?.targetAppId })
          : await bm.scanLegacy(body);
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (method === 'POST' && pathname === '/api/migrate/run') {
        const bm = extensions?.backupManager;
        if (!bm?.runOldPluginMigration && !bm?.runMigration) {
          sendNotImplemented(res, 'backupManager');
          return;
        }
        const body = await readJsonBody(req);
        const result = bm.runOldPluginMigration
          ? await bm.runOldPluginMigration(body)
          : await bm.runMigration(body);
        const changedApps = [...new Set((result?.migratedItems || []).filter((item) => !item.fileOnly).map((item) => item.targetAppId))];
        if (changedApps.length > 0) sseBus?.emit('migration.completed', { appIds: changedApps });
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      // 6. 单应用路由 /api/apps/:id/...
      if (pathname.startsWith('/api/apps/')) {
        const segments = parseUrlSegments(pathname);
        // segments: ['api', 'apps', appId, ...]
        const appId = segments[2];
        if (!appId) {
          sendError(res, { code: 'INVALID_PARAMS', statusCode: 400, message: '缺少 appId' });
          return;
        }
        const sub = segments.slice(3);

        // GET /api/apps/:id
        if (sub.length === 0 && method === 'GET') {
          const app = await requireApp(appId, { includeCache: true });
          sendJson(res, 200, {
            ok: true,
            app: {
              ...app,
              volume: getAppVolumeEntry(appId),
            },
          });
          return;
        }

        // DELETE /api/apps/:id
        if (sub.length === 0 && method === 'DELETE') {
          await requireApp(appId);
          await bridge?.unregisterQuickButtons?.(appId)?.catch?.(() => {});
          await bridge?.unregisterTools?.(appId)?.catch?.(() => {});
          await appManager.uninstallApp(appId);
          clearAppHandles(appId);
          sseBus?.emit('app.uninstalled', { appId });
          sendJson(res, 200, { ok: true, appId, uninstalled: true });
          return;
        }

        // PATCH /api/apps/:id/window
        if (sub.length === 1 && sub[0] === 'window' && method === 'PATCH') {
          await requireApp(appId);
          const state = await readJsonBody(req);
          const windowState = await storageManager.setWindowState(appId, state);
          sendJson(res, 200, { ok: true, appId, windowState });
          return;
        }

        // PATCH /api/apps/:id/volume
        if (sub.length === 1 && sub[0] === 'volume' && method === 'PATCH') {
          await requireApp(appId);
          const body = await readJsonBody(req);
          const current = getAppVolumeEntry(appId);
          const nextPatch = {
            volume:
              typeof body.volume === 'number' && Number.isFinite(body.volume)
                ? Math.min(1, Math.max(0, body.volume))
                : current.volume,
            muted: typeof body.muted === 'boolean' ? body.muted : current.muted,
          };
          const next = storageManager?.setAppVolume
            ? storageManager.setAppVolume(appId, nextPatch)
            : nextPatch;
          const cfg = await configStore.get();
          const masterVolume = typeof cfg?.masterVolume === 'number' ? cfg.masterVolume : 1;
          const masterMuted = Boolean(cfg?.masterMuted);
          const effectiveVolume = masterMuted || next.muted ? 0 : masterVolume * next.volume;
          const payload = {
            appId,
            masterVolume,
            masterMuted,
            appVolume: next.volume,
            appMuted: next.muted,
            effectiveVolume,
          };
          sseBus?.emit('volume.changed', payload);
          sendJson(res, 200, { ok: true, ...payload });
          return;
        }

        // 权限管理
        if (sub[0] === 'permissions') {
          const app = await requireApp(appId);
          if (sub.length === 1 && method === 'GET') {
            const permissions = await permissionEngine.getAppPermissions(appId, app.manifest);
            sendJson(res, 200, { ok: true, appId, permissions });
            return;
          }
          if (sub.length === 1 && method === 'PATCH') {
            const patch = await readJsonBody(req);
            const changedPermissions = {};
            if (patch?.permissions && typeof patch.permissions === 'object' && !Array.isArray(patch.permissions)) {
              for (const [k, v] of Object.entries(patch.permissions)) {
                if (v === 'allow' || v === 'ask' || v === 'deny') {
                  changedPermissions[k] = v;
                }
              }
            } else if (typeof patch?.permissionId === 'string') {
              if (patch.state === 'allow' || patch.state === 'ask' || patch.state === 'deny') {
                changedPermissions[patch.permissionId] = patch.state;
              }
            } else if (patch && typeof patch === 'object') {
              for (const [k, v] of Object.entries(patch)) {
                if (k === 'permissions' || k === 'promptAfterDeny' || k === 'promptAfterDenyDefault') continue;
                if (v === 'allow' || v === 'ask' || v === 'deny') {
                  changedPermissions[k] = v;
                }
              }
            }
            const permissions = await permissionEngine.updateAppPermissions(appId, app.manifest, patch);
            for (const permId of Object.keys(changedPermissions)) {
              if (Object.hasOwn(permissions.permissions || {}, permId)) {
                changedPermissions[permId] = permissions.permissions[permId];
              }
            }
            await enforcePermissionSideEffects(appId, changedPermissions);
            sseBus?.emit('permission.changed', {
              appId,
              permissions,
              changedPermissions,
              promptAfterDeny: permissions.promptAfterDeny,
            });
            sendJson(res, 200, { ok: true, appId, permissions });
            return;
          }
          if (sub.length === 2 && sub[1] === 'check-or-prompt' && method === 'POST') {
            const body = await readJsonBody(req);
            const permissionId = body?.permissionId;
            if (!permissionId) {
              sendError(res, { code: 'INVALID_PARAMS', statusCode: 400, message: '缺少 permissionId' });
              return;
            }
            let result;
            if (body.decision !== undefined) {
              result = await permissionEngine.recordPromptDecision(
                appId,
                app.manifest,
                permissionId,
                body.decision
              );
              const isOnce = body.decision === 'allow_once' || body.decision === 'once';
              if (!isOnce) {
                await enforcePermissionSideEffects(appId, { [permissionId]: result.state });
                const latestPerms = await permissionEngine.getAppPermissions(appId, app.manifest);
                sseBus?.emit('permission.changed', {
                  appId,
                  permissionId,
                  result,
                  permissions: latestPerms,
                  changedPermissions: { [permissionId]: result.state },
                });
              }
            } else {
              result = await permissionEngine.checkPermission(appId, app.manifest, permissionId);
            }
            sendJson(res, 200, { ok: true, appId, permissionId, ...result });
            return;
          }
          if (sub.length === 2 && sub[1] === 'grants' && method === 'DELETE') {
            await requireApp(appId);
            const permissionId = urlObj.searchParams.get('permissionId') || null;
            permissionEngine.clearAppOneTimeGrants?.(appId, permissionId);
            sendJson(res, 200, { ok: true, appId, cleared: true });
            return;
          }
        }

        // 私有存储 KV
        if (sub[0] === 'storage') {
          const app = await requireApp(appId);
          await requirePermission(appId, app.manifest, 'storage.private', req, urlObj);
          if (sub.length === 1 && method === 'GET') {
            const keys = await storageManager.listKeys(appId);
            sendJson(res, 200, { ok: true, appId, keys });
            return;
          }
          if (sub.length === 2) {
            const key = sub[1];
            if (method === 'GET') {
              const read = storageManager.getValueWithMigrationRevision
                ? await storageManager.getValueWithMigrationRevision(appId, key)
                : { value: await storageManager.getValue(appId, key), migrationRevision: '' };
              const { value, migrationRevision } = read;
              sendJson(res, 200, {
                ok: true,
                appId,
                key,
                value: value === undefined ? null : value,
                exists: value !== undefined,
                migrationRevision,
              });
              return;
            }
            if (method === 'PUT' || method === 'POST') {
              const body = await readJsonBody(req);
              const val =
                body && typeof body === 'object' && Object.hasOwn(body, 'value') ? body.value : body;
              await storageManager.setValue(appId, key, val, {
                checkMigrationRevision: true,
                expectedMigrationRevision: req.headers['x-dsh-storage-revision'],
              });
              sendJson(res, 200, { ok: true, appId, key, value: val });
              return;
            }
            if (method === 'DELETE') {
              await storageManager.removeValue(appId, key, {
                checkMigrationRevision: true,
                expectedMigrationRevision: req.headers['x-dsh-storage-revision'],
              });
              sendJson(res, 200, { ok: true, appId, key, deleted: true });
              return;
            }
          }
        }

        // 私有文件空间
        if (sub[0] === 'files') {
          const app = await requireApp(appId);
          await requirePermission(appId, app.manifest, 'storage.private', req, urlObj);
          const relPath = sub.slice(1).join('/');
          if (method === 'GET') {
            const isListRequest =
              sub.length === 1 ||
              pathname.endsWith('/') ||
              urlObj.searchParams.get('list') === '1';
            if (isListRequest) {
              const files = await storageManager.listFiles(appId, relPath);
              sendJson(res, 200, { ok: true, appId, dir: relPath, files });
              return;
            }
            const buf = await storageManager.readFile(appId, relPath);
            if (urlObj.searchParams.get('encoding') === 'base64') {
              sendJson(res, 200, {
                ok: true,
                appId,
                path: relPath,
                contentBase64: Buffer.from(buf).toString('base64'),
              });
              return;
            }
            const ext = path.extname(relPath).toLowerCase();
            res.writeHead(200, {
              'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
              'Content-Length': buf.length,
              'X-Content-Type-Options': 'nosniff',
            });
            res.end(buf);
            return;
          }
          if (method === 'POST' || method === 'PUT') {
            if (!relPath) {
              sendError(res, { code: 'INVALID_PARAMS', statusCode: 400, message: '缺少文件路径' });
              return;
            }
            const contentType = String(req.headers['content-type'] || '').toLowerCase();
            let data;
            if (contentType.includes('application/json')) {
              const body = await readJsonBody(req);
              if (body?.encoding === 'base64' && typeof body.content === 'string') {
                data = Buffer.from(body.content, 'base64');
              } else {
                data = typeof body?.content === 'string' ? body.content : JSON.stringify(body?.content ?? '');
              }
            } else {
              data = await readRequestBuffer(req);
            }
            await storageManager.writeFile(appId, relPath, data);
            sendJson(res, 200, { ok: true, appId, path: relPath });
            return;
          }
          if (method === 'DELETE') {
            if (!relPath) {
              sendError(res, { code: 'INVALID_PARAMS', statusCode: 400, message: '缺少文件路径' });
              return;
            }
            await storageManager.deleteFile(appId, relPath);
            sendJson(res, 200, { ok: true, appId, path: relPath, deleted: true });
            return;
          }
        }

        // 缓存统计、文件读取与清理
        if (sub[0] === 'cache') {
          await requireApp(appId);
          if (sub.length === 1) {
            if (method === 'GET') {
              const cfg = await configStore.get();
              const limitMb = cfg?.perAppCacheLimitsMb?.[appId] ?? cfg?.cacheLimitMbPerApp ?? 512;
              const limitBytes = Number(limitMb) > 0 ? Number(limitMb) * 1024 * 1024 : null;
              const stats = await storageManager.getCacheStats(appId, limitBytes);
              sendJson(res, 200, { ok: true, ...stats, appId });
              return;
            }
            if (method === 'DELETE') {
              const result = await storageManager.clearCache(appId);
              sendJson(res, 200, { ok: true, appId, ...result });
              return;
            }
          }
          if (sub[1] === 'files' && sub.length >= 3 && method === 'GET') {
            const rel = sub.slice(2).join('/');
            const filePath = safeResolveUnder(path.join(dataDir, 'cache', appId), rel);
            const served = await serveStaticFile(res, filePath);
            if (served) return;
            sendError(res, { code: 'NOT_FOUND', statusCode: 404, message: `缓存文件不存在: ${rel}` });
            return;
          }
        }

        // 心跳上报、注销与强杀
        if (sub[0] === 'heartbeat') {
          await requireApp(appId);
          if (
            (sub.length === 1 && method === 'DELETE') ||
            (sub.length === 2 && sub[1] === 'untrack' && method === 'POST')
          ) {
            extensions?.resourceMonitor?.untrack?.(appId);
            sendJson(res, 200, { ok: true, appId, untracked: true });
            return;
          }
          if (sub.length === 1 && method === 'POST') {
            if (!extensions?.resourceMonitor?.recordHeartbeat) {
              sendNotImplemented(res, 'resourceMonitor');
              return;
            }
            const body = await readJsonBody(req);
            const result = extensions.resourceMonitor.recordHeartbeat(appId, body?.ts);
            sendJson(res, 200, { ok: true, ...result });
            return;
          }
        }

        if (sub.length === 1 && sub[0] === 'kill' && method === 'POST') {
          await requireApp(appId);
          if (extensions?.resourceMonitor?.forceKillApp) {
            const result = await extensions.resourceMonitor.forceKillApp(appId);
            sendJson(res, 200, { ok: true, ...result });
            return;
          }
          if (extensions?.backendHost?.kill) {
            const result = await extensions.backendHost.kill(appId);
            sendJson(res, 200, { ok: true, killed: true, ...result });
            return;
          }
          sendNotImplemented(res, 'resourceMonitor');
          return;
        }

        // 单文件与剪贴板中转
        if (sub[0] === 'bridge') {
          pruneTempHandles();
          const app = await requireApp(appId);
          const cacheLimitBytes = storageManager.getCacheLimitBytes
            ? storageManager.getCacheLimitBytes(appId, configStore)
            : null;
          if (sub[1] === 'file-pick') {
            if (method === 'POST') {
              await requirePermission(appId, app.manifest, 'files.pickSingle', req, urlObj);
              const contentType = String(req.headers['content-type'] || '').toLowerCase();
              const handle = `pick_${crypto.randomBytes(8).toString('hex')}`;

              if (!contentType.includes('application/json')) {
                const rawName = req.headers['x-file-name']
                  ? decodeURIComponent(String(req.headers['x-file-name']))
                  : 'picked.bin';
                const name = sanitizeFileName(rawName);
                const mime = String(req.headers['x-file-mime'] || contentType || 'application/octet-stream');
                const relCachePath = `picked/${handle}_${name}`;
                const targetPath = safeResolveUnder(path.join(dataDir, 'cache', appId), relCachePath);
                await fs.mkdir(path.dirname(targetPath), { recursive: true });
                await pipeline(req, fsSync.createWriteStream(targetPath));
                if (cacheLimitBytes && storageManager.enforceCacheQuota) {
                  storageManager.enforceCacheQuota(appId, cacheLimitBytes, { keepFilePath: targetPath });
                }
                const stat = await fs.stat(targetPath);
                pickedHandles.set(handle, { appId, name, mime, size: stat.size, relCachePath, createdAt: Date.now() });
                sendJson(res, 200, { ok: true, handle, name, size: stat.size, mime });
                return;
              }

              const body = await readJsonBody(req);
              const name = sanitizeFileName(body?.name || 'picked.bin');
              const mime = String(body?.mime || 'application/octet-stream');
              let buf;
              if (typeof body?.contentBase64 === 'string') {
                buf = Buffer.from(body.contentBase64, 'base64');
              } else if (typeof body?.content === 'string') {
                buf = Buffer.from(body.content, 'utf8');
              } else {
                sendError(res, { code: 'INVALID_PARAMS', statusCode: 400, message: '缺少文件内容' });
                return;
              }
              const relCachePath = `picked/${handle}_${name}`;
              await storageManager.writeCacheFile(appId, relCachePath, buf, { limitBytes: cacheLimitBytes });
              pickedHandles.set(handle, { appId, name, mime, size: buf.length, relCachePath, createdAt: Date.now() });
              sendJson(res, 200, { ok: true, handle, name, size: buf.length, mime });
              return;
            }
            if (method === 'GET' && sub[2]) {
              await requirePermission(appId, app.manifest, 'files.pickSingle', req, urlObj);
              const record = pickedHandles.get(sub[2]);
              if (!record || record.appId !== appId) {
                sendError(res, { code: 'NOT_FOUND', statusCode: 404, message: '文件句柄不存在或已失效' });
                return;
              }
              const filePath = safeResolveUnder(path.join(dataDir, 'cache', appId), record.relCachePath);
              const stat = await fs.stat(filePath);
              res.writeHead(200, {
                'Content-Type': record.mime || 'application/octet-stream',
                'Content-Length': stat.size,
                'X-Content-Type-Options': 'nosniff',
              });
              await pipeline(fsSync.createReadStream(filePath), res);
              return;
            }
          }

          if (sub[1] === 'file-save') {
            if (method === 'POST') {
              await requirePermission(appId, app.manifest, 'files.saveSingle', req, urlObj);
              const contentType = String(req.headers['content-type'] || '').toLowerCase();
              const token = `save_${crypto.randomBytes(8).toString('hex')}`;
              let suggestedName;
              let size;
              let relCachePath;

              if (!contentType.includes('application/json')) {
                const rawName = req.headers['x-file-name']
                  ? decodeURIComponent(String(req.headers['x-file-name']))
                  : 'export.bin';
                suggestedName = sanitizeFileName(rawName);
                relCachePath = `exports/${token}_${suggestedName}`;
                const targetPath = safeResolveUnder(path.join(dataDir, 'cache', appId), relCachePath);
                await fs.mkdir(path.dirname(targetPath), { recursive: true });
                await pipeline(req, fsSync.createWriteStream(targetPath));
                if (cacheLimitBytes && storageManager.enforceCacheQuota) {
                  storageManager.enforceCacheQuota(appId, cacheLimitBytes, { keepFilePath: targetPath });
                }
                size = (await fs.stat(targetPath)).size;
              } else {
                const body = await readJsonBody(req);
                suggestedName = sanitizeFileName(body?.suggestedName || 'export.txt');
                const encoding = body?.encoding === 'base64' ? 'base64' : 'utf8';
                const buf = Buffer.from(String(body?.content ?? ''), encoding);
                relCachePath = `exports/${token}_${suggestedName}`;
                await storageManager.writeCacheFile(appId, relCachePath, buf, { limitBytes: cacheLimitBytes });
                size = buf.length;
              }

              saveTokens.set(token, { appId, suggestedName, relCachePath, size, createdAt: Date.now() });
              sendJson(res, 200, { ok: true, token, suggestedName, size });
              return;
            }
            if (method === 'GET' && sub[2]) {
              const record = saveTokens.get(sub[2]);
              if (!record || record.appId !== appId) {
                sendError(res, { code: 'NOT_FOUND', statusCode: 404, message: '保存令牌无效或已过期' });
                return;
              }
              saveTokens.delete(sub[2]);
              const filePath = safeResolveUnder(path.join(dataDir, 'cache', appId), record.relCachePath);
              const stat = await fs.stat(filePath);
              res.writeHead(200, {
                'Content-Type': 'application/octet-stream',
                'Content-Disposition': `attachment; filename="${record.suggestedName}"`,
                'Content-Length': stat.size,
                'X-Content-Type-Options': 'nosniff',
              });
              try {
                await pipeline(fsSync.createReadStream(filePath), res);
              } finally {
                await fs.unlink(filePath).catch(() => {});
              }
              return;
            }
          }

          if (sub[1] === 'clipboard' && method === 'POST') {
            const body = await readJsonBody(req);
            const action = body?.action || (body?.text !== undefined ? 'write' : 'read');
            if (action === 'write') {
              await requirePermission(appId, app.manifest, 'clipboard.write', req, urlObj);
              mockClipboardText = String(body?.text ?? '');
              if (bridge?.writeClipboard) {
                await bridge.writeClipboard(mockClipboardText);
              }
              sendJson(res, 200, { ok: true, action: 'write' });
              return;
            }
            if (action === 'read') {
              await requirePermission(appId, app.manifest, 'clipboard.read', req, urlObj);
              const text = bridge?.readClipboard ? await bridge.readClipboard() : mockClipboardText;
              sendJson(res, 200, { ok: true, action: 'read', text });
              return;
            }
            sendError(res, { code: 'INVALID_PARAMS', statusCode: 400, message: '不支持的剪贴板动作' });
            return;
          }
        }

        // 清理应用临时快捷按钮（仅删除 temporary=true 的快捷按钮）
        if (sub[0] === 'dsh' && sub[1] === 'quick-buttons' && sub.length === 2 && method === 'DELETE') {
          await requireApp(appId);
          const instanceToken = urlObj.searchParams.get('instanceToken') || null;
          const result = (await bridge?.unregisterQuickButtons?.(appId, null, {
            temporaryOnly: true,
            instanceToken,
          })) || { unregistered: true };
          sendJson(res, 200, { ok: true, appId, ...result });
          return;
        }

        // DSH 统一桥接转发
        if (sub[0] === 'dsh' && sub.length === 2 && method === 'POST') {
          const action = sub[1];
          const app = await requireApp(appId);
          const permissionId = DSH_ACTION_PERMISSION_MAP[action];
          if (!permissionId) {
            sendError(res, {
              code: 'INVALID_PARAMS',
              statusCode: 400,
              message: `未知的 DSH 桥接动作: ${action}`,
            });
            return;
          }
          const permRes = await requirePermission(appId, app.manifest, permissionId, req, urlObj);
          if (!bridge) {
            sendError(res, {
              code: 'DSH_UNAVAILABLE',
              statusCode: 503,
              message: 'DSH 宿主适配器不可用',
            });
            return;
          }

          const body = await readJsonBody(req);
          let result;
          if (action === 'globalConfig') {
            if (body?.op === 'set' || body?.patch !== undefined) {
              const cfgArg = body?.namespace || body?.ns ? body : (body.patch ?? body);
              result = await bridge.setGlobalConfig(cfgArg);
            } else {
              result = await bridge.getGlobalConfig();
            }
          } else if (action === 'setGlobalConfig') {
            const cfgArg =
              body?.namespace || body?.ns
                ? body
                : (body?.patch && (body.patch.namespace || body.patch.ns)
                  ? body.patch
                  : (body?.patch ?? body));
            result = await bridge.setGlobalConfig(cfgArg);
          } else if (action === 'getGlobalConfig' || action === 'getAppearance' || action === 'readStatus') {
            result = await bridge[action](body);
          } else if (action === 'registerQuickButton') {
            const isTemporary = Boolean(permRes?.grantUsed);
            result = await bridge.registerQuickButton({
              ...body,
              appId,
              temporary: isTemporary,
              instanceToken: isTemporary ? (body?.instanceToken || null) : null,
            });
          } else if (typeof bridge[action] === 'function') {
            result = await bridge[action]({ ...body, appId });
          } else {
            sendError(res, {
              code: 'DSH_UNAVAILABLE',
              statusCode: 503,
              message: `宿主适配器未实现动作: ${action}`,
            });
            return;
          }
          sendJson(res, 200, { ok: true, result });
          return;
        }

        // 扩展路由：联网、工具代跑、本地后端托管
        const grantToken = extractGrantToken(req, urlObj);
        if (sub[0] === 'net') {
          if (sub[1] === 'request' && method === 'POST') {
            if (!extensions?.netProxy?.handleRequest) {
              sendNotImplemented(res, 'netProxy');
              return;
            }
            const body = await readJsonBody(req);
            const result = await extensions.netProxy.handleRequest(appId, body, { grantToken });
            sendJson(res, 200, { ok: true, ...result });
            return;
          }
          if (sub[1] === 'media-proxy' && method === 'GET') {
            if (!extensions?.netProxy?.handleMediaProxy) {
              sendNotImplemented(res, 'netProxy');
              return;
            }
            await extensions.netProxy.handleMediaProxy(appId, req, res, urlObj, { grantToken });
            return;
          }
        }

        if (sub[0] === 'tools' && sub[1] === 'run' && method === 'POST') {
          if (!extensions?.toolRunner?.run) {
            sendNotImplemented(res, 'toolRunner');
            return;
          }
          const body = await readJsonBody(req);
          const result = await extensions.toolRunner.run(appId, body, { pickedHandles, grantToken });
          sendJson(res, 200, { ok: true, ...result });
          return;
        }

        if (sub[0] === 'backend') {
          if (!extensions?.backendHost) {
            sendNotImplemented(res, 'backendHost');
            return;
          }
          if (sub[1] === 'status' && method === 'GET') {
            await requireApp(appId);
            const status = extensions.backendHost.getStatus(appId);
            sendJson(res, 200, { ok: true, ...status });
            return;
          }
          if (sub[1] === 'start' && method === 'POST') {
            const result = await extensions.backendHost.start(appId, { grantToken });
            sendJson(res, 200, { ok: true, ...result });
            return;
          }
          if (sub[1] === 'stop' && method === 'POST') {
            const result = await extensions.backendHost.stop(appId);
            sendJson(res, 200, { ok: true, ...result });
            return;
          }
          if (sub[1] === 'kill' && method === 'POST') {
            const result = await extensions.backendHost.kill(appId);
            sendJson(res, 200, { ok: true, ...result });
            return;
          }
          if (sub[1] === 'proxy') {
            await extensions.backendHost.proxyRequest(appId, sub.slice(2).join('/'), req, res, urlObj, { grantToken });
            return;
          }
        }
      }

      // 7. 静态路由：/sdk/*, /web/*, /app-runtime/:appId/*
      if (method === 'GET' || method === 'HEAD') {
        if (pathname === '/' || pathname === '/index.html') {
          const target = urlObj.searchParams.get('preview') === '1' ? 'preview-host.html' : 'index.html';
          const served = await serveStaticFile(res, path.join(PROJECT_ROOT, 'web', target), { 'Cache-Control': 'no-store' }, method);
          if (served) return;
        }

        if (pathname === '/preview-host.html') {
          const served = await serveStaticFile(res, path.join(PROJECT_ROOT, 'web', 'preview-host.html'), { 'Cache-Control': 'no-store' }, method);
          if (served) return;
        }

        if (pathname.startsWith('/web/')) {
          const rel = pathname.slice('/web/'.length) || 'index.html';
          const filePath = safeResolveUnder(path.join(PROJECT_ROOT, 'web'), rel);
          const served = await serveStaticFile(res, filePath, { 'Cache-Control': 'no-store' }, method);
          if (served) return;
        }

        if (pathname.startsWith('/sdk/')) {
          const rel = pathname.slice('/sdk/'.length);
          const filePath = safeResolveUnder(path.join(PROJECT_ROOT, 'sdk'), rel);
          const served = await serveStaticFile(res, filePath, { 'Cache-Control': 'no-store' }, method);
          if (served) return;
        }

        if (pathname.startsWith('/app-runtime/')) {
          const segments = parseUrlSegments(pathname);
          // ['app-runtime', appId, ...]
          const appId = segments[1];
          if (!appId) {
            sendError(res, { code: 'INVALID_PARAMS', statusCode: 400, message: '缺少 appId' });
            return;
          }
          const app = await requireApp(appId);
          const appDir = await appManager.getAppDir(appId);
          const rel = segments.slice(2).join('/') || app.manifest?.entry || 'index.html';
          const filePath = safeResolveUnder(appDir, rel);
          const served = await serveStaticFile(
            res,
            filePath,
            {
              'Content-Security-Policy': APP_RUNTIME_CSP,
              'Referrer-Policy': 'no-referrer',
              'Cache-Control': 'no-store',
            },
            method
          );
          if (served) return;
        }
      }

      sendError(res, {
        code: 'NOT_FOUND',
        statusCode: 404,
        message: `未找到路由: ${method} ${pathname}`,
      });
    } catch (err) {
      sendError(res, err);
    }
  };
}
