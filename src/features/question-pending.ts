/**
 * ask_user pending 生命周期层（single / multi 统一 store，仅 c2c）
 *
 * ── 为什么统一 ─────────────────────────────────────────────────────
 * 此前单题与多题各有一套 pending store（4 个 Map + 各自的 TTL / 提交锁 /
 * 会话索引 / 清理定时器），语义同构但实现分叉——`markMultiQuestionResolved`
 * 漏清 session 索引这类 bug 正是分叉的产物。现在收敛为**一个**判别联合
 * `PendingAsk`（`kind: 'single' | 'multi'`）+ **三张** sharedState 索引
 * （questionId / conversation / session），所有退出路径统一走内部
 * `dropPending`（清 entry、清两条索引、clearTimeout）。
 *
 * ── 范围：仅 c2c ─────────────────────────────────────────────────
 * 群聊没有 `ask_user` 工具（issue #93 第十节），不为群聊维护 ask_user
 * 路径：本模块的 conversation 键固定 `${accountId}:c2c:${targetId}`，
 * 各入口的 `scope` 参数类型收窄为 `'c2c'`。
 *
 * ── TTL + 框架终态回调 ──────────────────────────────────────────
 * 主路径：题卡投递成功后向框架 `questionGatewayRuntime.registerChannelDelivery`
 * 注册 `finalize` 回调；框架在 `answered` / `expired` / `cancelled` 时主动
 * 通知（默认 15min、模型最长 60min 都由框架精确触发），插件收到终态即清 /
 * 终结 pending——不需要猜 `timeoutSeconds`。
 *
 * 兜底：`ASK_USER_PENDING_TTL_MS`（60min = 框架上限 3600s）。ask_user 的
 * `timeoutSeconds` 可由模型指定、clamp 上限 3600s（框架
 * `MAX_ASK_USER_TIMEOUT_SECONDS`），而投递 payload（`channelData.askUser`）
 * 只有 `questionId` / `optionValues`，**拿不到 `timeoutSeconds` / 到期时间**；
 * 若终态回调被 SDK 静默跳过或注册失败（跨进程 / 运行时缺失），按框架最长
 * 等待 3600s 兜底：框架计时从 `question.request` 开始，插件 pending 从
 * 题卡投递才登记（起点更晚）⇒ 60min 兜底恒不短于框架剩余生命周期，且
 * 超过框架最长等待后必定放行（不再保留到 70min 多吞 5min 以上文本）。
 * 框架超时后挂起记录已移除，直提拿到 `false` ⇒ 归类 `already-resolved`
 * ⇒ 释放锁 + 回落原路径转发，不吞消息。
 *
 * ── 共享状态（issue #147 B2）────────────────────────────────────
 * pending 是进程级状态：插件在一个进程里可能被加载两次（jiti / 二次
 * 加载产生另一个模块实例），模块级 Map 在两个实例里各持一份 ⇒ 按钮
 * 回调 / 文字答案进了另一实例就查不到 pending ⇒ 用户作答丢失。三张
 * 索引一律走 `sharedState`（Symbol key `openclaw-qqbot.pendingAsk*`）。
 *
 * ── 红线 ─────────────────────────────────────────────────────────
 * - 会话键必须含 accountId：QQ openid 是 per-account 的（bot A 与 bot B
 *   的同字符串 targetId 指向不同用户），不带账号维度会让 A 账号的
 *   pending 误命中 B 账号同 targetId 的会话；
 * - 一个 sessionKey 同时只挂**一个** pending（对齐框架不变量，框架
 *   `registerPendingAgentQuestion` 同 session 已有挂起记录会抛）：同
 *   session 登记新题先退役旧题，捕获前再校验归属
 *   （`isPendingAskUserSessionOwner`）；
 * - **一个 c2c 会话（conversation）同时只挂一单 pending**：conversation 索引
 *   唯一，single/multi 互顶（含同会话跨 session 切换——有意取舍，见
 *   `retireConversationHolder`）。
 */

import { sharedState } from '../utils/shared-state.js';
import type { MultiQuestionDef } from './question-payload.js';

