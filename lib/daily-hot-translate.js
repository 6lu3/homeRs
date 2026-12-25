'use strict';
// 每日热点翻译：把综合热点 / AI 科技榜的英文标题和上榜原因译成中文。
// 复用已配置的文字模型（AI 问答或周报整理），结果按原文指纹缓存在 data/daily-hot/translations.json。
// 网络、配置、目录、时钟都由外部注入，方便离线测试；key 只在请求头里，不写日志、不返回前端。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { buildTextRequest, extractReplyText } = require('./report-ai');
const { ServiceError, callProvider, createUsage, localDate } = require('./provider-guard');

class TranslateError extends ServiceError {
  constructor(status, message) { super(status, message); this.name = 'TranslateError'; }
}

const MAX_TITLE = 200;
const MAX_WHY = 400;
const MAX_ITEMS = 10;
const CACHE_LIMIT = 600;
const MAX_ARTICLE_PARAGRAPHS = 60;
const MAX_ARTICLE_PARAGRAPH = 4000;
const MAX_SEARCH_RESULTS = 6;
const MAX_TRANSLATED_SEGMENT = 4000;
const READER_CHUNK_CHARS = 6000;
const READER_CACHE_LIMIT = 120;
const TIMEOUT_SEC = 60;
const FORMATS = new Set(['openai', 'anthropic', 'responses']);
const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
const str = v => (typeof v === 'string' ? v.trim() : '');
const cut = (s, n) => [...String(s ?? '')].slice(0, n).join('');
const hasChinese = s => /[\u3400-\u9fff]/.test(String(s ?? ''));

function validUrl(value) {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch { return false; }
}

function cacheKey(title, why) {
  return crypto.createHash('sha256').update(String(title ?? '') + '\n' + String(why ?? '')).digest('hex').slice(0, 32);
}

// 已经含中文的条目不需要翻译（标题和原因都是中文时跳过）。
function needsTranslation(item) {
  return !hasChinese(item.title) || (!!item.why && !hasChinese(item.why));
}

function normalizeItems(items) {
  const out = [];
  for (const raw of Array.isArray(items) ? items : []) {
    if (!isObj(raw) || out.length >= MAX_ITEMS) continue;
    const title = cut(str(raw.title), MAX_TITLE);
    if (!title) continue;
    const url = str(raw.url);
    if (!validUrl(url)) continue;
    const why = cut(str(raw.why), MAX_WHY);
    out.push({ title, why, url });
  }
  return out;
}

function buildPrompt(items) {
  const rows = items.map((item, index) => ({ id: index + 1, title: item.title, why: item.why }));
  return [
    '你是新闻热点的中文翻译助手。请把下面 JSON 数组里的英文热点标题（title）和上榜原因（why）翻译成自然、准确的简体中文。',
    '',
    '要求：',
    '1. 标题要像中文新闻/科技媒体的标题，简洁通顺，不要逐字硬译。',
    '2. 上榜原因要完整通顺，保留关键事实和数字，不要扩写或加入原文没有的信息。',
    '3. 人名、公司名、产品名、模型名等专有名词保留常用英文原名；没有通行中文译名的不要硬译。',
    '4. 只返回 JSON，不要 markdown 代码块或任何其他说明，格式为：',
    '{"items":[{"id":1,"title":"中文标题","why":"中文原因"}]}',
    '5. id 必须与输入项一一对应，不要遗漏或新增。',
    '',
    '待翻译内容：',
    JSON.stringify(rows),
  ].join('\n');
}

// 宽松解析模型回复：只接受序号在范围内的条目，重复序号以先出现的为准，截断超长内容。
function parseTranslationReply(text, count) {
  const out = new Map();
  const s = String(text ?? '');
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return out;
  let json;
  try { json = JSON.parse(s.slice(a, b + 1)); } catch { return out; }
  if (!isObj(json) || !Array.isArray(json.items)) return out;
  for (const row of json.items) {
    if (!isObj(row)) continue;
    const id = Number(row.id);
    if (!Number.isInteger(id) || id < 1 || id > count || out.has(id)) continue;
    const title = cut(str(row.title), MAX_TITLE);
    if (!title) continue;
    out.set(id, { title, why: cut(str(row.why), MAX_WHY) });
  }
  return out;
}

