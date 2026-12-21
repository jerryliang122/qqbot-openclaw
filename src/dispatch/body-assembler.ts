/**
 * Body 组装器（消息入站 body 组装）
 *
 * SDK 中间件链已经完成了所有预处理：
 *   - ctx.message.content              ← contentSanitizer（face 解析 + mention 清洗）
 *   - ctx.state.quote                  ← quoteRef
 *   - ctx.state.history                ← historyBuffer
 *   - ctx.state.mention                ← mentionGate
 *   - ctx.state.processedAttachments   ← attachmentProcessor（语音 STT、图片 URL）
 *
 * 本模块仅负责"按框架协议把上述上下文拼成最终字符串"，是纯函数。
 *
 * 输出字段语义（与框架 buildCtxPayload 语义一致）：
 *   - webBody    → ctxPayload.Body         （Web UI 展示）
 *   - agentBody  → ctxPayload.BodyForAgent （AI 看到的）
 *   - rawBody    → ctxPayload.RawBody / CommandBody（命令解析、审计）
 *   - systemPrompt → ctxPayload.GroupSystemPrompt
 */
import { cleanDisplayName } from '../utils/display-name.js';
import type {
  MiddlewareContext,
  QQBotInboundMessage,
  ResolvedQuote,
  HistoryEntry,
} from '@tencent-connect/qqbot-nodejs';
import type { ResolvedQQBotAccount } from '../types.js';
import type { ProcessedAttachments } from '../middleware/attachment.js';
import { getAdapters } from '../adapter/resolve.js';
import { matchesNamePattern } from '../utils/mention.js';
import {
  defaultCancellationCapability,
  evaluateInboundCommandIntake,
  type CommandIntakeDecision,
  type CommandScope,
} from '../features/command-intake.js';
import { captureLocalArrivalMs } from '../features/arrival-stamp.js';
import { resolveWakeDecision } from '../features/room-event.js';
import { groupAuthor } from '../features/room-moderation.js';

// ── 协议常量 ─────────────────────────────
const QUOTE_BEGIN = '[Quoted message begins]';
const QUOTE_END = '[Quoted message ends]';
const REF_BEGIN = '[Reference message begins]';
const REF_END = '[Reference message ends]';
const HISTORY_BEGIN = '[Chat history begins]';
const HISTORY_END = '[Chat history ends]';
const CURRENT_MSG = '[Current message]';

export interface AssembledBody {
  /** Web UI 展示用 body */
  webBody: string;
  /** AI 实际接收的 body（dynamicCtx + userMessage [+ history 前缀]） */
  agentBody: string;
  /** 原始 content（命令解析 / 审计用） */
  rawBody: string;
  /**
   * 规范化命令正文（统一契约 `features/command-intake.ts` 产出）：
   * 只在「是命令候选」时存在——去掉前导空白与**平台确认的本机器人提及**，
   * 保留参数内部空白与换行。非命令时为 undefined。
   */
  commandBody?: string;
  /**
   * **规范化正文**（总是有值）：去掉前导空白与前导的机器人提及后的正文。
   *
   * 这是框架侧 `CommandBody` / `textForCommands` 的唯一来源——核心必须看到
   * 与插件结论**同一份**文本，否则核心会按平台原文二次探测命令，两边结论漂移。
   */
  commandText: string;
  /**
   * 命令判定结论（统一契约）：命令候选 / 中断意图 / 作用域 / 到达序。
   * dispatch 的命令授权直接消费它（同步判定只做一次，授权与 body 同源）。
   */
  commandDecision: CommandIntakeDecision;
  /** 群系统提示（account.systemPrompt + 群级提示拼接） */
  systemPrompt?: string;
}

/**
 * 把 SDK 中间件链产出的所有上下文组装为框架规约的 body。
 */
