import type { ResolvedQQBotAccount, QQBotAccountConfig, ToolPolicy, GroupConfig, GroupCoalesceConfig, GroupToolPolicy, ProgressCardConfig, QQBotInlineButtonsScope } from "./types.js";
import type { OpenClawConfig, GroupPolicy } from "openclaw/plugin-sdk";
import fs from "node:fs";
import { parseTarget } from "./outbound/target.js";
import { resolveQqbotAccessPolicy } from "./middleware/access-policy.js";

// ============ Agent-aware mentionPatterns 解析 ============

export type AgentEntry = { id?: string; groupChat?: { mentionPatterns?: string[]; historyLimit?: number; unmentionedInbound?: 'user_request' | 'room_event' } };

/**
 * 在配置中定位 agent 条目，兼容两种形态：
 * - `agents.entries`（对象，键即 agent id）——框架现行形态
 * - `agents.list`（数组，条目带 id 字段）——旧形态，保底兼容
 *
 * 2026-10-06 线上事故：只读 `agents.list` 时，entries 形态下 mentionPatterns
 * 永远解析为空数组，room_event 群的称呼唤醒（如「沈处」）全部失效——
 * 本应唤醒为 user_request 的消息被归为 room_event，回复权被压制成结构性沉默。
 */
export function findAgentEntry(cfg: OpenClawConfig, agentId: string): AgentEntry | undefined {
  const agents = (cfg as Record<string, unknown>).agents as
    | { list?: AgentEntry[]; entries?: Record<string, AgentEntry> }
    | undefined;
  if (!agents) return undefined;
  const trimmed = agentId.trim();
  if (trimmed && agents.entries) {
    const direct = agents.entries[trimmed];
    if (direct) return direct;
    const wanted = trimmed.toLowerCase();
    for (const key of Object.keys(agents.entries)) {
      if (key.trim().toLowerCase() === wanted) return agents.entries[key];
    }
  }
  return agents.list?.find((a) => a.id?.trim().toLowerCase() === trimmed.toLowerCase());
}

/**
 * 解析 mentionPatterns（agent → global → 空数组）
 *
 * 优先级：
 *   1. agents.entries[agentId].groupChat.mentionPatterns（现行）
 *      / agents.list[<id 条目>].groupChat.mentionPatterns（旧形态）
 *   2. messages.groupChat.mentionPatterns
 *   3. []
 */
export function resolveMentionPatterns(cfg: OpenClawConfig, agentId?: string): string[] {
  // 1. agent 级别（agents.entries 现行形态 / agents.list 旧形态）
  if (agentId) {
    const agentGroupChat = findAgentEntry(cfg, agentId)?.groupChat;
    if (agentGroupChat && Object.hasOwn(agentGroupChat, "mentionPatterns")) {
      return agentGroupChat.mentionPatterns ?? [];
    }
  }
  // 2. 全局级别
  const globalGroupChat = (cfg as any)?.messages?.groupChat;
  if (globalGroupChat && typeof globalGroupChat === "object" && Object.hasOwn(globalGroupChat, "mentionPatterns")) {
    return (globalGroupChat as { mentionPatterns?: string[] }).mentionPatterns ?? [];
  }
  // 3. 空数组
  return [];
}

export const DEFAULT_ACCOUNT_ID = "default";

interface QQBotChannelConfig extends QQBotAccountConfig {
  /** HTTP/WebSocket User-Agent 追加后缀 */
  userAgentSuffix?: string;
  accounts?: Record<string, QQBotAccountConfig>;
}

// ============ 群消息策略 ============

// 群准入策略默认值——与 manifest（openclaw.plugin.json 顶层 + accounts.<id> 两处
// default）、access-policy.ts 兜底、access-control.ts 群兜底四处同值（issue #160）。
// 本处只喂互动事件 ack 的 claw_cfg.group_policy 遥测（gateway/event-handlers.ts），
// 不是准入闸门。
const DEFAULT_GROUP_POLICY: GroupPolicy = "allowlist";

/** 群历史缓存条数默认值 */
export const DEFAULT_GROUP_HISTORY_LIMIT = 100;

/** 群消息合并默认配置 */
const DEFAULT_GROUP_COALESCE_CONFIG: Required<GroupCoalesceConfig> = {
  enabled: true,
  // 默认走插件侧合批：框架的 collect 队列按 senderId 分组，同群不同
  // 发言人的消息永远合并不了（实现为持久化入站队列 features/ingress-queue.ts
  // + ingress-batcher.ts）。
  strategy: 'plugin',
  maxBatchSize: 10,
};

const DEFAULT_GROUP_CONFIG: Omit<Required<GroupConfig>, "mode" | "prompt" | "coalesce" | "historyMode" | "unmentionedInbound" | "roomEventRequireMessageTool" | "tools"> & { coalesce: Required<GroupCoalesceConfig>; historyMode: 'clear' | 'rolling'; unmentionedInbound: 'user_request' | 'room_event' } = {
  requireMention: true,
  ignoreOtherMentions: false,
  toolPolicy: "restricted",
  name: "",
  historyLimit: DEFAULT_GROUP_HISTORY_LIMIT,
  historyMode: "clear",
  unmentionedInbound: "user_request",
  coalesce: DEFAULT_GROUP_COALESCE_CONFIG,
};

/** 默认群消息行为 PE（可通过配置覆盖） */
const DEFAULT_GROUP_PROMPT = [
  "若发送者为机器人，仅在对方明确@你提问或请求协助具体任务时，以简洁明了的内容回复，",
  "避免与其他机器人产生抢答或多轮无意义对话。",
  "在群聊中优先让人类用户的消息得到响应，机器人之间保持协作而非竞争，确保对话有序不刷屏。",
].join("");

