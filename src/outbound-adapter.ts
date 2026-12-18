/**
 * QQBot Outbound 适配器
 *
 * 封装 sendText/sendMedia 流式等出站操作，提供锚点感知的发送能力
 * （反应式配额：TTL/死锚点本地预检，次数不阻断）。
 *
 * 两层结构：
 * - createQQBotOutboundAdapter —— 内部配额包装（sendTextWithQuota / sendMediaWithQuota），
 *   供中间件/流式路径使用（显式锚点在此消耗配额并经 quotaReserved 链下传 msgSeq）；
 * - createQQBotChannelOutbound —— 框架 ChannelOutboundAdapter 契约入口
 *   （sendText / sendMedia / chunker / sanitizeText 等）。无显式
 *   ctx.replyToId 时不做任何锚点兜底——网关只透传显式锚点，无锚点一律
 *   主动发送（显式锚点 or 主动模型，2026-11-03 移除池化选取）。
 *   openclaw 的 channel-selection 通过 outbound.sendText（或 message.send.text /
 *   deliveryMode === "gateway"）判定通道可用，缺失会导致
 *   "Channel is unavailable: qqbot"。
 *
 * 引用回复（`message_reference`）只在这一层解析（见 resolveMessageReference）：
 * 只有 core 的**隐式锚点**（message 工具路径）+ 群聊目标才带引用，锚点不可用
 * 时不带。文本与媒体同口径（同一个锚点就带）——媒体侧的引用字段转发见
 * `src/outbound/media-send.ts`。
 */

import { inferQQBotScope } from './features/quota-manager.js';
import { reservePassiveReplyQuota } from './features/passive-reserve.js';
import type { PluginLogger } from './utils/plugin-logger.js';
import type { InlineKeyboard, ResolvedQQBotAccount } from './types.js';
import type { SendMediaParams, SendMediaResult } from './outbound/media-send.js';
import { isKeyboardFormatError, throwSendFailure } from './outbound/send-failure.js';
import { formatMediaFailureNotice, resolveMediaUrls } from './outbound/deliver-pipeline.js';
import type { MediaKind, SendResult } from './outbound/outbound-service.js';
import type { OpenClawConfig } from 'openclaw/plugin-sdk';
import type { MessagePresentation } from 'openclaw/plugin-sdk/interactive-runtime';
import { createChannelDeliveryAccumulator, createMessageReceiptFromOutboundResults } from 'openclaw/plugin-sdk/channel-outbound';
import type { MessageReceipt, MessageReceiptPartKind } from 'openclaw/plugin-sdk/channel-outbound';
import { resolveQQBotAccount, resolveQQBotInlineButtonsScope, DEFAULT_ACCOUNT_ID, isQQBotInlineButtonsEnabledForTarget } from './config.js';
import { callbackIssuer, bindCallbackAnchor } from './features/interactive-callback.js';
import { parseTarget } from './outbound/target.js';
import { resolveQQBotOutboundTarget } from './outbound/resolve-target.js';
import { sanitizeQQBotText } from './outbound/sanitize.js';
import { chunkQQBotMarkdown } from './outbound/chunker.js';
import {
  QQBOT_PRESENTATION_CAPABILITIES,
  backfillQQBotPresentationFallbackText,
  countDroppedPresentationControls,
  readQQQuestionContext,
  renderQQBotKeyboard,
} from './outbound/presentation-buttons.js';
import { isApprovalPayload } from './features/approval-utils.js';
import { TEXT_CHUNK_LIMIT } from './constants.js';
import { tryGetQQBotRuntime } from './runtime.js';
import { getAdapters } from './adapter/resolve.js';
import { createPluginLogger } from './utils/plugin-logger.js';

// 契约入口（框架直发 / message 工具 / cron announce）无调用方 logger 可传，
// 用模块级 logger 兜底——frameworkSink 每次调用时 resolve，register 早期自动降级 console
const alog = createPluginLogger({ prefix: '[outbound]' });

export type SendTextFn = (params: {
  to: string;
  text: string;
  accountId?: string;
  replyToId?: string;
  /** 显式锚点已发号的被动回复序号（quotaReserved 链透传到网关） */
  msgSeq?: number;
  account: ResolvedQQBotAccount;
  quotaReserved?: boolean;
  /** QQ 原生按钮（keyboard），见 `src/outbound/presentation-buttons.ts` */
  keyboard?: InlineKeyboard;
  /**
   * 引用回复（`body.message_reference`）——与 `replyToId` 正交：前者只影响
   * 客户端是否渲染「引用回复」UI，后者决定这条算不算被动回复。
   *
   * 只有 message 工具路径的隐式锚点携带（见 resolveMessageReference）。
   */
  messageReference?: { message_id: string };
}) => Promise<SendResult>;

export type SendMediaFn = (params: SendMediaParams) => Promise<SendMediaResult>;

