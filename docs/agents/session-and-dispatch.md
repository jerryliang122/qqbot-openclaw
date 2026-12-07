# Session key 与 11.x 队列 / steering 语义

> 深度参考文档。涉及 session key 构造、路由回退、指令准入、队列与 steering 时必读。

- **canonical session key 文法（2026-10-22 实测，10.x 硬门槛）**：openclaw 2026.10.x 的 state worker 对 session 写入做 canonical 校验（`validateCanonicalSessionRow`），两条硬性要求：① key 必须满足 `agent:<agentId>:<rest...>` 文法（`parseAgentSessionKey` 非 null，保留字 `global`/`unknown` 除外）——**裸通道前缀 key（如 `qqbot:<account>:<peer>`）直接拒写**；② key 必须等于其全小写折叠形（`normalizeStoreSessionKey`，仅 signal:/matrix: 的 peer id 保留大小写）——**含大写的 key 拒写**。违反即抛 `SessionCanonicalKeyMigrationRequiredError`（提示 "stop the Gateway and run openclaw doctor --fix"），该 session 一切读写瘫痪、dispatch 全部 outcome=error。插件生产路径永远走 `adapters.resolveAgentRoute`（两版都返回 agent: 文法：c2c → `agent:main:main`，群 → `agent:main:qqbot:group:<groupId>`，**且与 9.1 完全一致**——升级不改变 key 形状）；但兜底路由（routing API 探测失败时的安全网）旧版拼 `qqbot:...` 形状，在 10.x 下等于全量静默瘫痪，已改为 `buildFallbackRouteSessionKey`（agent: 文法 + 全小写），由 `tests/fallback-route-key.test.ts` 用**已安装 openclaw 的真实解析/折叠函数**锁定。另注意 `dmScope` 框架默认 `"main"`（两版同）：**所有 c2c 用户共享 `agent:main:main` 一个 session**（与 CLI 主会话同 key）；要多用户隔离需用户配 `session.dmScope: "per-peer"`。

- **session key 的 route 文法是 canonical 之外的第二道门（2026-10-22 评审修复）**：canonical 只保证「key 能被写进 state DB」，**不保证「框架能反解出投递目标」**。框架反解用的是 `parseSessionDeliveryRoute`，文法是 `<channel>[:<accountId>]:<peerKind>:<peerId>`——peer 段之后的所有冒号分段都会被并进 peerId。上一版兜底 `agent:main:qqbot:group:<acct>:<peer>:coalescing` 过了 canonical 校验，却被解析成 peerId = `<acct>:<peer>:coalescing`（accountId 与历史遗留 `:coalescing` 后缀一起混进了 peer 段）→ 框架自发回复（`internal-source-reply`）、投递恢复（`delivery-queue-recovery`）、子代理路由（`sessions-spawn-tool` 直接拿 `route.peerId` 拼 `user:<peerId>`）全部指向不存在的 peer。**框架自己的 key 形状**（`buildAgentPeerSessionKey`）：私聊按 dmScope 分四种（`agent:<id>:main` / `agent:<id>:direct:<peer>` / `agent:<id>:<ch>:direct:<peer>` / `agent:<id>:<ch>:<acct>:direct:<peer>`），群聊按 groupScope 分两种（`agent:<id>:main` / `agent:<id>:<ch>:group:<peer>`）——**群 key 不含 accountId**（框架自身就不按账号隔离群会话，插件的兜底也不该塞）。**修法**：兜底优先用框架原语 `runtime.channel.routing.buildAgentSessionKey`（与 resolveAgentRoute 同源，文法永远跟随上游），框架原语也缺失时才退到本地镜像 `buildFallbackRouteSessionKey`；守卫 `tests/fallback-route-key.test.ts` 用**差分**锁死——本地镜像与框架 `buildAgentPeerSessionKey` 在 dmScope × groupScope 全矩阵上逐字相同，外加 canonical 与 route 两条断言。**教训**：写 session key 不能只过 canonical 校验，要用框架的解析函数反解一遍，确认解出来的 peerId 就是目标 peer。

