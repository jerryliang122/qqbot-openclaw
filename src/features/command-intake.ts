/**
 * 命令入站契约（issue #263 任务 A）——**命令候选判定 + 命令授权**的单一事实源。
 *
 * ## 为什么必须有
 *
 * 改前插件把「是不是命令」与「能不能执行」混成一件事：斜杠前缀既是候选判据，
 * 又是执行授权（`access.commands.authorized = isSlashCommand`、
 * `command.authorized = true` 两处硬编码）。⇒ 引用内容、语音转写、附件名只要
 * 恰好以 `/` 开头就会被当成命令执行；任何通过准入的发送者发个 `/xxx` 就拿到了
 * 命令授权。
 *
 * 本模块把两件事**分开表达**：
 * - **同步判定**（`evaluateCommandIntake`）：入队前可调用、**无 await**——入队
 *   路径禁止 await（`inbound-debounce.ts` 的注册时序约束、`group-merge-window.ts`
 *   的历史教训），所以判定必须是纯同步函数；
 * - **异步授权**（`resolveCommandAuthorizationAsync`）：后续阶段结算，封装 SDK
 *   的 `resolveCommandAuthorizationAsync`；**异常或结果不确定一律 fail-closed**
 *   （不授权、不取消）。
 *
 * ## 授权判定链（群聊严格 fail-closed）
 *
 * QQ 的**群准入是群粒度**（`middleware/access-control.ts` 按群 openid 放行），
 * 「这个群能接入」**不等于**「这个群里的某个成员有权执行命令」。SDK 在没有
 * 发送者级名单时对任何已准入发送者返回"已授权"（实测：openclaw 2026.12.10
 * `command-auth` 的 `else` 分支按 `commandAuthorized` 放行），⇒ 群内任意成员
 * 都能执行命令。本模块因此对群聊要求**明确的发送者级授权依据**，判定链对齐
 * Telegram 官方实现（`resolveTelegramCommandIngressAuthorization`）：
 *
 * 1. **配置形态非法**（`commands.allowFrom` 不是对象 / 名单项不是数组 /
 *    `commands.ownerAllowFrom` 不是数组）⇒ **fail-closed**（不授权、不取消）；
 * 2. 配置了 `commands.allowFrom.qqbot`（或 `commands.allowFrom['*']`）⇒
 *    **以 SDK 裁决为准**（官方优先级：全局 allowFrom 高于 ownerAllowFrom；
 *    显式空名单 ⇒ 拒绝；通配 `*` ⇒ 放行）；
 * 3. 群聊未配置任何发送者级依据 ⇒ **仅 owner 可执行命令**（没有 owner 名单
 *    ⇒ 谁都不可执行）；
 * 4. 私聊未配置 ⇒ **沿用原有策略**（渠道准入 + SDK 默认放行）。
 *
 * ⚠️ 群 openid 白名单、c2c 的 `allowFrom`（发送者名单）都**不是**群成员的
 * 命令授权依据（对齐 Telegram 的 `includeDmAllowForGroupCommands: false`）。
 *
 * ## 规范化规则（不可协商）
 *
 * - 命令识别**只看清洗后的正文**（SDK `contentSanitizer` + 插件 `stripMentionText`
 *   之后的 `ctx.message.content`），**不得**对平台原文直接检查首字符；
 * - 只从**当前用户正文**里去掉：前导空白 + **前导的**平台确认的本机器人提及
 *   （`<@BOT>` / `<@!BOT>`，且 `mentions` 里有对应 `is_you` 的条目）——**参数
 *   内部的提及不动**（`/say a<@BOT>b` 的参数不能被改写）；
 * - **保留参数内部空白与换行**（`/say  a  b` 的参数不被压扁）；
 * - **不得**把任意 @、引用内容、全角斜杠（`／`）自动转成可执行命令；
 * - **不得**无条件剥离他人提及（他人 @ 是正文的一部分）；
 * - **不得**从引用 / 历史 / 转写（语音 STT）/ 附件文件名 / ask_user 交互答案里
 *   提取命令——这些来源一律记为 `untrusted-source`，既不产生命令候选，也不产生
 *   中断意图。
 *
 * ## 依赖面
 *
 * 本模块是**叶子**：只依赖 SDK（`command-primitives-runtime` /
 * `command-auth-native`）与同目录的**零依赖**到达戳模块（`arrival-stamp.ts`，
 * 它只 import SDK 类型——无环）。**不 import** 任何 `ingress-*` /
 * `../dispatch/` / 其它功能模块（`tests/group-inbound-shared.test.ts` 的
 * 反向锁同样覆盖它）。
 */
