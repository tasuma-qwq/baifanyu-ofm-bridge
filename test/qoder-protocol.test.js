// P1-2 Qoder 设备码协议：全部用假 fetcher 验证，不触网。
//
// 覆盖上游注释里逐条写明、且踩过坑的语义：
//   - 404 = 用户未授权，必须继续轮询（不是错误）；
//   - 其它非 2xx = 服务端异常，立即失败；
//   - 2xx 但无 token = 继续；
//   - 连续网络失败达上限才失败；
//   - 超时 / 取消；
//   - CN 与国际版的 base URL 与 clientId 必须不同（用错会「授权页正常、点授权报参数无效」）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  QODER_PRODUCTS, getQoderProduct, createPkce, createDeviceSession, buildAuthUrl, buildPollUrl,
  parseTokenPayload, buildCredential, isRefreshable, credentialExpiresAt,
  pollDeviceToken, createQoderChannelImplementation, QoderLoginError,
} from '../src/channels/qoder.js';

/** 依次返回预设响应的假 fetcher，并记录请求。 */
function fakeFetcher(responses) {
  const calls = [];
  let index = 0;
  const fetcher = async (url, init) => {
    calls.push({ url, init });
    const next = responses[Math.min(index, responses.length - 1)];
    index += 1;
    if (next instanceof Error) throw next;
    return {
      status: next.status,
      ok: next.status >= 200 && next.status < 300,
      json: async () => next.body,
    };
  };
  return { fetcher, calls };
}

const fast = { pollIntervalMs: 1, timeoutMs: 5000, now: () => Date.now() };

test('产品参数：CN 与国际版的 base URL 与 clientId 完全不同', () => {
  const intl = getQoderProduct('qoder');
  const cn = getQoderProduct('qodercn');
  assert.notEqual(intl.clientId, cn.clientId, 'clientId 必须不同——用错会授权页正常但点授权报参数无效');
  assert.notEqual(intl.openApiBase, cn.openApiBase);
  assert.equal(cn.authBase, 'https://qoder.cn');
  assert.equal(cn.openApiBase, 'https://openapi.qoder.com.cn');
  assert.equal(intl.authBase, 'https://qoder.com');
  assert.throws(() => getQoderProduct('nope'), /未知 Qoder 产品/);
});

test('PKCE：verifier 长度在 43–128，challenge 是 base64url sha256', async () => {
  const { createHash } = await import('node:crypto');
  for (let i = 0; i < 20; i += 1) {
    const { verifier, challenge } = createPkce();
    assert.ok(verifier.length >= 43 && verifier.length <= 128, `verifier 长度越界：${verifier.length}`);
    assert.match(verifier, /^[A-Za-z0-9\-._~]+$/, 'verifier 只能含 unreserved 字符');
    const expected = createHash('sha256').update(verifier).digest('base64url');
    assert.equal(challenge, expected);
    assert.equal(/[+/=]/.test(challenge), false, 'challenge 必须是 base64url');
  }
});

test('授权 URL 携带 challenge/nonce/machine_id/client_id', () => {
  const cn = getQoderProduct('qodercn');
  const session = createDeviceSession({ machineId: 'mid-fixed' });
  const url = new URL(buildAuthUrl(session, cn));
  assert.equal(url.origin, 'https://qoder.cn');
  assert.equal(url.pathname, '/device/selectAccounts');
  assert.equal(url.searchParams.get('challenge_method'), 'S256');
  assert.equal(url.searchParams.get('machine_id'), 'mid-fixed');
  assert.equal(url.searchParams.get('client_id'), cn.clientId);
  assert.equal(url.searchParams.get('nonce'), session.nonce);
  assert.equal(url.searchParams.get('challenge'), session.pkce.challenge);
});

test('轮询 URL 携带 nonce/verifier，不带 client_id', () => {
  const cn = getQoderProduct('qodercn');
  const session = createDeviceSession();
  const url = new URL(buildPollUrl(session, cn));
  assert.equal(url.origin, 'https://openapi.qoder.com.cn');
  assert.equal(url.pathname, '/api/v1/deviceToken/poll');
  assert.equal(url.searchParams.get('verifier'), session.pkce.verifier);
  assert.equal(url.searchParams.get('nonce'), session.nonce);
  assert.equal(url.searchParams.get('client_id'), null);
});

