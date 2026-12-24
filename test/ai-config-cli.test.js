'use strict';
// 命令行迁移工具：node --test test/ai-config-cli.test.js
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createAiConfig } = require('../lib/ai-config');

const script = path.join(__dirname, '..', 'scripts', 'ai-config.js');
const tmp = t => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'home-ai-cli-')); t.after(() => fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })); return d; };
const run = (dataDir, args) => spawnSync(process.execPath, [script, ...args], { env: { ...process.env, INVENTORY_DATA: dataDir }, encoding: 'utf8' });

test('命令行导出 / 导入：支持含密钥与不含密钥两种，show 不输出密钥', t => {
  const a = tmp(t), b = tmp(t), plainDir = tmp(t);
  const cfg = createAiConfig({ dataDir: a });
  cfg.save({
    relays: [{ id: 'main', name: '主站', baseUrl: 'https://relay.example.com', apiKey: 'sk-cli-secret' }],
    services: { receipt: { mode: 'relay', relayId: 'main', model: 'vision', format: 'openai' } },
  });
  const out = path.join(a, 'backup.json');
  let r = run(a, ['export', '--with-secrets', '--out', out]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(fs.readFileSync(out, 'utf8')).aiConfig.relays[0].apiKey, 'sk-cli-secret');

  r = run(b, ['import', out]);
  assert.equal(r.status, 0, r.stderr);
  const view = createAiConfig({ dataDir: b }).publicView();
  assert.equal(view.relays[0].hasKey, true);
  assert.equal(view.services.receipt.model, 'vision');

  r = run(a, ['export']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.includes('sk-cli-secret'), false);
  const plainFile = path.join(plainDir, 'plain.json');
  fs.writeFileSync(plainFile, r.stdout);
  r = run(plainDir, ['import', plainFile]);
  assert.equal(r.status, 0, r.stderr);

  r = run(b, ['show']);
  assert.equal(r.status, 0, r.stderr);
  const shown = JSON.parse(r.stdout);
  assert.equal(shown.relays[0].hasKey, true);
  assert.equal(r.stdout.includes('sk-cli-secret'), false);

  r = run(a, ['import', 'missing-file.json']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /ENOENT|失败/);
});

test('命令行 import-env 把环境变量里的中转站导入页面管理', t => {
  const dir = tmp(t);
  const r = run(dir, ['import-env']);
  assert.equal(r.status, 0, r.stderr);
  const envBackup = process.env.RECEIPT_API_URL;
  try {
    process.env.RECEIPT_API_URL = 'https://ignored.example.com/v1/chat/completions';
    // 子进程通过 env 传入
    const r2 = spawnSync(process.execPath, [script, 'import-env'], {
      env: { ...process.env, INVENTORY_DATA: dir, RECEIPT_API_URL: 'https://cli-env.example.com/v1/chat/completions', RECEIPT_API_KEY: 'sk-cli-env', RECEIPT_MODEL: 'env-model' },
      encoding: 'utf8',
    });
    assert.equal(r2.status, 0, r2.stderr);
    assert.equal(r2.stdout.includes('sk-cli-env'), false);
    const view = JSON.parse(r2.stdout);
    assert.equal(view.relays[0].baseUrl, 'https://cli-env.example.com');
    assert.equal(view.relays[0].hasKey, true);
    assert.equal(view.services.receipt.mode, 'relay');
    assert.equal(view.services.receipt.model, 'env-model');
  } finally {
    if (envBackup === undefined) delete process.env.RECEIPT_API_URL; else process.env.RECEIPT_API_URL = envBackup;
  }
});
