import path from 'node:path';
import fsp from 'node:fs/promises';
import crypto from 'node:crypto';
import { defaultConfigFile } from './configuration.js';
import { DshClient } from './dsh-client.js';
import { mountProxySettingsPage } from './proxy-page-api.js';
import { createAccountStore } from './accounts/store.js';
import { createLoginFlowManager } from './accounts/login-flows.js';
import { createAccountRouter, ACCOUNT_CHANNEL_IDS } from './accounts/router.js';
import { createAccountEngine, createAccountEngineTransport } from './accounts/engine.js';
import { createRouteStore } from './routing/store.js';
import { createManagedGateway } from './managed-gateway.js';
import { startProxyServer, loadProxyConfig, loadOrCreateKey, defaultProxyConfigFile } from './reverse-proxy.js';
import { registerBuiltinChannels } from './channels/index.js';
import { createRuntime, RUNTIME_PROVIDER } from './runtime/index.js';
import { createTransportRegistry, createOfmCompatTransport } from './runtime/transports.js';
import { createBaifanyuAdapter } from './dsh-adapter.js';
import { detectChannelGateway } from './proxy-page-api.js';
import { createPolicyStore, configuredRoute, guard, onboard, onboardingEvidence, observeStream, rotationReadiness, officialFallback, fail, NOTICES, OFM_PROVIDERS, OFM_ROUTE_PROVIDERS, observeAccountPool, noteFailure, isDeepSeek, normalizeProvider } from './onboarding.js';

