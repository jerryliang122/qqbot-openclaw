import assert from 'node:assert/strict';
import { privateRecallActions, privateRecallHints, rememberPrivateSend } from '../src/features/private-recall.js';
import { runWithRequestContext } from '../src/request-context.js';

const calls: string[][] = [];
const actions = privateRecallActions(async (...args) => {
  calls.push(args);
  if (args[2] === 'retry' && calls.length === 1) throw new Error('QQ error');
});
const describe = actions.describeMessageTool;
assert.deepEqual(describe({ cfg: {}, chatType: 'direct' })?.actions, ['send', 'unsend', 'delete']);
for (const chatType of ['group', 'channel', undefined] as const) {
  assert.deepEqual(describe({ cfg: {}, chatType })?.actions, ['send']);
}
const ctx = { accountId: 'a', appId: 'app', openId: 'p', target: 'qqbot:c2c:p' };
const send = (id: string, targetId = 'p', scope = 'c2c') =>
  rememberPrivateSend('a', 'app', { scope, targetId }, id, 'image');
const invoke = async (messageId: string, overrides = {}) => actions.handleAction!({
  cfg: {}, channel: 'qqbot', action: 'unsend', params: { messageId }, ...overrides,
});
send('foreign', 'other');
send('group', 'p', 'group');
send('retry');
send('photo');
send('photo');
await assert.rejects(invoke('photo'));
await runWithRequestContext({ ...ctx, target: 'qqbot:group:p' }, async () => {
  assert.deepEqual(privateRecallHints(), []);
  await assert.rejects(invoke('photo'));
});
await runWithRequestContext(ctx, async () => {
  const tokens = privateRecallHints()[0].match(/qq-[a-f0-9]{12}/g)!;
  assert.equal(tokens.length, 2);
  await assert.rejects(invoke('foreign'));
  await assert.rejects(invoke('group'));
  await assert.rejects(invoke('photo', { accountId: 'other' }));
  await assert.rejects(invoke('photo', { toolContext: { currentChatType: 'group' } }));
  await assert.rejects(invoke('photo', { params: { messageId: 'photo', to: 'qqbot:group:p' } }));
  await invoke('photo', { dryRun: true });
  assert.equal(calls.length, 0);
  await assert.rejects(invoke('retry'), /QQ error/);
  await invoke('retry', { action: 'delete', params: { message_id: 'retry', target: ctx.target } });
  const results = await Promise.allSettled([invoke(tokens[1]), invoke(tokens[1])]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  await assert.rejects(invoke('photo'));
  assert.deepEqual(calls, [['a', 'p', 'retry'], ['a', 'p', 'retry'], ['a', 'p', 'photo']]);
});
console.log('private recall OK');
