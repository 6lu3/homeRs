'use strict';
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { resolveConfig, createChatService } = require('../lib/chat');

const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(CHAT_|REPORT_|RECEIPT_)/.test(key)));
const connect = async server => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
};
const readJson = async req => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks));
};
const sse = (res, records) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const line = record => 'data: ' + (typeof record === 'string' ? record : JSON.stringify(record));
  const payload = Buffer.from(records.map(line).join('\r\n\r\n') + '\r\n\r\n');
  // 每字节发送，覆盖 UTF-8 字符与事件都跨读取边界。
  for (const byte of payload) res.write(Buffer.from([byte]));
  res.end();
};
const question = { model: 'chat', messages: [{ role: 'user', content: '你好' }] };
const last = arr => arr[arr.length - 1];
const ndjson = async res => (await res.text()).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));

async function start(t, opts = {}) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'home-chat-'));
  const mock = http.createServer((req, res) => {
    (async () => {
      const body = req.method === 'GET' ? null : await readJson(req);
      if (opts.provider) return opts.provider(req, res, body);
      sse(res, [{ choices: [{ delta: { content: '你好' } }] }, '[DONE]']);
    })().catch(() => res.destroy());
  });
  const mockPort = await connect(mock);
  const origin = 'http://127.0.0.1:' + mockPort;
  const probe = http.createServer();
  const port = await connect(probe);
  await new Promise(resolve => probe.close(resolve));
  const child = spawn(process.execPath, ['--no-warnings', 'server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...baseEnv, INVENTORY_DATA: data, INVENTORY_PASSWORD: 'test-chat', PORT: String(port), ...opts.env?.(origin) },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  t.after(async () => {
    const exit = child.exitCode === null ? once(child, 'exit') : Promise.resolve();
    child.kill();
    const closed = new Promise(resolve => mock.close(resolve));
    mock.closeAllConnections();
    await Promise.all([exit, closed]);
    fs.rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const base = 'http://127.0.0.1:' + port;
  const login = async () => {
    const res = await fetch(base + '/api/login', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"password":"test-chat"}',
    });
    assert.equal(res.status, 200);
    return res.headers.get('set-cookie').split(';')[0];
  };
  for (let tries = 0; ; tries++) {
    try { if ((await fetch(base + '/api/me')).ok) break; }
    catch { /* 等待子进程开始监听 */ }
    if (child.exitCode !== null || tries === 100) throw new Error('服务器未启动\n' + output);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return {
    base, login, origin,
    post: (cookie, body, signal) => fetch(base + '/api/chat/respond', {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body), signal,
    }),
  };
}

test('问答接口需要登录，未配置时显示状态并且拒绝发送', async t => {
  const { base, login, post } = await start(t);
  assert.equal((await fetch(base + '/api/chat/status')).status, 401);
  assert.equal((await post('', question)).status, 401);
  const cookie = await login();
  const status = await fetch(base + '/api/chat/status', { headers: { cookie } });
  assert.equal(status.status, 200);
  assert.equal((await status.json()).enabled, false);
  assert.equal((await post(cookie, question)).status, 503);
});

