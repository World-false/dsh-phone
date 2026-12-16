import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createBridgeError } from './bridge-interface.js';

function getCtxService(ctx, serviceName) {
  if (!ctx || typeof ctx !== 'object') return undefined;
  if (typeof ctx.get === 'function') {
    const svc = ctx.get(serviceName);
    if (svc !== undefined) return svc;
  }
  return ctx[serviceName];
}

function extractTextFromMessageContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('');
}

/**
 * 创建前后端宿主桥接通道（连接真实 DSH 前端 `dsh-client-entry.js` 与后端适配器）。
 * 支持状态上报、SSE 指令下发（带 `no-transform` 防缓冲）、执行结果回传与快捷按钮点击回传。
 */
export function createFrontendHostBridge({ sseBus, commandTimeoutMs = 8000 } = {}) {
  const clientState = {
    connected: false,
    lastSeenAt: 0,
    theme: 'light',
    locale: 'zh-CN',
    assistantBusy: false,
    activeSessionId: null,
    capabilities: {},
  };

  const commandClients = new Map(); // response -> 页面 ID（草稿只写到请求来自的页面）
  const pendingCommands = new Map();
  const registeredQuickButtons = [];

  function writeSseFrame(res, eventName, payload) {
    if (!res || res.writableEnded || res.destroyed) return false;
    try {
      res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
      return true;
    } catch {
      return false;
    }
  }

  function updateClientState(patch = {}) {
    if (!patch || typeof patch !== 'object') {
      throw createBridgeError('INVALID_PARAMS', '宿主前端状态必须是对象');
    }
    clientState.connected = true;
    clientState.lastSeenAt = Date.now();
    if (patch.theme === 'dark' || patch.theme === 'light') {
      clientState.theme = patch.theme;
    }
    if (typeof patch.locale === 'string' && patch.locale.trim()) {
      clientState.locale = patch.locale.trim();
    } else if (typeof patch.lang === 'string' && patch.lang.trim()) {
      clientState.locale = patch.lang.trim();
    }
    if (typeof patch.assistantBusy === 'boolean') {
      clientState.assistantBusy = patch.assistantBusy;
    } else if (typeof patch.busy === 'boolean') {
      clientState.assistantBusy = patch.busy;
    }
    if (patch.activeSessionId !== undefined) {
      clientState.activeSessionId = patch.activeSessionId ? String(patch.activeSessionId) : null;
    }
    if (patch.capabilities && typeof patch.capabilities === 'object') {
      clientState.capabilities = { ...clientState.capabilities, ...patch.capabilities };
    }

    sseBus?.emit('dsh.state', {
      busy: clientState.assistantBusy,
      activeSessionId: clientState.activeSessionId,
      appearance: {
        theme: clientState.theme,
        lang: clientState.locale,
      },
      connected: true,
    });

    return getClientState();
  }

  function getClientState() {
    return {
      ...clientState,
      capabilities: { ...clientState.capabilities },
      quickButtons: registeredQuickButtons.map((b) => ({ ...b })),
      commandClients: commandClients.size,
    };
  }

  function attachCommandStream(req, res, clientId = null) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    if (typeof res.flushHeaders === 'function') {
      res.flushHeaders();
    }

    commandClients.set(res, typeof clientId === 'string' && clientId ? clientId : null);
    clientState.connected = true;
    clientState.lastSeenAt = Date.now();

    writeSseFrame(res, 'connected', { ok: true, ts: Date.now() });
    if (registeredQuickButtons.length > 0) {
      writeSseFrame(res, 'quickButtonsSync', {
        buttons: registeredQuickButtons.map((b) => ({ ...b })),
      });
    }

    const keepalive = setInterval(() => {
      if (!writeSseFrame(res, 'ping', { ts: Date.now() })) {
        clearInterval(keepalive);
        commandClients.delete(res);
      }
    }, 25000);
    if (typeof keepalive.unref === 'function') {
      keepalive.unref();
    }

    const cleanup = () => {
      clearInterval(keepalive);
      commandClients.delete(res);
      if (commandClients.size === 0) {
        clientState.connected = false;
      }
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
  }

  function dispatchCommand(action, payload = {}, { waitAck = true, clientId = null } = {}) {
    let aliveClients = Array.from(commandClients.keys()).filter(
      (res) => !res.writableEnded && !res.destroyed && (!clientId || commandClients.get(res) === clientId)
    );
    if (action === 'fillInput') {
      // 即使没有页面 ID（旧调用方），也不会把一份草稿写进多个标签页。
      aliveClients = aliveClients.slice(-1);
    }
    if (aliveClients.length === 0) {
      if (!waitAck) {
        return Promise.resolve({ delivered: false, queued: true });
      }
      return Promise.reject(
        createBridgeError(
          'DSH_UNAVAILABLE',
          `DSH 前端桥接尚未连接，无法执行前端指令 “${action}”`
        )
      );
    }

    const commandId = `cmd_${crypto.randomUUID()}`;
    const commandMsg = {
      commandId,
      action,
      payload,
      ts: Date.now(),
    };

    if (!waitAck) {
      for (const clientRes of aliveClients) {
        writeSseFrame(clientRes, 'command', commandMsg);
      }
      return Promise.resolve({ delivered: true, commandId });
    }

    return new Promise((resolve, reject) => {
      const pending = {
        resolve, reject, action, timer: null, waitingForDraft: false,
        expectedClientId: action === 'fillInput' ? commandClients.get(aliveClients[0]) : null,
      };
      function armTimer(waitingForDraft) {
        clearTimeout(pending.timer);
        pending.waitingForDraft = waitingForDraft;
        pending.timer = setTimeout(() => {
          pendingCommands.delete(commandId);
          const code = waitingForDraft ? 'AUTHORIZATION_TIMEOUT' : 'DSH_UNAVAILABLE';
          const message = waitingForDraft
            ? '草稿确认已超时，没有修改草稿。请重新操作。'
            : `DSH 前端执行指令 “${action}” 超时`;
          reject(createBridgeError(code, message));
        }, waitingForDraft ? 128000 : commandTimeoutMs);
        pending.timer.unref?.();
      }
      pending.armTimer = armTimer;
      pendingCommands.set(commandId, pending);
      armTimer(false);

      let sentCount = 0;
      for (const clientRes of aliveClients) {
        if (writeSseFrame(clientRes, 'command', commandMsg)) {
          sentCount += 1;
        }
      }
      if (sentCount === 0) {
        clearTimeout(pending.timer);
        pendingCommands.delete(commandId);
        reject(createBridgeError('DSH_UNAVAILABLE', `DSH 前端指令通道不可写，无法执行 “${action}”`));
      }
    });
  }

  function resolveCommandResult({ commandId, clientId, phase, ok = true, data = null, error = null } = {}) {
    if (!commandId) {
      throw createBridgeError('INVALID_PARAMS', '缺少 commandId');
    }
    const pending = pendingCommands.get(commandId);
    if (!pending || (pending.expectedClientId && pending.expectedClientId !== clientId)) {
      return { matched: false, commandId };
    }
    if (phase === 'awaiting_draft' && pending.action === 'fillInput' && !pending.waitingForDraft) {
      pending.armTimer(true);
      return { matched: true, commandId, awaitingDraft: true };
    }
    if (phase === 'executing_draft' && pending.action === 'fillInput' && pending.waitingForDraft) {
      pending.armTimer(false);
      return { matched: true, commandId, executingDraft: true };
    }
    if (phase) return { matched: false, commandId };
    pendingCommands.delete(commandId);
    clearTimeout(pending.timer);
    if (ok) {
      pending.resolve(data);
    } else {
      pending.reject(
        createBridgeError(
          error?.code || 'DSH_UNAVAILABLE',
          error?.message || `DSH 前端指令 ${pending.action} 执行失败`
        )
      );
    }
    return { matched: true, commandId };
  }

  function upsertQuickButton(button) {
    const idx = registeredQuickButtons.findIndex(
      (item) => item.appId === button.appId && item.id === button.id
    );
    if (idx >= 0) {
      registeredQuickButtons[idx] = button;
    } else {
      registeredQuickButtons.push(button);
    }
  }

  function removeQuickButtons(appId = null, id = null, { temporaryOnly = false, instanceToken = null } = {}) {
    for (let i = registeredQuickButtons.length - 1; i >= 0; i -= 1) {
      const item = registeredQuickButtons[i];
      if (appId && item.appId !== appId) continue;
      if (id && item.id !== String(id)) continue;
      if (temporaryOnly && !item.temporary) continue;
      if (instanceToken && item.instanceToken !== String(instanceToken)) continue;
      registeredQuickButtons.splice(i, 1);
    }
  }

  function closeAll() {
    for (const [, pending] of pendingCommands.entries()) {
      clearTimeout(pending.timer);
      pending.reject(createBridgeError('DSH_UNAVAILABLE', 'DSH 前端桥接正在关闭'));
    }
    pendingCommands.clear();
    for (const res of Array.from(commandClients.keys())) {
      try {
        if (!res.writableEnded) res.end();
        res.destroy?.();
      } catch {
        // 忽略
      }
    }
    commandClients.clear();
  }

  return {
    updateClientState,
    getClientState,
    attachCommandStream,
    dispatchCommand,
    resolveCommandResult,
    upsertQuickButton,
    removeQuickButtons,
    getQuickButtons: () => registeredQuickButtons.map((b) => ({ ...b })),
    closeAll,
  };
}

