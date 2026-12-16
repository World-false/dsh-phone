/**
 * DSH 小手机内置应用：音乐（music v1.1.0）
 * 支持在线搜歌、热歌榜、同步歌词、本地音频、隐私可控副本收藏、后台保活与两级音量联动。
 */

const STORAGE_KEY_PREFS = 'music_prefs_v2';
const PLATFORM_LABELS = { tx: 'QQ', kw: '酷我', wy: '网易' };

const SVG_PLAY = '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7 5l12 7-12 7V5z"/></svg>';
const SVG_PAUSE = '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/></svg>';
const SVG_HEART = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round" aria-hidden="true"><path d="M12 20.5l-1.4-1.3C5.4 14.4 2 11.3 2 7.5A5.5 5.5 0 0 1 7.5 2c1.8 0 3.5.9 4.5 2.2C13 2.9 14.7 2 16.5 2A5.5 5.5 0 0 1 22 7.5c0 3.8-3.4 6.9-8.6 11.7L12 20.5z"/></svg>';
const SVG_HEART_FILL = '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" aria-hidden="true"><path d="M12 20.5l-1.4-1.3C5.4 14.4 2 11.3 2 7.5A5.5 5.5 0 0 1 7.5 2c1.8 0 3.5.9 4.5 2.2C13 2.9 14.7 2 16.5 2A5.5 5.5 0 0 1 22 7.5c0 3.8-3.4 6.9-8.6 11.7L12 20.5z"/></svg>';

const BUILTIN_TRACKS = [
  {
    id: 'builtin_morning',
    title: '晨曦微风',
    artist: '本地内置音频 · WAV',
    sourceType: 'builtin',
    src: 'assets/morning-breeze.wav',
    mime: 'audio/wav',
    duration: 4,
    sizeBytes: 176444,
    techSummary: 'PCM 16-bit · 22050 Hz · 单声道 · 352 kbps',
  },
  {
    id: 'builtin_night',
    title: '夜色轻节奏',
    artist: '本地内置音频 · WAV',
    sourceType: 'builtin',
    src: 'assets/night-lofi.wav',
    mime: 'audio/wav',
    duration: 4,
    sizeBytes: 176444,
    techSummary: 'PCM 16-bit · 22050 Hz · 单声道 · 352 kbps',
  },
];

function isPermissionError(err) {
  const code = err?.code || '';
  return code === 'PERMISSION_DENIED' || code === 'PERMISSION_REQUIRED' || code === 'USER_REJECTED_SILENT' || code === 'NOT_DECLARED';
}

