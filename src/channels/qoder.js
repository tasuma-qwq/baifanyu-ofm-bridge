// Qoder 设备码授权（PKCE + 轮询），含国际版与中国版两套产品参数。
//
// 来源：`Ebony-Vinyl/dsh-our-free-model` 固定提交 `9aa8412` 的
// `vendor/channel-pack/src/qoder.ts`、`qoder-oauth.ts`、`qoder-product.ts`（MIT）。
// 本文件是**本地重写**，不是逐行复制：只保留协议常量、PKCE、URL 构造、token 解析与
// 轮询语义，不搬该项目的账号池/调度/加密推理端点。上游对同一事实的说明保留在注释里，
// 便于将来对照。修改记录见 docs/白饭鱼P1-2实施记录-20261112.md。
//
// 协议要点（逐条来自上游实测注释，不是推测）：
//   - 授权页在 authBase 的 `/device/selectAccounts`，带 PKCE challenge；
//   - 轮询在 openApiBase 的 `/api/v1/deviceToken/poll`，带 verifier；
//   - **404 表示「用户尚未完成授权」，必须继续轮询**——该端点对不存在的路径回 401，
//     说明它存在且被网关豁免认证，404 是业务层的「会话未就绪」；
//   - 其它非 2xx 立即报错（那是服务端异常，不是「继续等用户」）；
//   - 网络失败容忍连续 5 次；
//   - 两个产品的 clientId **完全不同**：用错的表现是「授权页 302 正常、点击授权后
//     报参数无效」，所以不能靠探测入口判断，只能真实登录闭环验证。

import crypto from 'node:crypto';

export const QODER_LOGIN_TIMEOUT_MS = 300_000;
export const QODER_POLL_INTERVAL_MS = 1_000;
export const QODER_POLL_MAX_FAILURES = 5;
export const QODER_REQUEST_TIMEOUT_MS = 30_000;

const DEVICE_SELECT_PATH = '/device/selectAccounts';
const POLL_PATH = '/api/v1/deviceToken/poll';
const REFRESH_PATH = '/api/v1/deviceToken/refresh';
const USAGE_PATH = '/sash/api/v2/me/usage';
const CREDITS_TIMEOUT_MS = 15_000;

/** PKCE 允许的字符集（RFC 7636 的 unreserved）。 */
const PKCE_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~';

/**
 * 产品参数。CN 与国际版只在 base URL 和 clientId 上不同——
 * **不要**把两者合并成一套默认值，那会导致「授权页正常、点授权报参数无效」。
 */
export const QODER_PRODUCTS = Object.freeze({
  qoder: Object.freeze({
    id: 'qoder',
    displayName: 'Qoder',
    authBase: 'https://qoder.com',
    openApiBase: 'https://openapi.qoder.sh',
    clientId: 'e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb',
    sashClientType: '10',
    credentialRefPrefix: 'QODER',
  }),
  qodercn: Object.freeze({
    id: 'qodercn',
    displayName: 'Qoder 中国版',
    authBase: 'https://qoder.cn',
    openApiBase: 'https://openapi.qoder.com.cn',
    clientId: '732aef47-9cf2-46a2-95fe-4cebb5d0d1fa',
    sashClientType: '10',
    credentialRefPrefix: 'QODERCN',
  }),
});

export function getQoderProduct(id) {
  const product = QODER_PRODUCTS[id];
  if (product === undefined) throw new Error(`未知 Qoder 产品：${id}`);
  return product;
}

