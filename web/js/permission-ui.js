/**
 * DSH 小手机 — 三层下拉权限树、安装确认弹窗与运行时动态授权弹窗
 * 原生 ES Module，零第三方依赖。
 */

import { applyIcon, iconSvg } from './icons.js';

const RISK_META = Object.freeze({
  low: { id: 'low', label: '低风险权限', dotClass: 'perm-risk-dot--low' },
  medium: { id: 'medium', label: '中风险权限', dotClass: 'perm-risk-dot--medium' },
  high: { id: 'high', label: '高风险权限', dotClass: 'perm-risk-dot--high' },
});

const RISK_ORDER = ['low', 'medium', 'high'];

const POLICY_LABELS = Object.freeze({
  allow: '默认允许',
  ask: '每次询问',
  deny: '默认拒绝',
});

const RUNTIME_ONCE_POLICY_COPY = Object.freeze({
  'lifecycle.background': {
    buttonLabel: '本次运行期间允许',
    scopeHint: '选择“本次运行期间允许”仅在本次运行期间生效，关闭应用或撤权后自动失效；切回桌面或最小化手机期间保持有效。',
  },
  'dsh.quickButton': {
    buttonLabel: '本次运行期间允许',
    scopeHint: '选择“本次运行期间允许”仅在本次运行期间挂载快捷按钮并响应点击，关闭应用或撤权后自动摘除。',
  },
  'lifecycle.alarm': {
    buttonLabel: '仅允许本次提醒',
    scopeHint: '选择“仅允许本次提醒”仅放行当前这一次定时提醒，触发后或关闭应用、撤权后自动失效。',
  },
  'ui.pip': {
    buttonLabel: '本次小窗期间允许',
    scopeHint: '选择“本次小窗期间允许”仅对当前悬浮小窗播放有效，关闭小窗、关闭应用或撤权后自动失效。',
  },
});

function createEl(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined && text !== null) el.textContent = String(text);
  return el;
}

// 同一时刻可能有多个应用申请权限。只让最上层弹窗处理键盘，
// 下层弹窗先超时时，将它原来的返回焦点交给上层。
const dialogStack = [];

export function mountAccessibleDialog(dialog, { label, initialFocus, onCancel }) {
  const previous = document.activeElement;
  // 记住同源应用触发请求的具体控件；跨域应用只恢复 iframe 本身。
  const inner = previous?.tagName === 'IFRAME' ? previous.contentDocument?.activeElement : null;
  const entry = { dialog, previous, inner };
  dialogStack.push(entry);
  dialog.setAttribute('aria-label', label);
  dialog.setAttribute('aria-modal', 'true');

  function cancel(event) {
    event.preventDefault();
    event.stopImmediatePropagation();
    onCancel();
  }

  function onKeyDown(event) {
    if (dialogStack.at(-1) !== entry || event.isComposing) return;
    if (event.key === 'Escape') return cancel(event);
    if (event.key !== 'Tab') return;
    const stops = Array.from(dialog.querySelectorAll('button, input, select, textarea, a[href], [tabindex]'))
      .filter(el => el.tabIndex >= 0 && !el.matches(':disabled') && el.getClientRects().length);
    const first = stops[0];
    const last = stops.at(-1);
    const active = document.activeElement;
    if (!first || !stops.includes(active) || active === (event.shiftKey ? first : last)) {
      event.preventDefault();
      (event.shiftKey ? last : first)?.focus();
    }
  }

  dialog.addEventListener('cancel', cancel);
  // 按钮临时禁用、权限树重绘会让焦点短暂落在 body；仍要先于外壳拦截 Esc。
  window.addEventListener('keydown', onKeyDown, true);
  document.body.appendChild(dialog);
  dialog.showModal();
  initialFocus?.focus({ preventScroll: true });

  return () => {
    const index = dialogStack.indexOf(entry);
    if (index < 0) return;
    const above = dialogStack[index + 1];
    if (above && dialog.contains(above.previous)) {
      above.previous = entry.previous;
      above.inner = entry.inner;
    }
    dialogStack.splice(index, 1);
    window.removeEventListener('keydown', onKeyDown, true);
    dialog.removeEventListener('cancel', cancel);
    dialog.close();
    dialog.remove();
    if (!above && entry.previous?.isConnected) {
      entry.previous.focus({ preventScroll: true });
      if (entry.inner?.isConnected) entry.inner.focus({ preventScroll: true });
    }
  };
}

function normalizeCatalog(rawCatalog) {
  const catObj = rawCatalog?.categories ? rawCatalog : rawCatalog?.catalog || { categories: [] };
  return Array.isArray(catObj.categories) ? catObj : { categories: [] };
}

