// Public projection of Whitefish's isolated account engine. Credentials never
// cross this seam; browser actions are restricted to this plugin's own pool.
export const ROUTER_CHANNELS = [
  { id: 'lobsterai', name: 'LobsterAI', vendor: '有道', mark: 'LO', color: '#dc682b', note: '每日签到积分' },
  { id: 'qoder', name: 'Qoder', vendor: '阿里系', mark: 'Q', color: '#6d70b5', note: '设备码授权 · 加密推理端点' },
  { id: 'qodercn', name: 'Qoder 中国版', vendor: '阿里系', mark: 'Q', color: '#7774ba', note: '中国版端点与模型池' },
  { id: 'trae', name: 'TRAE', vendor: '字节', mark: 'TR', color: '#259f91', note: '手机号登录 · 本机回调' },
  { id: 'cline', name: 'Cline', vendor: 'Cline', mark: 'CL', color: '#7376dc', note: 'Cline 账号余额' },
  { id: 'loomy', name: 'Loomy', vendor: '讯飞', mark: 'LO', color: '#426ce5', note: '微信扫码，或短信验证码备用' },
  { id: 'raccoon', name: 'Raccoon', vendor: '商汤', mark: 'RA', color: '#299a9c', note: '手机号登录' },
  { id: 'minimax', name: 'MiniMax Code', vendor: 'MiniMax', mark: 'MI', color: '#bf1976', note: '设备码 + PKCE，每日签到' },
  { id: 'zcode', name: 'ZCode', vendor: '智谱', mark: 'Z', color: '#199ac3', note: '浏览器登录（需本机打开浏览器）' },
  { id: 'gemini', name: 'Gemini', vendor: 'Google Code Assist', mark: 'GE', color: '#487fc8', note: '本地回调 OAuth 额度' },
];
export const ACCOUNT_CHANNEL_IDS = ROUTER_CHANNELS.map(c => c.id);
const failure = (message, code = 'ROUTER_UNAVAILABLE') => Object.assign(new Error(message), { code, userSafe: true });

function publicRow(a) {
  const cooldowns = Object.entries(a.modelRateLimits ?? {}).filter(([, until]) => Number.isFinite(until) && until > Date.now()).map(([model, until]) => ({ model, until }));
  return { id: a.id, label: a.nickname ?? a.id, enabled: a.enabled !== false, expiresAt: a.expiresAt ?? 0,
    refreshable: a.refreshable === true, cooldowns, refreshError: a.refreshError ? '续期未成功，请重试或重新登录' : undefined,
    state: a.login ? 'connecting' : a.expiresAt && a.expiresAt <= Date.now() ? a.refreshable ? 'refresh-needed' : 'needs-relogin' : a.source ? 'connected' : 'needs-relogin', source: 'channel-engine', ...(a.login ? { login: a.login } : {}) };
}

