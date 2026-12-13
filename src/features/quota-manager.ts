/**
 * QQBot 被动回复配额管理（反应式模型，2026-11-03）
 *
 * 平台事实（**单账号、单群、被动回复**场景的探针实测，不是普遍结论）：
 * - 2026-11-02 探针：官方文档写「单聊 4 次/msg_id、群 5 次/msg_id」，但
 *   **平台并不执行**——同一 msg_id 连发 25 次被动回复全部送达，25s 慢速
 *   间隔复测同样全过；typing（msg_type=6）也不占回复额度（20 次 typing +
 *   5 次回复全过）。
 * - 2026-12-13 复测（单账号、单群、被动回复）：次数上限仍不执行——单聊
 *   10 次、群 13 次被动回复全部成功。
 * - 2026-12-13 实测 msg_id 时效窗口（**推翻旧文档口径**）：
 *   - 群锚点：T+40/50/55/58/59/60min 全部 HTTP 200 且返回消息 id；
 *     **T+61min 返回 HTTP 400 / err_code 40034036**
 *     （"消息发送失败，回复的msgid已经过期,不能回复"）⇒ 群窗口 = 精确 60 分钟。
 *   - 单聊锚点：T+327min 仍 HTTP 200 ⇒ **平台不执行单聊有效期**
 *     （本地仍按 60 分钟窗口预检，属保守取值，不是平台事实）。
 *   - 旧文档口径「群 5min、过期码 40034005」与实测不符，已作废。
 * - 平台真实硬约束只有两个：
 *   ① msg_id 时效窗口（过期 ⇒ 确定性拒绝）
 *   ② msg_id + msg_seq 唯一性（重复 → 40054005）
 *
 * 反应式模型：
 * - 本地**不再**以「次数耗尽」阻断被动发送——count 仅作观测（超文档上限
 *   打一次 INFO 留证，供平台未来收紧时定位）。此前本地 preemptive 阻断
 *   是替平台做决定：逼正文降级主动、白烧每日 1000 条主动预算，还会让
 *   进度卡被静默跳过。
 * - 本地仍强制的两个约束：TTL 窗口预检（过期是确定性拒绝，预检省一次
 *   必败请求）与 msg_seq 单调发号（40054005 硬错误，不可本地跳过）。
 * - 平台若真的拒绝（过期码），由网关 retryOnDeadAnchor 剔除死锚点并
 *   同内容转主动重发一次（gateway/qqbot-gateway.ts）。
 *
 * 窗口口径：过期窗口以**平台事件 timestamp**（消息产生时刻）起算——入站
 * 登记时经 registerMsgIdWindow 预注册（幂等）。窗口起点锚定平台时间、不随
 * 「首次消耗时刻」漂移；但比对仍用本地时钟——本地与平台若有偏差 Δ，
 * 判定会等量放宽/收紧 Δ（并非与本地时钟无关）。
 *
 * 使用方式：
 * 1. 消耗（含 msg_seq 发号）：reservePassiveReplyQuota（features/passive-reserve.ts
 *    ——**配额预留的唯一入口**，负责补齐 receivedAt）；失败用 rollback
 *    回滚观测计数；TTL/死锚点拒绝时 canReply=false
 * 2. 存活探测（不消耗）：checkPassiveReplyQuota（**判活的唯一事实源**，typing 等）
 */

import type { QuotaState, QuotaCheckParams } from '../types-plugin.js';
import { sharedState } from '../utils/shared-state.js';

// 挂进程级共享（issue #147 B2 C3）：双模块实例共用同一份配额记账——否则
// 配额计数 / msg_seq 发号在两个实例间分裂（同一锚点两个 seq 起点 ⇒ 40054005）。
const quotaCache = sharedState('quotaManager.quotaCache', () => new Map<string, QuotaState>());
const MAX_CACHE_SIZE = 10000;

const QUOTA_LIMITS = {
  /**
   * 文档口径的回复次数上限（c2c 4 / group 5）——**仅观测用**：平台实测
   * 不执行（见文件头），count 超过该值只打一条 INFO 留证、不阻断发送。
   *
   * ttlMs = 平台被动回复窗口（2026-12-13 实测，见文件头）：
   * - c2c：60 分钟。平台**不执行**单聊有效期（T+327min 仍 200），本地按
   *   60 分钟预检属保守取值；
   * - group：60 分钟。实测 T+60min 仍 200、T+61min 返回 40034036 ⇒ 精确
   *   60 分钟（**旧文档口径的 5 分钟已作废**）。
   */
  c2c: { count: 4, ttlMs: 60 * 60 * 1000 },
  group: { count: 5, ttlMs: 60 * 60 * 1000 },
};

