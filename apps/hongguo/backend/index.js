import { execFile } from 'node:child_process';
import { createDecipheriv, createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { createClient } from './sdk/openhongguo/index.js';
import {
  createClient as createHgClient,
  DEFAULT_UA,
  decryptCover,
  episodeId as makeEpisodeId,
  fetchMirrors,
  HGHUB_LINES,
  imageKind,
  isMediaHost,
  parseEpisodeId,
  probeLines,
} from './sdk/hghub/index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const sdkPath =
  process.env.DSH_PHONE_BACKEND_SDK ||
  resolve(__dirname, '../../../sdk/backend-sdk.js');

const { createBackendApp } = await import(pathToFileURL(sdkPath).href);

const HGHUB_SOURCE = 'hghub';
const SEARCH_TERMS = ['总裁', '重生', '逆袭'];
const STREAM_PREFERENCE = ['file', 'hls', 'dash'];
const MAX_RPC_BODY_BYTES = 64 * 1024;
const MEDIA_KEEP = 40;
const DEFAULT_CACHE_LIMIT_BYTES = 512 * 1024 * 1024;
const PROXY_BASE = '../../api/apps/hongguo/backend/proxy';

const ERROR_TEXT = {
  ANONYMOUS_LIMITED: '匿名设备暂时拿不到播放地址，请点重试再试',
  RATE_LIMITED: '请求太频繁，稍后再试',
  TRANSPORT: '网络请求失败，请检查网络连通性',
  CONTENT_UNAVAILABLE: '该剧集内容暂不可播',
  DEVICE_REJECTED: '匿名设备被拒绝，已准备重置',
};

function shortError(error) {
  const code = error?.code ? String(error.code) : 'UNKNOWN';
  return { code, message: ERROR_TEXT[code] ?? (error?.message ? String(error.message) : code) };
}

function proxyCoverUrl(raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return '';
  if (text.startsWith(PROXY_BASE)) return text;
  return `${PROXY_BASE}/cover?u=${encodeURIComponent(text)}`;
}

function safeId(id) {
  return /^[0-9A-Za-z_-]{1,64}$/.test(String(id ?? '')) ? String(id) : undefined;
}

function parseMediaSequence(playlistText) {
  const match = String(playlistText ?? '').match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/);
  return match ? Number(match[1]) : 0;
}

function buildSegmentIv(explicitHex, sequence) {
  if (explicitHex) {
    const clean = explicitHex.replace(/^0x/i, '').padStart(32, '0').slice(-32);
    return Buffer.from(clean, 'hex');
  }
  const buf = Buffer.alloc(16);
  buf.writeBigUInt64BE(BigInt(sequence), 8);
  return buf;
}

async function runPool(items, concurrency, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const count = Math.min(concurrency, items.length);
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (cursor < items.length) {
        const index = cursor;
        cursor += 1;
        results[index] = await worker(items[index], index);
      }
    }),
  );
  return results;
}

function fileProfileStore(filePath) {
  return {
    async load() {
      try {
        return await readFile(filePath, 'utf8');
      } catch (error) {
        if (error?.code === 'ENOENT') return null;
        throw error;
      }
    },
    async save(json) {
      await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
      const tmp = `${filePath}.${process.pid}.${Date.now().toString(36)}.tmp`;
      await writeFile(tmp, json, { mode: 0o600 });
      await rename(tmp, filePath);
    },
    async reset() {
      await rm(filePath, { force: true });
    },
  };
}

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
    if (total > MAX_RPC_BODY_BYTES) throw new Error('请求体太大');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  return text === '' ? {} : JSON.parse(text);
}

const sips = promisify(execFile).bind(null, 'sips');

function coverConverter(runFfmpeg) {
  if (process.platform === 'darwin') {
    return async (rawPath, outPath) => {
      await sips(['-s', 'format', 'jpeg', '-s', 'formatOptions', '70', '--resampleWidth', '240', rawPath, '--out', outPath]);
    };
  }
  return async (rawPath, outPath) => {
    const args = ['-v', 'error', '-y', '-i', rawPath, '-frames:v', '1', '-vf', 'scale=240:-2', '-q:v', '6', '-update', '1', outPath];
    await runFfmpeg(args, { timeout: 30_000 });
  };
}

