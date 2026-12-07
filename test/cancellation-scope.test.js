import test from 'node:test';
import assert from 'node:assert/strict';
import { DshClient } from '../src/dsh-client.js';
import { classifyLaneFailure } from '../src/model-lanes.js';

function withFetch(t, fetchImpl) {
  const original = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  t.after(() => { globalThis.fetch = original; });
}

function pendingUntilAbort(t, signal, onStart) {
  return new Promise((_resolve, reject) => {
    const hold = setTimeout(() => {}, 5_000);
    const cleanup = () => clearTimeout(hold);
    t.after(cleanup);
    if (signal.aborted) {
      cleanup();
      reject(signal.reason);
      return;
    }
    signal.addEventListener('abort', () => {
      cleanup();
      reject(signal.reason);
    }, { once: true });
    onStart?.();
  });
}

test('caller cancellation remains ABORTED when fetch rejects with an ordinary Error reason', async (t) => {
  let captured;
  withFetch(t, (_url, options) => {
    captured = options.signal;
    return pendingUntilAbort(t, options.signal);
  });
  const client = new DshClient({ baseUrl: 'http://127.0.0.1:3080', cookie: 'fixture', timeoutMs: 1000 });
  const controller = new AbortController();
  const pending = client.callUnary('session/list', {}, controller.signal);
  await new Promise(resolve => setImmediate(resolve));
  const reason = new Error('caller stopped');
  controller.abort(reason);
  await assert.rejects(pending, error => error.code === 'ABORTED' && error.cause === reason);
  assert.ok(captured?.aborted);
});

test('request deadline is TIMEOUT, distinct from caller cancellation', async (t) => {
  withFetch(t, (_url, options) => pendingUntilAbort(t, options.signal));
  const client = new DshClient({ baseUrl: 'http://127.0.0.1:3080', cookie: 'fixture', timeoutMs: 10 });
  await assert.rejects(client.callUnary('session/list'), { code: 'TIMEOUT' });
});

test('catalog and authentication accept and forward the optional caller signal', async (t) => {
  const seen = [];
  withFetch(t, async (url, options) => {
    seen.push({ url: String(url), signal: options.signal });
    if (String(url).includes('?token=')) return {
      headers: { getSetCookie: () => ['dsh-auth-fixture=value; Path=/'] },
      body: { cancel: async () => {} }
    };
    const body = JSON.parse(options.body);
    return new Response(JSON.stringify({ type: 'server-response', rpcId: body.rpcId, result: { ok: true, value: { groups: [] } } }), { status: 200 });
  });
  const controller = new AbortController();
  const client = new DshClient({ baseUrl: 'http://127.0.0.1:3080', cookie: '', token: 'fixture-token', timeoutMs: 1000 });
  assert.deepEqual(await client.catalog(controller.signal), { groups: [] });
  assert.equal(seen.length, 2);
  assert.ok(seen.every(item => item.signal instanceof AbortSignal));
  assert.ok(seen.every(item => !item.signal.aborted));
});

test('pre-cancelled signal does not start authentication or host requests', async (t) => {
  let calls = 0;
  withFetch(t, async () => { calls++; throw new Error('unexpected fetch'); });
  const controller = new AbortController();
  controller.abort(new Error('stop before start'));
  const client = new DshClient({ baseUrl: 'http://127.0.0.1:3080', cookie: '', token: 'fixture-token' });
  await assert.rejects(client.catalog(controller.signal), { code: 'ABORTED' });
  assert.equal(calls, 0);
});

test('callUnary rechecks cancellation after async authentication before starting the request', async (t) => {
  let calls = 0;
  withFetch(t, async () => { calls++; throw new Error('unexpected fetch'); });
  let release;
  const client = new DshClient({ baseUrl: 'http://127.0.0.1:3080', cookie: 'fixture' });
  client.authenticate = async () => new Promise(resolve => { release = resolve; });
  const controller = new AbortController();
  const pending = client.callUnary('session/list', {}, controller.signal);
  await new Promise(resolve => setImmediate(resolve));
  controller.abort(new Error('cancel during authentication'));
  release();
  await assert.rejects(pending, { code: 'ABORTED' });
  assert.equal(calls, 0);
});

