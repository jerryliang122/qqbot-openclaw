/**
 * 群聊持久化入站的**组批与派发**。
 *
 * ## 职责
 *
 * drain 领到一条队首行后，本模块负责：
 * 1. **组批**：把同 lane（同群）里已入队但未派发的消息并进本批；
 * 2. **排序**：按**本地到达时刻**排（不用平台 timestamp——RFC3339、官方
 *    示例精度只到秒且不保证投递顺序，同秒多条无法用它定序）；
 * 3. **裁剪**：沿用既有的条数 / 正文字数上限，丢弃较早的消息并留说明；
 * 4. **装配**：复用 `assembleMergedGroupBody`，正文格式与改造前逐字一致；
 * 5. **幂等**：批次指纹走 `createIngressEffectOnce`，崩溃重投不重复回复；
 * 6. **派发**：走 `dispatchToOpenClaw`，并把 drain lifecycle 接到回复车道
 *    的 turnAdoptionLifecycle 上（turn 被采纳 ⇒ claim 结算）。
 *
 * ## 忙闲判据（历史标注）
 *
 * 初代内存合批路径靠「busy 计数归零」触发冲刷（busy 挂在 dispatch promise
 * 上，turn 被框架 defer 时提前归零）；本模块靠 **durable lane claim** 判定
 * 忙闲——turn 被 defer 时 claim 仍持有。内存路径已按 #153 删除，claim
 * 口径是现行唯一实现。
 *
 * @see features/ingress-queue.ts 队列与 drain 生命周期
 * @see features/ingress-payload.ts 载荷编解码与 ctx 重建
 */

import { createHash } from 'node:crypto';
import type { MiddlewareContext, QQBotInboundMessage } from '@tencent-connect/qqbot-nodejs';
import type { PluginRuntime } from 'openclaw/plugin-sdk';
import type { ChannelIngressQueueRecord } from 'openclaw/plugin-sdk/channel-outbound';
import { createIngressEffectOnce } from 'openclaw/plugin-sdk/ingress-effect-once';
import type { ResolvedQQBotAccount } from '../types.js';
import { sharedState } from '../utils/shared-state.js';
import type { PluginLogger } from '../utils/plugin-logger.js';
import type { ProcessedAttachments } from '../middleware/attachment.js';
import { assembleMergedGroupBody } from '../dispatch/body-assembler.js';
import { dispatchToOpenClaw } from '../dispatch/index.js';
import { getAdapters } from '../adapter/resolve.js';
import { runWithRequestContext } from '../request-context.js';
import { resolveGroupConfigFromAccount, resolveQQBotAccount } from '../config.js';
import { detectEventMention } from '../utils/mention.js';
import { shortId } from '../utils/redaction.js';
import { withDetachedWebhookWork } from './detached-webhook-work.js';
import { mergeProcessedAttachments } from './inbound-debounce.js';
import {
  DEFAULT_GROUP_MERGE_MAX_BATCH_SIZE,
  GROUP_MERGE_MAX_BODY_CHARS,
  buildIngressParticipants,
} from './group-inbound-shared.js';
import { resolveGroupMergeWindowMs } from './group-merge-window.js';
import {
  groupBatchBodySizeOf,
  isGroupBatchExplicitlyWoken,
  trimGroupBatchToCapacity,
} from './group-batch-shared.js';
import {
  decodeIngressPayload,
  ingressPayloadOrderKey,
  rebuildIngressMember,
  type QQBotIngressPayload,
} from './ingress-payload.js';
import {
  buildIngressLaneKey,
  buildIngressQueueId,
  setIngressDispatchHandlers,
  type IngressAccountHandle,
  type QQBotIngressClaim,
  type QQBotIngressLifecycle,
} from './ingress-queue.js';
import {
  clearRowCancelledByAbort,
  isRowCancelledByAbort,
  waitAbortGateSettled,
} from './group-abort-cancel.js';

/** 日志缺席时的静默 logger（detached 包裹必须传 logger） */
const SILENT_INGRESS_LOG: PluginLogger = {
  info: () => {}, debug: () => {}, warn: () => {}, error: () => {},
  child: () => SILENT_INGRESS_LOG,
};