// ---------- 站内阅读正文翻译 ----------

function normalizeReaderData(data) {
  const title = cut(str(data && data.title), MAX_TITLE);
  const paragraphs = (Array.isArray(data && data.paragraphs) ? data.paragraphs : [])
    .slice(0, MAX_ARTICLE_PARAGRAPHS)
    .map(p => cut(str(p), MAX_ARTICLE_PARAGRAPH));
  const results = (Array.isArray(data && data.results) ? data.results : [])
    .slice(0, MAX_SEARCH_RESULTS)
    .map(r => ({
      title: cut(str(r && r.title), MAX_TITLE),
      summary: cut(str(r && r.summary), MAX_ARTICLE_PARAGRAPH),
    }));
  return { title, paragraphs, results };
}

function readerCacheKey(data) {
  const norm = normalizeReaderData(data);
  return crypto.createHash('sha256').update(JSON.stringify({
    mode: str(data && data.mode),
    title: norm.title,
    paragraphs: norm.paragraphs,
    results: norm.results,
  })).digest('hex').slice(0, 32);
}

function buildReaderPrompt(title, rows) {
  return [
    '你是新闻文章的中文翻译助手。请把下面 JSON 里的标题（title）和按编号给出的文本片段（segments）翻译成自然、准确的简体中文。',
    '',
    '要求：',
    '1. 标题译成简洁通顺的中文新闻/科技媒体标题，不要逐字硬译；title 为空时返回空字符串。',
    '2. 每个片段要完整翻译，保留关键事实和数字，不要扩写或加入原文没有的信息；人名、公司名、产品名、模型名等专有名词保留常用英文原名。',
    '3. 只返回 JSON，不要 markdown 代码块或任何其他说明，格式为：',
    '{"title":"中文标题","segments":[{"id":1,"text":"中文译文"}]}',
    '4. id 必须与输入片段一一对应，不要遗漏或新增。',
    '',
    '待翻译内容：',
    JSON.stringify({ title: title || '', segments: rows }),
  ].join('\n');
}

// 宽松解析正文翻译回复：只接受本次请求里的片段序号，重复序号以先出现的为准。
function parseReaderReply(text, allowedIds) {
  const out = { title: '', segments: new Map() };
  const s = String(text ?? '');
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return out;
  let json;
  try { json = JSON.parse(s.slice(a, b + 1)); } catch { return out; }
  if (!isObj(json)) return out;
  if (typeof json.title === 'string') out.title = cut(json.title.trim(), MAX_TITLE);
  const allowed = allowedIds instanceof Set ? allowedIds : new Set(Array.isArray(allowedIds) ? allowedIds : []);
  if (Array.isArray(json.segments)) {
    for (const row of json.segments) {
      if (!isObj(row)) continue;
      const id = Number(row.id);
      if (!Number.isInteger(id) || !allowed.has(id) || out.segments.has(id)) continue;
      const textValue = cut(str(row.text), MAX_TRANSLATED_SEGMENT);
      if (!textValue) continue;
      out.segments.set(id, textValue);
    }
  }
  return out;
}

function chunkSegments(segments, maxChars = READER_CHUNK_CHARS) {
  const chunks = [];
  let current = [];
  let size = 0;
  for (const seg of segments) {
    const len = seg.text.length;
    if (current.length && size + len > maxChars) {
      chunks.push(current);
      current = [];
      size = 0;
    }
    current.push(seg);
    size += len;
  }
  if (current.length) chunks.push(current);
  return chunks;
}

