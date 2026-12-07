// 白饭鱼登录流程状态机。
//
// 目标（plan §5.2 / §9 R2）：
//   1. 发起授权**立即**返回 flowId、授权方式、URL/用户码与过期时间，不阻塞 HTTP；
//   2. 前端可观察 pending / succeeded / failed / expired / cancelled；
//   3. 取消必须真正停止后端轮询并释放资源，不是只隐藏弹窗；
//   4. 同一 flow 只允许提交一次——重复回调、取消后的迟到成功、刷新后的旧轮询
//      都不能重复保存账号；
//   5. 同一账号的并发刷新只跑一次（single-flight），轮换后的凭据原子更新。
//
// 本模块不碰网络也不碰宿主服务：渠道协议与凭据写入都由调用方注入，
// 这样状态机可以完全用假实现验证。

import crypto from 'node:crypto';

export const FLOW_STATE = Object.freeze({
  PENDING: 'pending',
  SUCCEEDED: 'succeeded',
  FAILED: 'failed',
  EXPIRED: 'expired',
  CANCELLED: 'cancelled',
});

/** 终态一旦写入就不再变化：迟到结果只能被丢弃，不能改写。 */
const TERMINAL = new Set([FLOW_STATE.SUCCEEDED, FLOW_STATE.FAILED, FLOW_STATE.EXPIRED, FLOW_STATE.CANCELLED]);

export function isTerminal(state) {
  return TERMINAL.has(state);
}

/** 对外暴露的 flow 视图：不含凭据、不含内部 controller。 */
export function publicFlow(flow) {
  return {
    flowId: flow.flowId,
    channel: flow.channel,
    state: flow.state,
    owner: flow.owner,
    method: flow.method,
    loginUrl: flow.loginUrl ?? null,
    userCode: flow.userCode ?? null,
    // 本机回调渠道把「浏览器该回哪里」也暴露出来：端口可能因占用顺延，
    // 用户需要看到真实地址才能判断回调为什么没到。
    callbackUrl: flow.callbackUrl ?? null,
    callbackPort: flow.callbackPort ?? null,
    expiresAt: flow.expiresAt,
    createdAt: flow.createdAt,
    ...(flow.error === undefined ? {} : { error: flow.error }),
    ...(flow.accountId === undefined ? {} : { accountId: flow.accountId }),
  };
}

/**
 * 创建登录流程管理器。
 *
 * @param options.ttlMs 流程默认有效期；过期后不再接受提交
 * @param options.now 时钟注入（测试用）
 * @param options.onSettled 流程落定时回调（成功/失败/过期/取消都触发一次）
 * @param options.maxFlows 同时保留的流程上限，防止无界增长
 */
