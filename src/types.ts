// ── QQ 消息类型常量（message_type 枚举值） ──
/**
 * @deprecated 平台 msg_type 常量请用 SDK 侧的常量定义；本插件内部不使用。
 * 保留仅为兼容旧标注，**勿据此判断消息类型**——消息类型由框架 SDK 解析。
 */
export const MSG_TYPE_TEXT = 0;
/**
 * @deprecated 同 `MSG_TYPE_TEXT`——请改用 SDK 侧的 msg_type 常量。
 */
export const MSG_TYPE_QUOTE = 103;

/**
 * QQ Bot 配置类型
 *
 * @deprecated 通道配置请用框架的通道配置类型，或本文件的 `QQBotAccountConfig` /
 * `QQBotChannelConfig`；本插件内部不使用本接口。
 */
export interface QQBotConfig {
  appId: string;
  clientSecret?: string;
  clientSecretFile?: string;
}

/**
 * 解析后的 QQ Bot 账户
 */
export interface ResolvedQQBotAccount {
  accountId: string;
  name?: string;
  enabled: boolean;
  appId: string;
  /** appId 的来源：config=配置文件、env=环境变量、none=未配置 */
  appIdSource?: "config" | "env" | "none";
  clientSecret: string;
  secretSource: "config" | "file" | "env" | "none";
  /** 凭据文件路径（secretSource === "file" 时有效）；运行期由网关启动时读一次 */
  clientSecretFile?: string;
  /** 系统提示词 */
  systemPrompt?: string;
  /** 是否支持 markdown 消息（默认 true） */
  markdownSupport: boolean;
  /** 是否自动同步 openclaw essential 原生指令到 QQ Bot 指令面板（默认 true） */
  commandPanelNative: boolean;
  /** User-Agent 尾部追加内容 */
  userAgentSuffix: string;
  config: QQBotAccountConfig;
}

/** 群消息策略：open=全响应 | allowlist=白名单 | disabled=不响应 */
export type GroupPolicy = "open" | "allowlist" | "disabled";

/** 工具策略：full=全部 | restricted=限制敏感工具 | none=禁止 */
export type ToolPolicy = "full" | "restricted" | "none";

/**
 * 群级工具策略（交给框架的 allow/alsoAllow/deny 三段式）。
 *
 * 与 openclaw 的 GroupToolPolicyConfig 同形；`groups.<id>.tools` 原样透传。
 */
export interface GroupToolPolicy {
  allow?: string[];
  alsoAllow?: string[];
  deny?: string[];
}

/** 群消息合并配置 */
export interface GroupCoalesceConfig {
  /**
   * 是否启用消息合并（默认 true）：
   * - true：按 `strategy` 决定合并执行位置
   * - false：followup 排队不合并
   */
  enabled?: boolean;
  /**
   * 合并执行位置（默认 'plugin'）：
   * - 'plugin'：插件侧合批——该群 agent 正在工作时到达的消息（含不同
   *   发言人）攒成一批，turn 结束后一次性发给框架。框架的 collect 队列
   *   做不到跨发言人合并（其分组键含 senderId 且遇首个不同键即断）。
   * - 'framework'：交回框架 followup 队列的 collect 模式（同 sender
   *   连续消息可合并，跨发言人不可）。
   */
  strategy?: 'framework' | 'plugin';
  /**
   * 单批最多合并多少条群消息（默认 10）。超出时丢弃较早的消息，
   * 并在合并正文里留一行丢弃说明（避免模型静默缺内容）。
   */
  maxBatchSize?: number;
  /**
   * 单批最长持有时长（毫秒，默认 300000 = 5 分钟）。这是对"直到 turn
   * 结束才一次性全发"的兜底：turn 永久挂起时批次会滞留内存且随进程
   * 重启丢失。0 = 永不强制冲刷（只在 turn 结束时发）。
   */
  maxHoldMs?: number;
}

/** 指令面板配置 */
export interface CommandsConfig {
  /**
   * 是否把 openclaw essential 原生指令自动注册到 QQ Bot 指令面板（默认 true）。
   * 面板项点击后指令文本填入输入框，以普通文本进入框架，走文本斜杠指令路由执行。
   */
  native?: boolean;
}