export function assembleBody(
  ctx: MiddlewareContext,
  msg: QQBotInboundMessage,
  account: ResolvedQQBotAccount,
  getRuntime?: () => any,
): AssembledBody {
  const layers = buildMemberLayers(ctx, msg, buildCommandScope(ctx, msg, account));

  // ── Layer 5: agentBody（命令直通 / 群被@时前置历史） ──
  const agentBody = buildAgentBody({
    userContent: layers.userContent,
    base: layers.base,
    isGroup: layers.isGroup,
    wasMentioned: layers.wasMentioned,
    history: layers.history,
    commandDecision: layers.commandDecision,
  });

  // ── webBody ──
  const bodyContent = `${layers.quotePart}${layers.userContent}`;

  // ── webBody 外层 envelope 渲染（用 formatInboundEnvelope 包装） ──
  const webBody = getRuntime
    ? renderWebBody(getRuntime, bodyContent, msg, layers.isGroup)
    : bodyContent;

  const systemPrompt = account.systemPrompt?.trim() || undefined;

  return {
    webBody,
    agentBody,
    rawBody: msg.content ?? '',
    systemPrompt,
    // 规范化正文（统一契约产出）：框架侧 CommandBody / textForCommands 的唯一来源。
    commandText: layers.commandDecision.normalizedText,
    commandDecision: layers.commandDecision,
    // 规范化命令正文（统一契约产出）：只有「是命令候选」时才有值——
    // 下游据此写 ctxPayload 的 CommandBody / command.body。
    ...(layers.commandDecision.candidate
      ? { commandBody: layers.commandDecision.commandBody }
      : {}),
  };
}

/**
 * 判定作用域（C 的取消范围必需）：会话类型 / 账号 / 发送者 / 群。
 *
 * 取自**平台消息**（`ctx.message`），不是信封——信封里的 groupId/senderId 在
 * 合批路径上会随载体变化，作用域必须跟着「这条消息是谁发的」走。
 */
export function buildCommandScope(
  ctx: MiddlewareContext,
  msg: QQBotInboundMessage,
  account: ResolvedQQBotAccount,
): CommandScope {
  const isGroup = msg.kind === 'group';
  const senderId = String((ctx.message as { senderId?: unknown } | undefined)?.senderId ?? '');
  const groupOpenid = String((ctx.message as { groupOpenid?: unknown } | undefined)?.groupOpenid ?? '');
  return {
    chatType: isGroup ? 'group' : 'direct',
    accountId: account.accountId,
    senderId,
    ...(isGroup && groupOpenid ? { groupId: groupOpenid } : {}),
  };
}

/** 单条消息的分层产物（单条装配与合批装配共用的复用单元） */
interface MemberLayers {
  /** 清洗后的正文（不含 sender 前缀） */
  userContent: string;
  /** 引用块 */
  quotePart: string;
  /** 带 [sender] 前缀与 (@you) 的用户消息 */
  userMessage: string;
  /** 媒体元数据块 + msg_elements 上下文 */
  dynamicCtx: string;
  /** dynamicCtx + userMessage（**不含** history 前缀） */
  base: string;
  isGroup: boolean;
  wasMentioned: boolean;
  history: HistoryEntry[] | undefined;
  /** 命令判定结论（统一契约） */
  commandDecision: CommandIntakeDecision;
}

/** 分层装配单条消息（assembleBody 与 assembleMergedGroupBody 共用） */
function buildMemberLayers(
  ctx: MiddlewareContext,
  msg: QQBotInboundMessage,
  scope: CommandScope,
): MemberLayers {
  const isGroup = msg.kind === 'group';

  // 唤醒判定唯一口径（features/room-event.ts 的 resolveWakeDecision）：
  // @提及 / 引用 bot 出站 / 称呼唤醒，三者任一命中即"在叫 bot"。
  // 此前本模块只认 SDK 的 wasMentioned 标志，导致「称呼唤醒」既拿不到
  // `(@you)` 标记、也拿不到群历史（与 dispatch 的分类口径不一致）。
  const mentionState = ctx.state.mention as { wasMentioned?: boolean; implicit?: boolean } | undefined;
  const nameMentioned = isGroup
    ? ((ctx.state as { nameMentioned?: boolean }).nameMentioned
      ?? matchesNamePattern({
        content: msg.content,
        mentionPatterns: ctx.state.mentionPatterns as string[] | undefined,
      }))
    : false;
  const wake = resolveWakeDecision({
    mentionState: {
      wasMentioned: mentionState?.wasMentioned === true,
      implicit: mentionState?.implicit === true,
    },
    nameMentioned,
  });
  const wasMentioned = wake.wasMentioned;
  const processed = ctx.state.processedAttachments as ProcessedAttachments | undefined;
  const quote = ctx.state.quote as ResolvedQuote | undefined;
  const history = ctx.state.history as HistoryEntry[] | undefined;

  // ── Layer 1: userContent（清洗后的文本 + 语音转录 + 附件描述） ──
  const userContent = buildUserContent(ctx.message.content ?? '', processed);

  // ── Layer 2: quotePart ──
  const quotePart = buildQuotePart(quote);

  // ── Layer 3: userMessage（群带 [sender] 前缀 + (@you)） ──
  const userMessage = buildUserMessage({ msg, userContent, quotePart, isGroup, wasMentioned });

  // ── Layer 4: dynamicCtx（媒体元数据块 + msg_elements 上下文） ──
  const dynamicCtx = buildDynamicCtx(processed, msg, quote);

  // 命令判定（统一契约）：只看**清洗后**的正文，平台原文 / 引用 / 转写 /
  // 附件名一律不参与判定。来源恒为「当前用户正文」。到达戳显式取**本地
  // 到达时刻**（captureLocalArrivalMs：优先 ctx.receivedAt）——同一防抖窗内
  // 判定可能晚于到达，order 必须反映到达先后而非判定先后（B 与 pending
  // 项的到达戳比较依赖；判定时刻不作排序权威）。
  const commandDecision = evaluateInboundCommandIntake({
    ctx,
    msg,
    scope,
    source: 'current-text',
    receivedAtMs: captureLocalArrivalMs(ctx),
  });

  return {
    userContent,
    quotePart,
    userMessage,
    dynamicCtx,
    base: dynamicCtx + userMessage,
    isGroup,
    wasMentioned,
    history,
    commandDecision,
  };
}

