import { createPluginLogger } from "../utils/plugin-logger.js";

const log = createPluginLogger({ prefix: '[proactive]' });

/**
 * QQ Bot 主动发送消息模块
 * 
 * 该模块提供以下能力：
 * 1. 记录已知用户（曾与机器人交互过的用户）
 * 2. 主动发送消息给用户或群组
 * 3. 查询已知用户列表
 */

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { ResolvedQQBotAccount } from "../types.js";

// ============ 类型定义（本地） ============

/**
 * 已知用户信息
 */
export interface KnownUser {
  type: "c2c" | "group" | "channel";
  openid: string;
  accountId: string;
  nickname?: string;
  firstInteractionAt: number;
  lastInteractionAt: number;
}

/**
 * 主动发送消息选项
 */
export interface ProactiveSendOptions {
  to: string;
  text: string;
  type?: "c2c" | "group" | "channel";
  imageUrl?: string;
  accountId?: string;
}

/**
 * 主动发送消息结果
 */
export interface ProactiveSendResult {
  success: boolean;
  messageId?: string;
  timestamp?: number | string;
  error?: string;
}

/**
 * 列出已知用户选项
 */
export interface ListKnownUsersOptions {
  type?: "c2c" | "group" | "channel";
  accountId?: string;
  sortByLastInteraction?: boolean;
  limit?: number;
}
import {
  getBotForAccount,
} from "../bot-instance.js";
import { resolveQQBotAccount } from "../config.js";
// 主动直发记账：本模块的两个直发 helper 绕过网关（bot.sendText SDK 直达），
// 若不在此记账，每日主动预算会低估真实发送量
// （Sourcery 评审 #85 意见 3）。与网关口径一致：发送尝试即计数。
import { recordProactiveSend } from "./proactive-budget.js";
import { shortId } from "../utils/redaction.js";
import type { OpenClawConfig } from "openclaw/plugin-sdk";

// ============ 用户存储管理 ============

/**
 * 已知用户存储
 *
 * 文件落在 `.openclaw/qqbot/data/known-users.json`，结构 = `KnownUser[]`
 * （**运维脚本 `scripts/proactive-api-server.ts` / `scripts/send-proactive.ts`
 * 只经由本模块的导出函数消费，不直接读文件** ⇒ 结构保持不变）。
 *
 * ## 为什么不是「每条消息同步全量写盘」（issue #133）
 *
 * 记账发生在**入站热路径**（每条消息一次）。此前每次都 `statSync` 探测 +
 * `writeFileSync` 全量重写整个 JSON ⇒ 阻塞事件循环，且成本 O(用户数)。
 *
 * 现行口径：
 * - **写盘**：异步 + 去抖（窗口内 N 条消息合并成 1 次写盘）；
 * - **读盘**：入站路径**完全不读盘**（内存表 + 增量记录）；
 * - **上限**：内存与落盘都按 `MAX_KNOWN_USERS` 封顶（超限淘汰最旧）；
 * - **TTL**：超过 `KNOWN_USER_TTL_MS` 未交互的条目淘汰。
 *
 * 已知用户语义不变：键仍是 `accountId:type:openid`，`firstInteractionAt`
 * 保留首次交互时刻，`nickname` 沿用最近一次非空昵称。
 */
import { getQQBotDataDir } from "../utils/platform.js";

let storageDir = getQQBotDataDir("data");
let knownUsersFile = path.join(storageDir, "known-users.json");

/** 落盘去抖窗口（毫秒）：窗口内的多条消息合并成 1 次写盘（测试钩子可临时覆盖） */
let flushDebounceMs = 5_000;

/** 落盘连续失败上限：达到后暂停自动重试，等下次 recordKnownUser 再重新计次 */
const FLUSH_MAX_ATTEMPTS = 3;

/** 内存与落盘的条数上限（超限按 lastInteractionAt 淘汰最旧的） */
const MAX_KNOWN_USERS = 5_000;

