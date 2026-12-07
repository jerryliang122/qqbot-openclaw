/**
 * Durable 群路径 · 本地到达戳捕获守卫（issue #159）
 *
 * 群聊入站的两条路径共用「本地到达戳」排序权威（`src/features/arrival-stamp.ts`）：
 * - c2c 防抖（`inbound-debounce.ts`）：链前 `captureLocalArrivalMs(ctx)`（issue #156）；
 * - 群 durable 持久化路径（`ingress-queue.ts` 的 `enqueueDurableGroupInbound`）：
 *   此前漏传 `receivedAtMs` ⇒ `buildIngressPayload` 回落 `Date.now()`，取到
 *   **中间件链末尾**的时刻——带大附件的早到消息（附件下载单次 `timeoutMs:
 *   120_000`）可能比后到的纯文本消息更晚到链尾，被排到后面（#159）。
 *   （第三个历史消费方——群内存合批 `group-merge.ts`——已按 #153 PR-B 删除。）
 *
 * 本文件锁定：
 * 1. 源码级：`ingress-queue.ts` 静态 import `arrival-stamp.js`，且
 *    `enqueueDurableGroupInbound` 把 `captureLocalArrivalMs(ctx)` 作为
 *    `receivedAtMs` 传给 `buildIngressPayload`（任何 await 之前）；文件内
 *    不得出现 `receivedAtMs: Date.now()` 之类的链尾打戳。
 * 2. 行为级：带 `receivedAt` 的假 ctx 走 `enqueueDurableGroupInbound` ⇒
 *    入队载荷的 `receivedAtMs === ctx.receivedAt`（而非 `Date.now()`）。
 * 3. 参数透传：`buildIngressPayload` 的 `receivedAtMs` 是**必填**参数
 *    （缺省回落已删除），显式值原样落载荷；源码里不得再出现 `?? Date.now()`
 *    回落或链尾打戳。
 * 4. 反向锁：`arrival-stamp.ts` 仍是零依赖（只 SDK 类型 import）。其中
 *    「require( 相对路径」形态无法用「改源码跑测试」验证——ESM 下变异会让
 *    测试文件炸在模块加载期（require is not defined）、走不到断言；改由
 *    合成字符串自检锁定该正则的有效性（正则常量与真实锁共用同一份）。
 *
 * 运行方式: npx tsx tests/durable-arrival-capture.test.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { MiddlewareContext, QQBotInboundMessage } from '@tencent-connect/qqbot-nodejs';
import type { PluginRuntime } from 'openclaw/plugin-sdk';
import {
  buildIngressQueueId,
  enqueueDurableGroupInbound,
  resetIngressStateForTest,
} from '../src/features/ingress-queue.js';
import { buildIngressPayload, INGRESS_PAYLOAD_VERSION, type QQBotIngressPayload } from '../src/features/ingress-payload.js';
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

// ── 源码级守卫 ──────────────────────────────────────────────

group('源码级守卫：durable 路径共用链前捕获');

await test('ingress-queue.ts 静态 import arrival-stamp.js（captureLocalArrivalMs）', () => {
  // 锚定行首 + 剥离注释：被注释掉的同一行 import 不能让本用例假绿
  const src = stripComments(readSrc('src/features/ingress-queue.ts'));
  assert.match(
    src,
    /^import\s*\{\s*captureLocalArrivalMs\s*\}\s*from\s*'\.\/arrival-stamp\.js'\s*;\s*$/m,
    '必须静态 import arrival-stamp.js（与 c2c 防抖同源共用，禁止各写一份）',
  );
});

await test('enqueueDurableGroupInbound 把 captureLocalArrivalMs(ctx) 作为 receivedAtMs 传给 buildIngressPayload（任何 await 之前）', () => {
  const src = readSrc('src/features/ingress-queue.ts');
  const start = src.indexOf('export async function enqueueDurableGroupInbound');
  assert.ok(start > 0, '未找到 enqueueDurableGroupInbound');
  const rest = src.slice(start);
  // 函数签名参数类型以 `}): Promise<...> {` 收尾，不能用 \n} 定界——
  // 用下一个顶层声明（/** 注释或 export）作边界
  const boundaries = [rest.indexOf('\n/**'), rest.indexOf('\nexport ')].filter((n) => n > 0);
  const end = Math.min(...boundaries);
  assert.ok(end > 0, '未找到函数体边界');
  const body = rest.slice(0, end);
  // 只在剥离注释后的纯代码上找 await / capture（注释里可能出现「任何 await 之前」等字样）
  const codeOnly = stripComments(body);
  const captureIdx = codeOnly.indexOf('receivedAtMs: captureLocalArrivalMs(ctx)');
  assert.ok(captureIdx >= 0, '必须把 captureLocalArrivalMs(ctx) 作为 receivedAtMs 传给 buildIngressPayload');
  assert.ok(codeOnly.includes('buildIngressPayload({'), 'capture 必须落在 buildIngressPayload 调用处');
  // /\bawait\b/ 同时抓住 `await fn()` 与 `await(` 形态；"waiting" 等词不命中（词边界）
  const firstAwait = codeOnly.search(/\bawait\b/);
  assert.ok(
    firstAwait === -1 || captureIdx < firstAwait,
    '捕获必须发生在任何 await 之前（否则并发入队按恢复顺序打戳）',
  );
});

await test('ingress-queue.ts 不得出现链尾打戳（receivedAtMs: Date.now()）', () => {
  const src = stripComments(readSrc('src/features/ingress-queue.ts'));
  assert.doesNotMatch(src, /receivedAtMs\s*:\s*Date\.now\(\)/, '链尾打戳会把到达序拖后（#159 的缺陷形态）');
});

await test('buildIngressPayload 的 receivedAtMs 必填：不得缺省回落、不得链尾打戳', () => {
  // 剥离注释：注释掉的回落行不能让本用例假绿
  const src = stripComments(readSrc('src/features/ingress-payload.ts'));
  // 参数必须保持必填——一旦改回可选，「漏传 ⇒ 静默取链尾时刻」的缺陷形态就回来了
  assert.doesNotMatch(
    src,
    /receivedAtMs\s*\?\s*:/,
    'receivedAtMs 不得改回可选参数（可选 + 漏传 = 排序键变 undefined/链尾时刻）',
  );
  assert.match(src, /receivedAtMs\s*:\s*number/, 'receivedAtMs 必须保持必填的 number 参数');
  assert.doesNotMatch(
    src,
    /\?\?\s*Date\.now\(\)/,
    '不得重新引入 ?? Date.now() 缺省回落（唯一生产调用方已链前捕获，回落无生产路径、是死代码）',
  );
  assert.doesNotMatch(
    src,
    /receivedAtMs\s*:\s*Date\.now\(\)/,
    '不得以 receivedAtMs: Date.now() 形态在载荷构造处链尾打戳',
  );
});

/**
 * 反向锁正则（常量化：下方源码级断言与合成字符串自检**共用同一份**，
 * 避免自检测的正则与真实锁用的正则漂移成两份实现）。
 */
