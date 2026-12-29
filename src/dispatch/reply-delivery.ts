import { isCompleteAgentPreamble } from 'openclaw/plugin-sdk/channel-outbound';
import type { ResolvedQQBotAccount } from '../types.js';
import type { PluginLogger } from '../utils/plugin-logger.js';
import { handleStreamBoundary, type StreamingController } from '../outbound/streaming-controller.js';
import type { ProgressCardPublisher } from '../outbound/progress-card-publisher.js';
import { sendText } from '../outbound/outbound-service.js';
import { isAskUserPayload, isNonSingleAskUserPayload } from '../features/question-payload.js';
import { sendMedia } from '../outbound/media-send.js';
import { deliverReply, resolveMediaUrls, type DeliverPayload, type DeliverInfo, type DeliverContext } from '../outbound/deliver-pipeline.js';
import { filterDeliveredMedia, forwardMediaUrls } from '../outbound/media-forward.js';
import { createSyncDeliveryScope, type DeliveryResult, type SyncDeliveryScope } from './delivery-settlement.js';
import { DeliverDebouncer } from '../outbound/debounce.js';
import { deliverAskUser } from '../features/question-flow.js';

interface ReplyDeliveryOptions {
  commentaryEnabled?: boolean;
  account: ResolvedQQBotAccount;
  qualifiedTarget: string;
  replyToId: string;
  isGroup: boolean;
  peerId: string;
  agentId?: string;
  sessionKey: string;
  cfg: unknown;
  ttsRuntime?: Pick<DeliverContext, 'textToSpeech' | 'audioFileToSilkBase64'>;
  streamingController: StreamingController | null;
  combinedAbortSignal: AbortSignal;
  progressPublisher: ProgressCardPublisher | null;
  dlog?: PluginLogger;
  mediaLog?: PluginLogger;
}

