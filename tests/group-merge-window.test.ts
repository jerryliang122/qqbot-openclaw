/**
 * 合批窗口解析（features/group-merge-window.ts）回归测试
 *
 * 背景：窗口解析实现下沉在无环共享模块 `group-merge-window.ts`
 * （历史上曾因内存合批路径的模块环被迫「enqueue 前动态 import + await」，
 * 引出三条评审缺陷；下沉后 enqueue 路径零 await、零动态 import。该内存
 * 合批路径已按 #153 PR-B 删除，本模块现在只有 `ingress-batcher` 一个
 * 消费者）。本文件锁定：
 *
 * 1. **单一事实源**：`ingress-batcher` 导出的 `resolveGroupMergeWindowMs`
 *    与共享模块的导出是**同一个函数对象**（re-export，不是各写一份），
 *    且三种情形（未配置⇒0 / 超上限⇒60s / 异常⇒0）两处产物逐字相等；
 * 2. **窗口契约**：全局 debounceMs 回落键同样受 60s 上限；非法值与缺席
 *    config 面回落 0（解析失败绝不抛出，宁失合批、不丢消息）。
 *
 * 与 debouncer / 内存合批路径耦合的失败模式用例（回退消息停止派发 /
 * 空闲转换绕过合批 / 到达戳捕获时机）已随内存合批路径删除——durable
 * 路径的到达戳捕获由 `tests/durable-arrival-capture.test.ts` 锁定，
 * 窗口解析经 `ingress-batcher` 的消费由 `tests/ingress-batch.test.ts`
 * 覆盖。
 *
 * 运行方式: npx tsx tests/group-merge-window.test.ts
 */
import assert from 'node:assert/strict';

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

// ── 真实模块 ──

const { resolveGroupMergeWindowMs, MAX_GROUP_MERGE_WINDOW_MS } = await import(
  '../src/features/group-merge-window.ts'
);
const { resolveGroupMergeWindowMs: fromBatcher } = await import('../src/features/ingress-batcher.ts');
const { _resetAdaptersCache } = await import('../src/adapter/resolve.ts');

// ── 1. 单一事实源 ──

group('单一事实源：ingress-batcher 导出与共享模块是同一份实现');

await test('两处导出是同一个函数对象（不是各写一份）', () => {
  assert.equal(fromBatcher, resolveGroupMergeWindowMs,
    'ingress-batcher 的 resolveGroupMergeWindowMs 必须就是 group-merge-window 的导出（re-export，不是复制）');
});

/** 最小假 runtime：resolver 只经过 getConfig（config.current） */
function makeWindowRuntime(cfg: Record<string, unknown> | (() => Record<string, unknown>)) {
  return {
    version: 'test',
    config: { current: typeof cfg === 'function' ? cfg : () => cfg },
  } as any;
}

await test('三种情形下两处导出的产物逐字相等（未配置⇒0 / 超上限⇒60s / 异常⇒0）', () => {
  const cases: Array<[string, ReturnType<typeof makeWindowRuntime>, number]> = [
    ['未配置⇒0', makeWindowRuntime({}), 0],
    ['超上限⇒60s', makeWindowRuntime({ messages: { inbound: { byChannel: { qqbot: 120_000 } } } }), MAX_GROUP_MERGE_WINDOW_MS],
    ['异常⇒0', makeWindowRuntime(() => { throw new Error('config store unavailable'); }), 0],
  ];
  for (const [name, rt, expected] of cases) {
    _resetAdaptersCache();
    const viaWindow = resolveGroupMergeWindowMs(rt);
    _resetAdaptersCache();
    const viaBatcher = fromBatcher(rt);
    assert.equal(viaWindow, expected, `${name}: 新模块产物应为 ${expected}，实际 ${viaWindow}`);
    assert.equal(viaBatcher, viaWindow, `${name}: 两处导出的产物必须逐字相等（${viaBatcher} vs ${viaWindow}）`);
  }
});

// ── 2. 窗口契约 ──

group('窗口契约：上限与回落');

await test('窗口契约：全局 debounceMs 回落键同样受 60s 上限；非法值与缺席 config 面回落 0', () => {
  _resetAdaptersCache();
  assert.equal(
    resolveGroupMergeWindowMs(makeWindowRuntime({ messages: { inbound: { debounceMs: 120_000 } } })),
    MAX_GROUP_MERGE_WINDOW_MS,
    'fallback 键（messages.inbound.debounceMs）同样封顶 60s',
  );
  _resetAdaptersCache();
  assert.equal(
    resolveGroupMergeWindowMs(makeWindowRuntime({ messages: { inbound: { byChannel: { qqbot: -5 } } } })),
    0,
    '负数 ⇒ 0',
  );
  _resetAdaptersCache();
  assert.equal(
    resolveGroupMergeWindowMs(makeWindowRuntime({ messages: { inbound: { byChannel: { qqbot: Number.NaN } } } })),
    0,
    'NaN ⇒ 0',
  );
  _resetAdaptersCache();
  assert.equal(
    resolveGroupMergeWindowMs({ version: 'test', config: {} } as any),
    0,
    'config 面缺席（getConfig 不可用）⇒ 0',
  );
});

// ── 汇总 ──

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.log('失败用例：');
  for (const name of failedTests) console.log(`  - ${name}`);
  process.exit(1);
}
