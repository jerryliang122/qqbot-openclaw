# 持久化群聊入站（durable group ingress）

> 深度参考文档。改群聊入站缓冲 / 合批 / 排序 / 幂等前必读。
>
> 状态：**已落地**。取代 `docs/agents/group-and-room-event.md` §「群消息合并在插件侧做」里描述的**纯内存**合批模型；内存合批曾保留为**降级路径**，已按 issue #153 整体移除（见 §6——不可用统一直发；`group-merge.ts` 代码与 `coalesce.maxHoldMs` 配置键已随 #153 PR-B 删除）。

## 1. 为什么改（三个真缺陷）

改造前的群聊入站缓冲是**纯内存**的插件侧合批（PR #71 引入，实现于 `src/features/group-merge.ts` + `createInboundDebouncer`——该文件已随 #153 PR-B 删除），三个缺陷都是当时线上可复现的：

| 缺陷 | 现象 | 根因 |
|---|---|---|
| **批次错乱** | 同一批消息在模型眼里顺序与群里实际发言顺序不一致 | 合批按 `Date.parse(msg.timestamp)` 排序——平台 timestamp 是 RFC3339、官方示例精度只到秒且不保证投递顺序，同秒多条无法定序 |
| **忙闲提前归零** | 群 agent 还在干活，新到的消息没被攒进批，散成一个个 turn | busy 信号挂在 `dispatchToOpenClaw` 的 promise 生命周期上；框架把 turn **defer**（仅入队）时 promise 就 resolve ⇒ busy 归零 |
| **重启即蒸发** | 攒到一半的批次随进程退出消失 | 缓冲只在内存里，没有任何持久化 |

框架的 followup 队列也救不了：它的 `collect` 合批对「同群不同人」无效（分组键含 `senderId`，遇第一个不同 key 就 break），且 `cap` 溢出时**丢弃最老的消息**。

## 2. 架构分层

对齐 openclaw 2026.11.4 的 Telegram L1–L5 架构，落在框架已有的通道入站抽象上（**不是**自造一套）：

| 层 | 职责 | 落点 |
|---|---|---|
| **L1 载荷** | 活上下文 → 纯数据快照（可 JSON 序列化，能落盘） | `src/features/ingress-payload.ts`（`buildIngressPayload` / `decodeIngressPayload` / `rebuildIngressMember`） |
| **L2 队列** | per-account 的持久化队列 + lane 键 + 租约 | `src/features/ingress-queue.ts`（`openChannelIngressQueue` / `openChannelIngressDrain`） |
| **L3 租约/心跳** | claim 所有权、stale claim 回收、deferred 心跳 | core 的 drain（`claimLeaseMs` / `adoptionStallTimeoutMs` / `deferredLaneOccupancy:'hold'`） |
| **L4 组批** | lane backlog 组批、容量裁剪、正文装配 | `src/features/ingress-batcher.ts`（`dispatchClaimedGroupEvent`） |
| **L5 幂等** | 批次指纹 + 持久化副作用守卫 | `createIngressEffectOnce`（`openclaw/plugin-sdk/ingress-effect-once`） |

**lane 键** = `qqbot:{accountId}:group:{groupOpenid}`——**按群不按人**（同群不同发言人可同批，这是插件侧合批存在的唯一理由，框架 collect 做不到）。**队列行 id** = `qqbot-group:{accountId}:{messageId}`——加前缀隔离跨账号撞号（OpenID 跨账号不通用但也不保证唯一）。

**排序权威 = 本地到达时刻 `receivedAtMs`**（`ingressPayloadOrderKey`）。平台 timestamp 只留档、不参与排序——它是 RFC3339、官方示例精度只到秒且官方文档不保证投递顺序，同秒多条无法用它定序。

## 3. 忙闲判定：durable lane claim

改造前的 busy 信号（`group-session-busy.ts`，per-群 in-flight 计数）**不再是群路径的忙闲判据**——durable 路径改用 **lane 是否有在途 claim**（`drain.activeLaneKeys()`）。⚠️ **PR-B 后的现状是「读侧已死、写侧仍打点」**：

