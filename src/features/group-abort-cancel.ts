/**
 * 群聊**经授权中断**的入队期取消（issue #263 任务 C）。
 *
 * ## 取消时机：入队期，不是派发期
 *
 * 中断行在**入队时**（`enqueueDurableGroupInbound`）就地授权并取消——
 * 这是唯一能赶上「已领取未提交」窗口的时机：派发期处理时，中断前的批次
 * 早已开始派发（提交中），为时已晚。入队路径本身允许 await（事件处理器
 * 一直 await 本入口），SDK 异步授权在此处结算。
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
 *    领取）⇒ 保留，交由台账/下一轮处置。
 * 2. **已领取未提交（本进程 claim、批次尚未派发）**：写进程内**取消台账**；
 *    组批器（`ingress-batcher.ts`）派发前二次过滤，命中行**不派发**，并用
 *    **自己的 claim token** 经官方 `delete(claim)` 结算。中断方不持他批的
 *    token ⇒ 这里只登记、不删除（删除也拦不住已在派发的内存批次）。
 * 3. **提交中（onDeferred，派发已启动 / turn 已交回复车道）**：**不可取消**
 *    ——内存派发已越过过滤点，删除队列行不能撤回已提交的 turn。如实保留。
 * 4. **框架已接管（onAdopted，tombstone）**：**不可取消**——取消范围归核心
 *    （共享会话已提交任务的停止由核心裁决），插件不越界。
 *
 * 2 的已知缺口（如实记录，不谎报成功）：台账是进程内的—— owning 批次
 * **崩溃在过滤点之前** ⇒ 重启后台账丢失，行会在租约到期后按原批次重派；
 * **跨进程 claim** ⇒ 本进程台账不可见，同样重派。复现步骤见
 * `tests/group-abort-cancel.test.ts` 与 PR 说明。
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
 * `resolveCommandAuthorizationAsync`，群聊按发送者严格 fail-closed
 * （owner 名单 / 发送者名单，无依据 ⇒ 拒绝）。**异常 / 不确定 / 未授权 ⇒
 * 一行都不删**。授权事实里的渠道准入读自载荷冻结的
 * `payload.channelAdmission`（旧行缺失 ⇒ `admission-unknown`，群聊授权
 * 本就不以准入为依据，结论不受影响）。
 */
import type { PluginRuntime } from 'openclaw/plugin-sdk';
import type { ChannelIngressQueueRecord } from 'openclaw/plugin-sdk/channel-outbound';
import {
  evaluateCommandIntake,
  resolveCommandAuthorizationAsync,
  type CommandAuthorizationFacts,
  type CommandCancellationCapability,
  type CommandMentionEntry,
} from './command-intake.js';
import { getIngressAccount, type QQBotIngressClaim } from './ingress-queue.js';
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

/** 取消结果（审计与测试观察用） */
export interface GroupAbortCancellationOutcome {
  /** 是否评估了中断意图（false = 不是可信来源的中断请求，无需处理） */
  evaluated: boolean;
  /** 是否实际产生了取消动作（删行或台账登记） */
  cancelled: boolean;
  /** 未取消的原因（未授权 / fail-closed / 能力缺失 / 无在范围行等） */
  reason?: string;
  /** 授权事实（审计） */
  facts?: CommandAuthorizationFacts;
  /** 已从队列删除的行 id（pending 直删） */
  cancelledRowIds: string[];
  /** 在范围内但保留的行 id（本进程 claim 走台账 / 并发抢领 / 删除失败） */
  keptRowIds: string[];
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
    payload.bypass !== true
  );
}

/**
 * 对一条（将入队的）群消息执行中断授权与入队期取消。
 *
 * 只对「可信来源的中断请求」生效；其余原样返回 `evaluated: false`。
 * 任何异常都不外抛——调用方（入队路径）必须继续把中断行本身入队投递。
 */
export async function runGroupAbortCancellation(params: {
  payload: QQBotIngressPayload;
  runtime: PluginRuntime;
  accountId: string;
  log?: PluginLogger;
}): Promise<GroupAbortCancellationOutcome> {
  const { payload, runtime, accountId, log } = params;
  const empty: GroupAbortCancellationOutcome = { evaluated: false, cancelled: false, cancelledRowIds: [], keptRowIds: [] };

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

  // ② 异步授权（群聊严格 fail-closed；能力注入 ⇒ 群聊可表达可取消）
  const cfg = (getAdapters(runtime).getConfig?.() ?? {}) as Record<string, unknown>;
  const facts = await resolveCommandAuthorizationAsync({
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
  });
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
    };
  }

  // ③ 排队列句柄（降级 / 退避窗口 ⇒ 无插件侧队列可取消，如实记录）
  const handle = getIngressAccount(runtime, accountId, log);
  if (!handle) {
    log?.info(
      `[ingress] authorized abort but durable ingress unavailable account=${accountId}（直发降级：无插件侧队列可取消）`,
    );
    return {
      evaluated: true,
      cancelled: false,
      reason: 'durable-unavailable',
      facts,
      cancelledRowIds: [],
      keptRowIds: [],
    };
  }

  // ④ 扫在途行（listUnsettled 一次读齐；缺该方法的老实现退化为分别读）
  const cutoffMs = decision.order.receivedAtMs;
  const abortScope = {
    accountId,
    groupId: payload.groupOpenid,
    senderId: payload.senderId,
    receivedAtMs: cutoffMs,
  };
  let pending: ChannelIngressQueueRecord<QQBotIngressPayload>[] = [];
  let claims: QQBotIngressClaim[] = [];
  if (typeof handle.queue.listUnsettled === 'function') {
    const unsettled = await handle.queue.listUnsettled();
    pending = [...(unsettled.pending ?? [])];
    claims = [...(unsettled.claims ?? [])];
  } else {
    pending = await handle.queue.listPending({ orderBy: 'received' });
    claims = await handle.queue.listClaims();
  }

  const cancelledRowIds: string[] = [];
  const keptRowIds: string[] = [];
  // ⑤ pending 行：官方 delete 直删（仅 pending 可删）；失败 ⇒ 保留
  for (const row of pending) {
    if (!isWithinAbortCancelScope(row.payload, abortScope)) continue;
    let ok = false;
    try {
      ok = await handle.queue.delete(row.id) === true;
    } catch {
      ok = false;
    }
    if (ok) cancelledRowIds.push(row.id);
    else keptRowIds.push(row.id);
  }
  // ⑥ 本进程已领取未提交的行：只登记台账（不持他批 token，删除由
  //    owning 批次在派发前用自己的 claim token 结算）
  let ledgered = 0;
  for (const c of claims) {
    if (!isWithinAbortCancelScope(c.payload, abortScope)) continue;
    pruneLedger(Date.now());
    cancelLedger.set(c.id, Date.now());
    ledgered += 1;
    keptRowIds.push(c.id);
  }

  log?.info(
    `[ingress] authorized abort cancel sender=${shortId(payload.senderId)} group=${shortId(payload.groupOpenid)} deleted=${cancelledRowIds.length} ledgerHeld=${ledgered}`,
  );
  return {
    evaluated: true,
    cancelled: cancelledRowIds.length > 0 || ledgered > 0,
    reason: cancelledRowIds.length + ledgered > 0 ? undefined : 'nothing-in-scope',
    facts,
    cancelledRowIds,
    keptRowIds,
  };
}

/** 测试用：清空取消台账 */
export function resetGroupAbortCancelStateForTest(): void {
  cancelLedger.clear();
}
