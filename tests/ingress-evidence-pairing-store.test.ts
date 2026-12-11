/**
 * ingress resolver 配对存储读取测试 — issue #197
 *
 * 背景：`dmPolicy: pairing` 下，已通过配对存储批准的发送者，此前在 ingress
 * resolver 侧被判未准入（`dm_policy_pairing_required`）⇒ 插件丢弃 admission
 * evidence ⇒ 丢失 Gateway custody（openclaw >= 2026.11.5 的 sessions_spawn
 * 派发守卫会拒绝该轮的子代理派发）。根因：resolver 调用既没传
 * `readStoreAllowFrom` 也没传 `useDefaultPairingStore`，框架读不到配对存储；
 * 而插件自己的中间件（access-control 的 checkPairingMode）**是**读配对存储的
 * ⇒ 两侧口径分叉：中间件放行 → resolver 判不准入。
 *
 * 修复：resolver 调用携带 `readStoreAllowFrom`，缺省实现与 checkPairingMode
 * 同源（同一个 `getPairingApi().readAllowFromStore`）。
 *
 * 锁定的契约（core dist 语义忠实复刻）：
 * 1. `readChannelIngressStoreAllowFrom` 自门控：只在 direct + 非
 *    allowlist/open（= pairing）调用 reader（其余短路为空、自带 catch）；
 * 2. `senderGateForDirect`：pairing 且 pairingStore 名单命中 ⇒
 *    `dispatch/dm_policy_allowlisted`；未命中 ⇒ `dm_policy_pairing_required`
 *    （不放松准入）；名单归一化与 identity.normalize 两侧同向；
 * 3. reader 抛错 ⇒ 名单为空 ⇒ 照旧降级，不阻断派发；
 * 4. 生产缺省 reader 与 `getPairingApi().readAllowFromStore` 同源同参。
 *
 * 运行方式: npx tsx tests/ingress-evidence-pairing-store.test.ts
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
const { resolveIngressEvidence } = await import('../src/dispatch/ingress-evidence.ts');
const { getPairingApi } = await import('../src/adapter/pairing.ts');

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

function normalizeFieldValue(field: any, raw: string, side: 'entry' | 'subject'): string | null {
  const fn = side === 'entry' ? (field.normalizeEntry ?? field.normalize) : (field.normalizeSubject ?? field.normalize);
  const v = fn ? fn(raw) : raw;
  return v == null ? null : v.trim() || null;
}

/**
 * core dist（store-allow-from-DARKH2wm.mjs + runtime-DHCpdEJp.mjs）语义的
 * 忠实复刻。逐字对齐：
 * - readChannelIngressStoreAllowFrom：direct 且 dmPolicy 非 allowlist/open
 *   才调 reader；`await reader({channelId, accountId, dmPolicy}).catch(()=>[])`；
 * - senderGateForDirect：disabled → 拒；open → 通配/命中 ⇒ allow；dm 名单命中
 *   ⇒ allow；pairing 且 store 名单命中 ⇒ allow；pairing 且 mayPair ⇒
 *   `dm_policy_pairing_required`。
 * 名单归一化与被测模块的 identity.normalize 两侧同向（修复/回归直接反映在裁决）。
 */
