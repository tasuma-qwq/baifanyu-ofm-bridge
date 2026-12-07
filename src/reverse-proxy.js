// 白饭鱼 OFM 本地反代网关：独立进程的壳。
// 入口说 OpenAI / Anthropic 协议，出口只指向已配置的上游（默认 OFM 本地转发口 18899）。
// 不挂载 OFM 副本、不做第二套账号调度：账号池、重试与配额仍由上游 OFM 唯一负责。
// 设计对齐仓库纪律：仅回环监听、独立 Key、车道白名单、取消传播、请求路径零同步磁盘 I/O。
// 设计参考了上游 OFM 转发口与局域网中继的公开行为描述，全部代码为本仓库自行实现。

import http from 'node:http';
import { serveRouteChat } from './routing/gateway.js';
import { serveAccountProtocol } from './protocol-gateway.js';
import { countTokens } from '../third_party/channel-engine/protocols/anthropic.js';
import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

export const DEFAULT_UPSTREAM = 'http://127.0.0.1:18899';
export const DEFAULT_PROXY_PORT = 18800;
export const DEFAULT_UPSTREAM_KEY_ENV = 'BFY_UPSTREAM_KEY';

const MAX_BODY_BYTES = 8 * 1024 * 1024;
const MAX_BUFFERED_RESPONSE_BYTES = 64 * 1024 * 1024;
const CONNECT_TIMEOUT_MS = 30_000;
/** 建连到响应头；渠道可覆盖。 */
const HEADER_TIMEOUT_MS = 15_000;
/** 首个「有效模型输出」的最长等待：普通档。SSE 注释与心跳不算。 */
const FIRST_CONTENT_MS = 45_000;
/** 深度思考档的首个有效输出等待（reasoning 也算有效输出）。 */
const FIRST_CONTENT_DEEP_MS = 90_000;
/** 流中无语义进展的最长间隔（任何字节都算网络存活，但不续这一个）。 */
const SEMANTIC_IDLE_MS = 60_000;
/** 单次请求总预算，从处理开始计时；备用只有剩余预算，不重新获得全额。 */
const TOTAL_BUDGET_MS = 180_000;
const TOTAL_BUDGET_DEEP_MS = 300_000;
/** 非流式响应体读取的硬上限与读 body 的最长等待（不靠响应头超时兜底）。 */
const BODY_READ_TIMEOUT_MS = 180_000;

/**
 * 判定一帧 SSE 数据是否携带「语义内容」——即模型真的产出了东西。
 *
 * 只有这类增量才算进展：注释帧（`:` 开头的心跳）、空帧、仅 role 的帧、
 * `[DONE]`、usage 块都不算。plan §8.1 要求心跳不能刷新首个内容期限。
 * 无法识别的形状按「不算进展」处理（保守：宁可超时，也不把心跳当答案）。
 */
export function frameCarriesContent(data) {
  if (typeof data !== 'string') return false;
  const text = data.trim();
  if (text === '' || text === '[DONE]') return false;
  let payload;
  try { payload = JSON.parse(text); } catch { return false }
  if (payload === null || typeof payload !== 'object') return false;
  // OpenAI chat / responses
  const choices = Array.isArray(payload.choices) ? payload.choices : [];
  for (const choice of choices) {
    const delta = choice?.delta ?? choice?.message;
    if (delta === null || typeof delta !== 'object') continue;
    if (typeof delta.content === 'string' && delta.content !== '') return true;
    if (Array.isArray(delta.content) && delta.content.some(part => typeof part?.text === 'string' && part.text !== '')) return true;
    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content !== '') return true;
    if (typeof delta.reasoning === 'string' && delta.reasoning !== '') return true;
    if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) return true;
    if (typeof delta.function_call === 'object' && delta.function_call !== null) return true;
  }
  // Anthropic messages
  if (payload.type === 'content_block_delta') {
    const delta = payload.delta ?? {};
    if (typeof delta.text === 'string' && delta.text !== '') return true;
    if (typeof delta.thinking === 'string' && delta.thinking !== '') return true;
    if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string' && delta.partial_json !== '') return true;
  }
  if (payload.type === 'content_block_start') {
    const block = payload.content_block ?? {};
    if (block.type === 'tool_use' || (typeof block.text === 'string' && block.text !== '')) return true;
  }
  // Responses API
  if (typeof payload.type === 'string' && (payload.type === 'response.output_text.delta' || payload.type === 'response.reasoning_text.delta')) return true;
  return false;
}

export function fail(code, message, next) {
  return Object.assign(new Error(message), { code, userSafe: true, ...(next ? { next } : {}) });
}

export function defaultProxyConfigFile(dshHome = process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh')) {
  return path.join(dshHome, 'baifanyu-ofm', 'proxy.config.json');
}

const isV6Loopback = address => address === '::1' || address === '0:0:0:0:0:0:0:1';

