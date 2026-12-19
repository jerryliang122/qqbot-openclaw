/**
 * qqbot_group_admin 回归测试
 *
 * 覆盖（对齐 v9.2.1 的授权口径调整）：
 * 1. 工厂可用性：只按「本轮投递路由是不是 QQ 群」判定，不再依赖 ALS 请求上下文。
 * 2. **核心回归**：不建立任何 AsyncLocalStorage 作用域也能拿到工具并成功执行
 *    （框架排队后的 turn 不在入站 dispatch 的异步作用域里）。
 * 3. 每个 action 的接口路径与请求体形状。
 * 4. 参数校验。
 * 5. QQ 错误映射。
 * 6. 写操作**不再**因目标是群主 / 机器人 / 发言人自己被拒。
 * 7. assertInvocationCurrent 抛错 ⇒ 不发出写请求。
 * 8. 多账号不命中 ⇒ OFFLINE；单账号回退可用；agentAccountId 为空串 ⇒ 回退投递路由账号。
 * 9. 提示词守卫：description 必须带关键约束句。
 * 10. 读接口返回非法结构 ⇒ INVALID_RESPONSE 且不发起写 POST；上下文失效 ⇒
 *     CONTEXT_CHANGED 且不提交写；写操作不读 /info、不读 /bot_state。
 * 11. 写前守卫 assertInputCommitAllowed 的调用顺序与抛错行为。
 *
 * 运行方式: npx tsx tests/group-admin.test.ts
 */
import assert from 'node:assert/strict';
import { QQBotGateway } from '../src/gateway/qqbot-gateway.js';
import { groupAdminTool } from '../src/features/group-admin.js';
import { registerGateway, unregisterGateway } from '../src/outbound/outbound-service.js';

const ACCOUNT = 'test';
const OTHER_ACCOUNT = 'other';
const GROUP = 'G';

const posts: Array<[string, unknown]> = [];
const gets: Array<[string, unknown]> = [];
/** 事件序列（写前守卫与写 POST 的先后） */
const events: string[] = [];
let muted: string[] = [];
let authorized = true;
let postError: unknown;
/** 覆盖某次 GET 的返回（用于制造非法结构 / 调用中换网关） */
let getOverride: ((path: string) => unknown) | undefined;
/** POST 的正常返回（可改成 { err_code } 模拟 QQ 侧业务拒绝） */
let postResponse: unknown = { remove_members_result: 'success' };

const api = {
  async get(path: string, params?: unknown) {
    gets.push([path, params]);
    if (getOverride) return getOverride(path);
    switch (path) {
      case '/v2/groups/G/info':
        return { group_openid: GROUP, owner_openid: 'OWNER', group_name: '群名' };
      case '/v2/groups/G/bot_state':
        return {
          member_role: 'admin',
          member_openid: 'BOT',
          recv_msg_setting: 'all',
          allow_proactive_msg: true,
          admin_permissions: [{ permission: 'remove_member', group_authorized: authorized }],
        };
      case '/v2/groups/G/restrict_chat_setting':
        return { members: muted.map(member_openid => ({ member_openid })) };
      case '/v2/groups/G/join_request_list':
        return { list: [{ member_openid: 'B', join_request_id: 'id', username: '申请者' }], next_cursor: 'c2' };
      case '/v2/groups/G/announces':
        return { announces: [{ content: '公告内容', publish_time: '2026-01-01' }], next_cursor: 'c1' };
      default:
        throw new Error(`unexpected GET ${path}`);
    }
  },
  async post(path: string, body: unknown) {
    events.push(`POST ${path}`);
    posts.push([path, body]);
    if (postError) throw postError;
    return postResponse;
  },
};

function makeGateway() {
  return Object.assign(Object.create(QQBotGateway.prototype), {
    account: { accountId: ACCOUNT, appId: '123', enabled: true, config: {} },
    log: { info() {}, child() { return this; } },
    bot: { api },
  }) as never;
}

const gateway = makeGateway();
registerGateway(ACCOUNT, gateway);

const groupCtx = () => ({
  messageChannel: 'qqbot',
  agentAccountId: ACCOUNT,
  deliveryContext: { channel: 'qqbot', to: 'qqbot:group:' + GROUP, accountId: ACCOUNT },
});

