// P2-1 运行核心 + DSH 适配器：离线验证。
//
// 验证的是「同一个核心同时服务原生与反代」这个结构，以及协议映射的正确性：
//   - 目录：局部传输失败不让其它渠道消失；
//   - 派发：错误归因、取消传播、递归守卫；
//   - 适配器：五个方法齐全、重试策略是已解析的扁平对象、chunk 词表与宿主一致；
//   - 消息映射：DSH 词表 → OpenAI 载荷，工具调用与结果不丢。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRuntime, laneModelId, RUNTIME_PROVIDER } from '../src/runtime/index.js';
import { createTransportRegistry, createOfmCompatTransport, mapOpenAiChunk, mapFinishReason } from '../src/runtime/transports.js';
import { parseSseFrames, extractData } from '../src/runtime/sse.js';
import { createBaifanyuAdapter, toOpenAiPayload, normalizeUsage } from '../src/dsh-adapter.js';

// ── 测试替身 ─────────────────────────────────────────────────────────────────

function fakeAccounts(list) {
  return { list: () => ({ revision: 1, accounts: list }) };
}

function fakeTransport({ id = 'fake', models = ['m1', 'm2'], chunks = [], failList = null } = {}) {
  return {
    id,
    kind: 'fake',
    configured: true,
    describe: () => ({ id, kind: 'fake' }),
    async listModels() {
      if (failList !== null) return { available: false, reason: failList, models: [] };
      return { available: true, reason: '', models };
    },
    async *stream({ model, payload }) {
      this.calls ??= [];
      this.calls.push({ model, payload });
      for (const chunk of chunks) yield chunk;
    },
  };
}

const account = (channel, extra = {}) => ({
  id: `acc-${channel}`, channel, credentialRef: `baifanyu-account/account-${channel}`,
  state: 'connected', enabled: true, ...extra,
});

// ── 目录 ─────────────────────────────────────────────────────────────────────

test('目录：每个启用渠道 × 传输模型，id 形如 channel-model', async () => {
  const transport = fakeTransport({ models: ['dfmodel', 'qfmodel'] });
  const runtime = createRuntime({
    accounts: fakeAccounts([account('qodercn'), account('trae')]),
    transports: createTransportRegistry([transport]),
    defaultTransport: 'fake',
  });
  const catalog = await runtime.catalog();
  assert.deepEqual(catalog.channels, ['qodercn', 'trae']);
  assert.equal(catalog.entries.length, 4, '两个渠道 × 两个模型');
  assert.ok(catalog.entries.some(entry => entry.id === laneModelId('qodercn', 'dfmodel')));
  assert.equal(laneModelId('qodercn', 'dfmodel'), 'qodercn-dfmodel');
  assert.equal(catalog.entries[0].provider, RUNTIME_PROVIDER);
});

test('目录：局部传输失败只影响该渠道，其它渠道仍在', async () => {
  const ok = fakeTransport({ id: 'ok', models: ['m'] });
  const bad = fakeTransport({ id: 'bad', failList: '端点拒绝了这个 Key' });
  const runtime = createRuntime({
    accounts: fakeAccounts([account('qodercn'), account('trae')]),
    transports: createTransportRegistry([ok, bad]),
    resolveTransport: channel => (channel === 'trae' ? 'bad' : 'ok'),
  });
  const catalog = await runtime.catalog();
  assert.deepEqual(catalog.entries.map(e => e.channel), ['qodercn']);
  assert.equal(catalog.failures.length, 1);
  assert.equal(catalog.failures[0].channel, 'trae');
  assert.match(catalog.failures[0].reason, /拒绝/);
});

test('目录：禁用或需重连的账号不计入渠道', async () => {
  const transport = fakeTransport();
  const runtime = createRuntime({
    accounts: fakeAccounts([
      account('qodercn'),
      account('trae', { enabled: false }),
      account('qoder', { state: 'needs-relogin' }),
    ]),
    transports: createTransportRegistry([transport]),
    defaultTransport: 'fake',
  });
  const catalog = await runtime.catalog();
  assert.deepEqual(catalog.channels, ['qodercn']);
});

test('目录：模型 id 里的特殊字符被规整，不会拼出带斜杠的 id', () => {
  assert.equal(laneModelId('qodercn', 'z-ai/glm-5.3-flash'), 'qodercn-z-ai-glm-5.3-flash');
  assert.equal(laneModelId('trae', 'deepseek-v4.1-flash'), 'trae-deepseek-v4.1-flash');
});

test('目录：网关已带渠道前缀的模型名不再二次加前缀', () => {
  // 网关 /v1/models 返回的是 `provider/model`；直接拼会得到 trae-trae-... 这种双重前缀。
  assert.equal(laneModelId('trae', 'trae/deepseek-v4.1-flash'), 'trae-deepseek-v4.1-flash');
  assert.equal(laneModelId('qodercn', 'qodercn/dfmodel'), 'qodercn-dfmodel');
  // 只有同名前缀才剥：别的渠道的模型名保持原样（仍会被规整成合法 id）。
  assert.equal(laneModelId('trae', 'qoder/dfmodel'), 'trae-qoder-dfmodel');
});

