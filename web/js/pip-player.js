/**
 * 视频悬浮小窗（PiP）：支持拖动位置、缩放大小、静音、跳回原应用与关闭。
 */

function clamp(val, min, max) {
  return Math.min(max, Math.max(min, val));
}

export function createPipPlayer({ containerEl, onJumpToApp, onClose, onStateSync } = {}) {
  let activeAppId = null;
  let localMuted = false;
  let currentMasterVolume = 1;
  let currentMasterMuted = false;
  let pendingSeekTime = 0;
  let pendingPlaybackRate = 1;
  let lastSyncAt = 0;

  const pipEl = document.createElement('div');
  pipEl.className = 'pip-window hidden';
  pipEl.innerHTML = `
    <div class="pip-header">
      <span class="pip-title">悬浮播放</span>
      <div class="pip-actions">
        <button type="button" class="pip-btn" data-act="mute" title="静音切换">静音</button>
        <button type="button" class="pip-btn" data-act="jump" title="跳回原应用">回到应用</button>
        <button type="button" class="pip-btn" data-act="close" title="关闭小窗">×</button>
      </div>
    </div>
    <div class="pip-video-wrap">
      <video class="pip-video" controls playsinline></video>
      <div class="pip-resize-handle" title="拖拽缩放小窗"></div>
    </div>
  `;

  if (containerEl) {
    containerEl.appendChild(pipEl);
  }

  const headerEl = pipEl.querySelector('.pip-header');
  const titleEl = pipEl.querySelector('.pip-title');
  const videoEl = pipEl.querySelector('.pip-video');
  const muteBtn = pipEl.querySelector('[data-act="mute"]');
  const jumpBtn = pipEl.querySelector('[data-act="jump"]');
  const closeBtn = pipEl.querySelector('[data-act="close"]');
  const resizeHandle = pipEl.querySelector('.pip-resize-handle');

  function getSnapshot(extra = {}) {
    return {
      active: Boolean(activeAppId),
      src: videoEl.getAttribute('src') || '',
      currentTime: Number.isFinite(videoEl.currentTime) ? videoEl.currentTime : 0,
      duration: Number.isFinite(videoEl.duration) ? videoEl.duration : 0,
      paused: Boolean(videoEl.paused),
      playbackRate: Number.isFinite(videoEl.playbackRate) ? videoEl.playbackRate : 1,
      muted: Boolean(localMuted || currentMasterMuted),
      localMuted: Boolean(localMuted),
      ...extra,
    };
  }

  function emitSync(force = false, extra = {}) {
    if (!activeAppId) return;
    const now = Date.now();
    if (!force && now - lastSyncAt < 800) return;
    lastSyncAt = now;
    onStateSync?.(activeAppId, getSnapshot(extra));
  }

  function applyVolume() {
    const effective = currentMasterMuted || localMuted ? 0 : clamp(currentMasterVolume, 0, 1);
    videoEl.volume = effective;
    videoEl.muted = effective === 0;
    muteBtn.dataset.muted = videoEl.muted ? 'true' : 'false';
    muteBtn.textContent = videoEl.muted ? '已静音' : '声音';
    muteBtn.setAttribute('aria-pressed', videoEl.muted ? 'true' : 'false');
  }

  function applyPendingPlaybackProps() {
    if (typeof pendingSeekTime === 'number' && Number.isFinite(pendingSeekTime) && pendingSeekTime > 0) {
      try {
        videoEl.currentTime = pendingSeekTime;
      } catch {
        // ignore if media not seekable yet
      }
      pendingSeekTime = 0;
    }
    if (typeof pendingPlaybackRate === 'number' && Number.isFinite(pendingPlaybackRate) && pendingPlaybackRate > 0) {
      try {
        videoEl.playbackRate = pendingPlaybackRate;
      } catch {
        // ignore
      }
    }
  }

  videoEl.addEventListener('loadedmetadata', () => {
    applyPendingPlaybackProps();
  });

  videoEl.addEventListener('play', () => emitSync(true));
  videoEl.addEventListener('pause', () => emitSync(true));
  videoEl.addEventListener('ended', () => emitSync(true, { ended: true }));
  videoEl.addEventListener('ratechange', () => emitSync(true));
  videoEl.addEventListener('timeupdate', () => emitSync(false));

  function clampToContainer() {
    if (!containerEl || pipEl.classList.contains('hidden')) return;
    const parentRect = containerEl.getBoundingClientRect();
    if (parentRect.width <= 0 || parentRect.height <= 0) return;
    const maxW = Math.max(170, parentRect.width - 16);
    const maxH = Math.max(120, parentRect.height - 48);
    if (pipEl.offsetWidth > maxW) pipEl.style.width = `${maxW}px`;
    if (pipEl.offsetHeight > maxH) pipEl.style.height = `${maxH}px`;
    if (pipEl.style.left && pipEl.style.left !== 'auto') {
      const curL = parseFloat(pipEl.style.left) || 0;
      const curT = parseFloat(pipEl.style.top) || 0;
      pipEl.style.left = `${clamp(curL, 0, Math.max(0, parentRect.width - pipEl.offsetWidth))}px`;
      pipEl.style.top = `${clamp(curT, 0, Math.max(0, parentRect.height - pipEl.offsetHeight))}px`;
    }
  }

  function close({ notify = true, reason = 'closed', revoked = false } = {}) {
    const snap = getSnapshot({ active: false, closed: true, reason, revoked: Boolean(revoked) });
    videoEl.pause();
    videoEl.removeAttribute('src');
    videoEl.load();
    pipEl.classList.add('hidden');
    const prevAppId = activeAppId;
    activeAppId = null;
    pendingSeekTime = 0;
    if (prevAppId && notify) {
      onClose?.(prevAppId, snap);
    }
    return snap;
  }

  function open({
    appId,
    src,
    title,
    currentTime = 0,
    playbackRate = 1,
    paused = false,
    effectiveVolume = 1,
    muted = false,
    mixerMuted = false,
  } = {}) {
    if (!src) return { opened: false };
    if (activeAppId && activeAppId !== appId) {
      close({ notify: true, reason: 'replaced' });
    }
    activeAppId = appId || null;
    localMuted = Boolean(muted);
    currentMasterMuted = Boolean(mixerMuted);
    currentMasterVolume = clamp(Number(effectiveVolume), 0, 1);
    pendingSeekTime = typeof currentTime === 'number' && Number.isFinite(currentTime) && currentTime > 0 ? currentTime : 0;
    pendingPlaybackRate = typeof playbackRate === 'number' && Number.isFinite(playbackRate) && playbackRate > 0 ? playbackRate : 1;

    titleEl.textContent = title || '悬浮视频';
    if (videoEl.getAttribute('src') !== src) {
      videoEl.src = src;
    } else if (videoEl.readyState >= 1) {
      applyPendingPlaybackProps();
    }
    applyVolume();
    pipEl.classList.remove('hidden');
    clampToContainer();
    if (paused) {
      videoEl.pause();
    } else {
      videoEl.play().catch(() => {});
    }
    emitSync(true);
    return { opened: true, appId: activeAppId };
  }

  function update(patch = {}, ownerAppId = null) {
    if (!activeAppId || (ownerAppId && activeAppId !== ownerAppId)) return { updated: false };
    const { src, title, currentTime, playbackRate, paused, muted } = patch || {};
    if (typeof title === 'string' && title) {
      titleEl.textContent = title;
    }
    if (typeof muted === 'boolean') {
      localMuted = muted;
      applyVolume();
    }
    if (typeof playbackRate === 'number' && Number.isFinite(playbackRate) && playbackRate > 0) {
      pendingPlaybackRate = playbackRate;
      if (videoEl.readyState >= 1) {
        try {
          videoEl.playbackRate = playbackRate;
        } catch {
          // ignore
        }
      }
    }
    if (typeof src === 'string' && src && videoEl.getAttribute('src') !== src) {
      pendingSeekTime = typeof currentTime === 'number' && Number.isFinite(currentTime) && currentTime > 0 ? currentTime : 0;
      videoEl.src = src;
    } else if (typeof currentTime === 'number' && Number.isFinite(currentTime) && currentTime >= 0) {
      if (videoEl.readyState >= 1) {
        videoEl.currentTime = currentTime;
      } else {
        pendingSeekTime = currentTime;
      }
    }
    if (paused === true) {
      videoEl.pause();
    } else if (paused === false) {
      videoEl.play().catch(() => {});
    }
    emitSync(true);
    return { updated: true };
  }

  function setVolume(effectiveVolume, mixerMuted = false) {
    currentMasterVolume = clamp(Number(effectiveVolume), 0, 1);
    currentMasterMuted = Boolean(mixerMuted);
    applyVolume();
  }

  muteBtn.addEventListener('click', () => {
    localMuted = !localMuted;
    applyVolume();
    emitSync(true);
  });

  jumpBtn.addEventListener('click', () => {
    if (!activeAppId) return;
    const targetAppId = activeAppId;
    const snap = close({ notify: false, reason: 'jump' });
    onJumpToApp?.(targetAppId, snap);
  });

  closeBtn.addEventListener('click', () => close({ notify: true, reason: 'closed' }));

  // 拖动定位
  headerEl.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return;
    e.preventDefault();
    const startX = e.clientX;
    const startY = e.clientY;
    const parentRect = (containerEl || pipEl.parentElement).getBoundingClientRect();
    const rect = pipEl.getBoundingClientRect();
    const startLeft = rect.left - parentRect.left;
    const startTop = rect.top - parentRect.top;

    pipEl.style.right = 'auto';
    pipEl.style.bottom = 'auto';
    pipEl.style.left = `${startLeft}px`;
    pipEl.style.top = `${startTop}px`;

    const onMove = (ev) => {
      const maxL = Math.max(0, parentRect.width - pipEl.offsetWidth);
      const maxT = Math.max(0, parentRect.height - pipEl.offsetHeight);
      const nextL = clamp(startLeft + (ev.clientX - startX), 0, maxL);
      const nextT = clamp(startTop + (ev.clientY - startY), 0, maxT);
      pipEl.style.left = `${nextL}px`;
      pipEl.style.top = `${nextT}px`;
    };

    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  });

  // 右下角缩放
  resizeHandle.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startY = e.clientY;
    const startW = pipEl.offsetWidth;
    const startH = pipEl.offsetHeight;
    const parentRect = (containerEl || pipEl.parentElement).getBoundingClientRect();

    const onMove = (ev) => {
      const nextW = clamp(startW + (ev.clientX - startX), 170, Math.max(220, parentRect.width - 20));
      const nextH = clamp(startH + (ev.clientY - startY), 120, Math.max(180, parentRect.height - 60));
      pipEl.style.width = `${nextW}px`;
      pipEl.style.height = `${nextH}px`;
    };

    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  });

  return {
    open,
    update,
    close,
    setVolume,
    clampToContainer,
    getActiveAppId() {
      return activeAppId;
    },
  };
}
