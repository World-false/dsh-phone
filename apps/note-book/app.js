/**
 * DSH 小手机内置应用：便签（note-book v1.1.0）
 * 纯原生 ES Module，零第三方依赖，源码明文可读。
 */

const STORAGE_KEY_NOTES = 'notes_v1';
const STORAGE_KEY_PREFS = 'prefs_v1';
const QUICK_BUTTON_ID = 'quick-note';
const AUTOSAVE_DELAY_MS = 200;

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
        '4. 在右上角挂载“记一条便签”到 DSH 快捷栏',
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
  return code === 'PERMISSION_DENIED' || code === 'USER_REJECTED_SILENT' || code === 'NOT_DECLARED';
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

function mergeDraftsIntoDiskNotes(diskNotes, localNotes) {
  const merged = Array.isArray(diskNotes) ? diskNotes.map((n) => ({ ...n })) : [];
  const byId = new Map(merged.map((n) => [n.id, n]));
  let changed = false;

  for (const draft of localNotes || []) {
    if (!draft || !draft._tempDraft) continue;
    const cleanDraft = { ...draft };
    delete cleanDraft._tempDraft;
    const existing = byId.get(cleanDraft.id);
    if (!existing) {
      merged.unshift(cleanDraft);
      byId.set(cleanDraft.id, cleanDraft);
      changed = true;
    } else if (
      existing.title !== cleanDraft.title ||
      existing.content !== cleanDraft.content
    ) {
      cleanDraft.id = createNoteId();
      merged.unshift(cleanDraft);
      byId.set(cleanDraft.id, cleanDraft);
      changed = true;
    }
  }
  return { notes: merged, changed };
}

