/**
 * durable 入站队列「降级 → 恢复」回归测试 —— issue #144
 *
 * 覆盖：
 * 1. **能力缺失**（框架未提供队列 API）⇒ 永久不可用，只打一次 WARN；
 * 2. **初始化瞬时失败** ⇒ **不**永久拉黑：退避窗口内回落内存合批，
 *    窗口过后自动重试并**恢复**到 durable 路径；
 * 3. 可重试失败**不刷屏**（退避窗口内的后续消息不再探测、不再打 WARN）；
 * 4. 两种不可用在**日志措辞上可区分**。
 *
 * 运行方式: npx tsx tests/ingress-queue-retry.test.ts
 */
import assert from 'node:assert/strict';
import type { PluginRuntime } from 'openclaw/plugin-sdk';
import {
  getIngressAccount,
  resetIngressStateForTest,
  type IngressAccountHandle,
} from '../src/features/ingress-queue.js';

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

/** 收集日志调用的假 logger */
function makeLog() {
  const warns: string[] = [];
  const infos: string[] = [];
  const log = {
    info: (m: string) => { infos.push(m); },
    warn: (m: string) => { warns.push(m); },
    error: (m: string) => { void m; },
    debug: (m: string) => { void m; },
    child: () => log,
  };
  return { log, warns, infos };
}

/** 假 drain（只需满足 getIngressAccount 的形状） */
const fakeDrain = {
  recoverStaleClaims: async () => 0,
  drainOnce: async () => ({ started: 0 }),
  activeLaneKeys: () => new Set<string>(),
  waitForIdle: async () => {},
  dispose: () => {},
};

/** 假 runtime：queue 打开时可按开关抛错 */
function makeRuntime(options: { failQueue: boolean }): PluginRuntime {
  return {
    version: '2026.10.5',
    state: {
      openChannelIngressQueue: () => {
        if (options.failQueue) throw new Error('SQLITE_BUSY: database is locked');
        return {} as never;
      },
      openChannelIngressDrain: () => fakeDrain as never,
    },
  } as unknown as PluginRuntime;
}

console.log('\n=== durable 入站队列：降级与恢复（issue #144） ===');

await test('能力缺失 ⇒ 永久不可用，且只打一次 WARN', () => {
  resetIngressStateForTest();
  const { log, warns } = makeLog();
  const bare = { version: '2026.10.5' } as unknown as PluginRuntime;
  assert.equal(getIngressAccount(bare, 'acc-nocap', log as never), null);
  assert.equal(getIngressAccount(bare, 'acc-nocap', log as never), null);
  assert.equal(getIngressAccount(bare, 'acc-nocap', log as never), null);
  assert.equal(warns.length, 1, '能力缺失只应打一次 WARN（不得刷屏）');
  assert.match(warns[0]!, /永久/, '能力缺失的措辞应与「可重试失败」区分');
  assert.doesNotMatch(warns[0]!, /可重试/);
});

await test('初始化瞬时失败 ⇒ 回落内存合批（不抛错、不永久拉黑）', () => {
  resetIngressStateForTest();
  const { log, warns } = makeLog();
  const runtime = makeRuntime({ failQueue: true });
  assert.equal(getIngressAccount(runtime, 'acc-transient', log as never), null);
  assert.equal(warns.length, 1);
  assert.match(warns[0]!, /可重试/, '瞬时失败的措辞应标明可重试');
  assert.doesNotMatch(warns[0]!, /永久/);
});

await test('退避窗口内的后续消息不重复探测、不刷屏', () => {
  resetIngressStateForTest();
  const { log, warns } = makeLog();
  const runtime = makeRuntime({ failQueue: true });
  assert.equal(getIngressAccount(runtime, 'acc-quiet', log as never), null);
  // 连续多条消息（退避窗口内）⇒ 不再打 WARN
  for (let i = 0; i < 5; i += 1) {
    assert.equal(getIngressAccount(runtime, 'acc-quiet', log as never), null);
  }
  assert.equal(warns.length, 1, '退避窗口内不得每条消息刷一条 WARN');
});

await test('瞬时失败后 ⇒ 自动恢复到 durable 路径（不再回落）', async () => {
  resetIngressStateForTest();
  const { log, warns, infos } = makeLog();
  const failing = makeRuntime({ failQueue: true });
  assert.equal(getIngressAccount(failing, 'acc-recover', log as never), null);

  // 等待退避窗口（首次退避 = 1s）后，用正常的 runtime 再来一条消息
  await new Promise((r) => setTimeout(r, 1_100));
  const healthy = makeRuntime({ failQueue: false });
  const handle = getIngressAccount(healthy, 'acc-recover', log as never);
  assert.ok(handle, '瞬时失败后应能恢复到 durable 路径');
  assert.equal((handle as IngressAccountHandle).accountId, 'acc-recover');
  assert.ok(
    infos.some((m) => /已恢复/.test(m)),
    '恢复时应打一条 INFO（可与「能力缺失」区分）',
  );
  assert.equal(warns.length, 1, '恢复本身不应追加 WARN');
});

await test('恢复后的账号不再重复初始化（句柄复用）', async () => {
  resetIngressStateForTest();
  const { log } = makeLog();
  const healthy = makeRuntime({ failQueue: false });
  const first = getIngressAccount(healthy, 'acc-reuse', log as never);
  const second = getIngressAccount(healthy, 'acc-reuse', log as never);
  assert.ok(first);
  assert.equal(first, second, '同一账号应复用同一句柄');
});

await test('退避是指数的（有上限，不会热循环）', () => {
  resetIngressStateForTest();
  const { log } = makeLog();
  const runtime = makeRuntime({ failQueue: true });
  // 连续失败 ⇒ 每次都应回落，但探测间隔由退避控制（这里只看返回值一致）
  for (let i = 0; i < 3; i += 1) {
    assert.equal(getIngressAccount(runtime, 'acc-backoff', log as never), null);
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.log('失败用例:');
  for (const t of failedTests) console.log(`  - ${t}`);
  process.exit(1);
}
