/**
 * 出站消息服务
 *
 * 负责将 AI 回复通过 QQBotGateway 发送到 QQ。
 * 超时保护由 QQBotGateway 内部统一处理，本层做 target 解析 + 被动锚点
 * 存活管控（反应式配额：TTL/死锚点本地预检，次数不阻断——见
 * features/quota-manager.ts 文件头）。
 */
import * as path from 'node:path';
import { MediaFileType } from '@tencent-connect/qqbot-nodejs';
import type { QQBotGateway } from '../gateway/index.js';
import type { InlineKeyboard, ResolvedQQBotAccount } from '../types.js';
import { createPluginLogger } from '../utils/plugin-logger.js';
import { isRemoteHttpUrl } from '../utils/ssrf-guard.js';
import { sharedState } from '../utils/shared-state.js';
import { parseTarget } from './target.js';
import {
  checkAndConsumePassiveReplyQuota,
  checkPassiveReplyQuota,
  clearQuotaCacheForAccount,
} from '../features/quota-manager.js';
import { peekMsgIdReceivedAt } from '../features/msgid-cache.js';
import {
  classifySendFailure,
  permanentLocalRejection,
  type SendFailure,
  type SendFailureKind,
} from './send-failure.js';

// ── Gateway 注册表（生命周期由 channel.ts 管理）──

/**
 * 进程级注册表（issue #15，共享机制统一收口到 src/utils/shared-state.ts）：
 *
 * openclaw 的 message 工具在部分执行上下文（后台任务 / bootstrap 兜底注册表）
 * 会经 jiti/二次加载产生插件的**另一个模块实例**——模块级 Map 在两个实例里
 * 各持一份，第二实例的注册表为空，getGateway 恒 miss，主动发送全部报
 * `Bot "<accountId>" not running`（账号 id 本身解析是对的）。gateway 是
 * 进程级资源（WebSocket 连接），注册表必须跨模块实例共享同一份
 * （sharedState 挂 globalThis，Symbol key `openclaw-qqbot.gateways` 不变）。
 */
const gateways = sharedState<Map<string, QQBotGateway>>('gateways', () => new Map());

// 契约入口（框架直发 / message 工具 / cron）无调用方 logger 可传，
// 回退日志用模块级 logger 兜底（与 outbound-adapter.ts 的 alog 同模式）。
// 注意：本模块处于 bot-instance → outbound-service → plugin-logger → runtime
// → bot-instance 的循环依赖环上，logger 必须惰性创建（顶层求值会在模块
// 环半初始化状态下崩溃），且日志失败绝不影响发送。
let svcLog: ReturnType<typeof createPluginLogger> | undefined; // shared-state:exempt(lazy-cache)

/**
 * 惰性初始化的模块级 logger（循环依赖环上必须惰性，见上）。
 * 供 reservePassiveReply 等无调用方 logger 的路径透传给 quota-manager
 * （超限观测 INFO 等日志此前在主出站路径上是 no-op——评审 #86-F1）。
 */
function getOutboundLogger(): { debug?: (m: string) => void; info?: (m: string) => void } | undefined {
  try {
    svcLog ??= createPluginLogger({ prefix: '[outbound]' });
  } catch {
    return undefined;
  }
  return svcLog;
}

function logFallbackInfo(msg: string): void {
  try {
    getOutboundLogger()?.info?.(msg);
  } catch {
    /* logging must never break sends */
  }
}

/** 单账号回退的 INFO 日志去重：每个失效账号键只打一次，避免刷屏 */
const gatewayFallbackLogged = sharedState<Set<string>>(
  'outboundService.gatewayFallbackLogged',
  () => new Set<string>(),
);

/**
 * 为一次实际 API 调用预留被动回复配额。
 * quotaReserved=true 表示上层 adapter 已经原子预留（并已发号 msg_seq），
 * 避免同一发送重复计数。
 */
