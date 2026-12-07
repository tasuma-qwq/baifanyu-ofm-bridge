import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

/** Persist user intent; disposal stops the listener without changing that intent. */
export function createManagedGateway({ file, catalog, open, onError = () => {} }) {
  let server, desired = false, closed = false, error = '', corrupt = false;
  let operations = Promise.resolve();
  const status = () => ({ running: Boolean(server), enabled: desired, host: server?.host, port: server?.port, models: server?.lanes ?? [], ...(error ? { error } : {}) });
  const save = async enabled => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    if (corrupt) { await fs.copyFile(file, file + '.invalid-' + Date.now()); corrupt = false; }
    const temp = file + '.' + crypto.randomUUID() + '.tmp';
    try { await fs.writeFile(temp, JSON.stringify({ version: 1, enabled }) + '\n', { mode: 0o600, flag: 'wx' }); await fs.rename(temp, file); }
    finally { await fs.unlink(temp).catch(() => {}); }
  };
  const startListener = async () => {
    if (closed) throw new Error('反代服务已停止');
    if (server) return;
    const models = await catalog();
    if (closed) throw new Error('反代服务已停止');
    if (!models.length) throw Object.assign(new Error('先连接账号并开启模型，反代会使用这些账号模型。'), { code: 'NO_ACCOUNT_MODELS', userSafe: true });
    server = await open(models); error = '';
    if (closed) { await server.stop(); server = undefined; throw new Error('反代服务已停止'); }
  };
  const ready = (async () => {
    try {
      const state = JSON.parse(await fs.readFile(file, 'utf8'));
      if (state.version !== 1 || typeof state.enabled !== 'boolean') throw new Error('INVALID_STATE');
      desired = state.enabled;
    } catch (e) {
      if (e.code !== 'ENOENT') { corrupt = true; error = '反代偏好读取失败，已保留原文件；请重新设置启停。'; onError(error); }
    }
    if (desired && !closed) try { await startListener(); } catch (e) { error = e.userSafe ? e.message : '反代恢复失败，请重试启用。'; onError(error); }
  })();
  const queue = action => {
    const task = operations.then(() => ready).then(action);
    operations = task.catch(() => {}); return task;
  };
  return {
    ready, status,
    setKey: key => server?.setKey(key),
    start: () => queue(async () => {
      await startListener();
      try { await save(true); desired = true; }
      catch (e) { await server.stop(); server = undefined; throw e; }
      return status();
    }),
    stop: () => queue(async () => { await save(false); desired = false; if (server) await server.stop(); server = undefined; error = ''; return status(); }),
    updateCatalog: () => queue(async () => {
      if (closed) return status();
      if (server) { const models = await catalog(); server.lanes.splice(0, server.lanes.length, ...models); }
      else if (desired) try { await startListener(); } catch (e) { error = e.userSafe ? e.message : '反代等待账号恢复'; }
      return status();
    }),
    dispose: () => { closed = true; return queue(async () => { if (server) await server.stop(); server = undefined; }); },
  };
}
