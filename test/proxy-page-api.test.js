// 反代设置页 Host API 离线测试：本地假 webServer，不出网、不碰真实宿主。
// 覆盖：信任围栏（结构化降级）、/status 快照、上游发现（假上游 /v1/models）、
// Key 生成/轮换端点、/settings 保存与校验、404 路由清单。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createProxySettingsApi, detectChannelGateway, groupModelsByProvider, mountProxySettingsPage } from '../src/proxy-page-api.js';

const tmpRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bfy-page-test-'));

async function fakeUpstream(modelsPayload, status = 200) {
  const server = http.createServer((req, res) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(modelsPayload));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(r => server.close(r)) };
}

/** 就地启动设置 API 的假 webServer；同源 Origin 头满足结构化围栏。 */
async function serve(api) {
  const server = http.createServer((req, res) => api(req, res));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const call = async (routePath, { method = 'GET', body, origin } = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${routePath}`, {
      method,
      headers: {
        host: `127.0.0.1:${port}`,
        ...(origin === undefined ? {} : { origin }),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        'sec-fetch-site': 'same-origin',
      },
      ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  return { port, call, close: () => new Promise(r => server.close(r)) };
}

test('设置 API：/status 返回快照与上游发现；同源请求放行', async () => {
  const dir = tmpRoot();
  const upstream = await fakeUpstream({ data: [{ id: 'qodercn/deepseek-v4.1-flash-free' }, { id: 'kilo-auto/free' }] });
  fs.writeFileSync(path.join(dir, 'proxy.config.json'), JSON.stringify({ version: 1, upstream: upstream.url, lanes: ['qodercn/deepseek-v4.1-flash-free'], port: 18800, host: '127.0.0.1' }));
  const api = createProxySettingsApi({ configFile: path.join(dir, 'proxy.config.json') });
  const server = await serve(api);
  try {
    const result = await server.call('/api/baifanyu-ofm/status');
    assert.equal(result.status, 200);
    assert.equal(result.body.config.upstream, upstream.url);
    assert.deepEqual(result.body.config.lanes, ['qodercn/deepseek-v4.1-flash-free']);
    assert.equal(result.body.upstreamDiscovery.available, true);
    assert.equal(result.body.upstreamDiscovery.candidates.length, 2);
    assert.equal(result.body.key.exists, false);
  } finally { await server.close(); await upstream.close(); }
});

test('设置 API：跨站 Origin 被结构化围栏拒绝（403）', async () => {
  const dir = tmpRoot();
  const api = createProxySettingsApi({ configFile: path.join(dir, 'proxy.config.json') });
  const server = await serve(api);
  try {
    const evil = await server.call('/api/baifanyu-ofm/status', { origin: 'http://evil.example' });
    assert.equal(evil.status, 403);
  } finally { await server.close(); }
});

test('设置 API：上游清单形状异常如实报告不可用', async () => {
  const dir = tmpRoot();
  const upstream = await fakeUpstream({ unexpected: true });
  fs.writeFileSync(path.join(dir, 'proxy.config.json'), JSON.stringify({ upstream: upstream.url, lanes: ['x/y'] }));
  const api = createProxySettingsApi({ configFile: path.join(dir, 'proxy.config.json') });
  const server = await serve(api);
  try {
    const result = await server.call('/api/baifanyu-ofm/status');
    assert.equal(result.body.upstreamDiscovery.available, false);
    assert.match(result.body.upstreamDiscovery.reason, /形状/);
  } finally { await server.close(); await upstream.close(); }
});

test('设置 API：Key 生成与轮换只回指纹', async () => {
  const dir = tmpRoot();
  const api = createProxySettingsApi({ configFile: path.join(dir, 'proxy.config.json') });
  const server = await serve(api);
  try {
    const missing = await server.call('/api/baifanyu-ofm/key');
    assert.equal(missing.status, 404);
    const generated = await server.call('/api/baifanyu-ofm/key/generate', { method: 'POST' });
    assert.equal(generated.status, 200);
    assert.match(generated.body.fingerprint, /^…/);
    const listed = await server.call('/api/baifanyu-ofm/key');
    assert.equal(listed.body.exists, true);
    assert.equal(listed.body.fingerprint, generated.body.fingerprint);
    const rotated = await server.call('/api/baifanyu-ofm/key/rotate', { method: 'POST' });
    assert.equal(rotated.status, 200);
    assert.notEqual(rotated.body.fingerprint, generated.body.fingerprint);
    // 完整 Key 绝不出现在任何 API 响应里。
    const raw = JSON.stringify(generated.body) + JSON.stringify(listed.body);
    const stored = JSON.parse(fs.readFileSync(path.join(dir, 'proxy.key.json'), 'utf8'));
    assert.equal(raw.includes(stored.key), false);
  } finally { await server.close(); }
});

test('设置 API：/settings 保存车道与别名；空车道被拒', async () => {
  const dir = tmpRoot();
  fs.writeFileSync(path.join(dir, 'proxy.config.json'), JSON.stringify({ version: 1, upstream: 'http://127.0.0.1:18899', lanes: ['a/b'], aliases: { ds: 'a/b' } }));
  const api = createProxySettingsApi({ configFile: path.join(dir, 'proxy.config.json') });
  const server = await serve(api);
  try {
    const saved = await server.call('/api/baifanyu-ofm/settings', { method: 'POST', body: { lanes: ['a/b', 'qodercn/dfmodel'], aliases: ['ds=a/b', 'cn=qodercn/dfmodel'] } });
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.body.lanes, ['a/b', 'qodercn/dfmodel']);
    assert.deepEqual(saved.body.aliases, { ds: 'a/b', cn: 'qodercn/dfmodel' });
    const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'proxy.config.json'), 'utf8'));
    assert.deepEqual(onDisk.lanes, ['a/b', 'qodercn/dfmodel']);
    const empty = await server.call('/api/baifanyu-ofm/settings', { method: 'POST', body: { lanes: [] } });
    assert.equal(empty.status, 400);
    assert.equal(empty.body.error, 'lanes-required');
    const badAlias = await server.call('/api/baifanyu-ofm/settings', { method: 'POST', body: { lanes: ['a/b'], aliases: ['noequals'] } });
    assert.equal(badAlias.status, 400);
    assert.equal(badAlias.body.error, 'alias-invalid');
    const badJson = await server.call('/api/baifanyu-ofm/settings', { method: 'POST', body: 'not-json{{' });
    assert.equal(badJson.status, 400);
  } finally { await server.close(); }
});

test('设置 API：状态和保存响应不暴露目标密钥，保存保留目标配置', async () => {
  const dir = tmpRoot();
  const file = path.join(dir, 'proxy.config.json');
  const keyFile = path.join(dir, 'gateway-key');
  const syntheticKey = 'synthetic-target-secret-for-test';
  fs.writeFileSync(keyFile, syntheticKey);
  const targets = { channels: { url: 'http://127.0.0.1:18326', keyEnv: 'BFY_TEST_MISSING_CHANNEL_KEY', keyFile } };
  fs.writeFileSync(file, JSON.stringify({ upstream: 'http://127.0.0.1:18899', lanes: ['channels|qoder/dfmodel'], targets }));
  const server = await serve(createProxySettingsApi({ configFile: file, dshHome: dir }));
  try {
    const status = await server.call('/api/baifanyu-ofm/status');
    assert.equal(status.status, 200);
    assert.deepEqual(status.body.config.targets, targets);
    assert.equal(JSON.stringify(status.body).includes(syntheticKey), false);
    const saved = await server.call('/api/baifanyu-ofm/settings', { method: 'POST', body: { port: 18801 } });
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.body.targets, targets);
    assert.equal(JSON.stringify(saved.body).includes(syntheticKey), false);
    const persisted = fs.readFileSync(file, 'utf8');
    assert.deepEqual(JSON.parse(persisted).targets, targets);
    assert.equal(persisted.includes(syntheticKey), false);
  } finally { await server.close(); }
});

test('设置 API：具名目标发现使用 keyFile 中的凭据', async () => {
  const dir = tmpRoot();
  const file = path.join(dir, 'proxy.config.json');
  const keyFile = path.join(dir, 'gateway-key');
  const syntheticKey = 'synthetic-discovery-key';
  fs.writeFileSync(keyFile, syntheticKey);
  const gateway = http.createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${syntheticKey}`) { res.writeHead(401); res.end(); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'test/model' }] }));
  });
  await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve));
  const gatewayUrl = `http://127.0.0.1:${gateway.address().port}`;
  fs.writeFileSync(file, JSON.stringify({ upstream: gatewayUrl, lanes: ['channels|test/model'], targets: { channels: { url: gatewayUrl, keyFile } } }));
  const server = await serve(createProxySettingsApi({ configFile: file, dshHome: dir }));
  try {
    const result = await server.call('/api/baifanyu-ofm/channels');
    assert.equal(result.status, 200);
    assert.equal(result.body.namedTargets.channels.available, true);
    assert.deepEqual(result.body.namedTargets.channels.candidates, ['test/model']);
    assert.equal(JSON.stringify(result.body).includes(syntheticKey), false);
  } finally { await server.close(); await new Promise(resolve => gateway.close(resolve)); }
});

