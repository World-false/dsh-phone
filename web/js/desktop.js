/**
 * 桌面管理：应用网格、搜索、分类、排序、文件夹管理与安装/卸载入口。
 */

const CATEGORY_LABELS = {
  all: '全部',
  productivity: '效率',
  media: '媒体',
  utility: '工具',
  ai: 'AI 助手',
  other: '其他',
};

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export function createDesktop({
  containerEl,
  api,
  getApps,
  getLayout,
  getRunningTasks,
  onLayoutChanged,
  onOpenApp,
  onInstallRequested,
  onUninstallApp,
  showToast,
} = {}) {
  let searchQuery = '';
  let activeCategory = 'all';
  let sortMode = 'default';
  let openFolderId = null;

  function renderIconContent(app) {
    const icon = app?.manifest?.icon;
    if (icon && (icon.endsWith('.svg') || icon.endsWith('.png') || icon.endsWith('.jpg') || icon.endsWith('.webp'))) {
      const cleanIcon = String(icon).replace(/^\/+/, '');
      const base = api?.baseUrl || '';
      const img = document.createElement('img');
      img.src = `${base}/app-runtime/${encodeURIComponent(app.id)}/${cleanIcon}`;
      img.alt = app.manifest?.name || app.id;
      img.onerror = () => {
        const parent = img.parentElement;
        img.remove();
        if (parent) {
          parent.append(document.createTextNode((app.manifest?.name || app.id).slice(0, 1).toUpperCase()));
        }
      };
      return img;
    }
    const span = document.createElement('span');
    span.textContent = (app?.manifest?.name || app?.id || '?').slice(0, 1).toUpperCase();
    return span;
  }

  async function saveLayout(nextLayout) {
    try {
      const res = await api.saveDesktopLayout(nextLayout);
      onLayoutChanged?.(res.layout || nextLayout);
    } catch (err) {
      showToast?.(err.message || '保存桌面布局失败', true);
    }
  }

  function showModal(renderBody) {
    const backdrop = document.createElement('div');
    backdrop.className = 'shell-modal-backdrop';
    const modal = document.createElement('div');
    modal.className = 'shell-modal';
    backdrop.appendChild(modal);
    document.body.appendChild(backdrop);

    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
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
    };
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) close();
    });
    renderBody(modal, close);
  }

  async function inspectAndPromptFile(file) {
    if (!file) return false;
    const fileName = String(file.name || '');
    if (!/\.(dshphone|zip)$/i.test(fileName)) {
      showToast?.('仅支持安装 .dshphone 或 .zip 格式的应用包', true);
      return false;
    }
    try {
      showToast?.(`正在检查 ${fileName}...`);
      const buf = await file.arrayBuffer();
      const sourcePayload = { zipBase64: arrayBufferToBase64(buf) };
      const inspectResult = await api.inspectAppPackage(sourcePayload);
      onInstallRequested?.(inspectResult, sourcePayload);
      return true;
    } catch (err) {
      showToast?.(err.message || '应用体检失败', true);
      return false;
    }
  }

  function openInstallPickerModal() {
    showModal((modal, close) => {
      modal.innerHTML = `
        <h3 class="shell-modal-title">安装或升级应用</h3>
        <div class="shell-field">
          <label>方式一：选择本地应用包（.zip / .dshphone）</label>
          <input type="file" accept=".zip,.dshphone" class="shell-input" data-field="zip" style="padding-top:6px;" />
        </div>
        <div class="shell-field">
          <label>方式二：输入本机应用文件夹路径（如 apps/note-book）</label>
          <input type="text" class="shell-input" data-field="path" placeholder="例如：apps/note-book 或绝对路径" />
        </div>
        <div style="display:flex;flex-wrap:wrap;gap:6px;">
          <button type="button" class="btn-secondary btn-sm" data-preset="apps/note-book">便签</button>
          <button type="button" class="btn-secondary btn-sm" data-preset="apps/music">音乐</button>
          <button type="button" class="btn-secondary btn-sm" data-preset="apps/hongguo">红果</button>
        </div>
        <div class="shell-modal-actions">
          <button type="button" class="btn-secondary" data-act="cancel">取消</button>
          <button type="button" class="btn-primary" data-act="next">检查并查看权限</button>
        </div>
      `;

      const zipInput = modal.querySelector('[data-field="zip"]');
      const pathInput = modal.querySelector('[data-field="path"]');
      for (const btn of modal.querySelectorAll('[data-preset]')) {
        btn.addEventListener('click', () => {
          pathInput.value = btn.dataset.preset;
        });
      }

      modal.querySelector('[data-act="cancel"]').addEventListener('click', close);
      modal.querySelector('[data-act="next"]').addEventListener('click', async () => {
        const nextBtn = modal.querySelector('[data-act="next"]');
        nextBtn.disabled = true;
        nextBtn.textContent = '正在体检...';
        try {
          let sourcePayload = null;
          const file = zipInput.files?.[0];
          if (file) {
            if (!/\.(dshphone|zip)$/i.test(String(file.name || ''))) {
              showToast?.('仅支持安装 .dshphone 或 .zip 格式的应用包', true);
              nextBtn.disabled = false;
              nextBtn.textContent = '检查并查看权限';
              return;
            }
            const buf = await file.arrayBuffer();
            sourcePayload = { zipBase64: arrayBufferToBase64(buf) };
          } else if (pathInput.value.trim()) {
            sourcePayload = { sourcePath: pathInput.value.trim() };
          } else {
            showToast?.('请先选择一个应用包文件，或填写应用目录路径', true);
            nextBtn.disabled = false;
            nextBtn.textContent = '检查并查看权限';
            return;
          }

          const inspectResult = await api.inspectAppPackage(sourcePayload);
          close();
          onInstallRequested?.(inspectResult, sourcePayload);
        } catch (err) {
          showToast?.(err.message || '应用体检失败', true);
          nextBtn.disabled = false;
          nextBtn.textContent = '检查并查看权限';
        }
      });
    });
  }

  function openCreateFolderModal() {
    const apps = getApps?.() || [];
    showModal((modal, close) => {
      modal.innerHTML = `
        <h3 class="shell-modal-title">新建桌面文件夹</h3>
        <div class="shell-field">
          <label>文件夹名称</label>
          <input type="text" class="shell-input" data-field="name" value="常用工具" />
        </div>
        <div class="shell-field">
          <label>勾选要放进去的应用</label>
          <div data-field="apps" style="display:flex;flex-direction:column;gap:6px;max-height:180px;overflow-y:auto;"></div>
        </div>
        <div class="shell-modal-actions">
          <button type="button" class="btn-secondary" data-act="cancel">取消</button>
          <button type="button" class="btn-primary" data-act="create">创建</button>
        </div>
      `;

      const listEl = modal.querySelector('[data-field="apps"]');
      if (apps.length === 0) {
        listEl.innerHTML = '<span style="color:var(--text-muted)">暂无已安装应用</span>';
      } else {
        for (const app of apps) {
          const label = document.createElement('label');
          label.style.cssText = 'display:flex;align-items:center;gap:8px;font-size:13px;';
          label.innerHTML = `<input type="checkbox" value="${app.id}" /> <span>${app.manifest?.name || app.id}</span>`;
          listEl.appendChild(label);
        }
      }

      modal.querySelector('[data-act="cancel"]').addEventListener('click', close);
      modal.querySelector('[data-act="create"]').addEventListener('click', async () => {
        const name = modal.querySelector('[data-field="name"]').value.trim() || '未命名文件夹';
        const checkedIds = Array.from(listEl.querySelectorAll('input:checked')).map((el) => el.value);
        const layout = structuredClone(getLayout?.() || { order: [], folders: [], categories: {}, recentApps: [] });
        for (const f of layout.folders) {
          f.appIds = f.appIds.filter((id) => !checkedIds.includes(id));
        }
        layout.folders.push({
          id: `folder_${Date.now().toString(36)}`,
          name,
          appIds: checkedIds,
        });
        await saveLayout(layout);
        close();
        render();
      });
    });
  }

  function openAppActionModal(app) {
    const layout = structuredClone(getLayout?.() || { order: [], folders: [], categories: {}, recentApps: [] });
    showModal((modal, close) => {
      modal.innerHTML = `
        <h3 class="shell-modal-title">${app.manifest?.name || app.id}</h3>
        <div style="font-size:12px;color:var(--text-secondary);">版本 ${app.manifest?.version || '1.0.0'} · ${app.manifest?.description || '暂无简介'}</div>
        <div class="shell-field">
          <label>移入文件夹</label>
          <select class="shell-input" data-field="folder">
            <option value="">（移出文件夹，放回桌面）</option>
          </select>
        </div>
        <div class="shell-modal-actions" style="justify-content:space-between;">
          <button type="button" class="btn-danger" data-act="uninstall">彻底卸载</button>
          <div style="display:flex;gap:8px;">
            <button type="button" class="btn-secondary" data-act="cancel">关闭</button>
            <button type="button" class="btn-primary" data-act="open">打开应用</button>
          </div>
        </div>
      `;

      const select = modal.querySelector('[data-field="folder"]');
      const currentFolder = layout.folders.find((f) => f.appIds.includes(app.id));
      for (const f of layout.folders) {
        const opt = document.createElement('option');
        opt.value = f.id;
        opt.textContent = f.name;
        if (currentFolder?.id === f.id) opt.selected = true;
        select.appendChild(opt);
      }

      select.addEventListener('change', async () => {
        const targetId = select.value;
        for (const f of layout.folders) {
          f.appIds = f.appIds.filter((id) => id !== app.id);
        }
        if (targetId) {
          const target = layout.folders.find((f) => f.id === targetId);
          if (target) target.appIds.push(app.id);
        }
        await saveLayout(layout);
        render();
      });

      modal.querySelector('[data-act="cancel"]').addEventListener('click', close);
      modal.querySelector('[data-act="open"]').addEventListener('click', () => {
        close();
        onOpenApp?.(app.id);
      });
      modal.querySelector('[data-act="uninstall"]').addEventListener('click', () => {
        close();
        onUninstallApp?.(app);
      });
    });
  }

  function openFolderModal(folder) {
    openFolderId = folder.id;
    const apps = getApps?.() || [];
    const appMap = new Map(apps.map((a) => [a.id, a]));

    showModal((modal, close) => {
      modal.innerHTML = `
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
          <input type="text" class="shell-input" data-field="name" value="${folder.name}" style="font-weight:600;" />
          <button type="button" class="btn-danger btn-sm" data-act="dissolve">解散文件夹</button>
        </div>
        <div class="desktop-grid" data-field="grid" style="padding:8px 0;"></div>
        <div class="shell-modal-actions">
          <button type="button" class="btn-secondary" data-act="close">关闭</button>
        </div>
      `;

      const nameInput = modal.querySelector('[data-field="name"]');
      nameInput.addEventListener('change', async () => {
        const layout = structuredClone(getLayout?.() || { order: [], folders: [], categories: {}, recentApps: [] });
        const target = layout.folders.find((f) => f.id === folder.id);
        if (target) {
          target.name = nameInput.value.trim() || '未命名文件夹';
          await saveLayout(layout);
          render();
        }
      });

      const grid = modal.querySelector('[data-field="grid"]');
      const folderApps = folder.appIds.map((id) => appMap.get(id)).filter(Boolean);
      if (folderApps.length === 0) {
        grid.innerHTML = '<div class="desktop-empty">文件夹内暂无应用</div>';
      } else {
        for (const app of folderApps) {
          const item = createAppTile(app);
          item.addEventListener('click', () => {
            close();
            onOpenApp?.(app.id);
          });
          grid.appendChild(item);
        }
      }

      modal.querySelector('[data-act="dissolve"]').addEventListener('click', async () => {
        const layout = structuredClone(getLayout?.() || { order: [], folders: [], categories: {}, recentApps: [] });
        layout.folders = layout.folders.filter((f) => f.id !== folder.id);
        await saveLayout(layout);
        openFolderId = null;
        close();
        render();
      });

      modal.querySelector('[data-act="close"]').addEventListener('click', () => {
        openFolderId = null;
        close();
      });
    });
  }

  function createAppTile(app) {
    const runningMap = new Map((getRunningTasks?.() || []).map((t) => [t.appId, t]));
    const running = runningMap.get(app.id);

    const tile = document.createElement('div');
    tile.className = 'desktop-item';
    tile.title = app.manifest?.description || app.manifest?.name || app.id;

    const iconBox = document.createElement('div');
    iconBox.className = 'app-icon-box';
    iconBox.appendChild(renderIconContent(app));

    if (running) {
      const dot = document.createElement('span');
      dot.className = `app-status-dot${running.unresponsive ? ' is-unresponsive' : ''}`;
      dot.title = running.unresponsive ? '页面无响应' : '运行中';
      iconBox.appendChild(dot);

      if (running.audioPlaying) {
        const audioBadge = document.createElement('span');
        audioBadge.className = 'app-audio-badge';
        audioBadge.textContent = '♪';
        iconBox.appendChild(audioBadge);
      }
    }

    const menuBtn = document.createElement('button');
    menuBtn.type = 'button';
    menuBtn.className = 'desktop-item-menu-btn';
    menuBtn.textContent = '⋯';
    menuBtn.title = '管理应用';
    menuBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      openAppActionModal(app);
    });

    const label = document.createElement('div');
    label.className = 'desktop-item-label';
    label.textContent = app.manifest?.name || app.id;

    tile.append(iconBox, menuBtn, label);
    return tile;
  }

  function createFolderTile(folder, appMap) {
    const tile = document.createElement('div');
    tile.className = 'desktop-item';

    const iconBox = document.createElement('div');
    iconBox.className = 'app-icon-box folder-icon-box';
    const previewApps = folder.appIds.map((id) => appMap.get(id)).filter(Boolean).slice(0, 4);
    for (let i = 0; i < 4; i += 1) {
      const cell = document.createElement('div');
      cell.className = 'folder-mini-cell';
      if (previewApps[i]) {
        cell.textContent = (previewApps[i].manifest?.name || previewApps[i].id).slice(0, 1);
      }
      iconBox.appendChild(cell);
    }

    const label = document.createElement('div');
    label.className = 'desktop-item-label';
    label.textContent = folder.name;

    tile.append(iconBox, label);
    tile.addEventListener('click', () => openFolderModal(folder));
    return tile;
  }

  function render() {
    if (!containerEl) return;
    const apps = getApps?.() || [];
    const layout = getLayout?.() || { order: [], folders: [], categories: {}, recentApps: [] };
    const appMap = new Map(apps.map((a) => [a.id, a]));

    const categories = new Set(['all']);
    for (const app of apps) {
      categories.add(app.manifest?.category || 'other');
    }

    containerEl.innerHTML = '';

    // 顶部工具条
    const toolbar = document.createElement('div');
    toolbar.className = 'desktop-toolbar';

    const searchRow = document.createElement('div');
    searchRow.className = 'desktop-search-row';

    const searchInput = document.createElement('input');
    searchInput.type = 'search';
    searchInput.className = 'desktop-search-input';
    searchInput.placeholder = '搜索应用名称或简介...';
    searchInput.value = searchQuery;
    searchInput.addEventListener('input', (e) => {
      searchQuery = e.target.value;
      renderGridOnly();
    });

    const folderBtn = document.createElement('button');
    folderBtn.type = 'button';
    folderBtn.className = 'btn-secondary btn-sm';
    folderBtn.textContent = '新建文件夹';
    folderBtn.addEventListener('click', openCreateFolderModal);

    const installBtn = document.createElement('button');
    installBtn.type = 'button';
    installBtn.className = 'btn-primary btn-sm';
    installBtn.textContent = '+ 安装应用';
    installBtn.addEventListener('click', openInstallPickerModal);

    searchRow.append(searchInput, folderBtn, installBtn);

    const filterRow = document.createElement('div');
    filterRow.className = 'desktop-filter-row';

    const chips = document.createElement('div');
    chips.className = 'category-chips';
    for (const cat of categories) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = `category-chip${activeCategory === cat ? ' is-active' : ''}`;
      chip.textContent = CATEGORY_LABELS[cat] || cat;
      chip.addEventListener('click', () => {
        activeCategory = cat;
        render();
      });
      chips.appendChild(chip);
    }

    const sortSelect = document.createElement('select');
    sortSelect.className = 'desktop-sort-select';
    sortSelect.innerHTML = `
      <option value="default">默认排序</option>
      <option value="recent">最近使用</option>
      <option value="name">按名称</option>
    `;
    sortSelect.value = sortMode;
    sortSelect.addEventListener('change', (e) => {
      sortMode = e.target.value;
      renderGridOnly();
    });

    filterRow.append(chips, sortSelect);
    toolbar.append(searchRow, filterRow);

    const grid = document.createElement('div');
    grid.className = 'desktop-grid';
    containerEl.append(toolbar, grid);

    function renderGridOnly() {
      grid.innerHTML = '';
      const q = searchQuery.trim().toLowerCase();
      const isFiltering = Boolean(q) || activeCategory !== 'all';

      const folderAppSet = new Set();
      if (!isFiltering && Array.isArray(layout.folders)) {
        for (const folder of layout.folders) {
          for (const id of folder.appIds || []) {
            if (appMap.has(id)) folderAppSet.add(id);
          }
          grid.appendChild(createFolderTile(folder, appMap));
        }
      }

      let visibleApps = apps.filter((app) => {
        if (!isFiltering && folderAppSet.has(app.id)) return false;
        const cat = app.manifest?.category || 'other';
        if (activeCategory !== 'all' && cat !== activeCategory) return false;
        if (q) {
          const hay = `${app.id} ${app.manifest?.name || ''} ${app.manifest?.description || ''} ${cat}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });

      if (sortMode === 'name') {
        visibleApps.sort((a, b) => (a.manifest?.name || a.id).localeCompare(b.manifest?.name || b.id, 'zh-CN'));
      } else if (sortMode === 'recent') {
        const recentIdx = new Map((layout.recentApps || []).map((id, idx) => [id, idx]));
        visibleApps.sort((a, b) => {
          const ia = recentIdx.has(a.id) ? recentIdx.get(a.id) : Number.MAX_SAFE_INTEGER;
          const ib = recentIdx.has(b.id) ? recentIdx.get(b.id) : Number.MAX_SAFE_INTEGER;
          return ia - ib;
        });
      }

      if (visibleApps.length === 0 && (isFiltering || (layout.folders || []).length === 0)) {
        const empty = document.createElement('div');
        empty.className = 'desktop-empty';
        empty.textContent = apps.length === 0 ? '还没有安装任何应用，可点“+ 安装应用”或直接把 .dshphone / .zip 包拖到手机上安装' : '没有匹配的应用';
        grid.appendChild(empty);
        return;
      }

      for (const app of visibleApps) {
        const tile = createAppTile(app);
        tile.addEventListener('click', () => onOpenApp?.(app.id));
        grid.appendChild(tile);
      }
    }

    renderGridOnly();
  }

  return {
    render,
    openInstallPickerModal,
    installFromFile: inspectAndPromptFile,
    getOpenFolderId: () => openFolderId,
  };
}
