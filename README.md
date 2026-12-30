<div align="center">

<img width="120" src="https://img.shields.io/badge/🤖-QQ_Bot-blue?style=for-the-badge" alt="QQ Bot" />

# QQ Bot Channel Plugin for OpenClaw

**Independently maintained fork — plugin-side group message batching, room-event ingestion for full-mode groups, and passive-first outbound delivery**

**Connect your AI assistant to QQ — private chat, group chat, and rich media, all in one plugin.**

### 🚀 Current Version: `v10.1.0`

> [v10.1.0 upgrade notes](CHANGELOG.md#1010---2026-12-30) · `ask_user` is now private-chat only — group chats no longer get the tool.

[![License](https://img.shields.io/badge/license-MIT-green)](./LICENSE)
[![QQ Bot](https://img.shields.io/badge/QQ_Bot-API_v2-red)](https://bot.q.qq.com/wiki/)
[![Platform](https://img.shields.io/badge/OpenClaw-%3E%3D2026.12.22-orange)](https://github.com/jerryliang122/qqbot-openclaw)
[![Node.js](https://img.shields.io/badge/Node.js->=18-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Fork](https://img.shields.io/badge/fork-enhanced-9cf)](https://github.com/jerryliang122/qqbot-openclaw)

<br/>

**[简体中文](README.zh.md) | English**

> This is an **independently maintained fork** with its own versioning (v1.x, decoupled from the upstream 2.x line). Upstream: [tencent-connect/openclaw-qqbot](https://github.com/tencent-connect/openclaw-qqbot).
>
> **Requirements**: OpenClaw `>= 2026.12.22` · Published to npm as [`@jerryliang122/openclaw-qqbot`](https://www.npmjs.com/package/@jerryliang122/openclaw-qqbot). See [CHANGELOG](CHANGELOG.md) for differences vs the old version and the upgrade guide.

Scan to join the QQ group chat

<img width="400" alt="QQ QR Code" src="./docs/images/developer-group.png" />

</div>

---

## ✨ Features

| Feature | Description |
|---------|-------------|
| 🔄 **Group Queueing** | Group messages dispatch immediately when the group is idle; while the agent is busy they are batched (across senders) and sent as one turn when it ends — active turns are never interrupted |
| 👁️ **Room Events** (opt-in) | In groups with full-message push mode, the bot can read every message like a normal member; un-@'d traffic arrives as passive room events (read-only — the AI speaks only via the proactive `message` tool) |
| 🔔 **Three Wake Modes** | @mention, name patterns (`mentionPatterns`, e.g. "沈处"), and quote-of-bot-message all trigger normal replies |
| 📤 **Passive-First Outbound** | Every send prefers passive reply (msg_id) to conserve the 1000/day proactive budget; quota-aware fallback never hard-fails |
| 🔒 **Multi-Scene** | C2C private chat, group chat (@mention / autonomous / room-event modes) |
| 👥 **Group Fine-Tuning** | Per-group @trigger rules, tool policies, custom prompts, history modes, queueing config, room-event policy |
| 🌐 **Dual Transport** | WebSocket (default) or Webhook (HTTP callback) — switch via config |
| 🖼️ **Rich Media** | Send & receive images, voice, video, and files |
| 🎙️ **Voice (STT/TTS)** | Speech-to-text transcription & text-to-speech replies |
| ⏰ **Scheduled Push** | Proactive message delivery via scheduled tasks |
| 🔗 **URL Support** | Direct URL sending in private chat (no restrictions) |
| 📋 **Progress Card** | The agent's `progress_card` checklist arrives in chat as snapshot messages (`📋 进度 1/4` + ✅/▸/▢ steps) — passive-only, quota-aware |
| ⌨️ **Typing Indicator** | "Bot is typing..." status shown in real-time |
| 📝 **Markdown** | Full Markdown formatting support |
| 💬 **Quoted Context** | Parses the original message a user is replying to and injects it into AI context, so the model always knows exactly which message is being referenced |
| 📦 **Large File Support** | Auto chunked upload for large files (parallel upload with retry), up to 100 MB |
| 🔐 **Command Execution Approval** | AI requests approval via Inline Keyboard buttons before executing commands — tap to allow or deny |

---

## 📸 Feature Showcase

> **Note:** This plugin serves as a **message channel** only — it relays messages between QQ and OpenClaw. Capabilities like image understanding, voice transcription, drawing, etc. depend on the **AI model** you configure and the **skills** installed in OpenClaw, not on this plugin itself.

### 💬 Quoted Message Context

When a user quotes a message in QQ, the plugin automatically parses the quoted message content and injects it into the AI context, so the model clearly knows "which message the user is replying to" and gives more accurate responses. Supports text and media messages (image/voice/video/file), and works across devices.

<img width="360" src="docs/images/ref-msg.png" alt="Quoted Message Context Demo" />

### 🎙️ Voice Messages (STT)

With STT configured, the plugin automatically transcribes voice messages to text before passing them to AI. The whole process is transparent to the user — sending voice feels as natural as sending text.

> **You**: *(send a voice message)* "What's the weather like tomorrow in Shenzhen?"
>
> **QQBot**: Tomorrow (March 7, Saturday) Shenzhen weather forecast 🌤️ ...

<img width="360" src="docs/images/voice-stt.jpg" alt="Voice STT Demo" />

### 📄 File Understanding

Send any file to the bot — novels, reports, spreadsheets — AI automatically recognizes the content and gives an intelligent reply.

> **You**: *(send a TXT file of "War and Peace")*
>
> **QQBot**: Got it! You uploaded the Chinese version of "War and Peace" by Leo Tolstoy. This appears to be the opening of Chapter 1...

<img width="360" src="docs/images/file-understand.jpg" alt="File Understanding Demo" />

### 🖼️ Image Understanding

If your main model supports vision (e.g. Tencent Hunyuan `hunyuan-vision`), AI can understand images too. This is a general multimodal capability, not plugin-specific.

> **You**: *(send an image)*
>
> **QQBot**: Haha, so cute! Is that a QQ penguin in a lobster costume? 🦞🐧 ...

<img width="360" src="docs/images/image-understand.jpg" alt="Image Understanding Demo" />

### 🎨 Image Sending

> **You**: Draw me a cat
>
> **QQBot**: Here you go! 🐱

AI can send images directly. Supports local paths and URLs. Formats: jpg/png/gif/webp/bmp.

<img width="360" src="docs/images/image-send.jpg" alt="Image Generation Demo" />

### 🔊 Voice Sending

> **You**: Tell me a joke in voice
>
> **QQBot**: *(sends a voice message)*

AI can send voice messages directly. Formats: mp3/wav/silk/ogg. No ffmpeg required.

<img width="360" src="docs/images/voice-send.jpg" alt="TTS Voice Demo" />

### ⏰ Scheduled Reminder (Proactive Message)

> **You**: Remind me to eat in 5 minutes
>
> **QQBot**: confirms the reminder first, then proactively sends a voice + text reminder when time is up

This capability depends on OpenClaw cron scheduling and proactive messaging. If no reminder arrives, a common reason is QQ-side interception of bot proactive messages.

<img width="360" src="docs/images/reminder.jpg" alt="Scheduled Reminder Demo" />

### 📎 File Sending

> **You**: Extract chapter 1 of War and Peace and send it as a file
>
> **QQBot**: *(sends a .txt file)*

AI can send files directly, in any format.

<img width="360" src="docs/images/file-send.jpg" alt="File Sending Demo" />

Large file transfer is supported: images up to 20MB, videos up to 30MB, attachments up to 100MB, with a daily transfer limit of 2GB.

<img width="360" src="docs/images/large-file-transfer.jpg" alt="Large File Transfer Demo" />

### 🔐 Command Execution Approval

When the AI needs to execute a command, the plugin sends an approval request via QQ message with interactive buttons — tap **✅ Allow Once**, **⭐ Always Allow**, or **❌ Deny** to control whether the command runs.

<img width="360" src="docs/images/approve.png" alt="Command Execution Approval Demo" />

### 🎬 Video Sending

> **You**: Send me a demo video
>
> **QQBot**: *(sends a video)*

AI can send videos directly. Supports local files and URLs.

<img width="360" src="docs/images/video-send.jpg" alt="Video Sending Demo" />

> **Under the hood:** Upload dedup caching, ordered queue delivery, and multi-layer audio format fallback.


---

## 🚀 Getting Started

### Step 1 — Create a QQ Bot on the QQ Open Platform

1. Go to the [QQ Open Platform](https://q.qq.com/) and **scan the QR code with your phone QQ** to register / log in. If you haven't registered before, scanning will automatically complete the registration and bind your QQ account.

<img width="3246" height="1886" alt="Clipboard_Screenshot_1772980354" src="https://github.com/user-attachments/assets/d8491859-57e8-47e4-9d39-b21138be54d0" />

2. After scanning, tap **Agree** on your phone — you'll land on the bot configuration page.
3. Click **Create Bot** to create a new QQ bot.

<img width="720" alt="Create Bot" src="docs/images/create-robot.png" />

> ⚠️ The bot will automatically appear in your QQ message list and send a first message. However, it will reply "The bot has gone to Mars" until you complete the configuration steps below.

<img width="400" alt="Bot Say Hello" src="docs/images/bot-say-hello.jpg" />

4. Find **AppID** and **AppSecret** on the bot's page, click **Copy** for each, and save them somewhere safe (e.g., a notepad). **AppSecret is not stored in plaintext — if you leave the page without saving it, you'll have to regenerate a new one.**

<img width="720" alt="Find AppID and AppSecret" src="docs/images/find-appid-secret.png" />

> For a step-by-step walkthrough with screenshots, see the [official guide](https://cloud.tencent.com/developer/article/2626045).

### Step 2 — Install / Upgrade the Plugin

> **Note**: The unscoped npm name `openclaw-qqbot` belongs to the original upstream project — this fork publishes as the scoped package `@jerryliang122/openclaw-qqbot`. Requires OpenClaw >= 2026.12.22.

**Option A: Install from npm (Recommended)**

```bash
openclaw plugins install @jerryliang122/openclaw-qqbot

# Or a specific version
openclaw plugins install @jerryliang122/openclaw-qqbot@10.1.0
```

**Option B: Install from GitHub**

```bash
openclaw plugins install git+https://github.com/jerryliang122/qqbot-openclaw.git

# Or a specific release tag
openclaw plugins install git+https://github.com/jerryliang122/qqbot-openclaw.git#v1.0.0
```

**Option C: Install from Local Source**

```bash
# Clone the repo
git clone https://github.com/jerryliang122/qqbot-openclaw.git
cd openclaw-qqbot

# Build
npm install
npm run build

# Install to OpenClaw (method 1: link)
openclaw plugins link .

# Or install to OpenClaw (method 2: pack)
npm pack
openclaw plugins install ./openclaw-qqbot-1.0.0.tgz
```

**Upgrading from the old (upstream 2.x) version?** See the [CHANGELOG](CHANGELOG.md) — it lists every breaking change (removed config keys, env vars, and behaviors) and the migration table.

**Option C: Configure Credentials**

After installation, configure your QQ bot credentials:

```bash
# Via QR code (recommended)
openclaw channels login --channel qqbot

# Or manually
openclaw channels add --channel qqbot --token "AppID:AppSecret"

# Start / restart
openclaw gateway restart
```

> Environment variables `QQBOT_APPID` / `QQBOT_SECRET` are also supported.


### Step 3 — Test

Open QQ, find your bot, and send a message!

<div align="center">
<img width="500" alt="Chat Demo" src="https://github.com/user-attachments/assets/b2776c8b-de72-4e37-b34d-e8287ce45de1" />
</div>

---

## ⚙️ Advanced Configuration

### Separate sessions for private chats

Set `channels.qqbot.sessionSwitching.enabled` to `true` and restart the account gateway. For a named account set `channels.qqbot.accounts.<id>.sessionSwitching.enabled` separately. The feature defaults to off and leaves groups unchanged.

In a private chat, an authorized `/new` or `/new <model>` switches to a separate session before OpenClaw processes the original command. Later messages follow that session. Both `/reset` and `/compact` stay in it. Switching does not cancel work already running in the old session. Use `/stop` first and wait for it to finish.

Send `/sessions` to see the current session and four recent sessions per page. Tap a button or send `/switch a1b2c3d4e5` with the stable code shown in the list. Use `/sessions 2` for page two and `/switch default` to return to the original route. The host’s DM settings determine whether that route is shared.

The list includes only independent sessions created with this feature for the same account, AppID, agent and QQ user. An existing binding from an older version still works. Older sessions lack verifiable ownership markers, so you cannot return to them from the list after switching away.

Disabling restores the base route. Re-enabling reads the saved binding. Switching does not split existing history or immediately reclaim disk space. OpenClaw maintenance policies determine archive and cold storage eligibility.

### Multi-Account Setup (Multi-Bot)

Run multiple QQ bots under a single OpenClaw instance.

#### Configuration

Edit `~/.openclaw/openclaw.json` and add an `accounts` field under `channels.qqbot`:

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

**Notes:**

- The top-level `appId` / `clientSecret` is the **default account** (accountId = `"default"`)
- Each key under `accounts` (e.g. `bot2`, `bot3`) is the `accountId` for that bot
- Each account can independently configure `enabled`, `name`, `allowFrom`, `systemPrompt`, etc.
- You may also skip the top-level default account and only configure bots inside `accounts`
- Instead of an inline `clientSecret`, an account may point at a file: `"clientSecretFile": "/etc/openclaw/qqbot.secret"` (the file's contents are trimmed and used as the secret; it is read at runtime, so rotating the file takes effect on the next account start). This works for the default account and for named accounts alike.

Add a second bot via CLI (if the framework supports the `--account` parameter):

```bash
openclaw channels add --channel qqbot --account bot2 --token "222222222:secret-of-bot-2"
```

#### Sending Messages to a Specific Account's Users

When using `openclaw message send`, specify which bot to use with the `--account` parameter:

```bash
# Send with the default bot (no --account = uses "default")
openclaw message send --channel "qqbot" \
  --target "qqbot:c2c:OPENID" \
  --message "hello from default bot"

# Send with bot2
openclaw message send --channel "qqbot" \
  --account bot2 \
  --target "qqbot:c2c:OPENID" \
  --message "hello from bot2"
```

**Target Formats:**

| Format | Description |
|--------|-------------|
| `qqbot:c2c:OPENID` | Private chat (C2C) |
| `qqbot:group:GROUP_OPENID` | Group chat |
| `qqbot:channel:CHANNEL_ID` | Guild channel |

> ⚠️ **Important**: Each bot has its own set of user OpenIDs. An OpenID received by Bot A **cannot** be used to send messages via Bot B — this will result in a 500 error. Always use the matching bot's `accountId` to send messages to its users.

#### How It Works

- When `openclaw gateway` starts, all accounts with `enabled: true` launch their own connections (WebSocket or Webhook depending on `transport` config)
- Each account maintains an independent Token cache (isolated by `appId`), preventing cross-contamination
- Incoming message logs are prefixed with `[qqbot:accountId]` for easy debugging

---

### Webhook Transport Mode

By default, the plugin connects to QQ via **WebSocket** (outbound connection, no public IP required). You can switch to **Webhook** mode where QQ platform POSTs events to your HTTP endpoint.

| | WebSocket (default) | Webhook |
|---|---|---|
| Connection | Plugin connects to QQ gateway | QQ platform POSTs to your server |
| Public IP | Not required | Required |
| Use case | Development, single instance | Production, horizontal scaling, Serverless |
| Session resume | Supported (RESUME) | Stateless, no resume needed |
| Signature | Built-in | Ed25519 auto-verified by plugin |

#### Configuration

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

| Field | Default | Description |
|-------|---------|-------------|
| `transport` | `"websocket"` | `"websocket"` or `"webhook"` |
| `webhook.path` | `"/qqbot/webhook"` | HTTP path for receiving callbacks |

#### Platform Setup

1. Go to [QQ Open Platform](https://q.qq.com/) → Bot Settings → Message Receiving
2. Select **HTTP Callback**
3. Enter your callback URL: `https://your-domain.com/qqbot/webhook`
4. The platform sends an `op:13` validation request — the plugin handles it automatically
5. Once validated, all events will be POSTed to your endpoint

---

### Local directory

After access checks and before mention filtering, the plugin records direct contacts, groups and participating members. Each account and AppID pair has a separate file under `~/.openclaw/qqbot/data/directory/`. Records contain OpenIDs, last interaction times and available nicknames, member cards and API group names. Manual group names stay in configuration. The directory excludes message bodies and avatars and keeps group members separate from direct contacts.

Each file holds up to 5,000 recent records. Reads and writes prune entries inactive for 30 days. Writes are normally batched over five seconds. Abrupt shutdown may lose pending updates. To clear the directory, stop the gateway and delete the JSON files in that folder.

Query local records with OpenClaw. Add `--account <id>` to select a bot or `--json` for structured output.

```bash
openclaw directory self --channel qqbot
openclaw directory peers list --channel qqbot --query "Alice" --limit 10
openclaw directory groups list --channel qqbot --account default
openclaw directory groups members --channel qqbot --group-id "qqbot:group:<groupOpenid>"
```

- `self` shows the configured AppID and account name without fetching a live profile.
- Peer and group lists support case-insensitive `--query` searches by display name or ID. Results show recent interactions first and keep duplicate names separate. Configured group names take precedence. Member lists include only observed speakers in that group and prefer their group cards.
- Current access policies filter results. A separate CLI process reads the last saved snapshot, so recent messages may take a few seconds to appear. The full delivery addresses are `qqbot:c2c:…` and `qqbot:group:…`. Member IDs are scoped to their group and cannot be used as direct chat addresses.

#### Directory access in group chats

During a group request, directory queries and name resolution only expose the current group and its observed speakers for the same account and AppID. Other groups and direct contacts are hidden. External names are display data. Names containing control characters, bidirectional controls or forged role tags are ignored.

This restriction depends on the inbound request context. Standalone CLI commands, scheduled jobs and calls outside that context use account policy. Explicit delivery addresses still follow outbound policy. Keep shell access and directory files out of reach of untrusted groups.

### Resolve a destination by name

```bash
openclaw channels resolve --channel qqbot --account default "Design" "@Alice" --json
openclaw channels resolve --channel qqbot --kind user "Alice"
openclaw message send --channel qqbot --target "#Design" --message "test" --dry-run
```

By default, `channels resolve` treats plain names as groups. Use `@name` or `--kind user` for a direct contact. The message tool accepts a unique full name. If a group and a contact share a name, use `#group` or `@name`. Matching ignores case and surrounding whitespace, searches the selected account’s visible local directory and checks outbound policy.

Duplicate names within a type, partial matches and potentially truncated names ending in `...` or `…` require a full address. Member cards do not identify direct contacts. Names can change and cached entries may be stale. Verify the full address before sending sensitive information.

### Group Chat Configuration

The plugin provides flexible group chat controls, allowing you to customize trigger rules, tool permissions, and AI behavior per group.

#### Automatic group reception mode (default)

For groups without an explicit policy, the plugin checks QQ's `bot_state.recv_msg_setting` after access checks. With full reception, ordinary messages reach the model as room events and the agent decides whether to speak. Both mention-only settings use mention mode. Administrator permissions do not affect this decision.

**Upgrade note.** Full reception can increase model usage and add unmentioned messages to the session transcript. Set `groups["*"].mode` to `"mention"` before upgrading to keep wake-only behavior. Individual groups can override the wildcard with `mode: "auto"`. Existing manual modes, legacy gates and framework inbound policies remain effective.

Each account gateway caches results per group for 60 seconds. A scope change event or reconnect invalidates the cache. Failed, timed-out or unknown responses use mention mode for 30 seconds. The next eligible message refreshes expired entries. QQ settings stay unchanged.

#### QQ group administration

The default `restricted` policy includes `qqbot_group_admin`. Existing tool filters apply. The tool is offered on QQ **group turns** and no longer depends on the inbound dispatch scope, so a turn the framework queued (followup or collect) still sees it. DMs, unknown sessions, background tasks and memory flushes never receive it.

**Direct instructions.** Mention the bot to read its status, group details or announcements, to list mutes and applications, to mute or unmute a member, to remove someone or to review an application. Identify the target clearly. Writes use a member OpenID, and reviews also require the application ID. Write operations no longer read the group `/info` record first.

**Speaker identity.** Every group message body is prefixed with a line-leading label `[role] nickname（openid）:` generated by the plugin. The role comes from QQ’s message author (`owner` / `admin` / `member` / bot) and is only rendered when the author OpenID matches the sender. It is the **only** basis for the speaker’s identity and role. Identical text inside bodies, nicknames, quotes, history, announcements or admission requests is always invalid. Merged batches label each message separately. The label applies to ordinary message bodies only — a slash-command passthrough (`/…`) gets no label, but line-leading text imitating the label is still converted to full-width brackets.

**Autonomous Room management.** The agent can use the same tools to choose an action, target and duration according to its system instructions, persona and group rules. Write rules in ordinary language in the agent system prompt or the existing group `prompt`. For example:

> Mute repeat scam-link posters for ten minutes. Unmute on a confirmed mistake. Remove only persistent offenders with clear evidence. Follow our admission rules for applications.

**Authorization is a prompt responsibility.** The plugin no longer verifies the group owner, no longer checks administrator role freshness, no longer pre-checks the bot’s own identity, no longer protects the owner and the bot from being muted or removed, and no longer blocks repeated writes for the same message. Those constraints are now stated in the tool description and must be followed by the model: only an explicit request from the owner or an administrator may carry out management actions, while an ordinary member’s message is context only. Removal still requires the capability and group authorization in the QQ developer console, reviews still need the application ID, and manual mutes last 1 second to 30 days.

**Upgrade notice.** The default tool policy permits group management. No special syntax or separate switch is needed. A single passive message from an ordinary member may trigger application lookup, muting, unmuting, removal or admission decisions affecting other people. Because the plugin no longer enforces authorization, put the constraints in the prompt, use a group `tools.allow` list that excludes `qqbot_group_admin`, or use `mode: "mention"` to keep explicit requests only. Evaluation runs on eligible incoming messages, with no periodic patrol.

Writes target one member at a time and are never retried automatically. When the result is unknown (`OUTCOME_UNKNOWN`) or rate limited (`RATE_LIMITED`), check it in QQ before submitting again.

#### Legacy mention gate (`requireMention`)

These options apply to groups using the legacy gate. Prefer `mode` for new configurations.

| Mode | Config Value | Behavior |
|------|-------------|----------|
| **@ only** | `true` (default) | Only messages that @mention the bot trigger AI processing. Non-@ messages are still cached in history but don't trigger AI |
| **Autonomous** | `false` | AI decides on its own whether each message needs a reply — no @ required |

> **Important**: Even when `requireMention: true`, non-@ messages are **still cached** in the group history buffer. They just don't trigger AI processing.

**Priority chain** (highest to lowest):

```
groups.{groupOpenid}.requireMention
  > groups."*".requireMention
    > account-level defaultRequireMention
      > default value true
```

**Example:**

```json
{
  "channels": {
    "qqbot": {
      // Account-level default for all groups
      "defaultRequireMention": false,

      "accounts": {
        "default": {
          "groups": {
            "*": {
              // Wildcard fallback for all groups
              "requireMention": false
            },
            "GROUP_OPENID": {
              // Per-group override — this group still requires @
              "requireMention": true
            }
          }
        }
      }
    }
  }
}
```

> **Use cases:**
>
> - Work groups → `requireMention: true` — avoid AI chiming in on every casual message
> - Dedicated AI companion groups → `requireMention: false` — participate naturally like a real person
> - Account-level default is `defaultRequireMention`; per-group `groups.{groupId}.requireMention` always wins

#### Additional Group Config Fields

Group context uses `groups.<groupOpenid>.name` (including the `*` fallback) when configured. Otherwise, admitted messages trigger a background lookup. Names are cached in memory per account and AppID for 24 hours and refreshed on the next message after expiry. The group OpenID is shown until the first successful lookup. Failed refreshes keep the previous name and retry with backoff. Routing always uses the OpenID.

Besides `requireMention`, each group supports these settings:

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `ignoreOtherMentions` | `boolean` | `false` | If enabled, messages that @mention others but not the bot are silently dropped (not recorded, no AI trigger) |
| `toolPolicy` | `"full" \| "restricted" \| "none"` | `"restricted"` | Tool scope available to AI in this group. `full`=all tools; `restricted`=sensitive tools restricted (e.g., command execution, file ops); `none`=no tool calls allowed |
| `prompt` | `string` | built-in default | Group-specific system prompt, appended after global systemPrompt |
| `mode` | `"auto" \| "mention" \| "room_event"` | `"auto"` | Follow QQ reception settings, wait for a wake trigger, or allow ambient participation. |
| `historyLimit` | `number` | `100` | Cached group history message count (0 disables) |
| `historyMode` | `"clear" \| "rolling"` | `"clear"` | `clear`: clear through the triggering message and retain later arrivals. `rolling`: bot outbounds are recorded too, and history is trimmed to after the bot's last message (AI sees what it last said) |
| `unmentionedInbound` (legacy) | `"user_request" \| "room_event"` | `"user_request"` | `room_event`: read all messages like a group member; un-@'d traffic becomes passive room events (see [Room Events](#room-events-for-full-mode-groups-unmentionedinbound--opt-in); requires full-push-mode group) |
| `coalesce` | `object` | `{enabled: true}` | Group queueing config (see [Group Message Queueing](#group-message-queueing-configuration-coalesce--groupcoalesce)) |

**Automatic migration.** On the first QQBot account start after upgrading, OpenClaw atomically updates default and named accounts. With mention gating enabled, explicit `unmentionedInbound` values `user_request` and `room_event` become `mode: "mention"` and `mode: "room_event"` respectively. Existing modes, inherited policies, disabled gates and wildcard rules that would change another group’s behavior are preserved. A failed write logs a warning and leaves legacy settings usable until the next startup retry. No Doctor command is needed.

For full-push groups, enable ambient participation only in the selected group.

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

**Full example with multiple groups:**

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
              "prompt": "You are a work assistant. Only answer work-related questions."
            },
            "FRIEND_GROUP_OPENID": {
              "requireMention": false,
              "toolPolicy": "full",
              "prompt": "You are a friend in the group. Chat casually and naturally."
            }
          }
        }
      }
    }
  }
}
```

#### Direct-Message Access Control (`dmPolicy` / `allowFrom`)

Control who may DM the bot via `dmPolicy` (default `allowlist`):

| Policy | Description |
|--------|-------------|
| `"allowlist"` (default) | Only users listed in `allowFrom` may DM the bot |
| `"open"` | Anyone may DM the bot |
| `"pairing"` | Allowlist + pairing codes: strangers get a code, the admin approves via the OpenClaw CLI (`openclaw pairing approve qqbot <code>`) |
| `"disabled"` | Direct messages are disabled entirely |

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

**An empty `allowFrom`, or one containing `"*"`, applies no restriction.** The default policy is `"allowlist"` and a fresh install has no `allowFrom` entries, so **a default installation accepts DMs from anyone** — to tighten it, list explicit openids as above, switch to `"pairing"` **together with a non-empty `allowFrom`** (an empty list still lets everyone through and the pairing challenge is never issued), or to `"disabled"`. "Empty" is judged on the raw array as written: whitespace-only entries (`[""]`, `["  "]`) do **not** count as empty — they normalize away and messages are still blocked. The `"*"` wildcard is matched on the normalized list, so variants like `"qqbot:*"` apply as well. `"open"` ignores `allowFrom` entirely; note that `"pairing"` with an empty list also lets everyone through (the pairing challenge is skipped).

> ⚠️ **OpenIDs are per-account**: a user OpenID obtained by bot A is meaningless to bot B. In multi-bot setups each account needs its own `allowFrom`.

**Rejected senders get a reply**: when a DM's OpenID is not in the allowlist, the bot no longer drops the message silently — it replies with a diagnostic message containing **your own OpenID** and the exact config path. Paste that ID into `allowFrom` and save; it takes effect without a restart. Notices are throttled to once per 10 minutes per sender and 50 per account per day.

#### Group Access Control (`groupPolicy`)

Control which groups are allowed via `groupPolicy`:

| Policy | Description |
|--------|-------------|
| `"allowlist"` (default) | Only groups in `groupAllowFrom` are allowed |
| `"open"` | All groups are allowed |
| `"disabled"` | Group chats are disabled entirely |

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

> The default is `"allowlist"`, but a `groupAllowFrom` with **no entries**, or one containing `"*"`, applies no restriction — with nothing to match against, the allowlist behaves like `"open"`. **No entries** is judged on the raw array as written: whitespace-only entries (`[""]`, `["  "]`) do **not** count as no entries — they normalize away and the message is still blocked. The `"*"` wildcard is matched on the normalized list, so variants like `"qqbot:*"` apply as well. A fresh install has no entries at all, so **a default installation accepts every group**.
>
> **In groups the bot only speaks up when explicitly addressed**: if the group is not in `groupAllowFrom` *and* the message **@-mentions the bot or quotes the bot's message**, the bot replies with a diagnostic message containing the `groupOpenid`. Ordinary chatter (no mention) is still dropped silently, so a bot dragged into an unfamiliar group never broadcasts its allowlist configuration.

> Account-level defaults are read from config on every dispatch — editing `defaultRequireMention` in `openclaw.json` takes effect without restarting the gateway.

### Who May Run Commands in a Group

Group admission and command authority are **separate facts**. `groupAllowFrom` only decides whether a
group may talk to the bot at all — every member of an admitted group passes that check. Command
authority is resolved per **sender**, and in groups the bot refuses to run a command unless an
explicit sender-level list exists:

| Configuration | Who may run `/…` commands in a group |
| --- | --- |
| No `commands.allowFrom.qqbot`, `commands.allowFrom["*"]` or `commands.ownerAllowFrom` | **Nobody** (fail-closed) |
| `commands.allowFrom.qqbot: []` (explicitly empty) | **Nobody** |
| Only `commands.allowFrom["*"]` set | Use the global list. A QQ-specific list takes precedence. |
| `commands.allowFrom.qqbot: ["SENDER_OPENID"]` | The listed senders only |
| `commands.allowFrom.qqbot: ["*"]` | Every sender in the group |
| `commands.ownerAllowFrom: ["SENDER_OPENID"]` (no QQ or global command list) | The listed owners only |

Direct chats without a configured `commands.allowFrom` behave exactly as before: an admitted
direct-chat sender may still run commands. If `commands.allowFrom` (qqbot or `*`) is configured,
direct-chat commands are judged by that same sender list.

> **Migration (breaking change for groups).** Earlier versions let *any* member of an admitted group run
> commands. After upgrading, group commands are denied until you configure one of the lists above —
> for example `commands.allowFrom.qqbot` with the OpenIDs of the members who should be able to run
> `/new`, `/reset`, `/stop`, … Use the OpenID shown in the group speaker label
> (`[role] nickname（openid）:`). The framework's own priority applies: a global `commands.allowFrom`
> list wins over `commands.ownerAllowFrom`, an explicitly empty list denies, and a malformed
> configuration (for example `commands.allowFrom` written as an array instead of an object) denies as
> well. `commands.text = false` does **not** disable text commands here: OpenClaw parses `/…` on
> surfaces without native commands regardless of that setting.

---

### Abort & Pending-Message Cancellation (`/stop`): two different "stops"

Plugin-side cancellation and core-side stopping are **two different things** with different triggers:

- **Plugin cancels pending messages** — messages **not yet submitted** to the framework: the plugin
  pulls the sender's queued **ordinary messages** that arrived before an authorized abort request
  (private-chat debounce window / group durable ingress queue). Turns already running are untouched.
- **Core stops running tasks** — once a turn is submitted and the framework is executing it, stopping
  semantics belong to OpenClaw core (steer / abort are the framework's call). The plugin does not
  overstep and never fakes a "stopped" receipt.

Use `/stop` to request cancellation. OpenClaw 2026.12.22 ignores bare words such as `stop`, `esc`, `abort` and `停止` for cancellation. Only the **sender’s own current text** counts. Commands inside quotes,
voice transcripts, attachment names, or Q&A interaction answers never trigger cancellation.
Cancellation authorization shares the command authorization chain: groups require a sender-level list
(`commands.allowFrom.qqbot`, `commands.allowFrom["*"]` or `commands.ownerAllowFrom`). Without any of these lists,
no group member may cancel messages. Missing channel admission, denial, errors or timeouts preserve pending messages.
In direct chats, admitted senders must also satisfy any applicable command allowlist to cancel their own pending messages.
The abort request itself, slash
commands, and ask_user answers always submit independently — never dropped.

**Private chat (debounce window)**: an authorized abort inside the window withdraws only the ordinary
messages that arrived **before** it. `A, B, /stop, C` ⇒ submits `[/stop, C]`; `A, B, /status, C` ⇒ all
four submit (a command is not an abort and triggers no cancellation).

**Group chat (durable ingress queue)**: slash commands and abort phrases are both **batch
boundaries** — batch collection stops there, so later messages can never merge across a command or
an abort; an abort at the lane head runs as its own round. Once authorized, the cancellation scope is
strictly: same account ∧ same group ∧ **same sender** ∧ locally arrived before the abort ∧ not yet
submitted ordinary messages. Settlement by queue state:

| Queue state | Settlement |
| --- | --- |
| Pending (unclaimed) | deleted via the official `delete(id)` |
| Claimed by this process, batch not dispatched | The SDK drain completes the head. The batcher settles extra claims with their own tokens. |
| Submitting (dispatch started / turn in reply lane) | **not cancellable** (kept as-is) |
| Adopted by the framework (tombstone) | **not cancellable** — core stop semantics |

**Known limitations** (kept honestly; late delivery preferred over wrong deletion):

- **Rows claimed by another process**: the cancellation ledger is in-process — claims held by another
  process/instance are invisible here, so authorization must let those rows pass (they re-dispatch
  after lease recovery). Repro: two instances draining the same group; abort lands after the other's
  claim and before its dispatch.
- **Deferred-lane preemption gap**: between ledger write and the pre-dispatch filter, an owning batch
  woken up on a framework deferred lane cannot be intercepted — the plugin has no wake/preempt
  primitive (upstream capability gap); rows past the filter count as submitted.
- Rows arriving in the same millisecond as the abort cannot be ordered ⇒ conservatively **kept**; a
  failed pending delete ⇒ the row stays for the next round (no wrong deletion, no false success).

#### QQ command panels

When an account connects, the plugin syncs [QQ command panels](https://bot.q.qq.com/wiki/develop/api-v2/server-inter/menu-panel/) for direct and group chats by default. Each panel lists up to 20 commands. The bot’s shared DM panel includes `/sessions` and `/switch` even when session switching is off. Using them requires `sessionSwitching.enabled`. The group panel is unchanged. Tapping an item fills the input box. Sending the text still requires the usual command permissions. Use `/help` or `/commands` for the full list.

- Set `channels.qqbot.commandPanel` to `false` for the default account or `channels.qqbot.accounts.<id>.commandPanel` to `false` for a named account. Disabling sync leaves existing panels in place.
- The plugin updates only the corresponding global panel marked `openclaw-qqbot:auto:c2c` or `openclaw-qqbot:auto:group`. It skips a scope with a manually created global panel or multiple global panels. Targeted panels and custom menus remain untouched.
- Messaging continues if sync fails. Check the logs for `[command-panel]`. Reconnecting retries failed scopes.

---

### Group vs C2C Differential Handling

The plugin implements different message handling strategies for group and private chats:

#### Group Chat (Plugin-Side Batch Strategy)

- **All messages are processed** — nothing is dropped
- **Immediate dispatch when idle** — a group with no active turn dispatches straight away (no added latency)
- **Batched while the agent is busy** — while a turn is active, incoming group messages are persisted in the plugin-side ingress queue and merged into **one** turn (per-group batching; the batch may mix **different senders**, each message keeps its own `[sender (openid)]` attribution)
- **Never interrupts** — an active turn always completes; new messages wait their turn
- **Framework session queue as a fallback** — if the durable ingress queue is unavailable (or `strategy: "framework"`), messages dispatch directly into the framework session queue (serialized, one turn each, no cross-sender merge for that window)
- **SessionKey format**: `qqbot:{accountId}:group:{groupId}:coalescing` (legacy naming, kept for session continuity)
- **Admission strategy**: `exclusive` (framework durable-ingress convention) with **no abort signal** — interruption is structurally impossible

**Example behavior**:

```
User A: "Question 1"  → Start processing (group is idle → immediate dispatch)
User B: "Question 2"  → Batched (agent is busy)
User C: "Question 3"  → Batched (agent is busy)

Question 1 completes → [Q2, Q3] flush as ONE turn → AI sees combined context, single reply
```

> See [Group Message Queueing Configuration](#group-message-queueing-configuration-coalesce--groupcoalesce) for `strategy` / `maxBatchSize`.
>
> **Batching window**: the collect window comes from the framework knob `messages.inbound.byChannel.qqbot.debounceMs` (default `0` = dispatch as soon as the lane head is claimed, i.e. idle groups see zero added latency; a hung turn cannot trap a batch — holding is bounded by the durable lane claim, not a time-based force-flush).

**What a merged batch looks like in the Web UI**:

```
Carol                          ← bubble label = the carrier (last message of the batch)
[消息 1/3]
[Alice (U_ALICE)] Question 1 (@you)

[消息 2/3]
[Bob (U_BOB)] Question 2

[消息 3/3]
[Carol (U_CAROL)] Question 3
```

- The batch is **one** user bubble, not one per message: the merged body carries a `[消息 i/N]` section per message, and each message keeps its own `[sender (openid)]` attribution.
- The bubble's **sender label is the carrier's** (the last message of the batch) — the per-message attribution *inside* the body is what keeps the senders distinguishable. The label is deliberately not rewritten to a synthetic "3 messages" marker, because that same field feeds the model's `Conversation info.sender` and a synthetic label would misattribute the author.
- While a batch is pending its messages **have not reached the framework yet**, so the Web UI does not echo them one by one. (In QQ itself the members' messages stay visible to the group, of course.)

**Framework queue capacity**: the OpenClaw followup queue still backs the plugin and caps at `messages.queue.cap` (default 20). On overflow the oldest queued message is dropped and the transcript shows `[Queue overflow] Dropped N messages due to cap.`. Plugin-side batching reduces how many entries reach that queue, but raising the cap is still worth doing for busy groups:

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

**Queue debounce window**: the followup queue also waits briefly to collect rapid consecutive messages into one turn. The plugin does not declare a queue-debounce default of its own, so qqbot sessions use the OpenClaw default of **500ms**. To tune the window, set the per-channel value — the framework resolves it from `messages.queue.debounceMsByChannel.<channel>` only, so the global `messages.queue.debounceMs` has **no effect** on qqbot:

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

> Don't confuse this chain with two other timing knobs: the **group merge window** (`messages.inbound.byChannel.qqbot` / `messages.inbound.debounceMs`) controls how long group messages are collected before batching; the **c2c inbound debounce** (`channels.qqbot.inboundDebounce.enabled` / `debounceMs`, default `3000`, clamped to `[0, 60000]`) merges a file with the text message sent right after it. Neither reads `messages.queue.*`.
>
> **Upgrade note**: if you never set a queue debounce explicitly, the window changed from 1000ms to 500ms — messages enter the same turn sooner, but consecutive messages now merge within a shorter window.

#### C2C Private Chat (Exclusive Strategy)

- **User can interrupt** — sending a new message cancels the previous one
- **Last message wins** — only the most recent message is processed
- **SessionKey format**: `qqbot:{accountId}:{userId}`
- **Admission strategy**: `exclusive` with abort signal — new message cancels old

**Example behavior**:

```
User A: "Question 1"  → Start processing
User A: "Question 2"  → Cancel Q1, start processing Q2
```

#### Why This Design?

- **In groups**: All user messages should be preserved and addressed; a group is multi-user, so interruption would steal one member's answer from another
- **In C2C**: Users can change their mind mid-conversation
- **Aligns with user expectations** in different chat contexts

---

### Group Message Queueing Configuration (`coalesce` / `groupCoalesce`)

Control how group messages are queued and merged when they arrive in quick succession:

```json
{
  "channels": {
    "qqbot": {
      "groupCoalesce": {
        "enabled": true,
        "strategy": "plugin",
        "maxBatchSize": 10
      },
      "accounts": {
        "default": {
          "groups": {
            "GROUP_123": {
              "coalesce": {
                "enabled": false
              }
            }
          }
        }
      }
    }
  }
}
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | `boolean` | `true` | `true` → merge per `strategy`; `false` → `followup` mode (queue without merging — preserves the "disable merging" intent while never interrupting active turns) |
| `strategy` | `"plugin"` \| `"framework"` | `"plugin"` | Where merging happens. `plugin` → the plugin persists messages that arrive while the group agent is busy and merges them into **one** turn (per-group batching, merges **across senders**). `framework` → delegate to the OpenClaw followup queue's `collect` mode (merges only consecutive messages from the **same** sender) |
| `maxBatchSize` | `integer` | `10` | Max messages per plugin-side batch. Older messages are dropped when exceeded, and the merged body carries a `[已丢弃 N 条…]` note so the model isn't silently missing content |

**Priority chain**: `groups.{groupId}.coalesce` > `groupCoalesce` (account-level) > defaults

**When `strategy: "plugin"` (default)**:

- Messages that arrive **while the group agent is busy** are merged into one turn by the plugin's persistent ingress queue
- Batches may mix **different senders** — each message keeps its own `[sender (openid)]` attribution, and the merged body carries a **single** history block
- An idle group dispatches immediately (no added latency)
- Bypass (never batched, dispatched immediately): control commands (`stop`/`esc`/`abort`/`exit`), slash commands, multi-question `ask_user` keyed answers, and voice turns
- If the batch contains any message that explicitly addresses the bot (@ / quote / name pattern), the whole batch is treated as a user request; otherwise it stays a passive room event

**When `strategy: "framework"`**:

- Messages during an active turn queue up and drain as one merged batch
- 500ms debounce absorbs rapid-fire bursts even on an idle group
- Queue overflow is summarized (never hard-dropped like the old buffer-full behavior)
- The AI sees combined context with per-sender attribution, single reply per batch

> The framework's `collect` mode groups by sender (its grouping key includes the sender id) and stops at the first differing key — so messages from different group members are **never** merged there. That is why the plugin-side strategy exists.

---

### Room Events for Full-Mode Groups (`unmentionedInbound`)

> Requires the group owner to have set the group's push mode to **full message reception** (receive all messages). In AT-mode groups this setting has no observable effect (un-@'d messages never arrive).

In mention mode, ordinary chatter stays in the history buffer. With automatic full reception or `mode: "room_event"`, the bot **reads every message like a normal group member**:

```json
{
  "channels": {
    "qqbot": {
      "accounts": {
        "default": {
          "groups": {
            "GROUP_OPENID": {
              "mode": "room_event"
            }
          }
        }
      }
    }
  }
}
```

The setting resolves with the same precedence the framework uses for other channels, so it can also be declared once for every group:

```
channels.qqbot.groups.<id>.mode / unmentionedInbound    (per group — highest)
  > agents.entries.<id>.groupChat.unmentionedInbound    (per agent)
    > messages.groupChat.unmentionedInbound             (global)
      > auto (without legacy gates, unknown scope falls back to mention)
```

Behavior once enabled:

- **@mention / name pattern / quote-of-bot** → normal turn with full reply rights (wake modes, see below)
- **Everything else** → passive room event: the AI reads it as context, its natural text output is **not delivered** (structural silence — the framework doesn't even inject the NO_REPLY instruction), and it can only speak by proactively calling the `message` tool
- Room events never steer or interrupt an active turn — they queue behind it
- Room-event speech goes out through the passive-first outbound path (see below)
- A room event that ends in an error does **not** post a failure notice to the room (the bot stays quiet; the error is logged instead). An @-mentioned turn in the same group still gets the normal failure notice.

> ⚠️ **Cost note**: each room event runs one inference pass ("reading" the message). In an active group this adds real token spend — enable per group deliberately.

#### The `message` tool is the only voice — and it is checked for you

A room event's final text is never delivered, so the **only** way the bot can speak in a room is the `message` tool. If the effective tool surface for that group does not contain `message`, the room would be **permanently silent** — the failure mode behind the 2026-10-06 production incident (an empty group tool allow-list wiped the tool set).

The plugin therefore checks the effective tool surface before entering room-event mode, and **automatically downgrades that group to `user_request`** (normal reply rights) when `message` is definitely unavailable, logging one warning per group:

```
[room-event] group=GROUP_X 降级为 user_request：群工具白名单不含 message 工具。…
```

The check is deliberately conservative — it only downgrades when the tool is *definitely* missing:

| Tool surface | Verdict |
|---|---|
| `groups.<id>.tools.allow` (non-empty) without `message` (and no `alsoAllow`) | unavailable → downgrade |
| `groups.<id>.tools.deny` matching `message` (exact or glob, e.g. `mess*`) | unavailable → downgrade |
| agent / global explicit `allow` list without `message` | unavailable → downgrade |
| agent / global explicit `deny` containing `message` or `*` | unavailable → downgrade |
| `allow` missing/empty with a non-empty `alsoAllow` | **not limiting** (the framework turns it into an implicit allow-all) |
| agent `tools.profile` (including `minimal` / `coding`) | **not** a blocker — the framework force-grants `message` for room-event turns |
| anything else (including unknown profiles) | assumed available |

To keep the strict silence semantics on purpose, opt out of the downgrade:

```json
{ "groups": { "GROUP_OPENID": { "mode": "room_event", "roomEventRequireMessageTool": false } } }
```

#### Visible replies

`messages.groupChat.visibleReplies` controls whether a group turn's final text is posted automatically (`"automatic"`, the default) or only through the `message` tool (`"message_tool"`). Room events always use `"message_tool"` — that is the structural silence described above. A normal (mentioned) turn in a room-event group is still delivered automatically.

`messages.groupChat.*` applies to **group and channel conversations only** — direct messages read `messages.visibleReplies` instead, so a group-only setting never silences your DMs.

#### Wake Modes (what counts as "being addressed")

| Wake mode | Mechanism | Config |
|-----------|-----------|--------|
| @mention | `GROUP_AT_MESSAGE_CREATE` event / `mentions[].is_you` / content markers | built-in |
| **Name patterns** | Content matches a configured pattern (e.g. group members call the bot "沈处") | `agents.entries.<id>.groupChat.mentionPatterns: ["沈处"]` (legacy `agents.list` also supported) — note this lives in the `agents` section, not `channels.qqbot`; needs a full-push-mode group, since AT-mode groups never deliver un-@'d messages |
| **Quote of bot message** | User quotes/replies to a bot outbound (resolved via ref-index) | built-in (`isImplicitMention`) |

A name-pattern hit is treated as "the bot is being addressed" **at the gate as well** — the message is not dropped before it reaches the agent, in room-event groups *and* in ordinary ones.

Name-pattern false positives ("people talking *about* the bot") are handled gracefully: the turn runs with normal reply rights, and the LLM can output `NO_REPLY` to stay silent (the framework injects this guidance automatically — no prompt changes needed).

---

### Passive-First Outbound (protects the 1000/day proactive budget)

QQ Bot proactive messages (sent without msg_id) have a daily budget (~1000/day). The plugin prefers passive replies (msg_id) everywhere:

- The framework-provided `replyToId` is the **only** anchor source: the plugin never picks a msg_id from a cache on its own (attaching a msg_id means "this is a reply to that message" — a pooled anchor would quote the wrong message)
- The passive window is **60 minutes for both c2c and groups** (measured 2026-12-13: a group anchor still works at T+60min and is rejected with `err_code 40034036` at T+61min; the platform does not enforce any c2c expiry — the 60-minute c2c window is a conservative local value)
- Attaching a msg_id is **quota-aware**: the passive window and the anchor's alive/dead state are checked atomically before the send, and a `msg_seq` is issued per reply. When the anchor is unusable (window expired, platform rejected it) the send gracefully degrades to proactive instead of hard-failing
- The documented reply-count caps (4 per c2c msg_id, 5 per group msg_id) are **not enforced by the platform** (measured) — the plugin therefore only *observes* the count and never blocks on it
- A passive reply is only ever attached to an anchor whose **receive time is known**; if the quota entry was evicted and the receive time can no longer be looked up, the send degrades to proactive rather than guessing a window
- Residual proactive sends are counted per account per day (a warning is logged at 80% of the budget; the on-observation `/bot-group-info` command has been removed)
- Quiet groups (no message within the passive window) can only be reached proactively — that's a platform constraint, not a bug

---

### Group Rate Limiting (`rateLimit`) — enabled by default

Three-tier sliding-window throttling with conservative defaults (normal usage never hits them):

| Tier | Default | Keyed by |
|------|---------|----------|
| `perSender` | 20 msgs / min | sender openid |
| `perGroup` | 60 msgs / min | group openid (c2c falls back to sender) |
| `global` | 300 msgs / min | all messages |

```json
{
  "channels": {
    "qqbot": {
      "rateLimit": {
        "enabled": true,
        "perSender": { "max": 20, "windowMs": 60000 },
        "perGroup": { "max": 60, "windowMs": 60000 },
        "global": { "max": 300, "windowMs": 60000 }
      }
    }
  }
}
```

Rate-limited messages are dropped with an INFO log (no auto-reply, to avoid burning quota). Keep this enabled for room-event groups.

---

### Middleware Execution Order

The plugin processes messages through a carefully ordered middleware chain:

1. **Error Handler** — Catches exceptions at the outermost layer
2. **Message Filter** — Bot echo + message deduplication
3. **Inbound Guard** — Drops outbound echoes (c2c), duplicate pushes (30min window), contentless events
4. **Policy Injector** — Injects `ctx.state.policy` with dynamic config
5. **History Buffer** — Caches all group messages (including non-@; skipped for room-event groups)
6. **Access Control** — Dynamic pairing/allowlist checks
7. **Mention Gate** — Filters based on @mention rules (+ quote-of-bot implicit mention)
8. **Content Sanitizer** — Strips @markers, parses face tags
9. **Rate Limiter** — Three-layer throttling (enabled by default, see `rateLimit`)
10. **Typing Indicator** (C2C only) — Shows "typing..." status
11. **Quote Reference** — Parses quoted message context
12. **Attachment Processor** — Downloads/converts media
13. **Envelope Formatter** — Builds final message body

**Key points**:

- Inbound guard and history buffer run **before** mention gate → junk is dropped early, all real messages are cached
- Group messages dispatch immediately when the group is **idle**; while the agent is **busy** they are batched by the plugin (`coalesce.strategy: "plugin"`, default) and sent as one turn when the turn ends. `coalesce.strategy: "framework"` falls back to the OpenClaw followup queue's `collect` mode (same-sender only)
- Typing indicator only runs for **C2C** messages

---

#### STT (Speech-to-Text) — Transcribe Incoming Voice Messages

Transcription runs through the **framework audio-understanding pipeline** (`openclaw/plugin-sdk/media-understanding-runtime`), so STT config comes from the framework-level `tools.media.models` (same as the built-in Telegram channel) — the plugin no longer ships its own OpenAI-compatible HTTP call:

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

A provider-form entry also works (e.g. `{ "provider": "openai", "model": "whisper-1", "capabilities": ["audio"] }`). **`capabilities` must include `"audio"`** — the shared model list is selected by capability tags; untagged entries never take part in voice transcription.

Voice message handling order (hardcoded since 2026-10; no plugin-level switches):

1. **Framework STT configured** (a `tools.media.models` entry whose `capabilities` includes `"audio"`) → voice is downloaded, converted (SILK→WAV), and transcribed through the framework pipeline. **The framework is trusted strictly** — on failure or empty transcript a placeholder (`[Voice message - transcription failed]`) is emitted; there is **no** fallback to the platform transcript.
2. **Framework STT not configured** → the **QQ platform transcript (`asr_refer_text`)** — QQ auto-STTs voice messages and ships the text in the event JSON — is used directly as the sole source, no download and no external call needed.
3. Not configured and no platform transcript → placeholder text (`[Voice message - transcription unavailable]`); the audio URL is still referenced via the `- Voice:` line.

The whole `channels.qqbot.stt` block is **deprecated and ignored** (legacy credential keys plus the historical `enabled`/`asrFallback` switches, removed 2026-10-04); a one-time migration notice is logged if any key is present. STT is controlled solely by the framework config — remove the audio entry from `tools.media.models` (or set `tools.media.audio.enabled: false`) to disable framework transcription.

#### TTS (Text-to-Speech) — Send Voice Messages

| Priority | Config Path | Scope |
|----------|------------|-------|
| 1 (highest) | `channels.qqbot.tts` | Plugin-specific |
| 2 (fallback) | `messages.tts` | Framework-level |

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

- `provider` — references a key in `models.providers` to inherit `baseUrl` and `apiKey`
- `voice` — voice variant
- Set `enabled: false` to disable (default: `true`)
- When configured, AI can generate and send voice messages

#### Private chat reply modes

Set `"replyMode": "progress"` in `channels.qqbot` or the relevant `accounts.<id>`.

| replyMode | What appears in QQ |
|---|---|
| `stream` | Live typewriter updates for each segment |
| `progress` | Complete progress messages followed by the final reply |
| `final` | Only the final answer |

Manual configuration defaults to `final`. Setup selects `stream` for new accounts and preserves existing choices. Group chats keep ordinary delivery.

Legacy `streaming` settings still work. Run `openclaw doctor` to review warnings and `openclaw doctor --fix` to apply migration and other recommended repairs. Disabled streaming maps to `final`. Enabled streaming maps to `progress` for `sendMode: "static"` and to `stream` otherwise. An explicit `replyMode` takes precedence.

#### Progress Card (进度卡片) — checklist snapshots in chat

OpenClaw agents can maintain a session-level progress card (the `progress_card` tool: an ordered step checklist the agent rewrites as work proceeds). When the card is updated, the plugin sends a **checklist snapshot** as a standalone QQ message:

```
📋 进度 1/4
✅ 分析现有包结构
▸ pack 8.0(覆盖 8.0.tar, 沿用现有 logs.txt)
▢ 运行回归测试
▢ 清理临时文件
```

QQ has no message-editing API (Telegram renders the same feature by repeatedly editing one draft message), so each update arrives as a new message. Both card forms are delivered: checklists render as `📋 进度 N/M` snapshots, and markdown-only notes (the framework's preferred form for measurable/blocked work) arrive as `📋 状态` plain-text messages, truncated to 300 chars at a grapheme-cluster boundary (emoji are never split in half). Snapshots are **passive-only**: they reply to the triggering message and never burn the daily proactive budget — if the reply anchor is no longer usable (expired/dead), snapshots are simply dropped. Publishing also stops once the final answer starts delivering, so a card never lands after the answer.

```json
{
  "channels": {
    "qqbot": {
      "progressCard": {
        "enabled": true,
        "scope": "c2c",
        "minIntervalMs": 1500,
        "maxPerTurn": 3,
        "maxLines": 8
      }
    }
  }
}
```

| Field | Default | Description |
|-------|---------|-------------|
| `enabled` | `true` | Master switch — set `false` to turn the feature off entirely |
| `scope` | `"c2c"` | Where snapshots are sent. `"c2c"` (default) private chats only; `"group"` / `"both"` opt groups in — group reply anchors only live 5 min, so cards are off in groups by default |
| `minIntervalMs` | `1500` | Debounce window between snapshots (only suppresses bursts when tools fire in quick succession; normal step updates pass) |
| `maxPerTurn` | `3` | Fuse: max snapshots per turn (the only local limit — platform testing showed the documented 4/5-replies-per-message cap is not enforced, so nothing else reserves slots) |
| `maxLines` | `8` | Max checklist lines; longer plans compress to a `✅ N/M done` header + completed tail + active + pending tail (same shared renderer as Telegram's text-mode checklist) |

Notes:

- **Agent guidance**: on a channel-only Gateway (no Control UI / app paired) OpenClaw does not inject the progress-card reminder prompt. If you want the agent to actually maintain the card, tell it in your agent's `AGENTS.md`/`SOUL.md` (e.g. "在多步任务中用 progress_card 工具维护进度卡片").
- **Groups**: restricted-tool groups include `progress_card` in the default allowlist; set `scope: "group"`/`"both"` to activate. `room_event` groups never receive cards (structural — no channel reply path).
- **Verbose users**: if verbose progress is on, OpenClaw's own one-shot plan status notice may appear alongside the snapshots; consider disabling verbose when using this feature.

#### Typing Indicator — C2C private chat only

After receiving a private message, the bot shows "typing…" and renews it periodically while the AI is processing.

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

- `enabled` — enable/disable the indicator (default: `true`)
- `intervalMs` — renewal interval in milliseconds (default: `20000`). The QQ client clears the indicator when the user leaves and re-enters the chat; only a fresh push re-shows it, hence the periodic renewal. Values below `20000` are clamped to `20000` (QPS constraint)
- **Quota note**: typing notifications share the passive-reply quota of the user message they reply to (QQ Open Platform allows ~5 passive replies per message). Once the passive quota is exhausted, typing — just like reply messages — automatically falls back to proactive sending (no msg_id); renewal is never interrupted
- **Intermediate-message refresh**: when the bot sends a message (e.g. chain-of-thought intermediate output), the QQ client terminates the indicator; if the framework task is still running, the plugin renews the indicator 5 seconds after the message (still guarded by the 20s QPS spacing). After the final reply completes the task, no further refresh is sent

#### Inbound Debounce — C2C private chat only (merge rapid consecutive messages)

In a QQ private chat, a file and its accompanying text must be sent as two separate messages (apart from images, QQ offers no "file description" attachment window). A c2c turn is interruptible, so the text message arriving right after a file used to **abort** the in-flight file turn mid-processing. With inbound debounce enabled, consecutive messages from the same sender within the window are merged into a single agent turn (file + "summarize this" → one turn).

```json
{
  "channels": {
    "qqbot": {
      "inboundDebounce": {
        "enabled": true,
        "debounceMs": 3000
      }
    }
  }
}
```

- `enabled` — enable/disable (default: `true`)
- `debounceMs` — sliding window in milliseconds, restarted by each new message (default: `3000`). Resolution order: this value → openclaw `messages.inbound.byChannel.qqbot` / `messages.inbound.debounceMs` → default `3000`. Set `0` (or `enabled: false`) to disable. Clamped to `[0, 60000]`; the framework enforces a hard cap of `debounceMs × 5` counted from the first message, so rapid-fire sending cannot postpone the flush forever
- **Latency note**: every c2c message's dispatch is delayed by one window — that is the inherent cost of merging. Per-message bookkeeping (passive reply anchors, known-user tracking, typing) still happens immediately on receipt
- **Bypasses**: plugin slash commands (`/bot-*`) never enter the debounce (intercepted earlier in the middleware chain); framework control commands (`stop` / `abort` / …) bypass it and dispatch immediately
- Groups are never debounced — group merging is owned by the framework followup queue, and group mention gating must see each message individually

---

### Single-choice buttons in DMs

With Markdown and DM inline buttons enabled, send this payload using `message(action=send)`. Give each option a short plain-text label and the same `qqbot:choice` action. Include the choices in the body so the recipient can type an answer if buttons are unavailable.

```json
{
  "text": "Choose a preview style or reply Brief or Detailed.",
  "presentation": {
    "blocks": [{"type": "buttons", "buttons": [
      {"label": "Brief", "action": {"type": "callback", "value": "qqbot:choice"}},
      {"label": "Detailed", "action": {"type": "callback", "value": "qqbot:choice"}}
    ]}]
  }
}
```

For DM text or Markdown with a nonempty body and only suggested replies, QQ receives up to three suggestions of up to 20 characters each in `suggest_prompt`. QQ handles native suggestions without a plugin callback. Longer lists or labels, mixed controls, and messages without a body use a separate card.

On a fallback card, selecting Detailed sends `callback_data: Detailed` to the original DM session for an AI follow-up. OpenClaw queues the choice behind an active turn. Only the first valid choice by the recipient counts across all rows. Buttons expire after five minutes or on restart. If the session cannot be verified or a question is pending, follow the prompt to reply manually. Choices grant no command authority. Use `ask_user` to wait for answers and Approval to authorize actions.

Before sending a card, text or media in the same DM, the plugin finishes the active typewriter message. Further text from that reply starts a new stream with only the remaining content. Cards and AI replies triggered by button clicks are non-streaming.

Each card sends at most one reminder about a previous choice. Buttons expire after five minutes. The bot can report expiry for five more minutes. After a restart or cache eviction, clicks on unknown buttons are ignored.

### Check the connection in a DM

In QQ mobile tests, dynamic Markdown displayed callback buttons while plain text did not. Enable Markdown and DM inline buttons. Include a text alternative. The original recipient can use the button once on the same bot account, for up to five minutes or until restart. A click replies with a confirmation without running a command or starting an agent turn. Groups retain the text only.

```json
{
  "text": "Check the connection below or send hello.",
  "presentation": {
    "blocks": [
      {
        "type": "buttons",
        "buttons": [
          {
            "label": "Check connection",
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

## 📚 Documentation & Links

- [Command Reference](docs/commands.md) — OpenClaw CLI commands
- [Changelog](CHANGELOG.md) — release notes

## 🤝 Contributors

This is a forked version. For contributors to the official version, see [tencent-connect/openclaw-qqbot](https://github.com/tencent-connect/openclaw-qqbot/graphs/contributors).

<a href="https://github.com/jerryliang122/qqbot-openclaw/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=jerryliang122/qqbot-openclaw" />
</a>

## 💖 Acknowledgements

- Original project: [tencent-connect/openclaw-qqbot](https://github.com/tencent-connect/openclaw-qqbot)
- Special thanks to [@sliverp](https://github.com/sliverp) for outstanding contributions to the original project!
- Thanks to [Tencent Cloud Lighthouse](https://cloud.tencent.com/product/lighthouse) for the deep collaboration.

<a href="https://cloud.tencent.com/product/lighthouse">
  <img alt="Tencent Cloud Lighthouse" src="./docs/images/lighthouse-head.png" height="500" style="max-width:80%; height:auto;"/>
</a>

## ⭐ Star History

<div align="center">

[![Star History Chart](https://api.star-history.com/svg?repos=jerryliang122/qqbot-openclaw&type=date&legend=top-left)](https://www.star-history.com/#jerryliang122/qqbot-openclaw&type=date&legend=top-left)

</div>

## Troubleshooting a bot that does not reply

Run these commands using the profile connected to your gateway. Match each entry in `channelAccounts.qqbot` by `accountId`.

```sh
openclaw channels status
openclaw channels status --probe --json
openclaw doctor
openclaw security audit
```

Plain status reads a snapshot. With `--probe`, the plugin exchanges the configured credentials for a token and calls `GET /users/@me` without sending messages. Check `probe.authenticated`, `apiReachable`, `elapsedMs` and `identity`. For example, a successful token exchange can still leave identity `unverified` if the endpoint is unavailable. For 401 check the account and secret source, for 403 check API permissions, and for 429 wait before retrying. Check DNS, proxy and connectivity on timeout.

If the probe succeeds but replies are missing, check for a disconnected WebSocket or a Webhook in `listener-ready` state. That state confirms local registration only. Verify the public callback URL separately. Compare `lastInboundAt` (message observed) and `lastOutboundAt` (send returned a message ID). API reachability does not prove delivery. Without heartbeat evidence, `heartbeat` stays `unknown`.

Doctor and security audit flag open access, group tool permissions, legacy settings and conflicting secret sources. Group allowlists contain group IDs. An empty list allows access in the plugin. Review the findings before running `openclaw doctor --fix`. The plugin only removes exact duplicate allowlist entries. OpenClaw may apply additional repairs. For a dedicated test bot, use only the read-only commands above. After building, developers can run `node scripts/check-health-cli.mjs` with a temporary HOME and loopback mock services.
