# 独立账号引擎：来源、范围与验证

## 产品与实际链路

白饭鱼定位为普通养鱼人可直接安装的 OFM 账号功能替代品。默认流程只有连接本人账号、选择账号模型、建立备用路由、按需开启本机反代。不要求安装 OFM 或提供官方 API Key，不接入匿名免费池，不自动转入官方计费渠道。渠道自身的额度和订阅仍会消耗。

`账号 Router → 白饭鱼管理 RPC → 独立 Worker → 自有账号池/原生协议`

`DSH baifanyu 适配器 / 本机 Chat Completions → 同一个 runtime → 同一个独立 Worker`

每个 profile 一个 Worker，隔离上游模块级单例；宿主只注册 baifanyu provider，不重复加载 OFM、Channel Pack 宿主插件或浏览器半身。普通模型与 combo 链路都不再调用 OFM 的本机 HTTP 网关。设置页的状态、目录和探测也读取自己的运行核心。

## 已学习并采用的成熟实现

固定来源为 OFM 2.8.5、提交 `8cb6ac429257e6af9aba6e7746a18f8e6aee9c67`。账号核心最初由 Jet（iJetLi）提供，原提交 `345f0a07b22713c0ae189ca7d8b97ec4f64626c6`。两者为 MIT；许可随包保留。

| 渠道 | 已复用的授权与推理实现 | 真人验证边界 |
| --- | --- | --- |
| LobsterAI | 本地授权页、authCode 换 token、账号池、适配器、额度与续期 | 未使用真人账号逐分支登录 |
| Qoder / Qoder CN | 设备码、PKCE、独立产品端点、WASM 加密、续期、签到与模型冷却 | Qoder CN 真实独立推理成功；国际版未补测 |
| TRAE | 本地登录回调、ExchangeToken、设备字段、原生推理流、额度与续期 | 已真人完成新账号网页授权，凭据保存与真实测试通过 |
| Cline | WorkOS 设备码、轮询、注册换票、动态模型目录与推理 | 本机协议模拟完整登录、推理、工具与恢复通过 |
| Loomy | 微信扫码页、首次绑定手机号、短信备用、签名推理与积分 | 未真人逐分支验证；无刷新端点，不伪造续期 |
| Raccoon | 微信/短信本地页、授权码换票、刷新与推理 | 未真人逐分支验证 |
| MiniMax Code | 设备码与 PKCE、轮询、refresh、消息适配与积分 | 未真人逐分支验证 |
| ZCode | 浏览器 OAuth、承载页与验证码流程、BigModel/Z.ai、静态凭据与推理 | 未真人逐分支验证；不读取官方客户端登录态 |
| Gemini | Google OAuth 回调、换票、项目信息、Code Assist 原生流与额度 | 未真人逐分支验证 |

统一复用 `channel-pack-rpc.ts`、账号池、逐账号刷新、限流状态、失效模型、签到调度、积分/到期规则、Token 账本及各家协议代码。面板只开放经过归属检查的管理操作，未开放凭据备份导出。关闭模型既影响选择器也影响实际调用。

## OFM 全功能对照与取舍

