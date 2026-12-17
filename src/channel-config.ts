import { collectAuditFindings } from './diagnostics.js';
import { DEFAULT_ACCOUNT_ID } from 'openclaw/plugin-sdk/account-id';
import type { OpenClawConfig } from 'openclaw/plugin-sdk/config-contracts';
import type { ResolvedQQBotAccount } from './types.js';
import {
  setAccountEnabledInConfigSection,
  deleteAccountFromConfigSection,
  applyAccountNameToChannelSection,
} from 'openclaw/plugin-sdk/core';
import {
  listQQBotAccountIds,
  resolveQQBotAccount,
  resolveDefaultQQBotAccountId,
  applyQQBotAccountConfig,
  inspectQQBotAccount,
} from './config.js';
import { normalizeAllowFromEntry } from './utils/allow-from.js';
import { foldQqbotDmPolicy, resolveQqbotAccessPolicy } from './middleware/access-policy.js';

/**
 * QQBot Setup Adapter
 */
export const qqbotSetupAdapter = {
  resolveAccountId: ({ accountId }: { cfg: OpenClawConfig; accountId?: string }) =>
    accountId?.trim().toLowerCase() || DEFAULT_ACCOUNT_ID,
  applyAccountName: ({ cfg, accountId, name }: {
    cfg: OpenClawConfig;
    accountId: string;
    name?: string;
  }) =>
    applyAccountNameToChannelSection({ cfg, channelKey: 'qqbot', accountId, name }),
  validateInput: ({ input }: {
    cfg: OpenClawConfig;
    accountId: string;
    input: { token?: string; tokenFile?: string; useEnv?: boolean };
  }) => {
    if (!input.token && !input.tokenFile && !input.useEnv) {
      return 'QQBot requires --token (format: appId:clientSecret) or --use-env';
    }
    return null;
  },
  applyAccountConfig: ({ cfg, accountId, input }: {
    cfg: OpenClawConfig;
    accountId: string;
    input: { token?: string; tokenFile?: string; name?: string; useEnv?: boolean };
  }) => {
    let appId = '';
    let clientSecret = '';
    if (input.token) {
      const parts = input.token.split(':');
      if (parts.length === 2) { appId = parts[0]; clientSecret = parts[1]; }
    }
    return applyQQBotAccountConfig(cfg, accountId, {
      appId, clientSecret,
      clientSecretFile: input.tokenFile,
      name: input.name,
    }) as OpenClawConfig;
  },
};

/**
 * QQBot Config Adapter
 */
export const qqbotConfigAdapter = {
  listAccountIds: (cfg: OpenClawConfig) => listQQBotAccountIds(cfg),
  resolveAccount: (cfg: OpenClawConfig, accountId?: string | null) =>
    resolveQQBotAccount(cfg, accountId),
  defaultAccountId: (cfg: OpenClawConfig) => resolveDefaultQQBotAccountId(cfg),
  // 只读巡检：供 `openclaw status` / `openclaw channels status` / doctor 等
  // 只读命令路径使用——不 materialize 运行期凭据（不做 token 交换、不触发扫码），
  // 缺凭据时如实上报状态而不是抛错。10.5 官方推荐的只读巡检面。
  inspectAccount: (cfg: OpenClawConfig, accountId?: string | null) =>
    inspectQQBotAccount(cfg, accountId),
  isConfigured: (account: ResolvedQQBotAccount, _cfg: OpenClawConfig) => {
    if (account?.appId && account?.clientSecret) return true;
    // 凭据文件：文件在账号启动时读一次，此处不读盘但配置来源已就位 → 视为已配置
    if (account?.appId && account?.secretSource === 'file' && account?.clientSecretFile) return true;
    // 无凭据来源 ⇒ 未配置（凭据暂存备份机制已移除，issue #143）
    return false;
  },
  describeAccount: (account: ResolvedQQBotAccount, _cfg: OpenClawConfig) => ({
    accountId: account?.accountId ?? DEFAULT_ACCOUNT_ID,
    name: account?.name,
    enabled: account?.enabled ?? false,
    configured: Boolean(
      account?.appId
      && (account?.clientSecret || (account?.secretSource === 'file' && account?.clientSecretFile)),
    ),
    tokenSource: account?.secretSource,
    appIdSource: account?.appIdSource,
  }),
  setAccountEnabled: ({ cfg, accountId, enabled }: {
    cfg: OpenClawConfig;
    accountId: string;
    enabled: boolean;
  }) =>
    setAccountEnabledInConfigSection({
      cfg, sectionKey: 'qqbot', accountId, enabled, allowTopLevel: true
    }),
  deleteAccount: ({ cfg, accountId }: { cfg: OpenClawConfig; accountId: string }) =>
    deleteAccountFromConfigSection({
      cfg, sectionKey: 'qqbot', accountId,
      clearBaseFields: ['appId', 'clientSecret', 'clientSecretFile', 'name'],
    }),
  resolveAllowFrom: ({ cfg, accountId }: { cfg: OpenClawConfig; accountId?: string | null }) => {
    const account = resolveQQBotAccount(cfg, accountId ?? undefined);
    return (account.config?.allowFrom ?? []).map((e: string | number) => String(e)) as (string | number)[];
  },
  formatAllowFrom: ({ cfg, allowFrom }: { cfg: OpenClawConfig; allowFrom: (string | number)[] }) =>
    allowFrom
      .map((e: string | number) => String(e).trim())
      .filter(Boolean)
      .map((e: string) => e.replace(/^qqbot:/i, '').toUpperCase()),
};

