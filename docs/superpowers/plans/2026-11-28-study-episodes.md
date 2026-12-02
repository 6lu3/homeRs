# 学习项的集数进度（可选）与进度条 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 学习项可以选填总集数；启用后每天记录「学到第几集」，今天页有步进器，学习项上有深色发光的进度条（含「按计划该到哪」的标记）；不填总集数时一切照旧。

**Architecture:** 纯逻辑放 `lib/study.js`（`episodeAsOf` / `episodeInfo` / `maxEpisode` / `monthGain`）和浏览器端 UMD 小模块 `public/study-bar.js`（进度条 HTML），都带离线测试；`server.js` 加一列、一张表和 `PUT /api/study/progress`，并给 `day` / `items` / `month` 的返回值加字段；前端先做静态展示（编辑、大计划列表、按月看、样式），再做今天页的步进器。

**Tech Stack:** Node ≥ 22 + `node:sqlite`，原生 JS，零第三方依赖。

**Spec:** `docs/superpowers/specs/2026-11-28-study-episodes-design.md`（规则、字段、文案以它为准）

## 实施状态（2026-12-02）

六项功能均已实现：沿用已完成的纯逻辑、进度条和接口，补齐编辑界面、月视图、今天页步进器与文档。今天页按学习项和日期串行保存，带 500 ms 防抖、旧响应保护、失效数字输入保护、原地更新和切换前保存；加载新日期时暂时禁用旧列表。

独立审查发现并修复：只延长结束日期且不传总集数时绕过下限校验；未完成数字误当清空删除；取消输入后丢失最后确认的服务端状态；打勾成功但刷新失败时界面未同步。

验证：21 组离线测试全部通过；内存 SQLite 直接调用真实路由的 52 条断言及级联删除通过；今天页保存流程的离线行为验证和审查回归通过；所有修改的 JavaScript 语法及差异检查通过。未启动测试服务或浏览器，未运行完整 `smoke.js`；手机布局、读屏和减少动效保留在验收清单中待人工确认。

独立复审补充（2026-12-02）：修复进度条没有无障碍名称的问题，今天页和月视图用 `labelledBy` 关联各自学习项标题；组件缺省提供固定名称，关联 ID 仅允许字母、数字、下划线与连字符且必须以字母开头。新增两组组件回归先失败后通过。复审确认应用内切换可等待串行保存；直接关闭或刷新浏览器时，尚未发出的排队修改仍可能丢失，不承诺离线持久化。

## Global Constraints

- 零第三方依赖；错误统一 `{error: "中文提示"}` + `HttpError`；日期一律 `YYYY-MM-DD`。
- 固定文案：「总集数应为 0 到 9999 的整数」「总集数不能小于已经学到的第 M 集」「这个学习项没有设置总集数」「集数应为 0 到 N 的整数」「这一天不在该学习项的日期范围内」「学习项不存在」「总集数无效」（纯逻辑里）。
- **计数规则（全局唯一，所有地方都要一致）**：一条进度记录只有在日期**不晚于该学习项的结束日期**时才被计入；早于开始日期的记录照常计入；「到某天为止学到第几集」= 计入的记录里日期不晚于该天的最后一条的 `episode`，没有为 0。
- 旧库升级靠 `PRAGMA table_info` + `ALTER TABLE ADD COLUMN`，新表用 `CREATE TABLE IF NOT EXISTS`（与 `study_plans.member_id` 的写法一致）；已有学习项的行为不变。
- 不启动测试服务器或浏览器；冒烟测试只写不跑；前端只做 `node --check`；每个任务结束前对改动过的 JS 文件跑 `node --check`。视觉效果由用户在手机上确认。
- 浏览器端纯函数放 UMD 模块（沿用 `public/menu-cal.js` 的写法：`(function (root) {...})(typeof window !== 'undefined' ? window : globalThis)`，`module.exports` / `root.X` 二选一）。
- 来自用户的文字（名称、备注）进 `innerHTML` 前必须 `esc()`；进度数值只输出数字，进度条可选的标题关联 ID 必须通过安全字符检查。
- 新增 CSS 类名用 `sbar-` / `sd-ep-` 前缀，不要和现有的 `study-tab`、`wk-*` 等重名。

## Review Focus

