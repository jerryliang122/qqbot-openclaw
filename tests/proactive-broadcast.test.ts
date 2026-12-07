/**
 * proactive 广播可中断 / 抖动等待 / 总时长预算 守卫测试 —— issue #147 B4
 *
 * 覆盖（全部通过注入的假 sleep / 假 random / 桩发送层，真实耗时在秒级内）：
 * 1. 开始前已 abort ⇒ 零发送、aborted=true、abortedReason='signal'、skipped=N；
 * 2. 循环中 abort（第一条发完后）⇒ 立刻停、只发 1 条、结果含该条、后续不发送；
 * 3. 抖动边界：random 恒 0 ⇒ 每次等待 400ms；恒 1 ⇒ 600ms（不超过上界）；
 * 4. 预算：假时钟让已耗时超过 maxDurationMs ⇒ 停止且 abortedReason='budget'；
 * 5. sleep 调用次数 = 发送次数 − 1（最后一条之后不再等待）；
 * 6. 默认参数 ⇒ 不 abort，total/success/failed 口径与旧行为一致；
 * 7. maxDurationMs 为 NaN ⇒ 视为未设置回退默认 600_000（预算不被静默关掉，
 *    评审 should-fix；Infinity = 无限制、0 = 发送前即截断的字面语义保留）。
 *
 * 发送层与已知用户列表的桩法沿用既有测试：registerGateway（outbound-service）
 * + setKnownUsersStorageDirForTest / resetKnownUsersStateForTest / recordKnownUser。
 *
 * 运行方式: npx tsx tests/proactive-broadcast.test.ts
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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

const {
  broadcastMessage,
  recordKnownUser,
  flushKnownUsers,
  setKnownUsersStorageDirForTest,
  resetKnownUsersStateForTest,
} = await import('../src/features/proactive.ts');
const {
  registerGateway,
  unregisterGateway,
  getRegisteredAccountIds,
} = await import('../src/outbound/outbound-service.ts');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-broadcast-'));
// 最小可解析配置：顶层 default 账号带 appId + clientSecret（resolveQQBotAccount 走 config 源）
const broadcastCfg = {
  channels: { qqbot: { appId: '102914660', clientSecret: 'test-secret' } },
} as never;

function cleanupGateways() {
  for (const id of getRegisteredAccountIds()) unregisterGateway(id);
}

/** 桩发送层：注册 fake gateway（getBotForAccount 读 gw.bot），sendText 记录调用并返回固定 id */
function stubSendLayer() {
  const sent: Array<{ to: string; text: string }> = [];
  registerGateway('default', {
    bot: {
      sendText: async (target: { targetId: string }, text: string) => {
        sent.push({ to: target.targetId, text });
        return { id: `m-${sent.length}`, timestamp: 1_700_000_000_000 };
      },
    },
  } as never);
  return { sent };
}

/**
 * 种入 N 个已知用户（lastInteractionAt 递增 ⇒ listKnownUsers 降序排序稳定：
 * 广播顺序 = USER-(N-1) → … → USER-0），返回 openid 列表
 */
async function seedUsers(n: number): Promise<string[]> {
  setKnownUsersStorageDirForTest(tmpDir);
  resetKnownUsersStateForTest();
  fs.rmSync(path.join(tmpDir, 'known-users.json'), { force: true });
  const openids: string[] = [];
  const base = Date.now() - 60_000; // TTL 之内
  for (let i = 0; i < n; i += 1) {
    const openid = `USER-${i}`;
    recordKnownUser({
      type: 'c2c',
      openid,
      accountId: 'default',
      lastInteractionAt: base + i,
    });
    openids.push(openid);
  }
  await flushKnownUsers(); // 确保首次加载完成（listKnownUsers 走内存表）
  return openids;
}

console.log('\n=== proactive 广播中断 / 抖动 / 预算（issue #147 B4） ===');

