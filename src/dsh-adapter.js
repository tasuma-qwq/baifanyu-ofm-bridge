// DSH 原生模型适配器：把运行核心接到宿主 `llm` 服务上。
//
// 结构契约（读宿主源码确认，`@deepseek-ai/dsh-llm` 的 LlmAdapter）：
//   providerInfo(id) → { id, name }，`id` 必须等于注册名；
//   providerRetryPolicy() → 已解析的扁平策略（嵌套在 backoff 里会得到 NaN）；
//   listModels / resolveModel / prepareCall / stream。
//
// 关键约束（plan §6）：
//   - 只登记 `baifanyu` 一个 provider，不抢 qoder / trae / our-free-model；
//   - 不拦截其它 provider，不改写用户手选模型或思考档位；
//   - `providerRetryPolicy()` 返回**已解析**策略，且不把可重试次数设成会放大
//     物理尝试的值——真正的尝试预算归调度层（P3）所有。

import { RUNTIME_PROVIDER } from './runtime/index.js';
import { toChatMessages, toToolDefs, repairToolPairing } from '../third_party/channel-engine/messages.mjs';

/** 宿主 StreamChunk 的块索引分配：文本 0、思考 1、工具调用从 2 起。 */
const TEXT_INDEX = 0;
const REASONING_INDEX = 1;
const TOOL_INDEX_BASE = 2;

/**
 * 创建适配器。
 * @param options.runtime 运行核心
 * @param options.provider provider 名，默认 `baifanyu`
 */
export function createBaifanyuAdapter({ runtime, provider = RUNTIME_PROVIDER, readImage } = {}) {
  if (runtime === undefined) throw new Error('adapter 需要运行核心');

  // 目录快照：prepareCall 与 stream 共用同一代，避免中途刷新把两个代混在一起。
  const snapshot = async ({ signal } = {}) => {
    const catalog = await runtime.catalog({ signal });
    return catalog;
  };

  return {
    providerInfo(id) {
      return { id, name: '白饭鱼' };
    },

    /**
     * 返回**已解析**的重试策略。
     * 首版把宿主层自动重试关到 0：物理尝试预算由调度层统一拥有，
     * 两层都重试会让同一个请求被真的发三次（plan §2「次数会相乘」）。
     */
    providerRetryPolicy() {
      return Object.freeze({
        mode: 'normal',
        maxRetries: 0,
        retryableCodes: Object.freeze([]),
        initialDelayMs: 250,
        maxDelayMs: 2000,
        jitterRatio: 0.2,
      });
    },

    imageRequestPricing() {
      // 没有统一视觉计价协议；返回 undefined 让宿主用自己的中性估算，不编造价格。
      return undefined;
    },

    async listModels(id, { signal } = {}) {
      const catalog = await snapshot({ signal });
      return catalog.entries.map(entry => ({
        provider: id,
        id: entry.id,
        name: entry.name,
        description: entry.model,
        inputModalities: entry.vision === true ? ['text', 'image'] : ['text'],
      }));
    },

    async resolveModel(id, model, signal) {
      const catalog = await snapshot({ signal });
      const entry = catalog.entries.find(candidate => candidate.id === model);
      if (entry === undefined) {
        // 宿主允许请求未列出的模型；这里不假装知道它的能力。
        return { provider: id, id: model, name: model, context: { contextWindow: 131072 }, defaultMaxTokens: 8192 };
      }
      return {
        provider: id,
        id: entry.id,
        name: entry.name,
        inputModalities: entry.vision === true ? ['text', 'image'] : ['text'],
        ...(entry.contextWindow ? { context: { contextWindow: entry.contextWindow } } : entry.routeId ? {} : { context: { contextWindow: 131072 } }),
        defaultMaxTokens: entry.maxOutput ?? 8192,
        ...(entry.reasoning ? { reasoning: entry.reasoning } : {}),
      };
    },

    async prepareCall(id, model, signal) {
      const catalog = await snapshot({ signal });
      const entry = catalog.entries.find(candidate => candidate.id === model);
      return {
        model: await this.resolveModel(id, model, signal),
        // 绑定同一代目录：设置/目录变更不会把 A 代能力配到 B 代端点上。
        stream: options => streamWithCatalog({ runtime, catalog, model, entry, options, readImage }),
      };
    },

    stream(options) {
      // 没有经过 prepareCall 时的兜底路径：现场取一次目录。
      throw Object.assign(new Error('adapter.stream 需要经过 prepareCall'), { code: 'ADAPTER_NEEDS_PREPARE' });
    },
  };
}

/**
 * 把运行核心的归一化 chunk 映射成宿主 StreamChunk。
 *
 * 宿主词表：`block-start` / `text-delta` / `reasoning-delta` / `tool-call-delta`
 * / `block-end` / `usage` / `finish`（读 `dsh-llm` 的 BlockAssembler 确认）。
 */
