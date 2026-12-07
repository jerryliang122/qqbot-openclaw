/**
 * 群入站降级直发守卫（issue #153：PR-A 统一到单一路径，PR-B 删内存合批代码）
 *
 * 背景与决策（issue #153）：持久化入站不可用时，群消息**不再回落内存合批**
 * （PR #71 第一代方案，#107 落地持久化队列时留下的兜底），而是**直发交框架
 * 会话队列**（与 `coalesce.strategy:'framework'` 同款路径：串行、无跨发言人
 * 合批、每条消息各自成轮、溢出按框架队列策略）。`DurableGroupInboundResult`
 * 收敛为 `'handled' | 'not_applicable'` 两态。PR-A（#183）切完行为后，
 * PR-B 删除 `src/features/group-merge.ts` 内存合批路径的代码与测试、
 * 移除配置键 `coalesce.maxHoldMs`。
 *
 * 覆盖：
 * 1. **四种不可用成因各一例**（行为级）：能力缺失（runtime 无
 *    `openChannelIngressQueue`）/ 初始化抛错（SQLite busy 等）/ 退避窗口内 /
 *    `enqueue` 抛错 ⇒ `enqueueDurableGroupInbound` 全部返回 `'not_applicable'`
 *    （调用方直发），不再有 `'unavailable'` 第三态；
 * 2. **源码级反向锁（网关群分支）**：`src/gateway/event-handlers.ts` 剥注释后
 *    (a) 不出现 `enqueueGroupInboundMessage`；(b) 不 import `group-merge`；
 *    (c) 群分支只判 `'handled'`、其余一律 `dispatchNow()`；(d)
 *    `DurableGroupInboundResult` 的定义恰为两态；
 * 3. **源码级反向锁（全 src/，PR-B 扩展）**：整个 `src/` 剥注释后不得出现
 *    `enqueueGroupInboundMessage` / `flushGroupMergeQueue` /
 *    `flushAllGroupMergeQueues` / `features/group-merge`（含 `./group-merge.js`
 *    相对路径形态）；`src/features/group-merge.ts` 文件不得存在；
 * 4. **保留面仍在**：`src/features/ingress-queue.ts` 仍含退避重试（#144 的
 *    `initRetryStates`）与 stub 分类（#151 的 `isUnavailableStubError`）——
 *    防守卫空转、防误删；
 * 5. **扫描器自检**（合成源码）：含 `enqueueGroupInboundMessage(` 必红、
 *    只在注释里出现必绿；全 src/ 扫描器的各禁用形态必红、存活的
 *    `group-merge-window` 邻居引用不误报。
 *
 * 运行方式: npx tsx tests/group-ingress-degraded-dispatch.test.ts
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { MiddlewareContext, QQBotInboundMessage } from '@tencent-connect/qqbot-nodejs';
import type { PluginRuntime } from 'openclaw/plugin-sdk';
import {
  enqueueDurableGroupInbound,
  resetIngressStateForTest,
} from '../src/features/ingress-queue.js';
import { _resetAdaptersCache } from '../src/adapter/resolve.js';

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
 */
function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .split('\n')
    .filter((l) => !l.trim().startsWith('//'))
    .join('\n');
}

/** 取 `event-handlers.ts` 的群分支源码片段（c2c 分支的 else 之后） */
function sliceGroupBranch(src: string): string {
  const c2cStart = src.indexOf("if (scope === 'c2c') {");
  assert.ok(c2cStart > 0, '未找到 c2c 分支');
  const start = src.indexOf('} else {', c2cStart);
  assert.ok(start > 0, '未找到群分支起点');
  const end = src.indexOf('} catch (err) {', start);
  assert.ok(end > start, '未找到群分支终点');
  return src.slice(start, end);
}

// ── 行为级：四种不可用成因 ─────────────────────────────────

/** 收集各层级日志调用的假 logger */
function makeLog() {
  const warns: string[] = [];
  const infos: string[] = [];
  const errors: string[] = [];
  const debugs: string[] = [];
  const log = {
    info: (m: string) => { infos.push(m); },
    warn: (m: string) => { warns.push(m); },
    error: (m: string) => { errors.push(m); },
    debug: (m: string) => { debugs.push(m); },
    child: () => log,
  };
  return { log, warns, infos, errors, debugs };
}

/** 假 drain（只实现 getIngressAccount 用到的面） */
function makeFakeDrain() {
  const active = new Set<string>();
  return {
    active,
    drain: {
      recoverStaleClaims: async () => 0,
      drainOnce: async () => ({ started: 0 }),
      activeLaneKeys: () => active as ReadonlySet<string>,
      waitForIdle: async () => {},
      dispose: () => {},
    },
  };
}

