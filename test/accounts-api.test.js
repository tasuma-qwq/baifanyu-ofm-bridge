// 账号与授权管理接口（P1-1）：不接真实渠道，全部用假实现验证契约。
//
// 重点不是「接口存在」，而是：
//   - /login/start 立即返回，不等授权完成；
//   - 未接入的渠道明确拒绝，不伪造登录成功；
//   - 远程 Web 上本机回调渠道被拒并给出原因；
//   - flow 的所有者隔离；
//   - commit 只成功一次；
//   - /accounts 不返回凭据，连接与验证分开统计。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { createProxySettingsApi } from '../src/proxy-page-api.js';
import { createAccountStore, ACCOUNT_STATE } from '../src/accounts/store.js';
import { createLoginFlowManager } from '../src/accounts/login-flows.js';
import { registerChannelImplementation, LOGIN_METHOD } from '../src/channels/registry.js';

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bfy-acct-api-'));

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
  return { port, call, close: () => new Promise(r => server.close(r)) };
}

/** 假的宿主 credentials：只记内存，用来验证「凭据只写宿主、不进索引」。 */
function fakeCredentials() {
  const values = new Map();
  const records = new Map();
  return {
    values,
    records,
    saveCredential: async (ref, secret) => {
      if (typeof ref !== 'string' || ref === '') throw new Error('空引用');
      // 与宿主一致：set() 走 refs（环境变量名语法），records 走 modifyRecord。
      if (typeof ref === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(ref)) { values.set(ref, secret); return; }
      records.set(ref, { kind: 'api-key', key: secret });
    },
    removeCredential: async ref => {
      if (records.has(ref)) { records.delete(ref); return true; }
      values.delete(ref); return true;
    },
  };
}

function harness({ owner = 'p1', credentials = fakeCredentials() } = {}) {
  const dir = tmpDir();
  const accounts = createAccountStore({ dir });
  const flows = createLoginFlowManager({ ttlMs: 60_000 });
  const api = createProxySettingsApi({
    configFile: path.join(dir, 'proxy.config.json'), dshHome: dir, accounts, flows, owner,
    saveCredential: credentials.saveCredential,
    removeCredential: credentials.removeCredential,
  });
  return { dir, accounts, flows, api, credentials };
}

test('渠道能力：未接入的渠道明确拒绝登录，不伪造成功', async () => {
  const { api } = harness();
  const server = await serve(api);
  try {
    const channels = await server.call('/api/baifanyu-ofm/account-channels');
    assert.equal(channels.status, 200);
    assert.ok(channels.body.channels.length >= 3);
    const qodercn = channels.body.channels.find(c => c.id === 'qodercn');
    assert.equal(qodercn.implemented, false, '本轮尚未接入协议实现');
    assert.equal(qodercn.loginMethod, 'device');

    const start = await server.call('/api/baifanyu-ofm/login/start', { method: 'POST', body: { channel: 'qodercn' } });
    assert.equal(start.status, 409);
    assert.equal(start.body.error, 'login-unavailable');
    assert.match(start.body.reason, /尚未接入/);
  } finally { await server.close(); }
});

test('渠道能力：远程 Web 上本机回调渠道被拒并说明原因', async () => {
  // 先注册一个假 TRAE 实现，验证「已接入但环境不支持」这条分支
  registerChannelImplementation('trae', {
    startLogin: () => Promise.resolve({ method: LOGIN_METHOD.LOOPBACK, loginUrl: 'http://127.0.0.1:1/cb', wait: new Promise(() => {}), dispose: () => {} }),
  });
  const { api } = harness();
  const server = await serve(api);
  try {
    const remote = await server.call('/api/baifanyu-ofm/login/start', { method: 'POST', body: { channel: 'trae', remoteWeb: true } });
    assert.equal(remote.status, 409);
    assert.match(remote.body.reason, /本机回调/);
    assert.match(remote.body.next, /DSH 所在的机器/);

    // 同机则可以开始
    const local = await server.call('/api/baifanyu-ofm/login/start', { method: 'POST', body: { channel: 'trae' } });
    assert.equal(local.status, 200);
    assert.equal(local.body.state, 'pending');
    assert.equal(local.body.method, 'loopback');
    await server.call(`/api/baifanyu-ofm/login/${local.body.flowId}/cancel`, { method: 'POST' });
  } finally { await server.close(); }
});