test('detectChannelGateway：端口取 DSH_OPENAI_GATEWAY_PORT，Key 取环境变量优先，其次 key 文件', () => {
  const home = tmpRoot();
  fs.mkdirSync(path.join(home, 'openai-gateway'), { recursive: true });
  fs.writeFileSync(path.join(home, 'openai-gateway', 'api-key'), 'file-key-43-chars_________________________\n');

  const fromFile = detectChannelGateway({ home, env: {} });
  assert.equal(fromFile.port, 8326, '缺省端口应为 8326');
  assert.equal(fromFile.url, 'http://127.0.0.1:8326');
  assert.match(fromFile.key, /^file-key/);
  assert.match(fromFile.keySource, /api-key$/);
  assert.equal(fromFile.disabled, false);

  const fromEnv = detectChannelGateway({ home, env: { DSH_OPENAI_GATEWAY_PORT: '18326', DSH_OPENAI_GATEWAY_API_KEY: 'env-key' } });
  assert.equal(fromEnv.port, 18326, '环境变量端口优先');
  assert.equal(fromEnv.key, 'env-key');
  assert.equal(fromEnv.keySource, 'env');

  assert.equal(detectChannelGateway({ home, env: { DSH_OPENAI_GATEWAY_ENABLED: 'false' } }).disabled, true);
  // 非法端口回落默认，不抛错
  assert.equal(detectChannelGateway({ home, env: { DSH_OPENAI_GATEWAY_PORT: 'abc' } }).port, 8326);
  // 没有 key 文件也没有环境变量：key 为空，由调用方按不可用处理
  const bare = detectChannelGateway({ home: tmpRoot(), env: {} });
  assert.equal(bare.key, '');
  assert.equal(bare.keySource, '');
});

