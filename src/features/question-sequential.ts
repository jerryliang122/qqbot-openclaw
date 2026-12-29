/**
 * 多题 ask_user 顺序发题状态机与纯函数（仅 c2c）。
 *
 * 职责（自 `question-helpers.ts` 迁入，逻辑逐字不变）：
 * - `recordSequentialAnswer` / `recordSequentialTextAnswer`：点选 / 文本
 *   作答的状态推进（cursor 前进 / 末题收齐）；
 * - `matchFullKeyedAnswer` / `containsKeyedAnswerLine` / `applyFullKeyedAnswer`：
 *   整单 keyed 文本的形态判定与答案覆盖；
 * - `buildSequentialAnswerPrefix` / `buildSequentialFullAnswerText` /
 *   `buildSequentialFullAnswerDraft`：提交文本与手打草稿的组合；
 * - `formatMultiQuestionAnswerDisplay`：答案的人话版展示。
 *
 * 状态一律从 `question-pending.ts` 的统一 store 读取 / 更新
 * （`getLiveMultiQuestionEntry`），**不复制状态**。
 */

import { getLiveMultiQuestionEntry, type MultiQuestionAnswer, type MultiQuestionDef } from './question-pending.js';
import { splitOptionLabel, stripRecommendedSuffix } from './question-card.js';

// ============ keyed 答案形态判定（整单提交）============

/**
 * keyed 答案行：`<题号>: <值>`（ASCII 冒号——插件卡片/模板只产这种形态）。
 *
 * **值可空**：整单形态判定只看「行数 + 题号顺序 + 有题号行」，值是否为空
 * 交给提交前的自检（框架 `validateAnswers` 要求每题非空，空值会被拒收
 * 并重问——与其让框架拒收，不如插件先拦下并回执格式错误）。
 */
const KEYED_ANSWER_LINE = /^\s*(\d+)\s*:\s*(.*)$/;

/**
 * 整单解析用的宽松行式：**与框架的 keyed 正则同款分隔符**
 * （框架 `parseKeyedAnswers`：`^\s*([^:=-]+?)\s*[:=-]\s*(.+?)\s*$` ⇒ 冒号 /
 * 等号 / 短横都算分隔符）。
 *
 * 只用于**整单**判定（要求每行都匹配 + 行数 = 题数）⇒ 单行自由文本里的
 * "3 - 5"、"a=b" 不会误伤（它们凑不满整单 ⇒ 落到「本题答案」形态）。
 */
const KEYED_ANSWER_LINE_LOOSE = /^\s*(\d+)\s*[:=-]\s*(.*)$/;

/**
 * 文本里是否含「题号: 值」形态的行。
 *
 * 用于区分两种意图：
 * - 含题号行但**不是**整单形态 ⇒ **形态错误**（行数/题号不对）⇒ 回执格式
 *   错误、保持 pending 武装；
 * - 完全不含题号行 ⇒ **本题答案**（用户为当前题写的自由文本）。
 *
 * 只认题号 + ASCII 冒号：全角冒号「：」框架解析不了（落 fallbackLines
 * 按行兜底，多题时必被 `validateAnswers` 拒收），不当作 keyed 行。
 */
export function containsKeyedAnswerLine(text: string): boolean {
  return String(text ?? '')
    .split(/\r?\n/)
    .some((line) => KEYED_ANSWER_LINE.test(line.trim()));
}

/**
 * 把文本解析成**整单** keyed 答案（题号 → 值）。
 *
 * 判据（与框架认领口径对齐）：
 * - 非空行数 = 题数；
 * - 每行匹配 `^\s*(\d+)\s*:\s*(.*)$`；
 * - 题号必须是 1..N **顺序**（框架 `fallbackLines` 按行配位的前提）。
 *
 * 值可为空串（用户用「📝 填写模板」预填后没填完）——调用方负责补答或
 * 回执格式错误，**不要**把空值直接提交（框架会拒收重问）。
 *
 * 不满足整单形态 ⇒ 返回 null（调用方再按「含题号行」判形态错误）。
 */
export function matchFullKeyedAnswer(
  questions: MultiQuestionDef[],
  text: string,
): Map<number, string> | null {
  const lines = String(text ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length !== questions.length) return null;
  const answers = new Map<number, string>();
  for (let index = 0; index < lines.length; index++) {
    const match = KEYED_ANSWER_LINE_LOOSE.exec(lines[index]!);
    if (!match) return null;
    if (Number(match[1]) !== index + 1) return null;
    answers.set(index, match[2]!.trim());
  }
  return answers;
}

// ============ 顺序发题状态机 ============

export type SequentialAnswerResult =
  | { status: 'ok'; nextIndex: number }
  | { status: 'unknown' }
  | { status: 'terminal' }
  /** 提交进行中（submitting）⇒ 这一单正在提交，不再收答案 */
  | { status: 'resolving' };

