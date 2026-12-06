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
 */

import type { ResolvedQQBotAccount } from '../types.js';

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
 * 解析账户级准入策略（纯函数，无 IO、无副作用）。
 *
 * policy-injector 与 security 适配器**都必须**经这里取值；
 * 在任何一侧重新内联 `config?.dmPolicy ?? 'allowlist'` 式的计算
 * 都等于重新引入两份实现（回归 issue #135 要修掉的问题）。
 */
export function resolveQqbotAccessPolicy(account: ResolvedQQBotAccount): QqbotAccessPolicy {
  const config = account?.config;
  return {
    dmMode: config?.dmPolicy ?? 'allowlist',
    groupMode: config?.groupPolicy ?? 'allowlist',
    dmAllowFrom: config?.allowFrom ?? [],
    groupAllowFrom: config?.groupAllowFrom ?? [],
  };
}
