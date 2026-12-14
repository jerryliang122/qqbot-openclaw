/**
 * 统一富媒体发送入口
 *
 * 职责：
 *   1. 路径安全校验（只允许白名单目录下的本地文件）
 *   2. 类型推断（扩展名 / MIME / 显式指定）
 *   3. 路由分发（image / voice / video / file）
 *   4. 语音发送失败 fallback 到文件
 *
 * 所有出站媒体发送（channel.outbound.sendMedia / deliver pipeline / Message 工具）
 * 统一经过此入口。
 */
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { resolveAgentWorkspace } from '../adapter/workspace.js';
import type { ReplyTarget } from '@tencent-connect/qqbot-nodejs';
import type { QQBotGateway } from '../gateway/index.js';
import { tryGetQQBotRuntime } from '../runtime.js';
import { getAdapters } from '../adapter/resolve.js';
import type { PluginLogger } from '../utils/plugin-logger.js';
import { validateRemoteUrl, isRemoteHttpUrl } from '../utils/ssrf-guard.js';
import { resolveGatewayForSend, notRunningError } from './outbound-service.js';
import {
  isSsrfBlockedError,
  permanentLocalRejection,
  resolveSendFailure,
  type SendFailureKind,
} from './send-failure.js';
import { parseTarget } from './target.js';
import { reservePassiveReplyQuota } from '../features/passive-reserve.js';
import {
  isLocalFilePath,
  isDataUrl,
  normalizePath,
  getFileSize,
  inferMediaKind,
  inferMediaKindFromMime,
  isPathInAllowedRoots,
} from './local-file-router.js';
import { QQBOT_VOICE_SOFT_LIMIT_BYTES } from '../constants.js';
import type { MediaKind } from './outbound-service.js';

// ── 类型 ──

export interface SendMediaParams {
  /** 目标 (qqbot:c2c:xxx / qqbot:group:xxx) */
  to: string;
  /** 媒体源（URL / 本地路径 / data URL） */
  source: string;
  /** 附带文本 */
  text?: string;
  /** 显式指定类型（优先级最高） */
  mediaKind?: MediaKind;
  /** MIME type 提示（优先级次于 mediaKind） */
  mimeType?: string;
  /** 被动回复 ID */
  replyToId?: string;
  /** 账户 ID */
  accountId: string;
  /** 日志 */
  log?: PluginLogger;
  /** Agent ID（用于解析相对路径的工作区） */
  agentId?: string;
  /** 上层已原子预留配额；防止同一发送重复计数。 */
  quotaReserved?: boolean;
  /**
   * 引用回复（与 `replyToId` 正交）：只影响客户端是否渲染「引用回复」UI。
   * 锚点不可用（配额闸门拒绝 / 过期 / 死锚点）⇒ 不带引用。
   */
  messageReference?: { message_id: string };
}

export interface SendMediaResult {
  messageId?: string;
  error?: string;
  /** 是否走了 fallback 路径 */
  fallback?: boolean;
  /**
   * 失败分类（issue #194）。语义见 `src/outbound/send-failure.ts`：
   * - `not_dispatched` —— 明确没发出去（本地预检拒绝 / 平台明确拒绝），可重试；
   * - `dispatched` —— 明确已发出/已受理（平台已创建或已受理），不可重试；
   * - `unknown` —— 结果不明（网络/超时），不可重试。
   */
  failure?: SendFailureKind;
  /** 永久性本地预检拒绝 ⇒ 框架不重试 */
  permanent?: boolean;
  /** 原始错误对象（保留 cause） */
  cause?: unknown;
}

// ── 安全常量 ──

/** 收集临时目录根路径：os.tmpdir + Unix /tmp（处理 macOS /tmp→/private/tmp 符号链接） */
function resolveTempRoots(): string[] {
  const roots = new Set<string>();
  try {
    const tmp = os.tmpdir();
    roots.add(fs.existsSync(tmp) ? fs.realpathSync(tmp) : tmp);
  } catch { /* skip */ }
  // Unix: 解析 /tmp 真实路径，覆盖 macOS 符号链接场景
  if (process.platform !== 'win32') {
    try { roots.add(fs.realpathSync('/tmp')); } catch { /* skip */ }
  }
  return [...roots];
}

