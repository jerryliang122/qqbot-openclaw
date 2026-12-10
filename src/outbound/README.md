# `src/outbound/` — 出站发送管线

> 只留机器守不住的判断。**为什么这样改查 CHANGELOG、commit 与 PR**；其余红线由 `tests/` 守卫
> （`passive-anchor-policy` / `quota-manager` / `ask-user-passive-anchor` / `progress-card` /
> `typing-lifecycle` / `message-adapter-capabilities` / `presentation-buttons` / `chunker-grapheme` /
> `chunker-context-overhead` / `streaming-*` / `media-voice-platform-limits`）。

## 相关红线

- **取消信号必须进队列复查（TOCTOU）**：`onPartialReply` / `flushSegment` / `closeSegment` 全都接收 `signal` 并在实际执行时复查。**目前只有 `absorbFinalText` 有守卫**，新增流式入口时记得自己补。
