// P1-1 账号与授权边界：索引、凭据引用、登录状态机。
//
// 全部用假渠道与假凭据服务验证，不触网、不碰真实账号：
//   - 授权接口立即返回，不阻塞；
//   - pending / succeeded / failed / expired / cancelled 五态可观察；
//   - 取消真正释放渠道资源；
//   - 重复提交、取消后迟到成功、旧 flow 都不能重复保存账号；
//   - 并发刷新单飞；
//   - 索引只存引用、不存凭据；损坏文件保留原件；修订号冲突可见。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  createAccountStore, ACCOUNT_STATE, credentialKeyFor, publicAccount, readAccountsFile, STATE_FILE,
} from '../src/accounts/store.js';
import { createLoginFlowManager, createSingleFlight, FLOW_STATE } from '../src/accounts/login-flows.js';

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bfy-accounts-'));

// ── 账号索引 ─────────────────────────────────────────────────────────────────

test('账号索引：只保存引用，不保存凭据；对外字段有白名单', async () => {
  const dir = tmpDir();
  const store = createAccountStore({ dir });
  const created = await store.add({
    channel: 'qodercn', externalId: 'user-1', label: '我的 Qoder CN',
    credentialRef: credentialKeyFor('acc-1'), expiresAt: 123,
  });
  assert.equal(created.duplicate, false);
  assert.equal(created.account.credentialRef, 'baifanyu-account/acc-1');
  assert.equal(created.account.state, ACCOUNT_STATE.CONNECTED);

  // 落盘内容里不能出现任何形似 token 的字段
  const raw = fs.readFileSync(path.join(dir, STATE_FILE), 'utf8');
  assert.equal(/access_token|refresh_token|"secret"|"key"/.test(raw), false, '索引不得保存凭据');

  const publicList = store.listPublic();
  assert.equal(publicList.length, 1);
  assert.equal(publicList[0].credentialRef, 'baifanyu-account/acc-1');
  // externalId 现在是对外展示字段（账号行显示昵称/id），不是凭据
  assert.equal(publicList[0].externalId, 'user-1');
});

test('账号索引：同一 (channel, externalId) 重复添加返回既有账号，不重复写', async () => {
  const dir = tmpDir();
  const store = createAccountStore({ dir });
  const first = await store.add({ channel: 'qodercn', externalId: 'u1', credentialRef: 'r1' });
  const revisionAfterFirst = store.list().revision;
  const second = await store.add({ channel: 'qodercn', externalId: 'u1', credentialRef: 'r2' });
  assert.equal(second.duplicate, true);
  assert.equal(second.account.id, first.account.id);
  assert.equal(store.list().revision, revisionAfterFirst, '重复添加不应产生新修订');
  assert.equal(store.list().accounts.length, 1);
});

test('账号索引：修订号不匹配时返回冲突，不覆盖', async () => {
  const dir = tmpDir();
  const store = createAccountStore({ dir });
  const { account } = await store.add({ channel: 'trae', externalId: 'u', credentialRef: 'r' });
  const stale = store.list().revision;
  await store.update(account.id, { label: 'first' });
  const conflict = await store.update(account.id, { label: 'stale-write' }, { expectedRevision: stale });
  assert.equal(conflict.conflict, true, '过期页面写入必须报冲突');
  assert.equal(store.get(account.id).label, 'first', '冲突写入不得生效');
  const fresh = await store.update(account.id, { label: 'second' }, { expectedRevision: store.list().revision });
  assert.equal(fresh.account.label, 'second');
});

test('账号索引：状态文件损坏时保留原件，不静默清空', () => {
  const dir = tmpDir();
  const file = path.join(dir, STATE_FILE);
  fs.writeFileSync(file, '{broken');
  const notices = [];
  const store = createAccountStore({ dir, onCorrupt: reason => notices.push(reason) });
  assert.deepEqual(store.list().accounts, []);
  assert.equal(notices.length, 1, '必须回调告知损坏');
  const kept = fs.readdirSync(dir).filter(name => name.startsWith(`${STATE_FILE}.corrupt-`));
  assert.equal(kept.length, 1, '原件应改名保留');
});

