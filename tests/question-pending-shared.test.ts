/**
 * ask_user 待答问题状态 globalThis 共享守卫（issue #147 B2）
 *
 * `src/features/question-pending.ts` 的 3 个待答 pending 索引（questionId
 * 主表 + conversation + session）此前是裸模块级 Map：插件在一个进程里可能
 * 被加载两次（jiti / 二次加载产生**另一个模块实例**），两个实例各持一份
 * ——实例 A 发出的 ask_user 问题卡，其按钮回调 / 文字答案若进了实例 B ⇒
 * 查不到 pending ⇒ **用户作答丢失**。与 outbound-service.ts 的 gateway
 * 注册表（issue #15）同款教训，修复方式相同：挂到 globalThis（Symbol.for
 * 跨副本共享）。
 *
 * 本文件锁定（issue #147 B2 第二部分验收标准）：
 * 1. globalThis 桥：import 后 3 个 Symbol 键在 globalThis 上都是 `Map`。
 * 2. 双实例行为级：`?instance=2` 动态导入拿到**不同**模块实例（先断言，
 *    否则后续检查无意义）——实例 A 登记 pending（多题 + 单题），实例 B 的
 *    查询函数必须能查到；实例 B 清理后实例 A 也查不到。
 * 3. 源码级反向锁（剥离注释后断言）：不得再出现这些索引名的裸
 *    `new Map` 声明；必须出现对应的 `sharedState('<key>'` 调用
 *    （#147 B2 C3 起桥接统一收口到 src/utils/shared-state.ts，Symbol key 不变）。
 *
 * 运行方式: npx tsx tests/question-pending-shared.test.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as pendingA from '../src/features/question-pending.js';
import { recordSequentialAnswer } from '../src/features/question-sequential.js';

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

// ── globalThis 桥键（与 src/features/question-pending.ts 一一对应）──

const PENDING_KEYS = [
  Symbol.for('openclaw-qqbot.pendingAskQuestions'),
  Symbol.for('openclaw-qqbot.pendingAskByConversation'),
  Symbol.for('openclaw-qqbot.pendingAskBySession'),
] as const;

const PENDING_KEY_NAMES = [
  'openclaw-qqbot.pendingAskQuestions',
  'openclaw-qqbot.pendingAskByConversation',
  'openclaw-qqbot.pendingAskBySession',
] as const;

const globalStore = globalThis as unknown as Record<symbol, unknown>;

// ── 1. globalThis 桥 ─────────────────────────────────────

group('globalThis 桥：import 后 3 个 Symbol 键都是 Map');

await test('3 个待答状态 Map 都挂在 globalThis（Symbol.for 跨副本共享）', () => {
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
const TARGET_MULTI = 'user-pending-shared-multi';
const TARGET_SINGLE = 'user-pending-shared-single';
const MULTI_QID = `ask_${'a'.repeat(32)}`;
const SINGLE_QID = `ask_${'c'.repeat(32)}`;
const QUESTIONS = [
  { header: '环境', question: '部署在哪个环境？', options: ['测试环境', '生产环境'] },
  { header: '回滚', question: '失败要自动回滚吗？', options: ['是', '否'] },
];
const TTL = 60 * 1000;

const pendingB = await import('../src/features/question-pending.ts?instance=2');

await test('?instance=2 确实产生第二个模块实例（不同 namespace / 不同函数引用）', () => {
  assert.notEqual(pendingB, pendingA, '两个 import 拿到的应是不同 namespace 对象');
  assert.notEqual(
    pendingB.registerPendingMultiQuestion,
    pendingA.registerPendingMultiQuestion,
    'registerPendingMultiQuestion 不应是同一函数引用',
  );
  assert.notEqual(
    pendingB.findPendingSingleQuestionByConversation,
    pendingA.findPendingSingleQuestionByConversation,
    'findPendingSingleQuestionByConversation 不应是同一函数引用',
  );
});

await test('双实例：A 登记（多题 + 单题）→ B 查得到（共享同一份 Map）', () => {
  pendingA.registerPendingMultiQuestion(
    ACCOUNT_ID, MULTI_QID, SCOPE, TARGET_MULTI, QUESTIONS, TTL, undefined, 'agent:main:qqbot:test',
  );
  pendingA.registerPendingSingleQuestion(ACCOUNT_ID, SINGLE_QID, SCOPE, TARGET_SINGLE, TTL);
  // 统一 conversation 索引：单题 / 多题各自占用不同会话（同一会话同一时刻
  // 只有一单 pending，后登记的顶掉先登记的——见「同会话互顶」行为）。
  assert.deepEqual(
    pendingB.findPendingMultiQuestionByConversation(ACCOUNT_ID, SCOPE, TARGET_MULTI),
    { questionId: MULTI_QID },
    '第二实例的多题查询必须命中第一实例登记的 pending',
  );
  assert.deepEqual(
    pendingB.findPendingSingleQuestionByConversation(ACCOUNT_ID, SCOPE, TARGET_SINGLE),
    { questionId: SINGLE_QID },
    '第二实例的单题查询必须命中第一实例登记的 pending',
  );
  assert.ok(
    pendingB.getPendingMultiQuestionState(MULTI_QID) !== null,
    '第二实例按 questionId 也必须读到题目定义',
  );
});

await test('双实例：B 清理 → A 也查不到（清理作用于同一份 Map）', () => {
  pendingB.markMultiQuestionResolved(MULTI_QID);
  pendingB.markSingleQuestionResolved(SINGLE_QID);
  assert.equal(
    pendingA.findPendingMultiQuestionByConversation(ACCOUNT_ID, SCOPE, TARGET_MULTI),
    undefined,
    '第一实例的多题查询必须查不到（已清理）',
  );
  assert.equal(
    pendingA.findPendingSingleQuestionByConversation(ACCOUNT_ID, SCOPE, TARGET_SINGLE),
    undefined,
    '第一实例的单题查询必须查不到（已清理）',
  );
});

// ── 3. 统一 store 的索引清理（单题 + 多题）────────────────

group('统一 store：resolve / retire 后 conversation 与 session 索引都必须清掉');

const SESSION_A = 'agent:main:qqbot:cleanup-a';
const SESSION_B = 'agent:main:qqbot:cleanup-b';

await test('markMultiQuestionResolved：conversation + session 索引都清掉（条目保留供 terminal 判定）', () => {
  pendingA.registerPendingMultiQuestion(
    ACCOUNT_ID, `ask_${'b'.repeat(32)}`, SCOPE, 'user-cleanup-multi', QUESTIONS, TTL, undefined, SESSION_A,
  );
  const qid = `ask_${'b'.repeat(32)}`;
  assert.ok(pendingA.isPendingAskUserSessionOwner(SESSION_A, qid), '前置：session 索引指向本单');
  assert.ok(pendingA.findPendingMultiQuestionByConversation(ACCOUNT_ID, SCOPE, 'user-cleanup-multi'));
  pendingA.markMultiQuestionResolved(qid);
  assert.equal(
    pendingA.findPendingMultiQuestionByConversation(ACCOUNT_ID, SCOPE, 'user-cleanup-multi'),
    undefined,
    'conversation 索引必须被清掉（拦截层不再接管）',
  );
  assert.equal(
    pendingA.isPendingAskUserSessionOwner(SESSION_A, qid),
    false,
    'session 索引必须被清掉（同 session 的新题不被旧单顶掉）',
  );
  assert.equal(
    recordSequentialAnswer(qid, 0, 0).status,
    'terminal',
    '条目保留 ⇒ 旧卡片点选按 terminal 静默忽略（而不是 unknown）',
  );
});

await test('retirePendingMultiQuestion：conversation + session 索引都清掉', () => {
  const qid = `ask_${'d'.repeat(32)}`;
  pendingA.registerPendingMultiQuestion(
    ACCOUNT_ID, qid, SCOPE, 'user-cleanup-retire', QUESTIONS, TTL, undefined, SESSION_B,
  );
  pendingA.retirePendingMultiQuestion(qid);
  assert.equal(
    pendingA.findPendingMultiQuestionByConversation(ACCOUNT_ID, SCOPE, 'user-cleanup-retire'),
    undefined,
    'conversation 索引必须被清掉',
  );
  assert.equal(pendingA.isPendingAskUserSessionOwner(SESSION_B, qid), false, 'session 索引必须被清掉');
});

await test('markSingleQuestionResolved：conversation + session 索引都清掉', () => {
  const qid = `ask_${'e'.repeat(32)}`;
  pendingA.registerPendingSingleQuestion(
    ACCOUNT_ID, qid, SCOPE, 'user-cleanup-single', TTL, undefined, SESSION_A,
  );
  assert.ok(pendingA.isPendingAskUserSessionOwner(SESSION_A, qid));
  pendingA.markSingleQuestionResolved(qid);
  assert.equal(
    pendingA.findPendingSingleQuestionByConversation(ACCOUNT_ID, SCOPE, 'user-cleanup-single'),
    undefined,
    'conversation 索引必须被清掉',
  );
  assert.equal(pendingA.isPendingAskUserSessionOwner(SESSION_A, qid), false, 'session 索引必须被清掉');
});

// ── 4. 源码级反向锁 ──────────────────────────────────────

const PENDING_SRC = stripComments(readFileSync(join(ROOT, 'src/features/question-pending.ts'), 'utf8'));

group('源码级反向锁：裸 new Map 不回潮、Symbol.for 桥必须存在');

await test('3 个待答索引不得回退为裸模块级 new Map 声明', () => {
  for (const name of ['pendingAskQuestions', 'pendingAskByConversation', 'pendingAskBySession']) {
    assert.doesNotMatch(
      PENDING_SRC,
      new RegExp(`const\\s+${name}\\s*=\\s*new Map`),
      `${name} 不得回退为裸 new Map 声明（必须走 globalThis 桥）`,
    );
  }
});

await test('3 个 sharedState 待答状态键必须存在（Symbol key 经 shared-state.ts 挂载）', () => {
  // #147 B2 C3：桥接统一收口到 src/utils/shared-state.ts——源码里不再直接写
  // Symbol.for，改为 sharedState('<key>', …)（Symbol key openclaw-qqbot.pendingAsk* 不变）。
  for (const key of ['pendingAskQuestions', 'pendingAskByConversation', 'pendingAskBySession'] as const) {
    assert.match(
      PENDING_SRC,
      new RegExp(`sharedState\\s*(?:<[^()]*>)?\\s*\\(\\s*'${key}'`),
      `question-pending.ts 必须包含 sharedState('${key}') 调用`,
    );
  }
});

await test('统一 store：不得再有独立的 4 Map 分叉（single/multi 各自的 store 不回潮）', () => {
  for (const legacy of ['pendingMultiQuestions', 'pendingByConversation', 'pendingSingleQuestions', 'pendingSingleByConversation', 'pendingAskUserBySession']) {
    assert.doesNotMatch(
      PENDING_SRC,
      new RegExp(`sharedState\\s*\\(\\s*'${legacy}'`),
      `旧 key '${legacy}' 不得回潮（single/multi 已统一进 3 个 pendingAsk* 索引）`,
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
