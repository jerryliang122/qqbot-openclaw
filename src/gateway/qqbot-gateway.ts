/**
 * QQBotGateway — 封装单个 Bot 实例的完整生命周期
 */
import {
  QQBot,
  ApiError,
  FileKVStore,
  kvSessionPersistence,
  MediaFileType,
  MsgType,
  type ReplyTarget,
  type QQBotInboundMessage,
  type MiddlewareContext,
  type InteractionEvent,
  type MessageResponse,
  type StreamSession,
  type GatewayDisconnect,
} from '@tencent-connect/qqbot-nodejs';
import { PrivateDelivery } from './private-delivery.js';
// `getNextMsgSeq` 是 SDK 的 **无状态伪随机** msg_seq 生成器
// （`(Date.now()%1e8 ^ random) % 65536`，`_msgId` 形参未被使用）——不是
// 「共享计数器」。取它只是为了与 SDK 内部媒体/文本路径用**同一份实现**，
// 避免自己另写一套序号算法与 SDK 的取值口径分叉。
// 构建侧无需额外配置：父包 `@tencent-connect/qqbot-nodejs` 已在 tsup 的
// `noExternal` 里，子路径随父包一起内联进产物。
import { getNextMsgSeq } from '@tencent-connect/qqbot-nodejs/protocol';
import os from 'node:os';
import type { PluginRuntime } from 'openclaw/plugin-sdk';
import type { InlineKeyboard, ResolvedQQBotAccount } from '../types.js';
import type { PluginLogger } from '../utils/plugin-logger.js';
import { createPluginLogger } from '../utils/plugin-logger.js';
import { isRemoteHttpUrl, validateRemoteUrl } from '../utils/ssrf-guard.js';
import { setupMiddlewares } from './middleware-setup.js';
import { handleMessage, handleInteraction } from './event-handlers.js';
import { getQQBotDataDir } from '../utils/platform.js';
import { buildUserAgent } from '../bot-instance.js';
import { createPluginWebhookAdapter } from '../adapter/webhook.js';
import { getPersistedRefIndexStore } from '../features/ref-index-store.js';
import { recordRecall } from '../features/recall-store.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { recordOutboundMessageId } from '../features/outbound-echo-store.js';
import { recordOutboundToGroupHistory } from '../features/history-store.js';
import { resolveGroupConfigFromAccount } from '../config.js';
import { resolveGroupRoomEventPolicy } from '../features/room-event.js';
import {
  invalidateMsgIdQuota,
  isAnchorDeadError,
  anchorDeadBizCode,
} from '../features/quota-manager.js';
import { recordProactiveSend } from '../features/proactive-budget.js';
import { evictMsgId } from '../features/msgid-cache.js';
import { reservePassiveReplyQuota } from '../features/passive-reserve.js';
import { PlatformMessageNotDispatchedError } from 'openclaw/plugin-sdk/error-runtime';
import { directoryFor } from '../features/directory-store.js';
import { GroupReceiveScope } from '../features/group-receive-scope.js';
import { forgetGroupName } from '../features/group-name-cache.js';
import { classifySendFailure, isKeyboardFormatError, SsrfBlockedError } from '../outbound/send-failure.js';
import { notifyOutboundMessageSent } from '../features/typing-refresh.js';
import { installWebhookDispatchTracking, makeTrackedListener } from '../features/webhook-dispatch-tracker.js';

export interface GatewayCallbacks {
  onActivity?: (field: "lastInboundAt" | "lastOutboundAt") => void;
  onReady?: () => void;
  onError?: (error: Error) => void;
  /**
   * 传输层断开（SDK `disconnected` 事件）。
   *
   * `willReconnect` 为 true 表示 SDK 会自动重连（退避中），false 表示不再恢复
   * （重连预算耗尽 / 不可重试关闭）——此时 `bot.start()` 随之 reject。
   */
  onDisconnected?: (event: GatewayDisconnect) => void;
}

/**
 * interaction 入站监听器（导出供回归测试驱动真实接线，tests/webhook-detached-dispatch.test.ts）。
 *
 * 经 makeTrackedListener 包装：interaction 派发同样登记在途（issue #74）——
 * SDK 的 onInteraction 回调对 bot.emit 是 fire-and-forget，派发 promise 不被
 * HTTP 请求持有；bot.emit 同步调用 listener，登记因此落在 webhook 委托的
 * 同步级联里。websocket 模式下无人消费登记表，仅多一次零成本记号。
 */
export function createInteractionDispatchListener(params: {
  account: ResolvedQQBotAccount;
  runtime: PluginRuntime;
  log: PluginLogger;
  acknowledgeInteraction: (id: string, code?: number, data?: Record<string, unknown>) => Promise<void>;
}): (ctx: unknown, event: InteractionEvent) => void {
  return makeTrackedListener(
    params.account.accountId,
    (_ctx: unknown, event: InteractionEvent) =>
      handleInteraction(event, params.account, params.runtime, params.log, params.acknowledgeInteraction),
    (err) => {
      params.log.error(`Interaction error: ${err}`);
    },
  );
}

export interface SendOptions {
  msgId?: string;
  /** 显式锚点链透传的被动回复序号（quotaReserved 链已在上游发号） */
  msgSeq?: number;
  /**
   * 只走被动（progress card 等非正文消息）：死锚点被平台确定性拒绝时
   * 剔除锚点后**原错误上抛、不转主动重发**——上游按 passiveOnly 语义
   * 丢弃（绝不烧每日主动预算）。无显式 msgId 时预留阶段已拦截，不会到网关。
   *
   * ⚠️ **网关层永不降级主动**，但**上层（进度卡片发布器）会自行降级**：
   * 卡片按「前置消息」处理，锚点死亡时改发主动消息（见
   * outbound/progress-card-publisher.ts 的 anchorLost 逻辑）。
   */
  passiveOnly?: boolean;
  text?: string;
  /**
   * QQ 原生按钮（keyboard）。与 `markdown` / `content` 平级下发
   * （`body.keyboard`），平台拒收时由 `sendText` 降级为不带键盘重发。
   */
  keyboard?: InlineKeyboard;
  /**
   * 引用回复（`body.message_reference`）——与 `msg_id` **正交**：
   * - `msg_id` 决定「这条算被动回复」（走被动窗口、不耗主动额度/频控）；
   * - `message_reference` 只决定客户端是否渲染成「引用回复」UI。
   *
   * 真机探针（2026-12）：`msg_id` + `message_reference` 同挂 → HTTP 200 且
   * 客户端渲染为引用回复。
   *
   * ⚠️ 只有**被动分支**（`opts.msgId` 存在）才带引用：引用目标恒等于
   * 被动锚点（同一个 msg_id），锚点不可用时上游已降级主动、不会走到这里。
   */
  messageReference?: { message_id: string };
}

