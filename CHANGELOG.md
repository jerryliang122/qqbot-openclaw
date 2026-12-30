# 更新日志 (Changelog)

本项目（GitHub 仓库 `jerryliang122/qqbot-openclaw`，npm 包 `@jerryliang122/openclaw-qqbot`）自 **v1.0.0** 起按自己的发版机制独立发版，版本号与上游旧版本（`tencent-connect/openclaw-qqbot` 2.x）**完全脱钩**：1.0.0 是本仓库独立维护后的第一个正式版本，其内容 = 上游 2.1.0 基础上的大量功能重构 + v1.0.0 的全面兼容性清理。

- 发版流程：推送 `v*` tag → GitHub Actions 自动校验版本一致性、跑全量检查、构建产物 → **自动发布 npm**（`@jerryliang122/openclaw-qqbot`，OIDC Trusted Publishing 免 token）→ 创建 GitHub Release 并附 `npm pack` 产物
- 版本规则：语义化版本（SemVer）。Major 位变更意味着存在 Breaking Change（配置格式 / 运行要求 / 公开 API）
- 运行要求：**OpenClaw >= 2026.12.22**（peer 依赖硬性要求，见 package.json）

---

## [10.1.0] - 2026-12-30

### 变更

- **`ask_user` 重构为 c2c only：群聊 legacy ask_user 路径整体移除**。群聊没有 `ask_user` 工具（框架按会话面授予工具），不为群聊维护 ask_user 路径。移除的机制：群聊多题「一次发全部题卡」的发卡分支、多题「确认卡」（`✅ 提交` / `✏️ 改一改` 指令按钮代发 keyed 文本）、`recordMultiQuestionTap` 等群聊点选缓冲路径、群入站的「multi pending 在场 ⇒ 合批旁路」分支、多题 pending 的 `legacy`/`sequential` 形态字段（只保留 c2c sequential）。群聊异常收到 askUser payload 时按普通 payload 走原投递路径（不建 pending、不渲染题卡）；群聊其他功能（入站队列、合批、派发、取消、命令）不受影响。
- **群聊工具策略显式 `deny: ['ask_user']`**：`agentPrompt.questionInputMode: 'buttons'` 是**频道级**声明（core 的 `resolveConversationQuestionInputMode` 不区分群聊/私聊），单靠它无法保证群聊没有 `ask_user`。现在 `resolveGroupToolPolicyConfig` 对**所有**群聊工具策略（`restricted` / `full` / 显式 `groups.<id>.tools`）都补 `deny: ['ask_user']`（deny 优先于 allow；`full` 仅 deny ask_user、不收紧其它工具），群聊真正拿不到 `ask_user` 工具。

### 重构

- **single + multi 的 ask_user pending 生命周期统一**：原先单题与多题各自维护一套 pending store（4 个 Map、各自 TTL / 提交锁 / 清理逻辑），现收敛为 `src/features/question-pending.ts` 的一个统一 store——一个 `PendingAsk` 判别联合（`kind: 'single' | 'multi'`）+ 三张共享索引（`pendingAskQuestions` / `pendingAskByConversation` / `pendingAskBySession`），所有退出路径（resolve / retire / TTL 清理 / cleanup timer）统一走内部 `dropPending`（清 entry、清两条索引、clearTimeout）。
  - **接入框架终态回调**：题卡投递成功后向 `questionGatewayRuntime.registerChannelDelivery` 登记 `finalize` 回调，框架在 `answered` / `expired` / `cancelled` 时主动通知，插件立刻清 / 终结 pending——默认 15min、模型指定最长 60min 的题都由框架精确触发，不再靠猜 `timeoutSeconds`。若终态为 `Expired` 且 pending 尚未被作答清理（用户未提交答案），通过原题卡被动锚点发一条提醒「询问已过期，无需继续作答。」（锚点不可用降级主动；不声称已执行推荐项，超时框架只返回 `no_answer`）；`Answered` 或 `Cancelled` 不误发。登记抛错只告警；SDK 静默跳过登记无法检测，由 60min TTL 兜底；日志只记状态分类（不落可能含答案选项的原始 `statusLine`）。
  - **TTL 统一为 60min（降级为兜底）**：框架 `ask_user` timeoutSeconds 可由模型指定、clamp 上限 3600s，投递 payload 拿不到 `timeoutSeconds`/`expiresAtMs`；若终态回调被 SDK 静默跳过或注册失败（跨进程 / 运行时缺失）按框架最长等待 3600s 兜底——框架计时从 `question.request` 开始、插件 pending 从题卡投递才登记（起点更晚），60min 兜底恒不短于框架剩余生命周期，且超过框架最长等待后必定放行普通文本（多题此前 25min，`timeoutSeconds > 15min` 的题会被提前清掉 pending，同类 bug 随本次统一修复）。
  - **提交锁统一**：single/multi 都用同一对 `mark*QuestionSubmitting` / `mark*ResolveFailed`（此前多题叫 `resolving`、单题叫 `submitting`，语义相同、命名分叉）。
  - **索引清理收口**：`markMultiQuestionResolved` / `retirePendingMultiQuestion` 现在同样清掉 conversation 与 session 两条索引（此前 `markMultiQuestionResolved` 漏清 session 索引）；多题终态后条目保留到 TTL ⇒ 旧卡片点选按 terminal 静默忽略（而不是 unknown）。统一 conversation 索引 ⇒ **一个 QQ c2c 会话同一时刻只有一单 pending，single/multi 互顶**（后登记的退役先登记的；含同一会话切换 OpenClaw session 的情况——这是会话级有意取舍，旧单只能等框架超时 / 按钮路径仍可回答，避免两单 pending 争抢入站文本）。
  - **sharedState key 统一改名**：旧 5 个 key（`pendingMultiQuestions` / `pendingByConversation` / `pendingSingleQuestions` / `pendingSingleByConversation` / `pendingAskUserBySession`）收敛为 `pendingAskQuestions` / `pendingAskByConversation` / `pendingAskBySession`；同进程混跑新旧两个插件版本的升级窗口内两组 key 不互通（旧进程 pending 新版本查不到），升级后重启即可。
  - **模块拆分**：`question-helpers.ts` 删除，职责拆到 `question-payload.ts`（payload 判定 / 按钮回调解析 / gateway runtime / 单题回退键盘）、`question-pending.ts`（统一 pending store）、`question-sequential.ts`（多题顺序状态机与 keyed 文本纯函数）、`question-inbound.ts`（c2c 入队口的文本作答拦截 planner，多题优先 `??` 单题；`inbound-debounce.ts` 保持「单一 `await textCapture.capture()` 早退分支」——`tests/c2c-arrival-order.test.ts` 的源码级守卫不变）。
  - 守卫同步：`tests/question-pending-shared.test.ts`（新 3 key + 双实例 + 索引清理回归）、`tests/shared-module-state.test.ts`（key 清单）、`tests/ask-user-passive-anchor.test.ts`（框架终态 `Expired` / `Cancelled` / `Answered` 回调清理、Expired 未作答提醒与已作答不提醒、登记失败 / SDK 静默跳过 TTL 兜底与 60min 后文本放行、发送失败不误登记）、`tests/ask-user-multi-sequential.test.ts`（新增「多题默认 TTL 覆盖框架上限：25min / 59min 仍可用、60min 后过期」回归）；所有红线断言（不代替用户作答、不合成入站、提交只走官方认领通道、归属校验、日志脱敏、唯一 await 守卫）逐条保留、未弱化。

### 修复

- **单题 `ask_user` 的纯文本作答改为插件直提（仅私聊）**。此前用户不点按钮、直接回复文本时，插件只做防抖旁路并原样转发框架，答案认领完全依赖框架入站认领——该链路有多个会**静默失败**的闸门（requester principal / tool-authority 指纹不匹配、`messageInjectionDisposition`、无挂起记录等），一旦不满足，答案被排队到挂起的 `ask_user` run 之后 ⇒ 问题一直挂到超时（默认 15min）且用户收不到任何反馈。现在与多题同款走框架官方认领通道 `claimPendingAgentQuestionAnswer({ sessionKey, text })`（`question-submit.ts` 的别名 `submitQuestionAnswerText`）：插件只**搬运**用户真实输入（**原样**，不压平、不改写），不合成入站消息、不代替用户作答。
  - **接管条件**：私聊、文本非空、无附件、非斜杠命令（斜杠仍是逃生通道）、该会话有 pending 单题且登记了 `sessionKey`（`deliverAskUser` 现把当轮 `route.sessionKey` 一并登记）；多题 pending 在场时多题拦截层优先。**群聊不登记、不接管，行为不变。**
  - **结果语义**：`submitted` ⇒ 清 pending、不回执（助手自己续跑）；`invalid` ⇒ 回执「答案没被接受，请按题目要求重新作答」+ pending 保持武装、不转发；提交进行中 ⇒ 消费 + 回执「正在提交答案，请稍候」、**绝不转发**（转发会排进挂起 run 的 followup 队列，重新制造死锁）；**认领超时（结果未知）⇒ 不转发**（`withTimeout` 只结束本地等待，底层 claim 仍可能成功，回落转发会让同一答案被处理两次）+ 回执「答案提交超时，未确认是否送达——请稍后重试一次」+ 保持 pending 武装；`already-resolved` / `error` / `unsupported` / 意外异常 ⇒ 释放锁并回落原路径转发，**不吞消息**。
  - **会话归属**（PR #285 评审）：框架不变量「一个 sessionKey 同时只挂一道题」（`registerPendingAgentQuestion` 同 session 已有挂起记录会抛），而单题 pending 的 TTL 按框架上限兜底、仍可能比框架侧题目生命周期长 ⇒ 新增 session 级归属索引 `pendingAskUserBySession`（single / multi 共用）——任何 ask_user 在某 session 登记时先**退役**同 session 下的其它 pending，捕获前再校验索引仍指向自己。评审阶段曾加 900s 直提资格窗口，因 ask_user 超时可由模型指定（30–3600s）、窗口会把长超时题打回「卡在 ask」，已撤除。
  - **pending TTL 按框架上限兜底**（PR #286 评审）：投递接口拿不到 `timeoutSeconds`（`channelData.askUser` 只有 `questionId` / `optionValues`，`questionGatewayRuntime` 亦无状态查询），单题 pending TTL 无法按框架实际到期时间设置，故按**框架允许的最长 ask_user 超时 3600s（60min）**兜底，恒不短于框架侧题目生命周期——否则 `timeoutSeconds = 3600` 的题会在框架仍等答案时被插件提前清掉 pending，用户回复重新走普通入站路径、无反馈地卡在 ask。框架侧题目到期（挂起记录已移除）后，插件直提拿到 `false` ⇒ 归类 `already-resolved` ⇒ 释放锁并**回落原路径转发（不吞消息）**；插件侧 TTL 到期后不再接管、照旧转发。
  - **锁与日志顺序**：in-flight 锁在同步段、任何 await 之前取，且**先于归属判定**（in-flight 期间一律消费不转发）；提交窗口内的意外抛错也必须释放锁（否则该会话后续文本会被「正在提交」吞到 TTL）；提交器日志全部走 `safeLog`（**claim 返回 true ⇒ 必然 `submitted`**，logger 抛错不得改变提交结果、不得引发重复转发）；各分支一律「先副作用、后日志」。
  - **提交文本原样**：判空用 `trim()`，提交值用**原文**（含首尾空白，不 trim / 不压平 / 不改写）。
  - **已知后果**：直提不经入站路径 ⇒ 用户那条答案不作为 user turn 落进会话历史（模型仍通过 `ask_user` 的 tool result 拿到答案），与多题同款。
  - 守卫：`tests/ask-user-single-text.test.ts`（25 例：登记形状 / 提交锁 / 直提成功 / 无 sessionKey、斜杠、附件、多题在场不接管 / `invalid`、回落、提交中、意外抛错语义 / 同 session 新题顶掉旧单题（同用户与多题两种）/ 认领超时不重复处理 / 成功日志抛错仍 `submitted` / 首尾空白逐字保留 / 答案来源口径 / 默认 TTL 覆盖框架上限（35min 直提、59min 直提、60min 后不接管照旧转发）/ 红线守卫）。

---

## [10.0.1] - 2026-12-29

### 修复

- 网关就绪时，QQ 托管私聊指令面板常规同步 `/sessions` 和 `/switch`。同一机器人共用全局私聊面板。执行时仍校验命令权限，未开启 `sessionSwitching.enabled` 时提示功能未开启。群聊和手建面板保持不变。
- `commandPanel: false` 仍会停止同步并保留线上面板。升级后请重启对应账号的网关。

---

## [10.0.0] - 2026-12-29

升级插件前，请先将 OpenClaw 升至 **2026.12.22 或更高版本**。

### 新增

- 将 `channels.qqbot.sessionSwitching.enabled` 设为 `true` 并重启账号网关后，获授权的用户可用 `/sessions` 分页查看新建的独立会话，用按钮或 `/switch 编号` 切回，用 `/switch default` 回到默认路由。该功能默认关闭，群聊不变。
- 旧版绑定仍有效。旧会话缺少可验证的归属信息，切走后无法通过列表切回。

### 破坏性变更

- OpenClaw 最低运行版本及开发依赖从 `2026.12.10` 升至 `2026.12.22`。安装前请先升级宿主。中断请使用 `/stop`，裸词 `stop`、`停止`、`halt` 等不再触发待处理消息取消。

---

## [9.7.0] - 2026-12-27

### 新增

- QQ 私聊支持通过 OpenClaw message 的 unsend 或 delete 撤回机器人消息。可引用消息或指定最近的回复。仅识别当前进程记录的本私聊发送回执（最多保留 30 分钟，全局 2000 条），实际撤回时限由 QQ 决定。群聊不开放撤回。

---

## [9.6.0] - 2026-12-27

### 新增

- 私聊文本和 Markdown 支持原生建议回复（`suggest_prompt`），最多 3 条、每条最多 20 字。超限、混有其他按钮或没有正文时沿用独立卡片。

### 修复

- OpenClaw 按账号配置提供按钮使用提示，明确建议回复仅限私聊。原生建议按普通私聊消息接收，独立卡片保留原有回调机制。

---

## [9.5.2] - 2026-12-25

### 修复

- 修复 QQ 私聊中建议回复按钮影响正文排版的问题。先发送正文，再单独发送建议回复卡片，点击后仍将原选项文字传回当前会话。

---

## [9.5.1] - 2026-12-24

### 修复

- 修复升级到 OpenClaw 2026.12.19 后，QQ 消息可能因 `runtime is no longer active` 而无法处理的问题。每个账号优先使用启动任务提供的入站接口，沿用原有的会话路由，无需修改配置。[问题反馈 #12](https://github.com/jerryliang122/openclaw-qqbot/issues/12)

---

## [9.5.0] - 2026-12-22

- 新增可选的私聊独立会话开关 `sessionSwitching.enabled`。启用后，获授权的 `/new` 切换至独立会话，`/reset` 保持原地重置。默认关闭。

---

## [9.4.2] - 2026-12-22

- 修复 OpenClaw 主动发送附件时 QQ 可能只显示文件的问题。媒体发送成功后单独发送非空正文，正文失败时保留媒体回执，避免重发附件。

---

## [9.4.1] - 2026-12-22

- 修复私聊中连续发送文件或图片和文字时，合并消息可能触发 `GatewayDrainingError` 的问题。保留默认 3 秒防抖窗口和最后一条消息的回复锚点。（#269）
- 恢复 QQ 单聊和群聊指令面板自动同步。账号连接就绪后默认同步 OpenClaw 常用命令，保留手建面板和自定义菜单。各账号可设置 `commandPanel: false` 停止同步。命令执行权限保持不变。（#270）

---

## [9.4.0] - 2026-12-21

> **升级前请检查群聊权限**。仅允许机器人加入某个群，群成员仍无法执行命令。请在 `commands.allowFrom.qqbot` 中填写获授权成员的 OpenID，或按下文配置 owner 权限。

修复群聊中断后队列可能卡住的问题。授权用户发送 `/stop` 后，即使核心直接回复，后续消息也能继续处理。

### 群聊命令授权改为按发送者严格 fail-closed（#263 任务 A）

- **群准入与命令授权分开**：群准入按**群 openid**（`groupAllowFrom`），只说明「这个群能接入 bot」；群里某个成员能不能执行 `/…` 命令按**发送者**判定。此前两者混同——准入群里的任意成员都能执行命令、能触发取消。
- **群聊没有发送者级名单 ⇒ 谁都不能执行命令**：未配置 `commands.allowFrom.qqbot`、`commands.allowFrom["*"]` 和 `commands.ownerAllowFrom` 时一律拒绝（不再吃框架「准入即放行」的默认分支）；私聊在未配置 `commands.allowFrom` 时行为不变，配置后私聊同样按名单裁决。名单与 owner 的裁决交给 OpenClaw 官方机制：全局 `commands.allowFrom` 优先于 `commands.ownerAllowFrom`，显式空名单即拒绝，通配 `*` 放行，配置形态非法（如 `commands.allowFrom` 写成数组）一律拒绝。
- **迁移说明**：升级后群聊命令默认被拒，需要显式配置允许执行命令的成员 OpenID（群消息发言人标签 `[角色] 昵称（openid）：` 里的 openid），例如 `commands.allowFrom.qqbot: ["MEMBER_OPENID"]`；或用 `commands.ownerAllowFrom` 只放行 owner。
- **`commands.text=false` 不再丢弃文本命令**：OpenClaw 在没有原生命令的渠道上照常解析 `/…`（官方语义，见 `docs/tools/slash-commands.md`）。插件改为把已知/未知命令一律交由框架按自身规则解析，保留框架原有的拒绝或静默行为，不追加固定提示。
- **命令正文与核心同源**：`CommandBody` / `textForCommands` 改用规范化正文（只剥离**前导**的本机器人提及，参数内部的提及与空白原样保留），核心不再按平台原文二次探测命令。
- 新的命令入站契约（`src/features/command-intake.ts`）冻结给后续任务：作用域（会话类型 / 账号 / 发送者 / 群）、本地到达序、文本来源（区分交互答案）、中断意图与取消能力（群聊取消能力由队列路径注入）。
- **取消能力可注入**：`cancellationCapability` 入参（同步判定与异步授权入口均可）让任务 C 传入真实渠道取消能力，不需要改契约；缺省按渠道（群聊 `supported=false` / `group-unsupported`，私聊 `true`）。`eligible` / `cancellable` 的语义恒为「来源可信 ∧ 已授权 ∧ 能力支持」，不再叠加会话类型门。
- **`order.receivedAtMs` 改取本地到达戳**：命令判定入口缺省读 `captureLocalArrivalMs(ctx)`（优先 SDK `ctx.receivedAt`），`order` 反映**到达先后**而非判定先后——同一防抖窗内逆序判定不再与 pending 项的到达戳错序。
- **单题 ask_user 答案不再当作可信中断**：pending 单题在场时，非命令候选的答案文本判定记 `interaction-answer`（对齐顺序题）——答案里的 `stop` 不再产生可信中断意图，消除误取消面；命令候选仍是命令（答题期间 `/new` 照常可用）。

### 私聊：防抖窗内中断取消待提交消息（#263 任务 B）

- 私聊防抖窗（`inboundDebounce`）内收到**授权中断**（`stop` / `停止` / …）⇒ 只撤下中断到达之前尚未提交的普通消息；中断请求本身与其后的消息照常提交。`A、B、stop、C` ⇒ 提交 `[stop, C]`。
- **逐项**取消而非整键取消：斜杠命令、ask_user 交互答案、中断请求本身独立提交、永不误删；SDK `cancelKey` 会把同键命令与中断之后刚到的消息一起丢掉，故不采用。被取消项的等待者立即释放（不悬挂、不伪造回执）。
- 授权走统一契约（`resolveCommandAuthorizationAsync`）；未授权 / 授权异常 / 授权超时（默认 5s 上限）⇒ fail-closed，一条不删、照常派发。台账按「账号+发送者」分键，跨账号、跨发送者互不影响。

### 群聊：命令作批次分界 + 入队后授权的中断取消（#263 任务 C）

- 斜杠命令、控制命令、keyed 答案、独立语音（旁路行）与**潜在中断请求**（`abortPending`，入队时经统一契约同步判定冻结进载荷）都是**批次分界**：合批扫描遇到即停止收集，禁止后续消息跨越命令 / 中断合并进此前批次；中断作队首时单独成轮。
- 中断取消改为**入队后授权**：enqueue 热路径保持零 await、零动态 import；入队成功后 fire-and-forget 调度——按「账号+群」举授权闸门（授权等待期间同群派发暂缓、其他群不受阻），有界超时授权（2s）。超时 / 异常 ⇒ fail-closed：一行不删、闸门释放、队列继续；超时后迟到的授权结果只记日志、无副作用。
- 取消范围严格限定：同账号 ∧ 同群 ∧ **同发送者** ∧ 本地到达早于中断 ∧ 尚未提交的普通消息。四态结算：pending 行官方 `delete(id)` 直删；本进程已领取未派发的队首由 SDK drain 完成，避免提前删除后同群 `/stop` 无法出队，额外行由组批器用各自的 claim token 结算；提交中与框架已接管**不可取消**。
- **已知限制（如实保留，宁迟发不误删）**：跨进程已领取的行不可撤销（取消台账是进程内的，他进程 claim 不可见 ⇒ 行按原批次重派）；deferred lane 抢占窗口无唤醒 / 抢占原语可拦（上游能力缺口，复现窗口 = 台账写出与派发过滤点之间）；与中断同毫秒到达的行保守保留；pending 直删失败的行保留交下一轮。`cancelled` 只反映真实已结算，台账行单列（上界）。

### 文档与端到端验收（#263 任务 D）

- README（双语）新增「中断与消息取消」章节：明确区分**插件取消等待消息**（尚未提交的待提交普通消息）与**核心停止运行任务**（已在运行 turn 的停止语义归核心），并给出私聊 / 群聊中断的行为说明、四态结算表、上述已知限制与授权要求（群聊需发送者级授权，未配置时仅 owner；未授权一律不取消）。
- QQ 指令面板评估结论（本版不实现）：OpenClaw 指令面板默认关闭、每面板最多 20 项、完整列表走框架帮助（`/help`、`/commands`）；恢复同步涉及远端配置所有权，在核心给出所有权边界前不纳入本版。
- 新增端到端集成回归 `tests/integration-e2e-263.test.ts`（13 项，行为断言、无静态源码匹配）：私聊 / 群聊普通命令保序、未知命令转交不被拦截、`/new` `/reset` `/reset soft` 不清积压不改会话键、私聊与群聊中断贯穿（提交集合与次数、无「先执行后取消」）、未授权 / 配置非法 fail-closed、回复侧六类命令逐字转交。核心回复内容需真机 Gateway 验证，未在本版覆盖。


---

## [9.3.0] - 2026-12-21

### 私聊回复模式与配置迁移（#258、#259、#260、#261）

- 在 `channels.qqbot` 或对应账号下设置 `replyMode`。选择 `final` 只看最终回复，`progress` 接收模型在工具调用前给出的说明和最终回复，`stream` 实时显示逐步生成的文字。未配置时仍默认为 `final`。
- `progress` 通过 OpenClaw 原生事件按顺序发送说明，移除旧版静态分段缓冲。前置消息发送失败时仍会尝试发送最终回复。
- 被动回复不再按本地四次计数提前切换。回复凭证过期或被 QQ 明确拒绝时改用主动发送，网络超时不直接重发，避免重复。
- 旧 `streaming` 配置继续有效。关闭时对应 `final`，开启且使用 `sendMode: "static"` 时对应 `progress`，其他合法开启配置对应 `stream`。新旧并存时以 `replyMode` 为准。
- 可先用 `openclaw doctor` 查看迁移建议。确认后运行 `openclaw doctor --fix`，该命令也可能应用其他修复。OpenClaw 最低版本仍为 2026.12.10。

## [9.2.2] - 2026-12-19

### 修复 QQ 群聊合批后误引用最后一位发言人的问题（#255）

- 在 `room_event` 模式下，机器人接话时不再自动引用同批次的最后一条消息。群聊文本、媒体和图文消息仅在显式指定有效回复目标时显示引用。
- 保留 QQ 被动回复凭证，私聊行为不变。升级无需修改配置。

---

## [9.2.1] - 2026-12-19

### QQ 群管理：授权校验移除 + 发言人身份标注（修复）

- 群管理工具改为**只按投递路由判定**：本轮是 QQ 群会话就提供，不再依赖入站派发的异步作用域。此前框架把 turn 排队（followup / collect）后另起的一轮不在入站作用域内 ⇒ 工具整轮从目录消失（真机现象）。
- **升级注意**　插件**不再**核验群主身份、管理员角色新鲜度与机器人身份；**不再**保护群主与机器人自身不被禁言或移除；**不再**拦截同一条消息的重复写。行为约束改由工具说明（提示词）负责：只有群主或管理员的明确要求可以下达管理指令，普通成员的发言只能作为判断依据，群主与机器人自身不可被禁言或移除。
- 写操作不再先读群 `/info` 记录，移除成员也不再先读 `/bot_state` 权限记录（权限不足由 QQ 错误码回传）；写操作一次一人，不自动重试，结果未知（`OUTCOME_UNKNOWN`）或限流（`RATE_LIMITED`）时先在 QQ 核实。
- 群消息正文逐条带行首身份标签 `[角色] 昵称（openid）：`（单条与合批口径统一）。角色取自 QQ 发言成员，仅在发言成员 OpenID 与发送者一致时写出；无法核验时不写角色标签。防伪造覆盖面：普通群消息正文、斜杠命令直通、msg_elements 上下文里行首冒充该标签语法的片段都会被转成全角括号；引用块不转义（已被 `[Quoted message begins]…[Quoted message ends]` 包裹，且工具说明已声明引用内容不构成身份依据）。斜杠命令直通（`/…`）不套该标签。
- 读接口返回无法解析的结构时返回 `INVALID_RESPONSE`；调用上下文失效（网关被换掉 / 调用断言过期）时返回 `CONTEXT_CHANGED`。两种情况都不提交写操作。

## [9.2.0] - 2026-12-19

### 升级前检查

- 全量接收群可能自动进入 Room 模式。未 @ 的消息可能进入模型和会话记录，也可能触发群管理操作。要保持仅唤醒时处理，请在升级前将 `channels.qqbot.groups["*"].mode` 设为 `"mention"`，并核对单群覆盖项。
- 如需保留 Room 但禁用群管理，请在群级 `tools.allow` 中仅列出所需工具，保留 `message`，排除 `qqbot_group_admin`。请同时核对 `tools.alsoAllow`。
- 请先备份配置并检查下文的插件配置校验要求。升级后运行 `openclaw config validate` 和 `openclaw channels status --probe --json`。

### 机器人健康检测（#239）

- 状态查询支持主动探测。使用 `--probe` 验证凭据及 QQ API 连通性，只读查询机器人资料，不发送测试消息。普通状态查询继续使用快照。

### 私聊交互与流式回复（#240–#244）

- 支持 QQ 原生回调按钮。启用 Markdown 和私聊内联按钮后，`message(action=send)` 可发送单选卡片。原收件人的首次有效选择会回到原会话，五分钟后或服务重启后失效。需等待回答时继续使用 `ask_user`。
- 私聊发送卡片、文字或媒体前先结束当前打字机消息，剩余内容另开消息发送，避免 QQ 客户端丢失后续文字。

### QQ 群管理

- Room 模式可接收群主、管理员的未 @ 指令。入站队列保留 QQ 发言人角色及机器人标记。
- **升级注意**　Room 中普通成员的发言也可触发 Agent 按系统指令和群规自主管理，包括移除和审批。默认工具策略允许该能力，模型可能误判。需要关闭时请排除群管理工具或切换到 mention 模式。
- 默认群工具策略加入 `qqbot_group_admin`，沿用现有工具过滤。支持查询权限、群资料、公告、禁言和入群申请，以及单人禁言、解除禁言、移除和入群审批。
- 群管理工具仅向符合条件的 QQ 群会话提供，私聊不可见。区分应用权限、机器人身份和移除成员白名单错误。管理操作核验发言人和机器人权限，收到 `GROUP_BOT_PERMISSION_CHANGE` 时取消该群尚未提交的校验。无需新增配置。

### 群聊自动识别（#105）

- **升级注意**　没有显式响应策略的全量接收群默认启用房间事件，未 @ 消息可能进入模型和会话记录，增加调用量。要维持仅唤醒时处理，请在升级前设置 `groups["*"].mode` 为 `"mention"`。已有手动模式和旧门控继续生效。
- 新增 `mode: "auto"`。根据 QQ 接收范围按群选择响应模式，收到范围变更事件或重连后重新查询。未知范围和查询失败按唤醒模式处理。

### QQ API 错误处理

- QQ 明确拒绝时停止框架重投。被动文本仅在凭据过期或服务端业务错误且可复用原消息 ID 和序号时，退避后重试一次。键盘格式错误仍可改发纯文本。
- 发送时确认关系失效后，清理该账号和应用下的私聊或群通讯录记录。群成员随群清理。当前进程暂停向失效目标发送，收到新的有效入站消息后恢复。

### 配置校验（#202）

- 升级前请检查 `plugins.entries.qqbot.config`。此处现在只允许空对象，也可省略。若有误填的凭据，请先核对 `channels.qqbot` 或 `channels.qqbot.accounts.<账号名>` 下的配置，补齐缺失的凭据，再移除插件级 `config`，保留同级的 `enabled` 等设置。升级后运行 `openclaw config validate` 检查配置。

### 通讯录与名称解析

- 群名后台查询（#232）和本地通讯录（#233）：按账号与 AppID 隔离，记录已准入的私聊联系人、群及实际发言成员。手动群名优先，自动群名缓存 24 小时。每个文件最多 5,000 条，读写时清理 30 天未交互记录。
- 原生 Directory（#234）与名称解析（#235）：支持查询、按唯一完整名称定位目标，群成员记录不作为私聊地址。发送敏感信息前请核对 OpenID。
- 群聊请求内按账号、AppID 与群 OpenID 限制目录和名称解析。跨插件实例共享请求上下文。过滤外部名称中的角色标签、控制字符和双向文本控制符，防止昵称闭合消息中的发言人标签。无效的新私聊昵称会清除旧名称匹配。

## [9.1.0] - 2026-12-17

### 变更

- **runtime 能力探测精简 + 删除零引用符号**：`src/adapter/resolve.ts` 的 `resolveRuntimeAdapters` 此前用「多路径 probe」（`probeFunction` 沿候选路径逐段查找 API）逐个能力探测，代码量大且易随框架调整漂移。现在改为按**已知路径直接绑定**（`bindMethod`），一次绑定即拿到 `this` 上下文正确的方法；可选能力的诊断从「每次解析都打 info」改为 **debug**，且**只在首次解析 / runtime 被替换时输出**。方法绑定语义、请求追踪与公开导出面**逐字不变**。
  - **删除 `src/adapter/contract.ts` 及其 `verifyRuntimeContract`（注册期 fail-fast 移除）**：⚠️ 这里要说准——被删的 `REQUIRED` 探针列表**原本就是空集合** ⇒ 该 fail-fast **从来没有拦截过任何能力缺失**（`missing` 恒为空、`ok` 恒为 true），`OPTIONAL` 探针只写 debug 日志、不影响注册。⇒ **移除后不损失任何实际拦截能力**，注册流程的行为零变化；被删的 `index.ts` 注册期分支只是恒不触发的死路径。
  - **删除零引用符号**：`getRequestTarget` / `getRequestAccountId`（`src/request-context.ts`）、`TypingParams` / `TypingState`（`src/types-plugin.ts`）、`getQQBotMediaDir`（`src/utils/platform.ts`）；另删 `RuntimeAdapters` 上同样零引用的三个字段 `recordInboundSession` / `resolveEnvelopeFormatOptions` / `saveRemoteMedia`（远程媒体另有一条独立的 SDK 实现，不走该字段）。
  - ⚠️ **公开 API 导出面不变**：被删的类型**未从 `index.ts` 导出**（`src/types-plugin.ts` 不在任何公开 re-export 链上）⇒ **无破坏性变更**，下游 import 不受影响。
  - 守卫：`tests/runtime-adapter.test.ts`（新增，16 处断言：注册、缺失能力诊断、runtime 替换后刷新缓存、方法绑定、请求追踪）。

- **媒体发送的四个公开入口（图片 / 语音 / 视频 / 文件）合并为同一条发送生命周期**：此前四个方法各自复制一遍「解析锚点 → 记录主动预算 → 发送 → 校验异步错误体 → 死锚点重试 → 回滚锚点」的流程，四份副本各自演化（超时标签与重试标签口径一度不一致）。现在抽出 `sendMediaWithAnchor`（`src/gateway/qqbot-gateway.ts`）统一承接，四个方法只保留各自的 `fileType` 与 source 归一化；超时标签、主动预算登记、死锚点回退与锚点回滚语义**逐字不变**。
  - ⚠️ **SSRF 收口未被绕过**：四个方法**仍然全部汇入 `sendRichMedia`**（同一文件），远程地址的 `isRemoteHttpUrl` 判定与 `validateRemoteUrl` 校验**早于任何上传 / 发送尝试**——被拦的地址绝不会在「上传失败 → 去掉引用重发」的分支里换个姿势再发一次；拒绝即抛 `SsrfBlockedError`，**不降级、不重试、不「告警后照发」**。收口由源码级 lint 持续兜住：既有守卫 `tests/ssrf-remote-detection.test.ts`（67 例，含「四个公开发送方法全部经过 `sendRichMedia` 收口点」与「收口点内校验早于上传」两条源码级断言）。
  - 守卫：`tests/gateway-media.test.ts`（28 例 = 4 个方法 × 7 个场景：成功 / 主动发送 / 平台拒绝 / 结果不明 / 死锚点 / 被动配额 / 重试失败）。

- **死锚点重试新增 `httpStatus` 校验：有 HTTP 状态码时非 4xx 不重试**：`retryOnDeadAnchor` 此前只按业务码判定「锚点已死」，**HTTP 状态码不参与判断** ⇒ 202（异步受理）/ 503（平台不可用）这类响应即便带着死锚点业务码，也会触发「剔除锚点 → 改主动重发」⇒ **用户可能收到两条**。现在重试前先看 `httpStatus`：**有 HTTP 状态码时，只有 4xx 才可能重试**，202 / 5xx 一律不重试（按「已受理 / 结果不明」处理——宁可少发，不可重复投递）。⚠️ 判据是 `status !== undefined && !(status >= 400 && status < 500)` ⇒ **`httpStatus` 缺失时按现状仍会重试**（并非「一律不重试」）；但生产中带死锚点业务码的错误均来自 `ApiError`（构造必带 `httpStatus`）⇒ 无状态码情形实际不可达，`tests/send-async-error-body.test.ts` 也只覆盖 202 / 503 两档。⚠️ 业务码判定仍用**鸭子类型**（`bizCode` 字段）而非 `instanceof ApiError`——SDK 跨模块实例时 `instanceof` 不可靠。
  - 连带：死锚点回退后的**重试结果也要过异步错误体校验**（此前只查首发结果），避免把 202 异步错误体当成功返回。
  - 守卫：`tests/send-async-error-body.test.ts`（14 例 = 原有 4 + 新增 10，含「死锚点业务码不能覆盖 HTTP 202 / 503 的不可重试语义」与「死锚点回退仍须检查响应体」两组）。

- **语音→文件降级收窄为「仅明确 `not_dispatched` 且非永久失败」**：此前 `sendVoice` 失败**除 SSRF 本地预检拒绝外一律**回退成「当文件再发一次」——SSRF 早已被显式排除在降级之外（不降级、不二次发送），真正会被降级的是平台明确拒绝（`not_dispatched`）、异步受理（`dispatched`）、结果不明（`unknown`）等**其余全部失败** ⇒ 同一内容可能被平台收下后又以文件形态再发一次（重复投递）。现在按 `resolveSendFailure` 的三态分档（SSRF 先判为 `not_dispatched` + 永久，其余走 `classifySendFailure`）：仅 `not_dispatched` 且 `permanent === false` 才降级；`dispatched` / `unknown` / 永久拒绝**一律不降级**（保留明确的失败语义，不静默丢媒体）。⚠️ SSRF 拦截属**永久拒绝** ⇒ 不降级、不二次发送。
  - 守卫：`tests/send-async-error-body.test.ts`（同文件，「语音仅在明确拒绝时降级文件」按 HTTP 400 / 202 / 503 三档断言）。

- **ask_user 首轮卡片投递从 Dispatch 迁入 question flow**：题卡发送此前散在 `src/dispatch/dispatch.ts` 里，与主回复共用同一块投递代码 ⇒ 改题卡逻辑必须动 dispatch。现在首轮投递移入 `src/features/question-flow.ts` 的 `deliverAskUser`，复用流式前言处理与取消检查（`signal.aborted` 直接短路）；私聊逐题发送、群聊保留「一次发完 + 确认卡」旧流程；通用文本兜底、去重与结算仍留在 Dispatch。
  - 连带：顺序题的**选项按钮与收集态渲染共用一份实现**（`buildSequentialOptionButtons`）——「收集态」带 `click_limit: 1`、「提交态」不带；**预填按钮的 `data` 改用 `submitTemplate`**（与旧实现逐字同值）。
  - 连带：ask_user 的断言从**源码文本匹配**换成实际投递数量、目标、回调、锚点与 pending 模式的断言。
  - ⚠️ **行为等价，无用户可见变更**。
  - 守卫：`tests/ask-user-multi-sequential.test.ts`（54 例 = 原有 52 + 新增 2）、`tests/ask-user-passive-anchor.test.ts`（14 例）。

- **per-turn 回复投递与结算隔离到新模块 `src/dispatch/reply-delivery.ts`**：`src/dispatch/dispatch.ts` 此前同时承担「派发编排」与「每轮回复投递 / 去重 / 结算 / 统计」两件事，单文件近 1800 行（现降到 963 行）。现在每轮的投递闭包、去重集合（已发文本 / 已发附件 / 已认领尾巴）、防抖窗口与结算收集器整体迁到 `createReplyDelivery`，dispatch 只保留编排；**流式 reply hooks 与 tool / final 边界**集中到 `src/outbound/streaming-controller.ts` 的 `streamingReplyOptions` / `handleStreamBoundary`。
  - 连带：同一轮内的**并发媒体发送合并**——同一 URL 的在途请求共享一份 promise（`mediaState.pending`），各自登记回执，仅发起方计失败与回告；**取消后不再发媒体失败提示**（此前取消后仍会补一条「⚠️ N/M 个媒体发送失败」）。
  - ⚠️ **行为变更（有意收窄）**：流式 final 尾巴补发（final tail）**只对明确 `not_dispatched` 且非永久失败重试一次**，**不再对未分类异常重试**。此前该路径对任何失败（含抛出的未分类异常）都重试一次 ⇒ 消息可能已在平台侧创建却又被发一遍 ⇒ 用户收到两条。现在 `dispatched` / `unknown` / 未分类异常一律**不重试**（宁可尾巴丢失，不可重复投递），日志留痕。
  - 守卫：`tests/streaming-parked-finalize.test.ts`（41 例 = 原有 35 + 新增 6）、`tests/streaming-static.test.ts`（26 例）、`tests/log-redaction-lint.test.ts`（9 例）。

### 修复

- **普通 block 附件不再走两条路径重复发送**：block payload 的附件此前在「普通投递」与「流式分支提前转发」各发一次 ⇒ 同一附件用户收到两条。现在**只有流式分支确实跳过普通投递时**才提前转发 block 附件 / 语音；流式关闭或流式尚未接管时，只经普通投递处理附件，首次结果不明不再落入第二条发送路径。SDK、消息序号与错误分类口径不变。
  - 守卫：`tests/streaming-parked-finalize.test.ts`（41 例，含「普通模式」「流式尚未接管」两例新守卫——旧代码上均失败）。

- **final 正文去重时保留本次新增的附件**：同文本 final 此前只要正文已投递就整条跳过 ⇒ **本次新带的附件被一并丢弃**（用户看不到新附件）。现在正文去重与附件去重**分开**：正文已可见时只去掉重复正文，仍把未发送的附件交给普通投递，**保留该附件的回执与失败结算**；没有剩余附件时维持原有去重结算口径（`dedupSkipped`，不判「有意不发」，框架账本仍记 delivered）。流式控制器与 SDK 不改。
  - 守卫：`tests/delivered-texts-conditional.test.ts`（10 例 = 原有 2 + #228 新增 2 + #229 新增 6，含 `attachments[]` 与 `mediaUrl` 两例）。

- **普通投递与流式转发共用同一份附件去重记录**：#227 / #228 合并后，普通投递路径发送成功的附件**未登记**到共享的去重集合 ⇒ 同一附件仍可能在另一条路径再发一次。现在同一轮的普通投递与流式转发共用一份「已成功 URL」集合与「在途请求」表；**只有发送成功的 URL 参与去重**（部分失败时仍可补发失败项），两条路径各自登记回执与错误。
  - 守卫：`tests/delivered-texts-conditional.test.ts`（同上，含「并发 tool 和 final 共享在途附件」等 6 例新守卫）。

## [9.0.0] - 2026-12-14

### 变更

- **message 工具路径的出站**媒体**也带 `message_reference`（与文本同口径）**：**依赖上一条「文本带引用」**（门禁、锚点来源、群目标限定、降级口径全部复用，本条只补媒体侧）。SDK 的媒体 API（`bot.sendMedia`）的请求体**不接受**引用字段 ⇒ 带引用时改走「`uploadMedia` 拿 `file_info` → `bot.send` 下发 `msg_type=7` + `media` + `message_reference`」；`msg_seq` 取 SDK 的 `getNextMsgSeq`——⚠️ 它是**无状态伪随机**函数（`(Date.now()%1e8 ^ random) % 65536`，`_msgId` 形参未被使用），**不是**「共享计数器」；取它只为与 SDK 内部路径用同一份实现，不另写序号算法。**真机探针已通过（2026-12-14，群）**：`uploadMedia({srvSendMsg:false})` → `file_info` 200；`msg_id` + `msg_seq=1` / `msg_seq=2` + `msg_type=7` + `media` + `message_reference` → 均 **200 + 返回 id，客户端渲染「引用回复 + 图片」**；对照（同请求体去掉 `message_reference`，即现状 `bot.sendMedia`）→ 200 + id、只有图片无引用块。另观察：现状 `bot.sendMedia` 的 `msg_seq` 由伪随机 `getNextMsgSeq` 产生（探针值 37825），引用路径显式传（探针值 1、2），两条路径共存未触发 `40054005` 去重冲突。
  - **媒体降级按三态分档（评审指出的兜底缺口，本次修掉）**：此前只在 `classifySendFailure(err).failure === 'not_dispatched'` 时回退到 `bot.sendMedia`，`unknown` / `dispatched` 直接抛 ⇒ **媒体可能静默丢失**。现在按「消息是否确定未创建」分档：① `not_dispatched`（平台明确拒绝、消息未创建）⇒ 去掉引用重发一次（媒体本体绝不因引用丢失）；② `dispatched`（平台已创建/已受理：201/202、异步受理、msg_seq 去重 40054005）⇒ **绝不重发**（重发 = 用户收到两条），但**留下明确的错误日志**；③ `unknown`（网络中断/超时/5xx/未登记业务码）⇒ 保守**不重发**（消息可能已在平台侧创建），同样**留下明确的错误日志**——**绝不静默丢媒体**。另：上传阶段失败 ⇒ 消息**根本没创建** ⇒ 直接回退到不带引用的 `bot.sendMedia`（会自行重新上传），同样安全。
  - 守卫：`tests/message-reference-quote.test.ts`（21 例 = 文本 12 + 媒体 5 + 降级三态 3 + 上传失败 1）。

- **message 工具路径的出站**文本**额外带 `message_reference`（引用回复 UI）**：QQ 的两个参数**正交**（真机探针 2026-12：`msg_id` + `message_reference` 同挂 → HTTP 200 且客户端渲染为引用回复）——`msg_id` 决定「这条算**被动回复**」（走被动窗口、不耗主动额度/频控），`message_reference` 只决定客户端是否渲染成「引用回复」。上一条（隐式锚点）让 message 工具拿到了 `msg_id`，但客户端看到的是普通气泡；现在同一锚点再带一个 `message_reference`，引用目标恒等于 `currentMessageId`（群批处理时即 carrier = 批次最后一条）。
  - **只加在 message 工具路径**（**门禁对文本与媒体共用**，媒体侧见上一条）：门禁在框架契约入口（`src/outbound-adapter.ts` 的 `resolveMessageReference`）——① 锚点来源必须是 core 的**隐式锚点**（`ctx.replyToIdSource === 'implicit'`，即 message 工具经 `buildToolContext().replyToMode='all'` 拿到的那一个；core 的 `resolveAndApplyOutboundReplyToId` 是唯一产出 `'implicit'` 的地方）；显式锚点（`'explicit'`）与无锚点（框架直发 / cron announce）都不带；② 目标必须是**群聊**（scope 推导复用现有的 `inferQQBotScope`）——**用户裁定：引用回复 UI 只对群（room_event）生效，单聊不加**（平台侧支持与否不影响，单聊里做引用回复没有必要）。⚠️ 本门禁只收窄**引用 UI**，**被动锚点（`msg_id`）的适用范围不变**——群与单聊都照常带隐式锚点；③ 锚点必须**可用**——插件配额闸门（未登记 / 过期 / 判死 / 未知 id）拒绝时**不带引用**（不能引用一条不存在的消息），降级路径保持现状（主动发送、无引用）。
  - **主回复路径零变更（真实原因）**：QQ 走 core 的 **routed-delivery** 模式（`resolveTurn` 返回 `route` 且**没有** `runDispatch` ⇒ core 走 `dispatchRoutedChannelTurn`）——主回复由插件自己的 `delivery.deliver`（`src/dispatch/dispatch.ts` 的 `deliverHandler` → `deliver-pipeline` → `src/outbound/outbound-service.ts`）发出，**不经过**框架契约入口 ⇒ 永远不带引用，主回复仍是「被动回复但无引用 UI」。且 room_event 下 final 文本按 `message_tool_only` **不自动投递**，发言必须走 message 工具——那正是唯一会带引用的路径。⚠️ **不要**把这条写成「插件未声明 durable」：插件**已**声明 durable-final 能力（`src/message-adapter.ts` 的 `qqbotDurableFinalCapabilities = { text, replyTo, messageSendingHooks }`），core 的 `createChannelMessageAdapterFromOutbound` 也确实把 `durableFinal.send` 桥接到契约入口；durable final 不带引用是因为它的锚点是**显式**的（durable 载荷自带 replyToId），不是 message 工具路径的隐式锚点 ⇒ 门禁第 ① 条不成立。
  - **本次只覆盖文本，媒体见上一条**：SDK 的媒体 API（`bot.sendMedia`）的请求体不接受引用字段，带引用需改走「`uploadMedia` 拿 `file_info` → `bot.send` 下发 `msg_type=7` + `media` + `message_reference`」，该组合的真机探针与降级口径在上一条（媒体带引用）里。本条不涉及媒体，媒体发送行为与改动前**完全一致**（仍走 `bot.sendMedia`）。
  - 守卫：`tests/message-reference-quote.test.ts`（12 例：隐式锚点带引用 / 锚点不可用不带引用 / 主回复不带引用 / 显式锚点与**单聊**不带引用（与群目标对照）/ 网关层请求体断言）。

- **message 工具路径启用框架隐式锚点（`buildToolContext.replyToMode`：`'off'` → `'all'`）**：room_event 场景下最终发言**必须**走 message 工具（`message_tool_only`），而该路径此前拿不到任何锚点 ⇒ 只能主动发送（QQ 侧不呈现为「回复」，且受主动消息频次/风控约束）。现在 core 依 toolContext 的 `replyToMode='all'` 自动挂 `msg_id` 引用回复；锚点来源是 core 的 `currentMessageId`（插件未返回该 key ⇒ core 回落到 sessionCtx.MessageSid = 入站消息的真实 msg_id）——插件侧**不**从 msgid-cache 挑 msg_id（挂 msg_id 语义 = 「回复那条消息」，挑错即引错引用）。
  - **两条 replyToMode 通道分工明确（本次只动其中一条）**：`resolveReplyToMode()` 仍是 `'off'`——它是**主回复路径**（agent-runner-run / dispatch-from-config / get-reply 的 applyReplyToMode），主回复的锚点由 dispatch 侧**显式**挂载（`deliverCtx.replyToId`），框架无需再自动补一次；改成 `'all'` 会让主回复重复挂锚点。只有 `buildToolContext().replyToMode` 改为 `'all'`（**message 工具的隐式锚点**）。
  - **三重闸门保证不外发假锚点**：① core 目标闸门——显式 `to`/`target` 必须与 `currentMessagingTarget`/`currentChannelId` **逐字相等**，否则不挂锚点（安全降级主动）；② core 消耗语义——`'first'` 是单次消耗（分块只有首段带锚点），`'all'` 每段都带（平台实测同 msg_id 递增 msg_seq 1→10 全部受理）；③ 插件配额闸门（`features/quota-manager.ts`）——锚点未登记 / 已过期 / 判死 ⇒ 拒绝 ⇒ 发送降级主动。cron 会话 ctx 的 `MessageSid` 是 occurrenceId（非平台 msg_id），靠第③道闸门挡住——**不会**把 occurrence id 当 `msg_id` 下发给平台。
  - **不变量**：插件**不**声明 `sameChannelThreadRequired`（core 的 agent-runner-run 一旦读到 `true` 就会让主回复路径改走 toolContext 的 mode，主回复锚点语义会悄悄改变）。
  - 守卫：`tests/room-event.test.ts`（两条 mode 通道分工 + `sameChannelThreadRequired` 不变量）、`tests/passive-anchor-policy.test.ts`（未知 / 过期锚点降级主动、cron 假 id 不外发）。

- **接入群成员昵称 `member_nickname`（PR-3 阶段 4.3）**：平台 20261116 起在群消息下发事件的 `author` 中新增该字段（官方 api-v2 changelog：「下发事件中增加 member_nickname（群内昵称）字段及头像」）；SDK 1.1.0（2026-12-02，晚于平台更新）未声明它——`GroupMessageEvent.author` 只有 `username`/`avatar` + OpenFields 透传 ⇒ 插件从 `msg.raw.author.member_nickname` 读（与 ctx-builder 读 `raw.author.member_role` 同一模式，无需升级 SDK / 无需 `bot.api` 原始请求）。接线点单一：`gateway/event-handlers.ts` 的 `applyGroupMemberNickname` 在 `handleMessage` 最顶部执行（`ctx.message` 与 `msg` 是同一引用——SDK `emit("message", ctx, ctx.message)`），覆盖 SDK 归一化的 `senderName` / `author.name`（默认取 QQ 用户名，不是群名片）。**display-only**：去重 key（messageId）、群标识（group_openid）、记账（senderId/openid）均不可被本函数触达；生效面是群正文 `[昵称]` 前缀、core 侧 `sender.name`、known-user 台账昵称与历史标签——群内身份比 QQ 用户名更贴近「这是谁在说话」。非群聊 / 字段缺失 / 非字符串 / 空白一律保持原值（旧推送零差异）。c2c 侧平台同日新增了「发送者昵称」但字段名 SDK 未声明，未在本次范围（需探针实测字段名后另行接入）。守卫：`tests/group-member-nickname.test.ts`（7 例）。

- **清 outbound 侧零引用死代码（PR-3 阶段 3）**，逐项先 grep 全仓（src/tests/index.ts 导出桶/node_modules 框架包）确认无消费者再删：
  - **`src/outbound/outbound-service.ts`**：删模块级 `sendVoice` / `sendVideo`（媒体发送统一走 `outbound/media-send.ts`——其内部调的是 **gateway** 的 `sendVoice`/`sendVideo` 方法，与模块级两函数是两回事，网关侧不动）与 `OutboundService` 类（注释自称「deliver-pipeline 专用」，实际 deliver-pipeline 只 import 类型，全仓零引用）。**保留**模块级 `sendMedia`——`index.ts` 公开 API 导出桶仍导出它（仓库内无调用方，属对外 API 面），其依赖 `resolveVoiceSource` / `MEDIA_KIND_TO_FILE_TYPE` 随之保留。
  - **`canSendTyping`**（`src/outbound-adapter.ts`）：插件侧零调用（typing 中间件 `middleware/typing.ts` 与 `typing-refresh` 直接用 `quota-manager.checkPassiveReplyQuota` 判活）；框架侧钉版 openclaw 2026.12.10 全包（dist + .d.ts）**零引用该字面量**——框架 typing 走 `createTypingCallbacks` / `createTypingKeepaliveLoop` 回调制，从不调出站适配器上的该方法。删接口成员 + 实现 + 4 个单测 + 装配断言。**零行为变更**。
  - **`PLATFORM_PASSIVE_WINDOW`**（`src/features/quota-manager.ts`）：生产零消费者（quota-manager 内部走 `QUOTA_LIMITS[scope].ttlMs`；`msgid-cache` 从不引用该常量，其文件头「两层窗口共用」的注释与事实不符）。删导出，测试改用本地常量；`msgid-cache` 头注释同步改写（本文件不做 TTL 判定，窗口与判活全在 quota-manager）。

- **删除只写不读的群忙闲模块 `src/features/group-session-busy.ts`（兑现 issue #178 的追记项，PR-3 阶段 3）**：PR-B 删内存合批路径（#153）后本模块只剩写侧——`markGroupTurnStarted` / `markGroupTurnFinished` 仍被 `dispatchToOpenClaw` 无条件调用，读侧 `isGroupBusy` / `onGroupIdle` 零生产调用方（唯一消费者 `group-merge.ts` 已随 #153 删除）。删除前提（#178 追记列明）已核实成立：现行群忙闲/合批判据是 **durable lane 的时间窗合批**（`ingress-batcher.ts` 的 `resolveGroupMergeWindowMs`），不消费任何进程内 busy 信号。连带清理：dispatch.ts 两个调用点与 `groupTurnOpenid` 局部变量、`tests/source-invariants.test.ts` 的「dispatch 入口 → markGroupTurnStarted 零 await」不变量（其守护对象「busy 标记同步于派发」随读侧消亡而失去意义；evidence promise「只启动不 await」的纪律仍由代码注释承载）、`tests/shared-module-state.test.ts` 两行键登记、`tests/inbound-group-state-shared.test.ts` 的群忙闲跨实例用例与相关断言、`tests/dispatch-lifecycle.test.ts` 的 busy 窗口断言（evidence 挂起 ⇒ buildContext 不先行的断言保留）。**零行为变更**：读侧本就无人调用。issue #178 的主诉求（dispatch.ts 拆分）仍按原 issue 口径「本期不处理」。

- **抬 SDK 地板：openclaw `2026.11.12` → `2026.12.10`**。`peerDependencies.openclaw` → `>=2026.12.10`，`devDependencies.openclaw` → 精确钉版 `2026.12.10`（**两者恒等**——钉版必须恒等于 peer 承诺的最低版本，两者脱钩就测不出「误用旧版没有的 API」，虚假承诺只在用户运行时炸；仓库既有守卫 `tests/repo-conventions.test.ts` 的「devDependency openclaw 钉版 === peer 最低版本」与 `tests/sdk-surface.test.ts` 的「钉版一致性」共同锁住这条不变式）。
  - ⚠️ **运行要求变更（Breaking）**：装本版插件**必须先把 openclaw 升到 `>=2026.12.10`**。peer 是硬性下限，低于它的 openclaw 装不上（或装上后行为未定义）。配置格式零变更，`channels.qqbot` 配置无需改动。
  - **为什么 peer 下限跟着抬**（而不是保留 `>=2026.11.12`）：钉版 = 验证**最旧受支持 API 面**，typecheck 只对 12.10 跑 ⇒ 保留 11.12 就是对外承诺一个**没有被验证过**的 API 面（虚假承诺只在用户运行时炸，v7.0.0 的原话）。
  - **12.10 带来自带的 cron（定时任务）**：core 全包，插件不用写 cron 代码；cron 的 `delivery.to` 直接走 core 的出站目标解析 ⇒ 通道侧必须自己把「出站目标是否在白名单内」这条闸门补上（见下方「修复」条）。
  - **本仓零 API 面变更**：插件用到的 29 个 `plugin-sdk` 子路径在 12.10 上全部仍在（`tests/sdk-surface.test.ts` 的子路径与 ambient stub 守卫全绿）；唯一改动的是本仓自己声明的 `deliveryMode` 影子类型（见下方「修复」条）。
  - **顺带把「地板」这个事实的全仓副本对齐**（v7.0.0 的同一口径）：`src/` 里 13 处「peer 地板 / 构建基线 / 地板 X 起该子路径恒在」的注释与 **2 条用户可见的运行时错误消息**（`persistAuthConfig: ... requires openclaw >= X` / `runtime adapter inboundRun/dispatchReply not available (... requires >=X)`）同步到新地板——旧值会让排障时被指向一个**低于受支持地板**的版本。`README.md` / `README.zh.md` 的运行要求与平台徽标同步。
  - ⚠️ **未复核项**：源码里若干「钉版 2026.11.12」的注释（如 `src/utils/allow-from.ts` 的 core `formatAllowFrom` 用法、`src/channel.ts` / `src/config.ts` 的 audit 路径、`src/middleware/access-policy.ts` 的 `resolvePluginDmPolicy`）记录的是**在 11.12 上做的观察**，本次未在 12.10 上逐条复核，仍按历史观察保留。

- **被动回复窗口口径改为 60 分钟（单聊 / 群一致），并把「平台事实」按实测重写**。旧口径「群 5min、单聊 60min、过期码 40034005」来自早期文档，**已被 2026-12-13 探针推翻**（单账号、单群、被动回复场景）：群锚点 T+40/50/55/58/59/60min 全部 HTTP 200 且返回消息 id，**T+61min 返回 HTTP 400 / err_code 40034036**；单聊锚点 **T+327min 仍 HTTP 200**（平台不执行单聊有效期）。⇒ `src/features/quota-manager.ts` 的 `QUOTA_LIMITS.group.ttlMs` 由 5 分钟改为 **60 分钟**（单聊维持 60 分钟；单聊那一档是**本地保守取值**，不是平台事实，注释已写明）。
  - **count 仍纯观测、绝不阻断**（AGENTS.md 红线）：文档口径的「单聊 4 次 / 群 5 次」平台实测不执行（2026-12-13 复测：单聊 10 次、群 13 次被动回复全部成功）⇒ 超过上限只打一条 INFO 留证，不拦截发送。**没有把 count 改回 preemptive 阻断**。
  - **TTL 预检保留**（不改成纯反应式）：过期是平台确定性拒绝，预检省一次必败请求；靠报错触发重发会把「该主动重发的」与「不该重发的」混在一起。
  - **容量未调**（先修根因）：群窗口 ×12 后群条目更难扫掉，但真正的根因是**重建窗口时 `receivedAt` 缺失**（见下方「拒绝无 receivedAt 的重建」）——补齐后「静默造出超窗窗口」的路径消失，淘汰压力回到「过期清扫 + LRU 触达」的既有机制上，故**没有默默改 `MAX_CACHE_SIZE`（10000）/ `msgid-cache` 的 `MAX_PER_TARGET=10` / `MAX_TARGETS=200`**。
- **判活收敛为单一事实源**：此前「锚点是否还活着」散在多处拷贝——`src/middleware/typing.ts` 经 `outbound-service.probePassiveAnchorAlive`（**把 scope 写死成 c2c** ⇒ 群锚点被按单聊窗口判活）、`src/typing-lifecycle.ts` 与 `src/outbound-adapter.ts` 各自直接调 `quota-manager.checkPassiveReplyQuota`。现在**判活只有一处**：`features/quota-manager.ts` 的 `checkPassiveReplyQuota({ accountId, msgId, scope })`（**必须显式传 scope**）；`probePassiveAnchorAlive` 已删除，`outbound-adapter` / `middleware/typing.ts` 直接改用它。行为面不变（typing 仍只做探测、不消耗、不降级主动）。
- **配额预留收敛单一入口**：新增 `src/features/passive-reserve.ts` 的 `reservePassiveReplyQuota`——所有「消耗被动回复配额 + 发 msg_seq」的调用点（`outbound-adapter` 的文本/媒体两条、`outbound-service` 的 `reservePassiveReply`、`outbound/media-send.ts`）都走它，由它**统一补齐 `receivedAt`**（显式传入优先，否则从 msgid-cache 登记的平台事件时间取）、统一透传 `quotaReserved`、统一调配额层。
- **删除 #199 的心跳 typing 死代码**（`src/heartbeat-adapter.ts` + `src/typing-lifecycle.ts`，约 264 行，连带 `src/gateway/lifecycle.ts` 里的 `cleanupTypingByAccount` 调用、`tests/typing-lifecycle.test.ts`）：openclaw 的 typing 生命周期**只调 `heartbeat.sendTypingGuarded`**（`dist/server-instance-runtime-*.mjs` 的 `createLifecycleTypingManager` 与 `dist/subagent-registry-*.mjs` 的 `startSubagentTyping` 都是 `heartbeat?.sendTypingGuarded`），`heartbeat.sendTyping` **零调用**——本插件那套实现**永不执行**。turn 内的 typing 指示器走 `src/middleware/typing.ts`（真实生效的那条）。
  - ⚠️ **官方文档与实现不一致，别照文档加回来**：openclaw 文档 `docs/plugins/sdk-channel-plugins/status-and-media.md:42` 仍写「暴露 `heartbeat.sendTyping(...)`，core 会在心跳模型运行前调用它」——**钉版 2026.11.12 / 2026.12.10 两版 dist 都只调 `sendTypingGuarded`**（Telegram 插件两个都实现，所以文档没暴露这个差异）。本插件现在**不声明 heartbeat 适配器**（`src/channel.ts`）。想加回心跳 typing 指示器，先按 `sendTypingGuarded` 的签名（带 `signal` + `assertPlatformSendAuthorized`）实现。
  - 删除的是**从不执行**的代码，行为面零变更（`heartbeat.sendTyping` 此前零调用；`cleanupTypingByAccount` 清理的 session 集合恒为空）。

- **出站失败语义改三态 + 按错误码白名单判定（issue #194；PR-3 阶段 2）**：`src/outbound/send-failure.ts` 原先只有 `not_dispatched` / `unknown` 两态，且**「带业务码 ⇒ not_dispatched」**——两个方向都出事：① 服务端错误（5xx）也带业务码时被判「没发出去」⇒ core 记 `prepared` ⇒ 将来 recovery **盲重投** ⇒ 用户收到两条；② 反过来把「平台明确没发出去」判成结果不明 ⇒ 丢掉本可安全重试的机会。现在是三态：`not_dispatched`（明确未发出、可安全重试）/ `dispatched`（明确已发出或已受理、**不可重试**）/ `unknown`（结果不明、**不可重试**）。
  - **判定按错误码白名单**（`SEND_NOT_DISPATCHED_BIZ_CODES` / `SEND_DISPATCHED_BIZ_CODES`），不按「有没有业务码」这种过宽规则。**未登记的业务码一律按 `unknown`**（不重试）——宁可少重试，不可重复投递；平台新增错误码时补进白名单即可。例外收录：**40034036（群锚点过期）不在当前官方错误码表里**，但它是 2026-12-13 探针实测的过期码（T+61min 返回 HTTP 400 / err_code 40034036，与 `ANCHOR_DEAD_CODES` 同源）——按探针证据收录，否则会被当「未登记码」保守判成结果不明。
  - 白名单来源是官方文档（2026-12-13 抓取）：《发送群聊消息》/《发送单聊消息》的「错误码」表 + 《API 调用指南》的「公共错误码」表 + 「HTTP 状态码」表。**审核码**（304023/304024「异步调用成功，等待人工审核」）与**去重码**（40054005）归 `dispatched`；**安全打击码**（1100100~1100104、304025、3300006）与内容违规码（40034006）归 `not_dispatched`（消息被拦截、未创建 ⇒ 重试不会重复投递）。
  - **HTTP 状态码**：`0`（网络/超时）与 `5xx`（含 500/504）⇒ `unknown`；**201/202**（官方：「异步操作成功，虽然说成功，但是会返回一个 error body，需要特殊处理」）与 **204**（成功但无包体）⇒ `dispatched`——既不当普通成功、也不当可重试的失败；其余 4xx 且**无**业务码（401/404/405/429、网关 HTML 错误页）⇒ `not_dispatched`。
  - **201/202 此前根本到不了分类器**：QQ SDK 的 `ApiClient.request` **只回传解析后的 body、不暴露 HTTP 状态码**（只有非 2xx 才抛 `ApiError`）⇒ 201/202 的 error body 被当成「成功响应」交给上层——消息其实没投递，插件却报成功。现在网关侧按 body 形状识别（「带业务错误码、但没有消息 id」= error body）并按 202 构造 `ApiError` 抛出 ⇒ 归 `dispatched`、不重试。守卫：`tests/send-async-error-body.test.ts`。
  - 抛错层不变：`not_dispatched` ⇒ `PlatformMessageNotDispatchedError`（永久本地预检拒绝再带 `retryable: false`）；`dispatched` / `unknown` ⇒ **原样抛原始错误**（两者在框架侧同属「不重试」，差别只在插件自己的分类与日志）。**durable 对账/recovery 不在本次范围**（已拆出），本次只吸收「错误分类三态化 + 按码白名单」。
  - 守卫：`tests/send-failure-semantics.test.ts`（分类口径 + 抛错形态）、`tests/passive-active-lane-semantics.test.ts`（两车道对照表扩到三态）、`tests/send-async-error-body.test.ts`（2xx error body）。

- **#208：题卡纯文本兜底改发「重渲后的中文卡文」（多题卡与单题卡对称）**：框架的 ask_user 投递文本是 core 的 `formatAgentHarnessUserInputPrompt` 生成的**英文原文**（`Question for you:` / `Reply by number or question id.`）。单题卡此前已按「渲染后的卡片正文 + `keyboardAttached:false`」重渲兜底，**多题卡没有**——题卡发送失败时兜底发出去的是英文原文，用户看到的是一段机器生成的英文题目列表。现在多题卡兜底按「未送达的题目」重渲成中文卡文（顺序发题只补本轮尝试过的那张卡；群聊旧路径补从失败那张起的后续题），与单题卡兜底同构。**重渲后的正文同时回写 `payload.text` 与本次调用的 `text` 变量**（此前 `text` 在重写之前取值，下游去重/结算拿到的是英文原文）。
  - 守卫：`tests/question-card-fallback-raw-text.test.ts`（阶段 0 钉的是错误行为，阶段 2 改为钉正确行为：兜底正文 = 重渲后的中文卡文、不得含英文脚手架、不得指引用户点不存在的按钮）。
  - ⚠️ **未纳入本阶段**：#208 的另一半——「流式已启动时兜底文本被流式早退吞掉」（卡失败 + 流式已启动 ⇒ 用户看不到任何问题）。修它要决定「兜底 payload 如何绕过 `hasStarted` 分支」，属结构性改动，另开一次处理。

- **#207：同文本去重集合只登记「确实会送达」的正文**：`deliveredTexts` 是 dispatch 级的同文本去重集合（某个 final 的正文已在此前调用中发出并可见 ⇒ 后续同文本 final 跳过，避免重复投递）。此前默认路径与流式 parked 补发路径都是 `await deliverReply(...)` 之后**无条件** `deliveredTexts.add(text)`——不看发送结果。失败文本进了集合 ⇒ 后续同文本 final 命中去重跳过（「同文本已发过」），但「已可见」这个前提并不成立 ⇒ 用户永远收不到那条回复（框架还把它记成 delivered）。
  - 现在登记条件显式化：只登记**成功发出**（收集器观测到成功结果）、**已排期**（并入防抖窗口，窗口到期才真发送）或**以语音条形态送达**的正文；失败/没发出去的文本不进集合。
  - ⚠️ **事实澄清（复核后写明）**：`#194` 落地后 `deliver-pipeline` 发送失败**会抛错**（`throwSendFailure`），而登记语句在 `await` 之后 ⇒ 「失败也登记」这个失败面在当前代码里**已不可达**。本次改动的实际收益是：① 登记条件从「靠抛错隐式保证」变成**显式不变量**（将来若再把失败改成不抛错，不会静默回归）；② 补上「部分投递（正文已送达、后续失败）时正文没被登记」这个口子（登记改到 `finally`，已送达的那部分照记）。行为面在所有可达路径上与改前一致。守卫：`tests/delivered-texts-conditional.test.ts`。

- **dispatch 死代码与过期注释清理 + 导出 `resolveDeliveryResult`**：① `deliverHandler` 里的 `if (delivery.threw) return undefined;` 是**不可达的死代码**（置位 `threw` 的 catch 块末尾必定 rethrow，异常直接上抛给框架）——连同 `SyncDeliveryScope.threw` 字段一起删除；catch 块里「结算时刻结果不明 ⇒ 回传 undefined（框架维持 delivered 记法）」是**过期描述**（现在异常上抛、由框架按错误类型结算），一并更正。② 导出 `resolveDeliveryResult`（此前是模块私有函数，测试只能「抽源码 → 转译 → 沙箱执行」来测真实实现，见 `tests/delivery-settlement-rules.test.ts`）——**规则本身一字未改**，导出后测试可直接 import 调用。③ `resolveTurn` 里 `delivery` 处的「core 独占 … durable 分支」注释**保留**：它描述的是 core 在插件未声明 `delivery.durable` 时的默认归属（插件确实没有设置该字段），不是死注释。

- **记账 key 的 scope 口径改为「锚点来源 scope」（不按回复目标）**：`quota-manager.ts` 的记账 key 结构保持 `` `${accountId}:${scope}:${msgId}` `` 与五处 CRUD 不动，但 `scope` 字段的**取值口径**从「回复目标的会话类型」改为「**锚点来源**的会话类型」——消耗（`checkAndConsumePassiveReplyQuota`）、判活（`checkPassiveReplyQuota`）、判死（`invalidateMsgIdQuota`）三处都经新增的 `resolveAnchorScope` 解析（取 `registerMsgIdWindow` 入站登记所建条目所在的 scope；查不到时回落 target scope）。
  - **为什么**：平台侧「一个 msg_id 一条 msg_seq 序列」，与回复目标的 scope 无关——官方《发送单聊消息》文档明写「msg_id 可传群消息的 ID，私聊回复该群消息的发送者……**与群内回复共用同一个 msg_id 的次数上限**」；2026-12-13 探针实测：同一条群 msg_id 连发群内回复 seq 1→8、私聊回复 seq 9→11，13 次全部成功，全程一条连续计数器。若 key 存 target scope，群锚点被私聊消费时会**另起一套 count/seq** ⇒ 两套序列各自从 1 开始 ⇒ 撞号 ⇒ 平台 40054005「消息被去重」。
  - **改后的不变式**：同一个 msg_id（单账号）只有一条记账条目（在锚点来源 scope 上），群内回复与私聊回复都接着同一条序列发号；死锚点标记也落在同一条条目上（此前网关/typing 只拿得到 target scope，判死可能标在没人查的 key 上 ⇒ 死锚点继续被消耗、每条消息都吃一次平台确定性拒绝）。
  - **调用方零改动**：`passive-reserve.ts` / `outbound-adapter.ts` / `outbound-service.ts` / `media-send.ts` 传的仍是 target scope（作为锚点条目查不到时的回落值）。`getQuotaStats` 的 scope 语义同步改为锚点来源 scope（已注明）。常规路径（锚点 scope === target scope）的 key 不变 ⇒ 零回归。
  - **已知的边界（不在本阶段修）**：跨 scope 消费时 `passive-reserve` 的 `receivedAt` 回查（`peekMsgIdReceivedAt`）仍按 target scope+targetId 查 msgid-cache ——群锚点被私聊消费且配额条目恰好被容量淘汰时查不到接收时刻 ⇒ 走「拒绝重建」降级主动（诚实失败，不静默造假）；msgid-cache 登记簿的 `evictMsgId` 同样按 target scope 查，跨 scope 时剔不掉旧条目（无行为影响，判死由配额条目承担）。
  - **`event_id` 第二锚点明确排除**（SDK 1.1.0 起可作被动锚点）：`checkAndConsumePassiveReplyQuota` 留 TODO 写明排除原因（会把记账重构翻倍）与未来纳入要动的六处。守卫：`tests/anchor-scope-accounting.test.ts`。

- **键盘拒收的降级重发：加「确定没发出去」门槛 + 改用新 msg_seq**（`gateway/qqbot-gateway.ts` 的 `sendText` catch 块）。原实现**对任何异常都降级**且**用同一个 msg_seq 重发**——两个缺陷叠加的后果：超时/结果不明时降级重发可能让用户收到两条；相同 msg_id+msg_seq 重发必然返回 40054005「消息被去重」（2026-12-13 探针实测）⇒ 这条兜底路径**每次都自造一次平台拒绝、从未真正成功过**，而且首次发送其实成功时插件还会把「已送达」报成失败。
  - 现在：① 只在失败分类为 `not_dispatched`（明确没发出去，见上面三态条目）时降级——结果不明 / 明确已发出一律不降级、原错误上抛；② 降级重发走 `reservePassiveReplyQuota`（预留唯一入口）发**新 msg_seq**；锚点不可用（判死/过期/无 receivedAt 可诚实重建）⇒ 不降级，按原错误走。发号成功但降级重发失败时回滚该次观测计数；降级重发成功时回滚首次尝试的观测计数（保留降级这次的）。
  - 守卫：`tests/keyboard-degraded-resend.test.ts`（业务拒绝 ⇒ 降级且 seq 前进；超时 / 40054005 / 网络错 ⇒ 不降级；锚点判死 ⇒ 不降级）。

### 新增

- **deliver 回传投递结果（同步发送路径，媒体可观测，防抖首条文本如实回传）**：钉版框架对 deliver 返回值的结算规则是「非对象一律记 `delivered`」——此前 `deliverHandler` 恒返回 `void`，底层发送失败时框架侧仍记已投递，失败只是插件本地计数。现在 `deliverHandler` 按「本次调用内实际发生的事」回传框架 `ChannelDeliveryResult` 的子集：**有观测到的同步发送成功 ⇒ `{ messageIds, visibleReplySent: true }`**（成功的 messageId 去重、跳过 undefined；媒体发送由 `onSendResult` 回报钩子观测；**防抖窗口首条文本在 deliver 返回前已实际发出**——`enqueue` 在 flush 后才 resolve——其结果同样如实回传）；**无并入、观测到的同步发送全部失败 ⇒ `{ visibleReplySent: false }`**（框架不再记成功 message_sent）；**并入防抖窗口的后续文本 / 存在不可观测的委托发送（流式控制器承接）/ 无任何发送（空 payload、turn 取消、文本去重跳过）/ deliver 抛错 ⇒ `undefined`**（框架记 delivered，与改动前一致）。实现按调用作用域收集——每次调用浅拷贝 deliverCtx，包装 `sendText` / `sendMedia`（先调原函数、登记结果、原样返回）、提供 `onSendResult` 回报钩子（`sendMediaUrls` / `forwardMediaUrls` 直接调模块级 `sendMedia` 的发送经此登记，成功与失败都报）、包装 `debouncer.enqueue`（登记首条文本的 flush 结果）——多次 deliver 调用交错互不污染。钩子**只做登记，不改任何计数**。修复评审发现的假「不可见」：媒体成功 + 文本失败此前会误报 `false`，现在如实回传 `true` + 媒体 ID；流式控制器承接的调用一律不回传 `false`。
  - **`DeliverDebouncer.enqueue` 返回值扩展（配合上面一条）**：返回 `Promise<SendResult | undefined>`——新建窗口的首条文本在 flush 后 resolve 为 flush 的结果（flush 无返回 ⇒ undefined）；并入已有窗口且未超 maxWait 的文本 resolve `undefined`（结果未知）；超 maxWait 直发返回该次 flush 结果。**flush 抛错时首条入队方以 `{ error }` 形态的结果 resolve（不被悬挂）**；`scheduledFlush` 捕获记 WARN 的既有语义、`windowMs` / `maxWaitMs` / `separator` / 合并规则全部不变；flush 回调类型放宽为可返回 `SendResult | void`（dispatch 侧闭包照旧调用 `trackOutbound` 并把结果 return，计数口径不变）。
  - **为什么 v1 不用 `finalization`**：框架（已核实）会先等 deliver 返回的 `finalization` Promise 结算、再把结算字段覆盖到立即结果上判定结局；但本通道没有「返回时发送尚未发生、之后能拿到结果」的场景——防抖窗口首条文本在 deliver 返回前已实际发出（enqueue 在 flush 后才 resolve），并入窗口的后续文本结果未知、按未知（`undefined`）回传。是否用 `finalization` 承接后续文本属后续设计，须单测验证时序后再定。回传对象**只允许** `messageIds` / `visibleReplySent` 两个字段（不返回 `suppression` / `ambiguous` / `receipt` / `content`）。
  - **行为不变**：失败语义（不抛错、不中断后续 payload）、`outboundSendOk` / `outboundSendFail` 计数、`trackOutbound`、dispatch 末尾的失败兜底消息、流式路径（StreamingController 的 absorb / flushSegment / sendStatic / park）、ask_user / 审批卡等网关直发分支全部维持原状。框架侧「不可见」结果只改变计数——本通道的消费路径（legacy-sdk-reply-dispatch）不消费 `anyVisibleDelivered`，无额外行为联动。
  - **仍未覆盖**（相应调用回传 `undefined`）：① 并入防抖窗口的后续文本——真发送在窗口到期，结算时刻结果未知（框架 sendChain 保证 deliver 串行 ⇒ 经 deliverReply 的 enqueue 当前不会触发「并入」分支，该规则属并发防御）；② 流式控制器内部发送与 `sendFinalTailRemainder`——调用委托给控制器时置 `unobserved`，结算时刻不断言「不可见」；③ ask_user / 审批卡等网关直发发送本就不在本次范围。媒体发送（`sendMediaUrls` / `forwardMediaUrls`）已经由 `onSendResult` 钩子观测——「媒体成功 + 文本失败」如实回传 `true` + 媒体 ID。守卫：`tests/delivery-result.test.ts`。

### 文档

- **durable-final 能力边界写明「仅纯文本」+ cron 前置安全项记账（PR-3 阶段 4）**：① `src/message-adapter.ts` 的 `qqbotDurableFinalCapabilities` 注释改写——`media` / `payload` **刻意不声明**（主人裁定，2026-12）：core 自带 cron 默认 `durability: 'required'`，声明了 media 能力 core 就会认定本通道支持 durable 媒体投递、失败时触发 recovery 盲重投 ⇒ 重复发送；不声明 ⇒ 媒体形态的 durable 投递被判 `capability_mismatch`、按 `unsupported` **显式失败**（用户可见，绝不静默）——cron 投递媒体会撞该错误而非静默失败，普通（非 durable）会话内媒体路径不受影响。能力值本身零变更。② 记账：**cron 的前置安全项「出站目标白名单闸门」已由 PR-2 满足**（`outbound.resolveTarget` 钩子 + `src/outbound/resolve-target.ts`，缺它时 core 对 cron 的 `delivery.to` 不做任何名单判定）——本阶段核实其在位（`src/outbound-adapter.ts` 装配处 + `tests/outbound-resolve-target.test.ts` 26 例），未重复实现。③ `plugin-base.ts` 的 `groupManagement: false` 注释修正（平台**已**开放群管理接口——2026-08 起群禁言/群成员管理/入群审批，但均要求机器人为群主/管理员且插件无法事先判定 ⇒ 能力值保持 false，只改注释）。④ media 路径「`result.message` 为 undefined ⇒ 网关回 `{id:''}` 报成功」的遗留项评估结论：**不改**（钉版 SDK 1.1.0 下该分支实际不可达——`api-client.request` 对 2xx 要么抛 ApiError 要么返回 JSON.parse 结果；「无 id 的接受发送」按 issue #195 no_identity 口径上报，改成报失败会触发 media-send 的 voice→file 兜底重发 ⇒ 重复投递风险）。评估留档已写进 `qqbot-gateway.ts` 该兜底处注释。

- **文档体系收敛：根 `AGENTS.md` 瘦身（16KB → 9KB）+ 移除独立设计文档层**。① 根文件只留「上手必需」（构建 / 测试 / 提交 / 安全）与**没有测试守卫**的几条红线（`preload.cjs` 不可删改名、tsup `sanitizeDist()` 不可剥、`capabilities.nativeCommands` 刻意不声明、别拿 Telegram 直觉套 QQ）；原「Key gotchas」其余红线的判据改由各模块 `README.md` 的「相关红线」小节**自含**承接（只有判据，一两行一条）。② 删除 `docs/agents/`（13 篇）、`docs/` 根下 4 份历史报告与 `docs/superpowers/`（3 份）——**历史与决策一律以 CHANGELOG、commit 与 PR 为准**，不再维护平行叙事；删除前的完整内容在 git 历史（提交 `d519151`）。删除前已把其中仅有的「现行 / 未决」内容接走：c2c「跨用户 steering 尚未真机验证」提示（`src/dispatch/README.md`）、持久化入站已知限制与入队 await 语义（`src/features/README.md`）、QQ 官方文档入口（根 `AGENTS.md`）。③ 模块 README、源码注释与测试里指向文档层的引用全部清理（约 120 处），并修正若干早已悬空的引用。守卫 `tests/agents-md-budget.test.ts`：硬上限 18KB → 10KB；移除只校验文档漂移的 `preferOver 与 docs/agents 记载一致` 用例（结论层断言保留）。**零行为变更**（`src/` 仅注释与一条日志文案改动）。

### 修复

- **#208 的另一半：流式已启动时，ask_user 题卡发送失败的纯文本兜底不再被流式早退吞掉（此前用户看不到任何问题）**。ask_user 的问题卡走框架的 **block reply**（队列 key `'block'` ⇒ deliver 的 `info.kind === 'block'`），而 `src/dispatch/dispatch.ts` 的流式早退块里承接文本的分支**只认 `'final'`**（`:1193`/`:1214`/`:1240`/`:1281` 要求 `kind === 'final'`，`:1267` 只对 `final`/`tool` 转发媒体，`:1284` 直接 `return`）⇒ `kind='block'` 的兜底正文**没有任何承接分支**；兜底文本的唯一发送点（`:1311` 的 `deliverReply`）在早退之后 ⇒ 被整体越过 ⇒ **文本没发出、没进 `pendingStreamFinalText`、无日志**，用户既没看到卡也没看到兜底。末尾的失败兜底也救不了（`:1683` 用 `streamingController.hasSentChunks` 判「流式已见」⇒ 前置文本已发过 ⇒ `deliveredVisible === true` ⇒ 不发提示）。
  - **实现（方案 B，最小改动）**：`deliverPayloadOnce` 里新增**函数内局部**标志 `let questionFallbackPending = false;`（每次 deliver 调用新建 ⇒ **无跨调用泄漏**），**两处置位**：① 单题——在 try/catch **汇聚之后**置位（同时覆盖 `cardResult.error` 与 throw 两条失败路径）；② 多题——在**唯一那个 catch** 里置位（同时覆盖 c2c 顺序发题的 throw 与群聊旧路径的 throw，不在多处重复置位）。流式早退守卫改为 `hasStarted && !shouldFallbackToStatic && !questionFallbackPending` ⇒ 置位时**放行**到默认路径，兜底正文经 `deliverReply` 发出（**不绕过 deliver-pipeline**：分块 / 防抖 / 媒体失败提示全部保留；**不伪造 kind**、不另开发送通道、不加 `message_reference`）。
  - **题卡成功时标志保持 false** ⇒ 早退行为一字不变（守卫不被永久旁路）；群聊旧路径「首卡成功、次卡失败」时兜底**只补未送达的题目**（首卡已由 `recordCard` 登记，不重复）。
  - **结算语义**：**成功走规则 1**（`visibleReplySent: true`，带真实 messageId / receipt，content = 实际发出的兜底正文）/ **失败仍走规则 4**（`undefined`）。⚠️ 这里**不清 `delivery.unobserved`**——它在题卡发送**之前**（单题约 `:895/:898`、多题约 `:1029/:1032`）就已置位，早退块内的置位只是重复置位；为了走到规则 5 而清 `unobserved` 会误伤前置流式文本的「结果未知」语义。
  - 守卫：`tests/ask-user-stream-fallback.test.ts`（7 例：主用例 = 流式已启动 + `kind='block'` + 题卡失败 ⇒ 中文兜底经 `deliverReply` 发出，并 spy 断言**未走 `absorbFinalText` rescue**（沿用 `kind:'final'` 会在 rescue 上假绿）；题卡成功 ⇒ 标志不置位、后续 block 投递仍早退；c2c 顺序发题失败 ⇒ 只补本轮那张题；群 legacy 部分成功 ⇒ 只补未送达题目、首卡不重复；结算：兜底成功走规则 1、兜底失败不返回规则 5）。

- **判死不再上抬观测 count：删伪造「已耗尽」证据的 `Math.max`（PR-3 阶段 3）**：`invalidateMsgIdQuota` 此前执行 `count = Math.max(count, 文档上限)`（评审 #86-F2 的「只升不降」）——count 低于上限时（如锚点只回复 2 次就过期判死）把 2 抬成 4/5，恰好伪造出 F2 要保住的「真实消耗证据」的反面。改为 count 原样保留。安全性：防回滚复活死锚点由 `dead` 标志承担（消耗/探测两侧先查 dead、rollback 拒绝死条目），与 count 数值无关；count 在死条目上唯一去处是 `getQuotaStats` 观测统计（src 内无生产调用方），行为零影响。守卫：`tests/quota-manager.test.ts` 增「count 低于文档上限不得上抬」用例，原「不回截超限计数」用例保持不变。
- **死锚点判定补 `40034036`（群锚点过期码）——此前整条「判死 → 剔除锚点 → 同内容转主动重发一次」的兜底链在真实过期场景下不会启动**。2026-12-13 实测：群锚点 T+61min 返回 `HTTP 400 / err_code 40034036 / "消息发送失败，回复的msgid已经过期,不能回复"`；而 `ANCHOR_DEAD_CODES` 此前只有 `{40034005, 40034128}` ⇒ 网关的 `anchorDead` 判定为 false ⇒ **不剔除锚点、不转主动重发，消息直接硬失败**（用户看到的是一条失败，而不是一条迟到的主动重发）。现在集合为 `{40034036, 40034005, 40034128}`：`40034036` 是实测码；`40034005`（旧文档口径的过期码）与 `40034128`（历史事故码）**保留**（平台实测从不返回 40034128，但删掉有破坏既有测试/行为的风险）。
- **网关的死锚点判定改用鸭子类型（`bizCode` 字段）而非 `instanceof ApiError`**：SDK 跨模块实例时 `instanceof` 不可靠 ⇒ 双实例场景下**漏判**死锚点 ⇒ 上面那条兜底链同样不启动。判定口径与 `quota-manager.isAnchorDeadError` 同源（该模块早就是鸭子类型实现，注释里已写明这个风险）。
- **拒绝「无 `receivedAt` 的重建」——不再回落 `now+TTL`（行为修正：从「静默放宽」改成「拒绝」）**：配额条目缺失（被容量控制淘汰等）时重建窗口需要真实接收时刻；旧实现缺 `receivedAt` 就回落 `now+TTL`——**把窗口起点静默搬到当下**、给出**超出平台真实窗口**的 `expiresAt`，结果是被平台拒绝，而本地毫无察觉（本地以为自己还在窗口内）。现在缺 `receivedAt` ⇒ **拒绝重建**（`canReply=false`）⇒ 该次发送降级主动（不硬失败、不假装窗口还在）。生产路径上 `receivedAt` 由 `features/passive-reserve.ts` 统一补齐（msgid-cache 登记的平台事件时间），因此「条目缺失」不再等于「窗口失真」；只有**连接收时刻都查不到**（登记与配额条目双双丢失）时才拒绝。
  - **顺带修掉一个真实断点**：`src/outbound/media-send.ts` 的媒体路径此前调 `checkAndConsumePassiveReplyQuota` 时**漏传 `receivedAt`** ⇒ 媒体发送在条目被淘汰后会重建出超窗窗口 ⇒ 平台拒绝。现在走统一入口，`receivedAt` 自动补齐。
  - **影响面**：任何「配额条目缺失且拿不到接收时刻」的被动发送会**降级为主动**（此前是「按 now+TTL 假装还在窗口内」→ 平台拒绝）。用户可见差异：这类消息**能发出去**（主动），而不是硬失败。

- **实现 `outbound.resolveTarget`，堵住 cron 定时任务投递绕过准入白名单的口子**：core 的出站目标解析（`dist/targets-resolve-shared-*.mjs`）在通道插件**没有**实现 `resolveTarget` 时走兜底分支——`to` 非空即放行，通道的 `allowFrom` / `groupAllowFrom` **完全不参与出站判定**（入站闸门 `src/middleware/access-control.ts` 只管入站）。12.10 起 core 自带 cron（定时任务），cron 的 `delivery.to` 直接走这条出站通路 ⇒ 任何能建 job 的一方（含被提示注入的 agent 自己，`grant.automations`）都能建一个 `delivery.channel=qqbot` + `delivery.to=<任意 openid 或群>` 的 job 把消息投出去，入站闸门形同虚设。
  - **实现**：`src/outbound/resolve-target.ts` 新增 `resolveQQBotOutboundTarget`，在 `src/outbound-adapter.ts` 的 outbound 对象上声明 `resolveTarget`（core 见到该钩子就不再走兜底分支）。**同步**返回 `{ok:true,to}` / `{ok:false,error}`——钉版 2026.12.10 的真实契约是**同步**钩子（不是 Promise）。
  - **口径与入站闸门同源**（`src/middleware/access-control.ts` 的 fail-open 口径逐字对齐，否则会误杀正常会话继承的投递）：**scope 分流**（c2c 查 `allowFrom`、群查 `groupAllowFrom`——core 只把 **DM 名单**交给插件，群名单必须插件自己从账号配置读）；**空名单 / 归一化后含 `*` ⇒ 放行**（空名单按**原始**长度判、纯空白条目不算空名单；通配按**归一化**名单判，`qqbot:*` 同样算通配）；`open` 放行、`disabled` 拒绝，其余（allowlist / pairing）走名单判定；归一化走 `utils/allow-from.ts`（与 core `formatAllowFrom` 钩子同向折叠）。
  - **mode 三态**：`explicit`（显式目标，最严）与 `implicit`（会话继承）一律走同一套名单判定（名单外一律拒绝）；`heartbeat` 额外认 core 显式给出的许可收件人（core 在心跳路径传 `allowFrom:[ownerId]`，只对 c2c 生效）与**非 id-like 的保留字面量**（core 只在非 heartbeat 模式下拒保留字面量）——避免误杀 core 的隐式 owner 心跳投递。
  - **放行时原样回传 `to`**：core 把返回值当投递目标用（`x = O.to`），改写目标形态会把消息投到别处。
  - **无 cfg ⇒ 拒绝**（无法核对白名单 ⇒ fail-closed）。
  - **守卫**：新增 `tests/outbound-resolve-target.test.ts`（26 例：c2c / 群两侧的 fail-open 矩阵与 access-control 逐条对齐、scope 分流的反向锁「DM 名单命中同 id 但群名单未命中 ⇒ 拒绝」、mode 三态、原样回传 `to`、无 cfg 拒绝、装配面「outbound 已声明 resolveTarget」+ 端到端接线）。
  - ⚠️ **已知边界**：`pairing` 模式下若运维同时配了**非空** `allowFrom`，则「只经 pairing store 放行、没进 allowFrom」的用户的**出站**投递会被本闸门拒绝（入站侧仍按 pairing store 放行）——core 的 `resolveTarget` 契约是**同步**的，读 pairing store 需异步 API，此处选择 fail-closed。

- **修正本仓 ambient 影子类型 `ChannelPluginOutbound` 的契约漂移**：`src/openclaw-plugin-sdk.d.ts` 把 `deliveryMode` 写成 `"direct" | "queued"`，钉版 2026.12.10 的真实契约（`openclaw/plugin-sdk/channel-core` 的 `ChannelOutboundAdapter`）是 **`"direct" | "gateway" | "hybrid"`**（**没有 "queued"**）——照旧写法会让人以为存在一个 core 不认的投递模式。同时把 `resolveTarget` 的真实签名补进该影子类型（同步钩子，返回 `{ok:true,to} | {ok:false,error}`）。⚠️ 本仓实际装配走的是**真实**子路径 `openclaw/plugin-sdk/channel-core`（`src/channel.ts` 从那里导入 `createChatChannelPlugin`）⇒ 出站对象的类型检查一直对着真实契约，这段只是本仓零散引用的影子声明。

- **配对运行时改走 ESM `import()`，修掉 12.10 引入的测试面全红**：12.10 新增依赖 `agentprofiles@0.2.0`——**ESM-only**（其 package.json 的 `exports` 只有 `import` 条件、没有 `require` 条件），且 openclaw 的 `conversation-runtime` 子路径会经 `built-in-*.mjs` 拉到它。插件原先用 `createRequire`（**CJS require**）加载 `openclaw/plugin-sdk/conversation-runtime` ⇒ 生产（Node 24 的 require(esm)）能过，但**测试运行器会把 openclaw 的 ESM 图降级成 CJS**（tsx 的 CJS hook）⇒ `require("agentprofiles")` 直接 `ERR_PACKAGE_PATH_NOT_EXPORTED`（"No \"exports\" main defined in .../agentprofiles/package.json"），`tests/dispatch-lifecycle.test.ts`（6 例）、`tests/ingress-evidence.test.ts`（17 例）、`tests/ingress-evidence-pairing-store.test.ts`（1 例）全红。
  - **改法**：`src/adapter/pairing.ts` 的模块加载从 `createRequire` 改为**惰性动态 `import()`**（一律走 ESM 解析，`import` 条件命中）——测试与生产同源，且不再依赖 Node 的 require(esm) 行为。tsup 的 CJS 产物里保留**真** `import()`（已核对 `dist/index.cjs`），不降级成 require。
  - **代价**：`PairingApi.buildReply` 从同步变异步（模块加载本身是异步的），唯一调用方 `src/middleware/access-control.ts` 改 `await`。配对的**语义**零变更（同一批函数、同一批实参）；加载失败仍在调用方的 try/catch 里降级（`access:pairing_error` / 「名单为空」降级）。
  - ⚠️ 12.10 的 `conversation-runtime` 仍导出 `readChannelAllowFromStore` / `upsertChannelPairingRequest` / `buildPairingReply` 三个函数（逐个核对）⇒ 配对链路的 API 面**未变**。

- **入站派发迁到 routed API：core 独占 message_sending / durable 分支 / delivery custody（issue #196）**：此前插件的入站回复走 **legacy** `runtime.channel.reply.dispatchReplyWithBufferedBlockDispatcher`（core 侧 mode=`legacy-dispatcher`）——插件自己拼 `dispatcherOptions.deliver`、自己挂 `runDispatch`，core 的 `message_sending` hook、durable 分支与投递结算全部绕开这条路径，未接入 routed delivery 契约。现在 `resolveTurn` 结果改成 **routed 形状**：`{ channel, accountId, cfg, route: { agentId, sessionKey }, ctxPayload, record, delivery: { deliver, onError }, replyOptions }`——core 见到结果里有 `route` 且**没有** `runDispatch` 时走 `dispatchRoutedChannelTurn`（mode=`routed-delivery`），插件只负责「把一条 payload 发出去」。连带口径：① `route.agentId` / `route.sessionKey` 同时决定 core 侧的 `routeSessionKey` 与 `storePath`（core 用与插件同一套 `resolveSessionStorePathCore` 口径算）⇒ `agentId` 必须与插件自算 storePath 时用的是同一个值；② `recordInboundSession` 交回 core 持有（core 用同一函数算 storePath），插件侧的 `resolveStorePath` 探针随之删除；③ `turnAdoptionLifecycle` 由 `replyOptions` 单点承载（core 从它派生 `runDispatchLifecycle`），并会在 **dispatch 被跳过**（outbound echo / bot-loop 保护）时也回调 `onAdopted`——两种情形的共同点是「turn 已终局、回复车道不会再有后续」，故都放行防抖链；④ `delivery.durable` **刻意不声明**——声明后 core 的 durable 分支会**绕过**插件的 deliver 接管 final payload，插件的流式 / ask_user 卡 / 进度卡会全部落空。
  - ⚠️ **issue 原文写错了 API 路径**：routed 入口是 `runtime.channel.inbound.dispatch`（core 侧 `dispatchRoutedChannelTurn`），`runtime.channel.inbound.dispatchReply` 是 **legacy**（`dispatchAssembledChannelTurn`）。插件**不直接调用** `inbound.dispatch`——core 在 `inbound.run` 的 resolveTurn 结果里读到 `route` 时内部就会走 routed 派发；插件侧只做**能力探测**（钉版基线 2026.11.12 必须有它，否则 resolveTurn 形状与 core 期望对不上）。
  - ⚠️ **不保留 legacy 回退**：仓库基线是 openclaw 2026.12.10，不再保留对更旧版本的回退（与既有约定一致）。
  - **守卫**：14 个既有测试文件的 fake runtime 迁到 routed 形状（`channel.inbound.dispatch` + resolveTurn 包装）+ `tests/dispatch-lifecycle.test.ts` 改断言 routed 形状（15 用例）。
  - ⚠️ **需真机验证**：流式（`streaming-parked-finalize` / `streaming-segment-model` / `stream-usage-footer`）与 room_event 群路径的**行为**是否与迁移前一致——契约级测试只能保证形状与调用序，真机行为需在真实 QQ 网关上确认。
- **出站失败语义改用框架错误类型：区分「没发出去」与「结果不明」（issue #194）**：此前发送失败被降级成返回值（`{ visibleReplySent: false }`）再抛成**裸 `Error`**——core 无法区分「确定没发出去（可安全重试）」与「发出去了但结果不明（不可重试）」；`visibleReplySent: false` 还会被 core 结算成 `suppressed`（把「失败」记成「有意不发」），裸 `Error` 则被判 `unknown`。durable 投递路径一开（#192 步骤 B），这个区分直接决定 core 的 durable 队列会不会**反复重试注定失败的发送**。现在：① 新增 `src/outbound/send-failure.ts`（`classifySendFailure` / `permanentLocalRejection` / `throwSendFailure`）——平台业务拒绝（`ApiError` 带 `bizCode`）与 HTTP 4xx ⇒ `not_dispatched`；网络中断（`httpStatus === 0`）/ 5xx / 非 `ApiError` ⇒ `unknown`（**保守**：宁可少重试，不可重复投递）；本地预检拒绝（账号未运行 / 被动配额耗尽 / 媒体源不可用）⇒ `not_dispatched` + `permanent`。② 发送失败一律**抛错**（`ChannelDeliveryResult` 没有失败分类字段，返回值表达不了失败）：`not_dispatched` ⇒ `PlatformMessageNotDispatchedError`（`permanent` 时带 `retryable: false`，core 判 `suppressed` 终态、不再重试）；`unknown` ⇒ 抛**原始错误**（core 判 `unknown`、不重试）。③ 「已发出部分内容后再失败」⇒ `createChannelPartialDeliveryError`（`openclaw/plugin-sdk/channel-inbound`），保留已接受部分的证据（正文先于 partial 错误送出）。守卫：`tests/send-failure-semantics.test.ts`（11 用例：分类口径 / 抛错类型 / partial delivery / permanent 终态）。
  - **PR #209 审查回归：部分投递证据在三条真实路径上有缺口**：③ 的「已发出部分内容后再失败」此前只在媒体已被接受时成立，下面三处都会把**已送达的内容**变成「可重试的未派发」⇒ core 重投 ⇒ 用户重复收到——(a) 默认媒体路径里随附正文成功未计入 `accepted`（媒体 not_dispatched + 正文成功 ⇒ `accepted=0`）；(b) `sendPayload` 路径完全没有 accumulator（媒体 / 失败提示已送达后正文失败 ⇒ 仍是裸 retryable not_dispatched，是相对改动前「裸 `Error` ⇒ unknown 不重试」的回退）；(c) 默认路径的「⚠️ 媒体发送失败」提示成功未计入 `accepted`（媒体失败 + 提示成功 + 无正文 ⇒ 提示在退避重试中反复发送）。统一口径：**任何用户可见内容被平台接受后再失败 ⇒ `accumulator.partialError`（保留已送达 id，core 记 `partial_failed`、不重试）**；什么都没送达时仍按分类抛（retryable not_dispatched / 原始错误）——「一律 partial」的过度修复由守卫用例挡住，否则本该重试的发送被永久放弃。守卫：`tests/media-partial-delivery.test.ts`（3）+ `tests/partial-delivery-regression.test.ts`（4，含两条守卫）；`tests/delivery-result.test.ts` 的「媒体失败 + caption 失败 + 提示成功」用例改断言为 partial（此前断言「不是部分投递」，与提示已送达的事实矛盾）。
- **message 适配器改由 SDK 原语构造，去掉死键 `message.outbound` + 声明 durable-final 能力（issue #192）**：`src/message-adapter.ts` 此前**手写** `ChannelMessageAdapterShape`，其中 `message.outbound` 是**契约里不存在的键**（`ChannelMessageAdapterShape` 没有 `outbound`），框架不会把 `base.message.outbound` 提升成 `base.outbound` ⇒ 这段出站实现**从未被框架取用**，是死键；手写形状还与 SDK 原语的 `send.*` / `durableFinal` 派生规则脱节。现在适配器改由 `createChannelMessageAdapterFromOutbound<OpenClawConfig>({ id: 'qqbot', outbound: qqbotChannelOutbound, live, receive })` 构造（**步骤 A：纯接线**），出站实现本体仍挂 `base.outbound`（`qqbotChannelOutbound`），`message` 侧只保留 SDK 原语桥接出来的 `send.*` 与 `durableFinal`。**步骤 B**：显式声明 `durableFinal.capabilities = { text: true, replyTo: true, messageSendingHooks: true }`——**刻意不**声明 media / payload / silent / thread（插件没有这四种形态的 durable 投递实现，声明了会让 core 按能力匹配走 durable 分支而实际落空）。**声明前后行为对照**：声明前 core 对 qqbot 恒判 `capability_mismatch`（durable 最终回复不受支持）；声明后 `text` / `replyTo` 形态的 durable 最终回复进入 core 的 durable 队列，`media` / `silent` / `thread` 形态仍如实判 `capability_mismatch`。守卫：`tests/message-adapter-capabilities.test.ts`（改用 `qqbotChannelOutbound`）+ `tests/message-adapter-durable-final.test.ts`（12 用例：声明前后对照 / 能力白名单 / 未声明形态如实判定 / SDK `verifyChannelMessageAdapterCapabilityProofs`）。
- **ingress resolver 携带配对存储读取，修 pairing 模式两侧口径分叉丢 custody（issue #197）**：`dmPolicy: pairing` 下，已通过配对存储批准的发送者，在 ingress resolver 侧被判未准入（`dm_policy_pairing_required`）⇒ 插件丢弃 admission evidence ⇒ 丢失 Gateway custody。根因：resolver 调用既没传 `readStoreAllowFrom` 也没传 `useDefaultPairingStore`，框架（`readChannelIngressStoreAllowFrom`）读不到配对存储；而插件自己的中间件（access-control 的 `checkPairingMode`）**是**读配对存储的（`getPairingApi().readAllowFromStore`）⇒ 两侧口径分叉：中间件放行 → resolver 判不准入。修法：`src/dispatch/ingress-evidence.ts` 的 resolver 调用携带 `readStoreAllowFrom`，缺省实现**与 `checkPairingMode` 同源**（同一个 `getPairingApi().readAllowFromStore`，`channel` / `accountId` 同参），两处口径不再分叉。读取抛错按「名单为空」降级（WARN 留痕）——resolver 侧拿不到名单 ⇒ core 判 `pairing_required` ⇒ evidence 照旧降级不阻断派发，绝不比中间件侧更严格。何时真正读由 core 自门控（`readChannelIngressStoreAllowFrom` 只在 direct + 非 allowlist/open 即 pairing 模式调用 reader，其余短路为空、自带 catch），插件无条件携带是安全的，单一代码路径。`ResolveIngressEvidenceParams` 相应增加 `readStoreAllowFrom` 注入口（对齐 `timeoutMs` 的测试注入惯例）。仍未解锁的边界不变：custody 真正生效还差 core 的 owner 绑定面门禁（#118）——本条修好后，一旦 core 开放 owner 绑定面，插件侧不再有缺口。守卫：`tests/ingress-evidence-pairing-store.test.ts`（契约 / core dist 语义忠实桩端到端 / 不放松准入 / reader 抛错降级 / allowlist·open·群场景 core 短路，10 用例）。
- **sendPayload 补齐媒体下发，修「按钮 + 图片 / 语音」只发文本的静默丢媒体（issue #193）**：`createQQBotChannelOutbound` 的 `sendPayload` 此前只读 `payload.text` 与 `payload.channelData`（取 keyboard），完全不看 `ctx.mediaUrl` / `payload.mediaUrls` / `payload.attachments` / `audioAsVoice`。而插件自己的 `renderPresentation` 会给带按钮的 payload 写入 `channelData.qqbot.keyboard` ⇒ 命中 core 的 `hasReplyPayloadContent({channelData})` ⇒ core 改走 `sendPayload` 分支 ⇒ **媒体与语音被静默丢掉，只发出文本 + 按钮**（无错误、无日志）。审批卡、ask_user 卡片、图文混排回复都可能命中。现在 sendPayload 内补齐媒体处理，口径与默认路径（deliver-pipeline）一致：媒体解析共用 `resolveMediaUrls`（`mediaUrls` → `mediaUrl` → `attachments`，同 URL 去重——两条路径对同一 payload 必须解析出同一组媒体）；**媒体先行、正文（+按钮）随后**（与框架 `sendTextMediaPayload` 及 deliver-pipeline 同序）；逐项调 `sendMediaWithQuota`；`audioAsVoice`（payload 级优先、顶层回退，对齐框架 `sendTextMediaPayload`）时显式 `mediaKind: 'voice'`——无扩展名的音频 URL 不再误判为文件卡片；**媒体失败不抛错**，按既有 `formatMediaFailureNotice` 口径回告（`⚠️ N/M 个媒体发送失败`），正文不得因媒体失败而丢失；正文发送失败照旧抛错（维持框架投递失败语义）。无按钮且无媒体的 payload 仍退化为普通文本发送（零行为差异），keyboard 且无媒体的原路径不变。`sendMediaWithQuota` 相应增加可选 `mediaKind` 透传（`SendMediaParams` 本就支持）。守卫：`tests/outbound-payload-media.test.ts`（核心场景、audioAsVoice、失败回告、四类回归）。
- **交付结果补 receipt / outcome：平台 id 进 receipt.parts，「有意不发」按 SDK 契约回传 suppression（issue #195）**：此前三处框架发送入口（`sendText` / `sendMedia` / `sendPayload`）统一返回 `{ channel: 'qqbot', messageId: result.messageId ?? '' }`——没有 `receipt`、没有 `outcome`；派发层 `DeliveryResult` 也只回 `{ messageIds?, visibleReplySent? }`。四点后果：平台消息 id 进不了 core 的 `receipt.parts`（只留在 resultIdentityKey 的 JSON）；「接受但无平台 id」与「有意不发」无法区分；派发层缺 `receipt` / `content` / `suppression`，core 只能用「准备好的 payload 文本」兜底终态观察。现在：① **三个发送入口统一经 `buildChannelDeliveryResult` 返回**——`receipt` 必填（`createMessageReceiptFromOutboundResults` 归一化；失败入口照旧抛错，receipt 只收平台已接受的发送；无平台 id 的接受发送进 `receipt.sourceResults` 留证——receipt kind 按形态归 text / media / card），新增 `messageIds`（全部平台 id，与 `receipt.platformMessageIds` 同源），`messageId` 取首个非空平台 id（legacy `OutboundDeliveryResult` 契约要求 string 必填，无 id 时沿用 `''` 兜底——「接受但无 id ⇒ no_identity、终态 `message_sent` 不发」是 SDK 文档明确的既有行为，omitted outcome 时不变，本条只是补 sourceResults 诊断留证；有意不发的 `outcome:'not_sent'` 语义不在本适配器表达——三个入口要么成功要么抛错，不存在静默跳过分支）。② **派发层 `DeliveryResult` 扩到 `ChannelDeliveryResult` 子集**（结算规则编号 1–6，与代码顺序一致）：规则 1（有观测到的同步发送成功）补 `receipt`（聚合全部成功子发送；ask_user 问题卡经 `recordCard` 登记，kind 归 card）与 `content`（本次调用最后一条成功发出的**正文**可见文本，含防抖首条文本；「⚠️ 媒体发送失败」等辅助提示（deliver-pipeline 与 forwardMediaUrls 两处回告）经 `sendText(…, { auxiliary: true })` 标记、参与发送结算但不冒充正文——receipt kind 相应按成功子发送形态三态判定 text / card / media，只剩辅助提示归 text）；规则 2（**同文本去重跳过 ⇒ 维持 `undefined`**：内容已在此前调用中可见，判 suppression 会让框架账本把该 final 结算成 missing）；规则 6（空 payload / turn 取消 / tool 纯文本摘要跳过——收集器为空且无未观测委托发送）从 `undefined` 改为 `{ visibleReplySent: false, suppression: { reason: 'no_visible_result' } }`——**有意不发**按 SDK 契约用 suppression 表达；规则 5（发送确实发生且全部失败）维持 `{ visibleReplySent: false }` 不带 suppression（发送失败 ≠ 有意不发）；规则 3 / 4（并入防抖窗口、流式承接等结果未知路径）维持 `undefined`；仍不回传 `finalization` / `deliveryIntent`。③ **ask_user 问题卡结果登记（审查 blocker 修复）**：单题卡 / 多题 sequential 首卡 / 多题逐卡此前经 `sendQuestionMessage` 直发、不经收集器，成功即 return ⇒ 被误判「有意不发」⇒ 框架结算 delivered-not-visible ⇒ ask_user 工具的投递要求恰为 `delivered`，否则抛 `ask_user prompt delivery failed`（审查员在导出树上实测复现）。现在三处成功路径 `delivery.recordCard(cardResult)` 显式登记（规则 1 接管，回传平台 id + kind card；复审用真实 SDK dispatcher 端到端实测：结算由 `delivered-not-visible` 回到 `delivered`）。收集器相应增加 `deliveredBodyTexts` / `cardSends` / `mediaSends` / `dedupSkipped` / `recordCard`。**收益边界如实说明（按钉版 2026.11.12 实测）**：钉版通用 reply-dispatch 结算（`resolveReplyDispatchDeliveryOutcome`）对 `suppression: no_visible_result` 与裸 `{ visibleReplySent: false }` **同判**（`delivered-not-visible` + shouldRetry，账本终态 missing）——「intentional suppression」账本概念属**发送层** payloadOutcomes（`status: 'suppressed'`），deliver 层字段在本版无独立行为差异，按 SDK 契约补齐语义、供后续 core 版本消费与诊断；`settleChannelDeliveryAttempt`（channel lifecycle）**会**读 deliver 返回的 `content` / `receipt` / `messageIds` 喂 `message.sent` 终态钩子——补齐后钩子拿到真实平台 id 与正文而非兜底。守卫：`tests/delivery-result.test.ts` 改写（receipt 形状 / platform id 透传 / content 取值与辅助排除（含 tool / forwardMediaUrls 路径）/ suppression 分支与去重边界 / ask_user 卡成功（单题+多题 sequential）/ tool 纯文本 / sourceResults 留证，25 用例）。

- **媒体事实改用官方归一化原语，移除已过期的 `Media*` 遗留兼容字段（issue #190）**：`src/dispatch/ctx-builder.ts` 此前**手写** media facts 的字段映射，并**额外**在 `ctxPayload.extra` 里投影 `MediaPath` / `MediaPaths` / `MediaTypes` / `MediaType` / `MediaUrls` / `MediaUrl` 六个**遗留兼容字段**。两处问题：① 遗留字段已过 openclaw 的 `removeAfter`（**2026-10-01**），官方文档明确新插件不应构造（`docs/plugins/sdk-channel-inbound.md`：「New plugins should not construct or read them」）；② **遗留数组与 `media` facts 数组下标不同源**——遗留数组只收录「有本地文件」的附件（`localMediaPaths` / `localMediaTypes`）或「下载失败走远端」的附件（`remoteMediaUrls`），而 `media` 收录**全部**附件，而 core 的 `resolveMediaFactsWithPrecedence` 按下标把两者合并 ⇒ 这两组数据一旦真正参与合并就会串位。
  - **改法**：归一化交给官方原语 `toInboundMediaFacts`（`openclaw/plugin-sdk/channel-inbound`，官方文档指定的媒体事实归一化入口），插件侧不再手写字段映射，也不再投影任何遗留字段——媒体事实**只走 `media` 数组**。官方原语的键集是 `MediaFact` 形状（`path` / `url` / `contentType` / `kind` / `fileName` / `sizeBytes` / `transcribed` / `messageId`），`transcribed` 恒为布尔（此前插件手写映射在未转写时**不带该键**，现为 `false`——core 侧两者等价，`resolveMediaFacts` 与 `projectMediaFacts` 都按 `=== true` 判定）。
  - **连带清理**：`ProcessedAttachments` 的 `localMediaPaths` / `localMediaTypes` / `remoteMediaUrls` 三个并行数组**删除**——它们**只为**投影上述遗留字段而存在，遗留字段移除后已无消费方。`src/middleware/attachment.ts` 相应只保留 `media` 一个结构化载体；`src/features/inbound-debounce.ts` 的 `mergeProcessedAttachments` 同步收窄（合批时 media facts 仍按消息顺序 concat，附件顺序与本地路径逐条保真）。
  - **行为影响**：**零行为变更**——本条是**清理 + 归一化口径归官方**，**不是**修复一个已发生的错配 bug。钉版 `2026.11.12` 实测（用 core 真实 `buildChannelInboundEventContext` 端到端复刻改动前的输入）：core 会**用 facts 重投影遗留字段并覆盖插件 `extra` 里的旧值**（`MediaPaths` 从 `["/tmp/img.png"]` 变成 facts 对齐的 `["", "/tmp/img.png"]`），随后 `finalizeInboundContext` 再 `stripLegacyMediaContextFields` 剥离 ⇒ 插件手写的遗留数组**从未参与按下标合并**，`ctx.media` 始终正确（语音事实不会拿到图片的 `path`）。`media` facts 的**内容**不变（同一批附件仍是同一组事实，只是归一化交给官方口径）。**不影响**正文装配（`- Images:` / `- Voice:` 元数据行读的是 `imageUrls` / `transcripts`，未动）、不影响出站媒体发送。**无需改配置。**
  - **守卫**：`tests/ctx-media-facts.test.ts` 改写为断言官方归一化后的形状（逐字段断言，不再整对象 `deepEqual`），并新增一条**反向锁**——`ctxPayload` 与 `extra` 都不应再出现六个遗留字段（任何回潮必红）；反向锁的 mock **刻意携带已被删除的三个旧平行数组**，否则「条件投影」形态的回潮（基线原代码）条件恒为 falsy、投影分支不进、用例会误报通过（已实测：补齐后注入基线代码，该用例如期变红）。

- **QQ 官方 SDK 1.0.4 → 1.1.0（无 breaking change），并修掉升级带来的两个回归**：
  - **依赖**：`@tencent-connect/qqbot-nodejs` 提到 `^1.1.0`（lockfile 同步）。1.1.0 未封装任何平台新能力，发送面不变，插件全部 30 个 SDK 子路径照常可用；**唯一影响运行时语义的行为变化是关闭码 `4009` 的处理**：1.0.4 清 session（退化成 IDENTIFY 新会话，丢离线消息），1.1.0 保留 session 走 RESUME（按 `seq > lastSeq` 补发离线消息）。补发事件体与首发完全一致（`messageId` 取自 `d.id`、`msgIdx` 相同），插件 `src/middleware/inbound-guard.ts` 的去重 key（`accountId:kind:messageId:msgIdx`，TTL 30 分钟、存 `globalThis` 进程级、跨 gateway 重建保留）挡住重复处理——**无需改代码**。
  - **回归一（重连次数上限）**：1.1.0 的 `MAX_RECONNECT_ATTEMPTS` 默认值从 100 变成 `Infinity`。插件没有自己的重连循环（`gw.start()` 全程挂在 `bot.start()` 上），无限重连会让「重连耗尽 → `start()` reject → 框架感知失败并重启」这条兜底失效（退避末档 60s 无尽循环）。修法：构造 `QQBot` 时显式传 `reconnect: { maxAttempts: 100 }`——100 = 1.0.4 的默认值，恢复升级前语义，不引入新的调参口径。
  - **回归二（`disconnected` 事件）**：SDK 1.0.5 起新增 `disconnected` 事件，插件此前没监听，长断线期间 status 里的 `connected` 一直是旧值 `true`（对外谎报「已连接」）。修法：网关接住该事件并回调上层，lifecycle 按**现有 status 口径**（不新增状态位）把 `connected` 置回 `false`——`ready`/`resumed` 会再置 `true`，`running` / `lastConnectedAt` 不动。终态失败（`willReconnect=false`）的 `lastError` 仍由启动失败路径统一写，不重复维护。
  - **启动失败处理**：1.1.0 的 `bot.start()` 在启动失败（重连预算耗尽 `GATEWAY_RETRY_EXHAUSTED` / 不可重试关闭 `GATEWAY_FATAL_CLOSE` / 令牌获取失败）时以 `GatewayError` reject。插件此前没有 try/catch；现在记 error 日志 + 走既有 `onError` 口径（写 `status.lastError`）后**继续向上抛**——框架的通道启动任务靠这个 rejection 判定「启动失败」并进入重启监督（吞掉只会得到无信息量的「channel exited without an error」）。
  - **Node 版本口径**：SDK 1.1.0 的 `engines.node` 抬到 `>=20`，插件 `tsup.config.ts` 仍是 `target: 'node18'`。**不改**：① 唯一宿主 openclaw 自身要求 `node >=24.16.0 <25 || >=26.1.0`（CI 也是 Node 24），SDK 的 `>=20` 下限在实际运行时早已满足；② esbuild 的 `target` 只约束**产物语法**降级，不决定运行时 API 可用性，保留 `node18` 不会让 SDK 的新语法/API 失效；③ 改 `target` 属构建口径变更（影响已发布产物的语法基线与根 AGENTS.md 的「tsup 产物目标 node18」），不在本次升级范围内。升级后 `npm run build` 实测通过（产物语法基线未变）。
  - **守卫**：`tests/sdk-1.1.0-reconnect-status.test.ts`（6 例：SDK 默认已是无穷、插件显式钉 100、`disconnected` 事件接线、status 补丁只翻 `connected`、启动失败原样抛出、`onError` 与日志口径）。

- **媒体 source 的远程 URL 判定统一到 `isRemoteHttpUrl`，堵住「是否走 SSRF 校验」被绕过的口子——v3.1.3 记的「暂不加固」结论已作废，现已加固**。v3.1.3 的「已知限制」里写过「媒体 source 的 SSRF 防护实测可被绕过——本次决定暂不加固」，当时的判断是「这是『假防护』而非『无防护』」，并把触发器（出现「先下载再上传」的媒体路径 / source 可信度假设改为「不可信」/ 出现提示注入可触达外部内容的部署形态）与届时做法（`new URL()` 解析式判定 + 校验与消费共用同一份解析结果）记入了 `AGENTS.md`。**该结论现已作废**：修复已经落地，防护已加固，本插件不再处于「假防护」状态。落地提交 `364a365`（提交标题是守卫测试，修复写在 commit body 里）。
  - **问题（原先可绕过）**：远程 URL 的判定原先是**前缀匹配**（`source.startsWith('http://') || source.startsWith('https://')`）⇒ `HTTPS://x`（大写 scheme）、`http:/x`（单斜杠）、` http://x`（前导空白）、`http:\\x`（反斜杠）这些形态**不被识别为远程** ⇒ 不进 `validateRemoteUrl` 的 SSRF 校验；而平台侧的 URL 解析器会把它们**归一化成同一个 `http://` 绝对 URL** ⇒ **「是否走 SSRF 校验」这一层被绕过**，内网地址拦截可被原样绕过（这正是 v3.1.3 记录的那条实测结论）。
  - **实现**：判定统一到 `src/utils/ssrf-guard.ts` 新增的 `isRemoteHttpUrl`——用 WHATWG `URL` 解析（先 `trim()`，再用 scheme 正则快速排除无 scheme 的本地路径 / 纯 base64 / 空串），只看 `new URL(trimmed).protocol` 是否落在 `http:` / `https:` 白名单内 ⇒ **「是否远程」从此只有一个事实源**，判定与校验、消费共用同一份解析结果。原先散落的前缀判定全部改走它：`src/outbound/media-send.ts`（**媒体路径**命中远程分支后先 `trim()` 再 `validateRemoteUrl`；**语音源**命中远程分支后只 `trim()`、**不走 `validateRemoteUrl`**⇒ 该路径没有本地 SSRF 校验，远程语音 URL 最终随 `uploadMedia` 的 `body.url` 交给平台抓取，插件不本地下载它）、`src/outbound/outbound-service.ts`、`src/outbound/local-file-router.ts`、`src/gateway/qqbot-gateway.ts`。本地文件读取面（`file://` / 绝对路径 / `~` / `./` / `C:\` 走 realpath + 根目录白名单）**不受影响**。
  - **顺带**：`ssrf-guard` 的 DNS 解析失败告警改用 `createPluginLogger`（原先是 `console.warn`，绕过插件日志的前缀与脱敏口径）；其后两次收尾（`9fc297c` 惰性创建 logger、`8fbb70b` 改为无状态按次创建）**无用户可见行为**——模块顶层实例化 logger 会让「导入 ssrf-guard」变成有副作用的运行时调用。
  - **守卫**：`tests/ssrf-remote-detection.test.ts`（远程 URL 判定面 + SSRF 校验面 + 源码级前缀判定 lint）。

- **SSRF 校验收口到网关：语音 / 视频 / 文件 / 图片与公开 API 导出面此前**都不**校验远程地址——同一个内网链接走媒体路径被拦、走其它分支却原样交给平台抓取**。上一条把「是否远程」的判定统一到 `isRemoteHttpUrl` 后，**判定层**口径一致了，但**校验层**仍只有一条路径在做：`src/outbound/media-send.ts` 的 `resolveMediaPath`（媒体路径命中远程分支 ⇒ `validateRemoteUrl`）。而**语音源**（`resolveVoiceSource`）、`src/outbound/outbound-service.ts` 的语音 / 视频 / 文件 / 图片分支、网关的四个公开发送方法（`sendMedia` / `sendVoice` / `sendVideo` / `sendFile`）**都只做 `trim()` 与分类、不校验** ⇒ 同一个指向内网地址的远程链接，走媒体路径会被拦，走语音或 `outbound-service` 那几条分支会**原样随 `bot.uploadMedia` 的 `body.url` 交给平台抓取**。
  - **实现（网关收口 + 全口径）**：网关里四个公开发送方法**全部**汇进私有的 `sendRichMedia`（`src/gateway/qqbot-gateway.ts`）——它就是富媒体的**唯一收口点**（`src/` 下 `bot.uploadMedia` / `bot.sendMedia` 的调用**只有**该方法体内那两处，没有别处绕过它）。现在在 `sendRichMedia` 的**最前面**（早于任何上传 / 发送尝试）加校验：若 `source.url` 存在且是远程 http(s)（判定仍用 `isRemoteHttpUrl` 这唯一事实源）⇒ `await validateRemoteUrl(source.url)`。**媒体路径的早校验保留不动**（它在 `reservePassiveReplyQuota` 之前 ⇒ 被拦时不烧被动额度、不消耗锚点；代价是媒体路径会做两次 DNS——QQ 官方域名免 DNS，开销很小）。语音 / 视频 / 文件 / 图片与公开 API 导出面（`src/outbound/outbound-service.ts` 的模块级 `sendMedia`）由此**一律同口径**。
  - **拦截语义（拒绝即失败：不降级 / 不重试 / 不重复投递）**：① 校验发生在 `messageReference` 分支的 `try` **之前**——那个 `catch` 会在上传失败时「去掉引用重发」，被拦的地址绝不能被换个姿势再发一次；② 拦截错误用仓库既有的**永久性本地预检拒绝**语义（`src/outbound/send-failure.ts` 新增 `SsrfBlockedError extends PlatformMessageNotDispatchedError` 且 `retryable: false`）⇒ 框架判「确定未派发 + 终态不重试」（`isPlatformMessageRejectedError` 命中）；插件内部把它归为 `not_dispatched` + `permanent`（`resolveSendFailure`），**未登记业务码仍一律 `unknown` 的既有分类口径不动**；③ 拦截错误带鸭子类型标记 ⇒ `media-send` 的「语音失败 → 降级成文件」兜底**不触发**（同一个被拦地址换个媒体类型仍是内网，二次尝试只会重复失败、还多烧一次主动预算）；④ 网关的死锚点兜底（`retryOnDeadAnchor`）不触发（拦截错误无业务码）；⑤ 被拦时打可定位的错误日志（入口媒体类型 + URL + 拦截原因）。
  - **行为收紧（如实告知）**：**以前能发出去、但解析到内网地址的远程链接，今后一律被拒**（消息发不出去、报错）——包括经公开 API（`outbound-service` 的模块级 `sendMedia` 等）调用插件的调用方；本地路径 / `data:` URL / base64 **不受影响**。
  - **边界（如实说明，不是「SSRF 已解决」）**：插件**不本地下载**远程媒体（地址最终随 `bot.uploadMedia` 的 `body.url` 交给平台抓取）⇒ 本校验是「交给平台之前确认地址不是内网」，**降低**风险但**不是根治**——校验与平台抓取之间存在 **DNS rebinding 时间窗**（域名在校验后改指内网）；QQ 官方域名**免 DNS 直接放行**；**DNS 解析失败不阻塞**（只告警放行，与既有语义一致）；判定面（是否远程）仍以 `isRemoteHttpUrl` 为唯一事实源，入站侧判定语义相反、本次不动。
  - **守卫**：`tests/ssrf-remote-detection.test.ts`（45 → 67 例：四个网关方法 + 公开 API 导出面「远程内网地址 ⇒ 被拒且没有任何上传 / 发送」、带引用回复不被吞成「去掉引用重发」、QQ 官方域名放行、DNS 解析失败不拦、域名解析到内网被拦、本地路径 / data URL 不受影响、被拦时不烧被动额度（媒体路径早校验 + 公开 API 额度回滚）、语音被拦不降级成文件；源码级 lint：任何把远程 URL 交给 `bot.uploadMedia` / `bot.sendMedia` 的路径都经过校验，四个公开发送方法全部经过 `sendRichMedia` 收口点）。另：`tests/message-reference-quote.test.ts` 与 `tests/passive-anchor-policy.test.ts` 加了 **DNS 桩**（网关收口后媒体发送会做 DNS 解析 ⇒ 用例固定解析到公网 IP，不再依赖真实 DNS——否则离线 / 慢 DNS 环境会把这些用例变成测超时）。

---

## [8.0.0] - 2026-12-08

v8.0.0 = **插件回归「纯消息通道」形态**（移除全部 `/bot-*` 斜杠命令、指令面板同步、3 个内置 agent 工具与频道 skill）+ **移除凭据暂存备份机制** + **移除死配置 `urlDirectUpload`** + **移除上游遗留的主动发送 / 广播面** + **删除群内存合批路径与 `coalesce.maxHoldMs` 配置键**（以上 5 项为 Breaking，故升 Major）+ **群入站统一到单一路径**（持久化不可用时直发交框架会话队列，不再回落内存合批）+ **全仓模块级状态迁移到 `sharedState`**（修「插件被加载两次时状态分裂」）+ **群准入策略默认值统一为 `allowlist`** + **声明 `security` 适配器**（`openclaw security audit` 可读到本通道 DM 准入策略）+ **一批真修复**（c2c / 群消息排序改本地到达戳、批次指纹改全量内容哈希消除幂等键碰撞、入站队列初始化失败可重试、已知用户记账改异步去抖落盘、账号解析热路径零同步读盘、日志脱敏全量接入、审批 native runtime 迁 `*Async` 变体）。

> ⚠️ **升级前必做**：从 `openclaw.json` 删除 `channels.qqbot.commands`、`channels.qqbot.urlDirectUpload`（含 `accounts.<id>` 段）、`groupCoalesce.maxHoldMs`（含 `accounts.<id>` 段与 `groups.<id>` 段）——**残留任一键都会被框架拒收，网关起不来**。详见下方各 Breaking 条目。

### ⚠️ 破坏性变更（Breaking）：移除全部 `/bot-*` 斜杠命令、指令面板同步、内置 agent 工具与频道 skill

本条是一次**破坏性移除**：插件回归「纯消息通道」形态，不再向框架注册任何工具、不再提供任何内置斜杠命令、不再附带 skill。升级前请通读下面的迁移指引。

- **移除全部 `/bot-*` 斜杠命令与 QQ 指令面板同步**：`/bot-approve` / `/bot-clear-storage` / `/bot-group-always` / `/bot-group-info` / `/bot-help` / `/bot-logs` / `/bot-me` / `/bot-pairing` / `/bot-ping` / `/bot-streaming` / `/bot-version` 全部删除（`src/commands/**` 整目录），`src/features/command-panel.ts` 的指令面板同步（`/v2/panels`）一并退役。QQ 客户端的指令面板不再由插件维护——面板里残留的旧指令项点击后只会把文本填进输入框、发送后按普通文本进框架（无对应命令即无响应）。
  - **迁移**：审批管理改用 openclaw 框架侧审批流（按钮审批不受影响）；群 @ 触发开关改配置（账号级 `defaultRequireMention` / 群级 `groups.{groupId}.requireMention`）；流式开关改配置（`streaming.mode`：`partial` 开 / `off` 关，仅 c2c 生效）——**必须显式写 `mode`**：判定是 `mode !== 'off'`，写成 `streaming: {}` 会被判为开启；`sendMode`（`stream` 默认 / `static`）仅 `mode=partial` 时生效。原 `/bot-streaming` 会同步改写内存配置、立即生效；改为改配置后由框架的 `channels.qqbot` 配置重载生效（插件声明了 `reload.configPrefixes`），未启用配置热重载的部署需重启网关。配对码审批改用 `openclaw pairing approve qqbot <code>`（配对挑战文案由框架生成，已不再追加插件自有的 `/bot-pairing` 提示）；延迟诊断看 `openclaw logs`；`/bot-clear-storage` 原本清理的是 QQBot 下载目录（`getQQBotMediaDir('downloads')`），需要时在网关所在机器手动删除该目录。
- **移除 3 个 agent 工具及 secret-input 链路**：`qqbot_platform_api`（平台 REST 通用调用）、`qqbot_remind`（定时提醒）、`qqbot_secret_input`（聊天密钥输入）不再注册；`src/tools/**`、`src/middleware/secret-capture.ts`、`src/features/secret-input-store.ts` 一并删除，`openclaw.plugin.json` 的 `contracts.tools` 与 `skills` 声明同步移除。
  - **迁移**：定时提醒改用框架 `cron` 工具；密钥写入改用 `openclaw secrets` CLI；QQ 平台 REST API 不再随插件提供调用工具（SDK `bot.api` 通用网关仍在，但插件侧无暴露面）；频道/子频道 API 的 skill（`skills/qqbot-channel`）一并移除，见下条。
- **移除 `skills/qqbot-channel`**（频道 API skill：notes / posts / schedules）：宿主 AI 不再加载该 skill。
- **配置面**：账户级配置键 `channels.qqbot.commands`（`commands.native`，指令面板开关）随面板同步退役，manifest schema 已同步删除，插件不再读取该键。⚠️ **残留该键会被框架拒收**（钉版 2026.11.12 实测：`openclaw config validate` 报 `must not have additional properties: "commands"`，网关 `loadConfig` 抛 `InvalidConfigError` ⇒ 网关起不来）——**升级前必须从 `openclaw.json` 删除**。框架会把插件 manifest 的 `channelConfigs.<id>.schema` 登记为该通道的校验 schema 并强制校验未知键（`additionalProperties: false`），不是「未知键被忽略」。
- **无需改配置的用户**：若你从未用过 `/bot-*` 命令，本次升级**不需要改动 `openclaw.json`**——`/bot-streaming`、`/bot-group-always` 当年写入配置的值（`streaming.mode` / `defaultRequireMention`）继续生效，流式与群 @ 行为不变；只是今后切换这两个开关要直接改配置（命令入口已移除）。
- **不受影响的能力**：ask_user 按钮问答、命令执行审批（按钮流）、房间事件、群合批、流式回复、STT/TTS、进度卡、typing、Webhook/WebSocket 双传输、用户输入 `/` 开头文本的通用斜杠旁路（openclaw 原生文本指令仍正常路由）均保持不变。

### ⚠️ 破坏性变更（Breaking）：移除凭据暂存备份机制

- **移除凭据暂存备份**（`src/features/credential-backup.ts` 删除）：网关启动后不再把 `appId` + `clientSecret` 明文快照到 `~/.openclaw/qqbot/data/credential-backup/current.json`，启动期也不再从该快照自动恢复凭据（issue #143）。
  - **迁移**：此前依赖「配置热更新被打断后自动恢复凭据」的用户，需重新执行凭据配置（`openclaw channels add --token "appid:secret"` 或 `clientSecretFile`）；遗留的 `~/.openclaw/qqbot/data/credential-backup/current.json` **不会被自动删除**，请手动删除（其中是明文 secret）。
  - **语义变化**：配置里只有 `appId`、既无内联 secret 也无 `clientSecretFile` 的账号，现在**不再被视为已配置/可运行**（`isConfigured` 返回 false、`inspectAccount` 的 `secretStatus` 为 `missing`）；`resolveQQBotAccount` 及其调用链**不再有任何同步读盘**（issue #140 红线随之满足）。
  - `config.inspectAccount` 仍是只读巡检面（不 materialize 凭据）；内联密钥与凭据文件强制互斥、`secretStatus` 三态语义不变（`configured_unavailable` 现在只来自 `clientSecretFile`）。

### ⚠️ 破坏性变更（Breaking）：移除死配置 `urlDirectUpload`

- **移除配置键 `channels.qqbot.urlDirectUpload`（含 `accounts.<id>.urlDirectUpload`）**（issue #141）：该键此前在配置面被完整声明（TS 类型 + manifest schema 三处 + Control UI 提示），UI 帮助文案还承诺「失败自动回退为下载后 Base64 上传」——但插件侧**从未实现**（`src/` 内除类型声明外零引用；`src/outbound/media-send.ts` 只在**调用方本来就给** base64 / data URL 时才走 base64，**没有**「公网 URL 失败 → 下载后转 Base64 上传」这条回退路径）。用户按 manifest / UI 配置该键**完全无效**，是一句假承诺。
  - **升级指引（必须执行）**：升级前从 `openclaw.json` **删除** `urlDirectUpload` 键——顶层 `channels.qqbot.urlDirectUpload` 与 `channels.qqbot.accounts.<id>.urlDirectUpload` **两处都要删**。该键此前从未生效，删除后**运行行为不变**（公网 URL 仍按原路径交给 SDK 直传）；但**残留该键会被框架拒收**：框架把插件 manifest 的 `channelConfigs.<id>.schema` 登记为该通道的校验 schema 并强制校验未知键（钉版 2026.11.12 实测）——`openclaw config validate` 报 `channels.qqbot: invalid config for plugin qqbot: must not have additional properties: "urlDirectUpload"`，网关启动路径 `loadConfig` 直接抛 `InvalidConfigError` ⇒ **网关起不来**。
  - **配置面同步**：`src/types.ts` 与 `openclaw.plugin.json` 的三处（顶层 schema / `accounts.<id>` schema / `uiHints`）已全部移除。
- **新增通用守卫：manifest 声明的每个配置键必须在插件实现内有对应读取**（`tests/manifest-config-schema.test.ts`）：键集合取 manifest schema **递归全量**（顶层 + `accounts.<id>` + `groups.<id>` + 各嵌套块），扫描面为 `src/**` 实现文件 + 仓库根 `*.ts`（排除 `*.d.ts`），判定前按语法边界剥离注释 / 字符串 / 正则字面量与 `interface`·`type` **声明体**（模板字面量 `${}` 插值保留）——因此「键只躲在类型声明里」会被判为**未实现**，正是 #141 的形态。豁免清单显式且被锁死（当前仅 `defaultAccount` 与 `mediaMaxMb`：都是框架侧消费、插件零读取，证据路径见测试内注释）。

### ⚠️ 破坏性变更（Breaking）：移除上游遗留的主动发送 / 广播面（两个运维脚本 + 读账本 / 发送导出）

按 issue #172 方案 A 移除 fork 前上游遗留的「读账本 + 发送」半边——仓库主人已核实本仓库不使用主动发送 / 广播整套能力（#147 B4 因此不适用，PR #171 已关闭）。

- **移除两个运维脚本**：`scripts/send-proactive.ts`（主动消息 CLI）与 `scripts/proactive-api-server.ts`（主动消息 HTTP API）。两者在 main 上本就起不来——它们 import 的 `../src/proactive.js` 早在 `7a59a2c`（模块迁往 `src/features/proactive.ts`）就已不存在，运行即 `ERR_MODULE_NOT_FOUND`，属纯死代码。
- **移除 6 个导出函数**：`src/features/proactive.ts` 的 `sendProactive` / `sendProactiveMessageDirect` / `broadcastMessage`（主动发送 / 广播）与 `listKnownUsers` / `getKnownUser` / `getKnownUsersStats`（账本查询），以及只被它们使用的 3 个类型 `ProactiveSendOptions` / `ProactiveSendResult` / `ListKnownUsersOptions`。随删的还有只服务于查询面的内部同步读盘 helper（`ensureLoadedSync` / `readKnownUsersSyncBestEffort`）——模块自此**零同步文件 IO**。
- **影响面：运行时无行为变化**。写账本半边完整保留：`recordKnownUser` 仍逐条入站记账（`src/gateway/event-handlers.ts`）、去抖落盘 `known-users.json` 继续维护（`src/runtime.ts` 退出冲刷不变）；无配置键变化；每日主动预算观测 `proactive-budget.ts` 是独立模块，不受影响（网关无锚点发送的预算记账照旧）。新增守卫 `tests/proactive-send-removed.test.ts` 防上游 re-sync 回潮。
- **升级指引**：若你此前依赖这两个脚本或导出函数做主动发送 / 广播，需自行实现（本仓库不再提供；QQ 平台侧「无锚点主动发送」的框架能力不受本条影响——那是网关出站路径，与被删的运维面无关）。
- 关联：#172（方案 A；写账本半边 11 处 `shared-state:todo(#172)` 的迁移由后续 PR 处理）、#147 B4（不适用）、#171（已关闭）、#149。

### ⚠️ 破坏性变更（Breaking）：删除群内存合批路径与 `coalesce.maxHoldMs` 配置键

issue #153 的单一路径决策（见上方「持久化入站不可用时，群消息改为直发交框架会话队列」条目）落地为代码删除：内存合批回落路径（PR #71 第一代方案，#107 落地持久化队列时留下的兜底）整体移除。

- **删除 `src/features/group-merge.ts`**：内存合批路径（`enqueueGroupInboundMessage` / `flushGroupMergeQueue` / `flushAllGroupMergeQueues` 等）不再有任何调用方，代码整体删除。仍被 durable 路径使用的 4 个共享件原样迁到新模块 `src/features/group-inbound-shared.ts`（`isBypassGroupItem`、`buildIngressParticipants`、`DEFAULT_GROUP_MERGE_MAX_BATCH_SIZE`、`GROUP_MERGE_MAX_BODY_CHARS`——判定语义与容量常量逐字不变；`ingress-batcher.ts` / `ingress-payload.ts` 改从新模块 import）。`src/runtime.ts` 退出冲刷摘除 group-merge 段（c2c 防抖冲刷、持久化入站冲刷、已知用户账本冲刷保留）。`src/features/group-session-busy.ts` 保持现状（只写不读：`markGroupTurnStarted` / `markGroupTurnFinished` 仍由 dispatch 调用，`isGroupBusy` / `onGroupIdle` 不再有调用方——清理随 issue #178 的 dispatch 切分）。
- **移除配置键 `coalesce.maxHoldMs`（含 `channels.qqbot.groupCoalesce.maxHoldMs`、`channels.qqbot.accounts.<id>.groupCoalesce.maxHoldMs`、`groups.<id>.coalesce.maxHoldMs`（顶层与账号段））**：该键只被内存合批路径读取，durable 路径上没有合法语义（「持有期」由 durable lane claim 决定）。`src/types.ts` / `src/config.ts` 默认值与级联 / `openclaw.plugin.json` 四处 schema / README 双语文档同步移除。
  - **升级指引（必须执行）**：升级前从 `openclaw.json` 的上述四处删掉 `maxHoldMs` 键。**残留该键会被框架拒收**（框架把插件 manifest 的 schema 登记为通道校验 schema 并强制校验未知键，`additionalProperties: false`）⇒ 网关起不来。从未配过该键的用户无需任何改动。
- **行为影响**：正常路径（持久化可用）零变化；持久化不可用窗口由 PR-A 已改为直发交框架会话队列，本条只是把死代码与死键清掉。
- 守卫：`tests/group-ingress-degraded-dispatch.test.ts` 的反向锁扩到全 `src/`（不得出现内存合批入口名与 `group-merge` 模块引用，`group-merge.ts` 文件不得存在）；新增 `tests/group-inbound-shared.test.ts`（共享件单元 + 新模块零依赖反向锁）；`tests/group-merge.test.ts` / `tests/group-merge-redaction.test.ts` 删除（durable 侧脱敏等价覆盖见 `tests/ingress-queue.test.ts`「日志脱敏」组）。

### 修复

- **入站/群链路模块级状态迁移到 `sharedState`（issue #147 B2 C3 S1）**：`src/features/ingress-queue.ts`（`handles` / `permanentlyUnavailableAccounts` / `initRetryStates` / `handlers`）、`src/features/inbound-debounce.ts`（`debouncers` / `announced` / `activeCompletions`）、`src/features/group-merge.ts`（`debouncers` / `activeCompletions`）、`src/features/group-session-busy.ts`（`inflight` / `idleListeners`）、`src/features/webhook-dispatch-tracker.ts`（`byAccount` / `nextDispatchId` / `currentDispatchScope`）、`src/features/outbound-echo-store.ts`（`seen`）、`src/features/typing-refresh.ts`（`listeners`）、`src/typing-lifecycle.ts`（`activeTypingSessions`）、`src/middleware/inbound-guard.ts`（`dedupSeen`）共 9 文件 18 处此前是裸模块级 Map / Set / 可变 `let`——插件在一个进程里被加载两次（jiti / 二次加载产生另一个模块实例）时各持一份、互相看不见，双加载后果：入站去重表分裂 ⇒ 重复推送放行；c2c 防抖注册表分裂 ⇒ 同会话两份缓冲、合并与顺序错乱；账号入站句柄单例分裂 ⇒ 同账号两条 drain 循环抢同一队列；群忙闲计数分裂 ⇒ 合批冲刷时机错乱；出站回声表分裂 ⇒ bot 自己的消息被当真实入站处理；webhook 派发 id / scope 分裂 ⇒ 在途等待漏拍。现统一迁到 `sharedState`（`src/utils/shared-state.ts`，挂 `globalThis[Symbol.for('openclaw-qqbot.<key>')]`，跨模块实例同一份）；3 个可变 `let` 改共享 holder（语义逐字保持：`handlers` 可被测试钩子置回 null、`nextDispatchId` 从 1 起单调递增、`currentDispatchScope` 的同步窗口进清语义不变）。**零行为变更**（单实例下；全部整体重赋值点已逐一排查——9 文件内不存在 `x = new Map()` 形态，均为方法调用与字段读写，`.clear()` 语义保持）。既有测试钩子（`resetIngressStateForTest` / `resetC2CInboundDebouncersForTest` / `resetGroupBusyStateForTests` / `clearInboundGuardDedup` / `clearOutboundEchoStore` / `resetWebhookDispatchTrackerForTest` 等）照常可用（作用于共享实例）。新增守卫 `tests/inbound-group-state-shared.test.ts`（双实例行为级：去重跨实例可见、同会话两实例同一防抖器、同账号两实例同一入站句柄、群忙闲计数跨实例可见、回声表跨实例可见，外加既有 `_resetX` 钩子作用于共享实例的反向锁）。**无需改配置。**
- **单次 dispatch 内群配置只解析一次**（issue #147 B5）：`src/dispatch/dispatch.ts` 的 `dispatchToOpenClaw` 此前对 `resolveGroupConfigFromAccount(account, envelope.groupId)` 调用两次（前段算群合批 `queueModeOverride`、尾段算群历史 `historyMode`）——该函数每次全量重建 `ResolvedGroupConfig`（`coalesce.*` 走 4 级 `??` 级联：群级 → `*` 通配 → 账号级 → 默认；`historyMode` / `historyLimit` 走 3 级：群级 → `*` 通配 → 默认），同一 dispatch 内重复计算；且两处分支条件明明等价（`isGroup ≡ envelope.chatScope === 'group'`，`envelope` 为 `const` 不再赋值），「两处读到同一份配置」却只靠巧合而非约定，没有守卫锁住「只解析一次」。现改为只在 `queueModeOverride` 构造处解析一次、群历史收尾复用同一份结果（两处分支条件等价，收尾分支内复用值必非空）。**零行为变更**（等价性已核实：配置不变的前提下逐态等价）。新增守卫 `tests/dispatch-group-config-single-resolve.test.ts`（源码级：调用点恰好 1 处；反向锁：合成源码自检断言能红）。**无需改配置。**
- **群 durable 入站改用链前本地到达戳，并更正平台 `timestamp` 的排序归因**（issue #159）：群聊持久化路径（`src/features/ingress-queue.ts` 的 `enqueueDurableGroupInbound`）此前**没有**把本地到达戳传给 `buildIngressPayload`，载荷回落 `?? Date.now()` 取的是**中间件链末尾**时刻——而附件下载发生在链内（`src/middleware/attachment.ts`，单次 `timeoutMs: 120_000`）⇒ 带大附件的早到消息可能比后到的纯文本消息更晚到链尾、到达序被拖后。现改为与群内存回落 / c2c 防抖**同源共用** `captureLocalArrivalMs(ctx)`（链前 `ctx.receivedAt`），三条路径同一份实现。**排序权威不变**（本地到达戳为主、平台 `timestamp` 仅最后回落）。
  - ⚠️ **归因更正**：此前代码与文档把「平台 `timestamp` 是**客户端发送时间**、群成员**设备时钟不一致**」当作事实，**QQ Bot 官方文档（c2c / 群事件两页）与 SDK 均无此说明**（文档只写「消息发送时间，RFC3339 格式」，示例精度只到秒，且不保证投递顺序）。现行理由改为两条已核实事实：① 官方**示例**精度只到秒 + 文档不保证投递顺序 ⇒ 同秒多条无法用它定序；② 链尾时刻会被附件下载耗时污染 ⇒ 必须在链前同步捕获。
  - **删除死回落**：`buildIngressPayload` 的 `receivedAtMs` 由可选改**必填**、删掉 `?? Date.now()`（唯一生产调用方已显式传参，缺省回落无任何生产路径）。该函数**不是**公开 API 面（`index.ts` / `package.json` exports / manifest 均未导出），改签名不构成 breaking change；漏传由 typecheck 拦下。`arrival-stamp.ts` 的排序键三级回落（本地戳 ⇒ 平台 `timestamp` ⇒ 0）保持不变。
  - 新增守卫 `tests/durable-arrival-capture.test.ts`（9 例：源码级捕获位置 / 禁链尾打戳 / 必填三重反向锁 / 零依赖反向锁含动态 `import(` 形态 / 行为级载荷透传）。**无需改配置。**
- **出站配额 / 锚点 / 事实库模块级状态迁移到 `sharedState`（issue #147 B2 C3 S2）**：`src/features/` 出站侧 8 个文件的 10 处模块级可变状态从裸 `Map` / `let` 迁到 `sharedState`（`src/utils/shared-state.ts`，挂 `globalThis[Symbol.for('openclaw-qqbot.<key>')]`）——`msgid-cache.ts` 的 `cache`（`msgidCache.cache`）、`quota-manager.ts` 的 `quotaCache`（`quotaManager.quotaCache`）、`access-notice.ts` 的 `lastSentAt` / `dailyCounters` / `tokenSeq`（标量经 holder 包装）、`proactive-budget.ts` 的 `counters`、`group-mode-store.ts` 与 `push-authorization-store.ts` 的 `store`、`ref-index-store.ts` 的 `stores`、`history-store.ts` 的 `_store`（holder 保持「null 直到首次 `getHistoryStore()`」语义：`clearGroupHistory` / `recordOutboundToGroupHistory` / `trimGroupHistoryAfterLastBot` 在 store 创建前仍是空操作，未改成「用到就创建」）。此前插件被 jiti / 二次加载成两个模块实例时这批状态各持一份：A 实例登记的被动锚点 B 实例查不到 ⇒ 锚点失效；配额计数与 msg_seq 发号分裂（重复 seq ⇒ 40054005 风险）；群历史各写各的 ⇒ rolling 永不裁剪；ref-index 两实例各自回放/追加同一个 JSONL ⇒ 双写撕裂；访问提示节流 / 主动预算观测计数分裂。迁移前已 grep 全部赋值点：各 Map 仅 `.set/.get/.delete/.clear`（无整体重新赋值），`tokenSeq` 唯一读写点经 holder。**零行为变更**（单实例下判定逻辑一行未动；测试钩子 `clearQuotaCache` / `_resetAccessNotice` / `_resetProactiveBudget` / `_resetGroupModeStore` / `_resetPushAuthorizeStore` / `flushAllRefIndexStores` / `__test_getQuotaCache` 继续可用）。新增守卫 `tests/outbound-quota-stores-shared.test.ts`（`?instance=2` 双实例行为级断言 + 源码级 key 稳定反向锁）。**无需改配置。**
- **准入白名单「空名单」语义全量对齐（不改行为）**（issue #132 选项 B）：`openclaw.plugin.json` 的 `dmPolicy` / `groupPolicy` / `allowFrom` / `groupAllowFrom` 文案、`README.md` / `README.zh.md`、`docs/agents/` 全部对齐到 `src/middleware/access-control.ts` 的真实裁决链。**行为零变化**——`src/**/*.ts` 的判定逻辑一行未动。
  - ⚠️ **修正一处与实现相反的文案**：此前 `dmPolicy` 的 UI help 写「open=开放（**需** `allowFrom=["*"]`）」，而实现里 `open` 分支**无条件放行**、根本不读名单 ⇒ 按旧文案理解会误以为必须配 `*`。现已改为「open=无条件开放（无需配置 allowFrom）」。
  - **空名单 = 不施加限制**：默认模式是 `allowlist`，但 `allowFrom` / `groupAllowFrom` **没有任何条目**（或含 `"*"` / `"qqbot:*"` 变体）时不施加限制 ⇒ **默认安装即开放**（任何人可私聊、所有群可响应）。**想收紧**：显式配**非空**名单——`"pairing"` 也**必须**配非空 `allowFrom`（否则同样 fail-open、**配对码永不发起**），或改用 `"disabled"`。
  - **两个易踩细节**：「空」按**原始数组**判断——`[""]` / `["  "]` 这类纯空白条目**不算**空（归一后无条目 ⇒ 照常拦截）；`pairing` + 空名单**同样**走 fail-open（配对挑战被跳过）。
  - **群侧语义**：`groupAllowFrom` 匹配的是**群 openid 本身**，不是群内某个成员（与 core 的群 sender 白名单语义错向）。
  - 新增守卫 `tests/empty-allowlist-fail-open.test.ts`（16 例：c2c × 群 × 空名单 / `open` / 名单命中 / 名单外拒绝 + 反向锁）——锁住当前行为，防止被无意改回 fail-closed。**默认行为不变，无需改配置。**
- **幂等守卫 `effectGuards` 提升为 globalThis 共享状态**（issue #147 B2）：插件可能在一个进程里被加载两次（jiti / 二次加载，同 `src/outbound/outbound-service.ts` gateway 注册表的 issue #15 教训），`src/features/ingress-batcher.ts` 的幂等守卫注册表此前是**裸模块级 Map**——两个模块实例各持一份 ⇒ 幂等守卫分裂，同一批群消息在第二实例侧被判「未派发过」⇒ **重复派发**（用户看到重复回复）。现照 gateway 注册表同款模式挂到 `globalThis[Symbol.for('openclaw-qqbot.ingressEffectGuards')]`（`Symbol.for` 跨副本共享，先读后写：已存在则复用）。**零行为变更**——单实例下读写时序与旧实现完全一致；守卫创建参数（namespace `qqbot-group-batch` / TTL / 条数上限）、批次指纹、裁剪、drain、入队逻辑一行未动。新增守卫 `tests/ingress-effect-guards-shared.test.ts`（globalThis 桥存在 + `?query` 双导入断言两个模块实例共享同一守卫对象 + 源码反向锁）。**无需改配置。**
- **群准入策略 `groupPolicy` 默认值统一为 `allowlist`**（issue #160）：`src/config.ts` 的 `DEFAULT_GROUP_POLICY` 由 `open` 改为 `allowlist`，与 manifest（顶层 + `accounts.<id>` 两处 schema `default`）、`src/middleware/access-policy.ts` 兜底同值。**入站准入行为不变**——该常量只喂互动事件 ack 的 `claw_cfg.group_policy` 遥测字段（`src/gateway/event-handlers.ts`），**不是准入闸门**；改后默认安装上报给 QQ 平台的策略模式由 `open` 变为 `allowlist`，与闸门实际使用的模式一致。`src/middleware/access-control.ts` 群分支兜底同步由 `?? 'open'` 改为 `?? 'allowlist'`（零行为回归：该兜底只在 `ctx.state.policy` 整体缺失时生效，此时名单必为空、按空名单 fail-open 放行，与 `open` 分支同效）。`README.md` / `README.zh.md` 的默认值标注同步更正（此前误标 `open`）。**空名单 fail-open 语义不变**——`groupAllowFrom` 没有任何条目或含 `"*"` 时仍不施加限制（issue #132）。新增守卫 `tests/group-policy-default.test.ts`（含反向锁：`allowlist` + 非空名单未命中必须照常拦截）。**无需改配置。**
- **ask_user 待答问题状态提升为 globalThis 共享状态**（issue #147 B2）：`src/features/question-helpers.ts` 的待答 pending Map 此前是裸模块级状态——插件在一个进程里可能被加载两次（jiti / 二次加载产生两个模块实例），两个实例各持一份 ⇒ 实例 A 发出的 ask_user 问题卡，其按钮回调 / 文字答案若进了实例 B 就查不到 pending ⇒ **用户作答丢失**（模型空等到超时）。与 outbound-service.ts 的 gateway 注册表（issue #15）同款教训、同款修法：4 个 Map（多题 `pendingMultiQuestions` / `pendingByConversation`，单题 `pendingSingleQuestions` / `pendingSingleByConversation`——issue 原文只列了多题那 2 个，单题 2 个是同文件同模式一并处理）全部挂到 `globalThis`（`Symbol.for('openclaw-qqbot.pending*')` 跨副本共享）。**零行为变更**（单实例下读写路径与之前完全相同），cleanupTimer 注册/清理、TTL、会话键格式全部保持不变；新增守卫 `tests/question-pending-shared.test.ts`（globalThis 桥断言 + `?instance=2` 双实例登记/查询/清理行为级 + 源码级反向锁）。**无需改配置。**
- **运行时注入 / 适配器 / dispatch 杂项模块级状态迁移到 `sharedState`（issue #147 B2 C3 S3）**：本批 8 个文件 11 处裸模块级状态统一迁到 `src/utils/shared-state.ts`（PR #173 落地的进程级共享工具）——`src/runtime.ts` 的 `runtime` 槽位与 `exitHooksInstalled`、`src/bot-instance.ts` 的 `_openclawVersion`、`src/setup/login.ts` 的 `pendingSessions`、`src/adapter/webhook.ts` 的 `sharedTargets` / `_routeUnregisters`、`src/dispatch/dispatch.ts` 的 `roomEventDegradedGroups` / `frameworkQueueAnnounced`、`src/dispatch/ingress-evidence.ts` 的 `custodyAttachedNoticeLogged`、`src/middleware/attachment.ts` 的 `legacySttWarned`、`src/outbound/outbound-service.ts` 的 `gatewayFallbackLogged`。双加载（jiti / 二次加载产生第二模块实例）下的后果：`runtime` 靠生命周期 setter 注入，第二实例恒 null（`getQQBotRuntime` 抛 not initialized——issue #15 `Bot "<accountId>" not running` 同款病）、退出钩子重复安装；版本槽第二实例恒 `'unknown'` ⇒ UserAgent / 版本能力门控失真；登录待处理会话与 webhook 路由注册表分裂（实例 A 登记的扫码会话 B 查不到、A `close()` 的 unregister 清不掉 B 注册的路由）。改法：Map/Set 直迁 `sharedState('<module>.<名>')`；`let` 槽位 / 一次性标记包 `{ current }` / `{ value }` / flags holder，语义逐字保持（truthy 才写入 / 初值不变 / 一次性标记仍一次性）。**零行为变更**（单实例下读写路径与迁移前完全一致；11 处变量均无整体重新赋值点，已逐一排查）。新增守卫 `tests/runtime-adapter-misc-shared.test.ts`（globalThis 桥形态 + `?instance=2` 双实例行为级：runtime 注入跨实例可见且共享退出钩子只装一次 / 版本同值且 falsy 不写入 / 登录会话与 webhook target 同条目）。**无需改配置。**
- **c2c 私聊防抖合并改用本地到达戳排序**（issue #156）：QQ 平台 `timestamp` 是**客户端发送时间**，设备时钟不一致（⚠️ 该归因已于 issue #159 更正：官方文档与 SDK 均未说明 `timestamp` 取自客户端设备时钟，现行理由见本文件 #159 条目） ⇒ 窗口内合并正文的 `[消息 i/N]` 分节顺序可能错乱、被动回复锚点（载体 `messageId`）可能挂到并非最后到达的消息上（与 #144 群路径同款缺陷）。排序权威改为**本地到达时刻**——优先 SDK `ctx.receivedAt`、缺失回落构造时刻、平台 timestamp 仅最后回落；到达戳在构造 item 时**同步捕获**（任何 await 之前），与群路径共用同一实现（新增无环共享模块 `src/features/arrival-stamp.ts`，`group-merge.ts` 保留 `groupMergeArrivalMs` 导出名）。单条 flush、防抖窗口解析、旁路判定、admission/completion 解耦零行为变化；`inbound-debounce` 的合并 INFO 日志按 `shortId()` 脱敏。**无需改配置。**
- **账号解析热路径不再同步读盘**（issue #140）：`resolveQQBotAccount` / `resolveDefaultQQBotAccountId` / `inspectQQBotAccount` 全部改为纯内存判定，新增 `tests/hotpath-no-disk-io.test.ts` 锁定「零同步 FS 调用」。
- **proactive 已知用户记账不再每条消息同步全量写盘**（issue #133）：`recordKnownUser` 只更新内存表并攒增量，落盘改为 5s 去抖（leading-edge，不重排）+ 异步原子写（tmp + rename）；新增条数上限 5000（按 `lastInteractionAt` 淘汰最旧）与 30 天 TTL；修复「在途加载覆盖新记录」的竞态（加载代次守卫）；该文件的 `Recorded user:` 等 INFO 日志改走 `shortId()`（issue #131 的站点）。运维脚本契约（文件路径与 `KnownUser[]` 形状）不变，仅 JSON 改为紧凑格式。
- **持久化入站队列不再「一次初始化失败即永久降级」**（issue #144）：区分「框架未提供队列 API」（永久不可用）与「本次初始化失败」（瞬时）——后者按指数退避（1s → 3s → 9s …，上限 5 分钟）重试，退避窗口内不探测（不热循环、不刷屏），探测成功即清零并打「已恢复」日志。**内存回落路径的排序与合批窗口来源由另一 PR 修正**（`group-merge.ts`）。
- **批次指纹改为全量内容哈希，消除幂等键碰撞**（issue #142）：`batchFingerprint` 从「laneKey + 最小/最大 messageId + 条数」改为对**排序后的完整 id 列表**取 sha256（长度前缀编码，避免 id 含分隔符时折叠）。⚠️ 指纹格式变化会使升级前落盘的幂等记录失效——跨升级重投的同一批消息可能被再派发一次。
- **去掉 `src/channel.ts` 两处已无必要的双重类型断言**（issue #136）：`setupWizard` / `auth.login` 直接按框架契约类型赋值（钉版 `2026.11.12` 下 typecheck 绿），并加守卫测试防止断言被重新引入——双重断言会遮蔽契约漂移。

- **审批 native runtime 迁到 `*Async` 变体（清掉 openclaw doctor 的 `qqbot Uses older OpenClaw APIs`）**（issue #104）。
  - 上游对两个同步审批工厂标了 `@deprecated`——`openclaw/plugin-sdk/approval-handler-runtime.createChannelApprovalNativeRuntimeAdapter` 与 `openclaw/plugin-sdk/approval-handler-adapter-runtime.createLazyChannelApprovalNativeRuntimeAdapter`——**最终兼容日 2026-12-31，移除随首个 2027 年 1 月 stable 版**（不走 Plugin SDK major）。两者都在上游 `approval-routing-sync-preparation` 弃用家族内，替代品是对应的 `*Async` 变体。
  - **危险形态是「静默降级」而非立即报错**：同步工厂在兼容期内行为不变、仍能工作，但 openclaw 会记下 `deprecated-sdk-api` 使用 ⇒ `openclaw doctor` 报 `qqbot Uses older OpenClaw APIs`（**info 级，不影响运行**）。真正的断点在移除日之后：同步工厂从 exports 消失 ⇒ 插件**加载期**抛 `ERR_PACKAGE_PATH_NOT_EXPORTED` ⇒ **插件整个不加载**、exec / plugin / system-agent 三类审批全灭。
  - **迁移动作**（`src/features/approval-capability.ts`）：两个工厂换成 `createChannelApprovalNativeRuntimeAdapterAsync` / `createLazyChannelApprovalNativeRuntimeAdapterAsync`（**两个 `*Async` 变体在钉版 2026.11.12 上就已存在 ⇒ 零地板变更**），并把适配器从 `nativeRuntime` 槽位改挂 **`nativeRuntimeAsync`**——框架侧 `createChannelApprovalHandlerFromCapability` 读的是 `nativeRuntimeAsync ?? nativeRuntime`，**挂错槽位类型上不报错、运行时适配器静默不被使用**（迁移里唯一容易漏的一步）。`createLazyChannelApprovalNativeRuntimeAdapterAsync` 带 `capabilityBoundary: true`（抹掉 payload 泛型，用于注册到非泛型的 `ChannelApprovalCapability`），与上游 Telegram 通道用法一致。
  - **零行为变更**：availability / presentation / transport 三个回调的签名与逻辑一字未改——`*Async` 变体只是把回调包成 async 并**允许**回调返回 Promise，我们的回调本来就同步返回。
  - **实测**（2026-12-06，钉版 2026.11.12）：`npm run typecheck` / `lint:runtime` / `build` 全绿；`require('./dist/index.cjs')` **零 warning**（迁移前加载即打印 2 条 `DEP_PLUGIN_SDK` DeprecationWarning，已做前后对照确认）；`tests/sdk-surface.test.ts` 44/44 + 审批系测试全绿；**新增守卫 `tests/sdk-deprecated-approval-api.test.ts`**（源码零引用已弃用工厂 / 必须用 `*Async` 变体 / 必须挂 `nativeRuntimeAsync` 槽位 / 钉版须同时具备两个 `*Async` 变体——已实测确认回退到同步工厂时该守卫会红）。
  - **未迁的其余同步审批 API**：上游同家族还弃用了 `createApproverRestrictedNativeApprovalCapability` / `createNativeApprovalChannelRouteGates` / `resolveApprovalRequestAccountId` / `doesApprovalRequestMatchChannelAccount` 等——**本插件一个都没用**，故无需迁移；`ChannelApprovalCapability.authorizeActorAction`（同步授权回调）虽在类型层标了 `@deprecated Prefer authorizeActorActionAsync`，但框架侧是 `authorizeActorActionAsync ?? authorizeActorAction` 二选一、**不产生运行时弃用告警**，移除日未公开 ⇒ 暂不动。
  - **叙事**：见 [`docs/agents/sdk-compat.md`](docs/agents/sdk-compat.md) §「审批 native runtime 的同步工厂已弃用」。

### 变更

- **`preferOver` 从 fork 遗留的自引用修正为指向腾讯官方插件（2026-12-08，零运行时行为变化）**：`openclaw.plugin.json` 的 `channelConfigs.qqbot.preferOver` 原为 `["qqbot"]`——那是本仓库 fork 自上游时继承的：那个年代上游**内建**插件的 plugin id 叫 `qqbot`，该声明用于压过内建版。上游内建版已不存在后，它变成**自引用**，而框架在 `config/plugin-auto-enable.prefer-over.ts` 里显式跳过 `other.pluginId === entry.pluginId` 的候选 ⇒ **纯空操作**，却长得像「我们声明了优先」。现指向腾讯官方插件的 plugin id **`openclaw-qqbot`**（`@tencent-connect/openclaw-qqbot@2.0.4`，其 channel id 同为 `qqbot`，是唯一真正提供同一 channel 的竞争者）。
  - **边界（openclaw 官方文档 `docs/plugins/manifest/surfaces.md` §「Replacing another channel plugin」）**：`preferOver` **仅**在自动启用裁决里生效，**不改用户配置键**（`channels.qqbot` 仍是配置键，用户零改动）；用户**显式启用两个**插件时框架**保留用户选择**并报 duplicate channel 诊断（`channel already registered: qqbot`），**不静默替用户裁决**；**schema 归属不由 `preferOver` 决定**——由插件 origin 优先级（`config(0) < workspace(1) < global(2) < bundled(3)`）与注册顺序决定；外部插件默认**不受信任**，必须显式 `plugins.entries.<id>.enabled=true` 才接管 channel，否则框架报「installed without explicit trust」且该 channel **无人接管**。⇒ **`preferOver` ≠ 「抢到 channel」**，它只影响选择面的偏好排序。
  - **守卫**（新增）：`tests/manifest-config-schema.test.ts` 三条——不得自引用 / 目标必须是真实竞争者 plugin id / 与 `docs/agents/config-and-credentials.md` 记载一致。**变异验证**：回退成自引用 / 指向不存在的 id / 混入自身 id / 整段缺失四种形态守卫均红。**无需改配置。**
  - **叙事**：见 [`docs/agents/config-and-credentials.md`](docs/agents/config-and-credentials.md) §「`channels.qqbot` 的 channel owner 归属与 `preferOver`」。

- **⚠️ 发现并修正：`channels.qqbot.allowFrom` 的真实约束面在**框架侧**，manifest 文案此前与实际行为不符（2026-12-08 真实网关实测）**：框架把 `channels.<id>` 的 schema 交给 `prepareChannelConfigSchema` → `widenOfficialExternalChannelSecretSchema` 加工（框架 dist `validation-*.mjs`），对**官方外部插件目录**里登记的 channel 追加 `channelHostConfig.schemaAllOf` 约束。`qqbot` 在该目录内 ⇒ `channels.qqbot` 的**最终生效 schema = 本插件 manifest schema ∧ 框架注入的 `schemaAllOf`**。注入内容（钉版 `2026.11.12` 与 `2026.12.4` 一致）：`allowFrom` **必填** + `minItems: 1` + 条目**不得为 `"*"`** + 条目须匹配 `^[^a-z]*$`（**全大写**）或等于 `openclaw:approval-disabled`。
  - **实测结论**（钉版 `2026.11.12`，真实 `openclaw config validate`）：`allowFrom: []` ⇒ 拒收 `must not have fewer than 1 items`；`allowFrom: ["*"]` ⇒ 拒收 `must not be valid`；`allowFrom: ["小写openid"]` ⇒ 拒收 `must match pattern "^[^a-z]*$"`；`allowFrom: ["MOCKOPENID0001"]`（全大写）⇒ **通过**；完全省略 ⇒ 拒收 `must be array`。
  - **文案修正**：manifest 的 `allowFrom` / `dmPolicy` **两处 schema description** + **两处 uiHints help** 此前写着「为空 ⇒ 不施加限制，等于开放」「含 * 即全放行」——与框架实际行为**不符**（用户照着配 ⇒ **配置被拒收 ⇒ 网关起不来**）。现改为如实说明框架侧宿主约束（必填 / 至少一项 / 禁 `*` / 须全大写）。**配置格式零变更、运行要求不变、无需改配置。**
  - **对 issue #132 结论的修正**：#132 的「空名单 fail-open ⇒ 默认安装即开放」是**插件内部裁决语义**的准确描述，但**不是用户可配置出来的状态**——框架层先于插件裁决把空名单与 `*` 拦掉。真实可达的默认形态是「`allowFrom` 必填且全大写」。叙事已同步更新 [`docs/agents/config-and-credentials.md`](docs/agents/config-and-credentials.md)。
  - **守卫**（新增）：`tests/qqbot-host-schema.test.ts` 四条——① 框架确实对 qqbot 注入宿主约束（**从框架 dist 真实调用注入函数跑出来**，不靠文档断言；框架升级改了机制 ⇒ 守卫红并要求人工复核）；② 宿主约束的 minItems / 禁 `*` / 须全大写三条逐条锁定；③ manifest 文案不再承诺「空名单 ⇒ 开放」/「* 即全放行」；④ manifest 的 schema description **与** uiHints.help **各自**都要带约束提示（两者是独立消费面）。**变异验证**：文案回退 / 去掉 uiHints 提示 / 去掉「必填」措辞三种形态守卫均红。

- **新增 `sharedState` 共享状态工具与「裸模块级状态」守卫（issue #147 B2 C3）**：`src/utils/shared-state.ts` 提供 `sharedState<T>(key, init)`——把进程级可变状态挂到 `globalThis[Symbol.for('openclaw-qqbot.<key>')]`（`Symbol.for` 跨副本共享、先读后写、同一 key 的 `init` 只执行一次）。背景：插件可能在一个进程里被加载两次（jiti / 二次加载产生**另一个模块实例**），文件顶层的 Map / Set / 可变 `let` 在两个实例里各持一份、互相看不见——已修的三波（gateway 注册表 issue #15、幂等守卫与 ask_user pending issue #147 B2）都是手写 `globalThis` 桥。本条把 6 处既有桥（`gateways` / `ingressEffectGuards` / `pendingMultiQuestions` / `pendingByConversation` / `pendingSingleQuestions` / `pendingSingleByConversation`）改为调用 `sharedState`，**Symbol key 逐字不变**；`src/` 内从此只有 `shared-state.ts` 一处允许直接写 `Symbol.for('openclaw-qqbot…')`。**零行为变更**——键、读写时序、清理逻辑全部不变。就地标记：`src/` 全部裸顶层可变状态声明带行尾标记 `// shared-state:todo(<id>)`（待迁移，编号白名单仅 `#147-B2-C3` / `#172`）或 `// shared-state:exempt(<reason>)`（刻意不迁：`constant` / `lazy-cache` / `test-hook` / `read-only-cache`）。新增守卫 `tests/shared-module-state.test.ts`（全量标记 + todo 白名单 + 单一实现家 + `?instance=2` 双实例行为级 + 合成源码反向锁 + 既有 6 键稳定）。后续 3 个 PR 按目录迁移 todo 状态。**无需改配置。**
- **收紧 sharedState 守卫：todo 白名单去掉 `#147-B2-C3`、sharedState key 全量登记反向锁、调用形态匹配盲区修正**（issue #147 B2 C3 闭环，接上一条）：`tests/shared-module-state.test.ts` 四处收紧 + `src/utils/shared-state.ts` 文档注释更正，`src/` 源码一字未动。① `ALLOWED_TODO_IDS` 去掉 `#147-B2-C3`（该批迁移已由后续 3 个 PR 全部完成，`src/` 内该标记清零）——任何人再引入裸模块级状态且标 `// shared-state:todo(#147-B2-C3)` 必红；② 必锁 key 从既有 6 处扩到 `src/` 全部 `sharedState` 调用（`REQUIRED_SHARED_KEYS` 按文件登记全部 45 个 key）并新增对账反向锁：源码里出现的每个可静态识别的 `sharedState(...)` 调用 key 都必须在清单内、清单每条都必须在其声明文件命中（新增 key 不登记 / 改 key / 挪文件都红；key 字面量接受单引号 / 双引号 / 无插值模板字面量；剥注释后扫描，注释提及不算数）；③ 修正调用形态匹配盲区——旧单行正则匹配不了泛型含圆括号的形态（`sharedState<Map<string, () => void>>('key', …)`，`src/adapter/webhook.ts` 即此形态），换成按尖括号深度配平找调用左括号再读首个字符串字面量的小扫描器（`=>` 不计深度、多行调用一并识别，合成源码自检覆盖含圆括号泛型与多行两种形态）；④ 非规范用法一律报违规——非字面量 key 首参、含插值模板 key、别名导入（`sharedState as ss`）/ 别名赋值 / 属性重命名 / 可选调用等：文本扫描对「别名后的调用」本身无法追踪，故从源头禁止（`shared-state.ts` 本体函数定义除外，对账扫描排除该文件）——扫描器对认不出的形态不再静默跳过；⑤ `shared-state.ts` 的 key 命名口径注释更正为实际约定（新 key 用 `<module>.<name>` 小驼峰，既有扁平 key 保留不改）。**纯测试 / 文档层收紧，零运行时行为变化。** 已变异验证：回退成裸 Map + `todo(#147-B2-C3)`、key 改名、裸 Map + `todo(#172)` 三种变体守卫均红。
- **已知用户账本 11 处模块级状态迁到 `sharedState('proactiveKnownUsers.ledger')`，守卫 todo 白名单清空（issue #172 收尾，接上一条）**：`src/features/proactive.ts`（只写账本）剩余的 11 处裸模块级可变状态（storageDir / knownUsersFile / knownUsersCache / knownUsersLoaded / loadPromise / loadGeneration / pendingRecords / dirty / flushFailures / flushTimer / flushChain）收进单个 sharedState slot——插件被 jiti / 二次加载成两个模块实例时两边看到**同一份**账本（内存表 / pending 增量 / 落盘串行链共享，双加载不再分裂）。2 个测试钩子（`setKnownUsersStorageDirForTest` / `resetKnownUsersStateForTest`）改为**就地改写 slot 字段**（不替换整个 slot 对象，否则另一模块实例还握着旧对象；`setFlushDebounceMsForTest` 不触 slot——`flushDebounceMs` 为 `exempt(test-hook)`，原样保留）；`resetKnownUsersStateForTest` 语义保持（清缓存 / pending / 失败计数 / dirty，并自增 `loadGeneration` 让在途旧加载作废）。**零单实例行为变化**（行为锁 `tests/proactive-known-users.test.ts` 未改、原样通过）。守卫同步收紧：`tests/shared-module-state.test.ts` 的 `ALLOWED_TODO_IDS` 清空——**全仓不再有任何未迁移的裸模块级状态**，任何 `shared-state:todo(<id>)` 都必红（确需暂缓迁移须显式登记编号并在 PR 说明）；扫描器加可选白名单参数、自检改传合成编号验证白名单机制本身仍有效并新增「生产空白名单下任何 todo 必红」反向自检；`REQUIRED_SHARED_KEYS` 登记新 key。新增双实例行为测试 `tests/proactive-known-users-shared.test.ts`（`?instance=2` 跨实例共享账本 / 共享重置 / 并发 flush smoke + 源码级反向锁，HOME 重定向隔离）。**无需改配置。**
- **持久化入站不可用时，群消息改为直发交框架会话队列，移除内存合批回落（issue #153，统一到单一路径）**：此前 `enqueueDurableGroupInbound` 返回三态，`unavailable`（持久化不可用 / 入队失败）会回落到 PR #71 第一代的内存合批路径（`group-merge.ts`）——持久化队列（#107）落地时留下的历史包袱，带来 #144 / #151 / #153 / B1 一串维护成本。现收敛为两态（`handled` / `not_applicable`）：**不可用 ⇒ 直发交框架会话队列**（与 `coalesce.strategy:'framework'` 同款路径）——降级窗口内**无跨发言人合批**、每条消息各自成轮、串行与溢出按框架会话队列策略（与 `strategy:'framework'` 完全一致）；**正常路径不变**（持久化可用时照旧先落盘再由 drain 派发）；`getIngressAccount` 的指数退避重试（#144）与 `unavailable` stub 能力探测分类（#151）**保留**，退避窗口内每条消息加一行 debug 日志（可观测、不刷屏）。**无配置键变化**——`coalesce.maxHoldMs` 的移除与内存合批代码的删除见上方「删除群内存合批路径与 `coalesce.maxHoldMs` 配置键」破坏性变更条目。新增守卫 `tests/group-ingress-degraded-dispatch.test.ts`（四种不可用成因行为级 + 网关分支源码级反向锁 + 保留面防误删 + 扫描器自检）。**无需改配置。**
- **声明 `security` 适配器，`openclaw doctor` 安全审计 / `openclaw security audit` 可读到本通道 DM 准入策略**（issue #135）：审计现在能读到与插件中间件**同源**的 DM 策略结论（policy / allowFrom / 配置路径 / 审批提示），策略计算收敛为单一纯函数 `resolveQqbotAccessPolicy`（`src/middleware/access-policy.ts`），中间件与适配器共用——不存在第二份策略解析。消费面**只有审计**：`resolveDmPolicy` 在钉版 dist 里的唯一访问点是 `resolvePluginDmPolicy`，导入方只有 audit-channel 与 channel-pairing（后者按 `plugin.pairing` 过滤，QQ 未声明 ⇒ 不可达）；`status` / 审批 / 命令鉴权**不读** security 适配器，行为不变。`resolveDirectToolPolicy` 与 `dmRouting` 刻意**不声明**（QQ 无 c2c 维度的工具策略配置面；通道返回 `dmScope` 会覆盖用户显式 `session.dmScope`）。
  - **巡检产物新增不含凭据的策略投影**：`config.inspectAccount` 的产物多了 `config`（只有 `dmPolicy` / `allowFrom` / `groupPolicy` / `groupAllowFrom` 四个字段，**不含** `clientSecret` / `clientSecretFile` 或任何密钥；巡检路径仍不读盘、不 materialize 凭据）。原因：框架审计优先把巡检产物当账户传给适配器，缺这个投影时适配器恒读到默认值——连 `dmPolicy:'open'` 都被报成「DMs are locked」（方向相反的安全表述）。
  - **空白名单按 custody 面同源折叠为 `open` + `['*']`**：插件对「`allowlist` + 空名单」是 fail-open（放行所有人，关联 #132），而 core 的 allowlist + 空名单是全部拒绝——直传会让同一个账户在两个 core 面结论相反。折叠规则抽成共享纯函数 `foldQqbotDmPolicy`，security 适配器与入站 custody 映射（`mapIngressPolicy`）共用。⚠️ **默认安装（未配置 `dmPolicy` / `allowFrom`）现在会在审计里显示 `QQ Bot DMs are open`（critical）**——这是**准确**的（与插件实际行为一致），不是回归；想消除它请显式配置 `dmPolicy: "allowlist"` + 非空 `allowFrom`，或 `pairing`。⚠️ 连带地，core 会对「放行任意 DM 且 `session.dmScope` 为默认 `main`」的配置报 `DM principals share a session`（warn）——这是 c2c 默认共享会话的既有行为（按用户隔离配 `session.dmScope: "per-peer"`），此前因审计读不到本通道策略而未出现。
  - **入站准入行为不变，无需改配置**（折叠只影响审计上报值，不改 `access-control` 的裁决）。
- **不再用插件 `defaults.queue.debounceMs` 覆盖 core 队列防抖默认值**（issue #137）：删除 `src/plugin-base.ts` 里的 `defaults.queue.debounceMs: 1000`，qqbot 的**会话队列防抖**回到 core 默认 **500ms**。
  - **行为变化**：此前未显式配置的用户，防抖窗口由 1000ms 变为 500ms（消息更快进入同一轮，但连续消息的合并窗口变短）。
  - **如何调优**：显式配置 `messages.queue.debounceMsByChannel.qqbot`（优先级高于插件 defaults 与 core 默认）。⚠️ **全局 `messages.queue.debounceMs` 不在框架这条链里**（`resolveQueueSettingsCore` 只读 `byChannel`）⇒ 设全局值对 qqbot 无效，必须用 `byChannel`。
  - **不受影响**：群合批窗口走另一条链（`resolveInboundDebounceMs(cfg,'qqbot')`），c2c 入站防抖走 `channels.qqbot.inboundDebounce`——两者都不读 `defaults.queue`。

- **内存回落合批与持久化路径对齐：排序改本地到达时刻、合批窗口改用框架旋钮**（issue #144 criteria 3/4）。持久化入站不可用时的**内存回落路径**（`src/features/group-merge.ts`）此前有两处与主路径不一致的隐性缺陷，现已对齐：
  - **排序权威改为本地到达时刻**（入队构造时捕获，优先取 SDK `ctx.receivedAt`）。此前按平台 `timestamp` 排序——那是**客户端发送时间**，群成员设备时钟不一致就会把批次排错（⚠️ 该归因已于 issue #159 更正：官方文档与 SDK 均未说明 `timestamp` 取自客户端设备时钟，现行理由见本文件 #159 条目）；平台 timestamp 仅作最后回落。
  - **合批窗口改用框架 `resolveInboundDebounceMs(cfg,'qqbot')`**，插件内硬编码的 `DEFAULT_GROUP_MERGE_WINDOW_MS = 3000` 已删除（根 `AGENTS.md` 红线：不得硬编码、不得新增群专属配置键）。
  - ⚠️ **行为变化**：框架该原语**默认返回 0** ⇒ 未配置 `messages.inbound.*` 的部署，在**降级期间（持久化入站不可用时）不再合批**，改为逐条直发——与持久化路径的既有语义一致。若希望降级期间仍按窗口收集，显式配置 `messages.inbound.byChannel.qqbot.debounceMs`（或 `messages.inbound.debounceMs`），两条路径都会按该旋钮收集。
  - **不受影响**：持久化路径（主路径）的行为一字未变；c2c 私聊防抖零改动。

- **群合批的「容量裁剪 + 唤醒判定」两条路径收敛到同一份实现**（issue #147 B1）：持久化路径（`src/features/ingress-batcher.ts`）与内存回落路径（`src/features/group-merge.ts`）此前**各写了一份**裁剪循环、正文体量公式与唤醒布尔管线——**逐输入等价，但两份拷贝会漂移**。现抽成零依赖共享模块 `src/features/group-batch-shared.ts`，两条路径只留适配映射（canonical 口径 = durable 快照侧：正文体量取**平台原始正文**、mention 状态读**载荷快照**）。
  - **零行为变化**：两份原实现本就逐输入等价（已逐行核对 + 双向变异验证），任何消息的「被裁 / 不被裁」「唤醒 / 不唤醒」结果不变。**无需改配置。**
  - 新增守卫 `tests/group-batch-shared.test.ts`：实现唯一家 / 旧拷贝不得回潮 / 适配器必须委托共享实现 / 共享模块零依赖（含相对 import、`require(`、动态 `import(` 三形态反向锁）/ 两条路径裁剪与唤醒逐条等价（含「清洗后正文 ≠ 原始正文」陷阱消息）/ 唤醒全组合矩阵 ≡ `resolveWakeDecision`。内存侧等价性用例**直接调用生产适配器**（`groupMergeItemBodySize` / `groupMergeItemIsExplicitlyWoken`，为此加 `export`，实现未动）——入参映射改坏必须当场变红。

---

## [7.0.0] - 2026-11-29

v7.0.0 = **openclaw 地板抬到 `2026.11.12`（运行要求变更，Breaking）** + 内联按钮指导自供 / `capabilities.inlineButtons` 作用域开关 / `mentions.readDisplayMentions`（PR #126）+ 11.x 队列 / steering 语义文档同步（PR #128）。**升级前先把 openclaw 升到 `>=2026.11.12`，并按下方提示跑一次 `openclaw doctor --fix`**。

### 变更

- **抬 SDK 地板：openclaw `2026.10.5` → `2026.11.12`**（issue #122）。`peerDependencies.openclaw` → `>=2026.11.12`，`devDependencies.openclaw` → 精确钉版 `2026.11.12`（**两者恒等**——钉版必须恒等于 peer 承诺的最低版本，两者脱钩就测不出「误用旧版没有的 API」，虚假承诺只在用户运行时炸）。
  - ⚠️ **运行要求变更（Breaking）**：装本版插件**必须先把 openclaw 升到 `>=2026.11.12`**。peer 是硬性下限，低于它的 openclaw 装不上（或装上后行为未定义）。配置格式零变更，`channels.qqbot` 配置无需改动。
  - **这条只抬地板、零功能改动**：审批 `*Async` 迁移见 #104（不在本版）；`customInlineButtonHint` / `readDisplayMentions` 的落地见本版下方「新增」（#123 / PR #126）；11.x 队列/steering 语义文档改写见本版下方「文档」（#124 / PR #128）。
  - **盯版结论（子路径增删全量 / 契约新增字段表 / ambient stub 现状 / 实测记录）见 [`docs/agents/sdk-compat.md`](docs/agents/sdk-compat.md) 的「2026.11.12 盯版结论」小节**。要点：`plugin-sdk` 子路径 344 → 369（+26 / −1），**唯一删除的 `heartbeat-runtime` 本插件零引用**；我们引用的 29 个子路径全部仍在；26 个新子路径里**只有 3 个是公开契约**（`runtime-profile` / `json-schema-validator` / `cron-tool-defaults`），其余标注为私有 runtime，**外部插件不得引用**。
  - **实测**：`npm run typecheck` / `npm run lint:runtime` / `npm run build` 全绿；`tests/sdk-surface.test.ts` 43/43 全绿（含钉版一致性 = 2026.11.12）；`require('./dist/index.cjs')` 零 warning。
  - ⚠️ **升级窗口的状态库迁移提示**（用户侧一次性动作，**非插件缺陷**）：11.12 把 openclaw 状态库 schema content version 从 `20` 提到 `40`，且**旧库里存在 client credential 时拒绝自动迁移**（上游报 `Client credentials require backed-up migration custody; stop the app and run openclaw doctor --fix.`）。此时本插件的持久化群入站队列（走框架 `runtime.state.openChannelIngressQueue`）打不开，群消息**直发交框架会话队列**并打 warn（issue #153；历史上曾降级为内存合批路径，该回落已移除）——正常运行时消息照常派发，降级窗口内无跨发言人合批（每条消息各自成轮），durable 路径的到达序 / 幂等保证不适用（这正是持久化队列提供的，见 `docs/agents/durable-group-ingress.md` §1）。**建议升级后先停机跑一次 `openclaw doctor --fix` 完成带备份的迁移**，再依赖持久化群入站。
  - **顺带把「地板」这个事实的全仓副本对齐**（避免代码里写着旧地板、文档里写着新地板）：
    - `src/` 里 14 处「peer 地板 / 构建基线 / 地板 X 起该子路径恒在」的注释与 **`2 条用户可见的运行时错误消息**（`persistAuthConfig: ... requires openclaw >= X` / `runtime adapter inboundRun/dispatchReply not available (... requires >=X)`）同步到新地板——旧值会让排障时被指向一个**低于受支持地板**的版本。
    - `tests/fallback-route-key.test.ts` 的地板一致性用例**改为从 `package.json` 读钉版**（原先写死版本号，抬地板漏改就是一个与插件无关的纯环境性红）；与 `tests/sdk-surface.test.ts` 的「钉版一致性」互补——那条查「声明的钉版 == peer 最低版本」，这条查「**装进 node_modules 的**就是声明的那个版本」。
  - **附带确认（无代码改动）**：11.12 的官方 `findGraphemeChunkEnd` 与 10.5 基线在 `tests/chunker-grapheme.test.ts` 的 20 条差分用例上**逐例一致** ⇒ 本地 `Intl.Segmenter` 回退实现仍与官方对齐，无需改动。
  - **`ask_user` 的 `questionInputMode` 多了一道编译期信号**（无行为变更）：11.12 的框架类型 `ChannelAgentPromptAdapter` 自带 `questionInputMode?: "buttons"`，把值**写错**（如 `'native'`）现在会直接 typecheck 报错。⚠️ 但**删掉整行仍然编译通过**（字段可选）——issue #113 的红线「删掉这一行没有任何编译 / 运行期信号」**原样成立**，本地独立断言**不可撤**。

### 新增

- **内联按钮指导自供 + `capabilities.inlineButtons` 作用域开关 + `mentions.readDisplayMentions`**（issue #123 / PR #126）。
  - **按钮指导自供（`agentPrompt.customInlineButtonHint` + `messageToolHints`）**：openclaw 2026.11.12 起 core 看到 `customInlineButtonHint: true` 就**省略**它的通用按钮指导（通用 callback 示例 + 能力配置提示），改读本频道的 `messageToolHints`。QQ 当前**无法承载 callback 型按钮**——**插件侧未接「按钮点击回流到会话」通道，不是平台限制**（补通道见 issue #127）——通用示例每轮都在误导模型。自供指导按实际能力矩阵写：可落地 `url` / `command` / `approval` / `question` 四种 action，`callback` / `web-app` / `model-picker` 不可用（框架丢弃控件、保留文本），并写明「按钮是锦上添花、不是依赖项」。**两者必须成对存在**（只置前者不实现后者 = 比现状更差；账号关闭按钮时 `messageToolHints` 必须返回 `[]`），配对守卫见 `tests/message-adapter-capabilities.test.ts`。
  - **`capabilities.inlineButtons` 作用域开关**：配置面 `channels.qqbot.capabilities.inlineButtons` 与 `channels.qqbot.accounts.<id>.capabilities.inlineButtons`（**账号级覆盖通道级**），取值 `off | dm | group | all | allowlist`，**默认 `all`**（与此前「按钮恒可用」的行为一致，零行为回归）。此前 manifest 的 uiHints 已宣传该键、schema 里却没有（`additionalProperties: false` 会直接拒收用户配置）——现已补齐（顶层 + `accounts.<id>` 两处逐字一致）。提示词侧（`messageToolCapabilities` / `messageToolHints`）与出站侧（`resolvePresentationCapabilities` / `renderPresentation`）共用 `resolveQQBotInlineButtonsScope` 一份结论：`off` ⇒ 不向模型声明能力、不给指导、框架把按钮块降级为纯文本；`dm` / `group` / `allowlist` ⇒ 出站侧按投递目标收窄，不允许时**丢弃控件、保留正文**（`allowlist` = 群 openid ∈ `groupAllowFrom` / 私聊 openid ∈ `allowFrom`，`*` 通配命中）。作用域只管**模型自发的内联按钮**——ask_user 问题卡与审批卡由插件自发自送（`src/dispatch/dispatch.ts` 的 deliverHandler / `src/features/approval-capability.ts`），不经这条出站路径，不受影响。刻意**不**默认 `allowlist`：pairing 用户的 openid 只在框架 pairing store 里、不在白名单里，默认取它会让已配对用户的按钮静默消失。
  - **`mentions.readDisplayMentions`（读取期展示投影）**：把归档文本里的 QQ 原生 `<@openid>` / `<@!openid>` 解析成有序、互不重叠的 UTF-16 区间 + canonical `senderId`（`src/features/display-mentions.ts`），core 在**读的时候**把区间替换成 `@显示名`；Markdown 代码区（围栏 / 行内代码）里的引用保持字面。**边界**：不改路由 / 授权 / 模型文本、不产生提及通知；与 `stripMentions`（入站清洗，加工的是模型看到的文本）是两个钩子、职责不同。

### 文档

- **同步 openclaw 11.x 的队列 / steering 语义（issue #124，零代码改动）**。根 `AGENTS.md` 原有一条按 **10.5** 语义写死的红线（「admission ticket 发生在 replyResolver 之前——忙碌会话里非 abort 类指令要等活动 turn 结束才被解释」）在 11.12 下已不准确：上游默认变成 `mode='steer'` + `allowCollaborativeSteering=true`（同会话内**他人**的消息默认能插进正在跑的 turn，以**原发起人**的身份与权限执行）。
  - **实测结论（2026-11-29，在 openclaw 2026.11.12 上跑）**：本插件对**每条群消息**都显式传 `replyOptions.queueModeOverride`（`coalesce.enabled=true`→`'collect'`，`false`→`'followup'`）⇒ core 侧 `resolvedQueue.mode !== 'steer'` ⇒ **steer 分支不可达**；durable ingress 的 lifecycle 经 core 的 `bindIngressLifecycleToReplyOptions` 映射为 `admission:'exclusive'` ⇒ core 的 collect 也不跨消息合并。⇒ **「群里任务跑着发消息 / 发指令没反应」仍是预期语义（独立 turn，不丢消息），但理由已不是 10.5 的 admission ticket 顺序**。
  - **四问结论**：①另一成员发消息 → **独立 turn（不 steer）**；②同一成员发消息 → **独立 turn（不 steer）**；③插件层到达序仍成立、**第二条不会被塞进上一批**（但**插件侧被合批的多条消息共享同一个 turn**）；④`messages.queue.allowCollaborativeSteering:false` 对**群路径无行为差异**（我们从不请求 steer），它只影响 **mode=steer** 的路径。⚠️ **「独立 turn」有三条限定**：abort 类命令（`/stop` 等）是**旁路项**、走框架 fast-abort **不排队**；插件侧合批的消息共享一个 turn；core 队列 `cap:20` + `drop:'summarize'` 溢出时会把最旧的**摘要汇总**（不是逐条独立处理）。
  - **⚠️ 未覆盖项（诚实标注）**：**c2c 路径不传 override** ⇒ 落到 core 默认 steer ⇒ 跨用户协作 steering 在原则上可达（所有 c2c 用户默认共享 `agent:main:main` 一个 session）——**本次未做端到端实测**（需 QQ 凭据 + 真实模型 + 两名用户），文档已给出可复现步骤与隔离出口。⚠️ **`allowCollaborativeSteering:false` 只阻止协作 steering、不隔离会话历史**（共享 session ⇒ A 的对话上下文对 B 仍可见）——按用户隔离必须配 `session.dmScope:'per-peer'`；且若同时配 `messages.queue.collaborativeSteeringFallback:'reject'`，他人消息会被**拒收**（不是排队）⇒ 该组合下不要用这个出口。
  - **新增红线**：**不得删掉群路径的 `queueModeOverride`**——删掉即等于把 11.x 默认的协作 steering 接管群路径。
  - 落点：根 `AGENTS.md` §「Session key 与投递」/ §「群聊与 room_event」+ 模块指针 `src/dispatch/README.md`；叙事层 `docs/agents/session-and-dispatch.md` §「11.x 队列与 steering 语义」、`docs/agents/durable-group-ingress.md` §「两层关系」、`docs/agents/platform-capabilities.md` §「队列与 steering 不是 QQ 能力」。

## [6.0.1] - 2026-11-22

### 修复

- **6.0.0 发布级事故：插件 id 不一致导致完全无法加载**（issue #120）。v6.0.0 的插件 id 对齐只改了 manifest / package.json / webhook 路由，**漏了 `index.ts` 顶层导出**（`plugin.id` 仍为 `'openclaw-qqbot'`）——框架 loader 校验 `manifest id === 导出 id`，不一致直接拒载：`plugin load failed: qqbot: plugin id mismatch (config uses "qqbot", export uses "openclaw-qqbot")`，升级到 6.0.0 的用户 QQ 渠道整体停机。
  - **修复**：`index.ts` 的 `plugin.id` 对齐为 `'qqbot'`（兼容性错误信息前缀同步）。
  - **根因（流程）**：id 站点排查时 grep 输出被 `head` 截断，`index.ts` 排在截断点之后被漏掉——「同一语义散落多处」靠人工清单核对不可靠。
  - **防回归**：`tests/manifest-config-schema.test.ts` 新增三处一致性守卫——`openclaw.plugin.json` 的 `id` === `package.json` 的 `openclaw.id` === `index.ts` 默认导出的 `plugin.id`，且 manifest id 必须出现在其 `channels` 声明里（custody 前提）。任何一处漂移 CI 即红。
  - **受影响用户恢复**：安装 `@jerryliang122/openclaw-qqbot@6.0.1` 后执行 `openclaw plugins enable qqbot`；若此前停在「旧 id 已停、新 id 启用失败」的中间态，此步即可恢复（渠道回到服务状态）。
  - **复核结论（#120 提问）**：`src/features/ingress-batcher.ts` 的 `createIngressEffectOnce({ pluginId: 'openclaw-qqbot' })` **保留不改**——该参数只是 `createPluginStateKeyedStore` 的**状态命名空间键**（框架仅拦 `core:` 前缀、不校验调用方 record id），与 ingress owner 绑定无关；保留可维持 durable 入站幂等状态跨版本连续，改名反而会孤儿化现有状态。

## [6.0.0] - 2026-11-22

v6.0.0 = **修复 openclaw 2026.11.5 起 QQ 渠道 `sessions_spawn` 100% 失败**（issue #116 / PR #117：补齐 channelIngress admission evidence 全链路）+ **插件 id 与 channel id 对齐**（⚠️ Breaking，升 Major 的原因——core 按插件 record id 建 ingress owner，id 不一致则 owner 绑定与 evidence handoff 互斥）。**配置格式零变更、运行要求不变**（openclaw `>=2026.10.5`，未抬钉版）。

### 修复

- **`sessions_spawn` 在 openclaw ≥ 2026.11.5 全灭**（issue #116）：core 新增 requester-provenance 派发守卫（`Requester provenance requires trusted in-process Gateway dispatch.`），要求本轮 context 持有 custody，而 custody 的唯一来源是 buildContext 入参 `channelIngress`（owner 绑定的 ingress resolution）——本插件此前从未传入 ⇒ evidence 无效 ⇒ QQ 渠道子代理派发 100% 失败（Telegram 是 bundled 渠道不受影响）。本版落地完整证据链（`src/dispatch/ingress-evidence.ts` 等，叙事见 `docs/agents/ingress-custody.md`）：
  - **probe + resolve + 透传**：adapter probe `['channel','inbound','ingress','resolve']`（该 API 自 2026.10.5 起注入，与 buildContext 的 evidence 包装共用同一 owner）；每 turn 新鲜 resolve（单次移交，绝不复用）；`ctx-builder` 透传 `channelIngress` 与 `message.inboundEventKind`（evidence 的 binding 校验读 buildContext **入参**，构建后补 `ctxPayload.InboundEventKind` 对其无效；后者保留兼容其他消费方）。binding 四元组（agentId/sessionKey/messageId/inboundEventKind）与 buildContext 入参逐字相等，accountId 三处（evidence/context/turn 提交）归一同源。
  - **多参与者证据**（跨发言人合批，core 原生数组语义）：群合批两条路径（`group-merge` / `ingress-batcher`）在载体 `ctx.state.ingressParticipants` 写到达序去重清单、**载体 sender 强制末位**（core 契约：末项 rawPrincipalRef 必须等于 buildContext 的 `sender.id`）；逐参与者**并发** resolve（共享截止时间，N 个停滞参与者总等待 ≈ 一个 timeout 而非 N×5s）、core 16 上限裁剪（保留最新 16）；载体失败整体降级、非载体失败仅丢弃该项。
  - **策略映射对齐 core `senderGateForDirect` 真实判定**：core 的 dm `open` **不是「放行所有人」**（仍要求名单带通配符或命中）——「空名单/含 `*`」折叠到 open 时**必须随行 `allowFrom:['*']`**，否则默认配置 c2c 被判 not-allowlisted 静默丢 custody；`pairing` **永不折叠**（core 在 open/allowlist 下丢弃 pairing store）；群侧恒 `groupPolicy:'open'`、**永不传 groupAllowFrom**（插件 `groupAllowFrom` 是「哪些群被服务」的群 id 白名单，core 同名参数是「群内哪些 sender 被允许」——语义错向直传会让每个 sender 判拒）。
  - **群 busy 不变量保持**：「dispatch 入口 → `markGroupTurnStarted` 零 await」——evidence 只启动 promise 不等待，`buildCtxPayload` 移入 try 块内（异常路径与 busy 归零配对不破）。
  - **降级与可观测性**：probe 缺失 / resolve 抛错 / 超时（默认 5s，`timeoutMs` 可注入）/ 决策未 allow / 载体失败 ⇒ 一律不传 `channelIngress`，**绝不阻断入站派发**；错误日志经 `shortId()`/`sessionKeyDigest()` 脱敏（覆盖群 openid 与全体参与者）；首次挂载 evidence 打一次性 INFO 运维信号。
  - **测试**：新增 `tests/ingress-evidence.test.ts` 35 例（probe 哨兵、identity 形状、按 core 真实语义判定的策略映射桩——映射错误会被桩当场证伪、多参与者契约、16 上限、共享截止时间、脱敏、全部降级路径）；`tests/dispatch-lifecycle.test.ts` 补 7 例（全链路透传、每 turn 证据新鲜度穿透、busy 窗口、accountId 归一、多参与者数组）。
- **文档**：新增 `docs/agents/ingress-custody.md` 完整叙事（证据链 / 逐字段契约 / 多参与者 / 策略映射表 / 降级语义 / **生效前提与上游依赖**）；根 `AGENTS.md` 三处登记（深度文档索引 / Key gotchas 红线 / 红线归位索引）；`src/dispatch/README.md`、`src/features/README.md` 指针同步。

### ⚠️ Breaking（插件身份）

- **manifest 插件 id 与 channel id 对齐：`openclaw-qqbot` → `qqbot`**（`openclaw.plugin.json` 与 `package.json` 的 `openclaw.id`；webhook 路由的 `pluginId` 同步——`registerPluginHttpRoute` 按 `entry.id === params.pluginId` 查 record）。
  - **原因**：core 按**插件 record id** 建 ingress owner，而 evidence handoff 要求 binding 的 channelId === buildContext 的 `channel`——id 不一致则两个要求互斥，evidence 永远挂不上（bundled Telegram 的插件 id 恰为 `telegram`，所以只有它工作）。
  - **影响与迁移**：插件 id 变更 = 框架侧新插件身份，**已安装用户升级后需重新启用一次**；`channels.qqbot` 配置按 channel id 键控、零变更。npm 包名仍为 `@jerryliang122/openclaw-qqbot`；内部自用字符串（durable 队列 lease 前缀 / 指令面板 remark / gateways Symbol key）沿用 `openclaw-qqbot` 不迁移。

### 已知限制（上游依赖）

- **custody 生效依赖 openclaw core 开放 owner 绑定面**：registry 门禁（`origin === 'bundled' || trustedOfficialInstall`）当前只对 bundled/官方信任插件注入 owner 面与 evidence 包装的 buildContext；自发布 npm 插件两侧皆否 ⇒ evidence 会被 core **静默丢弃**（无告警，插件侧无法探测——故有一次性 INFO 运维信号）。上游落地前本修复为「插件侧预备」：机制/契约/映射/降级全部就位且被测试锁定，前提满足即零改动生效。跟踪与自托管过渡 patch 方案见 **#118**；上游 issue 草稿见 PR #117 评论区。


## [5.0.0] - 2026-11-18

v5.0.0 = **修复 ask_user 在 openclaw 2026.11.5 的静默降级**（issue #113 / PR #114）+ **清理死代码与过时版本叙事** + **移除口径已废的公开导出（⚠️ Breaking，升 Major 的原因）**。**配置格式零变更、运行要求不变**（openclaw `>=2026.10.5`，未抬钉版）——升级本插件无需改任何配置；openclaw < 2026.11.5 的用户无感知差异，≥ 2026.11.5 的用户 ask_user 卡片恢复可用。

### 修复

- **`ask_user` 工具在 openclaw 2026.11.5 起被 core 静默拒发**（issue #113）——**行为变更：无配置格式变更、无公开 API 破坏**。
  - **现象**：升级 OpenClaw 2026.11.4 → 2026.11.5 后，QQ 频道上 agent 不再调用 `ask_user`，改为在正文里用纯文本提问，单题 / 多题卡片与按钮全部消失。
  - **根因**：11.5 为 `ask_user` 引入了**按频道能力发放**的门槛——core 的 `shouldIncludePrimarySessionToolForOpenClawTools` 读 `questionInputMode`，取值既不是 `"native"` 也不是 `"buttons"` 就把 `ask_user` 从**工具目录**里剔除（缺省 `"none"`）；其解析来源是**入站频道插件**：`getChannelPlugin(channel)?.agentPrompt?.questionInputMode ?? "none"`。本插件此前**未声明**该字段 ⇒ 取默认值 `"none"` ⇒ `ask_user` 被拒发。11.4 完全不检查该字段，故升级前功能正常、升级后**静默降级**（插件不报错、编译不失败、零告警）。
  - **修复**：`src/agent-prompt-adapter.ts` 补上 `questionInputMode: 'buttons'`（与内置 Telegram 频道同值——`"native"` 指**客户端**自带的提问控件，QQ 属**频道自带按钮**）。**声明与既有实现一致**，不是空头支票：QQ 的 `keyboard` 是发送接口的一等字段，`src/features/question-card.ts` 渲染选项按钮（`qqbot:q:` / `qqbot:qm:` 回调数据）、`src/gateway/event-handlers.ts` 路由按钮回调、`src/features/question-submit.ts` 走框架官方 `claimPendingAgentQuestionAnswer` 回流答案。
  - **归属说明**：core 把「省略声明 ⇒ `ask_user` 不进工具目录 ⇒ agent 改用纯文本提问」写成了**有意设计**（core 文档 `docs/plugins/sdk-channel-plugins.md` § Question input），所以修复归属在插件侧——必须显式声明自己支持按钮。对既有插件而言这是一次**无迁移提示的静默能力回归**，故本条同时补齐文档与守卫。
  - **兼容性**：11.4 及更早的 openclaw 不读该字段，声明对其**无副作用**；可观测差异只在 openclaw ≥ 2026.11.5 上出现（`ask_user` 卡片恢复可用）。**未抬钉版**（peer 地板仍是 `>=2026.10.5`，devDependency 钉版仍是 `2026.10.5`）——本修复是纯数据声明，不需要新 API。
  - **防回归**：① 声明处加**类型层断言**（推断类型必须是字面量 `"buttons"`，不能退化成 `string`——钉版抬到声明了该字段的 openclaw 时 `string` 会 typecheck 报错，把失败前移到编译期）；② `tests/message-adapter-capabilities.test.ts` 锁定声明值 + 「声明 `buttons` 就必须有原生按钮落地实现（框架 `question` action → QQ `qqbot:q:` 回调）」的一致性检查。

### 维护

- **移除零引用的内部死代码**（无行为变更、无公开 API 变更、无配置格式变更）。
  - 删 `src/outbound/index.ts`——2026-07 架构重构遗留的 barrel，自引入起从未被任何文件引用。
  - `src/utils/platform.ts` 只保留**有调用方**的三个函数（`getHomeDir` / `getQQBotDataDir` / `getQQBotMediaDir`）：移除 `getPlatform` / `isWindows` / `getTempDir` / `expandTilde` / `normalizePath` / `sanitizeFileName` / `isLocalPath` / `looksLikeLocalPath` / ffmpeg 探测 / silk-wasm 探测 / `runDiagnostics`。其中 `normalizePath` 有一份**活体**在 `src/outbound/local-file-router.ts`（媒体发送路径用它，那份额外处理 `file:///C:/…` 的 Windows 盘符）——**路径规范化统一用那份**，不要在 `utils/platform.ts` 另起一份，否则两处语义必然分叉。
  - `src/features/proactive.ts` 移除零引用的 `removeKnownUser` / `clearKnownUsers` / `sendBulkProactiveMessage` / `getUserGroups` / `getGroupMembers`；**保留** `getKnownUser` / `recordKnownUser` / `broadcastMessage` / `sendProactiveMessageDirect` / `listKnownUsers` / `getKnownUsersStats`（被随包发布的 `scripts/send-proactive.ts`、`scripts/proactive-api-server.ts` 消费，且 `sendProactive` 路径内的主动预算记账不可动）。
  - `src/types-plugin.ts` 移除零引用的 `QQBotProbe` / `QQBotAudit` / `QQBotSessionRoute` / `QuotaConsumeParams`（前三者的唯一「消费者」是 `tests/types-plugin.test.ts` 里的类型存在性烟雾测试，已同步删除对应用例）。
  - 单符号死导出：`validateLocalFile` / `extractMimeFromDataUrl`（`src/outbound/local-file-router.ts`）、`renderQQBotPresentationFallbackText`（`src/outbound/presentation-buttons.ts`，活的是 `backfillQQBotPresentationFallbackText`）、`cancelQrLogin`（`src/setup/login.ts`）、`_resetRoomEventDegradedWarnings`（`src/dispatch/dispatch.ts`）、`QQBotIngressRecord`（`src/features/ingress-queue.ts`）。
  - 模块私有化（实现保留，仅去掉 `export`）：`buildGroupMergeKey` / `DEFAULT_GROUP_MERGE_WINDOW_MS`（`src/features/group-merge.ts`）、`renderSequentialCard`（`src/features/question-flow.ts`）；删除两个未使用的模块私有函数 `probeValue`（`src/adapter/resolve.ts`）、`mapHeaders`（`src/adapter/webhook.ts`）。`flushGroupMergeQueue` / `DEFAULT_GROUP_MERGE_MAX_HOLD_MS` **保持导出**——它们是 `tests/group-merge.test.ts` 的测试缝。
  - `src/features/secret-store-cli.ts` 移除 `SECRET_VALUE_MAX_BYTES`：该常量的注释声称「插件侧提前拦截 64 KiB」，但**插件侧从未有过这个检查**（全仓无消费点）——删掉这个不兑现的承诺（CLI 侧自身的上限不受影响）。

- **清理钉版遗留与过时版本叙事**（无行为变更、无公开 API 变更、无配置格式变更）。
  - **移除 `scripts/link-sdk-core.cjs` 的 `2026.3.22` 版本闸门**——这是全仓**最后一处**真正的「为已不存在的问题而引入」的老版本兼容代码。该闸门用于「openclaw < 2026.3.22 时不建 `node_modules/openclaw` symlink」，但 peer 地板 `>=2026.10.5` 比它高 7 个 minor，且闸门在版本探测失败时**保守返回「需要建链」**⇒ `if (!isOpenclawVersionRequiresSymlink()) return true;` 分支在任何受支持安装下**都不可能命中**。symlink 现在无条件创建；`ensurePluginSdkSymlink` 的其余分支（无效链重建 / 找不到全局安装时 WARN / 创建 junction）**未动**。同时修掉文件头注释里对**不存在的** `scripts/postinstall-link-sdk.js` 的引用。
  - **纠正一处事实性文档错误**：`docs/agents/platform-capabilities.md` 此前把 `ReplyLimiter`（`默认 4/msg_id,10k LRU,C2C TTL 60 min`）描述为现役限流器——那是 **v4.0.0 已废止的抢占式计数模型**（平台实测不执行该次数上限，现役实现是 `src/features/quota-manager.ts` 的反应式配额）。这条描述会直接误导后续维护者重新引入抢占式阻断，现已改为指向现役实现与口径。
  - **ambient stub 段数纠正**：根 `AGENTS.md` 与 `docs/agents/sdk-compat.md` 均写「当前 stub 只剩两段（裸入口 + `text-utility-runtime`）」，实际是**三段**——抬地板时新增的 `text-grapheme` 段（`src/openclaw-plugin-sdk.d.ts`）从未被记进去。已按三段改写并补上该段的来历。
  - **过时版本叙事改写**（只改注释与文档，不改行为）：把「2026.9.1 只保证 phase/steps」「openclaw 2026.9.x 现行形态」「2026.9.6+ 框架会…」「2026.9.1 schema 中模型列表只…」等**当前行为**描述上的旧版本锚点，改为对框架现行行为的表述；**事故史与盯版史**（`docs/agents/sdk-compat.md` 的钉版沿革、`docs/agents/inbound.md` / `interaction.md` 的 2026-08-30 事故链、`src/features/secret-store-cli.ts` 的同源 CLI 约束）**原样保留**——那些是历史证据，不是版本兼容代码。
  - **5 处 `openclaw/plugin-sdk` 能力探测保留，并补注「探测的是子路径是否还在、不是版本兼容」**（`grapheme.ts` / `detached-webhook-work.ts` / `webhook.ts` ×2 / `question-submit.ts`）。地板 `2026.10.5` 下这些分支技术上不可达，但它们守的是「上游删子路径 ⇒ 插件加载期整体炸裂」这条底线（2026-10-02 `channel-message` 事故的教训），`docs/agents/sdk-compat.md` 有明确政策，**不删**。
  - `src/outbound/chunker.ts` 的本地 chunker 回退**保留**（它是**运行时能力探测**而非版本分支——runtime contract probe 的 `REQUIRED` 列表为空，能力按 `OPTIONAL` 处理），只把「高版本 / 低版本降级」的措辞改成「运行时提供时优先 / 未提供时降级」。

### ⚠️ Breaking（公开 API 导出面）

> 下列**公开导出**被移除。若你从本包 `import` 过它们，请改用括号内的新位置。

- **移除 `ReplyLimiter`**（`src/outbound/reply-limiter.ts` 整文件 + `index.ts` 的 re-export）。
  - 它实现的是「每 msg_id 最多 4 次被动回复」的**抢占式阻断**模型，而 v4.0.0 已用探针实测证明**平台并不执行该次数上限**（同一 msg_id 连发 25 次全部送达）⇒ 这个类对外表达的是一份**错误的**配额语义，留着会诱导使用者重新引入抢占式阻断——而那正是 v4.0.0 刻意拆掉的、会把正文逼去烧每日 1000 条主动预算的设计。
  - 自 v4.0.0 起插件内部零实例化（该类自身的文档也写明「与 quota-manager 无关，是历史遗留工具」）。
  - **迁移指引**：配额相关一律改用 `checkAndConsumePassiveReplyQuota()`（存活预检 + 发号 + 观测计数）与 `checkPassiveReplyQuota()`（只判 TTL / 死锚点），二者均已在 `index.ts` 导出。
  - ✅ **2026-11-17 评审修正**：上一条迁移指引声称「二者均已在 `index.ts` 导出」，实际当时只导出了 `checkPassiveReplyQuota`——`checkAndConsumePassiveReplyQuota` 漏在 `src/features/quota-manager.js` 内部。已补进 `index.ts` 的 quota 导出块，指引现已成立（发版前修正，无外部使用者受影响）。
- **移除 `src/config.ts` 的 6 个旧群配置解析器**：`resolveGroupAllowFrom` / `isGroupAllowed` / `resolveHistoryLimit` / `resolveGroupPrompt` / `resolveIgnoreOtherMentions` / `resolveGroupName`。
  - 全部零内部引用（现役群配置解析走 `resolveGroupConfigFromAccount`，被 `dispatch.ts` / `event-handlers.ts` / `group-merge.ts` / `ingress-queue.ts` / `ingress-batcher.ts` 使用）。
  - 其中 `resolveHistoryLimit` / `resolveGroupPrompt` / `resolveIgnoreOtherMentions` / `resolveGroupName` 只是 `resolveGroupConfig`（本身即 `resolveGroupConfigFromAccount` 的薄包装，**含大小写不敏感查找**）的字段读取捷径，语义与现役路径一致。
  - `isGroupAllowed` 则是**口径已错**的那一个：它用一份**本地重实现**的 `evaluateMatchedGroupAccessForPolicy`（openclaw dist 未导出该函数时的旧代偿）做策略裁决，而插件真正的群准入判定在 `src/middleware/access-control.ts`——两份口径可能分叉。该本地重实现随之删除（它也只在 `isGroupAllowed` 里被调用）。
  - **迁移指引**：群配置一律改用 `resolveGroupConfigFromAccount(account, groupOpenid)`（返回 `ResolvedGroupConfig`）或 `resolveGroupConfig(cfg, groupOpenid, accountId)`；群准入判定请走框架侧策略，不要在插件外自行复刻。
- **8 个零内部引用的类型标记为 `@deprecated`**（**保留导出，不删**）：`QQBotConfig` / `C2CMessageEvent` / `GuildMessageEvent` / `GroupMessageEvent` / `WSPayload` / `StreamMessageRequest` / `MSG_TYPE_TEXT` / `MSG_TYPE_QUOTE`。
  - 它们是纯类型形状 / 数值常量，外部可能用于标注 QQ 平台事件，故**只标废弃、不破坏导出**；每个已在 JSDoc 里写明替代方向（框架 SDK 的对应类型 / 通道配置类型 / SDK 侧 msg_type 常量）。
  - ⚠️ 其中 `MSG_TYPE_TEXT` / `MSG_TYPE_QUOTE` 是**值导出**——它们是公开 API 面上的数值常量，标废弃后请勿再用于判断消息类型。
- **移除 ambient stub 里一段陈旧声明**：`src/openclaw-plugin-sdk.d.ts` 此前声明了 `evaluateMatchedGroupAccessForPolicy`（及配套的 `MatchedGroupAccessReason` / `MatchedGroupAccessDecision` 类型），但该函数在已安装的 openclaw 包里**完全不存在**（`dist/` 全目录无此符号，框架只在内部源码 `openclaw/src/plugin-sdk/group-access.ts` 里有，未通过任何 plugin-sdk 子路径导出）。声明它等于对外谎报框架 API，会诱导人从裸路径 `import` 后撞上 `ERR_PACKAGE_PATH_NOT_EXPORTED`。已删除并留下说明。stub 的 `GroupPolicy` 类型**保留**（`src/config.ts` 仍在用）。



---

## [4.3.0] - 2026-11-17

群聊入站重构：从「内存态插件侧合批」改为「**持久化入站队列 + lane 串行 + 租约续期 + 失败重投 + 本地到达序排序**」（PR #107），对齐 openclaw 2026.11.4 的 Telegram L1–L5 架构。**行为变更、无配置格式变更、无公开 API 破坏**。

### 变更

- **群聊消息「先落盘再派发」**（PR #107）。群消息不再直接进内存合批缓冲，而是先写进框架的持久化入站队列（SQLite），再由 drain 协程认领（claim）→ 组批 → 派发。**崩溃/重启后未派发的群消息不丢**：队列里的行会在恢复后重新认领；**认领失败可重投**（租约到期自动回收 stale claim）。这是本版本最大的语义变化：**群消息的送达不再依赖插件进程存活**。
- **排序权威改为「本地到达时刻」**。原先按 QQ 平台 `timestamp` 排序——那是**客户端发送时间**，群成员设备时钟不一致 ⇒ 排出来的是错的（⚠️ 该归因已于 issue #159 更正：官方文档与 SDK 均未说明 `timestamp` 取自客户端设备时钟，现行理由见本文件 #159 条目）。现在按插件本地收到消息的时刻（`receivedAtMs`）排序，**与实际到达顺序一致**。
- **忙闲判据改为「durable lane claim」**。原先用 dispatch promise 生命周期判忙闲，但框架把 turn 挂起时 promise 就会 resolve ⇒ 旧口径会提前把 lane 判成空闲、导致合批散架。现在以**队列里的 lane 占用状态**为准（`deferredLaneOccupancy: 'hold'`），claim 租约 5 分钟、adoption stall 5 分钟。
- **合批 = durable 行 + lane backlog 组批**（可重建）。合批窗口内的消息以持久化行存在，进程崩了重建后仍能组成同样的批次。**合批窗口时长来源改为框架 `resolveInboundDebounceMs(cfg, 'qqbot')`**（默认返回 0 ⇒ 零延迟，用户旋钮直接生效，上限 60s）——不再用插件内硬编码常量。
- **幂等落持久化**。批次指纹走框架 `createIngressEffectOnce`（跨进程持久化），**崩溃重放不会重复派发同一批次**。已知限制：指纹按「min/max/条数」构造，崩溃点落在「副作用已提交、claim 未结算」之间、且重启间隙有新消息到达时，重组批次的裁剪边界会移动 ⇒ 极端边界下已派发消息可能随新批重复一次（框架侧自承 at-least-once，属已声明的已知限制）。
- **新增模块**：`src/features/ingress-payload.ts`（载荷 schema v1 + 编解码 + ctx 重建）、`src/features/ingress-queue.ts`（per-account queue+drain 单例 + 生命周期 + 能力探测降级）、`src/features/ingress-batcher.ts`（组批 + 窗口收集 + 指纹 + 幂等）、`src/utils/redaction.ts`（`shortId()` / `sessionKeyDigest()` 唯一事实源）。
- **墓碑按框架保留策略定期清理**（PR #107）：复用框架 `CHANNEL_INGRESS_RETENTION_DEFAULTS`（prune 间隔 1h、completed/failed TTL 30d、各自上限 20000 条）。**pending 行永不按 TTL 清理**——只有 completed / failed 会被 prune。

### 修复

- **单条群消息正文格式回归**（PR #107 评审修复）。重构初版对**任何**批次（包括单条）都走合并装配，导致模型可见正文多出 `[消息 1/1]` 伪影、Web UI 信封 `from` 从发送者昵称变成群 openid。默认配置下（窗口 0）空闲群单条消息是最主流流量，影响面大。现与内存路径特判对齐：**`kept.length === 1 && dropped === 0` 时跳过合并装配**，沿用中间件已冻结的单条正文。旁路项（斜杠命令 / 控制命令 / keyed 答案 / stt 语音）单条成批同样受益。
- **新增 INFO 日志脱敏**（PR #107 评审修复）。重构新增的 3 处 INFO 日志原样输出完整群 openid，违反根级脱敏红线（`/bot-logs` 会把本地日志文件原样导出）⇒ 一律改走 `shortId()`；core drain 内部日志内嵌的 lane key（含群 openid）经 `redactIngressLog()` 脱敏。

### 升级注意

- **C2C 私聊零改动**。私聊路径（`src/features/inbound-debounce.ts` + `handleMessage` 的 `scope === 'c2c'` 分支）一行未动。
- **群聊 legacy `user_request` 语义不变**；**`strategy: 'framework'` 路径保持 legacy** 行为。
- **配置面零变更**。`openclaw.plugin.json` 的 `coalesce` 段（顶层 + `accounts.<id>` 两处）逐字不动，**不新增群专属配置键**。`strategy: 'plugin'` 原地替换为持久化实现。
- **`coalesce.maxHoldMs` 在 durable 路径不再被读取**（语义由「lane 释放即派发」替代）。该键对默认路径**静默失效**——仅内存回落路径生效。
- **空闲群单条消息也走队列**（无直发快路径）——这是刻意选择，避免出现「快路径不落盘 ⇒ 崩溃丢消息」的双语义。
- **无配置格式变更**，升级无需改配置。

### 守卫

- 新增 5 个测试文件（51 例）：`tests/ingress-payload.test.ts`（8）、`tests/ingress-queue.test.ts`（10）、`tests/ingress-batch.test.ts`（17）、`tests/ingress-lifecycle.test.ts`（7）、`tests/ingress-boundary.test.ts`（11，含 C2C/配置面零变更的源码级守卫）。
- 相关回归全绿：group-merge(33)、group-c2c-differential(4)、inbound-debounce(39)、dispatch-lifecycle(8)、room-event(21)、room-event-policy(43)、group-tool-policy(16)、manifest-config-schema(23)、sdk-surface(42)。
- 文档：新增主题层 `docs/agents/durable-group-ingress.md`（11 节完整叙事），并在 `AGENTS.md` 根级红线、`src/features/README.md`、`docs/agents/{group-and-room-event,inbound}.md` 登记指针。

---

## [4.2.0] - 2026-11-12

ask_user 多题投递机制改造（issue #99，PR #101，取代 #100）：末题提交从「客户端代发机器文本」重构为「插件直提整单答案」，多题 pending 期间入站文本改插件本地暂存；另含审批路径日志脱敏（PR #102）。

### 变更

- **多题 c2c 改「插件直提整单答案」——末题不再由客户端代发**（PR #101）。提交走框架官方认领通道 `claimPendingAgentQuestionAnswer({ sessionKey, text })`（`openclaw/plugin-sdk/agent-harness-runtime`）——与框架自己的入站认领走**同一套解析与校验**（`buildAgentHarnessUserInputAnswers` / `validateAnswers`）⇒ 插件组合的文本与用户手打文本在框架侧等价；`sessionKey` 取 dispatch 当轮的 `route.sessionKey`（框架 turn 就跑在这个 session ⇒ 命中同一条 pendingAgentQuestions 记录）。新增提交器 `src/features/question-submit.ts`（结果归一化 + 测试注入点）。**末题选项按钮改回调型**（`type=1`，与中间题同构）：无 `enter`、无 `click_limit` ⇒ 用户聊天里**不再出现** `1: 1\n2: …` 的机器气泡；**预填按钮保留**（`type=2` + `enter=false`，只把「全部已答 + 本题空位」装进输入框、不自动发送，用户改完手动发出即命中整单形态提交）。**删除**：文本作答确认卡（及「✅ 提交」按钮）、10s keyed 副本丢弃窗口、dispatch 起点的兜底认领。**红线口径改写**：旧「多问题 ask_user 绝不能程序化提交」→ 新「**禁止代替用户作答**（答案值必须来自用户真实输入）；允许插件**搬运**用户已作答的组合文本走框架官方认领通道」；「禁止合成入站消息」保留。
- **多题 pending 期间的文本处置（issue #99 原始诉求）**。多题 pending 武装期间（**仅 c2c + 仅 `sequential` 形态**）入站文本一律由插件本地暂存、**不转发框架**——QQ 平台无法区分「用户手打的普通消息」与「指令按钮代发的回调内容」（两者都是普通入站消息），中间态文本转发框架只会撞 `validateAnswers` 的 partial 拒收 + 重问循环（白烧一轮、两侧状态分裂）；分类只认形态、不靠内容语义猜。拦截层三形态（`planSequentialTextCapture`）：**整单**（行数=题数、题号 1..N 顺序、每行 `N: 值` ⇒ 用文本值覆盖全部答案，答齐即提交）/ **形态错误**（含「题号:」行但不合整单 ⇒ 回执「格式不对」+ 保持 pending 武装，可改完重发）/ **本题答案**（不含题号行，多行压平 ⇒ 记当前题答案，末题则提交、否则续发下一题卡）。**空值行插件先拦**：框架 keyed 正则要求值至少一个字符，空值行会被 `fallbackLines` 按行序捡成字面量 `"3:"` **静默当答案收下**（实测）——插件把空值视为该题未答，回执要求补全、不提交。斜杠命令（`/` 开头）照旧放行（逃生通道）、纯附件照旧走原路径、单题 pending / 无 pending ⇒ 文本照旧原样转发框架。
- **评审修复（两轮 14 条真缺陷，PR #101）**：**归属校验**——按钮回调记录/提交答案前核对账号 + scope + 对端（卡片被转发出去后别人点不动原用户的题）；**旧单退役**——同会话注册新一单时上一单必须退役（提交通道只带 sessionKey 不带 questionId，否则旧卡片会把新问题答掉）；**questionId 复用**清旧会话映射 + 查询时校验归属（防答案串会话）；**认领超时** 20s 且释放提交锁（超时定时器不能 unref，否则事件循环空转时不触发 ⇒ 永久挂起）；**resolving 窗口防泄漏**——拦截层入口与防抖旁路改用**含 resolving** 的查表（claim await 期间文本不再漏回常规路径撞 partial 拒收循环），secret-capture 的让行判定同步含 resolving（否则该窗口内用户消息会被写进密钥库）；用户没看到卡片时退役 pending（turn 在登记后、发首卡前被取消 / 首卡发送失败）；带附件的消息整条照旧进框架（不吞）；日志脱敏——sessionKey 一律记 sha256 前 8 位摘要、operator 的 targetId/peerId/openid 走既有 `shortId()`（`/bot-logs` 会导出本地日志文件）。

### 修复

- **审批路径日志脱敏（PR #102）**：`[approval] unauthorized`（WARN）/ `[approval] tap`（INFO）/ `[approval] resolved`（INFO）三处日志把 `operator`（= 点击者 openid）原样落盘，而 `/bot-logs` 导出的是本地日志文件**原样**（不限级别）⇒ 完整 openid 等于公开给其他 c2c 用户。三处一律改走同文件既有 `shortId()`（保留前 8 位，排障仍可定位），不改任何行为。

### 升级注意

- **transcript 不再含用户原始消息**：插件直提不经入站路径 ⇒ 用户答题那条消息不作为 user turn 落进会话历史（模型仍通过 ask_user 的 tool result 拿到全部答案；框架把解答者标记为 `resolvedBy: "plain-text"`）。
- **新增 SDK 依赖面**：`openclaw/plugin-sdk/agent-harness-runtime`（agent-harness 大桶，导出数百个内部符号，稳定性**低于** `question-gateway-runtime` 等专用子路径）——已在 `tests/sdk-surface.test.ts` 的 `mustCover` 锁定；该子路径被删 = 插件整体加载失败（AGENTS.md 红线）。
- **末题点选后立即提交**的语义变化：点更早题目的选项改答案时，若已答齐会**立即提交**（与改造前「改早先题重发当前卡」不同）。
- **群聊 legacy 路径完全未动**（全部题卡 + 确认卡 + 客户端代发 + `click_limit: 1`，两套机制并存）、单题路径完全不动。无配置格式变更，升级无需改配置。

### 守卫

- `tests/ask-user-multi-sequential.test.ts`（重写，44 例）：末题点选 ⇒ 提交器收到组合好的整单文本 + 正确 sessionKey、pending 终态、不再发卡；末题打字 ⇒ 拦截层消费（不进框架）⇒ 提交；「改一改」整单覆盖 ⇒ 前面题的答案被替换；形态错误 / 空值 ⇒ 回执 + 不提交 + 保持武装；失败矩阵（`claim` 返回 false ⇒ 终态 / 答案非法 INVALID_REQUEST ⇒ 保持武装 / 传输·运行时异常 ⇒ 保持武装 / SDK 子路径不可用 ⇒ 保持武装）；末题按钮形态断言（`type=1` / 无 `enter` / 无 `click_limit`，预填按钮仍 `type=2` + `enter=false`）；红线守卫（提交只走官方认领通道、不合成入站消息、答案值只来自用户真实作答）；旧认领机制退役守卫；归属校验的拒绝日志不含完整 openid。
- `tests/inbound-debounce.test.ts`（39 例）：拦截层三形态 + 斜杠放行 + 纯附件放行 + 非 sequential 形态不参与拦截 + **死锁钉子**（挂起 ask_user 的整单答案在 turn 运行中立即被消费并提交，不成轮、不排队）。
- `tests/sdk-surface.test.ts`：`mustCover` 增 `openclaw/plugin-sdk/agent-harness-runtime`。
- `tests/approval-log-redaction.test.ts`（新增，2 例）：审批日志（未授权 WARN / 已授权 tap INFO）不含完整 openid、保留前 8 位。

---

## [4.1.0] - 2026-11-06

ask_user 交互形态整体改造（issue #93，三个 PR：#94 / #95 / #96）：问题卡被动化 + 单题卡自渲染 + 多题顺序发题。

### 变更

- **ask_user 问题卡改被动回复（显式锚点化）**。问题卡（单问题卡 / 多题卡 / 确认卡 / 状态回执）此前走 SDK 直发（`bot.sendTextWithKeyboard` / `bot.sendText`，请求体不带 `msg_id`）⇒ 平台按**主动消息**处理：白烧每日 1000 条/关系主动预算，且用户在 QQ 客户端关闭「允许主动发送」时问题卡**根本发不出去**——模型只能空等 `ask_user` 超时（默认 900s）。现统一走新出站 helper `src/outbound/question-send.ts`：锚点 = 本轮 inbound 的 `envelope.messageId`（多题的续卡 / 确认卡 / 状态回执复用登记在 pending 里的同一锚点），**先走被动**（`passiveOnly: true`，msg_seq 由配额链单调发号）；锚点不可用（本地 TTL 预检判死 / 平台判死 40034005·40034128）⇒ **降级为主动发送一次并保留 keyboard**（同进度卡口径）；其他错误（网络错 `httpStatus===0` 结果不明等）原样返回不重发。**刻意不让**网关 `retryOnDeadAnchor` 兜底——那条主动重发路径不携带 keyboard（用户会看到题干却无从作答），降级必须由问题卡层自己做。红线记入 `AGENTS.md`：禁止改回 SDK 直发。
- **单问题卡改为插件自渲染（与多题卡同构）**。此前单题卡直接把框架投递原文当正文发出——用户看到的是框架 3 行英文脚手架（`Question for you:` / `Other: reply with your own answer.` / `Reply with the number…`）加与按钮重复的选项清单，且按钮标签既无序号前缀也不截断。现抽出共用渲染层 `src/features/question-card.ts`（单题 / 多题同一套原语）：`parseSingleQuestionPrompt` 以 `channelData.askUser.optionValues` 的精确 label 为锚点反解题目结构（比多题的结构推断稳），正文走插件中文版式、按钮统一 `①②③` 序号前缀 + 超宽截断 + 自适应分行。**反解失败一律回退到「框架原文 + 旧键盘」**（= 改造前形态，绝不产出半解析的卡片）；键盘发送失败后的纯文本兜底以 `keyboardAttached:false` 重渲（不指引点不存在的按钮）。单题自由作答靠正文引导行（框架契约：整条文本即答案，序号 / 选项名 / 任意文本都能命中），**不加**「✍️ 其他」按钮（预填前缀会污染答案）。
- **单问题 pending 与 c2c 旁路（PR1）**。单题卡正文现在明确引导「直接回复」，但 c2c 入站 3 秒防抖合并会把答案改写成 `[消息 1/N]` 分节体（框架认领到的答案被污染），secret-capture 也可能把答案当密钥值吞掉。现单题卡发送前登记 pending（仅 c2c）：防抖与 secret-capture 在 pending 期间放行该会话文本。清理四条路径：按钮 resolve 成功 / 卡片发送失败 / 该会话下一条入站消息（dispatch 起点清理）/ TTL 兜底（25min，框架默认 15min 超时 + 10min 投递余量）。
- **多问题 c2c 顺序发题——最后一题卡即提交点，确认卡消失（PR2）**。此前多题一次性把 2–3 张卡全发出去、全部答完还要再点一次「✅ 提交」。现 c2c 单聊只发第 1 题，用户答完第 k 题才发第 k+1 题（续卡经 interaction 回调续发，复用同一被动锚点）；**最后一题的选项按钮是指令型**（`type=2` + `enter=true`，data 写全量 keyed 答案文本 `"1: 3\n2: 1"`），QQ 客户端以真实用户身份发出 ⇒ 框架 keyed 认领通道 resolve——总点击数 = 题目数，消息条数 = 题目数（各少一条确认卡）。中间题选项仍是回调型（只收集不提交：框架 `validateAnswers` 逐题要求非空，整单提交是硬约束）。**每题卡只有选项按钮**——不挂「✏️ 改一改」：想改前面的题，在最后一题点「✍️ 其他」（输入框带上全部已答内容，改哪行都行）；点更早那张卡的选项 ⇒ 记答案并重发当前卡（刷新全量提交文本）。手打兜底：最后一题正文给出可复制的 keyed 模板（**末题留空**——ask_user 恒 `isOther`，占位文案会被当合法自由文本静默收单，留空则被框架拒收重问）；续卡发送失败时回执附全量手打草稿（已答填值、未答留空）。提交只靠客户端代发的真实用户消息——不程序化提交、不合成入站消息（红线）。**群聊保持改造前形态**（全部题卡 + 确认卡）：群里默认拿不到 `ask_user` 工具（restricted 白名单不含），多题在群里基本不会发生，不动群路径 = 零回归。

### 守卫

- `tests/ask-user-passive-anchor.test.ts`（新增）：单题/多题卡挂显式锚点 + keyboard + passiveOnly；TTL 预检 / 平台判死 40034005 ⇒ 降级主动且键盘保留；网络错不重发；状态回执与确认卡挂同一锚点；**dispatch.ts / event-handlers.ts 源码级禁令：不得再出现 `sendTextWithKeyboard`**
- `tests/question-card.test.ts`（新增）：共用渲染层——单题反解（optionValues 精确锚点 / 结构异常回退 null）、按钮标签截断与序号前缀、`keyboardAttached:false` 兜底文案、多题输出与迁移前逐字一致
- `tests/ask-user-multi-sequential.test.ts`（新增）：顺序发题全链路——首轮只发 1 张卡、中间题回调型 / 末题指令型全量提交、续发失败回执含手打草稿（F1）、末题模板留空（F2）、无「✏️ 改一改」与 `qqbot:qme:` 前缀（源码级）、群聊仍旧路径（源码级）、不程序化提交 / 不合成入站消息（源码级）
- `tests/inbound-debounce.test.ts` / `tests/secret-capture.test.ts`：单问题 pending 期间该会话文本旁路放行；下一条入站消息后恢复合并
- `tests/streaming-parked-finalize.test.ts`：ask_user 前置文本与卡片的送达顺序断言改为网关 sendText（带 keyboard）口径

---

## [4.0.1] - 2026-11-03

### 变更

- **typing 本轮停发——永不占用主动消息额度**。此前 typing（msg_type=6）在锚点不可用（TTL 过期 / 平台判死）时**降级为不带 msg_id 的主动形态**继续续期，与「主动额度留给正文与前置消息」的意图相悖。现改为：锚点不可用 ⇒ **本轮停发**（turn 内中间件 `src/middleware/typing.ts` 与心跳路径 `src/typing-lifecycle.ts` 同口径；框架出站适配器 `canSendTyping` 本就是「不可用即 false」）。平台当场拒收 typing（`40034005` msg_id 已过期 / `40034128` 次数超限）同样停发，并 `invalidateMsgIdQuota` 标记死锚点 —— 该 msg_id 本轮后续消息一律不得走被动回复（转主动）。新共享判定 `ANCHOR_DEAD_CODES` / `isAnchorDeadError` / `isAnchorDeadBizCode` 落在 `src/features/quota-manager.ts`（单一事实源）。**行为代价**：长 turn（>60min）或锚点失效后用户不再看到「正在输入」指示器（平台无取消 API，已在客户端停留的指示器最多再显示到 60s 上限）。
- **进度卡片锚点失效时降级主动发送**。卡片此前只走被动回复（`passiveOnly`），锚点无存活时 outbound 返回 `passive-quota-exhausted` → **本轮卡片全停、用户完全看不到进度**。按「前置消息」口径改为：**先走被动；锚点无存活或平台判死（40034005/40034128）⇒ 降级为主动发送一次**（计入每日 1000 条主动预算，用户仍能看到进度），降级状态**本轮记忆**（后续快照直接走主动，不重复被动尝试与刷 WARN）。底层 `sendText(passiveOnly)` 语义不变（网关层永不降级主动），是卡片发布器上层通过 `allowActiveFallback` 请求降级。**代价**：锚点死亡的 turn 会消耗主动预算（仅此场景）。

### 修复

- **修复：`SendResult.qqBizCode` 永远为空**。`formatError` 只识别 `qqBizCode` 字段，而 SDK `ApiError` 的业务码字段名是 `bizCode` ⇒ 上层拿不到平台拒绝的业务码，无法区分「平台判死锚点」与「一般平台错误」。已补齐透传（保留既有字段名，向后兼容）。

### 守卫

- `tests/typing-indicator.test.ts`：锚点判死 ⇒ 本轮不发送；turn 中途判死 ⇒ 续期停发；平台拒收 40034005 ⇒ 停发 + 标记死锚点；**不变量：typing 调用永远带 msg_id（不占主动额度）**
- `tests/typing-lifecycle.test.ts`：锚点判死 ⇒ 不启动 typing；续期时锚点过期 ⇒ 停止续期
- `tests/progress-card.test.ts`：锚点无存活 ⇒ 降级主动一次；平台判死 ⇒ 降级主动重试；降级状态本轮记忆
- `tests/quota-manager.test.ts`：`isAnchorDeadError` / `isAnchorDeadBizCode` 判定口径

---

## [4.0.0] - 2026-11-03

### 变更（Breaking）

- **移除 msg_id 池化锚点选取——出站回到「显式锚点 or 主动」模型**。平台语义上，携带 `msg_id` 的被动消息 = 「对用户消息的回复」（官方《消息收发概述》）；而池化选取（`selectMsgIdForPassiveReply` 旧配额优先，为省每日主动预算引入：`7a59a2c` 取最新 → `bbed520` passive-first → `e3e2be7` 旧配额优先）会把无上下文的发送挂到**更早**的入站消息上，等于把回复引用挂到错误的消息。本次移除：网关 `attachMsgIdWithQuota` → `resolveOutboundAnchor`，只透传显式 `opts.msgId`；**无显式锚点的发送（message 工具不带 replyTo、remind/cron 定时投递、框架直发通知如 💾 Learned）一律不挂锚点、走主动消息**。`msgid-cache` 降级为「入站接收时刻登记表」（诚实重建 + 死锚点簿记），不再是锚点池。显式锚点的全部配额机制保留不变：msg_seq 单调发号、40034005/40034128 死锚点「剔除+转主动重发一次」兜底、诚实重建窗口、预注册配额窗口、配额缓存容量控制。主回复/进度卡/typing/access-notice/secret-capture 路径不受影响（本就显式锚点或 SDK 直发）。**行为代价（有意接受）**：① 无锚点发送消耗每日 1000 条/关系主动预算（`proactive-budget` 80% WARN 与 `/bot-group-info` 可观测）；② 用户在 QQ 客户端关闭「允许主动发送」时该类消息平台拒发；③ 群主动消息受 20/qpm/关系限频。守卫：`tests/passive-anchor-selection.test.ts` 重写为 `tests/passive-anchor-policy.test.ts`（无锚点=主动 + 显式透传 + 死锚点兜底）；红线记入 `AGENTS.md` 与 `docs/agents/outbound-and-quota.md`：**禁止重新引入池化选取**。
- **删除 progress card 配置键 `channels.qqbot.progressCard.reserveQuota`**（随下方「反应式配额」一起退役：本地次数门消失后，「为最终回复保槽」语义不复存在）。**升级注意**：配置里残留该键会被 schema 直接拒收（`additionalProperties: false`），需手动移除。守卫：`tests/manifest-config-schema.test.ts` 新增反向断言（残留配置必须被真实校验器拒收）。
- **反应式被动配额——本地不再按「次数」阻断被动发送**。依据 2026-11-02 探针实测（官方 WebSocket 收 C2C + 撤回接口自证）：平台**不执行**文档口径的「私聊 4 次/msg_id、群 5 次/msg_id」上限——同一 msg_id 连发 25 次被动回复全部 HTTP 200 且真实送达，25s 慢速间隔复测同样全过；typing（msg_type=6）也不占回复额度。此前本地 preemptive 阻断（配额计数满 → 降级主动）等于替平台做决定：逼正文降级主动、白烧每日 1000 条/关系主动预算，进度卡还会被「保槽」逻辑静默跳过。现模型：① **count 降为观测**——`checkAndConsumePassiveReplyQuota` 超文档上限照常放行，仅打一次 INFO 留证（每 msg_id 一次，`overLimitLogged`）；② **本地保留两个平台真实硬约束**——TTL 窗口预检（c2c 60min/群 5min，40034005 确定性拒绝，预检省一次必败请求）与 msg_seq 单调发号（40054005 唯一性，不可跳过）；③ **平台真拒绝时兜底**——40034005/40034128 死锚点「剔除 + 同内容转主动重发一次」机制不变（这即「反应式」的落地形态）。连带清理：typing 三处（中间件/续期/探测）改为纯锚点存活探测，不再消耗计数、不再让 seq 跳号；`getPassiveReplyQuotaRemaining` 与 `resolveQuotaAccountId` 删除（唯一消费方是已退役的保槽探测）。红线记入 `AGENTS.md`：**禁止把 count 上限改回 preemptive 阻断**。守卫：`tests/quota-manager.test.ts`（超限放行 + 一次性观测日志 + 超限后 seq 仍单调）、`tests/typing-indicator.test.ts`（typing 不建配额条目、判死降级）、`tests/passive-anchor-policy.test.ts`、`tests/progress-card.test.ts` 更新。

### 变更

- **Progress card 支持 note 形态（markdown-only 卡片）**。openclaw 的 `progress_card` 工具支持 markdown/plan 双输入，且框架引导把 markdown 列为**首选形态**（可测量工作 prefer a leading progress bar；暂停/阻塞状态明确指示 in markdown and omit plan）——但框架投影把 markdown-only 卡片投影为 `{steps: [], explanation: <剥格式纯文本单行>}`，此前发布器把 `steps=[]` 一律当「清卡」静默丢弃，导致 agent 越遵循引导、QQ 用户越看不到卡片内容。现按 `steps=[] && explanation 非空` 判定为 note 形态，渲染 `📋 状态` 头 + note 文本（截断 300 字符）发送；去重/防抖/maxPerTurn/清卡抑制（`steps=[]` 且无 explanation）全部复用既有管线。note ↔ checklist ↔ 清卡三态互转自然工作。已知限制（插件侧无解）：混合形态（plan+markdown）的 markdown 叙事在框架投影层就被丢弃，插件只能收到 steps + 自动计数。

### 修复

- **反应式配额的观测日志在主出站路径上是哑的（评审 #86-F1）**：`overLimitLogged` 一次性标志在 `log?.info?.()` **之前**无条件置位，而插件出站主路径（dispatch 主回复、进度卡、static 收尾、失败兜底——全部经 `outbound-service.reservePassiveReply`）不传 logger → 标志被「烧死」，此后即使补上 logger 也永不再打。保 count 的唯一理由（超限 INFO 留证，供平台未来收紧时定位）在自己的出站路径上等于不存在。修法：① 仅当 `log.info` 存在时才置位并打日志；② `reservePassiveReply` 透传模块级 logger（惰性创建，循环依赖环安全）；③ secret-capture 透传 `ctx.log`。
- **判死回截观测计数、抹掉平台交回的证据（评审 #86-F2）**：`invalidateMsgIdQuota` 把 `count` 改写回文档上限（4/5）——反应式模型下 count 已是观测记录，被动回复 10 次后判死会把 count 从 10 改回 4。修法：判死只置 dead，count 取 `Math.max(count, limit)`（只升不降）。
- **`rollbackPassiveReplyQuota` 成为死导出（评审 #86-F3）**：#86 移除 outbound-service 的 import 后 src/ 内已无调用方，语义（「让出一个槽位」）在反应式模型下已不存在。已删除；回滚统一走消耗闭包返回的 `rollback()`。
- **进度卡 `passive-quota-exhausted` 从偶发竞态变本轮终态（评审 #86-F4）**：反应式下该错误只剩「锚点过期/判死」一个来源，而卡片锚点固定为 turn 源消息——对本轮永久。原实现不 markSent、每个快照重复本地拦截并刷一条 WARN。修法：首次遇到即 `stop()` 停止本轮卡片发布。
- **中间件链注释仍写 typing 的旧配额语义（评审 #86-F5）**：`gateway/middleware-setup.ts` 仍写「优先占被动回复配额，耗尽后降级主动」——#86 已把 typing 改为纯锚点存活探测。注释同步更新。
- **note 截断会切开代理对——命中仓库自己的分块红线（评审 #87-F1）**：note 是第一条会截断 agent 自撰文本的路径（checklist 形态的 explanation 恒为框架的 ASCII 自动计数，永远触发不了截断）。原 `truncate()` 按 UTF-16 码元硬切，切点落在代理对中间会留下**落单高代理**→ 编码后变 U+FFFD 豆腐块或被平台拒收（已实证：`'a'.repeat(298) + '🚀'` 在切点 299 产出 `\ud83d` 落单代理）。修法：新增 `truncateGraphemeSafe()`，复用 `outbound/grapheme.ts` 的合规助手（官方 `findGraphemeChunkEnd` + 本地 `Intl.Segmenter` 等价回退，均保证不切开代理对），助手不可用时退化为不切碎代理对的手工切点；新增 emoji 跨切点用例（含落单代理正则断言）。
- **checklist 形态多出一行与头重复的自动计数（评审 #87-F2）**：框架投影在 steps>0 时恒设 `explanation = "N/M complete"`，与 `📋 进度 N/M` 头重复（此前卡片显示为「头 + 1/4 complete + ✅ 行」）。修法：渲染前识别并抑制该自动计数行（仅当与框架格式 `N/M complete` 精确匹配时才抑制，其他 explanation 保留）。文档描述同步改为与实际输出一致。
- **dispatch 摄取边界的载荷类型缺 `explanationFormat`（评审 #87-F3）**：`dispatch.ts` 的 `onPlanUpdate` 内联类型未声明该契约字段（运行时无影响，但将来重构做字段挑选会静默丢字段而 TS 抓不到）。已补齐，与 `PlanUpdatePayload` 对齐。
- **进度卡用例数陈旧（评审 #87-F4）**：`docs/agents/outbound-and-quota.md` 仍写 37 用例 → 实际 52，已更正。

### 升级注意（v3.x → v4.0.0）

- **必做：从配置里删掉 `channels.qqbot.progressCard.reserveQuota`**（账号段 `channels.qqbot.accounts.<id>.progressCard.reserveQuota` 同理）。该键已从 manifest schema 移除，`additionalProperties: false` 下**残留即整份配置被拒收**（插件加载失败，不是被静默忽略）——本版本不提供自动迁移脚本，宁可显式失败也不静默改写用户配置。
- **主动发送权限：没有显式锚点的出站现在一律走「主动消息」**。受影响的路径：`message` 工具不带 `replyTo` 的调用、remind/cron 定时投递、框架直发通知（如 💾 Learned）。若用户在 QQ 客户端关闭了「允许主动发送」，这类消息会被平台拒收；要稳定送达，请让调用方显式携带 `replyTo`（锚点 = 用户消息 id）。
- **每日主动预算更容易被触及**：上述无锚点发送全部计入「1000 条/天/关系」主动预算，触顶前 80% 打 WARN，`/bot-group-info` 可观测用量；群主动消息另受 20/qpm 限频。
- **源码级二次开发需同步改造**：`rollbackPassiveReplyQuota`、`getPassiveReplyQuotaRemaining`、`resolveQuotaAccountId` 三个内部函数已随「保槽 / 次数门」语义整体退役（未进 `index.ts` 公开导出面，不影响外部集成）。
- **其余行为不变**：显式锚点路径（主回复、进度卡、typing、access-notice、secret-capture）的配额机制、msg_seq 单调发号、TTL 预检、40034005/40034128 死锚点「剔除 + 转主动重发一次」兜底全部保留；平台实测不执行「私聊 4 次/群 5 次 per msg_id」上限，本地不再按次数 preemptive 阻断。

---

## [3.1.3] - 2026-11-02

### 修复

- **流式 turn 提前收尾被终态化 → follow-up 注入的长跑产出全程静默丢失（issue #80）**。现场：框架 follow-up 注入（框架日志 `steering rejected; applying follow-up policy reason=reply-owner-ended`）场景下，dispatch 的 `inboundRun` promise 在**仅入队**时即 resolve → dispatch 提前收尾 → 收尾的 `finalize()` 打到 idle 无内容的 controller → 落入终态。此后长跑 run 持续通过 dispatch 注册的 `replyOptions` 投递 partial / flush / final，全部被 `isTerminal` 守卫在 `handleChunk` / `flushSegment` / `absorbFinalText` **静默吞掉——零日志、零网络请求**；最终回复之所以能到达，是 `_hasStarted` 同步置位 + `shouldFallbackToStatic=true` 让 final 绕过流式早退走默认投递路径。修法（三件套，均在插件侧）：① **park 代替终态化**——`handleFinalize()` 的「从未承接任何内容」分支不再进终态，标记 `_parked` 保持 idle 待命 + WARN 日志；「段落已全部 flush」的正常收尾区分出 reason `finalize:flushed`（不再与「从未有内容」共用误导性的 `finalize:fallback`），static 与 stream 两模式均覆盖。② **parked 补位收尾**——dispatch 的 deliver 回调中 `kind === 'final' && parked` 时补一次 `finalize()`：dispatch 已 return，不会再有「dispatch 末尾的 finalize」，final 是该 delivery context 的最后一个事件，此处收尾把最后一段缓冲发出。③ **可观测性**——四个丢弃入口（`handleChunk` / `flushSegment` / `doCloseSegment` / `absorbFinalText`）因终态丢弃内容时打 WARN 并附丢弃字符数，根除「零日志无从排查」。框架未向通道插件暴露「run 是否存活」的查询 API，插件侧能做到的对齐就是「无内容不终结」；reply-owner 交接时两侧生命周期的同步需框架暴露 drain 完成信号，超出插件能力范围。回归测试 `tests/streaming-parked-finalize.test.ts`。
- **park 场景的 9 条复审缺陷（内容丢失 / 重复内容 / 取消语义 / 媒体完整性）**。上一条修复自身开出新的口子，经真实 `dispatchToOpenClaw` 逐条实测后收口（每条都有对应回归用例）：
  - **ask_user 前置文本 flush 失败 → 答案正文消失**（高危）：static 模式下 `flushSegment()` 发送失败会把 controller 转终态 `failed`，ask_user 卡片照发，但作答后的 partial/final 全被 `isTerminal` 守卫丢弃——用户看到问题卡片却看不到答案。修法：ask_user 路径的 flush 走 **tolerant**（发送失败**不**终态化，缓冲保留，后续 flush/finalize 有一次重试机会），controller 保持可承接。
  - **parked 尾巴 sendText 失败被当成功 → footer 静默丢失**：`sendText` 失败返回 `{error}` 而不抛错，原实现不检查就当成功；parked 场景 dispatch 已收尾、末尾兜底不会再跑，footer 就此丢失。修法：检查 `{error}`，失败重试一次，仍失败记 ERROR。
  - **isError final 造成内容重复**：parked stream 收到 `isError` final 时先补尾巴、随后整段发，用户看到两份内容。修法：`isError` payload 不补尾巴（与 `absorbFinalText` 的既有处理一致）。
  - **两个重叠 final 导致 footer 发两遍**：两个投递在任一排队的 `finalize()` 执行前各自读到 `parked`，段已封口时 `absorbFinalText` 无法在没有 session 的情况下推进差量基准 → 两个回调算出同一份 remainder 并各发一次。修法：**认领制**（发送前先登记，同一 remainder 只发一次）。
  - **已取消的 turn 仍发排队内容 / ask_user 卡片 / 媒体**：取消信号此前只传给了 `absorbFinalText`，`onPartialReply` / `flushSegment` / `closeSegment` 入队工作时不再复查（dispatch 侧守卫只覆盖调用时刻，入队后仍可能中止＝TOCTOU 窗口）。修法：三个入口全部接收 `signal` 并在**实际执行时**复查；ask_user 分支与三处媒体转发加 `aborted` 门控。
  - **流式早退路径丢弃 `attachments`**：媒体集合只读 `mediaUrl` / `mediaUrls`，仅带 `attachments` 的 payload 永远收不到媒体。修法：与默认路径共用 `deliver-pipeline` 的 `resolveMediaUrls`（`mediaUrls` → `mediaUrl` → `attachments[].url/path`，列表内去重），`filterDeliveredMedia` 同步过滤 attachments。
  - **流式路径媒体发送失败无用户可见提示**：流式早退绕过了 `deliverReply` 的「⚠️ 媒体发送失败」通知，附件静默丢失、用户毫无察觉。修法：与默认路径同口径发送失败提示。
  - **重复 URL 重复发送**：同一 payload 的 `mediaUrls` 内重复 URL 未去重，收件人收到同一附件的多份副本。修法：`resolveMediaUrls` 列表内去重。
  - **ask_user 顺序断言缺失**：两条用例分开断言 `sentTexts` 与 `botCardTexts`，只能证明「两件事都发生过」，证明不了「谁先谁后」。修法：改用共享事件序列断言顺序。

- **发版前复审再抓 3 条（终稿救援被前置残留挡住 / 取消后仍发过时内容 / 语音路径绕过取消检查）**：v3.1.3 合并前的复审又抓到 3 条，逐条实测成立后一并修掉。① **ask_user 前置文本发送失败后，续跑「只有终稿、没有 partial」时答案永久丢失**——根因是 `canRescueUndeliveredFinal` 用「缓冲非空」当「本段已流出」的代理，而**失败的 flush 留下的缓冲非空却从未送达**（语义正好相反），终稿因此被判为「无关重写」而不补发，用户最终只收到那条过期的前置文本。修复：控制器新增 `staleBuffer`（未送达残留）状态；rescue 判定在 stale 时放行；补发成功后放弃该残留（否则收尾时会把过期文本当答案再发一遍）；且 ask_user 前置发送失败时**不**标记「内容已外部投递」——那会关掉终稿的 rescue 路径。② **已取消的 turn 在 dispatch 收尾时仍把取消前累积的文本发出去**——收尾的 `finalize()` 无条件执行，static 模式会把缓冲整段发出；修复：收尾感知取消信号，改走 `abort()`（只收尾流式会话的 DONE 帧、防草稿气泡永久悬挂，缓冲丢弃并留 WARN），且该状态下不再发送「失败兜底」消息（对一次被用户放弃的回复发兜底属噪声）。依据：正常完成的 c2c turn 收尾时 `combinedAbortSignal` 不会中止——同一处的 `[stream-final]` 尾巴兜底以 `!combinedAbortSignal.aborted` 为前提，/usage footer 能正常送达即证明该信号只在取消 / 被取代时置位。③ **block 语音路径绕过取消检查**——`audioAsVoice` 分支直接走 `deliverReply`，取消后仍会合成并投递语音；修复：与 ask_user 卡片、媒体转发一致地在发送前复查取消信号（媒体转发改为逐条 URL 复查）。

### 已知限制

- **媒体 source 的 SSRF 防护实测可被绕过——本次决定暂不加固（结论与触发器已记入 `AGENTS.md`）**：`resolveMediaPath` 只按「小写 `http(s)://` 前缀」决定是否走 `validateRemoteUrl`，而平台侧 URL 解析器会把 `HTTP://`（大写）、`http:/`（单斜杠）、前导空格等变体**归一化成同一个 `http://` 绝对 URL**——实测这三种拼写均可绕过内网地址拦截并原样交给平台。**决定暂不加固**：触发前提是 agent 侧输出被污染（提示注入 / 被投毒的外部工具 / MCP），那一步成立后 agent 已具备更强能力（跑工具、读文件），SSRF 的边际收益低；「明确拒绝非 http(s) scheme」还会打断可能存在的既有工作流。本地文件读取**不受影响**（`file://` / 绝对路径 / `~` / `./` / `C:\` 全走 realpath + 根目录白名单），且 SDK 不本地 fetch（`body.url` 交给平台抓取，无响应回传通道）。**但这是「假防护」而非「无防护」**：一旦插件出现「先下载再上传」的媒体路径（按平台软限制预检大小、算 `file_size`、取时长/缩略图），这些变体立刻变成插件主机侧完整可利用的 SSRF + 响应回传。触发器（① 出现本地下载媒体路径 ② source 可信度假设改为「不可信」③ 出现提示注入可触达外部内容的部署形态）与届时做法（`new URL()` 解析式判定 + 校验与消费共用同一份解析结果）记入 `AGENTS.md`。

---

## [3.1.2] - 2026-11-01

### 修复

- **语音平台转写在提交文本里逐字重复（room transcript 可见两份相同转写）**。现场：room_event 群里一条语音消息的 ambient transcript 形如 `- Voice: <wav URL>` / `- ASR: <平台转写全文>` 之后又跟一行 `[昵称 (openid)] [Voice message] <同一份平台转写全文>`——同一字符串被印两遍。根因：body 是「Layer 4 元数据块 + Layer 1/3 用户消息」两层拼接（`src/dispatch/body-assembler.ts` 的 `buildDynamicCtx` + `buildUserContent`），框架 STT 未配置时语音走平台转写分支（`text = asr_refer_text`），而 `- ASR:` 元数据行的渲染条件恰好是 `source === 'asr'`——**只在正文已是同一份文本时才渲染**，恒为纯重复（2026-10-04「严格信框架」重构收窄该行后的残留，旧测试把冗余锁成了预期）。修复：**删除 `- ASR:` 渲染**，且 `- Voice:` 元数据行只列**非平台转写来源**的 `localPath`/`remoteUrl`——纯平台转写（正文已承载全文、无本地文件、URL 对 agent 无取用价值）时语音元数据整体静默，room 行收敛为干净的 `[昵称 (openid)] [Voice message] <全文>`；stt 路径的本地 wav 引用、fallback 无文本时的 URL 内容指针照旧保留。行为锁定翻转：`tests/body-assembler.test.ts` / `tests/voice-transcript.test.ts`。
- **群合批的语音旁路按转写来源收窄——平台转写语音参与合批，不再拆散忙时批次**。现场：turn 运行中群里连发 [语音] + [文本] + [文本]，语音被旁路单独成一 turn、文本们另成一 turn——产出**两条**回复；更糟的是 SDK debouncer 对旁路项的语义是「先强制冲刷同 key 的 pending buffer 再单独发」，语音还会把**已攒的半批文本**提前拆出去。根因：`src/features/group-merge.ts` 的 `hasAudio` 对**任何**转写结果（不分来源）判旁路，理由是对齐框架 `requiresIndividualCollectDrain` 的 `currentInboundAudio` 约束——经查框架 dist，该约束作用于框架队列**多个 pending item 之间**的 collect 合批，插件把一批消息合成一条 turn 只会减少队列 item、不触发该路径，属错误粒度的镜像。修复：`hasAudio` → `needsStandaloneVoiceTurn`（`transcripts.some(source !== 'asr')`）——**平台转写语音（全部 `source:'asr'`，框架 STT 未配置）= 纯文本**（正文含全文、audio media fact 为 `transcribed:true` 的惰性引用——框架不产 prompt 媒体注记、不二次转写），按普通文本合批；**stt**（本地音频/时长/框架媒体理解）与 **fallback**（占位 + `transcribed:false` 媒体 fact）来源保留旁路。合批判定发生在中间件链链尾（转录已完成），语音成员在批内渲染 `[消息 i/N]` + `[昵称 (openid)] [Voice message] <全文>`，audio media fact 经 `mergeProcessedAttachments` 并入载体不丢失。守卫 `tests/group-merge.test.ts` 新增 6 例（asr 参与合批不拆批 / asr 语音作为 carrier / stt 仍旁路保序 / fallback 仍旁路 / asr+stt 混合仍旁路 / 转写全文计入正文字符上限——Sourcery 意见 1 修复）。

---

## [3.1.1] - 2026-10-30

### 修复

- **`transport: "webhook"` 下入站事件 100% 被拒：`GatewayDrainingError`（core 并未 drain）——issue #74**。现场：平台回调地址验证（op:13）通过、签名校验通过、事件正常到达，但派发到 agent 那一步被网关拒绝，用户只收到失败兜底文案；同账号切回 `websocket` 完全正常。自 v3.1.0 起任何版本配 webhook 模式均不可用（issue 报告环境：3.1.0 + openclaw 2026.10.7 + SDK 1.0.5）。
  - **根因（经已安装 openclaw dist 的准入状态机实证）**：SDK `WebhookTransport.handleRequest` 对 op:0 是「先 ACK、后台 fire-and-forget 派发」（防平台重投超时），插件拿不到那条派发 promise；而 openclaw 对每个 HTTP 请求持一次 root-work 准入（route-auth `runWithGatewayHttpWorkAdmission`），插件路由 handler settle 即释放——后台派发链经 AsyncLocalStorage **继承的是这个已释放的请求根** → 框架 enqueue 处 `isGatewaySubordinateWorkAdmissionClosed()` 判 `current.released === true` → `GatewayDrainingError`（报错文案是四分支兜底句 "temporarily unavailable"；websocket 的准入挂在常驻连接上故无恙；无根上下文反而放行——判定只对「有根且已释放」关闸）。
  - **修法：op:0 委托放进 `openclaw/plugin-sdk/webhook-request-guards` 的 `runDetachedWebhookWork` 回调（2026.10.5 基线即有），回调内等「本次委托派生的在途派发」全部落地**。在途登记（新增 `src/features/webhook-dispatch-tracker.ts`）：消息路径 = webhook 模式包裹 bot 实例的 `handleInboundMessage`（SDK 派发发生在委托的同步级联里，包裹即同步登记）；interaction 路径 = 网关 interaction listener 同步登记。相关性用 **scope** 圈定（同步级联里的登记恰好属于本请求，并发请求各自持根互不搭车）。ACK 仍即时返回，平台重投超时不受影响。
  - **只包 `runDetachedWebhookWork` 不够**（issue 建议的「选项 1」形态，实测确认）：detached 根只在回调挂起期间保持引用，SDK 的 fire-and-forget promise 不在回调的 AsyncWorkScope 里（scope 的 pending 集合只收显式注册的 promise）——不等登记表的话根随 ACK 释放、bug 原样复现。
  - **群合批的批次派发同样包 detached 根**（`src/features/group-merge.ts` 的 onFlush completion——定时器 / busy 归零 / 退出冲刷的唯一咽喉）：busy 归零回调运行在上一轮 dispatch 的延续上下文里，继承的根在 turn 结束时多半已释放，webhook 模式下批次 enqueue 会被拒（尤其 `maxHoldMs` 配大于持有上限时请求根先到期）。
  - **失败兜底与有界持有**：委托失败（同步抛错 / 异步 reject / 超时）与 `runDetachedWebhookWork` 自身拒绝（全局 drain）都兜底写 500（幂等，防请求悬挂到平台超时）；降级路径（webhook-ingress 不可用时的 `handleSimple`）改为先自行验签再委托（顺序试 handler 会让同路径第 2+ 账号的派发落在 scope 外）。持有上限默认 **360s 且是总预算**（delegate race 与登记表 settle 共享同一 deadline；`QQBOT_WEBHOOK_DISPATCH_HOLD_MS` 可覆盖），两段的 race timer 均在 finally 清理。
  - **守卫**：新增 `tests/webhook-detached-dispatch.test.ts`（25 例）——含用真实 openclaw dist 准入状态机的 money test（fire-and-forget 链在根释放后判 closed=true 复现病灶、detached 回调内 await 工作期间判 closed=false 锁修法）、真实 SDK WebhookTransport + 合法 Ed25519 签名端到端、网关 interaction 接线、总预算时序；`tests/sdk-surface.test.ts` 补 `runDetachedWebhookWork` 名级运行时断言。经 Sourcery 三轮评审（8 + 7 + 3 条意见全部处置）。

### 已知限制

- **持有上限是有界权衡**：超过 360s 才到 enqueue 的**直发**入站链会在上限处失去准入、退回修复前行为（用户收到可见的失败兜底文案，非静默丢失）。群合批这条唯一合法长路径的批次派发有自己的 detached 根，不受此限。
- **SDK webhook 模式丢弃 `raw` 事件**：`dispatchEvent` 返回 `action:"raw"` 的事件（入群申请、好友变动等）在 SDK 的 handleDispatch switch 中无处理分支，`bot.on('rawEvent')` 在 webhook 下收不到——SDK 既有局限，与本修复无关。

---

## [3.1.0] - 2026-10-23

### 变更

- **群消息合并改为插件侧实现：agent 忙时到达的群消息攒成一批，turn 结束后一次性发给框架（可跨发言人合并）**。此前群消息合并完全交给框架 followup 队列的 `collect` 模式，但**框架的 collect 合批对「同群不同发言人」无效**——它的分组键含 `execution.senderId`（core 的 `resolveFollowupAuthorizationKey` → `resolveFollowupDeliveryStorageKey` → `prepareNextDeliveryGroup`），且该函数**遇到第一个 key 不同就 break** ⇒ 只有「连续同 key」的消息才成一批。群里几个人同时问、bot 忙完一次性回（群聊最常见的诉求）因此永远做不到：每条消息各自成轮、各自回一次。
  - **忙碌信号由插件自建**：框架没有向通道插件暴露「某会话是否正在工作」的查询 API（SDK 导出面已逐一核对），但插件自己知道——`dispatchToOpenClaw` 里 `await adapters.inboundRun!(...)` 在**该 turn 被采纳并跑完**时 resolve。新增 `src/features/group-session-busy.ts` 维护 per-群 in-flight 计数，`finally` 归零（ingest 丢弃 / dispatch 抛错 / adapters 缺失都不会让批次被永久压住）。⚠️ 被框架**排队**（defer）的 turn 在仅入队时就 resolve ⇒ busy 提前归零（已知限制，见下方「已知限制」）。
  - **合批原语用框架现成的**：复用 `openclaw/plugin-sdk/channel-inbound` 的 `createInboundDebouncer`（与 c2c 防抖同款）——`shouldHoldFlush` 在静默期到点后再检查、true 则继续压住并重排定时器（**无限期持有**），`flushKey` 是**显式冲刷、绕过 hold 检查**。turn 结束（计数归零）→ 显式冲刷 ⇒ 攒下的消息一次性发出。批次键**按群**（不是按人）⇒ 同群不同发言人可同批。
  - **合并内容逐条归属 + 单份历史**：新增 `assembleMergedGroupBody`（`src/dispatch/body-assembler.ts`）。不能直接拼 N 条现成 agentBody——`buildAgentBody` 在「群被@且有历史」时给**每条**各加一份 `[Chat history begins]…`，拼起来历史会重复 N 份；且 SDK `historyBuffer` 暴露的历史快照是「不含当前消息、但含此前所有消息」⇒ 历史必须取**批前基线**（最早成员的快照），否则批次内非最后一条成员会被说两遍。整批共享这一份历史 + 每条一段 `[消息 i/N]` 与各条自带的 `[sender (openid)]` 前缀。合批允许混入不同发言人，模型必须能分清每条是谁说的。
  - **批内 turn 语义**：只要批内有一条是「在叫 bot」（@ / 引用 bot / 称呼唤醒），整批按 `user_request` 投递（载体消息的 mention 标志在**装配之后**置位——先置位会把没叫 bot 的载体虚标成 `(@you)`）；全是被动消息则按 `room_event`。否则「用户 @ 了 bot 却没回音」。
  - **旁路不合并**（立即直发，框架 debouncer 保证先冲刷同 key 的 pending buffer 再执行，顺序保持）：控制命令（stop/esc/abort/exit）、斜杠命令（**同时看原始与清洗后两份文本**——单条路径的命令直通用清洗后的 userContent，只看原始会漏 `@bot /cmd`）、多问题 `ask_user` 的 keyed 答案文本（合并会改写答案导致认领失败）、含语音的 turn（对齐框架 `requiresIndividualCollectDrain` 的 `currentInboundAudio` 约束）。
  - **容量与丢弃**：默认**最多 10 条 + 8000 字**双上限（条数 `maxBatchSize`、字数 `GROUP_MERGE_MAX_BODY_CHARS`）。超出时**丢弃较早的消息**（保留最新），并在合并正文前置一行 `[已丢弃 N 条较早的群消息…]`——与框架 `[Queue overflow] Dropped N messages due to cap.` 同样式，避免模型静默缺内容；丢弃时打 INFO 留痕。
  - **空闲零延迟**：群空闲时消息立即直发（不缓冲、不等待窗口），与合批前的行为一致。
  - **安全阀（对「直到 turn 结束才一次性全发」的显式偏离）**：框架 debouncer 的 `maxWaitMs` 兜底——持有超过 `maxHoldMs`（默认 5 分钟）后强制冲刷。turn 永久挂起时批次会滞留内存且随进程重启丢失。`maxHoldMs: 0` = 永不强制（只在 turn 结束时发）。
  - **配置面**：`channels.qqbot.groupCoalesce` / `groups.<id>.coalesce`（账号段同形）扩展 `strategy`（`'plugin'` 默认 / `'framework'` 回退到框架队列）、`maxBatchSize`、`maxHoldMs`；manifest schema 同步（`additionalProperties: false` 下少一个字段 = 用户配了被拒）。
  - **守卫**：新增 `tests/group-merge.test.ts`（27 例）——忙碌信号计数与归零回调、配置回落链、合批装配（逐条归属 + 单份历史 + 丢弃说明）、集成（空闲直发 / 跨发言人合批 / 容量丢弃 / 旁路保序 / 跨群隔离 / 前缀归位 / 失败不丢批 / 退出冲刷）；`tests/group-c2c-differential.test.ts` 中「插件内建 coalescer 已删除」的断言改为「插件侧合批存在且 strategy 双档可切换」；`tests/manifest-config-schema.test.ts` 补 `groups.<id>.coalesce` 嵌套块的逐字段守卫。

### 修复

- **群消息正文头部不再出现 `#ROBOT1.0_<id>! ` 前缀（消息 id 与正文本是分开的，混进正文的是框架而非平台）**。现场：Web UI 上群消息气泡正文形如 `#ROBOT1.0_chM80PvMt-…! 土豆马铃薯: 大肥鱼`——消息 id 被打头拼进正文。
  - **根因不在插件、也不在 QQ 平台**：官方《群消息（全量模式）》的事件体里，消息 id 是独立的 `id` 字段（被动回复锚点 `msg_id` 同形），`content` 字段的定义**不含**任何 id 前缀；QQ SDK 原样透传 `ev.content`，插件与框架都没有注入过这个前缀。真正的注入点是 **openclaw 框架的 `formatRoomEventLine`**（core：`prefix = [messageId ? \`#${messageId}\` : undefined, sender].join(" ")` → `` `${prefix}: ${body}` ``）——它把 room_event 的 transcript 正文渲染成「id + 发送者 + 正文」一行。
  - **修复方向是改写格式而非剥离入站正文**（入站 content 里本来就没有它，剥是剥错地方）：插件经 ctxPayload 的 `extra` 传入 `AmbientTranscriptBody` / `AmbientTranscriptMessageId` / `AmbientTranscriptTimestampMs`（框架 `buildChannelInboundEventContextValue` 末尾的 `...params.extra` 会展开进 ctx；core 的 `resolveRoomEventTranscriptBody` 优先取 `ctx.AmbientTranscriptBody`）⇒ room_event 的 transcript 行改用插件自定义正文（`[sender (openid)] 正文`，合批时是合并正文），**不再含 id**；消息 id 仍由 `AmbientTranscriptMessageId` 保留可追溯。
  - **未改动 ambient watermark 机制**：框架的 ambient transcript watermark 是 telegram 专属路径（`bot-message` 里 `resolveAmbientTranscriptWatermarkKey({channel: "telegram", …})` 硬编码），generic channel 路径不设这些字段 ⇒ 插件侧同样**不设** `AmbientTranscriptWatermarkKey`（设了会把一条 telegram 口径的去重路径激活到 qqbot 上，副作用未知），保持现状不变。

- **合批正文里批次自身的消息不再被说两遍（群侧 + c2c 侧，评审发现）**。SDK 的 `historyBuffer` 暴露的 `ctx.state.history` 是「**不含当前消息、但含此前所有消息**」的快照 ⇒ 批次内**非最后一条**成员会同时出现在历史块与自己的分节里（消息被说两遍），且历史块重复 N 份。
  - **群侧**：合并正文的历史改为取**批前基线**（最早成员的快照，恰好是「批次开始之前」的群历史），而非最新成员的快照。
  - **c2c 侧（既有缺陷，本次一并修）**：`mergeAssembledBodies` 只保留第 1 条的那份历史块，其余的剥掉（`[Current message]` 标记保留）。
  - 触发面：非 room_event 群（默认 `unmentionedInbound: user_request`）在忙时攒批即命中——是默认路径，不是边角。

- **群 turn 的「正在工作」计数不再泄漏（评审发现，中危）**。busy 标记早前放在 `dispatchToOpenClaw` 入口、与归零的 `finally` 隔着数百行同步代码——其中任一处同步抛错都会让异常直接传播出该函数、`finally` 根本不执行 ⇒ 该群 busy **永久为 1** ⇒ 之后所有群消息全部进批、只能靠 `maxHoldMs` 兜底放出（系统性延迟 5 分钟，且只有一行 dispatch error 日志可循）。现将标记挪到 `try` 之前（与 `finally` 紧贴）：该处到 `try` 之间全是同步代码（无顶层 await），单线程下不会有别的入站消息在此窗口被处理 ⇒ 行为等价且泄漏窗口消失。

- **合批正文字数上限落地（评审发现：原为死常量）**。`GROUP_MERGE_MAX_BODY_CHARS`（8000）此前只声明未接线，注释承诺的「防上下文膨胀」是空的。一批 10 条各接近 QQ 单条 5000 字上限时，agentBody 可膨胀到数万字。现按**条数 + 正文字数**双上限裁剪（保留最新、丢弃较早并留说明）；单条超限仍保留（不因超限而整批丢弃）。

- **合批载体不再被虚标 `(@you)`（评审发现）**。此前「批内有人叫 bot ⇒ 整批按 user_request」的置位发生在**装配之前**，装配器读到的载体 mention 已被污染 ⇒ 载体（最后一条）被挂上 `(@you)`，而实际叫 bot 的是批内更早的成员（对模型是归因误导）。现改为**装配后再置位**：正文已定，置位只影响 dispatch 侧的入站分类。

- **「@bot /cmd」这类消息的命令语义在合批中不丢（评审发现）**。旁路判定原先只看**原始** content 的首字符，而单条路径的 agentBody 直通用的是**清洗后**的 userContent（`body-assembler` 的 `buildAgentBody`）⇒ 原文以 `@` 开头、清洗后以 `/` 开头的成员会被当成普通文本埋进 `[消息 i/N]`。现旁路同时看原始与清洗后两份文本。

### 已知限制

- **busy 信号在被框架「排队」的 turn 上失真（评审发现）**。框架在同 session 已有活动 turn 时会把新 turn **defer**（core `agent-runner-run-*.mjs` 的 `activeRunQueueAction === "enqueue-followup"` 分支：`enqueueFollowupRun` + `scheduleFollowupDrain` 后直接 return，turn 的实际执行由 drain 调度器**脱离该 promise 链**）⇒ `await inboundRun` 在**仅入队**时就 resolve，busy 提前归零。影响面：旁路项（控制命令 / 斜杠命令 / keyed 答案 / 语音）在忙时直发却被框架排队时，其 promise 提前 resolve → 那一小段窗口内到达的群消息**不会**被插件合批。⇒ 这是**行为退化而非正确性破坏**（消息仍全部送达、顺序不变，由框架队列保证），只是没被合成一轮。要根治需框架暴露 drain 完成的观测信号，当前 openclaw 未提供（成本另议）。已在源码注释与 README 中明示，并有回归用例固化该退化。

---

## [3.0.1] - 2026-10-22

### 修复

- **stream 模式：同一轮拆出的多条消息不再内容重叠——第一条不再是缝合残段（issue #67，根因修复）**。现场（bot2，C2C，2026-10-22 18:24 / 18:29）：同一轮回复在 QQ 端收到**两条**消息——第一条是两次尝试被「截断拼接」缝合出来的残段，第二条才是完整内容；两条消息的**收尾帧与开流帧只隔 343ms / 386ms**（用户观感 =「同一条回复被重发了一遍」，且第一条是第二条的一部分）。**修复后仍是两条消息**（每段一条，中间文本保持分开投递），但第一条是**完整的一段原文**、与第二条互不重叠。
  - **根因**：stream 模式的控制器**没有「段」概念**，用**文本长度**猜「是不是新回复」，并把「前缀不匹配的新文本」截断后拼到已发文本后面（`prefix retry` 支）。同一轮内的第二次模型调用（工具调用续写 / provider 断流后 core 的 visible-answer fallback 重试 / 其他内部重试）的文本**必然与前段无公共前缀** ⇒ 先命中拼接支产出缝合体，再因「缝合体比新块长」命中 `new reply` 支 ⇒ `complete()` 旧流 + `openStream()` 新流 ⇒ 两条消息。当日频次：`prefix retry` 51 次、`new reply` 110 次，而 provider 断流仅 4 次 ⇒ **主因是「同轮第二次模型调用」，provider 断流只是其中一类**。
  - **修复后的契约**：**一段（= 一条 assistant 消息）= 一条 QQ 流式消息**，各段内容**原样送达、互不重叠**（对齐 telegram 的「每个 assistant 消息一条气泡」；中间文本各自独立，**不合并成一条**）。段边界改由框架 `onAssistantMessageStart`（`beginSegment()`）+ 工具调用（`closeSegment('tool_call')`）驱动，**长度启发式两个分支整体删除**（旧的长度判定对「新段比旧段长」完全失效——那种情况会走拼接支）。
  - **跨段截断拼接废除**：旧实现把「前缀不匹配的新文本」截断后拼到已发文本后面，产出两次尝试缝合的「草稿」（用户看到的第一条消息是第二条的一部分）。平台硬约束是 QQ 流式 replace 模式「已下发前缀不可变更」（否则 40007），新段因此必须**原样另起一条消息**，不得拼接。
  - **顺带修掉「工具调用后整段正文静默丢失」**：stream 模式此前在 `deliver(kind:'tool')` 时 `finalize()`，把「段结束」变成了「整轮结束」，工具返回后的正文既不进缓冲又算不出差量 → 整段消失。现在工具调用只**封口当前段**（收尾这条消息），工具后的正文另起一条完整送达。
  - **终稿必达**：终稿与已流出内容无关且**本段从未流出**时，整段补发（普通消息），不再静默丢弃；同段内模型改写尾段的「不重复补发」语义保留（流内内容即答案，补发会造成重复）。
  - **守卫**：新增 `tests/streaming-segment-model.test.ts`（12 例）——把 issue #67 的两个现场（现场 A 同轮第二次模型调用 / 现场 B provider 断流重试）等比构造为回归用例，断言「每段各自一条消息 + 内容原样送达 + 无跨段截断缝合体 + 工具后正文不丢」；另补 dispatch 级端到端用例。`tests/streaming-controller.test.ts` / `tests/stream-usage-footer.test.ts` 中固化旧（错误）语义的断言同步更新为新契约；**其余既有语义（含 static 模式、usage footer 补发）保持不变**。

## [3.0.0] - 2026-10-22

### 变更（Breaking：运行要求）

- **OpenClaw 最低版本抬至 `2026.10.5`**（peer `>=2026.10.5`，devDependency 精确钉版 `2026.10.5`；此前基线 2026.9.1）。触发信号：上游 10.x 系列语义代差（10.2 删除 9 个 plugin-sdk 子路径、10.5 重构投递/会话语义）使「同时支持 9.x 与 10.x」的兼容成本超过收益，且主要部署环境已切 10.x。按 SemVer 规则这属运行要求变更（发版时建议升 major）。换版后 typecheck / lint:runtime / build / sdk-surface 守卫（38 用例）/ dispatch 系与 c2c 防抖系单测全绿。

### 修复

- **兜底路由 sessionKey 改用 canonical 文法（10.x 硬门槛，实测复现）**。openclaw 2026.10.x 的 state worker 对 session 写入做 canonical 校验：key 必须满足 `agent:<agentId>:<rest>` 文法且等于其全小写折叠形，否则抛 `SessionCanonicalKeyMigrationRequiredError`、该会话一切读写瘫痪。插件旧兜底（runtime 缺 `channel.routing.resolveAgentRoute` 时的安全网）拼的是 `qqbot:<account>:...` 形状——在 10.x 下等于把「路由 API 缺失」从可见错误放大成全量静默瘫痪。现改为 `buildFallbackRouteSessionKey()`（`agent:<agentId>:<channel>[:<accountId>]:<peerKind>:<peerId>` 文法 + 全小写），并由 `tests/fallback-route-key.test.ts` 用**已安装 openclaw 的真实解析/折叠函数**（`parseAgentSessionKey` / `normalizeStoreSessionKey`）锁定——不靠形状猜测。

- **兜底 sessionKey 同时满足框架的 route 文法（评审修复）**。canonical 校验只保证「key 能被写进 state DB」，**不保证「框架能反解出投递目标」**：框架反解用的是 `parseSessionDeliveryRoute`，文法为 `<channel>[:<accountId>]:<peerKind>:<peerId>`，peer 段之后的冒号分段都会被并进 peerId。上一版兜底 `agent:main:qqbot:group:<acct>:<peer>:coalescing` 过了 canonical 校验，却被解析成 peerId = `<acct>:<peer>:coalescing`（accountId 与历史遗留 `:coalescing` 后缀一起混进 peer 段）→ 框架自发回复 / 投递恢复 / 子代理路由全部指向不存在的 peer；私聊兜底同理（peerId = `<acct>:<peer>`），且与框架默认 `dmScope="main"`（全体 c2c 共享 `agent:main:main`）的会话粒度也不一致。现改为：**优先用框架原语 `runtime.channel.routing.buildAgentSessionKey`**（与 `resolveAgentRoute` 同源，文法永远跟随上游），框架原语缺失时才退到本地等价镜像；群 key 不含 accountId（框架自身即不按账号隔离群会话），作用域（dmScope / groupScope）取自 `cfg.session`，与主路径同形。兜底 route 的 `agentId` 同步为框架默认 `'main'`——此前 key 的 agent 段是 `main`、turn 却按 `'default'` 走，两边不自洽。

- **兜底 sessionKey 守卫升级为三层差分（评审修复）**。`tests/fallback-route-key.test.ts` 此前只断言 canonical 两条规则——那个「过了校验却解不出 peer」的 key 同样能过，守卫形同虚设。现补三层：① **差分**——本地镜像与框架 `buildAgentPeerSessionKey` 在 dmScope × groupScope 全矩阵上逐字相同（上游改文法即变红）；② canonical（用 state worker 同款的 `normalizeStoreSessionKey` + `parseAgentSessionKey`）；③ route（`parseSessionDeliveryRoute` 解出的 peerId 就是目标 peer，不含 accountId 污染）。断言全部走**已安装 openclaw 的真实函数**（子进程加载 dist 内部模块，按具名导出探测，不硬编码带哈希的文件名）。

- **旧的 `tests/session-key-fallback.test.ts` 改为断言真实代码（评审修复）**。该文件此前自带一份「影子实现」（`qqbot:${accountId}:${peerId}`）却宣称「导入真实代码而不是重新实现」——生产兜底形状改过两轮后，它断言的形状在代码库里已不存在，且永远绿。现改为直接 import `resolveDispatchPeerId` / `buildFallbackRouteSessionKey`，保留原回归意图（群聊用 groupId 而非 senderId、同群同 key、群聊缺 groupId 降级 senderId），并按框架 dmScope 语义补齐私聊分流断言。

- **`text-grapheme` 纳入 SDK 守卫（评审修复）**。该子路径此前登记在 `tests/sdk-surface.test.ts` 的 `EXEMPT_SUBPATHS` 里（理由「9.1 基线不存在」），地板抬至 10.5 后前提消失——现纳入正常守卫：子路径被删即变红。因它是字面量 require（扫描器看不到属性访问），另补一条名级断言兜住 `findGraphemeChunkEnd`；`src/outbound/grapheme.ts` 的能力探测 + 本地等价回退保留（守住「加载期不炸」这条底线）。

### 调查结论（不改行为的实证记录）

- **openclaw 2026.10.5 的命令层与本插件 dispatch 契约完全兼容**（harness 驱动真实 10.5 dist 实测）：空闲会话 `/status` 正常解释并经 `dispatcherOptions.deliver`（返回 void 的旧契约形状）送达；忙碌会话 `/stop` 走 dispatch 层 fast-abort（`tryFastAbortFromMessage`，先于 admission ticket）约 4 秒中止活动 turn 并回复 `⚙️ Agent was aborted.`。生产上若复现「/stop 停不掉、/status 无回复」，应优先排查部署侧（已装插件版本、网关日志、`commands.ownerAllowFrom`/`commands.allowFrom` 授权名单），而非框架兼容性。
- **10.5 忙碌会话语义变化**：admission ticket 现在发生在 replyResolver 之前（实测 `wait_admission_ticket` 9.9s）——活动 turn 期间到达的非 abort 类指令会排队等待，turn 结束后才解释执行（这是预期行为，不是丢消息）。
- **9.1 与 10.5 对 qqbot 的 `resolveAgentRoute` 输出完全一致**（c2c → `agent:main:main`，群 → `agent:main:qqbot:group:<id>`）：升级不改变会话 key 形状、不产生遗留行迁移需求。另实测确认框架 `dmScope` 默认 `"main"`（两版相同）：所有 c2c 用户共享 `agent:main:main` 一个会话（与 CLI 主会话同 key），需要按用户隔离请配 `session.dmScope: "per-peer"`。

## [2.8.1] - 2026-10-22

### 变更

- **移除 `streaming.sendMode: "stream-all"` 双道流式模式（v2.8.0 引入，回退）**。QQ 平台对单个 `stream_msg_id` 的续写窗口实测约 **10 分钟（600s）**：stream-all 的滚动道把整个 turn（多工具 + 终稿）汇入同一条流式消息，工具链一长必然超窗——超窗后**续写与收尾帧一并被平台 400 拒收**（「同一流式消息发送超过时间限制」，错误码未在官方文档登记），且控制器的静态兜底条件 `sentChunkCount === 0` 在已发出若干片后不成立，**整轮正文从头到尾未送达用户**（表现为「机器人没回复」，日志无明显错误信号）。平台约束与该模式的根本设计冲突，无平台侧规避手段，故整体移除（详见 [jerryliang122/openclaw-qqbot#11](https://github.com/jerryliang122/openclaw-qqbot/issues/11)）。
  - **配置迁移（Breaking）**：已配置 `"sendMode": "stream-all"` 的用户升级后该值会被配置校验直接拒绝（schema enum 已同步移除）——请改回 `"stream"`（流式打印机）或 `"static"`（整条发送）。
  - 移除范围：`sendMode` 联合类型与 manifest schema 两处 enum（顶层 + `accounts` 段）、`StreamingController` 的滚动道/终稿道实现（held 块轮转、`onTextBlock` / `onToolItem` / `handleFinalDeliver`、终稿道失败兜底）、dispatch 的 stream-all 拦截段与 `disableBlockStreaming:false` / `forceToolResultProgress` / `suppressDefaultToolProgressMessages` / `onItemEvent` 旗标组合、`tests/stream-all.test.ts`（19 例）、README 的 stream-all 章节。
  - **保留**：v2.8.0 同批合入的 manifest 配置 schema（其余 30+ 字段）、schema 守卫测试（`tests/manifest-config-schema.test.ts` 的枚举值级对照**动态读取 TS 联合类型**，自动随本次收窄，无需改动）、「改配置面必须同步 manifest schema」的纪律条目（事故教训仍成立）。`stream` / `static` 两种下发模式不受影响。
  - 后续：QQ 流式会话的 10 分钟窗口对长 turn 的 `stream` 模式同样存在理论风险（issue #11 的期望 2「接近临界时主动重开 stream_msg_id」），待平台侧或后续版本单独处理。

## [2.8.0] - 2026-10-22

### 修复

- **`groups.<id>` schema 漏 `tools` / `roomEventRequireMessageTool`——room_event 的核心配置面被自己的 schema 拒掉（2026-10-21 三 PR 合并审查发现）**。#57 给 `GroupConfig` 新增了 `tools`（群级工具白名单）与 `roomEventRequireMessageTool`（是否强制 message 工具可用），但 #59 的 manifest schema 在 `groups` 段（顶层与 `accounts.<id>.groups` 两处）只列了 9 个旧字段且 `additionalProperties: false`——用户照插件 room_event 降级 WARN 的第一条修法（`channels.qqbot.groups.<id>.tools.allow` 加 `message`）去配，会被 `validatePluginSchemaValue` 直接拒掉（与 Control UI 保存配置同一条校验路径），实测报 `must not have additional properties: "tools"`。修复：两处 groups 各补齐这两个字段（`tools` 为 `allow`/`alsoAllow`/`deny` 三数组，与 `GroupToolPolicy` 一致）；测试侧补上逃逸的根源——「嵌套子字段逐项对照 TS 接口」清单原本不含 `GroupConfig`（groups 的字段藏在 `additionalProperties.properties` 一层），现新增 3 例对照 + 1 例**真实校验器**回归锚点（正向：room_event 群的 tools 配置可过；反向：groups 条目内未知键仍被拒）。
- **`capabilities.inlineButtons` 是无消费方的死配置面——从 schema 移除**。schema 声明该键（`off`/`dm`/`group`/`all`/`allowlist`，「与 Telegram 同款语义」），但插件 src 无任何读取（`messageToolCapabilities` 静态返回 `['inlineButtons']`），框架里该 scope 解析只走 Telegram 账号路径（`resolveTelegramInlineButtonsScope*`）——用户设 `off` 期待关按钮，按钮照发、系统提示照旧宣称可用。这正是 #59 自己要修的「配了被静默忽略」问题，方向相反：schema 声明了没人读。若未来实现按钮作用域开关，应连 `renderPresentation` 的 scope 过滤与 `messageToolCapabilities` 的动态化一起做，届时再恢复该键。
- **`truncateUtf8` 的代理对保护是死代码（两个分支相同）**。`src/outbound/presentation-buttons.ts` 的截断函数里低代理分支写的是 `end -= 1`（与普通分支相同，「避免切碎代理对」的检查完全失效）：完整 emoji 对占 4 字节、孤儿高代理编码成 U+FFFD 占 3 字节，当 URL/指令 data 总字节数恰为上限 +1 且末尾是完整 emoji 时，返回以孤儿高代理结尾的截断串（尾部损坏）。修复为 `end -= 2`（连同其高代理整对移除），并补 2 例边界用例（已验证新用例在修复前能精准抓到旧 bug）。
- **`renderPresentation` 在 fallback 模式下回填被框架剥离的正文（防御层）**。框架在 `presentationTextMode === "fallback"` 且 presentation 含交互块时，会把 `payload.text` 置空后再调通道的 `renderPresentation`（期待通道自行合成文本——Telegram 参照实现即 `currentText || fallbackText`），本插件此前直接透传。经逐流核实当前 9.1 **没有**能触发的路径（ask_user 被 dispatch 的 deliverHandler 拦截、`/status` 纯数据块走框架早退分支保留文本、审批走插件原生 runtime），但一旦未来某条流把 fallback 模式的交互 presentation 送进通道适配器，就会发出「空文本 + 裸按钮」或被框架按 `no_visible_payload` 吞掉。新增 `backfillQQBotPresentationFallbackText`：fallback 模式且 text 为空时用 `renderMessagePresentationFallbackText` 从（已按 QQ 能力适配过的）presentation 回填正文，另补 3 例单元测试。
- **`hasRoster` 判定与框架 `hasAgentRosterProperty` 语义分歧（空 entries 对象）**。`src/features/room-event.ts` 此前要求 `agents.entries` **非空**才算有 roster；框架按「属性存在且值非 undefined」判定（空对象 `{}` 也算）。`agents: { entries: {}, defaults: { tools: { allow: [非 message] } } }` 形态下框架不应用 `agents.defaults.tools`，插件却会应用 → room_event 的 message 工具守卫得出与框架相反的结论、误降级。对齐为属性存在语义，补 2 例用例（空 entries 不应用 defaults / 完全无 roster 时 defaults 照常生效）。
- **私聊（C2C）能力声明与平台真实语义对齐**：模型在 QQ 上生成的按钮此前**落地不了**。
  `src/agent-prompt-adapter.ts` 无条件向模型声明 `inlineButtons`，框架据此在 system prompt 里告知「可以用按钮」；但插件侧**没有**提供框架的 `presentationCapabilities` / `renderPresentation` 钩子（该契约由框架在 `deliver-prepare` 装配，Telegram 是全框架唯一提供方），模型的按钮块在出站时被通用降级路径（`materializeMessagePresentationFallback`）压成**纯文本列表**——用户看到的是「- 选项A」而不是可点的按钮。这正是「声明了但落地不了」的错配。
  修复按**官方文档**落地（此前「QQ 内联按钮需平台审核、只能配模板消息」的判断有误）：`keyboard` 是发送接口的**一等字段**，与 `markdown` / `content` 平级，`keyboard.content.rows[].buttons[]` 可直接自定义。新增 `src/outbound/presentation-buttons.ts` 把框架的可移植 presentation 映射为 QQ 原生 keyboard，映射范围**刻意收窄**：
  - `url` → `action.type=0`（跳转链接）｜`command` → `action.type=2`（指令型，客户端自动填入 `@bot` + 指令）｜`approval` → `action.type=1`（复用既有 `approve:v2:` 解析）｜`question` → `action.type=1`（复用既有 `qqbot:q:` 解析，经 payload 的 `channelData.askUser` 把选项文本换回索引）
  - `callback` / `web-app` / `model-picker` → **丢弃控件、保留文本**（QQ 无按钮点击回流通道、无 web app、无模型选择器；发一个点了没人处理的事件比不发更糟）
  出站侧新增 `sendPayload`（框架对含 `channelData` 的 payload 走该路径）与网关的 keyboard 下发 + **平台拒收时降级为不带键盘重发**（正文绝不能因按钮失败而丢失）。**声明保留 `inlineButtons`**，但注释与测试明确登记了上述能力边界。
- **按钮权限语义写反（真 bug）**：`src/types.ts` 的 `action.permission.type` 注释此前是「0=全体 1=管理员 2=按钮指定 3=身份组」，**与官方定义完全相反**（官方为 **0=指定用户 1=管理员 2=所有人**）。按错误注释理解的下游代码把 `type: 2` 误当成「仅指定用户可见」，实际下发的是**「所有人可见可点」**——群聊里的审批卡片因此对全群可见。修正注释并把 8 处裸数字改为具名常量（`KEYBOARD_PERMISSION_EVERYONE` 等），语义显式化。
  **行为未改**：框架的 approval request 只带 `turnSourceTo`（会话目标）、**不含发起者 openid**，按钮渲染阶段拿不到「谁触发了这次审批」；若下发 `specify_user_ids` 就必须猜一个 openid，猜错会导致**目标用户也看不到按钮**（比越权更严重：审批卡片直接失效）。故维持「所有人可见」，实际越权面由**点击时的操作者鉴权**兜底（`authorizeActorAction` 按 `allowFrom` 校验点击者）。待框架在 approval request 中提供发起者标识后再收窄。
- **`tests/sdk-surface.test.ts` 的具名导入扫描正则跨语句误匹配**：`{...}` 的匹配体原为 `[\s\S]*?`，惰性匹配且允许跨越 `}`，会从一个 `import {` 一直吃到后面某个 `} from 'openclaw/plugin-sdk/…'`，把**中间其它 import 语句的具名子句误记到本子路径名下**。实测触发过：`src/outbound-adapter.ts` 里 `import { checkAndConsumePassiveReplyQuota, … } from './features/quota-manager.js'` 的三个名字被算到 `openclaw/plugin-sdk/interactive-runtime` 头上，守卫误报「子路径缺少运行时值」，把人引去查一个并不存在的 SDK 缺陷。改为 `[^}]*` 后匹配体不再越过本条 import 语句自己的闭合花括号。

### 新增

- **`streaming.sendMode: "stream-all"`——双道块驱动流式：滚动进度道 + 独立终稿打字机**（PR #61）。`stream` / `static` 之外的第三种下发模式：turn 的全部中间态（工具调用之间的每段正文 + 每个工具执行的 `🔧 <title>` 标题行）以 markdown 分隔线隔开、离散追加进**一条滚动消息**；全部工具结束后，模型终稿以**另一条打字机消息**（约 64 字 / 90ms 分片）独立下发（含 usage footer）。无工具单段 turn 自动退化为单条终稿打字机，配置形态不变（`{"streaming": {"mode": "partial", "sendMode": "stream-all"}}`）。
  - 数据面：文本段经 `deliver(kind:'block')` 按完成段到达、工具标题行经 `onItemEvent`（`forceToolResultProgress` 解锁 verbose 关闭时的投递）、终稿经 `deliver(kind:'final')`；token 级 `onPartialReply` 不注册。**显式传 `disableBlockStreaming: false` 开启 block streaming**——框架的启用条件是显式 false 或用户配置 `agents.defaults.blockStreamingDefault: "on"`（默认未设），不显式开启时滚动道将收不到任何正文（分支评审发现的缺陷，已修）。
  - **held 块轮转**：块到达时无法定性（终稿的身份是回溯性的），先扣住；后继块 / 工具事件 / 新段开始（`onAssistantMessageStart`）证明其为中间段才提交。final deliver 时按**前缀包含性**定性：终稿段恒为终稿文本的前缀（footer 追加在尾部）→ 取代丢弃（终稿道原样重新呈现，无需差量对账）；不是前缀（块投递被 SDK coalescer 拖到 final 之后、held 扣的是工具前文本）→ 提交进滚动道防内容彻底丢失（时序倒置为已知残留）。
  - **✓/✗ 收尾标记**受 QQ 流式「前缀不可回改」约束：仅当标题行仍是滚动道末尾时可补，成功 `✓`、失败 `✗`。item 去重按强弱 id 分层：`itemId` / `toolCallId` 优先，强 id 未命中即视为新 item、不回退 `title` 别名（否则同名工具的后续调用被折叠、滚动道缺行）；exec 的 tool/command 双 item 仍按共享 `toolCallId` 去重为一行。
  - 失败语义：终稿道**首片即失败** → 终稿整段回落普通消息补发（滚动道保持可见）；**中途失败**（首片已落地、后续分片被拒）→ 已接受前缀收尾可见，未接受尾巴复用 stream 模式的 `[stream-final]` 前缀差量补发（结果不明的网络层失败照旧抑制补发，防与流内内容重复）。
  - 测试：`tests/stream-all.test.ts` 19 例（含同名调用不折叠 / exec 双 item 去重 / 中途失败尾部差量 / 迟到块防丢失 / ✗ 标记）。

- **声明 `live.capabilities.nativeStreaming`（QQ 私聊原生流式）**：`src/message-adapter.ts` 此前**未声明**该能力，框架不会把 QQ 的原生流式当作通道能力。`draftPreview` **保持 false**（**不是漏声明**）：该能力在框架语义下是「先发一条可编辑的草稿消息占位」（Telegram 的 edit-preview 模型），而 QQ 私聊原生流式是 `openStream → update(前缀增长) → complete` 的**单消息流式**，平台约束「已下发文本的前缀不可变更」，没有「草稿占位 + 原地改写为终稿」的两阶段结构。`nativeStreaming` 是通道级声明而 QQ 流式**仅 C2C 开放**（SDK `openStream` 对非 c2c 直接 throw），群聊实际走进度卡片——真正的 scope 判断仍由插件内 `StreamingController` 把关。
- **回归测试**：`tests/presentation-buttons.test.ts`（22 例：框架 action → QQ `action.type` 映射 / 不可落地控件丢弃保留文本 / `presentationCapabilities` 取值 / id 唯一 / 拆行 / label 截断 / ask_user 上下文解析）、`tests/message-adapter-capabilities.test.ts`（9 例：能力声明取值 + **「声明 inlineButtons 则必须存在落地实现」的一致性守卫**）、`tests/keyboard-permission-semantics.test.ts`（5 例：权限常量取值与官方一致 / 全仓不再有裸数字权限值 / `specify_user_ids` 当前未使用）。`tests/sdk-surface.test.ts` 另加**能力声明与实现一致性**分组（2 例）。

- **补齐 manifest 的 `channels.qqbot` 配置 schema（Control UI 配置表单）**。`channels.qqbot` 段的配置 schema **只能**来自 `openclaw.plugin.json` 的 `channelConfigs.qqbot.schema`——框架的 registry 只从 manifest 采集通道 schema（`manifest-registry` 的 `buildRecord` → `collectChannelSchemaMetadataWithOwnership` → `prepareChannelConfigSchema`）；插件运行时的 `plugin.configSchema` 走的是**插件级** `plugins.<id>` 段，管不到 `channels.qqbot`。
  此前 manifest 只声明了 `appId` / `clientSecret`，而插件实际读取的配置项有 **27 个**（`QQBotAccountConfig`）：`dmPolicy` / `allowFrom` / `groupPolicy` / `groupAllowFrom` / `groups`（含 `requireMention` / `toolPolicy` / `historyMode` / `unmentionedInbound` 等子项）/ `rateLimit`（三层限流）/ `transport` / `webhook` / `markdownSupport` / `audioFormatPolicy` / `urlDirectUpload` / `defaultRequireMention` / `groupCoalesce` / `deliverDebounce` / `typing` / `inboundDebounce` / `commands` / `streaming` / `progressCard` / `userAgentSuffix` / `clientSecretFile` 等。结果是 **Control UI 的 QQ 配置表单只有两个字段**——用户想配群策略、白名单、限流、流式、进度卡片等，只能手写 JSON。
  现补齐：
  - **schema 顶层 30 个字段** + **`accounts` 段 27 个字段**（逐字段列举而非 catchall，好让 UI 渲染出对应控件），`additionalProperties: false`（与 Telegram 一致，作用是**挡住拼错的字段**而非放行）
  - **24 条 `uiHints`**（label + help），覆盖私聊准入、群策略、群配置、限流、传输方式、流式、进度卡片、防抖、指令面板、多账号等，help 文本写明默认值与 QQ 平台的特殊约束（如「群主在客户端选的推送模式插件不可控」「openid 按账号隔离」「防抖窗口钳制范围 [0, 60000]」「卡片只走被动回复不烧主动预算」）
  - `capabilities.inlineButtons` 声明为与 Telegram 同款语义（`off` / `dm` / `group` / `all` / `allowlist`）——**注意**：配置侧 `capabilities` 在框架语义下是「只增不减」的并集项，插件侧的 `messageToolCapabilities` 才是提示词侧的实际开关，故该字段目前是**声明位**而非生效开关（生效开关见上方「私聊（C2C）能力声明与平台真实语义对齐」的插件侧实现）
  - 新增 `tests/manifest-config-schema.test.ts`（15 例）——锁定「manifest 能被框架 `loadPluginManifest` 解析」「schema 覆盖 `QQBotAccountConfig` 的**全部**键（顶层 + accounts 段）」「**嵌套配置块的子字段**与对应 TS 接口逐项一致」「顶层与 accounts 段的嵌套 schema 逐字一致」「**框架真实的通道配置校验路径**能接受 setup 产出的配置」「uiHints 每条都有 label + help」。
- **修正 manifest schema 的四处不匹配（Sourcery 评审发现）**。`additionalProperties: false` 下 schema 与真实配置结构的偏差会**直接拒掉用户的配置**（框架的通道配置校验走 `validatePluginSchemaValue`，与 Control UI 打开/保存配置同一条路径），故以下四处不是「描述不准」而是**功能缺陷**：
  - **`deliverDebounce` 的子字段名写错**：schema 写的是 `debounceMs`，运行时实际读 `windowMs` / `maxWaitMs` / `separator`（`DeliverDebounceConfig`）。用户按 schema 配 `windowMs` 会被拒，按 schema 配 `debounceMs` 会被静默忽略。
  - **`progressCard` 漏 `maxLines` / `reserveQuota`**：这两个字段是实打实在用的（`maxLines` 控制 checklist 渲染行数，`reserveQuota` 为最终回复保留被动配额槽），漏了就没法配。
  - **漏 `mediaMaxMb`**：`src/setup/finalize.ts` 的 `applyAccountDefaults` **自己**就会往配置里写 `mediaMaxMb: 200`（扫码/手动登录流程都会调用），schema 不认它 → **用户跑完 setup 就得到一份 schema 拒绝的配置**。
  - **`accounts` 段的嵌套字段全是裸壳**（`{"type": "object"}`）：UI 渲染不出子控件，且拼错的键被接受。现改为与顶层**逐字一致**的完整定义。
  相应的测试也加严了：字段覆盖检查从「顶层键在不在」扩展到「**嵌套子字段**逐项对照 TS 接口」+「顶层与 accounts 段逐字一致」+「用框架**真实**的 `validatePluginSchemaValue` 验证 setup 产出的配置可被接受」+ 一条**反向断言**（确认该校验路径对 `additionalProperties: false` 确实敏感，否则上面的「通过」是假的）。**注**：不能用 `validateJsonSchemaValue` 做这件事——它只校验 schema 本身的形状，不做实例值校验，对 `additionalProperties: false` 完全不敏感，测出来的「通过」是假的。

### 变更

- **插件键盘类型与 QQ SDK 结构对齐**：`src/types.ts` 的 `KeyboardButton.render_data` / `.action` 与 `KeyboardAction.data` / `.permission` 改为**必填**（此前可选，导致本插件的键盘类型无法直接交给 SDK 的 `bot.send({ keyboard })`，只能在边界处做强制转换）。
- **`capabilities.unsend: false` 的原因订正**：该字段表达的是「**本插件已实现该动作**」而非「平台是否支持」。QQ 平台**确实支持**撤回（`DELETE /v2/users/{openid}/messages/{msg_id}`，限 2 分钟内、仅限机器人自己发的消息，SDK 也已封装 `bot.recallMessage()`），但本插件**未实现** message 工具的 `unsend` 动作处理器，故如实声明为 false。`edit: false` 则是**平台真的不支持**（QQ 无编辑消息接口）——两者原因不同，注释已分开表述。
- **`capabilities.reply: true` 补充实际表现说明**：QQ 支持引用回复，但分两条路径——被动回复用 `msg_id` 锚定；SDK 在**非 markdown 模式**（`msg_type=0` 纯文本）下额外下发 `message_reference` 字段渲染引用块，markdown 模式（`msg_type=2`，插件默认）下只有锚定回复。

---

## [2.7.0] - 2026-10-20

### 新增

- **接入 openclaw 10.5 的通道插件契约（地板不动，peer 与钉版仍为 2026.9.1）**。逐子路径 diff 实测：9.1 → 10.5 的 `plugin-sdk` **净增 29 个子路径 / 净删 9 个**（删的 9 个在 10.2 已删，10.2–10.5 无新增删除），而**本插件用到的 26 个子路径中，19 个的导出面逐字未变**——即 10.5 官方文档里的绝大部分「通道插件最佳实践」在 9.1 就已存在，**不抬地板也能吃到 10.5 的能力**。本次落地四项：
  - **`messaging.inferTargetChatType`**（`src/messaging-adapter.ts` + `src/outbound/target.ts` 的 `inferQQBotChatType`）：宿主做「隐式 owner 心跳投递」时依赖通道**直接给出目标对应的会话类型分类**，通道不提供时宿主只能走通用路由搜索，Gateway 状态会一直报 `waiting for route`。语义：`qqbot:c2c:*` / 裸 openid → `direct`，`qqbot:group:*` → `group`，**其余一律 `undefined`（不猜）**——QQ 频道（`qqbot:channel:*`）本插件不支持，猜成 `direct` 会把路由带偏。
  - **`config.inspectAccount`**（`src/config.ts` 的 `inspectQQBotAccount`）：补上 10.5 官方推荐的**只读账户巡检面**。`resolveAccount` 是运行期路径、允许快速失败；而 `openclaw status` / `openclaw channels status` / doctor / config 修复等只读命令路径不该为了「描述配置」而触发 token 交换或扫码登录。巡检只描述状态（`appIdSource` / `appIdStatus` / `secretSource` / `secretStatus`），且**全程不读盘、不 materialize 凭据**——凭据来源已配置但当前只读路径取不到时上报 `configured_unavailable`，而非谎报「未配置」或直接抛错。
  - **`capabilities.tts.voice` 声明**：`{ synthesisTarget: "voice-note", transcodesAudio: true, captionedFinalText: false }`。此前**未声明** → 框架把 QQ 的 TTS 当普通音频文件（`audio-file`）投递，而不是语音气泡；且 `captionedFinalText: false` 是必需的——QQ 语音消息不带文字说明，声明为 true 会让框架把终稿正文 defer 成语音附注文本（`shouldDeferFinalTtsText`）而正文永不到达。**刻意仍不声明 `capabilities.nativeCommands`**——QQ「指令面板」是「点面板把指令文本填进输入框」的引导型 UI，不是框架意义上的 provider-native slash command，声明它会与 `commands.text=false` 的文本斜杠指令路由语义冲突。
  - **字形簇安全分块**（`src/outbound/grapheme.ts` + `src/outbound/chunker.ts`）：接 openclaw 10.5 新增的 `openclaw/plugin-sdk/text-grapheme`（`findGraphemeChunkEnd`）。此前框架 `chunkMarkdownText` 按「换行/空白」断点切块，**中文长句没有空白时会在硬上限处直接截断**，切点落在 emoji（代理对 / ZWJ 序列 / 组合符号）中间就把字形切碎、QQ 侧渲染成豆腐块；而本地 GFM 表格 fallback 则是**整块不切**，超限消息被平台直接拒收（消息丢失）。现对**仍超限**的块做二次切分（优先换行断点 → 空格断点 → 字形簇边界），保证每块 ≤ 上限且不切碎 emoji；**续段补回结构上下文**（代码围栏包裹 / 表格表头），并把上下文开销计入切分上限（否则补完反而超限）。该子路径**9.1 基线不存在、且发布包不带 `.d.ts`**，故按「能力探测 + 本地 `Intl.Segmenter` 等价回退」实现（懒调用 + try/catch，子路径缺失不影响插件加载与分块行为），并在 `tests/sdk-surface.test.ts` 的 `EXEMPT_SUBPATHS` **显式登记豁免**（理由与 `webhook-ingress` 的「静默失效」本质不同：回退路径功能等价，且有行为测试兜底）。本地回退实现**逐行对齐官方 `dist/grapheme-*.mjs`** 并用差分测试锁定（20 个用例的期望值由官方实跑产出）——对齐过程中修掉两处真 bug：官方 `avoidTrailingHighSurrogateBreak` 的 `end + 1` 兜底分支缺失会导致「文本以 emoji 开头且预算很小时切分零进展、整块原样超限被平台拒收」；以及官方契约允许「预算内放不下完整字形簇时的代理对安全部分切」，本地实现一度把切点强行吸附到簇边界、与官方行为分叉。
- **回归测试**：`tests/channel-contract-10-5.test.ts`（14 例：会话类型推断四类目标 / 只读巡检三态 / 凭据文件「不读盘 + 启动时materialize + 互斥」/ capabilities 声明）与 `tests/chunker-grapheme.test.ts`（19 例：与 openclaw 10.5 官方实现的**差分测试**（20 个用例，期望值由官方实跑产出）/ 代理对与 ZWJ 序列不被切开 / 超限块必被切开且内容不丢 / 续段补回代码围栏与表头且表格不被切在行中间 / 能力探测回退路径行为正确）。

### 修复

- **结构上下文开销未封顶：一条超限消息会炸成上千条垃圾消息（分支评审发现）**
  `src/outbound/chunker.ts` 的续段要补回围栏包裹 / 表格表头，这部分开销要从切分预算里扣。此前两个漏洞叠在一起：
  - **围栏 info string 取整行**——`line.slice(m[1].length).trim()` 把 marker 之后的**整行**当成语言标识。LLM 常输出的超长单行（行内 JSON / 行内代码）整行都是 payload，重开前缀直接膨胀到超限；顺带该切法在**有前导空白**时还会把 marker 的头几个字符误当成 info string 的一部分。
  - **负预算被钳成 1**——`Math.max(1, limit - overhead)` 把「前缀本身已超限」的事实掩盖成「每段只剩 1 字符」。

  实测复现：5114 字的超长单行围栏被切成 **5110 块、其中 5109 块各 5120 字（全部超限 → 平台拒收）**。修复照抄框架 `resolveFenceReopenLine` 的**逐级降级**：完整开栏行放得下就用 → 否则降级为裸 marker → 再放不下放弃围栏上下文；info string **只取首个 token**（语言标识，超过 32 字符视为没有语言标识）；表头上下文另加**预算规则**——上下文开销 > 正文预算（overhead > limit/2）时整段放弃上下文按纯文本切。另补**首刀不得落在围栏开栏行内部**（框架同义约束 `minProgressIdx`），否则首块只剩一个孤零零的 ```js。
  修复后同一输入切成 **2 块（5000 + 124）、零超限**，与框架路径同形。**框架路径本身无此问题**（`rt.channel.text.chunkMarkdownText` 自带封顶），受影响的是本地 GFM fallback 这条安全网。新增 `tests/chunker-context-overhead.test.ts`（11 例）锁定——末例是**伪随机不变量测试**（固定种子、300 轮）：每块 ≤ 上限、内容不丢、块数不爆炸（命中围栏前缀 106 次 / 表头前缀 105 次，非空转）。
- **`enforceChunkLimit` 注释覆盖面收敛**：该函数只处理**严格超限**（`length > limit`）的块；框架 chunker 对无空白中文长串会切出**恰好等于 limit** 的块，其切点只受代理对级保护，切点落在 ZWJ 序列或组合符号中间时仍会切碎字形——该残留**在框架路径上依然存在**，注释改为准确表述并在 AGENTS.md 记录边界（真修需在切点处重锚定，成本另议，暂不处理）。

- **`clientSecretFile` 是「声明了但从不读取」的死配置**。`resolveQQBotAccount` 此前只把 `secretSource` 标成 `"file"` 却把 `clientSecret` 留空——于是 `resolveDefaultQQBotAccountId` 认为该账号「可运行」（`accountShapeRunnable` 的 `hasSecretSource` 含 `clientSecretFile`）并把它选为默认账号，但网关启动时又因 `clientSecret` 为空直接放弃（`gateway/lifecycle.ts`），用户表现为「配了文件凭据却静默起不来」，且 `openclaw status` 会把它误报成未配置。
  修复按「读盘只发生在该发生的地方」重新组织：
  - `resolveQQBotAccount` **全程不读盘**——它是热路径（每次出站发送都解析一次账号），同步 `stat`/`readFileSync` 会阻塞事件循环（网络挂载上可能卡死整机）；凭据文件改为在**账号启动时读一次**（`materializeQQBotAccountSecret`）
  - **内联密钥与凭据文件强制互斥**——两者同时存在时内联优先、文件被**静默忽略**（用户表现为「配了文件凭据却还在用旧密钥」），写入时清掉另一个
  - **注销同时清 `clientSecretFile`**——只清内联的话账号仍能用同一份文件凭据起来，等于没注销
  - **`isConfigured` 语义三处对齐**（config 适配器 / setup finalize / 只读巡检）：`secretSource === "file"` 且配了 `appId` 即视为已配置，否则已配好文件凭据的账号会被误判为未配置、被拉去重新扫码
  - 读盘缓存按 `mtimeMs + size + ino` 判定——只看 mtime 会在「轮转密钥但沿用旧 mtime」（备份还原 / `cp -p` / 某些挂载的时间精度）时读到旧值
- **语音（语音条）投递口径与 QQ 平台对齐（2026-10-20 核实官方文档）**
  官方《富媒体消息概述》的富媒体限制是**体积制、不是时长制**：`file_type` 3 语音（silk）**软限制 20MB / 硬限制 200MB**，「超过软限制会降级为文件类型上传，超过硬限制会报错」；平台只把 **silk/mp3/wav/ogg** 渲染成语音条。**平台文档里没有任何语音时长（秒）限制**——「60 秒以内是语音条」是体积与时长的相关性错觉（TTS 语音通常只有几百 KB～1 MB）。
  我们代码侧此前有两处与平台不一致：
  - `inferMediaKind` 把 `.amr` / `.flac` / `.aac` / `.m4a` 也判成 `voice`——平台不认这些格式，会隐式降级成文件卡片，还丢掉我们设的文件名。现只认平台明确的 4 种格式，其余按文件投递（结果一致、行为可预期）。
  - 语音**不做体积检查**，纯靠平台隐式降级。现抽出 `resolveOutboundMediaKind`，语音超 20MB 软限制时**显式**降级为文件投递并打 WARN 日志。
  另核实：官方《消息类型》页明确**表情表态仅频道支持**（单聊/群聊 ❌），故 `capabilities.reactions: false` 与平台一致。

### 变更

- **openclaw 2026.10.5 起，框架会在后台复盘改动 skill 后，向触发它的那次会话主动发一条「💾 Learned: updated `xxx` (…). Say "undo" to revert this skill change.」通知**（**行为变更说明，非缺陷，本插件未做任何改动**）。
  这是 openclaw 10.5 新增的 Skill Workshop（自学习）功能。逐版本核对 dist 确认：**9.1 与 10.1–10.4 都有后台复盘，但都没有「外发通知」这一步**（10.5 才加的 `postWorkshopChangeNotice`），所以升级到 10.5 后才会看到这条消息。
  - **默认就是开的**：`skills.workshop.autonomous.mode` 的默认值就是 `"auto"`（不配即开）。
  - **群聊同样会收到**：投递判定只有「渠道可投递 + 有 target.to」两条，**没有「是不是群」的条件**；而且这是框架**主动外发**的出站消息，不经过入站中间件链 → 群里的「仅被 @ 才响应」（`requireMention`）对它**无效**。
  - **在 QQ 侧按主动消息发送**：该通知的 payload 只有 `{text}`、不带 `replyToId` → 不消耗被动回复配额，走 QQ 主动消息通道（受其频率/风控限制）。
  - **不需要时**配 `skills.workshop.autonomous.mode: "off"` 关掉自动复盘（`skill_workshop` 工具本身仍在，agent 主动 `/learn` 与手改 skill 不受影响）；也可用 tool policy 按**群 / 发送者维度**单独禁 `skill_workshop`（准入检查在 `prepareSkillExperienceReviewCandidate`，policy 链含 `groupPolicy` / `senderPolicy`）。

### 文档

- **AGENTS.md 补 2026.10.5 盯版结论**：子路径增删全量、审批面「10.5 重构了 native 审批 runtime」说法的实测纠正（`createChannelApprovalNativeRuntimeAdapter` 工厂签名两版一致；`presentation.buildPendingPayload` 与 `transport.*` 的参数属性集逐项相同，10.5 只是把内联对象类型重组成具名 context，**通道侧回调签名一字不改**，故审批功能无需返工）、TTS 配置 schema 两版逐字相同（`config-contracts` 新增的 `TtsMode` / `TtsPersonaConfig` / `TtsPersonaFallbackPolicy` 只是 9.1 就存在类型的重新导出，`SessionResetMode` 是会话重置策略、与 TTS 无关）、群话题（group thread）是 10.5 全新能力且配置在顶层 `cfg.broadcast["<channel>:<peerId>"]`、29 个新子路径里 20 个对 TS 消费方等于「无类型」需补 ambient stub、`feature-contract` / `feature-plugin` 是 typebox 的插件功能 RPC 契约而非「通道能力声明」。

---

## [2.6.1] - 2026-10-16

### 修复

- **任务 turn 运行期间，`/stop` 等旁路消息被排队阻塞，c2c 插嘴语义失效**（v2.5.0 引入防抖合并后的回归，含两轮 Sourcery 评审闭环）。用户报告：任务执行中发送 `/stop` 无法及时送达 openclaw，总要等任务跑完命令才被 dispatch 进框架。根因在插件与框架 debouncer 的配合方式：防抖 `onFlush` 返回 `admission === completion`（同一个 promise，覆盖整个 turn run），而框架 debouncer（`dist/inbound-debounce-*.js`）的 `enqueue` 对旁路项（控制命令 / 斜杠命令 / keyed 答案）在**同 key 存在 in-flight 任务链时会排队等其 settle**——于是任务 turn 不结束，同发送者的 `/stop` 就进不了 dispatch，`exclusive + abortSignal` 的插嘴取消完全失效；更隐蔽的是挂起 ask_user 的 keyed 答案走同一旁路，会被**自己正在等待的 turn** 死锁（答案永远送不进去）。修复：**admission（放行）与 completion（typing 续命）解耦**——`dispatchToOpenClaw` 新增 `onTurnSubmitted` 选项，从框架 `turnAdoptionLifecycle` 的 `onAdopted` / `onDeferred` / `onAbandoned`（= turn 已入 lane 队列）触发，防抖据此提前放行同 key 任务链，completion settle 时兜底（ingest 丢弃 / dispatch 抛错 / adapters 缺失等路径链不悬挂）；typing 续命语义不变（`enqueueC2CInboundMessage` 仍等到 batch dispatch 完成才 resolve）。信号刻意取 lane 决策而非「inboundRun 已调用」：框架 `runChannelTurn` 到真正入队还有 ingest → classify → preflight → resolveTurn 多个异步段，调用时放行会让 `/stop` 抢在前一批次入队前到达 lane、无处可取消（Sourcery 二轮意见）；此后同 key 旁路必然晚于本 turn 入队，顺序确定。
- **退出冲刷丢已提交 turn 的回复**（Sourcery 首轮意见 1）。admission 提前放行后，SIGINT/SIGTERM 的 `flushAllC2CInboundDebouncers` 会在 lane 决策处即返回，shutdown handler 随即 `forceExit`——退出宽限（≤1.5s）内本可跑完、把回复发完的 turn 被杀。修复：退出冲刷改**两段式**——第一段逐 key `flushKey` 等 lane 决策，第二段等全部在途 completion（`activeCompletions` 登记簿，settle 自移除）；仍在 runtime.ts ≤1.5s 有界封顶内，不会无界等 turn（Ctrl+C 卡死是刻意拒绝的）。
- **跨窗口串行语义显式拍板**（二轮评审发现）。放行在 lane 决策处的直接后果：**窗口外**的同发送者消息（如 10 秒后再发的第二个文件）不再排队等运行中的 turn 跑完——turn B 以 exclusive 入场会 abort 运行中的 turn A。v2.5.0–v2.6.0 因 `admission === completion` 意外获得的「全部同发送者消息串行」就此放弃，c2c 恢复 pre-v2.5.0 插嘴语义（对齐框架 `createInboundDebounceFlush` 在 adopted/deferred 即 markAdmitted 的契约）；**窗口内合并（防抖特性的存在理由）不受影响**。刻意不做「只放旁路项插队」的收窄：那需要设计红线已否决的 enqueue 早退式旁路或对抗框架 debouncer，且会让普通文字消息（改需求、追问）重现「等长任务跑完才 dispatch」的同款缺陷。该决策连同理由已写入 AGENTS.md 红线与模块头。
- **包根类型导出缺失**（Sourcery 意见 4）：`DispatchToOpenClawOptions` 随 `dispatchToOpenClaw` 在包根 `index.ts` 导出，TypeScript 消费方可按名导入。
- 回归测试 `tests/inbound-debounce.test.ts` 26 → **33 用例**：新增「运行中 turn 不阻塞 `/stop` / 控制词」「放行取 lane 决策时点（入队前不抢先）」「dispatch 失败不悬挂、不卡同 key 后续旁路」「退出冲刷两段式」「挂起 ask_user 的 keyed 答案立即 dispatch（死锁类钉子）」「跨窗口消息插嘴语义」六组钉子，全部经反向验证（对 v2.6.0 代码转红）；AGENTS.md 防抖红线同步更新（含此前用例计数 25 的欠账修正）。

---

## [2.6.0] - 2026-10-14

### 新增

- **白名单未命中不再静默丢弃：被拒用户收到可操作的诊断提示**。`dmPolicy` / `groupPolicy` 为 `allowlist`（默认）时，发送者不在 `allowFrom` / `groupAllowFrom` 的消息此前被 `dynamicAccessControl` 直接 `ctx.stop('access:not_allowlisted')` 丢弃，用户侧**零反馈**——「bot 挂了」「bot 装睡」「allowFrom 配错了」三种情况完全无法区分，只能翻服务端日志。而 OpenID 是 per-account 的（bot A 拿到的 openid 在 bot B 上无意义），配错本身就是高频误配。现新增 `src/features/access-notice.ts`，在拦截前发一条诊断消息：**私聊恒回告**，文案带出**被拒者自己的 OpenID** 与准确配置路径，用户可直接复制粘贴后热更新生效，无需另跑 `/bot-me`；文案**绝不回显白名单内容**，不向陌生人泄露配置。**群场景仅在被 @ / 引用 bot 时回告**：群提示是公开广播，bot 被拉进陌生群时逐条回「本群不在白名单」等于对外广播该 bot 配了白名单，全量推送群里还会变刷屏；只有明确点名 bot（`GROUP_AT_MESSAGE_CREATE` / `mentions[].is_you` / 内容 `<@!appId>` 标记 / 引用 bot 出站消息）时对方才可能在等回复。@/引用判定与 `mentionGate` **同源**——隐式引用逻辑收敛为 `ref-index-store` 导出的 `isQuoteOfBotMessage`，由 `middleware-setup` 的 `isImplicitMention` 回调与本提示共用，杜绝两处各查一遍 ref-index 导致的语义漂移。**节流**：同一被拒实体（私聊 = 发送者 openid / 群 = groupOpenid）10 分钟冷却 + 每账号每日 50 条上限，防陌生人把 bot 当回声板。**发送走被动回复、不吃每日主动预算**：SDK 的 `deriveReplyTarget` 已把当前入站 `messageId` 挂在 `ctx.replyTarget.msgId` 上，`sendText` 见 msgId 即下发 `body.msg_id`；被拒消息没有 turn，不存在跟别的 turn 抢配额，而绕网关锚点选取反而可能在死锚点时降级主动——**把每日预算暴露给刷屏者**。已知残余：不预扣插件侧被动配额、不受控发号（SDK 准随机 msg_seq），锚点已死时平台直接拒绝而不转主动重发——对诊断消息是保守方向。**保持原样的边界**：`disabled` 是管理员显式拉下的总闸（此时回话等于架空该开关，仍静默）；`pairing` 模式本就有配对挑战文案。回归测试 `tests/access-notice.test.ts`（33 例：文案 / @ 判定四路 / 冷却与每日上限 / 中间件端到端，含发送失败回滚、发送超时、群静默分支、迟到失败竞态）。

### 修复

- **拒绝提示的五个边界缺陷**（Sourcery 评审第 1 轮：9 条意见，6 条采纳 / 3 条经代码核实驳回）。(1) **命名账号的主配置路径此前指向错误层级**：文案恒把顶层 `channels.qqbot.allowFrom` 当主路径，而该键只属于 default 账号——命名账号的用户照着改会被 `resolveQQBotAccount` 忽略、拒绝依旧；现命名账号主路径改为 `accounts.<id>.allowFrom`。(2) **群提示泄露内部 accountId**：`accountHint` 原样拼出真实账号名，群成员触发一次即可看到；现群场景改为泛化指引「同名键在 `channels.qqbot.accounts.<accountId>` 下」，不出现真实账号名。(3) **发送挂死会拖住拦截**：中间件 await 的是裸 SDK 发送，请求不 settle 就永远走不到 `ctx.stop`，被拒消息的处理一直悬着（占住 c2c 防抖槽位）；现加 8s 本地超时（`dynamicAccessControl` 的 `noticeTimeoutMs` 仅供测试注入短值）。(4) **超时与确定性失败混为一谈**：超时属结果不明（平台可能已投递），回滚冷却会让下一条被拒消息立刻再发一条、用户收到重复诊断；现超时保留冷却不 `release()`，只有确定性失败才回滚。(5) **`release()` 会抹掉更新的预留**：一次发送挂起超过冷却窗口后同实体的新预留已就位，旧请求的迟到失败若无条件 `delete key` 会连新冷却一起清掉；现 `release()` 校验 token，仅在本次预留仍是持有者时回滚。另修容量控制淘汰未过期冷却条目的问题（淘汰会让节流形同虚设）——改为**宁可临时超出上限也不淘汰**，条目寿命即冷却窗口，稳态规模自然封顶。**驳回的三条**：①「`ctx.bot.sendText` 绕过 `QQBotGateway` 的锚点选取与配额记账」——不成立，SDK `deriveReplyTarget`（`QQBot.js:722/725`）已把入站 `messageId` 作为显式锚点挂在 `ctx.replyTarget.msgId`，`sendText` 见 msgId 即走被动回复；且绕网关会在死锚点时降级主动重发，等于把每日预算暴露给刷屏者，方向相反。②「被拒消息因 `ctx.stop` 早于 `cacheMsgId` 而没有锚点」——**首轮此条驳回理由有误，二轮经源码核实纠正**：插件的 `cacheMsgId` 挂在 `bot.on('message')`（链尾 downstream，经 `handleMessage` 调用），而 `ctx.stop()` 不调 `next()` 会让 `runMiddlewareChain` 在 `ctx.stopped` 分支直接 return，downstream 不执行——被拒消息确实进不了 msgid-cache，Sourcery 的前提成立。驳回结论之所以仍成立，是因为提示根本不用 msgid-cache：SDK 在组链之前就 `deriveReplyTarget(raw)` 把入站 `messageId` 挂到了 `ctx.replyTarget.msgId` 上。这条反直觉的结构事实已同步写入 `access-notice.ts` 头注释与 AGENTS.md——**若后续维护者据错误论证把提示改走网关 `attachMsgIdWithQuota`，会挑到更早的缓存 msg_id 或降级主动，恰是本设计明确避开的路径**。③「冷却与每日计数应持久化以跨重启/多实例共享」——本插件一个 accountId 对应一个网关进程，内存态与既有 `proactive-budget` / SDK rateLimiter 同惯例，重启清零只放宽防松紧度、不涉及正确性，落盘属过度设计。

---

## [2.5.0] - 2026-10-14

### 新增

- **私聊入站消息防抖合并：文件 + 伴随文字组成单个 turn**（含三轮 Sourcery 评审闭环）。QQ 私聊除图片外，文件与文字只能是两条独立消息（QQ 无「文件描述」附件窗口），而 c2c turn 可插嘴——先发的文件 turn 会被随后到达的文字**直接打断**（exclusive + abortSignal，文件处理半途而废），这是结构性缺陷而非体验问题。新模块 `src/features/inbound-debounce.ts` 在 handleMessage 层把同一发送者在防抖窗口内的连续消息合并为一次 dispatch，复用框架官方防抖原语（`openclaw/plugin-sdk/channel-inbound` 的 `createInboundDebouncer` / `resolveInboundDebounceMs` / `shouldDebounceTextInbound`，telegram 通道同款；滑动窗口——每条新消息重置计时，框架硬上限 `debounceMs × 5` 防连珠炮无限延期）。合并语义：按**平台事件 timestamp 稳定排序**（中间件链并发执行，附件下载慢的早到消息可能晚于快消息完成 enqueue，入队顺序 ≠ 到达顺序），载体 = 最新到达消息的 ctx/msg（被动回复锚点 / 请求上下文取自它），`assembledBody` 加 `[消息 i/N]` 分节头拼接、`processedAttachments.media` 按序 concat（保住框架正规媒体通道的 media facts，文件 localPath 进 MediaPaths）。三类旁路在 `shouldDebounce` 内返回 false（经框架序列化：先冲刷同 key pending buffer 再执行，顺序保持）：控制命令（stop/esc/abort/exit）、斜杠命令（rawBody 以 `/` 开头，合并会破坏命令标记）、多问题 ask_user keyed 答案（合并会改写 `1: 3\n2: 1` 使框架认领失败、ask_user 挂起）。**入队 await 语义（typing 续命）**：enqueue 阻塞至 batch dispatch 完成才 resolve——SDK 并发处理消息、held-open 中间件链不阻塞其他消息，typing 续期 timer 据此活到 turn 结束（与防抖前行为一致）；非载体项在 flush 开始先 resolve，只留载体一个续期源。防抖中途被禁用（配置热更新）先 `flushKey` 该发送者 pending buffer 再直发（保序，防旧 buffer 晚于新消息 flush 造成乱序 + turn 打断）。退出冲刷：框架 `drain()` 不冲刷 pending buffer（flush timer 是 unref 的，退出时永不触发），对自跟踪 key 逐个 `flushKey`，SIGINT/SIGTERM 有界等待（≤1.5s）——无界等 turn 会让 Ctrl+C 卡死、纯 exit 丢窗口内消息，有界等待取中。与 telegram 刻意相反：**纯附件消息必须防抖**（telegram 默认 lane 媒体直发——`shouldDebounceTextInbound` 的 hasMedia 分支返回 false——本插件场景正是要 hold 住文件等伴随文字，故 hasMedia 刻意传 false、仅借它的控制命令判定）。**注意默认开启**：每条私聊消息的 dispatch 固定延后一个窗口（3000ms），这是合并的固有代价；配置优先级 `channels.qqbot.inboundDebounce.{enabled, debounceMs}`（`0`/`false` 关闭）→ 框架 `messages.inbound.byChannel.qqbot` / `messages.inbound.debounceMs` → 默认 3000（钳制 [0, 60000]）。群聊恒不防抖（框架 followup 队列已承担合并，且 mention 门控语义要求逐条判定）。实现过程中修复的 CI 事故：runtime.ts 静态导入 inbound-debounce 形成环 `plugin-logger → runtime → inbound-debounce → dispatch → plugin-logger`，dispatch 图内模块顶层求值撞上未初始化的 plugin-logger（tsx/esbuild 下 `__name is not a function`、三个测试文件加载期崩溃），exit hook 改动态 import 断环。回归测试 `tests/inbound-debounce.test.ts`（26 用例：配置矩阵 / 合并纯函数 / 窗口合并 / 三类旁路保序 / 到达排序 / typing-hold / 滑动窗口 / 中途禁用保序 / 跨账号隔离 / 退出冲刷）；`tests/sdk-surface.test.ts` 守卫自动纳管 `channel-inbound` 子路径（两版 SDK 均在，无需抬地板）。

### 修复

- **多问题 ask_user pending 会话键 account-blind**（Sourcery 评审第三轮发现）。`question-helpers` 的 `pendingByConversation` 会话键原为 `${scope}:${targetId}`——QQ openid 是 per-account 的（bot A 与 bot B 的同字符串 targetId 指向不同用户），不带账号维度会让 A 账号的 pending 多问题误命中 B 账号同 targetId 的会话：secret-capture 的「多问题红线放行」误触发、防抖 keyed 旁路误旁路（文件+文字被拆开直发，文字打断文件 turn）。修复：accountId 纳入会话键第一维（`${accountId}:${scope}:${targetId}`），`registerPendingMultiQuestion` / `findPendingMultiQuestionByConversation` 全链路补 accountId 必填首参，dispatch（投递登记）/ secret-capture（红线放行）/ inbound-debounce（keyed 旁路）三个生产调用点同步传插件账号 ID。

---

## [2.4.1] - 2026-10-12

### 修复

- **static 流式模式下长回复的最终正文被静默丢弃（issue #44）**。配置 `channels.qqbot.streaming = { mode: "partial", sendMode: "static" }`，agent 长回复（600+ 字符）且中途调用工具时，QQ 侧只收到若干段碎片，**最终那段完整总结正文完全没送达，且全程无任何错误提示**。根因在 `computeUnsentRemainder()`：它以「最后一段已承接文本」为前缀基准计算 final payload 的未流出增量，而当 final 文本是**另一段从未流出过的内容**（末段一条 partial 都没到达）时，前缀 / 行首边界 / 空白归一化前缀全部失配，差量返回空串——于是「已被承接」与「从未承接」两种语义被折叠进同一个空串，控制器与 dispatch 的两层兜底同时空转；`handleFinalize()` 随后把空缓冲收尾记为 `done (finalize:fallback)`，终态是 `done` 又让失败兜底块不触发，正文就此静默消失。修复：把二值差量升级为**三态匹配**（新增 `FinalTextMatch` 与 `matchFinalText()`，判定规则与旧实现逐条一致，`computeUnsentRemainder()` 退化为薄封装、对外空串语义不变），并在 `absorbFinalText()` 增加补发分支——**static 模式下若当前缓冲为空（即本段一条 partial 都没流出）且 final 与已承接段完全无关，判定「本段从未承接」，立即用 `sendStatic` 把 final 文本整段补发一条**，同时推进差量账本使 dispatch 末尾的 `[stream-final]` 兜底自动归零（不会两层各发一遍）。补发前置四条件（static 通道可用 / 缓冲为空 / 至少已发一段 / 未走外部投递通道）全部成立才动手，因此 footer 合并、多段拼接增量、`ask_user` 外部投递等既有路径行为不变。**stream 模式有意不改**：「final 与流内内容无关」在 stream 下对应「模型重写」，流内内容已对用户可见，补发会造成重复，仅新增一条 INFO 留痕。issue 中建议的「把 `finalize:fallback` 改成 `failed` 让上层兜底」**经实测证伪且会更糟**：static 模式下 `shouldSuppressFinalTailFallback` 恒为 `true`，改成 `failed` 等于主动关闭唯一的那层兜底，正文照样发不出。可观测性同步补齐：终态原因新增 `finalize:rescued` 与静默的 `finalize:fallback` 区分开（后者不等于「正文已送达」），补发 / 丢弃各留 INFO 日志，dispatch 侧新增 `[stream-final] payload received chars=N`——没有这条即证明框架未投递 final 文本，属于另一类问题。回归测试 `tests/streaming-static.test.ts`（新增 12 例）与 `tests/stream-usage-footer.test.ts`（新增 Part 3 端到端 5 例）；`tests/dispatch-error-notify.test.ts` 的 fixture 一并修正——该用例注释写「final 与流式内容一致」，实际文本却与流内毫不相关，等于在断言本 bug 的丢失行为，现按其本意改为已流出段落的精确复现，继续守住 issue #8 的去重早退不变式。

---

## [2.4.0] - 2026-10-12

### 修复

- **openclaw 2026.10.2 盯版：SDK 子路径被删致插件加载失败**。openclaw `2026.10.2` **整体移除了 9 个 `openclaw/plugin-sdk` 子路径**（`channel-message`、`channel-lifecycle`、`channel-reply-pipeline`、`command-auth`、`config-runtime`、`discord`、`infra-runtime`、`telegram-account`）。本插件实际命中的**只有 `channel-message`**——progress card 渲染器 `formatPlanChecklistLines` 的唯一来源。该子路径被删时 `.d.ts` 一并消失，tsc 只报"找不到模块"，但**真正的后果是 `dist/index.cjs` 在加载期直接抛 `ERR_PACKAGE_PATH_NOT_EXPORTED`，整个插件所有功能全灭**（不是某个功能降级）。修复：把该 import 迁到 `openclaw/plugin-sdk/channel-outbound`——**9.1 与 10.2 都在**，`formatPlanChecklistLines` 签名两版一致（10.2 仅将 `plain` 选项标注 `@deprecated`，本插件未传该选项），故**基线钉版 2026.9.1 与 peer 范围 `>=2026.9.1` 均无需改动**，对老版本用户零影响。同批复核确认未受影响：其余 8 个被删子路径与 approval 侧被删的 `matchesApprovalRequestSessionFilter` / `resolveApprovalRequestAccountId` / `resolveApprovalRequestChannelAccountId` / `createChannelApprovalForwardingEvaluator` 本插件均未引用；`ChannelApprovalKind`（两版均含 `"system-agent"`）、`replyOptions` 的 `onPlanUpdate` / `suppressDefaultToolProgressMessages` / `allowProgressCallbacksWhenSourceDeliverySuppressed` / `queueModeOverride` / `sourceReplyDeliveryMode`、`room_event` + `message_tool_only`、`resolveToolPolicy`、`appendUsageLine` 在 10.2 原样存在。10.2 新增的 `ChannelGatewayAdapterV2` / `ChannelGatewayContextV2` 是**可选的 gateway V2 契约**（`ChannelPluginForGatewayVersion` 按 `GatewayVersion extends 1|2 = 1` 分派），插件未声明 `apiVersion` 仍走 V1，无需跟进。10.2 与基线 9.1 双跑 typecheck / lint:runtime / build / 全量测试全绿。

### 新增

- **被动回复配额锚点改造：旧配额优先消耗 + 平台时钟窗口 + msg_seq 显式发号 + 锚点失效兜底**（含两轮评审闭环）。出站被动锚点的选取/消耗/发号统一收敛到网关 `attachMsgIdWithQuota` 单点（此前 adapter 侧另有缓存兜底，两处口径可能不一致）：
  - **选取策略**：无显式锚点的出站从「只取最新 msg_id」改为**旧配额先用先耗尽**（`selectMsgIdForPassiveReply` 按接收时间旧→新，跳过窗口已过/额度耗尽候选）——为最新消息保留完整额度做它自己 turn 的回复锚点，**节省每日主动发送预算**。
  - **过期窗口对齐平台时钟**：入站登记时以**平台事件 timestamp**（`Date.parse`，NaN 回退本地时钟）幂等预注册配额窗口，替代旧「首次消耗时刻起算」的错误算法（真实过期时间是锚点**接收时刻**起算，不是消耗时刻）；msgid-cache 的 c2c TTL 30→60min，与配额层共用 `PLATFORM_PASSIVE_WINDOW`。
  - **msg_seq 显式单调发号**：替代 SDK 的准随机注入（可产生 0，且同 msg_id 下存在碰撞），插件自持 per-(account,msgId) 计数器从 1 起、经 `bot.send` 的 `extra.msg_seq` 显式下发，失败只回滚 count 不回退 seq。
  - **锚点失效兜底**：被动发送被平台 **40034005（msg_id 已过期）/ 40034128（回复次数超限）** 确定性拒绝时，剔除死锚点 + 回滚配额 + **同内容转主动重发一次**（此前这类失败会直接硬失败、无兜底，重复发锚点极易触发超限）；网络错（结果不明）与其他业务码不重发以免重复。
  - **评审闭环一**：progress card 等 `passiveOnly` 发送的死锚点**不转主动重发**（原错误上抛、不计每日预算——卡片绝不烧主动预算）；死锚点置 `dead` 标记防回滚复活（主动重发也失败时补偿回滚不得把 count 减回 limit 以下、死锚点被再次挂接）。
  - **评审闭环二**：配额缓存容量控制从纯 FIFO 改为**先清扫过期条目（含窗口已过的死锚点）、仍超限才 FIFO**，并让消耗/探测触达把活跃条目沉到队尾（LRU）——旧纯 FIFO 在稳态下淘汰的恰是「最旧且窗口未过」的活跃锚点（即旧配额优先要用的），淘汰后窗口被静默搬到当下 → 平台 40034005 → 烧每日主动预算；条目重建改用 msgid-cache 登记的**真实接收时刻**（诚实重建）而非 now+TTL。
  - 已知残余：媒体路径（SDK `sendMedia`）与 typing（SDK `sendInputNotify`）无 seq 透传位，仍走准随机 seq，单次碰撞概率约 4/65536，失败回滚可自愈；排障时勿按「seq 已完全受控」推断。回归测试 `tests/quota-manager.test.ts`、`tests/passive-anchor-selection.test.ts`。

- **SDK 依赖面守卫测试**（`tests/sdk-surface.test.ts`，盯版常态化）：把「插件引用的 `openclaw/plugin-sdk/*` 依赖面」固化为可执行断言，让**下一次**子路径消失在 CI 就红，而不是发版后炸。扫描 `src/**/*.ts` + `index.ts` 的全部 SDK 引用 → 断言每个子路径都在已安装包的 `exports` 内 → 用**裸 node 子进程**断言每个子路径都能 require 出来、且静态具名导入的值导出确实存在 → 额外断言 `dist/index.cjs` 能被 Node 原生 CJS 加载器 require（复刻生产加载路径）；并守住两条既有约定：ambient stub（`src/openclaw-plugin-sdk.d.ts`）声明的模块必须**确实仍无官方 `.d.ts`**（包一旦补上，ambient `declare module` 会遮蔽真实类型，typecheck 等于没验证），以及 devDependency 钉版必须精确钉在 peer 范围允许的最低版本。**扫描按引号字面量取子路径全集，不解析 import 语句形态**——初版只匹配静态 `import {…} from`，漏掉了四种同样承重的用法，评审实测确认下一版本子路径删除仍会全绿放行：`await import('…/approval-gateway-runtime')`（审批按钮 tap 核心路径）、`import('…/question-gateway-runtime')`（ask_user 问题流）、`getReq()('…/health')` 这类字面量惰性 require（workspace / pairing / media）、`export {…} from '…/setup-tools'`（adapter/setup.ts）；形态会随代码演化增删，解析语句必然再次漏，引号字面量才是稳定全集。**豁免必须显式登记**（`EXEMPT_SUBPATHS`，默认空）：`webhook-ingress` 虽在 adapter/webhook.ts 是 `.catch()` 降级用法，但刻意不豁免——子路径被删时 `.catch` 会把故障吞成"webhook 入站静默失效"，比直接抛错更难发现，这正是守卫最该管的场景。另有两处**防守卫自身失效**的自检：ambient stub 的 `.d.ts` 探测路径用"确定存在的 core 子路径"校准（初版路径拼接多了一层 `plugin-sdk/`，探测目标恒不存在，断言永久空转永不报警），以及扫描器覆盖度自检把六条非常规形态引用的子路径钉死（扫描器一旦退化回只认静态 import 立即报错）。**具名子句的值/类型分类也必须逐项判**：`import { fn, type Opts } from '…'` 的 inline `type` 标记若被剥掉后一律当值导出，接口在运行时不存在会让守卫误报"缺少运行时值"，把人引去查一个并不存在的 SDK 缺陷——而 inline `type` 是本仓库主流写法（当前 SDK 引用恰好都没用它，属侥幸）；该分类已抽成纯函数并用合成用例单测钉死，同时保留整条 `import type` 的类型计数（否则 `typeOnly` 退化为死字段、用例标题里的类型数恒为 0 而无人察觉）。**运行时断言必须放子进程**是本测试的另一处关键设计：openclaw 是 ESM 包、部分依赖（如 `unicorn-magic`）exports 只有 `import` 条件没有 `require` 条件，而 tsx 会 patch `Module._resolveFilename`，在 tsx 进程内直接 require 这些子路径会误报 `No exports main defined in unicorn-magic`——那是加载器差异、不是插件缺陷，误判会让人去改本来没坏的代码。

- **平台互动事件扩展类型观测**：官方 `INTERACTION_CREATE` 2026-07 扩容为统一「互动事件」（type 11–20），此前插件只认按钮（11/12）与配置面板（data.type 2001/2002），其余类型掉进 approval 分支被无意义 ack 后静默丢弃。现 `handleInteraction` 按外层 type 路由：仅 11/12 走按钮回调链（ack + question/approval）；13=消息反馈、14/15/16=QQ 官方智能体平台事件仅 INFO 留痕；18/19/20（用户/群主动推送授权）留痕并记入新增 `push-authorization-store`（内存、peer 维度、跨重启不保留）——平台事件不携带授权结果（开/关），存储只做「最近一次授权操作」的可观测记录；`/bot-group-info` 新增「推送授权事件」行，与主动消息用量排障关联（群主动推送平台侧默认关闭，群主不开开关主动消息送不达）。未来未知类型留痕不猜测、不 ack。类型层 `InteractionEvent` 注释与 resolved 字段对齐官方文档（`feedback_opt`/`checked`/`action`/`message_scene`/`authorize_data`/`application_id`）。经 Sourcery 评审两条意见闭环：(1) 观测 INFO 日志中的 operator/peer/消息标识符截断为前 8 字符（`/bot-logs` 可导出日志给 c2c 用户，默认授权开放，不落完整他人标识符）；(2) 授权事件按事件自身时间戳防乱序——网关重连补发的旧事件仅累计计数，不回退最新事实（缺时间戳退化为到达顺序）。回归测试 `tests/interaction-extended-types.test.ts`（15 用例）。

---

## [2.3.0] - 2026-10-08

### 新增

- **Progress Card（进度卡片）**（PR #37）：agent 的 `progress_card` 工具（会话级多步 checklist，整体替换式更新）每次成功更新时，插件把 checklist 快照作为**独立 QQ 消息**发送——QQ 无消息编辑 API（telegram 是同一条 draft 消息反复 edit；流式 update 只接受前缀增长，checklist 状态变化必然改行），只能逐条发。渲染复用框架共享渲染器 `formatPlanChecklistLines`（`openclaw/plugin-sdk/channel-message`，与 telegram 文本模式同源）：`📋 进度 N/M` 头 + `✅`/`▸`/`▢` 步骤行，超过 8 步自动压缩为 `✅ N/M done` 头 + 完成尾部 + 当前步 + 待办尾部。挂接 `replyOptions.onPlanUpdate`（telegram 同款契约）并传 `suppressDefaultToolProgressMessages: true` 解锁 verbose 关闭时的回调转发。**配额红线**：卡片只走被动回复——发送前 `getPassiveReplyQuotaRemaining`（quota-manager 新增纯探测）剩余 ≤ `reserveQuota`（默认 1，为最终回复保槽）即丢弃，探测账号经 `resolveQuotaAccountId`（含单账号回退，与 sendText 记账同键）；`sendText` 新增 `passiveOnly` 参数兜探测→发送竞态（配额不可用返回 `passive-quota-exhausted`，不降级主动——现有调用方不受影响），**绝不烧每日主动消息预算**。发送结果未知的失败（平台报错/网络异常）记为已发送防重发且计入 maxPerTurn；防抖窗口（1500ms）内跳过的最新快照由尾随定时器补发；deliverHandler 首个非 `tool` 投递（final/媒体/ask_user）即 `stop()` + `await drain()`——等 in-flight 发送落地再放行正文，卡片永不晚于答案；清卡重置去重状态。配置 `channels.qqbot.progressCard`（`enabled`/`scope`/`minIntervalMs`/`maxPerTurn`/`maxLines`/`reserveQuota`，c2c 默认启用、群显式 `scope: 'group'|'both'` 开启——群被动配额仅 5 条/5min）；room_event 群结构性无卡片（框架不转发 plan 回调）；restricted 群默认工具集加入 `progress_card`。注意：纯通道 Gateway 框架不注入 progress_card 使用提醒，要 agent 主动用卡需在其 AGENTS.md/SOUL.md 自行引导（README 已注明）。经 Sourcery 评审六条意见闭环（5 修 1 说明保留既有语义）。回归测试 `tests/progress-card.test.ts`（37 用例）。

---


## [2.2.2] - 2026-10-07

### 修复

- **`/usage` footer 并入正文同一条消息**（PR #35，2.2.1 用户反馈单独成条）：v2.2.1 把 footer 作为独立消息补发（QQ 无消息编辑 API，正文发出后不可追加）；但 final payload 到达时流式会话尚未 complete，尾巴可以并入——新增 `StreamingController.absorbFinalText`：stream 模式在收尾前把未流出尾巴作为前缀增长推入当前会话（与普通 token 增长同形态，平台无感知，footer 直接显示在流式消息末尾）、static 模式拼进待发缓冲随 `sendStatic` 一条发出（顺带省一条独立 sendText 的被动配额槽）；合并经 `mergeSegmentBoundary` 对齐 final 文本的分隔边界（防双空行）。吸收不了的残余场景（终态/无会话/缓冲已 flush）由 `[stream-final]` 兜底单独补发。经 Sourcery 四轮评审加固（9 条意见全部闭环）：isError payload 不吸收；合并 signal 中止不吸收且**信号传入 absorb、入队回调内重查**（TOCTOU 窗口）——已取消的回复不得继续增长；兜底抑制精确化为 `shouldSuppressFinalTailFallback`（仅「正文确定未送达」或「结果不明」抑制：static sendStatic 失败 / stream 无已接受分片 / update 网络层失败（ApiError `httpStatus===0`，平台可能已应用仅 ack 丢失，防重复宁缺毋滥；`httpStatus>0` 明确拒绝则照常兜底））；stream update 失败时对已有已接受文本的会话补发 DONE 收尾（防用户端流式状态永久悬挂）。回归测试 `tests/stream-usage-footer.test.ts`（26 用例）。

---

## [2.2.1] - 2026-10-07

### 修复

- **c2c 流式下 `/usage` footer 丢失**（PR #33，2026-10-07 用户反馈）：框架 `/usage off|tokens|full` 的 usage 行（`Usage: X in / Y out · cache … `）由框架在**模型输出完成后**追加到 final payload 文本尾部，`onPartialReply` 流式增量永远不含它——非流式路径整段发送 final 文本天然带上，但 c2c 开启 `channels.qqbot.streaming` 后 dispatch 的流式分支丢弃 final payload（"已由流式发过"去重），footer 随之丢失（telegram 用 final 文本整体收尾所以正常显示）。修复：`StreamingController` 记录最后已流出段落全文（`lastDeliveredSegmentText`），dispatch 流式分支暂存 final 文本，收尾 finalize 后 `computeUnsentRemainder` 按前缀差量把未流出尾巴作为独立消息补发（`[stream-final]`）。评审收紧（Sourcery 4 条）：仅在行首/串首边界认定多段拼接命中（防旧段内嵌重写文本误发）；归一化空白匹配按 token 序列取**原始结束偏移**切片（防 footer 截断）；static 模式 `sendStatic` 失败改抛错对齐 controller 契约且 failed 终态不补发（防"只见 footer 不见正文"）；补发 guard 改用合并中止信号（ctx.signal 中止同样抑制）。room_event 群 final 本就不投递，不受影响。回归测试 `tests/stream-usage-footer.test.ts`（16 用例）。

### 杂项

- 补同步 `package-lock.json` 根部 version 字段（v2.2.0 发版时遗漏，元数据停在 2.1.0）。

---

## [2.2.0] - 2026-10-06

> 版本号说明：含配置行为变更（工具策略来源从硬编码改为配置驱动），严格按 SemVer 应为 Major；因 `RESTRICTED_GROUP_TOOL_ALLOWLIST` 是代码内部常量而非用户配置，旧配置行为不变（无 tools 配置时走原 fallback），主人决定按 minor 处理。

### 修复

- **群配置大小写不敏感查找**（PR #30）：`lookupGroupEntry` 原来用 `Object.hasOwn(groups, groupOpenid)` 做精确匹配，框架传入的小写 session-key groupId 永远匹配不上用户配置的大写 openid，导致全部落到默认值 `restricted → { allow: [] }` → openclaw 9.6+ 把所有工具过滤 → room_event 群彻底沉默。改为精确命中 > lowercase 等值扫描。

- **resolveMentionPatterns 兼容 agents.entries（现行形态）**（PR #30）：`findAgentEntry` 原来只读 `agents.list`（数组，旧形态），但配置用的是 `agents.entries`（对象，2026.9.x 现行）→ 称呼唤醒（`mentionPatterns`）永远解析为空 → room_event 群"沈处"等唤醒词失效，该回的也不回。改为 entries 优先、list 保底。

- **RESTRICTED_GROUP_TOOL_ALLOWLIST 初始化含 message / cron / qqbot_remind**（PR #30）：插件首次返回非空白名单，保证旧配置升级后不会落到空名单导致群沉默。

- **setGroupRequireMention 写入前先解析现有键**（PR #31）：交互面板修改 `requireMention` 时直接按事件原始大小写写 `groups[groupOpenid]`，若事件大小写与配置键不一致会制造同一群的第二个变体键，与读取侧精确优先语义冲突。现改为写入前先调用 `resolveGroupConfigKey` 找到现有键再原地更新。

### 增强

- **群工具策略改为配置驱动**（PR #31）：`resolveToolPolicy` 不再硬编码工具白名单，改为先检查用户是否在 `channels.qqbot.groups.<groupId>.tools` 中显式声明了工具列表——有则透传，无则按 `toolPolicy` 字符串 fallback：`full`→undefined，`none`→显式全禁，`restricted`→`RESTRICTED_DEFAULT_TOOLS` 兜底（message/web_search/web_fetch/x_search/session_status/heartbeat_respond/view_image/tts/cron/qqbot_remind）。用户可通过 `groups.<id>.tools.allow` 自定义白名单（支持 alsoAllow/deny 合并、toolsBySender 按发送者精细控制）。对齐 Telegram 的配置驱动模式，从根本上消除「插件替用户决定哪些工具安全」的评审争议。

- **restricted 白名单移除隐私敏感工具**（PR #31）：移除 memory_search、memory_get、sessions、sessions_list、sessions_history、sessions_search、conversations_list、presence、get_goal、suggest_task、dismiss_task（跨会话数据读取/操作，群里被其他用户触发即为信息泄露）。配置驱动模式下，用户如需这些工具可在自己的 `tools.allow` 中显式声明。

---

## [2.1.0] - 2026-10-04

> 版本号说明：本版含配置键移除与失败路径行为变更，严格按 SemVer 应为 Major；因 `asrFallback`/`enabled` 仅存在于 v2.0.0（2026-10-04 当天发布，实际存活不足一天），主人决定按 minor 处理（2.1.0），视为"从未真正发布过的键"。

### 变更（Breaking）

- **移除 `channels.qqbot.stt` 行为开关，语音转录硬编码为两分支（平台转写仅在框架 STT 未配置时使用）**：`asrFallback` 与 `enabled` 两个插件级开关删除，`channels.qqbot.stt` 整块不再有任何生效键——检测到任何键（凭证 4 键 + `enabled`/`asrFallback`）打一次性迁移提示（`hasLegacySttCredentials` 改名 `hasLegacySttConfig` 并把两个历史开关纳入检测）。新策略：**框架 STT 已配置**（`tools.media.models` 存在 `capabilities` 含 `"audio"` 的条目，且 `tools.media.audio.enabled !== false`）→ 下载（`voice_wav_url` 优先 / SILK→WAV）提交框架转录，**严格信框架**——转录失败/为空/下载失败一律 `[Voice message - transcription failed]` 占位、不回退平台转写；**未配置** → 平台转写 `asr_refer_text` 直接作为唯一来源（零下载零外部调用），无平台转写 → `[Voice message - transcription unavailable]` 占位。连带语义：stt/fallback transcript 不再携带 `asrReferText`，`- ASR:` 元数据行仅在平台转写即来源时渲染。

### 修复

- **框架 STT 配置探测路径错误（v2.0.0 引入）**：`isFrameworkSttConfigured` 读的是 `tools.media.audio.models`，但 openclaw 2026.9.1 schema 中该路径不存在（`audio` 块类型为 `Omit<…, "models">`、无 models 键；类型注释原文「Models live only in tools.media.models」）——探测恒为 false，「框架 STT 已配置 → 下载提交转录」分支自 v2.0.0 起为死代码，所有安装实际都在走平台转写。现改为规范路径 `tools.media.models` + 显式 `capabilities` 含 `"audio"` 过滤（与框架 entry-capabilities 匹配语义一致）；无标签条目有意不认——保守漏判只是降级走平台转写，误判在严格模式下会变成彻底无转写（无标签 provider 条目框架会从 provider 注册表推断能力，插件侧无法廉价复刻）。README 双语配置示例同步修正为规范路径（CLI 形态 + `capabilities: ["audio"]` 标签，并注明 provider 形态）。`tests/voice-strict-mode.test.ts` 重写更名为 `tests/voice-transcript.test.ts`（20 用例锁新协议：探测边界含旧错误路径、遗留键不影响、下载失败严格占位、`- ASR:` 行渲染）。

---

## [2.0.0] - 2026-10-04

### 变更（Breaking）

- **语音转录迁移到框架音频理解管线，平台转写（asr_refer_text）转为默认兜底**：转录调用从插件自带的 OpenAI 兼容 HTTP fetch（`transcribeAudio`）改为框架官方 `openclaw/plugin-sdk/media-understanding-runtime` 的 `transcribeAudioFile`（2026.9.1 基线内即有此子路径，provider 注册表/附件缓存/SSRF 策略/错误语义由框架维护），STT 凭证只认框架级 `tools.media.audio.models`——与内置 Telegram 通道一致。**平台转写语义反转**：QQ 平台对语音消息自动 STT 并随事件 JSON 下发 `asr_refer_text`，现默认参与——框架 STT 未配置时**直接作为唯一来源**（无需下载、零外部调用），已配置时作为转录失败/为空的兜底；`channels.qqbot.stt.asrFallback: false` 恢复严格模式（所有场景丢弃平台转写，即 2026-08-17 起的旧行为）。**插件级 STT 凭证键 `provider`/`baseUrl`/`apiKey`/`model`（`channels.qqbot.stt`）废弃并被忽略**——检测到仍配置时打一次性 INFO 迁移提示，请把凭证迁移到 `tools.media.audio.models`（`enabled: false` / `asrFallback` 行为开关保留）。SILK→WAV 转码、`voice_wav_url` 优先下载、`sttDirectFormats`、`transcribed` media facts 语义均不变。`tests/voice-strict-mode.test.ts` 重写锁定新判定协议（22 用例：三态开关、框架配置探测、旧凭证检测、集成链路含下载失败兜底、`- ASR:` 行渲染）。

---

## [1.0.9] - 2026-09-23

### 修复

- **工具会话路由双层解析——修复延迟 turn 中 `qqbot_secret_input` 报「无法获取当前会话目标」**（PR #24）：三个 qqbot 工具（`qqbot_secret_input` / `qqbot_platform_api` / `qqbot_remind`）此前仅靠请求级 AsyncLocalStorage（`src/request-context.ts`，`handleMessage → dispatch` 异步子树内有效）解析当前会话目标。openclaw 框架经常把 agent turn **延迟到该子树之外**执行——活动 turn 之后排队的 followup / collect 批处理（群消息排队交给框架后的常态路径）、框架自有定时器驱动的队列 drain——此时工具执行处 ALS 为空，`qqbot_secret_input` 直接失败（2026-09-23 事故：LLM 调用工具保存 `OC_MIMO_BILLING` 报 `{"error": "无法获取当前会话目标，此工具仅支持在 QQ Bot 消息会话中使用"}`；空闲时立即执行的 turn ALS 恰好存活，故此前时好时坏）。修复：三个工具改用框架官方**工厂注册形式** `api.registerTool((ctx) => tool, { name })`——框架调用工厂时携带当次 run 的 `deliveryContext`（按当前 run 的 sessionCtx 派生的可信投递路由 `{channel:'qqbot', to, accountId}`，工具描述符缓存键含 deliveryContext 不会跨会话复用），新增 `src/tools/tool-session.ts` `resolveToolSessionRoute()` 双层解析：请求级 ALS 优先（逐消息精确），缺失时回退 run 级 deliveryContext，两者皆无（cron / 框架内部 run）返回可操作的明确报错。配套：secret-input 的 pending 改为登记在**实际发送账号**名下（`resolveGatewayForSend`，含单账号回退，与出站路径 issue #15 约定一致）——捕获中间件按其网关 accountId 查询 pending，键必须一致；**频道目标显式拒绝**（Sourcery 复审）：`parseTarget` 会把 `qqbot:channel:*` 归一化为 c2c，频道会话的延迟 turn 若不在 parseTarget 之前拦截会骗过「仅支持私聊」检查、把频道 ID 当 c2c openid 发卡，现 scope 从原始 route.target 显式判定，群/频道一律拒绝（`resolveToolSessionRoute` 保持接受 channel 路由——`qqbot_platform_api` 的频道 API 是合法用途）；`src/openclaw-plugin-sdk.d.ts` stub 补 `PluginToolFactoryContext` 与工厂版 `registerTool` 签名（真实 SDK 2026.9.1 已支持，stub 对齐）。新增 `tests/tool-session.test.ts`（12 用例：ALS 优先级、deliveryContext 回退复现延迟 turn 场景、群/频道目标拒绝、双缺失报错、工厂注册断言、remind 投递目标、pending 登记账号）。

---

## [1.0.8] - 2026-09-22

### 兼容性

- **构建基线与运行要求下调至 openclaw `2026.9.1`**（PR #22）：peer 范围从 `>=2026.9.2` 放宽为 `>=2026.9.1`——插件现可安装在 2026.9.1 网关上；devDependency 钉版同步降至 `2026.9.1`（typecheck 继续对最老支持面验证）。兼容性经两版已发布包逐项实测：2026.9.2 新增的 6 个 plugin-sdk 子路径（control-ui / feature-contract / feature-plugin / realtime-transcription-session / realtime-voice-provider / speech-provider）本插件均未使用；system-agent 审批面两版逐字一致（`ChannelApprovalKind`、`PendingApprovalView`、`resolveApprovalOverGateway` 双重载）；state DB schema 两版同为 `PRAGMA user_version = 15`，网关从 9.2 降回 9.1 打开现有 DB 不会被拒。**运行时行为零变化**（src 改动仅注释与错误文案），README 双语徽章与运行要求、AGENTS.md 基线段落同步更新。

---

## [1.0.7] - 2026-09-22

### 修复

- **入站消息不再携带自引用 `reply_to_id` 假签名**（PR #20）：`ctx-builder` 此前把 `reply.replyToId` 与 `supplemental.quote.id` 填成**当前消息自身 ID**（`envelope.messageId`），openclaw 框架把 `ctx.ReplyToId` 渲染为模型可见 Conversation info 的 `reply_to_id` 字段——于是每条消息都呈现 `message_id == reply_to_id`，被上层 agent 的 AGENTS 规则判为「内部回灌、非新指令」而拒绝响应。已观测症状：模型反复回复「这是 OpenClaw 内部上下文块——message_id == reply_to_id，是回灌，不重复响应」「这条 envelope 是 08:25:51 消息的第四次回灌」「这条 envelope 是我自己刚发的回复的回灌」「OpenClaw 系统级反射，疑似之前我的 reply 没被 ACK」等（「第 N 次回灌」为模型对会话记忆回放的计数误判，非真实重复投喂——插件 inbound-guard 30min 去重 / runId 幂等 / collect 队列一次性 drain 均核实无重复路径）。现对齐 telegram 原生通道契约语义：ReplyToId = 当前消息**回复(引用)的那条消息**的真实 ID（ref-index 命中时来自 `quote.entry.messageId`），无引用 / msg_elements 兜底解析拿不到 ID 时为 undefined，并加防御守卫——任何路径（含上游异常输入）不允许再现自引用值。QQ 被动回复锚点不受影响：`deliverCtx.replyToId`、msgid-cache 兜底（`resolvePassiveFirstReplyToId`）、`attachMsgIdWithQuota`、typing 均独立取值，threading `resolveReplyToMode: 'off'` 阻断框架隐式回复线程。新增 `tests/inbound-replyto-id.test.ts`（8 用例，含 Sourcery 复审补齐的 `supplemental.quote.id` 红线断言）。
  - **升级后配套（重要）**：删除 agent 层 AGENTS.md 中「message_id == reply_to_id 即回灌」类规则——它是被此假签名逼出的 workaround，修复后 `reply_to_id` 只在真正引用消息时出现（且指向被引用消息），该规则永久失配。

---

## [1.0.6] - 2026-09-21

### 修复

- **`message` 工具主动发送不再报 `Bot "default" not running`**（issue #15，PR #17）：openclaw 框架的 `message` 工具在后台任务 / bootstrap 兜底注册表上下文会经 jiti 二次加载产生插件的**另一个模块实例**，旧实现的 gateway 注册表是模块级 `Map`——第二实例的注册表为空，`getGateway("default")` 恒 miss，所有框架侧主动发送（媒体尤甚）失败；而会话回复走同实例直连不受影响，表现为「文本正常流出、kind=image 从未出现、`[tx]` 网关日志零条目」。三层修复：
  - **gateway 注册表桥接 `globalThis`**（`Symbol.for`，主修复）——所有模块实例共享同一份注册表，双实例场景下按 accountId 精确路由到真正运行的网关；
  - **发送路径单账号回退**——gateway 查找 miss 且注册表恰有一个运行中账号时回退发送（打一次 INFO 便于取证）；0 个或多个运行中账号时不盲路由（OpenID 跨账号不通用），错误信息附运行中账号列表，多账号排障不再盲猜；
  - **`resolveDefaultQQBotAccountId` 可运行性感知**——只在 default 账号「可运行」（配置内 appId + 任一凭证来源 + enabled）时返回 `default`，否则回落到第一个可运行的命名账号；凭证备份只补 secret 不补存在性（appId 必须在配置内，保证「被选中 ⇒ 可被枚举启动」的一致性）。完整顶层配置（常规单账号形态）行为不变。
- **回退发送的被动配额按实际发送账号记账**（Sourcery 复审）：平台配额按「真实发送账号 × msg_id」计，回退场景此前记在请求键下会绕过或误伤限额；`resolveGatewayForSend` 现返回 `{gw, accountId, fallbackFrom}`，配额预留/回滚统一用实际发送账号。
- **`unregisterGateway` 所有权守卫**（Sourcery 复审）：共享注册表后，旧模块实例延迟执行的 stop 不再可能删掉新实例已注册的替代网关（带 gateway 引用做身份比对；登出路径保持无条件删除）。

### 加固

- `outbound-service` 模块级 logger 改惰性创建——该模块处于 `bot-instance → outbound-service → plugin-logger → runtime → bot-instance` 循环依赖环上，顶层求值会在环半初始化状态下崩溃。
- 新增 `tests/proactive-account-fallback.test.ts`（18 用例）：globalThis 桥存在性与 dist 产物读写契约（子进程验证）、单账号回退（文本+媒体）、多账号不盲路由、回退配额记账键（同 msg_id 第 5 次降级主动）、默认账号解析全形态、注销所有权守卫。

---

## [1.0.5] - 2026-09-14

### 修复

- **ask_user 卡片投递后不再误报 "Agent run failed"**（issue #11，PR #12）：模型未流式输出文本直接调用 `ask_user` 工具时，卡片通过 `bot.sendTextWithKeyboard()` 成功投递给用户，但 `StreamingController` 的 `sentChunkCount` 仍为 0，turn 结束时 `finalize()` 走 `finalize:fallback` 路径，框架 `replyResolver` 将其解读为投递失败，Web UI 误显 "Agent run failed"。新增 `markDeliveredExternally()` 方法，插件在 ask_user 卡片发送成功后调用，`handleFinalize` 检测到外部投递后走 `finalize`（成功）而非 `finalize:fallback`（失败）。

---

## [1.0.4] - 2026-09-14

### 修复

- **流式会话中 agent run 失败不再静默**（issue #8，PR #9）：c2c 流式已启动且首分片已送达后模型失败（如空闲超时），框架经 deliver 回调投递的 `isError` 失败通知 payload 此前被 deliverHandler 的流式去重早退吞掉——「final 已由流式发过」的假设对失败文案不成立（它从未进入流式通道），用户只见首分片后静默，WebUI ⚠️ 是唯一失败信号；插件自身的 `FAILURE_FALLBACK` 兜底也不触发（dispatch 正常 resolve + 已有可见回复）。现 `payload.isError === true`（框架 `markAgentRunFailureReplyPayload` 必置）绕过去重早退、落到默认路径静态发出（stream 模式先收尾打字机流再发）；非 error payload 的去重行为不变。`mode:'partial'+sendMode:'static'`（生产形态）、`partial/stream`、`mode:'off'` 三种配置全覆盖，回归测试 `tests/dispatch-error-notify.test.ts`（5 用例）钉住。

---

## [1.0.3] - 2026-09-11

### 移除的功能

- **移除 `qqbot-remind` skill**（PR #7）：删除 `skills/qqbot-remind/` 目录（SKILL.md 引导文档存在问题，不再随 npm 包分发），`openclaw.plugin.json` 的 `skills` 清单同步移除注册。**`qqbot_remind` 工具本身保留**（`src/tools/remind.ts` 与 `contracts.tools` 注册不变），宿主 AI 仍可经工具描述直接发现与调用，仅少了引导文档；`qqbot-channel` skill 不受影响。已安装用户升级后该 skill 自动消失，无需任何配置迁移。

---

## [1.0.2] - 2026-09-10

### 可观测性补全（日志全链路覆盖，PR #5）

纯日志与防御性 catch，**无任何业务逻辑 / 中间件链 / 发送行为变化**。修复日志覆盖审计发现的系统性盲区——INFO 级别下插件工作状态全程可见：

#### 出站链路

- **出站成功统一 `[tx] sent` INFO**：在 `wrapBotSendForRefIndex` 包装层打点（kind/scope/target/msgId/passive/contentLen）——gateway 五个 send 方法与中间件 `bot.sendText` 直调的单一卡点，此前成功发送插件层零日志、只能靠 SDK 状态行倒推。
- **框架契约出站路径接入 logger**（`[outbound]`）：框架直发 / `message` 工具 / cron announce 路径的配额降级 INFO 与回滚 DEBUG 此前因不传 log 是死代码；媒体消息配额降级补 INFO（此前完全无日志）。
- `qqbot_secret_input` 工具：卡片发送失败 ERROR、pending 登记成功 INFO。

#### 命令与交互审计

- **`/bot-*` 命令执行审计**：全部 11 个内置命令每次调用打 `[cmd]` INFO（命令/执行者/scope/raw 截断 80 字符），越权尝试打 WARN——含 `/bot-clear-storage`（删存储）、`/bot-approve`（安全相关）；配置 persist 失败 WARN。
- **审批交互留痕**：授权通过的按钮点击 `[approval] tap` INFO、resolve 成功 `[approval] resolved` INFO（此前仅越权 WARN / 失败 ERROR，合法成功的审批不留痕）；审批卡投递成功/失败日志。
- 单问题 ask_user resolve 结果 DEBUG→INFO（与多问题流程对齐）；四处交互初始 ack 失败静默 catch 补 DEBUG。

#### 静默吞错与裸 promise 加固

- 配对审批 CLI（`approveViaCli`）：收集 stderr 尾部（≤500 字符），spawn 失败与非零退出打 WARN——区分「CLI 坏了」与「配对码无效」。
- webhook ingress 管线动态 import 失败打 WARN（此前整条请求路径静默降级 handleSimple 无痕迹）。
- access-control 配对挑战回复 / secret-capture 被动+主动回复失败由 `.catch(()=>{})` 改为 WARN。
- **消除 unhandledRejection 风险**：debounce 定时器 flush、typing 续期定时器经 `.catch` 封口；`notifyOutboundMessageSent` 监听器逐个隔离（单个坏订阅方不再能炸掉发送成功路径）；history-store 异步 append 兜底。

#### 低优先补全

- 账号启动 INFO（accountId/appId/enabled/secretSource/transport——secret 只打来源不打值）。
- webhook 每请求 DEBUG 访问日志；签名全不匹配 401 升 WARN（与管线路径对齐）。
- `qqbot_platform_api` 工具每调用 INFO（method/path/耗时），失败 WARN（status/bizCode）。
- quota-manager 拒绝路径（无 msgId/过期/耗尽）DEBUG 留痕；setup 手动绑定路径补 `rt.log`。

#### 测试与不变项

- 新增 `tests/command-audit.test.ts`（7 用例：注册完整 / 返回值透传 / INFO 字段 / raw 截断 / authorized 通过与拒绝 / SDK 可选方法形态 / 数组别名）。
- **入站消息追踪维持 DEBUG 级**（设计决策不变）：INFO 级别下正常流量保持安静，只看异常与拦截（`[guard]`/`[rawEvent]`）。
- `setup/login.ts` 的 QR 终端输出保留（用户界面非日志）；`ssrf-guard` 的 console.warn 保留（纯 util，caller 已有日志）。

---

## [1.0.1] - 2026-09-10

### 移除的功能

- **移除「命令自动更新插件」功能**：删除 `/bot-upgrade` 指令、npm 版本检查器（`src/features/update-checker.ts`）与 `qqbot-upgrade` 技能（原宿主 AI 自动执行 `openclaw plugins install` + `openclaw gateway restart`）。插件不再访问 npm registry，`/bot-version` 只显示当前已安装版本与框架版本。
  - 配置字段 `channels.qqbot.upgradeUrl` 一并移除；已配置该字段的用户无需操作，多余字段会被忽略（schema `additionalProperties: true`，不会报错）。
  - 今后的升级方式：在宿主机手动执行 `openclaw plugins install @jerryliang122/openclaw-qqbot`，然后 `openclaw gateway restart`（见 README「快速开始」）。

---

## [1.0.0] - 2026-09-09

### 1. 与上游旧版本（2.x）的差异总览

以下能力为本仓库在长期使用中重构/新增，上游版本（含 2.1.0）不具备或行为不同：

#### 群聊架构

- **群聊三模式矩阵**：同时支持群主可选的三种推送模式——AT 纯模式（仅被 @ 收到事件）、AT+最近 N 条（`msg_elements` 携带上下文，≤10 条，含 per-element 作者与 message_type=102 聊天记录识别）、全量模式（每条消息推送 `GROUP_MESSAGE_CREATE`）。两事件共用同一 intent 与中间件链，插件按 per-group 推断实际模式（`src/features/group-mode-store.ts`），模式变化打 INFO 日志。
- **群消息排队完全交给框架**：消息逐条立即 dispatch，排队/合并由 OpenClaw followup 队列承担（`coalesce.enabled=true` → `collect` 合并批处理；`false` → `followup` 排队不合并）。群 turn 使用 `exclusive` admission 且不传 abortSignal——进行中的 turn 结构性不可被打断。
- **room_event 房间事件**（`unmentionedInbound: 'room_event'`，默认关）：全量模式群里未被唤醒的消息作为被动房间事件进框架——AI 只读上下文、最终文本不投递（结构性沉默）、只能通过主动 `message` 工具发言；被 @/称呼/引用时恢复正常回复。
- **三种唤醒方式**：@提及（事件/mentions.is_you/内容标记）、称呼唤醒（`agents.list.<id>.groupChat.mentionPatterns`，如 `["沈处"]`）、引用 bot 出站消息（ref-index 隐式提及）。
- **群历史模式 historyMode**：`clear`（回复后整清）与 `rolling`（bot 出站计入历史，裁剪到最后一条 bot 发言之后，对齐 telegram selectAfterLastSelf）。
- **群级配置 ??-级联**：`groups.{gid}` > `groups."*"` > 账号级默认 > 内置默认，覆盖 requireMention / ignoreOtherMentions / toolPolicy / name / prompt / historyLimit / historyMode / unmentionedInbound / coalesce。

#### 出站与配额

- **被动优先出站**：全链路 msg_id 优先，保护主动消息每日 1000 条预算。挂载 msg_id 前经 quota-manager **原子预检+扣减**（群 5 次/msg_id/5min，c2c 4 次/60min），配额耗尽自动降级主动发送，API 失败自动 rollback——彻底消除平台 40034128 硬失败无兜底的问题。
- **主动预算计量**（`src/features/proactive-budget.ts`）：按账号按天计数、跨天重置、80% 告警，`/bot-group-info` 可查。
- **msgid-cache**：c2c 30min / 群 5min（与平台被动窗口对齐），静群（窗口内无消息）只能主动发送——平台约束。
- **typing 配额感知**：typing 通知与回复共享被动配额，耗尽自动降级主动；20s QPS 约束自动钳制；出站消息后 5s 自动续期。

#### 可靠性与观测

- **入站事件守卫**（inbound-guard）：拦截出站回声（群按 author.bot、c2c 按 outbound-echo-store 比对）、重复推送（msg_seq/msg_idx 30min 长窗口去重）、空内容事件；带 msg_elements 的引用/转发消息放行。每次拦截打 INFO `[guard]` 日志。
- **rawEvent 观测**：未被 SDK 映射的平台推送（入群申请、好友变动、reaction、media_upload_finish、未来新增类型）统一 INFO 记录，消除静默丢弃盲区。
- **三层限流默认开启**：sender 20/min、group 60/min、global 300/min 滑动窗口，`channels.qqbot.rateLimit` 可覆盖或关闭；room_event 群强烈建议保持开启。
- **member_role 提取**：admin/owner 从 raw.author 提取进 `sender.roles`，供框架权限分级。
- **凭证备份**（credential-backup）：gateway 启动后写凭证快照，热更新被打断时自动恢复。

#### 平台能力

- **指令面板自动同步**：gateway ready 后把 openclaw essential 原生指令注册到 QQ Bot 指令面板（`/v2/panels`，经 SDK 通用网关），c2c/group 各一个面板，remark 打标幂等，用户手建面板绝不触碰；`channels.qqbot.commands.native` 门控（默认 true）。
- **ask_user 交互**：单问题 → inline 按钮键盘（`questionGatewayRuntime.resolveOption` 认领）；多问题（2-3 题）→ 每题一张带按钮的卡片 + 答案缓冲 + 指令按钮确认卡（客户端以真实用户消息发出，走框架原生 keyed 文本认领）；isOther 题有「✍️ 其他」预填按钮。**绝不程序化提交多问题答案**、**绝不拦截真实入站消息**。
- **密钥输入**（`qqbot_secret_input` 工具，c2c）：AI 发卡片 → 用户下一条消息被中间件拦截 → `openclaw secrets store set`（恒为 `env` kind，AI 可读）→ 消息绝不进入 AI 转录。多问题 ask_user 挂起时红线放行。
- **`qqbot_platform_api` 工具**：任意 path 的平台 REST 调用（自动鉴权/重试），覆盖 SDK 未封装的新接口（群禁言、入群审批、自定义菜单等）。
- **`qqbot_remind` 工具**：cron 主动消息提醒。
- **域名切换能力**：默认仍走旧域名 `api.sgroup.qq.com`，`QQBOT_BASE_URL` / `QQBOT_TOKEN_BASE_URL` 环境变量随时切换 `api.bot.qq.com`，无需等 SDK 发版。
- **SSRF 防护**：插件自身媒体/图片 fetch 经白名单与私网拦截（media-runtime 不可用时不再降级裸 fetch）。

#### 工程与构建

- 构建基线钉版 openclaw `2026.9.2`（devDependency 精确钉版，typecheck 对最老支持面验证）；peer `>=2026.9.2`。
- tsup CJS 产物 + `new Function` 别名改写（规避安全扫描误报）；`preload.cjs` 同步保证 plugin-sdk 可解析。
- 全部测试统一 `node:assert` + `tsx` 直跑风格，无外部测试框架依赖。
- `npm run lint:runtime`：扫描 adapter/ 之外的直接 runtime 访问。

### 2. v1.0.0 移除的兼容性功能（Breaking Changes）

与上游断开后，**所有针对旧环境的兼容层一次性清除**。从上游 2.x（或本仓库更早状态）升级到 1.0.0 前请核对：

#### 运行时兼容（openclaw < 2026.9.2 的探测/回退）

- 删除 `channel.turn.run`、`reply.finalizeInboundContext`、`reply.formatInboundEnvelope`、顶层 `getConfig`/`config.loadConfig`、`writeConfigFile` 及裸写 `~/.openclaw/openclaw.json` 等全部旧 API 回退（src/adapter/resolve.ts）
- 删除 dispatch 的「无 inbound.run 时手动 session + dispatchReply 直调」低版本整条分支
- 删除 setup/media/workspace/pairing/question-helpers 各子路径加载失败的降级实现；media 不再降级裸 fetch（安全考虑）
- 配对审批（`/bot-pairing approve`）改为 spawn 与网关同源的 `openclaw pairing approve` CLI（`approveChannelPairingCode` 无稳定导出）
- `preload.cjs` 删除旧 tsc `.js` 产物回退，只加载 `dist/index.cjs`

#### 用户配置兼容

| 移除项 | 替代写法 |
|---|---|
| `streaming: true/false`（布尔旧格式） | `streaming: { "mode": "partial", "sendMode": "stream" }` |
| 环境变量 `QQBOT_APP_ID` / `QQBOT_CLIENT_SECRET` | `QQBOT_APPID` / `QQBOT_SECRET` |
| `voiceDirectUploadFormats` | `audioFormatPolicy.uploadDirectFormats` |
| `processingTimeoutMs`（早已无效的死配置） | 无（并发控制由框架 session lane 承担） |
| `coalesce.strategy: "plugin"` 与 `maxBuffer` | 无——插件内合并器已删除，排队完全交给框架；只保留 `coalesce.enabled` |
| `OPENCLAW_PROCESSING_TIMEOUT_MS` 环境变量 | 无 |
| 审批目标解析的 `qqbot:direct:` 旧 scope | `qqbot:c2c:`（框架实际产生的格式） |

#### 死代码与旧生态

- 删除 onboarding 适配器（2026.9.2 SDK 已无该概念，引导入口统一为 setupWizard）
- 删除 `bin/qqbot-cli.js`（其 install/upgrade 安装的是**旧上游包** `@tencent-connect/openclaw-qqbot`，对本仓库完全错误）
- 删除 `scripts/cleanup-legacy-plugins.sh`、`upgrade-via-npm.sh`、`upgrade-via-npm.ps1`、`upgrade-via-source.sh`、`set-markdown.sh` 与 `docs/UPGRADE_GUIDE*.md`（全部指向旧上游 URL / clawdbot 生态）
- 清除全部 clawdbot / moltbot 残留（日志发现、CLI 名单、dev 脚本、版本探测）
- 删除孤儿模块 `tts-provider.ts`、`cron-scheduler.ts`、`image-size.ts`
- `getOpenclawVersion` 裁剪为直接读 `PluginRuntime.version`
- 本地 SDK 类型 stub 裁剪（onboarding 类型组、deprecated 成员、旧版 rt.log 声明）

#### API 变化（插件导出面）

- 移除导出：`qqbotOnboardingAdapter`、`consumePassiveReplyQuota`、`stripMentionText`/`detectWasMentioned`/`TEXT_CHUNK_LIMIT` 的兼容 re-export（内部请直接 import 源模块）
- `checkPassiveReplyQuota` 语义改为纯探测（不消耗配额）；需要消耗请用原子 API `checkAndConsumePassiveReplyQuota`（含 rollback）
- `/bot-pairing approve` 返回 `{approved}` 布尔语义

### 3. 升级到 1.0.0

```bash
# 从旧版本升级（含上游 2.x 装机）
openclaw plugins install git+https://github.com/jerryliang122/qqbot-openclaw.git#v1.0.0

# 或源码安装
git clone https://github.com/jerryliang122/qqbot-openclaw.git
cd openclaw-qqbot && npm install && npm run build
openclaw plugins install .
```

- 先确认 OpenClaw 框架 >= 2026.9.2（`openclaw --version`）
- 按上表迁移配置项；旧 key 会被静默忽略（不再有迁移逻辑）
- 群会话 lane 不受影响：session key 的 `:coalescing` 后缀保留，存量会话连续

---

## 发版操作手册

1. 更新 `CHANGELOG.md` 新版本段落
2. `package.json` 的 `version` 改为目标版本，并同步 `package-lock.json` 根部两处 `version` 字段（`version` 与 `packages."".version`，只改字段不重装依赖——v1.0.3 曾遗漏导致 lock 元数据停在 1.0.2）
3. 以上改动经 PR 合并进 main（**main 为保护分支，禁止直接 push**），然后在合并提交上打 tag：`git tag v1.0.0 && git push origin v1.0.0`（branch protection 不拦 tag push）
4. GitHub Actions（`.github/workflows/release.yml`）自动：校验 tag 与 package.json 一致 → typecheck / lint / build / 全量测试 → **`npm publish`（发布 `@jerryliang122/openclaw-qqbot`，OIDC Trusted Publishing）** → `npm pack` → 创建 GitHub Release 并附 tarball

**npm 发布前置（一次性配置，OIDC 免 token）**：

1. **首发引导**：npm 无 pending publisher 机制，全新包不能用 OIDC 首发——在已 `npm login` 的本机手动发布第一个版本一次（`npm run build && npm publish --access public`）。发版 workflow 检测到该版本已存在会自动跳过 publish、照常创建 GitHub Release。
2. **关联 Trusted Publisher**：npmjs.com → 包 `@jerryliang122/openclaw-qqbot` → Settings → Trusted publishing → 添加 GitHub Actions：`jerryliang122` / `qqbot-openclaw` / workflow 文件名 `release.yml`（大小写敏感，可留空 Environment）。
3. 之后所有版本由 CI 经 OIDC 自动发布，无需任何 npm token（建议随后在包设置中开启「Require 2FA and disallow tokens」彻底封死 token 发布）。
   - 要求：Node ≥ 22.14 / npm ≥ 11.5.1（workflow 已用 Node 24）；`package.json` 的 `repository.url` 必须与 GitHub 仓库一致（已一致）。

---

<details>
<summary><strong>上游历史版本记录（v2.1.0 及以前，来自 tencent-connect/openclaw-qqbot，仅供溯源）</strong></summary>

# Changelog (upstream lineage)

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/).

## [2.1.0] - 2026-08-17

### Changed

- **`asrFallback` semantics tightened**: QQ's built-in platform transcript (`asr_refer_text`) is now discarded in **all** cases unless `channels.qqbot.stt.asrFallback` is explicitly set to `true` — including when STT is not configured at all. Previously, unconfigured STT silently fell back to the platform transcript. Voice messages without any transcript source now render as `[Voice message - transcription unavailable]` (the audio URL is still referenced via the `- Voice:` line).
- The `asrFallback` flag is now read directly from the raw config, independent of whether STT credentials resolve — `stt: { "asrFallback": true }` alone restores the legacy platform-transcript behavior.

### Fixed

- `src/adapter/media.ts` no longer throws at import time under ESM (tsx): the `createRequire` anchor is now resolved lazily (`__filename` under CJS bundles, cwd under ESM).

## [2.0.1] - 2026-08-09

### Improved

- Enhanced message dispatch stability with better handling and logging for skipped dispatches.
- Relaxed runtime capability checks for broader OpenClaw version compatibility.

### Fixed

- Fixed the `/bot-upgrade` upgrade guide link.

## [2.0.0] - 2026-07-13

### Added

- **Modular Layered Architecture**: Refactored codebase into 12 sub-modules (adapter / dispatch / gateway / middleware / outbound / transport, etc.) for better maintainability and extensibility.
- **Runtime Adapter**: New runtime adaptation layer supporting automatic multi-version OpenClaw SDK compatibility, including older OpenClaw versions.
- **Outbound Pipeline**: Unified outbound delivery pipeline (TTS voice → media → text debounce) with streaming controller, reply rate limiter, and outbound text sanitization (strips thinking tags).
- **Middleware Layer**: Three new middlewares — access control, attachment processing, and policy injection — with flexible composition support.
- **New Slash Command**: `/bot-pairing` (QR code pairing).

### Changed

- Build switched to `tsup` pre-compilation (`dist/index.cjs`) for faster loading.
- `qqbot_channel_api` tool renamed to `qqbot_platform_api`.
- Dependency upgrades: `@tencent-connect/qqbot-connector` 1.2.0, added `@tencent-connect/qqbot-nodejs ^1.0.3`.

</details>
