// 白饭鱼 OFM 反代壳——Host 侧设置 API 与页面挂载。
// /api/baifanyu-ofm/*：与 OFM 同款的 webServer 前缀路由 + 信任围栏；
// 页面读这里拿反代状态、车道、Key 指纹，并写入 proxy.config.json / proxy.key.json。
// 磁盘写只发生在显式动作端点（保存配置/轮换 Key），读端点零同步磁盘 I/O。
// 反代进程本体（startProxyServer）与设置 API 互不依赖：serve 是独立进程，
// 本页面管理的是它的配置与观察，不接管它的运行时。

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {
  loadProxyConfig, loadOrCreateKey, persistProxyConfigIfNew, defaultProxyConfigFile,
  fail, resolveLoopbackBind, parseLane,
} from './reverse-proxy.js';
import { ACCOUNT_STATE, publicAccount, credentialKeyFor } from './accounts/store.js';
import { listChannels, getChannel, getChannelImplementation, loginBlockedReason } from './channels/registry.js';
import { ACCOUNT_CHANNEL_IDS } from './accounts/router.js';
import { routeViews } from './routing/store.js';

/** 账号概览：把「已连接」与「已验证」分开统计，避免用一个数字掩盖没验证过的账号。 */
function summarizeAccounts(list) {
  return {
    total: list.length,
    connected: list.filter(a => a.state === ACCOUNT_STATE.CONNECTED).length,
    verified: list.filter(a => a.state === ACCOUNT_STATE.VERIFIED).length,
    needsRelogin: list.filter(a => a.state === ACCOUNT_STATE.NEEDS_RELOGIN).length,
    enabled: list.filter(a => a.enabled !== false).length,
  };
}

const KEY_FINGERPRINT = key => (typeof key === 'string' && key.length >= 8 ? `…${key.slice(-4)}` : '');

/** 与内核 /api 同级的准入：connection 服务优先，缺失时退回结构化围栏。 */
function rejectionFor(req, connection) {
  try {
    const admit = connection?.admit;
    if (typeof admit === 'function') {
      const admission = admit.call(connection, req);
      const status = admission && typeof admission === 'object' ? admission.rejection : undefined;
      if (status !== undefined) return status;
      return undefined;
    }
    const reject = connection?.requestRejection;
    if (typeof reject === 'function') {
      const status = reject.call(connection, req);
      if (status !== undefined) return status;
      return undefined;
    }
  } catch {
    return 503;
  }
  return structuralRejection(req);
}

/** 结构化围栏：Host 头防 DNS 重绑定、拒绝跨站、Origin/Referer 必须同源同端口。 */
function structuralRejection(req) {
  const hostHeader = String(req.headers.host ?? '');
  if (!hostHeader) return 403;
  const hostPart = hostHeader.replace(/:\d+$/, '');
  if (hostPart !== '127.0.0.1' && hostPart !== '[::1]' && hostPart !== 'localhost' && hostPart !== '::1') return 403;
  const site = String(req.headers['sec-fetch-site'] ?? 'same-origin');
  if (site === 'cross-site') return 403;
  const authority = hostHeader.toLowerCase();
  for (const header of ['origin', 'referer']) {
    const value = req.headers[header];
    if (typeof value !== 'string' || value === '') continue;
    let origin;
    try { origin = new URL(value).origin; } catch { return 403; }
    if (origin.toLowerCase() !== `http://${authority}` && origin.toLowerCase() !== `https://${authority}`) return 403;
  }
  return undefined;
}

function readJsonBody(req, { limit = 256 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', c => { size += c.length; if (size > limit) { req.resume(); reject(fail('PAYLOAD_TOO_LARGE', '请求体超限')); return; } chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => reject(fail('CLIENT_READ_FAILED', '读取请求体失败')));
  });
}

/** 供 /v1/models 探测使用的轻量 GET（不解析 body 之外的东西），仅本机回环。 */
function localJsonGet(url, { timeoutMs = 4000, key = '' } = {}) {
  return new Promise(resolve => {
    let settled = false;
    const done = value => { if (!settled) { settled = true; resolve(value); } };
    try {
      const request = http.get(url, {
        timeout: timeoutMs,
        headers: key ? { authorization: `Bearer ${key}` } : {},
      }, response => {
        const chunks = [];
        response.on('data', c => chunks.push(c));
        response.on('end', () => {
          try { done({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }); }
          catch { done({ status: response.statusCode, body: null }); }
        });
      });
      request.on('timeout', () => { request.destroy(); done({ status: 0, body: null }); });
      request.on('error', () => done({ status: 0, body: null }));
    } catch { done({ status: 0, body: null }); }
  });
}

/**
 * 落盘用的 targets：只保留 url / keyEnv / keyFile。
 * loadProxyConfig 会把 target 的 key 解析成明文放在内存里，那一位**绝不能**写回
 * 配置文件——否则凭据会从 0600 的 api-key 文件漏到普通配置里。
 */
function serializeTargets(targets) {
  const out = {};
  for (const [name, target] of Object.entries(targets ?? {})) {
    out[name] = {
      url: target.url,
      ...(target.keyEnv ? { keyEnv: target.keyEnv } : {}),
      ...(target.keyFile ? { keyFile: target.keyFile } : {}),
    };
  }
  return out;
}

/**
 * 发现宿主自己的 OFM 渠道网关（OpenAI 兼容，覆盖全部已注册渠道）。
 *
 * 这就是 OFM 设置页「网关设置」里的那个网关：它把宿主 llm 服务里注册的每个
 * provider 都暴露成 `provider/model`，因此账号渠道（qoder / qodercn / trae /
 * zcode …）和免费池都能经它调用。端口与 Key 的取法与 OFM 自身一致：
 * `DSH_OPENAI_GATEWAY_PORT`（默认 8326）、`DSH_OPENAI_GATEWAY_API_KEY` 优先，
 * 否则读 `<home>/openai-gateway/api-key`。
 *
 * 这里只读不写、不改 OFM 的任何状态；渠道账号与调度仍由 OFM 唯一负责。
 */
