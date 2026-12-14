/**
 * deliver 投递结果回传与结算 —— deliverHandler 的同步发送结果收集与规则表结算。
 *
 * 自 dispatch.ts 整体搬出（纯搬移，函数体零改动）：DeliveryResult /
 * SyncDeliveryScope / createSyncDeliveryScope / resolveDeliveryResult 四个符号
 * 是一个契约整体，测试直接 import 本文件的真实实现
 * （tests/delivery-settlement-rules.test.ts）。
 */
import { createMessageReceiptFromOutboundResults } from 'openclaw/plugin-sdk/channel-outbound';
import type { MessageReceipt } from 'openclaw/plugin-sdk/channel-outbound';
import type { SendResult } from '../outbound/outbound-service.js';
import type { DeliverContext } from '../outbound/deliver-pipeline.js';
import { DeliverDebouncer } from '../outbound/debounce.js';

// ── deliver 投递结果回传（v1）──

/**
 * deliver 单次调用的回传结果——框架 ChannelDeliveryResult 的子集。
 *
 * v1.2（issue #195）在 v1 的 messageIds / visibleReplySent 基础上补：
 * - `receipt`：平台发送回执（平台 id 从这里进 core 的 receipt.parts，而不是只
 *   留在 resultIdentityKey 的 JSON 里）；
 * - `content`：本次调用实际发出的最终可见文本（core 终态观察不再用「准备好的
 *   payload 文本」兜底）；
 * - `suppression`：**有意不发**（空 payload / turn 取消 / tool 纯文本摘要跳过）
 *   ⇒ `{ reason: 'no_visible_result' }`，框架记 intentional suppression 而非
 *   no_identity——这是规范要求的表达（有意不发 ≠ 结果未知）。注意边界：
 *   同文本去重跳过**不属**有意不发（内容已在此前调用中可见 ⇒ dedupSkipped，
 *   维持 delivered 记法）；ask_user 问题卡成功是**已发出**（recordCard 登记 ⇒
 *   规则 1），都不是 suppression。
 *
 * 仍不回传 `finalization`（本通道没有「返回时发送尚未发生、之后能拿到结果」的
 * 场景）与 `deliveryIntent`；并入防抖窗口的后续文本、流式承接等结算时刻结果
 * 未知的路径维持 undefined（框架记 delivered，与改动前一致）。
 */
export type DeliveryResult = {
  messageIds?: string[];
  receipt?: MessageReceipt;
  /** 本次调用实际发出的最终可见文本（core 终态观察用） */
  content?: string;
  visibleReplySent: boolean;
  /** 有意不发（intentional suppression）；结果未知的路径不置位（回传 undefined） */
  suppression?: {
    reason: 'no_visible_result';
  };
};

/** deliver 单次调用的同步发送结果收集器（作用域 = 一次 deliverHandler 调用） */
export interface SyncDeliveryScope {
  /** deliverCtx 的按调用拷贝：sendText / sendMedia 包装登记结果，debouncer 感知入队 */
  ctx: DeliverContext;
  /** 本次调用内是否有文本进入防抖 debouncer（窗口首条文本在 deliver 返回前已实际发出；并入窗口的后续文本在窗口到期才发送、结果未知） */
  enqueued: boolean;
  /** 本次调用把发送委托给了流式控制器等收集器看不到的通道 ⇒ 结算时刻结果未知 */
  unobserved: boolean;
  /** 本次调用成功发出的**正文**可见文本（含防抖窗口首条；content 结算用；辅助提示如「媒体发送失败」不在此列） */
  deliveredBodyTexts: string[];
  /**
   * 本次调用**已排期**（并入防抖窗口、窗口到期才真发送、此刻结果未知）的正文。
   *
   * 与 `deliveredBodyTexts` 分开记：并入窗口的文本**还没发出去**，但已经排进
   * 队列——「同文本去重」要按「会送达」处理（否则同一段文字会在窗口里出现两次），
   * 而「确实送达」的判定不能把它算进去（issue #207）。
   */
  queuedBodyTexts: string[];
  /** 本次调用成功发出的 ask_user 问题卡张数（直发不经收集器，由 recordCard 显式登记） */
  cardSends: number;
  /** 本次调用成功发出的媒体条数（ctx.sendMedia / onSendResult 登记路径；receipt kind 判定用） */
  mediaSends: number;
  /** 同文本去重跳过（内容已在此前调用中可见 ⇒ 维持 delivered 记法，不判有意不发） */
  dedupSkipped: boolean;
  /** ask_user 问题卡结果登记（卡经 sendQuestionMessage 直发，不经 ctx.sendText/sendMedia） */
  recordCard: (result: SendResult) => void;
  /** 按规则表结算本次调用的回传值 */
  resolve: () => DeliveryResult | undefined;
}

