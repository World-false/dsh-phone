/**
 * DSH 小手机 — 手机设置页（默认权限规则、防骚扰弹窗、多任务上限、音量、窗口形态、每应用权限热开关与彻底卸载）
 * 原生 ES Module，零第三方依赖。
 */

import { renderThreeTierPermissionTree } from './permission-ui.js';
import { iconSvg } from './icons.js';

const TABLET_BACKDROP_STORAGE_KEY = 'dsh-phone:tabletBackdrop';

function createEl(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined && text !== null) el.textContent = String(text);
  return el;
}

function readLocalTabletBackdrop(fallback = true) {
  try {
    const raw = window.localStorage?.getItem(TABLET_BACKDROP_STORAGE_KEY);
    if (raw === 'true') return true;
    if (raw === 'false') return false;
  } catch {
    // 忽略沙盒或禁用 localStorage 的错误
  }
  return fallback;
}

function writeLocalTabletBackdrop(val) {
  try {
    window.localStorage?.setItem(TABLET_BACKDROP_STORAGE_KEY, String(Boolean(val)));
  } catch {
    // 忽略存储错误
  }
}

function formatBytes(bytes) {
  const num = Number(bytes) || 0;
  if (num < 1024) return `${num} B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
  return `${(num / (1024 * 1024)).toFixed(2)} MB`;
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function triggerBlobDownload(blob, fileName) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function makeSwitch(checked, onChange) {
  const label = createEl('label', 'settings-switch');
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.checked = Boolean(checked);
  input.addEventListener('change', () => onChange(input.checked, input));
  const track = createEl('span', 'settings-switch-track');
  label.appendChild(input);
  label.appendChild(track);
  return { label, input };
}

function createApiBridge(api) {
  const base = String(api?.baseUrl || '').replace(/\/+$/, '');

  async function requestJson(url, options = {}) {
    if (typeof api?.request === 'function') {
      return api.request(url, options);
    }
    const resp = await fetch(`${base}${url}`, {
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
      ...options,
      body: options.body !== undefined && typeof options.body !== 'string'
        ? JSON.stringify(options.body)
        : options.body,
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || data?.ok === false) {
      const err = new Error(data?.error?.message || `请求失败 (${resp.status})`);
      err.code = data?.error?.code || 'INTERNAL_ERROR';
      throw err;
    }
    return data;
  }

  return {
    async getCatalog() {
      if (typeof api?.getPermissionsCatalog === 'function') {
        const res = await api.getPermissionsCatalog();
        return res?.catalog || res;
      }
      if (typeof api?.getPermissionCatalog === 'function') return api.getPermissionCatalog();
      if (typeof api?.getCatalog === 'function') return api.getCatalog();
      const res = await requestJson('/api/catalog/permissions');
      return res.catalog || res;
    },
    async getConfig() {
      if (typeof api?.getConfig === 'function') {
        const res = await api.getConfig();
        return res?.config || res;
      }
      const res = await requestJson('/api/config');
      return res.config;
    },
    async updateConfig(patch) {
      if (typeof api?.updateConfig === 'function') {
        const res = await api.updateConfig(patch);
        return res?.config || res;
      }
      if (typeof api?.patchConfig === 'function') {
        const res = await api.patchConfig(patch);
        return res?.config || res;
      }
      const res = await requestJson('/api/config', { method: 'PATCH', body: patch });
      return res.config;
    },
    async listApps() {
      if (typeof api?.listApps === 'function') {
        const res = await api.listApps();
        return res?.apps || res;
      }
      if (typeof api?.getApps === 'function') {
        const res = await api.getApps();
        return res?.apps || res;
      }
      const res = await requestJson('/api/apps');
      return res.apps || [];
    },
    async updateAppPermissions(appId, patch) {
      if (typeof api?.updateAppPermissions === 'function') {
        const res = await api.updateAppPermissions(appId, patch);
        return res?.permissions || res;
      }
      const res = await requestJson(`/api/apps/${encodeURIComponent(appId)}/permissions`, {
        method: 'PATCH',
        body: patch,
      });
      return res.permissions;
    },
    async setAppVolume(appId, payload) {
      if (typeof api?.setAppVolume === 'function') {
        return api.setAppVolume(appId, payload);
      }
      return requestJson(`/api/apps/${encodeURIComponent(appId)}/volume`, {
        method: 'PATCH',
        body: payload,
      });
    },
    async clearAppCache(appId) {
      if (typeof api?.clearAppCache === 'function') {
        return api.clearAppCache(appId);
      }
      return requestJson(`/api/apps/${encodeURIComponent(appId)}/cache`, {
        method: 'DELETE',
      });
    },
    async uninstallApp(appId) {
      if (typeof api?.uninstallApp === 'function') {
        return api.uninstallApp(appId);
      }
      return requestJson(`/api/apps/${encodeURIComponent(appId)}`, {
        method: 'DELETE',
      });
    },
    async listCacheStats() {
      if (typeof api?.getAllCacheStats === 'function') {
        return api.getAllCacheStats();
      }
      if (typeof api?.listCacheStats === 'function') {
        return api.listCacheStats();
      }
      return requestJson('/api/cache');
    },
    async getMonitorResources() {
      if (typeof api?.getMonitorResources === 'function') {
        return api.getMonitorResources();
      }
      return requestJson('/api/monitor/resources');
    },
    async forceKillApp(appId) {
      if (typeof api?.killApp === 'function') {
        return api.killApp(appId);
      }
      if (typeof api?.forceKillApp === 'function') {
        return api.forceKillApp(appId);
      }
      return requestJson(`/api/apps/${encodeURIComponent(appId)}/kill`, {
        method: 'POST',
        body: {},
      });
    },
    async listBundledApps() {
      if (typeof api?.listBundledApps === 'function') {
        return api.listBundledApps();
      }
      return requestJson('/api/apps/bundled');
    },
    async upgradeBundledApp(appId) {
      if (typeof api?.upgradeBundledApp === 'function') {
        return api.upgradeBundledApp(appId);
      }
      return requestJson(`/api/apps/bundled/${encodeURIComponent(appId)}/upgrade`, {
        method: 'POST',
        body: {},
      });
    },
    async exportBackupDownload(payload = {}) {
      if (typeof api?.exportBackupDownload === 'function') {
        const res = await api.exportBackupDownload(payload);
        if (res instanceof Blob) {
          return { blob: res, fileName: 'dsh-phone-backup.dshphone-backup.zip' };
        }
        return res;
      }
      if (typeof api?.exportBackup === 'function' && typeof api?.request === 'function') {
        return api.exportBackup(payload);
      }
      const resp = await fetch(`${base}/api/backup/export?download=1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const contentType = String(resp.headers.get('content-type') || '').toLowerCase();
      if (!resp.ok) {
        const errJson = contentType.includes('application/json') ? await resp.json().catch(() => ({})) : {};
        throw new Error(errJson?.error?.message || `导出失败 (${resp.status})`);
      }
      if (contentType.includes('application/zip') || contentType.includes('application/octet-stream')) {
        const blob = await resp.blob();
        const disp = resp.headers.get('content-disposition') || '';
        const match = disp.match(/filename="([^"]+)"/i);
        return { blob, fileName: match?.[1] || 'dsh-phone-backup.dshphone-backup.zip' };
      }
      return resp.json();
    },
    async importBackup(payload) {
      if (typeof api?.importBackup === 'function') {
        return api.importBackup(payload);
      }
      return requestJson('/api/backup/import', {
        method: 'POST',
        body: payload,
      });
    },
    async scanMigrate(payload) {
      if (typeof api?.scanMigrate === 'function') {
        return api.scanMigrate(payload);
      }
      return requestJson('/api/migrate/scan', {
        method: 'POST',
        body: payload,
      });
    },
    async runMigrate(payload) {
      if (typeof api?.runMigrate === 'function') {
        return api.runMigrate(payload);
      }
      return requestJson('/api/migrate/run', {
        method: 'POST',
        body: payload,
      });
    },
  };
}

