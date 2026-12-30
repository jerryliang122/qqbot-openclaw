/**
 * ask_user 文本作答拦截 planner（仅 c2c，从入站防抖路径迁出）。
 *
 * ── 职责 ─────────────────────────────────────────────────────────
 * 多题 pending 武装期间，用户**直接回复的文本**被消费为答案，**不转发
 * 框架**（仓库主人拍板的红线再界定：窗口内文本即作答意图——框架侧对
 * 单条 partial 答案只会拒收重问，转发没有意义）；单题 pending（带
 * sessionKey）则经框架官方认领通道直提。
 *
 * 对外只有一个入口 `planQuestionTextCapture`（多题优先 `??` 单题，
 * `??` 短路 ⇒ 单题 planner 不会在多题在场时被调用，语义等价）。
 *
 * ── 多题拦截（planSequentialTextCapture）───────────────────────
 * **三种文本形态**（判据只看形态，不猜内容语义）：
 *
 * | 形态 | 判据 | 动作 |
 * |---|---|---|
 * | **整单** | 行数 = 题数、题号 1..N 顺序、每行 `N: 值` | 用文本里的值**覆盖全部答案**；全部答齐 ⇒ 组合 + 提交；未答齐 ⇒ 更新答案 + 续发当前题卡 |
 * | **形态错误** | 含「题号:」行但不满足整单形态 | 回执「格式不对」+ **保持 pending 武装**；不改答案、不提交 |
 * | **本题答案** | 不含题号行（单行或多行，多行压平成一行） | 记为**当前题**答案；末题 ⇒ 组合 + 提交，否则续发下一题卡 |
 *
 * ── 单题拦截（planSingleQuestionTextCapture）───────────────────
 * `claimPendingAgentQuestionAnswer({ sessionKey, text })`——确定性直提。
 * 插件只**搬运**用户真实文本（**原样**，不压平不改写——单题框架侧整条
 * 文本即答案），不合成入站消息、不代替用户作答。
 *
 * 结果语义：
 * - `submitted` ⇒ 清 pending，**不发任何回执**（助手会自己续跑说话）；
 * - `invalid` ⇒ 回执「答案没被接受」+ **保持 pending 武装**，不转发框架；
 * - 提交进行中（in-flight 锁）⇒ **消费掉** + 回执「请稍候」，**绝不转发
 *   框架**（转发了会排进挂起 run 的 followup 队列，重新制造死锁）；
 * - `already-resolved` / `error` / `unsupported` ⇒ **不吞消息**：回落原
 *   路径转发框架；认领**超时**除外——结果未知 ⇒ 不转发、释放锁、保持
 *   pending 武装、回执请重试（防同一答案被处理两次）。
 *
 * ── 时序红线 ─────────────────────────────────────────────────────
 * **同步规划、异步执行**：决策 + 状态推进（含 in-flight 锁——必须在任何
 * await 之前取）完全同步，planner 内**不得含 await**；出站 / 提交 / 回落
 * 封装成 thunk 交给调用方 await——`enqueueC2CInboundMessage` 的「防抖器
 * 同步注册」时序不能被任何 await 打断（守卫：
 * `tests/c2c-arrival-order.test.ts` 源码级断言）。
 */

import type { MiddlewareContext, QQBotInboundMessage } from '@tencent-connect/qqbot-nodejs';
import type { PluginRuntime } from 'openclaw/plugin-sdk';
import type { ResolvedQQBotAccount } from '../types.js';
import type { PluginLogger } from '../utils/plugin-logger.js';
import { sessionKeyDigest } from '../utils/redaction.js';
import {
  evaluateInboundCommandIntake,
  type CommandIntakeDecision,
  type CommandScope,
} from './command-intake.js';
import {
  findMultiQuestionEntryByConversation,
  findPendingMultiQuestionByConversation,
  findPendingSingleQuestionByConversation,
  getPendingMultiQuestionState,
  getPendingSingleQuestionState,
  isPendingAskUserSessionOwner,
  markSingleQuestionResolved,
  markSingleQuestionSubmitFailed,
  markSingleQuestionSubmitting,
} from './question-pending.js';
import {
  applyFullKeyedAnswer,
  buildSequentialFullAnswerDraft,
  containsKeyedAnswerLine,
  matchFullKeyedAnswer,
  recordSequentialTextAnswer,
} from './question-sequential.js';
import { sendSequentialQuestionCard, submitSequentialAnswers } from './question-flow.js';
import { submitQuestionAnswerText } from './question-submit.js';
import { sendText } from '../outbound/outbound-service.js';
import { dispatchToOpenClaw } from '../dispatch/index.js';
import { runWithRequestContext } from '../request-context.js';