test('follow passes cancellation through authentication and never opens the stream after abort', async (t) => {
  let captured;
  withFetch(t, (_url, options) => {
    captured = options.signal;
    return pendingUntilAbort(t, options.signal);
  });
  const client = new DshClient({ baseUrl: 'http://127.0.0.1:3080', cookie: '', token: 'fixture-token', timeoutMs: 1000 });
  const controller = new AbortController();
  const pending = client.follow('fixture', () => {}, { signal: controller.signal });
  await new Promise(resolve => setImmediate(resolve));
  controller.abort(new Error('stop follow startup'));
  await assert.rejects(pending, { code: 'ABORTED' });
  assert.ok(captured?.aborted);
});

test('cancellation or request deadline while reading JSON keeps its cancellation classification', async (t) => {
  let bodyStarted;
  withFetch(t, async (_url, options) => ({
    ok: true,
    json: () => pendingUntilAbort(t, options.signal, bodyStarted)
  }));
  const run = async (timeoutMs, expectedCode) => {
    const entered = new Promise(resolve => { bodyStarted = resolve; });
    const client = new DshClient({ baseUrl: 'http://127.0.0.1:3080', cookie: 'fixture', timeoutMs });
    const controller = new AbortController();
    const pending = client.callUnary('session/list', {}, controller.signal);
    // Observe rejection immediately: a short deadline must not first surface
    // as an unhandled rejection while a separate setup timer is still waiting.
    const checked = assert.rejects(pending, { code: expectedCode });
    await entered;
    if (expectedCode === 'ABORTED') controller.abort(new Error('cancel during body read'));
    else await new Promise(resolve => setTimeout(resolve, timeoutMs + 10));
    await checked;
  };
  await run(1000, 'ABORTED');
  await run(5, 'TIMEOUT');
});

test('stopOwnedSession stops issuing cleanup RPCs when cancellation arrives between steps', async () => {
  const controller = new AbortController();
  const calls = [];
  const client = new DshClient({ baseUrl: 'http://127.0.0.1:3080', cookie: 'fixture' });
  client.rpc = async (method, _payload, signal) => {
    calls.push({ method, signal });
    if (method === 'session/projections') return { values: { inbox: { 'next-turn': [{ id: 'a' }, { id: 'b' }], 'next-step': [] } } };
    controller.abort(new Error('stop cleanup'));
    return {};
  };
  assert.equal(await client.stopOwnedSession('fixture', controller.signal), false);
  assert.deepEqual(calls.map(call => call.method), ['session/projections', 'session/updateQueue']);
  assert.ok(calls.every(call => call.signal === controller.signal));
});

test('a late valid JSON reply cannot turn a cancelled RPC into success', async t => {
  let releaseBody;
  let bodyStarted;
  const entered = new Promise(resolve => { bodyStarted = resolve; });
  withFetch(t, async (_url, options) => {
    const request = JSON.parse(options.body);
    return { ok: true, json: () => new Promise(resolve => {
      releaseBody = () => resolve({ type: 'server-response', rpcId: request.rpcId, result: { ok: true, value: {} } });
      bodyStarted();
    }) };
  });
  const controller = new AbortController();
  const client = new DshClient({ baseUrl: 'http://127.0.0.1:3080', cookie: 'fixture' });
  const checked = assert.rejects(client.callUnary('session/list', {}, controller.signal), { code: 'ABORTED' });
  await entered;
  controller.abort(new Error('cancel before body completes'));
  releaseBody();
  await checked;
});

test('an HTTP authentication failure from DSH is scoped to the host instead of its model lane', async t => {
  withFetch(t, async () => new Response('synthetic host login failure', { status: 401 }));
  const client = new DshClient({ baseUrl: 'http://127.0.0.1:3080', cookie: 'fixture' });
  await assert.rejects(client.callUnary('session/selectModel', {}), error => {
    assert.equal(error.code, 'AUTH_FAILED');
    assert.equal(error.scope, 'host');
    assert.equal(classifyLaneFailure(error), null);
    return true;
  });
});
