/**
 * 裸模块级状态守卫（issue #147 B2 C3）
 *
 * 插件可能在一个进程里被加载两次（jiti / 二次加载产生**另一个模块实例**），
 * 文件顶层的 `Map` / `Set` / 可变 `let` 在两个实例里各持一份、互相看不见。
 * 已知事故（均已修，同款形态）：gateway 注册表（issue #15，主动发送报
 * `Bot "<accountId>" not running`）、幂等守卫 effectGuards（#147 B2，重复
 * 派发）、ask_user 待答 pending（#147 B2，用户作答丢失）。统一修法：
 * `sharedState`（src/utils/shared-state.ts）把状态挂到
 * `globalThis[Symbol.for('openclaw-qqbot.<key>')]`——所有模块实例同一份。
 *
 * 本文件锁定（issue #147 B2 C3 验收标准）：
 * 1. 全量标记：`src/` 全部 `.ts`（排除 `*.d.ts`）每个列 0 的顶层
 *    `const|let|var … new Map|Set|WeakMap|WeakSet` 与可变 `let|var` 声明，
 *    其**原始声明行**必须带 `// shared-state:todo(<id>)` 或
 *    `// shared-state:exempt(<reason>)` 行尾标记（迁移完成的
 *    `sharedState(...)` 调用形态不要求标记）；
 * 2. 双白名单：`shared-state:todo(` 的编号只允许 ALLOWED_TODO_IDS、
 *    `shared-state:exempt(` 的理由只允许 ALLOWED_EXEMPT_REASONS（后续收紧
 *    时只改测试顶部这两处数组）；
 * 3. 单一实现家：`Symbol.for('openclaw-qqbot…')` 与
 *    `globalThis as unknown as Record<symbol` 在 `src/` 内只允许出现在
 *    `src/utils/shared-state.ts`（其余模块一律走 `sharedState`）；
 * 4. 工具行为：同 key 同对象、`init` 只调一次、不同 key 不同对象；
 *    `?instance=2` 双模块实例仍拿到同一对象（先断言确是不同 namespace）；
 * 5. 扫描器自检（反向锁）：合成源码验证——未标记裸 `new Map` 必红、
 *    `exempt`/`todo` 标记必绿、函数体内缩进的 `new Map` 不误报、
 *    非白名单编号必红、`sharedState(...)` 迁移形态不误报；
 * 6. 既有键稳定：6 处已迁桥的 `sharedState('<key>'` 调用必须存在
 *    （**剥注释后**扫描——注释里提及 key 不算数，防止迁移时 key 被改掉）。
 *
 * 运行方式: npx tsx tests/shared-module-state.test.ts
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SHARED_STATE_HOME = join(ROOT, 'src/utils/shared-state.ts');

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

// ── 规则 2：todo 编号白名单（收紧时只改这一处）──────────

const ALLOWED_TODO_IDS = ['#147-B2-C3', '#172'] as const;

/** exempt 理由白名单（#173 评审 S1）：`exempt(<reason>)` 的 reason 必须取约定关键词 */
const ALLOWED_EXEMPT_REASONS = ['constant', 'lazy-cache', 'test-hook', 'read-only-cache'] as const;

// ── 扫描器 ────────────────────────────────────────────────

/** 列 0 顶层 `const|let|var NAME = new Map|Set|WeakMap|WeakSet`（含类型注解；`sharedState(...)` 调用形态不匹配） */
const DECL_CONSTRUCTOR_RE = /^(?:export\s+)?(?:const|let|var)\s+\w+.*?=\s*new\s+(?:Map|Set|WeakMap|WeakSet)\b/;
/** 列 0 顶层可变 `let|var NAME` 声明（含 export） */
const DECL_LET_RE = /^(?:export\s+)?(?:let|var)\s+\w+/;
/** 行尾标记（也允许出现在声明行已有的尾注释之后） */
const MARKER_RE = /shared-state:(?:todo|exempt)\(/;
const TODO_ID_RE = /shared-state:todo\(([^)]+)\)/g;
const EXEMPT_REASON_RE = /shared-state:exempt\(([^)]*)\)/g;

