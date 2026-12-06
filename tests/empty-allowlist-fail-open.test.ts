/**
 * 准入白名单空名单 fail-open 守卫（issue #132 选项 B）。
 *
 * 主人裁决：**保留 fail-open 行为不变，只把口径与文档全量对齐**——本文件
 * 的定位是「把当前真实行为锁住，防止被无意改回 fail-closed」，**不是证明
 * 该行为正确**。c2c 侧此前没有行为守卫（群侧在 tests/group-policy-default.test.ts
 * 已有），这里把两侧 × 四种情形补成完整矩阵：
 *
 *   1. 空名单 + allowlist  → 放行（fail-open：默认安装即开放）
 *   2. 空名单 + open       → 放行（open 分支不读名单，无需 allowFrom）
 *   3. 非空名单命中        → 放行（归一化匹配，qqbot: 前缀 / 大小写变体同向）
 *   4. 名单外拒绝          → ctx.stop('access:not_allowlisted')（反向锁：
 *      没有这条，「放行」断言恒真、测不出东西）
 *
 * 附加锁（文档已按事实写明，一并防漂移）：
 *   - open + 非空名单 + 名单外标识 → 仍放行（open 分支在名单判断之前）
 *   - `["qqbot:*"]` 通配变体 → 放行（* 按归一化名单判定）
 *   - `[""]` / `["  "]` 纯空白条目 → 照常拦截（「空」按原始数组长度判定，
 *     归一后无条目不翻转成开放）
 *   - pairing + 空名单 → 放行（长度判断在 pairing store 分支之前 ⇒ 配对挑战被跳过）
 *   - disabled → ctx.stop('access:policy_disabled')（总闸与 fail-open 无关）
 *
 * 叙事层见 docs/agents/config-and-credentials.md §「准入白名单空名单 fail-open」；
 * 结论层见 src/middleware/README.md。
 *
 * 运行方式: npx tsx tests/empty-allowlist-fail-open.test.ts
 */
import { strict as assert } from 'node:assert';

const { dynamicAccessControl } = await import('../src/middleware/access-control.js');
const { _resetAccessNotice } = await import('../src/features/access-notice.js');

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`  ✅ ${name}`);
  } catch (e) {
    failed += 1;
    console.error(`  ❌ ${name}`);
    console.error(`     ${e instanceof Error ? e.message : String(e)}`);
  }
}

// ---------- ctx 构造（同 tests/group-policy-default.test.ts 的形状，扩展到 c2c） ----------

interface Harness {
  ctx: Record<string, unknown>;
  notices: string[];
  getStop: () => string | undefined;
  getNext: () => boolean;
  setNext: (v: boolean) => void;
}

function makeHarness(opts: {
  kind: 'c2c' | 'group';
  policy: Record<string, unknown>;
  senderId?: string;
  groupOpenid?: string;
}): Harness {
  let nextCalled = false;
  let stopReason: string | undefined;
  const notices: string[] = [];
  const senderId = opts.senderId ?? 'STRANGER_OPENID';
  const groupOpenid = opts.groupOpenid ?? 'GRP_OTHER';
  const ctx = {
    message:
      opts.kind === 'group'
        ? { kind: 'group', senderId, groupOpenid }
        : { kind: 'c2c', senderId },
    replyTarget:
      opts.kind === 'group'
        ? { scope: 'group', targetId: groupOpenid, msgId: 'm-1' }
        : { scope: 'c2c', targetId: senderId, msgId: 'm-1' },
    bot: {
      appId: '998877',
      sendText: async (_target: unknown, text: string) => {
        notices.push(text);
      },
    },
    state: { policy: opts.policy },
    stop: (reason: string) => {
      stopReason = reason;
    },
  };
  return {
    ctx,
    notices,
    getStop: () => stopReason,
    getNext: () => nextCalled,
    setNext: (v: boolean) => {
      nextCalled = v;
    },
  };
}

const mw = dynamicAccessControl({ accountId: 'acct-132', getRuntime: () => ({}) });

