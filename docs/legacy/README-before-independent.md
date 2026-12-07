# 白饭鱼 · 账号反代（当前工作副本）

默认打开「设置 → 白饭鱼反代 → 账号 Router」。按渠道连接自己的账号，展开后管理账号与模型；未连接渠道默认收起，账号和模型再逐层展开。支持搜索、连接状态筛选、续期、余额、领取、自动签到及模型开关。

「接入」页可直接启停本机账号反代，复制实际地址、访问 Key 与启用的模型。端口冲突时自动选择空闲端口；仅监听回环地址。匿名免费池已退出默认目录与反代；旧的 free 命令仅保留历史兼容。CLI setup 不再自动选择免费池。

当前账号管理与推理使用已安装 OFM 的渠道兼容引擎，需要该引擎正常加载。十渠道按钮对接其真实管理接口，不代表各渠道已完成独立协议移植。已有白饭鱼账号索引与凭据原样保留；当前 Router 展示引擎实际用于推理的账号，避免混用两套账号状态。

下面保留旧版接口与历史说明，涉及免费池默认策略的部分以本节为准。

---

# 白饭鱼 OFM · Web 接入

默认先选 DeepSeek 免费池，也可以显式选择本人已有的 OFM 账号。插件负责接入和查看调用、账号轮换回执；你在 DSH 中手动选择的模型，以及 qq-bridge 自己的选模继续正常生效。

**0.3.2 修复 0.3.1 的启动级崩溃与会话挂死。** 不再把上游 OFM 作为依赖插入自己的装载行（那一行会连带注册第二份 OFM 浏览器半身，可能让桌面端启动审计直接终止），也不再让模型调用链路做同步磁盘写入；所有宿主往返都带上限并可被取消。**0.3.3 把接入引导整理成三条车道（免费池 → EAC → 本人账号），并新增显式切换渠道的 `bfy_ofm_switch` 工具与 `/bfy-ofm switch` 命令。** 0.3.1 已修复 0.3.0 的全局拦截问题：已移除模型拒绝逻辑及聊天创建/恢复时的自动改选，免费池是默认入口，不是只能使用的模型。

## 主要面向 Web + SnowLuma + qq-bridge

```text
QQ ↔ SnowLuma ↔ qq-bridge ↔ DSH Web ↔ OFM
```

把本插件安装到 **qq-bridge 实际连接的 DSH Web profile**，并使用该实例的 DSH_HOME 和端口。SnowLuma 负责 QQ 接线，qq-bridge 负责把消息交给 DSH；本插件不接管它们的消息、账号登录、人格或记忆。