/**
 * 平台「锚点已死」确定性拒绝码（单一事实源）：
 * - 40034036：回复消息 msg_id 已过期（**2026-12-13 实测**：群锚点 T+61min
 *   返回 HTTP 400 / err_code 40034036 / "消息发送失败，回复的msgid已经过期,
 *   不能回复"；T+60min 仍 200）
 * - 40034005：回复消息 msg_id 已过期（旧文档口径的过期码，保留兼容）
 * - 40034128：被动回复次数超限（历史事故码；平台实测不执行次数上限，
 *   实际以过期码为主）
 *
 * 命中 ⇒ 该 msg_id 本轮**不再能走被动回复**：网关剔除死锚点并置 dead 标记，
 * 后续发送一律转主动；typing 侧据此本轮停发（不降级主动形态）。
 */
export const ANCHOR_DEAD_CODES: ReadonlySet<number> = new Set([40034036, 40034005, 40034128]); // shared-state:exempt(constant)

/**
 * 错误对象是否携带「锚点已死」业务码。
 *
 * 用鸭子类型而非 `instanceof ApiError`：SDK 的 ApiError 字段名是
 * `bizCode`（见 @tencent-connect/qqbot-nodejs protocol/types），跨模块
 * 实例时 instanceof 不可靠；本模块刻意不引入 SDK 运行时依赖。
 */
export function isAnchorDeadError(err: unknown): boolean {
  return isAnchorDeadBizCode(anchorDeadBizCode(err));
}

/**
 * 取错误对象上的业务码（鸭子类型，跨模块实例可靠）。
 *
 * 返回 undefined 表示「取不到业务码」——非平台业务错误（如网络错）即是。
 */
export function anchorDeadBizCode(err: unknown): number | undefined {
  const bizCode = (err as { bizCode?: unknown } | null | undefined)?.bizCode;
  return typeof bizCode === 'number' ? bizCode : undefined;
}

/** 业务码是否属于「锚点已死」（供 SendResult.qqBizCode 判定） */
export function isAnchorDeadBizCode(bizCode: number | undefined): boolean {
  return typeof bizCode === 'number' && ANCHOR_DEAD_CODES.has(bizCode);
}

/**
 * 容量控制：超限时**先清扫过期条目**（窗口已过的普通条目与 dead 锚点），
 * 仍超限才按插入序 FIFO 淘汰存活条目。
 *
 * 只做 FIFO 的问题：预注册让每条入站消息都占一个条目，而 Map.set 不改变
 * 既有 key 的插入序——稳态下 FIFO 淘汰的恰是「最旧、窗口未过」的活跃锚点
 * （恰是旧配额优先策略要用的），被淘汰后消耗侧会按 now+TTL 重建窗口，
 * 起点被静默搬到当下、超出平台窗口 → 平台确定性拒绝。过期清扫优先 + 访问
 * 触达（touchCacheEntry）让活跃条目沉到队尾，把淘汰压力集中到真正无价值
 * 的死条目上。
 */
function enforceCacheCapacity(now: number): void {
  if (quotaCache.size <= MAX_CACHE_SIZE) return;
  for (const [key, state] of quotaCache) {
    if (now > state.expiresAt) quotaCache.delete(key);
  }
  while (quotaCache.size > MAX_CACHE_SIZE) {
    const oldestKey = quotaCache.keys().next().value;
    if (!oldestKey) break;
    quotaCache.delete(oldestKey);
  }
}

/** LRU 触达：delete+重插把条目沉到插入序队尾（活跃锚点不被 FIFO 优先淘汰） */
function touchCacheEntry(key: string, entry: QuotaState): void {
  quotaCache.delete(key);
  quotaCache.set(key, entry);
}