// ── 派发 ─────────────────────────────────────────────────────────────────────

test('派发：把模型与载荷交给对应传输，chunk 带上 attemptId', async () => {
  const transport = fakeTransport({ chunks: [{ type: 'text', text: '你好' }, { type: 'finish', reason: 'stop' }] });
  const runtime = createRuntime({
    accounts: fakeAccounts([account('qodercn')]),
    transports: createTransportRegistry([transport]),
    defaultTransport: 'fake',
  });
  const catalog = await runtime.catalog();
  const lane = catalog.entries[0];
  const seen = [];
  for await (const chunk of runtime.dispatch({ lane, payload: { messages: [] } })) seen.push(chunk);
  assert.equal(seen.length, 2);
  assert.equal(seen[0].text, '你好');
  assert.equal(typeof seen[0].attemptId, 'string');
  assert.equal(transport.calls.length, 1);
  assert.equal(transport.calls[0].model, 'm1');
});

test('派发：传输报错如实归因，不吞成空回合', async () => {
  const transport = fakeTransport({ chunks: [{ type: 'error', code: 'UPSTREAM_429', message: '太频繁' }] });
  const runtime = createRuntime({
    accounts: fakeAccounts([account('qodercn')]),
    transports: createTransportRegistry([transport]),
    defaultTransport: 'fake',
  });
  const lane = (await runtime.catalog()).entries[0];
  const seen = [];
  for await (const chunk of runtime.dispatch({ lane, payload: {} })) seen.push(chunk);
  assert.equal(seen[0].type, 'error');
  assert.equal(seen[0].code, 'UPSTREAM_429');
});

test('派发：模型不在目录里时明确拒绝', async () => {
  const runtime = createRuntime({
    accounts: fakeAccounts([account('qodercn')]),
    transports: createTransportRegistry([fakeTransport()]),
    defaultTransport: 'fake',
  });
  const seen = [];
  for await (const chunk of runtime.dispatch({ lane: undefined, payload: {} })) seen.push(chunk);
  assert.equal(seen[0].code, 'MODEL_UNKNOWN');
});

test('派发：递归守卫——运输指回自身时拒绝，不发起请求', async () => {
  const transport = fakeTransport();
  const runtime = createRuntime({
    accounts: fakeAccounts([account('qodercn')]),
    transports: createTransportRegistry([transport]),
    defaultTransport: 'fake',
  });
  const seen = [];
  for await (const chunk of runtime.dispatch({ lane: { channel: 'qodercn', model: 'm', transport: 'baifanyu-self', provider: RUNTIME_PROVIDER }, payload: {} })) seen.push(chunk);
  assert.equal(seen[0].code, 'RECURSION_REFUSED');
  assert.equal(transport.calls ?? 0, 0, '不得发出请求');
});

test('派发：取消传播，不把取消当成渠道故障', async () => {
  const controller = new AbortController();
  const transport = {
    id: 'slow', configured: true,
    async listModels() { return { available: true, models: ['m'] }; },
    async *stream({ signal }) {
      yield { type: 'text', text: 'a' };
      await new Promise(resolve => setTimeout(resolve, 50));
      if (signal?.aborted) { yield { type: 'error', code: 'CANCELLED', message: '已取消' }; return; }
      yield { type: 'text', text: 'b' };
    },
  };
  const runtime = createRuntime({
    accounts: fakeAccounts([account('qodercn')]),
    transports: createTransportRegistry([transport]),
    defaultTransport: 'slow',
  });
  const lane = (await runtime.catalog()).entries[0];
  const seen = [];
  for await (const chunk of runtime.dispatch({ lane, payload: {}, signal: controller.signal })) {
    seen.push(chunk);
    if (chunk.type === 'text') controller.abort();
  }
  assert.equal(seen.at(-1).code, 'CANCELLED');
});

test('未注册的传输明确报错', () => {
  const registry = createTransportRegistry([]);
  assert.throws(() => registry.get('nope'), /未注册的传输/);
  assert.equal(registry.has('nope'), false);
  assert.deepEqual(registry.ids(), []);
});

// ── 适配器 ───────────────────────────────────────────────────────────────────

test('适配器：providerInfo 的 id 必须等于注册名', () => {
  const runtime = createRuntime({ accounts: fakeAccounts([]), transports: createTransportRegistry([]), defaultTransport: undefined });
  const adapter = createBaifanyuAdapter({ runtime });
  assert.deepEqual(adapter.providerInfo('baifanyu'), { id: 'baifanyu', name: '白饭鱼' });
});

test('适配器：重试策略是已解析的扁平对象，宿主层不放大物理次数', () => {
  const runtime = createRuntime({ accounts: fakeAccounts([]), transports: createTransportRegistry([]) });
  const adapter = createBaifanyuAdapter({ runtime });
  const policy = adapter.providerRetryPolicy();
  assert.equal(typeof policy.initialDelayMs, 'number', '必须是顶层数值，嵌套会让退避变 NaN');
  assert.equal(typeof policy.maxDelayMs, 'number');
  assert.equal(typeof policy.jitterRatio, 'number');
  assert.equal(policy.maxRetries, 0, '尝试预算归调度层，宿主层不再重试');
  assert.deepEqual(policy.retryableCodes, []);
});

