/**
 * 群聊持久化入站 · 批次分界与经授权中断取消（issue #263 任务 C）
 *
 * 行为断言（不依赖静态源码匹配；主人裁定修订后的语义）：
 * 1. **命令 / 潜在中断请求都是批次分界**：组批扫描遇到旁路行（命令 / 控制命令 /
 *    keyed 答案 / 独立语音）或**潜在中断请求**（`abortPending`——非旁路的中断
 *    触发词，如 `halt`）停止收集；中断请求作为队首时单独成轮；
 * 2. **入队时同步识别、入队后异步授权**：`abortPending` 冻结进载荷（v:1 兼容）；
 *    授权在入队成功后 fire-and-forget 调度——enqueue 热路径零 await、零动态
 *    import（源码级守卫见 §9.7）；
 * 3. **授权闸门（按 账号+群 维度）**：授权等待期间同账号同群的派发被暂缓
 *    （不提前提交），其他群 / 其他账号不受阻；授权有界超时，超时 / 异常 ⇒
 *    fail-closed（不取消、释放闸门、队列继续）；**超时后迟到的授权结果不得
 *    产生任何副作用**；
 * 4. **取消范围与结算口径**：同账号∧同群∧同发送者∧到达早于中断∧普通消息；
 *    `cancelled` 只反映**真实已结算**（pending 直删）的结果；已领取未提交行走
 *    台账（`ledgeredRowIds`，上界），组批过滤点以自己的 claim token 结算，
 *    **结算后清除台账条目**（同 id 新行不得再被当作已取消）；
 * 5. **并发与故障注入**：pending 行 `delete` 返回 false（真实失败路径直测）⇒
 *    保留不抛错、不误删；并发领取；重复事件幂等；并发到达（同群多个中断 ⇒
 *    闸门计数、各按自己的 cutoff 取消）。
 *
 * 运行方式: npx tsx tests/group-abort-cancel.test.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { PluginRuntime } from 'openclaw/plugin-sdk';
import type { ChannelIngressQueue, ChannelIngressQueueRecord } from 'openclaw/plugin-sdk/channel-outbound';
import {
  batchFingerprint,
  trackIngressHandoff,
  dispatchClaimedGroupEvent,
  resetIngressEffectGuardsForTest,
  type BatchMember,
} from '../src/features/ingress-batcher.js';
import {
  GROUP_ABORT_CANCEL_CAPABILITY,
  isAbortGatePending,
  isRowCancelledByAbort,
  isWithinAbortCancelScope,
  resetGroupAbortCancelStateForTest,
  runGroupAbortCancellation,
  scheduleGroupAbortCancellation,
  waitAbortGateSettled,
} from '../src/features/group-abort-cancel.js';
import { resolveCommandAuthorizationAsync } from '../src/features/command-intake.js';
import {
  buildIngressQueueId,
  enqueueDurableGroupInbound,
  resetIngressStateForTest,
} from '../src/features/ingress-queue.js';
import { INGRESS_PAYLOAD_VERSION, type QQBotIngressPayload } from '../src/features/ingress-payload.js';
import { sharedState } from '../src/utils/shared-state.js';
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

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .split('\n')
    .filter((l) => !l.trim().startsWith('//'))
    .join('\n');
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

function makeFakeQueue(options: { failPendingDelete?: boolean } = {}) {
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
      if (options.failPendingDelete && typeof idOrClaim === 'string' && row.status === 'pending') {
        return false; // 故障注入：pending 直删失败（真实 delete false 路径）
      }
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

/** 入队一条群消息（走真实 enqueueDurableGroupInbound：入队成功后异步调度授权） */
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
    channelAdmission: { admitted: true },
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
  for (const fields of [{ abortPending: true }, { content: '/new' }, { content: '停止' }]) {
    assert.equal(isWithinAbortCancelScope(makePayload({ ...fields, receivedAtMs: 999 }), scope), false);
  }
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

// ── 2. 入队时同步识别 + 入队后授权（owner 中断 ⇒ pending 直删） ────────

group('2. 入队后授权：甲A、乙B、甲中断、甲C ⇒ 只取消 A，B/C 各保留');

await test('owner 中断：pending 的 A 被删除，乙 B 与中断后甲 C 保留', async () => {
  await beforeEachTest();
  const q = makeFakeQueue();
  const runtime = makeQueueRuntime(OWNER_CFG, q);
  const { log, infos } = makeLog();
  assert.equal(await enqueue(runtime, { messageId: 'mA', senderId: OWNER_A, content: '你好A', receivedAt: 1000, log }), 'handled');
  assert.equal(await enqueue(runtime, { messageId: 'mB', senderId: MEMBER_B, content: '你好B', receivedAt: 1001, log }), 'handled');
  // 中断（owner ⇒ 已授权 + 群聊取消能力注入 ⇒ eligible）；授权在入队后异步结算
  assert.equal(await enqueue(runtime, { messageId: 'mStop', senderId: OWNER_A, content: 'stop', receivedAt: 1002, log }), 'handled');
  assert.equal(await enqueue(runtime, { messageId: 'mC', senderId: OWNER_A, content: '你好C', receivedAt: 1003, log }), 'handled');
  // 同步点：闸门落 ⇒ 授权已结算（入队后调度不阻塞本入口返回）
  await waitAbortGateSettled(ACCOUNT, GROUP);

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
  await waitAbortGateSettled(ACCOUNT, GROUP);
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
  await waitAbortGateSettled(ACCOUNT, GROUP);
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
  await waitAbortGateSettled(ACCOUNT, GROUP);
  const pendingIds = (await q.queue.listPending()).map((r) => r.id);
  assert.ok(pendingIds.includes(buildIngressQueueId(ACCOUNT, 'mA4')), '非 owner ⇒ A 必须保留');
  resetIngressStateForTest();
});

