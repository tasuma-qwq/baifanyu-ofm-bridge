import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createAccountEngine, engineCredentialKey, createAccountEngineTransport } from '../src/accounts/engine.js';
import { createRuntime } from '../src/runtime/index.js';
import { createTransportRegistry } from '../src/runtime/transports.js';
import { createAccountRouter, ACCOUNT_CHANNEL_IDS } from '../src/accounts/router.js';
import { startProxyServer } from '../src/reverse-proxy.js';
import { EventEmitter } from 'node:events';
import { writeTraeLoginSuccess } from '../third_party/channel-engine/callback-page.mjs';

test('Standalone source engine completes device login, owns records, infers and restores without OFM', { timeout: 30000 }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bfy-native-engine-'));
  const records = new Map();
  const touched = [];
  let loginReady = false, calls = 0, disconnected = false;
  const json = (res, value, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
  const server = http.createServer(async (req, res) => {
    const parts = []; for await (const p of req) parts.push(p);
    const raw = Buffer.concat(parts).toString();
    const body = raw ? req.headers['content-type']?.includes('x-www-form-urlencoded') ? Object.fromEntries(new URLSearchParams(raw)) : JSON.parse(raw) : {};
    const url = new URL(req.url, 'http://localhost'); touched.push(url.pathname);
    if (url.pathname.endsWith('/user_management/authorize/device')) return json(res, { device_code: 'fixture-device', user_code: 'FIXTURE', verification_uri: 'https://example.invalid/login', verification_uri_complete: 'https://example.invalid/login?code=FIXTURE', expires_in: 300, interval: 1 });
    if (url.pathname.endsWith('/user_management/authenticate')) {
      assert.equal(body.device_code, 'fixture-device');
      return loginReady ? json(res, { access_token: 'fixture-workos', refresh_token: 'fixture-workos-refresh' }) : json(res, { error: 'authorization_pending' }, 400);
    }
    if (url.pathname.endsWith('/api/v1/auth/register')) return json(res, { success: true, data: { accessToken: 'fixture-new', refreshToken: 'fixture-refresh', expiresAt: new Date(Date.now() + 86400000).toISOString(), userInfo: { clineUserId: 'fixture-user', email: 'fixture@example.invalid' } } });
    if (url.pathname.endsWith('/recommended-models')) return json(res, { free: [{ id: 'cline-free/mimo-v2.6-flash', name: 'Fixture model' }], recommended: [], clinePass: [] });
    if (url.pathname.endsWith('/models')) return json(res, { data: [{ id: 'cline-free/mimo-v2.6-flash' }] });
    if (url.pathname.endsWith('/api.json')) return json(res, {});
    if (url.pathname.endsWith('/chat/completions')) {
      calls++; assert.equal(req.headers.authorization, 'Bearer workos:fixture-new');
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const emit = value => res.write('data: ' + JSON.stringify(value) + '\n\n');
      emit({ choices: [{ delta: { content: 'fixture-ok' } }] });
      if (body.messages.some(m => m.content === 'hold')) { res.once('close', () => { disconnected = true; }); return; }
      emit({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_fixture', type: 'function', function: { name: 'lookup', arguments: '{"q":"fixture"}' } }] } }] });
      emit({ choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 } });
      return res.end('data: [DONE]\n\n');
    }
    return json(res, { data: {} });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const service = {
    readRecord: async key => { assert.match(key, /^baifanyu-channel\/credential-[a-f0-9]{64}$/); return records.get(key); },
    modifyRecord: async (key, fn) => records.set(key, fn(records.get(key))),
    deleteRecord: async key => records.delete(key),
  };
  const make = sub => createAccountEngine({ dataDir: path.join(dir, sub), credentials: () => service,
    workerOptions: { env: { ...process.env, BFY_TEST_UPSTREAM: `http://127.0.0.1:${server.address().port}`, DSH_HOME: path.join(dir, 'DO_NOT_READ_OFM') }, execArgv: ['--import', new URL('./fixtures/channel-network.mjs', import.meta.url).href] },
  });
  let engine = make('first'), other, runtime, proxy;
  try {
    for (const provider of ACCOUNT_CHANNEL_IDS) assert.equal((await engine.rpc('account.list', { provider })).accounts.length, 0);
    assert.equal((await engine.models()).length, 0);
    const started = await engine.rpc('account.create', { provider: 'cline' });
    assert.match(started.loginUrl, /^https:\/\/example.invalid\/login/);
    assert.equal((await engine.rpc('login.poll', { provider: 'cline', accountId: started.accountId })).done, false);
    loginReady = true;
    for (let i = 0; i < 40; i++) {
      if ((await engine.rpc('login.poll', { accountId: started.accountId, provider: 'cline' })).done) break;
      await new Promise(r => setTimeout(r, 100));
    }
    assert.equal((await engine.rpc('login.poll', { accountId: started.accountId })).success, true);
    assert.equal(records.size, 1);
    const rows = await engine.models();
    assert.ok(rows.some(r => r.id === 'cline/cline-free/mimo-v2.6-flash'));
    const transport = createAccountEngineTransport(engine);
    runtime = createRuntime({ transports: createTransportRegistry([transport]), defaultTransport: transport.id, allowedChannels: ACCOUNT_CHANNEL_IDS, refreshMs: 0 });
    const catalog = await runtime.catalog(); const lane = catalog.entries[0];
    assert.equal(lane.transport, 'account-engine');
    const output = [];
    for await (const c of runtime.dispatch({ lane, payload: { messages: [{ role: 'user', content: 'fixture' }], tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }] } })) output.push(c);
    assert.ok(output.some(c => c.type === 'text' && c.text === 'fixture-ok'), JSON.stringify(output));
    assert.ok(output.some(c => c.type === 'tool-calls' && c.calls[0].function.name === 'lookup'));
    assert.equal(output.find(c => c.type === 'usage').usage.total_tokens, 18);
    assert.equal(output.at(-1).type, 'finish');
    proxy = await startProxyServer({ host: '127.0.0.1', port: 0, lanes: [lane.model], aliases: {}, targets: {}, upstream: 'http://DO-NOT-CONTACT.invalid' }, 'fixture-key', { runtime, localOnly: true });
    const base = `http://127.0.0.1:${proxy.port}`;
    const headers = { authorization: 'Bearer fixture-key', 'content-type': 'application/json' };
    const advertised = await (await fetch(base + '/v1/models', { headers })).json();
    assert.equal(advertised.bfy.independent, true);
    assert.ok(advertised.data.some(r => r.id === lane.model));
    const answer = await (await fetch(base + '/v1/chat/completions', { method: 'POST', headers, body: JSON.stringify({ model: lane.model, messages: [{ role: 'user', content: 'fixture' }] }) })).json();
    assert.equal(answer.choices[0].message.content, 'fixture-ok');
    assert.equal(answer.model, lane.model);
    assert.equal(calls, 2);
    const duplicate = await engine.rpc('account.create', { provider: 'cline' });
    let duplicateDone;
    for (let i = 0; i < 40; i++) {
      duplicateDone = await engine.rpc('login.poll', { provider: 'cline', accountId: duplicate.accountId });
      if (duplicateDone.done) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(duplicateDone.accountId, started.accountId);
    assert.equal((await engine.rpc('account.list', { provider: 'cline' })).accounts.length, 1);
    assert.equal(records.size, 1, 'reconnecting the same identity updates its existing credential record');
    const invalidEffort = [];
    for await (const c of engine.stream({ model: lane.model, payload: { messages: [{ role: 'user', content: 'fixture' }], reasoning_effort: 'not-declared' } })) invalidEffort.push(c);
    assert.equal(invalidEffort.at(-1).code, 'UPSTREAM_400');
    assert.equal(calls, 2, 'unsupported effort must not silently become the default');
    const controller = new AbortController();
    for await (const c of engine.stream({ model: lane.model, payload: { messages: [{ role: 'user', content: 'hold' }] }, signal: controller.signal })) {
      if (c.type === 'text') controller.abort();
    }
    for (let i = 0; i < 30 && !disconnected; i++) await new Promise(r => setTimeout(r, 10));
    assert.equal(disconnected, true, 'worker must stop the native HTTP request before cancellation settles');
    other = make('other');
    assert.equal((await other.rpc('account.list', { provider: 'cline' })).accounts.length, 0);
    await engine.close(); engine = make('first');
    assert.equal((await engine.rpc('account.list', { provider: 'cline' })).accounts.length, 1);
    const router = createAccountRouter({ rpc: (method, payload) => engine.rpc(method, payload) });
    const snapshot = await router.snapshot();
    assert.equal(snapshot.source, '白饭鱼独立账号引擎');
    assert.ok(!JSON.stringify(snapshot).includes('fixture-new'));
    await engine.rpc('account.delete', { accountId: started.accountId });
    assert.equal(records.size, 0);
    assert.equal((await engine.rpc('account.list', { provider: 'cline' })).accounts.length, 0);
    loginReady = false;
    const waiting = await engine.rpc('account.create', { provider: 'cline' });
    const pendingRows = (await engine.rpc('account.list', { provider: 'cline' })).accounts;
    assert.ok(pendingRows.find(a => a.id === waiting.accountId)?.login?.url);
    const cancelled = await engine.rpc('login.cancel', { provider: 'cline', accountId: waiting.accountId });
    assert.equal(cancelled.cancelled, true);
    assert.equal((await engine.rpc('account.list', { provider: 'cline' })).accounts.length, 0);
    assert.equal(records.size, 0);
    const state = await fs.readFile(path.join(dir, 'first/channel-pack/state.json'), 'utf8');
    assert.ok(!state.includes('fixture-new'));
    await assert.rejects(fs.access(path.join(dir, 'first/channel-credentials.json')));
    assert.ok(touched.some(p => p.endsWith('/user_management/authenticate')));
  } finally { await proxy?.stop(); await runtime?.disposeAll(); await engine.close(); await other?.close(); server.closeAllConnections(); await new Promise(r => server.close(r)); await fs.rm(dir, { recursive: true, force: true }); }
});

test('Credential references are namespaced without collisions or host YAML grammar violations', () => {
  assert.match(engineCredentialKey('QODER_ACCOUNT_ABC'), /^baifanyu-channel\/[a-z][a-z0-9-]*$/);
  assert.notEqual(engineCredentialKey('A_B'), engineCredentialKey('A-B'));
  assert.throws(() => engineCredentialKey('../other'));
});

test('Engine recovers after a worker exits without replaying the in-flight request or crossing worker replies', async () => {
  const instances = [];
  class FakeWorker extends EventEmitter {
    constructor() { super(); instances.push(this); queueMicrotask(() => this.emit('message', { type: 'ready' })); }
    postMessage(message) {
      if (message.type === 'rpc') queueMicrotask(() => this.emit('message', { type: 'result', id: message.id, value: { ok: true, value: { accounts: [] } } }));
      if (message.type === 'complete') queueMicrotask(() => this.emit('exit', 1));
      if (message.type === 'close') queueMicrotask(() => this.emit('exit', 0));
    }
    unref() {} async terminate() { this.emit('exit', 0); }
  }
  const engine = createAccountEngine({ dataDir: 'unused', credentials: () => ({}), createWorker: () => new FakeWorker() });
  try {
    await engine.rpc('account.list', {});
    const chunks = []; for await (const c of engine.stream({ model: 'trae/m', payload: {} })) chunks.push(c);
    assert.equal(chunks.at(-1).code, 'ENGINE_EXITED'); assert.equal(instances.length, 1);
    await engine.rpc('account.list', {}); assert.equal(instances.length, 2); assert.equal(engine.state(), 'ready');
    instances[0].emit('exit', 1); assert.equal(engine.state(), 'ready');
  } finally { await engine.close(); }
});

test('TRAE callback success page strips credential query from history and reveals no account identity', () => {
  let headers, body;
  writeTraeLoginSuccess({ writeHead(code, value) { assert.equal(code, 200); headers = value; }, end(value) { body = value; } });
  assert.equal(headers['Cache-Control'], 'no-store'); assert.equal(headers['Referrer-Policy'], 'no-referrer');
  assert.match(body, /history\.replaceState\(null,"","\/authorized"\)/); assert.match(body, /TRAE 授权成功/);
  assert.ok(!body.includes('refreshToken')); assert.ok(!body.includes('nickname'));
});