import { isAbortRequestText } from 'openclaw/plugin-sdk/command-primitives-runtime';
import { resolveCommandAuthorizationAsync as resolveSdkCommandAuthorizationAsync } from 'openclaw/plugin-sdk/command-auth-native';
import { captureLocalArrivalMs } from './arrival-stamp.js';
import type { MiddlewareContext } from '@tencent-connect/qqbot-nodejs';

// ── 类型 ────────────────────────────────────────────────────────────────

/**
 * 待判定文本的来源。
 *
 * 只有 `current-text`（当前用户正文）可信；其余来源**一律不得**产生命令候选或
 * 中断意图——引用 / 历史 / 转写 / 附件名 / 交互答案里的 `/xxx`、`stop` 都是
 * **别人或机器**写的内容。
 *
 * ⚠️ `source` 在判定入口**必填**：调用方必须显式声明来源，默认值会把
 * 「交互答案里的 stop」误判成用户的中断请求（B 依赖这一点排除答案）。
 */
export type CommandTextSource =
  | 'current-text'
  | 'quote'
  | 'history'
  | 'transcript'
  | 'attachment-name'
  | 'interaction-answer';

/** 平台 @ 列表条目（QQ 群事件的 `mentions` 形状） */
export interface CommandMentionEntry {
  is_you?: boolean;
  member_openid?: string;
  id?: string;
  user_openid?: string;
  nickname?: string;
  username?: string;
}

/**
 * 判定作用域（C 的取消范围必需）。
 *
 * - `chatType`：决定授权策略（群聊严格 fail-closed / 私聊沿用原策略），
 *   也是取消能力的**缺省**依据（群 false / 私聊 true——真实能力由调用方注入）；
 * - `accountId` + `senderId` + `groupId`：限定「取消谁的消息」的范围。
 */
export interface CommandScope {
  chatType: 'direct' | 'group';
  accountId: string;
  senderId: string;
  /** 群聊时的群 openid（私聊无） */
  groupId?: string;
}

/** 同步判定的入参 */
export interface CommandIntakeInput {
  /** 清洗后的当前用户正文（`ctx.message.content`） */
  text?: string;
  /** 该正文的来源（**必填**，禁止默认 'current-text'） */
  source: CommandTextSource;
  /** 平台原文（仅留档比对；**不参与**命令识别） */
  rawText?: string;
  /** 平台 @ 列表（判定「哪个提及是本机器人」） */
  mentions?: readonly CommandMentionEntry[];
  /** 平台事件类型（`GROUP_AT_MESSAGE_CREATE` / `GROUP_MESSAGE_CREATE` / `C2C_MESSAGE_CREATE`） */
  rawEventType?: string;
  /** 本地到达时刻（缺省取调用时刻；排序标记，便于限定取消范围） */
  receivedAtMs?: number;
  /**
   * 渠道取消能力（可选注入；C 接入后传真实能力，A 不需要知道 C 的实现）。
   * 缺省按渠道：群聊 `supported=false`（`group-unsupported`）、私聊 `true`。
   */
  cancellationCapability?: CommandCancellationCapability;
  /** 判定作用域（**必填**） */
  scope: CommandScope;
}

/** 中断意图（裸词中断按 SDK `isAbortRequestText` 的**全量触发词**判定） */
export interface CommandAbortIntent {
  /** 是否命中中断触发词（可信来源才可能为 true） */
  requested: boolean;
  /** 该中断意图的来源是否可信（只有当前用户正文为 true） */
  sourceTrusted: boolean;
  /** 命中的规范化文本（审计用） */
  trigger?: string;
}

