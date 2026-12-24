'use strict';
// 国内热点采集脚本：请求 60s API 的六个平台，写入 data/daily-hot/domestic.json。
// 用法：INVENTORY_DATA=... node scripts/daily-hot-domestic-collect.js
const path = require('node:path');
const { DEFAULT_BASE, createDomesticCollector } = require('../lib/daily-hot-domestic-collect');
const { createDailyHotStore } = require('../lib/daily-hot-store');

const ROOT = path.join(__dirname, '..');

function resolveOptions(env = process.env) {
  const dataDir = env.INVENTORY_DATA || path.join(ROOT, 'data');
  const baseUrl = String(env.DAILY_HOT_60S_BASE || DEFAULT_BASE).trim() || DEFAULT_BASE;
  const timeoutRaw = Number(env.DAILY_HOT_60S_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : 15000;
  const delayRaw = env.DAILY_HOT_60S_DELAY_MS === undefined || env.DAILY_HOT_60S_DELAY_MS === ''
    ? NaN : Number(env.DAILY_HOT_60S_DELAY_MS);
  const delayMs = Number.isFinite(delayRaw) && delayRaw >= 0 ? delayRaw : 5000;
  return { dataDir, baseUrl, timeoutMs, delayMs };
}

async function run({ env = process.env, fetchImpl, sleep, log = console.log, now } = {}) {
  const opts = resolveOptions(env);
  const store = createDailyHotStore(path.join(opts.dataDir, 'daily-hot'));
  const collector = createDomesticCollector({
    store,
    fetchImpl: fetchImpl || globalThis.fetch,
    baseUrl: opts.baseUrl,
    timeoutMs: opts.timeoutMs,
    delayMs: opts.delayMs,
    sleep,
    now,
  });
  const r = await collector.collect();
  for (const f of r.failures || []) log(`[daily-hot] domestic ${f.id} 不可用：${f.error}`);
  if (r.ok) log(`[daily-hot] domestic 成功（${r.status}，${r.count} 条）`);
  else log(`[daily-hot] domestic 失败：${r.error}`);
  return r;
}

if (require.main === module) {
  run().then(r => {
    if (!r.ok) process.exitCode = 1;
  }).catch(err => {
    console.error(`[daily-hot] 执行失败：${err && err.message ? err.message : err}`);
    process.exitCode = 1;
  });
}

module.exports = { resolveOptions, run };
