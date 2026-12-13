/**
 * deliver 结算规则表基线（PR-3 阶段 0）
 *
 * 背景：`src/dispatch/dispatch.ts` 的 `resolveDeliveryResult` 是**纯函数**，
 * 但它不是导出符号——阶段 0 禁止改任何生产代码，因此本文件用
 * 「**从生产源码里抽出该函数体 → 用 typescript 转译 → 在沙箱里执行**」的
 * 方式拿到**真实实现**（不是复刻），逐条钉住六条结算规则。
 *
 * 为什么要这么绕：结算规则是框架侧账本的输入（deliver 返回值决定 core
 * 记 delivered / not_visible / intentional suppression），规则一改就可能
 * 悄悄把「已送达」记成「未送达」或反之。阶段 2 会动结算语义，届时本文件
 * 应当变红——这正是它存在的意义。
 *
 * 规则表（dispatch.ts 的 `resolveDeliveryResult`，按序判定、先命中先返回）：
 *   1. 有观测到的同步发送成功 ⇒ { messageIds, receipt, content?, visibleReplySent: true }
 *   2. 同文本去重跳过（dedupSkipped）⇒ undefined（内容已可见，维持 delivered）
 *   3. 只有并入防抖窗口的后续文本（enqueued 且无任何观测结果）⇒ undefined
 *   4. 有不可观测的委托发送（流式控制器承接等）⇒ undefined
 *   5. 无并入、观测到的同步发送全部失败且无委托 ⇒ { visibleReplySent: false }
 *   6. 无任何发送 ⇒ { visibleReplySent: false, suppression: { reason: 'no_visible_result' } }
 *
 * 运行方式: npx tsx tests/delivery-settlement-rules.test.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { createMessageReceiptFromOutboundResults } from 'openclaw/plugin-sdk/channel-outbound';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

let passed = 0;
let failed = 0;
const failedTests: string[] = [];

async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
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

function group(title: string): void {
  console.log(`\n=== ${title} ===`);
}

// ── 从生产源码抽出 resolveDeliveryResult 并在沙箱里执行 ──

/**
 * 从 dispatch.ts 源码里抽出 `resolveDeliveryResult` 的函数体文本。
 *
 * 用花括号配平找函数结尾（不是靠正则猜）——函数体里有嵌套对象字面量与
 * 模板串，正则切不准。
 */
function extractFunction(src: string, name: string): string {
  const marker = `function ${name}(`;
  const start = src.indexOf(marker);
  assert.ok(start >= 0, `dispatch.ts 里找不到 ${name}`);
  const braceStart = src.indexOf('{', start);
  assert.ok(braceStart > 0, `找不到 ${name} 的函数体起点`);
  let depth = 0;
  let inString: string | null = null;
  let inTemplate = false;
  for (let i = braceStart; i < src.length; i++) {
    const ch = src[i]!;
    if (inString) {
      if (ch === '\\') { i++; continue; }
      if (ch === inString) inString = null;
      continue;
    }
    if (inTemplate) {
      if (ch === '\\') { i++; continue; }
      if (ch === '`') inTemplate = false;
      continue;
    }
    if (ch === '"' || ch === "'") { inString = ch; continue; }
    if (ch === '`') { inTemplate = true; continue; }
    if (ch === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`${name} 的函数体括号未配平`);
}

type ResolveDeliveryResult = (
  results: readonly any[],
  deliveredBodyTexts: readonly string[],
  cardSends: number,
  mediaSends: number,
  enqueued: boolean,
  unobserved: boolean,
  dedupSkipped: boolean,
) => any;

/** 编译并执行生产源码里的真实实现（依赖注入：receipt 构造器用真 SDK 实现） */
function loadResolveDeliveryResult(): ResolveDeliveryResult {
  const src = readFileSync(join(ROOT, 'src/dispatch/dispatch.ts'), 'utf8');
  const code = extractFunction(src, 'resolveDeliveryResult');
  const js = ts.transpileModule(code, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.None,
      removeComments: false,
    },
  }).outputText;
  const factory = new Function(
    'createMessageReceiptFromOutboundResults',
    `${js}\nreturn resolveDeliveryResult;`,
  ) as (receipt: unknown) => ResolveDeliveryResult;
  return factory(createMessageReceiptFromOutboundResults);
}

const resolveDeliveryResult = loadResolveDeliveryResult();

// ── 便捷构造 ──

const okText = (messageId: string) => ({ messageId });
const failResult = (error: string) => ({ error });

group('规则 1：有观测到的同步发送成功 ⇒ { messageIds, receipt, content?, visibleReplySent: true }');

await test('规则 1：成功发送 ⇒ visibleReplySent=true + messageIds + receipt + content', () => {
  const r = resolveDeliveryResult(
    [okText('m-1'), failResult('boom')],
    ['hello'],
    0,
    0,
    false,
    false,
    false,
  );
  assert.equal(r.visibleReplySent, true);
  assert.deepEqual(r.messageIds, ['m-1'], 'messageIds 只收成功的发送');
  assert.equal(r.content, 'hello', 'content = 最后一条成功发出的正文');
  assert.ok(r.receipt, 'receipt 必须在场');
  assert.deepEqual(r.receipt.platformMessageIds, ['m-1']);
  assert.equal(r.suppression, undefined, '成功不得带 suppression');
});

