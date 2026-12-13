# `src/middleware/` — 入站中间件链

> 只留机器守不住的判断。**为什么这样改查 CHANGELOG、commit 与 PR**；其余红线由 `tests/` 守卫
> （`group-policy-default` / `empty-allowlist-fail-open` / `access-notice` / `inbound-guard` /
> `voice-transcript` / `ctx-media-facts` / `security-adapter` / `source-invariants`）。

## 相关红线

- **typing 的停发判定只有一处**——锚点不可用（TTL 过期 / 判死）⇒ 本轮停发，绝不降级为不带 msg_id 的主动形态。判活口径单一事实源：`features/quota-manager.ts` 的 `checkPassiveReplyQuota`（必须显式传 `scope`）。心跳路径的 typing 实现已随 #199 删除（openclaw 只调 `heartbeat.sendTypingGuarded`，`heartbeat.sendTyping` 零调用 ⇒ 那套代码永不执行；官方文档 `status-and-media.md:42` 与实现不一致，别照文档加回来）。
- **已知瑕疵（命名账户的路径提示）**——命名账户未显式配置策略时，doctor 的配置路径提示会指到顶层（`channels.qqbot.dmPolicy`），但 QQ 命名账户不继承顶层策略。这是 core `buildAccountScopedDmSecurityPolicy` 的通用逻辑，插件侧无法携带路径 ⇒ 不改行为，仅影响文案、不影响结论。
