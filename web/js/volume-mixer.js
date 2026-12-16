/**
 * 两级实时音量控制：手机总音量 + 单应用独立音量（含静音），实时同步至 rpcHost 与悬浮小窗。
 */

import { applyIcon, iconSvg } from './icons.js';

function clampVol(v) {
  const num = Number(v);
  if (!Number.isFinite(num)) return 1;
  return Math.min(1, Math.max(0, num));
}

export function createVolumeMixer({
  popoverEl,
  triggerBtnEl,
  api,
  rpcHost,
  getApps,
  getRunningAppIds,
  onVolumeApplied,
} = {}) {
  let masterVolume = 0.8;
  let masterMuted = false;
  const appVolumes = new Map();
  let isOpen = false;
  let masterTimer = null;
  const appTimers = new Map();
  if (popoverEl) {
    popoverEl.classList.remove('hidden');
    popoverEl.dataset.open = 'false';
  }

  function getAppEntry(appId) {
    return appVolumes.get(appId) || { volume: 1, muted: false };
  }

  function getAppVolumeState(appId) {
    const entry = getAppEntry(appId);
    const effectiveVolume = masterMuted || entry.muted ? 0 : clampVol(masterVolume * entry.volume);
    return {
      masterVolume,
      masterMuted,
      appVolume: entry.volume,
      appMuted: entry.muted,
      effectiveVolume,
    };
  }

  function pushToApp(appId) {
    const state = getAppVolumeState(appId);
    rpcHost?.pushEvent?.(appId, 'volumeChanged', state);
    onVolumeApplied?.(appId, state);
  }

  function pushToAllApps() {
    const apps = getApps?.() || [];
    const seen = new Set();
    for (const app of apps) {
      seen.add(app.id);
      pushToApp(app.id);
    }
    for (const appId of appVolumes.keys()) {
      if (!seen.has(appId)) {
        pushToApp(appId);
      }
    }
    onVolumeApplied?.(null, { masterVolume, masterMuted });
  }

  function syncFromServer({ config, apps, eventPayload } = {}) {
    if (config) {
      if (typeof config.masterVolume === 'number') masterVolume = clampVol(config.masterVolume);
      if (typeof config.masterMuted === 'boolean') masterMuted = config.masterMuted;
    }
    if (Array.isArray(apps)) {
      for (const app of apps) {
        if (app.volume) {
          appVolumes.set(app.id, {
            volume: clampVol(app.volume.volume ?? 1),
            muted: Boolean(app.volume.muted),
          });
        }
      }
    }
    if (eventPayload) {
      if (typeof eventPayload.masterVolume === 'number') masterVolume = clampVol(eventPayload.masterVolume);
      if (typeof eventPayload.masterMuted === 'boolean') masterMuted = eventPayload.masterMuted;
      if (eventPayload.appId) {
        appVolumes.set(eventPayload.appId, {
          volume: clampVol(eventPayload.appVolume ?? 1),
          muted: Boolean(eventPayload.appMuted),
        });
        pushToApp(eventPayload.appId);
      } else {
        pushToAllApps();
      }
    }
    if (isOpen) render();
  }

  function schedulePersistMaster() {
    clearTimeout(masterTimer);
    masterTimer = setTimeout(() => {
      api?.updateConfig?.({ masterVolume, masterMuted }).catch(() => {});
    }, 150);
  }

  function schedulePersistApp(appId) {
    clearTimeout(appTimers.get(appId));
    const timer = setTimeout(() => {
      const entry = getAppEntry(appId);
      api?.setAppVolume?.(appId, entry).catch(() => {});
    }, 150);
    appTimers.set(appId, timer);
  }

  function setMasterVolume(volume, muted = masterMuted) {
    masterVolume = clampVol(volume);
    masterMuted = Boolean(muted);
    pushToAllApps();
    schedulePersistMaster();
    if (isOpen) render();
  }

  function setAppVolume(appId, volume, muted) {
    const prev = getAppEntry(appId);
    const next = {
      volume: volume !== undefined ? clampVol(volume) : prev.volume,
      muted: muted !== undefined ? Boolean(muted) : prev.muted,
    };
    appVolumes.set(appId, next);
    pushToApp(appId);
    schedulePersistApp(appId);
    if (isOpen) render();
  }

  function render() {
    if (!popoverEl) return;
    popoverEl.innerHTML = '';

    const titleBar = document.createElement('div');
    titleBar.className = 'volume-row-head';
    titleBar.innerHTML = '<strong>音量控制</strong>';
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'btn-secondary btn-sm';
    closeBtn.textContent = '收起';
    closeBtn.addEventListener('click', () => setOpen(false));
    titleBar.appendChild(closeBtn);
    popoverEl.appendChild(titleBar);

    // 总音量行
    const masterRow = document.createElement('div');
    masterRow.className = 'volume-row';
    const masterPct = masterMuted ? 0 : Math.round(masterVolume * 100);
    const masterHead = document.createElement('div');
    masterHead.className = 'volume-row-head';
    const masterLabel = document.createElement('span');
    masterLabel.style.cssText = 'display:inline-flex;align-items:center;gap:5px;';
    masterLabel.innerHTML = `${iconSvg('phone', { size: 13 })}<span>手机总音量</span>`;
    const masterPctEl = document.createElement('span');
    masterPctEl.className = 'vol-pct';
    masterPctEl.textContent = masterMuted ? '已静音' : `${masterPct}%`;
    masterHead.append(masterLabel, masterPctEl);
    masterRow.appendChild(masterHead);

    const masterControls = document.createElement('div');
    masterControls.className = 'volume-row-controls';
    const masterMuteBtn = document.createElement('button');
    masterMuteBtn.type = 'button';
    masterMuteBtn.className = 'btn-secondary btn-sm btn-icon';
    applyIcon(masterMuteBtn, masterMuted ? 'volumeMute' : 'volumeHigh', { size: 14 });
    masterMuteBtn.title = masterMuted ? '取消总静音' : '总静音';
    masterMuteBtn.addEventListener('click', () => setMasterVolume(masterVolume, !masterMuted));

    const masterSlider = document.createElement('input');
    masterSlider.type = 'range';
    masterSlider.min = '0';
    masterSlider.max = '100';
    masterSlider.value = String(Math.round(masterVolume * 100));
    masterSlider.className = 'volume-slider';
    masterSlider.addEventListener('input', (e) => {
      const val = Number(e.target.value) / 100;
      masterVolume = clampVol(val);
      if (val > 0 && masterMuted) masterMuted = false;
      masterPctEl.textContent = masterMuted ? '已静音' : `${Math.round(masterVolume * 100)}%`;
      applyIcon(masterMuteBtn, masterMuted ? 'volumeMute' : 'volumeHigh', { size: 14 });
      pushToAllApps();
      schedulePersistMaster();
    });

    masterControls.append(masterMuteBtn, masterSlider);
    masterRow.appendChild(masterControls);
    popoverEl.appendChild(masterRow);

    // 单应用音量列表（优先显示运行中应用）
    const apps = [...(getApps?.() || [])];
    const runningSet = new Set(getRunningAppIds?.() || []);
    apps.sort((a, b) => Number(runningSet.has(b.id)) - Number(runningSet.has(a.id)));

    if (apps.length === 0) {
      const empty = document.createElement('div');
      empty.style.cssText = 'font-size:12px;color:var(--text-muted);text-align:center;padding:8px;';
      empty.textContent = '暂无已安装应用';
      popoverEl.appendChild(empty);
      return;
    }

    for (const app of apps) {
      const entry = getAppEntry(app.id);
      const effectivePct = Math.round(getAppVolumeState(app.id).effectiveVolume * 100);
      const row = document.createElement('div');
      row.className = 'volume-row';
      const runningTag = runningSet.has(app.id) ? ' · 运行中' : '';
      const rowHead = document.createElement('div');
      rowHead.className = 'volume-row-head';
      const nameSpan = document.createElement('span');
      nameSpan.textContent = `${app.manifest?.name || app.id}${runningTag}`;
      const pctSpan = document.createElement('span');
      pctSpan.className = 'vol-pct';
      pctSpan.textContent = entry.muted ? '已静音' : `${Math.round(entry.volume * 100)}% (实际 ${effectivePct}%)`;
      rowHead.append(nameSpan, pctSpan);
      row.appendChild(rowHead);

      const controls = document.createElement('div');
      controls.className = 'volume-row-controls';
      const muteBtn = document.createElement('button');
      muteBtn.type = 'button';
      muteBtn.className = 'btn-secondary btn-sm btn-icon';
      applyIcon(muteBtn, entry.muted ? 'volumeMute' : 'volumeLow', { size: 14 });
      muteBtn.addEventListener('click', () => setAppVolume(app.id, entry.volume, !entry.muted));

      const slider = document.createElement('input');
      slider.type = 'range';
      slider.min = '0';
      slider.max = '100';
      slider.value = String(Math.round(entry.volume * 100));
      slider.className = 'volume-slider';
      slider.addEventListener('input', (e) => {
        const val = clampVol(Number(e.target.value) / 100);
        const cur = getAppEntry(app.id);
        const nextMuted = val > 0 && cur.muted ? false : cur.muted;
        appVolumes.set(app.id, { volume: val, muted: nextMuted });
        const eff = Math.round(getAppVolumeState(app.id).effectiveVolume * 100);
        pctSpan.textContent = nextMuted ? '已静音' : `${Math.round(val * 100)}% (实际 ${eff}%)`;
        applyIcon(muteBtn, nextMuted ? 'volumeMute' : 'volumeLow', { size: 14 });
        pushToApp(app.id);
        schedulePersistApp(app.id);
      });

      controls.append(muteBtn, slider);
      row.appendChild(controls);
      popoverEl.appendChild(row);
    }
  }

  function setOpen(next) {
    isOpen = Boolean(next);
    if (popoverEl) {
      popoverEl.classList.remove('hidden');
      popoverEl.dataset.open = isOpen ? 'true' : 'false';
    }
    triggerBtnEl?.classList.toggle('is-active', isOpen);
    if (isOpen) render();
  }

  function togglePopover() {
    setOpen(!isOpen);
  }

  return {
    syncFromServer,
    setMasterVolume,
    setAppVolume,
    getAppVolumeState,
    togglePopover,
    setOpen,
    render,
  };
}
