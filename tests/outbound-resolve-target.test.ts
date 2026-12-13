/**
 * 出站目标白名单闸门守卫（框架契约 `outbound.resolveTarget`）。
 *
 * 背景：core 的出站目标解析（`dist/targets-resolve-shared-*.mjs`）在通道插件
 * **没有**实现 `resolveTarget` 时走兜底分支——`to` 非空即放行，通道的
 * `allowFrom` / `groupAllowFrom` 完全不参与出站判定。12.10 起 core 自带 cron，
 * `delivery.to` 直接走这条通路 ⇒ 任何能建 job 的一方都能把消息投到任意
 * openid / 群。本测试锁住「插件已实现该钩子 + 钩子的判定口径」。
 *
 * 口径与入站闸门（`src/middleware/access-control.ts`）同源，空名单 / 通配的
 * fail-open 语义逐字对齐（否则会误杀正常会话继承的投递）——
 * 对照组见 `tests/empty-allowlist-fail-open.test.ts`。
 *
 * 运行方式：npx tsx tests/outbound-resolve-target.test.ts
 */
import { strict as assert } from 'node:assert';
import type { OpenClawConfig } from 'openclaw/plugin-sdk/config-contracts';

const { resolveQQBotOutboundTarget } = await import('../src/outbound/resolve-target.js');
const { qqbotChannelOutbound } = await import('../src/outbound-adapter.js');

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

/** 构造最小可用 cfg（与 openclaw 的 channels.qqbot 布局一致） */
function makeCfg(qqbot: Record<string, unknown>): OpenClawConfig {
  return { channels: { qqbot } } as unknown as OpenClawConfig;
}

const USER_OK = 'AABBCCDDEEFF00112233445566778899';
const USER_OTHER = '99887766554433221100FFEEDDCCBBAA';
const GROUP_OK = '11223344556677889900AABBCCDDEEFF';
const GROUP_OTHER = 'FFEEDDCCBBAA99887766554433221100';

function resolve(params: {
  cfg?: OpenClawConfig;
  to?: string;
  allowFrom?: string[];
  accountId?: string | null;
  mode?: 'explicit' | 'implicit' | 'heartbeat';
}) {
  return resolveQQBotOutboundTarget(params);
}

// ============ 1. c2c 侧 ============

console.log('\n=== 1. c2c ===');

await test('c2c 空名单 + allowlist → 放行（fail-open，与 access-control 同口径）', () => {
  const r = resolve({ cfg: makeCfg({ dmPolicy: 'allowlist', allowFrom: [] }), to: `qqbot:c2c:${USER_OTHER}` });
  assert.equal(r.ok, true, '空名单必须放行（默认安装即开放）');
});

await test('c2c 名单命中 → 放行', () => {
  const r = resolve({ cfg: makeCfg({ dmPolicy: 'allowlist', allowFrom: [USER_OK] }), to: `qqbot:c2c:${USER_OK}` });
  assert.equal(r.ok, true);
});

await test('c2c 裸 openid（无 qqbot: 前缀）名单命中 → 放行', () => {
  const r = resolve({ cfg: makeCfg({ dmPolicy: 'allowlist', allowFrom: [USER_OK] }), to: USER_OK });
  assert.equal(r.ok, true);
});

await test('c2c 归一化同向：名单大写 / 目标小写 → 放行（与 utils/allow-from 同向折叠）', () => {
  const r = resolve({
    cfg: makeCfg({ dmPolicy: 'allowlist', allowFrom: [USER_OK] }),
    to: `qqbot:c2c:${USER_OK.toLowerCase()}`,
  });
  assert.equal(r.ok, true);
});

await test('反向锁（c2c）：名单外目标 → 拒绝（证明放行断言非恒真）', () => {
  const r = resolve({
    cfg: makeCfg({ dmPolicy: 'allowlist', allowFrom: [USER_OK] }),
    to: `qqbot:c2c:${USER_OTHER}`,
  });
  assert.equal(r.ok, false, '名单外目标必须被拒绝');
  assert.ok(r.ok === false && r.error instanceof Error, '必须带 Error 实例');
});