/**
 * 「锚点失效」平台业务码集合（40034005 msg_id 已过期 / 40034128 回复次数
 * 超限）——均为**确定性拒绝**（内容未投递，主动重发无重复风险），触发死锚点
 * 剔除 + 同内容转主动重发一次。网络/超时（httpStatus===0，结果不明）与
 * 其他业务码不重发。
 *
 * 集合本体在 features/quota-manager.ts（单一事实源，typing 侧共用）。
 */

// ── 超时常量 ──

const TEXT_TIMEOUT_MS = 30_000;
const MEDIA_TIMEOUT_MS = 300_000;

/**
 * WebSocket 重连预算（连续重连次数上限）。
 *
 * SDK 1.1.0 起 `MAX_RECONNECT_ATTEMPTS` 默认值为 `Infinity`（1.0.4 是 100）：
 * 无限重连会让「重连耗尽 → `bot.start()` reject → 框架感知失败并重启」这条
 * 兜底路径失效（退避末档 60s 无尽循环，账号永远不会失败退出）。
 * 显式钉回 100 = 1.0.4 的默认值，恢复升级前语义，不引入新的调参口径。
 */
const RECONNECT_MAX_ATTEMPTS = 100;

function resolveMs(envKey: string, defaultMs: number): number {
  const env = process.env[envKey];
  if (env) {
    const v = Number(env);
    if (!Number.isNaN(v) && v > 0) return v;
  }
  return defaultMs;
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  if (ms <= 0) return promise;
  return Promise.race([
    promise,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`出站超时: ${label} (${ms}ms)`)), ms),
    ),
  ]);
}

export class QQBotGateway {
  private readonly groupScope = new GroupReceiveScope(path => this.bot.api.get(path));
  // 管理权限不缓存。事件使正在校验的请求失效，下一次调用重新询问平台。
  private readonly adminChecks = new Map<string, Set<AbortController>>();
  private readonly adminWrites = new Map<string, number>();

  // 连接中断和角色变更后，排队中的旧发言不能再作为管理员凭据。
  private roleCutoff = Date.now();
  private readonly groupRoleCutoffs = new Map<string, number>();

  beginGroupAdminCheck(appId: string, groupId: string) {
    if (this.account.appId !== appId || !this.account.enabled || directoryFor(this.account).isUnavailable('group', groupId)) return;
    const checks = this.adminChecks.get(groupId) ?? new Set<AbortController>();
    const guard = new AbortController();
    checks.add(guard);
    this.adminChecks.set(groupId, checks);
    return {
      signal: guard.signal,
      freshRole: (sentAt?: number) => {
        const now = Date.now();
        const cutoff = this.groupRoleCutoffs.get(groupId) ?? this.roleCutoff;
        return typeof sentAt === 'number' && sentAt > cutoff && sentAt <= now + 5000 && now - sentAt < 120_000;
      },
      close: () => {
        checks.delete(guard);
        if (!checks.size) this.adminChecks.delete(groupId);
      },
      claim: (messageId: string) => {
        const key = JSON.stringify([groupId, messageId]);
        const now = Date.now();
        for (const [k, expiry] of this.adminWrites) {
          if (expiry > now) break;
          this.adminWrites.delete(k);
        }
        if (this.adminWrites.has(key) || this.adminWrites.size >= 4096) return false;
        this.adminWrites.set(key, now + 3_600_000);
        return true;
      },
    };
  }

  private invalidateAdminChecks(id?: string) {
    const now = Date.now();
    if (id && this.groupRoleCutoffs) {
      for (const [key, cutoff] of this.groupRoleCutoffs) {
        if (cutoff >= now - 120_000) break;
        this.groupRoleCutoffs.delete(key);
      }
      this.groupRoleCutoffs.delete(id);
      this.groupRoleCutoffs.set(id, now);
    } else {
      this.roleCutoff = now;
      this.groupRoleCutoffs?.clear();
    }
    for (const [group, checks] of this.adminChecks ?? []) {
      if (!id || group === id) for (const check of checks) check.abort();
    }
  }

  private onActivity?: GatewayCallbacks["onActivity"];
  readonly bot: QQBot;

  get recallAppId() { return this.account.appId; }

  // SDK 1.1.0 parses even an empty DELETE response as JSON. Its debug callback
  // sees the raw body before parsing. Keep only an invocation-local boolean.
  private readonly recallResponse = new AsyncLocalStorage<{ empty: boolean }>();

  async recallMessage(target: ReplyTarget, messageId: string): Promise<void> {
    const response = { empty: false };
    try {
      await this.recallResponse.run(response, () => this.bot.recallMessage(target, messageId));
    } catch (err) {
      const path = `/v2/${target.scope === 'group' ? 'groups' : 'users'}/${target.targetId}/messages/${messageId}`;
      if (response.empty && err instanceof ApiError && err.httpStatus === 200 && err.path === path
          && err.message.startsWith('开放平台响应格式异常')) return;
      throw err;
    }
  }
  private readonly account: ResolvedQQBotAccount;
  private readonly runtime: PluginRuntime;
  readonly log: PluginLogger;
  private readonly textTimeout: number;
  private readonly mediaTimeout: number;

