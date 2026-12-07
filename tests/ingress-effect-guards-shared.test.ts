/**
 * 幂等守卫 effectGuards 挂 globalThis 共享 · 守卫测试（issue #147 B2）
 *
 * `src/features/ingress-batcher.ts` 的幂等守卫注册表（per-account 一个
 * `createIngressEffectOnce`）此前是**裸模块级 Map**：插件可能在一个进程里被
 * 加载两次（jiti / 二次加载——同 `outbound-service.ts` gateway 注册表的
 * issue #15 教训），产生两个模块实例 ⇒ 守卫注册表各持一份 ⇒ 幂等守卫分裂，
 * 同一批群消息在第二实例侧被判「未派发过」⇒ **重复派发**（用户看到重复回复）。
 * 现照 gateway 注册表同款模式挂 `globalThis[Symbol.for('openclaw-qqbot.ingressEffectGuards')]`。
 *
 * 本文件锁定（issue #147 B2 验收标准）：
 * 1. 行为级：守卫注册表挂载在 globalThis 的 Symbol.for 键上，且是 Map；
 * 2. 双实例：`?query` 双导入产生**第二个模块实例**（前提自检：两个 namespace
 *    对象必须不同，否则检查无意义），两个实例对同一账号经
 *    `_getEffectGuardForTest`（仅测试观察入口）拿到的是**同一守卫对象**；
 * 3. 源码级反向锁（剥离注释后）：不得再出现裸 `const effectGuards = new Map`；
 *    必须出现 `sharedState('ingressEffectGuards'` 调用（#147 B2 C3 起桥接
 *    统一收口到 src/utils/shared-state.ts，Symbol key 不变）。
 *
 * ⚠️ 刻意不放进 `tests/ingress-batch.test.ts`——该文件有已知环境性失败
 * （plugin state DB），会掩盖本文件的信号（与 `tests/group-batch-shared.test.ts`
 * 同款取舍）。守卫只在 claim/commit（`runOnce`）时碰盘，构造是惰性的，
 * 本文件的观察入口不触 DB。
 *
 * 运行方式: npx tsx tests/ingress-effect-guards-shared.test.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as batcher from '../src/features/ingress-batcher.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const EFFECT_GUARDS_KEY = Symbol.for('openclaw-qqbot.ingressEffectGuards');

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

/**
 * 剥离注释（块注释逐字替换为空白、保留换行结构；整行 // 注释剔除），
 * 供源码级断言只在「纯代码」上匹配——被注释掉的同形文本不再让用例假绿。
 * （与 tests/group-batch-shared.test.ts 同款 helper。）
 */
function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .split('\n')
    .filter((l) => !l.trim().startsWith('//'))
    .join('\n');
}

// ── 1. globalThis 桥 ─────────────────────────────────────

group('globalThis 桥：守卫注册表挂在 Symbol.for 键上');

await test('模块加载后 globalThis[Symbol.for(...)] 是 Map', () => {
  const shared = (globalThis as Record<symbol, unknown>)[EFFECT_GUARDS_KEY];
  assert.ok(shared instanceof Map, 'globalThis 上应存在共享的守卫注册表 Map');
});

await test('守卫经 _getEffectGuardForTest 创建后登记在 globalThis 那份 Map 里', () => {
  const guard = batcher._getEffectGuardForTest('acct-bridge');
  const shared = (globalThis as Record<symbol, unknown>)[EFFECT_GUARDS_KEY] as Map<string, unknown>;
  assert.strictEqual(shared.get('acct-bridge'), guard, '守卫必须写进 globalThis 上的共享注册表');
});

// ── 2. 双实例：两个模块实例共享同一份守卫注册表 ──────────

group('双实例：两个模块实例对同一账号拿到同一守卫（?query 双导入）');

/** tsx 对本地 TS 文件的 `?query` 导入会重新求值 ⇒ 真正的第二个模块实例 */
const batcherB = (await import('../src/features/ingress-batcher.ts?instance=2')) as typeof batcher;

await test('前提自检：?query 双导入得到的是不同的 namespace 对象', () => {
  assert.notStrictEqual(
    batcherB,
    batcher,
    '?query 必须产生第二个模块实例，否则本组双实例检查无意义（tsx 行为变化时应改走 dist 产物子进程双求值）',
  );
});

await test('实例 A 与实例 B 对同一账号拿到同一守卫对象（strictEqual）', () => {
  const ga = batcher._getEffectGuardForTest('acct-x');
  const gb = batcherB._getEffectGuardForTest('acct-x');
  assert.strictEqual(
    ga,
    gb,
    '两个模块实例的守卫必须是同一对象——守卫分裂 ⇒ 双加载下幂等失效 ⇒ 重复派发',
  );
});

await test('实例 B 新账号的守卫落在同一份共享 Map（不是各写各的）', () => {
  const gb = batcherB._getEffectGuardForTest('acct-y');
  const shared = (globalThis as Record<symbol, unknown>)[EFFECT_GUARDS_KEY] as Map<string, unknown>;
  assert.strictEqual(shared.get('acct-y'), gb);
  assert.strictEqual(shared.get('acct-x'), batcher._getEffectGuardForTest('acct-x'));
});

// ── 3. 源码级反向锁 ──────────────────────────────────────

group('源码级反向锁（剥离注释后扫描 ingress-batcher.ts）');

const SRC = stripComments(readFileSync(join(ROOT, 'src/features/ingress-batcher.ts'), 'utf8'));
const BARE_MODULE_LEVEL_MAP_RE = /const\s+effectGuards\s*=\s*new Map/;

await test('不得再出现裸模块级 const effectGuards = new Map', () => {
  // 正则自检：旧缺陷形态必须命中（防反向锁失真为永不触发的空正则）
  assert.match('const effectGuards = new Map<string, never>();', BARE_MODULE_LEVEL_MAP_RE);
  assert.doesNotMatch(SRC, BARE_MODULE_LEVEL_MAP_RE, '幂等守卫注册表不得是裸模块级 Map（双加载即分裂）');
});

await test('必须经 sharedState(\'ingressEffectGuards\') 挂进程级共享（globalThis 桥）', () => {
  // #147 B2 C3：桥接统一收口到 src/utils/shared-state.ts——源码里不再直接写
  // Symbol.for，改为 sharedState('ingressEffectGuards', …)（Symbol key 不变）。
  assert.match(
    SRC,
    /sharedState\s*(?:<[^()]*>)?\s*\(\s*'ingressEffectGuards'/,
    '守卫注册表必须经 sharedState 挂进程级共享（globalThis 跨副本，Symbol key openclaw-qqbot.ingressEffectGuards 不变）',
  );
});

// ── 汇总 ─────────────────────────────────────────────────

console.log(`\n${passed} passed, ${failed} failed`);
if (failedTests.length > 0) {
  console.error('Failed tests:');
  for (const t of failedTests) console.error(`  - ${t}`);
  process.exit(1);
}
