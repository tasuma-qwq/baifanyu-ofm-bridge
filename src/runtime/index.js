// 白饭鱼运行核心。
//
// 唯一职责：持有「账号 → 渠道 → 模型」的能力目录，并把一次模型请求派发到正确的
// 传输上。DSH 原生适配器与 HTTP 反代出口都调用它——**不经过本机 HTTP 回环**，
// 反代只是一层协议适配。
//
// 边界（plan §6）：
//   - 只登记白饭鱼自己的 provider 名 `baifanyu`，不抢 OFM 的 provider；
//   - 不拦截其它 provider，不全局改写用户选模；
//   - **禁止递归**：如果目标运输最终又指回白饭鱼自己，直接拒绝，不发起请求；
//   - 请求路径只读内存快照（账号目录、传输表），不做同步磁盘 I/O。

import crypto from 'node:crypto';
import { routeViews } from '../routing/store.js';
import { dispatchRoute } from '../routing/dispatch.js';
import { createTelemetry } from './telemetry.js';

export const RUNTIME_PROVIDER = 'baifanyu';

/**
 * 运行核心的模型 id 约定：`<channel>-<model>`，例如 `qodercn-dfmodel`。
 *
 * 网关类传输返回的模型名本身已带渠道前缀（`trae/deepseek-v4.1-flash`），
 * 这里先剥掉再拼，避免出现 `trae-trae-deepseek-v4.1-flash` 这种双重前缀。
 */
export function laneModelId(channel, model) {
  const raw = String(model ?? '');
  const prefix = `${channel}/`;
  const bare = raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
  return `${channel}-${bare.replace(/[^A-Za-z0-9._-]+/g, '-')}`;
}

/**
 * 创建运行核心。
 *
 * @param options.accounts 账号索引（`createAccountStore` 的实例）
 * @param options.transports 传输注册表（`createTransportRegistry`）
 * @param options.resolveTransport 决定某个渠道用哪个传输；缺省用 `defaultTransport`
 * @param options.defaultTransport 默认传输 id
 * @param options.now 时钟注入
 */
