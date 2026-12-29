/**
 * C2C 入站消息防抖合并（文件 + 伴随文字 → 单个 turn）
 *
 * 背景（2026-10-14）：QQ 私聊除图片外，文件与文字只能是两条独立消息
 * （QQ 无"文件描述"附件窗口），而 c2c turn 是可插嘴的（exclusive +
 * abortSignal）——先发的文件 turn 会被随后到达的文字消息直接打断
 * （onAbandoned → abort），文件处理半途而废。本模块在 dispatch 之前
 * 把同一私聊发送者在防抖窗口内的连续消息合并为一次 dispatch。
 *
 * 机制：复用框架官方防抖原语（openclaw/plugin-sdk/channel-inbound 的
 * createInboundDebouncer / resolveInboundDebounceMs / shouldDebounceTextInbound，
 * telegram 通道同款），计时器语义为滑动窗口（每条新消息重置窗口），
 * 框架硬上限 debounceMs × 5 防连珠炮无限延期。
 *
 * 关键决策（与 telegram 的差异，勿"对齐"回去）：
 * - telegram 默认 lane 只防抖纯文本、媒体直发（shouldDebounceTextInbound
 *   的 hasMedia 分支返回 false）；本插件相反——纯附件消息（文件/图片/
 *   语音）必须开窗等待伴随文本，这正是本功能的存在理由。因此
 *   shouldDebounceTextInbound 仅用于文本消息的控制命令旁路判定，
 *   hasMedia 刻意传 false，纯附件消息独立判定为 true。
 *
 * 三类旁路（shouldDebounce 返回 false，经框架 debouncer 序列化：
 * 若同 key 有 pending buffer 会先冲刷再执行，顺序保持；同 key 有
 * in-flight 任务链时等其放行——见下「admission 放行」段）：
 * - 控制命令（框架 abort 触发词 stop/esc/abort/exit 等，判定来自
 *   shouldDebounceTextInbound / isControlCommandMessage）；
 * - 斜杠命令（rawBody 以 '/' 开头）：合并会破坏 buildCtxPayload 的
 *   命令标记（rawBody 拼接后可能不以 '/' 开头），必须原样直发；
 * - 多问题 ask_user 武装期间的文本（"1: 3\n2: 1" 或任意一句话）：合并会
 *   改写答案文本（`[消息 i/N]` 分节体）⇒ 提交必然失败；按
 *   findMultiQuestionEntryByConversation(accountId, 'c2c', peer) 识别
 *   （**含提交进行中**的条目；会话键含账号维度——openid 是 per-account 的，
 *   跨账号不共享 pending）。
 *
 * 入队口的一道**消费**（在 debounceMs 判定之前，防抖开/关行为一致）：
 * - 文本作答拦截（`planSequentialTextCapture`）：多题 pending 武装期间
 *   （**仅 c2c + 仅 `sequential` 形态**）的文本按**形态**分三类处理——
 *   整单（覆盖全部答案 ⇒ 全部答齐即提交）/ 形态错误（回执格式错误、保持
 *   武装）/ 本题答案（记为当前题 ⇒ 末题则提交、否则续卡）——三种都
 *   **不转发框架**（窗口内文本即作答意图，仓库主人拍板的红线再界定）。
 *   提交走框架官方认领通道（`claimPendingAgentQuestionAnswer`），插件只
 *   **搬运**用户真实作答、不代替用户作答、不合成入站消息。
 * - 单题文本直提（`planSingleQuestionTextCapture`）：单题 pending 带
 *   sessionKey 时，直接回复的文本经框架官方认领通道提交（原样搬运）；
 *   非消费类结果回落原路径转发（不吞消息）。
 *
 * 中断取消（2026-12-21，issue #263 任务 B）：旁路的中断请求（/stop）
 * 到达时，同 key 的 pending buffer 里可能还压着
 * 「中断之前」的普通消息——SDK 旁路语义会先把它们冲刷提交，中断后到，
 * 用户明明喊了停旧消息还是跑了。本模块在入队口**同步**分类（判据只来自
 * 统一契约 `./command-intake.ts`，来源口径与 dispatch 同款：单题 ask_user
 * 待答期间的文本是交互答案、不产生中断意图；多题文本已被入队口拦截），
 * 普通项逐条登记进 `./c2c-abort-ledger.ts`（accountId+senderId+到达序），
 * 中断请求登记并**异步**授权（契约 `resolveCommandAuthorizationAsync`，
 * 取消能力注入真实值 { supported: true }；准入事实读 ctx.state，不凭空
 * 构造）。onFlush 阶段按**逐项**计划过滤：授权成功 ⇒ 只派发「中断之后的
 * 剩余项」，被取消项的等待者立即释放；未授权 / 异常 / 超时（authTimeoutMs
 * 有界）⇒ 取消集合为空 ⇒ 照常派发（fail-closed，不删消息、不伪造回执）。
 * 刻意**不用** SDK `cancelKey`：它按 key 无差别取消该 key 的全部 immediate
 * 批与 pending buffer（实测：在途的中断请求本身、排队中的斜杠命令、排队
 * 中的 ask_user 答案一并被 onCancel 丢弃）——消息误删红线。
 * 「何时不能再撤回」：onFlush 取出计划后，项的归属只在「授权闸门」这一段
 * 内可改；`dispatchBatch` 启动即进入框架派发链，不可再撤回（已入 lane 的
 * turn 由框架插嘴/abort 语义接管）。闸门期间 admission 持有 ⇒ 中断请求
 * 本身排在同 key 链上、晚于本批结算转交（延迟上界 = 授权等待上限，绝不
 * 等模型回答）；防抖关闭的降级分支不登记——旧 buffer 先冲刷再直发是既有
 * 语义，中断本身经调用方直发路径转交。
 *
 * admission 放行（2026-10-16 修复，红线）：onFlush 返回的 admission 与
 * completion 必须解耦——框架 debouncer 的同 key 任务链持有到 admission
 * settle，enqueue 对旁路项在同 key 有 in-flight 任务时会排队等它。若
 * admission === completion（覆盖整个 turn run），任务 turn 运行期间到达的
 * /stop 要等 turn 跑完才 dispatch（插嘴失效），挂起 ask_user 的 keyed
 * 答案更会被自己等待的 turn 死锁。admission 必须在「turn 已入队框架
 * lane」（dispatchToOpenClaw 的 onTurnSubmitted = 框架
 * turnAdoptionLifecycle 的 onAdopted/onDeferred/onAbandoned 任一——注意
 * 不是「inboundRun 已调用」，那到真正入队还有多个异步段，提前放行会让
 * /stop 抢先入队而无处可取消，Sourcery 评审意见 2）时 resolve，
 * completion settle 时兜底；此后同 key 旁路必然晚于本 turn 入队，
 * 顺序确定。
 *
 * 跨窗口语义（2026-10-16 二轮评审显式拍板，勿"修"回去）：放行在 lane
 * 决策处意味着**窗口外**的同发送者消息（如 10s 后再发的第二个文件）
 * 不再串行在运行中的 turn 之后——turn B 以 exclusive 入场会 abort 运行
 * 中的 turn A，c2c 恢复 pre-v2.5.0 的插嘴语义（对齐框架
 * createInboundDebounceFlush 在 adopted/deferred 即 markAdmitted 的契约）；
 * 窗口内合并（本模块存在理由）不受影响。刻意不做「只放旁路项插队」的
 * 收窄：那需要 enqueue 早退式旁路（设计红线已否决）或对抗框架
 * debouncer 的链管理，且会让普通文字消息（改需求、追问）重现
 * 「等长任务跑完才 dispatch」的同款缺陷——/stop 只是这类消息里最典型的。
 *
 * 退出冲刷两段式：flushKey 等 lane 决策，再等在途
 * completion（activeCompletions）——宽限内能完成的 turn 把回复发完。
 *
 * 合并语义（onFlush 多条时）：
 * - 先按**本地到达戳**稳定排序（排序权威 = 本地到达时刻，实现与群路径同源
 *   共用 `arrival-stamp.ts`，issue #156；平台 timestamp 是 RFC3339、官方
 *   示例精度只到秒且不保证投递顺序，仅作最后回落）——中间件链并发执行，
 *   附件下载（单次 `timeoutMs: 120_000`）慢的早到消息可能晚于快消息完成
 *   enqueue（入队顺序 ≠ 到达顺序）；
 * - 载体 = 排序后最后一条（本地最新到达）消息的 ctx/msg（messageId = 被动
 *   回复锚点，窗口最新、配额最全；request context 同样取自它）；
 * - ctx.state.assembledBody ← 各条 agentBody/webBody 按序拼接（[消息 i/N]
 *   分节头），rawBody 按行拼接；各条 assembledBody 由 envelopeFormatter
 *   中间件在入站时逐条产出（附件下载/STT 已完成），缺失时兜底现场组装；
 * - ctx.state.processedAttachments ← 各条字段合并（media 数组按序 concat，
 *   保住框架正规媒体通道的 media facts，文件本地路径才能进 media facts）；
 * - 单条 flush → 原路径直发，零行为变化。
 *
 * 入队 await 语义（typing 续命，Sourcery 意见 6）：enqueueC2CInboundMessage
 * 不在入队时返回，而是等到该项所在 batch 的 dispatch 完成才 resolve——
 * SDK 的 handleInboundMessage 并发执行（onMessage 不 await），held-open
 * 的中间件链不会阻塞其他消息；typing 中间件的续期 timer 恰好活到 turn
 * 结束。框架防抖链继承首个入队项的异步上下文，提前完成该项会释放
 * webhook 根任务，令会话准入抛出 GatewayDrainingError。合并只停止
 * 非载体的 typing 续期，所有项都等到 dispatch 完成。
 * deferred 在 onError / onCancel 也必须 resolve，否则
 * handleMessage 永久挂起。
 *
 * per-message 记账（msgid-cache 被动锚点登记、recordKnownUser、群模式
 * 推断）在 enqueue 之前由 handleMessage 照常逐条立即执行，不受防抖影响。
 *
 * 群聊不经过本模块（群走持久化入站队列：features/ingress-queue.ts +
 * ingress-batcher.ts，按群攒批、可跨发言人合并——框架的 collect 队列按
 * senderId 分组、遇首个不同键即断，跨发言人合并不了；插件内存合批已按
 * #153 删除，持久化不可用时群消息直发交框架会话队列）。
 */
