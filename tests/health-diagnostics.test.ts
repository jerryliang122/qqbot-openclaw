import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveQQBotAccount } from '../src/config.js';
import { qqbotStatusAdapter as status } from '../src/status-adapter.js';
import { qqbotDoctor, collectAuditFindings } from '../src/diagnostics.js';

const home = mkdtempSync(join(tmpdir(), 'qqbot-health-'));
const oldHome = process.env.HOME;
const originalFetch = globalThis.fetch;
process.env.HOME = home;
try {
  const secret = 'dummy-sensitive-value';
  const clientSecretFile = join(home, 'secret');
  const cfg = { channels: { qqbot: {
    appId: '123', clientSecretFile, transport: 'webhook',
    allowFrom: ['A', 'A'], groupAllowFrom: [' ', ' '],
    groups: { '*': { toolPolicy: 'full', tools: { allow: ['*'] } }, G: { mode: 'room_event', tools: { deny: ['message'] } } },
    accounts: { other: { appId: '456', clientSecret: secret, clientSecretFile, stt: {} } },
  } } };
  const account = resolveQQBotAccount(cfg, 'default');
  const other = resolveQQBotAccount(cfg, 'other');
  const calls: string[] = [];
  globalThis.fetch = async (url, init) => {
    calls.push(String(url));
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body));
      assert.equal(body.clientSecret, secret);
      if (body.appId === '456') return new Response(secret, { status: 401 });
      return Response.json({ access_token: 'dummy-access-token' });
    }
    assert.equal(new Headers(init?.headers).get('authorization'), 'QQBot dummy-access-token');
    return Response.json({ id: '42', username: secret });
  };
  const runtime = { accountId: 'default', connected: true, lastInboundAt: 1, lastOutboundAt: 2, lastError: secret };
  const plain = status.buildAccountSnapshot({ account, runtime });
  assert.equal(plain.configured, true);
  assert.equal(plain.transportState, 'listener-ready');
  assert.equal(plain.heartbeat, 'unknown');
  assert.equal(plain.lastOutboundAt, 2);
  assert.equal(plain.lastInboundAt, 1);
  assert.equal((await status.probeAccount({ account, timeoutMs: 500 })).reason, 'unconfigured');
  assert.deepEqual(calls, []);
  writeFileSync(clientSecretFile, secret);
  const rows = await Promise.all([account, other].map(async a => {
    const probe = await status.probeAccount({ account: a, timeoutMs: 500 });
    const audit = await status.auditAccount({ cfg, account: a, probe });
    return status.buildAccountSnapshot({ account: a, runtime: a === account ? runtime : undefined, probe, audit });
  }));
  assert.equal(rows[0].probe.identity, 'verified');
  assert.equal(rows[1].probe.reason, 'credentials');
  assert.equal(rows[1].transportState, 'disconnected');
  assert.equal(calls.length, 3);
  assert.ok(calls.every(url => /\/(app\/getAppAccessToken|users\/@me)$/.test(url)));
  const issues = status.collectStatusIssues(rows);
  assert.deepEqual(issues.filter(i => i.kind === 'auth').map(i => i.accountId), ['other']);
  const warnings = qqbotDoctor.collectPreviewWarnings({ cfg });
  assert.ok(warnings.some(w => w.includes('tools override')));
  assert.ok(warnings.some(w => w.includes('Legacy stt')));
  assert.ok(warnings.some(w => w.includes('room_event cannot send')));
  const findings = collectAuditFindings({ cfg, accountId: 'other' });
  assert.ok(findings.some(f => f.detail.includes('clientSecretFile')));
  assert.doesNotMatch(JSON.stringify({ plain, rows, issues, warnings, findings }), /dummy-sensitive|dummy-access/);
  const fixed = qqbotDoctor.repairConfig({ cfg });
  assert.equal(fixed.changes.length, 2);
  assert.deepEqual(cfg.channels.qqbot.allowFrom, ['A', 'A']);
  assert.deepEqual(fixed.config.channels.qqbot.groupAllowFrom, [' ']);
  assert.deepEqual(qqbotDoctor.repairConfig({ cfg: fixed.config }).changes, []);
  for (const [code, reason] of [[403, 'forbidden'], [429, 'limited'], [404, 'identity'], [500, 'network']] as const) {
    globalThis.fetch = async (_, init) => init?.method === 'POST'
      ? Response.json({ access_token: secret }) : new Response(secret, { status: code });
    const result = await status.probeAccount({ account, timeoutMs: 500 });
    assert.equal(result.reason, reason);
    assert.equal(result.identity, 'unverified');
    assert.equal(result.authenticated, true);
    assert.equal(result.apiReachable, true);
  }
  globalThis.fetch = async (_, init) => new Promise((_, reject) =>
    init?.signal?.addEventListener('abort', () => reject(new Error(secret))));
  const results = await Promise.all(Array.from({ length: 6 }, () => status.probeAccount({ account, timeoutMs: 40 })));
  assert.deepEqual(results.map(r => r.reason), [...Array(5).fill('timeout'), 'busy']);
  assert.ok(!JSON.stringify(results).includes(secret));
  console.log('QQ Bot health diagnostics passed');
} finally {
  globalThis.fetch = originalFetch;
  if (oldHome === undefined) delete process.env.HOME;
  else process.env.HOME = oldHome;
  rmSync(home, { recursive: true, force: true });
}
