/**
 * 明文直连音源解析器：分别对接 QQ / 酷我 / 网易三平台实时可用接口。
 */
const TIMEOUT_MS = 12_000;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

async function fetchJson(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(TIMEOUT_MS),
    redirect: 'follow',
  });
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`接口返回非 JSON (${res.status})`);
  }
}

async function resolveTxUrl(track, quality) {
  const mid = encodeURIComponent(String(track.id || track.songmid || ''));
  const data = await fetchJson(`https://tang.api.s01s.cn/music_open_api.php?mid=${mid}`);
  const candidates =
    quality === '128k'
      ? [data?.song_play_url_standard, data?.song_play_url_hq, data?.song_play_url]
      : [data?.song_play_url_hq, data?.song_play_url, data?.song_play_url_standard];
  const url = candidates.find((u) => typeof u === 'string' && u.startsWith('http'));
  if (!url) throw new Error('QQ 音源未返回有效播放地址');
  return url;
}

async function resolveKwUrl(track, quality) {
  const rid = encodeURIComponent(String(track.id || track.songmid || '').replace(/^MUSIC_/, ''));
  const br = quality === '128k' ? '128kmp3' : '320kmp3';
  const sources = ['kwplayercar_ar_6.0.1.0_apk_ke.apk', 'kwplayercar_ar_6.0.0.9_B_jiak.apk'];
  let lastErr;
  for (const srcTag of sources) {
    try {
      const api = `https://nmobi.kuwo.cn/mobi.s?f=web&type=convert_url_with_sign&br=${br}&rid=${rid}&source=${srcTag}`;
      const json = await fetchJson(api);
      const url = json?.data?.url;
      if (typeof url === 'string' && url.startsWith('http')) {
        return url;
      }
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('酷我音源未返回有效播放地址');
}

async function resolveWyUrl(track, quality) {
  const id = encodeURIComponent(String(track.id || ''));
  const level = quality === '128k' ? 'standard' : 'exhigh';
  const hosts = ['https://musicapi.haitangw.net', 'https://music.haitangw.cc'];
  let lastErr;
  for (const host of hosts) {
    try {
      const json = await fetchJson(`${host}/music/wy_song_kw.php?type=json&id=${id}&level=${level}`);
      const url = json?.data?.url;
      if (typeof url === 'string' && url.startsWith('http')) {
        return url;
      }
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('网易音源未返回有效播放地址');
}

export async function askDirectUrl({ platform, track, quality = '320k' }) {
  if (platform === 'tx') return resolveTxUrl(track, quality);
  if (platform === 'kw') return resolveKwUrl(track, quality);
  if (platform === 'wy') return resolveWyUrl(track, quality);
  throw new Error(`暂不支持平台 ${platform}`);
}
