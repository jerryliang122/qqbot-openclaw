# `src/features/` — 会话状态与交互功能

> 只留机器守不住的判断。**为什么这样改查 CHANGELOG、commit 与 PR**；其余红线由 `tests/` 守卫
> （`room-event-policy` / `ingress-batch-fingerprint` / `durable-arrival-capture` / `ingress-queue` /
> `group-merge-window` / `ingress-boundary` / `ask-user-multi-sequential` / `display-mentions` /
> `presentation-buttons` / `passive-anchor-policy` / `quota-manager` / `approval-*` / `source-invariants`）。

## 相关红线

- **已知限制（持久化入站）**——副作用仍可能重复一次（core 契约）；退出只保证「宽限内能跑完的 turn 把回复发完」（deferred 的 turn 由框架队列在后台继续，无界等待会让 Ctrl+C 卡死）；claim 租约 / adoption stall 各 5 分钟，超时由 core 回收并重投（批次指纹相同 ⇒ 不重复回复）；载荷版本不认识的行判为不可重试（`NonRetryableIngressError`）。

### 入站防抖与回告

- **c2c 三类旁路必须在 `shouldDebounce` 内返回 false**（而非 enqueue 早退）：控制命令、斜杠命令、ask_user keyed 答案。**旁路不能被运行中的 turn 阻塞**——框架 enqueue 对旁路项会排队等 in-flight 任务链 settle，插嘴语义完全失效。（行为有 `inbound-debounce` 守卫，**「必须在 shouldDebounce 内」这一定位约束无守卫**。）

### 命令入站契约（`command-intake.ts`）

- **同步判定必须在入队前完成**(无 await)：结论冻结进载荷。命令识别只看**清洗后**的正文；平台原文、引用、历史、转写、附件名、交互答案里的 `/xxx` 与 `stop` 不算。
- **斜杠前缀只决定「是不是命令」，不决定「能不能执行」**：授权走 SDK `resolveCommandAuthorizationAsync`（同步版已废弃），异常或结果不确定一律 fail-closed。
- **「可取消」只在授权后成立**：`trust.cancelEligible` 只表示「待授权」；`facts.abortIntent.cancellable` / `facts.cancellation` 才是授权后的事实。
