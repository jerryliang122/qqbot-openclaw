/**
 * security 适配器守卫测试（issue #135）
 *
 * 背景：本插件此前没有声明 `security` 适配器，DM/群准入策略只活在插件
 * 中间件里 ⇒ core（doctor 安全审计 / `openclaw security audit`）看不到本通道策略。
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
 * 3. **审计路径取值**（PR #157 评审 B1）：框架 audit-channel 优先把
 *    `config.inspectAccount` 的巡检产物当 `account` 传给 `resolveDmPolicy`
 *    ⇒ 巡检产物必须带**不含凭据**的策略投影；缺投影时连 `dmPolicy:'open'`
 *    都恒被报成 "DMs are locked"（方向相反的安全表述）；
 * 4. **上报口径与 custody 面同源折叠**（PR #157 评审 M1）：`open` / 空名单 /
 *    归一化后含 `*` ⇒ `open` + `['*']`；非空名单 ⇒ `allowlist` + 归一化名单；
 *    `pairing` 恒不折叠；`disabled` / 未知值如实上报。折叠函数
 *    `foldQqbotDmPolicy` 被 security 适配器与 custody 面的 `mapIngressPolicy` 共用；
 * 5. core 读到的结论（policy / allowFrom / 路径 / approveHint）与中间件
 *    `ctx.state.policy` **同源一致**——中间件吃运行期账号、适配器吃巡检产物，
 *    与真实路径一致（两份输入、一个事实源）；
 * 6. 单源在**代码层面**可查：policy-injector / channel.ts / inspectQQBotAccount
 *    都只经 `resolveQqbotAccessPolicy` 取值，不再内联 `?? 'allowlist'` 式计算；
 *    DM 折叠只有 `foldQqbotDmPolicy` 一份；
 * 7. 不影响既有入站准入行为（access-control.test.ts 照常全绿）。
 *
 * 运行方式：npx tsx tests/security-adapter.test.ts
 */

import assert from 'node:assert';
import fs from 'node:fs';
import { qqbotPlugin } from '../src/channel.js';
import { foldQqbotDmPolicy, resolveQqbotAccessPolicy } from '../src/middleware/access-policy.js';
import { createPolicyInjector } from '../src/middleware/policy-injector.js';
import { inspectQQBotAccount, resolveQQBotAccount } from '../src/config.js';
import { mapIngressPolicy } from '../src/dispatch/ingress-evidence.js';
import { normalizeAllowFromEntry, normalizeAllowFromList } from '../src/utils/allow-from.js';
import type { QQBotAccountInspection } from '../src/config.js';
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

type ResolvedPolicy = {
  policy: string;
  allowFrom?: Array<string | number> | null;
  policyPath?: string;
  allowFromPath: string;
  approveHint: string;
} | null;

/**
 * 按框架**真实审计路径**调用适配器（同步 resolveDmPolicy 变体）。
 *
 * 镜像钉版 2026.11.12 dist `audit-channel` 的 `resolveChannelAuditAccount` /
 * `inspectChannelAccount`（已逐行核对，不是凭印象写的）：
 *
 *   inspected = plugin.config.inspectAccount?.(cfg, accountId)   // 声明了巡检 ⇒ 巡检产物
 *               ?? inspectReadOnlyChannelAccount(...)            // 未声明 ⇒ 注册表巡检器（本测试无注册表 ⇒ null）
 *   account   = inspected ?? resolveChannelAccount(...)          // **巡检产物为真值 ⇒ 不回落 resolveAccount**
 *   enabled / configured 优先取巡检产物上的布尔值；任一为 false ⇒ 审计跳过该账户
 *   resolvePluginDmPolicy({ plugin, cfg, accountId, account })   // account 即上面的巡检产物
 *
 * 改前本 helper 用 `config.resolveAccount` 造 account，与真实审计路径不符
 * （PR #157 评审 B1：测试全绿但线上恒报默认值）。现在：
 * - `auditAccount` = 适配器实际吃到的巡检产物（真实审计路径）；
 * - `account`      = 运行期账号，policy-injector 在真实入站路径吃的那份。
 */
