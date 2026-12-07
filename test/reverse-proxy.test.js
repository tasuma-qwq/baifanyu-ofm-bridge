// 反代壳离线测试：本地假上游，不出网、不消耗任何额度。
// 覆盖：鉴权、白名单、协议透传（OpenAI/Anthropic 双协议端点）、流式中继、上游错误透传、
// 别名解析、Key 生成/轮换、回环绑定校验、stats、配置文件、CLI serve 冒烟。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import {
  startProxyServer, loadProxyConfig, loadOrCreateKey, keyMatches,
  resolveLoopbackBind, resolveModelId, upstreamUrl, defaultProxyConfigFile,
  parseLane, resolveLaneTarget, frameCarriesContent
} from '../src/reverse-proxy.js';

const tmpRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bfy-proxy-test-'));

/** 本地假上游：按注册的处理函数应答，端到端口 0。 */
async function fakeUpstream(handlers) {
  const hits = [];
  const server = http.createServer(async (req, res) => {
    const body = await new Promise(resolve => {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
    hits.push({ method: req.method, path: req.url, authorization: req.headers.authorization ?? null, body });
    const handler = handlers[`${req.method} ${new URL(req.url, 'http://u').pathname}`] ?? handlers.default;
    if (!handler) { res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'no handler' })); return; }
    await handler(req, res, body);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { server, hits, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(r => server.close(r)) };
}

async function startProxy(overrides = {}) {
  const dir = tmpRoot();
  const keyFile = path.join(dir, 'proxy.key.json');
  const config = loadProxyConfig({
    file: path.join(dir, 'proxy.config.json'),
    lanes: overrides.lanes ?? ['qodercn/deepseek-v4.1-flash-free'],
    upstream: overrides.upstream,
    upstreamKey: overrides.upstreamKey,
    aliases: overrides.aliases,
    port: 0,
    host: '127.0.0.1',
  });
  const key = loadOrCreateKey(keyFile);
  const proxy = await startProxyServer(config, key);
  return { ...proxy, dir, keyFile, key };
}

const jsonRequest = (proxy, routePath, body, { key = proxy.key, headers = {} } = {}) =>
  fetch(`http://127.0.0.1:${proxy.port}${routePath}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

test('loadOrCreateKey：首次生成 0600 Key，重复读取稳定，rotate 才更换', () => {
  const dir = tmpRoot();
  const file = path.join(dir, 'k.json');
  const first = loadOrCreateKey(file);
  assert.match(first, /^bfy-[A-Za-z0-9_-]{32,}$/);
  assert.equal(loadOrCreateKey(file), first);
  if (process.platform !== 'win32') {
    // Windows 不支持 POSIX 权限位；0600 仅在支持的平台断言。
    const stat = fs.statSync(file);
    assert.equal(stat.mode & 0o777, 0o600);
  }
  assert.equal(loadOrCreateKey(file, { rotate: true }) === first, false);
});

test('keyMatches：正确/错误/空值/长度差', () => {
  const key = 'bfy-abcdefghijklmnopqrstuvwxyz123456';
  assert.equal(keyMatches(key, key), true);
  assert.equal(keyMatches('bfy-wrong', key), false);
  assert.equal(keyMatches('', key), false);
  assert.equal(keyMatches(undefined, key), false);
});

test('resolveLoopbackBind：字面量直通，非回环主机名拒绝', async () => {
  assert.equal(await resolveLoopbackBind('127.0.0.1'), '127.0.0.1');
  assert.equal(await resolveLoopbackBind('::1'), '::1');
  await assert.rejects(() => resolveLoopbackBind('0.0.0.0'), /BIND_NOT_ALLOWED|回环/);
});

test('resolveModelId：别名解析、白名单外拒绝、缺 model 拒绝', () => {
  const ctx = { lanes: ['qodercn/deepseek-v4.1-flash-free'], aliases: { ds: 'qodercn/deepseek-v4.1-flash-free' } };
  assert.deepEqual(resolveModelId({ model: 'ds' }, ctx), {
    upstreamId: 'qodercn/deepseek-v4.1-flash-free', requested: 'ds',
    lane: 'qodercn/deepseek-v4.1-flash-free', target: '',
  });
  const direct = resolveModelId({ model: 'qodercn/deepseek-v4.1-flash-free' }, ctx);
  assert.equal(direct.upstreamId, 'qodercn/deepseek-v4.1-flash-free');
  const denied = resolveModelId({ model: 'some-other-model' }, ctx);
  assert.equal(denied.error.code, 'MODEL_NOT_ALLOWED');
  const missing = resolveModelId({}, ctx);
  assert.equal(missing.error.code, 'MODEL_REQUIRED');
});

test('车道可带目标前缀：目标名|provider/model，调用方仍按裸 id 请求', () => {
  const ctx = { lanes: ['channels|qoder/dfmodel', 'qodercn/deepseek-v4.1-flash-free'], aliases: {} };
  const routed = resolveModelId({ model: 'qoder/dfmodel' }, ctx);
  assert.equal(routed.upstreamId, 'qoder/dfmodel');
  assert.equal(routed.target, 'channels');
  assert.equal(routed.lane, 'channels|qoder/dfmodel');
  const plain = resolveModelId({ model: 'qodercn/deepseek-v4.1-flash-free' }, ctx);
  assert.equal(plain.target, '');
  // 未在名单内的目标名不会被误当成车道命中
  assert.equal(resolveModelId({ model: 'trae/x' }, ctx).error.code, 'MODEL_NOT_ALLOWED');
});

test('resolveLaneTarget：默认目标、具名目标、未定义目标报错', () => {
  const config = {
    upstream: 'http://127.0.0.1:18899', upstreamKey: 'k1',
    targets: { channels: { url: 'http://127.0.0.1:18326', keyEnv: 'BFY_TARGET_CHANNELS_KEY' } },
  };
  assert.deepEqual(resolveLaneTarget(config, ''), { url: 'http://127.0.0.1:18899', key: 'k1', name: '' });
  process.env.BFY_TARGET_CHANNELS_KEY = 'k2';
  try {
    const named = resolveLaneTarget(config, 'channels');
    assert.equal(named.url, 'http://127.0.0.1:18326');
    assert.equal(named.key, 'k2');
    assert.equal(named.name, 'channels');
  } finally { delete process.env.BFY_TARGET_CHANNELS_KEY; }
  assert.equal(resolveLaneTarget(config, 'nope').error.code, 'TARGET_UNKNOWN');
});

test('upstreamUrl：保留 upstream 自带路径前缀', () => {
  const url = upstreamUrl('http://127.0.0.1:18899/ofm', '/v1/chat/completions');
  assert.equal(url.pathname, '/ofm/v1/chat/completions');
});

test('反代端到端：health 无需 Key；无 Key /v1/models 401；白名单过滤清单', async () => {
  const upstream = await fakeUpstream({
    'GET /v1/models': (req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [
      { id: 'qodercn/deepseek-v4.1-flash-free' }, { id: 'qodercn/other-free' }, { id: 'unrelated' } ] })); },
  });
  const proxy = await startProxy({ upstream: upstream.url });
  try {
    const health = await fetch(`http://127.0.0.1:${proxy.port}/health`);
    assert.equal(health.status, 200);
    const healthBody = await health.json();
    assert.equal(healthBody.ok, true);
    assert.equal((await fetch(`http://127.0.0.1:${proxy.port}/v1/models`)).status, 401);
    const models = await jsonRequest(proxy, '/v1/models');
    assert.equal(models.status, 200);
    const list = await models.json();
    assert.deepEqual(list.data.map(m => m.id), ['qodercn/deepseek-v4.1-flash-free']);
    assert.deepEqual(list.bfy.allowedLanes, ['qodercn/deepseek-v4.1-flash-free']);
    // 未配置上游 Key 时，反代不得把客户端 Key 或自身 Key 透传给上游。
    assert.equal(upstream.hits[0].authorization, null);
  } finally { await proxy.stop(); await upstream.close(); }
});

