import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { createRouteStore, routeViews } from '../src/routing/store.js';
import { dispatchRoute } from '../src/routing/dispatch.js';
import { createRuntime } from '../src/runtime/index.js';
import { createTransportRegistry } from '../src/runtime/transports.js';
import { createProxySettingsApi } from '../src/proxy-page-api.js';
import { startProxyServer } from '../src/reverse-proxy.js';
import { mapOpenAiChunk } from '../src/runtime/transports.js';

const input = changes => ({ name: '账号备用', enabled: true, strategy: 'fallback', members: ['qodercn-a', 'trae-b'], ...changes });
const tempStore = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bfy-route-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return createRouteStore({ file: path.join(dir, 'routes.json') });
};
const collect = async iterator => { const result = []; for await (const c of iterator) result.push(c); return result; };
const view = changes => ({ id: 'combo:test', enabled: true, available: true, totalMs: 300, firstContentMs: 50, capabilities: {}, resolved: [{ model: 'a' }, { model: 'b' }], ...changes });

test('Routes persist ordered missing members, rename retains ID and conflict cannot corrupt later edits', async t => {
  const store = tempStore(t);
  let saved = await store.save(input({ members: ['qodercn-a', 'temporarily-unlisted', 'trae-b'] }), 0);
  const id = saved.routes[0].id;
  await assert.rejects(store.save(input({ id, name: '过期页面' }), 0), e => e.code === 'ROUTE_CONFLICT');
  saved = await store.save({ ...saved.routes[0], name: '新名称' }, 1);
  assert.equal(saved.routes[0].id, id);
  assert.deepEqual(createRouteStore({ file: store.file }).read().routes[0].members, ['qodercn-a', 'temporarily-unlisted', 'trae-b']);
  const projected = routeViews(saved.routes, [{ id: 'qodercn-a', contextWindow: 1000, maxOutput: 100, vision: true }, { id: 'trae-b', contextWindow: 500, maxOutput: 80, vision: false }])[0];
  assert.deepEqual(projected.missing, ['temporarily-unlisted']);
  assert.deepEqual(projected.capabilities, { contextWindow: 500, maxOutput: 80, vision: false });
  await store.remove(id, 2);
  assert.equal(store.read().routes.length, 0);
});

test('Capability intersection stays unknown if any candidate lacks a value; unsupported chains are rejected', async t => {
  const store = tempStore(t);
  const saved = await store.save(input({}), 0);
  const projected = routeViews(saved.routes, [{ id: 'qodercn-a', contextWindow: 1000, vision: true }, { id: 'trae-b' }])[0];
  assert.equal(projected.capabilities.contextWindow, null);
  assert.equal(projected.capabilities.vision, null);
  await assert.rejects(store.save(input({ members: ['combo:nested'] }), 1), /嵌套/);
  await assert.rejects(store.save(input({ members: ['our-free-model-big-pickle'] }), 1), /免费池/);
  await assert.rejects(store.save(input({ members: ['qodercn-a', 'qodercn-a'] }), 1), /重复/);
  assert.equal(store.read().revision, 1);
});

test('Fallback switches once before content; late usage comes before fixed-ID finish', async () => {
  const calls = [];
  const chunks = await collect(dispatchRoute({ view: view({}), payload: {}, run: async function* ({ lane }) {
    calls.push(lane.model);
    if (lane.model === 'a') { yield { type: 'error', code: 'UPSTREAM_503' }; return; }
    yield { type: 'text', text: 'B' }; yield { type: 'finish', reason: 'stop' }; yield { type: 'usage', usage: { total_tokens: 4 } };
  } }));
  assert.deepEqual(calls, ['a', 'b']);
  assert.deepEqual(chunks.map(c => c.type), ['text', 'usage', 'finish']);
  assert.ok(chunks.every(c => c.routeId === 'combo:test' && c.selectedModel === 'b' && c.attempt === 2));
});

