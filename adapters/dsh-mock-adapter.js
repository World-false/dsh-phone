import { createBridgeError } from './bridge-interface.js';

/**
 * 独立本地预览与自动化测试专用的 DSH 模拟宿主适配器。
 * 维护模拟助手状态、输入框草稿、快捷按钮、模拟大模型日志与额度、对话、记忆与全局配置。
 */
export function createDshMockAdapter({ sseBus } = {}) {
  const state = {
    appearance: {
      theme: 'light',
      lang: 'zh-CN',
    },
    assistantBusy: false,
    inputDraft: '',
    inputDraftChoice: 'cancel',
    quickButtons: [],
    registeredTools: [],
    currentCharacter: '默认助手',
    chats: [
      {
        id: 'chat_1',
        role: 'user',
        content: '你好，帮我整理今天的待办事项。',
        ts: Date.now() - 60000,
      },
      {
        id: 'chat_2',
        role: 'assistant',
        content: '好的，请把你的想法发给我，或者用小手机便签整理后填入输入框。',
        ts: Date.now() - 30000,
      },
    ],
    memory: {
      character: {
        name: '默认助手',
        persona: '友善、直接、讲大白话的个人数字助手',
      },
      longTerm: ['偏好简洁明了的中文回答'],
      knowledge: [
        {
          id: 'kb_1',
          title: '工作习惯',
          content: '重要草稿先确认再发送',
        },
      ],
    },
    globalConfig: {
      model: 'mock-gpt-4o-mini',
      temperature: 0.7,
      theme: 'light',
      lang: 'zh-CN',
    },
    llmLogs: [],
    quotaUsed: {
      calls: 0,
      estimatedTokens: 0,
    },
  };

  function emitState(extra = {}) {
    if (!sseBus) return;
    sseBus.emit('dsh.state', {
      busy: state.assistantBusy,
      inputDraft: state.inputDraft,
      quickButtons: state.quickButtons.map((b) => ({ ...b })),
      quotaUsed: { ...state.quotaUsed },
      appearance: { ...state.appearance },
      ...extra,
    });
  }

  function snapshot() {
    return {
      appearance: { ...state.appearance },
      busy: state.assistantBusy,
      assistantBusy: state.assistantBusy,
      inputDraft: state.inputDraft,
      quickButtons: state.quickButtons.map((b) => ({ ...b })),
      registeredTools: state.registeredTools.map((t) => ({ ...t })),
      currentCharacter: state.currentCharacter,
      chats: state.chats.map((c) => ({ ...c })),
      memory: structuredClone(state.memory),
      globalConfig: { ...state.globalConfig },
      llmLogs: state.llmLogs.map((l) => ({ ...l })),
      quotaUsed: { ...state.quotaUsed },
    };
  }

  return {
    isMock: true,

    async getAppearance() {
      return { ...state.appearance };
    },

    async readStatus() {
      return { busy: state.assistantBusy };
    },

    async fillInput(input) {
      const text = typeof input === 'string' ? input : input?.text;
      if (typeof text !== 'string') {
        throw createBridgeError('INVALID_PARAMS', 'fillInput 需要提供字符串 text');
      }
      const choice = state.inputDraft ? state.inputDraftChoice : 'keep';
      state.inputDraftChoice = 'cancel';
      if (choice === 'cancel') return { filled: false, cancelled: true };
      state.inputDraft = choice === 'append' ? `${state.inputDraft}\n\n${text}` : text;
      emitState({ eventType: 'fillInput', appId: input?.appId || null });
      return { filled: true, text: state.inputDraft };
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
      const idx = state.quickButtons.findIndex(
        (item) => item.appId === button.appId && item.id === button.id
      );
      if (idx >= 0) {
        state.quickButtons[idx] = button;
      } else {
        state.quickButtons.push(button);
      }
      emitState({ eventType: 'registerQuickButton', appId: button.appId });
      return { registered: true, temporary: isTemporary, button: { ...button } };
    },

    async unregisterQuickButtons(appId = null, id = null, { temporaryOnly = false, instanceToken = null } = {}) {
      const before = state.quickButtons.length;
      state.quickButtons = state.quickButtons.filter((b) => {
        if (appId && b.appId !== appId) return true;
        if (id && b.id !== String(id)) return true;
        if (temporaryOnly && !b.temporary) return true;
        if (instanceToken && b.instanceToken !== String(instanceToken)) return true;
        return false;
      });
      if (state.quickButtons.length !== before) {
        emitState({ eventType: 'unregisterQuickButton', appId: appId || null });
      }
      return { unregistered: true, remaining: state.quickButtons.length };
    },

    async unregisterTools(appId = null, name = null) {
      const before = state.registeredTools.length;
      state.registeredTools = state.registeredTools.filter((t) => {
        if (appId && t.appId !== appId) return true;
        if (name && t.name !== String(name)) return true;
        return false;
      });
      if (state.registeredTools.length !== before) {
        emitState({ eventType: 'unregisterTool', appId: appId || null });
      }
      return { unregistered: true, remaining: state.registeredTools.length };
    },

    async triggerQuickButton({ appId, actionId, id, payload } = {}) {
      const targetId = actionId || id;
      if (!targetId) {
        throw createBridgeError('INVALID_PARAMS', 'triggerQuickButton 需要提供 actionId 或 id');
      }
      const matched = state.quickButtons.find(
        (b) => b.id === targetId && (!appId || b.appId === appId)
      );
      const eventPayload = {
        appId: appId || matched?.appId || null,
        actionId: String(targetId),
        payload: payload ?? null,
        temporary: Boolean(matched?.temporary),
        instanceToken: matched?.instanceToken || null,
        ts: Date.now(),
      };
      if (sseBus) {
        sseBus.emit('dsh.quickClick', eventPayload);
      }
      return { triggered: true, ...eventPayload };
    },

    async sendMessage(input) {
      const text = typeof input === 'string' ? input : input?.text;
      const appId = typeof input === 'object' ? input?.appId : null;
      if (typeof text !== 'string' || !text.trim()) {
        throw createBridgeError('INVALID_PARAMS', 'sendMessage 需要非空字符串 text');
      }
      const now = Date.now();
      const userMsg = {
        id: `chat_${now}_u`,
        role: 'user',
        content: text,
        appId: appId || null,
        ts: now,
      };
      const replyText = `[模拟助手回复] 已收到来自 ${appId || '应用'} 的消息：${text}`;
      const assistantMsg = {
        id: `chat_${now}_a`,
        role: 'assistant',
        content: replyText,
        ts: now + 1,
      };
      state.chats.push(userMsg, assistantMsg);
      const estimatedTokens = Math.max(10, text.length * 2 + replyText.length * 2);
      state.quotaUsed.calls += 1;
      state.quotaUsed.estimatedTokens += estimatedTokens;
      state.llmLogs.push({
        id: `llm_${now}`,
        type: 'sendMessage',
        appId: appId || null,
        input: text,
        output: replyText,
        estimatedTokens,
        ts: now,
      });
      emitState({ eventType: 'sendMessage', appId: appId || null });
      return {
        sent: true,
        userMessage: userMsg,
        reply: assistantMsg,
        quotaUsed: { ...state.quotaUsed },
      };
    },

    async llmSilent({ appId, prompt, system } = {}) {
      if (typeof prompt !== 'string' || !prompt.trim()) {
        throw createBridgeError('INVALID_PARAMS', 'llmSilent 需要非空字符串 prompt');
      }
      const now = Date.now();
      const output = `[模拟后台大模型输出] ${prompt.slice(0, 80)}`;
      const estimatedTokens = Math.max(8, prompt.length * 2 + (system ? system.length : 0) + output.length);
      state.quotaUsed.calls += 1;
      state.quotaUsed.estimatedTokens += estimatedTokens;
      state.llmLogs.push({
        id: `llm_${now}`,
        type: 'llmSilent',
        appId: appId || null,
        system: system || '',
        input: prompt,
        output,
        estimatedTokens,
        ts: now,
      });
      emitState({ eventType: 'llmSilent', appId: appId || null });
      return {
        text: output,
        usage: { estimatedTokens },
        quotaUsed: { ...state.quotaUsed },
      };
    },

    async registerTool({ appId, toolSchema, name, description, parameters } = {}) {
      const schema = toolSchema && typeof toolSchema === 'object' ? toolSchema : { name, description, parameters };
      if (!schema || !schema.name) {
        throw createBridgeError('INVALID_PARAMS', 'registerTool 需要提供工具 name');
      }
      const record = {
        appId: appId || 'unknown',
        name: String(schema.name),
        description: schema.description ? String(schema.description) : '',
        parameters: schema.parameters || {},
      };
      const idx = state.registeredTools.findIndex(
        (t) => t.appId === record.appId && t.name === record.name
      );
      if (idx >= 0) {
        state.registeredTools[idx] = record;
      } else {
        state.registeredTools.push(record);
      }
      emitState({ eventType: 'registerTool', appId: record.appId });
      return { registered: true, tool: { ...record } };
    },

    async readChats(input = {}) {
      const query = input?.query && typeof input.query === 'object' ? input.query : input;
      let list = state.chats;
      if (query?.role) {
        list = list.filter((item) => item.role === query.role);
      }
      if (query?.keyword) {
        const kw = String(query.keyword);
        list = list.filter((item) => String(item.content || '').includes(kw));
      }
      if (typeof query?.limit === 'number' && query.limit > 0) {
        list = list.slice(-query.limit);
      }
      return {
        currentCharacter: state.currentCharacter,
        chats: list.map((c) => ({ ...c })),
      };
    },

    async modifyChats(input = {}) {
      const op = input?.op && typeof input.op === 'object' ? input.op : input;
      const action = op?.action || op?.type;
      if (!action) {
        throw createBridgeError('INVALID_PARAMS', 'modifyChats 需要提供 action');
      }
      if (action === 'append') {
        state.chats.push({
          id: op.id || `chat_${Date.now()}`,
          role: op.role || 'user',
          content: String(op.content ?? ''),
          ts: Date.now(),
        });
      } else if (action === 'delete') {
        state.chats = state.chats.filter((c) => c.id !== op.id);
      } else if (action === 'update') {
        const target = state.chats.find((c) => c.id === op.id);
        if (target && op.content !== undefined) {
          target.content = String(op.content);
        }
      } else if (action === 'switchCharacter') {
        if (!op.character) {
          throw createBridgeError('INVALID_PARAMS', 'switchCharacter 需要提供 character');
        }
        state.currentCharacter = String(op.character);
        state.memory.character.name = state.currentCharacter;
      } else if (action === 'clear') {
        state.chats = [];
      } else {
        throw createBridgeError('INVALID_PARAMS', `不支持的 modifyChats 操作: ${action}`);
      }
      emitState({ eventType: 'modifyChats' });
      return {
        ok: true,
        currentCharacter: state.currentCharacter,
        chatsCount: state.chats.length,
      };
    },

    async readMemory(input = {}) {
      const query = input?.query && typeof input.query === 'object' ? input.query : input;
      if (query?.section && Object.hasOwn(state.memory, query.section)) {
        return { [query.section]: structuredClone(state.memory[query.section]) };
      }
      return structuredClone(state.memory);
    },

    async getGlobalConfig() {
      return { ...state.globalConfig };
    },

    async setGlobalConfig(patch = {}) {
      if (!patch || typeof patch !== 'object') {
        throw createBridgeError('INVALID_PARAMS', 'setGlobalConfig 需要对象参数');
      }
      Object.assign(state.globalConfig, patch);
      if (patch.theme === 'dark' || patch.theme === 'light') {
        state.appearance.theme = patch.theme;
      }
      if (typeof patch.lang === 'string' && patch.lang) {
        state.appearance.lang = patch.lang;
      }
      emitState({ eventType: 'setGlobalConfig' });
      return { ...state.globalConfig };
    },

    async getPreviewState() {
      return snapshot();
    },

    async setPreviewState(patch = {}) {
      if (!patch || typeof patch !== 'object') {
        throw createBridgeError('INVALID_PARAMS', 'setPreviewState 需要对象参数');
      }
      if (['append', 'replace', 'cancel'].includes(patch.inputDraftChoice)) {
        state.inputDraftChoice = patch.inputDraftChoice;
      }
      if (typeof patch.busy === 'boolean') {
        state.assistantBusy = patch.busy;
      }
      if (typeof patch.assistantBusy === 'boolean') {
        state.assistantBusy = patch.assistantBusy;
      }
      if (patch.appearance && typeof patch.appearance === 'object') {
        if (patch.appearance.theme === 'dark' || patch.appearance.theme === 'light') {
          state.appearance.theme = patch.appearance.theme;
          state.globalConfig.theme = patch.appearance.theme;
        }
        if (typeof patch.appearance.lang === 'string' && patch.appearance.lang) {
          state.appearance.lang = patch.appearance.lang;
          state.globalConfig.lang = patch.appearance.lang;
        }
      }
      if (typeof patch.inputDraft === 'string') {
        state.inputDraft = patch.inputDraft;
      }
      if (typeof patch.currentCharacter === 'string' && patch.currentCharacter) {
        state.currentCharacter = patch.currentCharacter;
      }
      if (Array.isArray(patch.chats)) {
        state.chats = patch.chats.map((c) => ({ ...c }));
      }
      if (patch.memory && typeof patch.memory === 'object') {
        state.memory = structuredClone(patch.memory);
      }
      if (patch.globalConfig && typeof patch.globalConfig === 'object') {
        Object.assign(state.globalConfig, patch.globalConfig);
      }
      if (patch.clearLogs) {
        state.llmLogs = [];
        state.quotaUsed = { calls: 0, estimatedTokens: 0 };
      }
      if (patch.triggerQuickButton) {
        await this.triggerQuickButton(patch.triggerQuickButton);
      }
      emitState({ eventType: 'previewStateChanged' });
      return snapshot();
    },
  };
}
