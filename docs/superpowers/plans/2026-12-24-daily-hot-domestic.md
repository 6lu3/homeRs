# 每日热点：国内热点榜（60s API）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在现有「每日热点」上增加默认打开的「国内热点」榜，聚合 60s API 的微博、知乎、抖音、今日头条、小红书、百度 6 个平台，支持合并与按平台查看，每 30 分钟自动更新。

**Architecture:** 复用现有快照 + 只读接口 + 前端渲染链路：新增纯逻辑模块解析 60s API 并交错合并快照，新增采集器（Node 原生 `fetch`）和独立 CLI 脚本，新增独立 systemd 服务/定时器每 30 分钟运行；前端新增第三张榜并默认打开，渲染时筛选后最多展示 10 条。

**Tech Stack:** Node.js ≥ 22.13（原生 `fetch`、`node:test`）、原生 JS/CSS 前端、systemd timer、零第三方依赖。

**Spec:** `docs/superpowers/specs/2026-12-24-daily-hot-domestic-design.md`

## Global Constraints

- Node.js ≥ 22.13，零第三方依赖、无构建步骤。
- 不消耗 AI token、不配置任何 API 密钥。
- 60s API Base URL 默认 `https://60s.viki.moe`，业务路径必须带 `/v2/` 前缀。
- 平台顺序固定：`weibo`、`zhihu`、`douyin`、`toutiao`、`rednote`、`baidu`。
- 每平台最多 10 条；快照内条目按平台交错（先各平台第 1 名，再第 2 名……）。
- 标题、热度、来源一律纯文本转义；只接受并渲染 `https:` 链接。
- 更新时间按北京时间显示（现有 `formatBeijing`）。
- 单元测试全部离线：假 `fetch`、临时目录、可控时钟。
- 国内热点每 30 分钟采集；综合热点与 AI 科技保持每天北京时间 08:00。

## Review Focus

- 60s API 返回非 200、非 JSON、`code` 非 200 或缺字段：该平台记为不可用，其他平台照常展示，不写入坏数据。
- 60s API 限流 429 或超时：平台间串行并间隔（默认 5 秒），单请求超时生效；失败平台进入 `unavailableSources`，下一次 30 分钟恢复。
- 某平台返回超过 10 条、条目缺标题或链接不是 `https:`：截断到 10 条、跳过无效条目，交错顺序稳定。
- 国内榜最多 6×10 条：`全部` 只显示交错后的前 10 条；选中平台显示该平台前 10 条且名次从 1 重新编号。
- 标题/热度含 HTML 或脚本、热度字段异常（非数字、0、负数、缺失）：按纯文本转义，热度格式不抛错。

---

### Task 1: 登记 domestic 榜单

**Files:**
- Modify: `lib/daily-hot.js`（`BOARD_IDS`）
- Modify: `test/daily-hot.test.js`
- Modify: `test/smoke.js`

**Interfaces:**
- Produces: `BOARD_IDS = ['domestic', 'general', 'ai']`；`server.js` 与 `createDailyHotStore` 已按 `BOARD_IDS` 工作，自动支持 `domestic`。

- [ ] **Step 1: 更新测试为三张榜**

在 `test/daily-hot.test.js` 把 `BOARD_IDS 为两张榜` 改为：

```js
test('BOARD_IDS 为三张榜', () => {
  assert.deepEqual(BOARD_IDS, ['domestic', 'general', 'ai']);
});
```

在 `test/smoke.js` 登录后的每日热点检查改为：

```js
  r = await call('GET', '/api/daily-hot');
  assert(r.status === 200 && r.body.boards && ['domestic', 'general', 'ai'].every(id => r.body.boards[id] && typeof r.body.boards[id].state === 'string'), '每日热点接口返回三张榜');
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/daily-hot.test.js`
Expected: FAIL，`BOARD_IDS` 实际为 `['general', 'ai']`。

- [ ] **Step 3: 修改 `lib/daily-hot.js`**

