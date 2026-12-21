/**
 * 出站 Deliver Pipeline — 处理 AI 回复的富媒体分发
 *
 * 框架通过 ReplyPayload 结构化字段投递回复：
 *   - text:         纯文本
 *   - mediaUrl:     单个媒体 URL
 *   - mediaUrls:    多个媒体 URL
 *   - audioAsVoice: 语音气泡（TTS）
 *
 * Pipeline 按顺序处理：
 *   1. 语音意图 — audioAsVoice (TTS → SILK → 发送)
 *   2. 媒体发送 — mediaUrl / mediaUrls（图片/文件/视频）
 *   3. 纯文本回复 — 走 debounce 合并
 */
import { sendMedia, type SendMediaResult } from './media-send.js';
import { createChannelDeliveryAccumulator } from 'openclaw/plugin-sdk/channel-outbound';
import { throwSendFailure } from './send-failure.js';
import type { MediaKind, SendResult } from './outbound-service.js';
import type { DeliverDebouncer } from './debounce.js';
import type { PluginLogger } from '../utils/plugin-logger.js';
import { isPathInAllowedRoots } from './local-file-router.js';
import * as path from 'node:path';
import * as os from 'node:os';

// ── 类型 ──

export interface DeliverPayload {
  isCommentary?: boolean;
  text?: string;
  mediaUrl?: string;
  mediaUrls?: string[];
  audioAsVoice?: boolean;
  /**
   * agent run 失败通知 payload（框架 markAgentRunFailureReplyPayload 必置 true）。
   * 这类文本从未进入流式通道（模型死在半路），流式去重早退对它不适用。
   */
  isError?: boolean;
}

export interface DeliverInfo {
  kind: string;
}

export interface DeliverContext {
  /** 同一轮的普通投递和流式转发共享，TTS 不参与附件去重。 */
  mediaState?: {
    delivered: Set<string>;
    pending: Map<string, Promise<SendMediaResult>>;
  };
  qualifiedTarget: string;
  accountId: string;
  replyToId: string;
  /** 会话类型（用于判断语音是否可用） */
  chatScope?: 'direct' | 'group';
  /** 发送文本（opts.auxiliary = 辅助提示如「媒体发送失败」回告——参与发送结算但不进正文 content） */
  sendText: (to: string, text: string, opts?: { auxiliary?: boolean }) => Promise<SendResult>;
  /** 发送媒体 */
  sendMedia: (to: string, source: string, opts?: { text?: string; mediaKind?: MediaKind }) => Promise<SendResult>;
  /** TTS 文字转语音（返回本地音频路径，失败返回 null） */
  textToSpeech?: (params: { text: string; cfg?: unknown; channel?: string; accountId?: string }) => Promise<{ audioPath: string | null; error?: string }>;
  /** 音频文件转 SILK Base64（QQ 语音格式） */
  audioFileToSilkBase64?: (audioPath: string) => Promise<string | null>;
  /** 出站文本合并防抖（可选，启用时纯文本走 debounce） */
  debouncer?: DeliverDebouncer;
  /** 同步发送结果回报（投递结果回传用；只做登记，不改任何计数） */
  onSendResult?: (result: SendResult) => void;
  /** 运行时配置 */
  cfg?: unknown;
  /** 日志 */
  log?: PluginLogger;
  /** Agent ID（用于解析相对文件路径的工作区） */
  agentId?: string;
}

/**
 * 解析 ReplyPayload 中的媒体 URL 列表（优先 mediaUrls，fallback 单个 mediaUrl，
 * 再 fallback attachments[].url/path）
 *
 * 列表内去重：同一 URL 出现多次只发一次（否则收件人收到同一附件的多份副本）。
 * 流式早退路径（dispatch 的 forwardMediaUrls）与默认路径共用本函数——两条
 * 路径对同一 payload 必须解析出同一组媒体，否则会出现「一边发一边丢」或
 * 「重复发送」（PR #81 评审 N4/N7）。
 */
export function resolveMediaUrls(payload: DeliverPayload): string[] {
  const raw = resolveMediaUrlsRaw(payload);
  // 保留首次出现顺序去重
  return [...new Set(raw)];
}

