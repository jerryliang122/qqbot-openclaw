/**
 * 群合批共享模块 · 裁剪口径与唤醒判定守卫（issue #147 B1；#153 PR-B 收缩为 durable 单侧）
 *
 * 群消息合批的容量裁剪与唤醒判定此前在 durable 持久化（`ingress-batcher.ts`，
 * 载荷快照）与内存回落（`group-merge.ts`，活上下文）两条路径各持一份实现，
 * #147 B1 收敛到共享模块 `src/features/group-batch-shared.ts`（canonical
 * 语义 = durable 快照侧：正文体量取**平台原始正文** rawContent、唤醒
 * mention 状态读**载荷快照**）。内存回落路径已按 #153 PR-B 删除——本文件
 * 收缩为 **durable 单侧**：等价性断言不再对内存适配器比对，实现唯一家 /
 * 旧拷贝不得回潮 / 共享模块零依赖的守卫保留。
 *
 * 本文件锁定：
 * 1. 源码级：durable 路径静态 import 共享模块，且**不得**保留
 *    `trimToCapacity` / `isExplicitlyWoken` / `sizeOf` / `bodySizeOf`
 *    实现拷贝——保留的导出名只能是「适配映射」（函数体引用共享函数）。
 * 2. durable 投影：真实 `buildIngressPayload` 产载荷 → `ingress-batcher`
 *    导出的适配器喂进共享实现；rawContent ≡ String(msg.content)、
 *    mention 快照 ≡ ctx.state.mention——包括「清洗后正文 ≠ 原始正文」
 *    的陷阱消息，证明体量口径取原始正文侧。
 * 3. 单元：边界语义与既有实现一致（单条超限仍保留、丢弃较早的、超出
 *    maxBatchSize 的处理、maxBodyChars=0 不生效、语音转写计入体量）。
 * 4. 反向锁：共享模块零依赖（只允许 SDK type-only import、无相对路径
 *    import / `require(` / 动态 `import(` 相对形态）——正则与
 *    `tests/durable-arrival-capture.test.ts` 同款。
 * 5. 唤醒布尔管线与 `room-event.ts` 的 `resolveWakeDecision` **逐输入一致**
 *    （全组合矩阵）——共享模块零依赖不能 import 它，靠本矩阵防漂移；
 *    `resolveWakeDecision` 本体仍是门控 / 入站分类 / body 组装的唯一口径。
 *
 * ⚠️ 刻意不放进 `tests/ingress-batch.test.ts`——该文件有已知环境性失败
 * （plugin state DB），会掩盖本文件的信号。
 *
 * 运行方式: npx tsx tests/group-batch-shared.test.ts
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { MiddlewareContext, QQBotInboundMessage } from '@tencent-connect/qqbot-nodejs';
import {
  groupBatchBodySizeOf,
  isGroupBatchExplicitlyWoken,
  trimGroupBatchToCapacity,
} from '../src/features/group-batch-shared.js';
import { isExplicitlyWoken, trimToCapacity, type BatchMember } from '../src/features/ingress-batcher.js';
import { buildIngressPayload, type QQBotIngressPayload } from '../src/features/ingress-payload.js';
import { resolveWakeDecision } from '../src/features/room-event.js';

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

// ── 测试基础设施 ──────────────────────────────────────────

/** 逻辑消息：同一份语义数据，可分别投影成 durable 载荷与内存条目 */
interface LogicalMsg {
  messageId: string;
  /** 平台原始正文（`msg.content`——canonical 体量口径的数据源） */
  rawContent: string;
  /** 清洗后正文（`ctx.message.content`）；缺省 = 与原始正文相同 */
  sanitized?: string;
  rawEventType?: string;
  mentions?: Array<{ is_you?: boolean }>;
  /** 门控写进 ctx.state.mention 的结论（durable 载荷在此快照） */
  mentionState?: { wasMentioned?: boolean; implicit?: boolean };
  nameMentioned?: boolean;
  voiceText?: string;
  otherInfo?: string;
  receivedAtMs: number;
}

