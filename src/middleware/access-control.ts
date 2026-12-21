/**
 * 动态访问控制中间件。
 *
 * 从 ctx.state.policy（由 policy-injector 注入）动态读取策略，支持配置热更新。
 * 模式：disabled | open | allowlist | pairing（仅 c2c）
 *
 * 白名单未命中一律 `ctx.stop`，但**必须让用户看得见**：c2c 恒回一条带自身
 * OpenID 的诊断提示、群仅在被 @/引用 bot 时回告（见 features/access-notice.ts）。
 * `disabled`（管理员显式总闸）与 `pairing`（已有配对挑战文案）保持原样。
 */
import type { Middleware } from '@tencent-connect/qqbot-nodejs';
import { getPairingApi } from '../adapter/pairing.js';
import { normalizeAllowFromEntry, normalizeAllowFromList } from '../utils/allow-from.js';
import { shortId } from '../utils/redaction.js';
import { DEFAULT_ACCOUNT_ID } from '../config.js';
import {
  ACCESS_NOTICE_SEND_TIMEOUT_MS,
  buildAccessNoticeText,
  isMessageAddressedToBot,
  NoticeSendTimeoutError,
  reserveAccessNotice,
  withNoticeTimeout,
} from '../features/access-notice.js';


/**
 * 创建动态访问控制中间件。
 *
 * 决策优先级：
 *   1. disabled → 拒绝
 *   2. open → 放行
 *   3. allowlist → allowFrom 匹配（默认模式）
 *   4. pairing → allowFrom + pairing store，未配对发起挑战
 */
export function dynamicAccessControl(params: {
  accountId: string;
  getRuntime: () => any;
  /**
   * 拒绝提示发送的本地超时上限。生产用默认值；测试注入极短值以复现
   * 「发送请求挂住」而不必等满 8s。
   */
  noticeTimeoutMs?: number;
}): Middleware {
  const { accountId, getRuntime, noticeTimeoutMs = ACCESS_NOTICE_SEND_TIMEOUT_MS } = params;

  return async (ctx, next) => {
    const p = ctx.state.policy as Record<string, unknown> | undefined;
    const isGroup = ctx.message.kind === 'group';
    // 群兜底与 access-policy / manifest default 同值（issue #160）。该兜底只在
    // ctx.state.policy 整体缺失时生效——policy-injector 总会注入 groupMode——
    // 此时名单必为空、走下方空名单放行，与 open 同效。
    const mode: string = isGroup
      ? (p?.groupMode as string) ?? 'allowlist'
      : (p?.c2cMode as string) ?? 'allowlist';

    if (mode === 'disabled') {
      markChannelAdmission(ctx, false, 'policy-disabled');
      ctx.log?.info?.(`[access] blocked ${isGroup ? 'group' : 'c2c'} from ${shortId(ctx.message.senderId)}: policy disabled`);
      ctx.stop('access:policy_disabled');
      return;
    }
    if (mode === 'open') {
      markChannelAdmission(ctx, true, 'policy-open');
      await next();
      return;
    }

    // allowlist / pairing：c2c 用 allowFrom，group 用 groupAllowFrom
    // 归一口径见 utils/allow-from.ts（与 core formatAllowFrom 钩子语义一致）；
    // 「空名单 ⇒ 开放」的长度判断基于**原始**名单——纯空白条目归一后为空，
    // 不应把「写了无效条目」翻转成开放。
    const rawAllowList: string[] = isGroup
      ? ((p?.groupAllowFrom as string[]) ?? [])
      : ((p?.allowFrom as string[]) ?? []);
    const allowList = normalizeAllowFromList(rawAllowList);
    if (!rawAllowList.length || allowList.includes('*')) {
      markChannelAdmission(ctx, true, 'allowlist-open');
      await next();
      return;
    }

    // 匹配用归一化结论；回告文案 / 节流键沿用原始 id（平台真实形态，
    // 用户照抄进配置才与平台一致），两者不得混用。
    const rawId = isGroup
      ? (ctx.message.groupOpenid ?? '')
      : (ctx.message.senderId as string);
    const id = normalizeAllowFromEntry(rawId);
    if (allowList.includes(id)) {
      markChannelAdmission(ctx, true, 'allowlist-match');
      await next();
      return;
    }

    // allowlist 未匹配 → pairing 模式尝试 pairing store（仅 c2c）
    if (mode === 'pairing' && !isGroup) {
      await checkPairingMode(ctx, next, {
        accountId,
        getRuntime,
        senderId: ctx.message.senderId as string,
      });
      return;
    }

    // 未匹配 → 拒绝 + 回告原因（诊断入口，见 features/access-notice.ts 边界说明）
    const listLabel = isGroup ? 'groupAllowFrom' : 'allowFrom';
    markChannelAdmission(ctx, false, 'not-allowlisted');
    ctx.log?.info?.(
      `[access] blocked ${isGroup ? 'group' : 'c2c'} from ${shortId(rawId)}: not in ${listLabel}`,
    );
    await notifyNotAllowlisted(ctx, { accountId, isGroup, id: rawId, timeoutMs: noticeTimeoutMs });
    ctx.stop('access:not_allowlisted');
  };
}