- **计数规则一致**：晚于结束日期的记录，在 `day` / `items` / `month` / 总集数下限检查四处都不被计入；把结束日期改回去后它们又出现；早于开始日期的记录一直计入。
- **自动打勾语义**：记录的集数比「该天之前的最后一条记录」多 ⇒ 打勾；不多（相等、改小）⇒ 不动打勾；删除记录（`episode: null`）⇒ 不动打勾；取消打勾 ⇒ 不删集数。
- **总集数校验**：`PUT` 学习项不传 `total_episodes` 表示不改；字符串 / 小数 / 负数 / 10000 都是 400；改成 N 小于已学到的最大集数是 400 且带数字；改成 0 允许；同一个 `PUT` 里同时改结束日期时，下限检查用**新的**结束日期。
- **步进器的并发**：快速连点只发最后一次；较早的保存的响应不能覆盖用户之后又改的值；保存期间不能替换步进器所在的元素（会丢焦点和输入）；保存失败要恢复为服务端的值；离开这一天（翻页 / 重新加载）时，等待中的保存要立刻发出而不是丢掉；晚于浏览器今天的日子不出现步进器。
- **进度条**：宽度和标记位置夹在 0–100%；`aria` 属性齐全；`prefers-reduced-motion` 下没有动画；窄屏不横向溢出；`episode` 大于 `total` 之类的异常数据不会破版。

---

### Task 1: 纯逻辑（`lib/study.js`）

**Files:**
- Modify: `lib/study.js`（只新增函数和导出）
- Modify: `test/study.test.js`（新增用例，保留原有）

**Interfaces:**
- Produces（加进 `module.exports`）：
  - `episodeAsOf(records: {date, episode}[], date: string, end?: string): number` — 计入的记录（`date` 字段不晚于 `end`；`end` 缺省 = 不设上限）里，日期不晚于 `date` 的最后一条的 `episode`；没有返回 `0`。`records` 不要求有序；同一天有多条时取数组里靠后的（实际数据同一天只有一条）。
  - `maxEpisode(records, end?): number` — 计入的记录里最大的 `episode`，没有为 `0`。
  - `episodeInfo({ total, records, date, end, dayIndex, totalDays }): { episode, prev, recorded, gain, percent, expected, diff, finished }` — `total` 必须是正整数，否则抛 `Error('总集数无效')`；`episode = episodeAsOf(records, date, end)`；`prev` = 计入的记录里**日期早于 `date`** 的最后一条的 `episode`（没有为 0）；`recorded` = 计入的记录里是否有日期恰好等于 `date` 的；`gain = recorded ? episode − prev : 0`；`percent = Math.min(100, Math.round(episode * 100 / total))`；`expected = dayIndex == null ? null : Math.round(total * dayIndex / totalDays)`；`diff = expected == null ? null : episode − expected`；`finished = episode >= total`。
  - `monthGain(records, month: 'YYYY-MM', end?): number` — `episodeAsOf(当月最后一天) − episodeAsOf(当月第一天的前一天)`；`month` 非法抛 `Error('月份格式应为 YYYY-MM')`。
  - 日期运算沿用文件里已有的 UTC 毫秒写法，不要用本地时区。

- [ ] **Step 1: 写失败的测试**（加进 `test/study.test.js`，沿用 `check` / `eq` / `throws`；日期用 `2033-03-*`）。用例与断言：
  - `episodeAsOf`：无记录 ⇒ 0；`[{03-01:2},{03-03:5}]` 在 `03-02` ⇒ 2、`03-03` ⇒ 5、`03-10` ⇒ 5、`02-28` ⇒ 0；记录乱序给结果相同；晚于 `end` 的记录被忽略（`[{03-12:30}]`，`end='03-10'`，`date='03-12'` ⇒ 0）；早于开始日期的记录照常计入（不需要传开始日期，只验证不会因日期更早而被丢）。
  - `maxEpisode`：`[{03-01:2},{03-03:5},{03-12:30}]`，`end='03-10'` ⇒ 5；无记录 ⇒ 0；不传 `end` ⇒ 30。
  - `episodeInfo` 主用例：`total=30`，`records=[{03-01:2},{03-03:5}]`，`date='03-03'`，`end='03-10'`，`dayIndex=3`，`totalDays=10` ⇒ `{episode:5, prev:2, recorded:true, gain:3, percent:17, expected:9, diff:-4, finished:false}`。
  - `episodeInfo` 其他：当天没有记录（`date='03-02'`）⇒ `episode:2, prev:2, recorded:false, gain:0`；完全没有记录 ⇒ `episode:0, prev:0, recorded:false, gain:0, percent:0`；当天改小（`[{03-01:10},{03-02:8}]`，`date='03-02'`）⇒ `gain:-2`；`expected` 的取整：`total=10,dayIndex=1,totalDays=3` ⇒ 3，`dayIndex=2` ⇒ 7，`total=5,dayIndex=1,totalDays=2` ⇒ 3（`.5` 进位）；`dayIndex` 为 `null` ⇒ `expected:null, diff:null`；`finished`：`episode == total` 与 `episode > total` 都为 `true`，`percent` 封顶 100；`date` 晚于 `end` 时只看到 `end` 之前的记录。
  - `episodeInfo` 的 `total` 为 `0`、`-1`、`1.5`、`'30'`、`undefined` 都抛 `总集数无效`。
  - `monthGain`：`records=[{02-20:4},{03-05:10},{03-30:18},{04-02:20}]`，`'2033-03'` ⇒ 14；`'2033-04'` ⇒ 2；没有记录的月份（`'2033-06'`，到 04-02 为止是 20，之前也是 20）⇒ 0；改小的月份 ⇒ 负数（`[{03-01:10},{04-05:6}]`，`'2033-04'` ⇒ -4）；`end` 生效；`'2033-13'`、`'2033-1'` 抛 `月份格式应为 YYYY-MM`。