- `src/dispatch/dispatch.ts` 仍**无条件**调用 `markGroupTurnStarted` / `markGroupTurnFinished`（群 turn 进入/退出时打点）——**写侧仍在运行，别顺手删这两个调用点**（贴着 custody「dispatch 入口 → markGroupTurnStarted 零 await」红线）；
- 唯一的读侧消费方——内存回落路径（`src/features/group-merge.ts`）曾用 `isGroupBusy(...)` 决定是否攒批——**已按 #153 移除，代码与测试已删** ⇒ busy 模块现为**只写不读**（`isGroupBusy` / `onGroupIdle` 无生产调用方；清理见 issue #178）；
- `isIngressLaneBusy`（`src/features/ingress-queue.ts`，**唯一** `activeLaneKeys()` 调用点）**生产零调用**——只有 `tests/ingress-queue.test.ts` 在用。

⇒ 准确表述是「**退役的是判据与读侧，写侧打点仍在运行**」——别把「durable 用 lane claim」顺手扩大成「`group-session-busy.ts` 与它的 dispatch 调用点已死」。

- 队列里同一群的行，只有队首被 claim 时才会组批并派发；
- 队首行的所有权交给**回复车道**（`turnAdoptionLifecycle.onAdopted` ⇒ drain tombstone 该 claim）；
- turn 被 defer（仅入队框架队列）时 **claim 仍然持有** ⇒ 忙闲判定不提前归零（这正是原缺陷的修复点）。

`dispatch.ts` 侧新增 `ingressLifecycle` 选项：有它时 `turnAdoptionLifecycle` 改走框架原语 `bindIngressLifecycleToReplyOptions`（纯 1:1 映射：admission exclusive + `onAdopted`/`onDeferred`/`onDeferredHeartbeat`/`deferredHeartbeatIntervalMs`/`onAbandoned`/`abortSignal`）。**drain 钩子抛错必须隔离**——框架会 `await turnAdoptionLifecycle?.onAdopted()`，钩子抛错会冒泡成 turn 失败。

## 4. 组批与旁路

drain 领到队首行后：

1. **窗口收集**：在**合批窗口**内反复重读同 lane 的 pending 行（`lifecycle.readLaneBacklog`），逐行 `queue.claim` 领下**额外行**（领不到就跳过，不阻塞整批）；**收满（`maxBatchSize`）即发**，不等窗口走完；窗口耗尽 ⇒ 用当前批次派发。等待期间 claim 一直持有（租约 5 分钟），且可被 `abortSignal` 打断（退出 / drain dispose 立刻放行，不等满窗口）；
2. 按 `receivedAtMs` 排序；
3. 容量裁剪（沿用 `maxBatchSize` / `GROUP_MERGE_MAX_BODY_CHARS`，超限丢弃**较早**的并在前置一行 `[已丢弃 N 条…]`）——裁剪循环、体量公式与唤醒判定收进共享模块 `src/features/group-batch-shared.ts`（issue #147 B1 收敛，canonical 口径 = durable 快照侧；该共享模块曾与内存回落路径共用，该路径已按 #153 删除）；
4. 复用 `assembleMergedGroupBody` 装配正文（格式与改造前逐字一致）；
5. 派发（`dispatchToOpenClaw` + `ingressLifecycle`）。

### 4.1 合批窗口的来源（用户拍板 D-c）

窗口时长 = **框架 `resolveInboundDebounceMs(cfg,'qqbot')`**（`src/features/ingress-batcher.ts` 的 `resolveGroupMergeWindowMs`）：

