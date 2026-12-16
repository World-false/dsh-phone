/**
 * 窗口管理：Windows 桌面级自由拖动、八向单侧锚定缩放、双击/顶栏最大化还原、三档预设与位置尺寸记忆。
 */

export const WINDOW_PRESETS = Object.freeze({
  mini: { width: 280, height: 420, label: '小窗' },
  large: { width: 430, height: 780, label: '中窗' },
  tablet: { width: 900, height: 660, label: '大窗' },
});

const DEFAULT_MIN_WIDTH = 260;
const DEFAULT_MIN_HEIGHT = 360;
const EDGE_MARGIN = 8;
const DRAG_THRESHOLD = 4;

function clamp(val, min, max) {
  if (max < min) return min;
  return Math.min(max, Math.max(min, val));
}

function isInteractiveTarget(target) {
  if (!target || typeof target.closest !== 'function') return false;
  return Boolean(
    target.closest('button, input, select, textarea, a, [data-no-drag], .mode-switcher, .win-controls, .header-app-actions, .status-icon-btn, .header-nav-btn')
  );
}

export function createWindowManager({
  frameEl,
  stageEl,
  headerEl,
  api,
  isDshHost = false,
  isEmbedded = false,
  initialShellWindow = null,
  onModeChange,
  onResize,
  onWindowStateSaved,
  onShellWindowSaved,
} = {}) {
  const hostControlled = Boolean(isDshHost || isEmbedded);
  let hostBounds = { maxW: 1400, maxH: 1200, maximized: false };
  let shellSaveTimer = null;

  const initMode = WINDOW_PRESETS[initialShellWindow?.mode] ? initialShellWindow.mode : 'mini';
  const state = {
    mode: initMode,
    width: typeof initialShellWindow?.width === 'number' ? initialShellWindow.width : WINDOW_PRESETS[initMode].width,
    height: typeof initialShellWindow?.height === 'number' ? initialShellWindow.height : WINDOW_PRESETS[initMode].height,
    x: typeof initialShellWindow?.x === 'number' ? initialShellWindow.x : null,
    y: typeof initialShellWindow?.y === 'number' ? initialShellWindow.y : null,
    hasUserPosition: Boolean(initialShellWindow?.hasUserPosition ?? initialShellWindow?.customMoved),
    minWidth: DEFAULT_MIN_WIDTH,
    minHeight: DEFAULT_MIN_HEIGHT,
    maximized: Boolean(initialShellWindow?.maximized),
    fullscreen: false,
    restoreRect: initialShellWindow?.restoreRect || null,
    activeAppId: null,
  };
  let desktopWindowSize = {
    mode: state.mode,
    width: state.width,
    height: state.height,
  };

  function postToParent(payload) {
    if (!hostControlled || typeof window === 'undefined' || !window.parent || window.parent === window) return;
    try {
      window.parent.postMessage(payload, '*');
    } catch {
      // 忽略跨域或卸载期通信错误
    }
  }

  function getStageSize() {
    const w = stageEl?.clientWidth || window.innerWidth || 1280;
    const h = stageEl?.clientHeight || window.innerHeight || 800;
    return { stageW: Math.max(state.minWidth, w), stageH: Math.max(state.minHeight, h) };
  }

  function getViewportBounds() {
    if (hostControlled) {
      return { maxW: Math.max(state.minWidth, hostBounds.maxW), maxH: Math.max(state.minHeight, hostBounds.maxH) };
    }
    const { stageW, stageH } = getStageSize();
    return {
      maxW: Math.max(state.minWidth, stageW - EDGE_MARGIN * 2),
      maxH: Math.max(state.minHeight, stageH - EDGE_MARGIN * 2),
    };
  }

  function scheduleSaveShellWindow(immediate = false) {
    const snap = {
      mode: state.mode,
      width: state.width,
      height: state.height,
      x: state.x,
      y: state.y,
      hasUserPosition: state.hasUserPosition,
      maximized: state.maximized,
      restoreRect: state.restoreRect,
    };
    onShellWindowSaved?.(snap);
    if (!api?.updateConfig) return;
    clearTimeout(shellSaveTimer);
    if (immediate) {
      api.updateConfig({ shellWindow: snap }).catch(() => {});
      return;
    }
    shellSaveTimer = setTimeout(() => {
      api.updateConfig({ shellWindow: snap }).catch(() => {});
    }, 280);
  }

  function clampStandalonePosition() {
    const { stageW, stageH } = getStageSize();
    if (state.maximized || state.fullscreen) {
      return;
    }
    if (state.x === null || state.y === null || !state.hasUserPosition) {
      // 未手动拖动过时，始终温和居中并保证完全可见
      state.x = Math.round(Math.max(EDGE_MARGIN, (stageW - state.width) / 2));
      state.y = Math.round(Math.max(EDGE_MARGIN, (stageH - state.height) / 2));
    }
    const maxX = Math.max(0, stageW - state.width);
    const maxY = Math.max(0, stageH - state.height);
    state.x = Math.round(clamp(state.x, 0, maxX));
    state.y = Math.round(clamp(state.y, 0, maxY));
  }

  function applyGeometry({ silentParent = false } = {}) {
    if (!frameEl) return;

    if (hostControlled) {
      state.width = Math.round(clamp(state.width, state.minWidth, Math.max(state.minWidth, hostBounds.maxW)));
      state.height = Math.round(clamp(state.height, state.minHeight, Math.max(state.minHeight, hostBounds.maxH)));
      frameEl.classList.remove('has-window-rect');
      frameEl.style.width = '100%';
      frameEl.style.height = '100%';
      frameEl.style.left = '';
      frameEl.style.top = '';
    } else {
      const { maxW, maxH } = getViewportBounds();
      state.width = Math.round(clamp(state.width, state.minWidth, maxW));
      state.height = Math.round(clamp(state.height, state.minHeight, maxH));
      clampStandalonePosition();
      frameEl.classList.add('has-window-rect');
      if (state.maximized || state.fullscreen) {
        frameEl.style.left = '0px';
        frameEl.style.top = '0px';
        frameEl.style.width = '100%';
        frameEl.style.height = '100%';
      } else {
        frameEl.style.left = `${state.x}px`;
        frameEl.style.top = `${state.y}px`;
        frameEl.style.width = `${state.width}px`;
        frameEl.style.height = `${state.height}px`;
      }
    }

    const effectiveMode = inferModeFromWidth(state.width);
    frameEl.classList.toggle('mode-mini', effectiveMode === 'mini');
    frameEl.classList.toggle('mode-large', effectiveMode === 'large');
    frameEl.classList.toggle('mode-tablet', effectiveMode === 'tablet');
    frameEl.classList.toggle('is-maximized', state.maximized);
    frameEl.classList.toggle('is-fullscreen', state.fullscreen);

    onResize?.({
      mode: effectiveMode,
      width: state.width,
      height: state.height,
      x: state.x,
      y: state.y,
      maximized: state.maximized,
      fullscreen: state.fullscreen,
    }, { silentParent });
  }

  async function persistAppWindowState(appId) {
    if (!appId) return;
    const nextState = {
      mode: inferModeFromWidth(state.width),
      width: state.width,
      height: state.height,
    };
    onWindowStateSaved?.(appId, nextState);
    if (!api?.saveAppWindow) return;
    try {
      const res = await api.saveAppWindow(appId, nextState);
      if (res?.windowState) {
        onWindowStateSaved?.(appId, res.windowState);
      }
    } catch {
      // 忽略网络瞬断导致的窗口记忆写入失败
    }
  }

  function setMode(mode, options = {}) {
    const preset = WINDOW_PRESETS[mode] || WINDOW_PRESETS.mini;
    const resolvedMode = WINDOW_PRESETS[mode] ? mode : 'mini';
    state.mode = resolvedMode;
    state.width = typeof options.width === 'number' ? options.width : preset.width;
    state.height = typeof options.height === 'number' ? options.height : preset.height;
    if (options.exitMaximize !== false) {
      state.maximized = false;
    }
    if (options.exitFullscreen !== false) {
      state.fullscreen = false;
    }
    if (!state.activeAppId && !state.maximized && options.updateDesktopSize !== false) {
      desktopWindowSize = {
        mode: inferModeFromWidth(state.width),
        width: state.width,
        height: state.height,
      };
    }
    applyGeometry();
    onModeChange?.(resolvedMode, { ...state });

    const targetAppId = options.persistForAppId ?? state.activeAppId;
    if (options.persist !== false) {
      if (targetAppId) persistAppWindowState(targetAppId);
      scheduleSaveShellWindow(true);
    }
    if (hostControlled && options.notifyParent !== false) {
      postToParent({
        type: 'dsh-phone:set-preset',
        mode: state.mode,
        width: state.width,
        height: state.height,
        maximized: state.maximized,
        fullscreen: state.fullscreen,
        preservePosition: Boolean(options.preservePosition || state.hasUserPosition),
      });
    }
  }

  function toggleMaximize(forceNext = null, customRestoreRect = null) {
    if (hostControlled) {
      const next = forceNext === null ? !state.maximized : Boolean(forceNext);
      state.maximized = next;
      applyGeometry({ silentParent: true });
      postToParent({ type: 'dsh-phone:toggle-maximize', maximized: next });
      return;
    }

    const nextMax = forceNext === null ? !state.maximized : Boolean(forceNext);
    if (nextMax && !state.maximized) {
      state.restoreRect = customRestoreRect
        ? { ...customRestoreRect }
        : {
            mode: state.mode,
            width: state.width,
            height: state.height,
            x: state.x,
            y: state.y,
            hasUserPosition: state.hasUserPosition,
          };
      state.maximized = true;
    } else if (!nextMax && state.maximized) {
      const r = state.restoreRect;
      state.maximized = false;
      if (r) {
        state.mode = WINDOW_PRESETS[r.mode] ? r.mode : state.mode;
        state.width = typeof r.width === 'number' ? r.width : state.width;
        state.height = typeof r.height === 'number' ? r.height : state.height;
        state.x = typeof r.x === 'number' ? r.x : state.x;
        state.y = typeof r.y === 'number' ? r.y : state.y;
        state.hasUserPosition = Boolean(r.hasUserPosition ?? r.customMoved);
      }
    }
    applyGeometry();
    onModeChange?.(state.mode, { ...state });
    scheduleSaveShellWindow(true);
  }

  function setActiveAppWindow(app, globalConfig = {}) {
    if (!app) {
      state.activeAppId = null;
      state.minWidth = DEFAULT_MIN_WIDTH;
      state.minHeight = DEFAULT_MIN_HEIGHT;
      const fallbackMode = WINDOW_PRESETS[globalConfig.defaultWindowMode] ? globalConfig.defaultWindowMode : 'mini';
      // 退出应用回到桌面时，恢复桌面自己的尺寸偏好并保留用户当前位置
      if (state.maximized) {
        applyGeometry({ silentParent: hostControlled });
        return;
      }
      const targetMode = WINDOW_PRESETS[desktopWindowSize?.mode] ? desktopWindowSize.mode : fallbackMode;
      const preset = WINDOW_PRESETS[targetMode] || WINDOW_PRESETS.mini;
      setMode(targetMode, {
        width: typeof desktopWindowSize?.width === 'number' ? desktopWindowSize.width : preset.width,
        height: typeof desktopWindowSize?.height === 'number' ? desktopWindowSize.height : preset.height,
        persist: false,
        exitMaximize: false,
        preservePosition: true,
        updateDesktopSize: false,
      });
      return;
    }

    state.activeAppId = app.id;
    const winManifest = app.manifest?.window || {};
    state.minWidth = Math.max(DEFAULT_MIN_WIDTH, Number(winManifest.minWidth) || DEFAULT_MIN_WIDTH);
    state.minHeight = Math.max(DEFAULT_MIN_HEIGHT, Number(winManifest.minHeight) || DEFAULT_MIN_HEIGHT);

    if (state.maximized) {
      applyGeometry({ silentParent: hostControlled });
      return;
    }

    const saved = app.windowState;
    const targetMode =
      (WINDOW_PRESETS[saved?.mode] ? saved.mode : null) ||
      (WINDOW_PRESETS[winManifest.defaultMode] ? winManifest.defaultMode : null) ||
      (WINDOW_PRESETS[desktopWindowSize?.mode] ? desktopWindowSize.mode : null) ||
      (WINDOW_PRESETS[globalConfig.defaultWindowMode] ? globalConfig.defaultWindowMode : 'mini');
    const targetPreset = WINDOW_PRESETS[targetMode] || WINDOW_PRESETS.mini;
    const targetW = typeof saved?.width === 'number' && saved.width > 0
      ? saved.width
      : typeof saved?.mode === 'string' && WINDOW_PRESETS[saved.mode]
        ? WINDOW_PRESETS[saved.mode].width
        : !saved && typeof desktopWindowSize?.width === 'number' && !winManifest.defaultMode
          ? desktopWindowSize.width
          : targetPreset.width;
    const targetH = typeof saved?.height === 'number' && saved.height > 0
      ? saved.height
      : typeof saved?.mode === 'string' && WINDOW_PRESETS[saved.mode]
        ? WINDOW_PRESETS[saved.mode].height
        : !saved && typeof desktopWindowSize?.height === 'number' && !winManifest.defaultMode
          ? desktopWindowSize.height
          : targetPreset.height;

    setMode(targetMode, {
      width: targetW,
      height: targetH,
      persist: false,
      exitMaximize: false,
      preservePosition: true,
      updateDesktopSize: false,
    });
  }

  function setFullscreen(enabled) {
    state.fullscreen = Boolean(enabled);
    applyGeometry();
    postToParent({
      type: 'dsh-phone:shell-state',
      mode: state.mode,
      width: state.width,
      height: state.height,
      maximized: state.maximized,
      fullscreen: state.fullscreen,
    });
  }

  function setTabletBackdrop() {
    // 非全屏浮窗不遮罩宿主界面，保留方法签名以兼容既有调用
  }

  function syncFromHostBounds(payload = {}) {
    if (typeof payload.maxW === 'number' && payload.maxW > 0) hostBounds.maxW = payload.maxW;
    if (typeof payload.maxH === 'number' && payload.maxH > 0) hostBounds.maxH = payload.maxH;
    if (typeof payload.maximized === 'boolean') {
      state.maximized = payload.maximized;
    }
    if (typeof payload.hasUserPosition === 'boolean') {
      state.hasUserPosition = payload.hasUserPosition;
    }
    if (payload.restoreRect !== undefined) {
      state.restoreRect = payload.restoreRect && typeof payload.restoreRect === 'object' ? { ...payload.restoreRect } : null;
    }
    if (typeof payload.x === 'number' && Number.isFinite(payload.x)) {
      state.x = Math.round(payload.x);
    }
    if (typeof payload.y === 'number' && Number.isFinite(payload.y)) {
      state.y = Math.round(payload.y);
    }
    if (!state.maximized) {
      if (typeof payload.width === 'number' && payload.width > 0) {
        state.width = Math.round(payload.width);
      }
      if (typeof payload.height === 'number' && payload.height > 0) {
        state.height = Math.round(payload.height);
      }
      state.mode = inferModeFromWidth(state.width);
      if (!state.activeAppId) {
        desktopWindowSize = {
          mode: state.mode,
          width: state.width,
          height: state.height,
        };
      }
    }
    applyGeometry({ silentParent: true });
    if (payload.commit === true) {
      if (state.activeAppId && !state.maximized) {
        void persistAppWindowState(state.activeAppId);
      }
      scheduleSaveShellWindow(true);
    }
  }

  function inferModeFromWidth(width) {
    if (width >= 680) return 'tablet';
    if (width >= 350) return 'large';
    return 'mini';
  }

  function bindStandaloneInteractions() {
    if (!frameEl) return () => {};
    const handles = Array.from(frameEl.querySelectorAll('.resize-handle[data-dir]'));
    let activeResize = null;
    let activeDrag = null;

    const onResizeMove = (e) => {
      if (!activeResize) return;
      const dx = e.clientX - activeResize.startX;
      const dy = e.clientY - activeResize.startY;
      const dir = activeResize.dir;
      const { stageW, stageH } = getStageSize();

      let nextLeft = activeResize.startLeft;
      let nextTop = activeResize.startTop;
      let nextW = activeResize.startW;
      let nextH = activeResize.startH;

      if (dir.includes('e')) {
        nextW = clamp(activeResize.startW + dx, state.minWidth, stageW - activeResize.startLeft);
      }
      if (dir.includes('w')) {
        const anchorRight = activeResize.startLeft + activeResize.startW;
        nextW = clamp(activeResize.startW - dx, state.minWidth, anchorRight);
        nextLeft = anchorRight - nextW;
      }
      if (dir.includes('s')) {
        nextH = clamp(activeResize.startH + dy, state.minHeight, stageH - activeResize.startTop);
      }
      if (dir.includes('n')) {
        const anchorBottom = activeResize.startTop + activeResize.startH;
        nextH = clamp(activeResize.startH - dy, state.minHeight, anchorBottom);
        nextTop = anchorBottom - nextH;
      }

      state.x = Math.round(nextLeft);
      state.y = Math.round(nextTop);
      state.width = Math.round(nextW);
      state.height = Math.round(nextH);
      state.hasUserPosition = true;
      state.mode = inferModeFromWidth(state.width);
      if (!state.activeAppId && !state.maximized) {
        desktopWindowSize = { mode: state.mode, width: state.width, height: state.height };
      }
      applyGeometry();
    };

    const onResizeUp = () => {
      if (!activeResize) return;
      activeResize = null;
      frameEl.classList.remove('is-resizing');
      window.removeEventListener('pointermove', onResizeMove);
      window.removeEventListener('pointerup', onResizeUp);
      window.removeEventListener('pointercancel', onResizeUp);
      if (state.activeAppId) persistAppWindowState(state.activeAppId);
      scheduleSaveShellWindow(true);
    };

    const onHandleDown = (e) => {
      if (hostControlled || state.fullscreen || state.maximized) return;
      const dir = e.currentTarget.dataset.dir;
      if (!dir) return;
      e.preventDefault();
      e.stopPropagation();
      activeResize = {
        dir,
        startX: e.clientX,
        startY: e.clientY,
        startLeft: state.x ?? frameEl.offsetLeft,
        startTop: state.y ?? frameEl.offsetTop,
        startW: frameEl.offsetWidth,
        startH: frameEl.offsetHeight,
      };
      frameEl.classList.add('is-resizing');
      window.addEventListener('pointermove', onResizeMove);
      window.addEventListener('pointerup', onResizeUp);
      window.addEventListener('pointercancel', onResizeUp);
    };

    for (const h of handles) {
      h.addEventListener('pointerdown', onHandleDown);
    }

    // 标题栏自由拖拽与从最大化拖下还原
    const onHeaderDragMove = (e) => {
      if (!activeDrag) return;
      const moveDist = Math.hypot(e.clientX - activeDrag.startClientX, e.clientY - activeDrag.startClientY);
      if (!activeDrag.moved && moveDist < DRAG_THRESHOLD) return;

      if (hostControlled) {
        if (!activeDrag.moved) {
          activeDrag.moved = true;
          frameEl.classList.add('is-dragging');
          try { headerEl?.setPointerCapture?.(e.pointerId); } catch {}
          postToParent({
            type: 'dsh-phone:drag-start',
            screenX: e.screenX,
            screenY: e.screenY,
            ratioX: clamp(e.clientX / Math.max(1, window.innerWidth), 0.15, 0.85),
          });
        }
        postToParent({
          type: 'dsh-phone:drag-move',
          screenX: e.screenX,
          screenY: e.screenY,
          dx: e.screenX - activeDrag.startScreenX,
          dy: e.screenY - activeDrag.startScreenY,
        });
        return;
      }

      if (!activeDrag.moved) {
        activeDrag.moved = true;
        frameEl.classList.add('is-dragging');
        try { headerEl?.setPointerCapture?.(e.pointerId); } catch {}
        if (state.maximized) {
          const r = state.restoreRect;
          const restoredW = clamp(r?.width || WINDOW_PRESETS[state.mode].width, state.minWidth, getViewportBounds().maxW);
          const restoredH = clamp(r?.height || WINDOW_PRESETS[state.mode].height, state.minHeight, getViewportBounds().maxH);
          const stageRect = stageEl?.getBoundingClientRect() || { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
          const ratio = clamp((e.clientX - stageRect.left) / Math.max(1, stageRect.width), 0.15, 0.85);
          state.maximized = false;
          state.width = Math.round(restoredW);
          state.height = Math.round(restoredH);
          activeDrag.startLeft = Math.round(clamp(e.clientX - stageRect.left - restoredW * ratio, 0, Math.max(0, stageRect.width - restoredW)));
          activeDrag.startTop = Math.round(Math.max(0, e.clientY - stageRect.top - 18));
          activeDrag.startClientX = e.clientX;
          activeDrag.startClientY = e.clientY;
          onModeChange?.(state.mode, { ...state });
        }
      }

      const dx = e.clientX - activeDrag.startClientX;
      const dy = e.clientY - activeDrag.startClientY;
      const { stageW, stageH } = getStageSize();
      state.x = Math.round(clamp(activeDrag.startLeft + dx, 0, Math.max(0, stageW - state.width)));
      state.y = Math.round(clamp(activeDrag.startTop + dy, 0, Math.max(0, stageH - state.height)));
      state.hasUserPosition = true;
      activeDrag.nearTopMaximize = e.clientY <= (stageEl?.getBoundingClientRect().top || 0) + 8;
      applyGeometry();
    };

    const onHeaderDragUp = () => {
      if (!activeDrag) return;
      const wasMoved = activeDrag.moved;
      const wantTopMax = activeDrag.nearTopMaximize;
      const preDragRect = activeDrag.preDragRect || null;
      const pid = activeDrag.pointerId;
      activeDrag = null;
      frameEl.classList.remove('is-dragging');
      try { if (pid !== undefined) headerEl?.releasePointerCapture?.(pid); } catch {}
      window.removeEventListener('pointermove', onHeaderDragMove);
      window.removeEventListener('pointerup', onHeaderDragUp);
      window.removeEventListener('pointercancel', onHeaderDragUp);
      if (hostControlled) {
        if (wasMoved) postToParent({ type: 'dsh-phone:drag-end' });
        return;
      }
      if (wasMoved && wantTopMax) {
        toggleMaximize(true, preDragRect);
      } else if (wasMoved) {
        scheduleSaveShellWindow(true);
      }
    };

    const onHeaderDown = (e) => {
      if (e.button !== 0 || state.fullscreen || isInteractiveTarget(e.target)) return;
      const preDragRect = state.maximized && state.restoreRect
        ? { ...state.restoreRect }
        : {
            mode: state.mode,
            width: state.width,
            height: state.height,
            x: state.x ?? frameEl.offsetLeft,
            y: state.y ?? frameEl.offsetTop,
            hasUserPosition: state.hasUserPosition,
          };
      activeDrag = {
        pointerId: e.pointerId,
        startClientX: e.clientX,
        startClientY: e.clientY,
        startScreenX: e.screenX,
        startScreenY: e.screenY,
        startLeft: state.x ?? frameEl.offsetLeft,
        startTop: state.y ?? frameEl.offsetTop,
        preDragRect,
        moved: false,
        nearTopMaximize: false,
      };
      window.addEventListener('pointermove', onHeaderDragMove);
      window.addEventListener('pointerup', onHeaderDragUp);
      window.addEventListener('pointercancel', onHeaderDragUp);
    };

    const onHeaderDblClick = (e) => {
      if (state.fullscreen || isInteractiveTarget(e.target)) return;
      toggleMaximize();
    };

    if (headerEl) {
      headerEl.addEventListener('pointerdown', onHeaderDown);
      headerEl.addEventListener('dblclick', onHeaderDblClick);
    }

    const onWindowResize = () => applyGeometry({ silentParent: true });
    window.addEventListener('resize', onWindowResize);

    return () => {
      for (const h of handles) {
        h.removeEventListener('pointerdown', onHandleDown);
      }
      if (headerEl) {
        headerEl.removeEventListener('pointerdown', onHeaderDown);
        headerEl.removeEventListener('dblclick', onHeaderDblClick);
      }
      window.removeEventListener('resize', onWindowResize);
      window.removeEventListener('pointermove', onResizeMove);
      window.removeEventListener('pointerup', onResizeUp);
      window.removeEventListener('pointercancel', onResizeUp);
      window.removeEventListener('pointermove', onHeaderDragMove);
      window.removeEventListener('pointerup', onHeaderDragUp);
      window.removeEventListener('pointercancel', onHeaderDragUp);
    };
  }

  const unbindAll = bindStandaloneInteractions();
  applyGeometry();

  function restoreShellWindow(shellWin) {
    if (!shellWin || typeof shellWin !== 'object') return;
    if (WINDOW_PRESETS[shellWin.mode]) {
      state.mode = shellWin.mode;
    }
    if (typeof shellWin.width === 'number' && shellWin.width > 0) {
      state.width = shellWin.width;
    }
    if (typeof shellWin.height === 'number' && shellWin.height > 0) {
      state.height = shellWin.height;
    }
    if (typeof shellWin.x === 'number') state.x = shellWin.x;
    if (typeof shellWin.y === 'number') state.y = shellWin.y;
    const rawUserPos = shellWin.hasUserPosition ?? shellWin.customMoved;
    if (typeof rawUserPos === 'boolean') state.hasUserPosition = rawUserPos;
    if (shellWin.restoreRect && typeof shellWin.restoreRect === 'object') {
      state.restoreRect = {
        ...shellWin.restoreRect,
        hasUserPosition: Boolean(shellWin.restoreRect.hasUserPosition ?? shellWin.restoreRect.customMoved),
      };
    }
    state.maximized = Boolean(shellWin.maximized);
    if (!state.activeAppId && !state.maximized) {
      desktopWindowSize = {
        mode: inferModeFromWidth(state.width),
        width: state.width,
        height: state.height,
      };
    }
    if (hostControlled) {
      postToParent({
        type: 'dsh-phone:restore-shell-window',
        mode: state.mode,
        width: state.width,
        height: state.height,
        x: state.x,
        y: state.y,
        hasUserPosition: state.hasUserPosition,
        maximized: state.maximized,
        restoreRect: state.restoreRect,
      });
    }
    applyGeometry({ silentParent: hostControlled });
    if (!hostControlled) {
      onModeChange?.(state.mode, { ...state });
    }
  }

  return {
    setMode,
    toggleMaximize,
    restoreShellWindow,
    setActiveAppWindow,
    setFullscreen,
    setTabletBackdrop,
    syncFromHostBounds,
    applyGeometry,
    getState() {
      return { ...state };
    },
    destroy() {
      clearTimeout(shellSaveTimer);
      unbindAll();
    },
  };
}
