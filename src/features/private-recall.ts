import { randomBytes } from 'node:crypto';
import type { ChannelPlugin } from 'openclaw/plugin-sdk/channel-plugin-common';
import { getRequestContext } from '../request-context.js';
import { sharedState } from '../utils/shared-state.js';

type Entry = {
  id: string;
  token: string;
  kind: string;
  at: number;
  pending: boolean;
};
const records = sharedState('privateRecall.records', () => new Map<string, Entry>());
const ttl = 30 * 60_000; // local lookup retention only; QQ decides recall eligibility

function prefix(account: string, app: string, peer: string) {
  return JSON.stringify([account, app, peer]) + ':';
}

function prune() {
  const cutoff = Date.now() - ttl;
  for (const [key, entry] of records) {
    if (records.size <= 2000 && entry.at > cutoff) break;
    records.delete(key);
  }
}

export function rememberPrivateSend(account: string, app: string,
  target: { scope: string; targetId?: string }, id?: string, kind = 'text') {
  if (target.scope !== 'c2c' || !target.targetId || !id) return;
  const key = prefix(account, app, target.targetId) + id;
  if (!records.has(key)) {
    records.set(key, { id, token: 'qq-' + randomBytes(6).toString('hex'), kind, at: Date.now(), pending: false });
  }
  prune();
}

function recent() {
  const ctx = getRequestContext();
  if (!ctx?.accountId || !ctx.appId || !ctx.openId || ctx.target !== 'qqbot:c2c:' + ctx.openId) return [];
  prune();
  const start = prefix(ctx.accountId, ctx.appId, ctx.openId);
  return Array.from(records).filter(([key]) => key.startsWith(start));
}

export function privateRecallHints(account?: string | null) {
  if (account && account !== getRequestContext()?.accountId) return [];
  const list = recent().filter(([, entry]) => !entry.pending).slice(-6);
  if (!list.length) return [];
  return ['仅在用户明确要求时撤回本次 QQ 私聊中机器人发出的消息。用 message(action=unsend)，messageId 优先用被引用的 reply_to_id，或以下发送编号（从旧到新）：'
    + list.map(([, entry]) => entry.token + '(' + entry.kind + ')').join('、')
    + '。编号不展示给用户。目标不明确时请用户引用，不要猜测。'];
}

type Recall = (account: string, peer: string, id: string) => Promise<void>;

export function privateRecallActions(recall: Recall): NonNullable<ChannelPlugin['actions']> {
  return {
    describeMessageTool: ({ chatType, currentChannelProvider }) => ({
      actions: chatType === 'direct' && (!currentChannelProvider || currentChannelProvider === 'qqbot')
        ? ['send', 'unsend', 'delete'] : ['send'],
    }),
    supportsAction: ({ action }) => action === 'unsend' || action === 'delete',
    resolveExecutionMode: () => 'local',
    async handleAction(call) {
      const { action, params, toolContext: tool } = call;
      const ctx = getRequestContext();
      if (action !== 'unsend' && action !== 'delete') throw new Error('Unsupported QQ action');
      if (!ctx?.openId || !ctx.accountId || !ctx.appId || ctx.target !== 'qqbot:c2c:' + ctx.openId ||
          (tool?.currentChatType && tool.currentChatType !== 'direct') ||
          (tool?.currentChannelProvider && tool.currentChannelProvider !== 'qqbot') ||
          [call.accountId, call.requesterAccountId].some(id => id != null && id !== ctx.accountId)) {
        throw new Error('QQ 撤回仅限当前私聊');
      }
      const peer = ctx.openId;
      const aliases = [ctx.target, 'c2c:' + peer, peer, 'qqbot:' + peer, 'user:c2c:' + peer];
      for (const target of [params.to, params.target, tool?.currentMessagingTarget, tool?.currentChannelId]) {
        if (target != null && (typeof target !== 'string' || !aliases.includes(target))) {
          throw new Error('禁止跨会话撤回');
        }
      }
      const id = params.messageId ?? params.message_id;
      if (typeof id !== 'string' || !id.trim()) throw new Error('撤回需要 messageId');
      const matches = recent().filter(([, e]) => e.id === id || e.token === id);
      if (matches.length !== 1) throw new Error('未找到当前私聊的机器人发送回执，请确认引用或消息编号');
      const [key, entry] = matches[0];
      if (entry.pending) throw new Error('正在撤回该消息');
      if (!call.dryRun) {
        entry.pending = true;
        try {
          await call.onPlatformSendDispatch?.();
          call.assertDirectAdapterHandoff?.();
          await recall(ctx.accountId, peer, entry.id);
          records.delete(key);
        } finally {
          entry.pending = false;
        }
      }
      const details = call.dryRun ? { dryRun: true } : { ok: true, unsent: entry.id };
      return { content: [{ type: 'text', text: JSON.stringify(details) }], details };
    },
  };
}
