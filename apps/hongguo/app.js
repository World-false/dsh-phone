// 红果短剧 · 主逻辑（接入 window.PhoneSDK 与本地托管片源服务）
(() => {
  'use strict';

  const UI = window.DshHongguoUI;
  const sdk = window.PhoneSDK;
  const { el, icon, clearChildren, formatTime } = UI;

  const PAGE_SIZE = 12;
  const CHUNK_SIZE = 50;
  const HISTORY_MAX = 40;
  const END_MARGIN_SEC = 5;
  const SAVE_INTERVAL_MS = 5000;
  const AGENT_POLL_MS = 2500;
  const STORAGE_KEY = 'hongguo_state_v1';
  const RATES = [1, 1.25, 1.5, 2, 0.75];

  const DICT = {
    zh: {
      appTitle: '红果',
      sourceHongguo: '红果',
      sourceHghub: '备用',
      searchPlaceholder: '搜剧名…',
      refresh: '换一批',
      history: '观看历史',
      clearHistory: '清空',
      emptyHistory: '还没有看剧记录',
      episodesCount: (n) => `${n} 集`,
      episodeLabel: (n) => `第 ${n} 集`,
      episodeProgress: (n, total) => `第 ${n} / ${total} 集`,
      loadingFeed: '正在加载短剧…',
      loadingSearch: '正在搜索…',
      loadingEpisodes: '正在获取分集…',
      loadingVideo: '正在加载并解密视频…',
      noResults: '没有找到相关短剧',
      emptyEpisodes: '这部剧暂时没有可播放的分集',
      retry: '重试',
      grantBackend: '授权并开启红果服务',
      back: '返回',
      episodes: '选集',
      nextEp: '下一集',
      mute: '静音',
      unmute: '取消静音',
      pip: '画中画',
      fullscreen: '全屏',
      aiRunning: '助手忙碌中',
      aiPausedTitle: '助手已完成回复，已自动暂停',
      resumePlay: '继续看',
      resumedAt: (t) => `从 ${t} 继续播放`,
      switchedSource: (name) => `已切换到「${name}」片源`,
      hostDenied: '需要先授权“运行应用自带本地后台服务”权限，才能加载在线短剧与视频流。',
      hostSilentDenied: '本地后台权限已被设为拒绝且关闭继续弹窗，请点小手机底部“设置 → 红果”打开。',
      noSdk: '请在 DSH 小手机中打开红果',
      videoError: '视频加载失败，点重试再试一次',
      close: '关闭',
    },
    en: {
      appTitle: 'Hongguo',
      sourceHongguo: 'Main',
      sourceHghub: 'Alt',
      searchPlaceholder: 'Search dramas…',
      refresh: 'Shuffle',
      history: 'History',
      clearHistory: 'Clear',
      emptyHistory: 'No watch history yet',
      episodesCount: (n) => `${n} eps`,
      episodeLabel: (n) => `Ep ${n}`,
      episodeProgress: (n, total) => `Ep ${n} / ${total}`,
      loadingFeed: 'Loading dramas…',
      loadingSearch: 'Searching…',
      loadingEpisodes: 'Loading episodes…',
      loadingVideo: 'Preparing video…',
      noResults: 'No matching dramas',
      emptyEpisodes: 'No playable episodes',
      retry: 'Retry',
      grantBackend: 'Enable drama backend',
      back: 'Back',
      episodes: 'Episodes',
      nextEp: 'Next',
      mute: 'Mute',
      unmute: 'Unmute',
      pip: 'PiP',
      fullscreen: 'Fullscreen',
      aiRunning: 'AI working',
      aiPausedTitle: 'Assistant replied, paused',
      resumePlay: 'Resume',
      resumedAt: (t) => `Resumed at ${t}`,
      switchedSource: (name) => `Switched to ${name}`,
      hostDenied: 'Please allow local backend permission to load dramas and video streams.',
      hostSilentDenied: 'Local backend permission is denied. Enable it in Phone Settings.',
      noSdk: 'Please open Hongguo inside DSH Phone.',
      videoError: 'Playback failed. Tap retry.',
      close: 'Close',
    },
  };

  const state = {
    locale: 'zh',
    theme: 'light',
    view: 'list',
    source: 'hongguo',
    feedStatus: 'idle',
    feedNeedsAuth: false,
    feedItems: [],
    feedError: '',
    feedPage: 0,
    query: '',
    searchStatus: 'idle',
    searchItems: [],
    searchCursor: '',
    searchHasMore: false,
    searchError: '',
    showHistory: false,
    showEpisodes: false,
    series: null,
    episodesStatus: 'idle',
    episodes: [],
    episodesError: '',
    chunk: 0,
    currentEp: null,
    playStatus: 'idle',
    playError: '',
    sources: [],
    quality: '',
    rate: 1,
    muted: false,
    playing: false,
    duration: 0,
    currentTime: 0,
    controlsIdle: false,
    aiRunning: false,
    pausedByFinish: false,
    toast: '',
    lastWidth: typeof window !== 'undefined' ? window.innerWidth : 280,
    storageData: { version: 1, source: 'hongguo', rate: 1, history: { hongguo: [], hghub: [] } },
  };

  const root = document.getElementById('app');
  if (!sdk) {
    clearChildren(root);
    root.appendChild(el('div', { class: 'hg-center-note', text: DICT.zh.noSdk }));
    return;
  }

  let t = DICT.zh;
  let searchTimer = 0;
  let toastTimer = 0;
  let idleTimer = 0;
  let agentTimer = 0;
  let saveTimer = 0;
  let lastSavedAt = 0;
  let resumeTargetSec = 0;
  let resumeShouldAnnounce = false;
  let prefetchedEpisodeKey = '';
  let wasAgentRunning = false;
  let activePlayToken = 0;
  let activeSeriesToken = 0;
  let activeSearchToken = 0;

  const video = el('video', { class: 'hg-video', playsinline: 'true', preload: 'metadata' });
  try {
    sdk.audio?.bindMediaElement?.(video);
  } catch {
    // 忽略绑定失败
  }

  let stageRef = null;
  let fillRef = null;
  let timeRef = null;
  let scrubberRef = null;
  let playBtnRef = null;
  let muteBtnRef = null;
  let noticeHostRef = null;
  let aiBadgeRef = null;
  let toastRef = null;
  let stageMsgRef = null;
  let controlsRef = null;

  function applyTheme(theme) {
    const mode = theme === 'dark' ? 'dark' : 'light';
    state.theme = mode;
    document.documentElement.setAttribute('data-theme', mode);
  }

  function applyLocale(lang) {
    const isEn = typeof lang === 'string' && lang.toLowerCase().startsWith('en');
    state.locale = isEn ? 'en' : 'zh';
    t = DICT[state.locale] || DICT.zh;
  }

  function showToast(text) {
    state.toast = text;
    window.clearTimeout(toastTimer);
    renderToast();
    if (text) {
      toastTimer = window.setTimeout(() => {
        state.toast = '';
        renderToast();
      }, 2400);
    }
  }

  function renderToast() {
    if (!toastRef) return;
    toastRef.hidden = !state.toast;
    toastRef.textContent = state.toast;
  }

  function historyList(source = state.source) {
    const map = state.storageData.history || {};
    return Array.isArray(map[source]) ? map[source] : [];
  }

  function setHistoryList(list, source = state.source) {
    if (!state.storageData.history) state.storageData.history = { hongguo: [], hghub: [] };
    state.storageData.history[source] = list.slice(0, HISTORY_MAX);
  }

  function flushStorage() {
    window.clearTimeout(saveTimer);
    saveTimer = 0;
    sdk.storage?.set?.(STORAGE_KEY, state.storageData).catch(() => {});
  }

  function scheduleStorageFlush() {
    if (saveTimer !== 0) return;
    saveTimer = window.setTimeout(flushStorage, 500);
  }

  function saveProgress(series, ep, seconds, forceWrite) {
    if (!series || !series.id) return;
    const list = historyList(state.source).filter((row) => String(row.seriesId) !== String(series.id));
    list.unshift({
      seriesId: String(series.id),
      title: series.title || String(series.id),
      cover: series.cover || '',
      episodes: series.episodes || 0,
      episodeId: ep ? String(ep.id) : '',
      number: ep ? Number(ep.number || 1) : 1,
      position: Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0,
      updatedAt: Date.now(),
    });
    setHistoryList(list, state.source);
    if (forceWrite) flushStorage();
    else scheduleStorageFlush();
  }

  async function callBackend(method, params) {
    const resp = await sdk.backend.fetch('/api', {
      method: 'POST',
      body: { method, params: params || {} },
    });
    const payload = resp?.data;
    if (!payload || payload.ok !== true) {
      throw new Error((payload && payload.error) || '后端片源调用失败');
    }
    return payload.data;
  }

  function isAuthError(err) {
    return (
      err?.code === 'PERMISSION_DENIED' ||
      err?.code === 'PERMISSION_REQUIRED' ||
      err?.code === 'USER_REJECTED_SILENT'
    );
  }

  function createPoster(coverUrl, title, epCount) {
    const box = el('div', { class: 'hg-poster' });
    const fallback = el('div', { class: 'hg-poster-fallback' }, [
      icon('film', 22),
      el('span', { text: title || '' }),
    ]);
    box.appendChild(fallback);
    if (coverUrl) {
      const img = el('img', { src: coverUrl, alt: title || '' });
      img.addEventListener('load', () => {
        fallback.hidden = true;
      });
      img.addEventListener('error', () => {
        img.hidden = true;
        fallback.hidden = false;
      });
      box.appendChild(img);
    }
    if (epCount > 0) {
      box.appendChild(el('span', { class: 'hg-ep-tag', text: t.episodesCount(epCount) }));
    }
    return box;
  }

  async function loadFeed(force = false) {
    state.feedStatus = 'loading';
    state.feedNeedsAuth = false;
    state.feedError = '';
    render();
    try {
      const data = await callBackend('feed', { source: state.source, force });
      state.feedItems = Array.isArray(data.items) ? data.items : [];
      state.feedStatus = 'ready';
    } catch (error) {
      state.feedStatus = 'error';
      if (isAuthError(error)) {
        state.feedNeedsAuth = true;
        state.feedError = error?.code === 'USER_REJECTED_SILENT' ? t.hostSilentDenied : t.hostDenied;
      } else {
        state.feedError = error && error.message ? error.message : String(error);
      }
    }
    render();
  }

  async function runSearch(keyword, append = false) {
    const token = ++activeSearchToken;
    if (!append) {
      state.searchStatus = 'loading';
      state.searchItems = [];
      state.searchCursor = '';
      state.searchHasMore = false;
      state.searchError = '';
      render();
    }
    try {
      const cursor = append ? state.searchCursor : '';
      const data = await callBackend('search', { q: keyword, cursor, source: state.source });
      if (token !== activeSearchToken) return;
      const incoming = Array.isArray(data.items) ? data.items : [];
      if (append) {
        const seen = new Set(state.searchItems.map((one) => String(one.id)));
        for (const item of incoming) {
          if (item && item.id && !seen.has(String(item.id))) {
            seen.add(String(item.id));
            state.searchItems.push(item);
          }
        }
      } else {
        state.searchItems = incoming;
      }
      state.searchCursor = data.cursor || '';
      state.searchHasMore = Boolean(data.hasMore && state.searchCursor);
      state.searchStatus = 'ready';
    } catch (error) {
      if (token !== activeSearchToken) return;
      state.searchStatus = 'error';
      state.searchError = isAuthError(error) ? t.hostDenied : error?.message || String(error);
    }
    render();
  }

  function handleNextBatch() {
    const keyword = state.query.trim();
    if (keyword) {
      if (state.searchHasMore) void runSearch(keyword, true);
      else void runSearch(keyword, false);
      return;
    }
    const pages = Math.max(1, Math.ceil(state.feedItems.length / PAGE_SIZE));
    if (state.feedPage + 1 < pages) {
      state.feedPage += 1;
      render();
    } else {
      state.feedPage = 0;
      void loadFeed(true);
    }
  }

  function toggleSource() {
    stopVideoElement();
    state.source = state.source === 'hghub' ? 'hongguo' : 'hghub';
    state.storageData.source = state.source;
    scheduleStorageFlush();
    state.feedPage = 0;
    state.query = '';
    state.showHistory = false;
    state.searchItems = [];
    state.searchStatus = 'idle';
    const label = state.source === 'hghub' ? t.sourceHghub : t.sourceHongguo;
    showToast(t.switchedSource(label));
    void loadFeed(false);
  }

  function stopVideoElement() {
    try {
      video.pause();
      video.removeAttribute('src');
      video.load();
    } catch {
      // 忽略空视频停止异常
    }
    state.playing = false;
    state.currentTime = 0;
    state.duration = 0;
    syncAgentPolling();
  }

  async function openSeries(item) {
    const token = ++activeSeriesToken;
    state.view = 'player';
    state.series = item;
    state.showHistory = false;
    state.showEpisodes = false;
    state.episodesStatus = 'loading';
    state.episodes = [];
    state.episodesError = '';
    state.currentEp = null;
    state.playStatus = 'idle';
    state.playError = '';
    state.pausedByFinish = false;
    stopVideoElement();
    render();

    try {
      const data = await callBackend('series', { id: item.id, source: state.source });
      if (token !== activeSeriesToken) return;
      if (data.series) state.series = { ...item, ...data.series };
      state.episodes = Array.isArray(data.episodes) ? data.episodes : [];
      state.episodesStatus = 'ready';
      const saved = historyList(state.source).find((row) => String(row.seriesId) === String(item.id));
      const matched = saved ? state.episodes.find((ep) => String(ep.id) === String(saved.episodeId)) : null;
      const target = matched || state.episodes[0];
      if (target) {
        const idx = state.episodes.findIndex((ep) => String(ep.id) === String(target.id));
        state.chunk = idx >= 0 ? Math.floor(idx / CHUNK_SIZE) : 0;
        const resumeAt = matched && saved ? Number(saved.position) || 0 : 0;
        void playEpisode(target, resumeAt);
      } else {
        render();
      }
    } catch (error) {
      if (token !== activeSeriesToken) return;
      state.episodesStatus = 'error';
      state.episodesError = error?.message || String(error);
      render();
    }
  }

  async function playEpisode(ep, resumeAt = 0) {
    const token = ++activePlayToken;
    state.currentEp = ep;
    const idx = state.episodes.findIndex((one) => String(one.id) === String(ep.id));
    if (idx >= 0) state.chunk = Math.floor(idx / CHUNK_SIZE);
    state.playStatus = 'loading';
    state.playError = '';
    state.sources = [];
    state.quality = '';
    state.pausedByFinish = false;
    resumeTargetSec = resumeAt > 0 ? resumeAt : 0;
    resumeShouldAnnounce = resumeTargetSec >= 2;
    prefetchedEpisodeKey = '';
    lastSavedAt = 0;
    saveProgress(state.series, ep, resumeTargetSec, true);
    sdk.ui?.setTitle?.(`红果 · ${state.series?.title || ''} 第${ep.number || 1}集`).catch(() => {});
    render();

    try {
      const data = await callBackend('play', {
        episode: ep.id,
        series: state.series ? state.series.id : undefined,
        source: state.source,
      });
      if (token !== activePlayToken) return;
      const sources = Array.isArray(data.sources) ? data.sources : [];
      if (sources.length === 0) throw new Error('没有可播放的视频地址');
      state.sources = sources;
      state.quality = sources[0].definition || '';
      attachActiveSource();
    } catch (error) {
      if (token !== activePlayToken) return;
      state.playStatus = 'error';
      state.playError = error?.message || String(error);
      renderStageOverlay();
    }
  }

  function attachActiveSource() {
    const chosen = state.sources.find((one) => one.definition === state.quality) || state.sources[0];
    if (!chosen) return;
    state.playStatus = 'loading';
    renderStageOverlay();
    video.muted = state.muted;
    video.playbackRate = state.rate;
    video.src = chosen.url;
    video.load();
    video.play().catch(() => {
      state.playStatus = 'ready';
      renderStageOverlay();
    });
  }

  function nextEpisodeObj() {
    if (!state.currentEp) return null;
    const idx = state.episodes.findIndex((one) => String(one.id) === String(state.currentEp.id));
    return idx >= 0 && idx + 1 < state.episodes.length ? state.episodes[idx + 1] : null;
  }

  function maybePrefetchNext() {
    if (!state.playing || !state.currentEp || !state.duration) return;
    const threshold = Math.min(10, state.duration * 0.3);
    if (state.currentTime < threshold) return;
    const nextEp = nextEpisodeObj();
    if (!nextEp) return;
    const key = `${state.source}:${nextEp.id}`;
    if (prefetchedEpisodeKey === key) return;
    prefetchedEpisodeKey = key;
    callBackend('play', {
      episode: nextEp.id,
      series: state.series ? state.series.id : undefined,
      source: state.source,
    }).catch(() => {});
  }

  function togglePlay() {
    if (video.paused) {
      state.pausedByFinish = false;
      renderNotice();
      video.play().catch((err) => {
        showToast(err?.message || t.videoError);
      });
    } else {
      video.pause();
    }
    bumpControls();
  }

  function cycleQuality() {
    if (state.sources.length <= 1) return;
    const idx = state.sources.findIndex((one) => one.definition === state.quality);
    const next = state.sources[(idx + 1) % state.sources.length];
    if (!next) return;
    state.quality = next.definition || '';
    resumeTargetSec = Number.isFinite(video.currentTime) ? video.currentTime : 0;
    resumeShouldAnnounce = false;
    attachActiveSource();
    render();
  }

  function cycleSpeed() {
    const idx = RATES.indexOf(state.rate);
    state.rate = RATES[(idx + 1) % RATES.length];
    state.storageData.rate = state.rate;
    video.playbackRate = state.rate;
    scheduleStorageFlush();
    render();
  }

  function toggleMute() {
    state.muted = !state.muted;
    video.muted = state.muted;
    if (muteBtnRef) {
      clearChildren(muteBtnRef);
      muteBtnRef.appendChild(icon(state.muted ? 'mute' : 'volume', 14));
    }
  }

  function togglePip() {
    if (video.src && sdk.ui?.openPipVideo) {
      sdk.ui
        .openPipVideo({
          src: video.src,
          title: state.series?.title || '红果',
          currentTime: video.currentTime || 0,
        })
        .catch(() => {
          if (document.pictureInPictureEnabled) {
            video.requestPictureInPicture().catch(() => {});
          }
        });
      return;
    }
    if (!document.pictureInPictureEnabled) return;
    if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {});
    else video.requestPictureInPicture().catch(() => {});
  }

  function toggleFullscreen() {
    if (!stageRef) return;
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else if (stageRef.requestFullscreen) stageRef.requestFullscreen().catch(() => {});
    sdk.ui?.setFullscreen?.(!document.fullscreenElement).catch(() => {});
  }

  function bumpControls() {
    state.controlsIdle = false;
    if (controlsRef) controlsRef.dataset.idle = 'false';
    window.clearTimeout(idleTimer);
    if (!video.paused) {
      idleTimer = window.setTimeout(() => {
        if (!video.paused && controlsRef) {
          state.controlsIdle = true;
          controlsRef.dataset.idle = 'true';
        }
      }, 3000);
    }
  }

  function handleAssistantBusyChange(nowRunning) {
    if (wasAgentRunning && !nowRunning && !video.paused) {
      video.pause();
      state.pausedByFinish = true;
      renderNotice();
    }
    wasAgentRunning = nowRunning;
    if (state.aiRunning !== nowRunning) {
      state.aiRunning = nowRunning;
      renderAiBadge();
    }
  }

  async function checkAgentRunning() {
    if (!sdk.dsh?.getAssistantStatus) return;
    try {
      const data = await sdk.dsh.getAssistantStatus();
      handleAssistantBusyChange(Boolean(data?.busy));
    } catch {
      // 未开启 dsh.readStatus 时静默跳过
    }
  }

  function syncAgentPolling() {
    const shouldPoll = state.view === 'player' && !video.paused;
    if (shouldPoll && agentTimer === 0) {
      void checkAgentRunning();
      agentTimer = window.setInterval(checkAgentRunning, AGENT_POLL_MS);
    } else if (!shouldPoll && agentTimer !== 0) {
      window.clearInterval(agentTimer);
      agentTimer = 0;
    }
  }

  video.addEventListener('click', togglePlay);
  video.addEventListener('loadedmetadata', () => {
    state.duration = Number.isFinite(video.duration) ? video.duration : 0;
    state.playStatus = 'ready';
    video.playbackRate = state.rate;
    if (resumeTargetSec > 0 && (!state.duration || resumeTargetSec < state.duration - END_MARGIN_SEC)) {
      try {
        video.currentTime = resumeTargetSec;
      } catch {
        // 忽略尚未可跳转时的错误
      }
      if (resumeShouldAnnounce) showToast(t.resumedAt(formatTime(resumeTargetSec)));
    }
    resumeTargetSec = 0;
    resumeShouldAnnounce = false;
    renderStageOverlay();
    updateProgressUi();
  });

  video.addEventListener('play', () => {
    state.playing = true;
    state.playStatus = 'ready';
    syncPlayButton();
    renderStageOverlay();
    bumpControls();
    syncAgentPolling();
  });

  video.addEventListener('pause', () => {
    state.playing = false;
    syncPlayButton();
    bumpControls();
    if (state.series && state.currentEp) saveProgress(state.series, state.currentEp, video.currentTime, true);
    syncAgentPolling();
  });

  video.addEventListener('timeupdate', () => {
    state.currentTime = Number.isFinite(video.currentTime) ? video.currentTime : 0;
    state.duration = Number.isFinite(video.duration) ? video.duration : state.duration;
    updateProgressUi();
    maybePrefetchNext();
    if (state.series && state.currentEp && Date.now() - lastSavedAt >= SAVE_INTERVAL_MS) {
      lastSavedAt = Date.now();
      saveProgress(state.series, state.currentEp, state.currentTime, false);
    }
  });

  video.addEventListener('ended', () => {
    state.playing = false;
    if (state.series && state.currentEp) saveProgress(state.series, state.currentEp, state.duration || 0, true);
    const nextEp = nextEpisodeObj();
    if (nextEp) void playEpisode(nextEp, 0);
    else {
      syncPlayButton();
      syncAgentPolling();
    }
  });

  video.addEventListener('error', () => {
    if (!video.getAttribute('src')) return;
    state.playing = false;
    state.playStatus = 'error';
    state.playError = t.videoError;
    renderStageOverlay();
    syncAgentPolling();
  });

  function updateProgressUi() {
    if (fillRef) {
      const ratio = state.duration > 0 ? Math.min(100, Math.max(0, (state.currentTime / state.duration) * 100)) : 0;
      fillRef.style.width = `${ratio.toFixed(2)}%`;
    }
    if (timeRef) timeRef.textContent = `${formatTime(state.currentTime)} / ${formatTime(state.duration)}`;
  }

  function syncPlayButton() {
    if (!playBtnRef) return;
    clearChildren(playBtnRef);
    playBtnRef.appendChild(icon(state.playing ? 'pause' : 'play', 16));
  }

  function renderAiBadge() {
    if (!aiBadgeRef) return;
    aiBadgeRef.hidden = !state.aiRunning;
  }

  function renderNotice() {
    if (!noticeHostRef) return;
    clearChildren(noticeHostRef);
    if (!state.pausedByFinish) {
      noticeHostRef.hidden = true;
      return;
    }
    noticeHostRef.hidden = false;
    noticeHostRef.appendChild(el('span', { text: t.aiPausedTitle }));
    noticeHostRef.appendChild(
      el('div', { class: 'hg-notice-actions' }, [
        el('button', {
          type: 'button',
          class: 'hg-notice-btn',
          text: t.resumePlay,
          onClick: () => {
            state.pausedByFinish = false;
            renderNotice();
            togglePlay();
          },
        }),
        el('button', {
          type: 'button',
          class: 'hg-ctrl-btn',
          onClick: () => {
            state.pausedByFinish = false;
            renderNotice();
          },
        }, icon('close', 13)),
      ]),
    );
  }

  function renderStageOverlay() {
    if (!stageMsgRef) return;
    clearChildren(stageMsgRef);
    if (state.playStatus === 'loading') {
      stageMsgRef.hidden = false;
      stageMsgRef.appendChild(el('span', { text: t.loadingVideo }));
    } else if (state.playStatus === 'error') {
      stageMsgRef.hidden = false;
      stageMsgRef.appendChild(el('span', { text: state.playError || t.videoError }));
      stageMsgRef.appendChild(
        el('button', {
          type: 'button',
          class: 'hg-btn hg-btn-primary',
          text: t.retry,
          onClick: () => state.currentEp && void playEpisode(state.currentEp, state.currentTime),
        }),
      );
    } else {
      stageMsgRef.hidden = true;
    }
  }

  function renderListView() {
    const keyword = state.query.trim();
    const form = el(
      'form',
      {
        class: 'hg-search-form',
        onSubmit: (event) => {
          event.preventDefault();
          window.clearTimeout(searchTimer);
          if (state.query.trim()) void runSearch(state.query.trim(), false);
        },
      },
      [
        el('input', {
          class: 'hg-search-input',
          type: 'search',
          value: state.query,
          placeholder: t.searchPlaceholder,
          onInput: (event) => {
            state.query = event.target.value;
            window.clearTimeout(searchTimer);
            const next = state.query.trim();
            if (!next) {
              state.searchStatus = 'idle';
              state.searchItems = [];
              renderBodyOnly();
              return;
            }
            searchTimer = window.setTimeout(() => void runSearch(next, false), 420);
          },
        }),
        keyword
          ? el('button', {
              type: 'button',
              class: 'hg-search-clear',
              onClick: () => {
                state.query = '';
                state.searchStatus = 'idle';
                state.searchItems = [];
                render();
              },
            }, icon('close', 12))
          : null,
      ],
    );

    const historyCount = historyList(state.source).length;
    const head = el('div', { class: 'hg-head' }, [
      el('button', {
        type: 'button',
        class: 'hg-source-btn',
        dataset: { source: state.source },
        onClick: toggleSource,
      }, [
        el('span', { class: 'hg-source-dot' }),
        el('span', { text: state.source === 'hghub' ? t.sourceHghub : t.sourceHongguo }),
      ]),
      form,
      el('button', {
        type: 'button',
        class: 'hg-icon-btn',
        title: t.refresh,
        onClick: handleNextBatch,
      }, icon('refresh', 16)),
      el('button', {
        type: 'button',
        class: 'hg-icon-btn',
        title: t.history,
        onClick: () => {
          state.showHistory = !state.showHistory;
          render();
        },
      }, [
        icon('history', 16),
        historyCount > 0 ? el('span', { class: 'hg-count-dot', text: String(historyCount) }) : null,
      ]),
    ]);

    const body = el('div', { class: 'hg-view', id: 'hg-list-body' });
    fillListBody(body);

    const container = el('div', { class: 'hg-view' }, [head, body]);
    if (state.showHistory) container.appendChild(renderHistorySheet());
    return container;
  }

  function fillListBody(body) {
    clearChildren(body);
    const keyword = state.query.trim();
    if (keyword) {
      if (state.searchStatus === 'loading' && state.searchItems.length === 0) {
        body.appendChild(el('div', { class: 'hg-center-note', text: t.loadingSearch }));
        return;
      }
      if (state.searchStatus === 'error') {
        body.appendChild(el('div', { class: 'hg-center-note' }, [
          el('span', { text: state.searchError }),
          el('button', { type: 'button', class: 'hg-btn', text: t.retry, onClick: () => void runSearch(keyword, false) }),
        ]));
        return;
      }
      if (state.searchItems.length === 0) {
        body.appendChild(el('div', { class: 'hg-center-note', text: t.noResults }));
        return;
      }
      const grid = el('div', { class: 'hg-grid' }, state.searchItems.map((item) =>
        el('button', { type: 'button', class: 'hg-card', onClick: () => void openSeries(item) }, [
          createPoster(item.cover, item.title, item.episodes),
          el('span', { class: 'hg-card-title', text: item.title || item.id }),
        ]),
      ));
      body.appendChild(el('div', { class: 'hg-scroll' }, [grid]));
      return;
    }

    if (state.feedStatus === 'loading' && state.feedItems.length === 0) {
      body.appendChild(el('div', { class: 'hg-center-note', text: t.loadingFeed }));
      return;
    }
    if (state.feedStatus === 'error' && state.feedItems.length === 0) {
      body.appendChild(el('div', { class: 'hg-center-note' }, [
        el('span', { text: state.feedError }),
        el('button', {
          type: 'button',
          class: state.feedNeedsAuth ? 'hg-btn hg-btn-primary' : 'hg-btn',
          text: state.feedNeedsAuth ? t.grantBackend : t.retry,
          onClick: () => void loadFeed(true),
        }),
      ]));
      return;
    }
    const start = state.feedPage * PAGE_SIZE;
    const slice = state.feedItems.slice(start, start + PAGE_SIZE);
    const grid = el('div', { class: 'hg-grid' }, slice.map((item) =>
      el('button', { type: 'button', class: 'hg-card', onClick: () => void openSeries(item) }, [
        createPoster(item.cover, item.title, item.episodes),
        el('span', { class: 'hg-card-title', text: item.title || item.id }),
      ]),
    ));
    body.appendChild(el('div', { class: 'hg-scroll' }, [grid]));
  }

  function renderBodyOnly() {
    const body = document.getElementById('hg-list-body');
    if (body) fillListBody(body);
  }

  function renderHistorySheet() {
    const items = historyList(state.source);
    const body = el('div', { class: 'hg-sheet-body' });
    if (items.length === 0) {
      body.appendChild(el('div', { class: 'hg-center-note', text: t.emptyHistory }));
    } else {
      for (const row of items) {
        const thumb = el('div', { class: 'hg-history-thumb' });
        if (row.cover) thumb.appendChild(el('img', { src: row.cover, alt: row.title || '' }));
        body.appendChild(
          el('div', {
            class: 'hg-history-row',
            onClick: () => void openSeries({ id: row.seriesId, title: row.title, cover: row.cover, episodes: row.episodes }),
          }, [
            thumb,
            el('div', { class: 'hg-history-info' }, [
              el('div', { class: 'hg-history-title', text: row.title }),
              el('div', { class: 'hg-history-meta', text: `${t.episodeLabel(row.number || 1)} · ${formatTime(row.position || 0)}` }),
            ]),
            el('button', {
              type: 'button',
              class: 'hg-icon-btn',
              onClick: (event) => {
                event.stopPropagation();
                setHistoryList(historyList(state.source).filter((one) => one.seriesId !== row.seriesId), state.source);
                flushStorage();
                render();
              },
            }, icon('trash', 14)),
          ]),
        );
      }
    }
    return el('div', { class: 'hg-sheet' }, [
      el('div', { class: 'hg-sheet-head' }, [
        el('span', { class: 'hg-sheet-title', text: t.history }),
        el('div', { class: 'hg-notice-actions' }, [
          items.length > 0
            ? el('button', {
                type: 'button',
                class: 'hg-btn',
                text: t.clearHistory,
                onClick: () => {
                  setHistoryList([], state.source);
                  flushStorage();
                  render();
                },
              })
            : null,
          el('button', {
            type: 'button',
            class: 'hg-icon-btn',
            onClick: () => {
              state.showHistory = false;
              render();
            },
          }, icon('close', 16)),
        ]),
      ]),
      body,
    ]);
  }

  function renderEpisodeSheet() {
    const total = state.episodes.length;
    const chunkCount = Math.ceil(total / CHUNK_SIZE);
    const activeChunk = Math.min(state.chunk, Math.max(0, chunkCount - 1));
    const slice = state.episodes.slice(activeChunk * CHUNK_SIZE, (activeChunk + 1) * CHUNK_SIZE);

    const body = el('div', { class: 'hg-sheet-body' });
    if (state.episodesStatus === 'loading') {
      body.appendChild(el('div', { class: 'hg-center-note', text: t.loadingEpisodes }));
    } else if (state.episodesStatus === 'error') {
      body.appendChild(el('div', { class: 'hg-center-note' }, [
        el('span', { text: state.episodesError }),
        el('button', { type: 'button', class: 'hg-btn', text: t.retry, onClick: () => state.series && void openSeries(state.series) }),
      ]));
    } else if (total === 0) {
      body.appendChild(el('div', { class: 'hg-center-note', text: t.emptyEpisodes }));
    } else {
      if (chunkCount > 1) {
        const tabs = el('div', { class: 'hg-chunks' }, Array.from({ length: chunkCount }, (_, i) =>
          el('button', {
            type: 'button',
            class: 'hg-chunk-btn',
            'aria-selected': String(i === activeChunk),
            text: `${i * CHUNK_SIZE + 1}-${Math.min((i + 1) * CHUNK_SIZE, total)}`,
            onClick: () => {
              state.chunk = i;
              render();
            },
          }),
        ));
        body.appendChild(tabs);
      }
      const grid = el('div', { class: 'hg-ep-grid' }, slice.map((ep) =>
        el('button', {
          type: 'button',
          class: 'hg-ep-btn',
          'aria-current': String(Boolean(state.currentEp && String(state.currentEp.id) === String(ep.id))),
          text: String(ep.number || '·'),
          onClick: () => {
            state.showEpisodes = false;
            void playEpisode(ep, 0);
          },
        }),
      ));
      body.appendChild(grid);
    }

    return el('div', { class: 'hg-sheet', dataset: { dock: 'side' } }, [
      el('div', { class: 'hg-sheet-head' }, [
        el('span', { class: 'hg-sheet-title', text: `${t.episodes} (${total})` }),
        el('button', {
          type: 'button',
          class: 'hg-icon-btn',
          onClick: () => {
            state.showEpisodes = false;
            render();
          },
        }, icon('close', 16)),
      ]),
      body,
    ]);
  }

  function renderPlayerView() {
    const total = state.episodes.length || (state.series && state.series.episodes) || 0;
    const epNum = state.currentEp ? state.currentEp.number : 1;
    const sub = state.currentEp && total > 0 ? t.episodeProgress(epNum, total) : state.episodesStatus === 'loading' ? t.loadingEpisodes : '';

    aiBadgeRef = el('span', { class: 'hg-ai-pill', hidden: !state.aiRunning }, [
      el('span', { class: 'hg-ai-dot' }),
      el('span', { text: t.aiRunning }),
    ]);

    const head = el('div', { class: 'hg-player-head' }, [
      el('button', {
        type: 'button',
        class: 'hg-icon-btn',
        title: t.back,
        onClick: () => {
          if (state.series && state.currentEp) saveProgress(state.series, state.currentEp, video.currentTime, true);
          stopVideoElement();
          state.view = 'list';
          state.showEpisodes = false;
          sdk.ui?.setTitle?.(t.appTitle).catch(() => {});
          render();
        },
      }, icon('back', 16)),
      el('div', { class: 'hg-title-box' }, [
        el('div', { class: 'hg-player-title', text: (state.series && state.series.title) || t.appTitle }),
        sub ? el('div', { class: 'hg-player-sub', text: sub }) : null,
      ]),
      aiBadgeRef,
      el('button', {
        type: 'button',
        class: 'hg-btn',
        text: t.episodes,
        onClick: () => {
          state.showEpisodes = !state.showEpisodes;
          render();
        },
      }),
    ]);

    fillRef = el('div', { class: 'hg-fill' });
    const seekByEvent = (event) => {
      if (!state.duration || !scrubberRef) return;
      const rect = scrubberRef.getBoundingClientRect();
      const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / Math.max(1, rect.width)));
      video.currentTime = ratio * state.duration;
      state.currentTime = video.currentTime;
      updateProgressUi();
    };
    let scrubbing = false;
    scrubberRef = el('div', {
      class: 'hg-scrubber',
      onPointerDown: (event) => {
        scrubbing = true;
        scrubberRef.setPointerCapture?.(event.pointerId);
        seekByEvent(event);
      },
      onPointerMove: (event) => {
        if (scrubbing) seekByEvent(event);
      },
      onPointerUp: (event) => {
        if (!scrubbing) return;
        scrubbing = false;
        scrubberRef.releasePointerCapture?.(event.pointerId);
      },
      onPointerCancel: () => {
        scrubbing = false;
      },
    }, el('div', { class: 'hg-track' }, fillRef));

    playBtnRef = el('button', { type: 'button', class: 'hg-ctrl-btn', onClick: togglePlay });
    syncPlayButton();

    const nextEp = nextEpisodeObj();
    timeRef = el('span', { class: 'hg-time' });
    updateProgressUi();

    muteBtnRef = el('button', {
      type: 'button',
      class: 'hg-ctrl-btn',
      title: state.muted ? t.unmute : t.mute,
      onClick: toggleMute,
    }, icon(state.muted ? 'mute' : 'volume', 14));

    const ctrlRow = el('div', { class: 'hg-ctrl-row' }, [
      playBtnRef,
      el('button', {
        type: 'button',
        class: 'hg-ctrl-btn',
        title: t.nextEp,
        disabled: !nextEp,
        onClick: () => nextEp && void playEpisode(nextEp, 0),
      }, icon('next', 15)),
      timeRef,
      el('span', { class: 'hg-spacer' }),
      state.sources.length > 1
        ? el('button', {
            type: 'button',
            class: 'hg-ctrl-btn',
            text: state.quality || 'HD',
            onClick: cycleQuality,
          })
        : null,
      el('button', {
        type: 'button',
        class: 'hg-ctrl-btn',
        text: `${state.rate}x`,
        onClick: cycleSpeed,
      }),
      muteBtnRef,
      el('button', { type: 'button', class: 'hg-ctrl-btn', title: t.pip, onClick: togglePip }, icon('pip', 14)),
      el('button', { type: 'button', class: 'hg-ctrl-btn', title: t.fullscreen, onClick: toggleFullscreen }, icon('fullscreen', 15)),
    ]);

    controlsRef = el('div', { class: 'hg-controls', dataset: { idle: state.controlsIdle ? 'true' : 'false' } }, [
      scrubberRef,
      ctrlRow,
    ]);

    stageMsgRef = el('div', { class: 'hg-stage-msg', hidden: true });
    renderStageOverlay();

    noticeHostRef = el('div', { class: 'hg-notice', hidden: true });
    renderNotice();

    stageRef = el('div', {
      class: 'hg-stage',
      onPointerMove: bumpControls,
      onClick: (event) => {
        if (event.target === stageRef) togglePlay();
      },
    }, [video, stageMsgRef, noticeHostRef, controlsRef]);

    const body = el('div', { class: 'hg-player-body' }, [stageRef]);
    if (state.showEpisodes || state.lastWidth >= 440) {
      body.appendChild(renderEpisodeSheet());
    }
    return el('div', { class: 'hg-view' }, [head, body]);
  }

  function render() {
    stageRef = null;
    fillRef = null;
    timeRef = null;
    scrubberRef = null;
    playBtnRef = null;
    muteBtnRef = null;
    noticeHostRef = null;
    aiBadgeRef = null;
    stageMsgRef = null;
    controlsRef = null;

    clearChildren(root);
    root.appendChild(state.view === 'player' ? renderPlayerView() : renderListView());
    toastRef = el('div', { class: 'hg-toast', hidden: !state.toast, text: state.toast });
    root.appendChild(toastRef);
    syncAgentPolling();
  }

  sdk.events?.on?.('themeChanged', (payload) => {
    if (payload?.theme) applyTheme(payload.theme);
    if (payload?.lang) {
      applyLocale(payload.lang);
      render();
    }
  });

  sdk.events?.on?.('permissionChanged', ({ permissionId, state: permState }) => {
    if (permissionId === 'system.localBackend' && permState === 'allow' && state.feedNeedsAuth) {
      void loadFeed(true);
    }
  });

  sdk.events?.on?.('dshAssistantStateChanged', (payload) => {
    handleAssistantBusyChange(Boolean(payload?.busy));
  });

  window.addEventListener('resize', () => {
    const prevWide = state.lastWidth >= 440;
    state.lastWidth = window.innerWidth;
    if (state.view === 'player' && prevWide !== (state.lastWidth >= 440)) {
      render();
    }
  });

  window.addEventListener('pagehide', () => {
    window.clearInterval(agentTimer);
    window.clearTimeout(searchTimer);
    window.clearTimeout(idleTimer);
    if (state.series && state.currentEp) saveProgress(state.series, state.currentEp, video.currentTime, true);
  });

  async function withTimeout(promise, ms = 1500) {
    if (!promise || typeof promise.then !== 'function') return null;
    return Promise.race([
      promise.catch(() => null),
      new Promise((resolve) => setTimeout(() => resolve(null), ms)),
    ]);
  }

  async function boot() {
    try {
      const app = await withTimeout(sdk.device?.getAppearance?.(), 1500);
      if (app?.theme) applyTheme(app.theme);
      if (app?.lang) applyLocale(app.lang);
    } catch {
      // 忽略外观读取异常
    }
    try {
      const saved = await withTimeout(sdk.storage?.get?.(STORAGE_KEY), 1500);
      if (saved && typeof saved === 'object') {
        state.storageData = {
          version: 1,
          source: saved.source === 'hghub' ? 'hghub' : 'hongguo',
          rate: RATES.includes(Number(saved.rate)) ? Number(saved.rate) : 1,
          history: saved.history && typeof saved.history === 'object' ? saved.history : { hongguo: [], hghub: [] },
        };
        state.source = state.storageData.source;
        state.rate = state.storageData.rate;
      }
    } catch {
      // 回退空历史
    }
    await loadFeed(false);
  }

  void boot();
})();
