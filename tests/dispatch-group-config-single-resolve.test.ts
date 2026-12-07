/**
 * 单次 dispatch 内群配置只解析一次 · 源码级守卫（issue #147 B5）
 *
 * `dispatchToOpenClaw`（`src/dispatch/dispatch.ts`）此前在两处各自调用
 * `resolveGroupConfigFromAccount(account, envelope.groupId)`：
 * ① 前段算 `queueModeOverride`（群合批策略）；② 尾段算 `historyMode`
 * （群历史缓存收尾）。`resolveGroupConfigFromAccount` 每次全量重建
 * `ResolvedGroupConfig`（4 级 `??` 级联），两次调用还可能读到配置热更新
 * 前后两个不同时刻的快照，使同一次 dispatch 的 `queueModeOverride` 与
 * `historyMode` 判据不一致。现已改为只在 ① 解析一次，② 复用同一份结果
 * （② 的分支条件 `envelope.chatScope === 'group' && envelope.groupId` 与
 * ① 的构造条件 `isGroup && envelope.groupId` 等价——`envelope` 构建后
 * 不再赋值，故该分支内复用值必非空）。
 *
 * 本文件锁定（issue #147 B5 验收标准）：
 * 1. 源码级：`src/dispatch/dispatch.ts` 去掉 import 行、剥离注释后，
 *    `resolveGroupConfigFromAccount(` 的调用点恰好 1 处，且就是
 *    `queueModeOverride` 的三元构造处（不得在任何其他位置重新引入第二次
 *    解析，包括换个局部变量名）。
 * 2. 反向锁：计数逻辑常量化（真实断言与合成字符串自检共用同一份），
 *    用合成源码自检该断言**能红**——两处调用必命中、注释掉的同形文本与
 *    import 行不误报（与 tests/durable-arrival-capture.test.ts 同款思路）。
 *
 * 刻意不做行为级断言：`tests/dispatch-lifecycle.test.ts` 等现有 dispatch
 * 桩均只覆盖 c2c 路径，没有走到群历史收尾分支的可复用 harness，本文件
 * 不硬造。群 dispatch 的行为回归由既有 dispatch/ingress 系列测试 + CI 承担。
 *
 * 运行方式: npx tsx tests/dispatch-group-config-single-resolve.test.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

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
    console.log(`  ✗ ${name}\n    ${msg}`);
    failed++;
    failedTests.push(name);
  }
}

function readSrc(rel: string): string {
  return readFileSync(join(ROOT, rel), 'utf8');
}

/**
 * 剥离注释（块注释逐字替换为空白、保留换行结构；整行 // 注释剔除），
 * 供源码级断言只在「纯代码」上匹配——被注释掉的同形文本不再让用例假绿。
 * （与 tests/durable-arrival-capture.test.ts 同款 helper。）
 */
function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .split('\n')
    .filter((l) => !l.trim().startsWith('//'))
    .join('\n');
}

/**
 * 调用点形态（常量化：下方源码级断言与合成字符串自检**共用同一份**，
 * 避免自检测的形态与真实锁用的形态漂移成两份实现）。
 * `resolveGroupConfigFromAccount(` 带左括号 ⇒ import 语句里的裸名字不命中。
 */