test('轮询：404 表示用户未授权，继续轮询后成功', async () => {
  const { fetcher, calls } = fakeFetcher([
    { status: 404, body: { errorCode: 'NotFound' } },
    { status: 404, body: { errorCode: 'NotFound' } },
    { status: 200, body: { token: 'tok-1', refresh_token: 'ref-1', user_id: 'u1', user_name: '小明', expires_at: 1700000000000 } },
  ]);
  const cn = getQoderProduct('qodercn');
  const session = createDeviceSession();
  const payload = await pollDeviceToken(session, { product: cn, fetcher, ...fast });
  assert.equal(payload.accessToken, 'tok-1');
  assert.equal(payload.refreshToken, 'ref-1');
  assert.equal(payload.uid, 'u1');
  assert.equal(payload.expiresAt, 1700000000000);
  assert.equal(calls.length, 3, '两次 404 之后才能在第三次拿到 token');
});

test('轮询：其它非 2xx 立即失败，不当作「继续等用户」', async () => {
  const { fetcher, calls } = fakeFetcher([{ status: 500, body: {} }]);
  const cn = getQoderProduct('qodercn');
  await assert.rejects(
    pollDeviceToken(createDeviceSession(), { product: cn, fetcher, ...fast }),
    (error) => error instanceof QoderLoginError && error.code === 'QODER_SERVER_ERROR',
  );
  assert.equal(calls.length, 1, '服务端异常不应重试');
});

test('轮询：2xx 但无 token 继续等待', async () => {
  const { fetcher, calls } = fakeFetcher([
    { status: 200, body: { ok: true } },
    { status: 200, body: { access_token: 'tok-2' } },
  ]);
  const cn = getQoderProduct('qodercn');
  const payload = await pollDeviceToken(createDeviceSession(), { product: cn, fetcher, ...fast });
  assert.equal(payload.accessToken, 'tok-2');
  assert.equal(calls.length, 2);
});

test('轮询：连续网络失败达上限才失败', async () => {
  const boom = new Error('ECONNRESET');
  const { fetcher, calls } = fakeFetcher([boom, boom, boom, boom, boom]);
  const cn = getQoderProduct('qodercn');
  await assert.rejects(
    pollDeviceToken(createDeviceSession(), { product: cn, fetcher, ...fast, maxFailures: 3 }),
    (error) => error.code === 'QODER_UNREACHABLE' && error.retryable === true,
  );
  assert.equal(calls.length, 3);
});

test('轮询：中途恢复后失败计数清零', async () => {
  const boom = new Error('transient');
  const { fetcher } = fakeFetcher([
    boom, boom,
    { status: 404, body: {} }, // 成功过一次 → failures 归零
    boom, boom,
    { status: 200, body: { token: 'tok-3' } },
  ]);
  const cn = getQoderProduct('qodercn');
  const payload = await pollDeviceToken(createDeviceSession(), { product: cn, fetcher, ...fast, maxFailures: 3 });
  assert.equal(payload.accessToken, 'tok-3');
});

test('轮询：总超时抛 QODER_LOGIN_TIMEOUT', async () => {
  const { fetcher } = fakeFetcher([{ status: 404, body: {} }]);
  const cn = getQoderProduct('qodercn');
  let clock = 0;
  await assert.rejects(
    pollDeviceToken(createDeviceSession(), {
      product: cn, fetcher, pollIntervalMs: 1, now: () => (clock += 60),
    }),
    (error) => error.code === 'QODER_LOGIN_TIMEOUT',
  );
});

test('轮询：取消立即抛 CANCELLED 并停止后续请求', async () => {
  const controller = new AbortController();
  const { fetcher, calls } = fakeFetcher([{ status: 404, body: {} }]);
  const cn = getQoderProduct('qodercn');
  const promise = pollDeviceToken(createDeviceSession(), {
    product: cn, fetcher, pollIntervalMs: 5, timeoutMs: 60_000, signal: controller.signal,
  });
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(promise, (error) => error.code === 'CANCELLED');
  const seen = calls.length;
  await new Promise(r => setTimeout(r, 40));
  assert.equal(calls.length, seen, '取消后不得继续轮询');
});

