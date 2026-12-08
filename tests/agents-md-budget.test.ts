/**
 * 根 `AGENTS.md` 体积 / 格式守卫
 *
 * 背景：运行时给项目指令（AGENTS.md）的字节预算是有限的，超出部分会被
 * **静默截断**——agent 根本读不到被截掉的那几段。仓库根 AGENTS.md 曾膨胀到
 * 42KB 以上，尾部红线（交互面、部分根级事实、平台能力对照）整段落在截断区，
 * 等于「写了但 agent 看不到」。本文件把「根文件必须保持瘦身」固化成可执行
 * 断言，让下一次膨胀在 CI 就红，而不是等线上事故。
 *
 * 本文件守四条：
 * 1. **体积上限**——根 AGENTS.md 不得超过 18KB（硬上限，留余量；软目标 16KB）。
 * 2. **禁止 `file:line` 引用**——行号必漂移，根文件只写符号或文件路径。
 * 3. **禁止计数型措辞**——「当前 N 个」「N 例」这类数字每次改动都会失真。
 * 4. **被交叉引用的标题仍在**——模块 README 与 docs/agents 都用
 *    `§ Security` / `§ 模块文档层` / `§「出站锚点与配额」` 之类的锚点指回根
 *    文件；重构把标题改名/删掉，那些引用就变成悬空指针。
 *
 * 运行方式: npx tsx tests/agents-md-budget.test.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const AGENTS_PATH = join(ROOT, 'AGENTS.md');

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

// ── 约束常量 ──

/** 硬上限：18KB（留 2KB 余量给正常增补）。软目标 16KB，见 PR 描述。 */
const HARD_LIMIT_BYTES = 18 * 1024;

/** 被交叉引用的标题：模块 README / docs/agents 用它们指回根文件。 */
const REQUIRED_HEADINGS = [
  '## Security',
  '## 文档维护约定',
  '### 模块文档层',
  '## Key gotchas',
  '## Setup commands',
  '## Testing instructions',
  '## PR & commit conventions',
  // 根级红线分节：模块 README 与 docs/agents 用 §「…」指回来
  '### SDK 依赖面',
  '### 配置面与凭据',
  '### Session key 与投递',
  '### 入站 custody',
  '### 入站媒体事实',
  '### 出站锚点与配额',
  '### 群聊与 room_event',
  '### 交互面',
];

const raw = readFileSync(AGENTS_PATH);
const text = raw.toString('utf8');

group('体积上限');

await test(`根 AGENTS.md 字节数 ≤ ${HARD_LIMIT_BYTES}（当前 ${raw.byteLength}）`, () => {
  assert.ok(
    raw.byteLength <= HARD_LIMIT_BYTES,
    `AGENTS.md 已达 ${raw.byteLength} 字节，超过硬上限 ${HARD_LIMIT_BYTES}（${(
      raw.byteLength - HARD_LIMIT_BYTES
    )} 字节超出）。` +
      '根文件超预算 ⇒ 运行时静默截断 ⇒ 尾部红线 agent 读不到。' +
      '把解释/历史/实测搬进 docs/agents/，根文件只留「判据 + 指针」。',
  );
});

group('格式约束');

await test('不含 `file:line` 形式的引用（行号必漂移）', () => {
  const hits = text
    .split('\n')
    .map((line, i) => ({ line: i + 1, text: line }))
    .filter((l) => /\.ts:\d+/.test(l.text));
  assert.ok(
    hits.length === 0,
    `发现 ${hits.length} 处 file:line 引用：\n` +
      hits.map((h) => `  L${h.line}: ${h.text.slice(0, 100)}`).join('\n') +
      '\n根文件只写符号或文件路径，行号写进 docs/agents/ 与模块 README。',
  );
});

await test('不含计数型措辞（「当前 N 个」/「N 例」等）', () => {
  const patterns = [/当前\s*\d+\s*个/, /\d+\s*例/, /\d+\s*个测试/, /\d+\s*个守卫/, /当前\s*\d+\s*篇/];
  const hits: string[] = [];
  text.split('\n').forEach((line, i) => {
    for (const re of patterns) {
      const m = line.match(re);
      if (m) hits.push(`L${i + 1} 「${m[0]}」`);
    }
  });
  assert.ok(
    hits.length === 0,
    `发现 ${hits.length} 处计数型措辞：\n${hits.map((h) => `  ${h}`).join('\n')}\n` +
      '数字每次改动都会失真，改成「全量由 CI 跑」这类表述。',
  );
});

group('交叉引用锚点');

await test('被交叉引用的标题仍然存在', () => {
  const missing = REQUIRED_HEADINGS.filter((h) => !text.includes(h));
  assert.ok(
    missing.length === 0,
    `以下标题被模块 README / docs/agents 用 § 锚点引用，但根文件里已不存在：\n` +
      missing.map((h) => `  - ${h}`).join('\n'),
  );
});

await test('模块文档层索引指向的模块 README 都真实存在', () => {
  const links = [...text.matchAll(/\]\((src\/[^)]+\.md)\)/g)].map((m) => m[1]);
  assert.ok(links.length > 0, '模块文档层索引应至少有一条模块 README 链接');
  for (const rel of new Set(links)) {
    assert.ok(
      readFileSync(join(ROOT, rel), 'utf8').length > 0,
      `索引指向的 ${rel} 不存在或为空`,
    );
  }
});

// ── 结果 ──

console.log('\n' + '='.repeat(50));
console.log(`测试结果: ${passed} 通过, ${failed} 失败`);
if (failed > 0) {
  console.log('失败用例：');
  for (const name of failedTests) console.log(`  - ${name}`);
  process.exit(1);
}
console.log('全部通过');
