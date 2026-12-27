import type { InlineKeyboard } from '../types.js';
import { sharedState } from '../utils/shared-state.js';
import { randomUUID } from 'node:crypto';
import type { OpenClawConfig } from 'openclaw/plugin-sdk';
import { resolveQQBotAccount, resolveQQBotInlineButtonsScope, isQQBotInlineButtonsEnabledForTarget } from '../config.js';
import { inferQQBotChatType, parseTarget } from '../outbound/target.js';
import { resolveQqbotAccessPolicy } from '../middleware/access-policy.js';
import { normalizeAllowFromEntry, normalizeAllowFromList } from '../utils/allow-from.js';

type Reply = (text: string, anchorMsgId?: string) => Promise<void>;
type Context = {
  channel: 'qqbot';
  accountId: string;
  conversationId: string;
  senderId: string;
  choiceLabel?: string;
  auth: { isAuthorizedSender: boolean };
  callback: { data: string; namespace: string; payload: string };
  respond: { reply: Reply };
};

export const statusAction = 'qqbot:status';
export const choiceAction = 'qqbot:choice';
export const registration = {
  channel: 'qqbot',
  namespace: 'qqbot',
  async handler(input: unknown) {
    const ctx = input as Context;
    if (!ctx.auth.isAuthorizedSender ||
        ctx.conversationId !== 'qqbot:c2c:' + ctx.senderId) return { handled: false };
    if (ctx.callback.data === choiceAction && ctx.choiceLabel) {
      return { handled: true, submitText: ctx.choiceLabel };
    } else if (ctx.callback.data === statusAction) {
      await ctx.respond.reply('QQ 私聊按钮回调已收到，连接正常。');
    } else {
      return { handled: false };
    }
    return { handled: true };
  },
};

interface ChoiceCard {
  selected?: string;
  interactionId?: string;
  notified?: boolean;
}
const VALID_MS = 5 * 60_000;
// Keep verified handles briefly for expiry feedback. Never reply to unknown data.
const FEEDBACK_MS = 5 * 60_000;

// Only opaque, single-use handles cross the wire. Restart or eviction fails closed.
// Rendering and gateway dispatch can run in separate plugin module instances.
const { pending, resolving, resolved } = sharedState('interactiveCallbacks', () => ({
  pending: new Map<string, {
    accountId: string;
    appId: string;
    peer: string;
    buttonId: string;
    anchor?: string;
    sessionKey?: string;
    choice?: { label: string; card: ChoiceCard };
    expires: number;
  }>(),
  resolving: new Set<string>(),
  resolved: new Set<string>(),
}));

function allowed(cfg: OpenClawConfig, accountId: string, peer: string) {
  const account = resolveQQBotAccount(cfg, accountId);
  const scope = resolveQQBotInlineButtonsScope(cfg, accountId);
  if (!peer || !account.enabled || !account.markdownSupport ||
      !isQQBotInlineButtonsEnabledForTarget(scope, 'qqbot:c2c:' + peer, account)) return;
  const { dmMode, dmAllowFrom } = resolveQqbotAccessPolicy(account);
  const list = normalizeAllowFromList(dmAllowFrom);
  if (dmMode === 'disabled' || (dmMode !== 'open' && dmAllowFrom.length &&
      !list.includes('*') && !list.includes(normalizeAllowFromEntry(peer)))) return;
  return account;
}

export function callbackIssuer(cfg: OpenClawConfig, accountId: string, to?: string) {
  if (!to || inferQQBotChatType(to) !== 'direct') return;
  const peer = parseTarget(to).targetId;
  const account = allowed(cfg, accountId, peer);
  if (!account?.appId) return;
  // One issuer per presentation, including choices spread over several rows.
  // The status probe remains independent of the mutually exclusive choices.
  const card: ChoiceCard = {};
  const now = Date.now();
  const expires = now + VALID_MS;
  for (const [key, entry] of pending) {
    if (entry.expires + FEEDBACK_MS > now) break;
    pending.delete(key);
  }
  return (buttonId: string, label?: string) => {
    const key = 'cb:' + randomUUID();
    if (pending.size >= 4096) pending.delete(pending.keys().next().value!);
    pending.set(key, {
      accountId, appId: account.appId, peer, buttonId, expires,
      choice: label ? { label, card } : undefined,
    });
    return key;
  };
}

