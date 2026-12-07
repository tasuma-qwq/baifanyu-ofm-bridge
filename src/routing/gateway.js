import { once } from 'node:events';
import crypto from 'node:crypto';

const finishReason = reason => reason === 'tool-calls' ? 'tool_calls' : reason === 'max-tokens' ? 'length' : reason === 'content-filter' ? 'content_filter' : 'stop';

/** Adapt a local route to OpenAI chat; no request is sent to the upstream combo namespace. */
export async function serveRouteChat({ runtime, lane, body, res, cancel }) {
  const streaming = body.stream === true;
  const model = typeof body.model === 'string' ? body.model : lane.model ?? lane.id;
  const id = 'chatcmpl-' + crypto.randomUUID();
  const created = Math.floor(Date.now() / 1000);
  let committed = false, bytes = 0, ended = false, usage;
  let text = '', reasoning = '';
  const tools = new Map();
  const envelope = (delta, finish_reason = null) => ({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason }] });
  const write = async data => {
    if (!res.write(data)) await once(res, 'drain', { signal: AbortSignal.any([cancel.signal, AbortSignal.timeout(10000)]) });
  };
  const fail = chunk => {
    if (cancel.signal.aborted || res.destroyed) return;
    const upstreamStatus = /^UPSTREAM_(\d{3})$/.exec(chunk.code ?? '');
    const status = upstreamStatus ? Number(upstreamStatus[1]) : /TIMEOUT/.test(chunk.code) ? 504 : ['ROUTE_CAPABILITY_UNSUPPORTED', 'INVALID_REQUEST', 'UNSUPPORTED_CONTENT', 'UNSUPPORTED_REASONING_EFFORT'].includes(chunk.code) ? 400 : chunk.code === 'AUTH' ? 401 : ['QUOTA_EXCEEDED', 'RATE_LIMIT', 'QUOTA'].includes(chunk.code) ? 429 : 502;
    if (!res.headersSent) { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { type: 'route_error', code: chunk.code, message: chunk.message } })); }
    else { res.write('event: error\ndata: ' + JSON.stringify({ error: { code: chunk.code, message: chunk.message } }) + '\n\n'); res.end(); }
  };
  res.once('close', () => { if (!res.writableEnded) cancel.abort(new Error('client disconnected')); });
  try {
    for await (const chunk of runtime.dispatch({ lane, payload: body, signal: cancel.signal })) {
      if (chunk.type === 'error') { fail(chunk); return; }
      if (chunk.type === 'usage') { usage = chunk.usage; continue; }
      if (cancel.signal.aborted) return;
      if (!['text', 'reasoning', 'tool-calls', 'finish'].includes(chunk.type)) continue;
      if (!committed) {
        committed = true;
        if (streaming) {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-accel-buffering': 'no', 'x-bfy-route': model, ...(chunk.selectedModel ? { 'x-bfy-lane': chunk.selectedModel } : {}) });
          await write('data: ' + JSON.stringify(envelope({ role: 'assistant' })) + '\n\n');
        }
      }
      let delta;
      if (chunk.type === 'text') { bytes += Buffer.byteLength(chunk.text ?? ''); if (!streaming) text += chunk.text ?? ''; delta = { content: chunk.text }; }
      if (chunk.type === 'reasoning') { bytes += Buffer.byteLength(chunk.text ?? ''); if (!streaming) reasoning += chunk.text ?? ''; delta = { reasoning_content: chunk.text }; }
      if (chunk.type === 'tool-calls') {
        bytes += Buffer.byteLength(JSON.stringify(chunk.calls));
        delta = { tool_calls: chunk.calls };
        if (!streaming) for (const call of chunk.calls ?? []) {
          const index = call.index ?? 0;
          const old = tools.get(index) ?? { id: '', type: 'function', function: { name: '', arguments: '' } };
          if (call.id) old.id = call.id;
          if (call.function?.name) old.function.name += call.function.name;
          if (call.function?.arguments) old.function.arguments += call.function.arguments;
          tools.set(index, old);
        }
      }
      if (bytes > 8 * 1024 * 1024) { cancel.abort(new Error('route output too large')); if (!res.headersSent) { res.writeHead(502, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { code: 'ROUTE_OUTPUT_TOO_LARGE', message: '链路输出超过上限' } })); } else res.destroy(); return; }
      if (streaming && delta) await write('data: ' + JSON.stringify(envelope(delta)) + '\n\n');
      if (chunk.type === 'finish') {
        ended = true;
        const reason = finishReason(chunk.reason);
        if (streaming) {
          await write('data: ' + JSON.stringify(envelope({}, reason)) + '\n\n');
          if (usage && body.stream_options?.include_usage) await write('data: ' + JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [], usage }) + '\n\n');
          await write('data: [DONE]\n\n'); res.end();
        } else {
          res.writeHead(200, { 'content-type': 'application/json', 'x-bfy-route': model, ...(chunk.selectedModel ? { 'x-bfy-lane': chunk.selectedModel } : {}) });
          res.end(JSON.stringify({ id, object: 'chat.completion', created, model, choices: [{ index: 0, message: { role: 'assistant', content: text, ...(reasoning ? { reasoning_content: reasoning } : {}), ...(tools.size ? { tool_calls: [...tools.values()] } : {}) }, finish_reason: reason }], ...(usage ? { usage } : {}) }));
        }
        return;
      }
    }
    if (!ended) fail({ code: 'ROUTE_INCOMPLETE', message: '链路没有正常完成响应' });
  } catch {
    if (!cancel.signal.aborted) fail({ code: 'ROUTE_TRANSPORT_FAILED', message: '链路连接中断' });
  } finally { if (cancel.signal.aborted && !res.writableEnded) res.destroy(); }
}
