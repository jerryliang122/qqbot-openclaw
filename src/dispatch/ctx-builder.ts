/**
 * ctxPayload 构建器
 *
 * 与内置版 outbound-dispatch.ts:buildCtxPayload 对齐，
 * 将 SDK 消息数据转换为 OpenClaw 框架标准的入站上下文。
 */
import type { MiddlewareContext, QQBotInboundMessage } from '@tencent-connect/qqbot-nodejs';
import { groupAuthor } from '../features/room-moderation.js';
import { toInboundMediaFacts } from 'openclaw/plugin-sdk/channel-inbound';
import type { ResolvedQQBotAccount } from '../types.js';
import type { AssembledBody } from './body-assembler.js';
import type { OpenClawInboundMessage } from './envelope-builder.js';
import type { RuntimeAdapters } from '../adapter/resolve.js';
import type { CommandAuthorizationFacts } from '../features/command-intake.js';

export interface CtxPayloadParams {
  assembled: AssembledBody;
  envelope: OpenClawInboundMessage;
  route: { sessionKey: string; accountId: string; agentId?: string };
  msg: QQBotInboundMessage;
  ctx: MiddlewareContext;
  adapters: RuntimeAdapters;
  /**
   * 入站 admission evidence（issue #116）：openclaw 11.5+ 的 sessions_spawn
   * 派发守卫要求 context 携带 owner 绑定的 ingress resolution（custody）。
   * 由 dispatch 侧每 turn 新鲜 resolve（dispatch/ingress-evidence.ts）；
   * undefined = 不携带（旧版行为，其余功能不受影响）。
   */
  channelIngress?: unknown;
  /**
   * 入站事件分类（user_request / room_event）。
   * 必须作为 buildContext 入参 `message.inboundEventKind` 传入——admission
   * evidence 的 binding 校验读的是入参（构建后补 `ctxPayload.InboundEventKind`
   * 对 evidence 无效，后者保留以兼容其他消费方）。
   */
  inboundEventKind?: string;
  groupName?: string;
  /**
   * 命令授权事实（统一契约 `features/command-intake.ts`）。
   *
   * **缺省 = 不授权**（fail-closed）：此前这里是
   * `access.commands.authorized = isSlashCommand` 与 `command.authorized = true`
   * 两处硬编码——斜杠前缀直接等于执行授权。改为消费真实授权结果后，框架侧
   * 的 `CommandAuthorized` 反映的是「发送者确实有权执行命令」。
   */
  commandAuthorization?: CommandAuthorizationFacts;
}