test('chat/completions 非流式：请求体与上游 Key 正确转发，错误语义透传', async () => {
  let seenBody = null;
  const upstream = await fakeUpstream({
    'POST /v1/chat/completions': async (req, res, body) => {
      seenBody = JSON.parse(body);
      if (upstream.hits.length === 1) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: 'BFY_OK' } }], cost: '0' }));
      } else { res.writeHead(429, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { code: 'rate_limited' } })); }
    },
  });
  const proxy = await startProxy({ upstream: upstream.url, upstreamKey: 'sk-upstream-secret' });
  try {
    const ok = await jsonRequest(proxy, '/v1/chat/completions', { model: 'qodercn/deepseek-v4.1-flash-free', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).choices[0].message.content, 'BFY_OK');
    assert.equal(seenBody.model, 'qodercn/deepseek-v4.1-flash-free');
    assert.equal(upstream.hits[0].authorization, 'Bearer sk-upstream-secret');
    const denied = await jsonRequest(proxy, '/v1/chat/completions', { model: 'not-allowed', messages: [] });
    assert.equal(denied.status, 403);
    assert.equal((await denied.json()).error.code, 'MODEL_NOT_ALLOWED');
    const limited = await jsonRequest(proxy, '/v1/chat/completions', { model: 'qodercn/deepseek-v4.1-flash-free', stream: false, messages: [] });
    assert.equal(limited.status, 429);
    assert.equal((await limited.json()).error.code, 'rate_limited');
    assert.equal(proxy.stats.byLane['qodercn/deepseek-v4.1-flash-free'], 2);
    assert.equal(proxy.stats.rejected.model, 1);
  } finally { await proxy.stop(); await upstream.close(); }
});