- **10.5 指令/投递语义实测（2026-10-22，harness 驱动真实 10.5 dist）**（**历史结论**——记录了「为什么当时会那样」，其中「admission ticket 早于 replyResolver」这一条**已被 11.x 语义取代**，见下节）：① 框架命令层对插件形状**完全兼容**——用插件真实 dispatch 形状（`dispatcherOptions.deliver` 返回 void、`replyOptions` 带 turnAdoptionLifecycle/queueModeOverride）驱动 `dispatchReplyWithBufferedBlockDispatcher`：空闲会话 `/status` 正常解释并送达 deliver；**忙碌会话 `/stop` 走 dispatch 层 fast-abort（`tryFastAbortFromMessage`，发生在 admission ticket 之前）4 秒级中止并回 `⚙️ Agent was aborted.`**——若生产上 /stop 停不掉、/status 无回复，先查部署侧（插件版本/网关日志），不要先怀疑框架。② **admission ticket 发生在 replyResolver 之前**（reply-timing 阶段 `wait_admission_ticket` 实测 9.9s @ busy）：忙碌会话里非 abort 类指令（/status /help 等）要等活动 turn 结束才被解释——"群里任务跑着发指令没反应"在 10.5 是预期排队语义，不是丢消息。③ 10.5 命令回复经 `markCommandReplyForDelivery`（`commandReply` + `deliverDespiteSourceReplySuppression` 元数据，全局 Symbol 注册表），deliver 回调无需返回回执（void 即可，与 9.1 一致）。

## 11.x 队列与 steering 语义（2026-11-29 在 openclaw 2026.11.12 上实测）

> 结论层在根 `AGENTS.md` §「Session key 与投递」；本节是叙事层（为什么 + 证据 + 未覆盖项）。

### 上游事实（11.12 文档原文，引用路径可点）

- `docs/concepts/queue.md` §Defaults：未配置时**所有入站通道**用 `mode:"steer"` + `allowCollaborativeSteering:true` + steer/followup/collect 的 500ms 内建防抖 + `cap:20` + `drop:"summarize"`。
- `docs/concepts/queue.md` §Queue modes：`steer` 把消息注入活跃 runtime；`followup` 不 steer、排到当前 run 结束后；`collect` 不 steer、把兼容消息并成**一个** followup turn。
- `docs/concepts/queue.md` §Queue modes 末段：**用 durable ingress admission 的通道（含 Discord / Telegram）保持独立 followup turn**——"`collect` behaves like `followup` there"，且「每个消息独占 exclusive admission lifecycle ⇒ 一个来源不能先于另一个提交组合 turn」。
- `docs/concepts/queue.md` §When `messages.queue.allowCollaborativeSteering:false`：他人的输入**安静排队**成自己的 turn（按他本人身份与当前策略），**不打断当前 turn**，也不发提示；配 `collaborativeSteeringFallback:"reject"` 则直接拒收并提示改用 `/followup`。
- `docs/concepts/queue-steering.md` §Scope / §Burst example：默认 true ⇒ 同会话内**已准入的其他参与者**的消息可以在**原发起人**的身份与已准备权限下加入活跃 turn（原文："Bob can influence actions using permissions Alice has that Bob does not"）；**Discord guild 普通消息是例外**（保持独立 turn）。
- `docs/concepts/queue.md` §Precedence：模式解析顺序 = 会话内 `/queue` 覆盖 > `messages.queue.byChannel.<channel>` > `messages.queue.mode` > 默认 `steer`。

### 本插件的落点（实测，2026-11-29）

实测口径：**真实插件代码 + 已安装的 2026.11.12 产物里的真实函数**（不复制逻辑、不 mock 被测对象）；探针脚本不入库（文档同步 issue 不产生代码 diff），复现步骤见本节末尾。

**① 插件侧：群消息恒定请求 `collect`/`followup`**

`src/dispatch/dispatch.ts:489-494`：

```ts
const groupCfg = isGroup && envelope.groupId
  ? resolveGroupConfigFromAccount(account, envelope.groupId)
  : undefined;
const queueModeOverride = groupCfg
  ? (groupCfg.coalesce.enabled ? 'collect' as const : 'followup' as const)
  : undefined;
```

`resolveGroupConfigFromAccount` 对**任意群**都返回对象（合并 wildcard / 群级 / 账号级默认）⇒ `groupCfg` 恒非空 ⇒ **每条群消息都带 override**；c2c 不带（`groupCfg === undefined`）。

实测（真实 `dispatchToOpenClaw`，捕获交给 core 的 `replyOptions`）：

| 入站 | `replyOptions.queueModeOverride` | `turnAdoptionLifecycle.admission` | `replyOptions.abortSignal` |
|---|---|---|---|
| 群消息（默认 `coalesce.enabled=true`） | `"collect"` | `"exclusive"` | 无 |
| 群消息（`coalesce.enabled=false`） | `"followup"` | `"exclusive"` | 无 |
| 群消息（**持久化入站路径**，走 `ingressLifecycle`） | `"collect"` | `"exclusive"` | 无 |
| c2c 消息 | `undefined`（⇒ 落到 core 默认） | `"exclusive"` | 有（插嘴中止旧 turn） |

**② 准入身份：durable ingress ⇒ exclusive**