  constructor(account: ResolvedQQBotAccount, runtime: PluginRuntime, log?: PluginLogger) {
    this.textTimeout = resolveMs('OPENCLAW_OUTBOUND_TIMEOUT_MS', TEXT_TIMEOUT_MS);
    this.mediaTimeout = resolveMs('OPENCLAW_OUTBOUND_MEDIA_TIMEOUT_MS', MEDIA_TIMEOUT_MS);
    this.account = account;
    this.runtime = runtime;
    this.log = log ?? createPluginLogger({ prefix: `[qqbot:${account.accountId}]` });

    const dataDir = getQQBotDataDir(account.accountId);

    const isWebhook = account.config.transport === 'webhook';

    this.bot = new QQBot({
      appId: account.appId,
      appSecret: account.clientSecret,
      accountId: account.accountId,
      markdownSupport: account.markdownSupport,
      userAgent: buildUserAgent(account.userAgentSuffix),
      baseUrl: process.env.QQBOT_BASE_URL?.replace(/\/+$/, '') || 'https://api.sgroup.qq.com',
      tokenBaseUrl: process.env.QQBOT_TOKEN_BASE_URL?.replace(/\/+$/, '') || 'https://bots.qq.com',
      transport: account.config.transport,
      webhook: isWebhook ? { path: account.config.webhook?.path, server: createPluginWebhookAdapter({ account, log: this.log }) } : undefined,
      sessionPersistence: kvSessionPersistence({
        store: new FileKVStore({ dir: dataDir, fileName: 'session.json' }),
        accountId: account.accountId,
      }),
      tokenPrefetch: 'sync',
      logger: {
        info: (message, meta) => this.log.info(message, meta),
        warn: (message, meta) => this.log.warn(message, meta),
        error: (message, meta) => this.log.error(message, meta),
        debug: (message, meta) => {
          const response = this.recallResponse.getStore();
          if (response && message.startsWith('[qqbot:api] <<< Body: ')) {
            response.empty = message === '[qqbot:api] <<< Body: ';
          }
          this.log.debug(message, meta);
        },
      },
      // SDK 1.1.0 默认无限重连 → 显式给回有限预算（见 RECONNECT_MAX_ATTEMPTS）
      reconnect: { maxAttempts: RECONNECT_MAX_ATTEMPTS },
    });

    // 包装 sendText/sendMedia，回复后自动写入 ref-index store
    this.wrapBotSendForRefIndex();

    // webhook 模式：包裹入站派发入口，为 detached 准入根提供在途登记
    // （issue #74 —— transport=webhook 下入站派发 100% 被 GatewayDrainingError 拒；
    //   登记点与语义见 src/features/webhook-dispatch-tracker.ts）
    if (isWebhook) installWebhookDispatchTracking(this.bot, account.accountId, this.log);

    // concurrencyGuard 已移除，消息不再在此处合并
    // 所有消息都直接走完中间件链，由 bot.on('message') 处理转发
    // 并发控制由 OpenClaw 框架的 session lane 机制处理
    setupMiddlewares(this.bot, account, {
      receivesAll: id => this.groupScope.receivesAll(id),
      getRuntime: () => runtime,
    });
  }

  async start(callbacks?: GatewayCallbacks, signal?: AbortSignal): Promise<void> {
    this.onActivity = callbacks?.onActivity;
    const handleReady = () => {
      this.groupScope.clear();
      this.invalidateAdminChecks();
      this.log.info(`Gateway ready`);
      callbacks?.onReady?.();
    };
    this.bot.on(`ready`, handleReady);
    this.bot.on(`resumed`, handleReady);


    this.bot.on('error', (err: Error) => {
      this.log.error(`Gateway error: ${err.message}`);
      callbacks?.onError?.(err);
    });

    // 传输层断开：断线瞬间 status 里的 `connected` 还是旧值 true，长断线期间
    // 对外谎报「已连接」。这里把 status 置回未连接（`ready`/`resumed` 会再置 true），
    // 不另起一套状态位。`willReconnect=false` 表示 SDK 不再恢复（重连预算耗尽 /
    // 不可重试关闭），此时 `bot.start()` 随之 reject，由下面的 catch 统一上报。
    this.bot.on('disconnected', (event: GatewayDisconnect) => {
      this.invalidateAdminChecks();
      this.log.info(
        `Gateway disconnected: code=${event.code} reason=${event.reason}`
        + ` willReconnect=${event.willReconnect}`,
      );
      callbacks?.onDisconnected?.(event);
    });

    const gatewayLog = this.log.child('gateway');

    this.bot.on('message', async (ctx: MiddlewareContext, msg: QQBotInboundMessage) => {
      this.onActivity?.("lastInboundAt");
      gatewayLog.debug(`message msgId=${msg.messageId}`);
      try {
        await handleMessage(ctx, msg, this.account, this.runtime, this.log);
      } catch (err) {
        gatewayLog.error(`Dispatch error: ${err instanceof Error ? err.message : String(err)}`);
      }
    });

    this.bot.on('interaction', createInteractionDispatchListener({
      account: this.account,
      runtime: this.runtime,
      log: this.log,
      acknowledgeInteraction: (id, code, data) => this.bot.acknowledgeInteraction(id, code, data),
    }));

    // 平台原始事件观测：一切未被 SDK 映射为 message/interaction 的推送
    // （入群申请、好友变动、reaction、media_upload_finish、未来新增类型）
    // 都走这里 —— 此前被静默丢弃，是入站诊断的主要盲区
    this.bot.on('rawEvent', (evt: { eventType?: string; data?: unknown }) => {
      if (evt.eventType === 'GROUP_BOT_PERMISSION_CHANGE' || evt.eventType === 'GROUP_MEMBER_ROLE_CHANGE'
        || evt.eventType === 'GROUP_BOT_PROACTIVE_MSG_CHANGE' || evt.eventType === 'GROUP_BOT_RECV_SCOPE_CHANGE') {
        const id = (evt.data as { group_openid?: unknown } | null)?.group_openid;
        this.invalidateAdminChecks(typeof id === 'string' ? id : undefined);
        if (evt.eventType !== 'GROUP_BOT_RECV_SCOPE_CHANGE') return;
        this.groupScope.invalidate(evt.data);
        return;
      }
      let preview = '{}';
      try {
        preview = JSON.stringify(evt?.data ?? {});
      } catch {
        preview = '<unserializable>';
      }
      if (preview.length > 300) preview = `${preview.slice(0, 300)}…`;
      this.log.info(`[rawEvent] t=${evt?.eventType ?? '?'} payload=${preview}`);
    });

    // SDK 1.1.0：启动失败以 GatewayError reject（重连预算耗尽
    // GATEWAY_RETRY_EXHAUSTED / 不可重试关闭 GATEWAY_FATAL_CLOSE / 令牌获取失败）。
    // 记日志 + 走既有 onError 口径（写 status.lastError），然后**继续抛出**：
    // 框架的通道启动任务靠这个 rejection 判定「启动失败」并进入重启监督，
    // 吞掉只会得到无信息量的「channel exited without an error」。
    try {
      await this.bot.start(signal);
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.log.error(`Gateway start failed: ${error.message}`);
      callbacks?.onError?.(error);
      throw error;
    }
  }

  async stop(): Promise<void> {
    this.invalidateAdminChecks();
    await this.bot.stop();
  }

  private dmDelivery?: PrivateDelivery;

  private get privateDelivery() {
    return this.dmDelivery ??= new PrivateDelivery();
  }