/** 解析群消息策略 */
export function resolveGroupPolicy(cfg: OpenClawConfig, accountId?: string): GroupPolicy {
  const account = resolveQQBotAccount(cfg, accountId);
  return account.config?.groupPolicy ?? DEFAULT_GROUP_POLICY;
}

export type ResolvedGroupConfig = Omit<Required<GroupConfig>, "mode" | "prompt" | "coalesce" | "historyMode" | "unmentionedInbound" | "roomEventRequireMessageTool" | "tools"> & {
  prompt: string;
  coalesce: Required<GroupCoalesceConfig>;
  historyMode: 'clear' | 'rolling';
  unmentionedInbound: 'user_request' | 'room_event';
  /** 显式 auto 高于框架配置，隐式 auto 仅在没有任何手动策略时生效。 */
  autoScope?: 'explicit' | 'default';
  /**
   * 群级**显式**配置的 unmentionedInbound（未显式配置时为 undefined）。
   *
   * 与 `unmentionedInbound` 的区别：后者是"带上默认值"的解析结果，不能用来判断
   * 用户是否显式配过——而入站策略回落链（群级 > per-agent > 全局）必须区分
   * "显式配了 user_request" 与 "没配"。见 features/room-event.ts。
   */
  unmentionedInboundExplicit?: 'user_request' | 'room_event';
  /** room_event 是否强制要求 message 工具可用（默认 true，见 GroupConfig 注释） */
  roomEventRequireMessageTool?: boolean;
  /** 群级工具白名单（显式声明时原样透传给框架） */
  tools?: GroupToolPolicy;
};

/**
 * 大小写不敏感的群配置查找（对齐框架 group-policy 的 resolveScopeKeyCaseInsensitive）。
 *
 * 背景（2026-10-06 线上事故）：框架回调 groups adapter 时传入的 groupId 派生自
 * session key（约定小写，如 `agent:main:qqbot:group:faab4eef…`），而 QQ 群
 * openid 原生大写、用户配置键通常也是大写。精确匹配会让 adapter 路径永远
 * 查不到具体群配置，全部落到默认值——默认 toolPolicy=restricted 经 adapter
 * 旧映射变成空允许清单，框架把它应用到 run 工具集后，
 * qqbot 所有群的工具被清空（room_event 群因发言必须走 message 工具而彻底
 * 沉默）。插件自身的 dispatch 路径用原始大写 openid，不受影响。
 *
 * 匹配顺序：精确命中 > lowercase 等值 > 无（落默认值）。"*" 不参与模糊匹配。
 *
 * 大小写变体键的语义：若配置同时存在同一群的大小写两个键（如线上应急的
 * 大写+小写双键 toolPolicy），所有调用方对**任一形态 id** 的解析保持一致——
 * 精确命中各自键、其余形态走 lowercase 等值扫描（取第一个等值键）。因此
 * 双键**必须配相同值**（应急指南如此要求）；若配了冲突值，精确命中方与
 * 模糊命中方可能拿到不同条目，属配置错误，此处不做静默合并。
 */
/**
 * 解析群配置的**现有键名**：精确命中 > lowercase 等值 > undefined。
 *
 * 供读取（lookupGroupEntry）与写入（setGroupRequireMention 等配置变更路径）
 * 共用：写入方必须用它找到现有键再更新，避免按事件原始大小写直接写入
 * 制造同一群的第二个大小写变体键（双键冲突会与 lookupGroupEntry 的
 * 精确优先语义互相踩踏，Sourcery 二轮评审 #2）。
 */
export function resolveGroupConfigKey(
  groups: Record<string, GroupConfig>,
  groupOpenid: string,
): string | undefined {
  if (Object.hasOwn(groups, groupOpenid)) return groupOpenid;
  const wanted = groupOpenid.trim().toLowerCase();
  if (!wanted || wanted === "*") return undefined;
  return Object.keys(groups).find((key) => key.trim().toLowerCase() === wanted);
}

function lookupGroupEntry(
  groups: Record<string, GroupConfig>,
  groupOpenid: string,
): GroupConfig {
  const key = resolveGroupConfigKey(groups, groupOpenid);
  return key ? (groups[key] ?? {}) : {};
}