export interface QQBotOutboundAdapterParams {
  sendText?: SendTextFn;
  sendMedia?: SendMediaFn;
  shouldSuppressLocalPayloadPrompt?: (params: { payload: unknown }) => boolean;
  shouldTreatDeliveredTextAsVisible?: (params: { kind: string; text?: string }) => boolean;
  preferFinalAssistantVisibleText?: boolean;
  beforeDeliverPayload?: (params: {
    cfg: unknown;
    target: { to: string; accountId?: string; replyToId?: string };
    hint?: unknown;
    payload?: unknown;
  }) => Promise<{ mode: 'passive' | 'proactive'; msgId?: string } | void>;
}

export interface QQBotOutboundAdapter {
  sendTextWithQuota: (params: {
    to: string;
    text: string;
    accountId?: string;
    replyToId?: string;
    account: ResolvedQQBotAccount;
    log?: PluginLogger;
    /** QQ 原生按钮（keyboard），见 `src/outbound/presentation-buttons.ts` */
    keyboard?: InlineKeyboard;
    /**
     * 引用回复（与 `replyToId` 正交）。**只在锚点可用时下发**——锚点不可用
     * ⇒ 降级主动 ⇒ 不能引用一条不存在的消息。
     */
    messageReference?: { message_id: string };
  }) => Promise<SendResult>;
  sendMediaWithQuota: (params: {
    to: string;
    source: string;
    text?: string;
    /** 显式媒体类型（payload.audioAsVoice 时传 voice，优先于扩展名/MIME 推断） */
    mediaKind?: MediaKind;
    accountId?: string;
    replyToId?: string;
    account: ResolvedQQBotAccount;
    agentId?: string;
    log?: PluginLogger;
    /** 引用回复（与 `replyToId` 正交）；锚点不可用时不下发 */
    messageReference?: { message_id: string };
  }) => Promise<SendMediaResult>;
  shouldSuppressLocalPayloadPrompt: (params: { payload: unknown }) => boolean;
  shouldTreatDeliveredTextAsVisible: (params: { kind: string; text?: string }) => boolean;
  preferFinalAssistantVisibleText: boolean;
}

let lazySendText: SendTextFn | undefined; // shared-state:exempt(lazy-cache)
let lazySendMedia: SendMediaFn | undefined; // shared-state:exempt(lazy-cache)

async function getSendText(): Promise<SendTextFn> {
  if (!lazySendText) {
    const mod = await import('./outbound/outbound-service.js');
    lazySendText = mod.sendText;
  }
  return lazySendText;
}

async function getSendMedia(): Promise<SendMediaFn> {
  if (!lazySendMedia) {
    const mod = await import('./outbound/media-send.js');
    lazySendMedia = mod.sendMedia;
  }
  return lazySendMedia;
}

/**
 * 创建 QQBot Outbound 适配器
 */
export function createQQBotOutboundAdapter(params: QQBotOutboundAdapterParams): QQBotOutboundAdapter {
  const {
    sendText: injectedSendText,
    sendMedia: injectedSendMedia,
    shouldSuppressLocalPayloadPrompt = () => false,
    shouldTreatDeliveredTextAsVisible = () => true,
    preferFinalAssistantVisibleText = true,
    beforeDeliverPayload,
  } = params;

  return {
    sendTextWithQuota: async ({ to, text, accountId, replyToId, account, log, keyboard, messageReference }) => {
      const scope = inferQQBotScope(to);
      const resolvedAccountId = accountId || account.accountId;

      // 使用原子操作检查并消耗配额（同时发号 msg_seq；条目缺失时按
      // msgid-cache 登记的真实接收时刻诚实重建窗口——统一入口
      // features/passive-reserve.ts 负责补齐 receivedAt）
      const { canReply, seq, rollback } = reservePassiveReplyQuota({
        accountId: resolvedAccountId,
        msgId: replyToId,
        scope,
        targetId: parseTarget(to).targetId,
        log,
      });

      const sendTextFn = injectedSendText || await getSendText();
      let result = await sendTextFn({
        to,
        text,
        accountId: resolvedAccountId,
        replyToId: canReply ? replyToId : undefined,
        msgSeq: canReply ? seq : undefined,
        account,
        quotaReserved: canReply,
        ...(keyboard ? { keyboard } : {}),
        // 引用只随**活着的锚点**下发：锚点不可用 ⇒ 降级主动 ⇒ 不带引用。
        ...(canReply && messageReference ? { messageReference } : {}),
      });

      // Passive sends already retry rejected keyboards in the gateway.
      if (!canReply && result.error && result.failure === 'not_dispatched' &&
          isKeyboardFormatError(result.qqBizCode) && keyboard?.content.rows.some(row => row.buttons.some(b => b.action?.data?.startsWith('cb:')))) {
        result = await sendTextFn({ to, text, accountId: resolvedAccountId, account, quotaReserved: false });
      }

      // 发送失败时回滚配额
      if (canReply && replyToId && result.error) {
        rollback();
        log?.debug?.(`[${resolvedAccountId}] rollback quota: send failed`);
      } else if (!canReply) {
        log?.info?.(`[${resolvedAccountId}] [anchor] passive anchor unusable (absent/expired/dead) — sending proactively`);
      }

      return result;
    },

    sendMediaWithQuota: async ({ to, source, text, mediaKind, accountId, replyToId, account, agentId, log, messageReference }) => {
      const scope = inferQQBotScope(to);
      const resolvedAccountId = accountId || account.accountId;

      // 使用原子操作检查并消耗配额（条目缺失时按 msgid-cache 登记的
      // 真实接收时刻诚实重建窗口——统一入口
      // features/passive-reserve.ts 负责补齐 receivedAt）
      const { canReply, rollback } = reservePassiveReplyQuota({
        accountId: resolvedAccountId,
        msgId: replyToId,
        scope,
        targetId: parseTarget(to).targetId,
        log,
      });

      const sendMediaFn = injectedSendMedia || await getSendMedia();
      const result = await sendMediaFn({
        to,
        source,
        text,
        ...(mediaKind ? { mediaKind } : {}),
        replyToId: canReply ? replyToId : undefined,
        accountId: resolvedAccountId,
        agentId,
        log,
        quotaReserved: canReply,
        // 引用只随**活着的锚点**下发（与文本同口径）。
        ...(canReply && messageReference ? { messageReference } : {}),
      });

      // 发送失败时回滚配额
      if (canReply && replyToId && result.error) {
        rollback();
        log?.debug?.(`[${resolvedAccountId}] rollback quota: send failed`);
      } else if (!canReply) {
        log?.info?.(`[${resolvedAccountId}] [anchor] passive anchor unusable (absent/expired/dead) — sending media proactively`);
      }

      return result;
    },

    shouldSuppressLocalPayloadPrompt,
    shouldTreatDeliveredTextAsVisible,
    preferFinalAssistantVisibleText,
  };
}

