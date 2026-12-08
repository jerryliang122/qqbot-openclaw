# `docs/agents/` — 主题层文档索引

> 深度参考文档。一概念一篇完整叙事（**为什么** + 历史踩坑 + 证据）。根 [`AGENTS.md`](../../AGENTS.md) 只留「判据 + 指针」，模块级实现约束在各源码目录的 `README.md`——**同一事实只写一处**。
>
> 改对应模块前先读对应篇：这里回答「为什么这样、踩过什么坑」，模块 README 回答「这个目录放什么、怎么改」。

| 文件 | 覆盖范围 | 何时必读 |
|---|---|---|
| [sdk-compat.md](sdk-compat.md) | openclaw 版本盯版、plugin-sdk 子路径增删、ambient stub、已弃用 SDK API、钉版判据 | 动 `openclaw/plugin-sdk/*` 引用、升级钉版、审批 native runtime |
| [config-and-credentials.md](config-and-credentials.md) | 配置面、凭据读取、通道能力声明、manifest schema、群配置优先级链、**准入白名单空名单 fail-open（#132，插件内部语义）**、**框架侧 `allowFrom` 宿主约束（必填 / 禁 `*` / 须全大写）**、**channel owner 归属与 `preferOver`** | 改 `src/types.ts` 配置类型、凭据路径、`capabilities`、准入策略文案 |
| [session-and-dispatch.md](session-and-dispatch.md) | canonical session key 文法、route 文法、**11.x 队列/steering 语义（实测）**、10.5 指令/投递历史 | 动 session key 构造、路由回退、队列模式 / 指令准入 |
| [ingress-custody.md](ingress-custody.md) | channelIngress admission evidence、spawn custody 契约、多参与者数组、群 busy 不变量 | 动 `src/dispatch/ingress-evidence.ts`、ctx-builder 的 channelIngress、合批参与者清单 |
| [outbound-and-quota.md](outbound-and-quota.md) | 被动/主动配额、msg_id 锚点、锚点失效兜底、typing、进度卡、问题卡、媒体投递 | 动发送路径、配额扣减、媒体策略 |
| [group-and-room-event.md](group-and-room-event.md) | 群三模式、room_event、合批、可见回复模式、群历史窗口、群话题 | 动群聊策略、合批、唤醒判定 |
| [durable-group-ingress.md](durable-group-ingress.md) | 群聊持久化入站：队列/租约、到达序排序、lane 串行、幂等、降级、**插件层 × core 层两层关系** | 动群聊入站缓冲、合批、排序、幂等 |
| [interaction.md](interaction.md) | ask_user 按钮卡片、多题问答、`callback` 回流、webhook detached 派发 | 动按钮卡片、webhook 传输 |
| [inbound.md](inbound.md) | 入站防抖、白名单回告、事件守卫、语音转录、**媒体事实归一化口径（遗留 `Media*` 字段为何不再构造）**、限流 | 动中间件链、入站分类、附件处理 |
| [chunking.md](chunking.md) | 字形簇安全分块、结构上下文开销封顶 | 动 `src/outbound/chunker.ts` / `grapheme.ts` |
| [streaming.md](streaming.md) | 流式生命周期、段模型、final 承接判定、park 语义 | 动 `src/outbound/streaming-controller.ts` 或 dispatch 流式分支 |
| [platform-capabilities.md](platform-capabilities.md) | QQ 平台语义：被动/主动/互动、流式通道、Markdown、OpenID、双传输、Telegram 对照 | 拿 Telegram 直觉套 QQ、设计平台交互时 |

**构建基线**：openclaw `2026.11.12`（peer 范围 `>=2026.11.12`，devDependency 精确钉版）。抬地板判据与历史盯版实测见 [sdk-compat.md](sdk-compat.md)。