/** 单个群的配置 */
export interface GroupConfig {
  /** 是否需要 @机器人才响应（默认 true） */
  requireMention?: boolean;
  /**
   * 是否忽略 @了其他用户但没有 @机器人的消息（默认 false）。
   * 开启后，消息中 @了其他人但未 @bot 时直接丢弃（不记录历史、不触发 AI）。
   */
  ignoreOtherMentions?: boolean;
  /** 群聊中 AI 可使用的工具范围（默认 restricted） */
  toolPolicy?: ToolPolicy;
  /** 群名称 */
  name?: string;
  /** 群消息行为 PE（未配置时使用内置默认值） */
  prompt?: string;
  /** 群历史消息缓存条数（0 禁用，默认 20） */
  historyLimit?: number;
  /**
   * 群历史清理时机（默认 clear）：
   * - clear：每次回复后整清（旧语义，"自上次回复以来的窗口"）
   * - rolling：回复后裁剪到最后一条 bot 出站之后（bot 发言也计入历史，
   *   对齐 telegram selectAfterLastSelf 的滚动窗口语义）
   */
  historyMode?: 'clear' | 'rolling';
  /**
   * 未被 @ 的群消息入站策略（默认 user_request，仅全量模式群有实际意义）：
   * - user_request：维持现状——mentionGate 拦截未 @ 消息（只进历史，不上报）
   * - room_event：门控放行全部消息，未被 @/称呼/引用的作为 room_event 被动
   *   房间事件进框架（AI 只读上下文，不自动回复，想发言走主动 message 工具；
   *   框架自动压制 typing/流式/steer）。成本提示：每条消息一次推理 pass。
   *
   * 回落链（2026-10-20 补齐，对齐 openclaw 2026.10.5 的框架裁决）：
   *   本键（群级显式，最高） > agents.entries.<id>.groupChat.unmentionedInbound
   *     > messages.groupChat.unmentionedInbound > "user_request"
   */
  unmentionedInbound?: 'user_request' | 'room_event';
  /**
   * room_event 是否强制要求 message 工具可用（默认 true）。
   *
   * true：message 工具确定不可用时，该群**自动降级回 user_request**
   *   （bot 恢复正常回复权）并打 WARN——避免"配了 room_event 却是永久沉默"
   *   （2026-10-06 线上事故的同类故障）。
   * false：严格模式——不降级，message 工具不可用时保持 room_event 静默语义
   *   （由用户自行保证工具面）。
   */
  roomEventRequireMessageTool?: boolean;
  /**
   * 群级工具白名单（显式声明时原样透传给框架；不声明则按 toolPolicy 兜底）。
   *
   * 与 `toolPolicy` 的关系：`tools` 是更细粒度的声明，优先级更高。
   * ⚠️ room_event 群若在此处排除 `message`，该群将失去唯一发声通道。
   */
  tools?: GroupToolPolicy;
  /** 群消息合并配置（覆盖账号级配置） */
  coalesce?: GroupCoalesceConfig;
}

/** 限流单层配置（滑动窗口） */
export interface RateLimitTierConfig {
  /** 窗口内最大消息数 */
  max: number;
  /** 窗口时长（毫秒） */
  windowMs: number;
}

/** 三层限流配置（sender / group / global） */
export interface RateLimitConfig {
  /** 是否启用（默认 true；保守默认阈值，正常使用不会触发） */
  enabled?: boolean;
  /** 单发送者限流（默认 20 条/分钟） */
  perSender?: RateLimitTierConfig;
  /** 单群限流（默认 60 条/分钟，c2c 按 sender 归组） */
  perGroup?: RateLimitTierConfig;
  /** 全局限流（默认 300 条/分钟） */
  global?: RateLimitTierConfig;
}

/** 消息接收传输方式 */
export type TransportMode = "websocket" | "webhook";

/** Webhook 传输配置 */
export interface WebhookTransportConfig {
  /** 监听路径（默认 /qqbot/webhook） */
  path?: string;
}

/**
 * QQ Bot 账户配置
 */
