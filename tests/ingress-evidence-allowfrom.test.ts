/**
 * ingress evidence 白名单归一化测试 — PR #154 review（custody 变体条目意见）
 *
 * 背景：`qqbotIngressIdentity.normalize` 原为 trim-only，core resolver 对
 * **条目与 subject 两侧**同用该钩子做精确字符串比对 ⇒ 白名单条目写成大写 /
 * 带 `qqbot:` 前缀等变体时被判 not-allowlisted ⇒ 该轮次缺 custody
 * （openclaw >= 2026.11.5 下 sessions_spawn 可能失败）。修复后 normalize 走
 * utils/allow-from.ts 的单一归一化（trim → 剥前缀 → 大写折叠），两侧同向。
 *
 * 锁定的契约：
 * 1. identity.normalize 与 dynamicAccessControl 同口径（trim/剥前缀/大写折叠，
 *    空值 → null；通配 `*` 原样保留）——resolver 对条目/subject 两侧同用。
 * 2. mapIngressPolicy（allowlist 分支）：
 *    - 条目归一化随行（变体条目折叠成平台原始形态）；
 *    - 通配判定基于归一化名单（`'qqbot:*'` / `' * '` 同样折叠 open + ['*']）；
 *    - 「空名单 ⇒ 开放」的长度判断基于**原始**名单：纯空白条目不得翻转成
 *      开放（与 access-control / approval-capability 口径一致）。
 * 3. 端到端（resolve 桩忠实复刻 core dist 语义）：变体条目 / subject 变体 /
 *    通配变体都给出 custody；未命中照旧降级不阻断；`subject.stableId` 契约
 *    不受 normalize 影响（原始 sender id 原样透传）。
 *
 * 运行方式: npx tsx tests/ingress-evidence-allowfrom.test.ts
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

// ── 真实模块 ──

const { getAdapters, _resetAdaptersCache } = await import('../src/adapter/resolve.ts');
const { mapIngressPolicy, resolveIngressEvidence } = await import('../src/dispatch/ingress-evidence.ts');

// ── 桩 ──

function makeIngressRuntime(resolve: (params: any) => Promise<any>) {
  return {
    version: 'test',
    channel: {
      inbound: {
        buildContext: (params: any) => ({ ...params }),
        ingress: { resolve },
      },
    },
  } as any;
}

/**
 * core dist（runtime-DHCpdEJp.mjs）匹配语义的忠实复刻，用于验证「改动后
 * resolver 真的会放行」。逐字对齐：
 * - normalizeFieldValue：entry → `normalizeEntry ?? normalize`；subject →
 *   `normalizeSubject ?? normalize`；产物再 trim（core 侧兜底）；
 * - isWildcardEntry 默认 `e === '*'`，作用于 trim 后的**原始**条目；
 * - dm：allowlist 命中 ⇒ allow；open ⇒ hasWildcard 或命中 ⇒ allow。
 * 桩从入参读 identity（即被测模块的 qqbotIngressIdentity），因此 normalize
 * 的修复/回归都会直接反映在裁决上。
 */
function normalizeFieldValue(field: any, raw: string, side: 'entry' | 'subject'): string | null {
  const fn = side === 'entry' ? (field.normalizeEntry ?? field.normalize) : (field.normalizeSubject ?? field.normalize);
  const v = fn ? fn(raw) : raw;
  return v == null ? null : v.trim() || null;
}

function makeCoreFaithfulResolve(captured: any[], decisions: string[]) {
  return async (p: any) => {
    captured.push(p);
    const identity = p.identity.primary;
    const rawEntries: string[] = Array.isArray(p.allowFrom) ? p.allowFrom : [];
    const hasWildcard = rawEntries.map((e: string) => e.trim()).includes('*');
    const entries = rawEntries
      .map((e: string) => normalizeFieldValue(identity, e, 'entry'))
      .filter((e: string | null): e is string => e !== null);
    const subject = normalizeFieldValue(identity, String(p.subject.stableId), 'subject');
    let allowed: boolean;
    let reasonCode: string;
    if (p.policy.dmPolicy === 'open') {
      allowed = hasWildcard || entries.includes(subject);
      reasonCode = allowed ? (hasWildcard ? 'dm_policy_open' : 'dm_policy_allowlisted') : 'dm_policy_not_allowlisted';
    } else {
      allowed = entries.includes(subject);
      reasonCode = allowed ? 'dm_policy_allowlisted' : 'dm_policy_not_allowlisted';
    }
    decisions.push(`${allowed ? 'dispatch' : 'drop'}/${reasonCode}`);
    return {
      ingress: { admission: allowed ? 'dispatch' : 'drop', reasonCode },
      senderAccess: { allowed, reasonCode },
    };
  };
}