- **不新增群专属配置键** ⇒ 用户已有的 `messages.inbound.byChannel.qqbot.debounceMs`（或 `messages.inbound.debounceMs`）旋钮**直接生效**——初代内存合批路径曾用插件内硬编码的 `DEFAULT_GROUP_MERGE_WINDOW_MS`（3000），该常量已随 #144 删除（⚠️ 内存回落路径已按 #153 移除——降级即直发交框架队列，不再有插件侧收集窗口）；
- ⚠️ 框架该原语**默认返回 0**（不读插件默认、不套 c2c 的 3000）⇒ 未配框架 `messages.inbound.*` 时窗口为 0 ⇒ 领到队首行**即刻派发**（零延迟，与改造前的「空闲时零延迟直发」一致）；
- 窗口上限 60s（框架 c2c 侧同款上限）——窗口过长会让「一条消息等窗口」变成用户可感知的延迟。

**旁路项不并入批次**（斜杠命令 / 控制命令 / ask_user keyed 答案 / stt·fallback 来源语音），必须单独成轮。判定在**入队时**做并**冻结进载荷**（`payload.bypass`）——合批发生在 claim 之后，那时已读不到活状态（pending question store 是进程内的、附件是活对象）。判定口径的单一实现在 `src/features/group-inbound-shared.ts` 的 `isBypassGroupItem`（历史上曾与内存合批路径共用，该路径已按 #153 删除——**禁止另写一份**）。

**批内任一条「在叫 bot」⇒ 整批按 `user_request` 投递**（否则「用户 @ 了 bot 却没回音」）。置位必须在**装配之后**——装配器按各成员自己的 mention 状态渲染 `(@you)`，先置位会把载体虚标成「叫了 bot」。

### 4.2 单条批次**不合并**（正文格式必须与改造前逐字一致）

`kept.length === 1 && dropped === 0` ⇒ **跳过 `assembleMergedGroupBody`**，沿用中间件链冻结在载荷里的单条正文（`payload.assembledBody`，由 `middleware-setup.ts` 的 `envelopeFormatter` → `assembleBody` 产出）。

⚠️ 不做这个特判会造成**系统性正文回归**（默认配置下「空闲群单条消息」是最主流流量，所有旁路项也单条成轮）：

| 字段 | 合并装配（错） | 单条装配（对） |
|---|---|---|
| `agentBody` | `[消息 1/1]\n…`（多分节头伪影） | 原始单条正文 |
| `webBody` | from = **群 openid**（合批器按「批次跨发言人」刻意用群） | from = **发送者** |
| mention 置位 | 会被改写成 `wasMentioned=true` | 沿用载荷快照 |

初代内存合批路径对同一条件有同款特判（`features/group-merge.ts` 的 `dispatchItem(kept[0])`，已随 #153 删除）——durable 路径保持同条件同处理。**守卫**：`tests/ingress-batch.test.ts`「单条批次不合并」组（去掉特判即变红）。

## 5. 幂等：批次指纹

指纹 = `sha256(laneKey | 最小 messageId | 最大 messageId | 条数)`。同一批消息无论被重投多少次、无论谁先谁后，集合相同 ⇒ 指纹相同 ⇒ `createIngressEffectOnce` 只放行一次副作用。

⚠️ **core 的 `createIngressEffectOnce` 自承 at-least-once**：「A process death after `run()` succeeds but before the claim commits can still execute the effect again on recovery」——崩溃点落在「副作用已执行、commit 未落盘」之间时，回复**可能**重复一次。这是框架契约，插件侧无法消除，只能靠指纹把「整批重投」收敛成「一次」。

指纹命名空间 `qqbot-group-batch` **跨版本必须稳定**——改了等于放过一次重复回复。

## 6. 降级路径（不可用时的行为）

core 的 loader 在部分路径下把 `openChannelIngressQueue` 打成 `unavailable(...)` stub（调用会抛）⇒ **必须探测**，不可用时直发：

```
enqueueDurableGroupInbound() → 'handled' | 'not_applicable'
```