await test('非旁路的中断触发词（halt）经入队路径同样触发授权取消', async () => {
  await beforeEachTest();
  const q = makeFakeQueue();
  const runtime = makeQueueRuntime(OWNER_CFG, q);
  await enqueue(runtime, { messageId: 'mA5b', senderId: OWNER_A, content: '你好A', receivedAt: 1000 });
  // halt：SDK isAbortRequestText 命中、但非控制命令（不旁路）⇒ 走 abortPending 边界
  assert.equal(await enqueue(runtime, { messageId: 'mHalt', senderId: OWNER_A, content: 'halt', receivedAt: 1001 }), 'handled');
  await waitAbortGateSettled(ACCOUNT, GROUP);
  const row = q.rows.get(buildIngressQueueId(ACCOUNT, 'mA5b'));
  assert.equal(row, undefined, 'halt 的授权取消把在范围内的 pending A 删除');
  const haltRow = q.rows.get(buildIngressQueueId(ACCOUNT, 'mHalt'));
  assert.ok(haltRow, '中断行本身照常入队');
  assert.equal(haltRow?.payload.abortPending, true, '入队时同步识别并冻结 abortPending');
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
  // 中断行（入队后对在途窗口可见：bypass + abortPending ⇒ 批次分界）
  const stopPayload = makePayload({ messageId: 'mStop5', senderId: OWNER_A, content: 'stop', bypass: true, abortPending: true, receivedAtMs: 1002 });
  await q.queue.enqueue(buildIngressQueueId(ACCOUNT, 'mStop5'), stopPayload, { receivedAt: 1002, laneKey });

  let polled = false;
  const lifecycle = {
    abortSignal: new AbortController().signal,
    readLaneBacklog: async () => {
      if (!polled) {
        polled = true;
        return [...q.rows.values()].filter((r) => r.status === 'pending' && r.laneKey === laneKey && r.id !== buildIngressQueueId(ACCOUNT, 'mStop5')) as never;
      }
      // 第二次轮询（窗口期内）：此刻中断的授权运行——A 已被领取 ⇒ 只能登记台账；
      // 中断行自身在 backlog 可见（bypass/abortPending）⇒ 批次分界
      const outcome = await runGroupAbortCancellation({ payload: stopPayload, runtime, accountId: ACCOUNT, queue: q.queue });
      assert.equal(outcome.evaluated, true);
      assert.equal(outcome.cancelled, false, '真实结算口径：claim 中的 A 此刻未结算 ⇒ cancelled=false');
      assert.deepEqual(outcome.cancelledRowIds, [], '中断方不持他批 token ⇒ 不直接删除');
      assert.deepEqual(outcome.ledgeredRowIds, [buildIngressQueueId(ACCOUNT, 'mA5')], 'A 登记 ledgeredRowIds（台账待结算，上界）');
      assert.deepEqual(outcome.keptRowIds, [], 'keptRowIds 只收「直删失败」的行；台账行单列');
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
  // 派发链落点（resolve / reject）取决于幂等守卫是否可用——CI 状态库可用
  // ⇒ 降级 runtime 下正常 resolve；沙箱状态库打不开 ⇒ 守卫 reject。落点是
  // 环境副产物，不是被测行为 ⇒ 只收口等待（防 unhandledRejection），关键
  // 断言全部落在队列状态 / 台账上（两种环境恒一致、且恒执行）。
  await dispatchClaimedGroupEvent(headClaim!, lifecycle as never, handle, undefined).catch(() => undefined);
  const a5Id = buildIngressQueueId(ACCOUNT, 'mA5');
  assert.ok(!q.rows.has(a5Id), '被取消的 A 必须以自己的 claim token 删除，不得释放回队列');
  assert.equal(isRowCancelledByAbort(a5Id), false, '台账条目结算后清除（同 id 新行不得再被当作已取消）');
  assert.equal(q.rows.get(buildIngressQueueId(ACCOUNT, 'mB5'))?.status, 'claimed', 'B（主行）仍由调用方持有——保留待派发');
  assert.ok(!q.claimCalls.includes(buildIngressQueueId(ACCOUNT, 'mStop5')), '中断行（abortPending 分界）不得被收集进任何批次');
  assert.equal(q.rows.get(buildIngressQueueId(ACCOUNT, 'mStop5'))?.status, 'pending', '中断行留在队列（后续单独成轮）');
  resetGroupAbortCancelStateForTest();
});

await test('pending 直删失败（真实 delete false 路径）⇒ 行保留、keptRowIds 记录、不抛错', async () => {
  await beforeEachTest();
  const q = makeFakeQueue({ failPendingDelete: true });
  const runtime = makeQueueRuntime(OWNER_CFG, q);
  await q.queue.enqueue(buildIngressQueueId(ACCOUNT, 'mDelFail'), makePayload({ messageId: 'mDelFail', senderId: OWNER_A, content: '你好', receivedAtMs: 1000 }), { receivedAt: 1000, laneKey: 'L' });
  const outcome = await runGroupAbortCancellation({
    payload: makePayload({ messageId: 'mStopDelFail', senderId: OWNER_A, content: 'stop', receivedAtMs: 1001 }),
    runtime,
    accountId: ACCOUNT,
    queue: q.queue,
  });
  assert.equal(outcome.evaluated, true);
  assert.equal(outcome.cancelled, false, 'delete 返回 false ⇒ 未真实结算 ⇒ cancelled=false');
  assert.deepEqual(outcome.cancelledRowIds, []);
  assert.deepEqual(outcome.keptRowIds, [buildIngressQueueId(ACCOUNT, 'mDelFail')], '直删失败 ⇒ keptRowIds 如实记录');
  assert.equal(outcome.reason, 'delete-failed');
  assert.ok(q.rows.has(buildIngressQueueId(ACCOUNT, 'mDelFail')), '行保留（不误删、不抛错）');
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
    queue: q.queue,
  });
  assert.equal(outcome.cancelled, false, 'claim 中的行走台账（此刻未真实结算）');
  // 模拟 token 失配的并发形态：直接以错误 token delete ⇒ false（行保留）
  const del = await q.queue.delete({ id: buildIngressQueueId(ACCOUNT, 'mA6'), claim: { token: 'wrong-token' } });
  assert.equal(del, false, 'token 不匹配必须拒绝删除');
  assert.equal(q.rows.get(buildIngressQueueId(ACCOUNT, 'mA6'))?.status, 'claimed', '并发失败 ⇒ 行保留');
  assert.ok(headClaim, 'claim 仍有效');
  q.queue.delete = async () => false;
  const result = await dispatchClaimedGroupEvent(headClaim!, makeLifecycle(q, laneKey), makeHandle(q, runtime));
  assert.equal(result.kind, 'completed', '主行由 drain 结算，不调用 delete');
  assert.equal(q.rows.get(headClaim!.id)?.status, 'claimed');
  assert.equal(isRowCancelledByAbort(headClaim!.id), false);
  resetGroupAbortCancelStateForTest();
});

// ── 4. 批次分界：旁路行与潜在中断请求（abortPending）终止收集 ──────────

group('4. 批次分界：backlog 扫描遇旁路行 / abortPending 行停止收集');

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

await test('非旁路的潜在中断请求（abortPending, 非 bypass）同样构成分界', async () => {
  await beforeEachTest();
  const q = makeFakeQueue();
  const runtime = makeQueueRuntime(OWNER_CFG, q);
  const laneKey = `qqbot:${ACCOUNT}:group:${GROUP}`;
  await q.queue.enqueue(buildIngressQueueId(ACCOUNT, 'mHead8'), makePayload({ messageId: 'mHead8', senderId: OWNER_A, content: '你好Head', receivedAtMs: 1000 }), { receivedAt: 1000, laneKey });
  await q.queue.enqueue(buildIngressQueueId(ACCOUNT, 'mB8'), makePayload({ messageId: 'mB8', senderId: MEMBER_B, content: '你好B', receivedAtMs: 1001 }), { receivedAt: 1001, laneKey });
  // halt：中断触发词但非控制命令 ⇒ abortPending=true、bypass 未置位
  await q.queue.enqueue(buildIngressQueueId(ACCOUNT, 'mHalt8'), makePayload({ messageId: 'mHalt8', senderId: OWNER_A, content: 'halt', abortPending: true, receivedAtMs: 1002 }), { receivedAt: 1002, laneKey });
  await q.queue.enqueue(buildIngressQueueId(ACCOUNT, 'mD8'), makePayload({ messageId: 'mD8', senderId: OWNER_A, content: '你好D', receivedAtMs: 1003 }), { receivedAt: 1003, laneKey });
  const headClaim = await claimRow(q, buildIngressQueueId(ACCOUNT, 'mHead8'));
  const handle = makeHandle(q, runtime);
  const lifecycle = makeLifecycle(q, laneKey);
  await dispatchClaimedGroupEvent(headClaim!, lifecycle, handle, undefined).catch(() => {});
  assert.deepEqual(
    q.claimCalls.filter((id) => id !== buildIngressQueueId(ACCOUNT, 'mHead8')),
    [buildIngressQueueId(ACCOUNT, 'mB8')],
    '只收集中断前的 B；abortPending 行与其后的 D 不得 claim',
  );
  assert.equal(q.rows.get(buildIngressQueueId(ACCOUNT, 'mHalt8'))?.status, 'pending', '中断行留在队列（后续单独成轮）');
  assert.equal(q.rows.get(buildIngressQueueId(ACCOUNT, 'mD8'))?.status, 'pending', '中断后的 D 留在队列（归属下一轮）');
});

