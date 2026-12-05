// 热门推荐：「随便听听」用。
//
// 三家平台都有公开榜单接口，逐个试出来的：
//   QQ   toplist_cp topid=26（热歌榜），带 albummid，能拼封面
//   酷我 kbangserver id=16（热歌榜），条目里没有图，只能给文字
//   网易 playlist/detail id=3778678（热歌榜），带 picUrl
// 榜单是按天更新的，缓存十分钟足够，不用每次开面板都去拉。
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const CHART_TIMEOUT_MS = 12000;
const CACHE_TTL_MS = 10 * 60 * 1000;
const POOL_SIZE = 40;

/** 榜单地址。想换榜就改这里的 id。 */
const CHARTS = [
  { platform: 'tx', label: 'QQ 热歌榜', url: 'https://c.y.qq.com/v8/fcg-bin/fcg_v8_toplist_cp.fcg?topid=26&format=json&inCharset=utf8&outCharset=utf-8&notice=0&platform=yqq&needNewCode=0&song_begin=0&song_num=40', referer: 'https://y.qq.com/' },
  { platform: 'kw', label: '酷我热歌榜', url: 'http://kbangserver.kuwo.cn/ksong.s?from=pc&fmt=json&pn=0&rn=40&type=bang&data=content&id=16&show_copyright_off=1', referer: 'http://www.kuwo.cn/' },
  { platform: 'wy', label: '网易热歌榜', url: 'https://music.163.com/api/playlist/detail?id=3778678', referer: 'https://music.163.com/' },
];

let cache = { at: 0, pool: [] };

function decodeEntities(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function text(value) {
  return decodeEntities(typeof value === 'string' ? value : '').trim();
}

function seconds(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return 0;
  return number > 36000 ? Math.round(number / 1000) : Math.round(number);
}

async function fetchJson(url, referer) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CHART_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT, Referer: referer },
      signal: controller.signal,
      redirect: 'follow',
    });
    return JSON.parse(await response.text());
  } finally {
    clearTimeout(timer);
  }
}

function mapQq(payload) {
  const list = payload && payload.songlist;
  if (!Array.isArray(list)) return [];
  return list
    .map((entry) => {
      const item = entry && entry.data;
      if (!item) return null;
      const mid = text(item.songmid);
      if (mid === '') return null;
      const singers = (item.singer || []).map((one) => text(one && one.name)).filter(Boolean);
      const albumMid = text(item.albummid);
      return {
        key: `tx:${mid}`,
        platform: 'tx',
        id: mid,
        mediaMid: text(item.strMediaMid) || mid,
        title: text(item.songname),
        artist: singers.join(' / '),
        album: text(item.albumname),
        duration: seconds(item.interval),
        cover: albumMid === '' ? '' : `https://y.gtimg.cn/music/photo_new/T002R300x300M000${albumMid}.jpg`,
      };
    })
    .filter(Boolean);
}

function mapKw(payload) {
  const list = payload && payload.musiclist;
  if (!Array.isArray(list)) return [];
  return list
    .map((item) => {
      const id = text(item.id || item.rid);
      if (id === '') return null;
      return {
        key: `kw:${id}`,
        platform: 'kw',
        id,
        mediaMid: '',
        title: text(item.name),
        artist: text(item.artist),
        album: text(item.album),
        // 榜单条目不带宽高，但有 song_duration 和 duration 两个字段，取像秒的那个
        duration: seconds(Number(item.song_duration) > 0 ? item.song_duration : item.duration),
        cover: '',
      };
    })
    .filter(Boolean);
}

function mapWy(payload) {
  const list = payload && payload.result && payload.result.tracks;
  if (!Array.isArray(list)) return [];
  return list
    .map((item) => {
      const id = String(item.id === undefined || item.id === null ? '' : item.id);
      if (id === '') return null;
      const singers = (item.artists || item.ar || []).map((one) => text(one && one.name)).filter(Boolean);
      const album = item.album || item.al || {};
      return {
        key: `wy:${id}`,
        platform: 'wy',
        id,
        mediaMid: '',
        title: text(item.name),
        artist: singers.join(' / '),
        album: text(album.name),
        duration: seconds(item.duration || item.dt),
        cover: text(album.picUrl),
      };
    })
    .filter(Boolean);
}

const MAPPERS = { tx: mapQq, kw: mapKw, wy: mapWy };

/**
 * 拉三家榜单混成一池。某一家挂了不影响另外两家；全挂了就返回空池。
 * 结果缓存十分钟。
 */
async function getPool() {
  if (cache.pool.length > 0 && Date.now() - cache.at < CACHE_TTL_MS) return cache.pool;

  const settled = await Promise.allSettled(CHARTS.map((chart) => fetchJson(chart.url, chart.referer)));
  const buckets = { tx: [], kw: [], wy: [] };
  settled.forEach((result, i) => {
    if (result.status !== 'fulfilled') return;
    try {
      buckets[CHARTS[i].platform] = MAPPERS[CHARTS[i].platform](result.value);
    } catch {
      /* 结构变了就当这家没货 */
    }
  });

  // 轮流取，避免一家的歌把池子占满
  const pool = [];
  const longest = Math.max(...Object.values(buckets).map((list) => list.length), 0);
  for (let rank = 0; rank < longest; rank += 1) {
    for (const platform of ['tx', 'kw', 'wy']) {
      const item = buckets[platform][rank];
      if (item) pool.push(item);
    }
  }

  if (pool.length > 0) cache = { at: Date.now(), pool };
  return pool;
}

/** 随机挑 limit 首。每次开面板挑一次，所以每次都换一批。 */
export async function pickChart(limit = 12) {
  const pool = await getPool();
  if (pool.length === 0) return [];
  const copy = pool.slice(0, POOL_SIZE);
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy.slice(0, limit);
}
