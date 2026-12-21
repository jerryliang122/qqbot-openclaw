/**
 * 持久化入站队列（群聊）：per-account 的 queue + drain 单例。
 *
 * ## 为什么要有这层
 *
 * 改造前的群聊入站是**纯内存**的插件侧合批：
 * - 进程重启 → 攒到一半的批次直接蒸发；
 * - 忙闲判定挂在 dispatch promise 生命周期上，框架把 turn **defer**
 *   （仅入队）时 promise 就 resolve → busy 提前归零 → 合批散架；
 * - 框架 followup 队列 `cap` 溢出时**丢弃最老的消息**。
 *
 * 改造后群消息**先落盘再处理**：SQLite 队列 + 租约（claim/complete/
 * release/fail）+ 本地到达时刻（排序权威）+ 持久化幂等守卫。
 *
 * ## 与 openclaw 的关系
 *
 * 用的是框架已有的通道入站抽象（`runtime.state.openChannelIngressQueue`
 * / `openChannelIngressDrain`），**不是**自造一套：
 * - 队列 kernel（claim/complete/release/fail/resubmit/prune）在 core，
 *   租约与 stale claim 回收由 core 负责；
 * - drain 负责 lane 串行、deferred 持有、stall watchdog、失败重试。
 *
 * ⚠️ 这些 API 在部分 loader 路径下是 `unavailable(...)` stub（typeof 是
 * function、调用才抛）⇒ 在 `getIngressAccount` 里按抛错形态归类为**永久**
 * 能力缺失（见 `isUnavailableStubError`，#151 review）；#153 起不可用统一直发
 * 交框架队列，不再回落内存合批。
 *
 * ## 降级与恢复（issue #144）
 *
 * 「不可用」分两类，**语义不同**：
 * - **能力缺失**（框架未提供队列 API）⇒ 永久不可用，重试无意义；
 * - **本次初始化失败**（SQLite busy / 文件锁 / 临时 IO 错误）⇒ **可重试**：
 *   记一次失败并按指数退避（1s → 3s → 9s → …，上限 5 分钟）安排下次探测，
 *   退避窗口内的消息直接直发交框架队列（不探测 ⇒ 不热循环、不刷屏），
 *   探测成功即清零失败计数并打一条「已恢复」INFO。
 * ⇒ 一次偶发的 SQLite 异常**不再**导致该账号永久降级。
 *
 * @see features/ingress-payload.ts 载荷编解码与 ctx 重建
 * @see features/ingress-batcher.ts 组批、幂等与派发
 */

import type {
  ChannelIngressDrain,
  ChannelIngressQueue,
  ChannelIngressQueueClaim,
  ChannelIngressQueueRecord,
} from 'openclaw/plugin-sdk/channel-outbound';
import { CHANNEL_INGRESS_RETENTION_DEFAULTS } from 'openclaw/plugin-sdk/channel-outbound';
import type { PluginRuntime } from 'openclaw/plugin-sdk';
import type { MiddlewareContext, QQBotInboundMessage } from '@tencent-connect/qqbot-nodejs';
import { createPluginLogger } from '../utils/plugin-logger.js';
import { shortId } from '../utils/redaction.js';
import { sharedState } from '../utils/shared-state.js';
import type { ResolvedQQBotAccount } from '../types.js';
import { getAdapters } from '../adapter/resolve.js';
import { resolveGroupConfigFromAccount } from '../config.js';
import { captureLocalArrivalMs } from './arrival-stamp.js';
import { buildIngressPayload, type QQBotIngressPayload } from './ingress-payload.js';
// 静态 import 无环：group-abort-cancel 不再 value-import 本模块（结算通道经
// port 参数注入），取消的调度在入队**成功后**（见 enqueueGroupInbound）。
import { scheduleGroupAbortCancellation } from './group-abort-cancel.js';

/** 插件 id（同时是队列的 channelId——core 按插件隔离队列） */
const PLUGIN_ID = 'openclaw-qqbot';

/**
 * 队列行 id 前缀。core 的队列 id 是全局唯一键，群消息用平台 msg_id，
 * 但**跨账号可能撞号**（OpenID 跨账号不通用但也不保证唯一）⇒ 加前缀隔离。
 */
const QUEUE_ID_PREFIX = 'qqbot-group:';

