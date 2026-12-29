import { startSessionBindings } from '../features/session-switching.js';
/**
 * Gateway 生命周期管理
 *
 * 封装 startAccount / logoutAccount 的业务逻辑：
 * - QQBotGateway 实例创建与注册
 * - 注册 "approval.native" 运行时上下文（框架据此自动引导 native 审批 handler）
 * - 登出时凭证清除
 */
import type { OpenClawConfig } from 'openclaw/plugin-sdk/config-contracts';
import type { ResolvedQQBotAccount } from '../types.js';
import {
  DEFAULT_ACCOUNT_ID,
  resolveQQBotAccount,
  resolveQQBotEnvClientSecret,
  materializeQQBotAccountSecret,
} from '../config.js';
import { getQQBotRuntime } from '../runtime.js';
import { getAdapters, withAccountInbound } from '../adapter/resolve.js';
import { createCommandPanelSync } from '../features/command-panel.js';
import { QQBotGateway } from './qqbot-gateway.js';
import { migrateGroupModesOnStart } from './group-mode-migration.js';
import { createPluginLogger } from '../utils/plugin-logger.js';
import type { PluginLogger } from '../utils/plugin-logger.js';
import { registerGateway, unregisterGateway, getGateway } from '../outbound/outbound-service.js';
import { CHANNEL_APPROVAL_NATIVE_RUNTIME_CONTEXT_CAPABILITY } from '../features/approval-capability.js';

export interface StartAccountContext {
  channelRuntime?: Parameters<typeof withAccountInbound>[1];
  account: ResolvedQQBotAccount;
  abortSignal?: AbortSignal;
  cfg: any;
  /**
   * 框架传入的基础 logger（无 child 方法）。内部会自动包装为 PluginLogger。
   * 写日志的优先级：info > warn > error > debug，方法均为必选。
   */
  log?: { info: (msg: string) => void; warn: (msg: string) => void; error: (msg: string) => void; debug: (msg: string) => void };
  getStatus: () => Record<string, unknown>;
  setStatus: (s: Record<string, unknown>) => void;
  [key: string]: unknown;
}

/**
 * 启动账户（含凭证恢复 + features 初始化）
 */
export async function startAccountWithCredentialRecovery(ctx: StartAccountContext): Promise<void> {
  let { account } = ctx;
  const { abortSignal, cfg } = ctx;
  const log: PluginLogger = createPluginLogger({
    prefix: `[${account.accountId}]`,
    ...(ctx.log?.info ? { output: ctx.log as PluginLogger } : {}),
  });
  const runtime = withAccountInbound(getQQBotRuntime(), ctx.channelRuntime);
  const migration = migrateGroupModesOnStart(cfg, getAdapters(runtime).persistConfig, log);
  if (migration) await migration;
  if (abortSignal?.aborted) return;

  // 凭据文件：账号启动时读一次（resolveQQBotAccount 是热路径，不读盘）
  if (!account.clientSecret && account.secretSource === 'file') {
    const materialized = materializeQQBotAccountSecret(account);
    if (materialized.clientSecret) {
      log?.info(`[qqbot:${account.accountId}] 从凭据文件加载密钥 (secretSource=file)`);
      account = materialized;
    }
  }

  // 账号启动留痕：哪个账号、以什么凭证来源、什么传输模式启动了
  // （secret 只打来源不打值）——多账号排障时定位配置实际生效形态
  log.info(
    `account starting accountId=${account.accountId} appId=${account.appId || '(none)'}`
    + ` enabled=${account.enabled ?? true} secretSource=${account.secretSource ?? '?'}`
    + ` transport=${account.config.transport}${account.config.transport === 'webhook' ? ` path=${account.config.webhook?.path ?? '(default)'}` : ''}`,
  );

  // 创建 gateway 实例并注册
  const gw = new QQBotGateway(account, runtime, log);
  registerGateway(account.accountId, gw);
  const syncPanels = account.config.commandPanel === false
    ? undefined
    : createCommandPanelSync(gw.bot.api, cfg, log, {
        signal: abortSignal, sessionSwitching: account.config.sessionSwitching?.enabled === true,
      });

  ctx.setStatus({
    ...ctx.getStatus(),
    mode: account.config.transport === 'webhook' ? 'webhook' : 'websocket',
    heartbeat: 'unknown',
  });
  const bindings = account.config.sessionSwitching?.enabled
    ? await startSessionBindings(account.accountId) : undefined;
  await gw.start(
    {
      onActivity: (field) => ctx.setStatus({ ...ctx.getStatus(), [field]: Date.now() }),
      onReady: () => {
        ctx.setStatus({
          ...ctx.getStatus(),
          running: true,
          connected: true,
          lastError: null,
          lastConnectedAt: Date.now(),
        });

        // ── Features 初始化（gateway ready 后触发）──
        void syncPanels?.();
        initFeatures(account, ctx, log).catch((e) => {
          log?.error(`[qqbot:${account.accountId}] initFeatures error: ${e}`);
            });
      },
      onError: (error) => {
        log?.error(`[qqbot:${account.accountId}] Gateway error: ${error.message}`);
        ctx.setStatus({ ...ctx.getStatus(), lastError: "QQ gateway error. Check gateway logs." });
      },
      // 断线即置未连接（`ready`/`resumed` 会再置 true）——复用现有 status 口径，
      // 不新增状态位。`willReconnect=false` 的终态失败由 start() 的 reject 路径
      // 写 lastError，这里不重复维护。
      onDisconnected: () => {
        ctx.setStatus(disconnectedStatusPatch(ctx.getStatus()));
      },
    },
    abortSignal,
  ).finally(() => bindings?.stop());
}

