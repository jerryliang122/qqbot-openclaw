import { dispatchAfterReset, managePrivateSessions, resolvePrivateRoute } from '../features/session-switching.js';
import { resolveReplyMode } from '../reply-mode.js';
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
import { groupAuthor, roomInstruction } from '../features/room-moderation.js';
import type { MiddlewareContext, QQBotInboundMessage } from '@tencent-connect/qqbot-nodejs';
import type { PluginRuntime } from 'openclaw/plugin-sdk';
import { bindIngressLifecycleToReplyOptions } from 'openclaw/plugin-sdk/channel-outbound';
import type { ResolvedQQBotAccount } from '../types.js';
import type { PluginLogger } from '../utils/plugin-logger.js';
import { buildEnvelope } from './envelope-builder.js';
import { assembleBody, buildCommandScope, type AssembledBody } from './body-assembler.js';
import { createReplyDelivery } from './reply-delivery.js';
import { sendText, getGateway } from '../outbound/outbound-service.js';
import { cachedGroupName } from '../features/group-name-cache.js';
import { buildCtxPayload } from './ctx-builder.js';
import { resolveIngressEvidence, resolveAccessPolicyInput } from './ingress-evidence.js';
import { StreamingController, shouldUseStreaming, streamingReplyOptions } from '../outbound/streaming-controller.js';
import { ProgressCardPublisher } from '../outbound/progress-card-publisher.js';
import { getAdapters, type RuntimeAdapters } from '../adapter/resolve.js';
import { consumeGroupHistory, trimGroupHistoryAfterLastBot } from '../features/history-store.js';
import { shortId, sessionKeyDigest, shortTarget } from '../utils/redaction.js';
import { sharedState } from '../utils/shared-state.js';
import {
  markSingleQuestionResolved,
  findPendingSingleQuestionByConversation,
} from '../features/question-helpers.js';
import { resolveGroupConfigFromAccount, resolveMentionPatterns, resolveProgressCardConfig } from '../config.js';
import { detectEventMention, matchesNamePattern } from '../utils/mention.js';
import {
  evaluateInboundCommandIntake,
  resolveCommandAuthorizationAsync,
  type CommandTextSource,
} from '../features/command-intake.js';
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
    // 没有预解析到 agent 的已放行闲聊也必须保持为房间事件，不能变成普通请求。
    (stored.agentId === params.agentId || (stored.source === 'auto' && stored.effectiveMode === 'room_event')) &&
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
 * 读**渠道准入事实**——由 `middleware/access-control.ts` 写入 `ctx.state`。
 *
 * ⚠️ 不得在 dispatch 里凭空构造 `admitted: true`：群准入是**群粒度**
 * （群 openid 白名单），把它当成「发送者已获准执行命令」会让群内任意成员
 * 拿到命令授权（issue #263 任务 A 的 P0）。
 *
 * 缺省（中间件没写过）⇒ **fail-closed**（按未准入处理）。
 */
export function readChannelAdmission(ctx: MiddlewareContext): { admitted: boolean; reason?: string } {
  const stored = (ctx.state as { channelAdmission?: { admitted?: unknown; reason?: unknown } } | undefined)
    ?.channelAdmission;
  if (!stored || typeof stored !== 'object') {
    return { admitted: false, reason: 'admission-unknown' };
  }
  return {
    admitted: stored.admitted === true,
    ...(typeof stored.reason === 'string' ? { reason: stored.reason } : {}),
  };
}

/**
 * 单题 ask_user 答案的命令判定来源（issue #263 第三轮 P2，防误取消）。
 *
 * pending 单题在场 ⇒ 这条 c2c 文本就是它的作答（框架认领通道）：**非命令候选**
 * 的答案判定记 `interaction-answer`（对齐顺序题 `inbound-debounce.ts` 的
 * `planSequentialTextCapture`）——答案里的 `stop` / `abort` 不是用户在下令，
 * 不得产生可信中断意图。**命令候选仍是命令**（对齐顺序题的逃生通道：答题
 * 期间 `/new` 照常可用）；群聊不受单题机制影响。
 */
