/**
 * 群聊持久化入站 · 批次分界与经授权中断取消（issue #263 任务 C）
 *
 * 行为断言（不依赖静态源码匹配）：
 * 1. **命令即批次分界**：组批扫描遇到旁路行（命令 / 控制命令 / keyed 答案 /
 *    独立语音）停止收集——命令之后的普通消息不并入命令之前的批次；
 * 2. **经授权中断的入队期取消**：甲 A、乙 B、甲中断、甲 C ⇒ 未提交时只取消
 *    A；B 与 C 各保留一次；未授权 / fail-closed ⇒ 全部保留；
 * 3. **混合批次重组**：已领取未提交的行经台账二次过滤后不派发（自己的
 *    claim token 结算），其他成员消息完整保留；
 * 4. **并发与故障注入**：并发领取（delete 失败 ⇒ 保留）、重复事件（幂等）、
 *    主行被取消（崩溃恢复重派形态）⇒ 存活成员释放重排、旧版本载荷兼容、
 *    降级路径（持久化不可用 ⇒ 直发，无插件取消、不抛错）。
 *
 * 运行方式: npx tsx tests/group-abort-cancel.test.ts
 */
import assert from 'node:assert/strict';
import type { PluginRuntime } from 'openclaw/plugin-sdk';
import type { ChannelIngressQueue, ChannelIngressQueueRecord } from 'openclaw/plugin-sdk/channel-outbound';
import {
  batchFingerprint,
  dispatchClaimedGroupEvent,
  resetIngressEffectGuardsForTest,
  type BatchMember,
} from '../src/features/ingress-batcher.js';
import {
  GROUP_ABORT_CANCEL_CAPABILITY,
  isWithinAbortCancelScope,
  resetGroupAbortCancelStateForTest,
  runGroupAbortCancellation,
} from '../src/features/group-abort-cancel.js';
import {
  buildIngressQueueId,
  enqueueDurableGroupInbound,
  resetIngressStateForTest,
} from '../src/features/ingress-queue.js';
import { INGRESS_PAYLOAD_VERSION, type QQBotIngressPayload } from '../src/features/ingress-payload.js';
import { _resetAdaptersCache } from '../src/adapter/resolve.js';
import type { MiddlewareContext, QQBotInboundMessage } from '@tencent-connect/qqbot-nodejs';

let passed = 0;
let failed = 0;
const failedTests: string[] = [];

function group(title: string) {
  console.log(`\n=== ${title} ===`);
}

async function test(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.log(`  ✗ ${name}\n    ${msg}`);
    failed++;
    failedTests.push(name);
  }
}

// ── 假队列（ChannelIngressQueue 内存实现，按 core 语义：delete(id) 仅
//    pending 可删；delete(claim) 需 token 匹配）─────────────────────────

interface FakeRow {
  id: string;
  payload: QQBotIngressPayload;
  receivedAt: number;
  laneKey: string;
  status: 'pending' | 'claimed' | 'completed';
  claim?: { token: string; ownerId: string; claimedAt: number };
}

function makeFakeQueue() {
  const rows = new Map<string, FakeRow>();
  const claimCalls: string[] = [];
  const deleteCalls: string[] = [];
  let tokenSeq = 0;
  const snapshot = (r: FakeRow) => ({ ...r, claim: r.claim ? { ...r.claim } : undefined });
  const queue = {
    async enqueue(id: string, payload: QQBotIngressPayload, options?: { receivedAt?: number; laneKey?: string }) {
      if (rows.has(id)) return { kind: 'pending', duplicate: true, record: snapshot(rows.get(id)!) };
      const row: FakeRow = {
        id,
        payload,
        receivedAt: options?.receivedAt ?? payload.receivedAtMs,
        laneKey: options?.laneKey ?? '',
        status: 'pending',
      };
      rows.set(id, row);
      return { kind: 'accepted', duplicate: false, record: snapshot(row) };
    },
    async claim(id: string, options?: { ownerId?: string }) {
      claimCalls.push(id);
      const row = rows.get(id);
      if (!row || row.status !== 'pending') return null;
      row.status = 'claimed';
      row.claim = {
        token: `tok-${++tokenSeq}`,
        ownerId: options?.ownerId ?? 'owner-test',
        claimedAt: Date.now(),
      };
      return snapshot(row);
    },
    async delete(idOrClaim: string | { id: string; claim?: { token: string } }) {
      const id = typeof idOrClaim === 'string' ? idOrClaim : idOrClaim.id;
      deleteCalls.push(id);
      const row = rows.get(id);
      if (!row) return false;
      if (typeof idOrClaim !== 'string' && idOrClaim.claim) {
        if (row.status !== 'claimed' || row.claim?.token !== idOrClaim.claim.token) return false;
      } else if (row.status !== 'pending') {
        return false;
      }
      rows.delete(id);
      return true;
    },
    async complete(idOrClaim: string | { id: string; claim?: { token: string } }) {
      const id = typeof idOrClaim === 'string' ? idOrClaim : idOrClaim.id;
      const row = rows.get(id);
      if (!row || row.status !== 'claimed') return false;
      row.status = 'completed';
      return true;
    },
    async release(idOrClaim: string | { id: string; claim?: { token: string } }) {
      const id = typeof idOrClaim === 'string' ? idOrClaim : idOrClaim.id;
      const row = rows.get(id);
      if (!row || row.status !== 'claimed') return false;
      row.status = 'pending';
      row.claim = undefined;
      return true;
    },
    async listPending(): Promise<Array<ChannelIngressQueueRecord<QQBotIngressPayload>>> {
      return [...rows.values()].filter((r) => r.status === 'pending').map(snapshot);
    },
    async listClaims() {
      return [...rows.values()].filter((r) => r.status === 'claimed').map(snapshot);
    },
    async listUnsettled() {
      return {
        pending: [...rows.values()].filter((r) => r.status === 'pending').map(snapshot),
        claims: [...rows.values()].filter((r) => r.status === 'claimed').map(snapshot),
      };
    },
  };
  return { queue: queue as unknown as ChannelIngressQueue<QQBotIngressPayload>, rows, claimCalls, deleteCalls };
}