export interface QQBotAccountConfig {
  enabled?: boolean;
  name?: string;
  appId?: string;
  clientSecret?: string;
  clientSecretFile?: string;
  dmPolicy?: "open" | "pairing" | "allowlist" | "disabled";
  allowFrom?: string[];
  /** 消息接收传输方式：websocket（默认）| webhook */
  transport?: TransportMode;
  /** webhook 传输配置（transport="webhook" 时生效） */
  webhook?: WebhookTransportConfig;
  /** 群消息策略（默认 allowlist） */
  groupPolicy?: GroupPolicy;
  /** 群白名单（groupPolicy 为 allowlist 时生效） */
  groupAllowFrom?: string[];
  /** 群配置映射（按 groupOpenid 索引，"*" 为默认） */
  groups?: Record<string, GroupConfig>;
  /** 三层限流（sender/group/global，默认启用保守阈值） */
  rateLimit?: RateLimitConfig;
  /** 系统提示词，会添加在用户消息前面 */
  systemPrompt?: string;
  /** 是否支持 markdown 消息（默认 true，设为 false 可禁用） */
  markdownSupport?: boolean;
  /**
   * 音频格式策略配置
   * 统一管理入站（STT）和出站（上传）的音频格式转换行为
   */
  audioFormatPolicy?: AudioFormatPolicy;
  /**
   * 是否启用公网 URL 直传 QQ 平台（默认 true）
   * 启用时：公网 URL 先直传给 QQ 开放平台的富媒体 API，平台自行拉取；失败后自动 fallback 到插件下载再 Base64 上传
   * 禁用时：公网 URL 始终由插件先下载到本地，再以 Base64 上传（适用于 QQ 平台无法访问目标 URL 的场景）
   */
  urlDirectUpload?: boolean;
  /**
   * 群消息是否默认需要 @机器人才响应（默认 true）
   * 优先级低于 groups.{groupId}.requireMention 和 groups."*".requireMention
   * 设为 false 时，所有群默认无需 @ 即触发回复（仍可被群级配置覆盖）
   */
  defaultRequireMention?: boolean;
  /**
   * 群消息合并配置（账号级）
   * 启用后，群聊中快速发送的多条消息会被合并处理，而不是取消之前的任务
   * 与私聊的"插嘴"行为相反，群聊中所有消息都应该被处理
   */
  groupCoalesce?: GroupCoalesceConfig;
  /**
   * 出站消息合并回复（debounce）配置
   * 当短时间内收到多次 deliver 时，将文本合并为一条消息发送，避免消息轰炸
   */
  deliverDebounce?: DeliverDebounceConfig;
  /**
   * "正在输入"指示器配置（仅 C2C 私聊生效）
   */
  typing?: TypingIndicatorConfig;
  /**
   * 私聊入站消息防抖合并（仅 C2C 生效；群聊合并由框架 followup 队列承担）
   *
   * QQ 私聊除图片外，文件与文字只能是两条独立消息（无"文件描述"附件窗口），
   * 而 c2c turn 可插嘴——先发的文件 turn 会被随后到达的文字直接打断。
   * 启用后，同一发送者在防抖窗口内的连续消息合并为一次 dispatch，
   * 文件与伴随文字组成一个 turn。
   */
  inboundDebounce?: InboundDebounceConfig;
  /**
   * 指令面板配置（openclaw 原生指令 → QQ Bot 指令面板自动注册）
   */
  commands?: CommandsConfig;
  /**
   * 是否启用流式消息（默认 false）
   * 启用后，AI 的回复会以流式形式逐步显示在 QQ 聊天中，
   * 用户可以看到文字逐字出现的打字机效果。
   *
   * 兼容布尔值和对象格式，对齐框架 schema：
   *   - true / false         旧版布尔格式（自动转换为对象）
   *   - { mode: "partial" }  开启（对齐 StreamingMode.partial）
   *   - { mode: "off" }      关闭
   *
   * 注意：仅 C2C（私聊）支持流式消息 API。
   *
   * sendMode 控制文本下发通道（仅 mode="partial" 时生效）：
   *   - "stream"  QQ 流式打印机（默认）：同一条消息内容不断变长，打字机效果
   *   - "static"  流结束时用一条普通 sendText 发送完整文本：无打字机，
   *               partial 接收逻辑（状态机/串行/去重）保持不变，仅替换下发通道。
   *               适合不想要打字机效果、只想收到一条完整回复的场景。
   */
  streaming?: {
    mode: 'partial' | 'off';
    sendMode?: 'stream' | 'static';
  };
  /**
   * Progress Card（进度卡片）配置
   *
   * openclaw 的 progress_card 工具维护会话级多步计划（≤50 步 checklist），
   * agent 每次更新卡片时，插件在 QQ 聊天里发送一条 checklist 快照消息：
   *   📋 进度 1/4
   *   ✅ 分析现有包结构
   *   ▸ pack 8.0(覆盖 8.0.tar, 沿用现有 logs.txt)
   *   ▢ 运行回归测试
   *   ▢ 清理临时文件
   *
   * QQ 无消息编辑 API（telegram 是同一条消息反复 edit），只能逐条发送快照；
   * 卡片消息**只走被动回复**（配额不足即丢弃，绝不烧主动消息预算），
   * 并为最终回复保留被动配额槽。
   */
  progressCard?: ProgressCardConfig;
  /**
   * STT (语音转文字) 历史遗留配置块（整块被忽略，详见 STTChannelConfig）
   */
  stt?: STTChannelConfig;
  /**
   * User-Agent 尾部追加内容（用于私有化部署标识等场景）
   * 追加在 `QQBotPlugin/{version} (Node/{nodeVersion}; {os}; OpenClaw/{version})` 之后
   */
  userAgentSuffix?: string;
  /**
   * 通道能力开关（issue #123）。
   *
   * ⚠️ **配置面是唯一的**：`channels.qqbot.capabilities.inlineButtons` 与
   * `channels.qqbot.accounts.<id>.capabilities.inlineButtons` 两处都合法，
   * 账号级覆盖通道级（`??` 链）。默认 `all`（按钮全开，与 2026-11 之前的行为一致）。
   *
   * 判定口径与出站渲染的**同一份**结论必须同源——见
   * `src/config.ts` 的 `resolveQQBotInlineButtonsScope` /
   * `isQQBotInlineButtonsEnabledForTarget`。
   */
  capabilities?: QQBotCapabilities;
}

