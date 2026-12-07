import { createPluginLogger } from "../utils/plugin-logger.js";

const log = createPluginLogger({ prefix: '[proactive]' });

/**
 * QQ Bot 已知用户账本模块（只写）
 *
 * 本模块只负责「已知用户账本」的记账与落盘：
 * 1. 记录已知用户（曾与机器人交互过的用户）——入站热路径逐条记账；
 * 2. 去抖异步落盘（known-users.json）。
 *
 * 上游遗留的「读账本 + 发送」半边（查询导出 / 主动发送 / 广播）与两个运维
 * 脚本已按 issue #172 方案 A 移除——本仓库不使用主动发送 / 广播，账本仅作
 * 记录用途。
 *
 * 模块的全部可变状态收进单个 `sharedState('proactiveKnownUsers.ledger')`
 * slot（挂 `globalThis`，`Symbol.for` 跨模块实例共享）：插件被 jiti /
 * 二次加载成两个模块实例时，两边看到**同一份**账本（#172 收尾）——守卫的
 * todo 白名单已随之清空（tests/shared-module-state.test.ts）。
 */

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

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

import { shortId } from "../utils/redaction.js";

// ============ 用户存储管理 ============

/**
 * 已知用户存储
 *
 * 文件落在 `.openclaw/qqbot/data/known-users.json`，结构 = `KnownUser[]`。
 * （历史注：上游曾有运维脚本 `scripts/proactive-api-server.ts` /
 * `scripts/send-proactive.ts` 经「读账本 + 发送」导出消费本文件；该半边已按
 * issue #172 方案 A 移除，本模块不再提供任何读取 / 发送导出。）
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
import { sharedState } from "../utils/shared-state.js";

/**
 * 账本全部可变状态收进单个 sharedState slot（issue #172 收尾）：Symbol key
 * 为 `openclaw-qqbot.proactiveKnownUsers.ledger`，挂 globalThis——插件被
 * jiti / 二次加载成两个模块实例时，两边拿到**同一份**账本（内存表 /
 * pending 增量 / 落盘串行链共享）。测试钩子只**就地改写 slot 字段**，
 * 不得替换整个 slot 对象（否则另一模块实例还握着旧对象）。
 */
const S = sharedState('proactiveKnownUsers.ledger', () => {
  const storageDir = getQQBotDataDir('data');
  return {
    storageDir,
    knownUsersFile: path.join(storageDir, 'known-users.json'),
    /** 已加载的内存表（null = 尚未加载） */
    knownUsersCache: null as Map<string, KnownUser> | null,
    /** 是否已完成首次加载 */
    knownUsersLoaded: false,
    /** 正在进行的异步加载（并发调用共享同一个 promise） */
    loadPromise: null as Promise<void> | null,
    /**
     * 加载代次：状态被重置（测试钩子 / 存储目录切换）时自增 ⇒
     * **在途的旧加载结果作废**（否则它会用旧文件内容覆盖掉新记录）。
     */
    loadGeneration: 0,
    /**
     * 加载完成前到达的记录（先攒着，加载完再合并进内存表）。
     * 存的是**已合并的完整 KnownUser**（带 firstInteractionAt）：同一用户在首次
     * 加载完成前可能连发多条消息，必须按 key 合并而非替换，才能把「最早交互时刻」
     * 带进 installLoaded（#151 review）。
     */
    pendingRecords: new Map<string, KnownUser>(),
    /** 是否有未落盘的变更 */
    dirty: false,
    /** 落盘连续失败次数（成功清零；达到 FLUSH_MAX_ATTEMPTS 暂停自动重试） */
    flushFailures: 0,
    /** 去抖定时器 */
    flushTimer: null as NodeJS.Timeout | null,
    /** 串行化的落盘链（避免并发写同一个文件） */
    flushChain: Promise.resolve(),
  };
});

/** 落盘去抖窗口（毫秒）：窗口内的多条消息合并成 1 次写盘（测试钩子可临时覆盖） */
let flushDebounceMs = 5_000; // shared-state:exempt(test-hook)