test('适配器：listModels / resolveModel 反映目录；未知模型不编造能力', async () => {
  const transport = fakeTransport({ models: ['dfmodel'] });
  const runtime = createRuntime({
    accounts: fakeAccounts([account('qodercn')]),
    transports: createTransportRegistry([transport]),
    defaultTransport: 'fake',
  });
  const adapter = createBaifanyuAdapter({ runtime });
  const models = await adapter.listModels('baifanyu');
  assert.equal(models.length, 1);
  assert.equal(models[0].id, 'qodercn-dfmodel');
  assert.equal(models[0].provider, 'baifanyu');

  const known = await adapter.resolveModel('baifanyu', 'qodercn-dfmodel');
  assert.equal(known.id, 'qodercn-dfmodel');
  assert.ok(known.context.contextWindow > 0);

  const unknown = await adapter.resolveModel('baifanyu', 'not-in-catalog');
  assert.equal(unknown.id, 'not-in-catalog');
  assert.equal(unknown.context.contextWindow, 131072, '未知模型用保守默认，不假装知道');
});

test('适配器：stream 输出宿主词表的 chunk（block-start → delta → finish）', async () => {
  const transport = fakeTransport({
    chunks: [
      { type: 'reasoning', text: '想' },
      { type: 'text', text: '你好' },
      { type: 'text', text: '世界' },
      { type: 'usage', usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } },
      { type: 'finish', reason: 'stop' },
    ],
  });
  const runtime = createRuntime({
    accounts: fakeAccounts([account('qodercn')]),
    transports: createTransportRegistry([transport]),
    defaultTransport: 'fake',
  });
  const adapter = createBaifanyuAdapter({ runtime });
  const prepared = await adapter.prepareCall('baifanyu', 'qodercn-m1');
  const chunks = [];
  for await (const chunk of prepared.stream({ messages: [{ role: 'user', content: 'hi' }], maxTokens: 64 })) chunks.push(chunk);

  // 宿主顺序：块开始 → 增量 → 块结束 → usage → finish。缺 block-end 会让
  // blockIsVisible 判定拿不到块，界面上就等于丢了这段输出。
  assert.deepEqual(chunks.map(c => c.type), [
    'block-start', 'reasoning-delta', 'block-start', 'text-delta', 'text-delta',
    'block-end', 'block-end', 'usage', 'finish',
  ]);
  assert.equal(chunks[0].blockType, 'reasoning');
  assert.equal(chunks[2].blockType, 'text');
  const closes = chunks.filter(c => c.type === 'block-end');
  assert.deepEqual(closes[0].block, { type: 'reasoning', text: '想' });
  assert.deepEqual(closes[1].block, { type: 'text', text: '你好世界' });
  assert.equal(chunks[7].usage.inputTokens, 3);
  assert.deepEqual(chunks.at(-1).reason, { kind: 'stop' }, '宿主的 finish reason 是对象');
});

test('适配器：上游把 usage 放在 finish 之后时，宿主仍先收到 usage 再收到 finish', async () => {
  const transport = fakeTransport({
    chunks: [
      { type: 'text', text: 'ok' },
      { type: 'finish', reason: 'stop' },
      { type: 'usage', usage: { prompt_tokens: 7, completion_tokens: 1 } },
    ],
  });
  const runtime = createRuntime({
    accounts: fakeAccounts([account('qodercn')]),
    transports: createTransportRegistry([transport]),
    defaultTransport: 'fake',
  });
  const adapter = createBaifanyuAdapter({ runtime });
  const prepared = await adapter.prepareCall('baifanyu', 'qodercn-m1');
  const chunks = [];
  for await (const chunk of prepared.stream({ messages: [] })) chunks.push(chunk);
  const order = chunks.map(c => c.type);
  assert.ok(order.indexOf('usage') < order.indexOf('finish'), 'usage 必须在 finish 之前');
  assert.equal(chunks.find(c => c.type === 'usage').usage.inputTokens, 7);
  assert.equal(chunks.at(-1).type, 'finish');
});