// ── 框架契约入口（openclaw ChannelOutboundAdapter）──

/** 框架 sendText / sendMedia 上下文（openclaw ChannelOutboundContext 子集） */
export interface ChannelOutboundSendContext {
  sessionKey?: string;
  to: string;
  text?: string;
  mediaUrl?: string;
  accountId?: string | null;
  replyToId?: string | null;
  /**
   * 锚点来源（框架契约 `ChannelMessageSendTextContext.replyToIdSource`）：
   * - `'explicit'` —— 显式锚点（工具参数 `replyTo` / 框架显式传入）；
   * - `'implicit'` —— **core 的隐式锚点**（core 的
   *   `resolveAndApplyOutboundReplyToId` 依 toolContext 的 currentMessageId
   *   挂上；该函数是 core 里**唯一**产出 `'implicit'` 的地方 ⇒ 隐式锚点
   *   只存在于 message 工具路径）。
   *
   * 插件的 threading 契约（src/channel.ts）：`buildToolContext().replyToMode
   * = 'all'` ⇒ message 工具拿得到隐式锚点；`resolveReplyToMode() = 'off'`
   * ⇒ 主回复路径不自动补锚点。
   */
  replyToIdSource?: 'explicit' | 'implicit';
  cfg: OpenClawConfig;
}

/**
 * 框架 payload 上下文（带完整 ReplyPayload —— 承载 channelData 里的按钮）。
 *
 * 框架契约（ChannelMessageSendPayloadContext）继承媒体上下文：payload 含
 * mediaUrl / mediaUrls / attachments / audioAsVoice，ctx 顶层也可能带
 * mediaUrl / audioAsVoice（core 在 payload 需要持久 payload 传输——含
 * channelData / 交互控件 / 语音意图——时把整包路由到 sendPayload）。
 */
export interface ChannelOutboundPayloadContext extends ChannelOutboundSendContext {
  /** 语音意图（payload.audioAsVoice 缺省时的顶层回退，同框架 sendTextMediaPayload 口径） */
  audioAsVoice?: boolean;
  payload: {
    text?: string;
    mediaUrl?: string;
    mediaUrls?: string[];
    attachments?: ReadonlyArray<{ url?: string; path?: string }>;
    audioAsVoice?: boolean;
    channelData?: Record<string, unknown>;
  };
}

/**
 * 框架发送结果（issue #195：补 receipt——平台 id 由这里进 core 的
 * `receipt.parts`，此前只留在 resultIdentityKey 的 JSON 里）。
 *
 * - `receipt`：归一化投递回执，**必填**（对齐框架契约 receipt 必填的口径）；
 *   receipt.sourceResults 保留全部接受发送的证据（含无平台 id 的接受发送）；
 * - `messageId`：平台主 id。legacy `OutboundDeliveryResult` 契约要求 string
 *   必填，无平台 id 时沿用 `''` 兜底——「接受但无 id」的分类（no_identity）
 *   是 SDK 文档明确的既有行为（omitted outcome 时不变），receipt 在场即可证
 *   明「平台已接受、非有意不发」；
 * - `messageIds`：全部平台 id（与 receipt.platformMessageIds 同源）。
 *
 * 有意不发（intentional non-send）不在本适配器表达：三个入口要么发送成功
 * 要么抛错，不存在「静默跳过」分支——框架的 `outcome: 'not_sent'` 语义
 * （not_sent + 空 receipt，绝不配 messageId）保留给真正的不发场景；deliver
 * 层的有意不发经 dispatch.ts 的 `suppression` 表达。
 */