- [ ] **Step 2: 运行确认失败** — Run: `node test/study.test.js`；Expected: 新用例失败（函数未导出）。
- [ ] **Step 3: 实现**。
- [ ] **Step 4: 运行确认通过** — Run: `node test/study.test.js`；Expected: 全部 `ok`。
- [ ] **Step 5: 提交**

```bash
git add lib/study.js test/study.test.js
git commit -m "feat(study): 集数进度的纯逻辑（到某天学到第几集、增量、按计划该到哪、月增量）"
```

---

### Task 2: 进度条组件（`public/study-bar.js`）

**Files:**
- Create: `public/study-bar.js`
- Create: `test/study-bar.test.js`
- Modify: `package.json`（`test` 脚本里在 `node test/study.test.js` 之后加 `&& node test/study-bar.test.js`）

**Interfaces:**
- Produces：UMD 模块，浏览器里是 `window.StudyBar`，Node 里 `require('../public/study-bar')`，导出 `{ render }`：
  - `render({ episode, total, expected, labelledBy? }): string` — `total` 不是正整数 ⇒ 返回 `''`。数值一律先 `Number()`，`NaN` 当 0。`episode` 夹到 `[0, total]`；`expected` 为 `null` / `undefined` / 非数字时不画标记，否则也夹到 `[0, total]`。`labelledBy` 为安全的元素 ID 时提供 `aria-labelledby`，否则提供固定的 `aria-label="学习集数进度"`。输出：
    `<div class="sbar{ done}" role="progressbar" aria-valuemin="0" aria-valuemax="{total}" aria-valuenow="{episode}" aria-valuetext="…"><div class="sbar-fill" style="width:{P}%"></div>{marker}</div>`，其中 `done` 类在 `episode >= total` 时出现；`P = Math.round(episode / total * 1000) / 10`（保留一位小数的百分比，即 `12/30` ⇒ `40`）；标记是 `<div class="sbar-marker" style="left:{Q}%"></div>`，`Q` 同样算法；`aria-valuetext` 形如 `第 12 集，共 30 集，进度 40%`，有 `expected` 时追加 `，按计划应到第 9 集，超前 3 集`（`episode - expected` 为正）/ `，落后 3 集`（负）/ `，刚好`（零）。其中进度百分比与 `episodeInfo.percent` 同算法：`Math.min(100, Math.round(episode * 100 / total))`。
  - 数值和提示仅含数字与固定中文；`labelledBy` 只接受以字母开头、由字母数字下划线连字符组成的元素 ID，不接受用户标题或 HTML。