core 的 `bindIngressLifecycleToReplyOptions`（`openclaw/plugin-sdk/channel-outbound`）把入站 lifecycle 映射成：

```js
{ turnAdoptionLifecycle: { admission: 'exclusive', onAdopted, onDeferred, onDeferredHeartbeat,
    deferredHeartbeatIntervalMs, onAbandoned, onDropped, abortSignal } }
```

实测确认 `admission === 'exclusive'`（core 源码与实测一致）。非持久化路径由插件自带 `'exclusive'`（`src/dispatch/dispatch.ts:1137`）。⇒ **两条路径的准入身份都是 exclusive** ⇒ core 侧不会把两条不同来源的消息合成同一个 turn。

**③ core 侧：override 一路落到 session controller 的 source policy**

11.12 已安装产物（`dist/get-reply-*.mjs`）里的三段决定性代码：

```js
// prepareReplyRunContext：override 优先于按消息解析出的模式
const M = v?.queueModeOverride ?? perMessageQueueMode;
// 用 inlineMode 解析队列设置 ⇒ 我们的 override 成为生效模式
const t = resolveQueueSettings({ cfg, channel, sessionEntry, inlineMode: M, inlineOptions });
// 生效模式写进 session controller 的 source policy（room_event 强制 followup）
updateSessionControllerSourcePolicy(Se, { ...t, mode: F === 'room_event' ? 'followup' : ... : t.mode });
```

以及 steer 分支的可达条件：

```js
const shouldSteer = !M && ye && !l && resolvedQueue.mode === 'steer';
```

⇒ **mode 为 `collect`/`followup` 时 steer 分支不可达**，消息走 `resolveActiveRunQueueAction` 的队列分支（独立 turn）。

**④ 默认值（11.12 已安装产物 `applyMessageDefaults`）**：缺省时 `messages.queue.allowCollaborativeSteering` 被填 `true`；`mode` 缺省 `steer`（与 `docs/concepts/queue.md` §Defaults 一致）。

### 四问结论（2026-11-29 实测）

| 实测问题 | 结论 | 依据 |
|---|---|---|
| **Q1** 群里有 turn 在跑时，**另一个成员**发消息 ⇒ steer 进活跃 turn 还是排成独立 turn？ | **排成独立 turn（不 steer）** | ①群消息恒带 `queueModeOverride='collect'`（实测）；②core 的 `shouldSteer` 要求 `resolvedQueue.mode==='steer'`（11.12 产物原文）；③durable ingress 的 exclusive admission ⇒ collect 不与其它消息合并 |
| **Q2** 同 turn 内**同一成员**发消息 ⇒ steer 还是排队？ | **同 Q1：独立 turn（不 steer）** | 同上；插件侧同群同人的消息走**同一条 lane**（lane 按群不按人），不会因为发件人相同而获得 steer 待遇 |

⚠️ **「独立 turn」不是「逐条消息一一对应」，有三条限定**：

1. **abort 类命令不排队**：只有**非 abort 类**的消息/命令会排队等独立 turn。`/stop` 等控制命令是**旁路项**（`isBypassGroupItem`，`src/features/group-inbound-shared.ts`——历史上在 group-merge.ts，该路径已按 #153 删除）⇒ 不参与合批、**不排队**，走框架 dispatch 层的 fast-abort **立即**处理（历史实测：忙碌会话下 `/stop` 秒级中止活动 turn）。所以「群里任务跑着发消息没反应」不适用于 `/stop`。
2. **插件侧被合批的多条消息共享同一个 turn**：合批是**插件侧**行为（`src/features/ingress-batcher.ts` 的 `dispatchClaimedGroupEvent` 一次 `dispatchToOpenClaw` 派发整批）⇒ 同批的多条消息在 core 侧是**一个** turn，不是多个独立 turn。详见 [`durable-group-ingress.md`](durable-group-ingress.md)。
3. **core 队列有上限，溢出会被摘要**：11.12 默认 `cap:20` + `drop:'summarize'` ⇒ 同一会话排队超过 20 条时，**最旧的条目被摘要汇总**（每个被摘要的条目保留自己的发送者与会话上下文），不是逐条独立处理 ⇒ 「每条消息都有独立回应」这个保证在队列溢出时不成立。
| **Q3** 插件层持久化队列的**到达序**是否仍成立（第二条是否被塞进第一轮）？ | **成立**——第二条不会被塞进第一轮 | 插件层：lane 按群不按人 + 排序权威 = 本地到达时刻 `receivedAtMs` + lane 串行（守卫 `tests/ingress-queue.test.ts`、`tests/ingress-batch.test.ts`）；core 层：即便第二条已 dispatch，mode=`collect` + exclusive admission ⇒ core 不与上一轮合并成同一 turn |
| **Q4** `messages.queue.allowCollaborativeSteering:false` 下行为是否回到「安静排队」？ | **对 QQ 群路径无行为差异**（本来就不 steer） | 该开关只在 **steer 尝试**里被读（`docs/concepts/queue-steering.md` §Scope）；群路径 mode≠steer ⇒ 开关不可达。它只影响 **mode=steer** 的路径——本插件的 **c2c**（不传 override ⇒ 落到 core 默认 steer） |