export interface ChannelOutboundDeliveryResult {
  channel: 'qqbot';
  messageId: string;
  messageIds?: string[];
  receipt: MessageReceipt;
}

/**
 * 从若干次平台子发送构建框架发送结果（issue #195）。
 *
 * receipt 只收「平台已接受的发送」：调用方保证传入的是成功结果（失败在
 * 各入口已经抛错）；无平台 id 的接受发送也进 receipt.sourceResults（归一化
 * 物理发送证据）。messageId 取首个非空平台 id（legacy 契约 string 必填）。
 */
function buildChannelDeliveryResult(
  kind: MessageReceiptPartKind,
  subResults: ReadonlyArray<{ messageId?: string }>,
): ChannelOutboundDeliveryResult {
  const receipt = createMessageReceiptFromOutboundResults({
    results: subResults.map((r) => ({
      channel: 'qqbot' as const,
      ...(r.messageId ? { messageId: r.messageId } : {}),
    })),
    kind,
  });
  const ids = [...new Set(
    subResults
      .map((r) => r.messageId)
      .filter((id): id is string => typeof id === 'string' && id.length > 0),
  )];
  return {
    channel: 'qqbot',
    receipt,
    messageId: ids[0] ?? '',
    ...(ids.length > 0 ? { messageIds: ids } : {}),
  };
}

/** 恢复 MCP agentId 路由：media-send 用它解析相对路径的工作区 */
function resolveMCPAgentId(
  to: string,
  accountId: string,
  cfg: unknown,
  log?: PluginLogger,
): string | undefined {
  try {
    const parts = to.split(':');
    const scope = parts[1];
    const peerId = parts[2];
    if (!scope || !peerId) return undefined;
    const rt = tryGetQQBotRuntime();
    if (!rt) return undefined;
    const route = getAdapters(rt).resolveAgentRoute?.({
      cfg, channel: 'qqbot', accountId,
      peer: { kind: scope === 'group' ? 'group' : 'direct', id: peerId },
    });
    log?.debug?.(`resolveMCPAgentId to=${to} => agentId=${route?.agentId ?? 'none'}`);
    return route?.agentId;
  } catch { return undefined; }
}

/**
 * 从 payload 的 channelData 里读回 QQ 原生按钮。
 *
 * 与 Telegram 的 `channelData.telegram.buttons` 同构：渲染层
 * （`renderPresentation`）把按钮写进 `channelData.qqbot.keyboard`，
 * 发送层（本函数的使用方）再取出来下发。
 *
 * 形状校验：必须是 `{ content: { rows: [...] } }`，否则视为无按钮
 * （宁可降级为纯文本，也不把畸形结构发给平台）。
 */
function readQQBotKeyboardFromChannelData(
  channelData: Record<string, unknown> | undefined,
): InlineKeyboard | undefined {
  if (!channelData) return undefined;
  const qqbot = channelData.qqbot;
  if (!qqbot || typeof qqbot !== 'object') return undefined;
  const keyboard = (qqbot as Record<string, unknown>).keyboard;
  if (!keyboard || typeof keyboard !== 'object') return undefined;
  const content = (keyboard as Record<string, unknown>).content;
  if (!content || typeof content !== 'object') return undefined;
  const rows = (content as Record<string, unknown>).rows;
  if (!Array.isArray(rows) || rows.length === 0) return undefined;
  if (!rows.every(row => Array.isArray(row?.buttons) &&
      row.buttons.every((button: InlineKeyboard['content']['rows'][number]['buttons'][number]) =>
        button && (button.action?.data == null || typeof button.action.data === 'string')))) return undefined;
  return keyboard as InlineKeyboard;
}

/**
 * 显式锚点透传：框架给的 ctx.replyToId（turn 回复锚点）原样透传。
 *
 * 无显式锚点时（message 工具 / 框架直发路径）返回 undefined——网关侧
 * **不挂锚点、走主动发送**（显式锚点 or 主动模型，2026-11-03 移除池化
 * 选取：挂 msg_id 在平台语义上=「对用户消息的回复」，池化锚点会把回复
 * 挂到错误的消息上）。
 */
function resolveExplicitReplyToId(explicitReplyToId?: string | null): string | undefined {
  return explicitReplyToId ?? undefined;
}

