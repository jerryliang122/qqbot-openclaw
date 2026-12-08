# `src/middleware/` — 入站中间件链

> **模块速查**：本文件只写「做什么 / 关键文件 / 相关红线在哪 / 本目录特有的坑」。跨模块概念的完整叙事在 [`docs/agents/`](../../docs/agents/) 对应文件里，**改这个目录前先读那篇**——本文件不复制正文，只做指针。

## 职责边界

- **做**：入站消息的准入判定与加工——访问控制、附件解析、事件守卫、策略注入、typing 指示。
- **不做**：正文装配与投递（在 [`src/dispatch/`](../dispatch/)）、会话状态（在 [`src/features/`](../features/)）、发送（在 [`src/outbound/`](../outbound/)）。

## 关键文件

| 文件 | 作用 |
|---|---|
| `access-control.ts` | `dynamicAccessControl`——allowFrom / pairing 判定 |
| `access-policy.ts` | `resolveQqbotAccessPolicy`——账户级准入策略**单一事实源**（中间件与 `src/channel.ts` 的 security 适配器共用，issue #135）；`foldQqbotDmPolicy`——DM 折叠**单一事实源**（security 适配器与 custody 面 `src/dispatch/ingress-evidence.ts` 的 `mapIngressPolicy` 共用） |
| `attachment.ts` | `attachmentProcessor` / `processAttachments`——入站附件解析与媒体事实提取 |
| `inbound-guard.ts` | `inboundGuard`——出站回声 / 重复推送 / 空内容三类守卫 |
| `policy-injector.ts` | `createPolicyInjector`——room_event 门控与策略注入 |
| `typing.ts` | `c2cTypingIndicator`——typing 指示与续期；`MIN_TYPING_INTERVAL_MS` / `POST_MESSAGE_REFRESH_DELAY_MS` |

## 相关红线

- **白名单拒绝必须回告，不能静默丢弃** → [`docs/agents/inbound.md`](../../docs/agents/inbound.md) §「白名单拒绝必须回告」
- **入站事件守卫拦三类非真实用户输入** → [`docs/agents/inbound.md`](../../docs/agents/inbound.md) §「入站事件守卫」
- **入站语音走框架转录管线** → [`docs/agents/inbound.md`](../../docs/agents/inbound.md) §「入站语音走框架转录管线」
- **三层限流默认开** → [`docs/agents/inbound.md`](../../docs/agents/inbound.md) §「三层限流已启用」
- **room_event 的三处裁决必须同源**（本目录是其中一处：门控）→ [`docs/agents/group-and-room-event.md`](../../docs/agents/group-and-room-event.md) §「room_event 完整支持」
- **typing 永不占用主动额度；锚点不可用即本轮停发** → [`docs/agents/outbound-and-quota.md`](../../docs/agents/outbound-and-quota.md) §「Typing renewal」

## 本目录特有的坑

