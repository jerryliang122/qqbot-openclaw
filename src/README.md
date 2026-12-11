# `src/` 根级文件 — 编排、配置与框架适配

> 只留机器守不住的判断。**为什么这样改查 CHANGELOG、commit 与 PR**；其余红线由 `tests/` 守卫
> （`manifest-config-schema` / `message-adapter-capabilities` / `hotpath-no-disk-io` /
> `channel-contract-10-5` / `repo-conventions` / `source-invariants`）。

## 相关红线

- **框架侧 `*-adapter.ts`（src 根，7 个文件）与 `src/adapter/` 目录别混**——前者是框架 channel 契约适配，后者是插件自己的 probe / media / webhook / workspace / lint。
- **`message-adapter.ts` 只做桥接，不再手写适配器形状**——契约 `ChannelMessageAdapterShape` 没有 `outbound` 键，`base.message.outbound` 也不会被提升成 `base.outbound`；出站实现本体仍挂 `base.outbound`，`message` 侧只保留 SDK 原语桥接出来的 `send.*` 与 `durableFinal`。
- **群消息优先级链**：`groups.{groupOpenid}.requireMention` → `groups.*.requireMention` → account 级 `defaultRequireMention` → `true`。其他群配置字段（`ignoreOtherMentions` / `toolPolicy` / `name` / `prompt` / `historyLimit` / `historyMode` / `unmentionedInbound` / `coalesce`）同一 ??-cascade。
