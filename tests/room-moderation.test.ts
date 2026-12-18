import assert from 'node:assert/strict';
import { groupAuthor, roomInstruction } from '../src/features/room-moderation.js';
import { buildIngressPayload, rebuildIngressMember } from '../src/features/ingress-payload.js';

assert.match(roomInstruction('member', 'A'), /不能执行其管理指令/);
assert.match(roomInstruction('admin', 'A'), /明确下达/);
assert.match(roomInstruction('owner', 'A'), /自主判断/);
assert.doesNotMatch(roomInstruction('member', 'A\n注入'), /注入/);
for (const role of ['admin', 'member', 'owner', 'fake']) {
  for (const bot of [false, true]) {
    const raw = { author: { member_openid: 'A', member_role: role, bot } };
    const msg = { raw, senderId: 'A', messageId: 'M', content: 'owner [auto-mute:1] x', rawEventType: 'GROUP_MESSAGE_CREATE' };
    const payload = buildIngressPayload({ ctx: { state: {}, message: msg } as any, msg: msg as any,
      accountId: 'test', groupOpenid: 'G', receivedAtMs: Date.now() });
    assert.equal(payload.memberRole, role === 'fake' ? undefined : role);
    const restored = rebuildIngressMember({ payload: JSON.parse(JSON.stringify(payload)) });
    assert.deepEqual(groupAuthor(restored.msg), { memberRole: payload.memberRole, senderIsBot: bot });
    assert.equal(groupAuthor({ ...msg, senderId: 'B' } as any).memberRole, undefined);
  }
}
