/**
 * QQ Bot ChannelPlugin 定义
 *
 * 使用 createChatChannelPlugin 构建标准插件
 */

import { createChatChannelPlugin } from 'openclaw/plugin-sdk/channel-core';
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
  resolveRequireMention,
  resolveGroupConfig,
  resolveGroupToolPolicyConfig,
  applyQQBotAccountConfig,
  inspectQQBotAccount,
} from './config.js';
import { qqbotSetupWizard } from './setup/surface.js';
import { qqbotLogin } from './setup/login.js';
import { createQQBotPluginBase } from './plugin-base.js';
import { qqbotMessageAdapter } from './message-adapter.js';
import { qqbotDirectoryAdapter } from './directory-adapter.js';
import { qqbotResolverAdapter } from './resolver-adapter.js';
import { qqbotMessagingAdapter } from './messaging-adapter.js';
import { qqbotStatusAdapter } from './status-adapter.js';
import { qqbotGatewayAdapter } from './gateway-adapter.js';
import { qqbotChannelOutbound } from './outbound-adapter.js';
import { qqbotAgentPromptAdapter } from './agent-prompt-adapter.js';
import { getQQBotApprovalCapability } from './features/approval-capability.js';
import { stripMentionText } from './utils/mention.js';
import { readQQBotDisplayMentions } from './features/display-mentions.js';
import { normalizeAllowFromEntry } from './utils/allow-from.js';
import { foldQqbotDmPolicy, resolveQqbotAccessPolicy } from './middleware/access-policy.js';

/**
 * QQBot Threading Adapter
 *
 * QQBot 无 thread/topic（平台没有话题/线程概念），但 buildToolContext **不能**
 * 返回 undefined：框架在 message_tool_only（room_event）模式下，靠它提供的
 * currentChannelId/currentMessagingTarget 解析 message 工具的隐式当前来源
 * 路由——缺失时发送会落入 internal-ui sink（只进 openclaw 会话记录/WebUI，
 * QQ 侧无消息、无出站 HTTP 请求；2026-09-09 用户反馈事故）。context.To 即
 * 限定可路由目标（qqbot:group:{gid} / qqbot:c2c:{openid}），直接透传即可。
 *
 * ## 两条 replyToMode 通道（作用面不同，勿合并成一个取值）
 *
 * | 声明点 | 作用面 | 本插件取值 |
 * |---|---|---|
 * | `resolveReplyToMode()` | **主回复路径**（agent-runner-run / dispatch-from-config / get-reply）的 applyReplyToMode | `'off'` |
 * | `buildToolContext().replyToMode` | **message 工具的隐式锚点**（core 的 resolveAndApplyOutboundReplyToId） | `'all'` |
 *
 * - 主回复保持 `'off'`：主回复的锚点由 dispatch 侧**显式**挂载
 *   （deliverCtx.replyToId，见 src/dispatch/dispatch.ts），框架无需再自动补
 *   一次；改成 `'all'` 会让主回复重复挂锚点，且会连带影响
 *   agent-runner-run / dispatch-from-config / get-reply 三条路径。
 * - message 工具改 `'all'`：room_event 的最终发言**必须**走 message 工具
 *   （message_tool_only），此前该路径拿不到隐式锚点 ⇒ 只能主动发送
 *   （不呈现为「回复」，且受 QQ 主动消息频次约束）。
 *
 * 隐式锚点不是无条件生效——core 目标闸门 + core 消耗语义 + 插件配额闸门：
 * - core 目标闸门：显式 to/target 必须与 currentMessagingTarget /
 *   currentChannelId **逐字相等**，否则不挂锚点（安全降级主动）；
 * - core 消耗语义：`'first'` 是单次消耗（分块只有首段带锚点），`'all'`
 *   每段都带（平台实测同 msg_id 递增 msg_seq 1→10 全部受理）；
 * - 插件配额闸门（features/quota-manager.ts）：锚点未登记 / 已过期 / 判死
 *   ⇒ 拒绝 ⇒ 发送降级主动（cron 的 occurrence id 等假 id 由此挡住）。
 *
 * 锚点来源是 core 的 currentMessageId：插件**不**返回该 key ⇒ core 回落到
 * sessionCtx.MessageSid（即入站消息的真实 msg_id）。插件侧**不**从
 * msgid-cache 里挑 msg_id（挂 msg_id 语义 = 「回复那条消息」，挑错即引错
 * 引用）。
 */
export const qqbotThreadingAdapter = {
  resolveReplyToMode: () => 'off' as const,
  buildToolContext: ({ context }: {
    context: { To?: string; From?: string; ChatType?: string };
  }) => {
    const target = context.To || context.From;
    if (!target) return undefined;
    return {
      currentChannelId: target,
      currentMessagingTarget: target,
      ...(context.ChatType === 'group' || context.ChatType === 'direct'
        ? { currentChatType: context.ChatType as 'group' | 'direct' }
        : {}),
      replyToMode: 'all' as const,
    };
  },
  resolveAutoThreadId: () => undefined,
};

