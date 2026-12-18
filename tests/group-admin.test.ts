import assert from 'node:assert/strict';
import { QQBotGateway } from '../src/gateway/qqbot-gateway.js';
import { groupAdminTool } from '../src/features/group-admin.js';
import { registerGateway, unregisterGateway } from '../src/outbound/outbound-service.js';
import { runWithRequestContext, withGroupAdminTurn } from '../src/request-context.js';

const turn = { groupId: 'G', senderId: 'A', accountId: 'test', appId: '123', sessionKey: 'session', messageId: '1' };
const events = new Map<string, (e: unknown) => void>();
const posts: unknown[] = [];
let role = 'member';
let authorized = false;
let invalidate = false;
let error: unknown;
let muted = false;
let scope = 'all';
let mutedMember = 'B';
const api = {
  async get(path: string) {
    assert.ok(path.startsWith('/v2/groups/G/'));
    switch (path.slice('/v2/groups/G'.length)) {
      case '/info': return { group_openid: 'G', owner_openid: 'owner' };
      case '/members/A': return { member_openid: 'A', member_role: role, bot: false };
      case '/bot_state':
        if (invalidate) events.get('rawEvent')!({ eventType: 'GROUP_BOT_PERMISSION_CHANGE', data: { group_openid: 'G' } });
        return { recv_msg_setting: scope, member_role: 'admin', member_openid: 'bot',
          admin_permissions: [{ permission: 'remove_member', group_authorized: authorized }] };
      case '/restrict_chat_setting': return { members: muted ? [{ member_openid: mutedMember }] : [] };
      case '/join_request_list': return { list: [{ member_openid: 'B', join_request_id: 'id' }] };
      case '/announces': return { announces: [] };
      default: throw Error(path);
    }
  },
  async post(path: string, body: unknown) {
    posts.push([path, body]);
    if (error) throw error;
    return { remove_members_result: 'success' };
  },
};
const gateway = Object.assign(Object.create(QQBotGateway.prototype), {
  roleCutoff: 0, groupRoleCutoffs: new Map(), adminChecks: new Map(), adminWrites: new Map(),
  account: { ...turn, enabled: true, config: {} },
  log: { info() {}, child() { return this; } },
  bot: { api, on: (name: string, listener: () => void) => events.set(name, listener), start: async () => {} },
});
await gateway.start();
registerGateway(turn.accountId, gateway);
const factory = () => groupAdminTool({ messageChannel: 'qqbot' });
const inGroup = <T>(fn: () => Promise<T>) =>
  runWithRequestContext({ ...turn, openId: 'A', target: 'qqbot:group:G' }, () =>
    withGroupAdminTurn({ ...turn }, fn));
