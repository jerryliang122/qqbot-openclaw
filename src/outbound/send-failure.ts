/**
 * 出站失败语义（issue #194；PR-3 阶段 2 改三态）
 *
 * 核心问题：发送失败被吞成返回值再抛成裸 `Error`，core 无法区分
 * - 「确定没发出去（禁止盲目重试）」
 * - 「发出去了但结果不明（不可重试）」
 *
 * durable 投递路径一开，这个区分就决定了 core 的 durable 队列会不会
 * **反复重试注定失败的发送**（或反过来：把注定成功的重试机会丢掉）。
 *
 * 框架契约（`node_modules/openclaw/docs/plugins/sdk-channel-outbound.md`
 * §Delivery failure semantics）：
 * - 能证明「重试不会造成重复的、用户可见的发送」且「没有开始任何可收尾的
 *   调用」时，抛 `PlatformMessageNotDispatchedError`（`openclaw/plugin-sdk/
 *   error-runtime`）；**平台明确拒绝或本地预检失败**再带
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
 *
 * ── 阶段 2：二态 ⇒ 三态 ─────────────────────────────────────────────
 *
 * 旧实现只有 `not_dispatched` / `unknown` 两态，且**「带业务码 ⇒ not_dispatched」**
 * ——两个方向都会出事：
 * - 方向一（重复投递）：服务端错误（5xx）也带业务码时会被判 `not_dispatched`
 *   ⇒ core 记「未派发」⇒ 将来 recovery **盲重投** ⇒ 用户收到两条一样的消息；
 * - 方向二：把明确的业务拒绝当作普通未派发，框架会反复重放同一请求。
 *
 * 现在是三态，判定**按错误码白名单**（不按「有没有业务码」这种过宽规则）：
 * - `not_dispatched` —— 明确未发出（平台明确拒绝、消息未创建）⇒ 禁止盲目重试；
 * - `dispatched` —— 明确已发出/已受理（平台已创建或已受理为异步操作）⇒ 不可重试；
 * - `unknown` —— 结果不明（网络中断 / 超时 / 服务端错误）⇒ 不可重试。
 *
 * ⚠️ 白名单的取向：**未登记的业务码一律按 `unknown`（不重试）**——宁可少重试，
 * 不可重复投递；平台新增错误码时补进白名单即可（补进
 * `SEND_NOT_DISPATCHED_BIZ_CODES` = 平台明确拒绝、禁止盲目重试；
 * 补进 `SEND_DISPATCHED_BIZ_CODES` = 平台已受理、不可重试）。
 */

import { ApiError } from '@tencent-connect/qqbot-nodejs';
import { PlatformMessageNotDispatchedError } from 'openclaw/plugin-sdk/error-runtime';

/** 只允许针对明确的键盘格式错误构造新的纯文本请求。 */
export function isKeyboardFormatError(code: number | undefined): boolean {
  return code === 40034029 || code === 305007;
}

/**
 * 发送失败分类（三态）。
 *
 * - `not_dispatched` —— **明确未发出**：平台在业务/HTTP 层明确拒绝，消息**没有被
 *   创建**。能否重试由 permanent 单独决定。
 * - `dispatched` —— **明确已发出/已受理**：平台已创建该消息，或已受理为异步
 *   操作（HTTP 201/202、等待人工审核、msg_seq 去重）。**不可重试**：重试就是
 *   让用户收到两条一样的消息。
 * - `unknown` —— **结果不明**：网络中断 / 超时 / 服务端错误，消息可能已经在
 *   平台侧创建。**不可重试**（同上）。
 */
export type SendFailureKind = 'not_dispatched' | 'dispatched' | 'unknown';

/**
 * 明确未发出的业务码白名单（平台明确拒绝、消息**未创建**）⇒ 禁止盲目重试。
 *
 * 来源（2026-12-13 抓取官方文档）：
 * - 《发送群聊消息》/《发送单聊消息》的「错误码」表
 *   （`bot.q.qq.com/wiki/develop/api-v2/autogen/api/`）；
 * - 《API 调用指南》的「公共错误码」表
 *   （`bot.q.qq.com/wiki/develop/api-v2/dev-prepare/api-call-guide.html`）。
 *
 * ⚠️ 收录口径：该码的含义是「平台在这一层就把请求拒了，消息没有创建」。
 * 未创建不代表允许重试。按 QQ API 调用指南（2026-12-18），拒绝时禁止框架重放。
 */