| 结果 | 含义 | 调用方行为 |
|---|---|---|
| `handled` | 已持久化 | 后续由 drain 派发，**绝不直发** |
| `not_applicable` | 非群消息 / `coalesce.strategy !== 'plugin'`（用户显式交回框架队列）/ **持久化不可用（能力缺失 / 初始化失败 / 退避窗口）或入队失败** | 直发交框架会话队列 |

**不可用 ⇒ 直发（issue #153 决策：统一到单一路径）**。曾经的第三态 `unavailable` 会回落内存合批（PR #71 第一代方案，#107 落地持久化时留下的兜底），#153 起移除该回落：持久化不可用时与 `coalesce.strategy:'framework'` 同款**直发交框架会话队列**——降级窗口内**无跨发言人合批**、每条消息各自成轮、串行与溢出按框架会话队列策略。**宁可失去耐久性，不可丢消息**——入队失败时必须直发而不是静默丢弃：直发把消息交进框架会话队列正常派发，只是放弃 durable 路径的到达序与批次保证。退避重试（#144）与 stub 分类（#151）保留，退避窗口内每条消息落一行 debug 日志。

**降级期间与主路径曾保持同口径的三项**（前两项为 issue #144 criteria 3/4；第三项为 #147 B1）——⚠️ 这三项描述的是**已按 #153 移除**的内存回落路径与主路径的对齐历史，保留作历史叙事（代码与配置键均已随 #153 PR-B 删除）：

- **排序权威 = 本地到达时刻**（`GroupMergeItem.receivedAtMs`，入队构造时捕获，优先取 SDK `ctx.receivedAt`）——平台 `timestamp` 是 RFC3339、官方示例精度只到秒且不保证投递顺序，同秒多条无法定序；且附件下载在中间件链内（单次 `timeoutMs: 120_000`），链尾时刻被下载耗时污染。平台 timestamp 只作**最后回落**（本地戳缺失/非法时），不可解析则沉到最旧。改造前内存路径按平台 timestamp 排序、durable 路径漏传到达戳取链尾时刻（#159），是同一类缺陷。
- **合批窗口 = 框架旋钮**（`resolveGroupMergeWindowMs`，单一实现下沉在无环模块 `src/features/group-merge-window.ts`，两条组批路径静态共用；`ingress-batcher` 保留同名 re-export）⇒ 硬编码的 3000 已删除。⚠️ **行为变化**：框架该原语默认返回 **0** ⇒ 未配 `messages.inbound.*` 的部署在**降级期间不再合批**（逐条直发），与持久化路径一致；配了旋钮则两条路径都按旋钮收集。解析失败一律回落 0（宁可失去合批，不可丢消息），**入队路径零 await、零动态 import**——早期版本用「注册前 await 动态 import」实现，曾引出三条缺陷（import reject 被永久缓存 ⇒ 消息停止派发；等待期间群变闲 ⇒ 消息绕过合批；到达戳晚捕获 ⇒ 排序错），下沉到无环模块后同源消除。
- **容量裁剪与唤醒判定 = 同一份实现**（无环共享模块 `src/features/group-batch-shared.ts`，issue #147 B1）：此前两条路径各持一份 `trimToCapacity` / `isExplicitlyWoken`（同义、但引用面不等价——payload 快照字段 vs 活 ctx/msg 字段）。canonical 口径 = **durable 快照侧**：正文体量取**平台原始正文**（`rawContent`，由 `buildIngressPayload` 以 `String(msg.content ?? '')` 冻结——内存侧的 `msg.content` 是同一字段，**不是**清洗后的 `ctx.message.content`）+ 语音转写全文 + 附件描述；唤醒判定的 mention 状态读**载荷快照**口径（`ctx.state.mention` 在入队时的 wasMentioned/implicit，内存路径 flush 时读的活状态与快照同值）。⚠️ **本次收敛对内存回落路径零行为变化**——两份原实现本就逐输入等价（同一循环、同一公式、同一判定管线，读的是同一批底层字段），统一消除的是**未来漂移风险**，不改变任何消息的裁剪/唤醒结果；等价性曾由 `tests/group-batch-shared.test.ts` 锁定（同组消息两路径全等 + 唤醒管线矩阵）——内存回落路径已按 #153 删除，该文件收缩为 durable 单侧（矩阵守卫保留）。