export function createAccountRouter({ rpc, runtime, onCatalogChanged = () => {} }) {
  const call = async (method, payload, request) => {
    if (typeof rpc !== 'function') throw failure('白饭鱼账号引擎未就绪，请检查插件运行状态。');
    return rpc(method, payload, request);
  };
  const channelOf = id => {
    if (!ACCOUNT_CHANNEL_IDS.includes(id)) throw failure('未知账号渠道', 'CHANNEL_INVALID');
    return id;
  };
  const models = async (channel, req) => (await call('model.list', { provider: channel }, req))?.models ?? [];
  return {
    async snapshot(req) {
      const channels = await Promise.all(ROUTER_CHANNELS.map(async c => {
        try {
          const [rows, list] = await Promise.all([call('account.list', { provider: c.id }, req), models(c.id, req)]);
          const lock = c.id === 'loomy' ? await call('credits.permanentLock', { provider: c.id }, req) : undefined;
          return { ...c, available: true, ...(lock ? { permanentLocked: lock.locked } : {}), accounts: (rows?.accounts ?? []).map(publicRow), models: list.map(m => ({ id: m.id, name: m.name ?? m.id, disabled: m.disabled === true, dead: m.dead === true })) };
        } catch { return { ...c, available: false, accounts: [], models: [], error: '渠道引擎暂不可用' }; }
      }));
      let autoCheckin;
      try { autoCheckin = (await call('usage.autoCheckin', {}, req))?.autoCheckin; } catch { /* optional capability */ }
      return { channels, autoCheckin, source: '白饭鱼独立账号引擎', checkedAt: Date.now() };
    },
    async balances(channel, req) {
      const result = await call('credits.balances', { provider: channelOf(channel) }, req);
      // whitelist the numeric/package projection; upstream credentials/identity never cross this seam.
      return { checkedAt: Date.now(), accounts: (result?.accounts ?? []).map(row => ({ accountId: row.accountId,
        balance: row.balance ? { total: row.balance.total, packages: (row.balance.packages ?? []).map(p => ({ name: p.name, unit: p.unit, remaining: p.remaining, total: p.total, used: p.used, deductionEndTime: p.deductionEndTime })) } : null,
        ...(row.error ? { error: '余额暂不可用，请刷新或续期后重试' } : {}) })) };
    },
    async action(input, req) {
      const { action, channel, accountId, modelId, disabled, enabled } = input;
      if (action === 'autoCheckin') {
        if (typeof enabled !== 'boolean') throw failure('开关值必须为布尔值', 'BAD_REQUEST');
        return call('usage.autoCheckin', { enabled }, req);
      }
      channelOf(channel);
      if (action === 'poll' || action === 'cancelLogin') return call(action === 'poll' ? 'login.poll' : 'login.cancel', { provider: channel, accountId }, req);
      const changed = async result => {
        if (runtime?.refreshListings) await runtime.refreshListings({});
        await onCatalogChanged();
        return result ?? { success: true };
      };
      if (action === 'connect') {
        const remote = req?.socket?.remoteAddress;
        if (remote && !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote) && !['qoder', 'qodercn', 'cline', 'minimax'].includes(channel)) throw failure('此渠道需要在运行大肥鱼的电脑上完成授权，请在该电脑打开账号页面。', 'LOCAL_LOGIN_REQUIRED');
        return call('account.create', { provider: channel }, req);
      }
      if (action === 'claim') return call('credits.claimAll', { provider: channel }, req);
      if (action === 'permanentLock') {
        if (channel !== 'loomy' || typeof input.locked !== 'boolean') throw failure('该渠道不支持永久积分锁定', 'BAD_REQUEST');
        return changed(await call('credits.permanentLock', { provider: channel, locked: input.locked }, req));
      }
      if (action === 'model' || action === 'models') {
        if (typeof disabled !== 'boolean') throw failure('模型开关值无效', 'BAD_REQUEST');
        if (action === 'model' && !(await models(channel, req)).some(m => m.id === modelId)) throw failure('模型不属于该渠道', 'MODEL_UNKNOWN');
        return changed(await call(action === 'model' ? 'model.setDisabled' : 'model.setAllDisabled', { provider: channel, modelId, disabled }, req));
      }
      const list = await call('account.list', { provider: channel }, req);
      const rows = list?.accounts ?? [];
      if (action === 'reorder') {
        const ids = input.orderedIds;
        if (!Array.isArray(ids) || ids.length !== rows.length || new Set(ids).size !== ids.length || ids.some(id => !rows.some(a => a.id === id))) throw failure('账号列表已经变化，请刷新后重新排序', 'ACCOUNT_CONFLICT');
        return changed(await call('account.reorder', { provider: channel, orderedIds: ids }, req));
      }
      if (action === 'refreshAll') {
        const results = [];
        for (const row of rows) {
          try { await call('account.refresh', { accountId: row.id }, req); results.push({ success: true }); }
          catch { results.push({ success: false }); }
        }
        return { results, success: results.every(r => r.success) };
      }
      if (!rows.some(a => a.id === accountId)) throw failure('账号不属于该渠道或已移除', 'ACCOUNT_UNKNOWN');
      if (action === 'test') {
        if (modelId !== undefined && !(await models(channel, req)).some(m => m.id === modelId)) throw failure('测试模型不属于该渠道', 'MODEL_UNKNOWN');
        return call('account.test', { accountId, ...(modelId ? { modelId } : {}) }, req);
      }
      if (action === 'rename') {
        const label = String(input.label ?? '').trim();
        if (!label || label.length > 60 || /[\x00-\x1f]/.test(label)) throw failure('账号名称需要 1–60 个有效字符', 'BAD_REQUEST');
        return changed(await call('account.update', { accountId, patch: { nickname: label } }, req));
      }
      if (action === 'resetLimits' || action === 'retestLimits') return changed(await call(action === 'resetLimits' ? 'account.reset' : 'account.retest', { accountId }, req));
      if (action === 'refresh') return call('account.refresh', { accountId }, req);
      if (action === 'toggle') {
        if (typeof enabled !== 'boolean') throw failure('账号开关值无效', 'BAD_REQUEST');
        return changed(await call('account.update', { accountId, patch: { enabled } }, req));
      }
      if (action === 'delete') return changed(await call('account.delete', { accountId }, req));
      throw failure('不支持的账号操作', 'BAD_REQUEST');
    },
  };
}
