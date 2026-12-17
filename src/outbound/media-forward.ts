/**
 * 媒体转发 —— payload 媒体 URL 的逐条转发与已投递过滤。
 *
 * 自 dispatch.ts 整体搬出（纯搬移，函数体零改动）。与 deliver-pipeline.ts 的
 * sendMediaUrls 是**两套不同结算语义**，不得合并：
 * - sendMediaUrls 走 createChannelDeliveryAccumulator + throwDeliveryOutcome
 *   （#194 partial 错误通道）；
 * - forwardMediaUrls 走「返回失败数 + onSendResult 登记」——流式早退路径绕过
 *   deliverReply 的错误上抛，失败必须给用户可见回告并登记结果。
 * 归拢只等于同目录共置 + 共用 resolveMediaUrls / formatMediaFailureNotice。
 */
import type { PluginLogger } from '../utils/plugin-logger.js';
import { resolveMediaUrls, formatMediaFailureNotice, type DeliverPayload, type DeliverContext } from './deliver-pipeline.js';
import { sendMedia, type SendMediaResult } from './media-send.js';

/**
 * 提取 payload 中的媒体 URL 并逐个发送（去重），返回发送失败数。
 *
 * 媒体集合口径与默认路径（deliver-pipeline 的 resolveMediaUrls）**完全一致**：
 * mediaUrls → mediaUrl → attachments[].url/path，列表内去重——流式早退路径
 * 与默认路径必须对同一 payload 解析出同一组媒体，否则会出现「一边发一边丢」
 * 或「重复发送」（PR #81 评审 N4：attachments 被丢弃 / N7：重复 URL 重复发送）。
 *
 * 发送失败时给用户一条可见提示（与默认路径 sendMediaUrls 同口径，评审 N5）：
 * 流式早退路径绕过了 deliverReply，失败若只记日志，附件静默丢失、用户毫无察觉。
 */
export async function forwardMediaUrls(
  payload: DeliverPayload,
  ctx: DeliverContext,
  delivered: Set<string>,
  pending: Map<string, Promise<SendMediaResult>>,
  log?: PluginLogger,
  signal?: AbortSignal,
): Promise<number> {
  const urls = resolveMediaUrls(payload);
  let failures = 0;
  for (const url of urls) {
    if (delivered.has(url)) continue;
    // 逐条复查取消信号：媒体转发是逐个 await 的长过程，取消后不应继续发
    // （PR #81 复审 R1：取消后仍收到媒体）
    if (signal?.aborted) {
      log?.info('media forward skipped: turn cancelled');
      break;
    }
    // 同一轮的并发投递共享在途请求。各自登记回执，仅发起方计失败和回告。
    const existing = pending.get(url);
    try {
      const request = existing ?? sendMedia({
        to: ctx.qualifiedTarget,
        source: url,
        text: '',
        replyToId: ctx.replyToId,
        accountId: ctx.accountId,
        log: ctx.log,
        agentId: ctx.agentId,
      });
      if (!existing) pending.set(url, request);
      const result = await request;
      // 直接调模块级 sendMedia 的发送不经 ctx.sendMedia，收集器看不到——
      // 经钩子登记（成功与失败都报），供 deliver 回传结算（不改任何计数）
      ctx.onSendResult?.(result);
      if (existing) continue;
      if (result.error) {
        // 发送失败【不】标记已投递：sendMedia 失败时返回 {error} 而非抛错
        // （media-send 各失败路径均不 throw），无条件 add 会让
        // filterDeliveredMedia 把该 URL 从默认路径剥掉——重试与 deliverReply
        // 的「媒体发送失败」提示双双失效，媒体静默丢失（PR #81 评审 M1）
        failures++;
        log?.error(`media forward failed: ${result.error}`);
        continue;
      }
      delivered.add(url);
    } catch (err) {
      if (!existing) failures++;
      // sendMedia 抛错（拒绝而非 {error}）：同样登记为失败结果，供 deliver 回传结算
      ctx.onSendResult?.({ error: err instanceof Error ? err.message : String(err) });
      log?.error(`media forward failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (!existing) pending.delete(url);
    }
  }
  if (failures > 0 && !signal?.aborted) {
    const notice = formatMediaFailureNotice(failures, urls.length);
    try {
      // auxiliary：辅助提示参与发送结算，但不冒充正文 content
      // （审查复核 K/L/S2：tool / block / 流式早退三条路径的回告此前漏标）
      const result = await ctx.sendText(ctx.qualifiedTarget, notice, { auxiliary: true });
      if (result.error) {
        log?.error(`media failure notice send failed: ${result.error}`);
      }
    } catch (err) {
      log?.error(`media failure notice failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return failures;
}

/** 过滤已发送的媒体 URL */
export function filterDeliveredMedia(
  payload: DeliverPayload,
  delivered: Set<string>,
): DeliverPayload {
  if (delivered.size === 0) return payload;
  const attachments = (payload as any).attachments as Array<{ path?: string; url?: string }> | undefined;
  return {
    ...payload,
    mediaUrl: payload.mediaUrl && !delivered.has(payload.mediaUrl) ? payload.mediaUrl : undefined,
    mediaUrls: payload.mediaUrls?.filter((u) => !delivered.has(u)),
    // attachments 同样可能被流式早退路径转发过（resolveMediaUrls 的第三档来源）
    // ——不过滤会在补发路径重复发送同一附件（PR #81 评审 N4）
    ...(attachments
      ? {
          attachments: attachments.filter((a) => {
            const key = a?.url ?? a?.path;
            return !(typeof key === 'string' && delivered.has(key));
          }),
        }
      : {}),
  };
}
