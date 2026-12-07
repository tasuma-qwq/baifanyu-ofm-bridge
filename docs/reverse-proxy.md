> 0.4.0-beta.6：默认使用白饭鱼独立账号引擎，无需 OFM。新安装与账号主流程以 README.md 和 independent-engine.md 为准；下文保留的 OFM/免费池/CLI 内容为历史兼容说明。托管出口已支持 Chat、Responses、Anthropic 三协议。

# 白饭鱼 OFM 本地反代网关

`baifanyu-ofm serve` 启动一个独立进程的本地反代壳：入口说 OpenAI / Anthropic 协议，出口只指向已配置的上游网关（默认 OFM 本地转发口 `http://127.0.0.1:18899`）。

## 定位与边界

- **它是一个壳，不是第二套网关。** 账号池、重试、降级、配额与熔断全部仍由上游 OFM 唯一负责；本壳不挂载 OFM 副本、不维护第二份账号状态、不拦截或改写模型选择。
- **仅回环监听。** 绑定地址先经 DNS 解析，全部结果为回环才放行（`0.0.0.0` / 可路由主机名直接 `BIND_NOT_ALLOWED`）。跨机器访问属未来的显式功能，本版本没有。
- **自有 Key，独立于上游 Key。** 反代自身 Key 首次 `serve` 时生成，写入配置目录旁 `proxy.key.json`（0600，支持的平台）；`--rotate-key` 轮换。上游 Key 经环境变量注入（默认变量名 `BFY_UPSTREAM_KEY`），不出现在命令行、配置文件或日志。
- **车道白名单。** 只转发 `lanes` 里列出的 `provider/model`；别名（`--alias 本地名=上游id`）在解析后同样受白名单约束。不在名单上的模型一律 403。
- **请求路径零同步磁盘 I/O。** 配置与 Key 在启动前读取完毕，运行态全部在内存。

## 端点

| 端点 | 方法 | 说明 |
| --- | --- | --- |
| `/health` | GET | 存活探针，免 Key；只回答在线与否 |
| `/v1/models` | GET | 上游清单按白名单过滤后返回；附 `bfy.allowedLanes` |
| `/v1/chat/completions` | POST | OpenAI Chat Completions，流式与非流式 |
| `/v1/messages` | POST | Anthropic Messages，流式与非流式 |
| `/v1/messages/count_tokens` | POST | 透传上游本地估算 |
| `/stats` | GET | 请求数、按车道计数、拒绝原因、上游错误计数（需 Key） |

上游错误语义原样透传（401/404/429 原状态码），只补充 `x-bfy-lane` 车道标注头。流式为字节级中继：SSE 帧序与注释心跳帧原样保留；空闲看门狗 600s 逐帧续期；客户端中途断开会中止上游请求（取消传播），失败不计成功。

## 使用

```powershell
# 首次：指定白名单车道并启动（配置写入 DSH_HOME/baifanyu-ofm/proxy.config.json）
npx bfy-ofm serve --lanes our-free-model/deepseek-v4.1-flash-free

# 指定上游转发口与上游 Key 环境变量
$env:BFY_UPSTREAM_KEY='<OFM本地转发Key>'
npx bfy-ofm serve --upstream http://127.0.0.1:18899 --lanes our-free-model/deepseek-v4.1-flash-free,qodercn/dfmodel

# 给本地模型起别名（白名单同样生效）
npx bfy-ofm serve --lanes our-free-model/deepseek-v4.1-flash-free --alias ds=our-free-model/deepseek-v4.1-flash-free

# 轮换反代自身 Key
npx bfy-ofm serve --rotate-key
```

客户端接入：

```powershell
$key = (Get-Content "$env:DSH_HOME\baifanyu-ofm\proxy.key.json" | ConvertFrom-Json).key
# OpenAI 兼容客户端：base URL = http://127.0.0.1:18800/v1
curl http://127.0.0.1:18800/v1/chat/completions `
  -H "Authorization: Bearer $key" -H "content-type: application/json" `
  -d '{"model":"ds","messages":[{"role":"user","content":"hi"}],"stream":true}'
# Anthropic 兼容客户端：base URL = http://127.0.0.1:18800
curl http://127.0.0.1:18800/v1/messages `
  -H "x-api-key: $key" -H "content-type: application/json" `
  -d '{"model":"our-free-model/deepseek-v4.1-flash-free","max_tokens":64,"messages":[{"role":"user","content":"hi"}]}'
```