/**
 * 引用回复（`body.message_reference`）目标解析 —— **只加在 message 工具路径**。
 *
 * 两个 QQ 参数正交（真机探针 2026-12）：
 * - `msg_id` —— 这条算**被动回复**（走被动窗口、不耗主动额度/频控）；
 * - `message_reference` —— 客户端**引用回复 UI**（两者同挂 → HTTP 200 且
 *   客户端渲染为引用回复）。
 *
 * 引用目标恒等于**被动锚点**（同一个 msg_id）：core 的隐式锚点就是
 * currentMessageId（插件 buildToolContext 不返回 currentMessageId ⇒ core 回落到
 * 入站消息的真实 msg_id；群批处理时即 carrier = 批次最后一条）。
 *
 * 门禁（三条同时满足才带引用）：
 * 1. `replyToIdSource === 'implicit'` —— core 的隐式锚点。显式锚点
 *    （`'explicit'`）与无锚点（框架直发 / cron announce）都**不带**：
 *    前者不是 currentMessageId，后者压根没有回复对象；
 * 2. 目标是**群聊**（scope 推导复用现有的 `inferQQBotScope`）—— 用户裁定：
 *    引用回复 UI 只对群（room_event）生效，**单聊不加**（平台侧支持与否
 *    不影响：单聊里做引用回复没有必要）。⚠️ 本门禁只收窄**引用 UI**，
 *    被动锚点（`msg_id`）的适用范围不变——群与单聊都照常带隐式锚点；
 * 3. 锚点**可用** —— 由上游配额闸门判定（`sendTextWithQuota` /
 *    `sendMediaWithQuota` 的 `canReply`）：闸门拒绝 / 过期 / 判死 /
 *    未知 id ⇒ 降级主动 ⇒ **不带引用**（不能引用一条不存在的消息）。
 *
 * ⚠️ **主回复为什么没有引用 UI**（不要写成「插件未声明 durable」——插件
 * **已**声明 durable-final 能力，见 `src/message-adapter.ts` 的
 * `qqbotDurableFinalCapabilities = { text, replyTo, messageSendingHooks }`，
 * core 的 `createChannelMessageAdapterFromOutbound` 也确实把 `durableFinal.send`
 * 桥接到了本契约入口）。真实原因有两条：
 * - QQ 走 core 的 **routed-delivery** 模式（`resolveTurn` 返回 `route` 且**没有**
 *   `runDispatch` ⇒ core 走 `dispatchRoutedChannelTurn`）：主回复由插件自己的
 *   `delivery.deliver`（`src/dispatch/dispatch.ts` 的 `deliverHandler` →
 *   `deliver-pipeline` → `outbound-service`）发出，**不经过本适配器** ⇒
 *   永远拿不到引用；
 * - room_event 下 final 文本按 `message_tool_only` **不自动投递**，发言必须
 *   走 message 工具——那正是唯一会带引用的路径。
 *
 * durable final 虽走契约入口，但它的锚点是**显式**的（durable 载荷自带
 * replyToId），不是 message 工具路径的隐式锚点 ⇒ 门禁第 ① 条不成立。
 */
function resolveMessageReference(ctx: ChannelOutboundSendContext): { message_id: string } | undefined {
  if (ctx.replyToIdSource !== 'implicit') return undefined;
  const replyToId = ctx.replyToId?.trim();
  if (!replyToId) return undefined;
  if (inferQQBotScope(ctx.to) !== 'group') return undefined;
  return { message_id: replyToId };
}

/**
 * 创建框架 ChannelOutboundAdapter 契约入口。
 *
 * 框架可用性判定要求 outbound.sendText 存在（channel-resolution.ts /
 * channel-bootstrap.runtime.ts），sendText/sendMedia 内部走锚点感知包装，
 * 锚点无存活（缺失/过期/判死）时自动降级主动消息。
 */