test('messages/count_tokens 走同一白名单逻辑，Anthropic 形状透传', async () => {
  const upstream = await fakeUpstream({
    'POST /v1/messages/count_tokens': (req, res, body) => {
      const parsed = JSON.parse(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ input_tokens: parsed.model.includes('deepseek') ? 42 : 0 }));
    },
  });
  const proxy = await startProxy({ upstream: upstream.url });
  try {
    const ok = await jsonRequest(proxy, '/v1/messages/count_tokens', { model: 'qodercn/deepseek-v4.1-flash-free', messages: [] });
    assert.equal((await ok.json()).input_tokens, 42);
    const denied = await jsonRequest(proxy, '/v1/messages/count_tokens', { model: 'other', messages: [] });
    assert.equal(denied.status, 403);
  } finally { await proxy.stop(); await upstream.close(); }
});

test('流式 SSE 原样中继：帧序保留、含注释心跳帧', async () => {
  const upstream = await fakeUpstream({
    'POST /v1/chat/completions': (req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write(': keepalive\n\n');
      res.write('data: {"choices":[{"delta":{"content":"你"}}]}\n\n');
      setTimeout(() => { res.write('data: {"choices":[{"delta":{"content":"好"}}]}\n\n'); res.write('data: [DONE]\n\n'); res.end(); }, 50);
    },
  });
  const proxy = await startProxy({ upstream: upstream.url });
  try {
    const response = await jsonRequest(proxy, '/v1/chat/completions', { model: 'qodercn/deepseek-v4.1-flash-free', stream: true, messages: [] });
    assert.equal(response.headers.get('content-type').includes('text/event-stream'), true);
    const text = await response.text();
    assert.equal(text.includes(': keepalive'), true);
    assert.equal(text.includes('data: {"choices":[{"delta":{"content":"你"}}]}'), true);
    assert.equal(text.includes('data: [DONE]'), true);
  } finally { await proxy.stop(); await upstream.close(); }
});

test('客户端断开：取消传播到上游（上游请求被 abort）', async () => {
  let upstreamAborted = false;
  const upstream = await fakeUpstream({
    'POST /v1/chat/completions': (req, res) => {
      res.on('close', () => { if (!res.writableEnded) upstreamAborted = true; });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"a"}}]}\n\n');
      // 故意拖着不结束
    },
  });
  const proxy = await startProxy({ upstream: upstream.url });
  const controller = new AbortController();
  try {
    const response = await fetch(`http://127.0.0.1:${proxy.port}/v1/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${proxy.key}` },
      body: JSON.stringify({ model: 'qodercn/deepseek-v4.1-flash-free', stream: true, messages: [] }),
      signal: controller.signal,
    });
    const reader = response.body.getReader();
    await reader.read();
    controller.abort();
    await delay(150);
    assert.equal(upstreamAborted, true);
    assert.equal(proxy.stats.streamed, 1);
  } finally { await proxy.stop(); await upstream.close(); }
});

test('JSON 损坏与超大 payload 被拒且计数', async () => {
  const upstream = await fakeUpstream({});
  const proxy = await startProxy({ upstream: upstream.url });
  try {
    const bad = await fetch(`http://127.0.0.1:${proxy.port}/v1/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${proxy.key}` }, body: '{oops',
    });
    assert.equal(bad.status, 400);
    const big = await fetch(`http://127.0.0.1:${proxy.port}/v1/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${proxy.key}` },
      body: JSON.stringify({ model: 'qodercn/deepseek-v4.1-flash-free', messages: [{ role: 'user', content: 'x'.repeat(9 * 1024 * 1024) }] }),
    });
    assert.equal(big.status, 413);
    assert.equal(proxy.stats.rejected.json, 1);
    assert.equal(proxy.stats.rejected.payload, 1);
  } finally { await proxy.stop(); await upstream.close(); }
});

