/**
 * 入站/群链路模块级状态 sharedState 迁移守卫（issue #147 B2 C3 S1）
 *
 * `src/features/` 入站链路与 `src/middleware/inbound-guard.ts` 的模块级
 * Map / Set / 可变 let 此前是裸顶层声明：插件在一个进程里被加载两次
 * （jiti / 二次加载产生**另一个模块实例**）时各持一份、互相看不见——
 * 后果（双加载下）：去重表分裂 ⇒ 重复推送放行；c2c 防抖注册表分裂 ⇒
 * 同会话消息被两个实例各开缓冲、顺序与合并全乱；账号入站句柄单例分裂 ⇒
 * 同账号两条 drain 循环抢同一队列；群忙闲计数分裂 ⇒ 合批冲刷时机错乱；
 * 出站回声表分裂 ⇒ bot 自己的消息被当真实入站处理。统一修法：
 * `sharedState`（src/utils/shared-state.ts，issue #147 B2 C3）挂
 * `globalThis[Symbol.for('openclaw-qqbot.<key>')]`，所有模块实例同一份。
 *
 * 本文件锁定（B2 C3 S1 验收标准，照 ingress-effect-guards-shared /
 * question-pending-shared 两篇先例）：
 * 1. 前提自检：`?instance=2` 双导入对每个被测模块都产生**不同 namespace**
 *    （先断言，否则后续跨实例检查无意义）；
 * 2. globalThis 桥：实例 A 加载后，各迁移键在 globalThis 上都是
 *    Map / Set / holder 对象；
 * 3. 双实例行为级（跨实例可见性）：
 *    - `inboundGuard.dedupSeen`：实例 A 记录 msgId ⇒ 实例 B 判「重复推送」拦截；
 *    - `inboundDebounce.debouncers`：同账号两实例拿到**同一**防抖器对象；
 *    - `ingressQueue.handles`：同账号两实例拿到**同一**入站句柄（不重复开 drain）；
 *    - `groupSessionBusy.inflight`：实例 A 计数 ⇒ 实例 B 读到忙、B 归零 ⇒ A 收到空闲回调；
 *    - `outboundEchoStore.seen`（附加）：实例 A 登记出站 id ⇒ 实例 B 判定回声。
 *
 * 观察出口：`inbound-debounce.ts` 的 `_getC2CDebouncerForTest`（纯透传，
 * 照 `_getEffectGuardForTest` 先例，构造期不启动定时器）；其余项全部走
 * 公开行为面（inboundGuard 中间件 / getIngressAccount / 忙闲计数 / 回声表）。
 *
 * 测试结束清掉写进 globalThis 的 `openclaw-qqbot.*` 键与测试期启动的
 * drain 循环（resetIngressStateForTest 会 stop + clear），进程正常退出。
 *
 * 运行方式: npx tsx tests/inbound-group-state-shared.test.ts
 */
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PluginRuntime } from 'openclaw/plugin-sdk';
import * as guardA from '../src/middleware/inbound-guard.js';
import * as busyA from '../src/features/group-session-busy.js';
import * as echoA from '../src/features/outbound-echo-store.js';
import * as queueA from '../src/features/ingress-queue.js';
import * as debounceA from '../src/features/inbound-debounce.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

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
    console.error(`  ✗ ${name}\n    ${msg}`);
    failed++;
    failedTests.push(name);
  }
}

// ── globalThis 桥键（与各模块 sharedState('<key>' 一一对应）──

/** 实例 A 静态加载即创建的共享键（holder 形态的键是对象不是 Map/Set） */
const MIGRATED_KEYS = [
  'inboundGuard.dedupSeen',
  'groupSessionBusy.inflight',
  'groupSessionBusy.idleListeners',
  'outboundEchoStore.seen',
  'ingressQueue.handles',
  'ingressQueue.permanentlyUnavailableAccounts',
  'ingressQueue.initRetryStates',
  'ingressQueue.handlers',
  'inboundDebounce.debouncers',
  'inboundDebounce.announced',
  'inboundDebounce.activeCompletions',
] as const;

const globalStore = globalThis as unknown as Record<symbol, unknown>;

/** 清掉本测试写进 globalThis 的全部共享键（跨副本 Symbol.for 键） */
function cleanGlobalSharedKeys(): void {
  for (const sym of Object.getOwnPropertySymbols(globalThis)) {
    if (typeof sym.description === 'string' && sym.description.startsWith('openclaw-qqbot.')) {
      delete globalStore[sym];
    }
  }
}

// ── 1. 前提自检：?instance=2 是真正的第二模块实例 ─────────

group('前提自检：?instance=2 双导入产生不同 namespace');