/** 最小 ResolvedQQBotAccount：coalesce 全部走默认（strategy='plugin'） */
function makeAccount(accountId: string): never {
  return {
    accountId,
    enabled: true,
    appId: 'x',
    clientSecret: '',
    secretSource: 'config',
    markdownSupport: true,
    userAgentSuffix: '',
    config: {},
  } as never;
}

function makeCtx(): MiddlewareContext {
  return { message: { content: 'hi' }, state: {} } as unknown as MiddlewareContext;
}

function makeMsg(messageId: string): QQBotInboundMessage {
  return {
    kind: 'group',
    messageId,
    content: 'hi',
    senderId: 'u-153',
    timestamp: '2026-07-21T10:00:00+08:00',
    replyTarget: { scope: 'group', targetId: 'g-153' },
  } as unknown as QQBotInboundMessage;
}

async function driveEnqueue(params: {
  runtime: PluginRuntime;
  accountId: string;
  messageId: string;
  log?: ReturnType<typeof makeLog>['log'];
}): Promise<'handled' | 'not_applicable'> {
  _resetAdaptersCache();
  return enqueueDurableGroupInbound({
    ctx: makeCtx(),
    msg: makeMsg(params.messageId),
    account: makeAccount(params.accountId),
    runtime: params.runtime,
    log: params.log as never,
  });
}

/**
 * #183 评审补强：群分支的 else 直发块必须是「裸的」`await dispatchNow();`——
 * 剥注释后 `{` 与 `await` 之间、调用与闭合 `}` 之间不得出现任何其它语句
 * （特别是不得出现 `if` / `return` / `throw` / 日志调用）。
 *
 * 为什么：`await dispatchNow()` 恰好一处的**计数断言可被绕过**——把调用包进
 * `if (false) {…}`、或改成「只打日志不派发」再加一句日志，计数与位置断言
 * 仍可能全绿（评审变异 D / D' 实测漏网）。本判定与
 * `tests/ingress-boundary.test.ts` 共用同一正则口径，两处守卫不漂移。
 *
 * ⚠️ 形态锁**有意保守**：`else { await dispatchNow(); return; }`、无花括号的
 * `else await dispatchNow();` 都会被误拒——改 else 块须同步更新两处守卫
 * （本文件与 `tests/ingress-boundary.test.ts` 同口径）。
 */
const BARE_ELSE_DIRECT_DISPATCH_RE = /else\s*\{\s*await\s+dispatchNow\(\)\s*;?\s*\}/;

function groupElseBlockIsBareDirectDispatch(src: string): boolean {
  return BARE_ELSE_DIRECT_DISPATCH_RE.test(stripComments(src));
}

group('四种不可用成因 ⇒ not_applicable（直发交框架队列，#153）');

await test('能力缺失（runtime 无 openChannelIngressQueue）⇒ not_applicable', async () => {
  resetIngressStateForTest();
  const { log, warns } = makeLog();
  const bare = { version: '2026.10.5' } as unknown as PluginRuntime;
  const outcome = await driveEnqueue({ runtime: bare, accountId: 'acc-153-nocap', messageId: 'm-153-a', log });
  assert.equal(outcome, 'not_applicable', '能力缺失必须返回 not_applicable（直发），不得回落内存合批');
  assert.ok(warns.some((m) => /永久/.test(m)), '能力缺失保留一次性 WARN（#151 分类不动）');
});

await test('初始化抛错（SQLite busy 形态）⇒ not_applicable', async () => {
  resetIngressStateForTest();
  const { log, warns } = makeLog();
  const fake = makeFakeDrain();
  let openCalls = 0;
  const runtime = {
    version: '2026.10.5',
    state: {
      openChannelIngressQueue: () => {
        openCalls += 1;
        throw new Error('SQLITE_BUSY: database is locked');
      },
      openChannelIngressDrain: () => fake.drain as never,
    },
  } as unknown as PluginRuntime;
  const outcome = await driveEnqueue({ runtime, accountId: 'acc-153-init', messageId: 'm-153-b', log });
  assert.equal(outcome, 'not_applicable', '初始化失败必须返回 not_applicable（直发），不得回落内存合批');
  assert.equal(openCalls, 1, '本次消息应探测过一次（返回 null 来自初始化失败，非退避短路）');
  assert.ok(warns.some((m) => /可重试/.test(m)), '瞬时失败保留可重试 WARN（#144 退避不动）');
});

