import { resolvePrivateRoute } from '../features/session-switching.js';
import type { PluginRuntime } from 'openclaw/plugin-sdk';
import { getAdapters } from '../adapter/resolve.js';
import { resolveQQBotAccount } from '../config.js';
import { findMultiQuestionEntryByConversation, findPendingSingleQuestionByConversation } from '../features/question-helpers.js';
import { resolveVisibleRepliesMode } from '../features/room-event.js';
import { resolveQqbotAccessPolicy } from '../middleware/access-policy.js';
import { runWithRequestContext } from '../request-context.js';
import type { PluginLogger } from '../utils/plugin-logger.js';
import { resolveIngressEvidence } from './ingress-evidence.js';
import { createReplyDelivery } from './reply-delivery.js';

interface ChoiceTurn {
  runtime: PluginRuntime;
  log: PluginLogger;
  accountId: string;
  appId: string;
  peer: string;
  interactionId: string;
  label: string;
  sessionKey: string;
  anchor?: string;
  reply: (text: string, anchor?: string) => Promise<void>;
}

// A real button interaction has its own identity. Never feed it into the QQ
// message middleware, which consumes pending questions and caches message IDs.
export async function submitChoiceTurn(input: ChoiceTurn) {
  const { runtime, log, peer, accountId, sessionKey, anchor, interactionId, label, reply } = input;
  const adapters = getAdapters(runtime);
  const cfg = adapters.getConfig?.();
  const unavailable = () => reply('无法确认原会话，请直接发送选项文字。', anchor);
  if (!cfg || !adapters.inboundRun || !adapters.buildInboundContext || !sessionKey) return unavailable();
  const account = resolveQQBotAccount(cfg, accountId);
  const base = adapters.resolveAgentRoute?.({
    cfg, channel: 'qqbot', accountId, peer: { kind: 'direct', id: peer },
  });
  const route = base && await resolvePrivateRoute(account, cfg, base, peer);
  if (!account.enabled || account.appId !== input.appId || !route?.agentId ||
      route.sessionKey !== sessionKey || (route.accountId && route.accountId !== accountId)) return unavailable();

  const waiting = () => findPendingSingleQuestionByConversation(accountId, 'c2c', peer)
    || findMultiQuestionEntryByConversation(accountId, 'c2c', peer);
  const busy = () => reply('请先完成当前问答，再直接发送选项文字。', anchor);
  if (waiting()) return busy();
  const target = 'qqbot:c2c:' + peer;
  const messageId = 'qqbot-choice-' + interactionId;
  const { dmMode, dmAllowFrom } = resolveQqbotAccessPolicy(account);
  const channelIngress = await resolveIngressEvidence({
    adapters, route, accountId, messageId, isGroup: false, peerId: peer,
    inboundEventKind: 'user_request', participants: [peer],
    policy: { isGroup: false, c2cMode: dmMode, allowFrom: dmAllowFrom.map(String) }, log,
  });
  const admission = channelIngress as {
    ingress?: { admission: string };
    senderAccess?: { allowed: boolean };
  } | undefined;
  if (admission?.ingress?.admission !== 'dispatch' || !admission.senderAccess?.allowed) return unavailable();
  if (waiting()) return busy();

  // Preserve the agent-control convention without exposing a command surface.
  const text = 'callback_data: ' + label;
  const ctxPayload = adapters.buildInboundContext({
    channel: 'qqbot', provider: 'qqbot', surface: 'qqbot', accountId, channelIngress,
    messageId, timestamp: Date.now(), from: target, sender: { id: peer },
    conversation: { kind: 'direct', id: peer },
    message: { body: text, bodyForAgent: text, rawBody: text, commandBody: '', inboundEventKind: 'user_request' },
    route: { agentId: route.agentId, routeSessionKey: sessionKey, accountId },
    reply: { to: target, originatingTo: target }, access: { commands: { authorized: false } },
  });
  if (!ctxPayload) return unavailable();
  ctxPayload.InboundEventKind = 'user_request';
  const replies = createReplyDelivery({
    account, qualifiedTarget: target, replyToId: anchor ?? '', isGroup: false, peerId: peer,
    agentId: route.agentId, sessionKey, cfg, streamingController: null, progressPublisher: null,
    combinedAbortSignal: new AbortController().signal, dlog: log, mediaLog: log,
  });
  const mode = resolveVisibleRepliesMode({ cfg, mode: 'user_request', chatType: 'direct' });
  const run = adapters.inboundRun;
  await runWithRequestContext({ target, accountId, appId: account.appId, openId: peer, messageId: anchor }, async () => {
    try {
      await run({
        channel: 'qqbot', accountId, raw: { interactionId, label },
        adapter: {
          ingest: (raw: unknown) => ({ id: messageId, rawText: text, textForAgent: text, textForCommands: '', raw }),
          resolveTurn: () => ({
            channel: 'qqbot', accountId, cfg, route: { agentId: route.agentId, sessionKey },
            ctxPayload, delivery: { deliver: replies.deliver, onError: () => log.warn('[choice] delivery failed') },
            replyOptions: {
              runId: messageId, queueModeOverride: 'followup',
              ...(mode === 'message_tool' ? { sourceReplyDeliveryMode: 'message_tool_only' } : {}),
            },
          }),
        },
      });
    } finally {
      await replies.finish();
    }
  });
}
