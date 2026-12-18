// Run from the repository after npm run build. Only loopback services are used.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

const secret = randomUUID().replaceAll('-', '');
const token = randomUUID();
const calls = [];
const api = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  calls.push(req.method + ' ' + req.url);
  const bad = body.includes('222222222');
  if (bad) res.statusCode = 401;
  res.end(JSON.stringify(bad ? { message: secret } : req.url === '/users/@me'
    ? { id: '42' } : { access_token: token, expires_in: 7200 }));
});
async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}
const home = mkdtempSync(join(tmpdir(), 'qqbot-cli-'));
let gateway;
try {
  const url = 'http://127.0.0.1:' + await listen(api);
  const reserve = createServer();
  const port = await listen(reserve);
  reserve.close();
  const env = { PATH: process.env.PATH, HOME: home, QQBOT_TOKEN_BASE_URL: url, QQBOT_BASE_URL: url };
  mkdirSync(join(home, '.openclaw'));
  writeFileSync(join(home, '.openclaw/openclaw.json'), JSON.stringify({
    gateway: { mode: 'local', port, auth: { mode: 'token', token: randomUUID() } },
    plugins: { allow: ['qqbot'], load: { paths: [process.cwd()] }, entries: { qqbot: { enabled: true } } },
    channels: { qqbot: {
      enabled: true, appId: '123456789', clientSecret: secret, transport: 'webhook', allowFrom: ['A'],
      accounts: { bad: { appId: '222222222', clientSecret: secret, transport: 'websocket', allowFrom: ['B'] } },
    } },
  }));
  const cli = join(process.cwd(), 'node_modules/.bin/openclaw');
  async function run(...args) {
    const { stdout, stderr } = await promisify(execFile)(cli, args, { env, timeout: 90000 });
    for (const value of [secret, token]) assert.ok(!(stdout + stderr).includes(value), 'CLI leaked a credential');
    return stdout;
  }
  gateway = spawn(cli, ['gateway', 'run', '--bind', 'loopback'], { env, stdio: 'ignore', detached: true });
  for (let i = 0; i < 90 && calls.length < 2; i++) {
    assert.equal(gateway.exitCode, null, 'Gateway exited during startup');
    await sleep(1000);
  }
  const plain = JSON.parse(await run('channels', 'status', '--json'));
  assert.ok(plain.channelAccounts.qqbot.every(row => !row.probe));
  const result = JSON.parse(await run('channels', 'status', '--probe', '--json'));
  const accounts = Object.fromEntries(result.channelAccounts.qqbot.map(row => [row.accountId, row]));
  assert.equal(accounts.default.transportState, 'listener-ready');
  assert.equal(accounts.default.probe.identity, 'verified');
  assert.equal(accounts.bad.probe.reason, 'credentials');
  assert.equal(accounts.bad.transportState, 'disconnected');
  const text = await run('channels', 'status', '--probe');
  assert.match(text, /QQ rejected credentials/);
  assert.match(text, /mode:webhook/);
  const audit = JSON.parse(await run('security', 'audit', '--json'));
  assert.ok(audit.findings.some(f => f.checkId === 'channels.qqbot.policy'));
  assert.match(await run('doctor', '--non-interactive'), /channels.qqbot \(default\).*Group access/);
  assert.ok(calls.every(call => ['POST /app/getAppAccessToken', 'GET /users/@me'].includes(call)));
  console.log('Isolated QQ Bot CLI checks passed');
} finally {
  if (gateway?.pid && gateway.exitCode === null) {
    process.kill(-gateway.pid, 'SIGTERM');
    await Promise.race([once(gateway, 'exit'), sleep(5000)]);
    if (gateway.exitCode === null && !gateway.signalCode) process.kill(-gateway.pid, 'SIGKILL');
  }
  api.close();
  rmSync(home, { recursive: true, force: true });
}
