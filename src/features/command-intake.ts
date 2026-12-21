/**
 * 命令入站契约（issue #263 任务 A）——**命令候选判定 + 命令授权**的单一事实源。
 *
 * ## 为什么必须有
 *
 * 改前插件有 8 处各自为政的命令判定（`startsWith('/')` 打在平台原文、未清洗的
 * rawBody、甚至合批正文上），授权则是 `access.commands.authorized = isSlashCommand`
 * 与 `command.authorized = true` 两处**硬编码**——斜杠前缀既是「是不是命令」的
 * 判据，又是「能不能执行」的授权。两件事混在一处 ⇒ 引用内容、语音转写、附件名
 * 只要恰好以 `/` 开头就会被当成命令执行；任何通过准入的发送者发个 `/xxx` 就拿到
 * 了命令授权。
 *
 * 本模块把两件事**分开**表达：
 * - **同步判定**（`evaluateCommandIntake`）：入队前可调用、**无 await**——入队
 *   路径禁止 await（`inbound-debounce.ts` 的注册时序约束、`group-merge-window.ts`
 *   的历史教训），所以判定必须是纯同步函数；
 * - **异步授权**（`resolveCommandAuthorizationAsync`）：后续阶段结算，封装 SDK
 *   的 `resolveCommandAuthorizationAsync`；**异常或结果不确定一律 fail-closed**
 *   （不授权、不取消）。
 *
 * ## 规范化规则（不可协商）
 *
 * - 命令识别**只看清洗后的正文**（SDK `contentSanitizer` + 插件 `stripMentionText`
 *   之后的 `ctx.message.content`），**不得**对平台原文直接检查首字符；
 * - 只从**当前用户正文**里去掉：前导空白 + **平台确认的本机器人提及**
 *   （`<@BOT>` / `<@!BOT>`，且 `mentions` 里有对应 `is_you` 的条目）；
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
 * `command-auth-native`），**不 import** 任何 `ingress-*` / `../dispatch/` /
 * 本目录其它功能模块——零依赖即无环（`tests/group-inbound-shared.test.ts` 的
 * 反向锁同样覆盖它）。
 */
import { isAbortRequestText } from 'openclaw/plugin-sdk/command-primitives-runtime';
import { resolveCommandAuthorizationAsync as resolveSdkCommandAuthorizationAsync } from 'openclaw/plugin-sdk/command-auth-native';

// ── 类型 ────────────────────────────────────────────────────────────────

/**
 * 待判定文本的来源。
 *
 * 只有 `current-text`（当前用户正文）可信；其余来源**一律不得**产生命令候选或
 * 中断意图——引用 / 历史 / 转写 / 附件名 / 交互答案里的 `/xxx`、`stop` 都是
 * **别人或机器**写的内容。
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

/** 同步判定的入参 */
export interface CommandIntakeInput {
  /** 清洗后的当前用户正文（`ctx.message.content`） */
  text?: string;
  /** 该正文的来源（缺省 `current-text`） */
  source?: CommandTextSource;
  /** 平台原文（仅留档比对；**不参与**命令识别） */
  rawText?: string;
  /** 平台 @ 列表（判定「哪个提及是本机器人」） */
  mentions?: readonly CommandMentionEntry[];
  /** 平台事件类型（`GROUP_AT_MESSAGE_CREATE` / `GROUP_MESSAGE_CREATE` / `C2C_MESSAGE_CREATE`） */
  rawEventType?: string;
  /** 本地到达时刻（排序标记，便于限定取消范围） */
  receivedAtMs?: number;
}

/** 中断意图（裸词中断按 SDK `isAbortRequestText` 的**全量触发词**判定） */
export interface CommandAbortIntent {
  /** 是否命中中断触发词（可信来源才可能为 true） */
  requested: boolean;
  /** 该中断意图是否来自可信来源 */
  trusted: boolean;
  /** 命中的规范化文本（审计用） */
  trigger?: string;
}

/** 不可信 / 不可取消标记 */
export interface CommandTrust {
  /** 正文来源是否可信（只有当前用户正文为 true） */
  trusted: boolean;
  /** 是否可安全据此发起取消——C 消费：false 时**不得**取消 */
  cancellable: boolean;
  /** 不可取消 / 不可信的原因 */
  reason?: CommandTrustReason;
}

/** 不可取消 / 不可信的原因 */
export type CommandTrustReason = 'untrusted-source' | 'not-abort-intent';