- [ ] **Step 1: 写失败的测试**（`check` 风格）。用例与断言：`render({episode:12,total:30,expected:9})` 含 `role="progressbar"`、`aria-valuemin="0"`、`aria-valuemax="30"`、`aria-valuenow="12"`、`width:40%`、`left:30%`、`aria-valuetext="第 12 集，共 30 集，进度 40%，按计划应到第 9 集，超前 3 集"`，且不含 `done` 类；落后 / 刚好的文案各一条；`expected` 缺省 / `null` ⇒ 没有 `sbar-marker`，`aria-valuetext` 不含「按计划」；夹取：`episode:40,total:30` ⇒ `width:100%`、`aria-valuenow="30"`、带 `done` 类；`episode:-5` ⇒ `width:0%`；`expected:99` ⇒ `left:100%`、`expected:-3` ⇒ `left:0%`；`episode:'abc'` ⇒ 当 0；`total` 为 `0`、`-1`、`1.5`、`'x'` ⇒ `''`；**注入**：`episode:'<img src=x onerror=alert(1)>'` 之类传入字符串时输出里没有 `<img`、`onerror`（因为被 `Number()` 成了 `NaN` ⇒ 0）；`episode == total` ⇒ 带 `done` 类；一位小数：`episode:1,total:3` ⇒ `width:33.3%`。
- [ ] **Step 2: 运行确认失败** — Run: `node test/study-bar.test.js`；Expected: `Cannot find module`。
- [ ] **Step 3: 实现 `public/study-bar.js`**。
- [ ] **Step 4: 运行确认通过，加进 `package.json`** — Run: `node test/study-bar.test.js`；Expected: 全部 `ok`。
- [ ] **Step 5: 提交**

```bash
git add public/study-bar.js test/study-bar.test.js package.json
git commit -m "feat(study): 进度条组件（夹取、aria、只输出数字）"
```

---

### Task 3: 数据库与接口，补冒烟检查

**Files:**
- Modify: `server.js`（学习计划建表块、`studyItemFields` / `studyItemRow`、`items` / `day` / `month` 路由、新增 `PUT /api/study/progress`）
- Modify: `test/smoke.js`（在学习计划块之后、「每周工作记录」块之前新增一块）

**Interfaces:**
- Consumes: Task 1 的 `study.episodeAsOf` / `episodeInfo` / `maxEpisode` / `monthGain`；已有的 `study.progress(item, checkedDates, date, today)`、`checkedByItem`、`studyItemRow`、`studyDate`、`localDate`、`HttpError`。
- Produces（HTTP，字段与规则以设计文档「接口」一节为准，这里补接线细节）：
  - 表与列：`study_items.total_episodes INTEGER NOT NULL DEFAULT 0`（`PRAGMA table_info(study_items)` 检查后 `ALTER TABLE ADD COLUMN`，放在 `study_members` 升级块附近）；`study_progress(item_id INTEGER NOT NULL REFERENCES study_items(id) ON DELETE CASCADE, date TEXT NOT NULL, episode INTEGER NOT NULL, PRIMARY KEY (item_id, date))`。
  - 内部函数 `progressRecords(ids: number[]): Map<number, {date, episode}[]>`（仿 `checkedByItem`）。
  - `studyItemFields(b, cur?)`：新增 `total_episodes`：`b.total_episodes === undefined` ⇒ POST 为 `0`、PUT（传了 `cur`）为 `cur.total_episodes`；否则必须是整数且 0–9999（`typeof` 必须是 number，字符串不行），否则 400「总集数应为 0 到 9999 的整数」；PUT 且结果 `> 0` 时，用**新的结束日期**对该项的记录求 `maxEpisode`，超过则 400「总集数不能小于已经学到的第 M 集」。
  - `studyItemRow` 的 SELECT 加上 `total_episodes`；`POST` / `PUT` 的 SQL 写入它。
  - `GET /api/study/items`：每项多 `total_episodes`，以及 `episode = episodeAsOf(records, end_date, end_date)`（没启用时为 `0`）。
  - `GET /api/study/day`：查询里加 `i.total_episodes`；每项都带 `total_episodes`；`> 0` 时再合并 `episodeInfo({ total, records, date, end: end_date, dayIndex: p.dayIndex, totalDays: p.total })` 的字段，并把 `prev` 命名为 `prev_episode`（其余字段名不变：`episode`、`recorded`、`gain`、`percent`、`expected`、`diff`、`finished`）；`p` 是已有的 `study.progress(...)` 结果。`total_episodes` 为 0 的项**不带**这些字段。
  - `GET /api/study/month`：查询里加 `i.total_episodes, i.end_date`；`> 0` 的项多 `episode`（`episodeAsOf(records, 当月最后一天, end_date)`）、`percent`（`min(100, round(episode*100/total))`）、`month_gain`（`monthGain(records, month, end_date)`）。
  - `PUT /api/study/progress` `{item_id, date, episode}`：校验顺序：学习项（`Number.isInteger(b.item_id)` 且存在，否则 404「学习项不存在」）→ `total_episodes === 0` ⇒ 400「这个学习项没有设置总集数」→ `studyDate(b.date)` → 日期不在 `[start_date, end_date]` ⇒ 400「这一天不在该学习项的日期范围内」→ `episode` 是 `null`，或 `typeof number` 的整数且在 `[0, total_episodes]`，否则 400「集数应为 0 到 N 的整数」（`N` 为总集数）。`null` ⇒ `DELETE FROM study_progress WHERE item_id = ? AND date = ?`；否则 `INSERT OR REPLACE`。然后重新取该项的全部记录和打勾日期，算 `info = episodeInfo(...)`（`dayIndex` / `totalDays` 取自 `study.progress(item, checkedDates, date, localDate())`）；**自动打勾**：`episode != null && episode > info.prev` ⇒ `INSERT OR IGNORE INTO study_checks`（之后重新取打勾日期）。返回 `{ item_id, date, checked: 该天是否已打勾, done, missed, episode, prev_episode, recorded, gain, percent, expected, diff, finished }`（`done`、`missed` 取自 `study.progress` 的结果，打勾之后重新算）。

