# AI 视频生成模块

在现有个人网站（零依赖 Node.js + 内置 SQLite + Cookie 会话 + systemd）中新增 AI 创作能力，支持三种模式：

- **文生视频**：提交 prompt / 模型 / 时长（预设档位 + 自定义 2~30 秒整数）/ 分辨率，后端通过第三方中转站创建异步任务、轮询状态、下载视频、FFmpeg 合成并写入文件 metadata 隐式标识（默认不添加画面水印）、落盘到本地对象存储，最后返回需要登录 + 签名才能访问的 URL。
- **图生视频**：先 `POST /api/ai-video/uploads` 上传参考图片（PNG / JPEG / WebP，后端按文件头识别真实类型、默认上限 10MB），再把 `image_id` 随任务提交；后端校验图片归属后按模型 profile 的 `imageField` / `imageFormat` / `imageAsArray` 编码传给上游（默认 data URL；Kling 原始 base64；Vidu `images` 数组；万相 data URL），遇到图片解码/缺字段类参数错误会自动尝试其他常见格式。
- **图片生成**：图片模型走 `/v1/images/generations`，同步返回 URL 或 base64；也可上传参考图（垫图）按图片做修改/再生成——后端支持两种中转站接口并自动回退：JSON `/v1/images/generations` 附加 `image` data URL 字段，或 multipart `/v1/images/edits`（可通过 `imageEditMode` 指定优先方式）。生成后下载/解码并用 FFmpeg 转为 PNG，写入隐式标识（tEXt / iTXt 块；默认不添加画面水印），落盘为 `.png` 供签名预览与下载。
- **参考图能力按模型区分**：Kling（3 个）与万相 `wan3.0-video` 支持可选参考图（首帧参考），也支持「修改此视频」提取首帧反复修改；Vidu 系列经探测其中转站图生视频链路不传参考图（始终报缺少 `Images`），已设置 `supportsImage: false`，仅支持文生视频。

前端提供原生 Web Component（Shadow DOM 样式隔离），只通过首页「AI 创作」同级页内视图使用，不再提供独立页面。

> 中转站：`https://token.sanlingsk.com`，视频 `POST /v1/video/generations`、`GET /v1/video/generations/{task_id}`；图片 `POST /v1/images/generations`（及异步查询 `GET /v1/images/generations/{id}`，待联调确认）；鉴权 `Authorization: Bearer <API_KEY>`，模型探测 `GET /v1/models`。API Key 只存在服务端环境变量，不进入前端、仓库、日志或浏览器请求。

---

## 1. 集成假设清单（需要你确认）

| 项 | 当前假设 | 未确认时的适配方式 |
|---|---|---|
| 前端框架 | 原生 JS + HTML（现有 `public/` 静态页） | 提供 Web Component，可嵌入 React/Vue/原生任意页面 |
| 登录体系 | 现有 `inv_session` Cookie 会话（`server.js` 的 `isAuthed`） | `createAiVideoModule({ isAuthed, getUserId })` 可换成你的会话/JWT 校验 |
| 后端 | 现有 `server.js`（Node.js ≥ 22.13，零依赖） | 若换 FastAPI 等，可保持 `/api/ai-video/*` 协议不变，仅替换后端实现 |
| 数据库 | 现有 `data/inventory.db`（`node:sqlite`），表前缀 `aiv_` | 迁移到 PostgreSQL 只需替换 `lib/ai-video/store.js` |
| 对象存储 | 本地磁盘 `data/ai-video/videos/` + 后端签名下载 | `lib/ai-video/storage.js` 接口可换 S3/OSS/COS |
| 部署方式 | 单机 systemd（现有 `home-inventory.service`）+ FFmpeg | 提供 `deploy/ai-video-install.sh` 与 systemd drop-in；多实例部署需改用外部队列/共享存储 |
| 域名与反代 | 同域部署，Nginx 把 `/api/ai-video/*` 反代到 Node | 示例见 `deploy/nginx-ai-video.conf`；跨域仅允许个人网站域名并配置 Cookie/Token |
| 用户模型 | 现有站点是单密码单用户，映射为 `user_key='owner'` | 多用户时通过 `getUserId(req)` 返回稳定用户标识，模块按 `user_key` 独立限额 |

---

## 2. 关键技术决策（选择、理由、替代方案、风险、何时换回）

