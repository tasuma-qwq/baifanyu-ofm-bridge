// TRAE 本机回调授权。
//
// 来源：`Ebony-Vinyl/dsh-our-free-model` 固定提交 `9aa8412` 的
// `vendor/channel-pack/src/trae-oauth.ts` 与 `trae.ts`（MIT），常量从本机已安装的
// OFM 2.8.0 渠道包核对（`TRAE` 产品段 34749、`TRAE_EXCHANGE_PATH` 34776、
// `buildTraeCredential` 34948、主机常量同段）。
//
// 本文件是本地重写，只保留授权所需的：登录 URL 的 17 个参数、回调双流程解析、
// 昵称乱码修复、回调服务器端口生命周期、token 交换与凭据形状。不含账号池与调度。
//
// 上游注释里记录的两个真实缺陷，这里都按修正后的行为实现：
//   1. 回调参数名是 `auth_callback_url`，不是 `callback_url`，也没有 `redirect_uri`——
//      写错会让授权页永远停在「认证中」，既不跳转也不回传；
//   2. 回调有两种形态：老流程直接回传 `refreshToken`/`userJwt`，新流程走 PKCE 回带
//      `code`/`authCodeInfo`。**只有 code 的回调是合法回调**，必须报「上游走了 PKCE，
//      本实现暂不支持」，不能含糊地说「缺少 refreshToken」。
//
// ⚠️ 本渠道是**本机回调**：浏览器与 DSH 必须同机，远程 Web 不支持（见 registry）。

import http from 'node:http';
import crypto from 'node:crypto';

export const TRAE_CALLBACK_PORT = 18080;
export const TRAE_LOGIN_TIMEOUT_MS = 600_000;
export const TRAE_REQUEST_TIMEOUT_MS = 30_000;

export const TRAE_PRODUCT = Object.freeze({
  id: 'trae',
  displayName: 'TRAE',
  consoleHost: 'https://www.trae.cn',
  oauthHost: 'https://api.trae.com.cn',
  ugHost: 'https://api.trae.cn',
  agentHost: 'https://trae-api-cn.mchost.guru',
  clientId: 'en1oxy7wnw8j9n',
  appId: '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8',
  ideVersion: '0.1.52',
  ideVersionCode: '20260811',
  deviceBrand: 'Apple',
  osVersion: 'macOS 15.7.4',
  function: 'solo_work_lite',
  pluginVersion: '2.3.62834',
  userAgent: 'Trae/0.1.52',
});

const EXCHANGE_PATH = '/cloudide/api/v3/trae/oauth/ExchangeToken';
export const TRAE_ENT_USAGE_PATH = '/trae/api/v2/pay/ide_user_ent_usage';

/** 回调反查 pending 用的 trace id：machineId + deviceId 的后 16 位（不足左侧补 0）。 */
export function machineTraceId(machineId, deviceId) {
  const joined = `${machineId}${deviceId}`;
  return joined.length >= 16 ? joined.slice(-16) : joined.padStart(16, '0');
}

function seededStream(seed, salt, length) {
  const prefix = `${salt}:${seed}`;
  const result = [];
  let counter = 0;
  while (result.length < length) {
    const input = Buffer.allocUnsafe(4);
    input.writeUInt32BE(counter++, 0);
    const digest = crypto.createHash('sha256').update(prefix, 'utf8').update(input).digest();
    for (const byte of digest) {
      result.push(byte);
      if (result.length >= length) break;
    }
  }
  return result;
}

function seededDigits(length, seed, salt) {
  return seededStream(seed, salt, length).map(byte => String(byte % 10)).join('');
}

