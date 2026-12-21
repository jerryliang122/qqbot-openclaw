import { isAbortRequestText } from 'openclaw/plugin-sdk/command-primitives-runtime';
/**
 * 群聊**经授权中断**的取消（issue #263 任务 C；裁定修订：入队后再授权）。
 *
 * ## 时机：入队时识别（同步）→ 入队后授权（异步、有界）
 *
 * enqueue 热路径必须零 await、零动态 import（三条历史教训见
 * `group-merge-window.ts:7-18`；契约冻结在 `command-intake.ts` 文件头与
 * `src/features/README.md`）。因此拆成两段：
 *
 * 1. **入队时（同步）**：`buildIngressPayload` 经统一契约的**同步判定**识别
 *    「潜在中断请求」（正文命中中断触发词且来源可信），把
 *    `payload.abortPending = true` 冻结进载荷——它是**独立批次边界**：组批
 *    扫描遇到即停止收集（禁止后续消息跨越中断请求合并进此前批次），作为
 *    队首时单独成轮。冻结只是「待授权候选」，**不代表可取消**；
 * 2. **入队后（异步）**：`enqueueGroupInbound` 成功后 fire-and-forget 调度
 *    `scheduleGroupAbortCancellation`——先按 账号+群 举起**授权闸门**，再执行
 *    **有界超时**的异步授权；**授权完成前不执行任何取消**。
 *
 * ## 授权闸门（按 账号+群 维度，绝不全局阻塞）
 *
 * 授权等待期间，本应被取消的批次不得提前提交 ⇒ 同 账号+同群 的派发在
 * `ingress-batcher.ts` 组批前 / 派发前各等一次闸（`waitAbortGateSettled`，
 * 有硬上限兜底）。drain 的 claim 是并发跑的 ⇒ 其他群、其他账号、其他 lane
 * 完全不受影响。授权**超时 / 异常 ⇒ fail-closed**：一行不删、闸门释放、
 * 队列继续；**超时后迟到的授权结果只记一条 debug 日志，不产生任何副作用**
 * （取消动作只在「未超时分支」的续体内，迟到续体没有队列访问权）。
 *
 * ## 取消范围（严格限定，宁保留不误删）
 *
 * 同账号 ∧ 同群 ∧ 同发送者 ∧ **本地到达早于中断** ∧ 尚未提交的**普通消息**
 * （`bypass !== true` ⇒ 命令 / 控制命令 / keyed 答案 / 独立语音一律不在范围）。
 * 到达时刻取**本地到达戳**（`payload.receivedAtMs`，链前捕获——附件下载
 * 不污染序）；与中断同毫秒的行**保留**（序不可分辨 ⇒ 保守保留）。
 *
 * ## 队列状态与可取消手段（四态，官方接口结算，不碰 SQLite）
 *
 * 1. **未领取（pending）**：`queue.delete(id)` 直删。返回 false（恰被并发
 *    领取或删除失败）⇒ 保留并记入 `keptRowIds`——该行不在本次快照的 claims
 *    里，**既不删除也不登记台账**：并发领取的行由后续 drain 轮次正常处置，
 *    删除失败的行留在队列（方向安全：宁保留不误删）。
 * 2. **已领取未提交（本进程 claim、批次尚未派发）**：写进程内**取消台账**；
 *    组批器（`ingress-batcher.ts`）派发前二次过滤，命中行**不派发**，并用
 *    **自己的 claim token** 经官方 `delete(claim)` 结算，**结算后立即清除
 *    台账条目**（防同 id 新行被误判已取消）。中断方不持他批的 token ⇒
 *    这里只登记、不删除（删除也拦不住已在派发的内存批次）。
 * 3. **提交中（onDeferred，派发已启动 / turn 已交回复车道）**：**不可取消**
 *    ——内存派发已越过过滤点，删除队列行不能撤回已提交的 turn。如实保留。
 * 4. **框架已接管（onAdopted，tombstone）**：**不可取消**——取消范围归核心
 *    （共享会话已提交任务的停止由核心裁决），插件不越界。
 *
 * ## 结算口径（如实申报，不谎报成功）
 *
 * `outcome.cancelled` **只反映真实已结算**（pending 直删成功）的结果；
 * 台账登记行单列在 `outcome.ledgeredRowIds`（**上界**：真实结算发生在组批
 * 过滤点，token 删除可能失败 ⇒ 行由租约回收后重派，宁迟发不丢）。台账是
 * 进程内的——owning 批次**崩溃在过滤点之前** ⇒ 重启后台账丢失，行会在租约
 * 到期后按原批次重派；**跨进程 claim** ⇒ 本进程台账不可见，同样重派。
 * 复现步骤见 `tests/group-abort-cancel.test.ts` 与 PR 说明。
 *
 * ## 取消能力注入
 *
 * `GROUP_ABORT_CANCEL_CAPABILITY = { supported: true }`：对 pending 行与
 * 本进程「已领取未派发」行，取消经官方队列接口安全结算 ⇒ 群聊渠道能力为
 * **真**（覆盖 `command-intake.ts` 的渠道缺省 `group-unsupported`）。
 * 提交中 / 已接管 / 跨进程 claim 等**状态性**限制不是渠道能力，按上面的
 * 四态如实保留并在日志与 PR 中说明——**不得**把「仅跳过合并」当取消成功。
 *
 * ## 授权
 *
 * 复用任务 A 的统一契约（`./command-intake.ts`）：同步判定 + 异步
 * `resolveCommandAuthorizationAsync`（**禁止同步版**），群聊按发送者严格
 * fail-closed（owner 名单 / 发送者名单，无依据 ⇒ 拒绝）。**异常 / 不确定 /
 * 未授权 / 超时 ⇒ 一行都不删**。授权事实里的渠道准入读自载荷冻结的
 * `payload.channelAdmission`（旧行缺失 ⇒ `admission-unknown`，群聊授权
 * 本就不以准入为依据，结论不受影响）。
 */
