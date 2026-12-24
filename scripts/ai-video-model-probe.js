#!/usr/bin/env node
'use strict';
// 模型可用性探测脚本：直接调用中转站，对已配置且启用的模型各提交一条最小参数的真实任务，
// 判断哪些模型真正可用（会产生真实费用，请按需选择范围）。
// 用法（在服务器上执行，默认读取 /etc/home-inventory/ai-video.env）：
//   node --no-warnings scripts/ai-video-model-probe.js --kind image
//   node --no-warnings scripts/ai-video-model-probe.js --kind video
//   node --no-warnings scripts/ai-video-model-probe.js --models gpt-image-2,wan3.0-video
// 可选参数：
//   --kind image|video|all   只探测某类模型
//   --models a,b,c           只探测指定模型 ID（可与 --kind 同时使用）
//   --size 1024x1024         图片模型指定尺寸（默认用模型默认尺寸）
//   --duration 3 --resolution 480p   视频模型指定时长/分辨率（默认取该模型支持的最小值）
//   --timeout-ms 600000      单个任务等待上限
//   --interval-ms 5000       轮询间隔
//   --concurrency 2          同时探测的任务数
//   --env /path/to/env       指定环境变量文件
//   --limit N                最多探测 N 个模型
//   --include-unlisted       连 /v1/models 未返回的配置模型也发起任务
//   --with-image             给可选参考图的视频模型也附带一张 512x512 参考图（验证图生视频/首帧修改链路）
//   --image-url URL          使用指定的公网图片 URL 作为参考图（验证要求图片 URL 的模型）
//   --dry-run                只打印将要发送的探测请求，不实际提交
//   --out result.json        把结果写入 JSON 文件
// 脚本不会输出 API Key，也不接触本站数据库与网站接口。
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { resolveConfig } = require('../lib/ai-video/config.js');
const { loadModelConfig } = require('../lib/ai-video/models.js');
const { TokenSanlingBackend } = require('../lib/ai-video/backend.js');
const { normalizeStatus, classifyError } = require('../lib/ai-video/status.js');
const { crc32 } = require('../lib/ai-video/ffmpeg.js');

const PROBE_PROMPTS = {
  image: 'A single red apple on a wooden table, soft studio lighting, simple background',
  video: 'A red ball rolling slowly across a white table, simple studio lighting',
};
const DEFAULT_ENV_FILE = '/etc/home-inventory/ai-video.env';

function parseEnvFile(text) {
  const out = {};
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('export ')) line = line.slice(7).trim();
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

function lowestResolution(list) {
  const items = (list || []).map(v => String(v || '').trim()).filter(Boolean);
  if (!items.length) return '';
  const score = v => {
    const m = v.match(/\d+/);
    return m ? Number(m[0]) : Number.MAX_SAFE_INTEGER;
  };
  return items.slice().sort((a, b) => score(a) - score(b))[0];
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

// 生成一张纯色 PNG 作为图生视频模型的参考图（data URL），与前端上传后的发送格式一致。
// --with-image 时使用 512x512，避免 Kling 等模型因图片尺寸过小拒绝。
function makePngDataUrl(size = 64) {
  const w = size;
  const h = size;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const row = Buffer.alloc(1 + w * 3);
  for (let x = 0; x < w; x++) {
    row[1 + x * 3] = 220;
    row[2 + x * 3] = 48;
    row[3 + x * 3] = 48;
  }
  const raw = Buffer.concat(Array.from({ length: h }, () => row));
  const idat = zlib.deflateSync(raw);
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  return 'data:image/png;base64,' + png.toString('base64');
}

function pickProbeParams(profile, opts = {}) {
  const kind = profile.kind === 'image' ? 'image' : 'video';
  const prompt = opts.prompt || PROBE_PROMPTS[kind];
  if (kind === 'image') {
    const sizes = profile.sizes || [];
    const wanted = opts.size && sizes.includes(opts.size) ? opts.size : '';
    return {
      model: profile.id,
      prompt,
      size: wanted || profile.defaultSize || sizes[0] || '1024x1024',
    };
  }
  const durations = profile.durations || [];
  const duration = opts.duration && durations.includes(Number(opts.duration))
    ? Number(opts.duration)
    : (durations.length ? Math.min(...durations.map(Number)) : (profile.defaultDuration || 5));
  const resolutions = profile.resolutions || [];
  const resolution = opts.resolution && resolutions.includes(opts.resolution)
    ? opts.resolution
    : (lowestResolution(resolutions) || profile.defaultResolution || '720p');
  const request = { model: profile.id, prompt, duration, resolution };
  if (profile.supportsImage !== false && (opts.imageUrl || profile.requiresImage || opts.withImage)) {
    request.imageDataUrl = opts.imageUrl || makePngDataUrl(opts.withImage ? 512 : 64);
  }
  return request;
}

function groupProbeResults(results) {
  const out = { usable: [], failed: [], unlisted: [] };
  for (const r of results || []) {
    if (!r) continue;
    if (r.status === 'usable') out.usable.push(r);
    else if (r.status === 'unlisted') out.unlisted.push(r);
    else out.failed.push(r);
  }
  return out;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const run = async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await worker(items[i], i);
    }
  };
  const n = Math.max(1, Math.min(Number(limit) || 1, items.length || 1));
  await Promise.all(Array.from({ length: n }, run));
  return results;
}

