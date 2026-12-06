/**
 * onDeferred 内 notifyTurnSubmitted 异常隔离 回归测试（PR #154 review 意见 2）
 *
 * 背景：`buildIngressBoundAdoptionLifecycle` 的 `notifyTurnSubmitted()` 跑在
 * guard 之外；框架对 `onDeferred` **不 await**（dist/run-channel-turn-*.js 以
 * fire-and-forget 形态调用）⇒ `opts.onTurnSubmitted`（c2c 防抖的 admission
 * 放行信号）一旦抛错，onDeferred 在受保护钩子运行之前就 reject，成为
 * unhandledRejection。本文件锁定：
 *
 * 1. notifyTurnSubmitted 同步抛错 → onDeferred 不 reject（Promise 正常
 *    resolve），ingress 钩子（guard 内）仍被调用（时序不变：notify 仍先于
 *    guard(source.onDeferred)，链不悬挂）；
 * 2. notifyTurnSubmitted 抛错 + 上游 onDeferred 也抛错 → 双重隔离，仍不冒泡；
 * 3. 正常路径：notify 恰好一次、先于上游钩子（既有语义）。
 *
 * 运行方式: npx tsx tests/dispatch-deferred-notify.test.ts
 */
import assert from 'node:assert/strict';
import { buildIngressBoundAdoptionLifecycle } from '../src/dispatch/dispatch.js';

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

/** 组装 lifecycle：notify 可注入抛错，ingress 侧钩子调用留痕 */
function makeBound(params: { notifyThrows?: boolean }) {
  const calls: string[] = [];
  let notifyAttempts = 0;
  const bound = buildIngressBoundAdoptionLifecycle({
    ingress: {
      abortSignal: new AbortController().signal,
      onAdopted: () => {
        calls.push('ingress:onAdopted');
      },
      onDeferred: () => {
        calls.push('ingress:onDeferred');
      },
      onDeferredHeartbeat: () => {},
      onAbandoned: () => {
        calls.push('ingress:onAbandoned');
      },
    } as never,
    isGroup: true,
    sessionKey: 'agent:main:qqbot:group:g1',
    notifyTurnSubmitted: () => {
      notifyAttempts += 1;
      calls.push('notify');
      if (params.notifyThrows) {
        throw new Error('debounce admission exploded');
      }
    },
  });
  return { bound, calls, getNotifyAttempts: () => notifyAttempts };
}

group('notifyTurnSubmitted 抛错 → onDeferred 不 reject（修复目标）');

await test('notify 同步抛错：onDeferred 正常 resolve，ingress 钩子仍被调用', async () => {
  const { bound, calls, getNotifyAttempts } = makeBound({ notifyThrows: true });
  // 若未隔离，这里会以 unhandledRejection / rejection 形式炸出
  await assert.doesNotReject(bound.onDeferred());
  assert.equal(getNotifyAttempts(), 1, 'notify 恰好尝试一次（恰好一次语义不变）');
  assert.deepEqual(calls, ['notify', 'ingress:onDeferred'], '时序不变：notify 先于 guard(source.onDeferred)');
});

await test('notify 抛错 + 上游 onDeferred 抛错 → 双重隔离仍不冒泡', async () => {
  let notifyAttempts = 0;
  let upstreamCalled = false;
  const bound = buildIngressBoundAdoptionLifecycle({
    ingress: {
      abortSignal: new AbortController().signal,
      onAdopted: () => {},
      onDeferred: () => {
        upstreamCalled = true;
        throw new Error('drain bookkeeping exploded');
      },
      onAbandoned: () => {},
    } as never,
    isGroup: true,
    sessionKey: 'agent:main:qqbot:group:g1',
    notifyTurnSubmitted: () => {
      notifyAttempts += 1;
      throw new Error('notify boom');
    },
  });
  await assert.doesNotReject(bound.onDeferred());
  assert.equal(notifyAttempts, 1);
  assert.equal(upstreamCalled, true, 'notify 失败不得阻断 ingress 钩子执行');
});

await test('onDeferredHeartbeat / onAdopted / onAbandoned 形态不回归', async () => {
  const { bound, calls } = makeBound({ notifyThrows: false });
  bound.onDeferredHeartbeat?.();
  await bound.onAdopted();
  await bound.onAbandoned();
  assert.deepEqual(calls, ['notify', 'ingress:onAdopted', 'notify', 'ingress:onAbandoned']);
});

// ── 结果 ──

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.log('失败用例:');
  for (const t of failedTests) console.log(`  - ${t}`);
  process.exit(1);
}