export function createQQBotChannelOutbound(params: QQBotOutboundAdapterParams = {}) {
  const quotaAdapter = createQQBotOutboundAdapter(params);

  /** 纯文本发送（sendText 与 sendPayload 无键盘分支共用） */
  const sendPlainText = async (
    ctx: ChannelOutboundSendContext,
  ): Promise<ChannelOutboundDeliveryResult> => {
    const account = resolveQQBotAccount(ctx.cfg, ctx.accountId ?? undefined);
    const result = await quotaAdapter.sendTextWithQuota({
      to: ctx.to,
      text: ctx.text ?? '',
      accountId: ctx.accountId ?? undefined,
      replyToId: resolveExplicitReplyToId(ctx.replyToId),
      account,
      log: alog,
      messageReference: resolveMessageReference(ctx),
    });
    if (result.error) throwSendFailure(result);
    return buildChannelDeliveryResult('text', [result]);
  };

  return {
    ...quotaAdapter,
    deliveryMode: 'direct' as const,

    /**
     * 出站目标白名单闸门（框架契约 `outbound.resolveTarget`）。
     *
     * core 在插件**不实现**该钩子时走兜底分支：`to` 非空即放行，通道的
     * `allowFrom` / `groupAllowFrom` 不参与出站判定 ⇒ cron 的
     * `delivery.to` 可绕过入站闸门投递到任意 openid / 群。实现本钩子后，
     * 名单外目标一律 `{ok:false}`（core 按 delivery-target 失败处理）。
     *
     * 口径与入站闸门同源，见 `src/outbound/resolve-target.ts`。
     */
    resolveTarget: resolveQQBotOutboundTarget,

    sendText: async (ctx: ChannelOutboundSendContext): Promise<ChannelOutboundDeliveryResult> =>
      sendPlainText(ctx),

    sendMedia: async (ctx: ChannelOutboundSendContext): Promise<ChannelOutboundDeliveryResult> => {
      const account = resolveQQBotAccount(ctx.cfg, ctx.accountId ?? undefined);
      const resolvedAccountId = ctx.accountId ?? account.accountId;
      const result = await quotaAdapter.sendMediaWithQuota({
        to: ctx.to,
        source: ctx.mediaUrl ?? '',
        text: ctx.text,
        accountId: resolvedAccountId,
        replyToId: resolveExplicitReplyToId(ctx.replyToId),
        account,
        agentId: resolveMCPAgentId(ctx.to, resolvedAccountId, ctx.cfg, alog),
        log: alog,
        messageReference: resolveMessageReference(ctx),
      });
      if (result.error) throwSendFailure(result);
      return buildChannelDeliveryResult('media', [result]);
    },

    /**
     * 带原生按钮的 payload 发送。
     *
     * 框架在 payload 含 `channelData`（或声明了语音意图 / 多媒体且声明
     * `supportsMediaPayload`）时走本路径（见框架
     * `payloadRequiresDurablePayloadTransport` → `hasReplyPayloadContent`
     * 对 `channelData` 的判定），因此 QQ 原生按钮由这里下发。
     *
     * 媒体处理（issue #193）：框架契约里 payload 含媒体
     * （payload.mediaUrls / mediaUrl / attachments，顶层 mediaUrl 回退），
     * 路由到本路径时**必须**由这里下发——此前只发文本 + 按钮，媒体被静默
     * 丢弃。口径与默认路径（deliver-pipeline）一致：
     * - 媒体先行，正文（+按钮）随后（框架 sendTextMediaPayload 与
     *   deliver-pipeline 同序）；
     * - 逐项调 sendMediaWithQuota；audioAsVoice 时显式 mediaKind:'voice'
     *   （QQ 语音气泡；无扩展名的音频 URL 不再误判为文件）；
     * - 媒体失败不抛错，按既有「媒体失败提示」口径回告（正文不因媒体
     *   失败而丢失）。
     *
     * 无按钮且无媒体的 payload 退化为普通文本发送（等价于 `sendText`），
     * 保证该路径对普通消息完全透明。
     */
    sendPayload: async (ctx: ChannelOutboundPayloadContext): Promise<ChannelOutboundDeliveryResult> => {
      const payload = ctx.payload;
      const keyboard = readQQBotKeyboardFromChannelData(payload.channelData);
      const text = payload.text ?? ctx.text ?? '';
      // 语音意图：payload 级优先，顶层回退（对齐框架 sendTextMediaPayload 的
      // `payload.audioAsVoice ?? ctx.audioAsVoice`）
      const audioAsVoice = payload.audioAsVoice ?? ctx.audioAsVoice;
      // 媒体解析与默认路径同源（resolveMediaUrls：mediaUrls → mediaUrl →
      // attachments），去重口径一致——两条路径对同一 payload 必须解析出
      // 同一组媒体（PR #81 评审 N4/N7 同款约束）。
      const mediaUrls = resolveMediaUrls({
        ...payload,
        mediaUrl: payload.mediaUrl ?? ctx.mediaUrl,
      });

      // 无按钮且无媒体 → 走普通文本路径（不引入行为差异）
      if (!keyboard && mediaUrls.length === 0) {
        return sendPlainText(ctx);
      }

      const account = resolveQQBotAccount(ctx.cfg, ctx.accountId ?? undefined);
      const resolvedAccountId = ctx.accountId ?? account.accountId;
      // ── 媒体先行（逐项发送；失败记数并回告，不抛错）──
      // 成功子发送收集（receipt 只收平台已接受的发送；失败媒体不记）
      const subResults: Array<{ messageId?: string }> = [];
      let mediaFailed = 0;
      let firstMediaMessageId: string | undefined;
      for (const url of mediaUrls) {
        const result = await quotaAdapter.sendMediaWithQuota({
          to: ctx.to,
          source: url,
          accountId: resolvedAccountId,
          replyToId: resolveExplicitReplyToId(ctx.replyToId),
          account,
          agentId: resolveMCPAgentId(ctx.to, resolvedAccountId, ctx.cfg, alog),
          log: alog,
          messageReference: resolveMessageReference(ctx),
          ...(audioAsVoice ? { mediaKind: 'voice' as MediaKind } : {}),
        });
        if (result.error) {
          alog.error(`[payload] media send failed: ${result.error}`);
          mediaFailed++;
          continue;
        }
        firstMediaMessageId ??= result.messageId;
        subResults.push(result);
      }
      if (mediaFailed > 0) {
        // 既有口径（deliver-pipeline 的 formatMediaFailureNotice）
        const noticeResult = await quotaAdapter.sendTextWithQuota({
          to: ctx.to,
          text: formatMediaFailureNotice(mediaFailed, mediaUrls.length),
          accountId: resolvedAccountId,
          replyToId: resolveExplicitReplyToId(ctx.replyToId),
          account,
          log: alog,
          messageReference: resolveMessageReference(ctx),
        });
        if (noticeResult.error) {
          alog.error(`[payload] failed to send media failure notice: ${noticeResult.error}`);
        } else {
          subResults.push(noticeResult);
        }
      }

      // ── 正文 + 按钮 ──
      if (keyboard || text) {
        if (keyboard) {
          // Only the originating SDK session can authorize a follow-up.
          // The current destination may route to a different agent.
          for (const row of keyboard.content.rows) {
            for (const button of row.buttons) {
              if (button.action?.data?.startsWith('cb:')) {
                bindCallbackAnchor(button.action.data, resolvedAccountId, ctx.to, ctx.replyToId ?? undefined, ctx.sessionKey);
              }
            }
          }
        }
        const result = await quotaAdapter.sendTextWithQuota({
          to: ctx.to,
          text,
          accountId: resolvedAccountId,
          replyToId: resolveExplicitReplyToId(ctx.replyToId),
          account,
          ...(keyboard ? { keyboard } : {}),
          log: alog,
          messageReference: resolveMessageReference(ctx),
        });
        if (result.error) {
          // issue #194 审查回归（发现 2）：媒体/失败提示已送达后再失败，
          // 必须抛「部分投递」错误并保留已送达 id——否则 retryable 的
          // not_dispatched 会让 core 以为整条 payload 没发出去而重投，
          // 已接受的媒体/提示被重复发送。没有已接受内容时仍按分类抛错。
          const accepted = createChannelDeliveryAccumulator({
            kind: firstMediaMessageId ? 'media' : 'text',
          });
          for (const sub of subResults) {
            accepted.add({
              channel: 'qqbot' as const,
              ...(sub.messageId ? { messageId: sub.messageId } : {}),
            });
          }
          if (accepted.size > 0) {
            throw accepted.partialError(result.cause ?? new Error(result.error));
          }
          throwSendFailure(result);
        }
        subResults.push(result);
        // receipt kind：带 keyboard 归 card（卡片形态），纯文本正文归 text
        const delivery = buildChannelDeliveryResult(keyboard ? 'card' : 'text', subResults);
        // 主 id 口径（#204）：正文优先，无正文 id 时回退首个成功媒体
        return { ...delivery, messageId: result.messageId ?? firstMediaMessageId ?? '' };
      }

      // 纯媒体（无文本无按钮）：receipt kind media，主 id 取首个成功媒体
      return { ...buildChannelDeliveryResult('media', subResults), messageId: firstMediaMessageId ?? '' };
    },

    sanitizeText: ({ text }: { text: string }) => sanitizeQQBotText(text),
    chunker: (text: string, limit: number) => chunkQQBotMarkdown(text, limit),
    chunkerMode: 'markdown' as const,
    textChunkLimit: TEXT_CHUNK_LIMIT,
    shouldSuppressLocalPayloadPrompt: ({ payload }: { payload: unknown }) => isApprovalPayload(payload),

    // ── presentation → QQ 原生按钮 ──────────────────────────────────
    // 框架在 deliver-prepare 装配这两个钩子（契约见 openclaw 的
    // `ChannelOutboundAdapter.presentationCapabilities` /
    // `.renderPresentation`）。缺失时框架会把模型的按钮块降级成
    // **纯文本列表**——这就是此前「声明了 inlineButtons 却落地不了」
    // 的根因。提供后模型生成的按钮在 QQ 客户端真实可点。
    presentationCapabilities: QQBOT_PRESENTATION_CAPABILITIES,

    /**
     * **按账号**解析 presentation 能力（框架契约：优先于静态声明）。
     *
     * 账号把内联按钮关掉（`capabilities.inlineButtons: "off"`）时，
     * 这里把 `buttons` 置 false ⇒ 框架在适配阶段就把按钮块**自动降级为纯文本**
     * （`adaptMessagePresentationForChannel`），模型写的正文一字不丢。
     *
     * ⚠️ 会话级收窄（dm / group / allowlist）**不在这里做**——本钩子拿不到投递
     * 目标（只有 cfg / accountId / formatting），故那部分由 `renderPresentation`
     * 按 `ctx.to` 判定。两处都走 `resolveQQBotInlineButtonsScope` 这一份结论。
     */
    resolvePresentationCapabilities: ({ cfg, accountId }: {
      cfg: OpenClawConfig;
      accountId?: string | null;
    }) => {
      if (resolveQQBotInlineButtonsScope(cfg, accountId) === 'off') {
        return { ...QQBOT_PRESENTATION_CAPABILITIES, buttons: false };
      }
      return QQBOT_PRESENTATION_CAPABILITIES;
    },

    /**
     * 把框架的 presentation 渲染为 QQ 原生 keyboard。
     *
     * 产物挂在 `payload.channelData.qqbot.keyboard`（与 Telegram 的
     * `channelData.telegram.buttons` 同构），由出站层取出发给平台。
     *
     * 失败语义：**绝不抛错**。任何映射异常都降级为「保留文本、丢弃按钮」，
     * 因为 QQ 消息一旦因异常丢失不可恢复。
     */
    renderPresentation: ({ payload, presentation, ctx }: {
      payload: Record<string, unknown>;
      presentation: MessagePresentation;
      ctx: { cfg?: OpenClawConfig; to?: string; accountId?: string | null };
    }) => {
      try {
        // 防御层：fallback 模式下框架会把 payload.text 置空后再调本钩子
        //（期待通道自行合成文本，Telegram 即如此），先回填避免空正文。
        // 详见 presentation-buttons.ts 的 backfillQQBotPresentationFallbackText。
        const effectivePayload = backfillQQBotPresentationFallbackText(payload, presentation);

        // ── 会话级收窄（issue #123）────────────────────────────────
        // 账号的 `capabilities.inlineButtons` 作用域若不允许本次投递带按钮，
        // 就**丢弃控件、保留正文**（框架惯例）——正文一字不丢，用户看到的
        // 是纯文本而不是按钮。
        //
        // ⚠️ 判定与提示词侧（`messageToolHints` / `messageToolCapabilities`）
        // **同源**：都走 `resolveQQBotInlineButtonsScope`。两处各算各的必然出现
        // 「提示词说有按钮、实际发不出去」的错配。
        //
        // ⚠️ 账号只解析**一次**：把解析出的 `accountId` 再喂给作用域解析器，
        // 避免「默认账号 id 解析」在两条路径上各算一遍。
        // ⚠️ 账号 id 缺省时按 **default 账号**（= 通道顶层配置）处理——
        // 默认账号解析按「可运行性」（appId + 凭据来源）判定，而渲染路径每条消息都走；
        // 凭据暂存备份机制已移除（issue #143），该路径不再读盘。
        const outboundCfg = (ctx.cfg ?? {}) as OpenClawConfig;
        const account = resolveQQBotAccount(
          outboundCfg,
          ctx.accountId ?? DEFAULT_ACCOUNT_ID,
        );
        const scope = resolveQQBotInlineButtonsScope(outboundCfg, account.accountId);
        if (scope !== 'all' && !isQQBotInlineButtonsEnabledForTarget(scope, ctx.to, account)) {
          const { presentation: _p, ...rest } = effectivePayload;
          return rest as typeof payload;
        }

        const channelData = effectivePayload.channelData as Record<string, unknown> | undefined;
        // ask_user 上下文：把框架 question action 的 optionValue 映射回
        // QQ 回调所需的选项索引（无此上下文时 question 按钮被丢弃）。
        const questionContext = readQQQuestionContext(channelData);
        const issue = callbackIssuer(outboundCfg, account.accountId, ctx.to);
        const keyboard = renderQQBotKeyboard(presentation, questionContext, issue);
        if (!keyboard) {
          // 没有可落地的按钮 → 丢弃 presentation，保留正文。
          const { presentation: _p, ...rest } = effectivePayload;
          return rest as typeof payload;
        }
        const dropped = countDroppedPresentationControls(presentation, questionContext, issue);
        if (dropped.dropped > 0) {
          alog.debug?.(
            `[qqbot] presentation: ${dropped.dropped} control(s) not renderable on QQ ` +
            `(${JSON.stringify(dropped.reasons)})`,
          );
        }
        const { presentation: _p, ...rest } = effectivePayload;
        return {
          ...rest,
          channelData: {
            ...channelData,
            qqbot: {
              ...(channelData?.qqbot as Record<string, unknown> | undefined),
              keyboard,
            },
          },
        } as typeof payload;
      } catch (err) {
        alog.warn?.(
          `[qqbot] renderPresentation failed, degrading to plain text: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        const { presentation: _p, ...rest } = payload;
        return rest as typeof payload;
      }
    },
  };
}

export const qqbotChannelOutbound = createQQBotChannelOutbound({
  shouldSuppressLocalPayloadPrompt: () => false,
  shouldTreatDeliveredTextAsVisible: () => true,
  preferFinalAssistantVisibleText: true,
});