export function resolveCommandIntakeSource(params: {
  chatScope: string;
  hasPendingSingleQuestion: boolean;
  isCommandCandidate: boolean;
}): CommandTextSource {
  return params.chatScope !== 'group'
    && params.hasPendingSingleQuestion
    && !params.isCommandCandidate
    ? 'interaction-answer'
    : 'current-text';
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
  const run = () => dispatchPrepared(ctx, msg, account, runtime, log, opts);
  if (!account.config.sessionSwitching?.enabled || msg.kind !== 'c2c') return run();
  const assembled = (ctx.state as Record<string, unknown>).assembledBody as AssembledBody | undefined;
  const decision = assembled?.commandDecision ?? evaluateInboundCommandIntake({
    ctx, msg, source: 'current-text', scope: buildCommandScope(ctx, msg, account),
  });
  if (decision.abortIntent.requested) return run();
  return dispatchAfterReset(account, msg.senderId, decision.commandBody, run);
}

async function dispatchPrepared(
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
    dlog?.error(`runtime adapter inboundRun/inbound.dispatch not available (openclaw=${adapters.version}, requires >=2026.12.22)`);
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
  // 提到命令判定之前：单题 pending 查表与命令判定的来源分类都要用。
  const peerId = resolveDispatchPeerId(envelope.chatScope, envelope.groupId, envelope.senderId);

  // ── 单题 ask_user 答案的来源标注（issue #263 第三轮 P2，防误取消）──
  // pending 单题在场 ⇒ 这条 c2c 文本就是它的作答（框架认领通道）：非命令候选
  // 的答案判定必须记 `interaction-answer`（对齐顺序题 inbound-debounce 的
  // planSequentialTextCapture）——答案里的 "stop" 不是用户在下令，不得产生
  // 可信中断意图（否则 B 会把答题当成中断请求误取消 pending 行）。
  const pendingSingleQuestion = envelope.chatScope !== 'group'
    ? findPendingSingleQuestionByConversation(account.accountId, 'c2c', peerId)
    : undefined;

  // ── 命令判定（统一契约，issue #263 任务 A）──
  // 同步判定只做一次（body 装配时产出），dispatch 直接消费：
  // - `candidate` + 规范化 `commandBody`（命令候选）；
  // - `abortIntent`（SDK `isAbortRequestText` 判定的中断意图）；
  // - `scope` / `order`（取消范围与到达序）。
  // 来源按 resolveCommandIntakeSource 分类（单题答案 ⇒ interaction-answer）：
  // 对 body 装配已产出的结论同样生效（装配阶段来源恒为 current-text）。
  const candidateProbe = assembled.commandDecision ?? evaluateInboundCommandIntake({
    ctx,
    msg,
    source: 'current-text',
    scope: buildCommandScope(ctx, msg, account),
  });
  const intakeSource = resolveCommandIntakeSource({
    chatScope: envelope.chatScope,
    hasPendingSingleQuestion: pendingSingleQuestion !== undefined,
    isCommandCandidate: candidateProbe.candidate,
  });
  const commandDecision = intakeSource === candidateProbe.source
    ? candidateProbe
    : evaluateInboundCommandIntake({
        ctx,
        msg,
        source: intakeSource,
        scope: buildCommandScope(ctx, msg, account),
      });

  // ── commands.text=false：框架自己会处理，插件**不得**丢弃 ──
  //
  // 官方语义（openclaw 2026.12.10 `docs/tools/slash-commands.md` + 源码
  // `commands-text-routing`）：`commands.text` 只在**有 nativeCommands 能力**
  // 的 surface 上生效；「On surfaces without native commands … text commands
  // work even when set to `false`」。QQBot **未声明 nativeCommands** ⇒
  // `commands.text=false` 时框架**照常**解析 `/...`。
  //
  // ⇒ 插件不得因为 `commands.text=false` 就丢弃 `/` 开头消息（那会吞掉
  // 用户真正要执行的命令）。已知命令 / 未知命令 / 文件路径一律交由框架按
  // 自身规则解析；框架的拒绝或静默行为原样保留，插件不追加固定提示。

  // 单问题 pending 清理（PR1）：c2c 会话里，用户看到问题卡后的**第一条**
  // 入站消息就是它的作答（或放弃）⇒ 此刻起该会话恢复防抖合并。
  //
  // 注意不会误清「发卡那一轮」：那条 pending 是在该轮的 deliver 回调里
  // 才登记的，晚于 dispatch 起点（上方查表同理）。
  if (pendingSingleQuestion) {
    markSingleQuestionResolved(pendingSingleQuestion.questionId);
  }

  const baseRoute = adapters.resolveAgentRoute?.({
    cfg,
    channel: 'qqbot',
    accountId: account.accountId,
    peer: {
      kind: envelope.chatScope === 'group' ? 'group' : 'direct',
      id: peerId,
    },
  }) ?? buildFallbackRoute(adapters, cfg, account.accountId, isGroup, peerId);

  const routeAccountId = baseRoute.accountId ?? account.accountId;
  const checkAuthorization = () => {
    // ── 命令授权（统一契约；异步结算，异常 fail-closed）──
    //
    // 授权**不是**斜杠前缀给的：`commandAuthorized` 入参是**渠道准入**结论
    // ——读自中间件写入的 `ctx.state.channelAdmission`（access-control：配对 /
    // 群权限 / allowFrom），**可能未放行**（state 缺失 ⇒ admission-unknown ⇒
    // 按未放行裁决）。到达 dispatch 只说明消息进入了派发链，**不等于**
    // 准入已放行；真正的"能不能执行命令"由 SDK 的
    // `resolveCommandAuthorizationAsync` 裁决（`commands.ownerAllowFrom` /
    // `commands.allowFrom` 等）。
    return resolveCommandAuthorizationAsync({
      ctx: {
        Provider: 'qqbot',
        Surface: 'qqbot',
        From: envelope.targetId,
        To: envelope.targetId,
        AccountId: routeAccountId,
        SenderId: envelope.senderId,
        ChatType: isGroup ? 'group' : 'direct',
      },
      cfg,
      decision: commandDecision,
      // 准入事实**来自中间件**（`ctx.state.channelAdmission`）——不得在这里
      // 凭空构造 `admitted: true`：群准入是**群粒度**（群 openid 白名单），
      // 与「群成员能否执行命令」无关（issue #263 任务 A 的 P0）。
      channelAdmission: readChannelAdmission(ctx),
    });
  };
  let authorization: ReturnType<typeof checkAuthorization> | undefined;
  const authorize = () => authorization ??= checkAuthorization();
  const switching = !isGroup && account.config.sessionSwitching?.enabled === true;
  const command = commandDecision.commandBody;
  if (switching && msg.kind === 'c2c' && commandDecision.trust.trusted && commandDecision.candidate &&
      command && /^\/(?:sessions|switch)(?:\s|$)/i.test(command)) {
    const reply = await managePrivateSessions(account, cfg, baseRoute, peerId, command,
      async () => (await authorize()).commandAuthorization.frameworkAuthorized
    ).catch(() => ({ text: '会话操作未确认，请发送 /sessions 查看当前会话。' }));
    if (!getGateway(account.accountId)) throw new Error('QQBot session gateway unavailable');
    const sent = await sendText({ ...reply, account, accountId: account.accountId,
      to: envelope.senderId, replyToId: envelope.messageId, passiveOnly: true });
    if (sent.error) throw new Error('QQBot session reply failed: ' + sent.error);
    return;
  }
  const route = switching ? await resolvePrivateRoute(account, cfg, baseRoute, peerId,
    commandDecision.trust.trusted && commandDecision.candidate && /^\/new(?:\s|$)/i.test(commandDecision.commandBody ?? '')
      ? {
          messageId: envelope.messageId,
          target: envelope.targetId,
          authorized: async () => (await authorize()).commandAuthorization.frameworkAuthorized,
        }
      : undefined,
  ) : baseRoute;
  if (!route) return; // replayed /new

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
    commandBody: commandDecision.commandBody,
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
  } else if (isGroup && roomEventPolicy.effectiveMode === 'room_event' && !commandDecision.candidate) {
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

  const mode = resolveReplyMode(account.config);
  const nativeProgress = !isGroup && mode === 'progress';
  const commentaryEnabled = nativeProgress && turnVisibleReplies !== 'message_tool';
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

  const replies = createReplyDelivery({
    account, qualifiedTarget, replyToId: envelope.messageId, isGroup, peerId,
    agentId: route.agentId, sessionKey: route.sessionKey, cfg, ttsRuntime,
    streamingController, combinedAbortSignal, progressPublisher, commentaryEnabled,
    dlog, mediaLog: log?.child('deliver'),
  });

  let dispatchError: unknown;
  const hadDispatchError = () => dispatchError !== undefined;

  try {
    // channelIngress evidence 结果在此取用（入口只启动 promise，见上不变量）。
    // ctxPayload 也在 try 内构建。
    const channelIngress = await evidencePromise;

    const commandAuthorization = await authorize();

    // 合批不继承载体的角色。Room 仅信任当前发言的 QQ 角色。
    const { memberRole: role, senderIsBot } = groupAuthor(msg);
    const roomEvent = inboundEventKind === 'room_event';
    const instruction = roomEvent && role && !stashedParticipants && !senderIsBot
      ? roomInstruction(role, msg.senderId) : undefined;
    const ctxPayload = buildCtxPayload({
      groupName: groupCfg && envelope.groupId
        ? groupCfg.name.trim() || cachedGroupName(account, envelope.groupId)
        : undefined,
      assembled,
      envelope: instruction ? { ...envelope, systemPrompt: [envelope.systemPrompt, groupCfg?.prompt, instruction].filter(Boolean).join('\n') } : envelope,
      route: { ...route, accountId: routeAccountId },
      msg,
      ctx,
      adapters,
      channelIngress,
      inboundEventKind,
      commandAuthorization,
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
        // rawText / textForCommands 用**规范化**正文（与 ctxPayload.CommandBody
        // 同一份）：核心必须按插件的结论解析命令，不能再拿平台原文二次探测
        // （对齐 Telegram 参考实现传 `ctxPayload.CommandBody`）。
        rawText: assembled.commandText ?? assembled.rawBody,
        textForAgent: assembled.agentBody,
        textForCommands: assembled.commandText ?? assembled.rawBody,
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
          deliver: replies.deliver,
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
      ...(!isGroup && (nativeProgress || mode === 'final')
        ? { disableBlockStreaming: true, commentaryPayloadsEnabled: commentaryEnabled }
        : streamingReplyOptions(streamingController, combinedAbortSignal)),
      ...(commentaryEnabled ? {
        progressPreambleEnabled: true,
        suppressDefaultToolProgressMessages: true,
        preserveProgressCallbackStartOrder: true,
        onItemEvent: replies.onItemEvent,
      } : {}),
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
  // - clear（默认）：仅消费至当前消息，下次 @ 时组包"自上次回复以来"的窗口
  // - rolling：裁剪到最后一条 bot 出站之后（bot 发言也计入历史，
  //   AI 下次可看到自己上次说到哪；对齐 telegram selectAfterLastSelf）
  if (groupCfg && envelope.groupId) {
    // 复用上文 groupCfg：单次 dispatch 内群配置只解析一次（#147 B5）
    if (groupCfg.historyMode === 'rolling') {
      const kept = trimGroupHistoryAfterLastBot(account.accountId, envelope.groupId, groupCfg.historyLimit);
      dlog?.debug(`[history] rolling trim group=${envelope.groupId} kept=${kept}`);
    } else {
      consumeGroupHistory(account.accountId, envelope.groupId, envelope.messageId, groupCfg.historyLimit);
    }
  }

  // Progress card：dispatch 收尾，停止发布（无定时器，纯状态关闭）
  progressPublisher?.dispose();

  const { deliverErrorCount, outboundSendFail, deliveredVisible, streamingCancelled } = await replies.finish();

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

  // 流式末段没有任何增量时，补发独立终稿。发送失败必须抛给控制器。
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
    sendStatic,
  });
}
