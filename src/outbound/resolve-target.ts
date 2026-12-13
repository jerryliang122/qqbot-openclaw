/**
 * 出站目标白名单闸门（框架契约 `outbound.resolveTarget`）。
 *
 * ## 为什么必须有
 *
 * core 的出站目标解析（`dist/targets-resolve-shared-*.mjs`）在通道插件
 * **没有**实现 `resolveTarget` 时走兜底分支：`to` 非空就放行——通道的
 * `allowFrom` / `groupAllowFrom` 闸门（入站侧
 * `src/middleware/access-control.ts`）完全不参与出站判定。
 *
 * 12.10 起 core 自带 cron（定时任务），cron 的 `delivery.to` 直接走这条
 * 出站通路 ⇒ 任何能建 job 的一方（`grant.automations`）都能把消息投到
 * 任意 openid / 群，入站闸门形同虚设。实现本钩子即堵住该绕过。
 *
 * ## 口径（与入站闸门同一份事实源）
 *
 * - **scope 分流**：c2c 查 `allowFrom`，群查 `groupAllowFrom`
 *   ——core 只把 **DM 名单**交给插件（`config.resolveAllowFrom` 返回的就是
 *   `allowFrom`），群名单必须插件自己从账号配置读；
 * - **空名单 / 通配**：`!rawList.length || normalizeAllowFromList(rawList).includes('*')`
 *   ⇒ 放行（fail-open，issue #132 的既有口径，与 access-control 逐字一致；
 *   长度按**原始**名单判、通配按**归一化**名单判）；
 * - **`open` 放行 / `disabled` 拒绝**，其余（allowlist / pairing）走名单判定；
 * - 归一化走 `utils/allow-from.ts`（与 core `formatAllowFrom` 钩子同向折叠）。
 *
 * ⚠️ **放行时必须原样回传 `to`**：core 把返回值当投递目标使用
 * （`x = O.to`），改写目标形态会把消息投到别处。
 */
import type { OpenClawConfig } from 'openclaw/plugin-sdk';
import { resolveQQBotAccount } from '../config.js';
import { resolveQqbotAccessPolicy } from '../middleware/access-policy.js';
import { normalizeAllowFromEntry, normalizeAllowFromList } from '../utils/allow-from.js';
import { shortId } from '../utils/redaction.js';
import { createPluginLogger } from '../utils/plugin-logger.js';
import { isQQBotTarget, parseTarget } from './target.js';

const log = createPluginLogger({ prefix: '[outbound:target]' });

/** 框架契约的投递目标模式（core: `ChannelOutboundTargetMode`） */
export type QQBotOutboundTargetMode = 'explicit' | 'implicit' | 'heartbeat';

/** 框架契约的入参（core: `ChannelOutboundAdapter.resolveTarget`） */
export interface QQBotResolveTargetParams {
  cfg?: OpenClawConfig;
  to?: string;
  /** core 算出的允许名单：DM 名单（heartbeat 模式下是 owner id） */
  allowFrom?: string[];
  accountId?: string | null;
  mode?: QQBotOutboundTargetMode;
}

/** 框架契约的返回（core: `{ok:true,to} | {ok:false,error}`） */
export type QQBotResolveTargetResult =
  | { ok: true; to: string }
  | { ok: false; error: Error };

/**
 * 判定一次出站投递的目标是否落在本通道的准入白名单内。
 *
 * 拒绝 ⇒ 返回 `{ok:false, error}`，core 按 delivery-target 失败处理
 * （不投递、不重试到别的目标）。
 */
export function resolveQQBotOutboundTarget(
  params: QQBotResolveTargetParams,
): QQBotResolveTargetResult {
  const target = (params.to ?? '').trim();
  const mode = params.mode ?? 'explicit';

  if (!target) {
    return reject('empty target', { mode });
  }

  const parsed = parseTarget(target);
  const scope: 'c2c' | 'group' = parsed.scope === 'group' ? 'group' : 'c2c';
  const listKey = scope === 'group' ? 'groupAllowFrom' : 'allowFrom';

  // 无 cfg ⇒ 无法核对白名单 ⇒ 保守拒绝（fail-closed）。
  if (!params.cfg) {
    return reject(`no config in context, cannot verify ${listKey}`, { mode, scope, id: parsed.targetId });
  }

  const account = resolveQQBotAccount(params.cfg, params.accountId ?? undefined);
  const policy = resolveQqbotAccessPolicy(account);
  const policyMode = scope === 'group' ? policy.groupMode : policy.dmMode;

  if (policyMode === 'disabled') {
    return reject(`${scope} policy is disabled`, { mode, scope, id: parsed.targetId });
  }
  if (policyMode === 'open') {
    return accept(target);
  }

  const rawList = scope === 'group' ? policy.groupAllowFrom : policy.dmAllowFrom;
  const allowList = normalizeAllowFromList(rawList);
  // 空名单按**原始**长度判（纯空白条目不算空名单，不得翻转成开放），
  // 通配按**归一化**名单判（`qqbot:*` 同样是通配）——与 access-control 一致。
  if (!rawList.length || allowList.includes('*')) {
    return accept(target);
  }

  const key = normalizeAllowFromEntry(parsed.targetId);
  if (allowList.includes(key)) {
    return accept(target);
  }

  // heartbeat：core 显式给出「本次投递许可的收件人」（owner id，且只对
  // c2c 生效——owner 路线恒为私聊），并对保留字面量不做拒绝（core 只在
  // 非 heartbeat 模式下拒保留字面量）。两者都放行，避免误杀 core 的
  // 隐式 owner 心跳投递。
  if (mode === 'heartbeat') {
    if (scope === 'c2c') {
      const coreAllow = normalizeAllowFromList(params.allowFrom ?? []);
      if (coreAllow.includes('*') || coreAllow.includes(key)) {
        return accept(target);
      }
    }
    if (!isQQBotTarget(target)) {
      return accept(target);
    }
  }

  return reject(`not in ${listKey}`, { mode, scope, id: parsed.targetId });
}

/** 放行：原样回传目标（core 把它当投递目标用，不得改写形态） */
function accept(to: string): QQBotResolveTargetResult {
  return { ok: true, to };
}

/** 拒绝：core 按 delivery-target 失败处理 */
function reject(
  reason: string,
  detail: { mode: QQBotOutboundTargetMode; scope?: 'c2c' | 'group'; id?: string },
): QQBotResolveTargetResult {
  const where = detail.scope ? ` scope=${detail.scope}` : '';
  const who = detail.id ? ` id=${shortId(detail.id)}` : '';
  log.warn(`[resolveTarget] rejected (mode=${detail.mode}${where}${who}): ${reason}`);
  return {
    ok: false,
    error: new Error(`QQ Bot delivery target rejected: ${reason}`),
  };
}
