# AGENTS.md — openclaw-qqbot

OpenClaw 通道插件：把 QQ Bot 官方 API 接入 OpenClaw framework（独立维护的 fork，自 v1.0.0 起独立发版）。

> **本文是「索引 + 根级红线」层**：只留**判据**与**去哪查**。模块级内容在源码目录的 `README.md`，跨模块叙事在 `docs/agents/`——**改对应模块前先读那两处**。
>
> **根文件只写「判据 + 指针」**（单条红线 ≤2 行）；解释、历史、平台实测一律不进本文件。体积上限由 `tests/agents-md-budget.test.ts` 守卫。

## 文档维护约定

- **模块级内容进 `src/<module>/README.md`**、**跨模块叙事进 `docs/agents/`**（一概念一篇：为什么 + 历史踩坑）——两处只做**指针跳转**，不复制正文。
- **根级红线留在根 AGENTS.md**——判据：横跨 ≥2 个模块，或属框架/平台契约。**同一事实只写一处**，其余位置 `→ 指向` 跳转（带小节名）。
- **根文件硬规则**：① 只写「判据 + 指针」，单条红线 ≤2 行；② **禁止 `file:line` 引用**（行号必漂移）；③ **禁止「当前 N 个 / N 例」这类计数**（数字必漂移，改成「全量由 CI 跑」）；④ 历史演进与平台实测一律进 `docs/agents/`；⑤ 模块内部实现约束进 `src/<module>/README.md`。
- **新增模块目录 = 新增 `README.md`**，并登记进 [§ 模块文档层](#模块文档层)。
- **改一条红线要同时看两处**：结论层 + 叙事层；只改其一是回归。
- **体积是硬约束**：运行时项目指令有字节预算，超出部分被**静默截断** ⇒ 尾部红线等于不存在。

## Setup commands

- Install deps: `npm install --no-fund --no-audit`（**不要 `npm ci`**——fresh clone 一律 `npm install`）
- Start dev:    `npm run dev`（tsup --watch）
- Build:        `npm run build`（tsup → `dist/index.cjs` + `dist/index.d.cts`，CJS only）
- Typecheck:    `npm run typecheck`（tsc --noEmit）
- Lint:         `npm run lint:runtime`（扫 `adapter/` 外的直接 runtime 访问）
- Test:         **无 `npm test` script**——测试是独立脚本，见 Testing instructions
- Node:         开发机期望 v24.x（CI 用 Node 24；tsup target node18 只是产物目标）

**隔离规则**：依赖只装项目内 `node_modules/`，**禁止任何全局安装**；构建/测试一律 `npm run <script>` 或 `npx`。**npm 11 `allowScripts` 拦截是预期状态、保持不放行**（openclaw 的 postinstall 会往用户目录写 bundled plugins）。**lockfile 零 diff 预期**：fresh install 后 `git diff package-lock.json` 应为空；有意外 diff 先排查 npm 版本或 registry 漂移。

## Project layout

```
index.ts                  # 入口：re-export qqbotPlugin
src/                      # 插件实现（channel.ts / config.ts / types.ts + 框架侧 *-adapter.ts 在根）
  <子目录>                # gateway / dispatch / outbound / middleware / commands / features
                          # adapter / setup / tools / utils —— 速查见 § 模块文档层
openclaw.plugin.json      # 插件 manifest：配置 schema 的唯一来源
preload.cjs               # 同步建 node_modules/openclaw junction
tests/                    # 独立测试脚本（tests/*.test.ts，tsx 直跑）
docs/agents/              # 主题层：跨模块概念的完整叙事
skills/qqbot-channel      # 频道 API skill（宿主 AI 加载，导行为不是构建步骤）
scripts/                  # 仓库工具脚本
```

### 模块文档层

每个源码目录一个 `README.md`（职责边界 / 关键文件 / 红线指针 / 本目录特有的坑），**只做指针、不复制正文**；新增模块目录 = 新增 README + 登记进本表。「红线在哪」见本表，「叙事在哪」见 § Key gotchas 小节链接与下方清单。

| 目录 · 红线主题 | 结论层（模块速查） |
|---|---|
| `src/` · 配置类型 / capabilities | [README](src/README.md) |
| `src/adapter/` · SDK 依赖面 / contract probe | [README](src/adapter/README.md) |
| `src/commands/` · 群配置优先级链 | [README](src/commands/README.md) |
| `src/dispatch/` · session key / 入站分类 / custody | [README](src/dispatch/README.md) |
| `src/features/` · 锚点配额 / 群聊 / 入站队列 / 问答 | [README](src/features/README.md) |
| `src/gateway/` · 事件守卫 / 互动 ack / 限流 | [README](src/gateway/README.md) |
| `src/middleware/` · 白名单回告 / room_event 门控 | [README](src/middleware/README.md) |
| `src/outbound/` · 分块 / 流式 / 锚点兜底 / 卡片 | [README](src/outbound/README.md) |
| `src/setup/` · 凭据互斥 | [README](src/setup/README.md) |
| `src/tools/` · 不绕过 SDK / Secret kind | [README](src/tools/README.md) |
| `src/utils/` · STT 管线 / SSRF 校验 | [README](src/utils/README.md) |

**叙事层文件**（12 篇）：[docs/agents/README.md](docs/agents/README.md)（索引 + 每篇的覆盖范围与何时必读）

## Code style

- **构建基线 openclaw `2026.11.12`**（peer `>=2026.11.12`，devDependency 精确钉版）——不得使用仅存在于更新版本中的 API，除非带能力探测与回退。
- TypeScript strict（`tsconfig.json`: `strict: true`），`module`/`moduleResolution`: `NodeNext`；源码是 ESM，**发布产物是 CJS 单文件**（tsup `format: ['cjs']` → `.cjs`，target node18）。
- **仓库没有 eslint / prettier 配置**——风格靠人工一致 + `npm run typecheck`；不要引入 formatter 依赖。
- 日志：用 `createPluginLogger()`。**不要直接 `console.*`**（早期 `register()` 路径除外）。
- 文本分块上限：`TEXT_CHUNK_LIMIT`（默认 5000 字）。
- 斜杠命令：一命令一文件放在 `src/commands/`，经 `buildCommandList()` 注册。
- 插件 ID：**manifest 插件 id 必须与 channel id 一致**（现为 `qqbot`；custody 前提——core 按插件 record id 建 owner）。npm 包名仍是 `@jerryliang122/openclaw-qqbot`。
- **tsup post-build 的 `sanitizeDist()` 是承重的**——把 `new Function` 改写成 `new _F`，别剥。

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
| `tests/manifest-config-schema.test.ts` | manifest schema ↔ TS 配置类型逐字一致 |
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
- **日志脱敏**：INFO 以上日志不得落完整 openid / sessionKey（`/bot-logs` 原样导出本地日志）——openid 走 `shortId()`，sessionKey 记 sha256 前 8 位摘要。
- **Secret input 的消息绝不进 AI transcript** → 见 §「交互面」。
- **媒体 source 的 SSRF 守卫已按 `protocol` + DNS 加固**——`validateRemoteUrl` 用 `new URL()` 解析、按 `url.protocol` 白名单、解析 DNS 并拒绝内网地址；**剩余风险在调用方的「是否远程」前缀判定**（大小写 / 单斜杠 / 前导空格变体可绕过），见 [docs/agents/platform-capabilities.md](docs/agents/platform-capabilities.md)。

## Key gotchas（根级红线）

每条都是**红线**（改错了会出线上事故），且都**横跨 ≥2 个模块或属框架/平台契约**。只留判据与指针；解释、历史、实测在 `docs/agents/`。

### SDK 依赖面（[详情](docs/agents/sdk-compat.md)）

- **SDK 子路径被删 = 插件整体加载失败，typecheck 不设防**——守卫 `tests/sdk-surface.test.ts`。
- **裸子路径 `openclaw/plugin-sdk` 只能 type-only 导入**——值导入抛 `ERR_PACKAGE_PATH_NOT_EXPORTED`。
- **ambient stub 会遮蔽包内真实类型**——**不得新增 stub 段**。
- **`preload.cjs` 不能删改名**——删了插件在框架里加载失败。
- **tsup 的 `sanitizeDist()` 是承重的**——别剥。
- **钉版必须恒等于 peer 承诺的最低版本**——脱钩测不出误用旧版 API。
- **已弃用 SDK API 是静默降级**——不得改回审批同步工厂，不得把适配器挂回 `nativeRuntime` 槽位。
- **contract probe 的 `REQUIRED` 列表是空的**——别指望它 fail-fast。

### 配置面与凭据（[详情](docs/agents/config-and-credentials.md)）

- **改配置类型必须同步 manifest schema，否则用户配置被拒收**——守卫 `tests/manifest-config-schema.test.ts`。
- **`capabilities.tts.voice` 必须声明**（`captionedFinalText: false`），否则 TTS 被当普通音频发。
- **`capabilities.nativeCommands` 刻意不声明**——与 `commands.text=false` 冲突。
- **`messaging.inferTargetChatType` 必须实现**——否则 Gateway 报 `waiting for route`；其余一律 `undefined`。
- **凭据口径见 § Security**。

### Session key 与投递（[详情](docs/agents/session-and-dispatch.md)）

- **canonical session key 文法是硬门槛**——须 `agent:<agentId>:<rest>` 全小写折叠形；**兜底必须用 `buildFallbackRouteSessionKey`**。
- **框架反解投递目标用 route 文法**——peer 段后的冒号分段并进 peerId。
- **群 key 不含 accountId**；**c2c 默认共享 `agent:main:main`**——按用户隔离须配 `session.dmScope: 'per-peer'`。
- **群消息恒定传 `queueModeOverride`，不得删**——删掉等于把 11.x 的协作 steering 交给群路径。
- **「独立 turn」有三条限定**——abort 类旁路命令不排队；插件侧合批共享同一 turn；core 队列 `cap:20` + `drop:'summarize'`。

### 入站 custody（channelIngress admission evidence，[详情](docs/agents/ingress-custody.md)）

- **`buildContext` 入参必须携带 `channelIngress`**——11.5 起 `sessions_spawn` 缺它全数失败。
- **禁止把 `groupAllowFrom`（群 id 白名单）当 core 的群 sender 白名单传**——群侧恒 `groupPolicy:'open'`。
- **「dispatch 入口 → `markGroupTurnStarted` 零 await」是不变量**——evidence 只启动 promise、try 内取用。
- **evidence 失败一律降级不传、绝不阻断派发**。

### 出站锚点与配额（[详情](docs/agents/outbound-and-quota.md)）

- **锚点模型 = 显式锚点 or 主动**——**禁止重新引入 msg_id 池化选取**；无显式锚点一律走主动。
- **反应式配额：本地不按次数阻断**——**禁止把 count 上限改回 preemptive 阻断**；count 只升不降；主出站路径须透传 logger。
- **锚点失效兜底**——40034005 / 40034128 ⇒ 转主动重发一次；`httpStatus===0` 不重发；`passiveOnly` 不重发。
- **typing 永不占主动额度，且绝不降级为主动形态**——锚点不可用 ⇒ **本轮停发**。
- **ask_user 问题卡必须挂本轮显式锚点**——**禁止改回 SDK 直发**；**不得**让网关 `retryOnDeadAnchor` 兜底。

### 群聊与 room_event（[详情](docs/agents/group-and-room-event.md)）

- **群聊三模式由平台决定，插件不可控**——**无需也不应按模式分流**。
- **room_event 的三处裁决必须同源**——门控 / 入站分类 / 历史缓冲跳过共用一份结论。
- **群合批在插件侧做，批次键按群不按人**——框架 collect 对「同群不同人」无效。
- **群入站是持久化队列**——**不得改回按平台 timestamp 排序 / 不得换回 promise 生命周期 busy 判据 / 不得绕过队列直发**。
- **合批窗口来源 = 框架 `resolveInboundDebounceMs(cfg,'qqbot')`**——不得硬编码、不得新增群专属键。
- **单条批次必须走「不合并」特判**——否则正文多出 `[消息 1/1]` 分节头、from 变群 openid。
- **日志里的群标识一律走 `shortId()`**——core drain 日志内嵌 lane key，桥接处须脱敏。
- **插件层合批不变量 ≠ core 层 turn 归并**——后者由 core 决定。

### 交互面（[详情](docs/agents/interaction.md)）

- **`agentPrompt.questionInputMode` 必须声明 `"buttons"`，这一行不能删**——删掉只有线上静默降级；独立断言不可撤。
- **`agentPrompt.customInlineButtonHint` 与 `messageToolHints` 必须成对**——只置前者 ⇒ 模型不会用按钮；关按钮时后者须返回 `[]`。
- **`mentions.readDisplayMentions` 是读取期展示投影，不是入站清洗**——与 `stripMentions` 不要合并。
- **`callback` 回流通道未接**——**不得把 `callback` 映射成 QQ `action.type=1`**。
- **多题问答红线**——**禁止代替用户作答**、**禁止合成入站消息**；c2c 顺序发题期间入站文本暂存不转发。
- **Secret input 的消息绝不进 AI transcript**——kind 恒 `env`；**多题待答时 capture 中间件必须放行**。

## QQ Bot 平台能力 vs 其他 OpenClaw 通道

**别拿 Telegram 的 thread_id / topic / supergroup 对齐 QQBot**——写码前先确认该能力在 QQ 上不存在。完整语义、配额表、Telegram 对照见 [docs/agents/platform-capabilities.md](docs/agents/platform-capabilities.md)。

## Skills

- `skills/qqbot-channel`（目录 `/skills/`）— Guild/Channel API operations（notes / posts / schedules）。触发词：用户提到「频道」「子频道」等。由宿主 AI 加载，导行为不是构建步骤。
