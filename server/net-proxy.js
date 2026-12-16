import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

const MAX_REDIRECTS = 5;

function createNetError(code, message, statusCode = 403, extra = {}) {
  const err = new Error(message);
  err.code = code;
  err.statusCode = statusCode;
  Object.assign(err, extra);
  return err;
}

function isPrivateIpv4(ip) {
  const parts = ip.split('.').map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts;
  if (a === 10) return true;
  if (a === 127) return true;
  if (a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

export function isLocalOrPrivateIp(address) {
  if (!address || typeof address !== 'string') return false;
  const cleaned = address.trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  if (cleaned === '::1' || cleaned === '::' || cleaned === '0:0:0:0:0:0:0:1') return true;
  if (cleaned.startsWith('::ffff:')) {
    const v4 = cleaned.slice('::ffff:'.length);
    if (net.isIPv4(v4)) return isPrivateIpv4(v4);
    const hexMatch = v4.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hexMatch) {
      const hi = parseInt(hexMatch[1], 16);
      const lo = parseInt(hexMatch[2], 16);
      const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return isPrivateIpv4(ipv4);
    }
  }
  if (/^0:0:0:0:0:ffff:/i.test(cleaned)) {
    const tail = cleaned.replace(/^0:0:0:0:0:ffff:/i, '');
    if (net.isIPv4(tail)) return isPrivateIpv4(tail);
  }
  if (/^fe[89ab][0-9a-f]:/i.test(cleaned) || cleaned.startsWith('fc') || cleaned.startsWith('fd')) {
    return true;
  }
  if (net.isIPv4(cleaned)) return isPrivateIpv4(cleaned);
  return false;
}

function isLocalHostname(hostname) {
  const lower = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return (
    lower === 'localhost' ||
    lower.endsWith('.localhost') ||
    lower.endsWith('.local') ||
    isLocalOrPrivateIp(lower)
  );
}

function matchesDomainPattern(hostname, pattern) {
  const host = String(hostname || '').trim().toLowerCase();
  const pat = String(pattern || '').trim().toLowerCase();
  if (!host || !pat || pat === '*') return false;
  if (pat.startsWith('*.')) {
    const suffix = pat.slice(1); // '.example.com'
    return host.endsWith(suffix) && host.length > suffix.length;
  }
  return host === pat;
}

function isWhitelistedHost(hostname, whitelistDomains = []) {
  return whitelistDomains.some((pattern) => matchesDomainPattern(hostname, pattern));
}

async function defaultLookup(hostname) {
  const records = await dns.promises.lookup(hostname, { all: true });
  return records.map((r) => r.address);
}

/**
 * 创建服务端受控联网与流式媒体代理：
 * - 校验 `net.whitelist` / `net.unrestricted` / `net.mediaProxy` / `net.localLan`
 * - 拦截未授权 `localhost`/私网/回环 IP（含重定向每一跳）
 * - 流式透传音视频并支持 `Range` (206 Partial Content)
 */
export function createNetProxy({
  appManager,
  permissionEngine,
  lookup = defaultLookup,
  localTestDomains = null,
} = {}) {
  async function checkPermSafe(appId, manifest, permId, grantToken = null) {
    return permissionEngine.checkPermission(appId, manifest, permId, {
      grantToken,
      consumeGrant: true,
    });
  }

  async function validateTargetUrl(rawUrl, app, mode, grantToken = null) {
    let parsed;
    try {
      parsed = new URL(String(rawUrl || ''));
    } catch {
      throw createNetError('INVALID_PARAMS', `非法 URL: ${rawUrl}`, 400);
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw createNetError('INVALID_PARAMS', `仅支持 http/https 协议: ${parsed.protocol}`, 400);
    }

    const hostname = parsed.hostname;
    const manifest = app.manifest;

    // 检查是否涉及本地测试域名映射（仅供离线测试模拟外网域名，但仍先校验白名单与权限）
    const mappedBaseUrl = localTestDomains?.get?.(hostname) || null;

    let resolvesToLocal = isLocalHostname(hostname);
    if (!resolvesToLocal && !mappedBaseUrl) {
      if (net.isIP(hostname)) {
        resolvesToLocal = isLocalOrPrivateIp(hostname);
      } else {
        try {
          const ips = await lookup(hostname);
          resolvesToLocal = ips.some((ip) => isLocalOrPrivateIp(ip));
        } catch (err) {
          throw createNetError('NET_REQUEST_FAILED', `域名解析失败 (${hostname}): ${err?.message || 'DNS error'}`, 502);
        }
      }
    }

    if (resolvesToLocal) {
      const lanPerm = await checkPermSafe(app.id, manifest, 'net.localLan', grantToken);
      if (!lanPerm?.allowed) {
        throw createNetError(
          lanPerm?.code || 'LOCAL_LAN_FORBIDDEN',
          lanPerm?.message || `未授权访问本机或局域网地址 (${hostname})`,
          403,
          { permissionId: 'net.localLan', details: lanPerm }
        );
      }
      // 仅本地/局域网访问且已在清单声明 net.localLan 时，放行通过，不强制要求额外申报外网域名白名单
      let connectUrl = parsed;
      if (mappedBaseUrl) {
        const base = new URL(mappedBaseUrl);
        connectUrl = new URL(parsed.pathname + parsed.search, base);
      }
      return { parsed, connectUrl };
    }

    const unrestricted = await checkPermSafe(app.id, manifest, 'net.unrestricted', grantToken);
    if (!unrestricted?.allowed) {
      const scopedPermId = mode === 'media' ? 'net.mediaProxy' : 'net.whitelist';
      const scopedPerm = await checkPermSafe(app.id, manifest, scopedPermId, grantToken);
      if (!scopedPerm?.allowed) {
        throw createNetError(
          scopedPerm?.code || 'PERMISSION_DENIED',
          scopedPerm?.message || `未授权网络访问 (${scopedPermId})`,
          403,
          { permissionId: scopedPermId, details: scopedPerm }
        );
      }

      if (!isWhitelistedHost(hostname, manifest.whitelistDomains || [])) {
        throw createNetError(
          'DOMAIN_NOT_WHITELISTED',
          `域名 ${hostname} 不在应用清单 whitelistDomains 白名单内`,
          403,
          { hostname }
        );
      }
    }

    let connectUrl = parsed;
    if (mappedBaseUrl) {
      const base = new URL(mappedBaseUrl);
      connectUrl = new URL(parsed.pathname + parsed.search, base);
    }

    return { parsed, connectUrl };
  }

  function openUpstreamRequest({ connectUrl, method, headers, bodyBuffer }) {
    const client = connectUrl.protocol === 'https:' ? https : http;
    return new Promise((resolve, reject) => {
      const req = client.request(
        {
          protocol: connectUrl.protocol,
          hostname: connectUrl.hostname,
          port: connectUrl.port || (connectUrl.protocol === 'https:' ? 443 : 80),
          path: connectUrl.pathname + connectUrl.search,
          method,
          headers,
          timeout: 15000,
        },
        (res) => resolve(res)
      );
      req.on('error', (err) => {
        reject(createNetError('NET_REQUEST_FAILED', `上游请求失败: ${err.message}`, 502));
      });
      req.on('timeout', () => {
        req.destroy();
        reject(createNetError('TIMEOUT', '上游请求超时', 504));
      });
      if (bodyBuffer && bodyBuffer.length > 0) {
        req.write(bodyBuffer);
      }
      req.end();
    });
  }

  async function requestWithValidatedRedirects({ app, initialUrl, method, headers, bodyBuffer, mode, grantToken = null }) {
    let currentUrl = initialUrl;
    let currentMethod = method;
    let currentBody = bodyBuffer;
    let currentHeaders = { ...headers };
    const initialOrigin = new URL(initialUrl).origin;

    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const { connectUrl, parsed } = await validateTargetUrl(currentUrl, app, mode, grantToken);
      if (parsed.origin !== initialOrigin) {
        for (const k of Object.keys(currentHeaders)) {
          const lower = k.toLowerCase();
          if (lower === 'authorization' || lower === 'cookie' || lower === 'proxy-authorization') {
            delete currentHeaders[k];
          }
        }
      }
      const upstreamRes = await openUpstreamRequest({
        connectUrl,
        method: currentMethod,
        headers: currentHeaders,
        bodyBuffer: currentBody,
      });

      const status = upstreamRes.statusCode || 502;
      const location = upstreamRes.headers?.location;
      if (status >= 300 && status < 400 && location) {
        upstreamRes.resume();
        if (hop === MAX_REDIRECTS) {
          throw createNetError('TOO_MANY_REDIRECTS', '重定向次数过多', 502);
        }
        currentUrl = new URL(location, currentUrl).toString();
        if (status === 301 || status === 302 || status === 303) {
          currentMethod = 'GET';
          currentBody = null;
        }
        continue;
      }

      return upstreamRes;
    }
  }

  async function handleRequest(appId, { url, method = 'GET', headers = {}, body } = {}, options = {}) {
    const app = await appManager.getApp(appId);
    if (!app) {
      throw createNetError('APP_NOT_FOUND', `应用不存在: ${appId}`, 404);
    }
    if (!url) {
      throw createNetError('INVALID_PARAMS', '缺少目标 url', 400);
    }

    const upperMethod = String(method || 'GET').toUpperCase();
    const cleanHeaders = {};
    if (headers && typeof headers === 'object') {
      for (const [k, v] of Object.entries(headers)) {
        const lower = k.toLowerCase();
        if (lower === 'host' || lower === 'connection' || lower === 'content-length') continue;
        cleanHeaders[k] = v;
      }
    }

    let bodyBuffer = null;
    if (body !== undefined && body !== null && upperMethod !== 'GET' && upperMethod !== 'HEAD') {
      if (Buffer.isBuffer(body)) {
        bodyBuffer = body;
      } else if (typeof body === 'string') {
        bodyBuffer = Buffer.from(body, 'utf8');
      } else {
        bodyBuffer = Buffer.from(JSON.stringify(body), 'utf8');
        if (!cleanHeaders['content-type'] && !cleanHeaders['Content-Type']) {
          cleanHeaders['Content-Type'] = 'application/json; charset=utf-8';
        }
      }
      cleanHeaders['Content-Length'] = String(bodyBuffer.length);
    }

    const upstreamRes = await requestWithValidatedRedirects({
      app,
      initialUrl: url,
      method: upperMethod,
      headers: cleanHeaders,
      bodyBuffer,
      mode: 'request',
      grantToken: options?.grantToken || null,
    });

    const chunks = [];
    let total = 0;
    const maxBytes = 16 * 1024 * 1024;
    for await (const chunk of upstreamRes) {
      total += chunk.length;
      if (total > maxBytes) {
        upstreamRes.destroy();
        throw createNetError('RESPONSE_TOO_LARGE', '代理响应体超过 16MB 上限', 502);
      }
      chunks.push(chunk);
    }
    const buf = Buffer.concat(chunks);
    const contentType = String(upstreamRes.headers['content-type'] || '');
    const text = buf.toString('utf8');
    let json = null;
    if (contentType.includes('application/json')) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }

    return {
      status: upstreamRes.statusCode || 200,
      headers: upstreamRes.headers,
      bodyText: text,
      bodyBase64: buf.toString('base64'),
      json,
    };
  }

  async function handleMediaProxy(appId, req, res, urlObj, options = {}) {
    const app = await appManager.getApp(appId);
    if (!app) {
      throw createNetError('APP_NOT_FOUND', `应用不存在: ${appId}`, 404);
    }

    const targetUrl = urlObj.searchParams.get('url');
    if (!targetUrl) {
      throw createNetError('INVALID_PARAMS', '缺少查询参数 url', 400);
    }

    const forwardHeaders = {};
    if (req.headers.range) forwardHeaders.Range = req.headers.range;
    if (req.headers['if-range']) forwardHeaders['If-Range'] = req.headers['if-range'];
    if (req.headers.accept) forwardHeaders.Accept = req.headers.accept;

    const upstreamRes = await requestWithValidatedRedirects({
      app,
      initialUrl: targetUrl,
      method: req.method === 'HEAD' ? 'HEAD' : 'GET',
      headers: forwardHeaders,
      bodyBuffer: null,
      mode: 'media',
      grantToken: options?.grantToken || null,
    });

    const passHeaders = {};
    for (const key of [
      'content-type',
      'content-length',
      'content-range',
      'accept-ranges',
      'cache-control',
      'etag',
      'last-modified',
    ]) {
      if (upstreamRes.headers[key] !== undefined) {
        passHeaders[key] = upstreamRes.headers[key];
      }
    }
    passHeaders['X-Content-Type-Options'] = 'nosniff';

    res.writeHead(upstreamRes.statusCode || 200, passHeaders);
    await new Promise((resolve, reject) => {
      upstreamRes.pipe(res);
      upstreamRes.on('end', resolve);
      upstreamRes.on('error', reject);
      res.on('close', () => {
        upstreamRes.destroy();
        resolve();
      });
    });
  }

  return {
    handleRequest,
    handleMediaProxy,
    validateTargetUrl,
  };
}
