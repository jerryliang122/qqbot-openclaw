/**
 * 私聊中断取消台账（issue #263 任务 B）
 *
 * ## 为什么必须有
 *
 * 私聊防抖器把同一发送者的连续消息**攒进一个窗口**再提交一次。窗口内用户
 * 又发来一条中断（「stop」/「/stop」/「停止」）时，框架 debouncer 的旁路
 * 语义是「**先冲刷同 key 的 pending buffer，再执行旁路项**」⇒ A、B 会被
 * **先提交**给框架，中断请求后到 ⇒ 用户明明喊了停，旧消息还是跑了。
 *
 * 本模块给出**逐项**取消口径（对齐任务 A 冻结契约 `command-intake.ts`）：
 *
 * - **只取消「普通消息」**（`ordinary`）：斜杠命令、ask_user 交互答案、
 *   中断请求本身一律独立提交，不被取消——分类在**入队前同步**完成
 *   （`classifyC2CAbortItem` 纯同步），判据只来自契约的
 *   `CommandIntakeDecision`（candidate / abortIntent / trust）；
 * - **只取消「中断到达之前」且尚未提交的普通消息**：到达先后以**本地到达戳**
 *   为权威（`arrival-stamp.ts` 单一实现，issue #156），同一毫秒用进程内单调
 *   到达序兜底；中断**之后**到达的消息（如 C）永不落入取消集合；
 * - **跨账号 / 跨发送者互不影响**：台账按防抖 key
 *   （`qqbot:{accountId}:c2c:{senderId}`）分键；
 * - **授权不确定 ⇒ fail-closed**：未授权 / 授权异常 / 授权超时 ⇒ 取消集合
 *   为空 ⇒ 照常派发（不删消息、不伪造回执、不清队列）。
 *
 * ## 为什么**不用** SDK 的 `cancelKey`
 *
 * `cancelKey` 是**按键**取消：同时清掉该 key 的 pending buffer **与全部
 * immediate 队列项**（SDK `inbound-debounce` 实测：`cancelKey` 遍历
 * `buffersByKey` 与 `immediateBatches` 逐批 `cancelItems`）——排队中的独立
 * 命令、ask_user 答案、中断**之后**刚到的消息都会被一起丢掉，违反
 * 「消息误删」红线。本模块只做**逐项**取消：`onFlush` 阶段按项过滤，
 * 被取消项的等待者由防抖器的 `settleItems` 释放。
 *
 * ## 时序（入队前禁止 await）
 *
 * - **同步分类与登记**（`classifyC2CAbortItem` / `trackC2CAbortPendingItem` /
 *   `registerC2CAbortRequest`）必须在 `debouncer.enqueue` 之前完成——旁路项
 *   的 enqueue 同步前缀就会冲刷旧 buffer，`onFlush` 必须能看到本次中断的
 *   登记；且入队路径任何 `await` 都会打乱到达戳与排序；
 * - **异步授权**（契约 `resolveCommandAuthorizationAsync`，封装 SDK 同名原语）
 *   在登记时**启动**但**不 await**；`onFlush` 返回的 completion 先过授权
 *   闸门（`takeC2CAbortPlan().gate`，有界——每条中断记录自带
 *   `authTimeoutMs` 超时兜底，闸门绝不悬挂），再按结论过滤。
 *
 * ## 取消状态机的边界（「何时不能再撤回」）
 *
 * - `onFlush` 同步前缀取出计划（项移出台账）之后，该项的命运只在
 *   「闸门 → 过滤」这一段内可改：闸门结算时**未派发**的项可取消；
 * - 一旦 `resolve()` 返回后走 `dispatchItem`，项已进入框架派发链——
 *   **不可再撤回**（框架 lane 已接纳的 turn 由框架的插嘴/abort 语义接管，
 *   不在本模块职责内）；
 * - 闸门超时先到 ⇒ 该中断按 fail-closed **定案**（晚到的真实授权结论不再
 *   改写已派发的项）。
 *
 * ## 依赖面
 *
 * 只依赖 `command-intake.ts`（任务 A 的冻结契约）与 `utils/`；**不 import**
 * 任何 `ingress-*` / `../dispatch/` 模块——保持零依赖即无环
 * （`tests/ingress-boundary.test.ts` 锁 `inbound-debounce.ts` 的引用面）。
 * 授权所需的 `ctx` / `cfg` / `channelAdmission` / 取消能力全部由调用方
 * （`inbound-debounce.ts`）注入，本模块不自造事实。
 */
