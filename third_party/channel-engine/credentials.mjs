import { parentPort } from 'node:worker_threads';

// Credentials remain in the host records service. Never create a plaintext file.
export function createCredentials() {
  let next = 0, closed = false;
  const pending = new Map();
  const handler = message => {
    if (message.type !== 'credential-result') return;
    const item = pending.get(message.id);
    if (!item) return;
    pending.delete(message.id); clearTimeout(item.timer);
    if (message.error) item.reject(new Error(message.error)); else item.resolve(message.value);
  };
  parentPort.on('message', handler);
  const call = (method, ref, value) => new Promise((resolve, reject) => {
    if (closed) { reject(new Error('凭据服务已停止')); return; }
    const id = ++next;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('宿主凭据操作超时')); }, 30000);
    pending.set(id, { resolve, reject, timer });
    parentPort.postMessage({ type: 'credential', id, method, ref, value });
  });
  return {
    resolve: ref => call('resolve', ref), describe: ref => call('describe', ref),
    set: (ref, value) => call('set', ref, value), unset: ref => call('unset', ref),
    dispose() { closed = true; parentPort.off('message', handler); for (const p of pending.values()) { clearTimeout(p.timer); p.reject(new Error('凭据服务已停止')); } pending.clear(); },
  };
}
