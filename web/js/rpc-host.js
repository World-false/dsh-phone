/**
 * DSH 小手机 — 前端 RPC 网关（监听并校验应用 iframe postMessage，权限判定、弹窗询问与 REST 转发）
 * 原生 ES Module，零第三方依赖。
 */

import { openRuntimePromptModal } from './permission-ui.js';

const CHANNEL = 'dsh-phone-rpc';
const VALID_WINDOW_MODES = new Set(['mini', 'large', 'tablet']);
const VALID_DECISIONS = new Set(['allow_once', 'allow_always', 'deny', 'deny_silent']);
const SHAREABLE_ONCE_PERMS = new Set(['lifecycle.background']);
const EVENT_PERMISSION_MAP = Object.freeze({
  dshAssistantStateChanged: 'dsh.readStatus',
  themeChanged: 'device.appearance',
  dshQuickActionClicked: 'dsh.quickButton',
  alarmFired: 'lifecycle.alarm',
});

function createRpcError(code, message, permissionId = undefined) {
  const err = new Error(message || 'RPC 调用失败');
  err.code = code || 'INTERNAL_ERROR';
  if (permissionId) err.permissionId = permissionId;
  return err;
}

function buildCatalogPermMap(catalog) {
  const map = new Map();
  const catObj = catalog?.categories ? catalog : catalog?.catalog || { categories: [] };
  for (const cat of catObj.categories || []) {
    for (const perm of cat.permissions || []) {
      map.set(perm.id, {
        ...perm,
        category: perm.category || cat.id,
        categoryName: cat.name,
        risk: perm.risk || cat.risk,
      });
    }
  }
  return map;
}

function getDeclaredPermissionMap(manifest) {
  const map = new Map();
  const perms = manifest?.permissions;
  if (!perms || typeof perms !== 'object') return map;
  for (const item of Array.isArray(perms.required) ? perms.required : []) {
    if (item?.id) map.set(item.id, { required: true, reason: item.reason || '' });
  }
  for (const item of Array.isArray(perms.optional) ? perms.optional : []) {
    if (item?.id && !map.has(item.id)) {
      map.set(item.id, { required: false, reason: item.reason || '' });
    }
  }
  return map;
}

function encodeRelPath(relPath) {
  if (typeof relPath !== 'string' || !relPath.trim()) {
    throw createRpcError('INVALID_PARAMS', '文件路径不能为空');
  }
  return relPath
    .replaceAll('\\', '/')
    .replace(/^\/+/, '')
    .split('/')
    .filter((s) => s.length > 0)
    .map((s) => encodeURIComponent(s))
    .join('/');
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function isLocalOrPrivateUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') {
      return true;
    }
    if (/^10\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host)) {
      return true;
    }
    const m = host.match(/^172\.(\d+)\./);
    if (m) {
      const second = Number(m[1]);
      if (second >= 16 && second <= 31) return true;
    }
    return false;
  } catch {
    return false;
  }
}

function isDomainInWhitelist(rawUrl, whitelistDomains) {
  if (!Array.isArray(whitelistDomains) || whitelistDomains.length === 0) return false;
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return whitelistDomains.some((d) => String(d).trim().toLowerCase() === host);
  } catch {
    return false;
  }
}

function pickSingleFileViaBrowser(accept) {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    if (typeof accept === 'string' && accept.trim()) {
      input.accept = accept.trim();
    }
    input.style.display = 'none';

    let finished = false;
    const cleanup = () => {
      window.removeEventListener('focus', onWindowFocus);
      input.remove();
    };

    const onWindowFocus = () => {
      setTimeout(() => {
        if (!finished) {
          finished = true;
          cleanup();
          resolve(null);
        }
      }, 350);
    };

    input.addEventListener('change', async () => {
      if (finished) return;
      finished = true;
      const file = input.files?.[0];
      cleanup();
      if (!file) {
        resolve(null);
        return;
      }
      const buf = await file.arrayBuffer();
      resolve({
        name: file.name,
        mime: file.type || 'application/octet-stream',
        size: file.size,
        contentBase64: arrayBufferToBase64(buf),
      });
    });

    window.addEventListener('focus', onWindowFocus, { once: true });
    document.body.appendChild(input);
    input.click();
  });
}

function playFallbackTone(volume = 0.5) {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.value = 660;
    gain.gain.value = Math.min(1, Math.max(0, Number(volume) || 0)) * 0.25;
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.14);
    setTimeout(() => ctx.close?.(), 300);
  } catch {
    // 忽略浏览器自动播放策略限制
  }
}