function traeDeviceHeaders(credential, userId) {
  const deviceId = seededDigits(15, userId, 'devid');
  const marketBytes = seededStream(userId, 'market', 16);
  marketBytes[6] = marketBytes[6] & 15 | 64;
  marketBytes[8] = marketBytes[8] & 63 | 128;
  const marketHex = Buffer.from(marketBytes).toString('hex');
  const marketUserId = `${marketHex.slice(0, 8)}-${marketHex.slice(8, 12)}-${marketHex.slice(12, 16)}-${marketHex.slice(16, 20)}-${marketHex.slice(20, 32)}`;
  const sessionId = Buffer.from(seededStream(userId, 'sess', 32)).toString('hex');
  const traceId = `00-${crypto.randomBytes(8).toString('hex')}-01`;
  return {
    'Content-Type': 'application/json',
    Accept: '*/*',
    'Accept-Encoding': 'gzip, deflate',
    'Accept-Language': 'zh-CN',
    'User-Agent': 'VSCode 1.107.1 (TRAE SOLO CN)',
    Authorization: `Cloud-IDE-JWT ${credential?.access_token ?? ''}`,
    'X-Market-Client-Id': 'VSCode 1.107.1',
    'X-Market-User-Id': marketUserId,
    'X-User-Region': 'CN',
    'X-Device-Id': deviceId,
    'X-Lgw-Req-Sdk-Type': '3',
    'Package-Type': 'stable_cn',
    'X-Lscbd-Aid': '787976',
    'X-Lscbd-Platform': 'windows',
    'App-Version': TRAE_PRODUCT.ideVersion,
    'X-Tt-Trace-Id': traceId,
    'Vscode-Sessionid': sessionId,
    'X-Request-Id': crypto.randomUUID(),
    'Sec-Fetch-Dest': 'empty',
    'Sec-Fetch-Mode': 'no-cors',
    'Sec-Fetch-Site': 'none',
  };
}

export async function fetchTraeCreditBalance(credential, _product = TRAE_PRODUCT, { fetcher = fetch, signal } = {}) {
  const uid = typeof credential?.uid === 'string' ? credential.uid : '';
  if (uid === '') return { balance: null, error: '积分查询缺少账号 uid' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('TRAE credits timeout')), TRAE_REQUEST_TIMEOUT_MS);
  try {
    const response = await fetcher(`https://api.trae.cn${TRAE_ENT_USAGE_PATH}`, {
      method: 'POST',
      headers: traeDeviceHeaders(credential, uid),
      body: JSON.stringify({ require_usage: true, req_source: 2 }),
      signal: signal === undefined ? controller.signal : AbortSignal.any([controller.signal, signal]),
    });
    const text = await response.text();
    if (!response.ok) return { balance: null, error: `积分查询失败（HTTP ${response.status}）` };
    const body = JSON.parse(text);
    const packList = body?.user_entitlement_pack_list;
    if (!Array.isArray(packList) || packList.length === 0) return { balance: null, error: '积分响应没有额度包' };
    const packages = [];
    for (const item of packList) {
      const base = item?.entitlement_base_info;
      const quota = base?.quota;
      if (quota === null || typeof quota !== 'object') continue;
      const total = Number(quota.credits_limit);
      if (!Number.isFinite(total) || total <= 0) continue;
      const used = Number(item?.usage?.credits_amount);
      const safeUsed = Number.isFinite(used) ? used : 0;
      const expireSec = Number(item?.expire_time);
      packages.push({ name: base.display_desc || item.display_desc || '资源包', unit: 'credits', remaining: total - safeUsed, total, used: safeUsed, active: true, cycleStartTime: '', cycleEndTime: '', expiredTime: '', ...(Number.isFinite(expireSec) && expireSec > 0 ? { deductionEndTime: expireSec * 1000 } : {}) });
    }
    if (packages.length === 0) return { balance: null, error: '积分响应没有可用额度包' };
    return { balance: { total: packages.reduce((sum, item) => sum + item.remaining, 0), packages, expiredTotal: 0 } };
  } catch (error) {
    if (signal?.aborted) return { balance: null, error: '积分查询已取消' };
    return { balance: null, error: `积分查询网络失败：${error?.message ?? error}` };
  } finally { clearTimeout(timer); }
}

/**
 * 构造 TRAE 登录 URL。
 * 参数一个都不能少——`auth_callback_url` 名字错了授权页就永远停在「认证中」。
 */
export function buildLoginUrl({ machineId, deviceId, callbackUrl, product = TRAE_PRODUCT }) {
  const params = new URLSearchParams({
    login_version: '1',
    auth_from: 'solo',
    login_channel: 'native_ide',
    plugin_version: product.pluginVersion,
    auth_type: 'local',
    client_id: product.clientId,
    redirect: '0',
    login_trace_id: machineTraceId(machineId, deviceId),
    // ⚠️ 参数名必须是 auth_callback_url。
    auth_callback_url: callbackUrl,
    machine_id: machineId,
    device_id: deviceId,
    x_device_id: deviceId,
    x_machine_id: machineId,
    x_device_brand: 'PC',
    x_device_type: 'PC',
    x_os_version: '1.0',
    x_app_version: product.ideVersion,
    x_app_type: 'stable',
  });
  return `${product.consoleHost}/authorization?${params.toString()}`;
}