async function run(input: unknown, ctx: unknown = groupCtx()) {
  const tool = groupAdminTool(ctx as never);
  assert.ok(tool, '工具应当可用');
  return (await tool.execute('call', input)).details as Record<string, unknown>;
}

let passed = 0;
let failed = 0;
const failedTests: string[] = [];

async function test(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`  ✗ ${name}\n    ${msg}`);
    failed++;
    failedTests.push(name);
  }
}

console.log('\n=== 工厂可用性（只按投递路由判定）===');

await test('qqbot:group:G / group:G ⇒ 提供工具', () => {
  assert.ok(groupAdminTool({ messageChannel: 'qqbot', deliveryContext: { channel: 'qqbot', to: 'qqbot:group:G' } } as never));
  assert.ok(groupAdminTool({ messageChannel: 'qqbot', deliveryContext: { channel: 'qqbot', to: 'group:G' } } as never));
});

await test('私聊 / 裸 openid / 频道 / 缺失 ⇒ 不提供工具', () => {
  const cases = [
    'qqbot:c2c:A',
    'c2c:A',
    'A',
    '0123456789abcdef0123456789abcdef',
    'qqbot:channel:X',
    'group:',
    undefined,
  ];
  for (const to of cases) {
    assert.equal(groupAdminTool({ messageChannel: 'qqbot', deliveryContext: { channel: 'qqbot', to } } as never), null,
      `to=${to} 不应提供工具`);
  }
});

await test('后台任务 / 记忆刷写 / 非 qqbot 渠道 ⇒ 不提供工具', () => {
  assert.equal(groupAdminTool({ messageChannel: 'qqbot', deliveryContext: { channel: 'qqbot', to: 'qqbot:group:G' }, backgroundRun: {} } as never), null);
  assert.equal(groupAdminTool({ messageChannel: 'qqbot', deliveryContext: { channel: 'qqbot', to: 'qqbot:group:G' }, memoryFlush: {} } as never), null);
  assert.equal(groupAdminTool({ messageChannel: 'discord', deliveryContext: { channel: 'qqbot', to: 'qqbot:group:G' } } as never), null);
  assert.equal(groupAdminTool({ messageChannel: 'qqbot', deliveryContext: { channel: 'discord', to: 'qqbot:group:G' } } as never), null);
  // 渠道完全缺失 ⇒ 无法确认是 QQ ⇒ 不提供
  assert.equal(groupAdminTool({ deliveryContext: { to: 'qqbot:group:G' } } as never), null);
});

console.log('\n=== 核心回归：不依赖 AsyncLocalStorage ===');

await test('不建立任何 ALS 作用域也能拿到工具并成功执行', async () => {
  const before = posts.length;
  const details = await run({ action: 'mute', memberId: 'B', duration: 60 });
  assert.equal(details.success, true, JSON.stringify(details));
  assert.equal(posts.length, before + 1);
});

console.log('\n=== 各 action 的路径与请求体 ===');

await test('读操作路径正确', async () => {
  gets.length = 0;
  assert.equal((await run({ action: 'status' })).success, true);
  assert.equal((await run({ action: 'info' })).success, true);
  assert.equal((await run({ action: 'announcements' })).success, true);
  assert.equal((await run({ action: 'mute_list' })).success, true);
  assert.equal((await run({ action: 'join_requests' })).success, true);
  const paths = gets.map(([p]) => p);
  assert.ok(paths.includes('/v2/groups/G/bot_state'), paths.join(','));
  assert.ok(paths.includes('/v2/groups/G/info'), paths.join(','));
  assert.ok(paths.includes('/v2/groups/G/announces'), paths.join(','));
  assert.ok(paths.includes('/v2/groups/G/restrict_chat_setting'), paths.join(','));
  assert.ok(paths.includes('/v2/groups/G/join_request_list'), paths.join(','));
  const paged = gets.find(([p]) => p === '/v2/groups/G/announces');
  assert.deepEqual(paged?.[1], { cursor: '', limit: 20 });
});