test('stats 端点反映计数；未知路由 404', async () => {
  const upstream = await fakeUpstream({});
  const proxy = await startProxy({ upstream: upstream.url });
  try {
    const stats = await jsonRequest(proxy, '/stats');
    const body = await stats.json();
    assert.equal(body.upstream.target, upstream.url);
    const missing = await jsonRequest(proxy, '/v1/nothing');
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).error.code, 'ROUTE_NOT_FOUND');
  } finally { await proxy.stop(); await upstream.close(); }
});

test('多目标路由：带前缀的车道发往具名目标，未带前缀的发往默认上游', async () => {
  const hits = { channels: [], default: [] };
  const channels = await fakeUpstream({
    'POST /v1/chat/completions': async (req, res, body) => {
      hits.channels.push({ auth: req.headers.authorization ?? null, model: JSON.parse(body).model });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'CHANNELS' } }] }));
    },
  });
  const fallback = await fakeUpstream({
    'POST /v1/chat/completions': async (req, res, body) => {
      hits.default.push({ auth: req.headers.authorization ?? null, model: JSON.parse(body).model });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'DEFAULT' } }] }));
    },
  });

  const dir = tmpRoot();
  process.env.BFY_TARGET_CHANNELS_KEY = 'channel-secret';
  const config = loadProxyConfig({
    file: path.join(dir, 'proxy.config.json'),
    upstream: fallback.url,
    upstreamKey: 'default-secret',
    targets: { channels: { url: channels.url, keyEnv: 'BFY_TARGET_CHANNELS_KEY' } },
    lanes: ['channels|qoder/dfmodel', 'qodercn/deepseek-v4.1-flash-free'],
    port: 0, host: '127.0.0.1',
  });
  const proxyKey = loadOrCreateKey(path.join(dir, 'proxy.key.json'));
  const proxy = Object.assign(await startProxyServer(config, proxyKey), { key: proxyKey });
  try {
    const viaChannel = await jsonRequest(proxy, '/v1/chat/completions', { model: 'qoder/dfmodel', messages: [] });
    assert.equal((await viaChannel.json()).choices[0].message.content, 'CHANNELS');
    assert.deepEqual(hits.channels, [{ auth: 'Bearer channel-secret', model: 'qoder/dfmodel' }], '应按具名目标的 Key 发往渠道网关');
    assert.equal(hits.default.length, 0, '不应落到默认上游');

    const viaDefault = await jsonRequest(proxy, '/v1/chat/completions', { model: 'qodercn/deepseek-v4.1-flash-free', messages: [] });
    assert.equal((await viaDefault.json()).choices[0].message.content, 'DEFAULT');
    assert.deepEqual(hits.default, [{ auth: 'Bearer default-secret', model: 'qodercn/deepseek-v4.1-flash-free' }]);
    assert.equal(hits.channels.length, 1, '默认车道不应打到渠道网关');
  } finally {
    delete process.env.BFY_TARGET_CHANNELS_KEY;
    await proxy.stop(); await channels.close(); await fallback.close();
  }
});

test('多目标路由：车道引用未定义的目标时明确报错，不静默回落', async () => {
  const upstream = await fakeUpstream({});
  const dir = tmpRoot();
  const config = loadProxyConfig({
    file: path.join(dir, 'proxy.config.json'), upstream: upstream.url,
    lanes: ['ghost|qoder/dfmodel'], port: 0, host: '127.0.0.1',
  });
  const proxyKey = loadOrCreateKey(path.join(dir, 'proxy.key.json'));
  const proxy = Object.assign(await startProxyServer(config, proxyKey), { key: proxyKey });
  try {
    const response = await jsonRequest(proxy, '/v1/chat/completions', { model: 'qoder/dfmodel', messages: [] });
    assert.equal(response.status, 500);
    assert.equal((await response.json()).error.code, 'TARGET_UNKNOWN');
    assert.equal(upstream.hits.length, 0, '未定义目标时不得把请求发给默认上游');
  } finally { await proxy.stop(); await upstream.close(); }
});