await test('退避窗口内 ⇒ not_applicable（不重复探测，落一行 debug）', async () => {
  resetIngressStateForTest();
  const { log, warns, debugs } = makeLog();
  const fake = makeFakeDrain();
  let openCalls = 0;
  const runtime = {
    version: '2026.10.5',
    state: {
      openChannelIngressQueue: () => {
        openCalls += 1;
        throw new Error('SQLITE_BUSY: database is locked');
      },
      openChannelIngressDrain: () => fake.drain as never,
    },
  } as unknown as PluginRuntime;
  // 第一条：探测并失败（记入退避状态，1s 后才允许再探测）
  const first = await driveEnqueue({ runtime, accountId: 'acc-153-backoff', messageId: 'm-153-c1', log });
  assert.equal(first, 'not_applicable');
  // 第二条（退避窗口内）：短路返回，不探测
  const warnsBefore = warns.length;
  const second = await driveEnqueue({ runtime, accountId: 'acc-153-backoff', messageId: 'm-153-c2', log });
  assert.equal(second, 'not_applicable', '退避窗口内必须返回 not_applicable（直发）');
  assert.equal(openCalls, 1, '退避窗口内不得重复探测（否则热循环）');
  assert.equal(warns.length, warnsBefore, '退避窗口内不得升级为 WARN（保持每次探测一条）');
  assert.ok(
    debugs.some((m) => /退避中/.test(m) && /直发交框架队列/.test(m)),
    '退避窗口内每条消息落一行 debug（可观测，不刷屏）',
  );
});

await test('队列对象的 enqueue 抛错 ⇒ not_applicable', async () => {
  resetIngressStateForTest();
  const { log, errors } = makeLog();
  const fake = makeFakeDrain();
  const throwingQueue = {
    enqueue: async () => { throw new Error('disk on fire'); },
    listPending: async () => [],
    claimNext: async () => null,
    claim: async () => null,
    complete: async () => true,
    release: async () => true,
    fail: async () => true,
    recoverStaleClaims: async () => 0,
    prune: async () => 0,
  };
  const runtime = {
    version: '2026.10.5',
    state: {
      openChannelIngressQueue: () => throwingQueue as never,
      openChannelIngressDrain: () => fake.drain as never,
    },
  } as unknown as PluginRuntime;
  const outcome = await driveEnqueue({ runtime, accountId: 'acc-153-enqueue', messageId: 'm-153-d', log });
  assert.equal(outcome, 'not_applicable', '入队失败必须返回 not_applicable（直发，宁可失去耐久性不可丢消息）');
  assert.ok(errors.length >= 1, '入队失败保留 error 日志留痕');
});

// ── 源码级反向锁 ───────────────────────────────────────────

group('源码级反向锁（网关群分支 + 结果类型两态）');