import type { PluginRuntime } from 'openclaw/plugin-sdk';
import type { ChannelIngressQueue, ChannelIngressQueueRecord } from 'openclaw/plugin-sdk/channel-outbound';
import {
  evaluateCommandIntake,
  resolveCommandAuthorizationAsync,
  type CommandAuthorizationFacts,
  type CommandCancellationCapability,
  type CommandMentionEntry,
} from './command-intake.js';
import type { QQBotIngressClaim } from './ingress-queue.js';
import type { QQBotIngressPayload } from './ingress-payload.js';
import { sharedState } from '../utils/shared-state.js';
import type { PluginLogger } from '../utils/plugin-logger.js';
import { shortId } from '../utils/redaction.js';
import { getAdapters } from '../adapter/resolve.js';

/**
 * 本模块注入的渠道取消能力：pending 行与本进程已领取未派发行可经官方
 * 队列接口安全取消 ⇒ 群聊 `supported: true`。
 */
export const GROUP_ABORT_CANCEL_CAPABILITY: CommandCancellationCapability = { supported: true };

/** 台账条目存活时长：覆盖「claim 租约（5min）+ 采纳停滞（5min）」再留余量 */
const CANCEL_LEDGER_TTL_MS = 15 * 60_000;

/**
 * 授权有界超时（毫秒）：SDK 授权是进程内配置裁决（正常亚毫秒级），超时即
 * 判为结果不确定 ⇒ fail-closed（不取消、释放闸门、队列继续）。
 */
export const ABORT_AUTH_TIMEOUT_MS = 2_000;

/**
 * 授权后的队列读有界超时（毫秒）：`listUnsettled` / `listPending` 悬挂时闸门
 * 不能被拖到每批硬上限（该群每批固定延迟直至重启）⇒ 超时按读失败外抛，由
 * 调度器折算 fail-closed 并在 finally 落闸（终审低风险项）。
 */
export const ABORT_QUEUE_READ_TIMEOUT_MS = 1_000;

/**
 * 等闸硬上限（毫秒）：授权超时 + 队列读超时。兜底「闸门泄漏」形态——
 * 即使调度方异常路径漏了释放，派发侧也不会被无限期卡住（不阻塞后续队列）。
 */