- [ ] **Step 1: 先写冒烟检查**（`test/smoke.js`；沿用 `json` / `call` / `assert`；日期用 `2033-03-*`；用 `try/finally` 删除自己建的大计划）。新建一个大计划（归第一位成员）和一个学习项：`start_date: '2033-03-01'`，`end_date: '2033-03-10'`，`total_episodes: 30`。断言（每条一个 `assert`，文案带前缀「学习集数：」）：
  - **总集数校验**：POST 时 `'30'`（字符串）、`1.5`、`-1`、`10000` 都 400「总集数应为 0 到 9999 的整数」；不传 ⇒ 创建成功且 `total_episodes === 0`；传 `30` 成功。`PUT` 不传 `total_episodes` ⇒ 值不变；`PUT` 传 `0` ⇒ 成功。
  - **未启用的项**：`day` 里该项 `total_episodes === 0` 且**没有** `episode` 字段；`PUT /progress` ⇒ 400「这个学习项没有设置总集数」。
  - **progress 校验**（对启用了 30 集的项）：不存在的 `item_id` 404「学习项不存在」；`item_id` 为字符串 `'1'` ⇒ 404；日期 `'2033-02-30'` ⇒ 400；`'2033-03-11'`（范围外）⇒ 400「这一天不在该学习项的日期范围内」；`episode` 为 `31` / `-1` / `1.5` / `'5'` ⇒ 400「集数应为 0 到 30 的整数」。
  - **记录与自动打勾**：`03-03` 记 `5` ⇒ `checked:true`、`prev_episode:0`、`gain:5`、`percent:17`、`expected:9`、`diff:-4`、`recorded:true`、`finished:false`；此时 `day?date=2033-03-03` 里该项的 `episode`、`gain`、`expected`、`diff`、`checked` 与之一致。
  - **沿用与增量**：`day?date=2033-03-04`（没有记录）⇒ `episode:5, recorded:false, gain:0, prev_episode:5`；在 `03-04` 记 `8` ⇒ `gain:3`；再改成 `7` ⇒ `gain:2`、仍然 `checked:true`。
  - **自动打勾的边界**：在 `03-05` 记 `7`（和前一条相同）⇒ `checked:false`；再改成 `9` ⇒ `checked:true`；用 `PUT /api/study/check` 取消 `03-05` 的打勾后，`day` 里该天的 `episode` 仍是 9（取消打勾不删集数）；`PUT /progress` 传 `episode: null`（删除 `03-05`）⇒ `recorded:false`，且**打勾状态不变**（先重新勾上再测：删除后仍为 `checked:true`），`day?date=2033-03-05` 的 `episode` 回到 `7`。
  - **items 与 month**：`GET /api/study/items?plan=…` 里该项 `total_episodes === 30`、`episode === 7`；`month?month=2033-03` 里该项 `episode === 7`、`percent === 23`、`month_gain === 7`；`month?month=2033-04` 里 `month_gain === 0`（该项只在三月，月视图不会返回它——所以这条改为断言 `2033-04` 的 items 里没有这一项）。
  - **缩短结束日期后的计数规则**：把结束日期改成 `2033-03-03`（`PUT` 其余字段不变、不传 `total_episodes`）⇒ 成功；此时 `items` 里 `episode === 5`（`03-04` 的记录被忽略）；把总集数改成 `4` ⇒ 400「总集数不能小于已经学到的第 5 集」；改成 `6` ⇒ 200；把总集数改回 `30`、结束日期改回 `2033-03-10` ⇒ `items` 里 `episode === 7`（记录又出现了）。同一个 `PUT` 里同时把结束日期缩到 `03-03` 并把总集数改成 `4` ⇒ 400（下限检查用新的结束日期）。
  - **关闭**：`PUT` `total_episodes: 0` ⇒ `day` 里该项不再带 `episode` 字段；再开回 `30` ⇒ 之前的记录还在（`episode` 为 7）。
  - **级联**：删除大计划后，对该学习项 `PUT /progress` ⇒ 404「学习项不存在」。
  - Run: `node --check test/smoke.js` — Expected: 无输出。