test('token 解析：字段别名与时间戳形态', () => {
  assert.equal(parseTokenPayload({ device_token: 'd' }).accessToken, 'd');
  assert.equal(parseTokenPayload({ access_token: 'a' }).accessToken, 'a');
  assert.equal(parseTokenPayload({ token: 't' }).accessToken, 't');
  assert.equal(parseTokenPayload(null).accessToken, '');
  assert.equal(parseTokenPayload([]).accessToken, '');
  assert.equal(parseTokenPayload({ expiresAt: '1700000000000' }).expiresAt, 1700000000000);
  assert.equal(parseTokenPayload({ expires_at: '2026-11-12T00:00:00Z' }).expiresAt, Date.parse('2026-11-12T00:00:00Z'));
  assert.equal(parseTokenPayload({}).expiresAt, undefined, '无法解析时不编造过期时间');
  assert.equal(parseTokenPayload({ userId: 'u' }).uid, 'u');
});

test('凭据构造：字段名沿用客户端读的形状，refreshable 取决于 refresh_token', () => {
  const credential = buildCredential(
    { accessToken: 'A', refreshToken: 'R', expiresAt: 123, uid: 'u', userName: '小明' },
    { machineId: 'mid' },
  );
  assert.equal(credential.security_oauth_token, 'A');
  assert.equal(credential.access_token, 'A');
  assert.equal(credential.refresh_token, 'R');
  assert.equal(credential.expire_time, 123);
  assert.equal(credential.machine_id, 'mid');
  assert.equal(credential.uid, 'u');
  assert.equal(credential.nickname, '小明');
  assert.equal(isRefreshable(credential), true);
  assert.equal(credentialExpiresAt(credential), 123);

  const noRefresh = buildCredential({ accessToken: 'B' }, { machineId: 'm2' });
  assert.equal(isRefreshable(noRefresh), false, '没有 refresh_token 就不能宣称可续期');
  assert.equal(credentialExpiresAt(noRefresh), 0, '过期时间未知时报 0，不猜');
});

test('渠道实现：startLogin 立即返回 URL，dispose 中止轮询', async () => {
  const { fetcher, calls } = fakeFetcher([{ status: 404, body: {} }]);
  const channel = createQoderChannelImplementation('qodercn', { fetcher, pollIntervalMs: 5, timeoutMs: 60_000 });
  const started = await channel.startLogin();
  assert.equal(started.method, 'device');
  assert.match(started.loginUrl, /^https:\/\/qoder\.cn\/device\/selectAccounts\?/);
  // 立即返回：此刻轮询才刚开始
  assert.ok(calls.length <= 1);

  started.dispose();
  await assert.rejects(started.wait, (error) => error.code === 'CANCELLED');
  const seen = calls.length;
  await new Promise(r => setTimeout(r, 30));
  assert.equal(calls.length, seen, 'dispose 之后不得继续轮询');
});

test('渠道实现：成功后产出可直接保存的凭据 JSON 与账号元数据', async () => {
  const { fetcher } = fakeFetcher([
    { status: 200, body: { token: 'T', refresh_token: 'R', user_id: 'uid-9', user_name: '小红', expires_at: 999 } },
  ]);
  const channel = createQoderChannelImplementation('qodercn', { fetcher, pollIntervalMs: 1 });
  const started = await channel.startLogin();
  const result = await started.wait;
  assert.equal(result.externalId, 'uid-9');
  assert.equal(result.label, '小红');
  assert.equal(result.refreshable, true);
  assert.equal(result.expiresAt, 999);
  assert.equal(result.credentialRefHint, 'QODERCN_ACCESS_TOKEN');
  const parsed = JSON.parse(result.credential);
  assert.equal(parsed.access_token, 'T');
  assert.equal(parsed.refresh_token, 'R');
  assert.equal(typeof parsed.machine_id, 'string');
  assert.ok(parsed.machine_id.length > 0, 'machine_id 必须随凭据保存');
});
