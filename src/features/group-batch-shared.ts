/**
 * 群合批的**容量裁剪与唤醒判定**——durable 持久化路径与内存回落路径共用的
 * 单一事实源（issue #147 B1）。
 *
 * ## 为什么单独成模块（无环共享）
 *
 * 群消息合批有两条路径：
 * - **durable 持久化路径**（`ingress-batcher.ts`）：条目是入队时冻结的载荷
 *   快照（`QQBotIngressPayload`，见 `ingress-payload.ts`）；
 * - **内存回落路径**（`group-merge.ts`）：条目是活上下文（`GroupMergeItem`，
 *   `ctx.state` / `msg` 仍在手）。
 *
 * 两条路径此前各持一份 `trimToCapacity` 与 `isExplicitlyWoken`——同义、但
 * 引用面不等价（payload 快照字段 vs 活 ctx/msg 字段），两份实现必然漂移。
 * 本模块把**判定管线**收成一份；各路径保留自己的**适配映射**（快照/活字段
 * → 本模块的窄入参），与 `arrival-stamp.ts`（本地到达戳）、
 * `group-merge-window.ts`（合批窗口）的无环下沉同款。
 *
 * ## canonical 语义 = durable 快照侧
 *
 * - **正文体量 = 平台原始正文**（`msg.content` 的快照——durable 载荷的
 *   `rawContent`，由 `buildIngressPayload` 以 `String(msg.content ?? '')`
 *   冻结）+ 语音转写全文（`voiceText`）+ 其他附件描述（`otherInfo`）。
 *   **不是清洗后正文**（`ctx.message.content` / 载荷 `content`——那是
 *   mention 清洗后的投影，体量口径不取它）。
 * - **唤醒判定的 mention 状态读快照口径**（`ctx.state.mention` 的
 *   wasMentioned / implicit；durable 是入队时冻结的 `payload.mention`，
 *   内存路径 flush 时读的活 `ctx.state.mention` 与快照同值——缓冲期间
 *   无人改写）。
 *
 * ## 零依赖（无环的前提）
 *
 * 本模块**不得 import 任何相对路径模块**——包括 `ingress-*`、
 * `group-merge.ts`（那是环的来向）、`room-event.ts`（`resolveWakeDecision`）
 * 与 `utils/mention.ts`（`detectEventMention`）。由此：
 * - 事件级 @ 判定（`eventMentioned`）由调用点经 `utils/mention.ts` 的
 *   `detectEventMention` 计算后传入（该工具保持单一实现）；
 * - 唤醒布尔管线在本模块内联，其布尔结论与 `room-event.ts`
 *   `resolveWakeDecision(...).wasMentioned` **逐输入一致**——由
 *   `tests/group-batch-shared.test.ts` 的全组合矩阵锁定：改
 *   `resolveWakeDecision` 的布尔语义时矩阵必红，不会静默漂移。
 *   `resolveWakeDecision` 本体仍是门控 / 入站分类 / body 组装的唯一口径
 *   来源，本模块不替代它，只收**两条合批路径**的成员级判定。
 */

/** 正文体量的窄入参（canonical = durable 快照侧：平台原始正文） */
export interface GroupBatchBodySizeInput {
  /** 平台原始正文（durable：`payload.rawContent`；内存：`msg.content`） */
  rawContent?: string | undefined;
  /** 语音转写全文（`processedAttachments.voiceText`） */
  voiceText?: string | undefined;
  /** 其他附件描述（`processedAttachments.otherInfo`） */
  otherInfo?: string | undefined;
}

/**
 * 单条消息的正文体量：**平台原始正文** + 语音转写全文 + 其他附件描述。
 *
 * 正文取与 `buildIngressPayload` 冻结 `rawContent` 同款 `String(?? '')`
 * 口径；语音转写（平台 ASR 参与合批后可达数百上千字）与附件描述随
 * buildUserContent 进合并正文，必须计入——漏计会让批次超过 maxBodyChars
 * 上限。（Images 等 dynamicCtx 元数据行沿现状不计。）
 */
export function groupBatchBodySizeOf(input: GroupBatchBodySizeInput): number {
  return (
    String(input.rawContent ?? '').length +
    (input.voiceText?.length ?? 0) +
    (input.otherInfo?.length ?? 0)
  );
}

/**
 * 按容量上限裁剪批次：保留**最新**的消息，超限的较早消息被丢弃。
 *
 * 两个上限同时生效：条数 `maxBatchSize`、正文字符 `maxBodyChars`（一批
 * N 条各接近 QQ 单条 5000 字上限时，agentBody 可膨胀到数万字）。以消息
 * 正文体量作代价度量，从最新往最旧累加，加入下一条会超限时停止；
 * **单条超限的消息仍会保留**（不因超上限而整批丢弃）。
 * `maxBodyChars <= 0` ⇒ 字数上限不生效（只按条数裁）。
 *
 * 条目类型泛型——durable（`BatchMember`）与内存（`GroupMergeItem`）各自
 * 传入 `bodySizeOf` 适配映射（内部用 `groupBatchBodySizeOf` 投影各自的
 * 数据面）。
 */
export function trimGroupBatchToCapacity<T>(params: {
  items: readonly T[];
  maxBatchSize: number;
  maxBodyChars: number;
  bodySizeOf: (item: T) => number;
}): { kept: T[]; dropped: number } {
  const keptReversed: T[] = [];
  let total = 0;
  for (let i = params.items.length - 1; i >= 0; i -= 1) {
    if (keptReversed.length >= params.maxBatchSize) break;
    const size = params.bodySizeOf(params.items[i]!);
    if (params.maxBodyChars > 0 && keptReversed.length > 0 && total + size > params.maxBodyChars) break;
    keptReversed.push(params.items[i]!);
    total += size;
  }
  const kept = keptReversed.reverse();
  return { kept, dropped: params.items.length - kept.length };
}

/** 唤醒判定的窄入参（canonical = durable 快照侧：载荷快照的 mention 状态） */
export interface GroupBatchWakeInput {
  /** 快照的 mention 状态（durable：`payload.mention`；内存：`ctx.state.mention`） */
  mentionState?: { wasMentioned?: boolean; implicit?: boolean } | undefined;
  /** 快照的称呼唤醒判定（durable：`payload.nameMentioned`；内存：`ctx.state.nameMentioned`） */
  nameMentioned?: boolean | undefined;
  /**
   * 事件级 @ 判定（`GROUP_AT_MESSAGE_CREATE` / `mentions[].is_you`）——
   * 调用点经 `utils/mention.ts` 的 `detectEventMention` 计算后传入；
   * 本模块零依赖、不自算。
   */
  eventMentioned: boolean;
}

/**
 * 该条消息是否"明确在叫 bot"（@ / 事件级 @ / 引用 bot / 称呼唤醒）。
 *
 * 管线与两条路径此前的实现逐字同构：事件级 @ 并入 wasMentioned 后，按
 * `mention` → `quote-bot`（implicit）→ `name-pattern` 的优先链出布尔结论。
 * 该布尔结论与 `room-event.ts` `resolveWakeDecision(...).wasMentioned`
 * 逐输入一致（全组合矩阵测试锁定）。
 */
export function isGroupBatchExplicitlyWoken(input: GroupBatchWakeInput): boolean {
  const wasMentioned = input.mentionState?.wasMentioned === true || input.eventMentioned;
  if (wasMentioned) return true;
  if (input.mentionState?.implicit === true) return true;
  if (input.nameMentioned === true) return true;
  return false;
}