await test('abortPending 行作为队首 ⇒ 单独成轮（不组批）', async () => {
  await beforeEachTest();
  const q = makeFakeQueue();
  const runtime = makeQueueRuntime(OWNER_CFG, q);
  const laneKey = `qqbot:${ACCOUNT}:group:${GROUP}`;
  await q.queue.enqueue(buildIngressQueueId(ACCOUNT, 'mHalt9'), makePayload({ messageId: 'mHalt9', senderId: OWNER_A, content: 'halt', abortPending: true, receivedAtMs: 1000 }), { receivedAt: 1000, laneKey });
  await q.queue.enqueue(buildIngressQueueId(ACCOUNT, 'mX9'), makePayload({ messageId: 'mX9', senderId: MEMBER_B, content: '你好X', receivedAtMs: 1001 }), { receivedAt: 1001, laneKey });
  const headClaim = await claimRow(q, buildIngressQueueId(ACCOUNT, 'mHalt9'));
  const handle = makeHandle(q, runtime);
  const lifecycle = makeLifecycle(q, laneKey);
  await dispatchClaimedGroupEvent(headClaim!, lifecycle, handle, undefined).catch(() => {});
  assert.deepEqual(q.claimCalls, [buildIngressQueueId(ACCOUNT, 'mHalt9')], '独立批次边界 ⇒ 不收集任何 backlog 行（含普通消息 X）');
  assert.equal(q.rows.get(buildIngressQueueId(ACCOUNT, 'mX9'))?.status, 'pending', 'X 留在队列（归属下一轮）');
});

// ── 5. 主行被取消（崩溃恢复重派形态）⇒ 不派发、存活成员释放重排 ────────

group('5. 主行被取消 ⇒ 本轮不派发，存活成员释放回队列重排');
await test('真实 SDK drain 取消队首后释放同群车道并继续领取 /stop', async () => {
  await beforeEachTest();
  const { createChannelIngressDrain } = await import('openclaw/plugin-sdk/channel-outbound');
  const q = makeFakeQueue();
  const runtime = makeQueueRuntime(OWNER_CFG, q);
  const handle = makeHandle(q, runtime);
  const laneKey = `qqbot:${ACCOUNT}:group:${GROUP}`;
  const head = makePayload({ messageId: 'first', content: 'QQA', receivedAtMs: 1000 });
  const stop = makePayload({ messageId: 'next', content: '/stop', receivedAtMs: 1001, bypass: true, abortPending: true });
  const seen: string[] = [];
  const drain = createChannelIngressDrain({
    queue: q.queue,
    ownerId: 'test-263',
    dispatchClaimedEvent: async (claim, lifecycle) => {
      seen.push(claim.id);
      if (claim.id === 'next') {
        // 实机 /stop 直接回复，不触发任何 turn adoption 回调。
        await q.queue.enqueue('after', makePayload({ content: 'QQC' }), { laneKey, receivedAt: 1002 });
        return trackIngressHandoff(lifecycle).result();
      }
      if (claim.id === 'after') {
        const handoff = trackIngressHandoff(lifecycle);
        await handoff.lifecycle.onAdopted();
        assert.equal(handoff.result().kind, 'deferred');
        return handoff.result();
      }
      await q.queue.enqueue('next', stop, { laneKey, receivedAt: 1001 });
      await runGroupAbortCancellation({ payload: stop, runtime, accountId: ACCOUNT, queue: q.queue });
      return dispatchClaimedGroupEvent(claim, lifecycle, handle);
    },
  });
  try {
    await q.queue.enqueue('first', head, { laneKey, receivedAt: 1000 });
    for (let i = 0; i < 3; i++) {
      await drain.drainOnce({ recoverStaleClaims: false });
      await drain.waitForIdle();
    }
    assert.deepEqual(seen, ['first', 'next', 'after']);
    assert.equal(drain.activeLaneKeys().size, 0);
    assert.equal(q.rows.get('first')?.status, 'completed');
    assert.equal(q.rows.get('next')?.status, 'completed');
  } finally {
    await drain.dispose();
    resetGroupAbortCancelStateForTest();
  }
});


await test('主行已领取且被授权中断取消 ⇒ 保留主行交 drain 结算、存活成员释放、返回 completed', async () => {
  await beforeEachTest();
  const q = makeFakeQueue();
  const runtime = makeQueueRuntime(OWNER_CFG, q);
  const laneKey = `qqbot:${ACCOUNT}:group:${GROUP}`;
  // 主行（甲）已领取（模拟：上一批次的主行在「台账登记后、结算前」崩溃，租约到期重领）
  await q.queue.enqueue(buildIngressQueueId(ACCOUNT, 'mHead10'), makePayload({ messageId: 'mHead10', senderId: OWNER_A, content: '你好甲', receivedAtMs: 1000 }), { receivedAt: 1000, laneKey });
  await q.queue.enqueue(buildIngressQueueId(ACCOUNT, 'mF'), makePayload({ messageId: 'mF', senderId: MEMBER_B, content: '你好F', receivedAtMs: 1001 }), { receivedAt: 1001, laneKey });
  const headClaim = await claimRow(q, buildIngressQueueId(ACCOUNT, 'mHead10'));
  // 授权中断：主行是甲的、早于中断、已领取 ⇒ 只能登记台账（不持他批 token）
  const outcome = await runGroupAbortCancellation({
    payload: makePayload({ messageId: 'mStop10', senderId: OWNER_A, content: 'stop', receivedAtMs: 1002 }),
    runtime,
    accountId: ACCOUNT,
    queue: q.queue,
  });
  assert.equal(outcome.cancelled, false, '台账行此刻未真实结算 ⇒ cancelled=false');
  assert.deepEqual(outcome.ledgeredRowIds, [buildIngressQueueId(ACCOUNT, 'mHead10')], '主行走台账（ledgeredRowIds）');
  assert.ok(!outcome.ledgeredRowIds.includes(buildIngressQueueId(ACCOUNT, 'mF')), '乙 F 不在取消范围');

  // 重派轮：主行派发前的过滤点命中台账 ⇒ 不派发、保留主行、释放存活成员
  const handle = makeHandle(q, runtime);
  const lifecycle = makeLifecycle(q, laneKey);
  const result = await dispatchClaimedGroupEvent(headClaim!, lifecycle, handle, undefined).then(
    (r) => r.kind,
    () => 'dispatch-failed',
  );
  assert.equal(result, 'completed', '主行被取消 ⇒ 返回 completed（不派发、不移交回复车道）');
  assert.equal(q.rows.get(buildIngressQueueId(ACCOUNT, 'mHead10'))?.status, 'claimed', '保留主行交 SDK drain 结算');
  assert.equal(isRowCancelledByAbort(buildIngressQueueId(ACCOUNT, 'mHead10')), false, '台账条目结算后清除');
  assert.equal(q.rows.get(buildIngressQueueId(ACCOUNT, 'mF'))?.status, 'pending', '存活成员 F 释放回队列（下一轮重派，不丢）');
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
    queue: q.queue,
  });
  assert.equal(outcome.evaluated, true);
  assert.deepEqual(outcome.cancelledRowIds, [], '并发领取 ⇒ pending 直删不适用');
  assert.deepEqual(outcome.ledgeredRowIds, [buildIngressQueueId(ACCOUNT, 'mG')], 'claim 行转台账登记（ledgeredRowIds）');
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
  const first = await runGroupAbortCancellation({ payload: stopPayload, runtime, accountId: ACCOUNT, queue: q.queue });
  assert.deepEqual(first.cancelledRowIds, [id]);
  assert.equal(first.cancelled, true, 'pending 直删成功 ⇒ 真实已结算 ⇒ cancelled=true');
  const second = await runGroupAbortCancellation({ payload: { ...stopPayload, messageId: 'mStopH2' }, runtime, accountId: ACCOUNT, queue: q.queue });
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