async function run(h: Harness): Promise<void> {
  await mw(h.ctx as never, (async () => h.setNext(true)) as never);
}

// ============ 1. c2c 侧（此前无行为守卫，#132 补齐） ============

console.log('\n=== 1. c2c ===');

await test('c2c 空名单 + allowlist → 放行（fail-open：默认安装即开放）', async () => {
  _resetAccessNotice();
  const h = makeHarness({ kind: 'c2c', policy: { c2cMode: 'allowlist', allowFrom: [] } });
  await run(h);
  assert.equal(h.getStop(), undefined, '不得 ctx.stop');
  assert.equal(h.getNext(), true, 'next() 必须被调用');
  assert.equal(h.notices.length, 0, '空名单放行不得触发回告');
});

await test('c2c 空名单 + open → 放行（open 分支）', async () => {
  _resetAccessNotice();
  const h = makeHarness({ kind: 'c2c', policy: { c2cMode: 'open', allowFrom: [] } });
  await run(h);
  assert.equal(h.getStop(), undefined);
  assert.equal(h.getNext(), true);
  assert.equal(h.notices.length, 0);
});

await test('c2c open + 非空名单 + 名单外 sender → 仍放行（open 不读名单——manifest「open 需 allowFrom」旧文案的反事实）', async () => {
  _resetAccessNotice();
  const h = makeHarness({
    kind: 'c2c',
    policy: { c2cMode: 'open', allowFrom: ['USER_OK'] },
    senderId: 'STRANGER_OPENID',
  });
  await run(h);
  assert.equal(h.getStop(), undefined);
  assert.equal(h.getNext(), true);
  assert.equal(h.notices.length, 0);
});

await test('c2c 非空名单命中（qqbot: 前缀变体条目）→ 放行', async () => {
  _resetAccessNotice();
  const h = makeHarness({
    kind: 'c2c',
    policy: { c2cMode: 'allowlist', allowFrom: ['qqbot:user_ok'] },
    senderId: 'USER_OK',
  });
  await run(h);
  assert.equal(h.getStop(), undefined);
  assert.equal(h.getNext(), true);
  assert.equal(h.notices.length, 0);
});

await test('反向锁（c2c）：非空名单未命中 → access:not_allowlisted（证明放行断言非恒真）', async () => {
  _resetAccessNotice();
  const h = makeHarness({
    kind: 'c2c',
    policy: { c2cMode: 'allowlist', allowFrom: ['USER_OK'] },
    senderId: 'STRANGER_OPENID',
  });
  await run(h);
  assert.equal(h.getNext(), false, '未命中不得放行');
  assert.equal(h.getStop(), 'access:not_allowlisted');
  assert.equal(h.notices.length, 1, 'c2c 恒回告（含自身 OpenID 的诊断提示）');
});

await test('c2c 通配变体 ["qqbot:*"] → 任意 sender 放行（* 按归一化名单判定）', async () => {
  _resetAccessNotice();
  const h = makeHarness({
    kind: 'c2c',
    policy: { c2cMode: 'allowlist', allowFrom: ['qqbot:*'] },
    senderId: 'STRANGER_OPENID',
  });
  await run(h);
  assert.equal(h.getStop(), undefined);
  assert.equal(h.getNext(), true);
  assert.equal(h.notices.length, 0);
});

await test('反向锁（c2c）：纯空白条目 ["", "  "] 不算空 → 照常拦截（防「写了条目就安全」误判）', async () => {
  _resetAccessNotice();
  const h = makeHarness({
    kind: 'c2c',
    policy: { c2cMode: 'allowlist', allowFrom: ['', '  '] },
    senderId: 'STRANGER_OPENID',
  });
  await run(h);
  assert.equal(h.getNext(), false, '纯空白条目归一后无条目，不得翻转成开放');
  assert.equal(h.getStop(), 'access:not_allowlisted');
});

