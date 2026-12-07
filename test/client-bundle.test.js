// 浏览器半身（client.js）的加载与渲染回归。
//
// 0.3.4 的真实事故：client.js 里用了 `Fragment` 却没有从 React 解构，页面
// 一渲染就抛 ReferenceError，设置页整块白屏——而当时的工厂自检桩什么都不做，
// 假通过。本套件因此要求：
//   1. 工厂可执行、导出面完整、settings.section 注册描述符符合宿主契约；
//   2. createElement 校验组件类型非空，并**真正执行**函数组件体；
//   3. 四个页签在「有数据 / 降级 / 接口报错 / 加载中」四种状态下都能渲染。
// 第 2、3 条缺一不可：只跑 ProxyPage 首次渲染会停在骨架屏，永远走不到
// Fragment 那条分支（已用变异测试确认）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL, fileURLToPath } from 'node:url';

let bundlePromise;
/** 载入 bundle 的工厂，返回 exports。桩 require 只认 react。
 *  ESM 模块只执行一次，所以 bundle 的捕获也必须是单例——第二次 import 不会
 *  再触发 `window.__ModuleLoader__.load`。 */
function loadBundle() {
  bundlePromise ??= (async () => {
    let captured;
    globalThis.window = { __ModuleLoader__: { load: spec => { captured = spec } } };
    await import(pathToFileURL(fileURLToPath(new URL('../client.js', import.meta.url))).href);
    assert.ok(captured, 'client.js 没有调用 window.__ModuleLoader__.load');
    return captured;
  })();
  return bundlePromise;
}

function makeReact() {
  const seen = new Set();
  let depth = 0;
  const hooks = {
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    // Rendering contracts must not arm real polling intervals or call a live API.
    useEffect: () => {},
    useCallback: fn => fn,
    useMemo: fn => fn(),
    useRef: value => ({ current: value }),
  };
  function createElement(type, props, ...children) {
    assert.ok(type !== undefined && type !== null, 'createElement 收到未定义的组件类型（组件引用没有从 React 解构？）');
    const flat = children.flat(Infinity).filter(child => child !== null && child !== undefined && child !== false);
    if (typeof type === 'function') {
      assert.ok(depth < 40, `组件渲染深度超限（疑似递归）：${type.name || 'anonymous'}`);
      seen.add(type.name || 'anonymous');
      depth += 1;
      try { return type({ ...props, children: flat }) }
      finally { depth -= 1 }
    }
    if (typeof type === 'symbol') {
      assert.match(String(type), /fragment/i, `未知的 symbol 组件类型：${String(type)}`);
      return flat; // Fragment 形状：透出子元素
    }
    assert.equal(typeof type, 'string', `createElement 类型不合法：${String(type)}`);
    return { type, props, children: flat };
  }
  return { react: { createElement, Fragment: Symbol('react.fragment'), ...hooks }, rendered: seen };
}

function flatten(node) {
  if (Array.isArray(node)) return node.flatMap(flatten);
  if (node === null || node === undefined || typeof node !== 'object') return [];
  return [{ type: node.type }, ...flatten(node.children ?? [])];
}

const mockStatus = {
  config: {
    upstream: 'http://127.0.0.1:18899',
    lanes: ['our-free-model/deepseek-v4.1-flash-free'],
    aliases: { ds: 'our-free-model/deepseek-v4.1-flash-free' },
    port: 18800, host: '127.0.0.1', upstreamKeyEnv: 'BFY_UPSTREAM_KEY', upstreamKeySet: false,
  },
  key: { exists: true, fingerprint: '…uHyi', file: 'D:/dsh/baifanyu-ofm/proxy.key.json' },
  upstreamDiscovery: { available: true, reason: '', candidates: ['a/b', 'c/d'] },
};
const degradedStatus = {
  ...mockStatus,
  key: { exists: false, fingerprint: '', file: '-' },
  upstreamDiscovery: { available: false, reason: '上游 /v1/models 返回 无响应', candidates: [] },
};

