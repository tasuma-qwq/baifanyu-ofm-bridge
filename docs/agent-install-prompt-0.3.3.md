# baifanyu-ofm@0.3.3 接入一句话提示词

> README / AGENTS.md 已含完整流程与错误码表。此处只是给"直接粘贴"场景的最短提示词；详细契约看仓库文档。

## 提示词（复制粘贴给 Agent 即可）

```text
安装 baifanyu-ofm@0.3.3 并接入 TRAE 渠道，目标：模型保持 DeepSeek，请求走 TRAE 账号车道，官方余额不动。

流程按仓库 README 与 AGENTS.md 执行（先装 OFM——按 https://github.com/Ebony-Vinyl/dsh-our-free-model 官方说明，npm 裸名 dsh-our-free-model 不是官方制品；再装本插件；/bfy-ofm doctor 核对目录）。

我的要求：
1. 主车道 TRAE：我先在 OFM「白嫖模型接入」登录 TRAE 并启用模型，然后执行 /bfy-ofm onboard trae。保留原思考档位，不降档。
2. 免费池不稳定（429/超时/prompt 可能被记录），不把我的日常消耗放上去；它只用于先跑通链路。TRAE 注册与每日签到有积分，主流模型可调，数额以官方页面为准。
3. 完成后 /bfy-ofm status 核对：modelConfirmed、ofmRoutingConfirmed、rotation。免费池轮换不适用；单账号如实报 SECOND_USABLE_ACCOUNT_REQUIRED，不谎报完成。
4. 硬边界：官方兜底默认关（要开必须我显式说 fallback --confirm-official-billing）；失败不自动换道；不拦截我手动选模；不打印任何密钥。
5. 汇报：所用渠道+provider/model+档位、哪些判据过/没过、下一条可用命令。
```

## 用户侧只需确认三件事

- profile 名与端口（桌面端走应用内插件管理器）
- TRAE 登录由你本人在 OFM 页面完成（不把凭据给 Agent）
- 是否授权一次短模型调用（smoke）

## 详细文档

[README](../../README.md) · [AGENTS.md](../../AGENTS.md) · [接入契约](deepseek-onboarding.md) · [三车道与账号](public-pool-and-accounts.md)