interface TextCaptureParams {
  ctx: MiddlewareContext;
  msg: QQBotInboundMessage;
  account: ResolvedQQBotAccount;
  /** 单题直提的回落转发需要（必填——调用方必须传真实 runtime） */
  runtime: PluginRuntime;
  log?: PluginLogger;
}

interface TextCapturePlan {
  capture: () => Promise<void>;
  decision: CommandIntakeDecision;
}

/**
 * ask_user 文本作答拦截的统一入口：多题拦截层优先，单题直提次之。
 * 返回 null = 不接管（调用方走原路径）。
 */
export function planQuestionTextCapture(params: TextCaptureParams): TextCapturePlan | null {
  return planSequentialTextCapture(params) ?? planSingleQuestionTextCapture(params);
}

// ============ 多题拦截（顺序发题）============

function planSequentialTextCapture(params: TextCaptureParams): TextCapturePlan | null {
  const { ctx, msg, account } = params;
  const scope: CommandScope = {
    chatType: 'direct',
    accountId: account.accountId,
    senderId: String((ctx.message as { senderId?: unknown } | undefined)?.senderId ?? ''),
  };
  // 捕获成功 ⇒ 这条文本是**交互答案**，来源必须记为 `interaction-answer`：
  // 答案里的 "stop" / "/xxx" 不是用户在下令（B 依赖这一点排除答案）。
  const decision = evaluateInboundCommandIntake({
    ctx,
    msg,
    scope,
    source: 'interaction-answer',
  });
  const capture = planSequentialTextCaptureThunk(params);
  return capture ? { capture, decision } : null;
}

