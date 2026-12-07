import { MemoryHistoryStore } from '@tencent-connect/qqbot-nodejs';
import type { HistoryStore, HistoryEntry } from '@tencent-connect/qqbot-nodejs';
import { sharedState } from '../utils/shared-state.js';

/** 出站历史条目（在 HistoryEntry 上附加 isBot 标记，rolling 模式裁剪用） */
export type OutboundHistoryEntry = HistoryEntry & { isBot: true };

/**
 * holder 挂进程级共享（issue #147 B2 C3）：双模块实例共用同一个 store 槽位。
 * 语义保持不变——`store: null` **直到首次 `getHistoryStore()`**；
 * `clearGroupHistory` / `recordOutboundToGroupHistory` / `trimGroupHistoryAfterLastBot`
 * 在未创建前仍是空操作（不得改成「用到就创建」，那是行为变更）。
 */
const slot = sharedState('historyStore', () => ({ store: null as HistoryStore | null }));

export function getHistoryStore(): HistoryStore {
  return (slot.store ??= new MemoryHistoryStore());
}

/** 用 accountId 前缀隔离多账号，避免同群历史串用 */
export function historyGroupKey(accountId: string, groupId: string): string {
  return `${accountId}:${groupId}`;
}

/** 清空群历史（dispatch 完成后调用，historyMode=clear 语义） */
export function clearGroupHistory(accountId: string, groupId: string): void {
  slot.store?.clear?.(historyGroupKey(accountId, groupId));
}

/**
 * bot 出站消息记入群历史（historyMode=rolling 语义）。
 * 仅群消息回复需要；条目带 isBot=true，供裁剪定位"bot 最后一条发言"。
 */
export function recordOutboundToGroupHistory(
  accountId: string,
  groupOpenid: string,
  entry: { messageId: string; senderId: string; senderName?: string; content: string },
  limit: number,
): void {
  if (limit <= 0) return;
  const historyEntry: OutboundHistoryEntry = {
    messageId: entry.messageId,
    senderId: entry.senderId,
    senderName: entry.senderName,
    content: entry.content,
    timestamp: Date.now(),
    isBot: true,
  };
  // append 可能返回 Promise（异步后端）；当前 MemoryHistoryStore 为同步，
  // 但 rejected promise 若不捕获会成为 unhandledRejection——纯防御
  const appended = slot.store?.append?.(historyGroupKey(accountId, groupOpenid), historyEntry, limit) as
    | void
    | Promise<void>;
  if (appended && typeof (appended as Promise<void>).catch === 'function') {
    (appended as Promise<void>).catch(() => {/* 历史缓冲是尽力而为，失败不影响主流程 */});
  }
}

/**
 * rolling 模式裁剪：删除最后一条 bot 出站（含）之前的全部条目，
 * 保留其后的人类消息（下次 @ 时组包，AI 由此知道自己上次说到哪）。
 * 无 bot 出站记录时不动（保守：等价于不清）。返回保留的条数（供日志）。
 */
export function trimGroupHistoryAfterLastBot(accountId: string, groupId: string, limit: number): number {
  const store = slot.store;
  if (!store?.list || !store.clear || !store.append) return 0;
  const key = historyGroupKey(accountId, groupId);
  const listed = store.list(key, 1_000_000);
  if (listed instanceof Promise) return 0; // 异步后端不支持同步裁剪（当前为 MemoryHistoryStore 同步实现）
  const entries: HistoryEntry[] = listed;
  if (entries.length === 0) return 0;

  let lastBotIdx = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    if ((entries[i] as { isBot?: boolean }).isBot === true) {
      lastBotIdx = i;
      break;
    }
  }
  if (lastBotIdx < 0) return 0;

  const kept = entries.slice(lastBotIdx + 1);
  store.clear(key);
  for (const e of kept) {
    store.append(key, e, Math.max(limit, kept.length));
  }
  return kept.length;
}
