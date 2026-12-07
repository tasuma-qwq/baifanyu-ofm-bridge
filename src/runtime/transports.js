// 运行核心的传输层：把「一次模型调用」抽象成可替换的实现。
//
// 为什么要有这一层：Qoder CN 与 TRAE 的推理端点各自不同（CN 没有公开 OpenAI 兼容
// 端点、TRAE 走私有 agentHost 协议）。把「怎么发请求」隔离在 transport 后面，
// 运行核心、DSH 适配器、反代出口都不用关心具体渠道，也不会因为换传输而改一遍。
//
// 已实现：
//   - `ofm-compat`：转发到任意 OpenAI 兼容端点（OFM 的本地转发口/渠道网关）。
//     这是当前**唯一能立刻工作**的路径，也是 P2 首版采用的默认传输。
// 待实现（需要产品决策，见 docs/白饭鱼P1-3-P1-4实施记录-20261112.md）：
//   - 各渠道的原生加密协议传输。

import { parseSseFrames } from './sse.js';

/**
 * OpenAI 兼容传输。
 *
 * @param options.id 传输标识（出现在目录与诊断里）
 * @param options.baseUrl 目标根地址（不带 /v1）
 * @param options.apiKey 访问该端点的 Key
 * @param options.modelPrefix 目标侧的模型名前缀（例如把 `qodercn/dfmodel` 发成 `qodercn/dfmodel`）
 * @param options.fetcher 注入 fetch（测试用）
 */
export function createOfmCompatTransport({ id = 'ofm-compat', baseUrl, apiKey, fetcher = fetch, timeoutMs = 120_000 } = {}) {
  const root = String(baseUrl ?? '').replace(/\/+$/, '');
  return {
    id,
    kind: 'ofm-compat',
    /** 端点上是否配置完整。缺配置时不假装可用。 */
    configured: root !== '',
    describe() {
      return { id, kind: 'ofm-compat', baseUrl: root, hasKey: typeof apiKey === 'string' && apiKey !== '' };
    },
    /** 列出该端点可见的模型；失败返回原因而不是空数组假装成功。指定 channel 时只保留该渠道。 */
    async listModels({ signal, channel } = {}) {
      if (!this.configured) return { available: false, reason: '未配置 base URL', models: [] };
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error('list timeout')), 8000);
      try {
        const response = await fetcher(`${root}/v1/models`, {
          headers: { accept: 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
          signal: signal === undefined ? controller.signal : AbortSignal.any([controller.signal, signal]),
          redirect: 'error',
        });
        if (response.status === 401) return { available: false, reason: '端点拒绝了这个 Key', models: [] };
        if (!response.ok) return { available: false, reason: `端点返回 ${response.status}`, models: [] };
        const payload = await response.json().catch(() => null);
        const list = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload?.models) ? payload.models : null;
        if (list === null) return { available: false, reason: '清单形状不受支持', models: [] };
        const ids = list.map(m => String(m?.id ?? '')).filter(Boolean);
        // 网关把每个 provider 暴露成 `provider/model`。按渠道取模型时必须过滤，
        // 否则「一个 trae 账号」会把网关里所有渠道的模型都算成 trae 的。
        const models = channel === undefined ? ids : ids.filter(id => id === channel || id.startsWith(`${channel}/`));
        return { available: true, reason: '', models };
      } catch (error) {
        return { available: false, reason: controller.signal.aborted ? '探测超时' : `不可达：${error?.message ?? error}`, models: [] };
      } finally { clearTimeout(timer); }
    },
    /**
     * 发起一次调用，返回归一化的 chunk 序列。
     * 输出顺序：block-start → 各类 delta → usage → finish。
     */
    async *stream({ model, payload, signal }) {
      if (!this.configured) {
        yield { type: 'error', code: 'TRANSPORT_UNCONFIGURED', message: '传输未配置 base URL' };
        return;
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error('transport timeout')), timeoutMs);
      let response;
      try {
        response = await fetcher(`${root}/v1/chat/completions`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'text/event-stream',
            ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
          },
          body: JSON.stringify({ ...payload, model, stream: true }),
          signal: signal === undefined ? controller.signal : AbortSignal.any([controller.signal, signal]),
          redirect: 'error',
        });
      } catch (error) {
        clearTimeout(timer);
        yield {
          type: 'error',
          code: signal?.aborted ? 'CANCELLED' : 'TRANSPORT_FAILED',
          message: signal?.aborted ? '调用方已取消' : `上游不可达：${error?.message ?? error}`,
        };
        return;
      }
      if (!response.ok) {
        clearTimeout(timer);
        const text = await response.text().catch(() => '');
        yield { type: 'error', code: `UPSTREAM_${response.status}`, message: text.slice(0, 400) || `上游返回 ${response.status}` };
        return;
      }
      try {
        for await (const data of parseSseFrames(response)) {
          const chunk = mapOpenAiChunk(data);
          if (chunk === undefined) continue;
          // OpenAI 常见把 finish_reason 与 usage 放进同一帧；单返回值只能给出一个，
          // 这里先补发账目，否则统计永远是 0 而界面上看不出来。
          if (chunk.type === 'finish') {
            const usage = usageInFrame(data);
            if (usage !== undefined) yield { type: 'usage', usage };
          }
          yield chunk;
        }
      } catch (error) {
        if (signal?.aborted) { yield { type: 'error', code: 'CANCELLED', message: '调用方已取消' }; return; }
        yield { type: 'error', code: 'STREAM_BROKEN', message: `流中断：${error?.message ?? error}` };
      } finally { clearTimeout(timer); }
    },
  };
}