/**
 * QQ Bot 通道能力开关
 *
 * `inlineButtons` —— 内联按钮（QQ 原生 keyboard）的作用域。
 *
 * 取值与框架 Telegram 侧的 `capabilities.inlineButtons` **同形**
 * （`off | dm | group | all | allowlist`），便于两个通道的配置心智一致：
 * - `off` —— 完全关闭：不向模型声明按钮能力、不给按钮指导、出站不渲染按钮
 * - `dm` —— 仅私聊（c2c）
 * - `group` —— 仅群
 * - `all` —— 全部（**默认**，保持 2026-11 之前的行为）
 * - `allowlist` —— 仅白名单会话（群 openid ∈ `groupAllowFrom` / 私聊 openid ∈ `allowFrom`）
 */
export type QQBotInlineButtonsScope = 'off' | 'dm' | 'group' | 'all' | 'allowlist';

export interface QQBotCapabilities {
  inlineButtons?: QQBotInlineButtonsScope;
}

/**
 * 出站消息合并回复配置
 */
export interface DeliverDebounceConfig {
  /**
   * 是否启用合并回复（默认 true）
   */
  enabled?: boolean;
  /**
   * 合并窗口时长（毫秒），在此时间内的连续 deliver 会被合并
   * 默认 1500ms
   */
  windowMs?: number;
  /**
   * 最大等待时长（毫秒），从第一条 deliver 开始计算，超过此时间强制发送
   * 防止持续有新 deliver 导致一直不发送
   * 默认 8000ms
   */
  maxWaitMs?: number;
  /**
   * 合并文本之间的分隔符
   * 默认 "\n\n---\n\n"
   */
  separator?: string;
}

/**
 * Progress Card（进度卡片）配置
 *
 * agent 调 progress_card 工具更新会话级计划卡片时，插件把 checklist 快照
 * 作为独立 QQ 消息逐条发送（QQ 无消息编辑 API，做不到 telegram 的单条
 * 反复编辑）。卡片消息只走被动回复，不烧主动预算。
 */
export interface ProgressCardConfig {
  /**
   * 总开关（默认 true；false = 整个功能关闭）
   */
  enabled?: boolean;
  /**
   * 生效范围（默认 'c2c'）：
   * - 'c2c'   仅私聊发送卡片（默认）
   * - 'group' 仅群聊（群被动锚点 TTL 仅 5min，卡片需显式开启）
   * - 'both'  私聊 + 群聊
   */
  scope?: 'c2c' | 'group' | 'both';
  /**
   * 两次卡片消息的最小间隔毫秒（默认 1500，防抖级——仅拦工具密集期的
   * 连击，正常步骤节奏不受影响；agent 每次实际更新卡片都会触发）
   */
  minIntervalMs?: number;
  /**
   * 每个 turn 最多发送的卡片条数（默认 3，保险丝——反应式配额下本地
   * 无被动次数门（平台实测不执行），正文可达性由 passiveOnly + 平台
   * 拒绝的转主动兜底保证，此值仅防工具密集期刷屏）
   */
  maxPerTurn?: number;
  /**
   * checklist 最多渲染行数（默认 8；超出时压缩为 "✅ N/M done" 头 +
   * 完成尾部 + 当前步 + 待办尾部，与 telegram 文本模式同源渲染器）
   */
  maxLines?: number;
}

