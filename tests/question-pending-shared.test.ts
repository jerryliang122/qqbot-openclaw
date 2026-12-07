/**
 * ask_user 待答问题状态 globalThis 共享守卫（issue #147 B2）
 *
 * `src/features/question-helpers.ts` 的 4 个待答 pending Map（多题 ×2 +
 * 单题 ×2）此前是裸模块级 Map：插件在一个进程里可能被加载两次（jiti /
 * 二次加载产生**另一个模块实例**），两个实例各持一份——实例 A 发出的
 * ask_user 问题卡，其按钮回调 / 文字答案若进了实例 B ⇒ 查不到 pending ⇒
 * **用户作答丢失**。与 outbound-service.ts 的 gateway 注册表（issue #15）
 * 同款教训，修复方式相同：挂到 globalThis（Symbol.for 跨副本共享）。
 *
 * 本文件锁定（issue #147 B2 第二部分验收标准）：
 * 1. globalThis 桥：import 后 4 个 Symbol 键在 globalThis 上都是 `Map`。
 * 2. 双实例行为级：`?instance=2` 动态导入拿到**不同**模块实例（先断言，
 *    否则后续检查无意义）——实例 A 登记 pending（多题 + 单题），实例 B 的
 *    查询函数必须能查到；实例 B 清理后实例 A 也查不到。
 * 3. 源码级反向锁（剥离注释后断言）：不得再出现这 4 个名字的裸
 *    `new Map` 声明；必须出现对应的 4 个 `sharedState('<key>'` 调用
 *    （#147 B2 C3 起桥接统一收口到 src/utils/shared-state.ts，Symbol key 不变）。
 *
 * 运行方式: npx tsx tests/question-pending-shared.test.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as helpersA from '../src/features/question-helpers.js';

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

// ── globalThis 桥键（与 src/features/question-helpers.ts 一一对应）──

const PENDING_KEYS = [
  Symbol.for('openclaw-qqbot.pendingMultiQuestions'),
  Symbol.for('openclaw-qqbot.pendingByConversation'),
  Symbol.for('openclaw-qqbot.pendingSingleQuestions'),
  Symbol.for('openclaw-qqbot.pendingSingleByConversation'),
] as const;

const PENDING_KEY_NAMES = [
  'openclaw-qqbot.pendingMultiQuestions',
  'openclaw-qqbot.pendingByConversation',
  'openclaw-qqbot.pendingSingleQuestions',
  'openclaw-qqbot.pendingSingleByConversation',
] as const;

const globalStore = globalThis as unknown as Record<symbol, unknown>;

// ── 1. globalThis 桥 ─────────────────────────────────────

group('globalThis 桥：import 后 4 个 Symbol 键都是 Map');

await test('4 个待答状态 Map 都挂在 globalThis（Symbol.for 跨副本共享）', () => {
  for (let i = 0; i < PENDING_KEYS.length; i++) {
    assert.ok(
      globalStore[PENDING_KEYS[i]!] instanceof Map,
      `globalThis[Symbol.for('${PENDING_KEY_NAMES[i]}')] 应是 Map`,
    );
  }
});

// ── 2. 双实例行为级 ──────────────────────────────────────

const ACCOUNT_ID = 'acc-pending-shared';
const SCOPE = 'c2c' as const;
const TARGET = 'user-pending-shared';
const MULTI_QID = `ask_${'a'.repeat(32)}`;
const SINGLE_QID = `ask_${'c'.repeat(32)}`;
const QUESTIONS = [
  { header: '环境', question: '部署在哪个环境？', options: ['测试环境', '生产环境'] },
  { header: '回滚', question: '失败要自动回滚吗？', options: ['是', '否'] },
];
const TTL = 60 * 1000;

const helpersB = await import('../src/features/question-helpers.ts?instance=2');

await test('?instance=2 确实产生第二个模块实例（不同 namespace / 不同函数引用）', () => {
  assert.notEqual(helpersB, helpersA, '两个 import 拿到的应是不同 namespace 对象');
  assert.notEqual(
    helpersB.registerPendingMultiQuestion,
    helpersA.registerPendingMultiQuestion,
    'registerPendingMultiQuestion 不应是同一函数引用',
  );
  assert.notEqual(
    helpersB.findPendingSingleQuestionByConversation,
    helpersA.findPendingSingleQuestionByConversation,
    'findPendingSingleQuestionByConversation 不应是同一函数引用',
  );
});

await test('双实例：A 登记（多题 + 单题）→ B 查得到（共享同一份 Map）', () => {
  helpersA.registerPendingMultiQuestion(
    ACCOUNT_ID, MULTI_QID, SCOPE, TARGET, QUESTIONS, TTL, undefined, 'sequential', 'agent:main:qqbot:test',
  );
  helpersA.registerPendingSingleQuestion(ACCOUNT_ID, SINGLE_QID, SCOPE, TARGET, TTL);
  assert.deepEqual(
    helpersB.findPendingMultiQuestionByConversation(ACCOUNT_ID, SCOPE, TARGET),
    { questionId: MULTI_QID },
    '第二实例的多题查询必须命中第一实例登记的 pending',
  );
  assert.deepEqual(
    helpersB.findPendingSingleQuestionByConversation(ACCOUNT_ID, SCOPE, TARGET),
    { questionId: SINGLE_QID },
    '第二实例的单题查询必须命中第一实例登记的 pending',
  );
  assert.ok(
    helpersB.getPendingMultiQuestions(MULTI_QID) !== null,
    '第二实例按 questionId 也必须读到题目定义',
  );
});

await test('双实例：B 清理 → A 也查不到（清理作用于同一份 Map）', () => {
  helpersB.markMultiQuestionResolved(MULTI_QID);
  helpersB.markSingleQuestionResolved(SINGLE_QID);
  assert.equal(
    helpersA.findPendingMultiQuestionByConversation(ACCOUNT_ID, SCOPE, TARGET),
    undefined,
    '第一实例的多题查询必须查不到（已清理）',
  );
  assert.equal(
    helpersA.findPendingSingleQuestionByConversation(ACCOUNT_ID, SCOPE, TARGET),
    undefined,
    '第一实例的单题查询必须查不到（已清理）',
  );
});

// ── 3. 源码级反向锁 ──────────────────────────────────────

const HELPERS_SRC = stripComments(readFileSync(join(ROOT, 'src/features/question-helpers.ts'), 'utf8'));

group('源码级反向锁：裸 new Map 不回潮、Symbol.for 桥必须存在');

await test('4 个待答 Map 不得回退为裸模块级 new Map 声明', () => {
  for (const name of ['pendingMultiQuestions', 'pendingByConversation', 'pendingSingleQuestions', 'pendingSingleByConversation']) {
    assert.doesNotMatch(
      HELPERS_SRC,
      new RegExp(`const\\s+${name}\\s*=\\s*new Map`),
      `${name} 不得回退为裸 new Map 声明（必须走 globalThis 桥）`,
    );
  }
});

await test('4 个 sharedState 待答状态键必须存在（Symbol key 经 shared-state.ts 挂载）', () => {
  // #147 B2 C3：桥接统一收口到 src/utils/shared-state.ts——源码里不再直接写
  // Symbol.for，改为 sharedState('<key>', …)（Symbol key openclaw-qqbot.pending* 不变）。
  for (const key of ['pendingMultiQuestions', 'pendingByConversation', 'pendingSingleQuestions', 'pendingSingleByConversation'] as const) {
    assert.match(
      HELPERS_SRC,
      new RegExp(`sharedState\\s*(?:<[^()]*>)?\\s*\\(\\s*'${key}'`),
      `question-helpers.ts 必须包含 sharedState('${key}') 调用`,
    );
  }
});

// ── 收尾：清掉 globalThis 状态与残留定时器（避免进程挂住 / 跨用例污染）──

for (const key of PENDING_KEYS) {
  const m = globalStore[key];
  if (m instanceof Map) {
    for (const v of m.values()) {
      const timer = (v as { cleanupTimer?: ReturnType<typeof setTimeout> }).cleanupTimer;
      if (timer) clearTimeout(timer);
    }
    m.clear();
  }
  delete globalStore[key];
}

console.log(`\n—— 结果：${passed} 通过, ${failed} 失败 ——`);
if (failed > 0) {
  console.error(`失败用例: ${failedTests.join(' | ')}`);
  process.exitCode = 1;
}
