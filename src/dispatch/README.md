# `src/dispatch/` — 入站 → OpenClaw 的组装与投递

> **模块速查**：本文件只写「做什么 / 关键文件 / 相关红线 / 本目录特有的坑」。本仓库不维护独立设计文档——**为什么这样改、走过什么弯路，查 CHANGELOG、commit 与 PR**。

## 职责边界

- **做**：把一条入站事件组装成 OpenClaw 能消费的 turn——正文装配（含群合批）、ctx 构造、envelope 构造、路由与 session key 解析、投递给框架。
- **不做**：中间件判定（在 [`src/middleware/`](../middleware/)）、发送（在 [`src/outbound/`](../outbound/)）、会话状态（在 [`src/features/`](../features/)）。

## 关键文件

| 文件 | 作用 |
|---|---|
| `dispatch.ts` | 主流程：`dispatchToOpenClaw`；`buildFallbackRouteSessionKey`（routing API 探测失败时的兜底 key）、`resolveDispatchPeerId` |
| `ingress-evidence.ts` | **channelIngress admission evidence**（11.5+ spawn custody）：identity / 策略映射 / 多参与者 resolve / 超时降级 |
| `body-assembler.ts` | `assembleBody` / `assembleMergedGroupBody`——正文装配与群消息合并 |
| `ctx-builder.ts` | `buildCtxPayload`——构造框架 ctx（透传 `channelIngress` 与 `message.inboundEventKind`） |
| `envelope-builder.ts` | `buildEnvelope`——构造 OpenClaw 入站 envelope（`OpenClawInboundMessage`） |
| `index.ts` | re-export |

## 相关红线

改错了会出线上事故的结论，只留判据；为什么这样做查 CHANGELOG 与对应 commit / PR。

- **canonical session key 文法是硬门槛**——须 `agent:<agentId>:<rest>` 全小写折叠形；**兜底必须用 `buildFallbackRouteSessionKey`**。
- **框架反解投递目标用 route 文法**——peer 段后的冒号分段并进 peerId。
- **群 key 不含 accountId**；**c2c 默认共享 `agent:main:main`**——按用户隔离须配 `session.dmScope: 'per-peer'`。
- **群消息恒定传 `queueModeOverride`，不得删**——删掉等于把 11.x 的协作 steering 交给群路径。
- **「独立 turn」有三条限定**——abort 类旁路命令不排队；插件侧合批共享同一 turn；core 队列 `cap:20` + `drop:'summarize'`。
- **`buildContext` 入参必须携带 `channelIngress`**——11.5 起 `sessions_spawn` 缺它全数失败。
- **禁止把 `groupAllowFrom`（群 id 白名单）当 core 的群 sender 白名单传**——群侧恒 `groupPolicy:'open'`。
- **「dispatch 入口 → `markGroupTurnStarted` 零 await」是不变量**——evidence 只启动 promise、try 内取用。
- **evidence 失败一律降级不传、绝不阻断派发**。
- **媒体事实归一化必须走官方原语 `toInboundMediaFacts`**（`openclaw/plugin-sdk/channel-inbound`）——禁止手写字段映射。
- **禁止再构造 `Media*` 遗留兼容字段**（`MediaPath` / `MediaPaths` / `MediaTypes` / `MediaUrl` 等）——已过 `removeAfter`，且与 `media` 数组下标不同源。
- **c2c 入站防抖合并 + 三类旁路**、**群合批在插件侧做**、**room_event 三处裁决同源** → [`src/features/README.md`](../features/README.md) §「相关红线」

## 本目录特有的坑

- **兜底路由必须用 `buildFallbackRouteSessionKey`**——不能用裸通道前缀 key 或含大写的 key，框架会抛 `SessionCanonicalKeyMigrationRequiredError`，该 session 一切读写瘫痪、dispatch 全部 outcome=error。
- **canonical 过了 ≠ 框架能反解出投递目标**——框架反解用 `parseSessionDeliveryRoute`，文法是 `<channel>[:<accountId>]:<peerKind>:<peerId>`，peer 段之后所有冒号分段都会被并进 peerId。兜底优先用框架原语 `runtime.channel.routing.buildAgentSessionKey`。
- **群 key 不含 accountId**——框架自身就不按账号隔离群会话，插件兜底也不该塞。
- **所有 c2c 用户默认共享 `agent:main:main` 一个 session**——要多用户隔离得让用户配 `session.dmScope: "per-peer"`。**11.x 下他人的私聊能否插进运行中的 turn 尚未真机验证**（现有结论是契约级 + 决策链级的）；复现步骤见 git 历史（`d519151:docs/agents/session-and-dispatch.md`）。
- **群消息恒定请求 `queueModeOverride`（`collect`/`followup`）⇒ 11.x 默认的 steer 对群路径不生效**——忙碌会话里**非 abort 类**消息/命令会排队等**独立 turn**（不丢消息）；`/stop` 等 abort/控制命令是**旁路项**、走框架 fast-abort **立即**处理、不排队；插件侧被合批的多条消息**共享同一个 turn**
- **合并后的历史必须取「批前基线」**（最早成员的快照）——直接拼 N 条 agentBody 会让 history 块重复 N 份。
- **媒体事实只走 `media` 数组**（issue #190）——归一化交给官方 `toInboundMediaFacts`（`openclaw/plugin-sdk/channel-inbound`），禁止再投影 `Media*` 遗留兼容字段；判据见上文「相关红线」。构造点：`src/dispatch/ctx-builder.ts`。
- **合并载体 = 按「本地到达戳」排序后最后一条消息的 ctx**（排序权威与捕获实现见 [`src/features/arrival-stamp.ts`](../features/arrival-stamp.ts)，#144 群路径 / #156 c2c 路径 / #159 durable 路径）——中间件链并发执行（附件下载单次 `timeoutMs: 120_000`），链尾入队顺序 ≠ 链前到达顺序；平台 timestamp 是 RFC3339、官方示例精度只到秒且不保证投递顺序，不能当到达序用。
- **`#ROBOT1.0_<id>! ` 前缀是框架 `formatRoomEventLine` 把消息 id 合并进正文**，不是平台塞进 content。修复方向是改写格式（传 `AmbientTranscriptBody`）而非剥离入站正文。**刻意不设 `AmbientTranscriptWatermarkKey`**——那是 telegram 专属路径。
- **deliver 要按「本次调用内」如实回传投递结果（同步发送路径全覆盖，媒体经 `onSendResult` 钩子观测）**——判据：有观测到的同步发送成功 ⇒ `{messageIds, visibleReplySent:true}`；无并入且观测到的发送全失败 ⇒ `{visibleReplySent:false}`；并入防抖窗口的后续文本 / 无任何发送 / deliver 抛错 ⇒ `undefined`（窗口首条文本在 deliver 返回前已实际发出，其结果如实回传）。**存在观测不到的委托发送（流式控制器承接）时不得回传 false**。v1 不用 `finalization`——本通道没有「返回时发送尚未发生、之后能拿到结果」的场景，是否用它承接并入窗口的后续文本属后续设计；回传对象只允许 `messageIds` / `visibleReplySent` 两个字段。
