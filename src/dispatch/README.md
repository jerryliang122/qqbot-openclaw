# `src/dispatch/` — 入站 → OpenClaw 的组装与投递

> **模块速查**：本文件只写「做什么 / 关键文件 / 相关红线在哪 / 本目录特有的坑」。跨模块概念的完整叙事在 [`docs/agents/`](../../docs/agents/) 对应文件里，**改这个目录前先读那篇**——本文件不复制正文，只做指针。

## 职责边界

- **做**：把一条入站事件组装成 OpenClaw 能消费的 turn——正文装配（含群合批）、ctx 构造、envelope 构造、路由与 session key 解析、投递给框架。
- **不做**：中间件判定（在 [`src/middleware/`](../middleware/)）、发送（在 [`src/outbound/`](../outbound/)）、会话状态（在 [`src/features/`](../features/)）。

## 关键文件

| 文件 | 作用 |
|---|---|
| `dispatch.ts` | 主流程：`dispatchToOpenClaw`；`buildFallbackRouteSessionKey`（routing API 探测失败时的兜底 key）、`resolveDispatchPeerId` |
| `ingress-evidence.ts` | **channelIngress admission evidence**（11.5+ spawn custody）：identity / 策略映射 / 多参与者 resolve / 超时降级 → [`docs/agents/ingress-custody.md`](../../docs/agents/ingress-custody.md) |
| `body-assembler.ts` | `assembleBody` / `assembleMergedGroupBody`——正文装配与群消息合并 |
| `ctx-builder.ts` | `buildCtxPayload`——构造框架 ctx（透传 `channelIngress` 与 `message.inboundEventKind`，契约见 custody 叙事） |
| `envelope-builder.ts` | `buildEnvelope`——构造 OpenClaw 入站 envelope（`OpenClawInboundMessage`） |
| `index.ts` | re-export |

## 相关红线

- **canonical session key 文法是 10.x 硬门槛**（根级）→ 根 [`AGENTS.md`](../../AGENTS.md) §「Session key 与投递」
- **channelIngress admission evidence 是 11.5+ sessions_spawn 的唯一 custody 来源**（根级红线）→ [`docs/agents/ingress-custody.md`](../../docs/agents/ingress-custody.md)——逐字段契约 / 多参与者数组（载体末位）/ 群 busy 不变量（dispatch 入口 → markGroupTurnStarted 零 await）
- **route 文法是 canonical 之外的第二道门** → [`docs/agents/session-and-dispatch.md`](../../docs/agents/session-and-dispatch.md)
- **群消息恒定请求 `queueModeOverride`（`collect`/`followup`）⇒ openclaw 11.x 的默认 `steer` 对本插件的群路径不生效** → [`docs/agents/session-and-dispatch.md`](../../docs/agents/session-and-dispatch.md) §「11.x 队列与 steering 语义」
- **c2c 入站防抖合并 + 三类旁路** → [`docs/agents/inbound.md`](../../docs/agents/inbound.md) §「c2c 入站防抖合并」
- **群消息合并在插件侧做（框架 collect 对「同群不同人」无效）** → [`docs/agents/group-and-room-event.md`](../../docs/agents/group-and-room-event.md) §「群消息合并在插件侧做」
- **room_event 的三处裁决必须同源**（本目录是其中一处：入站分类）→ [`docs/agents/group-and-room-event.md`](../../docs/agents/group-and-room-event.md) §「room_event 完整支持」

## 本目录特有的坑

- **兜底路由必须用 `buildFallbackRouteSessionKey`**——不能用裸通道前缀 key 或含大写的 key，框架会抛 `SessionCanonicalKeyMigrationRequiredError`，该 session 一切读写瘫痪、dispatch 全部 outcome=error。
- **canonical 过了 ≠ 框架能反解出投递目标**——框架反解用 `parseSessionDeliveryRoute`，文法是 `<channel>[:<accountId>]:<peerKind>:<peerId>`，peer 段之后所有冒号分段都会被并进 peerId。兜底优先用框架原语 `runtime.channel.routing.buildAgentSessionKey`。
- **群 key 不含 accountId**——框架自身就不按账号隔离群会话，插件兜底也不该塞。
- **所有 c2c 用户默认共享 `agent:main:main` 一个 session**——要多用户隔离得让用户配 `session.dmScope: "per-peer"`。
- **群消息恒定请求 `queueModeOverride`（`collect`/`followup`）⇒ 11.x 默认的 steer 对群路径不生效**——忙碌会话里**非 abort 类**消息/命令会排队等**独立 turn**（不丢消息）；`/stop` 等 abort/控制命令是**旁路项**、走框架 fast-abort **立即**处理、不排队；插件侧被合批的多条消息**共享同一个 turn** → [`docs/agents/session-and-dispatch.md`](../../docs/agents/session-and-dispatch.md) §「11.x 队列与 steering 语义」
- **合并后的历史必须取「批前基线」**（最早成员的快照）——直接拼 N 条 agentBody 会让 history 块重复 N 份。
- **媒体事实只走 `media` 数组，禁止再投影 `MediaPath`/`MediaPaths`/`MediaTypes`/`MediaUrl`/`MediaUrls` 等遗留兼容字段**（issue #190）——① 这些字段已过 openclaw 的 `removeAfter`（2026-10-01），官方文档明确新插件不应构造；② 它们与 `media` 数组**下标不同源**（遗留数组只收录有本地文件的附件，`media` 收录全部附件），一旦参与 core 的 `resolveMediaFactsWithPrecedence` 按下标合并就会串位（钉版实测：core 会用 facts 重投影遗留字段并覆盖插件 `extra` 里的旧值，故历史实现**未实际发生**错配——本条是清理与口径归一，非修复已发生的 bug）。归一化交给官方原语 `toInboundMediaFacts`（`openclaw/plugin-sdk/channel-inbound`），插件侧不手写字段映射。
- **合并载体 = 按「本地到达戳」排序后最后一条消息的 ctx**（排序权威与捕获实现见 [`src/features/arrival-stamp.ts`](../features/arrival-stamp.ts)，#144 群路径 / #156 c2c 路径 / #159 durable 路径）——中间件链并发执行（附件下载单次 `timeoutMs: 120_000`），链尾入队顺序 ≠ 链前到达顺序；平台 timestamp 是 RFC3339、官方示例精度只到秒且不保证投递顺序，不能当到达序用。
- **`#ROBOT1.0_<id>! ` 前缀是框架 `formatRoomEventLine` 把消息 id 合并进正文**，不是平台塞进 content。修复方向是改写格式（传 `AmbientTranscriptBody`）而非剥离入站正文。**刻意不设 `AmbientTranscriptWatermarkKey`**——那是 telegram 专属路径。