test('loadProxyConfig：targets 合并与 keyEnv 缺省命名', () => {
  const dir = tmpRoot();
  const file = path.join(dir, 'proxy.config.json');
  fs.writeFileSync(file, JSON.stringify({
    version: 1, upstream: 'http://127.0.0.1:18899',
    targets: { channels: { url: 'http://127.0.0.1:18326/' }, 'my-gw': { url: 'http://127.0.0.1:9999', keyEnv: 'CUSTOM' } },
  }));
  const config = loadProxyConfig({ file });
  assert.equal(config.targets.channels.url, 'http://127.0.0.1:18326', '末尾斜杠应被去掉');
  assert.equal(config.targets.channels.keyEnv, 'BFY_TARGET_CHANNELS_KEY', '缺省 keyEnv 由目标名派生');
  assert.equal(config.targets['my-gw'].keyEnv, 'CUSTOM', '显式 keyEnv 优先');
  // 缺 url 的目标被丢弃，不会变成一个打不通的路由
  fs.writeFileSync(file, JSON.stringify({ upstream: 'http://127.0.0.1:18899', targets: { broken: { keyEnv: 'X' } } }));
  assert.deepEqual(loadProxyConfig({ file }).targets, {});
});

// ── P0-3 缺口回归 ─────────────────────────────────────────────────────────────

test('缺口1：/v1/models 并行探测所有目标，默认上游挂掉不遮蔽具名目标', async () => {
  const fallback = await fakeUpstream({}); // 默认上游：不响应 /v1/models（404）
  const channels = await fakeUpstream({
    'GET /v1/models': (req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'qoder/dfmodel' }] }));
    },
  });
  const dir = tmpRoot();
  const config = loadProxyConfig({
    file: path.join(dir, 'c.json'), upstream: fallback.url,
    targets: { channels: { url: channels.url } },
    lanes: ['channels|qoder/dfmodel'], port: 0, host: '127.0.0.1',
  });
  const proxyKey = loadOrCreateKey(path.join(dir, 'proxy.key.json'));
  const proxy = Object.assign(await startProxyServer(config, proxyKey), { key: proxyKey });
  try {
    const response = await jsonRequest(proxy, '/v1/models', undefined, { key: proxyKey });
    assert.equal(response.status, 200, '默认上游故障不应让清单整体 502');
    const body = await response.json();
    assert.deepEqual(body.data.map(m => m.id), ['qoder/dfmodel'], '具名目标的模型仍应出现');
    const status = Object.fromEntries(body.bfy.targetStatus.map(t => [t.name, t.available]));
    assert.equal(status['(default)'], false, '默认上游的失败要如实报告');
    assert.equal(status.channels, true);
  } finally { await proxy.stop(); await fallback.close(); await channels.close(); }
});

test('缺口1：全部目标都挂时仍返回 200 清单与逐目标原因，不伪造模型', async () => {
  const dead = await fakeUpstream({});
  const dir = tmpRoot();
  const config = loadProxyConfig({
    file: path.join(dir, 'c.json'), upstream: dead.url,
    lanes: ['a/b'], port: 0, host: '127.0.0.1',
  });
  const proxyKey = loadOrCreateKey(path.join(dir, 'proxy.key.json'));
  const proxy = Object.assign(await startProxyServer(config, proxyKey), { key: proxyKey });
  try {
    const body = await (await jsonRequest(proxy, '/v1/models', undefined, { key: proxyKey })).json();
    assert.deepEqual(body.data, []);
    assert.equal(body.bfy.targetStatus[0].available, false);
    assert.ok(body.bfy.targetStatus[0].reason.length > 0, '必须给出原因');
  } finally { await proxy.stop(); await dead.close(); }
});

test('缺口8：心跳/空增量不算语义进展（frameCarriesContent）', () => {
  assert.equal(frameCarriesContent(': keepalive'), false, 'SSE 注释不是进展');
  assert.equal(frameCarriesContent(''), false);
  assert.equal(frameCarriesContent('[DONE]'), false);
  assert.equal(frameCarriesContent(JSON.stringify({ choices: [{ delta: { role: 'assistant' } }] })), false, '仅 role 不算');
  assert.equal(frameCarriesContent(JSON.stringify({ choices: [{ delta: {} }] })), false);
  assert.equal(frameCarriesContent(JSON.stringify({ usage: { total_tokens: 5 } })), false, 'usage 不算');
  assert.equal(frameCarriesContent(JSON.stringify({ type: 'message_start' })), false);
  assert.equal(frameCarriesContent(JSON.stringify({ choices: [{ delta: { content: '你' } }] })), true);
  assert.equal(frameCarriesContent(JSON.stringify({ choices: [{ delta: { reasoning_content: '想' } }] })), true, '思考也是有效输出');
  assert.equal(frameCarriesContent(JSON.stringify({ choices: [{ delta: { tool_calls: [{ id: 't' }] } }] })), true);
  assert.equal(frameCarriesContent(JSON.stringify({ type: 'content_block_delta', delta: { text: 'x' } })), true, 'Anthropic 文本');
  assert.equal(frameCarriesContent(JSON.stringify({ type: 'content_block_delta', delta: { thinking: 'x' } })), true, 'Anthropic 思考');
  assert.equal(frameCarriesContent(JSON.stringify({ type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '{' } })), true);
  assert.equal(frameCarriesContent(JSON.stringify({ type: 'response.output_text.delta', delta: 'x' })), true);
});