/** drain 空转轮询间隔（毫秒）。有 wake 时立即被唤醒，不等这个间隔。 */
const DRAIN_IDLE_POLL_MS = 200;

/** claim 租约时长（毫秒）。过短会让长 turn 的 claim 被判 stale。 */
const CLAIM_LEASE_MS = 5 * 60_000;

/** claim→adoption 的超时（毫秒）。超过则 drain 判死并按重试策略处理。 */
const ADOPTION_STALL_MS = 5 * 60_000;

/**
 * 队列生命周期（框架未从 plugin-sdk 导出该类型，这里按结构声明）。
 *
 * 字段与 core 的 `ChannelIngressDispatchLifecycle` 逐字对齐——
 * `bindIngressLifecycleToReplyOptions` 按结构接收它。
 */
export interface QQBotIngressLifecycle {
  /** 采纳前的取消信号（claim 被取消/进程退出时 abort） */
  abortSignal: AbortSignal;
  /** 同 lane 其它已入队但未派发的行（组批用） */
  readLaneBacklog?: () => Promise<readonly ChannelIngressQueueRecord<QQBotIngressPayload>[]>;
  /** turn 已被回复车道采纳 ⇒ drain 在此 tombstone claim */
  onAdopted: () => void | Promise<void>;
  /** turn 所有权延后到回复车道采纳 ⇒ claim 继续持有 */
  onDeferred: () => void;
  /** 延后期间的心跳（重置 stall watchdog） */
  onDeferredHeartbeat?: () => void;
  /** 心跳间隔（毫秒） */
  deferredHeartbeatIntervalMs?: number;
  /** 采纳收尾中（清 stall watchdog） */
  onAdoptionFinalizing: () => void;
  /** 延后的工作终局失败 */
  onFailed?: (error: unknown) => void | Promise<void>;
  /** 采纳前被显式取消 */
  onCancelled?: () => void | Promise<void>;
  /** 延后的 turn 未拿到回复车道即结束 ⇒ 释放 claim 供重试 */
  onAbandoned: () => void | Promise<void>;
}

/** 队列里的一行（含 claim 引用） */
export type QQBotIngressClaim = ChannelIngressQueueClaim<QQBotIngressPayload>;

/** 单账号的入站句柄 */
export interface IngressAccountHandle {
  accountId: string;
  /** 插件运行时（派发时需要：账号解析、adapters、bot 原语） */
  runtime: PluginRuntime;
  queue: ChannelIngressQueue<QQBotIngressPayload>;
  drain: ChannelIngressDrain;
  /** claim 归属者（进程内唯一）。多进程下互不抢同一行。 */
  ownerId: string;
  /** 日志器（派发时用） */
  log?: ReturnType<typeof createPluginLogger>;
  /** 唤醒 drain 循环（新入队时调用，避免等轮询间隔） */
  wake: () => void;
  /** 停止 drain 循环 */
  stop: () => void;
}

/** accountId → 句柄（进程级共享：双模块实例同账号同一 handle，issue #147 B2 C3） */
const handles = sharedState('ingressQueue.handles', () => new Map<string, IngressAccountHandle>());

/**
 * **永久**不可用（框架未提供队列 API）——重试无意义，进程期内不再探测。
 *
 * ⚠️ 与「本次初始化失败」严格区分（issue #144）：后者可能只是瞬时的
 * （SQLite busy / 文件锁 / 临时 IO 错误），**不得**永久拉黑。
 */
const permanentlyUnavailableAccounts = sharedState(
  'ingressQueue.permanentlyUnavailableAccounts',
  () => new Set<string>(),
);

/** 瞬时初始化失败的退避状态（accountId → 连续失败次数 + 下次可重试时刻） */
interface InitRetryState {
  /** 连续失败次数（成功即清零） */
  failures: number;
  /** 下次允许探测的时刻（epoch ms）——之前一律短路，不重复探测 */
  nextAttemptAt: number;
}

const initRetryStates = sharedState('ingressQueue.initRetryStates', () => new Map<string, InitRetryState>());

/** 退避基数（毫秒）——首次重试的等待 */
const INIT_RETRY_BASE_MS = 1_000;
/** 退避倍数（每次失败 ×3） */
const INIT_RETRY_FACTOR = 3;
/** 单次退避上限（毫秒）——最坏情况下 5 分钟探测一次，不会热循环 */
const INIT_RETRY_MAX_DELAY_MS = 5 * 60_000;

