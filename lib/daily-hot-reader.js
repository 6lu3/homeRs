'use strict';
// 国内热点站内阅读：用 360 新闻搜索找到相关报道，再抓取文章页并提取正文。
// 只抓取公网 http/https 地址，逐跳校验重定向；不代理任意 URL（路由层会限制为当前国内榜条目）。
const { assertSafeUrl } = require('./ai-video/url-guard');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const SEARCH_URL = 'https://news.so.com/ns';
const BAIDU_HOT_URL = 'https://top.baidu.com/board?tab=realtime';
const MAX_PAGE_BYTES = 1536 * 1024;
const MAX_PARAGRAPHS = 40;
const MAX_PARAGRAPH_CHARS = 1200;
const MAX_TOTAL_CHARS = 12000;
const MAX_RESULTS = 3;
const MAX_REDIRECTS = 3;
const CACHE_TTL = 10 * 60 * 1000;
const CACHE_LIMIT = 60;

class ReaderError extends Error {
  constructor(status, message, code = '') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const ENTITIES = {
  nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
  ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', mdash: '—', ndash: '–',
  hellip: '…', middot: '·', copy: '©', reg: '®', trade: '™',
};

function decodeEntities(value) {
  return String(value ?? '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, name) => {
    if (name[0] === '#') {
      const n = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      if (Number.isFinite(n) && n >= 0 && n <= 0x10ffff) {
        try { return String.fromCodePoint(n); } catch { return match; }
      }
      return match;
    }
    return Object.prototype.hasOwnProperty.call(ENTITIES, name.toLowerCase()) ? ENTITIES[name.toLowerCase()] : match;
  });
}

function cleanLine(value) {
  return decodeEntities(String(value ?? '').replace(/<[^>]*>/g, ' '))
    .replace(/[\u00a0\u200b-\u200d\ufeff]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const BOILERPLATE = /^(?:责任编辑|责编|编辑|校对|审核|作者|来源|原标题|本文来源|免责声明|特别声明|版权声明|本文来自|扫码|扫描二维码|关注我们|更多精彩|点击|广告|相关阅读|延伸阅读|推荐阅读|举报|评论|分享到|上一篇|下一篇|本文仅代表|以上内容)/;
const BOILERPLATE_TAIL = /(?:免责声明|版权声明|特别声明|扫码关注|点击关注|微信搜索|更多精彩内容|责任编辑[:：])/;

function isBoilerplate(line) {
  return BOILERPLATE.test(line) || (line.length < 140 && BOILERPLATE_TAIL.test(line));
}

function metaContent(html, key) {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const patterns = [
    new RegExp(`<meta[^>]+(?:property|name)=["']${escaped}["'][^>]*content=["']([^"']*)["']`, 'i'),
    new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:property|name)=["']${escaped}["']`, 'i'),
  ];
  for (const pattern of patterns) {
    const match = html.match(pattern);
    if (match) return match[1];
  }
  return '';
}

// 从文章 HTML 中提取标题、站点名与正文段落（无第三方依赖的轻量可读性提取）。
function extractArticle(html, { baseUrl = '' } = {}) {
  const raw = String(html || '');
  const title = cleanLine(
    metaContent(raw, 'og:title')
    || (raw.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) || [])[1]
    || (raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1]
    || '',
  );
  let site = cleanLine(metaContent(raw, 'og:site_name'));
  if (!site) {
    try { site = new URL(baseUrl).hostname; } catch { site = ''; }
  }
  const cleaned = raw
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|template|svg|canvas|iframe|form|nav|header|footer|aside|select)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(script|style|noscript|template|svg|canvas|iframe|form|nav|header|footer|aside|select)\b[^>]*\/?>/gi, ' ');
  const lines = [];
  const seen = new Set();
  const add = value => {
    let line = cleanLine(value);
    if (!line || line.length < 10 || line.length > 4000) return;
    if (line.length > MAX_PARAGRAPH_CHARS) line = line.slice(0, MAX_PARAGRAPH_CHARS);
    if (isBoilerplate(line) || seen.has(line)) return;
    seen.add(line);
    lines.push(line);
  };
  for (const match of cleaned.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)) add(match[1]);
  const totalChars = () => lines.join('').length;
  if (totalChars() < 120) {
    const blocks = [];
    const article = cleaned.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i);
    if (article) blocks.push(article[1]);
    const main = cleaned.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);
    if (main) blocks.push(main[1]);
    if (!blocks.length) {
      for (const match of cleaned.matchAll(/<div\b[^>]*class="[^"]*(?:article|content|post|detail|body|text)[^"]*"[^>]*>([\s\S]*?)<\/div>/gi)) {
        blocks.push(match[1]);
        if (blocks.length >= 4) break;
      }
    }
    for (const block of blocks) {
      const text = block
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/(?:p|div|section|h\d|li)>/gi, '\n')
        .replace(/<[^>]+>/g, ' ');
      for (const part of decodeEntities(text).split(/\n+/)) {
        add(part);
        if (lines.length >= MAX_PARAGRAPHS) break;
      }
      if (totalChars() >= 120) break;
    }
  }
  const paragraphs = [];
  let used = 0;
  for (const line of lines.slice(0, MAX_PARAGRAPHS)) {
    if (used + line.length > MAX_TOTAL_CHARS) break;
    paragraphs.push(line);
    used += line.length;
  }
  return { title, site, paragraphs };
}