function normalizeDeclaredMap(declaredPermissions) {
  const map = new Map();
  if (!declaredPermissions) return null;

  if (declaredPermissions instanceof Set) {
    for (const id of declaredPermissions) {
      if (typeof id === 'string') {
        map.set(id, { id, required: false, reason: '' });
      }
    }
    return map;
  }

  if (Array.isArray(declaredPermissions)) {
    for (const item of declaredPermissions) {
      if (typeof item === 'string') {
        map.set(item, { id: item, required: false, reason: '' });
      } else if (item && typeof item === 'object' && typeof item.id === 'string') {
        map.set(item.id, {
          id: item.id,
          required: Boolean(item.required),
          reason: typeof item.reason === 'string' ? item.reason : '',
          defaultState: item.defaultState,
        });
      }
    }
    return map;
  }

  if (typeof declaredPermissions === 'object') {
    const reqList = Array.isArray(declaredPermissions.required) ? declaredPermissions.required : [];
    const optList = Array.isArray(declaredPermissions.optional) ? declaredPermissions.optional : [];
    for (const item of reqList) {
      if (typeof item === 'string') {
        map.set(item, { id: item, required: true, reason: '' });
      } else if (item?.id) {
        map.set(item.id, {
          id: item.id,
          required: true,
          reason: typeof item.reason === 'string' ? item.reason : '',
        });
      }
    }
    for (const item of optList) {
      if (typeof item === 'string') {
        if (!map.has(item)) map.set(item, { id: item, required: false, reason: '' });
      } else if (item?.id && !map.has(item.id)) {
        map.set(item.id, {
          id: item.id,
          required: false,
          reason: typeof item.reason === 'string' ? item.reason : '',
        });
      }
    }
    return map;
  }

  return null;
}

function buildWarningBox(perm) {
  const text = perm.warning || (perm.risk === 'high' ? '⚠️ 高风险权限：开启前请确认你完全信任此应用。' : '');
  if (!text) return null;

  let cls = 'perm-warning';
  if (perm.criticalWarning) {
    cls += ' perm-warning--critical';
  } else if (perm.quotaWarning) {
    cls += ' perm-warning--quota';
  } else if (perm.risk === 'high') {
    cls += ' perm-warning--high';
  }

  return createEl('div', cls, text);
}

function cloneDefaultRules(states) {
  const rules = states && typeof states === 'object' ? states : {};
  return {
    low: 'allow',
    medium: ['allow', 'ask', 'deny'].includes(rules.medium) ? rules.medium : 'ask',
    high: 'deny',
    categories: { ...(rules.categories && typeof rules.categories === 'object' ? rules.categories : {}) },
  };
}

function getEffectiveRuleForCategory(rules, category) {
  if (category.risk === 'low') return 'allow';
  if (category.risk === 'high') return 'deny';
  const catRule = rules.categories?.[category.id];
  if (catRule === 'allow' || catRule === 'ask' || catRule === 'deny') return catRule;
  return rules.medium || 'ask';
}

function getManifestReasonForPermission(app, permissionId) {
  const perms = app?.manifest?.permissions;
  if (!perms || typeof perms !== 'object') return '';
  for (const list of [perms.required, perms.optional]) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (entry && entry.id === permissionId && entry.reason) {
        return entry.reason;
      }
    }
  }
  return '';
}

/**
 * 渲染统一三层下拉折叠权限树
 * @param {object} options
 * @param {HTMLElement} options.container
 * @param {object} options.catalog
 * @param {object|Array|Set|null} [options.declaredPermissions]
 * @param {object} [options.states]
 * @param {'install'|'defaultRules'|'appSettings'} [options.mode='appSettings']
 * @param {Function} [options.onChange]
 */
