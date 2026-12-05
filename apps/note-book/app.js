/**
 * DSH 小手机样本应用：便签（note-book）
 * 纯原生 ES Module，零第三方依赖，源码明文可读。
 */

const STORAGE_KEY_NOTES = 'notes_v1';
const STORAGE_KEY_PREFS = 'prefs_v1';
const QUICK_BUTTON_ID = 'quick-note';

function createNoteId() {
  return `note_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function buildStarterNotes() {
  const now = Date.now();
  return [
    {
      id: createNoteId(),
      title: '欢迎使用小手机便签',
      content: [
        '这是一条示例便签，保存在应用自己的隔离私有存储中。',
        '',
        '你可以试试下面这些功能：',
        '1. 新建、编辑、置顶、搜索与删除便签',
        '2. 导入或导出单个 .md / .txt 文件',
        '3. 一键复制正文，或填入 DSH 输入框（绝不自动发送）',
        '4. 在上方挂载“记一条便签”到 DSH 快捷栏',
        '5. 把便签内容发送给小手机里的其他应用',
      ].join('\n'),
      tags: ['指南', '示例'],
      pinned: true,
      createdAt: now - 120000,
      updatedAt: now - 120000,
    },
    {
      id: createNoteId(),
      title: '给助手的提问草稿',
      content: '请帮我把今天记录的灵感整理成三条可执行的行动计划，先列出优先级最高的事项。',
      tags: ['DSH', '草稿'],
      pinned: false,
      createdAt: now - 60000,
      updatedAt: now - 60000,
    },
  ];
}

function isPermissionError(err) {
  const code = err?.code || '';
  return (
    code === 'PERMISSION_DENIED' ||
    code === 'USER_REJECTED_SILENT' ||
    code === 'NOT_DECLARED'
  );
}

function formatTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${min}`;
}

function parseTagsText(raw) {
  return String(raw || '')
    .split(/[,，]/)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 8);
}

