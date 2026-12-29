/**
 * 裸模块级状态守卫（issue #147 B2 C3 引入；#147-B2-C3 迁移全部完成后收紧——
 * todo 白名单已移除该 id，再引入该标记必红）
 *
 * 插件可能在一个进程里被加载两次（jiti / 二次加载产生**另一个模块实例**），
 * 文件顶层的 `Map` / `Set` / 可变 `let` 在两个实例里各持一份、互相看不见。
 * 已知事故（均已修，同款形态）：gateway 注册表（issue #15，主动发送报
 * `Bot "<accountId>" not running`）、幂等守卫 effectGuards（#147 B2，重复
 * 派发）、ask_user 待答 pending（#147 B2，用户作答丢失）。统一修法：
 * `sharedState`（src/utils/shared-state.ts）把状态挂到
 * `globalThis[Symbol.for('openclaw-qqbot.<key>')]`——所有模块实例同一份。
 *
 * 本文件锁定：
 * 1. 全量标记：`src/` 全部 `.ts`（排除 `*.d.ts`）每个列 0 的顶层
 *    `const|let|var … new Map|Set|WeakMap|WeakSet` 与可变 `let|var` 声明，
 *    其**原始声明行**必须带 `// shared-state:todo(<id>)` 或
 *    `// shared-state:exempt(<reason>)` 行尾标记（迁移完成的
 *    `sharedState(...)` 调用形态不要求标记）；
 * 2. todo 白名单为空——任何 `shared-state:todo(<id>)` 标记都必红
 *    （#147-B2-C3 与 #172 两批已全部迁移；确需暂缓迁移时在
 *    ALLOWED_TODO_IDS 登记编号并在 PR 说明）；`shared-state:exempt(` 的
 *    理由只允许 ALLOWED_EXEMPT_REASONS；
 * 3. 单一实现家：`Symbol.for('openclaw-qqbot…')` 与
 *    `globalThis as unknown as Record<symbol` 在 `src/` 内只允许出现在
 *    `src/utils/shared-state.ts`（其余模块一律走 `sharedState`）；
 * 4. 工具行为：同 key 同对象、`init` 只调一次、不同 key 不同对象；
 *    `?instance=2` 双模块实例仍拿到同一对象（先断言确是不同 namespace）；
 * 5. 扫描器自检（反向锁）：合成源码验证——未标记裸 `new Map` 必红、
 *    白名单内 `exempt`/`todo` 标记必绿、函数体内缩进的 `new Map` 不误报、
 *    非白名单编号（含已移除的 `#147-B2-C3`）必红、`sharedState(...)`
 *    迁移形态不误报；
 * 6. 调用扫描器（collectSharedStateKeys，取代旧单行正则）：能识别泛型含
 *    圆括号（如 `sharedState<Map<string, () => void>>`）与多行调用形态；
 *    key 字面量接受单引号 / 双引号 / 无插值模板字面量。注释剥离只覆盖
 *    整行 `//` 与块注释——行尾 `//` 注释里提及 `sharedState('x')` 会产出
 *    假 key（安全方向：只会误红、不会漏放）；import 说明符 / 函数定义
 *    形态不产出 key；
 * 7. 既有键稳定 + 登记反向锁：REQUIRED_SHARED_KEYS 登记的全部
 *    `sharedState('<key>')` 调用必须在其声明文件存在（**剥注释后**扫描——
 *    注释里提及 key 不算数，防止迁移时 key 被改掉）；`src/` 源码里出现的
 *    每个可静态识别的 `sharedState(...)` 调用 key 都必须在清单内（新增
 *    key 必须登记，改 key / 挪文件都红）；**非规范用法一律违规**——非
 *    字面量首参 / 含插值模板 key / 别名导入（`sharedState as ss`）/
 *    别名赋值 / 属性重命名等，文本扫描对「别名后的调用」无法追踪，
 *    从源头禁止（`src/utils/shared-state.ts` 本体的函数定义形态除外）。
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

/** todo 白名单为空——任何 `shared-state:todo(<id>)` 都必红。确需暂缓迁移时在本数组登记编号并在 PR 说明。 */
const ALLOWED_TODO_IDS = [] as const;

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
function scanSource(relPath: string, src: string, allowedTodoIds: readonly string[] = ALLOWED_TODO_IDS): Violation[] {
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
      if (!(allowedTodoIds as readonly string[]).includes(id)) {
        out.push({
          file: relPath,
          line: idx + 1,
          reason: `shared-state:todo 编号 "${id}" 不在 todo 白名单 [${allowedTodoIds.join(', ')}]`,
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

await test('带 exempt / todo 标记的声明必绿（todo 用合成编号验证白名单机制本身仍有效）', () => {
  assert.equal(
    scanSource('synthetic.ts', 'const okA = new Map<string, number>(); // shared-state:exempt(lazy-cache)\n').length,
    0,
    'exempt 标记应放行',
  );
  assert.equal(
    scanSource('synthetic.ts', 'const okB = new Set<string>(); // shared-state:todo(#test-only)\n', ['#test-only']).length,
    0,
    '白名单内 todo 标记应放行（自检传合成编号——生产白名单为空）',
  );
  assert.equal(
    scanSource('synthetic.ts', 'let okC = 0; // shared-state:exempt(test-hook)\n').length,
    0,
    'let + exempt 标记应放行',
  );
});

await test('生产白名单（空）：任何 todo 编号（含曾经的 #172 / 未知 #999）都必红', () => {
  for (const id of ['#172', '#999']) {
    const v = scanSource('synthetic.ts', `const bare = new Map<string, number>(); // shared-state:todo(${id})\n`);
    assert.ok(
      v.some((x) => x.reason.includes('不在 todo 白名单')),
      `生产白名单为空，todo(${id}) 必须报违规`,
    );
  }
});

await test('todo(#147-B2-C3) 收紧后必红（#147 B2 C3 已全部迁移，白名单已移除该 id）', () => {
  const v = scanSource(
    'synthetic.ts',
    'const bare = new Map<string, number>(); // shared-state:todo(#147-B2-C3)\n',
  );
  assert.ok(
    v.some((x) => x.reason.includes('不在 todo 白名单')),
    'todo(#147-B2-C3) 已从白名单移除，必须报违规',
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

// ── 6. 调用扫描器自检（取代旧单行正则）──────────────────

/**
 * 解析源码文本里每个 `sharedState` 出现位置：调用形态读出首个字符串字面量
 * 实参（即 key），其余形态 key 为 null。取代旧的单行正则 `sharedStateCallRe`
 * ——它匹配不了泛型里含圆括号的形态（如
 * `sharedState<Map<string, () => void>>('key', …)`，src/adapter/webhook.ts
 * 即此形态）。识别规则：
 * 1. 紧跟 `<` 时按尖括号深度配平跳过泛型段（`=>` 的 `>` 不计深度、
 *    字符串字面量整体跳过），再跳过空白找调用的 `(`（调用允许多行）；
 * 2. `(` 后首个实参接受 `'…'` / `"…"` / **不含插值**的 `` `…` ``——
 *    字符串值即 key；非字面量首参（变量 / 函数调用）与含 `${` 插值的
 *    模板 key 无法静态归一化，key 返回 null（由非规范用法反向锁接住）。
 */
function parseSharedStateCallAt(code: string, start: number): string | null {
  let i = start;
  const skipSpace = () => {
    while (i < code.length && /\s/.test(code[i] ?? '')) i++;
  };
  skipSpace();
  if (code[i] === '<') {
    let depth = 0;
    while (i < code.length) {
      const ch = code[i] ?? '';
      if (ch === '\'' || ch === '"' || ch === '`') {
        // 泛型内的字符串字面量（如 Record<'a', …>）整体跳过
        const quote = ch;
        i++;
        while (i < code.length && code[i] !== quote) {
          if (code[i] === '\\') i++;
          i++;
        }
        i++;
        continue;
      }
      if (ch === '=' && code[i + 1] === '>') {
        i += 2; // 箭头函数 `=>` 的 `>` 不计尖括号深度
        continue;
      }
      if (ch === '<') depth++;
      if (ch === '>') {
        depth--;
        if (depth === 0) {
          i++;
          break;
        }
      }
      i++;
    }
    skipSpace();
  }
  if (code[i] !== '(') return null; // 非调用形态（import 说明符 / 别名赋值 / …）
  i++;
  skipSpace();
  const quote = code[i] ?? '';
  if (quote !== '\'' && quote !== '"' && quote !== '`') return null; // 首参不是字符串字面量
  if (quote === '`') {
    // 模板字面量只接受无插值形态：含 ${ 或未闭合 ⇒ key 为 null
    let j = i + 1;
    while (j < code.length && code[j] !== '`') {
      if (code[j] === '\\') {
        j += 2;
        continue;
      }
      if (code[j] === '$' && code[j + 1] === '{') return null;
      j++;
    }
    if (code[j] !== '`') return null;
  }
  i++;
  let key = '';
  while (i < code.length && code[i] !== quote) {
    if (code[i] === '\\') {
      i++;
      key += code[i] ?? '';
      i++;
      continue;
    }
    key += code[i] ?? '';
    i++;
  }
  if (code[i] !== quote) return null; // 字符串未闭合
  return key;
}

/** 每个 `\bsharedState\b` 出现位置的解析结果：`key` 为 null 表示识别不了（非规范用法） */
interface SharedStateCallInfo {
  index: number;
  key: string | null;
}

function parseSharedStateCalls(code: string): SharedStateCallInfo[] {
  const out: SharedStateCallInfo[] = [];
  for (const m of code.matchAll(/\bsharedState\b/g)) {
    const index = m.index ?? 0;
    out.push({ index, key: parseSharedStateCallAt(code, index + m[0].length) });
  }
  return out;
}

/** 全部产出 key 的 `sharedState(...)` 调用（剥注释后的源码用） */
function collectSharedStateKeys(code: string): string[] {
  const keys: string[] = [];
  for (const c of parseSharedStateCalls(code)) {
    if (c.key !== null) keys.push(c.key);
  }
  return keys;
}

/** 单条非规范用法：`index` 为 `\bsharedState\b` 起始偏移，`reason` 描述形态 */
interface NonCanonicalUsage {
  index: number;
  reason: string;
}

/**
 * 找出剥注释后源码里 `sharedState` 的**非规范用法**——「白名单形态之外
 * 一律违规」，不静默跳过（否则新 key 可借未知形态逃逸登记反向锁）。
 * 按 `sharedState` 标识符后的下一个非空白字符判定：
 * - `,` / `}` ⇒ import 说明符（`{ sharedState }` / `{ sharedState, x }` /
 *   `{ x, sharedState }`）——合法；
 * - `<` / `(` ⇒ 调用形态——必须能产出字符串字面量 key，否则违规
 *   （非字面量首参 / 含插值模板 key / 认不出的泛型换行形态）；
 * - 其余 ⇒ 违规：别名导入（`sharedState as ss`）/ 别名赋值 /
 *   属性重命名 / 可选调用（`sharedState?.(`）/ 其他——文本扫描对「别名后
 *   的调用」无法追踪，从源头禁止。
 * `ssutil.sharedState('x', …)` 属性访问调用会被当调用处理并产出 key——
 * 期望行为；`src/utils/shared-state.ts` 本体的函数定义形态由对账扫描
 * 排除该文件兜住。
 */
function findNonCanonicalSharedStateUsages(code: string): NonCanonicalUsage[] {
  const out: NonCanonicalUsage[] = [];
  const keyAt = new Map<number, string | null>();
  for (const c of parseSharedStateCalls(code)) keyAt.set(c.index, c.key);
  for (const m of code.matchAll(/\bsharedState\b/g)) {
    const index = m.index ?? 0;
    let j = index + m[0].length;
    while (j < code.length && /\s/.test(code[j] ?? '')) j++;
    const next = code[j] ?? '';
    if (next === ',' || next === '}') continue;
    if (next === '<' || next === '(') {
      if (keyAt.get(index) == null) {
        out.push({
          index,
          reason: 'sharedState 调用首参不是可静态识别的字符串字面量 key（非字面量首参 / 含插值模板 key / 认不出的形态）',
        });
      }
      continue;
    }
    out.push({
      index,
      reason: `sharedState 的非规范用法（标识符后接 "${next}"：别名导入 / 别名赋值 / 属性重命名 / 可选调用 / 其他），文本扫描无法追踪，守卫禁止`,
    });
  }
  return out;
}

group('调用扫描器自检：含圆括号泛型 / 多行 / 多种引号形态 + 非规范用法');

await test('含 () => void 泛型的调用形态被识别（旧单行正则的盲区）', () => {
  const synthetic = [
    'const routeUnregisters = sharedState<Map<string, () => void>>(',
    "  'webhook.routeUnregisters',",
    '  () => new Map<string, () => void>(),',
    ');',
    '',
  ].join('\n');
  assert.deepEqual(collectSharedStateKeys(synthetic), ['webhook.routeUnregisters']);
  // 前提自检：旧单行正则（泛型段不含圆括号）对该形态命不中——这正是要修的盲区
  const legacyRe = /sharedState\s*(?:<[^()]*>)?\s*\(\s*'webhook.routeUnregisters'/;
  assert.ok(!legacyRe.test(synthetic), '旧正则应命不中含圆括号泛型的形态（盲区前提）');
});

await test('多行无泛型 / 单行带泛型 / 单行无泛型 / 数组泛型形态被识别', () => {
  assert.deepEqual(
    collectSharedStateKeys("const debouncers = sharedState(\n  'groupMerge.debouncers',\n  () => new Map(),\n);\n"),
    ['groupMerge.debouncers'],
    '多行无泛型形态必须被识别',
  );
  assert.deepEqual(
    collectSharedStateKeys(
      "const pending = sharedState<Map<string, PendingMultiQuestion>>('pendingMultiQuestions', () => new Map());\n",
    ),
    ['pendingMultiQuestions'],
    '单行带泛型形态必须被识别',
  );
  assert.deepEqual(
    collectSharedStateKeys("const gateways = sharedState('gateways', () => new Map());\n"),
    ['gateways'],
    '单行无泛型形态必须被识别',
  );
  assert.deepEqual(
    collectSharedStateKeys(
      "const targets = sharedState<Map<string, WebhookTarget[]>>(\n  'webhook.sharedTargets',\n  () => new Map(),\n);\n",
    ),
    ['webhook.sharedTargets'],
    '多行带数组泛型形态必须被识别',
  );
});

await test('import 说明符 / 非字符串首参 / 函数定义形态的 keys 与非规范用法判定', () => {
  const imports = [
    "import { sharedState } from '../utils/shared-state.js';\n",
    'import { sharedState, other } from "../utils/shared-state.js";\n',
    "import { other, sharedState } from '../utils/shared-state.js';\n",
  ];
  for (const s of imports) {
    assert.deepEqual(collectSharedStateKeys(s), [], 'import 说明符不产出 key');
    assert.deepEqual(findNonCanonicalSharedStateUsages(s), [], 'import 说明符三种写法均不报非规范用法');
  }
  const nonLiteral = 'const v = sharedState(getKey(), () => ({}));\n';
  assert.deepEqual(collectSharedStateKeys(nonLiteral), [], '非字面量首参不产出 key');
  const nonLiteralUsages = findNonCanonicalSharedStateUsages(nonLiteral);
  assert.equal(nonLiteralUsages.length, 1, '非字面量首参必须报 1 条非规范用法（不再静默跳过）');
  assert.match(nonLiteralUsages[0]?.reason ?? '', /首参不是可静态识别的字符串字面量/);
  const def = 'export function sharedState<T>(key: string, init: () => T): T {\n  return init();\n}\n';
  assert.deepEqual(
    collectSharedStateKeys(def),
    [],
    'shared-state.ts 本体的函数定义不产出 key（该文件在对账扫描中被排除）',
  );
});

await test('双引号 / 无插值模板字面量 key 被识别；含插值的模板 key 不产出', () => {
  assert.deepEqual(
    collectSharedStateKeys('const a = sharedState("zzz.dq", () => new Map());\n'),
    ['zzz.dq'],
    '双引号 key 必须被识别（src/ 现实存在非注释双引号行，仓库无 formatter 统一引号）',
  );
  assert.deepEqual(
    collectSharedStateKeys('const b = sharedState(`zzz.tpl`, () => new Map());\n'),
    ['zzz.tpl'],
    '无插值模板字面量 key 必须被识别',
  );
  assert.deepEqual(
    collectSharedStateKeys('const c = sharedState(`zzz.${name}`, () => new Map());\n'),
    [],
    '含插值的模板 key 无法静态归一化，必须不产出（由非规范用法反向锁接住）',
  );
  const interpUsages = findNonCanonicalSharedStateUsages('const c = sharedState(`zzz.${name}`, () => new Map());\n');
  assert.equal(interpUsages.length, 1, '含插值模板 key 必报非规范用法');
  assert.match(interpUsages[0]?.reason ?? '', /首参不是可静态识别的字符串字面量/);
});

await test('别名导入 / 别名赋值 / 可选调用 / 重命名导入一律报非规范用法', () => {
  const aliasImport = "import { sharedState as ss } from '../utils/shared-state.js';\n";
  const aliasImportUsages = findNonCanonicalSharedStateUsages(aliasImport);
  assert.equal(aliasImportUsages.length, 1, 'sharedState as ss 必报非规范用法');
  assert.match(aliasImportUsages[0]?.reason ?? '', /非规范用法/);
  assert.equal(
    findNonCanonicalSharedStateUsages('const ss = sharedState;\n').length,
    1,
    '别名赋值（const ss = sharedState）必报',
  );
  assert.equal(
    findNonCanonicalSharedStateUsages("const v = sharedState?.('k', () => ({}));\n").length,
    1,
    '?. 可选调用必报',
  );
  assert.equal(
    findNonCanonicalSharedStateUsages('import { sharedState: renamed } from "../utils/shared-state.js";\n').length,
    1,
    '重命名导入（sharedState: renamed）必报',
  );
});

// ── 7. 既有键稳定 + 登记反向锁 ──────────────────────────

group('既有键稳定 + 登记反向锁：sharedState key 全量登记（REQUIRED_SHARED_KEYS）');

/**
 * 全部 sharedState key 的登记清单（按文件分组）。
 * - `src/` 源码里新增 `sharedState(...)` 调用必须在此登记（下方对账反向锁，否则必红）；
 * - 改 key = 换一份新状态（双加载修复失效）、挪文件破坏按文件锁定，都必红。
 */
const REQUIRED_SHARED_KEYS: Array<[string, string]> = [
  // src/adapter
  ['src/adapter/webhook.ts', 'webhook.sharedTargets'],
  ['src/adapter/webhook.ts', 'webhook.routeUnregisters'],
  // src/ 根
  ['src/bot-instance.ts', 'botInstance.openclawVersion'],
  ['src/health-probe.ts', 'health.probes'],
  ['src/runtime.ts', 'runtime'],
  ['src/runtime.ts', 'runtime.flags'],
  // src/dispatch
  ['src/dispatch/dispatch.ts', 'dispatch.flags'],
  ['src/dispatch/dispatch.ts', 'dispatch.roomEventDegradedGroups'],
  ['src/dispatch/ingress-evidence.ts', 'ingressEvidence.flags'],
  // src/features
  ['src/features/access-notice.ts', 'accessNotice.lastSentAt'],
  ['src/features/access-notice.ts', 'accessNotice.dailyCounters'],
  ['src/features/access-notice.ts', 'accessNotice.tokenSeq'],
  ['src/features/group-mode-store.ts', 'groupModeStore.store'],
  ['src/features/history-store.ts', 'historyStore'],
  ['src/features/group-name-cache.ts', 'groupNames.entries'],
  ['src/features/directory-store.ts', 'directory.stores'],
  ['src/request-context.ts', 'requestContext.storage'],
  ['src/gateway/group-mode-migration.ts', 'groupModeMigration'],
  ['src/features/session-switching.ts', 'sessionSwitching.pending'],
  ['src/features/inbound-debounce.ts', 'inboundDebounce.debouncers'],
  ['src/features/inbound-debounce.ts', 'inboundDebounce.announced'],
  ['src/features/inbound-debounce.ts', 'inboundDebounce.activeCompletions'],
  ['src/features/c2c-abort-ledger.ts', 'c2cAbortLedger.state'],
  ['src/features/ingress-batcher.ts', 'ingressEffectGuards'],
  ['src/features/ingress-queue.ts', 'ingressQueue.handles'],
  ['src/features/ingress-queue.ts', 'ingressQueue.permanentlyUnavailableAccounts'],
  ['src/features/ingress-queue.ts', 'ingressQueue.initRetryStates'],
  ['src/features/ingress-queue.ts', 'ingressQueue.handlers'],
  ['src/features/group-abort-cancel.ts', 'groupAbortCancel.ledger'],
  ['src/features/group-abort-cancel.ts', 'groupAbortCancel.gates'],
  ['src/features/msgid-cache.ts', 'msgidCache.cache'],
  ['src/features/outbound-echo-store.ts', 'outboundEchoStore.seen'],
  ['src/features/private-recall.ts', 'privateRecall.records'],
  ['src/features/proactive-budget.ts', 'proactiveBudget.counters'],
  ['src/features/proactive.ts', 'proactiveKnownUsers.ledger'],
  ['src/features/push-authorization-store.ts', 'pushAuthorizationStore.store'],
  ['src/features/interactive-callback.ts', 'interactiveCallbacks'],
  ['src/features/question-helpers.ts', 'pendingMultiQuestions'],
  ['src/features/question-helpers.ts', 'pendingByConversation'],
  ['src/features/question-helpers.ts', 'pendingSingleQuestions'],
  ['src/features/question-helpers.ts', 'pendingSingleByConversation'],
  ['src/features/question-helpers.ts', 'pendingAskUserBySession'],
  ['src/features/quota-manager.ts', 'quotaManager.quotaCache'],
  ['src/features/ref-index-store.ts', 'refIndexStore.stores'],
  ['src/features/typing-refresh.ts', 'typingRefresh.listeners'],
  ['src/features/webhook-dispatch-tracker.ts', 'webhookDispatchTracker.nextDispatchId'],
  ['src/features/webhook-dispatch-tracker.ts', 'webhookDispatchTracker.byAccount'],
  ['src/features/webhook-dispatch-tracker.ts', 'webhookDispatchTracker.currentDispatchScope'],
  // src/middleware
  ['src/middleware/attachment.ts', 'attachment.flags'],
  ['src/middleware/inbound-guard.ts', 'inboundGuard.dedupSeen'],
  // src/outbound
  ['src/outbound/outbound-service.ts', 'gateways'],
  ['src/outbound/outbound-service.ts', 'outboundService.gatewayFallbackLogged'],
  // src/setup
  ['src/setup/login.ts', 'login.pendingSessions'],
];

await test('REQUIRED_SHARED_KEYS 全部条目在其声明文件逐一命中（剥注释后扫描，#173 评审 N1）', () => {
  const missing: string[] = [];
  for (const [rel, key] of REQUIRED_SHARED_KEYS) {
    const keys = collectSharedStateKeys(stripComments(readFileSync(join(ROOT, rel), 'utf8')));
    if (!keys.includes(key)) missing.push(`${rel} 缺少 sharedState('${key}') 调用`);
  }
  assert.equal(
    missing.length,
    0,
    `登记的共享 key 失配（改 key = 换新状态、双加载修复失效；挪文件同样破坏锁定）：\n${missing.map((s) => `  - ${s}`).join('\n')}`,
  );
});

await test('反向锁：源码里全部 sharedState 调用 key 都已登记（多出来 / 缺失分别列出）', () => {
  // shared-state.ts 本体是函数定义（`sharedState<T>(key: string, …)`），不是调用——排除
  const srcEntries = new Map<string, number>(); // `${rel}\u0000${key}` → 源码出现次数
  for (const file of collectSrcFiles()) {
    if (file === SHARED_STATE_HOME) continue;
    const rel = file.slice(ROOT.length + 1);
    for (const key of collectSharedStateKeys(stripComments(readFileSync(file, 'utf8')))) {
      const k = `${rel}\u0000${key}`;
      srcEntries.set(k, (srcEntries.get(k) ?? 0) + 1);
    }
  }
  const declaredEntries = new Map<string, number>(); // `${rel}\u0000${key}` → 登记条数
  for (const [rel, key] of REQUIRED_SHARED_KEYS) {
    const k = `${rel}\u0000${key}`;
    declaredEntries.set(k, (declaredEntries.get(k) ?? 0) + 1);
  }
  assert.equal(
    declaredEntries.size,
    REQUIRED_SHARED_KEYS.length,
    'REQUIRED_SHARED_KEYS 存在重复登记（同 [文件, key] 登记多条）——先去重再对账',
  );
  const extra: string[] = [];
  for (const [k, n] of srcEntries) {
    if (!declaredEntries.has(k)) {
      const sep = k.indexOf('\u0000');
      extra.push(`${k.slice(0, sep)} 里的 sharedState('${k.slice(sep + 1)}')（源码 ${n} 处）未登记进 REQUIRED_SHARED_KEYS`);
    }
  }
  const missing: string[] = [];
  for (const [k, n] of declaredEntries) {
    if (!srcEntries.has(k)) {
      const sep = k.indexOf('\u0000');
      missing.push(`${k.slice(0, sep)} 缺少 sharedState('${k.slice(sep + 1)}') 调用（清单登记 ${n} 条）`);
    }
  }
  assert.equal(
    extra.length + missing.length,
    0,
    `sharedState key 对账失败（新增 key 必须登记、改 key / 挪文件必红）：\n多出来的（源码有、清单无）：\n${extra.map((s) => `  - ${s}`).join('\n') || '  （无）'}\n缺失的（清单有、源码无）：\n${missing.map((s) => `  - ${s}`).join('\n') || '  （无）'}`,
  );
});

await test('反向锁：src/ 内 sharedState 非规范用法必须为 0（别名 / 非字面量 key / 认不出形态一律红）', () => {
  const bad: string[] = [];
  for (const file of collectSrcFiles()) {
    if (file === SHARED_STATE_HOME) continue;
    const rel = file.slice(ROOT.length + 1);
    const code = stripComments(readFileSync(file, 'utf8'));
    for (const u of findNonCanonicalSharedStateUsages(code)) {
      const line = code.slice(0, u.index).split('\n').length;
      bad.push(`${rel}:${line} ${u.reason}`);
    }
  }
  assert.equal(
    bad.length,
    0,
    `src/ 内发现 sharedState 非规范用法（扫描器只认白名单形态，其余一律违规——别名会让 key 逃逸登记反向锁）：\n${bad.map((s) => `  - ${s}`).join('\n')}`,
  );
});

await test('自检：清单重复登记会被 size === length 断言抓住', () => {
  const entries: Array<[string, string]> = [['a.ts', 'k'], ['a.ts', 'k'], ['b.ts', 'k2']];
  const m = new Map<string, number>();
  for (const [rel, key] of entries) {
    const k = `${rel}\u0000${key}`;
    m.set(k, (m.get(k) ?? 0) + 1);
  }
  assert.notEqual(m.size, entries.length, '重复登记使 Map.size 小于数组长度（对账用例前置断言的机制）');
  assert.equal(m.get('a.ts\u0000k'), 2, '重复条目计数正确');
});

await test('反向锁：注释含正确 key、代码含错误 key ⇒ 剥注释后必红', () => {
  const synthetic = [
    "// 机制见 sharedState('gateways')（注释里提及 key 不算数）",
    "const gateways = sharedState<Map<string, number>>('gatewaysX', () => new Map());",
    '',
  ].join('\n');
  assert.ok(
    collectSharedStateKeys(synthetic).includes('gateways'),
    '前提自检：不剥注释的旧写法在该源码上会假绿（这正是要修的盲区）',
  );
  assert.ok(
    !collectSharedStateKeys(stripComments(synthetic)).includes('gateways'),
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
