/**
 * 多任务与生命周期管理：隔离 iframe（动态同步 hardware.* allow）、后台保活 LRU 淘汰（优先留出声应用）、
 * 最近任务抽屉、5 秒 heartbeatPing 心跳检测与跨应用数据暂存投递。
 */

const HEARTBEAT_INTERVAL_MS = 5000;
const HEARTBEAT_MISS_THRESHOLD = 3;

function createInstanceToken() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `tok_${crypto.randomUUID().replaceAll('-', '')}`;
  }
  return `tok_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function buildIframeAllowList(app) {
  const perms = app?.permissions?.permissions || {};
  const features = [];
  if (perms['hardware.mic'] === 'allow') features.push('microphone');
  if (perms['hardware.camera'] === 'allow') features.push('camera');
  if (perms['hardware.screenCapture'] === 'allow') features.push('display-capture');
  if (perms['hardware.location'] === 'allow') features.push('geolocation');
  return features.join('; ');
}

export function createTaskManager({
  stageHostEl,
  bgPoolEl,
  drawerEl,
  drawerListEl,
  api,
  rpcHost,
  getAppById,
  getConfig,
  onActiveAppChanged,
  onTaskListChanged,
  onUnresponsiveChanged,
} = {}) {
  const tasks = new Map(); // appId -> taskRecord
  const pendingAppData = new Map(); // targetAppId -> Array<{ fromAppId, data, ts }>
  let activeAppId = null;
  let drawerOpen = false;
  if (drawerEl) {
    drawerEl.classList.remove('hidden');
    drawerEl.dataset.open = 'false';
  }

  function syncIframeAllow(appId) {
    const task = tasks.get(appId);
    const app = getAppById?.(appId);
    if (!task || !app) return;
    const allowStr = buildIframeAllowList(app);
    if (allowStr) {
      task.iframeEl.setAttribute('allow', allowStr);
    } else {
      task.iframeEl.removeAttribute('allow');
    }
  }

  function flushPendingData(appId) {
    const queue = pendingAppData.get(appId);
    if (!queue || queue.length === 0) return;
    const task = tasks.get(appId);
    if (!task) return;
    pendingAppData.delete(appId);
    for (const item of queue) {
      rpcHost?.pushEvent?.(appId, 'appDataReceived', {
        fromAppId: item.fromAppId,
        data: item.data,
      });
    }
  }

  function emitTaskChanges() {
    if (drawerOpen) renderDrawer();
    onTaskListChanged?.(getRunningTasks());
  }

  function enforceBackgroundLimit() {
    const cfg = getConfig?.() || {};
    const maxBg = Math.max(0, Number.isInteger(cfg.maxBackgroundApps) ? cfg.maxBackgroundApps : 3);
    const bgTasks = Array.from(tasks.values()).filter((t) => t.appId !== activeAppId);
    if (bgTasks.length <= maxBg) return;

    // 优先保留正在出声的应用，其次保留明确开启后台保活的应用，再按 LRU 淘汰最久未用的
    bgTasks.sort((a, b) => {
      const audioDiff = Number(a.audioPlaying) - Number(b.audioPlaying);
      if (audioDiff !== 0) return audioDiff;
      const keepDiff = Number(a.backgroundKeepAlive) - Number(b.backgroundKeepAlive);
      if (keepDiff !== 0) return keepDiff;
      return a.lastActiveAt - b.lastActiveAt;
    });

    const excess = bgTasks.length - maxBg;
    for (let i = 0; i < excess; i += 1) {
      closeApp(bgTasks[i].appId);
    }
  }

  function moveTaskToBackground(appId) {
    const task = tasks.get(appId);
    if (!task) return;
    task.iframeEl.classList.add('is-background');
  }

  function moveTaskToForeground(appId) {
    const task = tasks.get(appId);
    if (!task || !stageHostEl) return;
    if (task.iframeEl.parentElement !== stageHostEl) {
      stageHostEl.appendChild(task.iframeEl);
    }
    task.iframeEl.classList.remove('is-background');
  }

  function createTaskIframe(app, instanceToken, payload) {
    const entry = String(app.manifest?.entry || 'index.html').replace(/^\/+/, '');
    const iframe = document.createElement('iframe');
    iframe.className = 'app-iframe';
    iframe.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-downloads allow-modals');
    const allowStr = buildIframeAllowList(app);
    if (allowStr) {
      iframe.setAttribute('allow', allowStr);
    }
    iframe.title = app.manifest?.name || app.id;
    const base = api?.baseUrl || '';
    iframe.src = `${base}/app-runtime/${encodeURIComponent(app.id)}/${entry}?instanceToken=${encodeURIComponent(instanceToken)}`;

    iframe.addEventListener('load', () => {
      const appObj = getAppById?.(app.id);
      const cfg = getConfig?.() || {};
      rpcHost?.pushEvent?.(app.id, 'themeChanged', {
        theme: cfg.theme || 'light',
        lang: cfg.lang || 'zh-CN',
      });
      if (payload !== undefined) {
        rpcHost?.pushEvent?.(app.id, 'appDataReceived', {
          fromAppId: 'shell',
          data: payload,
        });
      }
      flushPendingData(app.id);
      if (appObj) {
        syncIframeAllow(app.id);
      }
    });

    return iframe;
  }

  function openApp(appId, { background = false, payload } = {}) {
    const app = getAppById?.(appId);
    if (!app) return null;

    let task = tasks.get(appId);
    if (!task) {
      const instanceToken = createInstanceToken();
      const iframeEl = createTaskIframe(app, instanceToken, payload);
      task = {
        appId,
        instanceToken,
        iframeEl,
        title: app.manifest?.name || appId,
        lastActiveAt: Date.now(),
        backgroundKeepAlive: app.permissions?.permissions?.['lifecycle.background'] === 'allow',
        audioPlaying: false,
        unresponsive: false,
        missedHeartbeats: 0,
        lastPingTs: 0,
        lastPongTs: Date.now(),
      };
      tasks.set(appId, task);
      rpcHost?.attachApp?.(appId, iframeEl, instanceToken);
      if (stageHostEl) {
        stageHostEl.appendChild(iframeEl);
      }
      if (background) {
        moveTaskToBackground(appId);
      }
    } else {
      task.lastActiveAt = Date.now();
      if (payload !== undefined) {
        rpcHost?.pushEvent?.(appId, 'appDataReceived', { fromAppId: 'shell', data: payload });
      }
      flushPendingData(appId);
    }

    if (!background) {
      if (activeAppId && activeAppId !== appId) {
        moveTaskToBackground(activeAppId);
      }
      activeAppId = appId;
      moveTaskToForeground(appId);
      enforceBackgroundLimit();
      onActiveAppChanged?.(app, task);
    } else {
      enforceBackgroundLimit();
    }

    emitTaskChanges();
    return task;
  }

  function minimizeToHome() {
    if (activeAppId) {
      const prevId = activeAppId;
      const task = tasks.get(prevId);
      if (task) {
        task.lastActiveAt = Date.now();
      }
      moveTaskToBackground(prevId);
      activeAppId = null;
      enforceBackgroundLimit();
      onActiveAppChanged?.(null, null);
      emitTaskChanges();
    }
  }

  function closeApp(appId) {
    const task = tasks.get(appId);
    if (!task) return;
    tasks.delete(appId);
    rpcHost?.detachApp?.(appId);
    task.iframeEl.remove();

    if (activeAppId === appId) {
      activeAppId = null;
      onActiveAppChanged?.(null, null);
    }
    emitTaskChanges();
  }

  async function forceKillApp(appId) {
    closeApp(appId);
    try {
      if (api?.killApp) {
        await api.killApp(appId);
      } else {
        await api?.killBackend?.(appId);
      }
    } catch {
      // 无本地后台或未挂载监控服务时忽略 501/404
    }
  }

  function clearAllTasks() {
    for (const appId of Array.from(tasks.keys())) {
      closeApp(appId);
    }
  }

  function setAppTitle(appId, title) {
    const task = tasks.get(appId);
    if (!task) return;
    task.title = String(title || task.title);
    if (activeAppId === appId) {
      onActiveAppChanged?.(getAppById?.(appId), task);
    }
    if (drawerOpen) renderDrawer();
  }

  function setBackgroundKeepAlive(appId, enabled) {
    const task = tasks.get(appId);
    if (!task) return;
    task.backgroundKeepAlive = Boolean(enabled);
    emitTaskChanges();
  }

  function setAppAudioState(appId, playing) {
    const task = tasks.get(appId);
    if (!task) return;
    task.audioPlaying = Boolean(playing);
    emitTaskChanges();
  }

  function enqueueAppData(fromAppId, targetAppId, data) {
    const task = tasks.get(targetAppId);
    if (task) {
      rpcHost?.pushEvent?.(targetAppId, 'appDataReceived', { fromAppId, data });
      return { delivered: true, queued: false };
    }
    if (!pendingAppData.has(targetAppId)) {
      pendingAppData.set(targetAppId, []);
    }
    pendingAppData.get(targetAppId).push({ fromAppId, data, ts: Date.now() });
    return { delivered: false, queued: true };
  }

  function onHeartbeatPong(appId, payload) {
    const task = tasks.get(appId);
    if (!task) return;
    const wasUnresponsive = task.unresponsive;
    task.missedHeartbeats = 0;
    task.unresponsive = false;
    task.lastPongTs = payload?.pongTs || Date.now();
    api?.reportHeartbeat?.(appId, task.lastPongTs).catch(() => {});
    if (wasUnresponsive) {
      onUnresponsiveChanged?.(appId, false);
      emitTaskChanges();
    }
  }

  const heartbeatTimer = setInterval(() => {
    const now = Date.now();
    let changed = false;
    for (const [appId, task] of tasks.entries()) {
      task.lastPingTs = now;
      task.missedHeartbeats += 1;
      rpcHost?.pushEvent?.(appId, 'heartbeatPing', { ts: now });
      if (task.missedHeartbeats >= HEARTBEAT_MISS_THRESHOLD && !task.unresponsive) {
        task.unresponsive = true;
        changed = true;
        onUnresponsiveChanged?.(appId, true);
      }
    }
    if (changed) {
      emitTaskChanges();
    }
  }, HEARTBEAT_INTERVAL_MS);

  function getRunningTasks() {
    return Array.from(tasks.values())
      .map((t) => ({
        appId: t.appId,
        title: t.title,
        active: t.appId === activeAppId,
        backgroundKeepAlive: t.backgroundKeepAlive,
        audioPlaying: t.audioPlaying,
        unresponsive: t.unresponsive,
        lastActiveAt: t.lastActiveAt,
      }))
      .sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  function renderDrawer() {
    if (!drawerListEl) return;
    drawerListEl.innerHTML = '';
    const running = getRunningTasks();

    if (running.length === 0) {
      const empty = document.createElement('div');
      empty.style.cssText = 'text-align:center;color:var(--text-muted);padding:32px 12px;font-size:13px;';
      empty.textContent = '当前没有运行中的应用';
      drawerListEl.appendChild(empty);
      return;
    }

    for (const item of running) {
      const app = getAppById?.(item.appId);
      const card = document.createElement('div');
      card.className = `recent-task-item${item.active ? ' is-active-task' : ''}`;

      const info = document.createElement('div');
      info.className = 'recent-task-info';
      info.addEventListener('click', () => {
        setDrawerOpen(false);
        openApp(item.appId);
      });

      const title = document.createElement('div');
      title.className = 'recent-task-title';
      title.textContent = app?.manifest?.name || item.title || item.appId;

      const tags = document.createElement('div');
      tags.className = 'recent-task-tags';
      const statusTag = document.createElement('span');
      statusTag.className = `tag-badge ${item.active ? 'is-blue' : 'is-green'}`;
      statusTag.textContent = item.active ? '当前前台' : '后台保活';
      tags.appendChild(statusTag);

      if (item.audioPlaying) {
        const audioTag = document.createElement('span');
        audioTag.className = 'tag-badge is-blue';
        audioTag.textContent = '正在出声';
        tags.appendChild(audioTag);
      }

      if (item.unresponsive) {
        const deadTag = document.createElement('span');
        deadTag.className = 'tag-badge is-red';
        deadTag.textContent = '页面无响应';
        tags.appendChild(deadTag);
      }

      info.append(title, tags);

      const actions = document.createElement('div');
      actions.style.cssText = 'display:flex;gap:6px;flex-shrink:0;';

      if (item.unresponsive) {
        const killBtn = document.createElement('button');
        killBtn.type = 'button';
        killBtn.className = 'btn-danger btn-sm';
        killBtn.textContent = '强杀';
        killBtn.addEventListener('click', () => forceKillApp(item.appId));
        actions.appendChild(killBtn);
      }

      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'btn-secondary btn-sm';
      closeBtn.textContent = '关闭';
      closeBtn.addEventListener('click', () => closeApp(item.appId));
      actions.appendChild(closeBtn);

      card.append(info, actions);
      drawerListEl.appendChild(card);
    }
  }

  function setDrawerOpen(next) {
    drawerOpen = Boolean(next);
    if (drawerEl) {
      drawerEl.classList.remove('hidden');
      drawerEl.dataset.open = drawerOpen ? 'true' : 'false';
    }
    if (drawerOpen) {
      renderDrawer();
    }
  }

  function runAutostart(apps = []) {
    const cfg = getConfig?.() || {};
    const maxBg = Math.max(0, Number.isInteger(cfg.maxBackgroundApps) ? cfg.maxBackgroundApps : 3);
    if (maxBg <= 0) return;
    let started = 0;
    for (const app of apps) {
      if (started >= maxBg) break;
      if (app?.permissions?.permissions?.['lifecycle.autostart'] === 'allow') {
        openApp(app.id, { background: true });
        started += 1;
      }
    }
  }

  return {
    openApp,
    minimizeToHome,
    closeApp,
    forceKillApp,
    clearAllTasks,
    setAppTitle,
    setBackgroundKeepAlive,
    setAppAudioState,
    syncIframeAllow,
    enqueueAppData,
    onHeartbeatPong,
    getRunningTasks,
    getRunningAppIds: () => Array.from(tasks.keys()),
    getActiveAppId: () => activeAppId,
    getTask: (appId) => tasks.get(appId) || null,
    setDrawerOpen,
    toggleDrawer: () => setDrawerOpen(!drawerOpen),
    runAutostart,
    destroy() {
      clearInterval(heartbeatTimer);
      clearAllTasks();
    },
  };
}
