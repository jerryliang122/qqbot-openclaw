import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ApiError } from '@tencent-connect/qqbot-nodejs';
import { QQBotGateway } from '../src/gateway/qqbot-gateway.js';
import { DirectoryStore, directoryFor, flushDirectories } from '../src/features/directory-store.js';
import { cachedGroupName, refreshGroupName } from '../src/features/group-name-cache.js';
import { classifySendFailure } from '../src/outbound/send-failure.js';

const home = process.env.HOME;
const root = await mkdtemp(path.join(tmpdir(), 'qq-rejections-'));
process.env.HOME = root;
const account = { accountId: 'probe', appId: '111' };
const target = { scope: 'group' as const, targetId: 'G' };
const opts = { msgId: 'anchor', msgSeq: 7 };
const sent: unknown[] = [];
const refreshed: string[] = [];
let code = 0;
const reject = async (request: unknown) => {
  sent.push(request);
  throw new ApiError('test', code >= 50000000 ? 500 : 400, '/v2/groups/G/messages', code);
};
const gw: QQBotGateway = Object.assign(Object.create(QQBotGateway.prototype), {
  account, textTimeout: 5000, log: { warn() {}, debug() {} },
  bot: { send: reject, sendText: reject, tokenManager: { clearCache: (id: string) => refreshed.push(id) } },
});
try {
  // 首次发送前通讯录可能还没有读盘。清理后再开一个实例，确认磁盘没有旧记录。
  const file = path.join(root, 'contacts.json');
  const before = new DirectoryStore(file);
  before.record({ kind: 'group', id: 'G', lastSeen: Date.now() });
  before.record({ kind: 'member', groupId: 'G', id: 'U', lastSeen: Date.now() });
  before.record({ kind: 'c2c', id: 'U', lastSeen: Date.now() });
  await before.flush();
  await new DirectoryStore(file).invalidate('group', 'G');
  assert.deepEqual((await new DirectoryStore(file).snapshot()).map(r => r.kind), ['c2c']);

  const store = directoryFor(account);
  const other = directoryFor({ ...account, appId: '222' });
  const lastSeen = Date.now();
  for (const dir of [store, other]) {
    dir.record({ kind: 'group', id: 'G', lastSeen });
    dir.record({ kind: 'member', groupId: 'G', id: 'U', lastSeen });
    dir.record({ kind: 'member', groupId: 'H', id: 'U', lastSeen });
    dir.record({ kind: 'c2c', id: 'U', lastSeen });
  }
  await refreshGroupName(account, 'G', async () => ({ group_name: 'Group' }));
  for (code of [40034145, 40034146, 40034105, 40054013, 40011003, 40034006]) {
    sent.length = 0;
    await assert.rejects(gw.sendText(target, 'test', { ...opts, keyboard: { content: { rows: [] } } }),
      (err: unknown) => classifySendFailure(err).permanent);
    assert.equal(sent.length, 1);
    assert.equal((await store.snapshot()).length, 4);
  }
  for (code of [40011027, 50000001]) {
    sent.length = 0;
    await assert.rejects(gw.sendText(target, 'test', opts), ApiError);
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[1], sent[0]);
    assert.equal((sent[1] as any).extra.msg_seq, 7);
    assert.equal((sent[1] as any).target.msgId, 'anchor');
    sent.length = 0;
    await assert.rejects(gw.sendText(target, 'test'), ApiError);
    assert.equal(sent.length, 1);
  }
  assert.deepEqual(refreshed, ['111', '111']);
  code = 40034101;
  await assert.rejects(gw.sendText(target, 'test', opts), ApiError);
  assert.equal(cachedGroupName(account, 'G'), undefined);
  assert.deepEqual((await store.snapshot()).map(r => r.kind), ['member', 'c2c']);
  assert.equal((await other.snapshot()).length, 4);
  sent.length = 0;
  await assert.rejects(gw.sendText(target, 'test'), /contact unavailable/);
  assert.equal(sent.length, 0);
  store.record({ kind: 'group', id: 'G', lastSeen: Date.now() });
  code = 40034105;
  await assert.rejects(gw.sendText(target, 'test'), ApiError);
  assert.equal(sent.length, 1);
  code = 40054004;
  await assert.rejects(gw.sendText({ scope: 'c2c', targetId: 'U' }, 'test'), ApiError);
  assert.deepEqual((await store.snapshot()).map(r => r.kind), ['member', 'group']);
  console.log('QQ API rejection, replay and invalidation checks passed');
} finally {
  await flushDirectories();
  if (home === undefined) delete process.env.HOME;
  else process.env.HOME = home;
  await rm(root, { recursive: true, force: true });
}
