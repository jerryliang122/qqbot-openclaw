/**
 * durable 入站队列「降级 → 恢复」回归测试 —— issue #144
 *
 * 覆盖：
 * 1. **能力缺失**（框架未提供队列 API）⇒ 永久不可用，只打一次 WARN；
 * 2. **初始化瞬时失败** ⇒ **不**永久拉黑：退避窗口内直发交框架队列（#153），
 *    窗口过后自动重试并**恢复**到 durable 路径；
 * 3. 可重试失败**不刷屏**（退避窗口内的后续消息不再探测、不再打 WARN）；
 * 4. 两种不可用在**日志措辞上可区分**；
 * 5. **unavailable(...) stub（#151 review）**⇒ 永久能力缺失（不排重试），
 *    带 code 的临时 IO 错误仍走指数退避（窄判定不误伤瞬时错误）；
 * 6. **退避是跨 successive deadlines 的指数序列（#151 review）**：每次跨过
 *    `nextAttemptAt` 再探测，观察到的延迟逐步增加且不超过退避上限。
 *
 * 运行方式: npx tsx tests/ingress-queue-retry.test.ts
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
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

/**
 * 框架 runtime-base 的 `unavailable(...)` stub 形态（#151 review）：
 * openclaw/dist/loader-runtime-load-*.mjs 里
 *   `function unavailable(e){return()=>{throw new Error(`${e} is only available through the plugin runtime proxy.`)}`
 * ⇒ typeof 是 function，只有真正调用才抛，且抛的是普通 Error（无 code）。
 */
function makeUnavailableStubRuntime(): PluginRuntime {
  const unavailable = (name: string) => () => {
    throw new Error(`${name} is only available through the plugin runtime proxy.`);
  };
  return {
    version: '2026.10.5',
    state: {
      openChannelIngressQueue: unavailable('openChannelIngressQueue'),
      openChannelIngressDrain: unavailable('openChannelIngressDrain'),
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

await test('初始化瞬时失败 ⇒ 直发交框架队列（不抛错、不永久拉黑）', () => {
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

// ===== #151 review 第二轮：unavailable stub 归类 / 指数退避跨 deadline 验证 =====

await test('unavailable stub（typeof=function 但调用才抛）⇒ 永久不可用，不排指数退避重试', () => {
  resetIngressStateForTest();
  const { log, warns } = makeLog();
  const runtime = makeUnavailableStubRuntime();
  assert.equal(getIngressAccount(runtime, 'acc-stub', log as never), null);
  assert.equal(warns.length, 1);
  assert.match(warns[0]!, /永久/, 'stub 应与「能力缺失」同措辞');
  assert.doesNotMatch(warns[0]!, /可重试/, 'stub 不得被当成可重试的瞬时错误');
  // 多次调用都不再探测 / 不再打 WARN ⇒ 未进入每 ≤5 分钟的无限重试
  for (let i = 0; i < 5; i += 1) {
    assert.equal(getIngressAccount(runtime, 'acc-stub', log as never), null);
  }
  assert.equal(warns.length, 1, 'stub 应被永久拉黑（不得持续 warn）');
});

await test('窄判定：带 code 的临时 IO 错误不被误判为永久 stub（仍可重试）', () => {
  resetIngressStateForTest();
  const { log, warns } = makeLog();
  const ioErr = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
  const runtime = {
    version: '2026.10.5',
    state: {
      openChannelIngressQueue: () => { throw ioErr; },
      openChannelIngressDrain: () => fakeDrain as never,
    },
  } as unknown as PluginRuntime;
  assert.equal(getIngressAccount(runtime, 'acc-io', log as never), null);
  assert.equal(warns.length, 1);
  assert.match(warns[0]!, /可重试/, 'IO 错误必须保留指数退避重试（issue #144 不被废掉）');
  assert.doesNotMatch(warns[0]!, /永久/);
});

await test('退避是跨 successive deadlines 的指数序列（逐步增加，不超过上限）', async () => {
  resetIngressStateForTest();
  const { log, warns } = makeLog();
  const runtime = makeRuntime({ failQueue: true }); // 持续初始化失败
  // 没有可注入的时钟（initRetryStates 直接用 Date.now()），沿用「恢复」用例的
  // 真实定时器做法：跨过每次 nextAttemptAt 后再调用，否则会被退避窗口短路。
  // 每次失败的可重试 WARN 里带本次退避延迟（`${delay}ms 后重试`）⇒ 可观测。
  const expectedDeadlines = [1_000, 3_000, 9_000]; // BASE 1s ×3 ×3
  const observedDelays: number[] = [];
  for (let i = 0; i < expectedDeadlines.length; i += 1) {
    if (i > 0) {
      await new Promise<void>((r) => setTimeout(r, expectedDeadlines[i - 1]! + 60));
    }
    const warnsBefore = warns.length;
    assert.equal(getIngressAccount(runtime, 'acc-backoff', log as never), null);
    assert.equal(warns.length, warnsBefore + 1, '跨过截止时间后应产生新的可重试 WARN（固定延迟也能通过旧断言）');
    const m = /(\d+)ms 后重试/.exec(warns[warns.length - 1]!);
    assert.ok(m, '可重试 WARN 应带退避延迟');
    observedDelays.push(Number(m[1]));
  }
  assert.deepEqual(observedDelays, expectedDeadlines, '延迟应按 ×3 指数增长（固定延迟会在这里失败）');
  for (let i = 1; i < observedDelays.length; i += 1) {
    assert.ok(observedDelays[i]! > observedDelays[i - 1]!, '观察到的重试延迟必须逐步增加');
  }
  // 源码级守卫：没有可注入的时钟，真实定时器不可能等满 5 分钟去**观测**封顶
  // 本身 ⇒ 额外锁住实现里的 Math.min(..., INIT_RETRY_MAX_DELAY_MS) 夹取。
  const src = fs.readFileSync(
    path.join(import.meta.dirname, '..', 'src/features/ingress-queue.ts'),
    'utf8',
  );
  assert.match(
    src,
    /Math\.min\([\s\S]{0,200}INIT_RETRY_MAX_DELAY_MS/,
    '退避延迟必须由 INIT_RETRY_MAX_DELAY_MS 封顶（否则会热循环）',
  );
  for (const delay of observedDelays) {
    assert.ok(delay <= 5 * 60_000, `观察到的退避延迟不得超过上限（实际 ${delay}ms）`);
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.log('失败用例:');
  for (const t of failedTests) console.log(`  - ${t}`);
  process.exit(1);
}