test('选择已配置的模型，发送上下文并流式返回中文文本', async t => {
  const sent = [];
  const { base, login, post } = await start(t, {
    env: origin => ({
      CHAT_API_URL: origin + '/chat/completions',
      CHAT_API_KEY: 'common-key',
      CHAT_MODELS: JSON.stringify([
        { id: 'chat', label: '普通对话', model: 'provider-chat' },
        { id: 'reasoner', label: '深度思考', model: 'provider-reasoner' },
        { id: 'responses', label: '问答', model: 'provider-responses', url: origin + '/responses', key: 'response-key', format: 'responses' },
      ]),
    }),
    provider(req, res, body) {
      sent.push({ path: req.url, key: req.headers.authorization, body });
      if (req.url === '/responses') {
        return sse(res, [
          { type: 'response.output_text.delta', delta: '回答' },
          { type: 'response.completed', response: { status: 'completed' } },
        ]);
      }
      sse(res, [
        { choices: [{ delta: { reasoning_content: '私有推理' } }] },
        { choices: [{ delta: { content: '你好，' } }] },
        { choices: [{ delta: { content: '世界' }, finish_reason: 'stop' }] },
        '[DONE]',
      ]);
    },
  });
  const cookie = await login();
  const status = await (await fetch(base + '/api/chat/status', { headers: { cookie } })).json();
  assert.equal(status.defaultModel, 'chat');
  assert.deepEqual(status.models.map(({ id, label }) => ({ id, label })), [
    { id: 'chat', label: '普通对话' }, { id: 'reasoner', label: '深度思考' }, { id: 'responses', label: '问答' },
  ]);
  assert.equal(status.limits.maxInputChars, 8000);
  assert.equal(JSON.stringify(status).includes('common-key'), false);
  const messages = [
    { role: 'user', content: '第一问' },
    { role: 'assistant', content: '第一答' },
    { role: 'user', content: '追问' },
  ];
  const res = await post(cookie, { model: 'reasoner', messages });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /x-ndjson/);
  assert.equal(res.headers.get('x-accel-buffering'), 'no');
  assert.deepEqual(await ndjson(res), [
    { type: 'delta', text: '你好，' }, { type: 'delta', text: '世界' }, { type: 'done' },
  ]);
  assert.equal(sent[0].path, '/chat/completions');
  assert.equal(sent[0].key, 'Bearer common-key');
  assert.equal(sent[0].body.stream, true);
  assert.equal(sent[0].body.model, 'provider-reasoner');
  assert.deepEqual(sent[0].body.messages, messages);
  assert.deepEqual(await ndjson(await post(cookie, { model: 'responses', messages })), [{ type: 'delta', text: '回答' }, { type: 'done' }]);
  assert.equal(sent[1].path, '/responses');
  assert.equal(sent[1].key, 'Bearer response-key');
  assert.equal(sent[1].body.model, 'provider-responses');
  assert.deepEqual(sent[1].body.input, messages);
  assert.equal(sent[1].body.store, false);
  assert.equal((await post(cookie, { ...question, model: 'https://unconfigured.invalid' })).status, 400);
  assert.equal((await post(cookie, { ...question, messages: [{ role: 'system', content: '管理指令' }] })).status, 400);
  assert.equal((await post(cookie, { ...question, messages: [{ role: 'user', content: '字'.repeat(8001) }] })).status, 400);
  assert.equal(sent.length, 2);
});

test('首段及时流出，停止后释放并发，服务异常仅显示通用提示', async t => {
  let closeProvider;
  const disconnected = new Promise(resolve => { closeProvider = resolve; });
  const { login, post } = await start(t, {
    env: origin => ({
      CHAT_API_URL: origin + '/chat/completions',
      CHAT_API_KEY: 'test-secret',
      CHAT_MODELS: '[{"id":"chat","model":"chat-model"}]',
      CHAT_MAX_CONCURRENT: '1',
      CHAT_DAILY_LIMIT: '2',
    }),
    provider(req, res, body) {
      if (last(body.messages).content === '你好') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"content":"第一段"}}]}\n\n');
        res.once('close', closeProvider);
      } else {
        res.writeHead(401);
        res.end('test-secret 详细错误');
      }
    },
  });
  const cookie = await login();
  const abort = new AbortController();
  const pending = await post(cookie, question, abort.signal);
  const chunk = await pending.body.getReader().read();
  assert.match(Buffer.from(chunk.value).toString(), /第一段/);
  assert.equal((await post(cookie, question)).status, 429);
  abort.abort();
  await Promise.race([disconnected, new Promise((_resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('提供方仍在运行')), 2000);
    timer.unref();
  })]);
  const failed = await post(cookie, { ...question, messages: [{ role: 'user', content: '鉴权错误' }] });
  assert.equal(failed.status, 502);
  const raw = await failed.text();
  assert.match(raw, /拒绝了请求/);
  assert.doesNotMatch(raw, /test-secret|详细错误/);
  assert.equal((await post(cookie, question)).status, 429);
});