export function buildCtxPayload(params: CtxPayloadParams): any {
  const { assembled, envelope, route, msg, ctx, adapters, channelIngress, inboundEventKind } = params;

  // 命令正文：统一契约产出的**规范化**正文（与框架看到的同一份文本）。
  // 授权：真实授权结果（缺省 ⇒ 不授权）。
  const commandBody = assembled.commandBody;
  const commandAuthorized = params.commandAuthorization?.commandAuthorization.frameworkAuthorized === true;
  const convKind = envelope.chatScope === 'group' ? 'group' : 'direct';
  const peerId = convKind === 'group'
    ? (envelope.groupId ?? envelope.senderId)
    : envelope.senderId;
  const groupId = convKind === 'group' ? envelope.groupId : undefined;

  const processed = ctx.state.processedAttachments as any;

  /**
   * 正规媒体通道（对齐 core ChannelInboundMediaInput）：
   * 全部附件（图片/语音/文件）按原始顺序作为 media facts 传入。
   *
   * **归一化交给官方原语**（`toInboundMediaFacts`，`openclaw/plugin-sdk/channel-inbound`）：
   * 手写映射与框架的 `normalizeMediaFact` 语义会漂移（字段缺省、kind 推断、
   * transcribed 归一）。同时不再在 `extra` 里投影 `MediaPath`/`MediaPaths`/
   * `MediaTypes` 等**遗留兼容字段**：它们已过 openclaw 的 removeAfter
   * （2026-10-01），官方文档明确新插件不应构造（「New plugins should not
   * construct or read them」）。
   *
   * 遗留数组与 facts 数组**下标不同源**（遗留数组只收录「有本地文件」的附件，
   * facts 收录全部附件），一旦参与 core 的 `resolveMediaFactsWithPrecedence`
   * 按下标合并就会串位。钉版 2026.11.12 实测：core 的 builder 会**用 facts
   * 重投影遗留字段并覆盖 extra 里的旧值**，随后 `finalizeInboundContext` 再
   * `stripLegacyMediaContextFields` 剥离 ⇒ 插件手写的遗留数组**从未参与合并**，
   * `ctx.media` 始终正确（语音事实不会拿到图片的 path）。即：移除遗留字段是
   * **清理 + 口径归一，不是修复已发生的错配**。
   *
   * 字段名必须是 path（不是 localPath）；url 用本地路径（QQ CDN URL 有时效）。
   */
  const mediaFacts = toInboundMediaFacts(
    (processed?.media as Array<{
      kind: 'image' | 'audio' | 'video' | 'document';
      localPath?: string;
      remoteUrl?: string;
      contentType?: string;
      filename?: string;
      transcribed?: boolean;
    }> | undefined)?.map((m) => ({
      kind: m.kind,
      ...(m.localPath
        ? { path: m.localPath, url: m.localPath }
        : m.remoteUrl
          ? { url: m.remoteUrl }
          : {}),
      ...(m.contentType ? { contentType: m.contentType } : {}),
      ...(m.filename ? { fileName: m.filename } : {}),
      ...(m.transcribed ? { transcribed: true } : {}),
    })),
  );

  const msgTimestamp = (msg as any).timestamp ?? (msg as any).Timestamp;

  // 群成员角色（平台 member_role：admin/owner）→ sender.roles，
  // 供框架群权限/工具策略分级使用；c2c / 未标注为空
  const author = groupAuthor(msg);
  const memberRole = groupId && !ctx.state.ingressParticipants && !author.senderIsBot
    ? author.memberRole : undefined;
  const senderRoles = memberRole === 'admin' || memberRole === 'owner' ? [memberRole] : undefined;

  return adapters.buildInboundContext?.({
    channel: 'qqbot',
    accountId: route.accountId,
    provider: 'qqbot',
    surface: 'qqbot',
    messageId: envelope.messageId,
    // admission evidence（issue #116）：owner 绑定的 ingress resolution，
    // 11.5+ spawn custody 的唯一来源；undefined 时不传（保持旧版行为）
    ...(channelIngress !== undefined ? { channelIngress } : {}),
    timestamp: msgTimestamp ? new Date(msgTimestamp).getTime() : Date.now(),
    from: envelope.targetId,
    sender: { id: envelope.senderId, name: envelope.senderName, ...(senderRoles ? { roles: senderRoles } : {}) },
    conversation: {
      kind: convKind,
      id: peerId,
      label: groupId ? (params.groupName || groupId) : assembled.systemPrompt,
    },
    message: {
      body: assembled.webBody,
      bodyForAgent: assembled.agentBody,
      rawBody: assembled.rawBody,
      // CommandBody：**规范化**正文（与插件判定同源）——核心据此做命令探测，
      // 必须与插件看到同一份文本，否则两边结论漂移（曾用平台原文 rawBody）。
      commandBody: assembled.commandText ?? assembled.rawBody,
      // admission evidence 的 binding 校验读入参（缺省按 "user_request" 比对），
      // room_event turn 必须显式传入，否则 contextBinding.inboundEventKind 对不上
      ...(inboundEventKind ? { inboundEventKind } : {}),
    },
    route: {
      agentId: route.agentId ?? 'default',
      routeSessionKey: route.sessionKey,
      accountId: route.accountId,
    },
    reply: {
      to: envelope.targetId,
      /**
       * ReplyToId 契约语义 = 当前消息回复(引用)的那条消息的 ID —— 对齐
       * telegram 原生通道（replyHead?.messageId ?? visibleReplyTarget?.id），
       * 无引用时必须为 undefined。框架将其渲染为模型可见 Conversation info
       * 的 reply_to_id 字段。
       *
       * 历史版本误填 envelope.messageId（消息自身 ID），导致每条消息都呈现
       * message_id == reply_to_id —— 被上层 agent 的 AGENTS 规则判为「内部
       * 回灌、非新指令」而拒绝响应（2026-09-22 事故）。
       *
       * QQ 被动回复锚点不依赖此字段：deliverCtx.replyToId 显式透传、
       * 网关无显式锚点一律主动（池化选取已于 2026-11-03 移除）。
       *
       * threading 的两条 mode 通道分工不同（见 src/channel.ts 的 JSDoc）：
       * - `resolveReplyToMode()` 仍为 `'off'` ⇒ **主回复路径**不自动补隐式
       *   线程锚点（主回复的锚点由 dispatch 侧显式挂载）；
       * - `buildToolContext().replyToMode` 为 `'all'` ⇒ **message 工具路径**
       *   的框架隐式锚点**不再被阻断**（room_event 的最终发言必须走 message
       *   工具，此前该路径只能主动发送）。该隐式锚点由 core 依
       *   currentMessageId（= 入站消息的真实 msg_id）产生，且仍受 core 目标
       *   闸门与插件配额闸门约束——锚点不可用时降级主动。
       *
       * 防御守卫：即使上游异常传入当前消息 ID（自引用），也强制置空——
       * 「reply_to_id == message_id」这一假回灌签名在任何路径都不允许再现。
       */
      replyToId: envelope.quote?.messageId && envelope.quote.messageId !== envelope.messageId
        ? envelope.quote.messageId
        : undefined,
      originatingTo: envelope.targetId,
    },
    access: {
      commands: { authorized: commandAuthorized },
    },
    command: commandBody
      ? { kind: 'text-slash' as const, body: commandBody, authorized: commandAuthorized }
      : undefined,
    media: mediaFacts.length > 0 ? mediaFacts : undefined,
    supplemental: {
      // quote.id 同样必须是「被引用消息」的真实 ID（ref-index 命中时），
      // 而非当前消息 ID——框架经 applySupplementalContext 映射为
      // ctx.ReplyToId / "Reply target of current user message"。
      quote: envelope.quote
        ? {
            ...(envelope.quote.messageId && envelope.quote.messageId !== envelope.messageId
              ? { id: envelope.quote.messageId }
              : {}),
            body: envelope.quote.content,
            sender: envelope.quote.senderId,
          }
        : undefined,
      groupSystemPrompt: envelope.systemPrompt,
    },
    extra: {
      ...(commandBody ? { CommandSource: 'text' } : {}),
      ...(groupId ? { QQGroupOpenid: groupId } : {}),
      // ── room_event 环境行的 transcript 正文（2026-10-23）──
      // 框架默认把 room_event 的 transcript 正文渲染成
      // `#<messageId> <sender>: <body>`（core 的 formatRoomEventLine）——
      // 消息 id 与正文被合并成一行，Web UI 上表现为群消息正文头部带
      // `#ROBOT1.0_<id>! ` 前缀。id 在平台层与正文本是分开的（id 是事件体
      // 的 `id` 字段 / 被动回复锚点 msg_id），不该混进正文。
      //
      // 框架的 resolveRoomEventTranscriptBody 优先取 ctx.AmbientTranscriptBody
      // （再退到 formatRoomEventLine），且 ctxPayload 的 extra 会被框架
      // 展开进 ctx（core 的 buildChannelInboundEventContextValue 末尾
      // `...params.extra`）——插件据此**覆盖**该行的格式，不做入站剥离
      // （入站 content 里本来就没有这个前缀，剥了是剥错地方）。
      // 合批时 assembled.agentBody 已是合并正文（逐条归属 + 单份历史），
      // 无需额外处理。
      ...(groupId
        ? {
            AmbientTranscriptBody: assembled.agentBody,
            AmbientTranscriptMessageId: envelope.messageId,
            AmbientTranscriptTimestampMs: msgTimestamp ? new Date(msgTimestamp).getTime() : Date.now(),
          }
        : {}),
      // ⚠️ 这里**不再**投影 MediaPath/MediaPaths/MediaTypes/MediaType/
      // MediaUrls/MediaUrl 等遗留兼容字段——媒体事实统一走 `media` 数组
      // （见上方 toInboundMediaFacts 注释）：遗留字段已过 openclaw 的
      // removeAfter（2026-10-01），官方文档明确新插件不应构造；且它们与
      // facts 数组下标不同源（遗留数组只收录有本地文件的附件），
      // 一旦参与 core 的按下标合并就会串位。
    },
  });
}