/** 不可信 / 不可取消标记 */
export interface CommandTrust {
  /** 正文来源是否可信（只有当前用户正文为 true） */
  trusted: boolean;
  /**
   * 是否是「待授权的中断候选」——**仅表示这条文本命中了中断触发词**，
   * **不代表可以取消**（授权在异步阶段才结算）。
   *
   * ⚠️ 命名陷阱：这里**没有** `cancellable`——「可取消」是授权后的**事实**，
   * 只存在于 `CommandAuthorizationFacts.abortIntent.cancellable` 与
   * `CommandAuthorizationFacts.cancellation`。
   */
  cancelEligible: boolean;
  /** 不可信 / 非中断意图的原因 */
  reason?: CommandTrustReason;
}

/** 不可信 / 非中断意图的原因 */
export type CommandTrustReason = 'untrusted-source' | 'not-abort-intent';

/** 同步判定结论（B、C 只消费不改） */
export interface CommandIntakeDecision {
  /** 是否为命令候选（规范化正文以 `/` 开头且来源可信） */
  candidate: boolean;
  /** 规范化命令正文（`candidate` 为 true 时有值）：只去了前导空白与前导的已确认机器人提及，保留参数内部空白与换行 */
  commandBody?: string;
  /**
   * **规范化正文**（总是有值）：去掉前导空白与前导的机器人提及后的正文。
   *
   * 框架侧 `CommandBody` / `textForCommands` 的唯一来源——核心必须与插件
   * 看到**同一份**文本，否则核心会按平台原文二次探测命令，两边结论漂移。
   */
  normalizedText: string;
  /** 中断意图（与命令候选**分开记录**） */
  abortIntent: CommandAbortIntent;
  /** 该结论对应的文本来源 */
  source: CommandTextSource;
  /** 本地到达序标记（限定取消范围用） */
  order: { receivedAtMs: number };
  /** 不可信 / 不可取消标记 */
  trust: CommandTrust;
  /** 渠道取消能力（注入优先；缺省按渠道）——异步授权的缺省能力来源 */
  cancellation: CommandCancellationCapability;
  /** 判定作用域（C 的取消范围必需） */
  scope: CommandScope;
}

/** SDK `MsgContext` 的最小形状（本模块只读这几个字段） */
export interface CommandAuthorizationCtx {
  Provider?: string;
  Surface?: string;
  From?: string;
  To?: string;
  AccountId?: string;
  SenderId?: string;
  SenderE164?: string;
  ChatType?: string;
  OwnerAllowFrom?: Array<string | number>;
  CommandAuthorized?: boolean;
}

/** 命令授权结论（发送者是否有权执行命令） */
export type CommandAuthorizationAccess = 'authorized' | 'denied';

/** 授权结论的来源 */
export type CommandAuthorizationSource =
  /** 来自 SDK `resolveCommandAuthorizationAsync` 的真实裁决（发送者名单） */
  | 'sdk-command-auth'
  /** owner 名单裁决（未配置发送者名单时的群聊回退） */
  | 'owner'
  /** 配置形态非法 ⇒ fail-closed */
  | 'invalid-config'
  /** SDK 抛错 / 结果不确定 ⇒ fail-closed */
  | 'fail-closed'
  /** 本轮没有命令候选也没有中断意图 ⇒ 未评估 */
  | 'not-evaluated';

/** 授权依据的形态结论（`commands.*` 配置的形状检查） */
export interface CommandAuthorizationBasis {
  /** 是否配置了发送者级名单（`commands.allowFrom.qqbot` / `['*']`） */
  senderAllowlist: boolean;
  /** 是否配置了 owner 名单（`commands.ownerAllowFrom` 非空数组） */
  ownerList: boolean;
  /** 配置形态是否非法（非法 ⇒ fail-closed） */
  invalid: boolean;
  /** 非法原因（审计用） */
  invalidReason?: string;
}