test('适配器：工具调用映射成 tool-call-delta，且带 argumentsDelta', async () => {
  const transport = fakeTransport({
    chunks: [
      { type: 'tool-calls', calls: [{ index: 0, id: 'c1', function: { name: 'read', arguments: '{"p":' } }] },
      { type: 'tool-calls', calls: [{ index: 0, function: { arguments: '"x"}' } }] },
      { type: 'finish', reason: 'tool-calls' },
    ],
  });
  const runtime = createRuntime({
    accounts: fakeAccounts([account('qodercn')]),
    transports: createTransportRegistry([transport]),
    defaultTransport: 'fake',
  });
  const adapter = createBaifanyuAdapter({ runtime });
  const prepared = await adapter.prepareCall('baifanyu', 'qodercn-m1');
  const chunks = [];
  for await (const chunk of prepared.stream({ messages: [] })) chunks.push(chunk);
  const starts = chunks.filter(c => c.type === 'block-start');
  assert.equal(starts.length, 1, '同一个工具调用只开一个块');
  assert.equal(starts[0].blockType, 'tool-call');
  const deltas = chunks.filter(c => c.type === 'tool-call-delta');
  assert.equal(deltas.length, 2);
  assert.equal(deltas[0].name, 'read');
  assert.equal(deltas[0].argumentsDelta + deltas[1].argumentsDelta, '{"p":"x"}');
  assert.deepEqual(chunks.at(-1).reason, { kind: 'tool-calls' });
  // 工具块的 block-end 要带组装好的参数——宿主据此执行调用。
  const close = chunks.find(c => c.type === 'block-end');
  assert.deepEqual(close.block, { type: 'tool-call', id: 'c1', name: 'read', arguments: '{"p":"x"}' });
});

test('适配器：传输报错时抛出，宿主能把它当回合失败处理', async () => {
  const transport = fakeTransport({ chunks: [{ type: 'error', code: 'UPSTREAM_500', message: '炸了' }] });
  const runtime = createRuntime({
    accounts: fakeAccounts([account('qodercn')]),
    transports: createTransportRegistry([transport]),
    defaultTransport: 'fake',
  });
  const adapter = createBaifanyuAdapter({ runtime });
  const prepared = await adapter.prepareCall('baifanyu', 'qodercn-m1');
  await assert.rejects(async () => {
    for await (const _ of prepared.stream({ messages: [] })) { /* 消费到抛错 */ }
  }, (error) => error.code === 'UPSTREAM_500');
});

test('适配器：取消不当作失败——迭代器正常结束而不是抛错', async () => {
  const controller = new AbortController();
  const transport = {
    id: 'slow', configured: true,
    async listModels() { return { available: true, models: ['m'] }; },
    async *stream({ signal }) {
      yield { type: 'text', text: 'a' };
      await new Promise(resolve => setTimeout(resolve, 30));
      if (signal?.aborted) { yield { type: 'error', code: 'CANCELLED', message: '已取消' }; return; }
      yield { type: 'text', text: 'b' };
    },
  };
  const runtime = createRuntime({
    accounts: fakeAccounts([account('qodercn')]),
    transports: createTransportRegistry([transport]),
    defaultTransport: 'slow',
  });
  const adapter = createBaifanyuAdapter({ runtime });
  const prepared = await adapter.prepareCall('baifanyu', 'qodercn-m');
  const types = [];
  for await (const chunk of prepared.stream({ messages: [], signal: controller.signal })) {
    types.push(chunk.type);
    if (chunk.type === 'text-delta') controller.abort();
  }
  assert.equal(types.includes('text-delta'), true);
  // 取消后不再有 finish（宿主持有取消语义），但也没有抛错
});

// ── 消息与 usage 映射 ────────────────────────────────────────────────────────

test('消息映射：system/user/assistant/tool 都转成 OpenAI 形状', () => {
  const payload = toOpenAiPayload({
    messages: [
      { role: 'system', content: [{ type: 'text', text: '你是助手' }] },
      { role: 'user', content: [{ type: 'text', text: '你好' }] },
      { role: 'assistant', content: [
        { type: 'text', text: '我查一下' },
        { type: 'tool-call', id: 'c1', name: 'read', arguments: '{"p":"x"}' },
      ] },
      { role: 'tool', content: [{ type: 'text', text: '文件内容' , id: 'c1' }] },
    ],
    maxTokens: 128,
  });
  assert.equal(payload.messages[0].role, 'system');
  assert.equal(payload.messages[0].content, '你是助手');
  assert.equal(payload.messages[2].tool_calls[0].function.name, 'read');
  assert.equal(payload.messages[3].role, 'tool');
  assert.equal(payload.messages[3].tool_call_id, 'c1');
  assert.equal(payload.max_tokens, 128);
});

test('消息映射：未知 role 按 user 文本传过去，不丢内容', () => {
  const payload = toOpenAiPayload({ messages: [{ role: 'critical', content: [{ type: 'text', text: '重要' }] }] });
  assert.equal(payload.messages[0].role, 'user');
  assert.equal(payload.messages[0].content, '重要');
});

test('Native projection preserves flat tool schemas, explicit effort and both generations of tool results', () => {
  const payload = toOpenAiPayload({ reasoningEffort: 'high', tools: [{ name: 'lookup', description: 'Find data', parameters: { type: 'object' } }], messages: [
    { role: 'assistant', content: [{ type: 'tool-call', id: 'old-call', name: 'lookup', arguments: '{}' }] },
    { role: 'user', content: [{ type: 'tool-result', toolCallId: 'old-call', content: [{ type: 'text', text: 'old answer' }] }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'new-call', name: 'lookup', arguments: '{}' }] },
    { role: 'tool', source: { callId: 'new-call' }, content: [{ type: 'text', text: 'new answer' }] },
    { role: 'user', content: [{ type: 'image', attachment: { url: 'data:image/png;base64,AA==' } }] },
  ] });
  assert.equal(payload.tools[0].function.name, 'lookup');
  assert.equal(payload.reasoning_effort, 'high');
  assert.deepEqual(payload.messages.filter(m => m.role === 'tool').map(m => m.content), ['old answer', 'new answer']);
  assert.equal(payload.messages.at(-1).content[0].type, 'image_url');
  assert.throws(() => toOpenAiPayload({ messages: [{ role: 'user', content: [{ type: 'image', attachment: {} }] }] }), /图片/);
});

