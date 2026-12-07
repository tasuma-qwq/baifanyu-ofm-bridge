import { Worker } from 'node:worker_threads';
import crypto from 'node:crypto';

// No OFM service, profile, account pool or credential reference is consulted.
export function engineCredentialKey(ref) {
  if (typeof ref !== 'string' || !/^[A-Za-z0-9_.-]{1,200}$/.test(ref)) throw new Error('渠道凭据引用无效');
  return 'baifanyu-channel/credential-' + crypto.createHash('sha256').update(ref).digest('hex');
}

export function createAccountEngine({ dataDir, credentials, logger = {}, onChanged = () => {}, workerOptions = {}, createWorker = options => new Worker(new URL('../../third_party/channel-engine/worker.mjs', import.meta.url), options) }) {
  let worker, starting, closed = false, sequence = 0;
  const pending = new Map();
  let metadata = new Map();
  let readyState = 'idle';
  const rejectAll = error => { for (const p of pending.values()) p.reject(error); pending.clear(); };
  async function credential(message) {
    const service = credentials();
    if (!service?.readRecord || !service?.modifyRecord || !service?.deleteRecord) throw new Error('宿主凭据服务未就绪或不支持 records');
    const key = engineCredentialKey(message.ref);
    if (message.method === 'resolve' || message.method === 'describe') {
      const record = await service.readRecord(key);
      const exists = record?.kind === 'api-key' && typeof record.key === 'string';
      return message.method === 'describe' ? { source: exists ? 'local' : undefined } : exists ? { value: record.key, source: 'local' } : undefined;
    }
    if (message.method === 'set') {
      if (typeof message.value !== 'string') throw new Error('渠道凭据必须为字符串');
      await service.modifyRecord(key, () => ({ kind: 'api-key', key: message.value }));
    } else if (message.method === 'unset') await service.deleteRecord(key);
    else throw new Error('不支持的凭据操作');
  }
  async function ensure() {
    if (closed) throw new Error('账号引擎已停止');
    if (starting) return starting;
    readyState = 'starting';
    starting = new Promise((resolve, reject) => {
      const instance = createWorker({
        ...workerOptions, workerData: { dataDir }, execArgv: (workerOptions.execArgv ?? process.execArgv).filter(a => !a.startsWith('--input-type')),
      });
      worker = instance;
      const failed = error => {
        if (worker !== instance || closed) return;
        clearTimeout(timer); readyState = 'failed'; starting = undefined; metadata.clear();
        reject(error); rejectAll(error); logger.warn?.('白饭鱼账号引擎已停止，下次操作将重新启动');
      };
      const timer = setTimeout(() => { failed(new Error('账号引擎启动超时')); void instance.terminate(); }, 30000);
      instance.on('message', message => {
        if (worker !== instance || closed) return;
        if (message.type === 'credential') {
          void credential(message).then(value => { if (worker === instance && !closed) instance.postMessage({ type: 'credential-result', id: message.id, value }); },
            () => { if (worker === instance && !closed) instance.postMessage({ type: 'credential-result', id: message.id, error: '宿主凭据操作失败' }); });
          return;
        }
        if (message.type === 'ready') { clearTimeout(timer); readyState = 'ready'; resolve(); return; }
        if (message.type === 'changed') { onChanged(); return; }
        // Upstream messages can contain account identity and remote response bodies.
        // They stay out of the shared host log; public RPC returns actionable errors.
        if (message.type === 'log') return;
        const p = pending.get(message.id);
        if (!p) return;
        if (message.type === 'chunk') { p.chunk?.(message.chunk); return; }
        if (message.type === 'error') p.reject(Object.assign(new Error(message.message), { code: message.code, statusCode: message.statusCode }));
        else if (message.type === 'result') p.resolve(message.value);
      });
      instance.once('error', failed);
      instance.once('exit', code => { clearTimeout(timer); failed(Object.assign(new Error('账号引擎已退出：' + code), { code: 'ENGINE_EXITED' })); });
      instance.unref();
    }).catch(error => { starting = undefined; if (!closed) readyState = 'failed'; throw error; });
    return starting;
  }
  async function call(type, payload = {}, { signal, chunk, timeoutMs = 120000 } = {}) {
    await ensure();
    if (readyState !== 'ready' || !worker || worker.threadId === -1) throw Object.assign(new Error('账号引擎已退出，请重试操作'), { code: 'ENGINE_EXITED' });
    if (signal?.aborted) throw signal.reason ?? new Error('已取消');
    return new Promise((resolve, reject) => {
      const instance = worker;
      const id = ++sequence;
      let cancelError, cancelTimer;
      const cleanup = () => { pending.delete(id); clearTimeout(timer); clearTimeout(cancelTimer); signal?.removeEventListener('abort', abort); };
      const cancel = error => {
        if (cancelError) return;
        cancelError = error; clearTimeout(timer); instance.postMessage({ type: 'cancel', id });
        // A cancelled promise is not proof the worker has stopped inference.
        // Retain the slot until its final reply; an ignored abort blocks fallback.
        cancelTimer = setTimeout(() => { cleanup(); reject(Object.assign(new Error('未确认渠道已停止请求'), { code: 'CLEANUP_UNCONFIRMED' })); }, 2000);
      };
      const abort = () => cancel(Object.assign(new Error('账号操作已取消'), { code: 'CANCELLED' }));
      const timer = setTimeout(() => cancel(Object.assign(new Error('账号操作超时'), { code: 'TRANSPORT_TIMEOUT' })), timeoutMs);
      pending.set(id, { chunk, resolve: value => { cleanup(); if (cancelError) reject(cancelError); else resolve(value); }, reject: e => { cleanup(); reject(cancelError ?? e); } });
      signal?.addEventListener('abort', abort, { once: true });
      try { instance.postMessage({ type, id, ...payload }); }
      catch (error) { cleanup(); reject(error); }
    });
  }
  return {
    state: () => readyState,
    async rpc(method, payload = {}, signal) {
      const result = await call('rpc', { call: { method, payload } }, { signal, timeoutMs: 120000 });
      if (!result?.ok) throw Object.assign(new Error(result?.error?.message ?? '账号操作失败'), { code: result?.error?.code ?? 'CHANNEL_ACTION_FAILED', userSafe: true });
      return result.value;
    },
    async models({ signal } = {}) {
      const result = await call('models', {}, { signal });
      metadata = new Map(result.rows.map(row => [row.id, { name: row.name, contextWindow: row.context_window, reasoning: row.reasoningConfig, ...(typeof row.vision === 'boolean' ? { vision: row.vision } : {}) }]));
      return result.rows;
    },
    describeModel: id => metadata.get(id) ?? {},
    // Private migration seam; caller supplies only Whitefish-owned records.
    importOwned: accounts => call('import-owned', { accounts }),
    async *stream({ model, payload, signal }) {
      const controller = new AbortController();
      const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      const queue = [];
      let wake, done = false, failure, queuedBytes = 0;
      const completion = call('complete', { request: { model, openAi: payload } }, { signal: combined, timeoutMs: 600000,
        chunk: c => {
          if (controller.signal.aborted) return;
          const bytes = 128 + 2 * ((c.text?.length ?? 0) + (c.argumentsDelta?.length ?? 0));
          if (queuedBytes + bytes > 8 * 1024 * 1024) { failure = Object.assign(new Error('接收端过慢，已停止渠道输出'), { code: 'OUTPUT_BACKPRESSURE' }); controller.abort(); wake?.(); return; }
          queuedBytes += bytes; queue.push({ chunk: c, bytes }); wake?.();
        },
      }).catch(e => { failure ??= e; }).finally(() => { done = true; wake?.(); });
      const tools = new Map();
      let finish;
      try {
        while (!done || queue.length) {
          if (!queue.length) { await new Promise(resolve => { wake = resolve; }); wake = undefined; continue; }
          const item = queue.shift(); queuedBytes -= item.bytes;
          const c = item.chunk;
          if (c.type === 'text-delta') yield { type: 'text', text: c.text };
          else if (c.type === 'reasoning-delta') yield { type: 'reasoning', text: c.text };
          else if (c.type === 'tool-call-delta') {
            const old = tools.get(c.index) ?? {};
            tools.set(c.index, { id: c.id ?? old.id, name: c.name ?? old.name });
            yield { type: 'tool-calls', calls: [{ index: c.index, ...(c.id ? { id: c.id, type: 'function' } : {}), function: { ...(c.name ? { name: c.name } : {}), arguments: c.argumentsDelta ?? '' } }] };
          } else if (c.type === 'usage') yield { type: 'usage', usage: {
            prompt_tokens: c.usage.inputTokens ?? 0, completion_tokens: c.usage.outputTokens ?? 0,
            total_tokens: (c.usage.inputTokens ?? 0) + (c.usage.outputTokens ?? 0),
          } };
          else if (c.type === 'finish') {
            finish = typeof c.reason === 'object' ? c.reason.kind : c.reason;
            if (finish === 'empty') failure = Object.assign(new Error('渠道未返回有效内容'), { code: 'EMPTY_RESPONSE' });
            if (finish === 'error') failure = Object.assign(new Error(c.reason?.failure?.message ?? '渠道返回失败终态'), { code: c.reason?.failure?.code ?? 'CHANNEL_FAILED' });
          }
          else if (c.type === 'error') { failure = Object.assign(new Error(c.message ?? c.error?.message ?? '渠道返回错误'), { code: c.code ?? c.error?.code }); }
        }
        if (failure) {
          const status = failure.statusCode;
          yield { type: 'error', code: signal?.aborted ? 'CANCELLED' : status >= 400 && status <= 599 ? `UPSTREAM_${status}` : failure.code ?? 'CHANNEL_FAILED', message: failure.message };
        } else if (finish) yield { type: 'finish', reason: finish };
        else yield { type: 'error', code: 'STREAM_BROKEN', message: '渠道没有返回完成标记' };
      } finally { controller.abort(); await completion; }
    },
    async close() {
      if (closed) return;
      closed = true; readyState = 'closed'; rejectAll(new Error('账号引擎已停止'));
      if (worker) { worker.postMessage({ type: 'close' }); await new Promise(resolve => { const timer = setTimeout(() => { void worker.terminate().then(resolve); }, 1500); worker.once('exit', () => { clearTimeout(timer); resolve(); }); }); }
    },
  };
}

export function createAccountEngineTransport(engine) {
  return {
    id: 'account-engine', kind: 'account-engine',
    describe: () => ({ id: 'account-engine', kind: 'account-engine', state: engine.state(), independent: true }),
    async listModels({ channel, signal } = {}) {
      try { const rows = await engine.models({ signal }); return { available: true, models: rows.map(r => r.id).filter(id => !channel || id.startsWith(channel + '/')) }; }
      catch (e) { return { available: false, models: [], reason: e.message }; }
    },
    stream: options => engine.stream(options),
  };
}
