# 白饭鱼插件维护约定

当前目标：普通养鱼人安装白饭鱼即可连接自己的账号并调用模型；不依赖 OFM 安装，不要求填写官方 API Key。默认入口是「账号 Router → 路由 → 接入」，匿名免费池退出主流程。

- 原生 provider 只登记 `baifanyu`，不接管其它 provider，不修改既有聊天选模。
- `src/accounts/engine.js` 管理独立 Worker；成熟渠道源码和隔离适配在 `third_party/channel-engine/`，固定提交和许可证见 PROVENANCE.json。不得把 OFM 整个插件挂进宿主，也不得重新接回 `/api/channel-pack` 或 OFM 本机网关。
- 账号引擎的管理 RPC、模型目录、选号、续期、推理属于同一个实例。DSH 原生模型与托管 HTTP 出口共用 `runtime`；普通模型也不得绕过它。
- 凭据只经宿主 credentials records 保存。key 为 `baifanyu-channel/credential-<sha256>`，record 为 `{kind:'api-key',key:<secret>}`；两段均符合小写连字符语法。不要向 refs/env 接口写 slash 引用。不要读、复制或迁移 OFM 凭据。
- profile 状态目录独立，首次仅迁移旧白饭鱼 `baifanyu-account/*` 自有记录；记录完成标记，避免已删除账号重启复活。损坏状态不得静默覆盖。
- 引擎的内置账号轮换/认证刷新沿用渠道实现；模型降级由白饭鱼路由层处理。已交付文本、思考或工具调用后不得重放；取消必须等 Worker 收尾确认，无法确认则停止切换。不要把「取消 promise」当成上游已停止。
- 思考档位须真实传递。模型不能精确表达指定档位时明确失败，禁止静默映射、降档或丢弃。图片与工具结果不能静默变成 JSON 文本。
- 模型能力未知则保留未知；不把默认 max tokens 宣称为最大输出限制。
- 安装副本通过宿主工作区 `scripts/deploy-bfy-plugin.ps1` 同步并核对哈希。保护其它未提交工作、运行数据与根目录 vendor。
- 改动后运行适当回归及 `npm run demo`；引擎改动核对来源完整性。离线测试、安装副本一致、宿主装载、真人授权和真实推理分别记录。
- 不提交配置、账号索引、凭据、日志、聊天、日记或身份资料。真实调用与重启遵守已有具体授权；正式发布和对外发送另需明确授权。

`onboard`、`switch`、`fallback` 等旧 OFM 命令仍是显式历史兼容接口，不能作为新版独立账号引擎的安装指南或默认推荐。普通用户使用账号页和白饭鱼模型选择器。
