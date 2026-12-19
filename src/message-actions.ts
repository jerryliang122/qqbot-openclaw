import type { ChannelMessageActionAdapter } from 'openclaw/plugin-sdk/channel-contract';
import { recentMessages, recallOnce } from './features/recall-store.js';
import { getGateway } from './outbound/outbound-service.js';
import { normalizeTarget, parseTarget } from './outbound/target.js';
import { getRequestContext } from './request-context.js';

function result(details: Record<string, unknown>) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(details) }], details };
}

export const qqbotMessageActions: ChannelMessageActionAdapter = {
  describeMessageTool: () => ({ actions: ['read', 'unsend'] }),
  // messageId identifies a resource, never the destination. This lets OpenClaw
  // infer the current conversation even for unsend with only a messageId.
  messageActionTargetAliases: {
    read: { aliases: ['messageId', 'message_id'], deliveryTargetAliases: [] },
    unsend: { aliases: ['messageId', 'message_id'], deliveryTargetAliases: [] },
  },
  supportsAction: ({ action }) => action === 'read' || action === 'unsend',
  isToolDeliveryAction: ({ args }) => args.action === 'unsend',
  async handleAction(ctx) {
    const { params, action, toolContext } = ctx;
    const request = getRequestContext();
    const accountId = request?.accountId ?? ctx.requesterAccountId;
    const current = request?.target ?? toolContext?.currentMessagingTarget ?? toolContext?.currentChannelId;
    const target = current && parseTarget(current);
    const gw = accountId && getGateway(accountId);
    const provider = toolContext?.currentChannelProvider ?? (request && 'qqbot');
    if (provider !== 'qqbot' || !accountId || !gw || !current || !target ||
        (request?.appId && request.appId !== gw.recallAppId) ||
        [ctx.accountId, ctx.requesterAccountId, params.accountId].some(id => id != null && id !== accountId) ||
        [params.to, params.target, params.channelId, params.chatId, params.roomId, toolContext?.currentMessagingTarget, toolContext?.currentChannelId]
          .some(to => to != null && (typeof to !== 'string' || normalizeTarget(to) !== normalizeTarget(current)))) {
      throw new Error('QQ message actions require the current conversation and account');
    }
    const scope = { accountId, appId: gw.recallAppId, ...target };
    const id = params.messageId ?? params.message_id;
    if ((id != null && (typeof id !== 'string' || !id.trim())) ||
        (params.message_id != null && params.message_id !== id)) throw new Error('Invalid messageId');
    if (action === 'read') {
      if (['before', 'after', 'around', 'cursor', 'offset'].some(k => params[k] != null)) {
        throw new Error('QQ recent messages do not support pagination');
      }
      const limit = Number(params.limit ?? 5);
      if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Invalid limit');
      return result({
        scope: 'own_recent_messages',
        target: normalizeTarget(current),
        messages: recentMessages(scope, Math.min(limit, 20), id ?? undefined),
      });
    }
    if (action !== 'unsend' || typeof id !== 'string') throw new Error('QQ unsend requires messageId');
    if (ctx.dryRun) return result({ dryRun: true, messageId: id });
    ctx.abortSignal?.throwIfAborted();
    ctx.assertDirectAdapterHandoff?.();
    const status = await recallOnce(scope, id, () => gw.recallMessage(target, id));
    return result({ ok: status === 'recalled' || status === 'already_recalled', status, messageId: id });
  },
};