test('Semantic output, tool calls, caller cancellation and 400 errors never replay', async () => {
  for (const first of [{ type: 'reasoning', text: 'thinking' }, { type: 'tool-calls', calls: [{ id: 'tool-a', function: { name: 'write', arguments: '{' } }] }]) {
    let calls = 0;
    const chunks = await collect(dispatchRoute({ view: view({}), payload: {}, run: async function* () { calls++; yield first; yield { type: 'error', code: 'UPSTREAM_503' }; } }));
    assert.equal(calls, 1); assert.equal(chunks.at(-1).type, 'error');
  }
  let calls = 0;
  await collect(dispatchRoute({ view: view({}), payload: {}, run: async function* () { calls++; yield { type: 'error', code: 'UPSTREAM_400' }; } }));
  assert.equal(calls, 1);
  const controller = new AbortController(); controller.abort();
  const cancelled = await collect(dispatchRoute({ view: view({}), payload: {}, signal: controller.signal, run: async function* () { calls++; } }));
  assert.equal(cancelled[0].code, 'CANCELLED'); assert.equal(calls, 1);
});

test('Header/heartbeat silence times out, stops the old iterator, then switches; total budget is shared', async () => {
  const calls = [];
  const chunks = await collect(dispatchRoute({ view: view({ firstContentMs: 25 }), payload: {}, run: async function* ({ lane, signal }) {
    calls.push(lane.model);
    if (lane.model === 'a') { await new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })); return; }
    yield { type: 'text', text: 'B' }; yield { type: 'finish', reason: 'stop' };
  } }));
  assert.deepEqual(calls, ['a', 'b']); assert.equal(chunks[0].text, 'B');
  const started = performance.now();
  const result = await collect(dispatchRoute({ view: view({ firstContentMs: 1000, totalMs: 25 }), payload: {}, run: async function* ({ signal }) { await new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })); } }));
  assert.ok(performance.now() - started < 200);
  assert.ok(['ROUTE_TIMEOUT', 'FIRST_CONTENT_TIMEOUT'].includes(result.at(-1).code));
});

test('An upstream ignoring cancellation blocks parallel fallback, rather than being reported stopped', async () => {
  let calls = 0;
  const result = await collect(dispatchRoute({ view: view({ firstContentMs: 10 }), payload: {}, run: async function* () { calls++; await new Promise(() => {}); } }));
  assert.equal(calls, 1); assert.equal(result.at(-1).code, 'CLEANUP_UNCONFIRMED');
});

async function fixture(t, strategy = 'fallback') {
  const store = tempStore(t);
  const saved = await store.save(input({ strategy }), 0);
  const calls = [];
  const runtime = createRuntime({ routeStore: store, refreshMs: 0, allowedChannels: ['qodercn', 'trae'],
    transports: createTransportRegistry([{ id: 'fake', kind: 'ofm-compat', describe: () => ({}), listModels: async () => ({ available: true, models: ['qodercn/a', 'trae/b'] }),
      stream: async function* ({ model, signal }) { calls.push(model); signal?.throwIfAborted(); if (strategy === 'fallback' && model === 'qodercn/a') { yield { type: 'error', code: 'UPSTREAM_503' }; return; } yield { type: 'text', text: 'B' }; yield { type: 'usage', usage: { total_tokens: 4 } }; yield { type: 'finish', reason: 'stop' }; } }]) });
  t.after(() => runtime.disposeAll());
  return { store, id: saved.routes[0].id, runtime, calls };
}

test('Native catalog exposes chain under stable provider ID, round-robin changes head in memory', async t => {
  const { runtime, id, calls } = await fixture(t, 'round-robin');
  const lane = (await runtime.catalog()).entries.find(e => e.id === id);
  assert.equal(lane.provider, 'baifanyu');
  await collect(runtime.dispatch({ lane, payload: {} })); await collect(runtime.dispatch({ lane, payload: {} }));
  assert.deepEqual(calls, ['qodercn/a', 'trae/b']);
});

test('HTTP advertises chain ID, both streaming and JSON fallback preserve model and usage', async t => {
  const { runtime, id, calls } = await fixture(t);
  const proxy = await startProxyServer({ host: '127.0.0.1', port: 0, upstream: 'http://127.0.0.1:1', lanes: [id] }, 'bfy-test', { runtime });
  t.after(() => proxy.stop());
  const base = 'http://127.0.0.1:' + proxy.port;
  const headers = { authorization: 'Bearer bfy-test', 'content-type': 'application/json' };
  const models = await (await fetch(base + '/v1/models', { headers })).json();
  assert.equal(models.data[0].id, id);
  const response = await fetch(base + '/v1/chat/completions', { method: 'POST', headers, body: JSON.stringify({ model: id, messages: [], stream: false }) });
  const body = await response.json();
  assert.equal(response.status, 200); assert.equal(body.model, id); assert.equal(body.choices[0].message.content, 'B'); assert.equal(body.usage.total_tokens, 4);
  const streamed = await fetch(base + '/v1/chat/completions', { method: 'POST', headers, body: JSON.stringify({ model: id, messages: [], stream: true, stream_options: { include_usage: true } }) });
  const text = await streamed.text();
  assert.ok(text.includes(id)); assert.ok(text.includes('[DONE]')); assert.ok(text.includes('"total_tokens":4')); assert.deepEqual(calls, ['qodercn/a', 'trae/b', 'qodercn/a', 'trae/b']);
});

