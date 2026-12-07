// 渠道实现登记。
//
// 插件加载时调用 `registerBuiltinChannels()`，把已接入协议的渠道挂进 registry；
// 未在此列出的渠道会保持 `implemented: false`，管理接口如实拒绝登录，
// 不会伪造成功。
//
// 当前已接入：Qoder 中国版（qodercn）、Qoder 国际版（qoder）——两者共用同一份
// 设备码协议实现，只在产品参数（base URL / clientId）上不同。
// 待接入：TRAE（本机回调，P1-3）。

import { registerChannelImplementation, getChannel } from './registry.js';
import { createQoderChannelImplementation } from './qoder.js';
import { createTraeChannelImplementation } from './trae.js';

/** 已注册过的渠道 id，避免热重载时重复登记。 */
const registered = new Set();

/**
 * 登记内置渠道。
 * @param options.fetcher 供测试注入的 fetch
 * @param options.qoder 覆盖 Qoder 协议的时间参数（测试用）
 * @returns 实际登记的渠道 id 列表
 */
export function registerBuiltinChannels({ fetcher, qoder = {}, trae = {} } = {}) {
  const ids = [];
  for (const productId of ['qodercn', 'qoder']) {
    if (registered.has(productId)) continue;
    if (getChannel(productId) === undefined) continue;
    registerChannelImplementation(productId, createQoderChannelImplementation(productId, {
      ...(fetcher === undefined ? {} : { fetcher }),
      ...qoder,
    }));
    registered.add(productId);
    ids.push(productId);
  }
  if (!registered.has('trae') && getChannel('trae') !== undefined) {
    registerChannelImplementation('trae', createTraeChannelImplementation({
      ...(fetcher === undefined ? {} : { fetcher }),
      ...trae,
    }));
    registered.add('trae');
    ids.push('trae');
  }
  return ids;
}

/** 仅供测试：清空登记状态，让同一进程内的多次初始化互不影响。 */
export function __resetRegisteredChannels() {
  registered.clear();
}