type FakeQueue = ReturnType<typeof makeFakeQueue>;

/** 假 drain（getIngressAccount 的 drain 循环用到面） */
function makeFakeDrain() {
  const active = new Set<string>();
  return {
    drain: {
      recoverStaleClaims: async () => 0,
      drainOnce: async () => ({ started: 0 }),
      activeLaneKeys: () => active as ReadonlySet<string>,
      waitForIdle: async () => {},
      dispose: () => {},
    },
  };
}

function makeLog() {
  const warns: string[] = [];
  const infos: string[] = [];
  const errors: string[] = [];
  const debugs: string[] = [];
  const log = {
    info: (m: string) => { infos.push(m); },
    warn: (m: string) => { warns.push(m); },
    error: (m: string) => { errors.push(m); },
    debug: (m: string) => { debugs.push(m); },
    child: () => log,
  };
  return { log, warns, infos, errors, debugs };
}

const ACCOUNT = 'acc-abort-test';
const GROUP = 'group-abort-test';
const OWNER_A = 'member-A-openid'; // 甲
const MEMBER_B = 'member-B-openid'; // 乙

/** 最小 ResolvedQQBotAccount（coalesce 默认 strategy='plugin'） */
function makeAccount(accountId = ACCOUNT): never {
  return { accountId, enabled: true, appId: 'x', clientSecret: '', secretSource: 'config', markdownSupport: true, userAgentSuffix: '', config: {} } as never;
}

function makeCtx(receivedAt: number, content: string): MiddlewareContext {
  return {
    receivedAt,
    state: {
      mention: { wasMentioned: false, implicit: false },
      nameMentioned: false,
      channelAdmission: { admitted: true, reason: 'allowlist-match' },
    },
    message: { content },
  } as unknown as MiddlewareContext;
}

function makeMsg(messageId: string, senderId: string, content: string): QQBotInboundMessage {
  return {
    kind: 'group',
    messageId,
    content,
    senderId,
    senderName: senderId,
    attachments: [],
    mentions: [],
    timestamp: '2026-12-21T00:00:00+08:00',
    rawEventType: 'GROUP_MESSAGE_CREATE',
    replyTarget: { scope: 'group', targetId: GROUP },
  } as unknown as QQBotInboundMessage;
}

/** owner 配置（甲在 commands.ownerAllowFrom ⇒ 甲的中断已授权） */
const OWNER_CFG = { commands: { ownerAllowFrom: [OWNER_A] } };

/** 入队一条群消息（走真实 enqueueDurableGroupInbound：含入队期取消钩子） */
async function enqueue(runtime: PluginRuntime, params: {
  messageId: string;
  senderId: string;
  content: string;
  receivedAt: number;
  log?: ReturnType<typeof makeLog>['log'];
}): Promise<'handled' | 'not_applicable'> {
  return enqueueDurableGroupInbound({
    ctx: makeCtx(params.receivedAt, params.content),
    msg: makeMsg(params.messageId, params.senderId, params.content),
    account: makeAccount(),
    runtime,
    log: params.log as never,
  });
}

/** 可用队列能力的假 runtime（含 config.current） */
function makeQueueRuntime(cfg: Record<string, unknown>, q: FakeQueue): PluginRuntime {
  const fakeDrain = makeFakeDrain();
  return {
    version: '2026.12.10',
    state: {
      openChannelIngressQueue: () => q.queue,
      openChannelIngressDrain: () => fakeDrain.drain,
    },
    config: { current: () => cfg },
  } as unknown as PluginRuntime;
}

/** 裸 runtime（无队列能力 ⇒ 降级直发） */
function makeBareRuntime(cfg: Record<string, unknown> = {}): PluginRuntime {
  return { version: '2026.12.10', config: { current: () => cfg } } as unknown as PluginRuntime;
}

// ── 载荷构造（组批器直调用） ─────────────────────────────────────────