export function createRuntime({ accounts, transports, resolveTransport, defaultTransport, allowedChannels, routeStore, describeModel, now = () => Date.now(), refreshMs = 60_000 } = {}) {
  if (transports === undefined) throw new Error('runtime 需要传输注册表');
  const inFlight = new Set();
  const startedAt = now();
  const routeCursors = new Map();
  const routeAttempts = [];
  const telemetry = createTelemetry();

  // 网关类传输的模型清单缓存。
  //
  // 为什么必须缓存：宿主自己的渠道网关在列 /v1/models 时会枚举**所有** provider，
  // 其中就有白饭鱼；而白饭鱼的目录又去打那个网关 —— 于是 A 等 B、B 等 A，
  // 双方在 8 秒超时后一起失败（实测：/catalog 报「探测超时」，网关里 baifanyu=0）。
  // 所以模型清单只能读内存快照：请求路径绝不发起「会回到自己」的 HTTP。
  const listingCache = new Map(); // transportId → { ids, at, error }
  const listingInflight = new Map();
  let listingDepth = 0;

  const cachedListing = transportId => listingCache.get(transportId);

  async function gatewayListing(transport, { signal, force = false, ttlMs = 30_000, reentry = false } = {}) {
    const cached = cachedListing(transport.id);
    // 重入保护：宿主正在枚举我们时，直接用当前快照，绝不再次发起 HTTP。
    if (listingDepth > 0) return cached ?? { ids: [], at: 0, error: 'reentrant' };
    if (!force && cached !== undefined && now() - cached.at < ttlMs) return cached;
    if (listingInflight.has(transport.id)) return listingInflight.get(transport.id);
    listingDepth += 1;
    const task = (async () => {
      try {
        const listed = await transport.listModels({ signal });
        // 不把白饭鱼自己的条目当成渠道模型（否则会把自己当上游）。
        const ids = listed.available
          ? listed.models.filter(id => !String(id).startsWith(`${RUNTIME_PROVIDER}/`))
          : (cached?.ids ?? []);
        const metadata = {};
        if (describeModel && listed.available) await Promise.all(ids.filter(id => !allowedChannels || allowedChannels.includes(id.split('/')[0])).map(async id => {
          try { metadata[id] = await describeModel(id); } catch { /* unknown capability remains unknown */ }
        }));
        const value = { ids, metadata: listed.available ? metadata : cached?.metadata, at: now(), error: listed.available ? '' : listed.reason, retried: reentry };
        listingCache.set(transport.id, value);
        return value;
      } catch (error) {
        const value = { ids: cached?.ids ?? [], at: now(), error: String(error?.message ?? error) };
        listingCache.set(transport.id, value);
        return value;
      } finally {
        listingDepth -= 1;
        listingInflight.delete(transport.id);
      }
    })();
    listingInflight.set(transport.id, task);
    return task;
  }

  const primeAll = () => {
    for (const transport of transports.entries()) {
      if (!['ofm-compat', 'account-engine'].includes(transport.kind)) continue;
      void gatewayListing(transport, { force: true });
    }
  };
  /** 后台预热：避开宿主启动时正好在枚举我们的那段窗口。 */
  const primeDelay = refreshMs > 0 ? Math.min(5_000, refreshMs) : 0;
  const primeTimer = primeDelay > 0 ? setTimeout(primeAll, primeDelay) : undefined;
  primeTimer?.unref?.();
  const refreshTimer = refreshMs > 0 ? setInterval(primeAll, refreshMs) : undefined;
  refreshTimer?.unref?.();

  /** 可选渠道：已连接且已启用的账号所属渠道。 */
  const activeChannels = () => {
    const list = accounts?.list?.()?.accounts ?? [];
    return [...new Set(list
      .filter(account => account.enabled !== false && account.state !== 'needs-relogin' && account.state !== 'disabled')
      .map(account => account.channel))];
  };

  const transportFor = channel => {
    const id = resolveTransport?.(channel) ?? defaultTransport;
    if (id === undefined) throw Object.assign(new Error(`渠道 ${channel} 没有可用的传输`), { code: 'TRANSPORT_UNASSIGNED' });
    return transports.get(id);
  };

  const api = {
    provider: RUNTIME_PROVIDER,

    /**
     * 统一能力目录。
     *
     * 两个来源，同一张表：
     *   ① **渠道网关**（OpenAI 兼容端点，模型名形如 `provider/model`）——账号由网关
     *      自己管，所以不需要先在白饭鱼里登记账号就有模型可选用。这是当前唯一实测
     *      可用的推理路径（直接打渠道自己的公开端点并不存在）。
     *   ② **白饭鱼自有账号所属渠道**——将来渠道原生协议接入后，这里走它自己的传输。
     *
     * 局部失败（某个来源拿不到清单）**不让其它渠道从目录里消失**，失败单独记录
     * （plan §3 缺口 1 的同一条原则）。
     */
    async catalog({ signal } = {}) {
      const entries = [];
      const failures = [];
      const channels = new Set();
      const seen = new Set();

      const push = (channel, model, transportId, metadata = {}) => {
        if (allowedChannels && !allowedChannels.includes(channel)) return;
        const id = laneModelId(channel, model);
        if (seen.has(id)) return;
        seen.add(id);
        channels.add(channel);
        // 网关返回的模型名已带 `channel/` 前缀，展示名只用裸模型名。
        const bare = model.startsWith(`${channel}/`) ? model.slice(channel.length + 1) : model;
        entries.push({ provider: RUNTIME_PROVIDER, id, name: metadata.name ?? `${channel} / ${bare}`, channel, model, transport: transportId,
          ...(metadata.reasoning ? { reasoning: metadata.reasoning } : {}),
          ...(metadata.contextWindow > 0 ? { contextWindow: metadata.contextWindow } : {}),
          ...(metadata.maxOutput > 0 ? { maxOutput: metadata.maxOutput } : {}),
          ...(typeof metadata.vision === 'boolean' ? { vision: metadata.vision } : {}) });
      };

      for (const transport of transports.entries()) {
        if (!['ofm-compat', 'account-engine'].includes(transport.kind)) continue;
        let listing = await gatewayListing(transport, { signal });
        // 宿主渠道注册是渐进的（启动后陆续 provide）：快照为空时视为未就绪，
        // 强制再拉一次（短间隔防抖，不给网关加压）。
        if (listing.ids.length === 0 && !listing.retried) {
          // 空清单不可信（宿主渠道渐进注册），立刻重拉一次；重拉结果仍空才如实呈现。
          listing = await gatewayListing(transport, { signal, force: true, reentry: true });
        }
        // 有旧快照时把失败降级为「陈旧」提示，不让整个目录变空。
        if (listing.error !== '' && listing.ids.length === 0) { failures.push({ transport: transport.id, reason: listing.error }); continue; }
        if (listing.error !== '') failures.push({ transport: transport.id, reason: listing.error, stale: true });
        for (const model of listing.ids) {
          const slash = model.indexOf('/');
          // 没有 `provider/` 前缀的条目不猜归属，跳过。
          if (slash <= 0) continue;
          push(model.slice(0, slash), model, transport.id, listing.metadata?.[model]);
        }
      }

      for (const channel of activeChannels()) {
        let transport;
        try { transport = transportFor(channel); }
        catch (error) { failures.push({ channel, reason: error.message }); continue; }
        if (['ofm-compat', 'account-engine'].includes(transport.kind)) continue;
        const listed = await transport.listModels({ channel, signal });
        if (!listed.available) { failures.push({ channel, transport: transport.id, reason: listed.reason }); continue; }
        for (const model of listed.models) push(channel, model, transport.id);
      }

      const stored = routeStore?.read().routes ?? [];
      for (const key of routeCursors.keys()) if (!stored.some(r => r.id === key)) routeCursors.delete(key);
      for (const view of routeViews(stored, entries)) if (view.available) {
        entries.push({ provider: RUNTIME_PROVIDER, id: view.id, routeId: view.id, name: view.name, channel: 'route', model: view.id,
          contextWindow: view.capabilities.contextWindow, maxOutput: view.capabilities.maxOutput, vision: view.capabilities.vision });
      }
      return { entries, failures, channels: [...channels] };
    },

    /** 按运行核心的模型 id 反查真实渠道与模型。找不到时返回 undefined。 */
    resolve(laneId, catalogEntries) {
      if (!Array.isArray(catalogEntries)) return undefined;
      return catalogEntries.find(entry => entry.id === laneId);
    },

    /**
     * 派发一次调用，返回归一化 chunk 的异步迭代器。
     *
     * @param options.lane 目录条目（含 channel/model/transport）
     * @param options.payload OpenAI 形状的请求体（messages 等）
     * @param options.signal 取消信号
     */
    async *dispatch({ lane, payload, signal, maxAttempts, retryableCodes } = {}) {
      if (lane?.routeId) {
        const catalog = await this.catalog({ signal });
        const definition = routeStore?.read().routes.find(r => r.id === lane.routeId);
        if (!definition) { yield { type: 'error', code: 'ROUTE_UNAVAILABLE', message: '链路不存在或已删除' }; return; }
        const view = routeViews([definition], catalog.entries)[0];
        const rotation = routeCursors.get(view.id) ?? { index: 0, used: 0 };
        const cursor = view.strategy === 'round-robin' && view.resolved.length ? rotation.index % view.resolved.length : 0;
        if (view.strategy === 'round-robin') routeCursors.set(view.id, rotation.used + 1 >= (view.stickyLimit ?? 1) ? { index: cursor + 1, used: 0 } : { index: cursor, used: rotation.used + 1 });
        yield* dispatchRoute({ view, payload, signal, startIndex: cursor, run: options => this.dispatch({ ...options, internal: true }), onAttempt: attempt => {
          routeAttempts.push(attempt); if (routeAttempts.length > 64) routeAttempts.shift();
        } });
        return;
      }
      if (lane && allowedChannels && !allowedChannels.includes(lane.channel)) {
        yield { type: 'error', code: 'ACCOUNT_CHANNEL_REQUIRED', message: '白饭鱼仅转发账号渠道；匿名免费池已退出默认目录。' };
        return;
      }
      if (lane === undefined) {
        yield { type: 'error', code: 'MODEL_UNKNOWN', message: '请求的模型不在能力目录里' };
        return;
      }
      // 递归守卫：白饭鱼不能调用自己，否则 18800 → 18800 会自环烧额度。
      if (lane.provider === RUNTIME_PROVIDER && lane.transport === 'baifanyu-self') {
        yield { type: 'error', code: 'RECURSION_REFUSED', message: '目标运输指回了白饭鱼自身，已拒绝' };
        return;
      }
      // 物理尝试预算：**只有这一层**决定真的发几次请求（plan §2「次数会相乘」）。
      // 默认一次；重试只在「还没有向调用方交付任何内容」时允许，取消永不触发重试。
      const budget = Number.isFinite(Number(maxAttempts)) && Number(maxAttempts) > 0 ? Number(maxAttempts) : 1;
      const retryable = new Set(retryableCodes ?? ['TRANSPORT_FAILED', 'UPSTREAM_5XX', 'STREAM_BROKEN']);
      const attemptId = crypto.randomUUID();
      let delivered = false;

      for (let attempt = 1; attempt <= budget; attempt += 1) {
        if (signal?.aborted === true) {
          yield { type: 'error', code: 'CANCELLED', message: '调用方已取消', attemptId, attempt };
          return;
        }
        const controller = new AbortController();
        const onAbort = () => controller.abort(signal?.reason);
        if (signal?.aborted === true) onAbort();
        else signal?.addEventListener('abort', onAbort, { once: true });
        inFlight.add(controller);
        let failure;
        let sawContentThisAttempt = false;
        try {
          const transport = transports.get(lane.transport);
          for await (const chunk of transport.stream({ model: lane.model, payload, signal: controller.signal, channel: lane.channel })) {
            if (chunk.type === 'error') {
              failure = chunk;
              // 已经交付内容后再失败：不重放，避免同一回合出现两遍输出。
              if (delivered || sawContentThisAttempt) break;
              break;
            }
            if (chunk.type !== 'finish' && chunk.type !== 'usage') { delivered = true; sawContentThisAttempt = true; }
            yield { ...chunk, attemptId, attempt };
          }
        } catch (error) {
          if (signal?.aborted === true) { yield { type: 'error', code: 'CANCELLED', message: '调用方已取消', attemptId, attempt }; return; }
          failure = { type: 'error', code: 'RUNTIME_FAILED', message: String(error?.message ?? error) };
        } finally {
          inFlight.delete(controller);
          signal?.removeEventListener('abort', onAbort);
        }

        if (failure === undefined) return;
        if (failure.code === 'CANCELLED') { yield { ...failure, attemptId, attempt }; return; }
        const canRetry = !delivered && attempt < budget && retryable.has(failure.code);
        if (!canRetry) { yield { ...failure, attemptId, attempt }; return; }
      }
    },

    /** 运行状态：给页面和诊断用，不含凭据。 */
    status() {
      return {
        provider: RUNTIME_PROVIDER,
        startedAt,
        uptimeSec: Math.floor((now() - startedAt) / 1000),
        activeChannels: activeChannels(),
        activeRequests: inFlight.size,
        routeAttempts: routeAttempts.slice(),
        telemetry: telemetry.snapshot(),
        transports: transports.list(),
        // 目录快照现状：条目数和上次刷新时间，页面据此显示「模型清单几秒前更新」。
        listings: [...listingCache.entries()].map(([id, value]) => ({
          transport: id, models: value.ids.length, ageMs: Math.max(0, now() - value.at), error: value.error,
        })),
      };
    },

    /** 手动刷新网关模型清单（设置页的「刷新目录」）。 */
    async refreshListings({ signal } = {}) {
      for (const transport of transports.entries()) {
        if (!['ofm-compat', 'account-engine'].includes(transport.kind)) continue;
        await gatewayListing(transport, { signal, force: true });
      }
    },

    /** 插件停用：有界取消所有在途请求。 */
    async disposeAll() {
      if (refreshTimer !== undefined) clearInterval(refreshTimer);
      if (primeTimer !== undefined) clearTimeout(primeTimer);
      for (const controller of inFlight) {
        try { controller.abort(new Error('runtime disposed')); } catch { /* 已中止 */ }
      }
      inFlight.clear();
    },
  };
  const dispatch = api.dispatch;
  api.dispatch = async function* (options = {}) {
    if (options.internal) { yield* dispatch.call(api, options); return; }
    yield* telemetry.track(options, () => dispatch.call(api, options));
  };
  return api;
}