/**
 * 结算规则（按序判定，先命中先返回）：
 * 1. 有观测到的同步发送成功 ⇒ `{ messageIds, receipt, content?, visibleReplySent: true }`
 *    （receipt 汇总全部成功的发送——平台 id 由此进 core 的 receipt.parts；content
 *    取最后一条成功发出的**正文**可见文本。ask_user 问题卡经 recordCard 登记。
 *    receipt kind：有正文文本归 text、只有问题卡归 card、只有媒体归 media、
 *    只剩辅助提示（媒体全败 + 回告成功）也归 text——按本次调用**成功**子发送
 *    的形态判定。部分失败 / 存在不可观测的委托发送都不影响——用户已能看到
 *    至少一条真实消息，含「媒体发送失败」提示这类可见消息；防抖首条文本的
 *    成功结果也在此列）；
 * 2. 同文本去重跳过（dedupSkipped）⇒ undefined：内容已在此前调用中发出并可见，
 *    维持 delivered 记法——判「有意不发」会让框架账本把该 final 结算成 missing；
 * 3. 只有并入防抖窗口的后续文本（enqueued 且无任何观测结果）⇒ undefined：
 *    真正的发送在窗口到期，此刻结果未知，框架维持 delivered 记法（改动前现状）；
 * 4. 有不可观测的委托发送（流式控制器承接 / sendFinalTailRemainder）⇒ undefined：
 *    用户可能已看到那些发送的内容，此刻不能断言「不可见」；
 * 5. 无并入、观测到的同步发送全部失败且无委托 ⇒ `{ visibleReplySent: false }`
 *    （防抖首条文本 flush 失败也在此列——发送确实发生且失败；**不带 suppression**
 *    ：发送失败 ≠ 有意不发，维持框架对失败/歧义的既有处理）；
 * 6. 无任何发送 ⇒ `{ visibleReplySent: false, suppression: { reason:
 *    'no_visible_result' } }`：空 payload / turn 取消 / tool 纯文本摘要跳过都是
 *    **有意不发**（issue #195：规范要求用 suppression 表达。⚠️ 行为面如实说明：
 *    钉版通用结算对该对象与裸 `{ visibleReplySent: false }` 同判——
 *    `delivered-not-visible` + shouldRetry；suppression 的差异要到 core 消费
 *    ChannelDeliveryResult.suppression 的版本才体现，本字段按 SDK 契约补齐语义）。
 *
 * ⚠️ 导出（PR-3 阶段 2）：此前是模块私有函数，测试只能「抽源码 → 转译 → 沙箱
 * 执行」来测真实实现（tests/delivery-settlement-rules.test.ts）——导出后测试
 * 可以直接 import 调用。**规则本身一字未改**。
 */
export function resolveDeliveryResult(
  results: readonly SendResult[],
  deliveredBodyTexts: readonly string[],
  cardSends: number,
  mediaSends: number,
  enqueued: boolean,
  unobserved: boolean,
  dedupSkipped: boolean,
): DeliveryResult | undefined {
  const ok = results.filter((r) => !r.error);
  if (ok.length > 0) {
    const ids = [...new Set(
      ok.map((r) => r.messageId).filter((id): id is string => typeof id === 'string' && id.length > 0),
    )];
    // receipt 只收「平台已接受的发送」（对齐框架 createChannelDeliveryAccumulator
    // 口径：失败尝试不记 text / identity）。kind 归属按成功子发送形态（part 级
    // kind 为咨询性元数据）：正文文本 > 问题卡 > 媒体；只剩辅助提示归 text
    const kind: 'text' | 'card' | 'media' = deliveredBodyTexts.length > 0
      ? 'text'
      : cardSends > 0
        ? 'card'
        : mediaSends > 0
          ? 'media'
          : 'text';
    const receipt = createMessageReceiptFromOutboundResults({
      results: ok.map((r) => ({ channel: 'qqbot' as const, ...(r.messageId ? { messageId: r.messageId } : {}) })),
      kind,
    });
    const content = deliveredBodyTexts.length > 0 ? deliveredBodyTexts[deliveredBodyTexts.length - 1] : undefined;
    return {
      ...(ids.length > 0 ? { messageIds: ids } : {}),
      receipt,
      ...(content ? { content } : {}),
      visibleReplySent: true,
    };
  }
  if (dedupSkipped) return undefined;
  if (enqueued && results.length === 0) return undefined;
  if (unobserved) return undefined;
  if (results.length > 0) return { visibleReplySent: false };
  return { visibleReplySent: false, suppression: { reason: 'no_visible_result' } };
}