function reservePassiveReply(params: {
  replyToId?: string;
  msgSeq?: number;
  accountId: string;
  scope: 'c2c' | 'group';
  targetId?: string;
  quotaReserved?: boolean;
}): { msgId?: string; msgSeq?: number; rollback: () => void } {
  if (!params.replyToId) return { rollback: () => {} };
  if (params.quotaReserved) {
    return { msgId: params.replyToId, msgSeq: params.msgSeq, rollback: () => {} };
  }
  const reservation = checkAndConsumePassiveReplyQuota({
    accountId: params.accountId,
    msgId: params.replyToId,
    scope: params.scope,
    // 诚实重建：配额条目被容量控制淘汰时按 msgid-cache 登记的真实接收
    // 时刻重建窗口（缺失时退回 now+TTL 旧兜底）
    ...(params.targetId
      ? { receivedAt: peekMsgIdReceivedAt(params.scope, params.targetId, params.replyToId) }
      : {}),
    // 模块级 logger 兜底：dispatch 主回复/进度卡/static 收尾/失败兜底都走
    // 本函数，透传后超限观测 INFO 才能在主路径真正落盘（评审 #86-F1）
    log: getOutboundLogger(),
  });
  return {
    msgId: reservation.canReply ? params.replyToId : undefined,
    msgSeq: reservation.canReply ? reservation.seq : undefined,
    rollback: reservation.canReply ? reservation.rollback : () => {},
  };
}

/**
 * 探测 typing 指示器可用的被动锚点是否存活（纯探测，不消耗、不发号）。
 *
 * 反应式模型（2026-11-03）：平台实测 typing（msg_type=6）不占回复额度，
 * 这里只判 msg_id 是否在 TTL 窗口内/是否被判死——过期或判死的锚点挂上
 * 去也是平台 40034005 确定性拒绝。
 *
 * @returns true = 可带 msg_id 发送；false = 应不带 msg_id 发送
 */
export function probePassiveAnchorAlive(accountId: string, msgId: string | undefined): boolean {
  if (!msgId) return false; // 无 msg_id 无法走被动通道
  return checkPassiveReplyQuota({ accountId, msgId, scope: 'c2c' });
}

export function registerGateway(accountId: string, gw: QQBotGateway): void {
  gateways.set(accountId, gw);
}

export function unregisterGateway(accountId: string, expectGw?: QQBotGateway): void {
  if (expectGw) {
    // 所有权守卫（Sourcery 复审）：仅当注册表里持有的是**本实例注册的同一个
    // gateway 对象**才注销——旧模块实例延迟执行的 stop 不得删掉新实例已经
    // 注册的替代网关（共享注册表后，两个实例看到同一份 Map）。
    if (gateways.get(accountId) !== expectGw) return;
    gateways.delete(accountId);
    clearQuotaCacheForAccount(accountId);
    return;
  }
  gateways.delete(accountId);
  clearQuotaCacheForAccount(accountId);
}

export function getGateway(accountId: string): QQBotGateway | undefined {
  return gateways.get(accountId);
}

/** 注册表中所有运行中的账号 ID（诊断与单账号回退用） */
export function getRegisteredAccountIds(): string[] {
  return [...gateways.keys()];
}

/**
 * 发送路径的 gateway 解析（带单账号回退，issue #15）：
 * - 精确命中 → 直接返回
 * - 未命中且注册表里恰好只有一个运行中的账号 → 回退到它。单账号部署下
 *   请求键与注册键不一致只可能来自配置残影（如顶层 appId 残留的 "default"），
 *   不存在路由歧义；回退仅打一次 INFO 便于事后取证。
 * - 未命中且运行中账号为 0 或多个 → 返回 undefined 由调用方报错——
 *   OpenID 跨账号不通用，多账号下盲目回退会把消息发给错误的 bot。
 *
 * 返回 `accountId` 为**实际发送账号**（回退时 ≠ 请求键）：被动回复配额是
 * 平台按「真实发送账号 × msg_id」计的，配额预留/回滚必须用 resolved.accountId
 * 记账，否则会记到从未发送的账号下（绕过或误伤限额）。
 */
export interface ResolvedSendGateway {
  gw: QQBotGateway;
  /** 实际发送账号 ID（配额记账键） */
  accountId: string;
  /** 回退来源账号键（仅诊断；精确命中时无此字段） */
  fallbackFrom?: string;
}

export function resolveGatewayForSend(accountId: string): ResolvedSendGateway | undefined {
  const gw = gateways.get(accountId);
  if (gw) return { gw, accountId };
  const running = getRegisteredAccountIds();
  if (running.length === 1) {
    const soleAccountId = running[0];
    const soleGw = gateways.get(soleAccountId);
    if (!soleGw) return undefined;
    if (!gatewayFallbackLogged.has(accountId)) {
      gatewayFallbackLogged.add(accountId);
      logFallbackInfo(
        `account "${accountId}" not running; falling back to sole running account "${soleAccountId}"`,
      );
    }
    return { gw: soleGw, accountId: soleAccountId, fallbackFrom: accountId };
  }
  return undefined;
}