/** 同步判定结论（B、C 只消费不改） */
export interface CommandIntakeDecision {
  /** 是否为命令候选（规范化正文以 `/` 开头且来源可信） */
  candidate: boolean;
  /** 规范化命令正文（`candidate` 为 true 时有值）：只去了前导空白与已确认的机器人提及，保留参数内部空白与换行 */
  commandBody?: string;
  /** 中断意图（与命令候选**分开记录**） */
  abortIntent: CommandAbortIntent;
  /** 该结论对应的文本来源 */
  source: CommandTextSource;
  /** 本地到达序标记（限定取消范围用） */
  order: { receivedAtMs?: number };
  /** 不可信 / 不可取消标记 */
  trust: CommandTrust;
}

/** SDK `MsgContext` 的最小形状（本模块只读这几个字段） */
export interface CommandAuthorizationCtx {
  Provider?: string;
  Surface?: string;
  From?: string;
  To?: string;
  AccountId?: string;
  SenderId?: string;
  ChatType?: string;
  OwnerAllowFrom?: Array<string | number>;
  CommandAuthorized?: boolean;
}

/** 命令授权结论（发送者是否有权执行命令） */
export type CommandAuthorizationAccess = 'authorized' | 'denied';

/** 授权结论的来源 */
export type CommandAuthorizationSource =
  /** 来自 SDK `resolveCommandAuthorizationAsync` 的真实裁决 */
  | 'sdk-command-auth'
  /** SDK 抛错 / 结果不确定 ⇒ fail-closed */
  | 'fail-closed'
  /** 本轮没有命令候选也没有中断意图 ⇒ 未评估 */
  | 'not-evaluated';

/** 异步授权的事实（四类事实分开记录） */
export interface CommandAuthorizationFacts {
  /** 事实一：命令候选 */
  candidate: { isCandidate: boolean; commandBody?: string };
  /** 事实二：渠道准入（QQ 准入层是否放行） */
  channelAdmission: { admitted: boolean; reason?: string };
  /** 事实三：命令授权 */
  commandAuthorization: {
    /** 发送者是否有权执行命令（owner / `commands.allowFrom` 等框架策略的裁决结果） */
    access: CommandAuthorizationAccess;
    /** 应写入框架 `access.commands.authorized` 的值（命令候选 ∧ 已授权） */
    frameworkAuthorized: boolean;
    source: CommandAuthorizationSource;
    senderIsOwner: boolean;
    ownerList: string[];
  };
  /** 事实四：中断意图 */
  abortIntent: {
    requested: boolean;
    /** 发送者有权取消 */
    authorized: boolean;
    /** 可安全取消（来源可信 ∧ 已授权） */
    cancellable: boolean;
    reason?: string;
  };
  /** 是否因异常 / 结果不确定而 fail-closed */
  failClosed: boolean;
}

/** 异步授权的入参 */
export interface CommandAuthorizationParams {
  /** SDK 形状的上下文（Provider / Surface / From / To / SenderId / ChatType / AccountId） */
  ctx: CommandAuthorizationCtx;
  /** 框架配置快照 */
  cfg: unknown;
  /** 同步判定结论 */
  decision: CommandIntakeDecision;
  /** 渠道准入结论 */
  channelAdmission: { admitted: boolean; reason?: string };
}

// ── 同步判定 ────────────────────────────────────────────────────────────

/**
 * 规范化命令正文：**唯一**的正文归一口径。
 *
 * 只做两件事：
 * 1. 去掉**平台确认的本机器人提及**——`<@BOT>` / `<@!BOT>` 形态，且 `mentions`
 *    里有 `is_you` 的对应条目（**他人提及一律不动**）；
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
    out = out.replace(new RegExp(`<@!?${escapeRegExp(id)}>`, 'g'), ' ');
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
  const source = input.source ?? 'current-text';
  const trusted = source === 'current-text';
  const normalized = trusted
    ? normalizeCommandText(input.text ?? '', input.mentions)
    : (input.text ?? '').trim();

  const candidate = trusted && isCommandBody(normalized);
  // 裸词中断：SDK `isAbortRequestText` 的全量触发词（stop / esc / abort /
  // 停止 / …）。不可信来源**不产生**中断意图（引用、历史、转写、附件名、
  // 交互答案里的 "stop" 不是用户在下令）。
  const abortRequested = trusted && normalized.length > 0 && isAbortRequestText(normalized);

  return {
    candidate,
    ...(candidate ? { commandBody: normalized } : {}),
    abortIntent: {
      requested: abortRequested,
      trusted: abortRequested,
      ...(abortRequested ? { trigger: normalized } : {}),
    },
    source,
    order: {
      ...(typeof input.receivedAtMs === 'number' && Number.isFinite(input.receivedAtMs)
        ? { receivedAtMs: input.receivedAtMs }
        : {}),
    },
    trust: {
      trusted,
      cancellable: abortRequested,
      ...(abortRequested ? {} : { reason: trusted ? 'not-abort-intent' : 'untrusted-source' }),
    },
  };
}

/**
 * 从中间件上下文 + 平台消息直接取判定结论（8 处判定点的统一入口）。
 *
 * 读 `ctx.message.content`（**清洗后**的正文）、`msg.mentions`、
 * `msg.rawEventType`——**不读** `msg.content`（平台原文）参与命令识别。
 */
