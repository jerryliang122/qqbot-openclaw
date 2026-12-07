/**
 * 主动发送/广播面移除守卫 —— issue #172 方案 A
 *
 * 上游遗留的「读账本 + 发送」半边已从本仓库移除（仓库主人决策：主动发送 /
 * 广播整套是 fork 前上游做的、本仓库不使用）。本文件锁定三件事：
 *
 * 1. **两个运维脚本已删除**：`scripts/send-proactive.ts` 与
 *    `scripts/proactive-api-server.ts` 不存在；
 * 2. **被删符号零出现**：剥注释后扫描 `src/` 递归全部 `.ts`、`scripts/`
 *    递归全部脚本与仓库根顶层 `.ts`（均排除 `.d.ts`），被删的 6 个函数名
 *    （listKnownUsers / getKnownUser / getKnownUsersStats / sendProactive /
 *    sendProactiveMessageDirect / broadcastMessage）与 3 个类型名
 *    （ProactiveSendOptions / ProactiveSendResult / ListKnownUsersOptions）
 *    必须零出现——防上游 re-sync 或手滑回潮；
 * 3. **写账本半边仍在**：`src/features/proactive.ts` 仍声明
 *    `recordKnownUser`（导出）/ `scheduleFlush`（模块内）/ `flushKnownUsers`
 *    （导出），且 `src/` 内的运行时消费者**调用点**健在（锁调用而非 import——
 *    import 残留不算消费者：`src/gateway/event-handlers.ts` 的入站记账调用、
 *    `src/runtime.ts` 的退出冲刷调用）——防守卫空转。
 *
 * 扫描器自检（反向锁）：合成源码里出现被删名字必红；只在注释里出现必绿；
 * 「只有 import、没有调用」的消费者必报缺失。
 *
 * 运行方式: npx tsx tests/proactive-send-removed.test.ts
 */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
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
    console.error(`  ✗ ${name}\n    ${msg}`);
    failed++;
    failedTests.push(name);
  }
}

// ── 被删符号清单（issue #172 方案 A）──────────────────────

/** 被删的 6 个导出函数名 */
const REMOVED_FUNCTIONS = [
  'listKnownUsers',
  'getKnownUser',
  'getKnownUsersStats',
  'sendProactive',
  'sendProactiveMessageDirect',
  'broadcastMessage',
] as const;
/** 被删的 3 个导出类型名 */
const REMOVED_TYPES = [
  'ProactiveSendOptions',
  'ProactiveSendResult',
  'ListKnownUsersOptions',
] as const;
const REMOVED_NAMES: readonly string[] = [...REMOVED_FUNCTIONS, ...REMOVED_TYPES];
/** 被删的两个运维脚本（相对仓库根） */
const REMOVED_SCRIPTS = ['scripts/send-proactive.ts', 'scripts/proactive-api-server.ts'] as const;

// ── 扫描器 ────────────────────────────────────────────────

/**
 * 剥注释：块注释整体删除、整行 `//` 注释置空（与 tests/shared-module-state.test.ts
 * 同款口径——行尾注释不剥，扫描只认真实代码为主的语料）。
 */
function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((l) => (l.trim().startsWith('//') ? '' : l))
    .join('\n');
}

/** 守卫语料：`src/` 递归全部 `.ts`、`scripts/` 递归全部 `.ts`/`.cjs`、仓库根顶层 `.ts`；均排除 `.d.ts`。 */
function collectCorpusFiles(): string[] {
  const files: string[] = [];
  for (const dir of ['src', 'scripts']) {
    for (const rel of readdirSync(join(ROOT, dir), { recursive: true })) {
      if (typeof rel !== 'string') continue;
      if (!rel.endsWith('.ts') && !rel.endsWith('.cjs')) continue;
      if (rel.endsWith('.d.ts')) continue;
      files.push(join(ROOT, dir, rel));
    }
  }
  for (const rel of readdirSync(ROOT)) {
    if (typeof rel !== 'string') continue;
    if (!rel.endsWith('.ts') || rel.endsWith('.d.ts')) continue;
    files.push(join(ROOT, rel));
  }
  return files.sort();
}

/** 在剥注释后的语料里找被删符号的整词出现（\b 边界，getKnownUser 不误吞 getKnownUsersStats） */
function findRemovedNameHits(): Array<{ file: string; name: string }> {
  const hits: Array<{ file: string; name: string }> = [];
  for (const file of collectCorpusFiles()) {
    const rel = file.slice(ROOT.length + 1);
    const src = readFileSync(file, 'utf8');
    const stripped = stripComments(src);
    for (const name of REMOVED_NAMES) {
      const re = new RegExp(`\\b${name}\\b`);
      if (re.test(stripped)) hits.push({ file: rel, name });
    }
  }
  return hits;
}