await test('规则 1：多次成功 ⇒ messageIds 去重且保持顺序', () => {
  const r = resolveDeliveryResult(
    [okText('m-1'), okText('m-1'), okText('m-2')],
    ['a'],
    0,
    0,
    false,
    false,
    false,
  );
  assert.deepEqual(r.messageIds, ['m-1', 'm-2'], '重复 id 去重');
  assert.deepEqual(r.receipt.platformMessageIds, ['m-1', 'm-2']);
});

await test('规则 1：无正文文本但有卡 ⇒ content 缺席、receipt kind 归 card', () => {
  const r = resolveDeliveryResult([okText('card-1')], [], 1, 0, false, false, false);
  assert.equal(r.visibleReplySent, true);
  assert.equal(r.content, undefined, '没有正文文本 ⇒ 不带 content');
  assert.equal(r.receipt.parts?.[0]?.kind, 'card', '只有问题卡 ⇒ receipt part kind=card');
});

await test('规则 1：只有媒体成功 ⇒ receipt kind 归 media', () => {
  const r = resolveDeliveryResult([okText('media-1')], [], 0, 1, false, false, false);
  assert.equal(r.receipt.parts?.[0]?.kind, 'media');
  assert.equal(r.content, undefined);
});

await test('规则 1：只剩辅助提示（媒体全败 + 回告成功）⇒ receipt kind 归 text', () => {
  const r = resolveDeliveryResult([failResult('media down'), okText('notice-1')], [], 0, 0, false, false, false);
  assert.equal(r.visibleReplySent, true, '失败提示也是用户可见内容');
  assert.deepEqual(r.messageIds, ['notice-1']);
  assert.equal(r.receipt.parts?.[0]?.kind, 'text', '只剩辅助提示 ⇒ kind=text');
});

group('规则 2：同文本去重跳过 ⇒ undefined（内容已可见，维持 delivered）');

await test('规则 2：dedupSkipped 且无成功发送 ⇒ undefined', () => {
  const r = resolveDeliveryResult([], [], 0, 0, false, false, true);
  assert.equal(r, undefined, '去重跳过 ⇒ 不回传对象（框架维持 delivered 记法）');
});

await test('规则 2：dedupSkipped 但存在成功发送 ⇒ 规则 1 先命中（顺序判定）', () => {
  const r = resolveDeliveryResult([okText('m-1')], ['x'], 0, 0, false, false, true);
  assert.ok(r && typeof r === 'object', '规则 1 先命中');
  assert.equal(r.visibleReplySent, true);
});

group('规则 3：只有并入防抖窗口的后续文本（enqueued 且无任何观测结果）⇒ undefined');

await test('规则 3：enqueued 且 results 为空 ⇒ undefined', () => {
  const r = resolveDeliveryResult([], [], 0, 0, true, false, false);
  assert.equal(r, undefined, '真发送在窗口到期，此刻结果未知');
});

await test('规则 3：enqueued 且有观测结果 ⇒ 走规则 1（有结果就不算「只有并入」）', () => {
  const r = resolveDeliveryResult([okText('m-1')], ['x'], 0, 0, true, false, false);
  assert.equal(r.visibleReplySent, true);
});

group('规则 4：有不可观测的委托发送 ⇒ undefined（不能断言「不可见」）');

await test('规则 4：unobserved ⇒ undefined', () => {
  const r = resolveDeliveryResult([], [], 0, 0, false, true, false);
  assert.equal(r, undefined, '委托发送的内容用户可能已看到 ⇒ 不能判不可见');
});

await test('规则 4：unobserved + 全部失败 ⇒ 仍是 undefined（规则 4 先于规则 5）', () => {
  const r = resolveDeliveryResult([failResult('x')], [], 0, 0, false, true, false);
  assert.equal(r, undefined, '有委托发送时不得回传 visibleReplySent=false');
});

group('规则 5：无并入、观测到的同步发送全部失败且无委托 ⇒ { visibleReplySent: false }');

await test('规则 5：全部失败 ⇒ visibleReplySent=false 且不带 suppression', () => {
  const r = resolveDeliveryResult([failResult('a'), failResult('b')], [], 0, 0, false, false, false);
  assert.deepEqual(r, { visibleReplySent: false }, '发送失败 ≠ 有意不发 ⇒ 不带 suppression');
});

group('规则 6：无任何发送 ⇒ { visibleReplySent: false, suppression: no_visible_result }');

await test('规则 6：无任何发送 ⇒ 有意不发（suppression）', () => {
  const r = resolveDeliveryResult([], [], 0, 0, false, false, false);
  assert.deepEqual(
    r,
    { visibleReplySent: false, suppression: { reason: 'no_visible_result' } },
    '空 payload / turn 取消 / tool 纯文本摘要跳过都是有「意不发」',
  );
});

group('规则之间的优先级（先命中先返回）');

await test('规则 2/3/4 互斥时按 2 → 3 → 4 顺序判定', () => {
  // dedupSkipped + enqueued + unobserved ⇒ 规则 2 先命中（都是 undefined，
  // 但要保证不是规则 5/6 的分支）
  const r = resolveDeliveryResult([], [], 0, 0, true, true, true);
  assert.equal(r, undefined);
});

await test('规则 3 与 5 的分界：enqueued 且 results 非空 ⇒ 走规则 5', () => {
  const r = resolveDeliveryResult([failResult('x')], [], 0, 0, true, false, false);
  assert.deepEqual(r, { visibleReplySent: false }, '有观测结果（哪怕失败）⇒ 不是「只有并入」');
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.error(`\n失败用例：\n${failedTests.map((t) => `  - ${t}`).join('\n')}`);
  process.exit(1);
}