function formatDuration(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return '00:00';
  const total = Math.floor(sec);
  const mm = String(Math.floor(total / 60)).padStart(2, '0');
  const ss = String(total % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '未知大小';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function trackKey(track) {
  if (!track) return '';
  if (track.key) return track.key;
  if (track.platform && track.id) return `${track.platform}:${track.id}`;
  return String(track.id || '');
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

function base64ToBlobUrl(b64, mime = 'audio/mpeg') {
  const bin = atob(String(b64 || ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return URL.createObjectURL(new Blob([bytes], { type: mime }));
}

function extFromName(name) {
  const m = String(name || '').match(/\.([a-z0-9]{1,8})$/i);
  return m ? m[1].toLowerCase() : 'bin';
}

function main() {
  const sdk = window.PhoneSDK;
  if (!sdk) return;

  const audioEl = document.getElementById('audio-player');
  sdk.audio.bindMediaElement(audioEl);

  const state = {
    view: 'player', // 'player' | 'library' | 'lyrics'
    tab: 'local', // 'local' | 'favorites' | 'chart' | 'search'
    chartTracks: [],
    searchTracks: [],
    localTracks: BUILTIN_TRACKS.map((t) => ({ ...t })),
    favorites: [],
    currentTrack: { ...BUILTIN_TRACKS[0] },
    currentIndex: 0,
    activeListName: 'local',
    isPlaying: false,
    loopTrack: false,
    bgKeepAlive: false,
    bgKeepAliveWanted: false,
    seeking: false,
    prefsLoaded: false,
    prefsDirty: false,
    prefsEditRev: 0,
    prefsSavedRev: 0,
    inFlightPrefsSave: null,
    lyrics: [],
    lyricHasTimeline: false,
    activeLyricIdx: -1,
    blobUrls: [],
    localBytesCache: new Map(), // trackId -> { base64, mime, sizeBytes }
    loadSeq: 0,
    chartSeq: 0,
    searchSeq: 0,
  };

  const els = {
    shell: document.getElementById('app'),
    auraImg: document.getElementById('aura-img'),
    bgBadge: document.getElementById('bg-badge'),
    btnBgKeepAlive: document.getElementById('btn-bg-keepalive'),
    banner: document.getElementById('degrade-banner'),
    bannerText: document.getElementById('degrade-banner-text'),
    btnAuthBackend: document.getElementById('btn-auth-backend'),
    btnCloseBanner: document.getElementById('btn-close-banner'),
    discArt: document.getElementById('disc-art'),
    coverImg: document.getElementById('cover-img'),
    discInner: document.getElementById('disc-inner'),
    trackTitle: document.getElementById('track-title'),
    trackSubtitle: document.getElementById('track-subtitle'),
    lyricPeek: document.getElementById('lyric-peek'),
    lyricPeekText: document.getElementById('lyric-peek-text'),
    seekBar: document.getElementById('seek-bar'),
    timeCurrent: document.getElementById('time-current'),
    timeTotal: document.getElementById('time-total'),
    btnLoop: document.getElementById('btn-loop'),
    btnPrev: document.getElementById('btn-prev'),
    btnPlay: document.getElementById('btn-play'),
    btnNext: document.getElementById('btn-next'),
    btnFav: document.getElementById('btn-fav'),
    btnProbe: document.getElementById('btn-probe'),
    lyricSource: document.getElementById('lyric-source'),
    lyricsScroll: document.getElementById('lyrics-scroll'),
    incomingMemo: document.getElementById('incoming-memo'),
    incomingMemoTitle: document.getElementById('incoming-memo-title'),
    incomingMemoBody: document.getElementById('incoming-memo-body'),
    btnClearMemo: document.getElementById('btn-clear-memo'),
    searchForm: document.getElementById('search-form'),
    searchInput: document.getElementById('search-input'),
    btnTabLocal: document.getElementById('btn-tab-local'),
    btnTabFavs: document.getElementById('btn-tab-favs'),
    btnHotChart: document.getElementById('btn-hot-chart'),
    btnPickAudio: document.getElementById('btn-pick-audio'),
    probeCard: document.getElementById('probe-card'),
    probeOutput: document.getElementById('probe-output'),
    btnCloseProbe: document.getElementById('btn-close-probe'),
    listTitle: document.getElementById('list-title'),
    playlistCount: document.getElementById('playlist-count'),
    playlist: document.getElementById('playlist'),
    favModalBackdrop: document.getElementById('fav-modal-backdrop'),
    favModalDesc: document.getElementById('fav-modal-desc'),
    btnFavSaveCopy: document.getElementById('btn-fav-save-copy'),
    btnFavSessionOnly: document.getElementById('btn-fav-session-only'),
    btnFavCancel: document.getElementById('btn-fav-cancel'),
    toastHost: document.getElementById('toast-host'),
  };

  const recentToastMap = new Map();

  function showToast(message, isError = false) {
    const text = String(message || '').trim();
    if (!text) return;
    const key = `${isError ? 'err' : 'info'}:${text}`;
    const existing = Array.from(els.toastHost.children).find((el) => el.dataset.toastKey === key);
    const lastAt = recentToastMap.get(key) || 0;
    if (existing || (isError && Date.now() - lastAt < 1800)) return;
    if (isError) {
      for (const oldErr of els.toastHost.querySelectorAll('.mu-toast.is-error')) oldErr.remove();
    }
    recentToastMap.set(key, Date.now());
    const item = document.createElement('div');
    item.className = `mu-toast${isError ? ' is-error' : ''}`;
    item.dataset.toastKey = key;
    item.textContent = text;
    els.toastHost.appendChild(item);
    setTimeout(() => item.remove(), 2600);
  }

  function showBanner(text, { showAuth = false, authAction = 'backend' } = {}) {
    els.bannerText.textContent = text;
    els.btnAuthBackend.dataset.authAction = authAction;
    els.btnAuthBackend.classList.toggle('hidden', !showAuth);
    els.banner.classList.remove('hidden');
  }

  function hideBanner() {
    els.banner.classList.add('hidden');
  }

  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme === 'dark' ? 'dark' : 'light');
  }

  function setView(nextView) {
    state.view = nextView;
    els.shell.dataset.view = nextView;
    for (const btn of document.querySelectorAll('[data-view-tab]')) {
      btn.classList.toggle('is-active', btn.dataset.viewTab === nextView);
    }
  }

  function syncLibraryTabs() {
    els.btnTabLocal.classList.toggle('is-active', state.tab === 'local');
    els.btnTabFavs.classList.toggle('is-active', state.tab === 'favorites');
    els.btnHotChart.classList.toggle('is-active', state.tab === 'chart');
  }

  function activeTracksForTab(tab = state.tab) {
    if (tab === 'search') return state.searchTracks;
    if (tab === 'favorites') return state.favorites;
    if (tab === 'chart') return state.chartTracks;
    return state.localTracks;
  }

  function isFavorite(track) {
    const k = trackKey(track);
    return k ? state.favorites.some((f) => trackKey(f) === k) : false;
  }

  function syncFavButton() {
    const fav = isFavorite(state.currentTrack);
    els.btnFav.innerHTML = fav ? SVG_HEART_FILL : SVG_HEART;
    els.btnFav.classList.toggle('is-active', fav);
  }

  async function callBackend(method, params) {
    const resp = await sdk.backend.fetch('/api', {
      method: 'POST',
      body: { method, params: params || {} },
    });
    const payload = resp?.data;
    if (!payload || payload.ok !== true) {
      throw new Error((payload && payload.error) || '在线音乐服务暂不可用');
    }
    return payload.data;
  }

  function updateBackgroundUi() {
    els.bgBadge.textContent = state.bgKeepAlive ? '后台保活' : '前台播放';
    els.bgBadge.classList.toggle('is-on', state.bgKeepAlive);
    els.btnBgKeepAlive.textContent = state.bgKeepAlive ? '后台保活：开' : '后台保活：关';
    els.btnBgKeepAlive.classList.toggle('is-active', state.bgKeepAlive);
  }

  function updatePlayStateUi() {
    const playing = !audioEl.paused && !audioEl.ended && Boolean(audioEl.src);
    state.isPlaying = playing;
    els.btnPlay.innerHTML = playing ? SVG_PAUSE : SVG_PLAY;
    els.discArt.classList.toggle('is-playing', playing);
    els.btnLoop.classList.toggle('is-active', state.loopTrack);
  }

  function setCoverArt(coverUrl) {
    if (coverUrl) {
      els.coverImg.src = coverUrl;
      els.coverImg.classList.remove('hidden');
      els.discInner.classList.add('hidden');
      els.auraImg.src = coverUrl;
      els.auraImg.classList.remove('hidden');
      els.coverImg.onerror = () => {
        els.coverImg.classList.add('hidden');
        els.discInner.classList.remove('hidden');
        els.auraImg.classList.add('hidden');
      };
    } else {
      els.coverImg.classList.add('hidden');
      els.coverImg.removeAttribute('src');
      els.auraImg.classList.add('hidden');
      els.auraImg.removeAttribute('src');
      els.discInner.classList.remove('hidden');
    }
  }

  function renderLyrics() {
    if (!state.lyrics || state.lyrics.length === 0) {
      els.lyricsScroll.innerHTML = '<p class="mu-lyric-empty">当前曲目暂无同步歌词</p>';
      els.lyricPeekText.textContent = state.currentTrack?.sourceType === 'builtin'
        ? '内置纯音乐 · 无需联网即可流畅播放'
        : '暂无滚动歌词';
      return;
    }
    els.lyricsScroll.innerHTML = '';
    state.lyrics.forEach((line, idx) => {
      const p = document.createElement('p');
      p.className = `mu-lyric-line${idx === state.activeLyricIdx ? ' is-active' : ''}`;
      p.dataset.idx = String(idx);
      p.textContent = line.text;
      els.lyricsScroll.appendChild(p);
    });
    const activeLine = state.lyrics[Math.max(0, state.activeLyricIdx)];
    els.lyricPeekText.textContent = activeLine?.text || state.lyrics[0]?.text || '';
  }

  function syncLyricHighlight(currentTimeSec) {
    if (!state.lyricHasTimeline || state.lyrics.length === 0) return;
    let nextIdx = -1;
    for (let i = 0; i < state.lyrics.length; i += 1) {
      if (state.lyrics[i].t <= currentTimeSec + 0.25) nextIdx = i;
      else break;
    }
    if (nextIdx === state.activeLyricIdx) return;
    state.activeLyricIdx = nextIdx;
    const rows = els.lyricsScroll.querySelectorAll('.mu-lyric-line');
    rows.forEach((el, idx) => {
      el.classList.toggle('is-active', idx === nextIdx);
    });
    if (nextIdx >= 0 && rows[nextIdx]) {
      els.lyricPeekText.textContent = rows[nextIdx].textContent || '';
      rows[nextIdx].scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }

  function resolveSessionLocalBlob(track) {
    const k = trackKey(track);
    const localMatch = state.localTracks.find((t) => trackKey(t) === k && t.src);
    if (localMatch?.src) return localMatch.src;
    return '';
  }

  function renderPlaylist() {
    syncLibraryTabs();
    const tracks = activeTracksForTab(state.tab);
    const titles = {
      local: '本地曲库',
      favorites: '我的收藏',
      chart: '热门榜单',
      search: '搜索结果',
    };
    els.listTitle.textContent = titles[state.tab] || '播放列表';
    els.playlistCount.textContent = `${tracks.length} 首`;
    els.playlist.innerHTML = '';

    if (tracks.length === 0) {
      const empty = document.createElement('li');
      empty.className = 'mu-track-item';
      empty.style.cursor = 'default';
      empty.textContent = state.tab === 'chart'
        ? '点击“热门榜单”加载在线推荐歌单'
        : state.tab === 'favorites'
          ? '还没有收藏歌曲，播放时点心形图标即可收藏'
          : state.tab === 'search'
            ? '没有匹配的在线歌曲'
            : '暂无歌曲';
      els.playlist.appendChild(empty);
      return;
    }

    const activeKey = trackKey(state.currentTrack);
    tracks.forEach((track, idx) => {
      const li = document.createElement('li');
      const isActive = activeKey && trackKey(track) === activeKey;
      li.className = `mu-track-item${isActive ? ' is-active' : ''}`;

      const info = document.createElement('div');
      info.className = 'mu-track-item-info';

      const title = document.createElement('div');
      title.className = 'mu-track-item-title';
      title.textContent = track.title || '未知曲目';

      const sub = document.createElement('div');
      sub.className = 'mu-track-item-sub';
      sub.textContent = [track.artist, track.album].filter(Boolean).join(' · ') || '未知歌手';

      info.append(title, sub);

      const tag = document.createElement('span');
      if (track.platform && PLATFORM_LABELS[track.platform]) {
        tag.className = `mu-track-tag is-${track.platform}`;
        tag.textContent = PLATFORM_LABELS[track.platform];
      } else if (track.sessionOnlyLocal && !resolveSessionLocalBlob(track)) {
        tag.className = 'mu-track-tag is-session';
        tag.textContent = '已过期';
      } else if (track.persistentLocal || track.storageFile) {
        tag.className = 'mu-track-tag';
        tag.textContent = '已存副本';
      } else {
        tag.className = 'mu-track-tag';
        tag.textContent = track.sourceType === 'picked' ? '本地' : '内置';
      }

      li.append(info, tag);
      li.addEventListener('click', () => {
        void playTrackFromList(tracks, idx, { autoplay: true });
      });
      els.playlist.appendChild(li);
    });
  }

  async function loadLyricsForTrack(track, seq) {
    state.lyrics = [];
    state.lyricHasTimeline = false;
    state.activeLyricIdx = -1;
    els.lyricSource.textContent = '';
    renderLyrics();

    if (!track?.platform || !track?.id) return;
    try {
      const res = await callBackend('lyric', { track });
      if (seq !== state.loadSeq) return;
      if (Array.isArray(res?.lines) && res.lines.length > 0) {
        state.lyrics = res.lines;
        state.lyricHasTimeline = Boolean(res.hasTimeline);
        els.lyricSource.textContent = res.from ? PLATFORM_LABELS[res.from] || res.from : '';
        renderLyrics();
      }
    } catch {
      // 歌词非必需，失败静默忽略
    }
  }

  function resetAudioSource() {
    audioEl.pause();
    audioEl.removeAttribute('src');
    audioEl.load();
    updatePlayStateUi();
  }

  async function resolveTrackPlaySrc(track, seq) {
    if (track.sourceType === 'builtin') {
      const builtin = BUILTIN_TRACKS.find((b) => b.id === track.id);
      return builtin?.src || track.src || '';
    }
    if (track.src) return track.src;

    const sessionSrc = resolveSessionLocalBlob(track);
    if (sessionSrc) {
      track.src = sessionSrc;
      return sessionSrc;
    }

    if (track.storageFile) {
      try {
        const res = await sdk.storage.readFile(track.storageFile, { encoding: 'base64' });
        if (seq !== state.loadSeq) return '';
        const b64 = typeof res === 'string' ? res : res?.content || res?.contentBase64 || '';
        if (b64) {
          const url = base64ToBlobUrl(b64, track.mime || 'audio/mpeg');
          state.blobUrls.push(url);
          track.src = url;
          return url;
        }
      } catch (err) {
        if (isPermissionError(err)) {
          showToast('需要开启存储权限才能读取保存的本地副本', true);
        } else {
          showToast('保存的本地副本已不存在，可重新挑选文件', true);
        }
        return '';
      }
    }

    if (track.sessionOnlyLocal) {
      showToast('仅本次收藏的本地文件在重启后已失效，请重新选择或保存副本', true);
      return '';
    }

    if (track.platform && track.id) {
      els.trackSubtitle.textContent = `${track.artist || ''} · 正在解析音质...`;
      try {
        const res = await callBackend('url', { track });
        if (seq !== state.loadSeq) return '';
        els.trackSubtitle.textContent = track.artist || '在线曲库';
        return res.url || '';
      } catch (err) {
        if (seq !== state.loadSeq) return '';
        els.trackSubtitle.textContent = track.artist || '';
        showToast(err?.message || '这首歌暂时拿不到播放地址', true);
        return '';
      }
    }
    return '';
  }

  async function playTrackFromList(list, index, { autoplay = true } = {}) {
    if (!Array.isArray(list) || index < 0 || index >= list.length) return;
    const seq = ++state.loadSeq;
    const track = list[index];

    // 先彻底停止旧音轨，避免新音轨失败或无源时继续播放上一首
    resetAudioSource();

    state.currentTrack = track;
    state.currentIndex = index;
    state.activeListName = state.tab;

    els.trackTitle.textContent = track.title || '未知曲目';
    els.trackSubtitle.textContent = track.artist || '未知歌手';
    els.seekBar.value = '0';
    els.timeCurrent.textContent = '00:00';
    els.timeTotal.textContent = formatDuration(track.duration || 0);
    setCoverArt(track.cover || '');
    syncFavButton();
    renderPlaylist();
    sdk.ui.setTitle(`音乐 · ${track.title}`).catch(() => {});

    void loadLyricsForTrack(track, seq);

    const playSrc = await resolveTrackPlaySrc(track, seq);
    if (seq !== state.loadSeq) return;
    if (!playSrc) {
      updatePlayStateUi();
      return;
    }

    audioEl.loop = state.loopTrack;
    audioEl.src = playSrc;
    if (autoplay) {
      await playCurrentTrack();
    } else {
      updatePlayStateUi();
    }
  }

  async function playCurrentTrack() {
    if (!audioEl.src && state.currentTrack) {
      const seq = ++state.loadSeq;
      const resolved = await resolveTrackPlaySrc(state.currentTrack, seq);
      if (seq !== state.loadSeq || !resolved) return;
      audioEl.src = resolved;
    }
    try {
      await audioEl.play();
      updatePlayStateUi();
      if (state.prefsLoaded && state.prefsDirty) void savePrefs();
    } catch (err) {
      updatePlayStateUi();
      if (err?.name === 'AbortError') return;
      showToast(`无法播放：${err?.message || '音频源不可用'}`, true);
    }
  }

  function togglePlay() {
    if (!audioEl.src) {
      if (state.currentTrack) {
        void playCurrentTrack();
        return;
      }
      const list = activeTracksForTab(state.tab);
      if (list.length > 0) void playTrackFromList(list, 0, { autoplay: true });
      return;
    }
    if (audioEl.paused) {
      void playCurrentTrack();
    } else {
      audioEl.pause();
      updatePlayStateUi();
    }
  }

  function playOffset(delta) {
    const list = activeTracksForTab(state.activeListName);
    if (list.length === 0) return;
    const baseIdx = state.currentIndex >= 0 ? state.currentIndex : 0;
    const nextIdx = (baseIdx + delta + list.length) % list.length;
    void playTrackFromList(list, nextIdx, { autoplay: true });
  }

  function markPrefsMutated() {
    state.prefsEditRev += 1;
    state.prefsDirty = true;
  }

  async function savePrefs() {
    if (!state.prefsLoaded) {
      state.prefsDirty = true;
      return { ok: false, error: '存储权限未开启，歌单尚未同步' };
    }
    if (state.inFlightPrefsSave) {
      const res = await state.inFlightPrefsSave;
      if (state.prefsDirty || state.prefsSavedRev < state.prefsEditRev) {
        return savePrefs();
      }
      return res;
    }
    state.inFlightPrefsSave = (async () => {
      try {
        while (state.prefsSavedRev < state.prefsEditRev || state.prefsDirty) {
          const targetRev = Math.max(state.prefsEditRev, state.prefsSavedRev + 1);
          state.prefsEditRev = targetRev;
          // 仅本次收藏的本地音频不写入持久化收藏列表，保留全部持久收藏（不静默截断）
          const sanitizedFavs = state.favorites
            .filter((f) => !f?.sessionOnlyLocal && (f?.sourceType !== 'picked' || (f.persistentLocal && f.storageFile)))
            .map((f) => {
              const copy = { ...f };
              if (copy.sourceType !== 'builtin') copy.src = '';
              return copy;
            });
          await sdk.storage.set(STORAGE_KEY_PREFS, {
            loopTrack: state.loopTrack,
            bgKeepAliveWanted: state.bgKeepAliveWanted,
            favorites: sanitizedFavs,
          });
          state.prefsSavedRev = targetRev;
          if (state.prefsSavedRev >= state.prefsEditRev) {
            state.prefsDirty = false;
            break;
          }
        }
        return { ok: true };
      } catch (err) {
        state.prefsDirty = true;
        return { ok: false, error: err?.message || '保存音乐偏好失败' };
      } finally {
        state.inFlightPrefsSave = null;
      }
    })();
    return state.inFlightPrefsSave;
  }

  async function loadAndMergePrefs() {
    try {
      const prefs = await sdk.storage.get(STORAGE_KEY_PREFS);
      const localFavs = state.prefsDirty ? [...state.favorites] : [];
      if (prefs !== undefined && prefs !== null && (typeof prefs !== 'object' || Array.isArray(prefs) || (prefs.favorites !== undefined && !Array.isArray(prefs.favorites)))) {
        state.prefsLoaded = false;
        showBanner('检测到原有音乐偏好格式异常，已暂停写入以保护原始数据。');
        return false;
      }
      if (prefs && typeof prefs.loopTrack === 'boolean' && !state.prefsDirty) {
        state.loopTrack = prefs.loopTrack;
      }
      if (prefs && typeof prefs.bgKeepAliveWanted === 'boolean' && !state.prefsDirty) {
        state.bgKeepAliveWanted = prefs.bgKeepAliveWanted;
      }
      const rawDiskFavs = Array.isArray(prefs?.favorites) ? prefs.favorites : [];
      const diskFavs = rawDiskFavs.filter(
        (f) => f && !f.sessionOnlyLocal && (f.sourceType !== 'picked' || (f.persistentLocal && f.storageFile))
      );
      if (localFavs.length > 0) {
        const seen = new Set(diskFavs.map(trackKey));
        for (const item of localFavs) {
          if (!seen.has(trackKey(item))) diskFavs.unshift(item);
        }
        state.favorites = diskFavs;
        state.prefsLoaded = true;
        await savePrefs();
      } else {
        state.favorites = diskFavs;
        state.prefsLoaded = true;
      }
      syncFavButton();
      renderPlaylist();
      return true;
    } catch (err) {
      state.prefsLoaded = false;
      if (isPermissionError(err)) {
        showBanner('存储权限未开启，歌单收藏暂不保存，授权后会自动合并。', {
          showAuth: true,
          authAction: 'storage',
        });
      } else {
        showBanner(`读取音乐数据失败（${err?.message || '未知错误'}），已保护原数据不覆盖。`);
      }
      return false;
    }
  }

  async function loadChart({ notifyOnAuth = false } = {}) {
    state.tab = 'chart';
    renderPlaylist();
    const seq = ++state.chartSeq;
    try {
      const data = await callBackend('chart', { limit: 12 });
      if (seq !== state.chartSeq) return false;
      state.chartTracks = Array.isArray(data?.items) ? data.items : [];
      hideBanner();
      if (state.tab === 'chart') renderPlaylist();
      return true;
    } catch (err) {
      if (seq !== state.chartSeq) return false;
      if (isPermissionError(err)) {
        showBanner('未开启“本地后台服务”权限，本地曲库仍可用；点击授权即可使用在线热榜。', {
          showAuth: true,
          authAction: 'backend',
        });
        if (notifyOnAuth) showToast('需要开启「运行自带本地后台程序」权限', true);
      } else {
        showBanner(`在线榜暂时不可用（${err?.message || '网络波动'}），本地曲库可继续播放。`);
      }
      if (state.tab === 'chart') renderPlaylist();
      return false;
    }
  }

  async function runSearch(query) {
    const q = String(query || '').trim();
    if (!q) return;
    state.tab = 'search';
    els.listTitle.textContent = `搜索 “${q}”...`;
    const seq = ++state.searchSeq;
    try {
      const data = await callBackend('search', { q });
      if (seq !== state.searchSeq) return;
      state.searchTracks = Array.isArray(data?.items) ? data.items : [];
      hideBanner();
      if (state.tab === 'search') renderPlaylist();
      if (state.searchTracks.length === 0) showToast('没有搜到匹配的歌曲');
    } catch (err) {
      if (seq !== state.searchSeq) return;
      if (isPermissionError(err)) {
        showBanner('请先授权开启音乐在线服务，再搜索全网歌曲。', { showAuth: true, authAction: 'backend' });
      } else {
        showToast(`搜索失败：${err?.message || '请稍后重试'}`, true);
      }
      if (state.tab === 'search') renderPlaylist();
    }
  }

  async function setBackgroundKeepAlive(enabled, { silentIfDenied = false } = {}) {
    const targetEnabled = Boolean(enabled);
    try {
      const res = await sdk.lifecycle.setBackgroundKeepAlive(targetEnabled);
      const effectiveEnabled = Boolean(res?.enabled);
      const isTemporary = Boolean(res?.temporary);
      state.bgKeepAlive = effectiveEnabled;
      if (!effectiveEnabled) {
        state.bgKeepAliveWanted = false;
      } else if (!isTemporary) {
        state.bgKeepAliveWanted = true;
      }
      updateBackgroundUi();
      if (!effectiveEnabled || !isTemporary) {
        markPrefsMutated();
        void savePrefs();
      }
      if (!silentIfDenied) {
        if (effectiveEnabled) {
          showToast(isTemporary ? '已开启后台播放保活（本次运行期间有效）' : '已开启后台播放保活');
        } else {
          showToast('已关闭后台播放保活');
        }
      }
    } catch (err) {
      state.bgKeepAlive = false;
      if (targetEnabled) {
        state.bgKeepAliveWanted = false;
      }
      updateBackgroundUi();
      if (!silentIfDenied && isPermissionError(err)) {
        showBanner('未获得“后台继续运行”权限：切回桌面将自动暂停播放。');
        showToast('后台保活未授权', true);
      }
    }
  }

  async function handlePickLocalAudio() {
    try {
      const picked = await sdk.files.pickSingle({
        accept: 'audio/*,.mp3,.wav,.ogg,.m4a,.flac,.aac',
      });
      if (!picked) return;

      const buf = await picked.arrayBuffer();
      const base64 = arrayBufferToBase64(buf);
      const mime = picked.mime || 'audio/mpeg';
      const blobUrl = URL.createObjectURL(new Blob([buf], { type: mime }));
      state.blobUrls.push(blobUrl);

      const trackId = `picked_${Date.now()}`;
      state.localBytesCache.set(trackId, { base64, mime, sizeBytes: picked.size });

      const newTrack = {
        id: trackId,
        title: picked.name || '本地音频',
        artist: `本地自选 · ${formatBytes(picked.size)}`,
        sourceType: 'picked',
        handle: picked.handle,
        src: blobUrl,
        mime,
        sizeBytes: picked.size,
      };
      state.localTracks.push(newTrack);
      state.tab = 'local';
      hideBanner();
      await playTrackFromList(state.localTracks, state.localTracks.length - 1, { autoplay: true });
      showToast(`已载入：${newTrack.title}`);
    } catch (err) {
      if (isPermissionError(err)) {
        showBanner('未开启“手选单文件读取”权限，暂无法读取硬盘音频。');
        showToast('需要开启「手选单文件读取」权限', true);
      } else {
        showToast(`读取本地音频失败：${err.message}`, true);
      }
    }
  }

  async function handleProbeTrack() {
    const track = state.currentTrack;
    if (!track) return;

    const lines = [`曲目：${track.title}`, `歌手：${track.artist || '未知'}`];
    if (track.platform) lines.push(`平台：${PLATFORM_LABELS[track.platform] || track.platform}`);
    if (track.techSummary) lines.push(`格式：${track.techSummary}`);
    if (track.sizeBytes) lines.push(`大小：${formatBytes(track.sizeBytes)}`);

    if (track.sourceType === 'picked' && track.handle) {
      try {
        const res = await sdk.tools.runMedia({ action: 'media.probe', input: track.handle });
        const fmt = res?.probe?.format || {};
        const aStream = (res?.probe?.streams || []).find((s) => s.codec_type === 'audio') || {};
        lines.push(`编码：${aStream.codec_name || '未知'} | 采样率：${aStream.sample_rate || '未知'} Hz`);
        lines.push(`时长：${Number(fmt.duration || 0).toFixed(2)} 秒`);
      } catch (err) {
        if (isPermissionError(err)) showToast('未授权“受控媒体工具”，仅显示基础信息');
      }
    }
    els.probeOutput.textContent = lines.join('\n');
    els.probeCard.classList.remove('hidden');
    if (window.innerWidth < 560) setView('library');
  }

  function promptPickedLocalFavorite(track) {
    return new Promise((resolve) => {
      const sizeText = formatBytes(track.sizeBytes);
      els.favModalDesc.textContent = `“${track.title}”是本地选择的文件（约 ${sizeText}），请选择收藏方式：`;
      els.favModalBackdrop.classList.remove('hidden');
      const finish = (choice) => {
        els.favModalBackdrop.classList.add('hidden');
        els.btnFavSaveCopy.removeEventListener('click', onCopy);
        els.btnFavSessionOnly.removeEventListener('click', onSession);
        els.btnFavCancel.removeEventListener('click', onCancel);
        resolve(choice);
      };
      const onCopy = () => finish('copy');
      const onSession = () => finish('session');
      const onCancel = () => finish(null);
      els.btnFavSaveCopy.addEventListener('click', onCopy);
      els.btnFavSessionOnly.addEventListener('click', onSession);
      els.btnFavCancel.addEventListener('click', onCancel);
    });
  }

  async function handleToggleFavorite() {
    const track = state.currentTrack;
    if (!track) return;
    const key = trackKey(track);
    const existing = state.favorites.find((f) => trackKey(f) === key);

    if (existing) {
      state.favorites = state.favorites.filter((f) => trackKey(f) !== key);
      if (existing.storageFile && typeof sdk.storage.deleteFile === 'function') {
        void sdk.storage.deleteFile(existing.storageFile).catch(() => {});
      }
      syncFavButton();
      if (state.tab === 'favorites') renderPlaylist();
      markPrefsMutated();
      void savePrefs().then((res) => {
        showToast(res.ok ? '已取消收藏' : `取消收藏未落盘：${res.error || '存储异常'}`, !res.ok);
      });
      return;
    }

    let okMsg = '已收藏到我的歌单';
    if (track.sourceType === 'picked') {
      const choice = await promptPickedLocalFavorite(track);
      if (!choice) return;
      if (choice === 'copy') {
        const cached = state.localBytesCache.get(track.id);
        let base64 = cached?.base64 || '';
        if (!base64 && track.handle && typeof sdk.files.readPickedBase64 === 'function') {
          try {
            const readRes = await sdk.files.readPickedBase64(track.handle);
            base64 = readRes?.contentBase64 || '';
          } catch {
            // 忽略回读失败
          }
        }
        if (!base64) {
          showToast('当前音频二进制不在内存中，请重新选取后保存副本', true);
          return;
        }
        const fileName = `fav_audio_${track.id}.${extFromName(track.title)}`;
        try {
          await sdk.storage.writeFile(fileName, base64, { encoding: 'base64' });
          state.favorites.unshift({
            ...track,
            src: '',
            storageFile: fileName,
            persistentLocal: true,
            sessionOnlyLocal: false,
          });
          okMsg = '已保存副本并收藏（重启后仍可播放）';
        } catch (err) {
          showToast(`保存副本失败（${err?.message || '请检查存储权限'}）`, true);
          return;
        }
      } else {
        state.favorites.unshift({
          ...track,
          src: '',
          persistentLocal: false,
          sessionOnlyLocal: true,
        });
        syncFavButton();
        if (state.tab === 'favorites') renderPlaylist();
        showToast('已仅本次收藏（不占存储空间）');
        return;
      }
    } else if (track.sourceType === 'builtin') {
      state.favorites.unshift({ ...track });
    } else {
      state.favorites.unshift({ ...track, src: '' });
    }

    syncFavButton();
    if (state.tab === 'favorites') renderPlaylist();
    markPrefsMutated();
    void savePrefs().then((res) => {
      if (res.ok) {
        showToast(okMsg);
      } else {
        showToast(`收藏尚未保存（${res.error || '写入失败'}）`, true);
      }
    });
  }

  function bindEvents() {
    for (const tabBtn of document.querySelectorAll('[data-view-tab]')) {
      tabBtn.addEventListener('click', () => setView(tabBtn.dataset.viewTab));
    }
    els.lyricPeek.addEventListener('click', () => setView('lyrics'));

    els.btnPlay.addEventListener('click', togglePlay);
    els.btnPrev.addEventListener('click', () => playOffset(-1));
    els.btnNext.addEventListener('click', () => playOffset(1));
    els.btnLoop.addEventListener('click', () => {
      state.loopTrack = !state.loopTrack;
      audioEl.loop = state.loopTrack;
      updatePlayStateUi();
      markPrefsMutated();
      void savePrefs();
      showToast(state.loopTrack ? '已开启单曲循环' : '已切为顺序播放');
    });
    els.btnFav.addEventListener('click', () => void handleToggleFavorite());

    els.btnBgKeepAlive.addEventListener('click', () => void setBackgroundKeepAlive(!state.bgKeepAlive));
    els.btnTabLocal.addEventListener('click', () => {
      state.tab = 'local';
      renderPlaylist();
    });
    els.btnTabFavs.addEventListener('click', () => {
      state.tab = 'favorites';
      renderPlaylist();
    });
    els.btnHotChart.addEventListener('click', () => void loadChart({ notifyOnAuth: true }));
    els.btnPickAudio.addEventListener('click', () => void handlePickLocalAudio());
    els.searchForm.addEventListener('submit', (e) => {
      e.preventDefault();
      void runSearch(els.searchInput.value);
    });
    els.btnAuthBackend.addEventListener('click', () => {
      if (els.btnAuthBackend.dataset.authAction === 'storage') {
        void loadAndMergePrefs().then((ok) => {
          if (ok) {
            hideBanner();
            showToast('已恢复读取歌单收藏');
          }
        });
      } else {
        void loadChart({ notifyOnAuth: true });
      }
    });
    els.btnProbe.addEventListener('click', () => void handleProbeTrack());
    els.btnCloseProbe.addEventListener('click', () => els.probeCard.classList.add('hidden'));
    els.btnCloseBanner.addEventListener('click', hideBanner);
    els.btnClearMemo.addEventListener('click', () => els.incomingMemo.classList.add('hidden'));

    els.seekBar.addEventListener('input', () => {
      state.seeking = true;
      if (Number.isFinite(audioEl.duration) && audioEl.duration > 0) {
        els.timeCurrent.textContent = formatDuration((Number(els.seekBar.value) / 1000) * audioEl.duration);
      }
    });
    els.seekBar.addEventListener('change', () => {
      if (Number.isFinite(audioEl.duration) && audioEl.duration > 0) {
        audioEl.currentTime = (Number(els.seekBar.value) / 1000) * audioEl.duration;
      }
      state.seeking = false;
    });

    audioEl.addEventListener('loadedmetadata', () => {
      if (Number.isFinite(audioEl.duration)) els.timeTotal.textContent = formatDuration(audioEl.duration);
    });
    audioEl.addEventListener('timeupdate', () => {
      syncLyricHighlight(audioEl.currentTime);
      if (state.seeking) return;
      const dur = audioEl.duration;
      els.timeCurrent.textContent = formatDuration(audioEl.currentTime);
      if (Number.isFinite(dur) && dur > 0) {
        els.timeTotal.textContent = formatDuration(dur);
        els.seekBar.value = String(Math.round((audioEl.currentTime / dur) * 1000));
      }
    });
    audioEl.addEventListener('play', updatePlayStateUi);
    audioEl.addEventListener('pause', updatePlayStateUi);
    audioEl.addEventListener('ended', () => {
      updatePlayStateUi();
      if (!state.loopTrack) playOffset(1);
    });
    audioEl.addEventListener('error', () => {
      updatePlayStateUi();
      showToast('音频加载失败，可点下一首或换本地曲目', true);
    });

    window.addEventListener('beforeunload', () => {
      for (const url of state.blobUrls) URL.revokeObjectURL(url);
    });
  }

  function bindSdkEvents() {
    sdk.events.on('themeChanged', (payload) => {
      if (payload?.theme) applyTheme(payload.theme);
    });
    sdk.events.on('backgroundStateChanged', (payload) => {
      if (payload?.keepAlive === false && state.bgKeepAlive) {
        state.bgKeepAlive = false;
        updateBackgroundUi();
      }
      if ((payload?.background || payload?.inBackground) && !payload?.keepAlive && !audioEl.paused) {
        audioEl.pause();
        updatePlayStateUi();
      }
    });
    sdk.events.on('permissionChanged', (payload) => {
      if (payload?.permissionId === 'storage.private' && payload.state === 'allow') {
        void loadAndMergePrefs().then((ok) => {
          if (ok) hideBanner();
        });
      }
      if (payload?.permissionId === 'lifecycle.background' && payload.state !== 'allow') {
        state.bgKeepAlive = false;
        state.bgKeepAliveWanted = false;
        updateBackgroundUi();
        if (document.hidden && !audioEl.paused) {
          audioEl.pause();
          updatePlayStateUi();
        }
      }
      if (payload?.permissionId === 'system.localBackend' && payload.state === 'allow') {
        if (state.tab === 'chart' || state.tab === 'search') {
          void loadChart();
        }
      }
    });
    sdk.events.on('appDataReceived', (ev) => {
      const data = ev?.data;
      if (!data) return;
      const title = typeof data === 'object' && data.title ? data.title : `来自 ${ev.fromAppId || '应用'}`;
      const body = typeof data === 'string'
        ? data
        : typeof data === 'object' && data.content
          ? data.content
          : JSON.stringify(data, null, 2);
      els.incomingMemoTitle.textContent = title;
      els.incomingMemoBody.textContent = body;
      els.incomingMemo.classList.remove('hidden');
      showToast(`收到来自 ${ev.fromAppId || '其他应用'} 的内容`);
    });
    if (typeof sdk.lifecycle?.onBeforeClose === 'function') {
      sdk.lifecycle.onBeforeClose(async () => {
        if (state.inFlightPrefsSave) {
          const res = await state.inFlightPrefsSave;
          if (state.prefsDirty || state.prefsSavedRev < state.prefsEditRev) {
            return savePrefs();
          }
          return res;
        }
        if (state.prefsDirty || state.prefsSavedRev < state.prefsEditRev) {
          return savePrefs();
        }
        return { ok: true };
      });
    }
  }

  async function init() {
    bindEvents();
    bindSdkEvents();

    try {
      const appearance = await sdk.device.getAppearance();
      if (appearance?.theme) applyTheme(appearance.theme);
    } catch {
      applyTheme('light');
    }

    await sdk.audio?.syncVolume?.().catch(() => {});
    await loadAndMergePrefs();
    if (state.bgKeepAliveWanted) {
      await setBackgroundKeepAlive(true, { silentIfDenied: true });
    } else {
      await sdk.lifecycle.setBackgroundKeepAlive(false).catch(() => {});
      state.bgKeepAlive = false;
    }

    updateBackgroundUi();
    updatePlayStateUi();
    syncFavButton();
    renderPlaylist();

    if (state.localTracks.length > 0) {
      await playTrackFromList(state.localTracks, 0, { autoplay: false });
    }
    sdk.lifecycle?.notifyReady?.();
  }

  void init();
}

main();
