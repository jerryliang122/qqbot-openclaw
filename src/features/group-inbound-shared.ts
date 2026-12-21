/**
 * 群入站共享判定与容量常量——durable 路径（`ingress-payload.ts` /
 * `ingress-batcher.ts`）的**唯一事实源**。
 *
 * 历史上曾与群内存合批路径（`group-merge.ts`）共用（PR #71 引入内存合批、
 * #107 落地持久化队列时两条路径共享这些判定）；该内存合批回落路径已按
 * issue #153（PR-B）整体删除——持久化入站不可用时群消息直发交框架会话
 * 队列，不再回落第二套内存合批。
 *
 * ⚠️ 本模块**不得** import `./ingress-*`、`../dispatch/`（那是环的来向，
 * `ingress-batcher` 静态 import 本模块；`dispatch` 又经 gateway 链回引
 * features）。守卫：`tests/group-inbound-shared.test.ts` 的零依赖反向锁。
 *
 * ## 导出清单
 *
 * - `isBypassGroupItem`：群入站旁路判定（斜杠命令 / 控制命令 / ask_user
 *   keyed 答案 / stt·fallback 来源语音不参与合批，单独成轮）——由
 *   `ingress-payload.ts` 在入队时调用，结论冻结进载荷（`payload.bypass`）；
 * - `buildIngressParticipants`：channelIngress 多参与者清单（到达序去重、
 *   载体 sender 末位）——由 `ingress-batcher.ts` 组批时调用；
 * - `DEFAULT_GROUP_MERGE_MAX_BATCH_SIZE` / `GROUP_MERGE_MAX_BODY_CHARS`：
 *   批次条数与正文字符的容量上限（历史命名保留，未随内存合批路径更名）。
 */
import type { MiddlewareContext, QQBotInboundMessage } from '@tencent-connect/qqbot-nodejs';
import { shouldDebounceTextInbound } from 'openclaw/plugin-sdk/channel-inbound';
import type { ProcessedAttachments } from '../middleware/attachment.js';
import { evaluateInboundCommandIntake } from './command-intake.js';
import { findPendingMultiQuestionByConversation } from './question-helpers.js';

/** 批次条数上限（超出丢弃较早的消息） */
export const DEFAULT_GROUP_MERGE_MAX_BATCH_SIZE = 10;
/** 合并正文字符上限（超出按丢弃规则处理，防上下文膨胀） */
export const GROUP_MERGE_MAX_BODY_CHARS = 8000;

/**
 * 旁路判定：返回 true 表示**不参与合批**（必须单独成轮）。
 *
 * **单一事实源**：durable 路径（features/ingress-payload.ts 的
 * buildIngressPayload）消费本函数——历史上曾与内存合批路径共用（两处
 * 各写一份必然漂移，漂移后"合批路径能吃、持久化路径不能吃"这类差异会以
 * 命令失效/答案认领失败的形式暴露出来）；内存合批路径已按 #153 删除。
 *
 * ⚠️ 判定必须在**入队时**做（活状态：pending question store 是进程内的、
 *  附件是活对象），结果冻结进载荷——合批发生在 claim 之后。
 */
export function isBypassGroupItem(params: {
  ctx: MiddlewareContext;
  msg: QQBotInboundMessage;
  accountId: string;
  groupOpenid: string;
  cfg: Record<string, unknown> | undefined;
}): boolean {
  const { ctx, msg, accountId, groupOpenid, cfg } = params;

  // 斜杠命令：合并会破坏命令标记（rawBody 拼接后可能不以 '/' 开头）。
  // 判定走**统一契约**（`./command-intake.ts`）：只看**清洗后**的正文，且只认
  // 「平台确认的本机器人提及被剥离后」的规范化正文——平台原文、引用内容、
  // 全角斜杠一律不参与判定（此前这里同时看 rawText 与 sanitizedText 两个
  // 文本，平台原文以 '/' 开头也会旁路 ⇒ 引用里的命令被当成真命令）。
  if (
    evaluateInboundCommandIntake({
      ctx,
      msg,
      source: 'current-text',
      scope: {
        chatType: 'group',
        accountId,
        senderId: String((ctx.message as { senderId?: unknown } | undefined)?.senderId ?? ''),
        groupId: groupOpenid,
      },
    }).candidate
  ) return true;

  // 控制命令（stop/esc/abort/exit 等）：hasMedia 刻意传 false——框架默认策略
  // 不防抖媒体，本插件场景相反，仅借它的控制命令判定
  const text = String((ctx.message as { content?: string } | undefined)?.content ?? '').trim()
    || String(msg?.content ?? '').trim();
  if (text && !shouldDebounceTextInbound({ text, cfg: cfg as never, hasMedia: false })) return true;

  // 多问题 ask_user 的 keyed 答案文本（群聊 legacy 路径）：合并会改写答案、
  // 认领失败。会话键含 accountId（openid 是 per-account 的）
  if (findPendingMultiQuestionByConversation(accountId, 'group', groupOpenid)) {
    return true;
  }

  // stt/fallback 来源语音：真实音频语义，独立成轮；平台转写语音=纯文本可合批
  // （2026-11-01 修复：任何语音都旁路会在忙时拆散批次——语音单独成 turn、
  // 且 SDK 对旁路项先冲刷 pending buffer 再单独发，把已攒的文本批也拆了）
  const processed = ctx.state.processedAttachments as ProcessedAttachments | undefined;
  if (processed && needsStandaloneVoiceTurn({ ctx })) return true;

  return false;
}

/**
 * 该条语音是否需要独立成轮：仅 stt / fallback 来源——stt 有真实本地音频
 * （时长、框架媒体理解在跑），fallback 是占位文本且媒体 fact `transcribed:false`
 * （框架可能自行尝试音频理解）。**平台转写（全部 transcript source==='asr'）
 * 已是纯文本**（正文含全文、媒体 fact 为 transcribed:true 的惰性引用——框架
 * 不产 prompt 媒体注记、不二次转写），按普通文本参与合批。
 *
 * 框架 `requiresIndividualCollectDrain` 的 `currentInboundAudio` 约束作用于
 * 框架队列**多个 pending item 之间**的 collect 合批；插件把一批消息合成一条
 * turn 只会减少队列 item 数，不触发该路径——按来源收窄旁路不与框架冲突。
 */
function needsStandaloneVoiceTurn(item: { ctx: MiddlewareContext }): boolean {
  const processed = item.ctx.state.processedAttachments as ProcessedAttachments | undefined;
  if (!processed) return false;
  return processed.transcripts.some((t) => t.source !== 'asr');
}

/**
 * 构造 channelIngress 多参与者清单：按到达序去重，**载体 sender 强制排最后**
 * （core 契约：证据数组末项的 rawPrincipalRef 必须等于 buildContext 的
 * `sender.id`，即载体；非末项用各自的 stableId）。载体 sender 若已在列表中，
 * 只保留末位那一项（数组内不重复出现）。
 *
 * 清单只存 openid、不打日志；如需日志一律走 `shortId()`。
 */
export function buildIngressParticipants(
  senderIds: readonly string[],
  carrierSenderId: string | undefined,
): string[] {
  const seen = new Set<string>();
  const participants: string[] = [];
  for (const id of senderIds) {
    if (typeof id !== 'string' || !id || id === carrierSenderId || seen.has(id)) continue;
    seen.add(id);
    participants.push(id);
  }
  if (typeof carrierSenderId === 'string' && carrierSenderId) {
    participants.push(carrierSenderId);
  }
  return participants;
}