/** 反代只允许绑定回环地址。主机名先解析，全部结果均为回环才放行（上游 v1.3.2 的教训）。 */
export function resolveLoopbackBind(host = '127.0.0.1') {
  const literal = String(host ?? '').trim();
  if (literal === '127.0.0.1' || literal === '::1') return Promise.resolve(literal);
  return new Promise((resolve, reject) => {
    dns.lookup(literal, { all: true }, (error, addresses) => {
      const loopback = !error && Array.isArray(addresses) && addresses.length > 0
        && addresses.every(a => (a.family === 4 ? a.address === '127.0.0.1' : isV6Loopback(a.address)));
      if (!loopback) {
        return reject(fail('BIND_NOT_ALLOWED', `反代只允许绑定回环地址，${literal} 不在允许之列`,
          '使用 127.0.0.1 或 ::1；跨机器访问属后续显式的局域网功能，本版本未提供。'));
      }
      resolve(addresses[0].address);
    });
  });
}

const KEY_PATTERN = /^bfy-[A-Za-z0-9_-]{32,}$/;

/** 反代自己的 Key：首次生成后落盘 0600，除非显式 rotate 不再改写。 */
export function loadOrCreateKey(file, { rotate = false, now = () => new Date().toISOString() } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (rotate) { try { fs.unlinkSync(file); } catch { /* 原本就不存在 */ } }
  else {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (KEY_PATTERN.test(String(parsed?.key ?? ''))) return parsed.key;
    } catch { /* 首次生成或文件损坏：重新生成 */ }
  }
  const key = `bfy-${crypto.randomBytes(24).toString('base64url')}`;
  fs.writeFileSync(file, JSON.stringify({ version: 1, key, createdAt: now() }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  return key;
}

/** 常数时间比较；长度不等时也做一次同长比较，避免明显的时序差。 */
export function keyMatches(presented, expected) {
  if (typeof presented !== 'string' || presented.length === 0) return false;
  const a = Buffer.from(presented, 'utf8');
  const b = Buffer.from(String(expected ?? ''), 'utf8');
  if (a.length !== b.length) { crypto.timingSafeEqual(a, a); return false; }
  return crypto.timingSafeEqual(a, b);
}

/**
 * 合并反代配置：CLI 参数 > 环境变量 > 配置文件 > 默认值。
 * upstreamKey 不落盘：优先来自 --upstream-key-env 指定的环境变量。
 *
 * targets 是具名上游表，用于把不同车道送到不同网关（例如 OFM 本地转发口与
 * OFM 渠道网关）。车道写成 `目标名|provider/model` 即走该目标，否则走默认
 * upstream。旧配置（只有 upstream）行为不变。
 */
export function loadProxyConfig({ file, lanes, upstream, upstreamKey, upstreamKeyEnv, port, host, aliases, targets } = {}) {
  let stored = {};
  try { stored = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) {
    if (error.code !== 'ENOENT') throw fail('PROXY_CONFIG_UNREADABLE', `代理配置存在但无法读取：${file}`, '修正 JSON 或换 --proxy-config 路径。');
  }
  const envName = String(upstreamKeyEnv ?? stored.upstreamKeyEnv ?? DEFAULT_UPSTREAM_KEY_ENV).trim() || DEFAULT_UPSTREAM_KEY_ENV;
  // CLI 只在显式给出车道时才覆盖存储配置；空数组视为“未指定”。
  const laneInput = (Array.isArray(lanes) && lanes.length > 0) ? lanes : (stored.lanes ?? []);
  const targetInput = { ...(stored.targets ?? {}), ...(targets ?? {}) };
  const normalizedTargets = {};
  for (const [name, target] of Object.entries(targetInput)) {
    const url = String(target?.url ?? '').trim().replace(/\/+$/, '');
    if (!name || !url) continue;
    const keyEnv = String(target?.keyEnv ?? '').trim() || `BFY_TARGET_${name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_KEY`;
    // key 解析次序：环境变量 → keyFile（本机网关的凭据文件）→ 空。
    // keyFile 只读，用来让「宿主渠道网关」这类同机目标无需额外导出环境变量。
    let key = process.env[keyEnv] ?? '';
    if (key === '' && typeof target?.keyFile === 'string' && target.keyFile !== '') {
      try { key = fs.readFileSync(target.keyFile, 'utf8').trim(); } catch { /* 还没生成 */ }
    }
    normalizedTargets[name] = { url, keyEnv, key, ...(target?.keyFile ? { keyFile: target.keyFile } : {}) };
  }
  return {
    __file: file,
    upstream: String(upstream ?? stored.upstream ?? DEFAULT_UPSTREAM).replace(/\/+$/, ''),
    // Anonymous pools are outside the account-only product. Preserve the old
    // config on disk; only expose its account routes in this runtime snapshot.
    lanes: laneInput.map(x => String(x).trim()).filter(Boolean).filter(lane => !/^our-free-model(?:-region)?\//.test(lane.split('|').pop())),
    aliases: { ...(stored.aliases ?? {}), ...(aliases ?? {}) },
    targets: normalizedTargets,
    port: Number(port ?? stored.port ?? DEFAULT_PROXY_PORT),
    host: String(host ?? stored.host ?? '127.0.0.1'),
    upstreamKeyEnv: envName,
    upstreamKey: String(upstreamKey ?? process.env[envName] ?? stored.upstreamKey ?? ''),
  };
}

/** 车道写法 `目标名|provider/model` 的解析；无前缀时用默认 upstream。 */
export function parseLane(lane) {
  const text = String(lane ?? '').trim();
  const at = text.indexOf('|');
  if (at < 0) return { target: '', model: text };
  return { target: text.slice(0, at).trim(), model: text.slice(at + 1).trim() };
}

/**
 * 解析一条车道该发往哪里：目标名 → {url, key}；未命名的默认目标 → {url: upstream, key: upstreamKey}。
 * 目标名不存在时返回错误——静默回落到默认上游会把请求发去错误的地方。
 */
export function resolveLaneTarget(config, targetName) {
  if (!targetName) return { url: config.upstream, key: config.upstreamKey, name: '' };
  const target = config.targets?.[targetName];
  if (!target) {
    return { error: fail('TARGET_UNKNOWN', `车道引用了未定义的目标 ${targetName}`,
      `在配置的 targets 里定义 ${targetName}，或把该车道改成默认目标（不加前缀）。`) };
  }
  // 请求路径上**不读磁盘**：target.key 由 loadProxyConfig / refreshTargetKeys 在
  // 启动或显式刷新时解析好，这里只取内存快照。
  const key = target.key ?? process.env[target.keyEnv] ?? '';
  return { url: target.url, key, name: targetName };
}

/**
 * 重新解析所有目标的 Key（启动期与显式刷新时调用，不在请求路径上）。
 * 凭据文件可能在 serve 启动之后才生成，调用方按需刷新即可，无需重启监听。
 */
export function refreshTargetKeys(config, env = process.env) {
  for (const target of Object.values(config.targets ?? {})) {
    let key = String(env[target.keyEnv] ?? '');
    if (key === '' && target.keyFile) {
      try { key = fs.readFileSync(target.keyFile, 'utf8').trim(); } catch { key = ''; }
    }
    target.key = key;
  }
  return config;
}


/** 仅在配置文件不存在时写入；已存在就交给用户人工合并，绝不隐式覆盖。 */
export function persistProxyConfigIfNew(file, config) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const payload = { version: 1, upstream: config.upstream, lanes: config.lanes, aliases: config.aliases, port: config.port, host: config.host, upstreamKeyEnv: config.upstreamKeyEnv };
  try { fs.writeFileSync(file, JSON.stringify(payload, null, 2) + '\n', { flag: 'wx', mode: 0o600 }); return true; }
  catch (error) { if (error.code === 'EEXIST') return false; throw error; }
}

/** 别名单跳解析 + 白名单判定。不在名单上的模型一律拒绝，宁可 403 也不放行未知车道。 */
export function resolveModelId(body, { lanes, aliases } = {}) {
  const raw = String(body?.model ?? '').trim();
  if (!raw) return { error: fail('MODEL_REQUIRED', '请求缺少 model 字段', '在请求体中指定要调用的模型。') };
  const upstreamId = aliases?.[raw] ?? raw;
  // 白名单条目可以是 `目标名|provider/model`；调用方写 provider/model 即可命中
  // 未加前缀的那条，或命中前缀版本的模型部分。
  const match = (lanes ?? []).find(lane => {
    const parsed = parseLane(lane);
    return parsed.model === upstreamId
      && (parsed.target === '' || parsed.model === upstreamId);
  });
  if (!match) {
    return { error: fail('MODEL_NOT_ALLOWED', `模型 ${raw} 不在反代白名单内`,
      `在 proxy.config.json 的 lanes 加入该车道后重启 serve；当前白名单 ${(lanes ?? []).length} 条。`) };
  }
  return { upstreamId, requested: raw, lane: match, target: parseLane(match).target };
}

function errorEnvelope(code, message, next) {
  return { ok: false, code, message, ...(next ? { next } : {}), type: 'error', error: { type: 'bfy_ofm_proxy', code, message } };
}

function presentedKey(req) {
  const bearer = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization ?? ''));
  if (bearer) return bearer[1].trim();
  return typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'].trim() : '';
}