/** 每轮共用发送计数、去重集合和防抖窗口，每次 deliver 单独收集投递凭据。 */
export function createReplyDelivery(options: ReplyDeliveryOptions) {
  const {
    account, qualifiedTarget, replyToId, isGroup, peerId, agentId, sessionKey,
    cfg, ttsRuntime, streamingController, combinedAbortSignal, progressPublisher, dlog, mediaLog,
  } = options;

  const debounceConfig = account.config?.deliverDebounce;
  const debouncer = debounceConfig?.enabled !== false
    ? new DeliverDebouncer(debounceConfig, async (targetId, mergedText) => {
        const result = await sendText({ to: targetId, text: mergedText, accountId: account.accountId, replyToId, account });
        trackOutbound(result, 'debounce');
        // 结果回传给首条入队方（enqueue 在 flush 后 resolve），计数口径不变
        return result;
      }, dlog)
    : undefined;

  const deliveredMediaUrls = new Set<string>();
  const deliverCtx: DeliverContext = {
    mediaState: { delivered: deliveredMediaUrls, pending: new Map() },
    qualifiedTarget,
    accountId: account.accountId,
    replyToId,
    chatScope: isGroup ? 'group' : 'direct',
    cfg,
    debouncer: debouncer?.enabled ? debouncer : undefined,
    // opts.auxiliary 由收集器包装消费（辅助提示不进正文 content）；base 层只透传
    sendText: (to, text, _opts) => sendText({ to, text, accountId: account.accountId, replyToId, account })
      .then((result) => trackOutbound(result, 'deliverCtx.sendText')),
    sendMedia: (to, source, opts) => sendMedia({
      to,
      source,
      text: opts?.text ?? '',
      replyToId,
      accountId: account.accountId,
      agentId,
      log: deliverCtx.log,
    }).then((result) => trackOutbound(result, 'deliverCtx.sendMedia')),
    textToSpeech: ttsRuntime?.textToSpeech?.bind(ttsRuntime),
    audioFileToSilkBase64: ttsRuntime?.audioFileToSilkBase64?.bind(ttsRuntime),
    log: mediaLog,
    agentId: agentId ?? 'default',
  };

  /**
   * 已认领的尾巴文本（同一 dispatch 生命周期内）。
   *
   * 两个重叠的 final 投递会在任一排队的 finalize() 执行前各自读到 parked；
   * 最后一个 stream 段此前已封口时 absorbFinalText 无法在没有 session 的
   * 情况下推进差量基准 → 两个回调算出**同一份** remainder 并各发一次
   * （usage footer 发两遍，PR #81 评审 N8）。认领制：发送前先登记，同一
   * remainder 只发一次。
   */
  const claimedFinalTails = new Set<string>();

  /**
   * 流式 final 尾巴差量补发（usage footer 等，PR #81 评审 L3 抽取）。
   * 两处消费——park 场景 deliver 回调内 / dispatch 末尾兜底——共用同一实现，
   * 防止两份四条件逻辑各自演化分叉。调用方负责各自的门控条件
   * （!aborted / !shouldSuppressFinalTailFallback 等）。返回是否实际发送。
   *
   * sendText 失败返回 {error} 而**不抛错**：不检查就是把失败当成功——parked
   * 场景 dispatch 已收尾，末尾兜底不会再跑，footer 就此静默丢失
   * （PR #81 评审 N5）。仅在明确未投递且非永久失败时重试一次。
   */
  const sendFinalTailRemainder = async (finalText: string, via: string): Promise<boolean> => {
    if (!streamingController) return false;
    const remainder = streamingController.computeUnsentRemainder(finalText).trim();
    if (!remainder) return false;
    if (claimedFinalTails.has(remainder)) {
      dlog?.info(`[stream-final] ${via} skipped: tail already claimed chars=${remainder.length}`);
      return false;
    }
    claimedFinalTails.add(remainder);
    dlog?.info(`[stream-final] ${via} chars=${remainder.length}`);
    for (let attempt = 1; attempt <= 2; attempt++) {
      if (combinedAbortSignal.aborted) return false;
      try {
        const result = await deliverCtx.sendText(qualifiedTarget, remainder);
        if (!result.error) return true;
        if (result.failure !== 'not_dispatched' || result.permanent) {
          dlog?.warn(`[stream-final] ${via} not retrying: ${result.failure ?? 'unknown'}`);
          return false;
        }
        dlog?.warn(`[stream-final] ${via} send failed (attempt ${attempt}/2): ${String(result.error)}`);
      } catch (err) {
        dlog?.warn(
          `[stream-final] ${via} send threw (attempt ${attempt}/2): ${err instanceof Error ? err.message : String(err)}`,
        );
        return false; // 未分类异常，无法确认平台是否收到
      }
    }
    dlog?.error(`[stream-final] ${via} tail dropped after retries chars=${remainder.length}`);
    return false;
  };

  const deliveredTexts = new Set<string>();
  // 流式 turn 的 final payload 文本暂存：框架把 usage footer（/usage tokens|full）
  // 等追加在 final 文本尾部（框架 appendUsageLine），流式增量永不包含——
  // 收尾后按前缀差量补发未流出部分（见 dispatch 末尾 [stream-final] 段）
  let pendingStreamFinalText: string | undefined;
  let deliverErrorCount = 0;
  // 流式收尾时因 turn 被取消而主动 abort（PR #81 复审 R2）：此状态下用户
  // 主动放弃了本轮，不应再发「失败兜底」消息（那是对一次被取消的回复的噪声）
  let streamingCancelled = false;
  // 出站发送成功/失败计数：deliver-pipeline 对 sendText {error} 只记日志不抛错，
  // 这里在 dispatch 拥有的发送闭包边界上统计，作为"用户是否收到可见回复"的判据。
  let outboundSendOk = 0;
  let outboundSendFail = 0;
  const trackOutbound = <T extends { error?: string }>(result: T, via: string): T => {
    if (result.error) {
      outboundSendFail++;
      dlog?.error(`outbound send failed via ${via}: ${String(result.error)}`);
    } else {
      outboundSendOk++;
    }
    return result;
  };

  // Commentary has its own receipt. It must not close progress cards, debounce
  // into a final, or count as successful final delivery in the failure fallback.
  const commentarySeen = new Set<string>();
  const deliverCommentary = async (payload: DeliverPayload, info?: DeliverInfo): Promise<DeliveryResult | undefined> => {
    const text = payload.text?.trim();
    const source = info?.kind === 'preamble' ? 'preamble' : 'payload';
    if (!options.commentaryEnabled || combinedAbortSignal.aborted || !text || commentarySeen.has(text)) {
      dlog?.debug(`[commentary] source=${source} skipped chars=${text?.length ?? 0}`);
      return { visibleReplySent: false, suppression: { reason: 'no_visible_result' } };
    }
    commentarySeen.add(text);
    dlog?.info(`[commentary] source=${source} sending chars=${text.length}`);
    const scope = createSyncDeliveryScope({
      ...deliverCtx,
      debouncer: undefined,
      sendText: (to, body) => sendText({ to, text: body, accountId: account.accountId, replyToId, account }),
    });
    try {
      await deliverReply({ text }, info, scope.ctx);
      const result = scope.resolve();
      if (result?.visibleReplySent) {
        deliveredTexts.add(text);
        dlog?.info(`[commentary] source=${source} accepted chars=${text.length}`);
      }
      else dlog?.warn(`[commentary] source=${source} unconfirmed`);
      return result;
    } catch {
      dlog?.warn(`[commentary] source=${source} failed`);
      return scope.resolve();
    }
  };

  // Embedded tools can emit only a progress event. CLI runners mark events
  // paired with a durable block so that the routed payload owns delivery.
  let progressTail = Promise.resolve();
  const enqueueCommentary = (payload: DeliverPayload, info?: DeliverInfo) => {
    const pending = progressTail.then(() => deliverCommentary(payload, info));
    progressTail = pending.then(() => {}, () => {});
    return pending;
  };
  const onItemEvent = async (item: {
    kind?: string; phase?: string; progressText?: string;
    suppressDurableProgress?: boolean; hideFromChannelProgress?: boolean; suppressChannelProgress?: boolean;
  }) => {
    if (item.kind !== 'preamble' || item.suppressDurableProgress || item.hideFromChannelProgress
      || item.suppressChannelProgress || !isCompleteAgentPreamble(item)) return false;
    const text = item.progressText?.trim();
    if (!text || /^(NO_REPLY|HEARTBEAT_OK)$/i.test(text)) return false;
    const result = await enqueueCommentary({ text, isCommentary: true }, { kind: 'preamble' });
    return result?.visibleReplySent === true;
  };

  const deliverHandler = async (payload: DeliverPayload, info?: DeliverInfo): Promise<DeliveryResult | undefined> => {
    if (payload.isCommentary && !payload.isError && !payload.audioAsVoice && !resolveMediaUrls(payload).length) {
      return enqueueCommentary(payload, info);
    }
    if (options.commentaryEnabled) {
      await progressTail;
      // A queued preamble may finish after the turn was cancelled.
      if (combinedAbortSignal.aborted) {
        return { visibleReplySent: false, suppression: { reason: 'no_visible_result' } };
      }
    }
    const delivery = createSyncDeliveryScope(deliverCtx);
    try {
      await deliverPayloadOnce(payload, info, delivery);
    } catch (err) {
      deliverErrorCount++;
      dlog?.error(`deliver error: ${err instanceof Error ? err.message : String(err)}`);
      // 保留原始错误，让框架区分未发送、部分投递和结果未知。
      throw err;
    }
    return delivery.resolve();
  };

  const deliverPayloadOnce = async (
    payload: DeliverPayload,
    info: DeliverInfo | undefined,
    delivery: SyncDeliveryScope,
  ): Promise<void> => {
    let questionFallbackPending = false;
    const kind = info?.kind;
    // **本次实际投递的正文**（issue #208）：ask_user 题卡发送失败后的纯文本
    // 兜底会把它重渲成中文卡文（payload.text 随之改写）⇒ 此变量必须跟着
    // 改写同步更新，否则下游（去重集合 / 结算 content / 流式吸收）拿到的
    // 仍是框架英文原文。
    let text = payload.text?.trim() ?? '';
    dlog?.debug(`deliver kind=${kind ?? 'none'} textLen=${text.length} voice=${!!payload.audioAsVoice}`);

    // 即使后续附件失败，已经发出或排队的正文也要去重。语音以实际媒体发送为准。
    const sendBody = async (body: DeliverPayload) => {
      const before = delivery.mediaSends;
      try {
        await deliverReply(body, info, delivery.ctx);
      } finally {
        if (text && (delivery.deliveredBodyTexts.includes(text)
          || delivery.queuedBodyTexts.includes(text)
          || (body.audioAsVoice && delivery.mediaSends > before))) {
          deliveredTexts.add(text);
        }
      }
    };

    // Progress card：正文级投递开始（final/媒体/ask_user/审批等；kind 'tool'
    // 是 verbose 工具进度通知，不算）后停止卡片发布，并等待 in-flight 的
    // 卡片发送落地再放行正文——保证卡片永不晚于答案
    if (progressPublisher && kind !== 'tool') {
      progressPublisher.stop(`deliver kind=${kind ?? 'none'}`);
      await progressPublisher.drain();
    }

    // 题卡失败时必须让 block 正文穿过流式早退，保留原有去重和结算路径。
    // ask_user 题卡路径**仅 c2c**：群聊若异常收到 askUser payload，按普通
    // payload 走原投递路径（不建 pending、不渲染题卡），并打一条 warn 让
    // 「群聊没有 ask_user 工具」这个外部假设被打破时可观测。
    const candidate = payload as Parameters<typeof isAskUserPayload>[0];
    const isAskUser = isAskUserPayload(candidate) || isNonSingleAskUserPayload(candidate);
    if (text && isGroup && isAskUser) {
      dlog?.warn(
        `[question] askUser payload in group ignored (ask_user is c2c-only) account=${account.accountId}`,
      );
    }
    if (text && !isGroup && isAskUser) {
      const outcome = await deliverAskUser({
        ask: candidate.channelData.askUser, text, account, peerId,
        to: qualifiedTarget, anchorMsgId: replyToId, sessionKey,
        signal: combinedAbortSignal, stream: streamingController, log: dlog,
        onStreamSend: () => { delivery.unobserved = true; },
        onCard: (result) => {
          delivery.recordCard(result);
          outboundSendOk++;
        },
        hasSent: () => outboundSendOk > 0,
      });
      if (outcome.kind === 'handled') return;
      if (outcome.kind === 'fallback') {
        outboundSendFail++;
        questionFallbackPending = true;
        text = outcome.text;
        payload = { ...payload, text };
      }
    }

    const forwardMedia = async () => {
      if (combinedAbortSignal.aborted) return;
      const failures = await forwardMediaUrls(payload, delivery.ctx, dlog, combinedAbortSignal);
      outboundSendFail += failures;
    };

    // 题卡失败的 block 文本必须走默认路径；流式控制器只吸收 final 正文。
    if (streamingController?.hasStarted && !streamingController.shouldFallbackToStatic && !questionFallbackPending) {
      delivery.unobserved = true;
      if (kind === 'final' || kind === 'tool') {
        if (kind === 'final' && text && !payload.isError && !combinedAbortSignal.aborted) {
          dlog?.info(`[stream-final] payload received chars=${text.length}`);
        }
        const action = await handleStreamBoundary(
          streamingController, kind, text, payload.isError === true, combinedAbortSignal,
        );
        if (action === 'check-tail' && !combinedAbortSignal.aborted && !streamingController.shouldSuppressFinalTailFallback) {
          await sendFinalTailRemainder(text, 'parked late tail');
        }
        // 流式只承接文本，提前返回前仍须转发附件。
        await forwardMedia();
      }
      if (payload.isError === true) {
        dlog?.info(`run-failure notice bypasses streaming dedup (kind=${kind ?? 'none'} textLen=${text.length})`);
      } else if (!streamingController.shouldFallbackToStatic) {
        // 只有绕过普通投递时才提前发 block 媒体，否则同一附件会进入两条路径。
        if (kind === 'block' && !combinedAbortSignal.aborted) {
          if (payload.audioAsVoice) await sendBody(payload);
          else await forwardMedia();
        }
        // final 文本暂存：absorbFinalText 未能并入（终态 / stream 无会话 /
        // 已封口等）的残余场景，由 dispatch
        // 末尾 [stream-final] 段按前缀差量兜底单独补发。
        // ⚠️ parked 场景（dispatch 已 return）此暂存无人消费——消费者在
        // dispatch 尾部、早已跑完；尾巴已由上方 parked 分支就地补发。这里
        // 是为非 parked 路径维持既有契约，读起来别误当「已被覆盖」
        // （PR #81 评审 L2）
        if (kind === 'final' && text) {
          pendingStreamFinalText = text;
        }
        return;
      } else {
        dlog?.warn(`streaming fallback to static`);
      }
    }

    // 工具结果中的媒体立即转发。
    if (kind === 'tool') {
      await forwardMedia();
      return;
    }

    const unsentPayload = filterDeliveredMedia(payload, deliveredMediaUrls);
    if (kind === 'final' && text && deliveredTexts.has(text)) {
      if (resolveMediaUrls(unsentPayload).length === 0) {
        // 正文已可见，维持框架的 delivered 记法（不判有意不发）。
        delivery.dedupSkipped = true;
        return;
      }
      // 正文已发，剩余附件仍走普通投递，保留本次附件的回执与失败结算。
      await sendBody({ ...unsentPayload, text: undefined });
      return;
    }

    await sendBody(unsentPayload);
  };

  const finish = async () => {
    if (options.commentaryEnabled) await progressTail;
    // 取消时丢弃缓冲，只关闭会话；正常结束先发正文，再补 usage 尾部。
    if (streamingController) {
      if (combinedAbortSignal.aborted) {
        streamingCancelled = true;
        await streamingController.abort('cancelled');
      } else if (!streamingController.isTerminal) {
        await streamingController.finalize();
      }
    }

    if (
      streamingController
      && pendingStreamFinalText !== undefined
      && !combinedAbortSignal.aborted
      && !streamingController.shouldSuppressFinalTailFallback
    ) {
      const tailSent = await sendFinalTailRemainder(pendingStreamFinalText, 'appending unsent final tail');
      if (!tailSent) {
        // 三种「没发」：无尾巴（已由流式承接）/ 已被其他投递认领 / 发送失败
        // （失败路径内部已记 ERROR）——文案别把失败说成「已被覆盖」
        dlog?.debug?.(`[stream-final] no unsent final tail to send (covered / claimed / failed) chars=${pendingStreamFinalText.length}`);
      }
    }

    if (debouncer) {
      await debouncer.flushAll();
    }

    const streamedVisible = !!streamingController
      && streamingController.currentPhase !== 'failed'
      && (streamingController.currentPhase === 'done' || streamingController.hasSentChunks);
    const deliveredVisible =
      streamedVisible || outboundSendOk > 0 || deliveredMediaUrls.size > 0;
    return { deliverErrorCount, outboundSendFail, deliveredVisible, streamingCancelled };
  };

  return { deliver: deliverHandler, finish, onItemEvent };
}
