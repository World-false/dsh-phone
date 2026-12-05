/**
 * 窗口管理：三档形态切换（小手机 / 大手机 / 居中平板）、四边四角拖拽缩放与每应用常用尺寸记忆。
 */

export const WINDOW_PRESETS = Object.freeze({
  mini: { width: 280, height: 420, label: '小手机' },
  large: { width: 430, height: 780, label: '大手机' },
  tablet: { width: 900, height: 660, label: '居中平板' },
});

const DEFAULT_MIN_WIDTH = 260;
const DEFAULT_MIN_HEIGHT = 380;
const VIEWPORT_PADDING = 24;

function clamp(val, min, max) {
  return Math.min(max, Math.max(min, val));
}

export function createWindowManager({
  frameEl,
  stageEl,
  api,
  isDshHost = false,
  onModeChange,
  onResize,
  onWindowStateSaved,
} = {}) {
  const state = {
    mode: 'mini',
    width: WINDOW_PRESETS.mini.width,
    height: WINDOW_PRESETS.mini.height,
    minWidth: DEFAULT_MIN_WIDTH,
    minHeight: DEFAULT_MIN_HEIGHT,
    fullscreen: false,
    tabletBackdrop: true,
    activeAppId: null,
  };

  function getViewportBounds() {
    if (isDshHost) {
      return { maxW: 1400, maxH: 1200 };
    }
    const maxW = Math.max(state.minWidth, (stageEl?.clientWidth || window.innerWidth) - VIEWPORT_PADDING);
    const maxH = Math.max(state.minHeight, (stageEl?.clientHeight || window.innerHeight) - VIEWPORT_PADDING);
    return { maxW, maxH };
  }

  function applyGeometry() {
    if (!frameEl) return;
    if (isDshHost) {
      state.width = Math.round(Math.max(state.minWidth, state.width));
      state.height = Math.round(Math.max(state.minHeight, state.height));
      frameEl.style.width = '100%';
      frameEl.style.height = '100%';
    } else {
      const { maxW, maxH } = getViewportBounds();
      state.width = Math.round(clamp(state.width, state.minWidth, maxW));
      state.height = Math.round(clamp(state.height, state.minHeight, maxH));
      frameEl.style.width = `${state.width}px`;
      frameEl.style.height = `${state.height}px`;
    }

    frameEl.classList.toggle('mode-mini', state.mode === 'mini');
    frameEl.classList.toggle('mode-large', state.mode === 'large');
    frameEl.classList.toggle('mode-tablet', state.mode === 'tablet');
    frameEl.classList.toggle('is-fullscreen', state.fullscreen);

    if (stageEl && !isDshHost) {
      stageEl.classList.toggle('tablet-backdrop', state.mode === 'tablet' && state.tabletBackdrop);
    }

    onResize?.({
      mode: state.mode,
      width: state.width,
      height: state.height,
      fullscreen: state.fullscreen,
    });
  }

  async function persistAppWindowState(appId) {
    if (!appId) return;
    const nextState = {
      mode: state.mode,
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
    if (options.exitFullscreen !== false) {
      state.fullscreen = false;
    }
    applyGeometry();
    onModeChange?.(resolvedMode, { ...state });

    const targetAppId = options.persistForAppId ?? state.activeAppId;
    if (options.persist !== false && targetAppId) {
      persistAppWindowState(targetAppId);
    }
  }

  function setActiveAppWindow(app, globalConfig = {}) {
    if (!app) {
      state.activeAppId = null;
      state.minWidth = DEFAULT_MIN_WIDTH;
      state.minHeight = DEFAULT_MIN_HEIGHT;
      const defaultMode = globalConfig.defaultWindowMode || 'mini';
      setMode(defaultMode, { persist: false });
      return;
    }

    state.activeAppId = app.id;
    const winManifest = app.manifest?.window || {};
    state.minWidth = Math.max(DEFAULT_MIN_WIDTH, Number(winManifest.minWidth) || DEFAULT_MIN_WIDTH);
    state.minHeight = Math.max(DEFAULT_MIN_HEIGHT, Number(winManifest.minHeight) || DEFAULT_MIN_HEIGHT);

    const saved = app.windowState;
    const targetMode = saved?.mode || winManifest.defaultMode || globalConfig.defaultWindowMode || 'mini';
    setMode(targetMode, {
      width: typeof saved?.width === 'number' ? saved.width : undefined,
      height: typeof saved?.height === 'number' ? saved.height : undefined,
      persist: false,
    });
  }

  function setFullscreen(enabled) {
    state.fullscreen = Boolean(enabled);
    applyGeometry();
  }

  function setTabletBackdrop(enabled) {
    state.tabletBackdrop = Boolean(enabled);
    applyGeometry();
  }

  function bindResizeHandles() {
    if (!frameEl) return () => {};
    const handles = Array.from(frameEl.querySelectorAll('.resize-handle[data-dir]'));
    let activeDrag = null;

    const onPointerMove = (e) => {
      if (!activeDrag) return;
      const dx = e.clientX - activeDrag.startX;
      const dy = e.clientY - activeDrag.startY;
      const dir = activeDrag.dir;
      const { maxW, maxH } = getViewportBounds();

      // 居中布局下左右/上下对称拖动手柄，按双倍位移保持手感自然
      let nextW = activeDrag.startW;
      let nextH = activeDrag.startH;
      if (dir.includes('e')) nextW = activeDrag.startW + dx * 2;
      if (dir.includes('w')) nextW = activeDrag.startW - dx * 2;
      if (dir.includes('s')) nextH = activeDrag.startH + dy * 2;
      if (dir.includes('n')) nextH = activeDrag.startH - dy * 2;

      state.width = Math.round(clamp(nextW, state.minWidth, maxW));
      state.height = Math.round(clamp(nextH, state.minHeight, maxH));
      applyGeometry();
    };

    const onPointerUp = () => {
      if (!activeDrag) return;
      activeDrag = null;
      frameEl.classList.remove('is-resizing');
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      if (state.activeAppId) {
        persistAppWindowState(state.activeAppId);
      }
    };

    const onHandleDown = (e) => {
      if (state.fullscreen) return;
      const dir = e.currentTarget.dataset.dir;
      if (!dir) return;
      e.preventDefault();
      activeDrag = {
        dir,
        startX: e.clientX,
        startY: e.clientY,
        startW: frameEl.offsetWidth,
        startH: frameEl.offsetHeight,
      };
      frameEl.classList.add('is-resizing');
      window.addEventListener('pointermove', onPointerMove);
      window.addEventListener('pointerup', onPointerUp);
    };

    for (const h of handles) {
      h.addEventListener('pointerdown', onHandleDown);
    }

    const onWindowResize = () => applyGeometry();
    window.addEventListener('resize', onWindowResize);

    return () => {
      for (const h of handles) {
        h.removeEventListener('pointerdown', onHandleDown);
      }
      window.removeEventListener('resize', onWindowResize);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
    };
  }

  const unbindHandles = bindResizeHandles();
  applyGeometry();

  return {
    setMode,
    setActiveAppWindow,
    setFullscreen,
    setTabletBackdrop,
    applyGeometry,
    getState() {
      return { ...state };
    },
    destroy() {
      unbindHandles();
    },
  };
}
