/**
 * 群入站共享模块 · 单元与反向锁（issue #153 PR-B）
 *
 * `src/features/group-inbound-shared.ts` 是 durable 路径
 * （`ingress-payload.ts` / `ingress-batcher.ts`）的共享判定与容量常量的
 * **唯一事实源**；历史上曾与群内存合批路径（`group-merge.ts`）共用，
 * 该路径已按 #153 PR-B 删除（持久化不可用时群消息直发交框架会话队列，
 * 不再回落第二套内存合批）。
 *
 * 覆盖（承接自已删除的 `tests/group-merge.test.ts` 的共享件用例）：
 * 1. `isBypassGroupItem` 旁路判定各分支（单元级，取代原集成级旁路用例——
 *    判定在入队时冻结进载荷的语义不变，见 `tests/ingress-payload.test.ts`
 *    的 bypass 用例）：
 *    - 斜杠命令（原始 rawBody 以 / 开头）；
 *    - 斜杠命令（清洗后以 / 开头——「@bot /cmd」形态）；
 *    - 控制命令（stop 等，借框架 shouldDebounceTextInbound 判定）；
 *    - 多问题 ask_user keyed 答案期间（pending multi-question）；
 *    - stt / fallback 来源语音（真实音频语义，独立成轮）；
 *    - 平台转写语音（全部 transcript source='asr'）**不**旁路；
 *    - 普通文本**不**旁路；
 * 2. `buildIngressParticipants`：到达序去重 / 载体末位 / 载体重复折叠 /
 *    脏数据防御（`tests/ingress-evidence.test.ts` 另有同款用例，双保险）；
 * 3. 容量常量：批次条数上限 10、合并正文字符上限 8000；
 * 4. 配置解析回落链（strategy / maxBatchSize——群级 > 通配群 > 账号级 >
 *    默认；`maxHoldMs` 已随 #153 PR-B 删除，不再有该键断言）；
 * 5. 反向锁：新模块零依赖 `ingress-*` / `../dispatch/` / `group-merge`
 *    （静态 import / `require(` / 动态 `import(` 三形态）——写法与
 *    `tests/group-batch-shared.test.ts` 同款；含合成源码自检证明扫描器
 *    不是恒真。
 *
 * 运行方式: npx tsx tests/group-inbound-shared.test.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { MiddlewareContext, QQBotInboundMessage } from '@tencent-connect/qqbot-nodejs';
import {
  DEFAULT_GROUP_MERGE_MAX_BATCH_SIZE,
  GROUP_MERGE_MAX_BODY_CHARS,
  buildIngressParticipants,
  isBypassGroupItem,
} from '../src/features/group-inbound-shared.js';
import { registerPendingMultiQuestion, retirePendingMultiQuestion } from '../src/features/question-helpers.js';
import { resolveGroupConfigFromAccount } from '../src/config.js';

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

// ── 测试基础设施 ──────────────────────────────────────────

function makeCtx(overrides: {
  rawContent?: string;
  sanitizedContent?: string;
  transcripts?: Array<{ text: string; source: 'stt' | 'asr' | 'fallback'; duration?: number; localPath?: string; remoteUrl?: string }>;
} = {}): { ctx: MiddlewareContext; msg: QQBotInboundMessage } {
  const msg = {
    kind: 'group',
    messageId: 'g-shared-1',
    content: overrides.rawContent ?? '',
    senderId: 'USER_A',
    senderName: 'USER_A',
    attachments: [],
    replyTarget: { scope: 'group', targetId: 'GROUP_X' },
    mentions: [],
    timestamp: new Date().toISOString(),
    raw: {},
  } as unknown as QQBotInboundMessage;
  const transcripts = overrides.transcripts;
  const ctx = {
    state: {
      mention: { wasMentioned: false, implicit: false },
      nameMentioned: false,
      ...(transcripts
        ? {
            processedAttachments: {
              voiceText: transcripts.map((t) => t.text).join(''),
              imageUrls: [],
              otherInfo: '',
              transcripts,
              localMediaPaths: [],
              localMediaTypes: [],
              remoteMediaUrls: [],
              media: [],
            },
          }
        : {}),
    },
    message: { content: overrides.sanitizedContent ?? overrides.rawContent ?? '' },
    signal: undefined,
  } as unknown as MiddlewareContext;
  return { ctx, msg };
}

function bypass(overrides?: Parameters<typeof makeCtx>[0]): boolean {
  const { ctx, msg } = makeCtx(overrides);
  return isBypassGroupItem({
    ctx,
    msg,
    accountId: 'acc-shared-test',
    groupOpenid: 'GROUP_X',
    cfg: {},
  });
}

// ── 1. isBypassGroupItem：旁路判定各分支 ─────────────────

group('isBypassGroupItem：旁路判定各分支');

await test('斜杠命令（原始 rawBody 以 / 开头）⇒ 旁路', () => {
  assert.equal(bypass({ rawContent: '/help' }), true);
});

await test('清洗后以 / 开头（「@bot /cmd」形态）⇒ 旁路（命令语义不丢）', () => {
  assert.equal(bypass({ rawContent: '@bot /cmd', sanitizedContent: '/cmd' }), true);
});

await test('控制命令（stop）⇒ 旁路', () => {
  assert.equal(bypass({ rawContent: 'stop' }), true);
});

await test('多问题 ask_user keyed 答案期间 ⇒ 旁路（合并会改写答案、认领失败）', () => {
  const ACCOUNT_ID = 'acc-shared-test';
  registerPendingMultiQuestion(
    ACCOUNT_ID,
    'qid-shared-test',
    'group',
    'GROUP_X',
    [
      { header: '甲', question: 'q1', options: ['a1', 'a2'] },
      { header: '乙', question: 'q2', options: ['b1', 'b2'] },
    ],
    60_000,
  );
  try {
    assert.equal(bypass({ rawContent: '1: a2\n2: b1' }), true, 'pending 武装期间 keyed 答案文本必须旁路');
    assert.equal(bypass({ rawContent: '普通消息' }), true, '同会话任何文本在 pending 武装期间都旁路（分类只认形态之外还有会话级放行）');
  } finally {
    retirePendingMultiQuestion('qid-shared-test');
  }
  assert.equal(bypass({ rawContent: '普通消息' }), false, '退役后普通文本不再旁路');
});

await test('stt / fallback 来源语音 ⇒ 旁路（真实音频语义，独立成轮）', () => {
  assert.equal(
    bypass({ rawContent: '', transcripts: [{ text: '转写全文', source: 'stt', duration: 3, localPath: '/tmp/a.wav' }] }),
    true,
  );
  assert.equal(
    bypass({ rawContent: '', transcripts: [{ text: '占位', source: 'fallback' }] }),
    true,
  );
});

await test('混合来源语音（asr + stt）⇒ 旁路（任一真实音频语义即独立成轮）', () => {
  assert.equal(
    bypass({
      rawContent: '',
      transcripts: [
        { text: '平台转写', source: 'asr' },
        { text: '本地转写', source: 'stt', localPath: '/tmp/b.wav' },
      ],
    }),
    true,
  );
});

await test('平台转写语音（全部 asr）⇒ 不旁路（纯文本，参与合批）', () => {
  assert.equal(
    bypass({ rawContent: '', transcripts: [{ text: '平台转写全文', source: 'asr' }] }),
    false,
  );
});

await test('普通文本 ⇒ 不旁路', () => {
  assert.equal(bypass({ rawContent: '今天天气如何' }), false);
  assert.equal(bypass({}), false, '空文本（无媒体）也不旁路');
});

// ── 2. buildIngressParticipants ──────────────────────────

group('buildIngressParticipants：去重与载体末位');

await test('到达序去重，载体 sender 强制排最后', () => {
  assert.deepEqual(buildIngressParticipants(['A', 'B', 'A', 'C'], 'C'), ['A', 'B', 'C']);
});

await test('载体 sender 已在批内出现 → 只保留末位一项（重复折叠）', () => {
  assert.deepEqual(buildIngressParticipants(['A', 'B', 'A'], 'A'), ['B', 'A']);
});

await test('单成员批 → 仅载体自身', () => {
  assert.deepEqual(buildIngressParticipants(['A'], 'A'), ['A']);
});

await test('脏数据防御：空串/非字符串被过滤；carrierSenderId 缺失时保留去重全量', () => {
  assert.deepEqual(buildIngressParticipants(['A', '', 'B'], 'B'), ['A', 'B']);
  assert.deepEqual(buildIngressParticipants(['A', 'B', 'A'], undefined), ['A', 'B']);
});

// ── 3. 容量常量 ──────────────────────────────────────────

group('容量常量');

await test('批次条数上限 = 10（超出丢弃较早的消息）', () => {
  assert.equal(DEFAULT_GROUP_MERGE_MAX_BATCH_SIZE, 10);
});

await test('合并正文字符上限 = 8000（防上下文膨胀）', () => {
  assert.equal(GROUP_MERGE_MAX_BODY_CHARS, 8000);
});

// ── 4. 配置解析回落链（strategy / maxBatchSize） ─────────

group('配置解析回落链（strategy / maxBatchSize；maxHoldMs 已随 #153 PR-B 删除）');

function makeAccount(coalesce?: any, groups?: any): any {
  return {
    accountId: 'test-account',
    appId: 'x',
    config: {
      deliverDebounce: { enabled: false },
      streaming: false,
      ...(coalesce !== undefined ? { groupCoalesce: coalesce } : {}),
      ...(groups !== undefined ? { groups } : {}),
    },
  };
}

await test('默认：strategy=plugin，maxBatchSize=10（无 maxHoldMs 键）', () => {
  const cfg = resolveGroupConfigFromAccount(makeAccount(), 'GROUP_X');
  assert.equal(cfg.coalesce.enabled, true);
  assert.equal(cfg.coalesce.strategy, 'plugin');
  assert.equal(cfg.coalesce.maxBatchSize, 10);
  assert.equal('maxHoldMs' in cfg.coalesce, false, 'maxHoldMs 已删除，配置面不得再有该键');
});

await test('群级配置覆盖账号级（含通配群兜底）', () => {
  const cfg = resolveGroupConfigFromAccount(
    makeAccount({ strategy: 'framework', maxBatchSize: 3 }, { GROUP_X: { coalesce: { enabled: false } } }),
    'GROUP_X',
  );
  assert.equal(cfg.coalesce.enabled, false, '群级 enabled 覆盖账号级');
  assert.equal(cfg.coalesce.strategy, 'framework', '未覆盖的字段回落账号级');
  assert.equal(cfg.coalesce.maxBatchSize, 3, '未覆盖的字段回落账号级');

  const wildcard = resolveGroupConfigFromAccount(
    makeAccount({}, { '*': { coalesce: { maxBatchSize: 5 } } }),
    'GROUP_OTHER',
  );
  assert.equal(wildcard.coalesce.maxBatchSize, 5, '通配群（*）兜底');
});

// ── 5. 反向锁：新模块零依赖（无环前提） ──────────────────

/**
 * 反向锁正则（与 tests/group-batch-shared.test.ts 同款三形态），
 * 额外按任务口径禁止 `ingress-*`、`../dispatch/`、`group-merge` 引用。
 * `group-merge` 的匹配用负向字符类排除 `group-merge-window`（存活的邻居
 * 模块）——token 后必须是引号或 `.js`/`.ts` 后缀。
 */
