/**
 * 消息转发 — 入站消息 → OpenClaw AI
 *
 * 核心职责：
 * 1. 从 SDK MiddlewareContext 构建 OpenClaw 标准信封
 * 2. 通过 runtime-adapter 将消息交给 AI 处理
 *
 * 架构说明：
 * - 所有 runtime.channel.* 访问均通过 runtime-adapter 隔离
 * - log: 前缀由 PluginLogger + 框架自动注入，消息体不重复 accountId
 */
import type { MiddlewareContext, QQBotInboundMessage } from '@tencent-connect/qqbot-nodejs';
import type { PluginRuntime } from 'openclaw/plugin-sdk';
import { bindIngressLifecycleToReplyOptions, createMessageReceiptFromOutboundResults } from 'openclaw/plugin-sdk/channel-outbound';
import type { MessageReceipt } from 'openclaw/plugin-sdk/channel-outbound';
import type { ResolvedQQBotAccount } from '../types.js';
import type { PluginLogger } from '../utils/plugin-logger.js';
import { buildEnvelope } from './envelope-builder.js';
import { assembleBody, type AssembledBody } from './body-assembler.js';
import { sendText, getGateway, type SendResult } from '../outbound/outbound-service.js';
import { sendQuestionMessage } from '../outbound/question-send.js';
import { sendMedia } from '../outbound/media-send.js';
import { deliverReply, resolveMediaUrls, formatMediaFailureNotice, type DeliverPayload, type DeliverInfo, type DeliverContext } from '../outbound/deliver-pipeline.js';
import { buildCtxPayload } from './ctx-builder.js';
import { resolveIngressEvidence, resolveAccessPolicyInput } from './ingress-evidence.js';

import { DeliverDebouncer } from '../outbound/debounce.js';
import { StreamingController, shouldUseStreaming } from '../outbound/streaming-controller.js';
import { ProgressCardPublisher } from '../outbound/progress-card-publisher.js';
import { getAdapters, type RuntimeAdapters } from '../adapter/resolve.js';
import { clearGroupHistory, trimGroupHistoryAfterLastBot } from '../features/history-store.js';
import { shortId, sessionKeyDigest, shortTarget } from '../utils/redaction.js';
import { sharedState } from '../utils/shared-state.js';
import {
  isAskUserPayload,
  isNonSingleAskUserPayload,
  buildQuestionKeyboard,
  buildMultiQuestionKeyboard,
  formatMultiQuestionCard,
  parseMultiQuestionPrompt,
  registerPendingMultiQuestion,
  registerPendingSingleQuestion,
  markSingleQuestionResolved,
  retirePendingMultiQuestion,
  findPendingSingleQuestionByConversation,
  getPendingMultiQuestionState,
} from '../features/question-helpers.js';
import {
  parseSingleQuestionPrompt,
  formatQuestionCard,
  buildQuestionOptionKeyboard,
  type QuestionDef,
} from '../features/question-card.js';
import { sendSequentialQuestionCard } from '../features/question-flow.js';
import { resolveGroupConfigFromAccount, resolveMentionPatterns, resolveProgressCardConfig } from '../config.js';
import { detectEventMention, matchesNamePattern } from '../utils/mention.js';
import {
  classifyInboundEventKind,
  resolveRoomEventPolicy,
  resolveVisibleRepliesMode,
  resolveWakeDecision,
  type RoomEventPolicy,
  type VisibleRepliesMode,
} from '../features/room-event.js';

/** 失败兜底文案（对齐 telegram：Something went wrong while processing your request.） */
const FAILURE_FALLBACK_TEXT = 'Something went wrong while processing your request. Please try again.';

/** 每进程只打一次「框架排队已接管线」INFO（排障锚点，确认 collect 真实生效） */
const dispatchFlags = sharedState('dispatch.flags', () => ({ frameworkQueueAnnounced: false }));

/**
 * room_event 降级告警去重集合（account+group 维度）。
 *
 * 降级是配置级问题（工具面缺 message），每条消息都 WARN 会刷屏——
 * 每个群只报一次，修复配置后重启即恢复。
 */
const roomEventDegradedGroups = sharedState<Set<string>>(
  'dispatch.roomEventDegradedGroups',
  () => new Set<string>(),
);

function warnRoomEventDegraded(
  dlog: PluginLogger | undefined,
  accountId: string,
  groupId: string | undefined,
  reason: string | undefined,
): void {
  const key = `${accountId}:${groupId ?? '-'}`;
  if (roomEventDegradedGroups.has(key)) return;
  roomEventDegradedGroups.add(key);
  dlog?.warn(
    `[room-event] group=${shortId(groupId)} 降级为 user_request：${reason ?? 'message 工具不可用'}。`
    + 'room_event 的唯一发声通道是 message 工具，缺它会导致群里永久沉默。'
    + '修法：把 message 加进该群工具白名单（channels.qqbot.groups.<id>.tools.allow），'
    + '或设 groups.<id>.roomEventRequireMessageTool=false 保持严格静默。',
  );
}

/**
 * 取本条消息生效的 room_event 策略。
 *
 * 优先复用中间件链里 policyInjector 已裁决好的结果（挂在 ctx.state），
 * 保证「门控放行与否」与「入站分类」同源；中间件链不存在时（如单测直接调
 * dispatch）就地复算。
 */
function resolveDispatchRoomEventPolicy(params: {
  ctx: MiddlewareContext;
  cfg: unknown;
  account: ResolvedQQBotAccount;
  groupOpenid: string;
  agentId: string;
}): RoomEventPolicy {
  const stored = (params.ctx.state as { roomEventPolicy?: (RoomEventPolicy & { agentId?: string; groupOpenid?: string }) } | undefined)
    ?.roomEventPolicy;
  if (
    stored &&
    stored.agentId === params.agentId &&
    stored.groupOpenid === params.groupOpenid
  ) {
    return stored;
  }
  return resolveRoomEventPolicy({
    cfg: params.cfg as any,
    account: params.account,
    groupOpenid: params.groupOpenid,
    agentId: params.agentId,
  });
}

/**
 * 合并 AbortSignal（Node >= 20.3 使用 AbortSignal.any，低版本手工 fan-in）。
 * turnAdoptionLifecycle 的 pre-adoption abort 需要与请求级 signal 共同生效。
 */
function combineAbortSignals(
  requestSignal: AbortSignal | undefined,
  turnSignal: AbortSignal,
): AbortSignal {
  const any = (AbortSignal as unknown as { any?: (signals: AbortSignal[]) => AbortSignal }).any;
  if (typeof any === 'function') {
    return any.call(AbortSignal, requestSignal ? [requestSignal, turnSignal] : [turnSignal]);
  }
  if (!requestSignal) return turnSignal;

  const controller = new AbortController();
  const cleanup = () => {
    requestSignal.removeEventListener('abort', onRequestAbort);
    turnSignal.removeEventListener('abort', onTurnAbort);
  };
  const abortFrom = (signal: AbortSignal) => {
    cleanup();
    controller.abort(signal.reason);
  };
  const onRequestAbort = () => abortFrom(requestSignal);
  const onTurnAbort = () => abortFrom(turnSignal);

  if (requestSignal.aborted) abortFrom(requestSignal);
  else if (turnSignal.aborted) abortFrom(turnSignal);
  else {
    requestSignal.addEventListener('abort', onRequestAbort, { once: true });
    turnSignal.addEventListener('abort', onTurnAbort, { once: true });
  }
  return controller.signal;
}


/**
 * 把持久化入站的 claim lifecycle 映射到回复车道的 turnAdoptionLifecycle。
 *
 * 框架的采纳钩子是**唯一**让 drain 结算 claim 的时机：
 * - onAdopted：turn 已被回复车道采纳 ⇒ drain tombstone claim（不再重投）
 * - onDeferred：turn 排到了活动 turn 后面 ⇒ claim 继续持有
 * - onAbandoned：turn 终局未拿到回复车道 ⇒ drain 释放 claim 供重试
 *
 * ⚠️ 钩子回调**不能抛**：框架 `await turnAdoptionLifecycle?.onAdopted()`
 * 会把异常冒泡成 turn 失败。drain 的记账错误只记日志，不影响用户这一轮。
 */