/** 幂等守卫的命名空间（**跨版本必须稳定**——改了等于放过一次重复回复） */const EFFECT_NAMESPACE = 'qqbot-group-batch';
/** 幂等记录存活时长：覆盖「副作用提交 → tombstone」的延迟 + 队列墓碑保留期 */
const EFFECT_TTL_MS = 24 * 60 * 60_000;
/** 幂等记录条数上限 */
const EFFECT_MAX_ENTRIES = 5_000;

/** 收集窗口内的重读间隔（毫秒）——窗口期内按此节奏重读 lane backlog */
const COLLECT_POLL_MS = 100;

/** 不可重试失败：重投多少次都不会变（载荷版本不认识等） */
export class NonRetryableIngressError extends Error {
  readonly reason: string;
  constructor(reason: string, message?: string) {
    super(message ?? reason);
    this.name = 'NonRetryableIngressError';
    this.reason = reason;
  }
}

/**
 * 幂等守卫（per-account 一个就够：eventId 内含 laneKey，天然跨账号不撞）。
 *
 * 挂进程级共享（sharedState('ingressEffectGuards')，机制统一收口到
 * src/utils/shared-state.ts）——与 outbound-service.ts 的 gateway 注册表
 * 同款教训（issue #15）：框架在部分执行上下文会经 jiti / 二次加载产生
 * 插件的**另一个模块实例**，模块级 Map 在两个实例里各持一份 ⇒ 幂等守卫分裂，
 * 同一批群消息会被判「未派发过」⇒ **重复派发**（用户看到重复回复）。守卫是
 * 进程级状态，所有模块实例必须看到同一份（Symbol key `openclaw-qqbot.ingressEffectGuards` 不变）。
 */
const effectGuards = sharedState<Map<string, ReturnType<typeof createIngressEffectOnce>>>('ingressEffectGuards', () => new Map());

function getEffectGuard(accountId: string): ReturnType<typeof createIngressEffectOnce> {
  const existing = effectGuards.get(accountId);
  if (existing) return existing;
  const guard = createIngressEffectOnce({
    pluginId: 'openclaw-qqbot',
    namespacePrefix: EFFECT_NAMESPACE,
    ttlMs: EFFECT_TTL_MS,
    stateMaxEntries: EFFECT_MAX_ENTRIES,
  });
  effectGuards.set(accountId, guard);
  return guard;
}

/** 仅供测试观察：返回某账号的幂等守卫（验证 globalThis 桥跨模块实例共享用；照 `_resetAdaptersCache` 先例） */
export function _getEffectGuardForTest(accountId: string): ReturnType<typeof createIngressEffectOnce> {
  return getEffectGuard(accountId);
}

/** 批次成员（一条待派发的群消息） */
export interface BatchMember {
  payload: QQBotIngressPayload;
  /** 该成员对应的 claim（队首行由 drain 持有，其余是我们自己领的） */
  claim: QQBotIngressClaim | null;
}

/**
 * 该条消息是否"明确在叫 bot"（@ / 引用 bot / 称呼唤醒）。
 *
 * 判定管线收进共享模块 [`group-batch-shared.ts`](./group-batch-shared.ts)
 * （唯一实现家，canonical 口径 = durable 快照侧，issue #147 B1；历史上曾
 * 与内存回落路径共用，该路径已按 #153 删除）；本函数保留既有导出名
 * （`tests/ingress-batch.test.ts` 消费），只做**载荷快照 → 窄入参**的适配
 * 映射。事件级 @ 判定仍走 `utils/mention.ts` 的 `detectEventMention`
 * （单一实现）。
 */
export function isExplicitlyWoken(payload: QQBotIngressPayload): boolean {
  return isGroupBatchExplicitlyWoken({
    mentionState: payload.mention,
    nameMentioned: payload.nameMentioned,
    eventMentioned: detectEventMention({
      eventType: payload.rawEventType,
      mentions: payload.mentions as Array<{ is_you?: boolean }> | undefined,
    }),
  });
}

/** 批次成员 → 正文体量窄入参（canonical：平台原始正文 `rawContent`） */
function batchMemberBodySizeOf(member: BatchMember): number {
  const processed = member.payload.processedAttachments as ProcessedAttachments | undefined;
  return groupBatchBodySizeOf({
    rawContent: member.payload.rawContent,
    voiceText: processed?.voiceText,
    otherInfo: processed?.otherInfo,
  });
}

/**
 * 按容量上限裁剪批次：保留**最新**的消息，超限的较早消息被丢弃。
 *
 * 裁剪循环收进共享模块（唯一实现家；单条超限仍保留）；本函数保留既有
 * 导出名（`tests/ingress-batch.test.ts` 消费），只做成员适配。
 */