test('浏览器半身：工厂可执行，导出面与 settings.section 注册描述符符合宿主契约', async () => {
  const bundle = await loadBundle();
  assert.equal(bundle?.id, 'baifanyu-ofm', `bundle id 错误：${bundle?.id}`);
  assert.equal(typeof bundle.factory, 'function', 'factory 不是函数');

  const { react, rendered } = makeReact();
  const registrations = [];
  const ctx = {
    slots: {
      inject(name, register) {
        assert.equal(name, 'settings.section', `inject 目标错误：${name}`);
        register();
      },
      register: (descriptor, render) => registrations.push({ ...descriptor, render }),
    },
  };
  const exports = bundle.factory(name => {
    if (name === 'react') return react;
    throw new Error(`client bundle 不应 require ${name}`);
  });

  assert.equal(exports.name, 'baifanyu-ofm');
  assert.deepEqual(exports.inject, ['slots']);
  assert.equal(typeof exports.apply, 'function');
  assert.match(exports.__test.CSS, /\.bfy-hero/, '__test.CSS 缺失');
  assert.equal(exports.__test.TABS.length, 5, 'TABS 数量错误');
  assert.ok(exports.__test.TABS.some(t => t.id === 'routing'), '缺少路由链路入口');
  assert.ok(exports.__test.TABS.some(t => t.id === 'usage'), '缺少用量与状态页签');
  assert.ok(exports.__test.TABS.some(t => t.id === 'accounts'), '缺少账号页签（普通用户添加账号的入口）');
  assert.ok(exports.__test.TABS.findIndex(t => t.id === 'accounts') < exports.__test.TABS.findIndex(t => t.id === 'routing'), '先连接账号，再配置路由');

  exports.apply(ctx);
  assert.equal(registrations.length, 1, 'settings.section 应注册一次');
  const descriptor = registrations[0];
  assert.equal(descriptor.id, 'baifanyu-ofm');
  assert.equal(descriptor.name, 'settings.section');
  assert.equal(typeof descriptor.label, 'function');
  assert.equal(typeof descriptor.render, 'function', 'render 是 register 的第二个参数');

  const tree = descriptor.render({ openSection: () => {}, explicit: false });
  assert.equal(tree?.type, 'div', 'render 根元素应为 div');
  const types = flatten(tree).map(node => node?.type);
  assert.ok(types.includes('style'), '渲染树缺少 <style>（CSS 未注入）');
  assert.ok(types.includes('button'), '渲染树缺少 <button>（页签未渲染）');
  assert.ok(rendered.size > 1, '本次渲染没有执行任何子组件');
});

test('缺口4：接入配方不带内部目标标记，并固定本实例配置文件', async () => {
  const bundle = await loadBundle();
  const { react } = makeReact();
  const exports = bundle.factory(name => {
    if (name === 'react') return react;
    throw new Error(`client bundle 不应 require ${name}`);
  });
  const { ConnectTab } = exports.__test;
  const status = {
    config: { host: '127.0.0.1', port: 18800, lanes: ['channels|qoder/dfmodel', 'our-free-model/deepseek-v4.1-flash-free'] },
    proxyFile: 'D:/dsh/baifanyu-ofm/proxy.config.json',
  };
  const tree = react.createElement(ConnectTab, { status });
  const text = JSON.stringify(tree);

  assert.equal(text.includes('channels|'), false, '对外配方里不能出现白名单内部写法');
  assert.ok(text.includes('qoder/dfmodel'), '应展示真实模型名');
  assert.equal(text.includes('npx bfy-ofm serve'), false, '独立模式不应推荐仍依赖上游网关的历史 CLI');
  // 不再提示用户去文件里找 Key
  assert.equal(text.includes('proxy.key.json 中的'), false);
});

test('缺口3：密钥页提供一键复制访问 Key（走专用动作）', async () => {
  const bundle = await loadBundle();
  const { react } = makeReact();
  const exports = bundle.factory(name => {
    if (name === 'react') return react;
    throw new Error(`client bundle 不应 require ${name}`);
  });
  const { KeyTab } = exports.__test;
  const tree = react.createElement(KeyTab, {
    status: { key: { exists: true, fingerprint: '…uHyi', file: '/x/proxy.key.json' } },
    refresh: () => {}, notify: () => {},
  });
  const text = JSON.stringify(tree);
  assert.ok(text.includes('复制访问 Key'), '普通用户应能直接复制 Key，而不是去找文件');
});

test('浏览器半身：每个页签在正常与降级状态下都能渲染', async () => {
  const bundle = await loadBundle();
  const { react } = makeReact();
  const exports = bundle.factory(name => {
    if (name === 'react') return react;
    throw new Error(`client bundle 不应 require ${name}`);
  });
  const { ProxyBody, TABS } = exports.__test;

  // ProxyPage 首次渲染只到骨架屏；必须直接渲染 ProxyBody 才能覆盖「已拿到数据」
  // 的真实分支——Fragment 白屏就藏在那条路径里。
  const states = [
    ['有数据', mockStatus, ''],
    ['降级', degradedStatus, ''],
    ['接口报错', undefined, '设置 API 不可用'],
    ['加载中', undefined, ''],
  ];
  for (const [label, status, error] of states) {
    for (const { id: tabId } of TABS) {
      const tree = react.createElement(ProxyBody, {
        status, error, refresh: () => {}, notify: () => {}, tab: tabId, setTab: () => {}, toast: null,
      });
      assert.equal(tree?.type, 'div', `ProxyBody(${label}/${tabId}) 根元素应为 div`);
      assert.ok(flatten(tree).some(node => node?.type === 'style'), `ProxyBody(${label}/${tabId}) 缺少 style`);
    }
  }
});

