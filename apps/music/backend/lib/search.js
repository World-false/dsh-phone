// 三家平台的搜索。
//
// 音源脚本只负责「取直链」，搜索不在它能力范围内（洛雪 app 自己内置了搜索，脚本里没有）。
// 所以这一层要自己打各平台的公开搜索接口。实测能通的三家：QQ 音乐、酷我、网易云。
// 咪咕和酷狗不在这里：咪咕搜索接口直接回「路由请求不支持」，酷狗的取链接实测是挂的。
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const SEARCH_TIMEOUT_MS = 12000;

export const PLATFORM_LABELS = Object.freeze({ kw: '酷我', tx: 'QQ', wy: '网易' });

/** 平台在结果里的顺序，靠前的先展示。 */
const PLATFORM_ORDER = ['tx', 'kw', 'wy'];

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
  // 有的平台给毫秒（网易 270738），有的给秒（QQ 269、酷我 "269"）
  return number > 36000 ? Math.round(number / 1000) : Math.round(number);
}

async function fetchText(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SEARCH_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      ...options,
      headers: { 'User-Agent': USER_AGENT, ...(options.headers || {}) },
      signal: controller.signal,
      redirect: 'follow',
    });
    const raw = Buffer.from(await response.arrayBuffer());
    return raw.toString('utf8');
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJson(url, options = {}) {
  const body = await fetchText(url, options);
  const trimmed = String(body || '').trim();
  try {
    const parsed = JSON.parse(trimmed);
    if (typeof parsed === 'string') {
      return JSON.parse(parsed);
    }
    return parsed;
  } catch {
    // 有的接口回 JSONP（callback({...})），剥掉外壳再解析
    const start = trimmed.indexOf('(');
    const end = trimmed.lastIndexOf(')');
    if (start >= 0 && end > start) {
      const inner = trimmed.slice(start + 1, end).replace(/;\s*$/, '');
      return JSON.parse(inner);
    }
    throw new Error('接口没有返回 JSON');
  }
}

function mapQqSong(item) {
  const mid = text(item.mid || item.songmid);
  const mediaMid = item.file && item.file.media_mid ? text(item.file.media_mid) : mid;
  const singers = (item.singer || []).map((one) => text(one && one.name)).filter(Boolean);
  const albumMid = text(item.album && item.album.mid);
  return {
    key: `tx:${mid}`,
    platform: 'tx',
    id: mid,
    mediaMid,
    title: text(item.title || item.name),
    artist: singers.join(' / '),
    album: text(item.album && (item.album.name || item.album.title)),
    duration: seconds(item.interval),
    // QQ 的封面地址是固定拼法，知道专辑 mid 就能拿
    cover: albumMid === '' ? '' : `https://y.gtimg.cn/music/photo_new/T002R300x300M000${albumMid}.jpg`,
  };
}

async function searchQQ(query, limit) {
  // 主接口：轻量、字段齐，但会被限流（限流时返回网页而不是 JSON）
  try {
    const url =
      'https://c.y.qq.com/soso/fcgi-bin/client_search_cp?format=json&cr=1&new_json=1' +
      `&p=1&n=${limit}&w=${encodeURIComponent(query)}`;
    const payload = await fetchJson(url, { headers: { Referer: 'https://y.qq.com/' } });
    const list = payload && payload.data && payload.data.song && payload.data.song.list;
    if (Array.isArray(list)) return list.map(mapQqSong);
  } catch {
    /* 落到备用接口 */
  }

  // 备用接口：和网页版搜索同一个入口，返回结构深一层
  const body = JSON.stringify({
    req_1: {
      method: 'DoSearchForQQMusicDesktop',
      module: 'music.search.SearchCgiService',
      param: { num_per_page: limit, page_num: 1, query, search_type: 0 },
    },
  });
  const payload = await fetchJson('https://u.y.qq.com/cgi-bin/musicu.fcg', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Referer: 'https://y.qq.com/' },
    body,
  });
  const list =
    payload && payload.req_1 && payload.req_1.data && payload.req_1.data.body && payload.req_1.data.body.song
      ? payload.req_1.data.body.song.list
      : null;
  if (!Array.isArray(list)) throw new Error('接口没有返回 JSON');
  return list.map(mapQqSong);
}