test('Management API enforces authentication and revision, and preserves currently missing members', async t => {
  const { runtime, store } = await fixture(t);
  const handler = createProxySettingsApi({ routeStore: store, runtime, connection: { requestRejection: req => req.headers['x-test-auth'] === 'yes' ? undefined : 401 } });
  const server = http.createServer(handler); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port + '/api/baifanyu-ofm/routes';
  assert.equal((await fetch(base)).status, 401);
  const headers = { 'x-test-auth': 'yes', 'content-type': 'application/json' };
  const snap = await (await fetch(base, { headers })).json();
  const route = { ...snap.routes[0], members: ['qodercn-a', 'missing-model'] };
  assert.equal((await fetch(base, { method: 'POST', headers, body: JSON.stringify({ action: 'save', revision: snap.revision, route }) })).status, 200);
  assert.equal((await fetch(base, { method: 'POST', headers, body: JSON.stringify({ action: 'save', revision: snap.revision, route }) })).status, 409);
  const after = await (await fetch(base, { headers })).json();
  assert.deepEqual(after.routes[0].missing, ['missing-model']);
  assert.equal(after.routes[0].members.length, 2);
});

test('Disabled or fully missing routes stay saved but do not appear in the callable catalog', async t => {
  const { store, runtime, id } = await fixture(t);
  const first = store.read();
  await store.save({ ...first.routes[0], enabled: false }, first.revision);
  assert.equal((await runtime.catalog()).entries.some(e => e.id === id), false);
  assert.equal(store.read().routes[0].id, id);
  const second = store.read();
  await store.save({ ...second.routes[0], enabled: true, members: ['offline-only'] }, second.revision);
  assert.equal((await runtime.catalog()).entries.some(e => e.id === id), false);
  assert.equal(store.read().routes[0].members[0], 'offline-only');
});

test('Round-robin keeps each starting model for the configured number of requests', async t => {
  const store = tempStore(t);
  const saved = await store.save(input({ strategy: 'round-robin', stickyLimit: 2 }), 0);
  const starts = [];
  const runtime = createRuntime({ refreshMs: 0, routeStore: store, defaultTransport: 'native', transports: createTransportRegistry([{ id: 'native', kind: 'account-engine', listModels: async () => ({ available: true, models: ['qodercn/a', 'trae/b'] }), async *stream({ model }) { starts.push(model); yield { type: 'text', text: 'ok' }; yield { type: 'finish', reason: 'stop' }; } }]) });
  try {
    const lane = (await runtime.catalog()).entries.find(e => e.id === saved.routes[0].id);
    for(let i = 0; i < 4; i++) await collect(runtime.dispatch({ lane, payload: {} }));
    assert.deepEqual(starts, ['qodercn/a', 'qodercn/a', 'trae/b', 'trae/b']);
    await assert.rejects(store.save({ ...saved.routes[0], stickyLimit: 0 }, saved.revision), /1–100/);
  } finally { await runtime.disposeAll(); }
});

test('Heartbeat-only chunks do not extend first-content deadline and structured SSE errors retain status', async () => {
  assert.equal(mapOpenAiChunk(JSON.stringify({ error: { status: 429, message: 'rate limit' } })).code, 'UPSTREAM_429');
  const calls = [];
  const chunks = await collect(dispatchRoute({ view: view({ firstContentMs: 20 }), payload: {}, run: async function* ({ lane, signal }) {
    calls.push(lane.model);
    if (lane.model === 'a') {
      while (!signal.aborted) { await new Promise(r => setTimeout(r, 3)); yield { type: 'heartbeat' }; }
      return;
    }
    yield { type: 'text', text: 'B' }; yield { type: 'finish', reason: 'stop' };
  } }));
  assert.deepEqual(calls, ['a', 'b']);
  assert.equal(chunks[0].type, 'text');
  assert.equal(chunks[0].text, 'B');
});
