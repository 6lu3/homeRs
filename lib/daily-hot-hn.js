'use strict';
// 上游发现结果不足 10 条时，用 Hacker News Algolia 榜单兜底。
// 只访问固定接口，不接受外部传入的 URL。
const HN_API = 'https://hn.algolia.com/api/v1/search';
const HN_ITEM = 'https://news.ycombinator.com/item?id=';
const FETCH_TIMEOUT_MS = 15000;
const MIN_POINTS = 20;
const AI_QUERIES = ['AI', 'LLM', 'OpenAI', 'Anthropic'];
const AI_RE = /(?:\bai\b|\ba\.i\.\b|\bllms?\b|openai|anthropic|chatgpt|\bgpt\b|gemini|deepmind|claude|copilot|deepseek|llama|mistral|qwen|grok|hugging face|machine learning|deep learning|neural network|transformer|stable diffusion|midjourney|artificial intelligence)/i;

function buildHnSearchUrls({ board, lookbackDays = 2, now = new Date() } = {}) {
  if (board === 'general') {
    return [`${HN_API}?tags=front_page&hitsPerPage=50`];
  }
  if (board === 'ai') {
    const ms = now instanceof Date && !Number.isNaN(now.getTime()) ? now.getTime() : Date.now();
    const days = Number.isFinite(lookbackDays) && lookbackDays > 0 ? lookbackDays : 2;
    const since = Math.floor(ms / 1000) - Math.floor(days * 86400);
    const filters = encodeURIComponent(`created_at_i>${since},points>${MIN_POINTS}`);
    return AI_QUERIES.map(query =>
      `${HN_API}?query=${encodeURIComponent(query)}&tags=story&numericFilters=${filters}&hitsPerPage=30`);
  }
  return [];
}

function normalizedUrlKey(value) {
  try {
    const u = new URL(String(value));
    u.hash = '';
    const pathname = u.pathname.length > 1 ? u.pathname.replace(/\/+$/, '') : u.pathname;
    return `${u.protocol}//${u.host.toLowerCase()}${pathname}${u.search}`;
  } catch {
    return '';
  }
}

function titleKey(value) {
  return String(value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function storyUrl(hit) {
  const raw = typeof hit.url === 'string' ? hit.url.trim() : '';
  if (raw) {
    try {
      const u = new URL(raw);
      if (u.protocol === 'https:') return u.href;
    } catch { /* 回退到 HN 讨论链接 */ }
  }
  const id = hit.objectID ?? hit.id ?? hit.story_id;
  return id === undefined || id === null || String(id).charAt(0) === '-' ? '' : `${HN_ITEM}${encodeURIComponent(String(id))}`;
}

async function fetchJson(url, fetchImpl) {
  const response = await fetchImpl(url, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response || !response.ok) return null;
  return response.json();
}

async function fetchHackerNewsFallback({
  board, existing = [], limit = 10, lookbackDays = 2, now = new Date(), fetchImpl = fetch,
} = {}) {
  const urls = buildHnSearchUrls({ board, lookbackDays, now });
  if (!urls.length || !(limit > 0)) return [];

  const pages = await Promise.all(urls.map(async url => {
    try {
      const data = await fetchJson(url, fetchImpl);
      return data && Array.isArray(data.hits) ? data.hits : [];
    } catch {
      return [];
    }
  }));

  const seenUrls = new Set();
  const seenTitles = new Set();
  for (const item of Array.isArray(existing) ? existing : []) {
    if (!item || typeof item !== 'object') continue;
    const uKey = normalizedUrlKey(item.url);
    if (uKey) seenUrls.add(uKey);
    const tKey = titleKey(item.title);
    if (tKey) seenTitles.add(tKey);
  }

  const candidates = [];
  for (const hits of pages) {
    for (const hit of hits) {
      if (!hit || typeof hit !== 'object') continue;
      const title = String(hit.title ?? '').trim();
      if (!title) continue;
      if (board === 'ai' && !AI_RE.test(title)) continue;
      const points = Number(hit.points) || 0;
      if (points < MIN_POINTS) continue;
      const url = storyUrl(hit);
      if (!url) continue;
      const uKey = normalizedUrlKey(url);
      const tKey = titleKey(title);
      if (uKey && seenUrls.has(uKey)) continue;
      if (tKey && seenTitles.has(tKey)) continue;
      if (uKey) seenUrls.add(uKey);
      if (tKey) seenTitles.add(tKey);
      candidates.push({
        title, url, points,
        comments: Number(hit.num_comments) || 0,
      });
    }
  }

  candidates.sort((a, b) => b.points - a.points || b.comments - a.comments);
  return candidates.slice(0, limit).map(c => ({
    topic: c.title,
    why_spiking: `Hacker News: ${c.points} points, ${c.comments} comments`,
    sources: ['hackernews'],
    evidence_urls: [c.url],
  }));
}

module.exports = {
  HN_API, MIN_POINTS, AI_QUERIES,
  buildHnSearchUrls, fetchHackerNewsFallback,
};