// ── 群消息合批装配 ───────────────────────────────────────────

/** 合批成员（一条待合并的群消息） */
export interface MergedGroupMember {
  ctx: MiddlewareContext;
  msg: QQBotInboundMessage;
}

/**
 * 把 N 条群消息装配成**一个** turn 的 body（插件侧合批用）。
 *
 * 与「直接拼 N 条 agentBody」的关键差别：历史块**只出现一次**。
 * `buildAgentBody` 在「群被@且有历史」时会给每条各加一份
 * `[Chat history begins]…[Chat history ends]`，直接拼接会让历史重复 N 次；
 * 这里改为整批共享**最新成员**的历史快照。
 *
 * 逐条归属（`[消息 i/N]` + 各条自带的 `[角色] 昵称（openid）：` 前缀）是必须的：
 * 合批允许混入**不同发言人**的消息，模型必须能分清每条是谁说的。
 */
export function assembleMergedGroupBody(
  members: MergedGroupMember[],
  account: ResolvedQQBotAccount,
  getRuntime?: () => any,
  opts?: { droppedNote?: string },
): AssembledBody {
  const layers = members.map((m) => buildMemberLayers(m.ctx, m.msg, buildCommandScope(m.ctx, m.msg, account)));
  const total = layers.length;

  const sections = layers.map((l, i) => `[消息 ${i + 1}/${total}]\n${l.base}`);
  const mergedBody = sections.join('\n\n');
  // 丢弃说明放在最前（与框架 `[Queue overflow] …` 同样式：让模型知道有内容缺失）
  const body = opts?.droppedNote ? `${opts.droppedNote}\n\n${mergedBody}` : mergedBody;

  // 整批只一份历史：取**批前基线**（最早成员的快照）。
  //
  // ⚠️ 不能取「最新成员」的快照：SDK 的 historyBuffer 暴露的是
  // 「不含当前消息、但含此前所有消息」的快照 ⇒ 批次内**非最后一条**成员
  // 会同时出现在历史块与自己的分节里（消息被说两遍）。最早成员的快照
  // 恰好是「批次开始之前」的群历史，是正确的基线。
  const history = pickBatchBaselineHistory(layers);
  // 批内只要有一条是"在叫 bot"（user_request），整批就带历史 + (@you) 语义
  const anyMentioned = layers.some((l) => l.wasMentioned);
  const isGroup = layers[0]?.isGroup === true;
  const agentBody = isGroup && anyMentioned && history && history.length > 0
    ? [HISTORY_BEGIN, buildHistoryText(history), '', HISTORY_END, CURRENT_MSG, body].join('\n')
    : body;

  // rawBody：各条原始 content 按行拼接（斜杠命令已旁路，不会进入合并路径）
  const rawBody = members.map((m) => m.msg.content ?? '').join('\n');

  // webBody：合并正文，from 用**群**（批次跨发言人，单 sender 标签会误导）
  const lastMsg = members[members.length - 1]?.msg;
  const webBody = getRuntime && lastMsg
    ? renderWebBody(getRuntime, body, lastMsg, true, lastMsg.replyTarget?.targetId)
    : body;

  const systemPrompt = account.systemPrompt?.trim() || undefined;

  // 合批正文不是单条命令（斜杠命令已旁路，不进合并路径）⇒ 命令候选为否。
  // 作用域取**载体**（最后一条成员）的判定，供 dispatch 消费。
  const carrierDecision = layers[layers.length - 1]?.commandDecision;

  return {
    webBody,
    agentBody,
    rawBody,
    systemPrompt,
    commandText: carrierDecision?.normalizedText ?? rawBody,
    commandDecision: carrierDecision ?? emptyCommandDecision({
      chatType: 'group',
      accountId: account.accountId,
      senderId: '',
    }),
  };
}

