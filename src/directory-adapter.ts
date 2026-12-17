import type { ChannelDirectoryAdapter, ChannelDirectoryEntry } from 'openclaw/plugin-sdk/channel-contract';
import { resolveGroupConfigFromAccount, resolveQQBotAccount } from './config.js';
import { readDirectory } from './features/directory-store.js';
import { getPairingApi } from './adapter/pairing.js';
import { resolveQqbotAccessPolicy } from './middleware/access-policy.js';
import { normalizeAllowFromEntry, normalizeAllowFromList } from './utils/allow-from.js';
import type { ResolvedQQBotAccount } from './types.js';
import { getRequestContext } from './request-context.js';

// 只使用入站作用域，不允许工具参数指定来源。独立 CLI 沿用账号级视图。
export function directoryScope(account: ResolvedQQBotAccount) {
  const ctx = getRequestContext();
  if (!ctx?.target.startsWith('qqbot:group:')) return { allowed: true };
  const groupId = ctx.target.slice('qqbot:group:'.length);
  const allowed = !!groupId && ctx.accountId === account.accountId && ctx.appId === account.appId;
  return { allowed, groupId };
}

type Params = Parameters<NonNullable<ChannelDirectoryAdapter['listPeers']>>[0];

// 记录可能早于当前策略。按入站语义重新过滤，避免展示已经撤销准入的对象。
async function visibility(account: ResolvedQQBotAccount, peers: boolean) {
  const scope = directoryScope(account);
  if (!scope.allowed || (scope.groupId && peers)) return () => false;
  const inScope = (id: string) => !scope.groupId || id === scope.groupId;
  const policy = resolveQqbotAccessPolicy(account);
  const mode = peers ? policy.dmMode : policy.groupMode;
  const entries = peers ? policy.dmAllowFrom : policy.groupAllowFrom;
  if (mode === 'disabled') return () => false;
  if (mode === 'open' || !entries.length) return inScope;
  const allowed = new Set(normalizeAllowFromList(entries));
  if (mode === 'pairing' && !allowed.has('*')) {
    const ids = await getPairingApi().readAllowFromStore({ channel: 'qqbot', accountId: account.accountId });
    for (const id of normalizeAllowFromList(ids)) allowed.add(id);
  }
  return (id: string) => inScope(id) && (allowed.has('*') || allowed.has(normalizeAllowFromEntry(id)));
}

function targetEntry(account: ResolvedQQBotAccount, row: { kind: 'group' | 'c2c'; id: string; name?: string }) {
  const name = row.kind === 'group'
    ? resolveGroupConfigFromAccount(account, row.id).name.trim() || row.name
    : row.name;
  return { kind: row.kind === 'group' ? 'group' as const : 'user' as const, id: 'qqbot:' + row.kind + ':' + row.id, name };
}

// 同批解析共享一份快照，跨类型检查重名时不受显示列表的 limit 影响。
export async function visibleTargets(account: ResolvedQQBotAccount) {
  if (!directoryScope(account).allowed) return [];
  const [peers, groups, rows] = await Promise.all([
    visibility(account, true), visibility(account, false), readDirectory(account),
  ]);
  return rows.flatMap(row => {
    if (row.kind === 'member' || !(row.kind === 'group' ? groups : peers)(row.id)) return [];
    return [targetEntry(account, row)];
  });
}

async function list(params: Params, kind: 'c2c' | 'group' | 'member', groupId?: string) {
  const { cfg, accountId, limit } = params;
  // OpenClaw 2026.12.10 的 target-resolver 也调用目录，并把唯一的子串命中直接
  // 当成发送目标。它传 limit: undefined；directory CLI 则传 null 或正整数。
  // 隐式寻址交给 messaging.targetResolver 做精确匹配，不能复用子串搜索。
  if (params.query != null && limit === undefined) return [];
  if (limit != null && (!Number.isSafeInteger(limit) || limit <= 0)) return [];
  const account = resolveQQBotAccount(cfg, accountId);
  if (!account.appId || !account.enabled) return [];
  const scope = directoryScope(account);
  if (!scope.allowed || (scope.groupId && kind === 'c2c')) return [];
  const visible = await visibility(account, kind === 'c2c');
  if (kind === 'member' && (!groupId || !visible(groupId))) return [];
  const query = params.query?.trim().toLowerCase();
  const rows = await readDirectory(account);
  const result: ChannelDirectoryEntry[] = [];
  for (const row of rows.sort((a, b) => b.lastSeen - a.lastSeen)) {
    if (row.kind !== kind) continue;
    if (row.kind === 'member') {
      if (row.groupId !== groupId) continue;
      // 成员身份仅在本群有效，裸 OpenID 会被出站路径当作私聊地址。
      result.push({ kind: 'user', id: 'qqbot:member:' + groupId + ':' + row.id,
        name: row.card || row.name, handle: row.name });
    } else {
      if (!visible(row.id)) continue;
      const entry = targetEntry(account, row);
      if (query && ![entry.id, entry.name].some(value => value?.toLowerCase().includes(query))) continue;
      result.push(entry);
    }
    if (limit != null && result.length >= limit) break;
  }
  return result;
}

export const qqbotDirectoryAdapter = {
  async self({ cfg, accountId }) {
    const account = resolveQQBotAccount(cfg, accountId);
    if (!account.appId || !account.enabled || !directoryScope(account).allowed) return null;
    return { kind: 'user', id: 'qqbot:app:' + account.appId, name: account.name || account.accountId };
  },
  listPeers: params => list(params, 'c2c'),
  listGroups: params => list(params, 'group'),
  listGroupMembers: params => list(params, 'member',
    params.groupId.trim().replace(/^(?:qqbot:)?group:/i, '')),
} satisfies ChannelDirectoryAdapter;