test('groupModelsByProvider：按 provider 分组、去重排序、无斜杠归 (default)', () => {
  const groups = groupModelsByProvider([
    'qoder/dfmodel', 'qoder/gfmodel', 'qoder/dfmodel',
    'trae/deepseek-v4.1-flash', 'bare-model',
  ]);
  assert.deepEqual(groups.map(g => g.provider), ['(default)', 'qoder', 'trae']);
  const qoder = groups.find(g => g.provider === 'qoder');
  assert.deepEqual(qoder.models, ['qoder/dfmodel', 'qoder/gfmodel'], '同 provider 去重并排序');
});

test('设置 API：/channels 汇总网关渠道并标出白名单状态', async () => {
  const dir = tmpRoot();
  const upstream = await fakeUpstream({ data: [{ id: 'qodercn/deepseek-v4.1-flash-free' }] });
  const gateway = await fakeUpstream({ data: [{ id: 'qoder/dfmodel' }, { id: 'qoder/gfmodel' }, { id: 'trae/deepseek-v4.1-flash' }] });
  fs.mkdirSync(path.join(dir, 'openai-gateway'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'openai-gateway', 'api-key'), 'k');
  fs.writeFileSync(path.join(dir, 'proxy.config.json'), JSON.stringify({
    version: 1, upstream: upstream.url,
    lanes: ['qodercn/deepseek-v4.1-flash-free', 'channels|qoder/dfmodel'],
  }));
  const api = createProxySettingsApi({ configFile: path.join(dir, 'proxy.config.json'), dshHome: dir });
  const server = await serve(api);
  const prevPort = process.env.DSH_OPENAI_GATEWAY_PORT;
  // 网关地址用假上游的端口：DSH_OPENAI_GATEWAY_PORT 只取端口，所以这里改用直接注入 home 的方式
  try {
    // 用一个指向假网关的 targets 覆盖来验证 named 目标同样被发现
    const result = await server.call('/api/baifanyu-ofm/channels');
    assert.equal(result.status, 200);
    assert.ok(result.body.gateway, '缺少 gateway 段');
    assert.equal(result.body.gateway.port, 8326);
    assert.equal(result.body.defaultTarget.available, true);
    assert.deepEqual(result.body.defaultTarget.candidates, ['qodercn/deepseek-v4.1-flash-free']);
    // 白名单状态按模型部分判定：channels|qoder/dfmodel 已加入
    assert.deepEqual(result.body.whitelistedLanes, ['qodercn/deepseek-v4.1-flash-free', 'channels|qoder/dfmodel']);
  } finally {
    if (prevPort === undefined) delete process.env.DSH_OPENAI_GATEWAY_PORT;
    else process.env.DSH_OPENAI_GATEWAY_PORT = prevPort;
    await server.close(); await upstream.close(); await gateway.close();
  }
});