export const SEND_NOT_DISPATCHED_BIZ_CODES: ReadonlySet<number> = new Set([ // shared-state:exempt(constant)
  // ── 请求 / 参数 / 权限类（消息未创建）──
  22006, // 消息类型与内容不匹配
  50059, // 输入类型错误
  304004, // 无权限使用该 ARK 模板
  304036, // 无 Markdown 模板权限
  304061, // 消息内容无效
  304062, // 订阅按钮数量达到上限
  304064, // 订阅消息未授权
  304080, // 文件信息无效
  304103, // 消息 ID 已过期，不能回复
  305007, // 键盘样式参数错误
  340067, // 获取机器人信息失败
  340069, // 消息类型无效
  // ⚠️ 40034036（群锚点过期，「回复的msgid已经过期,不能回复」）**不在当前官方
  // 错误码表里**，但它是 2026-12-13 探针实测的群锚点过期码（T+61min 返回
  // HTTP 400 / err_code 40034036；见 features/quota-manager.ts 的
  // ANCHOR_DEAD_CODES）——平台在业务层拒绝、消息未创建 ⇒ 必须收录，
  // 否则会被当「未登记业务码」按结果不明处理。
  40011003, // 请求过快
  40011026, // 非群成员
  40011028, // 资源不存在
  40011036, // Query 参数无效
  40034145, 40034146, // 单用户/单群主动额度耗尽
  40034036,
  40034004, // 富媒体信息转存失败
  40034005, // 回复消息 msg_id 已过期
  40034006, // 消息内容违规（安全打击）
  40034008, // markdown 参数有空值
  40034009, // markdown 参数有换行符
  40034010, // 模版参数中不能含有 markdown 语法
  40034011, // 无效的 markdown 内容
  40034024, // 请求参数 msg_id 无效或越权
  40034025, // 请求参数 event_id 无效
  40034026, // 请求参数 event_id 已过期
  40034027, // 该事件不支持回复消息
  40034029, // 内联键盘行/列超限
  40034100, // 主动消息发送超过频控限制
  40034101, // 机器人非群成员
  40034105, // 主动消息发送失败，无权限
  40034106, // 消息不支持该指令类型
  40034108, // 指令参数长度超限
  40034109, // 指令参数解析失败
  40034122, // 召回消息已达区间上限
  40034123, // 不支持召回消息
  40034124, // markdown 消息参数错误
  40034127, // 无 markdown 模板权限
  40034128, // 被动回复时间或次数超限
  40054002, // 机器人被禁言
  40054003, // 机器人不是群成员
  40054004, // 无好友关系
  40054006, // 验证好友关系失败
  40054007, // 消息长度超限
  40054010, // 不允许发送 URL
  40054013, // 用户拒收消息
  40054016, // 机器人已下线
  40054018, // 消息过长或异常
  50006, // 消息为空
  50037, // 带有 markdown 消息只支持 markdown 或者 keyboard 组合
  50041, // markdown 有空值
  50045, // 不能回复机器人自己产生的消息
  50046, // 非 at 机器人消息
  50047, // 非机器人产生的消息 或 at 机器人消息
  50048, // message id 不能为空
  50056, // 不允许发送 markdown content
  20028, // 子频道消息触发限频
  // ── 安全打击 / 保护类（消息被拦截，未创建）──
  304025, // BEAT 消息被打击
  304026, // MSG_ID 回复的消息 id 错误
  304027, // MSG_EXPIRE 回复的消息过期
  304028, // MSG_PROTECT 非 At 当前用户的消息不允许回复
  3300006, // 安全打击（编辑消息）
  1100100, // 安全打击：消息被限频
  1100101, // 安全打击：内容涉及敏感
  1100102, // 安全打击：暂未获得新功能体验资格
  1100103, // 安全打击
  1100104, // 安全打击：该群已失效或当前群已不存在
]);

