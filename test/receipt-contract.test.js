import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apply } from '../src/plugin.js';
import { observeAccountPool, observeStream, onboard, onboardingEvidence, rotationReadiness } from '../src/onboarding.js';

const route = { provider: 'qodercn', model: 'dfmodel' };
const free = { provider: 'our-free-model', model: 'deepseek-fixture-free' };
const completed = request => ({ ...request, lane: 'ofm', at: Date.now(), outcome: 'completed', physicalRequests: 'unknown' });
function memoryStore(initial = {}) {
  let state = { schema: 3, receipts: {}, failures: {}, ...initial };
  return { read: () => state, update: patch => (state = { ...state, ...patch }), flush: async () => {},
    persistence: () => ({ ok: true, status: 'confirmed' }) };
}
const consume = async stream => { for await (const _ of stream) {} };

test('the account observer preserves receiver, exclusion set, extra arguments and exact return identity', async () => {
  const excluded = new Set(['synthetic-first']);
  const value = { entry: { id: 'synthetic-second' }, credential: { token: 'credential-sentinel' } };
  const calls = [];
  const pool = { async getAvailableAccount(...args) { calls.push({ receiver: this, args }); return value; } };
  const original = pool.getAvailableAccount;
  const release = observeAccountPool(pool);
  try {
    const actual = await pool.getAvailableAccount('qodercn', 'dfmodel', excluded, 'future-contract-argument');
    assert.equal(actual, value);
    assert.equal(calls[0].receiver, pool);
    assert.equal(calls[0].args[2], excluded);
    assert.equal(calls[0].args[3], 'future-contract-argument');
    assert.deepEqual([...excluded], ['synthetic-first']);
  } finally { release(); }
  assert.equal(pool.getAvailableAccount, original);
});

test('concurrent model streams keep account selector evidence isolated and do not save identities', async () => {
  const store = memoryStore();
  const pool = { async getAvailableAccount(_provider, _model, excluded) {
    return { entry: { id: excluded.size ? 'private-backup' : 'private-primary' }, credential: { token: 'credential-sentinel' } };
  } };
  const release = observeAccountPool(pool);
  const observe = observeStream(store);
  let signalBoth;
  const bothStarted = new Promise(resolve => { signalBoth = resolve; });
  let started = 0;
  const run = (sessionId, selections) => consume(observe({ ...route, sessionId }, async () => (async function* () {
    if (++started === 2) signalBoth();
    await bothStarted;
    const first = await pool.getAvailableAccount(route.provider, route.model, new Set());
    if (selections === 2) await pool.getAvailableAccount(route.provider, route.model, new Set([first.entry.id]));
    yield { type: 'finish', reason: { kind: 'stop' } };
  })()));
  try { await Promise.all([run('synthetic-a', 2), run('synthetic-b', 1)]); }
  finally { release(); }
  assert.equal(store.read().receipts['synthetic-a'].distinctAccounts, 2);
  assert.equal(store.read().receipts['synthetic-a'].selectionObserved, true);
  assert.equal(store.read().receipts['synthetic-b'].distinctAccounts, 1);
  assert.equal(store.read().receipts['synthetic-b'].selectionObserved, false);
  for (const receipt of Object.values(store.read().receipts)) {
    assert.equal(receipt.rotationObserved, false);
    assert.equal(receipt.physicalRequests, 'unknown');
  }
  assert.doesNotMatch(JSON.stringify(store.read()), /private-primary|private-backup|credential-sentinel/);
});

test('an old stream finishing late cannot replace a newer failure in the same session', async () => {
  const store = memoryStore();
  const observe = observeStream(store);
  let resume;
  const gate = new Promise(resolve => { resume = resolve; });
  const old = observe({ ...route, sessionId: 'same-session' }, async () => (async function* () {
    yield { type: 'text-delta', text: 'partial' };
    await gate;
    yield { type: 'finish', reason: { kind: 'stop' } };
  })());
  await old.next();
  await consume(observe({ ...route, sessionId: 'same-session' }, async () => (async function* () {
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA_EXCEEDED' } } };
  })()));
  const newer = store.read().receipts['same-session'];
  resume();
  await consume(old);
  assert.equal(store.read().receipts['same-session'], newer);
  assert.equal(newer.outcome, 'failed');
  assert.equal(store.read().failures['same-session'].code, 'QUOTA_EXCEEDED');
});