/** "not running" 错误（多账号时附运行中账号列表，便于排障） */
export function notRunningError(accountId: string): string {
  const running = getRegisteredAccountIds();
  return `Bot "${accountId}" not running${running.length ? ` (running accounts: ${running.join(', ')})` : ''}`;
}

// ── 媒体类型映射 ──

export type MediaKind = 'image' | 'voice' | 'video' | 'file';

const MEDIA_KIND_TO_FILE_TYPE: Record<MediaKind, MediaFileType> = {
  image: MediaFileType.IMAGE,
  voice: MediaFileType.VOICE,
  video: MediaFileType.VIDEO,
  file: MediaFileType.FILE,
};

export interface SendResult {
  messageId?: string;
  error?: string;
  errorCode?: string;
  qqBizCode?: number;
  /**
   * 失败分类（issue #194）。
   *
   * - `not_dispatched` —— 确定没发出去，框架可安全重试；
   * - `unknown` —— 结果不明，框架不得重试（重试可能给用户发两份）。
   *
   * 缺省（无 `error`）时无意义。
   */
  failure?: SendFailureKind;
  /**
   * 永久性本地预检拒绝（issue #194）⇒ 框架不重试。
   * 只用于「本地就注定失败」的拒绝（账号未运行 / 被动配额耗尽）。
   */
  permanent?: boolean;
  /** 原始错误对象（保留 cause；不再被 `formatError` 吞掉） */
  cause?: unknown;
}

// ── 公开 API（channel.ts / deliver-pipeline.ts 调用）──

export async function sendText(params: {
  to: string;
  text: string;
  accountId?: string;
  replyToId?: string;
  /** 显式锚点已发号的被动回复序号（quotaReserved 链透传） */
  msgSeq?: number;
  account: ResolvedQQBotAccount;
  quotaReserved?: boolean;
  /**
   * QQ 原生按钮（keyboard）。与 markdown/content 平级下发；平台拒收时
   * 由网关降级为不带键盘重发（正文不丢）。
   */
  keyboard?: InlineKeyboard;
  /**
   * 只走被动回复（progress card 等非正文消息用）：配额不可用时直接返回
   * error（不调网关、不降级主动、不烧每日主动预算）；锚点被平台确定性
   * 拒绝（40034005/40034128）时网关剔除死锚点后原错误上抛、同样不转
   * 主动重发。调用方收到 error 应静默丢弃消息。
   *
   * ⚠️ **本层永不主动降级**——但**上层（进度卡片发布器）会自行降级主动**
   * （卡片按「前置消息」处理：锚点死亡时改发主动消息，见
   * outbound/progress-card-publisher.ts 的 anchorLost 逻辑）。别把
   * passiveOnly 读成「这条消息永远不会走主动通道」。
   */
  passiveOnly?: boolean;
}): Promise<SendResult> {
  const accountId = params.account.accountId;
  const resolved = resolveGatewayForSend(accountId);
  // 账号未运行 = 本地预检拒绝：确定没发出去，且**永久**（重试也不会变，
  // 账号不会自己起来）⇒ 框架不重试（issue #194）。
  if (!resolved) {
    const message = notRunningError(accountId);
    return failureResult(message, permanentLocalRejection(message));
  }
  const target = parseTarget(params.to);
  const reservation = reservePassiveReply({
    replyToId: params.replyToId,
    msgSeq: params.msgSeq,
    accountId: resolved.accountId,
    scope: target.scope,
    targetId: target.targetId,
    quotaReserved: params.quotaReserved,
  });
  // passiveOnly：无存活锚点（无 msg_id 可挂 / 过期 / 判死）→ 不发送。
  // 绝不落到主动通道。
  if (params.passiveOnly && !reservation.msgId) {
    // 被动配额耗尽 = 本地预检拒绝：确定没发出去（根本没调网关），且重试
    // 也不会变（配额窗口不会在本次投递内恢复）⇒ 框架不重试（issue #194）。
    return failureResult('passive-quota-exhausted', permanentLocalRejection('passive-quota-exhausted'));
  }
  try {
    const result = await resolved.gw.sendText(target, params.text, {
      msgId: reservation.msgId,
      msgSeq: reservation.msgSeq,
      // 死锚点被平台确定性拒绝时网关同样不得转主动重发（剔除锚点后
      // 原错误上抛，本层 catch 返回 error、调用方丢弃）
      passiveOnly: params.passiveOnly,
      ...(params.keyboard ? { keyboard: params.keyboard } : {}),
    });
    return { messageId: result.id };
  } catch (err: unknown) {
    reservation.rollback();
    // 保留原始 cause + 失败分类（issue #194）：「确定没发出去」与「结果不明」
    // 在框架侧是两种完全不同的处置（可重试 vs 终态）。
    return formatError(err, classifySendFailure(err));
  }
}