## 多目标路由

默认上游之外可以定义具名目标，把不同车道送到不同网关。车道写成 `目标名|provider/model`；不带前缀的走默认上游。

```json
{
  "upstream": "http://127.0.0.1:18899",
  "targets": {
    "channels": {
      "url": "http://127.0.0.1:18326",
      "keyEnv": "BFY_TARGET_CHANNELS_KEY",
      "keyFile": "D:/dsh/openai-gateway/api-key"
    }
  },
  "lanes": [
    "our-free-model/deepseek-v4.1-flash-free",
    "channels|qodercn/dfmodel",
    "channels|trae/deepseek-v4.1-flash"
  ]
}
```

- 调用方仍按裸 `provider/model` 请求，`目标名|` 只是白名单侧的标注；响应带 `x-bfy-lane` 指回实际车道。
- 目标 Key 解析次序：`keyEnv` 环境变量 → `keyFile`（本机凭据文件，只读）→ 空。`keyEnv` 缺省由目标名派生（`BFY_TARGET_<NAME>_KEY`）。
- 车道引用未定义的目标时返回 500 `TARGET_UNKNOWN`，**不静默回落到默认上游**。

## 渠道 = OFM 的网关

`channels` 目标指向的是 OFM 自己的渠道网关（`DSH_OPENAI_GATEWAY_PORT`，默认 8326）：它是宿主 `llm` 服务上的一层 OpenAI 兼容出口，因此把宿主注册的**每个** provider 都暴露成 `provider/model`——账号渠道（qoder / qodercn / trae / zcode …）与免费池都在里面。

同机装了两个 DSH 实例时 8326 会被先启动的那个占走，另一个实例的网关会 `EADDRINUSE` 起不来。给 bot 实例单独的端口（`scripts/up.ps1` 已设 `DSH_OPENAI_GATEWAY_PORT=18326`），设置页的「渠道」页按同一变量自动发现它。

bfy 不碰账号：登录、账号池、额度、调度全部由 OFM 负责，bfy 只做转发的这一段。



CLI 参数 > 环境变量 > `proxy.config.json` > 默认值。CLI 只在显式给出车道时覆盖存储配置；空 `--lanes` 视为未指定。配置文件只在不存在时写入（`wx`），已存在则由用户人工合并。

## 验收与未验证项

- 离线套件 20 项（`test/reverse-proxy.test.js`）：鉴权、白名单、双协议透传、流式中继与心跳帧、客户端断开取消传播、413/400 拒绝计数、上游错误透传、别名、Key 生成/轮换、回环绑定拒绝、stats、配置层级、targets 合并、多目标路由分发、未定义目标报错、CLI serve 冒烟。全量 157 项通过。
- 真实渠道（本机 bot 实例，网关 18326）：`trae/deepseek-v4.1-flash` 与 `qodercn/dfmodel` 经 bfy 反代各返回 200 与正确内容，`x-bfy-lane` 标注正确。`qoder/dfmodel` 返回 502 —— 网关侧的 qoder 适配器自己 `fetch failed`（上游不可达），不是 bfy 的路由问题。
- **未验证**：`/v1/responses` 未纳入本壳端点；流式经真实渠道未逐一验证；Windows 下 Ctrl+C 的有序收尾未实测；OpenCode 渠道见下。

## OpenCode

OpenCode 不是 bfy 能直接接的东西，原因在 OFM 侧：当前安装的 OFM 在 `index.js` 里硬编码 `disableOpencode: true`，渠道包的 opencode 适配器根本不会注册，宿主目录里也就没有 `opencode/*`。任何实例（含桌面端）的网关清单里都没有它。

两条可行路径，bfy 都支持：

1. **让 OFM 注册该渠道**：解开 OFM 的 `disableOpencode` 并在 OFM 里添加 OpenCode 账号 → `opencode/*` 出现在网关清单 → 在设置页「渠道」里一键加入白名单。
2. **外部 opencode 网关当目标**：自己跑一个 OpenCode 转 OpenAI 的网关（如 opencode2api），再把 bfy 的 `targets.opencode` 指向它、车道写 `opencode|<模型>`。bfy 的多目标路由不需要改代码。

bfy 不会替你改 OFM 的代码、不会代持 OpenCode 凭据，也不做 OpenCode 的请求整形（session 铸造、工具指纹那套属于 OFM/opencode2api 的职责）。

