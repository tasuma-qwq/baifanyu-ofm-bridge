import test from 'node:test';
import assert from 'node:assert/strict';
import { createAccountRouter, ACCOUNT_CHANNEL_IDS } from '../src/accounts/router.js';
import { createRuntime } from '../src/runtime/index.js';
import { createTransportRegistry } from '../src/runtime/transports.js';

test('Router summarizes ten real channel capabilities without copying credentials', async () => {
  const router = createAccountRouter({ rpc: async method => method === 'account.list'
    ? { accounts: [{ id: 'a', nickname: 'account', enabled: true, credentialRef: 'SECRET-REF', access_token: 'SECRET' }] }
    : method === 'model.list' ? { models: [{ id: 'm', name: 'Model', disabled: false }] } : { autoCheckin: { enabled: false } } });
  const value = await router.snapshot({});
  assert.equal(value.channels.length, 10);
  assert.equal(value.channels[0].accounts[0].id, 'a');
  assert.equal(JSON.stringify(value).includes('SECRET'), false);
});

test('Router validates ownership and refreshes live catalog after model changes', async () => {
  const calls = [];
  let refreshed = 0;
  const router = createAccountRouter({ runtime: { refreshListings: async () => refreshed++ }, rpc: async (method, payload) => {
    calls.push({ method, payload });
    if (method === 'account.list') return { accounts: [{ id: 'mine' }] };
    if (method === 'model.list') return { models: [{ id: 'm' }] };
    return { success: true };
  } });
  await assert.rejects(router.action({ action: 'delete', channel: 'qoder', accountId: 'another-channel' }), /不属于/);
  assert.equal(calls.some(c => c.method === 'account.delete'), false);
  await router.action({ action: 'model', channel: 'qoder', modelId: 'm', disabled: true });
  assert.equal(refreshed, 1);
  assert.equal(calls.at(-1).method, 'model.setDisabled');
  await assert.rejects(router.action({ action: 'model', channel: 'qoder', modelId: 'unlisted', disabled: true }), /不属于/);
});

test('Account-only runtime excludes public/official providers and rejects direct public calls', async () => {
  let submitted = 0;
  const runtime = createRuntime({ refreshMs: 0, allowedChannels: ACCOUNT_CHANNEL_IDS, transports: createTransportRegistry([{
    id: 'gateway', kind: 'ofm-compat', configured: true, describe: () => ({}),
    listModels: async () => ({ available: true, models: ['our-free-model/free', 'qodercn/dfmodel', 'deepseek-official/m'] }),
    stream: async function* () { submitted++; yield { type: 'text', text: 'OK' }; },
  }]) });
  const catalog = await runtime.catalog();
  assert.deepEqual(catalog.entries.map(m => m.channel), ['qodercn']);
  const result = [];
  for await (const c of runtime.dispatch({ lane: { channel: 'our-free-model', model: 'free', transport: 'gateway' } })) result.push(c);
  assert.equal(result[0].code, 'ACCOUNT_CHANNEL_REQUIRED');
  assert.equal(submitted, 0);
  await runtime.disposeAll();
});

test('Account management validates rename/order, exposes cooldowns and delegates supported credit locking', async () => {
  const calls = [];
  const router = createAccountRouter({ rpc: async (method, payload) => {
    calls.push({ method, payload });
    if (method === 'account.list') return { accounts: [{ id: 'a', source: 'local', nickname: 'first', enabled: true, modelRateLimits: { future: Date.now() + 60000, past: 1 }, access_token: 'DO_NOT_EXPOSE' }, { id: 'b', source: 'local' }] };
    if (method === 'model.list') return { models: [{ id: 'm', name: 'Model' }] };
    if (method === 'credits.permanentLock') return { locked: payload.locked ?? true };
    return { success: true };
  } });
  const snapshot = await router.snapshot();
  assert.equal(snapshot.channels.find(c => c.id === 'loomy').permanentLocked, true);
  assert.deepEqual(snapshot.channels[0].accounts[0].cooldowns.map(c => c.model), ['future']);
  assert.ok(!JSON.stringify(snapshot).includes('DO_NOT_EXPOSE'));
  await router.action({ action: 'rename', channel: 'trae', accountId: 'a', label: 'Daily account' });
  assert.equal(calls.at(-1).payload.patch.nickname, 'Daily account');
  await assert.rejects(router.action({ action: 'rename', channel: 'trae', accountId: 'a', label: '' }));
  await router.action({ action: 'reorder', channel: 'trae', orderedIds: ['b', 'a'] });
  assert.deepEqual(calls.at(-1).payload.orderedIds, ['b', 'a']);
  await assert.rejects(router.action({ action: 'reorder', channel: 'trae', orderedIds: ['b', 'a', 'outside'] }));
  await router.action({ action: 'permanentLock', channel: 'loomy', locked: false });
  assert.equal(calls.at(-1).method, 'credits.permanentLock');
  await assert.rejects(router.action({ action: 'permanentLock', channel: 'trae', locked: false }));
  await router.action({ action: 'test', channel: 'trae', accountId: 'a', modelId: 'm' });
  assert.equal(calls.at(-1).payload.modelId, 'm');
});