export async function sendMedia(params: {
  to: string;
  text?: string;
  mediaUrl: string;
  mediaKind?: MediaKind;
  accountId?: string;
  replyToId?: string;
  account: ResolvedQQBotAccount;
  quotaReserved?: boolean;
}): Promise<SendResult> {
  const accountId = params.account.accountId;
  const resolved = resolveGatewayForSend(accountId);
  // 账号未运行 = 本地预检拒绝：确定没发出去，且**永久**（重试也不会变，
  // 账号不会自己起来）⇒ 框架不重试（issue #194）。
  if (!resolved) {
    const message = notRunningError(accountId);
    return failureResult(message, permanentLocalRejection(message));
  }
  const target = parseTarget(params.to);
  const reservation = reservePassiveReply({
    replyToId: params.replyToId,
    accountId: resolved.accountId,
    scope: target.scope,
    targetId: target.targetId,
    quotaReserved: params.quotaReserved,
  });
  try {
    const kind = params.mediaKind ?? 'image';
    const msgId = reservation.msgId;
    if (kind === 'voice') {
      const source = resolveVoiceSource(params.mediaUrl);
      const result = await resolved.gw.sendVoice(target, source, { text: params.text, msgId });
      return { messageId: result.id };
    }
    if (kind === 'video') {
      const result = await resolved.gw.sendVideo(target, params.mediaUrl, { text: params.text, msgId });
      return { messageId: result.id };
    }
    if (kind === 'file') {
      const result = await resolved.gw.sendFile(target, params.mediaUrl, { text: params.text, msgId });
      return { messageId: result.id };
    }
    const fileType = MEDIA_KIND_TO_FILE_TYPE[kind];
    const result = await resolved.gw.sendMedia(target, params.mediaUrl, { text: params.text, msgId, fileType });
    return { messageId: result.id };
  } catch (err: unknown) {
    reservation.rollback();
    // 保留原始 cause + 失败分类（issue #194）：「确定没发出去」与「结果不明」
    // 在框架侧是两种完全不同的处置（可重试 vs 终态）。
    return formatError(err, classifySendFailure(err));
  }
}

export async function sendVoice(params: {
  to: string;
  source: { url?: string; base64?: string };
  accountId?: string;
  replyToId?: string;
  account: ResolvedQQBotAccount;
  quotaReserved?: boolean;
}): Promise<SendResult> {
  const accountId = params.account.accountId;
  const resolved = resolveGatewayForSend(accountId);
  // 账号未运行 = 本地预检拒绝：确定没发出去，且**永久**（重试也不会变，
  // 账号不会自己起来）⇒ 框架不重试（issue #194）。
  if (!resolved) {
    const message = notRunningError(accountId);
    return failureResult(message, permanentLocalRejection(message));
  }
  const target = parseTarget(params.to);
  const reservation = reservePassiveReply({
    replyToId: params.replyToId,
    accountId: resolved.accountId,
    scope: target.scope,
    targetId: target.targetId,
    quotaReserved: params.quotaReserved,
  });
  try {
    const result = await resolved.gw.sendVoice(target, params.source, { msgId: reservation.msgId });
    return { messageId: result.id };
  } catch (err: unknown) {
    reservation.rollback();
    // 保留原始 cause + 失败分类（issue #194）：「确定没发出去」与「结果不明」
    // 在框架侧是两种完全不同的处置（可重试 vs 终态）。
    return formatError(err, classifySendFailure(err));
  }
}

export async function sendVideo(params: {
  to: string;
  videoUrl: string;
  accountId?: string;
  replyToId?: string;
  account: ResolvedQQBotAccount;
  quotaReserved?: boolean;
}): Promise<SendResult> {
  const accountId = params.account.accountId;
  const resolved = resolveGatewayForSend(accountId);
  // 账号未运行 = 本地预检拒绝：确定没发出去，且**永久**（重试也不会变，
  // 账号不会自己起来）⇒ 框架不重试（issue #194）。
  if (!resolved) {
    const message = notRunningError(accountId);
    return failureResult(message, permanentLocalRejection(message));
  }
  const target = parseTarget(params.to);
  const reservation = reservePassiveReply({
    replyToId: params.replyToId,
    accountId: resolved.accountId,
    scope: target.scope,
    targetId: target.targetId,
    quotaReserved: params.quotaReserved,
  });
  try {
    const result = await resolved.gw.sendVideo(target, params.videoUrl, { msgId: reservation.msgId });
    return { messageId: result.id };
  } catch (err: unknown) {
    reservation.rollback();
    // 保留原始 cause + 失败分类（issue #194）：「确定没发出去」与「结果不明」
    // 在框架侧是两种完全不同的处置（可重试 vs 终态）。
    return formatError(err, classifySendFailure(err));
  }
}