test('onboard re-reads the receipt after an asynchronous account-pool preflight', async () => {
  const store = memoryStore({ receipts: { 'same-session': completed(route) } });
  let ready;
  const entered = new Promise(resolve => { ready = resolve; });
  let resume;
  let calls = 0;
  const pool = { getAvailableAccount: async () => ++calls === 1
    ? new Promise(resolve => { resume = () => resolve({ entry: { id: 'synthetic-primary' } }); ready(); })
    : null };
  const pending = onboard({ catalog: { groups: [{ id: route.provider, models: [{ id: route.model, name: 'DeepSeek' }] }] },
    current: {}, provider: 'qodercn', select: async route => ({ selected: route }), store, pool, sessionId: 'same-session' });
  await entered;
  store.update({ receipts: { 'same-session': { ...route, lane: 'ofm', at: Date.now(), outcome: 'failed' } },
    failures: { 'same-session': { code: 'QUOTA_EXCEEDED', at: Date.now() } } });
  resume();
  const result = await pending;
  assert.equal(result.ofmRoutingConfirmed, false);
  assert.equal(result.status, 'needs-verification-or-action');
  assert.equal(result.lastFailure.code, 'QUOTA_EXCEEDED');
});

test('selector observations and old rotation markers never verify physical upstream attempts', async () => {
  const readiness = await rotationReadiness({ getAvailableAccount: async (_p, _m, excluded) => ({
    entry: { id: excluded.size ? 'second' : 'first' }
  }) }, route);
  for (const receipt of [
    completed({ ...route, accountPoolObserved: true, selectionObserved: true, distinctAccounts: 2 }),
    completed({ ...route, accountPoolObserved: true, rotationObserved: true, distinctAccounts: 2 })
  ]) {
    const result = onboardingEvidence({ route, receipt, rotation: readiness });
    assert.equal(result.status, 'complete');
    assert.equal(result.rotation.verified, false);
    assert.equal(result.rotation.exercised, false);
    assert.equal(result.rotation.physicalRequests, 'unknown');
  }
  const old = onboardingEvidence({ route, receipt: completed({ ...route, accountPoolObserved: true, rotationObserved: true }), rotation: readiness });
  assert.equal(old.rotation.selectionObserved, false, 'old ambiguous markers are not upgraded to new evidence');
});

test('free routing completion is independent of account rotation and has no account setup prompt', async () => {
  const result = onboardingEvidence({ route: free, receipt: completed(free), rotation: await rotationReadiness(null, free) });
  assert.equal(result.status, 'complete');
  assert.deepEqual(result.routing, { status: 'verified', verified: true });
  assert.equal(result.rotation.status, 'not-applicable');
  assert.equal(result.rotation.verified, false);
  assert.doesNotMatch(result.next, /第二|两个|添加.*账号/);
});

test('persistence failure is visible without denying a confirmed route', async () => {
  const result = onboardingEvidence({ route: free, receipt: completed(free), rotation: await rotationReadiness(null, free),
    persistence: { ok: false, status: 'failed', code: 'POLICY_UNWRITABLE' } });
  assert.equal(result.status, 'complete-with-warning');
  assert.equal(result.routing.verified, true);
  assert.equal(result.policyPersistence.status, 'failed');
  assert.match(result.next, /尚未确认落盘/);
});

test('onboard reports the same persistence warning contract when its policy cannot be saved', async () => {
  const store = memoryStore({ receipt: completed(free) });
  store.flush = async () => { throw Object.assign(new Error('synthetic write failure'), { code: 'POLICY_UNWRITABLE' }); };
  const result = await onboard({ catalog: { groups: [{ id: free.provider, models: [{ id: free.model }] }] },
    current: {}, select: async route => ({ selected: route }), store });
  assert.equal(result.status, 'complete-with-warning');
  assert.equal(result.routing.verified, true);
  assert.deepEqual(result.policyPersistence, { ok: false, status: 'failed', code: 'POLICY_UNWRITABLE' });
});