function readBody(req, { maxBytes = MAX_BODY_BYTES } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0; let done = false;
    req.on('data', chunk => {
      if (done) return;
      size += chunk.length;
      if (size > maxBytes) { done = true; req.resume(); reject(fail('PAYLOAD_TOO_LARGE', `请求体超过上限 ${maxBytes} 字节`, '压缩对话历史或减小附件后重试。')); return; }
      chunks.push(chunk);
    });
    req.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(chunks)); } });
    req.on('error', () => { if (!done) { done = true; reject(fail('CLIENT_READ_FAILED', '读取请求体失败', '客户端连接中断。')); } });
  });
}

function respond(res, status, payload, extraHeaders = {}) {
  if (res.headersSent) { res.destroy(); return; }
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), ...extraHeaders });
  res.end(body);
}

/** 上游目标 URL：保留 upstream 自带的路径前缀，再接本次请求路径。 */
export function upstreamUrl(upstream, reqPath) {
  const target = new URL(upstream);
  target.pathname = target.pathname.replace(/\/+$/, '') + reqPath;
  return target;
}

/**
 * 发起上游请求。两段超时各管一段：连接段 30s；响应头到达后改为空闲看门狗（600s），
 * 上游仍在推理但长时间不发帧由它兜底。取消信号由调用方传入并全程透传。
 */