await test('开始前已 abort ⇒ 零发送、aborted=true、abortedReason=signal、skipped=N', async () => {
  await seedUsers(5);
  const { sent } = stubSendLayer();
  try {
    const controller = new AbortController();
    controller.abort();
    const result = await broadcastMessage('hello', broadcastCfg, {
      signal: controller.signal,
      sleep: async () => {},
    });
    assert.equal(sent.length, 0, '不得发送任何消息');
    assert.equal(result.total, 5);
    assert.equal(result.success, 0);
    assert.equal(result.failed, 0);
    assert.equal(result.aborted, true);
    assert.equal(result.abortedReason, 'signal');
    assert.equal(result.skipped, 5);
    assert.deepEqual(result.results, []);
  } finally {
    cleanupGateways();
  }
});

await test('循环中 abort（第一条发完后）⇒ 立刻停、只发 1 条、结果含该条、后续不发送', async () => {
  await seedUsers(5);
  const { sent } = stubSendLayer();
  try {
    const controller = new AbortController();
    let sleepCalls = 0;
    const result = await broadcastMessage('hello', broadcastCfg, {
      signal: controller.signal,
      // 第一条发出后的等待期间触发中止
      sleep: async () => {
        sleepCalls += 1;
        if (sleepCalls === 1) controller.abort();
      },
    });
    assert.equal(sent.length, 1, `只应发出第一条（实际 ${sent.length} 条）`);
    assert.equal(result.total, 5);
    assert.equal(result.success, 1);
    assert.equal(result.failed, 0);
    assert.equal(result.aborted, true);
    assert.equal(result.abortedReason, 'signal');
    assert.equal(result.skipped, 4);
    assert.equal(result.results.length, 1);
    // 排序按 lastInteractionAt 降序 ⇒ 最后种入的 USER-4 最先发
    assert.equal(result.results[0]!.to, 'USER-4');
    assert.equal(result.results[0]!.result.success, true);
    assert.deepEqual(sent.map((s) => s.to), ['USER-4']);
  } finally {
    cleanupGateways();
  }
});

await test('抖动边界：random 恒 0 ⇒ 每次 400ms；恒 1 ⇒ 600ms（不超过上界）', async () => {
  await seedUsers(3);
  stubSendLayer();
  try {
    const seenMin: number[] = [];
    const r0 = await broadcastMessage('hello', broadcastCfg, {
      random: () => 0,
      sleep: async (ms) => { seenMin.push(ms); },
    });
    assert.equal(r0.aborted, false);
    assert.deepEqual(seenMin, [400, 400], `random=0 ⇒ 下界 400ms 且最后一条后不等（实际 ${JSON.stringify(seenMin)}）`);

    const seenMax: number[] = [];
    await broadcastMessage('hello', broadcastCfg, {
      random: () => 1,
      sleep: async (ms) => { seenMax.push(ms); },
    });
    for (const ms of seenMax) {
      assert.ok(ms <= 600, `等待不得超过上界 600ms（实际 ${ms}）`);
    }
    assert.deepEqual(seenMax, [600, 600], `random=1 ⇒ 恰为上界 600ms（实际 ${JSON.stringify(seenMax)}）`);
  } finally {
    cleanupGateways();
  }
});

await test('预算：假时钟累计耗时超过 maxDurationMs ⇒ 停止且 abortedReason=budget', async () => {
  await seedUsers(10);
  const { sent } = stubSendLayer();
  const realNow = Date.now;
  let fakeNow = 1_700_000_000_000;
  Date.now = () => fakeNow;
  try {
    const result = await broadcastMessage('hello', broadcastCfg, {
      maxDurationMs: 1_000,
      random: () => 0, // 每次等待 400ms（假时钟即时推进，真实耗时为零）
      sleep: async (ms) => { fakeNow += ms; },
    });
    // 假时钟推演：发1(耗时0) → +400 发2(耗时400) → +400 发3(耗时800) → +400
    // 第 4 条发送前耗时 1200 ≥ 1000 ⇒ 停
    assert.equal(result.aborted, true);
    assert.equal(result.abortedReason, 'budget');
    assert.equal(sent.length, 3, `预算内应发出 3 条（实际 ${sent.length} 条）`);
    assert.equal(result.success, 3);
    assert.equal(result.total, 10);
    assert.equal(result.skipped, 7);
    assert.equal(result.results.length, 3);
  } finally {
    Date.now = realNow;
    cleanupGateways();
  }
});

