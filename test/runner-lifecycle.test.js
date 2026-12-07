import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runOneTurn } from '../src/runner.js';
import { createInferenceAudit } from '../src/inference-audit.js';

const catalog = {
  default: { provider: 'trae', model: 'fixture-backup' },
  groups: [
    { id: 'our-free-model', models: [{ id: 'fixture-free' }] },
    { id: 'trae', models: [{ id: 'fixture-backup' }] }
  ]
};
const config = {
  enabled: true,
  dsh: {
    allowedProviders: ['our-free-model', 'trae'], includeDefaultLanes: false,
    laneChain: [{ provider: 'our-free-model', model: 'fixture-free' }, { provider: 'trae', model: 'fixture-backup' }]
  }
};
function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}
function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bfy-lifecycle-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function savedRun(dir) {
  const file = fs.readdirSync(dir).find(name => /^[0-9a-f-]{36}\.json$/.test(name));
  return file && JSON.parse(fs.readFileSync(path.join(dir, file)));
}
function host(overrides = {}) {
  const calls = [];
  let selected = { ...catalog.default };
  let emit;
  let closed = false;
  const client = {
    async catalog(signal) {
      calls.push({ method: 'catalog', signal });
      return { ...catalog, default: selected };
    },
    async rpc(method, payload, signal) {
      calls.push({ method, payload, signal });
      if (method === 'session/create') return { sessionId: 'owned-fixture' };
      if (method === 'session/selectModel') { selected = payload; return { selected: payload }; }
      if (method === 'session/prompt') {
        queueMicrotask(() => {
          emit({ type: 'turn/start', data: { turn: 1 } });
          emit({ type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: 'FIXTURE_OK' }] } } });
          emit({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
        });
        return { accepted: true };
      }
      return {};
    },
    async callUnary(method, payload, signal) {
      calls.push({ method, payload, signal });
      selected = { provider: payload.provider, model: payload.model };
      return { result: { ok: true, value: { selected } } };
    },
    async follow(_sessionId, observer, { signal }) {
      calls.push({ method: 'follow', signal });
      emit = observer;
      return { close() { closed = true; } };
    },
    async stopOwnedSession(_sessionId, signal) {
      calls.push({ method: 'stop', signal });
      return true;
    }
  };
  const fixture = {
    client, calls,
    emit: event => emit(event),
    get closed() { return closed; },
    setSelected: route => { selected = route; }
  };
  for (const [method, fn] of Object.entries(overrides)) {
    const original = client[method].bind(client);
    client[method] = (...args) => fn({ original, fixture }, ...args);
  }
  return fixture;
}

test('an already canceled run performs no host call or state write', async t => {
  const stateDir = path.join(temp(t), 'not-created');
  const fixture = host();
  await assert.rejects(runOneTurn({
    client: fixture.client, config, stateDir, prompt: 'synthetic',
    signal: AbortSignal.abort(new Error('user stop'))
  }), { code: 'ABORTED' });
  assert.equal(fixture.calls.length, 0);
  assert.equal(fs.existsSync(stateDir), false);
});

test('the total work deadline also bounds a catalog that ignores cancellation', async t => {
  const entered = deferred();
  const never = deferred();
  const fixture = host({ catalog: (_ctx, signal) => {
    entered.resolve(signal);
    return never.promise;
  } });
  const stateDir = temp(t);
  const pending = runOneTurn({ client: fixture.client, config, stateDir, prompt: 'synthetic', timeoutMs: 100 });
  const signal = await entered.promise;
  await assert.rejects(pending, { code: 'RUN_TIMEOUT' });
  assert.equal(signal.aborted, true);
  assert.equal(fixture.calls.length, 0);
  assert.equal(fs.existsSync(path.join(stateDir, 'writer.lock')), false);
  never.resolve(catalog);
  await Promise.resolve();
  assert.equal(savedRun(stateDir), undefined);
});