await test('c2c pairing + 空名单 → 放行（fail-open 在 pairing store 分支之前，配对挑战被跳过）', async () => {
  _resetAccessNotice();
  const h = makeHarness({ kind: 'c2c', policy: { c2cMode: 'pairing', allowFrom: [] } });
  await run(h);
  assert.equal(h.getStop(), undefined, '空名单 fail-open 短路 pairing，不得进入配对挑战');
  assert.equal(h.getNext(), true);
});

await test('c2c disabled → access:policy_disabled（总闸，与 fail-open 无关）', async () => {
  _resetAccessNotice();
  const h = makeHarness({ kind: 'c2c', policy: { c2cMode: 'disabled', allowFrom: [] } });
  await run(h);
  assert.equal(h.getNext(), false);
  assert.equal(h.getStop(), 'access:policy_disabled');
});

// ============ 2. 群侧（group-policy-default 已有默认值守卫，此处补齐四情形矩阵） ============

console.log('\n=== 2. group ===');

await test('群空名单 + allowlist → 放行（fail-open）', async () => {
  _resetAccessNotice();
  const h = makeHarness({ kind: 'group', policy: { groupMode: 'allowlist', groupAllowFrom: [] } });
  await run(h);
  assert.equal(h.getStop(), undefined);
  assert.equal(h.getNext(), true);
  assert.equal(h.notices.length, 0, '空名单放行不得触发回告');
});

await test('群空名单 + open → 放行（open 分支）', async () => {
  _resetAccessNotice();
  const h = makeHarness({ kind: 'group', policy: { groupMode: 'open', groupAllowFrom: [] } });
  await run(h);
  assert.equal(h.getStop(), undefined);
  assert.equal(h.getNext(), true);
});

await test('群 open + 非空名单 + 名单外群 → 仍放行（open 不读名单）', async () => {
  _resetAccessNotice();
  const h = makeHarness({
    kind: 'group',
    policy: { groupMode: 'open', groupAllowFrom: ['GRP_OK'] },
    groupOpenid: 'GRP_OTHER',
  });
  await run(h);
  assert.equal(h.getStop(), undefined);
  assert.equal(h.getNext(), true);
});

await test('群非空名单命中（qqbot: 前缀变体条目，群 openid 大小写变体）→ 放行', async () => {
  _resetAccessNotice();
  const h = makeHarness({
    kind: 'group',
    policy: { groupMode: 'allowlist', groupAllowFrom: ['qqbot:GRP_OK'] },
    groupOpenid: 'grp_ok',
  });
  await run(h);
  assert.equal(h.getStop(), undefined);
  assert.equal(h.getNext(), true);
});

await test('反向锁（群）：非空名单未命中 → access:not_allowlisted', async () => {
  _resetAccessNotice();
  const h = makeHarness({
    kind: 'group',
    policy: { groupMode: 'allowlist', groupAllowFrom: ['GRP_OK'] },
    groupOpenid: 'GRP_OTHER',
  });
  await run(h);
  assert.equal(h.getNext(), false, '未命中不得放行');
  assert.equal(h.getStop(), 'access:not_allowlisted');
});

await test('反向锁（群）：纯空白条目 ["", "  "] 不算空 → 照常拦截', async () => {
  _resetAccessNotice();
  const h = makeHarness({
    kind: 'group',
    policy: { groupMode: 'allowlist', groupAllowFrom: ['', '  '] },
    groupOpenid: 'GRP_OTHER',
  });
  await run(h);
  assert.equal(h.getNext(), false);
  assert.equal(h.getStop(), 'access:not_allowlisted');
});

await test('群 disabled → access:policy_disabled', async () => {
  _resetAccessNotice();
  const h = makeHarness({ kind: 'group', policy: { groupMode: 'disabled', groupAllowFrom: [] } });
  await run(h);
  assert.equal(h.getNext(), false);
  assert.equal(h.getStop(), 'access:policy_disabled');
});

console.log(`\n通过 ${passed} / 失败 ${failed}`);
if (failed > 0) process.exit(1);