import type { MiddlewareContext, QQBotInboundMessage } from '@tencent-connect/qqbot-nodejs';
import type { PluginRuntime } from 'openclaw/plugin-sdk';
import {
  createInboundDebouncer,
  resolveInboundDebounceMs as resolveFrameworkInboundDebounceMs,
  shouldDebounceTextInbound,
} from 'openclaw/plugin-sdk/channel-inbound';
import type { ResolvedQQBotAccount } from '../types.js';
import type { PluginLogger } from '../utils/plugin-logger.js';
import { shortId, sessionKeyDigest } from '../utils/redaction.js';
import { sharedState } from '../utils/shared-state.js';
import { captureLocalArrivalMs, localArrivalMs } from './arrival-stamp.js';
import {
  defaultCancellationCapability,
  evaluateInboundCommandIntake,
  type CommandCancellationCapability,
  type CommandIntakeDecision,
  type CommandScope,
} from './command-intake.js';
import {
  classifyC2CAbortItem,
  nextC2CAbortSeq,
  registerC2CAbortRequest,
  takeC2CAbortPlan,
  trackC2CAbortPendingItem,
} from './c2c-abort-ledger.js';
import { readChannelAdmission, resolveCommandIntakeSource } from '../dispatch/dispatch.js';
import type { AssembledBody } from '../dispatch/body-assembler.js';
import type { ProcessedAttachments } from '../middleware/attachment.js';
import { assembleBody } from '../dispatch/body-assembler.js';
import { getAdapters } from '../adapter/resolve.js';
import { runWithRequestContext } from '../request-context.js';
import { dispatchToOpenClaw, type DispatchToOpenClawOptions } from '../dispatch/index.js';
import { findMultiQuestionEntryByConversation, findPendingMultiQuestionByConversation, findPendingSingleQuestionByConversation, getPendingMultiQuestionState, getPendingSingleQuestionState, isPendingAskUserSessionOwner, markSingleQuestionResolved, markSingleQuestionSubmitFailed, markSingleQuestionSubmitting, buildSequentialFullAnswerDraft, containsKeyedAnswerLine, matchFullKeyedAnswer, applyFullKeyedAnswer, recordSequentialTextAnswer, SINGLE_QUESTION_CLAIM_WINDOW_MS } from './question-helpers.js';
import { sendSequentialQuestionCard, submitSequentialAnswers } from './question-flow.js';
import { submitQuestionAnswerText } from './question-submit.js';
import { sendText } from '../outbound/outbound-service.js';

/** 默认防抖窗口：3 秒（QQ 客户端连发"文件 + 说明"的典型间隔内） */
export const DEFAULT_C2C_INBOUND_DEBOUNCE_MS = 3000;
/** 防抖窗口上限（钳制） */
export const MAX_C2C_INBOUND_DEBOUNCE_MS = 60_000;
/**
 * 私聊取消能力（issue #263 任务 B，**注入的真实能力**，不假定契约缺省值）：
 * 本模块 + `./c2c-abort-ledger.ts` 实现了私聊待提交消息的**逐项**取消，
 * 能力为 supported=true（群聊不经本模块，缺省 false 的口径不变）。
 * 能力注入只表达渠道能力——`cancellable` 仍要求来源可信 ∧ 已授权（契约口径）。
 */
const C2C_ABORT_CANCELLATION_CAPABILITY: CommandCancellationCapability = { supported: true };

