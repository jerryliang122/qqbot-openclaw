/**
 * 日志脱敏源码级 lint 守卫（issue #131）
 *
 * 红线（根 AGENTS.md § Security）：INFO 及以上日志不得落完整 openid /
 * sessionKey——openid 走 `shortId()`、sessionKey 走 `sessionKeyDigest()`、
 * `qqbot:c2c:<openid>` 类复合目标走 `shortTarget()`（唯一事实源
 * `src/utils/redaction.ts`）。
 *
 * 逐个改站点会漏（本 issue 的 13+12 处正是系统性漏改的结果），故加源码级
 * 形态守卫：扫描我方管辖文件里 `info(`/`warn(`/`error(` 调用的模板字符串
 * 插值，裸插值 openid 语境标识符即红；显式包裹
 * `shortId(...)` / `sessionKeyDigest(...)` / `shortTarget(...)` 的白名单
 * 形态放行。扫描面是本分支管辖的 6 个文件——proactive.ts 归其他 worker，
 * 不在此列（避免跨分支误报）；群内存合批 group-merge.ts 曾同因跨分支
 * 不扫描，该文件已随 #153 PR-B 删除，其 durable 侧等价脱敏守卫在
 * `tests/ingress-queue.test.ts` 的「日志脱敏」组。
 *
 * 守卫有效性：下方「扫描器自检」组用合成违规片段验证其**能红**，
 * 不能只看它绿。
 *
 * 运行方式: npx tsx tests/log-redaction-lint.test.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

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

// ── 被测工具 ──

const { shortId, sessionKeyDigest, shortTarget } = await import('../src/utils/redaction.js');

// ── 扫描器 ──

/** openid / sessionKey 语境的裸插值标识符（词边界，`group_openid` 等下划线字段不误报） */
const BANNED_RE =
  /\b(senderId|groupOpenid|sessionKey|targetId|groupId|openid|qualifiedTarget|peerId|operatorId|stableId)\b/i;

/** 放行的白名单包裹形态（事实源 redaction.ts 的三个工具） */
const WRAPPER_NAMES = ['shortId', 'sessionKeyDigest', 'shortTarget'];

export type LogRedactionViolation = { label: string; line: number; snippet: string };

/** 边界解析的栈帧：调用实参区 / 字符串 / 模板字面量 / 模板插值 ${...} */
type ScanFrame =
  | { kind: 'call'; depth: number }
  | { kind: 'string'; quote: string }
  | { kind: 'template' }
  | { kind: 'interp'; depth: number; start: number };

/**
 * 从 openIdx（指向调用左括号）向后走，返回配对右括号下标；未闭合返回 -1。
 *
 * PR #154 review 意见 5：此前是跨整段源码的朴素括号计数——模板字面量
 * **字面文本**里的 `(`/`)` 也被算进调用深度，字面 `)` 会把调用切片提前
 * 截断、丢掉其后的违规插值。改为按语法边界走栈：字符串、模板字面量、
 * 模板插值各自成帧，帧内括号不影响调用深度配对。
 */
function findCallEnd(source: string, openIdx: number): number {
  const stack: ScanFrame[] = [{ kind: 'call', depth: 0 }];
  for (let i = openIdx; i < source.length; i++) {
    const ch = source[i];
    const frame = stack[stack.length - 1]!;
    if (frame.kind === 'call') {
      if (ch === '(') frame.depth++;
      else if (ch === ')') {
        frame.depth--;
        if (frame.depth === 0) return i;
      } else if (ch === '\'' || ch === '"') stack.push({ kind: 'string', quote: ch });
      else if (ch === '`') stack.push({ kind: 'template' });
    } else if (frame.kind === 'string') {
      if (ch === '\\') i++;
      else if (ch === frame.quote) stack.pop();
    } else if (frame.kind === 'template') {
      if (ch === '\\') i++;
      else if (ch === '`') stack.pop();
      else if (ch === '$' && source[i + 1] === '{') {
        i++;
        stack.push({ kind: 'interp', depth: 0, start: i + 1 });
      }
    } else {
      // interp 帧：只有 {} 配对决定插值边界；字符串/嵌套模板照常入栈
      if (ch === '{') frame.depth++;
      else if (ch === '}') {
        if (frame.depth === 0) stack.pop();
        else frame.depth--;
      } else if (ch === '\'' || ch === '"') stack.push({ kind: 'string', quote: ch });
      else if (ch === '`') stack.push({ kind: 'template' });
    }
  }
  return -1;
}

/**
 * 收集 [from, to) 内全部模板插值的**完整**内容（含嵌套模板里的插值）。
 * 与旧版 `\$\{([^}]*)\}` 正则不同：内容里的 `}`（嵌套对象、字符串字面量）
 * 不会截断提取。
 */
