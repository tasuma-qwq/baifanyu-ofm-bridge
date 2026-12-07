import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createProxySettingsApi } from '../src/proxy-page-api.js';
import { createAccountStore } from '../src/accounts/store.js';
import { registerChannelImplementation, LOGIN_METHOD } from '../src/channels/registry.js';
import { fetchQoderCreditBalance, QODER_PRODUCTS } from '../src/channels/qoder.js';
import { fetchTraeCreditBalance } from '../src/channels/trae.js';

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bfy-balance-'));

async function serve(api) {
  const server = http.createServer((req, res) => api(req, res));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const call = async route => {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, { headers: { host: `127.0.0.1:${port}`, 'sec-fetch-site': 'same-origin' } });
    return { status: response.status, body: await response.json() };
  };
  return { call, close: () => new Promise(resolve => server.close(resolve)) };
}

test('Qoder 积分协议：按 OFM credits.balances 解析套餐和剩余积分', async () => {
  let request;
  const result = await fetchQoderCreditBalance({ access_token: 'SECRET-QODER' }, QODER_PRODUCTS.qodercn, {
    fetcher: async (url, options) => {
      request = { url, options };
      return { ok: true, json: async () => ({ qoderUsage: {
        userQuota: { total: 100, used: 25, unit: 'credits' },
        addOnQuota: { remaining: 7, total: 10, used: 3, unit: 'credits' },
      } }) };
    },
  });
  assert.equal(result.error, undefined);
  assert.equal(result.balance.total, 82);
  assert.deepEqual(result.balance.packages.map(item => item.remaining), [75, 7]);
  assert.equal(request.url, 'https://openapi.qoder.com.cn/sash/api/v2/me/usage');
  assert.equal(request.options.headers.Authorization, 'Bearer SECRET-QODER');
});

test('TRAE 积分协议：解析额度包、派生稳定设备头且不返回凭据', async () => {
  let request;
  const result = await fetchTraeCreditBalance({ access_token: 'SECRET-TRAE', uid: 'user-42' }, undefined, {
    fetcher: async (url, options) => {
      request = { url, options };
      return { ok: true, status: 200, text: async () => JSON.stringify({ user_entitlement_pack_list: [
        { entitlement_base_info: { display_desc: '每月登录赠送', quota: { credits_limit: 500 } }, usage: { credits_amount: 120 }, expire_time: 1790783999 },
        { entitlement_base_info: { display_desc: '签到奖励', quota: { credits_limit: 150 } }, usage: { credits_amount: 0 }, expire_time: 1790783999 },
      ] }) };
    },
  });
  assert.equal(result.error, undefined);
  assert.equal(result.balance.total, 530);
  assert.deepEqual(result.balance.packages.map(item => item.name), ['每月登录赠送', '签到奖励']);
  assert.equal(request.url, 'https://api.trae.cn/trae/api/v2/pay/ide_user_ent_usage');
  assert.match(request.options.headers.Authorization, /^Cloud-IDE-JWT /);
  assert.ok(request.options.headers['X-Market-User-Id']);
  assert.equal(JSON.stringify(result).includes('SECRET-TRAE'), false);
});

test('账号积分接口：返回每个账号的实时余额，不返回凭据', async () => {
  const dir = tmpDir();
  const accounts = createAccountStore({ dir });
  const created = await accounts.add({ channel: 'qodercn', externalId: 'u-1', label: 'Qoder', credentialRef: 'baifanyu-account/u-1', state: 'connected' });
  const secret = 'ACCOUNT-SECRET';
  registerChannelImplementation('qodercn', {
    startLogin: async () => ({ method: LOGIN_METHOD.DEVICE, wait: new Promise(() => {}), dispose: () => {} }),
    getBalance: async ({ credential }) => {
      assert.equal(credential.access_token, secret);
      return { balance: { total: 88, packages: [{ name: '套餐额度', unit: 'credits', remaining: 88, total: 100, used: 12 }] } };
    },
  });
  const api = createProxySettingsApi({
    configFile: path.join(dir, 'proxy.config.json'), dshHome: dir, accounts,
    resolveCredential: async () => ({ access_token: secret }), owner: 'test',
  });
  const server = await serve(api);
  try {
    const result = await server.call('/api/baifanyu-ofm/accounts/balances');
    assert.equal(result.status, 200);
    assert.equal(result.body.accounts[0].accountId, created.account.id);
    assert.equal(result.body.accounts[0].balance.total, 88);
    assert.equal(JSON.stringify(result.body).includes(secret), false);
  } finally { await server.close(); }
});