/**
 * 锚点来源 scope（记账 key 与窗口口径的唯一依据）。
 *
 * 平台的 msg_seq 计数是「**一个 msg_id 一条序列**」，与**回复目标**的 scope
 * 无关——官方《发送单聊消息》文档明写：「msg_id 可传群消息的 ID，私聊回复该群
 * 消息的发送者……有效时间与次数按群消息规则计算，且**与群内回复共用同一个
 * msg_id 的次数上限**」。⇒ 同一个 msg_id 被「群内回复」与「私聊回复」消费时，
 * 二者落在**同一条 seq 序列**上。
 *
 * ⇒ 记账必须落在**同一个 key** 上。若 key 里存的是 target scope（回复目标的
 * 会话类型），群锚点被私聊消费时会另起一套 count/seq ⇒ 两套序列各自从 1
 * 开始 ⇒ 撞号 ⇒ 平台 40054005「消息被去重」。
 *
 * 锚点来源 scope 的取法：这条 msg_id **入站登记**时（`registerMsgIdWindow`）
 * 建的配额条目所在的 scope——它就是该消息的来源会话。查不到（条目被容量控制
 * 淘汰且尚未被消费过）时回落到 target scope。
 *
 * @param targetScope 调用方按**回复目标**推出的 scope（仅作回落用）
 */
function resolveAnchorScope(
  accountId: string,
  msgId: string,
  targetScope: 'c2c' | 'group',
): 'c2c' | 'group' {
  const otherScope = targetScope === 'c2c' ? 'group' : 'c2c';
  const hasTarget = quotaCache.has(`${accountId}:${targetScope}:${msgId}`);
  const hasOther = quotaCache.has(`${accountId}:${otherScope}:${msgId}`);
  // 两个 scope 都有条目 ⇒ 无法从条目分辨来源（理论上不该发生：登记只建一条），
  // 保守用 target scope；只有另一侧有条目 ⇒ 锚点来源就是另一侧。
  if (!hasTarget && hasOther) return otherScope;
  return targetScope;
}

/**
 * 入站消息登记时预注册配额窗口（幂等：已有条目不覆盖）。
 *
 * 把过期窗口锚定到**消息接收时刻**（receivedAt = Date.parse(平台事件 timestamp)，
 * 缺失时调用方传 Date.now()），而非首次消耗时刻——修复旧实现「首耗晚于接收时
 * 本地窗口超出平台窗口」的缺陷。重复推送不会重置窗口。
 *
 * ⚠️ 这里的 scope 是**锚点来源 scope**（入站消息所在的会话），不是回复目标的
 * scope——它是记账 key 的权威来源（见 `resolveAnchorScope`）。
 */
export function registerMsgIdWindow(params: {
  accountId: string;
  msgId: string;
  scope: 'c2c' | 'group';
  receivedAt: number;
}): void {
  const { accountId, msgId, scope, receivedAt } = params;
  if (!msgId) return;
  const key = `${accountId}:${scope}:${msgId}`;
  if (quotaCache.has(key)) return; // 幂等：不覆盖既有窗口/计数

  quotaCache.set(key, {
    count: 0,
    seq: 0,
    expiresAt: receivedAt + QUOTA_LIMITS[scope].ttlMs,
  });

  // 缓存大小控制：过期清扫优先，FIFO 兜底（见 enforceCacheCapacity）
  enforceCacheCapacity(Date.now());
}

/**
 * 锚点存活探测（纯探测，不消耗、不发号）。
 *
 * **判活的唯一事实源**（PR-3 阶段 1 收敛）：此前「锚点是否还活着」的判断
 * 散在多处拷贝——outbound-service 的 `probePassiveAnchorAlive` 写死 c2c
 * scope（群锚点被按单聊窗口判活）、typing-lifecycle（已随 #199 死代码
 * 删除）与 outbound-adapter 各自直接调用本函数。现在所有判活调用点都走
 * 这里，**必须显式传 scope**。
 *
 * 反应式模型下只判两件事：TTL 窗口（过期 = 平台确定性拒绝，本地预检省
 * 一次必败请求）与死锚点（平台判死后登记）。**不判次数**——平台实测不
 * 执行文档口径的 4/5 次上限（见文件头）。typing 等非正文发送用它决定
 * 是否带 msg_id；需要发号的正文发送用 reservePassiveReplyQuota。
 */