/** 条目 TTL（毫秒）：超过 30 天未交互即淘汰 */
const KNOWN_USER_TTL_MS = 30 * 24 * 60 * 60_000;

const fsp = fs.promises;

/** 已加载的内存表（null = 尚未加载） */
let knownUsersCache: Map<string, KnownUser> | null = null;
/** 是否已完成首次加载 */
let knownUsersLoaded = false;
/** 正在进行的异步加载（并发调用共享同一个 promise） */
let loadPromise: Promise<void> | null = null;
/**
 * 加载代次：状态被重置（测试钩子 / 存储目录切换）时自增 ⇒
 * **在途的旧加载结果作废**（否则它会用旧文件内容覆盖掉新记录）。
 */
let loadGeneration = 0;
/**
 * 加载完成前到达的记录（先攒着，加载完再合并进内存表）。
 * 存的是**已合并的完整 KnownUser**（带 firstInteractionAt）：同一用户在首次
 * 加载完成前可能连发多条消息，必须按 key 合并而非替换，才能把「最早交互时刻」
 * 带进 installLoaded（#151 review）。
 */
const pendingRecords = new Map<string, KnownUser>();
/** 是否有未落盘的变更 */
let dirty = false;
/** 落盘连续失败次数（成功清零；达到 FLUSH_MAX_ATTEMPTS 暂停自动重试） */
let flushFailures = 0;
/** 去抖定时器 */
let flushTimer: NodeJS.Timeout | null = null;
/** 串行化的落盘链（避免并发写同一个文件） */
let flushChain: Promise<void> = Promise.resolve();

/**
 * 生成用户唯一键
 */
function getUserKey(type: string, openid: string, accountId: string): string {
  return `${accountId}:${type}:${openid}`;
}

/**
 * 一条入站增量：热路径原始记录不带 firstInteractionAt；pending 合并后的
 * 记录会带上（保留最早交互时刻），applyRecord 据此对齐首次交互语义。
 */
type KnownUserDelta = Omit<KnownUser, "firstInteractionAt"> & { firstInteractionAt?: number };

/**
 * 把一条记录并进内存表（保持「首次交互时刻 + 最近昵称」的既有语义）。
 *
 * 同款口径也用于 pendingRecords 的按 key 合并（#151 review）：
 * - `firstInteractionAt`：目标表已有则沿用，否则用记录自带的（pending 合并后
 *   保留的最早时刻），再否则用本次时刻 ⇒ **最早**；
 * - `nickname`：本次非空值优先，否则沿用已有非空昵称 ⇒ **任一非空**；
 * - `lastInteractionAt`：取已有 / 本次的较大值 ⇒ **最新**（TTL 与淘汰依据）。
 */
function applyRecord(
  users: Map<string, KnownUser>,
  key: string,
  user: KnownUserDelta,
): void {
  const existing = users.get(key);
  const now = user.lastInteractionAt || Date.now();
  users.set(key, {
    ...user,
    lastInteractionAt: Math.max(existing?.lastInteractionAt ?? 0, now),
    firstInteractionAt: existing?.firstInteractionAt ?? user.firstInteractionAt ?? now,
    // 更新昵称（如果有新的）
    nickname: user.nickname || existing?.nickname,
  });
}

/**
 * TTL + 上限淘汰（内存与落盘共用同一口径）
 */
function pruneUsers(users: Map<string, KnownUser>, now = Date.now()): void {
  for (const [key, user] of users) {
    const last = user.lastInteractionAt ?? 0;
    if (now - last > KNOWN_USER_TTL_MS) users.delete(key);
  }
  if (users.size <= MAX_KNOWN_USERS) return;
  // 超限 ⇒ 淘汰最旧的（按 lastInteractionAt 升序）
  const ordered = [...users.entries()].sort((a, b) => a[1].lastInteractionAt - b[1].lastInteractionAt);
  const excess = users.size - MAX_KNOWN_USERS;
  for (let i = 0; i < excess; i += 1) users.delete(ordered[i]![0]);
}