/**
 * 渠道取消能力（调用方**注入**；C 接入后传真实能力）。
 *
 * 缺省按渠道：群聊插件级取消尚未实现 ⇒ `supported=false`（`group-unsupported`）、
 * 私聊 `supported=true`。注入**只表达渠道能力**——`eligible` / `cancellable`
 * 仍要求来源可信 ∧ 已授权 ∧ 能力支持，注入不会越权。
 */
export interface CommandCancellationCapability {
  /** 该渠道当前是否支持插件级取消 */
  supported: boolean;
  /** 不支持时的原因（缺省群聊 = `group-unsupported`） */
  reason?: CommandCancellationReason;
}

/** 取消能力事实（C 消费） */
export interface CommandCancellationFacts {
  /** 是否**可以**发起取消（意图 ∧ 来源可信 ∧ 已授权 ∧ 能力支持） */
  eligible: boolean;
  /** 渠道取消能力（注入优先；缺省按渠道：群 false / 私聊 true） */
  supported: boolean;
  /** 不可取消的原因 */
  reason?: CommandCancellationReason;
}

/** 不可取消的原因 */
export type CommandCancellationReason =
  | 'group-unsupported'
  | 'untrusted'
  | 'unauthorized'
  | 'not-abort';

/** 异步授权的事实（四类事实分开记录） */
export interface CommandAuthorizationFacts {
  /** 事实一：命令候选 */
  candidate: { isCandidate: boolean; commandBody?: string };
  /** 事实二：渠道准入（来自中间件写入 `ctx.state` 的真实结论） */
  channelAdmission: { admitted: boolean; reason?: string };
  /** 事实三：命令授权 */
  commandAuthorization: {
    /** 发送者是否有权执行命令 */
    access: CommandAuthorizationAccess;
    /** 应写入框架 `access.commands.authorized` 的值 */
    frameworkAuthorized: boolean;
    source: CommandAuthorizationSource;
    senderIsOwner: boolean;
    ownerList: string[];
    /** 本次裁决依据的形态结论 */
    basis: CommandAuthorizationBasis;
  };
  /** 事实四：中断意图 */
  abortIntent: {
    /** 是否命中中断触发词 */
    requested: boolean;
    /** 发送者有权发起中断 */
    authorized: boolean;
    /** **授权后**的事实：可以安全取消（来源可信 ∧ 已授权 ∧ 能力支持） */
    cancellable: boolean;
    /** 命中的规范化文本（审计用） */
    trigger?: string;
    /** 不可取消 / 未授权的原因 */
    reason?: string;
  };
  /** 取消能力（C 消费：缺省群聊 `supported=false`，可注入覆盖） */
  cancellation: CommandCancellationFacts;
  /** 是否因异常 / 结果不确定 / 配置非法而 fail-closed */
  failClosed: boolean;
  /** 判定作用域（异步后不得丢失） */
  scope: CommandScope;
  /** 本地到达序标记（异步后不得丢失） */
  order: { receivedAtMs: number };
  /** 文本来源（异步后不得丢失） */
  source: CommandTextSource;
  /** 不可信标记（异步后不得丢失） */
  trust: CommandTrust;
}

/** 异步授权的入参 */
export interface CommandAuthorizationParams {
  /** SDK 形状的上下文（Provider / Surface / From / To / SenderId / ChatType / AccountId） */
  ctx: CommandAuthorizationCtx;
  /** 框架配置快照 */
  cfg: unknown;
  /** 同步判定结论 */
  decision: CommandIntakeDecision;
  /** 渠道准入结论（来自中间件写入 `ctx.state` 的真实结论，**不是**凭空构造） */
  channelAdmission: { admitted: boolean; reason?: string };
  /**
   * 渠道取消能力（可选注入，优先于 `decision.cancellation`）。
   * C 接入后传真实能力；缺省用判定结论携带的能力（又缺省按渠道）。
   */
  cancellationCapability?: CommandCancellationCapability;
}

// ── 同步判定 ────────────────────────────────────────────────────────────