export function checkPassiveReplyQuota(params: QuotaCheckParams): boolean {
  const { accountId, msgId, scope } = params;

  if (!msgId) {
    return false;
  }

  // 记账 key 按**锚点来源 scope**（同一条 msg_id 只有一个序列，见
  // resolveAnchorScope）——调用方传的是回复目标的 scope，仅作回落。
  const key = `${accountId}:${resolveAnchorScope(accountId, msgId, scope)}:${msgId}`;
  const now = Date.now();

  const cached = quotaCache.get(key);
  if (cached) {
    // msg_id 过期后不能再用于被动回复（平台确定性拒绝）
    if (now > cached.expiresAt) {
      quotaCache.delete(key);
      return false;
    }

    // 死锚点（平台判死）等同耗尽
    if (cached.dead) {
      return false;
    }

    // LRU 触达：被探测的活跃锚点沉到队尾
    touchCacheEntry(key, cached);
  }

  return true;
}

/**
 * 原子操作：检查并消耗被动回复配额（含 msg_seq 发号）
 *
 * 反应式模型下「检查」只判 TTL 窗口与死锚点（不判次数）；count 仅观测
 * 计数。消耗成功时同时为该 msg_id 发号 msg_seq（单调递增、从不回滚——
 * 浪费序号无害，相同 msg_id+msg_seq 精确重复才是平台硬错误 40054005）。
 *
 * TODO（PR-3 阶段 2 **明确排除**，未来纳入时从这里开始动）：
 * QQ SDK 1.1.0 起 `event_id` 可作第二被动锚点（INTERACTION_CREATE /
 * C2C_MSG_RECEIVE / FRIEND_ADD / GROUP_ADD_ROBOT / GROUP_MSG_RECEIVE 等事件
 * 可带 event_id 回复，与 msg_id 二选一；SDK 的 `resolveReplyIds` 规则是
 * msg_id 优先、无 msg_id 才用 event_id）。**本阶段不纳入**——它会把记账重构
 * 翻倍：event_id 是独立的 seq 命名空间，纳入意味着
 * ① key 结构要区分锚点类型（`acct:scope:msgId` 只有 msg_id 一类）；
 * ② `passive-reserve.ts`（预留唯一入口）要认 event_id 锚点并补它的 receivedAt；
 * ③ `msgid-cache`（事件时间登记）要给 event_id 建独立的登记口径；
 * ④ `gateway/qqbot-gateway.ts` 的 `resolveOutboundAnchor` / msg_seq 发号链要透传
 *    event_id；
 * ⑤ 死锚点码集合要补 event_id 的过期/无效/不支持码（官方文档：40034025
 *    event_id 无效 / 40034026 event_id 已过期 / 40034027 该事件不支持回复）；
 * ⑥ interaction 回调路径（`sendQuestionMessage` 的续卡）要改挂 event_id。
 * 在上面六处一起改之前，**不要**把 event_id 挂进这条消耗链——半套实现只会
 * 造出「同一事件两条 seq 序列」的记账分裂。
 */