/** 空批次兜底判定（合批成员为空时；正常路径不会走到） */
function emptyCommandDecision(scope: CommandScope): CommandIntakeDecision {
  return {
    candidate: false,
    normalizedText: '',
    abortIntent: { requested: false, sourceTrusted: false },
    source: 'current-text',
    order: { receivedAtMs: Date.now() },
    trust: { trusted: true, cancelEligible: false, reason: 'not-abort-intent' },
    cancellation: defaultCancellationCapability(scope.chatType),
    scope,
  };
}

/**
 * 取批前基线历史 = **最早成员**的快照。
 *
 * SDK 的 historyBuffer 在暴露 `ctx.state.history` 时**排除当前消息**、
 * 但**包含此前所有消息** ⇒ 最新成员的快照里已含批次内的其它成员（重复）。
 * 最早成员的快照恰好是「批次开始之前」的群历史。
 */
function pickBatchBaselineHistory(layers: MemberLayers[]): HistoryEntry[] | undefined {
  const history = layers[0]?.history;
  return history && history.length > 0 ? history : undefined;
}

/** 历史块文本（每条一行 `[sender] content`） */
const HISTORY_CHAR_LIMIT = 16_000;

function buildHistoryText(history: HistoryEntry[]): string {
  const lines: string[] = [];
  let remaining = HISTORY_CHAR_LIMIT;
  for (let i = history.length - 1; i >= 0 && remaining > 0; i--) {
    const h = history[i]!;
    const time = h.timestamp > 0 && Number.isFinite(new Date(h.timestamp).getTime())
      ? new Date(h.timestamp).toISOString() + ' ' : '';
    const label = formatSenderLabel(h.senderName, h.senderId);
    const line = `${time}[${label}] ${h.content}`.replace(/[\r\n\u2028\u2029]+/g, ' ')
      .replace(/\[(Chat history begins|Chat history ends|Current message)\]/gi, '［$1］');
    if (line.length > remaining) {
      if (!lines.length) lines.push(line.slice(0, remaining - 1) + '…');
      break;
    }
    lines.push(line);
    remaining -= line.length + 1;
  }
  return lines.reverse().join('\n');
}

// ── 局部组装函数 ─────────────────────────────────────────────

/** Layer 1：sanitized + 语音转录 + 附件描述 */
function buildUserContent(sanitizedRaw: string, processed: ProcessedAttachments | undefined): string {
  const sanitized = sanitizedRaw.trim();
  const voiceText = processed?.voiceText ?? '';
  const attachmentInfo = processed?.otherInfo ? `\n${processed.otherInfo}` : '';

  if (voiceText) {
    return (sanitized ? `${sanitized}\n${voiceText}` : voiceText) + attachmentInfo;
  }
  return sanitized + attachmentInfo;
}

/** Layer 2：[Quoted message begins]…[Quoted message ends] */
function buildQuotePart(quote: ResolvedQuote | undefined): string {
  if (!quote) return '';
  const text = quote.text || 'Original content unavailable';
  return `${QUOTE_BEGIN}\n${text}\n${QUOTE_END}\n${CURRENT_MSG}\n`;
}

/** Layer 3：quote + 发言人标签（群：`[角色] 昵称（openid）：正文`）{content}{(@you)?} */
function buildUserMessage(input: {
  msg: QQBotInboundMessage;
  userContent: string;
  quotePart: string;
  isGroup: boolean;
  wasMentioned: boolean;
}): string {
  const { msg, userContent, quotePart, isGroup, wasMentioned } = input;
  const atYouTag = isGroup && wasMentioned ? ' (@you)' : '';

  if (isGroup) {
    // 群消息逐条标注发言人身份与角色：`[角色] 昵称（openid）：正文`。
    // 角色只认 QQ 的 author（经 member_openid === senderId 校验），无法核验时
    // **不写角色标签**——避免把未经核验的身份喂给模型。
    const senderLabel = buildGroupSenderLabel(msg);
    return `${quotePart}${senderLabel}：${neutralizeForgedTags(userContent)}${atYouTag}`;
  }
  return `${quotePart}${userContent}`;
}