/** 一次多问题整单的答案（题号 -> 按钮选项序号或自由文本） */
export type MultiQuestionAnswer = { optionIndex: number } | { text: string };

/** 多题 pending 的题目结构（= 渲染层的 QuestionDef，别名保留既有调用方口径） */
export type { MultiQuestionDef };

interface PendingAskCommon {
  /** 登记账号（claimed-answer 登记表的会话键需要；openid 是 per-account 的） */
  accountId: string;
  /** 仅 c2c（群聊没有 ask_user 工具，不为群聊维护） */
  scope: 'c2c';
  targetId: string;
  /** 本轮 inbound 的 msg_id（显式锚点，非池化选取）——状态回执 / 续卡复用 */
  anchorMsgId?: string;
  /**
   * 框架挂起 ask_user 记录的 sessionKey——`claimPendingAgentQuestionAnswer`
   * 的查表键（框架的 `pendingAgentQuestions` 全局表）。取值来自 dispatch
   * 当轮的 `route.sessionKey`。
   *
   * ⚠️ 缺省 ⇒ 插件直提**恒失败**（框架按 session 查表）⇒ 不接管（走原路径）。
   */
  sessionKey?: string;
  createdAtMs: number;
  expiresAtMs: number;
  cleanupTimer: ReturnType<typeof setTimeout>;
  /** 正在提交答案（防并发重复提交；single/multi 统一语义） */
  submitting: boolean;
}

export type PendingAsk = PendingAskCommon & (
  | { kind: 'single' }
  | {
      kind: 'multi';
      questions: MultiQuestionDef[];
      /** questionIndex -> 答案（同题重复作答，最后一次为准） */
      answers: Map<number, MultiQuestionAnswer>;
      /** 顺序发题的流程位置：当前发出去的那张卡对应的题号（0 = 第 1 题） */
      cursor: number;
      /** 已终态（已提交 / 已被框架结束 / 已退役）⇒ 点选按 terminal 静默忽略 */
      terminal: boolean;
    }
);

/**
 * ask_user pending 兜底 TTL（主路径由框架终态回调即时清理）：框架 `ask_user`
 * timeoutSeconds 可由模型指定、clamp 上限 3600s（`MAX_ASK_USER_TIMEOUT_SECONDS`），
 * 投递 payload 拿不到 `timeoutSeconds` / `expiresAtMs`，回调被静默跳过 / 注册
 * 失败时按框架最长等待 3600s 兜底（见模块头「TTL + 框架终态回调」段；框架
 * 错误 / 到期后必须放行普通文本，不能再留 10min 余量）。single / multi 共用；
 * 多题此前是 25min，按同款 bug 修复为 60min。
 */
export const ASK_USER_PENDING_TTL_MS = 3600 * 1000;

// ── 三张索引（都在 store 内部；sharedState 跨模块实例共享）──

const pendingAskQuestions = sharedState<Map<string, PendingAsk>>('pendingAskQuestions', () => new Map());
/**
 * `${accountId}:c2c:${targetId}` -> questionId，供入站文字答案按会话定位。
 */
const pendingAskByConversation = sharedState<Map<string, string>>('pendingAskByConversation', () => new Map());
/**
 * sessionKey -> questionId，single 与 multi **共用**的会话级归属索引。
 *
 * 框架不变量：一个 sessionKey 同时只挂**一道**挂起的 ask_user 题。插件
 * pending 的 TTL 按框架上限兜底，可能比框架侧实际题目生命周期长；同
 * session 登记**新题**时若不同步退役，陈旧 pending 仍会按 sessionKey
 * 直提 ⇒ 框架查表命中的是**新题**（旧答案答到新题上）。
 */
const pendingAskBySession = sharedState<Map<string, string>>('pendingAskBySession', () => new Map());

function conversationKey(accountId: string, targetId: string): string {
  return `${accountId}:c2c:${targetId}`;
}

/** 只清两条索引（仅当索引仍指向本 questionId 才删），不清 entry / timer */
function clearIndexes(entry: PendingAsk, questionId: string): void {
  const convKey = conversationKey(entry.accountId, entry.targetId);
  if (pendingAskByConversation.get(convKey) === questionId) {
    pendingAskByConversation.delete(convKey);
  }
  if (entry.sessionKey && pendingAskBySession.get(entry.sessionKey) === questionId) {
    pendingAskBySession.delete(entry.sessionKey);
  }
}