1. **后端语言与框架：Node.js（现有 `server.js`）**
   - 理由：个人网站已经是 Node.js，复用登录、SQLite、静态服务、systemd 和测试方式，零新增依赖；FFmpeg 用子进程调用，不阻塞事件循环。
   - 替代：FastAPI + Python 子服务（需要额外进程、反代和鉴权桥接）。
   - 风险：CPU 密集型 FFmpeg 会占用单机资源；已通过并发上限与超时控制。
   - 何时换回：需要复杂任务编排、多机部署或 Python 生态 SDK 时，可改为 FastAPI 并保持 HTTP 协议不变。

2. **任务队列：SQLite 持久化 + 进程内 worker 轮询**
   - 理由：单机小流量场景下 Celery+Redis 过重；SQLite 表天然支持重启恢复、租约与重试，零依赖。
   - 替代：Celery/RQ/Arq/Dramatiq、systemd timer 脚本、外部消息队列。
   - 风险：只能单实例消费（租约可防止同进程重复处理，但多实例需共享 DB 并接受 SQLite 写锁）；轮询有 2 秒级延迟。
   - 何时换回：多实例部署或任务量明显上升时，换 Redis + BullMQ/Celery。

3. **数据库：复用现有 `inventory.db`**
   - 理由：避免引入第二套数据库和迁移成本；所有新表以 `aiv_` 前缀隔离：`aiv_users`、`aiv_tasks`、`aiv_cost_ledger`、`aiv_model_profiles`。
   - 替代：独立 PostgreSQL / SQLite 文件。
   - 风险：与现有库共享写入锁；WAL 模式下单机可接受。备份沿用现有 `data/` 备份即可。
   - 何时换回：需要多实例并发写或审计规模变大时迁移到 PostgreSQL。

4. **对象存储：本地磁盘 + 后端签名 URL**
   - 理由：不暴露存储桶、不需要额外服务；下载必须登录且签名有效，避免公开裸奔。
   - 替代：S3/OSS/COS/MinIO（需引入依赖与凭据管理）。
   - 风险：磁盘容量与备份风险；已提供 `storage.putFile/pathFor/delete` 接口，换 S3 只改适配器。备份请把 `data/ai-video/` 纳入现有备份脚本。
   - 何时换回：多实例共享或需要 CDN 分发时换 S3 兼容存储并改为预签名 URL。

5. **部署形态：现有 systemd 单服务**
   - 理由：与现有部署一致，FFmpeg 作为子进程可直接使用宿主二进制；避免 docker-compose 引入额外运维。
   - 替代：docker-compose（Node + Redis + MinIO）、Serverless（长任务/FFmpeg 不适合）。
   - 风险：单机故障时任务由租约恢复，正在合成的任务会重新轮询/下载；生产建议加监控。
   - 何时换回：多服务编排或需要隔离 FFmpeg 资源时用 docker-compose。

6. **鉴权与 CSRF：复用 Cookie 会话 + 同域校验**
   - 用户身份：`isAuthed(req)` 通过现有 `inv_session` Cookie 校验，`getUserId(req)` 映射为 `user_key`。
   - CSRF：Cookie 为 `HttpOnly; SameSite=Lax`；所有写请求额外要求 `X-Requested-With: ai-video`，并校验 `Origin` 与 `Host` 同源；`POST /tasks` 要求 `Content-Type: application/json`。
   - 替代：JWT Header、双提交 Cookie。
   - 风险：第三方脚本无法直接带自定义头，API 调用方需按文档加头；跨域嵌入需单独配置允许来源。

7. **前端接入：原生 Web Component（Shadow DOM）**
   - 理由：现有站点无构建链；Web Component 可直接嵌入任意页面且样式完全隔离；只作为首页页内视图使用，不提供独立页面。
   - 替代：React/Vue 组件（需要打包）；iframe（隔离强但高度通信麻烦）。
   - 限制：需要现代浏览器（支持 Custom Elements / Shadow DOM / EventSource）；低版本浏览器降级为轮询。

8. **状态归一化与状态机**
   - 内部状态：`queued → submitting → submitted/processing → succeeded | failed`。
   - 上游字面量映射（不区分大小写）：
     - `pending/queued/submitted/created/waiting/...` → `queued`
     - `processing/running/in_progress/in-progress/generating/...` → `processing`
     - `success/succeed/succeeded/completed/done/finished/...` → `succeeded`
     - `failed/failure/error/cancelled/canceled/expired/timeout/rejected/blocked` → `failed`
     - 审核相关（`content_moderation/content_filter/sensitive/nsfw/policy/safety/blocked/...`）→ `failed` + `error_code=content_moderation`
   - **未知状态 → `unknown`，绝不判失败**：继续轮询直到成功或超过 `AI_VIDEO_POLL_TIMEOUT_MS`（默认 15 分钟），超时标记 `timeout`。
   - 网络抖动：轮询阶段网络错误/5xx/429 计入 `poll_errors`，指数退避重试，不误杀任务；只有超过截止时间才失败。
   - 内容审核拦截：直接失败且 `retryable=false`，不自动重试，提示用户修改提示词。
   - 上游说成功但未给视频地址：保持 `processing` 继续轮询到截止时间，不提前判失败。