const GROUP_CFG_RESOLVE_CALL_RE = /resolveGroupConfigFromAccount\s*\(/;

/** 去掉 import 行后数调用点（真实断言与反向锁自检共用同一份实现）。 */
function countGroupCfgResolveCalls(src: string): number {
  const code = stripComments(src)
    .split('\n')
    .filter((l) => !/^import\b/.test(l.trim()))
    .join('\n');
  return code.split(GROUP_CFG_RESOLVE_CALL_RE).length - 1;
}

const DISPATCH_SRC_REL = 'src/dispatch/dispatch.ts';

group('源码级：dispatch.ts 的群配置解析点恰好 1 处');

await test('resolveGroupConfigFromAccount 调用点恰好 1 处，且就是 queueModeOverride 的三元构造处', () => {
  const src = readSrc(DISPATCH_SRC_REL);
  const count = countGroupCfgResolveCalls(src);
  assert.equal(
    count,
    1,
    `单次 dispatch 内群配置只解析一次（#147 B5）：现有 ${count} 处调用点（应为 1）。` +
      '群历史收尾等后续裁决必须复用前段 queueModeOverride 构造的同一份 groupCfg，不得重新解析。',
  );
  // 唯一调用点必须仍是前段的三元构造处（queueModeOverride 的上游）
  const code = stripComments(src)
    .split('\n')
    .filter((l) => !/^import\b/.test(l.trim()))
    .join('\n');
  assert.match(
    code,
    /const groupCfg = isGroup && envelope\.groupId\s*\?\s*resolveGroupConfigFromAccount\s*\(\s*account\s*,\s*envelope\.groupId\s*\)/,
    '唯一调用点应是 groupCfg 的三元构造处（isGroup && envelope.groupId ? resolve(...) : undefined）',
  );
  // 不得出现第二个同名局部声明（防止在收尾分支重新 declare 并解析）
  const declCount = code.split(/\bconst\s+groupCfg\b/).length - 1;
  assert.equal(declCount, 1, `const groupCfg 声明应恰好 1 处，现有 ${declCount} 处`);
});

group('反向锁：计数断言自检（合成字符串，证明能红/不误报）');

await test('合成源码：两处调用必命中；注释掉的调用与 import 行不误报', () => {
  // 两处调用（回归前的历史形态）⇒ 计数 2，守卫必红
  const bad = [
    "import { resolveGroupConfigFromAccount } from '../config.js';",
    'const groupCfg = isGroup && envelope.groupId',
    '  ? resolveGroupConfigFromAccount(account, envelope.groupId)',
    '  : undefined;',
    'if (envelope.chatScope === \'group\' && envelope.groupId) {',
    '  const groupCfg = resolveGroupConfigFromAccount(account, envelope.groupId);',
    '}',
  ].join('\n');
  assert.equal(countGroupCfgResolveCalls(bad), 2, '回归形态（两处调用）应计为 2');
  assert.notEqual(countGroupCfgResolveCalls(bad), 1, '守卫对回归形态必须判红');

  // 唯一调用 + 被注释掉的同形文本 + import 行 ⇒ 计数仍为 1（不误报）
  const good = [
    "import { resolveGroupConfigFromAccount, resolveMentionPatterns } from '../config.js';",
    'const groupCfg = isGroup && envelope.groupId',
    '  ? resolveGroupConfigFromAccount(account, envelope.groupId)',
    '  : undefined;',
    '/* const stale = resolveGroupConfigFromAccount(account, envelope.groupId); */',
    '// const alsoStale = resolveGroupConfigFromAccount(account, envelope.groupId);',
    "if (groupCfg?.historyMode === 'rolling') { trim(); }",
  ].join('\n');
  assert.equal(countGroupCfgResolveCalls(good), 1, '合规形态（唯一调用 + 注释同形文本 + import）应计为 1');
});

await test('调用点形态自检：带括号才命中，import 裸名与其它同名标识符不误报', () => {
  assert.ok(GROUP_CFG_RESOLVE_CALL_RE.test('resolveGroupConfigFromAccount(account, envelope.groupId)'), '调用形态必命中');
  assert.ok(GROUP_CFG_RESOLVE_CALL_RE.test('resolveGroupConfigFromAccount( account , envelope.groupId )'), '宽松空白仍命中');
  assert.ok(!GROUP_CFG_RESOLVE_CALL_RE.test("import { resolveGroupConfigFromAccount, resolveMentionPatterns } from '../config.js';"), 'import 裸名不命中');
  assert.ok(!GROUP_CFG_RESOLVE_CALL_RE.test('复用上文 groupCfg（resolveGroupConfigFromAccount 的结果）'), '无左括号的文本提及不命中');
});

console.log(`\n${passed} passed, ${failed} failed${failedTests.length ? `：${failedTests.join('；')}` : ''}`);
if (failed > 0) process.exit(1);