/**
 * 断线时的 status 补丁（导出供回归测试驱动真实接线）。
 *
 * 断线即置 `connected: false`——`ready`/`resumed` 会再置 true。复用现有 status
 * 口径，不新增状态位；`running` 不动（账号进程仍在，重连由 SDK 负责）。
 */
export function disconnectedStatusPatch(
  current: Record<string, unknown>,
): Record<string, unknown> {
  return { ...current, connected: false };
}

/**
 * Gateway ready 后初始化各 feature 模块
 */
async function initFeatures(
  account: ResolvedQQBotAccount,
  ctx: StartAccountContext,
  log: PluginLogger,
): Promise<void> {
  // 1. 注册 "approval.native" 运行时上下文。框架的 approval bootstrap 监听此上下文，
  //    据此为该账户自动 spawn native 审批 handler（消费 exec/plugin approval 事件，
  //    回调 qqbotPlugin.approvalCapability.nativeRuntime 的 availability/presentation/transport）。
  //    账户停止时 abortSignal 触发，上下文自动注销。
  registerApprovalNativeContext(account.accountId, ctx);
}

/**
 * 注册 qqbot 的 native approval 运行时上下文（若框架已提供 channelRuntime）。
 */
function registerApprovalNativeContext(accountId: string, ctx: StartAccountContext): void {
  const channelRuntime = (ctx as { channelRuntime?: { runtimeContexts?: any } }).channelRuntime;
  const registry = channelRuntime?.runtimeContexts;
  if (!registry) {
    return;
  }
  try {
    registry.register({
      channelId: 'qqbot',
      accountId,
      capability: CHANNEL_APPROVAL_NATIVE_RUNTIME_CONTEXT_CAPABILITY,
      context: { accountId },
      abortSignal: ctx.abortSignal,
    });
  } catch {
    // 重复注册或 registry 异常时静默 — 框架会按 accountId 去重。
  }
}

/**
 * 停止账户 — 主动调用，与 abort 信号双保险。
 *
 * 框架先 abort.abort() 让 startAccount promise 自然 resolve，
 * 再调用 stopAccount 给插件机会做主动清理（关 WebSocket、注销处理器、刷新持久化）。
 *
 * 实现策略：
 *   1. 主动调用 bot.stop() — 比 abort 信号更立刻、不依赖事件循环时机
 *   2. 注销 gateway（native 审批上下文由 abortSignal 自动注销，无需手动清理）
 *   3. 立即返回
 */
export async function stopAccountGracefully(params: {
  accountId: string;
  log?: PluginLogger;
}): Promise<void> {
  const { accountId, log } = params;
  const gw = getGateway(accountId);

  // 1. 主动停止 bot
  if (gw) {
    try {
      await gw.stop();
      log?.info(`[qqbot:${accountId}] gateway stopped`);
    } catch (err) {
      log?.error(`[qqbot:${accountId}] gateway stop error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 2. 注销 gateway（带所有权守卫：只删本实例注册的同一个 gw，
  //    防止延迟 stop 误删新模块实例已注册的替代网关）
  unregisterGateway(accountId, gw);
}

/**
 * 登出账户（清除凭证）
 */
export async function logoutAndClearCredentials(params: {
  accountId: string;
  cfg: any;
}): Promise<{ ok: boolean; cleared: boolean; envToken: boolean; loggedOut: boolean }> {
  const { accountId, cfg } = params;
  unregisterGateway(accountId);

  const nextCfg = { ...cfg } as OpenClawConfig;
  const nextQQBot = cfg.channels?.qqbot ? { ...cfg.channels.qqbot } : undefined;
  let cleared = false;
  let changed = false;

  if (nextQQBot) {
    const qqbot = nextQQBot as Record<string, unknown>;
    if (accountId === DEFAULT_ACCOUNT_ID) {
      // 内联密钥与凭据文件都要清——只清内联的话，clientSecretFile 仍指向一个
      // 有效密钥文件，注销后账号仍可用同一份凭据重新起来（等于没注销）
      if (qqbot.clientSecret) {
        delete qqbot.clientSecret;
        cleared = true;
        changed = true;
      }
      if (qqbot.clientSecretFile) {
        delete qqbot.clientSecretFile;
        cleared = true;
        changed = true;
      }
    }
    const accounts = qqbot.accounts as Record<string, Record<string, unknown>> | undefined;
    if (accounts && accountId in accounts) {
      const entry = accounts[accountId];
      if (entry && 'clientSecret' in entry) {
        delete entry.clientSecret;
        cleared = true;
        changed = true;
      }
      if (entry && 'clientSecretFile' in entry) {
        delete entry.clientSecretFile;
        cleared = true;
        changed = true;
      }
      if (entry && Object.keys(entry).length === 0) {
        delete accounts[accountId];
        changed = true;
      }
    }
  }

  if (changed && nextQQBot) {
    nextCfg.channels = { ...nextCfg.channels, qqbot: nextQQBot };
    const runtime = getQQBotRuntime();
    const adapters = getAdapters(runtime);
    if (adapters.persistConfig) {
      await adapters.persistConfig(() => nextCfg);
    }
  }

  const resolved = resolveQQBotAccount(changed ? nextCfg : cfg, accountId);
  const loggedOut = resolved.secretSource === 'none';
  const envToken = Boolean(resolveQQBotEnvClientSecret());
  return { ok: true, cleared, envToken, loggedOut };
}
