# `src/dispatch/` — 入站 → OpenClaw 的组装与投递

> 只留机器守不住的判断。**为什么这样改查 CHANGELOG、commit 与 PR**；其余红线由 `tests/` 守卫
> （`fallback-route-key` / `session-key-fallback` / `dispatch-lifecycle` / `ctx-media-facts` /
> `c2c-arrival-order` / `ingress-evidence` / `source-invariants`）。

## 相关红线

- **群消息恒定请求 `queueModeOverride`（`collect`/`followup`）⇒ 11.x 默认的 steer 对群路径不生效**——忙碌会话里非 abort 类消息/命令会排队等独立 turn（不丢消息）；`/stop` 等 abort/控制命令是旁路项、走框架 fast-abort 立即处理；插件侧被合批的多条消息共享同一个 turn。
- **11.x 下他人的私聊能否插进运行中的 turn 尚未真机验证**——现有结论只在契约级 + 决策链级。
