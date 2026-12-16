import dns from 'node:dns/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { searchAll } from './lib/search.js';
import { pickChart } from './lib/chart.js';
import { resolveUrl } from './lib/sources.js';
import { fetchLyric } from './lib/lyric.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sdkPath =
  process.env.DSH_PHONE_BACKEND_SDK ||
  path.resolve(__dirname, '../../../sdk/backend-sdk.js');

const { createBackendApp } = await import(pathToFileURL(sdkPath).href);

const MAX_BODY_BYTES = 1024 * 1024;
const PROXY_BASE = '../../api/apps/music/backend/proxy';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

function sendJson(res, status, payload) {
  if (res.writableEnded) return;
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) throw new Error('请求体过大');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

function isPrivateIp(rawIp) {
  const ip = String(rawIp || '').toLowerCase().replace(/^\[|\]$/g, '');
  const zoneIdx = ip.indexOf('%');
  const host = zoneIdx >= 0 ? ip.slice(0, zoneIdx) : ip;
  const v4Match = host.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  const check = v4Match ? v4Match[1] : host;
  if (net.isIPv4(check)) {
    const p = check.split('.').map(Number);
    if (p[0] === 0 || p[0] === 10 || p[0] === 127) return true;
    if (p[0] === 169 && p[1] === 254) return true;
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
    if (p[0] === 192 && p[1] === 168) return true;
    if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true;
    return false;
  }
  if (net.isIPv6(check)) {
    if (check === '::' || check === '::1') return true;
    if (/^(fc|fd|fe8|fe9|fea|feb)/i.test(check)) return true;
    return false;
  }
  return false;
}

async function isDisallowedHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true;
  if (net.isIP(host)) return isPrivateIp(host);
  try {
    const records = await dns.lookup(host, { all: true });
    if (!records || records.length === 0) return true;
    return records.some((r) => isPrivateIp(r.address));
  } catch {
    return true;
  }
}

