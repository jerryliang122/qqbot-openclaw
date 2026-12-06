/**
 * 本地到达戳——排序权威的**单一事实源**（c2c 防抖与群合批两条路径共用）。
 *
 * ## 为什么单独成模块（无环共享）
 *
 * c2c 防抖（`inbound-debounce.ts`）与群内存合批（`group-merge.ts`）都要
 * 同一份「本地到达戳」语义：捕获（`captureLocalArrivalMs`）与排序键
 * （`localArrivalMs`）。此前只有群路径有实现（issue #144），c2c 仍按平台
 * `timestamp` 排序（issue #156：QQ timestamp 是**客户端发送时间**，设备
 * 时钟不一致 ⇒ 合并正文分节顺序错乱，且载体 `messageId`（被动回复锚点）
 * 可能挂到并非最后到达的消息上）。两处共用一份实现，禁止各写一份。
 *
 * ⚠️ 本模块只依赖 SDK 类型，**不得 import 任何 `ingress-*` 模块或本目录
 * 其他功能模块**——保持零依赖即无环（`tests/ingress-boundary.test.ts`
 * 锁 `inbound-debounce.ts` 的 ingress 引用面；本模块若引用功能模块，
 * `inbound-debounce → arrival-stamp → …` 也会把环带回来）。形态与
 * `group-merge-window.ts`（合批窗口的无环下沉）同款。
 *
 * ## 语义
 *
 * - **捕获**（`captureLocalArrivalMs`）：必须在构造 item 时、任何 `await`
 *   之前**同步**调用——并发入队若晚捕获，会按「恢复顺序」而非「到达时刻」
 *   打戳 ⇒ 排序错（PR #155 群路径的同款教训）。优先 SDK `ctx.receivedAt`
 *   （消息进入 SDK 的**本地**时刻，早于中间件链耗时）；缺失/非法 ⇒ 回落
 *   构造时刻（`Date.now()`，同为本地时钟）。
 * - **排序键**（`localArrivalMs`）：item 上的本地戳优先；缺失/非法 ⇒ 回落
 *   平台 timestamp（**最后手段**，防御路径——正常捕获不会产出非法戳）；
 *   平台 timestamp 也不可解析 ⇒ 0（稳定排序沉到最前＝最旧）。
 *   平台 timestamp **永远不是权威**。
 */

import type { MiddlewareContext, QQBotInboundMessage } from '@tencent-connect/qqbot-nodejs';

/**
 * 捕获本地到达时刻（epoch ms）。
 *
 * 优先用 SDK 上下文创建时刻（`ctx.receivedAt` = 消息进入 SDK 的**本地**时刻，
 * 早于中间件链耗时）；缺失/非法 ⇒ 回落到**构造时刻**（同为本地时钟）。
 */
export function captureLocalArrivalMs(ctx: MiddlewareContext): number {
  const sdk = ctx.receivedAt;
  if (typeof sdk === 'number' && Number.isFinite(sdk) && sdk > 0) return sdk;
  return Date.now();
}

/**
 * 排序权威时刻（epoch ms）——**本地到达时刻优先**，平台 timestamp 仅作最后回落。
 *
 * 回落规则：本地到达戳缺失/非法 ⇒ 才用平台 timestamp；平台 timestamp 也不可
 * 解析 ⇒ 0（沉到最前＝最旧）。
 */
export function localArrivalMs(item: {
  receivedAtMs?: number;
  msg: QQBotInboundMessage;
}): number {
  const local = item.receivedAtMs;
  if (typeof local === 'number' && Number.isFinite(local) && local > 0) return local;
  const parsed = Date.parse(String((item.msg as { timestamp?: unknown }).timestamp ?? ''));
  return Number.isNaN(parsed) ? 0 : parsed;
}