- [ ] **Step 2: 实现建表 / 升级、字段校验、各路由的字段、新接口**（沿用学习计划段的写法；记录取数、`info` 的计算都复用 Task 1 的函数，不要在 `server.js` 里重写一遍）。
- [ ] **Step 3: 检查** — Run: `node --check server.js && node test/study.test.js`；Expected: 无语法错误；测试全部 `ok`。
- [ ] **Step 4: 提交**

```bash
git add server.js test/smoke.js
git commit -m "feat(study): 总集数和每日进度记录的接口（自动打勾、范围外不计入），补冒烟检查"
```

---

### Task 4: 界面——编辑、大计划列表、按月看、进度条样式

**Files:**
- Modify: `public/index.html`（引入 `study-bar.js`；学习项编辑弹层加一个字段）
- Modify: `public/app.js`（学习计划一节：编辑弹层、`renderStudyPlans` 的学习项行、`renderStudyMonth`）
- Modify: `public/style.css`（进度条样式和这几处的排版）

**Interfaces:**
- Consumes: Task 2 的 `StudyBar.render`；Task 3 的接口字段（`items` 的 `total_episodes` / `episode`，`month` 的 `total_episodes` / `episode` / `percent` / `month_gain`）。
- Produces: 全局可用的 CSS 类 `.sbar`、`.sbar-fill`、`.sbar-marker`、`.sbar.done`（Task 5 复用）。

- [ ] **Step 1: HTML。** 在 `<script src="/menu-cal.js">` 之后加 `<script src="/study-bar.js"></script>`。`#study-editor` 里在备注之前加：`<label id="se-episodes-wrap">总集数（可不填）<input id="se-episodes" type="number" inputmode="numeric" min="0" max="9999" step="1" placeholder="例如：30"></label>` 和一行 `<p id="se-episodes-help" class="muted">填了之后，每天可以记录学到第几集；不填就只按日期打卡。</p>`。
- [ ] **Step 2: 编辑弹层逻辑。** `openStudyEditor`：只对学习项（`ctx.kind === 'item'`）显示这两个元素（大计划隐藏）；编辑时 `#se-episodes.value = row.total_episodes || ''`，新建时清空。提交：学习项时 `body.total_episodes = 值为空 ? 0 : Number(值)`，前端先检查整数且在 0–9999，不满足时在弹层里提示「总集数应为 0 到 9999 的整数」并不发请求；服务端的错误照常显示在 `#se-err`。
- [ ] **Step 3: 大计划里的学习项行。** `renderStudyPlans` 的每个学习项，当 `it.total_episodes > 0` 时，在进度文字里加 `${it.episode}/${it.total_episodes} 集`（数字，不需要转义）。
- [ ] **Step 4: 按月看。** `renderStudyMonth`：每个 `it.total_episodes > 0` 的项，在标题下、日期格子上方多一行：`StudyBar.render({ episode: it.episode, total: it.total_episodes })`，其下一行文字 `${it.episode} / ${it.total_episodes} 集 · ${本月文案}`，本月文案：`month_gain > 0` ⇒ `本月学了 N 集`；`0` ⇒ `本月没有新进度`；`< 0` ⇒ `本月进度调回了 N 集`（N 取绝对值）。
- [ ] **Step 5: 样式。** 进度条（高度约 14px）：深色底（带内阴影）、填充为青蓝到紫的渐变加外发光、用 `repeating-linear-gradient` 叠一层分段刻度、一道缓慢扫过的流光（`::after` + `@keyframes`，约 2.5 秒一轮）、`.sbar-marker` 是一条亮线（带上下各一点突出，不遮挡填充）、数字相关文字用 `font-variant-numeric: tabular-nums`；`.sbar.done` 把渐变换成绿色并且发绿光；`@media (prefers-reduced-motion: reduce)` 关掉流光动画；圆角、`overflow: hidden`（标记的突出部分用单独的元素或 `overflow: visible` 的外层处理，别被裁掉）；窄屏下 `width: 100%` 不溢出。按月看和大计划里的文字行沿用 `.sd-meta` 的字号和颜色。
- [ ] **Step 6: 检查** — Run: `node --check public/app.js`；Expected: 无输出。再 `grep -n "study-bar\|se-episodes\|StudyBar" public/index.html public/app.js` 确认引入、字段、三处使用都已接上；`grep -n "innerHTML" public/app.js` 里学习计划一节新增的拼接，用户文字（名称）都经过 `esc()`。
- [ ] **Step 7: 提交**

