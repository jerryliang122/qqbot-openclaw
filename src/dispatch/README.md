# `src/dispatch/` — 入站 → OpenClaw 的组装与投递

> 只留机器守不住的判断。**为什么这样改查 CHANGELOG、commit 与 PR**；其余红线由 `tests/` 守卫
> （`fallback-route-key` / `session-key-fallback` / `dispatch-lifecycle` / `ctx-media-facts` /
> `c2c-arrival-order` / `ingress-evidence` / `source-invariants`）。

## 命令授权（issue #263 任务 A）

- **群准入（群 openid）≠ 成员命令授权**：群聊按发送者 fail-closed——没有 `commands.allowFrom.qqbot` / `commands.ownerAllowFrom` 时谁都不能执行命令（裁决交给 SDK，配置形态非法一律拒绝）；准入事实只来自 `ctx.state.channelAdmission`，命令正文与核心同源（规范化正文）。

## 相关红线

- **群消息恒定请求 `queueModeOverride`（`collect`/`followup`）⇒ 11.x 默认的 steer 对群路径不生效**——忙碌会话里非 abort 类消息/命令会排队等独立 turn（不丢消息）；`/stop` 等 abort/控制命令是旁路项、走框架 fast-abort 立即处理；插件侧被合批的多条消息共享同一个 turn。
- **入站派发走 routed API（issue #196）**——`resolveTurn` 结果带 `route` 且**没有** `runDispatch` ⇒ core 走 `dispatchRoutedChannelTurn`（mode=`routed-delivery`）。由此三条：① `message_sending` hook 由 core 独占，插件的 deliver **不得**自己再实现一遍；② `delivery.durable` **刻意不声明**——声明后 core 的 durable 分支会**绕过**插件的 deliver 接管 final payload，插件的流式 / ask_user 卡 / 进度卡全部落空；③ `turnAdoptionLifecycle` 由 `replyOptions` 单点承载（core 从它派生 `runDispatchLifecycle`），并会被 core 在 **dispatch 被跳过**时也回调（`onAdopted`）——两种情形的共同点是「turn 已终局」，故都放行防抖链。
- **11.x 下他人的私聊能否插进运行中的 turn 尚未真机验证**——现有结论只在契约级 + 决策链级。
