# AGENTS.md — openclaw-qqbot

OpenClaw 通道插件：把 QQ Bot 官方 API 接入 OpenClaw framework（独立维护的 fork，自 v1.0.0 起独立发版）。

> 本文件只放「上手必需」：构建 / 测试 / 提交方式、安全约束，以及**没有测试守卫**的坑。
> 改 `src/<module>/` 之前先读该目录的 `README.md`（相关红线 + 本目录特有的坑）。本仓库不维护独立设计文档——**为什么这样改，查 CHANGELOG、commit 与 PR**。

## Setup commands

- Install deps: `npm install --no-fund --no-audit`（**不要 `npm ci`**——fresh clone 一律 `npm install`）
- Start dev:    `npm run dev`（tsup --watch）
- Build:        `npm run build`（tsup → `dist/index.cjs` + `dist/index.d.cts`，CJS only）
- Typecheck:    `npm run typecheck`（tsc --noEmit）
- Lint:         `npm run lint:runtime`（扫 `adapter/` 外的直接 runtime 访问）
- Test:         **无 `npm test` script**——测试是独立脚本，见 § Testing instructions
- Node:         开发机期望 v24.x（CI 用 Node 24；tsup target node18 只是产物目标）

**隔离规则**：依赖只装项目内 `node_modules/`，**禁止任何全局安装**；构建/测试一律 `npm run <script>` 或 `npx`。**npm 11 `allowScripts` 拦截是预期状态、保持不放行**（openclaw 的 postinstall 会往用户目录写 bundled plugins）。**lockfile 零 diff 预期**：fresh install 后 `git diff package-lock.json` 应为空；有意外 diff 先排查 npm 版本或 registry 漂移。

## Project layout

```
index.ts                  # 入口：re-export qqbotPlugin
src/                      # 插件实现（channel.ts / config.ts / types.ts + 框架侧 *-adapter.ts 在根）
  <子目录>                # gateway / dispatch / outbound / middleware / features
                          # adapter / setup / utils —— 速查见 § 模块文档层
openclaw.plugin.json      # 插件 manifest：配置 schema 的唯一来源
preload.cjs               # 同步建 node_modules/openclaw junction
tests/                    # 独立测试脚本（tests/*.test.ts，tsx 直跑）
docs/                     # 用户文档资源：docs/images/ 截图（根 README 引用）等
scripts/                  # 仓库工具脚本
```

### 模块文档层

每个源码目录一个 `README.md`（职责边界 / 关键文件 / 相关红线 / 本目录特有的坑）——**改对应目录前先读它的 README**。新增 `src/<module>/` 目录 = 新增 `README.md` 并登记进下表。

| 目录 · 红线主题 | 模块速查 |
|---|---|
| `src/` · 配置类型 / capabilities | [README](src/README.md) |
| `src/adapter/` · SDK 依赖面 / contract probe | [README](src/adapter/README.md) |
| `src/dispatch/` · session key / 入站分类 / custody | [README](src/dispatch/README.md) |
| `src/features/` · 锚点配额 / 群聊 / 入站队列 / 问答 | [README](src/features/README.md) |
| `src/gateway/` · 事件守卫 / 互动 ack / 限流 | [README](src/gateway/README.md) |
| `src/middleware/` · 白名单回告 / room_event 门控 | [README](src/middleware/README.md) |
| `src/outbound/` · 分块 / 流式 / 锚点兜底 / 卡片 | [README](src/outbound/README.md) |
| `src/setup/` · 凭据互斥 | [README](src/setup/README.md) |
| `src/utils/` · STT 管线 / SSRF 校验 | [README](src/utils/README.md) |

## Code style

- **构建基线 openclaw `2026.11.12`**（peer `>=2026.11.12`，devDependency 精确钉版）——不得使用仅存在于更新版本中的 API，除非带能力探测与回退。
- TypeScript strict（`tsconfig.json`: `strict: true`），`module`/`moduleResolution`: `NodeNext`；源码是 ESM，**发布产物是 CJS 单文件**（tsup `format: ['cjs']` → `.cjs`，target node18）。
- **仓库没有 eslint / prettier 配置**——风格靠人工一致 + `npm run typecheck`；不要引入 formatter 依赖。
- 日志：用 `createPluginLogger()`。**不要直接 `console.*`**（早期 `register()` 路径除外）。
- 文本分块上限：`TEXT_CHUNK_LIMIT`（默认 5000 字）。
- 插件 ID：**manifest 插件 id 必须与 channel id 一致**（现为 `qqbot`；custody 前提——core 按插件 record id 建 owner）。npm 包名仍是 `@jerryliang122/openclaw-qqbot`。

## Testing instructions