/**
 * "正在输入"指示器配置
 *
 * QQ 客户端行为：退出聊天界面再进入后，指示器会消失，只有收到新的
 * input_notify 推送才会重新显示，因此处理期间需要周期性续期。
 *
 * 配额口径（反应式模型）：typing（msg_type=6）不占回复额度（平台探针
 * 实测），仅做锚点存活探测——过期/判死后转不带 msg_id 发送，续期不中断。
 *
 * 中间消息：机器人发出消息（如思维链中间输出）后，QQ 客户端会终止
 * 指示器显示。若框架任务仍在进行，插件会在消息发出 5 秒后补发一次
 * 续期；若是最终回复（任务完成），则不再补发。
 */
export interface TypingIndicatorConfig {
  /**
   * 是否启用指示器（默认 true）
   */
  enabled?: boolean;
  /**
   * 续期间隔（毫秒），默认 20000
   * 受 QPS 限制，低于 20000 会被钳制到 20000
   */
  intervalMs?: number;
}

/**
 * 私聊入站消息防抖合并配置（仅 C2C 生效）
 */
export interface InboundDebounceConfig {
  /**
   * 是否启用防抖合并（默认 true）
   *
   * 窗口自同发送者的最后一条消息起算（滑动窗口，框架硬上限为
   * debounceMs × 5）。代价：每条私聊消息的 dispatch 固定延后一个窗口。
   */
  enabled?: boolean;
  /**
   * 防抖窗口毫秒数，解析优先级：
   * 1. 本值（显式配置，0 = 关闭）
   * 2. openclaw 框架 messages.inbound.byChannel.qqbot / messages.inbound.debounceMs
   * 3. 默认 3000
   *
   * 钳制范围 [0, 60000]。
   */
  debounceMs?: number;
}

/**
 * 音频格式策略：控制哪些格式可跳过转换
 */
export interface AudioFormatPolicy {
  /**
   * STT 模型直接支持的音频格式（入站：跳过 SILK→WAV 转换）
   * 如果 STT 服务支持直接处理某些格式（如 silk/amr），可将其加入此列表
   * 例如: [".silk", ".amr", ".wav", ".mp3", ".ogg"]
   * 默认为空（所有语音都先转换为 WAV 再送 STT）
   */
  sttDirectFormats?: string[];
  /**
   * QQ 平台支持直传的音频格式（出站：跳过→SILK 转换）
   * 默认为 [".wav", ".mp3", ".silk"]（QQ Bot API 原生支持的三种格式）
   * 仅当需要覆盖默认值时才配置此项
   */
  uploadDirectFormats?: string[];
  /**
   * 是否启用语音转码（默认 true）
   * 设为 false 可在环境无 ffmpeg 时跳过转码，直接以文件形式发送
   * 当禁用时，非原生格式的音频会 fallback 到 sendDocument（文件发送）
   */
  transcodeEnabled?: boolean;
}

/**
 * STT (语音转文字) 配置块——历史遗留形状
 *
 * 2026-10-04 起整块被忽略（含历史行为开关 enabled/asrFallback 与旧凭证
 * 键）：STT 启停只由框架 `tools.media.models`（capabilities 含 "audio" 的
 * 条目）+ `tools.media.audio.enabled` 控制。本接口仅为遗留检测
 * （hasLegacySttConfig + 一次性迁移提示）保留键的类型形状。
 */
export interface STTChannelConfig {
  /** @deprecated 2026-10 起忽略——STT 配置统一走框架 tools.media.models */
  provider?: string;
  /** @deprecated 同上 */
  baseUrl?: string;
  /** @deprecated 同上 */
  apiKey?: string;
  /** @deprecated 同上 */
  model?: string;
}

/**
 * 富媒体附件
 */
export interface MessageAttachment {
  content_type: string;  // 如 "image/png"
  filename?: string;
  height?: number;
  width?: number;
  size?: number;
  url: string;
  voice_wav_url?: string;  // QQ 提供的 WAV 格式语音直链，有值时优先使用以避免 SILK→WAV 转换
  asr_refer_text?: string; // QQ 事件内置 ASR 语音识别文本
}

/**
 * C2C 消息事件
 *
 * @deprecated QQ 平台事件形状请用框架 SDK 的对应事件类型；本插件内部不使用。
 * 保留仅为兼容旧标注。
 */