async function forwardUpstream({ target, method, reqPath, headers, body, cancel }) {
  const connectController = new AbortController();
  const connectTimer = setTimeout(() => connectController.abort(new Error('connect timeout')), CONNECT_TIMEOUT_MS);
  const upstreamHeaders = { accept: headers.accept ?? 'application/json', 'content-type': headers['content-type'] ?? 'application/json' };
  if (target.key) upstreamHeaders.authorization = `Bearer ${target.key}`;
  let response;
  try {
    response = await fetch(upstreamUrl(target.url, reqPath), {
      method, headers: upstreamHeaders,
      ...(body ? { body } : {}),
      signal: AbortSignal.any([connectController.signal, cancel.signal]), redirect: 'error',
    });
  } catch (error) {
    clearTimeout(connectTimer);
    if (cancel.signal.aborted) throw fail('CLIENT_CANCELLED', '调用方已取消，上游请求已中止', '无需处理。');
    if (error?.cause?.code === 'ECONNREFUSED' || error?.cause?.code === 'ECONNRESET' || error?.cause?.code === 'ENOTFOUND') {
      throw fail('UPSTREAM_UNREACHABLE', `上游不可达：${target.url}`, '确认上游网关已启动、端口与 Key 正确。');
    }
    if (connectController.signal.aborted) throw fail('UPSTREAM_TIMEOUT', `上游 ${CONNECT_TIMEOUT_MS / 1000}s 内未建立连接`, '检查上游负载与网络。');
    throw fail('UPSTREAM_UNREACHABLE', `上游请求失败：${error?.message ?? error}`, '检查上游网关状态。');
  }
  clearTimeout(connectTimer);
  return response;
}

/**
 * 汇总所有目标的模型清单。
 *
 * plan §3 缺口 1：清单只打默认上游时，默认上游一挂就遮蔽了所有具名账号目标。
 * 这里并行探测每个目标，**局部失败只影响它自己**——失败目标的原因单独返回，
 * 其它目标照常列出。顺序稳定（默认目标在前）。
 */
export async function listAllTargetModels(config, { signal, timeoutMs = 6000 } = {}) {
  const targets = [{ name: '', url: config.upstream, key: config.upstreamKey }];
  for (const [name, target] of Object.entries(config.targets ?? {})) targets.push({ name, url: target.url, key: target.key ?? '' });

  const settle = async target => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('list timeout')), timeoutMs);
    const signals = [controller.signal, ...(signal ? [signal] : [])];
    try {
      const response = await fetch(upstreamUrl(target.url, '/v1/models'), {
        headers: { accept: 'application/json', ...(target.key ? { authorization: `Bearer ${target.key}` } : {}) },
        signal: signals.length > 1 ? AbortSignal.any(signals) : signals[0],
        redirect: 'error',
      });
      if (response.status === 401) return { ...target, available: false, reason: '网关拒绝了这个 Key', ids: [] };
      if (!response.ok) return { ...target, available: false, reason: `返回 ${response.status}`, ids: [] };
      const payload = await response.json().catch(() => null);
      const list = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload?.models) ? payload.models : null;
      if (!list) return { ...target, available: false, reason: '清单形状不受支持', ids: [] };
      return { ...target, available: true, reason: '', ids: list.map(m => String(m?.id ?? '')).filter(Boolean) };
    } catch (error) {
      return { ...target, available: false, reason: controller.signal.aborted ? '探测超时' : `不可达：${error?.message ?? error}`, ids: [] };
    } finally {
      clearTimeout(timer);
    }
  };

  const results = await Promise.all(targets.map(settle));
  const byId = new Map();
  for (const result of results) {
    for (const id of result.ids) {
      if (!byId.has(id)) byId.set(id, []);
      byId.get(id).push(result.name || '(default)');
    }
  }
  return { targets: results, models: [...byId.entries()].map(([id, servedBy]) => ({ id, servedBy })) };
}
/**
 * 启动反代网关。返回 { server, port, host, stop, stats, refreshTargets }。
 * 请求路径不做任何同步磁盘 I/O：配置与 Key 在启动前解析完毕，运行态只进内存。
 */
