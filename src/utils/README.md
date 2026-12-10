# `src/utils/` — 通用工具

> 只留机器守不住的判断。**为什么这样改查 CHANGELOG、commit 与 PR**；其余红线由 `tests/` 守卫
> （`shared-module-state` / `log-redaction-lint` / `voice-transcript` / `ssrf-remote-detection` / `repo-conventions`）。

## 相关红线

- **`@ 提及判定必须与 mentionGate 同源**——`mention.ts` 的判定和 `middleware` 里的 mention gate 要用同一套逻辑，否则会出现「门控认为被 @ 了但正文没剥掉 @」之类的不一致。
- **`platform.ts` 的路径函数要考虑 Windows**——别在别处直接拼 `~` 或 `/tmp`。
- **`platform.ts` 不再提供 `normalizePath`**——与 `src/outbound/local-file-router.ts` 的同名函数语义分叉（后者处理 `file:///C:/…` 盘符且不做 trim）。路径规范化一律用 `local-file-router.ts` 那份，别在这里另起一份。