/**
 * 统一退出路径：清 entry、两条索引、clearTimeout。
 * 所有退出路径（resolve / retire / cleanup timer / TTL 过期）都必须走这里。
 */
function dropPending(questionId: string): void {
  const entry = pendingAskQuestions.get(questionId);
  if (!entry) return;
  clearTimeout(entry.cleanupTimer);
  clearIndexes(entry, questionId);
  pendingAskQuestions.delete(questionId);
}

function expireIfStale(questionId: string): boolean {
  const entry = pendingAskQuestions.get(questionId);
  if (entry && entry.expiresAtMs > Date.now()) return false;
  if (entry) dropPending(questionId);
  return true;
}

/** TTL 定时器兜底：到期统一走 dropPending */
function armCleanupTimer(questionId: string, ttlMs: number): ReturnType<typeof setTimeout> {
  const timer = setTimeout(() => {
    const entry = pendingAskQuestions.get(questionId);
    if (entry && entry.expiresAtMs <= Date.now()) dropPending(questionId);
  }, ttlMs);
  // 真实 60min 定时器不挂进程（测试进程可正常退出；过期判定另有
  // `expiresAtMs <= Date.now()` 的惰性口径）
  timer.unref?.();
  return timer;
}

/**
 * 退役 session 索引上挂着的**其它** pending（keepQuestionId 保留）。
 * single：整条移除；multi：置 terminal（保留条目 ⇒ 后续点选按 terminal
 * 静默忽略，而不是 unknown——区分「已结束」与「从不存在」）。
 */
function retirePendingAskUserForSession(sessionKey: string, keepQuestionId: string): void {
  const holder = pendingAskBySession.get(sessionKey);
  if (!holder || holder === keepQuestionId) return;
  const entry = pendingAskQuestions.get(holder);
  if (entry?.kind === 'multi') {
    // 置 terminal + 清 conversation / session 两条索引，条目保留 ⇒
    // 旧卡片点选按 terminal 静默忽略（而不是 unknown）。
    retirePendingMultiQuestion(holder);
  } else if (entry) {
    // single：整条移除（dropPending 会顺带清两条索引与 timer）
    dropPending(holder);
  }
  if (pendingAskBySession.get(sessionKey) === holder) {
    pendingAskBySession.delete(sessionKey);
  }
}

/**
 * session 归属校验（捕获前再核一次）：索引必须仍指向本 questionId。
 * 竞态 / 已被同 session 的新题顶掉 ⇒ false（调用方不接管，走原路径）。
 */
export function isPendingAskUserSessionOwner(sessionKey: string, questionId: string): boolean {
  return pendingAskBySession.get(sessionKey) === questionId;
}

/**
 * 登记后写索引的公共尾部：conversation 索引 + session 索引（先退役同
 * session 的其它 pending）。
 */
function attachIndexes(entry: PendingAsk, questionId: string, sessionKey?: string): void {
  if (sessionKey) retirePendingAskUserForSession(sessionKey, questionId);
  pendingAskQuestions.set(questionId, entry);
  pendingAskByConversation.set(conversationKey(entry.accountId, entry.targetId), questionId);
  if (sessionKey) pendingAskBySession.set(sessionKey, questionId);
}

/** 登记 / 复用 questionId 时的公共前缀：清旧条目与旧会话映射 */
function detachExisting(questionId: string, sessionKey?: string): void {
  const existing = pendingAskQuestions.get(questionId);
  if (!existing) return;
  clearTimeout(existing.cleanupTimer);
  const oldKey = conversationKey(existing.accountId, existing.targetId);
  if (pendingAskByConversation.get(oldKey) === questionId) {
    pendingAskByConversation.delete(oldKey);
  }
  if (
    existing.sessionKey
    && existing.sessionKey !== sessionKey
    && pendingAskBySession.get(existing.sessionKey) === questionId
  ) {
    pendingAskBySession.delete(existing.sessionKey);
  }
}