/**
 * QQBot Security Adapter（issue #135）
 *
 * 让 core 面（doctor 安全审计 / `openclaw security audit`）读到与插件中间件
 * **一致**的 DM 准入策略。写法用 `createChatChannelPlugin` 的
 * `security.dm` 简写：装配（policy/allowFrom 路径、approveHint 等
 * `ChannelSecurityDmPolicy` 组装）全部由 core 自带的
 * `buildAccountScopedDmSecurityPolicy` 完成——插件侧只提供两个取值
 * accessor，且都委托给 `resolveQqbotAccessPolicy`（与 policy-injector 同一
 * 事实源）再经 `foldQqbotDmPolicy`（与 custody 面 `mapIngressPolicy` 同一
 * 折叠口径），**不存在第二份策略解析或折叠**。
 *
 * ## 取值入参：审计路径拿到的是**巡检产物**，不是 `resolveAccount` 的产物
 *
 * 框架 audit-channel 的 `resolveChannelAuditAccount` 优先把 `config.inspectAccount`
 * 的产物当 `account` 传入（钉版 2026.11.12：`inspectAccount` 存在即取巡检产物，
 * 产物为真值对象时**不回落** `resolveAccount`）⇒ 这里的 `account.config`
 * 实际来自巡检产物的策略投影（`config.ts` 的 `QQBotAccountInspection.config`）。
 * 投影缺位时两个 accessor 恒读到默认值（PR #157 评审 B1：`dmPolicy:'open'`
 * 也被报成 "DMs are locked"）——两处形状必须同源。参数类型按声明契约仍是
 * `ResolvedQQBotAccount`（投影是其策略字段的子形状，`resolveQqbotAccessPolicy`
 * 只读 `config`）。
 *
 * ## 上报口径：与 custody 面同源折叠（PR #157 评审 M1）
 *
 * 插件的「`allowlist` + 空名单」是 fail-open（access-control 放行所有人，#132），
 * 而 core 的 allowlist + 空名单是「全部拒绝」——直传原始值会让审计报
 * "DMs are locked"，与 custody 面对同一账户的 `open + ['*']` 结论相反。
 * 故上报前经 `foldQqbotDmPolicy` 折叠：`open` / 空名单 / 归一化后含 `*` ⇒
 * `open` + `['*']`；非空名单 ⇒ `allowlist` + 归一化名单；`pairing` 恒不折叠。
 * ⚠️ 默认安装（allowlist + 空名单）因此在审计里显示 "DMs are open"——这是
 * **准确**的（与插件实际行为一致）。`disabled` / 未知值不在折叠函数内，
 * 保持如实上报原始 mode 与原始名单。
 *
 * 同步变体的理由：取值只读内存产物（`resolveQQBotAccount` / 巡检都不读盘），
 * 异步变体 `resolveDmPolicyAsync` 没有必要——框架取值口径是
 * `resolveDmPolicyAsync ?? resolveDmPolicy`，声明同步版即可。
 *
 * 刻意**不声明**（回归测试 tests/security-adapter.test.ts 锁定）：
 * - `resolveDirectToolPolicy`：框架仅在 chatType==='direct' 的会话上调用
 *   它取**工具** allow/deny（参考 Telegram：读 dm 侧 tools/toolsBySender
 *   配置）。QQ 没有 c2c 维度的工具策略配置面（群维度的
 *   `groups.<id>.tools` 已由 `groups.resolveToolPolicy` 声明，同一事实源
 *   `config.ts` 的 `resolveGroupToolPolicyConfig`）；把 dmPolicy（准入）
 *   映射成工具白/黑名单是语义错配，故不声明。
 * - `dmRouting.resolveDmScope / resolveDmRoute`：钉版框架里
 *   `resolveAgentRoute` 对入参 dmScope 的优先级是
 *   `dmScope ?? cfg.session?.dmScope ?? 'main'`——通道返回非 undefined
 *   会**覆盖**用户显式 `session.dmScope`（如 per-peer 隔离），而 QQ c2c
 *   会话粒度本就完全遵循框架该配置链（默认 main 共享，红线见
 *   `src/dispatch/README.md` §「相关红线」），通道侧没有任何额外语义可加。
 */
export const qqbotSecurityAdapter = {
  collectAuditFindings,
  dm: {
    channelKey: 'qqbot',
    // 折叠后的 DM 策略；disabled / 未知值不折叠 ⇒ 如实上报原始 mode
    resolvePolicy: (account: ResolvedQQBotAccount) => {
      const access = resolveQqbotAccessPolicy(account);
      return foldQqbotDmPolicy(access.dmMode, access.dmAllowFrom)?.policy ?? access.dmMode;
    },
    // 折叠后的名单：open ⇒ ['*']；allowlist ⇒ 归一化名单；pairing ⇒ trim 后
    // 的条目（为空则 []）；disabled / 未知值 ⇒ 原始名单
    resolveAllowFrom: (account: ResolvedQQBotAccount) => {
      const access = resolveQqbotAccessPolicy(account);
      const folded = foldQqbotDmPolicy(access.dmMode, access.dmAllowFrom);
      return folded ? folded.allowFrom ?? [] : access.dmAllowFrom;
    },
    // 与 manifest schema 的 dmPolicy default 及中间件兜底同值：
    // 三处一致（配置缺省时三面结论仍相同）。
    defaultPolicy: 'allowlist',
    policyPathSuffix: 'dmPolicy',
    approveChannelId: 'qqbot',
    // 白名单归一化单一事实源（issue #134）：core 侧匹配经同一函数折叠，
    // 与插件中间件的匹配语义一致（大写向、剥 qqbot: 前缀）。
    normalizeEntry: normalizeAllowFromEntry,
  },
} as const;