export function resolveGroupConfigFromAccount(account: ResolvedQQBotAccount, groupOpenid: string): ResolvedGroupConfig {
  const groups = account.config?.groups ?? {};
  const wildcardCfg = groups["*"] ?? {};
  const specificCfg = lookupGroupEntry(groups, groupOpenid);
  const accountDefaultRequireMention = account.config?.defaultRequireMention ?? DEFAULT_GROUP_CONFIG.requireMention;
  const accountDefaultCoalesce = account.config?.groupCoalesce ?? DEFAULT_GROUP_COALESCE_CONFIG;

  // 合并配置解析优先级：群级 → 通配群（"*"）→ 账号级 → 默认
  // （与 requireMention 等字段同款回落链）
  const coalesce = {
    enabled: specificCfg.coalesce?.enabled ?? wildcardCfg.coalesce?.enabled ?? accountDefaultCoalesce.enabled ?? DEFAULT_GROUP_COALESCE_CONFIG.enabled,
    strategy: specificCfg.coalesce?.strategy ?? wildcardCfg.coalesce?.strategy ?? accountDefaultCoalesce.strategy ?? DEFAULT_GROUP_COALESCE_CONFIG.strategy,
    maxBatchSize: specificCfg.coalesce?.maxBatchSize ?? wildcardCfg.coalesce?.maxBatchSize ?? accountDefaultCoalesce.maxBatchSize ?? DEFAULT_GROUP_COALESCE_CONFIG.maxBatchSize,
  };

  // 群级显式值（不含默认值）：入站策略回落链据此判断"用户是否显式配过"
  const mode = specificCfg.mode ?? (specificCfg.unmentionedInbound ? undefined : wildcardCfg.mode);
  const legacyGate = specificCfg.requireMention ?? wildcardCfg.requireMention ?? account.config?.defaultRequireMention;
  const autoScope = mode === 'auto' ? 'explicit'
    : !mode && legacyGate === undefined && !specificCfg.unmentionedInbound && !wildcardCfg.unmentionedInbound
      ? 'default' : undefined;
  const unmentionedInboundExplicit = mode === 'auto' ? undefined : mode === 'mention' ? 'user_request'
    : mode ?? specificCfg.unmentionedInbound ?? wildcardCfg.unmentionedInbound;

  return {
    requireMention: mode ? true : specificCfg.requireMention ?? wildcardCfg.requireMention ?? accountDefaultRequireMention,
    ignoreOtherMentions: specificCfg.ignoreOtherMentions ?? wildcardCfg.ignoreOtherMentions ?? DEFAULT_GROUP_CONFIG.ignoreOtherMentions,
    toolPolicy: specificCfg.toolPolicy ?? wildcardCfg.toolPolicy ?? DEFAULT_GROUP_CONFIG.toolPolicy,
    name: specificCfg.name ?? wildcardCfg.name ?? DEFAULT_GROUP_CONFIG.name,
    prompt: specificCfg.prompt ?? wildcardCfg.prompt ?? DEFAULT_GROUP_PROMPT,
    historyLimit: specificCfg.historyLimit ?? wildcardCfg.historyLimit ?? DEFAULT_GROUP_CONFIG.historyLimit,
    historyMode: specificCfg.historyMode ?? wildcardCfg.historyMode ?? DEFAULT_GROUP_CONFIG.historyMode,
    unmentionedInbound: unmentionedInboundExplicit ?? DEFAULT_GROUP_CONFIG.unmentionedInbound,
    unmentionedInboundExplicit,
    autoScope,
    roomEventRequireMessageTool: specificCfg.roomEventRequireMessageTool ?? wildcardCfg.roomEventRequireMessageTool,
    coalesce,
  };
}

export function resolveGroupConfig(cfg: OpenClawConfig, groupOpenid: string, accountId?: string): ResolvedGroupConfig {
  return resolveGroupConfigFromAccount(resolveQQBotAccount(cfg, accountId), groupOpenid);
}

/** 解析群是否需要 @机器人才响应 */
export function resolveRequireMention(cfg: OpenClawConfig, groupOpenid: string, accountId?: string): boolean {
  return resolveGroupConfig(cfg, groupOpenid, accountId).requireMention;
}

/** 解析群工具策略 */
export function resolveToolPolicy(cfg: OpenClawConfig, groupOpenid: string, accountId?: string): ToolPolicy {
  return resolveGroupConfig(cfg, groupOpenid, accountId).toolPolicy;
}

/**
 * restricted 群的结构性工具集（兜底层）。
 *
 * **必须含 message**：room_event 群的发声唯一通道就是 message 工具
 * （最终文本不投递），缺了它群就永久沉默——2026-10-06 线上事故即此。
 *
 * 不含 exec/process/文件写入/控制面。群管理工具独立校验发言人和机器人的 QQ 权限。
 */
export const RESTRICTED_DEFAULT_TOOLS = [
  'message',
  'web_search',
  'web_fetch',
  'x_search',
  'session_status',
  'heartbeat_respond',
  'view_image',
  'tts',
  'cron',
  // progress_card：纯会话级状态工具（无副作用），restricted 群显式开
  // progressCard.scope 后 agent 才能维护卡片（2026-10-08 进度卡片功能）
  'progress_card',
  'qqbot_group_admin',
] as const;

/**
 * 解析某个群的**最终工具策略**（插件交给框架的那份）。
 *
 * 优先级：
 *   1. 用户显式配置的 `channels.qqbot.groups.<id>.tools`（原样透传）
 *   2. `toolPolicy` 兜底：full → undefined（交给 agent 的 tools.profile）
 *      / none → 全禁 / restricted → RESTRICTED_DEFAULT_TOOLS
 *
 * **唯一事实来源**：channel.ts 的 groups adapter 与 room_event 的
 * message 工具守卫都调用本函数——两边算出不同结果就会导致"框架允许发消息
 * 但插件判定不能发"（或反之），故必须共用。
 */
/**
 * 群聊工具策略里**始终禁用** `ask_user`（群聊没有 ask_user 工具）。
 *
 * OpenClaw 的 `agentPrompt.questionInputMode` 是**频道级**声明，不区分群聊 /
 * 私聊 ⇒ 不能让群聊拿到 `ask_user` 只能靠群工具策略：restricted / full /
 * 显式 `groups.<id>.tools` 三条路径都补上 `deny: ['ask_user']`（deny 优先于
 * allow；full 用 `{ deny: ['ask_user'] }` 保持其它工具不收紧，已显式 deny
 * `*` 的不重复追加）。`groupId` 缺失（私聊）不调用本函数。
 */
function withGroupAskUserDenied(policy: GroupToolPolicy): GroupToolPolicy {
  const deny = Array.isArray(policy.deny) ? policy.deny : [];
  if (deny.some((entry) => entry === '*' || entry === 'ask_user')) return policy;
  return { ...policy, deny: [...deny, 'ask_user'] };
}

