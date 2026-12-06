/**
 * inline-buttons allowlist 白名单的裸 `qqbot:<id>` 前缀一致性 回归测试
 * （PR #154 review 意见 4）
 *
 * 背景：账号用 inline-buttons 的 `allowlist` scope 时，白名单匹配走
 * `isQQBotInlineButtonsEnabledForTarget`（小写向功能开关口径）。准入控制
 * （access-control）接受 `qqbot:<openid>`（无 scope 段）形态的条目，但
 * `normalizeInlineButtonsAllowKey` 只剥 `qqbot:<scope>:` 这种带 scope 段的
 * 前缀 ⇒ 同一份白名单里写 `qqbot:<openid>` 的用户被准入放行、却拿不到
 * 按钮。本文件锁定：裸 `qqbot:` 前缀必须被剥掉，且跨 scope 条目
 * （`qqbot:group:<id>` 对 c2c 目标）仍不得误配，小写向口径不回归。
 *
 * 运行方式: npx tsx tests/allow-from-inline-buttons.test.ts
 */
import assert from 'node:assert/strict';
import { isQQBotInlineButtonsEnabledForTarget } from '../src/config.js';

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

group('裸 qqbot:<id> 条目（无 scope 段）');

await test('c2c：条目写 qqbot:<openid>，目标为裸 id ⇒ 命中（回归锚）', () => {
  const account = { config: { allowFrom: ['qqbot:ABCDEF0123456789'], groupAllowFrom: [] } };
  assert.equal(
    isQQBotInlineButtonsEnabledForTarget('allowlist', 'qqbot:c2c:abcdef0123456789', account),
    true,
    '裸 qqbot: 前缀必须剥掉，否则白名单用户拿不到按钮',
  );
});

await test('群：条目写 qqbot:<groupOpenid>，目标为裸 id ⇒ 命中', () => {
  const account = { config: { allowFrom: [], groupAllowFrom: ['QQBOT:GROUPXYZ9'] } };
  assert.equal(
    isQQBotInlineButtonsEnabledForTarget('allowlist', 'qqbot:group:groupxyz9', account),
    true,
    '裸前缀（含大写形态）对群白名单同样生效',
  );
});

group('既有口径不回归');

await test('大小写折叠（小写向）不变', () => {
  const account = { config: { allowFrom: ['ABCDEF0123456789'], groupAllowFrom: [] } };
  assert.equal(
    isQQBotInlineButtonsEnabledForTarget('allowlist', 'qqbot:c2c:abcdef0123456789', account),
    true,
    '条目大写、目标小写 ⇒ 命中（既有行为）',
  );
});

await test('带 scope 段的条目仍只剥与目标一致的前缀（跨 scope 不误配）', () => {
  const c2cAccount = { config: { allowFrom: ['qqbot:group:GROUPXYZ9'], groupAllowFrom: [] } };
  assert.equal(
    isQQBotInlineButtonsEnabledForTarget('allowlist', 'qqbot:c2c:groupxyz9', c2cAccount),
    false,
    'c2c 目标不得命中 group scope 条目',
  );
  const groupAccount = { config: { allowFrom: [], groupAllowFrom: ['qqbot:group:GROUPXYZ9'] } };
  assert.equal(
    isQQBotInlineButtonsEnabledForTarget('allowlist', 'qqbot:group:groupxyz9', groupAccount),
    true,
    'scope 一致的前缀条目照常命中',
  );
});

await test('通配符与未命中行为不变', () => {
  const wildcard = { config: { allowFrom: ['*'], groupAllowFrom: [] } };
  assert.equal(
    isQQBotInlineButtonsEnabledForTarget('allowlist', 'qqbot:c2c:anyone', wildcard),
    true,
    '裸 * 通配放行不变',
  );
  const miss = { config: { allowFrom: ['qqbot:OTHERUSER1'], groupAllowFrom: [] } };
  assert.equal(
    isQQBotInlineButtonsEnabledForTarget('allowlist', 'qqbot:c2c:someoneelse', miss),
    false,
    '未命中仍拒绝',
  );
});

await test('off / all / dm / group 作用域不受影响', () => {
  const account = { config: { allowFrom: [], groupAllowFrom: [] } };
  assert.equal(isQQBotInlineButtonsEnabledForTarget('off', 'qqbot:c2c:x', account), false);
  assert.equal(isQQBotInlineButtonsEnabledForTarget('all', 'qqbot:c2c:x', account), true);
  assert.equal(isQQBotInlineButtonsEnabledForTarget('dm', 'qqbot:c2c:x', account), true);
  assert.equal(isQQBotInlineButtonsEnabledForTarget('dm', 'qqbot:group:g', account), false);
  assert.equal(isQQBotInlineButtonsEnabledForTarget('group', 'qqbot:group:g', account), true);
});

// ── 结果 ──

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.log('失败用例:');
  for (const t of failedTests) console.log(`  - ${t}`);
  process.exit(1);
}