/**
 * 把一条 OpenAI chat 的 SSE data 映射成归一化 chunk。
 * 认不出的形状返回 undefined（不猜、不丢成空字符串）。
 */
export function mapOpenAiChunk(raw) {
  let payload;
  try { payload = JSON.parse(raw); } catch { return undefined; }
  if (payload === null || typeof payload !== 'object') return undefined;
  if (payload.error) {
    const status = Number(payload.error.status ?? payload.error.statusCode);
    return { type: 'error', code: Number.isInteger(status) && status >= 400 && status <= 599 ? `UPSTREAM_${status}` : 'UPSTREAM_ERROR', message: String(payload.error.message ?? payload.error) };
  }
  const choice = Array.isArray(payload.choices) ? payload.choices[0] : undefined;
  if (choice !== undefined) {
    const delta = choice.delta ?? {};
    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content !== '') {
      return { type: 'reasoning', text: delta.reasoning_content };
    }
    if (typeof delta.content === 'string' && delta.content !== '') {
      return { type: 'text', text: delta.content };
    }
    if (Array.isArray(delta.tool_calls)) {
      return { type: 'tool-calls', calls: delta.tool_calls };
    }
    if (typeof choice.finish_reason === 'string' && choice.finish_reason !== '') {
      return { type: 'finish', reason: mapFinishReason(choice.finish_reason) };
    }
  }
  if (payload.usage !== undefined && payload.usage !== null) {
    return { type: 'usage', usage: payload.usage };
  }
  return undefined;
}

/** 从原始 SSE 帧里单独取 usage（用于 finish 帧同时携带 usage 的情况）。 */
export function usageInFrame(raw) {
  try {
    const payload = JSON.parse(raw);
    const usage = payload?.usage;
    return usage !== null && typeof usage === 'object' ? usage : undefined;
  } catch { return undefined; }
}

/** 上游 finish_reason → 运行核心的语义。 */
export function mapFinishReason(reason) {
  switch (reason) {
    case 'stop': return 'stop';
    case 'length': return 'max-tokens';
    case 'tool_calls':
    case 'function_call': return 'tool-calls';
    case 'content_filter': return 'content-filter';
    default: return 'stop';
  }
}

/** 传输注册表：按 id 查找，未注册时明确报错而不是静默用默认值。 */
export function createTransportRegistry(transports = []) {
  const map = new Map();
  for (const transport of transports) {
    if (typeof transport?.id !== 'string' || transport.id === '') throw new Error('transport 必须有 id');
    map.set(transport.id, transport);
  }
  return {
    get(id) {
      const transport = map.get(id);
      if (transport === undefined) throw Object.assign(new Error(`未注册的传输：${id}`), { code: 'TRANSPORT_UNKNOWN' });
      return transport;
    },
    has: id => map.has(id),
    ids: () => [...map.keys()],
    /** 描述（给状态/诊断用，不含实例细节）。 */
    list: () => [...map.values()].map(t => (typeof t.describe === 'function' ? t.describe() : { id: t.id, kind: t.kind })),
    /** 实例（给目录遍历用）。 */
    entries: () => [...map.values()],
  };
}
