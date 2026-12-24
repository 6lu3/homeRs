'use strict';
// 设置页 AI 设置入口与脚本回归测试：node --test test/ai-settings-view.test.js
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const root = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');

test('设置页包含 AI 设置区块并加载脚本与样式', () => {
  const html = read('public/index.html');
  assert.match(html, /<h3>AI 设置<\/h3>/);
  assert.match(html, /id="ai-settings"/);
  assert.match(html, /<link rel="stylesheet" href="\/ai-settings\.css">/);
  assert.match(html, /<script src="\/ai-settings\.js"><\/script>\s*<script src="\/app\.js"><\/script>/);
  const app = read('public/app.js');
  assert.match(app, /AiSettings\.create\(\$\('#ai-settings'\)/);
  assert.match(app, /view === 'settings'[\s\S]*?aiSettings\.load\(\)/);
  assert.equal((spawnSync(process.execPath, ['--check', path.join(root, 'public/ai-settings.js')])).status, 0);
});

test('AI 设置脚本：不渲染密钥值，覆盖全部服务与导入入口', () => {
  const src = read('public/ai-settings.js');
  for (const marker of [
    "'/api/ai-config'", "'/api/ai-config/import-env'", 'data-field="apiKey"', 'value=""',
    '已保存，留空表示不修改', '只保存在服务器，不会显示在网页', 'clearKey',
    "name: 'chat'", "name: 'video'", "name: 'receipt'", "name: 'asr'", "name: 'report'",
    '沿用环境变量 / 旧配置', '沿用小票识别的配置', '关闭（不使用）',
    'const esc =', 'esc(r.baseUrl)', 'esc(s.model)',
    "'/api/ai-config/models'", 'data-act="fetch-models"', '获取模型', 'modelPick',
    '从列表选择', '请先在上方选择要使用的中转站',
  ]) assert.equal(src.includes(marker), true, '缺少：' + marker);
  // 密钥输入框初始值必须为空，不能把服务器密钥写回页面
  assert.equal(/data-field="apiKey"[^>]*value="[^"]/.test(src), false);
  // 服务状态请求带上超时，避免中转站不可达时设置页长时间卡住
  assert.match(src, /AbortSignal\.timeout\(4000\)/);
});
