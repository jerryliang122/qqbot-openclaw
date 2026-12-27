/**
 * QQ Bot ChannelPlugin 定义
 *
 * 使用 createChatChannelPlugin 构建标准插件
 */

import { getBotForAccount } from './bot-instance.js';
import { privateRecallActions } from './features/private-recall.js';
import { createChatChannelPlugin } from 'openclaw/plugin-sdk/channel-core';
import type { OpenClawConfig } from 'openclaw/plugin-sdk/config-contracts';
import { resolveRequireMention, resolveGroupConfig, resolveGroupToolPolicyConfig } from './config.js';
import { qqbotConfigAdapter, qqbotSetupAdapter, qqbotSecurityAdapter } from './channel-config.js';
import { qqbotDoctor } from './diagnostics.js';
import { qqbotSetupWizard } from './setup/surface.js';
import { qqbotLogin } from './setup/login.js';
import { createQQBotPluginBase } from './plugin-base.js';
import { qqbotMessageAdapter } from './message-adapter.js';
import { qqbotDirectoryAdapter } from './directory-adapter.js';
import { qqbotResolverAdapter } from './resolver-adapter.js';
import { qqbotMessagingAdapter } from './messaging-adapter.js';
import { qqbotStatusAdapter } from './status-adapter.js';
import { qqbotGatewayAdapter } from './gateway-adapter.js';
import { qqbotChannelOutbound } from './outbound-adapter.js';
import { qqbotAgentPromptAdapter } from './agent-prompt-adapter.js';
import { getQQBotApprovalCapability } from './features/approval-capability.js';
import { stripMentionText } from './utils/mention.js';
import { readQQBotDisplayMentions } from './features/display-mentions.js';
/**
 * QQBot Threading Adapter
 *
 * QQBot 无 thread/topic（平台没有话题/线程概念），但 buildToolContext **不能**
 * 返回 undefined：框架在 message_tool_only（room_event）模式下，靠它提供的
 * currentChannelId/currentMessagingTarget 解析 message 工具的隐式当前来源
 * 路由——缺失时发送会落入 internal-ui sink（只进 openclaw 会话记录/WebUI，
 * QQ 侧无消息、无出站 HTTP 请求；2026-09-09 用户反馈事故）。context.To 即
 * 限定可路由目标（qqbot:group:{gid} / qqbot:c2c:{openid}），直接透传即可。
 *
 * ## 两条 replyToMode 通道（作用面不同，勿合并成一个取值）
 *
 * | 声明点 | 作用面 | 本插件取值 |
 * |---|---|---|
 * | `resolveReplyToMode()` | **主回复路径**（agent-runner-run / dispatch-from-config / get-reply）的 applyReplyToMode | `'off'` |
 * | `buildToolContext().replyToMode` | **message 工具的隐式锚点**（core 的 resolveAndApplyOutboundReplyToId） | `'all'` |
 *
 * - 主回复保持 `'off'`：主回复的锚点由 dispatch 侧**显式**挂载
 *   （deliverCtx.replyToId，见 src/dispatch/dispatch.ts），框架无需再自动补
 *   一次；改成 `'all'` 会让主回复重复挂锚点，且会连带影响
 *   agent-runner-run / dispatch-from-config / get-reply 三条路径。
 * - message 工具改 `'all'`：room_event 的最终发言**必须**走 message 工具
 *   （message_tool_only），此前该路径拿不到隐式锚点 ⇒ 只能主动发送
 *   （不呈现为「回复」，且受 QQ 主动消息频次约束）。
 *
 * 隐式锚点不是无条件生效——core 目标闸门 + core 消耗语义 + 插件配额闸门：
 * - core 目标闸门：显式 to/target 必须与 currentMessagingTarget /
 *   currentChannelId **逐字相等**，否则不挂锚点（安全降级主动）；
 * - core 消耗语义：`'first'` 是单次消耗（分块只有首段带锚点），`'all'`
 *   每段都带（平台实测同 msg_id 递增 msg_seq 1→10 全部受理）；
 * - 插件配额闸门（features/quota-manager.ts）：锚点未登记 / 已过期 / 判死
 *   ⇒ 拒绝 ⇒ 发送降级主动（cron 的 occurrence id 等假 id 由此挡住）。
 *
 * 锚点来源是 core 的 currentMessageId：插件**不**返回该 key ⇒ core 回落到
 * sessionCtx.MessageSid（即入站消息的真实 msg_id）。插件侧**不**从
 * msgid-cache 里挑 msg_id（挂 msg_id 语义 = 「回复那条消息」，挑错即引错
 * 引用）。
 */
export const qqbotThreadingAdapter = {
  resolveReplyToMode: () => 'off' as const,
  buildToolContext: ({ context }: {
    context: { To?: string; From?: string; ChatType?: string };
  }) => {
    const target = context.To || context.From;
    if (!target) return undefined;
    return {
      currentChannelId: target,
      currentMessagingTarget: target,
      ...(context.ChatType === 'group' || context.ChatType === 'direct'
        ? { currentChatType: context.ChatType as 'group' | 'direct' }
        : {}),
      replyToMode: 'all' as const,
    };
  },
  resolveAutoThreadId: () => undefined,
};