await test('event-handlers.ts 剥注释后不出现 enqueueGroupInboundMessage、不 import group-merge', () => {
  const src = stripComments(readSrc('src/gateway/event-handlers.ts'));
  assert.ok(
    !src.includes('enqueueGroupInboundMessage'),
    '不得再引用内存合批入口 enqueueGroupInboundMessage（#153）',
  );
  assert.ok(
    !/from\s+['"].*group-merge['"]/.test(src),
    '不得 import group-merge（内存合批路径已从网关摘除，#153）',
  );
});

await test("群分支只判 'handled'，其余一律 dispatchNow()", () => {
  const groupBranch = sliceGroupBranch(stripComments(readSrc('src/gateway/event-handlers.ts')));
  assert.ok(groupBranch.includes("outcome === 'handled'"), '必须存在 outcome === handled 分支');
  assert.ok(!groupBranch.includes("'unavailable'"), '不得再按 unavailable 分流（#153）');
  const dispatchNowCalls = groupBranch.match(/await dispatchNow\(\)/g) ?? [];
  assert.equal(dispatchNowCalls.length, 1, '群路径直发点必须恰好一处（非 handled 统一直发）');
  const handledIdx = groupBranch.indexOf("outcome === 'handled'");
  const dispatchIdx = groupBranch.indexOf('await dispatchNow()');
  assert.ok(dispatchIdx > handledIdx, '直发点必须位于 handled 判定之后（else 分支）');
  const handledSegment = groupBranch.slice(handledIdx, dispatchIdx);
  assert.ok(!/dispatchNow/.test(handledSegment), 'handled 分支不得直发（只由 drain 派发）');
  // #183 评审补强：else 直发块必须是裸的 await dispatchNow()（剥注释后）——
  // 防「只打日志不派发」或「包进永假条件」绕过计数断言（变异 D / D'）
  assert.ok(
    groupElseBlockIsBareDirectDispatch(groupBranch),
    'else 直发块必须只含 await dispatchNow()（除注释与空白外不得有其它语句）：\n' + groupBranch,
  );
});

await test("DurableGroupInboundResult 的定义恰为 'handled' | 'not_applicable'（两态）", () => {
  const src = stripComments(readSrc('src/features/ingress-queue.ts'));
  assert.ok(
    src.includes("export type DurableGroupInboundResult = 'handled' | 'not_applicable';"),
    '结果类型必须收敛为两态（#153）',
  );
  assert.ok(!src.includes("'unavailable'"), 'ingress-queue.ts 不得再出现 unavailable 结果态（#153）');
});

// ── 源码级反向锁（全 src/，PR-B 扩展） ────────────────────

/**
 * 全 `src/` 的内存合批残留扫描器（PR-B）：剥注释后不得出现内存合批入口名
 * 与 `group-merge` 模块引用。`group-merge` 的匹配用负向字符类排除存活的
 * 邻居模块 `group-merge-window`——token 后必须是引号或 `.js`/`.ts` 后缀。
 */
const MERGE_IDENTIFIERS = ['enqueueGroupInboundMessage', 'flushGroupMergeQueue', 'flushAllGroupMergeQueues'];
const MERGE_MODULE_REFERENCE_RES: Array<[RegExp, string]> = [
  [/group-merge(?![\w-])['"]/, 'group-merge 相对路径引用（不带扩展名）'],
  [/group-merge\.(?:js|ts)['"]/, 'group-merge 相对路径引用（带扩展名）'],
  [/features\/group-merge\.ts/, 'features/group-merge.ts 文件引用'],
];

function memoryMergeResidueIn(src: string): string[] {
  const stripped = stripComments(src);
  const hits: string[] = [];
  for (const id of MERGE_IDENTIFIERS) {
    if (stripped.includes(id)) hits.push(id);
  }
  for (const [re, label] of MERGE_MODULE_REFERENCE_RES) {
    if (re.test(stripped)) hits.push(label);
  }
  return hits;
}

/** 递归收集 src/ 下全部 .ts 文件（相对 repo 根的 POSIX 路径） */
function listSrcTsFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith('.ts')) {
        out.push(full);
      }
    }
  };
  walk(join(ROOT, 'src'));
  return out.map((p) => p.slice(ROOT.length + 1));
}

group('源码级反向锁（全 src/，#153 PR-B：内存合批代码不得回潮）');

await test('全 src/ 剥注释后无内存合批入口与 group-merge 模块引用；group-merge.ts 文件不存在', () => {
  assert.ok(
    !existsSync(join(ROOT, 'src', 'features', 'group-merge.ts')),
    'src/features/group-merge.ts 不得存在（#153 PR-B 已删除）',
  );
  const residues: string[] = [];
  for (const rel of listSrcTsFiles()) {
    const found = memoryMergeResidueIn(readSrc(rel));
    for (const hit of found) residues.push(`${rel}: ${hit}`);
  }
  assert.deepEqual(
    residues,
    [],
    `内存合批残留引用（#153 PR-B 后必须为零）：\n${residues.map((r) => `  - ${r}`).join('\n')}`,
  );
});

await test('扫描器自检（合成源码）：各禁用形态必红、存活的 group-merge-window 邻居不误报', () => {
  const bad = [
    "import { x } from './group-merge.js';",
    "import { y } from '../features/group-merge.js';",
    "const m = await import('./group-merge.js');",
    "const n = require('../features/group-merge.js');",
    "const h = await import('./features/group-merge.js');",
    'await enqueueGroupInboundMessage(ctx, msg, account, runtime);',
    'await flushGroupMergeQueue(accountId, groupOpenid);',
    'await flushAllGroupMergeQueues();',
    // 运行时文案里的同形文本（字符串字面量不被剥注释）同样算残留指针
    "const stale = '见 features/group-merge.ts 的 flushGroupMergeQueue';",
  ];
  for (const snippet of bad) {
    assert.ok(
      memoryMergeResidueIn(snippet).length > 0,
      `违规形态必须被全 src/ 扫描器命中：${snippet}`,
    );
  }
  const clean = [
    "import { resolveGroupMergeWindowMs } from './group-merge-window.js';",
    "import { buildIngressParticipants } from './group-inbound-shared.js';",
    '// 历史：内存合批曾由 enqueueGroupInboundMessage 驱动（#153 已删除）',
    '/* 历史注释：flushAllGroupMergeQueues 已随内存合批路径删除 */',
    "const lane = 'qqbot:acc:group:g1';",
  ];
  for (const snippet of clean) {
    assert.deepEqual(
      memoryMergeResidueIn(snippet),
      [],
      `合规形态不得误报（注释里的历史文本 / group-merge-window 邻居 / 字符串字面量）：${snippet}`,
    );
  }
});

// ── 保留面（防误删 / 防守卫空转） ──────────────────────────

group('保留面仍在（#144 退避重试 + #151 stub 分类）');

await test('ingress-queue.ts 仍含退避重试（initRetryStates）与 stub 分类（isUnavailableStubError）', () => {
  const src = stripComments(readSrc('src/features/ingress-queue.ts'));
  assert.ok(src.includes('initRetryStates'), '#144 的指数退避重试不得被 #153 顺手删掉');
  assert.match(
    src,
    /retryState\s*&&\s*Date\.now\(\)\s*<\s*retryState\.nextAttemptAt/,
    '退避窗口的短路判定（nextAttemptAt 之前不探测）不得被删——删掉即每条消息热循环（#144）',
  );
  assert.ok(src.includes('isUnavailableStubError'), '#151 的 unavailable stub 分类不得被删');
});

// ── 扫描器自检（合成源码） ─────────────────────────────────

group('扫描器自检（合成源码）');

/** 与上方源码级断言同一判定：剥注释后不得出现内存合批入口名 */
function memoryMergeReferenceLeaked(src: string): boolean {
  return stripComments(src).includes('enqueueGroupInboundMessage');
}

await test('合成源码含 enqueueGroupInboundMessage( 调用必红', () => {
  const bad = [
    "import { enqueueGroupInboundMessage } from '../features/group-merge.js';",
    'const handled = await enqueueGroupInboundMessage(ctx, msg, account, runtime, hlog);',
  ].join('\n');
  assert.ok(memoryMergeReferenceLeaked(bad), '真实调用形态必须被反向锁命中');
});

await test('合成源码只在注释里出现 enqueueGroupInboundMessage 必绿', () => {
  const ok = [
    '/* 历史注释：此处曾调用 enqueueGroupInboundMessage（#153 已移除） */',
    'const outcome = await enqueueDurableGroupInbound({ ctx, msg, account, runtime });',
    '// enqueueGroupInboundMessage 不再被引用',
    "if (outcome === 'handled') { /* drain 派发 */ } else { await dispatchNow(); }",
  ].join('\n');
  assert.ok(!memoryMergeReferenceLeaked(ok), '注释里的同形文本不得误报');
});

await test('合成源码 else 块内 dispatchNow 被包进永假条件（if (false)）必红（变异 D\'）', () => {
  // else 块里夹了 if (false) { … } ⇒ { 与 await 之间出现其它语句 ⇒ 判定必须不通过
  const bad = [
    "if (outcome === 'handled') {",
    '} else {',
    '  if (false) {',
    '    await dispatchNow();',
    '  }',
    '}',
  ].join('\n');
  assert.ok(!groupElseBlockIsBareDirectDispatch(bad), '永假条件包裹必须被裸 else 判定命中');
});

await test('合成源码 else 块只打日志不派发必红（变异 D）', () => {
  const bad = [
    "if (outcome === 'handled') {",
    '} else {',
    "  hlog.debug('[group] degraded: skip dispatch');",
    '}',
  ].join('\n');
  assert.ok(!groupElseBlockIsBareDirectDispatch(bad), '「只打日志不派发」必须被裸 else 判定命中');
});

await test('合成源码 else 块为注释 + await dispatchNow() 必绿', () => {
  const ok = [
    "if (outcome === 'handled') {",
    '  // 已持久化，后续由 drain 派发',
    '} else {',
    "  // not_applicable（非群消息 / strategy:'framework'）或持久化不可用",
    '  // ⇒ 直发交框架会话队列',
    '  await dispatchNow();',
    '}',
  ].join('\n');
  assert.ok(groupElseBlockIsBareDirectDispatch(ok), '注释 + 裸调用必须通过（剥注释后恰为 await dispatchNow()）');
});

resetIngressStateForTest();

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.log('失败用例:');
  for (const t of failedTests) console.log(`  - ${t}`);
  process.exit(1);
}