## 7. 硬边界（本 PR 锁死）

- **C2C 私聊除排序权威外零改动**：`handleMessage` 的 `scope==='c2c'` 分支**一行不动**；`src/features/inbound-debounce.ts` 仅改排序权威——本地到达戳（构造 item 时同步捕获、任何 await 之前），与群路径**同源共用**无环共享模块 `arrival-stamp.ts`（issue #156 授权例外；平台 timestamp 仅在本地戳缺失/非法时最后回落）。ingress 引用面零变化（`tests/ingress-boundary.test.ts` 源码级守卫，未放宽）。
- **配置面零变更**（#107 PR 的边界承诺；#153 PR-B 已按破坏性变更流程移除 `coalesce.maxHoldMs`，见 §9）：不新增群专属配置键，合批窗口复用框架 `resolveInboundDebounceMs(cfg,'qqbot')`。**改配置类型必须同步 manifest schema**（根 `AGENTS.md` 红线）。
- **`strategy:'framework'` 路径保持 legacy**：显式交回框架队列 ⇒ `not_applicable` ⇒ 直发，与改造前一致。
- **群聊 legacy `user_request` 语义不变**：被 @ 的那条在 room_event 群里仍然分类为 `user_request`（不被压成静默）——分类口径仍是 `classifyInboundEventKind`，输入是重建后的同一份 mention 状态。
- **合批窗口时长来源是框架旋钮**（D-c）——不得改回插件内硬编码常量（会让用户已有的 `messages.inbound.byChannel.qqbot.debounceMs` 旋钮再次失效），也不得新增群专属配置键。

## 8. 队列清理（prune）

drain 循环每小时调一次 `queue.prune`，保留策略**取框架默认** `CHANNEL_INGRESS_RETENTION_DEFAULTS`（与 core 的 ingress monitor 同款）：只清 `completed` / `failed` 的墓碑行（TTL 30 天 / 上限 20000 条），**pending 行永不按 TTL 清理**——pending 是「还没送达的消息」，按 TTL 清就是丢用户消息。

## 9. 配置键的实际生效面（易误解项）

| 配置键 | durable 路径 |
|---|---|---|
| `coalesce.strategy` | `'plugin'` 走 durable；`'framework'` ⇒ `not_applicable` 直发（legacy，持久化不可用时同款直发） |
| `coalesce.enabled` | `false` ⇒ **走 durable 但不合批**（每条一个 turn，严格保序不丢） |
| `coalesce.maxBatchSize` | 生效（批次条数上限 / **窗口收满即发**的判据） |
| `coalesce.maxHoldMs` | **已随 #153 PR-B 删除**——它只被内存合批路径读取；durable 路径的「持有期」由 **durable lane claim** 决定（lane 释放即派发，claim 租约 5 分钟 + stall 5 分钟兜底）。⚠️ 残留该键会被框架拒收（manifest `additionalProperties: false`）——升级前必须从配置里删掉 |

（§9 原先「配置面零变更、只能文档讲清静默失效」的 ⚠️ 已随 #153 PR-B 化解：键已从 schema 与 TS 类型同步移除。）

## 10. 日志脱敏

- 本模块自己的 INFO 日志里的群标识一律走 `shortId()`（唯一事实源：`src/utils/redaction.ts`）；
- **core 的 drain 内部日志也会内嵌 lane key**（`qqbot:{accountId}:group:{groupOpenid}`）⇒ 桥接处（`onLog`）统一过 `redactIngressLog()` 再落盘；
- **守卫**：`tests/ingress-queue.test.ts`「日志脱敏」组（源码级扫描 + lane key 脱敏用例）。

## 11. 已知限制