const GIS_SHARED_SRC = readSrc('src/features/group-inbound-shared.ts');
const GIS_BANNED_PATTERNS: Array<[RegExp, string]> = [
  [/from\s*['"][^'"]*\/ingress-[^'"]*['"]/, '不得 import ingress-* 模块'],
  [/\brequire\s*\(\s*['"][^'"]*\/ingress-[^'"]*['"]/, '不得以 require( 引入 ingress-* 模块'],
  [/\bimport\s*\(\s*['"][^'"]*\/ingress-[^'"]*['"]/, '不得以动态 import( 引入 ingress-* 模块'],
  [/from\s*['"][^'"]*\/dispatch\//, '不得 import ../dispatch/'],
  [/\brequire\s*\(\s*['"][^'"]*\/dispatch\//, '不得以 require( 引入 ../dispatch/'],
  [/\bimport\s*\(\s*['"][^'"]*\/dispatch\//, '不得以动态 import( 引入 ../dispatch/'],
  [/group-merge(?![\w-])['"]/, '不得引用 group-merge 模块（相对路径形态）'],
  [/group-merge\.(?:js|ts)['"]/, '不得引用 group-merge 模块（带扩展名形态）'],
  [/group-merge\.ts/, '不得引用 group-merge.ts 文件'],
];

group('反向锁：group-inbound-shared.ts 零依赖 ingress-* / ../dispatch/ / group-merge');

await test('新模块源码（剥注释后）不含任何禁用引用形态', () => {
  // 剥注释：块注释逐字替换为空白、整行 // 注释剔除（历史标注只许在注释里）
  const stripped = GIS_SHARED_SRC
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .split('\n')
    .filter((l) => !l.trim().startsWith('//'))
    .join('\n');
  for (const [re, label] of GIS_BANNED_PATTERNS) {
    assert.ok(!re.test(stripped), `${label}（零依赖即无环）`);
  }
  // import 清单只允许两类：SDK type-only、白名单的共享判定依赖
  const importLines = GIS_SHARED_SRC.split('\n').filter((l) => /^import\b/.test(l.trim()));
  assert.ok(importLines.length > 0, '应有 import 语句（自检前提）');
  const allowed = [
    /^import\s+type\s+\{[^}]*\}\s*from\s*'@tencent-connect\/qqbot-nodejs';$/,
    /^import\s+\{\s*shouldDebounceTextInbound\s+\}\s*from\s*'openclaw\/plugin-sdk\/channel-inbound';$/,
    /^import\s+type\s+\{[^}]*\}\s*from\s*'\.\.\/middleware\/attachment\.js';$/,
    /^import\s+\{\s*findPendingMultiQuestionByConversation\s+\}\s*from\s*'\.\/question-helpers\.js';$/,
  ];
  for (const stmt of importLines) {
    assert.ok(
      allowed.some((re) => re.test(stmt.trim())),
      `import 不在白名单（零依赖面收紧须同步改本清单并复核无环）：${stmt}`,
    );
  }
});

await test('扫描器自检（合成源码）：违规形态必命中、合规形态不误报', () => {
  const violations = [
    `import { decodeIngressPayload } from './ingress-payload.js';`,
    `import { buildIngressLaneKey } from '../features/ingress-queue.js';`,
    `const q = require('../dispatch/index.js');`,
    `const m = await import('./group-merge.js');`,
    `import { enqueueGroupInboundMessage } from './group-merge.js';`,
    `const legacy = require('./group-merge.js');`,
  ];
  for (const bad of violations) {
    assert.ok(
      GIS_BANNED_PATTERNS.some(([re]) => re.test(bad)),
      `违规形态必须被反向锁命中：${bad}`,
    );
  }
  const clean = [
    `import { findPendingMultiQuestionByConversation } from './question-helpers.js';`,
    `import type { ProcessedAttachments } from '../middleware/attachment.js';`,
    `import { resolveGroupMergeWindowMs } from './group-merge-window.js';`,
    `const lane = 'qqbot:acc:group:g1';`,
  ];
  for (const ok of clean) {
    assert.ok(
      !GIS_BANNED_PATTERNS.some(([re]) => re.test(ok)),
      `合规形态不得误报（含存活的 group-merge-window 邻居）：${ok}`,
    );
  }
});

await test('文件存在性反向锁：src/features/group-merge.ts 不得存在', async () => {
  const { existsSync } = await import('node:fs');
  assert.ok(!existsSync(join(ROOT, 'src/features/group-merge.ts')), '内存合批路径文件不得回潮（#153 PR-B）');
});

// ── 汇总 ──

console.log(`\n${passed} passed, ${failed} failed${failedTests.length ? `：${failedTests.join('；')}` : ''}`);
if (failed > 0) process.exit(1);
