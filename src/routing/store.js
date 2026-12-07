import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const bad = message => Object.assign(new Error(message), { code: 'ROUTE_INVALID', userSafe: true });
export const STRATEGIES = ['fallback', 'round-robin'];
export function validateRoute(input, existing) {
  if (!input || typeof input !== 'object') throw bad('链路配置必须为对象');
  const name = String(input.name ?? '').trim();
  if (!name || name.length > 80) throw bad('名称为必填项，最多 80 字符');
  if (!STRATEGIES.includes(input.strategy)) throw bad('不支持的链路策略');
  if (typeof input.enabled !== 'boolean') throw bad('启用状态必须为布尔值');
  if (!Array.isArray(input.members) || input.members.length < 1 || input.members.length > 16) throw bad('每条链路需要 1–16 个成员');
  const members = input.members.map(id => {
    if (typeof id !== 'string' || !/^[A-Za-z0-9._:/-]{1,200}$/.test(id) || /^(?:combo:|baifanyu\/|our-free-model)/.test(id)) throw bad('只允许账号模型，不能嵌套链路或引用匿名免费池');
    return id;
  });
  if (new Set(members).size !== members.length) throw bad('链路成员不能重复');
  const firstContentMs = input.firstContentMs ?? 45000;
  const totalMs = input.totalMs ?? 180000;
  const stickyLimit = input.stickyLimit ?? 1;
  if (!Number.isInteger(stickyLimit) || stickyLimit < 1 || stickyLimit > 100) throw bad('轮询连续使用次数必须为 1–100');
  if (!Number.isInteger(firstContentMs) || firstContentMs < 1000 || firstContentMs > 180000) throw bad('首个内容等待时间必须为 1–180 秒');
  if (!Number.isInteger(totalMs) || totalMs < firstContentMs || totalMs > 600000) throw bad('总等待时间须不少于首个内容期限，最多 600 秒');
  return { id: existing?.id ?? 'combo:' + crypto.randomUUID(), name, strategy: input.strategy, enabled: input.enabled, members, firstContentMs, totalMs, stickyLimit };
}

/** File I/O occurs only at initialization and explicit edit actions. Runtime reads detached memory. */
export function createRouteStore({ file }) {
  let state = { version: 1, revision: 0, routes: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed.version !== 1 || !Number.isInteger(parsed.revision) || !Array.isArray(parsed.routes)) throw bad('链路配置格式异常，保留原文件');
    state = { version: 1, revision: parsed.revision, routes: parsed.routes.map(r => {
      if (typeof r.id !== 'string' || !/^combo:[a-z0-9-]{1,80}$/.test(r.id)) throw bad('链路 ID 格式异常');
      return validateRoute(r, r);
    }) };
    if (new Set(state.routes.map(r => r.id)).size !== state.routes.length) throw bad('链路 ID 重复');
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const read = () => structuredClone(state);
  let tail = Promise.resolve();
  const write = (revision, mutate) => {
    const operation = tail.then(async () => {
      if (!Number.isInteger(revision) || revision !== state.revision) throw Object.assign(new Error('链路已在另一页面修改，请刷新后重试。'), { code: 'ROUTE_CONFLICT', userSafe: true });
      const next = read(); mutate(next.routes); next.revision++;
      await fsp.mkdir(path.dirname(file), { recursive: true });
      const temporary = file + '.' + crypto.randomUUID() + '.tmp';
      try { await fsp.writeFile(temporary, JSON.stringify(next, null, 2) + '\n', { mode: 0o600, flag: 'wx' }); await fsp.rename(temporary, file); }
      catch(error) { await fsp.unlink(temporary).catch(() => {}); throw error; }
      state = next; return read();
    });
    tail = operation.catch(() => {}); return operation;
  };
  return { file, read,
    save: (input, revision) => write(revision, rows => {
      const existing = input.id ? rows.find(r => r.id === input.id) : undefined;
      if (input.id && !existing) throw bad('链路不存在，请刷新后重试');
      if (!existing && rows.length >= 64) throw bad('最多保存 64 条链路');
      const route = validateRoute(input, existing);
      if (existing) rows[rows.findIndex(r => r.id === existing.id)] = route; else rows.push(route);
    }),
    remove: (id, revision) => write(revision, rows => { const index = rows.findIndex(r => r.id === id); if(index < 0) throw bad('链路不存在'); rows.splice(index, 1); }),
  };
}

export function routeViews(routes, entries) {
  const byId = new Map(entries.filter(e => !e.routeId).map(e => [e.id, e]));
  return routes.map(route => {
    const resolved = route.members.map(id => byId.get(id)).filter(Boolean);
    const missing = route.members.filter(id => !byId.has(id));
    const minimum = field => resolved.length && resolved.every(e => Number.isFinite(e[field]) && e[field] > 0) ? Math.min(...resolved.map(e => e[field])) : null;
    const vision = resolved.length && resolved.every(e => e.vision === true) ? true : resolved.some(e => e.vision === false) ? false : null;
    return { ...route, resolved, missing, available: route.enabled && resolved.length > 0,
      capabilities: { contextWindow: minimum('contextWindow'), maxOutput: minimum('maxOutput'), vision } };
  });
}