test('已有文字模型可以直接问答，回复半途断开时发送错误', async t => {
  const { base, login, post } = await start(t, {
    env: origin => ({ REPORT_API_URL: origin + '/report', REPORT_API_KEY: 'report-key', REPORT_MODEL: 'report-model' }),
    provider(req, res, body) {
      assert.equal(req.url, '/report');
      assert.equal(req.headers.authorization, 'Bearer report-key');
      assert.equal(body.model, 'report-model');
      sse(res, [{ choices: [{ delta: { content: '部分答案' } }] }]);
    },
  });
  const cookie = await login();
  const status = await (await fetch(base + '/api/chat/status', { headers: { cookie } })).json();
  assert.equal(status.enabled, true);
  assert.deepEqual(status.models.map(({ id, label }) => ({ id, label })), [{ id: status.defaultModel, label: 'report-model' }]);
  const messages = await ndjson(await post(cookie, { ...question, model: status.defaultModel }));
  assert.deepEqual(messages[0], { type: 'delta', text: '部分答案' });
  assert.equal(last(messages).type, 'error');
});

test('支持 Anthropic 流和兼容接口的普通 JSON 回复', async t => {
  const { login, post } = await start(t, {
    env: origin => ({
      CHAT_MODELS: JSON.stringify([
        { id: 'chat', model: 'claude-model', url: origin + '/messages', key: 'anthropic-key', format: 'anthropic' },
        { id: 'json', model: 'chat-model', url: origin + '/completions', key: 'openai-key' },
      ]),
    }),
    provider(req, res, body) {
      if (req.url === '/messages') {
        assert.equal(req.headers['x-api-key'], 'anthropic-key');
        assert.equal(req.headers.authorization, undefined);
        assert.ok(body.max_tokens > 0);
        return sse(res, [
          { type: 'content_block_delta', delta: { type: 'text_delta', text: '逐字回答' } },
          { type: 'message_stop' },
        ]);
      }
      assert.equal(req.url, '/completions');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: '整段回答' } }] }));
    },
  });
  const cookie = await login();
  assert.deepEqual(await ndjson(await post(cookie, question)), [
    { type: 'delta', text: '逐字回答' }, { type: 'done' },
  ]);
  assert.deepEqual(await ndjson(await post(cookie, { ...question, model: 'json' })), [
    { type: 'delta', text: '整段回答' }, { type: 'done' },
  ]);
});

test('仅配置中转站地址与 key，自动列出全部模型并校验选中的真实模型名', async t => {
  const listed = [
    'vendor/long-' + 'x'.repeat(150),
    ...Array.from({ length: 30 }, (_, i) => 'vendor/model-' + i),
  ];
  const requests = [];
  const { base, login, post } = await start(t, {
    env: origin => ({ CHAT_API_URL: origin, CHAT_API_KEY: 'relay-secret' }),
    provider(req, res, body) {
      requests.push({ method: req.method, path: req.url, authorization: req.headers.authorization, body });
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ data: [...listed.map(id => ({ id })), { id: listed[0] }] }));
      }
      sse(res, [{ choices: [{ delta: { content: '已接入' } }] }, '[DONE]']);
    },
  });
  assert.equal((await fetch(base + '/api/chat/status?refresh=1')).status, 401);
  assert.equal(requests.length, 0);
  const cookie = await login();
  const getStatus = path => fetch(base + path, { headers: { cookie } }).then(res => res.json());
  const [status, otherStatus] = await Promise.all([getStatus('/api/chat/status'), getStatus('/api/chat/status?refresh=1')]);
  assert.equal(status.enabled, true);
  assert.equal(status.autoModels, true);
  assert.deepEqual(status.models.map(row => row.label).sort(), [...listed].sort());
  assert.deepEqual(status.models, otherStatus.models);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0], { method: 'GET', path: '/v1/models', authorization: 'Bearer relay-secret', body: null });
  assert.doesNotMatch(JSON.stringify(status), /relay-secret/);
  const selected = status.models.find(row => row.label === listed[0]);
  assert.ok(selected);
  assert.equal((await post(cookie, { ...question, model: 'unknown' })).status, 400);
  assert.deepEqual(await ndjson(await post(cookie, { ...question, model: selected.id })), [
    { type: 'delta', text: '已接入' }, { type: 'done' },
  ]);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].path, '/v1/chat/completions');
  assert.equal(requests[1].authorization, 'Bearer relay-secret');
  assert.equal(requests[1].body.model, listed[0]);
  await getStatus('/api/chat/status?refresh=1');
  assert.equal(requests.length, 2);
});