function main() {
  const sdk = window.PhoneSDK;
  if (!sdk) return;

  const state = {
    notes: [],
    selectedId: null,
    searchQuery: '',
    loadState: 'loading', // 'loading' | 'ready' | 'permission_denied' | 'load_error'
    loadedFromStorage: false,
    storageAvailable: false,
    quickButtonMounted: false,
    quickButtonTemporary: false,
    saveTimer: null,
    dirty: false,
    writeSeq: 0,
    editRev: 0,
    savedRev: 0,
    inFlightSave: null,
    lastDeleted: null,
    pendingQuickActions: [],
    pendingSharedData: [],
  };

  const els = {
    workspace: document.getElementById('workspace'),
    saveStatus: document.getElementById('save-status'),
    storageWarning: document.getElementById('storage-warning'),
    storageWarningText: document.getElementById('storage-warning-text'),
    btnRetryStorage: document.getElementById('btn-retry-storage'),
    btnExportUnsaved: document.getElementById('btn-export-unsaved'),
    btnBackList: document.getElementById('btn-back-list'),
    btnNewNote: document.getElementById('btn-new-note'),
    btnEmptyNew: document.getElementById('btn-empty-new'),
    btnMountQuick: document.getElementById('btn-mount-quick'),
    btnImportFile: document.getElementById('btn-import-file'),
    quickDot: document.getElementById('quick-btn-dot'),
    quickLabel: document.getElementById('quick-btn-label'),
    searchInput: document.getElementById('search-input'),
    noteCount: document.getElementById('note-count'),
    noteList: document.getElementById('note-list'),
    editorEmpty: document.getElementById('editor-empty'),
    editorEmptyText: document.getElementById('editor-empty-text'),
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
    btnCopyHint: document.getElementById('btn-copy-hint'),
    btnCloseHint: document.getElementById('btn-close-hint'),
    modalBackdrop: document.getElementById('modal-backdrop'),
    modalBox: document.getElementById('modal-box'),
    toastHost: document.getElementById('toast-host'),
  };

  const recentToastMap = new Map();

  function showToast(message, isError = false, action = null) {
    const text = String(message || '').trim();
    if (!text) return;
    const key = `${isError ? 'err' : 'info'}:${text}`;
    const existing = Array.from(els.toastHost.children).find((el) => el.dataset.toastKey === key);
    const lastAt = recentToastMap.get(key) || 0;
    if (!action && (existing || (isError && Date.now() - lastAt < 1800))) {
      return;
    }
    if (isError) {
      for (const oldErr of els.toastHost.querySelectorAll('.nb-toast.is-error')) oldErr.remove();
    }
    recentToastMap.set(key, Date.now());
    const item = document.createElement('div');
    item.className = `nb-toast${isError ? ' is-error' : ''}`;
    item.dataset.toastKey = key;
    const span = document.createElement('span');
    span.textContent = text;
    item.appendChild(span);
    if (action && typeof action.onClick === 'function') {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'nb-toast-undo';
      btn.textContent = action.label || '撤销';
      btn.addEventListener('click', () => {
        item.remove();
        action.onClick();
      });
      item.appendChild(btn);
    }
    els.toastHost.appendChild(item);
    setTimeout(() => item.remove(), action ? 4600 : 2600);
  }

  let hintCopyText = null;
  function showDegradeHint(text, copyText = null) {
    hintCopyText = copyText;
    els.degradeHintText.textContent = text;
    els.btnCopyHint.classList.toggle('hidden', typeof copyText !== 'string');
    els.degradeHint.classList.remove('hidden');
  }

  function hideDegradeHint() {
    hintCopyText = null;
    els.degradeHint.classList.add('hidden');
  }

  function setSaveStatus(text) {
    els.saveStatus.textContent = text;
  }

  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme === 'dark' ? 'dark' : 'light');
  }

  function updateQuickButtonUi() {
    els.quickDot.classList.toggle('is-online', state.quickButtonMounted);
    els.btnMountQuick.classList.toggle('is-mounted', state.quickButtonMounted);
    els.quickLabel.textContent = state.quickButtonMounted
      ? (state.quickButtonTemporary ? '本次速记' : '已挂载')
      : '速记';
    els.btnMountQuick.title = state.quickButtonMounted
      ? (state.quickButtonTemporary
        ? 'DSH 快捷按钮已挂载（仅本次运行有效），点击重新同步'
        : 'DSH 快捷按钮已挂载，点击重新同步')
      : '挂载“记一条便签”到 DSH 快捷栏';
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
      ].join('\n').toLowerCase();
      return hay.includes(kw);
    });
    return filtered.sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    });
  }

  function updateWindowTitle(note) {
    const title = note && note.title ? `便签 · ${note.title}` : '便签';
    sdk.ui.setTitle(title).catch(() => {});
  }

  function renderList() {
    const list = getSortedFilteredNotes();
    els.noteCount.textContent = `${list.length}`;
    els.noteList.innerHTML = '';

    if (list.length === 0) {
      const empty = document.createElement('li');
      empty.className = 'nb-note-item';
      empty.style.cursor = 'default';
      if (state.loadState === 'permission_denied') {
        empty.textContent = '存储未授权，未读取已有便签；可先“新建”临时记录，授权后会自动合并原记录。';
      } else if (state.loadState === 'load_error') {
        empty.textContent = '读取存储失败，点击上方“授权并同步”重试。';
      } else {
        empty.textContent = state.searchQuery ? '没有匹配的便签' : '暂无便签，点击右上角“新建”';
      }
      els.noteList.appendChild(empty);
      return;
    }

    for (const note of list) {
      const li = document.createElement('li');
      li.className = `nb-note-item${note.id === state.selectedId ? ' is-selected' : ''}`;
      li.dataset.noteId = note.id;

      const head = document.createElement('div');
      head.className = 'nb-note-item-head';
      if (note.pinned) {
        const pin = document.createElement('span');
        pin.className = 'nb-note-pin-badge';
        pin.innerHTML = '<svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M14.5 4.5l5 5-2 2-1.5-.5-3.5 3.5.5 3-1.5 1.5-3.5-3.5-4 4-.5-.5 4-4-3.5-3.5 1.5-1.5 3 .5 3.5-3.5-.5-1.5 2-2z"/></svg>';
        head.appendChild(pin);
      }
      const titleSpan = document.createElement('span');
      titleSpan.className = 'nb-note-item-title';
      titleSpan.textContent = note.title || '未命名便签';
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
      } else if (note._tempDraft) {
        tagSpan.className = 'nb-tag-chip';
        tagSpan.textContent = '临时草稿';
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
      if (state.loadState === 'permission_denied') {
        els.editorEmptyText.textContent = '存储权限尚未允许，恢复权限后会保留你原有的全部便签';
      } else {
        els.editorEmptyText.textContent = '选择一条便签开始阅读或记录';
      }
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

  function selectNote(noteId, { openEditorPane = false, savePref = true } = {}) {
    state.selectedId = noteId;
    if (openEditorPane) {
      els.workspace.dataset.pane = 'editor';
      els.btnBackList.classList.remove('hidden');
    }
    renderList();
    renderEditor();
    if (savePref && state.loadedFromStorage) {
      void persistPrefs();
    }
  }

  function updateStorageBanner(err = null) {
    if (state.loadState === 'ready' && !state.dirty) {
      els.storageWarning.classList.add('hidden');
      return;
    }
    if (state.loadState === 'corrupted') {
      els.storageWarningText.textContent = '检测到已有便签数据格式异常，已暂停自动保存以防覆盖原数据；可先导出当前内容。';
      els.btnRetryStorage.textContent = '重试读取';
      els.storageWarning.classList.remove('hidden');
      return;
    }
    els.btnRetryStorage.textContent = state.loadedFromStorage ? '重试保存' : '授权并同步';
    if (state.loadState === 'permission_denied') {
      els.storageWarningText.textContent = err?.code === 'USER_REJECTED_SILENT'
        ? '私有存储已设为静默拒绝，未加载原有便签。可在设置开启后点右侧按钮安全合并。'
        : '私有存储尚未授权，仅暂存临时编辑；恢复授权后会自动合并原便签，绝不覆盖旧记录。';
      els.storageWarning.classList.remove('hidden');
      return;
    }
    if (state.loadState === 'load_error') {
      els.storageWarningText.textContent = '读取本地便签失败，为防误覆盖已暂停自动写入，请点击右侧重试读取。';
      els.storageWarning.classList.remove('hidden');
      return;
    }
    if (state.dirty) {
      els.storageWarningText.textContent = err?.message
        ? `保存失败（${err.message}），未落盘内容暂存在当前页面中。`
        : '最近保存遇到异常，未落盘内容保留在当前页面中。';
      els.storageWarning.classList.remove('hidden');
    }
  }

  async function persistNotes({ immediate = false, fromFlush = false } = {}) {
    if (!state.loadedFromStorage) {
      // 未成功从磁盘读入原始数据前，绝不直接写入 notes_v1，防止覆盖磁盘已有便签
      if (!fromFlush) {
        state.editRev += 1;
        state.dirty = true;
      }
      setSaveStatus(state.loadState === 'corrupted' ? '数据异常' : state.loadState === 'permission_denied' ? '仅内存暂存' : '等待同步');
      updateStorageBanner();
      return {
        ok: false,
        error: state.loadState === 'corrupted'
          ? '已有便签格式异常，已停止覆盖写入'
          : '私有存储尚未授权或未完成同步',
        canExport: true,
      };
    }

    if (!fromFlush) {
      state.editRev += 1;
      state.dirty = true;
    }

    if (!immediate) {
      setSaveStatus('待保存...');
      if (state.saveTimer) clearTimeout(state.saveTimer);
      state.saveTimer = setTimeout(() => {
        void persistNotes({ immediate: true, fromFlush: true });
      }, AUTOSAVE_DELAY_MS);
      return { ok: true, pending: true };
    }

    if (state.saveTimer) {
      clearTimeout(state.saveTimer);
      state.saveTimer = null;
    }

    if (state.inFlightSave) {
      const res = await state.inFlightSave;
      if (state.dirty || state.savedRev < state.editRev) {
        return persistNotes({ immediate: true, fromFlush: true });
      }
      return res;
    }

    if (!state.dirty && state.savedRev >= state.editRev) {
      return { ok: true };
    }

    state.inFlightSave = (async () => {
      try {
        while (state.savedRev < state.editRev || state.dirty) {
          const targetRev = Math.max(state.editRev, state.savedRev + 1);
          state.editRev = targetRev;
          state.writeSeq += 1;
          const snapshot = state.notes.map((n) => {
            const clean = { ...n };
            delete clean._tempDraft;
            return clean;
          });
          setSaveStatus('保存中...');
          await sdk.storage.set(STORAGE_KEY_NOTES, {
            initialized: true,
            notes: snapshot,
          });
          state.storageAvailable = true;
          state.savedRev = targetRev;
          if (state.savedRev >= state.editRev) {
            state.dirty = false;
            setSaveStatus('已保存');
            els.storageWarning.classList.add('hidden');
            break;
          }
        }
        return { ok: true };
      } catch (err) {
        state.storageAvailable = false;
        state.dirty = true;
        if (isPermissionError(err)) {
          state.loadState = 'permission_denied';
          setSaveStatus('仅内存暂存');
          updateStorageBanner(err);
        } else {
          setSaveStatus('保存失败');
          updateStorageBanner(err);
          showToast(`保存失败：${err.message}`, true);
        }
        return { ok: false, error: err?.message || '写入失败', canExport: true };
      } finally {
        state.inFlightSave = null;
      }
    })();

    return state.inFlightSave;
  }

  async function flushPendingSave() {
    if (state.saveTimer) {
      clearTimeout(state.saveTimer);
      state.saveTimer = null;
      return persistNotes({ immediate: true, fromFlush: true });
    }
    if (state.inFlightSave) {
      const res = await state.inFlightSave;
      if (state.dirty || state.savedRev < state.editRev) {
        return persistNotes({ immediate: true, fromFlush: true });
      }
      return res;
    }
    if (state.dirty || state.savedRev < state.editRev) {
      return persistNotes({ immediate: true, fromFlush: true });
    }
    return { ok: true };
  }

  async function persistPrefs() {
    if (!state.storageAvailable || !state.loadedFromStorage) return;
    try {
      await sdk.storage.set(STORAGE_KEY_PREFS, {
        quickButtonMounted: Boolean(state.quickButtonMounted && !state.quickButtonTemporary),
        selectedId: state.selectedId,
      });
    } catch {
      // 忽略偏好写入异常
    }
  }

  let activeStorageSync = null;

  async function syncStorageFromDisk({ seedIfEmpty = true } = {}) {
    if (activeStorageSync) {
      return activeStorageSync;
    }
    activeStorageSync = (async () => {
    try {
      const saved = await sdk.storage.get(STORAGE_KEY_NOTES);
      const localDrafts = state.notes.filter((n) => n._tempDraft);

      if (saved === undefined || saved === null) {
        // 真正的首次使用：不存在既有 notes_v1 才写入欢迎示例
        state.notes = seedIfEmpty ? buildStarterNotes() : [];
        if (localDrafts.length > 0) {
          const merged = mergeDraftsIntoDiskNotes(state.notes, localDrafts);
          state.notes = merged.notes;
        }
        state.loadedFromStorage = true;
        state.loadState = 'ready';
        state.storageAvailable = true;
        await persistNotes({ immediate: true });
      } else if (saved && typeof saved === 'object' && !Array.isArray(saved) && Array.isArray(saved.notes)) {
        // 合法既有结构（包含合法空列表 notes: []，绝不回填示例便签）
        const merged = mergeDraftsIntoDiskNotes(saved.notes, localDrafts);
        state.notes = merged.notes;
        state.loadedFromStorage = true;
        state.loadState = 'ready';
        state.storageAvailable = true;
        if (merged.changed) {
          await persistNotes({ immediate: true });
        } else {
          state.dirty = false;
          setSaveStatus('已同步');
          els.storageWarning.classList.add('hidden');
        }
      } else {
        // 已有但结构异常/不兼容的数据：严格保护原数据不被示例数据或自动保存覆盖
        state.loadedFromStorage = false;
        state.loadState = 'corrupted';
        state.storageAvailable = false;
        setSaveStatus('数据异常');
        updateStorageBanner();
        renderList();
        renderEditor();
        return false;
      }

      const loadedPrefs = await sdk.storage.get(STORAGE_KEY_PREFS).catch(() => null);
      if (loadedPrefs && typeof loadedPrefs.quickButtonMounted === 'boolean') {
        state.quickButtonMounted = loadedPrefs.quickButtonMounted;
      }

      const sorted = getSortedFilteredNotes();
      const currentValid = state.notes.some((n) => n.id === state.selectedId);
      if (!currentValid) {
        const preferred = loadedPrefs?.selectedId;
        const foundPref = sorted.find((n) => n.id === preferred);
        state.selectedId = foundPref ? foundPref.id : sorted[0]?.id || null;
      }

      renderList();
      renderEditor();
      updateQuickButtonUi();
      return true;
    } catch (err) {
      state.storageAvailable = false;
      if (isPermissionError(err)) {
        state.loadState = 'permission_denied';
        setSaveStatus('未授权');
      } else {
        state.loadState = 'load_error';
        setSaveStatus('读取失败');
      }
      updateStorageBanner(err);
      renderList();
      renderEditor();
      return false;
    }
    })();
    try {
      return await activeStorageSync;
    } finally {
      activeStorageSync = null;
    }
  }

  function createNewNote({ title = '', content = '', tags = [], openEditor = true, immediateSave = false } = {}) {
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
    if (!state.loadedFromStorage) {
      note._tempDraft = true;
    }
    state.notes.unshift(note);
    selectNote(note.id, { openEditorPane: openEditor });
    void persistNotes({ immediate: immediateSave });
    if (openEditor) {
      els.noteTitle.focus();
      els.noteTitle.select();
    }
    return note;
  }

  function deleteSelectedNote() {
    const note = getSelectedNote();
    if (!note) return;
    const snapshot = { ...note };
    state.lastDeleted = snapshot;
    state.notes = state.notes.filter((n) => n.id !== note.id);
    const remaining = getSortedFilteredNotes();
    state.selectedId = remaining[0]?.id || null;
    if (!state.selectedId) {
      els.workspace.dataset.pane = 'list';
      els.btnBackList.classList.add('hidden');
    }
    renderList();
    renderEditor();
    void persistNotes({ immediate: true });
    showToast('已删除便签', false, {
      label: '撤销',
      onClick: () => {
        if (!state.lastDeleted || state.lastDeleted.id !== snapshot.id) return;
        state.notes.unshift(snapshot);
        state.lastDeleted = null;
        selectNote(snapshot.id, { openEditorPane: true });
        void persistNotes({ immediate: true });
        showToast('已恢复便签');
      },
    });
  }

  function getFormattedNoteText(note) {
    const title = (note.title || '').trim();
    const content = (note.content || '').trim();
    return title ? `${title}\n\n${content}` : content;
  }

  function getMarkdownText(note) {
    const title = (note.title || '未命名便签').trim();
    const tags = Array.isArray(note.tags) && note.tags.length > 0 ? `\n标签：${note.tags.join(', ')}\n` : '';
    return `# ${title}\n${tags}\n${note.content || ''}\n`;
  }

  function handlePermissionDegrade(permName, err, fallbackAdvice) {
    const code = err?.code || '';
    if (code === 'USER_REJECTED_SILENT') {
      showDegradeHint(`${permName}已被静默拒绝。${fallbackAdvice}`);
      showToast(`${permName}未授权（静默拒绝）`, true);
    } else if (isPermissionError(err)) {
      showDegradeHint(`${permName}未获授权：${fallbackAdvice}`);
      showToast(`${permName}未授权`, true);
    } else {
      showToast(`${permName}失败：${err?.message || '未知错误'}`, true);
    }
  }

  async function handleCopyNote() {
    const note = getSelectedNote();
    if (!note) return;
    return copyNoteText(getFormattedNoteText(note));
  }

  async function copyNoteText(text) {
    try {
      await sdk.clipboard.writeText(text);
      hideDegradeHint();
      showToast('已复制到系统剪贴板');
    } catch (err) {
      handlePermissionDegrade(
        '写入剪贴板',
        err,
        '可在设置开启 clipboard.write，或选中下方文字按 Ctrl+C 复制。'
      );
    }
  }

  let fillPending = false;
  async function handleFillDsh() {
    const note = getSelectedNote();
    if (!note || fillPending) return;
    const text = getFormattedNoteText(note);
    fillPending = true;
    els.btnFillDsh.setAttribute('aria-busy', 'true');
    try {
      const result = await sdk.dsh.fillInput(text);
      hideDegradeHint();
      if (result?.cancelled || result?.filled === false) {
        showToast('已取消填入，原草稿未改动');
      } else {
        showToast('已填入 DSH 输入框（未发送，请自行确认）');
      }
    } catch (err) {
      if (err?.code === 'DSH_NO_WORKSPACE') {
        showDegradeHint('请先打开一个 DSH 工作区。也可以复制便签，然后手动粘贴。', text);
      } else if (['DSH_UNAVAILABLE', 'DSH_DRAFT_CHANGED', 'DSH_DRAFT_BUSY', 'AUTHORIZATION_TIMEOUT'].includes(err?.code)) {
        showDegradeHint(err.message || '未能安全填入，可以复制后手动粘贴。', text);
      } else {
        handlePermissionDegrade(
          '填入 DSH 输入框',
          err,
          '可在设置页开启 dsh.fillInput，或先点击“复制”后手动粘贴。'
        );
      }
    } finally {
      fillPending = false;
      els.btnFillDsh.removeAttribute('aria-busy');
    }
  }

  async function handleMountQuickButton({ silentIfDenied = false } = {}) {
    try {
      const res = await sdk.dsh.registerQuickButton({
        id: QUICK_BUTTON_ID,
        label: '记一条便签',
        icon: '📝',
      });
      const isTemporary = Boolean(res?.temporary);
      state.quickButtonMounted = true;
      state.quickButtonTemporary = isTemporary;
      updateQuickButtonUi();
      if (!isTemporary) {
        void persistPrefs();
      }
      hideDegradeHint();
      if (!silentIfDenied) {
        showToast(
          isTemporary
            ? '已挂载“记一条便签”快捷按钮（本次运行期间有效）'
            : '已向 DSH 挂载“记一条便签”快捷按钮'
        );
      }
    } catch (err) {
      state.quickButtonMounted = false;
      state.quickButtonTemporary = false;
      updateQuickButtonUi();
      void persistPrefs();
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
      if (!picked) return;
      const rawText = await picked.text();
      const baseTitle = String(picked.name || '导入便签').replace(/\.(md|txt)$/i, '');
      createNewNote({
        title: baseTitle,
        content: rawText,
        tags: ['导入'],
        openEditor: true,
        immediateSave: true,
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
        <p class="nb-modal-desc">选择导出格式并确认文件名（需手动确认保存位置）。</p>
        <input id="export-name" class="nb-modal-input" type="text" />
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
      nameInput.value = `${base}.md`;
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
          await sdk.files.saveSingle({ suggestedName, content, encoding: 'utf8' });
          hideDegradeHint();
          showToast(`已导出：${suggestedName}`);
        } catch (err) {
          handlePermissionDegrade(
            '手选单文件保存',
            err,
            '可在设置开启 files.saveSingle，或使用“复制”手动备份。'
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
        <h3>传给小手机其他应用</h3>
        <p class="nb-modal-desc">将便签发送给目标应用（若对方未运行会暂存，打开后自动投递）。</p>
        <div class="nb-modal-presets">
          <button type="button" class="nb-ghost-btn" data-target="music">音乐 (music)</button>
          <button type="button" class="nb-ghost-btn" data-target="hongguo">红果 (hongguo)</button>
        </div>
        <input id="share-target-id" class="nb-modal-input" type="text" value="music" placeholder="输入目标应用 ID" />
        <div class="nb-modal-actions">
          <button type="button" class="nb-ghost-btn" data-act="cancel">取消</button>
          <button type="button" class="nb-primary-btn" data-act="send">发送</button>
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
          };
          await sdk.apps.sendData(targetAppId, payload);
          hideDegradeHint();
          showToast(`已发送给 ${targetAppId}`);
        } catch (err) {
          handlePermissionDegrade(
            '跨应用传递数据',
            err,
            '可在设置开启 apps.shareData 后直接发送到其他应用。'
          );
        }
      });
    });
  }

  function applyQuickAction(ev) {
    if (ev?.actionId && ev.actionId !== QUICK_BUTTON_ID) return;
    const presetText = typeof ev?.payload?.text === 'string' ? ev.payload.text : '';
    createNewNote({
      title: `速记 ${formatTime(Date.now())}`,
      content: presetText,
      tags: ['DSH速记'],
      openEditor: true,
      immediateSave: true,
    });
    showToast('已创建 DSH 速记便签');
  }

  function applySharedData(ev) {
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
      immediateSave: true,
    });
    showToast(`已接收来自 ${ev?.fromAppId || '其他应用'} 的内容`);
  }

  function markDraftModified(note) {
    note.updatedAt = Date.now();
    if (!state.loadedFromStorage) {
      note._tempDraft = true;
    }
  }

  function bindUiEvents() {
    els.btnNewNote.addEventListener('click', () => createNewNote());
    els.btnEmptyNew.addEventListener('click', () => createNewNote());

    els.btnBackList.addEventListener('click', () => {
      void flushPendingSave();
      els.workspace.dataset.pane = 'list';
      els.btnBackList.classList.add('hidden');
    });

    els.btnRetryStorage.addEventListener('click', async () => {
      if (!state.loadedFromStorage) {
        const ok = await syncStorageFromDisk({ seedIfEmpty: true });
        if (ok) showToast('已读取并同步存储数据');
      } else {
        const res = await persistNotes({ immediate: true });
        if (res?.ok) showToast('已重新保存便签');
      }
    });

    els.btnExportUnsaved?.addEventListener('click', () => {
      const target = getSelectedNote() || state.notes[0];
      if (!target) {
        showToast('当前没有可导出的便签内容', true);
        return;
      }
      if (!state.selectedId) state.selectedId = target.id;
      handleExportNote();
    });

    els.searchInput.addEventListener('input', () => {
      state.searchQuery = els.searchInput.value;
      renderList();
    });

    els.noteTitle.addEventListener('input', () => {
      const note = getSelectedNote();
      if (!note) return;
      note.title = els.noteTitle.value;
      markDraftModified(note);
      renderList();
      updateWindowTitle(note);
      void persistNotes({ immediate: false });
    });

    els.noteTags.addEventListener('input', () => {
      const note = getSelectedNote();
      if (!note) return;
      note.tags = parseTagsText(els.noteTags.value);
      markDraftModified(note);
      renderList();
      void persistNotes({ immediate: false });
    });

    els.noteContent.addEventListener('input', () => {
      const note = getSelectedNote();
      if (!note) return;
      note.content = els.noteContent.value;
      markDraftModified(note);
      updateStats(note.content);
      renderList();
      void persistNotes({ immediate: false });
    });

    els.btnPinNote.addEventListener('click', () => {
      const note = getSelectedNote();
      if (!note) return;
      note.pinned = !note.pinned;
      markDraftModified(note);
      els.btnPinNote.classList.toggle('is-active', Boolean(note.pinned));
      renderList();
      void persistNotes({ immediate: true });
    });

    els.btnDeleteNote.addEventListener('click', deleteSelectedNote);
    els.btnCopyNote.addEventListener('click', handleCopyNote);
    els.btnCopyHint.addEventListener('click', () => {
      if (typeof hintCopyText === 'string') void copyNoteText(hintCopyText);
    });
    els.btnFillDsh.addEventListener('click', handleFillDsh);
    els.btnExportNote.addEventListener('click', handleExportNote);
    els.btnShareApp.addEventListener('click', handleShareToApp);
    els.btnMountQuick.addEventListener('click', () => handleMountQuickButton());
    els.btnImportFile.addEventListener('click', handleImportFile);
    els.btnCloseHint.addEventListener('click', hideDegradeHint);

    els.modalBackdrop.addEventListener('click', (e) => {
      if (e.target === els.modalBackdrop) closeModal();
    });

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) void flushPendingSave();
    });
    window.addEventListener('pagehide', () => {
      void flushPendingSave();
    });
  }

  function bindSdkEvents() {
    sdk.events.on('themeChanged', (payload) => {
      if (payload?.theme) applyTheme(payload.theme);
    });

    sdk.events.on('permissionChanged', (payload) => {
      if (payload?.permissionId === 'storage.private') {
        if (payload.state === 'allow') {
          if (!state.loadedFromStorage) {
            void syncStorageFromDisk({ seedIfEmpty: true });
          } else if (state.dirty) {
            void persistNotes({ immediate: true });
          }
        } else {
          state.storageAvailable = false;
          state.loadState = 'permission_denied';
          updateStorageBanner();
          setSaveStatus('未授权');
        }
      }
      if (payload?.permissionId === 'dsh.quickButton' && payload.state !== 'allow') {
        state.quickButtonMounted = false;
        state.quickButtonTemporary = false;
        updateQuickButtonUi();
        void persistPrefs();
      }
    });

    sdk.events.on('dshQuickActionClicked', (ev) => {
      if (state.loadState === 'loading') {
        state.pendingQuickActions.push(ev);
        return;
      }
      applyQuickAction(ev);
    });

    sdk.events.on('appDataReceived', (ev) => {
      if (state.loadState === 'loading') {
        state.pendingSharedData.push(ev);
        return;
      }
      applySharedData(ev);
    });

    if (typeof sdk.lifecycle?.onBeforeClose === 'function') {
      sdk.lifecycle.onBeforeClose(() => flushPendingSave());
    }
  }

  async function init() {
    bindUiEvents();
    bindSdkEvents();

    try {
      const appearance = await sdk.device.getAppearance();
      if (appearance?.theme) applyTheme(appearance.theme);
    } catch {
      applyTheme('light');
    }

    await syncStorageFromDisk({ seedIfEmpty: true });

    while (state.pendingQuickActions.length > 0) {
      applyQuickAction(state.pendingQuickActions.shift());
    }
    while (state.pendingSharedData.length > 0) {
      applySharedData(state.pendingSharedData.shift());
    }

    if (state.quickButtonMounted) {
      await handleMountQuickButton({ silentIfDenied: true });
    } else {
      updateQuickButtonUi();
    }

    sdk.lifecycle?.notifyReady?.();
  }

  init();
}

main();
