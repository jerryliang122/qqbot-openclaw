import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

async function exercise() {
  const { startSessionBindings, resolvePrivateRoute } = await import('../src/features/session-switching.js');
  const { getSessionEntryAsync, resolveStorePath } = await import('openclaw/plugin-sdk/session-store-runtime');
  const { resolveQQBotAccount } = await import('../src/config.js');
  const account = resolveQQBotAccount({ channels: { qqbot: { appId: '123', sessionSwitching: { enabled: true } } } }, 'default');
  const base = { agentId: 'main', accountId: account.accountId, sessionKey: 'agent:main:qqbot:direct:alice' };
  const request = (messageId: string) => ({ messageId, target: 'qqbot:c2c:alice', authorized: async () => true });
  const read = (sessionKey: string) => getSessionEntryAsync({ agentId: 'main', sessionKey, storePath: resolveStorePath(undefined, { agentId: 'main' }) });
  const lookup = (id?: string) => resolvePrivateRoute(account, {}, base, 'alice', id ? request(id) : undefined);
  const manager = await startSessionBindings(account.accountId);
  try {
    if (process.argv[2] === 'restore') {
      assert.equal((await lookup())?.sessionKey, process.argv[3]);
      return;
    }
    assert.equal(await lookup(), base);
    assert.equal(await resolvePrivateRoute(account, {}, base, 'alice', { ...request('deny'), authorized: async () => false }), base);
    const [b, follow, replay] = await Promise.all([lookup('1'), lookup(), lookup('1')]);
    assert.ok(b && b.sessionKey !== base.sessionKey);
    assert.equal(follow?.sessionKey, b.sessionKey);
    assert.equal(replay, undefined);
    const before = await read(b.sessionKey);
    assert.ok(before?.sessionId);
    const c = await lookup('2');
    assert.ok(c && c.sessionKey !== b.sessionKey);
    assert.equal(await lookup('1'), undefined);
    assert.equal((await lookup())?.sessionKey, c.sessionKey);
    assert.equal((await read(b.sessionKey))?.sessionId, before.sessionId);
    const after = await read(c.sessionKey);
    assert.ok(after?.sessionId && after.sessionId !== before.sessionId);
    assert.equal(await resolvePrivateRoute(account, {}, base, 'bob'), base);
    assert.equal(await resolvePrivateRoute({ ...account, config: {} }, {}, base, 'alice', request('3')), base);
    const { dispatchToOpenClaw } = await import('../src/dispatch/dispatch.js');
    const { dispatchEvent } = await import('@tencent-connect/qqbot-nodejs/protocol');
    const { buildChannelTurnContext } = await import('openclaw/plugin-sdk/channel-inbound');
    const turns: any[] = [];
    const runtime = {
      version: 'test', config: { current: () => ({}) },
      channel: {
        routing: { resolveAgentRoute: () => base },
        inbound: {
          buildContext: buildChannelTurnContext, dispatch: async () => ({}),
          run: async ({ adapter, raw }: any) => {
            turns.push(adapter.resolveTurn(adapter.ingest(raw)));
            return { dispatched: true };
          },
        },
      },
    };
    async function send(content: string, admitted = true) {
      const event = dispatchEvent('C2C_MESSAGE_CREATE', {
        id: 'delivery-' + turns.length, content, timestamp: new Date().toISOString(),
        author: { user_openid: 'alice' },
      } as any, account.accountId);
      assert.equal(event.action, 'message');
      const replyTarget = { scope: 'c2c', targetId: 'alice' };
      const message = { ...(event as any).msg, replyTarget };
      const ctx = { message, replyTarget, bot: { appId: account.appId }, state: { channelAdmission: { admitted } } };
      const count = turns.length;
      await dispatchToOpenClaw(ctx as any, message, account, runtime as any);
      assert.equal(turns.length, count + 1);
      return turns.at(-1);
    }
    assert.equal((await send('/new', false)).route.sessionKey, c.sessionKey);
    const next = await send('/new default');
    const key = next.route.sessionKey;
    assert.notEqual(key, c.sessionKey);
    assert.equal(next.ctxPayload.CommandBody, '/new default');
    assert.equal(next.ctxPayload.CommandAuthorized, true);
    for (const text of ['hello', '/reset', '/compact', '/stop', '/newer']) {
      assert.equal((await send(text)).route.sessionKey, key);
    }
    const final = (await send('/new')).route.sessionKey;
    assert.notEqual(final, key);
    const { dispatchAfterReset } = await import('../src/features/session-switching.js');
    const order: string[] = [];
    const gate = Promise.withResolvers<void>();
    const switching = dispatchAfterReset(account, 'alice', '/new default', async () => {
      await gate.promise;
      order.push('new');
    });
    const reset = dispatchAfterReset(account, 'alice', '/reset', async () => { order.push('reset'); });
    const following = dispatchAfterReset(account, 'alice', undefined, async () => { order.push('next'); });
    await dispatchAfterReset(account, 'bob', undefined, async () => { order.push('bob'); });
    assert.deepEqual(order, ['bob']);
    gate.resolve();
    await Promise.all([switching, reset, following]);
    assert.deepEqual(order, ['bob', 'new', 'reset', 'next']);
    console.log(final);
  } finally {
    manager.stop();
  }
}

if (process.argv[2] === 'write' || process.argv[2] === 'restore') {
  await exercise();
} else {
  const home = mkdtempSync(join(tmpdir(), 'qqbot-switch-'));
  try {
    const run = (...args: string[]) => execFileSync(process.execPath,
      ['--import', 'tsx', fileURLToPath(import.meta.url), ...args],
      { encoding: 'utf8', env: { ...process.env, HOME: home, OPENCLAW_STATE_DIR: join(home, 'state') } });
    const key = run('write').trim().split('\n').at(-1)!;
    run('restore', key);
    console.log('SDK session switching and restart passed');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