test('缺口8：只有心跳的流不会一直等下去（首个内容期限触发）', async () => {
  const upstream = await fakeUpstream({
    'POST /v1/chat/completions': (req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      // 每 40ms 发一次心跳，但永远没有内容
      const timer = setInterval(() => { try { res.write(': ping\n\n'); } catch { clearInterval(timer); } }, 40);
      res.on('close', () => clearInterval(timer));
    },
  });
  const dir = tmpRoot();
  const config = loadProxyConfig({ file: path.join(dir, 'c.json'), upstream: upstream.url, lanes: ['a/b'], port: 0, host: '127.0.0.1' });
  const proxyKey = loadOrCreateKey(path.join(dir, 'proxy.key.json'));
  // 用可配置期限把 45 秒压到 400ms，测试仍然验证同一段代码路径。
  const proxy = await startProxyServer(config, proxyKey, { timings: { firstContentMs: 400, totalBudgetMs: 10_000, semanticIdleMs: 10_000 } });
  try {
    const started = Date.now();
    const response = await fetch(`http://127.0.0.1:${proxy.port}/v1/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${proxyKey}` },
      body: JSON.stringify({ model: 'a/b', stream: true, messages: [] }),
    });
    const text = await response.text();
    const elapsed = Date.now() - started;
    assert.match(text, /UPSTREAM_NO_CONTENT/, '心跳不断续期间必须按首个内容期限中止并说明原因');
    assert.ok(elapsed >= 350 && elapsed < 5000, `应在首个内容期限附近结束（实际 ${elapsed}ms），而不是等到总预算`);
    assert.equal(proxy.stats.upstream.idleTimeouts, 1);
  } finally { await proxy.stop(); await upstream.close(); }
});

test('缺口8：有真实内容的流不会被首个内容期限误杀', async () => {
  const upstream = await fakeUpstream({
    'POST /v1/chat/completions': (req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': ping\n\n');
      setTimeout(() => {
        res.write('data: {"choices":[{"delta":{"content":"a"}}]}\n\n');
        setTimeout(() => { res.write('data: [DONE]\n\n'); res.end(); }, 300);
      }, 200);
    },
  });
  const dir = tmpRoot();
  const config = loadProxyConfig({ file: path.join(dir, 'c.json'), upstream: upstream.url, lanes: ['a/b'], port: 0, host: '127.0.0.1' });
  const proxyKey = loadOrCreateKey(path.join(dir, 'proxy.key.json'));
  const proxy = await startProxyServer(config, proxyKey, { timings: { firstContentMs: 400, totalBudgetMs: 10_000, semanticIdleMs: 10_000 } });
  try {
    const response = await fetch(`http://127.0.0.1:${proxy.port}/v1/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${proxyKey}` },
      body: JSON.stringify({ model: 'a/b', stream: true, messages: [] }),
    });
    const text = await response.text();
    assert.match(text, /"content":"a"/);
    assert.equal(text.includes('UPSTREAM_NO_CONTENT'), false, '已有内容就不该被判无内容');
  } finally { await proxy.stop(); await upstream.close(); }
});

