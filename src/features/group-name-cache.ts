import { cleanDisplayName } from '../utils/display-name.js';
import type { Middleware } from '@tencent-connect/qqbot-nodejs';
import { sharedState } from '../utils/shared-state.js';
import type { ResolvedQQBotAccount } from '../types.js';

type Account = Pick<ResolvedQQBotAccount, 'accountId' | 'appId'>;
type Entry = { name?: string; next: number; failures: number; pending: boolean };
const entries = sharedState('groupNames.entries', () => new Map<string, Entry>());
const MAX_GROUPS = 2048;
const DAY = 86_400_000;

function key(account: Account, groupId: string): string {
  return JSON.stringify([account.accountId, account.appId, groupId]);
}

export function forgetGroupName(account: Account, groupId: string): void {
  entries.delete(key(account, groupId));
}

export function cachedGroupName(account: Account, groupId: string): string | undefined {
  return entries.get(key(account, groupId))?.name;
}

// 由已通过准入的入站事件触发。SDK 自带请求超时；调用方不等待网络。
export async function refreshGroupName(
  account: Account,
  groupId: string,
  get: (path: string) => Promise<unknown>,
): Promise<void> {
  if (!/^[A-Za-z0-9_-]+$/.test(groupId)) return;
  const id = key(account, groupId);
  const entry = entries.get(id) ?? { next: 0, failures: 0, pending: false };
  if (entry.pending || entry.next > Date.now()) return;
  if (!entries.has(id) && entries.size >= MAX_GROUPS) {
    const victim = Array.from(entries).find(([, value]) => !value.pending);
    if (!victim) return;
    entries.delete(victim[0]);
  }
  entry.pending = true;
  entries.set(id, entry);
  try {
    const info = await get('/v2/groups/' + groupId + '/info');
    const raw = (info as { group_name?: unknown } | null)?.group_name;
    const name = cleanDisplayName(raw);
    if (!name) {
      throw new Error('Invalid group name');
    }
    entry.name = name;
    entry.failures = 0;
    entry.next = Date.now() + DAY;
  } catch {
    // 保留旧名称，下一条到期后的消息触发重试，最长退避一小时。
    entry.next = Date.now() + Math.min(3_600_000, 60_000 * 2 ** entry.failures);
    entry.failures = Math.min(entry.failures + 1, 6);
  } finally {
    entry.pending = false;
  }
}

export function groupNameLookup(
  account: Account,
  get: (path: string) => Promise<unknown>,
  onName?: (groupId: string, name: string) => void,
): Middleware {
  return async (ctx, next) => {
    const policy = ctx.state.policy as { group?: { name?: string } } | undefined;
    if (ctx.message.kind === 'group' && ctx.message.groupOpenid && !policy?.group?.name?.trim()) {
      const groupId = ctx.message.groupOpenid;
      void refreshGroupName(account, groupId, get).then(() => {
        const name = cachedGroupName(account, groupId);
        if (name) onName?.(groupId, name);
      });
    }
    await next();
  };
}