function resolveMediaUrlsRaw(payload: DeliverPayload): string[] {
  if (payload.mediaUrls?.length) {
    return payload.mediaUrls.filter(Boolean);
  }
  if (payload.mediaUrl) {
    return [payload.mediaUrl];
  }
  // attachments[].path → 本地文件路径（findLocalPath() 展开可能相对路径）
  return resolveAttachmentPaths(payload);
}

function resolveAttachmentPaths(payload: DeliverPayload): string[] {
  const attachments = (payload as any).attachments as Array<{ path?: string; url?: string }> | undefined;
  if (!attachments?.length) return [];
  return attachments
    .map((a) => a.url ?? a.path)
    .filter((p): p is string => typeof p === 'string' && p.length > 0);
}

/**
 * 出站 Deliver Pipeline
 *
 * 按顺序处理：
 * 1. 语音意图 → TTS
 * 2. 媒体发送 → mediaUrl / mediaUrls
 * 3. 纯文本回复 → debounce 合并
 */
export async function deliverReply(
  payload: DeliverPayload,
  _info: DeliverInfo | undefined,
  ctx: DeliverContext,
): Promise<void> {
  const text = payload.text?.trim() ?? '';
  const mediaUrls = resolveMediaUrls(payload);
  const hasMedia = mediaUrls.length > 0;

  ctx.log?.debug(`[text] textLen=${text.length} mediaCount=${mediaUrls.length}`);

  // ── Layer 1: 语音意图 ──
  if (payload.audioAsVoice) {
    if (ctx.textToSpeech && text) {
      const handled = await handleVoiceIntent(text, ctx);
      if (handled) {
        return; // 语音已发送，不再重复发送媒体或文本
      }
    }
    // TTS 不可用或合成失败 → 降级为纯文本 + 媒体
  }

  // ── Layer 2: 媒体发送 ──
  if (hasMedia) {
    // 媒体发送失败**不立即抛**：正文还要发（用户至少拿到正文 + 失败提示）。
    // 媒体结果收进 outcome，等正文发完再决定抛什么（issue #194）。
    const outcome = await sendMediaUrls(ctx, mediaUrls);
    // 附带文本一并发送
    if (text) {
      const result = await ctx.sendText(ctx.qualifiedTarget, text);
      if (result.error) {
        ctx.log?.error(`[media] sendText failed: ${result.error}`);
        outcome.textFailure = result;
      } else {
        // 正文已成功送达 ⇒ 这是「部分可见」的证据，必须计入 accepted +
        // accumulator（issue #194 审查回归）：
        // 否则「媒体被平台业务拒绝（not_dispatched / 可重试）+ 正文成功」
        // 会被 throwDeliveryOutcome 判成 accepted=0 ⇒ 抛 retryable 的
        // PlatformMessageNotDispatchedError ⇒ core 以为「什么都没发出去」而
        // 重试整条 payload ⇒ 用户重复收到正文。计入后走 partialError，core
        // 记 partial_failed 并保留已送达的正文 id，不再重试。
        outcome.accepted++;
        outcome.accumulator.add({
          channel: 'qqbot' as const,
          ...(result.messageId ? { messageId: result.messageId } : {}),
        });
      }
    }
    throwDeliveryOutcome(outcome, ctx);
    return;
  }

  // ── Layer 3: 纯文本回复 ──
  if (!text) return;

  if (ctx.debouncer) {
    const result = await ctx.debouncer.enqueue(ctx.qualifiedTarget, text);
    if (result?.error) {
      ctx.log?.error(`[text] sendText failed: ${result.error}`);
      throwSendFailure(result);
    }
  } else {
    const result = await ctx.sendText(ctx.qualifiedTarget, text);
    if (result.error) {
      ctx.log?.error(`[text] sendText failed: ${result.error}`);
      // 交给框架判定（issue #194）：错误类型决定 core 记「可重试的未派发」
      // 还是「结果不明」。吞掉它 = core 只能记「不可见」，重试与否全靠猜。
      throwSendFailure(result);
    }
  }
}