function streamWithCatalog({ runtime, catalog, model, entry, options, readImage }) {
  const controller = new AbortController();
  const onAbort = () => controller.abort(options.signal?.reason);
  if (options.signal?.aborted === true) onAbort();
  else options.signal?.addEventListener('abort', onAbort, { once: true });

  const iterator = run({ runtime, catalog, model, entry, options, controller, readImage });

  const cleanup = () => options.signal?.removeEventListener('abort', onAbort);
  return {
    [Symbol.asyncIterator]() { return this; },
    async next() {
      try {
        const result = await iterator.next();
        if (result.done) cleanup();
        return result;
      } catch (error) { cleanup(); throw error; }
    },
    async return(value) {
      cleanup();
      controller.abort(new Error('consumer returned'));
      return iterator.return === undefined ? { done: true, value } : iterator.return(value);
    },
    async throw(error) {
      cleanup();
      controller.abort(error);
      throw error;
    },
  };
}

async function* run({ runtime, catalog, model, entry, options, controller, readImage }) {
  const images = new Map();
  const visit = async blocks => {
    for (const block of Array.isArray(blocks) ? blocks : []) {
      if (block?.type === 'tool-result') await visit(block.content);
      if (block?.type !== 'image' || block.offloaded === true || typeof block.attachment?.url === 'string') continue;
      if (!readImage) throw new Error('宿主图片读取服务不可用');
      const stored = await readImage(block.attachment, controller.signal);
      const media = stored.ref?.mediaType ?? stored.mediaType;
      if (!/^image\/(png|jpeg|webp|gif)$/.test(media ?? '') || stored.data?.byteLength > 20 * 1024 * 1024) throw new Error('图片类型或大小不受支持');
      images.set(block.attachment, `data:${media};base64,${Buffer.from(stored.data).toString('base64')}`);
    }
  };
  for (const message of options.messages ?? []) await visit(message.content);
  const payload = toOpenAiPayload(options, ref => images.get(ref));
  const textStarted = { started: false };
  const reasoningStarted = { started: false };
  const toolBlocks = new Map();
  const toolMeta = new Map();
  let nextToolIndex = TOOL_INDEX_BASE;
  let sawContent = false;
  // 按宿主 BlockAssembler 的语义收尾：每个打开的块都要 block-end（带 assemble 好的
  // 块），再 usage，最后 finish。缺 block-end 时组装器虽然能兜住，但可见性判定
  // （blockIsVisible）看的是 block-end，少发就会在界面上丢块。
  const opened = [];
  const text = [];
  const reasoning = [];
  const toolText = new Map();
  let pendingUsage;
  let pendingFinish;

  const closeBlocks = function* () {
    // 按「开块顺序」关，和消费端读到的顺序一致（不是按 index 重排）。
    for (const index of opened) {
      if (index === TEXT_INDEX) {
        yield { type: 'block-end', index, block: { type: 'text', text: text.join('') } };
        continue;
      }
      if (index === REASONING_INDEX) {
        yield { type: 'block-end', index, block: { type: 'reasoning', text: reasoning.join('') } };
        continue;
      }
      const tool = toolMeta.get(index) ?? {};
      yield {
        type: 'block-end',
        index,
        block: {
          type: 'tool-call',
          id: tool.id ?? `call-${index}`,
          name: tool.name ?? '',
          arguments: toolText.get(index) ?? '',
        },
      };
    }
  };

  for await (const chunk of runtime.dispatch({ lane: entry, payload, signal: controller.signal })) {
    if (chunk.type === 'error') {
      // 取消不当作失败回合：宿主已中止，抛出去会污染会话。
      if (chunk.code === 'CANCELLED') return;
      const status = /^UPSTREAM_(\d{3})$/.exec(chunk.code ?? '');
      throw Object.assign(new Error(chunk.message ?? '模型调用失败'), { code: chunk.code ?? 'RUNTIME_FAILED', ...(status ? { statusCode: Number(status[1]) } : {}) });
    }
    if (chunk.type === 'reasoning') {
      if (!reasoningStarted.started) {
        reasoningStarted.started = true;
        opened.push(REASONING_INDEX);
        yield { type: 'block-start', index: REASONING_INDEX, blockType: 'reasoning' };
      }
      sawContent = true;
      reasoning.push(chunk.text ?? '');
      yield { type: 'reasoning-delta', index: REASONING_INDEX, text: chunk.text };
      continue;
    }
    if (chunk.type === 'text') {
      if (!textStarted.started) {
        textStarted.started = true;
        opened.push(TEXT_INDEX);
        yield { type: 'block-start', index: TEXT_INDEX, blockType: 'text' };
      }
      sawContent = true;
      text.push(chunk.text ?? '');
      yield { type: 'text-delta', index: TEXT_INDEX, text: chunk.text };
      continue;
    }
    if (chunk.type === 'tool-calls') {
      sawContent = true;
      for (const call of chunk.calls ?? []) {
        const key = call.index ?? call.id ?? nextToolIndex;
        if (!toolBlocks.has(key)) {
          const index = nextToolIndex;
          nextToolIndex += 1;
          toolBlocks.set(key, index);
          opened.push(index);
          yield { type: 'block-start', index, blockType: 'tool-call' };
        }
        const index = toolBlocks.get(key);
        const previous = toolMeta.get(index) ?? {};
        toolMeta.set(index, {
          ...previous,
          ...(call.id === undefined ? {} : { id: call.id }),
          ...(call.function?.name === undefined ? {} : { name: call.function.name }),
        });
        toolText.set(index, (toolText.get(index) ?? '') + (call.function?.arguments ?? ''));
        yield {
          type: 'tool-call-delta',
          index,
          ...(call.id === undefined ? {} : { id: call.id }),
          ...(call.function?.name === undefined ? {} : { name: call.function.name }),
          argumentsDelta: call.function?.arguments ?? '',
        };
      }
      continue;
    }
    if (chunk.type === 'usage') {
      // 记账放到收尾时统一发：宿主顺序是 块结束 → usage → finish，
      // 上游把 usage 放在 finish 之后或同一帧时也不会出现「finish 后又来账」。
      pendingUsage = normalizeUsage(chunk.usage);
      continue;
    }
    if (chunk.type === 'finish') {
      pendingFinish = chunk.reason ?? 'stop';
    }
  }

  // 收尾：先关块，再 usage，最后 finish。传输没发 finish 时补一个，宿主才有终态。
  yield* closeBlocks();
  if (pendingUsage !== undefined) yield { type: 'usage', usage: pendingUsage };
  yield { type: 'finish', reason: toHostFinishReason(pendingFinish ?? (sawContent ? 'stop' : 'empty')) };
}