/**
 * 创建手机设置页视图
 */
export function createSettingsView({
  container,
  api,
  catalog,
  onConfigChanged,
  onAppPermissionsChanged,
  onUninstallApp,
  onOpenApp,
  onBeforeBackup,
  withMigrationAppsClosed,
  confirmAction,
} = {}) {
  if (!container) {
    throw new Error('createSettingsView 需要传入 container DOM 元素');
  }

  const client = createApiBridge(api);
  let currentCatalog = catalog || null;
  let currentState = {
    config: {
      theme: 'light',
      defaultWindowMode: 'mini',
      tabletBackdrop: readLocalTabletBackdrop(true),
      maxBackgroundApps: 3,
      masterVolume: 0.8,
      masterMuted: false,
      promptAfterDenyDefault: true,
      cacheLimitMbPerApp: 512,
      perAppCacheLimitsMb: {},
      resourceLimits: { maxRssMb: 512, maxCpuPercent: 90, heartbeatTimeoutMs: 15000 },
      defaultPermissionRules: { low: 'allow', medium: 'ask', high: 'deny', categories: {} },
    },
    apps: [],
    desktopLayout: null,
    runningAppIds: [],
  };

  const expandedAppIds = new Set();
  const defaultRulesOpenState = {
    openTiers: new Set(),
    openCategories: new Set(),
  };
  const appOpenStates = new Map();
  const activeTreeCtrls = new Set();
  let defaultRulesTreeCtrl = null;
  let toastSlotEl = null;
  let toastMessage = null;
  let toastTimer = null;
  let toastLeaveTimer = null;
  let migrateState = {
    oldDirPath: '',
    scanResult: null,
    selectedIds: new Set(),
    targetOverride: '',
    busy: false,
    outcome: null,
  };
  let cachedCacheStats = null;
  let cachedMonitorSnap = null;
  let cachedBundledApps = null;
  let destroyed = false;

  function getAppOpenState(appId) {
    let entry = appOpenStates.get(appId);
    if (!entry) {
      entry = { openTiers: new Set(), openCategories: new Set() };
      appOpenStates.set(appId, entry);
    }
    return entry;
  }

  function syncToastDom() {
    if (!toastSlotEl) return;
    if (toastLeaveTimer) {
      clearTimeout(toastLeaveTimer);
      toastLeaveTimer = null;
    }
    if (!toastMessage) {
      toastSlotEl.innerHTML = '';
      return;
    }
    let toast = toastSlotEl.querySelector('.settings-toast');
    if (!toast) {
      toast = createEl('div', 'settings-toast');
      toastSlotEl.appendChild(toast);
    }
    toast.className = `settings-toast${toastMessage.isError ? ' settings-toast--error' : ''}`;
    toast.textContent = toastMessage.text;
  }

  function dismissToastWithTransition() {
    if (!toastSlotEl) {
      toastMessage = null;
      return;
    }
    const toast = toastSlotEl.querySelector('.settings-toast');
    if (!toast) {
      toastMessage = null;
      return;
    }
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      if (toastLeaveTimer) {
        clearTimeout(toastLeaveTimer);
        toastLeaveTimer = null;
      }
      toast.removeEventListener('transitionend', onTransitionEnd);
      if (toastSlotEl && toast.isConnected) {
        toast.remove();
      }
      if (!toastSlotEl?.querySelector('.settings-toast')) {
        toastMessage = null;
      }
    };
    const onTransitionEnd = (e) => {
      if (e.target === toast) finish();
    };
    toast.addEventListener('transitionend', onTransitionEnd);
    toastLeaveTimer = setTimeout(finish, 220);
    toast.classList.add('is-leaving');
  }

  function showToast(text, isError = false) {
    toastMessage = { text, isError };
    if (toastTimer) clearTimeout(toastTimer);
    if (toastLeaveTimer) {
      clearTimeout(toastLeaveTimer);
      toastLeaveTimer = null;
    }
    toastTimer = setTimeout(() => {
      if (!destroyed) dismissToastWithTransition();
    }, 2600);
    if (!destroyed) syncToastDom();
  }

  function mergeConfig(incomingConfig) {
    const raw = incomingConfig || {};
    const tabletBackdrop =
      typeof raw.tabletBackdrop === 'boolean'
        ? raw.tabletBackdrop
        : readLocalTabletBackdrop(currentState.config.tabletBackdrop ?? true);
    return {
      ...currentState.config,
      ...raw,
      tabletBackdrop,
      defaultPermissionRules: {
        low: 'allow',
        medium: 'ask',
        high: 'deny',
        categories: {},
        ...(currentState.config.defaultPermissionRules || {}),
        ...(raw.defaultPermissionRules || {}),
      },
    };
  }

  async function saveConfigPatch(patch) {
    if (patch.tabletBackdrop !== undefined) {
      writeLocalTabletBackdrop(patch.tabletBackdrop);
    }
    try {
      const updated = await client.updateConfig(patch);
      currentState.config = mergeConfig({ ...updated, ...patch });
      onConfigChanged?.(currentState.config);
      showToast('设置已保存并生效');
    } catch (err) {
      showToast(err.message || '保存设置失败', true);
    }
  }

  function destroyTrees() {
    if (defaultRulesTreeCtrl) {
      defaultRulesTreeCtrl.destroy();
      defaultRulesTreeCtrl = null;
    }
    for (const ctrl of activeTreeCtrls) {
      ctrl.destroy();
    }
    activeTreeCtrls.clear();
  }

  function renderDefaultRulesSection(root) {
    const sec = createEl('section', 'settings-section');
    sec.appendChild(createEl('h3', 'settings-section-title', '手机默认权限规则与防打扰'));

    const body = createEl('div', 'settings-section-body');

    // 全局 promptAfterDenyDefault 开关
    const nagRow = createEl('div', 'settings-row settings-row--switch');
    const nagInfo = createEl('div', 'settings-row-info');
    nagInfo.appendChild(createEl('div', 'settings-row-label', '拒绝后下次用到时继续弹窗询问'));
    nagInfo.appendChild(
      createEl(
        'div',
        'settings-row-desc',
        '关闭后，新安装应用一旦遇到被拒绝的权限将直接静默拒绝，不再重复弹窗打扰。'
      )
    );
    nagRow.appendChild(nagInfo);
    const nagControl = createEl('div', 'settings-control');
    const { label: nagSwitch } = makeSwitch(currentState.config.promptAfterDenyDefault !== false, (checked) => {
      saveConfigPatch({ promptAfterDenyDefault: checked });
    });
    nagControl.appendChild(nagSwitch);
    nagRow.appendChild(nagControl);
    body.appendChild(nagRow);

    // 三层默认权限规则树
    const treeDesc = createEl(
      'div',
      'settings-row-desc',
      '配置新安装应用的中风险默认策略（低风险默认允许，高风险强制默认关闭）：'
    );
    body.appendChild(treeDesc);

    const treeContainer = createEl('div');
    body.appendChild(treeContainer);

    if (currentCatalog) {
      defaultRulesTreeCtrl = renderThreeTierPermissionTree({
        container: treeContainer,
        catalog: currentCatalog,
        states: currentState.config.defaultPermissionRules,
        mode: 'defaultRules',
        openTiers: defaultRulesOpenState.openTiers,
        openCategories: defaultRulesOpenState.openCategories,
        onChange(evt) {
          if (evt?.rules) {
            saveConfigPatch({ defaultPermissionRules: evt.rules });
          }
        },
      });
    } else {
      treeContainer.appendChild(createEl('div', 'perm-tree-empty', '正在加载权限字典…'));
    }

    sec.appendChild(body);
    root.appendChild(sec);
  }

  function renderSystemControlsSection(root) {
    const sec = createEl('section', 'settings-section');
    sec.appendChild(createEl('h3', 'settings-section-title', '窗口、多任务与总音量'));

    const body = createEl('div', 'settings-section-body');

    // 默认窗口形态
    const winRow = createEl('div', 'settings-row');
    const winInfo = createEl('div', 'settings-row-info');
    winInfo.appendChild(createEl('div', 'settings-row-label', '默认窗口形态'));
    winInfo.appendChild(createEl('div', 'settings-row-desc', '打开未记住尺寸的应用时使用的默认画面大小'));
    winRow.appendChild(winInfo);
    const winCtrl = createEl('div', 'settings-control');
    const winSelect = createEl('select', 'perm-select');
    for (const [val, text] of [
      ['mini', '小窗 (280×420)'],
      ['large', '中窗 (430×780)'],
      ['tablet', '大窗 (900×660)'],
    ]) {
      const opt = createEl('option', '', text);
      opt.value = val;
      if (currentState.config.defaultWindowMode === val) opt.selected = true;
      winSelect.appendChild(opt);
    }
    winSelect.addEventListener('change', () => saveConfigPatch({ defaultWindowMode: winSelect.value }));
    winCtrl.appendChild(winSelect);
    winRow.appendChild(winCtrl);
    body.appendChild(winRow);

    // 界面主题
    const themeRow = createEl('div', 'settings-row');
    const themeInfo = createEl('div', 'settings-row-info');
    themeInfo.appendChild(createEl('div', 'settings-row-label', '界面主题'));
    themeInfo.appendChild(createEl('div', 'settings-row-desc', '切换小手机浅色或深色外观，应用也会同步感知'));
    themeRow.appendChild(themeInfo);
    const themeCtrl = createEl('div', 'settings-control');
    const themeSelect = createEl('select', 'perm-select');
    for (const [val, text] of [
      ['light', '浅色模式'],
      ['dark', '深色模式'],
    ]) {
      const opt = createEl('option', '', text);
      opt.value = val;
      if (currentState.config.theme === val) opt.selected = true;
      themeSelect.appendChild(opt);
    }
    themeSelect.addEventListener('change', () => saveConfigPatch({ theme: themeSelect.value }));
    themeCtrl.appendChild(themeSelect);
    themeRow.appendChild(themeCtrl);
    body.appendChild(themeRow);

    // 多任务后台上限
    const bgRow = createEl('div', 'settings-row');
    const bgInfo = createEl('div', 'settings-row-info');
    bgInfo.appendChild(createEl('div', 'settings-row-label', '多任务后台保活上限'));
    bgInfo.appendChild(
      createEl('div', 'settings-row-desc', '最多允许几个应用同时留在后台；超出时优先保留正在放声音的应用')
    );
    bgRow.appendChild(bgInfo);
    const bgCtrl = createEl('div', 'settings-control');
    const bgInput = document.createElement('input');
    bgInput.type = 'number';
    bgInput.className = 'settings-number';
    bgInput.min = '1';
    bgInput.max = '12';
    bgInput.value = String(currentState.config.maxBackgroundApps ?? 3);
    bgInput.addEventListener('change', () => {
      const num = Math.min(12, Math.max(1, Math.round(Number(bgInput.value) || 3)));
      bgInput.value = String(num);
      saveConfigPatch({ maxBackgroundApps: num });
    });
    bgCtrl.appendChild(bgInput);
    bgCtrl.appendChild(createEl('span', 'settings-row-desc', '个'));
    bgRow.appendChild(bgCtrl);
    body.appendChild(bgRow);

    // 手机总音量与静音
    const volRow = createEl('div', 'settings-row');
    const volInfo = createEl('div', 'settings-row-info');
    volInfo.appendChild(createEl('div', 'settings-row-label', '手机总音量'));
    volInfo.appendChild(createEl('div', 'settings-row-desc', '控制小手机内全部应用的整体声音上限'));
    volRow.appendChild(volInfo);
    const volCtrl = createEl('div', 'settings-control');
    const volSlider = document.createElement('input');
    volSlider.type = 'range';
    volSlider.className = 'settings-range';
    volSlider.min = '0';
    volSlider.max = '100';
    volSlider.value = String(Math.round((currentState.config.masterVolume ?? 0.8) * 100));
    const volPct = createEl('span', 'perm-count-pill', `${volSlider.value}%`);
    volSlider.addEventListener('input', () => {
      volPct.textContent = `${volSlider.value}%`;
    });
    volSlider.addEventListener('change', () => {
      saveConfigPatch({ masterVolume: Number(volSlider.value) / 100 });
    });

    const muteBtn = createEl(
      'button',
      `perm-mini-btn ${currentState.config.masterMuted ? 'is-active' : ''}`,
      currentState.config.masterMuted ? '已静音' : '静音'
    );
    muteBtn.type = 'button';
    muteBtn.addEventListener('click', () => {
      const nextMuted = !currentState.config.masterMuted;
      muteBtn.classList.toggle('is-active', nextMuted);
      muteBtn.textContent = nextMuted ? '已静音' : '静音';
      saveConfigPatch({ masterMuted: nextMuted });
    });

    volCtrl.appendChild(volSlider);
    volCtrl.appendChild(volPct);
    volCtrl.appendChild(muteBtn);
    volRow.appendChild(volCtrl);
    body.appendChild(volRow);

    sec.appendChild(body);
    root.appendChild(sec);
  }

  function renderAppsSection(root) {
    const sec = createEl('section', 'settings-section');
    sec.appendChild(createEl('h3', 'settings-section-title', '已安装应用权限、音量与卸载'));

    const body = createEl('div', 'settings-section-body');
    const apps = Array.isArray(currentState.apps) ? currentState.apps : [];
    const runningSet = new Set(currentState.runningAppIds || []);

    if (apps.length === 0) {
      body.appendChild(createEl('div', 'perm-tree-empty', '还没有安装任何应用'));
      sec.appendChild(body);
      root.appendChild(sec);
      return;
    }

    const listEl = createEl('div', 'settings-app-list');

    for (const app of apps) {
      const appId = app.id;
      const manifest = app.manifest || {};
      const appName = manifest.name || appId;
      const permsObj = app.permissions || { permissions: {}, promptAfterDeny: true, summary: {} };
      const permStates = permsObj.permissions || {};
      const declaredList = [
        ...(manifest.permissions?.required || []),
        ...(manifest.permissions?.optional || []),
      ];
      const allowedCount = declaredList.filter((d) => permStates[d.id] === 'allow').length;

      const card = createEl('div', 'settings-app-card');
      if (expandedAppIds.has(appId)) card.classList.add('is-open');

      const header = createEl('div', 'settings-app-header');
      const titleWrap = createEl('div', 'settings-app-title');
      const nameText = `${appName}${manifest.version ? ` v${manifest.version}` : ''}${runningSet.has(appId) ? ' · 运行中' : ''}`;
      titleWrap.appendChild(createEl('div', 'settings-app-name', nameText));
      const subEl = createEl(
        'div',
        'settings-app-sub',
        `已允许 ${allowedCount}/${declaredList.length} 项声明权限 · 缓存 ${formatBytes(app.cache?.bytes || 0)}`
      );
      titleWrap.appendChild(subEl);
      header.appendChild(titleWrap);

      const actions = createEl('div', 'settings-app-actions');
      if (typeof onOpenApp === 'function') {
        const openBtn = createEl('button', 'perm-mini-btn', '打开');
        openBtn.type = 'button';
        openBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          onOpenApp(appId);
        });
        actions.appendChild(openBtn);
      }

      const expandBtn = createEl(
        'button',
        'perm-mini-btn',
        expandedAppIds.has(appId) ? '收起' : '管理'
      );
      expandBtn.type = 'button';
      actions.appendChild(expandBtn);
      header.appendChild(actions);

      header.addEventListener('click', () => {
        if (expandedAppIds.has(appId)) {
          expandedAppIds.delete(appId);
        } else {
          expandedAppIds.add(appId);
        }
        renderView();
      });

      card.appendChild(header);

      if (expandedAppIds.has(appId)) {
        const appBody = createEl('div', 'settings-app-body');

        // 单应用独立音量
        const appVolState = app.volume || { volume: 1, muted: false };
        const appVolRow = createEl('div', 'settings-row');
        const appVolInfo = createEl('div', 'settings-row-info');
        appVolInfo.appendChild(createEl('div', 'settings-row-label', '单应用独立音量'));
        appVolInfo.appendChild(createEl('div', 'settings-row-desc', '实际音量 = 手机总音量 × 本应用音量'));
        appVolRow.appendChild(appVolInfo);

        const appVolCtrl = createEl('div', 'settings-control');
        const slider = document.createElement('input');
        slider.type = 'range';
        slider.className = 'settings-range';
        slider.min = '0';
        slider.max = '100';
        slider.value = String(Math.round((appVolState.volume ?? 1) * 100));
        const pctEl = createEl('span', 'perm-count-pill', `${slider.value}%`);
        slider.addEventListener('input', () => {
          pctEl.textContent = `${slider.value}%`;
        });
        slider.addEventListener('change', async () => {
          const nextVol = Number(slider.value) / 100;
          try {
            const res = await client.setAppVolume(appId, { volume: nextVol });
            app.volume = { volume: res.appVolume ?? nextVol, muted: res.appMuted ?? appVolState.muted };
            showToast(`已调整“${appName}”音量`);
          } catch (err) {
            showToast(err.message || '调整音量失败', true);
          }
        });

        const appMuteBtn = createEl(
          'button',
          `perm-mini-btn ${appVolState.muted ? 'is-active' : ''}`,
          appVolState.muted ? '已静音' : '静音'
        );
        appMuteBtn.type = 'button';
        appMuteBtn.addEventListener('click', async () => {
          const nextMuted = !appVolState.muted;
          try {
            const res = await client.setAppVolume(appId, { muted: nextMuted });
            app.volume = { volume: res.appVolume ?? appVolState.volume, muted: res.appMuted ?? nextMuted };
            renderView();
          } catch (err) {
            showToast(err.message || '切换静音失败', true);
          }
        });

        appVolCtrl.appendChild(slider);
        appVolCtrl.appendChild(pctEl);
        appVolCtrl.appendChild(appMuteBtn);
        appVolRow.appendChild(appVolCtrl);
        appBody.appendChild(appVolRow);

        // 单应用 promptAfterDeny 开关
        const appNagRow = createEl('div', 'settings-row settings-row--switch');
        const appNagInfo = createEl('div', 'settings-row-info');
        appNagInfo.appendChild(createEl('div', 'settings-row-label', '拒绝后下次继续弹窗'));
        appNagInfo.appendChild(
          createEl('div', 'settings-row-desc', '关闭后，本应用再调用被你拒绝的能力时直接静默拦截，不再弹窗')
        );
        appNagRow.appendChild(appNagInfo);
        const appNagCtrl = createEl('div', 'settings-control');
        const { label: appNagSwitch } = makeSwitch(permsObj.promptAfterDeny !== false, async (checked) => {
          try {
            const updated = await client.updateAppPermissions(appId, { promptAfterDeny: checked });
            app.permissions = updated;
            onAppPermissionsChanged?.(appId, updated, {});
            showToast(`已更新“${appName}”弹窗设置`);
          } catch (err) {
            showToast(err.message || '更新设置失败', true);
            renderView();
          }
        });
        appNagCtrl.appendChild(appNagSwitch);
        appNagRow.appendChild(appNagCtrl);
        appBody.appendChild(appNagRow);

        // 严格仅列出 manifest 声明权限的三层热开关
        const permLabel = createEl(
          'div',
          'settings-row-label',
          '独立权限热开关（仅显示该应用清单里声明过的权限，改完立即生效）'
        );
        appBody.appendChild(permLabel);

        const appTreeContainer = createEl('div');
        appBody.appendChild(appTreeContainer);

        if (currentCatalog) {
          const openState = getAppOpenState(appId);
          const ctrl = renderThreeTierPermissionTree({
            container: appTreeContainer,
            catalog: currentCatalog,
            declaredPermissions: manifest.permissions || { required: [], optional: [] },
            states: permStates,
            mode: 'appSettings',
            openTiers: openState.openTiers,
            openCategories: openState.openCategories,
            async onChange(evt) {
              const patchPerms =
                evt.type === 'permission'
                  ? { [evt.permissionId]: evt.state }
                  : evt.changes || evt.states;
              try {
                const updated = await client.updateAppPermissions(appId, { permissions: patchPerms });
                app.permissions = updated;
                const nextStates = updated?.permissions || {};
                const nextAllowed = declaredList.filter((d) => nextStates[d.id] === 'allow').length;
                subEl.textContent = `已允许 ${nextAllowed}/${declaredList.length} 项声明权限 · 缓存 ${formatBytes(app.cache?.bytes || 0)}`;
                onAppPermissionsChanged?.(appId, updated, patchPerms);
                showToast(`“${appName}”权限已热生效`);
              } catch (err) {
                showToast(err.message || '权限更新失败', true);
                renderView();
              }
            },
          });
          activeTreeCtrls.add(ctrl);
        }

        // 缓存清理与彻底卸载区
        const dangerZone = createEl('div', 'settings-app-danger-zone');
        const clearCacheBtn = createEl(
          'button',
          'perm-btn',
          `清理缓存 (${formatBytes(app.cache?.bytes || 0)})`
        );
        clearCacheBtn.type = 'button';
        clearCacheBtn.addEventListener('click', async () => {
          try {
            await client.clearAppCache(appId);
            app.cache = { appId, bytes: 0, fileCount: 0 };
            clearCacheBtn.textContent = `清理缓存 (${formatBytes(0)})`;
            const curAllowed = declaredList.filter((d) => (app.permissions?.permissions || {})[d.id] === 'allow').length;
            subEl.textContent = `已允许 ${curAllowed}/${declaredList.length} 项声明权限 · 缓存 ${formatBytes(0)}`;
            showToast(`已清理“${appName}”临时缓存`);
          } catch (err) {
            showToast(err.message || '清理缓存失败', true);
          }
        });

        const uninstallBtn = createEl('button', 'perm-btn perm-btn--danger', '彻底卸载');
        uninstallBtn.type = 'button';
        uninstallBtn.addEventListener('click', async () => {
          try {
            if (typeof onUninstallApp === 'function') {
              await onUninstallApp(appId);
              return;
            }
            const confirmed =
              typeof window.confirm === 'function'
                ? window.confirm(
                    `确认彻底卸载“${appName}”吗？\n\n这会强行停止应用后台，并永久删除它的安装文件、私有数据、缓存、权限记录和窗口大小记忆。`
                  )
                : true;
            if (!confirmed) return;
            await client.uninstallApp(appId);
            expandedAppIds.delete(appId);
            appOpenStates.delete(appId);
            currentState.apps = currentState.apps.filter((a) => a.id !== appId);
            renderView();
            showToast(`已彻底卸载“${appName}”`);
          } catch (err) {
            showToast(err.message || '卸载失败', true);
          }
        });

        dangerZone.appendChild(clearCacheBtn);
        dangerZone.appendChild(uninstallBtn);
        appBody.appendChild(dangerZone);

        card.appendChild(appBody);
      }

      listEl.appendChild(card);
    }

    body.appendChild(listEl);
    sec.appendChild(body);
    root.appendChild(sec);
  }

  function renderCacheSection(root) {
    const sec = createEl('section', 'settings-section');
    sec.appendChild(createEl('h3', 'settings-section-title', '缓存占用统计与上限管理'));

    const body = createEl('div', 'settings-section-body');

    const globalRow = createEl('div', 'settings-row');
    const globalInfo = createEl('div', 'settings-row-info');
    globalInfo.appendChild(createEl('div', 'settings-row-label', '全局单应用默认缓存上限'));
    globalInfo.appendChild(
      createEl('div', 'settings-row-desc', '单个应用的缓存超过此上限时，自动按最近最少使用顺序淘汰旧缓存')
    );
    globalRow.appendChild(globalInfo);

    const globalCtrl = createEl('div', 'settings-control');
    const limitInput = document.createElement('input');
    limitInput.type = 'number';
    limitInput.className = 'settings-number';
    limitInput.min = '1';
    limitInput.max = '4096';
    limitInput.value = String(currentState.config.cacheLimitMbPerApp ?? 512);
    limitInput.addEventListener('change', () => {
      const mb = Math.min(4096, Math.max(1, Math.round(Number(limitInput.value) || 512)));
      limitInput.value = String(mb);
      saveConfigPatch({ cacheLimitMbPerApp: mb });
    });
    globalCtrl.appendChild(limitInput);
    globalCtrl.appendChild(createEl('span', 'settings-row-desc', 'MB'));
    globalRow.appendChild(globalCtrl);
    body.appendChild(globalRow);

    const cacheListEl = createEl('div', 'settings-card-list');
    body.appendChild(cacheListEl);

    function drawCacheCards(serverStats = []) {
      cacheListEl.innerHTML = '';
      const apps = Array.isArray(currentState.apps) ? currentState.apps : [];
      const statsMap = new Map((serverStats || []).map((s) => [s.appId, s]));
      const perAppLimits = currentState.config.perAppCacheLimitsMb || {};
      const defaultMb = Number(currentState.config.cacheLimitMbPerApp) || 512;

      if (apps.length === 0) {
        cacheListEl.appendChild(createEl('div', 'perm-tree-empty', '暂无已安装应用缓存记录'));
        return;
      }

      for (const app of apps) {
        const appId = app.id;
        const stat = statsMap.get(appId) || app.cache || { bytes: 0, fileCount: 0 };
        const limitMb = Number(perAppLimits[appId]) > 0 ? Number(perAppLimits[appId]) : defaultMb;
        const limitBytes = limitMb * 1024 * 1024;
        const pct = limitBytes > 0 ? Math.min(100, Math.round(((stat.bytes || 0) / limitBytes) * 100)) : 0;

        const card = createEl('div', 'settings-subcard');
        if (stat.exceeded || pct >= 100) card.classList.add('settings-subcard--alert');

        const top = createEl('div', 'settings-subcard-top');
        top.appendChild(
          createEl('span', 'settings-subcard-title', `${app.manifest?.name || appId}`)
        );
        top.appendChild(
          createEl(
            'span',
            'perm-count-pill',
            `${formatBytes(stat.bytes || 0)} / ${limitMb} MB (${pct}%)`
          )
        );
        card.appendChild(top);

        const track = createEl('div', 'settings-progress-track');
        const fill = createEl('div', 'settings-progress-fill');
        if (pct >= 90 || stat.exceeded) fill.classList.add('settings-progress-fill--danger');
        else if (pct >= 70) fill.classList.add('settings-progress-fill--warn');
        fill.style.width = `${pct}%`;
        track.appendChild(fill);
        card.appendChild(track);

        const ctrlRow = createEl('div', 'settings-inline-form');
        ctrlRow.appendChild(createEl('span', 'settings-row-desc', '单应用上限(MB)：'));
        const appLimitInput = document.createElement('input');
        appLimitInput.type = 'number';
        appLimitInput.className = 'settings-number';
        appLimitInput.min = '1';
        appLimitInput.max = '4096';
        appLimitInput.placeholder = String(defaultMb);
        appLimitInput.value = perAppLimits[appId] ? String(perAppLimits[appId]) : '';
        appLimitInput.addEventListener('change', async () => {
          const raw = appLimitInput.value.trim();
          const nextMap = { ...(currentState.config.perAppCacheLimitsMb || {}) };
          if (!raw) {
            delete nextMap[appId];
          } else {
            const mb = Math.min(4096, Math.max(1, Math.round(Number(raw) || defaultMb)));
            appLimitInput.value = String(mb);
            nextMap[appId] = mb;
          }
          await saveConfigPatch({ perAppCacheLimitsMb: nextMap });
          drawCacheCards(serverStats);
        });

        const clearBtn = createEl('button', 'perm-mini-btn', '一键清理');
        clearBtn.type = 'button';
        clearBtn.addEventListener('click', async () => {
          try {
            await client.clearAppCache(appId);
            app.cache = { appId, bytes: 0, fileCount: 0 };
            statsMap.set(appId, { ...stat, bytes: 0, fileCount: 0, exceeded: false });
            drawCacheCards(Array.from(statsMap.values()));
            showToast(`已清理“${app.manifest?.name || appId}”缓存`);
          } catch (err) {
            showToast(err.message || '清理缓存失败', true);
          }
        });

        ctrlRow.appendChild(appLimitInput);
        ctrlRow.appendChild(clearBtn);
        card.appendChild(ctrlRow);
        cacheListEl.appendChild(card);
      }
    }

    drawCacheCards(cachedCacheStats || []);
    if (!cachedCacheStats) {
      client
        .listCacheStats()
        .then((res) => {
          if (!destroyed && Array.isArray(res?.apps)) {
            cachedCacheStats = res.apps;
            drawCacheCards(res.apps);
          }
        })
        .catch(() => {});
    }

    sec.appendChild(body);
    root.appendChild(sec);
  }

  function renderBundledUpdatesSection(root) {
    const sec = createEl('section', 'settings-section');
    sec.appendChild(createEl('h3', 'settings-section-title', '内置应用保数据更新'));

    const body = createEl('div', 'settings-section-body');
    const topRow = createEl('div', 'settings-subcard-top');
    topRow.appendChild(
      createEl('span', 'settings-row-desc', '不会自动覆盖你修改过的源码；如需升级内置新版，请在这里手动保留数据更新。')
    );
    const checkBtn = createEl('button', 'perm-mini-btn', '检查更新');
    checkBtn.type = 'button';
    topRow.appendChild(checkBtn);
    body.appendChild(topRow);

    const listEl = createEl('div', 'settings-card-list');
    body.appendChild(listEl);

    function drawBundledList(items = []) {
      listEl.innerHTML = '';
      if (!Array.isArray(items) || items.length === 0) {
        listEl.appendChild(createEl('div', 'perm-tree-empty', '未检测到内置应用包'));
        return;
      }
      for (const item of items) {
        const card = createEl('div', 'settings-subcard');
        const rowTop = createEl('div', 'settings-subcard-top');
        rowTop.appendChild(createEl('span', 'settings-subcard-title', item.name || item.id));
        const badgeText = !item.installed
          ? `未安装 · 内置 v${item.bundledVersion}`
          : item.hasUpdate
            ? `v${item.installedVersion} → v${item.bundledVersion}`
            : `已是最新 v${item.installedVersion}`;
        rowTop.appendChild(
          createEl('span', item.hasUpdate ? 'perm-alert-badge' : 'perm-ok-badge', badgeText)
        );
        card.appendChild(rowTop);

        if (!item.installed || item.hasUpdate) {
          const actRow = createEl('div', 'settings-inline-form');
          const upgBtn = createEl(
            'button',
            'perm-btn perm-btn--primary',
            item.installed ? '保数据升级到此版本' : '安装内置应用'
          );
          upgBtn.type = 'button';
          upgBtn.addEventListener('click', async () => {
            upgBtn.disabled = true;
            try {
              await client.upgradeBundledApp(item.id);
              const [freshApps, bundledRes] = await Promise.all([
                client.listApps().catch(() => null),
                client.listBundledApps().catch(() => null),
              ]);
              if (Array.isArray(freshApps)) currentState.apps = freshApps;
              const bundledItems = bundledRes?.items || bundledRes?.apps;
              if (Array.isArray(bundledItems)) cachedBundledApps = bundledItems;
              showToast(`“${item.name || item.id}”已保数据更新至 v${item.bundledVersion}`);
              renderView();
            } catch (err) {
              showToast(err.message || '更新内置应用失败', true);
              upgBtn.disabled = false;
            }
          });
          actRow.appendChild(upgBtn);
          card.appendChild(actRow);
        }
        listEl.appendChild(card);
      }
    }

    async function fetchBundled() {
      try {
        const res = await client.listBundledApps();
        const items = res?.items || res?.apps;
        if (!destroyed && Array.isArray(items)) {
          cachedBundledApps = items;
          drawBundledList(cachedBundledApps);
        }
      } catch {
        // 忽略可选接口错误
      }
    }

    checkBtn.addEventListener('click', fetchBundled);
    if (cachedBundledApps) {
      drawBundledList(cachedBundledApps);
    } else {
      listEl.appendChild(createEl('div', 'perm-tree-empty', '正在检查内置应用版本…'));
      fetchBundled();
    }

    sec.appendChild(body);
    root.appendChild(sec);
  }

  function renderResourceMonitorSection(root) {
    const sec = createEl('section', 'settings-section');
    sec.appendChild(createEl('h3', 'settings-section-title', '运行资源监控与卡死强杀'));

    const body = createEl('div', 'settings-section-body');

    const topRow = createEl('div', 'settings-subcard-top');
    const summaryEl = createEl('span', 'settings-row-desc', '正在读取运行中的应用与本地后台占用…');
    const refreshBtn = createEl('button', 'perm-mini-btn', '刷新状态');
    refreshBtn.type = 'button';
    topRow.appendChild(summaryEl);
    topRow.appendChild(refreshBtn);
    body.appendChild(topRow);

    const listEl = createEl('div', 'settings-card-list');
    body.appendChild(listEl);

    function renderMonitorSnap(snap) {
      if (destroyed) return;
      const limits = snap?.limits || currentState.config.resourceLimits || {};
      summaryEl.textContent = `告警阈值：内存 ${limits.maxRssMb || 512} MB · CPU ${limits.maxCpuPercent || 90}% · 无响应 ${Math.round((limits.heartbeatTimeoutMs || 15000) / 1000)} 秒`;
      listEl.innerHTML = '';

      const items = Array.isArray(snap?.apps) ? snap.apps : [];
      if (items.length === 0) {
        listEl.appendChild(createEl('div', 'perm-tree-empty', '当前没有正在运行本地后台或上报心跳的应用'));
        return;
      }

      for (const item of items) {
        const app = currentState.apps.find((a) => a.id === item.appId);
        const appName = app?.manifest?.name || item.appId;
        const isUnresponsive = Boolean(item.heartbeat?.unresponsive);
        const isOverLimit = Boolean(item.backend?.overLimit);

        const card = createEl('div', 'settings-subcard');
        if (isUnresponsive || isOverLimit) card.classList.add('settings-subcard--alert');

        const rowTop = createEl('div', 'settings-subcard-top');
        rowTop.appendChild(createEl('span', 'settings-subcard-title', appName));

        const badges = createEl('div', 'settings-badge-row');
        if (item.heartbeat) {
          badges.appendChild(
            createEl(
              'span',
              isUnresponsive ? 'perm-alert-badge' : 'perm-ok-badge',
              isUnresponsive ? '页面无响应' : '心跳正常'
            )
          );
        }
        if (item.backend) {
          badges.appendChild(
            createEl(
              'span',
              isOverLimit ? 'perm-alert-badge' : 'perm-count-pill',
              `后台 PID ${item.backend.pid} · ${item.backend.rssMb} MB · CPU ${item.backend.cpuPercent}%`
            )
          );
        }
        rowTop.appendChild(badges);
        card.appendChild(rowTop);

        const actionRow = createEl('div', 'settings-inline-form');
        const killBtn = createEl('button', 'perm-btn perm-btn--danger', '强行结束');
        killBtn.type = 'button';
        killBtn.addEventListener('click', async () => {
          try {
            await client.forceKillApp(item.appId);
            showToast(`已强行结束“${appName}”`);
            loadMonitor();
          } catch (err) {
            showToast(err.message || '强行结束失败', true);
          }
        });
        actionRow.appendChild(killBtn);
        card.appendChild(actionRow);

        listEl.appendChild(card);
      }
    }

    async function loadMonitor() {
      try {
        const snap = await client.getMonitorResources();
        cachedMonitorSnap = snap;
        renderMonitorSnap(snap);
      } catch (err) {
        if (!destroyed) {
          summaryEl.textContent = err.message || '资源监控暂不可用';
        }
      }
    }

    refreshBtn.addEventListener('click', loadMonitor);
    if (cachedMonitorSnap) {
      renderMonitorSnap(cachedMonitorSnap);
    } else {
      loadMonitor();
    }

    sec.appendChild(body);
    root.appendChild(sec);
  }

  function renderBackupSection(root) {
    const sec = createEl('section', 'settings-section');
    sec.appendChild(createEl('h3', 'settings-section-title', '整机数据导出与导入搬家'));

    const body = createEl('div', 'settings-section-body');
    body.appendChild(
      createEl(
        'div',
        'settings-row-desc',
        '把已安装应用、私有数据、权限记录、窗口大小记忆与设置整机打包成 .dshphone-backup.zip，换电脑或重装时一键恢复。'
      )
    );

    let includeCache = false;
    const includeLabel = createEl('label', 'perm-checkbox-row');
    const includeCheck = document.createElement('input');
    includeCheck.type = 'checkbox';
    includeCheck.addEventListener('change', () => {
      includeCache = includeCheck.checked;
    });
    includeLabel.appendChild(includeCheck);
    includeLabel.appendChild(createEl('span', '', '导出时附带临时缓存文件（通常无需勾选）'));
    body.appendChild(includeLabel);

    const exportBtn = createEl('button', 'perm-btn perm-btn--primary', '导出并下载整机搬家包');
    exportBtn.type = 'button';
    const statusEl = createEl('div', 'settings-row-desc', '');

    exportBtn.addEventListener('click', async () => {
      exportBtn.disabled = true;
      try {
        await onBeforeBackup?.('export');
        const res = await client.exportBackupDownload({ includeCache });
        if (res?.blob) {
          triggerBlobDownload(res.blob, res.fileName);
        } else if (res?.zipBase64) {
          const bin = atob(res.zipBase64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
          triggerBlobDownload(
            new Blob([bytes], { type: 'application/zip' }),
            res.fileName || 'dsh-phone-backup.dshphone-backup.zip'
          );
        }
        statusEl.textContent = `导出完成：${res?.fileName || 'dsh-phone-backup.dshphone-backup.zip'}`;
        showToast('整机搬家包已导出');
      } catch (err) {
        showToast(err.message || '导出失败', true);
      } finally {
        exportBtn.disabled = false;
      }
    });
    body.appendChild(exportBtn);

    // 导入搬家包
    const importRow = createEl('div', 'settings-inline-form');
    const strategySelect = createEl('select', 'perm-select');
    for (const [val, label] of [
      ['merge', '合并保留现有、补齐缺失（推荐）'],
      ['overwrite', '全部覆盖现有文件'],
      ['skip', '跳过已存在文件'],
    ]) {
      const opt = createEl('option', '', label);
      opt.value = val;
      strategySelect.appendChild(opt);
    }

    const fileInput = document.createElement('input');
    fileInput.type = 'file';
    fileInput.accept = '.zip,.dshphone-backup.zip';
    fileInput.style.display = 'none';

    const importBtn = createEl('button', 'perm-btn', '选择搬家包导入恢复');
    importBtn.type = 'button';
    importBtn.addEventListener('click', () => fileInput.click());

    fileInput.addEventListener('change', async () => {
      const file = fileInput.files?.[0];
      fileInput.value = '';
      if (!file) return;
      const strategy = strategySelect.value;
      if (strategy === 'overwrite') {
        const msg = '覆盖恢复会先备份现网数据，再用备份包完整替换当前已安装应用、便签/音乐/红果数据、权限与手机设置；若写入途中失败将自动回滚。是否继续？';
        const confirmed = typeof confirmAction === 'function'
          ? await confirmAction({
              title: '确认覆盖恢复整机数据',
              message: msg,
              danger: true,
              confirmText: '确认覆盖恢复',
            })
          : typeof window.confirm === 'function'
            ? window.confirm(msg)
            : true;
        if (!confirmed) {
          return;
        }
      }
      importBtn.disabled = true;
      try {
        await onBeforeBackup?.('import', { strategy });
        const buf = await file.arrayBuffer();
        const zipBase64 = arrayBufferToBase64(buf);
        const res = await client.importBackup({
          zipBase64,
          strategy,
        });
        statusEl.textContent = `导入完成：恢复 ${res?.restoredCount ?? res?.restoredFiles?.length ?? 0} 个文件，跳过 ${res?.skippedCount ?? res?.skippedFiles?.length ?? 0} 个文件。`;
        const [freshCfg, freshApps] = await Promise.all([
          client.getConfig().catch(() => null),
          client.listApps().catch(() => null),
        ]);
        if (freshCfg) {
          currentState.config = mergeConfig(freshCfg);
          onConfigChanged?.(currentState.config);
        }
        if (Array.isArray(freshApps)) {
          currentState.apps = freshApps;
        }
        renderView();
        showToast('整机搬家数据已导入恢复');
      } catch (err) {
        showToast(err.message || '导入搬家包失败', true);
      } finally {
        importBtn.disabled = false;
      }
    });

    importRow.appendChild(strategySelect);
    importRow.appendChild(importBtn);
    importRow.appendChild(fileInput);
    body.appendChild(importRow);
    body.appendChild(statusEl);

    sec.appendChild(body);
    root.appendChild(sec);
  }

  function renderMigrationSection(root) {
    const sec = createEl('section', 'settings-section');
    sec.appendChild(createEl('h3', 'settings-section-title', '老插件数据迁移向导（只读安全迁移）'));

    const body = createEl('div', 'settings-section-body');
    body.appendChild(
      createEl(
        'div',
        'perm-banner perm-banner--info',
        '安全承诺：小手机只会以“只读”方式扫描你填入的旧数据目录并复制过来，绝不会修改或删除原目录里的任何文件。'
      )
    );

    const scanForm = createEl('div', 'settings-inline-form');
    const dirInput = document.createElement('input');
    dirInput.type = 'text';
    dirInput.className = 'settings-input';
    dirInput.placeholder = '输入老插件数据目录路径（如 D:\\old-plugin-data）';
    dirInput.value = migrateState.oldDirPath;
    dirInput.addEventListener('input', () => {
      migrateState.oldDirPath = dirInput.value;
    });

    const scanBtn = createEl('button', 'perm-btn perm-btn--primary', '只读扫描预览');
    scanBtn.type = 'button';
    scanForm.appendChild(dirInput);
    scanForm.appendChild(scanBtn);
    body.appendChild(scanForm);

    const previewHost = createEl('div', 'settings-card-list');
    body.appendChild(previewHost);

    function rememberScan(scan) {
      migrateState.scanResult = scan;
      migrateState.selectedIds = new Set(
        (scan?.items || []).filter((item) => !item.alreadyMigrated && !item.needsRecovery).map((item) => item.id)
      );
    }

    async function scanDirectory(oldDirPath, targetAppId = migrateState.targetOverride) {
      return client.scanMigrate({ oldDirPath, ...(targetAppId ? { targetAppId } : {}) });
    }

    function drawPreview() {
      previewHost.innerHTML = '';
      const scan = migrateState.scanResult;
      if (!scan) return;

      const items = Array.isArray(scan.items) ? scan.items : [];
      previewHost.appendChild(
        createEl(
          'div',
          'settings-row-desc',
          `扫描目录：${scan.oldDirPath} · 共 ${scan.summary?.totalFiles ?? items.length} 个文件，待迁移 ${scan.summary?.pendingCount ?? 0} 个`
        )
      );

      if (migrateState.outcome) {
        const outcome = migrateState.outcome;
        const status = createEl('div', `perm-banner perm-banner--${outcome.failedCount ? 'warn' : 'info'}`,
          `成功 ${outcome.migratedCount} 项，跳过 ${outcome.skippedCount} 项，失败 ${outcome.failedCount || 0} 项。重新打开目标应用即可载入，原目录未改动。`);
        status.setAttribute('role', 'status');
        previewHost.appendChild(status);
        for (const item of outcome.failedItems || []) {
          previewHost.appendChild(createEl('div', 'settings-row-desc', `${item.relPath}：${item.message}`));
        }
      }

      if (items.length === 0) {
        previewHost.appendChild(createEl('div', 'perm-tree-empty', '该目录下未发现可迁移的数据文件'));
        return;
      }

      const targetRow = createEl('div', 'settings-inline-form');
      targetRow.appendChild(createEl('span', 'settings-row-desc', '迁入目标应用：'));
      const targetSelect = createEl('select', 'perm-select');
      for (const [val, label] of [
        ['', '按文件类型自动分配（推荐）'],
        ['note-book', '全部迁入：便签 (note-book)'],
        ['music', '全部迁入：音乐 (music)'],
        ['hongguo', '全部迁入：红果 (hongguo)'],
      ]) {
        const opt = createEl('option', '', label);
        opt.value = val;
        if (migrateState.targetOverride === val) opt.selected = true;
        targetSelect.appendChild(opt);
      }
      targetSelect.disabled = migrateState.busy;
      targetSelect.setAttribute('aria-label', '迁入目标应用');
      targetSelect.addEventListener('change', async () => {
        const next = targetSelect.value;
        if (migrateState.busy) return;
        migrateState.busy = true;
        scanBtn.disabled = true;
        drawPreview();
        try {
          const rescanned = await scanDirectory(scan.oldDirPath, next);
          migrateState.targetOverride = next;
          migrateState.outcome = null;
          rememberScan(rescanned);
        } catch (err) {
          showToast(err.message || '重新扫描失败', true);
        } finally {
          migrateState.busy = false;
          scanBtn.disabled = false;
          drawPreview();
        }
      });
      targetRow.appendChild(targetSelect);
      previewHost.appendChild(targetRow);

      const listEl = createEl('div', 'settings-migrate-list');
      for (const item of items) {
        const row = createEl('label', 'settings-migrate-item');
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = migrateState.selectedIds.has(item.id);
        cb.disabled = migrateState.busy || Boolean(item.alreadyMigrated);
        cb.addEventListener('change', () => {
          if (cb.checked) migrateState.selectedIds.add(item.id);
          else migrateState.selectedIds.delete(item.id);
        });

        const meta = createEl('div', 'settings-migrate-meta');
        meta.appendChild(createEl('strong', '', item.relPath));
        meta.appendChild(
          createEl(
            'span',
            'settings-row-desc',
            `${item.summary} · 目标: ${item.targetAppId} · ${formatBytes(item.sizeBytes)}${item.fileOnly ? ' · 仅保存文件副本' : ''}${item.alreadyMigrated ? ' · 已迁移并核验' : item.needsRecovery ? ' · 目标缺失，可勾选后补迁' : ''}`
          )
        );
        row.appendChild(cb);
        row.appendChild(meta);
        listEl.appendChild(row);
      }
      previewHost.appendChild(listEl);

      const runBtn = createEl('button', 'perm-btn perm-btn--success', '确认只读复制并迁移选中项');
      runBtn.type = 'button';
      runBtn.disabled = migrateState.busy;
      runBtn.addEventListener('click', async () => {
        if (migrateState.busy) return;
        const itemIds = Array.from(migrateState.selectedIds);
        if (itemIds.length === 0) {
          showToast('请先勾选至少一个待迁移条目', true);
          return;
        }
        migrateState.busy = true;
        scanBtn.disabled = true;
        drawPreview();
        try {
          const payload = {
            oldDirPath: scan.oldDirPath,
            itemIds,
            ...(migrateState.targetOverride ? { targetAppId: migrateState.targetOverride } : {}),
          };
          const selected = new Set(itemIds);
          const appIds = items.filter((item) => selected.has(item.id)).map((item) => item.targetAppId);
          if (typeof withMigrationAppsClosed !== 'function') throw new Error('当前界面无法安全暂停目标应用，请刷新小手机后重试');
          const res = await withMigrationAppsClosed(appIds, () => client.runMigrate(payload));
          migrateState.outcome = res;
          showToast(res.failedCount ? '部分条目未完成，保留原件，请查看原因后重试' : '迁移完成，原目录未改动', Boolean(res.failedCount));
          rememberScan(await scanDirectory(scan.oldDirPath));
        } catch (err) {
          showToast(err.message || '迁移执行失败', true);
        } finally {
          migrateState.busy = false;
          scanBtn.disabled = false;
          drawPreview();
        }
      });
      previewHost.appendChild(runBtn);
    }

    scanBtn.addEventListener('click', async () => {
      if (migrateState.busy) return;
      const oldDirPath = dirInput.value.trim();
      if (!oldDirPath) {
        showToast('请先输入老插件数据目录路径', true);
        return;
      }
      migrateState.busy = true;
      scanBtn.disabled = true;
      drawPreview();
      try {
        const res = await scanDirectory(oldDirPath);
        migrateState.oldDirPath = oldDirPath;
        migrateState.outcome = null;
        rememberScan(res);
        showToast(`扫描完成，发现 ${res?.items?.length ?? 0} 个可迁移文件`);
      } catch (err) {
        showToast(err.message || '扫描目录失败', true);
      } finally {
        migrateState.busy = false;
        scanBtn.disabled = false;
        drawPreview();
      }
    });

    if (migrateState.scanResult) {
      drawPreview();
    }

    sec.appendChild(body);
    root.appendChild(sec);
  }

  function renderView() {
    if (destroyed) return;
    const prevContainerScroll = container.scrollTop || 0;
    const prevParentScroll = container.parentElement?.scrollTop || 0;

    destroyTrees();
    container.innerHTML = '';

    const root = createEl('div', 'settings-view');

    toastSlotEl = createEl('div', 'settings-toast-slot');
    root.appendChild(toastSlotEl);
    syncToastDom();

    renderDefaultRulesSection(root);
    renderSystemControlsSection(root);
    renderBundledUpdatesSection(root);
    renderAppsSection(root);
    renderCacheSection(root);
    renderResourceMonitorSection(root);
    renderBackupSection(root);
    renderMigrationSection(root);

    container.appendChild(root);
    container.scrollTop = prevContainerScroll;
    if (container.parentElement) {
      container.parentElement.scrollTop = prevParentScroll;
    }
  }

  async function ensureInitialData() {
    try {
      if (!currentCatalog) {
        currentCatalog = await client.getCatalog();
      }
      if (!currentState.config || !currentState.config.defaultPermissionRules) {
        currentState.config = mergeConfig(await client.getConfig());
      }
      if (!Array.isArray(currentState.apps)) {
        currentState.apps = await client.listApps();
      }
      if (!destroyed) renderView();
    } catch (err) {
      if (!destroyed) showToast(err.message || '加载设置数据失败', true);
    }
  }

  return {
    render(nextState = {}) {
      if (nextState.catalog && Array.isArray(nextState.catalog.categories) && nextState.catalog.categories.length > 0) {
        currentCatalog = nextState.catalog;
      }
      if (nextState.config) {
        currentState.config = mergeConfig(nextState.config);
      }
      if (Array.isArray(nextState.apps)) {
        currentState.apps = nextState.apps;
        cachedCacheStats = null;
        cachedBundledApps = null;
      }
      if (nextState.desktopLayout !== undefined) {
        currentState.desktopLayout = nextState.desktopLayout;
      }
      if (nextState.runningAppIds !== undefined) {
        currentState.runningAppIds = Array.isArray(nextState.runningAppIds)
          ? nextState.runningAppIds
          : [...nextState.runningAppIds];
      }
      renderView();
      if (!currentCatalog || !Array.isArray(currentCatalog.categories) || currentCatalog.categories.length === 0) {
        ensureInitialData();
      }
    },
    destroy() {
      destroyed = true;
      if (toastTimer) clearTimeout(toastTimer);
      if (toastLeaveTimer) clearTimeout(toastLeaveTimer);
      destroyTrees();
      container.innerHTML = '';
    },
  };
}
