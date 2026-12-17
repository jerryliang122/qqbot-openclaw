import assert from 'node:assert/strict';
import { resolveGroupConfigFromAccount } from '../src/config.js';
import { consumeGroupHistory, historyBuffer } from '../src/features/history-store.js';
import type { ResolvedQQBotAccount } from '../src/types.js';
import type { MiddlewareContext, HistoryEntry } from '@tencent-connect/qqbot-nodejs';

const account = { config: { defaultRequireMention: false, groups: {
  '*': { mode: 'mention', unmentionedInbound: 'room_event', requireMention: false },
  room: { mode: 'room_event' },
  legacy: { unmentionedInbound: 'room_event' },
} } } as unknown as ResolvedQQBotAccount;
const cfg = resolveGroupConfigFromAccount(account, 'g');
assert.equal(cfg.requireMention, true);
assert.equal(cfg.unmentionedInboundExplicit, 'user_request');
assert.equal(cfg.historyLimit, 100);
for (const id of ['room', 'legacy']) {
  assert.equal(resolveGroupConfigFromAccount(account, id).unmentionedInboundExplicit, 'room_event');
}

const buffer = historyBuffer('acc');
async function receive(id: number, historyLimit = cfg.historyLimit, effectiveMode = 'user_request') {
  const ctx = {
    message: { kind: 'group', groupOpenid: 'g', messageId: String(id), senderId: 's', content: String(id) },
    state: { policy: { group: { historyLimit } }, roomEventPolicy: { effectiveMode } },
  } as unknown as MiddlewareContext;
  await buffer(ctx, async () => {});
  return (ctx.state.history as HistoryEntry[] | undefined)?.map(h => h.messageId);
}
for (let i = 1; i <= 101; i++) await receive(i);
assert.deepEqual(await receive(102), Array.from({ length: 100 }, (_, i) => String(i + 2)));
await receive(103);
consumeGroupHistory('acc', 'g', '102', 100);
consumeGroupHistory('acc', 'g', '99', 100);
assert.deepEqual(await receive(104), ['103']);
assert.equal(await receive(105, 100, 'room_event'), undefined);
assert.deepEqual(await receive(106, 1), ['104']);
assert.equal(await receive(107, 0), undefined);
assert.deepEqual(await receive(108), []);