/**
 * restricted 群的工具白名单与工具策略解析已移到 `config.ts`
 * （`RESTRICTED_DEFAULT_TOOLS` / `resolveGroupToolPolicyConfig`）。
 *
 * 移走的原因：room_event 的 message 工具守卫必须与本 adapter 算出**同一份**
 * 工具策略——两边结果不一致就会出现"框架允许发消息、插件却判定不能发"
 * （或反之）的错配。
 *
 * ⚠️ 红线（2026-10-06 线上事故，openclaw 9.5→9.7 升级后复发）：
 * 框架会把 groups.resolveToolPolicy 的返回值作为会话工具策略真正
 * 应用到 run 的工具集——`{ allow: [] }`（空允许清单）= 什么都不允许，连
 * message 工具都会被过滤掉。room_event 群的最终文本被结构性压制
 * （message_tool_only），发言必须走 message 工具——工具没了 = 群彻底沉默。
 * 旧框架（≤9.5）不把该返回值应用到 run 工具集，所以旧的
 * `restricted → { allow: [] }` 映射当时无害、升级后致命。
 *
 * 现行语义（对齐最新 telegram 的群聊处理：群聊不收紧 conversation 级策略，
 * 群限制交给配置显式声明）：
 * - full → undefined（完全交给 agent 自身 tools.profile）
 * - restricted → 安全白名单（信息类/会话类工具；**必须含 message**；
 *   不含 exec/process/文件写入/控制面/平台写操作——平台写接口支持任意
 *   method+path 的写请求，提示词诱导即可变更/删除平台资源，
 *   不得进 restricted 白名单）
 * - none → { allow: [], deny: ['*'] }（管理员显式全禁，保持原义）
 */

/**
 * QQBot Groups Adapter
 */
export const qqbotGroupsAdapter = {
  resolveRequireMention: ({ cfg, accountId, groupId }: {
    cfg: OpenClawConfig;
    accountId?: string | null;
    groupId?: string | null;
  }) => {
    if (!groupId) return undefined;
    return resolveRequireMention(cfg, groupId, accountId ?? undefined);
  },

  resolveToolPolicy: ({ cfg, accountId, groupId }: {
    cfg: OpenClawConfig;
    accountId?: string | null;
    groupId?: string | null;
  }) => {
    if (!groupId) return undefined;
    // 统一走 config.ts 的共享解析（与 room_event 的 message 工具守卫同源）：
    // 用户显式配置的 groups.<id>.tools 原样透传；未声明时按 toolPolicy 兜底。
    return resolveGroupToolPolicyConfig(cfg, accountId ?? undefined, groupId);
  },

  resolveGroupIntroHint: ({ cfg, accountId, groupId }: {
    cfg: OpenClawConfig;
    accountId?: string | null;
    groupId?: string | null;
  }) => {
    if (!groupId) return undefined;
    const groupCfg = resolveGroupConfig(cfg, groupId, accountId ?? undefined);
    return groupCfg.name ? `当前群: ${groupCfg.name}` : undefined;
  },
};

/**
 * QQBot Mentions Adapter
 *
 * 两个钩子**职责不同，不要合并**：
 * - `stripMentions` —— **入站清洗**：把 `<@!openid>` 换成 `@昵称`，
 *   这是**模型看到的那份文本**的加工（`src/utils/mention.ts`）；
 * - `readDisplayMentions` —— **读取期展示投影**（issue #123）：只影响归档
 *   消息在会话列表 / WebUI 里的显示形态，**不改**源文本、**不改**模型文本、
 *   **不改**路由/授权、**不产生**提及通知（`src/features/display-mentions.ts`）。
 */
const qqbotMentionsAdapter = {
  stripMentions: ({ text, ctx }: { text: string; ctx: unknown }) => {
    const mentions = (ctx as any)?.mentions;
    return stripMentionText(text, mentions);
  },
  readDisplayMentions: (text: string) => readQQBotDisplayMentions(text),
};

/**
 * QQBot Setup Adapter
 */
const qqbotSetupAdapter = {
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
const qqbotConfigAdapter = {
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
const qqbotSecurityAdapter = {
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

/**
 * QQBot Channel Plugin
 *
 * `security` 是 `createChatChannelPlugin` 的顶层参数（与 `base` 平级，
 * 简写形态 `security.dm` 只在顶层参数位有效；放进 `base` 里只剩完整
 * 形态 `ChannelSecurityAdapter`，类型检查会拦下）。
 */
export const qqbotPlugin = createChatChannelPlugin({
  base: {
    ...createQQBotPluginBase(),

    config: qqbotConfigAdapter,

    message: qqbotMessageAdapter,
    messaging: qqbotMessagingAdapter,
    directory: qqbotDirectoryAdapter,
    resolver: qqbotResolverAdapter,
    status: qqbotStatusAdapter,
    gateway: qqbotGatewayAdapter,
    outbound: qqbotChannelOutbound,

    agentPrompt: qqbotAgentPromptAdapter,
    // ⚠️ 不声明 heartbeat 适配器（PR-3 阶段 1，删除 #199 死代码）：
    // openclaw 的 typing 生命周期只调 `heartbeat.sendTypingGuarded`
    // （2026.11.12 / 2026.12.10 两版 dist 实测），`heartbeat.sendTyping`
    // 零调用——此前那套实现永不执行。官方文档
    // `docs/plugins/sdk-channel-plugins/status-and-media.md:42` 仍写
    // 「暴露 heartbeat.sendTyping(...)」，与实现不一致，照文档加回来会
    // 再造一份死代码。turn 内的 typing 指示器走 middleware/typing.ts。
    threading: qqbotThreadingAdapter,
    groups: qqbotGroupsAdapter,
    mentions: qqbotMentionsAdapter,

    setup: qqbotSetupAdapter,
    // setupWizard / auth.login 直接按框架契约类型赋值——
    // 双重类型断言会遮蔽契约漂移（框架改签名时 typecheck 不再报错），
    // 故此处**不写**双重断言（issue #136）。
    setupWizard: qqbotSetupWizard,
    auth: { login: qqbotLogin },

    approvalCapability: getQQBotApprovalCapability(),
  },

  security: qqbotSecurityAdapter,
});