9. **重试策略**
   - 提交阶段：仅对 429/5xx/网络错误重试（默认最多 2 次，`AI_VIDEO_SUBMIT_MAX_ATTEMPTS`）；400/401/403/404/422、内容审核、余额不足不重试；**提交超时不重试**（结果可能已创建，避免重复扣费），标记 `submit_timeout` 提示用户确认历史任务。
   - 轮询阶段：网络错误、429、5xx 可重试并指数退避（上限 `AI_VIDEO_POLL_MAX_BACKOFF_MS`）；4xx、审核、404 不重试。
   - 下载阶段：网络错误/5xx/超时可重试（默认 2 次）；SSRF 校验失败、文件过大、非 2xx 4xx 不重试。
   - 合成/存储失败不自动重试（FFmpeg 配置问题重试无意义），失败原因写入任务。

10. **按模型参数 profile**
    - `config/ai-video-models.json` 维护每个模型的 `kind`（video / image）、`durations/resolutions/defaultDuration/defaultResolution/allowCustomDuration/minDuration/maxDuration`、`sizes/defaultSize`、`supportsImage/requiresImage/imageField/imageFormat/imageAsArray`、`maxPromptLength/enabled`，启动时写入 `aiv_model_profiles`。当前配置只保留经真实探测可用的模型：视频 `kling-v2-5-turbo`、`kling-v2-6`、`kling-v3`、`wan3.0-video`、`viduq2`、`viduq3-pro`、`viduq3-turbo`，图片 `gpt-image-2`、`gpt-image-2.5-flare`、`gpt-image-2.5-sunburst`；其中 Kling v2.5 / v2.6 只支持 5/10 秒固定档位（`allowCustomDuration:false`）；Kling 参考图使用 `image` + 原始 base64，万相使用 `image` + data URL，Vidu 系列 `supportsImage:false`。中转站模型列表会变化，可用 `scripts/ai-video-model-probe.js` 重新探测后调整配置。
    - 提交前按 profile 校验，非法参数返回 400 与明确中文提示；视频支持预设档位与自定义整数时长（默认 2~30 秒，Sora/Veo 等固定档位模型可通过 `allowCustomDuration:false` 关闭），图片校验 `size`。
    - 启动后调用 `GET /v1/models` 探测实际模型：只暴露 **配置文件里声明且启用、并且中转站实际返回** 的模型（不会把中转站的文字等其他模型带进列表）；配置里 `enabled:false` 可禁用；探测失败回退配置文件里启用的模型。缓存 5 分钟。需要新增模型时在 `config/ai-video-models.json` 中增加一项。
    - **TODO/适配点**：`lib/ai-video/backend.js` 的 `buildSubmitBody` 中 Kling/Sora/Veo/万相/Seedance/Vidu 字段名（如 Sora 可能用 `seconds`/`size`）以及图生视频图片字段名/编码（由 `imageField` / `imageFormat` / `imageAsArray` 控制，并对图片类参数错误自动尝试其他常见格式）标注了 TODO；图片接口路径与同步/异步返回格式同样标注 TODO，真实联调后按中转站实际响应修改，不改业务层。

11. **前后端通信：SSE + 轮询降级**
    - 默认 `GET /api/ai-video/tasks/{id}/events`（SSE，`X-Accel-Buffering: no`，15 秒心跳），断线/不支持 EventSource 时组件自动降级为 2 秒轮询。
    - 替代：WebSocket（需要额外升级配置与心跳）、纯轮询（实时性稍差）。
    - 反向代理注意：Nginx 需 `proxy_buffering off; proxy_read_timeout 3600s;`（示例已给出）。

12. **下载与存储链路**
    - 上游返回成功且带 `video_url` 后，worker **立即**下载到临时目录 → FFmpeg 合成 → 原子移动到 `data/ai-video/videos/<taskId>.mp4` → 删除临时文件。不长期依赖上游 URL。
    - 下载前做 SSRF 校验：仅 http/https、禁止 URL 认证信息、限制端口（默认 80/443）、DNS 解析后所有地址必须为公网（拦截回环/私网/链路本地/保留/组播/IPv6 ULA 等）、逐跳校验重定向（最多 3 跳）、流式写入并限制大小与超时。
    - 下载 URL 是后端签名地址 `/api/ai-video/files/{id}?exp=...&sig=...`，签名绑定 `taskId + userId + 过期时间`（HMAC-SHA256），且仍要求登录 Cookie 与任务归属校验；支持 `&download=1` 返回 `Content-Disposition: attachment`。
    - 存储目录不通过静态服务器暴露，避免桶公开裸奔。