/** 落盘连续失败上限：达到后暂停自动重试，等下次 recordKnownUser 再重新计次 */
const FLUSH_MAX_ATTEMPTS = 3;

/** 内存与落盘的条数上限（超限按 lastInteractionAt 淘汰最旧的） */
const MAX_KNOWN_USERS = 5_000;

/** 条目 TTL（毫秒）：超过 30 天未交互即淘汰 */
const KNOWN_USER_TTL_MS = 30 * 24 * 60 * 60_000;

const fsp = fs.promises;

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
  for (const [key, user] of S.pendingRecords) applyRecord(users, key, user);
  S.pendingRecords.clear();
  // 安装即裁剪（TTL + 条数上限）：parseKnownUsers 只过滤文件内容的 TTL，
  // 内存缓存的老化与条数上限此前只在 flushKnownUsers 里做 ⇒ 过期/超量用户
  // 在安装后的缓存里仍可见（#151 review）。纯内存操作，不涉及同步 IO。
  pruneUsers(users);
  S.knownUsersCache = users;
  S.knownUsersLoaded = true;
  return users;
}

/**
 * 异步加载已知用户（**入站路径不用它**——那里只攒增量）
 */
async function ensureLoadedAsync(): Promise<void> {
  if (S.knownUsersLoaded) return;
  if (!S.loadPromise) {
    const generation = S.loadGeneration;
    S.loadPromise = (async () => {
      // null = 没有权威快照（非 ENOENT 读错）；空 Map = 文件不存在（ENOENT）⇒ 空表即权威
      let users: Map<string, KnownUser> | null = new Map<string, KnownUser>();
      try {
        users = parseKnownUsers(await fsp.readFile(S.knownUsersFile, "utf-8"));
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
      if (generation !== S.loadGeneration) return;
      if (!users) return;
      installLoaded(users);
      if (S.dirty) scheduleFlush();
    })().finally(() => {
      S.loadPromise = null;
    });
  }
  await S.loadPromise;
}

/**
 * 安排一次去抖落盘（窗口内的多条记录合并成 1 次写盘）。
 * `delayMs` 供写失败退避重试复用（去抖窗口 × 2^失败数）；不传即普通去抖窗口。
 */
function scheduleFlush(delayMs = flushDebounceMs): void {
  S.dirty = true;
  if (S.flushTimer) return; // 窗口内已有定时器 ⇒ 合并进同一次写盘
  S.flushTimer = setTimeout(() => {
    S.flushTimer = null;
    void flushKnownUsers();
  }, delayMs);
  // unref：不让落盘定时器吊住进程退出
  if (typeof S.flushTimer.unref === "function") S.flushTimer.unref();
}

/**
 * 立即落盘（异步）。返回的 promise 可被 await（测试用）。
 *
 * 失败语义：写 / rename / 「读盘失败导致无法安全落盘」都算本次落盘失败——
 * **保留 dirty** 并按退避窗口重试（去抖 × 2^连续失败数），连续失败达
 * `FLUSH_MAX_ATTEMPTS` 后暂停自动重试；下次 `recordKnownUser` 会重新计次再试。
 * 成功才清 `dirty` / 计数，不会因重试产生重复内容。
 */
export function flushKnownUsers(): Promise<void> {
  S.flushChain = S.flushChain
    .then(async () => {
      if (!S.knownUsersLoaded) await ensureLoadedAsync();
      // 读盘失败（非 ENOENT）⇒ 内存里没有权威快照。此时落盘会把空表写回、
      // 抹掉磁盘上的既有用户 ⇒ 视为本次落盘失败：保留 dirty，走退避重试/上限。
      if (!S.knownUsersLoaded || !S.knownUsersCache) {
        throw new Error("skip flush: no authoritative known-users snapshot (previous read failed)");
      }
      const users = S.knownUsersCache;
      pruneUsers(users);
      const data = JSON.stringify(Array.from(users.values()));
      // 唯一临时文件名 + 独占创建（wx）：固定 `<file>.tmp` 会跟随低权限本地
      // 用户预置的符号链接（writeFile 截断任意可写文件），并发写也会互相踩同一路径。
      const tmpFile = `${S.knownUsersFile}.${process.pid}.${randomUUID()}.tmp`;
      try {
        await fsp.mkdir(S.storageDir, { recursive: true });
        await fsp.writeFile(tmpFile, data, { encoding: "utf-8", flag: "wx" });
        await fsp.rename(tmpFile, S.knownUsersFile);
      } catch (err) {
        // 写 / rename 失败 ⇒ 清理遗留临时文件（不掩盖原错误）
        await fsp.rm(tmpFile, { force: true }).catch(() => {});
        throw err;
      }
      S.dirty = false;
      S.flushFailures = 0;
    })
    .catch((err) => {
      S.flushFailures += 1;
      const message = err instanceof Error ? err.message : String(err);
      if (S.flushFailures >= FLUSH_MAX_ATTEMPTS) {
        // 达上限：暂停自动重试（不再排定时器），dirty 保持 true；
        // 下次 recordKnownUser 会重新计次并再试。
        log.error(`Failed to save known users (${S.flushFailures} consecutive failures; pausing auto-retry until next record): ${message}`);
      } else {
        log.error(`Failed to save known users (retry scheduled): ${message}`);
        scheduleFlush(flushDebounceMs * 2 ** S.flushFailures); // 退避：去抖窗口 × 2^失败数
      }
    });
  return S.flushChain;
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
  S.flushFailures = 0;

  if (!S.knownUsersLoaded) {
    // 首次加载未完成 ⇒ 按 key **合并**（不能 set 替换，#151 review）：同一用户
    // 在加载完成前连发多条消息时，替换只会留下最后一条 ⇒ 首次交互时刻变成较晚
    // 时刻、早期的非空昵称丢失。复用 applyRecord 的同款口径：firstInteractionAt
    // 取最早、nickname 沿用任一非空值、lastInteractionAt 取最新。
    applyRecord(S.pendingRecords, key, user);
    void ensureLoadedAsync();
    scheduleFlush();
    log.info(`Recorded user: ${user.accountId}:${user.type}:${shortId(user.openid)}`);
    return;
  }

  applyRecord(S.knownUsersCache!, key, user);
  scheduleFlush();
  log.info(`Recorded user: ${user.accountId}:${user.type}:${shortId(user.openid)}`);
}

/**
 * 测试用：把已知用户存储重定向到指定目录（并清空内存态）
 *
 * 生产路径不调用；测试用它避免写到真实的 `~/.openclaw/qqbot/data/`。
 */
export function setKnownUsersStorageDirForTest(dir: string | null): void {
  // 就地改写 slot 字段（不得替换整个 slot 对象——另一模块实例还握着旧对象）
  S.storageDir = dir ?? getQQBotDataDir("data");
  S.knownUsersFile = path.join(S.storageDir, "known-users.json");
  S.knownUsersCache = null;
  S.knownUsersLoaded = false;
  S.loadPromise = null;
  S.loadGeneration += 1;
  S.pendingRecords.clear();
  S.dirty = false;
  S.flushFailures = 0;
  if (S.flushTimer) {
    clearTimeout(S.flushTimer);
    S.flushTimer = null;
  }
}

/**
 * 测试用：清空内存态（不落盘）
 */
export function resetKnownUsersStateForTest(): void {
  // 就地改写 slot 字段（不得替换整个 slot 对象——另一模块实例还握着旧对象）
  S.knownUsersCache = null;
  S.knownUsersLoaded = false;
  S.loadPromise = null;
  S.loadGeneration += 1;
  S.pendingRecords.clear();
  S.dirty = false;
  S.flushFailures = 0;
}

/**
 * 测试用：覆盖落盘去抖窗口（毫秒），让写失败退避重试在测试里足够快。
 * 生产路径不调用；传 `null` 恢复默认值。
 */
export function setFlushDebounceMsForTest(ms: number | null): void {
  flushDebounceMs = ms ?? 5_000;
}