export function detectChannelGateway({ home, env = process.env } = {}) {
  const rawPort = String(env.DSH_OPENAI_GATEWAY_PORT ?? '').trim();
  const parsed = rawPort === '' ? NaN : Number.parseInt(rawPort, 10);
  const port = Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535 ? parsed : 8326;
  const fromEnv = String(env.DSH_OPENAI_GATEWAY_API_KEY ?? '').trim();
  const keyFile = path.join(home, 'openai-gateway', 'api-key');
  let key = fromEnv;
  let keySource = fromEnv !== '' ? 'env' : '';
  if (key === '') {
    try {
      const stored = fs.readFileSync(keyFile, 'utf8').trim();
      if (stored !== '') { key = stored; keySource = keyFile; }
    } catch { /* 尚未生成：网关还没起过，后面按不可达报告 */ }
  }
  // OFM 自己的开关：只有显式 false-y 才停用。
  const disabled = ['0', 'false', 'off', 'no'].includes(String(env.DSH_OPENAI_GATEWAY_ENABLED ?? '').trim().toLowerCase());
  return { url: `http://127.0.0.1:${port}`, port, key, keySource, disabled };
}

/** 把模型清单按 provider 分组；这是页面上「渠道」卡的来源。 */
export function groupModelsByProvider(ids) {
  const groups = new Map();
  for (const raw of ids) {
    const id = String(raw ?? '').trim();
    if (!id) continue;
    const slash = id.indexOf('/');
    const provider = slash > 0 ? id.slice(0, slash) : '(default)';
    if (!groups.has(provider)) groups.set(provider, []);
    groups.get(provider).push(id);
  }
  return [...groups.entries()]
    .map(([provider, models]) => ({ provider, models: [...new Set(models)].sort() }))
    .sort((a, b) => a.provider.localeCompare(b.provider));
}

/** 拉一个目标网关的模型清单；失败就如实返回原因，不猜。 */
async function listTargetModels(target) {
  if (!target?.url) return { available: false, reason: '未配置', candidates: [] };
  const result = await localJsonGet(`${target.url.replace(/\/+$/, '')}/v1/models`, { timeoutMs: 4000, key: target.key });
  if (result.status === 401) return { available: false, reason: '网关拒绝了这个 Key', candidates: [] };
  if (result.status !== 200 || !result.body) return { available: false, reason: `网关 /v1/models 返回 ${result.status || '无响应'}`, candidates: [] };
  const list = Array.isArray(result.body.data) ? result.body.data : Array.isArray(result.body.models) ? result.body.models : null;
  if (!list) return { available: false, reason: '清单形状不受支持', candidates: [] };
  return { available: true, reason: '', candidates: list.map(m => String(m?.id ?? '')).filter(Boolean) };
}

/**
 * 创建设置 API 路由处理器。
 * @param options.dshHome  配置与 Key 的落盘根（DSH_HOME/baifanyu-ofm/）
 * @param options.configOverride 测试注入的配置文件路径
 */