export function trimToCapacity(
  members: BatchMember[],
  maxBatchSize: number,
  maxBodyChars: number,
): { kept: BatchMember[]; dropped: number } {
  return trimGroupBatchToCapacity({
    items: members,
    maxBatchSize,
    maxBodyChars,
    bodySizeOf: batchMemberBodySizeOf,
  });
}

/**
 * 批次指纹：跨重投必须**完全一致**（幂等守卫的 key）。
 *
 * 指纹覆盖**批内全部 messageId**（排序后的有序列表），不是只看首尾与条数。
 *
 * ⚠️ 历史缺陷（issue #142）：此前指纹只由「laneKey + 最小/最大 messageId + 条数」
 * 拼成 ⇒ 中间成员完全不参与 ⇒ 两批**不同**的消息只要「首尾 id 与条数相同」就
 * 同指纹 ⇒ 新批次被误判为崩溃重投 ⇒ **整批群消息被静默吞掉**（不是重复发送）。
 * 现在对「排序后的完整 id 列表」取哈希 ⇒ 集合相同 ⇒ 指纹相同（幂等语义保持），
 * 集合不同 ⇒ 指纹必不同。
 *
 * 编码用「长度前缀」而非裸分隔符拼接：messageId 理论上可含分隔符，
 * 裸 join 会把 `["a,b"]` 与 `["a","b"]` 折叠成同一串。
 */
export function batchFingerprint(laneKey: string, kept: BatchMember[]): string {
  const ids = kept.map((m) => m.payload.messageId).sort();
  const encoded = ids.map((id) => `${id.length}:${id}`).join('|');
  return createHash('sha256')
    .update(`${laneKey}|${ids.length}|${encoded}`)
    .digest('hex');
}

/** 解析账号（热路径：不读盘，凭据已在账号启动时缓存） */
function resolveAccount(handle: IngressAccountHandle): ResolvedQQBotAccount {
  const cfg = (getAdapters(handle.runtime).getConfig?.() ?? {}) as never;
  return resolveQQBotAccount(cfg, handle.accountId);
}

/**
 * 合批窗口时长（毫秒）——实现下沉在 `group-merge-window.ts`
 * （**单一事实源**：无环共享模块，解析失败回落 0；历史上曾与内存合批路径
 * 共用，该路径已按 #153 删除）。此处保留既有导出（PR #151 引入的公共面，
 * 消费方仍在）。
 */
export { resolveGroupMergeWindowMs };

/**
 * 可被中止打断的等待（收集窗口用）。
 *
 * claim 被取消（进程退出 / drain dispose）时立刻返回——不让关停等满窗口。
 */
function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer);
        resolve();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

/** 读同 lane 的 pending 行（drain 提供；缺失时退化为空） */
async function readLaneBacklog(
  lifecycle: QQBotIngressLifecycle,
): Promise<readonly ChannelIngressQueueRecord<QQBotIngressPayload>[]> {
  if (typeof lifecycle.readLaneBacklog !== 'function') return [];
  try {
    const rows = await lifecycle.readLaneBacklog();
    return rows ?? [];
  } catch {
    return [];
  }
}

/** 结算额外 claim（组批时我们自己领的那些行） */
async function settleExtraClaims(
  claims: QQBotIngressClaim[],
  handle: IngressAccountHandle,
  mode: 'complete' | 'release',
): Promise<void> {
  for (const claim of claims) {
    try {
      if (mode === 'complete') await handle.queue.complete(claim);
      else await handle.queue.release(claim, { recordAttempt: false });
    } catch {
      /* 结算失败不影响主流程：残留 claim 会被 recoverStaleClaims 回收 */
    }
  }
}

/** SDK 的快速命令可直接回复，不进入回复车道。仅在没有交接时由 drain 收尾。 */
export function trackIngressHandoff(source: QQBotIngressLifecycle) {
  let handedOff = false;
  const lifecycle: QQBotIngressLifecycle = {
    ...source,
    onAdopted() { handedOff = true; return source.onAdopted(); },
    onDeferred() { handedOff = true; return source.onDeferred(); },
    onAbandoned() { handedOff = true; return source.onAbandoned(); },
  };
  return {
    lifecycle,
    result: () => handedOff ? { kind: 'deferred' as const } : { kind: 'completed' as const },
  };
}

