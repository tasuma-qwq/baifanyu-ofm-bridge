import { parentPort, workerData } from 'node:worker_threads'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createCredentials } from './credentials.mjs'
import { attachments } from './images.mjs'
import {
  apply, toGenerateOptions, toResponsesGenerateOptions, normalizeReasoningEffort,
  responsesReasoningEffort, normalizeMaxTokens, responsesMaxOutputTokens, markGatewayChannel,
  collectGatewayModels, collectGatewayEffortViews, toOpenAiModels,
} from './business.mjs'

const cleanups = []
const adapters = new Map()
const routes = new Map()
const controllers = new Map()
const loginContext = new AsyncLocalStorage()
const logins = new Map()
const loginAliases = new Map()
let finalizingLogin = Promise.resolve()
let closed = false
const send = message => parentPort.postMessage(message)
const logger = Object.fromEntries(['info', 'warn', 'error'].map(level => [level, message => send({ type: 'log', level, message: String(message) })]))
const credentials = createCredentials(workerData.dataDir)
const ctx = {
  platform: { channelHome: workerData.dataDir }, credentials, logger, attachments,
  connection: { fetch: { register(route) { routes.set(route.path, route) } } },
  get(name) { return this[name] },
  provide(name, value) {
    if (Object.hasOwn(this, name)) throw new Error(`服务重复注册：${name}`)
    this[name] = value
  },
  effect(body) {
    const cleanup = body()
    if (typeof cleanup === 'function') {
      if (closed) void cleanup()
      else cleanups.push(cleanup)
    }
    return cleanup
  },
  inject(names, body) { if (names.every(name => this[name] !== undefined)) return body(this) },
  emit() { send({ type: 'changed' }) },
  llm: {
    registerAdapter(providers, adapter) {
      for (const provider of providers) {
        if (adapters.has(provider)) throw new Error(`渠道重复注册：${provider}`)
        adapters.set(provider, adapter)
      }
    },
    listProviders() { return [...adapters.keys()].map(id => ({ id })) },
    async listModels(provider) { return await adapters.get(provider)?.listModels(provider) ?? [] },
    async resolveModel(provider, model, signal) {
      const adapter = adapters.get(provider)
      if (!adapter) throw Object.assign(new Error('渠道不存在'), { statusCode: 404 })
      return adapter.resolveModel(provider, model, signal)
    },
    async resolveModelInfo(provider, model, signal) { return this.resolveModel(provider, model, signal) },
    async *stream(options) {
      const adapter = adapters.get(options.provider)
      if (!adapter) throw Object.assign(new Error('渠道不存在'), { statusCode: 404 })
      const call = await adapter.prepareCall(options.provider, options.model, options.signal)
      yield* call.stream(options)
    },
  },
}

async function models() {
  const sources = Object.fromEntries([...adapters.keys()].map(provider => [provider, { ok: false, count: 0 }]))
  const onError = (provider, error) => logger.warn(`${provider} 模型目录读取失败：${error.message}`)
  const groups = (await Promise.all([...adapters.keys()].map(provider => collectGatewayModels({
    listProviders: () => [{ id: provider }],
    listModels: id => ctx.llm.listModels(id),
  }, onError)))).flat()
  for (const { provider, models } of groups) sources[provider] = { ok: true, count: models.length }
  const infos = new Map()
  const views = await collectGatewayEffortViews({
    async resolveModelInfo(provider, model) {
      const info = await ctx.llm.resolveModel(provider, model)
      infos.set(`${provider}/${model}`, info)
      return info
    },
  }, groups, onError)
  const rows = toOpenAiModels(groups, views).map(row => ({
    ...row, channel: row.owned_by, vision: row.input?.includes('image') === true,
    context_window: row.context_window ?? infos.get(row.id)?.context?.contextWindow,
    max_tokens: row.max_tokens ?? infos.get(row.id)?.defaultMaxTokens,
    reasoningConfig: infos.get(row.id)?.reasoning,
  }))
  return { rows, sources }
}