test('usage 归一化：OpenAI 与宿主两种字段名都认', () => {
  assert.deepEqual(normalizeUsage({ prompt_tokens: 1, completion_tokens: 2 }), { inputTokens: 1, outputTokens: 2 });
  assert.deepEqual(normalizeUsage({ input_tokens: 3, output_tokens: 4 }), { inputTokens: 3, outputTokens: 4 });
  assert.deepEqual(normalizeUsage(null), { inputTokens: 0, outputTokens: 0 });
});

test('OpenAI chunk 映射：文本/思考/工具/结束/错误', () => {
  assert.equal(mapOpenAiChunk(JSON.stringify({ choices: [{ delta: { content: 'a' } }] })).type, 'text');
  assert.equal(mapOpenAiChunk(JSON.stringify({ choices: [{ delta: { reasoning_content: 'r' } }] })).type, 'reasoning');
  assert.equal(mapOpenAiChunk(JSON.stringify({ choices: [{ delta: { tool_calls: [{ id: 't' }] } }] })).type, 'tool-calls');
  assert.equal(mapOpenAiChunk(JSON.stringify({ choices: [{ delta: {}, finish_reason: 'length' }] })).reason, 'max-tokens');
  assert.equal(mapOpenAiChunk(JSON.stringify({ error: { message: '炸' } })).code, 'UPSTREAM_ERROR');
  assert.equal(mapOpenAiChunk(JSON.stringify({ choices: [] })), undefined, '认不出的形状返回 undefined');
  assert.equal(mapOpenAiChunk('not json'), undefined);
});

test('finish_reason 映射', () => {
  assert.equal(mapFinishReason('stop'), 'stop');
  assert.equal(mapFinishReason('length'), 'max-tokens');
  assert.equal(mapFinishReason('tool_calls'), 'tool-calls');
  assert.equal(mapFinishReason('weird'), 'stop');
});

// ── 传输的 SSE 解析 ──────────────────────────────────────────────────────────

test('SSE：跨 chunk 断包与注释心跳都能正确处理', async () => {
  const frames = [
    ': keepalive\n\n',
    'data: {"a":1}\n\n',
    'data: {"b":',
    '2}\n\n',
  ];
  const body = (async function* generate() {
    for (const frame of frames) yield new TextEncoder().encode(frame);
  })();
  const collected = [];
  for await (const data of parseSseFrames({ body })) collected.push(data);
  assert.deepEqual(collected, ['{"a":1}', '{"b":2}']);
});

test('SSE：extractData 跳过注释与其它字段，支持多行 data', () => {
  assert.equal(extractData(': keepalive'), undefined);
  assert.equal(extractData('event: x\nid: 1'), undefined);
  assert.equal(extractData('data: hello'), 'hello');
  assert.equal(extractData('data: a\ndata: b'), 'a\nb');
  assert.equal(extractData(''), undefined);
});

// ── 传输：OpenAI 兼容实现（假上游） ──────────────────────────────────────────

test('ofm-compat 传输：流式响应映射成归一化 chunk', async () => {
  const sse = [
    'data: {"choices":[{"delta":{"content":"你"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"好"}}]}\n\n',
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
    'data: [DONE]\n\n',
  ];
  let index = 0;
  const fetcher = async () => ({
    ok: true, status: 200,
    body: (async function* generate() {
      for (const frame of sse) yield new TextEncoder().encode(frame);
    })(),
  });
  const transport = createOfmCompatTransport({ baseUrl: 'http://fake', apiKey: 'k', fetcher });
  const chunks = [];
  for await (const chunk of transport.stream({ model: 'm', payload: { messages: [] } })) chunks.push(chunk);
  assert.deepEqual(chunks.map(c => c.type), ['text', 'text', 'finish']);
  assert.equal(chunks[0].text, '你');
  assert.equal(chunks[2].reason, 'stop');
});

test('ofm-compat 传输：HTTP 错误与网络失败分别归因', async () => {
  const http500 = createOfmCompatTransport({ baseUrl: 'http://fake', fetcher: async () => ({ ok: false, status: 500, text: async () => 'boom' }) });
  const chunks1 = [];
  for await (const chunk of http500.stream({ model: 'm', payload: {} })) chunks1.push(chunk);
  assert.equal(chunks1[0].code, 'UPSTREAM_500');

  const broken = createOfmCompatTransport({ baseUrl: 'http://fake', fetcher: async () => { throw new Error('ECONNRESET'); } });
  const chunks2 = [];
  for await (const chunk of broken.stream({ model: 'm', payload: {} })) chunks2.push(chunk);
  assert.equal(chunks2[0].code, 'TRANSPORT_FAILED');
});