  private async withContact<T>(target: ReplyTarget, send: () => Promise<T>): Promise<T> {
    const { scope, targetId } = target;
    const store = directoryFor(this.account);
    if (store.isUnavailable(scope, targetId)) {
      throw new PlatformMessageNotDispatchedError('QQ contact unavailable until next inbound message', {
        cause: new Error('QQ relationship invalidated'), retryable: false,
      });
    }
    try {
      return await send();
    } catch (err) {
      if (err instanceof ApiError && err.httpStatus >= 400 && err.httpStatus < 500) {
        const code = err.bizCode;
        // Query user_id 失效仅适用于私聊。权限、拒收和额度错误不表示关系消失。
        const lost = code === 40011028 || (scope === 'group'
          ? code === 40034101 || code === 40054003 || code === 40011026
          : code === 40054004 || code === 40011036);
        if (lost) {
          if (scope === 'group') forgetGroupName(this.account, targetId);
          await store.invalidate(scope, targetId);
        }
      }
      throw err;
    }
  }

  async sendText(target: ReplyTarget, text: string, opts?: SendOptions): Promise<MessageResponse> {
    const send = () => this.withContact(target, () => this.sendTextNow(target, text, opts));
    return target.scope === 'c2c' ? this.privateDelivery.send(target.targetId, send) : send();
  }

  // 只有 SDK 不会重新生成序号的请求才能重放。重试在同一次配额预留内完成。
  private async sendTextWithRetry(
    target: ReplyTarget, seq: number | undefined, send: () => Promise<MessageResponse>,
  ): Promise<MessageResponse> {
    try {
      return await send();
    } catch (err) {
      if (!(err instanceof ApiError) || err.httpStatus < 400) throw err;
      const code = err.bizCode;
      if (code === 40011027 && this.account.appId) {
        // SDK sendRaw 在每次请求前获取 token，清掉当前应用缓存后会重新鉴权。
        this.bot.tokenManager.clearCache(this.account.appId);
      } else if (!code || code < 50000000 || code > 59999999) {
        throw err;
      }
      if (!target.msgId || seq === undefined) throw err;
      await new Promise(resolve => setTimeout(resolve, 1000 + Math.random() * 500));
      return send();
    }
  }

  private async sendTextNow(target: ReplyTarget, text: string, opts?: SendOptions): Promise<MessageResponse> {
    const { target: resolved, msgSeq, rollback } = this.resolveOutboundAnchor(target, opts);
    if (!resolved.msgId) recordProactiveSend(this.account.accountId);
    const keyboard = opts?.keyboard;
    try {
      const send = () => withTimeout(
        resolved.msgId
          // 被动文本：显式 msg_seq（插件自持单调计数器，替代 SDK 准随机注入）。
          // 等价性：markdownSupport（插件配置默认 true）时传 markdown 字段
          // （msg_type=2），否则 content（msg_type=0）——与 bot.sendText 的
          // buildMessageBody 分支一致；extra.msg_seq 先于 SDK 自动注入合入 body
          ? this.bot.send({
              target: resolved,
              ...(this.account.markdownSupport
                ? { markdown: { content: text } }
                : { content: text }),
              ...(keyboard ? { keyboard } : {}),
              ...(opts?.messageReference ? { messageReference: opts.messageReference } : {}),
              extra: { msg_seq: msgSeq },
            })
          : keyboard
            // 主动消息（无 msgId 锚点）带键盘：bot.sendText 不支持 keyboard，
            // 改走 bot.send 并显式带上 msg_type=2（markdown）或 msg_type=0
            ? this.bot.send({
                target: resolved,
                ...(this.account.markdownSupport
                  ? { msgType: 2, markdown: { content: text } }
                  : { msgType: 0, content: text }),
                keyboard,
              })
            : this.bot.sendText(resolved, text),
        this.textTimeout, 'sendText',
      );
      const result = await this.sendTextWithRetry(resolved, msgSeq, send);
      assertNotAsyncErrorBody(result, target);
      this.notifyTypingRefresh(target);
      return result;
    } catch (err) {
      // 平台拒收 keyboard（例如格式不被接受、按钮数量超限）时，**降级为
      // 不带键盘重发一次**——正文绝不能因为按钮失败而丢失。
      //
      // ⚠️ 两个门槛（PR-3 阶段 2 修正，原实现两条都缺）：
      // ① 只在「确定没发出去」（not_dispatched，见 outbound/send-failure.ts
      //    的三态分类）时降级。失败结果不明（网络/超时/5xx）或明确已发出
      //    （201/202 异步受理、msg_seq 去重 40054005）时，消息可能已经在
      //    用户手里——降级重发就是让用户收到两条。
      // ② 降级重发用**新 msg_seq**（走 reservePassiveReplyQuota 预留唯一入口
      //    发号）：探针实测相同 msg_id+msg_seq 重发必然返回 40054005——原实现
      //    用同一个 seq 重发，等于自造一次平台拒绝，这条兜底从未真正成功过。
      if (keyboard && resolved.msgId && err instanceof ApiError
        && isKeyboardFormatError(err.bizCode)
        && classifySendFailure(err).failure === 'not_dispatched') {
        const degradedReservation = reservePassiveReplyQuota({
          accountId: this.account.accountId,
          msgId: resolved.msgId,
          scope: target.scope,
          targetId: target.targetId,
          log: this.log,
        });
        if (degradedReservation.canReply) {
          rollback();
          try {
            const degraded = await this.sendTextWithoutKeyboard(
              resolved, text, degradedReservation.seq ?? msgSeq, opts?.messageReference,
            );
            assertNotAsyncErrorBody(degraded, target);
            this.notifyTypingRefresh(target);
            return degraded;
          } catch (degradedError) {
            degradedReservation.rollback();
            throw degradedError;
          }
        }
      }
      const retried = await this.retryOnDeadAnchor(err, {
        target,
        resolved,
        rollback,
        passiveOnly: opts?.passiveOnly,
        retry: () =>
          withTimeout(
            this.bot.sendText({ scope: target.scope, targetId: target.targetId }, text),
            this.textTimeout, 'sendText(proactive-retry)',
          ),
      });
      if (retried) {
        assertNotAsyncErrorBody(retried, target);
        this.notifyTypingRefresh(target);
        return retried;
      }
      rollback();
      throw err;
    }
  }

  /**
   * 键盘被平台拒收时的降级重发：去掉 keyboard 再发一次。
   */
  private async sendTextWithoutKeyboard(
    resolved: ReplyTarget,
    text: string,
    msgSeq?: number,
    messageReference?: { message_id: string },
  ): Promise<MessageResponse> {
    return withTimeout(
      this.bot.send({
        target: resolved,
        ...(this.account.markdownSupport
          ? { markdown: { content: text } }
          : { content: text }),
        ...(messageReference ? { messageReference } : {}),
        extra: { msg_seq: msgSeq },
      }),
      this.textTimeout, 'sendText(no-keyboard)',
    );
  }

