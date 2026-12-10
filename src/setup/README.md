# `src/setup/` — 扫码登录与账号初始化

> 只留机器守不住的判断。**为什么这样改查 CHANGELOG、commit 与 PR**；其余红线由 `tests/` 守卫
> （`hotpath-no-disk-io` / `channel-contract-10-5` / `manifest-config-schema` / `sdk-surface`）。

## 相关红线

- **`parseChannelInput` 的输入容错**——用户可能粘带空格 / 大小写不同的频道 ID，别在这里静默失败，给出可操作的提示。
