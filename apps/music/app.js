/**
 * DSH 小手机：音乐（支持在线搜歌、热歌榜、同步滚动歌词、收藏歌单与本地音频）
 */

const STORAGE_KEY_PREFS = 'music_prefs_v2';
const PLATFORM_LABELS = { tx: 'QQ', kw: '酷我', wy: '网易' };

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
  return (
    code === 'PERMISSION_DENIED' ||
    code === 'PERMISSION_REQUIRED' ||
    code === 'USER_REJECTED_SILENT' ||
    code === 'NOT_DECLARED'
  );
}

function formatDuration(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return '00:00';
  const total = Math.floor(sec);
  const mm = String(Math.floor(total / 60)).padStart(2, '0');
  const ss = String(total % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '未知';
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

function main() {
  const sdk = window.PhoneSDK;
  if (!sdk) return;

  const audioEl = document.getElementById('audio-player');
  sdk.audio.bindMediaElement(audioEl);

  const state = {
    tab: 'chart', // 'chart' | 'search' | 'favorites' | 'local'
    chartTracks: [],
    searchTracks: [],
    localTracks: [...BUILTIN_TRACKS],
    favorites: [],
    currentTrack: null,
    currentIndex: -1,
    activeListName: 'local',
    isPlaying: false,
    loopTrack: false,
    bgKeepAlive: false,
    seeking: false,
    lyrics: [],
    lyricHasTimeline: false,
    activeLyricIdx: -1,
    blobUrls: [],
    loadSeq: 0,
  };

  const els = {
    bgBadge: document.getElementById('bg-badge'),
    btnBgKeepAlive: document.getElementById('btn-bg-keepalive'),
    banner: document.getElementById('degrade-banner'),
    bannerText: document.getElementById('degrade-banner-text'),
    btnAuthBackend: document.getElementById('btn-auth-backend'),
    btnCloseBanner: document.getElementById('btn-close-banner'),
    discArt: document.getElementById('disc-art'),
    coverImg: document.getElementById('cover-img'),
    discInner: document.getElementById('disc-inner'),
    eqBars: document.getElementById('eq-bars'),
    trackTitle: document.getElementById('track-title'),
    trackSubtitle: document.getElementById('track-subtitle'),
    seekBar: document.getElementById('seek-bar'),
    timeCurrent: document.getElementById('time-current'),
    timeTotal: document.getElementById('time-total'),
    btnLoop: document.getElementById('btn-loop'),
    btnPrev: document.getElementById('btn-prev'),
    btnPlay: document.getElementById('btn-play'),
    btnNext: document.getElementById('btn-next'),
    btnFav: document.getElementById('btn-fav'),
    btnProbe: document.getElementById('btn-probe'),
    lyricsCard: document.getElementById('lyrics-card'),
    lyricSource: document.getElementById('lyric-source'),
    lyricsScroll: document.getElementById('lyrics-scroll'),
    volumeEffective: document.getElementById('volume-effective'),
    volumeDetail: document.getElementById('volume-detail'),
    incomingMemo: document.getElementById('incoming-memo'),
    incomingMemoTitle: document.getElementById('incoming-memo-title'),
    incomingMemoBody: document.getElementById('incoming-memo-body'),
    btnClearMemo: document.getElementById('btn-clear-memo'),
    searchForm: document.getElementById('search-form'),
    searchInput: document.getElementById('search-input'),
    btnHotChart: document.getElementById('btn-hot-chart'),
    btnTabFavs: document.getElementById('btn-tab-favs'),
    btnPickAudio: document.getElementById('btn-pick-audio'),
    probeCard: document.getElementById('probe-card'),
    probeOutput: document.getElementById('probe-output'),
    btnCloseProbe: document.getElementById('btn-close-probe'),
    listTitle: document.getElementById('list-title'),
    playlistCount: document.getElementById('playlist-count'),
    playlist: document.getElementById('playlist'),
    toastHost: document.getElementById('toast-host'),
  };

  function showToast(message, isError = false) {
    const item = document.createElement('div');
    item.className = `mu-toast${isError ? ' is-error' : ''}`;
    item.textContent = message;
    els.toastHost.appendChild(item);
    setTimeout(() => item.remove(), 2600);
  }

  function showBanner(text, { showAuth = false } = {}) {
    els.bannerText.textContent = text;
    els.btnAuthBackend.classList.toggle('hidden', !showAuth);
    els.banner.classList.remove('hidden');
  }

  function hideBanner() {
    els.banner.classList.add('hidden');
  }

  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme === 'dark' ? 'dark' : 'light');
  }

  function activeTracksForTab(tab = state.tab) {
    if (tab === 'search') return state.searchTracks;
    if (tab === 'favorites') return state.favorites;
    if (tab === 'chart') return state.chartTracks.length > 0 ? state.chartTracks : state.localTracks;
    return state.localTracks;
  }

  function isFavorite(track) {
    const k = trackKey(track);
    return k ? state.favorites.some((f) => trackKey(f) === k) : false;
  }

  function syncFavButton() {
    const fav = isFavorite(state.currentTrack);
    els.btnFav.textContent = fav ? '♥' : '♡';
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

  function updateVolumeDisplay(vol) {
    const v = vol || sdk.audio.getVolumeState();
    const masterPct = Math.round((v.masterVolume ?? 1) * 100);
    const appPct = Math.round((v.appVolume ?? 1) * 100);
    const effPct = Math.round((v.effectiveVolume ?? 1) * 100);
    const muted = Boolean(v.masterMuted || v.appMuted);

    els.volumeEffective.textContent = muted ? '已静音 (0%)' : `${effPct}%`;
    if (v.masterMuted) els.volumeDetail.textContent = '小手机总音量已静音';
    else if (v.appMuted) els.volumeDetail.textContent = '音乐独立音量已静音';
    else els.volumeDetail.textContent = `总音量 ${masterPct}% × 音乐音量 ${appPct}% = ${effPct}%`;
  }

  function updateBackgroundUi() {
    els.bgBadge.textContent = state.bgKeepAlive ? '后台保活中' : '前台播放';
    els.bgBadge.classList.toggle('is-on', state.bgKeepAlive);
    els.btnBgKeepAlive.textContent = state.bgKeepAlive ? '后台保活：开' : '后台保活：关';
    els.btnBgKeepAlive.classList.toggle('is-active', state.bgKeepAlive);
  }

  function updatePlayStateUi() {
    const playing = !audioEl.paused && !audioEl.ended;
    state.isPlaying = playing;
    els.btnPlay.textContent = playing ? '⏸' : '▶';
    els.discArt.classList.toggle('is-playing', playing);
    els.eqBars.classList.toggle('is-playing', playing);
    els.btnLoop.classList.toggle('is-active', state.loopTrack);
  }

  function setCoverArt(coverUrl) {
    if (coverUrl) {
      els.coverImg.src = coverUrl;
      els.coverImg.classList.remove('hidden');
      els.discInner.classList.add('hidden');
      els.coverImg.onerror = () => {
        els.coverImg.classList.add('hidden');
        els.discInner.classList.remove('hidden');
      };
    } else {
      els.coverImg.classList.add('hidden');
      els.coverImg.removeAttribute('src');
      els.discInner.classList.remove('hidden');
    }
  }

  function renderLyrics() {
    if (!state.lyrics || state.lyrics.length === 0) {
      els.lyricsCard.classList.add('hidden');
      els.lyricsScroll.innerHTML = '';
      return;
    }
    els.lyricsCard.classList.remove('hidden');
    els.lyricsScroll.innerHTML = '';
    state.lyrics.forEach((line, idx) => {
      const p = document.createElement('p');
      p.className = `mu-lyric-line${idx === state.activeLyricIdx ? ' is-active' : ''}`;
      p.dataset.idx = String(idx);
      p.textContent = line.text;
      els.lyricsScroll.appendChild(p);
    });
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
      rows[nextIdx].scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }

  function renderPlaylist() {
    const tracks = activeTracksForTab(state.tab);
    const titles = {
      chart: state.chartTracks.length > 0 ? '随便听听 · 热门榜单' : '本地内置与自选',
      search: `搜索结果`,
      favorites: '我的收藏',
      local: '本地曲库',
    };
    els.listTitle.textContent = titles[state.tab] || '播放列表';
    els.playlistCount.textContent = `${tracks.length} 首`;
    els.playlist.innerHTML = '';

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
      } else {
        tag.className = 'mu-track-tag';
        tag.textContent = track.sourceType === 'picked' ? '本地' : '内置';
      }

      li.append(info, tag);
      li.addEventListener('click', () => {
        void playTrackFromList(tracks, idx);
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

  async function playTrackFromList(list, index, { autoplay = true } = {}) {
    if (!Array.isArray(list) || index < 0 || index >= list.length) return;
    const seq = ++state.loadSeq;
    const track = list[index];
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

    let playSrc = track.src || '';
    if (track.platform && track.id && !playSrc) {
      els.trackSubtitle.textContent = `${track.artist || ''} · 正在解析音质...`;
      try {
        const res = await callBackend('url', { track });
        if (seq !== state.loadSeq) return;
        playSrc = res.url;
        els.trackSubtitle.textContent = track.artist || '在线曲库';
      } catch (err) {
        if (seq !== state.loadSeq) return;
        els.trackSubtitle.textContent = track.artist || '';
        showToast(err?.message || '这首歌暂时拿不到播放地址', true);
        return;
      }
    }

    if (!playSrc) return;
    audioEl.loop = state.loopTrack;
    audioEl.src = playSrc;
    if (autoplay) {
      await playCurrentTrack();
    } else {
      updatePlayStateUi();
    }
  }

  async function playCurrentTrack() {
    try {
      await audioEl.play();
      updatePlayStateUi();
      savePrefs();
    } catch (err) {
      updatePlayStateUi();
      showToast(`无法播放：${err?.message || '音频源不可用'}`, true);
    }
  }

  function togglePlay() {
    if (!audioEl.src) {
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

  async function savePrefs() {
    try {
      await sdk.storage.set(STORAGE_KEY_PREFS, {
        loopTrack: state.loopTrack,
        bgKeepAliveWanted: state.bgKeepAlive,
        favorites: state.favorites.slice(0, 100),
      });
    } catch {
      // 忽略存储未开启
    }
  }

  async function loadChart({ notifyOnAuth = false } = {}) {
    state.tab = 'chart';
    try {
      const data = await callBackend('chart', { limit: 12 });
      state.chartTracks = Array.isArray(data?.items) ? data.items : [];
      hideBanner();
      renderPlaylist();
      if (!state.currentTrack && state.chartTracks.length > 0) {
        state.currentTrack = state.chartTracks[0];
        els.trackTitle.textContent = state.chartTracks[0].title;
        els.trackSubtitle.textContent = state.chartTracks[0].artist;
        setCoverArt(state.chartTracks[0].cover || '');
        syncFavButton();
      }
      return true;
    } catch (err) {
      if (isPermissionError(err)) {
        showBanner('未开启“本地后台服务”权限，当前仅显示本地曲库；点击授权即可在线搜歌听歌。', {
          showAuth: true,
        });
        if (notifyOnAuth) showToast('需要开启 system.localBackend 权限', true);
      } else {
        showBanner(`在线榜暂时加载失败（${err?.message || '网络波动'}），本地歌曲仍可正常听。`);
      }
      renderPlaylist();
      return false;
    }
  }

  async function runSearch(query) {
    const q = String(query || '').trim();
    if (!q) return;
    state.tab = 'search';
    els.listTitle.textContent = `搜索 “${q}”...`;
    try {
      const data = await callBackend('search', { q });
      state.searchTracks = Array.isArray(data?.items) ? data.items : [];
      hideBanner();
      renderPlaylist();
      if (state.searchTracks.length === 0) {
        showToast('没有搜到匹配的歌曲');
      }
    } catch (err) {
      if (isPermissionError(err)) {
        showBanner('请先授权开启音乐在线服务，再搜索全网歌曲。', { showAuth: true });
      } else {
        showToast(`搜索失败：${err?.message || '请稍后重试'}`, true);
      }
      renderPlaylist();
    }
  }

  async function setBackgroundKeepAlive(enabled, { silentIfDenied = false } = {}) {
    try {
      await sdk.lifecycle.setBackgroundKeepAlive(Boolean(enabled));
      state.bgKeepAlive = Boolean(enabled);
      updateBackgroundUi();
      savePrefs();
      if (!silentIfDenied) showToast(state.bgKeepAlive ? '已开启后台播放保活' : '已关闭后台播放保活');
    } catch (err) {
      state.bgKeepAlive = false;
      updateBackgroundUi();
      if (!silentIfDenied && isPermissionError(err)) {
        showBanner('未获得“后台继续运行”权限：切回桌面可能会停播。');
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
      const mime = picked.mime || 'audio/mpeg';
      const blobUrl = URL.createObjectURL(new Blob([buf], { type: mime }));
      state.blobUrls.push(blobUrl);

      const newTrack = {
        id: `picked_${Date.now()}`,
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
        showToast('需要 files.pickSingle 权限', true);
      } else {
        showToast(`读取本地音频失败：${err.message}`, true);
      }
    }
  }

  async function handleProbeTrack() {
    const track = state.currentTrack;
    if (!track) return;

    const lines = [
      `曲目：${track.title}`,
      `歌手：${track.artist || '未知'}`,
    ];
    if (track.platform) lines.push(`平台：${PLATFORM_LABELS[track.platform] || track.platform}`);
    if (track.techSummary) lines.push(`格式：${track.techSummary}`);

    if (track.sourceType === 'picked' && track.handle) {
      try {
        const res = await sdk.tools.runMedia({ action: 'media.probe', input: track.handle });
        const fmt = res?.probe?.format || {};
        const aStream = (res?.probe?.streams || []).find((s) => s.codec_type === 'audio') || {};
        lines.push(`编码：${aStream.codec_name || '未知'} | 采样率：${aStream.sample_rate || '未知'} Hz`);
        lines.push(`时长：${Number(fmt.duration || 0).toFixed(2)} 秒`);
      } catch (err) {
        if (isPermissionError(err)) showToast('未授权“受控媒体工具”权限，仅显示基础信息');
      }
    }
    els.probeOutput.textContent = lines.join('\n');
    els.probeCard.classList.remove('hidden');
  }

  function bindEvents() {
    els.btnPlay.addEventListener('click', togglePlay);
    els.btnPrev.addEventListener('click', () => playOffset(-1));
    els.btnNext.addEventListener('click', () => playOffset(1));
    els.btnLoop.addEventListener('click', () => {
      state.loopTrack = !state.loopTrack;
      audioEl.loop = state.loopTrack;
      updatePlayStateUi();
      savePrefs();
      showToast(state.loopTrack ? '已开启单曲循环' : '已切为顺序播放');
    });
    els.btnFav.addEventListener('click', () => {
      if (!state.currentTrack) return;
      const key = trackKey(state.currentTrack);
      const exists = state.favorites.some((f) => trackKey(f) === key);
      if (exists) {
        state.favorites = state.favorites.filter((f) => trackKey(f) !== key);
        showToast('已取消收藏');
      } else {
        state.favorites.unshift({ ...state.currentTrack, src: '' });
        showToast('已收藏到我的歌单');
      }
      syncFavButton();
      savePrefs();
      if (state.tab === 'favorites') renderPlaylist();
    });

    els.btnBgKeepAlive.addEventListener('click', () => setBackgroundKeepAlive(!state.bgKeepAlive));
    els.btnPickAudio.addEventListener('click', handlePickLocalAudio);
    els.btnHotChart.addEventListener('click', () => void loadChart({ notifyOnAuth: true }));
    els.btnTabFavs.addEventListener('click', () => {
      state.tab = 'favorites';
      renderPlaylist();
    });
    els.searchForm.addEventListener('submit', (e) => {
      e.preventDefault();
      void runSearch(els.searchInput.value);
    });
    els.btnAuthBackend.addEventListener('click', () => void loadChart({ notifyOnAuth: true }));
    els.btnProbe.addEventListener('click', handleProbeTrack);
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
      if (Number.isFinite(audioEl.duration)) {
        els.timeTotal.textContent = formatDuration(audioEl.duration);
      }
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

    for (const btn of document.querySelectorAll('[data-win-mode]')) {
      btn.addEventListener('click', async () => {
        try {
          await sdk.ui.requestWindowMode(btn.dataset.winMode);
        } catch {
          showToast('窗口形态切换未获授权', true);
        }
      });
    }
    window.addEventListener('beforeunload', () => {
      for (const url of state.blobUrls) URL.revokeObjectURL(url);
    });
  }

  function bindSdkEvents() {
    sdk.events.on('themeChanged', (payload) => {
      if (payload?.theme) applyTheme(payload.theme);
    });
    sdk.events.on('volumeChanged', (vol) => updateVolumeDisplay(vol));
    sdk.events.on('permissionChanged', (payload) => {
      if (payload?.permissionId === 'lifecycle.background' && payload.state !== 'allow') {
        state.bgKeepAlive = false;
        updateBackgroundUi();
      }
      if (payload?.permissionId === 'system.localBackend' && payload.state === 'allow') {
        void loadChart();
      }
    });
    sdk.events.on('appDataReceived', (ev) => {
      const data = ev?.data;
      if (!data) return;
      const title = typeof data === 'object' && data.title ? data.title : `来自 ${ev.fromAppId || '应用'}`;
      const body =
        typeof data === 'string'
          ? data
          : typeof data === 'object' && data.content
            ? data.content
            : JSON.stringify(data, null, 2);
      els.incomingMemoTitle.textContent = `📩 ${title}`;
      els.incomingMemoBody.textContent = body;
      els.incomingMemo.classList.remove('hidden');
      showToast(`收到来自 ${ev.fromAppId || '其他应用'} 的分享内容`);
    });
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

    try {
      const prefs = await sdk.storage.get(STORAGE_KEY_PREFS);
      if (prefs && typeof prefs.loopTrack === 'boolean') state.loopTrack = prefs.loopTrack;
      if (Array.isArray(prefs?.favorites)) state.favorites = prefs.favorites;
      if (prefs?.bgKeepAliveWanted) await setBackgroundKeepAlive(true, { silentIfDenied: true });
    } catch {
      // 忽略存储读取失败
    }

    updateVolumeDisplay();
    updateBackgroundUi();
    updatePlayStateUi();

    const loaded = await loadChart();
    if (!loaded && state.localTracks.length > 0) {
      await playTrackFromList(state.localTracks, 0, { autoplay: false });
    }
  }

  void init();
}

main();