function collectInterpolations(source: string, from: number, to: number): string[] {
  const out: string[] = [];
  const stack: ScanFrame[] = [];
  for (let i = from; i < to; i++) {
    const ch = source[i];
    const frame = stack[stack.length - 1];
    if (!frame) {
      if (ch === '\'' || ch === '"') stack.push({ kind: 'string', quote: ch });
      else if (ch === '`') stack.push({ kind: 'template' });
    } else if (frame.kind === 'string') {
      if (ch === '\\') i++;
      else if (ch === frame.quote) stack.pop();
    } else if (frame.kind === 'template') {
      if (ch === '\\') i++;
      else if (ch === '`') stack.pop();
      else if (ch === '$' && source[i + 1] === '{') {
        i++;
        stack.push({ kind: 'interp', depth: 0, start: i + 1 });
      }
    } else {
      if (ch === '{') frame.depth++;
      else if (ch === '}') {
        if (frame.depth === 0) {
          out.push(source.slice(frame.start, i));
          stack.pop();
        } else frame.depth--;
      } else if (ch === '\'' || ch === '"') stack.push({ kind: 'string', quote: ch });
      else if (ch === '`') stack.push({ kind: 'template' });
    }
  }
  return out;
}

/**
 * 扫描一段源码：定位 `info(`/`warn(`/`error(` 开、模板字符串为首参的调用，
 * 按语法边界取调用切片（见 findCallEnd）并逐个插值检查——剥离白名单包裹后
 * 若仍含裸标识符即违规。
 */