const guardB = (await import('../src/middleware/inbound-guard.ts?instance=2')) as typeof guardA;
const busyB = (await import('../src/features/group-session-busy.ts?instance=2')) as typeof busyA;
const echoB = (await import('../src/features/outbound-echo-store.ts?instance=2')) as typeof echoA;
const queueB = (await import('../src/features/ingress-queue.ts?instance=2')) as typeof queueA;
const debounceB = (await import('../src/features/inbound-debounce.ts?instance=2')) as typeof debounceA;

await test('5 个被测模块的第二实例 namespace 均与实例 A 不同', () => {
  assert.notEqual(guardB, guardA, 'inbound-guard 必须是第二模块实例');
  assert.notEqual(busyB, busyA, 'group-session-busy 必须是第二模块实例');
  assert.notEqual(echoB, echoA, 'outbound-echo-store 必须是第二模块实例');
  assert.notEqual(queueB, queueA, 'ingress-queue 必须是第二模块实例');
  assert.notEqual(debounceB, debounceA, 'inbound-debounce 必须是第二模块实例');
});

await test('函数引用级：两实例的导出函数不是同一引用', () => {
  assert.notEqual(guardB.inboundGuard, guardA.inboundGuard);
  assert.notEqual(busyB.markGroupTurnStarted, busyA.markGroupTurnStarted);
  assert.notEqual(queueB.getIngressAccount, queueA.getIngressAccount);
  assert.notEqual(debounceB._getC2CDebouncerForTest, debounceA._getC2CDebouncerForTest);
});

// ── 2. globalThis 桥 ─────────────────────────────────────

group('globalThis 桥：迁移键挂在 Symbol.for 键上');

await test('11 个迁移键在 globalThis 上都是 Map / Set / holder 对象', () => {
  for (const key of MIGRATED_KEYS) {
    const v = globalStore[Symbol.for(`openclaw-qqbot.${key}`)];
    assert.ok(v instanceof Map || v instanceof Set || (typeof v === 'object' && v !== null), `${key} 应是 Map/Set/holder 对象`);
  }
});

// ── 3. 双实例行为级 ──────────────────────────────────────

/** 跑一遍 inboundGuard 中间件，返回拦截原因 / 是否放行 */
async function runInboundGuard(
  mw: ReturnType<typeof guardA.inboundGuard>,
  messageId: string,
): Promise<{ stoppedReason: string | null; passed: boolean }> {
  let stoppedReason: string | null = null;
  let passed = false;
  const ctx = {
    message: { messageId, kind: 'GROUP_DIRECT_MESSAGE', content: 'hello world' },
    log: { info: () => {}, debug: () => {}, warn: () => {}, error: () => {} },
    state: {},
    stop: (reason: string) => {
      stoppedReason = reason;
    },
  };
  await mw(ctx as never, async () => {
    passed = true;
  });
  return { stoppedReason, passed };
}

group('双实例行为级：dedupSeen / debouncers / handles / inflight / echo seen');

await test('inboundGuard.dedupSeen：实例 A 记录 ⇒ 实例 B 判「重复推送」拦截', async () => {
  const mwA = guardA.inboundGuard({ accountId: 'acc-guard-shared' });
  const first = await runInboundGuard(mwA, 'msg-guard-shared-1');
  assert.equal(first.stoppedReason, null, '实例 A 首见必须放行');
  assert.equal(first.passed, true, '实例 A 首见必须调 next');

  const mwB = guardB.inboundGuard({ accountId: 'acc-guard-shared' });
  const second = await runInboundGuard(mwB, 'msg-guard-shared-1');
  assert.equal(
    second.stoppedReason,
    'duplicate-push',
    '实例 B 必须读到实例 A 写入共享 dedupSeen 的记录（分裂 ⇒ 重复推送放行）',
  );
  assert.equal(second.passed, false, '被拦截时不得调 next');
});

await test('inboundDebounce.debouncers：同账号两实例拿到同一防抖器对象', () => {
  const dA = debounceA._getC2CDebouncerForTest('acc-debounce-shared');
  const dB = debounceB._getC2CDebouncerForTest('acc-debounce-shared');
  assert.strictEqual(
    dB,
    dA,
    '两个模块实例必须拿到同一防抖器（注册表分裂 ⇒ 同会话两份缓冲、合并与顺序全乱）',
  );
  const shared = globalStore[Symbol.for('openclaw-qqbot.inboundDebounce.debouncers')] as Map<
    string,
    { debouncer: unknown }
  >;
  assert.ok(shared instanceof Map, '共享防抖注册表应挂在 globalThis');
  assert.strictEqual(shared.get('acc-debounce-shared')?.debouncer, dA, '防抖器必须登记在共享注册表');
});