// ── 7. 载荷兼容与冻结 ────────────────────────────────────────────────

group('7. 载荷兼容：旧行（缺 channelAdmission / bypass / abortPending）可取消');

await test('已准入的新中断请求可取消缺准入快照的旧普通消息', async () => {
  await beforeEachTest();
  const q = makeFakeQueue();
  const runtime = makeQueueRuntime(OWNER_CFG, q);
  const oldPayload = makePayload({ messageId: 'mOld', senderId: OWNER_A, content: '你好Old', receivedAtMs: 1000 });
  const legacy = JSON.parse(JSON.stringify(oldPayload)) as QQBotIngressPayload;
  delete (legacy as Record<string, unknown>).channelAdmission;
  delete (legacy as Record<string, unknown>).bypass;
  delete (legacy as Record<string, unknown>).abortPending;
  await q.queue.enqueue(buildIngressQueueId(ACCOUNT, 'mOld'), legacy, { receivedAt: 1000, laneKey: 'L' });
  const outcome = await runGroupAbortCancellation({
    payload: makePayload({ messageId: 'mStopOld', senderId: OWNER_A, content: 'stop', receivedAtMs: 1001 }),
    runtime,
    accountId: ACCOUNT,
    queue: q.queue,
  });
  assert.equal(outcome.cancelled, true, '旧行在范围内 ⇒ 照常取消');
  assert.deepEqual(outcome.cancelledRowIds, [buildIngressQueueId(ACCOUNT, 'mOld')]);
  resetGroupAbortCancelStateForTest();
});