/**
 * 构建动态白名单目录列表。
 *
 * 从 openclaw 核心已解析的 workspaceDir 反向推导配置目录，
 * 同时保留已知配置目录名以向后兼容。
 */
function buildDynamicAllowedRoots(workspaceDir?: string): string[] {
  const home = os.homedir();
  const derivedBase = workspaceDir ? path.dirname(workspaceDir) : path.join(home, '.openclaw');
  const roots: string[] = [];
  const added = new Set<string>();

  const addRoot = (p: string) => {
    try {
      const real = fs.existsSync(p) ? fs.realpathSync(p) : p;
      if (!added.has(real)) {
        added.add(real);
        roots.push(real);
      }
    } catch { /* skip */ }
  };

  // 已知配置目录名（包括默认和开发模式）
  const knownBases = [path.join(home, '.openclaw'), path.join(home, '.openclaw-dev')];

  // 当前配置目录优先（从 workspaceDir 反推）
  if (workspaceDir) {
    addRoot(path.join(derivedBase, 'media'));
    addRoot(path.join(derivedBase, 'workspace'));
    addRoot(path.join(derivedBase, 'outbound'));
    addRoot(workspaceDir);
  }

  // 所有已知配置目录（去重，确保向后兼容）
  for (const base of knownBases) {
    addRoot(path.join(base, 'media'));
    addRoot(path.join(base, 'workspace'));
    addRoot(path.join(base, 'outbound'));
  }

  // 临时目录
  for (const t of resolveTempRoots()) addRoot(t);

  return roots;
}

/** 入站 Base64 / Data URL 最大字节数（10MB） */
const MAX_DATA_URL_BYTES = 10 * 1024 * 1024;

// ── 统一入口 ──

/**
 * 决定出站媒体投递类型
 *
 * 优先级：显式 `mediaKind` > `mimeType` > 文件扩展名。
 * 随后按平台软限制做**显式降级**：语音（file_type=3）超过 20MB 软限制时
 * 改按文件（file_type=4）投递——官方文档《富媒体消息概述》写的是
 * 「超过软限制会降级为文件类型上传，超过硬限制会报错」。
 * 平台侧降级是隐式的（我们拿不到文件卡片的名字），这里显式做，结果一致但可预期。
 *
 * 注意：语音**没有时长限制**，只有体积限制——「60 秒以内是语音条」是体积与时长的
 * 相关性错觉（TTS 语音通常只有几百 KB～1 MB，远低于 20 MB）。
 */
export function resolveOutboundMediaKind(params: {
  mediaKind?: MediaKind;
  mimeType?: string;
  path: string;
  isLocal: boolean;
  sizeBytes?: number;
}): MediaKind {
  let kind = params.mediaKind
    ?? (params.mimeType ? inferMediaKindFromMime(params.mimeType) : undefined)
    ?? inferMediaKind(params.path);

  if (
    kind === 'voice'
    && params.isLocal
    && params.sizeBytes !== undefined
    && params.sizeBytes > QQBOT_VOICE_SOFT_LIMIT_BYTES
  ) {
    kind = 'file';
  }
  return kind;
}

/**
 * 统一富媒体发送入口
 */