export interface C2CMessageEvent {
  author: {
    id: string;
    union_openid: string;
    user_openid: string;
  };
  content: string;
  id: string;
  timestamp: string;
  message_scene?: {
    source: string;
    /** ext 数组，可能包含 ref_msg_idx=REFIDX_xxx（引用的消息）和 msg_idx=REFIDX_xxx（自身索引） */
    ext?: string[];
  };
  attachments?: MessageAttachment[];
  /** 消息类型，参见 MSG_TYPE_* */
  message_type?: number;
  /** 消息元素列表，引用消息时 [0] 为被引用的原始消息 */
  msg_elements?: MsgElement[];
}

/**
 * 频道 AT 消息事件
 *
 * @deprecated QQ 平台事件形状请用框架 SDK 的对应事件类型；本插件内部不使用。
 * 保留仅为兼容旧标注。
 */
export interface GuildMessageEvent {
  id: string;
  channel_id: string;
  guild_id: string;
  content: string;
  timestamp: string;
  author: {
    id: string;
    username?: string;
    bot?: boolean;
  };
  member?: {
    nick?: string;
    joined_at?: string;
  };
  attachments?: MessageAttachment[];
}

/** 消息元素结点，引用消息时 msg_elements[0] 为被引用的原始消息 */
export interface MsgElement {
  /** 消息索引标识 */
  msg_idx?: string;
  /** 消息类型，参见 MSG_TYPE_* 常量 */
  message_type?: number;
  /** 文本内容 */
  content?: string;
  /** 附件列表 */
  attachments?: MessageAttachment[];
  /** 嵌套消息元素（引用消息场景下可能存在） */
  msg_elements?: MsgElement[];
}

/**
 * 群聊 AT 消息事件
 *
 * @deprecated QQ 平台事件形状请用框架 SDK 的对应事件类型；本插件内部不使用。
 * 保留仅为兼容旧标注。
 */
export interface GroupMessageEvent {
  author: {
    id: string;
    member_openid: string;
    username?: string;
    bot?: boolean;
  };
  content: string;
  id: string;
  timestamp: string;
  group_id: string;
  group_openid: string;
  message_scene?: {
    source: string;
    ext?: string[];
  };
  attachments?: MessageAttachment[];
  /** @提及列表 */
  mentions?: Array<{
    scope?: "all" | "single";
    id?: string;
    user_openid?: string;
    member_openid?: string;
    nickname?: string;
    bot?: boolean;
    /** 是否 @机器人自身 */
    is_you?: boolean;
  }>;
  /** 消息类型，参见 MSG_TYPE_* */
  message_type?: number;
  /** 消息元素列表，引用消息时 [0] 为被引用的原始消息 */
  msg_elements?: MsgElement[];
}

/**
 * 按钮交互事件（INTERACTION_CREATE，2026-07 官方扩容为统一「互动事件」）
 */
export interface InteractionEvent {
  /** 事件 ID，用于回应交互（PUT /interactions/{id}） */
  id: string;
  /**
   * 互动类型：11=消息按钮 12=单聊快捷菜单（这两类需 ack）
   * 13=消息反馈 14=清空会话 15=进出故事集 16=切换模型（QQ 官方智能体平台）
   * 18=用户授权 19=群授权 20=群授权状态变更（主动推送授权，无需 ack）
   */
  type: number;
  /** 场景：c2c / group / guild */
  scene?: string;
  /** 场景类型：0=频道 1=群聊 2=单聊 */
  chat_type?: number;
  /** 触发时间 RFC3339 */
  timestamp?: string;
  /** 频道 openid（仅频道场景） */
  guild_id?: string;
  /** 子频道 openid（仅频道场景） */
  channel_id?: string;
  /** 单聊用户 openid（仅 c2c 场景） */
  user_openid?: string;
  /** 群 openid（仅群聊场景） */
  group_openid?: string;
  /** 群内触发用户 openid（仅群聊场景） */
  group_member_openid?: string;
  version: number;
  /** 机器人 AppID */
  application_id?: string;
  data: {
    /** 与外层 type 含义一致 */
    type: number;
    resolved: {
      /** 按钮 action.data 值 */
      button_data?: string;
      /** 按钮 id */
      button_id?: string;
      /** 操作用户 userid（仅频道场景） */
      user_id?: string;
      /** 自定义菜单 id（仅菜单场景） */
      feature_id?: string;
      /** 操作的消息 id（频道场景为消息 OpenID；消息反馈场景为机器人消息 ID） */
      message_id?: string;
      /** 反馈选项（type=13）：LIKE=点赞, UNLIKE=点踩 */
      feedback_opt?: string;
      /** 反馈选项是否选中（type=13） */
      checked?: number;
      /** 操作类型（type=15 故事集：ENTER_STORY/QUIT_STORY；type=16 切换模型） */
      action?: string;
      /** 消息场景信息（type=13） */
      message_scene?: { ext?: string[] };
      /** 授权数据（type=18/19/20） */
      authorize_data?: InteractionAuthorizeData;
      /** 配置更新：群消息模式 "mention"=@机器人时激活 "always"=总是激活 */
      require_mention?: string;
      /** 配置更新：群消息策略 */
      group_policy?: GroupPolicy;
      /** 配置更新：@文本的名称提及BOT名，多个使用,分隔 */
      mention_patterns?: string;
    };
  };
}