```js
const BOARD_IDS = ['domestic', 'general', 'ai'];
```

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test test/daily-hot.test.js test/daily-hot-store.test.js test/daily-hot-collect.test.js test/daily-hot-view.test.js`
Expected: 全部 PASS。

- [ ] **Step 5: 提交**

```bash
git add lib/daily-hot.js test/daily-hot.test.js test/smoke.js
git commit -m "feat(daily-hot): 登记国内热点榜单"
```

---

### Task 2: 国内热点纯逻辑 `lib/daily-hot-domestic.js`

**Files:**
- Create: `lib/daily-hot-domestic.js`
- Create: `test/daily-hot-domestic.test.js`

**Interfaces:**
- Produces（Task 3/4 使用）：
  - `PLATFORMS`：数组，每项 `{ id, label, path, linkField, hotField? }`，顺序固定为 `weibo, zhihu, douyin, toutiao, rednote, baidu`。
    - `weibo` 微博 `/v2/weibo` `link` `hot_value`（数字）
    - `zhihu` 知乎 `/v2/zhihu` `link` `hot_value_desc`
    - `douyin` 抖音 `/v2/douyin` `link` `hot_value`（数字）
    - `toutiao` 今日头条 `/v2/toutiao` `link` `hot_value`（数字）
    - `rednote` 小红书 `/v2/rednote` `link` `score`
    - `baidu` 百度 `/v2/baidu/hot` `url` `score_desc`
  - `parsePlatform(platformId, payload)` → `Array<{ rank, title, why: '', sources: [platformId], url, hot? }>`（最多 10 条；`hot` 仅在非空时出现；`platformId` 未知抛 `RangeError('未知平台')`；`payload.code !== 200` 或 `payload.data` 非数组抛 `Error`）。
  - `toDomesticSnapshot(platformResults, { now } = {})` → 快照；`platformResults[platformId]` 为 `{ ok: true, items }` 或 `{ ok: false }`；6 个平台都在且均为 `ok: false` 时抛 `Error('所有来源均不可用')`。
  - 快照：`{ schemaVersion: 1, board: 'domestic', status: 'ok'|'partial'|'empty', updatedAt, items, sourceStatus, unavailableSources, skippedSources: [], warnings: [], failure: null }`。

热度文案规则：
- 微博/抖音/头条：`hot_value` 有限数字且 > 0 时，≥ 1e8 → `热度 x.x 亿`，≥ 1e4 → `热度 x.x 万`（去掉多余 `.0`），否则 `热度 N`；非法值 → `''`。
- 知乎：`hot_value_desc` 去空白后原样（截断 40 字）。
- 小红书：`score` 非空 → `热度 <score>`。
- 百度：`score_desc` 非空 → `热度 <score_desc>`。

- [ ] **Step 1: 写失败测试 `test/daily-hot-domestic.test.js`**

```js
'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { PLATFORMS, parsePlatform, toDomesticSnapshot } = require('../lib/daily-hot-domestic');

const now = new Date('2026-12-24T02:00:00.000Z');

test('PLATFORMS 顺序、路径和标签', () => {
  assert.deepEqual(PLATFORMS.map(p => p.id), ['weibo', 'zhihu', 'douyin', 'toutiao', 'rednote', 'baidu']);
  assert.deepEqual(PLATFORMS.map(p => p.label), ['微博', '知乎', '抖音', '今日头条', '小红书', '百度']);
  assert.deepEqual(PLATFORMS.map(p => p.path), ['/v2/weibo', '/v2/zhihu', '/v2/douyin', '/v2/toutiao', '/v2/rednote', '/v2/baidu/hot']);
});

test('parsePlatform 映射字段、热度文案并过滤无效条目', () => {
  const page = n => ({ code: 200, data: Array.from({ length: n }, (_, i) => ({
    title: '微博' + (i + 1), hot_value: i === 0 ? 1128895 : 9500, link: 'https://s.weibo.com/weibo?q=' + i,
  })) });
  page().data.push({ title: '', link: 'https://example.com/x' }, { title: '无链接' }, { title: 'http', link: 'http://example.com/a' }, { title: 'js', link: 'javascript:alert(1)' });
  const items = parsePlatform('weibo', { code: 200, data: [...page().data, { title: '坏链接后', link: 'https://example.com/ok' }] });
  assert.equal(items.length, 11 > 10 ? 10 : 10);
  assert.deepEqual(items[0], { rank: 1, title: '微博1', why: '', sources: ['weibo'], url: 'https://s.weibo.com/weibo?q=0', hot: '热度 112.9 万' });
  assert.equal(items[1].hot, '热度 9500');
  assert.equal(items[9].title, '微博10');
  assert.equal(items.some(i => i.title === '无链接' || i.title === 'http' || i.title === 'js'), false);

  const zhihu = parsePlatform('zhihu', { code: 200, data: [{ title: '知乎题', detail: '摘要', hot_value_desc: '1882 万热度', link: 'https://www.zhihu.com/question/1' }] });
  assert.equal(zhihu[0].hot, '1882 万热度');
  assert.equal(zhihu[0].sources[0], 'zhihu');

  const rednote = parsePlatform('rednote', { code: 200, data: [{ title: '小红书题', score: '947.5w', link: 'https://www.xiaohongshu.com/search_result?keyword=x' }] });
  assert.equal(rednote[0].hot, '热度 947.5w');

  const baidu = parsePlatform('baidu', { code: 200, data: [{ title: '百度题', score_desc: '780.85w', url: 'https://www.baidu.com/s?wd=x' }] });
  assert.equal(baidu[0].hot, '热度 780.85w');
  assert.equal(baidu[0].url, 'https://www.baidu.com/s?wd=x');

  const weird = parsePlatform('douyin', { code: 200, data: [
    { title: '零', hot_value: 0, link: 'https://www.douyin.com/search/1' },
    { title: '负', hot_value: -3, link: 'https://www.douyin.com/search/2' },
    { title: '亿', hot_value: 123456789, link: 'https://www.douyin.com/search/3' },
  ] });
  assert.equal(weird[0].hot, undefined);
  assert.equal(weird[1].hot, undefined);
  assert.equal(weird[2].hot, '热度 1.2 亿');
});