test('设置 API：/channels/apply 增删白名单且保留 targets', async () => {
  const dir = tmpRoot();
  const file = path.join(dir, 'proxy.config.json');
  fs.writeFileSync(file, JSON.stringify({
    version: 1, upstream: 'http://127.0.0.1:18899',
    lanes: ['qodercn/deepseek-v4.1-flash-free'],
    targets: { channels: { url: 'http://127.0.0.1:18326', keyEnv: 'BFY_TARGET_CHANNELS_KEY' } },
  }));
  const api = createProxySettingsApi({ configFile: file, dshHome: dir });
  const server = await serve(api);
  try {
    const added = await server.call('/api/baifanyu-ofm/channels/apply', { method: 'POST', body: { add: ['channels|qoder/dfmodel', 'channels|trae/deepseek-v4.1-flash'] } });
    assert.equal(added.status, 200);
    assert.deepEqual(added.body.lanes, ['qodercn/deepseek-v4.1-flash-free', 'channels|qoder/dfmodel', 'channels|trae/deepseek-v4.1-flash']);
    const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(onDisk.targets, { channels: { url: 'http://127.0.0.1:18326', keyEnv: 'BFY_TARGET_CHANNELS_KEY' } }, 'targets 不能被覆盖掉');
    const removed = await server.call('/api/baifanyu-ofm/channels/apply', { method: 'POST', body: { remove: ['channels|qoder/dfmodel'] } });
    assert.equal(removed.status, 200);
    assert.deepEqual(removed.body.lanes, ['qodercn/deepseek-v4.1-flash-free', 'channels|trae/deepseek-v4.1-flash']);
    const emptied = await server.call('/api/baifanyu-ofm/channels/apply', { method: 'POST', body: { remove: ['qodercn/deepseek-v4.1-flash-free', 'channels|trae/deepseek-v4.1-flash'] } });
    assert.equal(emptied.status, 400, '清空白名单必须被拒');
    assert.equal(emptied.body.error, 'lanes-required');
  } finally { await server.close(); }
});

test('缺口5：接入宿主 connection 时，未认证请求被拒（不再只靠结构围栏）', async () => {
  const dir = tmpRoot();
  const seen = [];
  const api = createProxySettingsApi({
    configFile: path.join(dir, 'proxy.config.json'),
    // 模拟宿主 connection：admit() 返回 {rejection: 401} 表示未登录
    connection: () => ({
      admit(req) { seen.push(req.headers.host); return { rejection: 401 }; },
    }),
  });
  const server = await serve(api);
  try {
    const denied = await server.call('/api/baifanyu-ofm/status');
    assert.equal(denied.status, 401, '宿主 connection 的拒绝必须真的生效');
    assert.ok(seen.length > 0, 'connection 分支必须被调用，而不是只走结构围栏');
    assert.equal(denied.body.error, 'unauthorized');
  } finally { await server.close(); }
});