/** ask_user 顺序题的文本捕获计划（内部实现，返回实际动作 thunk）。 */
function planSequentialTextCaptureThunk(params: {
  ctx: MiddlewareContext;
  msg: QQBotInboundMessage;
  account: ResolvedQQBotAccount;
  log?: PluginLogger;
}): (() => Promise<void>) | null {
  const { ctx, msg, account, log } = params;
  const text = String(msg.content ?? '').trim();
  if (!text) return null; // 纯附件：不做答案（已知边界：图片走框架 image-steer 取消问题）
  // 文本命令：逃生通道，照旧放行（判定走统一契约——「 /new 」这类带前导
  // 空白的命令同样是命令，不能被当成 ask_user 的答案消费掉）。
  if (
    evaluateInboundCommandIntake({
      ctx,
      msg,
      source: 'current-text',
      scope: {
        chatType: 'direct',
        accountId: account.accountId,
        senderId: String((ctx.message as { senderId?: unknown } | undefined)?.senderId ?? ''),
      },
    }).candidate
  ) return null;

  // 带附件的消息**不捕获为答案**（2026-11-11 评审修复）：捕获会让整条
  // 消息（含附件）不进框架 ⇒ 用户的图片/文件凭空消失。附件的价值高于
  // 「把它当答案」——让整条消息照旧走框架（框架侧的 image-steer 会取消
  // 本次问卷，符合既有语义）。
  const attachments = (msg as { attachments?: unknown[] }).attachments;
  if (Array.isArray(attachments) && attachments.length > 0) return null;

  const pending = findMultiQuestionEntryByConversation(
    account.accountId,
    'c2c',
    msg.replyTarget.targetId,
  );
  if (!pending) return null;

  const dlog = log?.child('inbound-debounce');
  const to = `qqbot:c2c:${msg.replyTarget.targetId}`;
  const replyToId = String(msg.messageId ?? '');
  const bestEffortText = async (body: string): Promise<void> => {
    try {
      await sendText({ to, text: body, account, ...(replyToId ? { replyToId } : {}) });
    } catch {
      // 尽力而为的通知：失败不阻断消费语义
    }
  };

  const stateBefore = getPendingMultiQuestionState(pending.questionId);
  if (!stateBefore) return null; // 竞态：pending 刚失效 → 走原路径

  // ── 提交进行中（submitting）──
  // 这一单正在提交（框架认领 await 未返回）⇒
  // - **不能当答案收**：这一单的答案已经定稿，用户的补充会覆盖它；
  // - **更不能放行回框架**：框架侧挂起记录还在，会拿这条文本去认领 ⇒
  //   partial 拒收 + 重问循环（正是本机制要消灭的场景）。
  // ⇒ 消费掉 + 回执「正在提交，请稍候」（用户稍后重发即可）。
  //
  // 窗口不是毫秒级：认领挂死时长达 20s（`question-submit.ts` 的超时），
  // 而那正是用户最可能发「怎么没反应？」的时候 ⇒ 必须拦住。
  if (pending.submitting) {
    return async () => {
      await bestEffortText('正在提交答案，请稍候——提交完成后可以再发一次。');
      dlog?.info(
        `[question] text consumed while resolving id=${pending.questionId} msgId=${msg.messageId}`,
      );
    };
  }

  const questions = stateBefore.questions;

  // ── 形态 1：整单 ──
  const full = matchFullKeyedAnswer(questions, text);
  if (full) {
    // 空值 = 该题未答（框架的 keyed 正则要求值至少一个字符，空值行会被
    // 行序兜底捡成字面量 `"N:"` 静默收下——必须插件先拦下）
    const empty = [...full.values()].some((value) => value.trim().length === 0);
    if (empty) {
      return async () => {
        await bestEffortText(
          '每道题都要填上答案——请把空的冒号后补上答案后**整段**发送。',
        );
        dlog?.info(`[question] full-keyed text has empty value (rejected) msgId=${msg.messageId}`);
      };
    }
    // 覆盖全部答案（任一题空/非法 ⇒ applyFullKeyedAnswer 拒绝 ⇒ 保持武装）
    if (!applyFullKeyedAnswer(pending.questionId, full)) {
      return async () => {
        await bestEffortText('这组答案没能解析成功，请每行一题重发一次。');
        dlog?.info(`[question] full-keyed text rejected by state msgId=${msg.messageId}`);
      };
    }
    const state = getPendingMultiQuestionState(pending.questionId);
    if (!state) return null; // 竞态
    dlog?.info(
      `[question] full-keyed answer captured id=${pending.questionId} msgId=${msg.messageId}`,
    );
    if (state.answers.size < state.questions.length) {
      // 理论不可达（整单形态要求行数 = 题数 ⇒ 每题都有值 ⇒ 全部答齐）；
      // 保留作防御：万一判定口径放宽，这里不会静默提交一份缺题的答案
      // （框架会整单拒绝，白白让用户多点一次）。
      return async () => {
        const sent = await sendSequentialQuestionCard({
          state,
          index: state.cursor,
          account,
          to,
          log,
        });
        if (sent.error) {
          await bestEffortText('题目卡片发送失败，请稍后重新点选或直接回复答案。');
        }
      };
    }
    // 全部答齐 ⇒ 组合 + 提交
    return async () => {
      await submitSequentialAnswers({ state, account, to, log });
    };
  }

  // ── 形态 2：形态错误（含题号行但不合整单）──
  if (containsKeyedAnswerLine(text)) {
    return async () => {
      await bestEffortText(
        `格式不对——请每行一题、题号 ${questions.length} 道题按 1..${questions.length} 顺序写（例如「1: 3」），整段发送。`,
      );
      dlog?.info(`[question] malformed keyed text consumed with guidance msgId=${msg.messageId}`);
    };
  }

  // ── 形态 3：本题答案（不含题号行）──
  const result = recordSequentialTextAnswer(pending.questionId, text);
  if (result.status === 'unknown') return null; // 竞态：走原路径
  if (result.status === 'terminal') {
    return async () => {
      await bestEffortText('该问题已提交或已过期');
    };
  }
  if (result.status === 'resolving') {
    // 防御：上面已按 `pending.submitting` 拦过一次，这里是并发兜底
    // （提交窗口内这一单不再收答案）。
    return async () => {
      await bestEffortText('正在提交答案，请稍候——提交完成后可以再发一次。');
      dlog?.info(
        `[question] text consumed while resolving (late) id=${pending.questionId} msgId=${msg.messageId}`,
      );
    };
  }
  dlog?.info(
    `[question] text answer captured id=${pending.questionId}`
    + ` q=${stateBefore.cursor + 1}/${stateBefore.questions.length} msgId=${msg.messageId}`,
  );

  const state = getPendingMultiQuestionState(pending.questionId);
  if (!state) return null;

  if (result.status === 'complete') {
    // 末题收齐 ⇒ 组合 + 提交（不再发确认卡）
    return async () => {
      await submitSequentialAnswers({ state, account, to, log });
    };
  }

  // status === 'ok'：续发下一题卡（失败按 F1 口径回执手打草稿）
  return async () => {
    // 发卡前复查：期间可能已被并发的那条入站提交掉了 ⇒ 续卡会变成
    // 「已作废的卡片」（按钮点不动）⇒ 不发。
    const armed = findPendingMultiQuestionByConversation(account.accountId, 'c2c', msg.replyTarget.targetId);
    if (!armed || armed.questionId !== pending.questionId) {
      dlog?.info(`[question] sequential card skipped (no longer armed) id=${pending.questionId}`);
      return;
    }
    const sent = await sendSequentialQuestionCard({
      state,
      index: result.nextIndex,
      account,
      to,
      log,
    });
    if (sent.error) {
      const draft = buildSequentialFullAnswerDraft(state.answers, state.questions.length);
      await bestEffortText(
        `下一题发送失败——请直接回复下面这段提交（空白处补上答案）：\n\n${draft}`,
      );
    }
  };
}