export function renderThreeTierPermissionTree({
  container,
  catalog,
  declaredPermissions = null,
  states = {},
  mode = 'appSettings',
  inheritedMap = null,
  onChange,
  openTiers: externalOpenTiers = null,
  openCategories: externalOpenCategories = null,
} = {}) {
  if (!container) {
    throw new Error('renderThreeTierPermissionTree 需要传入 container DOM 元素');
  }

  let currentCatalog = normalizeCatalog(catalog);
  let currentDeclaredMap = normalizeDeclaredMap(declaredPermissions);
  let currentMode = mode;
  let currentStates =
    currentMode === 'defaultRules' ? cloneDefaultRules(states) : { ...(states || {}) };
  let currentOnChange = onChange;

  const openTiers = externalOpenTiers instanceof Set ? externalOpenTiers : new Set();
  const openCategories = externalOpenCategories instanceof Set ? externalOpenCategories : new Set();

  function getPermState(perm, category) {
    if (currentMode === 'defaultRules') {
      return getEffectiveRuleForCategory(currentStates, category);
    }
    const s = currentStates[perm.id];
    if (s === 'allow' || s === 'ask' || s === 'deny') return s;
    return perm.defaultState || category.defaultState || (perm.risk === 'low' ? 'allow' : perm.risk === 'high' ? 'deny' : 'ask');
  }

  function render() {
    container.innerHTML = '';
    const root = createEl('div', 'perm-tree');
    root.dataset.mode = currentMode;

    const categories = [...currentCatalog.categories].sort((a, b) => (a.order || 0) - (b.order || 0));

    let totalVisiblePerms = 0;
    const tiersData = RISK_ORDER.map((riskId) => {
      const tierCats = [];
      for (const cat of categories) {
        if ((cat.risk || 'medium') !== riskId) continue;
        const perms = (cat.permissions || []).filter((p) => {
          if (currentMode === 'defaultRules') return true;
          if (!currentDeclaredMap) return true;
          return currentDeclaredMap.has(p.id);
        });
        if (perms.length > 0 || currentMode === 'defaultRules') {
          tierCats.push({ category: cat, permissions: perms });
          totalVisiblePerms += perms.length;
        }
      }
      return { riskId, meta: RISK_META[riskId], categories: tierCats };
    });

    if (currentMode !== 'defaultRules' && totalVisiblePerms === 0) {
      root.appendChild(createEl('div', 'perm-tree-empty', '该应用未在清单中声明任何权限。'));
      container.appendChild(root);
      return;
    }

    for (const tier of tiersData) {
      const tierPerms = tier.categories.flatMap((c) => c.permissions.map((p) => ({ perm: p, cat: c.category })));
      const requestedCount = tierPerms.length;
      const unallowedCount = tierPerms.filter(({ perm, cat }) => getPermState(perm, cat) !== 'allow').length;

      const tierEl = createEl('div', `perm-tier perm-tier--${tier.riskId}`);
      if (unallowedCount > 0) tierEl.classList.add('perm-tier--has-unallowed');
      if (openTiers.has(tier.riskId) && requestedCount > 0) tierEl.classList.add('is-open');

      const headerBtn = createEl('button', 'perm-tier-header');
      headerBtn.type = 'button';
      if (requestedCount === 0) headerBtn.disabled = true;

      const titleWrap = createEl('div', 'perm-tier-title-wrap');
      const tierChev = createEl('span', 'perm-chevron');
      applyIcon(tierChev, 'chevronRight', { size: 12 });
      titleWrap.appendChild(tierChev);
      titleWrap.appendChild(createEl('span', `perm-risk-dot ${tier.meta.dotClass}`));
      titleWrap.appendChild(createEl('span', 'perm-tier-title', tier.meta.label));
      headerBtn.appendChild(titleWrap);

      const metaWrap = createEl('div', 'perm-tier-meta');
      const countLabel = currentMode === 'defaultRules' ? `共 ${requestedCount} 项` : `申请 ${requestedCount} 项`;
      metaWrap.appendChild(createEl('span', 'perm-count-pill', countLabel));

      if (requestedCount > 0) {
        if (unallowedCount > 0) {
          const alertText =
            tier.riskId === 'high'
              ? `未允许 ${unallowedCount} 项 · 需谨慎`
              : `未允许 ${unallowedCount} 项`;
          metaWrap.appendChild(createEl('span', 'perm-alert-badge', `! ${alertText}`));
        } else {
          metaWrap.appendChild(createEl('span', 'perm-ok-badge', '已全部允许'));
        }
      }
      headerBtn.appendChild(metaWrap);

      headerBtn.addEventListener('click', () => {
        if (requestedCount === 0) return;
        if (openTiers.has(tier.riskId)) {
          openTiers.delete(tier.riskId);
        } else {
          openTiers.add(tier.riskId);
        }
        tierEl.classList.toggle('is-open', openTiers.has(tier.riskId));
      });

      tierEl.appendChild(headerBtn);

      if (requestedCount > 0) {
        const tierBody = createEl('div', 'perm-tier-body');

        if (tier.riskId === 'high') {
          tierBody.appendChild(
            createEl(
              'div',
              'perm-tier-note perm-tier-note--high',
              '高风险权限安装时强制默认关闭。开启前请展开大项并仔细看清大白话后果警告。'
            )
          );
        } else if (currentMode === 'defaultRules' && tier.riskId === 'low') {
          tierBody.appendChild(
            createEl('div', 'perm-tier-note', '低风险权限仅涉及窗口展示与应用私有数据，默认全部自动允许。')
          );
        } else if (currentMode === 'defaultRules' && tier.riskId === 'medium') {
          const policyBar = createEl('div', 'perm-tier-policy-bar');
          policyBar.appendChild(createEl('span', '', '中风险权限默认处理方式：'));
          const select = createEl('select', 'perm-select');
          for (const [val, label] of Object.entries(POLICY_LABELS)) {
            const opt = createEl('option', '', label);
            opt.value = val;
            if (currentStates.medium === val) opt.selected = true;
            select.appendChild(opt);
          }
          select.addEventListener('change', () => {
            currentStates = { ...currentStates, medium: select.value };
            render();
            currentOnChange?.({
              type: 'defaultRules',
              tier: 'medium',
              policy: select.value,
              rules: cloneDefaultRules(currentStates),
            });
          });
          policyBar.appendChild(select);
          tierBody.appendChild(policyBar);
        }

        // 第二层：大项
        for (const { category, permissions } of tier.categories) {
          const catEl = createEl('div', 'perm-category');
          if (openCategories.has(category.id)) catEl.classList.add('is-open');

          const catHeader = createEl('div', 'perm-cat-header');

          const catToggleBtn = createEl('button', 'perm-cat-toggle-btn');
          catToggleBtn.type = 'button';
          const catChev = createEl('span', 'perm-chevron');
          applyIcon(catChev, 'chevronRight', { size: 12 });
          catToggleBtn.appendChild(catChev);

          const catInfo = createEl('div', 'perm-cat-info');
          const catNameRow = createEl('div', 'perm-cat-name-row');
          catNameRow.appendChild(createEl('span', 'perm-cat-name', `${category.order}. ${category.name}`));

          const allowedInCat = permissions.filter((p) => getPermState(p, category) === 'allow').length;
          catNameRow.appendChild(
            createEl('span', 'perm-cat-stat', `(${allowedInCat}/${permissions.length} 已允许)`)
          );
          catInfo.appendChild(catNameRow);
          catInfo.appendChild(createEl('div', 'perm-cat-desc', category.description || ''));
          catToggleBtn.appendChild(catInfo);

          catToggleBtn.addEventListener('click', () => {
            if (openCategories.has(category.id)) {
              openCategories.delete(category.id);
            } else {
              openCategories.add(category.id);
            }
            catEl.classList.toggle('is-open', openCategories.has(category.id));
          });

          catHeader.appendChild(catToggleBtn);

          // 整项开关
          const catActions = createEl('div', 'perm-cat-actions');
          if (currentMode === 'defaultRules') {
            if (category.risk === 'medium') {
              const catSelect = createEl('select', 'perm-select');
              const inheritOpt = createEl('option', '', `跟随默认 (${POLICY_LABELS[currentStates.medium] || '每次询问'})`);
              inheritOpt.value = '';
              if (!currentStates.categories?.[category.id]) inheritOpt.selected = true;
              catSelect.appendChild(inheritOpt);

              for (const [val, label] of Object.entries(POLICY_LABELS)) {
                const opt = createEl('option', '', label);
                opt.value = val;
                if (currentStates.categories?.[category.id] === val) opt.selected = true;
                catSelect.appendChild(opt);
              }

              catSelect.addEventListener('change', () => {
                const nextCategories = { ...(currentStates.categories || {}) };
                if (!catSelect.value) {
                  delete nextCategories[category.id];
                } else {
                  nextCategories[category.id] = catSelect.value;
                }
                currentStates = { ...currentStates, categories: nextCategories };
                render();
                currentOnChange?.({
                  type: 'defaultRules',
                  categoryId: category.id,
                  policy: catSelect.value || null,
                  rules: cloneDefaultRules(currentStates),
                });
              });
              catActions.appendChild(catSelect);
            } else {
              const lockedLabel = category.risk === 'low' ? '默认全部允许' : '强制默认关闭';
              catActions.appendChild(createEl('span', 'perm-tag perm-tag--locked', lockedLabel));
            }
          } else {
            const allAllowed = allowedInCat === permissions.length;
            const catSwitch = createEl(
              'button',
              `perm-state-btn ${allAllowed ? 'perm-state-btn--allow' : 'perm-state-btn--deny'}`
            );
            catSwitch.innerHTML = allAllowed
              ? `${iconSvg('check', { size: 12 })}<span>整项已开</span>`
              : '<span>整项开启</span>';
            catSwitch.type = 'button';
            catSwitch.title = allAllowed ? '点击关闭这一大项里的全部权限' : '点击允许这一大项里的全部权限';
            catSwitch.addEventListener('click', () => {
              const targetState = allAllowed ? 'deny' : 'allow';
              const changes = {};
              for (const p of permissions) {
                currentStates[p.id] = targetState;
                changes[p.id] = targetState;
              }
              render();
              currentOnChange?.({
                type: 'category',
                categoryId: category.id,
                state: targetState,
                changes,
                states: { ...currentStates },
              });
            });
            catActions.appendChild(catSwitch);
          }

          catHeader.appendChild(catActions);
          catEl.appendChild(catHeader);

          // 第三层：具体小项
          const catBody = createEl('div', 'perm-cat-body');
          for (const perm of permissions) {
            const state = getPermState(perm, category);
            const declaredInfo = currentDeclaredMap?.get(perm.id);

            const itemEl = createEl(
              'div',
              `perm-item ${state === 'allow' ? 'perm-item--allow' : 'perm-item--unallowed'}`
            );

            const itemTop = createEl('div', 'perm-item-top');
            const itemInfo = createEl('div', 'perm-item-info');

            const titleRow = createEl('div', 'perm-item-title-row');
            titleRow.appendChild(createEl('span', 'perm-item-name', perm.name));
            if (currentMode !== 'defaultRules' && declaredInfo) {
              titleRow.appendChild(
                createEl(
                  'span',
                  `perm-tag ${declaredInfo.required ? 'perm-tag--required' : 'perm-tag--optional'}`,
                  declaredInfo.required ? '核心必需' : '可选功能'
                )
              );
            }
            if (inheritedMap && inheritedMap.has(perm.id)) {
              const wasInherited = Boolean(inheritedMap.get(perm.id));
              titleRow.appendChild(
                createEl(
                  'span',
                  `perm-tag ${wasInherited ? 'perm-tag--inherited' : 'perm-tag--added'}`,
                  wasInherited ? '已保留' : '新增权限'
                )
              );
            }
            itemInfo.appendChild(titleRow);
            itemInfo.appendChild(createEl('div', 'perm-item-desc', perm.description || ''));

            if (declaredInfo?.reason) {
              itemInfo.appendChild(createEl('div', 'perm-item-reason', `应用说明：${declaredInfo.reason}`));
            }
            itemTop.appendChild(itemInfo);

            const controls = createEl('div', 'perm-state-controls');
            if (currentMode === 'defaultRules') {
              const badgeCls =
                state === 'allow'
                  ? 'perm-state-btn--allow'
                  : state === 'ask'
                    ? 'perm-state-btn--ask-soft'
                    : 'perm-state-btn--deny';
              controls.appendChild(
                createEl('span', `perm-state-btn ${badgeCls}`, POLICY_LABELS[state] || state)
              );
            } else {
              const mainBtn = createEl('button', 'perm-state-btn');
              mainBtn.type = 'button';
              if (state === 'allow') {
                mainBtn.classList.add('perm-state-btn--allow');
                mainBtn.innerHTML = `${iconSvg('check', { size: 12 })}<span>已允许</span>`;
              } else if (state === 'ask') {
                mainBtn.classList.add('perm-state-btn--ask');
                mainBtn.innerHTML = `${iconSvg('alertTriangle', { size: 12 })}<span>用时问</span>`;
              } else {
                mainBtn.classList.add('perm-state-btn--deny');
                mainBtn.innerHTML = `${iconSvg('close', { size: 12 })}<span>已拒绝</span>`;
              }
              mainBtn.title = state === 'allow' ? '点击改为拒绝' : '点击改为允许';
              mainBtn.addEventListener('click', () => {
                const nextState = state === 'allow' ? 'deny' : 'allow';
                currentStates[perm.id] = nextState;
                render();
                currentOnChange?.({
                  type: 'permission',
                  categoryId: category.id,
                  permissionId: perm.id,
                  state: nextState,
                  states: { ...currentStates },
                });
              });
              controls.appendChild(mainBtn);

              if (perm.risk === 'medium' || currentMode === 'appSettings') {
                const askBtn = createEl('button', 'perm-mini-btn', '用时问');
                askBtn.type = 'button';
                if (state === 'ask') askBtn.classList.add('is-active');
                askBtn.title = '设为每次用到时弹窗询问';
                askBtn.addEventListener('click', () => {
                  const nextState = state === 'ask' ? 'deny' : 'ask';
                  currentStates[perm.id] = nextState;
                  render();
                  currentOnChange?.({
                    type: 'permission',
                    categoryId: category.id,
                    permissionId: perm.id,
                    state: nextState,
                    states: { ...currentStates },
                  });
                });
                controls.appendChild(askBtn);
              }
            }

            itemTop.appendChild(controls);
            itemEl.appendChild(itemTop);

            const warningBox = buildWarningBox(perm);
            if (warningBox) {
              itemEl.appendChild(warningBox);
            }

            catBody.appendChild(itemEl);
          }

          catEl.appendChild(catBody);
          tierBody.appendChild(catEl);
        }

        tierEl.appendChild(tierBody);
      }

      root.appendChild(tierEl);
    }

    container.appendChild(root);
  }

  render();

  return {
    update(next = {}) {
      if (next.catalog !== undefined) currentCatalog = normalizeCatalog(next.catalog);
      if (next.declaredPermissions !== undefined) {
        currentDeclaredMap = normalizeDeclaredMap(next.declaredPermissions);
      }
      if (next.mode !== undefined) currentMode = next.mode;
      if (next.states !== undefined) {
        currentStates =
          currentMode === 'defaultRules' ? cloneDefaultRules(next.states) : { ...(next.states || {}) };
      }
      if (next.onChange !== undefined) currentOnChange = next.onChange;
      render();
    },
    getStates() {
      return currentMode === 'defaultRules'
        ? cloneDefaultRules(currentStates)
        : { ...currentStates };
    },
    getOpenState() {
      return { openTiers, openCategories };
    },
    destroy() {
      container.innerHTML = '';
    },
  };
}