import type { PluginLogger } from '../utils/plugin-logger.js';
import { shortId } from '../utils/redaction.js';
import { sharedState } from '../utils/shared-state.js';
import type {
  CommandAuthorizationCtx,
  CommandAuthorizationFacts,
  CommandCancellationCapability,
  CommandIntakeDecision,
} from './command-intake.js';
import { resolveCommandAuthorizationAsync } from './command-intake.js';

// ── 类型 ────────────────────────────────────────────────────────────────

/**
 * 一条 c2c 入站项的分类——决定它**能否被中断取消**。
 *
 * | 类别 | 含义 | 可被取消 |
 * |---|---|---|
 * | `ordinary` | 普通消息（非命令、非交互答案、非中断） | ✅ 唯一可取消类别 |
 * | `command` | 斜杠命令候选 | ❌ 独立提交 |
 * | `interaction-answer` | ask_user 待答期间的作答文本 | ❌ 独立提交 |
 * | `abort-request` | 中断请求本身 | ❌ 及时转交框架 |
 */
export type C2CAbortItemKind = 'ordinary' | 'command' | 'interaction-answer' | 'abort-request';

/** 分类结论 */
export interface C2CAbortItemFacts {
  kind: C2CAbortItemKind;
  /** 是否命中中断意图（可信来源才可能为 true；命令候选可与中断并存，如 /stop） */
  abortRequested: boolean;
  /** 命令正文（审计用） */
  commandBody?: string;
}

/** 授权器（默认走契约 `resolveCommandAuthorizationAsync`；测试可替换） */
export type C2CAbortAuthorizer = (params: {
  ctx: CommandAuthorizationCtx;
  cfg: unknown;
  decision: CommandIntakeDecision;
  channelAdmission: { admitted: boolean; reason?: string };
  cancellationCapability?: CommandCancellationCapability;
}) => Promise<CommandAuthorizationFacts>;

/** 冲刷阶段的取消计划 */
export interface C2CAbortPlan {
  /** 闸门：授权结算（有界，绝不悬挂）——调用方必须 `await` 后再取 `resolve()` */
  gate: Promise<void>;
  /** 结算后取「被取消的项」身份集合（未授权 ⇒ 空集 ⇒ 照常派发） */
  resolve: () => Set<object>;
}

/** 一条待提交项（台账镜像 SDK 的 pending buffer） */
interface C2CAbortPendingEntry {
  /** 项身份（item 对象本身） */
  ref: object;
  /** 到达序（进程内单调递增，仅用于同一毫秒的次序兜底） */
  seq: number;
  /** 本地到达时刻（排序权威） */
  receivedAtMs: number;
  /** 分类 */
  kind: C2CAbortItemKind;
}

/** 一次中断请求的授权结论（fail-closed 口径） */
export interface C2CAbortDecision {
  /** 发送者是否有权据此取消待提交消息 */
  authorized: boolean;
  /** 未授权 / 异常 / 超时的原因（审计用） */
  reason?: string;
}

/** 一次中断请求的台账记录 */
interface C2CAbortRecord {
  /** 进程内单调 id（审计用） */
  id: number;
  seq: number;
  receivedAtMs: number;
  /** 已定案的最终结论（未定案时为 undefined；先到先定案） */
  decision?: C2CAbortDecision;
  /** 定案 promise（**永不 reject**；自带超时兜底） */
  promise: Promise<C2CAbortDecision>;
}