test('自动模型地址、缓存、主动刷新和错误恢复', async () => {
  let now = 1;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'home-chat-model-cache-'));
  try {
    let config = { url: 'https://relay.example/api/v1/chat/completions/', key: 'relay-secret' };
    let failure = true, count = 0;
    let data = [{ id: 'old/model' }];
    const chat = createChatService({
      getConfig: () => resolveConfig(config, {}, {}),
      dataDir, now: () => now, log() {},
      fetchImpl: async (url, options) => {
        count++;
        assert.equal(url, 'https://relay.example/api/v1/models');
        assert.equal(options.method, 'GET');
        assert.equal(options.headers.authorization, 'Bearer relay-secret');
        assert.equal(options.redirect, 'error');
        if (failure) return new Response('relay-secret 详细错误', { status: 401 });
        return Response.json({ data });
      },
    });
    let status = await chat.status();
    assert.equal(status.enabled, false);
    assert.equal(status.autoModels, true);
    assert.match(status.problem, /key/i);
    assert.doesNotMatch(JSON.stringify(status), /relay-secret|详细错误/);
    assert.equal(count, 1);
    failure = false;
    assert.equal((await chat.status({ refresh: true })).enabled, false);
    assert.equal(count, 1);
    now += 10000;
    status = await chat.status({ refresh: true });
    assert.equal(status.enabled, true);
    assert.deepEqual(status.models.map(row => row.label), ['old/model']);
    assert.equal(count, 2);
    data = [{ id: 'new/model' }];
    now += 10000;
    assert.deepEqual((await chat.status()).models.map(row => row.label), ['old/model']);
    assert.equal(count, 2);
    assert.deepEqual((await chat.status({ refresh: true })).models.map(row => row.label), ['new/model']);
    assert.equal(count, 3);
    failure = true;
    now += 600000;
    status = await chat.status();
    assert.deepEqual(status.models.map(row => row.label), ['new/model']);
    assert.ok(status.warning);
    assert.equal(count, 4);
    config = { ...config, models: [] };
    assert.equal((await chat.status()).enabled, false);
    assert.equal(count, 4);
    config = { ...config, models: undefined, format: 'anthropic' };
    assert.equal((await chat.status()).enabled, false);
    assert.equal(count, 4);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('同一中转站的模型按厂商标注，已有服务器配置继续生效', async t => {
  const { base, login } = await start(t, {
    env: origin => ({ CHAT_API_URL: origin, CHAT_API_KEY: 'old-key' }),
    provider(req, res) {
      res.end(JSON.stringify({ data: [
        { id: 'gpt-4o-mini', owned_by: 'system' }, { id: 'anthropic/claude-sonnet' },
        { id: 'deepseek-chat', owned_by: 'openai' }, { id: 'custom', owned_by: '示例厂家' },
        { id: 'Qwen/Qwen3-8B' }, { id: 'gemini-2.5-pro' },
      ] }));
    },
  });
  const cookie = await login();
  const status = await (await fetch(base + '/api/chat/status', { headers: { cookie } })).json();
  assert.deepEqual(status.models.map(m => m.vendor), ['OpenAI', 'Anthropic', 'DeepSeek', '示例厂家', '通义千问', 'Google']);
  assert.equal(status.models[0].label, 'gpt-4o-mini');
  assert.doesNotMatch(JSON.stringify(status), /old-key/);
});

test('登录后按 URL 和 Key 预览并选择模型，不同服务允许同名且正确路由，密钥不回传', async t => {
  const calls = [];
  const { base, login, post, origin: testOrigin } = await start(t, {
    env: origin => ({ CHAT_TRUSTED_ORIGINS: origin, CHAT_MODELS: JSON.stringify([
      { id: 'old', model: 'old-model', url: origin + '/old', key: 'old-key', vendor: '原厂', provider: '原服务' },
    ]) }),
    provider(req, res, body) {
      calls.push({ url: req.url, headers: req.headers, body });
      if (req.method === 'GET') return res.end(JSON.stringify({ data: [
        { id: 'gpt-4o' }, { id: 'gpt-4o' }, { id: 'claude-3' }, { id: 'private-model', owned_by: '厂商乙' },
      ] }));
      sse(res, [{ choices: [{ delta: { content: '已收到' } }] }, '[DONE]']);
    },
  });
  const cookie = await login();
  const url = base + '/api/chat/providers';
  const request = (suffix, body, method = 'POST', auth = cookie) => fetch(url + suffix, {
    method, headers: { cookie: auth, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const list = async () => (await fetch(base + '/api/chat/status', { headers: { cookie } })).json();
  const getProviders = async () => (await fetch(url, { headers: { cookie } })).json();
  const entry = { name: '中转甲', url: testOrigin, key: 'secret-one', headers: { 'X-Project': 'secret-header' },
    extra: { temperature: 0.4, thinking: { type: 'disabled' } } };
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await request('/preview', entry, 'POST', '')).status, 401);
  assert.equal((await request('', entry, 'POST', '')).status, 401);
  assert.equal(calls.length, 0);
  const preview = await request('/preview', entry);
  assert.equal(preview.status, 200);
  const choices = await preview.json();
  assert.deepEqual(choices.models.map(m => [m.model, m.vendor]), [['gpt-4o','OpenAI'], ['claude-3','Anthropic'], ['private-model','厂商乙']]);
  assert.doesNotMatch(JSON.stringify(choices), /secret-|old-key/);
  assert.equal(calls[0].url, '/v1/models');
  assert.equal(calls[0].headers.authorization, 'Bearer secret-one');
  assert.equal(calls[0].headers['x-project'], 'secret-header');
  assert.deepEqual((await list()).models.map(m => m.id), ['old']);
  const model = choices.models[0];
  const first = await request('', { ...entry, models: [model] });
  assert.equal(first.status, 200);
  const { id } = await first.json();
  assert.ok(id);
  const second = await request('', { ...entry, name: '中转乙', url: testOrigin + '/other/v1/chat/completions',
    key: 'secret-two', models: [{ model: 'gpt-4o', label: '常用回复', vendor: '自填厂商' }] });
  assert.equal(second.status, 200);
  const status = await list();
  assert.equal(status.defaultModel, 'old');
  assert.deepEqual(status.models.map(m => [m.provider, m.vendor, m.label]), [
    ['原服务', '原厂', 'old-model'], ['中转甲', 'OpenAI', 'gpt-4o'], ['中转乙', '自填厂商', '常用回复'],
  ]);
  const providers = await getProviders();
  assert.equal(providers.providers.length, 2);
  assert.doesNotMatch(JSON.stringify([status, providers]), /secret-|old-key|temperature/);
  const [old, a, b] = status.models;
  assert.notEqual(a.id, b.id);
  for (const option of [b, a, old]) {
    const response = await post(cookie, { ...question, model: option.id, url: testOrigin + '/ignored', key: 'ignored' });
    assert.equal(response.status, 200);
    assert.equal((await ndjson(response))[0].text, '已收到');
  }
  assert.deepEqual(calls.slice(1).map(c => [c.url, c.headers.authorization, c.body.model]), [
    ['/other/v1/chat/completions', 'Bearer secret-two', 'gpt-4o'],
    ['/v1/chat/completions', 'Bearer secret-one', 'gpt-4o'], ['/old', 'Bearer old-key', 'old-model'],
  ]);
  assert.equal(calls[2].headers['x-project'], 'secret-header');
  assert.equal(calls[2].body.temperature, 0.4);
  const update = { id, name: '甲改名', url: entry.url, models: [model, { model: 'custom-a' }] };
  assert.equal((await request('/preview', update)).status, 200);
  assert.equal(last(calls).headers.authorization, 'Bearer secret-one');
  assert.equal((await request('/' + id, update, 'PUT')).status, 200);
  assert.equal((await list()).models[1].id, a.id);
  assert.equal((await list()).models[1].provider, '甲改名');
  assert.equal((await request('/' + id, {}, 'DELETE')).status, 200);
  assert.equal((await post(cookie, { ...question, model: a.id })).status, 400);
  assert.deepEqual((await list()).models.map(m => m.id), [old.id, b.id]);
});

test('导入设置支持手填模型、接口格式、额外参数和独立的认证方式，重启后仍可用', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'home-chat-saved-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const calls = [];
  const create = () => createChatService({
    getConfig: () => resolveConfig(undefined, {}, {}), dataDir,
    fetchImpl: async (url, request) => {
      calls.push({ url, headers: request.headers, body: request.body && JSON.parse(request.body) });
      if (request.method === 'GET') return Response.json({ data: [{ id: 'claude-test', display_name: '测试模型' }] });
      if (url.endsWith('/responses')) return Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text: '完成' }] }] });
      return Response.json({ content: [{ type: 'text', text: '完成' }] });
    },
  });
  const chat = create();
  const input = { url: 'https://api.example.com/v1/messages', format: 'anthropic', key: 'private-key',
    extra: { max_tokens: 512 }, stream: false, models: [{ model: 'claude-test' }] };
  const { models } = await chat.previewProvider(input);
  assert.equal(models[0].vendor, 'Anthropic');
  assert.equal(calls[0].url, 'https://api.example.com/v1/models');
  assert.equal(calls[0].headers['x-api-key'], input.key);
  const saved = chat.saveProvider(input);
  assert.equal(saved.name, 'api.example.com');
  assert.equal(fs.statSync(path.join(dataDir, 'chat-providers.json')).mode & 0o077, 0);
  const restored = create();
  const status = await restored.status();
  assert.equal(status.enabled, true);
  assert.equal(status.problem, '');
  const send = model => restored.respond({ ...question, model }, {
    disconnected: new AbortController().signal, onReady() {}, onDelta() {},
  });
  await send(status.models[0].id);
  assert.equal(calls[1].url, input.url);
  assert.equal(calls[1].body.max_tokens, 512);
  assert.equal(calls[1].body.stream, false);
  assert.equal(calls[1].headers['x-api-key'], input.key);
  restored.saveProvider({ name: '兼容站', url: 'https://other.example.com/v1/responses', key: 'other-key', format: 'responses',
    auth: 'api-key', models: [{ model: 'gpt-test' }] });
  await send((await restored.status()).models[1].id);
  assert.equal(calls[2].url, 'https://other.example.com/v1/responses');
  assert.equal(calls[2].headers['api-key'], 'other-key');
  assert.equal(calls[2].headers.authorization, undefined);
  assert.equal(calls[2].body.store, false);
  assert.deepEqual(calls[2].body.input, question.messages);
});

