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
  getVolumeState,
  onActiveAppChanged,
  onTaskListChanged,
  onUnresponsiveChanged,
  onAppClosed,
  confirmUnsavedClose,
  onFlushWarning,
} = {}) {
  const tasks = new Map(); // appId -> taskRecord
  const pendingAppData = new Map(); // targetAppId -> Array<{ fromAppId, data, ts }>
  const migrationLocks = new Set();
  const pendingReopen = new Map(); // appId -> options queued while closing
  let activeAppId = null;
  let drawerOpen = false;
  let shellVisible = true;
  let viewMode = 'desktop'; // 'desktop' | 'app' | 'settings'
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
    const bgTasks = Array.from(tasks.values()).filter((t) => t.appId !== activeAppId && !migrationLocks.has(t.appId));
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
      const victimId = bgTasks[i].appId;
      void (async () => {
        const res = await rpcHost?.requestFlush?.(victimId, { reason: 'evict', timeoutMs: 1200 }).catch(() => ({ ok: false, error: '保存超时' }));
        if (res?.ok === false) {
          onFlushWarning?.(victimId, res);
          return;
        }
        await closeApp(victimId, { skipFlush: true, force: true });
      })();
    }
  }

  function isTaskInBackground(appId) {
    return !shellVisible || viewMode !== 'app' || appId !== activeAppId;
  }

  function isBackgroundAllowed(appId) {
    if (typeof rpcHost?.isPermissionEffective === 'function') {
      return Boolean(rpcHost.isPermissionEffective(appId, 'lifecycle.background'));
    }
    const app = getAppById?.(appId);
    return app?.permissions?.permissions?.['lifecycle.background'] === 'allow';
  }

  function syncTaskBackgroundEvent(appId, { force = false, flushReason = 'background' } = {}) {
    const task = tasks.get(appId);
    if (!task || task.closing) return;
    const inBg = isTaskInBackground(appId);
    const bgAllowed = isBackgroundAllowed(appId);
    const effectiveKeepAlive = Boolean(task.backgroundKeepAlive && bgAllowed);
    const prev = task.lastBgEvent;
    if (!force && prev && prev.background === inBg && prev.keepAlive === effectiveKeepAlive) {
      return;
    }
    task.lastBgEvent = { background: inBg, keepAlive: effectiveKeepAlive };
    if (inBg && !effectiveKeepAlive) {
      task.audioPlaying = false;
      void rpcHost?.requestFlush?.(appId, { reason: flushReason, timeoutMs: 450 });
    }
    rpcHost?.pushEvent?.(appId, 'backgroundStateChanged', {
      background: inBg,
      inBackground: inBg,
      keepAlive: effectiveKeepAlive,
    });
  }

  function reconcileAllBackgroundStates() {
    for (const appId of tasks.keys()) {
      syncTaskBackgroundEvent(appId);
    }
  }

  function setShellVisibility(visible) {
    const next = Boolean(visible);
    if (shellVisible === next) return;
    shellVisible = next;
    reconcileAllBackgroundStates();
    emitTaskChanges();
  }

  function setViewMode(nextView) {
    const normalized = nextView === 'app' || nextView === 'settings' ? nextView : 'desktop';
    if (viewMode === normalized) return;
    viewMode = normalized;
    reconcileAllBackgroundStates();
  }

  function moveTaskToBackground(appId) {
    const task = tasks.get(appId);
    if (!task) return;
    task.iframeEl.classList.add('is-background');
    syncTaskBackgroundEvent(appId, { force: true, flushReason: 'background' });
  }

  function moveTaskToForeground(appId) {
    const task = tasks.get(appId);
    if (!task || !stageHostEl) return;
    if (task.iframeEl.parentElement !== stageHostEl) {
      stageHostEl.appendChild(task.iframeEl);
    }
    task.iframeEl.classList.remove('is-background');
    syncTaskBackgroundEvent(appId, { force: true });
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
    const cacheBust = encodeURIComponent(app.updatedAt || app.manifest?.version || '1');
    iframe.src = `${base}/app-runtime/${encodeURIComponent(app.id)}/${entry}?instanceToken=${encodeURIComponent(instanceToken)}&v=${cacheBust}`;

    iframe.addEventListener('load', () => {
      const appObj = getAppById?.(app.id);
      const cfg = getConfig?.() || {};
      const task = tasks.get(app.id);
      rpcHost?.pushEvent?.(app.id, 'themeChanged', {
        theme: cfg.theme || 'light',
        lang: cfg.lang || 'zh-CN',
      });
      if (typeof getVolumeState === 'function') {
        const vol = getVolumeState(app.id);
        if (vol) {
          rpcHost?.pushEvent?.(app.id, 'volumeChanged', vol);
        }
      }
      const bgAllowed = isBackgroundAllowed(app.id);
      const inBg = isTaskInBackground(app.id);
      rpcHost?.pushEvent?.(app.id, 'backgroundStateChanged', {
        background: inBg,
        inBackground: inBg,
        keepAlive: Boolean(task?.backgroundKeepAlive && bgAllowed),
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

  function openApp(appId, { background = false, payload, quickAction = null } = {}) {
    if (migrationLocks.has(appId)) {
      if (!background) onFlushWarning?.(appId, { error: '正在迁移数据，请迁完后重新打开' });
      return null;
    }
    const app = getAppById?.(appId);
    if (!app) return null;

    let task = tasks.get(appId);
    if (task?.closing) {
      const prevPending = pendingReopen.get(appId);
      const quickActions = prevPending?.quickActions ? [...prevPending.quickActions] : [];
      if (quickAction) quickActions.push(quickAction);
      pendingReopen.set(appId, {
        background,
        payload: payload !== undefined ? payload : prevPending?.payload,
        quickActions,
      });
      return null;
    }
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
        closing: false,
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
      viewMode = 'app';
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

  async function closeApp(appId, { skipFlush = false, force = false, reason = 'close', protectUnsaved = false } = {}) {
    const task = tasks.get(appId);
    if (!task || task.closing) return { closed: !task, blocked: Boolean(task?.closing) };
    task.closing = true;

    if (!skipFlush && !force) {
      const flushRes = await rpcHost?.requestFlush?.(appId, { reason, timeoutMs: 2500 })
        .catch((err) => ({ ok: false, status: 'failed', error: err?.message || '保存失败' }));
      if (flushRes && flushRes.ok === false) {
        if (protectUnsaved) {
          task.closing = false;
          return { closed: false, blocked: true, flushRes };
        }
        if (typeof confirmUnsavedClose === 'function') {
          const app = getAppById?.(appId);
          setDrawerOpen(false);
          // 切回前台让用户看到未保存内容或手动导出（即使 activeAppId 已指向当前应用，也可能正处于设置页或最近任务抽屉）
          if (activeAppId !== appId) {
            if (activeAppId && tasks.has(activeAppId)) {
              moveTaskToBackground(activeAppId);
            }
            activeAppId = appId;
          }
          viewMode = 'app';
          moveTaskToForeground(appId);
          emitTaskChanges();
          onActiveAppChanged?.(app, task);
          const choice = await confirmUnsavedClose({ appId, app, flushRes, reason });
          task.closing = false;
          if (choice === 'retry') {
            return closeApp(appId, { skipFlush: false, force: false, reason });
          }
          if (choice === 'discard') {
            return closeApp(appId, { skipFlush: true, force: true, reason });
          }
          setDrawerOpen(false);
          viewMode = 'app';
          moveTaskToForeground(appId);
          onActiveAppChanged?.(app, task);
        } else {
          task.closing = false;
        }
        return { closed: false, blocked: true, flushRes };
      }
    }

    task.iframeEl.classList.add('is-background');

    if (activeAppId === appId) {
      activeAppId = null;
      onActiveAppChanged?.(null, null);
    }

    tasks.delete(appId);
    rpcHost?.detachApp?.(appId, task.instanceToken);
    task.iframeEl.remove();
    api?.untrackHeartbeat?.(appId).catch(() => {});
    onAppClosed?.(appId);
    emitTaskChanges();

    if (pendingReopen.has(appId)) {
      const reopenOpts = pendingReopen.get(appId);
      pendingReopen.delete(appId);
      openApp(appId, reopenOpts);
      if (Array.isArray(reopenOpts?.quickActions)) {
        for (const qa of reopenOpts.quickActions) {
          rpcHost?.enqueueQuickAction?.(appId, qa);
        }
      }
    }
    return { closed: true, blocked: false };
  }

  async function withMigrationAppsClosed(appIds, operation) {
    const targets = [...new Set(appIds)];
    if (targets.some((id) => migrationLocks.has(id))) {
      throw new Error('所选应用已有迁移进行中，请稍后重试');
    }
    for (const id of targets) migrationLocks.add(id);
    try {
      for (const appId of targets) {
        const result = await closeApp(appId, { reason: 'legacy-migration', protectUnsaved: true });
        if (!result.closed) {
          const name = getAppById?.(appId)?.manifest?.name || appId;
          throw new Error(`“${name}”仍未完成保存，未开始迁移；请回到应用处理未保存的数据后重试。`);
        }
      }
      return await operation();
    } finally {
      for (const id of targets) migrationLocks.delete(id);
    }
  }

  async function flushAllTasks(reason = 'flush') {
    const ids = Array.from(tasks.keys());
    if (ids.length === 0) return { ok: true, results: [] };
    const settled = await Promise.all(
      ids.map(async (id) => ({
        appId: id,
        ...(await (rpcHost?.requestFlush?.(id, { reason, timeoutMs: 1200 }) || Promise.resolve({ ok: true }))),
      }))
    );
    return {
      ok: settled.every((r) => r.ok !== false),
      results: settled,
    };
  }

  async function reloadApp(appId) {
    const existing = tasks.get(appId);
    if (!existing) return { reloaded: false };
    const wasActive = activeAppId === appId;
    const closeRes = await closeApp(appId, { reason: 'upgrade' });
    if (!closeRes?.closed) {
      return { reloaded: false, blocked: true };
    }
    openApp(appId, { background: !wasActive });
    return { reloaded: true };
  }

  async function forceKillApp(appId) {
    await closeApp(appId, { skipFlush: true, force: true, reason: 'kill' });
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

  async function clearAllTasks({ skipFlush = false, force = false, reason = 'clear' } = {}) {
    const blockedAppIds = [];
    for (const appId of Array.from(tasks.keys())) {
      const res = await closeApp(appId, { skipFlush, force, reason });
      if (!res?.closed) blockedAppIds.push(appId);
    }
    return {
      allClosed: blockedAppIds.length === 0,
      blockedAppIds,
    };
  }

  function setAppTitle(appId, title) {
    const task = tasks.get(appId);
    if (!task) return;
    task.title = String(title || task.title);
    if (activeAppId === appId && viewMode === 'app') {
      onActiveAppChanged?.(getAppById?.(appId), task);
    }
    if (drawerOpen) renderDrawer();
  }

  function setBackgroundKeepAlive(appId, enabled, { instanceToken = null } = {}) {
    const task = tasks.get(appId);
    if (!task) return { enabled: false };
    if (instanceToken && task.instanceToken !== instanceToken) {
      return { enabled: false };
    }
    const bgAllowed = isBackgroundAllowed(appId);
    task.backgroundKeepAlive = Boolean(enabled) && bgAllowed;
    syncTaskBackgroundEvent(appId, { force: true });
    emitTaskChanges();
    return { enabled: task.backgroundKeepAlive };
  }

  function syncPermissionChange(appId, changedPermMap = {}) {
    syncIframeAllow(appId);
    const task = tasks.get(appId);
    if (!task) return;
    if (Object.hasOwn(changedPermMap, 'lifecycle.background') && changedPermMap['lifecycle.background'] !== 'allow') {
      task.backgroundKeepAlive = false;
      syncTaskBackgroundEvent(appId, { force: true });
      emitTaskChanges();
    }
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
      const statusClass = item.active
        ? 'is-blue'
        : (item.backgroundKeepAlive ? 'is-green' : 'is-amber');
      statusTag.className = `tag-badge ${statusClass}`;
      statusTag.textContent = item.active
        ? '当前前台'
        : (item.backgroundKeepAlive ? '后台保活' : '后台待机');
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
    withMigrationAppsClosed,
    flushAllTasks,
    reloadApp,
    setAppTitle,
    setBackgroundKeepAlive,
    setShellVisibility,
    setViewMode,
    setAppAudioState,
    syncIframeAllow,
    syncPermissionChange,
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
      void clearAllTasks({ skipFlush: true });
    },
  };
}