function describeError(classified, err) {
  const msg = classified && classified.message ? classified.message : '未知错误';
  const raw = err && err.message ? String(err.message) : '';
  if (!raw || raw === msg) return msg;
  return msg + '：' + raw.slice(0, 200);
}

async function probeModel(backend, profile, config, opts = {}) {
  const kind = profile.kind === 'image' ? 'image' : 'video';
  const request = pickProbeParams(profile, opts);
  const timeoutMs = Number(opts.timeoutMs) || (kind === 'image'
    ? Math.max(180000, (config.imageTimeoutMs || 180000) + 30000)
    : 6 * 60 * 1000);
  const intervalMs = Number(opts.intervalMs) || config.pollIntervalMs || 5000;
  const started = Date.now();
  const elapsed = () => Date.now() - started;
  let imageVariant = '';
  const ok = () => {
    const out = { model: profile.id, kind, status: 'usable', ms: elapsed() };
    if (imageVariant) out.imageVariant = imageVariant;
    return out;
  };
  const failed = (code, message) => ({ model: profile.id, kind, status: 'failed', code: code || 'upstream_failed', message: message || '上游返回失败', ms: elapsed() });
  if ((opts.withImage || opts.imageUrl) && profile.supportsImage === false) {
    return failed('image_not_supported', '该模型配置为不支持参考图（未提交任务）');
  }

  let res;
  try {
    res = await backend.submit(request, { profile });
    if (res && res.imageVariant) imageVariant = res.imageVariant;
  } catch (err) {
    const c = classifyError(err, { phase: 'submit' });
    return failed(c.code, describeError(c, err));
  }

  const norm = normalizeStatus(res.statusRaw, res.errorCode || res.errorMessage);
  if (kind === 'image') {
    if (res.imageUrl || res.imageB64) return ok();
    if (norm.state === 'failed') return failed(norm.errorCode || res.errorCode || 'upstream_failed', res.errorMessage || res.errorCode || '上游返回失败');
    if (norm.state === 'succeeded') return failed('invalid_response', '上游返回成功但没有图片数据');
  } else {
    if (norm.state === 'failed') return failed(norm.errorCode || 'upstream_failed', res.errorMessage || res.errorCode || '上游返回失败');
    if (res.videoUrl) return ok();
  }
  if (!res.upstreamTaskId) return failed('invalid_response', '上游未返回任务 ID，也没有直接结果');

  let lastStatus = norm.raw || norm.state || '';
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(intervalMs);
    let p;
    try {
      p = await backend.poll(res.upstreamTaskId, { profile });
    } catch (err) {
      const c = classifyError(err, { phase: 'poll' });
      lastStatus = c.code || 'poll_error';
      continue;
    }
    const n = normalizeStatus(p.statusRaw, p.errorCode || p.errorMessage);
    lastStatus = n.raw || n.state || lastStatus;
    if (n.state === 'failed') return failed(n.errorCode || p.errorCode || 'upstream_failed', p.errorMessage || p.errorCode || '上游返回失败');
    if (kind === 'image') {
      if (p.imageUrl || p.imageB64) return ok();
      if (n.state === 'succeeded') return failed('invalid_response', '上游返回成功但没有图片数据');
    } else {
      if (p.videoUrl) return ok();
      if (n.state === 'succeeded') return failed('invalid_response', '状态成功但未返回视频地址');
    }
  }
  return failed('probe_timeout', '探测超时（' + Math.round(timeoutMs / 1000) + ' 秒），上游最后状态：' + (lastStatus || '未知'));
}