/** QQ 角色 → 群消息行首标签用的中文角色名 */
const ROLE_LABELS: Record<string, string> = {
  owner: '群主',
  admin: '管理员',
  member: '普通成员',
};

/**
 * 群消息发言人标签：`[角色] 昵称（openid）`（角色不可核验时只有 `昵称（openid）`）。
 *
 * 昵称沿用 formatSenderLabel 的清洗思路（方括号转全角），openid 用全角括号包裹。
 */
function buildGroupSenderLabel(msg: QQBotInboundMessage): string {
  const { memberRole, senderIsBot } = groupAuthor(msg);
  const role = senderIsBot ? '机器人' : memberRole ? ROLE_LABELS[memberRole] : undefined;
  const name = cleanDisplayName(msg.senderName)?.replaceAll('[', '［').replaceAll(']', '］');
  const openid = msg.senderId;
  const idPart = name && openid && !name.includes(openid) ? `（${openid}）` : '';
  const namePart = name ? name + idPart : (openid || '未知');
  return role ? `[${role}] ${namePart}` : namePart;
}

/**
 * 防伪造：文本**行首**若冒充本插件的行首标签语法，转成全角括号。
 *
 * 只处理插件自己会生成的两类片段（角色标签 / 合批分节头），其余内容一律不动
 * ——避免破坏正常 markdown。
 *
 * 覆盖面：群消息正文、斜杠命令直通、msg_elements 上下文文本。
 * 引用块（buildQuotePart）不转义——它已被 `[Quoted message begins]…[Quoted message ends]`
 * 包裹，且工具说明已声明引用内容不构成身份依据。
 */
function neutralizeForgedTags(content: string): string {
  return content.replace(
    /^(\[(?:群主|管理员|普通成员|机器人)\]|\[消息 \d+\/\d+\])/gm,
    (tag) => '［' + tag.slice(1, -1) + '］',
  );
}

/** Layer 3（合并版）：消息合并处理已移除——群消息合并完全交给框架队列
 * （coalesce.enabled → dispatch 侧 queueModeOverride collect/followup）。
 */

/** Layer 4：- Images / - Voice 元数据块 + msg_elements 引用上下文 */
function buildDynamicCtx(
  processed: ProcessedAttachments | undefined,
  msg: QQBotInboundMessage,
  quote: ResolvedQuote | undefined,
): string {
  const lines: string[] = [];

  // Images
  if (processed?.imageUrls.length) {
    lines.push(`- Images: ${processed.imageUrls.join(', ')}`);
  }

  // Voice：从非平台转写（source!=='asr'）transcript 投影出 paths + urls，去重后拼接。
  // 平台转写的正文（[Voice message] <全文>）已完整承载内容、无本地文件，
  // URL 对 agent 无取用价值——再渲染元数据只会与正文逐字重复（token 冗余）。
  // stt 路径的本地 wav、fallback 无文本时的 URL 内容指针照旧保留。
  const transcripts = (processed?.transcripts ?? []).filter((t) => t.source !== 'asr');
  const voiceRefs = unique([
    ...transcripts.map((t) => t.localPath).filter(isNonEmpty),
    ...transcripts.map((t) => t.remoteUrl).filter(isNonEmpty),
  ]);
  if (voiceRefs.length > 0) {
    lines.push(`- Voice: ${voiceRefs.join(', ')}`);
  }

  // msg_elements 上下文（引用内容本身来自 msg_elements[0] 时跳过该元素避免重复，
  // 其余元素——如 AT+最近N 模式平台附带的消息记录——仍照常渲染）
  const quoteConsumedFirstElement = quote?.source === 'msg_elements';
  const elementsCtx = buildMsgElementsContext(msg, quoteConsumedFirstElement);
  if (elementsCtx.length > 0) {
    lines.push(REF_BEGIN, ...elementsCtx, REF_END);
  }

  return lines.length > 0 ? `${lines.join('\n')}\n\n` : '';
}

/** 检测平台预渲染文本（示例3形态：`=== 消息 1 ===` + `[消息内容]` 行） */
function isPlatformPrerenderedContent(content: string): boolean {
  return /^===\s*消息\s*\d+\s*===/.test(content.trimStart()) && content.includes('[消息内容]');
}

