// 白饭鱼账号索引：只保存引用与非敏感状态，凭据本体在宿主 credentials 里。
//
// 设计约束（plan §7 凭据、管理与状态存储）：
//   - 账号索引不保存 token / key / 聊天正文，只保存 credentialRef 与状态；
//   - 版本化 + 修订号 + 单写者 + 原子替换；过期页面写入返回冲突；
//   - 请求路径只读内存快照，不在这里做同步磁盘 I/O；
//   - 每个 profile 一个数据目录，互不覆盖。
//
// 这里的 store 只负责「索引」这一件事；凭据读写由调用方注入的 credentials
// 服务完成，登录状态机在 login-flows.js。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const ACCOUNTS_SCHEMA_VERSION = 1;
export const STATE_FILE = 'accounts.json';

/** 凭据键命名空间：与 OFM 的 provider 名完全分开，避免互相读到对方的记录。 */
export const CREDENTIAL_NAMESPACE = 'baifanyu-account';

/**
 * 宿主 credentials 有两个不同的语法，不能混：
 *   - `refs:` 段是环境变量名，`^[A-Za-z_][A-Za-z0-9_]*$`（大写下划线风格）；
 *   - `records:` 段是 `<scope>/<id>`，两段都必须 `^[a-z][a-z0-9-]*$`。
 * 白饭鱼用的是 **records**（`modifyRecord` 是唯一写入路径），所以：
 *   - 命名空间用连字符 `baifanyu-account`（scope 段小写连字符）；
 *   - id 段必须规整——externalId 可能带大写/下划线/数字开头（UUID 如 `01a0…`），
 *     直接拼会在宿主启动解析时把整个 credentials 文件拒掉，credentials 服务
 *     起不来会连环拖垮十一个插件（2026-11-13 实测）。
 * 映射必须确定：同一个 externalId 永远得到同一个 key，凭据才对得上账号。
 */
export function credentialKeyFor(accountId) {
  const id = String(accountId ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+/, '')
    .replace(/-+$/, '');
  const safe = /^[a-z][a-z0-9-]*$/.test(id) && id !== '' ? id : `account-${id}`;
  return `${CREDENTIAL_NAMESPACE}/${safe}`;
}

/**
 * 账号状态词表。
 * `connected` 只表示「凭据已保存」，**不代表调用验证通过**——后者是 `verified`，
 * 两者必须分开呈现（plan §5.2）。
 */
export const ACCOUNT_STATE = Object.freeze({
  CONNECTING: 'connecting',
  CONNECTED: 'connected',
  VERIFIED: 'verified',
  NEEDS_RELOGIN: 'needs-relogin',
  DISABLED: 'disabled',
});

/** 可对外暴露的账号字段白名单：任何不在其中的内容都不会进入索引响应。 */
const PUBLIC_FIELDS = ['id', 'channel', 'label', 'state', 'enabled', 'order', 'credentialRef', 'externalId',
  'createdAt', 'updatedAt', 'expiresAt', 'refreshable', 'lastError', 'lastCheckedAt', 'verifiedAt', 'quota'];

export function publicAccount(account) {
  const out = {};
  for (const key of PUBLIC_FIELDS) if (account[key] !== undefined) out[key] = account[key];
  return out;
}

function emptyDocument() {
  return { version: ACCOUNTS_SCHEMA_VERSION, revision: 0, updatedAt: 0, accounts: [] };
}

/** 读取并校验状态文件；缺失或损坏时返回空文档并带上原因，绝不静默丢账号。 */
export function readAccountsFile(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return { document: emptyDocument(), missing: true, corrupt: false };
    throw error;
  }
  let parsed;
  try { parsed = JSON.parse(text); }
  catch { return { document: emptyDocument(), missing: false, corrupt: true, reason: '状态文件不是合法 JSON' }; }
  if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.accounts)) {
    return { document: emptyDocument(), missing: false, corrupt: true, reason: '状态文件结构不受支持' };
  }
  if (parsed.version !== ACCOUNTS_SCHEMA_VERSION) {
    return { document: emptyDocument(), missing: false, corrupt: true, reason: `状态文件版本 ${parsed.version} 不受支持` };
  }
  return { document: parsed, missing: false, corrupt: false };
}

/** 原子替换：先写临时文件再 rename，避免半截文件。 */
function atomicWrite(file, contents) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temp, contents, { encoding: 'utf8', mode: 0o600 });
  try { fs.renameSync(temp, file); }
  catch (error) { try { fs.unlinkSync(temp); } catch { /* 已消失 */ } throw error; }
}

/**
 * 创建账号索引。
 *
 * @param options.dir 数据目录（每个 profile 一个）
 * @param options.onCorrupt 状态文件损坏时的回调；默认保留原件并继续用空文档，
 *   由调用方决定是否提示用户（不自动清空账号）。
 */