export function resolveGroupToolPolicyConfig(
  cfg: OpenClawConfig,
  accountId: string | undefined | null,
  groupOpenid: string,
): GroupToolPolicy | undefined {
  const qqbotCfg = (cfg.channels?.qqbot ?? {}) as Record<string, unknown>;
  const accounts = qqbotCfg.accounts as Record<string, Record<string, unknown>> | undefined;
  const groups = (
    accountId && accountId !== 'default' && accounts?.[accountId]
      ? accounts[accountId]?.groups
      : qqbotCfg.groups
  ) as Record<string, { tools?: unknown }> | undefined;

  if (groups) {
    const matchedKey = resolveGroupConfigKey(groups as Record<string, GroupConfig>, groupOpenid);
    const matchedEntry = matchedKey ? groups[matchedKey] : undefined;
    if (matchedEntry?.tools !== undefined) {
      // 用户显式配置的 tools 原样透传语义保留，但群聊永远拿不到 ask_user
      return withGroupAskUserDenied(matchedEntry.tools as GroupToolPolicy);
    }
  }

  const toolPolicy = resolveToolPolicy(cfg, groupOpenid, accountId ?? undefined);
  // full：不收紧其它工具，只额外 deny ask_user（群聊没有该工具）
  if (toolPolicy === 'full') return { deny: ['ask_user'] };
  if (toolPolicy === 'none') return { allow: [], deny: ['*'] }; // 管理员全禁
  return { allow: [...RESTRICTED_DEFAULT_TOOLS], deny: ['ask_user'] };
}

/**
 * 解析 User-Agent 追加后缀（仅通道级：channels.qqbot.userAgentSuffix）
 */
export function resolveUserAgentSuffix(cfg: OpenClawConfig): string {
  const qqbot = cfg.channels?.qqbot as QQBotChannelConfig | undefined;
  return qqbot?.userAgentSuffix ? String(qqbot.userAgentSuffix).trim() : "";
}

function normalizeAppId(raw: unknown): string {
  if (raw === null || raw === undefined) return "";
  return String(raw).trim();
}

function firstNonEmptyEnv(...values: Array<string | undefined>): string {
  for (const value of values) {
    if (value?.trim()) return value.trim();
  }
  return "";
}

/** 文档变量名优先，同时兼容旧的下划线变量名。 */
export function resolveQQBotEnvAppId(): string {
  return firstNonEmptyEnv(process.env.QQBOT_APPID);
}

export function resolveQQBotEnvClientSecret(): string {
  return firstNonEmptyEnv(process.env.QQBOT_SECRET);
}

/**
 * 从 `clientSecretFile` 读取凭据
 *
 * 2026-10-20 修复：`clientSecretFile` 此前只是「声明了但从不读取」——
 * `resolveQQBotAccount` 会把 `secretSource` 标成 "file" 却把 `clientSecret` 留空，
 * 于是 `resolveDefaultQQBotAccountId` 认为该账号「可运行」并选中它，
 * 但网关启动时又因 `clientSecret` 为空直接放弃（`gateway/lifecycle.ts`），
 * 用户表现为「配了文件凭据却静默起不来」。
 *
 * ## 调用位置（重要）
 *
 * 只在**账号启动时**读一次（`gateway/lifecycle.ts`），**不在** `resolveQQBotAccount`
 * 里读——后者是热路径，同步读盘会阻塞事件循环（网络挂载上的 stat/read 可能卡住
 * 整个进程），而且只读巡检路径（`config.inspectAccount`）也不该materialize凭据。
 *
 * ## 缓存
 *
 * 进程内按 `mtimeMs + size + ino` 缓存。**只看 mtime 不够**：轮转密钥时若新文件
 * 沿用旧 mtime（备份还原、`cp -p`、某些挂载的时间精度），会读到旧值。
 * 加上 size + ino 后，换文件必然换 inode；同 inode 原地改写则由 mtime/size 捕获。
 */
const clientSecretFileCache = new Map<string, { value: string; stamp: string }>(); // shared-state:exempt(read-only-cache)

