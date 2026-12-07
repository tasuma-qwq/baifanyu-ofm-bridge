# 来源与许可证

白饭鱼由 tasuma-qwq 整理维护；项目名不代表其它上游的认可。

- 原始桥接和观察模块来源于 MIT 项目 [qq-bridge](https://github.com/Derpyu520/qq-bridge)，许可保留在 `third_party/qq-bridge-LICENSE`，原有来源哈希见 `docs/provenance.json`。
- 独立账号引擎复用 MIT 项目 [Our Free Model](https://github.com/Ebony-Vinyl/dsh-our-free-model) 2.8.5，固定提交 `8cb6ac429257e6af9aba6e7746a18f8e6aee9c67` 的独立业务产物、平台契约、消息与图片投影及渠道 TypeScript 源码。OFM 版权许可保留在 `third_party/OFM-LICENSE`。
- Channel Pack 原作者 Jet（iJetLi），原提交 `345f0a07b22713c0ae189ca7d8b97ec4f64626c6`，MIT 许可和说明保留在 `third_party/channel-engine/LICENSE` 与 `UPSTREAM-NOTICE.md`。完整固定来源、输入/产物哈希、局部补丁、复现检查见同目录 PROVENANCE.json、ADAPTATION.patch 和 rebuild.mjs。
- Qoder/Qoder CN、Cline、Raccoon、ZCode 的渠道图标复用 OFM 的 CHANNEL_ICONS，其余为文字标记。
- 白饭鱼专属 Worker 管理、宿主 records 凭据桥、路由、HTTP 出口与面板接线由本项目新增。只注册本插件的宿主和浏览器入口，不挂载 OFM 副本。分发开源协议实现与携带账号凭据是不同事项，本包不携带后者。

制品不包括本机配置、账号索引、聊天、日记、人格、日志或授权资料；测试使用合成凭据。旧版互操作方案与历史故障不作为当前独立模式的架构约束。

0.4.0-beta.6 进一步复用同一固定提交的 forward、anthropic、failure、deferred-response、gemini、local-optimize 与 completion 纯协议实现，固定输入和适配后的哈希均列在 PROVENANCE.json。TRAE 工具正则的传输兼容层由白饭鱼新增，保留宿主原有输入校验。

公开分发时已清空上游 Gemini Cloud Code 默认 OAuth 客户端字面量以符合公网密钥扫描规范；自定义客户端请通过环境变量 CMDC_PAK_GOOGLE_CLIENT_ID 与 CMDC_PAK_GOOGLE_CLIENT_SECRET 配置。