/**
 * 明确已发出/已受理的业务码白名单 ⇒ **不可重试**。
 *
 * - 304023 / 304024：官方《API 调用指南》公共错误码——「推送/回复消息异步调用
 *   成功，等待人工审核」。平台**已受理**这条消息（异步处理中）⇒ 重试＝重复投递。
 * - 40054005「消息被去重」：同 `msg_id` + `msg_seq` 已被用过 ⇒ 那条消息**此前
 *   已经创建**（2026-12-13 探针：同 msg_id+msg_seq 重发必然返回该码）。重试
 *   只会再撞一次去重，或让用户收到第二份内容。
 */
export const SEND_DISPATCHED_BIZ_CODES: ReadonlySet<number> = new Set([ // shared-state:exempt(constant)
  304023, // PUSH_MSG_ASYNC_OK 推送消息异步调用成功，等待人工审核
  304024, // REPLY_MSG_ASYNC_OK 回复消息异步调用成功，等待人工审核
  40054005, // 消息被去重（该 msg_seq 对应的消息此前已创建）
]);

/** 一次发送失败的完整语义（挂在发送结果上，向上传递到抛错层）。 */
export interface SendFailure {
  /** 失败分类 */
  failure: SendFailureKind;
  /** 禁止框架重新投递同一请求。包括本地拒绝和 QQ 明确的业务拒绝。 */
  permanent: boolean;
  /** 原始错误对象（保留 cause，不再被 `formatError` 吞掉） */
  cause: unknown;
}

/**
 * 判定一次平台发送失败属于哪一类（issue #194；PR-3 阶段 2 三态）。
 *
 * 判定顺序（先命中先返回）：
 * 1. 非 `ApiError` ⇒ `unknown`（保守：宁可少重试，不可重复投递）；
 * 2. `httpStatus === 0`（网络中断 / 超时）⇒ `unknown`（消息可能已在平台侧创建）；
 * 3. `httpStatus >= 500`（500 / 502 / 503 / 504 …）⇒ `unknown`（同上）；
 * 4. `httpStatus === 201 || 202` ⇒ `dispatched`——官方《API 调用指南》：
 *    「异步操作成功，虽然说成功，但是会返回一个 error body，需要特殊处理」；
 *    平台**已受理**，不可当普通成功、也不可当失败重试；
 * 5. `httpStatus === 204` ⇒ `dispatched`（成功但无包体：已受理，无消息 id 可用）；
 * 6. 业务码命中 `SEND_DISPATCHED_BIZ_CODES` ⇒ `dispatched`；
 * 7. 业务码命中 `SEND_NOT_DISPATCHED_BIZ_CODES` ⇒ `not_dispatched`；
 * 8. 其余 4xx **且无业务码** ⇒ `not_dispatched`（HTTP 层拒绝：401 认证失败 /
 *    404 未找到 API / 405 Method 不允许 / 429 频率限制 / 网关 HTML 错误页…）；
 * 9. 其余 4xx **带未登记业务码** ⇒ `unknown`（保守：新码不盲目重试）；
 * 10. 其余状态 ⇒ `unknown`。
 */