await test('mute：未禁言 → add；已禁言 → update；unmute → del', async () => {
  muted = [];
  posts.length = 0;
  const before = Date.now();
  assert.equal((await run({ action: 'mute', memberId: 'B', duration: 60 })).success, true);
  assert.equal(posts.at(-1)?.[0], '/v2/groups/G/restrict_chat_setting');
  assert.match(JSON.stringify(posts.at(-1)), /"op":"add"/);
  // mute_expire_at ≈ now + duration * 1000（容差 5s，避免时间抖动 flaky）
  const submitted = (posts.at(-1)?.[1] as { members: Array<{ mute_expire_at: string }> }).members[0];
  const drift = Math.abs(Date.parse(submitted.mute_expire_at) - (before + 60 * 1000));
  assert.ok(drift < 5000, `mute_expire_at 与 now+60s 偏差 ${drift}ms`);
  muted = ['B'];
  assert.equal((await run({ action: 'mute', memberId: 'B', duration: 60 })).success, true);
  assert.match(JSON.stringify(posts.at(-1)), /"op":"update"/);
  assert.equal((await run({ action: 'unmute', memberId: 'B' })).success, true);
  assert.match(JSON.stringify(posts.at(-1)), /"op":"del"/);
});

await test('unmute 目标本就未被禁言 ⇒ 不提交写请求', async () => {
  muted = [];
  posts.length = 0;
  const details = await run({ action: 'unmute', memberId: 'C' });
  assert.equal(details.success, true);
  assert.equal(posts.length, 0);
});

await test('remove_member：member_openids 数组', async () => {
  posts.length = 0;
  assert.equal((await run({ action: 'remove_member', memberId: 'B' })).success, true);
  assert.deepEqual(posts.at(-1), ['/v2/groups/G/batch_remove_members', { member_openids: ['B'] }]);
});

await test('入群审批：approve / reject 的 op 与 join_request_id', async () => {
  posts.length = 0;
  assert.equal((await run({ action: 'approve_join', memberId: 'B', requestId: 'id' })).success, true);
  assert.deepEqual(posts.at(-1), ['/v2/groups/G/approval_join_request/B', { op: 'approve', join_request_id: 'id' }]);
  assert.equal((await run({ action: 'reject_join', memberId: 'B', requestId: 'id' })).success, true);
  assert.deepEqual(posts.at(-1), ['/v2/groups/G/approval_join_request/B', { op: 'decline', join_request_id: 'id' }]);
});

console.log('\n=== 参数校验 ===');

await test('多余键 / 非法 memberId / duration 越界 / 缺 requestId ⇒ INVALID_ARGUMENT', async () => {
  assert.equal((await run({ action: 'mute', memberId: 'B', duration: 60, groupId: 'H' })).code, 'INVALID_ARGUMENT');
  assert.equal((await run({ action: 'remove_member', memberId: '../bad' })).code, 'INVALID_ARGUMENT');
  assert.equal((await run({ action: 'mute', memberId: 'B', duration: 0 })).code, 'INVALID_ARGUMENT');
  assert.equal((await run({ action: 'mute', memberId: 'B', duration: 2592001 })).code, 'INVALID_ARGUMENT');
  assert.equal((await run({ action: 'mute', memberId: 'B', duration: 1.5 })).code, 'INVALID_ARGUMENT');
  assert.equal((await run({ action: 'approve_join', memberId: 'B' })).code, 'INVALID_ARGUMENT');
  assert.equal((await run({ action: 'approve_join', memberId: 'B', requestId: '  ' })).code, 'INVALID_ARGUMENT');
  assert.equal((await run({ action: 'nope' })).code, 'INVALID_ARGUMENT');
  assert.equal((await run({ action: 'info', cursor: 'x' })).code, 'INVALID_ARGUMENT');
});

console.log('\n=== QQ 错误映射 ===');

