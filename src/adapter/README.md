# `src/adapter/` — 插件自己的框架适配层

> 只留机器守不住的判断。**为什么这样改查 CHANGELOG、commit 与 PR**；其余红线由 `tests/` 守卫
> （`sdk-surface` / `sdk-deprecated-approval-api` / `webhook-detached-dispatch` / `source-invariants`）。

## 相关红线

- **`src/adapter/` 与 `src/` 根下的框架侧 `*-adapter.ts` 不是一回事**——前者是插件自己的适配层，后者是框架 channel 契约适配。
- **`media.ts` / `workspace.ts` 的 `createRequire` 是双模式**——CJS 产物走 `__filename` 锚定，ESM（tsx 直跑测试）下退回 `process.cwd()`。新增 require 保持惰性，别改成顶层 import（守卫只拦顶层 `import openclaw`）。
- **`contract.ts` 的 `REQUIRED` 列表是空的**——全部能力按 `OPTIONAL` 处理，别指望它 fail-fast 拦住缺失能力。