/**
 * 退役同一会话里挂着的**上一单**（不同 questionId；single/multi 互顶）。
 * 统一 conversation 索引 ⇒ 一个 QQ c2c 会话同一时刻只有一单 pending。
 *
 * ⚠️ 这是**会话（conversation）级**退役，不是仅同 sessionKey：即使同一
 * c2c 会话中途切了 OpenClaw session（`/sessions` / thread binding），新题
 * 登记也会把旧单退役——避免同一 QQ 会话里两单 pending 争抢入站文本。
 * 这是有意取舍（框架只保证 per-session 一题；旧单只能等框架超时 / 按钮
 * 单题仍可经框架 `resolveOption` 回答）。multi：置 terminal（旧卡片点选
 * 按 terminal 静默忽略）；single：整条移除。
 */
function retireConversationHolder(accountId: string, targetId: string, keepQuestionId: string): void {
  const previousId = pendingAskByConversation.get(conversationKey(accountId, targetId));
  if (!previousId || previousId === keepQuestionId) return;
  const previous = pendingAskQuestions.get(previousId);
  if (!previous) return;
  if (previous.kind === 'multi') {
    retirePendingMultiQuestion(previousId);
  } else {
    dropPending(previousId);
  }
}

// ============ 多题 pending ============

/**
 * 登记一次多问题 ask_user 投递，供按钮回调 / 入站文字按题缓冲答案。
 * 必须在发送首卡之前调用，避免「先点后登记」竞态。
 *
 * @param anchorMsgId 本轮 inbound 的 msg_id（显式锚点）——续卡 / 状态回执
 *   据此走被动回复；缺省则后续消息一律主动发送。
 * @param sessionKey 框架挂起 ask_user 记录的 sessionKey——插件直提整单
 *   答案的查表键（`claimPendingAgentQuestionAnswer`）。
 * @param ttlMs 缺省 `ASK_USER_PENDING_TTL_MS`（60min 兜底，见常量注释）。
 */
export function registerPendingMultiQuestion(
  accountId: string,
  questionId: string,
  scope: 'c2c',
  targetId: string,
  questions: MultiQuestionDef[],
  ttlMs: number = ASK_USER_PENDING_TTL_MS,
  anchorMsgId?: string,
  sessionKey?: string,
): void {
  detachExisting(questionId, sessionKey);

  // 同一会话的**上一单**（不同 questionId）⇒ 退役（置 terminal + 清索引）。
  //
  // 为什么必须退役：提交通道只带 `sessionKey`（框架按 session 查挂起记录），
  // **不带 questionId** ⇒ 旧卡片若仍可用，点它会用旧答案把**框架当前那个
  // 问题**（新的那一单）resolve 掉。退役后旧卡片点选按 terminal 静默忽略。
  retireConversationHolder(accountId, targetId, questionId);

  const entry: PendingAsk = {
    kind: 'multi',
    accountId,
    scope,
    targetId,
    questions,
    answers: new Map(),
    cursor: 0,
    terminal: false,
    submitting: false,
    ...(anchorMsgId ? { anchorMsgId } : {}),
    ...(sessionKey ? { sessionKey } : {}),
    createdAtMs: Date.now(),
    expiresAtMs: Date.now() + ttlMs,
    cleanupTimer: armCleanupTimer(questionId, ttlMs),
  };
  attachIndexes(entry, questionId, sessionKey);
}

/**
 * 按会话查找多问题条目（**含正在提交中**的条目；终态 / 已过期仍排除）。
 *
 * **归属校验**：映射指向的条目必须确实属于该账号 / target——questionId
 * 复用（框架在另一会话用同一个 id）时，映射可能指向别人的条目，不校验就
 * 会让旧会话的文本命中新条目（答案串会话）。
 *
 * 返回值里的 `submitting` 区分两种语义完全不同的窗口：
 * - `false`：**可作答**——文本可被拦截层消费成答案、按钮点选可记答案；
 * - `true`：**提交进行中**（`markMultiQuestionSubmitting` 已置锁，框架
 *   认领 await 未返回）⇒ 这一单**不能再收答案**，但也**绝不能把文本放行
 *   回框架**（框架侧挂起记录仍在，会拿这条文本去认领 ⇒ partial 拒收 +
 *   重问循环）。
 */