- **副作用仍可能重复一次**（见 §5，core 契约）。
- **退出只保证「宽限内能跑完的 turn 把回复发完」**：`flushIngressQueues` 反复 `drainOnce` 后 `disposeIngressQueues` 停摆；deferred 的 turn 由框架队列在后台继续，无界等待会让 Ctrl+C 卡死（同 c2c 路径的取舍）。
- **claim 租约 5 分钟 / adoption stall 5 分钟**：超时的 claim 由 core 回收并重投；重投的批次指纹相同 ⇒ 不重复回复。
- **载荷版本不认识的行判为不可重试**（`NonRetryableIngressError`）：重投多少次都不会变，让它在重试队列里打转只会拖垮 drain。

## 12. 两层关系：插件持久化队列 × core mailbox / steering（2026-11-29 实测）

> 结论层在根 `AGENTS.md` §「群聊与 room_event」；本节是叙事层（证据在 [`session-and-dispatch.md`](session-and-dispatch.md) §「11.x 队列与 steering 语义」）。

### 两层各管什么

| 层 | 职责 | 落点 |
|---|---|---|
| **插件层（本模块）** | 先落盘再派发：本地到达序排序、lane 串行（按群不按人）、租约/重投、批次指纹幂等 | `src/features/ingress-queue.ts` + `ingress-batcher.ts` |
| **core 层** | turn 准入与**归并**：session mailbox（同一物理 session 一次一个 turn）、队列模式（steer/followup/collect）、turn 归并与 steering | openclaw 11.12 的 session controller |

两层是**串联**的：插件层决定「什么时候、按什么顺序、把哪几条消息交给 core」；core 层决定「交给它的这一轮会不会与上一轮合并成同一个 turn」。

### 实测结论（openclaw 2026.11.12，2026-11-29）

1. **插件层不变量全部不变**：排序权威 = 本地 `receivedAtMs`；lane 按群不按人；lane 串行；批次指纹幂等。守卫：`tests/ingress-queue.test.ts`、`tests/ingress-batch.test.ts`。
2. **一个插件批次 = 一个 turn**（本模块特有的事实）：`dispatchClaimedGroupEvent` 把领到的多行**装配成一条**正文、**只调一次** `dispatchToOpenClaw` ⇒ **同批的多条消息在 core 侧是同一个 turn**，不是「每条一个 turn」。所以「第二条消息不会被塞进第一轮」的正确表述是：**它不会被塞进上一批**，但它可能与后续几条**合并成同一批、共用一个 turn**。
3. **core 层不把我们的两条消息合成一个 turn**——因为本插件的入站 lifecycle 是 `admission:'exclusive'`（durable ingress 路径经 core 的 `bindIngressLifecycleToReplyOptions` 映射；`strategy:'framework'` 路径由插件自带 exclusive）⇒ core 的 `collect` **不跨消息合并**（上游 `docs/concepts/queue.md` §Queue modes：durable ingress 通道的 collect 等价 followup）。
4. ⇒ 队列模式与 steering 的完整叙事（override 怎么落到 session controller、为什么 steer 不可达、`cap`/`drop` 溢出行为、c2c 边界）见 [`session-and-dispatch.md`](session-and-dispatch.md) §「11.x 队列与 steering 语义」——**本节不重复**。

### 边界（别把两层混成一层）

- 插件层的「lane 串行」**只保证插件层的处理顺序**，**不保证「每条消息一个 turn」**——后者取决于 core 的模式与准入身份，也取决于**插件有没有把它合批**（见上 §2）。本插件的群路径恰好三者都成立（override + exclusive + 插件侧合批语义），但这是**三个独立机制**共同的结果。
- **c2c 是反例**：c2c 不走本模块（零改动），也不传 `queueModeOverride` ⇒ 落到 core 默认模式（详见 [`session-and-dispatch.md`](session-and-dispatch.md) §「未覆盖项与边界」）。
- ⚠ **红线**：不得因为「上游默认改了」就删掉群路径的 `queueModeOverride`（理由见 [`session-and-dispatch.md`](session-and-dispatch.md)）。