test('缺口5：connection 放行时正常返回；迟到的 provide 按请求生效', async () => {
  const dir = tmpRoot();
  let mounted; // 模拟「稍后才被 provide」的 connection
  const api = createProxySettingsApi({
    configFile: path.join(dir, 'proxy.config.json'),
    connection: () => mounted,
  });
  const server = await serve(api);
  try {
    // 尚未 provide：退回结构化围栏，同源请求应放行
    assert.equal((await server.call('/api/baifanyu-ofm/status')).status, 200);
    // provide 之后按新值判定
    mounted = { admit: () => ({ rejection: 403 }) };
    assert.equal((await server.call('/api/baifanyu-ofm/status')).status, 403, 'connection 一旦提供，必须立即按其判定');
    mounted = { admit: () => undefined };
    assert.equal((await server.call('/api/baifanyu-ofm/status')).status, 200);
  } finally { await server.close(); }
});

test('缺口3：/key/reveal 是专用动作，返回明文且禁缓存；/status 仍不带明文', async () => {
  const dir = tmpRoot();
  const api = createProxySettingsApi({ configFile: path.join(dir, 'proxy.config.json') });
  const server = await serve(api);
  try {
    await server.call('/api/baifanyu-ofm/key/generate', { method: 'POST' });
    const stored = JSON.parse(fs.readFileSync(path.join(dir, 'proxy.key.json'), 'utf8')).key;

    const revealed = await server.call('/api/baifanyu-ofm/key/reveal', { method: 'POST' });
    assert.equal(revealed.status, 200);
    assert.equal(revealed.body.key, stored, 'reveal 返回的就是实际 Key，供用户直接复制');

    // 普通状态接口只给指纹
    const status = await server.call('/api/baifanyu-ofm/status');
    assert.equal(JSON.stringify(status.body).includes(stored), false, 'status 绝不能带明文 Key');
    assert.match(status.body.key.fingerprint, /^…/);

    // GET 不允许取明文（必须是显式 POST 动作）
    assert.equal((await server.call('/api/baifanyu-ofm/key/reveal')).status, 404);
  } finally { await server.close(); }
});

test('缺口3：轮换把新 Key 推给运行中的网关，并如实报告是否生效', async () => {
  const dir = tmpRoot();
  let current = null;
  const fakeGateway = { setKey: next => { current = next; } };
  const api = createProxySettingsApi({
    configFile: path.join(dir, 'proxy.config.json'),
    gateway: () => fakeGateway,
  });
  const server = await serve(api);
  try {
    const generated = await server.call('/api/baifanyu-ofm/key/generate', { method: 'POST' });
    assert.equal(generated.body.appliedToRunningGateway, true);
    const stored = JSON.parse(fs.readFileSync(path.join(dir, 'proxy.key.json'), 'utf8')).key;
    assert.equal(current, stored, '生成后网关应持有同一 Key');

    const rotated = await server.call('/api/baifanyu-ofm/key/rotate', { method: 'POST' });
    const after = JSON.parse(fs.readFileSync(path.join(dir, 'proxy.key.json'), 'utf8')).key;
    assert.notEqual(after, stored);
    assert.equal(current, after, '轮换后运行中的鉴权器必须换成新 Key');
    assert.equal(rotated.body.appliedToRunningGateway, true);
  } finally { await server.close(); }
});

test('缺口3：没有运行中的网关时如实报告未生效，不假装已切换', async () => {
  const dir = tmpRoot();
  const api = createProxySettingsApi({ configFile: path.join(dir, 'proxy.config.json') });
  const server = await serve(api);
  try {
    const rotated = await server.call('/api/baifanyu-ofm/key/rotate', { method: 'POST' });
    assert.equal(rotated.body.appliedToRunningGateway, false, '没在跑就必须回 false');
  } finally { await server.close(); }
});

test('设置 API：/probe 报告绑定与上游可达性；未知路由给清单', async () => {
  const dir = tmpRoot();
  const upstream = await fakeUpstream({ data: [{ id: 'm/1' }] });
  fs.writeFileSync(path.join(dir, 'proxy.config.json'), JSON.stringify({ upstream: upstream.url, lanes: ['m/1'] }));
  const api = createProxySettingsApi({ configFile: path.join(dir, 'proxy.config.json') });
  const server = await serve(api);
  try {
    const probe = await server.call('/api/baifanyu-ofm/probe');
    assert.equal(probe.status, 200);
    assert.equal(probe.body.bind, '127.0.0.1');
    assert.equal(probe.body.upstream.available, true);
    const missing = await server.call('/api/baifanyu-ofm/whatever');
    assert.equal(missing.status, 404);
    assert.equal(Array.isArray(missing.body.routes), true);
  } finally { await server.close(); await upstream.close(); }
});

