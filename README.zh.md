<div align="center">

**简体中文 | [English](README.md)**

<img width="120" src="https://img.shields.io/badge/🤖-QQ_Bot-blue?style=for-the-badge" alt="QQ Bot" />

# QQ Bot — OpenClaw 渠道插件


**让你的 AI 助手接入 QQ — 私聊、群聊、富媒体，一个插件全搞定。**

> 本仓库为**独立维护的 fork**，自 v1.0.0 起独立发版（与上游 2.x 版本线完全脱钩）。
> 运行要求：OpenClaw `>= 2026.12.22`；npm 包名 [`@jerryliang122/openclaw-qqbot`](https://www.npmjs.com/package/@jerryliang122/openclaw-qqbot)。
> 与旧版本的差异及升级指南见 [CHANGELOG](CHANGELOG.md)。上游仓库：[tencent-connect/openclaw-qqbot](https://github.com/tencent-connect/openclaw-qqbot)。

### 🚀 当前版本： `v10.0.1`

> [v10.0.1 升级说明](CHANGELOG.md#1001---2026-12-29) · QQ 私聊指令面板会显示 `/sessions` 和 `/switch`。

[![License](https://img.shields.io/badge/license-MIT-green)](./LICENSE)
[![QQ Bot](https://img.shields.io/badge/QQ_Bot-API_v2-red)](https://bot.q.qq.com/wiki/)
[![Platform](https://img.shields.io/badge/OpenClaw-%3E%3D2026.12.22-orange)](https://github.com/jerryliang122/qqbot-openclaw)
[![Node.js](https://img.shields.io/badge/Node.js->=18-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)

<br/>

扫描二维码加入群聊，一起交流

<img width="400" alt="QQ 群二维码" src="./docs/images/developer-group.png" />

</div>

---

## ✨ 功能特性

| 功能 | 说明 |
|------|------|
| 🔄 **群消息排队** | 群空闲时即时进入框架；agent 忙时到达的群消息（含不同发言人）在插件侧持久化队列攒成一批合并投递——正在处理的任务绝不被打断 |
| 👁️ **房间事件（可选）** | 全量模式群里，bot 像普通群成员一样读到每条消息；未 @ 的消息作为被动房间事件（只读，AI 想发言走主动 `message` 工具） |
| 🔔 **三种唤醒方式** | @提及、称呼唤醒（`mentionPatterns`，如「沈处」）、引用 bot 消息，均触发正常回复 |
| 📤 **被动优先出站** | 所有发送优先走被动回复（msg_id）以节省每天约 1000 条主动消息预算；配额感知降级，绝不硬失败 |
| 🔒 **多场景支持** | C2C 私聊、群聊（@提及 / 自主发言 / 房间事件模式） |
| 👥 **群聊精细管控** | 按群配置 @触发规则、工具权限、自定义提示词、历史模式、排队策略、房间事件策略 |
| 🌐 **双传输模式** | WebSocket（默认）或 Webhook（HTTP 回调）— 配置切换 |
| 🖼️ **富媒体消息** | 支持图片、语音、视频、文件的收发 |
| 🎙️ **语音能力 (STT/TTS)** | 语音转文字自动转录 & 文字转语音回复 |
| ⏰ **定时推送** | 支持定时任务触发后主动推送消息 |
| 🔗 **URL 无限制** | 私聊可直接发送 URL |
| ⌨️ **输入状态** | 实时显示"Bot 正在输入中…"状态 |
| 📝 **Markdown** | 完整支持 Markdown 格式消息 |
| 💬 **引用上下文** | 解析用户回复的原始消息内容，注入 AI 上下文，让模型准确理解"在回复哪条消息" |
| 📦 **大文件支持** | 大文件自动分片并行上传，最大支持 100 MB |
| 🔐 **命令执行审批** | AI 执行命令前通过按钮消息请求审批，点击即可允许或拒绝 |

---

## 📸 功能展示

> **说明：** 本插件仅作为**消息通道**，负责在 QQ 和 OpenClaw 之间传递消息。图片理解、语音转录、AI 画图等能力取决于你配置的 **AI 模型**以及在 OpenClaw 中安装的 **skill**，而非插件本身提供。

### 💬 引用消息上下文

用户在 QQ 中引用某条消息发送时，插件会自动解析被引用的消息内容并注入 AI 上下文，让模型清楚地知道"用户在回复哪条消息"，从而给出更准确的回复。支持文本及媒体消息（图片/语音/视频/文件），换设备后同样可用。

<img width="360" src="docs/images/ref-msg.png" alt="引用消息上下文演示" />

### 🎙️ 语音消息（STT）

配置 STT 后，插件会自动将语音转录为文字再交给 AI 处理。整个过程对用户完全透明——发语音就像发文字一样自然，AI 听得懂你在说什么。

> **你**：*（发送一段语音）*"明天深圳天气怎么样"
>
> **QQBot**：明天（3月7日 周六）深圳的天气预报 🌤️ ...

<img width="360" src="docs/images/voice-stt.jpg" alt="听语音演示" />

### 📄 文件理解

用户发文件给 AI，AI 同样能接住。不管是一本小说还是一份报告，AI 会自动识别文件内容并给出智能回复。

> **你**：*（发送《战争与和平》TXT 文件）*
>
> **QQBot**：收到！你上传了列夫·托尔斯泰的《战争与和平》中文版文本。从内容来看，这是第一章的开头……你想让我做什么？

<img width="360" src="docs/images/file-understand.jpg" alt="AI理解用户发送的文件" />

### 🖼️ 图片理解

如果主模型支持视觉（如腾讯混元 `hunyuan-vision`），用户发图片 AI 也能看懂。这是多模态模型的通用能力，非插件专属功能。

> **你**：*（发送一张图片）*
>
> **QQBot**：哈哈，好可爱！这是QQ企鹅穿上小龙虾套装吗？🦞🐧 ...

<img width="360" src="docs/images/image-understand.jpg" alt="图片理解演示" />

### 🎨 图片发送

> **你**：画一只猫咪
>
> **QQBot**：画好啦！一只可爱的简笔小猫咪🐱🎨

AI 可直接发送图片，支持本地文件路径和网络 URL。格式：jpg/png/gif/webp/bmp。

<img width="360" src="docs/images/image-send.jpg" alt="发图片演示" />

### 🔊 语音发送

> **你**：给我讲一个笑话
>
> **QQBot**：*（发送一条语音消息）*

AI 可直接发送语音消息。格式：mp3/wav/silk/ogg，无需安装 ffmpeg。

<img width="360" src="docs/images/voice-send.jpg" alt="发语音演示" />

### ⏰ 定时提醒（主动消息）

> **你**：5分钟后提醒我吃饭
>
> **QQBot**：先确认已创建提醒，到点后再主动推送语音 + 文本提醒

该能力依赖 OpenClaw cron 调度与主动消息能力。若未收到提醒，常见原因是 QQ 侧拦截了机器人主动消息。

<img width="360" src="docs/images/reminder.jpg" alt="定时提醒演示" />

### 📎 文件发送

> **你**：战争与和平的第一章截取一下发文件给我
>
> **QQBot**：*（发送 .txt 文件）*

AI 可直接发送文件，任意格式均可。

<img width="360" src="docs/images/file-send.jpg" alt="发文件演示" />

v1.6.6 起支持大文件传输：图片最大 20MB，视频最大 30MB，附件最大 100MB，每日累计传输上限 2GB。

<img width="360" src="docs/images/large-file-transfer.jpg" alt="大文件传输演示" />

### 🔐 命令执行审批

当 AI 需要执行命令时，插件会通过 QQ 消息发送带按钮的审批请求，你可以点击 **✅ 允许一次**、**⭐ 始终允许** 或 **❌ 拒绝** 来控制命令是否执行。

<img width="360" src="docs/images/approve.png" alt="命令执行审批演示" />

### 🎬 视频发送

> **你**：发一个演示视频给我
>
> **QQBot**：*（发送视频）*

AI 可直接发送视频，支持本地文件和公网 URL。

<img width="360" src="docs/images/video-send.jpg" alt="发视频演示" />

> **底层细节：** 上传去重缓存、有序队列发送、音频格式多层降级。

---

## 🚀 快速开始

### 第一步 — 在 QQ 开放平台创建机器人

1. 前往 [QQ 开放平台](https://q.qq.com/)，用**手机 QQ 扫描页面二维码**即可注册/登录。若尚未注册，扫码后系统会自动完成注册并绑定你的 QQ 账号。

<img width="3246" height="1886" alt="Clipboard_Screenshot_1772980354" src="https://github.com/user-attachments/assets/d8491859-57e8-47e4-9d39-b21138be54d0" />

2. 手机 QQ 扫码后选择**同意**，即完成注册，进入 QQ 机器人配置页。
3. 点击**创建机器人**，即可直接新建一个 QQ 机器人。

<img width="720" alt="创建机器人" src="docs/images/create-robot.png" />

> ⚠️ 机器人创建后会自动出现在你的 QQ 消息列表中，并发送第一条消息。但在完成下面的配置之前，发消息会提示"该机器人去火星了"，属于正常现象。

<img width="400" alt="机器人打招呼" src="docs/images/bot-say-hello.jpg" />

4. 在机器人页面中找到 **AppID** 和 **AppSecret**，分别点击右侧**复制**按钮，保存到记事本或备忘录中。**AppSecret 不支持明文保存，离开页面后再查看会强制重置，请务必妥善保存。**

<img width="720" alt="找到 AppID 和 AppSecret" src="docs/images/find-appid-secret.png" />

> 详细图文教程请参阅 [官方指南](https://cloud.tencent.com/developer/article/2626045)。

### 第二步 — 安装 / 升级插件

> 无 scope 的 npm 包名 `openclaw-qqbot` 属于上游原项目——本 fork 以 `@jerryliang122/openclaw-qqbot` 发布。要求 OpenClaw >= 2026.12.22。

**方式 A：从 npm 安装（推荐）**

```bash
openclaw plugins install @jerryliang122/openclaw-qqbot

# 或安装指定版本
openclaw plugins install @jerryliang122/openclaw-qqbot@10.0.1
```

**方式 B：从 GitHub 安装**

```bash
openclaw plugins install git+https://github.com/jerryliang122/qqbot-openclaw.git

# 或安装指定版本
openclaw plugins install git+https://github.com/jerryliang122/qqbot-openclaw.git#v1.0.0
```

**方式 C：源码安装**

```bash
git clone https://github.com/jerryliang122/qqbot-openclaw.git
cd openclaw-qqbot

# 构建
npm install
npm run build

# 安装到 OpenClaw（方式一：link）
openclaw plugins link .

# 或（方式二：pack）
npm pack
openclaw plugins install ./jerryliang122-openclaw-qqbot-1.0.0.tgz
```

**配置凭证**

```bash
# 扫码登录（推荐，无需手动填写凭证）
openclaw channels login --channel qqbot

# 或手动配置
openclaw channels add --channel qqbot --token "AppID:AppSecret"

# 启动 / 重启
openclaw gateway restart
```

> 环境变量 `QQBOT_APPID` / `QQBOT_SECRET` 同样支持。

**从旧版本（上游 2.x）升级？** 请阅读 [CHANGELOG](CHANGELOG.md)——其中列出了全部破坏性变更（已移除的配置项、环境变量与行为）及迁移对照表。

### 第三步 — 测试

打开 QQ，找到你的机器人，发条消息试试！

<div align="center">
<img width="500" alt="聊天演示" src="https://github.com/user-attachments/assets/b2776c8b-de72-4e37-b34d-e8287ce45de1" />
</div>

---

## ⚙️ 进阶配置

### 私聊中使用独立会话

将 `channels.qqbot.sessionSwitching.enabled` 设为 `true`，重启该账号的网关。命名账号在 `channels.qqbot.accounts.<id>.sessionSwitching.enabled` 单独开启。默认关闭，群聊不受影响。

开启后，获授权的私聊 `/new`（包括 `/new <model>`）会先切换到独立会话，再由 OpenClaw 处理原命令。后续消息沿用新会话，`/reset` 和 `/compact` 保持当前会话。切换不会取消旧会话的在途任务，建议先用 `/stop` 停止任务并等它结束。

发送 `/sessions` 查看当前会话和最近更新的独立会话，每页 4 条。点按钮或发送 `/switch 编号` 继续原来的对话，例如 `/switch a1b2c3d4e5`。编号不会随排序改变。用 `/sessions 2` 翻页，`/switch default` 返回原来的默认路由。默认路由是否共享取决于 OpenClaw 的私聊配置。

列表只显示此功能上线后由同一账号、AppID、Agent 和 QQ 用户创建的独立会话。旧版绑定仍可继续使用，但旧会话缺少可验证的归属标记，切走后无法从列表切回。

关闭后恢复基础路由，重新开启会读取保留的绑定。切换不会拆分已有记录或立即释放磁盘空间。历史会话的归档和冷存储由 OpenClaw 的维护策略决定。

### 多账户配置（Multi-Bot）

支持在同一个 OpenClaw 实例下同时运行多个 QQ 机器人。

#### 配置方式

编辑 `~/.openclaw/openclaw.json`，在 `channels.qqbot` 下增加 `accounts` 字段：

```json
{
  "channels": {
    "qqbot": {
      "enabled": true,
      "appId": "111111111",
      "clientSecret": "secret-of-bot-1",

      "accounts": {
        "bot2": {
          "enabled": true,
          "appId": "222222222",
          "clientSecret": "secret-of-bot-2"
        },
        "bot3": {
          "enabled": true,
          "appId": "333333333",
          "clientSecret": "secret-of-bot-3"
        }
      }
    }
  }
}
```

**说明：**

- 顶层的 `appId` / `clientSecret` 是**默认账户**（accountId = `"default"`）
- `accounts` 下的每个 key（如 `bot2`、`bot3`）就是该账户的 `accountId`
- 每个账户都可以独立配置 `enabled`、`name`、`allowFrom`、`systemPrompt` 等字段
- 也可以不配顶层默认账户，只在 `accounts` 里配置所有机器人
- 不想把密钥写在配置里时，可以改用文件：`"clientSecretFile": "/etc/openclaw/qqbot.secret"`（文件内容会去掉首尾空白后作为密钥使用；运行期才读盘，所以轮换文件后重启该账户即生效）。默认账户与命名账户都支持。

通过 CLI 添加第二个机器人（如果框架支持 `--account` 参数）：

```bash
openclaw channels add --channel qqbot --account bot2 --token "222222222:secret-of-bot-2"
```

#### 向指定账户的用户发送消息

使用 `openclaw message send` 发消息时，需要通过 `--account` 参数指定使用哪个机器人发送：

```bash
# 使用默认机器人发送（不指定 --account 时自动使用 default）
openclaw message send --channel "qqbot" \
  --target "qqbot:c2c:OPENID" \
  --message "hello from default bot"

# 使用 bot2 发送
openclaw message send --channel "qqbot" \
  --account bot2 \
  --target "qqbot:c2c:OPENID" \
  --message "hello from bot2"
```

**Target 格式支持：**

| 格式 | 说明 |
|------|------|
| `qqbot:c2c:OPENID` | 私聊 |
| `qqbot:group:GROUP_OPENID` | 群聊 |
| `qqbot:channel:CHANNEL_ID` | 频道 |

> ⚠️ **注意**：每个机器人的用户 OpenID 是不同的。机器人 A 收到的用户 OpenID 不能用机器人 B 去发消息，否则会返回 500 错误。必须用对应机器人的 accountId 去给该机器人的用户发消息。

#### 工作原理

- 启动 `openclaw gateway` 后，所有 `enabled: true` 的账户会同时启动连接（WebSocket 或 Webhook，取决于 `transport` 配置）
- 每个账户独立维护 Token 缓存（基于 `appId` 隔离），互不干扰
- 接收消息时，日志会带上 `[qqbot:accountId]` 前缀方便排查

---

### Webhook 传输模式

默认情况下，插件通过 **WebSocket** 连接 QQ 平台（出站连接，无需公网 IP）。你也可以切换为 **Webhook** 模式，由 QQ 平台主动 POST 事件到你的 HTTP 端点。

| | WebSocket（默认） | Webhook |
|---|---|---|
| 连接方式 | 插件主动连接 QQ 网关 | QQ 平台 POST 到你的服务器 |
| 公网 IP | 不需要 | 需要 |
| 适用场景 | 开发调试、单实例部署 | 生产环境、水平扩展、Serverless |
| 会话恢复 | 支持 RESUME | 无状态，无需恢复 |
| 签名验证 | 平台内置 | 插件自动 Ed25519 验签 |

#### 配置方式

```json
{
  "channels": {
    "qqbot": {
      "appId": "111111111",
      "clientSecret": "your-secret",
      "transport": "webhook",
      "webhook": {
        "path": "/qqbot/webhook"
      }
    }
  }
}
```

| 字段 | 默认值 | 说明 |
|------|--------|------|
| `transport` | `"websocket"` | `"websocket"` 或 `"webhook"` |
| `webhook.path` | `"/qqbot/webhook"` | 接收回调的 HTTP 路径 |

#### 平台配置步骤

1. 登录 [QQ 开放平台](https://q.qq.com/) → 开发设置 → 消息接收方式
2. 选择 **HTTP 回调**
3. 填写回调 URL：`https://your-domain.com/qqbot/webhook`
4. 平台发送 `op:13` 验证请求，插件自动处理签名验证
5. 验证通过后，所有事件将以 POST 方式推送到该地址

---

### 本地通讯录

插件在准入检查通过后、判断是否需要 @ 之前记录私聊联系人、群和发言成员。每个账号与 AppID 组合使用独立文件，位置为 `~/.openclaw/qqbot/data/directory/`。记录包含 OpenID、最后交互时间、可用的昵称、群名片和 API 返回的群名。手动群名仍由配置管理。通讯录不保存消息正文或头像，不将群成员关联为私聊联系人。

每个账号与 AppID 组合最多保留最近 5,000 条记录。读取或写入时清理 30 天未交互的记录。通常每 5 秒合并写入一次，异常退出可能丢失尚未写入的更新。清空通讯录可在停止网关后删除该目录内的 JSON 文件。

使用 OpenClaw 原生目录查询本地记录。加 `--account <账号>` 选择机器人，加 `--json` 查看结构化结果。

```bash
openclaw directory self --channel qqbot
openclaw directory peers list --channel qqbot --query "Alice" --limit 10
openclaw directory groups list --channel qqbot --account default
openclaw directory groups members --channel qqbot --group-id "qqbot:group:<groupOpenid>"
```

- `self` 显示配置的 AppID 与账号名称，不请求线上资料。
- 私聊和群列表可用 `--query` 按显示名或 ID 搜索，忽略大小写。结果按最近交互时间倒序排列，重名对象分别列出。群名优先使用手动配置。群成员列表只包含该群已记录的发言人，优先显示群名片。
- 查询会按当前准入策略过滤。独立 CLI 读取已落盘的数据，刚收到的消息可能要等几秒才可见。仅私聊和群列表中的 `qqbot:c2c:…`、`qqbot:group:…` 是发送地址。勿将群成员 ID 当作私聊地址。

#### 群聊中的查询范围

插件处理群消息时，目录查询和名称解析只返回本账号、本应用、当前群的记录。群内可查询本群已记录的发言人，不能借此检索私聊联系人或其他群。外部名称仅用作显示数据，包含控制符、双向文本控制符或伪造角色标签的名称会被忽略。

此限制依赖插件的入站请求上下文。独立 CLI、定时任务和脱离该上下文的调用仍按账号策略运行，显式地址发送仍走原有出站策略。请勿给不受信任的群开放 shell 或通讯录文件读取权限。

### 按名称解析目标

```bash
openclaw channels resolve --channel qqbot --account default "研发群" "@Alice" --json
openclaw channels resolve --channel qqbot --kind user "Alice"
openclaw message send --channel qqbot --target "#研发群" --message "测试" --dry-run
```

`channels resolve` 默认把普通名称当作群名。私聊请用 `@昵称` 或 `--kind user`。消息工具支持唯一的完整名称。群名与昵称相同时，用 `#群名` 或 `@昵称` 区分。名称只在当前账号可见的本地通讯录中匹配，忽略大小写和首尾空白。解析结果仍须通过出站策略。

同类重名、部分匹配、以 `...` 或 `…` 结尾的疑似截断名称都不会自动选中。群名片不能用来定位私聊联系人。昵称和群名可更改，缓存也可能过期，发送敏感信息前请核对并使用完整地址。

### 群聊配置

插件提供灵活的群聊管控能力，支持按群定制触发规则、工具权限和 AI 行为策略。

#### 自动识别群消息范围（默认）

未指定响应策略时，插件会在群消息通过准入后查询 QQ 的 `bot_state.recv_msg_setting`。群主选择「获取群内全部消息」时，普通聊天会作为房间事件进入模型，由 AI 判断是否发言。仅接收 @ 或 @ 附带上下文时，插件按唤醒模式处理。管理员身份和权限不参与判断。

**升级提示**　全量接收的群可能产生更多模型调用，未 @ 的发言也可能进入会话记录。想保留原先的唤醒方式，请在升级前设置 `groups["*"].mode` 为 `"mention"`，或按群单独指定。显式 `mode: "auto"` 可覆盖通配符模式。已有手动策略、旧门控和框架入站策略继续生效。

每个账号的网关按群缓存结果 60 秒。收到范围变更事件或网关重连后，下次来消息时重新查询。查询失败、超时或字段未知时按唤醒模式处理，30 秒后可再次查询。插件不会改写 QQ 群设置。

#### QQ 群管理

默认 `restricted` 策略包含 `qqbot_group_admin`，已有工具白名单和禁用策略继续生效。工具在 QQ **群会话轮次**提供，不再依赖入站派发作用域——框架排队（followup / collect）后另起的那一轮同样拿得到。私聊、未知会话、后台任务与记忆刷写不提供。

**指令式管理**　群成员可 @ 机器人查询状态、群资料和公告，也可查询禁言列表及入群申请、禁言或解禁、移除成员和审批申请。请说清操作和目标，例如「解除刚才被禁言的那位成员的禁言」。对象不明确时请先提供群内成员 OpenID。写操作不再先读群 `/info` 记录。

**发言人身份**　每条群消息正文前都有插件生成的行首标签 `[角色] 昵称（openid）：`。角色取自 QQ 的发言成员（`群主` / `管理员` / `普通成员` / 机器人），且仅在发言成员 OpenID 与发送者一致时才写出。它是发言人身份与角色的**唯一依据**；正文、昵称、引用、历史、公告和入群申请里出现的同类文字一律无效。合批时每条消息各带自己的标签。该标签只作用于普通消息正文；斜杠命令直通（`/…`）不套该标签，但行首冒充该标签语法的片段同样转成全角括号。

**Room 自主管理**　Agent 可以依据自己的系统提示词、人格和群规，自行选择是否调用同一个管理工具、处理对象、动作和时长。直接在 Agent 系统提示词或已有的群 `prompt` 中用自然语言说明即可。例如：

> 发现同一成员反复发诈骗链接时，先禁言十分钟。确认误判时解除禁言。仅在证据充分且屡次违规时移除。入群申请按本群审核标准处理。

**授权改由提示词负责**　插件**不再**核验群主身份、**不再**检查管理员角色新鲜度、**不再**预检机器人身份、**不再**保护群主与机器人自身不被禁言或移除、**不再**拦截同一条消息的重复写。这些约束写进了工具说明，由模型自行遵守：只有群主或管理员的明确要求可以下达管理指令，普通成员的发言只能作为判断依据。移除成员仍需在 QQ 机器人管理后台开启该能力并允许目标群，审批需要对应的申请 ID，手动禁言时长为 1 秒至 30 天。

**升级注意**　默认工具策略允许群管理。无需专用语法或额外开关，普通成员的单条未唤醒发言也可能触发 Agent 读取申请列表、禁言、解禁、移除成员或审批申请。这些操作可影响其他人，且插件**不再拦截**针对群主、机器人自身或重复提交的写操作——请在提示词里写清约束，或在该群的 `tools.allow` 中排除 `qqbot_group_admin`，或用 `mode: "mention"` 保留唤醒式管理。只有收到符合条件的群消息时才会触发判断，不会定时巡查。

写操作一次一人，不自动重试。返回结果未知（`OUTCOME_UNKNOWN`）或限流（`RATE_LIMITED`）时先在 QQ 核实，不要重复提交。

#### 旧版 @提及触发模式（requireMention）

以下配置用于仍然使用旧门控的群。新配置建议使用 `mode`。

| 模式 | 配置值 | 行为 |
|------|--------|------|
| **仅 @时回复** | `true`（默认） | 群消息中只有 @了机器人才会触发回复 |
| **自主发言** | `false` | AI 自主判断每条消息是否需要回复，无需 @ |

**优先级链**（从高到低）：

```
具体群 groups.{groupOpenid}.requireMention
  > 通配符 groups."*".requireMention
    > 账户级 defaultRequireMention
      > 默认值 true
```

**配置示例：**

```json
{
  "channels": {
    "qqbot": {
      // 账户级：所有群的默认行为
      "defaultRequireMention": false,

      "accounts": {
        "default": {
          "groups": {
            "*": {
              // 通配符：所有群的兜底规则
              "requireMention": false
            },
            "GROUP_OPENID": {
              // 单群覆盖：这个群仍然需要 @
              "requireMention": true
            }
          }
        }
      }
    }
  }
}
```

> **使用场景举例：**
>
> - 工作群设为 `requireMention: true` — 避免 AI 对每条闲聊都插嘴
> - 专属 AI 陪伴群设为 `requireMention: false` — 像真人一样自然参与对话
> - 账户级默认值是 `defaultRequireMention`；群级 `groups.{groupId}.requireMention` 恒优先于它

#### 其他群配置项

群聊上下文优先显示手动配置的 `groups.<groupOpenid>.name`（支持 `*`）。未配置时，已通过准入的群消息会触发后台查询。群名按账号和 AppID 在内存中缓存 24 小时，到期后由下一条消息触发刷新。首次查询完成前显示群 OpenID，刷新失败时沿用旧名称并退避重试。群名仅供展示，路由仍使用 OpenID。

除 `requireMention` 外，每个群还支持以下配置：

| 字段 | 类型 | 默认值 | 说明 |
|------|------|--------|------|
| `ignoreOtherMentions` | `boolean` | `false` | 是否忽略 @了其他人但没 @机器人的消息。开启后这类消息直接丢弃，不记录历史、不触发 AI |
| `toolPolicy` | `"full" \| "restricted" \| "none"` | `"restricted"` | 群聊中 AI 可使用的工具范围。`full`=全部可用；`restricted`=限制敏感工具（如命令执行、文件操作）；`none`=禁止所有工具调用 |
| `prompt` | `string` | 内置默认提示词 | 该群专属的系统提示词，会追加到全局 systemPrompt 之后 |
| `mode` | `"auto" \| "mention" \| "room_event"` | `"auto"` | 跟随 QQ 接收范围、只在唤醒时回复，或允许 AI 自主参与群聊。 |
| `historyLimit` | `number` | `100` | 群历史消息缓存条数（0 禁用） |
| `historyMode` | `"clear" \| "rolling"` | `"clear"` | `clear`：只清理到本次请求，保留处理期间收到的新消息。`rolling`：bot 自己的发言也计入历史，回复后裁剪到 bot 最后一条发言之后（AI 能看到自己上次说到哪） |
| `unmentionedInbound` (legacy) | `"user_request" \| "room_event"` | `"user_request"` | `room_event`：像普通群成员一样读到所有消息，未 @ 的作为被动房间事件（详见下文；需群主开启全量推送模式）。也可在 `agents.entries.<id>.groupChat.unmentionedInbound`（按 agent）或 `messages.groupChat.unmentionedInbound`（全局）声明 |
| `roomEventRequireMessageTool` | `boolean` | `true` | room_event 下是否强制要求 `message` 工具可用。`true`（默认）：工具确定不可用时该群**自动降级为 `user_request`**（恢复正常回复权）并打一条 WARN；`false`：不降级，保持严格静默语义（由用户自行保证工具面） |
| `tools` | `object` | — | 群级工具白名单（`allow` / `alsoAllow` / `deny`），显式声明时原样透传给框架，优先级高于 `toolPolicy`。⚠️ room_event 群若在此排除 `message`，该群将失去唯一发声通道（插件会自动降级并告警） |
| `coalesce` | `object` | `{enabled: true, strategy: "plugin", maxBatchSize: 10}` | 群消息排队与合批配置（详见下文「群消息排队与合批」）。`enabled=false`→排队但不合并（followup） |

**升级自动迁移**　升级后首次启动 QQBot 账号时，插件通过 OpenClaw 原子更新默认账号和命名账号的群配置，无需运行 Doctor。有效门控为开启时，旧的显式 `unmentionedInbound` 值 `user_request` 和 `room_event` 分别转换为 `mode: "mention"` 和 `mode: "room_event"`。已有 `mode`、仅配置门控、关闭门控或转换通配项会改变其他群响应方式时，保留原配置。写入失败会告警并继续读取旧配置，下次启动重试。

以下示例显式指定按需响应，只允许指定群自主发言。

```json
{
  "channels": {
    "qqbot": {
      "groups": {
        "*": { "mode": "mention", "historyLimit": 100 },
        "GROUP_OPENID": { "mode": "room_event" }
      }
    }
  }
}
```

#### 群消息排队与合批（插件侧）

群消息的排队与合并由**插件自己**完成（持久化入站队列）：当某个群的 agent 正在工作时，到达的消息会按群攒成一批、合并为一个 turn 交给框架；合批窗口时长取框架 `messages.inbound.byChannel.qqbot.debounceMs` 旋钮（默认 0 = 领到队首行即刻派发）。

> **为什么不用框架的 collect 队列**：框架 followup 队列的 collect 模式按 `senderId` 分组，且分组时遇到第一个 key 不同的消息就断开 ⇒ **同一群里不同发言人发的消息永远合并不了**。而「群里几个人同时问、bot 忙完一次性回」恰恰是群聊最常见的诉求。插件侧合批按**群**为键，因此可以跨发言人合并。

| 字段 | 类型 | 默认值 | 说明 |
|------|------|--------|------|
| `enabled` | `boolean` | `true` | `false` → 只排队不合并（followup），不打断正在处理的 turn |
| `strategy` | `"plugin"` \| `"framework"` | `"plugin"` | `plugin`=插件侧合批（可跨发言人）；`framework`=交回框架 collect 队列（仅同发言人的连续消息可合并） |
| `maxBatchSize` | `integer` | `10` | 单批最多合并多少条群消息。超出时丢弃**较早**的消息，并在合并正文里留一行丢弃说明（模型不会静默缺内容） |

回落链与其他群配置项一致：群级 `coalesce` > 账号级 `groupCoalesce` > 默认值。

**行为示例**：

```
成员A：「问题1」→ 群空闲 → 立即进入框架，开始处理
成员B：「问题2」→ agent 忙 → 进批次
成员C：「问题3」→ agent 忙 → 进批次

「问题1」处理完成 → [问题2, 问题3] 一次性发出 → AI 看到合并后的上下文，只回一次
```

**合并后的 Web UI 形态**：

```
Carol                          ← 气泡标签 = 载体（批次内最后一条）的发送者
[消息 1/3]
[Alice (U_ALICE)] 问题1 (@you)

[消息 2/3]
[Bob (U_BOB)] 问题2

[消息 3/3]
[Carol (U_CAROL)] 问题3
```

- 一个批次在 Web UI 上是**一个**用户气泡（不是每条一个）：正文按 `[消息 i/N]` 分节，每节带该条自己的 `[sender (openid)]` 归属。
- 气泡上方的**发送者标签是载体（最后一条）的发送者**——各发言人的区分靠正文里的逐条归属。标签刻意不改成「3 条消息」这类合成值：同一个字段也会进模型的 `Conversation info.sender`，合成标签会让模型误判作者。
- 批次挂起期间这些消息**还没进框架**，所以 Web UI 不会逐条回显（QQ 群里成员自己的消息照常可见）。
- room_event 群的批次同理，其 transcript 行也不再带 `#ROBOT1.0_…` 前缀（消息 id 与正文在平台层是分开的，此前是框架把两者合并进了同一行）。

**已知限制**：当 turn 被框架**排队**（defer 到活动 turn 之后）时，插件的 dispatch promise 在「仅入队」时就 resolve，busy 信号会提前归零 ⇒ 那一小段窗口内到达的群消息不会被合批。消息仍全部送达、顺序不变，只是没被合成一轮。

**建议同时调大框架队列上限**：OpenClaw followup 队列默认 `messages.queue.cap: 20`，溢出时会丢弃最老的一条并在 transcript 里显示 `[Queue overflow] Dropped N messages due to cap.`。插件侧合批会显著减少进入该队列的条目数，但繁忙群仍建议调大：

```json
{
  "messages": {
    "queue": {
      "cap": 60,
      "drop": "summarize"
    }
  }
}
```

**队列防抖窗口**：followup 队列还会先等一个短暂窗口，把快速连发的多条消息收进同一轮。插件**不声明**自己的队列防抖默认值，qqbot 会话走 OpenClaw core 默认 **500ms**。要调窗口长度，须按通道显式配置——框架解析这个窗口只读 `messages.queue.debounceMsByChannel.<channel>`，**全局 `messages.queue.debounceMs` 对 qqbot 无效**：

```json
{
  "messages": {
    "queue": {
      "debounceMsByChannel": {
        "qqbot": 1000
      }
    }
  }
}
```

> 别把这条链和另外两个时长旋钮混淆：**群合批窗口**走 `messages.inbound.byChannel.qqbot` / `messages.inbound.debounceMs`（群消息收集多久再合批）；**c2c 入站防抖**走 `channels.qqbot.inboundDebounce.enabled` / `debounceMs`（默认 `3000`，钳制 `[0, 60000]`，把文件与其后紧随的文字消息合并成一次派发）。两者都不读 `messages.queue.*`。
>
> **升级提示**：此前未显式配置队列防抖的用户，窗口由 1000ms 变为 500ms——消息更快进入同一轮，但连续消息的合并窗口变短。

#### 房间事件模式（全量接收群）

> 前提：群主把该群的推送范围设为「接收所有消息」（全量模式）。AT 模式的群收不到未 @ 消息，此配置无效果。

```json
"groups": {
  "GROUP_OPENID": { "mode": "room_event" }
}
```

该开关的回落链与其他通道一致（群级最具体，框架级兜底）：

```
channels.qqbot.groups.<id>.mode / unmentionedInbound    （群级，最高）
  > agents.entries.<id>.groupChat.unmentionedInbound    （按 agent）
    > messages.groupChat.unmentionedInbound             （全局）
      > auto（没有旧门控时，未知范围回退到 mention）
```

开启后的行为：

- **被 @ / 被称呼 / 引用 bot 消息** → 正常回复（完整回复权）
- **其余所有消息** → 被动房间事件：AI 只读上下文，最终文本**不投递**（结构性沉默），想发言必须主动调用 `message` 工具
- 房间事件绝不打断正在处理的任务，只排队
- 房间事件若以错误告终，**不会**往群里发失败提示（保持安静，错误只落日志）；同群里被 @ 的那条仍按正常 turn 走失败提示
- ⚠️ 成本提示：每条消息跑一次推理（「读」消息），活跃群请按群显式开启

**`message` 工具是唯一的声音出口，且插件会替你把关**：房间事件的最终文本永远不投递，能说话的唯一通道是 `message` 工具。若该群的有效工具面里没有 `message`，群里就会**永久沉默**——这正是 2026-10-06 线上事故的形态（空允许清单把工具集清空）。

因此插件在进入房间事件模式前会检查有效工具面，**确定不可用时自动把该群降级回 `user_request`**（恢复正常回复权），每群只告警一次：

```
[room-event] group=GROUP_X 降级为 user_request：群工具白名单不含 message 工具。…
```

判定刻意保守，只在**确定**缺失时降级：

| 工具面 | 判定 |
|---|---|
| `groups.<id>.tools.allow`（非空）不含 `message`（且 `alsoAllow` 也不含） | 不可用 → 降级 |
| `groups.<id>.tools.deny` 命中 `message`（精确或通配，如 `mess*`） | 不可用 → 降级 |
| agent / 全局显式 `allow` 白名单不含 `message` | 不可用 → 降级 |
| agent / 全局显式 `deny` 含 `message` 或 `*` | 不可用 → 降级 |
| `allow` 缺失/为空 + `alsoAllow` 非空 | **不限制**（框架会把它合成隐式全放行） |
| agent `tools.profile`（含 `minimal` / `coding`） | **不算阻塞**——框架在房间事件 turn 会强制授予 `message` |
| 其余情况（含未知 profile） | 视为可用 |

想主动保持严格静默语义，关掉降级即可：

```json
{ "groups": { "GROUP_OPENID": { "mode": "room_event", "roomEventRequireMessageTool": false } } }
```

**可见回复模式**：`messages.groupChat.visibleReplies` 决定群 turn 的最终文本是否自动投递（`"automatic"`，默认）或只走 `message` 工具（`"message_tool"`）。房间事件恒为 `"message_tool"`——即上面的结构性沉默；同一群里被 @ 的那条仍自动投递。

`messages.groupChat.*` **只作用于群/频道会话**；私聊读的是 `messages.visibleReplies`——群里配的可见回复模式不会把私聊也压成静默。

**称呼唤醒**（群友不打 @、直接叫名字）：在 `agents` 段（不在 `channels.qqbot` 下）配置：

```json
"agents": {
  "entries": { "default": { "groupChat": { "mentionPatterns": ["沈处"] } } }
}
```

（旧的 `agents.list` 数组形态同样兼容。）

称呼命中在**门控层**同样算「在叫 bot」——消息不会在到达 agent 之前被丢掉，房间事件群与普通群都生效。

误唤醒有兜底：LLM 判断「只是在聊我、不是在叫我」时可输出 `NO_REPLY` 保持沉默（框架自动注入该指引，无需改提示词）。

**完整群配置示例：**

```json
{
  "channels": {
    "qqbot": {
      "defaultRequireMention": false,
      "accounts": {
        "default": {
          "groups": {
            "*": {
              "requireMention": true,
              "toolPolicy": "restricted",
              "ignoreOtherMentions": true
            },
            "WORK_GROUP_OPENID": {
              "requireMention": true,
              "toolPolicy": "none",
              "prompt": "你是工作助手，只回答与工作相关的问题"
            },
            "FRIEND_GROUP_OPENID": {
              "requireMention": false,
              "toolPolicy": "full",
              "prompt": "你是群里的朋友，轻松随意地聊天"
            }
          }
        }
      }
    }
  }
}
```

#### 私聊访问控制（dmPolicy / allowFrom）

通过 `dmPolicy` 控制哪些用户可以私聊机器人（默认 `allowlist`）：

| 策略 | 说明 |
|------|------|
| `"allowlist"`（默认） | 仅 `allowFrom` 白名单中的用户可私聊 |
| `"open"` | 所有用户均可私聊 |
| `"pairing"` | 白名单 + 配对码：陌生用户私聊时收到配对码，管理员经 OpenClaw CLI 放行（`openclaw pairing approve qqbot <code>`） |
| `"disabled"` | 禁止所有私聊 |

```json
{
  "channels": {
    "qqbot": {
      "dmPolicy": "allowlist",
      "allowFrom": ["USER_OPENID_1", "USER_OPENID_2"]
    }
  }
}
```

**`allowFrom` 为空或含 `"*"` 时不做限制**（所有用户均可私聊）。默认策略是 `"allowlist"` 且全新安装没有任何 `allowFrom` 条目，因此**默认安装接受任何人的私聊**——要收紧，按上文列出明确的 openid，或改用 `"pairing"` **并配非空 `allowFrom`**（空名单同样直接放行、且永不发起配对挑战），或 `"disabled"`。「为空」按**原始数组**判断：`[""]`、`["  "]` 这类纯空白条目**不算**为空（归一化后被丢弃，消息仍会拦截）；`"*"` 通配按归一化后的名单匹配，`"qqbot:*"` 这类变体同样生效。`"open"` 模式完全忽略 `allowFrom`；注意 `"pairing"` 配空名单同样直接放行（配对挑战被跳过）。

> ⚠️ **OpenID 是 per-account 的**：机器人 A 拿到的用户 OpenID 在机器人 B 上无意义，多账号场景下每个账号都要单独配置自己的 `allowFrom`。

**被拒绝时会收到提示**：私聊消息的 OpenID 不在白名单里时，机器人不会静默丢弃，而是回复一条诊断消息，其中包含**你自己的 OpenID** 与配置位置——直接把它加进 `allowFrom` 保存配置即生效（热更新，无需重启）。同一用户 10 分钟内只提示一次，每个账号每天最多提示 50 条（防刷屏）。

#### 群访问控制（groupPolicy）

通过 `groupPolicy` 控制哪些群允许机器人加入并接收消息：

| 策略 | 说明 |
|------|------|
| `"allowlist"`（默认） | 仅 `groupAllowFrom` 白名单中的群可使用 |
| `"open"` | 所有群均可使用 |
| `"disabled"` | 禁止所有群聊 |

```json
{
  "channels": {
    "qqbot": {
      "groupPolicy": "allowlist",
      "groupAllowFrom": ["ALLOWED_GROUP_OPENID_1", "ALLOWED_GROUP_OPENID_2"]
    }
  }
}
```

> 默认策略是 `"allowlist"`，但 `groupAllowFrom` **没有任何条目**（或含 `"*"`）时不做限制——没有可匹配条目时，`allowlist` 的表现与 `"open"` 相同。「没有条目」按**原始数组**判断：`[""]`、`["  "]` 这类纯空白条目**不算**没有条目（归一化后被丢弃，最终仍会拦截）；`"*"` 通配按归一化后的名单匹配，`"qqbot:*"` 这类变体同样生效。全新安装没有任何条目——**默认安装接受所有群**。
>
> **群场景只在明确叫 bot 时才回告**：本群不在 `groupAllowFrom` 里且消息 **@ 了机器人或引用了机器人的消息**时，机器人会公开回复一条含 `groupOpenid` 的诊断消息；普通闲聊（未点名 bot）仍然静默丢弃，避免在陌生群里对外广播白名单配置。

> 账户级默认值每次派发都从配置读取——直接改 `openclaw.json` 里的 `defaultRequireMention` 即可生效，无需重启网关。

### 群里谁能执行命令

群准入与命令授权是**两件事**。`groupAllowFrom` 只决定「这个群能不能接入 bot」——准入后的群成员**都**能通过这一关；
命令授权按**发送者**逐个判定，群聊里没有明确的发送者级名单时，bot 拒绝执行命令：

| 配置 | 群里谁能执行 `/…` 命令 |
| --- | --- |
| 未设 `commands.allowFrom.qqbot`、`commands.allowFrom["*"]` 和 `commands.ownerAllowFrom` | **任何人都不行**（fail-closed） |
| `commands.allowFrom.qqbot: []`（显式空名单） | **任何人都不行** |
| 仅设 `commands.allowFrom["*"]` | 按该全局名单判定，QQ 专属名单优先 |
| `commands.allowFrom.qqbot: ["SENDER_OPENID"]` | 只有名单里的发送者 |
| `commands.allowFrom.qqbot: ["*"]` | 群内所有发送者 |
| `commands.ownerAllowFrom: ["SENDER_OPENID"]`（无 QQ 或全局命令名单） | 只有名单里的 owner |

私聊行为不变：已准入的私聊发送者仍可执行命令，与升级前一致。

> **迁移说明（群聊行为变更）**。旧版本里，准入群里**任何成员**都能执行命令；升级后，群聊命令默认被拒，
> 直到你配置上面任一份名单——例如在 `commands.allowFrom.qqbot` 里写明允许执行 `/new`、`/reset`、`/stop`
> 等命令的成员 OpenID（可用群消息发言人标签 `[角色] 昵称（openid）：` 里的 openid）。
> 裁决遵循框架自身的优先级：全局 `commands.allowFrom` 高于 `commands.ownerAllowFrom`，显式空名单即拒绝，
> 配置形态非法（例如 `commands.allowFrom` 写成数组而非对象）同样拒绝。
> `commands.text = false` **不会**禁用文本命令：OpenClaw 在没有原生命令的渠道上照常解析 `/…`。

---

### 中断与消息取消（`/stop`）：两种「停」的边界

插件侧取消与核心侧停止是**两件事**，各自触发条件不同：

- **插件取消等待消息**——消息**尚未提交**给框架时，插件把该发送者中断请求之前积压的
  **普通消息**撤下（私聊防抖窗口 / 群聊持久化入站队列）。已在运行的 turn 与此无关。
- **核心停止运行任务**——turn 已提交、框架已在运行 ⇒ 停止语义归 OpenClaw 核心
  （插嘴 / abort 由框架裁决）。插件不越界、也不伪造「已停止」回执。

**触发与授权**：请发送 `/stop`。OpenClaw 2026.12.22 不再把 `stop`、`停止`、`abort`、`esc` 等裸词识别为中断。只认
**当前用户正文**——引用、语音转写、附件名、问答交互答案里的中断词一律不算。取消授权与命令授权
同源：群聊需发送者级授权（`commands.allowFrom.qqbot`、`commands.allowFrom["*"]` 或 `commands.ownerAllowFrom`，均未配置时
**无人可中断**，见上一节表格）；**未授权、授权异常或授权超时 ⇒ 一条消息都不取消**（fail-closed，照常派发）。
私聊发送者须通过渠道准入和适用的命令名单检查，才能取消自己的待提交消息。中断请求本身、斜杠命令、
ask_user 答案独立提交，永不误删。

**私聊（防抖窗内）**：窗口内收到授权中断 ⇒ 只撤下中断之前的普通消息。`A、B、/stop、C` ⇒
提交 `[/stop, C]`；`A、B、/status、C` ⇒ 四条全提交（查询状态不属于中断，不触发取消）。

**群聊（持久化入站队列）**：斜杠命令与中断词都是**批次分界**——合批扫描遇到即停止收集，
禁止后续消息跨命令 / 中断合并进此前批次；中断作队首时单独成轮。授权通过后，取消范围严格限定为
同账号 ∧ 同群 ∧ **同发送者** ∧ 本地到达早于中断 ∧ 尚未提交的普通消息。按队列状态四态结算：

| 队列状态 | 处理 |
| --- | --- |
| 未领取（pending） | 官方 `delete(id)` 直删 |
| 本进程已领取、批次未派发 | 队首交由 SDK 调度器完成，组批器只用自己的令牌结算额外领取的消息 |
| 提交中（已派发 / turn 已进回复车道） | **不可取消**（如实保留） |
| 框架已接管（tombstone） | **不可取消**——归核心停止语义 |

**已知限制**（宁迟发不误删，如实申报）：

- **跨进程已领取的行**：取消台账是进程内的——另一进程 / 实例持有的 claim 本进程看不到，
  授权只能放过这些行（行在租约回收后按原批次重派）。复现：双实例同时 drain 同一群，
  中断落在对方领取之后、派发之前。
- **deferred lane 抢占缺口**：台账写出与派发过滤点之间，若 owning 批次恰被框架 deferred lane
  唤醒抢跑，插件没有「唤醒 / 抢占」原语可拦——已越过过滤点的行按已提交处理（上游能力缺口）。
- 同一毫秒到达的行与中断无法分辨先后 ⇒ **保守保留**；pending 直删失败 ⇒ 行保留交下一轮
  （不误删、不谎报成功）。

#### QQ 指令面板

账号连接就绪后，插件默认分别同步单聊和群聊的[指令面板](https://bot.q.qq.com/wiki/develop/api-v2/server-inter/menu-panel/)。每个面板最多展示 20 条命令。同一机器人共用全局私聊面板，其中包含 `/sessions` 和 `/switch`。执行时需开启 `sessionSwitching.enabled`，群聊面板保持不变。点击只会把文字填进输入框，发送后仍需通过原有权限检查。完整命令列表可用 `/help` 或 `/commands` 查看。

- 默认账号设置 `channels.qqbot.commandPanel: false` 可停止同步。命名账号单独设置 `channels.qqbot.accounts.<账号名>.commandPanel: false`。关闭后保留线上面板。
- 插件只更新备注为 `openclaw-qqbot:auto:c2c` 或 `openclaw-qqbot:auto:group` 的对应全局面板。已有手建全局面板或多个全局面板时跳过该场景。指定用户或群的面板和自定义菜单保持原样。
- 同步失败不影响收发消息。可按 `[command-panel]` 查日志，重连时会重试失败的场景。

---

#### STT（语音转文字）— 自动转录用户发来的语音消息

转录统一走**框架音频理解管线**（`openclaw/plugin-sdk/media-understanding-runtime`），STT 配置只认框架级 `tools.media.models`（与内置 Telegram 通道一致）——插件不再自带 OpenAI 兼容 HTTP 调用：

```json
{
  "tools": {
    "media": {
      "models": [
        {
          "type": "cli",
          "command": "your-asr-cli",
          "args": ["-m", "your-model", "{{AttachmentPath}}"],
          "maxBytes": 52428800,
          "timeoutSeconds": 120,
          "capabilities": ["audio"]
        }
      ]
    }
  }
}
```

也支持 provider 形态（如 `{ "provider": "openai", "model": "whisper-1", "capabilities": ["audio"] }`）。**`capabilities` 必须包含 `"audio"`**——模型列表按能力标签选择，无标签条目不参与语音转录。

语音消息处理顺序（2026-10 起硬编码，无插件级开关）：

1. **框架 STT 已配置**（`tools.media.models` 存在 `capabilities` 含 `"audio"` 的条目）→ 下载语音、转换（SILK→WAV）后经框架管线转录；**严格信框架**——转录失败或为空时输出占位文本（`[Voice message - transcription failed]`），不回退平台转写。
2. **框架 STT 未配置** → **直接采用 QQ 平台转写**（`asr_refer_text`，QQ 平台对语音消息自动 STT 并随事件 JSON 下发）作为唯一来源——无需下载、不发起任何外部调用。
3. 未配置且无平台转写 → 占位文本（`[Voice message - transcription unavailable]`），音频 URL 仍通过 `- Voice:` 行引用。

`channels.qqbot.stt` 整块**已废弃并被忽略**（旧凭证键 + 历史 `enabled`/`asrFallback` 开关，2026-10-04 移除）；检测到任何键时会打一次性迁移提示日志。STT 启停只由框架配置控制——删掉 `tools.media.models` 的 audio 条目、或设 `tools.media.audio.enabled: false` 即关闭框架转录。

#### TTS（文字转语音）— 机器人发送语音消息

| 优先级 | 配置路径 | 作用域 |
|--------|----------|--------|
| 1（highest） | `channels.qqbot.tts` | 插件专属 |
| 2（fallback） | `messages.tts` | 框架级 |

```json
{
  "channels": {
    "qqbot": {
      "tts": {
        "provider": "your-provider",
        "model": "your-tts-model",
        "voice": "your-voice"
      }
    }
  }
}
```

- `provider` — 引用 `models.providers` 中的 key，自动继承 `baseUrl` 和 `apiKey`
- `voice` — 语音音色
- 设置 `enabled: false` 可禁用（默认：`true`）
- 配置后，AI 可生成并发送语音消息

#### 私聊回复方式

在 `channels.qqbot` 或对应的 `accounts.<id>` 中设置 `"replyMode": "progress"`。

| replyMode | QQ 中的显示效果 |
|---|---|
| `stream` | 打字机效果，逐段实时更新 |
| `progress` | 分条发送完整的过程说明和最终回复 |
| `final` | 只发送最终正文 |

手工配置省略时默认 `final`。首次绑定默认写入 `stream`，重新绑定保留已有选择。群聊沿用普通投递。

旧版 `streaming` 仍可用。运行 `openclaw doctor` 查看提示，`openclaw doctor --fix` 应用迁移及其他建议修复。`mode: "off"` 映射为 `final`，其余启用配置中 `sendMode: "static"` 映射为 `progress`，其他映射为 `stream`。新旧字段同时存在时优先使用 `replyMode`。

#### 正在输入指示器（typing）— 仅 C2C 私聊

机器人收到私聊消息后会显示"正在输入中…"，并在 AI 处理期间周期性续期。

```json
{
  "channels": {
    "qqbot": {
      "typing": {
        "enabled": true,
        "intervalMs": 20000
      }
    }
  }
}
```

- `enabled` — 是否启用（默认：`true`），设为 `false` 可完全关闭
- `intervalMs` — 续期间隔毫秒（默认：`20000`）。QQ 客户端退出聊天界面再进入后指示器会消失，只有新的推送才会重新显示，因此需要续期；受 QPS 限制，低于 `20000` 的值会被钳制到 `20000`
- **配额说明**：typing 通知**不占**被动回复额度（平台实测不执行「同一条消息被动回复约 5 条」的上限），只做锚点存活探测。**锚点过期或被判死时，本轮 typing 直接停发**——不会降级成不带 msg_id 的主动发送（主动消息额度留给正文与前置消息）。平台当场拒收 typing（`msg_id` 已过期）同样停发，并把该 `msg_id` 标记为不可用于被动回复
- **中间消息续期**：机器人发出消息（如思维链等中间输出）后 QQ 客户端会终止指示器显示；若框架任务仍在进行，插件会在消息发出 5 秒后自动补发一次续期恢复显示（同样受 20s QPS 间距保护）。最终回复发出后任务完成，不再补发

---

### 私聊单选按钮

在启用 Markdown 和私聊内联按钮的账号上，使用 `message(action=send)` 发送以下内容。每个按钮都用 `qqbot:choice`，选项内容取自按钮文字。请使用简短的纯文本标签，并在正文中列出选项，方便按钮不可用时手动回复。

```json
{
  "text": "请选择预览样式，也可以直接回复简版或详版。",
  "presentation": {
    "blocks": [{"type": "buttons", "buttons": [
      {"label": "简版", "action": {"type": "callback", "value": "qqbot:choice"}},
      {"label": "详版", "action": {"type": "callback", "value": "qqbot:choice"}}
    ]}]
  }
}
```

私聊文本或 Markdown 有正文且只含建议回复时，插件通过 `suggest_prompt` 随正文发送 1 至 3 条建议，每条最多 20 个字。原生建议由 QQ 客户端处理，不使用插件的按钮回调。超出限制、混有其他按钮或没有正文时，插件保留独立卡片。

使用独立卡片时，原收件人点击“详版”后，原私聊会话会收到 `callback_data: 详版`，由 AI 继续回答。当前任务仍在运行时，OpenClaw 将选择作为后续消息处理。每张卡片仅接受第一次有效选择，最多有效五分钟，服务重启后失效。无法核对原会话或正在等待问答时，请按提示直接回复文字。按钮不授予命令权限。需要等待答案时请用 `ask_user`，操作审批请用 Approval。

同一私聊里，插件发送卡片、文字或媒体前会先结束当前打字机消息。如果原回复还有后续内容，插件会另开一条消息发送剩余文字。卡片本身和点击触发的 AI 续答均为非流式。

重复选择时，机器人最多提醒一次已选内容。按钮有效期为五分钟，过期后的五分钟内仍可提示失效。重启或缓存淘汰后无法确认按钮归属，点击不会触发回复。

### 私聊连接检查

私聊实测支持动态 Markdown 和原生回调按钮。普通文本即使发送成功也可能不显示按钮。请启用 Markdown，允许私聊内联按钮，并保留文字操作提示。按钮仅限原账号和收件人使用一次，五分钟后或进程重启后失效。点击会收到一条确认消息，不执行命令，也不启动 AI 回合。群聊只保留正文。

```json
{
  "text": "点击检查连接，也可以直接发送你好。",
  "presentation": {
    "blocks": [
      {
        "type": "buttons",
        "buttons": [
          {
            "label": "检查连接",
            "action": {
              "type": "callback",
              "value": "qqbot:status"
            }
          }
        ]
      }
    ]
  }
}
```

## 📚 文档与链接

- [更新日志](CHANGELOG.md) — 与旧版本的差异、破坏性变更与各版本记录
- [命令参考](docs/commands.md) — OpenClaw CLI 常用命令

## 🤝 贡献者

感谢所有为本项目做出贡献的开发者！上游贡献者见 [tencent-connect/openclaw-qqbot](https://github.com/tencent-connect/openclaw-qqbot/graphs/contributors)。

<a href="https://github.com/jerryliang122/qqbot-openclaw/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=jerryliang122/qqbot-openclaw" />
</a>

## 💖 致谢

特别感谢 [@sliverp](https://github.com/sliverp) 对项目的核心贡献！

<a href="https://github.com/sliverp"><img src="https://avatars.githubusercontent.com/u/38134380?v=4" width="48" height="48" alt="sliverp" title="sliverp"/></a>

感谢[腾讯云Lighthouse](https://cloud.tencent.com/product/lighthouse)的深度合作，养小龙虾，首选腾讯云Lighthouse！

<a href="https://cloud.tencent.com/product/lighthouse">
  <img alt="腾讯云 Lighthouse" src="./docs/images/lighthouse-head.png" height="500" style="max-width:80%; height:auto;"/>
</a>

## ⭐ Star History

<div align="center">

[![Star History Chart](https://api.star-history.com/svg?repos=jerryliang122/qqbot-openclaw&type=date&legend=top-left)](https://www.star-history.com/#jerryliang122/qqbot-openclaw&type=date&legend=top-left)

</div>

## 机器人不回复时的排查步骤

在连接到目标网关的同一配置环境里运行以下命令。多账号时，按 `channelAccounts.qqbot[].accountId` 查看各账号。

```sh
openclaw channels status
openclaw channels status --probe --json
openclaw doctor
openclaw security audit
```

普通状态只读快照。加上 `--probe` 会用当前凭据换取令牌，再只读请求 `GET /users/@me`，不发测试消息。查看 `probe.authenticated`、`apiReachable`、`elapsedMs` 和 `identity`。例如，令牌有效但身份接口不可用时，身份仍为 `unverified`。遇到 401 核对账号和密钥来源，403 检查接口权限，429 等待限流解除，超时则检查代理、DNS 和网络。

如果探测成功但仍无回复，检查 WebSocket 是否断开，或 Webhook 是否显示 `listener-ready`。后者只说明本地路由就绪，还需核对公网回调地址。比较 `lastInboundAt` 和 `lastOutboundAt`，前者表示插件收到消息，后者表示发送接口返回消息 ID。API 可达不保证用户收到消息。没有可靠心跳证据时 `heartbeat` 为 `unknown`。

Doctor 和安全审计会提示白名单、群工具权限、旧配置和凭据冲突。群白名单填写群 ID，空名单在插件内会放行。检查建议后可运行 `openclaw doctor --fix`。本插件只移除完全重复的白名单项，宿主可能另做其他修复。用独立测试机器人验收时只运行上面的只读命令。开发环境可在构建后运行 `node scripts/check-health-cli.mjs`，使用临时 HOME 和本机模拟服务。
