// 渠道能力注册表。
//
// 每个渠道声明「用户怎么登录、能不能在远程 Web 用、有哪些模型」——UI 按能力生成
// 流程，而不是对所有渠道都假装有浏览器一键登录（plan §2）。
//
// 这里只是声明，不含协议实现；真正发起授权的函数由 channels/<id>.js 提供并在
// 接入后注册。未注册实现时，管理接口如实返回「该渠道尚未接入」，不伪造登录成功。

/** 登录方式：决定 UI 流程与远程适用性。 */
export const LOGIN_METHOD = Object.freeze({
  /** 设备码：浏览器打开授权页，服务器轮询。远程 Web 可用。 */
  DEVICE: 'device',
  /** 本机回调：授权后回调打到 127.0.0.1，要求浏览器与 DSH 同机。 */
  LOOPBACK: 'loopback',
  /** 直接填 API key。 */
  API_KEY: 'api-key',
});

/**
 * 渠道声明。
 *
 * @property remoteWeb 远程 Web（浏览器 ≠ DSH 所在机器）是否可行。
 *   设备码是；本机回调不是——回调会落在浏览器那台机器，服务器永远收不到，
 *   必须明确标为不支持，而不是让用户干等（plan §7）。
 */
const DESCRIPTORS = Object.freeze([
  {
    id: 'qodercn',
    displayName: 'Qoder 中国版',
    vendor: '阿里系',
    loginMethod: LOGIN_METHOD.DEVICE,
    remoteWeb: true,
    // 默认模型能力未知时不编造；接入后由模型发现填充。
    modelsKnown: false,
    note: '设备码授权，远程 Web 架构上可用（仍需实测当前产品与账号规则）。',
  },
  {
    id: 'qoder',
    displayName: 'Qoder',
    vendor: '阿里系',
    loginMethod: LOGIN_METHOD.DEVICE,
    remoteWeb: true,
    modelsKnown: false,
    experimental: true,
    // 2026-11-12 实测（只读，公共 DNS 8.8.8.8 交叉验证）：
    //   授权页 https://qoder.com/device/selectAccounts → 302 登录页（正常，与 CN 同形）；
    //   轮询 https://openapi.qoder.sh/api/v1/deviceToken/poll → 404 NotFound（端点存在）；
    //   但推理端点 api2-v2.qoder.sh → **NXDOMAIN，域名不存在**。
    // 即此前「经反代调用 502」的直接原因是推理主机已下线，而不是授权或适配问题。
    // 剩下的 api2.qoder.sh 仍解析，但它走加密协议（/v1/* 一律 404），不是公开 OpenAI 端点。
    blockedReason: '推理端点 api2-v2.qoder.sh 已不存在（NXDOMAIN），登录可走通但无法完成模型调用',
    next: '暂不纳入稳定试用范围；需要上游更新推理端点或改用加密协议后才能提供模型调用。',
    note: '与 CN 同族适配。502 已定位为推理域名失效，不是授权问题。',
  },
  {
    id: 'trae',
    displayName: 'TRAE',
    vendor: '字节',
    loginMethod: LOGIN_METHOD.LOOPBACK,
    remoteWeb: false,
    modelsKnown: false,
    note: '本机回调授权：浏览器与 DSH 必须同机，远程 Web 不支持。',
  },
]);

/** 已注册协议实现的渠道（接入后在此登记）。 */
const IMPLEMENTATIONS = new Map();

export function listChannels() {
  return DESCRIPTORS.map(descriptor => ({
    ...descriptor,
    implemented: IMPLEMENTATIONS.has(descriptor.id),
    supportedHere: true,
    // 稳定渠道 = 非实验性且没有已知阻断原因。UI 不应把实验渠道标成「可用」。
    stable: descriptor.experimental !== true && descriptor.blockedReason === undefined,
  }));
}

export function getChannel(id) {
  const descriptor = DESCRIPTORS.find(entry => entry.id === id);
  if (descriptor === undefined) return undefined;
  return { ...descriptor, implemented: IMPLEMENTATIONS.has(descriptor.id) };
}

/**
 * 渠道是否可进入稳定试用范围。
 * `experimental` 的渠道可以登录，但不作为「模型可用」的承诺——UI 必须显示 blockedReason。
 */
export function isStableChannel(id) {
  const channel = getChannel(id);
  return channel !== undefined && channel.experimental !== true && channel.blockedReason === undefined;
}

/**
 * 登记一个渠道的协议实现。
 * 实现需提供 `startLogin({ owner, signal })` → { method, loginUrl, userCode, wait, dispose }。
 */
export function registerChannelImplementation(id, implementation) {
  if (getChannel(id) === undefined) throw new Error(`未知渠道：${id}`);
  if (typeof implementation?.startLogin !== 'function') throw new Error(`渠道 ${id} 的实现缺少 startLogin`);
  IMPLEMENTATIONS.set(id, implementation);
}

export function getChannelImplementation(id) {
  return IMPLEMENTATIONS.get(id);
}

/**
 * 这个渠道在当前环境下能不能走登录流程。
 * 返回 null 表示可以；否则返回 { reason, next } 供 UI 直接展示。
 */
export function loginBlockedReason({ channelId, remoteWeb }) {
  const channel = getChannel(channelId);
  if (channel === undefined) return { reason: `未知渠道 ${channelId}`, next: '从支持的渠道里选择。' };
  if (!channel.implemented) {
    return { reason: `${channel.displayName} 的登录尚未接入本版本`, next: '当前可先用兼容模式（OFM 目标）或等待该渠道接入。' };
  }
  if (remoteWeb === true && channel.remoteWeb !== true) {
    return {
      reason: `${channel.displayName} 使用本机回调授权，浏览器和 DSH 不在同一台机器时收不到回调`,
      next: '在 DSH 所在的机器上打开设置页完成授权，或改用支持设备码的渠道。',
    };
  }
  return null;
}
