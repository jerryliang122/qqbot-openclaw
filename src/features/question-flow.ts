/**
 * ask_user 首轮投递和 c2c 多题顺序发题（issue #93）
 *
 * ── 为什么需要这个模块 ─────────────────────────────────────────────
 * 改造前，多题 ask_user 一次性把 2–3 张卡全发出去，答完还要再点一次
 * 「✅ 提交」（确认卡）。PR2 改成 **c2c 单聊顺序发题**：
 *
 * 1. 只发第 1 题；用户答完第 k 题才发第 k+1 题；
 * 2. 每一题卡只有选项按钮（**没有**「✏️ 改一改」）；想改前面的题，在
 *    最后一题点预填按钮（「✍️ 其他」/「📝 填写模板」）——输入框会带上全部
 *    已答内容，用户改哪行都行；
 * 3. **最后一题答完即提交**：选项按钮是回调型（type=1），点选只记答案；
 *    全部答齐后由本模块的 `submitSequentialAnswers` **组合整单文本**并交给
 *    框架官方认领通道（`claimPendingAgentQuestionAnswer`）整单 resolve。
 *
 * 交互流程的出站在两处发生（首卡在 dispatch、续卡在 interaction 回调），
 * 但「这张卡长什么样」只有一份口径 ⇒ 渲染 + 发送收敛到本模块。
 *
 * ── 红线 ───────────────────────────────────────────────────────────
 * - **禁止代替用户作答**：提交出去的每个答案值都来自用户的真实输入
 *   （按钮点选 / 手打文本），插件只负责**搬运**与**组合**；
 * - **禁止合成入站消息**（会被框架 steer 进 ask_user-suspended run，
 *   2026-08-24 事故）——提交只走框架的官方认领通道，不构造入站事件；
 * - 被动锚点只认 pending 登记时记下的**本轮 inbound msg_id**（禁止从
 *   msgid-cache 池化选取）。
 *
 * ── 范围 ───────────────────────────────────────────────────────────
 * **仅 c2c 单聊**。群聊没有 `ask_user` 工具（issue #93 第十节），不为
 * 群聊维护 ask_user 路径（群聊 legacy 多题发卡 / 确认卡路径已整体移除）。
 */

import type { InlineKeyboard, ResolvedQQBotAccount } from '../types.js';
import type { PluginLogger } from '../utils/plugin-logger.js';
import type { SendResult } from '../outbound/outbound-service.js';
import {
  type QuestionDef,
  parseSingleQuestionPrompt,
  formatQuestionCard,
  buildQuestionOptionKeyboard,
  ANSWER_DISPLAY_MAX_GRAPHEMES,
  buildSequentialCollectKeyboard,
  buildSequentialSubmitKeyboard,
  formatSequentialQuestionCard,
  truncateGraphemeSafe,
} from './question-card.js';
import {
  buildQuestionKeyboard,
  parseMultiQuestionPrompt,
  registerQuestionTerminalDelivery,
} from './question-payload.js';
import {
  registerPendingMultiQuestion,
  registerPendingSingleQuestion,
  markPendingAskUserTerminal,
  markSingleQuestionResolved,
  retirePendingMultiQuestion,
  getPendingMultiQuestionState,
  markMultiQuestionResolveFailed,
  markMultiQuestionResolved,
  markMultiQuestionSubmitting,
  type PendingMultiQuestionState,
} from './question-pending.js';
import {
  buildSequentialAnswerPrefix,
  buildSequentialFullAnswerText,
  formatMultiQuestionAnswerDisplay,
} from './question-sequential.js';
import { submitMultiQuestionAnswer } from './question-submit.js';
import type { StreamingController } from '../outbound/streaming-controller.js';
import { sendQuestionMessage } from '../outbound/question-send.js';

/** 渲染出来的一张顺序发题卡 */
export interface SequentialCard {
  text: string;
  keyboard: InlineKeyboard;
}

/**
 * 渲染顺序发题的第 `index` 题卡。
 *
 * - 最后一题 ⇒ **提交态**（选项是回调型按钮 + 预填按钮）；
 * - 中间题 ⇒ **收集态**（选项是回调型按钮，点选只记答案）。
 *
 * 最后一题的前序答案**不齐**时（理论上不会发生：流程只在 0..N-2 都
 * 答完后才推进到最后一题）降级为收集态——宁可不提交，也不提交一份
 * 缺题的答案（框架会整单拒绝，白白让用户多点一次）。
 */
