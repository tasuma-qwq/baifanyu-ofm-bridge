import test from 'node:test';
import assert from 'node:assert/strict';
import { toTraeToolSchema } from '../third_party/channel-engine/tool-schema.mjs';
import { buildQoderTools } from '../third_party/channel-engine/business.mjs';
import { DshClient } from '../src/dsh-client.js';

test('TRAE schema projection preserves path restrictions, Unicode BMP semantics and the original validator', () => {
  const original = { type: 'object', additionalProperties: false, required: ['expected_server_path'], properties: { expected_server_path: { type: 'string', allOf: [{ pattern: '^[^\\x00]*$' }, { pattern: '^[^\\uD800-\\uDFFF]*$' }, { pattern: '^\\/' }] } } };
  const before = structuredClone(original);
  const result = toTraeToolSchema(original);
  assert.deepEqual(original, before);
  assert.equal(result.additionalProperties, false); assert.deepEqual(result.required, original.required);
  const source = new RegExp(original.properties.expected_server_path.allOf[1].pattern);
  const projected = new RegExp(result.properties.expected_server_path.allOf[1].pattern.replace(/\\x\{([0-9a-f]+)\}/gi, '\\u{$1}'), 'u');
  for(let value = 0; value < 65536; value++) assert.equal(projected.test(String.fromCharCode(value)), source.test(String.fromCharCode(value)));
  for(const path of ['/tmp/a', '/目录/a', '/a\0b', 'relative', '/astral/🙂', '/bad/\ud800']) {
    const actual = result.properties.expected_server_path.allOf.every(c => new RegExp(c.pattern.replace(/\\x\{([0-9a-f]+)\}/gi, '\\u{$1}'), 'u').test(path));
    const expected = original.properties.expected_server_path.allOf.every(c => new RegExp(c.pattern).test(path));
    assert.equal(actual, expected);
  }
});

test('Qoder tool exit projects the same surrogate exclusion before the upstream TRAE validator sees it', () => {
  const parameters = { type: 'object', additionalProperties: false, required: ['expected_server_path'], properties: { expected_server_path: { type: 'string', allOf: [{ pattern: '^[^\\x00]*$' }, { pattern: '^[^\\uD800-\\uDFFF]*$' }, { pattern: '^(?:[\\x5C\\x2F]|[A-Za-z]:[\\x5C\\x2F])' }] } } };
  const before = structuredClone(parameters);
  const tools = buildQoderTools([{ name: 'rea_session_status', description: 'probe', parameters }]);
  assert.deepEqual(parameters, before, 'host validator schema must not be mutated');
  const wire = tools[0].function.parameters;
  assert.equal(wire.properties.expected_server_path.allOf[0].pattern, '^[^\\x00]*$');
  assert.equal(wire.properties.expected_server_path.allOf[2].pattern, '^(?:[\\x5C\\x2F]|[A-Za-z]:[\\x5C\\x2F])');
  const projected = new RegExp(wire.properties.expected_server_path.allOf[1].pattern.replace(/\\x\{([0-9a-f]+)\}/gi, '\\u{$1}'), 'u');
  const original = new RegExp(parameters.properties.expected_server_path.allOf[1].pattern);
  for (let value = 0; value < 65536; value++) assert.equal(projected.test(String.fromCharCode(value)), original.test(String.fromCharCode(value)));
  assert.ok(!/uD800/i.test(JSON.stringify(wire)), 'surrogate-range spelling must not reach the wire');
  // 缺省 description/parameters 时键不出现，投影不改变这一形态。
  const bare = buildQoderTools([{ name: 't', description: '', parameters: undefined }]);
  assert.deepEqual(bare, [{ type: 'function', function: { name: 't' } }]);
  assert.deepEqual(buildQoderTools(undefined), []);
});

test('Owned-session cancellation confirms idle on both older and V4 host projections', async () => {
  const client = Object.create(DshClient.prototype);
  let running = false;
  client.rpc = async method => method === 'session/projections' ? { values: { inbox: { 'next-turn': [], 'next-step': [] } } } : method === 'session/list' ? { items: [{ sessionId: 'owned', running }] } : {};
  assert.equal(await client.stopOwnedSession('owned'), true);
  running = true; assert.equal(await client.stopOwnedSession('owned'), false);
});