interface Violation {
  file: string;
  line: number;
  reason: string;
}

/**
 * 剥注释但**保留行数**：块注释逐字替换为空白、整行 `//` 注释替换为空行。
 * 与既有守卫的 stripComments 不同——本守卫要对「原始声明行」查标记，
 * 必须能按索引映射回原始行，不能 filter 掉行。
 */
function stripCommentsKeepLines(src: string): string[] {
  const noBlock = src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
  return noBlock.split('\n').map((l) => (l.trim().startsWith('//') ? '' : l));
}

/** 剥注释后的纯代码文本（块注释留白、整行 `//` 注释置空），供「只认真实代码」的断言用 */
function stripComments(src: string): string {
  return stripCommentsKeepLines(src).join('\n');
}

/** 扫描单文件源码：缺标记的裸顶层可变声明 + 非白名单 todo 编号 / exempt 理由。 */
function scanSource(relPath: string, src: string): Violation[] {
  const rawLines = src.split('\n');
  const codeLines = stripCommentsKeepLines(src);
  const out: Violation[] = [];
  for (let i = 0; i < codeLines.length; i++) {
    const code = codeLines[i] ?? '';
    const isCtorDecl = DECL_CONSTRUCTOR_RE.test(code);
    const isLetDecl = DECL_LET_RE.test(code);
    if (!isCtorDecl && !isLetDecl) continue;
    const raw = rawLines[i] ?? '';
    if (!MARKER_RE.test(raw)) {
      out.push({
        file: relPath,
        line: i + 1,
        reason: `裸顶层${isCtorDecl ? ' new Map|new Set' : ' 可变 let'}声明缺少 shared-state:todo/exempt 行尾标记`,
      });
    }
  }
  // 双白名单：扫剥注释后的行（整行注释被置空 ⇒ 文档里提及标记语法的
  // 行不算；行尾标记是尾注释、保留在 code 行里 ⇒ 真实标记仍可检出）
  codeLines.forEach((code, idx) => {
    for (const m of code.matchAll(TODO_ID_RE)) {
      const id = m[1] ?? '';
      if (!(ALLOWED_TODO_IDS as readonly string[]).includes(id)) {
        out.push({
          file: relPath,
          line: idx + 1,
          reason: `shared-state:todo 编号 "${id}" 不在 todo 白名单 [${ALLOWED_TODO_IDS.join(', ')}]`,
        });
      }
    }
    for (const m of code.matchAll(EXEMPT_REASON_RE)) {
      const reason = m[1] ?? '';
      if (!(ALLOWED_EXEMPT_REASONS as readonly string[]).includes(reason)) {
        out.push({
          file: relPath,
          line: idx + 1,
          reason: `shared-state:exempt 理由 "${reason}" 不在 exempt 白名单 [${ALLOWED_EXEMPT_REASONS.join(', ')}]`,
        });
      }
    }
  });
  return out;
}

/** 守卫语料：`src/` 递归全部 `.ts`（排除 `*.d.ts`），与 manifest-config-schema 同款遍历。 */
function collectSrcFiles(): string[] {
  const files: string[] = [];
  for (const rel of readdirSync(join(ROOT, 'src'), { recursive: true })) {
    if (typeof rel !== 'string') continue;
    if (!rel.endsWith('.ts') || rel.endsWith('.d.ts')) continue;
    files.push(join(ROOT, 'src', rel));
  }
  return files.sort();
}

// ── 1. 全量标记 ──────────────────────────────────────────

group('全量标记：src/ 顶层裸可变状态声明必须带 shared-state 标记');

await test('每个列 0 的顶层 new Map|new Set / 可变 let 声明的原始行都带 todo/exempt 标记', () => {
  const violations: Violation[] = [];
  for (const file of collectSrcFiles()) {
    const rel = file.slice(ROOT.length + 1);
    violations.push(...scanSource(rel, readFileSync(file, 'utf8')));
  }
  const missing = violations.filter((v) => !v.reason.includes('白名单'));
  assert.equal(
    missing.length,
    0,
    `发现 ${missing.length} 处未标记的裸顶层可变状态声明：\n${missing.map((v) => `  ${v.file}:${v.line} ${v.reason}`).join('\n')}`,
  );
});