export const name = 'baifanyu-ofm';
export const inject = ['commands', 'sessionController', 'llm'];
let credentialRefFactory;
async function hostCredentialRef(ref) {
  if (credentialRefFactory === undefined) {
    try { credentialRefFactory = (await import('@deepseek-ai/dsh-credentials')).credentialRef; }
    catch { credentialRefFactory = value => value; }
  }
  return credentialRefFactory(ref);
}
export function apply(ctx, options = {}) {
  const profile = ctx.get?.('profileContext')?.name ?? 'unscoped';
  // 初始化失败必须留下证据：宿主不一定提供 ctx.logger，静默吞掉异常会让
  // 「设置页起来了但账号/运行核心是空的」变成只能靠猜的现象。
  const log = {
    info: message => (ctx.logger?.info ? ctx.logger.info(message) : console.log(message)),
    warn: message => (ctx.logger?.warn ? ctx.logger.warn(message) : console.warn(message)),
  };
  // 初始化阶段的两块核心（账号服务、运行核心）失败时，宿主的 ctx.logger 可能
  // 不落到任何可见位置；这里同时镜像到 stderr 与一个异步快照文件，保证
  // 「设置页在、服务为空」这种现象能定位到具体异常，而不是靠猜。
  // 只在 apply 阶段写盘，模型请求路径上没有任何同步 I/O。
  const initDir = options.initLogDir
    ?? path.join(path.dirname(options.policyFile ?? defaultConfigFile()), 'profiles', /^[A-Za-z0-9_-]+$/.test(profile) ? profile : 'unscoped');
  const recordInit = (scope, error) => {
    void (async () => {
      try {
        await fsp.mkdir(initDir, { recursive: true });
        await fsp.appendFile(path.join(initDir, 'init-failure.log'),
          `${new Date().toISOString()} pid=${process.pid} scope=${scope} ${error?.message ?? error}\n${error?.stack ?? ''}\n`);
      } catch { /* 诊断写入失败不影响插件本身 */ }
    })();
  };
  const logInitFailure = (scope, error) => {
    const message = `baifanyu-ofm: ${scope} 未初始化：${error?.message ?? error}`;
    log.warn(message);
    console.error(`[baifanyu-ofm] ${message}`, error?.stack ?? '');
    recordInit(scope, error);
  };
  if (!options.policyFile && !/^[A-Za-z0-9_-]+$/.test(profile)) throw fail('PROFILE_NAME_UNSUPPORTED', 'profile 名称不受支持，无法保存接入记录', '显式指定独立 policyFile 路径后重试。');
  const file = options.policyFile ?? path.join(path.dirname(options.configFile ?? defaultConfigFile()), 'profiles', profile, 'onboarding-policy.json');
  const timeoutMs = Number(options.hostTimeoutMs) > 0 ? Number(options.hostTimeoutMs) : 0;
  const ceiling = () => (timeoutMs ? { timeoutMs } : {});
  const store = createPolicyStore(file, { onWriteError: () => log.warn('baifanyu-ofm: 接入记录未能写入磁盘；已确认的模型路由与后续调用不受影响') });
  // 反代壳设置 API：webServer 就绪后挂 /api/baifanyu-ofm/*，供浏览器半身设置页读写。
  // 无 webServer 的 composition（dsh-tui 等）自动跳过，不影响模型车道。
  //
  // 账号索引与登录流程按 profile 隔离：目录挂在策略文件旁，owner 用 profile 名，
  // 这样两个 profile 共享 home 时也不会互相覆盖账号或抢同一个 flow。
  let accounts;
  let flows;
  try {
    accounts = createAccountStore({
      dir: path.join(path.dirname(file), 'accounts'),
      onCorrupt: reason => log.warn(`baifanyu-ofm: 账号索引损坏（${reason}）；原件已改名保留，未自动清空`),
    });
    flows = createLoginFlowManager();
    // 登记已接入协议的渠道（未登记的渠道会被管理接口明确拒绝登录）。
    const channels = registerBuiltinChannels();
    if (channels.length > 0) log.info(`baifanyu-ofm: 已接入渠道 ${channels.join(', ')}`);
    // 插件停用时取消所有未完成的授权流程，释放渠道轮询与回调端口。
    ctx.effect(() => () => flows.disposeAll(), 'baifanyu-ofm: dispose login flows');
  } catch (error) {
    logInitFailure('账号服务', error);
  }
  // One isolated protocol engine per Whitefish profile. OFM is never mounted or
  // contacted by this path. Its mature channel sources run behind local contracts.
  let runtime;
  let engine;
  let enginePreparation;
  let catalogNotification;
  let managedGateway;
  const prepareEngine = () => enginePreparation ??= (async () => {
    const migrationFile = path.join(path.dirname(file), 'account-engine', 'owned-migration.json');
    try { await fsp.access(migrationFile); return; } catch (e) { if (e.code !== 'ENOENT') throw e; }
    const owned = [];
    for (const a of accounts?.list()?.accounts ?? []) {
      if (!['qoder', 'qodercn', 'trae'].includes(a.channel) || !a.credentialRef?.startsWith('baifanyu-account/')) continue;
      const secret = await resolveCredential(a.credentialRef);
      if (!secret) continue;
      owned.push({ id: 'bfy-' + a.id, provider: a.channel, nickname: a.label ?? a.id,
        enabled: a.enabled !== false, credentialRef: 'BFY_OWNED_' + crypto.createHash('sha256').update(a.id).digest('hex').toUpperCase(),
        createdAt: a.createdAt ?? Date.now(), expiresAt: a.expiresAt, refreshable: a.refreshable === true,
        secret: JSON.stringify(secret) });
    }
    if (owned.length) await engine.importOwned(owned);
    await fsp.mkdir(path.dirname(migrationFile), { recursive: true });
    await fsp.writeFile(migrationFile, JSON.stringify({ version: 1, imported: owned.length, at: Date.now() }), { mode: 0o600 });
  })().catch(error => { enginePreparation = undefined; throw error; });
  let routeStore;
  try { routeStore = createRouteStore({ file: path.join(path.dirname(file), 'routes.json') }); }
  catch(error) { logInitFailure('链路配置（保留原文件，单模型继续运行）', error); }
  let adapterRegistered = false;
  try {
    engine = createAccountEngine({ dataDir: path.join(path.dirname(file), 'account-engine'), credentials: () => ctx.get?.('credentials'), logger: log,
      onChanged: () => {
        clearTimeout(catalogNotification);
        catalogNotification = setTimeout(() => { void runtime?.refreshListings({}).then(() => managedGateway?.updateCatalog()).then(() => ctx.llm?.emitAdaptersUpdated?.()).catch(() => {}); }, 300);
        catalogNotification.unref?.();
      },
    });
    ctx.effect(() => () => { clearTimeout(catalogNotification); return engine.close(); }, 'baifanyu-ofm: dispose account engine');
    const transport = createAccountEngineTransport(engine);
    const listModels = transport.listModels;
    transport.listModels = async options => { await prepareEngine(); return listModels(options); };
    const transports = createTransportRegistry([
      transport,
    ]);
    runtime = createRuntime({
      accounts,
      transports,
      defaultTransport: 'account-engine',
      resolveTransport: options.resolveTransport,
      allowedChannels: ACCOUNT_CHANNEL_IDS,
      routeStore,
      describeModel: async id => engine.describeModel(id),
    });
    ctx.effect(() => () => runtime.disposeAll(), 'baifanyu-ofm: dispose runtime');

    // 只登记白饭鱼自己的 provider，不抢 qoder / trae / our-free-model。
    const adapter = createBaifanyuAdapter({ runtime, provider: RUNTIME_PROVIDER,
      readImage: (ref, signal) => guard(() => {
        const attachments = ctx.get?.('attachments');
        if (!attachments?.readImage) throw new Error('宿主图片服务未就绪');
        return attachments.readImage(ref);
      }, { timeoutMs: 10000, signal, label: '图片读取' }),
    });
    const registration = ctx.llm?.registerAdapter?.([RUNTIME_PROVIDER], adapter);
    adapterRegistered = registration !== undefined;
    if (!adapterRegistered) log.warn('baifanyu-ofm: 宿主 llm 服务不可用，原生模型未注册（反代出口不受影响）');
  } catch (error) {
    logInitFailure('运行核心', error);
  }
  // 凭据：只走宿主 credentials 服务，白饭鱼自己的索引里只有引用。
  // 宿主服务可能晚于 apply 就绪，所以按调用时取值，不当场快照。
  const credentialsOf = () => ctx.get?.('credentials');
  const saveCredential = async (ref, secret) => {
    const credentials = credentialsOf();
    if (credentials === undefined) throw fail('CREDENTIALS_UNAVAILABLE', '宿主凭据服务尚未就绪，未保存账号', '等宿主启动完成后再提交授权。');
    if (typeof secret !== 'string' || secret.trim() === '') throw fail('CREDENTIAL_EMPTY', '渠道没有返回可保存的凭据', '重新发起授权。');
    // ⚠️ credentials.set() 写的是 refs 段（环境变量名语法 ^[A-Za-z_][A-Za-z0-9_]*$）。
    // 白饭鱼的 key 带 'scope/id' 斜杠，走 set 会把整个 credentials 文件写坏，宿主下次
    // 启动直接拒载（2026-11-13 实测：TRAE 账号因此把宿主打挂）。
    // 所以 records 路径（modifyRecord）是唯一写法；没有 modifyRecord 的宿主明确报错。
    if (typeof credentials.modifyRecord === 'function') {
      // 宿主 records 的语法：kind 必须是 'api-key'（不是 apiKey），密文字段名是 key。
      // 返回 kind:'apiKey' 会在下次启动被 parseRecord 拒掉——写的时候就要按读的标准来。
      await credentials.modifyRecord(ref, () => ({ kind: 'api-key', key: secret }));
      return;
    }
    throw fail('CREDENTIALS_UNSUPPORTED', '宿主凭据服务没有可用的写入方式', '检查宿主版本。');
  };
  const removeCredential = async ref => {
    if (typeof ref !== 'string' || ref === '') return false;
    const credentials = credentialsOf();
    if (credentials === undefined) return false;
    if (ref.includes('/') && typeof credentials.deleteRecord === 'function') { await credentials.deleteRecord(ref); return true; }
    if (typeof credentials.unset === 'function') { await credentials.unset(ref); return true; }
    if (typeof credentials.deleteRecord === 'function') { await credentials.deleteRecord(ref); return true; }
    return false;
  };
  const resolveCredential = async ref => {
    const credentials = credentialsOf();
    if (credentials === undefined) return undefined;
    try {
      // `resolve()` is the refs/env-variable API. Whitefish stores its own
      // credentials in the宿主 `records` section, so those must use readRecord;
      // passing a scope/id string to resolve() is rejected by the host grammar.
      if (typeof ref === 'string' && ref.includes('/') && typeof credentials.readRecord === 'function') {
        const record = await credentials.readRecord(ref);
        const raw = typeof record?.key === 'string' ? record.key : record?.value;
        if (typeof raw !== 'string') return undefined;
        try { return JSON.parse(raw); } catch { return undefined; }
      }
      if (typeof credentials.resolve !== 'function') return undefined;
      const resolved = await credentials.resolve(await hostCredentialRef(ref));
      if (resolved === undefined) return undefined;
      try { return JSON.parse(resolved.value); } catch { return undefined; }
    } catch { return undefined; }
  };
  try {
    const gatewayController = managedGateway = createManagedGateway({
      file: path.join(path.dirname(file), 'gateway-state.json'),
      catalog: async () => (await runtime.catalog()).entries.filter(e => e.routeId || ACCOUNT_CHANNEL_IDS.includes(e.channel)).map(e => e.model),
      open: async lanes => {
        const configFile = options.proxyConfigFile ?? defaultProxyConfigFile(options.dshHome);
        const config = loadProxyConfig({ file: configFile });
        const key = loadOrCreateKey(path.join(path.dirname(configFile), 'proxy.key.json'));
        const next = { ...config, upstream: '', upstreamKey: '', lanes, aliases: {}, targets: {} };
        try { return await startProxyServer(next, key, { runtime, localOnly: true }); }
        catch (error) { if (error.code !== 'EADDRINUSE') throw error; return startProxyServer({ ...next, port: 0 }, key, { runtime, localOnly: true }); }
      },
      onError: message => log.warn('baifanyu-ofm: ' + message),
    });
    ctx.effect(() => () => gatewayController.dispose(), 'baifanyu-ofm: dispose account proxy');
    const refreshCatalog = async () => { await gatewayController.updateCatalog(); ctx.llm?.emitAdaptersUpdated?.(); };
    const router = createAccountRouter({ runtime, onCatalogChanged: refreshCatalog,
      rpc: async (method, payload, request) => {
        await prepareEngine();
        return engine.rpc(method, payload, request?.signal);
      },
    });
    mountProxySettingsPage(ctx, {
      configFile: options.proxyConfigFile, accounts, flows, runtime, owner: profile,
      saveCredential, removeCredential,
      resolveCredential,
      router,
      routeStore,
      onRoutesChanged: refreshCatalog,
      gatewayController,
      independent: true,
      gateway: () => gatewayController.status().running ? gatewayController : undefined,
      // 宿主侧事实：provider 是否真的被 llm 服务收下，页面据此显示「原生已注册」。
      hostInfo: () => ({
        adapterRegistered,
        providers: (ctx.llm?.listProviders?.() ?? []).map(provider => provider?.id).filter(Boolean),
      }),
    });
  } catch (error) { logInitFailure('反代设置页', error); }
  // Observation never restricts or rewrites a user's or bridge's model choice.
  ctx.on('llm/stream', observeStream(store, { onError: () => log.warn('baifanyu-ofm: observation unavailable; model dispatch continues') }), { prepend: true });
  ctx.inject(['accountPool'], scoped => scoped.effect(() => observeAccountPool(scoped.accountPool)));
  const pool = () => ctx.get?.('accountPool');
  // OFM is detected by capability, never by the presence of a Loader row. This
  // bundle must not mount a second copy of a third-party plugin: a row named by
  // its bare package also carries that plugin's browser half, and a duplicate
  // half can abort the whole desktop boot instead of failing one plugin only.
  const ofmMounted = () => Boolean(pool())
    || (ctx.llm?.listProviders?.() ?? []).some(provider => OFM_ROUTE_PROVIDERS.includes(provider?.id));
  const ofmMissing = () => fail('OFM_NOT_MOUNTED',
    '宿主当前没有已启用的 OFM：既未提供账号池服务，也未注册 OFM 模型路由',
    '先通过 DSH 插件管理器安装并启用 dsh-our-free-model（https://github.com/Ebony-Vinyl/dsh-our-free-model），再运行 /bfy-ofm onboard。本插件不会替你安装，也不会再挂一份 OFM 副本。');
  async function ensureOfmEnabled({ signal } = {}) {
    if (options.ofmControl) return guard(callSignal => options.ofmControl({ signal: callSignal }), { signal, ...ceiling(), label: 'OFM 设置接口调用' });
    // `authenticate()` and the host round-trips carry no deadline of their own,
    // so a stalled host call would otherwise wait forever — and a tool call that
    // never returns keeps its turn, and that session, open indefinitely.
    return guard(async callSignal => {
      const server = ctx.get?.('webServer');
      if (!server?.port) throw fail('OFM_API_NOT_READY', '宿主本机接口尚未就绪，未确认 OFM 已启用', '宿主启动完成后再运行 /bfy-ofm onboard。');
      const host = server.host === '::1' ? '[::1]' : '127.0.0.1';
      const protocol = String(server.protocol ?? 'http:').replace(/:$/, '');
      const client = new DshClient({ baseUrl: `${protocol}://${host}:${server.port}`, useLocalSession: true });
      await client.authenticate(callSignal);
      async function request(endpoint, patch) {
        callSignal.throwIfAborted();
        const response = await fetch(`${client.baseUrl}/api/our-free-model/${endpoint}`, { method: patch ? 'POST' : 'GET',
          headers: { cookie: client.cookie, 'content-type': 'application/json' }, redirect: 'error',
          ...(patch ? { body: JSON.stringify(patch) } : {}), signal: AbortSignal.any([callSignal, AbortSignal.timeout(10000)]) });
        // OFM registers this prefix itself: a 404 says it is not mounted at all,
        // which no socket deadline can distinguish from a slow but live OFM.
        if (response.status === 404 && !patch) throw ofmMissing();
        if (!response.ok) throw fail('OFM_API_UNAVAILABLE', 'OFM 设置接口不可用', '检查 OFM 版本与装载日志；不导入或覆盖账号凭据。');
        return response.json();
      }
      let summary = await request('summary');
      let enabledByPlugin = false;
      if (summary.settings?.enabled === false) {
        await request('settings', { enabled: true });
        summary = await request('summary');
        enabledByPlugin = summary.settings?.enabled === true;
      }
      if (summary.settings?.enabled !== true) throw fail('OFM_ENABLE_UNCONFIRMED', 'OFM 总开关未确认启用', '在 OFM 设置中启用并刷新，然后重新 onboard。');
      return { version: summary.version, enabled: true, enabledByPlugin, channels: summary.channels?.state };
    }, { signal, ...ceiling(), label: 'OFM 设置接口调用' });
  }
  const currentSelection = (agent, catalog) => ctx.sessionController.agents?.selectionFor?.(agent)?.current
    ?? agent?.model?.current ?? agent?.session?.requestHeader?.()?.config ?? catalog.default ?? {};
  async function configure(agent, provider, { signal } = {}) {
    if (!ofmMounted()) {
      const error = ofmMissing();
      noteFailure(store, error, agent.id);
      throw error;
    }
    let ofm;
    try { ofm = await ensureOfmEnabled({ signal }); }
    catch (error) { noteFailure(store, error, agent.id); throw error; }
    if (provider !== 'free' && ofm.channels && ofm.channels !== 'ready') throw fail('OFM_CHANNELS_NOT_READY', 'OFM 账号渠道包尚未就绪；不能据此判断账号未登录', '等待渠道包就绪并检查 OFM 日志，然后重试。');
    const catalog = await guard(() => ctx.sessionController.modelCatalog(), { signal, ...ceiling(), label: '宿主模型目录读取' });
    const current = currentSelection(agent, catalog);
    const result = await onboard({ catalog, current, provider, store, pool: pool(), sessionId: agent.id, signal, ...ceiling(),
      select: route => guard(() => ctx.sessionController.selectModel({ sessionId: agent.id, ...route }), { signal, ...ceiling(), label: '宿主选模' }) });
    return { ...result, ofmEnabledByThisRun: ofm.enabledByPlugin === true,
      ...(ofm.enabledByPlugin ? { ofmEnabledNotice: '本次接入把 OFM 总开关从关闭改为启用；这是 OFM 的全局设置，其他会话同样会经由 OFM。' } : {}) };
  }
  // An explicitly requested lane change reuses the whole onboard path
  // (catalog choice, guarded selection, receipts, rotation precheck) but never
  // flips OFM's global switch and never picks a lane the user did not name.
  async function switchLane(agent, target, { signal } = {}) {
    if (!ofmMounted()) { const error = ofmMissing(); noteFailure(store, error, agent.id); throw error; }
    const [rawProvider, rawModel = ''] = String(target ?? '').trim().split('/');
    const provider = normalizeProvider((rawProvider ?? '').toLowerCase() || 'free');
    if (provider === 'eac') throw fail('EAC_NOT_A_LANE', 'EAC 是 GitHub 授权解锁的桌面端模型通道，不是本插件的可切换车道', '在 OFM 设置页完成 EAC 授权后，EAC 模型就是目录里的普通条目，直接在 DSH 中选择即可。');
    const catalog = await guard(() => ctx.sessionController.modelCatalog(), { signal, ...ceiling(), label: '宿主模型目录读取' });
    const from = configuredRoute(store.read(), agent.id) ?? null;
    const result = await onboard({ catalog, current: currentSelection(agent, catalog), provider, model: rawModel, store, pool: pool(), sessionId: agent.id, signal, ...ceiling(),
      select: route => guard(() => ctx.sessionController.selectModel({ sessionId: agent.id, ...route }), { signal, ...ceiling(), label: '宿主选模' }) });
    return { ...result, switchedFrom: from };
  }
  async function status(agent, { signal } = {}) {
    let state = store.read();
    const probedRoute = configuredRoute(state, agent.id);
    let rotation = probedRoute ? await rotationReadiness(pool(), probedRoute, { signal, ...ceiling() }) : { status: 'needs-action', available: false, reason: 'ONBOARD_REQUIRED' };
    signal?.throwIfAborted();
    state = store.read();
    const route = configuredRoute(state, agent.id);
    if (route?.provider !== probedRoute?.provider || route?.model !== probedRoute?.model) {
      rotation = { status: 'needs-action', available: false, reason: 'ROUTE_CHANGED_DURING_STATUS', next: '预检期间接入选择已变化；重新查看 status，不重复提交任务。' };
    }
    const receipt = state.receipts?.[agent.id];
    const actual = ctx.sessionController.agents?.selectionFor?.(agent)?.current ?? agent.model?.current;
    const selected = Boolean(actual && route && actual.provider === route.provider && actual.model === route.model);
    const mounted = ofmMounted();
    const ownFallback = state.fallback?.active && state.fallback.sessionId === agent.id;
    return { ...onboardingEvidence({ route, receipt, rotation, selected, ownFallback,
      available: mounted, persistence: store.persistence(), lastFailure: state.failures?.[agent.id] }),
      ofmMounted: mounted,
      modelConfirmed: Boolean(actual && isDeepSeek(actual.provider, actual.model)), ofmRouteSelected: Boolean(selected), route: actual ?? null, configuredOfmRoute: route,
      officialFallback: state.fallback?.sessionId === agent.id ? state.fallback : { active: false }, lastHostCall: receipt ?? null, lastFailure: state.failures?.[agent.id] ?? null,
      ...(!mounted ? { next: ofmMissing().next } : {}), notices: NOTICES };
  }
  const describeError = error => ({ status: 'needs-action', code: error.code ?? 'OFM_ONBOARD_FAILED',
    reason: error.userSafe ? error.message : '宿主或 OFM 契约不受支持，未宣称接入完成。',
    next: error.next ?? '检查 OFM 是否已加载、账号有效性及宿主兼容版本，再运行 /bfy-ofm onboard。', notices: NOTICES });
  ctx.commands.register({ name: 'bfy-account', description: '查看白饭鱼独立账号与模型，无需安装 OFM，也不调用模型',
    input: { hint: 'status | models' },
    handler: async ({ rawInput = '', signal }) => {
      try {
        signal?.throwIfAborted(); await prepareEngine();
        const catalog = await runtime.catalog({ signal });
        const counts = await Promise.all(ACCOUNT_CHANNEL_IDS.map(async provider => {
          const rows = await engine.rpc('account.list', { provider }, signal);
          return { channel: provider, accounts: rows.accounts.length, enabled: rows.accounts.filter(a => a.enabled !== false && a.source).length };
        }));
        const report = { mode: 'independent-account-engine', channels: counts.filter(c => c.accounts), availableModels: catalog.entries.length,
          ...rawInput.trim() === 'models' ? { models: catalog.entries.map(e => ({ id: 'baifanyu/' + e.id, name: e.name })) } : {},
          proxy: managedGateway?.status().running ? 'running' : 'off',
          next: '设置 → 白饭鱼反代 → 账号 Router 连接账号；模型选择器选择白饭鱼；路由页配置备用链。' };
        return { kind: 'success', text: JSON.stringify(report, null, 2) };
      } catch (error) { if(signal?.aborted) throw error; return { kind: 'error', text: '账号状态读取失败，请在白饭鱼账号页刷新或重新连接。' }; }
    },
  });
  ctx.commands.register({ name: 'bfy-ofm', description: '历史 OFM 兼容命令；独立账号使用 /bfy-account 或白饭鱼账号页',
    input: { hint: 'onboard [free|qoder|qodercn|trae] | switch [provider[/model]] | status | doctor | fallback --confirm-official-billing' },
    handler: async ({ agent, rawInput, signal }) => {
      try {
        signal.throwIfAborted();
        const [action = 'onboard', provider = 'qodercn'] = (rawInput.trim() || 'onboard').split(/\s+/);
        if (action === 'status') return { kind: 'success', text: JSON.stringify(await status(agent, { signal }), null, 2) };
        if (action === 'doctor') {
          const catalog = await guard(() => ctx.sessionController.modelCatalog(), { signal, ...ceiling(), label: '宿主模型目录读取' });
          return { kind: 'success', text: JSON.stringify({ ...await status(agent, { signal }), ofmProviders: catalog.groups.filter(g => OFM_PROVIDERS.includes(g.id)).map(g => ({ id: g.id, models: g.models.map(m => ({ id: m.id, name: m.name })) })) }, null, 2) };
        }
        if (action === 'switch') {
          const target = rawInput.trim().split(/\s+/).slice(1).filter(Boolean).join('/');
          return { kind: 'success', text: JSON.stringify(await switchLane(agent, target, { signal }), null, 2) };
        }
        if (action === 'fallback') {
          const catalog = await guard(() => ctx.sessionController.modelCatalog(), { signal, ...ceiling(), label: '宿主模型目录读取' });
          const route = officialFallback(catalog, store, provider === '--confirm-official-billing', agent.id);
          if (typeof agent.model?.select === 'function') await guard(() => agent.model.select(route), { signal, ...ceiling(), label: '宿主选模' });
          else if (typeof ctx.sessionController.agents?.selectForNextRequest === 'function') ctx.sessionController.agents.selectForNextRequest(agent, route);
          else throw fail('OFFICIAL_SELECTION_UNCONFIRMED', '宿主不支持不改全局默认值的会话级兜底', '保持 OFM，检查宿主版本。');
          store.update({ fallback: { active: true, sessionId: agent.id, confirmedAt: Date.now(), route, reason: store.read().failures[agent.id]?.code } });
          await store.flush();
          return { kind: 'success', text: '你已明确启用本会话的官方 DeepSeek 兜底：后续调用可能扣官方余额、套餐额度或 API 费用，不改其他或新会话的默认模型。未重放旧任务；本会话重新 onboard 恢复 OFM 并关闭此兜底。' };
        }
        if (!['onboard', 'setup', 'switch', 'chat', 'diary', 'selfReflection'].includes(action)
          && !/deepseek|\bds\b|大肥鱼|免费|ofm/i.test(rawInput)) throw fail('ACTION_INVALID', '使用 /bfy-ofm onboard 开始一句话接入', '明确官方兜底请单独执行 fallback 命令，不通过自然语言猜测授权。');
        const result = await configure(agent, ['onboard', 'setup'].includes(action) ? provider : 'qodercn', { signal });
        return { kind: 'success', text: JSON.stringify(result, null, 2) };
      } catch (error) { return { kind: 'error', text: JSON.stringify(describeError(error), null, 2) }; }
    } });
  // A model can discover this tool from one ordinary sentence. Official
  // fallback is deliberately NOT exposed as a boolean an agent can self-approve.
  ctx.inject(['tools'], scoped => scoped.tools.register({
    name: 'bfy_ofm_onboard',
    description: '历史 OFM 兼容接口：仅在用户明确要求操作已安装的 OFM 时调用。白饭鱼独立账号无需本工具，请打开设置 → 白饭鱼反代 → 账号 Router。旧接口说明：默认连接 qodercn 本人账号；推荐在白饭鱼设置页的账号 Router 操作，保留原思考档位。旧免费池仅为显式历史兼容，不主动推荐。旧版说明：按"先跑通、再求稳"引导：① 免费公开池（显式兼容 free）无需账号，共享且不稳定，上游可能记录 prompt；② EAC 协付池需在 OFM 设置页完成 GitHub 授权（登录并 star 上游仓库）后解锁，仅桌面端宿主可见，Web/CLI 没有；③ 本人账号渠道（qoder/qodercn/trae/zcode/gemini/cline/loomy/raccoon/lobsterai/minimax）最可控，同渠道至少两个可用账号才构成账号轮换。低档更快只是建议，不主动改档；保留思考档位，不开启官方兜底。返回三项判据与未完成原因、下一步。不要把公开池叫作多账号池，不把等价金额当扣款。',
    parameters: { type: 'object', properties: { provider: { type: 'string', enum: ['free', 'qoder', 'qodercn', 'trae', 'trea', 'zcode', 'lobsterai', 'cline', 'loomy', 'raccoon', 'minimax', 'gemini'] } }, additionalProperties: false },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }] },
    execute: async (args, exec) => {
      if (!exec.agent) return describeError(fail('SESSION_REQUIRED', '需要当前 DSH 会话', '在原会话执行 onboard，不新建会话规避公开池限流。'));
      try { return await configure(exec.agent, args.provider ?? 'qodercn', { signal: exec.signal }); }
      // The host stopped listening: report the cancellation instead of inventing
      // a result, but never let one bad call hang the turn.
      catch (error) { if (exec.signal?.aborted) throw error; return describeError(error); }
    }
  }));
  // Switching is explicit-only: a tool for a lane the user named, never an
  // automatic failure response — automatic failover stays with OFM's account
  // pool, and manual or bridge selection is never overridden.
  ctx.inject(['tools'], scoped => scoped.tools.register({
    name: 'bfy_ofm_switch',
    description: '历史 OFM 专用接口，不用于白饭鱼独立账号。白饭鱼账号模型在 baifanyu 分组，自动切换使用路由页的降级链。当用户明确要求大肥鱼/DSH 切换到另一条 OFM 渠道或车道（如"切到 trae"、"换 qodercn"、"先用免费池"）时使用。只执行用户点名的切换：保留原思考档位，不动官方兜底，不在失败后自动重试或自动换渠道——自动故障切换仍由 OFM 账号池处理。EAC 不是可切换车道：GitHub 授权后即目录普通条目，直接选即可。返回切换前后路由、确认结果与下一步；切换失败报告原因，不静默回跳。',
    parameters: { type: 'object', properties: { provider: { type: 'string', enum: ['free', 'qoder', 'qodercn', 'trae', 'trea', 'zcode', 'lobsterai', 'cline', 'loomy', 'raccoon', 'minimax', 'gemini'] }, model: { type: 'string', description: '可选，精确指定渠道内的模型 id（如 deepseek-v4.1-flash）；缺省时自动选该渠道的 DeepSeek' } }, additionalProperties: false, required: ['provider'] },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }] },
    execute: async (args, exec) => {
      if (!exec.agent) return describeError(fail('SESSION_REQUIRED', '需要当前 DSH 会话', '在用户要求切换的会话内执行。'));
      try { return await switchLane(exec.agent, [args.provider, args.model].filter(Boolean).join('/'), { signal: exec.signal }); }
      catch (error) { if (exec.signal?.aborted) throw error; return describeError(error); }
    }
  }));
}