function renderSequentialCard(
  state: PendingMultiQuestionState,
  index: number,
): SequentialCard | null {
  const question = state.questions[index];
  if (!question) return null;

  const total = state.questions.length;
  // 只有末题且前面每题均已作答时才显示提交模板。
  const previous = index === total - 1 ? state.questions.slice(0, index) : undefined;
  if (!previous || !previous.every((_, i) => state.answers.has(i))) {
    return {
      text: formatSequentialQuestionCard(question, {
        index,
        total,
        mode: 'collect',
      }),
      keyboard: buildSequentialCollectKeyboard(state.questionId, index, question),
    };
  }

  const prefix = buildSequentialAnswerPrefix(state.answers, total);
  const collected = previous.map((q, i) => {
    const answer = state.answers.get(i);
    return {
      header: q.header,
      display: answer
        ? truncateGraphemeSafe(formatMultiQuestionAnswerDisplay(q, answer), ANSWER_DISPLAY_MAX_GRAPHEMES)
        : '（未作答）',
    };
  });
  // 手打兜底模板：前 N-1 题的答案 + 最后一题**留空**占位（客户端不支持
  // 指令按钮时用）。末题占位必须是空值、不得填「你的答案」之类文案：
  // ask_user 恒 isOther（框架 normalizeAskUserParams 强制），任何非数字
  // 文本都会被当合法自由文本收单——原样复制模板会把占位文案静默提交成
  // 末题答案；留空则被插件判为「未答」并回执格式错误（评审 F2，与
  // 「✍️ 其他」预填 `"<N>: "` 同口径）。
  const submitTemplate = prefix
    ? `${prefix}\n${total}: `
    : '1: ';

  return {
    text: formatSequentialQuestionCard(question, {
      index,
      total,
      mode: 'submit',
      collected,
      submitTemplate,
    }),
    keyboard: buildSequentialSubmitKeyboard(state.questionId, index, question, submitTemplate),
  };
}

/**
 * 渲染并发送顺序发题的第 `index` 题卡。
 *
 * 出站走**被动回复**：锚点 = pending 登记时记下的本轮 inbound msg_id
 * （与首卡同一个锚点）——不耗每日主动预算，用户关闭「允许主动发送」
 * 时也能收到；锚点不可用（TTL 过期 / 平台判死）时自动降级为主动。
 */
export async function sendSequentialQuestionCard(params: {
  state: PendingMultiQuestionState;
  index: number;
  account: ResolvedQQBotAccount;
  /** 出站目标（`qqbot:c2c:<openid>`） */
  to: string;
  log?: PluginLogger;
}): Promise<SendResult> {
  const { state, index, account, to, log } = params;
  const card = renderSequentialCard(state, index);
  if (!card) {
    return { error: `question ${index} not found` };
  }
  const result = await sendQuestionMessage({
    account,
    accountId: account.accountId,
    to,
    text: card.text,
    keyboard: card.keyboard as never,
    ...(state.anchorMsgId ? { anchorMsgId: state.anchorMsgId } : {}),
    log,
  });
  if (result.error) {
    log?.error?.(`[question] sequential card send failed index=${index}: ${result.error}`);
  } else {
    log?.info?.(
      `[question] sequential card sent id=${state.questionId} index=${index + 1}/${state.questions.length}`,
    );
  }
  return result;
}

// ============ 整单提交（插件直提）============

/** 整单提交的结果 */
export type SequentialSubmitOutcome =
  /** 框架已受理答案（挂起的 ask_user 被 resolve） */
  | { status: 'submitted' }
  /** 框架侧已终态（无挂起记录 / 已取消 / 已超时） */
  | { status: 'already-resolved' }
  /** 提交失败（答案非法 / SDK 不可用 / 传输异常）——pending 保持武装 */
  | { status: 'failed'; reason: string }
  /** 答案不齐（缺题）——不提交 */
  | { status: 'incomplete' }
  /** 未取得提交锁（已在提交中 / 已终态）——静默忽略 */
  | { status: 'skipped' };