export async function startProxyServer(config, key, options = {}) {
  // 启动期一次性解析各目标 Key；运行期只在显式 refreshTargets() 时重读。
  refreshTargetKeys(config, options.env ?? process.env);
  const bindHost = await resolveLoopbackBind(options.host ?? config.host);
  const lanes = (config.lanes ?? []).slice();
  const startedAt = Date.now();
  const stats = {
    startedAt: new Date(startedAt).toISOString(),
    requests: 0, streamed: 0,
    rejected: { auth: 0, model: 0, payload: 0, json: 0, method: 0, route: 0 },
    upstream: { errors: 0, idleTimeouts: 0 },
    byLane: {},
  };
  const inflight = new Set();
  const server = http.createServer((req, res) => {
    handle(state, req, res).catch(error => {
      if (!res.headersSent) respond(res, 500, errorEnvelope(error?.code ?? 'PROXY_INTERNAL', error?.userSafe ? error.message : '反代内部错误，请求未完成。', error?.next));
      else res.destroy();
    });
  });
  const state = { config, key, lanes, stats, inflight, server, options, timings: options.timings ?? {} };

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(Number(config.port) || 0, bindHost, () => { server.removeListener('error', reject); resolve(); });
  });

  /**
   * 有界收尾：先取消自有请求，再关监听。
   * 端口可能在还有半开连接时迟迟不关闭，所以关闭本身也带期限；超时则如实标记，
   * 不把「还挂着」说成已停。
   */
  const stop = async ({ timeoutMs = 5000 } = {}) => {
    for (const controller of inflight) {
      try { controller.abort(new Error('server stopping')); } catch { /* 已中止 */ }
    }
    inflight.clear();
    let settled = false;
    const closed = new Promise(resolve => server.close(() => { settled = true; resolve(); }));
    const timer = setTimeout(() => { if (!settled) server.closeAllConnections?.(); }, timeoutMs);
    try {
      await Promise.race([closed, new Promise(resolve => setTimeout(resolve, timeoutMs))]);
    } finally { clearTimeout(timer); }
    return { closed: settled };
  };

  /** 轮换访问 Key：立即作用于正在运行的鉴权器（旧 Key 下一个请求即被拒）。 */
  const setKey = next => { state.key = next; };

  /** 显式刷新目标 Key（凭据文件可能在启动后才生成）；不在请求路径上调用。 */
  const refreshTargets = (env = process.env) => refreshTargetKeys(config, env);

  return { server, host: bindHost, port: server.address().port, stop, setKey, refreshTargets, stats, lanes, config };
}

