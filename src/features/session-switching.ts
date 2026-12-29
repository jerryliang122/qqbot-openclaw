import { createHash } from 'node:crypto';
import { privateSessionMenu, type SessionReply } from './session-menu.js';
import { sharedState } from '../utils/shared-state.js';
import type { ResolvedQQBotAccount } from '../types.js';

type Route = { sessionKey: string; agentId: string; accountId?: string };
type Conversation = { channel: 'qqbot'; accountId: string; conversationId: string };
type Config = { session?: { store?: string } };

// 路由锁和重置命令分开排队。普通模型 turn 不持有锁，/stop 可以中断。
const pending = sharedState('sessionSwitching.pending', () => new Map<string, Promise<void>>());
async function ordered<T>(key: string, task: () => Promise<T>): Promise<T> {
  const result = (pending.get(key) ?? Promise.resolve()).then(task);
  const tail = result.then(() => {}, () => {});
  pending.set(key, tail);
  try {
    return await result;
  } finally {
    if (pending.get(key) === tail) pending.delete(key);
  }
}

// Core 完成 /new 或 /reset 之前，同一私聊的新消息可能中止正在提交的 reset。
export function dispatchAfterReset(
  account: ResolvedQQBotAccount, peer: string, command: string | undefined, run: () => Promise<void>,
): Promise<void> {
  const key = 'reset:' + digest([account.accountId, account.appId, peer]);
  if (command && /^\/(?:new|reset|switch|sessions)(?:\s|$)/i.test(command)) return ordered(key, run);
  const barrier = pending.get(key);
  return barrier ? barrier.then(run) : run();
}

export async function startSessionBindings(accountId: string) {
  const { createAccountScopedConversationBindingManagerV2 } = await import('openclaw/plugin-sdk/thread-bindings-runtime');
  return createAccountScopedConversationBindingManagerV2({
    channel: 'qqbot', accountId, stateKey: Symbol.for('qqbot.sessionSwitching.v1'),
    // A private chat must not silently revert to its original key after inactivity.
    cfg: { session: { threadBindings: { idleHours: 0, maxAgeHours: 0 } } },
    toStoredTargetKind: (kind: string) => kind,
    toSessionBindingTargetKind: (kind: string) => kind,
  });
}

