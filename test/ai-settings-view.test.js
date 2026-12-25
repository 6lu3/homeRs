'use strict';
// AI 设置独立页面、脚本与模型管理回归测试：node --test test/ai-settings-view.test.js
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const root = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');

test('AI 设置是独立页面：设置页有入口，页面内含中转站/服务与模型管理两个标签', () => {
  const html = read('public/index.html');
  assert.match(html, /id="open-ai-settings"/);
  assert.match(html, /id="view-ai-settings"/);
  assert.match(html, /id="ai-settings-back"/);
  assert.match(html, /data-ai-tab="services"/);
  assert.match(html, /data-ai-tab="models"/);
  assert.match(html, /id="ai-settings"/);
  assert.match(html, /id="ai-models"/);
  assert.match(html, /<link rel="stylesheet" href="\/ai-settings\.css">/);
  assert.match(html, /<script src="\/ai-settings\.js"><\/script>\s*<script src="\/ai-models\.js"><\/script>\s*<script src="\/app\.js"><\/script>/);
  // 设置页不再内嵌 AI 设置内容，只保留入口
  const settings = html.slice(html.indexOf('id="view-settings"'));
  const settingsSection = settings.slice(0, settings.indexOf('</section>'));
  assert.equal(settingsSection.includes('id="ai-settings"'), false);
  assert.equal(settingsSection.includes('id="ai-models"'), false);
  const app = read('public/app.js');
  assert.match(app, /AiSettings\.create\(\$\('#ai-settings'\)/);
  assert.match(app, /AiModels\.create\(\$\('#ai-models'\)/);
  assert.match(app, /view === 'ai-settings'[\s\S]*?showAiSettingsTab\(/);
  assert.match(app, /open-ai-settings[\s\S]*?switchView\('ai-settings'\)/);
  assert.match(app, /ai-settings-back[\s\S]*?switchView\('settings'\)/);
  assert.equal((spawnSync(process.execPath, ['--check', path.join(root, 'public/ai-settings.js')])).status, 0);
  assert.equal((spawnSync(process.execPath, ['--check', path.join(root, 'public/ai-models.js')])).status, 0);
});

test('AI 设置脚本：不渲染密钥值，覆盖全部服务与导入入口', () => {
  const src = read('public/ai-settings.js');
  for (const marker of [
    "'/api/ai-config'", "'/api/ai-config/import-env'", 'data-field="apiKey"', 'value=""',
    '已保存，留空表示不修改', '只保存在服务器，不会显示在网页', 'clearKey',
    "name: 'chat'", "name: 'video'", "name: 'receipt'", "name: 'asr'", "name: 'report'", "name: 'translate'",
    '热点翻译', '沿用 AI 问答 / 周报整理（默认）', "'/api/daily-hot/translate/status'",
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

test('AI 创作模型管理脚本：读写模型配置、支持增删排序与恢复默认', () => {
  const src = read('public/ai-models.js');
  for (const marker of [
    "'/api/ai-config/video-models'", "'/api/ai-config/video-models/reset'",
    'data-act="add-video"', 'data-act="add-image"', 'data-act="save-models"', 'data-act="reset-models"',
    'data-act="delete-model"', 'data-act="move-up"', 'data-act="move-down"',
    'data-field="enabled"', 'data-field="supportsImage"', 'data-field="requiresImage"',
    'durationsText', 'resolutionsText', 'sizesText', 'imageEditMode',
    '恢复默认模型配置', 'const esc =', 'esc(m.id)', 'AiModels',
  ]) assert.equal(src.includes(marker), true, '缺少：' + marker);
  // 模型管理不涉及密钥输入
  assert.equal(src.includes('apiKey'), false);
  // 新模型默认值来自服务端返回的 defaults
  assert.match(src, /defaults/);
});