function makeCoreFaithfulResolve(captured: any[], decisions: string[], readerCalls: any[]) {
  return async (p: any) => {
    captured.push(p);
    const identity = p.identity.primary;

    // ── readChannelIngressStoreAllowFrom（core 自门控）──
    let storeNames: string[] = [];
    if (p.conversation.kind === 'direct' && p.policy.dmPolicy !== 'allowlist' && p.policy.dmPolicy !== 'open') {
      try {
        const raw = await p.readStoreAllowFrom?.({
          channelId: p.channelId,
          accountId: p.accountId,
          dmPolicy: p.policy.dmPolicy,
        });
        readerCalls.push({ channelId: p.channelId, accountId: p.accountId, dmPolicy: p.policy.dmPolicy, raw });
        storeNames = (raw ?? []) as string[];
      } catch {
        storeNames = [];
      }
    }

    // ── senderGateForDirect ──
    const rawEntries: string[] = Array.isArray(p.allowFrom) ? p.allowFrom : [];
    const dmEntries = rawEntries
      .map((e: string) => normalizeFieldValue(identity, e, 'entry'))
      .filter((e: string | null): e is string => e !== null);
    const hasWildcard = rawEntries.map((e: string) => e.trim()).includes('*');
    const storeEntries = storeNames
      .map((e: string) => normalizeFieldValue(identity, e, 'entry'))
      .filter((e: string | null): e is string => e !== null);
    const subject = normalizeFieldValue(identity, String(p.subject.stableId), 'subject');

    let allowed: boolean;
    let reasonCode: string;
    if (p.policy.dmPolicy === 'disabled') {
      allowed = false;
      reasonCode = 'dm_policy_disabled';
    } else if (p.policy.dmPolicy === 'open') {
      allowed = hasWildcard || dmEntries.includes(subject!);
      reasonCode = allowed ? (hasWildcard ? 'dm_policy_open' : 'dm_policy_allowlisted') : 'dm_policy_not_allowlisted';
    } else if (dmEntries.includes(subject!)) {
      allowed = true;
      reasonCode = 'dm_policy_allowlisted';
    } else if (p.policy.dmPolicy === 'pairing' && storeEntries.includes(subject!)) {
      allowed = true;
      reasonCode = 'dm_policy_allowlisted'; // 经 pairingStore 名单放行（n.match.matched 分支）
    } else if (p.policy.dmPolicy === 'pairing' && p.event?.mayPair) {
      allowed = false;
      reasonCode = 'dm_policy_pairing_required';
    } else {
      allowed = false;
      reasonCode = p.policy.dmPolicy === 'pairing' ? 'event_pairing_not_allowed' : 'dm_policy_not_allowlisted';
    }
    decisions.push(`${allowed ? 'dispatch' : 'drop'}/${reasonCode}`);
    return {
      ingress: { admission: allowed ? 'dispatch' : 'drop', reasonCode },
      senderAccess: { allowed, reasonCode },
    };
  };
}

async function runEvidence(opts: {
  policy: { c2cMode: string; allowFrom: string[] };
  subjectId: string;
  injectedReader?: (p: { channelId: string; accountId: string }) => Promise<string[]>;
  isGroup?: boolean;
}) {
  _resetAdaptersCache();
  const captured: any[] = [];
  const decisions: string[] = [];
  const readerCalls: any[] = [];
  const result = await resolveIngressEvidence({
    adapters: getAdapters(makeIngressRuntime(makeCoreFaithfulResolve(captured, decisions, readerCalls))),
    route: { sessionKey: `agent:main:qqbot:${opts.isGroup ? 'group' : 'direct'}:peer-1` },
    accountId: 'acc-1',
    messageId: 'MSG_1',
    isGroup: opts.isGroup ?? false,
    peerId: opts.isGroup ? 'GROUP_1' : opts.subjectId,
    inboundEventKind: 'user_request',
    participants: [opts.subjectId],
    policy: { isGroup: opts.isGroup ?? false, ...opts.policy },
    ...(opts.injectedReader ? { readStoreAllowFrom: opts.injectedReader } : {}),
  } as any);
  return { result, captured, decision: decisions[0] ?? 'resolver-not-called', readerCalls };
}

// ── 1. 契约：resolver 入参携带配对存储 reader ──

group('契约: resolver 入参携带 readStoreAllowFrom（issue #197 修复点）');

await test('resolver 入参含 readStoreAllowFrom 函数（修复前缺失 ⇒ core 读不到配对存储）', async () => {
  const { captured } = await runEvidence({ policy: { c2cMode: 'pairing', allowFrom: [] }, subjectId: 'USER_1' });
  assert.equal(typeof captured[0].readStoreAllowFrom, 'function', 'readStoreAllowFrom 必须随 resolver 调用传入');
});

await test('缺省 reader 与 getPairingApi().readAllowFromStore 同源同参（与 checkPairingMode 一致）', async () => {
  const { captured } = await runEvidence({ policy: { c2cMode: 'pairing', allowFrom: [] }, subjectId: 'USER_1' });
  const reader = captured[0].readStoreAllowFrom as (p: { channelId: string; accountId: string }) => Promise<string[]>;
  const [viaResolver, direct] = await Promise.all([
    reader({ channelId: 'qqbot', accountId: 'acc-1' }),
    getPairingApi().readAllowFromStore({ channel: 'qqbot', accountId: 'acc-1' }),
  ]);
  assert.deepEqual(viaResolver, direct, '同一底层存储，结果必须一致（两侧口径不再分叉）');
});

// ── 2. 端到端：pairing 模式下已配对 sender 拿到 evidence ──

group('端到端: pairing + 已配对 sender ⇒ dispatch（custody 不再丢）');

