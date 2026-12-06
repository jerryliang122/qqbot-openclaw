/**
 * 账户级准入策略解析（**单一事实源**，issue #135）。
 *
 * ## 为什么必须有
 *
 * DM/群准入策略（mode + 白名单）此前只活在插件中间件里
 * （`policy-injector.ts` 逐字段 `??` 算出塞进 `ctx.state.policy`），
 * core 侧（doctor / status / 审批 / 命令鉴权）看不到本通道的策略，
 * 两边各算各的。本仓已有同类教训：room_event 三处裁决必须同源，
 * 策略同样必须单一源。
 *
 * 本模块把策略计算收敛为一个**纯函数**：
 * - 插件中间件（`policy-injector.ts`）读它注入 `ctx.state.policy`；
 * - 框架 security 适配器（`src/channel.ts` 的 `security.dm`）经同一函数
 *   取值，装配由 core 自带的 `buildAccountScopedDmSecurityPolicy` 完成
 *   （`createChatChannelPlugin` 的 `security.dm` 简写）——插件侧**零**
 *   装配逻辑，不存在第二份实现。
 *
 * 入参是 `resolveQQBotAccount` 的产物（热路径、不读盘），因此本函数是
 * 同步纯函数——security 适配器走同步 `resolveDmPolicy` 变体即可，
 * 无需 `resolveDmPolicyAsync`（框架取值口径：`resolveDmPolicyAsync ??
 * resolveDmPolicy`，钉版 2026.11.12 `resolvePluginDmPolicy`）。
 *
 * 兜底口径与 manifest schema 一致：`dmPolicy` / `groupPolicy` 的
 * `default` 都是 `"allowlist"`（顶层与 `accounts.<id>` 两处同值），
 * 与 `policy-injector` 既有 `?? 'allowlist'` 行为逐字对齐；
 * 白名单取**原始**配置数组（不做归一化）——归一化是匹配期关注点，
 * 由消费方处理（中间件 `utils/allow-from.ts`；core 侧经
 * `normalizeEntry` 钩子拿到同一份归一化事实源）。
 *
 * ⚠️ 审计路径的入参不是 `resolveQQBotAccount` 的产物：框架 audit-channel
 * 优先把 `config.inspectAccount` 的巡检产物当 `account` 传入（钉版
 * `resolveChannelAuditAccount`），所以巡检产物必须带同形的**策略投影**
 * （`config.ts` 的 `QQBotAccountInspection.config`）——本函数的入参类型
 * 因此只要求 `config`，巡检产物与运行期账号都能直接喂进来。
 */

import type { QQBotAccountConfig } from '../types.js';
import { normalizeAllowFromList } from '../utils/allow-from.js';

/** 账户级准入策略结论（DM 与群两段，字段口径与 ctx.state.policy 一致） */
export interface QqbotAccessPolicy {
  /** c2c 私聊准入策略（`dmPolicy`，默认 `allowlist`） */
  dmMode: 'open' | 'pairing' | 'allowlist' | 'disabled';
  /** 群准入策略（`groupPolicy`，默认 `allowlist`） */
  groupMode: 'open' | 'allowlist' | 'disabled';
  /** c2c 白名单原始配置（`allowFrom`；匹配期归一化） */
  dmAllowFrom: string[];
  /** 群白名单原始配置（`groupAllowFrom`；匹配期归一化） */
  groupAllowFrom: string[];
}

/**
 * `resolveQqbotAccessPolicy` 的最小入参形状：只读 `config`。
 *
 * `ResolvedQQBotAccount` 满足它；巡检产物的策略投影
 * （`QQBotAccountInspection.config`）也满足它——框架把巡检产物当
 * `account` 传给 security 适配器时走的就是这条。
 */
export type QqbotAccessPolicySource = { config?: QQBotAccountConfig | undefined };

/**
 * 解析账户级准入策略（纯函数，无 IO、无副作用）。
 *
 * policy-injector 与 security 适配器**都必须**经这里取值；
 * 在任何一侧重新内联 `config?.dmPolicy ?? 'allowlist'` 式的计算
 * 都等于重新引入两份实现（回归 issue #135 要修掉的问题）。
 */
export function resolveQqbotAccessPolicy(
  account: QqbotAccessPolicySource | null | undefined,
): QqbotAccessPolicy {
  const config = account?.config;
  return {
    dmMode: config?.dmPolicy ?? 'allowlist',
    groupMode: config?.groupPolicy ?? 'allowlist',
    dmAllowFrom: config?.allowFrom ?? [],
    groupAllowFrom: config?.groupAllowFrom ?? [],
  };
}