/**
 * 主动推送授权数据（INTERACTION_CREATE type=18/19/20）。
 * 注意：平台不携带授权结果（开/关），仅有操作场景与范围。
 */
export interface InteractionAuthorizeData {
  /** 授权操作场景。setting=资料页设置, dialog=弹窗授权 */
  opt_scene?: string;
  /** 授权范围。c2c_push=C2C 主动消息推送, group_push=群主动消息推送 */
  scope?: string;
}

// ---- Keyboard 类型 ----

/**
 * 按钮 Action 类型
 * 0=跳转链接  1=回调型(INTERACTION_CREATE)  2=指令型(直接发文本)  3=mqqapi
 */
export type KeyboardActionType = 0 | 1 | 2 | 3;

/**
 * 按钮权限
 *
 * 语义以 QQ 开放平台官方文档为准（`action.permission.type`）：
 *   0 = 指定用户（须同时下发 `specify_user_ids`）
 *   1 = 管理员
 *   2 = 所有人
 *
 * ⚠️ 历史坑：本文件此前把这个字段的注释写反了（把「指定用户」标成
 * 「全体」、把「所有人」标成「按钮指定」），与官方定义完全相反。
 * 按错误注释理解的下游代码把 `type: 2` 误当成「仅指定用户可见」，
 * 实际下发的是「所有人可见可点」。修正注释不等于修正行为——见
 * `KEYBOARD_PERMISSION_*` 常量与下方说明。
 */
export interface KeyboardPermission {
  /** 0=指定用户  1=管理员  2=所有人 */
  type: 0 | 1 | 2 | 3;
  specify_role_ids?: string[];
  specify_user_ids?: string[];
}

/**
 * `action.permission.type` = 所有人（官方定义）。
 *
 * 本插件所有内置按钮（审批 / ask_user / secret-input）当前统一使用该值。
 * 语义上是「群内所有成员可见可点」——**不是**「仅发起者可见」。
 *
 * 为什么不改成 `type: 0`（指定用户）：框架的 approval request 只带
 * `turnSourceTo`（会话目标），**不含发起者 openid**；按钮渲染阶段拿不到
 * 「谁触发了这次审批」，若下发 `specify_user_ids` 就必须猜一个 openid，
 * 猜错会导致**目标用户也看不到按钮**（比越权更严重：审批卡片直接失效）。
 *
 * 实际越权面由**点击时的操作者鉴权**兜底，而非按钮可见性：
 * - 审批：`approval-capability.ts` 的 `authorizeActorAction` 按 `allowFrom` 校验
 *   点击者身份，非授权者的点击被框架侧拒绝。
 * - ask_user：走 `qqbot:qm:` 回调前缀，问题选项绑定具体 questionId。
 *
 * 待办：若未来框架在 approval request 中提供发起者标识（当前框架版本
 * 均未提供），应改为 `type: 0` + `specify_user_ids`，把可见性收窄到
 * 发起者。届时需同步改 `tests/keyboard-permission-semantics.test.ts`。
 */
export const KEYBOARD_PERMISSION_EVERYONE = 2 as const;

/**
 * `action.permission.type` = 管理员（官方定义）。
 * 保留给未来「仅管理员可操作」的场景（如群管理类审批）。
 */
export const KEYBOARD_PERMISSION_ADMIN = 1 as const;

/**
 * `action.permission.type` = 指定用户（官方定义），须配 `specify_user_ids`。
 * 当前插件**未使用**——发起者 openid 在按钮渲染阶段不可得（见
 * `KEYBOARD_PERMISSION_EVERYONE` 说明）。
 */
export const KEYBOARD_PERMISSION_SPECIFIED_USERS = 0 as const;

