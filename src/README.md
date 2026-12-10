# `src/` 根级文件 — 编排、配置与框架适配

> 只留机器守不住的判断。**为什么这样改查 CHANGELOG、commit 与 PR**；其余红线由 `tests/` 守卫
> （`manifest-config-schema` / `message-adapter-capabilities` / `hotpath-no-disk-io` /
> `channel-contract-10-5` / `repo-conventions` / `source-invariants`）。

## 相关红线

- **框架侧 `*-adapter.ts`（src 根，7 个文件）与 `src/adapter/` 目录别混**——前者是框架 channel 契约适配，后者是插件自己的 probe / media / webhook / workspace / lint。
- **群消息优先级链**：`groups.{groupOpenid}.requireMention` → `groups.*.requireMention` → account 级 `defaultRequireMention` → `true`。其他群配置字段（`ignoreOtherMentions` / `toolPolicy` / `name` / `prompt` / `historyLimit` / `historyMode` / `unmentionedInbound` / `coalesce`）同一 ??-cascade。