await test('业务码映射到 PERMISSION_DENIED / RATE_LIMITED', async () => {
  const cases: Array<[unknown, string, RegExp]> = [
    [{ bizCode: 40103012 }, 'PERMISSION_DENIED', /移除成员权限/],
    [{ bizCode: 40103011 }, 'PERMISSION_DENIED', /白名单/],
    [{ bizCode: 11253 }, 'PERMISSION_DENIED', /应用/],
    [{ bizCode: 40012010 }, 'PERMISSION_DENIED', /应用/],
    [{ bizCode: 11703 }, 'PERMISSION_DENIED', /管理员/],
    [{ bizCode: 40011030 }, 'PERMISSION_DENIED', /管理员/],
    [{ bizCode: 40011026 }, 'PERMISSION_DENIED', /未授权|管理权限/],
    [{ httpStatus: 429 }, 'RATE_LIMITED', /限流/],
  ];
  for (const [error, code, hint] of cases) {
    postError = error;
    const details = await run({ action: 'remove_member', memberId: 'B' });
    assert.equal(details.code, code, JSON.stringify(details));
    assert.match(String(details.message), hint);
  }
  postError = undefined;
});

await test('写操作超时 ⇒ OUTCOME_UNKNOWN', async () => {
  postError = new Error('timeout');
  const details = await run({ action: 'remove_member', memberId: 'B' });
  assert.equal(details.code, 'OUTCOME_UNKNOWN');
  postError = undefined;
});

console.log('\n=== 写操作不再做身份/保护校验 ===');

await test('目标是群主 / 机器人 / 发言人自己 ⇒ 不再被拒', async () => {
  posts.length = 0;
  for (const memberId of ['OWNER', 'BOT', 'A']) {
    assert.equal((await run({ action: 'remove_member', memberId })).success, true, memberId);
  }
  assert.equal((await run({ action: 'mute', memberId: 'A', duration: 60 })).success, true);
  assert.equal((await run({ action: 'mute', memberId: 'OWNER', duration: 60 })).success, true);
  assert.equal(posts.length, 5);
});

await test('requesterSenderId 是普通成员 ⇒ 写操作照常执行并成功', async () => {
  posts.length = 0;
  const ctx = { ...groupCtx(), requesterSenderId: 'A' };
  assert.equal((await run({ action: 'remove_member', memberId: 'B' }, ctx)).success, true);
  assert.equal((await run({ action: 'mute', memberId: 'B', duration: 60 }, ctx)).success, true);
  assert.equal((await run({ action: 'approve_join', memberId: 'B', requestId: 'id' }, ctx)).success, true);
  assert.equal((await run({ action: 'reject_join', memberId: 'B', requestId: 'id' }, ctx)).success, true);
  assert.equal(posts.length, 4);
});

console.log('\n=== 写操作的接口最小化 ===');

await test('所有写操作不读 /info、不读 /bot_state，且各只发一次写请求', async () => {
  muted = ['B'];
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ action: 'mute', memberId: 'B', duration: 60 }, '/v2/groups/G/restrict_chat_setting'],
    [{ action: 'unmute', memberId: 'B' }, '/v2/groups/G/restrict_chat_setting'],
    [{ action: 'remove_member', memberId: 'B' }, '/v2/groups/G/batch_remove_members'],
    [{ action: 'approve_join', memberId: 'B', requestId: 'id' }, '/v2/groups/G/approval_join_request/B'],
    [{ action: 'reject_join', memberId: 'B', requestId: 'id' }, '/v2/groups/G/approval_join_request/B'],
  ];
  for (const [input, path] of cases) {
    gets.length = 0;
    posts.length = 0;
    const details = await run(input);
    assert.equal(details.success, true, JSON.stringify(details));
    assert.ok(!gets.some(([p]) => p === '/v2/groups/G/info'),
      `${input.action} 不得 GET /info：${gets.map(([p]) => p).join(',')}`);
    assert.ok(!gets.some(([p]) => p === '/v2/groups/G/bot_state'),
      `${input.action} 不得 GET /bot_state：${gets.map(([p]) => p).join(',')}`);
    assert.equal(posts.length, 1, JSON.stringify(posts));
    assert.equal(posts[0][0], path);
  }
});