function createHongguoService({ dataDir, cacheDir, cacheLimitBytes }) {
  const resolvedDir = dataDir || resolve(__dirname, '../.runtime-data');
  const resolvedCacheDir = cacheDir || join(resolvedDir, 'cache');
  const maxCacheBytes = Number(cacheLimitBytes) > 0 ? Number(cacheLimitBytes) : DEFAULT_CACHE_LIMIT_BYTES;
  const profilePath = join(resolvedDir, 'anonymous.json');
  const coverDir = join(resolvedCacheDir, 'covers');
  const mediaDir = join(resolvedCacheDir, 'media');

  async function cleanupPartialTempFiles() {
    for (const dir of [coverDir, mediaDir]) {
      try {
        const names = await readdir(dir);
        await Promise.all(
          names.filter((f) => f.includes('.part')).map((f) => rm(join(dir, f), { force: true }).catch(() => {})),
        );
      } catch {
        // 忽略首次目录未创建
      }
    }
  }
  void cleanupPartialTempFiles();

  const ffmpegBin =
    [
      process.env.FFMPEG_PATH || '',
      '/opt/homebrew/bin/ffmpeg',
      '/usr/local/bin/ffmpeg',
      '/usr/bin/ffmpeg',
      process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links', 'ffmpeg.exe') : '',
      process.env.ProgramFiles ? join(process.env.ProgramFiles, 'ffmpeg', 'bin', 'ffmpeg.exe') : '',
    ].find((p) => p && existsSync(p)) ?? 'ffmpeg';

  const execFfmpeg = promisify(execFile).bind(null, ffmpegBin);
  let ffmpegAvailable;

  async function hasFfmpeg() {
    if (ffmpegAvailable !== undefined) return ffmpegAvailable;
    try {
      await execFfmpeg(['-version'], { timeout: 5000 });
      ffmpegAvailable = true;
    } catch {
      ffmpegAvailable = false;
    }
    return ffmpegAvailable;
  }

  async function runFfmpeg(args, execOptions) {
    try {
      return await execFfmpeg(args, execOptions);
    } catch (error) {
      if (error?.code === 'ENOENT') {
        ffmpegAvailable = false;
        throw Object.assign(
          new Error('电脑上没有找到 ffmpeg，无法解密或转封装视频（Windows 可在终端运行 winget install Gyan.FFmpeg 安装）'),
          { code: 'FFMPEG_MISSING' },
        );
      }
      throw error;
    }
  }

  const convertCover = coverConverter(runFfmpeg);

  let clientPromise;
  function client() {
    clientPromise ??= createClient({
      profile: fileProfileStore(profilePath),
      retryAttempts: 2,
    }).catch((error) => {
      clientPromise = undefined;
      throw error;
    });
    return clientPromise;
  }

  async function requestStream(sdk, episodeId) {
    try {
      return { ...(await sdk.resolvePlayback(episodeId)), device: 'current' };
    } catch (error) {
      if (error?.code !== 'ANONYMOUS_LIMITED') throw error;
      await sdk.resetDevice();
      return { ...(await sdk.resolvePlayback(episodeId)), device: 'reset' };
    }
  }

  async function loadStream(episodeId) {
    const sdk = await client();
    let result = await requestStream(sdk, episodeId);
    if (!result?.playback?.streams?.length) {
      await sdk.resetDevice();
      result = await requestStream(sdk, episodeId);
    }
    if (!result?.playback?.streams?.length) {
      throw Object.assign(new Error('没有可播放的地址'), { code: 'ANONYMOUS_LIMITED' });
    }
    return result;
  }

  const mediaKeys = new Map();
  const hgJobsData = new Map();
  const remuxUrls = new Map();
  const mediaJobs = new Map();

  async function pruneMedia() {
    try {
      const entries = [];
      for (const dir of [mediaDir, coverDir]) {
        const names = await readdir(dir).catch(() => []);
        for (const f of names) {
          if (f.includes('.part')) continue;
          const full = join(dir, f);
          const s = await stat(full).catch(() => null);
          if (s && s.isFile()) {
            entries.push({ full, dir, name: f, size: s.size || 0, at: s.mtimeMs || 0 });
          }
        }
      }
      entries.sort((a, b) => b.at - a.at);
      let mediaCount = 0;
      let totalBytes = 0;
      for (const item of entries) {
        const isMedia = item.dir === mediaDir && item.name.endsWith('.mp4');
        if (isMedia) mediaCount += 1;
        totalBytes += item.size;
        if ((isMedia && mediaCount > MEDIA_KEEP) || totalBytes > maxCacheBytes) {
          await rm(item.full, { force: true }).catch(() => {});
          totalBytes -= item.size;
        }
      }
    } catch {
      // 忽略清理异常
    }
  }

  function rememberKey(episodeId, result, stream) {
    const key = result?.contentKey?.key;
    if (!key || !stream?.url) return false;
    mediaKeys.set(episodeId, { key, url: stream.url });
    return true;
  }

  async function fetchWithRetry(targetUrl, fetchOptions = {}, attempts = 3) {
    let lastError;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        const res = await fetch(targetUrl, { signal: AbortSignal.timeout(45_000), ...fetchOptions });
        if (!res.ok) {
          throw Object.assign(new Error(`CDN HTTP ${res.status}`), { status: res.status });
        }
        return Buffer.from(await res.arrayBuffer());
      } catch (error) {
        lastError = error;
        if (error?.status >= 400 && error?.status < 500) throw error;
        if (attempt + 1 < attempts) await new Promise((resolve) => setTimeout(resolve, 600 * (attempt + 1)));
      }
    }
    throw lastError;
  }

  async function decryptEpisode(episodeId) {
    const out = join(mediaDir, `${episodeId}.mp4`);
    if (existsSync(out)) return out;
    let job = mediaJobs.get(episodeId);
    if (job) return job;
    job = (async () => {
      let entry = mediaKeys.get(episodeId);
      if (!entry) {
        const result = await loadStream(episodeId);
        const stream = (result.playback?.streams ?? []).find((row) => row.url && !row.hls && !row.dash);
        if (!rememberKey(episodeId, result, stream)) throw new Error('没有内容密钥');
        entry = mediaKeys.get(episodeId);
      }
      await mkdir(mediaDir, { recursive: true, mode: 0o700 });
      const encrypted = join(mediaDir, `${episodeId}.part.enc`);
      const partial = join(mediaDir, `${episodeId}.part.mp4`);
      try {
        let body;
        try {
          body = await fetchWithRetry(entry.url, {}, 3);
        } catch (error) {
          if (error?.status >= 400 && error?.status < 500) mediaKeys.delete(episodeId);
          throw error;
        }
        await writeFile(encrypted, body);
        const args = ['-v', 'error', '-y', '-decryption_key', entry.key, '-i', encrypted, '-map', '0', '-c', 'copy', '-tag:v', 'hvc1', '-movflags', '+faststart', partial];
        await runFfmpeg(args, { timeout: 120_000 });
        await rename(partial, out);
      } finally {
        rm(encrypted, { force: true }).catch(() => {});
        rm(partial, { force: true }).catch(() => {});
      }
      pruneMedia();
      return out;
    })().finally(() => mediaJobs.delete(episodeId));
    mediaJobs.set(episodeId, job);
    return job;
  }

  let hgClientPromise;
  let hgLine = HGHUB_LINES[0].url;
  function hgClient() {
    hgClientPromise ??= createHgClient({
      base: hgLine,
      timeoutMs: 25_000,
      minIntervalMs: 250,
    }).catch((error) => {
      hgClientPromise = undefined;
      throw error;
    });
    return hgClientPromise;
  }

  let hgMirrors;
  let hgMirrorsAt = 0;
  async function pickMirror(skip) {
    if (!hgMirrors || Date.now() - hgMirrorsAt > 5 * 60_000) {
      const found = await fetchMirrors({ limit: 8 }).catch(() => undefined);
      hgMirrors = found?.items?.map((item) => item.url) ?? [];
      hgMirrorsAt = Date.now();
    }
    const candidates = hgMirrors.filter((value) => value !== skip).slice(0, 4);
    if (candidates.length === 0) return undefined;
    const probed = await probeLines(candidates);
    return probed.find((row) => row.ok)?.url;
  }

  async function withHgLine(fn) {
    const sdk = await hgClient();
    try {
      return await fn(sdk);
    } catch (error) {
      if (!['NETWORK', 'HTTP', 'EDGE_ERROR', 'BAD_JSON'].includes(error?.code)) throw error;
      const next = await pickMirror(sdk.base).catch(() => undefined);
      if (!next) throw error;
      sdk.setBase(next);
      hgLine = next;
      return fn(sdk);
    }
  }

  async function decryptHghubEpisode(cacheKey) {
    const out = join(mediaDir, `${cacheKey}.mp4`);
    if (existsSync(out)) return out;
    let job = mediaJobs.get(cacheKey);
    if (job) return job;
    job = (async () => {
      const rawEpisodeId = cacheKey.slice(3);
      const parsed = parseEpisodeId(rawEpisodeId);
      if (!parsed) throw new Error('无效的剧集编号');
      let resolvedPlay = hgJobsData.get(cacheKey);
      if (!resolvedPlay) {
        resolvedPlay = await withHgLine((sdk) => sdk.resolvePlayback(parsed.videoId, parsed.ep));
        hgJobsData.set(cacheKey, resolvedPlay);
      }
      const segments = resolvedPlay.segments ?? [];
      if (segments.length === 0) throw new Error('没有找到视频分片');

      let keyBuf = null;
      if (resolvedPlay.method && resolvedPlay.method !== 'NONE') {
        if (resolvedPlay.method !== 'AES-128') {
          throw new Error(`暂不支持的视频加密方式：${resolvedPlay.method}`);
        }
        if (resolvedPlay.key) {
          keyBuf = Buffer.from(resolvedPlay.key, 'hex');
        } else if (resolvedPlay.keyURL) {
          keyBuf = await fetchWithRetry(resolvedPlay.keyURL, {
            headers: { 'user-agent': DEFAULT_UA, referer: `${new URL(resolvedPlay.keyURL).origin}/` },
          });
        }
        if (!keyBuf || keyBuf.length !== 16) throw new Error('拿不到备用片源的视频密钥');
      }

      const mediaSeq = parseMediaSequence(resolvedPlay.playlistText);
      const chunks = await runPool(segments, 6, async (segUrl, index) => {
        const raw = await fetchWithRetry(segUrl, {
          headers: { 'user-agent': DEFAULT_UA, referer: `${new URL(segUrl).origin}/` },
        });
        if (!keyBuf) return raw;
        const ivBuf = buildSegmentIv(resolvedPlay.iv, mediaSeq + index);
        const decipher = createDecipheriv('aes-128-cbc', keyBuf, ivBuf);
        return Buffer.concat([decipher.update(raw), decipher.final()]);
      });

      await mkdir(mediaDir, { recursive: true, mode: 0o700 });
      const partTs = join(mediaDir, `${cacheKey}.part.ts`);
      const partMp4 = join(mediaDir, `${cacheKey}.part.mp4`);
      try {
        await writeFile(partTs, Buffer.concat(chunks));
        await runFfmpeg(['-v', 'error', '-y', '-i', partTs, '-c', 'copy', '-movflags', '+faststart', partMp4], {
          timeout: 120_000,
        });
        await rename(partMp4, out);
      } finally {
        hgJobsData.delete(cacheKey);
        rm(partTs, { force: true }).catch(() => {});
        rm(partMp4, { force: true }).catch(() => {});
      }
      pruneMedia();
      return out;
    })().finally(() => mediaJobs.delete(cacheKey));
    mediaJobs.set(cacheKey, job);
    return job;
  }

  async function remuxStreamEpisode(cacheKey) {
    const out = join(mediaDir, `${cacheKey}.mp4`);
    if (existsSync(out)) return out;
    let job = mediaJobs.get(cacheKey);
    if (job) return job;
    job = (async () => {
      const upstreamUrl = remuxUrls.get(cacheKey);
      if (!upstreamUrl) throw new Error('播放地址已过期，请刷新重试');
      await mkdir(mediaDir, { recursive: true, mode: 0o700 });
      const partMp4 = join(mediaDir, `${cacheKey}.part.mp4`);
      try {
        await runFfmpeg(['-v', 'error', '-y', '-i', upstreamUrl, '-c', 'copy', '-movflags', '+faststart', partMp4], {
          timeout: 120_000,
        });
        await rename(partMp4, out);
      } finally {
        rm(partMp4, { force: true }).catch(() => {});
      }
      pruneMedia();
      return out;
    })().finally(() => mediaJobs.delete(cacheKey));
    mediaJobs.set(cacheKey, job);
    return job;
  }

  async function serveMedia(request, response, episodeId) {
    let file;
    try {
      if (episodeId.startsWith('hg_')) file = await decryptHghubEpisode(episodeId);
      else if (episodeId.startsWith('rmx_')) file = await remuxStreamEpisode(episodeId);
      else file = await decryptEpisode(episodeId);
    } catch (error) {
      response.statusCode = 502;
      response.setHeader('content-type', 'application/json; charset=utf-8');
      response.end(JSON.stringify({ ok: false, error: String(error?.message ?? error) }));
      return;
    }
    const size = (await stat(file)).size;
    response.setHeader('content-type', 'video/mp4');
    response.setHeader('accept-ranges', 'bytes');
    response.setHeader('cache-control', 'private, max-age=3600');
    const match = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range ?? '');
    let start = 0;
    let end = size - 1;
    if (match) {
      if (match[1]) start = Number(match[1]);
      if (match[2]) end = Math.min(Number(match[2]), size - 1);
      if (!match[1] && match[2]) {
        start = Math.max(0, size - Number(match[2]));
        end = size - 1;
      }
      if (start > end || start >= size) {
        response.statusCode = 416;
        response.setHeader('content-range', `bytes */${size}`);
        response.end();
        return;
      }
      response.statusCode = 206;
      response.setHeader('content-range', `bytes ${start}-${end}/${size}`);
    } else {
      response.statusCode = 200;
    }
    response.setHeader('content-length', String(end - start + 1));
    if (request.method === 'HEAD') {
      response.end();
      return;
    }
    const reader = createReadStream(file, { start, end });
    reader.on('error', () => response.end());
    request.on('close', () => reader.destroy());
    reader.pipe(response);
  }

  function allowedHost(hostname) {
    if (isMediaHost(hostname)) return true;
    return /(^|\.)(qznovelvod\.com|byteimg\.com|fqnovelpic\.com|douyinvod\.com|bytecdn\.cn|ibytedtos\.com|snssdk\.com)$/.test(
      hostname,
    );
  }

  async function proxyStream(request, response, rawUrl) {
    let target;
    try {
      target = new URL(rawUrl || '');
    } catch {
      response.statusCode = 400;
      response.end(JSON.stringify({ ok: false, error: 'bad url' }));
      return;
    }
    if (!/^https?:$/.test(target.protocol) || !allowedHost(target.hostname)) {
      response.statusCode = 403;
      response.end(JSON.stringify({ ok: false, error: `unsupported stream host: ${target.hostname}` }));
      return;
    }
    const range = request.headers.range;
    let upstreamResponse;
    try {
      upstreamResponse = await fetch(target.href, {
        headers: range ? { range } : {},
        redirect: 'follow',
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      response.statusCode = 502;
      response.end(JSON.stringify({ ok: false, error: String(error?.message ?? error) }));
      return;
    }
    response.statusCode = upstreamResponse.status;
    for (const header of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified']) {
      const value = upstreamResponse.headers.get(header);
      if (value) response.setHeader(header, value);
    }
    response.setHeader('cache-control', 'public, max-age=3600');
    if (!upstreamResponse.body || request.method === 'HEAD') {
      response.end();
      return;
    }
    const reader = upstreamResponse.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        response.write(Buffer.from(value));
      }
    } catch {
      // 忽略客户端中断
    } finally {
      reader.cancel().catch(() => {});
      response.end();
    }
  }

  async function serveCover(request, response, url) {
    const source = url.searchParams.get('u') ?? '';
    let target;
    try {
      target = new URL(source);
    } catch {
      target = undefined;
    }
    const coverHostOk =
      target &&
      /^https?:$/.test(target.protocol) &&
      /(^|\.)(fqnovelpic\.com|byteimg\.com|pstatp\.com|snssdk\.com|bytecdn\.cn|drleao\.cn|huangguoai\.com|huangguoai\.ai)$/.test(
        target.hostname,
      );
    if (!coverHostOk) {
      response.statusCode = 400;
      response.end();
      return;
    }
    const key = createHash('sha1').update(target.href).digest('hex');
    const cached = join(coverDir, `${key}.jpg`);
    const sendImage = (bytes, mime = 'image/jpeg') => {
      response.statusCode = 200;
      response.setHeader('content-type', mime);
      response.setHeader('cache-control', 'public, max-age=86400');
      response.end(request.method === 'HEAD' ? undefined : bytes);
    };
    try {
      const hit = await readFile(cached);
      if (imageKind(hit)) {
        sendImage(hit, imageKind(hit));
        return;
      }
      await rm(cached, { force: true });
    } catch {
      // 未命中缓存
    }
    let upstream;
    let bytes;
    for (let attempt = 0; attempt < 2 && !bytes; attempt += 1) {
      try {
        upstream = await fetch(target.href, { signal: AbortSignal.timeout(20_000) });
        if (!upstream.ok) {
          if (upstream.status < 500) break;
          continue;
        }
        bytes = Buffer.from(await upstream.arrayBuffer());
      } catch {
        upstream = undefined;
      }
    }
    if (!bytes) {
      response.statusCode = upstream && !upstream.ok ? upstream.status : 502;
      response.end();
      return;
    }
    const type = upstream.headers.get('content-type') ?? '';
    if (/^image\/(jpeg|png|webp|gif|avif)/.test(type)) {
      sendImage(bytes, type);
      return;
    }
    try {
      const plain = decryptCover(bytes);
      await mkdir(coverDir, { recursive: true, mode: 0o700 });
      await writeFile(cached, plain);
      sendImage(plain, imageKind(plain) || 'image/jpeg');
      return;
    } catch {
      // 继续尝试 HEIC 转码
    }
    const rawPath = join(coverDir, `${key}.heic`);
    try {
      await mkdir(coverDir, { recursive: true, mode: 0o700 });
      await writeFile(rawPath, bytes);
      await convertCover(rawPath, cached);
      const converted = await readFile(cached);
      sendImage(converted);
    } catch {
      response.statusCode = 415;
      response.end();
    } finally {
      rm(rawPath, { force: true }).catch(() => {});
    }
  }

  let games = [];
  let gamesAt = 0;
  let refreshing;
  const searchCovers = new Map();

  function toRow(item) {
    return {
      id: item.id,
      title: item.title,
      description: item.description,
      cover: proxyCoverUrl(item.cover_url),
      rawCover: item.cover_url || '',
      episodes: item.episode_count,
      heat: item.digg_count ?? item.comment_count,
    };
  }

  function mergeRows(seen, item) {
    if (!item?.id) return;
    const existing = seen.get(item.id);
    if (!existing) {
      seen.set(item.id, toRow(item));
      return;
    }
    if (!existing.cover && item.cover_url) {
      existing.rawCover = item.cover_url;
      existing.cover = proxyCoverUrl(item.cover_url);
    }
    if (!existing.description && item.description) existing.description = item.description;
    if (existing.episodes === undefined && item.episode_count !== undefined) existing.episodes = item.episode_count;
  }

  async function gather(sdk) {
    const seen = new Map();
    try {
      for await (const item of sdk.discoverAll({}, { maxPages: 3 })) {
        mergeRows(seen, item);
        if (seen.size >= 24) break;
      }
    } catch (error) {
      if (error?.code !== 'ANONYMOUS_LIMITED' && seen.size === 0) throw error;
    }
    for (const term of SEARCH_TERMS) {
      if (seen.size >= 16) break;
      let page;
      try {
        page = await sdk.search(term, {});
      } catch (error) {
        if (error?.code !== 'ANONYMOUS_LIMITED') throw error;
        continue;
      }
      for (const item of page?.items ?? []) mergeRows(seen, item);
    }
    const rows = [...seen.values()];
    const featured = rows.filter((row) => row.cover).slice(0, 24);
    return featured.length >= 12 ? featured : rows.slice(0, 24);
  }

  function refreshFeed() {
    refreshing ??= (async () => {
      try {
        const sdk = await client();
        const items = await gather(sdk);
        if (items.length > 0) {
          games = items;
          gamesAt = Date.now();
        }
      } finally {
        refreshing = undefined;
      }
    })();
    return refreshing;
  }

  let hgGames = [];
  let hgGamesAt = 0;
  let hgRefreshing;

  async function gatherHghub() {
    const seen = new Map();
    const push = (item) => {
      if (!item?.id || seen.has(item.id) || seen.size >= 48) return;
      seen.set(item.id, {
        id: item.id,
        title: item.title,
        description: item.description ?? '',
        cover: proxyCoverUrl(item.cover),
        episodes: item.episodes,
        heat: item.hot,
      });
    };
    await withHgLine(async (sdk) => {
      const home = await sdk.home();
      for (const item of home.featured) push(item);
      for (const item of home.latest) push(item);
      for (const section of home.categories) for (const item of section.items) push(item);
      if (seen.size >= 24) return;
      const feed = await sdk.feed({ page: 1, size: 40 });
      for (const item of feed.items) push(item);
    });
    return [...seen.values()].slice(0, 48);
  }

  function refreshHghub() {
    hgRefreshing ??= (async () => {
      try {
        const items = await gatherHghub();
        if (items.length > 0) {
          hgGames = items;
          hgGamesAt = Date.now();
        }
      } finally {
        hgRefreshing = undefined;
      }
    })();
    return hgRefreshing;
  }

  function resolveSource(params) {
    const asked = params && typeof params.source === 'string' ? params.source.trim() : '';
    return asked === HGHUB_SOURCE ? HGHUB_SOURCE : 'hongguo';
  }

  const methods = {
    async ping() {
      return { alive: true, source: 'hongguo', ffmpeg: await hasFfmpeg() };
    },

    async feed(params) {
      const source = resolveSource(params);
      const force = params?.force === true;
      if (source === HGHUB_SOURCE) {
        if (!force && hgGames.length > 0 && Date.now() - hgGamesAt < 15 * 60_000) {
          return { items: hgGames, source };
        }
        await refreshHghub().catch(() => {});
        if (hgGames.length === 0) throw Object.assign(new Error('暂时拿不到备用片源的剧集列表'), { code: 'UNAVAILABLE' });
        return { items: hgGames, source };
      }
      if (!force && games.length > 0 && Date.now() - gamesAt < 15 * 60_000) {
        return { items: games, source };
      }
      await refreshFeed().catch(() => {});
      if (games.length === 0) throw Object.assign(new Error('暂时拿不到剧集列表，请检查网络后点重试'), { code: 'UNAVAILABLE' });
      return { items: games, source };
    },

    async search(params) {
      const source = resolveSource(params);
      const keyword = String(params?.q ?? '').trim().slice(0, 40);
      const cursor = String(params?.cursor ?? '').trim().slice(0, 32);
      if (!keyword) throw new Error('请输入要搜索的剧名');
      if (source === HGHUB_SOURCE) {
        const pageNum = Math.max(1, Number(cursor) || 1);
        const page = await withHgLine((sdk) => sdk.search(keyword, { page: pageNum, size: 24 }));
        const items = (page?.items ?? []).map((item) => ({
          id: item.id,
          title: item.title,
          description: item.description ?? '',
          cover: proxyCoverUrl(item.cover),
          episodes: item.episodes,
        }));
        const totalPages = Number(page?.pages ?? 0);
        const hasMore = totalPages > 0 ? pageNum < totalPages : items.length >= 24;
        return { items, cursor: hasMore ? String(pageNum + 1) : '', hasMore };
      }
      const sdk = await client();
      const doSearch = () => sdk.search(keyword, cursor ? { cursor } : {});
      let page;
      try {
        page = await doSearch();
      } catch (error) {
        if (error?.code !== 'ANONYMOUS_LIMITED') throw error;
        await sdk.resetDevice();
        page = await doSearch();
      }
      const seen = new Map();
      for (const item of page?.items ?? []) mergeRows(seen, item);
      const rows = [...seen.values()];
      const known = new Map(games.map((row) => [row.id, row.rawCover || row.cover]));
      await Promise.all(
        rows.map(async (row) => {
          if (row.cover) return;
          const hit = known.get(row.id) ?? searchCovers.get(row.id);
          if (hit) {
            row.cover = proxyCoverUrl(hit);
            return;
          }
          try {
            const detail = await sdk.getSeries(row.id);
            if (detail?.cover_url) {
              searchCovers.set(row.id, detail.cover_url);
              row.cover = proxyCoverUrl(detail.cover_url);
            }
          } catch {
            // 忽略封面补全失败
          }
        }),
      );
      return { items: rows, cursor: page?.cursor ?? '', hasMore: page?.has_more === true };
    },

    async series(params) {
      const source = resolveSource(params);
      const id = String(params?.id ?? '').trim();
      if (!id) throw new Error('缺少剧集编号');
      if (source === HGHUB_SOURCE) {
        const detail = await withHgLine((sdk) => sdk.getVideo(id));
        const known = hgGames.find((row) => String(row.id) === String(id));
        return {
          series: {
            id: detail.id,
            title: detail.title,
            description: detail.description,
            cover: proxyCoverUrl(detail.cover) || known?.cover || '',
            episodes: detail.episodes,
          },
          episodes: detail.episodeList.map((ep) => ({
            id: makeEpisodeId(detail.id, ep.number),
            number: ep.number,
            title: ep.title,
            playable: ep.playable,
          })),
        };
      }
      const sdk = await client();
      const detail = await sdk.getSeries(id).catch(() => undefined);
      const episodes = await sdk.listEpisodes(id);
      const fallback = games.find((item) => String(item.id) === String(id));
      const base = detail
        ? {
            id: detail.id ?? id,
            title: detail.title ?? fallback?.title ?? '',
            description: detail.description ?? fallback?.description ?? '',
            cover: proxyCoverUrl(detail.cover_url) || fallback?.cover || '',
            episodes: detail.episode_count ?? fallback?.episodes,
          }
        : fallback ?? { id };
      return {
        series: base,
        episodes: (episodes.items ?? []).map((episode) => ({
          id: episode.id,
          number: episode.number,
          title: episode.title,
          playable: episode.playable !== false,
        })),
      };
    },

    async play(params) {
      const source = resolveSource(params);
      const episodeId = String(params?.episode ?? '').trim();
      const seriesId = params?.series !== undefined ? String(params.series) : undefined;
      if (!episodeId) throw new Error('缺少单集编号');

      if (source === HGHUB_SOURCE) {
        const parsed = parseEpisodeId(episodeId);
        if (!parsed) throw new Error('无效的备用片源剧集编号');
        const cacheKey = safeId(`hg_${parsed.videoId}_${parsed.ep}`);
        if (!cacheKey) throw new Error('剧集编号格式不合法');
        const cachedFile = join(mediaDir, `${cacheKey}.mp4`);
        if (!existsSync(cachedFile)) {
          if (!(await hasFfmpeg())) {
            throw Object.assign(
              new Error('电脑上没有找到 ffmpeg，无法播放剧集（Windows 可运行 winget install Gyan.FFmpeg 安装）'),
              { code: 'FFMPEG_MISSING' },
            );
          }
          const resolvedPlay = await withHgLine((sdk) => sdk.resolvePlayback(parsed.videoId, parsed.ep));
          hgJobsData.set(cacheKey, resolvedPlay);
          decryptHghubEpisode(cacheKey).catch(() => {});
        }
        return {
          episodeId,
          seriesId,
          source: HGHUB_SOURCE,
          sources: [{ definition: 'MP4', kind: 'file', url: `${PROXY_BASE}/media?episode=${encodeURIComponent(cacheKey)}` }],
        };
      }

      const result = await loadStream(episodeId);
      const playback = result.playback;
      const streams = (playback.streams ?? []).filter((stream) => stream.url);
      const kindOf = (stream) => (stream.hls ? 'hls' : stream.dash ? 'dash' : 'file');
      const pick = (kind) => streams.find((stream) => kindOf(stream) === kind);
      const fileStream = pick('file');
      const id = safeId(playback.episode_id ?? episodeId);

      if (playback.protected === true && fileStream && id && rememberKey(id, result, fileStream)) {
        if (!(await hasFfmpeg())) {
          throw Object.assign(
            new Error('电脑上没有找到 ffmpeg，无法解密播放视频（Windows 可运行 winget install Gyan.FFmpeg 安装）'),
            { code: 'FFMPEG_MISSING' },
          );
        }
        decryptEpisode(id).catch(() => {});
        return {
          episodeId: playback.episode_id ?? episodeId,
          seriesId,
          duration: playback.duration_seconds,
          expiresAt: playback.expires_at,
          protected: true,
          decrypted: true,
          source: 'hongguo',
          sources: [{ definition: fileStream.definition || '默认', kind: 'file', url: `${PROXY_BASE}/media?episode=${encodeURIComponent(id)}` }],
        };
      }

      const fileStreams = streams.filter((stream) => kindOf(stream) === 'file');
      if (fileStreams.length > 0 && playback.protected !== true) {
        return {
          episodeId: playback.episode_id ?? episodeId,
          seriesId,
          duration: playback.duration_seconds,
          expiresAt: playback.expires_at,
          protected: false,
          source: 'hongguo',
          sources: fileStreams.map((stream) => ({
            definition: stream.definition || '默认',
            kind: 'file',
            url: `${PROXY_BASE}/stream?u=${encodeURIComponent(stream.url)}`,
          })),
        };
      }

      const fallbackStream = STREAM_PREFERENCE.map(pick).find(Boolean);
      if (!fallbackStream || !id) {
        throw Object.assign(new Error('这一集暂时没有可播放的清晰度'), { code: 'CONTENT_UNAVAILABLE' });
      }
      if (!(await hasFfmpeg())) {
        throw Object.assign(
          new Error('电脑上没有找到 ffmpeg，无法转换播放该剧集（Windows 可运行 winget install Gyan.FFmpeg 安装）'),
          { code: 'FFMPEG_MISSING' },
        );
      }
      const remuxKey = `rmx_${id}`;
      remuxUrls.set(remuxKey, fallbackStream.url);
      remuxStreamEpisode(remuxKey).catch(() => {});
      return {
        episodeId: playback.episode_id ?? episodeId,
        seriesId,
        duration: playback.duration_seconds,
        expiresAt: playback.expires_at,
        protected: playback.protected === true,
        source: 'hongguo',
        sources: [{ definition: fallbackStream.definition || '默认', kind: 'file', url: `${PROXY_BASE}/media?episode=${encodeURIComponent(remuxKey)}` }],
      };
    },
  };

  // 启动后异步预热首屏片单，减少首次点开等待时间
  refreshFeed().catch(() => {});

  return { methods, serveCover, serveMedia, proxyStream, hasFfmpeg, cleanupPartialTempFiles };
}

