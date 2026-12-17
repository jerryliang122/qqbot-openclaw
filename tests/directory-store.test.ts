import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DirectoryStore, directoryFor, flushDirectories, observeContacts } from '../src/features/directory-store.js';
import { groupNameLookup } from '../src/features/group-name-cache.js';
import { dynamicAccessControl } from '../src/middleware/access-control.js';

const root = await mkdtemp(path.join(tmpdir(), 'qq-directory-'));
const home = process.env.HOME;
process.env.HOME = root;
const a = { accountId: 'same', appId: '1001' };
const file = path.join(root, 'test.json');
const store = new DirectoryStore(file);
const observe = observeContacts(store);
const lookup = groupNameLookup(a, async () => ({ group_name: 'Group A' }),
  (id, name) => store.updateGroupName(id, name));
const access = dynamicAccessControl({ accountId: a.accountId, getRuntime: () => undefined });
async function inbound(groupOpenid: string | undefined, username: string, card?: string, blocked = false) {
  const ctx = {
    message: { kind: groupOpenid ? 'group' : 'c2c', senderId: 'same', groupOpenid,
      raw: { author: { username, member_nickname: card, avatar: 'PRIVATE' } }, content: 'PRIVATE' },
    state: { policy: { groupMode: blocked ? 'disabled' : 'open', c2cMode: blocked ? 'disabled' : 'open' } },
    stop() {},
  } as never;
  await access(ctx, () => observe(ctx, () => lookup(ctx, async () => {})));
}

try {
  await inbound('blocked', 'Hidden', undefined, true);
  await inbound(undefined, 'Hidden', undefined, true);
  assert.deepEqual(await store.snapshot(), []);
  await inbound(undefined, 'DM');
  await inbound('g1', 'Alice', 'One');
  await inbound('g2', 'Alice', 'Two');
  await inbound('g1', 'Alice2', 'New');
  assert.deepEqual(await readdir(root), []);
  await store.flush();
  const raw = await readFile(file, 'utf8');
  assert.ok(!raw.includes('PRIVATE'));
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);
  const rows = await new DirectoryStore(file).snapshot();
  assert.equal(rows.length, 5);
  assert.equal(rows.find(r => r.kind === 'c2c')?.name, 'DM');
  assert.equal(rows.find(r => r.kind === 'group' && r.id === 'g1')?.name, 'Group A');
  const members = rows.filter(r => r.kind === 'member');
  assert.equal(members.find(r => r.groupId === 'g1')?.card, 'New');
  assert.equal(members.find(r => r.groupId === 'g1')?.name, 'Alice2');
  assert.equal(members.find(r => r.groupId === 'g2')?.card, 'Two');
  await inbound('g1', 'Alice2');
  assert.equal((await store.snapshot()).find(r => r.kind === 'member' && r.groupId === 'g1')?.card, undefined);
  await store.flush();

  // 冷启动写入与读盘并发，同键保留新值，不丢其它联系人。
  const reopened = new DirectoryStore(file);
  const reading = reopened.snapshot();
  reopened.record({ kind: 'c2c', id: 'same', name: 'Renamed', lastSeen: Date.now() });
  await reading;
  await Promise.all([reopened.flush(), reopened.flush()]);
  const merged = await new DirectoryStore(file).snapshot();
  assert.equal(merged.length, 5);
  assert.equal(merged.find(r => r.kind === 'c2c')?.name, 'Renamed');

  const first = directoryFor(a);
  const duplicate = await import('../src/features/directory-store.js?other');
  assert.equal(first, duplicate.directoryFor(a));
  first.record({ kind: 'c2c', id: 'peer', lastSeen: Date.now() });
  assert.deepEqual(await directoryFor({ ...a, appId: '1002' }).snapshot(), []);
  assert.deepEqual(await directoryFor({ ...a, accountId: 'other' }).snapshot(), []);
  await flushDirectories();
  assert.equal((await readdir(path.join(root, '.openclaw/qqbot/data/directory'))).length, 1);

  await writeFile(file, '{broken');
  const broken = new DirectoryStore(file);
  broken.record({ kind: 'group', id: 'pending', lastSeen: Date.now() });
  await broken.flush();
  assert.equal(await readFile(file, 'utf8'), '{broken');
  await writeFile(file, JSON.stringify([{ kind: 'c2c', id: 'expired', lastSeen: 1 }, null]));
  await broken.flush();
  assert.deepEqual((await broken.snapshot()).map(r => r.id), ['pending']);

  const many = new DirectoryStore(path.join(root, 'large.json'));
  for (let i = 0; i < 5001; i++) many.record({ kind: 'c2c', id: String(i), lastSeen: Date.now() });
  await many.flush();
  const limited = await many.snapshot();
  assert.equal(limited.length, 5000);
  assert.equal(limited[0].id, '1');
  console.log('directory-store passed');
} finally {
  if (home === undefined) delete process.env.HOME;
  else process.env.HOME = home;
  await rm(root, { recursive: true, force: true });
}