test('账号索引：重排序按给定顺序生效', async () => {
  const dir = tmpDir();
  const store = createAccountStore({ dir });
  const a = (await store.add({ channel: 'qodercn', externalId: 'a', credentialRef: 'r' })).account;
  const b = (await store.add({ channel: 'qodercn', externalId: 'b', credentialRef: 'r' })).account;
  const c = (await store.add({ channel: 'trae', externalId: 'c', credentialRef: 'r' })).account;
  await store.reorder([c.id, a.id, b.id]);
  assert.deepEqual(store.list().accounts.map(x => x.externalId), ['c', 'a', 'b']);
  assert.deepEqual(store.list().accounts.map(x => x.order), [0, 1, 2]);
});

// ── 登录状态机 ───────────────────────────────────────────────────────────────

function makeBegin({ method = 'device', loginUrl = 'https://example.test/auth', userCode = 'ABCD-1234', wait, dispose } = {}) {
  const disposals = [];
  return {
    disposals,
    begin: () => Promise.resolve({
      method, loginUrl, userCode,
      wait,
      dispose: () => { disposals.push(Date.now()); dispose?.(); },
    }),
  };
}

test('授权：start 立即返回 flowId/URL/过期时间，不等用户完成', async () => {
  let resolveWait;
  const wait = new Promise(resolve => { resolveWait = resolve; });
  const { begin } = makeBegin({ wait });
  const manager = createLoginFlowManager({ ttlMs: 60_000 });
  const started = await manager.start({ channel: 'qodercn', owner: 'profile-a', begin });
  assert.match(started.flowId, /^[0-9a-f-]{36}$/);
  assert.equal(started.state, FLOW_STATE.PENDING);
  assert.equal(started.loginUrl, 'https://example.test/auth');
  assert.equal(started.method, 'device');
  assert.ok(started.expiresAt > started.createdAt);
  // 仍在 pending：不等 wait 也返回了
  assert.equal(manager.get(started.flowId).state, FLOW_STATE.PENDING);
  resolveWait({ credential: 'c', externalId: 'u1' });
  await delay(10);
  assert.equal(manager.get(started.flowId).state, FLOW_STATE.SUCCEEDED);
});

test('授权：取消真正调用渠道 dispose，之后迟到的成功被丢弃', async () => {
  let resolveWait;
  const wait = new Promise(resolve => { resolveWait = resolve; });
  const { begin, disposals } = makeBegin({ wait });
  const manager = createLoginFlowManager({ ttlMs: 60_000 });
  const started = await manager.start({ channel: 'qodercn', owner: 'p', begin });

  assert.equal(manager.cancel(started.flowId, { owner: 'p' }), true);
  assert.equal(disposals.length, 1, '取消必须释放渠道资源');
  assert.equal(manager.get(started.flowId).state, FLOW_STATE.CANCELLED);

  // 迟到成功
  resolveWait({ credential: 'c', externalId: 'u1' });
  await delay(10);
  assert.equal(manager.get(started.flowId).state, FLOW_STATE.CANCELLED, '取消后不得被迟到结果改写');

  // 重复取消是幂等的
  assert.equal(manager.cancel(started.flowId, { owner: 'p' }), false);
  assert.equal(disposals.length, 1, '重复取消不应重复释放');
});

test('授权：过期自动落定为 expired 并释放资源', async () => {
  const wait = new Promise(() => {}); // 永不完成
  const { begin, disposals } = makeBegin({ wait });
  const manager = createLoginFlowManager({ ttlMs: 60 });
  const started = await manager.start({ channel: 'trae', owner: 'p', begin });
  await delay(120);
  assert.equal(manager.get(started.flowId).state, FLOW_STATE.EXPIRED);
  assert.equal(disposals.length, 1);
});

test('授权：渠道返回不可保存的东西时落定为 failed', async () => {
  const { begin } = makeBegin({ wait: Promise.resolve({ credential: '' }) });
  const manager = createLoginFlowManager();
  const started = await manager.start({ channel: 'trae', owner: 'p', begin });
  await delay(10);
  const flow = manager.get(started.flowId);
  assert.equal(flow.state, FLOW_STATE.FAILED);
  assert.ok(flow.error.length > 0);
});

