#!/usr/bin/env node
'use strict';
// 统一 AI 配置的命令行工具：查看 / 导出 / 导入 / 从环境变量导入。
// 用法：
//   node scripts/ai-config.js show
//   node scripts/ai-config.js export [--with-secrets] [--out ai-config.json]
//   node scripts/ai-config.js import ai-config.json
//   node scripts/ai-config.js import-env
const fs = require('node:fs');
const path = require('node:path');
const { createAiConfig, AiConfigError } = require('../lib/ai-config');

function usage() {
  console.log(`用法：
  node scripts/ai-config.js show                         查看当前 AI 设置（不显示密钥）
  node scripts/ai-config.js export [--with-secrets] [--out 文件]
                                                          导出 AI 设置；--with-secrets 会包含密钥，请妥善保管
  node scripts/ai-config.js import <文件>                 导入之前导出的 AI 设置
  node scripts/ai-config.js import-env                    把当前环境变量 / 旧 config.json 里的 AI 配置导入页面管理

数据目录：INVENTORY_DATA，默认是仓库下的 data/。
命令行修改文件后需要重启服务；在网页「设置 → AI 设置」里修改会立即生效。`);
}

const args = process.argv.slice(2);
const cmd = args[0];
if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') { usage(); process.exit(0); }

const dataDir = process.env.INVENTORY_DATA || path.join(__dirname, '..', 'data');
const log = msg => console.error(msg);

function loadLegacy() {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch { return {}; }
}

try {
  const cfg = createAiConfig({ dataDir, log });
  if (cmd === 'show') {
    console.log(JSON.stringify(cfg.publicView(), null, 2));
  } else if (cmd === 'export') {
    const withSecrets = args.includes('--with-secrets');
    const outIndex = args.indexOf('--out');
    const outFile = outIndex >= 0 ? args[outIndex + 1] : '';
    if (outIndex >= 0 && !outFile) throw new AiConfigError('--out 后面需要文件路径');
    const text = JSON.stringify(cfg.exportBundle({ includeSecrets: withSecrets }), null, 2) + '\n';
    if (withSecrets) log('注意：导出的文件包含 API Key 等密钥，请只保存在可信位置，不要提交到仓库或发给别人。');
    if (outFile) {
      fs.writeFileSync(outFile, text, { mode: withSecrets ? 0o600 : 0o644 });
      log('已导出到 ' + outFile + (withSecrets ? '（含密钥）' : '（不含密钥）'));
    } else {
      process.stdout.write(text);
    }
  } else if (cmd === 'import') {
    const file = args[1];
    if (!file) throw new AiConfigError('请指定要导入的文件');
    let bundle;
    try { bundle = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
    catch { throw new AiConfigError('导入文件不是合法的 JSON'); }
    const view = cfg.importBundle(bundle);
    log(`已导入：${view.relays.length} 个中转站，${Object.keys(view.services).length} 项服务。重启服务后生效。`);
  } else if (cmd === 'import-env') {
    const legacy = loadLegacy();
    const view = cfg.importFromEnv({ legacy, env: process.env, sessionSecret: legacy.secret || process.env.AI_VIDEO_SIGN_SECRET || '' });
    console.log(JSON.stringify(view, null, 2));
    log('已从环境变量 / 旧配置导入。重启服务后生效。');
  } else {
    usage();
    process.exitCode = 1;
  }
} catch (e) {
  if (e instanceof AiConfigError) { console.error('失败：' + e.message); process.exitCode = 1; }
  else throw e;
}