let payloadSeq = 0;
function makePayload(overrides: Partial<QQBotIngressPayload> = {}): QQBotIngressPayload {
  payloadSeq += 1;
  return {
    v: INGRESS_PAYLOAD_VERSION,
    accountId: ACCOUNT,
    groupOpenid: GROUP,
    messageId: `m-${payloadSeq}`,
    senderId: OWNER_A,
    rawEventType: 'GROUP_MESSAGE_CREATE',
    content: 'x',
    rawContent: 'x',
    platformTimestamp: '2026-12-21T00:00:00+08:00',
    receivedAtMs: 1000 + payloadSeq,
    mention: { wasMentioned: false, implicit: false },
    nameMentioned: false,
    ...overrides,
  };
}

function memberOf(payload: QQBotIngressPayload, claim: null): BatchMember {
  return { payload, claim };
}

async function beforeEachTest(): Promise<void> {
  resetIngressStateForTest();
  resetGroupAbortCancelStateForTest();
  resetIngressEffectGuardsForTest();
  _resetAdaptersCache();
}

// ── 1. 取消范围判定（纯函数） ────────────────────────────────────────

group('1. isWithinAbortCancelScope：范围严格限定');

await test('同账号+同群+同发送者+早于中断+普通消息 ⇒ 在范围内', () => {
  assert.equal(
    isWithinAbortCancelScope(makePayload({ senderId: OWNER_A, receivedAtMs: 999 }), {
      accountId: ACCOUNT, groupId: GROUP, senderId: OWNER_A, receivedAtMs: 1000,
    }),
    true,
  );
});

await test('范围外：其他发送者 / 中断之后到达 / 同毫秒 / 其他群 / 其他账号', () => {
  const scope = { accountId: ACCOUNT, groupId: GROUP, senderId: OWNER_A, receivedAtMs: 1000 };
  assert.equal(isWithinAbortCancelScope(makePayload({ senderId: MEMBER_B, receivedAtMs: 999 }), scope), false, '其他发送者');
  assert.equal(isWithinAbortCancelScope(makePayload({ receivedAtMs: 1000 }), scope), false, '同毫秒（序不可分辨 ⇒ 保守保留）');
  assert.equal(isWithinAbortCancelScope(makePayload({ receivedAtMs: 1001 }), scope), false, '中断之后到达');
  assert.equal(isWithinAbortCancelScope(makePayload({ groupOpenid: 'other-group' }), scope), false, '其他群');
  assert.equal(isWithinAbortCancelScope(makePayload({ accountId: 'other-account' }), scope), false, '其他账号');
  assert.equal(
    isWithinAbortCancelScope(makePayload({ bypass: true, senderId: OWNER_A, receivedAtMs: 999 }), scope),
    false,
    '命令/旁路行不在范围（非普通消息不得取消）',
  );
});

// ── 2. 经授权中断 · 入队期取消（未领取 = pending 行直删） ─────────────

group('2. 入队期取消：甲A、乙B、甲中断、甲C ⇒ 只取消 A，B/C 各保留');

await test('owner 中断：pending 的 A 被删除，乙 B 与中断后甲 C 保留', async () => {
  await beforeEachTest();
  const q = makeFakeQueue();
  const runtime = makeQueueRuntime(OWNER_CFG, q);
  const { log, infos } = makeLog();
  assert.equal(await enqueue(runtime, { messageId: 'mA', senderId: OWNER_A, content: '你好A', receivedAt: 1000, log }), 'handled');
  assert.equal(await enqueue(runtime, { messageId: 'mB', senderId: MEMBER_B, content: '你好B', receivedAt: 1001, log }), 'handled');
  // 中断（owner ⇒ 已授权 + 群聊取消能力注入 ⇒ eligible）
  assert.equal(await enqueue(runtime, { messageId: 'mStop', senderId: OWNER_A, content: 'stop', receivedAt: 1002, log }), 'handled');
  assert.equal(await enqueue(runtime, { messageId: 'mC', senderId: OWNER_A, content: '你好C', receivedAt: 1003, log }), 'handled');

  const pendingIds = (await q.queue.listPending()).map((r) => r.id);
  assert.ok(!pendingIds.includes(buildIngressQueueId(ACCOUNT, 'mA')), 'A 必须被取消（不在队列）');
  assert.ok(pendingIds.includes(buildIngressQueueId(ACCOUNT, 'mB')), '乙 B 必须保留');
  assert.ok(pendingIds.includes(buildIngressQueueId(ACCOUNT, 'mC')), '中断后甲 C 必须保留');
  assert.ok(pendingIds.includes(buildIngressQueueId(ACCOUNT, 'mStop')), '中断行本身照常入队（交核心裁决）');
  assert.equal(pendingIds.filter((id) => id.endsWith(':mB')).length, 1, 'B 保留恰好一次（不重复）');
  assert.equal(pendingIds.filter((id) => id.endsWith(':mC')).length, 1, 'C 保留恰好一次（不重复）');
  assert.ok(
    infos.some((m) => /authorized abort cancel/.test(m) && /deleted=1/.test(m)),
    '应记录一次取消审计日志',
  );
  resetIngressStateForTest();
});