function clientSecretFileStamp(stat: fs.Stats): string {
  return `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
}

export function readQQBotClientSecretFile(filePath: string): string {
  const trimmedPath = filePath.trim();
  if (!trimmedPath) return "";
  try {
    const stat = fs.statSync(trimmedPath);
    const stamp = clientSecretFileStamp(stat);
    const cached = clientSecretFileCache.get(trimmedPath);
    if (cached && cached.stamp === stamp) {
      return cached.value;
    }
    const value = fs.readFileSync(trimmedPath, "utf8").trim();
    clientSecretFileCache.set(trimmedPath, { value, stamp });
    return value;
  } catch {
    clientSecretFileCache.delete(trimmedPath);
    return "";
  }
}

/**
 * 把凭据文件的值materialize进运行期账号
 *
 * 仅在**账号启动时**调用一次（`gateway/lifecycle.ts`）。返回带凭据的新账号对象；
 * 读不到（文件缺失 / 权限不足 / 未配置文件路径）时原样返回，调用方据此走
 * 「暂存备份恢复」或报错路径。
 */
export function materializeQQBotAccountSecret(
  account: ResolvedQQBotAccount,
): ResolvedQQBotAccount {
  if (account.clientSecret) return account;
  if (account.secretSource !== "file" || !account.clientSecretFile) return account;
  const secret = readQQBotClientSecretFile(account.clientSecretFile);
  if (!secret) return account;
  return { ...account, clientSecret: secret };
}

/**
 * 列出所有 QQBot 账户 ID
 */
export function listQQBotAccountIds(cfg: OpenClawConfig): string[] {
  const ids = new Set<string>();
  const qqbot = cfg.channels?.qqbot as QQBotChannelConfig | undefined;

  if (qqbot?.appId || resolveQQBotEnvAppId()) {
    ids.add(DEFAULT_ACCOUNT_ID);
  }

  if (qqbot?.accounts) {
    for (const accountId of Object.keys(qqbot.accounts)) {
      if (qqbot.accounts[accountId]?.appId) {
        ids.add(accountId);
      }
    }
  }

  return Array.from(ids);
}

/**
 * 判断一个账号形状是否「可运行」：配置内声明了 appId、未被禁用，且配置内
 * 声明了凭据来源（内联 secret / secretFile / 环境变量 secret）。
 *
 * appId 必须来自配置——listQQBotAccountIds 只枚举配置里有 appId 的账号，
 * 框架据此决定启动哪些账号 ⇒ **被选中 ⇒ 可被枚举启动**这条一致性成立。
 *
 * ⚠️ 凭据暂存备份机制已移除（issue #143）⇒ 这里**不再有任何磁盘探测**：
 * 判定是纯内存的（根 `AGENTS.md` § Security「`resolveQQBotAccount` 是热路径，
 * 全程不读盘」）。
 *
 * 用于默认账号解析——只看 appId 是否存在会把已登出（secret 被删、appId 残留）
 * 或停用的顶层账号当成默认账号，导致 message 工具等框架侧主动发送解析到
 * 一个永远不会启动的账号（issue #15：Bot "default" not running）。
 */
function accountShapeRunnable(params: {
  appId: string;
  enabled: boolean;
  hasSecretSource: boolean;
}): boolean {
  if (!params.appId || !params.enabled) return false;
  return params.hasSecretSource;
}

/**
 * 获取默认账户 ID
 *
 * 优先返回「可运行」的账号：
 *   1. 顶层 default 账号可运行（appId + 凭证来源 + enabled）→ default
 *   2. 否则第一个可运行的命名账号（accounts.<id>）
 *   3. 都不可运行 → 保持旧行为返回 default（错误信息指向配置根因）
 */
export function resolveDefaultQQBotAccountId(cfg: OpenClawConfig): string {
  const qqbot = cfg.channels?.qqbot as QQBotChannelConfig | undefined;

  // 1. 如果默认账户可运行，返回 default
  if (qqbot?.appId || resolveQQBotEnvAppId()) {
    const runnable = accountShapeRunnable({
      appId: normalizeAppId(qqbot?.appId) || normalizeAppId(resolveQQBotEnvAppId()),
      enabled: qqbot?.enabled !== false,
      hasSecretSource: Boolean(
        qqbot?.clientSecret
        || qqbot?.clientSecretFile
        || resolveQQBotEnvClientSecret(),
      ),
    });
    if (runnable) return DEFAULT_ACCOUNT_ID;
  }

  // 2. 否则返回第一个可运行的命名账户
  if (qqbot?.accounts) {
    for (const [accountId, account] of Object.entries(qqbot.accounts)) {
      if (!account) continue;
      const runnable = accountShapeRunnable({
        appId: normalizeAppId(account.appId),
        enabled: account.enabled !== false,
        hasSecretSource: Boolean(account.clientSecret || account.clientSecretFile),
      });
      if (runnable) return accountId;
    }
  }

  // 3. 旧回退
  return DEFAULT_ACCOUNT_ID;
}

/**
 * 解析 QQBot 账户配置
 */
export function resolveQQBotAccount(
  cfg: OpenClawConfig,
  accountId?: string | null
): ResolvedQQBotAccount {
  const resolvedAccountId = accountId ?? resolveDefaultQQBotAccountId(cfg);
  const qqbot = cfg.channels?.qqbot as QQBotChannelConfig | undefined;

  // 基础配置
  let accountConfig: QQBotAccountConfig = {};
  let appId = "";
  let appIdSource: "config" | "env" | "none" = "none";
  let clientSecret = "";
  let secretSource: "config" | "file" | "env" | "none" = "none";

  if (resolvedAccountId === DEFAULT_ACCOUNT_ID) {
    // 默认账户从顶层读取（展开所有字段，避免遗漏新增配置项）
    const { accounts: _accounts, ...topLevelConfig } = qqbot ?? {} as QQBotChannelConfig;
    accountConfig = {
      ...topLevelConfig,
      markdownSupport: qqbot?.markdownSupport ?? true,
    };
    appId = normalizeAppId(qqbot?.appId);
    if (appId) appIdSource = "config";
  } else {
    // 命名账户从 accounts 读取
    const account = qqbot?.accounts?.[resolvedAccountId];
    accountConfig = account ?? {};
    appId = normalizeAppId(account?.appId);
    if (appId) appIdSource = "config";
  }

  // 解析 clientSecret
  if (accountConfig.clientSecret) {
    clientSecret = accountConfig.clientSecret;
    secretSource = "config";
  } else if (accountConfig.clientSecretFile) {
    // 凭据文件：**这里不读盘**。
    // resolveQQBotAccount 是热路径（每次出站发送都会解析一次账号），同步读盘会
    // 阻塞事件循环（网络挂载上的 stat/read 可能卡住整个进程）。
    // 文件在**账号启动时读一次**（gateway/lifecycle.ts），读到的值经
    // materializeQQBotAccountSecret 注入运行期账号。
    secretSource = "file";
  } else if (resolvedAccountId === DEFAULT_ACCOUNT_ID && resolveQQBotEnvClientSecret()) {
    clientSecret = resolveQQBotEnvClientSecret();
    secretSource = "env";
  }

  // AppId 也可以从环境变量读取
  if (!appId && resolvedAccountId === DEFAULT_ACCOUNT_ID) {
    appId = normalizeAppId(resolveQQBotEnvAppId());
    if (appId) appIdSource = "env";
  }

  return {
    accountId: resolvedAccountId,
    name: accountConfig.name,
    enabled: accountConfig.enabled !== false,
    appId,
    appIdSource,
    clientSecret,
    secretSource,
    clientSecretFile: secretSource === "file" ? accountConfig.clientSecretFile : undefined,
    systemPrompt: accountConfig.systemPrompt,
    markdownSupport: accountConfig.markdownSupport !== false,
    userAgentSuffix: resolveUserAgentSuffix(cfg),
    config: accountConfig,
  };
}

/**
 * 只读账户巡检结果
 *
 * 供 `config.inspectAccount` 使用：只描述配置状态，不做 token 交换 / 不触发扫码登录，
 * 供 `openclaw status`、`openclaw channels status`、doctor 等只读命令路径使用。
 */
export interface QQBotAccountInspection {
  accountId: string;
  name?: string;
  enabled: boolean;
  /** appId 就位且凭据非「未配置」即视为已配置 */
  configured: boolean;
  appIdSource: "config" | "env" | "none";
  appIdStatus: "available" | "missing";
  /** 凭据在配置里的来源（与「当前路径能否取到」是两件事） */
  secretSource: "config" | "file" | "env" | "none";
  /**
   * - `available`：凭据已在配置/环境变量中就位
   * - `configured_unavailable`：凭据来源已配置，但**当前只读路径不materialize**
   *   （凭据文件在运行期才读）
   * - `missing`：未配置任何凭据来源
   */
  secretStatus: "available" | "configured_unavailable" | "missing";
  /**
   * 准入策略投影——**只有这 4 个策略字段**，不含 `clientSecret` / `clientSecretFile`
   * 或任何凭据（`inspectAccount` 是只读巡检面，不 materialize 凭据）。
   *
   * 为什么必须有（PR #157 评审 B1）：框架 audit-channel 的
   * `resolveChannelAuditAccount` **优先**把巡检产物当 `account` 传给
   * `security.resolveDmPolicy`（钉版 2026.11.12：`config.inspectAccount` 存在即
   * 取巡检产物，产物为真值对象时**不回落** `resolveAccount`），而适配器读的是
   * `account.config.dmPolicy`——缺这个字段时恒读到默认值（`allowlist` + `[]`），
   * 连 `dmPolicy:'open'` 都被报成 "DMs are locked"。
   *
   * 字段形状 = `resolveQqbotAccessPolicy` 的输入（`account.config.*`），取值也
   * 经它（与 policy-injector / security 适配器同一事实源，不在此处内联兜底）。
   */
  config: Required<Pick<QQBotAccountConfig, "dmPolicy" | "allowFrom" | "groupPolicy" | "groupAllowFrom">>;
}

/**
 * 只读巡检某个 QQ Bot 账户
 *
 * 与 `resolveQQBotAccount` 的区别：**全程不读盘、不 materialize 运行期凭据**
 * （不读凭据文件、不做 token 交换、不触发扫码登录）——只读命令路径不该为了
 * 「描述配置」而产生副作用或阻塞 I/O。缺失时如实上报而非抛错。
 */
export function inspectQQBotAccount(
  cfg: OpenClawConfig,
  accountId?: string | null
): QQBotAccountInspection {
  const account = resolveQQBotAccount(cfg, accountId ?? undefined);
  // 策略投影经 resolveQqbotAccessPolicy 取值（单一事实源）；只投影策略字段
  const policy = resolveQqbotAccessPolicy(account);

  const appIdStatus: "available" | "missing" = account.appId ? "available" : "missing";

  let secretStatus: "available" | "configured_unavailable" | "missing";
  if (account.clientSecret) {
    // 配置内联 / 环境变量
    secretStatus = "available";
  } else if (account.secretSource === "file") {
    // 凭据文件已配置，但文件在账号启动时才读 → 当前只读路径不materialize
    secretStatus = "configured_unavailable";
  } else {
    // 未配置任何凭据来源（凭据暂存备份机制已移除，issue #143）
    secretStatus = "missing";
  }

  return {
    accountId: account.accountId,
    name: account.name,
    enabled: account.enabled,
    configured: appIdStatus === "available" && secretStatus !== "missing",
    appIdSource: account.appIdSource ?? "none",
    appIdStatus,
    secretSource: account.secretSource,
    secretStatus,
    config: {
      dmPolicy: policy.dmMode,
      allowFrom: policy.dmAllowFrom,
      groupPolicy: policy.groupMode,
      groupAllowFrom: policy.groupAllowFrom,
    },
  };
}

/**
 * 应用账户配置
 */
/**
 * 计算凭据字段（内联密钥 与 凭据文件 互斥）
 *
 * 两者同时存在时 `resolveQQBotAccount` 优先取内联密钥 → 凭据文件被**静默忽略**，
 * 用户表现为「配了 clientSecretFile 却还在用旧密钥」。故写入时强制互斥：
 * 写内联就清文件，写文件就清内联。
 */
function resolveCredentialFields(input: {
  clientSecret?: string;
  clientSecretFile?: string;
}): { clientSecret?: string; clientSecretFile?: string } {
  if (input.clientSecret) {
    return { clientSecret: input.clientSecret, clientSecretFile: undefined };
  }
  if (input.clientSecretFile) {
    return { clientSecret: undefined, clientSecretFile: input.clientSecretFile };
  }
  return {};
}

export function applyQQBotAccountConfig(
  cfg: OpenClawConfig,
  accountId: string,
  input: { appId?: string; clientSecret?: string; clientSecretFile?: string; name?: string }
): OpenClawConfig {
  const next = { ...cfg };
  const credentialFields = resolveCredentialFields(input);

  if (accountId === DEFAULT_ACCOUNT_ID) {
    // 如果没有设置过 allowFrom，默认设置为 ["*"]
    const existingConfig = (next.channels?.qqbot as QQBotChannelConfig) || {};
    const allowFrom = existingConfig.allowFrom ?? ["*"];

    next.channels = {
      ...next.channels,
      qqbot: {
        ...(next.channels?.qqbot as Record<string, unknown> || {}),
        enabled: true,
        allowFrom,
        ...(input.appId ? { appId: input.appId } : {}),
        ...credentialFields,
        ...(input.name ? { name: input.name } : {}),
      },
    };
  } else {
    // 如果没有设置过 allowFrom，默认设置为 ["*"]
    const existingAccountConfig = (next.channels?.qqbot as QQBotChannelConfig)?.accounts?.[accountId] || {};
    const allowFrom = existingAccountConfig.allowFrom ?? ["*"];

    next.channels = {
      ...next.channels,
      qqbot: {
        ...(next.channels?.qqbot as Record<string, unknown> || {}),
        enabled: true,
        accounts: {
          ...((next.channels?.qqbot as QQBotChannelConfig)?.accounts || {}),
          [accountId]: {
            ...((next.channels?.qqbot as QQBotChannelConfig)?.accounts?.[accountId] || {}),
            enabled: true,
            allowFrom,
            ...(input.appId ? { appId: input.appId } : {}),
            ...credentialFields,
            ...(input.name ? { name: input.name } : {}),
          },
        },
      },
    };
  }

  return next;
}

/** 解析群消息合并配置 */
export function resolveGroupCoalesceConfig(cfg: OpenClawConfig, groupOpenid: string, accountId?: string): Required<GroupCoalesceConfig> {
  return resolveGroupConfig(cfg, groupOpenid, accountId).coalesce;
}

/** 解析群消息合并是否启用 */
export function resolveGroupCoalesceEnabled(cfg: OpenClawConfig, groupOpenid: string, accountId?: string): boolean {
  return resolveGroupCoalesceConfig(cfg, groupOpenid, accountId).enabled;
}

/**
 * 解析 Progress Card（进度卡片）运行配置。
 *
 * 账号级配置（channels.qqbot.progressCard 或 accounts.<id>.progressCard），
 * 未配置时返回默认值：c2c 启用、群关闭（群被动锚点 TTL 仅 5min，需显式
 * scope 开启）。
 */
export function resolveProgressCardConfig(
  account: ResolvedQQBotAccount,
): Required<ProgressCardConfig> {
  const cfg = account.config?.progressCard;
  return {
    enabled: cfg?.enabled ?? true,
    scope: cfg?.scope ?? 'c2c',
    minIntervalMs: typeof cfg?.minIntervalMs === 'number' && cfg.minIntervalMs >= 0 ? cfg.minIntervalMs : 1500,
    maxPerTurn: typeof cfg?.maxPerTurn === 'number' && cfg.maxPerTurn >= 0 ? Math.floor(cfg.maxPerTurn) : 3,
    maxLines: typeof cfg?.maxLines === 'number' && cfg.maxLines >= 1 ? Math.floor(cfg.maxLines) : 8,
  };
}

// ============ 内联按钮作用域（issue #123）============

/**
 * 内联按钮作用域取值。
 *
 * 与框架 Telegram 侧的 `capabilities.inlineButtons` **同形**（off/dm/group/all/allowlist），
 * 让两个通道的配置心智一致；QQ 侧的落地见 `isQQBotInlineButtonsEnabledForTarget`。
 */
export const QQBOT_INLINE_BUTTONS_SCOPES = ['off', 'dm', 'group', 'all', 'allowlist'] as const;

/**
 * 默认作用域 = `all`（按钮全开）。
 *
 * ⚠️ **刻意不是 `allowlist`**：`allowlist` 的语义依赖「该会话本来就被服务」，
 * 而 pairing 用户（`dmPolicy: pairing`）的 openid 只在框架 pairing store 里、
 * 不在 `allowFrom` 白名单里 ⇒ 默认取 `allowlist` 会让**已配对用户的按钮静默消失**。
 * 默认取 `all` = 与 2026-11 之前（按钮恒可用）的行为一致，不引入行为回归。
 */
export const DEFAULT_QQBOT_INLINE_BUTTONS_SCOPE: QQBotInlineButtonsScope = 'all';

/** 归一化用户写入的作用域值；非法值回落到 undefined（⇒ 走默认） */
function normalizeInlineButtonsScope(raw: unknown): QQBotInlineButtonsScope | undefined {
  if (typeof raw !== 'string') return undefined;
  const normalized = raw.trim().toLowerCase();
  return (QQBOT_INLINE_BUTTONS_SCOPES as readonly string[]).includes(normalized)
    ? (normalized as QQBotInlineButtonsScope)
    : undefined;
}

/**
 * **无账号上下文**时的账号级作用域兜底。
 *
 * 钩子入参可能不带 accountId（框架在 CLI / 早期装配路径上就会缺）。
 * 此时「猜一个账号」是猜测，而**账号级覆盖猜错 = 那个账号的开关被无声忽略**
 * ⇒ 口径改为：看**所有显式声明了 inlineButtons 的账号**——
 * - 没有账号声明 ⇒ 用通道级；
 * - 声明一致 ⇒ 用它（覆盖通道级）；
 * - 声明不一致 ⇒ 用通道级（没有账号上下文时，唯一有定义的答案是全局开关）。
 *
 * ⚠️ 这条路径**不能**走 `resolveDefaultQQBotAccountId`——它按「可运行性」
 * （appId + 凭据来源）判定账号，而作用域解析在**每轮提示词装配 + 每次出站渲染**
 * 都会走，且与凭据无关 ⇒ 直接看配置里**显式声明了**的账号（凭据暂存备份机制
 * 已移除，该路径也不再触碰磁盘）。
 */
function resolveUnscopedInlineButtonsScope(
  qqbot: QQBotChannelConfig | undefined,
): QQBotInlineButtonsScope | undefined {
  const declared = new Set<QQBotInlineButtonsScope>();
  for (const account of Object.values(qqbot?.accounts ?? {})) {
    const scope = normalizeInlineButtonsScope(account?.capabilities?.inlineButtons);
    if (scope) declared.add(scope);
  }
  if (declared.size === 1) return [...declared][0];
  return undefined;
}

/**
 * 解析账号的内联按钮作用域。
 *
 * 判定源：**账号级配置**，回落到**通道级配置**，最后才是默认值——
 * `账号级 ?? 通道级 ?? 默认`。
 *
 * - default 账号 → `channels.qqbot.capabilities.inlineButtons`
 * - 命名账号   → `channels.qqbot.accounts.<id>.capabilities.inlineButtons`
 *                 ?? `channels.qqbot.capabilities.inlineButtons`
 * - 账号 id 缺省 → 见 `resolveUnscopedInlineButtonsScope`（无账号上下文的兜底）
 *
 * ⚠️ 「命名账号回落通道级」与框架的通用口径**同源**
 * （core `resolveChannelCapabilities`：`账号.capabilities ?? 通道.capabilities`）——
 * 两边口径不一致会出现「顶层关了、某个账号还开着按钮」的割裂。
 * 这与 `dmPolicy` / `groupPolicy` 的「命名账号自包含」口径**故意不同**：
 * 那几个是准入策略，本键是**全局开关**，继承更符合直觉也更安全。
 *
 * ⚠️ **唯一事实源**：提示词侧（`messageToolCapabilities` / `messageToolHints`）与
 * 出站渲染侧（`resolvePresentationCapabilities` / `renderPresentation`）必须都走这里——
 * 两处各算各的必然出现「提示词说有按钮、实际发不出去」的错配。
 */
export function resolveQQBotInlineButtonsScope(
  cfg: OpenClawConfig,
  accountId?: string | null,
): QQBotInlineButtonsScope {
  // 钩子入参可能缺 cfg（测试直调 / 框架早期装配）⇒ 兜底成空配置，
  // 绝不在这里抛错（抛错会让整轮 system prompt 装配失败）。
  const safeCfg = (cfg ?? {}) as OpenClawConfig;
  const qqbot = safeCfg.channels?.qqbot as QQBotChannelConfig | undefined;

  // default 账号的配置就是通道顶层（见 resolveQQBotAccount），不重复读 accounts
  const accountScope = accountId
    ? (accountId === DEFAULT_ACCOUNT_ID
      ? undefined
      : qqbot?.accounts?.[accountId]?.capabilities?.inlineButtons)
    : resolveUnscopedInlineButtonsScope(qqbot);

  return (
    normalizeInlineButtonsScope(accountScope)
    ?? normalizeInlineButtonsScope(qqbot?.capabilities?.inlineButtons)
    ?? DEFAULT_QQBOT_INLINE_BUTTONS_SCOPE
  );
}

/**
 * 归一化「白名单条目 / 目标 id」，供 allowlist 作用域比较。
 *
 * ⚠️ **必须大小写不敏感**（Sourcery 评审发现）：QQ openid 原生是大写十六进制，
 * 而出站目标 `ctx.to` 可能派生自框架的 canonical session key
 * （`normalizeSessionPeerId` 一律折叠为小写）⇒ 同一会话两侧大小写可能不同。
 * 精确比较会让**已在白名单里的会话凭空丢掉按钮**。本仓库对群配置键早就是
 * 大小写不敏感查找（见 `lookupGroupEntry`，2026-10-06 线上事故的修复）。
 *
 * ⚠️ **前缀形态也要归一**：白名单条目可能写成 `qqbot:group:<id>` /
 * `group:<id>`，而 `parseTarget` 出来的 `targetId` 是**裸 id**。只剥
 * **与目标 scope 一致**的前缀，避免跨 scope 误配。
 *
 * 注：这是**功能开关**的白名单，不是准入闸门——准入白名单
 * （access-control 里的 `allowFrom` / `groupAllowFrom`）走 `utils/allow-from.ts`
 * 的归一化事实源（与 core `formatAllowFrom` 钩子同向、大写折叠，#134）；
 * 本函数是**小写向**的功能开关口径，两者刻意不同、且不在本次改动范围。
 */
function normalizeInlineButtonsAllowKey(raw: string, scope: 'c2c' | 'group'): string {
  const value = raw.trim();
  const prefixed = /^(?:qqbot:)?(c2c|group):/i.exec(value);
  if (prefixed && prefixed[1].toLowerCase() === scope) {
    return value.slice(prefixed[0].length).toLowerCase();
  }
  // 裸 `qqbot:<id>`（无 scope 段，与准入白名单同构的条目形态）：剥掉渠道
  // 前缀再比较，否则 allowlist scope 下写这种条目的用户拿不到按钮
  // （PR #154 review 意见 4）。scope 段与目标不符的条目（如 c2c 目标遇到
  // `qqbot:group:<id>`）仍保留 scope 段、不会跨 scope 误配。
  return value.replace(/^qqbot:/i, '').toLowerCase();
}

/**
 * 按**投递目标**判定本次投递是否允许渲染内联按钮。
 *
 * 作用域语义：
 * - `off` —— 一律不允许
 * - `dm` —— 仅 c2c 私聊
 * - `group` —— 仅群
 * - `all` —— 一律允许
 * - `allowlist` —— 白名单会话：群 openid ∈ `groupAllowFrom`；私聊 openid ∈ `allowFrom`
 *   （`*` 通配视为命中；比较前两侧都做归一，见 `normalizeInlineButtonsAllowKey`）
 *
 * @param scope 账号级作用域（`resolveQQBotInlineButtonsScope` 的结论）
 * @param to 出站目标（`qqbot:c2c:<openid>` / `qqbot:group:<groupOpenid>`）
 * @param account 解析后的账号（取 `allowFrom` / `groupAllowFrom` 白名单）
 */
export function isQQBotInlineButtonsEnabledForTarget(
  scope: QQBotInlineButtonsScope,
  to: string | undefined,
  account: { config?: QQBotAccountConfig },
): boolean {
  if (scope === 'off') return false;
  if (scope === 'all') return true;

  const target = parseTarget(to ?? '');
  const isGroup = target.scope === 'group';
  if (scope === 'dm') return !isGroup;
  if (scope === 'group') return isGroup;

  // allowlist：群看群白名单、私聊看用户白名单
  const allowList = isGroup
    ? account.config?.groupAllowFrom ?? []
    : account.config?.allowFrom ?? [];
  if (allowList.includes('*')) return true;
  const targetScope = isGroup ? 'group' : 'c2c';
  const targetKey = normalizeInlineButtonsAllowKey(target.targetId, targetScope);
  return allowList.some(
    (entry) => normalizeInlineButtonsAllowKey(entry, targetScope) === targetKey,
  );
}
