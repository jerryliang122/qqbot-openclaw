/**
 * 源码级不变量守卫（零 mock）
 *
 * 这些断言原先以散文形式散落在各模块 README 的「相关红线 / 本目录特有的坑」
 * 里——包括几条**看似有守卫、实则不会红**的条目（中间件装配顺序、去重窗口、
 * 限流默认值：既有测试用的是手填 mock 列表，改生产代码不会红）。本文件把它们
 * 钉在**生产源码文本**上：谁改坏了，CI 立刻红，而不需要人去读文档。
 *
 * 运行方式: npx tsx tests/source-invariants.test.ts
 */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8');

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

function walkSrc(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      if (entry === 'node_modules' || entry === 'dist') continue;
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (entry.endsWith('.ts') && !entry.endsWith('.d.ts')) out.push(full);
    }
  };
  walk(join(ROOT, 'src'));
  return out;
}

/** 去掉行注释与块注释，避免把「注释里的 await」误判成真实代码 */
export function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

// ── dispatch：入口 → markGroupTurnStarted 之间零 await ──

group('dispatch 零 await 不变量');

/** 取 dispatch.ts 里 evidence 启动到 markGroupTurnStarted 之间的代码片段 */
function evidenceToMarkSlice(src: string): string {
  const start = src.indexOf('const evidencePromise = resolveIngressEvidence(');
  const end = src.indexOf('markGroupTurnStarted(');
  assert.ok(start >= 0, '找不到 evidencePromise 启动点');
  assert.ok(end > start, '找不到 markGroupTurnStarted 调用点（且应在启动点之后）');
  return stripComments(src.slice(start, end));
}

/**
 * 找出「外层函数体顶层」（花括号深度 0）的 `await`。
 *
 * 区间内的嵌套回调（deliver / 卡片发送等）本来就有 await，那不是红线；
 * 红线是「入口到 markGroupTurnStarted 的**外层同步窗口**里不得出现 await」。
 */
function topLevelAwaits(code: string): string[] {
  const hits: string[] = [];
  let depth = 0;
  let line = '';
  let lineStart = true;
  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    if (lineStart) line = '';
    lineStart = false;
    if (ch === '\n') {
      lineStart = true;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      i++;
      while (i < code.length && code[i] !== quote) {
        if (code[i] === '\\') i++;
        i++;
      }
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
    else if (depth === 0 && code.startsWith('await', i) && !/[A-Za-z0-9_$]/.test(code[i - 1] ?? '')) {
      hits.push(line.trim() || code.slice(Math.max(0, i - 40), i + 40).trim());
    }
    line += ch;
  }
  return hits;
}

await test('dispatch 入口到 markGroupTurnStarted 的外层窗口零 await', () => {
  const hits = topLevelAwaits(evidenceToMarkSlice(read('src/dispatch/dispatch.ts')));
  assert.equal(
    hits.length,
    0,
    `外层窗口出现 await：\n${hits.map((h) => `  ${h}`).join('\n')}\n` +
      '⇒ 群 turn 的 busy 标记晚于实际派发，custody 语义失效。' +
      '新增逻辑若需 await，必须放到 markGroupTurnStarted 之后（或放进回调内部）。',
  );
});

await test('自检：外层 await 会被扫出', () => {
  const fake = [
    'const evidencePromise = resolveIngressEvidence({});',
    'const x = await something();',
    'markGroupTurnStarted(a, b);',
  ].join('\n');
  assert.equal(topLevelAwaits(evidenceToMarkSlice(fake)).length, 1);
});

await test('自检：嵌套回调内的 await 不算违规', () => {
  const fake = [
    'const evidencePromise = resolveIngressEvidence({});',
    'const deliver = async () => { await sendText(); };',
    'markGroupTurnStarted(a, b);',
  ].join('\n');
  assert.equal(topLevelAwaits(evidenceToMarkSlice(fake)).length, 0);
});

await test('自检：注释里的 await 不算违规', () => {
  const fake = [
    'const evidencePromise = resolveIngressEvidence({});',
    '// 这里只启动 resolve（不 await）',
    'markGroupTurnStarted(a, b);',
  ].join('\n');
  assert.equal(topLevelAwaits(evidenceToMarkSlice(fake)).length, 0);
});

// ── ctx-builder：room_event 行合并口径 ──

group('ctx-builder room_event 口径');

await test('ctx-builder 走 core 的 formatRoomEventLine', () => {
  assert.ok(read('src/dispatch/ctx-builder.ts').includes('formatRoomEventLine'));
});

