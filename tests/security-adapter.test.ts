/**
 * security 适配器守卫测试（issue #135）
 *
 * 背景：本插件此前没有声明 `security` 适配器，DM/群准入策略只活在插件
 * 中间件里 ⇒ core（doctor / status / 审批 / 命令鉴权）看不到本通道策略。
 * 修法（唯一源原则）：策略计算收敛到纯函数 `resolveQqbotAccessPolicy`
 * （src/middleware/access-policy.ts），policy-injector 与 security 适配器
 * 都调它；`ChannelSecurityDmPolicy` 的装配由 core 自带的
 * `buildAccountScopedDmSecurityPolicy` 完成（createChatChannelPlugin 的
 * security.dm 简写）——插件侧零装配逻辑。
 *
 * 本测试锁定：
 * 1. `qqbotPlugin.security` 已声明，`resolveDmPolicy` 是同步变体；
 * 2. 刻意**不声明** `resolveDirectToolPolicy` / `resolveDmPolicyAsync` /
 *    `dmRouting`（理由见 src/channel.ts 注释，回归时必须重新评估而非顺手加回）；
 * 3. core 读到的结论（policy / allowFrom / 路径 / approveHint）与中间件
 *    `ctx.state.policy` **同源一致**；
 * 4. 单源在**代码层面**可查：policy-injector 与 channel.ts 都只经
 *    `resolveQqbotAccessPolicy` 取值，不再内联 `?? 'allowlist'` 式计算；
 * 5. 不影响既有入站准入行为（access-control.test.ts 照常全绿）。
 *
 * 运行方式：npx tsx tests/security-adapter.test.ts
 */

import assert from 'node:assert';
import fs from 'node:fs';
import { qqbotPlugin } from '../src/channel.js';
import { resolveQqbotAccessPolicy } from '../src/middleware/access-policy.js';
import { createPolicyInjector } from '../src/middleware/policy-injector.js';
import { normalizeAllowFromEntry } from '../src/utils/allow-from.js';
import { resolveQQBotAccount } from '../src/config.js';
import type { OpenClawConfig } from 'openclaw/plugin-sdk/config-contracts';

let passed = 0;
let failed = 0;
const failedTests: string[] = [];