function digest(parts: string[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export interface SwitchRequest {
  messageId: string;
  target: string;
  authorized: () => Promise<boolean>;
}

async function withPrivateBinding<T extends Route, R>(
  account: ResolvedQQBotAccount, base: T, peer: string,
  run: (state: { previous: T; ownedPrefix: string; scope: string; bind: (key: string) => Promise<T>;
    useDefault: () => Promise<void> }) => Promise<R>,
): Promise<R> {
  const { accountId, appId } = account;
  const { agentId } = base;
  if (!agentId || !peer || !appId || (base.accountId && base.accountId !== accountId)) {
    throw new Error('Invalid private session scope');
  }
  const scope = digest([accountId, appId, agentId, peer]);
  const conversation: Conversation = { channel: 'qqbot', accountId, conversationId: scope };
  return ordered(scope, async () => {
    const { resolveRuntimeConversationBindingRouteAsync, getSessionBindingService } =
      await import('openclaw/plugin-sdk/conversation-binding-runtime');
    const prefix = 'agent:' + agentId + ':qqbot:session:';
    const ownedPrefix = prefix + scope + ':';
    let bindingId: string | undefined;
    async function current(): Promise<T> {
      const result = await resolveRuntimeConversationBindingRouteAsync({ conversation, route: base });
      if (result.bindingOwnerAvailable === false || !getSessionBindingService().getCapabilities(conversation).adapterAvailable) {
        throw new Error('QQBot session binding unavailable');
      }
      bindingId = result.bindingRecord?.bindingId;
      if (!result.bindingRecord) return base;
      const route = result.route;
      // Preserve an existing pre-menu binding, but never offer legacy keys for selection.
      const expected = route.sessionKey.startsWith(ownedPrefix) ? ownedPrefix : prefix;
      if (route.agentId !== agentId || !route.sessionKey.startsWith(expected) ||
          !/^[a-f0-9]{64}$/.test(route.sessionKey.slice(expected.length)) ||
          route.sessionKey !== result.bindingRecord.targetSessionKey) {
        throw new Error('Unexpected QQBot session binding');
      }
      return route;
    }
    async function bind(sessionKey: string) {
      try {
        await getSessionBindingService().bind({ conversation, targetKind: 'session', placement: 'current', targetSessionKey: sessionKey });
      } catch (error) {
        // A worker may fail after commit. Only continue on a confirmed switch.
        if ((await current()).sessionKey !== sessionKey) throw error;
      }
      const confirmed = await current();
      if (confirmed.sessionKey !== sessionKey) throw new Error('QQBot session switch not confirmed');
      return confirmed;
    }
    async function useDefault() {
      if (!bindingId) throw new Error('Missing current binding');
      await getSessionBindingService().unbind({
        bindingId, scope: { channel: 'qqbot', accountId }, reason: 'user-request',
      });
      if ((await current()).sessionKey !== base.sessionKey) throw new Error('Default route not restored');
    }
    return run({ previous: await current(), ownedPrefix, scope, bind, useDefault });
  });
}

export async function managePrivateSessions(
  account: ResolvedQQBotAccount, cfg: Config, base: Route, peer: string, command: string,
  authorized: () => Promise<boolean>,
): Promise<SessionReply> {
  if (!await authorized()) return { text: '无权管理此会话。' };
  if (!account.config.sessionSwitching?.enabled) return { text: '当前机器人未开启私聊多会话，请联系管理员开启 sessionSwitching.enabled。' };
  return withPrivateBinding(account, base, peer, async ({ previous, ownedPrefix, bind, useDefault }) => {
    const { agentId } = base;
    const { resolveStorePath, listSessionEntriesAsync, getSessionEntryAsync } =
      await import('openclaw/plugin-sdk/session-store-runtime');
    const store = { agentId, storePath: resolveStorePath(cfg.session?.store, { agentId }) };
    const entries = await listSessionEntriesAsync(store);
    return privateSessionMenu(command, entries, ownedPrefix, previous.sessionKey, base.sessionKey,
      async (sessionKey, sessionId) => {
        if (sessionKey === base.sessionKey) return useDefault();
        const live = await getSessionEntryAsync({ ...store, sessionKey });
        if (!live || live.sessionId !== sessionId) throw new Error('Stale session');
        await bind(sessionKey);
      });
  });
}

export async function resolvePrivateRoute<T extends Route>(
  account: ResolvedQQBotAccount, cfg: Config, base: T, peer: string, request?: SwitchRequest,
): Promise<T | undefined> {
  if (!account.config.sessionSwitching?.enabled) return base;
  const { agentId } = base;
  const { accountId } = account;
  return withPrivateBinding(account, base, peer, async ({ previous, ownedPrefix, scope, bind }) => {
    if (!request || !await request.authorized()) return previous;
    if (!request.messageId) throw new Error('Missing QQBot switch message identity');
    // Stable key for the same delivery, including retries after a process restart.
    const delivery = digest([scope, request.messageId]);
    const sessionKey = ownedPrefix + delivery;
    if (previous.sessionKey === sessionKey) return undefined;
    const { resolveStorePath, getSessionEntryAsync, recordSessionMetaFromInbound } =
      await import('openclaw/plugin-sdk/session-store-runtime');
    const storePath = resolveStorePath(cfg.session?.store, { agentId });
    const entry = { agentId, sessionKey, storePath };
    if (await getSessionEntryAsync(entry)) return undefined; // late replay of a superseded command
    // Do not replay a /new delivered before the scoped key format was introduced.
    const legacyKey = 'agent:' + agentId + ':qqbot:session:' + delivery;
    if (await getSessionEntryAsync({ ...entry, sessionKey: legacyKey })) return undefined;
    const created = await recordSessionMetaFromInbound({
      storePath, sessionKey, createIfMissing: true,
      ctx: {
        Provider: 'qqbot', Surface: 'qqbot', AccountId: accountId, ChatType: 'direct',
        From: request.target, To: request.target, SenderId: peer, SessionKey: sessionKey,
      },
    });
    if (!created?.sessionId) throw new Error('QQBot session initialization failed');
    return bind(sessionKey);
  });
}
