import assert from 'node:assert/strict';
import { cachedGroupName, refreshGroupName, groupNameLookup } from '../src/features/group-name-cache.js';
import { buildCtxPayload } from '../src/dispatch/ctx-builder.js';

const account = { accountId: 'test', appId: '123' };
const group = 'group_1';
let calls = 0;
let now = 1000;
const originalNow = Date.now;
Date.now = () => now;
try {
  const get = async (path: string) => {
    calls++;
    assert.equal(path, '/v2/groups/group_1/info');
    return { group_name: ' 测试群 ' };
  };
  const pending = refreshGroupName(account, group, get);
  assert.equal(cachedGroupName(account, group), undefined);
  await Promise.all([pending, refreshGroupName(account, group, get)]);
  assert.equal(calls, 1);
  assert.equal(cachedGroupName(account, group), '测试群');
  assert.equal(cachedGroupName({ ...account, appId: 'other' }, group), undefined);
  assert.equal(cachedGroupName({ ...account, accountId: 'other' }, group), undefined);
  assert.equal(cachedGroupName(account, 'other'), undefined);
  now += 86_399_999;
  await refreshGroupName(account, group, get);
  await refreshGroupName(account, '../bad', get);
  assert.equal(calls, 1);
  now++;
  await refreshGroupName(account, group, async () => { calls++; throw new Error('timeout'); });
  assert.equal(cachedGroupName(account, group), '测试群');
  now += 59_999;
  await refreshGroupName(account, group, get);
  assert.equal(calls, 2);
  now++;
  await refreshGroupName(account, group, async () => ({ group_name: 'bad\nname' }));
  now += 119_999;
  await refreshGroupName(account, group, get);
  assert.equal(calls, 2);
  assert.equal(cachedGroupName(account, group), '测试群');
  now++;
  await refreshGroupName(account, group, async () => ({ group_name: '新群名' }));
  assert.equal(cachedGroupName(account, group), '新群名');
} finally {
  Date.now = originalNow;
}

function build(groupName?: string, chatScope = 'group') {
  return buildCtxPayload({
    groupName,
    assembled: { rawBody: 'test', systemPrompt: 'private' },
    envelope: { chatScope, groupId: group, targetId: 'qqbot:group:group_1', systemPrompt: 'private' },
    route: {}, msg: {}, ctx: { state: {} },
    adapters: { buildInboundContext: (input: unknown) => input },
  } as never);
}
assert.equal(build().conversation.label, group);
const named = build(cachedGroupName(account, group));
assert.equal(named.conversation.label, '新群名');
assert.equal(named.conversation.id, group);
assert.equal(named.reply.to, 'qqbot:group:group_1');
assert.equal(build('新群名', 'direct').conversation.label, 'private');
assert.equal(named.supplemental.groupSystemPrompt, 'private');

let lookups = 0;
let forwarded = 0;
const lookup = groupNameLookup(account, async () => {
  lookups++;
  return { group_name: '自动群名' };
});
async function run(kind: string, name?: string) {
  await lookup({
    message: { kind, groupOpenid: 'another' },
    state: { policy: { group: { name } } },
  } as never, async () => { forwarded++; });
}
await run('c2c');
await run('group', '手动群名');
assert.equal(lookups, 0);
await run('group');
assert.equal(lookups, 1);
assert.equal(forwarded, 3);
assert.equal(cachedGroupName(account, 'another'), '自动群名');
console.log('group-name-cache passed');
