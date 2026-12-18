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
const api = {
  async get(path: string) {
    assert.ok(path.startsWith('/v2/groups/G/'));
    switch (path.slice('/v2/groups/G'.length)) {
      case '/info': return { group_openid: 'G', owner_openid: 'owner' };
      case '/members/A': return { member_openid: 'A', member_role: role, bot: false };
      case '/bot_state':
        if (invalidate) events.get('rawEvent')!({ eventType: 'GROUP_BOT_PERMISSION_CHANGE', data: { group_openid: 'G' } });
        return { member_role: 'admin', member_openid: 'bot',
          admin_permissions: [{ permission: 'remove_member', group_authorized: authorized }] };
      case '/restrict_chat_setting': return { members: muted ? [{ member_openid: 'B' }] : [] };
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
  adminChecks: new Map(), adminWrites: new Map(),
  account: { ...turn, enabled: true, config: {} },
  log: { info() {}, child() { return this; } },
  bot: { api, on: (name: string, listener: () => void) => events.set(name, listener), start: async () => {} },
});
await gateway.start();
registerGateway(turn.accountId, gateway);
const tool = groupAdminTool({ messageChannel: 'qqbot' })!;
const remove = { action: 'remove_member', memberId: 'B' };
async function run(input: unknown, messageId = '1', senderId = 'A', target = 'qqbot:group:G') {
  return runWithRequestContext({ ...turn, messageId, openId: senderId, target }, () =>
    withGroupAdminTurn({ ...turn, messageId, senderId }, async () =>
      (await tool.execute('call', input)).details as Record<string, unknown>));
}
try {
  assert.equal(groupAdminTool({ messageChannel: 'discord' }), null);
  assert.equal((await tool.execute('call', remove)).details?.success, false);
  assert.equal((await run(remove, '1', 'A', 'qqbot:group:H')).success, false);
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
  assert.equal((await run(remove, '5')).code, 'PERMISSION_DENIED');
  error = Error('timeout');
  assert.equal((await run(remove, '6')).code, 'OUTCOME_UNKNOWN');
  assert.equal((await run(remove, '6')).code, 'ALREADY_SUBMITTED');
} finally {
  unregisterGateway(turn.accountId, gateway);
}