test('parsePlatform 校验接口响应和平台名', () => {
  assert.throws(() => parsePlatform('unknown', { code: 200, data: [] }), /未知平台/);
  assert.throws(() => parsePlatform('weibo', { code: 500, data: [] }), /返回异常/);
  assert.throws(() => parsePlatform('weibo', { code: 200, data: null }), /返回异常/);
  assert.throws(() => parsePlatform('weibo', null), /返回异常/);
});

test('toDomesticSnapshot 交错合并并计算状态', () => {
  const mk = (p, n) => Array.from({ length: n }, (_, i) => ({ rank: i + 1, title: p + (i + 1), why: '', sources: [p], url: `https://example.com/${p}/${i + 1}` }));
  const results = {
    weibo: { ok: true, items: mk('weibo', 2) },
    zhihu: { ok: true, items: mk('zhihu', 2) },
    douyin: { ok: true, items: mk('douyin', 1) },
    toutiao: { ok: true, items: mk('toutiao', 1) },
    rednote: { ok: true, items: [] },
    baidu: { ok: true, items: [] },
  };
  const snap = toDomesticSnapshot(results, { now });
  assert.equal(snap.schemaVersion, 1);
  assert.equal(snap.board, 'domestic');
  assert.equal(snap.status, 'ok');
  assert.deepEqual(snap.items.map(i => i.title), ['weibo1', 'zhihu1', 'douyin1', 'toutiao1', 'weibo2', 'zhihu2']);
  assert.deepEqual(snap.items.map(i => i.rank), [1, 1, 1, 1, 2, 2]);
  assert.deepEqual(snap.unavailableSources, []);
  assert.deepEqual(snap.sourceStatus, { weibo: 'ok', zhihu: 'ok', douyin: 'ok', toutiao: 'ok', rednote: 'ok', baidu: 'ok' });
  assert.deepEqual(snap.skippedSources, []);
  assert.deepEqual(snap.warnings, []);
  assert.equal(snap.failure, null);
  assert.equal(snap.updatedAt, now.toISOString());

  const partial = toDomesticSnapshot({ ...results, baidu: { ok: false }, rednote: { ok: false } }, { now });
  assert.equal(partial.status, 'partial');
  assert.deepEqual(partial.unavailableSources, ['rednote', 'baidu']);
  assert.equal(partial.sourceStatus.baidu, 'error');

  const empty = toDomesticSnapshot({
    weibo: { ok: true, items: [] }, zhihu: { ok: true, items: [] }, douyin: { ok: true, items: [] },
    toutiao: { ok: true, items: [] }, rednote: { ok: true, items: [] }, baidu: { ok: false },
  }, { now });
  assert.equal(empty.status, 'empty');
  assert.deepEqual(empty.unavailableSources, ['baidu']);

  const healthyEmpty = toDomesticSnapshot({
    weibo: { ok: true, items: [] }, zhihu: { ok: true, items: [] }, douyin: { ok: true, items: [] },
    toutiao: { ok: true, items: [] }, rednote: { ok: true, items: [] }, baidu: { ok: true, items: [] },
  }, { now });
  assert.equal(healthyEmpty.status, 'empty');
});

