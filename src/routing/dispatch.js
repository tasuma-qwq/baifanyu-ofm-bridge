const semantic = chunk => (['text', 'reasoning'].includes(chunk.type) && Boolean(chunk.text)) || (chunk.type === 'tool-calls' && chunk.calls?.some(c => c.id || c.function?.name || c.function?.arguments));
const retryable = code => /^(?:UPSTREAM_(?:401|402|403|404|429|5\d\d)|AUTH|SERVER|QUEUE|TRANSPORT|RATE_LIMIT|QUOTA|QUOTA_EXCEEDED|MISSING_CREDENTIAL|TRANSPORT_FAILED|TRANSPORT_TIMEOUT|STREAM_BROKEN|RUNTIME_FAILED|FIRST_CONTENT_TIMEOUT|EMPTY_RESPONSE)$/.test(code);
const issue = (code, message) => ({ type: 'error', code, message });
const mono = () => performance.now();

/** A next() deadline covers connect, headers, heartbeat-only response, and semantic silence. */
async function nextBefore(iterator, signal, ms) {
  let timer, onAbort;
  const result = Promise.resolve().then(() => iterator.next());
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('模型等待超时'), { code: 'WAIT_TIMEOUT' })), Math.max(1, ms));
    onAbort = () => reject(Object.assign(new Error('已取消'), { code: 'CANCELLED' }));
    if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true });
  });
  try { return { value: await Promise.race([result, limit]), pending: result }; }
  catch(error) { error.pending = result; throw error; }
  finally { clearTimeout(timer); signal.removeEventListener('abort', onAbort); }
}

async function settleWithin(promise, ms = 1000) {
  let timer;
  try { return await Promise.race([Promise.resolve(promise).then(() => true, () => true), new Promise(resolve => { timer = setTimeout(() => resolve(false), ms); })]); }
  finally { clearTimeout(timer); }
}

export async function* dispatchRoute({ view, payload, signal, run, startIndex = 0, onAttempt = () => {} }) {
  if (!view.available) { yield issue('ROUTE_UNAVAILABLE', '链路已停用或没有当前可用的账号模型'); return; }
  const images = (payload?.messages ?? []).some(m => Array.isArray(m.content) && m.content.some(b => ['image_url', 'input_image', 'image'].includes(b.type)));
  if (images && view.capabilities.vision !== true) { yield issue('ROUTE_CAPABILITY_UNSUPPORTED', '链路未确认所有可用成员均支持视觉，请选择已确认支持图像的链路'); return; }
  if (view.capabilities.maxOutput && payload?.max_tokens > view.capabilities.maxOutput) { yield issue('ROUTE_CAPABILITY_UNSUPPORTED', '请求输出上限超过链路成员能力交集'); return; }
  const candidates = [...view.resolved.slice(startIndex), ...view.resolved.slice(0, startIndex)];
  const deadline = mono() + view.totalMs;
  const requestId = crypto.randomUUID();
  let attempts = 0;
  for (const lane of candidates) {
    if (signal?.aborted) { yield issue('CANCELLED', '调用方已取消'); return; }
    if (mono() >= deadline) { yield issue('ROUTE_TIMEOUT', '链路总等待期限已到'); return; }
    attempts++;
    const controller = new AbortController();
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const iterator = run({ lane, payload, signal: combined, maxAttempts: 1 })[Symbol.asyncIterator]();
    let failure, pending, pendingFinish, delivered = false, finished = false;
    let progressDeadline = Math.min(deadline, mono() + view.firstContentMs);
    const buffered = [];
    onAttempt({ requestId, routeId: view.id, attempt: attempts, model: lane.model, outcome: 'started' });
    try {
      while (true) {
        if (mono() >= Math.min(progressDeadline, deadline)) throw Object.assign(new Error('模型等待超时'), { code: 'WAIT_TIMEOUT' });
        const step = await nextBefore(iterator, combined, Math.min(progressDeadline, deadline) - mono());
        pending = undefined;
        if (step.value.done) {
          if (!finished) failure = issue('EMPTY_RESPONSE', '上游未正常完成模型输出');
          else if (pendingFinish) {
            for (const earlier of buffered.splice(0)) yield { ...earlier, routeId: view.id, selectedModel: lane.model, attempt: attempts, requestId };
            yield { ...pendingFinish, routeId: view.id, selectedModel: lane.model, attempt: attempts, requestId };
          }
          break;
        }
        const chunk = step.value.value;
        if (chunk.type === 'error') { failure = chunk; break; }
        const content = semantic(chunk);
        if (content) {
          delivered = true; progressDeadline = Math.min(deadline, mono() + 60000);
          for (const earlier of buffered.splice(0)) yield { ...earlier, routeId: view.id, selectedModel: lane.model, attempt: attempts, requestId };
        }
        if (chunk.type === 'finish') {
          finished = true;
          if (!delivered && chunk.reason !== 'content-filter') { failure = issue('EMPTY_RESPONSE', '上游结束但没有返回内容'); break; }
          pendingFinish = chunk;
          continue;
        }
        if (delivered || (chunk.type === 'finish' && chunk.reason === 'content-filter')) yield { ...chunk, routeId: view.id, selectedModel: lane.model, attempt: attempts, requestId };
        else if (buffered.length < 16) buffered.push(chunk);
      }
    } catch(error) {
      pending = error.pending;
      failure = issue(signal?.aborted ? 'CANCELLED' : error.code === 'WAIT_TIMEOUT' ? (delivered ? 'STREAM_IDLE_TIMEOUT' : 'FIRST_CONTENT_TIMEOUT') : 'RUNTIME_FAILED', signal?.aborted ? '调用方已取消' : '链路成员等待失败或超时');
    } finally {
      controller.abort(new Error('route attempt closed'));
      const stopped = pending ? await settleWithin(pending) : true;
      const closed = stopped ? await settleWithin(iterator.return?.()) : false;
      if (!closed) failure = issue('CLEANUP_UNCONFIRMED', '旧尝试尚未确认停止，不再并行发起备用请求');
      onAttempt({ requestId, routeId: view.id, attempt: attempts, model: lane.model, outcome: failure?.code ?? 'completed' });
    }
    if (!failure) return;
    if (signal?.aborted || delivered || !retryable(failure.code) || attempts === candidates.length) {
      yield { ...failure, routeId: view.id, attempt: attempts, requestId }; return;
    }
  }
}
import crypto from 'node:crypto';