```bash
git add public
git commit -m "feat(study): 总集数字段、进度条样式，按月看和大计划里显示集数进度"
```

---

### Task 5: 今天页——步进器、保存、就地更新

**Files:**
- Modify: `public/app.js`（学习计划一节：`renderStudyDay`、点击 / 输入处理、保存逻辑、`loadStudyDay` 开头）
- Modify: `public/style.css`（步进器和文字行）

**Interfaces:**
- Consumes: Task 3 的 `day` 字段和 `PUT /api/study/progress` 的返回值；Task 2 / 4 的 `StudyBar` 和 `.sbar` 样式；`app.js` 已有的 `api`、`postJson`、`toast`、`esc`、`todayStr`、`study`（含 `study.date`）、`loadStudyDay`、`renderStudyDay`、`$` / `$$`。
- Produces: 函数 `flushEpisodeSaves()`（立刻发出所有等待中的保存，返回 Promise）。

- [ ] **Step 1: 渲染。** `renderStudyDay` 里，`it.total_episodes > 0` 的行，在原来的 `.sd-meta` 之后多一块 `.sd-ep`（骨架里没有用户文字，名称之类仍在原来的位置）：
  - `StudyBar.render({ episode: it.episode, total: it.total_episodes, expected: it.expected })`，其下 `${it.episode} / ${it.total_episodes} 集 · ${it.percent}%`；`it.finished` 时加「已学完」徽章。
  - 状态行：`date === todayStr()` 时用「今天」，否则用「这一天」。`it.recorded` ⇒ `今天学到第 N 集（比上次多 G 集 / 和上次一样 / 比上次少 G 集）`；没有记录且 `it.episode > 0` ⇒ `今天还没记录，上次学到第 N 集`；没有任何记录（`it.episode === 0` 且 `!it.recorded`）⇒ `还没有记录`。
  - 节奏行：`按计划今天该到第 E 集 · 超前 X 集 / 落后 X 集 / 刚好`（非今天时「今天」换成「这一天」）。
  - 步进器（**仅当 `date <= todayStr()`**）：`<button class="sd-ep-btn" data-step="-1">－</button><input class="sd-ep-input" type="number" inputmode="numeric" min="0" max="{total}" value="{episode}" data-id data-date><button class="sd-ep-btn" data-step="1">＋</button>`；晚于今天的日子不渲染步进器，改显示一行「还没到这一天」。
- [ ] **Step 2: 交互与保存。** 事件委托在 `#sd-body` 上：
  - 点 `＋` / `－`：读输入框当前值 ± 1，夹到 `[0, total]`，写回输入框，标记为已修改，安排保存。
  - 输入框 `input` 事件：标记已修改并安排保存；**清空（值为 `''`）** 表示删除这一天的记录；`change` / 回车 / 失焦时若有等待中的保存则立刻发出。**没有被用户修改过的输入框（只是显示沿用值）绝不触发保存。**
  - 保存：每个「学习项 + 日期」一个 500 ms 的防抖定时器，发 `PUT /api/study/progress {item_id, date, episode}`（`episode` 为输入值的整数，清空为 `null`）；快速连点只发最后一次的值；用递增的序号保证**较早的响应不会覆盖较新的值**。输入的值超出范围时夹到 `[0, total]`。
  - 成功后用返回值**就地更新**这一行：进度条（用 `StudyBar.render` 的新结果替换进度条元素）、`N / M 集 · P%` 文字、状态行、节奏行、「已学完」徽章、打勾按钮的状态（`checked`，同步 `data-checked`、`done` 类和 `✓`）、`.sd-meta` 里的「已学 X 天」和「已落下 Y 天」（用返回的 `done` / `missed`）。**保存期间和保存之后都不得替换步进器所在的元素**；输入框的值只在它没有焦点、也没有等待中的修改时才用服务端的值覆盖。
  - 保存失败：`toast(err.message)`，并用 `loadStudyDay(study.date)` 恢复成服务端的值。
  - `flushEpisodeSaves()`：对所有等待中的定时器立刻执行保存。在 `loadStudyDay` 开头、点前一天 / 后一天 / 今天、切换标签 / 人员、离开学习计划页之前调用（不需要等它完成，但保存请求必须已经发出）。