// Only convert a complete set of locally issued choices. Mixed controls need their callbacks.
export function nativeChoicePrompts(keyboard: InlineKeyboard, accountId: string, to: string) {
  if (inferQQBotChatType(to) !== 'direct') return;
  const buttons = keyboard.content.rows.flatMap(row => row.buttons);
  if (!buttons.length || buttons.length > 3) return;
  const peer = parseTarget(to).targetId;
  const prompts: { text: string }[] = [];
  for (const button of buttons) {
    const entry = pending.get(button.action?.data ?? '');
    const text = entry?.choice?.label;
    if (button.group_id !== 'choice' || !entry || entry.accountId !== accountId ||
        entry.peer !== peer || entry.expires <= Date.now() || !text ||
        text !== button.render_data?.label || Array.from(text).length > 20) return;
    prompts.push({ text });
  }
  return prompts;
}

export function bindCallbackAnchor(data: string, accountId: string, to: string, anchor?: string, sessionKey?: string) {
  const entry = pending.get(data);
  if (entry && entry.accountId === accountId && inferQQBotChatType(to) === 'direct' &&
      entry.peer === parseTarget(to).targetId) {
    entry.anchor ??= anchor;
    entry.sessionKey ??= sessionKey;
  }
}

export async function dispatchCallback(cfg: OpenClawConfig, accountId: string, peer: string,
  data: string, buttonId: string, interactionId: string, reply: Reply,
  submit?: (label: string, sessionKey: string, anchor?: string) => Promise<void>) {
  const entry = pending.get(data);
  if (!entry || !interactionId || entry.accountId !== accountId || entry.peer !== peer ||
      entry.buttonId !== buttonId ||
      !entry.appId || allowed(cfg, accountId, peer)?.appId !== entry.appId) return;
  const card = entry.choice?.card;
  if (card?.interactionId === interactionId || card?.notified) return;
  const now = Date.now();
  if (now >= entry.expires) {
    pending.delete(data);
    if (now >= entry.expires + FEEDBACK_MS) return;
    if (card) card.notified = true;
    await reply('按钮已过期，请直接回复文字或请求新的按钮。', entry.anchor);
    return;
  }
  // Claim synchronously before import/dispatch, even if a retry has a new event ID.
  if (card && entry.choice) {
    if (card.selected !== undefined) {
      card.notified = true;
      await reply('这张卡片已选择「' + card.selected + '」，不会重复提交。如需更改，请直接回复文字。', entry.anchor);
      return;
    }
    card.interactionId = interactionId;
    card.selected = entry.choice.label;
  } else {
    pending.delete(data);
  }
  const { createChannelInteractiveDispatcher } = await import('openclaw/plugin-sdk/plugin-runtime');
  const dispatch = createChannelInteractiveDispatcher<'qqbot', 'callback', Context, { handled?: boolean; submitText?: string } | void>({
    channel: 'qqbot', interactiveKey: 'callback',
  });
  return dispatch({
    data: entry.choice ? choiceAction : statusAction,
    dedupeId: JSON.stringify([accountId, interactionId]),
    ctx: { accountId, conversationId: 'qqbot:c2c:' + peer, senderId: peer,
      choiceLabel: entry.choice?.label,
      auth: { isAuthorizedSender: true }, callback: {} },
    respond: { reply: (text: string) => reply(text, entry.anchor) },
    afterInvoke: async result => {
      if (!result?.handled || !entry.choice || result.submitText !== entry.choice.label) return;
      if (!submit || !entry.sessionKey) {
        await reply('无法确认原会话，请直接发送选项文字。', entry.anchor);
        return;
      }
      await submit(entry.choice.label, entry.sessionKey, entry.anchor);
    },
  });
}

// A decision belongs to the approval request, not to an individual button.
// The gateway remains authoritative across restarts and multiple processes.
export async function decideOnce(kind: string, id: string, decide: () => Promise<void>) {
  const key = JSON.stringify([kind, id]);
  if (resolving.has(key) || resolved.has(key)) return false;
  resolving.add(key);
  try {
    await decide();
    if (resolved.size >= 4096) resolved.delete(resolved.values().next().value!);
    resolved.add(key);
    return true;
  } finally {
    resolving.delete(key);
  }
}