await test('未授权（普通成员中断，无授权依据）⇒ A/B 全部保留', async () => {
  await beforeEachTest();
  const q = makeFakeQueue();
  const runtime = makeQueueRuntime({}, q); // 无任何授权依据
  const { log, infos } = makeLog();
  await enqueue(runtime, { messageId: 'mA2', senderId: OWNER_A, content: '你好A', receivedAt: 1000 });
  await enqueue(runtime, { messageId: 'mStop2', senderId: MEMBER_B, content: 'stop', receivedAt: 1001, log });
  const pendingIds = (await q.queue.listPending()).map((r) => r.id);
  assert.ok(pendingIds.includes(buildIngressQueueId(ACCOUNT, 'mA2')), '未授权 ⇒ A 必须保留');
  assert.ok(pendingIds.includes(buildIngressQueueId(ACCOUNT, 'mStop2')), '未授权中断行照常入队');
  assert.ok(infos.some((m) => /abort not cancellable/.test(m)), '应记录不可取消原因');
  resetIngressStateForTest();
});

await test('fail-closed（授权配置非法）⇒ 全部保留', async () => {
  await beforeEachTest();
  const q = makeFakeQueue();
  // allowFrom 写成数组 ⇒ 形态非法 ⇒ fail-closed
  const runtime = makeQueueRuntime({ commands: { allowFrom: [OWNER_A] } }, q);
  await enqueue(runtime, { messageId: 'mA3', senderId: OWNER_A, content: '你好A', receivedAt: 1000 });
  await enqueue(runtime, { messageId: 'mStop3', senderId: OWNER_A, content: 'stop', receivedAt: 1001 });
  const pendingIds = (await q.queue.listPending()).map((r) => r.id);
  assert.ok(pendingIds.includes(buildIngressQueueId(ACCOUNT, 'mA3')), 'fail-closed ⇒ A 必须保留');
  assert.ok(pendingIds.includes(buildIngressQueueId(ACCOUNT, 'mStop3')), 'fail-closed ⇒ 中断行照常入队');
  resetIngressStateForTest();
});

await test('owner 名单里的别人中断 ⇒ 全部保留（非 owner 不可取消）', async () => {
  await beforeEachTest();
  const q = makeFakeQueue();
  const runtime = makeQueueRuntime({ commands: { ownerAllowFrom: ['someone-else'] } }, q);
  await enqueue(runtime, { messageId: 'mA4', senderId: OWNER_A, content: '你好A', receivedAt: 1000 });
  await enqueue(runtime, { messageId: 'mStop4', senderId: MEMBER_B, content: 'stop', receivedAt: 1001 });
  const pendingIds = (await q.queue.listPending()).map((r) => r.id);
  assert.ok(pendingIds.includes(buildIngressQueueId(ACCOUNT, 'mA4')), '非 owner ⇒ A 必须保留');
  resetIngressStateForTest();
});

// ── 3. 已领取未提交（本进程 claim）⇒ 台账登记 + 组批前二次过滤 ────────

group('3. 混合批次重组：claim 中的 A 被取消，B 保留并重组派发');

/** 假 lifecycle（组批器直调；backlog 返回同 lane 未派发行，按到达序） */
function makeLifecycle(q: FakeQueue, laneKey: string) {
  return {
    abortSignal: new AbortController().signal,
    readLaneBacklog: async () =>
      [...q.rows.values()]
        .filter((r) => r.status === 'pending' && r.laneKey === laneKey)
        .sort((a, b) => a.receivedAt - b.receivedAt)
        .map((r) => ({ ...r, claim: undefined })) as never,
    onAdopted: () => {},
    onDeferred: () => {},
    onAdoptionFinalizing: () => {},
    onAbandoned: () => {},
  };
}

function makeHandle(q: FakeQueue, runtime: PluginRuntime) {
  return {
    accountId: ACCOUNT,
    runtime,
    queue: q.queue,
    drain: makeFakeDrain().drain,
    ownerId: 'owner-test',
    log: undefined,
    wake: () => {},
    stop: () => {},
  };
}

async function claimRow(q: FakeQueue, id: string) {
  const c = await q.queue.claim(id, { ownerId: 'owner-test' });
  assert.ok(c, `claim(${id}) 应成功`);
  return c!;
}