/** 入队项的完成信号：flush dispatch 完成时 resolve（见模块头「typing 续命」段） */
interface ItemDone {
  promise: Promise<void>;
  resolve: () => void;
}

/** 防抖队列条目：一条已完成中间件链处理的 c2c 入站消息 */
export interface C2CInboundDebounceItem {
  ctx: MiddlewareContext;
  msg: QQBotInboundMessage;
  account: ResolvedQQBotAccount;
  runtime: PluginRuntime;
  log?: PluginLogger;
  /** 入队时的框架配置快照（控制命令判定用，逐条取新） */
  cfg: Record<string, unknown>;
  /**
   * 本地到达时刻（**排序权威**，issue #156）——构造 item 时同步捕获（任何
   * await 之前），语义与 durable 载荷的 `receivedAtMs` 同源
   * （`arrival-stamp.ts` 单一实现；平台 timestamp 仅在戳缺失/非法时最后回落）。
   */
  receivedAtMs: number;
  /** 完成信号（enqueueC2CInboundMessage 内部创建，onFlush/onError/onCancel resolve） */
  done?: ItemDone;
}

type Debouncer = ReturnType<typeof createInboundDebouncer<C2CInboundDebounceItem>>;

/** accountId → { debouncer, 活跃 key 集 }（key 含 senderId 隔离不同用户；进程级共享，issue #147 B2 C3） */
const debouncers = sharedState('inboundDebounce.debouncers', () => new Map<string, { debouncer: Debouncer; keys: Set<string> }>());
/** 每账号只打一次「防抖已接管」INFO（对齐 [queue] 接管留痕惯例） */
const announced = sharedState('inboundDebounce.announced', () => new Set<string>());
/**
 * 在途 flush 的 completion（已 catch，永不 reject）。退出冲刷第二段等待
 * 用（见 flushAllC2CInboundDebouncers）：pending buffer 冲到「lane 已决策」
 * 只是第一段，turn 本身还要跑完——宽限期内能完成的 turn 应把回复发完。
 */
const activeCompletions = sharedState('inboundDebounce.activeCompletions', () => new Set<Promise<void>>());

/** 防抖 key：账号 + 发送者（与 buildKey 回调同一实现，退出冲刷时复用） */
function buildC2CDebounceKey(item: C2CInboundDebounceItem): string {
  return `qqbot:${item.account.accountId}:c2c:${item.msg.senderId}`;
}

function clampDebounceMs(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(MAX_C2C_INBOUND_DEBOUNCE_MS, Math.trunc(value)));
}

/**
 * 解析 c2c 入站防抖窗口（毫秒），0 = 关闭。
 *
 * 优先级：插件 channels.qqbot.inboundDebounce.debounceMs（显式，0 关闭）
 * → 框架 messages.inbound.byChannel.qqbot / messages.inbound.debounceMs
 * → 默认 3000。注意框架配置无法表达"显式 0"（未设与设 0 同为 0），
 * 要关闭请用插件侧 inboundDebounce: { debounceMs: 0 } 或 { enabled: false }。
 */
export function resolveC2CInboundDebounceMs(
  account: ResolvedQQBotAccount,
  cfg: Record<string, unknown> | undefined,
): number {
  const conf = account.config?.inboundDebounce;
  if (conf?.enabled === false) return 0;
  if (typeof conf?.debounceMs === 'number') {
    return clampDebounceMs(conf.debounceMs);
  }
  const frameworkMs = resolveFrameworkInboundDebounceMs({
    cfg: cfg as never,
    channel: 'qqbot',
  });
  if (frameworkMs > 0) return clampDebounceMs(frameworkMs);
  return DEFAULT_C2C_INBOUND_DEBOUNCE_MS;
}

/**
 * shouldDebounce 策略：c2c 全量防抖，三类旁路（见模块头注释）。
 * 旁路经框架 debouncer 序列化（先冲刷同 key pending buffer 再执行）。
 */
function shouldDebounceC2CItem(item: C2CInboundDebounceItem): boolean {
  const text = String(item.msg?.content ?? '').trim();
  if (!text) return true; // 纯附件消息（文件/图片/语音）必须开窗等待伴随文本

  // 斜杠命令：合并会破坏命令标记（rawBody 拼接后可能不以 '/' 开头）。
  // 判定走**统一契约**（`./command-intake.ts`）：只看清洗后的正文，
  // 「 /new 」这类带前导空白的命令同样算命令。
  if (
    evaluateInboundCommandIntake({
      ctx: item.ctx,
      msg: item.msg,
      source: 'current-text',
      scope: {
        chatType: 'direct',
        accountId: item.account.accountId,
        senderId: String((item.ctx.message as { senderId?: unknown } | undefined)?.senderId ?? ''),
      },
    }).candidate
  ) return false;

  // 多问题 ask_user 武装期间的文本：合并会改写答案（`[消息 i/N]` 分节体）
  // ⇒ 认领/提交必然失败。pending 期间该会话的文本**一律不合并**。
  // 会话键含 accountId（openid 是 per-account 的，跨账号同 targetId
  // 不共享 pending 记录）。
  //
  // ⚠️ 这里**只做旁路判定，不做认领/提交**：多题文本的处置在
  // `planSequentialTextCapture`（入队口）统一完成——插件直提整单答案，
  // 不再依赖框架的入站 keyed 认领。保留本旁路的意义：万一文本未被拦截层
  // 识别而原样转发框架（兜底第 3 层），它**不能被防抖合并**。
  //
  // ⚠️ 查表必须**含 resolving**（提交进行中）：那一单正在提交，文本既不能
  // 当答案收、也绝不能放行回框架（框架会拿它去认领 ⇒ 重问循环）。
  // 拦截层会先消费掉这类文本 ⇒ 正常不会走到这里；这里只是**第二道防线**
  // （附件消息等拦截层放行的形态仍可能落到防抖器）。
  const pendingMulti = findMultiQuestionEntryByConversation(
    item.account.accountId,
    'c2c',
    item.msg.replyTarget.targetId,
  );
  if (pendingMulti) {
    return false;
  }

  // 单问题 ask_user 的作答文本（PR1）：单题卡正文明确引导「直接回复」，
  // 而合并会把答案改写成 `[消息 1/N]` 分节体 ⇒ 框架认领到的答案被污染。
  // 与多问题 keyed 答案同款旁路：pending 期间该会话的文本一律不合并。
  if (findPendingSingleQuestionByConversation(item.account.accountId, 'c2c', item.msg.replyTarget.targetId)) {
    return false;
  }

  // 控制命令（stop/esc/abort/exit 等）：hasMedia 刻意传 false——框架默认
  // 策略不防抖媒体，本插件场景相反，仅借它的控制命令判定
  return shouldDebounceTextInbound({ text, cfg: item.cfg as never, hasMedia: false });
}