/**
 * 白名单未命中时给被拒者回一条可操作提示（受节流保护）。
 *
 * c2c 恒回告；群仅在被 @/引用 bot 时回告——群提示是公开广播，bot 被拉进
 * 陌生群时逐条回「本群不在白名单」等于对外广播白名单配置，全量推送群里
 * 还会变刷屏。发送失败只降级为静默（记 WARN），绝不让提示失败反过来把
 * `ctx.stop` 之外的链路带崩。
 */
async function notifyNotAllowlisted(
  ctx: any,
  opts: { accountId: string; isGroup: boolean; id: string; timeoutMs: number },
): Promise<void> {
  const { accountId, isGroup, id } = opts;
  const scope = isGroup ? 'group' : 'c2c';

  if (isGroup && !isMessageAddressedToBot(ctx.message, ctx.bot?.appId, accountId)) {
    ctx.log?.info?.(
      `[access] group ${shortId(id)} not in groupAllowFrom; skipping notice (message not addressed to bot)`,
    );
    return;
  }

  const reservation = reserveAccessNotice({ accountId, scope, id });
  if (!reservation.allowed) {
    ctx.log?.info?.(
      `[access] notice suppressed for ${scope} ${shortId(id)}: ${reservation.reason} throttle hit`,
    );
    return;
  }

  const text = buildAccessNoticeText({ scope, id, accountId });
  try {
    // 被动回复锚点取自 ctx.replyTarget.msgId —— SDK 的 deriveReplyTarget 在
    // handleInboundMessage 组链之前就把入站 messageId 挂到 replyTarget 上，
    // sendText 见 msgId 即下发 body.msg_id（SDK 直发，锚点=被拒消息自身，
    // 不占配额记账）。历史上不能改走网关是因池化选取会挑到更早的缓存
    // msg_id——2026-11-03 池化已移除（显式锚点 or 主动模型），SDK 直发
    // 行为保持不变。
    //
    // 套本地超时：请求挂住就永远走不到 ctx.stop。
    await withNoticeTimeout(ctx.bot.sendText(ctx.replyTarget, text), opts.timeoutMs);
    ctx.log?.info?.(`[access] sent not-allowlisted notice to ${scope} ${shortId(id)}`);
  } catch (err) {
    // 超时 = 结果不明（平台可能已投递）→ **保留冷却不回滚**，否则紧接着的
    // 下一条被拒消息会再发一遍，用户收到重复诊断；等冷却窗口过去自然恢复。
    if (!(err instanceof NoticeSendTimeoutError)) {
      reservation.release();
    }
    ctx.log?.warn?.(
      `[access] not-allowlisted notice send failed for ${scope} ${shortId(id)}` +
        `${err instanceof NoticeSendTimeoutError ? ' (timeout, cooldown kept)' : ''}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * pairing 模式：检查 pairing store + 发起配对挑战。
 */
async function checkPairingMode(
  ctx: any,
  next: () => Promise<void>,
  opts: { accountId: string; getRuntime: () => any; senderId: string },
): Promise<void> {
  const api = getPairingApi();

  try {
    const storeIds = await api.readAllowFromStore({
      channel: 'qqbot',
      accountId: opts.accountId,
    });
    // pairing store 与发送者同走归一化事实源（utils/allow-from.ts）：
    // store 内是 challenge 时的原始 openid，常态下归一为恒等；两侧同向
    // 归一不改变既有结论，仅多出对前缀 / 大小写 / 空白变体的容错。
    const normalizedStoreIds = normalizeAllowFromList(storeIds);
    if (
      normalizedStoreIds.includes('*') ||
      normalizedStoreIds.includes(normalizeAllowFromEntry(opts.senderId))
    ) {
      markChannelAdmission(ctx, true, 'pairing-approved');
      await next();
      return;
    }

    const challenge = await api.issueChallenge({
      channel: 'qqbot',
      id: opts.senderId,
      accountId: opts.accountId,
    });
    // 配对文案以框架 `buildPairingReply` 为基底，它自带
    // `openclaw pairing approve qqbot <code>`（默认账户口径）。插件曾在此
    // 追加 `/bot-pairing approve` 提示，该斜杠命令已随本次移除退役，故删除。
    // 但框架文案不含账户信息：`issueChallenge` 带 `opts.accountId` 发起，
    // 命名账户上照框架提示执行会落到默认账户、配对批不下来——**仅命名账户**
    // 追加插件自身审批路径的参数形态（见 adapter/pairing.ts 的 approveViaCli：
    // `pairing approve --channel <channel> [--account <accountId>] <code>`）。
    // 默认账户不追加，避免与框架文案重复。
    // buildReply 是异步的（配对运行时是 ESM-only 子路径，见 adapter/pairing.ts）
    let reply = await api.buildReply({
      code: challenge.code,
      channel: 'qqbot',
    });
    if (opts.accountId !== DEFAULT_ACCOUNT_ID) {
      reply = [
        reply,
        '',
        '命名账户请改用带 --account 的审批命令（框架提示默认作用于 default 账户）：',
        '',
        '```',
        `openclaw pairing approve --channel qqbot --account ${opts.accountId} ${challenge.code}`,
        '```',
      ].join('\n');
    }

    ctx.log?.info?.(`[access] pairing required for ${shortId(opts.senderId)}`);
    markChannelAdmission(ctx, false, 'pairing-required');
    await ctx.bot.sendText(ctx.replyTarget, reply).catch((err: unknown) => {
      ctx.log?.warn?.(`[access] pairing challenge send failed: ${err instanceof Error ? err.message : String(err)}`);
    });
    ctx.stop('access:pairing_required');
  } catch (err) {
    ctx.log?.error?.(`[access] pairing error: ${(err as Error).message}`);
    ctx.stop(`access:pairing_error: ${(err as Error).message}`);
  }
}

/**
 * 把**渠道准入的真实结论**写进 `ctx.state`。
 *
 * dispatch 侧的命令授权只能读这份事实（`ctx.state.channelAdmission`），
 * **不得**在 dispatch 里凭空构造 `admitted: true`——否则"群 openid 白名单
 * 放行"会被误读成"群成员有权执行命令"（issue #263 任务 A 的 P0）。
 *
 * 缺省（中间件没写过）⇒ dispatch 侧按 **fail-closed** 处理（未准入）。
 */
function markChannelAdmission(ctx: any, admitted: boolean, reason: string): void {
  const state = ctx.state as Record<string, unknown> | undefined;
  if (!state) return;
  state.channelAdmission = { admitted, reason };
}