await test('中断落在收集窗口内：A 已被在途批次领取 ⇒ 台账登记；分界后过滤点拦截 A（自己的 token 删除），B 保留', async () => {
  await beforeEachTest();
  const q = makeFakeQueue();
  // 窗口 200ms：模拟「中断在窗口期内到达」的真实交错
  const runtime = makeQueueRuntime(
    { ...OWNER_CFG, messages: { inbound: { byChannel: { qqbot: 250 } } } },
    q,
  );
  const laneKey = `qqbot:${ACCOUNT}:group:${GROUP}`;
  // 在途批次：B（乙）队首已领取；A（甲）在 backlog（窗口收集将把它领为 extra）
  await q.queue.enqueue(buildIngressQueueId(ACCOUNT, 'mA5'), makePayload({ messageId: 'mA5', senderId: OWNER_A, content: '你好A', receivedAtMs: 1000 }), { receivedAt: 1000, laneKey });
  await q.queue.enqueue(buildIngressQueueId(ACCOUNT, 'mB5'), makePayload({ messageId: 'mB5', senderId: MEMBER_B, content: '你好B', receivedAtMs: 1001 }), { receivedAt: 1001, laneKey });
  const headClaim = await claimRow(q, buildIngressQueueId(ACCOUNT, 'mB5'));
  // 中断行（入队后对在途窗口可见：bypass ⇒ 批次分界）
  const stopPayload = makePayload({ messageId: 'mStop5', senderId: OWNER_A, content: 'stop', bypass: true, receivedAtMs: 1002 });
  await q.queue.enqueue(buildIngressQueueId(ACCOUNT, 'mStop5'), stopPayload, { receivedAt: 1002, laneKey });

  let polled = false;
  const lifecycle = {
    abortSignal: new AbortController().signal,
    readLaneBacklog: async () => {
      if (!polled) {
        polled = true;
        return [...q.rows.values()].filter((r) => r.status === 'pending' && r.laneKey === laneKey && r.id !== buildIngressQueueId(ACCOUNT, 'mStop5')) as never;
      }
      // 第二次轮询（窗口期内）：此刻中断的入队钩子运行——A 已被领取 ⇒ 只能登记台账；
      // 中断行自身在 backlog 可见（bypass）⇒ 批次分界
      const outcome = await runGroupAbortCancellation({ payload: stopPayload, runtime, accountId: ACCOUNT });
      assert.equal(outcome.cancelled, true, 'claim 中的 A 应登记台账');
      assert.deepEqual(outcome.cancelledRowIds, [], '中断方不持他批 token ⇒ 不直接删除');
      assert.ok(outcome.keptRowIds.includes(buildIngressQueueId(ACCOUNT, 'mA5')), 'A 在 keptRowIds（台账待结算）');
      assert.ok(outcome.facts?.cancellation.supported === true, '注入的取消能力 supported=true');
      assert.equal(outcome.facts?.cancellation.eligible, true);
      return [stopPayloadRow()] as never;
    },
    onAdopted: () => {},
    onDeferred: () => {},
    onAdoptionFinalizing: () => {},
    onAbandoned: () => {},
  };
  function stopPayloadRow() {
    const row = q.rows.get(buildIngressQueueId(ACCOUNT, 'mStop5'))!;
    return { id: row.id, payload: row.payload, receivedAt: row.receivedAt, laneKey: row.laneKey };
  }

  // 在途批次收尾：过滤点拦截台账命中的 A（删除），B（主行）继续
  const handle = makeHandle(q, runtime);
  const result = await dispatchClaimedGroupEvent(headClaim!, lifecycle as never, handle, undefined).then(
    () => 'dispatched',
    () => 'dispatch-failed',
  );
  assert.equal(result, 'dispatch-failed', '裸派发链抛错（预期；测试只观察队列状态）');
  assert.ok(!q.rows.has(buildIngressQueueId(ACCOUNT, 'mA5')), '被取消的 A 必须以自己的 claim token 删除，不得释放回队列');
  assert.equal(q.rows.get(buildIngressQueueId(ACCOUNT, 'mB5'))?.status, 'claimed', 'B（主行）仍由调用方持有——保留待派发');
  assert.ok(!q.claimCalls.includes(buildIngressQueueId(ACCOUNT, 'mStop5')), '中断行（bypass 分界）不得被收集进任何批次');
  assert.equal(q.rows.get(buildIngressQueueId(ACCOUNT, 'mStop5'))?.status, 'pending', '中断行留在队列（后续单独成轮）');
  resetGroupAbortCancelStateForTest();
});

await test('claim 删除失败（token 不匹配 / 并发）⇒ 行保留，不抛错、不误删他批', async () => {
  await beforeEachTest();
  const q = makeFakeQueue();
  const runtime = makeQueueRuntime(OWNER_CFG, q);
  const laneKey = `qqbot:${ACCOUNT}:group:${GROUP}`;
  await q.queue.enqueue(buildIngressQueueId(ACCOUNT, 'mA6'), makePayload({ messageId: 'mA6', senderId: OWNER_A, content: 'x', receivedAtMs: 1000 }), { receivedAt: 1000, laneKey });
  const headClaim = await claimRow(q, buildIngressQueueId(ACCOUNT, 'mA6'));
  const outcome = await runGroupAbortCancellation({
    payload: makePayload({ messageId: 'mStop6', senderId: OWNER_A, content: 'stop', receivedAtMs: 1001 }),
    runtime,
    accountId: ACCOUNT,
  });
  assert.equal(outcome.cancelled, true);
  // 模拟 token 失配的并发形态：直接以错误 token delete ⇒ false（行保留）
  const del = await q.queue.delete({ id: buildIngressQueueId(ACCOUNT, 'mA6'), claim: { token: 'wrong-token' } });
  assert.equal(del, false, 'token 不匹配必须拒绝删除');
  assert.equal(q.rows.get(buildIngressQueueId(ACCOUNT, 'mA6'))?.status, 'claimed', '并发失败 ⇒ 行保留');
  assert.ok(headClaim, 'claim 仍有效');
  resetGroupAbortCancelStateForTest();
});

