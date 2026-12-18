import assert from 'node:assert/strict';
import { QQBotGateway } from '../src/gateway/qqbot-gateway.js';
import { GroupReceiveScope } from '../src/features/group-receive-scope.js';
import { createAccessInjector, createPolicyInjector } from '../src/middleware/policy-injector.js';
import { dynamicAccessControl } from '../src/middleware/access-control.js';
import { resolveRoomEventPolicy } from '../src/features/room-event.js';
import type { ResolvedQQBotAccount } from '../src/types.js';

let now = 0;
let calls = 0;
let setting: unknown = 'all';
const scopes = new GroupReceiveScope(async path => {
  assert.equal(path, '/v2/groups/G/bot_state');
  calls++;
  return { recv_msg_setting: setting };
}, () => now);
assert.deepEqual(await Promise.all([scopes.receivesAll('G'), scopes.receivesAll('G')]), [true, true]);
assert.equal(calls, 1);
assert.equal(scopes.peek('G'), true);
for (setting of ['only_mention', 'mention_and_context', 'future', undefined]) {
  scopes.invalidate({ group_openid: 'G', recv_msg_setting: 'all' });
  assert.equal(await scopes.receivesAll('G'), false);
}
setting = 'all';
assert.equal(await scopes.receivesAll('G'), false);
now += 31_000;
assert.equal(await scopes.receivesAll('G'), true);
now += 61_000;
assert.equal(scopes.peek('G'), false);
assert.equal(await scopes.receivesAll('../invalid'), false);
assert.equal(calls, 6);
let finish!: (value: unknown) => void;
const delayed = new GroupReceiveScope(() => new Promise(resolve => { finish = resolve; }));
const pending = delayed.receivesAll('G');
await Promise.resolve();
delayed.invalidate({ group_openid: 'G' });
finish({ recv_msg_setting: 'all' });
assert.equal(await pending, false);
const other = new GroupReceiveScope(async () => ({ recv_msg_setting: 'all' }));
assert.equal(await other.receivesAll('G'), true);
assert.equal(scopes.peek('G'), false);
other.clear();
assert.equal(other.peek('G'), false);
assert.equal(await new GroupReceiveScope(() => new Promise(() => {}), Date.now, 5).receivesAll('G'), false);
assert.equal(await new GroupReceiveScope(async () => { throw Error('offline'); }).receivesAll('G'), false);
const limited = new GroupReceiveScope(async () => ({ recv_msg_setting: 'all' }), () => 0);
assert.equal((await Promise.all(Array.from({ length: 30 }, (_, i) => limited.receivesAll(String(i))))).filter(Boolean).length, 25);

const account = (config: object) => ({ accountId: 'default', appId: '123', config } as ResolvedQQBotAccount);
async function inbound(config: object, all: boolean, kind = 'group') {
  const a = account(config);
  const ctx: any = { state: {}, message: { kind, groupOpenid: 'G', senderId: 'U' }, stop() {} };
  let requests = 0;
  const check = dynamicAccessControl({ accountId: a.accountId, getRuntime: () => undefined });
  const inject = createPolicyInjector(a, { receivesAll: async () => { requests++; return all; } });
  await createAccessInjector(a)(ctx, async () => {
    await check(ctx, async () => { await inject(ctx, async () => {}); });
  });
  return [requests, ctx.state.policy.group?.requireMention, ctx.state.roomEventPolicy?.effectiveMode];
}
assert.deepEqual(await inbound({}, true), [1, false, 'room_event']);
assert.deepEqual(await inbound({}, false), [1, true, 'user_request']);
assert.deepEqual(await inbound({ groupPolicy: 'disabled' }, true), [0, undefined, undefined]);
assert.deepEqual(await inbound({}, true, 'c2c'), [0, undefined, undefined]);
assert.deepEqual(await inbound({ groups: { '*': { mode: 'mention' } } }, true), [0, true, 'user_request']);
assert.deepEqual(await inbound({ groups: { '*': { mode: 'mention' }, G: { mode: 'auto' } } }, true), [1, false, 'room_event']);
assert.deepEqual(await inbound({ groups: { G: { mode: 'room_event' } } }, false), [0, false, 'room_event']);
assert.deepEqual(await inbound({ defaultRequireMention: false }, true), [0, false, 'user_request']);
assert.deepEqual(await inbound({ groups: { G: { requireMention: true } } }, true), [0, true, 'user_request']);
const resolve = (cfg: any) => resolveRoomEventPolicy({ cfg, account: account({}), groupOpenid: 'G', receivesAll: true });
assert.equal(resolve({ messages: { groupChat: { unmentionedInbound: 'user_request' } } }).source, 'global');
assert.equal(resolve({ channels: { qqbot: { groups: { G: { tools: { deny: ['message'] } } } } } }).degraded, true);
// 验证真实网关注册的 SDK 监听器。事件载荷只通知失效，不可直接打开全量接收。
const handlers = new Map<string, (data?: unknown) => void>();
const gateway = Object.assign(Object.create(QQBotGateway.prototype), {
  groupScope: other,
  account: account({}),
  log: { info() {}, child() { return this; } },
  bot: { on: (name: string, listener: () => void) => handlers.set(name, listener), start: async () => {} },
});
await gateway.start();
for (const type of ['rawEvent', 'resumed', 'ready']) {
  assert.equal(await other.receivesAll('G'), true);
  handlers.get(type)!({ eventType: 'GROUP_BOT_RECV_SCOPE_CHANGE', data: { group_openid: 'G' } });
  assert.equal(other.peek('G'), false);
}
console.log('QQ group auto scope tests passed');