13. **成本账本**
    - 表 `aiv_cost_ledger`：`task_id, user_id, stage(submit|retry|poll), attempt, amount, currency, parse_status(parsed|missing|parse_failed), raw_json, created_at`。
    - 每次提交尝试记录 `submit`；可重试失败调度重试时记录 `retry`；轮询有成本字段或到达终态时记录 `poll`。
    - 字段兼容：`cost/total_cost/totalCost/amount/price/credits/credit/usage_cost/fee`，以及 `data.*`、`usage.*`、`data.usage.*`。
    - 字段缺失记 0（`missing`）；无法解析为数字记 0（`parse_failed`）并保留截断的原始响应（`raw_json`）。`aiv_tasks.cost_total` 累加已解析金额。

14. **测试策略**
    - 全部自动化测试使用 `MockBackend` + 假 FFmpeg 脚本 + 假视频下载响应，离线、不烧钱、可重复。
    - 覆盖：参数校验、状态归一化（Kling/Sora/未知）、错误分类、轮询网络异常不误杀、完整链路（创建→mock 成功→下载→FFmpeg→落盘→签名 URL）、成本账本（提交/轮询/重试/解析失败）、鉴权 401、超额 429、CSRF、SSE、SSRF、日志脱敏、前端组件纯函数。
    - **必须真实联调**：真实中转站 API Key 跑一条 5 秒 720p 的 Kling 任务，验证提交字段、状态字面量、返回的视频 URL 字段、成本字段与最终成品。脚本见 `scripts/ai-video-real-acceptance.js`。

---

## 3. 文件树（新增/修改）

```
.env.example                          # 环境变量示例（服务端）
config/ai-video-models.json           # 模型参数 profile 配置（可增删模型）
lib/ai-video/
  config.js                           # 环境变量解析与默认值
  log.js                              # 日志脱敏、prompt 指纹
  status.js                           # 状态归一化、错误分类、错误类型
  models.js                           # profile 加载/合并/参数校验
  url-guard.js                        # SSRF 防护与受限下载
  backend.js                          # 后端接口、中转站适配器、按模型注册表
  mock-backend.js                     # Mock 后端（测试/本地不烧钱）
  store.js                            # SQLite 数据层（aiv_* 表）
  ffmpeg.js                           # FFmpeg 合成 + 可选水印 + metadata
  storage.js                          # 本地对象存储 + 签名 URL
  worker.js                           # 任务状态机、重试、成本账本、后处理
  index.js                            # HTTP 路由、鉴权/CSRF、额度、SSE、下载
public/ai-video/ai-video-widget.js    # Web Component（Shadow DOM）
scripts/ai-video-real-acceptance.js   # 真实联调验收脚本
scripts/ai-video-model-probe.js       # 模型可用性探测（逐模型提交最小任务）
deploy/ai-video-install.sh            # 安装 FFmpeg/字体/环境文件/drop-in
deploy/ai-video.env.example           # 同 .env.example（说明用）
deploy/home-inventory-ai-video.conf   # systemd drop-in
deploy/nginx-ai-video.conf            # 同域反代示例（含 SSE）
test/ai-video-models.test.js
test/ai-video-status.test.js
test/ai-video-url-guard.test.js
test/ai-video-ffmpeg.test.js
test/ai-video-backend.test.js
test/ai-video-worker.test.js
test/ai-video-api.test.js
test/ai-video-widget.test.js
test/helpers/ai-video.js
server.js                             # 仅新增 /api/ai-video/* 前缀分流、启动/停止 worker
public/app.js                         # 首页「AI 视频」入口按钮（切换到 AI 创作页内视图）
package.json                          # npm test 加入 AI 视频测试
docs/ai-video/README.md               # 本文档
```

数据表（均在现有 `data/inventory.db` 内，`aiv_` 前缀）：

- `aiv_users(id, user_key, daily_limit, max_concurrent, created_at, updated_at)`
- `aiv_tasks(id, user_id, model, family, prompt, prompt_hash, prompt_length, duration, resolution, status, upstream_task_id, upstream_status_raw, progress, upstream_video_url, stored_key, stored_bytes, error_code, error_message, retryable, attempt_submit, attempt_poll, poll_errors, next_poll_at, lease_until, worker_id, created_at, updated_at, started_at, finished_at, cost_total)`
- `aiv_cost_ledger(id, task_id, user_id, stage, attempt, amount, currency, parse_status, raw_json, created_at)`
- `aiv_model_profiles(model, profile_json, updated_at)`

