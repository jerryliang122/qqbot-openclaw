/**
 * OpenClaw Plugin SDK 类型声明
 * 
 * 此文件为 openclaw/plugin-sdk 模块提供 TypeScript 类型声明
 * 仅包含本项目实际使用的类型和函数
 */

declare module "openclaw/plugin-sdk" {
  // ============ 配置类型 ============

  /**
   * OpenClaw 主配置对象
   */
  export interface OpenClawConfig {
    /** 频道配置 */
    channels?: import('./types.channels-2ARZmGtj.js').ChannelsConfig;
    /** 其他配置字段 */
    [key: string]: unknown;
  }

  // ============ 插件运行时 ============

  /**
   * 插件运行时接口
   * 注意：channel 属性设为 any 是因为 SDK 内部类型非常复杂，
   * 且会随 SDK 版本变化。实际使用时 SDK 会提供正确的运行时类型。
   */
  export interface PluginRuntime {
    /** OpenClaw 框架版本号，如 "2026.3.31" */
    version: string;
    /** 配置访问（运行时 config 在 config.current()，非顶层 getConfig()） */
    config?: {
      /** 获取当前运行时配置快照（只读） */
      current(): OpenClawConfig;
    };
    /** Channel 接口 */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    channel?: any;
    /** 结构化日志（框架自动追加 channel 前缀） */
    logging: {
      shouldLogVerbose: () => boolean;
      getChildLogger: (
        bindings?: Record<string, unknown>,
        opts?: { level?: string },
      ) => RuntimeLogger;
    };
    /** 其他运行时方法（不要假设 getConfig/getDataDir/setConfig 可用） */
    [key: string]: unknown;
  }

  /** 结构化日志器 */
  export interface RuntimeLogger {
    debug?: (message: string, meta?: Record<string, unknown>) => void;
    info: (message: string, meta?: Record<string, unknown>) => void;
    warn: (message: string, meta?: Record<string, unknown>) => void;
    error: (message: string, meta?: Record<string, unknown>) => void;
  }

  // ============ 插件 API ============

  /**
   * Agent Tool 执行结果
   */
  export interface AgentToolResult {
    content: Array<{ type: "text"; text: string }>;
    details?: unknown;
  }

  /**
   * Agent Tool 定义
   */
  export interface AnyAgentTool {
    name: string;
    label?: string;
    description: string;
    parameters: unknown;
    execute: (toolCallId: string, params: unknown) => Promise<AgentToolResult> | AgentToolResult;
  }

  /**
   * 工具工厂上下文（registerTool 工厂形式）
   *
   * 框架在装配当前 run 的工具面（或缓存描述符路径下的每次执行）时调用
   * 工厂，ctx 携带 run 级会话信息——其中 deliveryContext 是框架按当前
   * run 的 sessionCtx 派生的可信投递路由（2026-09-23 修复：延迟/排队
   * turn 中 ALS 请求上下文失效时，工具由此回退解析会话目标）。
   * 仅声明本项目实际使用的字段，其余字段经索引签名透传。
   */
  export interface PluginToolFactoryContext {
    config?: OpenClawConfig;
    runtimeConfig?: OpenClawConfig;
    agentId?: string;
    sessionKey?: string;
    sessionId?: string;
    messageChannel?: string;
    agentAccountId?: string;
    /** 可信投递路由：{ channel, to, accountId, threadId? } */
    deliveryContext?: { channel?: string; to?: string; accountId?: string; threadId?: string };
    /** 当前入站 turn 的平台原生会话 ID */
    nativeChannelId?: string;
    /** 当前入站 turn 的发送者 ID（运行时提供，非工具参数） */
    requesterSenderId?: string;
    assertInvocationCurrent?: () => void;
    assertInputCommitAllowed?: () => void;
    [key: string]: unknown;
  }

  /**
   * Tool 注册选项
   */
  export interface ToolRegistrationOptions {
    name?: string;
    names?: string[];
    optional?: boolean;
  }

