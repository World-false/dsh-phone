/**
 * DSH 浅层配合与独立预览宿主面板（dsh-quickbar.js）：
 * - 切换助手空闲/忙碌
 * - 实时查看填入的输入框草稿
 * - 渲染应用挂载的固定快捷按钮并支持点击回传
 * - 查看大模型额度调用日志与模拟对话/记忆/全局配置
 */

export function createDshQuickbar({
  containerEl,
  api,
  rpcHost = null,
  onAssistantStateChange,
} = {}) {
  let previewState = null;
  let collapsed = false;
  let activeTab = 'logs'; // 'logs' | 'chats' | 'memory' | 'config'
  let sseConn = null;

  async function refresh() {
    try {
      const res = await api.getPreviewDshState();
      previewState = res.state || null;
      onAssistantStateChange?.({ busy: Boolean(previewState?.busy) });
      render();
    } catch {
      if (containerEl) {
        containerEl.innerHTML = '<div style="padding:14px;font-size:12px;color:var(--text-muted);">未开启预览模拟模式（请以 --preview 启动服务）</div>';
      }
    }
  }

  function render() {
    if (!containerEl) return;
    containerEl.classList.toggle('is-collapsed', collapsed);

    if (collapsed) {
      containerEl.innerHTML = `
        <div style="display:flex;flex-direction:column;align-items:center;padding:10px 4px;gap:12px;">
          <button type="button" class="btn-secondary btn-sm" data-act="toggle" title="展开 DSH 模拟台">展开</button>
          <span style="writing-mode:vertical-rl;font-size:12px;color:var(--text-secondary);">DSH 模拟宿主台</span>
        </div>
      `;
      containerEl.querySelector('[data-act="toggle"]').addEventListener('click', () => {
        collapsed = false;
        render();
      });
      return;
    }

    const state = previewState || {
      busy: false,
      inputDraft: '',
      quickButtons: [],
      registeredTools: [],
      currentCharacter: '默认助手',
      chats: [],
      memory: {},
      globalConfig: {},
      llmLogs: [],
      quotaUsed: { calls: 0, estimatedTokens: 0 },
    };

    const calls = Number(state.quotaUsed?.calls || 0);
    const estTokens = Number(state.quotaUsed?.estimatedTokens || 0);

    containerEl.innerHTML = `
      <div class="dsh-panel-header">
        <div style="display:flex;align-items:center;gap:8px;">
          <strong style="font-size:13px;">DSH 模拟宿主台</strong>
          <span class="dsh-pill ${state.busy ? 'is-busy' : ''}">
            <span class="dsh-dot"></span>
            <span>${state.busy ? '助手忙碌' : '助手空闲'}</span>
          </span>
        </div>
        <button type="button" class="btn-secondary btn-sm" data-act="toggle">收起</button>
      </div>
      <div class="dsh-panel-body">
        <div class="dsh-card">
          <div class="dsh-card-title">
            <span>助手运行状态</span>
            <button type="button" class="btn-secondary btn-sm" data-act="toggle-busy">
              切换为${state.busy ? '空闲' : '忙碌'}
            </button>
          </div>
        </div>

        <div class="dsh-card">
          <div class="dsh-card-title">
            <span>DSH 固定快捷按钮区</span>
            <span style="font-weight:400;color:var(--text-muted);">${(state.quickButtons || []).length} 个按钮</span>
          </div>
          <div class="dsh-quick-buttons" data-area="quick-buttons"></div>
        </div>

        <div class="dsh-card">
          <div class="dsh-card-title">
            <span>DSH 输入框草稿（只填不发）</span>
            <div style="display:flex;gap:4px;">
              <button type="button" class="btn-secondary btn-sm" data-act="clear-draft">清空</button>
              <button type="button" class="btn-primary btn-sm" data-act="send-draft">模拟发送</button>
            </div>
          </div>
          <textarea class="dsh-textarea" data-field="draft" placeholder="应用通过 dsh.fillInput 填入的草稿会显示在这里..."></textarea>
        </div>

        <div class="dsh-card">
          <div class="dsh-card-title">
            <span>大模型额度统计</span>
            <span class="tag-badge is-amber">调用 ${calls} 次 · ~${estTokens} tokens</span>
          </div>
          <div class="dsh-tabs">
            <button type="button" class="category-chip ${activeTab === 'logs' ? 'is-active' : ''}" data-tab="logs">日志 (${(state.llmLogs || []).length})</button>
            <button type="button" class="category-chip ${activeTab === 'chats' ? 'is-active' : ''}" data-tab="chats">对话 (${(state.chats || []).length})</button>
            <button type="button" class="category-chip ${activeTab === 'memory' ? 'is-active' : ''}" data-tab="memory">记忆</button>
            <button type="button" class="category-chip ${activeTab === 'config' ? 'is-active' : ''}" data-tab="config">配置</button>
          </div>
          <div data-area="tab-content"></div>
        </div>
      </div>
    `;

    containerEl.querySelector('[data-act="toggle"]').addEventListener('click', () => {
      collapsed = true;
      render();
    });

    containerEl.querySelector('[data-act="toggle-busy"]').addEventListener('click', async () => {
      const res = await api.setPreviewDshState({ busy: !state.busy });
      previewState = res.state;
      onAssistantStateChange?.({ busy: Boolean(previewState?.busy) });
      rpcHost?.broadcastEvent?.('dshAssistantStateChanged', { busy: Boolean(previewState?.busy) });
      render();
    });

    const quickArea = containerEl.querySelector('[data-area="quick-buttons"]');
    if (!state.quickButtons || state.quickButtons.length === 0) {
      const empty = document.createElement('span');
      empty.style.cssText = 'font-size:12px;color:var(--text-muted);';
      empty.textContent = '暂无应用挂载快捷按钮';
      quickArea.appendChild(empty);
    } else {
      for (const btn of state.quickButtons) {
        const el = document.createElement('button');
        el.type = 'button';
        el.className = 'dsh-quick-btn';
        el.textContent = `${btn.icon ? `${btn.icon} ` : ''}${btn.label} (${btn.appId})`;
        el.addEventListener('click', async () => {
          const result = await api.triggerPreviewQuickButton({
            appId: btn.appId,
            actionId: btn.id,
            payload: { from: 'dsh-preview-quickbar' },
          });
          if (rpcHost && result?.triggered) {
            rpcHost.pushEvent(btn.appId, 'dshQuickActionClicked', {
              actionId: btn.id,
              payload: result.triggered.payload,
            });
          }
        });
        quickArea.appendChild(el);
      }
    }

    const draftEl = containerEl.querySelector('[data-field="draft"]');
    draftEl.value = state.inputDraft || '';
    draftEl.addEventListener('change', async () => {
      const res = await api.setPreviewDshState({ inputDraft: draftEl.value });
      previewState = res.state;
    });

    containerEl.querySelector('[data-act="clear-draft"]').addEventListener('click', async () => {
      const res = await api.setPreviewDshState({ inputDraft: '' });
      previewState = res.state;
      render();
    });

    containerEl.querySelector('[data-act="send-draft"]').addEventListener('click', async () => {
      const text = draftEl.value.trim();
      if (!text) return;
      const nextChats = [
        ...(state.chats || []),
        { id: `chat_${Date.now()}`, role: 'user', content: text, ts: Date.now() },
      ];
      const res = await api.setPreviewDshState({ chats: nextChats, inputDraft: '' });
      previewState = res.state;
      render();
    });

    for (const tabBtn of containerEl.querySelectorAll('[data-tab]')) {
      tabBtn.addEventListener('click', () => {
        activeTab = tabBtn.dataset.tab;
        render();
      });
    }

    const tabContent = containerEl.querySelector('[data-area="tab-content"]');
    renderTabContent(tabContent, state);
  }

  function renderTabContent(el, state) {
    if (activeTab === 'logs') {
      const logs = state.llmLogs || [];
      el.innerHTML = `
        <div style="display:flex;justify-content:flex-end;margin-bottom:6px;">
          <button type="button" class="btn-secondary btn-sm" data-act="clear-logs">清空日志</button>
        </div>
        <div class="dsh-log-list">
          ${
            logs.length === 0
              ? '<div style="font-size:12px;color:var(--text-muted);text-align:center;padding:10px;">暂无大模型调用记录</div>'
              : logs
                  .slice()
                  .reverse()
                  .map(
                    (l) => `
                  <div class="dsh-log-item">
                    <div><strong>${escapeHtml(String(l.type || ''))}</strong> · 应用: ${escapeHtml(String(l.appId || '未知'))} · ~${Number(l.estimatedTokens) || 0} tokens</div>
                    <div style="color:var(--text-secondary);">输入: ${escapeHtml(String(l.input || '').slice(0, 80))}</div>
                    <div style="color:var(--text-muted);">输出: ${escapeHtml(String(l.output || '').slice(0, 80))}</div>
                  </div>`
                  )
                  .join('')
          }
        </div>
      `;
      el.querySelector('[data-act="clear-logs"]').addEventListener('click', async () => {
        const res = await api.setPreviewDshState({ clearLogs: true });
        previewState = res.state;
        render();
      });
      return;
    }

    if (activeTab === 'chats') {
      const chats = state.chats || [];
      el.innerHTML = `
        <div style="font-size:11px;color:var(--text-muted);margin-bottom:6px;">当前角色：${escapeHtml(state.currentCharacter || '默认助手')}</div>
        <div class="dsh-log-list">
          ${chats
            .map(
              (c) => `
            <div class="dsh-log-item">
              <strong>${c.role === 'user' ? '用户' : '助手'}</strong>: ${escapeHtml(c.content)}
            </div>`
            )
            .join('')}
        </div>
      `;
      return;
    }

    if (activeTab === 'memory') {
      el.innerHTML = `
        <textarea class="dsh-textarea" data-field="memory" style="min-height:140px;font-family:var(--font-mono);font-size:11px;"></textarea>
        <div style="display:flex;justify-content:flex-end;margin-top:6px;">
          <button type="button" class="btn-secondary btn-sm" data-act="save-memory">保存模拟记忆</button>
        </div>
      `;
      const memBox = el.querySelector('[data-field="memory"]');
      memBox.value = JSON.stringify(state.memory || {}, null, 2);
      el.querySelector('[data-act="save-memory"]').addEventListener('click', async () => {
        try {
          const parsed = JSON.parse(memBox.value);
          const res = await api.setPreviewDshState({ memory: parsed });
          previewState = res.state;
          render();
        } catch {
          memBox.style.borderColor = 'var(--danger)';
        }
      });
      return;
    }

    const cfg = state.globalConfig || {};
    const toolsText = (state.registeredTools || []).length === 0
      ? '暂无'
      : state.registeredTools.map((t) => `${escapeHtml(String(t.name || ''))} (${escapeHtml(String(t.appId || ''))})`).join('、');

    el.innerHTML = `
      <div class="shell-field">
        <label>模拟模型名称</label>
        <input type="text" class="shell-input" data-field="model" value="${escapeHtml(cfg.model || 'mock-gpt-4o-mini')}" />
      </div>
      <div class="shell-field" style="margin-top:6px;">
        <label>已注册工具 (${(state.registeredTools || []).length})</label>
        <div style="font-size:11px;color:var(--text-secondary);">${toolsText}</div>
      </div>
      <div style="display:flex;justify-content:flex-end;margin-top:8px;">
        <button type="button" class="btn-secondary btn-sm" data-act="save-cfg">保存配置</button>
      </div>
    `;
    el.querySelector('[data-act="save-cfg"]').addEventListener('click', async () => {
      const model = el.querySelector('[data-field="model"]').value.trim();
      const res = await api.setPreviewDshState({ globalConfig: { model } });
      previewState = res.state;
      render();
    });
  }

  function startSseSync() {
    sseConn = api.subscribeEvents((eventName) => {
      if (eventName === 'dsh.state' || eventName === 'dsh.quickClick') {
        refresh();
      }
    });
  }

  refresh();
  startSseSync();

  return {
    refresh,
    render,
    setCollapsed(next) {
      collapsed = Boolean(next);
      render();
    },
    destroy() {
      sseConn?.close();
    },
  };
}

function escapeHtml(str) {
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}