test('toDomesticSnapshot 全部来源失败时抛错', () => {
  const all = Object.fromEntries(PLATFORMS.map(p => [p.id, { ok: false }]));
  assert.throws(() => toDomesticSnapshot(all, { now }), /所有来源均不可用/);
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/daily-hot-domestic.test.js`
Expected: FAIL，`Cannot find module '../lib/daily-hot-domestic'`。

- [ ] **Step 3: 实现 `lib/daily-hot-domestic.js`**

- `parsePlatform`：校验 `payload && payload.code === 200 && Array.isArray(payload.data)`，否则 `throw new Error(label + ' 接口返回异常')`；遍历 `data`，标题 `trim()` 非空、链接字段通过 `new URL` 校验 `protocol === 'https:'`、长度 ≤ 2048，保留前 10 条；标题截断 200 字。
- `formatHot`：按上文规则，返回字符串（空串表示不显示）；所有输出截断 40 字。
- `toDomesticSnapshot`：按 `PLATFORMS` 顺序收集 `{ ok, items }`；`ok: true` 记 `sourceStatus[id] = 'ok'`，否则 `'error'` 并加入 `unavailableSources`；所有 6 个平台都 `ok: false` 时抛 `Error('所有来源均不可用')`；交错：`for (let i = 0; i < 10; i++) for (const p of PLATFORMS) { const it = byPlatform[p.id][i]; if (it) items.push(it); }`；状态：`items.length === 0 ? 'empty' : unavailableSources.length ? 'partial' : 'ok'`；`now` 非法时取 `new Date()`。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test test/daily-hot-domestic.test.js`
Expected: 5 项全部 PASS。

- [ ] **Step 5: 提交**

```bash
git add lib/daily-hot-domestic.js test/daily-hot-domestic.test.js
git commit -m "feat(daily-hot): 添加国内热点解析与交错快照"
```

---

### Task 3: 国内热点采集器与脚本

**Files:**
- Create: `lib/daily-hot-domestic-collect.js`
- Create: `scripts/daily-hot-domestic-collect.js`
- Create: `test/daily-hot-domestic-collect.test.js`

**Interfaces:**
- Consumes: `PLATFORMS`、`parsePlatform`、`toDomesticSnapshot`（Task 2）；`failedSnapshot`（`lib/daily-hot`）；`createDailyHotStore`。
- Produces：
  - `createDomesticCollector({ store, fetchImpl, baseUrl, timeoutMs, delayMs, sleep, now, platforms } = {})` → `{ collect }`；`collect()` 返回 `{ board: 'domestic', ok: true, status, count }` 或 `{ board: 'domestic', ok: false, error }`。
  - `scripts/daily-hot-domestic-collect.js` 导出 `{ resolveOptions, run }`；`run({ env, fetchImpl, sleep, log } = {})` 返回 `collect()` 的结果并打印 `[daily-hot] domestic 成功（<status>，N 条）` 或 `[daily-hot] domestic 失败：<err>`；直接运行时失败退出码 1。

- [ ] **Step 1: 写失败测试 `test/daily-hot-domestic-collect.test.js`**

```js
'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDailyHotStore } = require('../lib/daily-hot-store');
const { createDomesticCollector } = require('../lib/daily-hot-domestic-collect');
const { PLATFORMS } = require('../lib/daily-hot-domestic');
const script = require('../scripts/daily-hot-domestic-collect');

const now = () => new Date('2026-12-24T02:00:00.000Z');
const payloadFor = url => {
  if (url.endsWith('/v2/weibo')) return { code: 200, data: [{ title: '微博1', hot_value: 10000, link: 'https://s.weibo.com/1' }] };
  if (url.endsWith('/v2/zhihu')) return { code: 200, data: [{ title: '知乎1', hot_value_desc: '10 万热度', link: 'https://www.zhihu.com/1' }] };
  if (url.endsWith('/v2/douyin')) return { code: 200, data: [{ title: '抖音1', hot_value: 20000, link: 'https://www.douyin.com/1' }] };
  if (url.endsWith('/v2/toutiao')) return { code: 200, data: [{ title: '头条1', hot_value: 30000, link: 'https://www.toutiao.com/1' }] };
  if (url.endsWith('/v2/rednote')) return { code: 200, data: [{ title: '小红书1', score: '1w', link: 'https://www.xiaohongshu.com/1' }] };
  if (url.endsWith('/v2/baidu/hot')) return { code: 200, data: [{ title: '百度1', score_desc: '2w', url: 'https://www.baidu.com/1' }] };
  return { code: 404, data: [] };
};
const jsonRes = body => ({ ok: true, status: 200, json: async () => body });
function tmpStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'home-dh-dom-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return createDailyHotStore(dir);
}

test('collect 串行请求六个平台并写入快照', async t => {
  const store = tmpStore(t);
  const calls = [], sleeps = [];
  const fetchImpl = async url => { calls.push(url); return jsonRes(payloadFor(url)); };
  const collector = createDomesticCollector({
    store, fetchImpl, baseUrl: 'https://60s.viki.moe/', timeoutMs: 15000, delayMs: 5000,
    sleep: async ms => { sleeps.push(ms); }, now,
  });
  const r = await collector.collect();
  assert.deepEqual(r, { board: 'domestic', ok: true, status: 'ok', count: 6 });
  assert.deepEqual(calls, PLATFORMS.map(p => 'https://60s.viki.moe' + p.path));
  assert.deepEqual(sleeps, [5000, 5000, 5000, 5000, 5000]);
  const snap = store.read('domestic');
  assert.equal(snap.status, 'ok');
  assert.deepEqual(snap.items.map(i => i.title), ['微博1', '知乎1', '抖音1', '头条1', '小红书1', '百度1']);
  assert.equal(snap.updatedAt, now().toISOString());
});

test('单个平台失败不影响其他平台', async t => {
  const store = tmpStore(t);
  const fetchImpl = async url => {
    if (url.endsWith('/v2/zhihu')) throw new Error('网络错误');
    return jsonRes(payloadFor(url));
  };
  const collector = createDomesticCollector({ store, fetchImpl, sleep: async () => {}, now });
  const r = await collector.collect();
  assert.equal(r.ok, true);
  assert.equal(r.status, 'partial');
  const snap = store.read('domestic');
  assert.deepEqual(snap.unavailableSources, ['zhihu']);
  assert.equal(snap.items.length, 5);
});

test('全部平台失败保留上一期', async t => {
  const store = tmpStore(t);
  const good = createDomesticCollector({
    store, fetchImpl: async url => jsonRes(payloadFor(url)), sleep: async () => {}, now,
  });
  assert.equal((await good.collect()).ok, true);
  const before = store.read('domestic');
  const later = () => new Date('2026-12-24T03:00:00.000Z');
  const bad = createDomesticCollector({ store, fetchImpl: async () => { throw new Error('超时'); }, sleep: async () => {}, now: later });
  const r = await bad.collect();
  assert.equal(r.ok, false);
  assert.match(r.error, /所有来源均不可用/);
  const snap = store.read('domestic');
  assert.deepEqual(snap.items, before.items);
  assert.equal(snap.updatedAt, before.updatedAt);
  assert.deepEqual(snap.failure, { at: later().toISOString() });
});

test('首次全部失败写入失败快照', async t => {
  const store = tmpStore(t);
  const collector = createDomesticCollector({ store, fetchImpl: async () => { throw new Error('超时'); }, sleep: async () => {}, now });
  const r = await collector.collect();
  assert.equal(r.ok, false);
  const snap = store.read('domestic');
  assert.equal(snap.status, 'failed');
  assert.deepEqual(snap.items, []);
  assert.deepEqual(snap.failure, { at: now().toISOString() });
});

test('非 2xx、非 JSON 和 code 非 200 记为平台失败', async t => {
  const store = tmpStore(t);
  const fetchImpl = async url => {
    if (url.endsWith('/v2/weibo')) return { ok: false, status: 429, json: async () => ({}) };
    if (url.endsWith('/v2/zhihu')) return { ok: true, status: 200, json: async () => { throw new SyntaxError('bad json'); } };
    if (url.endsWith('/v2/douyin')) return jsonRes({ code: 500, data: [] });
    return jsonRes(payloadFor(url));
  };
  const collector = createDomesticCollector({ store, fetchImpl, sleep: async () => {}, now });
  const r = await collector.collect();
  assert.equal(r.ok, true);
  assert.equal(r.status, 'partial');
  const snap = store.read('domestic');
  assert.deepEqual(snap.unavailableSources, ['weibo', 'zhihu', 'douyin']);
  assert.equal(snap.items.length, 3);
});

test('resolveOptions 解析环境变量并回退默认值', () => {
  const def = script.resolveOptions({});
  assert.equal(def.baseUrl, 'https://60s.viki.moe');
  assert.equal(def.timeoutMs, 15000);
  assert.equal(def.delayMs, 5000);
  const custom = script.resolveOptions({
    INVENTORY_DATA: '/x/data', DAILY_HOT_60S_BASE: 'https://example.com', DAILY_HOT_60S_TIMEOUT_MS: '2000', DAILY_HOT_60S_DELAY_MS: '0',
  });
  assert.equal(custom.dataDir, '/x/data');
  assert.equal(custom.baseUrl, 'https://example.com');
  assert.equal(custom.timeoutMs, 2000);
  assert.equal(custom.delayMs, 0);
  const bad = script.resolveOptions({ DAILY_HOT_60S_TIMEOUT_MS: 'abc', DAILY_HOT_60S_DELAY_MS: '-1' });
  assert.equal(bad.timeoutMs, 15000);
  assert.equal(bad.delayMs, 5000);
});

test('run 写入快照并打印成功/失败日志', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'home-dh-dom-run-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const logs = [];
  const ok = await script.run({
    env: { INVENTORY_DATA: dataDir, DAILY_HOT_60S_DELAY_MS: '0' },
    fetchImpl: async url => jsonRes(payloadFor(url)), sleep: async () => {}, log: s => logs.push(s), now,
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(logs, ['[daily-hot] domestic 成功（ok，6 条）']);
  const failLogs = [];
  const fail = await script.run({
    env: { INVENTORY_DATA: dataDir, DAILY_HOT_60S_DELAY_MS: '0' },
    fetchImpl: async () => { throw new Error('超时'); }, sleep: async () => {}, log: s => failLogs.push(s), now,
  });
  assert.equal(fail.ok, false);
  assert.match(failLogs[0], /^\[daily-hot\] domestic 失败：/);
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/daily-hot-domestic-collect.test.js`
Expected: FAIL，找不到 `../lib/daily-hot-domestic-collect`。

- [ ] **Step 3: 实现采集器与脚本**

`lib/daily-hot-domestic-collect.js`：
- `createDomesticCollector` 默认 `fetchImpl = globalThis.fetch`、`baseUrl = 'https://60s.viki.moe'`、`timeoutMs = 15000`、`delayMs = 5000`、`sleep = ms => new Promise(r => setTimeout(r, ms))`、`now = () => new Date()`；`baseUrl` 去掉末尾 `/`。
- 遍历平台：每个请求用 `AbortSignal.timeout(timeoutMs)`（存在时）作为 `signal`，请求头带 `Accept: application/json` 和普通 `User-Agent`；`!res.ok` 抛 `HTTP <status>`；`res.json()` 失败抛 `返回不是有效的 JSON`；`parsePlatform` 结果存 `results[id] = { ok: true, items }`；任何异常存 `{ ok: false }`。第 2 个平台开始，若 `delayMs > 0` 先 `await sleep(delayMs)`。
- 循环结束后：`try { snapshot = toDomesticSnapshot(results, { now: now() }); store.write('domestic', snapshot); return { board:'domestic', ok:true, status: snapshot.status, count: snapshot.items.length }; } catch (e) { ... }`；catch 中读取上一期、写 `failedSnapshot(previous, { board: 'domestic', now: now() })`，返回 `{ board:'domestic', ok:false, error: message }`；写失败快照也失败时 error 追加 `（写入失败快照失败：…）`。

`scripts/daily-hot-domestic-collect.js`：
- `resolveOptions(env = process.env)`：`dataDir = env.INVENTORY_DATA || path.join(ROOT, 'data')`；`baseUrl = String(env.DAILY_HOT_60S_BASE || 'https://60s.viki.moe').trim() || 'https://60s.viki.moe'`；`timeoutMs` 为有限正数否则 15000；`delayMs` 为有限非负数否则 5000（`'0'` 合法）。
- `run({ env = process.env, fetchImpl, sleep, log = console.log, now } = {})`：建 store 在 `path.join(opts.dataDir, 'daily-hot')`，调 `createDomesticCollector` 并 `collect()`；成功打印 `[daily-hot] domestic 成功（${r.status}，${r.count} 条）`，失败打印 `[daily-hot] domestic 失败：${r.error}`；返回 `r`。
- `require.main === module`：`run().then(r => { if (!r.ok) process.exitCode = 1; }).catch(...)`。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test test/daily-hot-domestic-collect.test.js test/daily-hot-domestic.test.js`
Expected: 全部 PASS。

- [ ] **Step 5: 提交**

```bash
git add lib/daily-hot-domestic-collect.js scripts/daily-hot-domestic-collect.js test/daily-hot-domestic-collect.test.js
git commit -m "feat(daily-hot): 添加国内热点采集器与定时脚本"
```

---

### Task 4: 前端三张榜与国内榜展示

**Files:**
- Modify: `public/index.html`
- Modify: `public/app.js`
- Modify: `public/daily-hot-view.js`
- Modify: `public/daily-hot.css`
- Modify: `test/daily-hot-view.test.js`

**Interfaces:**
- Consumes: `GET /api/daily-hot` 的 `boards.domestic/general/ai`（Task 1）；快照条目的可选 `hot` 字段（Task 2）。
- Produces: 默认榜单 `domestic`；渲染筛选后最多 10 条；平台标签中文名；热度标签。

- [ ] **Step 1: 写失败测试（追加到 `test/daily-hot-view.test.js`）**

```js
test('SOURCE_LABELS 包含国内平台中文名', () => {
  assert.equal(labelFor('weibo'), '微博');
  assert.equal(labelFor('zhihu'), '知乎');
  assert.equal(labelFor('douyin'), '抖音');
  assert.equal(labelFor('toutiao'), '今日头条');
  assert.equal(labelFor('rednote'), '小红书');
  assert.equal(labelFor('baidu'), '百度');
});

test('render 筛选后最多展示 10 条、按平台展示前 10 条并显示热度', () => {
  const merged = [];
  for (let i = 1; i <= 12; i++) {
    for (const p of ['weibo', 'zhihu']) merged.push({ rank: i, title: `${p}${i}`, why: '', sources: [p], url: `https://example.com/${p}/${i}`, hot: `热度 ${i} 万` });
  }
  const html = render({ view: okView({ items: merged }), selectedSource: '' });
  assert.equal(html.includes('weibo10'), false); // 平台内第 10 条之后不出现，且合并取前 10 条
  assert.equal(html.includes('weibo1'), true);
  assert.equal(html.includes('热度 <b>x</b>'), false);

  const weiboOnly = render({ view: okView({ items: merged }), selectedSource: 'weibo' });
  assert.equal(weiboOnly.includes('weibo10'), true);
  assert.equal(weiboOnly.includes('weibo11'), false);
  assert.equal(weiboOnly.includes('zhihu1'), false);
  assert.equal((weiboOnly.match(/class="dh-rank"/g) || []).length, 10);
  assert.match(weiboOnly, /<span class="dh-hot">热度 1 万<\/span>/);
  assert.match(weiboOnly, /data-source="weibo" aria-pressed="true"/);

  const evil = render({ view: okView({ items: [{ rank: 1, title: '题', why: '', sources: ['weibo'], url: 'https://example.com/a', hot: '<img src=x onerror=1>' }] }), selectedSource: '' });
  assert.equal(evil.includes('<img'), false);
  assert.equal(evil.includes('&lt;img src=x onerror=1&gt;'), true);
});
```

（注：上面第一段 `assert.equal(html.includes('weibo10'), false)` 的合并前 10 条为 weibo1、zhihu1、weibo2、zhihu2……weibo5、zhihu5，所以 `weibo10` 不出现；`weibo1` 会出现——为精确断言，可改为断言 `html.includes('zhihu5') === true` 且 `html.includes('weibo6') === false`。执行时按这个更精确的断言写。）

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/daily-hot-view.test.js`
Expected: 新测试 FAIL（标签仍是 `weibo`，无 `.dh-hot`，未截断 10 条）。

- [ ] **Step 3: 修改前端**

- `public/index.html`：选项卡改为三张，`domestic` 默认 `aria-selected="true"`，`general` 与 `ai` 为 `false`；`#daily-hot-board` 的 `aria-labelledby="dh-tab-domestic"`。
- `public/app.js`：`dailyHotState` 初始 `board: 'domestic'`，`sources: { domestic: '', general: '', ai: '' }`；首页入口副标题改为「国内热点、综合热点与 AI 科技榜」。
- `public/daily-hot-view.js`：`SOURCE_LABELS` 增加 6 个国内平台；`render` 中 `const shown = filterItems(items, active).slice(0, 10);`；`meta` 中在 `src` 之后插入可选热度 `<span class="dh-hot">…</span>`（`it.hot` 为去空白非空字符串时，经 `esc`）。
- `public/daily-hot.css`：为 `.dh-hot` 添加与 `.dh-src` 协调的小标签样式（如主色浅底）。

- [ ] **Step 4: 运行测试与语法检查**

Run: `node --check public/app.js && node --check public/daily-hot-view.js && node --test test/daily-hot-view.test.js`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add public/index.html public/app.js public/daily-hot-view.js public/daily-hot.css test/daily-hot-view.test.js
git commit -m "feat(daily-hot): 添加国内热点默认榜与平台切换"
```

---

### Task 5: 部署单元、安装脚本、文档与测试清单

**Files:**
- Create: `deploy/home-daily-hot-domestic.service`
- Create: `deploy/home-daily-hot-domestic.timer`
- Modify: `deploy/daily-hot-install.sh`
- Modify: `package.json`
- Modify: `README.md`
- Modify: `docs/结构框架.md`
- Modify: `docs/配置步骤.md`

**Interfaces:**
- Produces：systemd 定时器 `home-daily-hot-domestic.timer`（每 30 分钟）；安装脚本安装两套服务；`npm test` 包含两个新测试文件。

- [ ] **Step 1: 创建 systemd 单元**

`deploy/home-daily-hot-domestic.service`：

```ini
[Unit]
Description=家庭物资清点表 国内热点采集
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
User=root
WorkingDirectory=/opt/home-inventory
Environment="INVENTORY_DATA=/opt/home-inventory/data"
Environment="DAILY_HOT_60S_BASE=https://60s.viki.moe"
Environment="DAILY_HOT_60S_TIMEOUT_MS=15000"
Environment="DAILY_HOT_60S_DELAY_MS=5000"
ExecStart=/usr/local/bin/node --no-warnings scripts/daily-hot-domestic-collect.js
TimeoutStartSec=180s
StandardOutput=journal
StandardError=journal
SyslogIdentifier=home-daily-hot-domestic

[Install]
WantedBy=multi-user.target
```

`deploy/home-daily-hot-domestic.timer`：

```ini
[Unit]
Description=家庭物资清点表 国内热点每 30 分钟采集

[Timer]
OnCalendar=*-*-* *:00,30:00
Persistent=true
Unit=home-daily-hot-domestic.service

[Install]
WantedBy=timers.target
```

- [ ] **Step 2: 更新 `deploy/daily-hot-install.sh`**

- 安装并启用两个定时器：`home-daily-hot.timer` 与 `home-daily-hot-domestic.timer`（复制对应 service/timer 到 `/etc/systemd/system/`）。
- 先手动运行 `home-daily-hot-domestic.service`（约半分钟），打印其状态和最近日志；再手动运行现有的 `home-daily-hot.service`（可能需要几分钟），保留原有输出。
- `systemctl list-timers` 同时列出两个定时器。
- 可选环境变量提示中补充：`DAILY_HOT_60S_BASE`、`DAILY_HOT_60S_TIMEOUT_MS`、`DAILY_HOT_60S_DELAY_MS`。
- 查看结果提示改为 `general.json`、`ai.json` 与 `domestic.json`。

- [ ] **Step 3: 更新 `package.json`**

现有 `node --test` 列表追加 `test/daily-hot-domestic.test.js test/daily-hot-domestic-collect.test.js`。

- [ ] **Step 4: 更新文档**

- `README.md`「每日热点」：三张榜（国内热点默认，含 6 个平台，可合并或按平台看；综合热点；AI 科技）；国内热点每 30 分钟更新；数据文件 `domestic.json`；60s API 说明；`DAILY_HOT_60S_*` 环境变量。
- `docs/结构框架.md`：目录加 `scripts/daily-hot-domestic-collect.js`、`lib/daily-hot-domestic.js`、`lib/daily-hot-domestic-collect.js`、`deploy/home-daily-hot-domestic.service/.timer`；数据目录加 `domestic.json`；7.13 接口说明 `boards: {domestic, general, ai}` 与可选 `hot` 字段；8.1/8.2 模块说明；9.8 数据流补充国内榜 60s API；10.1 子视图不变但榜单说明可补；12 测试表加两个新测试文件；`smoke.js` 说明改三张榜。
- `docs/配置步骤.md` 8.7：说明国内热点来自 60s API、不需要 Python 与密钥、每 30 分钟采集；安装脚本同时安装两套定时器；日志查看 `home-daily-hot-domestic`；环境变量表补充 `DAILY_HOT_60S_BASE` / `DAILY_HOT_60S_TIMEOUT_MS` / `DAILY_HOT_60S_DELAY_MS`；失败保留上一期、首次失败显示暂时无法获取。

- [ ] **Step 5: 验证并提交**

Run: `bash -n deploy/daily-hot-install.sh && node -e "JSON.parse(require('fs').readFileSync('package.json','utf8').replace(/^\uFEFF/,''))"`
Expected: 退出码 0。

```bash
git add deploy/home-daily-hot-domestic.service deploy/home-daily-hot-domestic.timer deploy/daily-hot-install.sh package.json README.md docs/结构框架.md docs/配置步骤.md
git commit -m "docs(daily-hot): 添加国内热点定时采集部署与说明"
```

---

### Task 6: 整体验证与提交设计/计划文档

- [ ] **Step 1: 运行全部新增测试**

Run: `node --test test/daily-hot.test.js test/daily-hot-store.test.js test/daily-hot-view.test.js test/daily-hot-collect.test.js test/daily-hot-domestic.test.js test/daily-hot-domestic-collect.test.js`
Expected: 全部 PASS。

- [ ] **Step 2: 冒烟测试（临时数据目录启动服务）**

Run: `bash -c 'TMP=$(mktemp -d); PORT=3111 INVENTORY_DATA="$TMP" INVENTORY_PASSWORD=home1234 node server.js > "$TMP/server.log" 2>&1 & PID=$!; sleep 1.5; BASE=http://localhost:3111 node test/smoke.js; RC=$?; kill $PID 2>/dev/null; sleep 0.3; rm -rf "$TMP" 2>/dev/null; exit $RC'`
Expected: 全部通过（含每日热点接口返回三张榜）。

- [ ] **Step 3: 语法检查**

Run: `node --check server.js && node --check public/app.js && node --check public/daily-hot-view.js && node --check scripts/daily-hot-collect.js && node --check scripts/daily-hot-domestic-collect.js && node --check lib/daily-hot.js && node --check lib/daily-hot-domestic.js && node --check lib/daily-hot-domestic-collect.js && bash -n deploy/daily-hot-install.sh`
Expected: 退出码 0。

- [ ] **Step 4: 运行项目完整测试**

Run: `npm test`（配合临时服务与 `BASE=`；已知上游 `test/chat.test.js:471` 在 Windows 上因文件权限位失败，Linux 应为全绿，其余应通过）。
Expected: 除该既有 Windows 项外全部通过；如出现新失败，停下来修复。

- [ ] **Step 5: 提交设计文档与计划**

```bash
git add docs/superpowers/specs/2026-12-24-daily-hot-domestic-design.md docs/superpowers/plans/2026-12-24-daily-hot-domestic.md
git commit -m "docs(daily-hot): 补充国内热点设计与实施计划"
```