  /**
   * OpenClaw 插件 API
   */
  export interface OpenClawPluginApi {
    /** 运行时实例 */
    runtime: PluginRuntime;
    /** 当前配置 */
    config: OpenClawConfig;
    /** 日志 */
    logger: {
      info?: (msg: string) => void;
      warn?: (msg: string) => void;
      error?: (msg: string) => void;
      debug?: (msg: string) => void;
    };
    /** 注册频道 */
    registerInteractiveHandler?(registration: {
      channel: string;
      namespace: string;
      handler: (ctx: unknown) => Promise<{ handled: boolean }>;
    }): void;
    registerChannel<TAccount = unknown>(options: { plugin: ChannelPlugin<TAccount> }): void;
    /**
     * 注册工具。支持两种形式：
     * - 静态定义（AnyAgentTool）
     * - 工厂函数：每次工具装配/执行时由框架调用，ctx 携带 run 级
     *   deliveryContext 等会话信息（推荐需要感知当前会话的工具使用）
     */
    registerTool(
      tool:
        | AnyAgentTool
        | ((ctx: PluginToolFactoryContext) => AnyAgentTool | AnyAgentTool[] | null | undefined),
      opts?: ToolRegistrationOptions,
    ): void;
    /** 其他 API 方法 */
    [key: string]: unknown;
  }

  // ============ 插件配置 Schema ============

  /**
   * 空的插件配置 Schema
   */
  export function emptyPluginConfigSchema(): unknown;

  // ============ 频道插件 ============

  /**
   * 频道插件 Meta 信息
   */
  export interface ChannelPluginMeta {
    id: string;
    label: string;
    selectionLabel?: string;
    docsPath?: string;
    blurb?: string;
    order?: number;
    [key: string]: unknown;
  }

  /**
   * 频道插件能力配置
   */
  export interface ChannelPluginCapabilities {
    chatTypes?: ("direct" | "group" | "channel")[];
    media?: boolean;
    reactions?: boolean;
    threads?: boolean;
    blockStreaming?: boolean;
    [key: string]: unknown;
  }

  /**
   * 账户描述
   */
  export interface AccountDescription {
    accountId: string;
    name?: string;
    enabled: boolean;
    configured: boolean;
    tokenSource?: string;
    [key: string]: unknown;
  }

  /**
   * 频道插件配置接口（泛型）
   */
  export interface ChannelPluginConfig<TAccount> {
    listAccountIds: (cfg: OpenClawConfig) => string[];
    resolveAccount: (cfg: OpenClawConfig, accountId?: string | null) => TAccount;
    defaultAccountId: (cfg: OpenClawConfig) => string;
    setAccountEnabled?: (ctx: { cfg: OpenClawConfig; accountId: string; enabled: boolean }) => OpenClawConfig;
    deleteAccount?: (ctx: { cfg: OpenClawConfig; accountId: string }) => OpenClawConfig;
    isConfigured?: (account: TAccount | undefined) => boolean;
    describeAccount?: (account: TAccount | undefined) => AccountDescription;
    [key: string]: unknown;
  }

  /**
   * Setup 输入参数（扩展类型以支持 QQBot 特定字段）
   */
  export interface SetupInput {
    token?: string;
    tokenFile?: string;
    useEnv?: boolean;
    name?: string;
    [key: string]: unknown;
  }

  /**
   * 频道插件 Setup 接口
   */
  export interface ChannelPluginSetup {
    resolveAccountId?: (ctx: { accountId?: string }) => string;
    applyAccountName?: (ctx: { cfg: OpenClawConfig; accountId: string; name: string }) => OpenClawConfig;
    validateInput?: (ctx: { input: SetupInput }) => string | null;
    applyConfig?: (ctx: { cfg: OpenClawConfig; accountId: string; input: SetupInput }) => OpenClawConfig;
    applyAccountConfig?: (ctx: { cfg: OpenClawConfig; accountId: string; input: SetupInput }) => OpenClawConfig;
    [key: string]: unknown;
  }

  /**
   * 消息目标解析结果
   */
  export interface NormalizeTargetResult {
    ok: boolean;
    to?: string;
    error?: string;
  }

  /**
   * 目标解析器
   */
  export interface TargetResolver {
    looksLikeId?: (id: string) => boolean;
    hint?: string;
  }

  /**
   * 频道插件 Messaging 接口
   */
  export interface ChannelPluginMessaging {
    normalizeTarget?: (target: string) => string | undefined;
    targetResolver?: TargetResolver;
    [key: string]: unknown;
  }

  /**
   * 发送文本结果
   */
  export interface SendTextResult {
    channel: string;
    messageId?: string;
    error?: Error;
  }

  /**
   * 发送文本上下文
   */
  export interface SendTextContext {
    to: string;
    text: string;
    accountId?: string;
    replyToId?: string;
    cfg: OpenClawConfig;
  }