// ── OutboundService（deliver-pipeline 专用）──

export class OutboundService {
  constructor(private readonly gw: QQBotGateway, private readonly accountId: string) {}

  async sendText(to: string, text: string, msgId?: string): Promise<SendResult> {
    const target = parseTarget(to);
    const reservation = reservePassiveReply({
      replyToId: msgId,
      accountId: this.accountId,
      scope: target.scope,
      targetId: target.targetId,
    });
    try {
      const result = await this.gw.sendText(target, text, {
        msgId: reservation.msgId,
        msgSeq: reservation.msgSeq,
      });
      return { messageId: result.id };
    } catch (err: unknown) {
      reservation.rollback();
      // 保留原始 cause + 失败分类（issue #194）
      return formatError(err, classifySendFailure(err));
    }
  }

  async sendMedia(to: string, source: string, opts?: { text?: string; msgId?: string; mediaKind?: MediaKind }): Promise<SendResult> {
    const target = parseTarget(to);
    const reservation = reservePassiveReply({
      replyToId: opts?.msgId,
      accountId: this.accountId,
      scope: target.scope,
      targetId: target.targetId,
    });
    try {
      const kind = opts?.mediaKind ?? 'image';
      const resolvedMsgId = reservation.msgId;
      if (kind === 'voice') {
        const voiceSource = resolveVoiceSource(source);
        const result = await this.gw.sendVoice(target, voiceSource, { text: opts?.text, msgId: resolvedMsgId });
        return { messageId: result.id };
      }
      if (kind === 'video') {
        const result = await this.gw.sendVideo(target, source, { text: opts?.text, msgId: resolvedMsgId });
        return { messageId: result.id };
      }
      if (kind === 'file') {
        const result = await this.gw.sendFile(target, source, { text: opts?.text, msgId: resolvedMsgId, fileName: path.basename(source) });
        return { messageId: result.id };
      }
      const fileType = MEDIA_KIND_TO_FILE_TYPE[kind];
      const result = await this.gw.sendMedia(target, source, { text: opts?.text, msgId: resolvedMsgId, fileType });
      return { messageId: result.id };
    } catch (err: unknown) {
      reservation.rollback();
      // 保留原始 cause + 失败分类（issue #194）
      return formatError(err, classifySendFailure(err));
    }
  }
}

// ── 辅助 ──

function resolveVoiceSource(source: string): { url?: string; base64?: string; localPath?: string } {
  if (isRemoteHttpUrl(source)) return { url: source.trim() };
  if (source.startsWith('/') || source.startsWith('./') || source.startsWith('../')) return { localPath: source };
  if (source.startsWith('data:')) {
    const i = source.indexOf(',');
    return { base64: i > 0 ? source.slice(i + 1) : source };
  }
  return { base64: source };
}

function formatError(err: unknown, failure: SendFailure): SendResult {
  const result: SendResult = {
    error: err instanceof Error ? err.message : String(err),
    failure: failure.failure,
    permanent: failure.permanent,
    cause: failure.cause,
  };
  if (err instanceof Error) {
    if ('code' in err) result.errorCode = String((err as any).code);
    if ('qqBizCode' in err) result.qqBizCode = (err as any).qqBizCode;
    // SDK ApiError 的业务码字段名是 `bizCode`（不是 `qqBizCode`）——不补这行
    // 则 qqBizCode 永远为空，上层（如进度卡片）无法区分「平台判死锚点」
    // 与一般平台错误。
    if ('bizCode' in err && typeof (err as any).bizCode === 'number') {
      result.qqBizCode = (err as any).bizCode;
    }
  }
  return result;
}

/**
 * 构造「纯本地预检拒绝」的失败结果（issue #194）。
 *
 * 这类失败**根本没碰平台**⇒ 确定没发出去。`permanent` 标记让调用方在
 * 抛错时带 `retryable: false`，框架据此不再重试注定失败的发送。
 */
function failureResult(message: string, failure: SendFailure): SendResult {
  return {
    error: message,
    failure: failure.failure,
    permanent: failure.permanent,
    cause: failure.cause,
  };
}