function createRpcApiBridge(api) {
  const base = String(api?.baseUrl || '').replace(/\/+$/, '');

  async function requestJson(url, options = {}) {
    if (typeof api?.request === 'function') {
      return api.request(url, options);
    }
    const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
    if (options.grantToken) {
      headers['x-dsh-perm-grant'] = options.grantToken;
    }
    const resp = await fetch(`${base}${url}`, {
      ...options,
      headers,
      body: options.body !== undefined && typeof options.body !== 'string'
        ? JSON.stringify(options.body)
        : options.body,
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || data?.ok === false) {
      const errInfo = data?.error || {};
      throw createRpcError(
        errInfo.code || 'INTERNAL_ERROR',
        errInfo.message || `请求失败 (${resp.status})`,
        errInfo.permissionId
      );
    }
    return data;
  }

  async function requestRaw(url, options = {}) {
    if (typeof api?.requestRaw === 'function') {
      return api.requestRaw(url, options);
    }
    const headers = { ...(options.headers || {}) };
    if (options.grantToken) {
      headers['x-dsh-perm-grant'] = options.grantToken;
    }
    return fetch(`${base}${url}`, { ...options, headers });
  }

  return {
    requestJson,
    requestRaw,
    async checkOrPromptPermission(appId, body) {
      if (typeof api?.checkOrPromptPermission === 'function') {
        return api.checkOrPromptPermission(appId, body);
      }
      return requestJson(`/api/apps/${encodeURIComponent(appId)}/permissions/check-or-prompt`, {
        method: 'POST',
        body,
      });
    },
    async getConfig() {
      if (typeof api?.getConfig === 'function') {
        const res = await api.getConfig();
        return res?.config || res;
      }
      const res = await requestJson('/api/config');
      return res.config;
    },
    async getCatalog() {
      if (typeof api?.getPermissionsCatalog === 'function') {
        const res = await api.getPermissionsCatalog();
        return res?.catalog || res;
      }
      const res = await requestJson('/api/catalog/permissions');
      return res.catalog || res;
    },
    async dshAction(appId, action, body, grantToken = null) {
      if (typeof api?.callDshAction === 'function') {
        const res = await api.callDshAction(appId, action, body, grantToken);
        return res?.result !== undefined ? res.result : res;
      }
      const res = await requestJson(
        `/api/apps/${encodeURIComponent(appId)}/dsh/${encodeURIComponent(action)}`,
        { method: 'POST', body: body || {}, grantToken }
      );
      return res.result;
    },
  };
}

/**
 * 创建前端 RPC 网关
 */
export function createRpcHost({
  api,
  getAppById,
  catalog,
  promptRuntimePermission,
  handlers = {},
} = {}) {
  const client = createRpcApiBridge(api);
  const permMetaMap = buildCatalogPermMap(catalog);
  const sessions = new Map();
  const pendingPrompts = new Map();
  const pickedCache = new Map();
  const appAlarms = new Map();
  const pendingAppDataQueue = new Map();
  const pendingQuickActionQueue = new Map();
  const pendingFlushRequests = new Map();
  const tempGrants = new Map(); // appId -> Map<permissionId, { instanceToken, scope, grantedAt, meta }>
  const consumedAlarmGrantTokens = new Set();

  function updateCatalog(nextCatalog) {
    for (const [k, v] of buildCatalogPermMap(nextCatalog)) {
      permMetaMap.set(k, v);
    }
  }

  function postToWindow(targetWin, message) {
    if (!targetWin || typeof targetWin.postMessage !== 'function') return false;
    targetWin.postMessage(message, '*');
    return true;
  }

  function assertSameSessionInstance(appId, requestInstanceToken) {
    if (!requestInstanceToken) return;
    const session = sessions.get(appId);
    if (!session || session.instanceToken !== requestInstanceToken) {
      throw createRpcError('PERMISSION_DENIED', '应用实例已关闭或重新加载，本次授权已失效');
    }
  }

  function grantTemporaryPermission(appId, permissionId, { instanceToken, scope = 'session', meta = null } = {}) {
    if (!appId || !permissionId || !instanceToken) return false;
    const session = sessions.get(appId);
    if (!session || session.instanceToken !== instanceToken) return false;
    let map = tempGrants.get(appId);
    if (!map) {
      map = new Map();
      tempGrants.set(appId, map);
    }
    map.set(permissionId, {
      instanceToken,
      scope,
      grantedAt: Date.now(),
      meta: meta ? { ...meta } : null,
    });
    return true;
  }

  function hasTemporaryPermission(appId, permissionId, { instanceToken = null } = {}) {
    const app = getAppById?.(appId);
    if (!app) return false;
    const declared = getDeclaredPermissionMap(app.manifest);
    if (!declared.has(permissionId)) return false;
    const session = sessions.get(appId);
    if (!session) return false;
    const expectedToken = instanceToken || session.instanceToken;
    if (!expectedToken || session.instanceToken !== expectedToken) return false;
    const entry = tempGrants.get(appId)?.get(permissionId);
    if (!entry) return false;
    return entry.instanceToken === expectedToken;
  }

  function revokeTemporaryPermission(appId, permissionId = null, { instanceToken = null } = {}) {
    const map = tempGrants.get(appId);
    if (!map) return false;
    let removed = false;
    if (permissionId) {
      const entry = map.get(permissionId);
      if (entry && (!instanceToken || entry.instanceToken === instanceToken)) {
        map.delete(permissionId);
        removed = true;
      }
      if (map.size === 0) tempGrants.delete(appId);
      return removed;
    }
    for (const [permId, entry] of Array.from(map.entries())) {
      if (!instanceToken || entry.instanceToken === instanceToken) {
        map.delete(permId);
        removed = true;
      }
    }
    if (map.size === 0) tempGrants.delete(appId);
    return removed;
  }

  function isPermissionEffective(appId, permissionId) {
    const app = getAppById?.(appId);
    if (!app) return false;
    const declared = getDeclaredPermissionMap(app.manifest);
    if (!declared.has(permissionId)) return false;
    if (app.permissions?.permissions?.[permissionId] === 'allow') {
      return true;
    }
    return hasTemporaryPermission(appId, permissionId);
  }

  function isEventPermitted(appId, eventName) {
    const requiredPerm = EVENT_PERMISSION_MAP[eventName];
    if (!requiredPerm) return true;
    if (eventName === 'dshQuickActionClicked') {
      return isPermissionEffective(appId, requiredPerm);
    }
    const app = getAppById?.(appId);
    if (!app) return false;
    const declared = getDeclaredPermissionMap(app.manifest);
    if (!declared.has(requiredPerm)) return false;
    return app.permissions?.permissions?.[requiredPerm] === 'allow';
  }

  function pushEvent(appId, eventName, data, opts = {}) {
    if (!opts?.bypassPermCheck && !isEventPermitted(appId, eventName)) return false;
    const session = sessions.get(appId);
    const targetWin = session?.iframeEl?.contentWindow;
    if (!targetWin) return false;
    return postToWindow(targetWin, {
      channel: CHANNEL,
      type: 'event',
      event: eventName,
      appId,
      payload: data,
    });
  }

  function broadcastEvent(eventName, data) {
    let count = 0;
    for (const appId of sessions.keys()) {
      if (pushEvent(appId, eventName, data)) count += 1;
    }
    return count;
  }

  function flushPendingAppData(appId) {
    const queue = pendingAppDataQueue.get(appId);
    if (!queue || queue.length === 0) return;
    if (!sessions.get(appId)?.iframeEl?.contentWindow) return;
    pendingAppDataQueue.delete(appId);
    for (const item of queue) {
      pushEvent(appId, 'appDataReceived', item);
    }
  }

  function flushPendingQuickActions(appId) {
    const queue = pendingQuickActionQueue.get(appId);
    if (!queue || queue.length === 0) return;
    if (!sessions.get(appId)?.iframeEl?.contentWindow) return;
    pendingQuickActionQueue.delete(appId);
    for (const item of queue) {
      pushEvent(appId, 'dshQuickActionClicked', item);
    }
  }

  function enqueueQuickAction(appId, payload) {
    if (!isEventPermitted(appId, 'dshQuickActionClicked')) return false;
    const session = sessions.get(appId);
    if (session?.ready && session?.iframeEl?.contentWindow) {
      pushEvent(appId, 'dshQuickActionClicked', payload);
      return true;
    }
    let q = pendingQuickActionQueue.get(appId);
    if (!q) {
      q = [];
      pendingQuickActionQueue.set(appId, q);
    }
    q.push(payload);
    return false;
  }

  function requestFlush(appId, { reason = 'close', timeoutMs = 1200 } = {}) {
    const session = sessions.get(appId);
    const targetWin = session?.iframeEl?.contentWindow;
    if (!targetWin) {
      return Promise.resolve({ ok: true, flushed: true, status: 'no_window' });
    }
    if (!session.sdkSeen) {
      return Promise.resolve({ ok: true, flushed: true, status: 'no_sdk' });
    }
    const requestId = `flush_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingFlushRequests.delete(requestId);
        resolve({
          ok: false,
          flushed: false,
          status: 'timeout',
          error: '应用保存响应超时，可能仍有未落盘内容',
        });
      }, timeoutMs);
      pendingFlushRequests.set(requestId, {
        resolve: (res) => {
          clearTimeout(timer);
          resolve(res);
        },
      });
      const sent = pushEvent(appId, 'flushRequest', { requestId, reason });
      if (!sent) {
        clearTimeout(timer);
        pendingFlushRequests.delete(requestId);
        resolve({
          ok: false,
          flushed: false,
          status: 'send_failed',
          error: '无法向应用发送保存通知',
        });
      }
    });
  }

  function clearAppAlarms(appId, instanceToken = null) {
    const timers = appAlarms.get(appId);
    if (timers) {
      for (const [alarmId, entry] of Array.from(timers.entries())) {
        if (!instanceToken || entry.instanceToken === instanceToken) {
          entry.revoked = true;
          clearTimeout(entry.timer);
          timers.delete(alarmId);
        }
      }
      if (timers.size === 0) {
        appAlarms.delete(appId);
      }
    }
    handlers?.onClearAppAlarms?.(appId, instanceToken);
  }

  function clearAppPickedCache(appId) {
    for (const [handle, item] of pickedCache.entries()) {
      if (item.appId === appId) {
        pickedCache.delete(handle);
      }
    }
  }

  function attachApp(appId, iframeEl, instanceToken) {
    if (!appId || !instanceToken) {
      throw createRpcError('INVALID_PARAMS', 'attachApp 需要有效的 appId 与 instanceToken');
    }
    const prevSession = sessions.get(appId);
    if (prevSession && prevSession.instanceToken !== instanceToken) {
      const hadTempQuick = hasTemporaryPermission(appId, 'dsh.quickButton', {
        instanceToken: prevSession.instanceToken,
      });
      clearAppAlarms(appId, prevSession.instanceToken);
      revokeTemporaryPermission(appId, null, { instanceToken: prevSession.instanceToken });
      pendingQuickActionQueue.delete(appId);
      if (hadTempQuick) {
        void Promise.resolve(
          handlers?.onTempQuickButtonExpired?.(appId, { instanceToken: prevSession.instanceToken })
        ).catch(() => {});
      }
    }
    const session = {
      appId,
      iframeEl,
      instanceToken,
      attachedAt: Date.now(),
      lastPongAt: Date.now(),
      ready: false,
      sdkSeen: false,
    };
    sessions.set(appId, session);
    if (iframeEl && typeof iframeEl.addEventListener === 'function') {
      iframeEl.addEventListener(
        'load',
        () => {
          flushPendingAppData(appId);
          // Fallback delivery if app does not explicitly emit appReady.
          setTimeout(() => {
            if (sessions.get(appId) === session && !session.ready) {
              session.ready = true;
              flushPendingQuickActions(appId);
            }
          }, 1200);
        },
        { once: true }
      );
    }
  }

  function detachApp(appId, instanceToken = null) {
    const session = sessions.get(appId);
    if (instanceToken && session && session.instanceToken !== instanceToken) {
      return;
    }
    const detachedToken = instanceToken || session?.instanceToken || null;
    const tempEntry = tempGrants.get(appId)?.get('dsh.quickButton');
    const hadTempQuick = Boolean(
      tempEntry && (!detachedToken || tempEntry.instanceToken === detachedToken)
    );
    clearAppAlarms(appId, detachedToken);
    revokeTemporaryPermission(appId, null, { instanceToken: detachedToken });
    clearAppPickedCache(appId);
    pendingQuickActionQueue.delete(appId);
    if (!session || !detachedToken || session.instanceToken === detachedToken) {
      sessions.delete(appId);
    }
    if (hadTempQuick) {
      void Promise.resolve(
        handlers?.onTempQuickButtonExpired?.(appId, { instanceToken: detachedToken })
      ).catch(() => {});
    }
    void Promise.resolve(handlers?.onAppSessionClosed?.(appId, { instanceToken: detachedToken })).catch(() => {});
  }

  async function resolveApp(appId) {
    if (typeof getAppById === 'function') {
      const app = await getAppById(appId);
      if (app) return app;
    }
    const res = await client.requestJson(`/api/apps/${encodeURIComponent(appId)}`);
    return res.app || res;
  }

  async function ensurePermission(appId, app, permissionId, { instanceToken = null, requestPhase = null } = {}) {
    const declaredMap = getDeclaredPermissionMap(app?.manifest);
    if (!declaredMap.has(permissionId)) {
      throw createRpcError(
        'NOT_DECLARED',
        `应用清单未声明权限：${permissionId}`,
        permissionId
      );
    }

    const checkRes = await client.checkOrPromptPermission(appId, { permissionId });
    if (checkRes?.allowed) {
      assertSameSessionInstance(appId, instanceToken);
      return checkRes;
    }

    if (!checkRes?.shouldPrompt) {
      throw createRpcError(
        checkRes?.code || 'USER_REJECTED_SILENT',
        checkRes?.message || `权限未授权：${permissionId}`,
        permissionId
      );
    }

    const promptKey = `${appId}:${instanceToken || 'no_token'}:${permissionId}`;
    let promptPromise = pendingPrompts.get(promptKey);
    const isPromptLeader = !promptPromise;

    requestPhase?.('awaiting_permission');
    if (!promptPromise) {
      promptPromise = (async () => {
        if (permMetaMap.size === 0) {
          try {
            const loaded = await client.getCatalog();
            for (const [k, v] of buildCatalogPermMap(loaded)) {
              permMetaMap.set(k, v);
            }
          } catch {
            // 若加载字典失败则退回服务端 checkRes.permission
          }
        }
        const baseMeta = permMetaMap.get(permissionId) || checkRes.permission || { id: permissionId };
        const declaredInfo = declaredMap.get(permissionId);
        const permissionMeta = {
          ...baseMeta,
          ...(checkRes.permission || {}),
          id: permissionId,
          reason: declaredInfo?.reason || baseMeta.reason || '',
        };

        assertSameSessionInstance(appId, instanceToken);
        let rawDecision;
        if (typeof promptRuntimePermission === 'function') {
          rawDecision = await promptRuntimePermission({
            app,
            permissionMeta,
            permissionId,
            instanceToken,
          });
        } else {
          rawDecision = await openRuntimePromptModal({ app, permissionMeta });
        }

        const decision =
          typeof rawDecision === 'string'
            ? rawDecision
            : typeof rawDecision?.decision === 'string'
              ? rawDecision.decision
              : 'deny';

        assertSameSessionInstance(appId, instanceToken);
        if (decision === 'prompt_timeout') {
          throw createRpcError('AUTHORIZATION_TIMEOUT', '等待授权超时，本次没有执行。请重新点击功能后再试。', permissionId);
        }
        if (decision === 'external_update') {
          const recheck = await client.checkOrPromptPermission(appId, { permissionId });
          if (recheck?.allowed) {
            return recheck;
          }
          throw createRpcError(
            recheck?.code || 'PERMISSION_DENIED',
            recheck?.message || `权限已变更：${permissionId}`,
            permissionId
          );
        }

        if (decision === 'cancel' || decision === 'dismissed') {
          throw createRpcError(
            'PERMISSION_DENIED',
            `已取消“${permissionMeta.name || permissionId}”权限请求`,
            permissionId
          );
        }

        const normalizedDecision = VALID_DECISIONS.has(decision) ? decision : 'deny';
        const recordRes = await client.checkOrPromptPermission(appId, {
          permissionId,
          decision: normalizedDecision,
        });

        if (normalizedDecision !== 'allow_once') {
          await handlers?.onPermissionDecision?.(appId, permissionId, recordRes);
          revokeTemporaryPermission(appId, permissionId);
          if (typeof handlers?.onPermissionDecision !== 'function') {
            pushEvent(appId, 'permissionChanged', {
              permissionId,
              state: recordRes?.state || (normalizedDecision === 'allow_always' ? 'allow' : 'deny'),
            });
          }
        }

        if (!recordRes?.allowed) {
          throw createRpcError(
            normalizedDecision === 'deny_silent' ? 'USER_REJECTED_SILENT' : 'PERMISSION_DENIED',
            recordRes?.message || `用户拒绝了“${permissionMeta.name || permissionId}”权限`,
            permissionId
          );
        }
        return recordRes;
      })().finally(() => {
        pendingPrompts.delete(promptKey);
      });

      pendingPrompts.set(promptKey, promptPromise);
    }

    let res;
    try {
      res = await promptPromise;
    } finally {
      requestPhase?.('executing');
    }
    if (instanceToken) {
      assertSameSessionInstance(appId, instanceToken);
    }
    const isOnceGrant = res?.decision === 'allow_once' || Boolean(res?.grantToken);
    if (isOnceGrant && !isPromptLeader && !SHAREABLE_ONCE_PERMS.has(permissionId)) {
      throw createRpcError(
        'PERMISSION_DENIED',
        `“${permissionId}”单次授权仅放行当前一次独立操作，并发请求未被自动放行`,
        permissionId
      );
    }
    return res;
  }

  async function ensureNetRequestPermission(appId, app, targetUrl, { instanceToken = null, requestPhase = null } = {}) {
    if (typeof targetUrl !== 'string' || !/^https?:\/\//i.test(targetUrl)) {
      throw createRpcError('INVALID_PARAMS', 'net.request 必须提供合法的 http/https 网址');
    }
    const declaredMap = getDeclaredPermissionMap(app?.manifest);
    const hasUnrestricted = declaredMap.has('net.unrestricted');
    const hasWhitelist = declaredMap.has('net.whitelist');
    const hasLocalLan = declaredMap.has('net.localLan');

    if (isLocalOrPrivateUrl(targetUrl)) {
      if (hasLocalLan) {
        return ensurePermission(appId, app, 'net.localLan', { instanceToken, requestPhase });
      }
      if (hasUnrestricted) {
        await ensurePermission(appId, app, 'net.unrestricted', { instanceToken, requestPhase });
        throw createRpcError(
          'PERMISSION_DENIED',
          '访问本机或局域网服务需要额外声明并授权 net.localLan 权限',
          'net.localLan'
        );
      }
      throw createRpcError(
        hasWhitelist ? 'PERMISSION_DENIED' : 'NOT_DECLARED',
        '访问本机或局域网服务需要声明并授权 net.localLan 权限',
        'net.localLan'
      );
    }

    if (hasUnrestricted && !hasWhitelist) {
      return ensurePermission(appId, app, 'net.unrestricted', { instanceToken, requestPhase });
    }
    if (hasWhitelist && !hasUnrestricted) {
      return ensurePermission(appId, app, 'net.whitelist', { instanceToken, requestPhase });
    }
    if (hasWhitelist && hasUnrestricted) {
      const checkUnrestricted = await client.checkOrPromptPermission(appId, { permissionId: 'net.unrestricted' });
      if (checkUnrestricted?.allowed) return checkUnrestricted;
      if (isDomainInWhitelist(targetUrl, app?.manifest?.whitelistDomains)) {
        const checkWl = await client.checkOrPromptPermission(appId, { permissionId: 'net.whitelist' });
        if (checkWl?.allowed) return checkWl;
        return ensurePermission(appId, app, 'net.whitelist', { instanceToken, requestPhase });
      }
      return ensurePermission(appId, app, 'net.unrestricted', { instanceToken, requestPhase });
    }

    throw createRpcError('NOT_DECLARED', '应用清单未声明 net.whitelist 或 net.unrestricted 权限', 'net.whitelist');
  }

  async function dispatchRpcMethod(appId, app, method, params = {}, requestInstanceToken = null, requestPhase = null) {
    const encodedAppId = encodeURIComponent(appId);
    const activeToken = requestInstanceToken || sessions.get(appId)?.instanceToken || null;
    const ensureAppPerm = (permId) => ensurePermission(appId, app, permId, { instanceToken: activeToken, requestPhase });

    switch (method) {
      // 1. UI & 窗口控制
      case 'ui.setTitle': {
        await ensureAppPerm('ui.window');
        const title = String(params.title ?? '');
        if (typeof handlers.setTitle === 'function') {
          return (await handlers.setTitle(appId, { title })) ?? { ok: true, title };
        }
        return { ok: true, title };
      }
      case 'ui.requestWindowMode': {
        await ensureAppPerm('ui.window');
        if (!VALID_WINDOW_MODES.has(params.mode)) {
          throw createRpcError('INVALID_PARAMS', `不支持的窗口形态：${params.mode}`);
        }
        if (typeof handlers.requestWindowMode === 'function') {
          return (await handlers.requestWindowMode(appId, { mode: params.mode })) ?? { mode: params.mode };
        }
        return { mode: params.mode };
      }
      case 'ui.setFullscreen': {
        const enabled = Boolean(params.enabled);
        if (enabled) {
          await ensureAppPerm('ui.fullscreen');
        } else {
          const declaredMap = getDeclaredPermissionMap(app?.manifest);
          if (!declaredMap.has('ui.fullscreen')) {
            throw createRpcError('NOT_DECLARED', '应用清单未声明权限：ui.fullscreen', 'ui.fullscreen');
          }
        }
        if (typeof handlers.setFullscreen === 'function') {
          return (await handlers.setFullscreen(appId, { enabled })) ?? { fullscreen: enabled };
        }
        return { fullscreen: enabled };
      }
      case 'ui.openPipVideo': {
        if (typeof params.src !== 'string' || !params.src.trim()) {
          throw createRpcError('INVALID_PARAMS', '悬浮小窗需要提供有效的视频地址 src');
        }
        const perm = await ensureAppPerm('ui.pip');
        assertSameSessionInstance(appId, activeToken);
        const allowOnce = perm?.decision === 'allow_once' || Boolean(perm?.grantToken);
        if (allowOnce) {
          grantTemporaryPermission(appId, 'ui.pip', {
            instanceToken: activeToken,
            scope: 'pip',
          });
        } else {
          revokeTemporaryPermission(appId, 'ui.pip');
        }
        if (typeof handlers.openPipVideo === 'function') {
          const res = (await handlers.openPipVideo(appId, { ...params, allowOnce, instanceToken: activeToken })) ?? {
            opened: true,
          };
          return { ...res, temporary: allowOnce };
        }
        return { opened: true, temporary: allowOnce };
      }
      case 'ui.updatePipVideo': {
        const declaredMap = getDeclaredPermissionMap(app?.manifest);
        if (!declaredMap.has('ui.pip')) {
          throw createRpcError('NOT_DECLARED', '应用清单未声明权限：ui.pip', 'ui.pip');
        }
        if (!hasTemporaryPermission(appId, 'ui.pip', { instanceToken: activeToken })) {
          await ensureAppPerm('ui.pip');
        }
        if (typeof handlers.updatePipVideo === 'function') {
          return (await handlers.updatePipVideo(appId, params)) ?? { updated: true };
        }
        return { updated: true };
      }
      case 'ui.closePipVideo': {
        const declaredMap = getDeclaredPermissionMap(app?.manifest);
        if (!declaredMap.has('ui.pip')) {
          throw createRpcError('NOT_DECLARED', '应用清单未声明权限：ui.pip', 'ui.pip');
        }
        revokeTemporaryPermission(appId, 'ui.pip', { instanceToken: activeToken });
        if (typeof handlers.closePipVideo === 'function') {
          return (await handlers.closePipVideo(appId, params)) ?? { closed: true };
        }
        return { closed: true };
      }

      // 2. 应用私有存储
      case 'storage.get': {
        const perm = await ensureAppPerm('storage.private');
        if (typeof params.key !== 'string' || !params.key) {
          throw createRpcError('INVALID_PARAMS', 'storage.get 需要非空 key');
        }
        const res = await client.requestJson(
          `/api/apps/${encodedAppId}/storage/${encodeURIComponent(params.key)}`,
          { grantToken: perm?.grantToken }
        );
        const value = res.exists ? res.value : null;
        return params.withMigrationRevision ? { value, migrationRevision: res.migrationRevision || '' } : value;
      }
      case 'storage.set': {
        const perm = await ensureAppPerm('storage.private');
        if (typeof params.key !== 'string' || !params.key) {
          throw createRpcError('INVALID_PARAMS', 'storage.set 需要非空 key');
        }
        await client.requestJson(
          `/api/apps/${encodedAppId}/storage/${encodeURIComponent(params.key)}`,
          {
            method: 'PUT', body: { value: params.value }, grantToken: perm?.grantToken,
            headers: params.migrationRevision ? { 'x-dsh-storage-revision': params.migrationRevision } : undefined,
          }
        );
        return { saved: true };
      }
      case 'storage.remove': {
        const perm = await ensureAppPerm('storage.private');
        if (typeof params.key !== 'string' || !params.key) {
          throw createRpcError('INVALID_PARAMS', 'storage.remove 需要非空 key');
        }
        await client.requestJson(
          `/api/apps/${encodedAppId}/storage/${encodeURIComponent(params.key)}`,
          {
            method: 'DELETE', grantToken: perm?.grantToken,
            headers: params.migrationRevision ? { 'x-dsh-storage-revision': params.migrationRevision } : undefined,
          }
        );
        return { deleted: true };
      }
      case 'storage.listKeys': {
        const perm = await ensureAppPerm('storage.private');
        const res = await client.requestJson(`/api/apps/${encodedAppId}/storage`, {
          grantToken: perm?.grantToken,
        });
        return res.keys || [];
      }
      case 'storage.listFiles': {
        const perm = await ensureAppPerm('storage.private');
        const relDir = typeof params.relDir === 'string' && params.relDir.trim()
          ? `/${encodeRelPath(params.relDir)}`
          : '';
        const res = await client.requestJson(`/api/apps/${encodedAppId}/files${relDir}?list=1`, {
          grantToken: perm?.grantToken,
        });
        return res.files || [];
      }
      case 'storage.writeFile': {
        const perm = await ensureAppPerm('storage.private');
        const encodedPath = encodeRelPath(params.relPath);
        const encoding = params.encoding === 'base64' ? 'base64' : 'utf8';
        return client.requestJson(`/api/apps/${encodedAppId}/files/${encodedPath}`, {
          method: 'POST',
          body: { content: params.content, encoding },
          grantToken: perm?.grantToken,
        });
      }
      case 'storage.readFile': {
        const perm = await ensureAppPerm('storage.private');
        const encodedPath = encodeRelPath(params.relPath);
        const wantBase64 = params.encoding === 'base64';
        if (wantBase64) {
          const res = await client.requestJson(`/api/apps/${encodedAppId}/files/${encodedPath}?encoding=base64`, {
            grantToken: perm?.grantToken,
          });
          return res.contentBase64 || '';
        }
        const resp = await client.requestRaw(`/api/apps/${encodedAppId}/files/${encodedPath}`, {
          grantToken: perm?.grantToken,
        });
        if (!resp.ok) {
          const errJson = await resp.json().catch(() => ({}));
          throw createRpcError(
            errJson?.error?.code || 'NOT_FOUND',
            errJson?.error?.message || `读取私有文件失败 (${resp.status})`
          );
        }
        return resp.text();
      }
      case 'storage.deleteFile': {
        const perm = await ensureAppPerm('storage.private');
        const encodedPath = encodeRelPath(params.relPath);
        return client.requestJson(`/api/apps/${encodedAppId}/files/${encodedPath}`, {
          method: 'DELETE',
          grantToken: perm?.grantToken,
        });
      }

      // 3. 外观与基础设备状态
      case 'device.getAppearance': {
        await ensureAppPerm('device.appearance');
        if (typeof handlers.getAppearance === 'function') {
          return handlers.getAppearance(appId, params);
        }
        const cfg = await client.getConfig();
        return { theme: cfg?.theme || 'light', lang: cfg?.lang || 'zh-CN' };
      }
      case 'device.getBasicState': {
        await ensureAppPerm('device.basicState');
        if (typeof handlers.getBasicState === 'function') {
          return handlers.getBasicState(appId, params);
        }
        const iframe = sessions.get(appId)?.iframeEl;
        return {
          online: typeof navigator !== 'undefined' ? navigator.onLine : true,
          viewport: {
            width: iframe?.clientWidth || (typeof window !== 'undefined' ? window.innerWidth : 390),
            height: iframe?.clientHeight || (typeof window !== 'undefined' ? window.innerHeight : 720),
          },
        };
      }

      // 4. 后台运行与提醒
      case 'lifecycle.setBackgroundKeepAlive': {
        const enabled = Boolean(params.enabled);
        let allowOnce = false;
        if (enabled) {
          if (hasTemporaryPermission(appId, 'lifecycle.background', { instanceToken: activeToken })) {
            allowOnce = true;
          } else {
            const perm = await ensurePermission(appId, app, 'lifecycle.background', {
              instanceToken: activeToken,
            });
            assertSameSessionInstance(appId, activeToken);
            allowOnce = perm?.decision === 'allow_once' || Boolean(perm?.grantToken);
            if (allowOnce) {
              grantTemporaryPermission(appId, 'lifecycle.background', {
                instanceToken: activeToken,
                scope: 'session',
              });
            } else {
              revokeTemporaryPermission(appId, 'lifecycle.background');
            }
          }
        } else {
          const declaredMap = getDeclaredPermissionMap(app?.manifest);
          if (!declaredMap.has('lifecycle.background')) {
            throw createRpcError('NOT_DECLARED', '应用清单未声明权限：lifecycle.background', 'lifecycle.background');
          }
          revokeTemporaryPermission(appId, 'lifecycle.background', { instanceToken: activeToken });
        }
        if (typeof handlers.setBackgroundKeepAlive === 'function') {
          const res = await handlers.setBackgroundKeepAlive(appId, {
            enabled,
            allowOnce,
            instanceToken: activeToken,
          });
          const actualEnabled = Boolean(res?.enabled);
          return {
            enabled: actualEnabled,
            temporary: Boolean(allowOnce && actualEnabled),
          };
        }
        return { enabled, temporary: Boolean(allowOnce && enabled) };
      }
      case 'lifecycle.scheduleAlarm': {
        const delayMs = Number(params.delayMs);
        if (!Number.isFinite(delayMs) || delayMs < 0) {
          throw createRpcError('INVALID_PARAMS', 'scheduleAlarm 需要非负数字 delayMs');
        }
        const permGrant = await ensurePermission(appId, app, 'lifecycle.alarm', {
          instanceToken: activeToken,
        });
        assertSameSessionInstance(appId, activeToken);
        const allowOnce = permGrant?.decision === 'allow_once' || Boolean(permGrant?.grantToken);
        if (allowOnce && permGrant?.grantToken) {
          if (consumedAlarmGrantTokens.has(permGrant.grantToken)) {
            throw createRpcError(
              'PERMISSION_DENIED',
              '单次定时授权已被使用，不能重复放行多条定时提醒',
              'lifecycle.alarm'
            );
          }
          if (consumedAlarmGrantTokens.size >= 512) {
            const firstToken = consumedAlarmGrantTokens.values().next().value;
            if (firstToken) consumedAlarmGrantTokens.delete(firstToken);
          }
          consumedAlarmGrantTokens.add(permGrant.grantToken);
        }
        const alarmId = String(params.id || `alarm_${Date.now()}`);
        if (typeof handlers.scheduleAlarm === 'function') {
          return (
            (await handlers.scheduleAlarm(appId, {
              id: alarmId,
              delayMs,
              payload: params.payload,
              allowOnce,
              instanceToken: activeToken,
            })) ?? { scheduled: true, id: alarmId, delayMs }
          );
        }
        let map = appAlarms.get(appId);
        if (!map) {
          map = new Map();
          appAlarms.set(appId, map);
        }
        if (map.has(alarmId)) {
          const prevEntry = map.get(alarmId);
          prevEntry.revoked = true;
          clearTimeout(prevEntry.timer);
        }
        const entry = {
          instanceToken: activeToken,
          allowOnce,
          revoked: false,
          timer: null,
        };
        entry.timer = setTimeout(() => {
          map.delete(alarmId);
          if (entry.revoked) return;
          const latestApp = getAppById?.(appId);
          if (!latestApp) return;
          const declared = getDeclaredPermissionMap(latestApp.manifest);
          if (!declared.has('lifecycle.alarm')) return;
          const permState = latestApp?.permissions?.permissions?.['lifecycle.alarm'];
          if (entry.allowOnce) {
            const currentSession = sessions.get(appId);
            if (!currentSession || (entry.instanceToken && currentSession.instanceToken !== entry.instanceToken)) {
              return;
            }
          } else if (permState !== 'allow') {
            return;
          }
          pushEvent(
            appId,
            'alarmFired',
            {
              id: alarmId,
              payload: params.payload ?? null,
              firedAt: Date.now(),
            },
            { bypassPermCheck: entry.allowOnce }
          );
        }, delayMs);
        map.set(alarmId, entry);
        return { scheduled: true, id: alarmId, delayMs };
      }
      case 'lifecycle.playSound': {
        await ensureAppPerm('lifecycle.sound');
        if (typeof handlers.playSound === 'function') {
          return (await handlers.playSound(appId, params)) ?? { played: true };
        }
        const volState = typeof handlers.getVolumeState === 'function'
          ? await handlers.getVolumeState(appId)
          : { effectiveVolume: 0.8 };
        const vol = typeof volState?.effectiveVolume === 'number' ? volState.effectiveVolume : 0.8;
        if (vol > 0) {
          if (typeof params.target === 'string' && /^(https?:|\/|data:audio)/.test(params.target)) {
            const audio = new Audio(params.target);
            audio.volume = Math.min(1, Math.max(0, vol));
            await audio.play().catch(() => {});
          } else {
            playFallbackTone(vol);
          }
        }
        return { played: true, effectiveVolume: vol };
      }
      case 'lifecycle.notify': {
        await ensureAppPerm('lifecycle.notify');
        if (typeof handlers.notify === 'function') {
          return (await handlers.notify(appId, params)) ?? { notified: true };
        }
        if (typeof window !== 'undefined' && 'Notification' in window) {
          if (Notification.permission === 'granted') {
            new Notification(String(params.title || app?.manifest?.name || appId), {
              body: String(params.body || ''),
            });
          } else if (Notification.permission === 'default') {
            const perm = await Notification.requestPermission().catch(() => 'denied');
            if (perm === 'granted') {
              new Notification(String(params.title || app?.manifest?.name || appId), {
                body: String(params.body || ''),
              });
            }
          }
        }
        return { notified: true };
      }

      // 5. 指定外部联网与无限制联网
      case 'net.request': {
        const perm = await ensureNetRequestPermission(appId, app, params.url, { instanceToken: activeToken, requestPhase });
        return client.requestJson(`/api/apps/${encodedAppId}/net/request`, {
          method: 'POST',
          grantToken: perm?.grantToken,
          body: {
            url: params.url,
            method: params.method || 'GET',
            headers: params.headers,
            body: params.body,
          },
        });
      }
      case 'net.getMediaProxyUrl': {
        const perm = await ensureAppPerm('net.mediaProxy');
        if (typeof params.url !== 'string' || !/^https?:\/\//i.test(params.url)) {
          throw createRpcError('INVALID_PARAMS', 'net.getMediaProxyUrl 需要有效的 http/https 媒体网址');
        }
        const origin = typeof window !== 'undefined' ? window.location.origin : '';
        const basePrefix = String(api?.baseUrl || '').replace(/\/+$/, '');
        const grantSuffix = perm?.grantToken ? `&_permGrant=${encodeURIComponent(perm.grantToken)}` : '';
        return `${origin}${basePrefix}/api/apps/${encodedAppId}/net/media-proxy?url=${encodeURIComponent(params.url)}${grantSuffix}`;
      }
      case 'net.openExternal': {
        await ensureAppPerm('net.openExternal');
        if (typeof params.url !== 'string' || !/^https?:\/\//i.test(params.url)) {
          throw createRpcError('INVALID_PARAMS', '仅允许打开 http 或 https 外部链接');
        }
        if (typeof handlers.openExternal === 'function') {
          return (await handlers.openExternal(appId, { url: params.url })) ?? { opened: true };
        }
        const ok =
          typeof window.confirm === 'function'
            ? window.confirm(`应用“${app?.manifest?.name || appId}”请求在浏览器中打开外部链接：\n\n${params.url}\n\n确认打开吗？`)
            : true;
        if (!ok) {
          throw createRpcError('PERMISSION_DENIED', '用户取消了打开外部链接', 'net.openExternal');
        }
        window.open?.(params.url, '_blank', 'noopener,noreferrer');
        return { opened: true, url: params.url };
      }

      // 6. 剪贴板、单文件、跨应用传数据
      case 'clipboard.writeText': {
        const perm = await ensureAppPerm('clipboard.write');
        const text = String(params.text ?? '');
        const serverRes = await client.requestJson(`/api/apps/${encodedAppId}/bridge/clipboard`, {
          method: 'POST',
          grantToken: perm?.grantToken,
          body: { action: 'write', text },
        });
        try {
          if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(text).catch(() => {});
          }
        } catch {
          // 无焦点时允许降级走服务端模拟剪贴板
        }
        return serverRes;
      }
      case 'clipboard.readText': {
        const perm = await ensureAppPerm('clipboard.read');
        let browserText = null;
        try {
          if (typeof navigator !== 'undefined' && navigator.clipboard?.readText) {
            browserText = await navigator.clipboard.readText().catch(() => null);
          }
        } catch {
          browserText = null;
        }
        const serverRes = await client.requestJson(`/api/apps/${encodedAppId}/bridge/clipboard`, {
          method: 'POST',
          grantToken: perm?.grantToken,
          body: { action: 'read' },
        });
        return browserText !== null && browserText !== '' ? browserText : serverRes.text || '';
      }
      case 'files.pickSingle': {
        const perm = await ensureAppPerm('files.pickSingle');
        let picked =
          typeof handlers.pickSingle === 'function'
            ? await handlers.pickSingle(appId, params, { grantToken: perm?.grantToken })
            : await pickSingleFileViaBrowser(params.accept);
        if (!picked) return null;

        if (!picked.handle) {
          const uploadRes = await client.requestJson(`/api/apps/${encodedAppId}/bridge/file-pick`, {
            method: 'POST',
            grantToken: perm?.grantToken,
            body: {
              name: picked.name || 'picked.bin',
              mime: picked.mime || 'application/octet-stream',
              contentBase64: picked.contentBase64,
              content: picked.content,
            },
          });
          picked = {
            ...uploadRes,
            contentBase64: picked.contentBase64,
            textContent: picked.textContent,
          };
        }

        if (picked.handle) {
          if (pickedCache.size > 32) {
            const firstKey = pickedCache.keys().next().value;
            if (firstKey) pickedCache.delete(firstKey);
          }
          pickedCache.set(picked.handle, {
            appId,
            contentBase64: picked.contentBase64 || null,
            textContent: picked.textContent || null,
          });
        }
        return picked;
      }
      case 'files.readPickedText': {
        const cached = pickedCache.get(params.handle);
        if (cached && cached.appId === appId) {
          if (typeof cached.textContent === 'string') return cached.textContent;
          if (typeof cached.contentBase64 === 'string') {
            const bin = atob(cached.contentBase64);
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
            return new TextDecoder().decode(bytes);
          }
          return '';
        }
        const perm = await ensureAppPerm('files.pickSingle');
        const resp = await client.requestRaw(
          `/api/apps/${encodedAppId}/bridge/file-pick/${encodeURIComponent(params.handle)}`,
          { grantToken: perm?.grantToken }
        );
        if (!resp.ok) throw createRpcError('NOT_FOUND', '文件句柄不存在或已过期');
        return resp.text();
      }
      case 'files.readPickedBase64': {
        const cached = pickedCache.get(params.handle);
        if (cached && cached.appId === appId) {
          return { contentBase64: cached.contentBase64 || '' };
        }
        const perm = await ensureAppPerm('files.pickSingle');
        const resp = await client.requestRaw(
          `/api/apps/${encodedAppId}/bridge/file-pick/${encodeURIComponent(params.handle)}`,
          { grantToken: perm?.grantToken }
        );
        if (!resp.ok) throw createRpcError('NOT_FOUND', '文件句柄不存在或已过期');
        const buf = await resp.arrayBuffer();
        return { contentBase64: arrayBufferToBase64(buf) };
      }
      case 'files.saveSingle': {
        const perm = await ensureAppPerm('files.saveSingle');
        if (typeof handlers.saveSingle === 'function') {
          return (
            (await handlers.saveSingle(appId, {
              suggestedName: params.suggestedName || 'export.txt',
              content: params.content ?? '',
              encoding: params.encoding || 'utf8',
              grantToken: perm?.grantToken,
            })) ?? { saved: true }
          );
        }
        const res = await client.requestJson(`/api/apps/${encodedAppId}/bridge/file-save`, {
          method: 'POST',
          grantToken: perm?.grantToken,
          body: {
            suggestedName: params.suggestedName || 'export.txt',
            content: params.content ?? '',
            encoding: params.encoding || 'utf8',
          },
        });
        const basePrefix = String(api?.baseUrl || '').replace(/\/+$/, '');
        const downloadUrl = `${basePrefix}/api/apps/${encodedAppId}/bridge/file-save/${encodeURIComponent(res.token)}`;
        if (typeof document !== 'undefined') {
          const a = document.createElement('a');
          a.href = downloadUrl;
          a.download = res.suggestedName || params.suggestedName || 'export.txt';
          a.style.display = 'none';
          document.body.appendChild(a);
          a.click();
          a.remove();
        }
        return { saved: true, suggestedName: res.suggestedName, size: res.size };
      }
      case 'apps.launch': {
        await ensureAppPerm('apps.launchOther');
        if (typeof params.targetAppId !== 'string' || !params.targetAppId) {
          throw createRpcError('INVALID_PARAMS', 'apps.launch 需要 targetAppId');
        }
        if (typeof handlers.launchApp === 'function') {
          return (await handlers.launchApp(appId, params)) ?? { launched: true, targetAppId: params.targetAppId };
        }
        return { launched: true, targetAppId: params.targetAppId };
      }
      case 'apps.sendData': {
        await ensureAppPerm('apps.shareData');
        if (typeof params.targetAppId !== 'string' || !params.targetAppId) {
          throw createRpcError('INVALID_PARAMS', 'apps.sendData 需要 targetAppId');
        }
        if (typeof handlers.sendData === 'function') {
          return handlers.sendData(appId, params);
        }
        const eventData = { fromAppId: appId, data: params.data };
        if (sessions.has(params.targetAppId)) {
          pushEvent(params.targetAppId, 'appDataReceived', eventData);
          return { delivered: true, queued: false };
        }
        let queue = pendingAppDataQueue.get(params.targetAppId);
        if (!queue) {
          queue = [];
          pendingAppDataQueue.set(params.targetAppId, queue);
        }
        queue.push(eventData);
        return { delivered: false, queued: true };
      }

      // 7. DSH 统一桥接
      case 'dsh.getAssistantStatus': {
        const perm = await ensureAppPerm('dsh.readStatus');
        return client.dshAction(appId, 'readStatus', {}, perm?.grantToken);
      }
      case 'dsh.fillInput': {
        if (handlers.getDshComposerAvailability?.() === false) {
          throw createRpcError('DSH_NO_WORKSPACE', '请先打开一个 DSH 工作区，再将便签内容填入对话框。');
        }
        const perm = await ensureAppPerm('dsh.fillInput');
        const clientId = handlers.getDshFrontendId?.() || null;
        // 宿主自己的草稿确认有独立期限；实际找不到编辑器或桥接故障仍由宿主快速返回。
        if (clientId) requestPhase?.('awaiting_draft');
        try {
          return await client.dshAction(appId, 'fillInput', { text: params.text ?? '', clientId }, perm?.grantToken);
        } finally {
          if (clientId) requestPhase?.('executing');
        }
      }
      case 'dsh.registerQuickButton': {
        const perm = await ensureAppPerm('dsh.quickButton');
        assertSameSessionInstance(appId, activeToken);
        const allowOnce = perm?.decision === 'allow_once' || Boolean(perm?.grantToken);
        const actionParams = allowOnce ? { ...params, instanceToken: activeToken } : params;
        const res = await client.dshAction(appId, 'registerQuickButton', actionParams, perm?.grantToken);
        try {
          assertSameSessionInstance(appId, activeToken);
        } catch (err) {
          if (allowOnce) {
            void Promise.resolve(
              handlers?.onTempQuickButtonExpired?.(appId, { instanceToken: activeToken })
            ).catch(() => {});
          }
          throw err;
        }
        if (allowOnce) {
          grantTemporaryPermission(appId, 'dsh.quickButton', {
            instanceToken: activeToken,
            scope: 'session',
            meta: { id: params?.id || null },
          });
        } else {
          revokeTemporaryPermission(appId, 'dsh.quickButton');
        }
        await handlers.onQuickButtonRegistered?.(appId, { ...params, temporary: allowOnce, instanceToken: activeToken });
        return { ...(res && typeof res === 'object' ? res : {}), temporary: allowOnce };
      }
      case 'dsh.sendMessage': {
        const perm = await ensureAppPerm('dsh.sendMessage');
        return client.dshAction(appId, 'sendMessage', { text: params.text ?? '' }, perm?.grantToken);
      }
      case 'dsh.callLlmSilent': {
        const perm = await ensureAppPerm('dsh.llmSilent');
        return client.dshAction(
          appId,
          'llmSilent',
          { prompt: params.prompt, system: params.system },
          perm?.grantToken
        );
      }
      case 'dsh.registerTool': {
        const perm = await ensureAppPerm('dsh.registerTool');
        return client.dshAction(appId, 'registerTool', { toolSchema: params.toolSchema }, perm?.grantToken);
      }
      case 'dsh.readChats': {
        const perm = await ensureAppPerm('dsh.readChats');
        return client.dshAction(appId, 'readChats', params.query || {}, perm?.grantToken);
      }
      case 'dsh.modifyChats': {
        const perm = await ensureAppPerm('dsh.modifyChats');
        return client.dshAction(appId, 'modifyChats', params.op || {}, perm?.grantToken);
      }
      case 'dsh.readMemory': {
        const perm = await ensureAppPerm('dsh.readMemory');
        return client.dshAction(appId, 'readMemory', params.query || {}, perm?.grantToken);
      }
      case 'dsh.getGlobalConfig': {
        const perm = await ensureAppPerm('dsh.globalConfig');
        return client.dshAction(appId, 'getGlobalConfig', {}, perm?.grantToken);
      }
      case 'dsh.setGlobalConfig': {
        const perm = await ensureAppPerm('dsh.globalConfig');
        return client.dshAction(appId, 'setGlobalConfig', { patch: params.patch }, perm?.grantToken);
      }

      // 8. 受控工具与自带本地后端
      case 'tools.runMedia': {
        const perm = await ensureAppPerm('tools.mediaRun');
        return client.requestJson(`/api/apps/${encodedAppId}/tools/run`, {
          method: 'POST',
          grantToken: perm?.grantToken,
          body: {
            action: params.action,
            input: params.input,
            options: params.options,
            outputName: params.outputName,
          },
        });
      }
      case 'backend.fetch': {
        const perm = await ensureAppPerm('system.localBackend');
        const subPath = String(params.subPath || '').replace(/^\/+/, '');
        const init = params.init && typeof params.init === 'object' ? params.init : {};
        const reqHeaders = { ...(init.headers || {}) };
        let reqBody = init.body;
        if (reqBody !== undefined && typeof reqBody !== 'string' && !(reqBody instanceof FormData)) {
          reqBody = JSON.stringify(reqBody);
          if (!reqHeaders['Content-Type'] && !reqHeaders['content-type']) {
            reqHeaders['Content-Type'] = 'application/json';
          }
        }
        const resp = await client.requestRaw(
          `/api/apps/${encodedAppId}/backend/proxy/${subPath}`,
          {
            method: init.method || 'GET',
            headers: reqHeaders,
            body: reqBody,
            grantToken: perm?.grantToken,
          }
        );
        const contentType = resp.headers?.get?.('content-type') || '';
        const text = await resp.text();
        let data = text;
        if (contentType.includes('application/json')) {
          try {
            data = JSON.parse(text);
          } catch {
            data = text;
          }
        }
        if (!resp.ok && data && typeof data === 'object' && data.ok === false && data.error) {
          throw createRpcError(data.error.code || 'BACKEND_UNAVAILABLE', data.error.message);
        }
        return {
          ok: resp.ok,
          status: resp.status,
          data,
          text,
        };
      }

      case 'audio.getVolumeState': {
        if (typeof handlers?.getVolumeState === 'function') {
          return await handlers.getVolumeState(appId);
        }
        return {
          masterVolume: 1,
          masterMuted: false,
          appVolume: 1,
          appMuted: false,
          effectiveVolume: 1,
        };
      }

      default:
        throw createRpcError('INVALID_PARAMS', `未知的 RPC 方法：${method}`);
    }
  }

  async function handleWindowMessage(event) {
    const data = event?.data;
    if (!data || typeof data !== 'object' || data.channel !== CHANNEL) {
      return;
    }

    const appId = data.appId;
    const session = typeof appId === 'string' ? sessions.get(appId) : null;

    // 校验 appId 与 instanceToken（以及来源 iframe.contentWindow）
    const tokenValid = Boolean(
      session && typeof data.instanceToken === 'string' && data.instanceToken === session.instanceToken
    );
    const sourceWin = event.source || session?.iframeEl?.contentWindow;
    const expectedWin = session?.iframeEl?.contentWindow;
    const sourceValid = !expectedWin || !event.source || event.source === expectedWin;

    if (!tokenValid || !sourceValid) {
      if (data.type === 'request' && data.id && sourceWin) {
        postToWindow(sourceWin, {
          channel: CHANNEL,
          type: 'response',
          id: data.id,
          ok: false,
          result: null,
          error: {
            code: 'PERMISSION_DENIED',
            message: '应用会话或 instanceToken 校验失败',
          },
        });
      }
      return;
    }

    if (tokenValid && sourceValid && session) {
      session.sdkSeen = true;
    }

    if (data.type === 'event' && data.event === 'heartbeatPong') {
      session.lastPongAt = Date.now();
      handlers?.onHeartbeatPong?.(appId, data.payload || {});
      flushPendingAppData(appId);
      return;
    }

    if (data.type === 'event' && data.event === 'appReady') {
      session.ready = true;
      flushPendingAppData(appId);
      flushPendingQuickActions(appId);
      handlers?.onAppReady?.(appId);
      return;
    }

    if (data.type === 'event' && data.event === 'flushAck') {
      const reqId = data.payload?.requestId;
      const pendingFlush = reqId ? pendingFlushRequests.get(reqId) : null;
      if (pendingFlush) {
        pendingFlushRequests.delete(reqId);
        const ok = data.payload?.ok !== false;
        pendingFlush.resolve({
          ok,
          flushed: ok,
          status: ok ? 'saved' : 'failed',
          error: data.payload?.error ? String(data.payload.error) : '',
          canExport: Boolean(data.payload?.canExport),
        });
      }
      return;
    }

    if (data.type === 'event' && data.event === 'audioPlaybackChanged') {
      handlers?.onAudioPlaybackChanged?.(appId, Boolean(data.payload?.playing));
      return;
    }

    if (data.type !== 'request' || !data.id || typeof data.method !== 'string') {
      return;
    }

    flushPendingAppData(appId);

    try {
      const app = await resolveApp(appId);
      const requestPhase = (phase) => {
        if (sessions.get(appId) !== session) return;
        postToWindow(expectedWin || sourceWin, { channel: CHANNEL, type: 'progress', id: data.id, phase });
      };
      const result = await dispatchRpcMethod(appId, app, data.method, data.params || {}, session.instanceToken, requestPhase);
      postToWindow(expectedWin || sourceWin, {
        channel: CHANNEL,
        type: 'response',
        id: data.id,
        ok: true,
        result: result === undefined ? null : result,
        error: null,
      });
    } catch (err) {
      postToWindow(expectedWin || sourceWin, {
        channel: CHANNEL,
        type: 'response',
        id: data.id,
        ok: false,
        result: null,
        error: {
          code: err?.code || 'INTERNAL_ERROR',
          message: err?.message || 'RPC 执行失败',
          ...(err?.permissionId ? { permissionId: err.permissionId } : {}),
        },
      });
    }
  }

  return {
    attachApp,
    detachApp,
    pushEvent,
    broadcastEvent,
    requestFlush,
    enqueueQuickAction,
    clearAppAlarms,
    grantTemporaryPermission,
    hasTemporaryPermission,
    revokeTemporaryPermission,
    isPermissionEffective,
    updateCatalog,
    handleWindowMessage,
  };
}