export function checkAndConsumePassiveReplyQuota(
  params: QuotaCheckParams & {
    log?: { debug?: (message: string) => void; info?: (message: string) => void };
    /**
     * 该 msg_id 的接收时刻（msgid-cache 登记的平台事件时间）。条目缺失
     * （被容量控制淘汰等）时**必须**以此为窗口起点重建——**诚实重建**：
     * 窗口仍是「接收时刻 + 平台窗口」，不再无声以当下起算（那会超出平台
     * 窗口，平台确定性拒绝）。
     *
     * ⚠️ **缺省即拒绝**（PR-3 阶段 1 行为修正）：此前缺省时回落 `now+TTL`
     * ——把窗口起点静默搬到当下、给出超出平台真实窗口的 expiresAt，结果是
     * 平台拒绝（且本地毫无察觉）。现在缺 `receivedAt` ⇒ **拒绝重建**
     * （canReply=false ⇒ 该次发送降级主动），不再假装窗口还在。
     * 调用方应改走 features/passive-reserve.ts 的 reservePassiveReplyQuota
     * ——它负责补齐 receivedAt。
     */
    receivedAt?: number;
  },
): { canReply: boolean; seq: number; rollback: () => void } {
  const { accountId, msgId, scope, log, receivedAt } = params;

  if (!msgId) {
    log?.debug?.(`[${accountId}] passive quota check without msgId (proactive path) scope=${scope}`);
    return { canReply: false, seq: 0, rollback: () => {} };
  }

  // 记账 key 与窗口口径都按**锚点来源 scope**（不是回复目标的 scope）：平台侧
  // 「一个 msg_id 一条 seq 序列」，群锚点被私聊消费时必须接着同一条序列发号，
  // 否则两套计数器各自从 1 开始 ⇒ 撞号 ⇒ 平台 40054005「消息被去重」。
  // 调用方传的 scope 是 target scope，仅在查不到锚点条目时作回落。
  const anchorScope = resolveAnchorScope(accountId, msgId, scope);
  const key = `${accountId}:${anchorScope}:${msgId}`;
  const now = Date.now();
  const ttl = QUOTA_LIMITS[anchorScope].ttlMs;

  let cached = quotaCache.get(key);

  // 检查过期：msg_id 过期后不能用于被动回复（平台确定性拒绝）
  if (cached && now > cached.expiresAt) {
    // msg_id 已过期，不能用于被动回复（降级决策的日志在 adapter/gateway 层）
    log?.debug?.(`[${accountId}] passive quota denied (expired): ${key}`);
    return { canReply: false, seq: 0, rollback: () => {} };
  }

  // 检查死锚点（平台已判死，永不再挂接——rollback 也不得复活）
  if (cached && cached.dead) {
    log?.debug?.(`[${accountId}] passive quota denied (dead anchor): ${key}`);
    return { canReply: false, seq: 0, rollback: () => {} };
  }

  // 条目缺失（容量淘汰/未预注册）时重建窗口：**必须有 receivedAt**——
  // 没有真实接收时刻就无法诚实地重建窗口（旧实现回落 now+TTL，把窗口
  // 起点静默搬到当下 ⇒ 给出超出平台窗口的 expiresAt ⇒ 平台拒绝）。
  // 缺 receivedAt ⇒ 直接拒绝（行为修正，PR-3 阶段 1），由调用方降级主动。
  // 注意重建会把 seq 归零（锚点失效兜底自愈，见 src/outbound/README.md
  // §「相关红线」）
  if (!cached) {
    if (receivedAt === undefined) {
      log?.debug?.(
        `[${accountId}] passive quota denied (no receivedAt for rebuild): ${key}`,
      );
      return { canReply: false, seq: 0, rollback: () => {} };
    }
    const expiresAt = receivedAt + ttl;
    if (now > expiresAt) {
      log?.debug?.(
        `[${accountId}] passive quota denied (expired by receivedAt rebuild): ${key}`,
      );
      return { canReply: false, seq: 0, rollback: () => {} };
    }
    cached = { count: 0, seq: 0, expiresAt };
    log?.debug?.(
      `[${accountId}] quota entry missing, rebuilding window from receivedAt: ${key}`,
    );
  }
  cached.count += 1;
  cached.seq = (cached.seq ?? 0) + 1;
  // LRU 触达：消耗中的锚点沉到队尾，不被容量控制优先淘汰
  touchCacheEntry(key, cached);

  // 缓存大小控制：过期清扫优先，FIFO 兜底
  enforceCacheCapacity(now);

  // 超限观测（一次性）：count 超过文档口径上限不阻断（平台实测不执行，
  // 见文件头），但打一条 INFO 留证——若平台未来收紧，这是定位一线证据。
  // 仅当 logger 真正在场（log.info 可调）才置位/打日志：主出站路径
  // （outbound-service.reservePassiveReply）此前不传 logger，无条件置位
  // 会让标志被「烧死」——之后即使带上 logger 也永不再打（评审 #86-F1）
  const limit = QUOTA_LIMITS[anchorScope].count;
  if (cached.count > limit && !cached.overLimitLogged && log?.info) {
    cached.overLimitLogged = true;
    log.info(
      `[${accountId}] passive reply count ${cached.count} exceeded documented limit ${limit} (${anchorScope}); ` +
        'platform probe 2026-11-02 showed the cap is not enforced — continuing passively',
    );
  }

  log?.debug?.(`[${accountId}] consumed passive quota: ${key} count=${cached.count} seq=${cached.seq}`);

  // 返回回滚函数（只回滚 count，不回滚 seq；死锚点不回滚——invalidate
  // 判死后 count 不得经回滚复活）
  const rollback = () => {
    const state = quotaCache.get(key);
    if (state && !state.dead && state.count > 0) {
      state.count -= 1;
      touchCacheEntry(key, state);
    }
  };

  return { canReply: true, seq: cached.seq, rollback };
}