/** 单个防抖 key 的台账 */
interface C2CAbortKeyState {
  /** 尚未冲刷的待提交项 */
  pending: C2CAbortPendingEntry[];
  /** 该键上的中断请求（按登记序） */
  aborts: C2CAbortRecord[];
}

/** 进程级台账（跨模块实例共享，见 `utils/shared-state.ts`） */
interface C2CAbortLedgerState {
  /** 到达序计数器 */
  seq: number;
  /** 中断记录 id 计数器 */
  recordId: number;
  /** 防抖 key → 台账 */
  keys: Map<string, C2CAbortKeyState>;
  /** 授权器替换（测试钩子） */
  authorizer: C2CAbortAuthorizer | null;
  /** 授权等待上限（毫秒） */
  authTimeoutMs: number;
}

/** 授权等待上限：超过 ⇒ 该中断按 fail-closed 定案（保留消息、照常派发） */
export const DEFAULT_C2C_ABORT_AUTH_TIMEOUT_MS = 5_000;

/**
 * 进程级台账——**必须**走 `sharedState`：插件可能被加载两次（jiti / 二次
 * 加载产生另一个模块实例），台账分裂 ⇒ 中断请求看不见另一个实例入队的
 * 待提交消息 ⇒ 取消静默失效。
 */
const ledger = sharedState('c2cAbortLedger.state', () => ({
  seq: 0,
  recordId: 0,
  keys: new Map<string, C2CAbortKeyState>(),
  authorizer: null as C2CAbortAuthorizer | null,
  authTimeoutMs: DEFAULT_C2C_ABORT_AUTH_TIMEOUT_MS,
}));

// ── 同步分类（入队前、无 await）─────────────────────────────────────────

/**
 * 分类一条 c2c 入站项（**纯同步、无 await**）。
 *
 * 判据**只**来自任务 A 冻结契约的同步判定结论，不自写触发词表：
 * - 来源不可信（`trust.trusted === false`，交互答案 / 转写 / 引用 / 附件名）
 *   ⇒ `interaction-answer`——契约已保证这些来源**不产生**中断意图与命令候选；
 * - 命令候选（`candidate`）⇒ `command`——但 `abortRequested` 仍按契约记录
 *   （`/stop` 既是命令又是中断：独立提交、**可以**取消它之前到达的普通消息）；
 * - 中断意图（`abortIntent.requested`，SDK `isAbortRequestText` 全量触发词）
 *   ⇒ `abort-request`；
 * - 其余 ⇒ `ordinary`（唯一可被取消的类别）。
 */
export function classifyC2CAbortItem(decision: CommandIntakeDecision): C2CAbortItemFacts {
  if (decision.trust.trusted !== true) {
    return { kind: 'interaction-answer', abortRequested: false };
  }
  const abortRequested = decision.abortIntent.requested === true;
  if (decision.candidate) {
    return {
      kind: 'command',
      abortRequested,
      ...(decision.commandBody !== undefined ? { commandBody: decision.commandBody } : {}),
    };
  }
  if (abortRequested) return { kind: 'abort-request', abortRequested: true };
  return { kind: 'ordinary', abortRequested: false };
}

/** 取下一个到达序（进程内单调递增；同一毫内的次序兜底） */
export function nextC2CAbortSeq(): number {
  return (ledger.seq += 1);
}

// ── 台账登记（同步）─────────────────────────────────────────────────────

function getKeyState(key: string): C2CAbortKeyState {
  let state = ledger.keys.get(key);
  if (!state) {
    state = { pending: [], aborts: [] };
    ledger.keys.set(key, state);
  }
  return state;
}

/**
 * 登记一条待提交项（入队后、`debouncer.enqueue` 前调用）。
 *
 * 只登记**将要进缓冲区**的项（旁路项不经缓冲、不会出现在任何 flush 里，
 * 登记了只会滞留台账）。台账是 SDK pending buffer 的**镜像**：只有台账里的
 * 项才可能在中断到达时被逐项取消。
 */
