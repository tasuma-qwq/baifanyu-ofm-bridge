// P1-3 TRAE 本机回调授权：全部离线验证，不触网、不用真实账号。
//
// 重点覆盖上游踩过的两个真实缺陷：
//   1. 回调参数名必须是 auth_callback_url（写成 callback_url / redirect_uri 会让授权页永远停在「认证中」）；
//   2. 回调有两种形态（老流程直传 refreshToken、新流程走 PKCE 只回 code）；
//      只有 code 是**合法回调**，必须报「暂不支持 PKCE」，不能报「无效」。
// 另外验证本机回调端口生命周期（占用顺延、取消释放）。
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import {
  TRAE_PRODUCT, machineTraceId, buildLoginUrl, parseCallback, parseCallbackDetailed,
  fixNicknameMojibake, startCallbackServer, jwtExpiresAtMs, buildCredential,
  createTraeChannelImplementation, exchangeToken,
} from '../src/channels/trae.js';

test('登录 URL：17 个协议参数齐全，且用 auth_callback_url', () => {
  const url = new URL(buildLoginUrl({ machineId: 'mid', deviceId: 'did', callbackUrl: 'http://127.0.0.1:18080/authorize' }));
  assert.equal(url.origin, 'https://www.trae.cn');
  assert.equal(url.pathname, '/authorization');
  const params = url.searchParams;
  // 上游注释点名的关键参数
  assert.equal(params.get('auth_callback_url'), 'http://127.0.0.1:18080/authorize');
  assert.equal(params.has('callback_url'), false, '不能写 callback_url');
  assert.equal(params.has('redirect_uri'), false, '不能写 redirect_uri');
  for (const key of ['login_version', 'auth_from', 'login_channel', 'plugin_version', 'auth_type',
    'client_id', 'redirect', 'login_trace_id', 'machine_id', 'device_id',
    'x_device_id', 'x_machine_id', 'x_device_brand', 'x_device_type', 'x_os_version', 'x_app_version', 'x_app_type']) {
    assert.ok(params.get(key) !== null && params.get(key) !== '', `缺少参数 ${key}`);
  }
  assert.equal(params.get('auth_type'), 'local', '决定走本地回传分支');
  assert.equal(params.get('client_id'), TRAE_PRODUCT.clientId);
  assert.equal(params.get('login_trace_id'), machineTraceId('mid', 'did'));
});

test('machineTraceId：取拼接后的后 16 位，不足左侧补 0', () => {
  assert.equal(machineTraceId('a', 'b'), '00000000000000ab');
  // '1234567890' + 'ABCDEF' = 16 字符，正好取满
  assert.equal(machineTraceId('1234567890', 'ABCDEF'), '1234567890ABCDEF');
  // 超长时只留后 16
  assert.equal(machineTraceId('12345678901234567890', 'XX'), '5678901234567890XX'.slice(-16));
  assert.equal(machineTraceId('12345678', '12345678'), '1234567812345678');
});

test('回调解析：老流程直传 refreshToken + userInfo/userJwt', () => {
  const userInfo = encodeURIComponent(JSON.stringify({ UserID: 'u-1', ScreenName: '张三', TenantID: 't-9' }));
  const userJwt = encodeURIComponent(JSON.stringify({ Token: 'T', RefreshToken: 'R2' }));
  const info = parseCallback(`/authorize?refreshToken=R1&userInfo=${userInfo}&userJwt=${userJwt}`);
  assert.equal(info.refreshToken, 'R1', 'query 的 refreshToken 优先');
  assert.equal(info.accessToken, '', '有 refreshToken 时不用 userJwt.Token 兜底');
  assert.equal(info.uid, 'u-1');
  assert.equal(info.nickname, '张三');
  assert.equal(info.enterpriseId, 't-9');
});

test('回调解析：query 缺 refreshToken 时回退 userJwt.RefreshToken', () => {
  const userJwt = encodeURIComponent(JSON.stringify({ Token: 'TOK', RefreshToken: 'JWT-R' }));
  const info = parseCallback(`/authorize?userJwt=${userJwt}`);
  assert.equal(info.refreshToken, 'JWT-R');
  assert.equal(info.accessToken, '', '回退到 refreshToken 后不再用 accessToken');
});

test('回调解析：完全没有 token 时才用 userJwt.Token 兜底', () => {
  const userJwt = encodeURIComponent(JSON.stringify({ Token: 'ONLY-ACCESS' }));
  const info = parseCallback(`/authorize?userJwt=${userJwt}`);
  assert.equal(info.refreshToken, '');
  assert.equal(info.accessToken, 'ONLY-ACCESS');
});