/** 酷我封面：接口给的是不带域名的短路径，补上协议和域名就是原图。 */
function kuwoCover(item) {
  const short = text(item.web_albumpic_short);
  if (short === '') return '';
  return `https://img1.kuwo.cn/star/albumcover/500/${short.replace(/^\d+\//, '')}`;
}

async function searchKw(query, limit) {
  const url =
    'http://search.kuwo.cn/r.s?client=kt&uid=1&ver=kwplayer_ar_9.2.2.1&vipver=1' +
    '&show_copyright_off=1&newver=1&ft=music&cluster=0&strategy=2012&encoding=utf8&rformat=json&mobi=1' +
    `&pn=0&rn=${limit}&all=${encodeURIComponent(query)}`;
  const payload = await fetchJson(url, { headers: { Referer: 'http://www.kuwo.cn/' } });
  const list = payload && payload.abslist;
  if (!Array.isArray(list)) return [];
  return list.map((item) => {
    const rawId = text(item.DC_TARGETID || item.MUSICRID).replace(/^MUSIC_/, '');
    return {
      key: `kw:${rawId}`,
      platform: 'kw',
      id: rawId,
      mediaMid: '',
      title: text(item.SONGNAME),
      artist: text(item.ARTIST),
      album: text(item.ALBUM),
      duration: seconds(item.DURATION),
      cover: kuwoCover(item),
    };
  });
}

async function searchWy(query, limit) {
  const url = `https://music.163.com/api/cloudsearch/pc?s=${encodeURIComponent(query)}&type=1&limit=${limit}&offset=0`;
  const payload = await fetchJson(url, { headers: { Referer: 'https://music.163.com/' } });
  const list = payload && payload.result && payload.result.songs;
  if (!Array.isArray(list)) return [];
  return list.map((item) => {
    const id = String(item.id === undefined || item.id === null ? '' : item.id);
    const singers = (item.ar || item.artists || []).map((one) => text(one && one.name)).filter(Boolean);
    return {
      key: `wy:${id}`,
      platform: 'wy',
      id,
      mediaMid: '',
      title: text(item.name),
      artist: singers.join(' / '),
      album: text(item.al && item.al.name) || text(item.album && item.album.name),
      duration: seconds(item.dt || item.duration),
      cover: text((item.al && item.al.picUrl) || (item.album && item.album.picUrl)),
    };
  });
}

const SEARCHERS = { tx: searchQQ, kw: searchKw, wy: searchWy };

/**
 * 三家并行搜，按「每家轮流出一条」的方式混排，避免一家把整个列表刷满。
 * 某一家挂了只记下原因，不影响另外两家。
 */
export async function searchAll(query, limitPerPlatform = 12) {
  const trimmed = String(query || '').trim();
  if (trimmed === '') return { items: [], errors: {} };

  const settled = await Promise.allSettled(
    PLATFORM_ORDER.map((platform) => SEARCHERS[platform](trimmed, limitPerPlatform)),
  );

  const buckets = {};
  const errors = {};
  settled.forEach((result, index) => {
    const platform = PLATFORM_ORDER[index];
    if (result.status === 'fulfilled') {
      buckets[platform] = result.value.filter((item) => item.id !== '');
    } else {
      buckets[platform] = [];
      errors[platform] = result.reason && result.reason.message ? result.reason.message : String(result.reason);
    }
  });

  const items = [];
  const longest = Math.max(...PLATFORM_ORDER.map((platform) => buckets[platform].length), 0);
  for (let rank = 0; rank < longest; rank += 1) {
    for (const platform of PLATFORM_ORDER) {
      const item = buckets[platform][rank];
      if (item) items.push(item);
    }
  }
  return { items, errors };
}
