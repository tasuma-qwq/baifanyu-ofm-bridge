import { createBaifanyuAdapter } from './dsh-adapter.js';
import { serveCompletion, responsesEndpoint, messagesEndpoint } from '../third_party/channel-engine/protocols/forward.js';
import { fromOpenAiMessages, foldForwardOutcome } from '../third_party/channel-engine/protocols/completion.js';

/** Mature wire codecs share the same catalog, allow-list and dispatcher as Chat. */
export async function serveAccountProtocol({ req, res, route, runtime, resolve, stats }) {
  const complete = async (request, onChunk) => {
    const lane = await resolve(request.model, request.signal);
    stats.byLane[lane.model] = (stats.byLane[lane.model] ?? 0) + 1;
    const body = request.openAi ?? {};
    if (body.previous_response_id || body.background === true || body.store === true) throw Object.assign(new Error('本机接口不保存响应会话；请发送完整 input，并关闭 background/store。'), { statusCode: 400, code: 'UNSUPPORTED_PARAMETER' });
    const messages = request.messages ?? fromOpenAiMessages(body, request.responses === true, lane.model);
    const tools = request.tools ?? body.tools?.map(t => t.function ?? t);
    const controller = new AbortController();
    const signal = request.signal ? AbortSignal.any([request.signal, controller.signal]) : controller.signal;
    const tracked = { ...runtime, async *dispatch(options) {
      for await (const c of runtime.dispatch(options)) {
        if (!res.headersSent && c.selectedModel) res.setHeader('x-bfy-lane', c.selectedModel);
        yield c;
      }
    } };
    const adapter = createBaifanyuAdapter({ runtime: tracked });
    const call = await adapter.prepareCall('baifanyu', lane.id, signal);
    const outcome = { text: '', toolCalls: [], usage: undefined, truncated: false };
    let bytes = 0;
    if (!res.headersSent) res.setHeader('x-bfy-route', request.model);
    try {
      for await (const chunk of call.stream({ provider: 'baifanyu', model: lane.id, messages, tools,
        maxTokens: request.maxTokens ?? body.max_output_tokens ?? body.max_tokens,
        temperature: request.temperature ?? body.temperature,
        reasoningEffort: request.reasoningEffort ?? body.reasoning_effort ?? body.reasoning?.effort,
        signal,
      })) {
        bytes += Buffer.byteLength(chunk.text ?? chunk.argumentsDelta ?? '');
        if (bytes > 8 * 1024 * 1024) throw Object.assign(new Error('输出超过本机反代限制'), { statusCode: 502 });
        foldForwardOutcome(outcome, chunk); onChunk?.(chunk);
      }
      return outcome;
    } finally { controller.abort(); }
  };
  let failed = false;
  const trace = { step() {}, setOutcome(outcome) { if (outcome === 'failed' && !failed) { failed = true; stats.upstream.errors++; } } };
  return serveCompletion(req, res, complete, route === '/v1/responses' ? responsesEndpoint : messagesEndpoint, 15000, trace);
}
