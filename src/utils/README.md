# `src/utils/` — 通用工具

> **模块速查**：本文件只写「做什么 / 关键文件 / 相关红线 / 本目录特有的坑」。本仓库不维护独立设计文档——**为什么这样改、走过什么弯路，查 CHANGELOG、commit 与 PR**。

## 职责边界

- **做**：无业务归属的通用能力——日志、@ 提及解析、跨平台路径、SSRF 校验、语音转录、语音文案、版本查询。
- **不做**：任何与 QQ 业务语义绑定的判定（那些在 [`src/features/`](../features/) 与 [`src/middleware/`](../middleware/)）。

## 关键文件

| 文件 | 作用 |
|---|---|
| `plugin-logger.ts` | `createPluginLogger`——**全仓日志的唯一正规入口** |
| `shared-state.ts` | `sharedState`——跨模块实例共享进程级状态的**唯一家**（守卫：`tests/shared-module-state.test.ts`） |
| `mention.ts` | `stripMentionText` / `detectWasMentioned` / `detectEventMention` / `matchesNamePattern`——@ 提及解析与判定 |
| `platform.ts` | `getHomeDir` / `getQQBotDataDir` / `getQQBotMediaDir`——跨平台路径（2026-11-17 清理后只剩这三个有调用方） |
| `ssrf-guard.ts` | `validateRemoteUrl` / `isReservedAddr`——远程 URL 校验 |
| `stt.ts` | `transcribeAudioViaFramework` / `isFrameworkSttConfigured` / `hasLegacySttConfig`——走框架转录管线 |
| `voice-text.ts` | `formatVoiceText` / `formatDuration`——语音消息文案渲染 |
| `pkg-version.ts` | `getPackageVersion` / `getOpenclawVersion`——版本号读取 |

## 相关红线

- **入站语音走框架转录管线**——配置只认框架 `tools.media.models`（**不是 `tools.media.audio.models`**）；失败一律占位不回退平台转写。详见下文「本目录特有的坑」
- **平台转写来源的语音元数据整体静默**（正文已含全文，渲染会逐字重复）
- **媒体 source 的 SSRF 守卫已按 `protocol` + DNS 加固**（`new URL()` 解析 + protocol 白名单 + DNS 解析 + 内网地址拒绝）；**剩余风险在调用方的「是否远程」前缀判定**——见下文「本目录特有的坑」
- **日志脱敏**——openid 走 `shortId()`，sessionKey 记 sha256 前 8 位 → 根 [`AGENTS.md`](../../AGENTS.md) § Security

## 本目录特有的坑

- **`shared-state.ts` 是 `src/` 内唯一允许直接写 `Symbol.for('openclaw-qqbot…')` 的地方**（守卫只扫 `src/`；`tests/` 里的守卫测试合法地直接写该键）——插件可能被 jiti / 二次加载成两个模块实例，裸模块级 Map/Set/可变 `let` 各持一份、互相看不见（issue #15 教训）；其余模块一律经 `sharedState()` 取共享状态，未迁移的裸顶层可变状态必须带 `// shared-state:todo(<id>)` / `// shared-state:exempt(<reason>)` 行尾标记（守卫：`tests/shared-module-state.test.ts`，todo 编号白名单在该测试顶部）。
- **不要直接 `console.*`**——用 `createPluginLogger()`（`src/utils/plugin-logger.ts`）。唯一例外是早期 `register()` 路径（runtime logger 尚未接好）。
- **`@ 提及判定必须与 mentionGate 同源**——`mention.ts` 的判定和 `middleware` 里的 mention gate 要用同一套逻辑，否则会出现「门控认为被 @ 了但正文没剥掉 @」之类的不一致。
- **`mention.ts` 是「入站清洗」，不是「展示投影」**——`stripMentions` 加工的是**模型看到的那份文本**；框架的 `mentions.readDisplayMentions`（**读取期**展示投影，只影响归档消息的显示形态）是**另一个钩子**，实现在 [`src/features/display-mentions.ts`](../features/display-mentions.ts)——两者**职责不同、不要合并**。
- **`ssrf-guard.ts` 本身已加固**（`new URL()` + `url.protocol` 白名单 + DNS 解析 + 内网地址拒绝）；**绕过面在调用方的字面量前缀判定**——`HTTP://` / `http:/` / 前导空格三种拼写到不了本守卫（它们被当本地路径 / 直接透传平台）。**暂不加固**（前提「agent 输出被污染」成立后，攻击者已有更强能力）；一旦出现「先下载再上传」的媒体路径、或 source 可信度假设改为「不可信」，就必须加固——做法是 `new URL()` 解析式判定 + 校验与消费共用同一份解析结果（决策记录见 CHANGELOG）。
- **`stt.ts` 的 `hasLegacySttConfig` 只用于识别废弃配置**——`channels.qqbot.stt` 整块已被忽略，不要复活它。
- **`platform.ts` 的路径函数要考虑 Windows**——别在别处直接拼 `~` 或 `/tmp`。
- **`platform.ts` 不再提供 `normalizePath`**——2026-11-17 清理时移除（与 `src/outbound/local-file-router.ts` 的同名函数语义分叉：后者处理 `file:///C:/…` 盘符且不做 trim）。**路径规范化一律用 `local-file-router.ts` 那份**，别在这里另起一份。
