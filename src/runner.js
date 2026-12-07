import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { selectSessionRoute } from './session-route.js';
import { createLaneLedger, classifyLaneFailure, laneKey } from './model-lanes.js';
import { createInferenceAudit } from './inference-audit.js';
import { createTurnStallGuard } from './turn-stall-guard.js';
import { acquireStateLock } from './configuration.js';
import { hostError, redact } from './dsh-client.js';

// A local deadline can stop waiting even if a host implementation ignores its
// signal. The abandoned promise remains observed; a late reply is not success.
async function waitForOperation(operation, signal) {
  signal.throwIfAborted();
  let onAbort;
  const pending = Promise.resolve().then(() => {
    signal.throwIfAborted();
    return operation();
  });
  const stopped = new Promise((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
  try {
    const value = await Promise.race([pending, stopped]);
    signal.throwIfAborted();
    return value;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

export async function selectWithFailover(options) {
  for (let attempt = 0; attempt < 2; attempt++) {
    options.signal?.throwIfAborted();
    try { return await selectSessionRoute(options); }
    catch (error) {
      options.signal?.throwIfAborted();
      const failure = classifyLaneFailure(error);
      if (!failure || !error.route || !options.ledger) throw error;
      options.ledger.cool(laneKey(error.route), { ...failure, reason: failure.kind });
      if (attempt === 1) throw error;
    }
  }
}

/** One owned, isolated session; no prompts or tool arguments in local metadata.
 * Selection failures may fail over before submission. After submission the
 * runner never replays, including lost replies and uncertain cancellation.
 */
export async function runOneTurn({ client, config, stateDir, prompt, task = 'chat', timeoutMs = 90000, agentPreset, signal } = {}) {
  if (config?.enabled !== true) throw hostError('请先运行 setup 并确认自己的渠道', 'ROUTING_DISABLED');
  if (typeof prompt !== 'string' || !prompt.trim()) throw hostError('提示词不能为空', 'EMPTY_PROMPT');
  if (!Number.isFinite(timeoutMs) || timeoutMs < 100 || timeoutMs > 600000) throw hostError('timeoutMs 必须在 100—600000 毫秒之间', 'INVALID_TIMEOUT');
  if (signal?.aborted) throw hostError('用户已停止本次任务', 'ABORTED');
  const unlock = acquireStateLock(stateDir);
  const controller = new AbortController();
  const workSignal = controller.signal;
  const userAbort = () => controller.abort(hostError('用户已停止本次任务', 'ABORTED'));
  signal?.addEventListener('abort', userAbort, { once: true });
  if (signal?.aborted) userAbort();
  // One work budget covers catalog, setup, selection, follow baseline, prompt
  // acknowledgement and inference. Cleanup has a separate, short shared budget.
  const deadline = setTimeout(() => controller.abort(hostError('已达到本任务总等待期限', 'RUN_TIMEOUT')), timeoutMs);
  const work = operation => waitForOperation(operation, workSignal);
  const runId = randomUUID();
  const workDir = path.join(stateDir, 'workspaces', runId);
  let audit, ledger;
  let sessionId, route, subscription, guard, auditId, submitted = false, completed = false, terminal = false, hadToolCall = false;
  let creationAttempted = false;
  let outcome, runError;
  let previousDefault, restoreDefault = false;
  let resolveDone;
  const done = new Promise(resolve => { resolveDone = resolve; });
  const text = [];
  const seen = new Set();
  let requestProvider;
  const finish = value => { if (!terminal) { terminal = true; resolveDone(value); } };
  const pendingFile = path.join(stateDir, `${runId}.json`);
  const persist = status => fs.writeFileSync(pendingFile, JSON.stringify({ runId, sessionId, task, route, status, submitted, hadToolCall,
    ...(creationAttempted ? { sessionCreation: sessionId ? 'confirmed' : 'unconfirmed' } : {}) }, null, 2) + '\n', { mode: 0o600 });
  const abort = () => finish({ error: workSignal.reason });
  workSignal.addEventListener('abort', abort, { once: true });
  try {
    fs.mkdirSync(workDir, { recursive: true });
    audit = createInferenceAudit({ file: path.join(stateDir, 'audit.jsonl') });
    ledger = createLaneLedger({ file: path.join(stateDir, 'model-lanes.json'), policy: () => config.dsh,
      log: message => { throw hostError(message, 'STATE_PERSISTENCE_FAILED'); } });
    const catalog = await work(() => client.catalog(workSignal));
    previousDefault = catalog.default;
    const session = await work(() => {
      creationAttempted = true;
      persist('creating-session');
      return client.rpc('session/create', { cwd: workDir, ...(agentPreset ? { agentPreset } : {}) }, workSignal);
    });
    sessionId = session?.sessionId;
    if (typeof sessionId !== 'string' || !sessionId) throw hostError('DSH 未确认新会话创建成功', 'SESSION_CREATE_FAILED');
    // A user-pinned title suppresses DSH's automatic title LLM. Without this a
    // nominal one-prompt smoke test can silently cause an auxiliary model call.
    await work(() => client.rpc('session/rename', { sessionId, title: 'OFM text verification' }, workSignal));
    restoreDefault = true;
    const selectionApi = { callUnary: (method, payload) => {
      route = { provider: payload.provider, model: payload.model, ...(payload.reasoningEffort ? { reasoningEffort: payload.reasoningEffort } : {}) };
      return work(() => client.callUnary(method, payload, workSignal));
    } };
    route = await work(() => selectWithFailover({ api: selectionApi, sessionId, config, catalog, ledger, task, signal: workSignal }));
    // DSH's public selectModel endpoint also saves the deployment default.
    // Restore only if it still names our route; never overwrite a later user choice.
    persist('selected');
    guard = createTurnStallGuard({ stallMs: 45000, maxModelMs: timeoutMs,
      onStall: () => controller.abort(hostError('模型阶段无有效输出', 'TURN_STALL')) });
    subscription = await work(async () => {
      const follower = await client.follow(sessionId, event => {
      if (!submitted || terminal) return;
      if (event?.seq != null) {
        if (seen.has(event.seq)) return;
        seen.add(event.seq);
      }
      guard.observe(sessionId, event);
      const data = event.data ?? {};
      if (event.type === 'request/header') requestProvider = data.header?.config?.provider;
      if (event.type === 'tool/call') {
        hadToolCall = true;
        controller.abort(hostError('发现工具调用，已请求停止；可能已产生副作用，不会自动重放', 'TOOL_CALL_BLOCKED'));
      } else if (event.type === 'assistant/message') {
        for (const block of data.message?.content ?? []) if (block.type === 'text' && typeof block.text === 'string') text.push(block.text);
      } else if (event.type === 'turn/end') {
        if (data.reason?.kind === 'completed') finish({ ok: true });
        else finish({ error: hostError(redact(data.reason?.error?.message ?? 'DSH 回合未完成'), data.reason?.error?.code ?? 'TURN_FAILED', { status: data.reason?.error?.status }), definiteFailure: true });
      } else if (['stream/error', 'session/error', 'turn/error'].includes(event.type)) {
        finish({ error: hostError('事件流断开或回合异常；结果未知，不自动重试', 'STREAM_CLOSED') });
      }
      }, { signal: workSignal });
      if (workSignal.aborted) {
        follower?.close();
        throw workSignal.reason;
      }
      return follower;
    });
    workSignal.throwIfAborted();
    auditId = audit.begin({ sessionId, task, provider: route.provider, model: route.model, reasoningEffort: route.reasoningEffort });
    // A lost RPC acknowledgement is still a potentially accepted prompt.
    submitted = true;
    persist('pending');
    guard.expect(sessionId);
    const accepted = await work(() => client.rpc('session/prompt', { sessionId, mode: 'queue', requestId: runId, content: [{ type: 'text', text: prompt }] }, workSignal));
    if (accepted?.accepted !== true) throw hostError('DSH 未明确确认提示词接收；不会自动重放', 'PROMPT_UNCONFIRMED');
    const result = await work(() => done);
    if (result.error) {
      if (result.definiteFailure) audit.finish(auditId, { ok: false, code: result.error.code });
      throw result.error;
    }
    const body = text.join('').trim();
    if (!body) throw hostError('回合结束但没有正文；不能判为接入成功', 'EMPTY_RESPONSE');
    if (requestProvider && requestProvider !== route.provider) throw hostError('回合实际渠道与选路不一致', 'ROUTE_MISMATCH');
    completed = true;
    audit.finish(auditId, { ok: true });
    persist('completed');
    outcome = { ok: true, status: 'completed', runId, sessionId, provider: route.provider, model: route.model, reasoningEffort: route.reasoningEffort, hadToolCall, text: body };
    return outcome;
  } catch (error) {
    if (workSignal.aborted) error = workSignal.reason;
    if (route) {
      const failure = classifyLaneFailure(error);
      if (failure) ledger.cool(laneKey(route), { ...failure, reason: failure.kind });
    }
    if (creationAttempted) persist(!sessionId || submitted ? 'unknown' : 'not-submitted');
    runError = error;
    error.runId = runId;
    throw error;
  } finally {
    // Closing a transport can still leave queued frames. Seal the run before
    // clearing the watchdog so a late turn/start cannot re-arm its timer.
    terminal = true;
    clearTimeout(deadline);
    guard?.clearAll();
    subscription?.close();
    workSignal.removeEventListener('abort', abort);
    signal?.removeEventListener('abort', userAbort);
    const cleanupIssues = [];
    if (creationAttempted && !sessionId) cleanupIssues.push('SESSION_CREATE_UNCONFIRMED');
    const cleanupController = new AbortController();
    const cleanupSignal = cleanupController.signal;
    const cleanupTimer = setTimeout(() => cleanupController.abort(hostError('任务收尾未在期限内确认', 'CLEANUP_TIMEOUT')), Math.min(1000, timeoutMs));
    const cleanup = operation => waitForOperation(operation, cleanupSignal);
    if (sessionId && !completed) {
      const stopped = await cleanup(() => client.stopOwnedSession(sessionId, cleanupSignal)).catch(() => false);
      if (stopped !== true) cleanupIssues.push('OWNED_SESSION_STOP_UNCONFIRMED');
    }
    if (sessionId && route && restoreDefault && previousDefault?.provider && previousDefault?.model) {
      try {
        const current = (await cleanup(() => client.catalog(cleanupSignal))).default;
        if (current?.provider === route.provider && current?.model === route.model && current.reasoningEffort === route.reasoningEffort) {
          await cleanup(() => client.rpc('session/selectModel', { sessionId, ...previousDefault }, cleanupSignal));
        }
      } catch {
        // Make incomplete restoration visible without masking the model result.
        cleanupIssues.push('DEFAULT_RESTORE_UNCONFIRMED');
      }
    }
    if (sessionId && completed) await cleanup(() => client.rpc('workspace/archiveSession', { sessionId }, cleanupSignal)).catch(() => {
      cleanupIssues.push('SESSION_ARCHIVE_UNCONFIRMED');
    });
    try {
      const cleanupResult = { status: cleanupIssues.length ? 'unknown' : 'completed', issues: cleanupIssues };
      if (outcome) outcome.cleanup = cleanupResult;
      if (runError) runError.cleanup = cleanupResult;
      if (cleanupIssues.length) {
        try { fs.writeFileSync(path.join(stateDir, `${runId}.cleanup.json`), JSON.stringify({ runId, sessionId, ...cleanupResult }) + '\n'); }
        catch { cleanupResult.recorded = false; }
      }
    } finally {
      clearTimeout(cleanupTimer);
      // Keep the empty owned directory while DSH references it. No user files are removed.
      unlock();
    }
  }
}