/** 派发一批（重建 ctx → dispatch）。异常向上抛，由 drain 走失败处置。 */
async function dispatchBatch(params: {
  kept: BatchMember[];
  dropped: number;
  droppedNote: string | undefined;
  handle: IngressAccountHandle;
  account: ResolvedQQBotAccount;
  log: PluginLogger | undefined;
  lifecycle: QQBotIngressLifecycle;
}): Promise<void> {
  const { kept, dropped, droppedNote, handle, account, log, lifecycle } = params;

  // 重建每个成员的 ctx/msg（不重跑中间件链——载荷里已是快照）
  const rebuilt = kept.map((member) =>
    rebuildIngressMember({ payload: member.payload, signal: lifecycle.abortSignal }),
  );

  const carrierIndex = kept.length - 1;
  const carrier = rebuilt[carrierIndex]!;

  // ── 单条批次：**不合并**特判 ────────────────────────────────────
  //
  // `kept.length === 1 && dropped === 0` 时直接派发载荷冻结的单条正文，
  // 不走合并装配（历史上内存合批路径对同一条件有同款特判，该路径已按
  // #153 删除；durable 语义不变）。
  // ① 正文多一个 `[消息 1/1]` 分节头；
  // ② webBody 的 from 从**发送者**变成**群 openid**（合批器按「批次跨发言人」
  //    刻意用群做 from，单条时是错的）。
  //
  // 单条正文已由中间件链冻结在载荷的 `assembledBody` 里（middleware-setup.ts
  // 的 envelopeFormatter → assembleBody），重建 ctx 时已还原 ⇒ 直接沿用。
  const singleMember = kept.length === 1 && dropped === 0;
  if (singleMember) {
    // 附件与 mention 状态同样沿用载荷快照（合并/置位都只对多成员批次有意义）
  } else {
    // 整批按 user_request 投递：批内任一条"在叫 bot" ⇒ 整批不能被压成静默。
    //
    // ⚠️ 置位必须在**装配之后**：装配器按各成员自己的 mention 状态渲染 `(@you)`，
    // 先置位会把载体（最后一条）虚标成"叫了 bot"（实际叫 bot 的是批内更早的成员）。
    const anyWoken = kept.some((m) => isExplicitlyWoken(m.payload));

    const assembled = assembleMergedGroupBody(
      rebuilt.map((r) => ({ ctx: r.ctx, msg: r.msg })),
      account,
      () => handle.runtime,
      droppedNote ? { droppedNote } : undefined,
    );

    if (anyWoken) {
      const state = carrier.ctx.state as Record<string, unknown>;
      const mention = (state.mention as { wasMentioned?: boolean; implicit?: boolean } | undefined) ?? {};
      if (mention.wasMentioned !== true) {
        state.mention = { ...mention, wasMentioned: true };
      }
    }

    // 合并后的附件（多成员 concat）
    const processedList = kept
      .map((m) => m.payload.processedAttachments)
      .filter((p): p is ProcessedAttachments => !!p);
    if (processedList.length > 0) {
      (carrier.ctx.state as Record<string, unknown>).processedAttachments =
        mergeProcessedAttachments(processedList);
    }
    (carrier.ctx.state as Record<string, unknown>).assembledBody = assembled;

    // 参与者清单（channelIngress 多参与者证据，评审 #3）：唯一写入侧——
    // buildIngressParticipants（共享模块 group-inbound-shared.ts）做到达序
    // 去重、载体 sender 末位。dispatch 侧读取后逐参与者 resolve；单成员批次
    // 不写（走载体缺省）。
    (carrier.ctx.state as Record<string, unknown>).ingressParticipants = buildIngressParticipants(
      rebuilt.map((r) => r.msg.senderId),
      carrier.msg.senderId,
    );
  }

  const carrierMsg = carrier.msg as QQBotInboundMessage;
  const targetId = `qqbot:group:${carrierMsg.replyTarget.targetId}`;

  log?.info(
    `[ingress] dispatch batch count=${kept.length} dropped=${dropped} anchor=${carrierMsg.messageId} group=${shortId(carrierMsg.replyTarget.targetId)}`,
  );

  await runWithRequestContext(
    {
      accountId: handle.accountId,
      appId: account.appId,
      messageId: carrierMsg.messageId,
      openId: carrierMsg.senderId,
      target: targetId,
    },
    () =>
      dispatchToOpenClaw(
        carrier.ctx as MiddlewareContext,
        carrierMsg,
        account,
        handle.runtime,
        log,
        { ingressLifecycle: lifecycle },
      ),
  );
}

