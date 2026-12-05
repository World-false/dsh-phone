/**
 * DSH 小手机前端主入口：装配窗口管理、桌面、多任务池、音量控制、悬浮小窗、权限弹窗与 RPC 网关。
 */

import { createApiClient } from './api-client.js';
import { createWindowManager } from './window-manager.js';
import { createDesktop } from './desktop.js';
import { createTaskManager } from './task-manager.js';
import { createVolumeMixer } from './volume-mixer.js';
import { createPipPlayer } from './pip-player.js';
import { openInstallModal, openRuntimePromptModal } from './permission-ui.js';
import { createSettingsView } from './settings-ui.js';
import { createRpcHost } from './rpc-host.js';

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function playFeedbackTone(volume = 0.5) {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.value = 660;
    gain.gain.value = Math.min(1, Math.max(0, volume)) * 0.25;
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.18);
    osc.onended = () => ctx.close().catch(() => {});
  } catch {
    // 忽略浏览器自动播放策略导致的音频受限
  }
}

async function bootstrap() {
  const api = createApiClient('');
  const searchParams = new URLSearchParams(window.location.search);
  const isEmbedded = searchParams.get('embedded') === '1';
  const isDshHost = searchParams.get('host') === 'dsh';

  const stageEl = document.getElementById('phone-stage');
  const frameEl = document.getElementById('phone-frame');
  const btnCollapseShellEl = document.getElementById('btn-collapse-shell');
  if (isEmbedded) {
    stageEl.classList.add('is-embedded');
    btnCollapseShellEl?.classList.remove('hidden');
  }
  if (isDshHost) {
    stageEl.classList.add('is-dsh-host');
  }

  const viewDesktopEl = document.getElementById('view-desktop');
  const viewAppEl = document.getElementById('view-app');
  const viewSettingsEl = document.getElementById('view-settings');
  const settingsContainerEl = document.getElementById('settings-container');
  const appHostEl = document.getElementById('app-iframe-host');
  const bgPoolEl = document.getElementById('app-bg-pool');
  const drawerEl = document.getElementById('recents-drawer');
  const drawerListEl = document.getElementById('recents-list');
  const volumePopoverEl = document.getElementById('volume-popover');
  const btnVolumeEl = document.getElementById('btn-volume');
  const btnThemeEl = document.getElementById('btn-theme');
  const btnSettingsEl = document.getElementById('btn-settings');
  const clockEl = document.getElementById('status-clock');
  const dshPillEl = document.getElementById('dsh-status-pill');
  const dshTextEl = document.getElementById('dsh-status-text');
  const appNavTitleEl = document.getElementById('app-nav-title');
  const unresponsiveBannerEl = document.getElementById('app-unresponsive-banner');
  const recentsCountEl = document.getElementById('recents-count');
  const toastHostEl = document.getElementById('shell-toast-host');

  const dockHomeEl = document.getElementById('dock-home');
  const dockRecentsEl = document.getElementById('dock-recents');
  const dockSettingsEl = document.getElementById('dock-settings');

  let catalog = { riskLevels: [], categories: [] };
  let storedTabletBackdrop = true;
  try {
    const rawTb = window.localStorage?.getItem('dsh-phone:tabletBackdrop');
    if (rawTb === 'false') storedTabletBackdrop = false;
  } catch {
    // 忽略存储受限
  }
  let config = {
    theme: 'light',
    lang: 'zh-CN',
    defaultWindowMode: 'mini',
    maxBackgroundApps: 3,
    masterVolume: 0.8,
    masterMuted: false,
    tabletBackdrop: storedTabletBackdrop,
  };
  let desktopLayout = { order: [], folders: [], categories: {}, recentApps: [] };
  let apps = [];
  let currentView = 'desktop';
  const activeAlarms = new Map();

  function showToast(message, isError = false) {
    const toast = document.createElement('div');
    toast.className = `shell-toast${isError ? ' is-error' : ''}`;
    toast.textContent = message;
    toastHostEl.appendChild(toast);
    setTimeout(() => {
      toast.classList.add('is-leaving');
      let removed = false;
      const cleanup = () => {
        if (removed) return;
        removed = true;
        toast.remove();
      };
      toast.addEventListener('transitionend', cleanup, { once: true });
      setTimeout(cleanup, 240);
    }, 2600);
  }

  function updateClock() {
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, '0');
    const mm = String(now.getMinutes()).padStart(2, '0');
    clockEl.textContent = `${hh}:${mm}`;
  }
  updateClock();
  setInterval(updateClock, 15000);

  function getAppById(appId) {
    return apps.find((a) => a.id === appId) || null;
  }

  function applyTheme(theme) {
    const resolved = theme === 'dark' ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', resolved);
    btnThemeEl.textContent = resolved === 'dark' ? '☀' : '◐';
    btnThemeEl.title = resolved === 'dark' ? '切换浅色模式' : '切换深色模式';
  }

  window.addEventListener('message', (event) => {
    const data = event?.data;
    if (data && data.type === 'dsh-phone:host-theme' && (data.theme === 'dark' || data.theme === 'light')) {
      config.theme = data.theme;
      applyTheme(data.theme);
    }
  });

  // Esc 逐层退出：弹窗/音量/最近任务抽屉 → 设置页 → 收起小手机
  window.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    const activeModalClose = document.querySelector('.perm-modal-backdrop:not(.is-closing) .perm-modal-close');
    if (activeModalClose) {
      activeModalClose.click();
      return;
    }
    if (btnVolumeEl && btnVolumeEl.classList.contains('is-active')) {
      btnVolumeEl.click();
      return;
    }
    if (drawerEl && !drawerEl.classList.contains('hidden') && drawerEl.classList.contains('is-open')) {
      drawerEl.classList.remove('is-open');
      drawerEl.classList.add('hidden');
      return;
    }
    const settingsView = document.getElementById('view-settings');
    if (settingsView && !settingsView.classList.contains('hidden')) {
      document.getElementById('btn-settings-close')?.click();
      return;
    }
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ type: 'dsh-phone:collapse' }, '*');
    }
  });

  function syncModeButtons(mode) {
    for (const btn of frameEl.querySelectorAll('.mode-btn[data-mode]')) {
      btn.classList.toggle('is-active', btn.dataset.mode === mode);
    }
  }

  function switchView(nextView) {
    currentView = nextView;
    viewDesktopEl.classList.toggle('hidden', nextView !== 'desktop');
    viewAppEl.classList.toggle('is-bg-stage', nextView !== 'app');
    viewSettingsEl.classList.toggle('hidden', nextView !== 'settings');
    dockHomeEl.classList.toggle('is-active', nextView === 'desktop');
    dockSettingsEl.classList.toggle('is-active', nextView === 'settings');
    if (nextView === 'desktop') {
      desktop.render();
    } else if (nextView === 'settings') {
      renderSettings();
    }
  }

  const windowManager = createWindowManager({
    frameEl,
    stageEl,
    api,
    isDshHost,
    onModeChange(mode, winState) {
      syncModeButtons(mode);
      notifyParentShellState(winState);
    },
    onResize(winState) {
      notifyParentShellState(winState);
    },
    onWindowStateSaved(appId, winState) {
      const app = getAppById(appId);
      if (app) {
        app.windowState = { ...(app.windowState || {}), ...winState };
      }
    },
  });

  // 延迟绑定 rpcHost 与 taskManager 间的相互引用
  let rpcHost = null;
  let taskManager = null;

  function notifyParentShellState(winState) {
    if (!isEmbedded || !window.parent || window.parent === window) return;
    const st = winState || windowManager?.getState?.() || { mode: 'mini', width: 280, height: 420 };
    try {
      window.parent.postMessage(
        {
          type: 'dsh-phone:shell-state',
          mode: st.mode,
          width: st.width,
          height: st.height,
          runningCount: taskManager?.getRunningTasks?.().length || 0,
        },
        '*'
      );
    } catch {
      // 忽略跨域或卸载期通信异常
    }
  }

  const pipPlayer = createPipPlayer({
    containerEl: frameEl,
    onJumpToApp(appId) {
      openApp(appId);
    },
  });

  const volumeMixer = createVolumeMixer({
    popoverEl: volumePopoverEl,
    triggerBtnEl: btnVolumeEl,
    api,
    rpcHost: {
      pushEvent(appId, eventName, data) {
        rpcHost?.pushEvent(appId, eventName, data);
      },
    },
    getApps: () => apps,
    getRunningAppIds: () => taskManager?.getRunningAppIds() || [],
    onVolumeApplied(appId, volState) {
      const pipAppId = pipPlayer.getActiveAppId();
      if (pipAppId && (!appId || appId === pipAppId)) {
        const effective = volumeMixer.getAppVolumeState(pipAppId);
        pipPlayer.setVolume(effective.effectiveVolume, effective.masterMuted || effective.appMuted);
      }
      if (appId && taskManager) {
        const eff = volState?.effectiveVolume ?? 0;
        if (eff > 0) {
          // 若音量为正，维持其已有声音标记
        }
      }
    },
  });

  function showConfirmModal({ title, message, confirmText = '确认' }) {
    return new Promise((resolve) => {
      const backdrop = document.createElement('div');
      backdrop.className = 'shell-modal-backdrop';
      backdrop.innerHTML = `
        <div class="shell-modal">
          <h3 class="shell-modal-title">${title}</h3>
          <div style="font-size:13px;color:var(--text-secondary);word-break:break-all;">${message}</div>
          <div class="shell-modal-actions">
            <button type="button" class="btn-secondary" data-act="cancel">取消</button>
            <button type="button" class="btn-primary" data-act="ok">${confirmText}</button>
          </div>
        </div>
      `;
      document.body.appendChild(backdrop);
      let settled = false;
      const finish = (val) => {
        if (settled) return;
        settled = true;
        backdrop.classList.add('is-closing');
        let removed = false;
        const cleanup = () => {
          if (removed) return;
          removed = true;
          backdrop.remove();
        };
        backdrop.addEventListener(
          'transitionend',
          (ev) => {
            if (ev.target === backdrop) cleanup();
          },
          { once: true }
        );
        setTimeout(cleanup, 260);
        resolve(val);
      };
      backdrop.querySelector('[data-act="cancel"]').addEventListener('click', () => finish(false));
      backdrop.querySelector('[data-act="ok"]').addEventListener('click', () => finish(true));
    });
  }

  function pickSingleFileFromBrowser(accept) {
    return new Promise((resolve) => {
      const input = document.createElement('input');
      input.type = 'file';
      if (accept) input.accept = accept;
      input.style.display = 'none';
      document.body.appendChild(input);
      let settled = false;
      const cleanup = () => input.remove();

      input.addEventListener('change', async () => {
        if (settled) return;
        settled = true;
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

      window.addEventListener(
        'focus',
        () => {
          setTimeout(() => {
            if (!settled && (!input.files || input.files.length === 0)) {
              settled = true;
              cleanup();
              resolve(null);
            }
          }, 300);
        },
        { once: true }
      );

      input.click();
    });
  }

  const rpcHandlers = {
    setTitle(appId, { title } = {}) {
      taskManager.setAppTitle(appId, title);
      return { title };
    },
    requestWindowMode(appId, { mode } = {}) {
      windowManager.setMode(mode, { persistForAppId: appId });
      return { mode: windowManager.getState().mode };
    },
    setFullscreen(_appId, { enabled } = {}) {
      windowManager.setFullscreen(Boolean(enabled));
      return { fullscreen: Boolean(enabled) };
    },
    openPipVideo(appId, { src, title, currentTime } = {}) {
      const vol = volumeMixer.getAppVolumeState(appId);
      return pipPlayer.open({
        appId,
        src,
        title,
        currentTime,
        effectiveVolume: vol.effectiveVolume,
        muted: vol.masterMuted || vol.appMuted,
      });
    },
    closePipVideo() {
      pipPlayer.close();
      return { closed: true };
    },
    getAppearance() {
      return { theme: config.theme || 'light', lang: config.lang || 'zh-CN' };
    },
    getBasicState() {
      const win = windowManager.getState();
      return {
        online: typeof navigator !== 'undefined' ? navigator.onLine : true,
        viewport: { width: win.width, height: win.height, mode: win.mode },
      };
    },
    setBackgroundKeepAlive(appId, { enabled } = {}) {
      taskManager.setBackgroundKeepAlive(appId, Boolean(enabled));
      return { enabled: Boolean(enabled) };
    },
    scheduleAlarm(appId, { id, delayMs = 1000, payload } = {}) {
      const alarmKey = `${appId}:${id || Date.now()}`;
      if (activeAlarms.has(alarmKey)) {
        clearTimeout(activeAlarms.get(alarmKey));
      }
      const ms = Math.max(50, Number(delayMs) || 1000);
      const timer = setTimeout(() => {
        activeAlarms.delete(alarmKey);
        if (!taskManager.getTask(appId)) {
          taskManager.openApp(appId, { background: true });
        }
        rpcHost.pushEvent(appId, 'alarmFired', { id, payload, firedAt: Date.now() });
        const app = getAppById(appId);
        showToast(`⏰ ${app?.manifest?.name || appId} 定时提醒触发`);
      }, ms);
      activeAlarms.set(alarmKey, timer);
      return { scheduled: true, id: alarmKey, delayMs: ms };
    },
    playSound(appId, { target } = {}) {
      const vol = volumeMixer.getAppVolumeState(appId);
      taskManager.setAppAudioState(appId, true);
      if (target && (String(target).startsWith('http') || String(target).startsWith('/') || String(target).startsWith('data:'))) {
        const audio = new Audio(target);
        audio.volume = vol.effectiveVolume;
        audio.muted = vol.masterMuted || vol.appMuted;
        audio.play().catch(() => {});
        audio.addEventListener('ended', () => taskManager.setAppAudioState(appId, false));
      } else {
        playFeedbackTone(vol.masterMuted || vol.appMuted ? 0 : vol.effectiveVolume);
        setTimeout(() => taskManager.setAppAudioState(appId, false), 400);
      }
      return { played: true, effectiveVolume: vol.effectiveVolume };
    },
    notify(appId, { title, body } = {}) {
      const app = getAppById(appId);
      const heading = title || app?.manifest?.name || appId;
      showToast(`🔔 ${heading}${body ? `：${body}` : ''}`);
      if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        new Notification(heading, { body: body || '' });
      }
      return { notified: true };
    },
    async openExternal(appId, { url } = {}) {
      if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
        const err = new Error('仅允许打开 http:// 或 https:// 外部链接');
        err.code = 'INVALID_PARAMS';
        throw err;
      }
      const app = getAppById(appId);
      const confirmed = await showConfirmModal({
        title: '确认打开外部网页',
        message: `应用“${app?.manifest?.name || appId}”请求在浏览器中打开：<br/><strong>${url}</strong>`,
        confirmText: '确认打开',
      });
      if (!confirmed) {
        const err = new Error('用户取消了外部网页跳转');
        err.code = 'PERMISSION_DENIED';
        throw err;
      }
      window.open(url, '_blank', 'noopener,noreferrer');
      return { opened: true, url };
    },
    async pickSingle(appId, { accept } = {}) {
      const picked = await pickSingleFileFromBrowser(accept);
      if (!picked) return null;
      const res = await api.pickBridgeFile(appId, picked);
      return {
        handle: res.handle,
        name: res.name,
        size: res.size,
        mime: res.mime,
        contentBase64: picked.contentBase64,
      };
    },
    async saveSingle(appId, { suggestedName, content, encoding = 'utf8' } = {}) {
      const res = await api.createBridgeSaveToken(appId, { suggestedName, content, encoding });
      const url = api.getBridgeSaveDownloadUrl(appId, res.token);
      const a = document.createElement('a');
      a.href = url;
      a.download = res.suggestedName || suggestedName || 'export.txt';
      document.body.appendChild(a);
      a.click();
      a.remove();
      return { saved: true, suggestedName: res.suggestedName, size: res.size };
    },
    launchApp(_appId, { targetAppId, payload } = {}) {
      const target = getAppById(targetAppId);
      if (!target) {
        const err = new Error(`目标应用未安装：${targetAppId}`);
        err.code = 'INVALID_PARAMS';
        throw err;
      }
      openApp(targetAppId, { payload });
      return { launched: true, targetAppId };
    },
    sendData(appId, { targetAppId, data } = {}) {
      const target = getAppById(targetAppId);
      if (!target) {
        const err = new Error(`目标应用未安装：${targetAppId}`);
        err.code = 'INVALID_PARAMS';
        throw err;
      }
      return taskManager.enqueueAppData(appId, targetAppId, data);
    },
    getVolumeState(appId) {
      return volumeMixer.getAppVolumeState(appId);
    },
    onHeartbeatPong(appId, payload) {
      taskManager.onHeartbeatPong(appId, payload);
    },
    heartbeatPong(appId, payload) {
      taskManager.onHeartbeatPong(appId, payload);
    },
  };

  rpcHost = createRpcHost({
    api,
    getAppById,
    catalog,
    promptRuntimePermission({ app, permissionMeta }) {
      return new Promise((resolve) => {
        let done = false;
        const finish = (decision) => {
          if (done) return;
          done = true;
          resolve(decision || 'deny');
        };
        const maybePromise = openRuntimePromptModal({
          app,
          permissionMeta,
          onDecision: finish,
        });
        if (maybePromise && typeof maybePromise.then === 'function') {
          maybePromise.then((res) => {
            if (res) finish(res);
          }).catch(() => finish('deny'));
        }
      });
    },
    handlers: rpcHandlers,
  });

  taskManager = createTaskManager({
    stageHostEl: appHostEl,
    bgPoolEl,
    drawerEl,
    drawerListEl,
    api,
    rpcHost,
    getAppById,
    getConfig: () => config,
    onActiveAppChanged(app, task) {
      if (!app) {
        windowManager.setActiveAppWindow(null, config);
        if (currentView === 'app') switchView('desktop');
        unresponsiveBannerEl.classList.add('hidden');
        return;
      }
      appNavTitleEl.textContent = task?.title || app.manifest?.name || app.id;
      unresponsiveBannerEl.classList.toggle('hidden', !task?.unresponsive);
      windowManager.setActiveAppWindow(app, config);
      switchView('app');
    },
    onTaskListChanged(running) {
      recentsCountEl.textContent = String(running.length);
      notifyParentShellState();
      if (currentView === 'desktop') desktop.render();
    },
    onUnresponsiveChanged(appId, isDead) {
      if (taskManager.getActiveAppId() === appId) {
        unresponsiveBannerEl.classList.toggle('hidden', !isDead);
      }
    },
  });

  function openApp(appId, options = {}) {
    const app = getAppById(appId);
    if (!app) {
      showToast(`应用 ${appId} 不存在`, true);
      return;
    }
    if (!options.background) {
      const nextRecent = [appId, ...(desktopLayout.recentApps || []).filter((id) => id !== appId)].slice(0, 30);
      desktopLayout.recentApps = nextRecent;
      api.saveDesktopLayout(desktopLayout).catch(() => {});
    }
    taskManager.openApp(appId, options);
  }

  async function refreshAllData() {
    const [catRes, cfgRes, appsRes] = await Promise.all([
      api.getPermissionsCatalog(),
      api.getConfig(),
      api.listApps(),
    ]);
    catalog = catRes.catalog || catalog;
    config = { ...config, ...(cfgRes.config || {}) };
    if (cfgRes.desktopLayout) {
      desktopLayout = cfgRes.desktopLayout;
    } else {
      const layoutRes = await api.getDesktopLayout().catch(() => ({}));
      if (layoutRes.layout) desktopLayout = layoutRes.layout;
    }
    apps = appsRes.apps || [];
    applyTheme(config.theme);
    windowManager.setTabletBackdrop(config.tabletBackdrop !== false);
    volumeMixer.syncFromServer({ config, apps });
  }

  async function handleUninstallApp(app) {
    const confirmed = await showConfirmModal({
      title: '彻底卸载应用',
      message: `确定彻底卸载“${app.manifest?.name || app.id}”？该操作会删除应用代码、私有数据、缓存、权限记录和窗口记忆，无法恢复。`,
      confirmText: '彻底卸载',
    });
    if (!confirmed) return;
    try {
      await taskManager.forceKillApp(app.id);
      await api.uninstallApp(app.id);
      await refreshAllData();
      showToast(`已彻底卸载 ${app.manifest?.name || app.id}`);
      desktop.render();
      if (currentView === 'settings') renderSettings();
    } catch (err) {
      showToast(err.message || '卸载失败', true);
    }
  }

  const desktop = createDesktop({
    containerEl: viewDesktopEl,
    api,
    getApps: () => apps,
    getLayout: () => desktopLayout,
    getRunningTasks: () => taskManager.getRunningTasks(),
    onLayoutChanged(nextLayout) {
      desktopLayout = nextLayout;
    },
    onOpenApp: (appId) => openApp(appId),
    onInstallRequested(inspectResult, sourcePayload) {
      openInstallModal({
        inspectResult,
        catalog,
        defaultPermissions: {
          ...(config.defaultPermissionRules || {}),
          promptAfterDenyDefault: config.promptAfterDenyDefault,
        },
        onConfirm: async ({ decisions, promptAfterDeny } = {}) => {
          try {
            const res = await api.installApp({
              ...sourcePayload,
              decisions,
              promptAfterDeny,
            });
            await refreshAllData();
            desktop.render();
            showToast(`已安装 ${res.app?.manifest?.name || inspectResult.manifest?.name}`);
          } catch (err) {
            showToast(err.message || '安装失败', true);
          }
        },
        onCancel: () => {},
      });
    },
    onUninstallApp: handleUninstallApp,
    showToast,
  });

  const settingsView = createSettingsView({
    container: settingsContainerEl,
    api,
    catalog,
    async onConfigChanged(nextConfig) {
      if (nextConfig) {
        config = { ...config, ...nextConfig };
        applyTheme(config.theme);
        windowManager.setTabletBackdrop(config.tabletBackdrop !== false);
        volumeMixer.syncFromServer({ config });
        rpcHost.broadcastEvent('themeChanged', {
          theme: config.theme || 'light',
          lang: config.lang || 'zh-CN',
        });
      }
    },
    async onAppPermissionsChanged(appId) {
      await refreshAllData();
      taskManager.syncIframeAllow(appId);
    },
    async onUninstallApp(appId) {
      const app = getAppById(appId);
      if (app) await handleUninstallApp(app);
    },
    onOpenApp(appId) {
      openApp(appId);
    },
  });

  function renderSettings() {
    settingsView.render({
      config,
      apps,
      catalog,
      desktopLayout,
      runningAppIds: taskManager.getRunningAppIds(),
    });
  }

  // 顶部与底部控件事件绑定
  for (const btn of frameEl.querySelectorAll('.mode-btn[data-mode]')) {
    btn.addEventListener('click', () => {
      windowManager.setMode(btn.dataset.mode);
    });
  }

  btnVolumeEl.addEventListener('click', () => volumeMixer.togglePopover());

  btnThemeEl.addEventListener('click', async () => {
    const nextTheme = config.theme === 'dark' ? 'light' : 'dark';
    try {
      const res = await api.updateConfig({ theme: nextTheme });
      config = res.config || { ...config, theme: nextTheme };
      applyTheme(config.theme);
      rpcHost.broadcastEvent('themeChanged', {
        theme: config.theme,
        lang: config.lang || 'zh-CN',
      });
    } catch (err) {
      showToast(err.message || '切换主题失败', true);
    }
  });

  btnSettingsEl.addEventListener('click', () => switchView('settings'));
  btnCollapseShellEl?.addEventListener('click', () => {
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ type: 'dsh-phone:collapse' }, '*');
    }
  });
  dockSettingsEl.addEventListener('click', () => switchView('settings'));
  document.getElementById('btn-settings-close').addEventListener('click', () => switchView('desktop'));

  dockHomeEl.addEventListener('click', () => {
    taskManager.setDrawerOpen(false);
    taskManager.minimizeToHome();
    switchView('desktop');
  });

  document.getElementById('btn-app-back').addEventListener('click', () => {
    taskManager.minimizeToHome();
    switchView('desktop');
  });

  document.getElementById('btn-app-fullscreen').addEventListener('click', () => {
    const win = windowManager.getState();
    windowManager.setFullscreen(!win.fullscreen);
  });

  document.getElementById('btn-app-close').addEventListener('click', () => {
    const activeId = taskManager.getActiveAppId();
    if (activeId) taskManager.closeApp(activeId);
  });

  document.getElementById('btn-app-force-kill').addEventListener('click', () => {
    const activeId = taskManager.getActiveAppId();
    if (activeId) {
      taskManager.forceKillApp(activeId);
      showToast('已强行结束无响应应用');
    }
  });

  dockRecentsEl.addEventListener('click', () => taskManager.toggleDrawer());
  document.getElementById('btn-recents-close').addEventListener('click', () => taskManager.setDrawerOpen(false));
  document.getElementById('btn-recents-clear').addEventListener('click', () => {
    taskManager.clearAllTasks();
    taskManager.setDrawerOpen(false);
  });

  window.addEventListener('message', (event) => {
    const data = event?.data;
    if (data && typeof data === 'object' && data.type === 'dsh-phone:drop-file' && data.buffer) {
      const droppedFile = {
        name: String(data.name || ''),
        arrayBuffer: async () => data.buffer,
      };
      void desktop.installFromFile(droppedFile);
      return;
    }
    rpcHost.handleWindowMessage(event);
  });

  // 拖拽本地 .dshphone / .zip 安装包到小手机任意区域即可体检并打开权限确认弹窗
  const dropOverlayEl = document.getElementById('phone-drop-overlay');
  let dragDepth = 0;

  const hasDraggedFiles = (event) => {
    const types = event?.dataTransfer?.types;
    if (!types) return false;
    return Array.from(types).includes('Files');
  };

  const setDropOverlayVisible = (visible) => {
    if (!dropOverlayEl) return;
    dropOverlayEl.classList.toggle('hidden', !visible);
  };

  const resetDragState = () => {
    dragDepth = 0;
    setDropOverlayVisible(false);
  };

  document.addEventListener('dragenter', (event) => {
    if (!hasDraggedFiles(event)) return;
    event.preventDefault();
    dragDepth += 1;
    setDropOverlayVisible(true);
  });

  document.addEventListener('dragover', (event) => {
    if (!hasDraggedFiles(event)) return;
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'copy';
    }
    setDropOverlayVisible(true);
  });

  document.addEventListener('dragleave', (event) => {
    if (dragDepth <= 0) return;
    dragDepth -= 1;
    if (dragDepth <= 0 || event.relatedTarget === null) {
      resetDragState();
    }
  });

  document.addEventListener('drop', (event) => {
    if (!hasDraggedFiles(event)) return;
    event.preventDefault();
    event.stopPropagation();
    const file = event.dataTransfer?.files?.[0] || null;
    resetDragState();
    if (file) {
      void desktop.installFromFile(file);
    }
  });

  window.addEventListener('blur', resetDragState);
  document.addEventListener('dragend', resetDragState);

  // 订阅 SSE 事件总线
  api.subscribeEvents(async (eventName, payload) => {
    if (eventName === 'permission.changed' && payload?.appId) {
      await refreshAllData();
      taskManager.syncIframeAllow(payload.appId);
      if (payload.permissionId && payload.result?.state) {
        rpcHost.pushEvent(payload.appId, 'permissionChanged', {
          permissionId: payload.permissionId,
          state: payload.result.state,
        });
      } else if (payload.patch) {
        const permMap = payload.permissions?.permissions || {};
        for (const permId of Object.keys(permMap)) {
          rpcHost.pushEvent(payload.appId, 'permissionChanged', {
            permissionId: permId,
            state: permMap[permId],
          });
        }
      }
      if (currentView === 'settings') renderSettings();
    } else if (eventName === 'volume.changed' && payload) {
      volumeMixer.syncFromServer({ eventPayload: payload });
    } else if (eventName === 'config.changed' && payload) {
      if (payload.config) {
        config = { ...config, ...payload.config };
        applyTheme(config.theme);
        windowManager.setTabletBackdrop(config.tabletBackdrop !== false);
        volumeMixer.syncFromServer({ config });
        rpcHost.broadcastEvent('themeChanged', {
          theme: config.theme || 'light',
          lang: config.lang || 'zh-CN',
        });
      }
      if (payload.desktopLayout) {
        desktopLayout = payload.desktopLayout;
        if (currentView === 'desktop') desktop.render();
      }
    } else if (eventName === 'app.installed') {
      await refreshAllData();
      if (currentView === 'desktop') desktop.render();
      if (currentView === 'settings') renderSettings();
    } else if (eventName === 'app.uninstalled' && payload?.appId) {
      taskManager.closeApp(payload.appId);
      await refreshAllData();
      if (currentView === 'desktop') desktop.render();
      if (currentView === 'settings') renderSettings();
    } else if (eventName === 'app.killed' && payload?.appId) {
      taskManager.closeApp(payload.appId);
      showToast(`已强行结束应用 ${payload.appId}`, true);
    } else if (eventName === 'dsh.state' && payload) {
      const busy = Boolean(payload.busy);
      dshPillEl.classList.toggle('is-busy', busy);
      dshTextEl.textContent = busy ? '助手忙碌' : '助手空闲';
      rpcHost.broadcastEvent('dshAssistantStateChanged', { busy });
    } else if (eventName === 'dsh.quickClick' && payload?.appId) {
      rpcHost.pushEvent(payload.appId, 'dshQuickActionClicked', {
        actionId: payload.actionId,
        payload: payload.payload,
      });
    } else if (eventName === 'resource.alert' && payload) {
      showToast(`⚠️ 资源告警 (${payload.appId || '系统'}): ${payload.message || payload.reason || '占用过高'}`, true);
    }
  });

  // 初始化数据与自启
  await refreshAllData();
  windowManager.setMode(config.defaultWindowMode || 'mini', { persist: false });
  desktop.render();
  taskManager.runAutostart(apps);
}

bootstrap().catch((err) => {
  console.error('[DSH Phone] 初始化失败:', err);
});