await test('store 名单精确命中 → admission dispatch，evidence 附带', async () => {
  const { result, decision, readerCalls } = await runEvidence({
    policy: { c2cMode: 'pairing', allowFrom: [] },
    subjectId: 'USER_ABC123',
    injectedReader: async () => ['USER_ABC123'],
  });
  assert.ok(decision.startsWith('dispatch/'), `已配对 sender 应放行：${decision}`);
  assert.ok(result, 'admission dispatch ⇒ evidence 附带（修复前被丢弃）');
  assert.equal(readerCalls[0]?.dmPolicy, 'pairing', 'core 以 pairing 语义调用 reader');
  assert.equal(readerCalls[0]?.accountId, 'acc-1');
  assert.equal(readerCalls[0]?.channelId, 'qqbot');
});

await test('store 名单变体（前缀 / 大小写 / 空白）→ 两侧同向折叠后命中', async () => {
  const { result, decision } = await runEvidence({
    policy: { c2cMode: 'pairing', allowFrom: [] },
    subjectId: 'qqbot:user_abc123',
    injectedReader: async () => ['  USER_ABC123  '],
  });
  assert.ok(result, `名单归一化与 subject 同向折叠后应命中：${decision}`);
  assert.ok(decision.startsWith('dispatch/'));
});

await test('allowFrom 与 store 并存：allowFrom 未命中但 store 命中 → dispatch', async () => {
  const { result, decision } = await runEvidence({
    policy: { c2cMode: 'pairing', allowFrom: ['OTHER_USER'] },
    subjectId: 'USER_ABC123',
    injectedReader: async () => ['USER_ABC123'],
  });
  assert.ok(result, `store 名单兜底放行：${decision}`);
});

// ── 3. 不放松准入：未配对照旧拒绝 ──

group('不放松准入: pairing + 未配对 sender ⇒ pairing_required（evidence 照旧降级）');

await test('store 名单不含 sender → dm_policy_pairing_required，evidence undefined', async () => {
  const { result, decision } = await runEvidence({
    policy: { c2cMode: 'pairing', allowFrom: [] },
    subjectId: 'USER_STRANGER',
    injectedReader: async () => ['USER_ABC123'],
  });
  assert.equal(result, undefined, '未准入 ⇒ evidence 照旧降级（不阻断派发）');
  assert.equal(decision, 'drop/dm_policy_pairing_required', '准入判定不得因携带 reader 而放松');
});

await test('store 读取抛错 → 名单按空处理 → pairing_required 降级、不阻断、不抛', async () => {
  const { result, decision } = await runEvidence({
    policy: { c2cMode: 'pairing', allowFrom: [] },
    subjectId: 'USER_ABC123',
    injectedReader: async () => {
      throw new Error('store unavailable');
    },
  });
  assert.equal(result, undefined);
  assert.equal(decision, 'drop/dm_policy_pairing_required', 'reader 异常 ⇒ core catch ⇒ 空名单 ⇒ 照旧拒绝');
});

// ── 4. core 自门控：非 pairing / 群场景不读 store ──

group('core 自门控: allowlist / open / 群场景不调用 reader');

await test('allowlist 模式 → core 不读 store（短路为空）', async () => {
  const { readerCalls, decision } = await runEvidence({
    policy: { c2cMode: 'allowlist', allowFrom: ['USER_ABC123'] },
    subjectId: 'USER_ABC123',
    injectedReader: async () => { throw new Error('must not be called'); },
  });
  assert.equal(readerCalls.length, 0, 'allowlist 下 reader 不得被调用（core 短路）');
  assert.equal(decision, 'dispatch/dm_policy_allowlisted');
});

await test('open 模式 → core 不读 store', async () => {
  const { readerCalls } = await runEvidence({
    policy: { c2cMode: 'allowlist', allowFrom: [] }, // 空名单折叠 open
    subjectId: 'USER_ABC123',
    injectedReader: async () => { throw new Error('must not be called'); },
  });
  assert.equal(readerCalls.length, 0, 'open 下 reader 不得被调用（core 短路）');
});

await test('群消息（conversation.kind=group）→ core 不读 store', async () => {
  const { readerCalls } = await runEvidence({
    policy: { c2cMode: 'pairing', allowFrom: [] },
    subjectId: 'USER_ABC123',
    isGroup: true,
    injectedReader: async () => { throw new Error('must not be called'); },
  });
  assert.equal(readerCalls.length, 0, '群轮次 reader 不得被调用（core 只在 direct 读）');
});

// ── 汇总 ──

console.log(`\n${passed} passed, ${failed} failed${failedTests.length ? `: ${failedTests.join(', ')}` : ''}`);
if (failed > 0) process.exit(1);