await test('ctx-builder 不引入 AmbientTranscriptWatermarkKey', () => {
  assert.ok(
    !read('src/dispatch/ctx-builder.ts').includes('AmbientTranscriptWatermarkKey'),
    '刻意不设该水位键——room_event 前缀合并由 formatRoomEventLine 承担。',
  );
});

await test('媒体事实入参必须带 fileName（filename → fileName）', () => {
  const src = read('src/dispatch/ctx-builder.ts');
  const start = src.indexOf('toInboundMediaFacts(');
  assert.ok(start >= 0, '找不到 toInboundMediaFacts 调用——媒体事实必须走官方原语');
  const region = src.slice(start, start + 1500);
  assert.ok(
    /fileName\s*:/.test(region),
    '入参映射漏了 fileName ⇒ 附件文件名在 ctx 里丢失（消融实验里 9 次复现有 7 次踩中）。',
  );
});

// ── adapter：惰性 require + lint 位置 + ambient stub 段白名单 ──

group('adapter 惰性 require / lint / ambient stub');

for (const rel of ['src/adapter/media.ts', 'src/adapter/workspace.ts']) {
  await test(`${rel} 用 createRequire 且无顶层 openclaw import`, () => {
    const src = read(rel);
    assert.ok(src.includes('createRequire('), `${rel} 应保留惰性 require`);
    const topLevelOpenclaw = src
      .split('\n')
      .filter((l) => /^\s*import\s.*from\s+['"]openclaw/.test(l));
    assert.equal(
      topLevelOpenclaw.length,
      0,
      `${rel} 顶层 import openclaw 会让插件在 SDK 未就绪时加载失败：\n${topLevelOpenclaw.join('\n')}`,
    );
  });
}

await test('runtime 访问 lint 自身排除 adapter/ 目录', () => {
  assert.ok(
    /EXCLUDE_DIRS\s*=\s*\[[^\]]*'adapter'/.test(read('src/adapter/lint.ts')),
    "lint.ts 的 EXCLUDE_DIRS 必须含 'adapter'，否则 lint 会扫到自己",
  );
});

await test('ambient SDK stub 只允许三段', () => {
  const declared = [...read('src/openclaw-plugin-sdk.d.ts').matchAll(/declare module "([^"]+)"/g)].map(
    (m) => m[1],
  );
  assert.deepEqual(
    declared.sort(),
    ['openclaw/plugin-sdk', 'openclaw/plugin-sdk/text-grapheme', 'openclaw/plugin-sdk/text-utility-runtime'].sort(),
    '新增 stub 段会遮蔽包内真实类型（留着等于没验证）。升级钉版时先删掉包已提供类型的段。',
  );
});

// ── gateway：中间件装配顺序 / skipSelfEcho / 限流默认值 / 去重窗口 ──

group('gateway 中间件装配');

/** 按出现次序提取 `bot.use(<name>(` 的中间件名 */
function middlewareOrder(src: string): string[] {
  return [...src.matchAll(/bot\.use\(\s*([A-Za-z0-9_]+)/g)].map((m) => m[1]);
}

const EXPECTED_ORDER = [
  'errorHandler',
  'messageFilter',
  'inboundGuard',
  'createPolicyInjector',
  'historyBuffer',
  'dynamicAccessControl',
  'mentionGate',
  'contentSanitizer',
  'rateLimiter',
  'c2cTypingIndicator',
  'quoteRef',
  'attachmentProcessor',
  'envelopeFormatter',
];

await test('中间件装配顺序与期望逐字一致（生产源码，非 mock 列表）', () => {
  const actual = middlewareOrder(read('src/gateway/middleware-setup.ts'));
  assert.deepEqual(
    actual,
    EXPECTED_ORDER,
    '顺序决定语义（守卫 → 策略 → 组装）。调整前先确认下游依赖。',
  );
});

await test('自检：顺序提取器能看见差异', () => {
  const fake = 'bot.use(a());\nbot.use(b());';
  assert.deepEqual(middlewareOrder(fake), ['a', 'b']);
});

await test('messageFilter 必须 skipSelfEcho: true', () => {
  assert.ok(
    /messageFilter\(\{\s*skipSelfEcho:\s*true\s*\}\)/.test(read('src/gateway/middleware-setup.ts')),
    'QQ 会把 bot 自身出站消息回投为入站，不开 skipSelfEcho ⇒ 自我循环。',
  );
});

await test('三层限流默认值 20 / 60 / 300 per min', () => {
  const src = read('src/gateway/middleware-setup.ts');
  for (const [tier, max] of [
    ['perSender', 20],
    ['perGroup', 60],
    ['global', 300],
  ] as const) {
    const re = new RegExp(`${tier}:\\s*rl\\.${tier}\\s*\\?\\?\\s*\\{\\s*max:\\s*${max},\\s*windowMs:\\s*60_000`);
    assert.ok(re.test(src), `限流默认值 ${tier} 应为 { max: ${max}, windowMs: 60_000 }`);
  }
});

await test('入站去重窗口 ≥ 30 分钟（覆盖 c2c msg_id 被动回复有效期）', () => {
  const m = read('src/middleware/inbound-guard.ts').match(/const DEDUP_TTL_MS\s*=\s*([\d\s*]+);/);
  assert.ok(m, '找不到 DEDUP_TTL_MS 常量');
  const value = Function(`"use strict"; return (${m[1]});`)() as number;
  assert.ok(
    value >= 30 * 60 * 1000,
    `DEDUP_TTL_MS=${value}ms 小于 30 分钟 ⇒ SDK 内置 5s 之外的重复推送会漏放`,
  );
});

// ── webhook detached：导出缺失必须 WARN，不得静默 ──

group('detached webhook 准入降级');

await test('runDetachedWebhookWork 缺失时 WARN 而非静默', () => {
  assert.ok(
    read('src/features/detached-webhook-work.ts').includes('runDetachedWebhookWork is missing'),
    '上游改名/移除原语时必须留痕，否则修复无声失效。',
  );
});

// ── features：跨版本稳定常量 / 单一事实源 / 职责不合并 ──

group('features 事实源与职责边界');

await test('批次指纹命名空间跨版本稳定', () => {
  const m = read('src/features/ingress-batcher.ts').match(/const EFFECT_NAMESPACE\s*=\s*'([^']+)'/);
  assert.ok(m, '找不到 EFFECT_NAMESPACE');
  assert.equal(
    m[1],
    'qqbot-group-batch',
    '命名空间变了 ⇒ 升级后幂等守卫认不出旧批次，等于放过一次重复回复。',
  );
});

await test('群模式事实库只被 event-handlers 读写', () => {
  const offenders: string[] = [];
  for (const f of walkSrc()) {
    const rel = relative(ROOT, f);
    if (rel === 'src/features/group-mode-store.ts') continue;
    if (/from\s+['"][^'"]*group-mode-store/.test(readFileSync(f, 'utf8'))) offenders.push(rel);
  }
  assert.deepEqual(
    offenders,
    ['src/gateway/event-handlers.ts'],
    '群三模式由平台决定、插件不可控；事实库只该在事件入口记录一次，别处不得各算各的。',
  );
});

await test('display-mentions 不 import 入站清洗的 mention.ts', () => {
  const src = read('src/features/display-mentions.ts');
  assert.ok(
    !/from\s+['"][^'"]*utils\/mention/.test(src),
    'stripMentions 改的是模型看到的文本，readDisplayMentions 是读取期展示投影——职责不同，不要合并。',
  );
});

await test('room_event 裁决同源：只有注入点与网关入口可调用裁决函数', () => {
  const callers: string[] = [];
  for (const f of walkSrc()) {
    const rel = relative(ROOT, f);
    if (rel === 'src/features/room-event.ts') continue;
    if (/resolveGroupRoomEventPolicy\(/.test(readFileSync(f, 'utf8'))) callers.push(rel);
  }
  assert.deepEqual(
    callers.sort(),
    ['src/gateway/qqbot-gateway.ts', 'src/middleware/policy-injector.ts'],
    '裁决只在 policy-injector（挂 ctx.state）与网关入口发生；dispatch / 中间件链必须读 ctx.state.roomEventPolicy，不得各自重算。',
  );
  for (const rel of ['src/dispatch/dispatch.ts', 'src/gateway/middleware-setup.ts']) {
    assert.ok(
      read(rel).includes('roomEventPolicy'),
      `${rel} 应消费 ctx.state.roomEventPolicy`,
    );
  }
});

// ── 结果 ──

console.log('\n' + '='.repeat(50));
console.log(`测试结果: ${passed} 通过, ${failed} 失败`);
if (failed > 0) {
  console.error('失败用例：');
  for (const name of failedTests) console.error(`  - ${name}`);
  process.exit(1);
}
console.log('全部通过');