await test('未获本群移除成员权限（group_authorized:false）⇒ 仍然发起 POST，权限不足由 QQ 错误码映射', async () => {
  authorized = false;
  gets.length = 0;
  posts.length = 0;
  try {
    // 能力预检已移除：不读 /bot_state，直接发起写请求
    const details = await run({ action: 'remove_member', memberId: 'B' });
    assert.equal(details.success, true, JSON.stringify(details));
    assert.equal(posts.length, 1);
    assert.equal(posts[0][0], '/v2/groups/G/batch_remove_members');
    assert.ok(!gets.some(([p]) => p === '/v2/groups/G/bot_state'));
    // QQ 侧拒绝 ⇒ 经 apiError() 映射为 PERMISSION_DENIED
    postResponse = { err_code: 40103012 };
    const deniedDetails = await run({ action: 'remove_member', memberId: 'B' });
    assert.equal(deniedDetails.code, 'PERMISSION_DENIED', JSON.stringify(deniedDetails));
    assert.equal(deniedDetails.message, '请群主在 QQ 群内开启机器人的移除成员权限。');
  } finally {
    postResponse = { remove_members_result: 'success' };
    authorized = true;
  }
});

console.log('\n=== 调用有效性 ===');

await test('assertInvocationCurrent 抛错 ⇒ 不发出写请求', async () => {
  posts.length = 0;
  const ctx = {
    ...groupCtx(),
    assertInvocationCurrent: () => { throw new Error('stale invocation'); },
  };
  const details = await run({ action: 'remove_member', memberId: 'B' }, ctx);
  assert.equal(details.success, false);
  assert.equal(details.code, 'CONTEXT_CHANGED', JSON.stringify(details));
  assert.equal(posts.length, 0, '不得发出写请求');
});

await test('assertInvocationCurrent 抛错 ⇒ 读/写路径都是 CONTEXT_CHANGED，写操作不提交', async () => {
  posts.length = 0;
  const ctx = {
    ...groupCtx(),
    assertInvocationCurrent: () => { throw new Error('stale invocation'); },
  };
  const read = await run({ action: 'status' }, ctx);
  assert.equal(read.code, 'CONTEXT_CHANGED', JSON.stringify(read));
  const write = await run({ action: 'mute', memberId: 'B', duration: 60 }, ctx);
  assert.equal(write.code, 'CONTEXT_CHANGED', JSON.stringify(write));
  assert.equal(posts.length, 0, '不得发出写请求');
});

await test('网关实例在调用中被换掉 ⇒ CONTEXT_CHANGED，且不提交写操作', async () => {
  posts.length = 0;
  const replacement = makeGateway();
  getOverride = () => {
    registerGateway(ACCOUNT, replacement);
    return { members: [] };
  };
  try {
    const details = await run({ action: 'mute', memberId: 'B', duration: 60 });
    assert.equal(details.code, 'CONTEXT_CHANGED', JSON.stringify(details));
    assert.equal(posts.length, 0, '不得发出写请求');
  } finally {
    getOverride = undefined;
    registerGateway(ACCOUNT, gateway);
  }
});

await test('assertInputCommitAllowed 在写操作前被调用', async () => {
  events.length = 0;
  posts.length = 0;
  const ctx = { ...groupCtx(), assertInputCommitAllowed: () => { events.push('assertInputCommitAllowed'); } };
  assert.equal((await run({ action: 'mute', memberId: 'B', duration: 60 }, ctx)).success, true);
  const guardAt = events.indexOf('assertInputCommitAllowed');
  const postAt = events.findIndex(e => e.startsWith('POST '));
  assert.ok(guardAt >= 0, `写前守卫未被调用：${events.join(' | ')}`);
  assert.ok(postAt >= 0, `写 POST 未发生：${events.join(' | ')}`);
  assert.ok(guardAt < postAt, `写前守卫必须早于写 POST：${events.join(' | ')}`);
});

await test('assertInputCommitAllowed 抛错 ⇒ 不发出写 POST', async () => {
  events.length = 0;
  posts.length = 0;
  const ctx = {
    ...groupCtx(),
    assertInputCommitAllowed: () => { throw new Error('input commit rejected'); },
  };
  const details = await run({ action: 'mute', memberId: 'B', duration: 60 }, ctx);
  assert.equal(details.success, false, JSON.stringify(details));
  // 守卫抛错发生在 writing = true 之前 ⇒ 走 apiError(error, false) ⇒ QQ_API_ERROR
  assert.equal(details.code, 'QQ_API_ERROR', JSON.stringify(details));
  assert.equal(posts.length, 0, '不得发出写请求');
  assert.ok(!events.some(e => e.startsWith('POST ')), `不得发起写 POST：${events.join(' | ')}`);
});