// ── 2. 双白名单（todo 编号 / exempt 理由）────────────────

await test('全部 shared-state:todo 编号都在白名单内', () => {
  const violations: Violation[] = [];
  for (const file of collectSrcFiles()) {
    const rel = file.slice(ROOT.length + 1);
    violations.push(...scanSource(rel, readFileSync(file, 'utf8')));
  }
  const bad = violations.filter((v) => v.reason.includes('不在 todo 白名单'));
  assert.equal(
    bad.length,
    0,
    `发现越权 todo 编号（收紧白名单请改本测试顶部 ALLOWED_TODO_IDS）：\n${bad.map((v) => `  ${v.file}:${v.line} ${v.reason}`).join('\n')}`,
  );
});

await test('全部 shared-state:exempt 理由都在白名单内（#173 评审 S1）', () => {
  const violations: Violation[] = [];
  for (const file of collectSrcFiles()) {
    const rel = file.slice(ROOT.length + 1);
    violations.push(...scanSource(rel, readFileSync(file, 'utf8')));
  }
  const bad = violations.filter((v) => v.reason.includes('不在 exempt 白名单'));
  assert.equal(
    bad.length,
    0,
    `发现越权 exempt 理由（收紧请改本测试顶部 ALLOWED_EXEMPT_REASONS）：\n${bad.map((v) => `  ${v.file}:${v.line} ${v.reason}`).join('\n')}`,
  );
});

// ── 3. 单一实现家 ────────────────────────────────────────