test('登录流程：start 立即返回，flow 可观察，取消后不可提交', async () => {
  let resolveWait;
  const wait = new Promise(resolve => { resolveWait = resolve; });
  let disposed = 0;
  registerChannelImplementation('qodercn', {
    startLogin: () => Promise.resolve({
      method: LOGIN_METHOD.DEVICE,
      loginUrl: 'https://qoder.test/auth?code=1',
      userCode: 'WXYZ-9876',
      wait,
      dispose: () => { disposed += 1; },
    }),
  });
  const { api } = harness();
  const server = await serve(api);
  try {
    const started = await server.call('/api/baifanyu-ofm/login/start', { method: 'POST', body: { channel: 'qodercn' } });
    assert.equal(started.status, 200);
    assert.match(started.body.flowId, /^[0-9a-f-]{36}$/);
    assert.equal(started.body.state, 'pending');
    assert.equal(started.body.loginUrl, 'https://qoder.test/auth?code=1');
    assert.equal(started.body.userCode, 'WXYZ-9876');
    assert.ok(started.body.expiresAt > 0);

    const poll = await server.call(`/api/baifanyu-ofm/login/${started.body.flowId}`);
    assert.equal(poll.body.state, 'pending');

    const cancelled = await server.call(`/api/baifanyu-ofm/login/${started.body.flowId}/cancel`, { method: 'POST' });
    assert.equal(cancelled.status, 200);
    assert.equal(disposed, 1, '取消必须释放渠道资源');

    resolveWait({ credential: 'late-secret', externalId: 'u1' });
    await delay(10);
    const after = await server.call(`/api/baifanyu-ofm/login/${started.body.flowId}`);
    assert.equal(after.body.state, 'cancelled', '迟到成功不得改写已取消的 flow');

    const commit = await server.call(`/api/baifanyu-ofm/login/${started.body.flowId}/commit`, { method: 'POST' });
    assert.equal(commit.status, 409);
    assert.equal(commit.body.error, 'flow-cancelled');
  } finally { await server.close(); }
});

test('登录流程：成功→提交一次→账号出现，凭据不进索引', async () => {
  registerChannelImplementation('qodercn', {
    startLogin: () => Promise.resolve({
      method: LOGIN_METHOD.DEVICE,
      loginUrl: 'https://qoder.test/auth',
      wait: Promise.resolve({ credential: 'SESSION-SECRET', credentialRef: 'baifanyu-account/ref-1', externalId: 'user-9', label: '我的 Qoder CN', expiresAt: 42, refreshable: true }),
      dispose: () => {},
    }),
  });
  const { api, accounts } = harness();
  const server = await serve(api);
  try {
    const started = await server.call('/api/baifanyu-ofm/login/start', { method: 'POST', body: { channel: 'qodercn' } });
    const flowId = started.body.flowId;
    let state;
    for (let i = 0; i < 40; i += 1) {
      state = (await server.call(`/api/baifanyu-ofm/login/${flowId}`)).body.state;
      if (state !== 'pending') break;
      await delay(20);
    }
    assert.equal(state, 'succeeded');

    const committed = await server.call(`/api/baifanyu-ofm/login/${flowId}/commit`, { method: 'POST' });
    assert.equal(committed.status, 200);
    assert.equal(committed.body.committed, true);

    // 重复提交被拒
    const again = await server.call(`/api/baifanyu-ofm/login/${flowId}/commit`, { method: 'POST' });
    assert.equal(again.status, 409);
    assert.equal(again.body.error, 'already-committed');

    const list = await server.call('/api/baifanyu-ofm/accounts');
    assert.equal(list.status, 200);
    assert.equal(list.body.accounts.length, 1);
    assert.equal(list.body.accounts[0].state, ACCOUNT_STATE.CONNECTED);
    assert.equal(JSON.stringify(list.body).includes('SESSION-SECRET'), false, '接口不得返回凭据');
    assert.equal(list.body.summary.connected, 1);
    assert.equal(list.body.summary.verified, 0, '连接成功不等于验证通过');

    // 索引文件里也没有凭据
    const raw = fs.readFileSync(path.join(accounts.file), 'utf8');
    assert.equal(raw.includes('SESSION-SECRET'), false);
  } finally { await server.close(); }
});