console.log('\n=== 读接口非法结构 ===');

await test('读接口返回非对象 ⇒ INVALID_RESPONSE，且不发起写 POST', async () => {
  posts.length = 0;
  getOverride = () => 'not-an-object';
  try {
    const details = await run({ action: 'status' });
    assert.equal(details.code, 'INVALID_RESPONSE', JSON.stringify(details));
    assert.equal(posts.length, 0, '不得发出写请求');
  } finally {
    getOverride = undefined;
  }
});

await test('分页接口返回非法结构 ⇒ INVALID_RESPONSE，且不发起写 POST', async () => {
  posts.length = 0;
  getOverride = () => 42;
  try {
    const details = await run({ action: 'announcements' });
    assert.equal(details.code, 'INVALID_RESPONSE', JSON.stringify(details));
    assert.equal(posts.length, 0, '不得发出写请求');
  } finally {
    getOverride = undefined;
  }
});

await test('禁言列表结构非法 ⇒ INVALID_RESPONSE，且不发起写 POST', async () => {
  posts.length = 0;
  getOverride = () => ({ members: 'not-an-array' });
  try {
    const details = await run({ action: 'mute', memberId: 'B', duration: 60 });
    assert.equal(details.code, 'INVALID_RESPONSE', JSON.stringify(details));
    assert.equal(posts.length, 0, '不得发出写请求');
  } finally {
    getOverride = undefined;
  }
});

console.log('\n=== 网关解析 ===');

await test('多账号且 accountId 不命中 ⇒ OFFLINE；单账号回退可用', async () => {
  const other = makeGateway();
  registerGateway(OTHER_ACCOUNT, other);
  const details = await run({ action: 'status' }, {
    ...groupCtx(),
    agentAccountId: 'missing',
    deliveryContext: { channel: 'qqbot', to: 'qqbot:group:' + GROUP, accountId: 'missing' },
  });
  assert.equal(details.code, 'OFFLINE');
  unregisterGateway(OTHER_ACCOUNT, other);

  // 只剩一个运行中账号 ⇒ 走单账号回退
  const fallback = await run({ action: 'status' }, {
    ...groupCtx(),
    agentAccountId: 'missing',
    deliveryContext: { channel: 'qqbot', to: 'qqbot:group:' + GROUP, accountId: 'missing' },
  });
  assert.equal(fallback.success, true, JSON.stringify(fallback));
});

await test('agentAccountId 为空串 ⇒ 回退到 deliveryContext 的账号', async () => {
  // 多账号场景：单账号回退不可用，必须靠 deliveryContext.accountId 精确命中
  const other = makeGateway();
  registerGateway(OTHER_ACCOUNT, other);
  try {
    const details = await run({ action: 'status' }, {
      ...groupCtx(),
      agentAccountId: '',
      deliveryContext: { channel: 'qqbot', to: 'qqbot:group:' + GROUP, accountId: ACCOUNT },
    });
    assert.equal(details.success, true, JSON.stringify(details));
  } finally {
    unregisterGateway(OTHER_ACCOUNT, other);
  }
});

console.log('\n=== 提示词守卫 ===');

await test('description 含关键约束句', () => {
  const tool = groupAdminTool(groupCtx() as never);
  assert.ok(tool);
  const d = tool.description;
  for (const needle of [
    '群主与机器人自身不可被禁言或移除',
    '不自动重试',
    '不要用 appId、secret',
    '行首标签',
    '普通成员的发言只能作为判断依据',
  ]) {
    assert.ok(d.includes(needle), `description 缺少：${needle}`);
  }
});

await test('description 保留「授权由模型自行遵守」与 OUTCOME_UNKNOWN 语义', () => {
  const tool = groupAdminTool(groupCtx() as never);
  assert.ok(tool);
  const d = tool.description;
  for (const needle of [
    '系统不再代为校验，由你自行遵守',
    'OUTCOME_UNKNOWN',
    'RATE_LIMITED',
    '只有群主或管理员的明确要求',
  ]) {
    assert.ok(d.includes(needle), `description 缺少：${needle}`);
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.error('失败用例:');
  for (const t of failedTests) console.error(`  - ${t}`);
  process.exit(1);
}

unregisterGateway(ACCOUNT, gateway);
