/**
 * ask_user payload 契约层：投递 payload 判定、按钮 callback_data 解析、
 * gateway runtime 访问。
 *
 * 职责（自 `question-helpers.ts` 迁入，逻辑逐字不变）：
 * - `isAskUserPayload` / `isNonSingleAskUserPayload`：判断 DeliverPayload
 *   是否为 ask_user（单 / 非单问题）；
 * - `parseQuestionButtonData` / `parseMultiQuestionButtonData`：解析
 *   INTERACTION_CREATE 的 button_data（既有回调契约，**不得改动**）；
 * - `parseMultiQuestionPrompt`：从多问题投递文本反解题目结构；
 * - `buildQuestionKeyboard`：单问题**解析失败时的回退键盘**（= 改造前
 *   形态：框架原文 + 旧键盘）；
 * - `getQuestionGatewayRuntime`：question gateway runtime
 *   （openclaw/plugin-sdk/question-gateway-runtime）；
 * - `registerQuestionTerminalDelivery`：向框架登记 question delivery 的
 *   `finalize` 回调（answered / expired / cancelled 终态通知，代替猜超时）。
 */

import type { InlineKeyboard, KeyboardButton } from '../types.js';
import { KEYBOARD_PERMISSION_EVERYONE } from '../types.js';
import type { QuestionDef } from './question-card.js';

// ============ Constants ============

const QUESTION_CALLBACK_PREFIX = 'qqbot:q:';
const MULTI_QUESTION_CALLBACK_PREFIX = 'qqbot:qm:';

/** questionId 格式: ask_<32位hex> */
const QUESTION_ID_PATTERN = /^ask_[a-f0-9]{32}$/;

/** gateway 协议上限：单次 ask_user 最多 3 个问题，每题最多 4 个选项 */
const MAX_MULTI_QUESTIONS = 3;
const MAX_OPTIONS_PER_QUESTION = 4;

// ============ Types ============

export interface ParsedQuestionAction {
  questionId: string;
  optionIndex: number;
}

export interface ParsedMultiQuestionAction {
  questionId: string;
  questionIndex: number;
  optionIndex: number;
}

/**
 * ask_user 一道题的结构（单题 / 多题共用）。
 *
 * 框架的多问题 payload 只有 questionId + 格式化文本（无结构化选项数据），
 * 题目结构需从文本反解；单题则由 `parseSingleQuestionPrompt`（question-card）
 * 反解（锚点是 `channelData.askUser.optionValues` 里的精确 label）。
 */
export type MultiQuestionDef = QuestionDef;

export interface QuestionChannelDeliveryRegistration {
  questionId: string;
  /** 同一 question 下的投递唯一键（用于去重与终态只通知一次） */
  deliveryId: string;
  /**
   * 框架终态回调：`Answered` / `Answered: ...`、`Expired`、`Cancelled`
   * 或 `Unavailable: request a new question.`（状态文本由框架生成）。
   */
  finalize: (statusLine: string) => void | Promise<void>;
}

export type QuestionChannelDeliveryRegistrar = (
  params: QuestionChannelDeliveryRegistration,
) => void;

export interface QuestionGatewayRuntime {
  resolveOption: (params: {
    cfg: unknown;
    questionId: string;
    optionIndex: number;
    senderId?: string;
    gatewayUrl?: string;
    clientDisplayName?: string;
  }) => Promise<{ status: string }>;
  registerChannelDelivery: QuestionChannelDeliveryRegistrar;
}

let questionRuntimePromise: Promise<QuestionGatewayRuntime> | undefined; // shared-state:exempt(lazy-cache)

let injectedDeliveryRegistrar: QuestionChannelDeliveryRegistrar | null = null; // shared-state:exempt(test-hook)

/** 测试用：注入终态回调登记替身（传 null 恢复真实框架实现） */
export function setQuestionDeliveryRegistrarForTest(
  fn: QuestionChannelDeliveryRegistrar | null,
): void {
  injectedDeliveryRegistrar = fn;
}

/**
 * question gateway runtime（openclaw/plugin-sdk/question-gateway-runtime，
 * peer 已要求 >=2026.12.22 ⇒ 该子路径恒存在）。
 */
export function getQuestionGatewayRuntime(): Promise<QuestionGatewayRuntime> {
  questionRuntimePromise ??= import('openclaw/plugin-sdk/question-gateway-runtime')
    .then((mod) => mod.questionGatewayRuntime as QuestionGatewayRuntime);
  return questionRuntimePromise;
}

/**
 * 向框架登记 question delivery 终态回调。框架在 question.request 时登记
 * 记录，answered / expired / cancelled 时调用 `finalize(statusLine)`；
 * `registerChannelDelivery` 在 delivery 已终态时会立即回调。
 *
 * ⚠️ 返回 `true` **仅代表登记调用没有抛错**，不保证真的登记成功：
 * openclaw 2026.12.22 的 `registerChannelDelivery` 返回 `void`，当运行时
 * 查不到该 question 且当前无投递上下文时会**静默跳过**（不抛错也不触发
 * finalize）。调用方必须保留 TTL 兜底，不能把 true 当成已确认。
 *
 * 任何异常都吞成 `false`（调用方告警并保留 TTL 兜底，绝不让登记失败影响
 * 题卡投递）。
 */