- **没有 `npm test` script**。测试是独立脚本，`node:assert` + 手写 `test()` helper，tsx 直跑：`npx tsx tests/<name>.test.ts`（单文件调试用，非门禁）。
- **全量测试是 CI 的职责**：ci.yml 在每次 push / PR 跑全部 `tests/*.test.ts`，本地不跑全量（tsx 冷启动太慢）。
- **覆盖率同样只在 CI 统计**（`NODE_V8_COVERAGE` + `c8` 聚合）——本地不要跑覆盖率。
- **PR 前本地自检只做秒级项**：`npm run typecheck` + `npm run lint:runtime` + `npm run build`。**测试一律由 CI 执行**，CI 全绿即测试通过。
- 行为改动（尤其 `src/gateway/`、`src/dispatch/`、`src/outbound/`）在 PR 描述里注明重点看哪些测试文件（如 `tests/session-key.test.ts`、`tests/room-event.test.ts`），CI 全量都会跑到。

### 守卫测试（命中对应领域时，它们就是你的验收清单）

| 测试文件 | 守的是什么 |
|---|---|
| `tests/sdk-surface.test.ts` | plugin-sdk 子路径存在且能 require、ambient stub 新鲜度、钉版一致 |
| `tests/manifest-config-schema.test.ts` | manifest schema ↔ TS 配置类型逐字一致；schema 声明的键须在 src/ 有实现引用（豁免显式才可缺） |
| `tests/fallback-route-key.test.ts` | 兜底 session key 过 canonical + route 两道文法 |
| `tests/chunker-grapheme.test.ts` / `tests/chunker-context-overhead.test.ts` | 字形簇切点、上下文开销封顶 |
| `tests/streaming-parked-finalize.test.ts` | 流式 park / 取消 / 补发 / 媒体完整性 |
| `tests/agents-md-budget.test.ts` | 根 `AGENTS.md` 体积上限、无 `file:line`、无计数措辞、被引用的标题仍在 |

## PR & commit conventions

- **禁止直接 push 到 `main`**（GitHub branch protection）。任何开发一律走 `分支 + PR`：① 从最新 `main` 切分支，命名 `<type>/<短描述>`；② 提交信息遵循 Conventional Commits（`feat:` / `fix:` / `docs:` / `chore:` / `ci:` / `refactor:`，breaking change 加 `!`）；③ push 分支、开 PR，CI（ci.yml，push + pull_request 双触发）必须全绿；④ 合并后删除远端分支。
- **PR 不自动合并**：CI 全绿 ≠ 已授权合并——review 与合并由仓库主人决定。开完 PR、CI 全绿后即停，把 PR 链接交回等主人亲自合并或明确授权；发版同样等主人确认。
- **发版不受分支保护影响**：tag 打在已合并进 main 的提交上（branch protection 不拦 tag push）→ release.yml 校验版本一致性 + 跑全量检查 + 构建产物 + 发布 npm + 建 GitHub Release。流程见 CHANGELOG.md「发版操作手册」。
- **gh CLI 注意**：本仓库 git remote 走代理，gh 无法从 remote 推断仓库，PR/issue 操作需显式 `--repo jerryliang122/qqbot-openclaw`。

## Security

- **仓库代码里不写任何密钥**：appid/secret 经 `openclaw channels add --token "appid:secret"` 或环境变量 `QQBOT_APPID` / `QQBOT_SECRET` 配置。Never hardcode or log credentials.
- **凭据文件只在账号启动时读一次**；`resolveQQBotAccount` 是热路径，全程不读盘——同步 `stat`/`readFileSync` 会阻塞事件循环。
- **内联密钥与凭据文件强制互斥**：同时存在时内联优先、文件静默忽略；写入清掉另一个，注销清 `clientSecretFile`。
- **`config.inspectAccount` 是只读巡检面，不 materialize 凭据**——`openclaw status` / doctor 不该为「描述配置」触发 token 交换或扫码。`secretStatus` 三态：`available` / `configured_unavailable` / `missing`。
- **日志脱敏**：INFO 以上日志不得落完整 openid / sessionKey（排障时日志会被原样导出 / 分享）——openid 走 `shortId()`，sessionKey 记 sha256 前 8 位摘要。
- **媒体 source 的 SSRF 守卫已按 `protocol` + DNS 加固**——`validateRemoteUrl` 用 `new URL()` 解析、按 `url.protocol` 白名单、解析 DNS 并拒绝内网地址；**剩余风险在调用方的「是否远程」前缀判定**（大小写 / 单斜杠 / 前导空格变体可绕过）。

## Key gotchas

没有测试守卫、只能靠人记的红线——违反了 CI 照样全绿：

- **`preload.cjs` 不能删改名**——删了插件在框架里加载失败。
- **tsup post-build 的 `sanitizeDist()` 是承重的**——把 `new Function` 改写成 `new _F`，别剥。
- **`capabilities.nativeCommands` 刻意不声明**——声明它会与框架 `commands.text=false` 的文本斜杠指令路由语义冲突。
- **别拿 Telegram 的 thread_id / topic / supergroup 对齐 QQ Bot**——写码前先确认该能力在 QQ 上存在；平台语义以官方文档为准：`https://bot.q.qq.com/wiki/develop/api-v2/`（更新日志在其下 `changelog.html`；`/wiki/changelog/` 根路径是 2022 年的旧页面，别用）。

其余红线都在各模块 `README.md` 的「相关红线」小节——那里只有判据；为什么这样做查 CHANGELOG、commit 与 PR。