test('cancel during selection cannot submit or fail over and does not cool a lane', async t => {
  const selecting = deferred();
  const lateSelection = deferred();
  const fixture = host({ callUnary: (_ctx, method, payload, signal) => {
    fixture.calls.push({ method, payload, signal });
    selecting.resolve(signal);
    return lateSelection.promise;
  } });
  const stateDir = temp(t);
  const controller = new AbortController();
  const pending = runOneTurn({ client: fixture.client, config, stateDir, prompt: 'synthetic', signal: controller.signal });
  const workSignal = await selecting.promise;
  controller.abort(new Error('user stop'));
  await assert.rejects(pending, { code: 'ABORTED' });
  assert.equal(workSignal.aborted, true);
  assert.equal(fixture.calls.filter(c => c.method === 'session/selectModel').length, 1);
  assert.equal(fixture.calls.some(c => c.method === 'session/prompt'), false);
  assert.equal(fs.existsSync(path.join(stateDir, 'model-lanes.json')), false);
  assert.equal(savedRun(stateDir).status, 'not-submitted');
  assert.equal(fixture.calls.find(c => c.method === 'stop').signal.aborted, false);
  lateSelection.resolve({ result: { ok: true, value: { selected: { provider: 'our-free-model', model: 'fixture-free' } } } });
  await Promise.resolve();
  assert.equal(fixture.calls.some(c => c.method === 'session/prompt'), false);
});

test('a lost session creation reply is retained as unknown instead of claiming clean shutdown', async t => {
  const lateCreation = deferred();
  const fixture = host({ rpc: ({ original, fixture }, method, payload, signal) => {
    if (method !== 'session/create') return original(method, payload, signal);
    fixture.calls.push({ method, payload, signal });
    return lateCreation.promise;
  } });
  const stateDir = temp(t);
  await assert.rejects(runOneTurn({ client: fixture.client, config, stateDir, prompt: 'synthetic', timeoutMs: 100 }), error => {
    assert.equal(error.code, 'RUN_TIMEOUT');
    assert.deepEqual(error.cleanup, { status: 'unknown', issues: ['SESSION_CREATE_UNCONFIRMED'] });
    return true;
  });
  assert.equal(savedRun(stateDir).status, 'unknown');
  assert.equal(savedRun(stateDir).sessionCreation, 'unconfirmed');
  lateCreation.resolve({ sessionId: 'late-owned-fixture' });
  await Promise.resolve();
  assert.equal(fixture.calls.some(c => c.method === 'session/prompt' || c.method === 'stop'), false);
  assert.equal(savedRun(stateDir).status, 'unknown');
  assert.equal(fs.existsSync(path.join(stateDir, 'writer.lock')), false);
});

test('a lost prompt acknowledgement remains unknown after a late accepted reply', async t => {
  const acknowledgement = deferred();
  const fixture = host({ rpc: ({ original, fixture }, method, payload, signal) => {
    if (method !== 'session/prompt') return original(method, payload, signal);
    fixture.calls.push({ method, payload, signal });
    return acknowledgement.promise;
  } });
  const stateDir = temp(t);
  await assert.rejects(runOneTurn({ client: fixture.client, config, stateDir, prompt: 'synthetic', timeoutMs: 100 }), { code: 'RUN_TIMEOUT' });
  assert.equal(fixture.calls.filter(c => c.method === 'session/prompt').length, 1);
  assert.equal(savedRun(stateDir).status, 'unknown');
  acknowledgement.resolve({ accepted: true });
  await Promise.resolve();
  assert.equal(savedRun(stateDir).status, 'unknown');
  assert.equal(fixture.calls.some(c => c.method === 'workspace/archiveSession'), false);
  assert.equal(createInferenceAudit({ file: path.join(stateDir, 'audit.jsonl') }).snapshot().byTask.chat.unknown, 1);
});

