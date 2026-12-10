# `src/gateway/` — 传输生命周期与事件入口

> 只留机器守不住的判断。**为什么这样改查 CHANGELOG、commit 与 PR**；其余红线由 `tests/` 守卫
> （`interaction-extended-types` / `access-notice` / `log-redaction-lint` / `source-invariants`）。

## 相关红线

- **WebSocket 与 Webhook 的插件层行为无差异**——唯一例外是 webhook 模式专属的准入跟踪（补偿「HTTP 请求级准入 vs 常驻连接级准入」的宿主差异），不是行为分叉。
- **互动事件只有 type 11/12 需要 ack**——其余类型回应无意义（type=14 误 ack code=0 会触发「会话已清空」小灰条）。配置面板事件按 `data.type` 匹配且必须在类型路由分支之前检查。（type 11/14/2001 已有守卫，**type 12 尚无单测**。）