/**
 * 真实 DSH 宿主适配器（全仓库唯一允许接触 DSH 宿主对象与 Cordis 服务的文件）。
 *
 * 支持两种工作方式：
 * 1. Cordis 插件模式：传入真实 DSH `ctx`，直连 `sessionController`、`llm`、`agentDefaultModel`、`tools`、`sessions`、`agentPresets`、`settingsController`、`profileContext` 与前端双向桥接；
 * 2. 注入模式：传入测试/自定义 `dshHost`、`hostResolver` 或 `globalThis.__DSH_HOST_BRIDGE__`。
 */
export function createDshHostAdapter({
  ctx = null,
  dshHost = null,
  hostResolver = null,
  sseBus = null,
  frontendBridge = null,
} = {}) {
  const unsubscribers = [];
  const bridge = frontendBridge || createFrontendHostBridge({ sseBus });
  const registeredTools = new Map();

  function resolveInjectedHost() {
    if (dshHost && typeof dshHost === 'object') {
      return dshHost;
    }
    if (typeof hostResolver === 'function') {
      const resolved = hostResolver();
      if (resolved && typeof resolved === 'object') {
        return resolved;
      }
    }
    if (
      typeof globalThis !== 'undefined' &&
      globalThis.__DSH_HOST_BRIDGE__ &&
      typeof globalThis.__DSH_HOST_BRIDGE__ === 'object'
    ) {
      return globalThis.__DSH_HOST_BRIDGE__;
    }
    return null;
  }

  function hasMethod(host, names) {
    if (!host) return null;
    const candidates = Array.isArray(names) ? names : [names];
    for (const name of candidates) {
      if (typeof host[name] === 'function') {
        return host[name].bind(host);
      }
    }
    return null;
  }

  function requireHostOrCtx(methodNames, capabilityLabel) {
    const host = resolveInjectedHost();
    const fn = hasMethod(host, methodNames);
    if (fn) return { mode: 'injected', fn };
    if (ctx) return { mode: 'ctx' };
    if (!host) {
      throw createBridgeError(
        'DSH_UNAVAILABLE',
        `当前未接入真实 DSH 宿主，无法执行“${capabilityLabel}”（如需本地调试请使用 --preview 预览模式）`
      );
    }
    const candidates = Array.isArray(methodNames) ? methodNames : [methodNames];
    throw createBridgeError(
      'DSH_UNAVAILABLE',
      `当前 DSH 宿主版本暂未提供“${capabilityLabel}”接口（期望方法：${candidates.join(' / ')}）`
    );
  }

  async function invokeInjected(fn, capabilityLabel, ...args) {
    try {
      return await fn(...args);
    } catch (err) {
      if (err && err.name === 'BridgeError' && err.code) {
        throw err;
      }
      throw createBridgeError(
        'DSH_UNAVAILABLE',
        `DSH 宿主执行“${capabilityLabel}”失败：${err?.message || String(err)}`,
        { cause: err?.message || String(err) }
      );
    }
  }

  function bindHostEvents() {
    const host = resolveInjectedHost();
    if (!host || !sseBus || typeof host.on !== 'function') return;

    const bind = (eventName, sseEvent, mapper) => {
      const handler = (payload) => {
        sseBus.emit(sseEvent, mapper ? mapper(payload) : payload);
      };
      host.on(eventName, handler);
      if (typeof host.off === 'function') {
        unsubscribers.push(() => host.off(eventName, handler));
      }
    };

    bind('assistantStateChanged', 'dsh.state', (payload) => ({
      busy: Boolean(payload?.busy),
      ...payload,
    }));
    bind('quickActionClicked', 'dsh.quickClick', (payload) => ({
      appId: payload?.appId || null,
      actionId: payload?.actionId || payload?.id || '',
      payload: payload?.payload ?? null,
      ts: payload?.ts || Date.now(),
    }));
    bind('appearanceChanged', 'dsh.state', (payload) => ({
      appearance: {
        theme: payload?.theme === 'dark' ? 'dark' : 'light',
        lang: payload?.lang || 'zh-CN',
      },
    }));
  }

  bindHostEvents();

  async function resolveActiveSessionId(sessionController, preferredId) {
    if (preferredId) return String(preferredId);
    const clientState = bridge.getClientState();
    if (clientState.activeSessionId) return clientState.activeSessionId;

    if (typeof sessionController?.list === 'function') {
      const listed = await sessionController.list({}, AbortSignal.timeout(5000));
      const first = listed?.items?.[0]?.sessionId;
      if (first) return first;
    }

    const sessionsSvc = getCtxService(ctx, 'sessions');
    if (typeof sessionsSvc?.list === 'function') {
      const list = sessionsSvc.list();
      if (Array.isArray(list) && list[0]?.id) {
        return list[0].id;
      }
    }
    return null;
  }

  function buildJsonSchemaProperty(def) {
    if (!def || typeof def !== 'object') return { type: 'string' };
    return def;
  }

  return {
    isMock: false,
    frontendBridge: bridge,

    async getAppearance() {
      const mode = requireHostOrCtx(['getAppearance', 'getThemeAndLang'], '读取主题与语言');
      if (mode.mode === 'injected') {
        const result = await invokeInjected(mode.fn, '读取主题与语言');
        return {
          theme: result?.theme === 'dark' ? 'dark' : 'light',
          lang: typeof result?.lang === 'string' && result.lang ? result.lang : 'zh-CN',
        };
      }
      const state = bridge.getClientState();
      return {
        theme: state.theme === 'dark' ? 'dark' : 'light',
        lang: state.locale || 'zh-CN',
        connected: state.connected,
      };
    },

    async readStatus() {
      const mode = requireHostOrCtx(['readStatus', 'getAssistantStatus'], '感知助手空闲/忙碌状态');
      if (mode.mode === 'injected') {
        const result = await invokeInjected(mode.fn, '感知助手空闲/忙碌状态');
        return {
          busy: Boolean(result?.busy ?? result?.assistantBusy),
        };
      }
      const clientState = bridge.getClientState();
      let busy = Boolean(clientState.assistantBusy);
      const sessionController = getCtxService(ctx, 'sessionController');
      const activeId = clientState.activeSessionId;
      if (sessionController && activeId && typeof sessionController.state === 'function') {
        try {
          const s = await sessionController.state(
            { sessionId: activeId },
            AbortSignal.timeout(3000)
          );
          if (typeof s?.busy === 'boolean') {
            busy = s.busy;
          } else if (s?.phase === 'running' || s?.status === 'running' || Boolean(s?.activeTurn)) {
            busy = true;
          }
        } catch {
          // 读取单个会话状态失败时保留前端桥接上报的状态
        }
      }
      return {
        busy,
        activeSessionId: activeId,
      };
    },

    async fillInput(input) {
      const text = typeof input === 'string' ? input : input?.text;
      if (typeof text !== 'string') {
        throw createBridgeError('INVALID_PARAMS', 'fillInput 需要提供字符串 text');
      }
      const host = resolveInjectedHost();
      const safeFill = hasMethod(host, ['fillInputSafely']);
      const appId = typeof input === 'object' ? input?.appId || null : null;
      if (safeFill) {
        // 可选宿主接口需同时检查草稿冲突并保证不提交。
        return invokeInjected(safeFill, '安全填入 DSH 输入框（不自动发送）', { text, appId });
      }
      if (!ctx) {
        throw createBridgeError('DSH_UNAVAILABLE', '当前宿主不支持保留未发送草稿，请复制后手动粘贴。');
      }
      const clientId = typeof input?.clientId === 'string' ? input.clientId : null;
      const result = await bridge.dispatchCommand('fillInput', { text, appId }, { clientId });
      return {
        filled: result?.filled === true,
        cancelled: result?.cancelled === true,
        ...(result?.filled === true ? { text, mode: result.mode || 'keep' } : {}),
      };
    },

    async registerQuickButton({ appId, id, label, icon, temporary = false, instanceToken = null } = {}) {
      if (!id || !label) {
        throw createBridgeError('INVALID_PARAMS', 'registerQuickButton 需要提供 id 和 label');
      }
      const isTemporary = Boolean(temporary);
      const button = {
        appId: appId || 'unknown',
        id: String(id),
        label: String(label),
        icon: icon ? String(icon) : '',
        temporary: isTemporary,
        instanceToken: isTemporary && instanceToken ? String(instanceToken) : null,
      };
      const mode = requireHostOrCtx(['registerQuickButton'], '挂载 DSH 固定位置快捷按钮');
      if (mode.mode === 'injected') {
        const result = await invokeInjected(mode.fn, '挂载 DSH 固定位置快捷按钮', button);
        return {
          registered: result?.registered !== false,
          temporary: isTemporary,
          button: result?.button || button,
        };
      }

      bridge.upsertQuickButton(button);
      const delivery = await bridge.dispatchCommand(
        'registerQuickButton',
        { ...button, button, buttons: bridge.getQuickButtons() },
        { waitAck: false }
      );
      return {
        registered: true,
        temporary: isTemporary,
        queued: Boolean(delivery?.queued),
        button,
      };
    },

    async unregisterQuickButtons(appId = null, id = null, opts = {}) {
      bridge.removeQuickButtons(appId, id, opts);
      const host = resolveInjectedHost();
      if (host && typeof host.unregisterQuickButtons === 'function') {
        await invokeInjected(host.unregisterQuickButtons.bind(host), '注销快捷按钮', appId, id, opts);
      }
      await bridge.dispatchCommand(
        'unregisterQuickButton',
        {
          appId: appId || null,
          id: id ? String(id) : null,
          temporaryOnly: Boolean(opts?.temporaryOnly),
          instanceToken: opts?.instanceToken || null,
          buttons: bridge.getQuickButtons(),
        },
        { waitAck: false }
      );
      return { unregistered: true, remaining: bridge.getQuickButtons().length };
    },

    async triggerQuickButton({ appId, actionId, id, payload } = {}) {
      const targetId = actionId || id;
      if (!targetId) {
        throw createBridgeError('INVALID_PARAMS', 'triggerQuickButton 需要提供 actionId 或 id');
      }
      const matched = bridge
        .getQuickButtons()
        .find((b) => b.id === String(targetId) && (!appId || b.appId === appId));
      const eventPayload = {
        appId: appId || matched?.appId || null,
        actionId: String(targetId),
        payload: payload ?? null,
        temporary: Boolean(matched?.temporary),
        instanceToken: matched?.instanceToken || null,
        ts: Date.now(),
      };
      const host = resolveInjectedHost();
      if (host && typeof host.triggerQuickButton === 'function') {
        await invokeInjected(host.triggerQuickButton.bind(host), '触发快捷按钮', eventPayload);
      }
      if (sseBus) {
        sseBus.emit('dsh.quickClick', eventPayload);
      }
      return { triggered: true, ...eventPayload };
    },

    async sendMessage(input) {
      const text = typeof input === 'string' ? input : input?.text;
      const appId = typeof input === 'object' ? input?.appId || null : null;
      if (typeof text !== 'string' || !text.trim()) {
        throw createBridgeError('INVALID_PARAMS', 'sendMessage 需要非空字符串 text');
      }
      const mode = requireHostOrCtx(['sendMessage'], '直接代发消息给 DSH 助手');
      if (mode.mode === 'injected') {
        return invokeInjected(mode.fn, '直接代发消息给 DSH 助手', { text, appId });
      }

      const sessionController = getCtxService(ctx, 'sessionController');
      if (!sessionController || typeof sessionController.prompt !== 'function') {
        throw createBridgeError('DSH_UNAVAILABLE', '当前 DSH 环境未挂载 sessionController 服务');
      }

      let sessionId = await resolveActiveSessionId(
        sessionController,
        typeof input === 'object' ? input?.sessionId : null
      );
      if (!sessionId && typeof sessionController.create === 'function') {
        const created = await sessionController.create({}, AbortSignal.timeout(8000));
        sessionId = created?.sessionId || created?.id || null;
      }
      if (!sessionId) {
        throw createBridgeError('DSH_UNAVAILABLE', '未能定位或创建可用的 DSH 会话');
      }

      const requestId = crypto.randomUUID();
      const result = await sessionController.prompt(
        {
          sessionId,
          requestId,
          content: [{ type: 'text', text }],
          mode: 'queue',
        },
        AbortSignal.timeout(15000)
      );
      return {
        sent: true,
        sessionId,
        requestId,
        accepted: result?.accepted ?? true,
      };
    },

    async llmSilent({ appId, prompt, system, maxTokens, provider, model } = {}) {
      if (typeof prompt !== 'string' || !prompt.trim()) {
        throw createBridgeError('INVALID_PARAMS', 'llmSilent 需要非空字符串 prompt');
      }
      const mode = requireHostOrCtx(['llmSilent', 'callLlmSilent'], '后台静默调用 DSH 大模型');
      if (mode.mode === 'injected') {
        return invokeInjected(mode.fn, '后台静默调用 DSH 大模型', {
          appId: appId || null,
          prompt,
          system: system || '',
        });
      }

      const llm = getCtxService(ctx, 'llm');
      if (!llm || typeof llm.prepareCall !== 'function') {
        throw createBridgeError('DSH_UNAVAILABLE', '当前 DSH 环境未挂载 llm 服务');
      }

      const agentDefaultModel = getCtxService(ctx, 'agentDefaultModel');
      const selected =
        provider && model
          ? { provider, model }
          : agentDefaultModel?.currentSelection?.() || null;

      if (!selected?.provider || !selected?.model) {
        throw createBridgeError('DSH_UNAVAILABLE', '当前 DSH 尚未配置默认模型，无法静默调用大模型');
      }

      const signal = AbortSignal.timeout(30000);
      const call = await llm.prepareCall(
        {
          provider: selected.provider,
          model: selected.model,
          maxTokens: typeof maxTokens === 'number' && maxTokens > 0 ? maxTokens : 1024,
          ...(selected.reasoningEffort ? { reasoningEffort: selected.reasoningEffort } : {}),
        },
        signal
      );

      let userMessage = {
        id: crypto.randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: prompt }],
        source: { kind: 'user' },
      };
      try {
        const dshLlmMod = await import('@deepseek-ai/dsh-llm');
        if (typeof dshLlmMod?.createUserMessage === 'function') {
          userMessage = dshLlmMod.createUserMessage({
            content: [{ type: 'text', text: prompt }],
            source: { kind: 'user' },
          });
        }
      } catch {
        // 无法解析可选内部包时使用标准纯对象消息格式
      }

      const options = {
        ...call.config,
        messages: [userMessage],
        ...(system ? { system: String(system) } : {}),
        purpose: 'dsh-phone-llm-silent',
        signal,
      };

      let text = '';
      let usage = null;
      let finishReason = null;

      for await (const chunk of call.stream(options)) {
        if (!chunk || typeof chunk !== 'object') continue;
        if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
          text += chunk.text;
        } else if (chunk.type === 'block-end' && chunk.block?.type === 'text' && !text) {
          text += String(chunk.block.text || '');
        } else if (chunk.type === 'usage' && chunk.usage) {
          usage = chunk.usage;
        } else if (chunk.type === 'finish') {
          finishReason = chunk.reason || null;
          if (chunk.usage) usage = chunk.usage;
        }
      }

      return {
        text,
        model: { provider: selected.provider, model: selected.model },
        usage,
        finishReason,
      };
    },

    async registerTool({ appId, toolSchema, name, description, parameters } = {}) {
      const schema =
        toolSchema && typeof toolSchema === 'object'
          ? toolSchema
          : { name, description, parameters };
      if (!schema || !schema.name) {
        throw createBridgeError('INVALID_PARAMS', 'registerTool 需要提供工具 name');
      }

      const mode = requireHostOrCtx(['registerTool'], '注册工具给 DSH 助手');
      if (mode.mode === 'injected') {
        return invokeInjected(mode.fn, '注册工具给 DSH 助手', {
          appId: appId || 'unknown',
          ...schema,
        });
      }

      const tools = getCtxService(ctx, 'tools');
      if (!tools || typeof tools.register !== 'function') {
        throw createBridgeError('DSH_UNAVAILABLE', '当前 DSH 环境未挂载 tools 服务');
      }

      const toolName = String(schema.name);
      const ownerAppId = appId || 'unknown';
      const prevEntry = registeredTools.get(toolName);
      if (prevEntry?.disposer) {
        try {
          prevEntry.disposer();
        } catch {
          // 忽略旧工具反注册错误
        }
        registeredTools.delete(toolName);
      }

      const rawParams =
        schema.parameters?.properties && typeof schema.parameters.properties === 'object'
          ? schema.parameters.properties
          : schema.parameters && typeof schema.parameters === 'object'
            ? schema.parameters
            : {};
      const normalizedParams = {};
      for (const [k, v] of Object.entries(rawParams)) {
        normalizedParams[k] = buildJsonSchemaProperty(v);
      }

      const disposer = tools.register({
        name: toolName,
        description: String(schema.description || `来自小手机应用 ${ownerAppId} 的工具`),
        parameters: normalizedParams,
        output: {
          schema: {
            type: 'object',
            additionalProperties: true,
            properties: {
              ok: { type: 'boolean', required: true },
              tool: { type: 'string', required: true },
            },
          },
          render: (_args, value) => [
            {
              type: 'text',
              text: typeof value === 'string' ? value : JSON.stringify(value),
            },
          ],
        },
        async execute(args) {
          if (!registeredTools.has(toolName)) {
            throw createBridgeError('PERMISSION_DENIED', `工具 ${toolName} 已被停用或注销`);
          }
          sseBus?.emit('dsh.toolCalled', {
            appId: ownerAppId,
            toolName,
            args: args || {},
            ts: Date.now(),
          });
          return {
            ok: true,
            tool: toolName,
            appId: ownerAppId,
            args: args || {},
          };
        },
      });

      registeredTools.set(toolName, {
        appId: ownerAppId,
        disposer: typeof disposer === 'function' ? disposer : null,
      });

      return {
        registered: true,
        tool: {
          appId: ownerAppId,
          name: toolName,
          description: String(schema.description || ''),
          parameters: normalizedParams,
        },
      };
    },

    async unregisterTools(appId = null, name = null) {
      let removed = 0;
      for (const [toolName, entry] of Array.from(registeredTools.entries())) {
        if (appId && entry.appId !== appId) continue;
        if (name && toolName !== String(name)) continue;
        registeredTools.delete(toolName);
        if (typeof entry.disposer === 'function') {
          try {
            entry.disposer();
          } catch {
            // ignore
          }
        }
        removed += 1;
      }
      return { unregistered: true, removed };
    },

    async readChats(input = {}) {
      const query = input?.query && typeof input.query === 'object' ? input.query : input;
      const mode = requireHostOrCtx(['readChats'], '读取 DSH 当前或历史对话');
      if (mode.mode === 'injected') {
        return invokeInjected(mode.fn, '读取 DSH 当前或历史对话', query);
      }

      const sessionController = getCtxService(ctx, 'sessionController');
      if (!sessionController) {
        throw createBridgeError('DSH_UNAVAILABLE', '当前 DSH 环境未挂载 sessionController 服务');
      }

      const signal = AbortSignal.timeout(8000);
      const listRes =
        typeof sessionController.list === 'function'
          ? await sessionController.list({}, signal)
          : { items: [] };
      const sessionsList = Array.isArray(listRes?.items) ? listRes.items : [];
      const targetSessionId =
        query?.sessionId ||
        bridge.getClientState().activeSessionId ||
        sessionsList[0]?.sessionId ||
        null;

      if (!targetSessionId) {
        return { sessionId: null, sessions: sessionsList, chats: [] };
      }

      const maxMessages =
        typeof query?.limit === 'number' && query.limit > 0 ? Math.floor(query.limit) : 50;
      const readFn = sessionController.events || sessionController.page;
      if (typeof readFn !== 'function') {
        throw createBridgeError('DSH_UNAVAILABLE', 'sessionController 缺少 events/page 读取接口');
      }

      const pageRes = await readFn.call(
        sessionController,
        {
          address: { kind: 'session', sessionId: targetSessionId },
          maxMessages,
        },
        signal
      );

      const rawEvents = Array.isArray(pageRes?.events) ? pageRes.events : [];
      const chats = [];
      for (const item of rawEvents) {
        const ev = item?.event || item;
        if (!ev || (ev.type !== 'user/message' && ev.type !== 'assistant/message')) continue;
        const role = ev.type === 'user/message' ? 'user' : 'assistant';
        const content = extractTextFromMessageContent(ev.data?.message?.content ?? ev.data?.content);
        if (query?.role && role !== query.role) continue;
        if (query?.keyword && !content.includes(String(query.keyword))) continue;
        chats.push({
          id: ev.data?.message?.id || `seq_${ev.seq}`,
          seq: ev.seq,
          role,
          content,
          ts: ev.time || null,
        });
      }

      return {
        sessionId: targetSessionId,
        sessions: sessionsList,
        chats,
        hasMore: Boolean(pageRes?.hasMore),
      };
    },

    async modifyChats(input = {}) {
      const op = input?.op && typeof input.op === 'object' ? input.op : input;
      const action = op?.action || op?.type;
      if (!action) {
        throw createBridgeError('INVALID_PARAMS', 'modifyChats 需要提供 action');
      }
      const mode = requireHostOrCtx(['modifyChats'], '修改对话或切换预设');
      if (mode.mode === 'injected') {
        return invokeInjected(mode.fn, '修改对话或切换角色', op);
      }

      const sessionController = getCtxService(ctx, 'sessionController');
      const signal = AbortSignal.timeout(8000);
      const targetSessionId = op.sessionId || bridge.getClientState().activeSessionId;

      if (action === 'create' && typeof sessionController?.create === 'function') {
        const created = await sessionController.create(
          {
            ...(op.cwd ? { cwd: op.cwd } : {}),
            ...(op.workspaceId ? { workspaceId: op.workspaceId } : {}),
            ...(op.agentPreset ? { agentPreset: op.agentPreset } : {}),
          },
          signal
        );
        return { ok: true, action: 'create', ...created };
      }

      if (action === 'fork' && typeof sessionController?.fork === 'function') {
        if (!targetSessionId) {
          throw createBridgeError('INVALID_PARAMS', 'fork 操作需要 sessionId');
        }
        const forked = await sessionController.fork(
          {
            sessionId: targetSessionId,
            ...(op.atSeq !== undefined ? { atSeq: op.atSeq } : {}),
            ...(op.allowMigration !== undefined ? { allowMigration: op.allowMigration } : {}),
          },
          signal
        );
        return { ok: true, action: 'fork', ...forked };
      }

      if (action === 'rename' && typeof sessionController?.rename === 'function') {
        if (!targetSessionId || !op.title) {
          throw createBridgeError('INVALID_PARAMS', 'rename 操作需要 sessionId 和 title');
        }
        const renamed = await sessionController.rename(
          { sessionId: targetSessionId, title: String(op.title) },
          signal
        );
        return { ok: true, action: 'rename', ...renamed };
      }

      if (action === 'cancel' && typeof sessionController?.cancel === 'function') {
        if (!targetSessionId) {
          throw createBridgeError('INVALID_PARAMS', 'cancel 操作需要 sessionId');
        }
        const cancelled = await sessionController.cancel({ sessionId: targetSessionId }, signal);
        return { ok: true, action: 'cancel', ...cancelled };
      }

      if (action === 'switchSession') {
        if (!op.sessionId) {
          throw createBridgeError('INVALID_PARAMS', 'switchSession 需要提供 sessionId');
        }
        await bridge.dispatchCommand('switchSession', { sessionId: String(op.sessionId) });
        return { ok: true, action: 'switchSession', sessionId: String(op.sessionId) };
      }

      if (action === 'switchPreset' || action === 'switchCharacter') {
        const presetId = op.agentPreset || op.preset || op.character;
        const agentPresets = getCtxService(ctx, 'agentPresets');
        const sessionsSvc = getCtxService(ctx, 'sessions');
        if (agentPresets && typeof agentPresets.select === 'function' && targetSessionId && sessionsSvc?.get) {
          const session = sessionsSvc.get(targetSessionId);
          if (session) {
            await agentPresets.select({ id: targetSessionId, session }, String(presetId));
            return { ok: true, action, agentPreset: String(presetId) };
          }
        }
        throw createBridgeError(
          'DSH_UNAVAILABLE',
          'DSH 仅支持在未开聊的新会话上切换 Agent 预设，不支持直接切换已进行对话的角色'
        );
      }

      if (
        action === 'delete' ||
        action === 'update' ||
        action === 'clear' ||
        action === 'deleteMessage' ||
        action === 'editMessage'
      ) {
        throw createBridgeError(
          'DSH_UNAVAILABLE',
          `DSH 会话日志为只追加（append-only）架构，不支持 “${action}” 删除或篡改历史单条消息`
        );
      }

      throw createBridgeError('DSH_UNAVAILABLE', `当前 DSH 版本不支持 modifyChats 动作: ${action}`);
    },

    async readMemory(input = {}) {
      const query = input?.query && typeof input.query === 'object' ? input.query : input;
      const mode = requireHostOrCtx(['readMemory'], '读取角色设定/记忆/知识库');
      if (mode.mode === 'injected') {
        return invokeInjected(mode.fn, '读取角色设定/记忆/知识库', query);
      }

      const agentPresets = getCtxService(ctx, 'agentPresets');
      let presets = [];
      if (agentPresets && typeof agentPresets.remoteExportList === 'function') {
        try {
          const res = await agentPresets.remoteExportList();
          presets = Array.isArray(res?.presets) ? res.presets : [];
        } catch {
          presets = [];
        }
      }

      const profile = getCtxService(ctx, 'profileContext');
      const memoryFiles = [];
      const candidateDirs = [profile?.dir, process.cwd()].filter(Boolean);
      const seenPaths = new Set();

      for (const base of candidateDirs) {
        for (const rel of ['AGENTS.md', '.agents/memory']) {
          const target = path.join(base, rel);
          if (seenPaths.has(target) || !fs.existsSync(target)) continue;
          seenPaths.add(target);
          const stat = fs.statSync(target);
          if (stat.isFile()) {
            memoryFiles.push({
              path: rel,
              content: fs.readFileSync(target, 'utf8').slice(0, 16384),
            });
          } else if (stat.isDirectory()) {
            for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
              if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
              const fileFull = path.join(target, entry.name);
              memoryFiles.push({
                path: `${rel}/${entry.name}`,
                content: fs.readFileSync(fileFull, 'utf8').slice(0, 16384),
              });
            }
          }
        }
      }

      return {
        source: 'dsh-presets-and-memory',
        presets,
        memoryFiles,
        note: 'DSH 无统一独立记忆/知识库单库，已如实返回可用 Agent 预设与工作区记忆文件',
      };
    },

    async getGlobalConfig() {
      const mode = requireHostOrCtx(['getGlobalConfig'], '读取 DSH 全局配置');
      if (mode.mode === 'injected') {
        return invokeInjected(mode.fn, '读取 DSH 全局配置');
      }
      const settingsController = getCtxService(ctx, 'settingsController');
      if (!settingsController || typeof settingsController.describe !== 'function') {
        throw createBridgeError('DSH_UNAVAILABLE', '当前 DSH 环境未挂载 settingsController 服务');
      }
      return settingsController.describe();
    },

    async setGlobalConfig(patch = {}) {
      if (!patch || typeof patch !== 'object') {
        throw createBridgeError('INVALID_PARAMS', 'setGlobalConfig 需要对象参数');
      }
      const mode = requireHostOrCtx(['setGlobalConfig'], '修改 DSH 全局配置');
      if (mode.mode === 'injected') {
        return invokeInjected(mode.fn, '修改 DSH 全局配置', patch);
      }
      const settingsController = getCtxService(ctx, 'settingsController');
      if (!settingsController || typeof settingsController.update !== 'function') {
        throw createBridgeError('DSH_UNAVAILABLE', '当前 DSH 环境未挂载 settingsController 服务');
      }
      const ns = patch.namespace || patch.ns;
      const body = patch.patch && typeof patch.patch === 'object' ? patch.patch : patch.values;
      if (!ns || !body || typeof body !== 'object') {
        throw createBridgeError(
          'INVALID_PARAMS',
          'DSH 修改全局配置需要指定 { namespace, patch }（已自动过滤敏感密钥）'
        );
      }
      return settingsController.update(String(ns), body, patch.expectedRevision);
    },

    async getPreviewState() {
      throw createBridgeError('DSH_UNAVAILABLE', '真实 DSH 宿主模式不提供模拟预览台状态接口');
    },

    async setPreviewState() {
      throw createBridgeError('DSH_UNAVAILABLE', '真实 DSH 宿主模式不支持修改模拟预览台状态');
    },

    dispose() {
      bridge.closeAll();
      for (const entry of registeredTools.values()) {
        if (typeof entry?.disposer === 'function') {
          try {
            entry.disposer();
          } catch {
            // ignore
          }
        }
      }
      registeredTools.clear();
      while (unsubscribers.length > 0) {
        const unsub = unsubscribers.pop();
        try {
          unsub();
        } catch {
          // 忽略卸载阶段的监听器清理异常
        }
      }
    },
  };
}