/**
 * 合并多条消息的 assembledBody。
 * agentBody/webBody 加 [消息 i/N] 分节头按序拼接；rawBody 按行拼接
 * （下游斜杠命令判定只看首字符，拼接后语义与首条一致——斜杠命令本身
 * 已经旁路防抖，不会进入合并路径）。
 *
 * **历史块只保留第 1 条的那一份**（2026-10-23 修复）：SDK 的 historyBuffer
 * 暴露的 `ctx.state.history` 是「不含当前消息、但含此前所有消息」的快照
 * ⇒ 第 2..N 条各自的 agentBody 里带的历史块**包含批次内的前面几条**
 * （与分节重复，消息被说两遍，且历史块重复 N 份）。第 1 条的历史块恰好
 * 是「批次开始之前」的基线，保留它、剥掉其余的即可。
 */
export function mergeAssembledBodies(list: AssembledBody[]): AssembledBody {
  if (list.length === 1) return list[0]!;
  const header = (i: number) => `[消息 ${i + 1}/${list.length}]`;
  const agentBody = list
    .map((b, i) => `${header(i)}\n${i === 0 ? b.agentBody : stripHistoryBlock(b.agentBody)}`)
    .join('\n\n');
  const webBody = list.map((b, i) => `${header(i)}\n${b.webBody}`).join('\n\n');
  const rawBody = list
    .map((b) => (b.rawBody ?? '').trim())
    .filter(Boolean)
    .join('\n');
  const systemPrompt = list.map((b) => b.systemPrompt).find((v) => v !== undefined);
  // 合批正文不是单条命令（命令旁路不进防抖）⇒ 命令候选为否、中断意图为否。
  // 作用域与来源沿用**最后一条**成员（B 的取消范围按会话键对齐）。
  const carrier = list[list.length - 1]!;
  const carrierDecision = carrier.commandDecision;
  const commandDecision: CommandIntakeDecision = {
    candidate: false,
    normalizedText: rawBody,
    abortIntent: { requested: false, sourceTrusted: carrierDecision?.trust.trusted === true },
    source: carrierDecision?.source ?? 'current-text',
    order: carrierDecision?.order ?? { receivedAtMs: Date.now() },
    trust: {
      trusted: carrierDecision?.trust.trusted === true,
      cancelEligible: false,
      reason: 'not-abort-intent',
    },
    cancellation: carrierDecision?.cancellation
      ?? defaultCancellationCapability(carrierDecision?.scope.chatType ?? 'direct'),
    scope: carrierDecision?.scope ?? { chatType: 'direct', accountId: '', senderId: '' },
  };
  return { webBody, agentBody, rawBody, systemPrompt, commandText: rawBody, commandDecision };
}

/** 剥掉 agentBody 里的 `[Chat history begins]…[Chat history ends]` 块（保留其后的 `[Current message]` 标记） */
function stripHistoryBlock(body: string): string {
  return body.replace(/\[Chat history begins\][\s\S]*?\[Chat history ends\]\n?/g, '');
}

/**
 * 合并多条消息的 ProcessedAttachments。
 * media 按消息顺序 concat（框架 media facts 顺序即用户发送顺序）；
 * URL 列表去重（同一 URL 重复推送无意义）。
 *
 * ⚠️ 不再有 `localMediaPaths`/`localMediaTypes`/`remoteMediaUrls` 平行数组
 * ——它们只为投影遗留 `Media*` 字段而存在（已随 #190 移除），且与 media
 * 数组下标不同源，一旦参与 core 的按下标合并就会串位。
 */
export function mergeProcessedAttachments(list: ProcessedAttachments[]): ProcessedAttachments {
  if (list.length === 1) return list[0]!;
  const joinLines = (parts: Array<string | undefined>) =>
    parts.filter((p): p is string => !!p && p.length > 0).join('\n');
  const concatUnique = (arrays: string[][]) => [...new Set(arrays.flat())];
  return {
    voiceText: joinLines(list.map((p) => p.voiceText)),
    imageUrls: concatUnique(list.map((p) => p.imageUrls)),
    otherInfo: joinLines(list.map((p) => p.otherInfo)),
    transcripts: list.flatMap((p) => p.transcripts),
    media: list.flatMap((p) => p.media),
  };
}

/** 单条/合并后的统一 dispatch 入口（请求级上下文取自载体消息） */
async function dispatchItem(
  item: C2CInboundDebounceItem,
  opts?: DispatchToOpenClawOptions,
): Promise<void> {
  const targetId = `qqbot:c2c:${item.msg.replyTarget.targetId}`;
  await runWithRequestContext(
    {
      accountId: item.account.accountId,
      appId: item.account.appId,
      messageId: item.msg.messageId,
      openId: item.msg.senderId,
      target: targetId,
    },
    () => dispatchToOpenClaw(item.ctx, item.msg, item.account, item.runtime, item.log, opts),
  );
}

/**
 * 构造合并载体：直接改写最后一条消息 ctx 的 state（dispatch 侧只从
 * ctx.state.assembledBody / ctx.state.processedAttachments 读取，不复制
 * ctx——上面还挂着 bot/replyTarget/log 等原语，复制丢语义）。
 * assembledBody 缺失时兜底现场组装（envelopeFormatter 正常都会产出，
 * 这里是防御路径，保证任何情况下不丢用户内容）。
 */
function buildMergedCarrier(items: C2CInboundDebounceItem[]): MiddlewareContext {
  const last = items[items.length - 1]!;
  const assembledList = items.map(
    (i) =>
      ((i.ctx.state as Record<string, unknown>).assembledBody as AssembledBody | undefined) ??
      assembleBody(i.ctx, i.msg, i.account),
  );
  const processedList = items
    .map((i) => (i.ctx.state as Record<string, unknown>).processedAttachments as ProcessedAttachments | undefined)
    .filter((p): p is ProcessedAttachments => !!p);

  const state = last.ctx.state as Record<string, unknown>;
  state.assembledBody = mergeAssembledBodies(assembledList);
  if (processedList.length > 0) {
    state.processedAttachments = mergeProcessedAttachments(processedList);
  }
  return last.ctx;
}

function settleItems(items: C2CInboundDebounceItem[]): void {
  for (const i of items) i.done?.resolve();
}

