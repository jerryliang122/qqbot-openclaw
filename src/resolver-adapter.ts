import type { ChannelPlugin } from 'openclaw/plugin-sdk/channel-core';
import { resolveQQBotAccount } from './config.js';
import { directoryScope, visibleTargets } from './directory-adapter.js';
import { resolveQQBotOutboundTarget } from './outbound/resolve-target.js';
import { isQQBotTarget, tryParseTarget } from './outbound/target.js';

type Resolver = NonNullable<ChannelPlugin['resolver']>;
type MessagingResolver = NonNullable<NonNullable<ChannelPlugin['messaging']>['targetResolver']>;
type Context = Pick<Parameters<NonNullable<Resolver['resolveTargets']>>[0], 'cfg' | 'accountId'>;
type Target = Awaited<ReturnType<typeof visibleTargets>>[number];
type Match = { target: Target } | { note: string };

async function nameIndex(account: ReturnType<typeof resolveQQBotAccount>) {
  const index = new Map<string, Target[]>();
  for (const entry of await visibleTargets(account)) {
    if (!entry.name) continue;
    const key = entry.name.toLowerCase();
    const bucket = index.get(key) ?? [];
    bucket.push(entry);
    index.set(key, bucket);
  }
  return index;
}

function createLookup({ cfg, accountId }: Context) {
  const account = resolveQQBotAccount(cfg, accountId);
  let names: ReturnType<typeof nameIndex> | undefined;
  return async (input: string, kind?: 'user' | 'group' | 'channel'): Promise<Match> => {
    const raw = input.trim();
    if (!account.enabled || !account.appId) return { note: '账号不可用' };
    const scope = directoryScope(account);
    if (!scope.allowed) return { note: '目标不可用' };
    const explicit = tryParseTarget(raw);
    let target: Target;
    if (explicit && /^[a-zA-Z0-9_-]{1,256}$/.test(explicit.targetId)) {
      if (scope.groupId && (explicit.scope !== 'group' || explicit.targetId !== scope.groupId)) {
        return { note: '目标不可用' };
      }
      const group = explicit.scope === 'group';
      target = { id: 'qqbot:' + explicit.scope + ':' + explicit.targetId, kind: group ? 'group' : 'user', name: undefined };
    } else {
      // 地址形态永不退回昵称匹配。省略号可能是 QQ 自动生成的截断群名。
      const marker = raw.startsWith('@') ? 'user' : raw.startsWith('#') ? 'group' : undefined;
      const name = marker ? raw.slice(1).trim() : raw;
      if (!name || /^(?:qqbot|c2c|group|channel|member|app|user):/i.test(name)
        || isQQBotTarget(name) || /(?:\.\.\.|…)$/.test(name)) {
        return { note: '请使用完整的 QQBot 地址' };
      }
      const index = await (names ??= nameIndex(account));
      const matches = (index.get(name.toLowerCase()) ?? []).filter(row => !marker || row.kind === marker);
      if (!matches.length) return { note: '当前账号的通讯录中无精确匹配' };
      if (matches.length > 1) {
        return { note: matches.some(row => row.kind !== matches[0].kind)
          ? '昵称与群名相同，请用 @昵称 或 #群名 指定类型'
          : '存在同名目标，请通过 openclaw directory 查询并使用完整地址' };
      }
      target = matches[0];
    }
    if (kind && kind !== target.kind) return { note: '类型不符，请用 @昵称 或 #群名 指定目标' };
    const allowed = resolveQQBotOutboundTarget({ cfg, accountId: account.accountId, to: target.id });
    return allowed.ok ? { target } : { note: '目标不符合出站准入策略' };
  };
}

export const qqbotResolverAdapter = {
  async resolveTargets(params) {
    const lookup = createLookup(params);
    return Promise.all(params.inputs.map(async input => {
      const result = await lookup(input, params.kind);
      if ('note' in result) return { input, resolved: false, note: result.note };
      return { input, resolved: true, id: result.target.id, name: result.target.name };
    }));
  },
} satisfies Resolver;

export const resolveMessageTarget: NonNullable<MessagingResolver['resolveTarget']> = async params => {
  // 原生 ID 继续沿用框架规范化及已有出站闸门，不触碰隐式回复锚点。
  if (isQQBotTarget(params.input)) return null;
  const result = await createLookup(params)(params.input, params.preferredKind);
  if ('note' in result) return null;
  const { id, kind, name } = result.target;
  return { to: id, kind, display: name, source: 'directory' };
};
