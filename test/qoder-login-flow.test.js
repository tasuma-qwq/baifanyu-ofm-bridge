// P1-2 端到端（离线）：渠道登记 → /login/start → 轮询 → 提交 → 账号出现。
//
// 用假 fetcher 顶替 Qoder 的轮询端点，验证「接入协议后管理接口这条路真的通」，
// 而不是只有协议函数单测通过。不触网、不用真实账号。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { createProxySettingsApi } from '../src/proxy-page-api.js';
import { createAccountStore } from '../src/accounts/store.js';
import { createLoginFlowManager, FLOW_STATE } from '../src/accounts/login-flows.js';
import { registerBuiltinChannels, __resetRegisteredChannels } from '../src/channels/index.js';
import { listChannels } from '../src/channels/registry.js';

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bfy-qoder-e2e-'));

async function serve(api) {
  const server = http.createServer((req, res) => api(req, res));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const call = async (routePath, { method = 'GET', body } = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${routePath}`, {
      method,
      headers: {
        host: `127.0.0.1:${port}`,
        'sec-fetch-site': 'same-origin',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  return { call, close: () => new Promise(r => server.close(r)) };
}

/** 假的 Qoder 轮询：前 N 次 404（用户还没授权），然后返回 token。 */
function qoderFetcher({ notFoundTimes = 2, token = {} } = {}) {
  const calls = [];
  let polls = 0;
  const fetcher = async (url) => {
    calls.push(url);
    polls += 1;
    if (polls <= notFoundTimes) return { status: 404, ok: false, json: async () => ({ errorCode: 'NotFound' }) };
    return {
      status: 200,
      ok: true,
      json: async () => ({ token: 'ACCESS-TOKEN', refresh_token: 'REFRESH-TOKEN', user_id: 'uid-1', user_name: '测试账号', expires_at: Date.now() + 3_600_000, ...token }),
    };
  };
  return { fetcher, calls };
}

test('已接入渠道出现在能力列表里，未接入的仍明确拒绝', async () => {
  __resetRegisteredChannels();
  registerBuiltinChannels({
    fetcher: async () => ({ status: 404, ok: false, json: async () => ({}) }),
    qoder: { pollIntervalMs: 1 },
    trae: { preferredPort: 0 },
  });
  const dir = tmpDir();
  const accounts = createAccountStore({ dir });
  const flows = createLoginFlowManager({ ttlMs: 60_000 });
  const api = createProxySettingsApi({ configFile: path.join(dir, 'proxy.config.json'), dshHome: dir, accounts, flows, owner: 'p' });
  const server = await serve(api);
  try {
    const channels = (await server.call('/api/baifanyu-ofm/account-channels')).body.channels;
    const byId = Object.fromEntries(channels.map(c => [c.id, c]));
    assert.equal(byId.qodercn.implemented, true, 'Qoder CN 应已接入');
    assert.equal(byId.qoder.implemented, true, 'Qoder 国际版共用同一协议，也应已接入');
    assert.equal(byId.qoder.stable, false, '国际版推理端点已失效，不能标为稳定');
    assert.equal(byId.trae.implemented, true, 'TRAE 本机回调已接入');
    assert.equal(byId.trae.remoteWeb, false, 'TRAE 依赖本机回调，远程 Web 不支持');

    // 未知渠道仍然拒绝
    const unknown = await server.call('/api/baifanyu-ofm/login/start', { method: 'POST', body: { channel: 'nope' } });
    assert.equal(unknown.status, 409);
    assert.equal(unknown.body.error, 'login-unavailable');
  } finally { await server.close(); }
});

test('端到端：CN 授权 → 轮询 404 继续 → 成功 → 提交 → 账号入库且不含凭据', async () => {
  __resetRegisteredChannels();
  const { fetcher, calls } = qoderFetcher({ notFoundTimes: 2 });
  registerBuiltinChannels({ fetcher, qoder: { pollIntervalMs: 2, timeoutMs: 20_000 } });

  const dir = tmpDir();
  const accounts = createAccountStore({ dir });
  const flows = createLoginFlowManager({ ttlMs: 60_000 });
  const saved = new Map();
  const api = createProxySettingsApi({
    configFile: path.join(dir, 'proxy.config.json'), dshHome: dir, accounts, flows, owner: 'p',
    saveCredential: async (ref, secret) => { saved.set(ref, secret); },
  });
  const server = await serve(api);
  try {
    const started = await server.call('/api/baifanyu-ofm/login/start', { method: 'POST', body: { channel: 'qodercn' } });
    assert.equal(started.status, 200);
    assert.match(started.body.loginUrl, /^https:\/\/qoder\.cn\/device\/selectAccounts\?/);
    assert.equal(started.body.method, 'device');
    assert.equal(started.body.state, FLOW_STATE.PENDING);

    // 观察直到不再是 pending
    let flow;
    for (let i = 0; i < 200; i += 1) {
      flow = (await server.call(`/api/baifanyu-ofm/login/${started.body.flowId}`)).body;
      if (flow.state !== FLOW_STATE.PENDING) break;
      await delay(10);
    }
    assert.equal(flow.state, FLOW_STATE.SUCCEEDED, `流程未成功：${JSON.stringify(flow)}`);
    assert.ok(calls.length >= 3, `应至少轮询三次（两次 404 + 一次成功），实际 ${calls.length}`);
    assert.ok(calls[0].startsWith('https://openapi.qoder.com.cn/api/v1/deviceToken/poll?'), '轮询必须打 CN 的 openApiBase');

    const committed = await server.call(`/api/baifanyu-ofm/login/${started.body.flowId}/commit`, { method: 'POST' });
    assert.equal(committed.status, 200);

    const list = (await server.call('/api/baifanyu-ofm/accounts')).body;
    assert.equal(list.accounts.length, 1);
    assert.equal(list.accounts[0].channel, 'qodercn');
    assert.equal(list.accounts[0].label, '测试账号');
    assert.equal(list.accounts[0].state, 'connected');
    assert.equal(list.accounts[0].refreshable, true);
    assert.equal(list.summary.connected, 1);
    assert.equal(list.summary.verified, 0, '连接成功不等于调用验证通过');
    assert.equal(saved.size, 1, '凭据必须写进宿主 credentials');

    // 索引与接口都不得出现凭据本体
    assert.equal(JSON.stringify(list).includes('ACCESS-TOKEN'), false);
    assert.equal(JSON.stringify(list).includes('REFRESH-TOKEN'), false);
    const raw = fs.readFileSync(accounts.file, 'utf8');
    assert.equal(raw.includes('ACCESS-TOKEN'), false);
  } finally { await server.close(); }
});

test('端到端：用户在授权前取消 → 流程 cancelled、渠道轮询停止、账号不产生', async () => {
  __resetRegisteredChannels();
  const { fetcher, calls } = qoderFetcher({ notFoundTimes: 1_000 }); // 永远 404
  registerBuiltinChannels({ fetcher, qoder: { pollIntervalMs: 50, timeoutMs: 60_000 } });

  const dir = tmpDir();
  const accounts = createAccountStore({ dir });
  const flows = createLoginFlowManager({ ttlMs: 60_000 });
  const api = createProxySettingsApi({ configFile: path.join(dir, 'proxy.config.json'), dshHome: dir, accounts, flows, owner: 'p' });
  const server = await serve(api);
  try {
    const started = await server.call('/api/baifanyu-ofm/login/start', { method: 'POST', body: { channel: 'qodercn' } });
    await delay(60);
    const cancelled = await server.call(`/api/baifanyu-ofm/login/${started.body.flowId}/cancel`, { method: 'POST' });
    assert.equal(cancelled.status, 200);
    const afterCancel = calls.length;
    await delay(200);
    assert.equal(calls.length, afterCancel, '取消后不得继续打上游');

    const flow = (await server.call(`/api/baifanyu-ofm/login/${started.body.flowId}`)).body;
    assert.equal(flow.state, FLOW_STATE.CANCELLED);

    const commit = await server.call(`/api/baifanyu-ofm/login/${started.body.flowId}/commit`, { method: 'POST' });
    assert.equal(commit.status, 409);
    assert.equal(accounts.listPublic().length, 0, '取消后不得产生账号');
  } finally { await server.close(); }
});

test('登记幂等：重复调用不会重复注册，也不会重置已登记渠道', () => {
  __resetRegisteredChannels();
  const first = registerBuiltinChannels({ fetcher: async () => ({ status: 404, ok: false, json: async () => ({}) }), trae: { preferredPort: 0 } });
  const second = registerBuiltinChannels({ fetcher: async () => ({ status: 404, ok: false, json: async () => ({}) }), trae: { preferredPort: 0 } });
  assert.deepEqual(first, ['qodercn', 'qoder', 'trae']);
  assert.deepEqual(second, [], '重复登记应返回空列表');
  assert.equal(listChannels().filter(c => c.implemented).length, 3);
});