test('缺口7：流式结束后 inflight 归零，停止服务能收尾活动流', async () => {
  const upstream = await fakeUpstream({
    'POST /v1/chat/completions': (req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"a"}}]}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    },
  });
  const dir = tmpRoot();
  const config = loadProxyConfig({ file: path.join(dir, 'c.json'), upstream: upstream.url, lanes: ['a/b'], port: 0, host: '127.0.0.1' });
  const proxyKey = loadOrCreateKey(path.join(dir, 'proxy.key.json'));
  const proxy = await startProxyServer(config, proxyKey);
  try {
    const response = await jsonRequest(proxy, '/v1/chat/completions', { model: 'a/b', stream: true, messages: [] }, { key: proxyKey });
    await response.text();
    // close 事件在下一个 tick 才跑完，轮询而不是赌一个固定延时。
    let active;
    for (let i = 0; i < 40; i += 1) {
      active = (await (await jsonRequest(proxy, '/stats', undefined, { key: proxyKey })).json()).active;
      if (active === 0) break;
      await delay(25);
    }
    assert.equal(active, 0, '流结束后 inflight 必须清空');
  } finally { await proxy.stop(); await upstream.close(); }
});

test('缺口7：非流式超大响应在累积过程中就被拒，不等到读满内存', async () => {
  const upstream = await fakeUpstream({
    'POST /v1/chat/completions': (req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      const chunk = 'x'.repeat(1024 * 1024);
      for (let i = 0; i < 80; i += 1) res.write(chunk); // 80MB，超过 64MB 上限
      res.end();
    },
  });
  const dir = tmpRoot();
  const config = loadProxyConfig({ file: path.join(dir, 'c.json'), upstream: upstream.url, lanes: ['a/b'], port: 0, host: '127.0.0.1' });
  const proxyKey = loadOrCreateKey(path.join(dir, 'proxy.key.json'));
  const proxy = await startProxyServer(config, proxyKey);
  try {
    const response = await jsonRequest(proxy, '/v1/chat/completions', { model: 'a/b', messages: [] }, { key: proxyKey });
    assert.equal(response.status, 502);
    assert.equal((await response.json()).error.code, 'UPSTREAM_RESPONSE_TOO_LARGE');
  } finally { await proxy.stop(); await upstream.close(); }
});

test('缺口3：轮换 Key 后运行中的鉴权器立即拒绝旧 Key', async () => {
  const upstream = await fakeUpstream({ 'GET /v1/models': (req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [] })); } });
  const dir = tmpRoot();
  const config = loadProxyConfig({ file: path.join(dir, 'c.json'), upstream: upstream.url, lanes: [], port: 0, host: '127.0.0.1' });
  const oldKey = loadOrCreateKey(path.join(dir, 'proxy.key.json'));
  const proxy = await startProxyServer(config, oldKey);
  try {
    assert.equal((await fetch(`http://127.0.0.1:${proxy.port}/stats`, { headers: { authorization: `Bearer ${oldKey}` } })).status, 200, '旧 Key 轮换前应可用');
    const newKey = loadOrCreateKey(path.join(dir, 'proxy.key.json'), { rotate: true });
    assert.notEqual(newKey, oldKey);
    proxy.setKey(newKey);
    assert.equal((await fetch(`http://127.0.0.1:${proxy.port}/stats`, { headers: { authorization: `Bearer ${oldKey}` } })).status, 401, '轮换后旧 Key 必须立即失效');
    assert.equal((await fetch(`http://127.0.0.1:${proxy.port}/stats`, { headers: { authorization: `Bearer ${newKey}` } })).status, 200, '新 Key 立即生效');
  } finally { await proxy.stop(); await upstream.close(); }
});

test('缺口6：请求路径不读磁盘——target key 由启动期解析', async () => {
  const upstream = await fakeUpstream({ 'POST /v1/chat/completions': (req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] })); } });
  const dir = tmpRoot();
  const keyFile = path.join(dir, 'gateway-key');
  fs.writeFileSync(keyFile, 'from-file');
  const config = loadProxyConfig({
    file: path.join(dir, 'c.json'), upstream: 'http://127.0.0.1:9',
    targets: { channels: { url: upstream.url, keyEnv: 'BFY_TEST_NOKEY', keyFile } },
    lanes: ['channels|a/b'], port: 0, host: '127.0.0.1',
  });
  const proxyKey = loadOrCreateKey(path.join(dir, 'proxy.key.json'));
  const proxy = await startProxyServer(config, proxyKey);
  try {
    assert.equal(config.targets.channels.key, 'from-file', '启动期应已解析出 key');
    // 启动后改文件内容：请求仍用内存里的旧值，证明请求期没有读盘
    fs.writeFileSync(keyFile, 'changed-after-start');
    const response = await jsonRequest(proxy, '/v1/chat/completions', { model: 'a/b', messages: [] }, { key: proxyKey });
    assert.equal(response.status, 200);
    assert.equal(upstream.hits[0].authorization, 'Bearer from-file', '请求期不得重新读文件');
    // 显式刷新后才更新
    proxy.refreshTargets({ BFY_TEST_NOKEY: '' });
    assert.equal(config.targets.channels.key, 'changed-after-start');
  } finally { await proxy.stop(); await upstream.close(); }
});

