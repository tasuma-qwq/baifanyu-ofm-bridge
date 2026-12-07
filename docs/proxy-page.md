> 0.4.0-beta.6：默认使用白饭鱼独立账号引擎，无需 OFM。新安装与账号主流程以 README.md 和 independent-engine.md 为准；下文保留的 OFM/免费池/CLI 内容为历史兼容说明。托管出口已支持 Chat、Responses、Anthropic 三协议。

# 反代设置页（应用内）

`baifanyu-ofm serve` 的配置与观察做成 DSH 应用内的一个设置分区，不再只靠命令行。设置 → **白饭鱼反代**。

## 结构

| 位置 | 文件 | 职责 |
| --- | --- | --- |
| 浏览器半身 | `client.js` | `settings.section` 页签、卡片布局、读写同源 API |
| Host 半身 | `src/proxy-page-api.js` | `/api/baifanyu-ofm/*` JSON API + 信任围栏 |
| 反代进程 | `src/reverse-proxy.js` | `serve` 的网关本体，与上面两者互不依赖 |

页面读写的是 `serve` 的**配置**与**观察**；运行中的 `serve` 进程不由页面接管，改配置后重启生效。

## 页面

四个页签：

- **反代状态** — 上游可达性、白名单车道数、上游候选模型数、反代 Key 是否已生成；车道白名单列表；上游 `/v1/models` 的实测结果（不可达时如实说明原因与下一步）。
- **渠道** — 宿主 OFM 渠道网关的自动发现：网关地址/端口/Key 来源、按 provider 分组的模型卡，逐个「加入 / 移出」白名单（写入 `channels|provider/model`）。没有 `opencode` 分组时明确说明原因（OFM 该版本硬编码禁用）与两条可行路径。
- **车道** — 上游 Base URL、上游 Key 环境变量名、监听端口、监听地址（仅回环）、车道白名单（每行一条，可带 `目标名|` 前缀）、别名映射（`本地名=上游id`）。保存写入 `proxy.config.json`。
- **密钥** — 生成 / 轮换反代 Key，只显示指纹；完整 Key 只存在 `proxy.key.json`。
- **接入** — 现成的 OpenAI / Anthropic 客户端配方与 `serve` 启动命令，按当前配置生成。

## Host API

| 端点 | 方法 | 说明 |
| --- | --- | --- |
| `/api/baifanyu-ofm/status` | GET | 配置快照 + Key 指纹 + 上游发现结果 |
| `/api/baifanyu-ofm/channels` | GET | 渠道发现：网关地址/端口/Key 来源、按 provider 分组的模型、白名单状态 |
| `/api/baifanyu-ofm/channels/apply` | POST | 按 `{add:[], remove:[]}` 增删白名单，保留 targets |
| `/api/baifanyu-ofm/key` | GET | Key 是否存在、指纹、文件路径 |
| `/api/baifanyu-ofm/key/generate` | POST | 首次生成（已存在则保留） |
| `/api/baifanyu-ofm/key/rotate` | POST | 轮换 |
| `/api/baifanyu-ofm/settings` | POST | 保存上游/车道/别名/端口/地址 |
| `/api/baifanyu-ofm/probe` | GET | 回环绑定校验 + 上游可达性 |

围栏与 OFM 设置页同级：优先复用 composition 的 `connection` 服务（与内核 `/api` 同样的 cookie/token 校验），缺失时退回结构化围栏（loopback Host、拒绝跨站、Origin/Referer 同源）。**完整 Key 永不出现在任何 API 响应里**，页面只显示 `…abcd` 指纹。

读端点不做同步磁盘 I/O 之外的副作用；写只发生在显式动作端点。

## 挂载条件

浏览器半身只绑定在 Loader 行的**裸包名**上（`cordis.patch.yml` 的 `name: 'baifanyu-ofm'`）。`dsh-client-modules` 按行名解析 manifest：子路径行（`baifanyu-ofm/plugin`）不会携带半身——这一点在 0.3.4 实测确认。裸行携带的是本插件自己的、唯一的一份半身；**第三方插件仍然必须走宿主插件管理器，不得在本 bundle 里按裸名插入**（0.3.1 的启动崩溃就是这么来的）。

根入口 `src/index.js` 同时 re-export 库面与插件面（`name`/`inject`/`apply`），因为裸包名行 import 的就是它。

## 验收

- `test/client-bundle.test.js`：工厂可执行、导出面完整、`settings.section` 注册描述符符合契约、**每个**页签在「有数据 / 降级 / 接口报错 / 加载中」四种状态下都能渲染。桩 `createElement` 会校验组件类型并**真正执行**函数组件体——0.3.4 的白屏（`Fragment` 未从 React 解构）就是这条断言抓到的，已用变异测试反向确认。
- `test/proxy-page-api.test.js`：快照、上游发现、Key 生成/轮换、配置保存与校验、围栏拒绝、路由清单、渠道网关探测（端口/Key 来源/停用开关）、provider 分组、`/channels` 汇总、`/channels/apply` 增删且保留 targets。
- `test/reverse-proxy.test.js`：多目标路由分发、未定义目标报错、targets 合并。
- 真实宿主（本机 3081 实例）：`/api/baifanyu-ofm/status` 与 `/channels` 返回 200；渠道页发现 45 个渠道、6 个 provider；`client.js` 进入启动载荷；设置侧边栏出现「白饭鱼反代」，反代状态页与车道页在浏览器中实测渲染正常。
- 真实渠道（网关 18326）：`trae/deepseek-v4.1-flash`、`qodercn/dfmodel` 经 bfy 反代各返回 200 与正确内容。

## 未验证项

- 渠道页、密钥页与接入页的**浏览器内**实拍未完成（桌面被其他程序抢占，点击不可靠）；这三页由渲染测试覆盖，但没有真实浏览器截图。
- 页面在桌面端（Electron）宿主中的表现未测，只在纯 web profile 验收。
- 配置保存的并发写（两个页面同时保存）未做锁；当前是本机单用户场景。
- `qoder/*` 渠道在实测时网关侧 `fetch failed`（上游不可达），未确认是凭据还是网络问题。