const SYMBOL_FOR_QQBOT_RE = /Symbol\.for\(\s*['"`]openclaw-qqbot\./;
const GLOBALTHIS_CAST_RE = /globalThis as unknown as Record<symbol/;

group('单一实现家：Symbol.for / globalThis cast 只允许在 src/utils/shared-state.ts');

await test('src/ 内 Symbol.for(\'openclaw-qqbot…\') 与 globalThis cast 只出现在 shared-state.ts', () => {
  const violations: string[] = [];
  for (const file of collectSrcFiles()) {
    if (file === SHARED_STATE_HOME) continue;
    const src = readFileSync(file, 'utf8');
    const rel = file.slice(ROOT.length + 1);
    if (SYMBOL_FOR_QQBOT_RE.test(src)) violations.push(`${rel}: 直接写 Symbol.for('openclaw-qqbot…')——必须改走 sharedState()`);
    if (GLOBALTHIS_CAST_RE.test(src)) violations.push(`${rel}: 直接写 globalThis cast 桥——必须改走 sharedState()`);
  }
  assert.equal(violations.length, 0, violations.join('\n'));
});

await test('shared-state.ts 本体确实承载两处机制（防守卫空转）', () => {
  const src = readFileSync(SHARED_STATE_HOME, 'utf8');
  assert.match(src, SYMBOL_FOR_QQBOT_RE, 'shared-state.ts 必须包含 Symbol.for(\'openclaw-qqbot…\') 实现');
  assert.match(src, GLOBALTHIS_CAST_RE, 'shared-state.ts 必须包含 globalThis cast 实现');
});

// ── 4. 工具行为（含双模块实例）──────────────────────────

group('工具行为：sharedState 同 key 同对象、init 只调一次、双实例共享');

const sharedStateMod = await import('../src/utils/shared-state.ts');
const cleanupKeys = ['guard-selftest-a', 'guard-selftest-b'];
const cleanGlobal = () => {
  const store = globalThis as unknown as Record<symbol, unknown>;
  for (const k of cleanupKeys) delete store[Symbol.for(`openclaw-qqbot.${k}`)];
};
// 预先清掉同名键，保证本文件重复运行时 init 计数断言仍然成立
cleanGlobal();

try {
  await test('同一 key 返回同一对象，init 只调一次；不同 key 不同对象', () => {
    let initCalls = 0;
    const a1 = sharedStateMod.sharedState('guard-selftest-a', () => {
      initCalls++;
      return { v: 1 };
    });
    assert.equal(initCalls, 1, '首次调用应执行 init');
    const a2 = sharedStateMod.sharedState('guard-selftest-a', () => {
      initCalls++;
      return { v: 2 };
    });
    assert.strictEqual(a2, a1, '同一 key 必须返回第一次创建的对象');
    assert.equal(initCalls, 1, '同一 key 的 init 只允许调用一次');
    const b = sharedStateMod.sharedState('guard-selftest-b', () => ({ v: 3 }));
    assert.notEqual(b, a1, '不同 key 必须是不同对象');
  });

  const modB = (await import('../src/utils/shared-state.ts?instance=2')) as typeof sharedStateMod;

  await test('前提自检：?instance=2 得到不同 namespace / 不同函数引用', () => {
    assert.notEqual(modB, sharedStateMod, '?instance=2 必须产生第二个模块实例，否则双实例检查无意义');
    assert.notEqual(
      modB.sharedState,
      sharedStateMod.sharedState,
      '两个实例的 sharedState 函数引用必须不同（确是两个模块实例）',
    );
  });

  await test('双实例：实例 B 对同一 key 拿到实例 A 创建的同一对象（init 不再执行）', () => {
    const a1 = sharedStateMod.sharedState('guard-selftest-a', () => ({ v: 1 }));
    const aFromB = modB.sharedState('guard-selftest-a', () => {
      throw new Error('双实例下同 key 的 init 不得再次执行');
    });
    assert.strictEqual(aFromB, a1, '两个模块实例必须拿到同一个共享对象');
  });
} finally {
  cleanGlobal();
}

// ── 5. 扫描器自检（反向锁，合成源码）────────────────────

group('扫描器自检：合成源码反向锁');

await test('未标记的裸 new Map 必红', () => {
  const v = scanSource('synthetic.ts', 'const bare = new Map<string, number>();\n');
  assert.equal(v.length, 1, `裸 new Map 应产生 1 条违规，实际 ${v.length}`);
  assert.match('const bare = new Map<string, number>();', DECL_CONSTRUCTOR_RE, '主正则必须命中裸形态（防反向锁失真）');
});

await test('带 exempt / todo 标记的声明必绿', () => {
  assert.equal(
    scanSource('synthetic.ts', 'const okA = new Map<string, number>(); // shared-state:exempt(lazy-cache)\n').length,
    0,
    'exempt 标记应放行',
  );
  assert.equal(
    scanSource('synthetic.ts', 'const okB = new Set<string>(); // shared-state:todo(#147-B2-C3)\n').length,
    0,
    '白名单内 todo 标记应放行',
  );
  assert.equal(
    scanSource('synthetic.ts', 'let okC = 0; // shared-state:exempt(test-hook)\n').length,
    0,
    'let + exempt 标记应放行',
  );
});

await test('函数体内缩进的 new Map 不被误报', () => {
  const src = ['function f() {', '  const local = new Map<string, number>();', '  return local;', '}', ''].join('\n');
  assert.equal(scanSource('synthetic.ts', src).length, 0, '非列 0 的局部 new Map 不属于顶层状态，不应标记');
});

await test('可变 let 声明缺标记必红', () => {
  const v = scanSource('synthetic.ts', 'let bareLet = 0;\n');
  assert.equal(v.length, 1, `裸 let 应产生 1 条违规，实际 ${v.length}`);
  assert.match('let bareLet = 0;', DECL_LET_RE, 'let 主正则必须命中裸形态');
});

await test('sharedState(...) 迁移形态不被误报', () => {
  assert.equal(
    scanSource('synthetic.ts', "const migrated = sharedState('k', () => new Map<string, number>());\n").length,
    0,
    'sharedState 调用内的 new Map 是迁移产物本身，不应再要求标记',
  );
});

await test('非白名单 todo 编号（todo(#999)）必红', () => {
  const v = scanSource(
    'synthetic.ts',
    'const ok = new Map<string, number>(); // shared-state:todo(#999)\n',
  );
  assert.ok(
    v.some((x) => x.reason.includes('不在 todo 白名单')),
    'todo(#999) 不在白名单，必须报违规',
  );
});

await test('var 声明与 WeakMap/WeakSet 也在扫描面内（#173 评审盲区）', () => {
  assert.equal(scanSource('synthetic.ts', 'var bareVar = new Map<string, number>();\n').length, 1, 'var + new Map 必红');
  assert.equal(scanSource('synthetic.ts', 'const wm = new WeakMap<object, number>();\n').length, 1, '裸 WeakMap 必红');
  assert.equal(
    scanSource('synthetic.ts', 'const ws = new WeakSet<string>(); // shared-state:exempt(constant)\n').length,
    0,
    'WeakSet + 合法标记必绿',
  );
  assert.match('var x = new Map();', DECL_CONSTRUCTOR_RE, 'var 形态必须被主正则命中（防反向锁失真）');
});

await test('exempt 理由白名单：空 reason / 未知 reason 必红、合法 reason 必绿（#173 评审 S1）', () => {
  const empty = scanSource('synthetic.ts', 'const a = new Map<string, number>(); // shared-state:exempt()\n');
  assert.ok(empty.some((v) => v.reason.includes('不在 exempt 白名单')), '空 reason 必红');
  const blah = scanSource('synthetic.ts', 'const b = new Map<string, number>(); // shared-state:exempt(blah)\n');
  assert.ok(blah.some((v) => v.reason.includes('不在 exempt 白名单')), 'exempt(blah) 必红');
  assert.equal(
    scanSource('synthetic.ts', 'const c = new Map<string, number>(); // shared-state:exempt(constant)\n').length,
    0,
    'exempt(constant) 必绿',
  );
});

// ── 6. 既有键稳定 ────────────────────────────────────────

group('既有键稳定：6 处已迁桥的 sharedState key 不得改动');

const REQUIRED_SHARED_KEYS: Array<[string, string]> = [
  ['src/outbound/outbound-service.ts', 'gateways'],
  ['src/features/ingress-batcher.ts', 'ingressEffectGuards'],
  ['src/features/question-helpers.ts', 'pendingMultiQuestions'],
  ['src/features/question-helpers.ts', 'pendingByConversation'],
  ['src/features/question-helpers.ts', 'pendingSingleQuestions'],
  ['src/features/question-helpers.ts', 'pendingSingleByConversation'],
];

/** 匹配 `sharedState('key'` 与 `sharedState<T…>('key'` 两种调用形态（泛型参数内不含圆括号） */
function sharedStateCallRe(key: string): RegExp {
  return new RegExp(`sharedState\\s*(?:<[^()]*>)?\\s*\\(\\s*'${key}'`);
}

await test('6 个既有 Symbol key 的 sharedState 调用逐一存在（剥注释后扫描，#173 评审 N1）', () => {
  const missing: string[] = [];
  for (const [rel, key] of REQUIRED_SHARED_KEYS) {
    const code = stripComments(readFileSync(join(ROOT, rel), 'utf8'));
    if (!sharedStateCallRe(key).test(code)) missing.push(`${rel} 缺少 sharedState('${key}') 调用`);
  }
  assert.equal(missing.length, 0, `既有共享键被改动（改 key = 换新状态，双加载修复失效）：\n${missing.join('\n')}`);
});

await test('反向锁：注释含正确 key、代码含错误 key ⇒ 剥注释后必红', () => {
  const synthetic = [
    "// 机制见 sharedState('gateways')（注释里提及 key 不算数）",
    "const gateways = sharedState<Map<string, number>>('gatewaysX', () => new Map());",
    '',
  ].join('\n');
  assert.ok(
    sharedStateCallRe('gateways').test(synthetic),
    '前提自检：不剥注释的旧写法在该源码上会假绿（这正是要修的盲区）',
  );
  assert.ok(
    !sharedStateCallRe('gateways').test(stripComments(synthetic)),
    '剥注释后必须命不中错误 key ⇒ key 稳定断言必红',
  );
});

// ── 汇总 ─────────────────────────────────────────────────

console.log(`\n${passed} passed, ${failed} failed`);
if (failedTests.length > 0) {
  console.error('Failed tests:');
  for (const t of failedTests) console.error(`  - ${t}`);
  process.exit(1);
}