export const ABORT_GATE_MAX_WAIT_MS = ABORT_AUTH_TIMEOUT_MS + ABORT_QUEUE_READ_TIMEOUT_MS;

// ── 取消台账（「已领取未提交」行的派发前拦截依据） ──────────────────────

/**
 * 取消台账（rowId → 登记时刻）：「授权中断已取消、待组批器派发前结算」的行。
 *
 * 进程级共享（`sharedState`——双模块实例必须看到同一份，issue #147 同款）。
 * 崩溃即失：重放行按原批次重派（已知缺口，见文件头）。
 */
const cancelLedger = sharedState<Map<string, number>>('groupAbortCancel.ledger', () => new Map());

function pruneLedger(now: number): void {
  for (const [id, at] of cancelLedger) {
    if (now - at > CANCEL_LEDGER_TTL_MS) cancelLedger.delete(id);
  }
}

/** 该队列行是否被授权中断取消（组批器派发前的二次过滤判据） */
export function isRowCancelledByAbort(rowId: string): boolean {
  const at = cancelLedger.get(rowId);
  if (at === undefined) return false;
  if (Date.now() - at > CANCEL_LEDGER_TTL_MS) {
    cancelLedger.delete(rowId);
    return false;
  }
  return true;
}

/**
 * 组批过滤点**结算后**清除台账条目：结算已尝试 ⇒ 该 rowId 之后的任何新行
 * （同 id 复用形态）不得再被当作已取消（评审意见：15 分钟 TTL 内同 id 新行
 * 会被误拦）。删除失败也清除——行保留交租约回收重派（宁迟发不丢）。
 */
export function clearRowCancelledByAbort(rowId: string): void {
  cancelLedger.delete(rowId);
}

// ── 授权闸门（按 账号+群 维度） ─────────────────────────────────────────

/** 闸门条目：在途授权计数 + 等闸唤醒句柄（计数归零时全部唤醒） */
interface AbortGateEntry {
  count: number;
  readonly waiters: Set<() => void>;
}

const abortGates = sharedState('groupAbortCancel.gates', () => new Map<string, AbortGateEntry>());

function abortGateKey(accountId: string, groupId: string): string {
  // \u0000 分隔：openid 的取值字符集不做假设，避免拼接歧义
  return `${accountId}\u0000${groupId}`;
}

/** 举闸（同步；授权在途 ⇒ 同 账号+群 的派发在 batcher 等闸） */
function acquireAbortGate(key: string): void {
  let entry = abortGates.get(key);
  if (!entry) {
    entry = { count: 0, waiters: new Set() };
    abortGates.set(key, entry);
  }
  entry.count += 1;
}

/** 落闸（计数归零 ⇒ 唤醒全部等闸者并移除条目） */
function releaseAbortGate(key: string): void {
  const entry = abortGates.get(key);
  if (!entry) return;
  entry.count = Math.max(0, entry.count - 1);
  if (entry.count === 0) {
    abortGates.delete(key);
    for (const wake of entry.waiters) wake();
    entry.waiters.clear();
  }
}

/** 该 账号+群 是否有授权闸未落（授权进行中） */
export function isAbortGatePending(accountId: string, groupId: string): boolean {
  const entry = abortGates.get(abortGateKey(accountId, groupId));
  return entry !== undefined && entry.count > 0;
}

/**
 * 等该 账号+群 的授权闸落定。无闸（授权未进行/已结束）⇒ 立即返回；有闸 ⇒
 * 等待（受 `ABORT_GATE_MAX_WAIT_MS` 硬上限兜底，可被 abortSignal 打断）。
 * batcher 在组批前 / 派发前各调用一次（见文件头「授权闸门」）。
 */
export async function waitAbortGateSettled(
  accountId: string,
  groupId: string,
  signal?: AbortSignal,
): Promise<void> {
  const key = abortGateKey(accountId, groupId);
  const entry = abortGates.get(key);
  if (!entry || entry.count <= 0) return;
  await new Promise<void>((resolve) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      entry.waiters.delete(wake);
      resolve();
    };
    const wake = () => finish();
    const onAbort = () => finish();
    entry.waiters.add(wake);
    if (signal) {
      if (signal.aborted) {
        finish();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    timer = setTimeout(finish, ABORT_GATE_MAX_WAIT_MS);
    if (typeof timer.unref === 'function') timer.unref();
  });
}

