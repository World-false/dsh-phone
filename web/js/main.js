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
import { applyIcon } from './icons.js';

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
  const dshFrontendId = isDshHost ? searchParams.get('frontendId') : null;
  let dshComposerAvailable = null;

  const stageEl = document.getElementById('phone-stage');
  const frameEl = document.getElementById('phone-frame');
  const headerEl = document.getElementById('phone-header');
  const btnCollapseShellEl = document.getElementById('btn-collapse-shell');
  const btnWindowMaxEl = document.getElementById('btn-window-max');
  const btnPresetCycleEl = document.getElementById('btn-preset-cycle');
  const btnAppBackEl = document.getElementById('btn-app-back');
  const btnAppFullscreenEl = document.getElementById('btn-app-fullscreen');
  const btnAppCloseEl = document.getElementById('btn-app-close');
  const btnSettingsCloseEl = document.getElementById('btn-settings-close');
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

  // 装配统一矢量图标
  applyIcon(btnAppBackEl, 'back', { size: 15 });
  applyIcon(btnAppFullscreenEl, 'fullscreen', { size: 13 });
  applyIcon(btnAppCloseEl, 'close', { size: 13 });
  applyIcon(btnSettingsCloseEl, 'back', { size: 15 });
  applyIcon(btnVolumeEl, 'volumeHigh', { size: 14 });
  applyIcon(btnCollapseShellEl, 'minimize', { size: 13 });
  applyIcon(btnWindowMaxEl, 'maximize', { size: 13 });
  for (const icoEl of document.querySelectorAll('[data-dock-icon]')) {
    applyIcon(icoEl, icoEl.dataset.dockIcon, { size: 14 });
  }
  applyIcon(document.getElementById('phone-drop-icon'), 'package', { size: 28 });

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

  const recentToastMap = new Map();

  function showToast(message, isError = false) {
    const text = String(message || '').trim();
    if (!text) return;
    const key = `${isError ? 'err' : 'info'}:${text}`;
    const existing = Array.from(toastHostEl.children).find((el) => el.dataset.toastKey === key && !el.classList.contains('is-leaving'));
    const lastAt = recentToastMap.get(key) || 0;
    if (existing || (isError && Date.now() - lastAt < 1800)) {
      return;
    }
    recentToastMap.set(key, Date.now());
    const toast = document.createElement('div');
    toast.className = `shell-toast${isError ? ' is-error' : ''}`;
    toast.dataset.toastKey = key;
    toast.textContent = text;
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
    applyIcon(btnThemeEl, resolved === 'dark' ? 'sun' : 'moon', { size: 14 });
    btnThemeEl.title = resolved === 'dark' ? '切换浅色模式' : '切换深色模式';
    if (isEmbedded && window.parent && window.parent !== window) {
      try {
        window.parent.postMessage({ type: 'dsh-phone:shell-theme', theme: resolved }, '*');
      } catch {
        // ignore
      }
    }
  }

  window.addEventListener('message', (event) => {
    const data = event?.data;
    if (isDshHost && event.source === window.parent && data?.type === 'dsh-phone:composer-availability' &&
        typeof data.available === 'boolean') {
      dshComposerAvailable = data.available;
      return;
    }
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
    if (drawerEl && drawerEl.dataset.open === 'true') {
      taskManager.setDrawerOpen(false);
      return;
    }
    const settingsViewEl = document.getElementById('view-settings');
    if (settingsViewEl && !settingsViewEl.classList.contains('hidden')) {
      taskManager.minimizeToHome();
      switchView('desktop');
      return;
    }
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ type: 'dsh-phone:collapse' }, '*');
    }
  });

  function syncModeButtons(mode, winState) {
    for (const btn of frameEl.querySelectorAll('.mode-btn[data-mode]')) {
      btn.classList.toggle('is-active', btn.dataset.mode === mode);
    }
    if (btnPresetCycleEl) {
      btnPresetCycleEl.textContent = mode === 'large' ? '中' : mode === 'tablet' ? '大' : '小';
    }
    if (btnWindowMaxEl && winState) {
      const isMax = Boolean(winState.maximized);
      applyIcon(btnWindowMaxEl, isMax ? 'restore' : 'maximize', { size: 13 });
      btnWindowMaxEl.title = isMax ? '还原窗口大小与位置' : '最大化窗口';
    }
    if (btnAppFullscreenEl && winState) {
      applyIcon(btnAppFullscreenEl, winState.fullscreen ? 'exitFullscreen' : 'fullscreen', { size: 13 });
    }
  }

  function switchView(nextView) {
    currentView = nextView;
    frameEl.dataset.nav = nextView;
    viewDesktopEl.classList.toggle('hidden', nextView !== 'desktop');
    viewAppEl.classList.toggle('is-bg-stage', nextView !== 'app');
    viewSettingsEl.classList.toggle('hidden', nextView !== 'settings');
    dockHomeEl.classList.toggle('is-active', nextView === 'desktop');
    dockSettingsEl.classList.toggle('is-active', nextView === 'settings');
    taskManager?.setViewMode?.(nextView);
    if (nextView === 'desktop') {
      desktop.render();
    } else if (nextView === 'settings') {
      renderSettings();
    }
  }

  function normalizeChangedPermMap(payload = {}) {
    const out = {};
    const permMap = payload?.permissions?.permissions || {};
    if (payload?.changedPermissions && typeof payload.changedPermissions === 'object') {
      for (const [permId, st] of Object.entries(payload.changedPermissions)) {
        if (st === 'allow' || st === 'ask' || st === 'deny') {
          out[permId] = st;
        }
      }
      return out;
    }
    if (payload?.permissionId && payload?.result?.state) {
      out[payload.permissionId] = payload.result.state;
      return out;
    }
    const rawPatch =
      payload?.patch?.permissions && typeof payload.patch.permissions === 'object'
        ? payload.patch.permissions
        : payload?.patch;
    if (rawPatch && typeof rawPatch === 'object') {
      for (const [permId, val] of Object.entries(rawPatch)) {
        if (permId === 'permissions' || permId === 'promptAfterDeny') continue;
        const resolved = permMap[permId] ?? val;
        if (resolved === 'allow' || resolved === 'ask' || resolved === 'deny') {
          out[permId] = resolved;
        }
      }
    }
    return out;
  }

  function clearHostAlarmsForApp(appId, instanceToken = null) {
    for (const [alarmKey, entry] of activeAlarms.entries()) {
      if (entry?.appId === appId && (!instanceToken || entry.instanceToken === instanceToken)) {
        entry.revoked = true;
        clearTimeout(entry.timer);
        activeAlarms.delete(alarmKey);
      }
    }
  }

  function clearAppAlarms(appId, instanceToken = null) {
    clearHostAlarmsForApp(appId, instanceToken);
    rpcHost?.clearAppAlarms?.(appId, instanceToken);
  }

  function clearAllAlarms() {
    const seenApps = new Set();
    for (const entry of activeAlarms.values()) {
      entry.revoked = true;
      if (entry?.timer) clearTimeout(entry.timer);
      if (entry?.appId) seenApps.add(entry.appId);
    }
    activeAlarms.clear();
    for (const appId of seenApps) {
      rpcHost?.clearAppAlarms?.(appId);
    }
  }

  const recentLocalPermPushes = new Map();
  let refreshSeq = 0;

  function markLocalPermPush(appId, permissionId, state) {
    recentLocalPermPushes.set(`${appId}:${permissionId}`, { state, ts: Date.now() });
  }

  function consumeRecentLocalPermPush(appId, permissionId, state) {
    const key = `${appId}:${permissionId}`;
    const entry = recentLocalPermPushes.get(key);
    if (!entry) return false;
    recentLocalPermPushes.delete(key);
    return entry.state === state && Date.now() - entry.ts < 5000;
  }

  function syncLocalAppPermissions(appId, permissionsObj) {
    const app = getAppById(appId);
    if (!app || !permissionsObj || typeof permissionsObj !== 'object') return;
    app.permissions = permissionsObj;
  }

  function applyLocalPermissionDecision(appId, permissionId, recordRes) {
    const app = getAppById(appId);
    if (!app || !permissionId || !recordRes) return;
    if (!app.permissions || typeof app.permissions !== 'object') {
      app.permissions = { appId, permissions: {}, promptAfterDeny: true };
    }
    if (!app.permissions.permissions || typeof app.permissions.permissions !== 'object') {
      app.permissions.permissions = {};
    }
    if (recordRes.state === 'allow' || recordRes.state === 'ask' || recordRes.state === 'deny') {
      app.permissions.permissions[permissionId] = recordRes.state;
    }
    if (typeof recordRes.promptAfterDeny === 'boolean') {
      app.permissions.promptAfterDeny = recordRes.promptAfterDeny;
    }
    if (recordRes.state !== 'allow') {
      enforceClientPermissionSideEffects(appId, { [permissionId]: recordRes.state });
    } else {
      rpcHost?.revokeTemporaryPermission?.(appId, permissionId);
      taskManager?.syncPermissionChange?.(appId, { [permissionId]: 'allow' });
    }
    if (recordRes.state === 'allow' || recordRes.state === 'ask' || recordRes.state === 'deny') {
      markLocalPermPush(appId, permissionId, recordRes.state);
      rpcHost?.pushEvent?.(appId, 'permissionChanged', { permissionId, state: recordRes.state });
    }
  }

  function enforceClientPermissionSideEffects(appId, changedPermMap = {}) {
    if (!changedPermMap || typeof changedPermMap !== 'object') return;
    taskManager?.syncPermissionChange?.(appId, changedPermMap);
    const closers = pendingPermClosers.get(appId);
    if (closers) {
      for (const entry of Array.from(closers)) {
        if (entry?.permId && Object.hasOwn(changedPermMap, entry.permId)) {
          try { entry.closeFn?.('external_update'); } catch {}
          closers.delete(entry);
        }
      }
      if (closers.size === 0) pendingPermClosers.delete(appId);
    }
    if (Object.hasOwn(changedPermMap, 'ui.fullscreen') && changedPermMap['ui.fullscreen'] !== 'allow') {
      if (taskManager?.getActiveAppId?.() === appId && windowManager?.getState?.().fullscreen) {
        windowManager.setFullscreen(false);
      }
    }
    if (Object.hasOwn(changedPermMap, 'lifecycle.background') && changedPermMap['lifecycle.background'] !== 'allow') {
      rpcHost?.revokeTemporaryPermission?.(appId, 'lifecycle.background');
      taskManager?.syncPermissionChange?.(appId, changedPermMap);
    }
    if (Object.hasOwn(changedPermMap, 'dsh.quickButton') && changedPermMap['dsh.quickButton'] !== 'allow') {
      rpcHost?.revokeTemporaryPermission?.(appId, 'dsh.quickButton');
    }
    if (Object.hasOwn(changedPermMap, 'ui.pip') && changedPermMap['ui.pip'] !== 'allow') {
      rpcHost?.revokeTemporaryPermission?.(appId, 'ui.pip');
      if (pipPlayer.getActiveAppId() === appId) {
        pipPlayer.close({ reason: 'permission_revoked', revoked: true });
        showToast(`已因撤回悬浮播放权限而停止“${getAppById(appId)?.manifest?.name || appId}”小窗`);
      }
    }
    if (Object.hasOwn(changedPermMap, 'lifecycle.alarm') && changedPermMap['lifecycle.alarm'] !== 'allow') {
      clearAppAlarms(appId);
    }
  }

  function syncAppHeaderTitle(app, rawTitle) {
    if (!appNavTitleEl) return;
    const baseName = app?.manifest?.name || app?.id || '';
    const fullTitle = String(rawTitle || baseName);
    appNavTitleEl.dataset.fullTitle = fullTitle;
    appNavTitleEl.dataset.baseName = baseName;
    appNavTitleEl.title = fullTitle;
    const winSt = windowManager?.getState?.() || {};
    const widthNow = winSt.maximized
      ? Math.max(frameEl?.clientWidth || 0, window.innerWidth || 0)
      : (winSt.width ?? 280);
    appNavTitleEl.textContent = widthNow <= 340 && baseName ? baseName : fullTitle;
  }

  // 延迟绑定 rpcHost 与 taskManager 间的相互引用
  let rpcHost = null;
  let taskManager = null;

  let hostShellVisible = true;
  function syncEffectiveShellVisibility() {
    const visibleNow = Boolean(hostShellVisible) && (typeof document === 'undefined' || !document.hidden);
    taskManager?.setShellVisibility?.(visibleNow);
  }

  const windowManager = createWindowManager({
    frameEl,
    stageEl,
    headerEl,
    api,
    isDshHost,
    isEmbedded,
    onModeChange(mode, winState) {
      syncModeButtons(mode, winState);
      notifyParentShellState(winState);
    },
    onResize(winState, meta = {}) {
      syncModeButtons(winState.mode, winState);
      const activeId = taskManager?.getActiveAppId?.();
      if (activeId) {
        const activeApp = getAppById(activeId);
        const full = appNavTitleEl?.dataset?.fullTitle || activeApp?.manifest?.name || activeId;
        syncAppHeaderTitle(activeApp, full);
      }
      if (!meta.silentParent) {
        notifyParentShellState(winState);
      }
    },
    onWindowStateSaved(appId, winState) {
      const app = getAppById(appId);
      if (app) {
        app.windowState = { ...(app.windowState || {}), ...winState };
      }
    },
    onShellWindowSaved(snap) {
      config.shellWindow = snap;
    },
  });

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
          maximized: Boolean(st.maximized),
          fullscreen: Boolean(st.fullscreen),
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
    onJumpToApp(appId, snap) {
      if (appId) {
        rpcHost?.revokeTemporaryPermission?.(appId, 'ui.pip');
        rpcHost?.pushEvent(appId, 'pipStateChanged', { active: false, jumpedBack: true, ...snap });
        openApp(appId);
      }
    },
    onStateSync(appId, snap) {
      if (appId) {
        rpcHost?.pushEvent(appId, 'pipStateChanged', snap);
      }
    },
    onClose(prevAppId, snap) {
      if (prevAppId) {
        rpcHost?.revokeTemporaryPermission?.(prevAppId, 'ui.pip');
        rpcHost?.pushEvent(prevAppId, 'pipStateChanged', { active: false, closed: true, ...snap });
      }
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

  function showConfirmModal({ title, message, detail = '', confirmText = '确认' }) {
    return new Promise((resolve) => {
      const backdrop = document.createElement('div');
      backdrop.className = 'shell-modal-backdrop';
      const modal = document.createElement('div');
      modal.className = 'shell-modal';

      const titleEl = document.createElement('h3');
      titleEl.className = 'shell-modal-title';
      titleEl.textContent = String(title || '确认');

      const msgEl = document.createElement('div');
      msgEl.style.cssText = 'font-size:13px;color:var(--text-secondary);word-break:break-all;';
      msgEl.textContent = String(message || '');

      modal.append(titleEl, msgEl);

      if (detail) {
        const detailEl = document.createElement('div');
        detailEl.style.cssText = 'font-size:12px;font-weight:600;color:var(--text-primary);word-break:break-all;padding:6px 8px;border-radius:8px;background:var(--bg-surface-muted);';
        detailEl.textContent = String(detail);
        modal.appendChild(detailEl);
      }

      const actionsEl = document.createElement('div');
      actionsEl.className = 'shell-modal-actions';
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'btn-secondary';
      cancelBtn.dataset.act = 'cancel';
      cancelBtn.textContent = '取消';
      const okBtn = document.createElement('button');
      okBtn.type = 'button';
      okBtn.className = 'btn-primary';
      okBtn.dataset.act = 'ok';
      okBtn.textContent = String(confirmText || '确认');
      actionsEl.append(cancelBtn, okBtn);
      modal.appendChild(actionsEl);
      backdrop.appendChild(modal);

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
      cancelBtn.addEventListener('click', () => finish(false));
      okBtn.addEventListener('click', () => finish(true));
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
    getDshComposerAvailability: () => dshComposerAvailable,
    getDshFrontendId: () => dshFrontendId,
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
    openPipVideo(appId, params = {}) {
      const vol = volumeMixer.getAppVolumeState(appId);
      return pipPlayer.open({
        appId,
        src: params.src,
        title: params.title,
        currentTime: params.currentTime,
        playbackRate: params.playbackRate,
        muted: params.muted,
        effectiveVolume: vol.effectiveVolume,
        mixerMuted: vol.masterMuted || vol.appMuted,
      });
    },
    updatePipVideo(appId, params = {}) {
      return pipPlayer.update?.(params, appId) || { updated: false };
    },
    closePipVideo(appId) {
      if (pipPlayer.getActiveAppId() === appId) {
        pipPlayer.close();
      }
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
    setBackgroundKeepAlive(appId, { enabled, instanceToken = null } = {}) {
      return taskManager.setBackgroundKeepAlive(appId, Boolean(enabled), { instanceToken });
    },
    scheduleAlarm(appId, { id, delayMs = 1000, payload, allowOnce = false, instanceToken = null } = {}) {
      const alarmKey = `${appId}:${id || Date.now()}`;
      if (activeAlarms.has(alarmKey)) {
        const prev = activeAlarms.get(alarmKey);
        if (prev) prev.revoked = true;
        clearTimeout(prev?.timer);
      }
      const ms = Math.max(50, Number(delayMs) || 1000);
      const entry = {
        appId,
        allowOnce: Boolean(allowOnce),
        instanceToken: instanceToken || taskManager.getTask(appId)?.instanceToken || null,
        revoked: false,
        timer: null,
      };
      entry.timer = setTimeout(() => {
        activeAlarms.delete(alarmKey);
        if (entry.revoked) return;
        const latestApp = getAppById(appId);
        if (!latestApp) return;
        const perms = latestApp.manifest?.permissions;
        const declaredAlarm = Boolean(
          perms &&
            ((Array.isArray(perms.required) && perms.required.some((p) => p?.id === 'lifecycle.alarm')) ||
              (Array.isArray(perms.optional) && perms.optional.some((p) => p?.id === 'lifecycle.alarm')))
        );
        if (!declaredAlarm) return;
        const permState = latestApp?.permissions?.permissions?.['lifecycle.alarm'];
        if (entry.allowOnce) {
          const currentTask = taskManager.getTask(appId);
          if (!currentTask || (entry.instanceToken && currentTask.instanceToken !== entry.instanceToken)) {
            return;
          }
        } else if (permState !== 'allow') {
          return;
        }
        if (!taskManager.getTask(appId)) {
          taskManager.openApp(appId, { background: true });
        }
        rpcHost.pushEvent(
          appId,
          'alarmFired',
          { id, payload, firedAt: Date.now() },
          { bypassPermCheck: entry.allowOnce }
        );
        showToast(`⏰ ${latestApp?.manifest?.name || appId} 定时提醒触发`);
      }, ms);
      activeAlarms.set(alarmKey, entry);
      return { scheduled: true, id: alarmKey, delayMs: ms };
    },
    onClearAppAlarms(appId, instanceToken = null) {
      clearHostAlarmsForApp(appId, instanceToken);
    },
    onPermissionDecision(appId, permissionId, recordRes) {
      applyLocalPermissionDecision(appId, permissionId, recordRes);
    },
    onTempQuickButtonExpired(appId, { instanceToken = null } = {}) {
      return api.cleanupTempQuickButtons(appId, { instanceToken }).catch(() => {});
    },
    onAppSessionClosed(appId) {
      if (!taskManager.getTask(appId)) {
        return api.clearAppOneTimeGrants(appId).catch(() => {});
      }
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
        message: `应用“${app?.manifest?.name || appId}”请求在浏览器中打开：`,
        detail: url,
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
    async pickSingle(appId, { accept } = {}, meta = {}) {
      const picked = await pickSingleFileFromBrowser(accept);
      if (!picked) return null;
      const res = await api.pickBridgeFile(appId, picked, { grantToken: meta?.grantToken });
      return {
        handle: res.handle,
        name: res.name,
        size: res.size,
        mime: res.mime,
        contentBase64: picked.contentBase64,
      };
    },
    async saveSingle(appId, { suggestedName, content, encoding = 'utf8', grantToken } = {}) {
      const res = await api.createBridgeSaveToken(
        appId,
        { suggestedName, content, encoding },
        { grantToken }
      );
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
    onAppReady(appId) {
      const vol = volumeMixer.getAppVolumeState(appId);
      rpcHost?.pushEvent?.(appId, 'volumeChanged', vol);
    },
    onHeartbeatPong(appId, payload) {
      taskManager.onHeartbeatPong(appId, payload);
    },
    heartbeatPong(appId, payload) {
      taskManager.onHeartbeatPong(appId, payload);
    },
    onAudioPlaybackChanged(appId, playing) {
      taskManager?.setAppAudioState(appId, Boolean(playing));
    },
  };

  const pendingPermClosers = new Map();

  rpcHost = createRpcHost({
    api,
    getAppById,
    catalog,
    promptRuntimePermission({ app, permissionMeta }) {
      return new Promise((resolve) => {
        let done = false;
        const targetAppId = app?.id || '';
        const permId = permissionMeta?.id || '';
        let closerEntry = null;
        const finish = (decision) => {
          if (done) return;
          done = true;
          if (targetAppId && closerEntry) {
            pendingPermClosers.get(targetAppId)?.delete(closerEntry);
          }
          resolve(decision || 'deny');
        };
        const maybePromise = openRuntimePromptModal({
          app,
          permissionMeta,
          onDecision: finish,
        });
        if (targetAppId && typeof maybePromise?.close === 'function') {
          closerEntry = { permId, closeFn: maybePromise.close };
          if (!pendingPermClosers.has(targetAppId)) {
            pendingPermClosers.set(targetAppId, new Set());
          }
          pendingPermClosers.get(targetAppId).add(closerEntry);
        }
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
    getVolumeState: (appId) => volumeMixer.getAppVolumeState(appId),
    onActiveAppChanged(app, task) {
      if (!app) {
        windowManager.setActiveAppWindow(null, config);
        if (currentView === 'app') switchView('desktop');
        unresponsiveBannerEl.classList.add('hidden');
        return;
      }
      syncAppHeaderTitle(app, task?.title || app.manifest?.name || app.id);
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
    onAppClosed(appId) {
      if (pipPlayer.getActiveAppId() === appId) {
        pipPlayer.close();
      }
      const closers = pendingPermClosers.get(appId);
      if (closers) {
        for (const entry of Array.from(closers)) {
          try { entry?.closeFn?.('cancel'); } catch {}
        }
        pendingPermClosers.delete(appId);
      }
    },
    confirmUnsavedClose({ appId, app, flushRes }) {
      const appName = app?.manifest?.name || appId;
      return new Promise((resolve) => {
        const backdrop = document.createElement('div');
        backdrop.className = 'shell-modal-backdrop';
        const modal = document.createElement('div');
        modal.className = 'shell-modal shell-modal--unsaved';

        const titleEl = document.createElement('h3');
        titleEl.className = 'shell-modal-title';
        titleEl.textContent = `“${appName}”有未保存的编辑`;
        modal.appendChild(titleEl);

        const descEl = document.createElement('div');
        descEl.className = 'settings-row-desc';
        descEl.textContent = `${flushRes?.error || '写入本地存储失败或超时'}。请先重试或返回应用导出内容，避免直接关闭丢失编辑。`;
        modal.appendChild(descEl);

        const actionsEl = document.createElement('div');
        actionsEl.className = 'shell-modal-actions shell-modal-actions--unsaved';

        const backBtn = document.createElement('button');
        backBtn.type = 'button';
        backBtn.className = 'btn-secondary';
        backBtn.textContent = '返回处理';

        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'btn-primary';
        retryBtn.textContent = '重试保存';

        const discardBtn = document.createElement('button');
        discardBtn.type = 'button';
        discardBtn.className = 'btn-danger';
        discardBtn.textContent = '放弃并关闭';

        actionsEl.append(retryBtn, backBtn, discardBtn);
        modal.appendChild(actionsEl);
        backdrop.appendChild(modal);
        document.body.appendChild(backdrop);

        let settled = false;
        const finish = (choice) => {
          if (settled) return;
          settled = true;
          backdrop.classList.add('is-closing');
          setTimeout(() => backdrop.remove(), 220);
          resolve(choice);
        };
        backBtn.addEventListener('click', () => finish('back'));
        retryBtn.addEventListener('click', () => finish('retry'));
        discardBtn.addEventListener('click', () => finish('discard'));
      });
    },
    onFlushWarning(appId, flushRes) {
      const app = getAppById(appId);
      showToast(`“${app?.manifest?.name || appId}”${flushRes?.error || '保存未完成'}，已保留在运行列表`, true);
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
    const seq = ++refreshSeq;
    const [catRes, cfgRes, appsRes] = await Promise.all([
      api.getPermissionsCatalog(),
      api.getConfig(),
      api.listApps(),
    ]);
    if (seq !== refreshSeq) return;
    catalog = catRes.catalog || catalog;
    config = { ...config, ...(cfgRes.config || {}) };
    if (cfgRes.desktopLayout) {
      desktopLayout = cfgRes.desktopLayout;
    } else {
      const layoutRes = await api.getDesktopLayout().catch(() => ({}));
      if (seq !== refreshSeq) return;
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
      clearAppAlarms(app.id);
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
    async onAppPermissionsChanged(appId, updatedPerms, changedPerms = {}) {
      syncLocalAppPermissions(appId, updatedPerms);
      enforceClientPermissionSideEffects(appId, changedPerms);
      await refreshAllData();
    },
    async onUninstallApp(appId) {
      const app = getAppById(appId);
      if (app) await handleUninstallApp(app);
    },
    onOpenApp(appId) {
      openApp(appId);
    },
    withMigrationAppsClosed(appIds, run) {
      return taskManager.withMigrationAppsClosed(appIds, run);
    },
    async onBeforeBackup(kind) {
      if (kind === 'import') {
        const clearRes = await taskManager.clearAllTasks({ reason: 'backup-import' });
        if (!clearRes.allClosed) {
          throw new Error('仍有应用存在未保存数据，已取消导入以保护编辑内容');
        }
        pipPlayer.close();
        clearAllAlarms();
        return;
      }
      const flushRes = await taskManager.flushAllTasks('export');
      if (flushRes && flushRes.ok === false) {
        const failed = (flushRes.results || []).find((r) => r.ok === false);
        throw new Error(failed?.error || '部分应用尚未完成保存，请先保存后再导出');
      }
    },
    confirmAction(opts) {
      return showConfirmModal(opts);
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

  btnCollapseShellEl?.addEventListener('click', () => {
    hostShellVisible = false;
    syncEffectiveShellVisibility();
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ type: 'dsh-phone:collapse' }, '*');
    }
  });
  btnWindowMaxEl?.addEventListener('click', () => {
    windowManager.toggleMaximize();
  });
  btnPresetCycleEl?.addEventListener('click', () => {
    const cur = windowManager.getState().mode;
    const next = cur === 'mini' ? 'large' : cur === 'large' ? 'tablet' : 'mini';
    windowManager.setMode(next);
  });
  dockSettingsEl.addEventListener('click', () => switchView('settings'));
  document.getElementById('btn-settings-close').addEventListener('click', () => {
    taskManager.minimizeToHome();
    switchView('desktop');
  });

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
    if (data && typeof data === 'object' && data.type === 'dsh-phone:host-bounds') {
      windowManager.syncFromHostBounds(data);
      return;
    }
    if (data && typeof data === 'object' && data.type === 'dsh-phone:shell-visibility') {
      hostShellVisible = Boolean(data.visible);
      syncEffectiveShellVisibility();
      return;
    }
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
  document.addEventListener('visibilitychange', syncEffectiveShellVisibility);
  window.addEventListener('beforeunload', () => {
    void taskManager.flushAllTasks('unload');
  });

  // 订阅 SSE 事件总线
  api.subscribeEvents(async (eventName, payload) => {
    if (eventName === 'permission.changed' && payload?.appId) {
      if (payload.permissions) {
        syncLocalAppPermissions(payload.appId, payload.permissions);
      }
      const changedMap = normalizeChangedPermMap(payload);
      enforceClientPermissionSideEffects(payload.appId, changedMap);
      for (const [permissionId, state] of Object.entries(changedMap)) {
        if (!consumeRecentLocalPermPush(payload.appId, permissionId, state)) {
          rpcHost.pushEvent(payload.appId, 'permissionChanged', { permissionId, state });
        }
      }
      await refreshAllData();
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
      if (payload?.isUpgrade && payload?.appId && taskManager.getTask(payload.appId)) {
        await taskManager.reloadApp(payload.appId);
      }
      if (currentView === 'desktop') desktop.render();
      if (currentView === 'settings') renderSettings();
    } else if (eventName === 'app.uninstalled' && payload?.appId) {
      clearAppAlarms(payload.appId);
      await taskManager.closeApp(payload.appId);
      await refreshAllData();
      if (currentView === 'desktop') desktop.render();
      if (currentView === 'settings') renderSettings();
    } else if (eventName === 'migration.completed' && Array.isArray(payload?.appIds)) {
      const hasOldWindow = payload.appIds.some((appId) => taskManager.getTask(appId));
      if (hasOldWindow) showToast('其他窗口已迁移数据。请先导出此窗未保存的内容，再关闭并重新打开应用。', true);
    } else if (eventName === 'backup.imported') {
      await taskManager.clearAllTasks({ skipFlush: true });
      pipPlayer.close();
      clearAllAlarms();
      await refreshAllData();
      if (currentView === 'app') switchView('desktop');
      desktop.render();
      if (currentView === 'settings') renderSettings();
    } else if (eventName === 'app.killed' && payload?.appId) {
      await taskManager.closeApp(payload.appId);
      showToast(`已强行结束应用 ${payload.appId}`, true);
    } else if (eventName === 'dsh.state' && payload) {
      const busy = Boolean(payload.busy);
      dshPillEl.classList.toggle('is-busy', busy);
      dshTextEl.textContent = busy ? '助手忙碌' : '助手空闲';
      rpcHost.broadcastEvent('dshAssistantStateChanged', { busy });
    } else if (eventName === 'dsh.quickClick' && payload?.appId) {
      const targetApp = getAppById(payload.appId);
      if (!targetApp || !rpcHost.isPermissionEffective?.(payload.appId, 'dsh.quickButton')) {
        return;
      }
      const existingTask = taskManager.getTask(payload.appId);
      if (payload.temporary && payload.instanceToken) {
        if (!existingTask || existingTask.instanceToken !== payload.instanceToken) {
          return;
        }
      }
      const quickAction = {
        actionId: payload.actionId,
        payload: payload.payload,
      };
      if (existingTask?.closing) {
        taskManager.setDrawerOpen(false);
        openApp(payload.appId, { background: false, quickAction });
        return;
      }
      if (!existingTask || taskManager.getActiveAppId() !== payload.appId || currentView !== 'app') {
        taskManager.setDrawerOpen(false);
        openApp(payload.appId, { background: false });
      }
      rpcHost.enqueueQuickAction?.(payload.appId, quickAction);
    } else if (eventName === 'resource.alert' && payload) {
      showToast(`资源告警 (${payload.appId || '系统'}): ${payload.message || payload.reason || '占用过高'}`, true);
    }
  });

  // 初始化数据与自启
  await api.cleanupTempQuickButtons().catch(() => {});
  await refreshAllData();
  if (config.shellWindow && typeof config.shellWindow === 'object') {
    windowManager.restoreShellWindow(config.shellWindow);
  } else {
    windowManager.setMode(config.defaultWindowMode || 'mini', { persist: false });
  }
  desktop.render();
  taskManager.runAutostart(apps);
}

bootstrap().catch((err) => {
  console.error('[DSH Phone] 初始化失败:', err);
});