export function trackC2CAbortPendingItem(params: {
  key: string;
  ref: object;
  seq: number;
  receivedAtMs: number;
  kind: C2CAbortItemKind;
}): void {
  getKeyState(params.key).pending.push({
    ref: params.ref,
    seq: params.seq,
    receivedAtMs: params.receivedAtMs,
    kind: params.kind,
  });
}

/**
 * 登记一次中断请求并**启动异步授权**（同步登记、异步结算、不 await）。
 *
 * 授权走契约 `resolveCommandAuthorizationAsync`（异常 ⇒ 契约已 fail-closed；
 * 授权器再抛错 ⇒ 本模块再兜一层 fail-closed）。结论：
 * - `facts.abortIntent.cancellable === true`（来源可信 ∧ 已授权 ∧ 能力支持）
 *   ⇒ 该中断可取消它之前到达的普通消息；
 * - 其余（未授权 / 异常 / 超时）⇒ 一律不取消。
 *
 * 每条记录自带 `authTimeoutMs` 超时兜底：超时先到 ⇒ 按 fail-closed **定案**
 * （晚到的真实结论不再改写）——闸门因此**绝不悬挂**，键状态也不会因授权
 * 挂死而泄漏。
 */
export function registerC2CAbortRequest(params: {
  key: string;
  accountId: string;
  senderId: string;
  seq: number;
  receivedAtMs: number;
  decision: CommandIntakeDecision;
  ctx: CommandAuthorizationCtx;
  cfg: unknown;
  channelAdmission: { admitted: boolean; reason?: string };
  /** 渠道取消能力（注入真实能力；私聊逐项取消已实现 ⇒ { supported: true }） */
  cancellationCapability: CommandCancellationCapability;
  log?: PluginLogger;
}): void {
  const state = getKeyState(params.key);
  const record: C2CAbortRecord = {
    id: (ledger.recordId += 1),
    seq: params.seq,
    receivedAtMs: params.receivedAtMs,
    promise: Promise.resolve<C2CAbortDecision>({ authorized: false, reason: 'not-evaluated' }),
  };
  state.aborts.push(record);

  // 先到先定案：超时兜底与真实结算竞争，谁先到谁定案（幂等）。
  const settle = (decision: C2CAbortDecision): C2CAbortDecision => {
    if (!record.decision) {
      record.decision = decision;
      cleanupKeyState(params.key);
    }
    return record.decision!;
  };
  const authorizer = ledger.authorizer ?? defaultAuthorizer;
  const realSettle = authorizer({
    ctx: params.ctx,
    cfg: params.cfg,
    decision: params.decision,
    channelAdmission: params.channelAdmission,
    cancellationCapability: params.cancellationCapability,
  }).then(
    (facts) =>
      settle({
        authorized: facts.abortIntent.cancellable === true,
        ...(facts.abortIntent.cancellable
          ? {}
          : { reason: facts.abortIntent.reason ?? facts.cancellation.reason ?? 'not-authorized' }),
      }),
    (): C2CAbortDecision => settle({ authorized: false, reason: 'fail-closed' }),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutSettle = new Promise<C2CAbortDecision>((resolve) => {
    timer = setTimeout(() => resolve(settle({ authorized: false, reason: 'auth-timeout' })), ledger.authTimeoutMs);
    timer.unref?.();
  });
  // 定案 promise **永不 reject**（授权器抛错已兜一层；timeoutSettle 不 reject）
  record.promise = Promise.race([realSettle, timeoutSettle]).finally(() => {
    if (timer) clearTimeout(timer);
  });

  params.log
    ?.child('inbound-debounce')
    ?.info(
      `[inbound-debounce] c2c abort request registered sender=${shortId(params.senderId)} trigger=${JSON.stringify(params.decision.abortIntent.trigger ?? '')}`,
    );
}

// ── 冲刷阶段：取消计划 ──────────────────────────────────────────────────

/**
 * 取冲刷的取消计划（**同步**，在 onFlush 前缀里调用）。
 *
 * - 把已冲刷的项移出台账（取消资格只在「计划取出 → 闸门结算」这段内有效；
 *   计划一旦取出，晚于本次冲刷的任何事都改变不了这些项的归属）；
 * - 找出「普通消息 ∧ 在某次中断到达之前」的候选；
 * - 返回闸门（授权定案，有界）与结算后的取消集合。
 *
 * 没有候选 ⇒ 返回 null（本次冲刷与中断无关，行为与无台账一致）。
 */
export function takeC2CAbortPlan(params: { key: string; refs: readonly object[] }): C2CAbortPlan | null {
  const state = ledger.keys.get(params.key);
  if (!state) return null;

  const byRef = new Map(state.pending.map((p) => [p.ref, p]));
  const flushed = new Set(params.refs);
  const flushedEntries = params.refs
    .map((ref) => byRef.get(ref))
    .filter((e): e is C2CAbortPendingEntry => !!e);
  state.pending = state.pending.filter((p) => !flushed.has(p.ref));

  const candidates = flushedEntries.filter(
    (entry) => entry.kind === 'ordinary' && state.aborts.some((r) => arrivesBefore(entry, r)),
  );
  if (candidates.length === 0) {
    cleanupKeyState(params.key);
    return null;
  }

  // 只等「对本批候选有管辖权」的中断记录定案（每条记录自带超时兜底，
  // Promise.all 有界 ⇒ 闸门绝不悬挂）。
  const applicable = state.aborts.filter((r) => candidates.some((c) => arrivesBefore(c, r)));
  const gate: Promise<void> = Promise.all(applicable.map((r) => r.promise)).then(
    () => undefined,
    () => undefined,
  );
  return {
    gate,
    resolve: () => {
      const cancelled = new Set<object>();
      for (const c of candidates) {
        if (applicable.some((r) => arrivesBefore(c, r) && r.decision?.authorized === true)) {
          cancelled.add(c.ref);
        }
      }
      cleanupKeyState(params.key);
      return cancelled;
    },
  };
}

// ── 内部 ────────────────────────────────────────────────────────────────

/** 默认授权器：契约 `resolveCommandAuthorizationAsync`（任务 A 的冻结契约） */
async function defaultAuthorizer(params: {
  ctx: CommandAuthorizationCtx;
  cfg: unknown;
  decision: CommandIntakeDecision;
  channelAdmission: { admitted: boolean; reason?: string };
  cancellationCapability?: CommandCancellationCapability;
}): Promise<CommandAuthorizationFacts> {
  return resolveCommandAuthorizationAsync(params);
}

/**
 * 「项是否在中断请求之前到达」——**本地到达戳**为权威（issue #156），
 * 同一毫秒用到达序（进程内单调递增）兜底。
 */
function arrivesBefore(
  item: { seq: number; receivedAtMs: number },
  record: { seq: number; receivedAtMs: number },
): boolean {
  if (item.receivedAtMs !== record.receivedAtMs) return item.receivedAtMs < record.receivedAtMs;
  return item.seq < record.seq;
}

/** 键状态清理：没有待提交项且授权都已定案 ⇒ 丢弃（防长期运行累积） */
function cleanupKeyState(key: string): void {
  const state = ledger.keys.get(key);
  if (!state) return;
  if (state.pending.length > 0) return;
  if (state.aborts.some((r) => !r.decision)) return;
  ledger.keys.delete(key);
}

// ── 测试钩子 ────────────────────────────────────────────────────────────

/** 替换授权器（测试用；传 null 恢复默认） */
export function _setC2CAbortAuthorizerForTest(authorizer: C2CAbortAuthorizer | null): void {
  ledger.authorizer = authorizer;
}

/** 覆盖授权等待上限（测试用；用于制造「授权超时」） */
export function _setC2CAbortAuthTimeoutForTest(ms: number): void {
  ledger.authTimeoutMs = ms;
}

/** 清空台账（测试用） */
export function resetC2CAbortLedgerForTest(): void {
  ledger.keys.clear();
  ledger.authorizer = null;
  ledger.authTimeoutMs = DEFAULT_C2C_ABORT_AUTH_TIMEOUT_MS;
}