export async function registerQuestionTerminalDelivery(
  params: QuestionChannelDeliveryRegistration,
): Promise<boolean> {
  try {
    if (injectedDeliveryRegistrar) {
      injectedDeliveryRegistrar(params);
      return true;
    }
    const runtime = await getQuestionGatewayRuntime();
    if (typeof runtime.registerChannelDelivery !== 'function') return false;
    runtime.registerChannelDelivery(params);
    return true;
  } catch {
    return false;
  }
}

// ============ Payload Detection ============

/**
 * 判断 DeliverPayload 是否为 ask_user 单问题单选场景。
 * 要求：有 channelData.askUser.questionId，且 optionValues 长度 2-4。
 */
export function isAskUserPayload(payload: {
  channelData?: { askUser?: { questionId?: unknown; optionValues?: unknown } };
}): payload is { channelData: { askUser: { questionId: string; optionValues: string[] } } } {
  const askUser = payload.channelData?.askUser;
  if (!askUser || typeof askUser !== 'object') return false;
  const { questionId, optionValues } = askUser as { questionId?: unknown; optionValues?: unknown };
  return (
    typeof questionId === 'string' &&
    QUESTION_ID_PATTERN.test(questionId) &&
    Array.isArray(optionValues) &&
    optionValues.length >= 2 &&
    optionValues.length <= 4 &&
    optionValues.every((v: unknown) => typeof v === 'string')
  );
}

/**
 * 判断 DeliverPayload 是否为 ask_user「非单问题」场景。
 *
 * 框架只在恰好 1 个问题（且单选、非 secret、2-4 个唯一选项）时附带
 * optionValues；其余情况 payload 只有 questionId + 纯文本。多问题结构
 * 需要调用 parseMultiQuestionPrompt 从文本反解。
 */
export function isNonSingleAskUserPayload(payload: {
  channelData?: { askUser?: { questionId?: unknown; optionValues?: unknown } };
}): payload is { channelData: { askUser: { questionId: string } } } {
  const askUser = payload.channelData?.askUser;
  if (!askUser || typeof askUser !== 'object') return false;
  const { questionId, optionValues } = askUser as { questionId?: unknown; optionValues?: unknown };
  if (typeof questionId !== 'string' || !QUESTION_ID_PATTERN.test(questionId)) return false;
  // 单问题场景由 isAskUserPayload 优先认领
  return !Array.isArray(optionValues);
}

// ============ 多问题投递文本解析 ============

const NUMBERED_LINE_PATTERN = /^(\d+)\.\s+(.+)$/;

/**
 * 从 ask_user 多问题投递文本中解析题目结构。
 *
 * 文本由框架 formatAgentHarnessUserInputPrompt 生成（多问题格式）：
 * ```
 * [intro]
 * <空行>
 * 1. <header>
 * <题干>
 * 1. <label> - <description>
 * ...
 * <空行>
 * 2. <header>
 * ...
 * <空行>
 * Reply by number or question id...
 * ```
 *
 * 判别依赖生成器的两个不变量：
 * - header 行总是紧跟空行之后（每个 question 前都有空行）
 * - 选项行紧跟题干/上一选项（块内无空行）
 *
 * 解析失败返回 null（secret 警告行 / isOther 行 / 结构异常都会失败），
 * 调用方回退纯文本展示。multiSelect 题无法从文本区分，按钮单选属可接受降级。
 */