/**
 * 把已收集的答案**组合成整单文本**并交给框架官方认领通道提交。
 *
 * 流程：
 * 1. `buildSequentialFullAnswerText` 组合（任一题缺答 ⇒ `incomplete`）；
 * 2. `markMultiQuestionSubmitting` 取提交锁（防并发重复提交）；
 * 3. `submitMultiQuestionAnswer` 调框架 `claimPendingAgentQuestionAnswer`
 *    —— 与框架自己的入站认领**同一套解析与校验**；
 * 4. 结果映射：
 *    - `submitted` ⇒ pending 终态（不回执：助手续跑后会自己回话）；
 *    - `already-resolved` ⇒ pending 终态 + 回执「该问题已提交或已过期」；
 *    - `invalid` / `error` / `unsupported` ⇒ **pending 保持武装**（用户可
 *      再次点选或重新打字重试）+ 回执失败原因。
 */
export async function submitSequentialAnswers(params: {
  state: PendingMultiQuestionState;
  account: ResolvedQQBotAccount;
  /** 出站目标（`qqbot:c2c:<openid>`） */
  to: string;
  log?: PluginLogger;
}): Promise<SequentialSubmitOutcome> {
  const { state, account, to, log } = params;
  const total = state.questions.length;

  const text = buildSequentialFullAnswerText(state.answers, total);
  if (!text) {
    log?.warn?.(`[question] submit skipped: answers incomplete id=${state.questionId}`);
    return { status: 'incomplete' };
  }

  if (!markMultiQuestionSubmitting(state.questionId)) {
    log?.info?.(`[question] submit skipped: not armed id=${state.questionId}`);
    return { status: 'skipped' };
  }

  const result = await submitMultiQuestionAnswer({
    sessionKey: state.sessionKey,
    text,
    log,
  });

  if (result.status === 'submitted') {
    markMultiQuestionResolved(state.questionId);
    log?.info?.(`[question] answers submitted id=${state.questionId} chars=${text.length}`);
    return { status: 'submitted' };
  }

  if (result.status === 'already-resolved') {
    markMultiQuestionResolved(state.questionId);
    log?.info?.(`[question] answers not consumed (already resolved) id=${state.questionId}`);
    // 措辞覆盖三种可能：框架侧已 resolve / 记录已取消或超时 / sessionKey
    // 与框架当前挂起记录不匹配（插件无法区分）。
    await sendSubmitReceipt({
      state,
      account,
      to,
      text: '该问题已提交、已过期或已由框架处理',
      log,
    });
    return { status: 'already-resolved' };
  }

  // 失败：pending 保持武装 ⇒ 用户可再次点选 / 重新打字重试
  markMultiQuestionResolveFailed(state.questionId);
  const reason =
    result.status === 'invalid' ? '答案格式不对，请检查后重新提交' : '提交失败，请重新作答';
  log?.warn?.(`[question] submit failed id=${state.questionId} status=${result.status}`);
  await sendSubmitReceipt({ state, account, to, text: `⚠️ ${reason}`, log });
  return { status: 'failed', reason };
}

/**
 * 提交结果的回执（尽力而为：失败不阻断流程）。
 *
 * 出站口径与续卡一致（被动锚点优先、锚点不可用降级主动）。
 */