// ── 调度（入队后）与取消执行 ────────────────────────────────────────────

/** 取消结果（审计与测试观察用） */
export interface GroupAbortCancellationOutcome {
  /** 是否评估了中断意图（false = 不是可信来源的中断请求，无需处理） */
  evaluated: boolean;
  /**
   * 是否**真实已结算**（pending 行直删成功）。台账登记行**不算**——真实
   * 结算发生在组批过滤点（token 删除可能失败 ⇒ 上界见 `ledgeredRowIds`）。
   */
  cancelled: boolean;
  /** 未取消 / 未结算的原因（auth-timeout / auth-error / unauthorized / …） */
  reason?: string;
  /** 授权事实（审计；超时 / 异常 ⇒ 无事实，fail-closed） */
  facts?: CommandAuthorizationFacts;
  /** 已从队列删除的行 id（pending 直删成功 = 真实已结算） */
  cancelledRowIds: string[];
  /** 在范围内但直删失败的行 id（保留，交下一轮处置） */
  keptRowIds: string[];
  /** 在范围内已登记台账的行 id（上界：真实结算以组批过滤点为准） */
  ledgeredRowIds: string[];
}

/** 调度 / 执行取消的公共入参 */
export interface GroupAbortCancellationParams {
  payload: QQBotIngressPayload;
  runtime: PluginRuntime;
  accountId: string;
  /**
   * 结算通道（入站句柄的 queue）。缺省 / null ⇒ 持久化不可用形态如实记录
   * （`durable-unavailable`）——调用方只在「入队成功」后调度，生产路径恒有值。
   */
  queue?: ChannelIngressQueue<QQBotIngressPayload> | null;
  /** 授权有界超时（缺省 `ABORT_AUTH_TIMEOUT_MS`；测试可注入更小值） */
  authTimeoutMs?: number;
  /** 授权后队列读有界超时（缺省 `ABORT_QUEUE_READ_TIMEOUT_MS`；测试可注入更小值） */
  queueReadTimeoutMs?: number;
  /** 授权解析器（缺省统一契约；测试注入延迟 / 超时 / 失败形态） */
  resolveAuthorization?: typeof resolveCommandAuthorizationAsync;
  log?: PluginLogger;
}

/**
 * 入队后的授权中断调度：举闸 → 有界授权 → 结算 → 落闸。
 *
 * 由 `enqueueGroupInbound` 在**入队成功后** fire-and-forget 调用（不 await
 * ——enqueue 热路径零 await 契约）。同步举闸（首个 await 之前）⇒ 调用返回
 * 时同 账号+群 的派发已可见闸。**永不 reject**：catch 把任何异常（授权后
 * 队列读 `listUnsettled` 等抛非瞬态错误、注入授权器同步抛错等）折算成
 * fail-closed 结论（WARN 脱敏日志 + `reason: 'cancel-error'`，一行不删），
 * 闸门在 finally 释放——调用方 `void` 本函数 ⇒ 不会产生 unhandledRejection
 * （宿主默认分支会退出进程；仓库惯例同 `access-notice.ts` withNoticeTimeout）。
 */
