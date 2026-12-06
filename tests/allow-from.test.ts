/**
 * allowFrom 白名单归一化单一事实源 回归测试（issue #134）
 *
 * 覆盖：
 * 1. `normalizeAllowFromEntry` / `normalizeAllowFromList` 的变体归一
 *    （大写 openid / `qqbot:` 前缀 / 空白 / 小写裸串 / 通配 / 数字）；
 * 2. 插件侧归一化与 `channel.ts` 的 `formatAllowFrom` 钩子（core 消费的
 *    契约面）**同向同结果**——这是「插件中间件与 core 面结论一致」的锚；
 * 3. `dynamicAccessControl` 端到端：配置写成变体形态时中间件放行
 *    （修复前精确匹配会拦下）、名单外仍拒绝、空名单 / 通配语义不变。
 *
 * 运行方式: npx tsx tests/allow-from.test.ts
 */
import assert from 'node:assert/strict';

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

// ── 被测模块 ──

const { normalizeAllowFromEntry, normalizeAllowFromList } = await import('../src/utils/allow-from.js');
const { dynamicAccessControl } = await import('../src/middleware/access-control.js');
const { _resetAccessNotice } = await import('../src/features/access-notice.js');
const { qqbotPlugin } = await import('../src/channel.js');

// ── 归一化单元 ──

group('normalizeAllowFromEntry：变体归一');