先安装 OFM 本身，再装本插件。OFM 由 [Ebony-Vinyl/dsh-our-free-model](https://github.com/Ebony-Vinyl/dsh-our-free-model) 维护，请按其仓库当前的说明装载官方制品（注意 npm 上的裸名 `dsh-our-free-model` 不是该仓库发布的）；桌面端用应用内插件管理器。本插件不会再替你挂一份 OFM。

```sh
dsh plugin --profile web add baifanyu-ofm@0.3.3
```

遵守宿主正常安装、加载与供应链等待期。安装后在对应 DSH Web 会话说：

> 帮大肥鱼接入 OFM，默认先走 DeepSeek 免费池，保持当前思考档位，并检查账号轮换。

模型可调用 `bfy_ofm_onboard`；用户点名换渠道时可调用 `bfy_ofm_switch`。也可直接运行无需模型推理的命令：

```text
/bfy-ofm onboard
/bfy-ofm onboard qodercn
/bfy-ofm onboard trae
/bfy-ofm switch trae
/bfy-ofm switch qodercn/dfmodel
/bfy-ofm status
```

onboard 不指定来源时选免费池；指定渠道时选该渠道的 DeepSeek。switch 只执行用户点名的切换，保留原思考档位；EAC 不是可切换车道（GitHub 授权后即目录普通条目）。目标不支持原思考档位时给出原因，不擅自调低。DSH 保存这次显式选模作为默认值；之后的手动选模和桥接选模不受限制，不会被本插件改回免费池。

免费池无账号门槛，但可能限流、拥堵或不可用。需要账号池时，在 OFM 中添加并授权本人已有的 qoder、qodercn、trae 等账号，再显式指定渠道；同一渠道至少两个可用账号才能检查备用。公开池没有可轮换的账号。

## 默认接入与手动选择

接入流程默认使用 OFM，不会在免费池失败后自动选择官方计费渠道。用户仍可在 DSH 中手动选择官方、其他 OFM 模型、自定义模型或聚合模型；本插件不拦截这些调用。

需要插件协助切回官方时，先了解其余额、套餐或 API 费用，再显式确认：

```text
/bfy-ofm fallback --confirm-official-billing
```

这只是插件提供的便捷切换流程，不是对宿主选模的权限限制。

## 证据与轮换

status 分别报告当前模型、OFM 调用完成回执、账号池备用预检和不同账号的选择观察。`complete` 表示当前接入路由有近期成功回执；免费池的账号轮换显示 `not-applicable`，无需为了接入完成而添加账号。备用预检或选择过不同账号都不能证明上游真实故障切换，当前 `rotation.verified` / `exercised` 保持 false，物理请求数仍为 unknown。一次成功也不保证长期可用。账号调度、冷却与恢复仍由 OFM 管理。本插件只保存路由与回执，不保存提示词、回复正文、账号标识或凭据；观察记录出错也不会阻止模型调用。

2026-11-08 的工作副本另修复了取消误判和已取消操作仍启动的问题，并为独立 CLI 的前置准备与推理设置同一等待预算、为收尾设置短上限。这些改进尚未发布或加载到运行实例，验证记录见 docs/validation.md。

OFM 是前置条件，不是本插件的依赖：0.3.2 起不再携带或挂载上游 OFM 副本，改为按能力检测（账号池服务或 OFM 模型路由存在）。缺少 OFM 时 onboard 与 status 返回 OFM_NOT_MOUNTED 并给出安装入口，不改动你的 profile 配置。桌面端使用应用插件管理器安装，作为补充支持场景。其他机器人框架尚未单独验收。OFM 内有三条接入车道——免费公开池（Kilo 免密，onboard 默认）、EAC 协付池（GitHub 登录并 star 上游仓库解锁，仅桌面端可见）、十个本人账号渠道（qoder/qodercn/trae/zcode/gemini/cline/loomy/raccoon/lobsterai/minimax）——各自的接入方式、可用模型与局限见[池子与账号](docs/public-pool-and-accounts.md)。

[接入说明](docs/deepseek-onboarding.md) · [验证记录](docs/validation.md) · [账号配置](docs/public-pool-and-accounts.md) · [与上游 OFM 的契约检修](docs/one-line-onboarding.md) · [0.3.1 崩溃与挂死调研](docs/crash-investigation-0.3.1.md)

## 本地反代壳（serve）

`bfy-ofm serve` 提供一条不接宿主的独立旁路：本机 OpenAI / Anthropic 兼容入口（默认 `127.0.0.1:18800`）→ 上游网关（默认 OFM 本地转发口 `127.0.0.1:18899`）。反代有自己的 Key（`proxy.key.json`，可 `--rotate-key`）、车道白名单（`--lanes`，可 `--alias` 起本地名）与请求计数（`/stats`）；流式为字节级中继，客户端断开会中止上游请求。它不做账号调度、不改写模型选择——那些仍属于上游 OFM。使用与边界见 [reverse-proxy.md](docs/reverse-proxy.md)。

设置 → **白饭鱼反代** 是同一套配置的应用内页面：状态、**渠道**、车道、密钥、接入五个页签，读写 `/api/baifanyu-ofm/*`，完整 Key 只在指纹层面出现。「渠道」页自动发现宿主 OFM 渠道网关（默认 `127.0.0.1:8326`，可用 `DSH_OPENAI_GATEWAY_PORT` 另设），把 qoder / qodercn / trae 等**账号渠道**按 provider 列出，逐个加入白名单即可经 bfy 反代调用——账号登录、额度与调度仍全部由 OFM 负责。页面结构、API 与验收见 [proxy-page.md](docs/proxy-page.md)。

## 原生模型入口与账号页（0.4.0）

白饭鱼现在注册自己的 `baifanyu` provider：会话的模型选择器里会出现「白饭鱼」分组，模型条目形如 `trae / deepseek-v4.1-flash`。它和反代出口共用同一个运行核心（目录、派发、取消、尝试预算都在 `src/runtime/`），所以两条入口不会各说各话。

- 「账号」页：给自己的渠道授权（设备码 / 本机回调），凭据只写宿主 `credentials`，页面与接口都拿不到凭据本体；「已连接」与「已验证可用」分开显示。
- 模型清单读宿主渠道网关的**内存快照**（60 秒 TTL，`POST /catalog/refresh` 强制重拉）。这样做是因为网关列模型时会枚举白饭鱼自己——同步再打回去会互等超时（0.4.0-beta.1 的真实故障）。
- 推理路径：当前统一经宿主渠道网关。渠道自己的原生协议传输尚未实现，因此**不装 OFM 也能选到白饭鱼，但请求仍由宿主已注册的渠道完成**。

一页试用、双端验收与回滚分别见仓库的 `docs/白饭鱼一页试用教程-20261112.md`、`docs/白饭鱼双端验收记录-20261112.md`、`docs/白饭鱼回滚说明-20261112.md`。部署到某个 profile 用 `scripts/deploy-bfy-plugin.ps1`（robocopy 镜像 + 逐文件哈希核对；别用 `Copy-Item`，它会把目录嵌成 `src/src` 并让宿主静默加载旧代码）。

## 来源与许可

OFM 属于 [Ebony-Vinyl/dsh-our-free-model](https://github.com/Ebony-Vinyl/dsh-our-free-model)。[qq-bridge](https://github.com/Derpyu520/qq-bridge) 与 [SnowLuma](https://github.com/SnowLuma/SnowLuma) 各自维护。本项目提供模型接入，不提供账号或完整 QQ bot。MIT；来源与保留声明见 LICENSE、NOTICE.md 和 third_party/qq-bridge-LICENSE。