await test('maxDurationMs 为 NaN ⇒ 视为未设置回退默认 600_000（预算不被关掉）', async () => {
  await seedUsers(5);
  const { sent } = stubSendLayer();
  const realNow = Date.now;
  let fakeNow = 1_700_000_000_000;
  Date.now = () => fakeNow;
  try {
    const result = await broadcastMessage('hello', broadcastCfg, {
      maxDurationMs: Number.NaN, // 若透传，比较恒 false ⇒ 预算静默失效
      sleep: async () => { fakeNow += 250_000; }, // 假时钟大步推进，越过默认预算
    });
    // 假时钟推演：发1(耗时0) → +250k 发2(250k) → +250k 发3(500k) → +250k
    // 第 4 条发送前耗时 750k ≥ 600_000 ⇒ 停（NaN 回退默认预算生效）
    assert.equal(result.aborted, true);
    assert.equal(result.abortedReason, 'budget');
    assert.equal(sent.length, 3, `默认预算内应发出 3 条（实际 ${sent.length} 条）`);
    assert.equal(result.skipped, 2);
  } finally {
    Date.now = realNow;
    cleanupGateways();
  }
});

await test('sleep 调用次数 = 发送次数 − 1（最后一条之后不再等待）', async () => {
  await seedUsers(5);
  const { sent } = stubSendLayer();
  try {
    let sleepCalls = 0;
    const result = await broadcastMessage('hello', broadcastCfg, {
      sleep: async () => { sleepCalls += 1; },
    });
    assert.equal(sent.length, 5);
    assert.equal(sleepCalls, 4, `5 条发送只应等待 4 次（实际 ${sleepCalls} 次）`);
    assert.equal(result.aborted, false);
    assert.equal(result.abortedReason, undefined);
    assert.equal(result.skipped, 0);
  } finally {
    cleanupGateways();
  }
});

await test('默认参数 ⇒ 不 abort，total/success/failed 口径与旧行为一致', async () => {
  await seedUsers(4);
  const { sent } = stubSendLayer();
  // 让其中一个目标发送抛错 ⇒ sendProactive 返回 success=false（failed 计数口径）
  registerGateway('default', {
    bot: {
      sendText: async (target: { targetId: string }, text: string) => {
        if (target.targetId === 'USER-1') throw new Error('quota exceeded');
        sent.push({ to: target.targetId, text });
        return { id: `m-${sent.length}`, timestamp: 1_700_000_000_000 };
      },
    },
  } as never);
  try {
    const result = await broadcastMessage('hello', broadcastCfg, {});
    assert.equal(result.total, 4);
    assert.equal(result.success, 3);
    assert.equal(result.failed, 1);
    assert.equal(result.aborted, false);
    assert.equal(result.abortedReason, undefined);
    assert.equal(result.skipped, 0);
    assert.equal(result.results.length, 4, '已尝试的每条都要有逐条结果');
    const failedEntry = result.results.find((r) => r.to === 'USER-1');
    assert.ok(failedEntry, '失败目标必须有逐条结果');
    assert.equal(failedEntry!.result.success, false);
    assert.match(failedEntry!.result.error ?? '', /quota exceeded/);
  } finally {
    cleanupGateways();
  }
});

// ── 收尾：复位存储目录测试钩子并清理临时目录（不留 /tmp 垃圾）──

setKnownUsersStorageDirForTest(null);
fs.rmSync(tmpDir, { recursive: true, force: true });

// ── 汇总 ──

console.log(`\n${passed} passed, ${failed} failed`);
if (failedTests.length > 0) {
  console.error('Failed tests:');
  for (const t of failedTests) console.error(`  - ${t}`);
  process.exit(1);
}
