'use strict';
// 每日热点采集脚本：调用 last30days-skill 生成两张榜单快照，供 systemd timer 定时运行。
// 用法：INVENTORY_DATA=... LAST30DAYS_PYTHON=python3 LAST30DAYS_SKILL_DIR=/opt/last30days-skill node scripts/daily-hot-collect.js
const path = require('node:path');
const {
  BOARDS, buildDiscoverArgs, parseDiscoverOutput, runProcess, createCollector,
} = require('../lib/daily-hot-collect');
const { fetchHackerNewsFallback } = require('../lib/daily-hot-hn');
const { createDailyHotStore } = require('../lib/daily-hot-store');

const ROOT = path.join(__dirname, '..');

function resolveOptions(env = process.env) {
  const dataDir = env.INVENTORY_DATA || path.join(ROOT, 'data');
  const skillDir = env.LAST30DAYS_SKILL_DIR || '/opt/last30days-skill';
  const lookbackRaw = Number(env.DAILY_HOT_LOOKBACK_DAYS);
  const lookbackDays = Number.isInteger(lookbackRaw) && lookbackRaw > 0 ? lookbackRaw : 2;
  const timeoutRaw = Number(env.DAILY_HOT_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : 300000;
  const sources = String(env.DAILY_HOT_SOURCES || '').split(',').map(s => s.trim()).filter(Boolean);
  return {
    dataDir,
    python: env.LAST30DAYS_PYTHON || 'python3',
    scriptPath: path.join(skillDir, 'skills', 'last30days', 'scripts', 'last30days.py'),
    aiDomain: String(env.DAILY_HOT_AI_DOMAIN || 'AI').trim() || 'AI',
    lookbackDays,
    timeoutMs,
    sources,
  };
}

function defaultDiscover(opts) {
  return async ({ domain }) => {
    const args = buildDiscoverArgs({
      scriptPath: opts.scriptPath, domain, lookbackDays: opts.lookbackDays, sources: opts.sources,
    });
    const { stdout } = await runProcess({
      command: opts.python, args, timeoutMs: opts.timeoutMs,
      env: { PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    });
    return parseDiscoverOutput(stdout);
  };
}

function defaultFallback(opts) {
  return ({ board, existing, limit }) => fetchHackerNewsFallback({
    board, existing, limit, lookbackDays: opts.lookbackDays,
  });
}

async function run({ env = process.env, discover, log = console.log } = {}) {
  const opts = resolveOptions(env);
  const store = createDailyHotStore(path.join(opts.dataDir, 'daily-hot'));
  const boards = { general: BOARDS.general, ai: { domain: opts.aiDomain } };
  const collector = createCollector({
    store,
    discover: discover || defaultDiscover(opts),
    boards,
    fallback: defaultFallback(opts),
  });
  const results = await collector.collectAll();
  for (const r of results) {
    if (r.ok) {
      const snapshot = store.read(r.board);
      log(`[daily-hot] ${r.board} 成功（${r.status}，${snapshot ? snapshot.items.length : 0} 条）`);
    } else {
      log(`[daily-hot] ${r.board} 失败：${r.error}`);
    }
  }
  return results;
}

if (require.main === module) {
  run().then(results => {
    if (results.some(r => !r.ok)) process.exitCode = 1;
  }).catch(err => {
    console.error(`[daily-hot] 执行失败：${err && err.message ? err.message : err}`);
    process.exitCode = 1;
  });
}

module.exports = { resolveOptions, run };