/**
 * drain 的 `dispatchClaimedEvent` 实现。
 *
 * 流程：解码 → 组批 → 领取 backlog 行 → 裁剪 → 幂等 → 派发 → 结算。
 */
export async function dispatchClaimedGroupEvent(
  claim: QQBotIngressClaim,
  lifecycle: QQBotIngressLifecycle,
  handle: IngressAccountHandle,
  log?: PluginLogger,
): Promise<{ kind: 'completed' } | { kind: 'deferred' } | { kind: 'failed-retryable'; error: unknown }> {
  const decoded = decodeIngressPayload(claim.payload);
  if (!decoded.ok) {
    // 载荷版本不认识 / 结构损坏 ⇒ 重投也不会变 ⇒ 不可重试
    throw new NonRetryableIngressError(decoded.error, decoded.reason);
  }
  const primary = decoded.payload;
  const account = resolveAccount(handle);
  const groupCfg = resolveGroupConfigFromAccount(account, primary.groupOpenid);
  const laneKey = buildIngressLaneKey(handle.accountId, primary.groupOpenid);

  // ⓪ 授权闸门（issue #263 任务 C 裁定修订）：中断请求的授权等待期间，本应
  // 被取消的批次不得提前提交 ⇒ 同 账号+同群 的派发在此等闸。组批前等一次
  // （让授权先把 pending 的在范围行直删——直删优先于台账）；组批后再等一次
  // （覆盖「中断在收集窗口期内到达」的交错——本批已领取的在范围行由授权登记
  // 台账、下方过滤点结算）。有闸即等、无闸即过；等待受授权超时与硬上限双重
  // 兜底（见 group-abort-cancel.ts），claim 被 abort 时立即放行。其他群 /
  // 其他账号完全不受影响（drain 并发跑 claim；闸按 账号+群 维度，绝不全局）。
  await waitAbortGateSettled(handle.accountId, primary.groupOpenid, lifecycle.abortSignal);

  // ① 组批：同 lane 的其它 pending 行
  //
  // 合批只在「合并开启」且「队首不是旁路 / 中断候选项」时发生：
  // - coalesce.enabled=false ⇒ 语义是"排队但不合并"（每条一个 turn）
  // - 队首是旁路项（斜杠命令 / 控制命令 / keyed 答案 / 独立语音）⇒ 单独成轮
  // - 队首是潜在中断请求（abortPending，入队时同步冻结）⇒ 独立批次边界，单独成轮
  //
  // 窗口收集：领到队首行后，在**合批窗口**内反复重读 lane backlog，把窗口期内
  // 到达的同群消息并进本批；**收满（maxBatchSize）即发**，不等窗口走完。
  // 窗口时长来自框架 `resolveInboundDebounceMs(cfg,'qqbot')`（默认 0 ⇒ 立即派发）。
  const batchingEnabled =
    groupCfg.coalesce.enabled && primary.bypass !== true && primary.abortPending !== true;
  const maxBatchSize = Math.max(1, groupCfg.coalesce.maxBatchSize ?? DEFAULT_GROUP_MERGE_MAX_BATCH_SIZE);
  let members: BatchMember[] = [{ payload: primary, claim }];
  const extraClaims: QQBotIngressClaim[] = [];
  const claimedIds = new Set<string>([claim.id]);

  if (batchingEnabled) {
    const windowMs = resolveGroupMergeWindowMs(handle.runtime);
    const deadline = windowMs > 0 ? Date.now() + windowMs : 0;
    for (;;) {
      const backlog = await readLaneBacklog(lifecycle);
      // **批次分界**（issue #263 任务 C）：backlog 按 core 的 receivedAt 排序
      //（= 本地到达序），扫描遇到**任何旁路行**（斜杠命令 / 控制命令 /
      // keyed 答案 / 独立语音——它们都必须单独成轮）即**停止收集**：该行
      // 及其后到达的消息归属下一轮，禁止跨命令合并。bypass 仅「自己单独
      // 成轮」不构成分界是历史缺陷——越过命令继续收集会把命令之后的普通
      // 消息并进命令之前的批次，命令语义与到达序同时被破坏。
      // 一旦见到分界即可结束整个窗口：分界行之后到达的行（receivedAt 更大）
      // 恒排在分界之后，窗口内不可能再收集到它们。
      let boundaryHit = false;
      for (const row of backlog) {
        if (claimedIds.has(row.id)) continue;
        const rowDecoded = decodeIngressPayload((row as { payload?: unknown }).payload);
        if (!rowDecoded.ok) continue;
        // 旁路项 / 潜在中断请求不并入本批（它们必须单独成轮），且**终止本批
        // 收集**（批次分界——禁止后续消息跨越中断请求合并进此前批次，裁定 #2）
        if (rowDecoded.payload.bypass === true || rowDecoded.payload.abortPending === true) {
          boundaryHit = true;
          break;
        }
        // 自己领下这一行（拿到所有权，才能安全地一并结算）
        const extraClaim = await handle.queue.claim(row.id, { ownerId: handle.ownerId });
        if (!extraClaim) continue; // 已被别的 worker 领走 ⇒ 跳过，不阻塞整批
        claimedIds.add(row.id);
        extraClaims.push(extraClaim);
        members.push({ payload: rowDecoded.payload, claim: extraClaim });
      }
      // 命中分界 ⇒ 立即结束收集窗口（后续行归下一轮）
      if (boundaryHit) break;
      // 收满即发（不等窗口走完）／窗口耗尽 ⇒ 用当前批次派发
      if (members.length >= maxBatchSize) break;
      if (!deadline || Date.now() >= deadline) break;
      if (lifecycle.abortSignal?.aborted) break;
      await sleepAbortable(
        Math.min(COLLECT_POLL_MS, Math.max(0, deadline - Date.now())),
        lifecycle.abortSignal,
      );
    }
  }

  // ①′ 授权闸门（第二次）：覆盖「中断在收集窗口期内到达」的交错——窗口内
  // 领下的在范围行此刻可能已被授权登记台账；等闸落定（授权已结算）再走下方
  // 过滤点，保证「授权完成前不派发、授权完成后立即拦截」。若窗口期内又有
  // 新中断举闸 ⇒ 这里同样等它落定（它可能是本批成员的更晚 cutoff）。
  await waitAbortGateSettled(handle.accountId, primary.groupOpenid, lifecycle.abortSignal);

  // ② 排序：本地到达时刻（**不是**平台 timestamp）
  members.sort((a, b) => ingressPayloadOrderKey(a.payload) - ingressPayloadOrderKey(b.payload));

  // ②′ 授权中断台账二次过滤（issue #263 任务 C）：入队后授权只能登记
  // 「已领取未提交」的行（中断方不持他批 claim token），本批派发前在此
  // 消费取消台账：队首由 drain 完成，额外行由组批器结算。
  // 照常重组派发（混合批次保留其他成员消息）。
  const activeMembers: BatchMember[] = [];
  const cancelledMembers: BatchMember[] = [];
  for (const m of members) {
    const rowId = m.claim?.id ?? buildIngressQueueId(handle.accountId, m.payload.messageId);
    (isRowCancelledByAbort(rowId) ? cancelledMembers : activeMembers).push(m);
  }
  // token 删除失败的行：claim **不结算**（不 complete）⇒ 交租约回收后按原
  // 批次重派——与下方日志口径一致（终审低风险项：complete 会把行标成已完成，
  // 既不重派也不可再取消，与「行保留」的申报相矛盾）。
  const settlementFailedClaimIds = new Set<string>();
  for (const m of cancelledMembers) {
    const rowId = m.claim?.id ?? buildIngressQueueId(handle.accountId, m.payload.messageId);
    // 队首由 SDK drain 在收到 completed 后写入墓碑。提前删除会导致
    // complete(claim) 返回 false，车道一直被占用，后续 /stop 无法领取。
    if (m.claim === claim) {
      clearRowCancelledByAbort(rowId);
      continue;
    }
    let settled = true;
    if (m.claim) {
      let deleted = false;
      try {
        deleted = (await handle.queue.delete({ id: m.claim.id, claim: { token: m.claim.claim.token } })) === true;
      } catch {
        deleted = false;
      }
      if (!deleted) {
        // 结算失败（token 失配 / 并发）：行保留 ⇒ 租约回收后按原批次重派
        // （宁迟发不丢）。台账条目同样清除——拦截只此一次，不做无限压制。
        settlementFailedClaimIds.add(m.claim.id);
        settled = false;
        log?.info(
          `[ingress] abort-cancel settlement failed msgId=${shortId(m.payload.messageId)} group=${shortId(primary.groupOpenid)} — 行保留，claim 交租约回收重派（不结算 complete）`,
        );
      }
    }
    // 台账条目结算后立即清除（评审意见）：同 id 的新行不得再被当作已取消
    clearRowCancelledByAbort(rowId);
    if (settled) {
      log?.info(
        `[ingress] drop member cancelled by authorized abort msgId=${shortId(m.payload.messageId)} group=${shortId(primary.groupOpenid)}`,
      );
    }
  }
  // 队首取消时只释放存活的额外行，主行的结算和重试均归 drain。
  const primaryCancelled = cancelledMembers.some((m) => m.claim === claim);
  if (primaryCancelled) {
    if (activeMembers.some((m) => m.claim !== null)) {
      await settleExtraClaims(
        activeMembers.filter((m): m is BatchMember & { claim: QQBotIngressClaim } => m.claim !== null).map((m) => m.claim),
        handle,
        'release',
      );
    }
    log?.info(
      `[ingress] primary cancelled by authorized abort — 不派发本批，存活成员已释放重排 group=${shortId(primary.groupOpenid)}`,
    );
    return { kind: 'completed' };
  }
  members = activeMembers;

  // ③ 容量裁剪（单条超限仍保留、超限丢较早的——初代内存路径同款语义，
  // 该路径已按 #153 删除）
  const { kept, dropped } = trimToCapacity(members, maxBatchSize, GROUP_MERGE_MAX_BODY_CHARS);
  const droppedNote =
    dropped > 0
      ? `[已丢弃 ${dropped} 条较早的群消息（批次上限 ${maxBatchSize} 条 / ${GROUP_MERGE_MAX_BODY_CHARS} 字）]`
      : undefined;
  if (dropped > 0) {
    log?.info(
      `[ingress] dropped ${dropped} older group message(s) (cap=${maxBatchSize} msgs / ${GROUP_MERGE_MAX_BODY_CHARS} chars, group=${shortId(primary.groupOpenid)}, kept=${kept.length})`,
    );
  }

  // ④ 幂等：批次指纹跨重投稳定 ⇒ 只派发一次
  const fingerprint = batchFingerprint(laneKey, kept);
  const guard = getEffectGuard(handle.accountId);

  try {
    const handoff = trackIngressHandoff(lifecycle);
    const outcome = await guard.runOnce({
      eventId: fingerprint,
      effect: 'group-batch-dispatch',
      run: async () => {
        // detached 包裹：批次派发不能继承已释放的准入根（webhook 模式）
        await withDetachedWebhookWork(
          () =>
            dispatchBatch({
              kept,
              dropped,
              droppedNote,
              handle,
              account,
              log,
              lifecycle: handoff.lifecycle,
            }),
          log ?? SILENT_INGRESS_LOG,
        );
        return true;
      },
    });

    // 结算我们自己领的那些行（队首行由 drain 在 turn 被采纳时结算）。
    // token 删除失败的行**排除在外**——不 complete，按上方口径交租约回收重派。
    await settleExtraClaims(
      extraClaims.filter((c) => !settlementFailedClaimIds.has(c.id)),
      handle,
      'complete',
    );

    if (outcome.kind === 'replayed') {
      // 崩溃重投：这批已经派发过了 ⇒ 不重复回复，直接结算队首行
      log?.info(
        `[ingress] batch already dispatched (replayed) group=${shortId(primary.groupOpenid)} count=${kept.length} — 跳过重复回复`,
      );
      return { kind: 'completed' };
    }
    return handoff.result();
  } catch (err) {
    // 派发失败 ⇒ 释放额外行（它们会被重投），队首行由 drain 走失败处置
    await settleExtraClaims(extraClaims, handle, 'release');
    throw err;
  }
}

/** 注册派发回调（模块加载即注册，避免调用方忘记） */
export function registerIngressDispatch(): void {
  setIngressDispatchHandlers({
    dispatchClaimedEvent: (claim, lifecycle, handle) =>
      dispatchClaimedGroupEvent(claim, lifecycle, handle, handle.log),
    resolveNonRetryableFailure: (err) =>
      err instanceof NonRetryableIngressError ? { reason: err.reason, message: err.message } : null,
  });
}

/** 测试用：清空幂等守卫 */
export function resetIngressEffectGuardsForTest(): void {
  effectGuards.clear();
}
