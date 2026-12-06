/**
 * Durable 群路径 · 本地到达戳捕获守卫（issue #159）
 *
 * 群聊入站的三条路径共用「本地到达戳」排序权威（`src/features/arrival-stamp.ts`）：
 * - 群内存合批（`group-merge.ts`）：链前 `captureLocalArrivalMs(ctx)`；
 * - c2c 防抖（`inbound-debounce.ts`）：同上（issue #156）；
 * - 群 durable 持久化路径（`ingress-queue.ts` 的 `enqueueDurableGroupInbound`）：
 *   此前漏传 `receivedAtMs` ⇒ `buildIngressPayload` 回落 `Date.now()`，取到
 *   **中间件链末尾**的时刻——带大附件的早到消息（附件下载单次 `timeoutMs:
 *   120_000`）可能比后到的纯文本消息更晚到链尾，被排到后面（#159）。
 *
 * 本文件锁定：
 * 1. 源码级：`ingress-queue.ts` 静态 import `arrival-stamp.js`，且
 *    `enqueueDurableGroupInbound` 把 `captureLocalArrivalMs(ctx)` 作为
 *    `receivedAtMs` 传给 `buildIngressPayload`（任何 await 之前）；文件内
 *    不得出现 `receivedAtMs: Date.now()` 之类的链尾打戳。
 * 2. 行为级：带 `receivedAt` 的假 ctx 走 `enqueueDurableGroupInbound` ⇒
 *    入队载荷的 `receivedAtMs === ctx.receivedAt`（而非 `Date.now()`）。
 * 3. 参数透传：`buildIngressPayload` 显式 `receivedAtMs` 原样落载荷；
 *    缺省回落当前时刻（防御路径保留）。
 * 4. 反向锁：`arrival-stamp.ts` 仍是零依赖（只 SDK 类型 import）。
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

// ── 源码级守卫 ──────────────────────────────────────────────

group('源码级守卫：durable 路径共用链前捕获');

await test('ingress-queue.ts 静态 import arrival-stamp.js（captureLocalArrivalMs）', () => {
  const src = readSrc('src/features/ingress-queue.ts');
  assert.match(
    src,
    /import\s*\{\s*captureLocalArrivalMs\s*\}\s*from\s*'\.\/arrival-stamp\.js'\s*;/,
    '必须静态 import arrival-stamp.js（与内存合批 / c2c 防抖同源共用，禁止各写一份）',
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
  // 只在代码行里找 await / capture（注释里可能出现「任何 await 之前」等字样）
  const codeOnly = body.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  const captureIdx = codeOnly.indexOf('receivedAtMs: captureLocalArrivalMs(ctx)');
  assert.ok(captureIdx >= 0, '必须把 captureLocalArrivalMs(ctx) 作为 receivedAtMs 传给 buildIngressPayload');
  assert.ok(codeOnly.includes('buildIngressPayload({'), 'capture 必须落在 buildIngressPayload 调用处');
  const firstAwait = codeOnly.indexOf('await ');
  assert.ok(
    firstAwait === -1 || captureIdx < firstAwait,
    '捕获必须发生在任何 await 之前（否则并发入队按恢复顺序打戳）',
  );
});

await test('ingress-queue.ts 不得出现链尾打戳（receivedAtMs: Date.now()）', () => {
  const src = readSrc('src/features/ingress-queue.ts');
  assert.doesNotMatch(src, /receivedAtMs\s*:\s*Date\.now\(\)/, '链尾打戳会把到达序拖后（#159 的缺陷形态）');
});

await test('buildIngressPayload 的 params.receivedAtMs ?? Date.now() 默认回落保留（防御路径）', () => {
  const src = readSrc('src/features/ingress-payload.ts');
  assert.match(src, /receivedAtMs:\s*params\.receivedAtMs\s*\?\?\s*Date\.now\(\)/);
});

group('反向锁：arrival-stamp.ts 零依赖（只 SDK 类型 import）');

await test('arrival-stamp.ts 只允许 SDK type-only import、无相对路径 import', () => {
  const src = readSrc('src/features/arrival-stamp.ts');
  // 按行匹配（文件头注释里含「import」字样，不能用全文正则）
  const imports = src.split('\n').filter((l) => /^import\b/.test(l.trim()));
  assert.ok(imports.length >= 1, 'arrival-stamp.ts 应至少有一条 SDK 类型 import');
  for (const stmt of imports) {
    assert.match(
      stmt.trim(),
      /^import\s+type\s+\{[^}]*\}\s*from\s*'@tencent-connect\/qqbot-nodejs';$/,
      `只允许 SDK type-only import：${stmt}`,
    );
  }
  assert.doesNotMatch(src, /from\s*['"]\.{1,2}\//, '不得 import 任何相对路径模块（零依赖即无环）');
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

await test('buildIngressPayload 参数透传：显式 receivedAtMs 原样落载荷；缺省回落当前时刻', () => {
  const ctx = { message: { content: 'hi' }, state: {} } as unknown as MiddlewareContext;
  const msg = makeMsg('m-159-c');
  const explicit = buildIngressPayload({ ctx, msg, accountId: 'a', groupOpenid: 'g', receivedAtMs: 12345 });
  assert.equal(explicit.receivedAtMs, 12345);
  assert.equal(explicit.v, INGRESS_PAYLOAD_VERSION);
  const before = Date.now();
  const fallback = buildIngressPayload({ ctx, msg, accountId: 'a', groupOpenid: 'g' });
  assert.ok(fallback.receivedAtMs >= before, '缺省回落 Date.now()（防御路径保留）');
});

console.log(`\n${passed} passed, ${failed} failed${failedTests.length ? `：${failedTests.join('；')}` : ''}`);
if (failed > 0) process.exit(1);