let service;
function ensureService(env) {
  service ??= createHongguoService({
    dataDir: env.dataDir,
    cacheDir: env.cacheDir,
    cacheLimitBytes: env.cacheLimitBytes,
  });
  return service;
}

const backendApp = createBackendApp({
  async onHealth() {
    return {
      ok: true,
      appId: backendApp.env.appId,
      pid: process.pid,
    };
  },
  async onRequest(req, res, { env, url }) {
    const svc = ensureService(env);
    if (url.pathname === '/api' && req.method === 'POST') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        return sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON' });
      }
      const methodName = String(body?.method ?? '').trim();
      const fn = svc.methods[methodName];
      if (typeof fn !== 'function') {
        return sendJson(res, 404, { ok: false, error: `不支持的方法：${methodName}` });
      }
      try {
        const data = await Promise.race([
          Promise.resolve().then(() => fn(body?.params ?? {})),
          new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error('片源响应超时'), { code: 'TIMEOUT' })), 42_000)),
        ]);
        return sendJson(res, 200, { ok: true, data });
      } catch (error) {
        const detail = error?.status ? { code: 'HTTP', message: error.message } : shortError(error);
        return sendJson(res, 200, { ok: false, error: detail.message, code: detail.code });
      }
    }

    if (url.pathname === '/cover' && (req.method === 'GET' || req.method === 'HEAD')) {
      return svc.serveCover(req, res, url);
    }
    if (url.pathname === '/media' && (req.method === 'GET' || req.method === 'HEAD')) {
      const episodeId = safeId(url.searchParams.get('episode'));
      if (!episodeId) return sendJson(res, 400, { ok: false, error: '无效的剧集编号' });
      return svc.serveMedia(req, res, episodeId);
    }
    if (url.pathname === '/stream' && (req.method === 'GET' || req.method === 'HEAD')) {
      return svc.proxyStream(req, res, url.searchParams.get('u') ?? '');
    }
  },
});

process.on('SIGTERM', () => {
  void service?.cleanupPartialTempFiles?.();
});

await backendApp.start();