export async function sendMedia(params: SendMediaParams): Promise<SendMediaResult> {
  const { source, accountId, log } = params;
  const mlog = log?.child('media');

  if (!source) {
    mlog?.error('source is empty');
    return localRejection('sendMedia: source is required');
  }

  // 1. 安全校验 + 路径规范化
  const wsDir = resolveWorkspaceFromAgent(params.agentId);
  mlog?.debug(`resolveMediaPath source=${source} agentId=${params.agentId ?? 'none'} workspaceDir=${wsDir ?? 'none'}`);
  const resolved = await resolveMediaPath(source, mlog, wsDir);
  if (!resolved.ok) {
    mlog?.error(`resolveMediaPath failed: ${resolved.error}`);
    // 路径解析失败 = 本地预检拒绝：根本没碰平台 ⇒ 确定没发出去，且重试
    // 也不会变（同一个源还是解析不出来）⇒ 框架不重试（issue #194）。
    return localRejection(resolved.error);
  }

  // 2. 推断类型（语音超 20MB 软限制 → 显式降级为文件，见 resolveOutboundMediaKind）
  const sizeBytes = resolved.isLocal ? getFileSize(resolved.path) : undefined;
  const kind = resolveOutboundMediaKind({
    mediaKind: params.mediaKind,
    mimeType: params.mimeType,
    path: resolved.path,
    isLocal: resolved.isLocal,
    sizeBytes: sizeBytes !== undefined && sizeBytes >= 0 ? sizeBytes : undefined,
  });
  if (
    kind === 'file'
    && sizeBytes !== undefined
    && sizeBytes > QQBOT_VOICE_SOFT_LIMIT_BYTES
    && (params.mediaKind ?? inferMediaKind(resolved.path)) === 'voice'
  ) {
    const sizeMB = (sizeBytes / (1024 * 1024)).toFixed(1);
    mlog?.warn(
      `voice exceeds platform soft limit (${sizeMB}MB > 20MB) → sending as file instead`,
    );
  }

  // 3. 获取 gateway（带单账号回退：issue #15——message 工具主动发媒体时
  //    请求键可能解析到未运行的 "default"，单账号部署回退到唯一运行中的网关）。
  //    配额记账用 resolved.accountId（实际发送账号），见 resolveGatewayForSend 注释。
  const sendGateway = resolveGatewayForSend(accountId);
  if (!sendGateway) {
    // 账号未运行 = 本地预检拒绝（issue #194）
    return localRejection(notRunningError(accountId));
  }
  const gw = sendGateway.gw;

  const target = parseTarget(params.to);

  // 配额预留走统一入口（features/passive-reserve.ts）：**自动补齐 receivedAt**
  // ——此前本路径直接调 checkAndConsumePassiveReplyQuota 且**漏传 receivedAt**
  // ⇒ 配额条目缺失（容量淘汰）时回落 now+TTL 重建窗口，窗口起点被静默搬到
  // 当下、给出超出平台真实窗口的 expiresAt ⇒ 平台拒绝。
  const reservation = reservePassiveReplyQuota({
    accountId: sendGateway.accountId,
    msgId: params.replyToId,
    scope: target.scope,
    targetId: target.targetId,
    quotaReserved: params.quotaReserved,
    log,
  });
  const sendParams: SendMediaParams = {
    ...params,
    replyToId: reservation.canReply ? params.replyToId : undefined,
    // 锚点不可用 ⇒ 降级主动 ⇒ 不带引用（不能引用一条不存在的消息）。
    messageReference: reservation.canReply ? params.messageReference : undefined,
  };

  // 4. 路由分发
  let result: SendMediaResult;
  switch (kind) {
    case 'voice':
      result = await sendVoiceMedia(gw, target, resolved.path, sendParams);
      break;
    case 'video':
      result = await sendVideoMedia(gw, target, resolved.path, sendParams);
      break;
    case 'file':
      result = await sendFileMedia(gw, target, resolved.path, sendParams);
      break;
    case 'image':
    default:
      result = await sendImageMedia(gw, target, resolved.path, sendParams);
      break;
  }
  if (result.error) reservation.rollback();
  return result;
}

// ── 路径安全校验 ──

interface ResolveResult {
  ok: true;
  path: string;
  isLocal: boolean;
}

interface ResolveError {
  ok: false;
  error: string;
}

