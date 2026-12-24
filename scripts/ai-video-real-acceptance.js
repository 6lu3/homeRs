#!/usr/bin/env node
'use strict';
// 真实联调验收脚本：通过已部署的站点 API 跑一条真实 Kling 任务（默认 5 秒 720p）。
// 用法：
//   INVENTORY_PASSWORD=你的登录密码 AI_VIDEO_ACCEPT_BASE=http://127.0.0.1:3000 \
//   node scripts/ai-video-real-acceptance.js
// 可选环境变量：
//   AI_VIDEO_ACCEPT_MODEL=kling-v3  AI_VIDEO_ACCEPT_PROMPT=...  AI_VIDEO_ACCEPT_TIMEOUT_MS=900000
//   AI_VIDEO_ACCEPT_OUT=ai-video-acceptance.mp4
// 脚本只和本站后端通信，不接触中转站 Key。
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const BASE = (process.env.AI_VIDEO_ACCEPT_BASE || 'http://127.0.0.1:3000').replace(/\/+$/, '');
const PASSWORD = process.env.INVENTORY_PASSWORD || '';
const MODEL = process.env.AI_VIDEO_ACCEPT_MODEL || 'kling-v3';
const PROMPT = process.env.AI_VIDEO_ACCEPT_PROMPT || '一只橘猫在海边看日落，电影感镜头，暖色调';
const TIMEOUT_MS = Number(process.env.AI_VIDEO_ACCEPT_TIMEOUT_MS || 15 * 60 * 1000);
const OUT = process.env.AI_VIDEO_ACCEPT_OUT || path.join(process.cwd(), 'ai-video-acceptance.mp4');
const DURATION = 5;
const RESOLUTION = '720p';
const sleep = ms => new Promise(r => setTimeout(r, ms));

function fail(msg) { console.error('✘ ' + msg); process.exit(1); }
function ok(msg) { console.log('✔ ' + msg); }

(async () => {
  if (!PASSWORD) fail('请设置 INVENTORY_PASSWORD 环境变量（本站登录密码）');

  // 1. 登录拿会话 Cookie
  let res = await fetch(BASE + '/api/login', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: PASSWORD }),
  });
  if (!res.ok) fail(`登录失败（HTTP ${res.status}）`);
  const cookie = (res.headers.get('set-cookie') || '').split(';')[0];
  if (!cookie) fail('登录响应没有 Set-Cookie');
  ok('登录成功');

  // 2. 健康检查与模型列表
  res = await fetch(BASE + '/api/ai-video/health');
  const health = await res.json();
  if (!res.ok || !health.ready) fail(`AI 视频服务未就绪：${JSON.stringify(health)}`);
  ok(`健康检查通过（backend=${health.backend}）`);

  res = await fetch(BASE + '/api/ai-video/models', { headers: { cookie } });
  const modelsData = await res.json();
  if (!res.ok) fail(`获取模型列表失败：${JSON.stringify(modelsData)}`);
  const profile = (modelsData.models || []).find(m => m.id === MODEL);
  if (!profile) fail(`模型 ${MODEL} 不在可用列表中：${(modelsData.models || []).map(m => m.id).join(', ')}`);
  if (!profile.durations.includes(DURATION) || !profile.resolutions.includes(RESOLUTION)) {
    fail(`模型 ${MODEL} 不支持 ${DURATION} 秒 / ${RESOLUTION}：${JSON.stringify(profile)}`);
  }
  ok(`模型 ${MODEL} 可用（${DURATION} 秒 / ${RESOLUTION}）`);

  // 3. 创建任务
  res = await fetch(BASE + '/api/ai-video/tasks', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', 'x-requested-with': 'ai-video' },
    body: JSON.stringify({ model: MODEL, prompt: PROMPT, duration: DURATION, resolution: RESOLUTION }),
  });
  const created = await res.json();
  if (res.status !== 201) fail(`创建任务失败（HTTP ${res.status}）：${JSON.stringify(created)}`);
  const id = created.task.id;
  ok(`任务已创建：${id}`);

  // 4. 轮询直到终态
  const deadline = Date.now() + TIMEOUT_MS;
  let task = created.task;
  let last = '';
  while (Date.now() < deadline) {
    if (task.status !== last) {
      console.log(`  [${new Date().toISOString()}] status=${task.status} progress=${task.progress ?? '-'}`);
      last = task.status;
    }
    if (task.status === 'succeeded') break;
    if (task.status === 'failed') {
      fail(`任务失败：${JSON.stringify(task.error)}`);
    }
    await sleep(5000);
    res = await fetch(BASE + `/api/ai-video/tasks/${id}`, { headers: { cookie } });
    const data = await res.json();
    if (!res.ok) fail(`查询任务失败（HTTP ${res.status}）：${JSON.stringify(data)}`);
    task = data.task;
  }
  if (task.status !== 'succeeded') fail('等待任务超时');
  if (!task.downloadUrl) fail('任务成功但没有返回下载地址');
  ok('轮询成功，已返回签名下载地址');

  // 5. 下载成品并校验
  res = await fetch(BASE + task.downloadUrl, { headers: { cookie } });
  if (!res.ok) fail(`下载成品失败（HTTP ${res.status}）`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 1024) fail(`下载文件过小（${buf.length} 字节）`);
  fs.writeFileSync(OUT, buf);
  ok(`已下载 ${OUT}（${buf.length} 字节）`);

  // 6. 若有 ffprobe，检查隐式 metadata 标识
  const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format_tags', '-of', 'json', OUT], { encoding: 'utf8' });
  if (probe.status === 0) {
    let tags = {};
    try { tags = (JSON.parse(probe.stdout).format || {}).tags || {}; } catch { /* 忽略 */ }
    const flat = JSON.stringify(tags).toLowerCase();
    if (!flat.includes('ai_generated') && !flat.includes('ai 生成') && !flat.includes('ai生成')) {
      fail(`ffprobe 未找到 AI 隐式标识：${JSON.stringify(tags)}`);
    }
    ok(`ffprobe 已确认隐式标识：${JSON.stringify(tags)}`);
  } else {
    console.log('（未安装 ffprobe，跳过 metadata 检查；默认不添加画面水印，如需开启可设置 AI_VIDEO_WATERMARK_ENABLED=1）');
  }

  console.log('\n验收通过：');
  console.log(`  任务 ID：${id}`);
  console.log(`  预览地址：${BASE}${task.previewUrl}`);
  console.log(`  下载地址：${BASE}${task.downloadUrl}`);
  console.log(`  本地文件：${OUT}`);
})().catch(e => fail(e && e.stack ? e.stack : String(e)));