/** 允许 JSON 字符串或纯字符串两种形态的参数。 */
function parseJsonParam(raw) {
  if (typeof raw !== 'string' || raw === '') return undefined;
  try {
    const parsed = JSON.parse(raw);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined;
  } catch { return undefined; }
}

function jsonString(source, key) {
  const value = source?.[key];
  return typeof value === 'string' ? value : '';
}

/**
 * 昵称乱码修复：上游返回的 ScreenName 可能是 UTF-8 被按 latin1 解过的形态。
 * 只在「修复后确实更像中文」时才替换，避免把本来正常的昵称改坏。
 */
export function fixNicknameMojibake(raw, uid) {
  const text = typeof raw === 'string' ? raw : '';
  if (text === '') return '';
  if (!/[\u00c0-\u00ff]/.test(text)) return text; // 没有 latin1 高位字符，不处理
  try {
    const repaired = Buffer.from(text, 'latin1').toString('utf8');
    if (repaired.includes('\uFFFD')) return text; // 修复失败，保留原值
    return repaired;
  } catch { return text; }
}

/**
 * 解析回调（带回失败原因）。
 * @returns {{ ok: true, info } | { ok: false, reason, authCodeFlow }}
 */
export function parseCallbackDetailed(rawUrl) {
  let query;
  try {
    query = new URL(rawUrl.startsWith('http') ? rawUrl : `http://127.0.0.1${rawUrl}`).searchParams;
  } catch {
    return { ok: false, reason: '回调 URL 无法解析', authCodeFlow: false };
  }

  const userInfo = parseJsonParam(query.get('userInfo'));
  const userJwt = parseJsonParam(query.get('userJwt'));

  let refreshToken = query.get('refreshToken') ?? '';
  const uid = jsonString(userInfo, 'UserID');
  const nicknameRaw = jsonString(userInfo, 'ScreenName');
  const enterpriseId = jsonString(userInfo, 'TenantID');
  const phone = jsonString(userInfo, 'Phone') || jsonString(userInfo, 'Mobile');
  const email = jsonString(userInfo, 'Email');

  const jwtToken = jsonString(userJwt, 'Token');
  const jwtRefresh = jsonString(userJwt, 'RefreshToken');
  if (refreshToken.length === 0) refreshToken = jwtRefresh;

  // PKCE 形态探测：逐个来源取第一个非空值（不能用 ?? 串，jsonString 返回空串会短路）。
  const authCodeInfo = parseJsonParam(query.get('authCodeInfo'));
  const authCode = [
    query.get('code') ?? '',
    query.get('authCode') ?? '',
    jsonString(authCodeInfo, 'code'),
    jsonString(authCodeInfo, 'authCode'),
    query.get('authCodeInfo') ?? '',
  ].map(value => value.trim()).find(value => value.length > 0) ?? '';

  const info = {
    refreshToken,
    accessToken: refreshToken.length === 0 ? jwtToken : '',
    uid,
    nickname: fixNicknameMojibake(nicknameRaw, uid),
    enterpriseId,
    ...(phone === '' ? {} : { phone }),
    ...(email === '' ? {} : { email }),
    ...(authCode === '' ? {} : { authCode }),
  };

  if (info.refreshToken.length === 0 && info.accessToken.length === 0) {
    if (authCode.length > 0) {
      // 合法回调，只是走了尚未支持的 PKCE 分支——必须如实说明，不能报「无效」。
      return { ok: false, reason: '上游走了 PKCE 授权流程（回调只带 code），本实现暂不支持', authCodeFlow: true };
    }
    return { ok: false, reason: '回调既没有 token 也没有 code', authCodeFlow: false };
  }
  return { ok: true, info };
}

export function parseCallback(rawUrl) {
  const result = parseCallbackDetailed(rawUrl);
  return result.ok ? result.info : undefined;
}

