# `src/outbound/` — 出站发送管线

> 只留机器守不住的判断。**为什么这样改查 CHANGELOG、commit 与 PR**；其余红线由 `tests/` 守卫
> （`passive-anchor-policy` / `quota-manager` / `ask-user-passive-anchor` / `progress-card` /
> `typing-indicator` / `message-adapter-capabilities` / `presentation-buttons` / `chunker-grapheme` /
> `chunker-context-overhead` / `streaming-*` / `media-voice-platform-limits`）。

## 相关红线

- **失败分类是判断不是事实（issue #194）**：三态 —— `not_dispatched`（平台明确拒绝、消息未创建 ⇒ permanent 时禁止重投）/ `dispatched`（平台已创建或已受理 ⇒ 不可重试）/ `unknown`（网络、超时、5xx ⇒ 消息可能已在平台侧创建 ⇒ 不可重试）。**判定按错误码白名单**（`SEND_NOT_DISPATCHED_BIZ_CODES` / `SEND_DISPATCHED_BIZ_CODES`），**未登记的业务码一律按 `unknown`**——宁可少重试，不可重复投递。HTTP 201/202（异步受理但回 error body）与 204 归 `dispatched`，不能当普通成功也不能当失败。只有具备原始 msg_id 和 msg_seq 的被动文本才在 40011027 或 50000000–59999999 下最多重试一次。
- **取消信号必须进队列复查（TOCTOU）**：`onPartialReply` / `flushSegment` / `closeSegment` 全都接收 `signal` 并在实际执行时复查。**目前只有 `absorbFinalText` 有守卫**，新增流式入口时记得自己补。
- **被动回复只能挂在「接收时刻已知」的锚点上**——配额条目缺失时没有真实接收时刻就无法诚实地重建窗口（旧实现回落 `now+TTL`，等于把窗口起点搬到当下、给出超出平台真实窗口的 `expiresAt` ⇒ 平台拒绝而本地毫无察觉）。现在缺 `receivedAt` ⇒ **拒绝重建**，该次发送降级主动。配额预留一律走 `features/passive-reserve.ts` 的 `reservePassiveReplyQuota`（它负责补齐 `receivedAt`）。