test('授权：同一个 flow 只能提交一次，重复回调不会重复保存账号', async () => {
  const { begin } = makeBegin({ wait: Promise.resolve({ credential: 'cred', externalId: 'u1' }) });
  const manager = createLoginFlowManager();
  const started = await manager.start({ channel: 'qodercn', owner: 'p', begin });
  await delay(10);

  let writes = 0;
  const commit = async () => { writes += 1; return { accountId: 'acc-1' }; };
  const [first, second] = await Promise.all([
    manager.commit(started.flowId, { owner: 'p', commit }),
    manager.commit(started.flowId, { owner: 'p', commit }),
  ]);
  assert.equal(writes, 1, '并发提交只能写一次');
  assert.equal([first, second].filter(r => r.ok).length, 1);
  const again = await manager.commit(started.flowId, { owner: 'p', commit });
  assert.equal(again.ok, false);
  assert.equal(again.reason, 'already-committed');
  assert.equal(writes, 1);
});

test('授权：已取消的 flow 不能被提交', async () => {
  const wait = new Promise(() => {});
  const { begin } = makeBegin({ wait });
  const manager = createLoginFlowManager();
  const started = await manager.start({ channel: 'trae', owner: 'p', begin });
  manager.cancel(started.flowId, { owner: 'p' });
  const result = await manager.commit(started.flowId, { owner: 'p', commit: async () => ({ accountId: 'x' }) });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'flow-cancelled');
});

test('授权：所有者隔离——别的 profile 看不到也提交不了', async () => {
  const { begin } = makeBegin({ wait: Promise.resolve({ credential: 'c', externalId: 'u' }) });
  const manager = createLoginFlowManager();
  const started = await manager.start({ channel: 'qodercn', owner: 'profile-a', begin });
  await delay(10);
  assert.equal(manager.get(started.flowId, { owner: 'profile-b' }), undefined, '跨 profile 不可见');
  assert.equal(manager.cancel(started.flowId, { owner: 'profile-b' }), false);
  const denied = await manager.commit(started.flowId, { owner: 'profile-b', commit: async () => ({ accountId: 'x' }) });
  assert.equal(denied.ok, false);
  assert.equal(denied.reason, 'flow-not-owned');
  const own = await manager.commit(started.flowId, { owner: 'profile-a', commit: async () => ({ accountId: 'ok' }) });
  assert.equal(own.ok, true);
});

test('授权：提交失败允许重试，不会被永久占位', async () => {
  const { begin } = makeBegin({ wait: Promise.resolve({ credential: 'c', externalId: 'u' }) });
  const manager = createLoginFlowManager();
  const started = await manager.start({ channel: 'qodercn', owner: 'p', begin });
  await delay(10);
  const failed = await manager.commit(started.flowId, { owner: 'p', commit: async () => { throw new Error('disk full'); } });
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, 'commit-failed');
  const retried = await manager.commit(started.flowId, { owner: 'p', commit: async () => ({ accountId: 'acc' }) });
  assert.equal(retried.ok, true);
});

test('授权：disposeAll 取消全部流程（插件停用）', async () => {
  const { begin, disposals } = makeBegin({ wait: new Promise(() => {}) });
  const manager = createLoginFlowManager();
  const a = await manager.start({ channel: 'qodercn', owner: 'p', begin });
  const b = await manager.start({ channel: 'trae', owner: 'p', begin });
  manager.disposeAll();
  assert.equal(manager.get(a.flowId), undefined);
  assert.equal(manager.get(b.flowId), undefined);
  assert.equal(disposals.length, 2);
});

// ── 刷新单飞 ─────────────────────────────────────────────────────────────────

test('刷新单飞：同账号并发刷新只运行一次', async () => {
  const run = createSingleFlight();
  let calls = 0;
  const refresh = () => run('acc-1', async () => { calls += 1; await delay(20); return `token-${calls}`; });
  const [a, b, c] = await Promise.all([refresh(), refresh(), refresh()]);
  assert.equal(calls, 1, '并发刷新必须共享一次执行');
  assert.equal(a, b);
  assert.equal(b, c);
  // 完成后允许再次刷新（不能被缓存成永久值）
  await refresh();
  assert.equal(calls, 2);
});

test('刷新单飞：失败会释放占位，后续调用可重试', async () => {
  const run = createSingleFlight();
  let calls = 0;
  const refresh = () => run('acc-2', async () => { calls += 1; if (calls === 1) throw new Error('boom'); return 'ok'; });
  await assert.rejects(refresh(), /boom/);
  assert.equal(await refresh(), 'ok');
  assert.equal(calls, 2);
});

