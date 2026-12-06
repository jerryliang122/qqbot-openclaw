/**
 * 审批授权与准入白名单同走共享归一化 回归测试（PR #154 review 意见 3）
 *
 * 背景：`authorizeQQBotApprovalAction` 此前在归一化**之前**用裸
 * `allowFrom.includes('*')` 判通配符——条目写成 `' * '` / `'qqbot:*'` 时，
 * access-control 归一后视为「允许所有来源」，审批侧却既不认通配符、也无条目
 * 可匹配 ⇒ 同一份配置「入站全放行、审批全拒绝」。本文件锁定：
 *
 * 1. 通配符变体（`' * '` / `'qqbot:*'`）→ 开放（与准入一致）；
 * 2. 条目/操作员的变体形态（大写、`qqbot:` 前缀、空白）→ 与准入同判；
 * 3. 「空名单 ⇒ 开放」语义不变；「纯空白条目 ⇒ 不开放」不回归；
 * 4. 未命中仍拒绝。
 *
 * 运行方式: npx tsx tests/approval-allowlist-normalize.test.ts
 */
import assert from 'node:assert/strict';
import { authorizeQQBotApprovalAction } from '../src/features/approval-capability.ts';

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

function cfgWith(allowFrom: unknown): { channels: { qqbot: { allowFrom: unknown } } } {
  return { channels: { qqbot: { allowFrom } } };
}

group('通配符变体（修复目标）');

await test("' * '（带空白通配符）→ 开放，审批与准入同一结论", () => {
  const cfg = cfgWith([' * ']) as never;
  const verdict = authorizeQQBotApprovalAction({
    cfg,
    accountId: 'default',
    senderId: 'TOTALLY-UNKNOWN-OPERATOR',
  });
  assert.deepEqual(verdict, { authorized: true }, '准入放行所有人的配置，审批不得拒绝');
});

await test("'qqbot:*'（带渠道前缀通配符）→ 开放", () => {
  const cfg = cfgWith(['qqbot:*']) as never;
  const verdict = authorizeQQBotApprovalAction({
    cfg,
    accountId: 'default',
    senderId: 'TOTALLY-UNKNOWN-OPERATOR',
  });
  assert.deepEqual(verdict, { authorized: true });
});

group('既有语义不回归');

await test('空名单 ⇒ 开放（open 模式）', () => {
  const cfg = cfgWith([]) as never;
  assert.deepEqual(
    authorizeQQBotApprovalAction({ cfg, accountId: 'default', senderId: 'ANYONE1' }),
    { authorized: true },
  );
});

await test('裸 * 通配 ⇒ 开放（原行为）', () => {
  const cfg = cfgWith(['*']) as never;
  assert.deepEqual(
    authorizeQQBotApprovalAction({ cfg, accountId: 'default', senderId: 'ANYONE1' }),
    { authorized: true },
  );
});

await test('纯空白条目（如 ["   "]）⇒ 不开放（不把无效条目翻转成开放）', () => {
  const cfg = cfgWith(['   ']) as never;
  const verdict = authorizeQQBotApprovalAction({
    cfg,
    accountId: 'default',
    senderId: 'ANYONE1',
  });
  assert.equal(verdict.authorized, false, '与 access-control 的「写了无效条目 ⇒ 拦」口径一致');
});

await test('条目/操作员的变体形态仍命中（大写 / qqbot: 前缀 / 空白）', () => {
  const cfg = cfgWith(['qqbot:ABCDEF0123']) as never;
  assert.deepEqual(
    authorizeQQBotApprovalAction({ cfg, accountId: 'default', senderId: ' abcdef0123 ' }),
    { authorized: true },
    '大写向折叠 + 前缀剥离双向容错（原 allowIncludes 语义）',
  );
  const upper = cfgWith(['ABCDEF0123']) as never;
  assert.deepEqual(
    authorizeQQBotApprovalAction({ cfg: upper, accountId: 'default', senderId: 'QQBOT:abcdef0123' }),
    { authorized: true },
  );
});

await test('未命中 ⇒ 拒绝', () => {
  const cfg = cfgWith(['ABCDEF0123']) as never;
  const verdict = authorizeQQBotApprovalAction({
    cfg,
    accountId: 'default',
    senderId: 'SOMEONE-ELSE',
  });
  assert.equal(verdict.authorized, false);
  assert.match(verdict.reason ?? '', /not authorized/i);
});

await test('无法识别操作者 ⇒ 拒绝', () => {
  const cfg = cfgWith(['*']) as never;
  assert.equal(
    authorizeQQBotApprovalAction({ cfg, accountId: 'default', senderId: null }).authorized,
    false,
    '连来源都没有的点击不能靠通配符放行',
  );
});

// ── 结果 ──

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.log('失败用例:');
  for (const t of failedTests) console.log(`  - ${t}`);
  process.exit(1);
}