// ── 4. 批次分界：命令（旁路行）终止收集 ──────────────────────────────

group('4. 批次分界：backlog 扫描遇旁路行停止收集（禁止跨命令合并）');

await test('backlog [B普通, 命令, D普通] ⇒ 只收集 B；命令后的 D 不并入本批', async () => {
  await beforeEachTest();
  const q = makeFakeQueue();
  const runtime = makeQueueRuntime(OWNER_CFG, q);
  const laneKey = `qqbot:${ACCOUNT}:group:${GROUP}`;
  await q.queue.enqueue(buildIngressQueueId(ACCOUNT, 'mHead7'), makePayload({ messageId: 'mHead7', senderId: OWNER_A, content: '你好Head', receivedAtMs: 1000 }), { receivedAt: 1000, laneKey });
  await q.queue.enqueue(buildIngressQueueId(ACCOUNT, 'mB7'), makePayload({ messageId: 'mB7', senderId: MEMBER_B, content: '你好B', receivedAtMs: 1001 }), { receivedAt: 1001, laneKey });
  await q.queue.enqueue(buildIngressQueueId(ACCOUNT, 'mCmd'), makePayload({ messageId: 'mCmd', senderId: OWNER_A, content: '/status', bypass: true, receivedAtMs: 1002 }), { receivedAt: 1002, laneKey });
  await q.queue.enqueue(buildIngressQueueId(ACCOUNT, 'mD'), makePayload({ messageId: 'mD', senderId: OWNER_A, content: '你好D', receivedAtMs: 1003 }), { receivedAt: 1003, laneKey });
  const headClaim = await claimRow(q, buildIngressQueueId(ACCOUNT, 'mHead7'));
  const handle = makeHandle(q, runtime);
  const lifecycle = makeLifecycle(q, laneKey);
  await dispatchClaimedGroupEvent(headClaim!, lifecycle, handle, undefined).catch(() => {});
  // 分界前：mB7 被收集（claim 调用过）；分界行 mCmd 与其后的 mD 不得被收集
  assert.deepEqual(q.claimCalls, [buildIngressQueueId(ACCOUNT, 'mHead7'), buildIngressQueueId(ACCOUNT, 'mB7')], '只收集分界前的 B；命令与其后消息不得 claim');
  assert.equal(q.rows.get(buildIngressQueueId(ACCOUNT, 'mCmd'))?.status, 'pending', '命令行留在队列（后续单独成轮）');
  assert.equal(q.rows.get(buildIngressQueueId(ACCOUNT, 'mD'))?.status, 'pending', '命令后的 D 留在队列（归属下一轮）');
});

await test('非命令旁路（keyed 答案形态 bypass）同样构成分界', async () => {
  await beforeEachTest();
  const q = makeFakeQueue();
  const runtime = makeQueueRuntime(OWNER_CFG, q);
  const laneKey = `qqbot:${ACCOUNT}:group:${GROUP}`;
  await q.queue.enqueue(buildIngressQueueId(ACCOUNT, 'mHead8'), makePayload({ messageId: 'mHead8', senderId: OWNER_A, content: '你好Head', receivedAtMs: 1000 }), { receivedAt: 1000, laneKey });
  await q.queue.enqueue(buildIngressQueueId(ACCOUNT, 'mAns'), makePayload({ messageId: 'mAns', senderId: OWNER_A, content: '1: a2\n2: b1', bypass: true, receivedAtMs: 1002 }), { receivedAt: 1002, laneKey });
  await q.queue.enqueue(buildIngressQueueId(ACCOUNT, 'mE'), makePayload({ messageId: 'mE', senderId: MEMBER_B, content: '你好E', receivedAtMs: 1003 }), { receivedAt: 1003, laneKey });
  const headClaim = await claimRow(q, buildIngressQueueId(ACCOUNT, 'mHead8'));
  const handle = makeHandle(q, runtime);
  const lifecycle = makeLifecycle(q, laneKey);
  await dispatchClaimedGroupEvent(headClaim!, lifecycle, handle, undefined).catch(() => {});
  assert.ok(!q.claimCalls.includes(buildIngressQueueId(ACCOUNT, 'mE')), '答案行之后的 E 不得被跨答案收集');
});

// ── 5. 主行被取消（崩溃恢复重派形态）⇒ 不派发、存活成员释放重排 ────────

group('5. 主行被取消 ⇒ 本轮不派发，存活成员释放回队列重排');

