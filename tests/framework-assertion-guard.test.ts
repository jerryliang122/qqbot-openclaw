/**
 * 框架契约断言卫生守卫（issue #136）
 *
 * `src/channel.ts` 曾有两处「双重类型断言」（`as unknown as`）指向框架契约
 * 类型（setupWizard / auth.login）。断言本身无必要，却**主动放弃**了
 * typecheck 对框架契约漂移的把关能力：框架改了签名，插件这边不会红，
 * 契约漂移会静默积累到运行时才炸（且这两处都在启动路径上）。
 *
 * 本守卫锁死「`src/channel.ts` 不再出现双重断言」——
 * 断言一旦成为习惯，真实契约漂移就再也看不见了。
 *
 * 运行方式: npx tsx tests/framework-assertion-guard.test.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

let passed = 0;
let failed = 0;
const failedTests: string[] = [];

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

console.log('\n=== 框架契约断言卫生（issue #136） ===');

const root = join(import.meta.dirname, '..');

await test('src/channel.ts 不含双重类型断言', () => {
  const src = readFileSync(join(root, 'src/channel.ts'), 'utf8');
  const hits = src.match(/as\s+unknown\s+as/g) ?? [];
  assert.equal(
    hits.length,
    0,
    `src/channel.ts 出现 ${hits.length} 处双重类型断言——框架契约必须靠 typecheck 把关`,
  );
});

await test('setupWizard / auth.login 未被类型断言包裹', () => {
  const src = readFileSync(join(root, 'src/channel.ts'), 'utf8');
  assert.match(src, /setupWizard:\s*qqbotSetupWizard\s*,/, 'setupWizard 应直接赋值');
  assert.match(src, /auth:\s*\{\s*login:\s*qqbotLogin\s*\}/, 'auth.login 应直接赋值');
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.log('失败用例:');
  for (const t of failedTests) console.log(`  - ${t}`);
  process.exit(1);
}
