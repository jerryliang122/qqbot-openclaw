/**
 * group-merge 日志脱敏守卫（issue #131）
 *
 * 源码级扫描（与 `tests/ingress-queue.test.ts` 的「日志脱敏」组同款）：
 * - **日志拼接处**的群标识必须走 `shortId()`（唯一事实源
 *   `src/utils/redaction.ts`）——不得落完整 openid；
 * - **逻辑键**（批次键 / 冲刷 key / 配置解析入参）必须保持完整 openid
 *   ——脱敏只发生在日志拼接处，不得改逻辑键的值。
 *
 * 行为级断言（真实合批 → 抓日志 → 断言不含完整 openid）在
 * `tests/group-merge.test.ts` 的「日志脱敏」组。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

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

const root = join(import.meta.dirname, '..');
const src = readFileSync(join(root, 'src/features/group-merge.ts'), 'utf8');

group('源码级守卫：group-merge 的群标识脱敏（issue #131）');

await test('日志模板里的 group=${...} 一律 shortId(...) 包裹', () => {
  // 日志模板里出现 `group=${...}` 时必须包 shortId(...)
  const hits = [...src.matchAll(/group=\$\{([^}]+)\}/g)].map((m) => m[1]!);
  assert.ok(hits.length >= 2, `应至少有两处群标识日志（发现 ${hits.length} 处）`);
  for (const expr of hits) {
    assert.ok(
      expr.startsWith('shortId('),
      `日志里的群标识必须走 shortId()（发现 group=\${${expr}}）`,
    );
    assert.ok(
      expr.includes('groupOpenidOf('),
      `群标识应取自 groupOpenidOf()（发现 group=\${${expr}}）`,
    );
  }
});

await test('两处日志脱敏点都在位（merged / dropped）', () => {
  const wrapped = [...src.matchAll(/shortId\(groupOpenidOf\(/g)];
  assert.equal(wrapped.length, 2, `应恰有两处 shortId(groupOpenidOf(...)) 脱敏点，实际 ${wrapped.length}`);
  assert.ok(src.includes('[group-merge] merged'), '缺 merged 日志位');
  assert.ok(src.includes('[group-merge] dropped'), '缺 dropped 日志位');
});

await test('逻辑键 / 配置解析用途未被脱敏（只脱敏日志拼接处）', () => {
  // 批次键：按群（不同发言人同批）——必须是完整 targetId
  assert.ok(
    src.includes('return `qqbot:${item.account.accountId}:group:${item.msg.replyTarget.targetId}`;'),
    '批次键必须仍是完整群 targetId（不得改成 shortId）',
  );
  // 冲刷 key：同上
  assert.ok(
    src.includes('`qqbot:${accountId}:group:${groupOpenid}`'),
    '冲刷 key 必须仍是完整群 openid（不得改成 shortId）',
  );
  // 配置解析 / 旁路判定的入参：同上
  assert.ok(
    src.includes('resolveGroupConfigFromAccount(i.account, groupOpenidOf(i))'),
    '群配置解析入参必须是完整 openid（不得改成 shortId）',
  );
  assert.ok(
    src.includes('groupOpenid: groupOpenidOf(item),'),
    '旁路判定的群标识必须是完整 openid（不得改成 shortId）',
  );
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.log('失败用例：');
  for (const name of failedTests) console.log(`  - ${name}`);
  process.exit(1);
}