async function resolveMediaPath(source: string, log?: SendMediaParams['log'], workspaceDir?: string): Promise<ResolveResult | ResolveError> {
  const normalized = normalizePath(source);

  // Data URL → 大小限制检查
  if (isDataUrl(normalized)) {
    if (normalized.length > MAX_DATA_URL_BYTES) {
      const sizeMB = (normalized.length / (1024 * 1024)).toFixed(1);
      return { ok: false, error: `Data URL 过大（${sizeMB}MB，最大 10MB）` };
    }
    return { ok: true, path: normalized, isLocal: false };
  }

  // 远程 URL → SSRF 安全检查（判定唯一事实源：isRemoteHttpUrl）
  if (isRemoteHttpUrl(normalized)) {
    const remote = normalized.trim();
    try {
      await validateRemoteUrl(remote);
    } catch (err) {
      log?.warn(`SSRF blocked for media URL: ${normalized}`);
      return { ok: false, error: `媒体 URL 被 SSRF 防护拦截: ${err instanceof Error ? err.message : String(err)}` };
    }
    return { ok: true, path: remote, isLocal: false };
  }

  // 纯文件名→工作区兜底查找
  if (!isLocalFilePath(normalized)) {
    const resolved = resolveWorkingFile(normalized, workspaceDir);
    if (resolved) {
      return resolveAllowedLocalPath(resolved, workspaceDir, log);
    }
    return { ok: true, path: normalized, isLocal: false };
  }

  return resolveAllowedLocalPath(normalized, workspaceDir, log);
}

/** 所有本地路径（包括纯文件名兜底）统一经过 realpath + 根目录白名单校验。 */
function resolveAllowedLocalPath(
  source: string,
  workspaceDir?: string,
  log?: SendMediaParams['log'],
): ResolveResult | ResolveError {
  const resolved = path.resolve(source);
  if (!fs.existsSync(resolved)) {
    return { ok: false, error: `File not found: ${resolved}` };
  }

  let real: string;
  try {
    real = fs.realpathSync(resolved);
  } catch {
    return { ok: false, error: `Cannot resolve path: ${resolved}` };
  }

  // 动态白名单：静态根目录 + 当前 agent 工作区
  const dynamicRoots = buildDynamicAllowedRoots(workspaceDir);
  const allowed = isPathInAllowedRoots(real, dynamicRoots);

  if (!allowed) {
    log?.warn(`path blocked — not in allowed directory: ${real}`);
    return { ok: false, error: `文件路径不在允许的目录中` };
  }

  return { ok: true, path: real, isLocal: true };
}

/** Agent ID → workspaceDir（动态加载 plugin-sdk/health） */
function resolveWorkspaceFromAgent(agentId?: string): string | undefined {
  const cfg = resolveConfigViaAdapter();
  if (!cfg) return undefined;
  return resolveAgentWorkspace(cfg, agentId);
}

/** 通过 adapter 获取配置 */
function resolveConfigViaAdapter(): Record<string, unknown> | undefined {
  try {
    const rt = tryGetQQBotRuntime();
    if (!rt) return undefined;
    return getAdapters(rt).getConfig?.();
  } catch { return undefined; }
}