/**
 * 一次媒体投递的结果（issue #194）。
 *
 * - `accepted` —— 平台已接受的可见内容条数（媒体 + 随附正文 + 媒体失败提示；
 *   三者任一成功即构成「部分可见」的证据，防止 core 重投已送达的内容）；
 * - `failed` —— 失败的媒体条数；
 * - `firstError` —— 首个失败的原始结果（用于抛可判定的错误）；
 * - `textFailure` —— 正文发送失败的结果（媒体路径下正文是第二段发送）；
 * - `partialError` —— 已接受部分对应的 partial-delivery error（accepted > 0）。
 */
interface MediaSendOutcome {
  accepted: number;
  failed: number;
  firstError?: SendResult;
  textFailure?: SendResult;
  /** 已接受部分的收集器（accepted > 0 时用它构造 partial-delivery error） */
  accumulator: ReturnType<typeof createChannelDeliveryAccumulator>;
}

/**
 * 媒体路径的最终处置（issue #194）。
 *
 * 1. 有内容已被平台接受（媒体或正文）⇒ 抛 partial-delivery error：core 据此
 *    把本次投递记成 `partial_failed`，并保留已接受的消息 id——否则「用户看到
 *    了一半」会被记成普通失败/不可见，已发出的消息 id 也丢了；
 * 2. 什么都没发出去 ⇒ 抛可判定的错误（确定没发出去 ⇒ not_dispatched；
 *    结果不明 ⇒ 原样抛）。
 */
function throwDeliveryOutcome(outcome: MediaSendOutcome, ctx: DeliverContext): void {
  const hadFailure = outcome.failed > 0 || !!outcome.textFailure;
  if (!hadFailure) return;
  if (outcome.accepted > 0) {
    // 已有内容被平台接受 ⇒ 部分投递：把已接受的部分作为证据交给框架
    const cause = outcome.textFailure?.error
      ?? outcome.firstError?.error
      ?? 'media delivery partially failed';
    throw outcome.accumulator.partialError(new Error(cause));
  }
  // 任一部分禁止重放时，不能让另一部分的可重试错误触发整包重投。
  const failure = outcome.textFailure?.failure === 'not_dispatched' && !outcome.textFailure.permanent
    && outcome.firstError ? outcome.firstError : outcome.textFailure ?? outcome.firstError;
  if (failure?.error) {
    throwSendFailure(failure);
  }
  if (outcome.failed > 0) {
    ctx.log?.error(`[media] ${outcome.failed} media send(s) failed`);
  }
}

/**
 * 媒体发送失败的用户可见提示文案（流式早退路径与默认路径共用，避免两套口径）。
 */
export function formatMediaFailureNotice(failed: number, total: number): string {
  return failed === total
    ? `⚠️ 媒体发送失败（${failed} 个），请重试`
    : `⚠️ ${failed}/${total} 个媒体发送失败`;
}

// ── 媒体批量发送 ──

/** 已成功的附件跳过，在途请求共享回执，失败后允许下一次投递重试。 */
export function requestAttachment(ctx: DeliverContext, url: string): Promise<SendMediaResult> | undefined {
  const state = ctx.mediaState;
  if (state?.delivered.has(url)) return;
  const existing = state?.pending.get(url);
  if (existing) return existing;

  const request = sendMedia({
    to: ctx.qualifiedTarget,
    source: url,
    replyToId: ctx.replyToId,
    accountId: ctx.accountId,
    log: ctx.log,
    agentId: ctx.agentId,
  }).then((result) => {
    if (!result.error) state?.delivered.add(url);
    return result;
  }).finally(() => state?.pending.delete(url));
  state?.pending.set(url, request);
  return request;
}

