import test from 'node:test';
import assert from 'node:assert/strict';
import { createTelemetry } from '../src/runtime/telemetry.js';
import { createRuntime } from '../src/runtime/index.js';
import { createTransportRegistry } from '../src/runtime/transports.js';

test('Telemetry records actual usage and first content without retaining messages or replies', async () => {
  let clock = 0;
  const t = createTelemetry({ now: () => 1000, mono: () => clock, limit: 1 });
  const run = async function* () { clock = 20; yield { type: 'text', text: 'SECRET-REPLY' }; clock = 40; yield { type: 'usage', usage: { prompt_tokens: 11, completion_tokens: 7 } }; yield { type: 'finish' }; };
  for await (const c of t.track({ lane: { model: 'trae/model' }, payload: { content: 'SECRET-PROMPT' } }, run)) {}
  const snap = t.snapshot();
  assert.equal(snap.completed, 1); assert.equal(snap.inputTokens, 11); assert.equal(snap.outputTokens, 7); assert.equal(snap.recent[0].firstContentMs, 20);
  assert.ok(!JSON.stringify(snap).includes('SECRET'));
});

test('Route telemetry counts one caller request despite multiple failed members', async () => {
  const runtime = createRuntime({ refreshMs: 0, defaultTransport: 'test', transports: createTransportRegistry([{ id: 'test', kind: 'account-engine', listModels: async () => ({ available: true, models: ['trae/a', 'trae/b'] }), async *stream({ model }) { if(model.endsWith('/a')) yield { type: 'error', code: 'UPSTREAM_429' }; else { yield { type: 'text', text: 'ok' }; yield { type: 'finish', reason: 'stop' }; } } }]), routeStore: { read: () => ({ routes: [{ id: 'combo:test', strategy: 'fallback', name: 'Test', enabled: true, members: ['trae-a', 'trae-b'], firstContentMs: 1000, totalMs: 3000 }] }) } });
  try {
    const lane = (await runtime.catalog()).entries.find(e => e.routeId);
    for await (const c of runtime.dispatch({ lane, payload: { messages: [{ role: 'user', content: 'test' }] } })) {}
    const stats = runtime.status(); assert.equal(stats.telemetry.requests, 1); assert.equal(stats.telemetry.completed, 1); assert.equal(stats.routeAttempts.filter(a => a.outcome === 'started').length, 2);
  } finally { await runtime.disposeAll(); }
});