await test('主行已领取且被授权中断取消 ⇒ 删除主行 claim、存活成员释放、返回 completed', async () => {
  await beforeEachTest();
  const q = makeFakeQueue();
  const runtime = makeQueueRuntime(OWNER_CFG, q);
  const laneKey = `qqbot:${ACCOUNT}:group:${GROUP}`;
  // 主行（甲）已领取（模拟：上一批次的主行在「台账登记后、结算前」崩溃，租约到期重领）
  await q.queue.enqueue(buildIngressQueueId(ACCOUNT, 'mHead9'), makePayload({ messageId: 'mHead9', senderId: OWNER_A, content: '你好甲', receivedAtMs: 1000 }), { receivedAt: 1000, laneKey });
  await q.queue.enqueue(buildIngressQueueId(ACCOUNT, 'mF'), makePayload({ messageId: 'mF', senderId: MEMBER_B, content: '你好F', receivedAtMs: 1001 }), { receivedAt: 1001, laneKey });
  const headClaim = await claimRow(q, buildIngressQueueId(ACCOUNT, 'mHead9'));
  // 授权中断：主行是甲的、早于中断、已领取 ⇒ 只能登记台账（不持他批 token）
  const outcome = await runGroupAbortCancellation({
    payload: makePayload({ messageId: 'mStop9', senderId: OWNER_A, content: 'stop', receivedAtMs: 1002 }),
    runtime,
    accountId: ACCOUNT,
  });
  assert.equal(outcome.cancelled, true);
  assert.ok(outcome.keptRowIds.includes(buildIngressQueueId(ACCOUNT, 'mHead9')), '已领取的主行走台账（kept）');
  assert.ok(!outcome.keptRowIds.includes(buildIngressQueueId(ACCOUNT, 'mF')), '乙 F 不在取消范围');

  // 重派轮：主行派发前的过滤点命中台账 ⇒ 不派发、删主行、释放存活成员
  const handle = makeHandle(q, runtime);
  const lifecycle = makeLifecycle(q, laneKey);
  const result = await dispatchClaimedGroupEvent(headClaim!, lifecycle, handle, undefined).then(
    (r) => r.kind,
    () => 'dispatch-failed',
  );
  assert.equal(result, 'completed', '主行被取消 ⇒ 返回 completed（不派发、不移交回复车道）');
  assert.ok(!q.rows.has(buildIngressQueueId(ACCOUNT, 'mHead9')), '主行以自己的 claim token 删除');
  assert.equal(q.rows.get(buildIngressQueueId(ACCOUNT, 'mF'))?.status, 'pending', '存活成员 F 释放回队列（下一轮重派，不丢）');
  assert.ok(!q.claimCalls.includes(buildIngressQueueId(ACCOUNT, 'mF')) || q.rows.get(buildIngressQueueId(ACCOUNT, 'mF'))?.status === 'pending', 'F 可能被收集后释放——终态必须是 pending');
  resetGroupAbortCancelStateForTest();
});

// ── 6. 并发领取 / 重复事件 / 指纹 ────────────────────────────────────

group('6. 并发与重复：delete 被抢 ⇒ 保留；重复事件不重复取消');

await test('pending 行在取消前被并发领取（delete 返回 false）⇒ 保留、不抛错', async () => {
  await beforeEachTest();
  const q = makeFakeQueue();
  const runtime = makeQueueRuntime(OWNER_CFG, q);
  await q.queue.enqueue(buildIngressQueueId(ACCOUNT, 'mG'), makePayload({ messageId: 'mG', senderId: OWNER_A, content: '你好G', receivedAtMs: 1000 }), { receivedAt: 1000, laneKey: 'L' });
  // 并发：另一 worker 先领走
  await q.queue.claim(buildIngressQueueId(ACCOUNT, 'mG'), { ownerId: 'other-worker' });
  const outcome = await runGroupAbortCancellation({
    payload: makePayload({ messageId: 'mStopG', senderId: OWNER_A, content: 'stop', receivedAtMs: 1001 }),
    runtime,
    accountId: ACCOUNT,
  });
  assert.equal(outcome.evaluated, true);
  assert.deepEqual(outcome.cancelledRowIds, [], '并发领取 ⇒ pending 直删不适用');
  assert.deepEqual(outcome.keptRowIds, [buildIngressQueueId(ACCOUNT, 'mG')], 'claim 行转台账登记（kept）');
  assert.ok(q.rows.has(buildIngressQueueId(ACCOUNT, 'mG')), '行保留（未误删）');
  resetGroupAbortCancelStateForTest();
});

await test('重复事件（同 messageId 重复入队）⇒ 取消幂等，不重复删除不抛错', async () => {
  await beforeEachTest();
  const q = makeFakeQueue();
  const runtime = makeQueueRuntime(OWNER_CFG, q);
  const id = buildIngressQueueId(ACCOUNT, 'mH');
  await q.queue.enqueue(id, makePayload({ messageId: 'mH', senderId: OWNER_A, content: '你好H', receivedAtMs: 1000 }), { receivedAt: 1000, laneKey: 'L' });
  const dup = await q.queue.enqueue(id, makePayload({ messageId: 'mH', senderId: OWNER_A, content: '你好H', receivedAtMs: 1000 }), { receivedAt: 1000, laneKey: 'L' });
  assert.equal((dup as { duplicate?: boolean }).duplicate, true, '重复入队被判 duplicate（core 语义）');
  const stopPayload = makePayload({ messageId: 'mStopH', senderId: OWNER_A, content: 'stop', receivedAtMs: 1001 });
  const first = await runGroupAbortCancellation({ payload: stopPayload, runtime, accountId: ACCOUNT });
  assert.deepEqual(first.cancelledRowIds, [id]);
  const second = await runGroupAbortCancellation({ payload: { ...stopPayload, messageId: 'mStopH2' }, runtime, accountId: ACCOUNT });
  assert.deepEqual(second.cancelledRowIds, [], '第二次取消（重放形态）无行可删，不抛错');
  assert.equal(q.rows.has(id), false, '行只删一次');
  resetGroupAbortCancelStateForTest();
});

