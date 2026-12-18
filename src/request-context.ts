/**
 * 请求级上下文（基于 AsyncLocalStorage）
 *
 * 解决并发消息下工具获取当前会话信息的竞态问题。
 * gateway 在处理每条入站消息时通过 runWithRequestContext() 建立作用域，
 * 作用域内的所有异步代码（包括 AI agent 调用、tool execute）
 * 都能通过 getRequestContext() 安全地拿到当前请求的上下文。
 */
import type { MemberRole } from './features/room-moderation.js';
import { sharedState } from './utils/shared-state.js';
import { AsyncLocalStorage } from 'node:async_hooks';

export interface RequestContext {
  /** 投递目标地址，如 qqbot:c2c:xxx 或 qqbot:group:xxx */
  target: string;
  /** 当前请求的 QQBot 账户 ID（多账户场景） */
  accountId?: string;
  appId?: string;
  /** 当前消息 ID */
  messageId?: string;
  /** 发送者 open_id */
  openId?: string;
  adminTurn?: GroupAdminTurn;
}

// 入站与工具调用可能来自两份插件实例，必须共享同一个异步作用域。
const asyncLocalStorage = sharedState('requestContext.storage', () => new AsyncLocalStorage<RequestContext>());

/**
 * 在请求级作用域中执行回调
 */
export function runWithRequestContext<T>(ctx: RequestContext, fn: () => T): T {
  return asyncLocalStorage.run(ctx, fn);
}

/**
 * 获取当前请求的上下文
 */
export function getRequestContext(): RequestContext | undefined {
  return asyncLocalStorage.getStore();
}

/** 仅为当前单发言人、单条群请求签发。排队任务或缓存的工具不能沿用已结束的请求。 */
export interface GroupAdminTurn {
  groupId: string;
  accountId: string;
  appId: string;
  messageId: string;
  senderId: string;
  sessionKey: string;
  signal?: AbortSignal;
  roomEvent?: boolean;
  role?: MemberRole;
  sentAt?: number;
  autoMuteSeconds?: number;
}

export async function withGroupAdminTurn<T>(turn: GroupAdminTurn | undefined, run: () => Promise<T>): Promise<T> {
  const ctx = getRequestContext();
  if (!ctx) return run();
  const current: RequestContext = { ...ctx, adminTurn: undefined };
  if (turn && ctx.accountId === turn.accountId && ctx.appId === turn.appId
    && ctx.target === 'qqbot:group:' + turn.groupId && ctx.openId === turn.senderId
    && ctx.messageId === turn.messageId && turn.messageId && turn.sessionKey) {
    current.adminTurn = turn;
  }
  try {
    return await runWithRequestContext(current, run);
  } finally {
    current.adminTurn = undefined;
  }
}