async function rpc(call, signal) {
  if (call.method === 'login.poll' && loginAliases.has(call.payload?.accountId)) {
    const alias = loginAliases.get(call.payload.accountId)
    if (call.payload.provider && call.payload.provider !== alias.provider) throw new Error('授权流程不属于该渠道')
    return { ok: true, value: { done: true, success: true, accountId: alias.id } }
  }
  const login = logins.get(call.payload?.accountId)
  if (call.method === 'account.delete' && login && !login.done) return rpc({ method: 'login.cancel', payload: { provider: login.provider, accountId: call.payload.accountId } }, signal)
  if (call.method === 'login.cancel') {
    if (!login || login.provider !== call.payload.provider) throw new Error('该授权流程不存在或已结束')
    if (login.done && login.success) return { ok: true, value: { done: true, cancelled: false } }
    await login.flow.close?.()
    await login.flow.result.catch(() => {})
    const account = (await ctx.accountPool.listAllAccounts()).find(a => a.id === call.payload.accountId)
    if (account) { await ctx.accountPool.removeAccount(account.id) }
    logins.delete(call.payload.accountId)
    return { ok: true, value: { cancelled: true } }
  }
  if (call.method === 'login.poll' && login?.done && !login.success) return { ok: true, value: { done: true, success: false, error: '授权未完成或已过期，请重新连接' } }
  const route = routes.get('/api/channel-pack')
  if (!route) throw new Error('渠道管理接口未注册')
  const capture = { started: [] }
  const response = await loginContext.run(capture, () => route.fetch(new Request('http://localhost/api/channel-pack', {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal,
    body: JSON.stringify({ type: 'client-request', rpcId: 'standalone', method: 'channel-pack', payload: call }),
  })))
  const reply = await response.json()
  if (call.method === 'login.poll' && reply.result?.value?.done && reply.result.value.success) {
    const job = finalizingLogin.then(async () => {
      const accounts = await ctx.accountPool.listAllAccounts()
      const current = accounts.find(a => a.id === call.payload.accountId)
      if (!current || !['trae', 'qoder', 'qodercn', 'cline'].includes(current.provider)) return
      const identityField = current.provider === 'cline' ? 'account_id' : 'uid'
      const fresh = await credentials.resolve(current.credentialRef)
      let identity
      try { identity = JSON.parse(fresh?.value)[identityField] } catch { return }
      if (typeof identity !== 'string' || !identity) return
      for (const previous of accounts) {
        if (previous.id === current.id || previous.provider !== current.provider || previous.createdAt > current.createdAt) continue
        let previousIdentity
        try { previousIdentity = JSON.parse((await credentials.resolve(previous.credentialRef))?.value)[identityField] } catch { continue }
        if (previousIdentity !== identity) continue
        // A second authorization of one account is a refreshed connection, not
        // a second quota source. Keep its name, order and enabled preference.
        await credentials.set(previous.credentialRef, fresh.value)
        await ctx.accountPool.updateAccount(previous.id, { expiresAt: current.expiresAt, refreshable: current.refreshable })
        await ctx.accountPool.removeAccount(current.id)
        loginAliases.set(current.id, { id: previous.id, provider: current.provider })
        if (loginAliases.size > 128) loginAliases.delete(loginAliases.keys().next().value)
        reply.result.value.accountId = previous.id
        break
      }
    })
    finalizingLogin = job.catch(() => {})
    await job
  }
  if (call.method === 'account.create' && reply.result?.ok && capture.started.length) {
    const item = { provider: call.payload.provider, at: Date.now(), flow: capture.started[0], url: reply.result.value.loginUrl, done: false }
    logins.set(reply.result.value.accountId, item)
    void item.flow.result.then(() => { item.done = true; item.success = true; logins.delete(reply.result.value.accountId) }, () => { item.done = true; item.success = false })
  }
  if (call.method === 'account.list' && reply.result?.ok) {
    for (const account of reply.result.value.accounts) {
      const pending = logins.get(account.id)
      if (pending && !pending.done) account.login = { url: pending.url, at: pending.at }
    }
  }
  return reply.result
}

/**
 * Project the Anthropic/harness request shape onto the OpenAI body the channel
 * adapters parse. `/v1/messages` hands over harness messages and flat tools,
 * not an `openAi` body; without this the adapter rejects the turn for having no
 * messages and silently loses tools, max_tokens and temperature.
 */