export function findMultiQuestionEntryByConversation(
  accountId: string,
  scope: 'c2c',
  targetId: string,
): { questionId: string; submitting: boolean } | undefined {
  const questionId = pendingAskByConversation.get(conversationKey(accountId, targetId));
  if (!questionId) return undefined;
  const entry = pendingAskQuestions.get(questionId);
  if (!entry || entry.kind !== 'multi' || entry.terminal) return undefined;
  if (expireIfStale(questionId)) return undefined;
  if (entry.accountId !== accountId || entry.targetId !== targetId) return undefined;
  return { questionId, submitting: entry.submitting };
}

/**
 * 按会话查找进行中的多问题单（终态 / 提交中 / 已过期不算）。
 *
 * ⚠️ **排除 submitting**（提交进行中）——用于「现在能不能收答案」的判定。
 * 需要「提交进行中也算数」的场景（拦截层防泄漏）必须改用
 * `findMultiQuestionEntryByConversation`（含 submitting）。
 */
export function findPendingMultiQuestionByConversation(
  accountId: string,
  scope: 'c2c',
  targetId: string,
): { questionId: string } | undefined {
  const entry = findMultiQuestionEntryByConversation(accountId, scope, targetId);
  if (!entry || entry.submitting) return undefined;
  return { questionId: entry.questionId };
}

/**
 * 退役一单多题 pending（置终态 + 清掉会话 / session 索引；条目保留 ⇒
 * 后续点选按 terminal 静默忽略）。
 *
 * 用在「用户根本没看到卡片」的场景：ask_user turn 在登记 pending 之后、
 * 发出首卡之前被取消，或首卡发送失败 ⇒ 留着 pending 会让用户后续的普通
 * 消息被拦截层吞成「他没见过的那个问题」的答案。
 */
export function retirePendingMultiQuestion(questionId: string): void {
  const entry = pendingAskQuestions.get(questionId);
  if (!entry || entry.kind !== 'multi') return;
  entry.terminal = true;
  entry.submitting = false;
  clearIndexes(entry, questionId);
}

/**
 * 多题 pending 的只读快照（顺序发题用）。
 *
 * 供渲染层决定「这张卡该长什么样」：第几题、前序已收了哪些答案。
 */
export interface PendingMultiQuestionState {
  questionId: string;
  questions: MultiQuestionDef[];
  answers: ReadonlyMap<number, MultiQuestionAnswer>;
  /** 流程位置：当前发出去的那张卡对应的题号 */
  cursor: number;
  accountId: string;
  scope: 'c2c';
  targetId: string;
  anchorMsgId?: string;
  sessionKey?: string;
}

/** 读取多题 pending 的快照；不存在 / 已过期 ⇒ null */
export function getPendingMultiQuestionState(
  questionId: string,
): PendingMultiQuestionState | null {
  const entry = pendingAskQuestions.get(questionId);
  if (!entry || entry.kind !== 'multi' || expireIfStale(questionId)) return null;
  return {
    questionId,
    questions: entry.questions,
    answers: new Map(entry.answers),
    cursor: entry.cursor,
    accountId: entry.accountId,
    scope: entry.scope,
    targetId: entry.targetId,
    ...(entry.anchorMsgId ? { anchorMsgId: entry.anchorMsgId } : {}),
    ...(entry.sessionKey ? { sessionKey: entry.sessionKey } : {}),
  };
}

/**
 * 置「正在提交」锁（防并发重复提交）。
 *
 * 顺序发题的末题点选 / 末题打字都可能撞上同一次提交（用户连点、平台重推
 * interaction 事件）——提交是 await 边界，锁必须**在 await 前**置上。
 *
 * @returns 是否成功取得锁（已终态 / 已在提交中 / 已过期 ⇒ false）
 */
export function markMultiQuestionSubmitting(questionId: string): boolean {
  const entry = pendingAskQuestions.get(questionId);
  if (
    !entry
    || entry.kind !== 'multi'
    || entry.terminal
    || entry.submitting
    || expireIfStale(questionId)
  ) {
    return false;
  }
  entry.submitting = true;
  return true;
}