  /**
   * 富媒体发送（image / voice / video / file）——文本之外的统一出口。
   *
   * 也是**富媒体 SSRF 校验的唯一收口点**：远程地址在任何上传/发送尝试
   * 之前先过 `validateRemoteUrl`（见下方「SSRF 收口」段）。
   *
   * 默认走 SDK 的 `bot.sendMedia`（上传 + 媒体消息 API，请求体只有
   * msg_type / media / msg_seq / content / msg_id）。
   *
   * 带**引用回复**（`message_reference`）时改走「上传拿 file_info →
   * `bot.send` 下发 msg_type=7 + message_reference」——SDK 的媒体 API 不
   * 接受引用字段，只有 `bot.send` 的 body 支持。
   *
   * ⚠️ msg_seq 取 SDK 的 `getNextMsgSeq`（**无状态伪随机**函数：
   * `(Date.now()%1e8 ^ random) % 65536`，`_msgId` 形参未被使用——**不是**
   * 「共享计数器」）。取它只为与 SDK 内部路径用同一份实现，不另写序号算法。
   *
   * 已提交给 QQ 的请求失败后保留原始错误，禁止去掉引用后盲目重发。
   *
   * ## 真机探针（2026-12-14，群）
   *
   * 上传 `uploadMedia({ srvSendMsg: false })` → `file_info`（200）；
   * `msg_id` + `msg_seq`（1、2）+ `msg_type=7` + `media` + `message_reference`
   * → 200 + id，客户端渲染为「引用回复 + 图片」；同请求体去掉
   * `message_reference`（即现状 `bot.sendMedia`）→ 200 + id、只有图片无引用块。
   * 另：`bot.sendMedia` 的 msg_seq 来自伪随机 `getNextMsgSeq`（探针值 37825），
   * 引用路径显式传（1、2），两条路径共存未触发 40054005 去重冲突。
   */
  private async sendRichMedia(params: {
    target: ReplyTarget;
    fileType: MediaFileType;
    source: { url?: string; localPath?: string; fileData?: string };
    content?: string;
    fileName?: string;
    messageReference?: { message_id: string };
  }): Promise<{ message?: MessageResponse }> {
    const { target, fileType, source, content, fileName, messageReference } = params;

    // ── SSRF 收口（富媒体发送的唯一收口点）──────────────────────────
    // 四个公开发送方法（sendMedia / sendVoice / sendVideo / sendFile）
    // 全部汇进这里 ⇒ 在这里校验即覆盖全部媒体类型与全部调用方
    // （含 outbound-service 的公开 API 导出面）。
    //
    // ⚠️ 必须早于下面**任何**上传/发送尝试，且早于 `messageReference`
    // 分支的 try —— 那个 catch 会在上传失败时「去掉引用重发」，
    // 被拦的地址绝不能被换个姿势再发一次。
    //
    // 判定用 `isRemoteHttpUrl`（「是否远程」的唯一事实源）；QQ 官方域名
    // 免 DNS 直接放行、DNS 解析失败不阻塞（见 utils/ssrf-guard.ts）。
    // ⚠️ 插件**不本地下载**远程媒体：地址最终随 `body.url` 交给平台抓取
    // ⇒ 本校验是「交给平台之前确认地址不是内网」，**降低**风险但不是根治
    // （校验与平台抓取之间存在 DNS rebinding 时间窗）。
    if (source.url && isRemoteHttpUrl(source.url)) {
      const url = source.url.trim();
      try {
        await validateRemoteUrl(url);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        this.log.error?.(
          `[qqbot] SSRF blocked — remote media URL rejected before upload: ` +
          `file_type=${fileType} url=${url} reason=${reason}`,
        );
        // 拒绝即失败：不降级、不重试、绝不「告警后照发」。
        throw new SsrfBlockedError(
          `SSRF 防护拦截远程媒体地址（file_type=${fileType}）: ${reason}`,
          { cause: err, url },
        );
      }
    }

    const sendPlain = (dst: ReplyTarget) =>
      this.bot.sendMedia({
        target: dst,
        fileType,
        ...source,
        ...(fileName ? { fileName } : {}),
        content,
      });
    if (!messageReference) {
      return sendPlain(target);
    }

    // 仅本地上传准备失败时走普通上传。QQ API 错误交给上层，不重复上传。
    let upload: { file_info: string };
    try {
      upload = await this.bot.uploadMedia({
        target,
        fileType,
        ...source,
        ...(fileName ? { fileName } : {}),
        srvSendMsg: false,
      });
    } catch (err) {
      if (err instanceof ApiError) throw err;
      this.log.warn?.(
        `[qqbot] media upload failed — falling back to plain sendMedia: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return sendPlain(target);
    }

    try {
      const message = await this.bot.send({
        target,
        msgType: MsgType.MEDIA,
        media: { file_info: upload.file_info },
        ...(content !== undefined ? { content } : {}),
        messageReference,
        extra: { msg_seq: target.msgId ? getNextMsgSeq(target.msgId) : 1 },
      });
      return { message };
    } catch (err) {
      const failure = classifySendFailure(err).failure;
      // QQ 未指明是引用字段错误，去掉引用不能解除拒收、权限或频控。
      if (failure === 'not_dispatched') throw err;
      if (failure === 'dispatched') {
        // 消息可能已经发出 ⇒ 绝不重发；留下可定位日志（否则媒体「消失」无迹可循）。
        this.log.error?.(
          `[qqbot] media with message_reference failed but the message may have been dispatched ` +
          `— not resending (duplicate risk): ${err instanceof Error ? err.message : String(err)}`,
        );
        throw err;
      }
      // unknown：结果不明 ⇒ 保守不重发（可能已发出），但必须留下可定位日志。
      this.log.error?.(
        `[qqbot] media with message_reference failed with unknown outcome — not resending ` +
        `(may already be delivered); media may be lost: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      throw err;
    }
  }

  async sendMedia(
    target: ReplyTarget,
    source: string,
    opts?: SendOptions & { fileType?: MediaFileType },
  ): Promise<MessageResponse> {
    const fileType = opts?.fileType ?? MediaFileType.IMAGE;
    const sourceOpts = resolveMediaSource(source);
    return this.sendMediaWithAnchor(target, opts, 'sendMedia', (dst) =>
      this.sendRichMedia({
        target: dst,
        fileType,
        source: sourceOpts,
        content: opts?.text,
        messageReference: opts?.messageReference,
      }),
    );
  }

  async sendVoice(
    target: ReplyTarget,
    source: { url?: string; base64?: string; localPath?: string },
    opts?: SendOptions,
  ): Promise<MessageResponse> {
    return this.sendMediaWithAnchor(target, opts, 'sendVoice', (dst) =>
      this.sendRichMedia({
        target: dst,
        fileType: MediaFileType.VOICE,
        source: source.base64
          ? { fileData: source.base64 }
          : source.localPath
            ? { localPath: source.localPath }
            : { url: source.url },
        content: opts?.text,
        messageReference: opts?.messageReference,
      }),
    );
  }

  async sendVideo(
    target: ReplyTarget,
    source: string,
    opts?: SendOptions,
  ): Promise<MessageResponse> {
    const sourceOpts = resolveMediaSource(source);
    return this.sendMediaWithAnchor(target, opts, 'sendVideo', (dst) =>
      this.sendRichMedia({
        target: dst,
        fileType: MediaFileType.VIDEO,
        source: sourceOpts,
        content: opts?.text,
        messageReference: opts?.messageReference,
      }),
    );
  }

  async sendFile(
    target: ReplyTarget,
    source: string,
    opts?: SendOptions & { fileName?: string },
  ): Promise<MessageResponse> {
    const sourceOpts = resolveMediaSource(source);
    return this.sendMediaWithAnchor(target, opts, 'sendFile', (dst) =>
      this.sendRichMedia({
        target: dst,
        fileType: MediaFileType.FILE,
        source: sourceOpts,
        fileName: opts?.fileName,
        content: opts?.text,
        messageReference: opts?.messageReference,
      }),
    );
  }

  private async sendMediaWithAnchor(
    target: ReplyTarget,
    opts: SendOptions | undefined,
    label: string,
    send: (dst: ReplyTarget) => Promise<{ message?: MessageResponse }>,
  ): Promise<MessageResponse> {
    const deliver = () => this.withContact(target, () => this.sendMediaNow(target, opts, label, send));
    return target.scope === 'c2c' ? this.privateDelivery.send(target.targetId, deliver) : deliver();
  }

  private async sendMediaNow(
    target: ReplyTarget,
    opts: SendOptions | undefined,
    label: string,
    send: (dst: ReplyTarget) => Promise<{ message?: MessageResponse }>,
  ): Promise<MessageResponse> {
    const { target: resolvedTarget, rollback } = this.resolveOutboundAnchor(target, opts);
    if (!resolvedTarget.msgId) recordProactiveSend(this.account.accountId);
    // sendMedia 原有的超时标签不区分首发与重试。
    const retryLabel = label === 'sendMedia' ? label : `${label}(proactive-retry)`;
    try {
      const result = await withTimeout(send(resolvedTarget), this.mediaTimeout, label);
      assertNotAsyncErrorBody(result.message, target);
      this.notifyTypingRefresh(target);
      // `?? { id: '' }` 兜底（PR-3 阶段 2 遗留项）评估结论（2026-12，不改行为）：
      // 钉版 SDK 1.1.0 的 sendMediaMessage 经 api-client.request 返回——2xx 响应
      // 要么抛 ApiError（空 body / 非 JSON / HTML / err_code 体经上行的
      // assertNotAsyncErrorBody 拦截），要么返回 JSON.parse 结果，`undefined`
      // 实际不可达（唯一理论路径是字面 "null" body，无实测证据）。「无 id 的
      // 接受发送」按 issue #195 的 no_identity 口径上报，刻意**不**判失败：
      // 改成报失败会让 media-send 的 voice→file 兜底重发一条，把「平台可能
      // 已收下」变成重复发送风险——宁可少报失败，不可重复投递。
      return result.message ?? { id: '', timestamp: Date.now() };
    } catch (err) {
      const retried = await this.retryOnDeadAnchor(err, {
        target,
        resolved: resolvedTarget,
        rollback,
        passiveOnly: opts?.passiveOnly,
        retry: () => withTimeout(
          send({ scope: target.scope, targetId: target.targetId }),
          this.mediaTimeout, retryLabel,
        ),
      });
      if (retried) {
        assertNotAsyncErrorBody(retried.message, target);
        this.notifyTypingRefresh(target);
        return retried.message ?? { id: '', timestamp: Date.now() };
      }
      rollback();
      throw err;
    }
  }

  openStream(target: ReplyTarget, msgId: string): StreamSession {
    const open = () => this.bot.openStream({ target: { ...target, msgId } });
    if (target.scope !== 'c2c') return open();
    return this.privateDelivery.stream(target.targetId, open, () => {
      this.log.warn('[stream] DONE failed before another message, old stream detached');
    });
  }

  async sendTyping(target: ReplyTarget): Promise<void> {
    await this.bot.sendTyping(target);
  }

  /**
   * 消息发送成功后通知活跃的 typing 会话补发续期。
   * QQ 客户端收到机器人消息（含思维链等中间输出）会终止"正在输入"
   * 显示；若框架任务仍在进行，typing 中间件会在 5s 后补发恢复显示。
   */
  private notifyTypingRefresh(target: ReplyTarget): void {
    notifyOutboundMessageSent(this.account.accountId, target.scope, target.targetId);
  }

  /**
   * 该群是否处于 room_event（被动房间事件）模式。
   *
   * 走裁决后的策略（群级 > per-agent > 全局），与 dispatch 的入站分类、
   * middleware 的历史缓冲跳过同源——三处若各算各的，会出现"群里既是
   * room_event 又记历史快照"的双份上下文。
   */
  private isRoomEventGroup(groupOpenid: string): boolean {
    try {
      const { policy } = resolveGroupRoomEventPolicy(this.account, groupOpenid, () => this.runtime, this.groupScope?.peek(groupOpenid));
      return policy.effectiveMode === 'room_event';
    } catch {
      // 裁决失败时按"非 room_event"处理：多记一份历史快照不会破坏功能，
      // 漏记才会（room_event 群多记历史 = 双份上下文）
      return false;
    }
  }

  private wrapBotSendForRefIndex(): void {
    const { accountId, appId } = this.account;
    const senderName = this.account.config.name ?? appId;

    // 出站成功的统一 INFO 痕迹：gateway 的 sendText/sendMedia/sendVoice/sendVideo/
    // sendFile 与中间件对 bot.sendText 的直调全部落到这两个被包装的方法上。
    // 此前成功发送在插件层零日志，只能靠 SDK 的 `<<< Status` 状态行倒推。
    const MEDIA_KIND_BY_TYPE = new Map<number, string>([
      [1, 'image'], [2, 'video'], [3, 'voice'], [4, 'file'],
    ]);
    const logTx = (
      kind: string,
      target: { scope?: string; targetId?: string; msgId?: string },
      msg: { id?: string },
      contentLen?: number,
    ): void => {
      if (msg.id) this.onActivity?.("lastOutboundAt");
      this.log.info(
        `[tx] sent kind=${kind} scope=${target.scope ?? '?'} target=${target.targetId ?? '?'}`
        + ` msgId=${msg.id || '-'} passive=${target.msgId ? 'true' : 'false'}`
        + (contentLen !== undefined ? ` contentLen=${contentLen}` : ''),
      );
    };

    const storeEntry = (msg: MessageResponse, content: string, target: { scope: string; targetId?: string }, mediaKind?: string, recallType = mediaKind ?? 'text'): void => {
      // 出站 id 先登记回声表（不依赖 ext_info.ref_idx 是否返回），
      // 供 inboundGuard 识别平台回投的 bot 自身消息
      recordOutboundMessageId(accountId, msg.id);

      // 修复运算符优先级问题：当 content 非空时直接使用，否则回退到媒体标签
      let finalContent = content;
      if (!content && mediaKind) {
        finalContent = mediaKind === 'voice' ? '[语音]'
          : mediaKind === 'image' ? '[图片]'
          : mediaKind === 'video' ? '[视频]'
          : mediaKind === 'file' ? '[文件]'
          : `[${mediaKind}]`;
      }

      recordRecall(accountId, appId, target, msg.id, finalContent, recallType);

      // rolling 历史模式：群出站记入 historyBuffer（isBot 标记，
      // 供"裁剪到最后一条 bot 发言"定位；historyLimit=0 或 room_event 群
      // ——上下文以框架 transcript 为准——时 no-op）
      //
      // room_event 判定走**裁决后的策略**（群级 > per-agent > 全局），
      // 与 dispatch / historyBuffer 同源：只看群级配置会漏掉「per-agent /
      // 全局配置开启 room_event」的群，导致该群同时存在 transcript 与
      // 历史快照两份上下文。
      if (
        target.scope === 'group' &&
        target.targetId &&
        !this.isRoomEventGroup(target.targetId)
      ) {
        recordOutboundToGroupHistory(accountId, target.targetId, {
          messageId: msg.id,
          senderId: appId,
          senderName,
          content: finalContent || '[消息]',
        }, resolveGroupConfigFromAccount(this.account, target.targetId).historyLimit);
      }

      const refIdx = msg.ext_info?.ref_idx;
      if (!refIdx) return;

      const entry = {
        messageId: msg.id, content: finalContent, senderId: appId, senderName,
        timestamp: typeof msg.timestamp === 'number' ? new Date(msg.timestamp).toISOString() : msg.timestamp,
        isBot: true, scope: target.scope,
      };
      getPersistedRefIndexStore(accountId).set(refIdx, entry as any);
    };

    // sendText → 直接捕获 text content
    const origSendText = this.bot.sendText.bind(this.bot);
    this.bot.sendText = async (target, text, ...rest) => {
      const result = await origSendText(target, text, ...rest);
      logTx('text', target, result, text.length);
      storeEntry(result, text, target);
      return result;
    };

    // send（显式 msg_seq 的被动文本路径）→ 与 sendText 同等对待：
    // 不包装会丢失 [tx] 日志、回声登记与 ref-index 记录。
    // 文本形态（content/markdown）与富媒体形态（media，msg_type=7）分别处理；
    // 其他形态直接透传。
    const origSend = this.bot.send.bind(this.bot);
    this.bot.send = async (opts) => {
      const result = await origSend(opts);
      if (opts.media) {
        // 富媒体（带引用回复的媒体走这条路径）：回声登记与 ref-index 记录
        // 与 sendMedia 路径同等对待——漏登记会让 bot 自己的媒体消息被
        // inboundGuard 当成用户来信。
        logTx('media', opts.target, result);
        storeEntry(result, '', opts.target, undefined, 'media');
        return result;
      }
      if (opts.content !== undefined || opts.markdown) {
        const textContent = opts.content ?? opts.markdown?.content ?? '';
        logTx('text', opts.target, result, textContent.length);
        storeEntry(result, textContent, opts.target);
      }
      return result;
    };

    // sendMedia → ext_info 在 result.message 里
    const origSendMedia = this.bot.sendMedia.bind(this.bot);
    this.bot.sendMedia = async (params: any) => {
      const result = await origSendMedia(params);
      const msg = (result as any).message as MessageResponse | undefined;
      if (msg) {
        logTx(MEDIA_KIND_BY_TYPE.get(params.fileType) ?? 'media', params.target ?? {}, msg);
        const kind = MEDIA_KIND_BY_TYPE.get(params.fileType) ?? 'media';
        storeEntry(msg, '', params.target ?? { scope: '' }, params.mediaKind, kind);
      }
      return result;
    };

    // openStream → 流式消息 complete() 时才返回 ext_info.ref_idx
    const origOpenStream = this.bot.openStream.bind(this.bot);
    this.bot.openStream = (opts) => {
      const session = origOpenStream(opts);
      let lastContent = '';
      const origUpdate = session.update.bind(session);
      session.update = async (content: string) => {
        lastContent = content;
        return this.withContact(opts.target, () => origUpdate(content));
      };
      const origComplete = session.complete.bind(session);
      session.complete = async (): Promise<any> => {
        const result = await this.withContact(opts.target, () => origComplete());
        recordOutboundMessageId(accountId, result?.id);
        recordRecall(accountId, appId, opts.target, result?.id, lastContent, 'text');
        if (result?.ext_info?.ref_idx) {
          getPersistedRefIndexStore(accountId).set(result.ext_info.ref_idx, {
            messageId: result.id, content: lastContent, senderId: appId, senderName,
            timestamp: typeof result.timestamp === 'number' ? new Date(result.timestamp).toISOString() : result.timestamp,
            isBot: true, scope: opts.target?.scope ?? '',
          } as any);
        }
        return result;
      };
      return session;
    };
  }

  /**
   * 出站锚点解析（显式锚点 or 主动，2026-11-03 移除池化选取）。
   *
   * - 显式 msgId（opts.msgId）：上游 adapter/service 已做配额记账与发号
   *   （quotaReserved 链），直接透传（msgSeq 一并透传）。
   * - 无显式 msgId：**不挂锚点**，主动发送（调用方 recordProactiveSend
   *   计入每日预算）。
   *
   * 红线：**禁止重新引入「从缓存挑 msg_id」的池化选取**。平台语义上携带
   * msg_id 的被动消息 = 「对用户消息的回复」（官方《消息收发概述》），把
   * 无上下文发送挂到更早的入站消息上，等于把回复引用挂到错误的消息——
   * 此前的池化选取（旧配额优先，为省主动预算）正是这个缺陷，已移除。
   */
  private resolveOutboundAnchor(
    target: ReplyTarget,
    opts?: SendOptions,
  ): { target: ReplyTarget; msgSeq?: number; rollback: () => void } {
    if (opts?.msgId) {
      return { target: { ...target, msgId: opts.msgId }, msgSeq: opts.msgSeq, rollback: () => {} };
    }
    // 显式锚点只认 opts.msgId：调用方挂在 target 上的裸 msgId 一律剥离
    // （那会绕过配额记账与 msg_seq 发号，成为不受控被动发送——Sourcery
    // 评审 #85 意见 1）。需要被动回复的调用方必须走 opts.msgId（quotaReserved
    // 链）或 SDK 直发（access-notice 惯例，自担配额）。
    if (target.msgId !== undefined) {
      return { target: { ...target, msgId: undefined }, rollback: () => {} };
    }
    return { target, rollback: () => {} };
  }

  /**
   * 锚点失效兜底：被动发送被平台以「锚点已死」业务码（过期码，见
   * quota-manager 的 ANCHOR_DEAD_CODES；另有 40034128 历史事故码）
   * **确定性拒绝**（内容未投递）时——剔除死锚点、回滚配额计数、同内容
   * 转主动重发一次（烧每日预算，记账）。
   *
   * ⚠️ 死锚点判定用**鸭子类型**（读 `bizCode` 字段）而非 `instanceof
   * ApiError`：SDK 跨模块实例时 instanceof 不可靠（双实例 ⇒ 漏判 ⇒
   * 整条「判死 → 剔除锚点 → 同内容转主动重发一次」的兜底链不启动，
   * 消息直接硬失败）。判定口径与 quota-manager.isAnchorDeadError 同源。
   *
   * 返回 null 表示非兜底场景（调用方 rollback 后照常上抛）；重发失败直接
   * 抛出重发错误交上层既有处理（主动路径无 msg_id，不可能再触发同码）。
   * 网络/超时（httpStatus===0，结果不明，重发有重复风险）与其他业务码
   * （内容超长等，重发必然同错）不做兜底。
   *
   * passiveOnly（progress card 等非正文消息）：死锚点同样剔除（防后续
   * 选取再撞），但**不转主动重发、不计每日预算**——原错误上抛，由上游
   * 按「发送失败=丢弃」处理。注意此时直接 throw 而非 return null，跳过
   * 调用方 catch 尾部的 rollback()（rollback 已在本方法内执行过一次）。
   */
  private async retryOnDeadAnchor<T>(
    err: unknown,
    params: {
      target: ReplyTarget;
      resolved: ReplyTarget;
      rollback: () => void;
      passiveOnly?: boolean;
      retry: () => Promise<T>;
    },
  ): Promise<T | null> {
    const { target, resolved, rollback, passiveOnly, retry } = params;
    const anchorDead = isAnchorDeadError(err);
    if (!anchorDead || !resolved.msgId) return null;
    // 跨 SDK 实例保留业务码判定，但异步受理和结果不明的响应不能重发。
    const status = (err as { httpStatus?: number }).httpStatus;
    if (status !== undefined && !(status >= 400 && status < 500)) return null;
    const deadCode = anchorDeadBizCode(err);

    rollback();
    evictMsgId(target.scope, target.targetId, resolved.msgId);
    invalidateMsgIdQuota({
      accountId: this.account.accountId,
      msgId: resolved.msgId,
      scope: target.scope,
    });
    if (passiveOnly) {
      this.log.warn?.(
        `[quota] passive anchor rejected by platform (code=${deadCode}) msgId=${resolved.msgId}; evicted, passiveOnly — dropping without proactive retry`,
      );
      throw err;
    }
    this.log.warn?.(
      `[quota] passive anchor rejected by platform (code=${deadCode}) msgId=${resolved.msgId}; evicted, retrying proactively`,
    );
    recordProactiveSend(this.account.accountId);
    return retry();
  }
}

/**
 * 2xx 响应里的 error body（官方《API 调用指南》HTTP 状态码表：201/202
 * 「异步操作成功，虽然说成功，但是会返回一个 error body，需要特殊处理」）。
 *
 * ⚠️ SDK 的 `ApiClient.request` **只回传解析后的 body、不暴露 HTTP 状态码**
 * （只有非 2xx 才抛 `ApiError`）⇒ 201/202 的 error body 会被当成「成功响应」
 * 原样交给上层——消息其实没投递，插件却报成功。这里按 body 形状识别：
 * 「带业务错误码、但没有消息 id」= error body。
 *
 * 命中 ⇒ 按 202 构造 `ApiError` 抛出 ⇒ 交给 send-failure 的三态分类
 * （202 ⇒ `dispatched` ⇒ 明确已受理、**不可重试**）：既不当普通成功，
 * 也不当可重试的失败。
 */
function assertNotAsyncErrorBody(result: MessageResponse | undefined, target: ReplyTarget): void {
  if (!result) return;
  const body = result as unknown as {
    id?: unknown;
    err_code?: unknown;
    code?: unknown;
    message?: unknown;
  };
  const bizCode = typeof body.err_code === 'number'
    ? body.err_code
    : typeof body.code === 'number'
      ? body.code
      : undefined;
  if (bizCode === undefined || bizCode === 0) return; // 正常成功体（err_code 成功时为 0）
  if (typeof body.id === 'string' && body.id.length > 0) return; // 有消息 id ⇒ 不是 error body
  const message = typeof body.message === 'string' ? body.message : 'async error body';
  const path = `/v2/${target.scope === 'group' ? 'groups' : 'users'}/${target.targetId}/messages`;
  throw new ApiError(`API Error [${path}]: ${message}`, 202, path, bizCode, message);
}

function resolveMediaSource(source: string): { url?: string; localPath?: string; fileData?: string } {
  if (source.startsWith('data:')) {
    const commaIdx = source.indexOf(',');
    if (commaIdx > 0) {
      return { fileData: source.slice(commaIdx + 1) };
    }
    return { fileData: source };
  }
  if (isRemoteHttpUrl(source)) {
    return { url: source.trim() };
  }
  if (source.startsWith('file://')) {
    let p = source.slice('file://'.length);
    if (/^\/[a-zA-Z]:[\\/]/.test(p)) p = p.slice(1);
    try { p = decodeURIComponent(p); } catch {}
    return { localPath: p };
  }
  if (source === '~' || source.startsWith('~/') || source.startsWith('~\\')) {
    return { localPath: source.replace(/^~/, os.homedir()) };
  }
  if (
    source.startsWith('/') ||
    source.startsWith('./') || source.startsWith('../') ||
    source.startsWith('.\\') || source.startsWith('..\\') ||
    /^[a-zA-Z]:[\\/]/.test(source) ||
    source.startsWith('\\\\')
  ) {
    return { localPath: source };
  }
  return { url: source };
}