// 解析 360 资讯搜索结果页，提取直链、标题、摘要和来源站点。
function parse360News(html) {
  const out = [];
  const seen = new Set();
  const blocks = String(html || '').match(/<li[^>]*class="[^"]*\bres-list\b[^"]*"[^>]*>[\s\S]*?<\/li>/gi) || [];
  for (const block of blocks) {
    const open = block.slice(0, block.indexOf('>') + 1);
    const attrUrl = (open.match(/\bdata-url="([^"]+)"/i) || [])[1];
    const href = (block.match(/<a[^>]+href="([^"]+)"/i) || [])[1];
    let url = decodeEntities(attrUrl || href || '').trim();
    if (!/^https?:\/\//i.test(url)) continue;
    try {
      const parsed = new URL(url);
      if (/(^|\.)so\.com$|(^|\.)360\.cn$/i.test(parsed.hostname)) continue;
      url = parsed.href;
    } catch { continue; }
    if (seen.has(url)) continue;
    const titleAttr = (block.match(/<a[^>]+title="([^"]*)"/i) || [])[1];
    const h3 = (block.match(/<h3[^>]*>([\s\S]*?)<\/h3>/i) || [])[1] || '';
    const title = cleanLine(titleAttr || h3);
    if (!title) continue;
    const summary = cleanLine((block.match(/<p[^>]*class="[^"]*\bsummary\b[^"]*"[^>]*>([\s\S]*?)<\/p>/i) || [])[1] || '');
    const site = cleanLine((block.match(/<cite[^>]*class="[^"]*\bsitename\b[^"]*"[^>]*>([\s\S]*?)<\/cite>/i) || [])[1] || '');
    seen.add(url);
    out.push({ title, url, summary, site });
    if (out.length >= MAX_RESULTS) break;
  }
  return out;
}

// 百度热搜页内嵌 s-data 中的 desc 摘要，作为最后的兜底。
function parseBaiduHotDesc(html, title) {
  const match = String(html || '').match(/<!--s-data:([\s\S]*?)-->/);
  if (!match) return null;
  let data;
  try { data = JSON.parse(match[1]); } catch { return null; }
  const norm = value => cleanLine(value).replace(/\s+/g, '');
  const target = norm(title);
  if (!target) return null;
  let best = '';
  for (const card of (data?.data?.cards || [])) {
    for (const item of (card?.content || [])) {
      const word = norm(item?.word || item?.query || '');
      const desc = cleanLine(item?.desc || '');
      if (!word || !desc) continue;
      if (word === target || target.includes(word) || word.includes(target)) {
        if (desc.length > best.length) best = desc;
      }
    }
  }
  return best || null;
}

function decodeHtmlBuffer(buf, contentType = '') {
  let charset = (/charset\s*=\s*["']?([\w-]+)/i.exec(contentType) || [])[1];
  if (!charset) {
    const head = buf.subarray(0, 4096).toString('latin1');
    charset = (/<meta[^>]+charset\s*=\s*["']?\s*([\w-]+)/i.exec(head) || [])[1];
  }
  let label = String(charset || 'utf-8').toLowerCase();
  if (label === 'gb2312' || label === 'gbk') label = 'gb18030';
  try { return new TextDecoder(label).decode(buf); } catch { return buf.toString('utf8'); }
}

async function readLimited(res, maxBytes) {
  const len = Number(res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-length') : NaN);
  if (Number.isFinite(len) && len > maxBytes) throw new ReaderError(502, '页面内容过大');
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch { /* 忽略 */ }
          throw new ReaderError(502, '页面内容过大');
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      try { reader.releaseLock(); } catch { /* 忽略 */ }
    }
    return Buffer.concat(chunks);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > maxBytes) throw new ReaderError(502, '页面内容过大');
  return buf;
}

async function safeFetchText(url, { fetchImpl, resolveHost, timeoutMs, maxBytes, headers, maxRedirects = MAX_REDIRECTS }) {
  let current = url;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    try {
      await assertSafeUrl(current, { resolveHost });
    } catch {
      throw new ReaderError(400, '链接地址不安全', 'unsafe_url');
    }
    const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(timeoutMs) : undefined;
    let res;
    try {
      res = await fetchImpl(current, { method: 'GET', redirect: 'manual', headers, signal });
    } catch (error) {
      if (error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        throw new ReaderError(504, '抓取超时，请稍后再试', 'timeout');
      }
      throw new ReaderError(502, '无法连接内容来源', 'network');
    }
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const location = res.headers && typeof res.headers.get === 'function' ? res.headers.get('location') : '';
      try { await res.body?.cancel?.(); } catch { /* 忽略 */ }
      if (!location) throw new ReaderError(502, '来源页面跳转异常', 'redirect');
      try { current = new URL(location, current).href; } catch { throw new ReaderError(502, '来源页面跳转异常', 'redirect'); }
      continue;
    }
    if (!res.ok) {
      try { await res.body?.cancel?.(); } catch { /* 忽略 */ }
      throw new ReaderError(res.status === 404 ? 404 : 502,
        res.status === 404 ? '原文页面不存在' : `原文页面暂时无法访问（HTTP ${res.status}）`, 'http');
    }
    const contentType = res.headers && typeof res.headers.get === 'function' ? (res.headers.get('content-type') || '') : '';
    if (contentType && !/html|xml|text\/plain/i.test(contentType)) {
      try { await res.body?.cancel?.(); } catch { /* 忽略 */ }
      throw new ReaderError(415, '该链接不是网页正文', 'content_type');
    }
    let buf;
    try { buf = await readLimited(res, maxBytes); }
    catch (error) {
      if (error instanceof ReaderError) throw error;
      throw new ReaderError(502, '读取原文失败', 'read');
    }
    return { text: decodeHtmlBuffer(buf, contentType), finalUrl: current };
  }
  throw new ReaderError(502, '来源页面跳转次数过多', 'redirect');
}

function hostOf(url) {
  try { return new URL(url).hostname; } catch { return ''; }
}

function createDailyHotReader({
  fetchImpl = globalThis.fetch,
  resolveHost,
  timeoutMs = 15000,
  maxBytes = MAX_PAGE_BYTES,
  now = Date.now,
  cacheTtl = CACHE_TTL,
} = {}) {
  const cache = new Map();
  const headers = {
    'User-Agent': UA,
    Accept: 'text/html,application/xhtml+xml,application/json;q=0.8,*/*;q=0.5',
    'Accept-Language': 'zh-CN,zh;q=0.9',
  };
  const requestOptions = () => ({ fetchImpl, resolveHost, timeoutMs, maxBytes, headers });

  function remember(key, value) {
    if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value);
    cache.set(key, { at: now(), value });
  }

  function validateItemUrl(item) {
    const originalUrl = String(item?.url || '').trim();
    let parsed;
    try { parsed = new URL(originalUrl); } catch { throw new ReaderError(400, '热点链接不合法', 'bad_url'); }
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new ReaderError(400, '热点链接不合法', 'bad_url');
    return { originalUrl, parsed };
  }

  function buildQueries(title, hostname) {
    const queryCandidates = [];
    const addQuery = value => {
      const query = cleanLine(value).slice(0, 80);
      if (query && !queryCandidates.includes(query)) queryCandidates.push(query);
    };
    addQuery(title || hostname);
    // 知乎等平台的标题常带长问句，整句搜索可能没有结果，再取第一个分句重试。
    const clauses = title.split(/[，,。.！!？?；;：:|｜]/).map(part => part.trim()).filter(Boolean);
    if (clauses.length > 1) addQuery(clauses[0]);
    // 再用空格分隔后的首个关键词组重试（例如「今晚调油价 系年内第8次下降」→「今晚调油价」）。
    const tokens = title.split(/\s+/).map(part => part.trim()).filter(part => part.length >= 2);
    if (tokens.length > 1) addQuery(tokens[0]);
    return queryCandidates;
  }

  async function fetchSearchResults(queryCandidates) {
    let searchResults = [];
    let searchFailed = false;
    for (const query of queryCandidates.slice(0, 3)) {
      try {
        const search = await safeFetchText(`${SEARCH_URL}?q=${encodeURIComponent(query)}`, requestOptions());
        searchResults = parse360News(search.text);
        searchFailed = false;
        if (searchResults.length) break;
      } catch {
        searchFailed = true;
      }
    }
    return { searchResults, searchFailed };
  }

  async function readSearchArticles(searchResults, { key, title, cacheKey: storeKey = key }) {
    for (const result of searchResults) {
      try {
        const page = await safeFetchText(result.url, requestOptions());
        const article = extractArticle(page.text, { baseUrl: page.finalUrl });
        if (article.paragraphs.join('').length < 60) continue;
        const value = {
          ok: true,
          mode: 'article',
          title: article.title || result.title || title,
          site: article.site || result.site || hostOf(page.finalUrl),
          url: result.url,
          finalUrl: page.finalUrl,
          originalUrl: key,
          paragraphs: article.paragraphs,
          fetchedAt: new Date(now()).toISOString(),
        };
        remember(storeKey, value);
        return value;
      } catch { /* 换下一条结果 */ }
    }
    return null;
  }

  function snippetsFrom(searchResults, key, title, hostname) {
    const snippets = searchResults
      .filter(result => result.summary)
      .map(({ title: resultTitle, url, site, summary }) => ({ title: resultTitle, url, site, summary }));
    if (!snippets.length) return null;
    return {
      ok: true, mode: 'search', title: title || hostname, site: '360 资讯', url: '', originalUrl: key,
      paragraphs: [], results: snippets, fetchedAt: new Date(now()).toISOString(),
    };
  }

  async function readDomestic(item) {
    const { parsed } = validateItemUrl(item);
    const key = parsed.href;
    const cached = cache.get(key);
    if (cached && now() - cached.at < cacheTtl) return cached.value;

    const title = cleanLine(item?.title || '');
    const { searchResults, searchFailed } = await fetchSearchResults(buildQueries(title, parsed.hostname));
    const found = await readSearchArticles(searchResults, { key, title, cacheKey: key });
    if (found) return found;

    const snippets = snippetsFrom(searchResults, key, title, parsed.hostname);
    if (snippets) {
      remember(key, snippets);
      return snippets;
    }

    try {
      const page = await safeFetchText(BAIDU_HOT_URL, requestOptions());
      const desc = parseBaiduHotDesc(page.text, title);
      if (desc) {
        const value = {
          ok: true, mode: 'summary', title: title || parsed.hostname, site: '百度热搜', url: '', originalUrl: key,
          paragraphs: [desc], fetchedAt: new Date(now()).toISOString(),
        };
        remember(key, value);
        return value;
      }
    } catch { /* 忽略 */ }

    throw new ReaderError(searchFailed ? 502 : 502, '暂时无法读取这条热点的正文，请稍后重试或查看原文', 'no_content');
  }

  // 综合热点和 AI 科技：证据链接本身就是文章页，先直接抓取；失败再找相关报道；
  // 都不行时用榜单自带的上榜原因兜底，保证页面里总有可读内容。
  async function readForeign(item) {
    const { parsed } = validateItemUrl(item);
    try { await assertSafeUrl(parsed.href, { resolveHost }); }
    catch { throw new ReaderError(400, '链接地址不安全', 'unsafe_url'); }
    const storeKey = 'foreign:' + parsed.href;
    const cached = cache.get(storeKey);
    if (cached && now() - cached.at < cacheTtl) return cached.value;

    const title = cleanLine(item?.title || '');
    const hostname = parsed.hostname;

    try {
      const page = await safeFetchText(parsed.href, requestOptions());
      const article = extractArticle(page.text, { baseUrl: page.finalUrl });
      if (article.paragraphs.join('').length >= 60) {
        const value = {
          ok: true, mode: 'article',
          title: article.title || title || hostname,
          site: article.site || hostOf(page.finalUrl),
          url: parsed.href, finalUrl: page.finalUrl, originalUrl: parsed.href,
          paragraphs: article.paragraphs, fetchedAt: new Date(now()).toISOString(),
        };
        remember(storeKey, value);
        return value;
      }
    } catch { /* 不是文章页或被拦截，继续找相关报道 */ }

    const { searchResults } = await fetchSearchResults(buildQueries(title || hostname, hostname));
    const found = await readSearchArticles(searchResults, { key: parsed.href, title, cacheKey: storeKey });
    if (found) return found;
    const snippets = snippetsFrom(searchResults, parsed.href, title || hostname, hostname);
    if (snippets) {
      remember(storeKey, snippets);
      return snippets;
    }

    const why = cleanLine(item?.why || '');
    if (why) {
      const value = {
        ok: true, mode: 'summary', title: title || hostname, site: '热点摘要', url: '', originalUrl: parsed.href,
        paragraphs: [why], fetchedAt: new Date(now()).toISOString(),
      };
      remember(storeKey, value);
      return value;
    }

    throw new ReaderError(502, '暂时无法读取这条热点的正文，请稍后重试或查看原文', 'no_content');
  }

  async function read(item, { board = 'domestic' } = {}) {
    if (board === 'general' || board === 'ai') return readForeign(item);
    return readDomestic(item);
  }

  return { read, cache };
}

module.exports = {
  createDailyHotReader,
  ReaderError,
  extractArticle,
  parse360News,
  parseBaiduHotDesc,
  decodeHtmlBuffer,
  decodeEntities,
};
