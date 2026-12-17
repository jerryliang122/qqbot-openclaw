import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { directoryFor, flushDirectories } from '../src/features/directory-store.js';
import { qqbotResolverAdapter, resolveMessageTarget } from '../src/resolver-adapter.js';

const home = process.env.HOME;
const root = await mkdtemp(path.join(tmpdir(), 'qq-resolve-'));
process.env.HOME = root;
const account = { accountId: 'default', appId: '12345' };
const config = {
  appId: account.appId, clientSecret: 'fixture', groups: { g2: { name: 'Manual' } },
  accounts: { second: { appId: '67890' }, disabled: { appId: '12345', enabled: false } },
};
const cfg = { channels: { qqbot: config } };
function resolve(inputs: string[], kind: 'user' | 'group' = 'group', accountId = 'default') {
  return qqbotResolverAdapter.resolveTargets({ cfg, accountId, inputs, kind, runtime: {} as never });
}
function message(input: string, preferredKind?: 'user' | 'group', overrides = {}) {
  return resolveMessageTarget({ cfg: { channels: { qqbot: { ...config, ...overrides } } },
    accountId: 'default', input, normalized: input, preferredKind });
}

try {
  const store = directoryFor(account);
  const lastSeen = Date.now();
  for (const [id, name] of [['g1', '研发群'], ['g2', 'Old'], ['g3', 'Twin'], ['g4', 'Twin'],
    ['g5', 'Shared'], ['g6', 'Short...'], ['g7', 'qqbot:member:g1:m1']]) {
    store.record({ kind: 'group', id, name, lastSeen });
  }
  for (const [id, name] of [['p1', 'Alice'], ['p2', 'Shared'], ['p3', 'Bob'], ['p4', 'BOB']]) {
    store.record({ kind: 'c2c', id, name, lastSeen });
  }
  store.record({ kind: 'member', groupId: 'g1', id: 'm1', name: 'OnlyMember', card: 'Card', lastSeen });
  const inputs = ['研发群', '研发', 'Manual', 'Old', 'Twin', 'Shared', '#Shared', '研发群', 'qqbot:group:unknown'];
  const entries = await resolve(inputs);
  assert.deepEqual(entries.map(r => r.input), inputs);
  assert.deepEqual(entries.map(r => r.id), ['qqbot:group:g1', undefined, 'qqbot:group:g2', undefined,
    undefined, undefined, 'qqbot:group:g5', 'qqbot:group:g1', 'qqbot:group:unknown']);
  assert.match(entries[4].note!, /同名/);
  assert.match(entries[5].note!, /类型/);
  assert.deepEqual((await resolve(['Alice', '@Shared', 'Bob', 'OnlyMember', 'Card', '#Shared'], 'user'))
    .map(r => r.id), ['qqbot:c2c:p1', 'qqbot:c2c:p2', undefined, undefined, undefined, undefined]);
  for (const id of ['second', 'disabled', 'missing']) {
    assert.equal((await resolve(['研发群'], 'group', id))[0].resolved, false);
  }
  assert.equal((await message('研发群'))?.to, 'qqbot:group:g1');
  assert.equal((await message(' alice '))?.to, 'qqbot:c2c:p1');
  assert.equal((await message('@Shared'))?.to, 'qqbot:c2c:p2');
  assert.equal((await message('#Shared'))?.to, 'qqbot:group:g5');
  for (const input of ['研发', 'ali', 'Shared', 'Twin', 'Bob', 'OnlyMember', 'Card', 'Short...',
    'qqbot:member:g1:m1', 'qqbot:app:12345', 'qqbot:group:g1', 'Old', '', ' ']) {
    assert.equal(await message(input), null, input);
  }
  assert.equal(await message('Alice', 'group'), null);
  assert.equal(await message('Alice', undefined, { allowFrom: ['p2'] }), null);
  assert.equal(await message('研发群', undefined, { groupPolicy: 'disabled' }), null);
  store.record({ kind: 'group', id: 'g1', name: 'Renamed', lastSeen: Date.now() });
  assert.equal(await message('研发群'), null);
  assert.equal((await message('Renamed'))?.to, 'qqbot:group:g1');
  console.log('resolver-adapter passed');
} finally {
  await flushDirectories();
  if (home === undefined) delete process.env.HOME;
  else process.env.HOME = home;
  await rm(root, { recursive: true, force: true });
}