async function resolveDmPolicyViaFramework(cfg: OpenClawConfig, accountId?: string) {
  // 审计迭代口径 resolveChannelDefaultAccountId：config.defaultAccountId?.(cfg) ?? 首个 accountId ?? 'default'
  const id = accountId
    ?? (qqbotPlugin.config as { defaultAccountId?: (c: OpenClawConfig) => string | undefined }).defaultAccountId?.(cfg)
    ?? null;
  const inspected = (await qqbotPlugin.config.inspectAccount?.(cfg, id)) as QQBotAccountInspection | undefined;
  const resolved = qqbotPlugin.config.resolveAccount(cfg, id);
  const auditAccount = inspected ?? resolved;
  const skipReason =
    (auditAccount as Record<string, unknown>).enabled === false ? 'enabled=false'
      : (auditAccount as Record<string, unknown>).configured === false ? 'configured=false'
        : inspected === undefined && !qqbotPlugin.config.isConfigured?.(resolved, cfg) ? 'isConfigured=false'
          : undefined;
  assert.ok(skipReason === undefined, `框架审计会跳过该账户（${skipReason}），但本用例要求它被审计`);
  // 框架实际入参：{ cfg, accountId, account }
  const policy = (qqbotPlugin.security as any).resolveDmPolicy({
    cfg,
    accountId: auditAccount.accountId,
    account: auditAccount,
  }) as ResolvedPolicy;
  return { account: resolved, auditAccount, inspected, policy };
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

/** security 适配器定义块（测试「代码层面单源」的扫描范围） */
const securityAdapterBlock = () => {
  const src = readSrc('../src/channel.ts');
  return src.slice(src.indexOf('const qqbotSecurityAdapter'), src.indexOf('const qqbotPlugin'));
};

/** 递归收集对象里出现过的所有键名 */
function collectKeys(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const v of value) collectKeys(v, out);
    return out;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out.push(k);
      collectKeys(v, out);
    }
  }
  return out;
}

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
    // 取值只读内存产物（resolveQQBotAccount / 巡检都不读盘）⇒ 同步变体足够，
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

  // ---------- 2. 巡检产物：策略投影 + 不含凭据（B1 根因） ----------
  await test('巡检产物带 config 策略投影：只有 4 个策略字段，取值与 resolveQqbotAccessPolicy 逐字段一致', () => {
    const cfg = makeCfg({
      appId: '1', clientSecret: 's',
      dmPolicy: 'pairing', allowFrom: ['A1', 'A2'],
      groupPolicy: 'open', groupAllowFrom: ['G1'],
    });
    const inspected = inspectQQBotAccount(cfg);
    assert.deepStrictEqual(
      Object.keys(inspected.config).sort(),
      ['allowFrom', 'dmPolicy', 'groupAllowFrom', 'groupPolicy'],
      '投影必须恰好是 4 个策略字段',
    );
    const shared = resolveQqbotAccessPolicy(resolveQQBotAccount(cfg));
    assert.deepStrictEqual(inspected.config, {
      dmPolicy: shared.dmMode,
      allowFrom: shared.dmAllowFrom,
      groupPolicy: shared.groupMode,
      groupAllowFrom: shared.groupAllowFrom,
    });
    // 投影可直接喂给同一 resolver，且与运行期账号的结论一致（两份输入、一个事实源）
    assert.deepStrictEqual(resolveQqbotAccessPolicy(inspected), shared);
  });

  await test('未配置策略时投影带兜底值（allowlist / []）——与中间件兜底、manifest default 同值', () => {
    const inspected = inspectQQBotAccount(makeCfg({ appId: '1', clientSecret: 's' }));
    assert.deepStrictEqual(inspected.config, {
      dmPolicy: 'allowlist',
      allowFrom: [],
      groupPolicy: 'allowlist',
      groupAllowFrom: [],
    });
  });

  await test('巡检产物不含凭据：键名与值都不落 clientSecret / clientSecretFile / 密钥值（根 AGENTS.md § Security 红线）', () => {
    const SECRET = 'SUPER-SECRET-INLINE-VALUE';
    const SECRET_FILE = '/etc/qqbot/secret-file-path';
    const inline = inspectQQBotAccount(makeCfg({
      appId: '10233', clientSecret: SECRET, name: 'bot', systemPrompt: 'sp', markdownSupport: false,
      dmPolicy: 'allowlist', allowFrom: ['A1'], groupPolicy: 'open', groupAllowFrom: ['G1'],
    }));
    const fileBased = inspectQQBotAccount(makeCfg({
      appId: '10233', clientSecretFile: SECRET_FILE,
      accounts: { work: { appId: '2', clientSecretFile: SECRET_FILE, dmPolicy: 'open', allowFrom: ['W1'] } },
    }), 'work');
    for (const [label, inspected] of [['内联密钥', inline], ['凭据文件', fileBased]] as const) {
      const json = JSON.stringify(inspected);
      assert.ok(!json.includes(SECRET), `${label}：巡检产物落了内联密钥值`);
      assert.ok(!json.includes(SECRET_FILE), `${label}：巡检产物落了凭据文件路径`);
      // 键名：除「来源 / 三态」两个状态字段外，不得出现任何凭据类键
      const suspicious = collectKeys(inspected).filter(
        (k) => /secret|token|credential|password|apikey|app_?key/i.test(k) && !/^secret(Status|Source)$/.test(k),
      );
      assert.deepStrictEqual(suspicious, [], `${label}：巡检产物出现凭据类键名：${suspicious.join(', ')}`);
      assert.deepStrictEqual(
        Object.keys(inspected.config).sort(),
        ['allowFrom', 'dmPolicy', 'groupAllowFrom', 'groupPolicy'],
        `${label}：投影必须恰好是 4 个策略字段`,
      );
    }
    // 既有三态语义不因新增投影而改变
    assert.strictEqual(inline.secretStatus, 'available');
    assert.strictEqual(inline.secretSource, 'config');
    assert.strictEqual(fileBased.secretStatus, 'configured_unavailable');
    assert.strictEqual(fileBased.secretSource, 'file');
    assert.strictEqual(fileBased.accountId, 'work');
    assert.strictEqual(fileBased.config.dmPolicy, 'open');
  });

  // ---------- 3. 审计路径（巡检产物）上的上报结论 ----------
  await test('B1 回归锁：dmPolicy=open 经巡检产物仍上报 open（改前恒报 allowlist → "DMs are locked"）', async () => {
    const cfg = makeCfg({ appId: '1', clientSecret: 's', dmPolicy: 'open', allowFrom: ['ABC123'] });
    const { auditAccount, inspected, policy } = await resolveDmPolicyViaFramework(cfg);
    assert.strictEqual(auditAccount, inspected, '审计路径的 account 必须是巡检产物（真值 ⇒ 不回落 resolveAccount）');
    assert.strictEqual(inspected?.config?.dmPolicy, 'open', '巡检产物的策略投影必须带上用户配置的 open');
    assert.strictEqual(policy?.policy, 'open', 'open 配置不得被报成 allowlist');
    // open ⇒ 通配随行：core 的 dm open 仍要求名单带通配符（与 custody 面同一折叠）
    assert.deepStrictEqual(policy?.allowFrom, ['*']);
    assert.strictEqual(policy?.policyPath, 'channels.qqbot.dmPolicy');
    // S1 修复：适配器不再传 allowFromPathSuffix——core 审计的 open 分支自己追加
    // 字段名（`${allowFromPath}allowFrom`），插件再传一次会把 remediation 拼成
    // "channels.qqbot.allowFromallowFrom" 双重后缀 ⇒ allowFromPath 是裸 base 路径。
    // 这里锁最终拼接结果（审计文案里的路径），不是放宽。
    assert.strictEqual(`${policy?.allowFromPath}allowFrom`, 'channels.qqbot.allowFrom');
  });

  await test('M1 回归锁：未配置策略（默认安装）经巡检产物上报 open + ["*"]——空白名单按 custody 面同源折叠', async () => {
    const cfg = makeCfg({ appId: '1', clientSecret: 's' });
    const { account, auditAccount, policy } = await resolveDmPolicyViaFramework(cfg);
    // 解析层（中间件口径）不变：兜底仍是 allowlist + []，入站准入行为不变
    const shared = resolveQqbotAccessPolicy(auditAccount);
    assert.strictEqual(shared.dmMode, 'allowlist');
    assert.deepStrictEqual(shared.dmAllowFrom, []);
    assert.deepStrictEqual(resolveQqbotAccessPolicy(account), shared);
    // core 面上报折叠后的结论：插件对空名单 fail-open（#132）⇒ 审计应显示 DMs are open
    assert.strictEqual(policy?.policy, 'open');
    assert.deepStrictEqual(policy?.allowFrom, ['*']);
    // 与 custody 面对同一账户的结论逐字段一致
    const custody = mapIngressPolicy({ isGroup: false, c2cMode: shared.dmMode, allowFrom: shared.dmAllowFrom });
    assert.strictEqual(custody?.dmPolicy, policy?.policy);
    assert.deepStrictEqual(custody?.allowFrom, policy?.allowFrom);
  });

  await test('M1 回归锁：显式 allowlist + 空名单经巡检产物上报 open + ["*"]', async () => {
    const cfg = makeCfg({ appId: '1', clientSecret: 's', dmPolicy: 'allowlist', allowFrom: [] });
    const { inspected, policy } = await resolveDmPolicyViaFramework(cfg);
    assert.strictEqual(inspected?.config?.dmPolicy, 'allowlist', '投影如实记录配置值');
    assert.strictEqual(policy?.policy, 'open');
    assert.deepStrictEqual(policy?.allowFrom, ['*']);
  });

  await test('非空名单经巡检产物上报 allowlist + 归一化名单（trim / 剥 qqbot: 前缀 / 大写折叠）', async () => {
    const cfg = makeCfg({ appId: '1', clientSecret: 's', dmPolicy: 'allowlist', allowFrom: [' qqbot:w1 ', 'w2', '  '] });
    const { inspected, policy } = await resolveDmPolicyViaFramework(cfg);
    assert.deepStrictEqual(inspected?.config?.allowFrom, [' qqbot:w1 ', 'w2', '  '], '投影记录原始名单（归一化是消费方的事）');
    assert.strictEqual(policy?.policy, 'allowlist');
    assert.deepStrictEqual(policy?.allowFrom, ['W1', 'W2']);
  });

  await test('归一化幂等：core 对适配器上报的名单再套一次 normalizeEntry 不改变结果', async () => {
    const cfg = makeCfg({ appId: '1', clientSecret: 's', dmPolicy: 'allowlist', allowFrom: [' qqbot:user_1 ', '  USER_2  ', 'user_3'] });
    const { policy } = await resolveDmPolicyViaFramework(cfg);
    const reported = (policy?.allowFrom ?? []) as string[];
    assert.deepStrictEqual(reported, ['USER_1', 'USER_2', 'USER_3']);
    // core resolveDmAllowAuditState 对 entries 再跑 normalizeEntry（本插件挂的就是 normalizeAllowFromEntry）
    assert.deepStrictEqual(reported.map((e) => normalizeAllowFromEntry(e)), reported);
    // 归一化事实源本身幂等：任意条目套两次 = 套一次
    for (const entry of ['  qqbot:abc_def  ', 'ABC', ' * ', 'qqbot:*', '', 123, null, undefined]) {
      assert.strictEqual(normalizeAllowFromEntry(normalizeAllowFromEntry(entry)), normalizeAllowFromEntry(entry));
    }
    assert.deepStrictEqual(
      normalizeAllowFromList(normalizeAllowFromList([' qqbot:a ', 'B'])),
      normalizeAllowFromList([' qqbot:a ', 'B']),
    );
  });

  await test('pairing 模式：policy=pairing 且 approveHint 指向 qqbot 审批命令', async () => {
    const cfg = makeCfg({ appId: '1', clientSecret: 's', dmPolicy: 'pairing' });
    const { policy } = await resolveDmPolicyViaFramework(cfg);
    assert.strictEqual(policy?.policy, 'pairing');
    assert.ok(
      policy?.approveHint.includes('pairing approve') && policy?.approveHint.includes('qqbot'),
      `approveHint 应指向 openclaw pairing approve qqbot，实际：${policy?.approveHint}`,
    );
  });

  await test('disabled 模式：policy=disabled 如实上报，名单保持原始值（该分支刻意不折叠）', async () => {
    const cfg = makeCfg({ appId: '1', clientSecret: 's', dmPolicy: 'disabled', allowFrom: [' qqbot:d1 '] });
    const { policy } = await resolveDmPolicyViaFramework(cfg);
    assert.strictEqual(policy?.policy, 'disabled');
    assert.deepStrictEqual(policy?.allowFrom, [' qqbot:d1 '], 'disabled 分支保持改前语义：原始 mode + 原始名单');
  });

  await test('default 账户顶层布局：policyPath/allowFromPath 指向 channels.qqbot.*（顶层）', async () => {
    const cfg = makeCfg({ appId: '1', clientSecret: 's', dmPolicy: 'allowlist', allowFrom: ['X'] });
    const { policy } = await resolveDmPolicyViaFramework(cfg);
    assert.strictEqual(policy?.policyPath, 'channels.qqbot.dmPolicy');
    // S1 修复：allowFromPath 是裸 base 路径（core 审计自己追加 allowFrom 字段名，
    // 见 B1 处注释）；锁最终拼接结果。
    assert.strictEqual(`${policy?.allowFromPath}allowFrom`, 'channels.qqbot.allowFrom');
  });

  await test('命名账户：policy/allowFrom 取 accounts.<id>（不继承顶层 open），路径指向 accounts.<id>.*', async () => {
    const cfg = makeCfg({
      appId: '1',
      clientSecret: 's',
      dmPolicy: 'open',
      accounts: {
        work: { appId: '2', clientSecret: 's2', dmPolicy: 'allowlist', allowFrom: [' qqbot:w1 '] },
      },
    });
    const { auditAccount, inspected, policy } = await resolveDmPolicyViaFramework(cfg, 'work');
    assert.strictEqual(auditAccount, inspected);
    assert.strictEqual(inspected?.accountId, 'work');
    assert.strictEqual(policy?.policy, 'allowlist', '命名账户自包含：不得被顶层 open 带偏');
    assert.deepStrictEqual(policy?.allowFrom, ['W1']);
    assert.strictEqual(policy?.policyPath, 'channels.qqbot.accounts.work.dmPolicy');
    // S1 修复：allowFromPath 是裸 base 路径（core 审计自己追加 allowFrom 字段名，
    // 见 B1 处注释）；锁最终拼接结果。
    assert.strictEqual(`${policy?.allowFromPath}allowFrom`, 'channels.qqbot.accounts.work.allowFrom');
    // 同一份 cfg 的顶层 default 账户自身是 open
    const top = await resolveDmPolicyViaFramework(cfg);
    assert.strictEqual(top.inspected?.accountId, 'default');
    assert.strictEqual(top.policy?.policy, 'open');
    assert.deepStrictEqual(top.policy?.allowFrom, ['*']);
  });

  await test('命名账户未显式配置策略：按自身默认（allowlist + 空）折叠为 open + ["*"]，结论不受顶层影响', async () => {
    const cfg = makeCfg({
      appId: '1',
      clientSecret: 's',
      dmPolicy: 'allowlist',
      allowFrom: ['TOP-ONLY-USER'],
      accounts: { work2: { appId: '3', clientSecret: 's3' } },
    });
    const { inspected, policy } = await resolveDmPolicyViaFramework(cfg, 'work2');
    assert.deepStrictEqual(inspected?.config, { dmPolicy: 'allowlist', allowFrom: [], groupPolicy: 'allowlist', groupAllowFrom: [] });
    assert.strictEqual(policy?.policy, 'open');
    assert.deepStrictEqual(policy?.allowFrom, ['*']);
  });

  // ---------- 4. 折叠口径：security 面 ≡ custody 面（同一张规则表） ----------
  const FOLD_TABLE: Array<{ mode: string; raw: string[]; expect: { policy: string; allowFrom?: string[] } | undefined }> = [
    { mode: 'open', raw: [], expect: { policy: 'open', allowFrom: ['*'] } },
    { mode: 'open', raw: ['ABC'], expect: { policy: 'open', allowFrom: ['*'] } },
    { mode: 'allowlist', raw: [], expect: { policy: 'open', allowFrom: ['*'] } },
    { mode: 'allowlist', raw: ['*'], expect: { policy: 'open', allowFrom: ['*'] } },
    { mode: 'allowlist', raw: ['qqbot:*'], expect: { policy: 'open', allowFrom: ['*'] } },
    // 写了无效条目 ≠ 空名单：不得翻转成开放
    { mode: 'allowlist', raw: ['   '], expect: { policy: 'allowlist', allowFrom: [] } },
    { mode: 'allowlist', raw: [' qqbot:w1 ', 'W2', ' '], expect: { policy: 'allowlist', allowFrom: ['W1', 'W2'] } },
    { mode: 'pairing', raw: [], expect: { policy: 'pairing' } },
    { mode: 'pairing', raw: [' p1 ', ' '], expect: { policy: 'pairing', allowFrom: ['p1'] } },
    { mode: 'disabled', raw: ['d1'], expect: undefined },
    { mode: 'bogus-mode', raw: ['x'], expect: undefined },
  ];
  for (const row of FOLD_TABLE) {
    await test(`折叠口径（security 面 ≡ custody 面）：${row.mode} + ${JSON.stringify(row.raw)}`, async () => {
      assert.deepStrictEqual(foldQqbotDmPolicy(row.mode, row.raw), row.expect, 'foldQqbotDmPolicy 的规则表');
      // custody 面
      const custody = mapIngressPolicy({ isGroup: false, c2cMode: row.mode, allowFrom: row.raw });
      // security 面（经巡检产物，真实审计路径）
      const { policy } = await resolveDmPolicyViaFramework(
        makeCfg({ appId: '1', clientSecret: 's', dmPolicy: row.mode, allowFrom: row.raw }),
      );
      if (row.expect) {
        assert.strictEqual(custody?.dmPolicy, row.expect.policy);
        assert.deepStrictEqual(custody?.allowFrom, row.expect.allowFrom, 'custody 面 allowFrom（pairing 空名单时省略）');
        assert.strictEqual(policy?.policy, row.expect.policy);
        assert.deepStrictEqual(policy?.allowFrom, row.expect.allowFrom ?? []);
      } else {
        assert.strictEqual(custody, undefined, 'custody 面：disabled / 未知 ⇒ 降级不携带 evidence');
        assert.strictEqual(policy?.policy, row.mode, 'security 面：不折叠，如实上报原始 mode');
        assert.deepStrictEqual(policy?.allowFrom, row.raw, 'security 面：原始名单原样上报');
      }
    });
  }

  // ---------- 5. 中间件结论与 security 适配器同源 ----------
  await test('c2c：policy-injector（运行期账号）注入的 c2cMode/allowFrom === resolveQqbotAccessPolicy === security 适配器（巡检产物）', async () => {
    const cfg = makeCfg({ appId: '1', clientSecret: 's', dmPolicy: 'pairing', allowFrom: ['A1', 'A2'] });
    const { account, auditAccount, inspected, policy } = await resolveDmPolicyViaFramework(cfg);
    const injected = await injectPolicyViaMiddleware(account, { kind: 'c2c', senderId: 'A1' });
    const shared = resolveQqbotAccessPolicy(account);
    assert.strictEqual(auditAccount, inspected, '审计路径的 account（巡检产物）');
    assert.notStrictEqual(auditAccount, account, '巡检产物 ≠ 运行期账号：两份输入必须得出同一结论');
    assert.strictEqual(injected.c2cMode, shared.dmMode);
    assert.deepStrictEqual(injected.allowFrom, shared.dmAllowFrom);
    assert.strictEqual(injected.c2cMode, policy?.policy, '中间件与 core 面必须同结论');
    assert.deepStrictEqual(injected.allowFrom, policy?.allowFrom, '白名单两处必须同份');
  });

  await test('allowlist：适配器上报的归一化名单 = 中间件注入的原始名单经同一归一化事实源折叠', async () => {
    const cfg = makeCfg({ appId: '1', clientSecret: 's', dmPolicy: 'allowlist', allowFrom: [' qqbot:a1 ', 'A2'] });
    const { account, auditAccount, policy } = await resolveDmPolicyViaFramework(cfg);
    const injected = await injectPolicyViaMiddleware(account, { kind: 'c2c', senderId: 'a1' });
    assert.deepStrictEqual(injected.allowFrom, [' qqbot:a1 ', 'A2'], '中间件注入原始名单（入站行为不变）');
    assert.strictEqual(injected.c2cMode, 'allowlist');
    assert.deepStrictEqual(policy?.allowFrom, normalizeAllowFromList(injected.allowFrom as string[]));
    assert.deepStrictEqual(policy?.allowFrom, ['A1', 'A2']);
    // 两份输入（运行期账号 / 巡检产物）、一个事实源
    assert.deepStrictEqual(resolveQqbotAccessPolicy(auditAccount), resolveQqbotAccessPolicy(account));
  });

  await test('group：注入的 groupMode/groupAllowFrom 与共享 resolver 一致（默认 allowlist 兜底）', async () => {
    const cfg = makeCfg({ appId: '1', clientSecret: 's', groupPolicy: 'open', groupAllowFrom: ['G1'] });
    const { account, inspected } = await resolveDmPolicyViaFramework(cfg);
    const injected = await injectPolicyViaMiddleware(account, { kind: 'group', groupOpenid: 'G1' });
    const shared = resolveQqbotAccessPolicy(account);
    assert.strictEqual(injected.groupMode, shared.groupMode);
    assert.deepStrictEqual(injected.groupAllowFrom, shared.groupAllowFrom);
    assert.strictEqual(injected.groupMode, 'open');
    // 巡检投影的群侧字段与中间件同源（security 适配器没有群槽位，群侧只锁投影）
    assert.strictEqual(inspected?.config?.groupPolicy, injected.groupMode);
    assert.deepStrictEqual(inspected?.config?.groupAllowFrom, injected.groupAllowFrom);
    // 未配置字段的兜底与 dm 侧同源函数一致
    const bareCfg = makeCfg({ appId: '1', clientSecret: 's' });
    const { account: bareAccount } = await resolveDmPolicyViaFramework(bareCfg);
    const bareInjected = await injectPolicyViaMiddleware(bareAccount, { kind: 'group', groupOpenid: 'G1' });
    const bareShared = resolveQqbotAccessPolicy(bareAccount);
    assert.strictEqual(bareInjected.groupMode, bareShared.groupMode);
    assert.strictEqual(bareInjected.groupMode, 'allowlist');
  });

  // ---------- 6. 单源的代码层面锁定 ----------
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

  await test('inspectQQBotAccount 的策略投影经 resolveQqbotAccessPolicy 取值，不内联兜底', () => {
    const src = readSrc('../src/config.ts');
    const start = src.indexOf('export function inspectQQBotAccount');
    const block = src.slice(start, src.indexOf('\n}\n', start) + 3);
    assert.ok(start >= 0 && block.includes('return {'), '应能定位 inspectQQBotAccount 的函数体');
    assert.ok(block.includes('resolveQqbotAccessPolicy('), '投影必须经 resolveQqbotAccessPolicy 取值');
    assert.ok(!/\?\?\s*['"]allowlist['"]/.test(block), 'inspectQQBotAccount 不得内联策略兜底（= 第二份策略解析）');
    assert.ok(!/readQQBotClientSecretFile|materializeQQBotAccountSecret/.test(block), '巡检路径不得 materialize 凭据');
  });

  await test('channel.ts security.dm 的取值 accessor 委托共享 resolver、共享折叠与共享归一化', () => {
    const secBlock = securityAdapterBlock();
    assert.ok(secBlock.length > 0, '应存在 qqbotSecurityAdapter 定义');
    assert.ok(
      secBlock.includes('resolveQqbotAccessPolicy'),
      'security.dm 的 resolvePolicy/resolveAllowFrom 必须委托 resolveQqbotAccessPolicy',
    );
    assert.ok(
      secBlock.includes('foldQqbotDmPolicy'),
      'security.dm 必须经共享折叠函数 foldQqbotDmPolicy（与 custody 面同源，PR #157 M1）',
    );
    assert.ok(
      !/config\?\.(dmPolicy|allowFrom)\b/.test(secBlock),
      'security.dm 不得内联 account.config 读取（= 第二份实现）',
    );
    assert.ok(
      !/\.includes\(['"]\*['"]\)|\?\?\s*\[\s*['"]\*['"]\s*\]/.test(secBlock),
      'security.dm 不得内联通配折叠（= 第二份折叠实现）',
    );
    assert.ok(
      secBlock.includes('normalizeEntry: normalizeAllowFromEntry'),
      'core 侧匹配必须用与中间件同一份归一化（issue #134 单一事实源）',
    );
    assert.ok(
      /security:\s*qqbotSecurityAdapter/.test(readSrc('../src/channel.ts')),
      'security 必须挂在 createChatChannelPlugin 顶层参数（与 base 平级）',
    );
  });

  await test('DM 折叠单一事实源：mapIngressPolicy 调 foldQqbotDmPolicy、不再内联折叠；access-policy.ts 不反向 import config.ts', () => {
    const ingress = readSrc('../src/dispatch/ingress-evidence.ts');
    assert.ok(ingress.includes('foldQqbotDmPolicy'), 'custody 面（mapIngressPolicy）必须调共享折叠函数');
    assert.ok(
      !/dmPolicy\s*=\s*['"]open['"]|allowFrom\s*=\s*\[\s*['"]\*['"]\s*\]/.test(ingress),
      'ingress-evidence.ts 不得再内联折叠逻辑（= 第二份折叠实现）',
    );
    assert.ok(!/function cleanEntries/.test(ingress), 'cleanEntries 已随折叠逻辑下沉到 access-policy.ts');
    // 成环防护：config.ts 已 import access-policy.ts（巡检投影经 resolveQqbotAccessPolicy），
    // access-policy.ts 的运行时依赖只能是不回指 config.ts 的叶子模块。
    const policySrc = readSrc('../src/middleware/access-policy.ts');
    const runtimeImports = [...policySrc.matchAll(/^import\s+(?!type\b)[^;]*from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1]);
    assert.deepStrictEqual(runtimeImports, ['../utils/allow-from.js'], 'access-policy.ts 的运行时 import 集合（当前只允许零依赖的 utils/allow-from）');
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