async function sendMediaUrls(ctx: DeliverContext, urls: string[]): Promise<MediaSendOutcome> {
  const failedUrls: string[] = [];
  // 累积「平台已接受」的媒体发送（issue #194）：部分可见后失败时，框架据此
  // 记 `partial_failed` 并保留已接受的消息 id，而不是把整次投递记成普通失败。
  const accumulator = createChannelDeliveryAccumulator({ kind: 'media' });
  const outcome: MediaSendOutcome = { accepted: 0, failed: 0, accumulator };
  for (const url of urls) {
    const request = requestAttachment(ctx, url);
    if (!request) continue;
    const result = await request;
    // 直接调模块级 sendMedia 的发送不经 ctx.sendMedia，收集器看不到——
    // 经钩子登记（成功与失败都报），供 deliver 回传结算（不改任何计数）
    ctx.onSendResult?.(result);
    if (result.error) {
      ctx.log?.error(`[media] ${result.error}`);
      failedUrls.push(url);
      outcome.failed++;
      if (!outcome.firstError || (outcome.firstError.failure === 'not_dispatched' && !outcome.firstError.permanent)) {
        outcome.firstError = result;
      }
      continue;
    }
    outcome.accepted++;
    accumulator.add({
      channel: 'qqbot' as const,
      ...(result.messageId ? { messageId: result.messageId } : {}),
    });
  }

  // 媒体发送失败时通知用户（辅助提示：进发送结算、不进正文 content——
  // dispatch 侧 sendText 包装按 auxiliary 排除，issue #205 审查 minor）
  if (failedUrls.length > 0) {
    const count = failedUrls.length;
    const total = urls.length;
    const failMsg = formatMediaFailureNotice(count, total);
    const textResult = await ctx.sendText(ctx.qualifiedTarget, failMsg, { auxiliary: true });
    if (textResult.error) {
      ctx.log?.error(`[media] failed to send failure notification: ${textResult.error}`);
    } else {
      // issue #194 审查回归（发现 3）：失败提示是**用户可见的已送达内容**。
      // 不计入 ⇒ 「媒体 not_dispatched + 提示成功 + 无正文」被判 accepted=0
      // ⇒ 抛 retryable not_dispatched ⇒ core 重投整条 payload ⇒ 提示在
      // 退避重试中被反复发送。计入后走 partialError，不再重试。
      outcome.accepted++;
      accumulator.add({
        channel: 'qqbot' as const,
        ...(textResult.messageId ? { messageId: textResult.messageId } : {}),
      });
    }
  }
  return outcome;
}

// ── 语音意图处理 ──

async function handleVoiceIntent(text: string, ctx: DeliverContext): Promise<boolean> {
  if (!text || !ctx.textToSpeech) return false;

  // 仅 c2c/group 支持语音消息；其他场景 fallback 发文本
  if (ctx.chatScope && ctx.chatScope !== 'direct' && ctx.chatScope !== 'group') {
    return false;
  }

  try {
    const ttsResult = await ctx.textToSpeech({
      text,
      cfg: ctx.cfg,
      channel: 'qqbot',
      accountId: ctx.accountId,
    });

    if (!ttsResult.audioPath) {
      ctx.log?.error(`[tts] TTS failed: ${ttsResult.error ?? 'no audio path returned'}`);
      return false;
    }

    // TTS 路径安全校验：确保音频文件在允许的临时目录内
    if (!isTtsPathSafe(ttsResult.audioPath)) {
      ctx.log?.error(`[tts] TTS audio path blocked: ${ttsResult.audioPath}`);
      return false;
    }

    // 优先走 SILK base64
    if (ctx.audioFileToSilkBase64) {
      const silkBase64 = await ctx.audioFileToSilkBase64(ttsResult.audioPath);
      if (silkBase64) {
        const result = await ctx.sendMedia(ctx.qualifiedTarget, silkBase64, { mediaKind: 'voice' });
        if (result.error) ctx.log?.error(`[tts] sendVoice(base64) failed: ${result.error}`);
        return !result.error;
      }
      ctx.log?.error(`[tts] SILK conversion failed, trying localPath fallback`);
    }

    // Fallback: 直接发本地路径（SDK 内部处理格式转换）
    const result = await ctx.sendMedia(ctx.qualifiedTarget, ttsResult.audioPath, { mediaKind: 'voice' });
    if (result.error) {
      ctx.log?.error(`[tts] sendVoice(localPath) failed: ${result.error}`);
      return false;
    }
    return true;
  } catch (err) {
    ctx.log?.error(`[tts] TTS/voice send failed: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

// ── TTS 路径安全 ──

const TTS_ALLOWED_ROOTS = [
  path.join(os.homedir(), '.openclaw'),
  os.tmpdir(),
  '/tmp',
];

function isTtsPathSafe(audioPath: string): boolean {
  if (!path.isAbsolute(audioPath)) return false;
  return isPathInAllowedRoots(audioPath, TTS_ALLOWED_ROOTS);
}
