/**
 * DSH 小手机官方应用前端 SDK（纯浏览器端，明文可读，零依赖）。
 * 挂载全局 window.PhoneSDK，供 <script src="/sdk/phone-sdk.js"></script> 直接使用。
 */

(function attachPhoneSdk(globalScope) {
  const CHANNEL = 'dsh-phone-rpc';
const DEFAULT_TIMEOUT_MS = 30000;
// 授权弹窗和宿主草稿确认各自有期限，等待用户不占用执行计时。
const USER_WAIT_TIMEOUT_MS = 140000;

function detectAppContext() {
  if (typeof window === 'undefined') {
    return { appId: '', instanceToken: '' };
  }
  const params = new URLSearchParams(window.location?.search || '');
  const instanceToken = params.get('instanceToken') || '';
  const match = (window.location?.pathname || '').match(/\/app-runtime\/([^/]+)/);
  const appId = match ? decodeURIComponent(match[1]) : params.get('appId') || '';
  return { appId, instanceToken };
}

function clampVolume(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 1;
  return Math.min(1, Math.max(0, num));
}

function base64ToUint8Array(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function createSdkInstance() {
  const context = detectAppContext();
  let reqCounter = 0;
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  let targetOrigin = '*';
  const pending = new Map();
  const storageMigrationRevisions = new Map();
  const eventListeners = new Map();
  const boundMediaElements = new Set();
  const mediaHookedElements = new WeakSet();
  const beforeCloseHandlers = new Set();

  const volumeState = {
    masterVolume: 1,
    masterMuted: false,
    appVolume: 1,
    appMuted: false,
    effectiveVolume: 1,
  };
  let volumeSynced = false;
  let volumeSyncPromise = null;

  function computeEffectiveVolume(state) {
    if (state.masterMuted || state.appMuted) return 0;
    if (typeof state.effectiveVolume === 'number' && Number.isFinite(state.effectiveVolume)) {
      return clampVolume(state.effectiveVolume);
    }
    return clampVolume(clampVolume(state.masterVolume) * clampVolume(state.appVolume));
  }

  function applyVolumeToElement(el) {
    if (!el) return;
    if (!volumeSynced) {
      try {
        el.volume = 0;
        el.muted = true;
      } catch {
        // 忽略只读或尚未挂载完成的媒体元素错误
      }
      return;
    }
    const effective = computeEffectiveVolume(volumeState);
    const muted = Boolean(volumeState.masterMuted || volumeState.appMuted);
    try {
      el.volume = effective;
      el.muted = muted;
    } catch {
      // 忽略只读或尚未挂载完成的媒体元素错误
    }
  }

  function attachMediaPlaybackListeners(el) {
    if (!el || mediaHookedElements.has(el) || typeof el.addEventListener !== 'function') return;
    mediaHookedElements.add(el);
    const reportState = (playing) => {
      postToHost({
        channel: CHANNEL,
        type: 'event',
        event: 'audioPlaybackChanged',
        appId: context.appId,
        instanceToken: context.instanceToken,
        payload: { playing: Boolean(playing) },
      });
    };
    el.addEventListener('play', () => reportState(true));
    el.addEventListener('pause', () => reportState(false));
    el.addEventListener('ended', () => reportState(false));
  }

  function syncVolumeState(next = {}) {
    volumeSynced = true;
    if (typeof next.masterVolume === 'number') volumeState.masterVolume = clampVolume(next.masterVolume);
    if (typeof next.masterMuted === 'boolean') volumeState.masterMuted = next.masterMuted;
    if (typeof next.appVolume === 'number') volumeState.appVolume = clampVolume(next.appVolume);
    if (typeof next.appMuted === 'boolean') volumeState.appMuted = next.appMuted;
    if (typeof next.effectiveVolume === 'number') {
      volumeState.effectiveVolume = clampVolume(next.effectiveVolume);
    } else {
      volumeState.effectiveVolume =
        volumeState.masterMuted || volumeState.appMuted
          ? 0
          : clampVolume(volumeState.masterVolume * volumeState.appVolume);
    }
    for (const el of boundMediaElements) {
      applyVolumeToElement(el);
    }
  }

  function syncVolume() {
    if (typeof window === 'undefined' || !context.appId) {
      volumeSynced = true;
      return Promise.resolve({ ...volumeState, effectiveVolume: computeEffectiveVolume(volumeState) });
    }
    if (!volumeSyncPromise) {
      volumeSyncPromise = rpcCall('audio.getVolumeState', {})
        .then((res) => {
          if (res && typeof res === 'object') {
            syncVolumeState(res);
          } else {
            volumeSynced = true;
            for (const el of boundMediaElements) applyVolumeToElement(el);
          }
          return { ...volumeState, effectiveVolume: computeEffectiveVolume(volumeState) };
        })
        .catch(() => {
          volumeSynced = true;
          for (const el of boundMediaElements) applyVolumeToElement(el);
          return { ...volumeState, effectiveVolume: computeEffectiveVolume(volumeState) };
        })
        .finally(() => {
          volumeSyncPromise = null;
        });
    }
    return volumeSyncPromise;
  }

  function dispatchEvent(eventName, payload) {
    const handlers = eventListeners.get(eventName);
    if (!handlers || handlers.size === 0) return;
    for (const handler of Array.from(handlers)) {
      try {
        handler(payload);
      } catch (err) {
        console.error(`[PhoneSDK] 事件处理器 ${eventName} 执行异常:`, err);
      }
    }
  }

  function postToHost(message, targetWin) {
    if (typeof window === 'undefined') return;
    const hostWin = targetWin || (window.parent && window.parent !== window ? window.parent : window);
    hostWin.postMessage(message, targetOrigin);
  }

  function armRequestTimer(id, entry, phase = 'executing') {
    clearTimeout(entry.timer);
    entry.phase = phase;
    const waiting = phase !== 'executing';
    entry.timer = setTimeout(() => {
      if (pending.get(id) !== entry) return;
      pending.delete(id);
      const error = new Error(waiting
        ? '本次操作已超过等待确认时间，请重新操作。'
        : `RPC 调用超时: ${entry.method}`);
      error.code = waiting ? 'AUTHORIZATION_TIMEOUT' : 'TIMEOUT';
      entry.reject(error);
    }, waiting ? USER_WAIT_TIMEOUT_MS : timeoutMs);
  }

  function handleMessage(event) {
    const data = event?.data;
    if (!data || typeof data !== 'object' || data.channel !== CHANNEL) {
      return;
    }

    if (data.type === 'progress' && data.id && event.source === window.parent) {
      const entry = pending.get(data.id);
      if (entry && data.phase !== entry.phase &&
          ['executing', 'awaiting_permission', 'awaiting_draft'].includes(data.phase)) {
        armRequestTimer(data.id, entry, data.phase);
      }
      return;
    }

    if (data.type === 'response' && data.id) {
      const entry = pending.get(data.id);
      if (!entry) return;
      pending.delete(data.id);
      clearTimeout(entry.timer);
      if (data.ok) {
        entry.resolve(data.result);
      } else {
        const errInfo = data.error || {};
        const err = new Error(errInfo.message || 'RPC 调用失败');
        err.code = errInfo.code || 'INTERNAL_ERROR';
        if (errInfo.permissionId) err.permissionId = errInfo.permissionId;
        err.details = errInfo;
        entry.reject(err);
      }
      return;
    }

    if (data.type === 'event' && data.event) {
      if (data.event === 'heartbeatPing') {
        postToHost(
          {
            channel: CHANNEL,
            type: 'event',
            event: 'heartbeatPong',
            appId: context.appId,
            instanceToken: context.instanceToken,
            payload: {
              ts: data.payload?.ts ?? Date.now(),
              pongTs: Date.now(),
            },
          },
          event.source
        );
      } else if (data.event === 'volumeChanged' && data.payload) {
        syncVolumeState(data.payload);
      } else if (data.event === 'flushRequest') {
        const requestId = data.payload?.requestId || null;
        const reason = data.payload?.reason || 'close';
        dispatchEvent(data.event, data.payload);
        Promise.allSettled(
          Array.from(beforeCloseHandlers).map((fn) => Promise.resolve().then(() => fn({ reason })))
        ).then((settled) => {
          let ok = true;
          let error = '';
          let canExport = false;
          for (const item of settled) {
            if (item.status === 'rejected') {
              ok = false;
              error = item.reason?.message || String(item.reason || '保存失败');
              break;
            }
            const val = item.value;
            if (val === false || (val && typeof val === 'object' && val.ok === false)) {
              ok = false;
              error = (val && typeof val === 'object' && val.error) ? String(val.error) : '未保存内容写入失败';
              if (val && typeof val === 'object' && val.canExport) canExport = true;
              break;
            }
          }
          postToHost(
            {
              channel: CHANNEL,
              type: 'event',
              event: 'flushAck',
              appId: context.appId,
              instanceToken: context.instanceToken,
              payload: { requestId, ok, error, canExport },
            },
            event.source
          );
        });
        return;
      }
      dispatchEvent(data.event, data.payload);
    }
  }

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('message', handleMessage);
    if (context.appId) {
      void syncVolume().catch(() => {});
    }
  }

  function rpcCall(method, params = {}) {
    if (typeof window === 'undefined') {
      const err = new Error('PhoneSDK 只能在浏览器环境中通过 postMessage 调用');
      err.code = 'DSH_UNAVAILABLE';
      return Promise.reject(err);
    }
    const id = `req_${Date.now()}_${++reqCounter}`;
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, method, timer: null, phase: null };
      pending.set(id, entry);
      armRequestTimer(id, entry);

      postToHost({
        channel: CHANNEL,
        type: 'request',
        id,
        appId: context.appId,
        instanceToken: context.instanceToken,
        method,
        params,
      });
    });
  }

  const sdk = {
    version: '0.1.0',

    _configure(options = {}) {
      if (typeof options.appId === 'string') context.appId = options.appId;
      if (typeof options.instanceToken === 'string') context.instanceToken = options.instanceToken;
      if (typeof options.targetOrigin === 'string') targetOrigin = options.targetOrigin;
      if (typeof options.timeoutMs === 'number' && options.timeoutMs > 0) timeoutMs = options.timeoutMs;
    },

    _handleMessage: handleMessage,

    ui: {
      setTitle(title) {
        return rpcCall('ui.setTitle', { title });
      },
      requestWindowMode(mode) {
        return rpcCall('ui.requestWindowMode', { mode });
      },
      setFullscreen(enabled) {
        return rpcCall('ui.setFullscreen', { enabled: Boolean(enabled) });
      },
      openPipVideo({ src, title, subtitle, currentTime, playbackRate, paused, muted } = {}) {
        return rpcCall('ui.openPipVideo', {
          src,
          title,
          subtitle,
          currentTime,
          playbackRate,
          paused,
          muted,
        });
      },
      updatePipVideo(patch = {}) {
        return rpcCall('ui.updatePipVideo', patch);
      },
      closePipVideo() {
        return rpcCall('ui.closePipVideo', {});
      },
    },

    storage: {
      async get(key) {
        const snapshot = await rpcCall('storage.get', { key, withMigrationRevision: true });
        if (snapshot && Object.hasOwn(snapshot, 'migrationRevision')) {
          storageMigrationRevisions.set(key, snapshot.migrationRevision);
          return snapshot.value;
        }
        return snapshot;
      },
      set(key, value) {
        return rpcCall('storage.set', { key, value, migrationRevision: storageMigrationRevisions.get(key) });
      },
      remove(key) {
        return rpcCall('storage.remove', { key, migrationRevision: storageMigrationRevisions.get(key) });
      },
      listKeys() {
        return rpcCall('storage.listKeys', {});
      },
      listFiles(relDir = '') {
        return rpcCall('storage.listFiles', { relDir });
      },
      writeFile(relPath, contentBase64OrText, options = {}) {
        const encoding = typeof options === 'string' ? options : (options?.encoding || 'utf8');
        return rpcCall('storage.writeFile', { relPath, content: contentBase64OrText, encoding });
      },
      readFile(relPath, options = {}) {
        const encoding = typeof options === 'string' ? options : (options?.encoding || 'utf8');
        return rpcCall('storage.readFile', { relPath, encoding });
      },
      deleteFile(relPath) {
        return rpcCall('storage.deleteFile', { relPath });
      },
    },

    device: {
      getAppearance() {
        return rpcCall('device.getAppearance', {});
      },
      getBasicState() {
        return rpcCall('device.getBasicState', {});
      },
    },

    lifecycle: {
      setBackgroundKeepAlive(enabled) {
        return rpcCall('lifecycle.setBackgroundKeepAlive', { enabled: Boolean(enabled) });
      },
      scheduleAlarm({ id, delayMs, payload } = {}) {
        return rpcCall('lifecycle.scheduleAlarm', { id, delayMs, payload });
      },
      playSound(presetOrUrl) {
        return rpcCall('lifecycle.playSound', { target: presetOrUrl });
      },
      notify({ title, body } = {}) {
        return rpcCall('lifecycle.notify', { title, body });
      },
      onBeforeClose(handler) {
        if (typeof handler !== 'function') {
          throw new TypeError('onBeforeClose 需要传入函数');
        }
        beforeCloseHandlers.add(handler);
        return () => beforeCloseHandlers.delete(handler);
      },
      notifyReady() {
        postToHost({
          channel: CHANNEL,
          type: 'event',
          event: 'appReady',
          appId: context.appId,
          instanceToken: context.instanceToken,
          payload: { ts: Date.now() },
        });
      },
    },

    net: {
      request({ url, method = 'GET', headers, body } = {}) {
        return rpcCall('net.request', { url, method, headers, body });
      },
      getMediaProxyUrl(targetUrl) {
        return rpcCall('net.getMediaProxyUrl', { url: targetUrl });
      },
      openExternal(url) {
        return rpcCall('net.openExternal', { url });
      },
    },

    clipboard: {
      writeText(text) {
        return rpcCall('clipboard.writeText', { text });
      },
      readText() {
        return rpcCall('clipboard.readText', {});
      },
    },

    files: {
      async pickSingle({ accept } = {}) {
        const picked = await rpcCall('files.pickSingle', { accept });
        if (!picked) return null;
        return {
          ...picked,
          async text() {
            if (typeof picked.textContent === 'string') return picked.textContent;
            if (typeof picked.contentBase64 === 'string') {
              return new TextDecoder().decode(base64ToUint8Array(picked.contentBase64));
            }
            return rpcCall('files.readPickedText', { handle: picked.handle });
          },
          async arrayBuffer() {
            if (typeof picked.contentBase64 === 'string') {
              return base64ToUint8Array(picked.contentBase64).buffer;
            }
            const res = await rpcCall('files.readPickedBase64', { handle: picked.handle });
            return base64ToUint8Array(res?.contentBase64 || '').buffer;
          },
        };
      },
      saveSingle({ suggestedName, content, encoding = 'utf8' } = {}) {
        return rpcCall('files.saveSingle', { suggestedName, content, encoding });
      },
    },

    apps: {
      launch(targetAppId, payload) {
        return rpcCall('apps.launch', { targetAppId, payload });
      },
      sendData(targetAppId, data) {
        return rpcCall('apps.sendData', { targetAppId, data });
      },
    },

    dsh: {
      getAssistantStatus() {
        return rpcCall('dsh.getAssistantStatus', {});
      },
      fillInput(text) {
        return rpcCall('dsh.fillInput', { text });
      },
      registerQuickButton({ id, label, icon } = {}) {
        return rpcCall('dsh.registerQuickButton', { id, label, icon });
      },
      sendMessage(text) {
        return rpcCall('dsh.sendMessage', { text });
      },
      callLlmSilent({ prompt, system } = {}) {
        return rpcCall('dsh.callLlmSilent', { prompt, system });
      },
      registerTool(toolSchema) {
        return rpcCall('dsh.registerTool', { toolSchema });
      },
      readChats(query = {}) {
        return rpcCall('dsh.readChats', { query });
      },
      modifyChats(op) {
        return rpcCall('dsh.modifyChats', { op });
      },
      readMemory(query = {}) {
        return rpcCall('dsh.readMemory', { query });
      },
      getGlobalConfig() {
        return rpcCall('dsh.getGlobalConfig', {});
      },
      setGlobalConfig(patch) {
        return rpcCall('dsh.setGlobalConfig', { patch });
      },
    },

    tools: {
      runMedia({ action, input, options, outputName } = {}) {
        return rpcCall('tools.runMedia', { action, input, options, outputName });
      },
    },

    backend: {
      fetch(subPath, init = {}) {
        return rpcCall('backend.fetch', { subPath, init });
      },
    },

    audio: {
      bindMediaElement(audioOrVideoEl) {
        if (!audioOrVideoEl) {
          throw new Error('bindMediaElement 需要传入 audio 或 video DOM 元素');
        }
        boundMediaElements.add(audioOrVideoEl);
        attachMediaPlaybackListeners(audioOrVideoEl);
        applyVolumeToElement(audioOrVideoEl);
        return () => {
          boundMediaElements.delete(audioOrVideoEl);
        };
      },
      getEffectiveVolume() {
        return computeEffectiveVolume(volumeState);
      },
      getVolumeState() {
        return { ...volumeState, effectiveVolume: computeEffectiveVolume(volumeState) };
      },
      syncVolume,
      _syncVolumeState: syncVolumeState,
    },

    events: {
      on(eventName, handler) {
        if (typeof handler !== 'function') {
          throw new TypeError('events.on 的 handler 必须是函数');
        }
        let set = eventListeners.get(eventName);
        if (!set) {
          set = new Set();
          eventListeners.set(eventName, set);
        }
        set.add(handler);
        return () => {
          set.delete(handler);
        };
      },
      off(eventName, handler) {
        const set = eventListeners.get(eventName);
        if (set) set.delete(handler);
      },
    },
  };

  return sdk;
}

const PhoneSDK = createSdkInstance();

if (globalScope) {
  globalScope.PhoneSDK = PhoneSDK;
}
})(typeof window !== 'undefined' ? window : globalThis);