export function scanLogRedaction(label: string, source: string): LogRedactionViolation[] {
  const violations: LogRedactionViolation[] = [];
  // 覆盖 `.info(` / `.info?.(` / `.warn?.(` 等直接与可选链两种形态
  const callRe = /\b(?:info|warn|error)(?:\?\.)?\s*\(/g;
  for (const m of source.matchAll(callRe)) {
    // 只审「调用后紧跟模板字面量」的形态（本仓日志站点统一如此；
    // 前瞻窗口覆盖换行缩进的多行调用）
    const openIdx = m.index + m[0].length - 1;
    if (!/^\s*`/.test(source.slice(openIdx + 1, openIdx + 80))) continue;

    const end = findCallEnd(source, openIdx);
    if (end < 0) continue; // 调用未闭合（截断的源码片段），无从扫描
    const line = source.slice(0, m.index).split('\n').length;

    for (const inner0 of collectInterpolations(source, openIdx + 1, end)) {
      let inner = inner0;
      // 剥离白名单包裹（括号配对，支持嵌套实参如 shortId((x as any).y)）
      let stripped = true;
      while (stripped) {
        stripped = false;
        for (const name of WRAPPER_NAMES) {
          const wrapRe = new RegExp(`\\b${name}\\s*\\(`);
          const wm = wrapRe.exec(inner);
          if (!wm) continue;
          const start = wm.index + wm[0].length - 1;
          let d = 0;
          for (let i = start; i < inner.length; i++) {
            if (inner[i] === '(') d++;
            else if (inner[i] === ')') {
              d--;
              if (d === 0) {
                inner = inner.slice(0, wm.index) + inner.slice(i + 1);
                stripped = true;
                break;
              }
            }
          }
          if (stripped) break;
        }
      }
      if (BANNED_RE.test(inner)) {
        violations.push({ label, line, snippet: `\${${inner0}}` });
      }
    }
  }
  return violations;
}

// ── redaction 工具单元（修复依赖的行为）──

group('redaction.ts 工具单元');

await test('shortId：前 8 字符 + 省略号，空值 → ?', () => {
  assert.equal(shortId('abcdefghijklmnopqrstuvwxyz'), 'abcdefgh…');
  assert.equal(shortId('short'), 'short');
  assert.equal(shortId(undefined), '?');
  assert.equal(shortId(null), '?');
  assert.equal(shortId(''), '?');
});

await test('sessionKeyDigest：sha256 前 8 位，不可逆', () => {
  const digest = sessionKeyDigest('agent:main:qqbot:c2c:abcdefghijklmnopqrstuvwxyz');
  assert.match(digest, /^[0-9a-f]{8}$/);
  assert.ok(!digest.includes('qqbot'));
  assert.equal(sessionKeyDigest(undefined), '?');
});

await test('shortTarget：保留 scope 段、只截短 id 段', () => {
  assert.equal(shortTarget('qqbot:c2c:abcdefghijklmnopqrstuvwxyz'), 'qqbot:c2c:abcdefgh…');
  assert.equal(shortTarget('qqbot:group:abcdefghijklmnopqrstuvwxyz'), 'qqbot:group:abcdefgh…');
  assert.equal(shortTarget('QQBOT:C2C:abcdefghijklmnopqrstuvwxyz'), 'qqbot:c2c:abcdefgh…');
});

await test('shortTarget：非复合串退化为 shortId，空值 → ?', () => {
  assert.equal(shortTarget('plainopenid123'), shortId('plainopenid123'));
  assert.equal(shortTarget(undefined), '?');
  assert.equal(shortTarget(''), '?');
});

// ── 扫描器自检（守卫有效性：必须能红）──

group('扫描器自检');

await test('裸插值 openid 语境标识符 → 违规（守卫能红）', () => {
  const bad = [
    'log.info(`blocked from ${ctx.message.senderId}`);',
    'dlog?.info(`turn abandoned sessionKey=${route.sessionKey}`);',
    'this.log?.warn?.(`flush failed target=${targetId}`);',
    'ctx.log.info?.(`dropped sender=${(ctx.message as any).senderId}`);',
  ];
  for (const snippet of bad) {
    const found = scanLogRedaction('synthetic', snippet);
    assert.equal(found.length, 1, `必须命中违规：${snippet}`);
  }
  // 双标识符片段：两个插值都必须命中
  const double = scanLogRedaction(
    'synthetic',
    'log.warn(`[room-event] group=${envelope.groupId} sender=${envelope.senderId}`);',
  );
  assert.equal(double.length, 2, '同模板内两个裸插值必须都命中');
});

await test('白名单包裹形态放行，非标识符插值不误报', () => {
  const good = [
    'log.info(`blocked from ${shortId(ctx.message.senderId)}`);',
    'dlog?.info(`turn abandoned sessionKey=${sessionKeyDigest(route.sessionKey)}`);',
    'this.log?.warn?.(`flush failed target=${shortTarget(targetId)}`);',
    'ctx.log.info?.(`dropped sender=${shortId((ctx.message as any).senderId)} group=${shortId((ctx.message as any).groupOpenid)}`);',
    'log.warn(`send failed (attempt ${attempt}/2): ${String(result.error)}`);',
    'log.info(`delivered chars=${text.length} to ${shortTarget(qualifiedTarget)}`);',
    'log.debug(`raw sessionKey=${sessionKey}`); // debug 级不受红线约束，也不在扫描面',
  ];
  for (const snippet of good) {
    const found = scanLogRedaction('synthetic', snippet);
    assert.deepEqual(found, [], `不得误报：${snippet}`);
  }
});

await test('warn / error 同样纳入，debug 调用不扫描', () => {
  assert.equal(scanLogRedaction('s', 'log.debug(`x=${senderId}`);').length, 0);
  assert.equal(scanLogRedaction('s', 'log.warn(`x=${senderId}`);').length, 1);
  assert.equal(scanLogRedaction('s', 'log.error(`x=${senderId}`);').length, 1);
});

await test('模板字面量内的字面 ) 不截断调用切片（字面 ) + 后随裸插值必须命中）', () => {
  // 回归 PR #154 review 意见 5：字面文本里的未配对 `)` 曾被当成调用右括号，
  // 切片提前截断、其后的裸插值漏报。此处合成该形态，断言扫描器必须红。
  const bad = [
    'log.info(`done) all ${senderId}`);',
    'dlog?.warn(`queue) drained sessionKey=${route.sessionKey}`);',
    'this.log?.error?.(`flush) failed target=${targetId}`);',
  ];
  for (const snippet of bad) {
    const found = scanLogRedaction('synthetic', snippet);
    assert.equal(found.length, 1, `字面 ) 后的裸插值必须命中：${snippet}`);
  }
  // 字面括号不得把合法站点误报：平衡的说明性括号 + 包裹/非标识符插值
  const good = [
    'log.info(`done) all ${shortId(senderId)}`);',
    'log.warn(`(attempt ${attempt}/2) failed: ${String(result.error)}`);',
  ];
  for (const snippet of good) {
    const found = scanLogRedaction('synthetic', snippet);
    assert.deepEqual(found, [], `字面括号不得误报：${snippet}`);
  }
});

// ── 管辖文件全量扫描 ──

group('管辖文件扫描（本分支修复面）');

const OWNED_FILES = [
  'src/dispatch/dispatch.ts',
  'src/dispatch/reply-delivery.ts',
  'src/dispatch/ingress-evidence.ts',
  'src/middleware/access-control.ts',
  'src/gateway/event-handlers.ts',
  'src/gateway/middleware-setup.ts',
  'src/outbound/debounce.ts',
  'src/outbound/media-forward.ts',
];

await test('INFO+ 日志插值不得裸传 openid / sessionKey 语境标识符', () => {
  const all: LogRedactionViolation[] = [];
  for (const rel of OWNED_FILES) {
    const url = new URL(`../${rel}`, import.meta.url);
    const source = readFileSync(url, 'utf8');
    all.push(...scanLogRedaction(rel, source));
  }
  assert.deepEqual(
    all,
    [],
    `发现裸标识符日志站点（须走 shortId / sessionKeyDigest / shortTarget）：\n`
      + all.map((v) => `  - ${v.label}:${v.line}  ${v.snippet}`).join('\n'),
  );
});

// ── 结果 ──

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.log('失败用例:');
  for (const t of failedTests) console.log(`  - ${t}`);
  process.exit(1);
}