/** DM 准入折叠后的 core 面结论（custody evidence 与 security 适配器同源） */
export interface QqbotDmPolicyFold {
  policy: 'open' | 'allowlist' | 'pairing';
  /** `pairing` 且名单清洗后为空时省略（core 侧按 `?? []` 处理） */
  allowFrom?: string[];
}

/** 过滤空白项；返回 undefined 表示无有效条目 */
function cleanEntries(entries: string[] | undefined): string[] | undefined {
  const cleaned = (entries ?? []).map((e) => e.trim()).filter((e) => e.length > 0);
  return cleaned.length > 0 ? cleaned : undefined;
}

/**
 * 插件 DM 准入语义 → core 面的策略折叠（**单一事实源**，纯函数）。
 *
 * 两个 core 面都调它，各算各的会出现「同一个账户两个面结论相反」：
 * - custody 面：`src/dispatch/ingress-evidence.ts` 的 `mapIngressPolicy`；
 * - security 面：`src/channel.ts` 的 `security.dm`（doctor 安全审计 /
 *   `openclaw security audit` 经 `resolvePluginDmPolicy` 读取）。
 *
 * 折叠口径 = access-control 的**真实裁决**（到达 dispatch 的消息都已被它放行）：
 *
 * | 插件语义（dmPolicy + 原始 allowFrom） | 折叠结果 | 为什么 |
 * |---|---|---|
 * | `open`（任意名单） | `open` + `['*']` | access-control 对 open 无条件放行；core 的 dm open **不是**「放行所有人」（`senderGateForDirect` 仍要求名单带通配符或命中），通配必须随行 |
 * | `allowlist` + 原始名单**为空** | `open` + `['*']` | access-control 对空名单放行所有人（插件 fail-open，#132）；core 的 allowlist + 空名单是「全部拒绝」——直传即结论相反 |
 * | `allowlist` + 归一化后**含 `*`** | `open` + `['*']` | 同上；`'qqbot:*'` 等变体同样折叠 |
 * | `allowlist` + 非空名单（无 `*`） | `allowlist` + 归一化名单 | 条目与 `normalizeEntry` 钩子同向折叠 |
 * | `pairing`（任意名单） | `pairing` + trim 后的条目（可省略） | **永不折叠**：core 的 `mergeDmAllowFromSources` 在 open/allowlist 下丢弃 pairing store |
 * | `disabled` / 未知值 | `undefined` | 不折叠——custody 面整体降级，security 面如实上报原始 mode |
 *
 * 「空名单」的长度判断基于**原始**名单：纯空白条目归一后为空，但不得把
 * 「写了无效条目」翻转成开放（与 access-control / approval-capability 同口径）。
 *
 * ⚠️ 群侧**不在**本函数内：custody 面的群恒 `groupPolicy:'open'`（core 的群
 * open 才是无条件放行；插件 `groupAllowFrom` 是「哪些群被服务」的群 id 白名单，
 * 与 core 的「群内哪些 sender」语义错向），security 适配器没有群槽位
 * （群侧的 core 可见面是独立的 `ChannelAllowlistAdapter.readConfig`）——
 * 两边不需要共享群逻辑。
 */
export function foldQqbotDmPolicy(
  dmMode: string,
  rawAllowFrom: string[],
): QqbotDmPolicyFold | undefined {
  if (dmMode === 'open') {
    // core dm open 仍要求通配符命中——「放行所有人」必须带 ['*']
    return { policy: 'open', allowFrom: ['*'] };
  }
  if (dmMode === 'allowlist') {
    // 通配判定与随行条目走**归一化**名单（与 identity.normalize 同向折叠）；
    // 空名单判断走**原始**名单长度。
    const normalized = normalizeAllowFromList(rawAllowFrom);
    if (!rawAllowFrom.length || normalized.includes('*')) {
      return { policy: 'open', allowFrom: ['*'] };
    }
    return { policy: 'allowlist', allowFrom: normalized };
  }
  if (dmMode === 'pairing') {
    // 永不折叠：core 只在 dmPolicy='pairing' 下合并 pairing store。
    // 条目只 trim 不归一——归一化交给 core 侧 normalizeEntry 钩子。
    const entries = cleanEntries(rawAllowFrom);
    return { policy: 'pairing', ...(entries ? { allowFrom: entries } : {}) };
  }
  // 'disabled' 或未知值：不折叠，调用方各自决定语义
  return undefined;
}