await test('小写裸 openid（平台真实形态）恒等', () => {
  assert.equal(normalizeAllowFromEntry('abcdefghijklmnopqrstuvwxyz012345'), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ012345');
});

await test('大写 openid 折叠后与小写同键', () => {
  assert.equal(normalizeAllowFromEntry('ABCDEF0123456789'), normalizeAllowFromEntry('abcdef0123456789'));
});

await test('qqbot: 前缀剥离（前缀大小写不敏感）', () => {
  assert.equal(normalizeAllowFromEntry('qqbot:abcdef01'), normalizeAllowFromEntry('abcdef01'));
  assert.equal(normalizeAllowFromEntry('QQBOT:abcdef01'), normalizeAllowFromEntry('abcdef01'));
  assert.equal(normalizeAllowFromEntry('QqBoT:abcdef01'), normalizeAllowFromEntry('abcdef01'));
});

await test('首尾空白 trim', () => {
  assert.equal(normalizeAllowFromEntry('  abcdef01  '), normalizeAllowFromEntry('abcdef01'));
  assert.equal(normalizeAllowFromEntry('\tabcdef01\n'), normalizeAllowFromEntry('abcdef01'));
});

await test('复合变体（前缀 + 大写 + 空白）一次归到位', () => {
  assert.equal(normalizeAllowFromEntry('  QQBOT:ABCDEF01 '), normalizeAllowFromEntry('abcdef01'));
});

await test('通配 * 与数字条目', () => {
  assert.equal(normalizeAllowFromEntry('*'), '*');
  assert.equal(normalizeAllowFromEntry('  *  '), '*');
  assert.equal(normalizeAllowFromEntry(12345), '12345');
});

await test('空值 / 纯空白 → 空串（丢弃语义由调用方决定）', () => {
  assert.equal(normalizeAllowFromEntry(''), '');
  assert.equal(normalizeAllowFromEntry('   '), '');
  assert.equal(normalizeAllowFromEntry(null), '');
  assert.equal(normalizeAllowFromEntry(undefined), '');
});

group('normalizeAllowFromList：整表归一');

await test('逐条归一并丢弃空条目', () => {
  assert.deepEqual(
    normalizeAllowFromList([' abcdef01 ', 'QQBOT:X1', '   ', 'x2']),
    normalizeAllowFromList(['abcdef01', 'x1', 'X2']),
  );
});

await test('null / undefined → 空数组', () => {
  assert.deepEqual(normalizeAllowFromList(null), []);
  assert.deepEqual(normalizeAllowFromList(undefined), []);
});

// ── 与 core 消费的 formatAllowFrom 钩子同向（一致性锚）──

group('与 channel.ts formatAllowFrom 钩子语义一致');

await test('同一组变体条目：插件归一化 === 钩子产物', () => {
  const hook = (qqbotPlugin as any).config?.formatAllowFrom;
  assert.equal(typeof hook, 'function', 'qqbotPlugin.config.formatAllowFrom 必须可访问');
  const variants = [' abcdef01 ', 'QQBOT:X1', 'x2', 42, '*'];
  assert.deepEqual(
    normalizeAllowFromList(variants),
    hook({ cfg: {}, allowFrom: variants }),
    '插件侧比对口径必须与 core 消费的钩子同向同结果',
  );
});

// ── dynamicAccessControl 端到端 ──

group('dynamicAccessControl：变体配置端到端');

interface MsgOverrides {
  kind?: string;
  senderId?: string;
  groupOpenid?: string;
}

function makeCtx(policy: Record<string, unknown>, msg: MsgOverrides = {}) {
  const sent: Array<{ target: unknown; text: string }> = [];
  let stopReason: string | undefined;
  let nextCalled = false;
  const senderId = msg.senderId ?? 'SENDER_OUT_OF_LIST';
  const isGroup = (msg.kind ?? 'c2c') === 'group';
  const targetId = isGroup ? (msg.groupOpenid ?? 'GRP_OUT_OF_LIST') : senderId;

  const ctx = {
    message: { kind: msg.kind ?? 'c2c', senderId, ...msg },
    replyTarget: { scope: isGroup ? 'group' : 'c2c', targetId, msgId: 'm-1' },
    bot: {
      appId: '998877',
      sendText: async (target: unknown, text: string) => {
        sent.push({ target, text });
      },
    },
    state: { policy },
    log: {
      info: () => {},
      warn: () => {},
      error: () => {},
      debug: () => {},
    },
    stop: (reason: string) => {
      stopReason = reason;
    },
  };
  return { ctx, sent, getStop: () => stopReason, getNext: () => nextCalled, setNext: (v: boolean) => { nextCalled = v; } };
}

const mw = dynamicAccessControl({ accountId: 'acct-allowfrom', getRuntime: () => ({}) });

const LOWER = 'abcdefgh0123456789abcdef01234567';

async function runCase(policy: Record<string, unknown>, msg: MsgOverrides) {
  _resetAccessNotice();
  const h = makeCtx(policy, msg);
  await mw(h.ctx as never, (async () => h.setNext(true)) as never);
  return h;
}

await test('名单写大写 openid，发送者小写裸串 → 放行（修复前被精确匹配拦下）', async () => {
  const h = await runCase({ c2cMode: 'allowlist', allowFrom: [LOWER.toUpperCase()] }, { senderId: LOWER });
  assert.equal(h.getNext(), true, '归一化后大写条目必须命中小写 openid');
  assert.equal(h.getStop(), undefined);
  assert.equal(h.sent.length, 0);
});

await test('名单写 qqbot: 前缀条目，发送者裸串 → 放行', async () => {
  const h = await runCase({ c2cMode: 'allowlist', allowFrom: [`qqbot:${LOWER}`] }, { senderId: LOWER });
  assert.equal(h.getNext(), true);
  assert.equal(h.getStop(), undefined);
});

await test('名单条目带空白，发送者裸串 → 放行', async () => {
  const h = await runCase({ c2cMode: 'allowlist', allowFrom: [`  ${LOWER}  `] }, { senderId: LOWER });
  assert.equal(h.getNext(), true);
  assert.equal(h.getStop(), undefined);
});

await test('名单小写裸串（基线形态）→ 放行，行为不变', async () => {
  const h = await runCase({ c2cMode: 'allowlist', allowFrom: [LOWER] }, { senderId: LOWER });
  assert.equal(h.getNext(), true);
  assert.equal(h.getStop(), undefined);
});

await test('名单外发送者 → 仍拒绝（拦截 + 回告，归一化不放宽边界）', async () => {
  const outsider = 'ffffffff00000000ffffffff00000000';
  const h = await runCase({ c2cMode: 'allowlist', allowFrom: [LOWER.toUpperCase()] }, { senderId: outsider });
  assert.equal(h.getNext(), false, '名单外必须拦截');
  assert.equal(h.getStop(), 'access:not_allowlisted');
  assert.equal(h.sent.length, 1, 'c2c 恒回告');
});

await test('群：groupAllowFrom 写变体形态 → 放行', async () => {
  const g = 'bbbb2222abcdabcdabcdabcdabcdabcd';
  const h = await runCase(
    { groupMode: 'allowlist', groupAllowFrom: [`QQBOT:${g.toUpperCase()}`] },
    { kind: 'group', groupOpenid: g },
  );
  assert.equal(h.getNext(), true);
  assert.equal(h.getStop(), undefined);
});

await test('群：名单外群 → 仍拒绝', async () => {
  const g = 'cccc3333abcdabcdabcdabcdabcdabcd';
  const h = await runCase(
    { groupMode: 'allowlist', groupAllowFrom: ['dddd4444abcdabcdabcdabcdabcdabcd'] },
    { kind: 'group', groupOpenid: g },
  );
  assert.equal(h.getNext(), false);
  assert.equal(h.getStop(), 'access:not_allowlisted');
});

await test('带空白的通配 `* ` → 放行（通配判定同样走归一化）', async () => {
  const h = await runCase({ c2cMode: 'allowlist', allowFrom: [' * '] }, { senderId: 'anyone' });
  assert.equal(h.getNext(), true);
  assert.equal(h.getStop(), undefined);
});

await test('空名单 → 放行（开放语义不变）', async () => {
  const h = await runCase({ c2cMode: 'allowlist', allowFrom: [] }, { senderId: 'anyone' });
  assert.equal(h.getNext(), true);
  assert.equal(h.getStop(), undefined);
});

// ── 结果 ──

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.log('失败用例:');
  for (const t of failedTests) console.log(`  - ${t}`);
  process.exit(1);
}
