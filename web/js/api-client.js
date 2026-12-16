/**
 * DSH 小手机前端 HTTP REST + SSE 通信封装（原生 ESM，零依赖）。
 */

const KNOWN_SSE_EVENTS = [
  'connected',
  'permission.changed',
  'volume.changed',
  'config.changed',
  'app.installed',
  'app.uninstalled',
  'app.killed',
  'backend.status',
  'resource.alert',
  'dsh.state',
  'dsh.quickClick',
  'dsh.toast',
  'backup.imported',
  'migration.completed',
];

function createApiError(message, code = 'INTERNAL_ERROR', status = 500, details = null) {
  const err = new Error(message || '请求失败');
  err.code = code;
  err.status = status;
  if (details !== undefined && details !== null) {
    err.details = details;
  }
  return err;
}

function normalizeBaseUrl(baseUrl = '') {
  return String(baseUrl || '').replace(/\/+$/, '');
}

/**
 * 自动推导小手机当前挂载前缀（根路径 '/' 返回 ''，挂载于 '/dsh-phone/' 时返回 '/dsh-phone'）。
 */
export function detectMountPrefix() {
  if (typeof window === 'undefined') return '';
  try {
    const modPath = new URL(import.meta.url).pathname;
    const idx = modPath.indexOf('/web/js/');
    if (idx > 0) return modPath.slice(0, idx).replace(/\/+$/, '');
    if (idx === 0) return '';
  } catch {
    // 忽略非标准 URL 环境
  }
  const pathname = String(window.location?.pathname || '/');
  for (const marker of ['/web/', '/index.html', '/preview-host.html', '/app-runtime/']) {
    const idx = pathname.indexOf(marker);
    if (idx > 0) return pathname.slice(0, idx).replace(/\/+$/, '');
    if (idx === 0) return '';
  }
  return '';
}