export function parseMultiQuestionPrompt(text: string): MultiQuestionDef[] | null {
  const lines = text.split(/\r?\n/);

  // 定位第一个 "1. " header（其后必须紧跟空行或行首，排除 intro 干扰）
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i]!.match(NUMBERED_LINE_PATTERN);
    if (m && Number(m[1]) === 1 && (i === 0 || !lines[i - 1]!.trim())) {
      start = i;
      break;
    }
  }
  if (start < 0) return null;

  const questions: MultiQuestionDef[] = [];
  let header: string | undefined;
  let questionText: string | undefined;
  let options: string[] = [];
  let isOther = false;
  let afterBlank = true; // start 位置的 header 已由扫描保证满足"空行在前"

  const finishQuestion = (): boolean => {
    if (header === undefined || questionText === undefined) return false;
    if (options.length < 2 || options.length > MAX_OPTIONS_PER_QUESTION) return false;
    questions.push({ header, question: questionText, options, ...(isOther ? { isOther: true } : {}) });
    header = undefined;
    questionText = undefined;
    options = [];
    isOther = false;
    return true;
  };

  for (let i = start; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) {
      afterBlank = true;
      continue;
    }
    const m = trimmed.match(NUMBERED_LINE_PATTERN);
    const num = m ? Number(m[1]) : NaN;

    if (header === undefined) {
      // 期待下一题 header：序号连续且前面是空行
      if (!m || num !== questions.length + 1 || !afterBlank) return null;
      header = m[2];
      afterBlank = false;
      continue;
    }
    if (questionText === undefined) {
      // 期待题干：编号行说明结构异常
      if (m) return null;
      questionText = trimmed;
      afterBlank = false;
      continue;
    }
    // 选项后出现 isOther 声明行（框架默认文案 "Other: reply with your own answer."）
    if (trimmed.startsWith('Other:') && options.length >= 2) {
      isOther = true;
      afterBlank = false;
      continue;
    }
    // 期待选项 / 下一题 header / 终止（引导语等尾部内容）
    if (m && num === 1 && options.length === 0 && !afterBlank) {
      options.push(m[2]);
      afterBlank = false;
      continue;
    }
    if (
      m &&
      num === options.length + 1 &&
      options.length > 0 &&
      options.length < MAX_OPTIONS_PER_QUESTION &&
      !afterBlank
    ) {
      options.push(m[2]);
      afterBlank = false;
      continue;
    }
    // 当前题尚未入列，下一题 header 的序号 = 已入列数 + 当前题 + 1
    if (m && num === questions.length + 2 && afterBlank) {
      if (!finishQuestion()) return null;
      header = m[2];
      afterBlank = false;
      continue;
    }
    // 其余内容：收尾并停止（正常情况是尾部引导语）
    if (!finishQuestion()) return null;
    break;
  }
  if (header !== undefined || questionText !== undefined || options.length > 0) {
    // 循环耗尽时仍有未收尾的题目
    if (!finishQuestion()) return null;
  }
  if (questions.length < 2 || questions.length > MAX_MULTI_QUESTIONS) return null;
  return questions;
}

// ============ 单题回退键盘 ============

/**
 * 为 ask_user 构建 inline keyboard（**单题文本反解失败时的回退形态**）。
 *
 * 与审批按钮结构完全一致：
 * - action.type=1 (回调型)
 * - permission.type=2 (所有人可点)
 * - click_limit=1 (每人一次)
 * - group_id="question" (互斥)
 *
 * button_data 格式: `qqbot:q:<questionId>:<optionIndex>`
 */
export function buildQuestionKeyboard(
  questionId: string,
  optionLabels: string[],
): InlineKeyboard {
  const buttons: KeyboardButton[] = optionLabels.map((label, index) => ({
    id: `q${index}`,
    render_data: {
      label,
      visited_label: '已回答',
      style: 1 as const,
    },
    action: {
      type: 1 as const,
      data: `${QUESTION_CALLBACK_PREFIX}${questionId}:${index}`,
      permission: { type: KEYBOARD_PERMISSION_EVERYONE },
      click_limit: 1,
    },
    group_id: 'question',
  }));

  return {
    content: {
      rows: [{ buttons }],
    },
  };
}

// ============ Button Data Parser ============

/**
 * 解析 INTERACTION_CREATE 事件中的 button_data。
 *
 * 格式: `qqbot:q:<questionId>:<optionIndex>`
 * 返回 null 表示不是 question 按钮。
 */
export function parseQuestionButtonData(buttonData: string): ParsedQuestionAction | null {
  if (!buttonData.startsWith(QUESTION_CALLBACK_PREFIX)) return null;

  const payload = buttonData.slice(QUESTION_CALLBACK_PREFIX.length);
  const sepIndex = payload.lastIndexOf(':');
  if (sepIndex <= 0) return null;

  const questionId = payload.slice(0, sepIndex);
  const indexStr = payload.slice(sepIndex + 1);

  if (!QUESTION_ID_PATTERN.test(questionId)) return null;
  if (!indexStr) return null; // 防止 'qqbot:q:ask_xxx:' 被解析为 index 0

  const optionIndex = Number(indexStr);
  if (!Number.isInteger(optionIndex) || optionIndex < 0 || optionIndex > 3) return null;

  return { questionId, optionIndex };
}

/**
 * 解析多问题按钮的 button_data。
 *
 * 格式: `qqbot:qm:<questionId>:<questionIndex>:<optionIndex>`
 * 返回 null 表示不是多问题按钮。
 */
export function parseMultiQuestionButtonData(buttonData: string): ParsedMultiQuestionAction | null {
  if (!buttonData.startsWith(MULTI_QUESTION_CALLBACK_PREFIX)) return null;

  const payload = buttonData.slice(MULTI_QUESTION_CALLBACK_PREFIX.length);
  const parts = payload.split(':');
  if (parts.length !== 3) return null;

  const [questionId, questionIndexStr, optionIndexStr] = parts;
  if (!QUESTION_ID_PATTERN.test(questionId)) return null;
  if (!questionIndexStr || !optionIndexStr) return null;

  const questionIndex = Number(questionIndexStr);
  const optionIndex = Number(optionIndexStr);
  if (!Number.isInteger(questionIndex) || questionIndex < 0 || questionIndex >= MAX_MULTI_QUESTIONS) {
    return null;
  }
  if (!Number.isInteger(optionIndex) || optionIndex < 0 || optionIndex >= MAX_OPTIONS_PER_QUESTION) {
    return null;
  }

  return { questionId, questionIndex, optionIndex };
}