/** 启动本机回调服务器：优先 18080，被占用时退到临时端口。 */
export function startCallbackServer({ preferredPort = TRAE_CALLBACK_PORT, host = '127.0.0.1', responseHtml } = {}) {
  return new Promise(resolve => {
    const listeners = new Set();
    const server = http.createServer((req, res) => {
      const url = req.url ?? '/';
      if (!url.startsWith('/authorize')) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('not found');
        return;
      }
      for (const listener of listeners) listener(url);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(responseHtml ?? '<!doctype html><meta charset="utf-8"><title>授权完成</title><p>授权已完成，可以关闭这个页面，回到 DSH 查看结果。</p>');
    });

    const onError = error => {
      if ((error.code === 'EADDRINUSE' || error.code === 'EACCES') && preferredPort !== 0) {
        // 首选端口被占：换临时端口，而不是让整条授权流程失败。
        server.removeListener('error', onError);
        server.listen(0, host, () => finish());
        return;
      }
      resolve({ error });
    };
    const finish = () => {
      const address = server.address();
      resolve({
        server,
        port: address.port,
        callbackUrl: `http://${host}:${address.port}/authorize`,
        waitForCallback: () => new Promise((done, fail) => {
          listeners.add(url => {
            const parsed = parseCallbackDetailed(url);
            listeners.clear();
            if (parsed.ok) done(parsed.info);
            else fail(Object.assign(new Error(parsed.reason), { code: parsed.authCodeFlow ? 'TRAE_PKCE_UNSUPPORTED' : 'TRAE_CALLBACK_INVALID' }));
          });
        }),
        close: () => new Promise(done => {
          listeners.clear();
          try { server.close(() => done()); } catch { done(); }
        }),
      });
    };
    server.once('error', onError);
    server.listen(preferredPort, host, finish);
  });
}

