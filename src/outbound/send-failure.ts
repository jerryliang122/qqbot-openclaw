/**
 * 出站失败语义（issue #194）
 *
 * 核心问题：发送失败被吞成返回值再抛成裸 `Error`，core 无法区分
 * - 「确定没发出去（可安全重试）」
 * - 「发出去了但结果不明（不可重试）」
 *
 * durable 投递路径一开，这个区分就决定了 core 的 durable 队列会不会
 * **反复重试注定失败的发送**（或反过来：把注定成功的重试机会丢掉）。
 *
 * 框架契约（`node_modules/openclaw/docs/plugins/sdk-channel-outbound.md`
 * §Delivery failure semantics）：
 * - 能证明「重试不会造成重复的、用户可见的发送」且「没有开始任何可收尾的
 *   调用」时，抛 `PlatformMessageNotDispatchedError`（`openclaw/plugin-sdk/
 *   error-runtime`）；**永久性本地预检拒绝**（如账号未解析）再带
 *   `{ retryable: false }`；
 * - 「已发出部分内容后再失败」⇒ `createChannelPartialDeliveryError`
 *   （`openclaw/plugin-sdk/channel-inbound`），保留已接受的那部分证据。
 *
 * core 侧的判定口径（openclaw `dist/deliver-types-*.mjs`）：
 * - `isPlatformMessageNotDispatchedError(e)` = `e instanceof PlatformMessageNotDispatchedError`
 * - `isPlatformMessageRejectedError(e)` = 同一个类 **且** `!e.retryable`
 *
 * ⇒ `retryable: true`（默认）= 「没发出去、可以重试」；
 *   `retryable: false` = 「平台/本地明确拒绝、终态、不再重试」；
 *   裸 `Error` = 「结果不明」⇒ core 记 `unknown`，**不重试**。
 */

import { ApiError } from '@tencent-connect/qqbot-nodejs';
import { PlatformMessageNotDispatchedError } from 'openclaw/plugin-sdk/error-runtime';

/**
 * 发送失败分类。
 *
 * - `not_dispatched` —— **确定没发出去**。平台在业务层明确拒绝，或本地预检
 *   直接拒绝（账号未运行 / 被动配额耗尽 / 媒体路径不可用）。框架可安全重试
 *   （永久性预检拒绝除外——那种要标 `permanent`）。
 * - `unknown` —— **结果不明**。网络中断 / 超时 / 服务端错误，消息可能已经在
 *   平台侧创建。框架**不得**重试：重试可能让用户收到两条一样的消息。
 */
export type SendFailureKind = 'not_dispatched' | 'unknown';

/** 一次发送失败的完整语义（挂在发送结果上，向上传递到抛错层）。 */
export interface SendFailure {
  /** 失败分类 */
  failure: SendFailureKind;
  /**
   * 永久性本地预检拒绝 ⇒ 框架不重试。
   *
   * 只用于「本地就注定失败、重试也不会变」的拒绝：账号未运行、被动配额
   * 耗尽、媒体源不可用等。平台侧的业务拒绝**不**算 permanent——平台可能
   * 只是临时限流，重试仍有机会成功。
   */
  permanent: boolean;
  /** 原始错误对象（保留 cause，不再被 `formatError` 吞掉） */
  cause: unknown;
}

/**
 * 判定一次平台发送失败属于哪一类。
 *
 * - `ApiError` 带 `bizCode` —— 平台在**业务层**明确拒绝（消息未创建）
 *   ⇒ 确定没发出去；
 * - `ApiError` 4xx（无 bizCode）—— 请求被 HTTP 层拒绝 ⇒ 确定没发出去；
 * - `ApiError` `httpStatus === 0`（网络/超时）或 5xx —— 平台**可能**已经
 *   创建了消息 ⇒ 结果不明；
 * - 非 `ApiError` —— 结果不明（保守：宁可少重试，不可重复投递）。
 */
export function classifySendFailure(err: unknown): SendFailure {
  if (err instanceof ApiError) {
    if (typeof err.bizCode === 'number') {
      return { failure: 'not_dispatched', permanent: false, cause: err };
    }
    if (err.httpStatus >= 400 && err.httpStatus < 500) {
      return { failure: 'not_dispatched', permanent: false, cause: err };
    }
    return { failure: 'unknown', permanent: false, cause: err };
  }
  return { failure: 'unknown', permanent: false, cause: err };
}

/**
 * 构造「本地预检拒绝」语义：确定没发出去，且**永久**（重试也不会变）。
 */
export function permanentLocalRejection(message: string, cause?: unknown): SendFailure {
  return {
    failure: 'not_dispatched',
    permanent: true,
    cause: cause ?? new Error(message),
  };
}

/**
 * 把出站失败翻译成框架能判定的错误类型（issue #194）。
 *
 * 框架契约（openclaw `sdk-channel-outbound.md` §Delivery failure semantics）：
 * - 能证明「重试不会造成重复的、用户可见的发送」时 ⇒ 抛
 *   `PlatformMessageNotDispatchedError`；**永久性本地预检拒绝**（账号未运行、
 *   被动配额耗尽）再带 `{ retryable: false }` ⇒ 框架不再重试注定失败的发送；
 * - 「结果不明」（网络/超时，消息可能已在平台侧创建）⇒ 抛**原始错误**。
 *   绝不能标成 not_dispatched：core 会据此判定「未派发」并重试，用户会收到
 *   两条一样的消息。
 *
 * core 侧的判定（openclaw `dist/deliver-types-*.mjs`）：
 * - `isPlatformMessageNotDispatchedError` = `instanceof PlatformMessageNotDispatchedError`
 * - `isPlatformMessageRejectedError` = 同一个类 **且** `!retryable`
 */
export function throwSendFailure(result: {
  error?: string;
  failure?: SendFailureKind;
  permanent?: boolean;
  cause?: unknown;
}): never {
  const message = result.error ?? 'qqbot send failed';
  if (result.failure === 'not_dispatched') {
    throw new PlatformMessageNotDispatchedError(message, {
      cause: result.cause ?? new Error(message),
      ...(result.permanent ? { retryable: false } : {}),
    });
  }
  const cause = result.cause;
  throw cause instanceof Error ? cause : new Error(message);
}