/**
 * 释放多题「正在提交」锁（提交失败 / 确认回执后调用，pending 保持武装 ⇒
 * 用户可重试）。
 */
export function markMultiQuestionResolveFailed(questionId: string): void {
  const entry = pendingAskQuestions.get(questionId);
  if (entry?.kind === 'multi') {
    entry.submitting = false;
  }
}

/**
 * 多题终态（提交成功 / 框架侧已结束）：置 terminal + 释放锁 + **清掉
 * conversation / session 两条索引**（入站文本不再被拦截层接管），条目
 * 保留到 TTL ⇒ 后续点选按 terminal 静默忽略。
 */
export function markMultiQuestionResolved(questionId: string): void {
  const entry = pendingAskQuestions.get(questionId);
  if (!entry || entry.kind !== 'multi') return;
  entry.terminal = true;
  entry.submitting = false;
  clearIndexes(entry, questionId);
}

/**
 * 读取登记的被动锚点（本轮 inbound 的 msg_id）——续卡 / 状态回执走被动
 * 回复用。返回 undefined 表示「无可用锚点」（pending 不存在 / 已过期 /
 * 登记时未带锚点）⇒ 发送侧直接走主动。
 */
export function getPendingQuestionAnchor(questionId: string): string | undefined {
  const entry = pendingAskQuestions.get(questionId);
  if (!entry || expireIfStale(questionId)) return undefined;
  return entry.anchorMsgId;
}

// ============ 单题 pending ============

/**
 * 登记一次单问题 ask_user 投递（供 c2c 旁路识别）。
 *
 * ── 为什么需要 ───────────────────────────────────────────────────
 * 单题卡正文明确写着「不想选按钮？直接回复…」，也就是**鼓励用户用自由
 * 文本作答**。但 c2c 入站有 3 秒防抖合并：合并会把答案文本改写成
 * `[消息 1/N]` 分节体 ⇒ 框架认领到的答案被污染。因此单题卡发出后登记
 * 一条 pending，让**该会话的下一条 c2c 文本不被合并**（与多题拦截层
 * 同款机制）。
 *
 * ── 生命周期 ─────────────────────────────────────────────────────
 * - 登记：单题卡**发送前**（先登记后发，避免「先点后登记」竞态）
 * - 清理：① 按钮 resolve 成功；② 卡片发送失败（用户没看到卡）；
 *   ③ 该会话下一条 c2c 入站消息（dispatch 起点清）；④ TTL 定时器兜底
 * - 群聊**不登记**（群聊没有 ask_user 工具）
 *
 * @param anchorMsgId 本轮 inbound 的 msg_id（显式锚点）——仅作留痕，
 *   单题卡本身在 dispatch 里直接用当轮锚点发送。
 * @param sessionKey 框架挂起 ask_user 记录的 sessionKey——单题文本作答
 *   插件直提（`claimPendingAgentQuestionAnswer`）的查表键；缺省 ⇒
 *   文本作答不接管（走原路径）。
 * @param ttlMs 缺省 `ASK_USER_PENDING_TTL_MS`（60min 兜底，见常量注释）。
 */
export function registerPendingSingleQuestion(
  accountId: string,
  questionId: string,
  scope: 'c2c',
  targetId: string,
  ttlMs: number = ASK_USER_PENDING_TTL_MS,
  anchorMsgId?: string,
  sessionKey?: string,
): void {
  detachExisting(questionId, sessionKey);
  // 同一会话的上一单（single 或 multi）⇒ 退役（统一 conversation 索引：
  // 一个会话同一时刻只有一单 pending；对齐框架「一个 session 只挂一道题」）
  retireConversationHolder(accountId, targetId, questionId);

  const entry: PendingAsk = {
    kind: 'single',
    accountId,
    scope,
    targetId,
    submitting: false,
    ...(anchorMsgId ? { anchorMsgId } : {}),
    ...(sessionKey ? { sessionKey } : {}),
    createdAtMs: Date.now(),
    expiresAtMs: Date.now() + ttlMs,
    cleanupTimer: armCleanupTimer(questionId, ttlMs),
  };
  attachIndexes(entry, questionId, sessionKey);
}

