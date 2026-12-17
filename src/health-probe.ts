import { readFile, stat } from 'node:fs/promises';
import { sharedState } from './utils/shared-state.js';
import type { ResolvedQQBotAccount } from './types.js';

export const remedies = {
  unconfigured: 'Check appId and clientSecret or clientSecretFile.',
  credentials: 'QQ rejected credentials. Verify the app ID and rotate the matching secret if needed.',
  timeout: 'QQ request timed out. Check network and proxy settings.',
  limited: 'QQ rate limit reached. Back off before retrying.',
  forbidden: 'Permission denied. Check QQ API permissions and sandbox membership.',
  network: 'QQ request failed. Check DNS, TLS and API availability.',
  identity: 'Identity unverified. Check /users/@me availability.',
  disconnected: 'WebSocket disconnected. Check gateway logs and reconnect status.',
  webhook: 'Webhook listener unavailable. Check route registration and gateway logs.',
  busy: 'Probe capacity reached. Retry after current probes finish.',
} as const;

type Failure = keyof typeof remedies;
export type Probe = {
  ok: boolean;
  elapsedMs: number;
  authenticated: boolean;
  apiReachable: boolean | null;
  identity: 'verified' | 'unverified';
  reason?: Failure;
  error?: string;
};

function classify(status: number, auth: boolean): Failure | undefined {
  if (status === 429) return 'limited';
  if (status === 408 || status === 504) return 'timeout';
  if (status === 403) return 'forbidden';
  if (status === 401 || (auth && status === 400)) return 'credentials';
  if (!auth && [404, 405, 501].includes(status)) return 'identity';
  if (status < 200 || status >= 300) return 'network';
}

// Never share tokens or in-flight results across accounts. Bound work even for
// callers other than the gateway (health and capabilities also call this hook).
const probes = sharedState('health.probes', () => ({ active: 0 }));

// The startup reader is synchronous. A probe must not stall other accounts
// while waiting for a mounted file, or try to consume a pipe as a credential.
async function readProbeSecret(path: string, signal: AbortSignal) {
  const file = path.trim();
  const info = await stat(file);
  if (!info.isFile() || info.size > 65536) return '';
  return (await readFile(file, { encoding: 'utf8', signal })).trim();
}

export async function probeAccount({ account, timeoutMs }: {
  account: ResolvedQQBotAccount;
  timeoutMs: number;
}): Promise<Probe> {
  const start = performance.now();
  let authenticated = false;
  let apiReachable: boolean | null = null;
  const finish = (reason?: Failure): Probe => ({
    ok: !reason, authenticated, apiReachable,
    elapsedMs: Math.round(performance.now() - start),
    identity: reason ? 'unverified' : 'verified',
    ...(reason && { reason, error: remedies[reason] }),
  });
  if (probes.active >= 5) return finish('busy');
  if (!(timeoutMs > 0)) return finish('timeout');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(8000, timeoutMs * 0.85));
  const options = { signal: controller.signal, redirect: 'error' as const };
  probes.active++;
  try {
    const { appId, clientSecretFile } = account;
    let clientSecret = account.clientSecret;
    if (!clientSecret && account.secretSource === 'file' && clientSecretFile) {
      clientSecret = await Promise.race([
        readProbeSecret(clientSecretFile, options.signal).catch(() => ''),
        new Promise<string>(resolve => options.signal.addEventListener('abort', () => resolve(''), { once: true })),
      ]);
      if (options.signal.aborted) return finish('timeout');
    }
    if (!appId || typeof clientSecret !== 'string' || !clientSecret) return finish('unconfigured');
    const tokenBase = process.env.QQBOT_TOKEN_BASE_URL || 'https://bots.qq.com';
    const auth = await fetch(tokenBase.replace(/\/+$/, '') + '/app/getAppAccessToken', {
      ...options, method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ appId, clientSecret }),
    });
    if (!auth.ok) return finish(classify(auth.status, true));
    const token = (await auth.json())?.access_token;
    if (typeof token !== 'string' || !token) return finish('credentials');
    authenticated = true;
    apiReachable = false;
    const base = process.env.QQBOT_BASE_URL || 'https://api.sgroup.qq.com';
    const response = await fetch(base.replace(/\/+$/, '') + '/users/@me', {
      ...options, headers: { Authorization: 'QQBot ' + token, 'X-Union-Appid': appId },
    });
    apiReachable = true;
    if (!response.ok) return finish(classify(response.status, false));
    const user = await response.json();
    return finish(typeof user?.id === 'string' && user.id ? undefined : 'identity');
  } catch {
    return finish(controller.signal.aborted ? 'timeout' : apiReachable ? 'identity' : 'network');
  } finally {
    clearTimeout(timer);
    controller.abort();
    probes.active--;
  }
}