/**
 * 规范化命令正文：**唯一**的正文归一口径。
 *
 * 只做两件事：
 * 1. 去掉**前导的**平台确认的本机器人提及——`<@BOT>` / `<@!BOT>` 形态，且
 *    `mentions` 里有 `is_you` 的对应条目（**他人提及一律不动**，**参数内部的
 *    本机器人提及也不动**：`/say a<@BOT>b` 的参数不能被改写）；
 * 2. 去掉首尾空白（保留参数**内部**空白与换行）。
 *
 * ⚠️ 刻意**不做**：把任意 @ 换成命令、把全角斜杠转成半角、从引用 / 历史 /
 * 转写 / 附件名里捞命令。
 */
export function normalizeCommandText(text: string, mentions?: readonly CommandMentionEntry[]): string {
  let out = text ?? '';
  for (const m of mentions ?? []) {
    if (m.is_you !== true) continue;
    const id = m.member_openid ?? m.id ?? m.user_openid;
    if (!id) continue;
    // 只剥**前导**提及（`^` 锚定）：参数内部的提及属于参数内容。
    out = out.replace(new RegExp(`^\\s*<@!?${escapeRegExp(id)}>`), ' ');
  }
  return out.trim();
}

/**
 * 规范化命令正文是否构成命令候选——契约内**唯一**的「首字符」判据。
 *
 * 全角斜杠（`／`）不算命令；参数内部的斜杠不算。
 */
export function isCommandBody(body: string | undefined): boolean {
  return typeof body === 'string' && body.startsWith('/');
}

/**
 * 同步判定：这条入站是不是命令候选 / 有没有中断意图。
 *
 * **纯函数、无 await**——入队路径（`group-inbound-shared` / `inbound-debounce`）
 * 在任何 `await` 之前就要拿到结论。
 */
export function evaluateCommandIntake(input: CommandIntakeInput): CommandIntakeDecision {
  const source = input.source;
  const trusted = source === 'current-text';
  const normalized = trusted
    ? normalizeCommandText(input.text ?? '', input.mentions)
    : (input.text ?? '').trim();

  const candidate = trusted && isCommandBody(normalized);
  // 裸词中断：SDK `isAbortRequestText` 的全量触发词（stop / esc / abort /
  // 停止 / …）。不可信来源**不产生**中断意图（引用、历史、转写、附件名、
  // 交互答案里的 "stop" 不是用户在下令）。
  const abortRequested = trusted && normalized.length > 0 && isAbortRequestText(normalized);
  // 到达时刻：显式传入优先；缺省取**调用时刻**（有 ctx 的入口用
  // `captureLocalArrivalMs` 缺省读本地到达戳，见 evaluateInboundCommandIntake）。
  const receivedAtMs =
    typeof input.receivedAtMs === 'number' && Number.isFinite(input.receivedAtMs)
      ? input.receivedAtMs
      : Date.now();
  // 渠道取消能力：注入优先，缺省按渠道（群 false / 私聊 true）。
  const cancellation = input.cancellationCapability ?? defaultCancellationCapability(input.scope.chatType);

  return {
    candidate,
    ...(candidate ? { commandBody: normalized } : {}),
    normalizedText: normalized,
    abortIntent: {
      requested: abortRequested,
      sourceTrusted: trusted,
      ...(abortRequested ? { trigger: normalized } : {}),
    },
    source,
    order: { receivedAtMs },
    trust: {
      trusted,
      // 仅表示「命中了中断触发词、待授权」——不是「可取消」。
      cancelEligible: abortRequested,
      ...(abortRequested ? {} : { reason: trusted ? 'not-abort-intent' : 'untrusted-source' }),
    },
    cancellation,
    scope: input.scope,
 };
}

/**
 * 从中间件上下文 + 平台消息直接取判定结论（所有判定点的统一入口）。
 *
 * 读 `ctx.message.content`（**清洗后**的正文）、`msg.mentions`、
 * `msg.rawEventType`——**不读** `msg.content`（平台原文）参与命令识别。
 * `order.receivedAtMs` 缺省读**本地到达戳**（`captureLocalArrivalMs(ctx)`：
 * 优先 SDK `ctx.receivedAt`，缺失回落构造时刻）——同一防抖窗内逆序判定时，
 * order 仍按**到达先后**而非判定先后（B 与 pending 到达戳比较依赖这一点）。
 */