async function handle(state, req, res) {
  const { config, lanes, stats, inflight } = state;
  const url = new URL(req.url ?? '/', 'http://local');
  const route = url.pathname.replace(/\/+$/, '') || '/';
  const method = String(req.method ?? 'GET').toUpperCase();
  // 每次请求读当前 Key，轮换后旧 Key 立即失效。
  const authed = keyMatches(presentedKey(req), state.key);

  if (route === '/' || route === '/health') {
    if (method !== 'GET') { stats.rejected.method += 1; return respond(res, 405, errorEnvelope('METHOD_NOT_ALLOWED', '存活探针仅支持 GET')); }
    return respond(res, 200, { ok: true, service: 'baifanyu-ofm-proxy', uptimeSec: Math.floor((Date.now() - Date.parse(stats.startedAt)) / 1000), lanes: lanes.length });
  }
  if (!authed) { stats.rejected.auth += 1; return respond(res, 401, errorEnvelope('AUTH_REQUIRED', '缺少或错误的反代 Key', 'Authorization: Bearer <反代Key>，或 x-api-key；Key 见 proxy.key.json。')); }
  if (route === '/stats') {
    if (method !== 'GET') { stats.rejected.method += 1; return respond(res, 405, errorEnvelope('METHOD_NOT_ALLOWED', 'stats 仅支持 GET')); }
    return respond(res, 200, { ...stats, upstream: { ...stats.upstream, target: config.upstream }, active: inflight.size });
  }

  const cancel = new AbortController();
  inflight.add(cancel);
  req.on('error', () => cancel.abort(new Error('client read error')));
  try {
    if (route === '/v1/models') {
      if (method !== 'GET') { stats.rejected.method += 1; return respond(res, 405, errorEnvelope('METHOD_NOT_ALLOWED', 'models 仅支持 GET')); }
      stats.requests += 1;
      if (state.options.localOnly) {
        const catalog = await state.options.runtime.catalog({ signal: cancel.signal });
        const allowed = new Set(lanes);
        return respond(res, 200, { object: 'list', data: catalog.entries.filter(e => allowed.has(e.model)).map(e => ({ id: e.model, object: 'model', owned_by: 'baifanyu', name: e.name })), bfy: { independent: true, failures: catalog.failures } });
      }
      // 所有目标并行探测：默认上游挂掉不再遮蔽具名账号目标（plan §3 缺口 1）。
      const listing = await listAllTargetModels(config, { signal: cancel.signal });
      const allowedModels = new Set(lanes.map(lane => parseLane(lane).model));
      const data = listing.models
        .filter(entry => allowedModels.has(entry.id))
        .map(entry => ({ id: entry.id, object: 'model', bfy: { servedBy: entry.servedBy } }));
      if (state.options.runtime) {
        const catalog = await state.options.runtime.catalog({ signal: cancel.signal });
        for (const entry of catalog.entries.filter(e => e.routeId && allowedModels.has(e.id))) data.push({ id: entry.id, object: 'model', owned_by: 'baifanyu', name: entry.name });
      }
      if (listing.targets.every(target => !target.available)) stats.upstream.errors += 1;
      return respond(res, 200, {
        object: 'list',
        data,
        bfy: {
          proxy: 'baifanyu-ofm',
          allowedLanes: lanes,
          targets: Object.keys(config.targets ?? {}),
          // 局部失败如实报告，但不让其它目标的模型从清单消失。
          targetStatus: listing.targets.map(target => ({
            name: target.name || '(default)', url: target.url,
            available: target.available, reason: target.reason, count: target.ids.length,
          })),
        },
      });
    }

    if (state.options.localOnly && ['/v1/responses', '/v1/messages'].includes(route)) {
      if (method !== 'POST') return respond(res, 405, errorEnvelope('METHOD_NOT_ALLOWED', '该端点仅支持 POST'));
      stats.requests += 1;
      return await serveAccountProtocol({ req, res, route, runtime: state.options.runtime, stats, resolve: async (model, signal) => {
        const resolved = resolveModelId({ model }, { lanes, aliases: config.aliases });
        if (resolved.error) throw Object.assign(new Error(resolved.error.message), { statusCode: 403, code: 'MODEL_NOT_ALLOWED' });
        const catalog = await state.options.runtime.catalog({ signal });
        const lane = catalog.entries.find(e => e.model === resolved.upstreamId);
        if (!lane) throw Object.assign(new Error('账号模型或路由当前不可用'), { statusCode: 503, code: 'MODEL_UNAVAILABLE' });
        return lane;
      } });
    }
    if (route === '/v1/chat/completions' || route === '/v1/messages' || route === '/v1/messages/count_tokens') {
      if (method !== 'POST') { stats.rejected.method += 1; return respond(res, 405, errorEnvelope('METHOD_NOT_ALLOWED', '该端点仅支持 POST')); }
      stats.requests += 1;
      let raw;
      try { raw = await readBody(req); }
      catch (error) {
        if (error?.code === 'PAYLOAD_TOO_LARGE') { stats.rejected.payload += 1; return respond(res, 413, errorEnvelope(error.code, error.message, error.next)); }
        if (error?.code === 'CLIENT_READ_FAILED') return respond(res, 400, errorEnvelope(error.code, error.message, error.next));
        throw error;
      }
      let body;
      try { body = JSON.parse(raw.toString('utf8')); }
      catch { stats.rejected.json += 1; return respond(res, 400, errorEnvelope('INVALID_JSON', '请求体不是合法 JSON')); }
      const resolved = resolveModelId(body, { lanes, aliases: config.aliases });
      if (resolved.error) { stats.rejected.model += 1; return respond(res, 403, errorEnvelope(resolved.error.code, resolved.error.message, resolved.error.next)); }
      if (state.options.runtime && (state.options.localOnly || resolved.upstreamId.startsWith('combo:'))) {
        if (state.options.localOnly && route === '/v1/messages/count_tokens') return respond(res, 200, { ...countTokens(body), estimated: true }, { 'x-bfy-token-count': 'estimate' });
        if (route !== '/v1/chat/completions') return respond(res, 400, errorEnvelope('ROUTE_PROTOCOL_UNSUPPORTED', '链路入口目前使用 OpenAI Chat Completions 协议'));
        const catalog = await state.options.runtime.catalog({ signal: cancel.signal });
        const lane = catalog.entries.find(e => e.model === resolved.upstreamId);
        if (!lane) return respond(res, 503, errorEnvelope('ROUTE_UNAVAILABLE', '链路已停用或暂无可用成员，已保存的定义仍保留'));
        stats.byLane[lane.id] = (stats.byLane[lane.id] ?? 0) + 1;
        return await serveRouteChat({ runtime: state.options.runtime, lane, body, res, cancel });
      }
      const laneTarget = resolveLaneTarget(config, resolved.target);
      if (laneTarget.error) { stats.rejected.model += 1; return respond(res, 500, errorEnvelope(laneTarget.error.code, laneTarget.error.message, laneTarget.error.next)); }
      body.model = resolved.upstreamId;
      stats.byLane[resolved.upstreamId] = (stats.byLane[resolved.upstreamId] ?? 0) + 1;
      const wantsStream = body.stream === true;
      const payload = JSON.stringify(body);
      const response = await forwardUpstream({ target: laneTarget, method: 'POST', reqPath: route, headers: req.headers, body: payload, cancel });
      const laneHeader = /^[\x20-\x7e]+$/.test(resolved.upstreamId) ? resolved.upstreamId : undefined;
      if (!response.ok) {
        // 上游错误语义原样保留（401/404/429 等原状态码透传），只补充车道标注。
        const text = await response.text().catch(() => '');
        if (response.status >= 500 || response.status === 429) stats.upstream.errors += 1;
        return respond(res, response.status, safeJson(text) ?? { ok: false, upstreamStatus: response.status, message: text.slice(0, 2000) }, laneHeader ? { 'x-bfy-lane': laneHeader } : {});
      }
      const upstreamType = String(response.headers.get('content-type') ?? 'application/json');
      if (wantsStream) {
        stats.streamed += 1;
        // 深度思考档给更长的首个内容等待：调用方显式要了高思考，不能为了快切换而
        // 静默降档（plan §8.2）。reasoning_effort / thinking 都按深度档处理。
        const effort = String(body.reasoning_effort ?? body.reasoning?.effort ?? body.thinking?.type ?? '').toLowerCase();
        const deep = ['high', 'max', 'xhigh', 'extra_high', 'enabled', 'deep'].includes(effort);
        // 流式请求在 handle 返回后仍在途：inflight 由流自身的收尾移除。
        return relayUpstreamStream({ response, res, cancel, stats, inflight, laneHeader, upstreamType, budget: { deep }, timings: state.timings });
      }
      const buffered = await readBoundedBody(response, { cancel, stats });
      if (buffered.error) {
        stats.upstream.errors += 1;
        return respond(res, 502, errorEnvelope(buffered.error.code, buffered.error.message, buffered.error.next));
      }
      const outHeaders = laneHeader ? { 'x-bfy-lane': laneHeader, 'content-type': upstreamType } : { 'content-type': upstreamType };
      res.writeHead(response.status, { ...outHeaders, 'content-length': buffered.body.length });
      res.end(buffered.body);
      return;
    }

    stats.rejected.route += 1;
    return respond(res, 404, errorEnvelope('ROUTE_NOT_FOUND', `反代没有 ${method} ${route} 路由`, '可用：/health、/v1/models、/v1/chat/completions、/v1/messages、/v1/messages/count_tokens、/stats。'));
  } finally {
    inflight.delete(cancel);
  }
}