/**
 * 框架 loader 的 `unavailable(...)` stub 抛错判据（#151 review）。
 *
 * 证据（openclaw/dist/loader-runtime-load-*.mjs，runtime-base）：
 * ```
 * function unavailable(e){return()=>{throw new Error(`${e} is only available through the plugin runtime proxy.`)}}
 * state:{ ..., openChannelIngressQueue:unavailable(`openChannelIngressQueue`),
 *             openChannelIngressDrain:unavailable(`openChannelIngressDrain`) }
 * ```
 * ⇒ stub 抛的是**普通 Error、无 code**，message 恰为
 * `openChannelIngressQueue is only available through the plugin runtime proxy.`
 * （或 `openChannelIngressDrain ...`）。它 `typeof === 'function'`，只有真正
 * 调用时才抛 ⇒ 静态 typeof 探测挡不住，必须按抛错形态归类。
 *
 * 判定刻意收窄到「两个入口名 + 固定措辞」：真正的瞬时初始化失败
 * （SQLite busy / 文件锁 / 临时 IO）措辞完全不同、且常带 `code`
 * （SQLITE_BUSY / EBUSY / EACCES / EIO …）⇒ 不会命中，仍走指数退避重试
 * （issue #144 的修复不被废掉）。
 */
const UNAVAILABLE_STUB_MESSAGE =
  /open(?:ChannelIngressQueue|ChannelIngressDrain) is only available through the plugin runtime proxy\./;

function isUnavailableStubError(err: unknown): boolean {
  return err instanceof Error && UNAVAILABLE_STUB_MESSAGE.test(err.message);
}

/** 入队与派发的回调（由 ingress-batcher 注入，避免模块循环依赖） */
export interface IngressDispatchHandlers {
  /** drain 的 dispatchClaimedEvent 实现 */
  dispatchClaimedEvent: (
    claim: QQBotIngressClaim,
    lifecycle: QQBotIngressLifecycle,
    handle: IngressAccountHandle,
  ) => Promise<{ kind: 'completed' } | { kind: 'deferred' } | { kind: 'failed-retryable'; error: unknown }>;
  /** 不可重试失败的判定（返回 null 表示可重试） */
  resolveNonRetryableFailure?: (err: unknown) => { reason: string; message: string } | null;
}

/**
 * 派发回调槽位（进程级共享：双模块实例注册/读取同一份，issue #147 B2 C3）。
 * 可被 resetIngressStateForTest 置回 null——语义逐字保持（非 set-once）。
 */
const handlers = sharedState('ingressQueue.handlers', () => ({
  current: null as IngressDispatchHandlers | null,
}));

/** 注册派发回调（由 ingress-batcher 在初始化时调用） */
export function setIngressDispatchHandlers(next: IngressDispatchHandlers): void {
  handlers.current = next;
}

/**
 * 取派发回调；未注册时**动态**载入 ingress-batcher 并注册。
 *
 * ⚠️ 必须动态 import：ingress-batcher → dispatch → plugin-logger → runtime
 * 构成静态环（与 c2c 防抖同款事故，见 runtime.ts 的说明）。动态载入还
 * 顺带解决了「首条消息早于注册」的竞态——drain 的第一次派发会等它就绪。
 */
async function resolveDispatchHandler(): Promise<IngressDispatchHandlers['dispatchClaimedEvent']> {
  const registered: IngressDispatchHandlers | null = handlers.current;
  if (registered) return registered.dispatchClaimedEvent;
  const m = await import('./ingress-batcher.js');
  m.registerIngressDispatch();
  const next = handlers.current;
  if (!next) throw new Error('[ingress] 派发回调注册失败');
  return next.dispatchClaimedEvent;
}

/** 群 lane key：**按群**（不同发言人可同批），与现状一致 */
export function buildIngressLaneKey(accountId: string, groupOpenid: string): string {
  return `qqbot:${accountId}:group:${groupOpenid}`;
}

/**
 * 脱敏 drain 的内部日志（core 的 onLog 原文里**内嵌 lane key**）。
 *
 * lane key 形如 `qqbot:{accountId}:group:{groupOpenid}` ⇒ core 的日志行
 * （如「…on lane <laneKey> reached retry limit…」）会把**完整群 openid**带出来。
 * 本地日志文件可能被直接读取导出 ⇒ 桥接处必须脱敏（根 AGENTS.md § Security）。
 */