/**
 * 按会话查找进行中的单问题（已过期 / 已清理不算）；会话键含账号维度。
 *
 * 登记时带过 sessionKey ⇒ 返回值带同名字段（未登记时形状与旧版逐字相同）。
 */
export function findPendingSingleQuestionByConversation(
  accountId: string,
  scope: 'c2c',
  targetId: string,
): { questionId: string; sessionKey?: string } | undefined {
  const questionId = pendingAskByConversation.get(conversationKey(accountId, targetId));
  if (!questionId) return undefined;
  const entry = pendingAskQuestions.get(questionId);
  if (!entry || entry.kind !== 'single') return undefined;
  if (expireIfStale(questionId)) return undefined;
  return { questionId, ...(entry.sessionKey ? { sessionKey: entry.sessionKey } : {}) };
}

/**
 * 读取单问题 pending 的提交态快照（直提拦截层用）。
 * 不存在 / 已过期 ⇒ null（调用方走原路径）。
 */
export function getPendingSingleQuestionState(
  questionId: string,
): { sessionKey?: string; submitting: boolean } | null {
  const entry = pendingAskQuestions.get(questionId);
  if (!entry || entry.kind !== 'single' || expireIfStale(questionId)) return null;
  return {
    ...(entry.sessionKey ? { sessionKey: entry.sessionKey } : {}),
    submitting: entry.submitting,
  };
}

/**
 * 置「正在提交」锁（防并发重复提交；语义与多题的
 * `markMultiQuestionSubmitting` 统一）：不存在 / 已过期 / 已在提交中 ⇒ false。
 */
export function markSingleQuestionSubmitting(questionId: string): boolean {
  const entry = pendingAskQuestions.get(questionId);
  if (!entry || entry.kind !== 'single' || entry.submitting || expireIfStale(questionId)) {
    return false;
  }
  entry.submitting = true;
  return true;
}

/**
 * 释放「正在提交」锁（提交失败后调用；pending 保持武装 ⇒ 用户可重答）。
 */
export function markSingleQuestionSubmitFailed(questionId: string): void {
  const entry = pendingAskQuestions.get(questionId);
  if (entry?.kind === 'single') {
    entry.submitting = false;
  }
}

/**
 * 清理单问题 pending（按钮已作答 / 卡片发送失败 / 用户已回话）——整条
 * 移除（entry + 两条索引 + 定时器），走统一 `dropPending`。
 */
export function markSingleQuestionResolved(questionId: string): void {
  const entry = pendingAskQuestions.get(questionId);
  if (entry?.kind === 'single') dropPending(questionId);
}

/**
 * 框架终态回调统一入口（answered / expired / cancelled）：按 pending 种类
 * 走对应清理——single 直接移除；multi 置 terminal + 清两条索引（保留条目
 * 到 TTL，让仍点旧卡的 interaction 按 terminal 静默忽略而不是 unknown）。
 * 幂等：条目已清理返回 false。
 */
export function markPendingAskUserTerminal(questionId: string): boolean {
  const entry = pendingAskQuestions.get(questionId);
  if (!entry) return false;
  if (entry.kind === 'multi') {
    // 已 terminal（已提交 / 已退役 / 已收过终态回调）⇒ 返回 false：
    // 终态条目保留到 TTL 供旧卡片静默忽略，不能反复当作「刚过期」发提醒。
    if (entry.terminal) return false;
    markMultiQuestionResolved(questionId);
  } else {
    dropPending(questionId);
  }
  return true;
}

// ============ 供 question-sequential.ts 的状态机访问（同层模块）============

/**
 * 取**未过期**的多题条目本体（供 `question-sequential.ts` 的状态机直接
 * 推进 answers / cursor；其余模块一律走上面的快照接口，不要碰内部结构）。
 * 不存在 / 已过期 ⇒ null（并顺带走 `dropPending` 清理）。
 */
export function getLiveMultiQuestionEntry(questionId: string): Extract<PendingAsk, { kind: 'multi' }> | null {
  const entry = pendingAskQuestions.get(questionId);
  if (!entry || entry.kind !== 'multi') return null;
  if (expireIfStale(questionId)) return null;
  return entry;
}