const tool = await inGroup(async () => factory()!);
const remove = { action: 'remove_member', memberId: 'B' };
async function run(input: unknown, messageId = '1', senderId = 'A', target = 'qqbot:group:G') {
  return runWithRequestContext({ ...turn, messageId, openId: senderId, target }, () =>
    withGroupAdminTurn({ ...turn, messageId, senderId }, async () =>
      (await factory()?.execute('call', input))?.details as Record<string, unknown>));
}
try {
  assert.equal(factory(), null);
  for (const to of [undefined, 'A', 'c2c:A', 'qqbot:c2c:A', 'qqbot:group:G']) {
    const ctx = { messageChannel: 'qqbot', deliveryContext: { to } };
    assert.equal(groupAdminTool(ctx), null);
    assert.equal(runWithRequestContext({ target: 'qqbot:c2c:A' }, () => groupAdminTool(ctx)), null);
  }
  await inGroup(async () => {
    assert.equal(factory()?.name, 'qqbot_group_admin');
    for (const to of ['G', 'group:G', 'qqbot:group:G']) {
      assert.ok(groupAdminTool({ deliveryContext: { channel: 'qqbot', to } }));
    }
    for (const ctx of [{ messageChannel: 'discord' }, { deliveryContext: { to: 'c2c:A' } },
      { deliveryContext: { to: 'qqbot:group:H' } }, { sessionKey: 'other' },
      { agentAccountId: 'other' }, { backgroundRun: {} }, { memoryFlush: {} }]) {
      assert.equal(groupAdminTool(ctx), null);
    }
    assert.equal((await tool.execute('stale', remove)).details?.success, false);
  });
  assert.equal(groupAdminTool({ messageChannel: 'discord' }), null);
  assert.equal((await tool.execute('call', remove)).details?.success, false);
  assert.equal(await run(remove, '1', 'A', 'qqbot:group:H'), undefined);
  for (const action of ['info', 'status', 'announcements']) assert.equal((await run({ action })).success, true);
  for (const action of ['mute_list', 'join_requests']) assert.equal((await run({ action })).code, 'PERMISSION_DENIED');
  assert.equal((await run(remove)).code, 'PERMISSION_DENIED');
  role = 'admin';
  assert.equal((await run(remove)).code, 'PERMISSION_DENIED');
  authorized = true;
  for (const memberId of ['owner', 'A', 'bot', '../bad']) assert.equal((await run({ ...remove, memberId })).success, false);
  assert.equal((await run({ ...remove, groupId: 'H' })).code, 'INVALID_ARGUMENT');
  invalidate = true;
  assert.equal((await run(remove)).code, 'CONTEXT_CHANGED');
  assert.equal(posts.length, 0);
  invalidate = false;
  const results = await Promise.all([run(remove), run(remove)]);
  assert.equal(results.filter(r => r.success).length, 1);
  assert.deepEqual(posts, [['/v2/groups/G/batch_remove_members', { member_openids: ['B'] }]]);
  const mute = { action: 'mute', memberId: 'B', duration: 60 };
  assert.equal((await run({ ...mute, duration: 0 }, '2')).success, false);
  assert.equal((await run(mute, '2')).success, true);
  assert.match(JSON.stringify(posts.at(-1)), /"op":"add"/);
  muted = true;
  assert.equal((await run(mute, '3')).success, true);
  assert.match(JSON.stringify(posts.at(-1)), /"op":"update"/);
  assert.equal((await run({ action: 'unmute', memberId: 'B' }, '4')).success, true);
  assert.match(JSON.stringify(posts.at(-1)), /"op":"del"/);
  for (const action of ['mute_list', 'join_requests']) assert.equal((await run({ action })).success, true);
  for (const action of ['approve_join', 'reject_join']) {
    assert.equal((await run({ action, memberId: 'B', requestId: 'id' }, action, 'owner')).success, true);
    assert.deepEqual(posts.at(-1), ['/v2/groups/G/approval_join_request/B',
      { op: action === 'approve_join' ? 'approve' : 'decline', join_request_id: 'id' }]);
  }
  error = { bizCode: 40103011 };
  assert.match(String((await run(remove, '5')).message), /白名单/);
  for (const [bizCode, hint] of [[11253, /应用/], [40012010, /应用/], [11703, /管理员/], [40011030, /管理员/]] as const) {
    error = { bizCode };
    assert.match(String((await run(remove, String(bizCode))).message), hint);
  }
  error = Error('timeout');
  assert.equal((await run(remove, '6')).code, 'OUTCOME_UNKNOWN');
  assert.equal((await run(remove, '6')).code, 'ALREADY_SUBMITTED');
  error = undefined;
  muted = false;
  role = 'member';
  const sentAt = Date.now() - 100;
  gateway.groupRoleCutoffs.clear();
  events.get('rawEvent')!({ eventType: 'GROUP_MEMBER_ROLE_CHANGE', data: { group_openid: 'OTHER' } });
  const room = (input: unknown, messageId: string, props: Record<string, unknown> = {}) =>
    runWithRequestContext({ ...turn, messageId, openId: 'A', target: 'qqbot:group:G' }, () =>
      withGroupAdminTurn({ ...turn, messageId, roomEvent: true, role: 'member', sentAt, ...props }, async () =>
        (await factory()?.execute('call', input))?.details as Record<string, unknown>));
  const before = posts.length;
  const selfMute = { ...mute, memberId: 'A', duration: 7200 };
  assert.equal((await room(selfMute, '7', { roomEvent: false })).success, false);
  assert.equal((await room(remove, '7', { roomEvent: false })).success, false);
  assert.equal((await room(remove, '7', { role: undefined })).success, false);
  assert.equal((await room(remove, '7', { sentAt: Date.now() - 130000 })).success, false);
  assert.equal((await room({ ...remove, memberId: 'owner' }, '7')).success, false);
  assert.equal((await room({ ...remove, memberId: 'bot' }, '7')).success, false);
  assert.equal((await room({ ...remove, roomEvent: true }, '7')).success, false);
  scope = 'mention_and_context';
  assert.equal((await room(remove, '7')).success, false);
  scope = 'all';
  authorized = false;
  assert.equal((await room(remove, '7')).success, false);
  authorized = true;
  assert.equal(posts.length, before);
  assert.equal((await room(selfMute, '7')).success, true);
  const [, body] = posts.at(-1) as [string, { members: { member_openid: string; mute_expire_at: string }[] }];
  assert.equal(body.members[0].member_openid, 'A');
  assert.ok(Math.abs(Date.parse(body.members[0].mute_expire_at) - Date.now() - 7200000) < 2000);
  assert.equal((await room(remove, '7')).code, 'ALREADY_SUBMITTED');
  muted = true;
  assert.equal((await room({ action: 'unmute', memberId: 'B' }, 'unmute')).success, true);
  assert.equal((await room(remove, 'remove')).success, true);
  assert.equal((await room({ action: 'approve_join', memberId: 'B', requestId: 'id' }, 'approve')).success, true);
  assert.equal((await room(remove, '8', { role: 'admin' })).success, true);
  events.get('rawEvent')!({ eventType: 'GROUP_MEMBER_ROLE_CHANGE', data: { group_openid: 'G' } });
  assert.equal((await room(remove, '9', { role: 'admin', sentAt: Date.now() - 50 })).success, false);
  assert.equal(posts.length, before + 5);
} finally {
  unregisterGateway(turn.accountId, gateway);
}