export function redactIngressLog(message: string): string {
  return message.replace(/group:([A-Za-z0-9_-]{8,})/g, (_m, id: string) => `group:${shortId(id)}`);
}

/** 队列行 id */
export function buildIngressQueueId(accountId: string, messageId: string): string {
  return `${QUEUE_ID_PREFIX}${accountId}:${messageId}`;
}

/**
 * 探测持久化入站能力是否可用（静态 typeof 检查，无副作用）。
 *
 * ⚠️ core 的 loader 在部分路径下把 `openChannelIngressQueue` 打成
 * `unavailable(...)` stub——它 `typeof === 'function'`，**只有调用时才抛**，
 * 本函数无法在不产生副作用的前提下区分它 ⇒ stub 会在这里返回 true。
 * 由 `getIngressAccount` 在 `openQueue(...)` 真正调用时按抛错形态归类为
 * 永久能力缺失（见 `isUnavailableStubError`，#151 review）。
 */
export function isIngressDurableAvailable(runtime: PluginRuntime): boolean {
  const state = (runtime as { state?: { openChannelIngressQueue?: unknown } }).state;
  if (!state || typeof state.openChannelIngressQueue !== 'function') return false;
  try {
    const probe = state.openChannelIngressQueue as (options?: unknown) => unknown;
    // 只探测函数存在性；真正调用留到 getIngressAccount（避免产生副作用）
    return typeof probe === 'function';
  } catch {
    return false;
  }
}