export function evaluateInboundCommandIntake(params: {
  ctx: { message?: { content?: unknown }; receivedAt?: unknown };
  msg: { mentions?: unknown; rawEventType?: unknown };
  /** 文本来源（**必填**） */
  source: CommandTextSource;
  /** 判定作用域（**必填**） */
  scope: CommandScope;
  /** 本地到达时刻（缺省读 ctx 的本地到达戳） */
  receivedAtMs?: number;
  /** 渠道取消能力（可选注入；缺省按渠道） */
  cancellationCapability?: CommandCancellationCapability;
}): CommandIntakeDecision {
  const { ctx, msg } = params;
  const mentions = Array.isArray(msg.mentions)
    ? (msg.mentions as CommandMentionEntry[])
    : undefined;
  return evaluateCommandIntake({
    text: typeof ctx.message?.content === 'string' ? ctx.message.content : '',
    source: params.source,
    rawText: undefined,
    mentions,
    rawEventType: typeof msg.rawEventType === 'string' ? msg.rawEventType : undefined,
    receivedAtMs: params.receivedAtMs ?? captureLocalArrivalMs(ctx as MiddlewareContext),
    cancellationCapability: params.cancellationCapability,
    scope: params.scope,
  });
}

// ── 异步授权 ────────────────────────────────────────────────────────────

/**
 * 检查 `commands.*` 授权配置的**形态**。
 *
 * 官方 schema：`commands.allowFrom` 是 `record<string, array>`、
 * `commands.ownerAllowFrom` 是数组。**非法形态必须 fail-closed**——SDK 对
 * 非法形态会静默退回「准入即放行」的默认分支（例如 `commands.allowFrom`
 * 写成数组时取不到渠道项 ⇒ 名单为 null ⇒ 默认放行）。
 */
export function inspectCommandAuthorizationBasis(cfg: unknown): CommandAuthorizationBasis {
  const commands = (cfg as { commands?: Record<string, unknown> } | undefined)?.commands;
  const invalidReasons: string[] = [];

  const rawAllowFrom = commands?.allowFrom;
  let senderAllowlist = false;
  if (rawAllowFrom !== undefined) {
    if (Array.isArray(rawAllowFrom) || typeof rawAllowFrom !== 'object' || rawAllowFrom === null) {
      invalidReasons.push('commands.allowFrom must be an object of channel allowlists');
    } else {
      for (const [channel, value] of Object.entries(rawAllowFrom as Record<string, unknown>)) {
        if (!Array.isArray(value)) {
          invalidReasons.push(`commands.allowFrom.${channel} must be an array`);
          continue;
        }
        if (channel === 'qqbot' || channel === '*') senderAllowlist = true;
      }
    }
  }

  const rawOwnerAllowFrom = commands?.ownerAllowFrom;
  let ownerList = false;
  if (rawOwnerAllowFrom !== undefined) {
    if (!Array.isArray(rawOwnerAllowFrom)) {
      invalidReasons.push('commands.ownerAllowFrom must be an array');
    } else if (rawOwnerAllowFrom.length > 0) {
      ownerList = true;
    }
  }

  return {
    senderAllowlist,
    ownerList,
    invalid: invalidReasons.length > 0,
    ...(invalidReasons.length > 0 ? { invalidReason: invalidReasons.join('; ') } : {}),
  };
}

/**
 * 异步授权：命令候选 / 渠道准入 / 命令授权 / 中断意图四类事实。
 *
 * - 授权走 SDK 的 `resolveCommandAuthorizationAsync`（**同步版已废弃**，禁止使用）；
 * - **群聊不把「渠道准入」当命令授权依据**：群准入是群粒度（群 openid），
 *   与「群成员能否执行命令」无关。⇒ 群聊调用 SDK 时 `commandAuthorized`
 *   传 `false`（私聊传渠道准入结论：c2c 准入是**发送者粒度**）；
 * - **取消能力可注入**：`cancellationCapability` 入参（或判定结论携带的
 *   `decision.cancellation`）覆盖渠道缺省——`eligible`/`cancellable` 的语义
 *   恒为「来源可信 ∧ 已授权 ∧ 能力支持」，不叠加会话类型门；
 * - **异常或结果不确定一律 fail-closed**：不授权、不取消。
 */