function safeJson(text) {
  try { return JSON.parse(text); } catch { return null; }
}

/**
 * 读完非流式响应体，边读边限流限时。
 *
 * plan §3 缺口 7：只靠响应头超时无法约束「头到了、body 挂起」和超大 body——
 * 读完后才检查体积意味着内存已经被占满。这里在累积过程中就检查上限，
 * 并用独立期限约束整个 body 读取。
 */
export function readBoundedBody(response, { cancel, stats, maxBytes = MAX_BUFFERED_RESPONSE_BYTES, timeoutMs = BODY_READ_TIMEOUT_MS } = {}) {
  return new Promise(resolve => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const done = value => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } };

    const timer = setTimeout(() => {
      cancel?.abort(new Error('body read timeout'));
      if (stats) stats.upstream.idleTimeouts += 1;
      done({ error: fail('UPSTREAM_BODY_TIMEOUT', `上游响应体 ${Math.round(timeoutMs / 1000)}s 内未读完`, '上游可能仍在推理；确认网关状态后重试。') });
    }, timeoutMs);

    const drain = response.body;
    if (!drain || typeof drain[Symbol.asyncIterator] !== 'function') {
      return done({ error: fail('UPSTREAM_SHAPE_UNSUPPORTED', '上游响应没有可读的响应体', '确认上游返回的是正常 HTTP 响应。') });
    }
    (async () => {
      try {
        for await (const chunk of drain) {
          size += chunk.length;
          if (size > maxBytes) {
            cancel?.abort(new Error('response too large'));
            return done({ error: fail('UPSTREAM_RESPONSE_TOO_LARGE', `上游响应超过 ${maxBytes} 字节上限`, '缩小单次输出上限或改用流式。') });
          }
          chunks.push(Buffer.from(chunk));
        }
        return done({ body: Buffer.concat(chunks) });
      } catch (error) {
        if (cancel?.signal.aborted) return done({ error: fail('CLIENT_CANCELLED', '调用方已取消，上游请求已中止', '无需处理。') });
        return done({ error: fail('UPSTREAM_BODY_FAILED', `上游响应体读取中断：${error?.message ?? error}`, '重试或检查上游负载。') });
      }
    })();
  });
}