function encodeRelPath(relPath = '') {
  return String(relPath || '')
    .replace(/^\/+/, '')
    .split('/')
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

/**
 * 创建 API 客户端，封装 Phase 1-3（及预留 Phase 5）全部 REST 与 SSE 接口。
 * @param {string} [baseUrl='']
 */
export function createApiClient(baseUrl = '') {
  const base = baseUrl ? normalizeBaseUrl(baseUrl) : detectMountPrefix();

  async function requestJson(path, options = {}) {
    const url = `${base}${path}`;
    const headers = { ...(options.headers || {}) };
    if (options.grantToken) {
      headers['x-dsh-perm-grant'] = options.grantToken;
    }
    let body = options.body;

    if (body !== undefined && body !== null && !(body instanceof ArrayBuffer) && !ArrayBuffer.isView(body) && typeof body !== 'string') {
      if (!headers['Content-Type']) {
        headers['Content-Type'] = 'application/json; charset=utf-8';
      }
      body = JSON.stringify(body);
    }

    const res = await fetch(url, {
      ...options,
      headers,
      body,
    });

    const contentType = String(res.headers.get('content-type') || '').toLowerCase();
    let data = null;
    if (contentType.includes('application/json')) {
      data = await res.json();
    } else {
      const text = await res.text();
      data = text ? { raw: text } : null;
    }

    if (!res.ok || (data && data.ok === false)) {
      const errInfo = data?.error || {};
      throw createApiError(
        errInfo.message || `HTTP ${res.status}`,
        errInfo.code || `HTTP_${res.status}`,
        res.status,
        errInfo.details || data
      );
    }

    return data;
  }

  return {
    baseUrl: base,

    // 1. 系统配置与权限字典
    getPermissionsCatalog() {
      return requestJson('/api/catalog/permissions');
    },
    getConfig() {
      return requestJson('/api/config');
    },
    updateConfig(patch) {
      return requestJson('/api/config', { method: 'PATCH', body: patch });
    },
    getDesktopLayout() {
      return requestJson('/api/desktop-layout');
    },
    saveDesktopLayout(layout) {
      return requestJson('/api/desktop-layout', { method: 'PUT', body: layout });
    },

    // 2. 应用安装、查询、窗口、音量、卸载
    listApps() {
      return requestJson('/api/apps');
    },
    listBundledApps() {
      return requestJson('/api/apps/bundled');
    },
    upgradeBundledApp(appId) {
      return requestJson(`/api/apps/bundled/${encodeURIComponent(appId)}/upgrade`, { method: 'POST', body: {} });
    },
    getApp(appId) {
      return requestJson(`/api/apps/${encodeURIComponent(appId)}`);
    },
    inspectAppPackage(input) {
      return requestJson('/api/apps/inspect', { method: 'POST', body: input });
    },
    installApp(input) {
      if (input instanceof ArrayBuffer || ArrayBuffer.isView(input)) {
        return requestJson('/api/apps/install', {
          method: 'POST',
          headers: { 'Content-Type': 'application/zip' },
          body: input,
        });
      }
      return requestJson('/api/apps/install', { method: 'POST', body: input });
    },
    uninstallApp(appId) {
      return requestJson(`/api/apps/${encodeURIComponent(appId)}`, { method: 'DELETE' });
    },
    saveAppWindow(appId, windowState) {
      return requestJson(`/api/apps/${encodeURIComponent(appId)}/window`, {
        method: 'PATCH',
        body: windowState,
      });
    },
    setAppVolume(appId, { volume, muted }) {
      return requestJson(`/api/apps/${encodeURIComponent(appId)}/volume`, {
        method: 'PATCH',
        body: { volume, muted },
      });
    },

    // 3. 权限管理
    getAppPermissions(appId) {
      return requestJson(`/api/apps/${encodeURIComponent(appId)}/permissions`);
    },
    updateAppPermissions(appId, patch) {
      return requestJson(`/api/apps/${encodeURIComponent(appId)}/permissions`, {
        method: 'PATCH',
        body: patch,
      });
    },
    checkOrPromptPermission(appId, payload) {
      return requestJson(`/api/apps/${encodeURIComponent(appId)}/permissions/check-or-prompt`, {
        method: 'POST',
        body: payload,
      });
    },
    cleanupTempQuickButtons(appId = null, { instanceToken = null } = {}) {
      if (appId) {
        const suffix = instanceToken ? `?instanceToken=${encodeURIComponent(instanceToken)}` : '';
        return requestJson(`/api/apps/${encodeURIComponent(appId)}/dsh/quick-buttons${suffix}`, {
          method: 'DELETE',
        });
      }
      return requestJson('/api/dsh/quick-buttons/temporary', { method: 'DELETE' });
    },
    clearAppOneTimeGrants(appId, permissionId = null) {
      const suffix = permissionId ? `?permissionId=${encodeURIComponent(permissionId)}` : '';
      return requestJson(`/api/apps/${encodeURIComponent(appId)}/permissions/grants${suffix}`, {
        method: 'DELETE',
      });
    },

    // 4. 私有存储与缓存
    listStorageKeys(appId) {
      return requestJson(`/api/apps/${encodeURIComponent(appId)}/storage`);
    },
    getStorageValue(appId, key) {
      return requestJson(`/api/apps/${encodeURIComponent(appId)}/storage/${encodeURIComponent(key)}`);
    },
    setStorageValue(appId, key, value) {
      return requestJson(`/api/apps/${encodeURIComponent(appId)}/storage/${encodeURIComponent(key)}`, {
        method: 'PUT',
        body: { value },
      });
    },
    removeStorageValue(appId, key) {
      return requestJson(`/api/apps/${encodeURIComponent(appId)}/storage/${encodeURIComponent(key)}`, {
        method: 'DELETE',
      });
    },
    listAppFiles(appId, relDir = '') {
      const encoded = encodeRelPath(relDir);
      const suffix = encoded ? `/${encoded}?list=1` : '?list=1';
      return requestJson(`/api/apps/${encodeURIComponent(appId)}/files${suffix}`);
    },
    readAppFile(appId, relPath, encoding = 'base64') {
      const encoded = encodeRelPath(relPath);
      const q = encoding ? `?encoding=${encodeURIComponent(encoding)}` : '';
      return requestJson(`/api/apps/${encodeURIComponent(appId)}/files/${encoded}${q}`);
    },
    writeAppFile(appId, relPath, content, encoding = 'utf8') {
      const encoded = encodeRelPath(relPath);
      return requestJson(`/api/apps/${encodeURIComponent(appId)}/files/${encoded}`, {
        method: 'PUT',
        body: { content, encoding },
      });
    },
    deleteAppFile(appId, relPath) {
      const encoded = encodeRelPath(relPath);
      return requestJson(`/api/apps/${encodeURIComponent(appId)}/files/${encoded}`, {
        method: 'DELETE',
      });
    },
    getAppCache(appId) {
      return requestJson(`/api/apps/${encodeURIComponent(appId)}/cache`);
    },
    getAllCacheStats() {
      return requestJson('/api/cache');
    },
    getCacheFileUrl(appId, relPath) {
      const encoded = encodeRelPath(relPath);
      return `${base}/api/apps/${encodeURIComponent(appId)}/cache/files/${encoded}`;
    },
    clearAppCache(appId) {
      return requestJson(`/api/apps/${encodeURIComponent(appId)}/cache`, { method: 'DELETE' });
    },

    // 5. 单文件与剪贴板中转
    pickBridgeFile(appId, payload, options = {}) {
      return requestJson(`/api/apps/${encodeURIComponent(appId)}/bridge/file-pick`, {
        method: 'POST',
        body: payload,
        grantToken: options?.grantToken,
      });
    },
    getBridgePickedFileUrl(appId, handle) {
      return `${base}/api/apps/${encodeURIComponent(appId)}/bridge/file-pick/${encodeURIComponent(handle)}`;
    },
    createBridgeSaveToken(appId, payload, options = {}) {
      return requestJson(`/api/apps/${encodeURIComponent(appId)}/bridge/file-save`, {
        method: 'POST',
        body: payload,
        grantToken: options?.grantToken,
      });
    },
    getBridgeSaveDownloadUrl(appId, token) {
      return `${base}/api/apps/${encodeURIComponent(appId)}/bridge/file-save/${encodeURIComponent(token)}`;
    },
    bridgeClipboard(appId, payload) {
      return requestJson(`/api/apps/${encodeURIComponent(appId)}/bridge/clipboard`, {
        method: 'POST',
        body: payload,
      });
    },

    // 6. 外部联网、媒体代理与受控工具
    netRequest(appId, payload) {
      return requestJson(`/api/apps/${encodeURIComponent(appId)}/net/request`, {
        method: 'POST',
        body: payload,
      });
    },
    getMediaProxyUrl(appId, targetUrl) {
      return `${base}/api/apps/${encodeURIComponent(appId)}/net/media-proxy?url=${encodeURIComponent(targetUrl)}`;
    },
    runMediaTool(appId, payload) {
      return requestJson(`/api/apps/${encodeURIComponent(appId)}/tools/run`, {
        method: 'POST',
        body: payload,
      });
    },
    getToolsStatus() {
      return requestJson('/api/tools/status');
    },

    // 7. DSH 统一桥接
    callDshAction(appId, action, payload = {}, grantToken = null) {
      return requestJson(`/api/apps/${encodeURIComponent(appId)}/dsh/${encodeURIComponent(action)}`, {
        method: 'POST',
        body: payload,
        grantToken,
      });
    },

    // 8. 本地后端托管与资源监控
    getBackendStatus(appId) {
      return requestJson(`/api/apps/${encodeURIComponent(appId)}/backend/status`);
    },
    startBackend(appId) {
      return requestJson(`/api/apps/${encodeURIComponent(appId)}/backend/start`, { method: 'POST', body: {} });
    },
    stopBackend(appId) {
      return requestJson(`/api/apps/${encodeURIComponent(appId)}/backend/stop`, { method: 'POST', body: {} });
    },
    killBackend(appId) {
      return requestJson(`/api/apps/${encodeURIComponent(appId)}/backend/kill`, { method: 'POST', body: {} });
    },
    reportHeartbeat(appId, ts = Date.now()) {
      return requestJson(`/api/apps/${encodeURIComponent(appId)}/heartbeat`, {
        method: 'POST',
        body: { ts },
      });
    },
    untrackHeartbeat(appId) {
      return requestJson(`/api/apps/${encodeURIComponent(appId)}/heartbeat/untrack`, {
        method: 'POST',
        body: {},
      });
    },
    killApp(appId) {
      return requestJson(`/api/apps/${encodeURIComponent(appId)}/kill`, { method: 'POST', body: {} });
    },
    async proxyBackend(appId, subPath = '', init = {}) {
      const cleanSub = String(subPath || '').replace(/^\/+/, '');
      const url = `${base}/api/apps/${encodeURIComponent(appId)}/backend/proxy/${cleanSub}`;
      const res = await fetch(url, init);
      const contentType = String(res.headers.get('content-type') || '').toLowerCase();
      const body = contentType.includes('application/json') ? await res.json() : await res.text();
      return {
        status: res.status,
        ok: res.ok,
        headers: Object.fromEntries(res.headers.entries()),
        body,
      };
    },
    getMonitorResources() {
      return requestJson('/api/monitor/resources');
    },

    // 9. 搬家与老数据迁移
    exportBackup(payload = {}) {
      return requestJson('/api/backup/export', { method: 'POST', body: payload });
    },
    async exportBackupDownload(payload = {}) {
      const res = await fetch(`${base}/api/backup/export?download=1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw createApiError(
          errData?.error?.message || `HTTP ${res.status}`,
          errData?.error?.code || `HTTP_${res.status}`,
          res.status
        );
      }
      return res.blob();
    },
    importBackup(input = {}, { strategy } = {}) {
      if (input instanceof ArrayBuffer || ArrayBuffer.isView(input)) {
        const qs = strategy ? `?strategy=${encodeURIComponent(strategy)}` : '';
        return requestJson(`/api/backup/import${qs}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/zip' },
          body: input,
        });
      }
      const body = strategy && !input?.strategy ? { ...input, strategy } : input;
      return requestJson('/api/backup/import', { method: 'POST', body });
    },
    scanMigrate(input = {}) {
      const body = typeof input === 'string' ? { oldDirPath: input } : input;
      return requestJson('/api/migrate/scan', { method: 'POST', body });
    },
    runMigrate(payload = {}) {
      return requestJson('/api/migrate/run', { method: 'POST', body: payload });
    },

    // 10. 预览模拟宿主台
    getPreviewDshState() {
      return requestJson('/api/preview/dsh-state');
    },
    setPreviewDshState(patch) {
      return requestJson('/api/preview/dsh-state', { method: 'POST', body: patch });
    },
    triggerPreviewQuickButton(payload) {
      return requestJson('/api/preview/dsh-state', {
        method: 'POST',
        body: { action: 'triggerQuickButton', ...payload },
      });
    },

    // 11. SSE 实时事件流
    subscribeEvents(onEvent, onStatusChange) {
      const source = new EventSource(`${base}/api/events`);

      const handleEvent = (eventName, rawEvent) => {
        let payload = null;
        if (rawEvent?.data) {
          try {
            payload = JSON.parse(rawEvent.data);
          } catch {
            payload = rawEvent.data;
          }
        }
        onEvent?.(eventName, payload, rawEvent);
      };

      for (const evtName of KNOWN_SSE_EVENTS) {
        source.addEventListener(evtName, (e) => handleEvent(evtName, e));
      }

      source.onmessage = (e) => handleEvent('message', e);
      source.onopen = () => onStatusChange?.({ connected: true });
      source.onerror = () => onStatusChange?.({ connected: false });

      return {
        source,
        close() {
          source.close();
        },
      };
    },
  };
}