async function sendSubmitReceipt(params: {
  state: PendingMultiQuestionState;
  account: ResolvedQQBotAccount;
  to: string;
  text: string;
  log?: PluginLogger;
}): Promise<void> {
  const { state, account, to, text, log } = params;
  try {
    const result = await sendQuestionMessage({
      account,
      accountId: account.accountId,
      to,
      text,
      ...(state.anchorMsgId ? { anchorMsgId: state.anchorMsgId } : {}),
      log,
    });
    if (result.error) {
      log?.error?.(`[question] submit receipt send failed: ${result.error}`);
    }
  } catch (err) {
    log?.error?.(
      `[question] submit receipt send threw: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

interface AskUserDelivery {
  ask: { questionId: string; optionValues?: string[] };
  text: string;
  account: ResolvedQQBotAccount;
  peerId: string;
  to: string;
  anchorMsgId: string;
  sessionKey: string;
  signal: AbortSignal;
  stream: StreamingController | null;
  log?: PluginLogger;
  onStreamSend: () => void;
  onCard: (result: SendResult) => void;
  /** 同一轮可能交错投递多个 payload，失败时读取最新状态。 */
  hasSent: () => boolean;
}

type AskUserOutcome = { kind: 'handled' | 'plain' } | { kind: 'fallback'; text: string };

/**
 * 框架终态文本分类（只用于日志，**不记录原始 statusLine**：Answered 行可能
 * 带用户答案选项，避免敏感内容进日志）。
 */
function classifyQuestionTerminalStatus(statusLine: string): string {
  const line = String(statusLine ?? '').trim();
  if (line === 'Expired') return 'expired';
  if (line === 'Cancelled') return 'cancelled';
  if (line.startsWith('Answered')) return 'answered';
  if (line.startsWith('Unavailable')) return 'unavailable';
  return 'other';
}

/**
 * 超时未作答时发给用户的提醒（仅框架 Expired 且未完成作答时发送）。
 * 不声称「已执行推荐项」：框架超时只返回 no_answer + 让模型自行判断，
 * 无法确认模型选择了推荐项或操作已执行。
 */
const QUESTION_EXPIRED_NOTICE_TEXT = '询问已过期，无需继续作答。';

/**
 * 登记框架终态回调：question answered / expired / cancelled 时立刻清 / 终结
 * 插件 pending，不再依赖固定 TTL 猜超时。登记抛错仅告警；SDK 静默跳过登记
 * 无法检测，由 60min TTL（框架最长等待）兜底放行。
 *
 * 若终态是 Expired 且该 pending 尚未被作答清理（cleared=true）：说明用户
 * 没提交答案，发一条提醒告知「询问已过期，无需继续作答。」；若用户已作答
 * （pending 已清）或 Cancelled（/stop 等）不发。
 */
async function registerAskUserTerminalHook(params: {
  questionId: string;
  account: ResolvedQQBotAccount;
  to: string;
  anchorMsgId?: string;
  log?: PluginLogger;
}): Promise<void> {
  const { questionId, account, to, anchorMsgId, log } = params;
  const ok = await registerQuestionTerminalDelivery({
    questionId,
    // deliveryId 不带 openid（框架 finalize 失败日志会输出 deliveryId）
    deliveryId: `qqbot:${account.accountId}:question:${questionId}`,
    finalize: async (statusLine) => {
      const status = classifyQuestionTerminalStatus(statusLine);
      const cleared = markPendingAskUserTerminal(questionId);
      log?.info?.(`[question] framework terminal id=${questionId} status=${status} cleared=${cleared}`);
      if (status !== 'expired' || !cleared) return;
      try {
        const result = await sendQuestionMessage({
          account,
          accountId: account.accountId,
          to,
          text: QUESTION_EXPIRED_NOTICE_TEXT,
          ...(anchorMsgId ? { anchorMsgId } : {}),
          log,
        });
        if (result.error) {
          log?.warn?.(`[question] expired notice send failed id=${questionId}: ${result.error}`);
        }
      } catch (err) {
        log?.warn?.(
          `[question] expired notice send threw id=${questionId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
  });
  if (!ok) {
    log?.warn?.(
      `[question] terminal hook registration failed id=${questionId}; TTL fallback remains`,
    );
  }
}

/**
 * 首轮卡片由此处发送，文本兜底仍交给 dispatch 的普通投递管线。
 *
 * **仅 c2c**：调用方（reply-delivery）只在私聊投递里进入本函数；群聊
 * 若异常收到 askUser payload，按普通 payload 走原投递路径（不建 pending、
 * 不渲染题卡）。
 */
export async function deliverAskUser(ctx: AskUserDelivery): Promise<AskUserOutcome> {
  const { ask, text, account, peerId, to, anchorMsgId, signal, stream, log } = ctx;
  const { questionId, optionValues } = ask;
  if (signal.aborted) return { kind: 'handled' };

  const single = optionValues ? parseSingleQuestionPrompt(text, optionValues) : null;
  const questions = optionValues ? null : parseMultiQuestionPrompt(text);
  if (!optionValues && !questions) {
    log?.debug(`[question] multi-question prompt unparseable questionId=${questionId}; plain text`);
    return { kind: 'plain' };
  }

  // 多题在前言发送前登记，续卡复用本轮锚点和框架挂起的 sessionKey。
  if (questions) {
    registerPendingMultiQuestion(
      account.accountId, questionId, 'c2c', peerId, questions, undefined,
      anchorMsgId, ctx.sessionKey,
    );
  }
  if (stream) {
    ctx.onStreamSend();
    await stream.closeSegment('ask_user', { signal });
  }
  // 等待前言期间也可能发生取消。
  if (signal.aborted) {
    if (questions) retirePendingMultiQuestion(questionId);
    return { kind: 'handled' };
  }

  const sendCard = (body: string, keyboard: InlineKeyboard) => sendQuestionMessage({
    account, accountId: account.accountId, to, text: body, keyboard, anchorMsgId, log,
  });
  const record = (result: SendResult) => {
    if (result.error) throw new Error(result.error);
    ctx.onCard(result);
  };

  // 单题紧贴发送登记，保证用户立即点击时可查，同时不留下取消前的记录。
  if (optionValues) {
    registerPendingSingleQuestion(account.accountId, questionId, 'c2c', peerId, undefined, anchorMsgId, ctx.sessionKey);
  }
  let index = 0;
  try {
    if (optionValues) {
      const keyboard = single
        ? buildQuestionOptionKeyboard(single, {
            questionId,
            buildActionData: (i) => `qqbot:q:${questionId}:${i}`,
            groupId: 'question', idPrefix: 'q', visitedLabel: '已回答',
          })
        : buildQuestionKeyboard(questionId, optionValues);
      record(await sendCard(single ? formatQuestionCard(single, { variant: 'single' }) : text, keyboard));
    } else if (questions) {
      const state = getPendingMultiQuestionState(questionId);
      if (!state) throw new Error('multi-question pending missing');
      record(await sendSequentialQuestionCard({ state, index: 0, account, to, log }));
    }
    // 首卡已送达 ⇒ 挂框架终态回调（answered / expired / cancelled 精确清理 pending）
    await registerAskUserTerminalHook({ questionId, account, to, anchorMsgId, log });
    stream?.markDeliveredExternally();
    log?.debug(`[question] sent ask_user questionId=${questionId} questions=${questions?.length ?? 1} scope=c2c`);
    return { kind: 'handled' };
  } catch (err) {
    log?.error(`[question] question card send failed: ${err instanceof Error ? err.message : String(err)}`);
    if (questions) {
      if (!ctx.hasSent()) retirePendingMultiQuestion(questionId);
      return { kind: 'fallback', text: renderMultiQuestionFallback(questions, index, 1) || text };
    }
    markSingleQuestionResolved(questionId);
    return {
      kind: 'fallback',
      text: single ? formatQuestionCard(single, { variant: 'single', keyboardAttached: false }) : text,
    };
  }
}

/**
 * 多题卡的**纯文本兜底正文**（issue #208）。
 *
 * 题卡发送失败后走纯文本兜底时，正文必须**重渲**成中文卡文：框架的 ask_user
 * 多题投递文本是英文原文（`Question for you:` / `Reply by number or question
 * id.`）——直接发出去，用户看到的是一段机器生成的英文题目列表。
 *
 * 与单题卡兜底同构：以 `keyboardAttached: false` 重渲（键盘没发出去，正文不得
 * 再指引用户「点下方按钮」）；c2c 顺序发题只补**未送达**的第一题（首卡发送
 * 失败即整体失败）。
 */
function renderMultiQuestionFallback(
  questions: readonly QuestionDef[],
  from: number,
  to: number,
): string {
  const start = Math.max(0, from);
  const end = Math.min(questions.length, Math.max(start, to));
  const remaining = questions.slice(start, end);
  if (remaining.length === 0) return '';
  return remaining
    .map((question, i) =>
      formatQuestionCard(question, {
        variant: 'multi',
        index: start + i,
        total: questions.length,
        keyboardAttached: false,
      }),
    )
    .join('\n\n');
}