/** PKCE S256：43–128 字符的 verifier，challenge 为 base64url(sha256(verifier))。 */
export function createPkce(random = crypto.randomBytes) {
  const length = 43 + Math.floor(86 * Math.random());
  const bytes = random(length);
  let verifier = '';
  for (let i = 0; i < length; i += 1) verifier += PKCE_ALPHABET[bytes[i] % PKCE_ALPHABET.length];
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export function createDeviceSession({ machineId } = {}) {
  return {
    pkce: createPkce(),
    nonce: crypto.randomUUID(),
    machineId: machineId ?? crypto.randomUUID(),
  };
}

export function buildAuthUrl(session, product) {
  const query = new URLSearchParams({
    challenge: session.pkce.challenge,
    challenge_method: 'S256',
    nonce: session.nonce,
    machine_id: session.machineId,
    client_id: product.clientId,
  });
  return `${product.authBase}${DEVICE_SELECT_PATH}?${query.toString()}`;
}

export function buildPollUrl(session, product) {
  const query = new URLSearchParams({
    nonce: session.nonce,
    verifier: session.pkce.verifier,
    challenge_method: 'S256',
  });
  return `${product.openApiBase}${POLL_PATH}?${query.toString()}`;
}

export function buildRefreshUrl() {
  // 刷新走 openApiBase，由调用方拼。
  return REFRESH_PATH;
}

function readString(source, keys) {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return undefined;
}

function readTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  if (typeof value === 'string' && value !== '') {
    const asNumber = Number(value);
    if (Number.isFinite(asNumber) && asNumber > 0) return asNumber;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

/** 解析轮询返回的 token 载荷；形状不认识时返回空 accessToken，由调用方判失败。 */
export function parseTokenPayload(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return { accessToken: '' };
  const accessToken = readString(value, ['token', 'device_token', 'access_token']) ?? '';
  const refreshToken = readString(value, ['refresh_token', 'refreshToken']);
  const expiresAt = readTimestamp(value.expires_at ?? value.expiresAt);
  const refreshTokenExpiresAt = readTimestamp(value.refresh_token_expires_at ?? value.refreshTokenExpiresAt);
  const uid = readString(value, ['user_id', 'userId']);
  const userName = readString(value, ['user_name', 'userName']);
  return {
    accessToken,
    ...(refreshToken === undefined ? {} : { refreshToken }),
    ...(expiresAt === undefined ? {} : { expiresAt }),
    ...(refreshTokenExpiresAt === undefined ? {} : { refreshTokenExpiresAt }),
    ...(uid === undefined ? {} : { uid }),
    ...(userName === undefined ? {} : { userName }),
  };
}

/**
 * 组装凭据对象（将被序列化后交给宿主 credentials 保存）。
 * 字段名沿用上游客户端读的形状，换成自己的命名会让下游适配器读不到。
 */
export function buildCredential(payload, { machineId, nickname } = {}) {
  const name = typeof nickname === 'string' && nickname.length > 0 ? nickname : payload.userName;
  return {
    security_oauth_token: payload.accessToken,
    access_token: payload.accessToken,
    ...(payload.refreshToken === undefined ? {} : { refresh_token: payload.refreshToken }),
    ...(payload.expiresAt === undefined ? {} : { expire_time: payload.expiresAt }),
    ...(payload.refreshTokenExpiresAt === undefined ? {} : { refresh_token_expire_time: payload.refreshTokenExpiresAt }),
    machine_id: machineId,
    ...(payload.uid === undefined ? {} : { uid: payload.uid }),
    ...(name === undefined || name.length === 0 ? {} : { nickname: name }),
  };
}

export function isRefreshable(credential) {
  return typeof credential?.refresh_token === 'string' && credential.refresh_token.length > 0;
}

export function credentialExpiresAt(credential) {
  return typeof credential?.expire_time === 'number' ? credential.expire_time : 0;
}

function numberField(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function qoderBearerToken(credential) {
  return typeof credential?.security_oauth_token === 'string' && credential.security_oauth_token !== ''
    ? credential.security_oauth_token
    : typeof credential?.access_token === 'string' ? credential.access_token : '';
}

/**
 * 查询 Qoder 账号积分。协议与 OFM `credits.balances` 同源，但只接收白饭鱼
 * 自己解析出的 credential，不读取 OFM 账号池。
 */
export async function fetchQoderCreditBalance(credential, product, { fetcher = fetch, signal } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('Qoder credits timeout')), CREDITS_TIMEOUT_MS);
  try {
    const response = await fetcher(`${product.openApiBase}${USAGE_PATH}`, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${qoderBearerToken(credential)}`,
        'Cosy-ClientType': product.sashClientType ?? '10',
        'User-Agent': 'Qoder',
      },
      signal: signal === undefined ? controller.signal : AbortSignal.any([controller.signal, signal]),
    });
    if (!response.ok) return { balance: null, error: `积分查询失败（HTTP ${response.status}）` };
    const body = await response.json().catch(() => null);
    if (body === null || typeof body !== 'object' || Array.isArray(body)) return { balance: null, error: '积分响应不是 JSON 对象' };
    if (body.displayMode === 'enterprise') return { balance: null, error: '企业账号积分不适用当前查询' };
    const usage = body.qoderUsage;
    if (usage === null || typeof usage !== 'object' || Array.isArray(usage)) return { balance: null, error: '积分响应缺少 qoderUsage' };
    const packages = [];
    const addPackage = (name, raw, expiresAt = '') => {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return;
      const total = Math.max(0, numberField(raw.total) ?? 0);
      const used = Math.max(0, numberField(raw.used) ?? 0);
      const remaining = Math.max(0, numberField(raw.remaining) ?? (total - used));
      if (total === 0 && used === 0 && remaining === 0) return;
      const expiry = typeof expiresAt === 'string' && expiresAt !== '' ? Date.parse(expiresAt.replace(' ', 'T')) : NaN;
      packages.push({ name, unit: typeof raw.unit === 'string' && raw.unit !== '' ? raw.unit : 'credits', remaining, total, used, active: true, cycleStartTime: '', cycleEndTime: '', expiredTime: '', ...(Number.isFinite(expiry) ? { deductionEndTime: expiry } : {}) });
    };
    addPackage('套餐额度', usage.userQuota);
    addPackage('资源包', usage.addOnQuota);
    if (Array.isArray(usage.dedicatedResourcePackages)) {
      for (const item of usage.dedicatedResourcePackages) addPackage(item?.name ?? item?.id ?? '专用资源包', item, item?.expiresAt ?? item?.expires_at ?? '');
    }
    if (packages.length === 0) return { balance: null, error: '积分响应没有可用额度包' };
    return { balance: { total: packages.reduce((sum, item) => sum + item.remaining, 0), packages, expiredTotal: 0 } };
  } catch (error) {
    if (signal?.aborted) return { balance: null, error: '积分查询已取消' };
    return { balance: null, error: `积分查询网络失败：${error?.message ?? error}` };
  } finally { clearTimeout(timer); }
}

export class QoderLoginError extends Error {
  constructor(message, { code = 'QODER_LOGIN_FAILED', retryable = false } = {}) {
    super(message);
    this.name = 'QoderLoginError';
    this.code = code;
    this.retryable = retryable;
  }
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) { reject(new QoderLoginError('登录已取消', { code: 'CANCELLED' })); return; }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(new QoderLoginError('登录已取消', { code: 'CANCELLED' })); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * 轮询设备码直到拿到 token。
 *
 * 语义（与上游一致，逐条有实测依据）：
 *   404 → 用户还没授权，继续；
 *   其它非 2xx → 服务端异常，立即失败；
 *   2xx 但没有 token → 继续；
 *   连续网络失败达上限 → 失败；
 *   总超时 → 失败；signal abort → 取消。
 */
export async function pollDeviceToken(session, options = {}) {
  const {
    product,
    fetcher = fetch,
    signal,
    timeoutMs = QODER_LOGIN_TIMEOUT_MS,
    pollIntervalMs = QODER_POLL_INTERVAL_MS,
    maxFailures = QODER_POLL_MAX_FAILURES,
    now = () => Date.now(),
    requestTimeoutMs = QODER_REQUEST_TIMEOUT_MS,
  } = options;
  const pollUrl = buildPollUrl(session, product);
  const deadline = now() + timeoutMs;
  let failures = 0;
  let polls = 0;

  while (now() < deadline) {
    if (signal?.aborted === true) throw new QoderLoginError('登录已取消', { code: 'CANCELLED' });
    polls += 1;
    const requestController = new AbortController();
    const requestTimer = setTimeout(() => requestController.abort(new Error('request timeout')), requestTimeoutMs);
    try {
      const response = await fetcher(pollUrl, {
        method: 'GET',
        headers: { accept: 'application/json' },
        signal: signal === undefined ? requestController.signal : AbortSignal.any([requestController.signal, signal]),
      });
      failures = 0;
      if (response.status === 404) {
        // 用户尚未完成授权：这是正常中间态，不是错误。
        await sleep(pollIntervalMs, signal);
        continue;
      }
      if (!response.ok) {
        throw new QoderLoginError(`登录服务返回异常（HTTP ${response.status}）`, { code: 'QODER_SERVER_ERROR' });
      }
      const payload = parseTokenPayload(await response.json().catch(() => null));
      if (payload.accessToken.length > 0) return { ...payload, polls };
      await sleep(pollIntervalMs, signal);
    } catch (error) {
      if (signal?.aborted === true) throw new QoderLoginError('登录已取消', { code: 'CANCELLED' });
      // 自己抛的确定性错误直接冒泡，不当作网络抖动重试。
      if (error instanceof QoderLoginError && error.code === 'QODER_SERVER_ERROR') throw error;
      failures += 1;
      if (failures >= maxFailures) {
        throw new QoderLoginError(
          `无法连接 Qoder 登录服务（连续 ${failures} 次失败）：${error?.message ?? error}`,
          { code: 'QODER_UNREACHABLE', retryable: true },
        );
      }
      await sleep(pollIntervalMs, signal);
    } finally {
      clearTimeout(requestTimer);
    }
  }
  throw new QoderLoginError('登录等待已超时，请重新发起登录', { code: 'QODER_LOGIN_TIMEOUT' });
}

/**
 * 生成渠道实现，供 `registerChannelImplementation('qodercn', ...)` 使用。
 *
 * `startLogin` 立即返回授权 URL 与 wait Promise，不阻塞 HTTP 请求；
 * `dispose` 中止轮询并释放定时器。
 */
export function createQoderChannelImplementation(productId, {
  fetcher = fetch,
  timeoutMs = QODER_LOGIN_TIMEOUT_MS,
  pollIntervalMs = QODER_POLL_INTERVAL_MS,
  now = () => Date.now(),
} = {}) {
  const product = getQoderProduct(productId);
  return {
    product,
    getBalance: ({ credential, signal } = {}) => fetchQoderCreditBalance(credential, product, { fetcher, signal }),
    async startLogin({ signal } = {}) {
      const session = createDeviceSession();
      const loginUrl = buildAuthUrl(session, product);
      const controller = new AbortController();
      const combined = signal === undefined ? controller.signal : AbortSignal.any([controller.signal, signal]);

      const wait = (async () => {
        const payload = await pollDeviceToken(session, { product, fetcher, signal: combined, timeoutMs, pollIntervalMs, now });
        const credential = buildCredential(payload, { machineId: session.machineId });
        return {
          // 交给状态机的就是「凭据 JSON」——落盘由宿主 credentials 负责。
          credential: JSON.stringify(credential),
          externalId: payload.uid ?? session.machineId,
          label: payload.userName ?? product.displayName,
          expiresAt: credentialExpiresAt(credential),
          refreshable: isRefreshable(credential),
          machineId: session.machineId,
          // 凭据引用名由调用方在提交时生成；这里只给建议前缀。
          credentialRefHint: `${product.credentialRefPrefix}_ACCESS_TOKEN`,
        };
      })();
      // 这个 Promise 要过一会儿才被消费，先挂空处理器避免未处理拒绝告警。
      wait.catch(() => {});

      return {
        method: 'device',
        loginUrl,
        wait,
        dispose: () => { controller.abort(new Error('flow disposed')); },
      };
    },
  };
}
