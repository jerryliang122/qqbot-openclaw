import type { OpenClawConfig } from 'openclaw/plugin-sdk/config-contracts';
import { DEFAULT_ACCOUNT_ID } from './config.js';
import { accountWarnings } from './diagnostics.js';
import { probeAccount, remedies, type Probe } from './health-probe.js';
import type { ResolvedQQBotAccount } from './types.js';

type Snapshot = {
  accountId: string;
  enabled?: boolean;
  configured?: boolean;
  tokenSource?: string;
  running?: boolean;
  connected?: boolean;
  mode?: string;
  lastConnectedAt?: number | null;
  lastInboundAt?: number | null;
  lastOutboundAt?: number | null;
  lastError?: string | null;
  probe?: unknown;
  audit?: unknown;
};
type Audit = { ok: boolean; warnings: string[]; error?: string };

function summary(snapshot: Partial<Snapshot>) {
  const connected = snapshot.connected ?? false;
  return {
    configured: snapshot.configured ?? false,
    tokenSource: snapshot.tokenSource ?? 'none',
    running: snapshot.running ?? false,
    connected,
    mode: snapshot.mode,
    transportState: snapshot.mode === 'webhook'
      ? (connected ? 'listener-ready' : 'listener-unavailable')
      : (connected ? 'connected' : 'disconnected'),
    heartbeat: 'unknown',
    lastConnectedAt: snapshot.lastConnectedAt ?? null,
    lastInboundAt: snapshot.lastInboundAt ?? null,
    lastOutboundAt: snapshot.lastOutboundAt ?? null,
    lastError: snapshot.lastError ? 'QQ gateway error. Check gateway logs.' : null,
    probe: snapshot.probe,
    audit: snapshot.audit,
  };
}

export const qqbotStatusAdapter = {
  defaultRuntime: {
    accountId: DEFAULT_ACCOUNT_ID, running: false, connected: false,
    lastConnectedAt: null, lastError: null, lastInboundAt: null, lastOutboundAt: null,
  },
  probeAccount,
  async auditAccount({ cfg, account, probe }: {
    cfg: OpenClawConfig; account: ResolvedQQBotAccount; probe?: Probe;
  }): Promise<Audit> {
    const warnings = accountWarnings({ cfg, accountId: account.accountId });
    return { ok: probe?.ok !== false && !warnings.length, warnings, error: probe?.error };
  },
  buildChannelSummary: ({ snapshot }: { snapshot: Snapshot }) => summary(snapshot),
  buildAccountSnapshot: ({ account, runtime, probe, audit }: {
    account: ResolvedQQBotAccount; runtime?: Snapshot; probe?: Probe; audit?: Audit;
  }) => ({
    ...summary({ ...runtime, mode: account.config.transport === 'webhook' ? 'webhook' : 'websocket', probe, audit }),
    accountId: account.accountId,
    name: account.name,
    enabled: account.enabled,
    configured: Boolean(account.appId && (account.clientSecret || account.clientSecretFile)),
    tokenSource: account.secretSource,
  }),
  collectStatusIssues(accounts: Snapshot[]) {
    return accounts.flatMap(row => {
      if (row.enabled === false) return [];
      const issue = (message: string, kind: 'config' | 'auth' | 'permissions' | 'runtime') =>
        ({ channel: 'qqbot', accountId: row.accountId, kind, message });
      if (!row.configured) return [issue(remedies.unconfigured, 'config')];
      const issues = [];
      const reason = (row.probe as Probe | undefined)?.reason;
      if (reason) issues.push(issue(remedies[reason], reason === 'credentials' ? 'auth'
        : reason === 'forbidden' ? 'permissions' : reason === 'unconfigured' ? 'config' : 'runtime'));
      if (row.connected === false) issues.push(issue(row.mode === 'webhook' ? remedies.webhook : remedies.disconnected, 'runtime'));
      for (const warning of (row.audit as Audit | undefined)?.warnings ?? []) issues.push(issue(warning, 'config'));
      return issues;
    });
  },
};