test('导入时拒绝非法地址、覆盖核心字段、同源重复、换地址复用密钥及异常列表，保留可用配置', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'home-chat-invalid-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const chat = createChatService({ getConfig: () => resolveConfig(undefined, {}, {}), dataDir,
    fetchImpl: async () => new Response('private-key upstream reason', { status: 403 }),
  });
  const entry = { name: '已添加', url: 'https://provider.example/v1', key: 'private-key', models: [{ model: 'gpt-test' }] };
  const { id } = chat.saveProvider(entry);
  const bad = { ...entry, id, url: 'https://new.example/v1', key: '' };
  await assert.rejects(chat.previewProvider(bad), e => e.status === 400);
  await assert.rejects(chat.previewProvider(entry), e => e.status === 502 && !/private-key|upstream/.test(e.message));
  assert.throws(() => chat.saveProvider(bad, id), e => e.status === 400);
  for (const change of [
    { url: 'file:///example' }, { url: 'http://public.example/' }, { url: 'https://127.0.0.1/' },
    { url: 'https://[::1]/' }, { url: 'https://169.254.169.254/' }, { url: 'https://user:pass@provider.example/' },
    { url: 'https://provider.example/?key=value' }, { key: ' ' }, { key: 'bad\r\nkey' },
    { models: [] }, { models: [{ model: '' }] }, { models: [{ model: 'a' }, { model: 'a' }] },
    { format: 'other' }, { auth: 'wrong' }, { headers: { Authorization: 'bad' } }, { headers: { Host: 'example' } },
    { extra: { stream: false } }, { extra: { model: 'other' } }, { extra: { messages: [] } }, { extra: [1] },
  ]) assert.throws(() => chat.saveProvider({ ...entry, name: '其他', ...change }), e => e.status === 400, JSON.stringify(change));
  assert.throws(() => chat.saveProvider(entry), e => e.status === 409);
  assert.deepEqual((await chat.status()).models.map(m => m.label), ['gpt-test']);
});

const tinyPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const tinyPngUrl = 'data:image/png;base64,' + tinyPng;
const pngBuffer = size => {
  const buf = Buffer.alloc(size);
  Buffer.from(tinyPng, 'base64').copy(buf);
  return 'data:image/png;base64,' + buf.toString('base64');
};

test('问答支持携带图片和文本文件，按接口格式转换为多模态内容', async t => {
  const sent = [];
  const { login, post } = await start(t, {
    env: origin => ({
      CHAT_API_URL: origin + '/chat/completions',
      CHAT_API_KEY: 'common-key',
      CHAT_MODELS: JSON.stringify([
        { id: 'chat', model: 'provider-chat' },
        { id: 'responses', model: 'provider-responses', url: origin + '/responses', key: 'response-key', format: 'responses' },
        { id: 'claude', model: 'provider-claude', url: origin + '/messages', key: 'anthropic-key', format: 'anthropic' },
      ]),
    }),
    provider(req, res, body) {
      sent.push({ path: req.url, body });
      if (req.url === '/responses') {
        return sse(res, [
          { type: 'response.output_text.delta', delta: '收到' },
          { type: 'response.completed', response: { status: 'completed' } },
        ]);
      }
      if (req.url === '/messages') {
        return sse(res, [
          { type: 'content_block_delta', delta: { type: 'text_delta', text: '收到' } },
          { type: 'message_stop' },
        ]);
      }
      sse(res, [{ choices: [{ delta: { content: '收到' }, finish_reason: 'stop' }] }, '[DONE]']);
    },
  });
  const cookie = await login();
  const history = [
    {
      role: 'user', content: '看这张图', attachments: [
        { kind: 'image', name: 'shot.png', mime: 'image/png', dataUrl: tinyPngUrl },
        { kind: 'file', name: 'note.txt', mime: 'text/plain', text: '第一行\n第二行' },
      ],
    },
    { role: 'assistant', content: '看到了' },
    { role: 'user', content: '只看文件', attachments: [{ kind: 'file', name: 'a.csv', mime: 'text/csv', text: 'a,b\n1,2' }] },
  ];
  for (const model of ['chat', 'responses', 'claude']) {
    const res = await post(cookie, { model, messages: history });
    assert.equal(res.status, 200);
    assert.deepEqual(await ndjson(res), [{ type: 'delta', text: '收到' }, { type: 'done' }]);
  }
  const oa = sent[0].body.messages;
  assert.deepEqual(oa[0].content, [
    { type: 'text', text: '看这张图' },
    { type: 'image_url', image_url: { url: tinyPngUrl } },
    { type: 'text', text: '[文件：note.txt]\n第一行\n第二行' },
  ]);
  assert.equal(oa[1].content, '看到了');
  assert.deepEqual(oa[2].content, [{ type: 'text', text: '只看文件' }, { type: 'text', text: '[文件：a.csv]\na,b\n1,2' }]);
  const rp = sent[1].body.input;
  assert.deepEqual(rp[0].content, [
    { type: 'input_text', text: '看这张图' },
    { type: 'input_image', image_url: tinyPngUrl },
    { type: 'input_text', text: '[文件：note.txt]\n第一行\n第二行' },
  ]);
  assert.equal(rp[1].content, '看到了');
  const an = sent[2].body.messages;
  assert.deepEqual(an[0].content, [
    { type: 'text', text: '看这张图' },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: tinyPng } },
    { type: 'text', text: '[文件：note.txt]\n第一行\n第二行' },
  ]);
  const only = await post(cookie, {
    model: 'chat',
    messages: [{ role: 'user', content: '', attachments: [{ kind: 'file', name: 'a.txt', mime: 'text/plain', text: '内容' }] }],
  });
  assert.equal(only.status, 200);
  assert.deepEqual(last(sent).body.messages[0].content, [{ type: 'text', text: '[文件：a.txt]\n内容' }]);
});