---

## 4. 启动与部署

### 4.1 环境要求

- Node.js ≥ 22.13（现有要求）
- FFmpeg（含 `libx264`；如需开启画面水印还需要 `drawtext` 滤镜，Debian/Ubuntu 用 `ffmpeg` 包）
- 中文字体（`fonts-noto-cjk`，仅在开启画面水印时需要）
- 可选：`ffprobe`（验收脚本检查 metadata）

### 4.2 本地启动

```bash
# 1) 生成测试环境变量（不要提交真实 Key）
cp .env.example .env
# 编辑 .env：AI_VIDEO_BACKEND=mock 可本地不烧钱演示；真实使用可留空 Key，启动后在网页「设置 → AI 设置」填写

# 2) Node 22 可直接加载 .env 启动（或手动 export）
node --no-warnings --env-file=.env server.js
```

打开 `http://localhost:3000/` 登录后，首页点击「AI 视频」进入 AI 创作页内视图。

### 4.3 systemd 部署（推荐，与现有站点一致）

```bash
cd /opt/home-inventory
git pull

# 安装 ffmpeg、fonts-noto-cjk、创建 /etc/home-inventory/ai-video.env、安装 drop-in 并重启
sudo bash deploy/ai-video-install.sh

# 查看日志与健康状态
sudo journalctl -u home-inventory -f
curl -s http://127.0.0.1:3000/api/ai-video/health
```

> 安全：`/etc/home-inventory/ai-video.env` 仅 root 可读；不要写进仓库、systemd 单元文件或前端。`AI_VIDEO_SIGN_SECRET` 留空时会自动使用现有 `data/config.json` 的会话密钥，也可单独生成。

> **推荐方式（无需编辑环境文件）**：登录网站 →「设置」→「AI 设置」，添加中转站（地址 + API Key）并给「AI 创作（视频 / 图片）」选择它，保存后立即生效，无需改环境变量或重启。安装脚本生成的 `ai-video.env` 已把地址和 Key 留空，直接按下面方式在网页填写即可。页面配置保存在 `data/ai-config.json`，优先于 `AI_VIDEO_BASE_URL` / `AI_VIDEO_API_KEY` / `AI_VIDEO_ENABLED` / `AI_VIDEO_DAILY_LIMIT` / `AI_VIDEO_MAX_CONCURRENT_TASKS`；其余 `AI_VIDEO_*`（FFmpeg、存储、超时等）仍由环境变量控制；画面水印默认关闭，需要时设置 `AI_VIDEO_WATERMARK_ENABLED=1`。点「从环境变量 / 旧配置导入」可把现有 `ai-video.env` 里的中转站和 Key 导入页面管理。视频/图片模型白名单与参数也可在「AI 设置 → AI 创作模型」里增删修改，保存到 `data/ai-video-models.json` 并立即重载（未保存时仍使用 `config/ai-video-models.json` 或 `AI_VIDEO_MODELS_FILE` 指定的文件）。

### 4.4 Nginx 反向代理

参考 `deploy/nginx-ai-video.conf`：同域把 `/api/ai-video/` 反代到 `http://127.0.0.1:3000`，并关闭缓冲支持 SSE：

```nginx
location /api/ai-video/ {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_read_timeout 3600s;
    proxy_buffering off;
    proxy_cache off;
    client_max_body_size 1m;
}
```

跨域场景（不推荐）：只允许个人网站域名，并确保 Cookie 为 `SameSite=None; Secure` 或改用 Authorization Token；当前实现默认同域，跨域需自行扩展 CORS 白名单。

---

## 5. 前端嵌入说明

### 5.1 首页页内视图（唯一入口）

登录后从首页「AI 创作」入口进入。`index.html` 已加载 `ai-video-widget.js` 并挂载 `<ai-video-studio>`，不再提供独立页面。

- **播放优化**：成品文件接口支持 HTTP Range（206 / 416 / HEAD）与私有缓存，FFmpeg 已启用 `faststart`；作品库卡片只显示静态占位，不再批量加载 `<video>`，点击后加载到结果区并滚动定位/自动播放。
- **修改此视频**：已生成视频的结果区（Kling / 万相模型）提供「修改此视频」按钮，调用 `POST /api/ai-video/tasks/{id}/frame` 用 FFmpeg 提取首帧作为参考图，自动恢复原提示词与参数，用户补充修改描述后重新生成；新视频仍可继续提取首帧修改，形成可反复迭代的链条（中转站无原生视频编辑接口，本质是首帧参考图 + 提示词修改）。

