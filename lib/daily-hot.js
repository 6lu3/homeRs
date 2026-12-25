'use strict';
// 每日热点：校验上游 last30days-skill 的 discovery JSON、生成快照、映射给页面用的视图。
// 纯函数，无 I/O，可直接用假数据离线测试。

const BOARD_IDS = ['domestic', 'general', 'ai'];
const GOOD_STATES = new Set(['ok', 'no-results', 'skipped-unconfigured']);
const MAX_ITEMS = 10;
const MAX_SOURCE_NAME = 40;

const cut = (s, n) => [...String(s ?? '')].slice(0, n).join('');

function normalizeSource(value) {
  if (typeof value !== 'string') return '';
  const name = value.trim().toLowerCase();
  if (!name || name.length > MAX_SOURCE_NAME || !/^[a-z0-9_-]+$/.test(name)) return '';
  return name;
}

// 只接受有效的 https 地址；其他协议和格式一律返回空串。
function httpsUrl(value) {
  if (typeof value !== 'string') return '';
  const raw = value.trim();
  if (!raw || raw.length > 2048) return '';
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' ? u.href : '';
  } catch { return ''; }
}

function toSnapshot(raw, { board, now } = {}) {
  if (!BOARD_IDS.includes(board)) throw new RangeError('未知榜单');
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.kind !== 'discovery' || !Array.isArray(raw.results)) {
    throw new Error('上游结果格式不正确');
  }
  if (raw.outcome !== undefined && raw.outcome !== 'ok' && raw.outcome !== 'nothing-solid') {
    throw new Error('上游结果状态异常：' + String(raw.outcome));
  }
  const items = [];
  for (const r of raw.results) {
    if (!r || typeof r !== 'object') continue;
    const title = cut(String(r.topic ?? '').trim(), 200);
    if (!title) continue;
    const urls = Array.isArray(r.evidence_urls) ? r.evidence_urls : [];
    let url = '';
    for (const candidate of urls) { url = httpsUrl(candidate); if (url) break; }
    if (!url) continue;
    const sources = [];
    for (const s of Array.isArray(r.sources) ? r.sources : []) {
      const name = normalizeSource(s);
      if (name && !sources.includes(name)) sources.push(name);
    }
    items.push({
      rank: items.length + 1,
      title,
      why: cut(String(r.why_spiking ?? '').trim(), 400),
      sources,
      url,
    });
    if (items.length >= MAX_ITEMS) break;
  }

  const sourceStatus = {};
  const unavailableSources = [];
  const skippedSources = [];
  const rawStatus = raw.source_status && typeof raw.source_status === 'object' ? raw.source_status : {};
  for (const [key, value] of Object.entries(rawStatus)) {
    const name = normalizeSource(key);
    if (!name) continue;
    const state = typeof value === 'string' ? value
      : value && typeof value.state === 'string' ? value.state : 'error';
    sourceStatus[name] = state;
    if (state === 'skipped-unconfigured') skippedSources.push(name);
    if (!GOOD_STATES.has(state)) unavailableSources.push(name);
  }

  const warnings = (Array.isArray(raw.warnings) ? raw.warnings : [])
    .filter(w => typeof w === 'string' && w.trim())
    .slice(0, 10)
    .map(w => cut(w.trim(), 300));

  // 所有来源都不可用（含只剩未配置的来源）时，本轮没有可采信的结果，按失败处理以保留上一期。
  const usableSources = Object.values(sourceStatus).filter(s => s === 'ok' || s === 'no-results');
  if (items.length === 0 && unavailableSources.length > 0 && usableSources.length === 0) {
    throw new Error('所有来源均不可用');
  }

  const status = items.length === 0 ? 'empty' : unavailableSources.length ? 'partial' : 'ok';
  return {
    schemaVersion: 1,
    board,
    status,
    updatedAt: now instanceof Date && !Number.isNaN(now.getTime()) ? now.toISOString() : new Date().toISOString(),
    items,
    sourceStatus,
    unavailableSources,
    skippedSources,
    warnings,
    failure: null,
  };
}

function failedSnapshot(previous, { board, now } = {}) {
  if (!BOARD_IDS.includes(board)) throw new RangeError('未知榜单');
  const at = now instanceof Date && !Number.isNaN(now.getTime()) ? now.toISOString() : new Date().toISOString();
  if (previous && typeof previous === 'object' && previous.board === board
    && previous.status !== 'failed' && typeof previous.updatedAt === 'string') {
    return { ...previous, failure: { at } };
  }
  return {
    schemaVersion: 1, board, status: 'failed', updatedAt: null, items: [],
    sourceStatus: {}, unavailableSources: [], skippedSources: [], warnings: [],
    failure: { at },
  };
}

function boardView(snapshot) {
  const empty = { state: 'waiting', updatedAt: null, failure: false, items: [], unavailableSources: [], skippedSources: [], sourceStatus: {} };
  if (!snapshot) return empty;
  if (snapshot.status === 'failed') return { ...empty, state: 'unavailable', failure: true };
  return {
    state: snapshot.status,
    updatedAt: snapshot.updatedAt,
    failure: !!snapshot.failure,
    items: Array.isArray(snapshot.items) ? snapshot.items : [],
    unavailableSources: Array.isArray(snapshot.unavailableSources) ? snapshot.unavailableSources : [],
    skippedSources: Array.isArray(snapshot.skippedSources) ? snapshot.skippedSources : [],
    sourceStatus: snapshot.sourceStatus && typeof snapshot.sourceStatus === 'object' ? snapshot.sourceStatus : {},
  };
}

module.exports = { BOARD_IDS, MAX_ITEMS, toSnapshot, failedSnapshot, boardView };