export function createAccountStore({ dir, onCorrupt, now = () => Date.now() } = {}) {
  const file = path.join(dir, STATE_FILE);
  // 内存快照：请求路径只读它。写操作才落盘。
  let snapshot = null;
  let writeChain = Promise.resolve();

  const load = () => {
    if (snapshot !== null) return snapshot;
    const result = readAccountsFile(file);
    if (result.corrupt) {
      // 保留原件，改名留证而不是覆盖——用户可能还要从里面捞账号。
      try { fs.renameSync(file, `${file}.corrupt-${now()}`); } catch { /* 保留失败就留在原地 */ }
      onCorrupt?.(result.reason);
    }
    snapshot = result.document;
    return snapshot;
  };

  const persist = document => {
    atomicWrite(file, JSON.stringify(document, null, 2) + '\n');
  };

  /** 串行化写入：同一进程内只有一个写者，避免并发写互相覆盖。 */
  const mutate = mutator => {
    writeChain = writeChain.then(() => {
      const current = load();
      const next = mutator({ ...current, accounts: current.accounts.map(a => ({ ...a })) });
      if (next === undefined) return current; // 无变化
      const document = {
        ...next,
        version: ACCOUNTS_SCHEMA_VERSION,
        revision: current.revision + 1,
        updatedAt: now(),
      };
      persist(document);
      snapshot = document;
      return document;
    });
    return writeChain;
  };

  return {
    file,
    /** 只读快照（深拷贝副本，调用方改不到内部状态）。 */
    list() {
      const document = load();
      return {
        revision: document.revision,
        accounts: document.accounts.map(account => ({ ...account })),
      };
    },
    listPublic() {
      return this.list().accounts.map(publicAccount);
    },
    get(id) {
      const account = load().accounts.find(entry => entry.id === id);
      return account === undefined ? undefined : { ...account };
    },
    getByChannel(channel) {
      return load().accounts.filter(entry => entry.channel === channel).map(entry => ({ ...entry }));
    },

    /**
     * 新增账号。同一 (channel, externalId) 已存在时返回既有账号并标记 duplicate——
     * 重复回调、旧 flow 的迟到成功都靠这一条拦住（plan §5.2）。
     */
    add({ channel, externalId, label, credentialRef, state = ACCOUNT_STATE.CONNECTED, expiresAt = 0, refreshable = false, quota }) {
      let outcome;
      return mutate(document => {
        const existing = document.accounts.find(entry =>
          entry.channel === channel && (entry.externalId === externalId || (externalId !== undefined && entry.id === externalId)));
        if (existing !== undefined) {
          outcome = { duplicate: true, account: { ...existing } };
          return undefined; // 不写盘
        }
        const account = {
          id: crypto.randomUUID(),
          channel,
          ...(externalId === undefined ? {} : { externalId }),
          label: label ?? channel,
          state,
          enabled: true,
          order: document.accounts.length,
          credentialRef,
          createdAt: now(),
          updatedAt: now(),
          expiresAt,
          refreshable,
          ...(quota === undefined ? {} : { quota }),
        };
        document.accounts.push(account);
        outcome = { duplicate: false, account: { ...account } };
        return document;
      }).then(() => outcome);
    },

    /** 按修订号写入：revision 不匹配说明页面拿的是过期快照，返回冲突而不覆盖。 */
    update(id, patch, { expectedRevision } = {}) {
      let outcome;
      return mutate(document => {
        if (expectedRevision !== undefined && expectedRevision !== document.revision) {
          outcome = { conflict: true, revision: document.revision };
          return undefined;
        }
        const index = document.accounts.findIndex(entry => entry.id === id);
        if (index < 0) { outcome = { missing: true }; return undefined; }
        const allowed = {};
        for (const key of ['label', 'state', 'enabled', 'order', 'expiresAt', 'refreshable', 'lastError', 'lastCheckedAt', 'verifiedAt', 'quota', 'credentialRef', 'externalId']) {
          if (patch[key] !== undefined) allowed[key] = patch[key];
        }
        document.accounts[index] = { ...document.accounts[index], ...allowed, updatedAt: now() };
        outcome = { account: { ...document.accounts[index] } };
        return document;
      }).then(() => outcome);
    },

    remove(id) {
      let removed;
      return mutate(document => {
        const index = document.accounts.findIndex(entry => entry.id === id);
        if (index < 0) { removed = undefined; return undefined; }
        removed = { ...document.accounts[index] };
        document.accounts.splice(index, 1);
        return document;
      }).then(() => removed);
    },

    /** 重排序：按给定 id 顺序重排，未列出的保持在末尾原相对顺序。 */
    reorder(ids) {
      return mutate(document => {
        const rank = new Map(ids.map((id, index) => [id, index]));
        document.accounts.sort((a, b) => {
          const ra = rank.get(a.id) ?? Number.MAX_SAFE_INTEGER;
          const rb = rank.get(b.id) ?? Number.MAX_SAFE_INTEGER;
          return ra - rb || a.order - b.order;
        });
        document.accounts.forEach((account, index) => { account.order = index; });
        return document;
      }).then(() => this.list());
    },
  };
}