- [ ] **Step 3: 样式。** `.sd-ep`（上下间距、与 `.sd-meta` 对齐）；状态行和节奏行用 `.sd-meta` 的字号和颜色，超前用绿色强调、落后用 `var(--warn)`；`.sd-ep-btn` 触控区域 ≥ 40px 的圆角方块，`.sd-ep-input` 居中、等宽数字、宽度约 4em，去掉数字框的上下小箭头（`appearance: textfield`）；「已学完」徽章用绿色小标签；步进器一行内居中排列，窄屏不换行不溢出。
- [ ] **Step 4: 检查** — Run: `node --check public/app.js`；Expected: 无输出。再 `grep -n "sd-ep\|flushEpisodeSaves\|study/progress" public/app.js` 确认渲染、保存、`flush` 的调用点都已接上；确认没有任何地方在保存期间 `innerHTML` 整行重绘（`loadStudyDay` 之外）。
- [ ] **Step 5: 提交**

```bash
git add public
git commit -m "feat(study): 今天页的集数步进器、防抖保存和就地更新"
```

---

### Task 6: 文档

**Files:**
- Modify: `README.md`（「学习计划」一节）、`docs/结构框架.md`、`验收清单.md`

**Interfaces:** 无新增代码接口；内容必须与 Task 1–5 的实际实现一致（接口路径、字段、文案以代码为准）。

- [ ] **Step 1: 更新三份文档。** README：学习项可选「总集数」，启用后每天记「学到第几集」（点 ＋ / － 或直接输入，停半秒自动保存；清空输入框 = 删除当天记录）；进度条和「按计划该到第几集」的标记（超前 / 落后 / 刚好）；记的集数比上次多会自动打勾，取消打勾不删集数；总集数不能改得比已学到的小；晚于结束日期的记录保留但不计入；还没到的日子不能记；不启用时一切照旧；单位固定是「集」。结构框架：数据库表清单加 `study_progress` 和 `study_items.total_episodes`，关系图补一行；接口清单里学习计划一节补 `PUT /api/study/progress` 以及 `items` / `day` / `month` / `POST|PUT items` 的新字段和新错误文案；`lib/study.js` 模块行补 4 个函数；新增 `public/study-bar.js`（目录树、前端辅助模块表）；测试表加 `study-bar.test.js` 并更新 `study.test.js` 和 `smoke.js` 两行的说明；前端分区的「学习计划」行补步进器和进度条。验收清单：新增一节或在「学习计划」一节里补：编辑里有「总集数（可不填）」；不填时界面和以前一样；填了之后今天页出现进度条 / 文字 / 步进器；点 ＋ / － 和直接输入都能记，停半秒自动保存，连点只保存最后一次；记的集数增加会自动打勾、改小不取消打勾；清空输入框删除当天记录；按计划的标记位置对不对、超前 / 落后文字对不对；学完变绿并显示「已学完」；还没到的日子没有步进器；按月看里有进度条和「本月学了 N 集」；大计划列表里有「12/30 集」；总集数改成小于已学到的集数时有提示；手机系统打开「减少动效」时进度条不动；窄屏不溢出；深色进度条和其余界面搭不搭（颜色如不满意告诉我）。
- [ ] **Step 2: 校对**

  Run: `grep -n "api/study/progress" server.js docs/结构框架.md`
  Expected: 两处都有；`grep -n "study-bar" package.json docs/结构框架.md` 确认测试脚本和文档里都有。
- [ ] **Step 3: 提交**

```bash
git add README.md docs/结构框架.md 验收清单.md
git commit -m "docs: 学习项的集数进度、进度条和步进器"
```