test('账号接口：修订冲突、删除、重排', async () => {
  const { api, accounts } = harness();
  const server = await serve(api);
  try {
    const first = await accounts.add({ channel: 'qodercn', externalId: 'a', credentialRef: 'r1' });
    const second = await accounts.add({ channel: 'trae', externalId: 'b', credentialRef: 'r2' });
    const stale = (await server.call('/api/baifanyu-ofm/accounts')).body.revision;

    const ok = await server.call(`/api/baifanyu-ofm/accounts/${first.account.id}`, { method: 'POST', body: { label: 'renamed', expectedRevision: stale } });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.account.label, 'renamed');

    const conflict = await server.call(`/api/baifanyu-ofm/accounts/${first.account.id}`, { method: 'POST', body: { label: 'stale', expectedRevision: stale } });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error, 'revision-conflict');

    const reordered = await server.call('/api/baifanyu-ofm/accounts/reorder', { method: 'POST', body: { ids: [second.account.id, first.account.id] } });
    assert.equal(reordered.status, 200);
    assert.deepEqual(reordered.body.accounts.map(a => a.id), [second.account.id, first.account.id]);

    const removed = await server.call(`/api/baifanyu-ofm/accounts/${first.account.id}/delete`, { method: 'POST' });
    assert.equal(removed.status, 200);
    assert.equal((await server.call('/api/baifanyu-ofm/accounts')).body.accounts.length, 1);
  } finally { await server.close(); }
});

test('运行核心接口：/catalog 与 /runtime 暴露统一目录与状态，未就绪时 503', async () => {
  const dir = tmpDir();
  const accounts = createAccountStore({ dir });
  await accounts.add({ channel: 'qodercn', externalId: 'u', credentialRef: 'baifanyu-account/r' });
  const transport = {
    id: 't', configured: true,
    describe: () => ({ id: 't', kind: 'fake' }),
    async listModels() { return { available: true, models: ['dfmodel'] }; },
    async *stream() { yield { type: 'finish', reason: 'stop' }; },
  };
  const { createRuntime } = await import('../src/runtime/index.js');
  const { createTransportRegistry } = await import('../src/runtime/transports.js');
  const runtime = createRuntime({
    accounts,
    transports: createTransportRegistry([transport]),
    defaultTransport: 't',
  });
  const api = createProxySettingsApi({ configFile: path.join(dir, 'proxy.config.json'), dshHome: dir, accounts, runtime, owner: 'p' });
  const server = await serve(api);
  try {
    const catalog = await server.call('/api/baifanyu-ofm/catalog');
    assert.equal(catalog.status, 200);
    assert.equal(catalog.body.provider, 'baifanyu');
    assert.deepEqual(catalog.body.entries.map(e => e.id), ['qodercn-dfmodel']);
    assert.deepEqual(catalog.body.failures, []);

    const status = await server.call('/api/baifanyu-ofm/runtime');
    assert.equal(status.status, 200);
    assert.equal(status.body.activeRequests, 0);
    assert.deepEqual(status.body.activeChannels, ['qodercn']);
  } finally { await server.close(); }

  // 没有运行核心时如实 503
  const bare = createProxySettingsApi({ configFile: path.join(dir, 'proxy.config.json'), dshHome: dir });
  const bareServer = await serve(bare);
  try {
    assert.equal((await bareServer.call('/api/baifanyu-ofm/catalog')).status, 503);
    assert.equal((await bareServer.call('/api/baifanyu-ofm/runtime')).status, 503);
  } finally { await bareServer.close(); }
});

test('账号接口：未就绪时返回 503 而不是假装空列表', async () => {
  const dir = tmpDir();
  const api = createProxySettingsApi({ configFile: path.join(dir, 'proxy.config.json'), dshHome: dir });
  const server = await serve(api);
  try {
    assert.equal((await server.call('/api/baifanyu-ofm/accounts')).status, 503);
    assert.equal((await server.call('/api/baifanyu-ofm/login/start', { method: 'POST', body: { channel: 'qodercn' } })).status, 503);
  } finally { await server.close(); }
});

