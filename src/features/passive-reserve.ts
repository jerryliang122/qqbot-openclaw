/**
 * 被动回复配额预留（PR-3 阶段 1 收敛）
 *
 * **配额预留的唯一入口**：所有「消耗被动回复配额 + 发 msg_seq」的调用点
 * 都走 `reservePassiveReplyQuota`——此前它们各自直接调
 * `checkAndConsumePassiveReplyQuota`，参数口径不一致：`outbound/media-send.ts`
 * **漏传 `receivedAt`** ⇒ 配额条目缺失（被容量控制淘汰）时会回落
 * `now+TTL` 重建窗口，把窗口起点静默搬到当下、给出超出平台真实窗口的
 * `expiresAt` ⇒ 平台拒绝，而本地毫无察觉。
 *
 * 本模块把三件事收在一处：
 * 1. **解析 `receivedAt`**：优先用调用方给的，其次从 msgid-cache 登记的
 *    平台事件时间取（诚实重建的窗口起点）；
 * 2. **透传 `quotaReserved`**：上层已原子预留时不再重复计数；
 * 3. **调用配额层**（features/quota-manager.ts）消耗并发号。
 *
 * ⚠️ 配额层在「条目缺失且没有 receivedAt」时**拒绝**重建（PR-3 阶段 1 的
 * 行为修正，见 quota-manager.ts）——本模块负责把 receivedAt 补齐，让
 * 「条目缺失」不再等于「窗口失真」。
 */

import { checkAndConsumePassiveReplyQuota } from './quota-manager.js';
import { peekMsgIdReceivedAt } from './msgid-cache.js';

export interface PassiveReplyReservation {
  /** 能否走被动回复（false ⇒ 发送方应降级主动） */
  canReply: boolean;
  /** 本次被动回复的 msg_seq（canReply=false 时为 0） */
  seq: number;
  /** 发送失败时回滚观测计数（seq 不回滚） */
  rollback: () => void;
  /** 实际挂上的 msg_id（canReply=false ⇒ undefined） */
  msgId?: string;
  /** 实际挂上的 msg_seq（canReply=false ⇒ undefined） */
  msgSeq?: number;
}

const NOOP = () => {};

/**
 * 预留一次被动回复配额。
 *
 * @param params.accountId   记账账号
 * @param params.msgId       显式锚点（空 ⇒ 无被动车道）
 * @param params.scope       锚点作用域（c2c / group）——窗口与判活都按它取
 * @param params.targetId    目标 id（用于查 msgid-cache 的接收时刻）
 * @param params.receivedAt  显式接收时刻（优先于 msgid-cache 查询）
 * @param params.quotaReserved 上层已原子预留（不再重复计数）
 * @param params.msgSeq      上层已发好的 msg_seq（配合 quotaReserved 透传）
 */
export function reservePassiveReplyQuota(params: {
  accountId: string;
  msgId?: string | null;
  scope: 'c2c' | 'group';
  targetId?: string;
  receivedAt?: number;
  quotaReserved?: boolean;
  msgSeq?: number;
  log?: { debug?: (message: string) => void; info?: (message: string) => void };
}): PassiveReplyReservation {
  const { accountId, msgId, scope, targetId, quotaReserved, msgSeq, log } = params;
  const anchorId = typeof msgId === 'string' ? msgId : '';

  if (!anchorId) {
    // 无锚点 = 主动车道：不消耗配额、不发号
    return { canReply: false, seq: 0, rollback: NOOP, msgId: undefined, msgSeq: undefined };
  }

  if (quotaReserved) {
    // 上层已原子预留（并已发号）：直接透传，不重复计数
    return {
      canReply: true,
      seq: msgSeq ?? 0,
      rollback: NOOP,
      msgId: anchorId,
      msgSeq,
    };
  }

  // 诚实重建的窗口起点：显式传入优先，否则查 msgid-cache 登记的平台事件时间
  const receivedAt = params.receivedAt
    ?? (targetId ? peekMsgIdReceivedAt(scope, targetId, anchorId) : undefined);

  const reservation = checkAndConsumePassiveReplyQuota({
    accountId,
    msgId: anchorId,
    scope,
    ...(receivedAt !== undefined ? { receivedAt } : {}),
    ...(log ? { log } : {}),
  });

  return {
    canReply: reservation.canReply,
    seq: reservation.seq,
    rollback: reservation.rollback,
    msgId: reservation.canReply ? anchorId : undefined,
    msgSeq: reservation.canReply ? reservation.seq : undefined,
  };
}
