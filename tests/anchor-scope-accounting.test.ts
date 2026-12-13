/**
 * 记账 key 的 scope 口径：按**锚点来源**，不按回复目标（PR-3 阶段 2）
 *
 * 平台侧「一个 msg_id 一条 msg_seq 序列」，与回复目标的 scope 无关——官方
 * 《发送单聊消息》文档明写：「msg_id 可传群消息的 ID，私聊回复该群消息的发送者
 * ……有效时间与次数按群消息规则计算，且**与群内回复共用同一个 msg_id 的次数
 * 上限**」。（2026-12-13 探针实测：同一条群 msg_id 连续发群内回复 seq 1→8、
 * 私聊回复 seq 9→11，13 次全部成功，全程一条连续计数器。）
 *
 * 若记账 key 里的 scope 存的是**回复目标**的 scope，群锚点被私聊消费时会另起
 * 一套 count/seq ⇒ 两套序列各自从 1 开始 ⇒ 撞号 ⇒ 平台 40054005「消息被去重」。
 *
 * 本文件钉住：消耗 / 判活 / 判死三类操作的记账 key 都落在**锚点来源 scope**
 * 上（入站登记时建的那条条目所在 scope）；查不到锚点条目时回落 target scope。
 *
 * 运行方式: npx tsx tests/anchor-scope-accounting.test.ts
 */
import assert from 'node:assert/strict';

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

function group(title: string): void {
  console.log(`\n=== ${title} ===`);
}

const {
  registerMsgIdWindow,
  checkAndConsumePassiveReplyQuota,
  checkPassiveReplyQuota,
  invalidateMsgIdQuota,
  clearQuotaCache,
  __test_getQuotaCache,
} = await import('../src/features/quota-manager.ts');

const A = 'anchor-scope-acct';

group('群锚点被私聊消费 ⇒ 记账落在锚点来源 scope，seq 连续不撞号');

await test('先群内回复再私聊回复（target scope=c2c）⇒ 同一条序列 seq 1→2', () => {
  clearQuotaCache();
  registerMsgIdWindow({ accountId: A, msgId: 'GROUP_M', scope: 'group', receivedAt: Date.now() - 1000 });

  // ① 群内回复（target scope=group）
  const r1 = checkAndConsumePassiveReplyQuota({ accountId: A, msgId: 'GROUP_M', scope: 'group' });
  assert.ok(r1.canReply, '群内回复应消耗成功');

  // ② 私聊回复该群消息（target scope=c2c）——必须接在同一条序列上
  const r2 = checkAndConsumePassiveReplyQuota({ accountId: A, msgId: 'GROUP_M', scope: 'c2c' });
  assert.ok(r2.canReply, '私聊回复（同一群锚点）应消耗成功');
  assert.equal(r2.seq, r1.seq + 1, `私聊回复必须接续群内回复的 seq（撞号 ⇒ 平台 40054005）`);

  // 记账条目只应有一条，且在锚点来源 scope（group）上
  assert.ok(__test_getQuotaCache().get(`${A}:group:GROUP_M`), '记账条目应在锚点来源 scope（group）');
  assert.equal(__test_getQuotaCache().get(`${A}:c2c:GROUP_M`), undefined, '不得在 target scope 另起一套记账');
});

await test('先私聊回复再群内回复 ⇒ 同样落到锚点来源 scope', () => {
  clearQuotaCache();
  registerMsgIdWindow({ accountId: A, msgId: 'GROUP_M2', scope: 'group', receivedAt: Date.now() - 1000 });

  const r1 = checkAndConsumePassiveReplyQuota({ accountId: A, msgId: 'GROUP_M2', scope: 'c2c' });
  assert.ok(r1.canReply);
  const r2 = checkAndConsumePassiveReplyQuota({ accountId: A, msgId: 'GROUP_M2', scope: 'group' });
  assert.equal(r2.seq, r1.seq + 1, '顺序无关：都接同一条序列');
  assert.equal(__test_getQuotaCache().get(`${A}:c2c:GROUP_M2`), undefined);
});

group('死锚点标记必须落在锚点来源 scope 的条目上');

await test('判死时只传 target scope=c2c ⇒ 群条目被标记死、消耗被拒', () => {
  clearQuotaCache();
  registerMsgIdWindow({ accountId: A, msgId: 'DEAD_M', scope: 'group', receivedAt: Date.now() - 1000 });

  // 判死调用方（网关 / typing）只拿得到回复目标的 scope
  invalidateMsgIdQuota({ accountId: A, msgId: 'DEAD_M', scope: 'c2c' });

  const entry = __test_getQuotaCache().get(`${A}:group:DEAD_M`);
  assert.ok(entry, '死标记必须落在锚点来源 scope 的条目上');
  assert.equal(entry!.dead, true, '锚点应被标记死');

  assert.equal(
    checkAndConsumePassiveReplyQuota({ accountId: A, msgId: 'DEAD_M', scope: 'group' }).canReply,
    false,
    '判死后群内回复必须被拒',
  );
  assert.equal(
    checkAndConsumePassiveReplyQuota({ accountId: A, msgId: 'DEAD_M', scope: 'c2c' }).canReply,
    false,
    '判死后私聊回复同样必须被拒（同一条锚点）',
  );
});

group('判活也要按锚点来源 scope 查条目');

await test('群锚点过期 + 判活按 target scope=c2c 传入 ⇒ 仍查到锚点条目并判过期', () => {
  clearQuotaCache();
  // 窗口已过：receivedAt 在 61 分钟前（群窗口精确 60 分钟）
  registerMsgIdWindow({ accountId: A, msgId: 'EXPIRED_M', scope: 'group', receivedAt: Date.now() - 61 * 60 * 1000 });

  assert.equal(
    checkPassiveReplyQuota({ accountId: A, msgId: 'EXPIRED_M', scope: 'c2c' }),
    false,
    '按 target scope 传参判活也必须看到锚点条目的过期状态',
  );
});

await test('群锚点存活 + 判活按 target scope=c2c 传入 ⇒ 仍查到锚点条目（存活）', () => {
  clearQuotaCache();
  registerMsgIdWindow({ accountId: A, msgId: 'ALIVE_GROUP_M', scope: 'group', receivedAt: Date.now() - 1000 });
  assert.equal(
    checkPassiveReplyQuota({ accountId: A, msgId: 'ALIVE_GROUP_M', scope: 'c2c' }),
    true,
    '锚点条目在另一侧 scope 时判活也要能查到',
  );
});

await test('c2c 锚点按 target scope=c2c 判活 ⇒ 行为不变（常规路径零回归）', () => {
  clearQuotaCache();
  registerMsgIdWindow({ accountId: A, msgId: 'C2C_M', scope: 'c2c', receivedAt: Date.now() - 1000 });
  assert.equal(checkPassiveReplyQuota({ accountId: A, msgId: 'C2C_M', scope: 'c2c' }), true);
});

group('查不到锚点条目 ⇒ 回落 target scope（诚实重建失败即拒绝，不静默造假）');

await test('无任何条目 + 缺 receivedAt ⇒ 拒绝（不在 target scope 造假条目）', () => {
  clearQuotaCache();
  const r = checkAndConsumePassiveReplyQuota({ accountId: A, msgId: 'GHOST_M', scope: 'c2c' });
  assert.equal(r.canReply, false, '缺 receivedAt 的重建必须被拒（PR-3 阶段 1 行为）');
  assert.equal(__test_getQuotaCache().get(`${A}:c2c:GHOST_M`), undefined);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.error(`\n失败用例：\n${failedTests.map((t) => `  - ${t}`).join('\n')}`);
  process.exit(1);
}
