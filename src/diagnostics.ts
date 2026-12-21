import { planReplyMigration } from './reply-mode.js';
import type { OpenClawConfig } from 'openclaw/plugin-sdk/config-contracts';
import { DEFAULT_ACCOUNT_ID, listQQBotAccountIds, resolveQQBotAccount, resolveGroupConfigFromAccount, resolveGroupToolPolicyConfig } from './config.js';
import { foldQqbotDmPolicy, resolveQqbotAccessPolicy } from './middleware/access-policy.js';
import { resolveMessageToolAvailability } from './features/room-event.js';
import { normalizeAllowFromList } from './utils/allow-from.js';
import type { QQBotAccountConfig } from './types.js';

type Channel = QQBotAccountConfig & { accounts?: Record<string, QQBotAccountConfig> };
type Context = { cfg: OpenClawConfig; accountId?: string | null };

export function accountWarnings({ cfg, accountId }: Context) {
  const account = resolveQQBotAccount(cfg, accountId);
  const c = account.config;
  const p = resolveQqbotAccessPolicy(account);
  const warnings: string[] = [];
  if (!account.appId || account.secretSource === 'none') warnings.push('Configure appId and a secret source.');
  if (c.clientSecret && c.clientSecretFile) warnings.push('clientSecret overrides clientSecretFile. Choose one source.');
  if (c.stt) warnings.push('Legacy stt is ignored. Configure tools.media.models.');
  if (foldQqbotDmPolicy(p.dmMode, p.dmAllowFrom)?.policy === 'open') {
    warnings.push('DM access is open. Set dmPolicy=allowlist and non-empty allowFrom without *.');
  }
  if (p.groupMode === 'open' || (p.groupMode === 'allowlist' &&
      (!p.groupAllowFrom.length || normalizeAllowFromList(p.groupAllowFrom).includes('*')))) {
    warnings.push('Group access is open. Set groupPolicy=allowlist and explicit groupAllowFrom IDs without *.');
  }
  for (const key of ['allowFrom', 'groupAllowFrom'] as const) {
    const entries = c[key] ?? [];
    if (new Set(entries).size !== entries.length) warnings.push('Remove duplicate ' + key + ' entries with doctor --fix.');
    if (entries.length && !normalizeAllowFromList(entries).length) warnings.push('Replace blank ' + key + ' entries with valid IDs.');
  }
  const groups = c.groups ?? {};
  for (const id of new Set(['*', ...Object.keys(groups)])) {
    const group = groups[id];
    if (group?.mode && (group.requireMention !== undefined || group.unmentionedInbound !== undefined)) {
      warnings.push('Group mode overrides legacy requireMention/unmentionedInbound. Keep one policy.');
    }
    if (!group?.mode && group?.unmentionedInbound) {
      warnings.push('Review legacy groups.*.unmentionedInbound before migrating to mode.');
    }
    if (group?.tools && group.toolPolicy) warnings.push('Group tools override toolPolicy. Review the effective permissions.');
    const tools = resolveGroupToolPolicyConfig(cfg, account.accountId, id);
    if (p.groupMode === 'disabled') continue;
    if (resolveGroupConfigFromAccount(account, id).unmentionedInbound === 'room_event'
        && !resolveMessageToolAvailability({ cfg, groupToolPolicy: tools }).available) {
      warnings.push('room_event cannot send with the current message tool policy. Review restrictions or use mention mode.');
    }
    if (!tools?.deny?.includes('*') && (!tools?.allow || tools.allow.includes('*'))) {
      warnings.push('Group tools lack an explicit allowlist. Review groups.* and per-group tools or use toolPolicy=restricted.');
    }
  }
  return [...new Set(warnings)];
}

export function collectAuditFindings(ctx: Context) {
  return accountWarnings(ctx).map(detail => ({
    checkId: 'channels.qqbot.policy',
    severity: 'warn' as const,
    title: 'QQ Bot (' + (ctx.accountId ?? DEFAULT_ACCOUNT_ID) + ')',
    detail,
  }));
}

export const qqbotDoctor = {
  groupModel: 'route' as const,
  groupAllowFromFallbackToAllowFrom: false,
  warnOnEmptyGroupSenderAllowlist: false,
  collectPreviewWarnings({ cfg }: Context) {
    const c = cfg.channels?.qqbot as Channel | undefined;
    const ids = new Set([...listQQBotAccountIds(cfg), ...Object.keys(c?.accounts ?? {})]);
    if (c && (!ids.size || c.clientSecret || c.clientSecretFile)) ids.add(DEFAULT_ACCOUNT_ID);
    const warnings = [...ids].flatMap(accountId =>
      accountWarnings({ cfg, accountId }).map(note => 'channels.qqbot (' + accountId + '): ' + note));
    function preview(account: QQBotAccountConfig, path: string) {
      const mode = planReplyMigration(account);
      if (mode === undefined) return;
      warnings.push(mode === null
        ? path + '.streaming: unknown settings, review manually.'
        : path + '.streaming is deprecated. Run openclaw doctor --fix to use replyMode=' + mode);
    }
    if (c) preview(c, 'channels.qqbot');
    for (const [id, account] of Object.entries(c?.accounts ?? {})) preview(account, 'channels.qqbot.accounts.' + id);
    const legacy = cfg.plugins?.entries?.qqbot?.config;
    if (legacy?.appId || legacy?.clientSecret) warnings.push('Move ignored plugins.entries.qqbot.config credentials to channels.qqbot.');
    return warnings;
  },
  repairConfig({ cfg }: Context) {
    const changes: string[] = [];
    const c = cfg.channels?.qqbot as Channel | undefined;
    if (!c) return { config: cfg, changes };
    // Never drop the final entry, even if blank. Empty lists admit everyone.
    function repair(account: QQBotAccountConfig, path: string) {
      const next = { ...account };
      const mode = planReplyMigration(account);
      if (mode) {
        next.replyMode = mode;
        delete next.streaming;
        changes.push(path + '.streaming migrated to replyMode=' + mode);
      }
      for (const key of ['allowFrom', 'groupAllowFrom'] as const) {
        const entries = account[key];
        if (Array.isArray(entries) && new Set(entries).size < entries.length) {
          next[key] = [...new Set(entries)];
          changes.push(path + '.' + key + ': removed duplicates');
        }
      }
      return next;
    }
    const next: Channel = repair(c, 'channels.qqbot');
    if (c.accounts) next.accounts = Object.fromEntries(Object.entries(c.accounts).map(([id, account]) =>
      [id, repair(account, 'channels.qqbot.accounts.' + id)]));
    return { config: changes.length ? { ...cfg, channels: { ...cfg.channels, qqbot: next } } : cfg, changes };
  },
};
