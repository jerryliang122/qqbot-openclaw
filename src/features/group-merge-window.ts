/**
 * 合批窗口时长解析——**单一实现，两条组批路径共用**。
 *
 * ## 为什么单独成模块（无环下沉）
 *
 * 内存合批路径（`group-merge.ts`）与持久化入站路径（`ingress-batcher.ts`）
 * 都要用这份实现。但 `ingress-batcher` 静态 import `group-merge`
 * （`buildIngressParticipants` / 批次上限常量）——若 `group-merge` 静态回引
 * `ingress-batcher` 就构成模块环；此前 `group-merge` 被迫用「enqueue 前
 * 动态 import + await」，由此引出三条评审意见：
 *
 * 1. 动态 import reject 会被 `??=` 缓存**永久保留** ⇒ 之后每次入队都 reject
 *    ⇒ 回落路径的群消息不再派发（违反「不可丢消息」红线）；
 * 2. 注册到防抖器**之前** await ⇒ 等待期间若该群变闲，空闲回调先冲刷掉
 *    现有批次，该消息随后看到「已空闲」⇒ 绕过合批被单独派发；
 * 3. 本地到达戳晚于 await 捕获 ⇒ 并发入队按「恢复顺序」而非「到达时刻」
 *    打戳 ⇒ `groupMergeArrivalMs` 排序错。
 *
 * 把实现下沉到本模块（只依赖框架原语与 adapter 层）后环消失：
 * **enqueue 路径零 await、零动态 import**，三条意见同源消除。
 *
 * ⚠️ 本模块**不得** import `ingress-batcher` 或 `group-merge`——那是环的来向。
 *
 * ## 窗口来源
 *
 * 框架的 `resolveInboundDebounceMs(cfg,'qqbot')`。不新增群专属配置键
 * ⇒ `openclaw.plugin.json` 的 `coalesce` 段逐字不动 ⇒ 用户已有的
 * `messages.inbound.byChannel.qqbot.debounceMs` 旋钮**直接生效**（issue #144）。
 *
 * ⚠️ 框架该原语**默认返回 0**（不读插件默认、不套 c2c 的 3000）⇒ 未配框架
 * `messages.inbound.*` 时窗口为 0 ⇒ **零延迟直发**（内存路径逐条直发、
 * 持久化路径领到队首行即刻派发，与「空闲时零延迟直发」一致）。只有用户
 * 显式配了旋钮才会进入窗口收集。
 */

import type { PluginRuntime } from 'openclaw/plugin-sdk';
import { resolveInboundDebounceMs } from 'openclaw/plugin-sdk/channel-inbound';
import { getAdapters } from '../adapter/resolve.js';

/**
 * 合批窗口时长上限（毫秒）。
 *
 * 窗口期内消息被持有（持久化路径 claim 租约 5 分钟），窗口过长会让
 * 「一条消息等窗口」变成用户可感知的延迟；框架 c2c 侧同款上限（60s）。
 */
export const MAX_GROUP_MERGE_WINDOW_MS = 60_000;

/**
 * 合批窗口时长（毫秒）——解析失败一律回落 **0**（不合批、逐条直发）。
 *
 * 同步、绝不抛错：窗口只是「攒批」优化，配置面任何异常（getConfig 抛、
 * 框架原语抛、值非法）都不允许阻塞注册/派发——宁可失去合批，不可丢消息。
 */
export function resolveGroupMergeWindowMs(runtime: PluginRuntime): number {
  try {
    const cfg = (getAdapters(runtime).getConfig?.() ?? {}) as never;
    const ms = resolveInboundDebounceMs({ cfg, channel: 'qqbot' });
    if (!Number.isFinite(ms) || ms <= 0) return 0;
    return Math.min(ms, MAX_GROUP_MERGE_WINDOW_MS);
  } catch {
    return 0;
  }
}