/**
 * 解析文件内容（TTL 过滤 + 非法条目丢弃）
 */
function parseKnownUsers(raw: string, now = Date.now()): Map<string, KnownUser> {
  const users = new Map<string, KnownUser>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return users;
  }
  if (!Array.isArray(parsed)) return users;
  for (const entry of parsed) {
    if (!entry || typeof entry !== "object") continue;
    const user = entry as KnownUser;
    if (typeof user.openid !== "string" || !user.openid) continue;
    if (typeof user.accountId !== "string") continue;
    const last = user.lastInteractionAt ?? 0;
    if (now - last > KNOWN_USER_TTL_MS) continue; // TTL 淘汰
    users.set(getUserKey(user.type, user.openid, user.accountId), user);
  }
  return users;
}

/**
 * 安装加载结果（合并加载期间攒下的记录）
 */
function installLoaded(users: Map<string, KnownUser>): Map<string, KnownUser> {
  for (const [key, user] of pendingRecords) applyRecord(users, key, user);
  pendingRecords.clear();
  // 安装即裁剪（TTL + 条数上限）：parseKnownUsers 只过滤文件内容的 TTL，
  // 内存缓存的老化与条数上限此前只在 flushKnownUsers 里做 ⇒ 过期/超量用户
  // 在只读查询与广播里仍可见（#151 review）。纯内存操作，不涉及同步 IO。
  pruneUsers(users);
  knownUsersCache = users;
  knownUsersLoaded = true;
  return users;
}

/**
 * 异步加载已知用户（**入站路径不用它**——那里只攒增量）
 */
async function ensureLoadedAsync(): Promise<void> {
  if (knownUsersLoaded) return;
  if (!loadPromise) {
    const generation = loadGeneration;
    loadPromise = (async () => {
      // null = 没有权威快照（非 ENOENT 读错）；空 Map = 文件不存在（ENOENT）⇒ 空表即权威
      let users: Map<string, KnownUser> | null = new Map<string, KnownUser>();
      try {
        users = parseKnownUsers(await fsp.readFile(knownUsersFile, "utf-8"));
      } catch (err) {
        const code = (err as { code?: string } | null)?.code;
        if (code !== "ENOENT") {
          // 非 ENOENT 读错（权限 / IO 等）⇒ **不能把空表当权威快照装进内存**：
          // 否则后续落盘会把空表写回、抹掉磁盘上的既有用户。这里不装表、
          // 不触发落盘（knownUsersLoaded 保持 false ⇒ flushKnownUsers 跳过写盘），
          // pendingRecords 保留，下次 ensureLoadedAsync 调用（或落盘重试）再读。
          log.warn(`Failed to load known users (file kept untouched, will retry): ${err instanceof Error ? err.message : String(err)}`);
          users = null;
        }
        // ENOENT ⇒ 文件不存在：空表就是权威快照（首次安装形态）
      }
      // 状态已被重置（代次变化）⇒ 本次结果作废，交给下一次加载
      if (generation !== loadGeneration) return;
      if (!users) return;
      installLoaded(users);
      if (dirty) scheduleFlush();
    })().finally(() => {
      loadPromise = null;
    });
  }
  await loadPromise;
}

/**
 * 同步读盘的尽力而为结果：null = 非 ENOENT 读错（无权威快照，文件保持不动）；
 * 空 Map = 文件不存在（ENOENT）/ 空 JSON 数组 / JSON 损坏（损坏沿既有口径视为空表）。
 */