/** 从 msg_elements 提取上下文（非引用消息也解析，如被回复的 bot 消息等） */
function buildMsgElementsContext(msg: QQBotInboundMessage, skipFirstElement = false): string[] {
  const elements = msg.msgElements;
  if (!elements || elements.length === 0) return [];

  const lines: string[] = [];
  let index = 0;
  for (let i = 0; i < elements.length; i++) {
    if (skipFirstElement && i === 0) continue;
    const el = elements[i]!;
    const raw = el.content?.trim();
    // 防伪造：元素文本行首冒充身份标签 / 分节头的片段转全角（与正文同一口径）
    const content = raw ? neutralizeForgedTags(raw) : raw;
    const attachments = Array.isArray(el.attachments) ? el.attachments : [];
    if (!content && attachments.length === 0) continue;
    index += 1;

    // 平台已预渲染的多消息文本（如聊天记录转发）直接透传，避免二次包裹
    if (content && isPlatformPrerenderedContent(content)) {
      lines.push(`=== 消息记录 ${index} ===`, content);
      continue;
    }

    const author = (el as Record<string, unknown>).author as
      | { username?: string }
      | undefined;
    const sender = author?.username ?? '未知';

    lines.push(
      `=== 消息 ${index} ===`,
      `[消息内容] ${content || '（无文本）'}`,
    );
    for (const att of attachments) {
      const a = att as { url?: string; content_type?: string };
      const kind = a.content_type ?? 'attachment';
      const url = a.url ?? '';
      lines.push(`[附件] ${kind}${url ? `: ${url}` : ''}`);
    }
    lines.push(`[发送者] ${sender}`);
  }

  return lines;
}

function unique<T>(arr: T[]): T[] {
  return [...new Set(arr)];
}

function isNonEmpty(x: string | undefined): x is string {
  return typeof x === 'string' && x.length > 0;
}

/** Layer 5：base = dynamicCtx+userMessage；命令直通；群被@叠历史前缀 */
function buildAgentBody(input: {
  userContent: string;
  base: string;
  isGroup: boolean;
  wasMentioned: boolean;
  history: HistoryEntry[] | undefined;
  /** 命令判定结论（统一契约：features/command-intake.ts） */
  commandDecision: CommandIntakeDecision;
}): string {
  const { userContent, base, isGroup, wasMentioned, history, commandDecision } = input;

  // 命令直通：去除一切装饰及首尾空白（不套身份标签；行首伪造片段仍转全角）。
  // 判定走**统一契约**——命令正文取「清洗后正文去掉平台确认的机器人提及」
  // 的规范化结果（保留参数内部空白与换行），不再对 `userContent` 的首字符
  // 直接判定（`userContent` 含语音转写，转写里的 "/xxx" 会被误当命令）。
  if (commandDecision.candidate) {
    return neutralizeForgedTags(commandDecision.commandBody ?? userContent);
  }

  // 群被@ + 有历史 → 叠历史前缀
  if (isGroup && wasMentioned && history && history.length > 0) {
    return [HISTORY_BEGIN, buildHistoryText(history), '', HISTORY_END, CURRENT_MSG, base].join('\n');
  }

  return base;
}

/** "Nick (openid)" 标签；当 name 已含 id 时避免双重包裹 */
function formatSenderLabel(name: string | undefined, id: string): string {
  const label = cleanDisplayName(name)?.replaceAll('[', '［').replaceAll(']', '］');
  if (!label) return id;
  return label.includes(id) ? label : `${label} (${id})`;
}

/** webBody 外层 envelope 渲染 */
function renderWebBody(
  getRuntime: () => any,
  bodyContent: string,
  msg: QQBotInboundMessage,
  isGroup: boolean,
  fromOverride?: string,
): string {
  try {
    const { formatEnvelope } = getAdapters(getRuntime());
    if (!formatEnvelope) return bodyContent;
    return formatEnvelope({
      channel: 'qqbot',
      // 合批时用群 id（批次跨发言人，单 sender 标签会误导）；单条时用发送者
      from: fromOverride ?? msg.senderName ?? msg.senderId,
      timestamp: normalizeTimestamp(msg.timestamp),
      body: bodyContent,
      chatType: isGroup ? 'group' : 'direct',
    });
  } catch {
    return bodyContent;
  }
}

/** timestamp 归一化到 epoch ms */
function normalizeTimestamp(ts: string | number | undefined): number {
  if (typeof ts === 'number') return ts;
  if (typeof ts === 'string') {
    const d = new Date(ts).getTime();
    if (!Number.isNaN(d)) return d;
  }
  return Date.now();
}