await test('取消改变批次成员 ⇒ 指纹必变（崩溃重放不吞批）', () => {
  const a = memberOf(makePayload({ messageId: 'a', receivedAtMs: 1 }), null);
  const b = memberOf(makePayload({ messageId: 'b', receivedAtMs: 2 }), null);
  const laneKey = `qqbot:${ACCOUNT}:group:${GROUP}`;
  assert.notEqual(
    batchFingerprint(laneKey, [a, b]),
    batchFingerprint(laneKey, [b]),
    '取消 A 后剩余成员 [b] 的指纹必须不同于 [a,b] ⇒ 重派按新指纹派发一次',
  );
});

// ── 7. 旧版本载荷兼容 ────────────────────────────────────────────────

group('7. 载荷兼容：旧行（缺 channelAdmission / bypass 字段）可取消');

await test('v1 旧行缺 channelAdmission ⇒ 授权不依赖准入，取消照常', async () => {
  await beforeEachTest();
  const q = makeFakeQueue();
  const runtime = makeQueueRuntime(OWNER_CFG, q);
  const oldPayload = makePayload({ messageId: 'mOld', senderId: OWNER_A, content: '你好Old', receivedAtMs: 1000 });
  const legacy = JSON.parse(JSON.stringify(oldPayload)) as QQBotIngressPayload;
  delete (legacy as Record<string, unknown>).channelAdmission;
  delete (legacy as Record<string, unknown>).bypass;
  await q.queue.enqueue(buildIngressQueueId(ACCOUNT, 'mOld'), legacy, { receivedAt: 1000, laneKey: 'L' });
  const outcome = await runGroupAbortCancellation({
    payload: makePayload({ messageId: 'mStopOld', senderId: OWNER_A, content: 'stop', receivedAtMs: 1001 }),
    runtime,
    accountId: ACCOUNT,
  });
  assert.equal(outcome.cancelled, true, '旧行在范围内 ⇒ 照常取消');
  assert.deepEqual(outcome.cancelledRowIds, [buildIngressQueueId(ACCOUNT, 'mOld')]);
  resetGroupAbortCancelStateForTest();
});

await test('新载荷冻结准入快照；旧行缺失按 admission-unknown 读（fail-closed 事实）', async () => {
  await beforeEachTest();
  const q = makeFakeQueue();
  const runtime = makeQueueRuntime(OWNER_CFG, q);
  await enqueue(runtime, { messageId: 'mAdm', senderId: OWNER_A, content: '你好', receivedAt: 1000 });
  const row = q.rows.get(buildIngressQueueId(ACCOUNT, 'mAdm'));
  assert.deepEqual(row?.payload.channelAdmission, { admitted: true, reason: 'allowlist-match' }, '入队时冻结准入快照');
  const outcome = await runGroupAbortCancellation({
    payload: { ...makePayload({ messageId: 'mStopAdm', senderId: OWNER_A, content: 'stop', receivedAtMs: 1001, channelAdmission: undefined }) },
    runtime,
    accountId: ACCOUNT,
  });
  assert.equal(outcome.facts?.channelAdmission.reason, 'admission-unknown', '旧行缺失 ⇒ admission-unknown');
  assert.equal(outcome.cancelled, true, '群聊授权不以准入为依据 ⇒ 结论不受影响');
  resetGroupAbortCancelStateForTest();
});

// ── 8. 降级路径：持久化不可用 ⇒ 直发，无插件取消、不抛错 ──────────────

group('8. 降级：无队列能力 ⇒ not_applicable（直发），取消如实记录不可用');

await test('裸 runtime：中断入队返回 not_applicable（直发），不抛错', async () => {
  await beforeEachTest();
  const { log, warns } = makeLog();
  const runtime = makeBareRuntime(OWNER_CFG);
  const outcome = await enqueue(runtime, { messageId: 'mDegrade', senderId: OWNER_A, content: 'stop', receivedAt: 1000, log });
  assert.equal(outcome, 'not_applicable', '持久化不可用 ⇒ 直发降级');
  assert.deepEqual(warns.filter((m) => /中断取消处理失败/.test(m)), [], '无队列可取消不是错误路径，不得 WARN');
  resetIngressStateForTest();
});

// ── 汇总 ─────────────────────────────────────────────────────────────

console.log(`\n${passed} passed, ${failed} failed${failedTests.length ? `：${failedTests.join('；')}` : ''}`);
if (failed > 0) process.exit(1);