async function complete(request, id, signal) {
  const slash = request.model.indexOf('/')
  const provider = request.model.slice(0, slash)
  const model = request.model.slice(slash + 1)
  // 禁用模型和供应商必须同时影响统一 API，不能只隐藏页面。
  if (!(await ctx.llm.listModels(provider)).some(row => row.id === model)) throw Object.assign(new Error('模型不存在或已停用'), { statusCode: 404 })
  const body = { ...(request.responsesBody ?? request.openAi), model: request.model }
  const resolved = await ctx.llm.resolveModel(provider, model, signal)
  const effort = normalizeReasoningEffort(request.responses ? responsesReasoningEffort(body) : body.reasoning_effort, resolved, provider, model,
    notice => logger.info(`${request.model}：思考档位 ${notice.requested} ${notice.applied ? `映射为 ${notice.applied}` : '使用模型默认'}`))
  const requestedEffort = request.responses ? responsesReasoningEffort(body) : body.reasoning_effort
  if (requestedEffort !== undefined && effort !== requestedEffort) throw Object.assign(new Error('该模型不支持指定的思考档位；请明确选择它支持的档位后再试'), { statusCode: 400, code: 'UNSUPPORTED_REASONING_EFFORT' })
  const requested = request.responses ? responsesMaxOutputTokens(body) : body.max_completion_tokens ?? body.max_tokens
  const maxTokens = typeof requested === 'number' ? normalizeMaxTokens(requested, provider, model) : undefined
  const convert = request.responses ? toResponsesGenerateOptions : toGenerateOptions
  const options = await convert(body, signal, effort, maxTokens, { bridge: attachments }, dropped => logger.warn(`忽略无法表达的工具类型：${dropped.type}`))
  options.sessionId = `standalone:${String(body.user ?? body.conversation ?? 'shared')}`
  for await (const chunk of ctx.llm.stream(markGatewayChannel(options))) {
    if (signal.aborted) throw new Error('请求已取消')
    send({ type: 'chunk', id, chunk })
  }
}

parentPort.on('message', async message => {
  if (message.type === 'credential-result') return
  if (message.type === 'cancel') { controllers.get(message.id)?.abort(); return }
  if (message.type === 'close') {
    closed = true
    for (const controller of controllers.values()) controller.abort()
    for (const login of logins.values()) if (!login.done) { try { await login.flow.close?.() } catch {} }
    logins.clear()
    credentials.dispose()
    for (const cleanup of cleanups.reverse()) { try { await cleanup() } catch {} }
    send({ type: 'closed' })
    return
  }
  const { id, type } = message
  const controller = new AbortController()
  controllers.set(id, controller)
  try {
    if (closed) throw new Error('渠道已停止')
    if (type === 'models') send({ type: 'result', id, value: await models() })
    else if (type === 'rpc') send({ type: 'result', id, value: await rpc(message.call, controller.signal) })
    else if (type === 'import-owned') {
      let imported = 0
      for (const item of message.accounts) {
        if (!adapters.has(item.provider) || typeof item.secret !== 'string') throw new Error('白饭鱼迁移条目无效')
        if ((await ctx.accountPool.listAllAccounts()).some(a => a.id === item.id)) continue
        const { secret, ...entry } = item
        await credentials.set(entry.credentialRef, secret)
        await ctx.accountPool.addAccount(entry)
        imported++
      }
      send({ type: 'result', id, value: { imported } })
    }
    else if (type === 'complete') { await complete(message.request, id, controller.signal); send({ type: 'result', id }) }
    else throw new Error('未知渠道操作')
  } catch (error) {
    send({ type: 'error', id, message: error.message, code: error.code, statusCode: error.statusCode ?? error.status })
  } finally { controllers.delete(id) }
})

apply(ctx, { disableOpencode: true })
// Reuse the upstream flow objects to cancel listeners/pollers and restore the
// waiting state after a page refresh, instead of merely stopping browser polling.
for (const service of new Set(Object.values(ctx))) {
  for (const method of ['startLogin', 'startWechatLogin']) {
    if (typeof service?.[method] !== 'function') continue
    const original = service[method].bind(service)
    service[method] = async (...args) => {
      const capture = loginContext.getStore()
      const flow = await original(...args)
      if (flow?.result) capture?.started.push(flow)
      return flow
    }
  }
}
send({ type: 'ready', providers: [...adapters.keys()] })