async function runEvidence(policy: { c2cMode: string; allowFrom: string[] }, subjectId: string) {
  _resetAdaptersCache();
  const captured: any[] = [];
  const decisions: string[] = [];
  const result = await resolveIngressEvidence({
    adapters: getAdapters(makeIngressRuntime(makeCoreFaithfulResolve(captured, decisions))),
    route: { sessionKey: `agent:main:qqbot:direct:${subjectId}` },
    accountId: 'acc-1',
    messageId: 'MSG_1',
    isGroup: false,
    peerId: subjectId,
    inboundEventKind: 'user_request',
    participants: [subjectId],
    policy: { isGroup: false, ...policy },
  } as any);
  return { result, captured, decision: decisions[0] ?? 'resolver-not-called' };
}

// ── 1. identity.normalize 契约（两侧同向） ──

group('identity.normalize: 与 dynamicAccessControl 同口径（trim → 剥 qqbot: → 大写折叠）');

await test('identity 形状：normalize 挂在 primary 下（defineStableChannelIngressIdentity 返回形态）', async () => {
  const { captured } = await runEvidence({ c2cMode: 'allowlist', allowFrom: ['USER_ABC123'] }, 'USER_ABC123');
  assert.equal(captured[0].identity?.primary?.key, 'qqbot-openid');
  assert.equal(typeof captured[0].identity?.primary?.normalize, 'function');
});

await test('条目侧变体折叠：前缀 / 大小写 / 空白 / 纯空白 / 空串 / 通配', async () => {
  // 从被测模块的真实 identity 取 normalize（经一次最小 resolve 采集入参）
  const { captured } = await runEvidence({ c2cMode: 'allowlist', allowFrom: ['USER_ABC123'] }, 'USER_ABC123');
  const n = captured[0].identity?.primary?.normalize as ((v: string) => string | null | undefined) | undefined;
  assert.ok(typeof n === 'function', 'normalize 钩子必须存在');
  assert.equal(n!('qqbot:user_1'), 'USER_1', '剥 qqbot: 前缀 + 大写折叠');
  assert.equal(n!('user_1'), 'USER_1', '大写折叠（与 access-control 同向）');
  assert.equal(n!('  USER_1  '), 'USER_1', 'trim');
  assert.equal(n!('   '), null, '纯空白 → null（不可用身份值）');
  assert.equal(n!(''), null, '空串 → null');
  assert.equal(n!('*'), '*', '通配星号原样保留（core 默认 isWildcardEntry 依赖它）');
});

await test('subject 侧同向：resolver 收到原始 stableId，normalize 只作用于比对值', async () => {
  const { captured, result } = await runEvidence({ c2cMode: 'allowlist', allowFrom: ['USER_ABC123'] }, 'qqbot:user_abc123');
  assert.ok(result, 'subject 变体在两侧同向折叠后应命中');
  assert.equal(captured[0].subject.stableId, 'qqbot:user_abc123', 'stableId 契约：原始 sender id 原样透传，不被 normalize 改写');
});

// ── 2. mapIngressPolicy（allowlist 分支） ──

group('mapIngressPolicy: 通配判定走归一化名单；空名单长度判断走原始名单');

await test('变体条目归一随行：qqbot: 前缀 / 大写 / 空白混合 → allowlist + 归一名单', () => {
  const mapped = mapIngressPolicy({ isGroup: false, c2cMode: 'allowlist', allowFrom: ['qqbot:user_1', '  USER_2  ', 'user_3'] });
  assert.equal(mapped!.dmPolicy, 'allowlist');
  assert.deepEqual(mapped!.allowFrom, ['USER_1', 'USER_2', 'USER_3'], '条目与 identity.normalize 同向折叠');
});

await test("通配变体 'qqbot:*' → open + [\"*\"]（改动前 not-allowlisted 丢 custody）", () => {
  const mapped = mapIngressPolicy({ isGroup: false, c2cMode: 'allowlist', allowFrom: ['qqbot:*'] });
  assert.equal(mapped!.dmPolicy, 'open');
  assert.deepEqual(mapped!.allowFrom, ['*'], 'core hasWildcard 必须成立');
});

await test("带空白通配 ' * ' → open + [\"*\"]（回归既有语义）", () => {
  const mapped = mapIngressPolicy({ isGroup: false, c2cMode: 'allowlist', allowFrom: [' * '] });
  assert.equal(mapped!.dmPolicy, 'open');
  assert.deepEqual(mapped!.allowFrom, ['*']);
});

await test('空名单 [] → open + ["*"]（既有语义保持：默认配置不得丢 custody）', () => {
  const mapped = mapIngressPolicy({ isGroup: false, c2cMode: 'allowlist', allowFrom: [] });
  assert.equal(mapped!.dmPolicy, 'open');
  assert.deepEqual(mapped!.allowFrom, ['*']);
});