function getOrCreateDebouncer(item: C2CInboundDebounceItem, initialDebounceMs: number): Debouncer {
  const existing = debouncers.get(item.account.accountId);
  if (existing) return existing.debouncer;

  const dlog = item.log?.child('inbound-debounce');
  // onFlush 闭包晚于 debouncers.set 生效（flush 只能发生在首次 enqueue 之后），
  // 用 holder 引用避免「创建时 entry 尚未入表」的先有鸡先有蛋
  const entryHolder: { current?: { debouncer: Debouncer; keys: Set<string> } } = {};

  const debouncer = createInboundDebouncer<C2CInboundDebounceItem>({
    debounceMs: initialDebounceMs,
    serializeImmediate: true,
    // 逐条解析窗口（账号配置热更新生效；框架实现里每条新消息都会刷新 buffer 的 debounceMs）
    resolveDebounceMs: (i) => resolveC2CInboundDebounceMs(i.account, i.cfg),
    buildKey: buildC2CDebounceKey,
    shouldDebounce: shouldDebounceC2CItem,
    onFlush: (rawItems) => {
      // 同步前缀（JS 单线程，不会与并发 enqueue 交错）：
      // 1. key 清理——batch 即被冲刷的 buffer，对应 key 立即出表，
      //    防止长期运行下 entry.keys 无限累积（Sourcery 意见 7）；
      //    之后到达的同 key 消息会重新 add，语义正确。
      // 2. 到达顺序排序——中间件链并发，入队顺序 ≠ 到达顺序
      //    （Sourcery 意见 5）。排序权威 = **本地到达戳**（构造 item 时同步
      //    捕获，issue #156；平台 timestamp 是 RFC3339、官方示例精度只到秒且不保证投递顺序，
      //    仅作最后回落），
      //    与群路径同源共用 `arrival-stamp.ts`。
      const entry = entryHolder.current;
      for (const i of rawItems) entry?.keys.delete(buildC2CDebounceKey(i));
      const items = rawItems.length > 1
        ? [...rawItems].sort((a, b) => localArrivalMs(a) - localArrivalMs(b))
        : rawItems;
      // 到达顺序与入队顺序可能不同。只让最后一条续期，保留所有入站根任务。
      for (let i = 0; i < items.length - 1; i++) {
        const stopTyping = items[i]!.ctx.state.stopC2CTyping;
        if (typeof stopTyping === 'function') stopTyping('merged into another message');
      }

      // ── 取消计划（同步取出，issue #263 任务 B）──
      // 一批 flush 的项同属一个 key（buffer 按 key 攒批 / immediate 单项）。
      // 计划一旦取出，本批项的归属只由「闸门结算时的授权结论」决定；此后
      // 到达的任何事（含晚到的授权定案作用于**其他**批）不影响本批。
      const abortPlan = rawItems.length > 0
        ? takeC2CAbortPlan({ key: buildC2CDebounceKey(rawItems[0]!), refs: rawItems })
        : null;

      // admission（放行）与 completion（typing 续命）解耦（2026-10-16 修复）：
      // 框架 debouncer 的同 key 任务链持有到 onFlush 返回的 admission settle
      // 为止；而旁路消息（/stop 等控制命令、斜杠命令、keyed 答案）在 enqueue
      // 时若同 key 有 in-flight 任务会被排队等其 settle（inbound-debounce
      // 框架实现 enqueue 的 keyChains 分支）。此前 admission === completion
      // （覆盖整个 turn run），任务运行期间到达的 /stop 要等 turn 跑完才
      // dispatch——插嘴语义（c2c exclusive + abortSignal 取消旧 turn）完全
      // 失效，且挂起 ask_user 的 keyed 答案会被自己等待的 turn 死锁。
      // 现 admission 在 turn 入队框架 lane（onTurnSubmitted = 框架
      // turnAdoptionLifecycle 的 onAdopted/onDeferred/onAbandoned 任一）时
      // resolve：此时 turn 已在 lane 队列里，链及时释放，旁路立即 dispatch
      // 且必然晚于本 turn 入队，顺序确定（信号取 lane 决策而非
      // 「inboundRun 已调用」——后者到入队还有 ingest/classify/preflight/
      // resolveTurn 多个异步段，提前放行会让 /stop 抢先入队而无处可取消，
      // Sourcery 评审意见 2）。completion settle 时兜底 admit（覆盖
      // ingest 丢弃 / dispatch 抛错 / adapters 缺失——链永不悬挂）。
      // 语义对齐框架 createInboundDebounceFlush 的 admission 设计
      // （adopted/deferred/failed 任一即放行）。刻意**不用**它本身（onFlush
      // 的第 2 个参数，当前被忽略）：采用它会用框架包装的 lifecycle 替换
      // 我方传入的对象，而 dispatch.ts 刻意让同一个 lifecycle 对象同时
      // 出现在 runDispatchLifecycle 与 replyOptions.turnAdoptionLifecycle
      // 以满足框架的所有权校验（assertPreparedDispatchLifecycle）——换对象
      // 会破坏该校验。此处手搓等价语义（钩子触发 + completion 兜底），
      // 勿"简化"回去。
      let markAdmitted!: () => void;
      const admission = new Promise<void>((resolve) => {
        markAdmitted = resolve;
      });
      let admitted = false;
      const admit = () => {
        if (admitted) return;
        admitted = true;
        markAdmitted();
      };

      // 批内派发（单条直发 / 多条合并载体）——取消路径与正常路径共用同一入口
      const dispatchBatch = async (batch: C2CInboundDebounceItem[]): Promise<void> => {
        if (batch.length === 1) {
          await dispatchItem(batch[0]!, { onTurnSubmitted: admit });
          return;
        }
        const last = batch[batch.length - 1]!;
        // anchorMsgId 刻意不截短：messageId 是被动回复锚点、非 openid 语境
        // 标识符，排障时要与平台侧 msg_id 完整关联（与群入站路径同口径）
        dlog?.info(
          `[inbound-debounce] merged ${batch.length} c2c messages sender=${shortId(last.msg.senderId)} anchorMsgId=${last.msg.messageId}`,
        );
        await dispatchItem({ ...last, ctx: buildMergedCarrier(batch) }, { onTurnSubmitted: admit });
      };

      const completion = (async () => {
        try {
          // ── 私聊中断取消（issue #263 任务 B）──
          // 本批含「中断之前到达的普通消息」⇒ 先过授权闸门（有界：每条
          // 中断记录自带 authTimeoutMs 超时兜底，绝不悬挂）。闸门期间
          // admission 不 resolve ⇒ 同 key 任务链持有（中断请求本身排在链上）
          // ⇒ 被取消项**先于中断**结算，中断不会被「已提交的旧消息」抢先，
          // 也不会先提交可取消的普通消息；中断转交的延迟上界 = 授权等待
          // 上限（默认 5s，有界）——绝不等待模型回答。
          // 闸门结算后：未授权 / 异常 / 超时 ⇒ 取消集合为空 ⇒ 照常派发
          // （fail-closed，不删消息、不伪造回执）；有取消 ⇒ 被取消项的
          // 等待者立即释放、剩余项照常提交；无剩余项 ⇒ 不 dispatch。
          // 过了这一段（dispatchBatch 启动）即进入框架派发链——不可再撤回。
          if (abortPlan) {
            await abortPlan.gate;
            const cancelled = abortPlan.resolve();
            if (cancelled.size > 0) {
              const remaining = items.filter((i) => !cancelled.has(i));
              settleItems(items.filter((i) => cancelled.has(i)));
              dlog?.info(
                `[inbound-debounce] c2c abort cancelled ${cancelled.size} pending message(s)`
                  + ` sender=${shortId(items[items.length - 1]!.msg.senderId)} remaining=${remaining.length}`,
              );
              if (remaining.length === 0) return; // 无剩余项 ⇒ 不 dispatch（finally 兜底 settle/admit）
              await dispatchBatch(remaining);
              return;
            }
          }
          await dispatchBatch(items);
        } finally {
          // 派发结束后统一释放所有消息，包括防抖链继承的根任务
          settleItems(items);
          admit();
        }
      })();
      // 登记在途 completion（已 catch，永不 reject）供退出冲刷第二段等待
      // （flushAllC2CInboundDebouncers）；settle 后自移除，防长期运行累积。
      // 派生 promise 不影响 completion 本身的 rejection 传播（runFlush 自会
      // catch → onError），也不产生 unhandled rejection。
      const tracked = completion.catch(() => {});
      activeCompletions.add(tracked);
      void tracked.finally(() => activeCompletions.delete(tracked));
      return { admission, completion };
    },
    onError: (err, items) => {
      const first = items[0];
      dlog?.error(
        `c2c debounce flush failed (${items.length} items, first msgId=${first?.msg.messageId ?? '?'}): ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
      // flush 失败也必须放行完成信号，否则 handleMessage 永久挂起
      settleItems(items);
    },
    onCancel: (items) => {
      // 防御路径：cancelKey（当前无调用方）导致的丢弃，同样放行信号
      settleItems(items);
    },
  });
  const entry = { debouncer, keys: new Set<string>() };
  entryHolder.current = entry;
  debouncers.set(item.account.accountId, entry);
  return debouncer;
}

/**
 * 文本作答拦截（多题顺序发题）。
 *
 * 多题 pending 武装期间，用户**直接回复的文本**被消费为答案，**不转发
 * 框架**（仓库主人拍板的红线再界定：窗口内文本即作答意图——框架侧对
 * 单条 partial 答案只会拒收重问，转发没有意义）。
 *
 * **三种文本形态**（判据只看形态，不猜内容语义）：
 *
 * | 形态 | 判据 | 动作 |
 * |---|---|---|
 * | **整单** | 行数 = 题数、题号 1..N 顺序、每行 `N: 值` | 用文本里的值**覆盖全部答案**；全部答齐 ⇒ 组合 + 提交；未答齐 ⇒ 更新答案 + 续发当前题卡 |
 * | **形态错误** | 含「题号:」行但不满足整单形态 | 回执「格式不对」+ **保持 pending 武装**；不改答案、不提交 |
 * | **本题答案** | 不含题号行（单行或多行，多行压平成一行） | 记为**当前题**答案；末题 ⇒ 组合 + 提交，否则续发下一题卡 |
 *
 * **同步规划、异步执行**：本函数必须完全同步返回（决策 + 状态推进），
 * 出站（续卡/回执）封装成 thunk 交给调用方 await——enqueue 的
 * 「防抖器同步注册」时序不能被任何 await 打断（调用方在同一宏任务里
 * 就可能 flushAll，注册被推迟到微任务后 = 冲刷扑空、消息滞留缓冲）。
 *
 * 分支（返回 null = 不接管，走原路径）：
 * - 纯附件 / 斜杠命令 / 无 pending → null
 *   （附件走原路径；斜杠是逃生通道）；
 * - pending 已终态（已提交 / 已被框架结束）→ null（文本照旧转发框架）；
 * - pending **提交进行中**（resolving）→ **消费** + 回执「正在提交，请稍候」
 *   （这一单正在提交：既不能当答案收，也**绝不转发框架**——框架会拿它去
 *   认领 ⇒ partial 拒收 + 重问循环）。
 *
 * 提交红线：提交走框架官方认领通道（`claimPendingAgentQuestionAnswer`），
 * 插件只**搬运**用户真实作答，不代替用户作答、不合成入站消息。
 */
function planSequentialTextCapture(params: {
  ctx: MiddlewareContext;
  msg: QQBotInboundMessage;
  account: ResolvedQQBotAccount;
  log?: PluginLogger;
}): { capture: () => Promise<void>; decision: CommandIntakeDecision } | null {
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

/**
 * ask_user 顺序题的文本捕获计划（内部实现，返回实际动作 thunk）。
 */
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
  // 只处理**顺序发题**形态（c2c）：群聊 legacy 路径的文本不走「当前题
  // 答案」语义（它靠确认卡的客户端代发提交）。
  if (stateBefore.mode !== 'sequential') return null;

  // ── 提交进行中（resolving）──
  // 这一单正在提交（框架认领 await 未返回）⇒
  // - **不能当答案收**：这一单的答案已经定稿，用户的补充会覆盖它；
  // - **更不能放行回框架**：框架侧挂起记录还在，会拿这条文本去认领 ⇒
  //   partial 拒收 + 重问循环（正是本机制要消灭的场景）。
  // ⇒ 消费掉 + 回执「正在提交，请稍候」（用户稍后重发即可）。
  //
  // 窗口不是毫秒级：认领挂死时长达 20s（`question-submit.ts` 的超时），
  // 而那正是用户最可能发「怎么没反应？」的时候 ⇒ 必须拦住。
  if (pending.resolving) {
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
    // 防御：上面已按 `pending.resolving` 拦过一次，这里是并发兜底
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

/**
 * 单问题 ask_user 的**文本作答直提**拦截（仅 c2c）。
 *
 * ── 为什么 ─────────────────────────────────────────────────────────
 * 单题卡正文明确引导「直接回复」作答，但插件此前只把这条文本原样转发框架，
 * 「答案认领」完全依赖框架入站认领——而框架认领链路有多个会**静默失败**
 * 的闸门（requester principal / tool-authority 指纹、messageInjectionDisposition、
 * 无挂起记录等）。一旦不满足，答案被排队到挂起的 ask_user run 之后 ⇒
 * ask 一直挂到超时（默认 15min），用户收不到任何反馈。
 *
 * 改成与多题同款的**插件直提**：`claimPendingAgentQuestionAnswer({ sessionKey, text })`
 * ——确定性、已验证可用（多题 sequential 形态在用）。插件只**搬运**用户
 * 真实文本（**原样**，不压平不改写——单题框架侧整条文本即答案），不合成
 * 入站消息、不代替用户作答。
 *
 * ── 结果 → 动作（语义表）─────────────────────────────────────────
 * - `submitted` ⇒ `markSingleQuestionResolved`，**不发任何回执**（助手会
 *   自己续跑说话）；
 * - `invalid` ⇒ 回执「答案没被接受」+ **保持 pending 武装**（可重答、按钮
 *   仍可用），**不转发框架**；
 * - 提交进行中（in-flight 锁）⇒ **消费掉** + 回执「请稍候」，**绝不转发
 *   框架**（转发了会排进挂起 run 的 followup 队列，重新制造死锁）；
 * - `already-resolved` / `error` / `unsupported` ⇒ **不吞消息**：
 *   回落原路径转发框架（`dispatchToOpenClaw`，`runWithRequestContext` 包裹），
 *   `log.warn` 留痕；回落时**不清 pending**（dispatch 起点既有逻辑清）；
 *   认领**超时**除外——结果未知（底层 claim 仍可能成功）⇒ 不转发、释放锁、
 *   保持 pending 武装、回执请重试（防同一答案被处理两次）。
 *
 * **同步规划、异步执行**：决策 + 状态推进（含 in-flight 锁——必须在任何
 * await 之前取）完全同步；出站 / 提交 / 回落封装成 thunk。形态对齐
 * `planSequentialTextCapture`（防抖器同步注册时序不能被打断）。
 *
 * 接管条件（全部满足）：文本非空；无附件；非命令候选（斜杠命令是逃生
 * 通道）；pending 单题在场**且带 sessionKey**；无多题 pending。
 */
function planSingleQuestionTextCapture(params: {
  ctx: MiddlewareContext;
  msg: QQBotInboundMessage;
  account: ResolvedQQBotAccount;
  runtime: PluginRuntime;
  log?: PluginLogger;
}): { capture: () => Promise<void>; decision: CommandIntakeDecision } | null {
  const { ctx, msg, account, runtime, log } = params;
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

/**
 * 单题文本直提计划（内部实现，返回实际动作 thunk）。
 */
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

  // 多题 pending 在场 ⇒ 多题拦截层已经接管（或旁路），单题捕获不介入。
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
  // **必须先于归属 / 窗口判定**：in-flight 期间一律消费掉 + 回执「请稍候」，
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
  // 私聊默认 `dmScope = main`：不同用户共用 sessionKey。同 session 已登记
  // 新题（别人的 Q2）时，本条陈旧 pending 必须让位——索引不指向自己 ⇒
  // 不接管（直提会按 sessionKey 查表命中别人的题）。
  if (!isPendingAskUserSessionOwner(pending.sessionKey, pending.questionId)) return null;

  // ── 直提资格窗口（评审 1b）──
  // 框架默认问题超时 900s（`normalizeQuestionTimeoutSeconds` 的 clamp 默认值）；
  // 超窗后框架侧该题大概率已结束、同 session 可能已换成别人的新题 ⇒
  // 不接管，走原路径转发（框架自己的入站认领闸门自行裁决）。
  if (Date.now() - state.registeredAtMs > SINGLE_QUESTION_CLAIM_WINDOW_MS) {
    dlog?.debug(
      `[question] single text answer skipped: claim window elapsed id=${pending.questionId} msgId=${msg.messageId}`,
    );
    return null;
  }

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

/**
 * c2c 入站消息入防抖队列。
 *
 * 返回 true = 已接管（进缓冲区，或旁路的立即 dispatch 已在内部完成）；
 * 返回 false = 未接管（防抖关闭或非 c2c 消息），调用方走原直发路径。
 * 注意：返回 true 时本函数阻塞至该项所在 batch 的 dispatch 完成
 * （见模块头「入队 await 语义」），调用方的中间件链（含 typing 续期）
 * 据此活到 turn 结束。
 */
export async function enqueueC2CInboundMessage(
  ctx: MiddlewareContext,
  msg: QQBotInboundMessage,
  account: ResolvedQQBotAccount,
  runtime: PluginRuntime,
  log?: PluginLogger,
): Promise<boolean> {
  if (msg.replyTarget?.scope !== 'c2c') return false;

  // ── 文本作答拦截（多题顺序发题）──
  // 多题 pending 武装期间，用户的直接文本回复被消费为答案，**不转发框架**
  // （仓库主人拍板的红线再界定：窗口内文本即作答意图）。必须在
  // debounceMs 判定之前——防抖开/关配置行为一致。决策与状态推进同步完成
  // （planSequentialTextCapture 不得含 await——防抖器的同步注册时序不能被
  // 打断），出站在 thunk 里异步执行。
  const textCapture = planSequentialTextCapture({ ctx, msg, account, log });
  if (textCapture) {
    // 捕获成功 ⇒ 这条文本是交互答案（来源 `interaction-answer`）：判定结论
    // 随捕获一起产出（`textCapture.decision`），B 可据此排除答案里的
    // `stop` / `/xxx`——答案不是用户在下令。
    await textCapture.capture();
    return true; // 已接管（记答案 + 续卡 / 提交 / 引导 / 回执）
  }

  // ── 文本作答直提（单题，仅 c2c）──
  // pending 单题在场且带 sessionKey ⇒ 用户直接回复的文本经框架官方认领
  // 通道提交（`claimPendingAgentQuestionAnswer`），不转发框架（多题拦截层
  // 优先——上面已 return）。失败语义里非消费类结果回落原路径转发（不吞
  // 消息）。同样必须在 debounceMs 判定之前、同步规划。
  const singleCapture = planSingleQuestionTextCapture({ ctx, msg, account, runtime, log });
  if (singleCapture) {
    await singleCapture.capture();
    return true; // 已接管（提交 / 回执 / 回落转发）
  }

  const cfg = (getAdapters(runtime).getConfig?.() ?? {}) as Record<string, unknown>;
  const debounceMs = resolveC2CInboundDebounceMs(account, cfg);
  // 本地到达戳必须在**同步段**捕获（构造 item 时、任何 await 之前）——
  // 注册到防抖器之前不允许 await（PR #155 群路径同款教训：晚捕获会让
  // 并发入队按「恢复顺序」而非「到达时刻」打戳 ⇒ 排序错，issue #156）
  const item: C2CInboundDebounceItem = {
    ctx,
    msg,
    account,
    runtime,
    log,
    cfg,
    receivedAtMs: captureLocalArrivalMs(ctx),
  };
  const key = buildC2CDebounceKey(item);

  if (!(debounceMs > 0)) {
    // 防抖中途被禁用：先冲刷该发送者的 pending buffer 再交还调用方直发，
    // 否则旧 buffer 晚于新消息 flush，消息乱序且新 turn 可能被旧 turn 打断
    const entry = debouncers.get(account.accountId);
    if (entry) await entry.debouncer.flushKey(key);
    return false;
  }

  // ── 私聊中断取消（issue #263 任务 B）：同步分类与台账登记，零 await ──
  // 必须在 debouncer.enqueue 之前：旁路项（中断/命令/答案）的 enqueue 同步
  // 前缀就会冲刷旧 buffer，onFlush 必须能看到本次中断的登记与全部待提交项。
  // 判据只来自统一契约（`./command-intake.ts`），不自写触发词表：
  // - 来源按 dispatch 同款口径归类（`resolveCommandIntakeSource`）——单题
  //   ask_user 待答期间的文本是交互答案（答案里的 "stop" 不是用户在下令，
  //   不得触发取消）；命令候选仍是命令（答题期间 /new 照常可用）；
  // - 多题 ask_user 的文本已被上方 `planSequentialTextCapture` 拦截，不会
  //   走到这里；顺序题答案来源同单题口径。
  // - 中断触发词按契约（SDK `isAbortRequestText` 全量清单）判定，此类消息
  //   必然旁路（控制命令不防抖）⇒ 走 `registerC2CAbortRequest`：同步登记
  //   + 异步授权（不 await，结算在冲刷阶段的闸门里等，有界）。
  // - 将进缓冲区的普通项逐条登记（accountId + senderId + 到达序 + 仅
  //   ordinary 类别可被取消）；旁路但非中断的项（命令/答案）不登记。
  // 防抖关闭的分支已在上方 return：关闭时不登记——旧 buffer 的冲刷不该被
  // 「同时到达的中断」取消（先冲刷再直发是既有降级语义，中断本身经
  // 调用方直发路径转交框架）。
  {
    const senderId = String((ctx.message as { senderId?: unknown } | undefined)?.senderId ?? '');
    const abortScope: CommandScope = {
      chatType: 'direct',
      accountId: account.accountId,
      senderId,
    };
    const probe = evaluateInboundCommandIntake({
      ctx,
      msg,
      source: 'current-text',
      scope: abortScope,
      receivedAtMs: item.receivedAtMs,
      cancellationCapability: C2C_ABORT_CANCELLATION_CAPABILITY,
    });
    const intakeSource = resolveCommandIntakeSource({
      chatScope: 'c2c',
      hasPendingSingleQuestion: findPendingSingleQuestionByConversation(
        account.accountId,
        'c2c',
        msg.replyTarget.targetId,
      ) !== undefined,
      isCommandCandidate: probe.candidate,
    });
    const abortDecision: CommandIntakeDecision = intakeSource === probe.source
      ? probe
      : evaluateInboundCommandIntake({
          ctx,
          msg,
          source: intakeSource,
          scope: abortScope,
          receivedAtMs: item.receivedAtMs,
          cancellationCapability: C2C_ABORT_CANCELLATION_CAPABILITY,
        });
    const abortSeq = nextC2CAbortSeq();
    const { kind, abortRequested } = classifyC2CAbortItem(abortDecision);
    if (shouldDebounceC2CItem(item)) {
      // 将进缓冲区（普通文本 / 纯附件）：逐项登记，等待冲刷阶段的取消判定
      trackC2CAbortPendingItem({
        key,
        ref: item,
        seq: abortSeq,
        receivedAtMs: item.receivedAtMs,
        kind,
      });
    } else if (abortRequested) {
      // 中断请求（旁路）：登记 + 启动异步授权（本函数不 await；
      // 授权事实读 ctx.state 的准入结论，不凭空构造）
      const targetId = `qqbot:c2c:${msg.replyTarget.targetId}`;
      registerC2CAbortRequest({
        key,
        accountId: account.accountId,
        senderId,
        seq: abortSeq,
        receivedAtMs: item.receivedAtMs,
        decision: abortDecision,
        ctx: {
          Provider: 'qqbot',
          Surface: 'qqbot',
          From: targetId,
          To: targetId,
          AccountId: account.accountId,
          SenderId: senderId,
          ChatType: 'direct',
        },
        cfg,
        channelAdmission: readChannelAdmission(ctx),
        cancellationCapability: C2C_ABORT_CANCELLATION_CAPABILITY,
        log,
      });
    }
  }

  let resolveDone!: () => void;
  const done: ItemDone = {
    promise: new Promise<void>((resolve) => {
      resolveDone = resolve;
    }),
    resolve: resolveDone,
  };
  item.done = done;

  const debouncer = getOrCreateDebouncer(item, debounceMs);
  debouncers.get(account.accountId)!.keys.add(key);

  if (!announced.has(account.accountId)) {
    announced.add(account.accountId);
    log
      ?.child('inbound-debounce')
      ?.info(`[inbound-debounce] c2c inbound debounce armed (debounceMs=${debounceMs}, sliding window, framework cap ×5)`);
  }

  await debouncer.enqueue(item);
  await done.promise;
  return true;
}

/**
 * 进程退出前强制冲刷全部 pending 缓冲。
 *
 * 框架 debouncer 的 drain() 只等待在途任务、不冲刷 pending buffer
 * （buffer 的 flush timer 是 unref 的，退出时永不触发）——必须对每个
 * 活跃 key 显式 flushKey 才能把窗口内的消息发出去。
 *
 * 两段式等待（Sourcery 评审意见 1，2026-10-16 二轮）：
 * 1. 逐 key flushKey——onFlush 的 admission 在 lane 决策时 resolve，
 *    故这一段等到「全部 pending 消息已 dispatch 且 turn 已入 lane 队列」；
 * 2. 等待全部在途 completion（activeCompletions，含完整 dispatchToOpenClaw
 *    = 整个 turn run）——退出宽限内能跑完的 turn 把回复发完再退，不因
 *    admission 提前放行而丢已提交 turn 的回复。
 * 两段都在调用方的有界封顶之内（runtime.ts shutdown ≤1.5s，二次信号
 * 幂等、超时定时器兜底强退）——不会无界等 turn（Ctrl+C 卡死是刻意
 * 拒绝的），defer 的 turn 后台继续属于既有语义。
 */
export async function flushAllC2CInboundDebouncers(): Promise<void> {
  // 先冲刷 pending buffer（第一段：等到 lane 决策）。冲刷触发的 onFlush
  // 在 admission resolve 前已同步登记 completion，故第二段的快照必然包含
  await Promise.allSettled(
    [...debouncers.values()].flatMap(({ debouncer, keys }) =>
      [...keys].map((key) => debouncer.flushKey(key)),
    ),
  );
  // 第二段：等在途 dispatch 的 completion（turn 跑完或失败）
  await Promise.allSettled([...activeCompletions]);
}

/** 测试用：清空 debouncer 注册表与一次性公告标记 */
export function resetC2CInboundDebouncersForTest(): void {
  debouncers.clear();
  announced.clear();
  activeCompletions.clear();
}

/**
 * 仅测试观察入口（纯透传，照 ingress-batcher 的 `_getEffectGuardForTest`
 * 先例）：取（或建）账号的 c2c 防抖器对象本身。供双实例守卫测试
 * （tests/inbound-group-state-shared.test.ts）断言两个模块实例拿到的是
 * 同一防抖器（sharedState 共享注册表）。构造期不启动任何定时器
 * （框架 debouncer 的计时在 enqueue 时才开始），测试进程可正常退出。
 */
export function _getC2CDebouncerForTest(accountId: string, initialDebounceMs = 3000): Debouncer {
  return getOrCreateDebouncer(
    {
      ctx: {} as MiddlewareContext,
      msg: { senderId: 'test-sender' } as QQBotInboundMessage,
      account: { accountId } as ResolvedQQBotAccount,
      runtime: {} as PluginRuntime,
      cfg: {},
      receivedAtMs: 0,
    },
    initialDebounceMs,
  );
}
