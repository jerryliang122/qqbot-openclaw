import assert from 'node:assert/strict';
import { autoMuteRule, groupAuthor, roomInstruction } from '../src/features/room-moderation.js';
import { buildIngressPayload, rebuildIngressMember } from '../src/features/ingress-payload.js';

for (const str of ['', '禁言广告', '[auto-mute:0] spam', '[auto-mute:3601] spam',
  '[auto-mute:1]', '[auto-mute:1] x\n[auto-mute:2] y', '引用 [auto-mute:1] spam']) {
  assert.equal(autoMuteRule(str), undefined);
}
const rule = autoMuteRule('普通提示\n[auto-mute:600] 连续发布广告');
assert.deepEqual(rule, { seconds: 600, condition: '连续发布广告' });
assert.match(roomInstruction('member', rule)!, /连续发布广告/);
assert.equal(roomInstruction('member'), undefined);
assert.doesNotMatch(roomInstruction('admin', rule)!, /auto_mute/);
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
