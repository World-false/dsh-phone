// 歌词。
//
// 音源脚本不提供歌词（它只声明了「取直链」一个动作），洛雪的歌词也是 app 自己拿的。
// 所以这里直接打三家平台的歌词接口：酷我给逐行时间、QQ 给 LRC 文本、网易也给 LRC。
// 同平台拿不到时，换另外两家按「歌名 + 歌手」重新搜一次再取。
import { searchAll } from './search.js';

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const TIMEOUT_MS = 12000;

const TIME_TAG = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;

/** LRC 开头的 [ti:]/[ar:]/[al:]/[by:]/[offset:] 这类元信息，不是唱词，先剥掉。 */
const METADATA_TAG = /\[[a-zA-Z#]+:[^\]]*\]/g;

async function fetchJson(url, headers = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT, ...headers },
      signal: controller.signal,
      redirect: 'follow',
    });
    if (!response.ok) throw new Error(`http ${response.status}`);
    const body = await response.text();
    try {
      return JSON.parse(body);
    } catch {
      // QQ 的歌词接口偶尔回 JSONP
      const start = body.indexOf('(');
      const end = body.lastIndexOf(')');
      if (start >= 0 && end > start) return JSON.parse(body.slice(start + 1, end));
      throw new Error('不是 JSON');
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * LRC 文本 → 带时间的行。一行可以带多个时间戳（重复副歌），各自算一行。
 * 没有时间戳的（纯文本歌词）整段按一行返回，由界面决定怎么显示。
 */
export function parseLrc(raw) {
  const lines = [];
  for (const source of String(raw || '').split(/\r?\n/)) {
    const stripped = source.replace(METADATA_TAG, '');
    const stamps = [];
    let last = 0;
    TIME_TAG.lastIndex = 0;
    let match = TIME_TAG.exec(stripped);
    while (match !== null) {
      const minutes = Number(match[1]);
      const seconds = Number(match[2]);
      const fraction = match[3] === undefined ? 0 : Number(match[3]) / 10 ** match[3].length;
      stamps.push(minutes * 60 + seconds + fraction);
      last = TIME_TAG.lastIndex;
      match = TIME_TAG.exec(stripped);
    }
    const text = stripped.slice(last).trim();
    if (text === '') continue;
    if (stamps.length === 0) {
      lines.push({ t: 0, text });
      continue;
    }
    for (const t of stamps) lines.push({ t, text });
  }
  lines.sort((left, right) => left.t - right.t);
  const hasTimeline = lines.length > 1 && lines.some((line) => line.t > 0);
  return { lines, hasTimeline };
}

async function lyricKw(id) {
  const payload = await fetchJson(`https://m.kuwo.cn/newh5/singles/songinfoandlrc?musicId=${encodeURIComponent(id)}`, {
    Referer: 'https://m.kuwo.cn/',
  });
  const list = payload && payload.data && payload.data.lrclist;
  if (!Array.isArray(list) || list.length === 0) return null;
  const lines = list
    .map((item) => ({ t: Number(item.time) || 0, text: String(item.lineLyric || '').trim() }))
    .filter((line) => line.text !== '');
  return lines.length === 0 ? null : { lines, hasTimeline: lines.some((line) => line.t > 0) };
}

async function lyricTx(id) {
  const url =
    'https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg' +
    `?songmid=${encodeURIComponent(id)}&format=json&nobase64=1&g_tk=5381`;
  const payload = await fetchJson(url, { Referer: 'https://y.qq.com/portal/player.html' });
  const raw = payload && payload.lyric;
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  const parsed = parseLrc(raw);
  return parsed.lines.length === 0 ? null : parsed;
}

async function lyricWy(id) {
  const payload = await fetchJson(`https://music.163.com/api/song/lyric?id=${encodeURIComponent(id)}&lv=1&kv=1&tv=-1`, {
    Referer: 'https://music.163.com/',
  });
  const raw = payload && payload.lrc && payload.lrc.lyric;
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  const parsed = parseLrc(raw);
  return parsed.lines.length === 0 ? null : parsed;
}

const BY_PLATFORM = { kw: lyricKw, tx: lyricTx, wy: lyricWy };

/**
 * 取一首歌的歌词。
 *
 * @param {{platform: string, id: string, title?: string, artist?: string}} track
 * @returns {Promise<{ok: true, lines: Array<{t: number, text: string}>, hasTimeline: boolean,
 *                    from: string, fallback: boolean} | {ok: false, error: string}>}
 */
export async function fetchLyric(track) {
  const platform = String(track.platform || '');
  const id = String(track.id || '');
  const handler = BY_PLATFORM[platform];

  if (handler !== undefined && id !== '') {
    try {
      const own = await handler(id);
      if (own !== null && own.lines.length > 0) {
        return { ok: true, lines: own.lines, hasTimeline: own.hasTimeline, from: platform, fallback: false };
      }
    } catch {
      /* 落到跨平台兜底 */
    }
  }

  const title = String(track.title || '').trim();
  const artist = String(track.artist || '').trim();
  if (title === '') return { ok: false, error: '同平台歌词为空，且没有歌名可供跨平台兜底' };

  try {
    const { items } = await searchAll(`${title} ${artist}`.trim(), 2);
    for (const candidate of items) {
      if (candidate.platform === platform) continue;
      const handler = BY_PLATFORM[candidate.platform];
      if (handler === undefined) continue;
      try {
        const found = await handler(candidate.id);
        if (found !== null && found.lines.length > 0) {
          return { ok: true, lines: found.lines, hasTimeline: found.hasTimeline, from: candidate.platform, fallback: true };
        }
      } catch {
        /* 换下一个候选 */
      }
    }
  } catch {
    /* 搜索失败就算了 */
  }

  return { ok: false, error: '没有找到歌词' };
}