- **`access-control.ts` 的拒绝回告由 `src/features/access-notice.ts` 实现**——本目录只做判定，回话在那边，且 `disabled` 策略下必须静默。
- **群准入策略默认值四处（五个字面量）同值（`allowlist`，issue #160）**——manifest（顶层 + `accounts.<id>` 两处 `default`）、`access-policy.ts` 兜底、`access-control.ts` 群兜底、`src/config.ts` 的 `DEFAULT_GROUP_POLICY` 必须同值；后者只喂互动事件 ack 的 `claw_cfg.group_policy` 遥测、**不是准入闸门**。守卫 `tests/group-policy-default.test.ts`；叙事见 [`docs/agents/config-and-credentials.md`](../../docs/agents/config-and-credentials.md) 的『群准入策略 `groupPolicy` 默认值统一』条目。
- **准入裁决对空名单 fail-open：原始名单为空 ⇒ 放行（issue #132 选项 B 刻意保留 ⇒ 默认安装即开放，不是 bug）**——`open` 模式不读名单、无条件放行；`pairing` + 空名单同走此分支（配对挑战被跳过）。判定口径（原始长度判空 / 归一化判通配 / 群名单=群 openid）与收紧方式见 [`docs/agents/config-and-credentials.md`](../../docs/agents/config-and-credentials.md) §『准入白名单空名单 fail-open』；守卫 `tests/empty-allowlist-fail-open.test.ts`（c2c+群矩阵 + 反向锁）+ `tests/group-policy-default.test.ts`。
- **白名单回告的发送锚点取自 `ctx.replyTarget.msgId`**（被拒消息自身），**保持 SDK 直发、不改走网关**——历史上池化时代网关会挑到更早的缓存锚点；池化已移除，但直发语义依旧正确。
- **`inbound-guard.ts` 的 `skipSelfEcho` 必须 true**，重复推送窗口补到 30min（SDK 内置仅 5s）。
- **带 `msg_elements` 的 103 引用/转发必须放行**——不能被空内容守卫误杀。
- **入站语音走框架转录管线**——配置只认框架 `tools.media.models`（**不是 `tools.media.audio.models`**），严格信框架：失败一律占位不回退平台转写。**平台转写来源的语音元数据整体静默**（正文已含全文，渲染会逐字重复）。`channels.qqbot.stt` 整块废弃被忽略。
- **附件只有 `media` 一个结构化载体**（issue #190）——不再维护 `localMediaPaths` / `localMediaTypes` / `remoteMediaUrls` 平行数组：它们只为投影 `MediaPath`/`MediaPaths`/`MediaTypes` 等遗留兼容字段而存在（已过 openclaw `removeAfter` 2026-10-01），且与 `media` 数组**下标不同源**（平行数组只收录有本地文件的附件）⇒ core 按下标合并时会把别的附件的本地路径安到当前附件上。归一化交给官方 `toInboundMediaFacts`，详见 [`src/dispatch/README.md`](../dispatch/README.md) §「本目录特有的坑」。
- **`typing.ts` 与 `src/typing-lifecycle.ts` 必须同口径**——turn 内中间件路径与心跳路径的停发判定要一致。typing **绝不降级为「不带 msg_id 的主动形态」**：锚点不可用（TTL 过期 / 死锚点 / 平台 40034005·40034128 拒收）⇒ **本轮停发**；平台拒收 typing 时须 `invalidateMsgIdQuota` 标记死锚点。
- **`policy-injector.ts` 的门控结论要与 dispatch 的入站分类、历史缓冲跳过共用同一份**——三处各算各的必然出事（门控放行 + 分类成 user_request = 刷屏；门控拦掉 + 分类成 room_event = 永远收不到消息）。
- **`security.dm` 适配器的取值入参是巡检产物，不是 `resolveAccount` 的产物**——框架审计优先把 `config.inspectAccount` 的产物当 account 传入（不回落）⇒ `QQBotAccountInspection.config` 投影必须与 `resolveQqbotAccessPolicy` 的输入同形、且**不含凭据**；`config.ts` 因此 import 本目录的 `access-policy.ts`（它是零回指依赖的叶子模块，不得反向 import `config.ts`）。叙事见 [`docs/agents/sdk-compat.md`](../../docs/agents/sdk-compat.md) §「`security` 适配器」。
- **DM 折叠只有 `foldQqbotDmPolicy` 一份**——在适配器或 `mapIngressPolicy` 里再内联「空名单 / 含 `*` ⇒ open」就是第二份实现，同一个账户会在 core 的两个面得出相反结论；默认安装在审计里显示「DMs are open」是**准确**的（插件对空名单 fail-open，关联 #132）。
- **已知瑕疵（命名账户的路径提示）**——命名账户未显式配置策略时，doctor 的配置路径提示会指到顶层（`channels.qqbot.dmPolicy`），但 QQ 命名账户**不继承顶层**策略。这是 core 自带 `buildAccountScopedDmSecurityPolicy` 的通用逻辑（按 `cfg` 判路径），插件侧 `resolvePolicy` 无法携带路径 ⇒ 不改行为，仅影响文案、不影响结论。
- **限流三层默认开**——sender 20/min、group 60/min、global 300/min；room_event 群务必保持启用。
