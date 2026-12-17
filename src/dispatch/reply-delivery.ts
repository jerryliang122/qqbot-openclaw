import type { ResolvedQQBotAccount } from '../types.js';
import type { PluginLogger } from '../utils/plugin-logger.js';
import type { StreamingController } from '../outbound/streaming-controller.js';
import type { ProgressCardPublisher } from '../outbound/progress-card-publisher.js';
import { sendText } from '../outbound/outbound-service.js';
import { isAskUserPayload, isNonSingleAskUserPayload } from '../features/question-helpers.js';
import { sendMedia } from '../outbound/media-send.js';
import { deliverReply, type DeliverPayload, type DeliverInfo, type DeliverContext } from '../outbound/deliver-pipeline.js';
import { filterDeliveredMedia, forwardMediaUrls } from '../outbound/media-forward.js';
import { createSyncDeliveryScope, type DeliveryResult, type SyncDeliveryScope } from './delivery-settlement.js';
import { DeliverDebouncer } from '../outbound/debounce.js';
import { deliverAskUser } from '../features/question-flow.js';

interface ReplyDeliveryOptions {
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

  const deliverCtx: DeliverContext = {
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
   * （PR #81 评审 N5）。失败重试一次，仍失败记 ERROR 并返回 false。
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
      try {
        const result = await deliverCtx.sendText(qualifiedTarget, remainder);
        if (!result.error) return true;
        dlog?.warn(`[stream-final] ${via} send failed (attempt ${attempt}/2): ${String(result.error)}`);
      } catch (err) {
        dlog?.warn(
          `[stream-final] ${via} send threw (attempt ${attempt}/2): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    dlog?.error(`[stream-final] ${via} tail dropped after retries chars=${remainder.length}`);
    return false;
  };

  const deliveredMediaUrls = new Set<string>();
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

  const deliverHandler = async (payload: DeliverPayload, info?: DeliverInfo): Promise<DeliveryResult | undefined> => {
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
    const hasMedia = !!(payload.mediaUrl || payload.mediaUrls?.length);
    dlog?.debug(`deliver kind=${kind ?? 'none'} textLen=${text.length} voice=${!!payload.audioAsVoice} media=${hasMedia}`);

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
    const candidate = payload as Parameters<typeof isAskUserPayload>[0];
    if (text && (isAskUserPayload(candidate) || isNonSingleAskUserPayload(candidate))) {
      const outcome = await deliverAskUser({
        ask: candidate.channelData.askUser, text, account, peerId,
        scope: isGroup ? 'group' : 'c2c',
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

    // ── 1. block: 媒体/语音立即发送，文本留给流式 ──
    // 注：static 模式已显式 disableBlockStreaming:true，kind:'block' 不会再触发；
    // 此分支保留以兼容 stream 模式与未来变化。
    if (kind === 'block') {
      if (payload.audioAsVoice) {
        // 已取消的 turn 不发语音（TTS 合成 + 投递都是耗时操作，取消后仍发
        // 等于把用户已经放弃的回复推过去——PR #81 复审 R1）
        if (!combinedAbortSignal.aborted) {
          await sendBody(payload);
        }
      } else if (!combinedAbortSignal.aborted) {
        // 已取消的 turn 不发附件（PR #81 评审 N3：取消后仍收到媒体）
        outboundSendFail += await forwardMediaUrls(payload, delivery.ctx, deliveredMediaUrls, dlog, combinedAbortSignal);
      }
    }

    // ── 2. 流式路径：流式已启动且未降级 -> 跳过静态发送 ──
    // 例外：isError payload（agent run 失败通知）必须落到默认路径发出。
    // 失败文案从未进入流式通道（模型死在半路），「final 已由流式发过」的
    // 去重假设不成立——早退 return 会把通知吞掉，用户只见首分片后静默
    // （issue #8：静态流式首分片 1062 字符已发，模型超时后无任何提示）。
    //
    // ⚠️ 例外二：ask_user 题卡失败后的**纯文本兜底**（issue #208 残余面）。
    // 题卡走 block reply（`kind='block'`），而本块内承接文本的分支**只认
    // 'final'** ⇒ 兜底正文没有任何承接路径，被早退整体越过 ⇒ 用户看不到
    // 问题。`questionFallbackPending` 置位时**放行**到默认路径，由
    // `deliverReply` 把兜底正文发出去（不另开发送通道：分块 / 防抖 /
    // 媒体失败提示全部保留）。
    //
    // ⚠️ 这里**不清** `delivery.unobserved`：它在题卡发送**之前**（单题约
    // `:895/:898`、多题约 `:1029/:1032`）就已置位，本行的置位只是重复；
    // 结算语义保持「成功走规则 1（visibleReplySent:true）/ 失败仍走规则 4
    // （undefined）」——为了走到规则 5 而清 `unobserved` 会误伤前置流式文本
    // 的「结果未知」语义。
    if (
      streamingController?.hasStarted
      && !streamingController?.shouldFallbackToStatic
      && !questionFallbackPending
    ) {
      // 本次调用把文本发送委托给了流式控制器（absorbFinalText / flushSegment /
      // finalize / closeSegment / sendFinalTailRemainder 都在本块内）——那些
      // 发送不在收集器视野，结算时刻不能断言「不可见」（resolveDeliveryResult 规则 4）
      delivery.unobserved = true;
      // final 的未流出尾巴（usage footer 等）先**并入流式通道**，与正文合成
      // 同一条消息（QQ 无消息编辑 API，正文发出后不可追加；telegram 靠编辑
      // 最终消息实现同样效果）：stream → 前缀增长推入当前流式会话，随
      // complete 收尾；static → 并入待发缓冲，随 sendStatic 一条发出。
      // isError payload 走默认路径整段重发，不吸收（会与正文重复）。
      // 吸收不了的残余场景（终态 / stream 无会话 / static 缓冲已 flush）
      // 由 dispatch 末尾 [stream-final] 段兜底单独补发。已取消的 turn
      // （合并 signal 中止）不吸收——取消的回复不应继续增长（finalize
      // 仍会关闭会话，只是不再追加内容）。
      if (kind === 'final' && text && payload.isError !== true && !combinedAbortSignal.aborted) {
        // 观测：framework 确实投递了带文本的 final payload（issue #44 排障的
        // 决定性事实——没有这条说明问题不在差量对账，而在框架未投递 final）
        dlog?.info(`[stream-final] payload received chars=${text.length}`);
        // signal 同时传入：回调入队后、执行前的中止窗口（TOCTOU）在
        // controller 内重查
        await streamingController.absorbFinalText(text, { signal: combinedAbortSignal });
      }
      if (streamingController.isStaticSendMode) {
        // static 模式：flush 主路径由 onToolStart 驱动（工具开始前，绕开 SDK
        // block streaming 的 coalescer，避免 minChars=800/idleMs=1000 buffer 延迟）。
        // 这里仅兜底：deliver(kind:'tool') 时再 flush 一次（controller 内部去重，
        // buffer 已空时 flushSegment 无副作用）。
        if (kind === 'tool') {
          await streamingController.flushSegment({ signal: combinedAbortSignal });
        }
        // park 补位（issue #80）：dispatch 已收尾（inboundRun 因 follow-up 注入
        // 提前 resolve，controller 被 park 而非终态化），不会再有「dispatch 末尾
        // 的 finalize」——final 是这个 delivery context 的最后一个事件，上方
        // absorb 已把终稿并入缓冲，此处补位收尾把最后一段发出。
        // 已取消的 turn 不补位（评审意见 3）：取消的回复不应再发出内容。
        if (kind === 'final' && streamingController.parked && !combinedAbortSignal.aborted) {
          await streamingController.finalize();
          // 补位收尾发送失败（sendStatic 抛错 → failed）：终稿未送达，且
          // dispatch 已 return、末尾差量/失败兜底都不会再跑——落回默认路径
          // 整段补发（评审意见 1；isError 本就自然走默认路径，不在此重复）
          if (streamingController.currentPhase === 'failed' && text && payload.isError !== true) {
            dlog?.warn(`parked finalize send failed — delivering final via default path chars=${text.length}`);
            await sendBody(filterDeliveredMedia(payload, deliveredMediaUrls));
            return;
          }
        }
        // 其余情况 static 模式不 finalize（finalize 会进入终态并造成后续丢失）
      } else if (kind === 'tool') {
        // stream 模式：工具调用 = **段边界**（工具执行前模型的文本已经说完）
        // → 封口当前段（收尾这条消息），**不终止整轮**：工具返回后的正文
        // 另起一条消息完整送达。旧实现在这里直接 finalize（进入终态），
        // 工具后的整段正文既不进缓冲又算不出差量 → 静默丢失
        // （issue #67 的丢内容面）。
        await streamingController.closeSegment('tool_call', { signal: combinedAbortSignal });
      } else if (kind === 'final') {
        // stream 模式：**仅**在终稿时收尾整轮。段边界由框架
        // onAssistantMessageStart（+ 工具调用）驱动。
        // 快照 park 状态：finalize 的终态转移会清掉 _parked（评审 L1），
        // 下方补发门控须用进入分支前的值
        const wasParked = streamingController.parked;
        await streamingController.finalize();
        // park 场景（issue #80）：dispatch 已 return，末尾 [stream-final] 差量
        // 兜底不会再跑——final 的未流出尾巴（usage footer 等）在此直接补发。
        // 覆盖「上一段已封口、无活动会话，absorb 接不住 extension」的残余
        // 路径（评审意见 5）；非 park 时 dispatch 末尾兜底仍兜得住（absorb
        // 已把尾巴推入会话时 remainder 为空串，不会重复发送）。
        // isError payload 不补尾巴：它随后由默认路径整段发出（正文 + 错误
        // 提示），先发尾巴再发整段 = 用户看到两份内容（PR #81 评审 N6）。
        if (
          wasParked && text
          && payload.isError !== true
          && !combinedAbortSignal.aborted
          && !streamingController.shouldSuppressFinalTailFallback
        ) {
          await sendFinalTailRemainder(text, 'parked late tail');
        }
      }
      // 流式早退前转发 final/tool 携带的媒体（评审意见 4）：早退 return 后
      // 默认路径（含媒体发送）不可达，不在此转发即丢失。block 媒体已在上方
      // kind==='block' 分支转发；deliveredMediaUrls 去重防双重发送，失败
      // 不标记（forwardMediaUrls 内处理）并计入失败统计（评审 M1）。
      if ((kind === 'final' || kind === 'tool') && !combinedAbortSignal.aborted) {
        // 已取消的 turn 不发附件（PR #81 评审 N3：取消后仍收到媒体）
        outboundSendFail += await forwardMediaUrls(payload, delivery.ctx, deliveredMediaUrls, dlog, combinedAbortSignal);
      }
      if (payload.isError === true) {
        dlog?.info(`run-failure notice bypasses streaming dedup (kind=${kind ?? 'none'} textLen=${text.length})`);
      } else if (!streamingController.shouldFallbackToStatic) {
        // final 文本暂存：absorbFinalText 未能并入（终态 / stream 无会话 /
        // static 缓冲已 flush 后重算仍有增量等）的残余场景，由 dispatch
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

    // ── 3. 文本去重：同文本已发过 -> 跳过 ──
    if (kind === 'final' && !hasMedia && text && deliveredTexts.has(text)) {
      // 内容已在此前调用中发出并可见 ⇒ **不属「有意不发」**：置位 dedupSkipped
      // 让结算回 undefined（框架维持 delivered 记法）。若判 suppression，框架
      // 账本会把该 final 结算成 missing（issue #205 审查 major）
      delivery.dedupSkipped = true;
      return;
    }

    // ── 4. tool 媒体：立即转发（static 流式路径已在上方 flush 文本）──
    if (kind === 'tool') {
      if (!combinedAbortSignal.aborted) {
        outboundSendFail += await forwardMediaUrls(payload, delivery.ctx, deliveredMediaUrls, dlog, combinedAbortSignal);
      }
      return;
    }

    // ── 5. 默认路径：过滤已发媒体 + 发送 ──
    await sendBody(filterDeliveredMedia(payload, deliveredMediaUrls));
  };

  const finish = async () => {
    // 流式收尾：**取消感知的 finalize**（PR #81 复审 R2）
    // 已取消 / 被插嘴取代的 turn 不发取消前累积的内容（static 模式的 finalize
    // 会把缓冲整段发出）——改为 abort：只收尾流式会话（DONE 帧，防草稿气泡
    // 永久悬挂），缓冲内容丢弃并留 WARN。
    //
    // 依据：combinedAbortSignal 在**正常完成的 c2c turn 收尾时不会中止**
    // ——同一处的 [stream-final] 尾巴兜底同样以 `!combinedAbortSignal.aborted`
    // 为前提，/usage footer 能正常送达即证明这一点（该信号只在取消 / 被取代
    // 时置位）。
    if (streamingController) {
      if (combinedAbortSignal.aborted) {
        streamingCancelled = true;
        await streamingController.abort('cancelled');
      } else if (!streamingController.isTerminal) {
        await streamingController.finalize();
      }
    }

    // ── 流式 final 差量补发（/usage tokens|full footer 等）──
    // 框架在模型输出完成后才把 usage 行追加到 final payload 文本尾部（框架
    // appendUsageLine）；telegram 用 final 文本整体收尾天然带上，QQ 流式已发
    // 前缀不可回改 → 按前缀差量把未流出尾巴作为独立消息补发。放在 finalize
    // 之后保证顺序（static 模式最后一段先落地，footer 随后）。
    // 两类不补发：请求已取消（合并信号 = ctx.signal + turnAbort，任一中止
    // 都不发已取消 turn 的 footer）；正文确定未送达（shouldSuppressFinalTail-
    // Fallback：static 模式 sendStatic 失败、或 stream 无任何已接受分片——
    // stream 在正文已可见后 failed 的情形【如 absorb 的 footer update 被拒】
    // 不抑制，footer 仍走兜底）。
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

  return { deliver: deliverHandler, finish };
}
