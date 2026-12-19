import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { recentMessages, recordRecall, recallOnce } from '../src/features/recall-store.ts';

const accountId = 'recall';
const appId = 'app';
const scope = { accountId, appId, scope: 'c2c' as const, targetId: 'peer' };

test('bounded, isolated, ordered receipts expire exactly after 120 seconds', t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const add = (id: string) => recordRecall(accountId, appId, scope, id, '😀'.repeat(210), 'text');
  for (let i = 0; i <= 2000; i++) add(String(i));
  add('');
  assert.equal(recentMessages(scope, 5, '0').length, 0);
  assert.deepEqual(recentMessages(scope, 2).map(x => x.messageId), ['2000', '1999']);
  assert.equal([...recentMessages(scope, 1)[0].content].length, 200);
  for (const other of [{ accountId: 'other' }, { appId: 'other' }, { scope: 'group' }, { targetId: 'other' }]) {
    assert.deepEqual(recentMessages({ ...scope, ...other }, 5), []);
  }
  now += 119999;
  add('2000');
  assert.equal(recentMessages(scope, 1)[0].remainingSeconds, 1);
  now++;
  assert.deepEqual(recentMessages(scope, 5), []);
});

test('single flight, terminal errors and uncertain delivery', async () => {
  const run = (fn: () => Promise<void>) => recallOnce(scope, 'id', fn);
  for (const [bizCode, status] of [
    [40061001, 'invalid_parameter'], [40061002, 'invalid_parameter'], [40062003, 'permission_denied'],
    [50065001, 'retryable_failure'], [undefined, 'unknown'], [40064004, 'expired'],
    [40064009, 'removed_by_other'], [40064010, 'already_recalled'],
  ] as const) {
    recordRecall(accountId, appId, scope, 'id', 'test', 'text');
    assert.equal(await run(async () => { throw { bizCode }; }), status);
    assert.equal(recentMessages(scope, 1).length, [40064004, 40064009, 40064010].includes(bizCode!) ? 0 : 1);
  }
  recordRecall(accountId, appId, scope, 'id', 'test', 'text');
  const first = run(async () => { await Promise.resolve(); });
  assert.equal(await run(async () => assert.fail()), 'in_progress');
  assert.equal(await first, 'recalled');
  assert.equal(await run(async () => assert.fail()), 'not_found');
});

test('OpenClaw channel actions and SDK send / DELETE with mocked transport', async t => {
  const home = process.env.HOME;
  process.env.HOME = mkdtempSync(join(tmpdir(), 'qq-recall-'));
  t.after(() => { process.env.HOME = home; });
  const { qqbotPlugin } = await import('../src/channel.ts');
  const { QQBotGateway } = await import('../src/gateway/qqbot-gateway.ts');
  const { registerGateway, unregisterGateway } = await import('../src/outbound/outbound-service.ts');
  const requests: string[] = [];
  let sentId = 'sent';
  let body = '';
  let status = 200;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (String(url).includes('getAppAccessToken')) return Response.json({ access_token: 'mock', expires_in: 7200 });
    if (init.method === 'DELETE') {
      requests.push(new URL(url).pathname);
      return new Response(body, { status });
    }
    return Response.json({ id: sentId, timestamp: Date.now() });
  });
  const gw = new QQBotGateway({ accountId, appId, clientSecret: 'test', config: {} } as any, {} as any);
  registerGateway(accountId, gw);
  t.after(() => unregisterGateway(accountId, gw));
  const actions = qqbotPlugin.actions!;
  assert.equal(qqbotPlugin.capabilities.unsend, true);
  assert.deepEqual(actions.describeMessageTool({ cfg: {} })?.actions, ['read', 'unsend']);
  assert.deepEqual(actions.messageActionTargetAliases?.unsend?.deliveryTargetAliases, []);
  assert.equal(actions.supportsAction!({ action: 'send' }), false);
  const call = async (action: string, params: Record<string, unknown>, overrides = {}) => {
    const to = 'qqbot:c2c:peer';
    const result = await actions.handleAction!({
      channel: 'qqbot', accountId, requesterAccountId: accountId, action, params: { to, ...params },
      toolContext: { currentChannelProvider: 'qqbot', currentMessagingTarget: to, currentChannelId: to },
      ...overrides,
    } as any);
    return result.details as any;
  };
  await gw.bot.sendText({ scope: 'c2c', targetId: 'peer', msgId: 'incoming' }, 'wrong answer');
  const p = { messageId: 'sent' };
  assert.equal((await call('read', p)).messages[0].content, 'wrong answer');
  await assert.rejects(call('read', { before: 'sent' }));
  await assert.rejects(call('unsend', { ...p, target: 'qqbot:group:peer' }));
  await assert.rejects(call('unsend', p, { accountId: 'other' }));
  await assert.rejects(call('unsend', p, { toolContext: undefined }));
  assert.equal((await call('unsend', { messageId: 'incoming' })).ok, false);
  assert.equal((await call('unsend', p, { dryRun: true })).dryRun, true);
  assert.deepEqual(requests, []);
  body = 'broken JSON';
  assert.equal((await call('unsend', p)).status, 'unknown');
  status = 403;
  body = JSON.stringify({ code: 40062003, message: 'permission' });
  assert.equal((await call('unsend', p)).status, 'permission_denied');
  status = 200;
  body = '';
  assert.equal((await call('unsend', p)).status, 'recalled');
  assert.deepEqual((await call('read', {})).messages, []);
  assert.deepEqual(requests, Array(3).fill('/v2/users/peer/messages/sent'));
  body = '{}';
  await gw.bot.sendText({ scope: 'group', targetId: 'peer', msgId: 'incoming' }, 'group text');
  const to = 'qqbot:group:peer';
  assert.equal((await call('unsend', { ...p, to }, {
    toolContext: { currentChannelProvider: 'qqbot', currentMessagingTarget: to },
  })).ok, true);
  assert.equal(requests.at(-1), '/v2/groups/peer/messages/sent');

  const target = { scope: 'c2c' as const, targetId: 'peer', msgId: 'anchor' };
  t.mock.method(gw.bot, 'uploadMedia', async () => ({ file_info: 'file' }));
  for (const [kind, fileType] of [['image', 1], ['video', 2], ['voice', 3], ['file', 4]] as const) {
    sentId = kind;
    await gw.bot.sendMedia({ target, fileType, fileData: 'mock' });
    assert.equal((await call('read', { messageId: kind })).messages[0].type, kind);
  }
  sentId = 'partial';
  const stream = gw.bot.openStream({ target });
  await stream.update('streaming');
  assert.deepEqual((await call('read', { messageId: 'partial' })).messages, []);
  sentId = 'complete';
  await stream.complete();
  const recent = await call('read', {});
  assert.equal(recent.target, 'qqbot:c2c:peer');
  assert.equal(recent.messages[0].messageId, 'complete');
  assert.equal(recent.messages[0].content, 'streaming');
  assert.equal(recent.messages.length, 5);
  for (let i = 0; i < 22; i++) {
    sentId = 'part' + i;
    await gw.bot.sendText(target, 'chunk');
  }
  assert.equal((await call('read', { limit: 30 })).messages.length, 20);
  assert.equal((await call('unsend', { messageId: 'part20' })).ok, true);
  assert.equal((await call('read', { limit: 1 })).messages[0].messageId, 'part21');
});