test('缺口7：停止服务时有界收尾并返回是否真正关闭', async () => {
  const upstream = await fakeUpstream({});
  const dir = tmpRoot();
  const config = loadProxyConfig({ file: path.join(dir, 'c.json'), upstream: upstream.url, lanes: [], port: 0, host: '127.0.0.1' });
  const proxyKey = loadOrCreateKey(path.join(dir, 'proxy.key.json'));
  const proxy = await startProxyServer(config, proxyKey);
  const result = await proxy.stop();
  assert.equal(result.closed, true, '无连接时应确认已关闭');
  await upstream.close();
});

test('loadProxyConfig：文件 > 覆盖参数合并；空 lanes 不覆盖存储配置', () => {
  const dir = tmpRoot();
  const file = path.join(dir, 'proxy.config.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, upstream: 'http://127.0.0.1:19999', lanes: ['qodercn/kept-free'], port: 18999, upstreamKeyEnv: 'MY_ENV' }));
  const fromFile = loadProxyConfig({ file });
  assert.equal(fromFile.upstream, 'http://127.0.0.1:19999');
  assert.deepEqual(fromFile.lanes, ['qodercn/kept-free']);
  assert.equal(fromFile.port, 18999);
  assert.equal(fromFile.upstreamKeyEnv, 'MY_ENV');
  const keep = loadProxyConfig({ file, lanes: [] });
  assert.deepEqual(keep.lanes, ['qodercn/kept-free']);
  const override = loadProxyConfig({ file, lanes: ['trae/deepseek-v4.1-flash'] });
  assert.deepEqual(override.lanes, ['trae/deepseek-v4.1-flash']);
  const corrupted = path.join(tmpRoot(), 'bad.json');
  fs.writeFileSync(corrupted, '{broken');
  assert.throws(() => loadProxyConfig({ file: corrupted }), error => error?.code === 'PROXY_CONFIG_UNREADABLE');
  const missing = loadProxyConfig({ file: path.join(tmpRoot(), 'nope.json') });
  assert.equal(missing.upstream, 'http://127.0.0.1:18899');
});

test('defaultProxyConfigFile 跟随 DSH_HOME', () => {
  const dir = tmpRoot();
  process.env.DSH_HOME = dir;
  try { assert.equal(defaultProxyConfigFile(), path.join(dir, 'baifanyu-ofm', 'proxy.config.json')); }
  finally { delete process.env.DSH_HOME; }
});

test('CLI serve 冒烟：启动、健康探针、退出', async () => {
  const dir = tmpRoot();
  const bin = path.resolve(import.meta.dirname, '..', 'bin', 'bfy-ofm.mjs');
  const child = spawn(process.execPath, [bin, 'serve', '--proxy-config', path.join(dir, 'proxy.config.json'), '--proxy-port', '0', '--lanes', 'qodercn/deepseek-v4.1-flash-free'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  child.stdout.on('data', c => { stdout += c; });
  // CLI 输出是多行 pretty JSON；从第一个 { 起解析，未闭合按未就绪继续等。
  const extractJson = () => {
    const start = stdout.indexOf('{');
    if (start < 0) return null;
    try { return JSON.parse(stdout.slice(start)); } catch { return null; }
  };
  try {
    let announced = null;
    for (let i = 0; i < 100 && !announced; i++) { await delay(100); announced = extractJson(); }
    assert.equal(announced?.ok, true, `serve 未输出启动 JSON：${stdout}`);
    assert.equal(announced.service, 'baifanyu-ofm-proxy');
    const health = await fetch(`http://127.0.0.1:${announced.port}/health`);
    assert.equal((await health.json()).service, 'baifanyu-ofm-proxy');
    assert.equal(fs.existsSync(announced.keyFile), true);
    let stoppedSentinel = false;
    child.kill('SIGINT');
    // Windows 上 kill(SIGINT) 是无条件终止，handler 不运行；等待进程退出即算收尾成功。
    const exited = await Promise.race([
      new Promise(resolve => child.once('exit', () => resolve(true))),
      delay(5000).then(() => false),
    ]);
    assert.equal(exited, true);
    stoppedSentinel = true;
  } finally { child.kill('SIGKILL'); }
});