await test('新载荷冻结准入快照与 abortPending；旧行缺失按 admission-unknown 读（fail-closed 事实）', async () => {
  await beforeEachTest();
  const q = makeFakeQueue();
  const runtime = makeQueueRuntime(OWNER_CFG, q);
  await enqueue(runtime, { messageId: 'mAdm', senderId: OWNER_A, content: '你好', receivedAt: 1000 });
  const row = q.rows.get(buildIngressQueueId(ACCOUNT, 'mAdm'));
  assert.deepEqual(row?.payload.channelAdmission, { admitted: true, reason: 'allowlist-match' }, '入队时冻结准入快照');
  assert.equal(row?.payload.abortPending, undefined, '普通消息不冻结 abortPending（载荷精简）');
  const outcome = await runGroupAbortCancellation({
    payload: { ...makePayload({ messageId: 'mStopAdm', senderId: OWNER_A, content: 'stop', receivedAtMs: 1001, channelAdmission: undefined }) },
    runtime,
    accountId: ACCOUNT,
    queue: q.queue,
  });
  assert.equal(outcome.facts?.channelAdmission.reason, 'admission-unknown', '旧行缺失 ⇒ admission-unknown');
  assert.equal(outcome.cancelled, false, '中断请求缺少准入证据时必须拒绝取消');
  assert.ok(q.rows.has(buildIngressQueueId(ACCOUNT, 'mAdm')));
  await waitAbortGateSettled(ACCOUNT, GROUP);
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

// ── 9. 授权闸门 / 有界超时 / 迟到结果 / 并发到达（裁定 #3-#6、#8） ─────

group('9. 授权闸门与有界超时：入队后再授权，闸按 账号+群 维度');

/** 真实授权 + 延迟（模拟授权慢 / 迟到） */
function realAuthWithDelay(ms: number) {
  return async (p: Parameters<typeof resolveCommandAuthorizationAsync>[0]) => {
    await delay(ms);
    return resolveCommandAuthorizationAsync(p);
  };
}

await test('9.1 授权延迟：闸门暂缓派发（不提前提交），结算后过滤点取消已领取的行', async () => {
  await beforeEachTest();
  const q = makeFakeQueue();
  const runtime = makeQueueRuntime(OWNER_CFG, q);
  const laneKey = `qqbot:${ACCOUNT}:group:${GROUP}`;
  await q.queue.enqueue(buildIngressQueueId(ACCOUNT, 'mJ'), makePayload({ messageId: 'mJ', senderId: OWNER_A, content: '你好J', receivedAtMs: 1000 }), { receivedAt: 1000, laneKey });
  const headClaim = await claimRow(q, buildIngressQueueId(ACCOUNT, 'mJ'));
  // 授权延迟 80ms（远小于超时 2000ms）的中断调度（模拟授权慢）
  const sched = scheduleGroupAbortCancellation({
    payload: makePayload({ messageId: 'mStopJ', senderId: OWNER_A, content: 'stop', abortPending: true, receivedAtMs: 1002 }),
    runtime,
    accountId: ACCOUNT,
    queue: q.queue,
    resolveAuthorization: realAuthWithDelay(80),
  });
  assert.equal(isAbortGatePending(ACCOUNT, GROUP), true, '调度同步举闸（授权进行中）');

  const dispatchDone = dispatchClaimedGroupEvent(headClaim!, makeLifecycle(q, laneKey) as never, makeHandle(q, runtime), undefined).then(
    (r) => r.kind,
    () => 'dispatch-failed',
  );
  await delay(20);
  assert.equal(isAbortGatePending(ACCOUNT, GROUP), true, '授权仍在进行 ⇒ 闸未落');
  assert.equal(q.rows.get(buildIngressQueueId(ACCOUNT, 'mJ'))?.status, 'claimed', '闸未落 ⇒ 主行未被结算（未提前提交）');
  assert.deepEqual(q.deleteCalls, [], '闸未落 ⇒ 无任何取消动作（授权完成前不执行取消）');

  const outcome = await sched;
  assert.equal(outcome?.evaluated, true);
  assert.equal(outcome?.cancelled, false, 'A 已被领取 ⇒ 走台账（真实结算在过滤点）');
  assert.deepEqual(outcome?.ledgeredRowIds, [buildIngressQueueId(ACCOUNT, 'mJ')]);

  const kind = await dispatchDone;
  assert.equal(kind, 'completed', '主行被取消 ⇒ 本轮不派发（completed），未提前提交');
  assert.equal(q.rows.get(buildIngressQueueId(ACCOUNT, 'mJ'))?.status, 'claimed', '保留主行交 SDK drain 结算');
  assert.equal(isAbortGatePending(ACCOUNT, GROUP), false, '闸已释放');
  resetGroupAbortCancelStateForTest();
});

await test('9.2 授权超时 ⇒ fail-closed：不取消任何消息、闸门释放、队列继续', async () => {
  await beforeEachTest();
  const q = makeFakeQueue();
  const runtime = makeQueueRuntime(OWNER_CFG, q);
  await q.queue.enqueue(buildIngressQueueId(ACCOUNT, 'mK2'), makePayload({ messageId: 'mK2', senderId: OWNER_A, content: '你好K', receivedAtMs: 1000 }), { receivedAt: 1000, laneKey: 'L' });
  const sched = scheduleGroupAbortCancellation({
    payload: makePayload({ messageId: 'mStopK2', senderId: OWNER_A, content: 'stop', abortPending: true, receivedAtMs: 1001 }),
    runtime,
    accountId: ACCOUNT,
    queue: q.queue,
    authTimeoutMs: 50,
    resolveAuthorization: () => new Promise(() => {}), // 永不结算
  });
  const outcome = await sched;
  assert.equal(outcome?.evaluated, true);
  assert.equal(outcome?.reason, 'auth-timeout', '超时如实申报');
  assert.equal(outcome?.cancelled, false);
  assert.deepEqual(outcome?.cancelledRowIds, []);
  assert.deepEqual(outcome?.ledgeredRowIds, []);
  assert.ok(q.rows.has(buildIngressQueueId(ACCOUNT, 'mK2')), '超时 ⇒ 一行不删');
  assert.equal(isAbortGatePending(ACCOUNT, GROUP), false, '闸门已释放（不阻塞后续队列）');
  resetGroupAbortCancelStateForTest();
});

await test('9.3 迟到授权结果（超时后以完全符合条件的事实结算）⇒ 无任何副作用', async () => {
  await beforeEachTest();
  const q = makeFakeQueue();
  const runtime = makeQueueRuntime(OWNER_CFG, q);
  await q.queue.enqueue(buildIngressQueueId(ACCOUNT, 'mK'), makePayload({ messageId: 'mK', senderId: OWNER_A, content: '你好K', receivedAtMs: 1000 }), { receivedAt: 1000, laneKey: 'L' });
  const deletesBefore = q.deleteCalls.length;
  // 授权 120ms 后以真实（owner ⇒ eligible）事实结算，但超时 50ms ⇒ 结果必须被丢弃
  const sched = scheduleGroupAbortCancellation({
    payload: makePayload({ messageId: 'mStopK', senderId: OWNER_A, content: 'stop', abortPending: true, receivedAtMs: 1001 }),
    runtime,
    accountId: ACCOUNT,
    queue: q.queue,
    authTimeoutMs: 50,
    resolveAuthorization: realAuthWithDelay(120),
  });
  const outcome = await sched;
  assert.equal(outcome?.reason, 'auth-timeout');
  await delay(200); // 迟到的授权结果（120ms）已抵达
  assert.equal(q.deleteCalls.length, deletesBefore, '迟到授权结果不得触发任何删除');
  assert.ok(q.rows.has(buildIngressQueueId(ACCOUNT, 'mK')), '迟到结果不得取消行');
  assert.equal(isRowCancelledByAbort(buildIngressQueueId(ACCOUNT, 'mK')), false, '迟到结果不得登记台账');
  assert.equal(isAbortGatePending(ACCOUNT, GROUP), false, '闸门已释放');
  resetGroupAbortCancelStateForTest();
});

await test('9.4 授权失败（resolver 抛错）⇒ fail-closed：不取消、闸门释放', async () => {
  await beforeEachTest();
  const q = makeFakeQueue();
  const runtime = makeQueueRuntime(OWNER_CFG, q);
  await q.queue.enqueue(buildIngressQueueId(ACCOUNT, 'mL'), makePayload({ messageId: 'mL', senderId: OWNER_A, content: '你好L', receivedAtMs: 1000 }), { receivedAt: 1000, laneKey: 'L' });
  const sched = scheduleGroupAbortCancellation({
    payload: makePayload({ messageId: 'mStopL', senderId: OWNER_A, content: 'stop', abortPending: true, receivedAtMs: 1001 }),
    runtime,
    accountId: ACCOUNT,
    queue: q.queue,
    authTimeoutMs: 500,
    resolveAuthorization: async () => { throw new Error('auth boom'); },
  });
  const outcome = await sched;
  assert.equal(outcome?.evaluated, true);
  assert.equal(outcome?.reason, 'auth-error', '异常如实申报');
  assert.equal(outcome?.cancelled, false);
  assert.ok(q.rows.has(buildIngressQueueId(ACCOUNT, 'mL')), '异常 ⇒ 一行不删');
  assert.equal(isAbortGatePending(ACCOUNT, GROUP), false, '闸门已释放');
  resetGroupAbortCancelStateForTest();
});

await test('9.5 并发到达：同群两个中断 ⇒ 闸门计数，各按自己的 cutoff 取消', async () => {
  await beforeEachTest();
  const q = makeFakeQueue();
  const runtime = makeQueueRuntime(OWNER_CFG, q);
  await q.queue.enqueue(buildIngressQueueId(ACCOUNT, 'mN1'), makePayload({ messageId: 'mN1', senderId: OWNER_A, content: '你好1', receivedAtMs: 1000 }), { receivedAt: 1000, laneKey: 'L' });
  await q.queue.enqueue(buildIngressQueueId(ACCOUNT, 'mN2'), makePayload({ messageId: 'mN2', senderId: OWNER_A, content: '你好2', receivedAtMs: 1005 }), { receivedAt: 1005, laneKey: 'L' });
  // 并发两个中断：stop1（cutoff 1010，授权 60ms）、stop2（cutoff 1015，授权 140ms）
  const sched1 = scheduleGroupAbortCancellation({
    payload: makePayload({ messageId: 'mStopN1', senderId: OWNER_A, content: 'stop', abortPending: true, receivedAtMs: 1010 }),
    runtime,
    accountId: ACCOUNT,
    queue: q.queue,
    resolveAuthorization: realAuthWithDelay(60),
  });
  const sched2 = scheduleGroupAbortCancellation({
    payload: makePayload({ messageId: 'mStopN2', senderId: OWNER_A, content: 'stop', abortPending: true, receivedAtMs: 1015 }),
    runtime,
    accountId: ACCOUNT,
    queue: q.queue,
    resolveAuthorization: realAuthWithDelay(140),
  });
  assert.equal(isAbortGatePending(ACCOUNT, GROUP), true, '两个中断 ⇒ 闸门计数 2');
  await delay(70); // stop1 的授权（60ms）已结算，stop2 仍在途
  assert.equal(isAbortGatePending(ACCOUNT, GROUP), true, '任一授权在途 ⇒ 闸保持');
  const o1 = await sched1;
  const o2 = await sched2;
  assert.equal(isAbortGatePending(ACCOUNT, GROUP), false, '全部结算 ⇒ 闸释放');
  assert.equal(o1?.cancelled, true, 'stop1 的授权取消 mN1/mN2（均早于 cutoff 1010）');
  assert.deepEqual(
    [...o1?.cancelledRowIds ?? []].sort(),
    [buildIngressQueueId(ACCOUNT, 'mN1'), buildIngressQueueId(ACCOUNT, 'mN2')].sort(),
  );
  assert.equal(o2?.cancelled, false, 'stop2 到达时范围内已无行（stop1 已清）');
  assert.equal(o2?.reason, 'nothing-in-scope');
  resetGroupAbortCancelStateForTest();
});

await test('9.6 闸门按 账号+群 维度：他群的派发不被阻塞', async () => {
  await beforeEachTest();
  const q = makeFakeQueue();
  const runtime = makeQueueRuntime(OWNER_CFG, q);
  // 他群的在途批次
  const otherLane = `qqbot:${ACCOUNT}:group:group-other`;
  await q.queue.enqueue(buildIngressQueueId(ACCOUNT, 'mO'), makePayload({ messageId: 'mO', groupOpenid: 'group-other', content: '你好O', receivedAtMs: 1000 }), { receivedAt: 1000, laneKey: otherLane });
  const otherClaim = await claimRow(q, buildIngressQueueId(ACCOUNT, 'mO'));
  // 本群的授权闸（授权 150ms）
  const sched = scheduleGroupAbortCancellation({
    payload: makePayload({ messageId: 'mStopGate', senderId: OWNER_A, content: 'stop', abortPending: true, receivedAtMs: 1002 }),
    runtime,
    accountId: ACCOUNT,
    queue: q.queue,
    resolveAuthorization: realAuthWithDelay(150),
  });
  assert.equal(isAbortGatePending(ACCOUNT, GROUP), true);
  // 幂等守卫替身（第四轮修订）：经 sharedState('ingressEffectGuards') 注入
  // 内存版守卫，只替换 runOnce 的 executed 语义（run 照常执行真实派发链，
  // 不绕过闸门 / 过滤 / 结算）⇒ CI（真守卫可用）与沙箱（真守卫 reject）
  // 行为一致，「他群派发是否被闸阻塞」才能在两种环境下断言同一落点。
  sharedState<Map<string, unknown>>('ingressEffectGuards', () => new Map()).set(ACCOUNT, {
    runOnce: async <T>(p: { eventId: string; effect: string; run: () => Promise<T> }) => ({
      kind: 'executed' as const,
      value: await p.run(),
    }),
  });
  // 他群派发立即推进（不等本群的闸）
  const otherDispatch = dispatchClaimedGroupEvent(otherClaim!, makeLifecycle(q, otherLane) as never, makeHandle(q, runtime), undefined).then(
    () => 'settled',
    () => 'dispatch-failed',
  );
  assert.equal(await otherDispatch, 'settled', '他群派发不等本群闸门（已推进到派发点并结算）');
  assert.equal(isAbortGatePending(ACCOUNT, GROUP), true, '他群派发完成时本群闸仍未落 ⇒ 未被阻塞');
  await sched;
  assert.equal(isAbortGatePending(ACCOUNT, GROUP), false);
  resetGroupAbortCancelStateForTest();
});

await test('9.7 enqueue 热路径零 await（首 await = 队列入队）、零动态 import（源码级守卫）', () => {
  const src = readFileSync(new URL('../src/features/ingress-queue.ts', import.meta.url), 'utf8');
  const payloadSrc = readFileSync(new URL('../src/features/ingress-payload.ts', import.meta.url), 'utf8');
  const bodyOf = (source: string, name: string): string => {
    const start = source.indexOf(`function ${name}`);
    assert.ok(start > 0, `未找到 ${name}`);
    const rest = source.slice(start);
    const boundaries = [rest.indexOf('\n/**'), rest.indexOf('\nexport ')].filter((n) => n > 0);
    const end = Math.min(...boundaries);
    assert.ok(end > 0, `未找到 ${name} 的函数体边界`);
    return stripComments(rest.slice(0, end));
  };
  for (const name of ['enqueueGroupInbound', 'enqueueDurableGroupInbound'] as const) {
    const body = bodyOf(src, name);
    assert.doesNotMatch(body, /\bimport\s*\(/, `${name} 不得出现动态 import（enqueue 热路径契约）`);
    assert.ok(!body.includes('runGroupAbortCancellation'), `${name} 不得直接调取消授权 runner（入队后调度）`);
    const firstAwait = body.search(/\bawait\b/);
    assert.ok(firstAwait >= 0, `${name} 应有 await（队列写入）`);
  }
  const durable = bodyOf(src, 'enqueueDurableGroupInbound');
  const captureIdx = durable.indexOf('receivedAtMs: captureLocalArrivalMs(ctx)');
  assert.ok(captureIdx >= 0, '到达戳仍在链前捕获');
  const firstAwait = durable.search(/\bawait\b/);
  assert.ok(captureIdx < firstAwait, '到达戳捕获必须先于任何 await（到达序权威）');
  // M12 变异封堵（评审）：durable 体内 await **恰一处**且必须是 enqueueGroupInbound
  // 入队——捕获与入队之间插入任何 await 都会使计数变 2 / 位置错位而变红。
  assert.equal((durable.match(/\bawait\b/g) ?? []).length, 1, 'enqueueDurableGroupInbound 体内 await 恰一处（捕获后直达入队，不得中途插 await）');
  assert.ok(durable.includes('await enqueueGroupInbound('), 'durable 的唯一 await 必须是 enqueueGroupInbound 入队调用');
  assert.equal(durable.indexOf('await enqueueGroupInbound('), firstAwait, '唯一 await = enqueueGroupInbound（capture 与 enqueue 之间不得插 await）');
  const enqueueBody = bodyOf(src, 'enqueueGroupInbound');
  const enqueueAwait = enqueueBody.indexOf('await handle.queue.enqueue');
  assert.ok(enqueueAwait === firstAwaitOf(enqueueBody), 'enqueueGroupInbound 的首个 await 必须是队列入队（热路径零 await）');
  assert.match(enqueueBody, /payload\.abortPending === true/, '入队成功后按 abortPending 调度授权');
  assert.match(enqueueBody, /scheduleGroupAbortCancellation\(/, '调度入口接通（静态 import，非动态）');
  // M15 变异封堵（评审）：调度必须是 fire-and-forget（void 形态），不得 await；
  // enqueueGroupInbound 体内 await 恰一处（队列入队）。
  assert.match(enqueueBody, /\bvoid scheduleGroupAbortCancellation\(/, '调度必须 fire-and-forget（void 形态）——await 调度器会阻塞热路径');
  assert.doesNotMatch(enqueueBody, /\bawait\s+scheduleGroupAbortCancellation\(/, '不得 await 调度器（评审 M15）');
  assert.equal((enqueueBody.match(/\bawait\b/g) ?? []).length, 1, 'enqueueGroupInbound 体内 await 恰一处（队列入队）');
  assert.ok(enqueueBody.indexOf('scheduleGroupAbortCancellation(') > enqueueAwait, '调度必须在入队 await 之后（入队成功后才授权）');

  // 入队路径上的同步辅助函数也纳入守卫（评审：M12 曾经辅助函数漏网）：
  // - buildIngressPayload（ingress-payload.ts）：纯同步，体内不得出现 await / 动态 import；
  // - getIngressAccount：保持同步声明（体内 await 只允许存在于嵌套 async 字面量
  //   ——drain IIFE / core 回调，同步函数体顶层 await 由 TS 静态禁止），
  //   不得动态 import，不得把授权 / 取消调度拉进句柄初始化路径。
  const payloadBody = bodyOf(payloadSrc, 'buildIngressPayload');
  assert.ok(!/\bawait\b/.test(payloadBody), 'buildIngressPayload 是入队路径同步辅助，不得出现 await');
  assert.doesNotMatch(payloadBody, /\bimport\s*\(/, 'buildIngressPayload 不得动态 import');
  assert.doesNotMatch(src, /async\s+function\s+getIngressAccount\b/, 'getIngressAccount 必须保持同步声明');
  const handleBody = bodyOf(src, 'getIngressAccount');
  assert.doesNotMatch(handleBody, /\bimport\s*\(/, 'getIngressAccount 不得动态 import');
  assert.ok(!handleBody.includes('scheduleGroupAbortCancellation'), '授权取消调度不得进入句柄初始化路径');
  assert.ok(!handleBody.includes('resolveCommandAuthorization'), '授权解析不得进入句柄初始化路径');
  assert.match(handleBody, /void \(async \(\) => \{/, 'drain 循环必须保持 void fire-and-forget 形态');

  function firstAwaitOf(body: string): number {
    return body.search(/\bawait\b/);
  }
});

await test('9.8 授权后队列读抛错（非瞬态）⇒ 调度器封口：void 形态零 unhandledRejection、闸门释放、0 删除', async () => {
  await beforeEachTest();
  const q = makeFakeQueue();
  const runtime = makeQueueRuntime(OWNER_CFG, q);
  await q.queue.enqueue(buildIngressQueueId(ACCOUNT, 'mErr'), makePayload({ messageId: 'mErr', senderId: OWNER_A, content: '你好', receivedAtMs: 1000 }), { receivedAt: 1000, laneKey: 'L' });
  const deletesBefore = q.deleteCalls.length;
  // 生产触发形态：授权 eligible 后队列读抛非瞬态错误（state worker 异常 / 关库）
  const poisonQueue = {
    ...q.queue,
    listUnsettled: async () => { throw new Error('state worker crashed (non-transient)'); },
  } as typeof q.queue;
  const { log, warns } = makeLog();
  const rejections: string[] = [];
  const onUnhandled = (reason: unknown) => { rejections.push(reason instanceof Error ? reason.message : String(reason)); };
  process.on('unhandledRejection', onUnhandled);
  try {
    // 生产形态：调用方 void（fire-and-forget，见 ingress-queue.ts enqueueGroupInbound）
    // ——调度器若封口不严，rejection 会逃逸成 unhandledRejection（宿主默认退出进程）。
    void scheduleGroupAbortCancellation({
      payload: makePayload({ messageId: 'mStopErr', senderId: OWNER_A, content: 'stop', abortPending: true, receivedAtMs: 1001 }),
      runtime,
      accountId: ACCOUNT,
      queue: poisonQueue,
      log: log as never,
    });
    await delay(120); // 授权结算 + unhandledRejection 的触发窗口
    assert.deepEqual(rejections, [], '调度器封口 ⇒ void 形态不得产生 unhandledRejection');
    assert.equal(isAbortGatePending(ACCOUNT, GROUP), false, '异常路径闸门必须释放');
    assert.equal(q.deleteCalls.length, deletesBefore, '0 删除（fail-closed）');
    assert.ok(q.rows.has(buildIngressQueueId(ACCOUNT, 'mErr')), '队列读异常 ⇒ 一行不删');
    assert.ok(warns.some((m) => /abort cancel scheduling failed/.test(m)), '异常必须记 WARN');
    assert.ok(warns.every((m) => !m.includes(OWNER_A) && !m.includes(GROUP)), 'WARN 必须脱敏（不得输出完整 openid / 群 id）');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  resetGroupAbortCancelStateForTest();
});

await test('9.9 授权器同步抛错 ⇒ 调度器封口：不 reject、reason=cancel-error、闸门释放、0 删除', async () => {
  await beforeEachTest();
  const q = makeFakeQueue();
  const runtime = makeQueueRuntime(OWNER_CFG, q);
  await q.queue.enqueue(buildIngressQueueId(ACCOUNT, 'mSync'), makePayload({ messageId: 'mSync', senderId: OWNER_A, content: '你好', receivedAtMs: 1000 }), { receivedAt: 1000, laneKey: 'L' });
  const deletesBefore = q.deleteCalls.length;
  const rejections: string[] = [];
  const onUnhandled = (reason: unknown) => { rejections.push(reason instanceof Error ? reason.message : String(reason)); };
  process.on('unhandledRejection', onUnhandled);
  try {
    // resolveAuthorization **同步抛错**（连 Promise 都没拿到）⇒ 闸门也必须在
    // 所有路径释放（评审必修 1：含授权器同步抛错的情形）。
    const outcome = await scheduleGroupAbortCancellation({
      payload: makePayload({ messageId: 'mStopSync', senderId: OWNER_A, content: 'stop', abortPending: true, receivedAtMs: 1001 }),
      runtime,
      accountId: ACCOUNT,
      queue: q.queue,
      authTimeoutMs: 500,
      resolveAuthorization: (() => { throw new Error('auth resolver sync boom'); }) as never,
    });
    assert.ok(outcome, '封口 ⇒ 必须返回结果而非 reject（reject 即本断言前已红）');
    assert.equal(outcome?.evaluated, true);
    assert.equal(outcome?.cancelled, false);
    assert.equal(outcome?.reason, 'cancel-error', '异常折算 fail-closed 结论');
    assert.deepEqual(outcome?.cancelledRowIds, []);
    assert.deepEqual(outcome?.keptRowIds, []);
    assert.deepEqual(outcome?.ledgeredRowIds, []);
    assert.equal(isAbortGatePending(ACCOUNT, GROUP), false, '同步抛错路径闸门也必须释放');
    assert.equal(q.deleteCalls.length, deletesBefore, '0 删除');
    await delay(30);
    assert.deepEqual(rejections, [], '无 unhandledRejection');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  resetGroupAbortCancelStateForTest();
});

await test('9.10 组批前闸：慢授权在途时并发启动的派发必须等闸 ⇒ 授权直删 pending 的在范围行（不经台账、不被批次收集）', async () => {
  await beforeEachTest();
  const q = makeFakeQueue();
  // 窗口 250ms：派发会进入收集窗口——闸必须先落，授权才能「直删优先于台账」
  const runtime = makeQueueRuntime({ ...OWNER_CFG, messages: { inbound: { byChannel: { qqbot: 250 } } } }, q);
  const laneKey = `qqbot:${ACCOUNT}:group:${GROUP}`;
  const xId = buildIngressQueueId(ACCOUNT, 'mX10');
  await q.queue.enqueue(buildIngressQueueId(ACCOUNT, 'mHead10b'), makePayload({ messageId: 'mHead10b', senderId: MEMBER_B, content: '你好Head', receivedAtMs: 999 }), { receivedAt: 999, laneKey });
  await q.queue.enqueue(xId, makePayload({ messageId: 'mX10', senderId: OWNER_A, content: '你好X', receivedAtMs: 1000 }), { receivedAt: 1000, laneKey });
  const headClaim = await claimRow(q, buildIngressQueueId(ACCOUNT, 'mHead10b'));
  // 慢授权（120ms）在途 ⇒ 闸举起；同时并发启动派发
  const sched = scheduleGroupAbortCancellation({
    payload: makePayload({ messageId: 'mStop10b', senderId: OWNER_A, content: 'stop', abortPending: true, receivedAtMs: 1002 }),
    runtime,
    accountId: ACCOUNT,
    queue: q.queue,
    resolveAuthorization: realAuthWithDelay(120),
  });
  assert.equal(isAbortGatePending(ACCOUNT, GROUP), true, '调度同步举闸');
  const dispatchDone = dispatchClaimedGroupEvent(headClaim!, makeLifecycle(q, laneKey) as never, makeHandle(q, runtime), undefined).then(
    (r) => r.kind,
    () => 'dispatch-failed',
  );
  const outcome = await sched;
  assert.equal(outcome?.cancelled, true, '组批前闸先落 ⇒ 授权快照里在范围行仍 pending ⇒ 直删（直删优先于台账）');
  assert.deepEqual(outcome?.cancelledRowIds, [xId]);
  assert.deepEqual(outcome?.ledgeredRowIds, [], '不经台账（组批前闸保证授权先于收集完成）');
  assert.ok(!q.claimCalls.includes(xId), '派发在闸后推进 ⇒ 在范围行不得被收集窗口领取');
  assert.ok(!q.rows.has(xId), '授权已直删');
  await dispatchDone;
  assert.equal(isAbortGatePending(ACCOUNT, GROUP), false, '闸门已释放');
  resetGroupAbortCancelStateForTest();
});

await test('9.11 派发前闸：中断在收集窗口内到达（经真实调度举闸）且授权晚于窗口 ⇒ 过滤点等台账写出 ⇒ 窗口内领取的行被取消', async () => {
  await beforeEachTest();
  const q = makeFakeQueue();
  // 窗口 150ms；授权 220ms ⇒ 无派发前闸时过滤点会先于台账写出运行（评审变异 M15 同款交错）
  const runtime = makeQueueRuntime({ ...OWNER_CFG, messages: { inbound: { byChannel: { qqbot: 150 } } } }, q);
  const laneKey = `qqbot:${ACCOUNT}:group:${GROUP}`;
  const xId = buildIngressQueueId(ACCOUNT, 'mX11');
  const stopPayload = makePayload({ messageId: 'mStop11', senderId: OWNER_A, content: 'stop', abortPending: true, receivedAtMs: 1002 });
  await q.queue.enqueue(buildIngressQueueId(ACCOUNT, 'mHead11'), makePayload({ messageId: 'mHead11', senderId: MEMBER_B, content: '你好Head', receivedAtMs: 999 }), { receivedAt: 999, laneKey });
  await q.queue.enqueue(xId, makePayload({ messageId: 'mX11', senderId: OWNER_A, content: '你好X', receivedAtMs: 1000 }), { receivedAt: 1000, laneKey });
  await q.queue.enqueue(buildIngressQueueId(ACCOUNT, 'mStop11'), stopPayload, { receivedAt: 1002, laneKey });
  const headClaim = await claimRow(q, buildIngressQueueId(ACCOUNT, 'mHead11'));
  const row = (id: string) => {
    const r = q.rows.get(id)!;
    return { id: r.id, payload: r.payload, receivedAt: r.receivedAt, laneKey: r.laneKey };
  };
  let scheduled = false;
  const baseLifecycle = makeLifecycle(q, laneKey);
  const lifecycle = {
    ...baseLifecycle,
    readLaneBacklog: async () => {
      if (!scheduled) {
        scheduled = true;
        // 中断在窗口内到达：走**真实调度入口**（fire-and-forget 举闸 + 慢授权
        // 220ms）——与现有「窗口内」用例直调 runner 不同，本用例经闸门（评审建议）。
        void scheduleGroupAbortCancellation({
          payload: stopPayload,
          runtime,
          accountId: ACCOUNT,
          queue: q.queue,
          resolveAuthorization: realAuthWithDelay(220),
        });
        return [row(xId)] as never; // 窗口收集把 X 领进本批
      }
      return [row(buildIngressQueueId(ACCOUNT, 'mStop11'))] as never; // 中断行可见 ⇒ 分界，结束收集
    },
  };
  const handle = makeHandle(q, runtime);
  // 派发链落点随幂等守卫可用性而异（CI resolve / 沙箱 reject）——环境副产物
  // 不是被测行为 ⇒ 只收口等待；关键断言（过滤点以自己 token 结算窗口内领取
  // 的 X、台账结算后清除、闸门释放）在两种环境下都执行。
  await dispatchClaimedGroupEvent(headClaim!, lifecycle as never, handle, undefined).catch(() => undefined);
  assert.ok(!q.rows.has(xId), '派发前闸保证台账先写 ⇒ 过滤点以自己的 token 结算窗口内领取的 X');
  assert.equal(isRowCancelledByAbort(xId), false, '台账条目结算后清除');
  assert.equal(isAbortGatePending(ACCOUNT, GROUP), false, '闸门已释放');
  await delay(280); // 收尾：慢授权续体彻底结束，避免跨测试副作用
  resetGroupAbortCancelStateForTest();
});

await test('9.12 授权后队列读悬挂 ⇒ 有界超时折算 cancel-error：一行不删、闸门释放', async () => {
  await beforeEachTest();
  const q = makeFakeQueue();
  const runtime = makeQueueRuntime(OWNER_CFG, q);
  await q.queue.enqueue(buildIngressQueueId(ACCOUNT, 'mHang12'), makePayload({ messageId: 'mHang12', senderId: OWNER_A, content: '你好H', receivedAtMs: 1000 }), { receivedAt: 1000, laneKey: 'L' });
  // 队列读永不结算（悬挂形态）：只能靠读超时折算 fail-closed——悬挂不得把
  // 闸门拖到每批等闸硬上限（终审低风险项）
  const hangingQueue = {
    listUnsettled: () => new Promise<never>(() => {}),
    listPending: async () => new Promise<never>(() => {}),
    listClaims: async () => new Promise<never>(() => {}),
  } as unknown as ChannelIngressQueue<QQBotIngressPayload>;
  const sched = scheduleGroupAbortCancellation({
    payload: makePayload({ messageId: 'mStopHang12', senderId: OWNER_A, content: 'stop', abortPending: true, receivedAtMs: 1001 }),
    runtime,
    accountId: ACCOUNT,
    queue: hangingQueue,
    resolveAuthorization: realAuthWithDelay(10),
    queueReadTimeoutMs: 120,
  });
  const outcome = await sched;
  assert.equal(outcome?.evaluated, true);
  assert.equal(outcome?.cancelled, false);
  assert.equal(outcome?.reason, 'cancel-error', '读悬挂 ⇒ 超时按读失败外抛，调度器折算 fail-closed');
  assert.ok(q.rows.has(buildIngressQueueId(ACCOUNT, 'mHang12')), '一行不删');
  assert.equal(isAbortGatePending(ACCOUNT, GROUP), false, '闸门已释放（悬挂的队列读不得拖住闸门）');
  resetGroupAbortCancelStateForTest();
});

// ── 汇总 ─────────────────────────────────────────────────────────────

console.log(`\n${passed} passed, ${failed} failed${failedTests.length ? `：${failedTests.join('；')}` : ''}`);
if (failed > 0) process.exit(1);