export function buildIngressBoundAdoptionLifecycle(params: {
  ingress: IngressLifecycleLike;
  dlog?: PluginLogger;
  isGroup: boolean;
  sessionKey: string;
  notifyTurnSubmitted: () => void;
}) {
  const { ingress, dlog, isGroup, sessionKey, notifyTurnSubmitted } = params;
  const bound = bindIngressLifecycleToReplyOptions(ingress as never);
  const source = bound.turnAdoptionLifecycle;

  const guard = async (fn: (() => void | Promise<void>) | undefined, label: string) => {
    try {
      await fn?.();
    } catch (err) {
      dlog?.warn(
        `ingress ${label} hook failed sessionKey=${sessionKeyDigest(sessionKey)}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  return {
    admission: 'exclusive' as const,
    abortSignal: source.abortSignal,
    onAdopted: async () => {
      dlog?.debug(`turn adopted (exclusive, ${isGroup ? 'group' : 'c2c'}) sessionKey=${sessionKey}`);
      notifyTurnSubmitted();
      await guard(source.onAdopted, 'onAdopted');
    },
    // ⚠️ 必须与 onAdopted / onAbandoned 同款异常隔离（issue #145）：三个钩子
    // 都不能把上游异常冒成 turn 失败。框架对 onDeferred **不 await**、仅以
    // `=== false` 判定入队回滚（dist/run-channel-turn-*.js）⇒ 返回 Promise
    // 兼容（Promise !== false，照常 markAdmitted），guard 内吞掉异常也不产生
    // unhandledRejection。
    onDeferred: async () => {
      dlog?.debug(`turn deferred behind active turn sessionKey=${sessionKey}`);
      // notifyTurnSubmitted 在 guard 之外，且框架对 onDeferred 不 await——
      // 回调抛错会先于受保护钩子 reject 成 unhandledRejection（PR #154
      // review 意见 2）。就地捕获并按 guard 的日志风格留痕；时序不变：
      // 仍先于 guard(source.onDeferred) 触发，链不悬挂。
      try {
        notifyTurnSubmitted();
      } catch (err) {
        dlog?.warn(
          `turn submitted notify failed (deferred) sessionKey=${sessionKeyDigest(sessionKey)}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      await guard(source.onDeferred, 'onDeferred');
    },
    onDeferredHeartbeat: source.onDeferredHeartbeat,
    deferredHeartbeatIntervalMs: source.deferredHeartbeatIntervalMs,
    onAbandoned: async () => {
      dlog?.info(`group turn abandoned without owning reply lane sessionKey=${sessionKeyDigest(sessionKey)}`);
      notifyTurnSubmitted();
      await guard(source.onAbandoned, 'onAbandoned');
    },
  };
}


/** dispatchToOpenClaw 可选行为开关（c2c 防抖 admission 信号等） */
export interface DispatchToOpenClawOptions {
  /**
   * turn 已入队框架网关（session lane 已决策：onAdopted / onDeferred /
   * onAbandoned 任一触发）时通知，恰好一次。
   *
   * 用途：c2c 入站防抖（inbound-debounce.ts）据此释放框架 debouncer 的
   * 同 key 任务链——框架 enqueue 对旁路项（/stop 等控制命令）在同 key
   * 存在 in-flight 任务时会排队等待其 settle，而防抖 onFlush 的 completion
   * 覆盖整个 turn run；若不提前放行，任务运行期间到达的 /stop 要等
   * turn 跑完才 dispatch，插嘴语义（exclusive + abortSignal 取消旧 turn）
   * 完全失效。
   *
   * 信号必须取 lane 决策钩子而非「adapters.inboundRun 已调用」：框架
   * runChannelTurn 在真正入队前还有 ingest → classify → preflight →
   * resolveTurn 多个异步段（dist/run-channel-turn-*.js），调用时放行会让
   * 后续 /stop 抢在本 turn 入队前到达 lane、无处可取消（Sourcery 意见 2）；
   * onAdopted/onDeferred 即「已进 lane 队列」，此时放行后续 dispatch 必然
   * 晚于本 turn，顺序确定。onAbandoned 为防御路径（未经采纳即被弃）。
   * 钩子未触发的路径（ingest 丢弃 / classify handled / dispatch 抛错 /
   * adapters 缺失提前返回）由调用方以 completion settle 兜底放行，
   * 链不会悬挂。
   */
  onTurnSubmitted?: () => void;
  /**
   * 持久化入站的 claim 生命周期（群聊 durable ingress 路径）。
   *
   * 传入时，`replyOptions.turnAdoptionLifecycle` 改由
   * `bindIngressLifecycleToReplyOptions(lifecycle)` 映射而来：turn 被回复
   * 车道采纳 ⇒ drain tombstone 该 claim（消息不再重投）；turn 被放弃 ⇒
   * drain 释放该 claim 供重试。
   *
   * 不传时走本文件原有的 turnAdoptionLifecycle（c2c 插嘴语义）。
   */
  ingressLifecycle?: IngressLifecycleLike;
}

/**
 * 持久化入站 lifecycle 的结构化子集（本仓不依赖 core 的内部类型导出）。
 *
 * 字段与 core 的 `ChannelIngressDispatchLifecycle` 对齐——
 * `bindIngressLifecycleToReplyOptions` 按结构接收它。
 */
export interface IngressLifecycleLike {
  abortSignal: AbortSignal;
  onAdopted: () => void | Promise<void>;
  onDeferred: () => void;
  onDeferredHeartbeat?: () => void;
  deferredHeartbeatIntervalMs?: number;
  onAbandoned: () => void | Promise<void>;
}

/** 框架 canonical agent id（非法值回退 'main'）——与 openclaw normalizeAgentId 同形。 */
function normalizeFallbackIdStrict(value: string | undefined): string | undefined {
  const trimmed = (value ?? '').trim();
  const normalized = trimmed.toLowerCase();
  if (/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(trimmed)) return normalized;
  const sanitized = normalized
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+/, '')
    .replace(/-+$/, '')
    .slice(0, 64);
  return sanitized || undefined;
}

/** 框架 canonical account id（非法/空值回退 'default'）——与 openclaw normalizeAccountId 同形。 */
function normalizeFallbackAccountId(value: string | undefined): string {
  const sanitized = normalizeFallbackIdStrict(value);
  // 框架额外排除原型污染键（__proto__ / constructor / prototype）
  if (!sanitized || sanitized === '__proto__' || sanitized === 'constructor' || sanitized === 'prototype') {
    return 'default';
  }
  return sanitized;
}

/** 兜底路由 sessionKey 的入参（与框架 buildAgentSessionKey 的参数一一对应）。 */
export interface FallbackRouteSessionKeyParams {
  /** 群聊（true）还是私聊（false） */
  isGroup: boolean;
  accountId: string;
  peerId: string;
  /** agent id（框架默认 'main'） */
  agentId?: string;
  /** 会话主键（框架默认 'main'） */
  mainKey?: string;
  /** 框架 cfg.session.dmScope（默认 'main'） */
  dmScope?: string;
  /** 框架 cfg.session.groupScope（默认 'per-group'） */
  groupScope?: string;
}

/**
 * 兜底路由 sessionKey（runtime 缺 `channel.routing.resolveAgentRoute` 时的安全网）。
 *
 * 必须与框架 `buildAgentPeerSessionKey` 的产物**逐字同形**——两条硬约束：
 *
 * 1. **canonical**（openclaw 2026.10.x state worker 写 session 时校验）：
 *    `parseAgentSessionKey(key)` 非 null（`agent:<agentId>:<rest>` 文法）且
 *    `normalizeStoreSessionKey(key) === key`（key 等于其全小写折叠形）。
 *    违反即抛 `SessionCanonicalKeyMigrationRequiredError`，该 session 读写瘫痪。
 *    旧版 `qqbot:<account>:...` 兜底在 10.x 下等于全量静默瘫痪（已实测复现）。
 *
 * 2. **route 文法**：框架反解投递目标用的是 `<channel>[:<accountId>]:<peerKind>:<peerId>`
 *    （`parseSessionDeliveryRoute`）。把 accountId 或历史遗留的 `:coalescing` 后缀
 *    塞进 peer 段，框架会把它们当成 peerId 的一部分 → 框架自发回复 / 投递恢复 /
 *    子代理路由全部指向不存在的 peer。
 *
 * 作用域语义也必须与框架一致（dmScope / groupScope 取自 `cfg.session`），
 * 否则兜底与主路径（框架 resolveAgentRoute）会话粒度不同：c2c 默认
 * `dmScope="main"` 共享 `agent:main:main`，兜底却按 peer 分裂。
 *
 * 优先用框架自己的 `runtime.channel.routing.buildAgentSessionKey`（见 adapter/resolve.ts），
 * 本函数只作为「框架原语也缺失」时的等价镜像。
 */
export function buildFallbackRouteSessionKey(params: FallbackRouteSessionKeyParams): string {
  const agentId = normalizeFallbackIdStrict(params.agentId) ?? 'main';
  const mainKey = (params.mainKey ?? '').trim().toLowerCase() || 'main';
  const channel = 'qqbot';
  const accountId = normalizeFallbackAccountId(params.accountId);
  // qqbot 非 signal/matrix，框架的 normalizeSessionPeerId 一律折叠为小写
  const peerId = (params.peerId ?? '').trim().toLowerCase();

  if (!params.isGroup) {
    const dmScope = params.dmScope ?? 'main';
    if (dmScope === 'per-account-channel-peer' && peerId) {
      return `agent:${agentId}:${channel}:${accountId}:direct:${peerId}`;
    }
    if (dmScope === 'per-channel-peer' && peerId) {
      return `agent:${agentId}:${channel}:direct:${peerId}`;
    }
    if (dmScope === 'per-peer' && peerId) {
      return `agent:${agentId}:direct:${peerId}`;
    }
    return `agent:${agentId}:${mainKey}`;
  }

  const groupScope = params.groupScope ?? 'per-group';
  if (groupScope === 'main') return `agent:${agentId}:${mainKey}`;
  return `agent:${agentId}:${channel}:group:${peerId || 'unknown'}`;
}

/**
 * 路由 peerId：群聊用 groupId（群内不同用户共享同一 session lane，避免同群
 * 并发触发 QQ 平台 500），私聊用 senderId。
 */
export function resolveDispatchPeerId(
  chatScope: 'direct' | 'group',
  groupId: string | undefined,
  senderId: string,
): string {
  return chatScope === 'group' ? (groupId ?? senderId) : senderId;
}

/**
 * 兜底路由对象（runtime 缺 `channel.routing.resolveAgentRoute` 时的安全网）。
 *
 * 优先用框架自己的 `runtime.channel.routing.buildAgentSessionKey`——它与
 * resolveAgentRoute 同源，文法/作用域语义永远跟随框架；框架原语也缺失时
 * 才退到本地等价镜像（buildFallbackRouteSessionKey）。
 *
 * agentId 取框架默认 'main'（DEFAULT_AGENT_ID）——必须与 sessionKey 的 agent 段
 * 一致，否则 session key 说 main、turn 却按别的 agent 跑。
 */