test('cancellation wins over a late successful stream finish', async () => {
  const store = memoryStore();
  const controller = new AbortController();
  await consume(observeStream(store)({ ...free, sessionId: 'cancelled', signal: controller.signal }, async () => (async function* () {
    yield { type: 'text-delta', text: 'private-partial-sentinel' };
    controller.abort(new Error('synthetic caller cancellation'));
    yield { type: 'finish', reason: { kind: 'stop' } };
  })()));
  assert.equal(store.read().receipts.cancelled.outcome, 'failed');
  assert.equal(store.read().failures.cancelled.code, 'ABORTED');
  assert.doesNotMatch(JSON.stringify(store.read()), /private-partial-sentinel|synthetic caller cancellation/);
});

test('a cancelled stream records cancellation even if transport throws a different failure', async () => {
  const store = memoryStore();
  const controller = new AbortController();
  const failure = Object.assign(new Error('synthetic transport failure'), { code: 'TRANSPORT' });
  await assert.rejects(consume(observeStream(store)({ ...free, sessionId: 'cancelled-error', signal: controller.signal }, async () => (async function* () {
    controller.abort(new Error('synthetic caller cancellation'));
    throw failure;
  })())), error => error === failure);
  assert.equal(store.read().receipts['cancelled-error'].outcome, 'failed');
  assert.equal(store.read().failures['cancelled-error'].code, 'ABORTED');
});

test('a stream that breaks after a tool call never records completion', async () => {
  const store = memoryStore();
  const failure = Object.assign(new Error('private-stream-failure'), { code: 'TRANSPORT' });
  await assert.rejects(consume(observeStream(store)({ ...route, sessionId: 'tool-failure' }, async () => (async function* () {
    yield { type: 'tool-call', toolCallId: 'synthetic-call', args: { private: 'tool-argument-sentinel' } };
    throw failure;
  })())), error => error === failure);
  assert.equal(store.read().receipts['tool-failure'].outcome, 'failed');
  assert.doesNotMatch(JSON.stringify(store.read()), /private-stream-failure|tool-argument-sentinel/);
});

test('onboard and status expose the same completed free-route evidence', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bfy-receipt-contract-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const events = new Map();
  let command;
  let selected;
  let mounted = true;
  const catalog = { default: free, groups: [{ id: free.provider, models: [{ id: free.model }] }] };
  const ctx = { logger: { warn() {} }, on: (event, callback) => events.set(event, callback), get() {}, inject() {},
    llm: { listProviders: () => mounted ? [{ id: free.provider }] : [] },
    commands: { register: value => { command = value; } },
    sessionController: { modelCatalog: async () => catalog,
      selectModel: async request => { selected = request; return { selected: request }; },
      agents: { selectionFor: () => ({ current: selected }) } } };
  apply(ctx, { policyFile: path.join(dir, 'policy.json'), ofmControl: async () => ({ enabled: true }) });
  const agent = { id: 'synthetic-session' };
  const invoke = async rawInput => {
    const result = await command.handler({ agent, rawInput, signal: new AbortController().signal });
    assert.equal(result.kind, 'success', result.text);
    return JSON.parse(result.text);
  };
  await invoke('onboard free');
  await consume(events.get('llm/stream')({ ...free, sessionId: agent.id }, async () => (async function* () {
    yield { type: 'finish', reason: { kind: 'stop' } };
  })()));
  const configured = await invoke('onboard free'); // flushes the synthetic receipt and updated policy
  const status = await invoke('status');
  assert.equal(configured.status, 'complete');
  assert.equal(status.status, 'complete');
  assert.deepEqual(status.routing, configured.routing);
  assert.deepEqual(status.rotation, configured.rotation);
  assert.deepEqual(status.policyPersistence, configured.policyPersistence);
  mounted = false;
  const unavailable = await invoke('status');
  assert.equal(unavailable.ofmMounted, false);
  assert.equal(unavailable.ofmRoutingConfirmed, false);
  assert.equal(unavailable.status, 'needs-verification-or-action');
  assert.match(unavailable.next, /安装/);
});