export function createProxySettingsApi({ dshHome, configFile, logWarn, connection, gateway, gatewayController, accounts, flows, runtime, hostInfo, saveCredential, removeCredential, resolveCredential, router, routeStore, onRoutesChanged, independent = false, owner = 'default' } = {}) {
  // dshHome 未显式给出时回读进程环境：宿主（up.ps1）总是注入 DSH_HOME，
  // 缺失时按用户家目录的 ~/.dsh 兜底——绝不落相对路径。
  const home = dshHome ?? process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh');
  const proxyFile = configFile ?? path.join(home, 'baifanyu-ofm', 'proxy.config.json');
  const keyFile = path.join(path.dirname(proxyFile), 'proxy.key.json');
  // connection 可能是「稍后才被 provide」的服务，所以按请求取值而不是启动时快照
  // （OFM 的 picker-test 就是拿这个行为做断言的）。
  const liveConnection = () => (typeof connection === 'function' ? connection() : connection);

  const snapshot = () => {
    const config = loadProxyConfig({ file: proxyFile });
    let key = '';
    try {
      const parsed = JSON.parse(fs.readFileSync(keyFile, 'utf8'));
      if (typeof parsed?.key === 'string') key = parsed.key;
    } catch { /* 尚未生成 */ }
    return {
      config: {
        upstream: config.upstream, lanes: config.lanes, aliases: config.aliases,
        targets: serializeTargets(config.targets), port: config.port, host: config.host,
        upstreamKeyEnv: config.upstreamKeyEnv, upstreamKeySet: config.upstreamKey !== '',
      },
      key: { exists: key !== '', fingerprint: KEY_FINGERPRINT(key), file: keyFile },
      proxyFile,
    };
  };

  /** 宿主渠道网关：端口与 Key 自动取自宿主，不需要用户填。 */
  const channelGateway = () => detectChannelGateway({ home });

  /**
   * 把新 Key 推给正在运行的网关实例（若本进程持有一个）。
   * 返回是否确实生效——没在跑就回 false，界面据此如实显示，不假装已切换。
   */
  const applyKeyToGateway = next => {
    const running = typeof gateway === 'function' ? gateway() : gateway;
    if (running && typeof running.setKey === 'function') {
      running.setKey(next);
      return true;
    }
    return false;
  };

  async function handler(req, res) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const marker = '/api/baifanyu-ofm';
    const markerAt = url.pathname.indexOf(marker);
    const routePath = (markerAt >= 0 ? url.pathname.slice(markerAt + marker.length) : url.pathname).replace(/\/+$/, '') || '/';
    const method = String(req.method ?? 'GET').toUpperCase();
    const send = (status, payload) => {
      const body = JSON.stringify(payload);
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(body);
    };
    // plan §3 缺口 5：之前这里传的是 undefined，connection 分支从未生效，
    // 只剩结构化围栏。现在按请求取宿主 connection：有它就走与内核 /api 同级的
    // cookie/token 校验，没有才退回结构化围栏（并在响应里标明用的是哪一层）。
    const rejectStatus = rejectionFor(req, liveConnection());
    if (rejectStatus !== undefined) return send(rejectStatus, { error: rejectStatus === 401 ? 'unauthorized' : rejectStatus === 503 ? 'admission-unavailable' : 'forbidden' });
    try {
      if (routePath === '/routes' && method === 'GET') {
        if (!routeStore || !runtime) return send(503, { error: 'routes-unavailable', message: '链路配置未就绪，原文件已保留，请检查宿主日志' });
        const catalog = await runtime.catalog();
        const stored = routeStore.read();
        const models = catalog.entries.filter(e => !e.routeId);
        return send(200, { revision: stored.revision, routes: routeViews(stored.routes, models), models });
      }
      if (routePath === '/routes' && method === 'POST') {
        if (!routeStore || !runtime) return send(503, { error: 'routes-unavailable' });
        let body;
        try { body = JSON.parse(await readJsonBody(req)); } catch { return send(400, { error: 'invalid-json' }); }
        try {
          const result = body?.action === 'delete'
            ? await routeStore.remove(body.id, body.revision)
            : body?.action === 'save' ? await routeStore.save(body.route, body.revision) : undefined;
          if (!result) return send(400, { error: 'invalid-action' });
          await onRoutesChanged?.();
          return send(200, { saved: true, revision: result.revision, routes: result.routes });
        } catch(error) {
          if (['ROUTE_CONFLICT', 'ROUTE_INVALID'].includes(error.code)) return send(error.code === 'ROUTE_CONFLICT' ? 409 : 400, { error: error.code, message: error.message });
          throw error;
        }
      }
      if (routePath === '/gateway' && method === 'GET') { await gatewayController?.ready; return send(200, gatewayController?.status() ?? { running: false }); }
      if (routePath === '/gateway/start' && method === 'POST') {
        if (!gatewayController) return send(503, { error: 'gateway-unavailable' });
        return send(200, await gatewayController.start());
      }
      if (routePath === '/gateway/stop' && method === 'POST') {
        if (!gatewayController) return send(503, { error: 'gateway-unavailable' });
        return send(200, await gatewayController.stop());
      }
      if (routePath === '/router' && method === 'GET') {
        if (!router) return send(503, { error: 'router-unavailable', message: '账号 Router 尚未就绪' });
        return send(200, await router.snapshot(req));
      }
      if (routePath === '/router/balances' && method === 'GET') {
        if (!router) return send(503, { error: 'router-unavailable' });
        return send(200, await router.balances(url.searchParams.get('channel'), req));
      }
      if (routePath === '/router/action' && method === 'POST') {
        if (!router) return send(503, { error: 'router-unavailable' });
        const payload = JSON.parse(await readJsonBody(req));
        return send(200, await router.action(payload, req) ?? { success: true });
      }

      if (method === 'GET' && routePath === '/status') {
        const snap = snapshot();
        if (independent) {
          const catalog = await runtime.catalog();
          const running = gatewayController?.status();
          return send(200, { ...snap, independent: true, config: { ...snap.config, upstream: '', upstreamKeySet: false, targets: {}, lanes: catalog.entries.map(e => e.model), ...(running?.running ? { port: running.port } : {}) }, upstreamDiscovery: { available: catalog.failures.length === 0, candidates: catalog.entries.map(e => e.model), reason: catalog.failures.length ? '账号目录读取失败' : '白饭鱼独立账号引擎' }, api: 'baifanyu-ofm-proxy-page/v1' });
        }
        const discovery = await listTargetModels({ url: snap.config.upstream, key: '' });
        return send(200, { ...snap, upstreamDiscovery: discovery, api: 'baifanyu-ofm-proxy-page/v1' });
      }
      if (method === 'GET' && routePath === '/channels') {
        if (independent) {
          const catalog = await runtime.catalog();
          const models = catalog.entries.filter(e => !e.routeId).map(e => e.model);
          return send(200, { independent: true, gateway: { available: true, disabled: false, url: '', keyConfigured: false }, groups: groupModelsByProvider(models).map(group => ({ ...group, lanes: group.models.map(model => ({ model, lane: model, whitelisted: true })) })), channelCount: models.length, whitelistedLanes: models, defaultTarget: { available: true, candidates: [] }, namedTargets: {} });
        }
        // 渠道发现：默认上游 + 宿主渠道网关 + 配置里的具名目标，一次汇总。
        const snap = snapshot();
        const gateway = channelGateway();
        const [defaultTarget, channelTarget] = await Promise.all([
          listTargetModels({ url: snap.config.upstream, key: '' }),
          gateway.disabled
            ? Promise.resolve({ available: false, reason: '宿主已通过 DSH_OPENAI_GATEWAY_ENABLED 停用该网关', candidates: [] })
            : listTargetModels({ url: gateway.url, key: gateway.key }),
        ]);
        const namedTargets = {};
        const targets = loadProxyConfig({ file: proxyFile }).targets;
        for (const [name, target] of Object.entries(targets ?? {})) {
          namedTargets[name] = await listTargetModels({ url: target.url, key: target.key });
        }
        const whitelisted = new Set(snap.config.lanes.map(lane => parseLane(lane).model));
        return send(200, {
          gateway: {
            url: gateway.url, port: gateway.port,
            keyConfigured: gateway.key !== '', keySource: gateway.keySource,
            disabled: gateway.disabled, available: channelTarget.available, reason: channelTarget.reason,
          },
          groups: groupModelsByProvider(channelTarget.candidates).filter(group => ACCOUNT_CHANNEL_IDS.includes(group.provider)).map(group => ({
            ...group,
            lanes: group.models.map(model => ({ model, lane: `channels|${model}`, whitelisted: whitelisted.has(model) })),
          })),
          channelCount: channelTarget.candidates.length,
          defaultTarget: { url: snap.config.upstream, ...defaultTarget },
          namedTargets,
          whitelistedLanes: snap.config.lanes,
        });
      }
      if (method === 'POST' && routePath === '/channels/apply') {
        const raw = await readJsonBody(req);
        let patch;
        try { patch = JSON.parse(raw); } catch { return send(400, { error: 'invalid-json' }); }
        const add = Array.isArray(patch?.add) ? patch.add.map(String) : [];
        if (add.some(lane => /^our-free-model(?:-region)?\//.test(parseLane(lane).model))) return send(400, { error: 'account-only', message: '默认反代只接账号渠道，匿名免费池已停用。' });
        const remove = Array.isArray(patch?.remove) ? patch.remove.map(String) : [];
        const current = loadProxyConfig({ file: proxyFile });
        const next = new Set(current.lanes);
        for (const lane of add) next.add(lane);
        for (const lane of remove) next.delete(lane);
        const lanes = [...next];
        if (!lanes.length) return send(400, { error: 'lanes-required', message: '至少保留一条车道白名单' });
        const payload = {
          version: 1,
          upstream: current.upstream, lanes, aliases: current.aliases,
          targets: serializeTargets(current.targets), port: current.port, host: current.host,
          upstreamKeyEnv: current.upstreamKeyEnv,
        };
        fs.mkdirSync(path.dirname(proxyFile), { recursive: true });
        fs.writeFileSync(proxyFile, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 });
        return send(200, { saved: true, lanes });
      }
      if (method === 'GET' && routePath === '/key') {
        const snap = snapshot();
        if (!snap.key.exists) return send(404, { error: 'key-not-generated', next: '点击生成 Key 后才会创建 proxy.key.json。' });
        return send(200, snap.key);
      }
      if (method === 'POST' && routePath === '/key/rotate') {
        const key = loadOrCreateKey(keyFile, { rotate: true });
        // plan §3 缺口 3：轮换必须作用于正在运行的鉴权器，否则界面说「旧 Key 立即
        // 失效」而进程仍认旧值。没有运行中的网关时如实标注，不宣称已生效。
        const applied = applyKeyToGateway(key);
        return send(200, { rotated: true, fingerprint: KEY_FINGERPRINT(key), appliedToRunningGateway: applied });
      }
      if (method === 'POST' && routePath === '/key/generate') {
        const key = loadOrCreateKey(keyFile, { rotate: false });
        const applied = applyKeyToGateway(key);
        return send(200, { generated: true, fingerprint: KEY_FINGERPRINT(key), appliedToRunningGateway: applied });
      }
      /**
       * 取明文访问 Key：**专用认证动作**，仅供用户主动点击复制。
       * 普通状态接口永不返回明文；这里也带 no-store，避免中间层缓存。
       */
      if (method === 'POST' && routePath === '/key/reveal') {
        let key = '';
        try { key = JSON.parse(fs.readFileSync(keyFile, 'utf8')).key ?? ''; } catch { /* 尚未生成 */ }
        if (key === '') return send(404, { error: 'key-not-generated', next: '先生成 Key。' });
        const body = JSON.stringify({ key, note: '仅用于你主动复制；不要贴到公开频道或截图里。' });
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', pragma: 'no-cache' });
        res.end(body);
        return;
      }
      if (method === 'POST' && routePath === '/settings') {
        const raw = await readJsonBody(req);
        let patch;
        try { patch = JSON.parse(raw); } catch { return send(400, { error: 'invalid-json' }); }
        if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return send(400, { error: 'invalid-json' });
        const current = loadProxyConfig({ file: proxyFile });
        const lanes = Array.isArray(patch.lanes) ? patch.lanes.map(x => String(x).trim()).filter(Boolean) : current.lanes;
        const aliases = {};
        for (const pair of Array.isArray(patch.aliases) ? patch.aliases : Object.entries(current.aliases).map(([local, id]) => `${local}=${id}`)) {
          const [local, upstreamId] = String(pair).split('=').map(x => x?.trim());
          if (!local || !upstreamId) return send(400, { error: 'alias-invalid', message: '别名格式应为 本地名=上游id' });
          aliases[local] = upstreamId;
        }
        const merged = {
          ...current,
          upstream: typeof patch.upstream === 'string' && patch.upstream.trim() ? patch.upstream.trim().replace(/\/+$/, '') : current.upstream,
          lanes, aliases,
          port: Number.isFinite(Number(patch.port)) && Number(patch.port) >= 0 ? Number(patch.port) : current.port,
          host: typeof patch.host === 'string' && patch.host.trim() ? patch.host.trim() : current.host,
          upstreamKeyEnv: typeof patch.upstreamKeyEnv === 'string' && patch.upstreamKeyEnv.trim() ? patch.upstreamKeyEnv.trim() : current.upstreamKeyEnv,
        };
        if (!lanes.length) return send(400, { error: 'lanes-required', message: '至少保留一条车道白名单' });
        const persisted = persistProxyConfigIfNew(proxyFile, merged);
        if (!persisted) {
          // 已有配置：按字段写入（显式动作，非隐式覆盖）。
          const payload = { version: 1, upstream: merged.upstream, lanes: merged.lanes, aliases: merged.aliases, targets: serializeTargets(merged.targets), port: merged.port, host: merged.host, upstreamKeyEnv: merged.upstreamKeyEnv };
          fs.writeFileSync(proxyFile, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 });
        }
        return send(200, { saved: true, ...snapshot().config });
      }
      if (method === 'GET' && routePath === '/probe') {
        const snap = snapshot();
        const bind = await resolveLoopbackBind(snap.config.host).catch(error => ({ error: error.code }));
        if (independent) {
          const catalog = await runtime.catalog();
          return send(200, { bind, upstream: { available: catalog.failures.length === 0, candidates: catalog.entries.map(e => e.model), independent: true } });
        }
        const discovery = await listTargetModels({ url: snap.config.upstream, key: '' });
        return send(200, { bind: typeof bind === 'string' ? bind : { error: bind?.error ?? 'BIND_FAILED' }, upstream: discovery });
      }

      // ── 账号与授权（P1）─────────────────────────────────────────────────────
      // 这里只碰索引与流程状态，不返回任何凭据；凭据由宿主 credentials 保存。

      if (method === 'GET' && routePath === '/account-channels') {
        return send(200, { channels: listChannels() });
      }
      // 运行核心的统一能力目录：原生模型与反代出口看的是同一份。
      if (method === 'GET' && routePath === '/catalog') {
        if (!runtime) return send(503, { error: 'runtime-unavailable', next: '运行核心未就绪。' });
        const catalog = await runtime.catalog();
        return send(200, {
          provider: runtime.provider,
          entries: catalog.entries,
          // 局部失败如实列出，不让其它渠道从目录消失。
          failures: catalog.failures,
          channels: catalog.channels,
          status: runtime.status(),
        });
      }
      // 账号测试（OFM account.test 同款）：用该渠道一个模型发一次极小的真实调用，
      // 把「已连接」升级成「已验证」，失败带回原因。不是预检——会真的消耗额度。
      if (method === 'POST' && /^\/accounts\/[^/]+\/test$/.test(routePath)) {
        if (!accounts) return send(503, { error: 'accounts-unavailable' });
        if (!runtime) return send(503, { error: 'runtime-unavailable', next: '运行核心未就绪，无法测试。' });
        const accountId = decodeURIComponent(routePath.slice('/accounts/'.length, -'/test'.length));
        const account = accounts.get(accountId);
        if (account === undefined) return send(404, { error: 'account-not-found' });
        const startedAt = Date.now();
        try {
          const catalog = await runtime.catalog();
          const entry = catalog.entries.find(candidate => candidate.channel === account.channel)
            ?? catalog.entries[0];
          if (entry === undefined) throw Object.assign(new Error('没有可用的测试模型'), { code: 'NO_TEST_MODEL' });
          const chunks = [];
          // 30 秒本地上限：渠道域名失效/网络不通时不能让测试挂到网关级 120s 超时，
          // 页面按钮转圈一分钟以上和「失败」在用户眼里是两回事。
          const testSignal = AbortSignal.timeout(30_000);
          for await (const chunk of runtime.dispatch({
            lane: entry,
            payload: { messages: [{ role: 'user', content: '回复 OK' }], max_tokens: 16 },
            maxAttempts: 1,
            signal: testSignal,
          })) {
            if (chunk.type === 'error') throw Object.assign(new Error(chunk.message ?? '调用失败'), { code: chunk.code });
            if (chunks.length < 6) chunks.push(chunk.type);
          }
          const ms = Date.now() - startedAt;
          await accounts.update(accountId, { state: ACCOUNT_STATE.VERIFIED, verifiedAt: Date.now(), lastError: '' });
          return send(200, { ok: true, accountId, model: entry.id, ms, chunks });
        } catch (error) {
          const ms = Date.now() - startedAt;
          // dispatch 对外部 signal 的 abort 归因为 CANCELLED；测试上限触发的超时也走
          // 这条路，所以「已取消」且已到 30s 上限要识别成 TEST_TIMEOUT——不能把
          // 渠道超时说成用户取消。
          const timedOut = error?.name === 'TimeoutError'
            || /timeout|aborted/i.test(String(error?.message ?? error))
            || (error?.code === 'CANCELLED' && ms >= 29_000);
          await accounts.update(accountId, { lastError: String(error?.message ?? error), lastCheckedAt: Date.now() }).catch(() => {});
          return send(200, {
            ok: false, accountId, ms,
            error: timedOut ? 'TEST_TIMEOUT' : (error?.code ?? 'TEST_FAILED'),
            message: timedOut ? '30 秒内渠道没有返回结果（渠道不可用或网络不通）' : String(error?.message ?? error),
          });
        }
      }
      if (method === 'POST' && routePath === '/catalog/refresh') {
        // 显式刷新网关模型清单：宿主网关在枚举我们时不能同步再去打它自己，
        // 所以目录读的是内存快照，只有这个显式动作才强制重新拉一次。
        if (!runtime) return send(503, { error: 'runtime-unavailable', next: '运行核心未就绪。' });
        if (typeof runtime.refreshListings === 'function') await runtime.refreshListings({});
        const catalog = await runtime.catalog();
        return send(200, {
          provider: runtime.provider,
          entries: catalog.entries,
          failures: catalog.failures,
          channels: catalog.channels,
          status: runtime.status(),
        });
      }
      if (method === 'GET' && routePath === '/runtime') {
        if (!runtime) return send(503, { error: 'runtime-unavailable' });
        // hostInfo 只读宿主 llm 的 provider id：证明原生适配器真的被宿主收下，
        // 而不是「代码里调了注册就当成功」。
        const host = typeof hostInfo === 'function' ? hostInfo() : undefined;
        return send(200, { ...runtime.status(), ...(host === undefined ? {} : { host }) });
      }
      if (method === 'GET' && routePath === '/accounts') {
        if (!accounts) return send(503, { error: 'accounts-unavailable', next: '账号服务未就绪。' });
        return send(200, {
          revision: accounts.list().revision,
          accounts: accounts.listPublic(),
          // 连接成功与调用验证分开呈现：connected 只代表凭据已保存。
          summary: summarizeAccounts(accounts.listPublic()),
        });
      }
      if (method === 'GET' && routePath === '/accounts/balances') {
        if (!accounts) return send(503, { error: 'accounts-unavailable', next: '账号服务未就绪。' });
        if (typeof resolveCredential !== 'function') return send(503, { error: 'credentials-unavailable', next: '宿主凭据服务未就绪。' });
        const checkedAt = Date.now();
        const entries = accounts.list().accounts;
        const values = await Promise.all(entries.map(async account => {
          if (account.state === ACCOUNT_STATE.CONNECTING) return { accountId: account.id, channel: account.channel, balance: null, error: '账号仍在授权中' };
          const implementation = getChannelImplementation(account.channel);
          if (typeof implementation?.getBalance !== 'function') return { accountId: account.id, channel: account.channel, balance: null, error: '该渠道暂不提供积分查询' };
          try {
            const credential = await resolveCredential(account.credentialRef);
            if (credential === undefined) return { accountId: account.id, channel: account.channel, balance: null, error: '凭据未配置' };
            const result = await implementation.getBalance({ credential, signal: AbortSignal.timeout(16_000) });
            return { accountId: account.id, channel: account.channel, balance: result?.balance ?? null, ...(result?.error ? { error: result.error } : {}) };
          } catch (error) {
            return { accountId: account.id, channel: account.channel, balance: null, error: String(error?.message ?? error) };
          }
        }));
        return send(200, { checkedAt, accounts: values });
      }
      if (method === 'POST' && routePath === '/accounts/reorder') {
        if (!accounts) return send(503, { error: 'accounts-unavailable' });
        const raw = await readJsonBody(req);
        let patch;
        try { patch = JSON.parse(raw); } catch { return send(400, { error: 'invalid-json' }); }
        if (!Array.isArray(patch?.ids)) return send(400, { error: 'ids-required' });
        const reordered = await accounts.reorder(patch.ids.map(String));
        return send(200, { revision: reordered.revision, accounts: accounts.listPublic() });
      }
      if (method === 'POST' && /^\/accounts\/[^/]+\/delete$/.test(routePath)) {
        if (!accounts) return send(503, { error: 'accounts-unavailable' });
        const id = decodeURIComponent(routePath.slice('/accounts/'.length, -'/delete'.length));
        const existing = accounts.get?.(id);
        const removed = await accounts.remove(id);
        if (removed === undefined) return send(404, { error: 'account-not-found' });
        // 删账号同时清掉宿主里的凭据：留着只有风险，没有用途。
        const credentialCleared = typeof removeCredential === 'function'
          ? await removeCredential(existing?.credentialRef ?? removed?.credentialRef).catch(() => false)
          : false;
        return send(200, { removed: true, id, credentialCleared, revision: accounts.list().revision });
      }
      if (method === 'POST' && /^\/accounts\/(?!import$)[^/]+$/.test(routePath)) {
        if (!accounts) return send(503, { error: 'accounts-unavailable' });
        const id = decodeURIComponent(routePath.slice('/accounts/'.length));
        const raw = await readJsonBody(req);
        let patch;
        try { patch = JSON.parse(raw); } catch { return send(400, { error: 'invalid-json' }); }
        const updated = await accounts.update(id, patch ?? {}, { expectedRevision: patch?.expectedRevision });
        if (updated.conflict) return send(409, { error: 'revision-conflict', revision: updated.revision, next: '页面数据已过期，刷新后重试。' });
        if (updated.missing) return send(404, { error: 'account-not-found' });
        return send(200, { account: publicAccount(updated.account), revision: accounts.list().revision });
      }
      if (method === 'POST' && routePath === '/login/start') {
        if (!accounts || !flows) return send(503, { error: 'accounts-unavailable' });
        const raw = await readJsonBody(req);
        let body;
        try { body = JSON.parse(raw); } catch { return send(400, { error: 'invalid-json' }); }
        const channelId = String(body?.channel ?? '');
        const blocked = loginBlockedReason({ channelId, remoteWeb: body?.remoteWeb === true });
        if (blocked !== null) return send(409, { error: 'login-unavailable', ...blocked });
        const implementation = getChannelImplementation(channelId);
        // OFM 同款：start 即建**占位账号**（pending），后台流程落凭据并更新元数据，
        // 失败自动删占位。用户点一下按钮，账号 ID 与授权 URL 同步返回——
        // 没有「授权完成后再 commit」这第二步。
        const placeholder = await accounts.add({
          channel: channelId,
          externalId: undefined, // externalId 未知；凭据落地后按 result.externalId 归位
          label: `${channelId} 授权中…`,
          credentialRef: credentialKeyFor(`pending-${crypto.randomUUID()}`),
          state: ACCOUNT_STATE.CONNECTING,
        });
        const accountId = placeholder.account.id;
        let started;
        try {
          started = await flows.start({
            channel: channelId,
            owner,
            accountId,
            begin: () => implementation.startLogin({ owner, remoteWeb: body?.remoteWeb === true }),
            ttl: Number.isFinite(Number(body?.ttlMs)) ? Number(body.ttlMs) : undefined,
          });
        } catch (error) {
          await accounts.remove(accountId).catch(() => {});
          return send(502, { error: 'LOGIN_START_FAILED', message: error?.userSafe ? error.message : '渠道未能发起授权流程', next: '稍后重试；若持续失败查看宿主日志。' });
        }
        // 后台衔接：凭据落地 → 写 credentials → 归位 externalId/凭据引用/元数据；
        // 失败 → 删占位账号（和 OFM 一样，不在列表里留尸体）。
        void (async () => {
          try {
            const result = await started.wait;
            if (typeof result?.credential !== 'string' || result.credential.trim() === '') throw new Error('渠道没有返回可保存的凭据');
            const externalId = result.externalId ?? `login-${started.flowId}`;
            const credentialRef = credentialKeyFor(externalId);
            await saveCredential(credentialRef, result.credential);
            await accounts.update(accountId, {
              label: result.label ?? `${channelId} 账号`,
              credentialRef,
              externalId,
              state: ACCOUNT_STATE.CONNECTED,
              expiresAt: result.expiresAt ?? 0,
              refreshable: result.refreshable === true,
            }).catch(async updateError => {
              // update 不支持 credentialRef/externalId 字段时退到删旧建新
              if (!/credentialRef|externalId/.test(String(updateError?.message ?? updateError))) throw updateError;
              await accounts.remove(accountId).catch(() => {});
              await accounts.add({ channel: channelId, externalId, label: result.label ?? `${channelId} 账号`, credentialRef, expiresAt: result.expiresAt ?? 0, refreshable: result.refreshable === true, state: ACCOUNT_STATE.CONNECTED });
            });
          } catch (error) {
            await accounts.remove(accountId).catch(() => {});
            logWarn?.(`baifanyu-ofm: ${channelId} 后台授权失败，占位账号已移除：${error?.message ?? error}`);
          }
        })();
        return send(200, { flowId: started.flowId, accountId, ...started });
      }
      // 手动导入凭据：和 OFM 的「订阅账号 → 导入账号」同一套能力（粘贴 JSON /
      // 选文件 / API Key + Base URL），凭据同样只写宿主 credentials。
      if (method === 'POST' && routePath === '/accounts/import') {
        if (!accounts) return send(503, { error: 'accounts-unavailable' });
        if (typeof saveCredential !== 'function') return send(503, { error: 'CREDENTIALS_UNAVAILABLE', message: '宿主凭据服务不可用，未保存账号' });
        const raw = await readJsonBody(req, { limit: 1024 * 1024 });
        let body;
        try { body = JSON.parse(raw); } catch { return send(400, { error: 'INVALID_JSON', message: '凭据必须是有效的 JSON 对象。' }); }
        const channel = String(body?.channel ?? '').trim();
        if (channel === '') return send(400, { error: 'CHANNEL_REQUIRED', message: '请选择渠道。' });
        if (getChannel(channel) === undefined) return send(400, { error: 'UNKNOWN_CHANNEL', message: `未知渠道：${channel}` });

        // 三种输入形态归一成一个可保存的字符串：粘贴 JSON / 文件内容 / API Key 形态。
        let credential;
        if (typeof body?.credential === 'string' && body.credential.trim() !== '') credential = body.credential.trim();
        else if (body?.credential !== null && typeof body?.credential === 'object') credential = JSON.stringify(body.credential);
        else if (typeof body?.apiKey === 'string' && body.apiKey.trim() !== '') {
          const baseUrl = typeof body?.baseUrl === 'string' ? body.baseUrl.trim() : '';
          if (baseUrl !== '' && !/^https?:\/\/[^\s?#@]+$/i.test(baseUrl)) return send(400, { error: 'INVALID_ENDPOINT', message: '请输入 HTTP(S) 地址，不含登录信息、查询参数或片段。' });
          credential = JSON.stringify({ api_key: body.apiKey.trim(), ...(baseUrl === '' ? {} : { base_url: baseUrl }), ...(typeof body?.models === 'string' && body.models.trim() !== '' ? { models: body.models.split(/[\s,]+/).filter(Boolean) } : {}) });
        } else return send(400, { error: 'CREDENTIAL_REQUIRED', message: '需要凭据：粘贴 JSON、选择文件，或填 API Key。' });

        if (credential.length > 512 * 1024) return send(400, { error: 'CREDENTIAL_TOO_LARGE', message: '凭据内容过大。' });
        const externalId = String(body?.externalId ?? '').trim() || `import-${crypto.randomUUID()}`;
        const credentialRef = credentialKeyFor(externalId);
        await saveCredential(credentialRef, credential);
        const { account, duplicate } = await accounts.add({
          channel,
          externalId,
          label: String(body?.label ?? '').trim() || `${channel} 导入账号`,
          credentialRef,
          expiresAt: Number(body?.expiresAt) > 0 ? Number(body.expiresAt) : 0,
          refreshable: body?.refreshable === true,
          state: ACCOUNT_STATE.CONNECTED,
        });
        if (duplicate && account?.credentialRef && account.credentialRef !== credentialRef) {
          await saveCredential(account.credentialRef, credential);
        }
        return send(200, { imported: true, duplicate, accountId: account.id, revision: accounts.list().revision });
      }
      // 未完成的授权流程列表：页面刷新后靠它恢复「等待授权」面板，
      // 也能让用户看到上一次尝试到底失败在哪（而不是一个永远不会变的 pending）。
      if (method === 'GET' && routePath === '/login') {
        if (!flows) return send(503, { error: 'accounts-unavailable' });
        return send(200, { flows: flows.list({ owner }) });
      }
      if (method === 'GET' && /^\/login\/[^/]+$/.test(routePath)) {
        if (!flows) return send(503, { error: 'accounts-unavailable' });
        const flowId = decodeURIComponent(routePath.slice('/login/'.length));
        const flow = flows.get(flowId, { owner });
        if (flow === undefined) return send(404, { error: 'flow-not-found' });
        // OFM 同款轮询语义：done = 占位账号的凭据已经可解析（或流程已终态）。
        // 客户端轮询这个端点就知道何时停，不需要第二个 commit 动作。
        let account = undefined;
        if (flow.accountId !== undefined && accounts !== undefined) {
          const found = accounts.get(flow.accountId);
          if (found !== undefined && found.state === ACCOUNT_STATE.CONNECTED) account = publicAccount(found);
        }
        const done = flow.state !== 'pending' || account !== undefined;
        return send(200, { ...flow, done, success: done && flow.state !== 'failed' && flow.state !== 'cancelled' && flow.state !== 'expired', account });
      }
      if (method === 'POST' && /^\/login\/[^/]+\/cancel$/.test(routePath)) {
        if (!flows) return send(503, { error: 'accounts-unavailable' });
        const flowId = decodeURIComponent(routePath.slice('/login/'.length, -'/cancel'.length));
        const current = flows.get(flowId, { owner });
        const cancelled = flows.cancel(flowId, { owner });
        // 取消 = 用户放弃：把占位账号一起删掉（OFM 的失败分支同款），不留「授权中…」尸体。
        if (current?.accountId !== undefined && accounts !== undefined) {
          await accounts.remove(current.accountId).catch(() => {});
        }
        if (cancelled) return send(200, { flowId, cancelled: true });
        if (current === undefined) return send(404, { error: 'flow-not-found' });
        return send(200, { flowId, cancelled: false, state: current.state });
      }
      if (method === 'POST' && /^\/login\/[^/]+\/commit$/.test(routePath)) {
        if (!accounts || !flows) return send(503, { error: 'accounts-unavailable' });
        const flowId = decodeURIComponent(routePath.slice('/login/'.length, -'/commit'.length));
        const result = await flows.commit(flowId, {
          owner,
          commit: async flow => {
            const externalId = flow.result.externalId ?? crypto.randomUUID();
            const credentialRef = credentialKeyFor(externalId);
            // 凭据只写宿主 credentials；写失败就不落账号——否则「已连接」是假的。
            if (typeof saveCredential !== 'function') {
              throw Object.assign(new Error('宿主凭据服务不可用，未保存账号'), { code: 'CREDENTIALS_UNAVAILABLE' });
            }
            await saveCredential(credentialRef, flow.result.credential);
            const { account, duplicate } = await accounts.add({
              channel: flow.channel,
              externalId,
              label: flow.result.label,
              credentialRef,
              expiresAt: flow.result.expiresAt ?? 0,
              refreshable: flow.result.refreshable === true,
              state: ACCOUNT_STATE.CONNECTED,
            });
            // 同一账号再次授权：把新凭据写到既有账号的引用上，不新增条目。
            if (duplicate && account?.credentialRef && account.credentialRef !== credentialRef) {
              await saveCredential(account.credentialRef, flow.result.credential);
            }
            return { accountId: account.id, duplicate };
          },
        });
        if (!result.ok) return send(409, { error: result.reason, ...(result.error ? { message: result.error } : {}) });
        return send(200, { committed: true, accountId: result.accountId, revision: accounts.list().revision });
      }

      return send(404, { error: 'not-found', routes: ['GET /status', 'GET /channels', 'POST /channels/apply', 'GET /key', 'POST /key/reveal', 'POST /key/generate', 'POST /key/rotate', 'POST /settings', 'GET /probe', 'GET /accounts', 'GET /accounts/balances', 'GET /account-channels'] });
    } catch (error) {
      logWarn?.(`baifanyu-ofm: 设置 API 错误 ${error?.code ?? ''} ${error?.message ?? error}`);
      const badRequest = ['BAD_REQUEST', 'CHANNEL_INVALID', 'MODEL_UNKNOWN', 'ACCOUNT_UNKNOWN', 'LOCAL_LOGIN_REQUIRED'];
      const status = /CONFLICT|BUSY/.test(error?.code ?? '') ? 409 : badRequest.includes(error?.code) || error instanceof SyntaxError ? 400 : ['NO_ACCOUNT_MODELS', 'ROUTER_UNAVAILABLE', 'ENGINE_EXITED'].includes(error?.code) ? 503 : 500;
      return send(status, { error: error?.code ?? 'API_INTERNAL', message: error?.userSafe ? error.message : undefined });
    }
  }
  return handler;
}

/**
 * 把设置 API 挂到宿主 webServer。
 *
 * cordis fiber 语义与 OFM 同款：`ctx.inject(['webServer'], ...)` 在服务缺席或
 * 尚未 provide 时挂起，就绪后注册，被替换时重跑——这正是 0.3.x 踩过的坑：
 * 在 apply 瞬间读一次 `ctx.get('webServer')` 会拿到 undefined，路由永不注册。
 *
 * connection 同样按请求取值（见 createProxySettingsApi 的 liveConnection），
 * 因为浏览器半身要晚于插件加载才会把它 provide 出来。
 */
export function mountProxySettingsPage(ctx, options = {}) {
  const handler = createProxySettingsApi({
    // 透传全部已装配的服务：账号索引、登录流程、运行核心、owner。
    // 早前这里只传了 dshHome/configFile/gateway，闭包里的 accounts / flows / runtime
    // 恒为 undefined——于是 /accounts、/catalog、/runtime 在真实宿主里一律 503，
    // 而单测因为直接构造 createProxySettingsApi 全绿。漏一个字段就是整块功能不可用。
    ...options,
    logWarn: options.logWarn ?? (message => ctx.logger?.warn?.(message)),
    connection: () => ctx.get?.('connection'),
  });
  ctx.inject(['webServer'], scoped => {
    const server = scoped.webServer;
    scoped.effect(() => server.register({ kind: 'prefix', path: '/api/baifanyu-ofm', handler }), 'baifanyu-ofm: proxy settings api');
  });
  return handler;
}