  /**
   * 发送媒体上下文
   */
  export interface SendMediaContext {
    to: string;
    text?: string;
    mediaUrl?: string;
    accountId?: string;
    replyToId?: string;
    cfg: OpenClawConfig;
  }

  /**
   * 频道插件 Outbound 接口
   *
   * ⚠️ 本段是**本地 ambient 影子类型**（openclaw 发布包未提供裸
   * `openclaw/plugin-sdk` 子路径的 .d.ts）。真实契约以安装包里的
   * `openclaw/plugin-sdk/channel-core` 为准——本仓库实际装配走的是该真实
   * 子路径（`src/channel.ts` 从 `openclaw/plugin-sdk/channel-core` 导入
   * `createChatChannelPlugin`），本段只用于本仓零散引用。
   * 钉版 2026.12.10 的真实 `ChannelOutboundAdapter`：
   * `deliveryMode: "direct" | "gateway" | "hybrid"`（**没有 "queued"**），
   * `resolveTarget` 为**同步**钩子（返回 `{ok:true,to} | {ok:false,error}`，
   * 不是 Promise）。
   */
  export interface ChannelPluginOutbound {
    deliveryMode?: "direct" | "gateway" | "hybrid";
    chunker?: (text: string, limit: number) => string[];
    chunkerMode?: "markdown" | "plain";
    textChunkLimit?: number;
    sendText?: (ctx: SendTextContext) => Promise<SendTextResult>;
    sendMedia?: (ctx: SendMediaContext) => Promise<SendTextResult>;
    /**
     * 出站目标白名单闸门（钉版 2026.12.10）：core 在插件不实现该钩子时
     * 只看 `to` 非空即放行，通道的 allowFrom / groupAllowFrom 不参与
     * 出站判定。同步返回；放行时必须原样回传 `to`。
     */
    resolveTarget?: (params: {
      cfg?: OpenClawConfig;
      to?: string;
      allowFrom?: string[];
      accountId?: string | null;
      mode?: "explicit" | "implicit" | "heartbeat";
    }) =>
      | { ok: true; to: string }
      | { ok: false; error: Error };
    [key: string]: unknown;
  }

  /**
   * 账户状态
   */
  export interface AccountStatus {
    running?: boolean;
    connected?: boolean;
    lastConnectedAt?: number;
    lastError?: string;
    [key: string]: unknown;
  }

  /**
   * Gateway 启动上下文
   */
  export interface GatewayStartContext<TAccount = unknown> {
    account: TAccount;
    accountId: string;
    abortSignal: AbortSignal;
    cfg: OpenClawConfig;
    log?: {
      info: (msg: string) => void;
      warn: (msg: string) => void;
      error: (msg: string) => void;
      debug: (msg: string) => void;
    };
    getStatus: () => AccountStatus;
    setStatus: (status: AccountStatus) => void;
    [key: string]: unknown;
  }

  /**
   * Gateway 登出上下文
   */
  export interface GatewayLogoutContext {
    accountId: string;
    cfg: OpenClawConfig;
    [key: string]: unknown;
  }

  /**
   * Gateway 登出结果
   */
  export interface GatewayLogoutResult {
    ok: boolean;
    cleared: boolean;
    updatedConfig?: OpenClawConfig;
    error?: string;
  }

  /**
   * 频道插件 Gateway 接口
   */
  export interface ChannelPluginGateway<TAccount = unknown> {
    startAccount?: (ctx: GatewayStartContext<TAccount>) => Promise<void>;
    logoutAccount?: (ctx: GatewayLogoutContext) => Promise<GatewayLogoutResult>;
    [key: string]: unknown;
  }

  // ============ 群消息适配器 ============

  /** 群消息策略适配器（resolveRequireMention / resolveToolPolicy / resolveGroupIntroHint） */
  export interface ChannelGroupAdapter {
    /** 是否需要 @机器人才响应 */
    resolveRequireMention?: (ctx: { cfg: OpenClawConfig; accountId?: string; groupId: string }) => boolean | undefined;
    /** 群聊 AI 工具使用范围 */
    resolveToolPolicy?: (
      ctx: { cfg: OpenClawConfig; accountId?: string; groupId: string; senderId?: string }
    ) =>
      | "full"
      | "restricted"
      | "none"
      | GroupToolPolicyConfig
      | undefined;
    /** 平台特有的群聊行为提示 */
    resolveGroupIntroHint?: (ctx: { cfg: OpenClawConfig; accountId?: string; groupId: string }) => string | undefined;
    /** 其他适配器方法 */
    [key: string]: unknown;
  }

