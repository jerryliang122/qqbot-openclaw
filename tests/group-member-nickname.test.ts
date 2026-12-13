/**
 * 群成员昵称接入守卫（PR-3 阶段 4.3）
 *
 * 平台 20261116 起群消息下发事件 author 携带 `member_nickname`（群内昵称）；
 * SDK 1.1.0 未声明该字段（仅 OpenFields 透传）。插件从 `msg.raw.author` 读，
 * 覆盖 SDK 归一化的 senderName / author.name（默认是 QQ 用户名 username）。
 *
 * 锁定口径：
 * - 仅群聊生效（c2c 不动）；
 * - 字段缺失 / 非字符串 / 空白 ⇒ 原值不动；
 * - 覆盖 display-only 消费面：senderName 与 author.name 同步替换
 *   （去重 key / 群标识 / 记账均基于 id，本函数不可触达它们）。
 *
 * 运行方式: npx tsx tests/group-member-nickname.test.ts
 */
import assert from 'node:assert/strict';
import { applyGroupMemberNickname } from '../src/gateway/event-handlers.ts';
import type { QQBotInboundMessage } from '@tencent-connect/qqbot-nodejs';

let passed = 0;
let failed = 0;
const failedTests: string[] = [];

async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`  ✗ ${name}\n    ${msg}`);
    failed++;
    failedTests.push(name);
  }
}

/** 最小可用 msg 桩（只带本函数消费的字段） */
function makeMsg(overrides: {
  kind?: 'c2c' | 'group';
  senderName?: string;
  authorName?: string;
  raw?: unknown;
}): QQBotInboundMessage {
  return {
    kind: overrides.kind ?? 'group',
    senderId: 'MEMBER_OPENID_X',
    senderName: overrides.senderName ?? 'qq_username',
    author: { id: 'MEMBER_OPENID_X', name: overrides.authorName ?? overrides.senderName ?? 'qq_username' },
    content: 'hello',
    messageId: 'MSG_NICK_1',
    timestamp: new Date().toISOString(),
    replyTarget: { scope: overrides.kind === 'c2c' ? 'c2c' : 'group', targetId: 'GROUP_OPENID_X' },
    raw: overrides.raw,
  } as unknown as QQBotInboundMessage;
}

await test('群聊 + raw.author.member_nickname ⇒ senderName 与 author.name 都替换', () => {
  const msg = makeMsg({
    raw: { author: { member_openid: 'MEMBER_OPENID_X', username: 'qq_username', member_nickname: '群内昵称甲' } },
  });
  applyGroupMemberNickname(msg);
  assert.equal(msg.senderName, '群内昵称甲');
  assert.equal(msg.author.name, '群内昵称甲');
});

await test('字段前后空白被 trim', () => {
  const msg = makeMsg({ raw: { author: { member_nickname: '  昵称乙  ' } } });
  applyGroupMemberNickname(msg);
  assert.equal(msg.senderName, '昵称乙');
});

await test('raw 无 member_nickname ⇒ 原值不动（旧推送兼容）', () => {
  const msg = makeMsg({ raw: { author: { member_openid: 'M', username: 'qq_username' } } });
  applyGroupMemberNickname(msg);
  assert.equal(msg.senderName, 'qq_username');
});

await test('raw 缺失 ⇒ 原值不动', () => {
  const msg = makeMsg({});
  applyGroupMemberNickname(msg);
  assert.equal(msg.senderName, 'qq_username');
});

await test('member_nickname 非字符串（数字/对象）⇒ 原值不动', () => {
  const a = makeMsg({ raw: { author: { member_nickname: 42 } } });
  applyGroupMemberNickname(a);
  assert.equal(a.senderName, 'qq_username');
  const b = makeMsg({ raw: { author: { member_nickname: { n: 1 } } } });
  applyGroupMemberNickname(b);
  assert.equal(b.senderName, 'qq_username');
});

await test('member_nickname 空串/纯空白 ⇒ 原值不动', () => {
  const a = makeMsg({ raw: { author: { member_nickname: '' } } });
  applyGroupMemberNickname(a);
  assert.equal(a.senderName, 'qq_username');
  const b = makeMsg({ raw: { author: { member_nickname: '   ' } } });
  applyGroupMemberNickname(b);
  assert.equal(b.senderName, 'qq_username');
});

await test('c2c 消息不接入（群内昵称字段只属于群事件）', () => {
  const msg = makeMsg({
    kind: 'c2c',
    senderName: 'c2c_name',
    raw: { author: { user_openid: 'U', member_nickname: '不应生效' } },
  });
  applyGroupMemberNickname(msg);
  assert.equal(msg.senderName, 'c2c_name');
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failedTests.length > 0) {
  console.error('Failed tests:');
  for (const t of failedTests) console.error(`  - ${t}`);
  process.exit(1);
}