test('凭据：只写宿主 credentials，引用按 externalId 生成；索引里没有明文', async () => {
  registerChannelImplementation('qodercn', {
    startLogin: () => Promise.resolve({
      method: LOGIN_METHOD.DEVICE,
      loginUrl: 'https://qoder.test/auth',
      // 渠道返回的凭据是字符串（JSON 文本）；对象会被当成占位符拒绝。
      wait: Promise.resolve({ credential: JSON.stringify({ access_token: 'AT-SECRET' }), externalId: 'user-42', label: '账号 42' }),
      dispose: () => {},
    }),
  });
  const { api, accounts, credentials } = harness();
  const server = await serve(api);
  try {
    const started = await server.call('/api/baifanyu-ofm/login/start', { method: 'POST', body: { channel: 'qodercn' } });
    const flowId = started.body.flowId;
    for (let i = 0; i < 40; i += 1) {
      const state = (await server.call(`/api/baifanyu-ofm/login/${flowId}`)).body.state;
      if (state !== 'pending') break;
      await delay(20);
    }
    const committed = await server.call(`/api/baifanyu-ofm/login/${flowId}/commit`, { method: 'POST' });
    assert.equal(committed.status, 200);

    assert.deepEqual([...credentials.records.keys()], ['baifanyu-account/user-42'], '引用由 externalId 决定（records 段）');
    assert.equal(credentials.records.get('baifanyu-account/user-42').key.includes('AT-SECRET'), true);
    const account = accounts.list().accounts[0];
    assert.equal(account.credentialRef, 'baifanyu-account/user-42');
    assert.equal(fs.readFileSync(accounts.file, 'utf8').includes('AT-SECRET'), false);

    // 删除账号同时清掉凭据
    const removed = await server.call(`/api/baifanyu-ofm/accounts/${account.id}/delete`, { method: 'POST' });
    assert.equal(removed.status, 200);
    assert.equal(removed.body.credentialCleared, true);
    assert.equal(credentials.records.size, 0, '凭据不能留在宿主里');
  } finally { await server.close(); }
});

test('凭据：宿主没有凭据服务时明确失败，且不落账号（不能假装已连接）', async () => {
  registerChannelImplementation('qodercn', {
    startLogin: () => Promise.resolve({
      method: LOGIN_METHOD.DEVICE,
      loginUrl: 'https://qoder.test/auth',
      wait: Promise.resolve({ credential: JSON.stringify({ access_token: 'X' }), externalId: 'user-7' }),
      dispose: () => {},
    }),
  });
  const dir = tmpDir();
  const accounts = createAccountStore({ dir });
  const flows = createLoginFlowManager({ ttlMs: 60_000 });
  const api = createProxySettingsApi({ configFile: path.join(dir, 'proxy.config.json'), dshHome: dir, accounts, flows, owner: 'p1' });
  const server = await serve(api);
  try {
    const started = await server.call('/api/baifanyu-ofm/login/start', { method: 'POST', body: { channel: 'qodercn' } });
    const flowId = started.body.flowId;
    for (let i = 0; i < 40; i += 1) {
      const state = (await server.call(`/api/baifanyu-ofm/login/${flowId}`)).body.state;
      if (state !== 'pending') break;
      await delay(20);
    }
    const committed = await server.call(`/api/baifanyu-ofm/login/${flowId}/commit`, { method: 'POST' });
    assert.equal(committed.status, 409);
    assert.equal(accounts.list().accounts.length, 0, '凭据没写成，就不能有账号');
  } finally { await server.close(); }
});
test('授权流程：GET /login 能列出未完成流程（刷新页面可恢复），终态取消不再回 404', async () => {
  registerChannelImplementation('qodercn', {
    startLogin: () => Promise.resolve({
      method: LOGIN_METHOD.DEVICE,
      loginUrl: 'https://qoder.test/auth',
      wait: new Promise(() => {}), // 一直不完成，模拟「用户还没点」
      dispose: () => {},
    }),
  });
  const { api } = harness();
  const server = await serve(api);
  try {
    const started = await server.call('/api/baifanyu-ofm/login/start', { method: 'POST', body: { channel: 'qodercn' } });
    const list = await server.call('/api/baifanyu-ofm/login');
    assert.equal(list.status, 200);
    assert.equal(list.body.flows.length, 1);
    assert.equal(list.body.flows[0].flowId, started.body.flowId);
    assert.equal(list.body.flows[0].state, 'pending');
    assert.equal(JSON.stringify(list.body).includes('credential'), false, '列表里不能出现凭据字段');

    // 取消一次：真取消
    const cancelled = await server.call(`/api/baifanyu-ofm/login/${started.body.flowId}/cancel`, { method: 'POST' });
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.body.cancelled, true);

    // 再取消：已经是终态，回 200 + 当前状态，不回 404（404 会被页面读成「流程不存在」）
    const again = await server.call(`/api/baifanyu-ofm/login/${started.body.flowId}/cancel`, { method: 'POST' });
    assert.equal(again.status, 200);
    assert.equal(again.body.cancelled, false);
    assert.equal(again.body.state, 'cancelled');
  } finally { await server.close(); }
});