/** 取（或创建）账号的入站句柄。返回 null = 持久化不可用，调用方须降级。 */
export function getIngressAccount(
  runtime: PluginRuntime,
  accountId: string,
  log?: ReturnType<typeof createPluginLogger>,
): IngressAccountHandle | null {
  const existing = handles.get(accountId);
  if (existing) return existing;
  if (permanentlyUnavailableAccounts.has(accountId)) return null;

  // 退避窗口内：不探测（否则每条入站消息都会重试 ⇒ 热循环 + 刷屏）。
  // 窗口内每条消息落一行 debug（群消息直发交框架队列——可观测，但不刷屏：
  // 不得升级为 WARN / INFO，探测失败的 WARN 保持每次探测一条）。
  const retryState = initRetryStates.get(accountId);
  if (retryState && Date.now() < retryState.nextAttemptAt) {
    log?.debug(
      `[ingress] 持久化入站不可用（退避中），群消息直发交框架队列 account=${accountId}`,
    );
    return null;
  }

  const state = (runtime as { state?: Record<string, unknown> }).state;
  const openQueue = state?.openChannelIngressQueue as
    | ((options: Record<string, unknown>) => ChannelIngressQueue<QQBotIngressPayload>)
    | undefined;
  const openDrain = state?.openChannelIngressDrain as
    | ((options: Record<string, unknown>) => ChannelIngressDrain)
    | undefined;
  if (typeof openQueue !== 'function' || typeof openDrain !== 'function') {
    // 能力缺失 ⇒ **永久**不可用（重试无意义），只打一次 WARN
    permanentlyUnavailableAccounts.add(accountId);
    log?.warn(
      '[ingress] 持久化入站永久不可用（openclaw 未提供 openChannelIngressQueue/openChannelIngressDrain）——群消息将直发交框架会话队列（无跨发言人合批）',
    );
    return null;
  }

  let queue: ChannelIngressQueue<QQBotIngressPayload>;
  let drain: ChannelIngressDrain;
  try {
    queue = openQueue({ accountId });
    drain = openDrain({
      queue,
      accountId,
      ownerId: `${PLUGIN_ID}:${accountId}:${process.pid}`,
      orderBy: 'received',
      claimLeaseMs: CLAIM_LEASE_MS,
      adoptionStallTimeoutMs: ADOPTION_STALL_MS,
      deferredLaneOccupancy: 'hold',
      dispatchClaimedEvent: async (
        claim: QQBotIngressClaim,
        lifecycle: QQBotIngressLifecycle,
      ) => {
        const active = handles.get(accountId);
        if (!active) {
          return { kind: 'failed-retryable', error: new Error('[ingress] 入站句柄已释放') };
        }
        const dispatch = await resolveDispatchHandler();
        return dispatch(claim, lifecycle, active);
      },
      resolveNonRetryableFailure: (err: unknown) =>
        handlers.current?.resolveNonRetryableFailure?.(err) ?? null,
      onLog: (message: string) => log?.debug(`[ingress] ${redactIngressLog(message)}`),
    });
  } catch (err) {
    // 框架 `unavailable(...)` stub：typeof 是 function、调用才抛（见
    // isUnavailableStubError 的证据）。这是**能力缺失**（该 runtime 没走
    // plugin runtime proxy），与「未提供该函数」同级 ⇒ 永久回落、不排重试
    // （#151 review）；否则会被下面的退避逻辑当成瞬时错误每 ≤5 分钟无限重试。
    if (isUnavailableStubError(err)) {
      permanentlyUnavailableAccounts.add(accountId);
      initRetryStates.delete(accountId);
      log?.warn(
        '[ingress] 持久化入站永久不可用（openclaw unavailable stub，非 proxy runtime）——群消息将直发交框架会话队列（无跨发言人合批）',
      );
      return null;
    }
    // 初始化失败可能是**瞬时**的（SQLite busy / 文件锁 / 临时 IO 错误）
    // ⇒ 不永久拉黑：记一次失败、按指数退避安排下次重试（issue #144）。
    // 退避窗口内后续消息直接直发交框架队列（不探测 ⇒ 不刷屏、不热循环）。
    const failures = (retryState?.failures ?? 0) + 1;
    const delay = Math.min(
      INIT_RETRY_BASE_MS * INIT_RETRY_FACTOR ** (failures - 1),
      INIT_RETRY_MAX_DELAY_MS,
    );
    initRetryStates.set(accountId, { failures, nextAttemptAt: Date.now() + delay });
    log?.warn(
      `[ingress] 持久化入站初始化失败（可重试，${delay}ms 后重试，期间群消息直发交框架会话队列）：${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }

  // 初始化成功 ⇒ 清零失败计数（恢复信号）
  const recovered = (retryState?.failures ?? 0) > 0;
  initRetryStates.delete(accountId);

  let wakeResolve: (() => void) | null = null;
  let stopped = false;

  const handle: IngressAccountHandle = {
    accountId,
    runtime,
    queue,
    drain,
    ownerId: `${PLUGIN_ID}:${accountId}:${process.pid}`,
    log,
    wake: () => {
      wakeResolve?.();
    },
    stop: () => {
      stopped = true;
      wakeResolve?.();
    },
  };
  handles.set(accountId, handle);

  // drain 循环：空转时按间隔轮询，有新入队时被 wake 立即唤醒。
  //
  // ⚠️ drain 内部的 claim 是**并发**跑的（runClaimed 不 await），因此
  // 单个 lane 的长耗时不会阻塞其它 lane。
  void (async () => {
    let lastPrunedAt = Date.now();
    while (!stopped) {
      try {
        await drain.drainOnce({ shouldStop: () => stopped });
      } catch (err) {
        log?.error(
          `[ingress] drain 轮询失败 account=${accountId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (stopped) break;
      // 队列清理（保留策略取框架默认，与 core 的 ingress monitor 同款）：
      // 只清 completed / failed 的墓碑行，**pending 行永不按 TTL 清理**
      // ——pending 是「还没送达的消息」，按 TTL 清就是丢用户消息。
      const now = Date.now();
      if (now - lastPrunedAt >= CHANNEL_INGRESS_RETENTION_DEFAULTS.pruneIntervalMs) {
        lastPrunedAt = now;
        try {
          await handle.queue.prune({
            completedTtlMs: CHANNEL_INGRESS_RETENTION_DEFAULTS.completedTtlMs,
            completedMaxEntries: CHANNEL_INGRESS_RETENTION_DEFAULTS.completedMaxEntries,
            failedTtlMs: CHANNEL_INGRESS_RETENTION_DEFAULTS.failedTtlMs,
            failedMaxEntries: CHANNEL_INGRESS_RETENTION_DEFAULTS.failedMaxEntries,
          });
        } catch (err) {
          log?.warn(
            `[ingress] 队列清理失败 account=${accountId}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          wakeResolve = null;
          resolve();
        }, DRAIN_IDLE_POLL_MS);
        // unref：不让轮询定时器吊住进程退出
        if (typeof timer.unref === 'function') timer.unref();
        wakeResolve = () => {
          clearTimeout(timer);
          wakeResolve = null;
          resolve();
        };
      });
    }
  })();

  log?.info(`[ingress] 持久化入站已就绪 account=${accountId}`);
  if (recovered) {
    // 恢复信号：此前初始化失败过（期间消息直发交框架队列），此刻重新探测成功
    log?.info(`[ingress] 持久化入站已恢复（此前初始化失败，已回到持久化路径）account=${accountId}`);
  }
  return handle;
}

/**
 * 群消息入队（持久化）。
 *
 * 返回 false = 入队失败 ⇒ 调用方（enqueueDurableGroupInbound）按 #153 决策
 * 直发交框架队列——宁可失去耐久性，不可丢消息。
 *
 * 入队成功后，若载荷是**潜在中断请求**（`abortPending`，入队时同步冻结），
 * fire-and-forget 调度**入队后授权**（不 await——enqueue 热路径零 await 契约；
 * 闸门在调度器同步举起的段里举起，同 账号+群 的派发由组批器等闸暂缓）。
 */
export async function enqueueGroupInbound(
  runtime: PluginRuntime,
  accountId: string,
  payload: QQBotIngressPayload,
  log?: ReturnType<typeof createPluginLogger>,
): Promise<boolean> {
  const handle = getIngressAccount(runtime, accountId, log);
  if (!handle) return false;
  try {
    await handle.queue.enqueue(buildIngressQueueId(accountId, payload.messageId), payload, {
      receivedAt: payload.receivedAtMs,
      laneKey: buildIngressLaneKey(accountId, payload.groupOpenid),
    });
    handle.wake();
  } catch (err) {
    log?.error(
      `[ingress] 入队失败 account=${accountId} msgId=${payload.messageId}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }
  // ── 经授权中断（issue #263 任务 C；裁定修订）──
  //
  // 授权必须在**入队之后**：enqueue 热路径保持零 await、零动态 import
  // （group-merge-window.ts 三条历史教训；契约冻结于 command-intake.ts 与
  // src/features/README.md）。中断候选的**同步识别**已在 buildIngressPayload
  // 冻结为 payload.abortPending（独立批次边界）；这里在入队成功后异步调度
  // 授权取消：调度器同步举闸 → 有界超时授权 → 授权完成前不取消 → finally
  // 落闸。调度器永不 reject（异常折算 fail-closed），闸门按 账号+群 维度。
  // 实现收口在 ./group-abort-cancel.ts。
  if (payload.abortPending === true) {
    void scheduleGroupAbortCancellation({
      payload,
      runtime,
      accountId,
      queue: handle.queue,
      log,
    });
  }
  return true;
}

/**
 * 群消息入站入口（durable 路径）的结果。
 *
 * - `handled`：消息已持久化，后续由 drain 派发。
 * - `not_applicable`：调用方**直发交框架会话队列**。现在涵盖两种情形：
 *   「不进 durable 路径」（非群消息 / `coalesce.strategy !== 'plugin'`）与
 *   「持久化不可用 / 入队失败」——后者不再回落内存合批（issue #153 决策：
 *   统一到单一路径，宁可失去耐久性不可丢消息 ⇒ 直发）。
 */
export type DurableGroupInboundResult = 'handled' | 'not_applicable';

/**
 * 群消息入站入口（durable 路径）。
 *
 * 返回 `not_applicable`（调用方直发交框架会话队列）的四种情形：
 * 1. 非群消息；
 * 2. `coalesce.strategy !== 'plugin'`——用户显式选择交回框架队列
 *    （strategy:'framework'），保持既有语义不动；
 * 3. 持久化入站不可用（能力缺失 / 初始化失败 / 退避窗口）；
 * 4. 入队失败。
 * 其中 3 / 4 是 issue #153 决策的统一：不再回落内存合批，与
 * strategy:'framework' 同款直发路径（串行、无跨发言人合批、溢出按框架
 * 队列策略）。
 *
 * ⚠️ `coalesce.enabled === false` **仍然走 durable 路径**（只是不合批）：
 * 语义从「框架 followup 队列（内存、cap 溢出丢最老）」升级为
 * 「持久化串行（严格保序、不丢）」。
 */
export async function enqueueDurableGroupInbound(params: {
  ctx: MiddlewareContext;
  msg: QQBotInboundMessage;
  account: ResolvedQQBotAccount;
  runtime: PluginRuntime;
  log?: ReturnType<typeof createPluginLogger>;
}): Promise<DurableGroupInboundResult> {
  const { ctx, msg, account, runtime, log } = params;
  if (msg.replyTarget?.scope !== 'group') return 'not_applicable';
  const groupOpenid = msg.replyTarget.targetId;
  if (!groupOpenid) return 'not_applicable';

  const groupCfg = resolveGroupConfigFromAccount(account, groupOpenid);
  // strategy !== 'plugin' ⇒ 交回框架队列（legacy 路径，不动）
  if (groupCfg.coalesce.strategy !== 'plugin') return 'not_applicable';

  const cfg = (getAdapters(runtime).getConfig?.() ?? {}) as Record<string, unknown>;
  // 到达戳必须在**任何 await 之前**同步捕获（issue #159）——与 c2c 防抖
  // 同源共用 `arrival-stamp.ts`（内存合批曾是第三个消费方，已按 #153 删除）。
  // `ctx.receivedAt` 是消息进入 SDK 的
  // 本地时刻（早于整条中间件链）；`buildIngressPayload` 的 `receivedAtMs`
  // 是**必填**参数（无缺省回落）——漏传或链尾打戳会被附件下载耗时污染 ⇒ durable 行到达序被拖后。
  const payload = buildIngressPayload({
    ctx,
    msg,
    accountId: account.accountId,
    groupOpenid,
    receivedAtMs: captureLocalArrivalMs(ctx),
    cfg,
  });
  // ── 经授权中断（issue #263 任务 C；裁定修订）──
  //
  // 入队路径本身不再做授权/取消（动态 import + await 已按裁定移除——那是
  // group-merge-window.ts:7-18 明文禁止的形态）。中断候选的同步识别与批次
  // 边界冻结在 buildIngressPayload 内（payload.abortPending）；授权取消在
  // enqueueGroupInbound 入队成功后异步调度（闸门 + 有界超时 fail-closed）。
  const queued = await enqueueGroupInbound(runtime, account.accountId, payload, log);
  return queued ? 'handled' : 'not_applicable';
}

/** 该 lane 当前是否被占用（有在途 claim ⇒ 该群正在工作） */
export function isIngressLaneBusy(handle: IngressAccountHandle, laneKey: string): boolean {
  return handle.drain.activeLaneKeys().has(laneKey);
}

/**
 * 退出前冲刷：把队列里还 pending 的行尽量派发出去。
 *
 * 与 c2c 防抖的两段式冲刷同款语义：
 * 1. 反复 drainOnce 直到没有可领的行（每轮之间等在途 turn 结束）；
 * 2. 之后由 disposeIngressQueues 停摆 drain。
 *
 * ⚠️ 只保证「退出宽限内能跑完的 turn 把回复发完」——deferred 的 turn 由
 * 框架队列在后台继续，无界等待会让 Ctrl+C 卡死（同 c2c 路径的取舍）。
 */
export async function flushIngressQueues(rounds = 3): Promise<void> {
  for (const handle of [...handles.values()]) {
    for (let i = 0; i < rounds; i += 1) {
      try {
        const { started } = await handle.drain.drainOnce();
        if (!started) break;
        await handle.drain.waitForIdle();
      } catch {
        break;
      }
    }
  }
}

/** 停掉全部 drain 循环并等待在途结算（进程退出用） */
export async function disposeIngressQueues(): Promise<void> {
  const list = [...handles.values()];
  for (const handle of list) {
    handle.stop();
    try {
      await handle.drain.waitForIdle();
    } catch {
      /* 退出路径：忽略 */
    }
    try {
      handle.drain.dispose();
    } catch {
      /* 退出路径：忽略 */
    }
  }
  handles.clear();
  permanentlyUnavailableAccounts.clear();
  initRetryStates.clear();
}

/** 测试用：清空句柄注册表 */
export function resetIngressStateForTest(): void {
  for (const handle of handles.values()) handle.stop();
  handles.clear();
  permanentlyUnavailableAccounts.clear();
  initRetryStates.clear();
  handlers.current = null;
}