/**
 * 顺序发题：记录一次作答，返回**下一张要发的卡**的题号。
 *
 * ── 状态机 ─────────────────────────────────────────────────────────
 * - 正常作答（点在当前卡上）⇒ 记答案 ⇒ 前进一题；
 * - 点了更早那张卡的选项（改前面已答的题）⇒ 记答案 ⇒ 重发当前卡
 *   （刷新最后一题的全量提交文本）。
 *
 * ⚠️ 框架要求**整单齐备**才 resolve（`validateAnswers`，见 issue #93
 * 根因 2），所以这里只收集、**不提交**——提交由调用方组合整单文本后
 * 走框架官方认领通道。
 *
 * ⚠️ 本形态**没有**「回改态」：卡上不再挂「✏️ 改一改」按钮——想改前面的
 * 题，在最后一题点「✍️ 其他」，输入框会带上全部已答内容，用户改哪一行
 * 都行（见 issue #93 与 PR #96 评审结论）。
 */
export function recordSequentialAnswer(
  questionId: string,
  questionIndex: number,
  optionIndex: number,
): SequentialAnswerResult {
  const entry = getLiveMultiQuestionEntry(questionId);
  if (!entry) return { status: 'unknown' };
  if (entry.terminal) return { status: 'terminal' };
  // 提交进行中 ⇒ **不记答案**（会覆盖正在提交的那份答案）、不回退 cursor。
  // 此前无此判定 ⇒ 提交窗口内的点选被静默吞掉（用户看不到任何回执），
  // 且答案表被改写（提交失败重试时用的是被改过的答案）。
  if (entry.submitting) return { status: 'resolving' };

  const question = entry.questions[questionIndex];
  if (!question) return { status: 'unknown' };
  if (typeof question.options[optionIndex] !== 'string') return { status: 'unknown' };

  entry.answers.set(questionIndex, { optionIndex });

  const total = entry.questions.length;
  let nextIndex: number;
  if (questionIndex === entry.cursor) {
    nextIndex = entry.cursor + 1;
  } else {
    // 点了更早那张卡的选项（改前面已答的题）⇒ 重发当前卡刷新全量文本
    nextIndex = entry.cursor;
  }
  if (nextIndex >= total) nextIndex = total - 1;
  if (nextIndex < 0) nextIndex = 0;
  entry.cursor = nextIndex;
  return { status: 'ok', nextIndex };
}

export type SequentialTextAnswerResult =
  | { status: 'ok'; nextIndex: number }
  /** 末题收齐（全部答案齐备）⇒ 调用方负责组合 + 提交 */
  | { status: 'complete' }
  | { status: 'unknown' }
  | { status: 'terminal' }
  /** 提交进行中（submitting）⇒ 这一单正在提交，不再收答案 */
  | { status: 'resolving' };

/**
 * 顺序发题（文本作答）：把用户**直接回复的一条文本消息**记为**当前题**
 * （cursor 指向的那张卡）的答案。
 *
 * - 多行压平为单行（`\n` → 空格）：整单文本是「一行一题」格式，多行
 *   自由文本会把行数打乱、框架认领必失败；
 * - 中间题 ⇒ cursor 前进，返回 `{status:'ok', nextIndex}`（调用方续发
 *   下一题卡）；
 * - 末题 ⇒ 全部收齐，返回 `{status:'complete'}`（调用方组合整单文本并
 *   交给框架官方认领通道提交）；**pending 不在此置终态**——终态由提交
 *   结果决定（成功 ⇒ 终态；失败 ⇒ 保持武装，用户可重试）；
 * - 文本作答永远作用于**当前题**：想改更早的题，点那张卡的选项按钮
 *   （既有语义）。
 *
 * 框架侧合法性：ask_user 归一化对每题强制 `isOther: true` ⇒ 自由文本
 * 值（`k: <text>`）必可被认领，无需按题开关。
 */