const ARRIVAL_STAMP_RELATIVE_IMPORT_RE = /from\s*['"]\.{1,2}\//;
const ARRIVAL_STAMP_RELATIVE_REQUIRE_RE = /\brequire\s*\(\s*['"]\.{1,2}\//;
// 动态 import() 形态：不含 `from`、该行也不以 `import` 开头 ⇒ 上面两条都漏网
const ARRIVAL_STAMP_RELATIVE_DYNAMIC_IMPORT_RE = /\bimport\s*\(\s*['"]\.{1,2}\//;

group('反向锁：arrival-stamp.ts 零依赖（只 SDK 类型 import）');

await test('arrival-stamp.ts 只允许 SDK type-only import、无相对路径 import / require', () => {
  const src = stripComments(readSrc('src/features/arrival-stamp.ts'));
  // 按行匹配（不能用全文正则；stripComments 已剥块注释）
  const imports = src.split('\n').filter((l) => /^import\b/.test(l.trim()));
  assert.ok(imports.length >= 1, 'arrival-stamp.ts 应至少有一条 SDK 类型 import');
  for (const stmt of imports) {
    assert.match(
      stmt.trim(),
      /^import\s+type\s+\{[^}]*\}\s*from\s*'@tencent-connect\/qqbot-nodejs';$/,
      `只允许 SDK type-only import：${stmt}`,
    );
  }
  assert.doesNotMatch(src, ARRIVAL_STAMP_RELATIVE_IMPORT_RE, '不得 import 任何相对路径模块（零依赖即无环）');
  assert.doesNotMatch(
    src,
    ARRIVAL_STAMP_RELATIVE_REQUIRE_RE,
    '不得以 CommonJS require( 相对路径形态引入模块（与 import 同受零依赖红线约束）',
  );
  assert.doesNotMatch(
    src,
    ARRIVAL_STAMP_RELATIVE_DYNAMIC_IMPORT_RE,
    '不得以动态 import( 相对路径形态引入模块（零依赖红线同样约束该形态）',
  );
});

await test('反向锁正则自检（合成字符串）：require( / 相对 import / 动态 import( 形态必命中、合规形态不误报', () => {
  // 为什么不靠「改源码跑测试」：把 arrival-stamp.ts 写成 require(...) 相对路径
  // 引入时，ESM 在模块加载期就抛 require is not defined ⇒ 测试文件炸在 import
  // 阶段、无汇总行（前一轮实测）。「require 形态」这条锁的验证改为纯源码级
  // 自检——用合成字符串直接喂上方断言所用的同一份正则常量，证明判定正确。
  for (const bad of [
    `const x = require('./x.js');`,
    `const redact = require("../utils/redaction.js");`,
    `const y = require ( './y' );`,
    `import x from './x.js';`,
    `import { a } from "../dispatch/body-assembler.js";`,
    `const m = await import('./x.js');`,
    `const m2 = await import ( "../utils/redaction.js" );`,
  ]) {
    assert.ok(
      ARRIVAL_STAMP_RELATIVE_REQUIRE_RE.test(bad) ||
        ARRIVAL_STAMP_RELATIVE_IMPORT_RE.test(bad) ||
        ARRIVAL_STAMP_RELATIVE_DYNAMIC_IMPORT_RE.test(bad),
      `违规形态必须命中反向锁：${bad}`,
    );
  }
  for (const ok of [
    `import type { MiddlewareContext, QQBotInboundMessage } from '@tencent-connect/qqbot-nodejs';`,
    `export function captureLocalArrivalMs(ctx: MiddlewareContext): number { return Date.now(); }`,
    `const fs = await import('node:fs');`,
    `const x = require('@scope/pkg');`,
    `const url = "https://example.com/a/../b";`,
  ]) {
    assert.ok(
      !ARRIVAL_STAMP_RELATIVE_REQUIRE_RE.test(ok) &&
        !ARRIVAL_STAMP_RELATIVE_IMPORT_RE.test(ok) &&
        !ARRIVAL_STAMP_RELATIVE_DYNAMIC_IMPORT_RE.test(ok),
      `合规形态不得误报：${ok}`,
    );
  }
});

// ── 行为级：假 ctx 走 durable 入队 ──────────────────────────

/** 内存态假队列（形态与 tests/ingress-queue.test.ts 的 FakeQueue 一致） */
class FakeQueue {
  rows = new Map<string, { payload: QQBotIngressPayload; receivedAt: number; laneKey: string }>();

  async enqueue(id: string, payload: QQBotIngressPayload, options?: { receivedAt?: number; laneKey?: string }) {
    this.rows.set(id, {
      payload,
      receivedAt: options?.receivedAt ?? Date.now(),
      laneKey: options?.laneKey ?? '',
    });
    return { id, state: 'pending' as const };
  }
  async listPending() {
    return [...this.rows.entries()].map(([id, r]) => ({ id, ...r }));
  }
  async claimNext() { return null; }
  async claim(id: string) {
    const r = this.rows.get(id);
    return r ? { id, ...r } as unknown as never : null;
  }
  async complete(id: string | { id: string }) { return this.rows.delete(typeof id === 'string' ? id : id.id); }
  async release() { return true; }
  async fail() { return true; }
  async recoverStaleClaims() { return 0; }
  async prune() { return 0; }
}

/** 假 drain：只实现 getIngressAccount 与退出路径用到的面 */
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

/** 带队列 API 的假 runtime（同 tests/ingress-queue.test.ts 的 makeRuntime） */
function makeRuntime(queue: FakeQueue, drain: ReturnType<typeof makeFakeDrain>['drain']): PluginRuntime {
  return {
    version: '2026.10.5',
    state: {
      openChannelIngressQueue: () => queue as never,
      openChannelIngressDrain: () => drain as never,
    },
  } as unknown as PluginRuntime;
}

/** 最小 ResolvedQQBotAccount：coalesce 全部走默认（strategy='plugin'） */
function makeAccount(): never {
  return {
    accountId: 'acc-159',
    enabled: true,
    appId: 'x',
    clientSecret: '',
    secretSource: 'config',
    markdownSupport: true,
    userAgentSuffix: '',
    config: {},
  } as never;
}

function makeMsg(messageId: string, timestamp = '2026-07-21T10:00:00+08:00'): QQBotInboundMessage {
  return {
    kind: 'group',
    messageId,
    content: 'hi',
    senderId: 'u-159',
    timestamp,
    replyTarget: { scope: 'group', targetId: 'g-159' },
  } as unknown as QQBotInboundMessage;
}

async function driveDurableEnqueue(ctx: MiddlewareContext, msg: QQBotInboundMessage) {
  _resetAdaptersCache();
  resetIngressStateForTest();
  const queue = new FakeQueue();
  const fake = makeFakeDrain();
  const runtime = makeRuntime(queue, fake.drain);
  const outcome = await enqueueDurableGroupInbound({
    ctx,
    msg,
    account: makeAccount(),
    runtime,
  });
  resetIngressStateForTest();
  return { outcome, queue };
}

group('行为级：durable 入队载荷携带链前到达戳');

await test('ctx.receivedAt 透传到入队载荷（receivedAtMs === ctx.receivedAt，而非 Date.now()）', async () => {
  const receivedAt = 1_700_000_000_000;
  const ctx = { message: { content: 'hi' }, state: {}, receivedAt } as unknown as MiddlewareContext;
  const { outcome, queue } = await driveDurableEnqueue(ctx, makeMsg('m-159-a'));
  assert.equal(outcome, 'handled', '默认 coalesce（strategy=plugin）应走 durable 路径');
  const row = queue.rows.get(buildIngressQueueId('acc-159', 'm-159-a'));
  assert.ok(row, '载荷应已入队');
  assert.equal(row!.payload.receivedAtMs, receivedAt, '载荷 receivedAtMs 必须等于 ctx.receivedAt（链前时刻）');
  assert.equal(row!.receivedAt, receivedAt, '队列行的 receivedAt（排序依据）同样取链前时刻');
});

await test('ctx.receivedAt 缺失 ⇒ 回落捕获时刻（仍是本地时钟，不用平台 timestamp）', async () => {
  const before = Date.now();
  const ctx = { message: { content: 'hi' }, state: {} } as unknown as MiddlewareContext;
  const { outcome, queue } = await driveDurableEnqueue(ctx, makeMsg('m-159-b'));
  assert.equal(outcome, 'handled');
  const row = queue.rows.get(buildIngressQueueId('acc-159', 'm-159-b'));
  assert.ok(row);
  assert.ok(
    row!.payload.receivedAtMs >= before,
    '缺 receivedAt 时应回落到捕获时刻（≥ 调用起点），而不是别的时钟',
  );
});

await test('buildIngressPayload 参数透传：receivedAtMs 必填，显式值原样落载荷', () => {
  const ctx = { message: { content: 'hi' }, state: {} } as unknown as MiddlewareContext;
  const msg = makeMsg('m-159-c');
  const explicit = buildIngressPayload({ ctx, msg, accountId: 'a', groupOpenid: 'g', receivedAtMs: 12345 });
  assert.equal(explicit.receivedAtMs, 12345);
  assert.equal(explicit.v, INGRESS_PAYLOAD_VERSION);
});

console.log(`\n${passed} passed, ${failed} failed${failedTests.length ? `：${failedTests.join('；')}` : ''}`);
if (failed > 0) process.exit(1);
