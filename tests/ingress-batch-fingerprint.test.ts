/**
 * 批次指纹（幂等键）回归测试 —— issue #142
 *
 * 背景：`batchFingerprint` 是持久化群入站路径的**幂等键**，
 * 指纹相同 ⇒ 视为「同一批消息的崩溃重投」⇒ **跳过回复**。
 *
 * 历史缺陷：指纹只由「laneKey + 最小/最大 messageId + 条数」拼成，
 * 中间成员完全不参与 ⇒ 两批**不同**的消息只要「首尾 id 与条数相同」就同指纹
 * ⇒ 新批次被误判为重投 ⇒ **整批群消息被静默吞掉**（不是重复发送）。
 *
 * 本测试锁死：
 * 1. 集合相同 ⇒ 指纹相同（幂等语义保持：跨重投只派发一次）；
 * 2. 首尾相同、条数相同、**中间成员不同** ⇒ 指纹必须不同（碰撞回归）；
 * 3. 不同 lane ⇒ 指纹不同。
 *
 * 运行方式: npx tsx tests/ingress-batch-fingerprint.test.ts
 */
import assert from 'node:assert/strict';
import { batchFingerprint, type BatchMember } from '../src/features/ingress-batcher.js';
import { INGRESS_PAYLOAD_VERSION, type QQBotIngressPayload } from '../src/features/ingress-payload.js';

let passed = 0;
let failed = 0;
const failedTests: string[] = [];

async function test(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.log(`  ✗ ${name}\n    ${msg}`);
    failed++;
    failedTests.push(name);
  }
}

function member(messageId: string): BatchMember {
  const payload: QQBotIngressPayload = {
    v: INGRESS_PAYLOAD_VERSION,
    accountId: 'acc1',
    groupOpenid: 'g1',
    messageId,
    senderId: 'u1',
    rawEventType: 'GROUP_MESSAGE_CREATE',
    content: messageId,
    rawContent: messageId,
    platformTimestamp: '1',
    receivedAtMs: 1000,
    mention: { wasMentioned: false, implicit: false },
    nameMentioned: false,
  };
  return { payload, claim: null };
}

const LANE = 'qqbot:acc1:group:g1';

console.log('\n=== 批次指纹：全量内容哈希（issue #142） ===');

await test('同一批消息跨重投指纹完全一致（顺序无关）', () => {
  const a = batchFingerprint(LANE, [member('m1'), member('m2'), member('m3')]);
  const b = batchFingerprint(LANE, [member('m3'), member('m1'), member('m2')]);
  assert.equal(a, b, '同一集合（顺序不同）必须同指纹');
});

await test('首尾与条数相同、中间成员不同 ⇒ 指纹不同（历史碰撞形态）', () => {
  const a = batchFingerprint(LANE, [member('a'), member('b'), member('c')]);
  const b = batchFingerprint(LANE, [member('a'), member('x'), member('c')]);
  assert.notEqual(a, b, '中间成员不同 ⇒ 指纹必须不同（否则整批被静默吞掉）');
});

await test('仅中间一位不同即指纹不同（逐位敏感）', () => {
  const base = ['m1', 'm2', 'm3', 'm4', 'm5'];
  for (let i = 0; i < base.length; i += 1) {
    const mutated = base.slice();
    mutated[i] = `${mutated[i]}-x`;
    const a = batchFingerprint(LANE, base.map(member));
    const b = batchFingerprint(LANE, mutated.map(member));
    assert.notEqual(a, b, `第 ${i} 位不同 ⇒ 指纹必须不同`);
  }
});

await test('条数不同 ⇒ 指纹不同', () => {
  const a = batchFingerprint(LANE, [member('a')]);
  const b = batchFingerprint(LANE, [member('a'), member('b')]);
  assert.notEqual(a, b);
});

await test('不同 lane ⇒ 指纹不同', () => {
  const a = batchFingerprint(LANE, [member('a'), member('b')]);
  const b = batchFingerprint('qqbot:acc1:group:g2', [member('a'), member('b')]);
  assert.notEqual(a, b);
});

await test('messageId 含分隔符时不会互相折叠', () => {
  const a = batchFingerprint(LANE, [member('a,b')]);
  const b = batchFingerprint(LANE, [member('a'), member('b')]);
  assert.notEqual(a, b, 'id 含分隔符不得与「拆成两个 id」折叠成同一指纹');
});

await test('空批次也有稳定指纹', () => {
  const a = batchFingerprint(LANE, []);
  const b = batchFingerprint(LANE, []);
  assert.equal(a, b);
  assert.equal(typeof a, 'string');
  assert.ok(a.length > 0);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.log('失败用例:');
  for (const t of failedTests) console.log(`  - ${t}`);
  process.exit(1);
}