test('回调解析：只有 code 的 PKCE 回调是合法回调，报「暂不支持」而不是「无效」', () => {
  const detail = parseCallbackDetailed('/authorize?code=ABC123&userInfo=%7B%22UserID%22%3A%22u%22%7D');
  assert.equal(detail.ok, false);
  assert.equal(detail.authCodeFlow, true, '必须标记为 PKCE 流程');
  assert.match(detail.reason, /PKCE/);
  assert.match(detail.reason, /暂不支持/);
  assert.equal(parseCallback('/authorize?code=ABC'), undefined, '只带 code 时无 token 可返回');
});

test('回调解析：authCodeInfo 是 JSON 或纯字符串都能取到 code', () => {
  const asJson = parseCallbackDetailed(`/authorize?authCodeInfo=${encodeURIComponent(JSON.stringify({ code: 'C1' }))}`);
  assert.equal(asJson.authCodeFlow, true);
  const asPlain = parseCallbackDetailed('/authorize?authCodeInfo=PLAIN-CODE');
  assert.equal(asPlain.authCodeFlow, true);
});

test('回调解析：既无 token 也无 code 时明确失败', () => {
  const detail = parseCallbackDetailed('/authorize?foo=1');
  assert.equal(detail.ok, false);
  assert.equal(detail.authCodeFlow, false);
  assert.match(detail.reason, /既没有 token 也没有 code/);
});

test('回调解析：URL 不可解析时返回原因而不是抛出', () => {
  const detail = parseCallbackDetailed('http://[bad');
  assert.equal(detail.ok, false);
  assert.match(detail.reason, /无法解析/);
});

test('昵称乱码修复：只在高位字符存在时尝试，且不产生替换符', () => {
  // UTF-8 的「测试」被按 latin1 解出的形态
  const mojibake = Buffer.from('测试', 'utf8').toString('latin1');
  assert.equal(fixNicknameMojibake(mojibake, 'u'), '测试');
  assert.equal(fixNicknameMojibake('正常昵称', 'u'), '正常昵称', '没有高位字符时原样返回');
  assert.equal(fixNicknameMojibake('', 'u'), '');
  assert.equal(fixNicknameMojibake(undefined, 'u'), '');
});

test('本机回调服务器：优先端口被占用时顺延到临时端口', async () => {
  // 先占住一个端口
  const blocker = net.createServer();
  await new Promise(resolve => blocker.listen(0, '127.0.0.1', resolve));
  const takenPort = blocker.address().port;
  try {
    const callback = await startCallbackServer({ preferredPort: takenPort });
    try {
      assert.equal(callback.error, undefined, '占用时应顺延而不是失败');
      assert.notEqual(callback.port, takenPort);
      assert.ok(callback.port > 0);
      assert.match(callback.callbackUrl, /^http:\/\/127\.0\.0\.1:\d+\/authorize$/);
    } finally { await callback.close(); }
  } finally { await new Promise(resolve => blocker.close(resolve)); }
});

test('本机回调服务器：收到回调即解析并关闭；非 /authorize 路径回 404', async () => {
  const callback = await startCallbackServer({ preferredPort: 0 });
  try {
    // 非授权路径
    const notFound = await fetch(`http://127.0.0.1:${callback.port}/other`);
    assert.equal(notFound.status, 404);

    const waiting = callback.waitForCallback();
    const userInfo = encodeURIComponent(JSON.stringify({ UserID: 'uid-7', ScreenName: '李四' }));
    const hit = await fetch(`http://127.0.0.1:${callback.port}/authorize?refreshToken=RF&userInfo=${userInfo}`);
    assert.equal(hit.status, 200);
    assert.match(await hit.text(), /授权已完成/);
    const info = await waiting;
    assert.equal(info.refreshToken, 'RF');
    assert.equal(info.uid, 'uid-7');
  } finally { await callback.close(); }
});