/**
 * 流式中继。
 *
 * 三个期限分开（plan §8.1 / §8.2）：
 *   - **首个有效内容**：从响应头到达起算，SSE 注释/心跳/空增量都不算，超时即中止；
 *   - **流中无语义进展**：每出现一帧真正的模型输出就重置，心跳不重置；
 *   - **总预算**：从请求开始计时，覆盖整轮，切换备用时只有剩余额度。
 * 另外还有「网络存活」看门狗：任何字节都续它，只用来看连接是否死掉，
 * 不参与模型进展判定。
 */
function relayUpstreamStream({ response, res, cancel, stats, inflight, laneHeader, upstreamType, budget, timings }) {
  const deep = budget?.deep === true;
  const firstContentMs = budget?.firstContentMs ?? timings?.firstContentMs ?? (deep ? FIRST_CONTENT_DEEP_MS : FIRST_CONTENT_MS);
  const rem = budget?.remainingMs ?? timings?.totalBudgetMs ?? (deep ? TOTAL_BUDGET_DEEP_MS : TOTAL_BUDGET_MS);
  const semanticIdleMs = timings?.semanticIdleMs ?? SEMANTIC_IDLE_MS;
  const startedAt = Date.now();

  let sawContent = false;
  let finished = false;
  const timers = {};
  const clearAll = () => { for (const key of Object.keys(timers)) clearTimeout(timers[key]); };

  const finish = error => {
    if (finished) return;
    finished = true;
    clearAll();
    inflight.delete(cancel);
    if (error) {
      cancel.abort(new Error(error.code));
      // 已经发出响应头时，用一次正常 end() 收尾，让客户端能读到上面的错误帧；
      // destroy() 会让调用方只看到 "terminated"，拿不到原因。
      if (!res.writableEnded) {
        try { res.end(); } catch { res.destroy(); }
      }
      return;
    }
    if (!res.writableEnded) res.end();
  };

  const abortWith = (code, message, next) => {
    if (finished) return;
    stats.upstream.idleTimeouts += 1;
    // 用一条流内 error 事件说清原因，而不是让客户端只看到断连。
    if (res.writableEnded === false && res.headersSent) {
      try {
        res.write(`data: ${JSON.stringify({ error: { code, message, type: 'bfy_ofm_proxy' } })}\n\n`);
      } catch { /* socket 已关 */ }
    }
    finish({ code, message, next });
  };

  timers.firstContent = setTimeout(() => {
    if (!sawContent) abortWith('UPSTREAM_NO_CONTENT', `上游 ${Math.round(firstContentMs / 1000)}s 内没有产出任何有效内容（心跳与空增量不计）`, '上游可能仍在推理或已卡住；提高等待上限或换渠道。');
  }, firstContentMs);

  const budgetLeft = () => Math.max(0, rem - (Date.now() - startedAt));
  timers.budget = setTimeout(() => {
    abortWith('UPSTREAM_BUDGET_EXHAUSTED', '单次请求总预算已用尽', '收窄输出或放宽预算后重试。');
  }, budgetLeft());

  timers.semantic = setTimeout(() => {
    abortWith('UPSTREAM_STALLED', '流中长时间没有语义进展', '重试或换渠道。');
  }, semanticIdleMs);

  const headers = { 'content-type': upstreamType };
  for (const name of ['cache-control', 'x-accel-buffering']) {
    const value = response.headers.get(name);
    if (value) headers[name] = value;
  }
  if (laneHeader) headers['x-bfy-lane'] = laneHeader;
  res.writeHead(response.status, headers);

  res.on('close', () => {
    clearAll();
    inflight.delete(cancel);
    // 客户端中途断开：中止上游，取消传播到 OFM。这不是渠道故障，不记失败。
    if (!res.writableEnded) cancel.abort(new Error('client disconnected'));
  });

  // 按 SSE 帧扫描：只有真正的模型输出才算进展。
  let pending = '';
  const inspect = text => {
    pending += text;
    const parts = pending.split('\n');
    pending = parts.pop() ?? '';
    for (const rawLine of parts) {
      const line = rawLine.trim();
      if (line === '' || line.startsWith(':')) continue; // 空行与注释（心跳）
      if (!line.startsWith('data:')) continue;
      if (frameCarriesContent(line.slice(5))) {
        if (!sawContent) { sawContent = true; clearTimeout(timers.firstContent); }
        timers.semantic.refresh();
      }
    }
  };

  const source = Readable.fromWeb(response.body);
  source.on('data', chunk => {
    inspect(chunk.toString('utf8'));
  });
  source.on('end', () => finish(null));
  source.on('error', error => {
    if (cancel.signal.aborted) return finish(null);
    stats.upstream.errors += 1;
    finish({ code: 'UPSTREAM_STREAM_BROKEN', message: `上游流中断：${error?.message ?? error}` });
  });
  source.pipe(res);
}