export function classifySendFailure(err: unknown): SendFailure {
  if (err instanceof PlatformMessageNotDispatchedError && err.retryable === false) {
    return { failure: 'not_dispatched', permanent: true, cause: err };
  }
  if (!(err instanceof ApiError)) {
    return { failure: 'unknown', permanent: false, cause: err };
  }
  const status = err.httpStatus;
  const bizCode = typeof err.bizCode === 'number' ? err.bizCode : undefined;

  // 网络中断 / 超时 / 服务端错误 ⇒ 结果不明（消息可能已在平台侧创建）
  if (status === 0 || status >= 500) {
    return { failure: 'unknown', permanent: false, cause: err };
  }
  // 201/202：异步操作成功但回 error body ⇒ 平台已受理，不可重试
  if (status === 201 || status === 202) {
    return { failure: 'dispatched', permanent: false, cause: err };
  }
  // 204：成功但无包体 ⇒ 平台已受理（没有消息 id 可用）
  if (status === 204) {
    return { failure: 'dispatched', permanent: false, cause: err };
  }
  // 业务码白名单优先于 HTTP 状态（平台用状态码表达「受理/异步」，用业务码表达
  // 「为什么」）
  if (bizCode !== undefined) {
    if (SEND_DISPATCHED_BIZ_CODES.has(bizCode)) {
      return { failure: 'dispatched', permanent: false, cause: err };
    }
    if (SEND_NOT_DISPATCHED_BIZ_CODES.has(bizCode)) {
      return { failure: 'not_dispatched', permanent: true, cause: err };
    }
    // 未登记的业务码 ⇒ 保守按结果不明（不盲目重试）
    return { failure: 'unknown', permanent: false, cause: err };
  }
  // 4xx 且无业务码 ⇒ HTTP 层拒绝，消息未创建 ⇒ 禁止盲目重试
  if (status >= 400 && status < 500) {
    return { failure: 'not_dispatched', permanent: true, cause: err };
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
 * SSRF 拦截（网关收口）：远程媒体地址被判定为内网/保留网段 ⇒
 * **永久性本地预检拒绝**。
 *
 * 为什么不是裸 `Error`：框架契约（`sdk-channel-outbound.md`
 * §Delivery failure semantics）要求「永久性本地预检拒绝」抛
 * `PlatformMessageNotDispatchedError` 且带 `{ retryable: false }` ⇒
 * core 侧 `isPlatformMessageRejectedError`（instanceof && !retryable）命中
 * ⇒ 终态、**不重试**（裸 `Error` 会被 core 记成「结果不明」，语义不准）。
 *
 * 为什么额外带鸭子类型标记 `ssrfBlocked`：插件可能被二次加载（jiti）
 * ⇒ 模块级 `instanceof` 不可靠 ⇒ 跨模块实例也能识别，从而**不触发**
 * 「语音失败 → 降级成文件」这类既有 fallback 对同一个被拦地址的二次尝试。
 */
export class SsrfBlockedError extends PlatformMessageNotDispatchedError {
  /** 鸭子类型标记（跨模块实例可识别，见 `isSsrfBlockedError`） */
  readonly ssrfBlocked = true;
  /** 被拦的远程地址（仅用于日志定位） */
  readonly url: string;

  constructor(message: string, options: { cause?: unknown; url?: string } = {}) {
    super(message, { cause: options.cause ?? new Error(message), retryable: false });
    this.name = 'SsrfBlockedError';
    this.url = options.url ?? '';
  }
}

/**
 * 是否为 SSRF 拦截（鸭子类型判定——插件可能被二次加载，`instanceof` 不可靠）。
 */
export function isSsrfBlockedError(err: unknown): boolean {
  return (
    typeof err === 'object'
    && err !== null
    && (err as { ssrfBlocked?: unknown }).ssrfBlocked === true
  );
}

/**
 * 出站失败分类入口：**SSRF 拦截优先**，其余走 `classifySendFailure`。
 *
 * SSRF 拦截不是「平台发送失败」，而是**发送前的本地预检拒绝**：消息
 * 根本没到平台 ⇒ 确定未派发（`not_dispatched`）；同一个地址重试仍解析到
 * 内网 ⇒ 永久（`permanent: true`）⇒ 框架不重试。
 */
export function resolveSendFailure(err: unknown): SendFailure {
  if (isSsrfBlockedError(err)) {
    return { failure: 'not_dispatched', permanent: true, cause: err };
  }
  return classifySendFailure(err);
}

/**
 * 把出站失败翻译成框架能判定的错误类型（issue #194）。
 *
 * 框架契约（openclaw `sdk-channel-outbound.md` §Delivery failure semantics）：
 * - 能证明「重试不会造成重复的、用户可见的发送」时 ⇒ 抛
 *   `PlatformMessageNotDispatchedError`；**本地预检失败或平台明确拒绝**再带 `{ retryable: false }` ⇒ 框架不再重试注定失败的发送；
 * - 「结果不明」（网络/超时，消息可能已在平台侧创建）**与「明确已发出」**
 *   （平台已受理）⇒ 抛**原始错误**。两者都**不可重试**——绝不能标成
 *   not_dispatched：core 会据此判定「未派发」并重试，用户会收到两条一样的
 *   消息。（两者在框架侧同属「不重试」，差别只在插件自己的分类与日志。）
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
