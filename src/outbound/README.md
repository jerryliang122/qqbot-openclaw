# `src/outbound/` — 出站发送管线

> 只留机器守不住的判断。**为什么这样改查 CHANGELOG、commit 与 PR**；其余红线由 `tests/` 守卫
> （`passive-anchor-policy` / `quota-manager` / `ask-user-passive-anchor` / `progress-card` /
> `typing-indicator` / `message-adapter-capabilities` / `presentation-buttons` / `chunker-grapheme` /
> `chunker-context-overhead` / `streaming-*` / `media-voice-platform-limits`）。

## 相关红线

- **失败分类是判断不是事实（issue #194）**：平台业务拒绝（ApiError 带 bizCode）与 HTTP 4xx ⇒ **确定没发出去**（可标 `PlatformMessageNotDispatchedError`）；网络中断（`httpStatus===0`）/ 5xx ⇒ **结果不明**（消息可能已在平台侧创建，**标成 not_dispatched 会让 core 重试、用户收到两条**）。5xx 归「不明」是保守取舍——宁可少重试，不可重复投递。
- **取消信号必须进队列复查（TOCTOU）**：`onPartialReply` / `flushSegment` / `closeSegment` 全都接收 `signal` 并在实际执行时复查。**目前只有 `absorbFinalText` 有守卫**，新增流式入口时记得自己补。
- **被动回复只能挂在「接收时刻已知」的锚点上**——配额条目缺失时没有真实接收时刻就无法诚实地重建窗口（旧实现回落 `now+TTL`，等于把窗口起点搬到当下、给出超出平台真实窗口的 `expiresAt` ⇒ 平台拒绝而本地毫无察觉）。现在缺 `receivedAt` ⇒ **拒绝重建**，该次发送降级主动。配额预留一律走 `features/passive-reserve.ts` 的 `reservePassiveReplyQuota`（它负责补齐 `receivedAt`）。
