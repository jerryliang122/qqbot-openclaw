/**
 * dispatch lifecycle onDeferred 异常隔离 回归测试（issue #145）
 *
 * 背景：`buildIngressBoundAdoptionLifecycle` 的 onAdopted / onAbandoned 都经
 * `guard(...)` 做异常隔离，onDeferred 曾是裸调——上游钩子（drain 记账）一旦
 * 抛错会冒泡成 turn 失败，与函数自述契约「钩子回调不能抛」矛盾。
 *
 * 覆盖：
 * 1. onDeferred 上游同步抛错 → 不冒泡（bound.onDeferred 不 reject ⇒ 框架不会
 *    把该 turn 判为失败），onTurnSubmitted 仍恰好通知一次，且异常被记录为
 *    **WARN**（issue #145 验收：异常被记录为 warning；断言只认 digest 化
 *    sessionKey，不落完整值）；
 * 2. onDeferred 上游返回 rejected promise → 同样不冒泡 + WARN；
 * 3. 正常路径仍转发上游钩子（隔离不吞调用）；
 * 4. 三个钩子异常隔离形态一致（onAdopted / onAbandoned 同场景不回归）。
 *
 * 运行方式: npx tsx tests/lifecycle-deferred.test.ts
 */
import assert from 'node:assert/strict';
import { buildIngressBoundAdoptionLifecycle } from '../src/dispatch/dispatch.js';
import { sessionKeyDigest } from '../src/utils/redaction.js';

/** 与被测入口绑定的 sessionKey（断言中只允许以 digest 形态出现） */
const SESSION_KEY = 'agent:main:qqbot:group:g1';

function makeCapturingLogger() {
  const warnings: string[] = [];
  const log = { debug() {}, info() {}, warn: (m: string) => warnings.push(m) } as any;
  return { log, warnings };
}

let passed = 0;
let failed = 0;
const failedTests: string[] = [];

function group(title: string) {
  console.log(`\n=== ${title} ===`);
}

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

function makeBound(hookOverrides: Record<string, unknown> = {}, log?: ReturnType<typeof makeCapturingLogger>['log']) {
  const calls: string[] = [];
  let notified = 0;
  const lifecycle = {
    abortSignal: new AbortController().signal,
    onAdopted: () => {
      calls.push('onAdopted');
    },
    onDeferred: () => {
      calls.push('onDeferred');
    },
    onDeferredHeartbeat: () => {
      calls.push('onDeferredHeartbeat');
    },
    deferredHeartbeatIntervalMs: 1234,
    onAbandoned: () => {
      calls.push('onAbandoned');
    },
    ...hookOverrides,
  };
  const bound = buildIngressBoundAdoptionLifecycle({
    ingress: lifecycle as never,
    dlog: log,
    isGroup: true,
    sessionKey: SESSION_KEY,
    notifyTurnSubmitted: () => {
      notified += 1;
    },
  });
  return { bound, calls, getNotified: () => notified };
}

group('onDeferred 异常隔离（issue #145）');

await test('上游 onDeferred 同步抛错 → 不冒泡、记 WARN、通知仍恰好一次', async () => {
  const logger = makeCapturingLogger();
  const { bound, getNotified } = makeBound({
    onDeferred: () => {
      throw new Error('drain bookkeeping exploded');
    },
  }, logger.log);
  // bound.onDeferred 决不能 reject：框架把钩子拒绝视为该 turn 失败（issue #145 验收）
  await assert.doesNotReject(() => bound.onDeferred());
  assert.equal(getNotified(), 1, 'notifyTurnSubmitted 必须在 guard 之前发生（否则链悬挂）');
  // 异常必须被记录为 WARN（issue #145 验收：异常被记录为 warning）
  assert.equal(logger.warnings.length, 1, 'onDeferred 抛错必须产生恰好一条 WARN');
  assert.ok(logger.warnings[0]!.includes('onDeferred hook failed'), `WARN 应标记失败钩子：${logger.warnings[0]}`);
  assert.ok(logger.warnings[0]!.includes('drain bookkeeping exploded'), 'WARN 应含原始错误信息');
  assert.ok(logger.warnings[0]!.includes(sessionKeyDigest(SESSION_KEY)), 'sessionKey 只能以 digest 形态出现');
  assert.ok(!logger.warnings[0]!.includes(SESSION_KEY), 'WARN 不得落完整 sessionKey（脱敏红线）');
});

await test('上游 onDeferred 返回 rejected promise → 同样不冒泡、记 WARN', async () => {
  const logger = makeCapturingLogger();
  const { bound, getNotified } = makeBound({
    onDeferred: async () => {
      throw new Error('async boom');
    },
  }, logger.log);
  await assert.doesNotReject(() => bound.onDeferred());
  assert.equal(getNotified(), 1);
  assert.equal(logger.warnings.length, 1, 'rejected promise 同样必须产生一条 WARN');
  assert.ok(logger.warnings[0]!.includes('onDeferred hook failed'), `WARN 应标记失败钩子：${logger.warnings[0]}`);
  assert.ok(!logger.warnings[0]!.includes(SESSION_KEY), 'WARN 不得落完整 sessionKey（脱敏红线）');
});

await test('正常路径：onDeferred 仍转发上游钩子（隔离不吞调用）', async () => {
  const { bound, calls, getNotified } = makeBound();
  await bound.onDeferred();
  assert.deepEqual(calls, ['onDeferred'], '上游钩子必须被调用恰好一次');
  assert.equal(getNotified(), 1);
});

group('三钩子隔离形态一致（回归锚）');

await test('onAdopted / onAbandoned 抛错仍不冒泡（既有 guard 不回归）', async () => {
  const { bound } = makeBound({
    onAdopted: () => {
      throw new Error('adopted boom');
    },
    onAbandoned: () => {
      throw new Error('abandoned boom');
    },
  });
  await bound.onAdopted();
  await bound.onAbandoned();
});

await test('onDeferred 抛错不影响后续 onAdopted 正常转发', async () => {
  const { bound, calls } = makeBound({
    onDeferred: () => {
      throw new Error('deferred boom');
    },
  });
  await bound.onDeferred();
  await bound.onAdopted();
  assert.deepEqual(calls, ['onAdopted'], 'deferred 的记账失败不得影响后续采纳路径');
});

// ── 结果 ──

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.log('失败用例:');
  for (const t of failedTests) console.log(`  - ${t}`);
  process.exit(1);
}
