/**
 * DSH 小手机 — 前端 RPC 网关（监听并校验应用 iframe postMessage，权限判定、弹窗询问与 REST 转发）
 * 原生 ES Module，零第三方依赖。
 */

import { openRuntimePromptModal } from './permission-ui.js';

const CHANNEL = 'dsh-phone-rpc';
const VALID_WINDOW_MODES = new Set(['mini', 'large', 'tablet']);
const VALID_DECISIONS = new Set(['allow_once', 'allow_always', 'deny', 'deny_silent']);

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
    const resp = await fetch(`${base}${url}`, {
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
      ...options,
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
    return fetch(`${base}${url}`, options);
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
    async dshAction(appId, action, body) {
      if (typeof api?.callDshAction === 'function') {
        const res = await api.callDshAction(appId, action, body);
        return res?.result !== undefined ? res.result : res;
      }
      const res = await requestJson(
        `/api/apps/${encodeURIComponent(appId)}/dsh/${encodeURIComponent(action)}`,
        { method: 'POST', body: body || {} }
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

  function postToWindow(targetWin, message) {
    if (!targetWin || typeof targetWin.postMessage !== 'function') return false;
    targetWin.postMessage(message, '*');
    return true;
  }

  function pushEvent(appId, eventName, data) {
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

  function clearAppAlarms(appId) {
    const timers = appAlarms.get(appId);
    if (!timers) return;
    for (const timer of timers.values()) {
      clearTimeout(timer);
    }
    appAlarms.delete(appId);
  }

  function attachApp(appId, iframeEl, instanceToken) {
    if (!appId || !instanceToken) {
      throw createRpcError('INVALID_PARAMS', 'attachApp 需要有效的 appId 与 instanceToken');
    }
    sessions.set(appId, {
      appId,
      iframeEl,
      instanceToken,
      attachedAt: Date.now(),
      lastPongAt: Date.now(),
    });
    if (iframeEl && typeof iframeEl.addEventListener === 'function') {
      iframeEl.addEventListener(
        'load',
        () => {
          flushPendingAppData(appId);
        },
        { once: true }
      );
    }
  }

  function detachApp(appId) {
    clearAppAlarms(appId);
    sessions.delete(appId);
  }

  async function resolveApp(appId) {
    if (typeof getAppById === 'function') {
      const app = await getAppById(appId);
      if (app) return app;
    }
    const res = await client.requestJson(`/api/apps/${encodeURIComponent(appId)}`);
    return res.app || res;
  }

  async function ensurePermission(appId, app, permissionId) {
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
      return checkRes;
    }

    if (!checkRes?.shouldPrompt) {
      throw createRpcError(
        checkRes?.code || 'USER_REJECTED_SILENT',
        checkRes?.message || `权限未授权：${permissionId}`,
        permissionId
      );
    }

    const promptKey = `${appId}:${permissionId}`;
    let promptPromise = pendingPrompts.get(promptKey);

    if (!promptPromise) {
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

      promptPromise = (async () => {
        let rawDecision;
        if (typeof promptRuntimePermission === 'function') {
          rawDecision = await promptRuntimePermission({
            app,
            permissionMeta,
            permissionId,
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

        const normalizedDecision = VALID_DECISIONS.has(decision) ? decision : 'deny';
        const recordRes = await client.checkOrPromptPermission(appId, {
          permissionId,
          decision: normalizedDecision,
        });

        if (normalizedDecision !== 'allow_once') {
          pushEvent(appId, 'permissionChanged', {
            permissionId,
            state: recordRes?.state || (normalizedDecision === 'allow_always' ? 'allow' : 'deny'),
          });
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

    return promptPromise;
  }

  async function ensureNetRequestPermission(appId, app, targetUrl) {
    if (typeof targetUrl !== 'string' || !/^https?:\/\//i.test(targetUrl)) {
      throw createRpcError('INVALID_PARAMS', 'net.request 必须提供合法的 http/https 网址');
    }
    const declaredMap = getDeclaredPermissionMap(app?.manifest);
    const hasUnrestricted = declaredMap.has('net.unrestricted');
    const hasWhitelist = declaredMap.has('net.whitelist');
    const hasLocalLan = declaredMap.has('net.localLan');

    if (isLocalOrPrivateUrl(targetUrl)) {
      if (hasLocalLan) {
        return ensurePermission(appId, app, 'net.localLan');
      }
      if (hasUnrestricted) {
        await ensurePermission(appId, app, 'net.unrestricted');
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
      return ensurePermission(appId, app, 'net.unrestricted');
    }
    if (hasWhitelist && !hasUnrestricted) {
      return ensurePermission(appId, app, 'net.whitelist');
    }
    if (hasWhitelist && hasUnrestricted) {
      if (isDomainInWhitelist(targetUrl, app?.manifest?.whitelistDomains)) {
        const checkWl = await client.checkOrPromptPermission(appId, { permissionId: 'net.whitelist' });
        if (checkWl?.allowed) return checkWl;
        return ensurePermission(appId, app, 'net.whitelist');
      }
      return ensurePermission(appId, app, 'net.unrestricted');
    }

    throw createRpcError('NOT_DECLARED', '应用清单未声明 net.whitelist 或 net.unrestricted 权限', 'net.whitelist');
  }

  async function dispatchRpcMethod(appId, app, method, params = {}) {
    const encodedAppId = encodeURIComponent(appId);

    switch (method) {
      // 1. UI & 窗口控制
      case 'ui.setTitle': {
        await ensurePermission(appId, app, 'ui.window');
        const title = String(params.title ?? '');
        if (typeof handlers.setTitle === 'function') {
          return (await handlers.setTitle(appId, { title })) ?? { ok: true, title };
        }
        return { ok: true, title };
      }
      case 'ui.requestWindowMode': {
        await ensurePermission(appId, app, 'ui.window');
        if (!VALID_WINDOW_MODES.has(params.mode)) {
          throw createRpcError('INVALID_PARAMS', `不支持的窗口形态：${params.mode}`);
        }
        if (typeof handlers.requestWindowMode === 'function') {
          return (await handlers.requestWindowMode(appId, { mode: params.mode })) ?? { mode: params.mode };
        }
        return { mode: params.mode };
      }
      case 'ui.setFullscreen': {
        await ensurePermission(appId, app, 'ui.fullscreen');
        const enabled = Boolean(params.enabled);
        if (typeof handlers.setFullscreen === 'function') {
          return (await handlers.setFullscreen(appId, { enabled })) ?? { fullscreen: enabled };
        }
        return { fullscreen: enabled };
      }
      case 'ui.openPipVideo': {
        await ensurePermission(appId, app, 'ui.pip');
        if (typeof params.src !== 'string' || !params.src.trim()) {
          throw createRpcError('INVALID_PARAMS', '悬浮小窗需要提供有效的视频地址 src');
        }
        if (typeof handlers.openPipVideo === 'function') {
          return (await handlers.openPipVideo(appId, params)) ?? { opened: true };
        }
        return { opened: true };
      }
      case 'ui.closePipVideo': {
        await ensurePermission(appId, app, 'ui.pip');
        if (typeof handlers.closePipVideo === 'function') {
          return (await handlers.closePipVideo(appId, params)) ?? { closed: true };
        }
        return { closed: true };
      }

      // 2. 应用私有存储
      case 'storage.get': {
        await ensurePermission(appId, app, 'storage.private');
        if (typeof params.key !== 'string' || !params.key) {
          throw createRpcError('INVALID_PARAMS', 'storage.get 需要非空 key');
        }
        const res = await client.requestJson(
          `/api/apps/${encodedAppId}/storage/${encodeURIComponent(params.key)}`
        );
        return res.exists ? res.value : null;
      }
      case 'storage.set': {
        await ensurePermission(appId, app, 'storage.private');
        if (typeof params.key !== 'string' || !params.key) {
          throw createRpcError('INVALID_PARAMS', 'storage.set 需要非空 key');
        }
        await client.requestJson(
          `/api/apps/${encodedAppId}/storage/${encodeURIComponent(params.key)}`,
          { method: 'PUT', body: { value: params.value } }
        );
        return { saved: true };
      }
      case 'storage.remove': {
        await ensurePermission(appId, app, 'storage.private');
        if (typeof params.key !== 'string' || !params.key) {
          throw createRpcError('INVALID_PARAMS', 'storage.remove 需要非空 key');
        }
        await client.requestJson(
          `/api/apps/${encodedAppId}/storage/${encodeURIComponent(params.key)}`,
          { method: 'DELETE' }
        );
        return { deleted: true };
      }
      case 'storage.listKeys': {
        await ensurePermission(appId, app, 'storage.private');
        const res = await client.requestJson(`/api/apps/${encodedAppId}/storage`);
        return res.keys || [];
      }
      case 'storage.writeFile': {
        await ensurePermission(appId, app, 'storage.private');
        const encodedPath = encodeRelPath(params.relPath);
        return client.requestJson(`/api/apps/${encodedAppId}/files/${encodedPath}`, {
          method: 'POST',
          body: { content: params.content },
        });
      }
      case 'storage.readFile': {
        await ensurePermission(appId, app, 'storage.private');
        const encodedPath = encodeRelPath(params.relPath);
        const resp = await client.requestRaw(`/api/apps/${encodedAppId}/files/${encodedPath}`);
        if (!resp.ok) {
          const errJson = await resp.json().catch(() => ({}));
          throw createRpcError(
            errJson?.error?.code || 'NOT_FOUND',
            errJson?.error?.message || `读取私有文件失败 (${resp.status})`
          );
        }
        return resp.text();
      }

      // 3. 外观与基础设备状态
      case 'device.getAppearance': {
        await ensurePermission(appId, app, 'device.appearance');
        if (typeof handlers.getAppearance === 'function') {
          return handlers.getAppearance(appId, params);
        }
        const cfg = await client.getConfig();
        return { theme: cfg?.theme || 'light', lang: cfg?.lang || 'zh-CN' };
      }
      case 'device.getBasicState': {
        await ensurePermission(appId, app, 'device.basicState');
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
        await ensurePermission(appId, app, 'lifecycle.background');
        const enabled = Boolean(params.enabled);
        if (typeof handlers.setBackgroundKeepAlive === 'function') {
          return (await handlers.setBackgroundKeepAlive(appId, { enabled })) ?? { enabled };
        }
        return { enabled };
      }
      case 'lifecycle.scheduleAlarm': {
        await ensurePermission(appId, app, 'lifecycle.alarm');
        const delayMs = Number(params.delayMs);
        if (!Number.isFinite(delayMs) || delayMs < 0) {
          throw createRpcError('INVALID_PARAMS', 'scheduleAlarm 需要非负数字 delayMs');
        }
        const alarmId = String(params.id || `alarm_${Date.now()}`);
        if (typeof handlers.scheduleAlarm === 'function') {
          return (
            (await handlers.scheduleAlarm(appId, {
              id: alarmId,
              delayMs,
              payload: params.payload,
            })) ?? { scheduled: true, id: alarmId, delayMs }
          );
        }
        let map = appAlarms.get(appId);
        if (!map) {
          map = new Map();
          appAlarms.set(appId, map);
        }
        if (map.has(alarmId)) clearTimeout(map.get(alarmId));
        const timer = setTimeout(() => {
          map.delete(alarmId);
          pushEvent(appId, 'alarmFired', {
            id: alarmId,
            payload: params.payload ?? null,
            firedAt: Date.now(),
          });
        }, delayMs);
        map.set(alarmId, timer);
        return { scheduled: true, id: alarmId, delayMs };
      }
      case 'lifecycle.playSound': {
        await ensurePermission(appId, app, 'lifecycle.sound');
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
        await ensurePermission(appId, app, 'lifecycle.notify');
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
        await ensureNetRequestPermission(appId, app, params.url);
        return client.requestJson(`/api/apps/${encodedAppId}/net/request`, {
          method: 'POST',
          body: {
            url: params.url,
            method: params.method || 'GET',
            headers: params.headers,
            body: params.body,
          },
        });
      }
      case 'net.getMediaProxyUrl': {
        await ensurePermission(appId, app, 'net.mediaProxy');
        if (typeof params.url !== 'string' || !/^https?:\/\//i.test(params.url)) {
          throw createRpcError('INVALID_PARAMS', 'net.getMediaProxyUrl 需要有效的 http/https 媒体网址');
        }
        const origin = typeof window !== 'undefined' ? window.location.origin : '';
        const basePrefix = String(api?.baseUrl || '').replace(/\/+$/, '');
        return `${origin}${basePrefix}/api/apps/${encodedAppId}/net/media-proxy?url=${encodeURIComponent(params.url)}`;
      }
      case 'net.openExternal': {
        await ensurePermission(appId, app, 'net.openExternal');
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
        await ensurePermission(appId, app, 'clipboard.write');
        const text = String(params.text ?? '');
        try {
          if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(text).catch(() => {});
          }
        } catch {
          // 无焦点时允许降级走服务端模拟剪贴板
        }
        return client.requestJson(`/api/apps/${encodedAppId}/bridge/clipboard`, {
          method: 'POST',
          body: { action: 'write', text },
        });
      }
      case 'clipboard.readText': {
        await ensurePermission(appId, app, 'clipboard.read');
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
          body: { action: 'read' },
        });
        return browserText !== null && browserText !== '' ? browserText : serverRes.text || '';
      }
      case 'files.pickSingle': {
        await ensurePermission(appId, app, 'files.pickSingle');
        let picked =
          typeof handlers.pickSingle === 'function'
            ? await handlers.pickSingle(appId, params)
            : await pickSingleFileViaBrowser(params.accept);
        if (!picked) return null;

        if (!picked.handle) {
          const uploadRes = await client.requestJson(`/api/apps/${encodedAppId}/bridge/file-pick`, {
            method: 'POST',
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
          pickedCache.set(picked.handle, {
            appId,
            contentBase64: picked.contentBase64 || null,
            textContent: picked.textContent || null,
          });
        }
        return picked;
      }
      case 'files.readPickedText': {
        await ensurePermission(appId, app, 'files.pickSingle');
        const cached = pickedCache.get(params.handle);
        if (!cached || cached.appId !== appId) {
          throw createRpcError('NOT_FOUND', '文件句柄不存在或已过期');
        }
        if (typeof cached.textContent === 'string') return cached.textContent;
        if (typeof cached.contentBase64 === 'string') {
          const bin = atob(cached.contentBase64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
          return new TextDecoder().decode(bytes);
        }
        return '';
      }
      case 'files.readPickedBase64': {
        await ensurePermission(appId, app, 'files.pickSingle');
        const cached = pickedCache.get(params.handle);
        if (!cached || cached.appId !== appId) {
          throw createRpcError('NOT_FOUND', '文件句柄不存在或已过期');
        }
        return { contentBase64: cached.contentBase64 || '' };
      }
      case 'files.saveSingle': {
        await ensurePermission(appId, app, 'files.saveSingle');
        if (typeof handlers.saveSingle === 'function') {
          return (
            (await handlers.saveSingle(appId, {
              suggestedName: params.suggestedName || 'export.txt',
              content: params.content ?? '',
              encoding: params.encoding || 'utf8',
            })) ?? { saved: true }
          );
        }
        const res = await client.requestJson(`/api/apps/${encodedAppId}/bridge/file-save`, {
          method: 'POST',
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
        await ensurePermission(appId, app, 'apps.launchOther');
        if (typeof params.targetAppId !== 'string' || !params.targetAppId) {
          throw createRpcError('INVALID_PARAMS', 'apps.launch 需要 targetAppId');
        }
        if (typeof handlers.launchApp === 'function') {
          return (await handlers.launchApp(appId, params)) ?? { launched: true, targetAppId: params.targetAppId };
        }
        return { launched: true, targetAppId: params.targetAppId };
      }
      case 'apps.sendData': {
        await ensurePermission(appId, app, 'apps.shareData');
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
      case 'dsh.getAssistantStatus':
        await ensurePermission(appId, app, 'dsh.readStatus');
        return client.dshAction(appId, 'readStatus', {});
      case 'dsh.fillInput':
        await ensurePermission(appId, app, 'dsh.fillInput');
        return client.dshAction(appId, 'fillInput', { text: params.text ?? '' });
      case 'dsh.registerQuickButton': {
        await ensurePermission(appId, app, 'dsh.quickButton');
        const res = await client.dshAction(appId, 'registerQuickButton', params);
        await handlers.onQuickButtonRegistered?.(appId, params);
        return res;
      }
      case 'dsh.sendMessage':
        await ensurePermission(appId, app, 'dsh.sendMessage');
        return client.dshAction(appId, 'sendMessage', { text: params.text ?? '' });
      case 'dsh.callLlmSilent':
        await ensurePermission(appId, app, 'dsh.llmSilent');
        return client.dshAction(appId, 'llmSilent', {
          prompt: params.prompt,
          system: params.system,
        });
      case 'dsh.registerTool':
        await ensurePermission(appId, app, 'dsh.registerTool');
        return client.dshAction(appId, 'registerTool', { toolSchema: params.toolSchema });
      case 'dsh.readChats':
        await ensurePermission(appId, app, 'dsh.readChats');
        return client.dshAction(appId, 'readChats', { query: params.query || {} });
      case 'dsh.modifyChats':
        await ensurePermission(appId, app, 'dsh.modifyChats');
        return client.dshAction(appId, 'modifyChats', { op: params.op });
      case 'dsh.readMemory':
        await ensurePermission(appId, app, 'dsh.readMemory');
        return client.dshAction(appId, 'readMemory', { query: params.query || {} });
      case 'dsh.getGlobalConfig':
        await ensurePermission(appId, app, 'dsh.globalConfig');
        return client.dshAction(appId, 'getGlobalConfig', {});
      case 'dsh.setGlobalConfig':
        await ensurePermission(appId, app, 'dsh.globalConfig');
        return client.dshAction(appId, 'setGlobalConfig', { patch: params.patch });

      // 8. 受控工具与自带本地后端
      case 'tools.runMedia': {
        await ensurePermission(appId, app, 'tools.mediaRun');
        return client.requestJson(`/api/apps/${encodedAppId}/tools/run`, {
          method: 'POST',
          body: {
            action: params.action,
            input: params.input,
            options: params.options,
            outputName: params.outputName,
          },
        });
      }
      case 'backend.fetch': {
        await ensurePermission(appId, app, 'system.localBackend');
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

    if (data.type === 'event' && data.event === 'heartbeatPong') {
      session.lastPongAt = Date.now();
      handlers?.onHeartbeatPong?.(appId, data.payload || {});
      flushPendingAppData(appId);
      return;
    }

    if (data.type !== 'request' || !data.id || typeof data.method !== 'string') {
      return;
    }

    flushPendingAppData(appId);

    try {
      const app = await resolveApp(appId);
      const result = await dispatchRpcMethod(appId, app, data.method, data.params || {});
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
    handleWindowMessage,
  };
}