function buildFallbackRoute(
  adapters: RuntimeAdapters,
  cfg: any,
  accountId: string,
  isGroup: boolean,
  peerId: string,
): { sessionKey: string; agentId: string; accountId: string } {
  const agentId = 'main';
  const sessionCfg = (cfg as { session?: { mainKey?: string; dmScope?: string; groupScope?: string } }).session;
  const peer = { kind: isGroup ? ('group' as const) : ('direct' as const), id: peerId };
  const frameworkKey = adapters.buildAgentSessionKey?.({
    agentId,
    channel: 'qqbot',
    accountId,
    peer,
    mainKey: sessionCfg?.mainKey,
    dmScope: sessionCfg?.dmScope,
    groupScope: sessionCfg?.groupScope,
  });
  return {
    sessionKey: frameworkKey ?? buildFallbackRouteSessionKey({
      isGroup,
      accountId,
      peerId,
      agentId,
      mainKey: sessionCfg?.mainKey,
      dmScope: sessionCfg?.dmScope,
      groupScope: sessionCfg?.groupScope,
    }),
    agentId,
    accountId,
  };
}

/**
 * 将经过中间件处理的入站消息转发给 OpenClaw AI
 */
export async function dispatchToOpenClaw(
  ctx: MiddlewareContext,
  msg: QQBotInboundMessage,
  account: ResolvedQQBotAccount,
  runtime: PluginRuntime,
  log?: PluginLogger,
  opts?: DispatchToOpenClawOptions,
): Promise<void> {
  const dlog = log?.child('dispatch');
  const adapters = getAdapters(runtime, dlog);
  const envelope = buildEnvelope(ctx, msg, account);

  dlog?.debug(`received sender=${envelope.senderId} scope=${envelope.chatScope} msgId=${envelope.messageId}`);

  if (!adapters.inboundRun || !adapters.dispatchInbound) {
    dlog?.error(`runtime adapter inboundRun/inbound.dispatch not available (openclaw=${adapters.version}, requires >=2026.12.10)`);
    return;
  }

  // 注：原「群 turn 在途标记」（group-session-busy 的
  // markGroupTurnStarted/Finished，以 groupTurnOpenid 为键）已按 issue #178
  // 整体删除——读侧 isGroupBusy/onGroupIdle 随内存合批（#153）消亡，现行
  // 合批走 ingress-batcher 的时间窗，不需要进程内 busy 信号。

  const assembled: AssembledBody =
    ((ctx.state as Record<string, unknown>).assembledBody as AssembledBody | undefined) ??
    assembleBody(ctx, msg, account);

  const cfg = adapters.getConfig?.() ?? {};

  const isGroup = envelope.chatScope === 'group';

  // 路由 peerId：群聊用 groupId（群内不同用户共享同一 session lane，避免同群
  // 并发触发 QQ 平台 500），私聊用 senderId（允许用户"插嘴"，新消息取消旧消息）。
  const peerId = resolveDispatchPeerId(envelope.chatScope, envelope.groupId, envelope.senderId);

  // 单问题 pending 清理（PR1）：c2c 会话里，用户看到问题卡后的**第一条**
  // 入站消息就是它的作答（或放弃）⇒ 此刻起该会话恢复防抖合并。
  //
  // 注意不会误清「发卡那一轮」：那条 pending 是在该轮的 deliver 回调里
  // 才登记的，晚于本行（dispatch 起点）。
  if (envelope.chatScope !== 'group') {
    const pendingSingle = findPendingSingleQuestionByConversation(
      account.accountId,
      'c2c',
      peerId,
    );
    if (pendingSingle) {
      markSingleQuestionResolved(pendingSingle.questionId);
    }
  }

  const route = adapters.resolveAgentRoute?.({
    cfg,
    channel: 'qqbot',
    accountId: account.accountId,
    peer: {
      kind: envelope.chatScope === 'group' ? 'group' : 'direct',
      id: peerId,
    },
  }) ?? buildFallbackRoute(adapters, cfg, account.accountId, isGroup, peerId);

  const qualifiedTarget = envelope.targetId;
  const agentId = route.agentId ?? 'default';

  // ── 群消息合并的归属分工（2026-10-23）──
  // - strategy='plugin'（默认）：插件侧合批——该群 agent 忙时到达的消息
  //   （含不同发言人）攒成一批，turn 结束后一次性作为**一条**消息发给
  //   框架。框架队列在此只是**兜底**（插件漏判 busy 时接管），单条消息
  //   对 collect 无副作用，故仍传 'collect'。
  // - strategy='framework'：交回框架 followup 队列的 collect 模式。
  //   注意框架 collect 的分组键含 senderId 且遇首个不同键即断——同群
  //   不同发言人**永远合并不了**（这是插件侧合批存在的原因）。
  // - enabled=false：followup——排队但不合并（尊重「关闭合并」的意图，
  //   仍保证不打断活动 turn——远比框架默认 steer 插嘴安全）。
  const groupCfg = isGroup && envelope.groupId
    ? resolveGroupConfigFromAccount(account, envelope.groupId)
    : undefined;
  const queueModeOverride = groupCfg
    ? (groupCfg.coalesce.enabled ? 'collect' as const : 'followup' as const)
    : undefined;

  // ── room_event 分类（全量模式群的被动房间事件）──
  // 唤醒判定（唯一口径，见 features/room-event.ts 的 resolveWakeDecision）：
  //   @（AT 事件 / mentions.is_you / 内容标记）→ 引用 bot 出站（implicit）
  //   → 称呼（mentionPatterns，如「沈处」）
  // 三者均未命中且群处于 room_event 时，该消息作为被动房间事件进框架：
  // AI 只读上下文，最终文本不投递（message_tool_only），想发言走主动 message
  // 工具；框架自动压 typing/流式、排队不 steer。斜杠命令始终是显式用户意图
  // → user_request。
  const mentionState = (ctx.state as { mention?: { wasMentioned?: boolean; implicit?: boolean } }).mention;
  const mentionPatterns = (ctx.state as { mentionPatterns?: string[] }).mentionPatterns
    ?? resolveMentionPatterns(cfg, agentId);
  // 事件级 @ 信号兜底：单测里消息可能不经中间件链直达 dispatch，
  // 此时 ctx.state.mention 不存在
  const eventMentioned = isGroup
    ? detectEventMention({
        eventType: (msg as { rawEventType?: string }).rawEventType,
        mentions: (msg as { mentions?: Array<{ is_you?: boolean }> }).mentions,
      })
    : false;
  const nameMentioned = isGroup
    ? ((ctx.state as { nameMentioned?: boolean }).nameMentioned
      ?? matchesNamePattern({ content: msg.content, mentionPatterns }))
    : false;
  const wake = resolveWakeDecision({
    mentionState: {
      wasMentioned: mentionState?.wasMentioned === true || eventMentioned,
      implicit: mentionState?.implicit === true,
    },
    nameMentioned,
  });

  // 入站策略（群级 > per-agent > 全局 > 默认）+ message 工具守卫
  const roomEventPolicy = resolveDispatchRoomEventPolicy({
    ctx,
    cfg,
    account,
    groupOpenid: isGroup ? (envelope.groupId ?? '') : '',
    agentId,
  });
  if (roomEventPolicy.degraded) {
    warnRoomEventDegraded(dlog, account.accountId, envelope.groupId, roomEventPolicy.degradedReason);
  }

  const inboundEventKind = classifyInboundEventKind({
    isGroup,
    rawBody: assembled.rawBody ?? '',
    wake,
    unmentionedInbound: roomEventPolicy.effectiveMode,
  });

  // 可见回复模式按 **turn** 判定，不是按群：
  // - room_event turn → 严格投递（最终文本不投递，只能走 message 工具）
  // - user_request turn → 配置驱动（群读 messages.groupChat.visibleReplies，
  //   非群只读 messages.visibleReplies——框架的 c2c 分支同样不读 groupChat，
  //   混读会把「群里配 visibleReplies=message_tool」扩散到私聊，把 DM 终稿压成静默）
  // 同一群里两种 turn 交替出现时，可见性必须逐 turn 判定——
  // 否则 room_event 群里被 @ 的那条消息也会被压成静默（= 用户 @ 了 bot 却没回音）。
  const turnVisibleReplies: VisibleRepliesMode = inboundEventKind === 'room_event'
    ? 'message_tool'
    : resolveVisibleRepliesMode({
        cfg,
        mode: 'user_request',
        chatType: envelope.chatScope === 'group' ? 'group' : 'direct',
      });

  // 分类可观测性：room_event 事件触发一次推理 pass（成本排障命门），必须留痕；
  // room_event 群里被唤醒为 user_request 时标注唤醒来源（@/称呼/引用），
  // 便于观察 mentionPatterns 与引用唤醒的实际命中
  if (inboundEventKind === 'room_event') {
    dlog?.info(
      `[room-event] passive room event group=${shortId(envelope.groupId)} sender=${shortId(envelope.senderId)} contentLen=${(msg.content ?? '').length}`,
    );
  } else if (isGroup && roomEventPolicy.effectiveMode === 'room_event' && !/^\//.test(assembled.rawBody ?? '')) {
    dlog?.info(`[wake] ${wake.source} → user_request group=${shortId(envelope.groupId)} sender=${shortId(envelope.senderId)}`);
  }

  if (queueModeOverride && !dispatchFlags.frameworkQueueAnnounced) {
    dispatchFlags.frameworkQueueAnnounced = true;
    dlog?.info(
      `[queue] group turn queueing delegated to framework followup queue (mode=${queueModeOverride}, ` +
      `mergeStrategy=${groupCfg?.coalesce.strategy ?? 'framework'}); plugin-side batching handles cross-sender merges`,
    );
  }

  // ── channelIngress admission evidence（issue #116）──
  // openclaw 11.5+ 的 sessions_spawn 派发守卫要求 context 携带 owner 绑定的
  // ingress resolution（custody）。所有入站路径（直发、群合批、durable 队列
  // drain）都汇入本函数，修一处全覆盖。
  //
  // accountId 归一（评审 #1）：evidence（resolver accountId）与 context
  // （route.accountId / 顶层 accountId）必须同源——core 的 contextHandoffMatches
  // 逐字段比对，route 缺 accountId 时两侧会各自归一出不同值导致 evidence 被拒。
  // 正常路径 resolveAgentRoute / 兜底路由恒带 accountId，此为防御归一。
  const routeAccountId = route.accountId ?? account.accountId;

  // 跨发言人合批：载体 ctx.state 携带去重 sender 清单（载体排最后，由
  // ingress-batcher.ts 写入）；单条/未合批回退为载体 sender 本身。参与者
  // 证据走 core 原生数组语义（评审 #3）。
  const stashedParticipants = (ctx.state as Record<string, unknown>).ingressParticipants;
  const ingressParticipants = Array.isArray(stashedParticipants)
    ? (stashedParticipants as unknown[]).filter((s): s is string => typeof s === 'string' && s.length > 0)
    : [];

  // ⚠️ 这里只**启动** resolve（不 await）：结果在 try 块内、buildCtxPayload
  // 之前 await——evidence 不阻塞入站派发（失败/超时/不可用一律降级为不传）。
  // 每 turn 新鲜 resolve（单次移交约束）。
  const evidencePromise = resolveIngressEvidence({
    adapters,
    route,
    accountId: routeAccountId,
    messageId: envelope.messageId,
    isGroup,
    peerId,
    inboundEventKind,
    participants: ingressParticipants.length > 0 ? ingressParticipants : [envelope.senderId],
    policy: resolveAccessPolicyInput(ctx, account, isGroup),
    log: dlog,
  });

  // TTS 扩展点探测（runtime.tts / runtimeContexts），非核心 channel API
  const ttsRuntime = (runtime as any)?.tts ?? (runtime as any)?.channel?.runtimeContexts?.get?.('tts'); // @adapter-bypass: TTS extension point probe

  const debounceConfig = account.config?.deliverDebounce;
  const debouncer = debounceConfig?.enabled !== false
    ? new DeliverDebouncer(debounceConfig, async (targetId, mergedText) => {
        const result = await sendText({ to: targetId, text: mergedText, accountId: account.accountId, replyToId: envelope.messageId, account });
        trackOutbound(result, 'debounce');
        // 结果回传给首条入队方（enqueue 在 flush 后 resolve），计数口径不变
        return result;
      }, dlog)
    : undefined;

  const deliverCtx: DeliverContext = {
    qualifiedTarget,
    accountId: account.accountId,
    replyToId: envelope.messageId,
    chatScope: envelope.chatScope === 'group' ? 'group' : 'direct',
    cfg,
    debouncer: debouncer?.enabled ? debouncer : undefined,
    // opts.auxiliary 由收集器包装消费（辅助提示不进正文 content）；base 层只透传
    sendText: (to, text, _opts) => sendText({ to, text, accountId: account.accountId, replyToId: envelope.messageId, account })
      .then((result) => trackOutbound(result, 'deliverCtx.sendText')),
    sendMedia: (to, source, opts) => sendMedia({
      to,
      source,
      text: opts?.text ?? '',
      replyToId: envelope.messageId,
      accountId: account.accountId,
      agentId: route.agentId,
      log: deliverCtx.log,
    }).then((result) => trackOutbound(result, 'deliverCtx.sendMedia')),
    textToSpeech: ttsRuntime?.textToSpeech
      ? (params) => ttsRuntime.textToSpeech(params)
      : undefined,
    audioFileToSilkBase64: ttsRuntime?.audioFileToSilkBase64
      ? (audioPath: string) => ttsRuntime.audioFileToSilkBase64(audioPath)
      : undefined,
    log: log?.child('deliver'),
    agentId: route.agentId ?? 'default',
  };

  const streamingEnabled = shouldUseStreaming(
    account,
    envelope.chatScope === 'group' ? 'group' : 'c2c',
  );

  const streamingController = streamingEnabled
    ? createStreamingController(envelope, account, log?.child('streaming'))
    : null;

  if (streamingController) {
    dlog?.debug(`streaming enabled for ${envelope.senderId}`);
  }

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

  /**
   * deliver 回调（两个分支共用）。
   *
   * 失败语义（对齐 telegram）：捕获后计数并记录日志，不中断后续 payload；
   * dispatch 结束后若 (deliver 失败 || dispatch 抛错) 且用户未收到任何可见回复，
   * 发送兜底消息，避免静默失败。
   *
   * 投递结果回传（v1.2）：同步发送路径按「本次调用内实际发生的事」回传结算
   * 对象（结算规则见 resolveDeliveryResult）；防抖窗口首条文本在 deliver 返回
   * 前已实际发出（enqueue 在 flush 后 resolve），其结果如实回传；并入窗口的
   * 后续文本、流式承接等结算时刻结果未知的路径维持 undefined；ask_user 问题卡
   * 成功经 recordCard 登记走规则 1（审查 blocker 修复——直发不经收集器，此前
   * 被规则 6 误判「有意不发」）。（框架记 delivered，与改动前一致）。v1 不使用
   * 框架 finalization：本通道没有「返回时发送尚未发生、之后能拿到结果」的场景
   * ——是否用 finalization 承接并入窗口的后续文本属后续设计，须单测验证时序
   * 后再定。
   */
  const deliverHandler = async (payload: DeliverPayload, info?: DeliverInfo): Promise<DeliveryResult | undefined> => {
    // 按调用作用域收集：多次 deliver 调用可能交错，禁止用模块级「当前调用」变量
    const delivery = createSyncDeliveryScope(deliverCtx);
    // deliver 抛错 ⇒ 异常直接上抛给框架（结算语义由抛出的错误类型决定，见
    // outbound/send-failure.ts 的三态分类）⇒ **不会**走到下面的 resolve()。
    // （此前这里有一处 `if (delivery.threw) return undefined;`——不可达的死代码：
    // 置位 threw 的 catch 块末尾必定 rethrow。）
    await deliverPayloadOnce(payload, info, delivery);
    return delivery.resolve();
  };

  /** deliver 主体：与拆分前逐行等价，只有 deliverCtx 引用改走 delivery.ctx */
  const deliverPayloadOnce = async (
    payload: DeliverPayload,
    info: DeliverInfo | undefined,
    delivery: SyncDeliveryScope,
  ): Promise<void> => {
    /**
     * 「ask_user 题卡发送失败 ⇒ 纯文本兜底需要真的发出去」标志（issue #208 残余面）。
     *
     * ask_user 的问题卡走框架的 **block reply**（队列 key 'block' ⇒ deliver 的
     * `info.kind === 'block'`），而流式早退块里承接文本的分支**只认 'final'**
     * ⇒ `kind='block'` 的兜底正文没有任何承接路径，被早退整体越过 ⇒ 用户
     * 看不到问题（卡没发出、兜底也没发出）。
     *
     * 标志语义：
     * - **函数内局部**（每次 deliver 调用新建）⇒ 天然无跨调用泄漏；
     * - **只在题卡发送失败时置位** ⇒ 题卡成功的路径早退行为一字不变
     *   （守卫不能被永久旁路）；
     * - 置位后流式早退**放行**到默认路径 ⇒ 兜底正文经 `deliverReply` 发出
     *   （保留分块 / 防抖 / 媒体失败提示，不另开发送通道）。
     */
    let questionFallbackPending = false;
    try {
      const kind = (info as any)?.kind as string | undefined;
      // **本次实际投递的正文**（issue #208）：ask_user 题卡发送失败后的纯文本
      // 兜底会把它重渲成中文卡文（payload.text 随之改写）⇒ 此变量必须跟着
      // 改写同步更新，否则下游（去重集合 / 结算 content / 流式吸收）拿到的
      // 仍是框架英文原文。
      let text = payload.text?.trim() ?? '';
      const hasMedia = !!(payload.mediaUrl || payload.mediaUrls?.length);
      dlog?.debug(`deliver kind=${kind ?? 'none'} textLen=${text.length} voice=${!!payload.audioAsVoice} media=${hasMedia}`);

      /**
       * 登记「已送达（或已排期）」的正文到去重集合（issue #207）。
       *
       * 只有**确实会送达**的文本才登记：失败/没发出去的文本进了集合，后续同
       * 文本的 final 会命中去重跳过（「同文本已发过」）——但「已可见」这个前提
       * 并不成立，用户永远收不到那条回复（框架还会把它记成 delivered）。
       *
       * 证据取自本次调用的收集器：
       * - `deliveredBodyTexts`：**成功发出**的正文（辅助提示如「媒体发送失败」
       *   不在此列）；
       * - `queuedBodyTexts`：**已排期**的正文（并入防抖窗口，窗口到期才真发送）——
       *   还没发出去，但它已经在队列里，按「会送达」处理（否则同一段文字会在
       *   窗口里出现两次）；
       * - `voiceDelivered`：正文以**语音条**形态送达（不经 ctx.sendText，不进
       *   `deliveredBodyTexts`）。
       */
      const markDeliveredText = (value: string, voiceDelivered = false): void => {
        if (!value) return;
        if (delivery.deliveredBodyTexts.includes(value)) {
          deliveredTexts.add(value);
          return;
        }
        if (delivery.queuedBodyTexts.includes(value)) {
          deliveredTexts.add(value);
          return;
        }
        if (voiceDelivered) deliveredTexts.add(value);
      };

      // Progress card：正文级投递开始（final/媒体/ask_user/审批等；kind 'tool'
      // 是 verbose 工具进度通知，不算）后停止卡片发布，并等待 in-flight 的
      // 卡片发送落地再放行正文——保证卡片永不晚于答案
      if (progressPublisher && kind !== 'tool') {
        progressPublisher.stop(`deliver kind=${kind ?? 'none'}`);
        await progressPublisher.drain();
      }

      // ── 0. ask_user 按钮投递（优先于所有其他处理）──
      // 单问题单选场景：用 inline keyboard 替代纯文本
      const payloadWithChannelData = payload as DeliverPayload & { channelData?: unknown };
      if (isAskUserPayload(payloadWithChannelData as any) && text) {
        // 已取消的 turn 不发问题卡片，也不发送取消前累积的内容
        // （PR #81 评审 N2：取消后仍发排队内容/卡片，用户看到过时输出）
        if (combinedAbortSignal.aborted) {
          dlog?.info('[question] skipped: turn cancelled');
          return;
        }
        const { questionId, optionValues } = (payloadWithChannelData as any).channelData.askUser;
        // 单题卡自渲染（PR1）：从框架文本反解题目结构，渲染成与多题卡同构的
        // 中文卡片（去掉框架 3 行英文脚手架 + 按钮带 ① 序号前缀）。
        // 反解失败 ⇒ 回退到改造前的形态（框架原文 + 旧键盘），零回归。
        const singleDef = parseSingleQuestionPrompt(text, optionValues);
        const cardText = singleDef ? formatQuestionCard(singleDef, { variant: 'single' }) : text;
        const keyboard = singleDef
          ? buildQuestionOptionKeyboard(singleDef, {
              questionId,
              buildActionData: (optionIndex) => `qqbot:q:${questionId}:${optionIndex}`,
              groupId: 'question',
              idPrefix: 'q',
              visitedLabel: '已回答',
            })
          : buildQuestionKeyboard(questionId, optionValues);
        // ask_user 前先固化已累积的流式内容（评审意见 6）：stream 模式封口
        // 当前段（等待用户作答期间草稿气泡不该悬挂）；static 模式 flush 缓冲
        // （问题卡片之前的前置文本先落地）。两者均不终态化——作答后 run
        // 续跑，新一段照常另起。
        // static 的 flush 走 tolerant：前置文本发送失败**不**终态化 controller
        // ——终态化会让作答后的 partial/final 全被 isTerminal 守卫丢弃，
        // 用户看到问题卡片却看不到答案（PR #81 评审 N1）。
        if (streamingController?.isStaticSendMode) {
          // flush 是收集器看不到的委托发送：结算时刻不能断言「不可见」
          delivery.unobserved = true;
          await streamingController.flushSegment({ signal: combinedAbortSignal, tolerant: true });
        } else if (streamingController) {
          delivery.unobserved = true;
          await streamingController.closeSegment('ask_user', { signal: combinedAbortSignal });
        }
        // 前置文本发送失败 → 缓冲处于「未送达残留」状态。此时**不能**标记
        // 「内容已外部投递」：那会关掉终稿的 rescue 补发路径，作答后的
        // 答案正文将永久丢失（PR #81 复审 R1）。
        const preambleFailed = streamingController?.hasStaleBuffer === true;
        if (preambleFailed) {
          dlog?.warn('[question] ask_user preamble not delivered — keeping final rescue path open');
        }
        // 卡片发送前二次复查取消信号：flush/close 是 await 期间可能已被取消
        // （PR #81 复审 R1：取消后仍发卡片）。单问题 pending 尚未登记——
        // 登记在下方、紧贴发送前，此处早退无需清理（2026-11-05 评审 F2：
        // 此前这里有一个 no-op 的 markSingleQuestionResolved，删）
        if (combinedAbortSignal.aborted) {
          dlog?.info('[question] skipped: turn cancelled before card');
          return;
        }
        // 问题卡走**被动回复**（锚点 = 本轮 inbound 的 msg_id）：不耗每日
        // 主动预算，用户关闭「允许主动发送」时也能收到问题；锚点不可用
        // （TTL 过期 / 平台判死）时自动降级为主动发送一次。
        // 登记单问题 pending（**紧贴发送前**，避免用户秒点时查无此单；
        // 放这里而不是更早，是为了让「取消 / flush 异常」两条早退路径
        // 不留下幽灵 pending）：供 c2c 防抖旁路识别
        // 「本条文本很可能是作答」，避免答案被防抖合并改写。仅 c2c 登记
        // （群合批旁路本 PR 不动）。
        if (envelope.chatScope !== 'group') {
          registerPendingSingleQuestion(
            account.accountId,
            questionId,
            'c2c',
            peerId,
            undefined,
            envelope.messageId,
          );
        }
        try {
          const cardResult = await sendQuestionMessage({
            account,
            accountId: account.accountId,
            to: qualifiedTarget,
            text: cardText,
            keyboard: keyboard as never,
            anchorMsgId: envelope.messageId,
            log: dlog,
          });
          if (!cardResult.error) {
            outboundSendOk++;
            // 问题卡是**已成功发出的可见消息**：显式登记进收集器参与结算
            // （issue #205 审查 blocker——此前直发不经收集器，规则 6 会把
            // 「卡已发出」误判成「有意不发」，框架把 ask_user 投递结算成
            // delivered-not-visible ⇒ 工具侧 prompt delivery failed）
            delivery.recordCard(cardResult);
            // 标记流式控制器：内容已通过外部通道投递，finalize 不走 fallback
            // （前置文本没能送达时不标记——否则终稿救不回来）
            if (!preambleFailed) streamingController?.markDeliveredExternally();
            dlog?.debug(
              `[question] sent ask_user with keyboard questionId=${questionId} options=${optionValues.length} rendered=${singleDef ? 'card' : 'fallback'}`,
            );
            return;
          }
          outboundSendFail++;
          dlog?.error(`[question] question card send failed: ${cardResult.error}`);
        } catch (err) {
          outboundSendFail++;
          dlog?.error(
            `[question] question card send threw: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        // 卡片没送达 ⇒ 撤掉单问题 pending（否则该会话后续消息一直不被合并）
        //
        // ⚠️ 置位「兜底待发」标志（issue #208 残余面）：上面 try/catch 汇聚了
        // **全部单题失败路径**（`cardResult.error` 与 throw 两条）⇒ 此处置位
        // 即覆盖两者。卡成功时上方已 `return`，标志保持 false ⇒ 早退行为不变。
        questionFallbackPending = true;
        if (envelope.chatScope !== 'group') {
          markSingleQuestionResolved(questionId);
        }
        // 纯文本兜底改用**渲染后的卡片正文**（框架原文带 3 行英文脚手架），
        // 但以 keyboardAttached:false 重渲——键盘没发出去，正文不得再指引
        // 用户「点下方按钮」（2026-11-05 评审 F1）。用新对象而非原地改，
        // 避免动到框架持有的 payload。
        //
        // ⚠️ `text` 必须同步更新（issue #208）：它下游还要用于「同文本去重」
        // 与「去重集合登记」——不更新的话登记的是框架英文原文，与实际发出的
        // 中文卡文对不上（去重集合会失配）。
        if (singleDef) {
          const rendered = formatQuestionCard(singleDef, { variant: 'single', keyboardAttached: false });
          payload = { ...payload, text: rendered };
          text = rendered;
        }
        // fallback 到纯文本发送（正文用渲染后的卡片文本）
      }

      // ── 0b. ask_user 多问题投递。
      // c2c 单聊：**顺序发题**（PR2）——一次只发第 1 题，用户答完才发下一题，
      // 最后一题卡直接提交全量答案（无确认卡）；
      // 群聊：保持改造前形态（全部题卡一次发出 + 集齐后确认卡）——
      // 群里默认拿不到 ask_user 工具，多题在群里基本不会发生（issue #93
      // 第十节），不动群路径 = 零回归。
      if (isNonSingleAskUserPayload(payloadWithChannelData as any) && text) {
        if (combinedAbortSignal.aborted) {
          dlog?.info('[question] skipped: turn cancelled (multi)');
          return;
        }
        const { questionId } = (payloadWithChannelData as any).channelData.askUser;
        const questions = parseMultiQuestionPrompt(text);
        if (questions) {
          const scope = envelope.chatScope === 'group' ? 'group' as const : 'c2c' as const;
          const sequential = scope === 'c2c';
          // 先登记再发送，避免用户先点按钮时查无此单；锚点（本轮 inbound
          // 的 msg_id）一并登记——续卡 / 状态回执据此走被动回复。
          registerPendingMultiQuestion(
            account.accountId,
            questionId,
            scope,
            peerId,
            questions,
            undefined,
            envelope.messageId,
            sequential ? 'sequential' : 'legacy',
            // 框架挂起 ask_user 记录的 sessionKey——插件直提整单答案的查表键
            // （`claimPendingAgentQuestionAnswer`）。框架的 turn 就跑在这个
            // session（`routeSessionKey: route.sessionKey`）⇒ 命中同一条记录。
            route.sessionKey,
          );
          // ask_user 前先固化已累积的流式内容（同单问题分支，评审意见 6）
          // static 的 flush 走 tolerant：前置文本发送失败不终态化 controller
          // （PR #81 评审 N1）
          if (streamingController?.isStaticSendMode) {
            // flush 是收集器看不到的委托发送：结算时刻不能断言「不可见」
            delivery.unobserved = true;
            await streamingController.flushSegment({ signal: combinedAbortSignal, tolerant: true });
          } else if (streamingController) {
            delivery.unobserved = true;
            await streamingController.closeSegment('ask_user', { signal: combinedAbortSignal });
          }
          // 前置文本未送达 → 不标记「内容已外部投递」（保住终稿 rescue 路径）
          const preambleFailed = streamingController?.hasStaleBuffer === true;
          if (preambleFailed) {
            dlog?.warn('[question] ask_user preamble not delivered (multi) — keeping final rescue path open');
          }
          // 卡片发送前二次复查取消信号（await 期间可能已取消）
          if (combinedAbortSignal.aborted) {
            dlog?.info('[question] skipped: turn cancelled before cards (multi)');
            // 用户根本没看到卡片 ⇒ 退役 pending：否则他后续的普通消息会被
            // 拦截层吞成「一个他没见过的问题」的答案（评审修复）。
            retirePendingMultiQuestion(questionId);
            return;
          }
          // 纯文本兜底要补的题目区间 [from, to)：顺序发题只补「本次尝试过的
          // 那张卡」（第 1 题），群聊旧路径补「从失败那张起的后续题」。
          let undeliveredFrom = 0;
          let undeliveredTo = 0;
          try {
            if (sequential) {
              // 只发第 1 题；后续题卡由用户点选后经 interaction 回调续发
              const state = getPendingMultiQuestionState(questionId);
              if (!state) throw new Error('multi-question pending missing');
              const cardResult = await sendSequentialQuestionCard({
                state,
                index: 0,
                account,
                to: qualifiedTarget,
                log: dlog,
              });
              undeliveredFrom = 0;
              undeliveredTo = 1; // 顺序发题本轮只尝试第 1 题
              if (cardResult.error) {
                throw new Error(`question card send failed: ${cardResult.error}`);
              }
              // 已成功发出的第 1 题卡登记进收集器（同单问题卡，issue #205 审查 blocker）
              delivery.recordCard(cardResult);
              outboundSendOk++;
            } else {
              for (const [index, question] of questions.entries()) {
                const cardText = formatMultiQuestionCard(question, index, questions.length);
                const keyboard = buildMultiQuestionKeyboard(questionId, index, question);
                // 每张卡都挂**同一个显式锚点**（本轮 inbound msg_id）走被动
                // 回复；锚点不可用时逐张降级主动。
                undeliveredFrom = index; // 这张卡没发出去 ⇒ 兜底从这里开始补
                undeliveredTo = questions.length;
                const cardResult = await sendQuestionMessage({
                  account,
                  accountId: account.accountId,
                  to: qualifiedTarget,
                  text: cardText,
                  keyboard: keyboard as never,
                  anchorMsgId: envelope.messageId,
                  log: dlog,
                });
                if (cardResult.error) {
                  throw new Error(`question card send failed: ${cardResult.error}`);
                }
                // 逐卡登记（同单问题卡，issue #205 审查 blocker）
                delivery.recordCard(cardResult);
                outboundSendOk++;
              }
            }
            // 标记流式控制器：内容已通过外部通道投递，finalize 不走 fallback
            if (!preambleFailed) streamingController?.markDeliveredExternally();
            dlog?.debug(`[question] sent multi-question ask_user questionId=${questionId} questions=${questions.length} sequential=${sequential}`);
            return;
          } catch (err) {
            outboundSendFail++;
            dlog?.error(`[question] multi-question send failed: ${err instanceof Error ? err.message : String(err)}`);
            // ⚠️ 置位「兜底待发」标志（issue #208 残余面）：多题只有**这一个**
            // catch ⇒ 它同时覆盖 c2c 顺序发题的 throw（约 sendSequentialQuestionCard）
            // 与群聊旧路径的 throw（循环内 sendQuestionMessage）两条失败路径，
            // 不在多处重复置位。
            questionFallbackPending = true;
            // 首卡没送达 ⇒ 用户看不到任何题目 ⇒ 退役 pending（避免他后续的
            // 普通消息被当成「没见过的那个问题」的答案）。
            // 注意：**部分送达**（首卡成功、后续卡失败）时 pending 仍保留——
            // 用户至少看得见第一题，可以作答。
            if (outboundSendOk === 0) retirePendingMultiQuestion(questionId);
            // 已发出的卡片仍可点选；此处走纯文本兜底补全未送达部分
            //
            // ⚠️ **兜底正文必须重渲**（issue #208）：此前直接落到默认路径，
            // 发出去的是框架的**英文原文**（`Question for you:` / `Reply by
            // number or question id.`）——用户看到的是一段机器生成的英文题目
            // 列表。这里按「未送达的题目」重渲成中文卡文（无键盘引导，与
            // 单题卡兜底同构），并同步更新 `text`（下游去重/结算都用它）。
            const rendered = renderMultiQuestionFallback(questions, undeliveredFrom, undeliveredTo);
            if (rendered) {
              payload = { ...payload, text: rendered };
              text = rendered;
            }
          }
        } else {
          dlog?.debug(`[question] multi-question prompt unparseable questionId=${questionId}; plain text`);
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
            const voiceSendsBefore = delivery.mediaSends;
            try {
              await deliverReply(payload, info, delivery.ctx);
            } finally {
              // 语音条已送达 ⇒ 这段正文已以语音形态可见 ⇒ 登记去重集合
              // （issue #207 的「确实送达」口径：语音不经 ctx.sendText，不进
              //  deliveredBodyTexts，这里按媒体发送计数判定）
              const voiceDelivered = delivery.mediaSends > voiceSendsBefore;
              markDeliveredText(text, voiceDelivered);
            }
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
              const rescuePayload = filterDeliveredMedia(payload, deliveredMediaUrls);
              const rescueMediaBefore = delivery.mediaSends;
              try {
                await deliverReply(rescuePayload, info, delivery.ctx);
              } finally {
                const voiceDelivered = payload.audioAsVoice === true && delivery.mediaSends > rescueMediaBefore;
                markDeliveredText(text, voiceDelivered);
              }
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
      const filteredPayload = filterDeliveredMedia(payload, deliveredMediaUrls);
      const mediaSendsBefore = delivery.mediaSends;
      try {
        await deliverReply(filteredPayload, info, delivery.ctx);
      } finally {
        // ⚠️ 只在**确实会送达**时登记（issue #207）：失败文本进集合 ⇒ 后续同
        // 文本 final 被判「已可见」静默跳过 ⇒ 用户永远收不到那条回复。
        // 用 finally：部分投递（正文已送达、后续失败）也要登记已送达的那部分。
        const voiceDelivered = payload.audioAsVoice === true && delivery.mediaSends > mediaSendsBefore;
        markDeliveredText(text, voiceDelivered);
      }
    } catch (err) {
      deliverErrorCount++;
      dlog?.error(`deliver error: ${err instanceof Error ? err.message : String(err)}`);
      // 交给**框架**判定失败语义（issue #194）。
      //
      // 抛出的错误类型决定 core 怎么处置本次投递：
      // - `PlatformMessageNotDispatchedError`（retryable）⇒ 确定没发出去，
      //   core 保留 pending final delivery（可重试）；
      // - `PlatformMessageNotDispatchedError`（retryable:false）⇒ 平台/本地
      //   明确拒绝，终态，core 不再重试注定失败的发送；
      // - partial-delivery error ⇒ 已发出部分内容，core 记 `partial_failed`
      //   并保留已接受的消息 id；
      // - 其它错误 ⇒ 结果不明，core 记 `unknown`（不重试，避免重复投递）。
      //
      // 吞掉它 = core 只能看到「不可见」，重试与否全靠猜——这正是 durable
      // 队列会反复重试注定失败的发送（或丢掉本该重试的发送）的根因。
      //
      // 逐 payload 抛出不影响后续 payload：框架的 reply dispatcher 在
      // **每次 deliver 调用**外层都有 catch（openclaw
      // `dist/reply-dispatcher-*.mjs` 的 `deliverOnce`），失败只结算本次。
      //
      // ⚠️ 这里**不回传结算对象**（不是「undefined」）：异常直接上抛给框架，
      // 由框架按上面的错误类型结算（此前注释写的「回传 undefined、框架维持
      // delivered 记法」是过期描述——`delivery.threw` 那条分支本就不可达）。
      throw err;
    }
  };

  // Turn adoption lifecycle（群聊/私聊差异化）：
  // - 私聊：exclusive + abortSignal，新消息取消旧消息（用户可"插嘴"）
  // - 群聊：exclusive（框架 durable ingress 约定，对齐 telegram；cancel-only 是
  //   gateway chat.send 的取消身份语义，不适用于通道入站）且不传 abortSignal——
  //   新消息由框架 followup 队列排队，不打断正在处理的 turn
  const turnAbort = new AbortController();
  const admission = 'exclusive' as const;
  // 仅私聊允许插嘴取消；群聊不打断（排队由框架 followup 队列处理）
  const interruptible = !isGroup;

  // turn 入队信号：恰好一次（deferred → adopted 等多次 lane 决策不重复触发）。
  // 从 lane 决策钩子触发（见 DispatchToOpenClawOptions.onTurnSubmitted 注释），
  // 不在 inboundRun 调用时触发——那会在 turn 真正入队前放行同 key 链。
  let turnSubmittedNotified = false;
  const notifyTurnSubmitted = () => {
    if (turnSubmittedNotified) return;
    turnSubmittedNotified = true;
    opts?.onTurnSubmitted?.();
  };

  const turnAdoptionLifecycle = opts?.ingressLifecycle
    ? buildIngressBoundAdoptionLifecycle({
        ingress: opts.ingressLifecycle,
        dlog,
        isGroup,
        sessionKey: route.sessionKey,
        notifyTurnSubmitted,
      })
    : {
        admission,
        abortSignal: interruptible ? turnAbort.signal : undefined,
        onAdopted: () => {
          // routed 路径下 core 也会在 **dispatch 被跳过**（outbound echo /
          // bot-loop 保护）时回调本钩子（core 侧
          // `runDispatchLifecycle.onDispatchSkipped → onAdopted`）——
          // 两种情形的共同点是「turn 已经终局、回复车道不会再有后续」，
          // 故都放行防抖链。
          dlog?.debug(`turn in reply lane (exclusive, ${isGroup ? 'group' : 'c2c'}) sessionKey=${route.sessionKey}`);
          notifyTurnSubmitted();
        },
        onDeferred: () => {
          dlog?.debug(`turn deferred behind active turn sessionKey=${route.sessionKey}`);
          // 与 buildIngressBoundAdoptionLifecycle.onDeferred 同款隔离：框架对
          // onDeferred 不 await，回调抛出的异常会直接冒进框架的 lane 决策段
          // （PR #154 review 意见 2）。
          try {
            notifyTurnSubmitted();
          } catch (err) {
            dlog?.warn(
              `turn submitted notify failed (deferred) sessionKey=${sessionKeyDigest(route.sessionKey)}: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        },
        onAbandoned: () => {
          if (interruptible) {
            dlog?.info(`turn abandoned (superseded) — aborting sessionKey=${sessionKeyDigest(route.sessionKey)}`);
            turnAbort.abort();
          } else {
            dlog?.info(`group turn abandoned without owning reply lane sessionKey=${sessionKeyDigest(route.sessionKey)}`);
          }
          // 防御路径：未经采纳/排队即被弃的 turn，链同样该放行
          notifyTurnSubmitted();
        },
      };
  const combinedAbortSignal = interruptible
    ? combineAbortSignals(ctx.signal, turnAbort.signal)
    : ctx.signal;

  // ── Progress Card（进度卡片）──
  // agent 更新 progress_card 时把 checklist 快照作为独立 QQ 消息发送
  // （QQ 无消息编辑 API，做不到 telegram 的单条 draft 反复编辑）。
  // 启用条件：总开关 + scope 匹配（默认仅 c2c）+ 非 room_event（room_event
  // 群框架本就不转发 plan 回调，这里是双保险）。卡片**先走被动回复**
  // （passiveOnly）；反应式配额下无本地次数门。锚点无存活 / 平台判死
  // （40034005·40034128）⇒ 卡片按「前置消息」降级为主动发送（烧每日
  // 1000 条主动预算，用户仍能看到进度），由发布器请求 allowActiveFallback。
  const progressCardConfig = resolveProgressCardConfig(account);
  const progressCardScopeMatch = envelope.chatScope === 'group'
    ? progressCardConfig.scope === 'group' || progressCardConfig.scope === 'both'
    : progressCardConfig.scope === 'c2c' || progressCardConfig.scope === 'both';
  const progressPublisher = progressCardConfig.enabled && progressCardScopeMatch && inboundEventKind !== 'room_event'
    ? new ProgressCardPublisher({
        config: progressCardConfig,
        sendCard: (text, opts) => sendText({
          to: qualifiedTarget,
          text,
          accountId: account.accountId,
          // 主动降级 ⇒ 不挂锚点、不走 passiveOnly ⇒ 网关走主动通道并计入
          // 每日主动预算；否则挂 turn 源消息锚点走被动回复。
          replyToId: opts?.allowActiveFallback ? undefined : envelope.messageId,
          account,
          passiveOnly: !opts?.allowActiveFallback,
        }),
        signal: combinedAbortSignal,
        log: log?.child('progress-card'),
      })
    : null;

  let dispatchError: unknown;
  const hadDispatchError = () => dispatchError !== undefined;

  try {
    // channelIngress evidence 结果在此取用（入口只启动 promise，见上不变量）。
    // ctxPayload 也在 try 内构建。
    const channelIngress = await evidencePromise;
    const ctxPayload = buildCtxPayload({
      assembled,
      envelope,
      route: { ...route, accountId: routeAccountId },
      msg,
      ctx,
      adapters,
      channelIngress,
      inboundEventKind,
    });
    // room_event 分类标记：框架据此压制自动回复投递 / typing / steer
    // （对齐 telegram 的 ctxPayload.InboundEventKind 约定）
    ctxPayload.InboundEventKind = inboundEventKind;

    await adapters.inboundRun!({
      channel: 'qqbot',
      // 归一 accountId：inboundRun / resolveTurn 与 ctxPayload / evidence 同源
      // （评审：route 缺 accountId 时 core 会拿到 undefined 的账号归属）
      accountId: routeAccountId,
      raw: envelope,
      adapter: {
        ingest: (raw: any) => ({
          id: envelope.messageId,
          rawText: assembled.rawBody,
          textForAgent: assembled.agentBody,
          textForCommands: assembled.rawBody,
          raw,
        }),
        resolveTurn: (_input: unknown, _eventClass: unknown, _preflight: unknown) => ({
          channel: 'qqbot',
          accountId: routeAccountId,
          cfg,
          // routed 路径（issue #196）：core 见到 `route` 且结果里**没有**
          // `runDispatch` ⇒ 走 dispatchRoutedChannelTurn（mode='routed-delivery'）
          // ——core 独占 message_sending（hook 可取消整条 payload）、durable
          // 分支与 delivery custody；插件只负责「把一条 payload 发出去」。
          //
          // `route.sessionKey` / `route.agentId` 同时决定 core 侧的
          // routeSessionKey 与 storePath（core 用与插件同一套
          // resolveSessionStorePathCore 口径算）⇒ agentId 必须与插件自己
          // 算 storePath 时用的是同一个值（见上方 agentId 归一）。
          route: { agentId, sessionKey: route.sessionKey },
          ctxPayload,
          record: {
            onRecordError: (err: unknown) => {
              dlog?.error(`Session record error: ${err}`);
            },
          },
          delivery: {
            // core 在每次 deliver 调用前跑 message_sending hook；命中取消时
            // 整条 payload 被抑制（`suppression: cancelled_by_message_sending_hook`），
            // 插件的 deliver 不会被调用——插件**不要**自己再实现一遍该 hook。
            deliver: deliverHandler,
            onError: (err: unknown) => {
              dlog?.error(`delivery error: ${err instanceof Error ? err.message : String(err)}`);
            },
          },
          replyOptions: {
        abortSignal: combinedAbortSignal,
        runId: envelope.messageId,
        turnAdoptionLifecycle,
        ...(queueModeOverride ? { queueModeOverride } : {}),
        // 可见回复模式（对齐框架 source-reply-delivery-mode 的裁决）：
        // - room_event turn → 严格投递（message_tool_only）：最终文本不投递，
        //   发言必须走 message 工具
        // - user_request turn → 按 messages.groupChat.visibleReplies 走
        //   （默认 automatic = 现状：最终文本自动投递）
        // 传 undefined 时框架会按自己的配置裁决，这里显式传是为了让
        // "房间静默"这件事在插件侧可断言、可观测。
        ...(turnVisibleReplies === 'message_tool'
          ? { sourceReplyDeliveryMode: 'message_tool_only' as const }
          : {}),
        ...(streamingController?.isStaticSendMode
          ? {
              // 对齐 telegram 模式一：显式关掉 SDK block streaming，绕开 coalescer
              // （minChars=800/idleMs=1000 的 buffer 会造成文本延迟）。
              // 文本由 onPartialReply 累积，边界由 onToolStart 自己监听 flush。
              disableBlockStreaming: true,
              // 让 onToolStart 在 verbose 关闭时也能触发
              // （默认受 requiresToolSummaryVisibility 门控，verbose off 时不触发）
              allowToolLifecycleWhenProgressHidden: true,
              // 工具【开始执行前】触发：把已累积的上一段文本立即发出
              // （不等工具执行完，对齐 telegram prepareAnswerLaneForToolProgress）。
              // 已取消的 turn（评审意见 3）：中止信号已置位时不再承接/发送。
              onToolStart: async () => {
                if (combinedAbortSignal.aborted) return;
                await streamingController.flushSegment({ signal: combinedAbortSignal });
              },
            }
          : {}),
        ...(streamingController
          ? {
              onPartialReply: async (p: { text?: string }) => {
                if (p.text && !combinedAbortSignal.aborted) {
                  // signal 传入：回调入队后、执行前仍可能中止（TOCTOU），
                  // controller 内在实际执行时复查（PR #81 评审 N2）
                  await streamingController.onPartialReply(p.text, { signal: combinedAbortSignal });
                }
              },
              // 兜底：block 信号未覆盖的边界（如部分 provider 不发 text_end）
              // 仍由 onAssistantMessageStart 触发分段。
              // static 模式 = 固化上一段；stream 模式 = 封口上一段
              // （整段保留、拼进同一条消息），两种模式都不再靠长度
              // 启发式猜边界（issue #67）。已取消的 turn 同样不承接（评审意见 3）。
              onAssistantMessageStart: streamingController.isStaticSendMode
                ? async () => {
                    if (combinedAbortSignal.aborted) return;
                    await streamingController.flushSegment({ signal: combinedAbortSignal });
                  }
                : async () => {
                    if (combinedAbortSignal.aborted) return;
                    await streamingController.beginSegment({ signal: combinedAbortSignal });
                  },
            }
          : {}),
        ...(progressPublisher
          ? {
              // progress_card 卡片快照：每次步骤更新发一条独立消息
              // （渲染/节流/配额语义见 progress-card-publisher.ts 头注释）
              onPlanUpdate: async (p: {
                phase?: string;
                title?: string;
                explanation?: string;
                // 契约字段：note 形态（markdown-only）投影的 "plain"
                // 标记——与 PlanUpdatePayload 保持一致，将来重构做字段
                // 挑选时不静默丢字段（评审 #87-F3）
                explanationFormat?: string;
                source?: string;
                steps?: Array<{ step?: unknown; status?: unknown }>;
              }) => {
                await progressPublisher.onPlanUpdate(p);
              },
              // 解锁 verbose 关闭时的 plan 回调转发（quiet channel-owned
              // progress 标志）。该标志本身不抑制任何框架行为——插件
              // 未注册 onApprovalEvent/onPatchSummary，解锁对其是 no-op；
              // 抑制框架默认计划状态消息的是另一个标志（刻意不传，
              // verbose 用户的工具进度状态消息现状保持不变）。
              suppressDefaultToolProgressMessages: true,
            }
          : {}),
          },
        }),
      },
    });
  } catch (err) {
    dispatchError = err;
    dlog?.error(`dispatch failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  dlog?.debug(`dispatch completed sessionKey=${route.sessionKey}`);

  // 群消息回复后处理历史缓存：
  // - clear（默认）：整清，下次 @ 时组包"自上次回复以来"的窗口
  // - rolling：裁剪到最后一条 bot 出站之后（bot 发言也计入历史，
  //   AI 下次可看到自己上次说到哪；对齐 telegram selectAfterLastSelf）
  if (envelope.chatScope === 'group' && envelope.groupId) {
    // 复用上文 groupCfg：单次 dispatch 内群配置只解析一次（#147 B5）
    if (groupCfg?.historyMode === 'rolling') {
      const kept = trimGroupHistoryAfterLastBot(account.accountId, envelope.groupId, groupCfg.historyLimit);
      dlog?.debug(`[history] rolling trim group=${envelope.groupId} kept=${kept}`);
    } else {
      clearGroupHistory(account.accountId, envelope.groupId);
    }
  } else if (envelope.chatScope === 'group') {
    clearGroupHistory(account.accountId, envelope.senderId);
  }

  // Progress card：dispatch 收尾，停止发布（无定时器，纯状态关闭）
  progressPublisher?.dispose();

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

  // 失败兜底（对齐 telegram）：dispatch 抛错、deliver 抛错或底层发送失败，
  // 且用户未收到任何可见回复时，发送兜底消息而非静默失败。
  //
  // room_event turn 例外：被动房间事件的语义是"AI 只在被叫醒时说话"，
  // 错误兜底属于系统噪声——群里每条消息都跑一次 turn，provider 抖动会刷屏。
  // 该场景只记日志（下方 warn/error 已覆盖），房间保持安静。
  // 注意：room_event 群里**被 @ 的那条**是 user_request turn，仍会发兜底。
  if (
    (hadDispatchError() || deliverErrorCount > 0 || outboundSendFail > 0)
    && !turnAbort.signal.aborted
    && !streamingCancelled
    && inboundEventKind !== 'room_event'
  ) {
    const streamedVisible = !!streamingController
      && streamingController.currentPhase !== 'failed'
      && (streamingController.currentPhase === 'done' || streamingController.hasSentChunks);
    const deliveredVisible =
      streamedVisible || outboundSendOk > 0 || deliveredMediaUrls.size > 0;
    if (!deliveredVisible) {
      dlog?.warn(
        `sending failure fallback (deliverErrors=${deliverErrorCount} sendFails=${outboundSendFail} dispatchError=${hadDispatchError()}) to ${shortTarget(qualifiedTarget)}`,
      );
      try {
        const result = await sendText({
          to: qualifiedTarget,
          text: FAILURE_FALLBACK_TEXT,
          accountId: account.accountId,
          replyToId: envelope.messageId,
          account,
        });
        if (result.error) {
          dlog?.error(`failure fallback sendText failed: ${result.error}`);
        }
      } catch (err) {
        dlog?.error(`failure fallback failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // 保持原有错误传播语义：错误上报给 event-handlers 记录日志
  if (hadDispatchError()) {
    throw dispatchError;
  }
}

function createStreamingController(
  envelope: ReturnType<typeof buildEnvelope>,
  account: ResolvedQQBotAccount,
  log?: PluginLogger,
): StreamingController | null {
  const gw = getGateway(account.accountId);
  if (!gw) {
    log?.error(`cannot enable streaming — gateway not running`);
    return null;
  }

  // sendMode: 默认 'stream'（QQ 流式打印机），可选 'static'（普通 sendText 收尾）
  const streamingCfg = account.config?.streaming as
    | { sendMode?: 'stream' | 'static' }
    | undefined;
  const sendMode = streamingCfg?.sendMode === 'static' ? 'static' : 'stream';

  // 普通消息通道（sendText）：
  // - static 模式：finalize 收尾时用一条普通 sendText 发完整文本（主通道）；
  // - stream 模式：仅兜底补发通道——终稿与已流出内容无关且本段从未流出时，
  //   整段补发（否则那段正文会静默丢失，issue #67）。
  // 失败必须抛错——controller 的 completeSession/flushSegment 靠异常把
  // 终态转为 failed（吞错会让它把失败的正文记为已投递，进而照常补发
  // footer，用户只见 footer 不见正文）
  const sendStatic = async (fullText: string) => {
    const result = await sendText({
      to: envelope.senderId,
      text: fullText,
      accountId: account.accountId,
      replyToId: envelope.messageId,
      account,
    });
    if (result.error) {
      throw new Error(`static sendText failed: ${result.error}`);
    }
  };

  return new StreamingController({
    gateway: gw,
    target: {
      scope: 'c2c',
      targetId: envelope.senderId,
      msgId: envelope.messageId,
    },
    accountId: account.accountId,
    replyToId: envelope.messageId,
    log,
    sendMode,
    sendStatic,
  });
}

// ── 辅助函数 ──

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
type DeliveryResult = {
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
interface SyncDeliveryScope {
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
 * 多题卡的**纯文本兜底正文**（issue #208）。
 *
 * 题卡发送失败后走纯文本兜底时，正文必须**重渲**成中文卡文：框架的 ask_user
 * 多题投递文本是英文原文（`Question for you:` / `Reply by number or question
 * id.`）——直接发出去，用户看到的是一段机器生成的英文题目列表。
 *
 * 与单题卡兜底同构：以 `keyboardAttached: false` 重渲（键盘没发出去，正文不得
 * 再指引用户「点下方按钮」）；只补**未送达**的题目（`from` 之后的），此前已经
 * 发出去的卡片仍可点选，不必重复。
 */
function renderMultiQuestionFallback(
  questions: readonly QuestionDef[],
  from: number,
  to: number,
): string {
  const start = Math.max(0, from);
  const end = Math.min(questions.length, Math.max(start, to));
  const remaining = questions.slice(start, end);
  if (remaining.length === 0) return '';
  return remaining
    .map((question, i) =>
      formatQuestionCard(question, {
        variant: 'multi',
        index: start + i,
        total: questions.length,
        keyboardAttached: false,
      }),
    )
    .join('\n\n');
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
function createSyncDeliveryScope(base: DeliverContext): SyncDeliveryScope {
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

/**
 * 提取 payload 中的媒体 URL 并逐个发送（去重），返回发送失败数。
 *
 * 媒体集合口径与默认路径（deliver-pipeline 的 resolveMediaUrls）**完全一致**：
 * mediaUrls → mediaUrl → attachments[].url/path，列表内去重——流式早退路径
 * 与默认路径必须对同一 payload 解析出同一组媒体，否则会出现「一边发一边丢」
 * 或「重复发送」（PR #81 评审 N4：attachments 被丢弃 / N7：重复 URL 重复发送）。
 *
 * 发送失败时给用户一条可见提示（与默认路径 sendMediaUrls 同口径，评审 N5）：
 * 流式早退路径绕过了 deliverReply，失败若只记日志，附件静默丢失、用户毫无察觉。
 */
async function forwardMediaUrls(
  payload: DeliverPayload,
  ctx: DeliverContext,
  delivered: Set<string>,
  log?: PluginLogger,
  signal?: AbortSignal,
): Promise<number> {
  const urls = resolveMediaUrls(payload);
  const newUrls = urls.filter((u) => !delivered.has(u));
  let failures = 0;
  for (const url of newUrls) {
    // 逐条复查取消信号：媒体转发是逐个 await 的长过程，取消后不应继续发
    // （PR #81 复审 R1：取消后仍收到媒体）
    if (signal?.aborted) {
      log?.info('media forward skipped: turn cancelled');
      break;
    }
    try {
      const result = await sendMedia({
        to: ctx.qualifiedTarget,
        source: url,
        text: '',
        replyToId: ctx.replyToId,
        accountId: ctx.accountId,
        log: ctx.log,
        agentId: ctx.agentId,
      });
      // 直接调模块级 sendMedia 的发送不经 ctx.sendMedia，收集器看不到——
      // 经钩子登记（成功与失败都报），供 deliver 回传结算（不改任何计数）
      ctx.onSendResult?.(result);
      if (result.error) {
        // 发送失败【不】标记已投递：sendMedia 失败时返回 {error} 而非抛错
        // （media-send 各失败路径均不 throw），无条件 add 会让
        // filterDeliveredMedia 把该 URL 从默认路径剥掉——重试与 deliverReply
        // 的「媒体发送失败」提示双双失效，媒体静默丢失（PR #81 评审 M1）
        failures++;
        log?.error(`media forward failed: ${result.error}`);
        continue;
      }
      delivered.add(url);
    } catch (err) {
      failures++;
      // sendMedia 抛错（拒绝而非 {error}）：同样登记为失败结果，供 deliver 回传结算
      ctx.onSendResult?.({ error: err instanceof Error ? err.message : String(err) });
      log?.error(`media forward failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (failures > 0) {
    const notice = formatMediaFailureNotice(failures, urls.length);
    try {
      // auxiliary：辅助提示参与发送结算，但不冒充正文 content
      // （审查复核 K/L/S2：tool / block / 流式早退三条路径的回告此前漏标）
      const result = await ctx.sendText(ctx.qualifiedTarget, notice, { auxiliary: true });
      if (result.error) {
        log?.error(`media failure notice send failed: ${result.error}`);
      }
    } catch (err) {
      log?.error(`media failure notice failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return failures;
}

/** 过滤已发送的媒体 URL */
function filterDeliveredMedia(
  payload: DeliverPayload,
  delivered: Set<string>,
): DeliverPayload {
  if (delivered.size === 0) return payload;
  const attachments = (payload as any).attachments as Array<{ path?: string; url?: string }> | undefined;
  return {
    ...payload,
    mediaUrl: payload.mediaUrl && !delivered.has(payload.mediaUrl) ? payload.mediaUrl : undefined,
    mediaUrls: payload.mediaUrls?.filter((u) => !delivered.has(u)),
    // attachments 同样可能被流式早退路径转发过（resolveMediaUrls 的第三档来源）
    // ——不过滤会在补发路径重复发送同一附件（PR #81 评审 N4）
    ...(attachments
      ? {
          attachments: attachments.filter((a) => {
            const key = a?.url ?? a?.path;
            return !(typeof key === 'string' && delivered.has(key));
          }),
        }
      : {}),
  };
}