function readKnownUsersSyncBestEffort(): Map<string, KnownUser> | null {
  try {
    return parseKnownUsers(fs.readFileSync(knownUsersFile, "utf-8"));
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    if (code !== "ENOENT") {
      log.warn(`Failed to load known users (file kept untouched, will retry): ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
    return new Map<string, KnownUser>();
  }
}

/**
 * 同步加载已知用户（**只给查询面用**：运维脚本 / 广播这类非入站路径）
 *
 * 入站热路径不经过这里 ⇒ 记账不会同步读盘。
 */
function ensureLoadedSync(): Map<string, KnownUser> {
  // 只读查询面在把 users 交给调用方前一律裁剪（TTL + 条数上限，#151 review）：
  // 缓存可能在 installLoaded 之后被 recordKnownUser 追加到超上限，或长时间运行后
  // 条目老化；只读路径不是入站热路径，裁剪是纯内存操作、不引入同步 IO。
  if (knownUsersLoaded && knownUsersCache) {
    pruneUsers(knownUsersCache);
    return knownUsersCache;
  }
  // 异步加载正在进行 ⇒ 不抢共享状态（避免把刚并入的增量覆盖掉）
  if (loadPromise) {
    // 只读出尽力而为的临时视图（不装表）：无论读成功与否都不动共享状态
    const users = readKnownUsersSyncBestEffort() ?? new Map<string, KnownUser>();
    for (const [key, user] of pendingRecords) applyRecord(users, key, user);
    pruneUsers(users);
    return users;
  }
  const loaded = readKnownUsersSyncBestEffort();
  if (!loaded) {
    // 非 ENOENT 读错 ⇒ 不能把空表装成权威快照（否则落盘会抹掉既有文件）：
    // 退化为只看 pending 增量的临时视图，不标记已加载 ⇒ flush 保持阻塞，下次查询重试。
    const view = new Map<string, KnownUser>();
    for (const [key, user] of pendingRecords) applyRecord(view, key, user);
    pruneUsers(view);
    return view;
  }
  return installLoaded(loaded); // installLoaded 内部已裁剪
}

/**
 * 安排一次去抖落盘（窗口内的多条记录合并成 1 次写盘）。
 * `delayMs` 供写失败退避重试复用（去抖窗口 × 2^失败数）；不传即普通去抖窗口。
 */
function scheduleFlush(delayMs = flushDebounceMs): void {
  dirty = true;
  if (flushTimer) return; // 窗口内已有定时器 ⇒ 合并进同一次写盘
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushKnownUsers();
  }, delayMs);
  // unref：不让落盘定时器吊住进程退出
  if (typeof flushTimer.unref === "function") flushTimer.unref();
}

/**
 * 立即落盘（异步）。返回的 promise 可被 await（测试 / 运维脚本用）。
 *
 * 失败语义：写 / rename / 「读盘失败导致无法安全落盘」都算本次落盘失败——
 * **保留 dirty** 并按退避窗口重试（去抖 × 2^连续失败数），连续失败达
 * `FLUSH_MAX_ATTEMPTS` 后暂停自动重试；下次 `recordKnownUser` 会重新计次再试。
 * 成功才清 `dirty` / 计数，不会因重试产生重复内容。
 */
export function flushKnownUsers(): Promise<void> {
  flushChain = flushChain
    .then(async () => {
      if (!knownUsersLoaded) await ensureLoadedAsync();
      // 读盘失败（非 ENOENT）⇒ 内存里没有权威快照。此时落盘会把空表写回、
      // 抹掉磁盘上的既有用户 ⇒ 视为本次落盘失败：保留 dirty，走退避重试/上限。
      if (!knownUsersLoaded || !knownUsersCache) {
        throw new Error("skip flush: no authoritative known-users snapshot (previous read failed)");
      }
      const users = knownUsersCache;
      pruneUsers(users);
      const data = JSON.stringify(Array.from(users.values()));
      // 唯一临时文件名 + 独占创建（wx）：固定 `<file>.tmp` 会跟随低权限本地
      // 用户预置的符号链接（writeFile 截断任意可写文件），并发写也会互相踩同一路径。
      const tmpFile = `${knownUsersFile}.${process.pid}.${randomUUID()}.tmp`;
      try {
        await fsp.mkdir(storageDir, { recursive: true });
        await fsp.writeFile(tmpFile, data, { encoding: "utf-8", flag: "wx" });
        await fsp.rename(tmpFile, knownUsersFile);
      } catch (err) {
        // 写 / rename 失败 ⇒ 清理遗留临时文件（不掩盖原错误）
        await fsp.rm(tmpFile, { force: true }).catch(() => {});
        throw err;
      }
      dirty = false;
      flushFailures = 0;
    })
    .catch((err) => {
      flushFailures += 1;
      const message = err instanceof Error ? err.message : String(err);
      if (flushFailures >= FLUSH_MAX_ATTEMPTS) {
        // 达上限：暂停自动重试（不再排定时器），dirty 保持 true；
        // 下次 recordKnownUser 会重新计次并再试。
        log.error(`Failed to save known users (${flushFailures} consecutive failures; pausing auto-retry until next record): ${message}`);
      } else {
        log.error(`Failed to save known users (retry scheduled): ${message}`);
        scheduleFlush(flushDebounceMs * 2 ** flushFailures); // 退避：去抖窗口 × 2^失败数
      }
    });
  return flushChain;
}

/**
 * 记录一个已知用户（当收到用户消息时调用）
 *
 * ⚠️ **入站热路径**：只更新内存表 + 攒增量，**不做任何同步文件 IO**；
 * 落盘由去抖窗口合并后异步完成（issue #133）。
 *
 * @param user - 用户信息
 */
export function recordKnownUser(user: Omit<KnownUser, "firstInteractionAt">): void {
  const key = getUserKey(user.type, user.openid, user.accountId);
  // 新的记账活动 ⇒ 重新给落盘重试预算（连续失败上限只在「无新活动」时生效）
  flushFailures = 0;

  if (!knownUsersLoaded) {
    // 首次加载未完成 ⇒ 按 key **合并**（不能 set 替换，#151 review）：同一用户
    // 在加载完成前连发多条消息时，替换只会留下最后一条 ⇒ 首次交互时刻变成较晚
    // 时刻、早期的非空昵称丢失。复用 applyRecord 的同款口径：firstInteractionAt
    // 取最早、nickname 沿用任一非空值、lastInteractionAt 取最新。
    applyRecord(pendingRecords, key, user);
    void ensureLoadedAsync();
    scheduleFlush();
    log.info(`Recorded user: ${user.accountId}:${user.type}:${shortId(user.openid)}`);
    return;
  }

  applyRecord(knownUsersCache!, key, user);
  scheduleFlush();
  log.info(`Recorded user: ${user.accountId}:${user.type}:${shortId(user.openid)}`);
}

/**
 * 获取一个已知用户
 *
 * @param type - 用户类型
 * @param openid - 用户 openid
 * @param accountId - 账户 ID
 */
export function getKnownUser(type: string, openid: string, accountId: string): KnownUser | undefined {
  const users = ensureLoadedSync();
  const key = getUserKey(type, openid, accountId);
  return users.get(key);
}

/**
 * 列出已知用户
 *
 * @param options - 过滤选项
 */
export function listKnownUsers(options?: ListKnownUsersOptions): KnownUser[] {
  const users = ensureLoadedSync();
  let result = Array.from(users.values());

  // 过滤类型
  if (options?.type) {
    result = result.filter(u => u.type === options.type);
  }

  // 过滤账户
  if (options?.accountId) {
    result = result.filter(u => u.accountId === options.accountId);
  }

  // 排序
  if (options?.sortByLastInteraction !== false) {
    result.sort((a, b) => b.lastInteractionAt - a.lastInteractionAt);
  }

  // 限制数量
  if (options?.limit && options.limit > 0) {
    result = result.slice(0, options.limit);
  }

  return result;
}

/**
 * 测试用：把已知用户存储重定向到指定目录（并清空内存态）
 *
 * 生产路径不调用；测试用它避免写到真实的 `~/.openclaw/qqbot/data/`。
 */
export function setKnownUsersStorageDirForTest(dir: string | null): void {
  storageDir = dir ?? getQQBotDataDir("data");
  knownUsersFile = path.join(storageDir, "known-users.json");
  knownUsersCache = null;
  knownUsersLoaded = false;
  loadPromise = null;
  loadGeneration += 1;
  pendingRecords.clear();
  dirty = false;
  flushFailures = 0;
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
}

/**
 * 测试用：清空内存态（不落盘）
 */
export function resetKnownUsersStateForTest(): void {
  knownUsersCache = null;
  knownUsersLoaded = false;
  loadPromise = null;
  loadGeneration += 1;
  pendingRecords.clear();
  dirty = false;
  flushFailures = 0;
}

/**
 * 测试用：覆盖落盘去抖窗口（毫秒），让写失败退避重试在测试里足够快。
 * 生产路径不调用；传 `null` 恢复默认值。
 */
export function setFlushDebounceMsForTest(ms: number | null): void {
  flushDebounceMs = ms ?? 5_000;
}

// ============ 主动发送消息 ============

/**
 * 主动发送消息（带配置解析）
 * 注意：与 outbound.ts 中的 sendProactiveMessage 不同，这个函数接受 OpenClawConfig 并自动解析账户
 * 
 * @param options - 发送选项
 * @param cfg - OpenClaw 配置
 * @returns 发送结果
 * 
 * @example
 * ```typescript
 * // 发送私聊消息
 * const result = await sendProactive({
 *   to: "E7A8F3B2C1D4E5F6A7B8C9D0E1F2A3B4",  // 用户 openid
 *   text: "你好！这是一条主动消息",
 *   type: "c2c",
 * }, cfg);
 * 
 * // 发送群聊消息
 * const result = await sendProactive({
 *   to: "A1B2C3D4E5F6A7B8",  // 群组 openid
 *   text: "群公告：今天有活动",
 *   type: "group",
 * }, cfg);
 * 
 * // 发送带图片的消息
 * const result = await sendProactive({
 *   to: "E7A8F3B2C1D4E5F6A7B8C9D0E1F2A3B4",
 *   text: "看看这张图片",
 *   imageUrl: "https://example.com/image.png",
 *   type: "c2c",
 * }, cfg);
 * ```
 */
export async function sendProactive(
  options: ProactiveSendOptions,
  cfg: OpenClawConfig
): Promise<ProactiveSendResult> {
  const { to, text, type = "c2c", imageUrl, accountId = "default" } = options;
  
  // 解析账户配置
  const account = resolveQQBotAccount(cfg, accountId);
  
  if (!account.appId || !account.clientSecret) {
    return {
      success: false,
      error: "QQBot not configured (missing appId or clientSecret)",
    };
  }
  
  try {
    const bot = getBotForAccount(account.accountId);
    const target = { scope: type as "c2c" | "group", targetId: to };

    // 如果有图片，先发送图片
    if (imageUrl) {
      try {
        recordProactiveSend(account.accountId);
        await bot.sendImage(target, { url: imageUrl });
        log.info(`Sent image to ${type}:${shortId(to)}`);
      } catch (err) {
        log.error(`Failed to send image: ${err}`);
      }
    }
    
    // 发送文本消息（主动消息：无 msgId）
    if (type === "channel") {
      return {
        success: false,
        error: "Channel proactive messages are not supported. Please use group or c2c.",
      };
    }

    recordProactiveSend(account.accountId);
    const result = await bot.sendText(target, text);
    log.info(`Sent message to ${type}:${shortId(to)}, id: ${result.id}`);
    
    return {
      success: true,
      messageId: result.id,
      timestamp: result.timestamp,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.error(`Failed to send message: ${message}`);
    
    return {
      success: false,
      error: message,
    };
  }
}

// ============ 广播 ============

/** 广播节流的抖动区间下界（毫秒）：固定 500ms 改为 [400, 600) 均匀抖动（issue #147 B4） */
const BROADCAST_JITTER_MIN_MS = 400;
/** 广播节流的抖动区间跨度（毫秒）：delay = MIN + random() * SPREAD */
const BROADCAST_JITTER_SPREAD_MS = 200;
/** 广播总时长预算默认值（毫秒，10 分钟）：超过即停止，返回值标 `abortedReason: 'budget'` */
const BROADCAST_MAX_DURATION_MS = 600_000;

/**
 * 广播消息选项（issue #147 B4）：除 `type` / `accountId` / `limit` 外全部是
 * 新增可选参数，缺省时行为 = 旧版（固定节奏逐条串行发送）。
 */
export interface BroadcastMessageOptions {
  /** 过滤用户类型 */
  type?: "c2c" | "group";
  /** 过滤账户 */
  accountId?: string;
  /** 限制数量 */
  limit?: number;
  /**
   * 中止信号：每条发送**之前**与等待期间都会检查。中止后立即停止并返回
   * 已有的部分结果（不抛错；正在飞的那一条让它发完再停）。
   */
  signal?: AbortSignal;
  /** 抖动随机源（默认 `Math.random`）；返回值应落在 [0, 1)，注入 0/1 可测抖动边界 */
  random?: () => number;
  /** 可注入等待（默认真实定时器，可被 `signal` 中断）；测试注入假 sleep 以免真实耗时 */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /**
   * 总时长预算（毫秒），每条发送前检查已耗时。字面语义保留：
   * `Infinity` = 无限制（显式合理）；`0` = 发送前即截断（`abortedReason: 'budget'`）；
   * **`NaN` 视为「未设置」**——回退默认 600_000（NaN 的任何比较恒 false，
   * 直接透传会让预算静默失效、等同无限）。
   */
  maxDurationMs?: number;
}

/**
 * 广播结果统计
 *
 * `total / success / failed / results` 口径与旧版一致（`total` = 选中的
 * 收件人数）；`aborted` / `abortedReason` / `skipped` 为新增字段（向后兼容）。
 */
export interface BroadcastMessageResult {
  /** 选中的收件人数（含未尝试的） */
  total: number;
  /** 发送成功条数 */
  success: number;
  /** 发送失败条数 */
  failed: number;
  /** 逐条结果（只含已尝试的目标） */
  results: Array<{ to: string; result: ProactiveSendResult }>;
  /** 是否被中断（信号中止或预算耗尽） */
  aborted: boolean;
  /** 中断原因：`signal` = AbortSignal 触发；`budget` = 总时长预算耗尽 */
  abortedReason?: "signal" | "budget";
  /** 未尝试发送的条数（`total - results.length`） */
  skipped: number;
}

/**
 * 默认等待实现：真实定时器，等待期间可被 `signal` 中断（提前 resolve，
 * 由发送循环的下一次前置检查接管停止）。
 *
 * timer 刻意不 `unref()`：广播进行中进程必须由这个等待维持存活，unref 会让
 * CLI 在条间等待时静默退出（`scheduleFlush` 能 unref 是因为它是
 * fire-and-forget，与这里的承重等待语义相反）。
 */
function defaultBroadcastSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve();
    };
    const onAbort = () => done();
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * 发送消息给所有已知用户
 *
 * 逐条串行发送，条间等待 400–600ms 均匀抖动（替代旧固定 500ms，降低撞
 * 平台频控的概率）。两个停止条件：`options.signal` 中止、总耗时超过
 * `options.maxDurationMs`（默认 10 分钟）。停止时返回已有部分结果并标出
 * `aborted` / `abortedReason` / `skipped`，绝不静默截断。
 *
 * @param text - 消息内容
 * @param cfg - OpenClaw 配置
 * @param options - 过滤与中断 / 抖动 / 预算选项
 * @returns 发送结果统计
 */
export async function broadcastMessage(
  text: string,
  cfg: OpenClawConfig,
  options?: BroadcastMessageOptions
): Promise<BroadcastMessageResult> {
  const users = listKnownUsers({
    type: options?.type,
    accountId: options?.accountId,
    limit: options?.limit,
    sortByLastInteraction: true,
  });

  // 过滤掉频道用户（不支持主动发送）
  const validUsers = users.filter(u => u.type === "c2c" || u.type === "group");

  const results: Array<{ to: string; result: ProactiveSendResult }> = [];
  let success = 0;
  let failed = 0;
  let attempts = 0;
  let aborted = false;
  let abortedReason: BroadcastMessageResult["abortedReason"];

  // NaN 视为「未设置」回退默认（?? 只拦 undefined/null，NaN 透传会让
  // 预算比较恒 false、静默失效）；Infinity / 0 的字面语义原样保留。
  const maxDurationMs = Number.isNaN(options?.maxDurationMs)
    ? BROADCAST_MAX_DURATION_MS
    : options?.maxDurationMs ?? BROADCAST_MAX_DURATION_MS;
  const random = options?.random ?? Math.random;
  const sleep = options?.sleep ?? defaultBroadcastSleep;
  const startedAt = Date.now();

  // 开始前已中止 ⇒ 零发送（空名单 + 预中止也要如实标出 aborted）
  if (options?.signal?.aborted) {
    return {
      total: validUsers.length,
      success: 0,
      failed: 0,
      results,
      aborted: true,
      abortedReason: "signal",
      skipped: validUsers.length,
    };
  }

  for (const user of validUsers) {
    // 每条发送前检查：先看中止信号，再看总时长预算
    if (options?.signal?.aborted) {
      aborted = true;
      abortedReason = "signal";
      break;
    }
    if (Date.now() - startedAt >= maxDurationMs) {
      aborted = true;
      abortedReason = "budget";
      break;
    }

    const result = await sendProactive({
      to: user.openid,
      text,
      type: user.type as "c2c" | "group",
      accountId: user.accountId,
    }, cfg);

    results.push({ to: user.openid, result });
    attempts++;

    if (result.success) {
      success++;
    } else {
      failed++;
    }

    // 最后一条之后不再等待（行为变化：旧实现会白等一次固定间隔）
    if (attempts >= validUsers.length) break;

    // 添加抖动延迟，避免频率限制；等待期间可被 signal 中断
    const delay = BROADCAST_JITTER_MIN_MS + random() * BROADCAST_JITTER_SPREAD_MS;
    await sleep(delay, options?.signal);
  }

  return {
    total: validUsers.length,
    success,
    failed,
    results,
    aborted,
    abortedReason,
    skipped: validUsers.length - attempts,
  };
}

// ============ 辅助函数 ============

/**
 * 根据账户配置直接发送主动消息（不需要 cfg）
 * 
 * @param account - 已解析的账户配置
 * @param to - 目标 openid
 * @param text - 消息内容
 * @param type - 消息类型
 */
export async function sendProactiveMessageDirect(
  account: ResolvedQQBotAccount,
  to: string,
  text: string,
  type: "c2c" | "group" = "c2c"
): Promise<ProactiveSendResult> {
  if (!account.appId || !account.clientSecret) {
    return {
      success: false,
      error: "QQBot not configured (missing appId or clientSecret)",
    };
  }
  
  try {
    const bot = getBotForAccount(account.accountId);
    const target = { scope: type, targetId: to };
    recordProactiveSend(account.accountId);
    const result = await bot.sendText(target, text);
    
    return {
      success: true,
      messageId: result.id,
      timestamp: result.timestamp,
    };
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * 获取已知用户统计
 */
export function getKnownUsersStats(accountId?: string): {
  total: number;
  c2c: number;
  group: number;
  channel: number;
} {
  const users = listKnownUsers({ accountId });
  
  return {
    total: users.length,
    c2c: users.filter(u => u.type === "c2c").length,
    group: users.filter(u => u.type === "group").length,
    channel: users.filter(u => u.type === "channel").length,
  };
}