/**
 * 运行核心的 finish 语义（字符串）→ 宿主的 `FinishReason` **对象**。
 *
 * 宿主类型是 `{ kind: 'stop' } | { kind: 'tool-calls' } | { kind: 'max-tokens' } |
 * { kind: 'aborted', failure } | { kind: 'error', failure }`——发字符串会让
 * `chunk.reason.kind` 取不到值，网关端读成「上游没给 finish」（实测症状：
 * 原生调用 502 `upstream stream ended before finish`）。
 */
export function toHostFinishReason(reason) {
  switch (reason) {
    case 'max-tokens': return { kind: 'max-tokens' };
    case 'tool-calls': return { kind: 'tool-calls' };
    case 'content-filter':
    case 'error': return { kind: 'error', failure: { code: 'CONTENT_FILTERED', message: '上游按内容策略截断' } };
    case 'empty':
    case 'stop':
    default: return { kind: 'stop' };
  }
}

/** 宿主 usage 形状与 OpenAI 不同名，这里归一化。 */
export function normalizeUsage(usage) {
  if (usage === null || typeof usage !== 'object') return { inputTokens: 0, outputTokens: 0 };
  const input = Number(usage.prompt_tokens ?? usage.input_tokens ?? 0) || 0;
  const output = Number(usage.completion_tokens ?? usage.output_tokens ?? 0) || 0;
  return {
    inputTokens: input,
    outputTokens: output,
    ...(Number.isFinite(Number(usage.total_tokens)) ? { totalTokens: Number(usage.total_tokens) } : {}),
  };
}

/**
 * DSH 的消息词表 → OpenAI chat 载荷。
 *
 * 只做首版需要的转换：文本消息、system、工具调用与工具结果。
 * 认不出的内容**原样保留成文本**而不是丢弃——丢内容比多传内容更危险。
 */
export function toOpenAiPayload(options, resolveImage) {
  const warnings = [];
  const compatible = (options?.messages ?? []).map(message => {
    if (message.role === 'tool' && !message.toolCallId && !message.source?.callId && message.content?.[0]?.id) return { ...message, toolCallId: message.content[0].id };
    if (!['system', 'developer', 'user', 'assistant', 'tool'].includes(message.role)) return { ...message, role: 'user' };
    return message;
  });
  const messages = toChatMessages(repairToolPairing(compatible), resolveImage, warnings);
  if (warnings.includes('image-dropped')) throw Object.assign(new Error('图片尚未读取，不能将图片静默改成文本发送'), { code: 'IMAGE_UNAVAILABLE' });
  const tools = options?.tools?.map(t => t.type === 'function' && t.function ? t.function : t);
  return {
    messages,
    ...(options?.maxTokens === undefined ? {} : { max_tokens: options.maxTokens }),
    ...(options?.temperature === undefined ? {} : { temperature: options.temperature }),
    ...(options?.reasoningEffort === undefined ? {} : { reasoning_effort: options.reasoningEffort }),
    ...(tools?.length ? { tools: toToolDefs(tools) } : {}),
  };
}

function textOf(block) {
  if (typeof block === 'string') return block;
  if (block === null || block === undefined) return '';
  if (typeof block.text === 'string') return block.text;
  if (typeof block.content === 'string') return block.content;
  return JSON.stringify(block);
}