function buildLive(m: LogicalMsg): { ctx: MiddlewareContext; msg: QQBotInboundMessage } {
  const platformMsg = {
    kind: 'group',
    messageId: m.messageId,
    content: m.rawContent,
    senderId: `user-${m.messageId}`,
    senderName: '发送者',
    timestamp: '2026-12-07T09:00:00+08:00',
    rawEventType: m.rawEventType ?? 'GROUP_MESSAGE_CREATE',
    mentions: m.mentions ?? [],
    replyTarget: { scope: 'group', targetId: 'G_SHARED' },
  } as unknown as QQBotInboundMessage;
  const ctx = {
    message: { content: m.sanitized ?? m.rawContent },
    state: {
      ...(m.mentionState ? { mention: m.mentionState } : {}),
      nameMentioned: m.nameMentioned === true,
      processedAttachments: {
        voiceText: m.voiceText ?? '',
        imageUrls: [],
        otherInfo: m.otherInfo ?? '',
        transcripts: [],
        localMediaPaths: [],
        localMediaTypes: [],
        remoteMediaUrls: [],
        media: [],
      },
    },
    signal: new AbortController().signal,
  } as unknown as MiddlewareContext;
  return { ctx, msg: platformMsg };
}

/** durable 侧：真实载荷生产者 + ingress-batcher 的导出适配器 */
function toDurableMembers(logical: LogicalMsg[]): BatchMember[] {
  return logical.map((m) => {
    const { ctx, msg } = buildLive(m);
    const payload = buildIngressPayload({
      ctx,
      msg,
      accountId: 'acc-shared',
      groupOpenid: 'G_SHARED',
      receivedAtMs: m.receivedAtMs,
    });
    return { payload, claim: null };
  });
}

// ── 1. 源码级：durable 路径委托共享模块 ──────────────────

group('源码级：durable 路径委托共享模块（B1；实现唯一家）');

const BATCHER = stripComments(readSrc('src/features/ingress-batcher.ts'));
const SHARED = stripComments(readSrc('src/features/group-batch-shared.ts'));

await test('ingress-batcher 静态 import group-batch-shared.js；内存适配不得回潮', () => {
  assert.match(BATCHER, /from\s*'\.\/group-batch-shared\.js'/, 'ingress-batcher 必须静态 import 共享模块');
  // 内存合批路径已按 #153 PR-B 删除：旧适配导出不得回潮
  assert.ok(
    !existsSync(join(ROOT, 'src/features/group-merge.ts')),
    'src/features/group-merge.ts 不得存在（#153 PR-B）',
  );
  assert.ok(
    !BATCHER.includes('groupMergeItemBodySize') && !BATCHER.includes('groupMergeItemIsExplicitlyWoken'),
    'ingress-batcher 不得引用已删除的内存适配导出',
  );
});

await test('共享模块承载裁剪循环、体量公式与唤醒管线（单一实现）', () => {
  assert.match(SHARED, /export function trimGroupBatchToCapacity/, '裁剪循环必须在共享模块');
  assert.match(SHARED, /export function groupBatchBodySizeOf/, '体量公式必须在共享模块');
  assert.match(SHARED, /export function isGroupBatchExplicitlyWoken/, '唤醒判定管线必须在共享模块');
  // 体量公式的唯一家：voiceText?.length 只允许出现在共享模块
  assert.match(SHARED, /voiceText\s*\?\s*\.length/, '体量公式（voiceText 计入）应在共享模块');
  assert.doesNotMatch(BATCHER, /voiceText\s*\?\s*\.length/, 'ingress-batcher 不得保留体量公式拷贝');
  // 裁剪循环的唯一家：keptReversed 只允许出现在共享模块
  assert.doesNotMatch(BATCHER, /keptReversed/, 'ingress-batcher 不得保留裁剪循环拷贝');
});