/**
 * 按调用作用域建收集器：浅拷贝 deliverCtx，包装 sendText / sendMedia（先调原
 * 函数、登记结果、原样返回）、提供 onSendResult 回报钩子（sendMediaUrls /
 * forwardMediaUrls 直接调模块级 sendMedia 的发送经此登记）、包装 debouncer
 * （只为感知 enqueue 被调用过）。多次 deliver 调用可能交错——禁止用模块级
 * 「当前调用」变量。
 */
export function createSyncDeliveryScope(base: DeliverContext): SyncDeliveryScope {
  const results: SendResult[] = [];
  const record = (result: SendResult): SendResult => {
    results.push(result);
    return result;
  };
  const scope: SyncDeliveryScope = {
    ctx: {} as DeliverContext,
    enqueued: false,
    unobserved: false,
    deliveredBodyTexts: [],
    queuedBodyTexts: [],
    cardSends: 0,
    mediaSends: 0,
    dedupSkipped: false,
    recordCard: (result: SendResult) => {
      scope.cardSends++;
      record(result);
    },
    resolve: () => resolveDeliveryResult(
      results,
      scope.deliveredBodyTexts,
      scope.cardSends,
      scope.mediaSends,
      scope.enqueued,
      scope.unobserved,
      scope.dedupSkipped,
    ),
  };
  // DeliverDebouncer 有私有字段，结构化拷贝不可行；以原实例为原型建影子对象、
  // 仅覆写 enqueue，其余成员（enabled / flushAll / 私有状态）走原型链原样可用。
  let shadowDebouncer: DeliverDebouncer | undefined;
  if (base.debouncer) {
    const original = base.debouncer;
    shadowDebouncer = Object.create(original) as DeliverDebouncer;
    shadowDebouncer.enqueue = async (targetId: string, text: string) => {
      scope.enqueued = true;
      // 首条文本 / 超 maxWait 直发：flush 结果随 enqueue resolve——真发送已发生，
      // 登记后参与结算；并入窗口（resolve undefined）保持「结果未知」
      const result = await original.enqueue(targetId, text);
      if (result) {
        record(result);
        if (!result.error && text) scope.deliveredBodyTexts.push(text);
      } else if (text) {
        // 并入已有窗口 / flush 无返回：真发送在窗口到期，此刻结果未知
        // ⇒ 记「已排期」（issue #207：与「确实送达」分开）
        scope.queuedBodyTexts.push(text);
      }
      return result;
    };
  }
  scope.ctx = {
    ...base,
    sendText: (to, text, opts) => base.sendText(to, text, opts).then((r) => {
      record(r);
      // 辅助提示（如「媒体发送失败」回告）不是正文，不进 content 结算
      if (!r.error && text && !opts?.auxiliary) scope.deliveredBodyTexts.push(text);
      return r;
    }),
    sendMedia: (to, source, opts) => base.sendMedia(to, source, opts).then((r) => {
      record(r);
      if (!r.error) scope.mediaSends++;
      return r;
    }),
    // onSendResult 只承接媒体路径（sendMediaUrls / forwardMediaUrls 的模块级
    // sendMedia 直发），成功计数供 receipt kind 判定
    onSendResult: (result: SendResult) => {
      record(result);
      if (!result.error) scope.mediaSends++;
    },
    debouncer: shadowDebouncer,
  };
  return scope;
}