### 5.2 嵌入现有页面

在任意已登录页面的 HTML 中：

```html
<script src="/ai-video/ai-video-widget.js"></script>
<ai-video-studio api-base="/api/ai-video" history-limit="60" default-model="kling-v3"></ai-video-studio>
```

- 组件使用 Shadow DOM，内部样式不会污染全局；同时读取宿主 CSS 变量（`--primary`、`--card`、`--border`、`--muted` 等）并带默认值。
- 组件只请求同域 `/api/ai-video/*`，带 Cookie，写请求带 `X-Requested-With: ai-video`。
- 功能（重新设计后的工作台）：
  - 三个模式标签页：**文生视频 / 图生视频 / 图片生成**，只展示后端返回且适配当前模式的模型（`kind`、`requiresImage`），没有可用模型的标签自动隐藏。
  - 参考图片：点击 / 拖拽 / 粘贴截图上传，客户端预校验类型与 10MB 上限，上传中与已就绪状态清晰反馈，支持预览与移除；**文生视频和图片生成中为可选（首帧参考 / 垫图）**，图生视频模型（`requiresImage`）为必填。
  - 提示词：字数计数（超限变红）、按模式切换的灵感示例一键填充、`Ctrl / ⌘ + Enter` 快速提交。
  - 参数：视频为时长胶囊（预设 + 允许时显示“自定义”整数输入）与分辨率；图片为尺寸胶囊；随模型动态联动。
  - 结果区：排队/生成/完成状态、进度条与骨架屏、视频 `<video>` 或图片 `<img>` 预览、下载（含 AI 标识）、复用参数、失败原因与重试建议/重新提交。
  - 作品库：卡片网格展示全部视频与图片作品，支持按类型（全部 / 视频库 / 图片库）与状态（全部 / 已完成 / 进行中 / 失败）筛选，失败作品自动排到最后并弱化显示；支持「清空失败」「清空当前筛选」（带页内二次确认，仅删除已完成/失败任务，进行中任务不可删），删除同时清理已生成文件。移动端自适应多列。
  - SSE 进度（断线自动降级 2 秒轮询）。
- 事件：`ai-video-task`（创建成功）、`ai-video-done`（任务终态），均为 `bubbles: true` 的 CustomEvent，便于宿主页面监听。
- React/Vue 接入：在组件 `useEffect`/`onMounted` 中创建 `<ai-video-studio>` 元素并设置 `api-base` 属性即可；或直接放脚本标签 + 自定义元素，不需要打包。

---

## 6. API 说明

统一前缀：`/api/ai-video`。除健康检查外均需现有登录 Cookie；所有写请求（POST / PUT / DELETE 等）必须带 `X-Requested-With: ai-video`（同域 `Origin` 校验），`POST` 需要 `Content-Type: application/json`。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/ai-video/health` | 健康检查（公开）：`{ok, enabled, ready, backend, time}` |
| GET | `/api/ai-video/models` | 可用模型与参数 profile |
| POST | `/api/ai-video/uploads` | 上传参考图片（原始二进制 body，`Content-Type: image/png\|image/jpeg\|image/webp`，需 `X-Requested-With: ai-video`）→ 201 `{upload:{id,mime,ext,bytes}}`；按文件头识别真实类型，默认上限 10MB |
| POST | `/api/ai-video/tasks` | 创建任务：视频 `{model, prompt, duration, resolution, image_id?}`；图片 `{model, prompt, size}` → 201 `{task}` |
| GET | `/api/ai-video/tasks?limit=60&offset=0` | 历史任务列表（`limit` 最大 100） |
| DELETE | `/api/ai-video/tasks?kind=video|image&status=failed|succeeded` | 批量清理当前用户的终态任务（不传 `kind` 表示全部类型，不传 `status` 表示已完成+失败），同步删除成品文件与费用记录 → `{ok:true,deleted}` |
| DELETE | `/api/ai-video/tasks/{id}` | 删除单条任务及其成品文件；进行中的任务返回 `409 task_active` |
| GET | `/api/ai-video/tasks/{id}` | 查询任务 |
| GET | `/api/ai-video/tasks/{id}/events` | SSE 进度推送（`event: task`，15 秒心跳） |
| GET | `/api/ai-video/files/{id}?exp=&sig=[&download=1]` | 签名下载/预览视频（`video/mp4`）或图片（`image/png`）（需登录 + 任务归属 + 签名） |

错误响应统一 `{error, code}`；上游 HTTP 200 但业务码非 0/200 的响应会保留上游报错，其中限流/繁忙类自动重试，其余直接失败并展示原因（不再按未知异常空转）。常见状态码：`400 invalid_params`、`401 unauthorized`、`403 csrf_failed/csrf_origin/invalid_signature`、`404 not_found`、`429 quota_exceeded/concurrency_exceeded`、`503 not_configured`。

### curl 示例

```bash
# 1) 登录拿 Cookie
curl -c cookies.txt -H 'Content-Type: application/json' \
  -d '{"password":"你的登录密码"}' http://localhost:3000/api/login