// ── 1. 运维脚本已删除 ────────────────────────────────────

group('运维脚本已删除（issue #172 方案 A）');

await test('scripts/send-proactive.ts 与 scripts/proactive-api-server.ts 不存在', () => {
  const stillThere = REMOVED_SCRIPTS.filter((rel) => existsSync(join(ROOT, rel)));
  assert.deepEqual(
    stillThere,
    [],
    `被删的运维脚本不应存在（上游 re-sync 或回退分支带回）：${stillThere.join(', ')}`,
  );
});

// ── 2. 被删符号零出现 ─────────────────────────────────────

group('被删的 6 函数 / 3 类型零出现（剥注释后全语料扫描）');

await test('src/** + scripts/** + 根 *.ts 里被删符号零出现（防 re-sync 回潮）', () => {
  const hits = findRemovedNameHits();
  assert.deepEqual(
    hits,
    [],
    `被删符号在源码里重新出现（每处都按被删半边处理，不得恢复）：\n${hits.map((h) => `  ${h.file}: ${h.name}`).join('\n')}`,
  );
});

// ── 3. 写账本半边仍在（防守卫空转）────────────────────────

group('写账本半边仍在：声明与运行时消费者（锁调用，不只锁 import）都健在');

/**
 * 写半边的运行时消费者清单：每个消费者必须在剥注释后的源码里有对 fn 的
 * **真实调用**（`\bfn\s*\(`）。import 行（`import { fn } from ...`）不含
 * 左括号、不算消费者——只删调用留 import 会被这里抓住（#179 评审 S1）。
 */
const WRITE_HALF_CONSUMERS = [
  { file: 'src/gateway/event-handlers.ts', fn: 'recordKnownUser', why: '入站记账调用' },
  { file: 'src/runtime.ts', fn: 'flushKnownUsers', why: '退出冲刷调用' },
] as const;

/** 剥注释后的代码里是否存在对 fn 的真实调用（\b 边界 + 紧随的左括号） */
function hasConsumerCall(strippedCode: string, fn: string): boolean {
  return new RegExp(`\\b${fn}\\s*\\(`).test(strippedCode);
}

/** 找出调用缺失的写半边消费者（import / 动态 import 残留不算数） */
function findMissingConsumerCalls(): Array<{ file: string; fn: string; why: string }> {
  const missing: Array<{ file: string; fn: string; why: string }> = [];
  for (const c of WRITE_HALF_CONSUMERS) {
    const stripped = stripComments(readFileSync(join(ROOT, c.file), 'utf8'));
    if (!hasConsumerCall(stripped, c.fn)) missing.push({ ...c });
  }
  return missing;
}