  /** 工具策略配置（用于把 none/restricted/full 映射为 allow/deny） */
  export type GroupToolPolicyConfig = {
    allow: string[];
    deny?: string[];
  };

  /** @mention 检测与清理适配器（stripMentionText / detectWasMentioned） */
  export interface ChannelMentionAdapter {
    /** 清理 @mention 文本：平台格式→可读格式，去除 @机器人自身 */
    stripMentionText?: (text: string, mentions?: Array<{ member_openid?: string; nickname?: string; is_you?: boolean }>) => string;
    /** stripMentions：框架回调型（一次性拿到 text + ctx） */
    stripMentions?: (params: { text: string; ctx: unknown }) => string;
    /** 检测当前消息是否 @了机器人 */
    detectWasMentioned?: (ctx: {
      eventType?: string;
      mentions?: Array<{ is_you?: boolean; bot?: boolean }>;
      content?: string;
      mentionPatterns?: string[];
    }) => boolean;
    /** 其他适配器方法 */
    [key: string]: unknown;
  }

  /** 状态摘要构建（仅覆盖当前项目用到的字段） */
  export interface ChannelPluginStatus {
    defaultRuntime: Record<string, unknown>;
    buildChannelSummary?: (ctx: { snapshot: any }) => Record<string, unknown>;
    buildAccountSnapshot?: (ctx: { account: any; runtime: any }) => Record<string, unknown>;
    [key: string]: unknown;
  }

  /**
   * 频道插件接口（泛型）
   */
  export interface ChannelPlugin<TAccount = unknown> {
    /** 插件 ID */
    id: string;
    /** 插件 Meta 信息 */
    meta?: ChannelPluginMeta;
    /** 插件版本 */
    version?: string;
    /** 插件能力 */
    capabilities?: ChannelPluginCapabilities;
    /** 重载配置 */
    reload?: { configPrefixes?: string[] };
    /** 配置方法 */
    config?: ChannelPluginConfig<TAccount>;
    /** Setup 方法 */
    setup?: ChannelPluginSetup;
    /** Messaging 配置 */
    messaging?: ChannelPluginMessaging;
    /** Outbound 配置 */
    outbound?: ChannelPluginOutbound;
    /** Gateway 配置 */
    gateway?: ChannelPluginGateway<TAccount>;
    /** 群消息策略适配器 */
    groups?: ChannelGroupAdapter;
    /** @mention 检测与清理适配器 */
    mentions?: ChannelMentionAdapter;
    /** 状态摘要构建（可选） */
    status?: ChannelPluginStatus;
    /** 启动函数 */
    start?: (runtime: PluginRuntime) => void | Promise<void>;
    /** 停止函数 */
    stop?: () => void | Promise<void>;
    /** deliver 函数 - 发送消息 */
    deliver?: (ctx: unknown) => Promise<unknown>;
    /** 其他插件属性 */
    [key: string]: unknown;
  }

  // ============ 配置辅助函数 ============

  /**
   * 将账户名称应用到频道配置段
   */
  export function applyAccountNameToChannelSection(ctx: {
    cfg: OpenClawConfig;
    channelKey: string;
    accountId: string;
    name?: string;
  }): OpenClawConfig;

  /**
   * 从配置段删除账户
   */
  export function deleteAccountFromConfigSection(ctx: {
    cfg: OpenClawConfig;
    sectionKey: string;
    accountId: string;
    clearBaseFields?: string[];
  }): OpenClawConfig;

  /**
   * 设置账户启用状态
   */
  export function setAccountEnabledInConfigSection(ctx: {
    cfg: OpenClawConfig;
    sectionKey: string;
    accountId: string;
    enabled: boolean;
    allowTopLevel?: boolean;
  }): OpenClawConfig;

  // ============ 群访问策略引擎（核心框架标准） ============

  /** 群组访问策略类型："open" | "disabled" | "allowlist" */
  export type GroupPolicy = "open" | "disabled" | "allowlist";

  // ⚠️ 此处**不**声明 `evaluateMatchedGroupAccessForPolicy`：该函数在已安装的
  // openclaw 包里**完全不存在**（dist/ 全目录无该符号），框架只在内部源码
  // `openclaw/src/plugin-sdk/group-access.ts` 里有，未通过任何 plugin-sdk 子路径
  // 导出。声明它等于对外谎报框架 API——会诱导人从裸路径 import 后撞上
  // ERR_PACKAGE_PATH_NOT_EXPORTED。2026-11-17 移除本插件对该函数的本地代偿
  // 实现（其唯一调用方 isGroupAllowed 已删除）时一并清掉这段陈旧声明。