test('a tool call followed by disconnection never replays or records success', async t => {
  const fixture = host({ rpc: ({ original, fixture }, method, payload, signal) => {
    if (method !== 'session/prompt') return original(method, payload, signal);
    fixture.calls.push({ method, payload, signal });
    queueMicrotask(() => {
      fixture.emit({ type: 'turn/start', data: { turn: 1 } });
      fixture.emit({ type: 'tool/call', data: { turn: 1, callId: 'synthetic-tool' } });
      fixture.emit({ type: 'stream/error', data: {} });
    });
    return Promise.resolve({ accepted: true });
  } });
  const stateDir = temp(t);
  await assert.rejects(runOneTurn({ client: fixture.client, config, stateDir, prompt: 'synthetic' }), { code: 'TOOL_CALL_BLOCKED' });
  assert.equal(fixture.calls.filter(c => c.method === 'session/prompt').length, 1);
  assert.equal(savedRun(stateDir).status, 'unknown');
  assert.equal(savedRun(stateDir).hadToolCall, true);
  assert.equal(fixture.closed, true);
});

test('all work phases share a signal, cleanup uses a fresh bounded one', async t => {
  const fixture = host();
  const result = await runOneTurn({ client: fixture.client, config, stateDir: temp(t), prompt: 'synthetic' });
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.cleanup, { status: 'completed', issues: [] });
  const submitIndex = fixture.calls.findIndex(c => c.method === 'session/prompt');
  const workSignal = fixture.calls[0].signal;
  assert.ok(fixture.calls.slice(0, submitIndex + 1).every(c => c.signal === workSignal));
  assert.ok(fixture.calls.slice(submitIndex + 1).every(c => c.signal !== workSignal));
});

test('late frames after an RPC failure cannot restart the finished watchdog', async t => {
  const fixture = host({ rpc: ({ original, fixture }, method, payload, signal) => {
    if (method !== 'session/prompt') return original(method, payload, signal);
    fixture.calls.push({ method, payload, signal });
    return Promise.reject(Object.assign(new Error('synthetic transport error'), { code: 'TRANSPORT' }));
  } });
  const timers = t.mock.method(globalThis, 'setTimeout');
  const stateDir = temp(t);
  await assert.rejects(runOneTurn({ client: fixture.client, config, stateDir, prompt: 'synthetic', timeoutMs: 1000 }), { code: 'TRANSPORT' });
  const scheduled = timers.mock.calls.length;
  fixture.emit({ type: 'turn/start', data: { turn: 99 } });
  fixture.emit({ type: 'assistant/message', data: { turn: 99, message: { content: [{ type: 'text', text: 'LATE' }] } } });
  assert.equal(timers.mock.calls.length, scheduled);
  assert.equal(savedRun(stateDir).status, 'unknown');
});

test('hung cleanup is bounded and reported without changing a completed result', async t => {
  const lateCatalog = deferred();
  let catalogs = 0;
  const fixture = host({ catalog: ({ original }, signal) => {
    if (++catalogs === 1) return original(signal);
    return lateCatalog.promise;
  } });
  const stateDir = temp(t);
  const result = await runOneTurn({ client: fixture.client, config, stateDir, prompt: 'synthetic', timeoutMs: 100 });
  assert.equal(result.status, 'completed');
  assert.equal(result.cleanup.status, 'unknown');
  assert.deepEqual(result.cleanup.issues, ['DEFAULT_RESTORE_UNCONFIRMED', 'SESSION_ARCHIVE_UNCONFIRMED']);
  assert.equal(fs.existsSync(path.join(stateDir, 'writer.lock')), false);
  const receipt = JSON.parse(fs.readFileSync(path.join(stateDir, result.runId + '.cleanup.json')));
  assert.equal(receipt.status, 'unknown');
  lateCatalog.resolve({ ...catalog, default: { provider: 'our-free-model', model: 'fixture-free' } });
  await Promise.resolve();
  assert.equal(fixture.calls.filter(c => c.method === 'session/selectModel').length, 1);
});

test('cleanup preserves a later manual choice', async t => {
  const fixture = host({ rpc: async ({ original, fixture }, method, payload, signal) => {
    const value = await original(method, payload, signal);
    if (method === 'session/prompt') fixture.setSelected({ provider: 'manual-provider', model: 'manual-model' });
    return value;
  } });
  const result = await runOneTurn({ client: fixture.client, config, stateDir: temp(t), prompt: 'synthetic' });
  assert.equal(result.status, 'completed');
  assert.equal(fixture.calls.filter(c => c.method === 'session/selectModel').length, 1);
});