/** 用回调解出的 refreshToken 换 access token。 */
export async function exchangeToken({ refreshToken, info, machineId, deviceId, fetcher = fetch, product = TRAE_PRODUCT, signal, timeoutMs = TRAE_REQUEST_TIMEOUT_MS }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('exchange timeout')), timeoutMs);
  try {
    const response = await fetcher(`${product.oauthHost}${EXCHANGE_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', 'user-agent': product.userAgent },
      // 请求体与响应体都是 PascalCase（OFM 同款，实测过）：ClientID/RefreshToken/
      // ClientSecret="-"/UserID。snake_case 会被端点以 HTTP 400 拒掉。
      body: JSON.stringify({
        ClientID: product.clientId,
        RefreshToken: refreshToken,
        ClientSecret: '-',
        UserID: '',
      }),
      signal: signal === undefined ? controller.signal : AbortSignal.any([controller.signal, signal]),
    });
    if (!response.ok) {
      return { error: Object.assign(new Error(`token 交换失败（HTTP ${response.status}）`), { code: 'TRAE_EXCHANGE_FAILED' }) };
    }
    const body = await response.json().catch(() => null);
    // 响应形如 { Result: { Token, RefreshToken, ... } }（OFM 同款解析，兼容小写变体）。
    const result = body?.Result ?? body?.result ?? body?.data ?? body;
    const accessToken = result?.Token ?? result?.token ?? result?.accessToken ?? result?.access_token ?? '';
    if (typeof accessToken !== 'string' || accessToken === '') {
      return { error: Object.assign(new Error('token 交换没有返回 access_token'), { code: 'TRAE_EXCHANGE_EMPTY' }) };
    }
    return {
      accessToken,
      refreshToken: result?.RefreshToken ?? result?.refreshToken ?? result?.refresh_token ?? refreshToken,
      tokenExpireAt: Number(result?.TokenExpireAt ?? result?.token_expire_at ?? result?.expires_at ?? 0) || 0,
      tokenExpireDuration: Number(result?.TokenExpireDuration ?? result?.token_expire_duration ?? result?.expires_in ?? 0) || 0,
    };
  } catch (error) {
    return { error: Object.assign(new Error(`token 交换失败：${error?.message ?? error}`), { code: 'TRAE_EXCHANGE_TRANSPORT' }) };
  } finally { clearTimeout(timer); }
}

/** JWT 的 exp（秒）→ 毫秒；解析不出返回 undefined，不猜。 */
export function jwtExpiresAtMs(token) {
  if (typeof token !== 'string') return undefined;
  const parts = token.split('.');
  if (parts.length !== 3) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return typeof payload?.exp === 'number' ? payload.exp * 1000 : undefined;
  } catch { return undefined; }
}

/** 组装凭据（字段名沿用客户端读的形状）。 */
export function buildCredential({ exchange, info, machineId, deviceId, now = Date.now() }) {
  let expiresAt = '';
  if (exchange.tokenExpireAt > 1e12) expiresAt = String(exchange.tokenExpireAt);
  else if (exchange.tokenExpireAt > 0) expiresAt = String(exchange.tokenExpireAt * 1000);
  else if (exchange.tokenExpireDuration > 0) expiresAt = String(now + exchange.tokenExpireDuration * 1000);
  else {
    const exp = jwtExpiresAtMs(exchange.accessToken);
    expiresAt = exp === undefined ? '' : String(exp);
  }
  return {
    access_token: exchange.accessToken,
    refresh_token: exchange.refreshToken,
    expires_at: expiresAt,
    uid: info.uid,
    nickname: info.nickname,
    ...(info.phone ? { phone: info.phone } : {}),
    ...(info.email ? { email: info.email } : {}),
    machine_id: machineId,
    device_id: deviceId,
    enterprise_id: info.enterpriseId,
  };
}

/**
 * TRAE 渠道实现（供 registerChannelImplementation 使用）。
 * 流程：起本机回调服务器 → 返回登录 URL → 等回调 → 换 token → 产出凭据。
 */
export function createTraeChannelImplementation({
  fetcher = fetch,
  preferredPort = TRAE_CALLBACK_PORT,
  timeoutMs = TRAE_LOGIN_TIMEOUT_MS,
  signal,
} = {}) {
  return {
    product: TRAE_PRODUCT,
    getBalance: ({ credential, signal } = {}) => fetchTraeCreditBalance(credential, TRAE_PRODUCT, { fetcher, signal }),
    async startLogin({ signal: outerSignal } = {}) {
      const machineId = crypto.randomUUID();
      const deviceId = crypto.randomUUID();
      const callback = await startCallbackServer({ preferredPort });
      if (callback.error) {
        throw Object.assign(new Error(`本机回调端口无法监听：${callback.error.message ?? callback.error}`), { code: 'TRAE_CALLBACK_UNAVAILABLE' });
      }
      const loginUrl = buildLoginUrl({ machineId, deviceId, callbackUrl: callback.callbackUrl });
      const controller = new AbortController();
      const combined = outerSignal === undefined ? controller.signal : AbortSignal.any([controller.signal, outerSignal]);

      let timer;
      // dispose / 外部取消都必须让 wait 立刻落定并清掉定时器——否则 10 分钟的超时
      // 定时器会一直挂着，既泄漏又让进程无法退出（本机实测到过）。
      let cancelWait;
      const cancelled = new Promise((_, reject) => {
        cancelWait = reason => reject(Object.assign(new Error(reason), { code: 'TRAE_LOGIN_CANCELLED' }));
      });
      cancelled.catch(() => {});
      const onAbort = () => cancelWait?.('授权已取消');
      combined.addEventListener('abort', onAbort, { once: true });

      const wait = (async () => {
        try {
          const info = await Promise.race([
            callback.waitForCallback(),
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(Object.assign(new Error('授权等待超时'), { code: 'TRAE_LOGIN_TIMEOUT' })), timeoutMs);
            }),
            cancelled,
          ]);
          const exchanged = await exchangeToken({
            refreshToken: info.refreshToken, info, machineId, deviceId, fetcher, signal: combined,
          });
          if (exchanged.error) throw exchanged.error;
          const credential = buildCredential({ exchange: exchanged, info, machineId, deviceId });
          return {
            credential: JSON.stringify(credential),
            externalId: info.uid || machineId,
            label: info.nickname || info.phone || info.email || TRAE_PRODUCT.displayName,
            expiresAt: Number(credential.expires_at) || 0,
            refreshable: typeof credential.refresh_token === 'string' && credential.refresh_token.length > 0,
            machineId,
            credentialRefHint: 'TRAE_ACCESS_TOKEN',
          };
        } finally {
          clearTimeout(timer);
          combined.removeEventListener('abort', onAbort);
          await callback.close();
        }
      })();
      wait.catch(() => {});

      return {
        method: 'loopback',
        loginUrl,
        // 端口可能因占用而顺延，UI 必须显示实际值，否则用户无法判断回调去了哪。
        callbackPort: callback.port,
        callbackUrl: callback.callbackUrl,
        wait,
        dispose: () => {
          // 先让 wait 落定（清定时器、关端口），再 abort 传播给上游请求。
          cancelWait?.('授权已取消');
          controller.abort(new Error('flow disposed'));
          void callback.close();
        },
      };
    },
  };
}