async function test(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    passed++;
    console.log(`✓ ${name}`);
  } catch (err) {
    failed++;
    failedTests.push(name);
    console.error(`✗ ${name}`);
    console.error(`  ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** 构造最小可用 cfg（与 openclaw 的 channels.qqbot 布局一致） */
function makeCfg(qqbot: Record<string, unknown>): OpenClawConfig {
  return { channels: { qqbot } } as unknown as OpenClawConfig;
}

/** 按框架 resolvePluginDmPolicy 的口径调用适配器（同步变体） */
function resolveDmPolicyViaFramework(cfg: OpenClawConfig, accountId?: string) {
  const account = qqbotPlugin.config.resolveAccount(cfg, accountId ?? null);
  // 框架实际入参：{ cfg, accountId, account }（account-resolution 的 resolvePluginDmPolicy）
  return {
    account,
    policy: (qqbotPlugin.security as any).resolveDmPolicy({
      cfg,
      accountId: account.accountId,
      account,
    }) as {
      policy: string;
      allowFrom?: Array<string | number> | null;
      policyPath?: string;
      allowFromPath: string;
      approveHint: string;
    } | null,
  };
}

/** 跑 policy-injector，取出注入的 ctx.state.policy */
async function injectPolicyViaMiddleware(account: Parameters<typeof createPolicyInjector>[0], message: Record<string, unknown>) {
  const mw = createPolicyInjector(account);
  const ctx: { message: Record<string, unknown>; state: Record<string, unknown>; } = { message, state: {} };
  await mw(ctx as never, async () => {});
  return ctx.state.policy as Record<string, unknown>;
}

const readSrc = (rel: string) =>
  fs.readFileSync(new URL(rel, import.meta.url), 'utf8');

console.log('\n=== Security Adapter Tests (issue #135) ===\n');

async function main() {
  // ---------- 1. security 适配器声明 ----------
  await test('qqbotPlugin.security 已声明且 resolveDmPolicy 是函数（core 简写转换后的完整形态）', () => {
    assert.ok(qqbotPlugin.security, 'security 适配器必须声明（issue #135 验收标准 1）');
    assert.strictEqual(
      typeof (qqbotPlugin.security as Record<string, unknown>).resolveDmPolicy,
      'function',
      'resolveDmPolicy 必须是函数',
    );
  });

  await test('刻意不声明 resolveDirectToolPolicy / resolveDmPolicyAsync / dmRouting', () => {
    const sec = qqbotPlugin.security as Record<string, unknown>;
    // QQ 无 c2c 维度工具策略配置面（群维度已由 groups.resolveToolPolicy 声明），
    // 把 dmPolicy（准入）映射成工具 allow/deny 是语义错配 ⇒ 不声明。
    assert.strictEqual(
      'resolveDirectToolPolicy' in sec,
      false,
      'resolveDirectToolPolicy 不应声明（QQ 无 direct 工具策略配置面，映射属语义错配）',
    );
    // 取值只读内存产物（resolveQQBotAccount 不读盘）⇒ 同步变体足够，
    // 声明异步变体反而让框架走异步路径（resolveDmPolicyAsync 优先）。
    assert.strictEqual(
      'resolveDmPolicyAsync' in sec,
      false,
      'resolveDmPolicyAsync 不应声明（同步变体足够，热路径不读盘）',
    );
    // 框架 resolveAgentRoute 的 dmScope 入参优先级高于 cfg.session.dmScope，
    // 通道返回非 undefined 会覆盖用户显式配置；QQ c2c 会话粒度完全遵循
    // 框架 session.dmScope 配置链，通道侧无额外语义 ⇒ 不声明。
    assert.strictEqual(
      'dmRouting' in sec,
      false,
      'dmRouting 不应声明（覆盖用户 session.dmScope 的风险 > 收益）',
    );
  });

  // ---------- 2. core 读到的结论与共享 resolver 一致 ----------
  await test('显式 dmPolicy=open + allowFrom：policy/allowFrom 与 resolveQqbotAccessPolicy 一致', () => {
    const cfg = makeCfg({ appId: '1', clientSecret: 's', dmPolicy: 'open', allowFrom: ['ABC123'] });
    const { policy } = resolveDmPolicyViaFramework(cfg);
    const expected = resolveQqbotAccessPolicy(resolveQQBotAccount(cfg));
    assert.strictEqual(policy?.policy, expected.dmMode);
    assert.deepStrictEqual(policy?.allowFrom, expected.dmAllowFrom);
    assert.strictEqual(policy?.policy, 'open');
  });

  await test('pairing 模式：policy=pairing 且 approveHint 指向 qqbot 审批命令', () => {
    const cfg = makeCfg({ appId: '1', clientSecret: 's', dmPolicy: 'pairing' });
    const { policy } = resolveDmPolicyViaFramework(cfg);
    assert.strictEqual(policy?.policy, 'pairing');
    assert.ok(
      policy?.approveHint.includes('pairing approve') && policy?.approveHint.includes('qqbot'),
      `approveHint 应指向 openclaw pairing approve qqbot，实际：${policy?.approveHint}`,
    );
  });

  await test('disabled 模式：policy=disabled 如实上报（core 面可见总闸）', () => {
    const cfg = makeCfg({ appId: '1', clientSecret: 's', dmPolicy: 'disabled' });
    const { policy } = resolveDmPolicyViaFramework(cfg);
    assert.strictEqual(policy?.policy, 'disabled');
  });

  await test('未配置 dmPolicy：兜底 allowlist（与 manifest default、中间件兜底三处一致）', () => {
    const cfg = makeCfg({ appId: '1', clientSecret: 's' });
    const { policy } = resolveDmPolicyViaFramework(cfg);
    assert.strictEqual(policy?.policy, 'allowlist');
    assert.deepStrictEqual(policy?.allowFrom, []);
  });

  await test('default 账户顶层布局：policyPath/allowFromPath 指向 channels.qqbot.*（顶层）', () => {
    const cfg = makeCfg({ appId: '1', clientSecret: 's', dmPolicy: 'allowlist', allowFrom: ['X'] });
    const { policy } = resolveDmPolicyViaFramework(cfg);
    assert.strictEqual(policy?.policyPath, 'channels.qqbot.dmPolicy');
    assert.strictEqual(policy?.allowFromPath, 'channels.qqbot.allowFrom');
  });

  await test('命名账户：policy/allowFrom 取 accounts.<id>，路径指向 accounts.<id>.*', () => {
    const cfg = makeCfg({
      appId: '1',
      clientSecret: 's',
      dmPolicy: 'open',
      accounts: {
        work: { appId: '2', clientSecret: 's2', dmPolicy: 'allowlist', allowFrom: ['W1'] },
      },
    });
    const { policy } = resolveDmPolicyViaFramework(cfg, 'work');
    assert.strictEqual(policy?.policy, 'allowlist');
    assert.deepStrictEqual(policy?.allowFrom, ['W1']);
    assert.strictEqual(policy?.policyPath, 'channels.qqbot.accounts.work.dmPolicy');
    assert.strictEqual(policy?.allowFromPath, 'channels.qqbot.accounts.work.allowFrom');
  });

  // ---------- 3. 中间件结论与 security 适配器同源 ----------
  await test('c2c：policy-injector 注入的 c2cMode/allowFrom === resolveQqbotAccessPolicy === security 适配器', async () => {
    const cfg = makeCfg({ appId: '1', clientSecret: 's', dmPolicy: 'pairing', allowFrom: ['A1', 'A2'] });
    const { account, policy } = resolveDmPolicyViaFramework(cfg);
    const injected = await injectPolicyViaMiddleware(account, { kind: 'c2c', senderId: 'A1' });
    const shared = resolveQqbotAccessPolicy(account);
    assert.strictEqual(injected.c2cMode, shared.dmMode);
    assert.deepStrictEqual(injected.allowFrom, shared.dmAllowFrom);
    assert.strictEqual(injected.c2cMode, policy?.policy, '中间件与 core 面必须同结论');
    assert.deepStrictEqual(injected.allowFrom, policy?.allowFrom, '白名单两处必须同份');
  });

  await test('group：注入的 groupMode/groupAllowFrom 与共享 resolver 一致（默认 allowlist 兜底）', async () => {
    const cfg = makeCfg({ appId: '1', clientSecret: 's', groupPolicy: 'open', groupAllowFrom: ['G1'] });
    const { account } = resolveDmPolicyViaFramework(cfg);
    const injected = await injectPolicyViaMiddleware(account, { kind: 'group', groupOpenid: 'G1' });
    const shared = resolveQqbotAccessPolicy(account);
    assert.strictEqual(injected.groupMode, shared.groupMode);
    assert.deepStrictEqual(injected.groupAllowFrom, shared.groupAllowFrom);
    assert.strictEqual(injected.groupMode, 'open');
    // 未配置字段的兜底与 dm 侧同源函数一致
    const bareCfg = makeCfg({ appId: '1', clientSecret: 's' });
    const { account: bareAccount } = resolveDmPolicyViaFramework(bareCfg);
    const bareInjected = await injectPolicyViaMiddleware(bareAccount, { kind: 'group', groupOpenid: 'G1' });
    const bareShared = resolveQqbotAccessPolicy(bareAccount);
    assert.strictEqual(bareInjected.groupMode, bareShared.groupMode);
    assert.strictEqual(bareInjected.groupMode, 'allowlist');
  });

  // ---------- 4. 单源的代码层面锁定 ----------
  await test('policy-injector 经 resolveQqbotAccessPolicy 取值，不再内联策略计算', () => {
    const src = readSrc('../src/middleware/policy-injector.ts');
    assert.ok(
      src.includes('resolveQqbotAccessPolicy'),
      'policy-injector 必须经共享 resolver 取值',
    );
    assert.ok(
      !/config\?\.(dmPolicy|groupPolicy|allowFrom|groupAllowFrom)\s*\?\?/.test(src),
      'policy-injector 不得再内联 `config?.dmPolicy ?? …` 式计算（= 第二份实现）',
    );
  });

  await test('channel.ts security.dm 的取值 accessor 委托共享 resolver 与共享归一化', () => {
    const src = readSrc('../src/channel.ts');
    const secBlock = src.slice(src.indexOf('const qqbotSecurityAdapter'), src.indexOf('const qqbotPlugin'));
    assert.ok(secBlock.length > 0, '应存在 qqbotSecurityAdapter 定义');
    assert.ok(
      secBlock.includes('resolveQqbotAccessPolicy'),
      'security.dm 的 resolvePolicy/resolveAllowFrom 必须委托 resolveQqbotAccessPolicy',
    );
    assert.ok(
      !/config\?\.(dmPolicy|allowFrom)\b/.test(secBlock),
      'security.dm 不得内联 account.config 读取（= 第二份实现）',
    );
    assert.ok(
      secBlock.includes('normalizeEntry: normalizeAllowFromEntry'),
      'core 侧匹配必须用与中间件同一份归一化（issue #134 单一事实源）',
    );
    assert.ok(
      /security:\s*qqbotSecurityAdapter/.test(src),
      'security 必须挂在 createChatChannelPlugin 顶层参数（与 base 平级）',
    );
  });

  await test('共享归一化与中间件匹配语义同向（trim + 剥 qqbot: 前缀 + 大写折叠）', () => {
    assert.strictEqual(normalizeAllowFromEntry('  qqbot:abc_def  '), 'ABC_DEF');
    assert.strictEqual(normalizeAllowFromEntry('ABC'), 'ABC');
    assert.strictEqual(normalizeAllowFromEntry(''), '');
  });

  const summary = `\n=== ${passed} passed, ${failed} failed ===`;
  if (failed > 0) {
    console.error(summary);
    console.error('Failed tests:', failedTests.join(', '));
    process.exit(1);
  }
  console.log(summary);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