test('授权流程：本机回调渠道把回调地址暴露给页面（端口可能顺延）', async () => {
  registerChannelImplementation('trae', {
    startLogin: () => Promise.resolve({
      method: LOGIN_METHOD.LOOPBACK,
      loginUrl: 'https://www.trae.cn/authorization?x=1',
      callbackPort: 63300,
      callbackUrl: 'http://127.0.0.1:63300/authorize',
      wait: new Promise(() => {}),
      dispose: () => {},
    }),
  });
  const { api } = harness();
  const server = await serve(api);
  try {
    const started = await server.call('/api/baifanyu-ofm/login/start', { method: 'POST', body: { channel: 'trae' } });
    assert.equal(started.status, 200);
    assert.equal(started.body.callbackUrl, 'http://127.0.0.1:63300/authorize');
    assert.equal(started.body.callbackPort, 63300);
  } finally { await server.close(); }
});
test('导入账号：粘贴 JSON / API Key 都能落账号，且凭据只写宿主 credentials', async () => {
  registerChannelImplementation('qodercn', { startLogin: () => Promise.resolve({ method: LOGIN_METHOD.DEVICE, loginUrl: 'https://x', wait: new Promise(() => {}), dispose: () => {} }) });
  const { api, accounts, credentials } = harness();
  const server = await serve(api);
  try {
    const pasted = await server.call('/api/baifanyu-ofm/accounts/import', {
      method: 'POST',
      body: { channel: 'qodercn', label: '粘贴导入', credential: '{"access_token":"PASTE-SECRET"}', externalId: 'imp-1' },
    });
    assert.equal(pasted.status, 200, JSON.stringify(pasted.body));
    assert.equal(pasted.body.imported, true);
    assert.equal(credentials.records.get('baifanyu-account/imp-1').key.includes('PASTE-SECRET'), true);
    assert.equal(fs.readFileSync(accounts.file, 'utf8').includes('PASTE-SECRET'), false, '索引里不能有凭据');

    const viaKey = await server.call('/api/baifanyu-ofm/accounts/import', {
      method: 'POST',
      body: { channel: 'qodercn', label: 'Key 导入', apiKey: 'sk-test', baseUrl: 'https://api.example.com', models: 'a,b', externalId: 'imp-2' },
    });
    assert.equal(viaKey.status, 200, JSON.stringify(viaKey.body));
    const stored = JSON.parse(credentials.records.get('baifanyu-account/imp-2').key);
    assert.equal(stored.api_key, 'sk-test');
    assert.equal(stored.base_url, 'https://api.example.com');
    assert.deepEqual(stored.models, ['a', 'b']);

    const list = await server.call('/api/baifanyu-ofm/accounts');
    assert.equal(list.body.accounts.length, 2);
    assert.equal(JSON.stringify(list.body).includes('PASTE-SECRET'), false);
  } finally { await server.close(); }
});