// ── 索引 + 状态机联动：完整的「授权→提交→账号出现」 ──────────────────────────

test('端到端（假渠道）：授权成功→提交一次→索引出现已连接账号，凭据只留引用', async () => {
  const dir = tmpDir();
  const store = createAccountStore({ dir });
  const manager = createLoginFlowManager();
  const credentialStore = new Map();

  const { begin } = makeBegin({
    wait: Promise.resolve({ credential: 'SESSION-JSON', externalId: 'user-42', label: 'Qoder CN', expiresAt: 999, refreshable: true }),
  });
  const started = await manager.start({ channel: 'qodercn', owner: 'p', begin });
  await delay(10);

  const committed = await manager.commit(started.flowId, {
    owner: 'p',
    commit: async flow => {
      const ref = credentialKeyFor(crypto.randomUUID());
      // 凭据进宿主服务（此处用 Map 代替），索引只拿引用
      credentialStore.set(ref, flow.result.credential);
      const { account } = await store.add({
        channel: flow.channel, externalId: flow.result.externalId, label: flow.result.label,
        credentialRef: ref, expiresAt: flow.result.expiresAt, refreshable: flow.result.refreshable,
      });
      return { accountId: account.id };
    },
  });
  assert.equal(committed.ok, true);

  const accounts = store.listPublic();
  assert.equal(accounts.length, 1);
  assert.equal(accounts[0].label, 'Qoder CN');
  assert.equal(accounts[0].state, ACCOUNT_STATE.CONNECTED);
  assert.equal(accounts[0].verifiedAt, undefined, '连接成功不等于调用验证通过');
  // 索引里没有凭据本体
  assert.equal(JSON.stringify(accounts).includes('SESSION-JSON'), false);
  // 凭据确实存进了「宿主服务」
  assert.equal([...credentialStore.values()][0], 'SESSION-JSON');

  // 第二个 flow 拿到同一个账号时被去重拦住
  const second = await manager.start({ channel: 'qodercn', owner: 'p', begin: makeBegin({ wait: Promise.resolve({ credential: 'X', externalId: 'user-42' }) }).begin });
  await delay(10);
  const again = await manager.commit(second.flowId, {
    owner: 'p',
    commit: async flow => {
      const { account, duplicate } = await store.add({ channel: flow.channel, externalId: flow.result.externalId, credentialRef: 'other' });
      return { accountId: account.id, duplicate };
    },
  });
  assert.equal(again.ok, true);
  assert.equal(store.listPublic().length, 1, '同一账号不得因再次登录而重复入库');
});

test('publicAccount 不泄漏白名单之外的字段', () => {
  const projected = publicAccount({
    id: 'a', channel: 'qodercn', credentialRef: 'r',
    internalToken: 'secret-token', externalId: 'user-9',
  });
  assert.equal('internalToken' in projected, false);
  // externalId 是展示字段（账号行显示昵称/id 用），且不是凭据，允许出白名单。
  assert.equal(projected.externalId, 'user-9');
});

test('readAccountsFile：版本不支持时按损坏处理而不是猜测', () => {
  const dir = tmpDir();
  const file = path.join(dir, STATE_FILE);
  fs.writeFileSync(file, JSON.stringify({ version: 99, revision: 1, accounts: [] }));
  const result = readAccountsFile(file);
  assert.equal(result.corrupt, true);
  assert.match(result.reason, /版本/);
});

test('凭据引用：externalId 规整成宿主可接受的 key 片段（小写字母开头）', async () => {
  const { credentialKeyFor } = await import('../src/accounts/store.js');
  // 数字开头的 UUID 必须加前缀，否则宿主整体拒绝 credentials 文件
  const uuid = credentialKeyFor('01a0dd5b-38e5-7bed-bcbb-80a1499a13ac');
  assert.equal(uuid, 'baifanyu-account/account-01a0dd5b-38e5-7bed-bcbb-80a1499a13ac');
  assert.match(uuid.split('/')[1], /^[a-z][a-z0-9-]*$/);
  // 确定性：同一个 externalId 两次结果一致（凭据要对得上账号）
  assert.equal(credentialKeyFor('User_01@x'), credentialKeyFor('User_01@x'));
  const normalized = credentialKeyFor('User_01@x');
  assert.equal(normalized, 'baifanyu-account/user-01-x');
});