test('ofm-compat 传输：未配置 base URL 时不假装可用', async () => {
  const transport = createOfmCompatTransport({ baseUrl: '' });
  assert.equal(transport.configured, false);
  const chunks = [];
  for await (const chunk of transport.stream({ model: 'm', payload: {} })) chunks.push(chunk);
  assert.equal(chunks[0].code, 'TRANSPORT_UNCONFIGURED');
  const listed = await transport.listModels();
  assert.equal(listed.available, false);
});

test('ofm-compat 传输：listModels 局部失败给出原因', async () => {
  const denied = createOfmCompatTransport({ baseUrl: 'http://fake', fetcher: async () => ({ status: 401, ok: false }) });
  const result = await denied.listModels();
  assert.equal(result.available, false);
  assert.match(result.reason, /拒绝/);
});

test('ofm-compat 传输：按渠道过滤网关模型，一个账号不会看到别人的模型', async () => {
  const fetcher = async () => ({
    status: 200,
    ok: true,
    json: async () => ({ data: [
      { id: 'trae/deepseek-v4.1-flash' },
      { id: 'qodercn/dfmodel' },
      { id: 'our-free-model/big-pickle' },
      { id: 'trae' },
      { id: '' },
    ] }),
  });
  const transport = createOfmCompatTransport({ baseUrl: 'http://gw', apiKey: 'k', fetcher });
  const trae = await transport.listModels({ channel: 'trae' });
  assert.deepEqual(trae.models, ['trae/deepseek-v4.1-flash', 'trae']);
  const all = await transport.listModels();
  assert.equal(all.models.length, 4, '不指定渠道时保持原样（去掉空 id）');
});

test('目录端到端：网关按 provider/ 前缀分组，账号由网关自己管', async () => {
  const fetcher = async () => ({
    status: 200,
    ok: true,
    json: async () => ({ data: [{ id: 'trae/deepseek-v4.1-flash' }, { id: 'qodercn/dfmodel' }, { id: 'noprefix' }] }),
  });
  const runtime = createRuntime({
    // 关键：白饭鱼里**没有**任何账号，网关模型仍要可用——否则装完插件是空的。
    accounts: fakeAccounts([]),
    transports: createTransportRegistry([createOfmCompatTransport({ id: 'gw', baseUrl: 'http://gw', fetcher })]),
    defaultTransport: 'gw',
  });
  const catalog = await runtime.catalog();
  assert.deepEqual(catalog.entries.map(e => e.model), ['trae/deepseek-v4.1-flash', 'qodercn/dfmodel'], '无前缀条目猜不出渠道，跳过');
  assert.deepEqual(catalog.channels.sort(), ['qodercn', 'trae']);
  const trae = catalog.entries.find(e => e.channel === 'trae');
  assert.equal(trae.id, 'trae-deepseek-v4.1-flash');
  assert.equal(trae.name, 'trae / deepseek-v4.1-flash', '展示名不带渠道前缀');
});

test('目录：账号渠道与网关重叠时不重复出条目', async () => {
  const gateway = createOfmCompatTransport({
    id: 'gw', baseUrl: 'http://gw',
    fetcher: async () => ({ status: 200, ok: true, json: async () => ({ data: [{ id: 'trae/x' }] }) }),
  });
  const runtime = createRuntime({
    accounts: fakeAccounts([account('trae')]),
    transports: createTransportRegistry([gateway]),
    defaultTransport: 'gw',
  });
  const catalog = await runtime.catalog();
  assert.equal(catalog.entries.filter(e => e.id === 'trae-x').length, 1);
});
test('ofm-compat 传输：finish 与 usage 同帧时不丢账目', async () => {
  const sse = [
    'data: {"choices":[{"delta":{"content":"ok"}}]}',
    '',
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":9,"completion_tokens":2,"total_tokens":11}}',
    '',
    'data: [DONE]',
    '',
  ].join('\n');
  const fetcher = async () => ({
    ok: true,
    status: 200,
    body: (async function* () { yield Buffer.from(sse, 'utf8'); })(),
  });
  const transport = createOfmCompatTransport({ id: 'gw', baseUrl: 'http://gw', fetcher });
  const chunks = [];
  for await (const chunk of transport.stream({ model: 'trae/x', payload: { messages: [] } })) chunks.push(chunk);
  assert.deepEqual(chunks.map(c => c.type), ['text', 'usage', 'finish']);
  assert.equal(chunks[1].usage.total_tokens, 11);
});
// ── 自递归与目录快照 ─────────────────────────────────────────────────────────
// 宿主渠道网关在列 /v1/models 时会枚举白饭鱼自己；如果白饭鱼列目录时又去打
// 那个网关，双方互等，8 秒后一起失败（实测症状：/catalog「探测超时」、
// 网关里 baifanyu=0）。这组测试锁住「请求路径不发会回到自己的 HTTP」。