  // ============ 审批运行时类型（minimal） ============
  // 这些类型只覆盖本项目真实使用到的字段，
  // 用来消除 strict/noImplicitAny 下的连锁报错。

  export interface ExecApprovalRequest {
    id: string;
    expiresAtMs: number;
    request: {
      commandPreview?: string;
      command?: string;
      cwd?: string;
      agentId?: string;
      turnSourceAccountId?: string;
      sessionKey?: string;
      turnSourceTo?: string;
      [key: string]: unknown;
    };
  }

  export interface ExecApprovalResolved {
    id: string;
    decision: string;
    [key: string]: unknown;
  }

  export interface PluginApprovalRequest {
    id: string;
    request: {
      timeoutMs?: number;
      severity?: "critical" | "info" | string;
      title: string;
      description?: string;
      toolName?: string;
      pluginId?: string;
      agentId?: string;
      turnSourceAccountId?: string;
      sessionKey?: string;
      turnSourceTo?: string;
      [key: string]: unknown;
    };
  }

  export interface PluginApprovalResolved {
    id: string;
    decision: string;
    [key: string]: unknown;
  }

  // ============ 其他导出 ============

  /** 默认账户 ID 常量 */
  export const DEFAULT_ACCOUNT_ID: string;

  /** 规范化账户 ID */
  export function normalizeAccountId(accountId: string | undefined | null): string;
}

// 2026.8.1-beta 起 openclaw 发布包明确排除该子路径的 .d.ts（files 列表
// "!dist/plugin-sdk/text-utility-runtime.d.ts"），至当前钉版 2026.11.12 仍未恢复，
// 运行时导出仍在。
// 仅声明本项目实际使用的函数（签名对齐 dist/utf16-slice-*.js）。
declare module "openclaw/plugin-sdk/text-utility-runtime" {
  export function truncateUtf16Safe(input: string, maxLen: number): string;
}

// 2026.10.5 新增子路径。openclaw 发布包同样显式排除其 .d.ts（exports 里也没有
// "types" 条件），故 TS 消费方必须自带 ambient 声明，否则 typecheck 报 TS7016。
// 运行时导出：findGraphemeChunkEnd（按字形簇切块，emoji/ZWJ/组合符号不被切开）。
// 地板已抬至 2026.12.10（该子路径恒在，2026-11-29 在 11.12 上复核仍在），但运行时仍保留能力探测 + 回退，
// 见 src/outbound/grapheme.ts。
declare module "openclaw/plugin-sdk/text-grapheme" {
  /**
   * 在 [start, maxEnd] 内选一个整字形簇的切点。
   *
   * @param text 源文本
   * @param start 起点（含）
   * @param maxEnd 硬上限（含）
   * @param preferredEnd 期望切点（会被吸附到字形簇边界）
   * @param allowPartial 无完整字形簇可切时是否允许代理对安全的部分切
   */
  export function findGraphemeChunkEnd(
    text: string,
    start: number,
    maxEnd: number,
    preferredEnd?: number,
    allowPartial?: boolean,
  ): number;
}

// OpenClaw 2026.12.10 ships these V2 runtime subpaths without declarations.
declare module 'openclaw/plugin-sdk/thread-bindings-runtime' {
  export function createAccountScopedConversationBindingManagerV2(options: {
    channel: string; accountId: string; stateKey: symbol; cfg: object;
    toStoredTargetKind(kind: string): string;
    toSessionBindingTargetKind(kind: string): string;
  }): { stop(): void };
}
declare module 'openclaw/plugin-sdk/conversation-binding-runtime' {
  type Conversation = { channel: string; accountId: string; conversationId: string };
  export function resolveRuntimeConversationBindingRouteAsync<T>(params: { conversation: Conversation; route: T }):
    Promise<{ bindingOwnerAvailable: boolean; bindingRecord: { bindingId: string; targetSessionKey: string } | null; route: T }>;
  export function getSessionBindingService(): {
    getCapabilities(scope: Conversation): { adapterAvailable: boolean };
    unbind(input: { bindingId: string; scope: { channel: string; accountId: string }; reason: string }): Promise<unknown>;
    bind(input: { conversation: Conversation; targetKind: 'session'; placement: 'current'; targetSessionKey: string }): Promise<unknown>;
  };
}
