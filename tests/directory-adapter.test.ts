import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { qqbotDirectoryAdapter as directory } from '../src/directory-adapter.js';
import { directoryFor, flushDirectories } from '../src/features/directory-store.js';
import { tryParseTarget } from '../src/outbound/target.js';

const home = process.env.HOME;
const root = await mkdtemp(path.join(tmpdir(), 'qqbot-directory-'));
process.env.HOME = root;
const account = { accountId: 'default', appId: '12345' };
const config = {
  appId: account.appId, name: 'Bot', clientSecret: 'fixture',
  accounts: { second: { appId: '67890' }, off: { appId: '12345', enabled: false } },
  groups: { g1: { name: 'Manual' } },
};
const params = (overrides = {}) => ({
  cfg: { channels: { qqbot: { ...config, ...overrides } } },
  runtime: {} as never, limit: null, accountId: 'default',
});
try {
  const p = params();
  const store = directoryFor(account);
  const now = Date.now();
  store.record({ kind: 'c2c', id: 'U1', name: 'Betty', lastSeen: now - 100 });
  store.record({ kind: 'c2c', id: 'U2', name: 'Betty', lastSeen: now - 10 });
  store.record({ kind: 'c2c', id: 'U3', name: 'Leo', lastSeen: now });
  store.record({ kind: 'group', id: 'G1', name: 'Old', lastSeen: now });
  store.record({ kind: 'group', id: 'G2', name: 'Work', lastSeen: now - 1 });
  store.record({ kind: 'member', groupId: 'G1', id: 'M1', name: 'Bob', card: 'Card', lastSeen: now });
  store.record({ kind: 'member', groupId: 'G2', id: 'M1', name: 'Bob', lastSeen: now });
  assert.deepEqual(await directory.self(p), { kind: 'user', id: 'qqbot:app:12345', name: 'Bot' });
  assert.equal(await directory.self({ ...p, accountId: 'unknown' }), null);
  assert.equal(await directory.self({ ...p, accountId: 'off' }), null);
  assert.deepEqual(await directory.listPeers({ ...p, accountId: 'second' }), []);
  assert.deepEqual(await directory.listGroups({ ...p, limit: 0 }), []);
  assert.equal((await directory.listPeers({ ...p, accountId: undefined })).length, 3);
  assert.deepEqual(await directory.listGroups(params({ groupPolicy: 'disabled' })), []);
  assert.deepEqual(await directory.listPeers({ ...p, query: 'bet', limit: 1 }),
    [{ kind: 'user', id: 'qqbot:c2c:U2', name: 'Betty' }]);
  assert.equal((await directory.listPeers({ ...p, query: 'BETTY' })).length, 2);
  assert.equal((await directory.listPeers({ ...p, query: 'U3' }))[0].name, 'Leo');
  assert.deepEqual(await directory.listPeers({ ...p, query: 'Leo', limit: undefined }), []);
  assert.deepEqual(await directory.listGroups({ ...p, query: 'wor', limit: undefined }), []);
  assert.deepEqual(await directory.listGroups(p), [
    { kind: 'group', id: 'qqbot:group:G1', name: 'Manual' },
    { kind: 'group', id: 'qqbot:group:G2', name: 'Work' },
  ]);
  assert.equal((await directory.listGroups({ ...p, query: 'wor' })).length, 1);
  assert.deepEqual(await directory.listGroups({ ...p, query: 'Old' }), []);
  for (const groupId of ['G1', 'group:G1', 'qqbot:group:G1']) {
    const members = await directory.listGroupMembers({ ...p, groupId });
    assert.deepEqual(members, [{ kind: 'user', id: 'qqbot:member:G1:M1', name: 'Card', handle: 'Bob' }]);
    assert.equal(tryParseTarget(members[0].id), null);
  }
  assert.deepEqual(await directory.listGroupMembers({ ...p, groupId: 'qqbot:c2c:G1' }), []);
  assert.deepEqual(await directory.listPeers(params({ dmPolicy: 'disabled' })), []);
  const restricted = params({ groupAllowFrom: ['qqbot:g2'], allowFrom: ['u1'] });
  assert.deepEqual((await directory.listPeers(restricted)).map(r => r.id), ['qqbot:c2c:U1']);
  assert.deepEqual((await directory.listGroups(restricted)).map(r => r.id), ['qqbot:group:G2']);
  assert.deepEqual(await directory.listGroupMembers({ ...restricted, groupId: 'G1' }), []);

  // 独立 CLI 不持有写者，不应使用过期快照或将清理结果写回。
  const dir = path.join(root, '.openclaw/qqbot/data/directory');
  await mkdir(dir, { recursive: true });
  const hash = createHash('sha256').update(JSON.stringify(['second', '67890'])).digest('hex');
  const file = path.join(dir, hash + '.json');
  const data = JSON.stringify([null, { kind: 'group', id: 'G3', lastSeen: now }]);
  await writeFile(file, data);
  assert.equal((await directory.listGroups({ ...p, accountId: 'second' }))[0].id, 'qqbot:group:G3');
  await flushDirectories();
  assert.equal(await readFile(file, 'utf8'), data);
  console.log('directory-adapter passed');
} finally {
  if (home === undefined) delete process.env.HOME;
  else process.env.HOME = home;
  await rm(root, { recursive: true, force: true });
}