test('token 交换：成功、无 token、HTTP 错误、传输错误分别归因', async () => {
  const okExchange = await exchangeToken({
    refreshToken: 'R', machineId: 'm', deviceId: 'd',
    fetcher: async () => ({ ok: true, status: 200, json: async () => ({ data: { Token: 'A', RefreshToken: 'R2', token_expire_at: 1700000000 } }) }),
  });
  assert.equal(okExchange.accessToken, 'A');
  assert.equal(okExchange.refreshToken, 'R2');
  assert.equal(okExchange.tokenExpireAt, 1700000000);

  const empty = await exchangeToken({
    refreshToken: 'R', machineId: 'm', deviceId: 'd',
    fetcher: async () => ({ ok: true, status: 200, json: async () => ({ data: {} }) }),
  });
  assert.equal(empty.error.code, 'TRAE_EXCHANGE_EMPTY');

  const http500 = await exchangeToken({
    refreshToken: 'R', machineId: 'm', deviceId: 'd',
    fetcher: async () => ({ ok: false, status: 500, json: async () => ({}) }),
  });
  assert.equal(http500.error.code, 'TRAE_EXCHANGE_FAILED');
  assert.match(http500.error.message, /500/);

  const boom = await exchangeToken({
    refreshToken: 'R', machineId: 'm', deviceId: 'd',
    fetcher: async () => { throw new Error('ECONNRESET'); },
  });
  assert.equal(boom.error.code, 'TRAE_EXCHANGE_TRANSPORT');
});

test('凭据构造：过期时间逐级回退，JWT exp 解析不出时不编造', () => {
  const base = { info: { uid: 'u', nickname: 'n', enterpriseId: 'e' }, machineId: 'm', deviceId: 'd' };
  // 毫秒级
  const ms = buildCredential({ ...base, exchange: { accessToken: 'A', refreshToken: 'R', tokenExpireAt: 1_700_000_000_000, tokenExpireDuration: 0 } });
  assert.equal(ms.expires_at, '1700000000000');
  // 秒级 → 转毫秒
  const sec = buildCredential({ ...base, exchange: { accessToken: 'A', refreshToken: 'R', tokenExpireAt: 1_700_000_000, tokenExpireDuration: 0 } });
  assert.equal(sec.expires_at, '1700000000000');
  // duration → now + duration
  const dur = buildCredential({ ...base, exchange: { accessToken: 'A', refreshToken: 'R', tokenExpireAt: 0, tokenExpireDuration: 60 }, now: 1000 });
  assert.equal(dur.expires_at, '61000');
  // 都没有 → JWT exp；解析不出给空串
  const none = buildCredential({ ...base, exchange: { accessToken: 'not-a-jwt', refreshToken: 'R', tokenExpireAt: 0, tokenExpireDuration: 0 } });
  assert.equal(none.expires_at, '');
  assert.equal(jwtExpiresAtMs('a.b.c'), undefined);
});

test('渠道实现：startLogin 起监听并返回登录 URL，回调后产出凭据', async () => {
  const channel = createTraeChannelImplementation({
    preferredPort: 0,
    fetcher: async () => ({ ok: true, status: 200, json: async () => ({ data: { Token: 'ACC', RefreshToken: 'REF', token_expire_duration: 3600 } }) }),
  });
  const started = await channel.startLogin();
  assert.equal(started.method, 'loopback');
  assert.match(started.loginUrl, /^https:\/\/www\.trae\.cn\/authorization\?/);
  assert.ok(started.callbackPort > 0);

  const waiting = started.wait;
  const userInfo = encodeURIComponent(JSON.stringify({ UserID: 'uid-1', ScreenName: '王五' }));
  await fetch(`http://127.0.0.1:${started.callbackPort}/authorize?refreshToken=RF&userInfo=${userInfo}`);
  const result = await waiting;
  assert.equal(result.externalId, 'uid-1');
  assert.equal(result.label, '王五');
  assert.equal(result.refreshable, true);
  assert.equal(result.credentialRefHint, 'TRAE_ACCESS_TOKEN');
  const credential = JSON.parse(result.credential);
  assert.equal(credential.access_token, 'ACC');
  assert.equal(credential.refresh_token, 'REF');
  assert.ok(credential.machine_id.length > 0);
});

test('渠道实现：dispose 关掉回调端口，不泄漏监听', async () => {
  const channel = createTraeChannelImplementation({ preferredPort: 0 });
  const started = await channel.startLogin();
  const port = started.callbackPort;
  started.dispose();
  await new Promise(r => setTimeout(r, 120));
  await assert.rejects(fetch(`http://127.0.0.1:${port}/authorize?refreshToken=x`), '端口应已关闭');
});

test('渠道实现：PKCE 回调让 wait 以明确原因失败', async () => {
  const channel = createTraeChannelImplementation({ preferredPort: 0 });
  const started = await channel.startLogin();
  const waiting = started.wait;
  await fetch(`http://127.0.0.1:${started.callbackPort}/authorize?code=ONLY-CODE`);
  await assert.rejects(waiting, (error) => error.code === 'TRAE_PKCE_UNSUPPORTED');
});