function planReaderTranslation(data) {
  const norm = normalizeReaderData(data);
  const segments = [];
  let nextId = 1;
  const titleNeeded = !!norm.title && !hasChinese(norm.title);
  norm.paragraphs.forEach((text, index) => {
    if (text && !hasChinese(text)) segments.push({ id: nextId++, text, kind: 'paragraph', index });
  });
  norm.results.forEach((r, index) => {
    if (r.title && !hasChinese(r.title)) segments.push({ id: nextId++, text: r.title, kind: 'resultTitle', index });
    if (r.summary && !hasChinese(r.summary)) segments.push({ id: nextId++, text: r.summary, kind: 'resultSummary', index });
  });
  return { norm, titleNeeded, segments };
}

function mergeReaderRow(data, row) {
  const out = { ...data, translated: true };
  if (row.title) out.title = row.title;
  const paragraphs = Array.isArray(data.paragraphs) ? data.paragraphs : [];
  if (row.paragraphs.length) {
    out.paragraphs = paragraphs.map((p, i) => (i < row.paragraphs.length ? row.paragraphs[i] : p));
  }
  const results = Array.isArray(data.results) ? data.results : [];
  if (row.results.length) {
    out.results = results.map((orig, i) => (i < row.results.length
      ? { ...orig, title: row.results[i].title || orig.title, summary: row.results[i].summary || orig.summary }
      : orig));
  }
  return out;
}