await test('旧实现拷贝不得回潮：durable 路径不再直接调 resolveWakeDecision、私有副本已删', () => {
  assert.doesNotMatch(BATCHER, /resolveWakeDecision\s*\(/, 'ingress-batcher 的唤醒判定应走共享模块');
  assert.doesNotMatch(BATCHER, /function\s+bodySizeOf\b/, 'ingress-batcher 的 bodySizeOf 应已删除');
});

await test('保留的导出名只能是适配映射（函数体引用共享函数，无实现拷贝）', () => {
  // ingress-batcher 保留导出名供既有测试消费——函数体必须是委托
  const sliceAdapter = (src: string, anchor: string): string => {
    const start = src.indexOf(anchor);
    assert.ok(start > 0, `未找到 ${anchor}`);
    const rest = src.slice(start);
    const boundaries = [rest.indexOf('\n/**'), rest.indexOf('\nexport ')].filter((n) => n > 0);
    const end = Math.min(...boundaries);
    assert.ok(end > 0, `未找到 ${anchor} 的函数体边界`);
    return rest.slice(0, end);
  };
  const wakeAdapter = sliceAdapter(BATCHER, 'export function isExplicitlyWoken(');
  assert.ok(wakeAdapter.includes('isGroupBatchExplicitlyWoken('), 'isExplicitlyWoken 适配器必须委托共享管线');
  assert.ok(wakeAdapter.includes('detectEventMention('), '事件级 @ 判定必须走 utils/mention 的单一实现');
  assert.ok(!wakeAdapter.includes('for ('), '适配器不得包含裁剪循环');
  const trimAdapter = sliceAdapter(BATCHER, 'export function trimToCapacity(');
  assert.ok(trimAdapter.includes('trimGroupBatchToCapacity('), 'trimToCapacity 适配器必须委托共享循环');

  // canonical 投影锚点：原始正文（不是清洗后正文）
  assert.ok(
    BATCHER.includes('rawContent: member.payload.rawContent'),
    'durable 适配必须取载荷快照的 rawContent（canonical）',
  );
});

// ── 2. 反向锁：共享模块零依赖 ────────────────────────────

/**
 * 反向锁正则（与 tests/durable-arrival-capture.test.ts 同款三形态）。
 */
const SHARED_RELATIVE_IMPORT_RE = /from\s*['"]\.{1,2}\//;
const SHARED_RELATIVE_REQUIRE_RE = /\brequire\s*\(\s*['"]\.{1,2}\//;
const SHARED_RELATIVE_DYNAMIC_IMPORT_RE = /\bimport\s*\(\s*['"]\.{1,2}\//;

group('反向锁：group-batch-shared.ts 零依赖（只允许 SDK type-only import）');

await test('共享模块无相对路径 import / require( / 动态 import(；import 行只允许 SDK type-only', () => {
  // 当前实现零 import（窄结构化接口不需要任何外部类型）；若日后加 SDK
  // 类型 import，只能是与 arrival-stamp.ts 同款的 type-only 形态。
  const imports = SHARED.split('\n').filter((l) => /^import\b/.test(l.trim()));
  for (const stmt of imports) {
    assert.match(
      stmt.trim(),
      /^import\s+type\s+\{[^}]*\}\s*from\s*'@tencent-connect\/qqbot-nodejs';$/,
      `只允许 SDK type-only import：${stmt}`,
    );
  }
  assert.doesNotMatch(SHARED, SHARED_RELATIVE_IMPORT_RE, '不得 import 任何相对路径模块（零依赖即无环）');
  assert.doesNotMatch(SHARED, SHARED_RELATIVE_REQUIRE_RE, '不得以 CommonJS require( 相对路径形态引入模块');
  assert.doesNotMatch(SHARED, SHARED_RELATIVE_DYNAMIC_IMPORT_RE, '不得以动态 import( 相对路径形态引入模块');
});

await test('反向锁正则自检（合成字符串）：违规形态必命中、合规形态不误报', () => {
  for (const bad of [
    `const x = require('./x.js');`,
    `const y = require("../features/room-event.js");`,
    `import { a } from './group-merge.js';`,
    `const m = await import('../src/features/room-event.js');`,
    `export * from '../utils/mention.js';`,
  ]) {
    assert.ok(
      SHARED_RELATIVE_REQUIRE_RE.test(bad) ||
        SHARED_RELATIVE_IMPORT_RE.test(bad) ||
        SHARED_RELATIVE_DYNAMIC_IMPORT_RE.test(bad),
      `违规形态必须命中反向锁：${bad}`,
    );
  }
  for (const ok of [
    `import type { MiddlewareContext } from '@tencent-connect/qqbot-nodejs';`,
    `export function groupBatchBodySizeOf(input: { rawContent?: string }): number { return 0; }`,
    `const url = "https://example.com/a/../b";`,
    `const x = require('@scope/pkg');`,
  ]) {
    assert.ok(
      !SHARED_RELATIVE_REQUIRE_RE.test(ok) &&
        !SHARED_RELATIVE_IMPORT_RE.test(ok) &&
        !SHARED_RELATIVE_DYNAMIC_IMPORT_RE.test(ok),
      `合规形态不得误报：${ok}`,
    );
  }
});

// ── 3. 单元：裁剪边界语义（与既有实现同口径） ────────────

group('单元：容量裁剪边界语义');

function sizedMember(id: string, receivedAtMs: number, rawContent: string, extra?: { voiceText?: string; otherInfo?: string }): BatchMember {
  const payload = {
    v: 1,
    accountId: 'acc-shared',
    groupOpenid: 'G_SHARED',
    messageId: id,
    senderId: 'u1',
    rawEventType: 'GROUP_MESSAGE_CREATE',
    content: rawContent,
    rawContent,
    platformTimestamp: '1700000000',
    receivedAtMs,
    mention: { wasMentioned: false, implicit: false },
    nameMentioned: false,
    processedAttachments: {
      voiceText: extra?.voiceText ?? '',
      imageUrls: [],
      otherInfo: extra?.otherInfo ?? '',
      transcripts: [],
      localMediaPaths: [],
      localMediaTypes: [],
      remoteMediaUrls: [],
      media: [],
    },
  } as unknown as QQBotIngressPayload;
  return { payload, claim: null };
}

await test('条数上限：保留最新的 N 条，较早的丢弃（kept 保持到达序）', () => {
  const members = Array.from({ length: 12 }, (_, i) => sizedMember(`m${i}`, 1000 + i, 'x'.repeat(100)));
  const { kept, dropped } = trimToCapacity(members, 10, 8000);
  assert.equal(kept.length, 10);
  assert.equal(dropped, 2);
  assert.deepEqual(kept.map((mm) => mm.payload.messageId), ['m2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8', 'm9', 'm10', 'm11']);
});

await test('正文字数上限：从最新往最旧累加，超限即停', () => {
  const members = [
    sizedMember('a', 1000, 'x'.repeat(100)),
    sizedMember('b', 1001, 'x'.repeat(100)),
    sizedMember('c', 1002, 'x'.repeat(100)),
  ];
  const { kept, dropped } = trimToCapacity(members, 10, 250);
  assert.equal(kept.length, 2);
  assert.equal(dropped, 1);
  assert.deepEqual(kept.map((mm) => mm.payload.messageId), ['b', 'c']);
});

await test('单条超限仍保留（不因超上限整批丢弃）', () => {
  const huge = [sizedMember('huge', 1000, 'x'.repeat(9999))];
  const { kept, dropped } = trimToCapacity(huge, 10, 100);
  assert.equal(kept.length, 1);
  assert.equal(dropped, 0);
});

await test('maxBodyChars=0 ⇒ 字数上限不生效（只按条数裁）', () => {
  const members = [
    sizedMember('a', 1000, 'x'.repeat(9999)),
    sizedMember('b', 1001, 'x'.repeat(9999)),
    sizedMember('c', 1002, 'x'.repeat(9999)),
  ];
  const { kept, dropped } = trimGroupBatchToCapacity({
    items: members,
    maxBatchSize: 10,
    maxBodyChars: 0,
    bodySizeOf: (mm) => groupBatchBodySizeOf({ rawContent: mm.payload.rawContent }),
  });
  assert.equal(kept.length, 3);
  assert.equal(dropped, 0);
});

await test('语音转写与附件描述计入体量（漏计会让批次超上限）', () => {
  const members = [
    sizedMember('older', 1000, 'x'.repeat(30), { voiceText: 'v'.repeat(100) }),
    sizedMember('newer', 1001, 'y'.repeat(30), { voiceText: 'w'.repeat(100) }),
  ];
  // 单条 130，两条累计 260 > 200 ⇒ 只保留最新一条
  const { kept, dropped } = trimToCapacity(members, 10, 200);
  assert.equal(kept.length, 1);
  assert.equal(dropped, 1);
  assert.equal(kept[0]!.payload.messageId, 'newer');
});

await test('空批次 / maxBatchSize=0（调用方以 Math.max(1,…) 钳制的原始契约）', () => {
  assert.deepEqual(trimToCapacity([], 10, 8000), { kept: [], dropped: 0 });
  const members = [sizedMember('a', 1000, 'hi')];
  const { kept, dropped } = trimGroupBatchToCapacity({
    items: members,
    maxBatchSize: 0,
    maxBodyChars: 8000,
    bodySizeOf: () => 1,
  });
  assert.equal(kept.length, 0);
  assert.equal(dropped, 1);
});

await test('groupBatchBodySizeOf：缺省字段落 0，各分量相加', () => {
  assert.equal(groupBatchBodySizeOf({}), 0);
  assert.equal(groupBatchBodySizeOf({ rawContent: 'abcd' }), 4);
  assert.equal(groupBatchBodySizeOf({ rawContent: 'ab', voiceText: 'cde', otherInfo: 'f' }), 6);
  assert.equal(groupBatchBodySizeOf({ voiceText: 'xyz' }), 3);
});

// ── 4. durable 投影：载荷快照数据面 ─────────────────────

group('durable 投影：载荷快照口径（rawContent / mention 快照）');

/**
 * 12 条逻辑消息，覆盖全部唤醒来源、体量分量（大正文 / 语音转写 / 附件
 * 描述）与「清洗后正文 ≠ 原始正文」陷阱；receivedAtMs 递增。
 */
function equivalenceFixture(): LogicalMsg[] {
  return [
    { messageId: 'l01', rawContent: '普通消息一', receivedAtMs: 1000 },
    { messageId: 'l02', rawContent: '被@的消息', mentionState: { wasMentioned: true, implicit: false }, receivedAtMs: 2000 },
    { messageId: 'l03', rawContent: 'AT事件', rawEventType: 'GROUP_AT_MESSAGE_CREATE', receivedAtMs: 3000 },
    { messageId: 'l04', rawContent: 'is_you', mentions: [{ is_you: true }], receivedAtMs: 4000 },
    { messageId: 'l05', rawContent: '引用bot', mentionState: { wasMentioned: false, implicit: true }, receivedAtMs: 5000 },
    { messageId: 'l06', rawContent: '称呼唤醒', nameMentioned: true, receivedAtMs: 6000 },
    { messageId: 'l07', rawContent: '原始正文 @bot', sanitized: '原始正文', receivedAtMs: 7000 },
    { messageId: 'l08', rawContent: 'x'.repeat(1000), receivedAtMs: 8000 },
    { messageId: 'l09', rawContent: '语音', voiceText: 'v'.repeat(800), receivedAtMs: 9000 },
    { messageId: 'l10', rawContent: '附件', otherInfo: '[图片] o'.repeat(20), receivedAtMs: 10000 },
    { messageId: 'l11', rawContent: '大语音', voiceText: 'v'.repeat(1500), receivedAtMs: 11000 },
    { messageId: 'l12', rawContent: '普通消息末尾', receivedAtMs: 12000 },
  ];
}

await test('裁剪（durable 单侧）：条数上限绑定的场景 kept / dropped 正确', () => {
  const logical = equivalenceFixture();
  const durable = trimToCapacity(toDurableMembers(logical), 10, 8000);
  assert.equal(durable.dropped, 2, '12 条 / 上限 10 应丢弃最早的 2 条（体量分量在此场景不绑定字数上限）');
  assert.deepEqual(
    durable.kept.map((mm) => mm.payload.messageId),
    ['l03', 'l04', 'l05', 'l06', 'l07', 'l08', 'l09', 'l10', 'l11', 'l12'],
    '保留的必须是到达序最新的 10 条',
  );
});

await test('裁剪（durable 单侧）：正文字数上限绑定的场景同样正确', () => {
  const logical: LogicalMsg[] = [
    { messageId: 's1', rawContent: 'x'.repeat(100), receivedAtMs: 1000 },
    { messageId: 's2', rawContent: 'x'.repeat(100), receivedAtMs: 2000 },
    { messageId: 's3', rawContent: 'x'.repeat(6000), receivedAtMs: 3000 },
    { messageId: 's4', rawContent: 'y'.repeat(100), receivedAtMs: 4000 },
  ];
  const durable = trimToCapacity(toDurableMembers(logical), 10, 300);
  // 最新一条 100 < 300 保留；下一条 6000 使累计超限 ⇒ 停止
  assert.deepEqual(durable.kept.map((mm) => mm.payload.messageId), ['s4']);
  assert.equal(durable.dropped, 3);
});

await test('体量投影：rawContent ≡ String(msg.content)（≠ 清洗后正文）、mention 快照 ≡ ctx.state.mention', () => {
  const logical = equivalenceFixture();
  for (const m of logical) {
    const { ctx, msg } = buildLive(m);
    const payload = buildIngressPayload({
      ctx,
      msg,
      accountId: 'acc-shared',
      groupOpenid: 'G_SHARED',
      receivedAtMs: m.receivedAtMs,
    });
    // canonical 体量口径 = 平台原始正文：rawContent 是 msg.content 的快照，
    // **不是**清洗后的 ctx.message.content（payload.content）
    assert.equal(payload.rawContent, String((msg as { content?: string }).content ?? ''), `rawContent ≡ String(msg.content)：${m.messageId}`);
    assert.equal(payload.content, m.sanitized ?? m.rawContent, `payload.content 是清洗后正文：${m.messageId}`);
    if (m.sanitized !== undefined && m.sanitized !== m.rawContent) {
      assert.notEqual(payload.rawContent, payload.content, `陷阱消息的原始/清洗正文必须可区分：${m.messageId}`);
    }
    // durable 体量（生产口径投影）：共享公式直接吃载荷快照分量
    const processed = payload.processedAttachments as { voiceText?: string; otherInfo?: string } | undefined;
    const durableSize = groupBatchBodySizeOf({
      rawContent: payload.rawContent,
      voiceText: processed?.voiceText,
      otherInfo: processed?.otherInfo,
    });
    assert.ok(durableSize >= String(payload.rawContent ?? '').length, `体量必须计入原始正文：${m.messageId}`);
    // mention 快照 ≡ 活 ctx.state.mention（严格 true 归一同形）
    const liveMention = (ctx.state as { mention?: { wasMentioned?: boolean; implicit?: boolean } }).mention;
    assert.deepEqual(
      payload.mention,
      { wasMentioned: liveMention?.wasMentioned === true, implicit: liveMention?.implicit === true },
      `mention 快照必须与活状态同值：${m.messageId}`,
    );
    assert.equal(
      payload.nameMentioned,
      (ctx.state as { nameMentioned?: boolean }).nameMentioned === true,
      `nameMentioned 快照必须与活状态同值：${m.messageId}`,
    );
  }
});

await test('唤醒判定（durable 单侧）：载荷快照口径逐条、全来源覆盖', () => {
  const logical = equivalenceFixture();
  const payloads = toDurableMembers(logical).map((mm) => mm.payload);
  const expected = [false, true, true, true, true, true, false, false, false, false, false, false];
  for (let i = 0; i < logical.length; i += 1) {
    const durableWake = isExplicitlyWoken(payloads[i]!);
    assert.equal(durableWake, expected[i]!, `唤醒期望值（来源：${logical[i]!.messageId}）`);
  }
});

await test('mention 状态缺省：判为不唤醒（载荷快照 ?? {} 同形）', () => {
  const m: LogicalMsg = { messageId: 'n1', rawContent: '无 mention 状态', receivedAtMs: 1000 };
  const { ctx, msg } = buildLive(m);
  // 活 ctx 连 mention 字段都没有（中间件缺席的防御路径）
  delete (ctx.state as { mention?: unknown }).mention;
  const payload = buildIngressPayload({ ctx, msg, accountId: 'a', groupOpenid: 'g', receivedAtMs: m.receivedAtMs });
  assert.deepEqual(payload.mention, { wasMentioned: false, implicit: false });
  assert.equal(isExplicitlyWoken(payload), false);
});

// ── 5. 唤醒管线与 resolveWakeDecision 锁死（全组合矩阵） ─

group('唤醒管线矩阵：共享实现 ≡ resolveWakeDecision（零依赖防漂移锁）');

await test('16 组合矩阵：isGroupBatchExplicitlyWoken ≡ resolveWakeDecision(...).wasMentioned', () => {
  for (const wasMentioned of [false, true]) {
    for (const implicit of [false, true]) {
      for (const eventMentioned of [false, true]) {
        for (const nameMentioned of [false, true]) {
          const expected = resolveWakeDecision({
            mentionState: { wasMentioned: wasMentioned || eventMentioned, implicit },
            nameMentioned,
          }).wasMentioned;
          const actual = isGroupBatchExplicitlyWoken({
            mentionState: { wasMentioned, implicit },
            nameMentioned,
            eventMentioned,
          });
          assert.equal(
            actual,
            expected,
            `矩阵失配：wasMentioned=${wasMentioned} implicit=${implicit} eventMentioned=${eventMentioned} nameMentioned=${nameMentioned}`,
          );
        }
      }
    }
  }
});

await test('mentionState 缺省：与 resolveWakeDecision 的可选入参同语义', () => {
  assert.equal(
    isGroupBatchExplicitlyWoken({ mentionState: undefined, nameMentioned: undefined, eventMentioned: false }),
    resolveWakeDecision({ nameMentioned: false }).wasMentioned,
  );
  assert.equal(
    isGroupBatchExplicitlyWoken({ mentionState: undefined, nameMentioned: true, eventMentioned: false }),
    true,
    '称呼唤醒单独成立',
  );
  assert.equal(
    isGroupBatchExplicitlyWoken({ mentionState: undefined, nameMentioned: undefined, eventMentioned: true }),
    true,
    '事件级 @ 单独成立',
  );
});

console.log(`\n${passed} passed, ${failed} failed${failedTests.length ? `：${failedTests.join('；')}` : ''}`);
if (failed > 0) process.exit(1);