export function createLoginFlowManager({
  ttlMs = 5 * 60 * 1000,
  now = () => Date.now(),
  onSettled,
  maxFlows = 32,
} = {}) {
  /** flowId → flow 记录 */
  const flows = new Map();

  const settle = (flow, state, extra = {}) => {
    if (isTerminal(flow.state)) return false;
    flow.state = state;
    Object.assign(flow, extra);
    flow.settledAt = now();
    // 释放渠道侧资源（轮询、回调端口、定时器）。
    try { if (typeof flow.dispose === 'function') flow.dispose(); } catch { /* 释放失败不影响状态 */ }
    flow.dispose = undefined;
    flow.controller?.abort(new Error(`flow ${state}`));
    try { onSettled?.(publicFlow(flow)); } catch { /* 观察者失败不改状态 */ }
    return true;
  };

  /** 清理最旧的终态流程，腾出名额。 */
  const evict = () => {
    if (flows.size < maxFlows) return;
    const finished = [...flows.values()].filter(flow => isTerminal(flow.state))
      .sort((a, b) => (a.settledAt ?? a.createdAt) - (b.settledAt ?? b.createdAt));
    for (const flow of finished) {
      if (flows.size < maxFlows) break;
      flows.delete(flow.flowId);
    }
  };

  return {
    /**
     * 发起一次授权。`begin` 由渠道提供，返回 { loginUrl, userCode, method, wait, dispose }：
     *   - `method`：`device` | `loopback` | `api-key`，决定 UI 用哪种流程；
     *   - `wait`：Promise，用户完成授权后 resolve 为 { credential, externalId, label, expiresAt, refreshable }；
     *   - `dispose`：取消时释放资源（停轮询、关回调端口）。
     * 这里立即返回 flowId 与授权信息，不等待 wait。
     */
    async start({ channel, owner, begin, ttl, accountId }) {
      evict();
      const started = await begin();
      const flowId = crypto.randomUUID();
      const createdAt = now();
      const controller = new AbortController();
      const flow = {
        flowId,
        channel,
        owner,
        // 关联的占位账号：凭据落地后由调用方把它从 connecting 转成 connected。
        accountId: accountId ?? undefined,
        state: FLOW_STATE.PENDING,
        method: started.method ?? 'device',
        loginUrl: started.loginUrl,
        userCode: started.userCode,
        callbackUrl: started.callbackUrl,
        callbackPort: started.callbackPort,
        createdAt,
        expiresAt: createdAt + (ttl ?? ttlMs),
        controller,
        dispose: started.dispose,
      };
      flows.set(flowId, flow);

      const expiryTimer = setTimeout(() => {
        settle(flow, FLOW_STATE.EXPIRED);
      }, flow.expiresAt - createdAt);
      flow.dispose = (() => {
        const inner = started.dispose;
        return () => {
          clearTimeout(expiryTimer);
          try { inner?.(); } catch { /* 资源已释放 */ }
        };
      })();

      // 后台等待渠道结果；不阻塞 start 的返回。
      Promise.resolve(started.wait)
        .then(result => {
          // 已经终态（取消/过期/重复提交）：丢弃迟到结果，不再写账号。
          if (isTerminal(flow.state)) return;
          // 只有「非空的可保存凭据」才算成功。空字符串、占位对象都不算——
          // plan §5.2 明确要求不能凭「有非空字符串」判定连接成功。
          const credential = result?.credential;
          if (typeof credential !== 'string' || credential.trim() === '') {
            settle(flow, FLOW_STATE.FAILED, { error: '渠道没有返回可保存的凭据' });
            return;
          }
          settle(flow, FLOW_STATE.SUCCEEDED, { result });
        })
        .catch(error => {
          if (isTerminal(flow.state)) return;
          settle(flow, FLOW_STATE.FAILED, { error: String(error?.message ?? error) });
        });

      // 返回值带 wait 原件：调用方（login/start 的后台衔接）需要等渠道结果，
      // publicFlow 是对外视图，不含 wait/dispose/controller。
      return { ...publicFlow(flow), wait: started.wait };
    },

    get(flowId, { owner } = {}) {
      const flow = flows.get(flowId);
      if (flow === undefined) return undefined;
      // 所有权检查：别的 profile / 别的页面拿不到这个 flow。
      if (owner !== undefined && flow.owner !== owner) return undefined;
      return publicFlow(flow);
    },

    /**
     * 取消：真正停掉后端轮询并释放资源，之后迟到的成功会被丢弃。
     * 幂等——重复取消返回 false。
     */
    cancel(flowId, { owner } = {}) {
      const flow = flows.get(flowId);
      if (flow === undefined) return false;
      if (owner !== undefined && flow.owner !== owner) return false;
      return settle(flow, FLOW_STATE.CANCELLED);
    },

    /**
     * 提交：把成功的 flow 落成账号。**同一 flow 只能成功一次**——
     * 重复回调、并发提交都只会有一个拿到 account。
     * @param options.commit 实际写入账号的函数，返回 { accountId }
     */
    async commit(flowId, { owner, commit } = {}) {
      const flow = flows.get(flowId);
      if (flow === undefined) return { ok: false, reason: 'flow-not-found' };
      if (owner !== undefined && flow.owner !== owner) return { ok: false, reason: 'flow-not-owned' };
      if (flow.committed === true) return { ok: false, reason: 'already-committed', accountId: flow.accountId };
      if (flow.state !== FLOW_STATE.SUCCEEDED) {
        return { ok: false, reason: `flow-${flow.state}` };
      }
      // 同步占位，防止并发 commit 双写。
      flow.committed = true;
      try {
        const written = await commit(flow);
        flow.accountId = written?.accountId;
        return { ok: true, accountId: flow.accountId };
      } catch (error) {
        flow.committed = false; // 提交失败允许重试
        return { ok: false, reason: 'commit-failed', error: String(error?.message ?? error) };
      }
    },

    /** 只读列表：用于诊断，不含凭据。 */
    list({ owner } = {}) {
      return [...flows.values()]
        .filter(flow => owner === undefined || flow.owner === owner)
        .map(publicFlow);
    },

    /** 释放全部流程（插件停用时调用）。 */
    disposeAll() {
      for (const flow of flows.values()) settle(flow, FLOW_STATE.CANCELLED);
      flows.clear();
    },
  };
}

/**
 * 单飞（single-flight）执行器：同一个 key 的并发调用共享一次执行。
 *
 * 用于账号 token 刷新——同账号并发刷新只跑一次，其余调用等同一个结果，
 * 避免轮换后的新 token 被后来的旧请求覆盖（plan §5.2）。
 */
export function createSingleFlight() {
  const inflight = new Map();
  return function run(key, task) {
    const existing = inflight.get(key);
    if (existing !== undefined) return existing;
    const promise = Promise.resolve()
      .then(task)
      .finally(() => { inflight.delete(key); });
    inflight.set(key, promise);
    return promise;
  };
}