function parseArgs(argv) {
  const args = {
    kind: '', models: [], size: '', duration: 0, resolution: '', prompt: '',
    timeoutMs: 0, intervalMs: 0, concurrency: 2, limit: 0,
    envFile: '', out: '', includeUnlisted: false, dryRun: false, withImage: false, imageUrl: '',
  };
  const list = argv.slice();
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    const nextValue = () => (i + 1 < list.length ? list[++i] : '');
    if (a === '--kind') args.kind = String(nextValue()).trim().toLowerCase();
    else if (a === '--models') args.models.push(...String(nextValue()).split(',').map(s => s.trim()).filter(Boolean));
    else if (a === '--size') args.size = String(nextValue()).trim();
    else if (a === '--duration') args.duration = Number(nextValue()) || 0;
    else if (a === '--resolution') args.resolution = String(nextValue()).trim();
    else if (a === '--prompt') args.prompt = String(nextValue());
    else if (a === '--timeout-ms') args.timeoutMs = Number(nextValue()) || 0;
    else if (a === '--interval-ms') args.intervalMs = Number(nextValue()) || 0;
    else if (a === '--concurrency') args.concurrency = Number(nextValue()) || 2;
    else if (a === '--limit') args.limit = Number(nextValue()) || 0;
    else if (a === '--env') args.envFile = String(nextValue()).trim();
    else if (a === '--out') args.out = String(nextValue()).trim();
    else if (a === '--include-unlisted') args.includeUnlisted = true;
    else if (a === '--with-image') args.withImage = true;
    else if (a === '--image-url') args.imageUrl = String(nextValue()).trim();
    else if (a === '--dry-run') args.dryRun = true;
    else if (a === '--help' || a === '-h') args.help = true;
    else throw new Error('未知参数：' + a);
  }
  return args;
}

function printUsage() {
  console.log('用法：node --no-warnings scripts/ai-video-model-probe.js --kind image|video|all');
  console.log('      node --no-warnings scripts/ai-video-model-probe.js --models id1,id2');
  console.log('可选：--dry-run --size 1024x1024 --duration 3 --resolution 480p --concurrency 2 --timeout-ms 600000 --with-image --image-url URL --out result.json --env /path/to/env');
  console.log('说明：会提交真实任务并产生费用；不指定 --kind 或 --models 不会执行。');
}