/**
 * restricted 群的工具白名单与工具策略解析已移到 `config.ts`
 * （`RESTRICTED_DEFAULT_TOOLS` / `resolveGroupToolPolicyConfig`）。
 *
 * 移走的原因：room_event 的 message 工具守卫必须与本 adapter 算出**同一份**
 * 工具策略——两边结果不一致就会出现"框架允许发消息、插件却判定不能发"
 * （或反之）的错配。
 *
 * ⚠️ 红线（2026-10-06 线上事故，openclaw 9.5→9.7 升级后复发）：
 * 框架会把 groups.resolveToolPolicy 的返回值作为会话工具策略真正
 * 应用到 run 的工具集——`{ allow: [] }`（空允许清单）= 什么都不允许，连
 * message 工具都会被过滤掉。room_event 群的最终文本被结构性压制
 * （message_tool_only），发言必须走 message 工具——工具没了 = 群彻底沉默。
 * 旧框架（≤9.5）不把该返回值应用到 run 工具集，所以旧的
 * `restricted → { allow: [] }` 映射当时无害、升级后致命。
 *
 * 现行语义（对齐最新 telegram 的群聊处理：群聊不收紧 conversation 级策略，
 * 群限制交给配置显式声明）：
 * - full → undefined（完全交给 agent 自身 tools.profile）
 * - restricted → 安全白名单（信息类/会话类工具；**必须含 message**；
 *   不含 exec/process/文件写入/控制面/平台写操作——平台写接口支持任意
 *   method+path 的写请求，提示词诱导即可变更/删除平台资源，
 *   不得进 restricted 白名单）
 * - none → { allow: [], deny: ['*'] }（管理员显式全禁，保持原义）
 */

/**
 * QQBot Groups Adapter
 */
export const qqbotGroupsAdapter = {
  resolveRequireMention: ({ cfg, accountId, groupId }: {
    cfg: OpenClawConfig;
    accountId?: string | null;
    groupId?: string | null;
  }) => {
    if (!groupId) return undefined;
    return resolveRequireMention(cfg, groupId, accountId ?? undefined);
  },

  resolveToolPolicy: ({ cfg, accountId, groupId }: {
    cfg: OpenClawConfig;
    accountId?: string | null;
    groupId?: string | null;
  }) => {
    if (!groupId) return undefined;
    // 统一走 config.ts 的共享解析（与 room_event 的 message 工具守卫同源）：
    // 用户显式配置的 groups.<id>.tools 原样透传；未声明时按 toolPolicy 兜底。
    return resolveGroupToolPolicyConfig(cfg, accountId ?? undefined, groupId);
  },

  resolveGroupIntroHint: ({ cfg, accountId, groupId }: {
    cfg: OpenClawConfig;
    accountId?: string | null;
    groupId?: string | null;
  }) => {
    if (!groupId) return undefined;
    const groupCfg = resolveGroupConfig(cfg, groupId, accountId ?? undefined);
    return groupCfg.name ? `当前群: ${groupCfg.name}` : undefined;
  },
};

/**
 * QQBot Mentions Adapter
 *
 * 两个钩子**职责不同，不要合并**：
 * - `stripMentions` —— **入站清洗**：把 `<@!openid>` 换成 `@昵称`，
 *   这是**模型看到的那份文本**的加工（`src/utils/mention.ts`）；
 * - `readDisplayMentions` —— **读取期展示投影**（issue #123）：只影响归档
 *   消息在会话列表 / WebUI 里的显示形态，**不改**源文本、**不改**模型文本、
 *   **不改**路由/授权、**不产生**提及通知（`src/features/display-mentions.ts`）。
 */
const qqbotMentionsAdapter = {
  stripMentions: ({ text, ctx }: { text: string; ctx: unknown }) => {
    const mentions = (ctx as any)?.mentions;
    return stripMentionText(text, mentions);
  },
  readDisplayMentions: (text: string) => readQQBotDisplayMentions(text),
};

/**
 * QQBot Channel Plugin
 *
 * `security` 是 `createChatChannelPlugin` 的顶层参数（与 `base` 平级，
 * 简写形态 `security.dm` 只在顶层参数位有效；放进 `base` 里只剩完整
 * 形态 `ChannelSecurityAdapter`，类型检查会拦下）。
 */
export const qqbotPlugin = createChatChannelPlugin({
  base: {
    ...createQQBotPluginBase(),

    config: qqbotConfigAdapter,

    message: qqbotMessageAdapter,
    messaging: qqbotMessagingAdapter,
    directory: qqbotDirectoryAdapter,
    resolver: qqbotResolverAdapter,
    status: qqbotStatusAdapter,
    doctor: qqbotDoctor,
    gateway: qqbotGatewayAdapter,
    outbound: qqbotChannelOutbound,
    actions: privateRecallActions((account, peer, id) =>
      getBotForAccount(account).recallMessage({ scope: 'c2c', targetId: peer }, id)),

    agentPrompt: qqbotAgentPromptAdapter,
    // ⚠️ 不声明 heartbeat 适配器（PR-3 阶段 1，删除 #199 死代码）：
    // openclaw 的 typing 生命周期只调 `heartbeat.sendTypingGuarded`
    // （2026.11.12 / 2026.12.10 两版 dist 实测），`heartbeat.sendTyping`
    // 零调用——此前那套实现永不执行。官方文档
    // `docs/plugins/sdk-channel-plugins/status-and-media.md:42` 仍写
    // 「暴露 heartbeat.sendTyping(...)」，与实现不一致，照文档加回来会
    // 再造一份死代码。turn 内的 typing 指示器走 middleware/typing.ts。
    threading: qqbotThreadingAdapter,
    groups: qqbotGroupsAdapter,
    mentions: qqbotMentionsAdapter,

    setup: qqbotSetupAdapter,
    // setupWizard / auth.login 直接按框架契约类型赋值——
    // 双重类型断言会遮蔽契约漂移（框架改签名时 typecheck 不再报错），
    // 故此处**不写**双重断言（issue #136）。
    setupWizard: qqbotSetupWizard,
    auth: { login: qqbotLogin },

    approvalCapability: getQQBotApprovalCapability(),
  },

  security: qqbotSecurityAdapter,
});