/** 二次确认弹窗 */
export interface KeyboardModal {
  content: string;
  confirm_text?: string;
  cancel_text?: string;
}

/** 按钮 Action */
export interface KeyboardAction {
  type: KeyboardActionType;
  /** 回调数据 / URL / 指令文本（按 type 语义不同） */
  data: string;
  /** true = 点击后直接发出（Enter）*/
  enter?: boolean;
  /** 仅指令型（type=2）：是否把指令发到输入框（reply=true）还是静默发出 */
  reply?: boolean;
  /** 可见性控制（官方语义：0=指定用户 1=管理员 2=所有人） */
  permission: KeyboardPermission;
  click_limit?: number;
  unsupport_tips?: string;
  modal?: KeyboardModal;
}

/** 按钮渲染数据 */
export interface KeyboardRenderData {
  label: string;
  visited_label: string;
  /** 0=灰色线框  1=蓝色线框  2=推荐回复专用  3=红色字体  4=蓝色背景 */
  style: 0 | 1 | 2 | 3 | 4;
}

/**
 * 单个按钮
 *
 * `render_data` 与 `action` 为**必填**——与 QQ SDK 的 `InlineKeyboard`
 * 结构严格一致（`@tencent-connect/qqbot-nodejs` 的
 * `protocol/types.d.ts`）。此前两者可选，导致本插件的键盘类型无法直接
 * 交给 SDK 的 `bot.send({ keyboard })`，只能在边界处做强制转换。
 */
export interface KeyboardButton {
  id: string;
  render_data: KeyboardRenderData;
  action: KeyboardAction;
  group_id?: string;
}

/** 一行按钮 */
export interface KeyboardRow {
  buttons: KeyboardButton[];
}

/** CustomKeyboard（自定义按钮内容） */
export interface CustomKeyboard {
  rows: KeyboardRow[];
}

/** MessageKeyboard（keyboard / prompt_keyboard.keyboard 共用） */
export interface MessageKeyboard {
  /** 模板 ID（与 content 二选一） */
  id?: string;
  /** 自定义内容 */
  content?: CustomKeyboard;
}

/**
 * Inline Keyboard（消息内嵌按钮）
 *
 * 发送字段：keyboard
 * JSON: { "keyboard": { "id": "...", "content": { "rows": [...] } } }
 *
 * 注：`content` 在 SDK 侧是可选的（可只给 `id` 引用平台模板），本插件
 * 始终走「自定义 content」路线，故这里的 `content` 必填。
 */
export type InlineKeyboard = {
  content: CustomKeyboard;
};

/**
 * WebSocket 事件负载
 *
 * @deprecated 请用框架 SDK 的 WebSocket 事件类型；本插件内部不使用。
 * 保留仅为兼容旧标注。
 */
export interface WSPayload {
  op: number;
  d?: unknown;
  s?: number;
  t?: string;
}



// ---- 流式消息常量 ----

/** 流式消息输入模式 */
export const StreamInputMode = {
  /** 每次发送的 content_raw 替换整条消息内容 */
  REPLACE: "replace",
} as const;
export type StreamInputMode = (typeof StreamInputMode)[keyof typeof StreamInputMode];

/** 流式消息输入状态 */
export const StreamInputState = {
  /** 正文生成中 */
  GENERATING: 1,
  /** 正文生成结束（终结状态） */
  DONE: 10,
} as const;
export type StreamInputState = (typeof StreamInputState)[keyof typeof StreamInputState];

/** 流式消息内容类型 */
export const StreamContentType = {
  MARKDOWN: "markdown",
} as const;
export type StreamContentType = (typeof StreamContentType)[keyof typeof StreamContentType];

/**
 * 流式消息请求体
 * 对应 StreamReq proto
 *
 * @deprecated 请用框架自己的流式类型；本插件内部不使用。
 * 保留仅为兼容旧标注。
 */
export interface StreamMessageRequest {
  /** 输入模式 */
  input_mode: StreamInputMode;
  /** 输入状态 */
  input_state: StreamInputState;
  /** 内容类型 */
  content_type: StreamContentType;
  /** markdown 内容 */
  content_raw: string;
  /** 事件 ID */
  event_id: string;
  /** 原始消息 ID */
  msg_id: string;
  /** 流式消息 ID，首次发送后返回，后续分片需携带 */
  stream_msg_id?: string;
  /** 递增序号 */
  msg_seq: number;
  /** 同一条流式会话内的发送索引，从 0 开始，每次发送前递增；新流式会话重新从 0 开始 */
  index: number;
}