function loadEnv(envFile) {
  const file = envFile || process.env.AI_VIDEO_ENV_FILE || DEFAULT_ENV_FILE;
  let fileEnv = {};
  try {
    fileEnv = parseEnvFile(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if (envFile) throw new Error('无法读取环境变量文件：' + file);
  }
  const merged = Object.assign({}, fileEnv);
  for (const k of Object.keys(process.env)) {
    if (k.startsWith('AI_VIDEO_') || k === 'INVENTORY_DATA') merged[k] = process.env[k];
  }
  return merged;
}

function progressLine(r) {
  const secs = ((r.ms || 0) / 1000).toFixed(1) + 's';
  if (r.status === 'usable') return '✔ 可用    ' + r.model + '  (' + secs + ')';
  if (r.status === 'unlisted') return '– 未列出  ' + r.model + '（/v1/models 未返回）';
  return '✘ 不可用  ' + r.model + '  [' + r.code + '] ' + r.message + '  (' + secs + ')';
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { printUsage(); return; }
  if (!args.kind && !args.models.length) {
    printUsage();
    throw new Error('为避免误扣费，请用 --kind 或 --models 指定要探测的模型');
  }
  if (args.kind && !['image', 'video', 'all'].includes(args.kind)) {
    throw new Error('--kind 只能是 image、video 或 all');
  }
  const env = loadEnv(args.envFile);
  const config = resolveConfig(env, { sessionSecret: 'probe-only', dataDir: env.INVENTORY_DATA || path.join(__dirname, '..', 'data') });
  if (!config.apiKey) throw new Error('缺少 AI_VIDEO_API_KEY，请确认环境变量文件（默认 ' + DEFAULT_ENV_FILE + '）');

  const backend = new TokenSanlingBackend({
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
    timeoutMs: config.timeoutMs,
    imageTimeoutMs: config.imageTimeoutMs,
    log: msg => console.error('  ' + msg),
  });

  let relayIds = null;
  try {
    const ids = await backend.listModels();
    relayIds = Array.isArray(ids) && ids.length ? new Set(ids) : null;
    if (!relayIds) console.warn('提示：/v1/models 返回为空，将直接测试配置的模型');
  } catch (e) {
    console.warn('提示：无法获取 /v1/models（' + (e && e.message || e) + '），将直接测试配置的模型');
  }

  const modelConfig = loadModelConfig(config.modelsFile);
  const enabled = [...modelConfig.models.values()].filter(p => p.enabled !== false);
  const kindFilter = args.kind === 'all' ? '' : args.kind;
  const wantedIds = args.models.length ? new Set(args.models) : null;
  if (wantedIds) {
    const known = new Set(enabled.map(p => p.id));
    const unknown = [...wantedIds].filter(id => !known.has(id));
    if (unknown.length) console.warn('提示：以下模型不在启用配置中，已跳过：' + unknown.join(', '));
  }
  let selected = enabled.filter(p => {
    const kind = p.kind === 'image' ? 'image' : 'video';
    if (kindFilter && kind !== kindFilter) return false;
    if (wantedIds && !wantedIds.has(p.id)) return false;
    return true;
  });
  if (args.limit > 0) selected = selected.slice(0, args.limit);
  if (!selected.length) {
    console.log('没有匹配的模型。可探测的模型：' + enabled.map(p => p.id + '(' + (p.kind === 'image' ? 'image' : 'video') + ')').join(', '));
    return;
  }

  const unlisted = [];
  const toProbe = [];
  for (const p of selected) {
    if (relayIds && !relayIds.has(p.id) && !args.includeUnlisted) unlisted.push(p);
    else toProbe.push(p);
  }

  if (args.dryRun) {
    console.log('探测范围（dry-run，不实际提交）：');
    for (const p of selected) {
      const req = pickProbeParams(p, args);
      const shown = Object.assign({}, req);
      if (shown.imageDataUrl) shown.imageDataUrl = /^https?:\/\//.test(shown.imageDataUrl) ? shown.imageDataUrl : '<PNG data URL>';
      const listed = relayIds ? (relayIds.has(p.id) ? '中转站已列出' : '中转站未列出') : '中转站清单未知';
      console.log('  - ' + p.id + ' [' + (p.kind === 'image' ? 'image' : 'video') + '] ' + listed + '  ' + JSON.stringify(shown));
    }
    return;
  }

  const startedAt = Date.now();
  console.log('开始探测 ' + toProbe.length + ' 个模型（并发 ' + args.concurrency + '）…');
  const probed = await mapLimit(toProbe, args.concurrency, async (profile) => {
    const r = await probeModel(backend, profile, config, args);
    console.log(progressLine(r));
    return r;
  });

  const unlistedResults = unlisted.map(p => ({
    model: p.id,
    kind: p.kind === 'image' ? 'image' : 'video',
    status: 'unlisted',
    code: 'not_listed',
    message: '/v1/models 未返回该模型',
  }));
  const results = selected.map(p => {
    return probed.find(r => r.model === p.id) || unlistedResults.find(r => r.model === p.id);
  }).filter(Boolean);

  const grouped = groupProbeResults(results);
  console.log('\n===== 探测汇总（用时 ' + ((Date.now() - startedAt) / 1000).toFixed(0) + 's）=====');
  console.log('可用（' + grouped.usable.length + '）：' + (grouped.usable.map(r => r.model).join(', ') || '无'));
  for (const r of grouped.usable) {
    if (r.imageVariant) console.log('  - ' + r.model + ' 参考图格式：' + r.imageVariant);
  }
  console.log('不可用（' + grouped.failed.length + '）：' + (grouped.failed.map(r => r.model).join(', ') || '无'));
  for (const r of grouped.failed) console.log('  - ' + r.model + ' [' + r.code + '] ' + r.message);
  if (grouped.unlisted.length) console.log('中转站未列出（' + grouped.unlisted.length + '）：' + grouped.unlisted.map(r => r.model).join(', '));

  if (args.out) {
    fs.writeFileSync(args.out, JSON.stringify({ at: new Date().toISOString(), results }, null, 2));
    console.log('结果已写入：' + args.out);
  }
}

module.exports = {
  PROBE_PROMPTS, parseEnvFile, lowestResolution, makePngDataUrl, pickProbeParams,
  groupProbeResults, probeModel, parseArgs, progressLine,
};

if (require.main === module) {
  main().catch(err => {
    console.error('✘ ' + ((err && err.message) || err));
    process.exit(1);
  });
}