test('问答附件校验：类型、数量、大小、文件长度和助手附件均受限', async t => {
  const { login, post } = await start(t, {
    env: origin => ({
      CHAT_API_URL: origin + '/chat/completions',
      CHAT_API_KEY: 'common-key',
      CHAT_MODELS: '[{"id":"chat","model":"chat-model"}]',
    }),
  });
  const cookie = await login();
  const image = { kind: 'image', name: 'a.png', mime: 'image/png', dataUrl: tinyPngUrl };
  const status = messages => post(cookie, { model: 'chat', messages }).then(res => res.status);
  assert.equal(await status([{ role: 'user', content: 'x', attachments: [{ kind: 'image', name: 'a.svg', mime: 'image/svg+xml', dataUrl: 'data:image/svg+xml;base64,PHN2Zz4=' }] }]), 400);
  assert.equal(await status([{ role: 'user', content: 'x', attachments: [{ ...image, dataUrl: 'data:image/png;base64,AAAA' }] }]), 400);
  assert.equal(await status([{ role: 'user', content: 'x', attachments: [{ ...image, dataUrl: 'data:image/png;base64,!!!!' }] }]), 400);
  assert.equal(await status([{ role: 'user', content: 'x', attachments: Array(5).fill(image) }]), 400);
  assert.equal(await status([{ role: 'user', content: 'x', attachments: [{ kind: 'file', name: 'a.txt', mime: 'text/plain', text: '字'.repeat(12001) }] }]), 400);
  assert.equal(await status([{ role: 'user', content: 'x', attachments: Array(4).fill({ kind: 'file', name: 'a.txt', mime: 'text/plain', text: '字'.repeat(7000) }) }]), 400);
  assert.equal(await status([{ role: 'user', content: 'x', attachments: [{ kind: 'file', name: 'a.txt', mime: 'text/plain', text: '内容' }] }, { role: 'assistant', content: '答', attachments: [image] }]), 400);
  assert.equal(await status([{ role: 'user', content: '', attachments: [] }]), 400);
  assert.equal(await status([{ role: 'user', content: 'x', attachments: [{ kind: 'file', name: 'a.txt', mime: 'text/plain', text: '内容' }] }]), 200);
  // 超过 1MB 的 JSON 请求体可正常提交（服务端为问答上传放宽了读取上限）。
  assert.equal(await status([{ role: 'user', content: '看图', attachments: [{ kind: 'image', name: 'big.png', mime: 'image/png', dataUrl: pngBuffer(900 * 1024) }] }]), 200);
  assert.equal(await status([{ role: 'user', content: '看图', attachments: [{ kind: 'image', name: 'huge.png', mime: 'image/png', dataUrl: pngBuffer(4 * 1024 * 1024 + 1) }] }]), 400);
});


test('问答输入区包含图片/文件附件入口，前端会压缩图片并随上下文发送', () => {
  const root = path.join(__dirname, '..');
  const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
  assert.match(html, /id="chat-attach"/);
  assert.match(html, /id="chat-file"[^>]*multiple/);
  assert.match(html, /id="chat-attachments"/);
  const src = fs.readFileSync(path.join(root, 'public/chat-view.js'), 'utf8');
  for (const marker of ['addFiles', 'compressImage', 'renderPendingAttachments', 'renderMessageAttachments', 'pendingAttachments', 'entry.attachments', 'contextFor']) {
    assert.ok(src.includes(marker), marker);
  }
  assert.equal(spawnSync(process.execPath, ['--check', path.join(root, 'public/chat-view.js')]).status, 0);
});