// ============ 单题拦截（直提）============

function planSingleQuestionTextCapture(params: TextCaptureParams): TextCapturePlan | null {
  const { ctx, msg, account } = params;
  const scope: CommandScope = {
    chatType: 'direct',
    accountId: account.accountId,
    senderId: String((ctx.message as { senderId?: unknown } | undefined)?.senderId ?? ''),
  };
  // 捕获成功 ⇒ 这条文本是**交互答案**，来源 `interaction-answer`
  //（与多题拦截层同款口径：答案里的 "stop" / "/xxx" 不是用户在下令）。
  const decision = evaluateInboundCommandIntake({
    ctx,
    msg,
    scope,
    source: 'interaction-answer',
  });
  const capture = planSingleQuestionTextCaptureThunk(params);
  return capture ? { capture, decision } : null;
}

/** 单题文本直提计划（内部实现，返回实际动作 thunk）。 */
function planSingleQuestionTextCaptureThunk(params: {
  ctx: MiddlewareContext;
  msg: QQBotInboundMessage;
  account: ResolvedQQBotAccount;
  runtime: PluginRuntime;
  log?: PluginLogger;
}): (() => Promise<void>) | null {
  const { ctx, msg, account, runtime, log } = params;
  // 判空用 trim；**提交值用 raw**——原样搬运（含首尾空白），不 trim 不改写
  //（PR #285 评审 4：trim 会丢首尾空白，框架单题整条文本即答案）。
  const raw = String(msg.content ?? '');
  if (!raw.trim()) return null;

  // 带附件的消息不捕获（既有语义）：附件价值高于「把它当答案」，
  // 整条消息照旧放行（防抖旁路 → 转发框架）。
  const attachments = (msg as { attachments?: unknown[] }).attachments;
  if (Array.isArray(attachments) && attachments.length > 0) return null;

  // 斜杠命令 = 逃生通道，照旧放行（判定走统一契约）。
  if (
    evaluateInboundCommandIntake({
      ctx,
      msg,
      source: 'current-text',
      scope: {
        chatType: 'direct',
        accountId: account.accountId,
        senderId: String((ctx.message as { senderId?: unknown } | undefined)?.senderId ?? ''),
      },
    }).candidate
  ) return null;

  // 防御性互斥：统一 conversation 索引下一会话只有一单 pending；若同会话
  // 实际挂的是多题（多题拦截层已优先处理），单题捕获不介入。
  if (
    findMultiQuestionEntryByConversation(account.accountId, 'c2c', msg.replyTarget.targetId)
  ) return null;

  const pending = findPendingSingleQuestionByConversation(account.accountId, 'c2c', msg.replyTarget.targetId);
  // 无 pending / 无 sessionKey ⇒ 不接管（直提查表键缺失，走原路径）。
  if (!pending || !pending.sessionKey) return null;

  const state = getPendingSingleQuestionState(pending.questionId);
  if (!state) return null; // 竞态：pending 刚失效 → 走原路径

  const dlog = log?.child('inbound-debounce');
  const to = `qqbot:c2c:${msg.replyTarget.targetId}`;
  const replyToId = String(msg.messageId ?? '');
  const bestEffortText = async (body: string): Promise<void> => {
    try {
      await sendText({ to, text: body, account, ...(replyToId ? { replyToId } : {}) });
    } catch {
      // 尽力而为的通知：失败不阻断消费语义
    }
  };
  const keyRef = sessionKeyDigest(pending.sessionKey);

  // ── 提交进行中（in-flight 锁已被人持有）──
  // **必须先于归属判定**：in-flight 期间一律消费掉 + 回执「请稍候」，
  // 绝不转发框架（挂起记录仍在 ⇒ 转发会排队进挂起 run 的 followup 队列）。
  // 窗口可达 20s（认领超时）。
  if (state.submitting) {
    return async () => {
      await bestEffortText('正在提交答案，请稍候——提交完成后可以再发一次。');
      dlog?.info(
        `[question] single text answer consumed while submitting id=${pending.questionId} msgId=${msg.messageId}`,
      );
    };
  }

  // ── 会话归属校验（评审 1a）──
  // 对齐框架不变量「一个 sessionKey 同时只挂一道题」：同 session 已登记
  // 新题时，本条陈旧 pending 必须让位——索引不指向自己 ⇒ 不接管
  // （直提会按 sessionKey 查表命中别人的题）。
  if (!isPendingAskUserSessionOwner(pending.sessionKey, pending.questionId)) return null;

  // in-flight 锁必须在 **await 之前**取（本函数同步段内，安全）。
  if (!markSingleQuestionSubmitting(pending.questionId)) {
    return null; // 竞态兜底：锁被并发取走 / 刚过期 → 走原路径
  }

  // 提交文本 = 用户真实输入**原样**（含首尾空白，不 trim、不压平、不改写
  // ——单题框架侧整条文本即答案；多题才压平）。
  const text = raw;
  //
  // 回落转发（不吞消息）：pending 交给 dispatch 起点既有逻辑清。
  const fallbackDispatch = () =>
    runWithRequestContext(
      {
        accountId: account.accountId,
        appId: account.appId,
        messageId: msg.messageId,
        openId: msg.senderId,
        target: to,
      },
      () => dispatchToOpenClaw(ctx, msg, account, runtime, log),
    );

  return async () => {
    let result;
    try {
      dlog?.info(
        `[question] single text answer submitting id=${pending.questionId}`
          + ` session=${keyRef} chars=${text.length} msgId=${msg.messageId}`,
      );
      result = await submitQuestionAnswerText({
        sessionKey: pending.sessionKey,
        text,
        log,
      });
    } catch (err) {
      // 提交窗口内的**意外抛错**（提交器自身已捕获认领异常，理论上不
      // reject）：**必须**先释放锁再回落转发——否则锁会挂到 TTL（该会话
      // 后续文本一直被「正在提交」吞掉）且这条消息也被吞。
      markSingleQuestionSubmitFailed(pending.questionId);
      await fallbackDispatch();
      dlog?.warn(
        `[question] single text answer unexpected failure id=${pending.questionId}`
          + ` session=${keyRef}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }

    if (result.status === 'submitted') {
      // 助手续跑后会自己回话 ⇒ 不发任何回执（先清 pending、后日志）
      markSingleQuestionResolved(pending.questionId);
      dlog?.info(
        `[question] single text answer submitted id=${pending.questionId} session=${keyRef} msgId=${msg.messageId}`,
      );
      return;
    }

    if (result.status === 'invalid') {
      // 框架拒收 ⇒ 释放锁、pending 保持武装（可重答、按钮仍可用）；
      // 不转发框架（答案语义已被否决，转发只会制造重问循环）。
      markSingleQuestionSubmitFailed(pending.questionId);
      await bestEffortText('答案没被接受，请按题目要求重新作答');
      dlog?.warn(
        `[question] single text answer rejected id=${pending.questionId} session=${keyRef}: ${result.reason}`,
      );
      return;
    }

    // ── 认领**超时 = 结果未知**（评审 2）──
    // `withTimeout` 只结束本地等待，底层 claim 仍可能成功。此时回落转发
    // = 同一答案可能被处理两次（直提成功 + 入站再处理一遍）⇒ 不转发：
    // 释放锁、保持 pending 武装，回执请用户重试。
    const timeout = result.status === 'error'
      && (result.error as { timeout?: boolean } | undefined)?.timeout === true;
    if (timeout) {
      markSingleQuestionSubmitFailed(pending.questionId);
      await bestEffortText('答案提交超时，未确认是否送达——请稍后重试一次');
      dlog?.warn(
        `[question] single text answer timed out (unconfirmed) id=${pending.questionId} session=${keyRef} msgId=${msg.messageId}`,
      );
      return;
    }

    // already-resolved / error / unsupported ⇒ **不吞消息**。
    markSingleQuestionSubmitFailed(pending.questionId);
    await fallbackDispatch();
    dlog?.warn(
      `[question] single text answer fallback to dispatch id=${pending.questionId}`
        + ` session=${keyRef} status=${result.status}`,
    );
  };
}
