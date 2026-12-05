import { askDirectUrl } from '../sources/direct.js';
import { askJuheUrl } from '../sources/juhe.js';
import { askGdStudioUrl } from '../sources/gdstudio.js';

const QUALITY_CHAIN = ['320k', '128k'];
const URL_CACHE_TTL_MS = 5 * 60 * 1000;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const urlCache = new Map();

function buildMusicInfo(platform, track) {
  const title = track.title || '';
  const artist = track.artist || '';
  const album = track.album || '';
  const duration = Number(track.duration) || 0;

  if (platform === 'kw') {
    const id = String(track.id || '');
    return {
      songmid: id,
      rid: Number(id) || id,
      musicrid: `MUSIC_${id}`,
      name: title,
      singer: artist,
      albumName: album,
      duration: String(duration),
    };
  }
  if (platform === 'tx') {
    const id = String(track.id || '');
    const mediaMid = String(track.mediaMid || id);
    return {
      songmid: id,
      songId: id,
      strMediaMid: mediaMid,
      media_mid: mediaMid,
      name: title,
      singer: artist,
      albumName: album,
      interval: String(duration),
    };
  }
  return {
    id: track.id,
    songmid: String(track.id || ''),
    name: title,
    singer: artist,
    albumName: album,
    duration,
  };
}

function looksLikeAudio(head) {
  if (!head || head.length < 4) return false;
  const magic = head.subarray(0, 4).toString('latin1');
  if (head.subarray(0, 3).toString('latin1') === 'ID3') return true;
  if (magic === 'fLaC' || magic === 'RIFF' || magic === 'OggS') return true;
  if (head.subarray(4, 8).toString('latin1') === 'ftyp') return true;
  if (head[0] === 0xff && (head[1] & 0xe0) === 0xe0) return true;
  return false;
}

export async function probeAudioUrl(url) {
  try {
    const response = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT, Range: 'bytes=0-2047' },
      signal: AbortSignal.timeout(15_000),
      redirect: 'follow',
    });
    const head = Buffer.from(await response.arrayBuffer());
    const contentRange = response.headers.get('content-range');
    const totalBytes = contentRange
      ? Number(String(contentRange).split('/')[1])
      : Number(response.headers.get('content-length') || 0);
    return {
      ok: response.ok || response.status === 206,
      status: response.status,
      isAudio: looksLikeAudio(head),
      totalBytes: Number.isFinite(totalBytes) ? totalBytes : 0,
    };
  } catch (error) {
    return { ok: false, status: 0, isAudio: false, totalBytes: 0, error: error?.message || String(error) };
  }
}

function cacheGet(key) {
  const hit = urlCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > URL_CACHE_TTL_MS) {
    urlCache.delete(key);
    return null;
  }
  return hit.url;
}

function cacheSet(key, url) {
  urlCache.set(key, { url, at: Date.now() });
  if (urlCache.size > 200) {
    const oldest = urlCache.keys().next().value;
    urlCache.delete(oldest);
  }
}

export async function resolveUrl(track) {
  const platform = String(track?.platform || '');
  const id = String(track?.id || '');
  if (!platform || !id) {
    return { ok: false, error: '缺少平台或歌曲 ID', tried: [] };
  }

  const qualities = track.quality
    ? [track.quality, ...QUALITY_CHAIN.filter((q) => q !== track.quality)]
    : QUALITY_CHAIN;

  const cacheKey = `${platform}:${id}:${qualities[0]}`;
  const cached = cacheGet(cacheKey);
  if (cached) {
    const probed = await probeAudioUrl(cached);
    if (probed.ok && probed.isAudio) {
      return { ok: true, url: cached, source: 'cache', quality: qualities[0] };
    }
    urlCache.delete(cacheKey);
  }

  const musicInfo = buildMusicInfo(platform, track);
  const duration = Number(track.duration) || 0;
  const tried = [];

  const resolvers = [
    { id: 'direct', run: (q) => askDirectUrl({ platform, track, quality: q }) },
    { id: 'juhe', run: (q) => askJuheUrl({ platform, musicInfo, quality: q }) },
    { id: 'gdstudio', run: (q) => askGdStudioUrl({ track, quality: q }) },
  ];

  for (const resolver of resolvers) {
    for (const quality of qualities) {
      try {
        const url = await resolver.run(quality);
        const probed = await probeAudioUrl(url);
        if (!probed.ok || !probed.isAudio) {
          tried.push({ source: resolver.id, quality, error: `链接不可用 (HTTP ${probed.status})` });
          continue;
        }
        if (duration > 60 && probed.totalBytes > 0 && probed.totalBytes < duration * 16000 * 0.6) {
          tried.push({ source: resolver.id, quality, error: '疑似试听片段，跳过' });
          continue;
        }
        cacheSet(cacheKey, url);
        return { ok: true, url, source: resolver.id, quality };
      } catch (error) {
        tried.push({ source: resolver.id, quality, error: error?.message || String(error) });
      }
    }
  }

  return { ok: false, error: tried[0]?.error || '未能拿到可用播放直链', tried };
}