/** 纯文件名在 cwd + 工作区兜底查找 */
function resolveWorkingFile(name: string, workspaceDir?: string): string | null {
  for (const p of [path.resolve(name), workspaceDir ? path.join(workspaceDir, name) : null]) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

// ── 各类型 sender ──

async function sendImageMedia(
  gw: QQBotGateway,
  target: ReplyTarget,
  source: string,
  params: SendMediaParams,
): Promise<SendMediaResult> {
  try {
    const result = await gw.sendMedia(target, source, {
      text: params.text,
      msgId: params.replyToId,
      messageReference: params.messageReference,
    });
    return { messageId: result.id };
  } catch (err) {
    return platformFailure(err);
  }
}

async function sendVoiceMedia(
  gw: QQBotGateway,
  target: ReplyTarget,
  source: string,
  params: SendMediaParams,
): Promise<SendMediaResult> {
  // 语音源路由：本地 → { localPath }，URL → { url }，其他 → { base64 }
  const voiceSource = resolveVoiceSource(source);

  try {
    const result = await gw.sendVoice(target, voiceSource, {
      msgId: params.replyToId,
      messageReference: params.messageReference,
    });
    return { messageId: result.id };
  } catch (err) {
    // SSRF 拦截 = 本地预检拒绝（永久）：**绝不**降级成文件再发一次——
    // 同一个被拦地址换个媒体类型仍解析到内网，二次尝试只会重复失败
    // （还会多烧一次主动预算）。
    if (isSsrfBlockedError(err)) {
      return localRejection(formatErr(err), err);
    }
    // 语音失败 → fallback 到文件发送
    params.log?.child('media')?.warn(`sendVoice failed (${formatErr(err)}), falling back to sendFile`);
    try {
      const fileName = path.basename(source);
      const fallback = await gw.sendFile(target, source, {
        text: params.text,
        msgId: params.replyToId,
        fileName,
        messageReference: params.messageReference,
      });
      return { messageId: fallback.id, fallback: true };
    } catch (fallbackErr) {
      // 语音 + 文件降级都失败 ⇒ 结果不明（两次尝试都可能已到平台侧）
      return {
        error: `voice: ${formatErr(err)} | fallback file: ${formatErr(fallbackErr)}`,
        failure: 'unknown',
        permanent: false,
        cause: err,
      };
    }
  }
}

async function sendVideoMedia(
  gw: QQBotGateway,
  target: ReplyTarget,
  source: string,
  params: SendMediaParams,
): Promise<SendMediaResult> {
  try {
    const result = await gw.sendVideo(target, source, {
      text: params.text,
      msgId: params.replyToId,
      messageReference: params.messageReference,
    });
    return { messageId: result.id };
  } catch (err) {
    return platformFailure(err);
  }
}

async function sendFileMedia(
  gw: QQBotGateway,
  target: ReplyTarget,
  source: string,
  params: SendMediaParams,
): Promise<SendMediaResult> {
  try {
    const fileName = path.basename(source);
    const result = await gw.sendFile(target, source, {
      text: params.text,
      msgId: params.replyToId,
      fileName,
      messageReference: params.messageReference,
    });
    return { messageId: result.id };
  } catch (err) {
    return platformFailure(err);
  }
}

// ── 辅助 ──

function resolveVoiceSource(source: string): { url?: string; base64?: string; localPath?: string } {
  if (isRemoteHttpUrl(source)) {
    return { url: source.trim() };
  }
  if (source.startsWith('data:') || (!source.startsWith('/') && !source.startsWith('./') && !source.startsWith('../') && !source.startsWith('~'))) {
    // data URL 或纯 base64 字符串
    const commaIdx = source.indexOf(',');
    return { base64: commaIdx > 0 ? source.slice(commaIdx + 1) : source };
  }
  return { localPath: source };
}

function formatErr(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/**
 * 本地预检拒绝的失败结果（issue #194）：确定没发出去 + 永久（不重试）。
 */
function localRejection(message: string, cause?: unknown): SendMediaResult {
  const failure = permanentLocalRejection(message, cause);
  return {
    error: message,
    failure: failure.failure,
    permanent: failure.permanent,
    cause: failure.cause,
  };
}

/**
 * 平台侧发送失败的失败结果（issue #194）：按错误形态判定「确定没发出去」
 * 还是「结果不明」。
 *
 * ⚠️ SSRF 拦截不是平台失败——它是**发送前的本地预检拒绝**（消息根本没
 * 到平台）⇒ 由 `resolveSendFailure` 判为 `not_dispatched` + 永久，
 * 框架不重试；其余错误仍走 `classifySendFailure` 的三态口径。
 */
function platformFailure(err: unknown): SendMediaResult {
  const failure = resolveSendFailure(err);
  return {
    error: formatErr(err),
    failure: failure.failure,
    permanent: failure.permanent,
    cause: failure.cause,
  };
}