await test('纯空白条目 ["   "] → 不翻转成 open（对齐 access-control / approval-capability 的 raw 长度判空）', () => {
  const mapped = mapIngressPolicy({ isGroup: false, c2cMode: 'allowlist', allowFrom: ['   '] });
  assert.equal(mapped!.dmPolicy, 'allowlist', '写了无效条目 ≠ 空名单，不得开放');
  assert.deepEqual(mapped!.allowFrom, [], '归一后无有效条目：如实反射「无人可被放行」');
});

await test('非空名单 + 空白噪音（回归）：["A","B"," "] → allowlist + ["A","B"]', () => {
  const mapped = mapIngressPolicy({ isGroup: false, c2cMode: 'allowlist', allowFrom: ['A', 'B', ' '] });
  assert.equal(mapped!.dmPolicy, 'allowlist');
  assert.deepEqual(mapped!.allowFrom, ['A', 'B']);
});

// ── 3. 端到端（core 忠实桩）：变体不再丢 custody ──

group('resolveIngressEvidence 端到端: core 语义桩下变体条目 / subject 变体 / 通配变体');

await test('条目带 qqbot: 前缀 + subject 原始形态 → custody attached（核心修复场景）', async () => {
  const { result, captured, decision } = await runEvidence(
    { c2cMode: 'allowlist', allowFrom: ['qqbot:USER_ABC123'] },
    'USER_ABC123',
  );
  assert.ok(result, '变体条目不再被判 not-allowlisted 丢 custody');
  assert.ok(decision.startsWith('dispatch/'), `core 桩应裁决 dispatch：${decision}`);
  assert.deepEqual(captured[0].allowFrom, ['USER_ABC123'], '随行条目为归一化形态');
});

await test('条目小写变体 → custody attached（与 access-control 折叠方向一致）', async () => {
  const { result, decision } = await runEvidence(
    { c2cMode: 'allowlist', allowFrom: ['user_abc123'] },
    'USER_ABC123',
  );
  assert.ok(result, '小写条目在两侧同向折叠后命中');
  assert.ok(decision.startsWith('dispatch/'), `core 桩应裁决 dispatch：${decision}`);
});

await test('subject 变体（前缀+小写）+ 条目精确 → custody attached（两侧同向）', async () => {
  const { result, decision } = await runEvidence(
    { c2cMode: 'allowlist', allowFrom: ['USER_ABC123'] },
    'qqbot:user_abc123',
  );
  assert.ok(result, 'subject 侧同向折叠后命中（只归一条目侧会回归此场景）');
  assert.ok(decision.startsWith('dispatch/'), `core 桩应裁决 dispatch：${decision}`);
});

await test("通配变体 'qqbot:*' 端到端 → open 折叠 + hasWildcard ⇒ dispatch", async () => {
  const { result, captured, decision } = await runEvidence(
    { c2cMode: 'allowlist', allowFrom: ['qqbot:*'] },
    'USER_ABC123',
  );
  assert.ok(result, '通配变体按通配生效');
  assert.equal(captured[0].policy.dmPolicy, 'open');
  assert.deepEqual(captured[0].allowFrom, ['*']);
  assert.equal(decision, 'dispatch/dm_policy_open');
});

await test('纯空白条目端到端 → evidence undefined（如实反射 access-control 的拒绝口径），不抛', async () => {
  const { result, captured } = await runEvidence(
    { c2cMode: 'allowlist', allowFrom: ['   '] },
    'USER_ABC123',
  );
  assert.equal(result, undefined, '写无效条目的配置等同「无人可放行」，evidence 降级（不阻断派发）');
  assert.equal(captured[0].policy.dmPolicy, 'allowlist');
});

await test('名单未命中（回归）：evidence 照旧降级 undefined 且不抛（失败不阻断派发）', async () => {
  const { result, decision } = await runEvidence(
    { c2cMode: 'allowlist', allowFrom: ['OTHER_USER'] },
    'USER_ABC123',
  );
  assert.equal(result, undefined);
  assert.equal(decision, 'drop/dm_policy_not_allowlisted');
});

await test('精确书写（回归对照）：改动后行为不变', async () => {
  const { result, decision } = await runEvidence(
    { c2cMode: 'allowlist', allowFrom: ['USER_ABC123'] },
    'USER_ABC123',
  );
  assert.ok(result);
  assert.equal(decision, 'dispatch/dm_policy_allowlisted');
});

// ── 汇总 ──

console.log(`\n${passed} passed, ${failed} failed${failedTests.length ? `: ${failedTests.join(', ')}` : ''}`);
if (failed > 0) process.exit(1);