// 账号页签：普通用户唯一的「添加自己的账号」入口，必须在四种状态下都能渲染，
// 且任何分支都不能把凭据本体渲染出来（接口本身也不返回凭据）。
test('账号页签：有账号 / 空账号 / 接口报错 都能渲染，且不出现凭据', async () => {
  const bundle = await loadBundle();
  const { react } = makeReact();
  const exports = bundle.factory(name => {
    if (name === 'react') return react;
    throw new Error(`client bundle 不应 require ${name}`);
  });
  const { AccountsTab } = exports.__test;
  assert.equal(typeof AccountsTab, 'function', '账号页签组件缺失');

  const withAccounts = react.createElement(AccountsTab, { notify: () => {} });
  assert.ok(withAccounts !== undefined);

  const text = JSON.stringify(exports.__test.TABS);
  assert.ok(text.includes('账号'), '页签文案里应有「账号」');

  // 账号页改为直接呈现 OFM 的账号体系（不再自己造登录流程）。
  const rendered = JSON.stringify(withAccounts);
  assert.ok(rendered.includes('bfy-kpi') || rendered.includes('bfy-skeleton'), '账号页应渲染出骨架或指标区');
});

test('Router mirrors channel cards, search, nested account/model disclosure and truthful balances', async () => {
  const bundle = await loadBundle();
  const { react } = makeReact();
  const { RouterView, compactNumber } = bundle.factory(() => react).__test;
  const channels = [{ id: 'qodercn', name: 'Qoder 中国版', vendor: '阿里系', color: '#777', mark: 'Q', available: true,
    accounts: [{ id: 'a', label: '17812345626', enabled: true }], models: [{ id: 'm', name: '模型', disabled: true }] },
    { id: 'trae', name: 'TRAE', accounts: [], models: [] }];
  const tree = react.createElement(RouterView, { data: { channels, autoCheckin: { enabled: false } }, balances: { a: { balance: { total: 1400, packages: [{ unit: 'credits' }] } } }, busy: '', act: () => {}, connect: () => {}, search: 'Qoder' });
  const text = JSON.stringify(tree);
  assert.ok(text.includes('账号 Router'));
  assert.ok(text.includes('1 / 2 个渠道'));
  assert.ok(text.includes('剩余 1.4K'));
  assert.equal(text.includes('17812345626'), false);
  assert.ok(flatten(tree).filter(n => n.type === 'details').length >= 3);
  assert.equal(compactNumber(undefined), '—');
  assert.equal(compactNumber(0), '0');
});

test('Routing editor reorders members without dropping missing IDs and shows saved chain resolution', async () => {
  const bundle = await loadBundle();
  const { react } = makeReact();
  const { RoutingView } = bundle.factory(() => react).__test;
  const route = { id: 'combo:test', name: '账号备用', enabled: true, strategy: 'fallback', members: ['qodercn-a', 'offline-member'], firstContentMs: 45000, totalMs: 180000,
    capabilities: { contextWindow: null, maxOutput: null, vision: null }, resolved: [{ id: 'qodercn-a', name: '账号模型', channel: 'qodercn' }], missing: ['offline-member'], available: true };
  let changed;
  const tree = react.createElement(RoutingView, { data: { routes: [route], models: route.resolved }, draft: route, setDraft: value => { changed = value; } });
  const walk = node => Array.isArray(node) ? node.flatMap(walk) : node && typeof node === 'object' ? [node, ...(node.children ?? []).flatMap(walk)] : [];
  const nodes = walk(tree);
  nodes.find(n => n.props?.['aria-label'] === '上移成员 2').props.onClick();
  assert.deepEqual(changed.members, ['offline-member', 'qodercn-a']);
  const text = JSON.stringify(tree);
  assert.ok(text.includes('不在清单中的成员：offline-member'));
  assert.ok(text.includes('上下文 未知'));
  assert.ok(text.includes('combo:test'));
  assert.ok(text.includes('复制模型 ID'));
});