### 未覆盖项与边界（必须一起读）

- **c2c 的跨用户协作 steering 本次没有端到端实测**。c2c 不传 override ⇒ 落到 core 默认 `mode='steer'`；而**所有 c2c 用户默认共享 `agent:main:main` 一个 session** ⇒ 原则上**用户 B 的私聊消息可以插进用户 A 正在跑的 turn**（执行身份与权限仍属 A，B 只是作者）。插件的 c2c lifecycle 是 `exclusive` 准入 + `abortSignal`（新消息中止旧 turn 的插嘴语义），但**这与 core 的 steer 路径谁先落地，本次未在真实 QQ + 真实模型上验证**。
  - 需要绝对隔离的用户：**配 `session.dmScope:'per-peer'`**（按用户隔离会话，从根上断掉共享 session）。
  - 退而求其次才用 **`messages.queue.allowCollaborativeSteering:false`**——它**只阻止协作式 steering，不改变会话隔离**：c2c 默认共享 `agent:main:main` 一个 session ⇒ **A 的对话上下文对 B 仍然可见**（B 的 turn 读的是同一份共享历史）。它保证的是「B 的消息不会插进 A 正在跑的 turn」，**不是**「B 看不到 A 说过什么」。
  - ⚠️ 且该开关有前提：若同时配了 **`messages.queue.collaborativeSteeringFallback:'reject'`**，他人的消息会被**直接拒收**（不是安静排队成独立 turn）⇒ 发送方收不到任何回复、只收到一条拒收提示 ⇒ **该组合下不要用这个出口**；要「安静排队」就得让 fallback 保持可排队（默认）。
- **本次不是端到端实测**：证据是**契约级 + 决策链级**（真实插件代码产出的 `replyOptions` + 已安装 11.12 产物里真实的队列解析/steer 门函数）。**真实 QQ 群的四问端到端复现步骤**（需 QQ 凭据 + 真实模型 + 两名群成员）见下。

### 端到端复现步骤（供主人在真实环境确认）

1. openclaw 升到 `>=2026.11.12`，装本插件；`messages.queue` 显式配成 `mode:'steer'` + `allowCollaborativeSteering:true`（= 11.12 默认）。
2. 群 A 里 @ bot 提一个耗时任务，让 turn 跑起来（该群保持默认的 `user_request` 模式；**不要用 room_event 群**——那里未 @ 的消息只作被动上下文，不会被单独回应）。
3. 群成员 B **明确 @ bot** 发一条消息 ⇒ 预期：**不插入当前 turn**，等当前 turn 结束后作为**独立 turn** 处理（B 的发言被单独回应）。
   - ⚠️ B **必须 @ bot**：默认 `requireMention=true`，未 @ 的消息在**提及门控**处就被拦下，压根进不了队列 ⇒ 不 @ 就测不出排队语义。
4. 再加 `messages.queue.allowCollaborativeSteering:false` 复跑 ⇒ 预期：**群路径行为不变**（证明群路径与该开关无关）。
5. 私聊场景：A 的长任务运行中，B 私聊 bot ⇒ **本次未验证**——观察 B 是否插进 A 的 turn；若插进去且需要隔离，按上面的 `dmScope`（隔离会话，**首选**）/ `allowCollaborativeSteering`（仅阻止插话，**不隔离历史**）处置。

### 证据位置（钉版 2026.11.12 固定；core 侧 chunk 文件名随版本变）

- 插件侧：`src/dispatch/dispatch.ts:489-494`（override 计算）、`src/dispatch/dispatch.ts:1137-1180`（c2c/群 lifecycle：`admission:'exclusive'`、`interruptible`、abortSignal）。
- core 侧（已安装产物 `node_modules/openclaw/dist/`）：`get-reply-*.mjs`（`queueModeOverride → inlineMode → resolveQueueSettings → updateSessionControllerSourcePolicy`、`shouldSteer` 条件）、`channel-outbound-*.mjs`（`bindIngressLifecycleToReplyOptions` ⇒ `admission:'exclusive'`）、`agent-runner-run-*.mjs`（steer 分支入口与队列分支）。
- 上游文档：`node_modules/openclaw/docs/concepts/queue.md`、`node_modules/openclaw/docs/concepts/queue-steering.md`。