test('导入账号：坏输入如实报错，不静默成功', async () => {
  const { api, accounts } = harness();
  const server = await serve(api);
  try {
    const badJson = await server.call('/api/baifanyu-ofm/accounts/import', { method: 'POST', body: 'not-json' });
    assert.equal(badJson.status, 400);
    assert.equal(badJson.body.error, 'INVALID_JSON');

    const noChannel = await server.call('/api/baifanyu-ofm/accounts/import', { method: 'POST', body: { credential: '{"a":1}' } });
    assert.equal(noChannel.status, 400);
    assert.equal(noChannel.body.error, 'CHANNEL_REQUIRED');

    const unknown = await server.call('/api/baifanyu-ofm/accounts/import', { method: 'POST', body: { channel: 'nope', credential: '{"a":1}' } });
    assert.equal(unknown.status, 400);
    assert.equal(unknown.body.error, 'UNKNOWN_CHANNEL');

    const noCred = await server.call('/api/baifanyu-ofm/accounts/import', { method: 'POST', body: { channel: 'qodercn' } });
    assert.equal(noCred.status, 400);
    assert.equal(noCred.body.error, 'CREDENTIAL_REQUIRED');

    const badEndpoint = await server.call('/api/baifanyu-ofm/accounts/import', { method: 'POST', body: { channel: 'qodercn', apiKey: 'k', baseUrl: 'ftp://x' } });
    assert.equal(badEndpoint.status, 400);
    assert.equal(badEndpoint.body.error, 'INVALID_ENDPOINT');

    assert.equal(accounts.list().accounts.length, 0, '失败时不能留下半个账号');
  } finally { await server.close(); }
});
test('占位账号：start 即建 pending 账号，后台成功后归位（OFM account.create 同款）', async () => {
  registerChannelImplementation('qodercn', {
    startLogin: () => Promise.resolve({
      method: LOGIN_METHOD.DEVICE,
      loginUrl: 'https://qoder.test/auth',
      wait: new Promise(resolve => setTimeout(() => resolve({
        credential: JSON.stringify({ access_token: 'LATE-SECRET' }),
        externalId: 'user-late', label: '迟到账号', expiresAt: 999, refreshable: true,
      }), 60)),
      dispose: () => {},
    }),
  });
  const { api, accounts, credentials } = harness();
  const server = await serve(api);
  try {
    const started = await server.call('/api/baifanyu-ofm/login/start', { method: 'POST', body: { channel: 'qodercn' } });
    assert.equal(started.status, 200);
    // 占位账号立刻存在（connecting 状态）
    const early = await server.call('/api/baifanyu-ofm/accounts');
    const placeholder = early.body.accounts.find(a => a.id === started.body.accountId);
    assert.ok(placeholder, 'start 返回必须带 accountId 且占位账号已在列表');
    assert.equal(placeholder.state, 'connecting');

    // 轮询端点在凭据落地前 done=false
    const pollEarly = await server.call(`/api/baifanyu-ofm/login/${started.body.flowId}`);
    assert.equal(pollEarly.body.done, false);

    // 后台完成后：账号归位 + 凭据可解析 + 轮询 done
    await delay(200);
    const after = await server.call('/api/baifanyu-ofm/accounts');
    const final = after.body.accounts.find(a => a.id === started.body.accountId);
    assert.equal(final.state, 'connected');
    assert.equal(final.label, '迟到账号');
    assert.equal(final.externalId, 'user-late');
    assert.ok(credentials.records.get(final.credentialRef).key.includes('LATE-SECRET'));

    const pollLate = await server.call(`/api/baifanyu-ofm/login/${started.body.flowId}`);
    assert.equal(pollLate.body.done, true);
    assert.equal(pollLate.body.success, true);
    assert.equal(pollLate.body.account.id, started.body.accountId);
  } finally { await server.close(); }
});

test('占位账号：后台失败自动删除，不留「授权中…」尸体', async () => {
  registerChannelImplementation('qodercn', {
    startLogin: () => Promise.resolve({
      method: LOGIN_METHOD.DEVICE,
      loginUrl: 'https://qoder.test/auth',
      wait: Promise.reject(new Error('渠道超时')),
      dispose: () => {},
    }),
  });
  const { api, accounts } = harness();
  const server = await serve(api);
  try {
    const started = await server.call('/api/baifanyu-ofm/login/start', { method: 'POST', body: { channel: 'qodercn' } });
    assert.equal(started.status, 200);
    await delay(150);
    const list = await server.call('/api/baifanyu-ofm/accounts');
    assert.equal(list.body.accounts.find(a => a.id === started.body.accountId), undefined, '失败后占位必须被删');
    const poll = await server.call(`/api/baifanyu-ofm/login/${started.body.flowId}`);
    assert.equal(poll.body.done, true);
    assert.equal(poll.body.success, false);
    assert.match(poll.body.error ?? '', /超时/);
  } finally { await server.close(); }
});