function sanitizeFileBase(title) {
  const cleaned = String(title || '未命名便签')
    .trim()
    .replace(/[\\/:*?"<>|]/g, '_')
    .slice(0, 60);
  return cleaned || '未命名便签';
}

function main() {
  const sdk = window.PhoneSDK;
  if (!sdk) {
    return;
  }

  const state = {
    notes: [],
    selectedId: null,
    searchQuery: '',
    storageAvailable: true,
    quickButtonMounted: false,
    saveTimer: null,
    dirty: false,
  };

  const els = {
    workspace: document.getElementById('workspace'),
    saveStatus: document.getElementById('save-status'),
    storageWarning: document.getElementById('storage-warning'),
    storageWarningText: document.getElementById('storage-warning-text'),
    btnRetryStorage: document.getElementById('btn-retry-storage'),
    btnBackList: document.getElementById('btn-back-list'),
    btnNewNote: document.getElementById('btn-new-note'),
    btnEmptyNew: document.getElementById('btn-empty-new'),
    btnMountQuick: document.getElementById('btn-mount-quick'),
    btnImportFile: document.getElementById('btn-import-file'),
    quickDot: document.getElementById('quick-btn-dot'),
    quickStatus: document.getElementById('quick-btn-status'),
    searchInput: document.getElementById('search-input'),
    noteCount: document.getElementById('note-count'),
    noteList: document.getElementById('note-list'),
    editorEmpty: document.getElementById('editor-empty'),
    editorCard: document.getElementById('editor-card'),
    noteTitle: document.getElementById('note-title'),
    noteTags: document.getElementById('note-tags'),
    noteStats: document.getElementById('note-stats'),
    noteContent: document.getElementById('note-content'),
    btnPinNote: document.getElementById('btn-pin-note'),
    btnDeleteNote: document.getElementById('btn-delete-note'),
    btnCopyNote: document.getElementById('btn-copy-note'),
    btnFillDsh: document.getElementById('btn-fill-dsh'),
    btnExportNote: document.getElementById('btn-export-note'),
    btnShareApp: document.getElementById('btn-share-app'),
    degradeHint: document.getElementById('degrade-hint'),
    degradeHintText: document.getElementById('degrade-hint-text'),
    btnCloseHint: document.getElementById('btn-close-hint'),
    modalBackdrop: document.getElementById('modal-backdrop'),
    modalBox: document.getElementById('modal-box'),
    toastHost: document.getElementById('toast-host'),
  };

  function showToast(message, isError = false) {
    const item = document.createElement('div');
    item.className = `nb-toast${isError ? ' is-error' : ''}`;
    item.textContent = message;
    els.toastHost.appendChild(item);
    setTimeout(() => item.remove(), 2600);
  }

  function showDegradeHint(text) {
    els.degradeHintText.textContent = text;
    els.degradeHint.classList.remove('hidden');
  }

  function hideDegradeHint() {
    els.degradeHint.classList.add('hidden');
  }

  function setSaveStatus(text) {
    els.saveStatus.textContent = text;
  }

  function applyTheme(theme) {
    const mode = theme === 'dark' ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', mode);
  }

  function updateQuickButtonUi() {
    els.quickDot.classList.toggle('is-online', state.quickButtonMounted);
    els.quickStatus.textContent = state.quickButtonMounted
      ? 'DSH 快捷入口：“记一条便签”已挂载'
      : 'DSH 快捷入口：未挂载';
    els.btnMountQuick.textContent = state.quickButtonMounted
      ? '✓ 已挂载快捷按钮'
      : '挂载“记一条便签”';
    els.btnMountQuick.classList.toggle('is-mounted', state.quickButtonMounted);
  }

  function getSelectedNote() {
    return state.notes.find((n) => n.id === state.selectedId) || null;
  }

  function getSortedFilteredNotes() {
    const kw = state.searchQuery.trim().toLowerCase();
    const filtered = state.notes.filter((note) => {
      if (!kw) return true;
      const hay = [
        note.title || '',
        note.content || '',
        Array.isArray(note.tags) ? note.tags.join(' ') : '',
      ]
        .join('\n')
        .toLowerCase();
      return hay.includes(kw);
    });
    return filtered.sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) {
        return a.pinned ? -1 : 1;
      }
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    });
  }

  function updateWindowTitle(note) {
    const title = note && note.title ? `便签 · ${note.title}` : '便签';
    sdk.ui.setTitle(title).catch(() => {
      // 若 ui.window 被关闭，静默保留页内标题
    });
  }

  function renderList() {
    const list = getSortedFilteredNotes();
    els.noteCount.textContent = `${list.length} 条`;
    els.noteList.innerHTML = '';

    if (list.length === 0) {
      const empty = document.createElement('li');
      empty.className = 'nb-note-item';
      empty.style.cursor = 'default';
      empty.textContent = state.searchQuery ? '没有匹配的便签' : '暂无便签，点击右上角“+ 新建”';
      els.noteList.appendChild(empty);
      return;
    }

    for (const note of list) {
      const li = document.createElement('li');
      li.className = `nb-note-item${note.id === state.selectedId ? ' is-selected' : ''}`;
      li.dataset.noteId = note.id;

      const head = document.createElement('div');
      head.className = 'nb-note-item-head';

      const titleSpan = document.createElement('span');
      titleSpan.className = 'nb-note-item-title';
      titleSpan.textContent = `${note.pinned ? '📌 ' : ''}${note.title || '未命名便签'}`;
      head.appendChild(titleSpan);

      const preview = document.createElement('div');
      preview.className = 'nb-note-item-preview';
      const firstLine = String(note.content || '').trim().split(/\r?\n/)[0] || '（空白内容）';
      preview.textContent = firstLine;

      const foot = document.createElement('div');
      foot.className = 'nb-note-item-foot';

      const tagSpan = document.createElement('span');
      if (Array.isArray(note.tags) && note.tags.length > 0) {
        tagSpan.className = 'nb-tag-chip';
        tagSpan.textContent = note.tags[0];
      }

      const timeSpan = document.createElement('span');
      timeSpan.textContent = formatTime(note.updatedAt || note.createdAt);

      foot.append(tagSpan, timeSpan);
      li.append(head, preview, foot);
      li.addEventListener('click', () => {
        selectNote(note.id, { openEditorPane: true });
      });
      els.noteList.appendChild(li);
    }
  }

  function renderEditor() {
    const note = getSelectedNote();
    if (!note) {
      els.editorCard.classList.add('hidden');
      els.editorEmpty.classList.remove('hidden');
      updateWindowTitle(null);
      return;
    }

    els.editorEmpty.classList.add('hidden');
    els.editorCard.classList.remove('hidden');
    els.noteTitle.value = note.title || '';
    els.noteTags.value = Array.isArray(note.tags) ? note.tags.join(', ') : '';
    els.noteContent.value = note.content || '';
    els.btnPinNote.classList.toggle('is-active', Boolean(note.pinned));
    updateStats(note.content || '');
    updateWindowTitle(note);
  }

  function updateStats(text) {
    const clean = String(text || '');
    const chars = clean.replace(/\s/g, '').length;
    const lines = clean ? clean.split(/\r?\n/).length : 0;
    els.noteStats.textContent = `${chars} 字 · ${lines} 行`;
  }

  function selectNote(noteId, { openEditorPane = false } = {}) {
    state.selectedId = noteId;
    if (openEditorPane) {
      els.workspace.dataset.pane = 'editor';
      els.btnBackList.classList.remove('hidden');
    }
    renderList();
    renderEditor();
  }

  async function persistNotes({ immediate = false } = {}) {
    if (!immediate) {
      setSaveStatus('待保存...');
      if (state.saveTimer) clearTimeout(state.saveTimer);
      state.saveTimer = setTimeout(() => {
        persistNotes({ immediate: true });
      }, 360);
      return;
    }

    if (state.saveTimer) {
      clearTimeout(state.saveTimer);
      state.saveTimer = null;
    }

    try {
      await sdk.storage.set(STORAGE_KEY_NOTES, {
        initialized: true,
        notes: state.notes,
      });
      state.storageAvailable = true;
      state.dirty = false;
      els.storageWarning.classList.add('hidden');
      setSaveStatus('已保存');
    } catch (err) {
      state.storageAvailable = false;
      state.dirty = true;
      setSaveStatus('仅内存暂存');
      if (isPermissionError(err)) {
        els.storageWarningText.textContent =
          err.code === 'USER_REJECTED_SILENT'
            ? '私有存储已被设为静默拒绝，当前内容仅暂存在内存。请到手机设置页开启存储权限。'
            : '私有存储尚未授权，当前内容暂存在内存中，授权后可自动落盘保存。';
        els.storageWarning.classList.remove('hidden');
      } else {
        showToast(`保存失败：${err.message}`, true);
      }
    }
  }

  async function persistPrefs() {
    if (!state.storageAvailable) return;
    try {
      await sdk.storage.set(STORAGE_KEY_PREFS, {
        quickButtonMounted: state.quickButtonMounted,
        selectedId: state.selectedId,
      });
    } catch {
      // 偏好写入失败不影响核心便签功能
    }
  }

  function createNewNote({ title = '', content = '', tags = [], openEditor = true } = {}) {
    const now = Date.now();
    const note = {
      id: createNoteId(),
      title: title || '新便签',
      content,
      tags,
      pinned: false,
      createdAt: now,
      updatedAt: now,
    };
    state.notes.unshift(note);
    selectNote(note.id, { openEditorPane: openEditor });
    persistNotes({ immediate: false });
    if (openEditor) {
      els.noteTitle.focus();
      els.noteTitle.select();
    }
    return note;
  }

  function deleteSelectedNote() {
    const note = getSelectedNote();
    if (!note) return;
    state.notes = state.notes.filter((n) => n.id !== note.id);
    const remaining = getSortedFilteredNotes();
    state.selectedId = remaining[0]?.id || null;
    if (!state.selectedId) {
      els.workspace.dataset.pane = 'list';
      els.btnBackList.classList.add('hidden');
    }
    renderList();
    renderEditor();
    persistNotes({ immediate: true });
    showToast('已删除便签');
  }

  function getFormattedNoteText(note) {
    const title = note.title?.trim() || '未命名便签';
    const body = note.content || '';
    return body ? `${title}\n\n${body}` : title;
  }

  function getMarkdownText(note) {
    const title = note.title?.trim() || '未命名便签';
    const tagsLine =
      Array.isArray(note.tags) && note.tags.length > 0
        ? `标签：${note.tags.join(', ')}\n\n`
        : '';
    return `# ${title}\n\n${tagsLine}${note.content || ''}\n`;
  }

  function handlePermissionDegrade(permName, err, fallbackAdvice) {
    if (err?.code === 'USER_REJECTED_SILENT') {
      showDegradeHint(`“${permName}”处于静默拒绝状态：${fallbackAdvice}`);
      showToast(`未授权${permName}`, true);
      return;
    }
    if (err?.code === 'PERMISSION_DENIED') {
      showDegradeHint(`你本次未允许“${permName}”：${fallbackAdvice}`);
      showToast(`已取消${permName}`);
      return;
    }
    showDegradeHint(`${permName}暂时不可用（${err?.message || '未知原因'}）：${fallbackAdvice}`);
    showToast(`${permName}操作失败`, true);
  }

  async function handleCopyNote() {
    const note = getSelectedNote();
    if (!note) return;
    const text = getFormattedNoteText(note);
    try {
      await sdk.clipboard.writeText(text);
      hideDegradeHint();
      showToast('已复制到剪贴板');
    } catch (err) {
      handlePermissionDegrade(
        '写入剪贴板',
        err,
        '可在设置中开启 clipboard.write，或直接在编辑框内全选按 Ctrl+C 复制。'
      );
    }
  }

  async function handleFillDsh() {
    const note = getSelectedNote();
    if (!note) return;
    const text = getFormattedNoteText(note);
    try {
      await sdk.dsh.fillInput(text);
      hideDegradeHint();
      showToast('已填入 DSH 输入框（未发送，请自行确认发送）');
    } catch (err) {
      handlePermissionDegrade(
        '填入 DSH 输入框',
        err,
        '可在设置页开启 dsh.fillInput，或先点击“一键复制”后手动粘贴到 DSH。'
      );
    }
  }

  async function handleMountQuickButton({ silentIfDenied = false } = {}) {
    try {
      await sdk.dsh.registerQuickButton({
        id: QUICK_BUTTON_ID,
        label: '记一条便签',
        icon: '📝',
      });
      state.quickButtonMounted = true;
      updateQuickButtonUi();
      persistPrefs();
      hideDegradeHint();
      if (!silentIfDenied) {
        showToast('已向 DSH 挂载“记一条便签”快捷按钮');
      }
    } catch (err) {
      state.quickButtonMounted = false;
      updateQuickButtonUi();
      if (!silentIfDenied) {
        handlePermissionDegrade(
          '挂载 DSH 快捷按钮',
          err,
          '便签编辑不受影响；如需快捷按钮请在设置开启 dsh.quickButton。'
        );
      }
    }
  }

  async function handleImportFile() {
    try {
      const picked = await sdk.files.pickSingle({
        accept: '.md,.txt,text/markdown,text/plain',
      });
      if (!picked) {
        return;
      }
      const rawText = await picked.text();
      const baseTitle = String(picked.name || '导入便签').replace(/\.(md|txt)$/i, '');
      createNewNote({
        title: baseTitle,
        content: rawText,
        tags: ['导入'],
        openEditor: true,
      });
      hideDegradeHint();
      showToast(`已导入：${picked.name}`);
    } catch (err) {
      handlePermissionDegrade(
        '手选单文件读取',
        err,
        '可在设置开启 files.pickSingle 后导入本地 .md / .txt 文件。'
      );
    }
  }

  function closeModal() {
    els.modalBackdrop.classList.add('hidden');
    els.modalBox.innerHTML = '';
  }

  function openModal(renderFn) {
    els.modalBox.innerHTML = '';
    renderFn(els.modalBox, closeModal);
    els.modalBackdrop.classList.remove('hidden');
  }

  function handleExportNote() {
    const note = getSelectedNote();
    if (!note) return;

    openModal((box, close) => {
      const base = sanitizeFileBase(note.title);
      box.innerHTML = `
        <h3>导出当前便签</h3>
        <p class="nb-modal-desc">选择导出格式并确认文件名（需要你手动确认保存位置）。</p>
        <input id="export-name" class="nb-modal-input" type="text" value="${base}.md" />
        <div class="nb-modal-presets">
          <button type="button" class="nb-ghost-btn" data-ext="md">Markdown (.md)</button>
          <button type="button" class="nb-ghost-btn" data-ext="txt">纯文本 (.txt)</button>
        </div>
        <div class="nb-modal-actions">
          <button type="button" class="nb-ghost-btn" data-act="cancel">取消</button>
          <button type="button" class="nb-primary-btn" data-act="confirm">导出保存</button>
        </div>
      `;

      const nameInput = box.querySelector('#export-name');
      for (const btn of box.querySelectorAll('[data-ext]')) {
        btn.addEventListener('click', () => {
          const ext = btn.dataset.ext;
          const stem = nameInput.value.replace(/\.(md|txt)$/i, '') || base;
          nameInput.value = `${stem}.${ext}`;
        });
      }

      box.querySelector('[data-act="cancel"]').addEventListener('click', close);
      box.querySelector('[data-act="confirm"]').addEventListener('click', async () => {
        const suggestedName = nameInput.value.trim() || `${base}.md`;
        const isTxt = suggestedName.toLowerCase().endsWith('.txt');
        const content = isTxt ? getFormattedNoteText(note) : getMarkdownText(note);
        close();
        try {
          await sdk.files.saveSingle({
            suggestedName,
            content,
            encoding: 'utf8',
          });
          hideDegradeHint();
          showToast(`已导出：${suggestedName}`);
        } catch (err) {
          handlePermissionDegrade(
            '手选单文件保存',
            err,
            '可在设置开启 files.saveSingle，或使用“一键复制”手动备份。'
          );
        }
      });
    });
  }

  function handleShareToApp() {
    const note = getSelectedNote();
    if (!note) return;

    openModal((box, close) => {
      box.innerHTML = `
        <h3>传给小手机内其他应用</h3>
        <p class="nb-modal-desc">把当前便签内容发送到目标应用（若对方未运行会先暂存，打开后自动投递）。</p>
        <div class="nb-modal-presets">
          <button type="button" class="nb-ghost-btn" data-target="music">🎵 音乐 (music)</button>
          <button type="button" class="nb-ghost-btn" data-target="hongguo">🎬 红果 (hongguo)</button>
        </div>
        <input id="share-target-id" class="nb-modal-input" type="text" value="music" placeholder="输入目标应用 ID" />
        <div class="nb-modal-actions">
          <button type="button" class="nb-ghost-btn" data-act="cancel">取消</button>
          <button type="button" class="nb-primary-btn" data-act="send">立即发送</button>
        </div>
      `;

      const targetInput = box.querySelector('#share-target-id');
      for (const btn of box.querySelectorAll('[data-target]')) {
        btn.addEventListener('click', () => {
          targetInput.value = btn.dataset.target;
        });
      }

      box.querySelector('[data-act="cancel"]').addEventListener('click', close);
      box.querySelector('[data-act="send"]').addEventListener('click', async () => {
        const targetAppId = targetInput.value.trim();
        if (!targetAppId) {
          showToast('请填写目标应用 ID', true);
          return;
        }
        close();
        try {
          const payload = {
            type: 'note',
            title: note.title || '未命名便签',
            content: note.content || '',
            tags: note.tags || [],
            sentAt: Date.now(),
          };
          const res = await sdk.apps.sendData(targetAppId, payload);
          hideDegradeHint();
          if (res?.delivered) {
            showToast(`已实时发送给 ${targetAppId}`);
          } else {
            showToast(`已放入 ${targetAppId} 待收队列，打开后将收到`);
          }
        } catch (err) {
          handlePermissionDegrade(
            '跨应用传数据',
            err,
            '请确认目标应用已安装，并在设置中允许 apps.shareData。'
          );
        }
      });
    });
  }

  function bindUiEvents() {
    els.btnNewNote.addEventListener('click', () => createNewNote());
    els.btnEmptyNew.addEventListener('click', () => createNewNote());

    els.btnBackList.addEventListener('click', () => {
      els.workspace.dataset.pane = 'list';
      els.btnBackList.classList.add('hidden');
    });

    els.btnRetryStorage.addEventListener('click', () => {
      persistNotes({ immediate: true });
    });

    els.searchInput.addEventListener('input', () => {
      state.searchQuery = els.searchInput.value;
      renderList();
    });

    els.noteTitle.addEventListener('input', () => {
      const note = getSelectedNote();
      if (!note) return;
      note.title = els.noteTitle.value;
      note.updatedAt = Date.now();
      renderList();
      updateWindowTitle(note);
      persistNotes({ immediate: false });
    });

    els.noteTags.addEventListener('input', () => {
      const note = getSelectedNote();
      if (!note) return;
      note.tags = parseTagsText(els.noteTags.value);
      note.updatedAt = Date.now();
      renderList();
      persistNotes({ immediate: false });
    });

    els.noteContent.addEventListener('input', () => {
      const note = getSelectedNote();
      if (!note) return;
      note.content = els.noteContent.value;
      note.updatedAt = Date.now();
      updateStats(note.content);
      renderList();
      persistNotes({ immediate: false });
    });

    els.btnPinNote.addEventListener('click', () => {
      const note = getSelectedNote();
      if (!note) return;
      note.pinned = !note.pinned;
      note.updatedAt = Date.now();
      els.btnPinNote.classList.toggle('is-active', Boolean(note.pinned));
      renderList();
      persistNotes({ immediate: true });
    });

    els.btnDeleteNote.addEventListener('click', deleteSelectedNote);
    els.btnCopyNote.addEventListener('click', handleCopyNote);
    els.btnFillDsh.addEventListener('click', handleFillDsh);
    els.btnExportNote.addEventListener('click', handleExportNote);
    els.btnShareApp.addEventListener('click', handleShareToApp);
    els.btnMountQuick.addEventListener('click', () => handleMountQuickButton());
    els.btnImportFile.addEventListener('click', handleImportFile);
    els.btnCloseHint.addEventListener('click', hideDegradeHint);

    els.modalBackdrop.addEventListener('click', (e) => {
      if (e.target === els.modalBackdrop) closeModal();
    });

    for (const btn of document.querySelectorAll('[data-win-mode]')) {
      btn.addEventListener('click', async () => {
        const mode = btn.dataset.winMode;
        try {
          await sdk.ui.requestWindowMode(mode);
        } catch {
          showToast('窗口形态切换未获授权', true);
        }
      });
    }
  }

  function bindSdkEvents() {
    sdk.events.on('themeChanged', (payload) => {
      if (payload?.theme) {
        applyTheme(payload.theme);
      }
    });

    sdk.events.on('permissionChanged', (payload) => {
      if (payload?.permissionId === 'storage.private' && payload.state === 'allow' && state.dirty) {
        persistNotes({ immediate: true });
      }
      if (payload?.permissionId === 'dsh.quickButton' && payload.state !== 'allow') {
        state.quickButtonMounted = false;
        updateQuickButtonUi();
      }
    });

    sdk.events.on('dshQuickActionClicked', (ev) => {
      if (ev?.actionId && ev.actionId !== QUICK_BUTTON_ID) {
        return;
      }
      const presetText = typeof ev?.payload?.text === 'string' ? ev.payload.text : '';
      createNewNote({
        title: `速记 ${formatTime(Date.now())}`,
        content: presetText,
        tags: ['DSH速记'],
        openEditor: true,
      });
      showToast('已响应 DSH“记一条便签”快捷按钮');
    });

    sdk.events.on('appDataReceived', (ev) => {
      const raw = ev?.data;
      if (!raw) return;
      let title = '来自其他应用';
      let content = '';
      if (typeof raw === 'string') {
        content = raw;
      } else if (typeof raw === 'object') {
        title = raw.title ? String(raw.title) : `来自 ${ev.fromAppId || '应用'}`;
        content = raw.content ? String(raw.content) : JSON.stringify(raw, null, 2);
      }
      createNewNote({
        title,
        content,
        tags: [ev?.fromAppId || '跨应用'],
        openEditor: true,
      });
      showToast(`已接收来自 ${ev?.fromAppId || '其他应用'} 的内容`);
    });
  }

  async function init() {
    bindUiEvents();
    bindSdkEvents();

    // 1. 跟随深浅色外观（无权限时降级为默认浅色，不弹窗打扰）
    try {
      const appearance = await sdk.device.getAppearance();
      if (appearance?.theme) {
        applyTheme(appearance.theme);
      }
    } catch {
      applyTheme('light');
    }

    // 2. 读取私有存储中的便签与偏好
    let loadedPrefs = null;
    try {
      const saved = await sdk.storage.get(STORAGE_KEY_NOTES);
      if (saved && Array.isArray(saved.notes)) {
        state.notes = saved.notes;
      } else {
        state.notes = buildStarterNotes();
        await sdk.storage.set(STORAGE_KEY_NOTES, {
          initialized: true,
          notes: state.notes,
        });
      }
      loadedPrefs = await sdk.storage.get(STORAGE_KEY_PREFS);
      state.storageAvailable = true;
      setSaveStatus('已同步');
    } catch (err) {
      state.storageAvailable = false;
      state.notes = buildStarterNotes();
      state.dirty = true;
      setSaveStatus('内存模式');
      if (isPermissionError(err)) {
        els.storageWarning.classList.remove('hidden');
      }
    }

    const sorted = getSortedFilteredNotes();
    const preferredId = loadedPrefs?.selectedId;
    const validPreferred = sorted.find((n) => n.id === preferredId);
    state.selectedId = validPreferred ? validPreferred.id : sorted[0]?.id || null;

    renderList();
    renderEditor();

    // 若上次已挂载过快捷按钮，静默尝试恢复挂载
    if (loadedPrefs?.quickButtonMounted) {
      await handleMountQuickButton({ silentIfDenied: true });
    } else {
      updateQuickButtonUi();
    }
  }

  init();
}

main();