export function recordSequentialTextAnswer(
  questionId: string,
  rawText: string,
): SequentialTextAnswerResult {
  const flattened = String(rawText ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join(' ');
  if (!flattened) return { status: 'unknown' };

  const entry = getLiveMultiQuestionEntry(questionId);
  if (!entry) return { status: 'unknown' };
  if (entry.terminal) return { status: 'terminal' };
  // 提交进行中 ⇒ 不记答案（会覆盖正在提交的那份答案）
  if (entry.submitting) return { status: 'resolving' };

  const total = entry.questions.length;
  const cursor = Math.min(Math.max(entry.cursor, 0), total - 1);
  entry.answers.set(cursor, { text: flattened });

  if (cursor >= total - 1) {
    // 末题收齐：不置终态（等提交器认领），由调用方组合整单文本后提交
    return { status: 'complete' };
  }
  entry.cursor = cursor + 1;
  return { status: 'ok', nextIndex: cursor + 1 };
}

/**
 * 把**整单 keyed 文本**解析出的值覆盖进 pending 的答案表（「改一改」路径）。
 *
 * 值的形态归一与框架一致（`normalizeAgentHarnessUserInputOption`）：
 * - 纯数字且落在选项范围内 ⇒ 选项序号（1-based）；
 * - 其余（含越界数字）⇒ 自由文本。
 *
 * ⚠️ **空值不算作答**：框架的 `validateAnswers` 要求每题非空，且框架的
 * keyed 解析正则要求值至少一个字符——空值行会被行序兜底捡成字面量
 * `"N:"` 并**静默当成答案收下**（实测）。这里显式把空值当作「未答」，
 * 由调用方回执格式错误、要求补全。
 *
 * @returns 是否覆盖成功（pending 不存在 / 已终态 ⇒ false）
 */
export function applyFullKeyedAnswer(
  questionId: string,
  values: ReadonlyMap<number, string>,
): boolean {
  const entry = getLiveMultiQuestionEntry(questionId);
  if (!entry || entry.terminal || entry.submitting) return false;
  for (const [index, value] of values) {
    const question = entry.questions[index];
    if (!question) return false;
    const trimmed = value.trim();
    if (!trimmed) return false; // 空值 = 未答 ⇒ 拒绝覆盖（避免静默收下 `"N:"`）
    entry.answers.set(index, toMultiQuestionAnswer(question, trimmed));
  }
  return true;
}

/**
 * 把文本值归一成答案（选项序号 or 自由文本）。
 *
 * 与框架 `normalizeAgentHarnessUserInputOption` 同口径：纯数字且在选项
 * 范围内 ⇒ 选项序号；其余 ⇒ 自由文本。
 */
function toMultiQuestionAnswer(question: MultiQuestionDef, value: string): MultiQuestionAnswer {
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    const optionIndex = Number(trimmed) - 1;
    if (optionIndex >= 0 && optionIndex < question.options.length) {
      return { optionIndex };
    }
  }
  return { text: trimmed };
}

// ============ 提交文本 / 草稿组合 ============

/**
 * 构造最后一题卡的**提交前缀**：前 N-1 题的 keyed 答案文本
 * （`"1: 3\n2: 1"`）。
 *
 * 纯数字 = 选项序号（1-based，框架 `normalizeAgentHarnessUserInputOption`
 * 按 `Number(trimmed)-1` 反查）；非数字 = 自由文本（ask_user 恒有
 * `isOther`，故自由文本原样保留）。
 */
export function buildSequentialAnswerPrefix(
  answers: ReadonlyMap<number, MultiQuestionAnswer>,
  total: number,
): string {
  const lines: string[] = [];
  for (let i = 0; i < total - 1; i++) {
    const answer = answers.get(i);
    if (!answer) continue;
    lines.push(`${i + 1}: ${'optionIndex' in answer ? answer.optionIndex + 1 : answer.text}`);
  }
  return lines.join('\n');
}

/**
 * 顺序发题的**整单答案文本**（每题一行「题号: 答案」，**每题必有值**）。
 *
 * 与 `buildSequentialFullAnswerDraft` 的区别：草稿版未答**留空**（给用户
 * 手打补全用），本版**缺答即 null**——提交路径绝不能带空值（框架的
 * `validateAnswers` 要求每题非空；空值行还会被框架的行序兜底捡成字面量
 * `"N:"` 静默收下）。
 *
 * @returns 整单文本；任一题缺答 ⇒ null（调用方不得提交）
 */
export function buildSequentialFullAnswerText(
  answers: ReadonlyMap<number, MultiQuestionAnswer>,
  total: number,
): string | null {
  if (total <= 0) return null;
  const lines: string[] = [];
  for (let i = 0; i < total; i++) {
    const answer = answers.get(i);
    if (!answer) return null;
    const value = 'optionIndex' in answer ? String(answer.optionIndex + 1) : answer.text.trim();
    if (!value) return null;
    lines.push(`${i + 1}: ${value}`);
  }
  return lines.join('\n');
}

/**
 * 顺序发题失败兜底的**全量**手打草稿：每题一行「题号: 答案」，已答填值
 * （选项序号 1-based / 自由文本），未答**留空**。
 *
 * 用于续卡发送失败的回执（评审 F1）：中间题卡正文不含 keyed 手打格式，
 * 用户没有自救入口——回执直接给出可补全的草稿。未答行**留空**与
 * `buildSequentialAnswerPrefix` 的末题占位同口径：空值会被框架
 * `validateAnswers` 拒绝并重问，原样发送不会静默收单。
 */
export function buildSequentialFullAnswerDraft(
  answers: ReadonlyMap<number, MultiQuestionAnswer>,
  total: number,
): string {
  const lines: string[] = [];
  for (let i = 0; i < total; i++) {
    const answer = answers.get(i);
    lines.push(
      `${i + 1}: ${answer ? ('optionIndex' in answer ? String(answer.optionIndex + 1) : answer.text) : ''}`,
    );
  }
  return lines.join('\n');
}

/** 答案的人话版展示（顺序卡「已记录」区共用） */
export function formatMultiQuestionAnswerDisplay(
  question: MultiQuestionDef,
  answer: MultiQuestionAnswer,
): string {
  return 'optionIndex' in answer
    ? stripRecommendedSuffix(splitOptionLabel(question.options[answer.optionIndex] ?? ''))
    : answer.text;
}

export type { MultiQuestionAnswer, MultiQuestionDef };