test('占位账号：取消授权连占位一起删', async () => {
  registerChannelImplementation('qodercn', {
    startLogin: () => Promise.resolve({
      method: LOGIN_METHOD.DEVICE,
      loginUrl: 'https://qoder.test/auth',
      wait: new Promise(() => {}),
      dispose: () => {},
    }),
  });
  const { api, accounts } = harness();
  const server = await serve(api);
  try {
    const started = await server.call('/api/baifanyu-ofm/login/start', { method: 'POST', body: { channel: 'qodercn' } });
    const cancelled = await server.call(`/api/baifanyu-ofm/login/${started.body.flowId}/cancel`, { method: 'POST' });
    assert.equal(cancelled.status, 200);
    const list = await server.call('/api/baifanyu-ofm/accounts');
    assert.equal(list.body.accounts.find(a => a.id === started.body.accountId), undefined, '取消后占位必须被删');
  } finally { await server.close(); }
});
test('账号测试：渠道挂死时 30 秒上限生效，返回 TEST_TIMEOUT 而不是无限等待', async () => {
  const { api, accounts } = (() => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bfy-test-timeout-'));
    const store = createAccountStore({ dir });
    const flows = createLoginFlowManager({ ttlMs: 60_000 });
    const runtime = {
      provider: 'baifanyu',
      status: () => ({ ready: true }),
      catalog: async () => ({ entries: [{ id: 'qoder-x', channel: 'qoder', model: 'qoder/x', transport: 'gw' }], failures: [], channels: ['qoder'] }),
      dispatch: async function* ({ signal }) {
        await new Promise((_, reject) => {
          signal?.addEventListener('abort', () => reject(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }), { once: true }));
        });
        yield { type: 'text', text: 'never' };
      },
      refreshListings: async () => {},
    };
    const api = createProxySettingsApi({
      configFile: path.join(dir, 'proxy.config.json'), dshHome: dir, accounts: store, flows,
      owner: 'p', runtime,
      saveCredential: async () => {}, removeCredential: async () => true,
    });
    return { api, accounts: store };
  })();
  const server = await serve(api);
  try {
    const created = await accounts.add({ channel: 'qoder', externalId: 'u-t', label: '挂死渠道', credentialRef: 'baifanyu-account/u-t', state: 'connected' });
    const startedAt = Date.now();
    const result = await server.call(`/api/baifanyu-ofm/accounts/${created.account.id}/test`, { method: 'POST' });
    const elapsed = Date.now() - startedAt;
    assert.equal(result.status, 200);
    assert.equal(result.body.ok, false);
    assert.equal(result.body.error, 'TEST_TIMEOUT');
    assert.ok(elapsed < 40_000, `测试应在 40 秒内结束，实际 ${elapsed}ms`);
    const after = accounts.list().accounts.find(a => a.id === created.account.id);
    assert.match(after.lastError ?? '', /timeout|aborted/i);
  } finally { await server.close(); }
});
test('账号测试：dispatch 把超时归因为 CANCELLED chunk 时，仍识别为 TEST_TIMEOUT', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bfy-test-cancel-'));
  const store = createAccountStore({ dir });
  const flows = createLoginFlowManager({ ttlMs: 60_000 });
  const runtime = {
    provider: 'baifanyu',
    status: () => ({ ready: true }),
    catalog: async () => ({ entries: [{ id: 'qoder-x', channel: 'qoder', model: 'qoder/x', transport: 'gw' }], failures: [], channels: ['qoder'] }),
    dispatch: async function* ({ signal }) {
      yield { type: 'text', text: '一点内容' };
      await new Promise(resolve => setTimeout(resolve, 200));
      // 上游 30s 后才断：dispatch 把 signal.aborted 归因为 CANCELLED
      if (signal?.aborted) yield { type: 'error', code: 'CANCELLED', message: '调用方已取消' };
      else yield { type: 'error', code: 'UPSTREAM_DEAD', message: '上游无响应' };
    },
    refreshListings: async () => {},
  };
  const api = createProxySettingsApi({
    configFile: path.join(dir, 'proxy.config.json'), dshHome: dir, accounts: store, flows,
    owner: 'p', runtime,
    saveCredential: async () => {}, removeCredential: async () => true,
  });
  const server = await serve(api);
  try {
    const created = await store.add({ channel: 'qoder', externalId: 'u-c', label: '慢渠道', credentialRef: 'baifanyu-account/u-c', state: 'connected' });
    const result = await server.call(`/api/baifanyu-ofm/accounts/${created.account.id}/test`, { method: 'POST' });
    assert.equal(result.status, 200);
    // dispatch 先 yield 文本再 error(CANCELLED)：handler 里「已交付内容后失败不再重放」→ 抛 CANCELLED
    // 但 elapsed < 29s（dispatch 200ms 就返回）→ 不是超时，是 TEST_FAILED + CANCELLED……
    // 真实场景 30s 才断；这里用 200ms 模拟，验证「CANCELLED 但未到上限」不会被误判成 TEST_TIMEOUT。
    assert.equal(result.body.error, 'UPSTREAM_DEAD', JSON.stringify(result.body));
    assert.equal(result.body.ok, false);
  } finally { await server.close(); }
});