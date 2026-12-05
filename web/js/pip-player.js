/**
 * 视频悬浮小窗（PiP）：支持拖动位置、缩放大小、静音、跳回原应用与关闭。
 */

function clamp(val, min, max) {
  return Math.min(max, Math.max(min, val));
}

export function createPipPlayer({ containerEl, onJumpToApp, onClose } = {}) {
  let activeAppId = null;
  let localMuted = false;
  let currentMasterVolume = 1;
  let currentMasterMuted = false;

  const pipEl = document.createElement('div');
  pipEl.className = 'pip-window hidden';
  pipEl.innerHTML = `
    <div class="pip-header">
      <span class="pip-title">悬浮播放</span>
      <div class="pip-actions">
        <button type="button" class="pip-btn" data-act="mute" title="静音切换">🔊</button>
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

  function applyVolume() {
    const effective = currentMasterMuted || localMuted ? 0 : clamp(currentMasterVolume, 0, 1);
    videoEl.volume = effective;
    videoEl.muted = effective === 0;
    muteBtn.textContent = videoEl.muted ? '🔇' : '🔊';
  }

  function close() {
    videoEl.pause();
    videoEl.removeAttribute('src');
    videoEl.load();
    pipEl.classList.add('hidden');
    const prevAppId = activeAppId;
    activeAppId = null;
    if (prevAppId) {
      onClose?.(prevAppId);
    }
  }

  function open({ appId, src, title, currentTime = 0, effectiveVolume = 1, muted = false } = {}) {
    if (!src) return { opened: false };
    activeAppId = appId || null;
    localMuted = Boolean(muted);
    currentMasterVolume = clamp(Number(effectiveVolume), 0, 1);
    titleEl.textContent = title || '悬浮视频';
    videoEl.src = src;
    if (typeof currentTime === 'number' && Number.isFinite(currentTime) && currentTime > 0) {
      videoEl.currentTime = currentTime;
    }
    applyVolume();
    pipEl.classList.remove('hidden');
    videoEl.play().catch(() => {});
    return { opened: true, appId: activeAppId };
  }

  function setVolume(effectiveVolume, muted = false) {
    currentMasterVolume = clamp(Number(effectiveVolume), 0, 1);
    currentMasterMuted = Boolean(muted);
    applyVolume();
  }

  muteBtn.addEventListener('click', () => {
    localMuted = !localMuted;
    applyVolume();
  });

  jumpBtn.addEventListener('click', () => {
    if (activeAppId) {
      onJumpToApp?.(activeAppId, { currentTime: videoEl.currentTime || 0 });
    }
  });

  closeBtn.addEventListener('click', close);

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
    close,
    setVolume,
    getActiveAppId() {
      return activeAppId;
    },
  };
}