await test('c2c 通配变体 ["qqbot:*"] → 放行', () => {
  const r = resolve({
    cfg: makeCfg({ dmPolicy: 'allowlist', allowFrom: ['qqbot:*'] }),
    to: `qqbot:c2c:${USER_OTHER}`,
  });
  assert.equal(r.ok, true);
});

await test('反向锁（c2c）：纯空白条目 ["", "  "] 不算空 → 拒绝', () => {
  const r = resolve({
    cfg: makeCfg({ dmPolicy: 'allowlist', allowFrom: ['', '  '] }),
    to: `qqbot:c2c:${USER_OTHER}`,
  });
  assert.equal(r.ok, false, '归一后无条目不得翻转成开放');
});

await test('c2c open + 名单外 → 放行（open 分支不读名单）', () => {
  const r = resolve({
    cfg: makeCfg({ dmPolicy: 'open', allowFrom: [USER_OK] }),
    to: `qqbot:c2c:${USER_OTHER}`,
  });
  assert.equal(r.ok, true);
});

await test('c2c disabled → 拒绝（总闸）', () => {
  const r = resolve({
    cfg: makeCfg({ dmPolicy: 'disabled', allowFrom: [USER_OK] }),
    to: `qqbot:c2c:${USER_OK}`,
  });
  assert.equal(r.ok, false);
});

await test('c2c pairing + 空名单 → 放行（fail-open 在名单判定之前，与 access-control 同口径）', () => {
  const r = resolve({ cfg: makeCfg({ dmPolicy: 'pairing', allowFrom: [] }), to: `qqbot:c2c:${USER_OTHER}` });
  assert.equal(r.ok, true);
});

// ============ 2. 群侧（scope 分流：群查 groupAllowFrom） ============

console.log('\n=== 2. group ===');

await test('群 groupAllowFrom 命中 → 放行', () => {
  const r = resolve({
    cfg: makeCfg({ groupPolicy: 'allowlist', groupAllowFrom: [GROUP_OK] }),
    to: `qqbot:group:${GROUP_OK}`,
  });
  assert.equal(r.ok, true);
});

await test('反向锁（群）：DM 名单命中同 id 但群名单未命中 → 拒绝（scope 分流，不得跨 scope 放行）', () => {
  const r = resolve({
    cfg: makeCfg({
      dmPolicy: 'allowlist',
      allowFrom: [GROUP_OTHER],
      groupPolicy: 'allowlist',
      groupAllowFrom: [GROUP_OK],
    }),
    to: `qqbot:group:${GROUP_OTHER}`,
  });
  assert.equal(r.ok, false, '群目标只能由 groupAllowFrom 放行');
});

await test('群空名单 + allowlist → 放行（fail-open）', () => {
  const r = resolve({
    cfg: makeCfg({ groupPolicy: 'allowlist', groupAllowFrom: [] }),
    to: `qqbot:group:${GROUP_OTHER}`,
  });
  assert.equal(r.ok, true);
});

await test('群 open + 名单外 → 放行', () => {
  const r = resolve({
    cfg: makeCfg({ groupPolicy: 'open', groupAllowFrom: [GROUP_OK] }),
    to: `qqbot:group:${GROUP_OTHER}`,
  });
  assert.equal(r.ok, true);
});

await test('群 disabled → 拒绝', () => {
  const r = resolve({
    cfg: makeCfg({ groupPolicy: 'disabled', groupAllowFrom: [GROUP_OK] }),
    to: `qqbot:group:${GROUP_OK}`,
  });
  assert.equal(r.ok, false);
});

// ============ 3. mode 三态 ============

console.log('\n=== 3. mode ===');

await test('explicit + 名单外 → 拒绝（cron 显式 delivery.to 的绕过场景）', () => {
  const r = resolve({
    cfg: makeCfg({ dmPolicy: 'allowlist', allowFrom: [USER_OK] }),
    to: `qqbot:c2c:${USER_OTHER}`,
    mode: 'explicit',
  });
  assert.equal(r.ok, false);
});