export async function resolveCommandAuthorizationAsync(
  params: CommandAuthorizationParams,
): Promise<CommandAuthorizationFacts> {
  const { decision, channelAdmission } = params;
  const scope = decision.scope;
  const isGroup = scope.chatType === 'group';
  const requested = decision.abortIntent.requested;
  const basis = inspectCommandAuthorizationBasis(params.cfg);
  // 渠道取消能力：入参注入优先，其次判定结论携带的能力，最后按渠道缺省
  // （群 false / 私聊 true）。「是不是命令/能不能取消」不再叠加 !isGroup 门。
  const cancellationCapability =
    params.cancellationCapability ?? decision.cancellation ?? defaultCancellationCapability(scope.chatType);

  const base = (over: Partial<CommandAuthorizationFacts> = {}): CommandAuthorizationFacts => ({
    candidate: {
      isCandidate: decision.candidate,
      ...(decision.commandBody !== undefined ? { commandBody: decision.commandBody } : {}),
    },
    channelAdmission,
    commandAuthorization: {
      access: 'denied',
      frameworkAuthorized: false,
      source: 'not-evaluated',
      senderIsOwner: false,
      ownerList: [],
      basis,
    },
    abortIntent: {
      requested,
      authorized: false,
      cancellable: false,
      ...(requested ? {} : { reason: decision.trust.reason ?? 'not-abort-intent' }),
      ...(decision.abortIntent.trigger !== undefined ? { trigger: decision.abortIntent.trigger } : {}),
    },
    cancellation: {
      eligible: false,
      supported: cancellationCapability.supported,
      ...(requested ? {} : { reason: 'not-abort' }),
    },
    failClosed: false,
    scope,
    order: decision.order,
    source: decision.source,
    trust: decision.trust,
    ...over,
  });

  // 既不是命令候选也没有中断意图 ⇒ 本轮无需授权评估。
  if (!decision.candidate && !requested) return base();

  const deny = (reason: string, source: CommandAuthorizationSource, failClosed: boolean): CommandAuthorizationFacts =>
    base({
      commandAuthorization: {
        access: 'denied',
        frameworkAuthorized: false,
        source,
        senderIsOwner: false,
        ownerList: [],
        basis,
      },
      abortIntent: {
        requested,
        authorized: false,
        cancellable: false,
        reason,
        ...(decision.abortIntent.trigger !== undefined ? { trigger: decision.abortIntent.trigger } : {}),
      },
      cancellation: {
        eligible: false,
        supported: cancellationCapability.supported,
        reason: cancellationReason({
          requested,
          trusted: decision.trust.trusted,
          authorized: false,
          supported: cancellationCapability.supported,
          unsupportedReason: cancellationCapability.reason,
        }),
      },
      failClosed,
    });

  // ① 配置形态非法 ⇒ fail-closed（不授权、不取消）。
  if (basis.invalid) return deny('invalid-config', 'invalid-config', true);

  // 渠道准入是必要条件。SDK 的显式命令名单可独立返回 true，不能覆盖准入拒绝。
  if (channelAdmission.admitted !== true) return deny('not-admitted', 'fail-closed', true);
  if (!scope.senderId.trim() || params.ctx.SenderId !== scope.senderId) {
    return deny('invalid-sender', 'fail-closed', true);
  }

  let sdkAuth: { isAuthorizedSender: boolean; senderIsOwner: boolean; ownerList: string[] };
  try {
    const attempt = resolveSdkCommandAuthorizationAsync({
      ctx: params.ctx as never,
      cfg: params.cfg as never,
      // 群聊：渠道准入是群粒度，**不能**当发送者级授权依据 ⇒ 传 false，
      // 否则 SDK 会走「准入即放行」的默认分支（无发送者名单 ⇒ 任意成员已授权）。
      // 私聊：c2c 准入是发送者粒度，沿用原有策略 ⇒ 传渠道准入结论。
      commandAuthorized: isGroup ? false : channelAdmission.admitted,
    });
    // 最终派发也会单独请求授权，不能只依赖取消路径的超时保护。
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), 2_000);
    });
    const auth = await Promise.race([attempt, deadline]).finally(() => clearTimeout(timer));
    if (!auth) return deny('auth-timeout', 'fail-closed', true);
    sdkAuth = {
      isAuthorizedSender: auth.isAuthorizedSender === true,
      senderIsOwner: auth.senderIsOwner === true,
      ownerList: [...(auth.ownerList ?? [])],
    };
  } catch {
    // fail-closed：SDK 抛错 ⇒ 结果不确定 ⇒ 不授权、不取消。
    return deny('fail-closed', 'fail-closed', true);
  }

  // ② 发送者级名单已配置 ⇒ 以 SDK 裁决为准（官方优先级：全局 allowFrom 高于
  //    ownerAllowFrom；显式空名单 ⇒ 拒绝；通配 ⇒ 放行）。
  // ③ 群聊未配置任何发送者级依据 ⇒ 仅 owner 可执行命令。
  // ④ 私聊未配置 ⇒ 沿用原有策略（SDK 裁决）。
  let authorized: boolean;
  let source: CommandAuthorizationSource;
  if (basis.senderAllowlist) {
    authorized = sdkAuth.isAuthorizedSender;
    source = 'sdk-command-auth';
  } else if (isGroup) {
    authorized = basis.ownerList && sdkAuth.senderIsOwner;
    source = 'owner';
  } else {
    authorized = sdkAuth.isAuthorizedSender;
    source = 'sdk-command-auth';
  }

  const abortAuthorized = authorized && requested;
  // 可取消 = 来源可信 ∧ 已授权 ∧ 能力支持（不再叠加 !isGroup——群聊不可取消
  // 只表达为缺省能力的 supported=false / reason='group-unsupported'，C 注入
  // 真实能力后即可表达群聊可取消）。
  const cancellable = abortAuthorized && decision.trust.trusted && cancellationCapability.supported;

  return {
    ...base(),
    commandAuthorization: {
      access: authorized ? 'authorized' : 'denied',
      frameworkAuthorized: authorized,
      source,
      senderIsOwner: sdkAuth.senderIsOwner,
      ownerList: sdkAuth.ownerList,
      basis,
    },
    abortIntent: {
      requested,
      authorized: abortAuthorized,
      cancellable,
      ...(requested
        ? (abortAuthorized
          ? {}
          : { reason: 'not-authorized' })
        : { reason: decision.trust.reason ?? 'not-abort-intent' }),
      ...(decision.abortIntent.trigger !== undefined ? { trigger: decision.abortIntent.trigger } : {}),
    },
    cancellation: {
      eligible: cancellable,
      supported: cancellationCapability.supported,
      reason: cancellationReason({
        requested,
        trusted: decision.trust.trusted,
        authorized,
        supported: cancellationCapability.supported,
        unsupportedReason: cancellationCapability.reason,
      }),
    },
  };
}

// ── 内部 ────────────────────────────────────────────────────────────────

/**
 * 渠道取消能力的**缺省**值：群聊插件级取消尚未实现 ⇒ `supported=false`
 * （`group-unsupported`）；私聊 `supported=true`。真实能力由 C 注入覆盖。
 */
export function defaultCancellationCapability(chatType: CommandScope['chatType']): CommandCancellationCapability {
  return chatType === 'group'
    ? { supported: false, reason: 'group-unsupported' }
    : { supported: true };
}

function cancellationReason(params: {
  requested: boolean;
  trusted: boolean;
  authorized: boolean;
  supported: boolean;
  unsupportedReason?: CommandCancellationReason;
}): CommandCancellationReason | undefined {
  if (!params.requested) return 'not-abort';
  if (!params.trusted) return 'untrusted';
  if (!params.authorized) return 'unauthorized';
  if (!params.supported) return params.unsupportedReason ?? 'group-unsupported';
  return undefined;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