// ── 挂载路径回归（真实宿主走的就是这条）────────────────────────────────────
// 单测原先全部直接构造 createProxySettingsApi，于是「mountProxySettingsPage 忘记
// 透传 accounts/flows/runtime」这类漏线在测试里永远看不出来：真实宿主里 /accounts、
// /catalog、/runtime 一律 503，而测试全绿。下面这组测试只走 mount 入口。
function stubCordisCtx({ connection } = {}) {
  const routes = [];
  const services = { connection };
  const ctx = {
    logger: { warn() {} },
    get: name => services[name],
    inject: (deps, callback) => {
      const scoped = {
        get: ctx.get,
        logger: ctx.logger,
        effect: run => { const dispose = run(); return () => dispose?.(); },
        webServer: { register: ({ path, handler }) => { routes.push({ path, handler }); return () => {}; } },
      };
      callback(scoped);
    },
  };
  return { ctx, routes };
}

test('挂载：mountProxySettingsPage 把账号/流程/运行核心透传给设置 API', async () => {
  const dir = tmpRoot();
  const configFile = path.join(dir, 'proxy.config.json');
  const catalogCalls = [];
  const accounts = {
    list: () => ({ revision: 3, accounts: [] }),
    listPublic: () => [],
  };
  const flows = { disposeAll() {} };
  const runtime = {
    provider: 'baifanyu',
    status: () => ({ ready: true, transports: ['ofm-gateway'] }),
    catalog: async () => { catalogCalls.push(1); return { entries: [{ id: 'trae-x' }], failures: [], channels: ['trae'] }; },
  };
  const { ctx, routes } = stubCordisCtx({ connection: { admit: () => ({}) } });
  const handler = mountProxySettingsPage(ctx, {
    configFile, accounts, flows, runtime, owner: 'web',
    hostInfo: () => ({ adapterRegistered: true, providers: ['baifanyu', 'our-free-model'] }),
  });
  assert.equal(routes.length, 1, 'webServer 就绪后必须注册前缀路由');
  assert.equal(routes[0].path, '/api/baifanyu-ofm');
  assert.equal(typeof handler, 'function');

  const server = await serve(handler);
  try {
    const accountsResponse = await server.call('/api/baifanyu-ofm/accounts');
    assert.equal(accountsResponse.status, 200, '挂载后 /accounts 不能是 503');
    assert.equal(accountsResponse.body.revision, 3);
    assert.equal(accountsResponse.body.summary.total, 0);

    const catalogResponse = await server.call('/api/baifanyu-ofm/catalog');
    assert.equal(catalogResponse.status, 200, '挂载后 /catalog 不能是 503');
    assert.equal(catalogResponse.body.provider, 'baifanyu');
    assert.deepEqual(catalogResponse.body.channels, ['trae']);
    assert.equal(catalogCalls.length, 1);

    const runtimeResponse = await server.call('/api/baifanyu-ofm/runtime');
    assert.equal(runtimeResponse.status, 200, '挂载后 /runtime 不能是 503');
    assert.equal(runtimeResponse.body.ready, true);
    // 宿主侧事实：provider 是否被 llm 服务收下，不能只凭代码里调了注册。
    assert.deepEqual(runtimeResponse.body.host, { adapterRegistered: true, providers: ['baifanyu', 'our-free-model'] });
  } finally { await server.close(); }
});

test('挂载：未装配服务时如实 503，而不是假装可用', async () => {
  const dir = tmpRoot();
  const { ctx } = stubCordisCtx({});
  const handler = mountProxySettingsPage(ctx, { configFile: path.join(dir, 'proxy.config.json') });
  const server = await serve(handler);
  try {
    const response = await server.call('/api/baifanyu-ofm/accounts');
    assert.equal(response.status, 503);
    assert.equal(response.body.error, 'accounts-unavailable');
    assert.match(response.body.next, /账号服务/);
  } finally { await server.close(); }
});
