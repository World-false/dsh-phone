const GD_API = 'https://music-api.gdstudio.xyz/api.php';
const USER_AGENT =
  'Mozilla/5.0 (compatible; Google-Agent; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent)';

function normalizeText(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[\s\-_()（）\[\]【】·.,，。'"`]/g, '');
}

async function fetchJson(url, timeoutMs = 10_000) {
  const response = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json,text/plain,*/*' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  return JSON.parse(text);
}

function pickBestMatch(items, title, artist) {
  if (!Array.isArray(items) || items.length === 0) return null;
  const wantTitle = normalizeText(title);
  const wantArtist = normalizeText(artist);
  let best = items[0];
  let bestScore = -1;

  for (const item of items) {
    if (!item || !item.id || !item.name) continue;
    const itemTitle = normalizeText(item.name);
    const itemArtist = normalizeText(Array.isArray(item.artist) ? item.artist.join(' ') : item.artist);
    let score = 0;
    if (wantTitle && itemTitle === wantTitle) score += 6;
    else if (wantTitle && itemTitle.includes(wantTitle)) score += 3;
    if (wantArtist && itemArtist && (itemArtist.includes(wantArtist) || wantArtist.includes(itemArtist))) {
      score += 4;
    }
    if (/cover|翻唱|伴奏|dj|live/i.test(String(item.name)) && !/cover|翻唱|伴奏|dj|live/i.test(String(title))) {
      score -= 3;
    }
    if (score > bestScore) {
      bestScore = score;
      best = item;
    }
  }
  return best;
}

/**
 * 兜底音源（GD Studio：优先 joox，再退 netease）：
 * 当酷我/聚合直链返回试听片段或不可用时，按歌名+歌手匹配完整 320k/128k 播放直链。
 */
export async function askGdStudioUrl({ track, quality }) {
  const title = String(track?.title || '').trim();
  const artist = String(track?.artist || '').trim();
  if (!title) throw new Error('缺少歌名，无法匹配兜底音源');

  const query = artist ? `${title} ${artist}` : title;
  const br = quality === '128k' ? '128' : '320';
  const sources = ['joox', 'netease'];

  let lastError = '兜底音源未返回可用链接';
  for (const source of sources) {
    try {
      const searchUrl = `${GD_API}?types=search&source=${encodeURIComponent(source)}&name=${encodeURIComponent(query)}&count=6&pages=1`;
      const list = await fetchJson(searchUrl);
      const picked = pickBestMatch(list, title, artist);
      if (!picked) {
        lastError = `${source} 未匹配到歌曲`;
        continue;
      }
      const targetId = String(picked.url_id || picked.id);
      const urlApi = `${GD_API}?types=url&source=${encodeURIComponent(source)}&id=${encodeURIComponent(targetId)}&br=${br}`;
      const data = await fetchJson(urlApi);
      const url = typeof data?.url === 'string' ? data.url.trim() : '';
      if (url.startsWith('http://') || url.startsWith('https://')) {
        return url;
      }
      lastError = `${source} 未返回直链`;
    } catch (error) {
      lastError = `${source}: ${error?.message || String(error)}`;
    }
  }
  throw new Error(lastError);
}