function buildInitialInstallStates(inspectResult, catalog, defaultPermissions) {
  const states = {};
  const previewPerms = inspectResult?.preview?.permissions || [];
  const rules = defaultPermissions?.categories || defaultPermissions?.medium
    ? cloneDefaultRules(defaultPermissions)
    : null;

  const catalogPermMap = new Map();
  for (const cat of normalizeCatalog(catalog).categories) {
    for (const p of cat.permissions || []) {
      catalogPermMap.set(p.id, { ...p, risk: p.risk || cat.risk, category: p.category || cat.id });
    }
  }

  if (previewPerms.length > 0) {
    const isUpgrade = Boolean(inspectResult?.isUpgrade);
    for (const item of previewPerms) {
      const explicit = defaultPermissions?.[item.id];
      if (isUpgrade && item.inherited && (item.defaultState === 'allow' || item.defaultState === 'ask' || item.defaultState === 'deny')) {
        // 覆盖升级时，旧版本已有权限选择优先保留，不被全局默认值重置
        states[item.id] = item.defaultState;
      } else if (explicit === 'allow' || explicit === 'ask' || explicit === 'deny') {
        states[item.id] = explicit;
      } else if (item.defaultState === 'allow' || item.defaultState === 'ask' || item.defaultState === 'deny') {
        states[item.id] = item.defaultState;
      } else if (rules) {
        states[item.id] = getEffectiveRuleForCategory(rules, { id: item.category, risk: item.risk });
      } else {
        states[item.id] = item.risk === 'low' ? 'allow' : item.risk === 'high' ? 'deny' : 'ask';
      }
    }
    return states;
  }

  const declared = normalizeDeclaredMap(inspectResult?.manifest?.permissions);
  if (declared) {
    for (const [permId] of declared) {
      const meta = catalogPermMap.get(permId) || { risk: 'medium', category: '' };
      const explicit = defaultPermissions?.[permId];
      if (explicit === 'allow' || explicit === 'ask' || explicit === 'deny') {
        states[permId] = explicit;
      } else if (rules) {
        states[permId] = getEffectiveRuleForCategory(rules, { id: meta.category, risk: meta.risk });
      } else {
        states[permId] = meta.risk === 'low' ? 'allow' : meta.risk === 'high' ? 'deny' : 'ask';
      }
    }
  }
  return states;
}

