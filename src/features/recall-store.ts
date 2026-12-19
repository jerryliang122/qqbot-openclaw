import { sharedState } from '../utils/shared-state.js';

export interface RecallScope {
  accountId: string;
  appId: string;
  scope: 'c2c' | 'group';
  targetId: string;
}

interface Entry extends RecallScope {
  messageId: string;
  sentAt: number;
  content: string;
  type: string;
}

const ttl = 120_000;
const entries = sharedState('recall.entries', () => new Map<string, Entry>());
const pending = sharedState('recall.pending', () => new Set<string>());

function key(s: RecallScope, id: string) {
  return JSON.stringify([s.accountId, s.appId, s.scope, s.targetId, id]);
}

function prune(now: number) {
  for (const [id, entry] of entries) {
    if (entries.size <= 2000 && now - entry.sentAt < ttl) break;
    entries.delete(id);
  }
}

export function recordRecall(
  accountId: string, appId: string, target: { scope: string; targetId?: string },
  messageId: string | undefined, content: string, type: string,
) {
  const { scope, targetId } = target;
  if (!accountId || !appId || !targetId || (scope !== 'c2c' && scope !== 'group')
    || typeof messageId !== 'string' || !messageId.trim()) return;
  const now = Date.now();
  prune(now);
  const entry: Entry = {
    accountId, appId, scope, targetId, messageId, type, sentAt: now,
    content: Array.from(content.slice(0, 400)).slice(0, 200).join(''),
  };
  const id = key(entry, messageId);
  // SDK sendText may also traverse send. Do not extend a receipt's lifetime.
  const previous = entries.get(id);
  if (previous) entry.sentAt = previous.sentAt;
  entries.set(id, entry);
  prune(now);
}

export function recentMessages(s: RecallScope, limit: number, messageId?: string) {
  const now = Date.now();
  prune(now);
  const messages = [];
  for (const [id, entry] of [...entries].reverse()) {
    if (entry.accountId !== s.accountId || entry.appId !== s.appId ||
        entry.scope !== s.scope || entry.targetId !== s.targetId ||
        pending.has(id) || (messageId && entry.messageId !== messageId)) continue;
    const { sentAt, type, content } = entry;
    const remaining = ttl - (now - sentAt);
    if (remaining <= 0 || remaining > ttl) continue;
    messages.push({ messageId: entry.messageId, type, content,
      sentAt: new Date(sentAt).toISOString(), remainingSeconds: Math.ceil(remaining / 1000) });
    if (messages.length >= limit) break;
  }
  return messages;
}

export async function recallOnce(s: RecallScope, messageId: string, send: () => Promise<void>) {
  const id = key(s, messageId);
  const now = Date.now();
  const entry = entries.get(id);
  prune(now);
  if (!entry || now < entry.sentAt) return 'not_found';
  if (now - entry.sentAt >= ttl) return 'expired';
  if (pending.has(id)) return 'in_progress';
  pending.add(id);
  try {
    await send();
    entries.delete(id);
    return 'recalled';
  } catch (err) {
    const code = Number((err as { bizCode?: number } | null)?.bizCode);
    if ([40064004, 40064009, 40064010].includes(code)) entries.delete(id);
    switch (code) {
      case 40061001:
      case 40061002: return 'invalid_parameter';
      case 40062003: return 'permission_denied';
      case 40064004: return 'expired';
      case 40064009: return 'removed_by_other';
      case 40064010: return 'already_recalled';
      case 50065001: return 'retryable_failure';
      default: return 'unknown';
    }
  } finally {
    pending.delete(id);
  }
}