function gatewayTransport({ ids, onList } = {}) {
  let calls = 0;
  return {
    id: 'gw',
    kind: 'ofm-compat',
    configured: true,
    describe: () => ({ id: 'gw', kind: 'ofm-compat' }),
    get calls() { return calls; },
    async listModels() {
      calls += 1;
      onList?.(calls);
      return { available: true, reason: '', models: ids };
    },
  };
}

test('目录：宿主正在枚举我们时（重入）不发 HTTP，直接用快照', async () => {
  let runtime;
  const transport = gatewayTransport({ ids: ['trae/x'], onList: () => { /* 第一次由预热触发 */ } });
  runtime = createRuntime({
    accounts: fakeAccounts([]),
    transports: createTransportRegistry([transport]),
    defaultTransport: 'gw',
    refreshMs: 0,
  });
  // 模拟宿主回调：第一次 listModels 内部再次请求目录（重入）。
  const original = transport.listModels.bind(transport);
  let reentered;
  transport.listModels = async (...args) => {
    if (reentered === undefined) reentered = runtime.catalog();
    return original(...args);
  };
  const catalog = await runtime.catalog();
  await reentered;
  assert.equal(transport.calls, 1, '重入期间不能再发一次 listModels');
  assert.deepEqual(catalog.entries.map(e => e.id), ['trae-x']);
});

test('目录：TTL 内读缓存，过期后刷新；不把 baifanyu/* 当成渠道', async () => {
  let clock = 0;
  const transport = gatewayTransport({ ids: ['trae/x', 'baifanyu/trae-x'] });
  const runtime = createRuntime({
    accounts: fakeAccounts([]),
    transports: createTransportRegistry([transport]),
    defaultTransport: 'gw',
    refreshMs: 0,
    now: () => clock,
  });
  const first = await runtime.catalog();
  assert.equal(transport.calls, 1, '首次读取触发一次');
  assert.deepEqual(first.entries.map(e => e.id), ['trae-x'], 'baifanyu/* 被过滤');

  clock += 1_000;
  await runtime.catalog();
  assert.equal(transport.calls, 1, 'TTL 内不再打网关');

  await runtime.refreshListings();
  assert.equal(transport.calls, 2, '显式刷新会打一次');
});

test('目录：网关报错但有旧快照时，条目仍在并标出陈旧', async () => {
  let fail = false;
  const transport = {
    id: 'gw', kind: 'ofm-compat', configured: true,
    describe: () => ({ id: 'gw', kind: 'ofm-compat' }),
    async listModels() {
      return fail ? { available: false, reason: '端点返回 503', models: [] } : { available: true, reason: '', models: ['trae/x'] };
    },
  };
  const runtime = createRuntime({ accounts: fakeAccounts([]), transports: createTransportRegistry([transport]), defaultTransport: 'gw', refreshMs: 0 });
  await runtime.catalog();
  fail = true;
  await runtime.refreshListings();
  const catalog = await runtime.catalog();
  assert.deepEqual(catalog.entries.map(e => e.id), ['trae-x'], '旧快照仍可用');
  assert.equal(catalog.failures[0].stale, true);
  assert.match(catalog.failures[0].reason, /503/);
});
test('适配器：finish 的 reason 是宿主对象形状，不是字符串', async () => {
  // 传输层已经把 finish_reason 归一到语义（length→max-tokens），适配器收到的是语义值。
  for (const [input, expected] of [
    ['max-tokens', { kind: 'max-tokens' }],
    ['tool-calls', { kind: 'tool-calls' }],
    ['content-filter', { kind: 'error' }],
    ['stop', { kind: 'stop' }],
  ]) {
    const transport = fakeTransport({ chunks: [{ type: 'text', text: 'x' }, { type: 'finish', reason: input }] });
    const runtime = createRuntime({ accounts: fakeAccounts([account('qodercn')]), transports: createTransportRegistry([transport]), defaultTransport: 'fake', refreshMs: 0 });
    const adapter = createBaifanyuAdapter({ runtime });
    const prepared = await adapter.prepareCall('baifanyu', 'qodercn-m1');
    const chunks = [];
    for await (const chunk of prepared.stream({ messages: [] })) chunks.push(chunk);
    const finish = chunks.at(-1);
    assert.equal(finish.type, 'finish');
    assert.equal(finish.reason.kind, expected.kind, `上游 ${input} → 宿主 ${expected.kind}`);
    assert.equal(typeof finish.reason.kind, 'string');
  }
});
// ── 统一故障调度（P3）────────────────────────────────────────────────────────
// 物理请求次数只由这一层决定：默认一次；重试仅在「尚未交付任何内容」时允许；
// 取消不触发重试。宿主层已把自动重试关到 0（providerRetryPolicy.maxRetries）。