function collectPackageFileList(inspectResult, manifest) {
  if (Array.isArray(inspectResult?.files) && inspectResult.files.length > 0) {
    return inspectResult.files;
  }
  const list = ['manifest.json', manifest.entry || 'index.html'];
  if (manifest.icon && !list.includes(manifest.icon)) list.push(manifest.icon);
  if (manifest.backend?.enabled) {
    list.push(manifest.backend.entry || 'backend/index.js');
  }
  return list;
}

/**
 * 打开应用安装/升级确认弹窗（展示体检报告 + 三层下拉权限选择）
 */
export function openInstallModal({
  inspectResult,
  catalog,
  defaultPermissions = {},
  onConfirm,
  onCancel,
} = {}) {
  const manifest = inspectResult?.manifest || {};
  const readability = inspectResult?.readability || { ok: true, checkedFiles: 0, issues: [] };
  const isUpgrade = Boolean(inspectResult?.isUpgrade);
  const decisions = buildInitialInstallStates(inspectResult, catalog, defaultPermissions);
  let promptAfterDeny =
    isUpgrade && typeof inspectResult?.existingPromptAfterDeny === 'boolean'
      ? inspectResult.existingPromptAfterDeny
      : typeof inspectResult?.preview?.promptAfterDeny === 'boolean'
        ? inspectResult.preview.promptAfterDeny
        : typeof defaultPermissions?.promptAfterDenyDefault === 'boolean'
          ? defaultPermissions.promptAfterDenyDefault
          : true;

  const backdrop = createEl('dialog', 'perm-modal-backdrop');
  const modal = createEl('div', 'perm-modal');

  // Header
  const header = createEl('div', 'perm-modal-header');
  const titleGroup = createEl('div', 'perm-modal-title-group');
  const titleEl = createEl(
    'h3',
    'perm-modal-title',
    `${isUpgrade ? '覆盖升级' : '安装应用'}：${manifest.name || manifest.id || '未命名应用'}`
  );
  if (manifest.version) {
    titleEl.appendChild(createEl('span', 'perm-count-pill', `v${manifest.version}`));
  }
  titleGroup.appendChild(titleEl);
  titleGroup.appendChild(
    createEl(
      'p',
      'perm-modal-subtitle',
      manifest.description || `应用标识：${manifest.id || '-'}（${isUpgrade ? '升级将完整保留你的数据和已有权限' : '所有源码均在本地透明运行'}）`
    )
  );
  header.appendChild(titleGroup);

  const closeBtn = createEl('button', 'perm-modal-close');
  closeBtn.type = 'button';
  applyIcon(closeBtn, 'close', { size: 16 });
  closeBtn.setAttribute('aria-label', '关闭');
  header.appendChild(closeBtn);
  modal.appendChild(header);

  // Body
  const body = createEl('div', 'perm-modal-body');

  // 体检报告卡片
  const inspectCard = createEl('div', 'perm-inspect-card');
  const inspectTitle = createEl('div', 'perm-inspect-title');
  inspectTitle.appendChild(createEl('span', '', '应用体检报告'));
  inspectTitle.appendChild(
    createEl(
      'span',
      readability.ok !== false ? 'perm-ok-badge' : 'perm-alert-badge',
      readability.ok !== false ? '明文可读通过' : '源码检查未通过'
    )
  );
  inspectCard.appendChild(inspectTitle);

  const inspectGrid = createEl('div', 'perm-inspect-grid');

  // 1. 源码可读性
  const readRow = createEl('div', 'perm-inspect-row');
  readRow.appendChild(createEl('span', 'perm-inspect-label', '1. 源码明文可读性'));
  if (readability.ok !== false) {
    readRow.appendChild(
      createEl(
        'span',
        '',
        `已检查 ${readability.checkedFiles ?? 0} 个代码文件，未发现压缩或混淆特征，可随时查看和修改。`
      )
    );
  } else {
    const errList = createEl('div', 'perm-banner perm-banner--error');
    const summaryText = (readability.issues || [])
      .map((i) => `${i.file}${i.line ? `:${i.line}` : ''} — ${i.reason}`)
      .join('；');
    errList.textContent = `禁止安装压缩或混淆应用：${summaryText || '存在不可读代码'}`;
    readRow.appendChild(errList);
  }
  inspectGrid.appendChild(readRow);

  // 2. 白名单域名
  const domainRow = createEl('div', 'perm-inspect-row');
  domainRow.appendChild(createEl('span', 'perm-inspect-label', '2. 清单白名单域名'));
  const domains = Array.isArray(manifest.whitelistDomains) ? manifest.whitelistDomains : [];
  if (domains.length > 0) {
    const chips = createEl('div', 'perm-chip-list');
    for (const d of domains) chips.appendChild(createEl('span', 'perm-chip', d));
    domainRow.appendChild(chips);
  } else {
    domainRow.appendChild(createEl('span', '', '未声明外部白名单域名'));
  }
  inspectGrid.appendChild(domainRow);

  // 3. 文件清单
  const fileRow = createEl('div', 'perm-inspect-row');
  fileRow.appendChild(
    createEl(
      'span',
      'perm-inspect-label',
      `3. 关键文件清单（共检查 ${readability.checkedFiles ?? '-'} 个源码文件）`
    )
  );
  const fileChips = createEl('div', 'perm-chip-list');
  for (const f of collectPackageFileList(inspectResult, manifest)) {
    fileChips.appendChild(createEl('span', 'perm-chip', f));
  }
  fileRow.appendChild(fileChips);
  inspectGrid.appendChild(fileRow);

  if (Array.isArray(manifest.externalTools) && manifest.externalTools.length > 0) {
    const toolRow = createEl('div', 'perm-inspect-row');
    toolRow.appendChild(createEl('span', 'perm-inspect-label', '4. 申请代跑的受控工具动作'));
    const toolChips = createEl('div', 'perm-chip-list');
    for (const t of manifest.externalTools) toolChips.appendChild(createEl('span', 'perm-chip', t));
    toolRow.appendChild(toolChips);
    inspectGrid.appendChild(toolRow);
  }

  inspectCard.appendChild(inspectGrid);
  body.appendChild(inspectCard);

  // 非核心权限提醒条
  const missingTip = createEl('div', 'perm-banner perm-banner--info');
  const treeHost = createEl('div');
  body.appendChild(missingTip);
  body.appendChild(treeHost);

  function refreshMissingTip(currentStates) {
    const declaredMap = normalizeDeclaredMap(inspectResult?.preview?.permissions || manifest.permissions);
    let missingReq = 0;
    let missingOpt = 0;
    if (declaredMap) {
      for (const [permId, info] of declaredMap) {
        if (currentStates[permId] !== 'allow') {
          if (info.required) missingReq += 1;
          else missingOpt += 1;
        }
      }
    }
    if (missingReq > 0) {
      missingTip.className = 'perm-banner perm-banner--warn';
      missingTip.textContent = `提示：有 ${missingReq} 项核心权限当前未允许（标红项点一下即可变绿开启）。即使暂时拒绝，你仍可先安装并打开基础界面，稍后在设置里随时打开。`;
    } else if (missingOpt > 0) {
      missingTip.className = 'perm-banner perm-banner--info';
      missingTip.textContent = `说明：有 ${missingOpt} 项可选或高风险权限默认未开启（标红项点一下变绿即可开启）；拒绝非核心权限完全不影响安装与基础使用。`;
    } else {
      missingTip.className = 'perm-banner perm-banner--info';
      missingTip.textContent = '该应用申请的权限已全部确认，你可以展开下方三层目录随时调整。';
    }
  }

  const declaredSource = inspectResult?.preview?.permissions || manifest.permissions;
  const inheritedMap = isUpgrade && Array.isArray(inspectResult?.preview?.permissions)
    ? new Map(inspectResult.preview.permissions.map((p) => [p.id, Boolean(p.inherited)]))
    : null;
  const treeCtrl = renderThreeTierPermissionTree({
    container: treeHost,
    catalog,
    declaredPermissions: declaredSource,
    states: decisions,
    inheritedMap,
    mode: 'install',
    onChange(evt) {
      if (evt?.states) {
        Object.assign(decisions, evt.states);
      }
      refreshMissingTip(decisions);
    },
  });
  refreshMissingTip(decisions);

  // 拒绝后是否继续弹窗勾选
  const nagLabel = createEl('label', 'perm-checkbox-row');
  const nagCheckbox = document.createElement('input');
  nagCheckbox.type = 'checkbox';
  nagCheckbox.checked = promptAfterDeny;
  nagCheckbox.addEventListener('change', () => {
    promptAfterDeny = nagCheckbox.checked;
  });
  nagLabel.appendChild(nagCheckbox);
  nagLabel.appendChild(createEl('span', '', '拒绝某项权限后，应用运行到对应功能时允许弹窗询问我'));
  body.appendChild(nagLabel);

  modal.appendChild(body);

  // Footer
  const footer = createEl('div', 'perm-modal-footer');
  const cancelBtn = createEl('button', 'perm-btn', '取消');
  cancelBtn.type = 'button';

  const confirmBtn = createEl(
    'button',
    'perm-btn perm-btn--primary',
    isUpgrade ? '确认覆盖升级' : '确认安装'
  );
  confirmBtn.type = 'button';
  if (readability.ok === false) {
    confirmBtn.disabled = true;
  }

  footer.appendChild(cancelBtn);
  footer.appendChild(confirmBtn);
  modal.appendChild(footer);
  backdrop.appendChild(modal);

  let settled = false;
  let resolvePromise;
  const promise = new Promise((resolve) => {
    resolvePromise = resolve;
  });

  function cleanup() {
    unmount();
    treeCtrl.destroy();
  }

  function handleCancel() {
    if (settled) return;
    settled = true;
    cleanup();
    onCancel?.();
    resolvePromise({ confirmed: false });
  }

  function handleConfirm() {
    if (settled || readability.ok === false) return;
    settled = true;
    const finalDecisions = treeCtrl.getStates();
    cleanup();
    const payload = {
      decisions: finalDecisions,
      promptAfterDeny,
      manifest,
      isUpgrade,
    };
    onConfirm?.(payload);
    resolvePromise({ confirmed: true, ...payload });
  }

  closeBtn.addEventListener('click', handleCancel);
  cancelBtn.addEventListener('click', handleCancel);
  confirmBtn.addEventListener('click', handleConfirm);
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) handleCancel();
  });
  const unmount = mountAccessibleDialog(backdrop, {
    label: titleEl.textContent, initialFocus: closeBtn, onCancel: handleCancel,
  });

  promise.close = handleCancel;
  return promise;
}

