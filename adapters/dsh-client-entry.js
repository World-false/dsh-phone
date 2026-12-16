/**
 * DSH 小手机 — DSH 浏览器端 Cordis 插件入口（懒加载 CJS 格式，零构建依赖，明文可读）。
 * 注入 shell.overlay（40×40 主题跟随圆按钮 + Windows 级自由拖拽/八向缩放/最大化小手机浮窗）
 * 与 conversation.input.dock（快捷按钮），并通过 /dsh-phone/api/host-bridge/* 双向桥接状态。
 */
/* global window, document, EventSource, ResizeObserver, InputEvent, fetch */

window.__ModuleLoader__.load({
  id: 'dsh-phone',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    const React = require('react');
    const h = React.createElement;
    const { useEffect, useLayoutEffect, useRef, useState } = React;

    const BASE = '/dsh-phone';
    const COVERED_GAP = 420;
    const FAB_OFFSET = 20;
    const DEFAULT_BOTTOM = 24;
    const DOCKED_COMPOSER_MAX_GAP = 120;
    const PANEL_VIEWPORT_GUARD = 432;
    const MINI_DEFAULT = { width: 280, height: 420 };
    const LARGE_DEFAULT = { width: 430, height: 780 };
    const TABLET_DEFAULT = { width: 900, height: 660 };
    const RESIZE_DIRS = ['n', 's', 'w', 'e', 'nw', 'ne', 'sw', 'se'];

    const CSS = [
      '.dphp-layer{position:fixed;inset:0;pointer-events:none;z-index:60;font-family:var(--dsw-font-family,system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif)}',
      '.dphp-root{position:fixed;right:12px;bottom:96px;width:264px;height:40px;pointer-events:none;opacity:1;transition:opacity 160ms ease-out}',
      '.dphp-root[data-hidden="true"]{opacity:0;pointer-events:none}',
      '.dphp-fab{position:absolute;right:0;bottom:0;width:40px;height:40px;border-radius:50%;display:grid;place-items:center;',
      'pointer-events:auto;cursor:pointer;padding:0;border:1px solid var(--dsw-alias-border-l1,rgba(15,23,42,0.16));',
      'background:var(--dsw-alias-bg-layer-1,#ffffff);color:var(--dsw-alias-label-secondary,#475569);',
      'box-shadow:0 2px 8px rgba(0,0,0,0.10);',
      'transition:transform 120ms cubic-bezier(0.23,1,0.32,1),background-color 120ms ease,color 120ms ease,opacity 140ms ease-out;',
      'animation:dphp-fab-in 200ms cubic-bezier(0.23,1,0.32,1)}',
      '.dphp-fab:hover{color:var(--dsw-alias-label-primary,#0f172a);background:var(--dsw-alias-interactive-bg-hover,rgba(15,23,42,0.06))}',
      '.dphp-fab:active{transform:scale(0.94)}',
      '.dphp-fab[data-open="true"]{opacity:0;pointer-events:none}',
      '.dphp-fabdot{position:absolute;right:6px;top:6px;width:6px;height:6px;border-radius:50%;',
      'background:var(--dsw-alias-brand-primary,#2563eb);opacity:0;transition:opacity 160ms ease-out;pointer-events:none}',
      '.dphp-fabdot[data-on="true"]{opacity:1}',
      '@keyframes dphp-fab-in{from{opacity:0;transform:scale(0.9) translateY(6px)}to{opacity:1;transform:scale(1) translateY(0)}}',
      '.dphp-backdrop{position:fixed;inset:0;background:rgba(15,23,42,0.32);backdrop-filter:blur(3px);opacity:0;pointer-events:none;transition:opacity 180ms ease-out}',
      '.dphp-backdrop[data-show="true"]{opacity:1;pointer-events:auto}',
      '.dphp-panel{box-sizing:border-box;position:fixed;right:12px;bottom:96px;border-radius:16px;overflow:hidden;',
      'border:1px solid var(--dsw-alias-border-l1,rgba(15,23,42,0.14));',
      'background:var(--dsw-alias-bg-layer-1,#ffffff);',
      'box-shadow:0 18px 46px rgba(0,0,0,0.20),0 2px 8px rgba(0,0,0,0.10);',
      'pointer-events:auto;transform-origin:bottom right;',
      'transition:opacity 180ms ease-out,transform 200ms cubic-bezier(0.22,1,0.36,1),width 180ms cubic-bezier(0.22,1,0.36,1),height 180ms cubic-bezier(0.22,1,0.36,1),left 180ms cubic-bezier(0.22,1,0.36,1),top 180ms cubic-bezier(0.22,1,0.36,1),border-radius 180ms ease}',
      '.dphp-panel[data-center="true"]{left:50% !important;top:50% !important;right:auto !important;bottom:auto !important;transform-origin:center center;transform:translate(-50%,-50%) scale(1)}',
      '.dphp-panel[data-maximized="true"]{left:0 !important;top:0 !important;right:auto !important;bottom:auto !important;width:100% !important;height:100% !important;border-radius:0;border-width:0}',
      '.dphp-panel[data-interacting="true"]{transition:none !important}',
      '.dphp-panel[data-resizing="true"] .dphp-iframe{pointer-events:none}',
      '.dphp-panel[data-open="false"]{opacity:0;visibility:hidden;pointer-events:none;transform:translateY(10px) scale(0.96)}',
      '.dphp-panel[data-center="true"][data-open="false"]{transform:translate(-50%,-48%) scale(0.96)}',
      '.dphp-iframe{display:block;width:100%;height:100%;border:0;background:transparent}',
      '.dphp-rh{position:absolute;z-index:20}',
      '.dphp-rh[data-dir="n"]{top:-3px;left:10px;right:10px;height:7px;cursor:ns-resize}',
      '.dphp-rh[data-dir="s"]{bottom:-3px;left:10px;right:10px;height:7px;cursor:ns-resize}',
      '.dphp-rh[data-dir="w"]{left:-3px;top:10px;bottom:10px;width:7px;cursor:ew-resize}',
      '.dphp-rh[data-dir="e"]{right:-3px;top:10px;bottom:10px;width:7px;cursor:ew-resize}',
      '.dphp-rh[data-dir="nw"]{top:-3px;left:-3px;width:12px;height:12px;cursor:nwse-resize}',
      '.dphp-rh[data-dir="ne"]{top:-3px;right:-3px;width:12px;height:12px;cursor:nesw-resize}',
      '.dphp-rh[data-dir="sw"]{bottom:-3px;left:-3px;width:12px;height:12px;cursor:nesw-resize}',
      '.dphp-rh[data-dir="se"]{bottom:-3px;right:-3px;width:12px;height:12px;cursor:nwse-resize}',
      '.dphp-panel[data-maximized="true"] .dphp-rh{display:none}',
      '.dphp-draft-dialog{box-sizing:border-box;width:min(420px,calc(100vw - 24px));max-height:calc(100dvh - 24px);overflow:auto;padding:20px;border-radius:16px;border:1px solid var(--dsw-alias-border-l1,#c7d0e0);background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#0f172a);font:14px/1.55 system-ui,sans-serif;box-shadow:0 16px 48px #14203447}',
      '.dphp-draft-dialog::backdrop{background:#111c3880}',
      '.dphp-draft-dialog h2{font-size:17px;margin:0 0 8px}',
      '.dphp-draft-dialog p{margin:0 0 16px}',
      '.dphp-draft-actions{display:flex;justify-content:flex-end;gap:8px;flex-wrap:wrap}',
      '.dphp-draft-actions button{padding:8px 11px;min-height:36px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1,#b5c0d2);background:transparent;color:inherit;cursor:pointer}',
      '.dphp-draft-actions button[data-choice="append"]{background:#2253ba;color:white;border-color:#2253ba}',
      '.dphp-draft-actions button:focus-visible{outline:2px solid #5d8ffd;outline-offset:2px}',
    ].join('');

    function clamp(val, min, max) {
      if (max < min) return min;
      return Math.min(max, Math.max(min, val));
    }

    function viewportSize() {
      return { width: Math.max(1, window.innerWidth || 1280), height: Math.max(1, window.innerHeight || 800) };
    }

    function fitPanelSize(s, viewport = viewportSize()) {
      const preset = s.mode === 'tablet' ? TABLET_DEFAULT : s.mode === 'large' ? LARGE_DEFAULT : MINI_DEFAULT;
      const maxW = Math.max(1, viewport.width - 16);
      const maxH = Math.max(1, viewport.height - 16);
      return {
        width: Math.round(clamp(s.width || preset.width, Math.min(maxW, 260), maxW)),
        height: Math.round(clamp(s.height || preset.height, Math.min(maxH, 360), maxH)),
        maxW, maxH,
      };
    }

    function inferModeFromWidth(w) {
      if (w >= 680) return 'tablet';
      if (w >= 350) return 'large';
      return 'mini';
    }

    function createSimpleStore(initialValue) {
      let value = initialValue;
      const listeners = new Set();
      return {
        getSnapshot() {
          return value;
        },
        set(next) {
          value = typeof next === 'function' ? next(value) : next;
          for (const fn of listeners) {
            try {
              fn();
            } catch {
              // 忽略订阅回调异常
            }
          }
        },
        subscribe(fn) {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
      };
    }

    function useStore(store) {
      return React.useSyncExternalStore(
        store.subscribe,
        store.getSnapshot,
        store.getSnapshot
      );
    }

    function resolveThemeMode(ctx) {
      try {
        const themeSvc = ctx.get('theme');
        const snap = themeSvc?.getTheme?.();
        const scheme = snap?.active?.colorScheme;
        if (scheme === 'dark' || scheme === 'light') return scheme;
      } catch {
        // 忽略可选服务异常
      }
      if (typeof document !== 'undefined' && document.body?.hasAttribute('data-ds-dark-theme')) {
        return 'dark';
      }
      try {
        if (typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) {
          return 'dark';
        }
      } catch {
        // ignore
      }
      return 'light';
    }

    function resolveLocaleId(ctx) {
      try {
        const localeSvc = ctx.get('locale');
        const snap = localeSvc?.getLocale?.();
        if (typeof snap?.active === 'string' && snap.active) return snap.active;
      } catch {
        // 忽略可选服务异常
      }
      return (typeof navigator !== 'undefined' && navigator.language) || 'zh-CN';
    }

    const composerSessions = new Map();
    function resolveActiveSessionInfo(ctx) {
      let activeSessionId = null;
      let assistantBusy = false;
      try {
        const sessionsSvc = ctx.get('sessions');
        const listSnap = sessionsSvc?.list?.getSnapshot?.();
        const byId = listSnap?.byId || {};
        const visibleIds = [...composerSessions.keys()];
        const retained = Object.values(byId).filter((row) => (row?.retainedBy?.mainView ?? 0) > 0);
        const selected = retained.find((row) => visibleIds.includes(row.id));
        if (selected) activeSessionId = selected.id;
        else if (visibleIds.length === 1) activeSessionId = visibleIds[0];
        else if (visibleIds.length === 0 && retained.length === 1) activeSessionId = retained[0].id;
        const uiSessionSvc = ctx.get('uiSession');
        const statusSnap = uiSessionSvc?.sessionStatus?.getSnapshot?.();
        if (activeSessionId && statusSnap && typeof statusSnap.get === 'function') {
          assistantBusy = Boolean(statusSnap.get(activeSessionId)?.running);
        }
      } catch {
        // 忽略可选服务异常
      }
      return { activeSessionId, assistantBusy };
    }

    function activeComposer(ctx) {
      const { activeSessionId } = resolveActiveSessionInfo(ctx);
      if (!activeSessionId || !composerSessions.has(activeSessionId)) return { error: 'DSH_NO_WORKSPACE' };
      try {
        const input = ctx.conversation?.input || ctx.get('conversation')?.input;
        const binding = (ctx.sessions || ctx.get('sessions'))?.binding?.(activeSessionId);
        if (binding && typeof input?.requestDraftInitialization === 'function') return { input, binding };
      } catch {
        // 不回退到比较模糊的 textarea / contenteditable 查询，避免写入无关输入框。
      }
      return { error: 'DSH_UNAVAILABLE' };
    }

    let pendingDraftDialog = null;

    function chooseDraftConflict() {
      if (pendingDraftDialog) return Promise.resolve('cancel');
      return new Promise((resolve) => {
        const dialog = document.createElement('dialog');
        dialog.className = 'dphp-draft-dialog';
        dialog.setAttribute('aria-labelledby', 'dphp-draft-title');
        const title = document.createElement('h2');
        title.id = 'dphp-draft-title';
        title.textContent = '保留未发送的草稿？';
        const detail = document.createElement('p');
        detail.textContent = '这个对话已有未发送的内容。你可以把便签追加到末尾、替换原文字，或者保持原样。不会发送消息。';
        const actions = document.createElement('div');
        actions.className = 'dphp-draft-actions';
        const previousFocus = document.activeElement;
        let timer;
        function finish(choice) {
          if (pendingDraftDialog !== dialog) return;
          pendingDraftDialog = null;
          clearTimeout(timer);
          dialog.close();
          dialog.remove();
          if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
          resolve(choice);
        }
        for (const [choice, label] of [
          ['cancel', '取消'], ['replace', '替换原文字'], ['append', '追加到末尾'],
        ]) {
          const button = document.createElement('button');
          button.type = 'button';
          button.textContent = label;
          button.dataset.choice = choice;
          if (choice === 'cancel') button.autofocus = true;
          button.addEventListener('click', () => finish(choice));
          actions.appendChild(button);
        }
        dialog.append(title, detail, actions);
        dialog.addEventListener('cancel', (event) => {
          event.preventDefault();
          finish('cancel');
        });
        dialog.addEventListener('keydown', (event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            finish('cancel');
          }
        });
        pendingDraftDialog = dialog;
        document.body.appendChild(dialog);
        try {
          dialog.showModal();
          actions.querySelector('[data-choice="cancel"]').focus();
          timer = setTimeout(() => finish('timeout'), 120000);
        } catch {
          finish('cancel');
        }
      });
    }

    async function tryFillInput(ctx, text, acknowledgePhase) {
      const { input, binding, error } = activeComposer(ctx);
      if (error) return {
        error, message: error === 'DSH_NO_WORKSPACE'
          ? '请先打开一个 DSH 工作区，再将便签内容填入对话框。'
          : '当前 DSH 输入框暂不可用，请复制便签后手动粘贴。',
      };
      const tryDraft = (whenDraftExists) => input.requestDraftInitialization(binding, { prompt: String(text ?? ''), whenDraftExists });
      const busy = { error: 'DSH_DRAFT_BUSY', message: 'DSH 输入框正在处理另一项操作，原草稿未改动。请稍后重试。' };
      const initial = tryDraft('keep');
      if (initial === 'applied') return { filled: true, mode: 'keep' };
      if (initial !== 'preserved') return busy;
      const readSnapshot = () => input.for?.(binding.ctx)?.state?.getSnapshot?.();
      const baseline = readSnapshot();
      if (!baseline) return { error: 'DSH_UNAVAILABLE', message: '无法安全确认原草稿，请复制便签后手动粘贴。' };
      if (!await acknowledgePhase('awaiting_draft')) return { cancelled: true };
      const choice = await chooseDraftConflict();
      if (choice === 'timeout') return { error: 'AUTHORIZATION_TIMEOUT', message: '草稿确认等待超时，未改动草稿。请重新操作。' };
      if (choice === 'cancel' || !await acknowledgePhase('executing_draft')) return { cancelled: true };
      // 确认只作用于同一代会话与同一份草稿，拒绝覆盖确认期间发生的编辑。
      const current = activeComposer(ctx);
      const snapshot = current.binding === binding ? readSnapshot() : null;
      if (!snapshot || snapshot.draftRev !== baseline.draftRev ||
          JSON.stringify(snapshot.attachmentIds) !== JSON.stringify(baseline.attachmentIds)) {
        return { error: 'DSH_DRAFT_CHANGED', message: '当前对话或草稿已变更，未执行填入。请重新操作。' };
      }
      return tryDraft(choice) === 'applied' ? { filled: true, mode: choice } : busy;
    }

    async function postBridge(subPath, payload) {
      try {
        const response = await fetch(`${BASE}/api/host-bridge/${subPath}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          body: JSON.stringify(payload || {}),
        });
        return response.ok ? await response.json() : null;
      } catch {
        // 避免后端未就绪或页面卸载时抛出未捕获异常
        return null;
      }
    }

    function apply(ctx) {
      const frontendId = globalThis.crypto?.randomUUID?.() || `phone-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const uiStore = createSimpleStore({
        open: false,
        mode: 'mini',
        width: MINI_DEFAULT.width,
        height: MINI_DEFAULT.height,
        x: null,
        y: null,
        hasUserPosition: false,
        maximized: false,
        fullscreen: false,
        restoreRect: null,
        interacting: false,
        resizing: false,
        runningCount: 0,
        composerAvailable: null,
      });
      const quickButtonsStore = createSimpleStore([]);

      function collectHostState() {
        const theme = resolveThemeMode(ctx);
        const locale = resolveLocaleId(ctx);
        const { activeSessionId, assistantBusy } = resolveActiveSessionInfo(ctx);
        return {
          theme,
          locale,
          assistantBusy,
          activeSessionId,
          capabilities: {
            appearance: true,
            fillInput: true,
            registerQuickButton: true,
            status: true,
          },
        };
      }

      function pushHostState() {
        const state = collectHostState();
        const available = Boolean(activeComposer(ctx).binding);
        if (uiStore.getSnapshot().composerAvailable !== available) {
          uiStore.set((snap) => ({ ...snap, composerAvailable: available }));
        }
        postBridge('state', state);
      }

      // 1. 监听 DSH 主题、语言与会话运行状态
      ctx.effect(() => {
        const disposers = [];
        if (typeof ctx.on === 'function') {
          disposers.push(ctx.on('theme/change', pushHostState));
          disposers.push(ctx.on('locale/change', pushHostState));
        }

        const bindSub = (svcName, getter) => {
          try {
            const svc = ctx.get(svcName);
            const observable = getter(svc);
            if (observable && typeof observable.subscribe === 'function') {
              disposers.push(observable.subscribe(pushHostState));
            }
          } catch {
            // 忽略可选服务缺失
          }
        };

        bindSub('sessions', (s) => s?.list);
        bindSub('uiSession', (s) => s?.sessionStatus);

        pushHostState();
        return () => {
          for (const d of disposers) {
            try {
              if (typeof d === 'function') d();
            } catch {
              // ignore
            }
          }
        };
      }, 'dsh-phone: host state sync');

      // 2. 建立后端下行指令 SSE 通道
      ctx.effect(() => {
        if (typeof EventSource === 'undefined') return undefined;
        const es = new EventSource(`${BASE}/api/host-bridge/commands?clientId=${encodeURIComponent(frontendId)}`);
        es.onopen = () => pushHostState();

        const handleCommand = async (rawPayload) => {
          let cmd = rawPayload;
          if (typeof rawPayload === 'string') {
            try {
              cmd = JSON.parse(rawPayload);
            } catch {
              return;
            }
          }
          if (!cmd || !cmd.commandId) return;

          const { commandId, action, payload } = cmd;
          try {
            let data = null;
            if (action === 'fillInput') {
              const acknowledgePhase = async (phase) => {
                const result = await postBridge('result', { commandId, clientId: frontendId, phase });
                return result?.matched === true;
              };
              const res = await tryFillInput(ctx, payload?.text ?? '', acknowledgePhase);
              if (res.error) {
                await postBridge('result', {
                  commandId, clientId: frontendId, ok: false,
                  error: { code: res.error, message: res.message },
                });
                return;
              }
              data = res;
            } else if (action === 'registerQuickButton') {
              const btn = {
                appId: String(payload?.appId || 'unknown'),
                id: String(payload?.id || ''),
                label: String(payload?.label || ''),
                icon: payload?.icon ? String(payload.icon) : '',
                temporary: Boolean(payload?.temporary),
                instanceToken: payload?.temporary && payload?.instanceToken ? String(payload.instanceToken) : null,
              };
              if (!btn.id || !btn.label) {
                await postBridge('result', {
                  commandId,
                  ok: false,
                  error: { code: 'INVALID_PARAMS', message: 'registerQuickButton 需要 id 和 label' },
                });
                return;
              }
              quickButtonsStore.set((prev) => {
                const idx = prev.findIndex((x) => x.appId === btn.appId && x.id === btn.id);
                if (idx >= 0) {
                  const next = prev.slice();
                  next[idx] = btn;
                  return next;
                }
                return [...prev, btn];
              });
              data = { registered: true, button: btn };
            } else if (action === 'unregisterQuickButton') {
              if (Array.isArray(payload?.buttons)) {
                quickButtonsStore.set(payload.buttons.map((b) => ({ ...b })));
              } else {
                const temporaryOnly = Boolean(payload?.temporaryOnly);
                const instanceToken = payload?.instanceToken ? String(payload.instanceToken) : null;
                quickButtonsStore.set((prev) =>
                  prev.filter((x) => {
                    if (payload?.appId && x.appId !== payload.appId) return true;
                    if (payload?.id && x.id !== String(payload.id)) return true;
                    if (temporaryOnly && !x.temporary) return true;
                    if (instanceToken && x.instanceToken !== instanceToken) return true;
                    return false;
                  })
                );
              }
              data = { unregistered: true };
            } else if (action === 'getAppearance') {
              data = { theme: resolveThemeMode(ctx), lang: resolveLocaleId(ctx) };
            } else if (action === 'readStatus') {
              const info = resolveActiveSessionInfo(ctx);
              data = { busy: info.assistantBusy, activeSessionId: info.activeSessionId };
            } else if (action === 'openPhone') {
              uiStore.set((s) => ({ ...s, open: true }));
              data = { open: true };
            } else if (action === 'closePhone') {
              uiStore.set((s) => ({ ...s, open: false }));
              data = { open: false };
            } else if (action === 'togglePhone') {
              uiStore.set((s) => ({ ...s, open: !s.open }));
              data = { open: uiStore.getSnapshot().open };
            } else if (action === 'switchSession' && payload?.sessionId) {
              const navSvc = ctx.get('navigation');
              if (typeof navSvc?.openSession === 'function') {
                await navSvc.openSession(payload.sessionId);
                data = { switched: true, sessionId: payload.sessionId };
              } else {
                data = { switched: false };
              }
            } else {
              await postBridge('result', {
                commandId,
                ok: false,
                error: { code: 'DSH_UNAVAILABLE', message: `未知指令: ${action}` },
              });
              return;
            }

            await postBridge('result', { commandId, clientId: frontendId, ok: true, data });
          } catch (err) {
            await postBridge('result', {
              commandId,
              clientId: frontendId,
              ok: false,
              error: { code: 'INTERNAL_ERROR', message: err?.message || '前端桥接执行失败' },
            });
          }
        };

        es.addEventListener('command', (ev) => handleCommand(ev.data));
        es.onmessage = (ev) => handleCommand(ev.data);
        const handleQuickButtonsSync = (ev) => {
          try {
            const parsed = JSON.parse(ev.data);
            const list = Array.isArray(parsed) ? parsed : parsed?.buttons;
            if (Array.isArray(list)) quickButtonsStore.set(list);
          } catch {
            // ignore
          }
        };
        es.addEventListener('quickButtonsSync', handleQuickButtonsSync);
        es.addEventListener('quickButtons', handleQuickButtonsSync);

        return () => es.close();
      }, 'dsh-phone: host bridge commands SSE');

      // 3. 注入右下角 40×40 圆按钮与可自由拖动/缩放的小手机浮窗（shell.overlay）
      function PhoneOverlay() {
        const ui = useStore(uiStore);
        const [viewport, setViewport] = useState(viewportSize);
        const rootRef = useRef(null);
        const panelRef = useRef(null);
        const iframeRef = useRef(null);
        const openRef = useRef(ui.open);
        openRef.current = ui.open;
        const modeRef = useRef(ui.mode);
        modeRef.current = ui.mode;
        const dragOriginRef = useRef(null);

        function getPanelCurrentRect() {
          const snap = uiStore.getSnapshot();
          const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
          const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
          if (typeof panelRef.current?.getBoundingClientRect === 'function') {
            const rect = panelRef.current.getBoundingClientRect();
            if (rect && rect.width > 0 && rect.height > 0) {
              return { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
            }
          }
          const { width: w, height: hVal } = fitPanelSize(snap);
          return {
            x: typeof snap.x === 'number' ? snap.x : Math.max(12, vw - w - 16),
            y: typeof snap.y === 'number' ? snap.y : Math.max(12, vh - hVal - 96),
            width: w,
            height: hVal,
          };
        }

        function postHostBounds(nextSnap, opts = {}) {
          const target = iframeRef.current?.contentWindow;
          if (!target) return;
          const s = nextSnap || uiStore.getSnapshot();
          const { maxW, maxH } = fitPanelSize(s);
          try {
            target.postMessage(
              {
                type: 'dsh-phone:host-bounds',
                maxW, maxH,
                width: s.width,
                height: s.height,
                x: s.x,
                y: s.y,
                mode: s.mode,
                maximized: Boolean(s.maximized),
                hasUserPosition: Boolean(s.hasUserPosition),
                restoreRect: s.restoreRect,
                commit: Boolean(opts?.commit),
              },
              '*'
            );
          } catch {
            // ignore
          }
        }

        function applyToggleMaximize(forceNext = null, customRestoreRect = null) {
          const s = uiStore.getSnapshot();
          const nextMax = forceNext === null ? !s.maximized : Boolean(forceNext);
          if (nextMax === s.maximized) return;
          if (nextMax) {
            const rect = getPanelCurrentRect();
            uiStore.set((prev) => ({
              ...prev,
              maximized: true,
              restoreRect: customRestoreRect
                ? { ...customRestoreRect }
                : {
                    mode: prev.mode,
                    width: prev.width,
                    height: prev.height,
                    x: prev.hasUserPosition && Number.isFinite(prev.x) ? prev.x : Math.round(rect.x),
                    y: prev.hasUserPosition && Number.isFinite(prev.y) ? prev.y : Math.round(rect.y),
                    hasUserPosition: prev.hasUserPosition,
                  },
            }));
          } else {
            const r = s.restoreRect;
            uiStore.set((prev) => ({
              ...prev,
              maximized: false,
              mode: r?.mode || prev.mode,
              width: r?.width || prev.width,
              height: r?.height || prev.height,
              x: typeof r?.x === 'number' ? r.x : prev.x,
              y: typeof r?.y === 'number' ? r.y : prev.y,
              hasUserPosition: Boolean(r?.hasUserPosition ?? r?.customPos),
            }));
          }
          postHostBounds(uiStore.getSnapshot(), { commit: true });
        }

        // 监听小手机 iframe 同步的窗口状态、Windows 拖动与收起指令
        useEffect(() => {
          const onMessage = (event) => {
            const iframeWin = iframeRef.current?.contentWindow;
            if (iframeWin && event?.source && event.source !== iframeWin) return;
            const data = event?.data;
            if (!data || typeof data !== 'object') return;

            if (data.type === 'dsh-phone:collapse') {
              uiStore.set((s) => ({ ...s, open: false }));
              return;
            }
            if (data.type === 'dsh-phone:toggle-maximize') {
              applyToggleMaximize(typeof data.maximized === 'boolean' ? data.maximized : null);
              return;
            }
            if (data.type === 'dsh-phone:restore-shell-window') {
              const s = uiStore.getSnapshot();
              if (s.interacting || s.resizing) return;
              const nextW = Number.isFinite(data.width) && data.width > 0 ? Math.round(data.width) : s.width;
              const nextH = Number.isFinite(data.height) && data.height > 0 ? Math.round(data.height) : s.height;
              const hasUserPos = typeof data.hasUserPosition === 'boolean' ? data.hasUserPosition : s.hasUserPosition;
              const nextX = typeof data.x === 'number' && Number.isFinite(data.x)
                ? Math.round(data.x)
                : s.x;
              const nextY = typeof data.y === 'number' && Number.isFinite(data.y)
                ? Math.round(data.y)
                : s.y;
              uiStore.set((prev) => ({
                ...prev,
                mode: inferModeFromWidth(nextW),
                width: nextW,
                height: nextH,
                x: nextX,
                y: nextY,
                hasUserPosition: Boolean(hasUserPos),
                maximized: Boolean(data.maximized),
                restoreRect: data.restoreRect && typeof data.restoreRect === 'object'
                  ? {
                      ...data.restoreRect,
                      hasUserPosition: Boolean(data.restoreRect.hasUserPosition ?? data.restoreRect.customPos),
                    }
                  : prev.restoreRect,
              }));
              postHostBounds(uiStore.getSnapshot(), { commit: false });
              return;
            }
            if (data.type === 'dsh-phone:drag-start') {
              const rect = getPanelCurrentRect();
              const snap = uiStore.getSnapshot();
              if (snap.maximized) {
                const r = snap.restoreRect;
                const vw = window.innerWidth || 1280;
                const { width: w, height: hVal } = fitPanelSize({ ...snap, ...r });
                const ratioX = typeof data.ratioX === 'number' ? clamp(data.ratioX, 0.15, 0.85) : 0.5;
                const nx = Math.round(clamp(rect.x + rect.width * ratioX - w * ratioX, 0, Math.max(0, vw - w)));
                const preDragRect = r
                  ? { ...r }
                  : { mode: inferModeFromWidth(w), width: w, height: hVal, x: nx, y: 8, hasUserPosition: Boolean(snap.hasUserPosition) };
                dragOriginRef.current = { startX: nx, startY: 8, width: w, height: hVal, preDragRect };
                uiStore.set((s) => ({
                  ...s,
                  maximized: false,
                  width: w,
                  height: hVal,
                  x: nx,
                  y: 8,
                  hasUserPosition: true,
                  interacting: true,
                }));
              } else {
                const startX = Math.round(rect.x);
                const startY = Math.round(rect.y);
                const curW = Math.round(rect.width);
                const curH = Math.round(rect.height);
                const preDragRect = {
                  mode: snap.mode || inferModeFromWidth(curW),
                  width: curW,
                  height: curH,
                  x: startX,
                  y: startY,
                  hasUserPosition: Boolean(snap.hasUserPosition),
                };
                dragOriginRef.current = {
                  startX,
                  startY,
                  width: curW,
                  height: curH,
                  preDragRect,
                };
                uiStore.set((s) => ({
                  ...s,
                  x: startX,
                  y: startY,
                  hasUserPosition: true,
                  interacting: true,
                }));
              }
              return;
            }
            if (data.type === 'dsh-phone:drag-move' && dragOriginRef.current) {
              const vw = window.innerWidth || 1280;
              const vh = window.innerHeight || 800;
              const dx = Number(data.dx) || 0;
              const dy = Number(data.dy) || 0;
              const nextX = Math.round(clamp(dragOriginRef.current.startX + dx, 0, Math.max(0, vw - dragOriginRef.current.width)));
              const nextY = Math.round(clamp(dragOriginRef.current.startY + dy, 0, Math.max(0, vh - dragOriginRef.current.height)));
              uiStore.set((s) => ({ ...s, x: nextX, y: nextY, hasUserPosition: true }));
              return;
            }
            if (data.type === 'dsh-phone:drag-end') {
              const s = uiStore.getSnapshot();
              const prevOrigin = dragOriginRef.current;
              const shouldTopMax = prevOrigin && s.y <= 4;
              dragOriginRef.current = null;
              uiStore.set((prev) => ({ ...prev, interacting: false }));
              if (shouldTopMax) {
                applyToggleMaximize(true, prevOrigin.preDragRect || null);
              } else {
                postHostBounds(uiStore.getSnapshot(), { commit: true });
              }
              return;
            }
            if (data.type === 'dsh-phone:set-preset' || data.type === 'dsh-phone:shell-state') {
              uiStore.set((s) => {
                const runningCount = typeof data.runningCount === 'number' ? data.runningCount : s.runningCount;
                if (s.interacting || s.resizing) return { ...s, runningCount };
                const base = {
                  ...s, runningCount,
                  fullscreen: typeof data.fullscreen === 'boolean' ? data.fullscreen : s.fullscreen,
                  maximized: typeof data.maximized === 'boolean' ? data.maximized : s.maximized,
                };
                // shell-state 报告当前显示尺寸，不能用暂时缩小的尺寸覆盖记忆的偏好。
                if (data.type === 'dsh-phone:shell-state') return base;
                const width = Number.isFinite(data.width) && data.width > 0 ? Math.round(data.width) : s.width;
                const height = Number.isFinite(data.height) && data.height > 0 ? Math.round(data.height) : s.height;
                return { ...base, width, height, mode: ['mini', 'large', 'tablet'].includes(data.mode) ? data.mode : inferModeFromWidth(width) };
              });
              return;
            }
          };

          const syncThemeToIframe = () => {
            try {
              const target = iframeRef.current?.contentWindow;
              if (target) {
                target.postMessage({ type: 'dsh-phone:host-theme', theme: resolveThemeMode(ctx) }, '*');
              }
            } catch {
              // ignore
            }
          };
          const mq = typeof window !== 'undefined' && window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
          if (mq && typeof mq.addEventListener === 'function') mq.addEventListener('change', syncThemeToIframe);
          const offTheme = typeof ctx.on === 'function' ? ctx.on('theme/change', syncThemeToIframe) : null;
          const iframeEl = iframeRef.current;
          const onIframeLoad = () => {
            syncThemeToIframe();
            postHostBounds(uiStore.getSnapshot());
            postComposerAvailability();
            try {
              iframeRef.current?.contentWindow?.postMessage(
                { type: 'dsh-phone:shell-visibility', visible: Boolean(openRef.current) },
                '*'
              );
            } catch {}
          };
          if (iframeEl && typeof iframeEl.addEventListener === 'function') iframeEl.addEventListener('load', onIframeLoad);
          syncThemeToIframe();

          const onHostKeyDown = (event) => {
            if (event.key === 'Escape' && openRef.current) {
              uiStore.set((s) => ({ ...s, open: false }));
            }
          };
          window.addEventListener('keydown', onHostKeyDown);
          window.addEventListener('message', onMessage);
          return () => {
            window.removeEventListener('keydown', onHostKeyDown);
            window.removeEventListener('message', onMessage);
            if (mq && typeof mq.removeEventListener === 'function') mq.removeEventListener('change', syncThemeToIframe);
            if (typeof offTheme === 'function') offTheme();
            if (iframeEl && typeof iframeEl.removeEventListener === 'function') iframeEl.removeEventListener('load', onIframeLoad);
          };
        }, []);

        // 贴紧对话内容区右边界 & 输入框底边上方 20px；若用户已手动拖动过，则只夹紧视口而不跳回
        useLayoutEffect(() => {
          let hiddenNow = null;
          let watchedContent = null;
          let watchedComposer = null;
          const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(() => applyPosition()) : null;

          function findVisible(selector, minW, minH) {
            try {
              const rawList =
                typeof document.querySelectorAll === 'function'
                  ? Array.from(document.querySelectorAll(selector))
                  : [];
              if (rawList.length === 0 && typeof document.querySelector === 'function') {
                const single = document.querySelector(selector);
                if (single) rawList.push(single);
              }
              for (const el of rawList) {
                if (!el) continue;
                const style = typeof window.getComputedStyle === 'function' ? window.getComputedStyle(el) : null;
                if (style && (style.display === 'none' || style.visibility === 'hidden')) continue;
                const rect = el.getBoundingClientRect();
                if (rect.width > minW && rect.height > minH) return { el, rect };
              }
            } catch {
              // 使用默认值
            }
            return null;
          }

          function applyPosition() {
            const node = rootRef.current;
            if (!node) return;
            const snap = uiStore.getSnapshot();
            const contentHit = findVisible('[data-conversation-content]', 200, 80);
            const composerHit = findVisible('[data-conversation-region="composer"]', 200, 40);
            const content = contentHit ? contentHit.el : null;
            const composer = composerHit ? composerHit.el : null;
            if (observer) {
              if (content !== watchedContent || (watchedContent && watchedContent.isConnected === false)) {
                if (watchedContent) observer.unobserve(watchedContent);
                watchedContent = content;
                if (watchedContent) observer.observe(watchedContent);
              }
              if (composer !== watchedComposer || (watchedComposer && watchedComposer.isConnected === false)) {
                if (watchedComposer) observer.unobserve(watchedComposer);
                watchedComposer = composer;
                if (watchedComposer) observer.observe(watchedComposer);
              }
            }

            let right = 12;
            let bottom = DEFAULT_BOTTOM;
            let hidden = false;
            try {
              if (contentHit) {
                const gap = window.innerWidth - contentHit.rect.right;
                right = Math.max(12, Math.round(gap + 12));
                hidden = gap > COVERED_GAP;
              }
              if (composerHit) {
                const composerGap = window.innerHeight - composerHit.rect.bottom;
                if (composerGap >= 0 && composerGap <= DOCKED_COMPOSER_MAX_GAP) {
                  bottom = Math.max(16, Math.round(composerGap + FAB_OFFSET));
                }
              }
              const maxBottom = Math.max(12, window.innerHeight - PANEL_VIEWPORT_GUARD);
              bottom = Math.min(bottom, maxBottom);
            } catch {
              // 使用默认值
            }

            node.style.right = `${right}px`;
            node.style.bottom = `${bottom}px`;

            if (panelRef.current && !snap.hasUserPosition && !snap.maximized) {
              const viewport = viewportSize();
              const { width, height } = fitPanelSize(snap, viewport);
              panelRef.current.style.right = `${Math.min(right, Math.max(0, viewport.width - width))}px`;
              panelRef.current.style.bottom = `${Math.min(bottom, Math.max(0, viewport.height - height))}px`;
            }

            if (hidden !== hiddenNow) {
              hiddenNow = hidden;
              node.setAttribute('data-hidden', hidden ? 'true' : 'false');
              if (hidden && openRef.current && modeRef.current === 'mini' && !snap.hasUserPosition) {
                uiStore.set((s) => ({ ...s, open: false }));
              }
            }
          }

          function handleViewportResize() {
            const next = viewportSize();
            setViewport((current) => current.width === next.width && current.height === next.height ? current : next);
            applyPosition();
            postHostBounds(uiStore.getSnapshot());
          }
          handleViewportResize();
          window.addEventListener('resize', handleViewportResize);
          return () => {
            window.removeEventListener('resize', handleViewportResize);
            if (observer) observer.disconnect();
          };
        }, []);

        // 外框八向单侧锚定自由缩放
        function startPanelResize(dir, e) {
          const snap = uiStore.getSnapshot();
          if (snap.maximized || snap.fullscreen) return;
          const handleEl = e.currentTarget;
          const pointerId = e.pointerId;
          e.preventDefault();
          e.stopPropagation();
          handleEl?.setPointerCapture?.(pointerId);
          const rect = getPanelCurrentRect();
          const startX = e.clientX;
          const startY = e.clientY;
          const originLeft = Math.round(rect.x);
          const originTop = Math.round(rect.y);
          const originW = Math.round(rect.width);
          const originH = Math.round(rect.height);

          uiStore.set((prev) => ({
            ...prev,
            x: originLeft,
            y: originTop,
            width: originW,
            height: originH,
            hasUserPosition: true,
            interacting: true,
            resizing: true,
          }));

          const onMove = (ev) => {
            const dx = ev.clientX - startX;
            const dy = ev.clientY - startY;
            const vw = window.innerWidth || 1280;
            const vh = window.innerHeight || 800;
            let nextLeft = originLeft;
            let nextTop = originTop;
            let nextW = originW;
            let nextH = originH;

            if (dir.includes('e')) nextW = clamp(originW + dx, Math.min(260, vw - originLeft), vw - originLeft);
            if (dir.includes('w')) {
              const anchorR = originLeft + originW;
              nextW = clamp(originW - dx, Math.min(260, anchorR), anchorR);
              nextLeft = anchorR - nextW;
            }
            if (dir.includes('s')) nextH = clamp(originH + dy, Math.min(360, vh - originTop), vh - originTop);
            if (dir.includes('n')) {
              const anchorB = originTop + originH;
              nextH = clamp(originH - dy, Math.min(360, anchorB), anchorB);
              nextTop = anchorB - nextH;
            }

            const wRound = Math.round(nextW);
            const hRound = Math.round(nextH);
            uiStore.set((prev) => ({
              ...prev,
              x: Math.round(nextLeft),
              y: Math.round(nextTop),
              width: wRound,
              height: hRound,
              mode: inferModeFromWidth(wRound),
              hasUserPosition: true,
            }));
          };

          const onUp = () => {
            try { handleEl?.releasePointerCapture?.(pointerId); } catch {}
            window.removeEventListener('pointermove', onMove);
            window.removeEventListener('pointerup', onUp);
            uiStore.set((prev) => ({ ...prev, interacting: false, resizing: false }));
            postHostBounds(uiStore.getSnapshot(), { commit: true });
          };

          window.addEventListener('pointermove', onMove);
          window.addEventListener('pointerup', onUp);
        }

        const isCentered = !ui.hasUserPosition && !ui.maximized && (ui.mode === 'large' || ui.mode === 'tablet');
        const { width: vw, height: vh } = viewport;
        const { width: targetW, height: targetH } = fitPanelSize(ui, viewport);

        const fab = h(
          'button',
          {
            className: 'dphp-fab',
            type: 'button',
            title: ui.open ? '最小化小手机' : '打开小手机',
            'aria-label': ui.open ? '最小化小手机' : '打开小手机',
            'data-open': ui.open ? 'true' : 'false',
            'data-fab': 'true',
            onClick: () => uiStore.set((s) => ({ ...s, open: !s.open })),
          },
          h(
            'svg',
            {
              viewBox: '0 0 24 24',
              width: 18,
              height: 18,
              fill: 'none',
              stroke: 'currentColor',
              strokeWidth: 1.6,
              strokeLinecap: 'round',
              strokeLinejoin: 'round',
              'aria-hidden': true,
            },
            h('rect', { x: 7, y: 2.5, width: 10, height: 19, rx: 2.5 }),
            h('path', { d: 'M10.5 5.5h3' })
          ),
          h('span', {
            className: 'dphp-fabdot',
            'data-on': !ui.open && ui.runningCount > 0 ? 'true' : 'false',
          })
        );

        const handlePanelDragOver = (event) => {
          event.preventDefault();
          event.stopPropagation();
          if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
        };

        const handlePanelDrop = async (event) => {
          event.preventDefault();
          event.stopPropagation();
          const file = event.dataTransfer?.files?.[0];
          const win = iframeRef.current?.contentWindow;
          if (!file || !win) return;
          try {
            const buffer = await file.arrayBuffer();
            win.postMessage({ type: 'dsh-phone:drop-file', name: file.name || '', buffer }, '*', [buffer]);
          } catch {
            // 忽略读取失败
          }
        };

        const panelStyle = {
          width: `${targetW}px`,
          height: `${targetH}px`,
        };
        if (!isCentered && !ui.hasUserPosition && !ui.maximized) {
          panelStyle.right = `min(12px, ${Math.max(0, vw - targetW)}px)`;
          panelStyle.bottom = `min(24px, ${Math.max(0, vh - targetH)}px)`;
        }
        if (ui.hasUserPosition && !ui.maximized && typeof ui.x === 'number' && typeof ui.y === 'number') {
          panelStyle.left = `${Math.round(clamp(ui.x, 0, Math.max(0, vw - targetW)))}px`;
          panelStyle.top = `${Math.round(clamp(ui.y, 0, Math.max(0, vh - targetH)))}px`;
          panelStyle.right = 'auto';
          panelStyle.bottom = 'auto';
        }

        const panelChildren = RESIZE_DIRS.map((dir) =>
          h('div', {
            key: `rh-${dir}`,
            className: 'dphp-rh',
            'data-dir': dir,
            onPointerDown: (ev) => startPanelResize(dir, ev),
          })
        );
        panelChildren.push(
          h('iframe', {
            key: 'iframe',
            ref: iframeRef,
            className: 'dphp-iframe',
            src: `${BASE}/index.html?embedded=1&host=dsh&frontendId=${encodeURIComponent(frontendId)}`,
            title: 'DSH 小手机',
            allow: 'microphone; camera; display-capture; geolocation',
          })
        );

        const panel = h(
          'div',
          {
            ref: panelRef,
            className: 'dphp-panel',
            'data-open': ui.open ? 'true' : 'false',
            'data-center': isCentered ? 'true' : 'false',
            'data-maximized': ui.maximized ? 'true' : 'false',
            'data-interacting': ui.interacting ? 'true' : 'false',
            'data-resizing': ui.resizing ? 'true' : 'false',
            'data-size': ui.mode,
            onDragOver: handlePanelDragOver,
            onDragEnter: handlePanelDragOver,
            onDrop: handlePanelDrop,
            style: panelStyle,
          },
          ...panelChildren
        );

        // 非全屏普通浮窗不阻塞背后 DSH 主界面交互
        const backdrop = h('div', {
          className: 'dphp-backdrop',
          'data-show': ui.open && ui.fullscreen ? 'true' : 'false',
          onClick: () => uiStore.set((s) => ({ ...s, open: false })),
        });

        function postComposerAvailability() {
          const available = uiStore.getSnapshot().composerAvailable;
          if (typeof available !== 'boolean') return;
          iframeRef.current?.contentWindow?.postMessage({ type: 'dsh-phone:composer-availability', available }, '*');
        }
        useEffect(postComposerAvailability, [ui.composerAvailable, ui.open]);

        useEffect(() => {
          try {
            iframeRef.current?.contentWindow?.postMessage(
              { type: 'dsh-phone:shell-visibility', visible: Boolean(ui.open) },
              '*'
            );
          } catch {}
        }, [ui.open]);

        return h(
          'div',
          { className: 'dphp-layer', 'data-dsh-phone-root': '1' },
          h('style', null, CSS),
          backdrop,
          h(
            'div',
            { className: 'dphp-root', ref: rootRef, 'data-phone': 'true', 'data-size': ui.mode },
            fab
          ),
          panel
        );
      }

      ctx.slots.inject('shell.overlay', () =>
        ctx.slots.register(
          {
            name: 'shell.overlay',
            id: 'dsh-phone.overlay',
            order: 20,
            inject: () => ({}),
          },
          PhoneOverlay
        )
      );

      // 4. 注入对话输入框上方的应用快捷按钮槽位（conversation.input.dock）
      function QuickButtonsDock(props) {
        // 输入区的真实挂载决定写入目标；不以任意可编辑 DOM 或后台会话代替。
        useLayoutEffect(() => {
          const id = props?.sessionId;
          if (!id) return undefined;
          composerSessions.set(id, (composerSessions.get(id) || 0) + 1);
          pushHostState();
          return () => {
            const remaining = (composerSessions.get(id) || 0) - 1;
            if (remaining > 0) composerSessions.set(id, remaining);
            else composerSessions.delete(id);
            pushHostState();
          };
        }, [props?.sessionId]);
        const buttons = useStore(quickButtonsStore);
        if (!buttons || buttons.length === 0) return null;

        return h(
          'div',
          {
            'data-dsh-phone-dock': '1',
            style: {
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              gap: '6px',
              padding: '4px 8px',
            },
          },
          buttons.map((btn) =>
            h(
              'button',
              {
                key: `${btn.appId}:${btn.id}`,
                type: 'button',
                onClick: () => {
                  uiStore.set((s) => ({ ...s, open: true }));
                  postBridge('quick-button', {
                    appId: btn.appId,
                    id: btn.id,
                    actionId: btn.id,
                    payload: {
                      sessionId: props?.sessionId || null,
                      from: 'dsh-conversation-dock',
                    },
                  });
                },
                style: {
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '4px',
                  padding: '3px 10px',
                  borderRadius: '9999px',
                  border: '1px solid var(--dsw-alias-border-l1, rgba(37, 99, 235, 0.45))',
                  background: 'var(--dsw-alias-bg-layer-2, rgba(37, 99, 235, 0.1))',
                  color: 'inherit',
                  fontSize: '12px',
                  cursor: 'pointer',
                },
              },
              `${btn.icon ? `${btn.icon} ` : ''}${btn.label}`
            )
          )
        );
      }

      ctx.slots.inject('conversation.input.dock', () =>
        ctx.slots.register(
          {
            name: 'conversation.input.dock',
            id: 'dsh-phone.quick-buttons',
            order: 35,
            inject: (sessionId) => ({ sessionId }),
          },
          QuickButtonsDock
        )
      );
    }

    exports.inject = ['slots', 'sessions', 'conversation'];
    exports.apply = apply;
    return module.exports;
  },
});
