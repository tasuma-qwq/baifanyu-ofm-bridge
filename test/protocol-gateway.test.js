import test from 'node:test';
import assert from 'node:assert/strict';
import { createRuntime } from '../src/runtime/index.js';
import { createTransportRegistry } from '../src/runtime/transports.js';
import { startProxyServer } from '../src/reverse-proxy.js';

async function fixture(stream) {
  let calls = 0; const payloads = [];
  const runtime = createRuntime({ refreshMs: 0, defaultTransport: 'native', routeStore: { read: () => ({ routes: [{ id: 'combo:test', name: 'Test', strategy: 'fallback', enabled: true, members: ['trae-model'], firstContentMs: 1000, totalMs: 5000 }] }) },
    transports: createTransportRegistry([{ id: 'native', kind: 'account-engine', listModels: async () => ({ available: true, models: ['trae/model'] }),
      async *stream(options) { calls++; payloads.push(options.payload); yield* stream(options); },
    }]),
  });
  const server = await startProxyServer({ host: '127.0.0.1', port: 0, upstream: 'http://DO-NOT-CONTACT.invalid', targets: {}, aliases: {}, lanes: ['trae/model', 'combo:test'] }, 'fixture-key', { runtime, localOnly: true });
  const request = (endpoint, body, key = 'fixture-key', signal) => fetch(`http://127.0.0.1:${server.port}${endpoint}`, { method: 'POST', headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' }, body: JSON.stringify(body), signal });
  return { request, payloads, calls: () => calls, close: async () => { await server.stop(); await runtime.disposeAll(); } };
}
async function* successful() {
  yield { type: 'text', text: 'fixture-text' };
  yield { type: 'tool-calls', calls: [{ index: 0, id: 'call_fixture', type: 'function', function: { name: 'lookup', arguments: '{"q":"fixture"}' } }] };
  yield { type: 'usage', usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 } };
  yield { type: 'finish', reason: 'tool-calls' };
}

for (const endpoint of ['/v1/responses', '/v1/messages']) {
  for (const streaming of [false, true]) test(`${endpoint} ${streaming ? 'SSE' : 'JSON'} uses local route, tools, usage and fixed model ID`, async () => {
    const f = await fixture(successful);
    try {
      const body = endpoint === '/v1/responses'
        ? { model: 'combo:test', instructions: 'system-fixture', input: 'question', max_output_tokens: 64, tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object' } }], stream: streaming }
        : { model: 'combo:test', system: 'system-fixture', messages: [{ role: 'user', content: 'question' }], max_tokens: 64, tools: [{ name: 'lookup', input_schema: { type: 'object' } }], stream: streaming };
      const r = await f.request(endpoint, body); assert.equal(r.status, 200, await (r.ok ? Promise.resolve('') : r.text()));
      const raw = await r.text();
      assert.ok(raw.includes('fixture-text')); assert.ok(raw.includes('lookup')); assert.ok(raw.includes('combo:test'));
      assert.equal(f.calls(), 1); assert.equal(f.payloads[0].max_tokens, 64); assert.equal(f.payloads[0].messages[0].role, 'system');
      assert.equal(f.payloads[0].tools[0].function.name, 'lookup');
      if (streaming && endpoint === '/v1/responses') {
        assert.ok(raw.includes('event: response.completed'));
        const frames = raw.split('\n').filter(l => l.startsWith('data: {')).map(l => JSON.parse(l.slice(6)));
        assert.ok(frames.every((frame, i) => i === 0 || frame.sequence_number > frames[i - 1].sequence_number));
      } else if (streaming) assert.ok(raw.includes('event: message_stop'));
      else {
        const j = JSON.parse(raw); assert.equal(j.model, 'combo:test');
        assert.equal(j.usage.input_tokens, 11); assert.equal(j.usage.output_tokens, 7);
        if (endpoint === '/v1/messages') assert.equal(j.stop_reason, 'tool_use');
      }
    } finally { await f.close(); }
  });
}

test('Protocol errors retain HTTP 400, forbidden models never dispatch, estimates do not consume a model call', async () => {
  const f = await fixture(async function* () { yield { type: 'error', code: 'UPSTREAM_400', message: 'Invalid fixture parameters' }; });
  try {
    for (const endpoint of ['/v1/responses', '/v1/messages']) {
      const body = endpoint === '/v1/responses' ? { model: 'trae/model', input: 'question' } : { model: 'trae/model', messages: [{ role: 'user', content: 'question' }], max_tokens: 64 };
      const failed = await f.request(endpoint, body); assert.equal(failed.status, 400, await failed.text());
      const denied = await f.request(endpoint, { ...body, model: 'our-free-model/anonymous' }); assert.equal(denied.status, 403); await denied.text();
      const unauthorized = await f.request(endpoint, body, 'wrong-key'); assert.equal(unauthorized.status, 401); await unauthorized.text();
    }
    assert.equal(f.calls(), 2);
    const estimate = await f.request('/v1/messages/count_tokens', { model: 'trae/model', messages: [{ role: 'user', content: 'estimate this input' }] });
    const j = await estimate.json(); assert.equal(j.estimated, true); assert.ok(j.input_tokens > 0); assert.equal(f.calls(), 2);
  } finally { await f.close(); }
});

test('Protocol client cancellation reaches the shared dispatcher and never replays content', async () => {
  let cancelled = false;
  const f = await fixture(async function* ({ signal }) {
    yield { type: 'text', text: 'first' };
    await new Promise(resolve => { if (signal.aborted) resolve(); else signal.addEventListener('abort', resolve, { once: true }); });
    cancelled = true;
  });
  try {
    const controller = new AbortController();
    const r = await f.request('/v1/messages', { model: 'trae/model', stream: true, messages: [{ role: 'user', content: 'hold' }], max_tokens: 64 }, 'fixture-key', controller.signal);
    const reader = r.body.getReader(); await reader.read(); controller.abort();
    for (let i = 0; i < 50 && !cancelled; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(cancelled, true); assert.equal(f.calls(), 1);
  } finally { await f.close(); }
});