export function evaluateInboundCommandIntake(params: {
  ctx: { message?: { content?: unknown } };
  msg: { mentions?: unknown; rawEventType?: unknown };
  receivedAtMs?: number;
  source?: CommandTextSource;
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
    receivedAtMs: params.receivedAtMs,
  });
}

// ── 异步授权 ────────────────────────────────────────────────────────────

/**
 * 异步授权：命令候选 / 渠道准入 / 命令授权 / 中断意图四类事实。
 *
 * - 授权走 SDK 的 `resolveCommandAuthorizationAsync`（**同步版已废弃**，禁止使用）；
 * - `commandAuthorized` 入参是**渠道准入**结论，**不是**斜杠前缀——斜杠前缀只
 *   决定「这是不是一条命令」，不决定「能不能执行」；
 * - **异常或结果不确定一律 fail-closed**：不授权、不取消。
 */
export async function resolveCommandAuthorizationAsync(
  params: CommandAuthorizationParams,
): Promise<CommandAuthorizationFacts> {
  const { decision, channelAdmission } = params;
  const requested = decision.abortIntent.requested;

  const base: CommandAuthorizationFacts = {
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
    },
    abortIntent: {
      requested,
      authorized: false,
      cancellable: false,
      ...(requested ? {} : { reason: decision.trust.reason ?? 'not-abort-intent' }),
    },
    failClosed: false,
  };

  // 既不是命令候选也没有中断意图 ⇒ 本轮无需授权评估。
  if (!decision.candidate && !requested) return base;

  try {
    const auth = await resolveSdkCommandAuthorizationAsync({
      ctx: params.ctx as never,
      cfg: params.cfg as never,
      // 渠道准入才是「能不能发命令」的通道侧事实；斜杠前缀不参与。
      commandAuthorized: channelAdmission.admitted,
    });
    const access: CommandAuthorizationAccess = auth.isAuthorizedSender ? 'authorized' : 'denied';
    const authorized = access === 'authorized' && channelAdmission.admitted;
    return {
      ...base,
      commandAuthorization: {
        access,
        // 框架侧的 `access.commands.authorized`：命令候选 ∧ 发送者已授权。
        frameworkAuthorized: decision.candidate && authorized,
        source: 'sdk-command-auth',
        senderIsOwner: auth.senderIsOwner === true,
        ownerList: [...(auth.ownerList ?? [])],
      },
      abortIntent: {
        requested,
        authorized: authorized && requested,
        // 可安全取消 = 来源可信 ∧ 已授权。群聊取消的平台限制由 C 负责，
        // 本契约只保证「不可信来源 / 未授权」时明确不可取消。
        cancellable: decision.trust.cancellable && authorized,
        ...(requested
          ? (authorized
            ? {}
            : { reason: 'not-authorized' })
          : { reason: decision.trust.reason ?? 'not-abort-intent' }),
      },
      failClosed: false,
    };
  } catch {
    // fail-closed：SDK 抛错 ⇒ 结果不确定 ⇒ 不授权、不取消。
    return {
      ...base,
      commandAuthorization: {
        access: 'denied',
        frameworkAuthorized: false,
        source: 'fail-closed',
        senderIsOwner: false,
        ownerList: [],
      },
      abortIntent: {
        requested,
        authorized: false,
        cancellable: false,
        reason: 'fail-closed',
      },
      failClosed: true,
    };
  }
}

// ── 内部 ────────────────────────────────────────────────────────────────

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