/**
 * 将某 msg_id 配额标记为死锚点（dead=true）——平台判定 msg_id 已过期
 * （40034036 实测 / 40034005 旧口径）或回复次数超限（40034128）后调用：
 * 该锚点永不再被选取/允许消耗，rollback 也无法复活——**防复活靠的是
 * `dead` 标志本身**（消耗/探测两侧先查 dead 即拒绝、rollback 拒绝死条目），
 * 不是 count 数值。count **原样不动**（不回截也不上抬，判死前的真实消耗
 * 证据超限与不足都如实留档；旧实现的 Math.max 上抬已随 PR-3 阶段 3 删除，
 * 详见函数体内注释）。不删条目（保留 seq
 * 与窗口现场便于排障）。
 */
export function invalidateMsgIdQuota(params: {
  accountId: string;
  msgId: string;
  scope: 'c2c' | 'group';
}): void {
  const { accountId, msgId, scope } = params;
  // 记账 key 按**锚点来源 scope**（消耗侧的口径一致，见 resolveAnchorScope）：
  // 调用方（网关/typing）传的是回复目标的 scope——群锚点被私聊消费后判死，
  // 必须标在锚点自己的那条条目上，否则死标记落在没人查的 key 上 ⇒ 死锚点
  // 继续被消耗、每条消息都吃一次平台确定性拒绝。
  const anchorScope = resolveAnchorScope(accountId, msgId, scope);
  const key = `${accountId}:${anchorScope}:${msgId}`;
  const cached = quotaCache.get(key);
  if (!cached) return;
  cached.dead = true;
  // 观测计数**不动**：判死前的真实消耗次数（可能超限、也可能远低于文档
  // 上限）是「平台是否执行次数上限」的定位证据——既不回截也不上抬。
  // 旧实现 `Math.max(count, 文档上限)`（评审 #86-F2「只升不降」）在
  // count < 上限时把 2 抬成 4/5，恰好伪造出「已耗尽」的证据，违背 F2
  // 「保住真实消耗证据」的本意；PR-3 阶段 3 改为原样保留。
  // 防回滚复活由 dead 标志承担：消耗/探测两侧先查 dead、rollback 拒绝
  // 死条目（见 checkAndConsumePassiveReplyQuota / checkPassiveReplyQuota
  // / rollback）——count 数值对行为零影响，只进 getQuotaStats 观测统计。
  quotaCache.set(key, cached);
}

export function inferQQBotScope(to: string): 'c2c' | 'group' {
  const parts = to.split(':');
  const scope = parts[1];
  return scope === 'group' ? 'group' : 'c2c';
}

export function clearQuotaCache(): void {
  quotaCache.clear();
}

export function clearQuotaCacheForAccount(accountId: string): void {
  const prefix = `${accountId}:`;
  for (const key of quotaCache.keys()) {
    if (key.startsWith(prefix)) quotaCache.delete(key);
  }
}

/**
 * 按 scope 统计被动会话与消耗。⚠️ scope 的语义是**锚点来源 scope**（入站消息
 * 所在的会话，见 `registerMsgIdWindow` / `resolveAnchorScope`）——群锚点被私聊
 * 消费的消耗同样计入 'group'，不计入 'c2c'。
 */
export function getQuotaStats(accountId: string, scope: 'c2c' | 'group'): {
  activeSessions: number;
  totalUsage: number;
} {
  let activeSessions = 0;
  let totalUsage = 0;

  for (const [key, state] of quotaCache.entries()) {
    // 预注册（registerMsgIdWindow）会产生大量 count=0 条目；
    // 只统计真正消耗过的会话，防统计口径膨胀
    if (key.startsWith(`${accountId}:${scope}:`) && state.count > 0) {
      activeSessions += 1;
      totalUsage += state.count;
    }
  }

  return { activeSessions, totalUsage };
}

export function __test_getQuotaCache(): Map<string, QuotaState> {
  return quotaCache;
}