# 2) 查看模型
curl -b cookies.txt http://localhost:3000/api/ai-video/models

# 3) 创建任务
curl -b cookies.txt -H 'Content-Type: application/json' -H 'X-Requested-With: ai-video' \
  -d '{"model":"kling-v3","prompt":"一只橘猫在海边看日落","duration":5,"resolution":"720p"}' \
  http://localhost:3000/api/ai-video/tasks

# 4) 查询任务（把 <id> 换成上一步返回的 task.id）
curl -b cookies.txt http://localhost:3000/api/ai-video/tasks/<id>

# 5) SSE 进度
curl -N -b cookies.txt http://localhost:3000/api/ai-video/tasks/<id>/events

# 6) 历史
curl -b cookies.txt 'http://localhost:3000/api/ai-video/tasks?limit=20'
```

任务对象字段：`id, model, family, prompt, duration, resolution, status, progress, createdAt, updatedAt, startedAt, finishedAt, retryable, error:{code,message,retryable}|null, costTotal, previewUrl?, downloadUrl?`。上游任务 ID、上游原始状态和视频 URL 不返回给前端。

---

## 7. 测试命令与预期结果

```bash
# AI 视频相关全部测试（离线 Mock，不调用真实中转站）
node --test \
  test/ai-video-models.test.js test/ai-video-status.test.js \
  test/ai-video-url-guard.test.js test/ai-video-ffmpeg.test.js \
  test/ai-video-backend.test.js test/ai-video-worker.test.js \
  test/ai-video-api.test.js test/ai-video-widget.test.js

# 完整项目测试
npm test
```

预期：AI 视频测试全部通过；`npm test` 仅保留上游既有的 `test/chat.test.js` Windows 文件权限位断言失败（与本模块无关）。

### 真实联调验收

```bash
# 先在网页「设置 → AI 设置」配置好中转站并给「AI 创作」选择它（或配置好 AI_VIDEO_API_KEY），再执行：
INVENTORY_PASSWORD='你的登录密码' AI_VIDEO_ACCEPT_BASE='http://你的站点' \
  node scripts/ai-video-real-acceptance.js