await test('src/features/proactive.ts 仍声明 recordKnownUser（导出）/ scheduleFlush（模块内）/ flushKnownUsers（导出）', () => {
  const code = stripComments(readFileSync(join(ROOT, 'src/features/proactive.ts'), 'utf8'));
  assert.match(code, /export\s+function\s+recordKnownUser\s*\(/, 'recordKnownUser（导出）必须仍在');
  assert.match(code, /(?<!export\s)function\s+scheduleFlush\s*\(/, 'scheduleFlush（模块内声明）必须仍在');
  assert.match(code, /export\s+function\s+flushKnownUsers\s*\(/, 'flushKnownUsers（导出）必须仍在');
});

await test('src/ 内仍有写半边运行时消费者：每个消费者的调用点都健在（import 残留不算）', () => {
  const missing = findMissingConsumerCalls();
  assert.deepEqual(
    missing,
    [],
    `写半边消费者的调用缺失（入站记账 / 退出冲刷会静默停摆）：\n${missing.map((m) => `  ${m.file}: 期望 ${m.fn}() 的${m.why}`).join('\n')}`,
  );
  // 附带断言（非主判据）：import / 动态 import 路径仍在
  const handlers = stripComments(readFileSync(join(ROOT, WRITE_HALF_CONSUMERS[0].file), 'utf8'));
  assert.match(
    handlers,
    /import\s*\{\s*recordKnownUser\s*\}\s*from\s*'\.\.\/features\/proactive\.js'/,
    'event-handlers.ts 的 recordKnownUser 入站记账 import 仍应在',
  );
  const runtime = stripComments(readFileSync(join(ROOT, WRITE_HALF_CONSUMERS[1].file), 'utf8'));
  assert.match(
    runtime,
    /await\s+import\("\.\/features\/proactive\.js"\)/,
    'runtime.ts 的退出冲刷动态 import 仍应在',
  );
});

// ── 4. 扫描器自检（反向锁）────────────────────────────────

group('扫描器自检');

await test('合成源码里出现被删名字必红', () => {
  for (const name of REMOVED_NAMES) {
    const synthetic = `import x from './y.js';\nconst a = ${name};\nexport default a;\n`;
    const re = new RegExp(`\\b${name}\\b`);
    assert.ok(re.test(stripComments(synthetic)), `自检失败：剥注释后应检出 ${name}`);
  }
  // 代码位置（非注释）里的整词出现必须可检出——模拟回潮形态
  const resurfaced = [
    `export async function sendProactive(options: unknown) { return options; }`,
    `const users = listKnownUsers({});`,
    `interface ProactiveSendResult { ok: boolean }`,
  ];
  for (const src of resurfaced) {
    const hits = REMOVED_NAMES.filter((n) => new RegExp(`\\b${n}\\b`).test(stripComments(src)));
    assert.ok(hits.length > 0, `自检失败：回潮形态应被检出：${src}`);
  }
});

await test('只在注释里出现被删名字必绿（块注释 / 整行注释均不误报）', () => {
  const inBlockComment = [
    '/**',
    ' * 历史注：sendProactive / broadcastMessage / listKnownUsers 已按 #172 移除，',
    ' * ProactiveSendResult / ListKnownUsersOptions 亦随之删除。',
    ' */',
    'export const ledger = 1;',
  ].join('\n');
  const hits1 = REMOVED_NAMES.filter((n) => new RegExp(`\\b${n}\\b`).test(stripComments(inBlockComment)));
  assert.deepEqual(hits1, [], '块注释里的被删名字不应被检出');

  const inLineComment = [
    '// 整行注释：sendProactiveMessageDirect / getKnownUsersStats 已移除',
    '// 整行注释：getKnownUser / listKnownUsers 同批删除',
    'export const ledger2 = 2;',
  ].join('\n');
  const hits2 = REMOVED_NAMES.filter((n) => new RegExp(`\\b${n}\\b`).test(stripComments(inLineComment)));
  assert.deepEqual(hits2, [], '整行注释里的被删名字不应被检出');

  // 已知口径：行尾 `//` 注释不剥（沿用 shared-module-state 的 stripComments 惯例），
  // 行尾注释里提及被删名字会被当代码检出——方向安全（宁可误红、不漏放），故
  // 注释里需要提及这些名字时一律写成整行注释或块注释。
  const inTrailingComment = 'const ledger3 = 3; // sendProactive 已移除';
  const hits3 = REMOVED_NAMES.filter((n) => new RegExp(`\\b${n}\\b`).test(stripComments(inTrailingComment)));
  assert.deepEqual(hits3, ['sendProactive'], '行尾注释按代码计（安全方向）');
});

await test('消费者判定自检：只有 import、没有调用 ⇒ 必报缺失；有调用 ⇒ 不报（#179 评审 S1）', () => {
  // 只有 import 行（无左括号）⇒ hasConsumerCall 必须判 false ⇒ 判定报「缺失」
  const importOnly = `import { recordKnownUser } from '../features/proactive.js';\nconst x = 1;\nexport { x };\n`;
  assert.equal(
    hasConsumerCall(stripComments(importOnly), 'recordKnownUser'),
    false,
    '自检失败：import 行不应被当成调用',
  );
  // 与主断言同一判定口径：importOnly 形态必须出现在 missing 里
  const fakeMissing = WRITE_HALF_CONSUMERS.filter(
    (c) => c.fn === 'recordKnownUser' && !hasConsumerCall(stripComments(importOnly), c.fn),
  );
  assert.equal(fakeMissing.length, 1, '「只有 import 没有调用」必须被判定为消费者缺失');

  // 真实调用形态 ⇒ 必须判 true（直调与属性访问两种）
  const withDirectCall = `import { recordKnownUser } from '../features/proactive.js';\nrecordKnownUser({ type: 'c2c', openid: 'o', accountId: 'a' });\n`;
  assert.equal(hasConsumerCall(stripComments(withDirectCall), 'recordKnownUser'), true, '直接调用应被检出');
  const withPropertyCall = `const m = await import("./features/proactive.js");\nawait m.flushKnownUsers();\n`;
  assert.equal(hasConsumerCall(stripComments(withPropertyCall), 'flushKnownUsers'), true, '属性访问调用应被检出');
});

// ── 收尾 ──────────────────────────────────────────────────

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.log('失败用例:');
  for (const t of failedTests) console.log(`  - ${t}`);
  process.exit(1);
}
