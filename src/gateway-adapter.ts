/**
 * QQBot Gateway 适配器
 *
 * 账户启动/停止/登出
 */

import type { ResolvedQQBotAccount } from './types.js';
import {
  type StartAccountContext,
  startAccountWithCredentialRecovery,
  stopAccountGracefully,
  logoutAndClearCredentials,
} from './gateway/lifecycle.js';
import type { OpenClawConfig } from 'openclaw/plugin-sdk/config-contracts';

/**
 * QQBot Gateway Adapter
 */
export const qqbotGatewayAdapter = {
  startAccount: async (ctx: {
    channelRuntime?: StartAccountContext['channelRuntime'];
    account: ResolvedQQBotAccount;
    accountId: string;
    abortSignal: AbortSignal;
    cfg: OpenClawConfig;
    log?: any;
    getStatus: () => Record<string, unknown>;
    setStatus: (status: any) => void;
  }) => {
    try {
      return await startAccountWithCredentialRecovery(ctx);
    } catch {
      // Core copies the rejection message into its read-only runtime snapshot.
      throw new Error("QQ gateway startup failed. Check credentials and gateway logs.");
    }
  },

  stopAccount: async (ctx: { accountId: string; log?: any }) => {
    await stopAccountGracefully({
      accountId: ctx.accountId,
      log: ctx.log,
    });
  },

  logoutAccount: async (params: {
    accountId: string;
    cfg: OpenClawConfig;
  }) => {
    return logoutAndClearCredentials(params);
  },
};