```

脚本会：登录 → 检查 `/health` 与模型列表 → 创建 `kling-v3` 5 秒 720p 任务 → 轮询到成功 → 下载签名 URL 成品 → 用 `ffprobe` 检查 metadata 中的 `ai_generated` 隐式标识（若安装）。预期输出“验收通过”。

### 模型可用性探测

中转站的 `/v1/models` 只说明模型存在，不代表上游真的可调用（例如部分 Kling 模型会返回 `FailedOperation.InnerError`）。可用探测脚本对每个配置模型提交一条最小参数的真实任务，直接判断是否可用：

```bash
cd /opt/home-inventory
# 只探测图片模型（先看将要发送的请求，不扣费）
node --no-warnings scripts/ai-video-model-probe.js --kind image --dry-run
node --no-warnings scripts/ai-video-model-probe.js --kind image
# 探测视频模型（模型多、耗时较长，可先挑几个或限制并发）
node --no-warnings scripts/ai-video-model-probe.js --kind video --concurrency 2
node --no-warnings scripts/ai-video-model-probe.js --models wan3.0-video,kling-v3
```

- 脚本直接读取 `/etc/home-inventory/ai-video.env`（不经过 shell，也不会打印 Key），直接调用中转站，不经过网站接口，不占站点额度、不写入作品库。
- 图片模型使用默认尺寸、视频模型自动取该模型支持的最小时长与最低分辨率；图生视频模型会自动附带一张 64×64 测试 PNG。
- 输出每个模型的“可用 / 不可用（附错误码与上游原文）/ 中转站未列出”，可用 `--out result.json` 保存结果；按结果把不可用模型在 `config/ai-video-models.json` 中删除或设置 `"enabled": false` 即可。
- 会真实扣费：不需要探测范围时不要直接不加参数运行（脚本也会拒绝执行）。

若中转站真实返回字段与预期不同，修改 `lib/ai-video/backend.js` 的提取候选键或 `buildSubmitBody`，在本文档记录实际字段，并补充对应解析测试。

---

## 8. 切换到官方 SDK

业务层只依赖 `VideoBackend` 接口：

```js
// lib/ai-video/backend.js
{
  name: 'kling-official',
  ready() { ... },
  async submit(request, { profile, task }) -> { upstreamTaskId, statusRaw, errorCode, errorMessage, videoUrl, progress, cost, raw },
  async poll(upstreamTaskId, { task }) -> { statusRaw, errorCode, errorMessage, videoUrl, progress, cost, raw },
  async listModels() -> string[],
}
```

切换步骤：

1. 新建 `lib/ai-video/backend-kling-official.js` 实现上述接口（字段映射成统一结构，状态仍由 `normalizeStatus` 归一化）。
2. 在 `lib/ai-video/index.js` 的 `backends` 中注册，并调整 `familyBackend`（例如 `{ kling: 'kling-official', generic: 'sanling' }`）。
3. 在 `config.js` 增加对应环境变量（Key 仍只放服务端）。
4. 补充该后端的解析单测；业务层、数据库、队列、前端、下载与 FFmpeg 都不需要改。

---

## 9. 安全与合规清单

- [x] 中转站 Key 仅服务端环境变量；前端、仓库、日志、错误响应均不包含；日志对 Bearer/sk-/长 token 脱敏，prompt 只记长度与哈希。
- [x] 前端只调用同域 `/api/ai-video/*`；`/api/ai-video/*` 是唯一入口，浏览器不直连中转站。
- [x] 所有接口（除 health）要求现有登录会话；按用户 24 小时额度与并发任务数限流，超额返回 429。
- [x] 写请求要求 `X-Requested-With: ai-video` + 同源 Origin 校验 + JSON Content-Type，配合 SameSite=Lax Cookie 防 CSRF。
- [x] 每个成功视频都经 FFmpeg 写入隐式 metadata（`comment`/`description`/`ai_generated=true`/`ai_generated_tool`，`-map_metadata -1` 先清空旧元数据，`use_metadata_tags+faststart` 写入 MP4）；画面水印默认关闭，设置 `AI_VIDEO_WATERMARK_ENABLED=1` 时才会用 `drawtext` 叠加。
- [x] 不改动现有路由、样式、登录；仅新增 `/api/ai-video/*` 分流、首页入口按钮和组件 Shadow DOM。
- [x] 上游视频下载做 SSRF 校验（协议、认证信息、端口、DNS 解析结果、逐跳重定向、大小/超时上限）。
- [x] 提供 Mock 后端与离线测试链路，避免真实烧钱。

---

## 10. 已知 TODO / 适配点

1. `lib/ai-video/backend.js` `buildSubmitBody`：Kling/Sora/Veo/万相/Seedance/Vidu 的真实字段名（如 Sora 的 `seconds`/`size`）需真实联调确认；目前发送 `model/prompt/duration/resolution`，附带参考图时按 profile 的 `imageField` / `imageFormat`（`data_url` 或 `base64`）/ `imageAsArray` 发送，若上游返回图片解码或缺字段类参数错误，会自动尝试 `image` / `images` × `data_url` / `base64` × 单值/数组等常见格式；探测脚本 `--with-image` 会输出最终生效的参考图格式。图片接口默认按 OpenAI 兼容的 `/v1/images/generations` 发送 `{model, prompt, size, n:1}` 并兼容同步 `url` / `b64_json` 返回；带参考图时按 `imageEditMode` 优先 JSON 附加 `image` 字段或 multipart `/v1/images/edits`，遇参数/路径/格式类 4xx 自动回退另一种。如中转站字段或路径不同，改 `backend.js` 中标注 TODO 的位置或配置 `imageField` / `imageEditMode`。
2. `config/ai-video-models.json` 中每个模型的时长/分辨率/尺寸是保守初始值，需按 `GET /v1/models` 与实际响应调整；模型列表只包含该文件中启用的模型，增删视频/图片模型请改这个文件。图片尺寸（如 `1280x720`）也需按模型实际支持值校正。
3. 若中转站返回 HTTP 200 但业务错误码不是 `0/200`，当前统一视为错误；若实际错误码结构不同，在 `TokenSanlingBackend.request` 调整。
4. 本地存储备份需纳入现有备份策略；多实例部署前请换共享存储与外部队列。
5. 提交超时视为结果未知、不自动重试，避免重复扣费；如中转站提供幂等键可改为安全重试。