| OFM 功能域与源文件 | 白饭鱼处理 |
| --- | --- |
| 十渠道：`vendor/channel-pack/src/*-auth.ts`、`*-adapter.ts`、`*-credits.ts` | 固定版本源码复用，以上真人验证边界分别保留 |
| 账号 CRUD、选号、冷却：`account-pool.ts`、`queue-rotation.ts` | 独立 Worker 内复用；管理页、目录与推理属于同一份池 |
| 刷新、签到、锁定与到期：`refresh.ts`、`auto-checkin.ts`、`permanent-lock-store.ts` | 调度和状态复用；目前主页面开放续期、签到、余额，Loomy 永久积分锁定设置已接入 |
| 消息、工具与图片：`src/messages.js`、`openai-gateway/messages.ts` | 复用消息投影；原生工具与两代工具结果保留，图片通过宿主读取；不可读取就明确失败 |
| 档位：`reasoning-ladder.ts`、`openai-gateway/effort-view.ts` | 原生目录保留档位；按用户已确认要求，无法精确表达时拒绝，不自动降档 |
| 模型路由：`src/combos.js`、`src/route/*` | 本地 fallback / round-robin、固定 ID、成员顺序、能力交集、共享期限与失败不重放已实现；粘滞轮数已支持；依赖订阅窗口信息的 smart / usage / pace 尚未对齐 |
| 网关：Channel Pack `openai-gateway/*`、根 `src/forward.js` | 白饭鱼托管出口现在全部走自身 runtime；三种协议共用运行核心，复用成熟编解码；Token 计数接口明确标注估算 |
| Token 账本、用量徽标、订阅窗口、运行日志 | 引擎底层已带账本；本次启动的请求统计与最近诊断已接入；长期历史和完整订阅视图尚未对齐 |
| 聚合提供商：`src/providers/*`、`src/subscriptions.js` | 不属于首轮账号独立目标；不会通过 API Key 聚合混入默认目录 |
| EAC/匿名池/Kilo、GitHub 授权与公共池信任链 | 按用户决定退出默认产品，不承担其公共池服务或额度承诺 |
| 插件中心、模型工作台、资源库、客户端启动器、省 Token | 已纳入功能对照；不是本轮账号引擎完成项，不用按钮占位冒充已实现 |
| 市场分发、自更新、签名索引 | 本地候选包先验收；尚未授权对外发布，不更新市场或推送 Release |

对照表是范围和代码路径核查，不代表已对所有源码行、上游服务或真人账号做过动态验证。独立引擎完成不等于整个 OFM 产品所有页面已经等价。

## 局部适配与可复现性

保留上游 TypeScript 源码于 `third_party/channel-engine/upstream/src/`，运行产物为官方独立模式 business.mjs；没有将整个 OFM 插件挂入宿主。新增宿主 credentials 的 Worker 消息桥，原始 ref 确定映射到 `baifanyu-channel/credential-<sha256>` records。状态目录按 profile 隔离；不会创建 channel-credentials.json。

局部适配包括：WASM 本地位置、独立消息转换、错误状态保留、档位严格处理、授权流程恢复与取消。修改列在 ADAPTATION.patch，原始和适配后哈希在 PROVENANCE.json。运行 `node third_party/channel-engine/rebuild.mjs --check --from <固定提交的官方源码目录>` 可从固定上游输入应用补丁，并核对产物逐字节一致。

旧白饭鱼自有凭据仅在首次迁移时读取，迁移完成记 owned-migration.json；不读取 OFM 凭据，不覆盖旧记录，也不会因引擎中删除账号而在重启时重新导入。

## 接下来仍影响完整平替的工作

1. 两端逐渠道真人授权验收：优先 Qoder CN/TRAE，再覆盖其余渠道。没有账号或人工验证码时如实保留缺项。
2. 账号排序/改名、冷却解释、永久积分锁定、重启恢复与调用诊断已接入；继续覆盖更多真人账号分支。
3. 模型筛选、轮询粘滞及三协议输出已接入；其余依赖订阅窗口数据的策略在取得实际数据后再提供。
4. 普通用户干净安装、更新与回滚；明确对外发布授权后才上传候选制品。

## beta.6 实测补齐

TRAE 已在 Web 与桌面分别完成官方授权并保存各自凭据；重复授权在支持的身份字段明确时复用既有连接，不把同一账号冒充两份额度。已增加账号改名、排序、冷却明细/清理/重测、Loomy 积分锁定、模型搜索、逐渠道签到结果、调用诊断、反代启停持久化和账号引擎故障后的按需重建。

两端真实原生会话均已通过。桌面测试曾因某项工具声明的 UTF-16 surrogate 排除正则被 TRAE 拒绝；修复限定于 TRAE 的线上 Schema 投影，改写为等价 BMP 代码点集合，原始工具定义及宿主校验保持有效。代码点范围写法参考 [Go regexp/syntax 官方说明](https://pkg.go.dev/regexp/syntax#hdr-Syntax)，并逐字符校验 BMP 集合、NUL/绝对路径限制及原始 Schema 不变；随后桌面原生会话真实通过。

Token 计数为估算时明确标注 estimated；不提供 Responses 服务器端会话保存，previous_response_id、background/store 等未实现行为会明确拒绝，不伪装兼容。最近诊断只统计原生对话与反代请求，不把账号测试、管理操作或模型路由内部尝试算成多条用户请求。