export async function scheduleGroupAbortCancellation(
  params: GroupAbortCancellationParams,
): Promise<GroupAbortCancellationOutcome | null> {
  // 非潜在中断请求 ⇒ 无闸无调度（同步短路，零开销）
  if (params.payload.abortPending !== true) return null;
  const key = abortGateKey(params.accountId, params.payload.groupOpenid);
  acquireAbortGate(key);
  try {
    const outcome = await runGroupAbortCancellation(params);
    if (outcome.evaluated) {
      params.log?.debug(
        `[ingress] abort intake processed account=${params.accountId} cancelled=${outcome.cancelled} deleted=${outcome.cancelledRowIds.length} ledger=${outcome.ledgeredRowIds.length} kept=${outcome.keptRowIds.length}${outcome.reason ? ` reason=${outcome.reason}` : ''}`,
      );
    }
    return outcome;
  } catch (err) {
    // 封口：调度是 fire-and-forget ⇒ 任何 rejection 都会成为 unhandledRejection
    // （宿主 unhandled-rejections 默认分支 = 退出进程）。授权之后才用的队列读
    // 抛错 / 注入授权器同步抛错等一律 fail-closed：一行不删、闸门由 finally
    // 释放、队列继续。日志标识经 shortId 脱敏（不落完整 openid / 群 id）。
    params.log?.warn(
      `[ingress] abort cancel scheduling failed ⇒ fail-closed：不取消任何消息、闸门释放 sender=${shortId(params.payload.senderId)} group=${shortId(params.payload.groupOpenid)}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return {
      evaluated: true,
      cancelled: false,
      reason: 'cancel-error',
      cancelledRowIds: [],
      keptRowIds: [],
      ledgeredRowIds: [],
    };
  } finally {
    releaseAbortGate(key);
  }
}

/** 授权竞速的中间结论 */
type AuthAttempt =
  | { kind: 'settled'; facts: CommandAuthorizationFacts }
  | { kind: 'rejected'; error: unknown }
  | { kind: 'timeout' };

/** 有界竞速：授权结算 vs 超时。attempt 已映射 reject ⇒ 不产生未处理拒绝。 */
async function raceAuthDeadline(attempt: Promise<AuthAttempt>, timeoutMs: number): Promise<AuthAttempt> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<AuthAttempt>((resolve) => {
    // 刻意不 unref：超时是 fail-closed 的触发器，必须真正触发（unref 会让
    // 「无其他事件」时定时器饿死 ⇒ 调用方永久悬挂，裁定 #4 的「有界」失守）。
    timer = setTimeout(() => resolve({ kind: 'timeout' }), timeoutMs);
  });
  try {
    return await Promise.race([attempt, deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * 授权后的队列读有界竞速：读悬挂 ⇒ 超时后按读失败外抛——由
 * `scheduleGroupAbortCancellation` 的 catch 折算 fail-closed、finally 落闸
 * （与「读抛错」同一条封口路径，闸门必然释放）。定时器刻意不 unref（同
 * `raceAuthDeadline`：超时必须真正触发）；输掉竞速的一侧稍后 reject 时挂
 * no-op catch 封口，不产生 unhandledRejection。
 */
async function raceQueueReadDeadline<T>(read: () => Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`abort queue read timeout (${timeoutMs}ms) ⇒ fail-closed`)), timeoutMs);
  });
  deadline.catch(() => {});
  const attempt = read();
  attempt.catch(() => {});
  try {
    return await Promise.race([attempt, deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * 对一条（已入队的）群消息执行中断授权与取消。
 *
 * 只对「可信来源的中断请求」生效；其余原样返回 `evaluated: false`。
 * 本函数不持闸（闸门由调度器 acquire/finally 释放），队列读失败等异常可
 * 外抛 ⇒ 由 `scheduleGroupAbortCancellation` 的 catch 封口折算 fail-closed。
 */
export async function runGroupAbortCancellation(
  params: GroupAbortCancellationParams,
): Promise<GroupAbortCancellationOutcome> {
  const { payload, runtime, accountId, log } = params;
  const empty: GroupAbortCancellationOutcome = {
    evaluated: false,
    cancelled: false,
    cancelledRowIds: [],
    keptRowIds: [],
    ledgeredRowIds: [],
  };

  // ① 同步判定（统一契约；正文 = 载荷冻结的清洗后正文）
  const decision = evaluateCommandIntake({
    text: payload.content,
    source: 'current-text',
    mentions: Array.isArray(payload.mentions) ? (payload.mentions as CommandMentionEntry[]) : undefined,
    rawEventType: payload.rawEventType,
    receivedAtMs: payload.receivedAtMs,
    cancellationCapability: GROUP_ABORT_CANCEL_CAPABILITY,
    scope: {
      chatType: 'group',
      accountId,
      senderId: payload.senderId,
      groupId: payload.groupOpenid,
    },
  });
  if (!decision.abortIntent.requested || !decision.trust.trusted) {
    return { ...empty, reason: decision.trust.reason ?? 'not-abort-intent' };
  }

  // ② 异步授权（有界超时；群聊严格 fail-closed；能力注入 ⇒ 群聊可表达可取消）
  const cfg = (getAdapters(runtime).getConfig?.() ?? {}) as Record<string, unknown>;
  const resolveAuth = params.resolveAuthorization ?? resolveCommandAuthorizationAsync;
  const authTimeoutMs = params.authTimeoutMs ?? ABORT_AUTH_TIMEOUT_MS;
  const authParams = {
    ctx: {
      Provider: 'qqbot',
      Surface: 'qqbot',
      From: payload.groupOpenid,
      To: payload.groupOpenid,
      AccountId: accountId,
      SenderId: payload.senderId,
      ChatType: 'group',
    },
    cfg,
    decision,
    channelAdmission: readPayloadChannelAdmission(payload),
    cancellationCapability: GROUP_ABORT_CANCEL_CAPABILITY,
  };
  const attempt: Promise<AuthAttempt> = resolveAuth(authParams).then(
    (facts): AuthAttempt => ({ kind: 'settled', facts }),
    (error: unknown): AuthAttempt => ({ kind: 'rejected', error }),
  );
  const raced = await raceAuthDeadline(attempt, authTimeoutMs);
  if (raced.kind === 'timeout') {
    // fail-closed：结果不确定 ⇒ 不授权、不取消、不阻塞。迟到续体只记日志
    // ——它拿不到队列访问权，物理上不可能产生副作用（裁定 #4）。
    log?.warn(
      `[ingress] abort auth timeout (${authTimeoutMs}ms) ⇒ fail-closed：不取消任何消息、队列继续 sender=${shortId(payload.senderId)} group=${shortId(payload.groupOpenid)}`,
    );
    void attempt.then((r) => {
      log?.debug(
        `[ingress] abort auth 迟到${r.kind === 'settled' ? '结果' : '失败'}已丢弃（超时后无副作用）sender=${shortId(payload.senderId)} group=${shortId(payload.groupOpenid)}`,
      );
    });
    return { ...empty, evaluated: true, reason: 'auth-timeout' };
  }
  if (raced.kind === 'rejected') {
    log?.warn(
      `[ingress] abort auth 失败 ⇒ fail-closed：不取消任何消息 account=${accountId}: ${raced.error instanceof Error ? raced.error.message : String(raced.error)}`,
    );
    return { ...empty, evaluated: true, reason: 'auth-error' };
  }
  const facts = raced.facts;
  if (!facts.cancellation.eligible) {
    log?.info(
      `[ingress] abort not cancellable sender=${shortId(payload.senderId)} group=${shortId(payload.groupOpenid)} reason=${facts.cancellation.reason ?? facts.abortIntent.reason ?? 'unknown'}（保留全部待提交消息）`,
    );
    return {
      evaluated: true,
      cancelled: false,
      reason: facts.cancellation.reason ?? facts.abortIntent.reason,
      facts,
      cancelledRowIds: [],
      keptRowIds: [],
      ledgeredRowIds: [],
    };
  }

  // ③ 结算通道（降级 / 退避窗口 ⇒ 无插件侧队列可取消，如实记录）
  const queue = params.queue;
  if (!queue) {
    log?.info(
      `[ingress] authorized abort but durable ingress unavailable account=${accountId}（直发降级：无插件侧队列可取消）`,
    );
    return { ...empty, evaluated: true, reason: 'durable-unavailable', facts };
  }

  // ④ 扫在途行（listUnsettled 一次读齐；缺该方法的老实现退化为分别读）。
  //    读有界（终审低风险项）：listUnsettled / listPending 悬挂 ⇒ 超时按读
  //    失败外抛 ⇒ 调度器折算 fail-closed（一行不删）、finally 落闸——悬挂的
  //    队列读不得把该群的每批派发拖到等闸硬上限。
  const cutoffMs = decision.order.receivedAtMs;
  const abortScope = {
    accountId,
    groupId: payload.groupOpenid,
    senderId: payload.senderId,
    receivedAtMs: cutoffMs,
  };
  let pending: ChannelIngressQueueRecord<QQBotIngressPayload>[] = [];
  let claims: QQBotIngressClaim[] = [];
  const readTimeoutMs = params.queueReadTimeoutMs ?? ABORT_QUEUE_READ_TIMEOUT_MS;
  const listUnsettled = queue.listUnsettled;
  if (typeof listUnsettled === 'function') {
    const unsettled = await raceQueueReadDeadline(() => listUnsettled.call(queue), readTimeoutMs);
    pending = [...(unsettled.pending ?? [])];
    claims = [...(unsettled.claims ?? [])];
  } else {
    const legacy = await raceQueueReadDeadline(
      async () => ({ pending: await queue.listPending({ orderBy: 'received' }), claims: await queue.listClaims() }),
      readTimeoutMs,
    );
    pending = [...legacy.pending];
    claims = [...legacy.claims];
  }

  const cancelledRowIds: string[] = [];
  const keptRowIds: string[] = [];
  // ⑤ pending 行：官方 delete 直删（仅 pending 可删）；失败 ⇒ 保留并如实记录
  for (const row of pending) {
    if (!isWithinAbortCancelScope(row.payload, abortScope)) continue;
    let ok = false;
    try {
      ok = (await queue.delete(row.id)) === true;
    } catch {
      ok = false;
    }
    if (ok) cancelledRowIds.push(row.id);
    else keptRowIds.push(row.id);
  }
  // ⑥ 本进程已领取未提交的行：只登记台账（不持他批 token，删除由
  //    owning 批次在派发前用自己的 claim token 结算）
  const ledgeredRowIds: string[] = [];
  for (const c of claims) {
    if (!isWithinAbortCancelScope(c.payload, abortScope)) continue;
    pruneLedger(Date.now());
    cancelLedger.set(c.id, Date.now());
    ledgeredRowIds.push(c.id);
  }

  log?.info(
    `[ingress] authorized abort cancel sender=${shortId(payload.senderId)} group=${shortId(payload.groupOpenid)} deleted=${cancelledRowIds.length} ledgerHeld=${ledgeredRowIds.length}${keptRowIds.length ? ` deleteFailed=${keptRowIds.length}` : ''}（ledgerHeld 为上界：真实结算以组批过滤点为准）`,
  );
  const settled = cancelledRowIds.length > 0;
  return {
    evaluated: true,
    cancelled: settled,
    reason: settled
      ? undefined
      : ledgeredRowIds.length > 0
        ? 'ledgered-pending-settlement'
        : keptRowIds.length > 0
          ? 'delete-failed'
          : 'nothing-in-scope',
    facts,
    cancelledRowIds,
    keptRowIds,
    ledgeredRowIds,
  };
}

/** 载荷冻结的准入快照 → 授权入参（与 dispatch.ts readChannelAdmission 同款语义） */
function readPayloadChannelAdmission(
  payload: QQBotIngressPayload,
): { admitted: boolean; reason?: string } {
  const stored = payload.channelAdmission;
  if (!stored || typeof stored !== 'object') {
    return { admitted: false, reason: 'admission-unknown' };
  }
  return {
    admitted: stored.admitted === true,
    ...(typeof stored.reason === 'string' ? { reason: stored.reason } : {}),
  };
}

/** 取消范围的行级判据（纯函数，测试可独立消费） */
export function isWithinAbortCancelScope(payload: QQBotIngressPayload, abort: {
  accountId: string;
  groupId: string;
  senderId: string;
  receivedAtMs: number;
}): boolean {
  return (
    payload.accountId === abort.accountId &&
    payload.groupOpenid === abort.groupId &&
    payload.senderId === abort.senderId &&
    typeof payload.receivedAtMs === 'number' &&
    payload.receivedAtMs < abort.receivedAtMs &&
    payload.bypass !== true &&
    payload.abortPending !== true &&
    // 旧行缺少旁路标记时也不能删除独立命令。
    !payload.content.trimStart().startsWith('/') &&
    !isAbortRequestText(payload.content.trim())
  );
}

/** 测试用：清空取消台账与授权闸门 */
export function resetGroupAbortCancelStateForTest(): void {
  cancelLedger.clear();
  abortGates.clear();
}
