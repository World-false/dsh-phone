/**
 * 聚合音源解析器（明文可读实现，零第三方依赖）。
 */
const BASE_URL = 'https://api.music.lerd.dpdns.org';
const TIMEOUT_MS = 15_000;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

function pickPath(obj, pathKeys) {
  let cur = obj;
  for (const key of pathKeys || []) {
    if (cur === null || cur === undefined) return undefined;
    cur = cur[key];
  }
  return cur;
}

async function fetchJson(url, opts = {}) {
  const res = await fetch(url, {
    ...opts,
    headers: { 'User-Agent': USER_AGENT, ...(opts.headers || {}) },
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

export async function precheckJuhe() {
  const conf = await fetchJson(`${BASE_URL}/init.conf`);
  if (!conf || conf.code !== 200) {
    throw new Error(conf?.msg || '聚合音源初始化检查未通过');
  }
  return conf.data || {};
}

export async function askJuheUrl({ platform, musicInfo, quality = '320k' }) {
  const res = await fetchJson(`${BASE_URL}/${encodeURIComponent(platform)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      type: quality,
      musicInfo,
    }),
  });

  if (res?.code === 200 && typeof res?.data?.url === 'string') {
    return res.data.url;
  }

  if (res?.code === 303 && res?.data?.request?.url) {
    const reqSpec = res.data.request;
    const respSpec = res.data.response || {};
    const hopRes = await fetchJson(encodeURI(reqSpec.url), reqSpec.options || {});
    if (respSpec.check?.key) {
      const actual = pickPath(hopRes, respSpec.check.key);
      if (actual !== respSpec.check.value) {
        throw new Error('二级跳转校验未通过');
      }
    }
    const finalUrl = pickPath(hopRes, respSpec.url);
    if (typeof finalUrl === 'string' && finalUrl.startsWith('http')) {
      return finalUrl;
    }
  }

  throw new Error(res?.msg || `未获取到播放直链 (code=${res?.code ?? 'unknown'})`);
}