await test('implicit + 名单外 → 拒绝（会话继承同样不得越过白名单）', () => {
  const r = resolve({
    cfg: makeCfg({ dmPolicy: 'allowlist', allowFrom: [USER_OK] }),
    to: `qqbot:c2c:${USER_OTHER}`,
    mode: 'implicit',
  });
  assert.equal(r.ok, false);
});

await test('heartbeat + core 给出的许可名单（owner id）→ 放行（core 显式授予的收件人）', () => {
  const r = resolve({
    cfg: makeCfg({ dmPolicy: 'allowlist', allowFrom: [USER_OK] }),
    to: `qqbot:c2c:${USER_OTHER}`,
    allowFrom: [USER_OTHER],
    mode: 'heartbeat',
  });
  assert.equal(r.ok, true);
});

await test('heartbeat + 非 id-like 字面量 → 放行（core 心跳机制自行解析，插件无从核对）', () => {
  const r = resolve({
    cfg: makeCfg({ dmPolicy: 'allowlist', allowFrom: [USER_OK] }),
    to: 'last',
    mode: 'heartbeat',
  });
  assert.equal(r.ok, true);
});

await test('反向锁（heartbeat）：core 名单与配置名单都不含 → 拒绝', () => {
  const r = resolve({
    cfg: makeCfg({ dmPolicy: 'allowlist', allowFrom: [USER_OK] }),
    to: `qqbot:c2c:${USER_OTHER}`,
    allowFrom: [USER_OK],
    mode: 'heartbeat',
  });
  assert.equal(r.ok, false);
});

// ============ 4. 契约面 ============

console.log('\n=== 4. 契约面 ===');

await test('放行时原样回传 to（core 把它当投递目标，不得改写形态）', () => {
  const to = `qqbot:c2c:${USER_OK}`;
  const r = resolve({ cfg: makeCfg({ dmPolicy: 'allowlist', allowFrom: [USER_OK] }), to });
  assert.equal(r.ok, true);
  assert.equal(r.ok === true && r.to, to);
});

await test('无 cfg → 拒绝（无法核对白名单 ⇒ fail-closed）', () => {
  const r = resolve({ to: `qqbot:c2c:${USER_OK}` });
  assert.equal(r.ok, false);
});

await test('空目标 → 拒绝', () => {
  const r = resolve({ cfg: makeCfg({ dmPolicy: 'allowlist', allowFrom: [USER_OK] }), to: '   ' });
  assert.equal(r.ok, false);
});

await test('命名账户按该账户的名单判定', () => {
  const cfg = makeCfg({
    dmPolicy: 'allowlist',
    allowFrom: [USER_OK],
    accounts: {
      alt: { dmPolicy: 'allowlist', allowFrom: [USER_OTHER] },
    },
  });
  const hit = resolve({ cfg, to: `qqbot:c2c:${USER_OTHER}`, accountId: 'alt' });
  assert.equal(hit.ok, true, 'alt 账户的名单应放行 USER_OTHER');
  const miss = resolve({ cfg, to: `qqbot:c2c:${USER_OTHER}`, accountId: 'default' });
  assert.equal(miss.ok, false, 'default 账户的名单不含 USER_OTHER');
});

await test('装配面：outbound 已声明 resolveTarget（core 不会走「to 非空即放行」的兜底分支）', () => {
  const outbound = qqbotChannelOutbound as unknown as Record<string, unknown>;
  assert.equal(typeof outbound.resolveTarget, 'function', 'outbound.resolveTarget 必须存在');
});

await test('装配面：经 qqbotChannelOutbound.resolveTarget 拒绝名单外目标（接线端到端）', () => {
  const fn = (qqbotChannelOutbound as unknown as {
    resolveTarget: (params: {
      cfg?: OpenClawConfig;
      to?: string;
      mode?: 'explicit';
    }) => { ok: boolean };
  }).resolveTarget;
  const r = fn({
    cfg: makeCfg({ dmPolicy: 'allowlist', allowFrom: [USER_OK] }),
    to: `qqbot:c2c:${USER_OTHER}`,
    mode: 'explicit',
  });
  assert.equal(r.ok, false);
});

console.log(`\n通过 ${passed} / 失败 ${failed}`);
if (failed > 0) process.exit(1);