test('调度：默认只发一次，失败就如实报错', async () => {
  let calls = 0;
  const transport = {
    id: 'boom', kind: 'fake', configured: true,
    async listModels() { return { available: true, models: ['m1'] }; },
    async *stream() { calls += 1; yield { type: 'error', code: 'UPSTREAM_5XX', message: '500' }; },
  };
  const runtime = createRuntime({ accounts: fakeAccounts([account('qodercn')]), transports: createTransportRegistry([transport]), defaultTransport: 'boom', refreshMs: 0 });
  const catalog = await runtime.catalog();
  const chunks = [];
  for await (const chunk of runtime.dispatch({ lane: catalog.entries[0], payload: {} })) chunks.push(chunk);
  assert.equal(calls, 1, '默认预算是一，不能自己放大物理次数');
  assert.equal(chunks[0].code, 'UPSTREAM_5XX');
});

test('调度：预算内且尚未交付内容时可以重试成功', async () => {
  let calls = 0;
  const transport = {
    id: 'flaky', kind: 'fake', configured: true,
    async listModels() { return { available: true, models: ['m1'] }; },
    async *stream() {
      calls += 1;
      if (calls === 1) { yield { type: 'error', code: 'TRANSPORT_FAILED', message: '断流' }; return; }
      yield { type: 'text', text: '第二次' };
      yield { type: 'finish', reason: 'stop' };
    },
  };
  const runtime = createRuntime({ accounts: fakeAccounts([account('qodercn')]), transports: createTransportRegistry([transport]), defaultTransport: 'flaky', refreshMs: 0 });
  const catalog = await runtime.catalog();
  const chunks = [];
  for await (const chunk of runtime.dispatch({ lane: catalog.entries[0], payload: {}, maxAttempts: 2 })) chunks.push(chunk);
  assert.equal(calls, 2);
  assert.deepEqual(chunks.map(c => c.type), ['text', 'finish']);
  assert.equal(chunks[0].attempt, 2, 'chunk 要标明第几次尝试');
});

test('调度：已经交付内容后失败不再重放（同一回合不能出现两遍输出）', async () => {
  let calls = 0;
  const transport = {
    id: 'half', kind: 'fake', configured: true,
    async listModels() { return { available: true, models: ['m1'] }; },
    async *stream() {
      calls += 1;
      yield { type: 'text', text: '前半段' };
      yield { type: 'error', code: 'STREAM_BROKEN', message: '中断' };
    },
  };
  const runtime = createRuntime({ accounts: fakeAccounts([account('qodercn')]), transports: createTransportRegistry([transport]), defaultTransport: 'half', refreshMs: 0 });
  const catalog = await runtime.catalog();
  const chunks = [];
  for await (const chunk of runtime.dispatch({ lane: catalog.entries[0], payload: {}, maxAttempts: 3 })) chunks.push(chunk);
  assert.equal(calls, 1, '有内容交付后不得重试');
  assert.deepEqual(chunks.map(c => c.type), ['text', 'error']);
});

test('调度：取消不当作可重试故障', async () => {
  const controller = new AbortController();
  let calls = 0;
  const transport = {
    id: 'slow', kind: 'fake', configured: true,
    async listModels() { return { available: true, models: ['m1'] }; },
    async *stream({ signal }) {
      calls += 1;
      await new Promise(resolve => setTimeout(resolve, 10));
      if (signal?.aborted) { yield { type: 'error', code: 'CANCELLED', message: '已取消' }; return; }
      yield { type: 'text', text: 'late' };
    },
  };
  const runtime = createRuntime({ accounts: fakeAccounts([account('qodercn')]), transports: createTransportRegistry([transport]), defaultTransport: 'slow', refreshMs: 0 });
  const catalog = await runtime.catalog();
  const chunks = [];
  const iterator = runtime.dispatch({ lane: catalog.entries[0], payload: {}, signal: controller.signal, maxAttempts: 3 });
  const task = (async () => { for await (const chunk of iterator) chunks.push(chunk); })();
  setTimeout(() => controller.abort(new Error('用户取消')), 2);
  await task;
  assert.equal(calls, 1, '取消后不能再发第二次');
  assert.equal(chunks.at(-1).code, 'CANCELLED');
});
test('目录：快照为空且已过 5 秒时强制重拉（宿主渐进注册渠道）', async () => {
  let clock = 0;
  let attempt = 0;
  const transport = {
    id: 'gw', kind: 'ofm-compat', configured: true,
    describe: () => ({ id: 'gw', kind: 'ofm-compat' }),
    async listModels() {
      attempt += 1;
      // 模拟宿主启动后渠道才注册：前两次空清单，第三次有模型
      return { available: true, reason: '', models: attempt < 2 ? [] : ['trae/x'] };
    },
  };
  const runtime = createRuntime({ accounts: fakeAccounts([]), transports: createTransportRegistry([transport]), defaultTransport: 'gw', refreshMs: 0, now: () => clock });
  clock += 6_000; // 越过 5 秒防抖
  const catalog = await runtime.catalog();
  assert.deepEqual(catalog.entries.map(e => e.id), ['trae-x'], '空快照触发强制重拉后拿到模型');
  assert.equal(attempt, 2, '空快照触发一次重拉');
});