/** ingress-queue 测试用假框架 runtime：openQueue/openDrain 返回最小桩 */
function makeFakeIngressRuntime(): PluginRuntime {
  return {
    state: {
      openChannelIngressQueue: () => ({
        enqueue: async () => {},
        prune: async () => {},
      }),
      openChannelIngressDrain: () => ({
        drainOnce: async () => ({ started: false }),
        waitForIdle: async () => {},
        dispose: () => {},
        activeLaneKeys: () => new Set<string>(),
      }),
    },
  } as unknown as PluginRuntime;
}

await test('ingressQueue.handles：同账号两实例拿到同一入站句柄（不重复开 drain）', () => {
  const runtime = makeFakeIngressRuntime();
  const handleA = queueA.getIngressAccount(runtime, 'acc-queue-shared');
  assert.ok(handleA, '实例 A 应创建入站句柄');
  const handleB = queueB.getIngressAccount(runtime, 'acc-queue-shared');
  assert.strictEqual(
    handleB,
    handleA,
    '实例 B 必须复用实例 A 的句柄（注册表分裂 ⇒ 同账号两条 drain 循环）',
  );
  const shared = globalStore[Symbol.for('openclaw-qqbot.ingressQueue.handles')] as Map<string, unknown>;
  assert.strictEqual(shared.get('acc-queue-shared'), handleA, '句柄必须登记在共享注册表');
});

await test('groupSessionBusy.inflight：A 计数 ⇒ B 读到忙；B 归零 ⇒ A 收到空闲回调', () => {
  const idleFromA: string[] = [];
  busyA.onGroupIdle('acc-busy-shared', 'group-busy-shared', () => idleFromA.push('A'));
  busyA.markGroupTurnStarted('acc-busy-shared', 'group-busy-shared');
  assert.equal(
    busyB.isGroupBusy('acc-busy-shared', 'group-busy-shared'),
    true,
    '实例 B 必须读到实例 A 的在途计数（分裂 ⇒ 忙闲判定错、合批冲刷时机乱）',
  );
  busyB.markGroupTurnFinished('acc-busy-shared', 'group-busy-shared');
  assert.equal(busyA.isGroupBusy('acc-busy-shared', 'group-busy-shared'), false, '归零后 B/A 都应读到闲');
  assert.deepEqual(idleFromA, ['A'], '归零回调应触发实例 A 注册的空闲订阅');
});

await test('outboundEchoStore.seen（附加）：实例 A 登记出站 id ⇒ 实例 B 判定回声', () => {
  echoA.recordOutboundMessageId('acc-echo-shared', 'msg-echo-shared-9');
  assert.equal(
    echoB.isOutboundEcho('acc-echo-shared', 'msg-echo-shared-9'),
    true,
    '实例 B 必须读到实例 A 登记的出站 id（分裂 ⇒ bot 自己的消息被当真实入站处理）',
  );
  echoA.clearOutboundEchoStore();
  assert.equal(echoB.isOutboundEcho('acc-echo-shared', 'msg-echo-shared-9'), false, '清理后两边都查不到');
});

// ── 4. 清理：测试钩子照常作用于共享实例 + globalThis 键清空 ──

group('清理：共享实例上的既有测试钩子可用，globalThis 键清空，进程正常退出');

await test('既有 _resetX 测试钩子清的是同一份共享实例', () => {
  busyA.markGroupTurnStarted('acc-cleanup', 'group-cleanup');
  busyA.resetGroupBusyStateForTests();
  assert.equal(busyB.isGroupBusy('acc-cleanup', 'group-cleanup'), false, '实例 B 也应看到清理效果');

  queueA.resetIngressStateForTest(); // stop 句柄（停 drain 循环）+ 清三表 + handlers 置 null
  const handles = globalStore[Symbol.for('openclaw-qqbot.ingressQueue.handles')] as Map<string, unknown>;
  assert.equal(handles.size, 0, 'reset 清的是共享句柄表——实例 B 同样看到空表');

  debounceA.resetC2CInboundDebouncersForTest();
  const debouncers = globalStore[Symbol.for('openclaw-qqbot.inboundDebounce.debouncers')] as Map<string, unknown>;
  assert.equal(debouncers.size, 0, 'reset 后共享防抖注册表应为空');

  guardA.clearInboundGuardDedup();
  const dedupSeen = globalStore[Symbol.for('openclaw-qqbot.inboundGuard.dedupSeen')] as Map<string, unknown>;
  assert.equal(dedupSeen.size, 0, 'reset 后共享去重表应为空');
});

cleanGlobalSharedKeys();

// ── 汇总 ─────────────────────────────────────────────────

console.log(`\n${passed} passed, ${failed} failed`);
if (failedTests.length > 0) {
  console.error('Failed tests:');
  for (const t of failedTests) console.error(`  - ${t}`);
  process.exit(1);
}