function createDailyHotTranslator({ getConfig, dataDir, fetchImpl = fetch, log = console.log, now = () => Date.now(), today = localDate } = {}) {
  if (!dataDir) throw new Error('热点翻译需要 dataDir');
  const file = path.join(dataDir, 'translations.json');
  const readerFile = path.join(dataDir, 'reader-translations.json');
  try { fs.mkdirSync(dataDir, { recursive: true }); } catch { /* 写入缓存或用量文件失败时会自己记日志 */ }
  const usage = createUsage({ file: path.join(dataDir, 'translate-usage.json'), today, log, label: '热点翻译' });
  let cache = null;
  let readerCache = null;
  let inflight = null;
  const readerInflight = new Map();

  function loadCache() {
    if (cache) return cache;
    cache = {};
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (isObj(parsed)) {
        for (const [key, row] of Object.entries(parsed)) {
          if (!isObj(row)) continue;
          const title = cut(str(row.title), MAX_TITLE);
          if (!title || !/^[a-f0-9]{32}$/.test(key)) continue;
          cache[key] = { title, why: cut(str(row.why), MAX_WHY), at: Number(row.at) || 0 };
        }
      }
    } catch { /* 首次使用或文件损坏：从空缓存开始 */ }
    return cache;
  }

  function saveCache() {
    try {
      const rows = Object.entries(cache)
        .sort((a, b) => (b[1].at || 0) - (a[1].at || 0))
        .slice(0, CACHE_LIMIT);
      cache = Object.fromEntries(rows);
      fs.mkdirSync(dataDir, { recursive: true });
      const temp = file + '.' + crypto.randomUUID() + '.tmp';
      fs.writeFileSync(temp, JSON.stringify(cache), { mode: 0o600, flag: 'wx' });
      fs.renameSync(temp, file);
    } catch { log('热点翻译：翻译缓存写入失败'); }
  }

  function cachedFor(item) {
    return loadCache()[cacheKey(item.title, item.why)] || null;
  }

  function collect(list) {
    const out = {};
    for (const item of list) {
      const hit = cachedFor(item);
      if (hit) out[item.url] = { title: hit.title, why: hit.why };
    }
    return out;
  }

  function loadReaderCache() {
    if (readerCache) return readerCache;
    readerCache = {};
    try {
      const parsed = JSON.parse(fs.readFileSync(readerFile, 'utf8'));
      if (isObj(parsed)) {
        for (const [key, row] of Object.entries(parsed)) {
          if (!isObj(row) || !/^[a-f0-9]{32}$/.test(key)) continue;
          const paragraphs = (Array.isArray(row.paragraphs) ? row.paragraphs : [])
            .map(p => cut(str(p), MAX_TRANSLATED_SEGMENT));
          const results = (Array.isArray(row.results) ? row.results : []).map(r => ({
            title: cut(str(r && r.title), MAX_TITLE),
            summary: cut(str(r && r.summary), MAX_TRANSLATED_SEGMENT),
          }));
          readerCache[key] = {
            mode: str(row.mode), title: cut(str(row.title), MAX_TITLE), paragraphs, results, at: Number(row.at) || 0,
          };
        }
      }
    } catch { /* 首次使用或文件损坏：从空缓存开始 */ }
    return readerCache;
  }

  function saveReaderCache() {
    try {
      const rows = Object.entries(readerCache)
        .sort((a, b) => (b[1].at || 0) - (a[1].at || 0))
        .slice(0, READER_CACHE_LIMIT);
      readerCache = Object.fromEntries(rows);
      fs.mkdirSync(dataDir, { recursive: true });
      const temp = readerFile + '.' + crypto.randomUUID() + '.tmp';
      fs.writeFileSync(temp, JSON.stringify(readerCache), { mode: 0o600, flag: 'wx' });
      fs.renameSync(temp, readerFile);
    } catch { log('热点翻译：正文翻译缓存写入失败'); }
  }

  async function readyConfig() {
    let cfg;
    try { cfg = getConfig && await getConfig(); } catch { cfg = null; }
    if (!cfg || !cfg.enabled || !cfg.url || !cfg.key || !cfg.model) {
      throw new TranslateError(503, (cfg && cfg.problem) || '还没有配置可用的文字模型，请先在 AI 设置里配置 AI 问答或周报模型');
    }
    const dailyLimit = Number.isInteger(cfg.dailyLimit) && cfg.dailyLimit >= 0 ? cfg.dailyLimit : 0;
    if (dailyLimit > 0 && !usage.tryConsume(dailyLimit)) {
      throw new TranslateError(429, '今天的热点翻译次数用完了，请明天再试或调高每日上限');
    }
    return cfg;
  }

  async function callModel(cfg, prompt) {
    const format = FORMATS.has(cfg.format) ? cfg.format : 'openai';
    const req = buildTextRequest({ ...cfg, format, extra: isObj(cfg.extra) ? cfg.extra : {} }, prompt);
    const raw = await callProvider({
      fetchImpl, url: req.url, headers: req.headers, body: req.body,
      timeoutSec: Number(cfg.timeoutSec) > 0 ? Number(cfg.timeoutSec) : TIMEOUT_SEC,
      log, unreadable: '没有读懂 AI 的翻译结果，请重试', ErrorClass: TranslateError, label: '热点翻译',
      messages: {
        timeout: 'AI 翻译超时，请稍后再试',
        connect: '连不上 AI 服务，请稍后再试',
        rejected: 'AI 服务拒绝了请求，请检查模型配置',
        failed: status => `AI 服务出错（HTTP ${status}），请稍后再试`,
      },
    });
    let json;
    try { json = JSON.parse(raw); } catch { throw new TranslateError(502, 'AI 返回了无法理解的内容，请重试'); }
    return extractReplyText(format, json);
  }

  async function requestTranslations(missing) {
    const cfg = await readyConfig();
    const parsed = parseTranslationReply(await callModel(cfg, buildPrompt(missing)), missing.length);
    if (!parsed.size) throw new TranslateError(502, 'AI 返回了无法理解的翻译内容，请重试');
    const map = loadCache();
    const at = now();
    for (const [id, tr] of parsed) {
      const item = missing[id - 1];
      map[cacheKey(item.title, item.why)] = { title: tr.title, why: tr.why || item.why, at };
    }
    saveCache();
  }

  async function translate(items) {
    const list = normalizeItems(items).filter(needsTranslation);
    if (!list.length) return {};
    // 同一时间只向上游发一个翻译请求；并发的第二个请求等前一个完成后复用结果。
    // 最多两轮，避免模型漏返回某些条目时反复调用上游。
    for (let round = 0; round < 2; round++) {
      const missing = list.filter(item => !cachedFor(item));
      if (!missing.length) break;
      if (!inflight) {
        inflight = (async () => {
          try { await requestTranslations(missing); }
          finally { inflight = null; }
        })();
      }
      await inflight;
    }
    return collect(list);
  }

  async function requestReaderTranslation(data, key, plan) {
    const cfg = await readyConfig();
    const chunks = plan.segments.length ? chunkSegments(plan.segments) : [[]];
    const translated = new Map();
    let translatedTitle = '';
    for (let index = 0; index < chunks.length; index++) {
      const chunk = chunks[index];
      const rows = chunk.map(seg => ({ id: seg.id, text: seg.text }));
      const promptTitle = index === 0 && plan.titleNeeded ? plan.norm.title : '';
      const allowed = new Set(chunk.map(seg => seg.id));
      for (let attempt = 0; attempt < 2; attempt++) {
        const reply = await callModel(cfg, buildReaderPrompt(promptTitle, rows));
        const parsed = parseReaderReply(reply, allowed);
        if (index === 0 && plan.titleNeeded && parsed.title) translatedTitle = parsed.title;
        for (const [id, text] of parsed.segments) {
          if (!translated.has(id)) translated.set(id, text);
        }
        if (chunk.every(seg => translated.has(seg.id))) break;
        if (attempt === 1) throw new TranslateError(502, 'AI 返回了不完整的正文翻译，请重试');
      }
    }
    const paragraphTr = new Map();
    const resultTitleTr = new Map();
    const resultSummaryTr = new Map();
    for (const seg of plan.segments) {
      if (!translated.has(seg.id)) continue;
      if (seg.kind === 'paragraph') paragraphTr.set(seg.index, translated.get(seg.id));
      else if (seg.kind === 'resultTitle') resultTitleTr.set(seg.index, translated.get(seg.id));
      else if (seg.kind === 'resultSummary') resultSummaryTr.set(seg.index, translated.get(seg.id));
    }
    const row = {
      mode: str(data.mode),
      title: plan.titleNeeded ? (translatedTitle || plan.norm.title) : plan.norm.title,
      paragraphs: plan.norm.paragraphs.map((p, i) => (paragraphTr.has(i) ? paragraphTr.get(i) : p)),
      results: plan.norm.results.map((r, i) => ({
        title: resultTitleTr.has(i) ? resultTitleTr.get(i) : r.title,
        summary: resultSummaryTr.has(i) ? resultSummaryTr.get(i) : r.summary,
      })),
      at: now(),
    };
    const map = loadReaderCache();
    map[key] = row;
    saveReaderCache();
  }

  async function translateReader(data) {
    if (!isObj(data)) throw new TranslateError(400, '没有可翻译的正文');
    const plan = planReaderTranslation(data);
    if (!plan.titleNeeded && !plan.segments.length) return { ...data, translated: true };
    const key = readerCacheKey(data);
    const hit = loadReaderCache()[key];
    if (hit) return mergeReaderRow(data, hit);
    let pending = readerInflight.get(key);
    if (!pending) {
      pending = (async () => {
        try { await requestReaderTranslation(data, key, plan); }
        finally { readerInflight.delete(key); }
      })();
      readerInflight.set(key, pending);
    }
    await pending;
    const saved = loadReaderCache()[key];
    if (!saved) throw new TranslateError(502, 'AI 返回了无法理解的翻译内容，请重试');
    return mergeReaderRow(data, saved);
  }

  return { translate, translateReader, file };
}

module.exports = {
  createDailyHotTranslator, TranslateError, buildPrompt, parseTranslationReply, hasChinese, cacheKey,
  buildReaderPrompt, parseReaderReply, readerCacheKey,
  MAX_TITLE, MAX_WHY, MAX_ITEMS,
};
