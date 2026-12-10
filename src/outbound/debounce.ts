/**
 * 出站消息合并防抖
 *
 * 当短时间内收到多次 deliver 时，将文本合并为一条消息发送，避免消息轰炸。
 *
 * 注：框架 ReplyDispatcher 通过 sendChain 保证 deliver 严格串行——
 * enqueue 返回的 Promise 在文本实际发出前不会 resolve，因此上游
 * 不会并发调用 deliver，无需 flushBeforeMedia。
 */
import type { DeliverDebounceConfig } from '../types.js';
import type { SendResult } from './outbound-service.js';
import { shortTarget } from '../utils/redaction.js';

const DEFAULT_WINDOW_MS = 1500;
const DEFAULT_MAX_WAIT_MS = 8000;
const DEFAULT_SEPARATOR = '\n\n---\n\n';

// 最小结构类型：兼容 PluginLogger 与 SDK Logger（与 config-util 同款）
type WarnSink = { warn?: (msg: string, meta?: Record<string, unknown>) => void };

interface PendingDeliver {
  texts: string[];
  firstAt: number;
  timer: ReturnType<typeof setTimeout> | null;
  resolve: (result: SendResult | undefined) => void;
}

export class DeliverDebouncer {
  private pending = new Map<string, PendingDeliver>();
  private readonly windowMs: number;
  private readonly maxWaitMs: number;
  private readonly separator: string;
  private readonly flush: (targetId: string, mergedText: string) => Promise<SendResult | void>;
  private readonly log?: WarnSink;

  constructor(
    config: DeliverDebounceConfig | undefined,
    flush: (targetId: string, mergedText: string) => Promise<SendResult | void>,
    log?: WarnSink,
  ) {
    this.windowMs = config?.windowMs ?? DEFAULT_WINDOW_MS;
    this.maxWaitMs = config?.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
    this.separator = config?.separator ?? DEFAULT_SEPARATOR;
    this.flush = flush;
    this.log = log;
  }

  get enabled(): boolean {
    return this.windowMs > 0;
  }

  /**
   * 入队一条纯文本待发送消息
   * @returns 首条文本 / 超 maxWait 直发的合并文本：flush 的结果（flush 无返回
   *   ⇒ undefined）；并入已有窗口（只重排定时器）：undefined（结果未知）
   */
  async enqueue(targetId: string, text: string): Promise<SendResult | undefined> {
    if (!this.enabled) {
      // 调用方约定：flush 无返回即无结果（void 在运行时就是 undefined）
      return (await this.flush(targetId, text)) as SendResult | undefined;
    }

    const existing = this.pending.get(targetId);
    if (existing) {
      existing.texts.push(text);
      // 重置窗口定时器
      if (existing.timer) clearTimeout(existing.timer);
      // 检查是否超过最大等待
      if (Date.now() - existing.firstAt >= this.maxWaitMs) {
        // 超时直发：本次调用能拿到 flush 结果
        return await this.doFlush(targetId);
      }
      // 并入已有窗口：真正的发送在窗口到期，结果未知
      existing.timer = setTimeout(() => this.scheduledFlush(targetId), this.windowMs);
      return undefined;
    }

    // 新建 pending（首条文本）：flush 实际发出后 resolve 为 flush 的结果
    return new Promise<SendResult | undefined>((resolve) => {
      const pending: PendingDeliver = {
        texts: [text],
        firstAt: Date.now(),
        timer: setTimeout(() => this.scheduledFlush(targetId), this.windowMs),
        resolve,
      };
      this.pending.set(targetId, pending);
    });
  }

  /**
   * 定时器触发的 flush：promise 被 setTimeout 回调丢弃，失败若不就地
   * 捕获会成为 unhandledRejection——记 WARN 封口（pending.resolve 在
   * doFlush 的 finally 中仍会执行，入队方不会被悬挂）。
   */
  private scheduledFlush(targetId: string): void {
    void this.doFlush(targetId).catch((err: unknown) => {
      // targetId 形如 `qqbot:c2c:<openid>`（复合串，含完整 openid）⇒ 走
      // shortTarget 保留 scope 段、只截短 id 段（utils/redaction.ts 事实源）。
      this.log?.warn?.(`[debounce] timer flush failed target=${shortTarget(targetId)}: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  private async doFlush(targetId: string): Promise<SendResult | undefined> {
    const pending = this.pending.get(targetId);
    if (!pending) return undefined;
    this.pending.delete(targetId);

    if (pending.timer) clearTimeout(pending.timer);
    const merged = pending.texts.join(this.separator);

    let result: SendResult | undefined;
    let flushErr: unknown;
    try {
      // 调用方约定：flush 无返回即无结果（void 在运行时就是 undefined）
      result = (await this.flush(targetId, merged)) as SendResult | undefined;
    } catch (err) {
      // flush 抛错：入队方以失败结果 resolve（不被悬挂），result 以 {error}
      // 形态交给 finally 里的 pending.resolve
      flushErr = err;
      result = { error: err instanceof Error ? err.message : String(err) };
    } finally {
      pending.resolve(result);
    }
    // 保持既有告警语义：doFlush 对 flush 异常仍按失败结束——定时器触发路径
    // 由 scheduledFlush 捕获记 WARN 封口（首条入队方已用失败结果 resolve，
    // 不会被悬挂）；await doFlush 的调用方（超 maxWait 直发）照旧收到拒绝。
    if (flushErr !== undefined) throw flushErr;
    return result;
  }

  /**
   * 强制刷新所有 pending
   */
  async flushAll(): Promise<void> {
    const keys = [...this.pending.keys()];
    await Promise.all(keys.map((k) => this.doFlush(k)));
  }
}
