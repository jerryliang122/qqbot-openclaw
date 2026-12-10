# AGENTS.md — openclaw-qqbot

OpenClaw 通道插件：把 QQ Bot 官方 API 接入 OpenClaw framework（独立维护的 fork，自 v1.0.0 起独立发版）。

> 本文件只留**自动化检查抓不住**的内容。已被测试或 CI 强制的规则不写在这里——某条红线由谁守，
> grep `tests/`（`tests/repo-conventions.test.ts` 与 `tests/source-invariants.test.ts` 是两张总索引）。
> **为什么这样改，查 CHANGELOG、commit 与 PR。**
>
> **写入规则**（守卫：`tests/repo-conventions.test.ts` + `tests/agents-md-budget.test.ts`）：
> 新增一条规则前先问「能不能变成测试 / lint / 类型约束」——能就写机制，**不要写进这里或模块 README**。
> 只写无法机械化的判断，每条不超过两行；复述代码、文件清单、已有守卫的判据一律不写。
> 模块 README 不得加回「关键文件」表，单文件 ≤ 2KB、合计 ≤ 12KB；根文件硬上限 6KB。

## Setup commands

- `npm install --no-fund --no-audit`（不要 `npm ci`），然后 `npm run typecheck` / `npm run lint:runtime` / `npm run build`。
- 单个测试：`npx tsx tests/<name>.test.ts`。**全量测试与覆盖率只由 CI 跑**，本地不跑全量。
- Node 24（与 CI 同版本）；tsup 产物目标 node18。

## Project layout

`src/<module>/` 每个目录一份 README.md，只写机器守不住的判断。

### 模块文档层

| 目录 · 主题 | 模块速查 |
|---|---|
| `src/` · 配置类型 / capabilities / 框架侧 `*-adapter.ts` | [README](src/README.md) |
| `src/adapter/` · 插件自己的适配层（与 `src/` 根的 `*-adapter.ts` 不是一回事） | [README](src/adapter/README.md) |
| `src/dispatch/` · 入站组装与投递 | [README](src/dispatch/README.md) |
| `src/features/` · 群聊 / 入站队列 / 问答 / 配额 | [README](src/features/README.md) |
| `src/gateway/` · 传输生命周期与中间件装配 | [README](src/gateway/README.md) |
| `src/middleware/` · 入站事件判定 | [README](src/middleware/README.md) |
| `src/outbound/` · 分块 / 流式 / 锚点 / 卡片 | [README](src/outbound/README.md) |
| `src/setup/` · 扫码登录与账号初始化 | [README](src/setup/README.md) |
| `src/utils/` · 日志 / SSRF / STT / 提及 | [README](src/utils/README.md) |

## Testing instructions

- 行为改动在 PR 描述里注明重点看哪些测试文件；CI 会跑全部 `tests/*.test.ts`。

## PR & commit conventions

- 禁止直接 push `main`——一律分支 + PR（分支保护兜底）；提交信息遵循 Conventional Commits（CI 校验）。
- PR 不自动合并：CI 全绿后停下，把 PR 链接交回主人；发版同样等主人确认。
- `gh` 无法从 remote 推断仓库，PR/issue 操作需显式 `--repo jerryliang122/qqbot-openclaw`。
- 发版流程见 CHANGELOG.md「发版操作手册」。

## Security

- 凭据只经 `openclaw channels add --token "appid:secret"` 或环境变量 `QQBOT_APPID` / `QQBOT_SECRET` 配置；仓库里不写密钥。

## Key gotchas

- **别拿 Telegram 的 thread_id / topic / supergroup 对齐 QQ Bot**——写码前先确认该能力在 QQ 上存在；平台语义以官方文档为准：<https://bot.q.qq.com/wiki/develop/api-v2/>（更新日志在其下 `changelog.html`；`/wiki/changelog/` 根路径是 2022 年的旧页面，别用）。
- **不要复活已删除的机制**（`utils` 侧的 `normalizePath`、群内存合批、`channels.qqbot.stt`、主动发送面……）——它们多因双实例状态或口径分叉被删，理由在 CHANGELOG。