/**
 * 打开运行时动态权限请求弹窗
 * 提供：本次允许 / 始终允许 / 拒绝，并展示高风险及额度/电脑安全大白话后果警告
 */
export function openRuntimePromptModal({ app, permissionMeta, onDecision, waitMs = 120000 } = {}) {
  const permId = permissionMeta?.id || '';
  const appName = app?.manifest?.name || app?.name || app?.id || '未知应用';
  const reason = permissionMeta?.reason || getManifestReasonForPermission(app, permId);

  const backdrop = createEl('dialog', 'perm-modal-backdrop');
  const modal = createEl('div', 'perm-modal perm-modal--compact');

  const header = createEl('div', 'perm-modal-header');
  const runtimeBadge = createEl('div', 'perm-runtime-badge');
  applyIcon(runtimeBadge, permissionMeta?.risk === 'high' ? 'shieldAlert' : 'lock', { size: 18 });
  const title = `${appName} 请求权限`;
  header.append(runtimeBadge, createEl('h3', 'perm-modal-title', title));

  const closeBtn = createEl('button', 'perm-modal-close');
  closeBtn.type = 'button';
  applyIcon(closeBtn, 'close', { size: 16 });
  closeBtn.setAttribute('aria-label', '关闭');
  header.appendChild(closeBtn);
  modal.appendChild(header);

  const body = createEl('div', 'perm-modal-body');

  // 让窄屏下的说明与风险提示也可以用方向键和 PageDown 浏览。
  body.tabIndex = 0;
  body.setAttribute('role', 'region');
  body.setAttribute('aria-label', '权限说明与风险提示');

  const permBox = createEl('div', 'perm-runtime-perm-box');
  const riskLabel =
    permissionMeta?.risk === 'high'
      ? '高风险权限'
      : permissionMeta?.risk === 'low'
        ? '低风险权限'
        : '中风险权限';
  const permTitleRow = createEl('div', 'perm-item-title-row');
  permTitleRow.appendChild(createEl('span', 'perm-item-name', permissionMeta?.name || permId));
  permTitleRow.appendChild(
    createEl(
      'span',
      `perm-tag ${permissionMeta?.risk === 'high' ? 'perm-alert-badge' : 'perm-tag--optional'}`,
      riskLabel
    )
  );
  permBox.appendChild(permTitleRow);

  const oncePolicyCopy = RUNTIME_ONCE_POLICY_COPY[permId] || null;

  if (permissionMeta?.description) {
    permBox.appendChild(createEl('div', 'perm-item-desc', permissionMeta.description));
  }
  if (reason) {
    permBox.appendChild(createEl('div', 'perm-item-reason', `应用说明：${reason}`));
  }
  if (oncePolicyCopy?.scopeHint) {
    permBox.appendChild(createEl('div', 'perm-item-desc', oncePolicyCopy.scopeHint));
  }
  body.appendChild(permBox);

  const warningBox = buildWarningBox(permissionMeta || {});
  if (warningBox) {
    body.appendChild(warningBox);
  }

  const silentLabel = createEl('label', 'perm-checkbox-row');
  const silentCheck = document.createElement('input');
  silentCheck.type = 'checkbox';
  silentLabel.appendChild(silentCheck);
  silentLabel.appendChild(createEl('span', '', '拒绝后不再询问此应用'));

  modal.appendChild(body);

  const footer = createEl('div', 'perm-modal-footer');
  const actionsWrap = createEl('div', 'perm-runtime-actions');
  const btnRow = createEl('div', 'perm-runtime-btn-row');

  const onceBtn = createEl(
    'button',
    'perm-btn perm-btn--primary',
    oncePolicyCopy?.buttonLabel || '本次允许'
  );
  onceBtn.type = 'button';
  onceBtn.dataset.decision = 'allow_once';
  const alwaysBtn = createEl('button', 'perm-btn perm-btn--success', '始终允许');
  alwaysBtn.type = 'button';
  alwaysBtn.dataset.decision = 'allow_always';
  const denyBtn = createEl('button', 'perm-btn perm-btn--danger', '拒绝');
  denyBtn.type = 'button';
  denyBtn.dataset.decision = 'deny';

  btnRow.appendChild(onceBtn);
  btnRow.appendChild(alwaysBtn);
  btnRow.appendChild(denyBtn);
  actionsWrap.append(silentLabel, btnRow);
  footer.appendChild(actionsWrap);
  modal.appendChild(footer);
  backdrop.appendChild(modal);

  let settled = false;
  let resolvePromise;
  const promise = new Promise((resolve) => {
    resolvePromise = resolve;
  });

  function decide(decision) {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    unmount();
    resolvePromise(decision);
    onDecision?.(decision);
  }

  const cancel = () => decide('cancel');
  onceBtn.addEventListener('click', () => decide('allow_once'));
  alwaysBtn.addEventListener('click', () => decide('allow_always'));
  denyBtn.addEventListener('click', () => decide(silentCheck.checked ? 'deny_silent' : 'deny'));
  closeBtn.addEventListener('click', cancel);
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) cancel();
  });
  const unmount = mountAccessibleDialog(backdrop, {
    label: title, initialFocus: closeBtn, onCancel: cancel,
  });
  const timer = setTimeout(() => decide('prompt_timeout'), waitMs);

  promise.close = (reason = 'cancel') => decide(reason);
  return promise;
}
