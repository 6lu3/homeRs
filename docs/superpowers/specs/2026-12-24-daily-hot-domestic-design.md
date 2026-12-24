# 每日热点：国内热点榜设计（60s API）

在现有「每日热点」上增加一张国内热点榜，数据来自 [60s API](https://60s.viki.moe)，作为默认展示的主力榜单。其余两张榜（综合热点、AI 科技）保持原样。

## 目标

- 首页「每日热点」有三张榜：**国内热点**（默认）、综合热点、AI 科技。
- 国内热点聚合 6 个平台：微博、知乎、抖音、今日头条、小红书、百度。
- 榜内既能按平台切换，也能看合并后的混合榜单。
- 国内热点每 30 分钟自动更新一次；综合热点与 AI 科技仍每天北京时间 08:00 采集。
- 不消耗任何 AI token，不需要 API 密钥。

## 非目标

- 不替换、不修改综合热点与 AI 科技两张榜的数据来源和采集方式。
- 国内榜不做跨平台热度数值换算（6 个平台的“热度”口径不同，无法直接比较）。
- 不保存历史榜单，只保留最近一期。

## 数据源

- Base URL：`https://60s.viki.moe`，所有业务接口必须带 `/v2/` 前缀。
- 已验证接口与字段（返回 `{code: 200, data: [...]}`，失败时 `code` 非 200 或无 `data`）：

| 平台 | 路径 | 标题 | 链接字段 | 热度字段 |
|---|---|---|---|---|
| 微博 `weibo` | `/v2/weibo` | `title` | `link` | `hot_value`（数字） |
| 知乎 `zhihu` | `/v2/zhihu` | `title` | `link` | `hot_value_desc`（如 `1882 万热度`） |
| 抖音 `douyin` | `/v2/douyin` | `title` | `link` | `hot_value`（数字） |
| 今日头条 `toutiao` | `/v2/toutiao` | `title` | `link` | `hot_value`（数字） |
| 小红书 `rednote` | `/v2/rednote` | `title` | `link` | `score`（如 `947.5w`） |
| 百度 `baidu` | `/v2/baidu/hot` | `title` | `url` | `score_desc`（如 `780.85w`） |

- 60s API 数据约 5–10 分钟刷新一次；连续快速请求会被限流（429），采集按平台串行请求，默认每次间隔 5 秒，单个请求超时 15 秒。
- 链接只接受有效的 `https:` 地址；没有标题或没有合法 `https:` 链接的条目丢弃（与现有榜单规则一致）。

## 页面与交互

### 榜单切换

- 页面顶部三张榜：国内热点（默认打开）、综合热点、AI 科技。
- 三张榜各自保留来源筛选状态，刷新后都回到「全部」。

### 国内热点榜内部

- 来源筛选条同时承担平台切换：`全部` + 实际有数据的平台（微博、知乎、抖音、今日头条、小红书、百度），默认选中 `全部`。
- 选中某个平台时，显示该平台按原始顺序的前 10 条，名次重新编号为 1–10。
- 选中 `全部` 时显示合并榜：各平台按名次轮流交错（第 1 名：微博、知乎、抖音、今日头条、小红书、百度；第 2 名依次类推），取交错后的前 10 条展示，名次重新编号为 1–10。
- 每条显示标题（可点击原文）、平台标签、热度和「查看原文」；标题、热度、来源文字一律按纯文本转义，只有 `https:` 链接才渲染成 `a`。
- 热度文案：微博/抖音/头条的数字格式化为「热度 112.9 万」（≥1 亿显示「x.x 亿」，<1 万显示原数字）；知乎直接用 `hot_value_desc`；小红书显示「热度 947.5w」；百度显示「热度 780.85w」。

### 状态

沿用现有规则：

- 6 个平台都正常且有数据：`ok`，显示更新时间和榜单。
- 部分平台失败、仍有数据：`partial`，显示榜单和「部分来源暂不可用」。
- 有平台正常但没有可展示条目：`empty`，显示「本期暂无符合条件的热点」；若有平台不可用，同时显示「部分来源暂不可用」。
- 6 个平台全部失败：按本次更新失败处理，保留上一期并标记失败；没有上一期时显示「暂时无法获取热点」。
- 等待首次结果：显示「等待首次更新」。
- 60s 刷新很快，页面上的「更新于」仍按北京时间显示，能让用户看出数据是否新鲜。

## 存储与接口

- 快照文件：`data/daily-hot/domestic.json`，沿用现有快照结构：
  - `items` 按「平台交错顺序」存储：每个平台最多 10 条，先第 1 名（微博→知乎→抖音→头条→小红书→百度），再第 2 名……；每条 `sources` 只有所属平台一个值，新增可选字段 `hot`（格式化后的热度文案）。
  - `rank` 记录平台内名次；页面显示时按筛选结果重新编号。
  - 其余 `status`、`updatedAt`、`sourceStatus`、`unavailableSources`、`skippedSources`、`warnings`、`failure` 与现有快照一致。
- 接口 `GET /api/daily-hot` 返回 `{boards: {domestic, general, ai}}`，字段结构不变（`BoardView`）；`state/status` 仍为 `waiting`、`unavailable`、`ok`、`partial`、`empty`。
- 现有前端渲染对所有榜单统一改为：筛选后最多展示 10 条；综合热点与 AI 科技本来就最多 10 条，不受影响。

## 采集与定时

- 新增独立采集脚本 `scripts/daily-hot-domestic-collect.js`（可执行 `node --no-warnings scripts/daily-hot-domestic-collect.js`）：
  - 读取 `INVENTORY_DATA`（默认 `data/`）定位 `daily-hot/domestic.json`。
  - 串行请求 6 个平台接口，每个平台单独捕获错误（网络错误、非 2xx、`code` 非 200、响应不是合法 JSON、超时），失败平台记入 `unavailableSources`，不影响其他平台。
  - 成功与失败都按现有规则写快照；全部失败时走 `failedSnapshot` 保留上一期。退出码：任一次失败则 1；有平台失败但整体写出 `partial` 时为 0（页面展示状态）。
- 新增 systemd 单元：
  - `deploy/home-daily-hot-domestic.service`：oneshot，超时 180 秒。
  - `deploy/home-daily-hot-domestic.timer`：`OnCalendar=*-*-* *:00,30:00`，`Persistent=true`，即每 30 分钟运行一次。
- `deploy/daily-hot-install.sh`：同时安装并启用国内热点与原有的每日采集两个服务/定时器；先手动运行国内热点（约半分钟到一分钟），再运行原有的每日采集。
- 可调环境变量（写在服务单元里）：
  - `DAILY_HOT_60S_BASE`：默认 `https://60s.viki.moe`
  - `DAILY_HOT_60S_TIMEOUT_MS`：单个请求超时，默认 `15000`
  - `DAILY_HOT_60S_DELAY_MS`：平台间间隔，默认 `5000`

## 代码结构

- `lib/daily-hot.js`：`BOARD_IDS` 改为 `['domestic', 'general', 'ai']`。
- 新增 `lib/daily-hot-domestic.js`（纯逻辑，可离线测试）：
  - 平台表 `PLATFORMS`（顺序：weibo、zhihu、douyin、toutiao、rednote、baidu；含标签、路径、字段映射）。
  - `parsePlatform(kind, payload)`：校验 `{code:200, data:[]}`，映射为最多 10 条 `{rank, title, why: '', sources: [kind], url, hot}`。
  - `toDomesticSnapshot(platformResults, {now})`：按交错顺序合并，计算 `sourceStatus`、`unavailableSources` 与 `status`；全部失败时抛错交由 collector 保留上一期。
  - `formatHot` 等辅助函数。
- 新增 `lib/daily-hot-domestic-collect.js`：`createDomesticCollector({store, fetchImpl, baseUrl, timeoutMs, delayMs, sleep, now})`，返回 `collect()`；`fetchImpl` 和 `sleep` 可注入，测试不发真实网络请求。
- 新增 `scripts/daily-hot-domestic-collect.js`：环境变量解析、日志 `[daily-hot] domestic 成功（<status>，N 条）` / `失败：<err>`、退出码。
- `public/daily-hot-view.js`：
  - `SOURCE_LABELS` 增加 `weibo: 微博`、`zhihu: 知乎`、`douyin: 抖音`、`toutiao: 今日头条`、`rednote: 小红书`、`baidu: 百度`。
  - 渲染时筛选后最多 10 条；条目有 `hot` 时显示热度标签。
- `public/index.html` / `public/app.js`：新增第三张标签（国内热点、综合热点、AI 科技），默认榜单改为 `domestic`。
- `public/daily-hot.css`：补充 `.dh-hot` 样式（如需要）。

## 验收

- 首页进入每日热点，默认选中「国内热点」；「全部」下显示交错后的前 10 条，切到微博等平台显示该平台前 10 条，切回综合/AI 仍正常。
- 6 个平台部分失败时显示「部分来源暂不可用」且其他平台正常展示；全部失败时保留上一期并提示本次更新失败；首次就全部失败显示「暂时无法获取热点」。
- 采集脚本单次运行约 30 秒内完成（6 次请求 + 5 秒间隔），每 30 分钟自动运行一次。
- 标题、热度、来源文字按纯文本转义；只渲染 `https:` 链接。
- 单元测试覆盖：平台解析（字段映射、非法/缺字段/非 200 响应）、交错排序与每平台 10 条上限、状态映射与全部失败、时间格式化时的北京时间、合并/按平台显示与 10 条截断、采集器串行与失败隔离、非法 `DAILY_HOT_60S_*` 环境变量回退默认值。