function wrapCover(cover) {
  const text = String(cover || '').trim();
  if (!text || !/^https?:\/\//i.test(text)) return '';
  return `${PROXY_BASE}/cover?u=${encodeURIComponent(text)}`;
}

function decorateTrack(item) {
  if (!item) return item;
  return {
    ...item,
    cover: wrapCover(item.cover),
  };
}

function asTrack(value) {
  if (!value || typeof value !== 'object') return null;
  const platform = String(value.platform || '');
  const id = String(value.id || '');
  if (!platform || !id) return null;
  return {
    platform,
    id,
    mediaMid: String(value.mediaMid || ''),
    title: String(value.title || ''),
    artist: String(value.artist || ''),
    album: String(value.album || ''),
    duration: Number(value.duration) || 0,
  };
}

const methods = {
  async ping() {
    return { alive: true };
  },

  async chart(params) {
    const limit = Number(params?.limit);
    const count = Number.isFinite(limit) && limit > 0 && limit <= 30 ? Math.round(limit) : 12;
    const items = await pickChart(count);
    return { items: items.map(decorateTrack) };
  },

  async search(params) {
    const query = String(params?.q || '').trim();
    if (!query) throw new Error('请输入搜索关键词');
    const { items, errors } = await searchAll(query, 10);
    return { items: items.map(decorateTrack), errors };
  },

  async url(params) {
    const track = asTrack(params?.track);
    if (!track) throw new Error('缺少歌曲信息');
    const quality = typeof params?.quality === 'string' ? params.quality : undefined;
    const result = await resolveUrl({ ...track, quality });
    if (!result.ok) {
      throw new Error(result.error || '未能取得播放链接');
    }
    return {
      url: `${PROXY_BASE}/audio?u=${encodeURIComponent(result.url)}`,
      rawUrl: result.url,
      source: result.source,
      quality: result.quality,
    };
  },

  async lyric(params) {
    const track = asTrack(params?.track);
    if (!track) throw new Error('缺少歌曲信息');
    const result = await fetchLyric(track);
    if (!result.ok) {
      return { lines: [], hasTimeline: false, error: result.error };
    }
    return {
      lines: result.lines,
      hasTimeline: result.hasTimeline,
      from: result.from,
      fallback: result.fallback,
    };
  },
};

async function proxyStream(req, res, rawUrl, { defaultType, rangePass }) {
  let target;
  try {
    target = new URL(rawUrl || '');
  } catch {
    res.writeHead(400).end();
    return;
  }
  if (!/^https?:$/.test(target.protocol) || await isDisallowedHost(target.hostname)) {
    res.writeHead(403).end();
    return;
  }

  const headers = { 'User-Agent': USER_AGENT };
  if (rangePass && req.headers.range) {
    headers.Range = req.headers.range;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30_000);
  const onReqClose = () => controller.abort();
  req.on('close', onReqClose);

  let upstream;
  try {
    let currentUrl = target.href;
    for (let hop = 0; hop <= 5; hop += 1) {
      upstream = await fetch(currentUrl, {
        method: req.method === 'HEAD' ? 'HEAD' : 'GET',
        headers,
        redirect: 'manual',
        signal: controller.signal,
      });
      if (upstream.status >= 300 && upstream.status < 400) {
        const loc = upstream.headers.get('location');
        await upstream.body?.cancel?.().catch(() => {});
        if (!loc || hop === 5) {
          res.writeHead(502).end();
          return;
        }
        const nextUrl = new URL(loc, currentUrl);
        if (!/^https?:$/.test(nextUrl.protocol) || await isDisallowedHost(nextUrl.hostname)) {
          res.writeHead(403).end();
          return;
        }
        if (nextUrl.origin !== new URL(currentUrl).origin) {
          delete headers.Range;
        }
        currentUrl = nextUrl.href;
        continue;
      }
      break;
    }
  } catch (error) {
    clearTimeout(timeout);
    req.off('close', onReqClose);
    sendJson(res, 502, { ok: false, error: error?.message || '上游媒体连接失败' });
    return;
  }

  const outHeaders = { 'cache-control': 'public, max-age=3600' };
  for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
    const val = upstream.headers.get(name);
    if (val) outHeaders[name] = val;
  }
  if (!outHeaders['content-type'] && defaultType) {
    outHeaders['content-type'] = defaultType;
  }

  res.writeHead(upstream.status, outHeaders);
  if (!upstream.body || req.method === 'HEAD') {
    clearTimeout(timeout);
    req.off('close', onReqClose);
    res.end();
    return;
  }

  const reader = upstream.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(Buffer.from(value));
    }
  } catch {
    // 忽略客户端断开
  } finally {
    clearTimeout(timeout);
    req.off('close', onReqClose);
    reader.cancel().catch(() => {});
    if (!res.writableEnded) res.end();
  }
}

const app = createBackendApp({
  async onHealth() {
    return { ok: true, appId: app.env.appId, pid: process.pid };
  },
  async onRequest(req, res, { url }) {
    if (url.pathname === '/api' && req.method === 'POST') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        return sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON' });
      }
      const methodName = String(body?.method || '').trim();
      const handler = methods[methodName];
      if (typeof handler !== 'function') {
        return sendJson(res, 404, { ok: false, error: `未知方法：${methodName}` });
      }
      try {
        const data = await handler(body?.params || {});
        return sendJson(res, 200, { ok: true, data });
      } catch (error) {
        return sendJson(res, 200, { ok: false, error: error?.message || '处理失败' });
      }
    }

    if (url.pathname === '/audio' && (req.method === 'GET' || req.method === 'HEAD')) {
      return proxyStream(req, res, url.searchParams.get('u') || '', {
        defaultType: 'audio/mpeg',
        rangePass: true,
      });
    }

    if (url.pathname === '/cover' && (req.method === 'GET' || req.method === 'HEAD')) {
      return proxyStream(req, res, url.searchParams.get('u') || '', {
        defaultType: 'image/jpeg',
        rangePass: false,
      });
    }
  },
});

await app.start();
