/**
 * 端到端集成回归（issue #263 任务 D）——贯穿「入站事件 → 门控/清洗 → 插件入队 →
 * 框架提交」的跨模块行为断言（无静态源码匹配）。
 *
 * 与单模块测试（A `command-intake` / B `c2c-abort-cancel` / C `group-abort-cancel`）
 * 的分工：这里只覆盖**组合面**——
 * 1. 私聊与群聊的普通命令保序（普通消息与命令交替到达：提交次序与次数正确，
 *    无重复投递、无吞命令）；
 * 2. 动态注册 / 未知命令不被拦截、不被重复投递（插件不自建执行白名单）；
 * 3. `/new`、`/reset`、`/reset soft` 按普通命令交给核心：插件不清积压、
 *    不改会话键、不自建会话；
 * 4. 中断路径端到端：私聊「A、B、中断、C」与群聊「甲 A、乙 B、甲中断、甲 C」
 *    的提交集合与次数（跨模块贯穿，复用 B/C 的真实管线入口）；
 * 5. 未授权 / 授权异常 ⇒ 一条消息都不取消（fail-closed）；
 * 6. 框架收到的消息与插件取消结果**一致**（无「先执行后取消」的误判）；
 * 7. 回复侧：`/help`、`/commands`、`/status`、`/model`、`/models`、`/usage`
 *    被完整转交——**只断言到插件转交面**（textForCommands / ctxPayload / route），
 *    无 QQ 凭据 ⇒ 核心回复内容不在本文件验证范围。
 *
 * 群聊链路走真实 `enqueueDurableGroupInbound`（载荷冻结 bypass/abortPending）
 * + 真实组批器 `dispatchClaimedGroupEvent`；私聊链路走真实
 * `enqueueC2CInboundMessage`（防抖 + 台账 + 旁路）。框架提交点用 runtime 桩
 * 观测（`adapter.ingest` + `resolveTurn` 的 route/ctxPayload）。
 *
 * 运行方式: npx tsx tests/integration-e2e-263.test.ts
 */
import assert from 'node:assert/strict';
import type { PluginRuntime } from 'openclaw/plugin-sdk';
import type { ChannelIngressQueue, ChannelIngressQueueRecord } from 'openclaw/plugin-sdk/channel-outbound';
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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 框架 debouncer 的 flush timer 是 unref 的：裸进程等 flush 需挂 ref 心跳 */
async function keepAlive<T>(p: Promise<T>): Promise<T> {
  const heartbeat = setInterval(() => {}, 50);
  try {
    return await p;
  } finally {
    clearInterval(heartbeat);
  }
}

async function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} 超时（${ms}ms）未结束`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ── 真实模块 ──

const { enqueueC2CInboundMessage, resetC2CInboundDebouncersForTest } = await import('../src/features/inbound-debounce.ts');
const { registerGateway } = await import('../src/outbound/outbound-service.ts');
const { resetC2CAbortLedgerForTest } = await import('../src/features/c2c-abort-ledger.ts');
const {
  buildIngressQueueId,
  enqueueDurableGroupInbound,
  resetIngressStateForTest,
} = await import('../src/features/ingress-queue.ts');
const {
  dispatchClaimedGroupEvent,
  resetIngressEffectGuardsForTest,
} = await import('../src/features/ingress-batcher.ts');
const {
  isAbortGatePending,
  resetGroupAbortCancelStateForTest,
} = await import('../src/features/group-abort-cancel.ts');
const { _resetAdaptersCache } = await import('../src/adapter/resolve.ts');
const { sharedState } = await import('../src/utils/shared-state.ts');

/**
 * 沙箱环境替身：SDK `createIngressEffectOnce` 依赖 plugin state database，
 * 本沙箱打不开（基线固有环境问题，见 ingress-batch / ingress-boundary 的
 * 已知失败）。端到端验证对象是命令 intake / 中断取消 / 组批 / 派发的**组合
 * 行为**，不是持久化幂等守卫本身（后者由 ingress-batch 套件覆盖）——因此经
 * `sharedState`（与 batcher 同一份进程级 Map）注入**内存版等价守卫**：
 * 单次执行语义一致（executed / 非 replayed），不削弱被测路径。
 */
const effectGuardsMap = sharedState<Map<string, { runOnce: (p: { run: () => Promise<unknown> }) => Promise<unknown> }>>(
  'ingressEffectGuards',
  () => new Map(),
);

function installInMemoryEffectGuard(accountId: string): void {
  effectGuardsMap.set(accountId, {
    runOnce: async ({ run }) => ({ kind: 'executed', value: await run() }),
  });
}

// ── 框架提交观测桩 ─────────────────────────────────────────────────────

/** 一次框架提交的观测面（插件转交内容 + 路由 + 授权事实） */
interface FrameworkSubmission {
  /** ingest id（= 平台 messageId） */
  id: string;
  /** 规范化命令正文（框架 textForCommands 的唯一来源） */
  textForCommands: string;
  textForAgent: string;
  rawText: string;
  /** 路由会话键（routed 路径 core 用它定 store） */
  sessionKey?: string;
  /** 框架可见的命令授权结论 */
  commandAuthorized?: boolean;
  /** 交给核心的规范化命令正文（buildInboundContext 入参 message.commandBody） */
  commandBody?: string;
}

interface RuntimeWire {
  cfg?: Record<string, unknown>;
  captured: FrameworkSubmission[];
}

/**
 * 带框架提交观测的 runtime：`channel.inbound.buildContext` 捕获插件传给框架的
 * ctxPayload 入参（route / access.commands / message.commandBody），
 * `channel.inbound.run` 捕获 ingest 的转交文本（textForCommands 等），
 * 随后模拟 core 的 routed 派发（调 onAdopted）。`dispatch` 必须存在——
 * dispatchToOpenClaw 要求 inboundRun / inbound.dispatch 都可用；
 * `buildContext` 同理（ctxPayload 由框架原语构建）。
 */
function makeObservingRuntime(wire: RuntimeWire, extra: {
  state?: Record<string, unknown>;
  accountId?: string;
} = {}): PluginRuntime {
  const accountId = extra.accountId ?? 'e2e-account';
  const pendingCtx = new Map<string, any>();
  const dispatchTurn = async (params: any) => {
    params?.replyOptions?.turnAdoptionLifecycle?.onAdopted?.();
    return { queuedFinal: true, counts: { final: 1 } };
  };
  return {
    version: '2026.12.22',
    ...(extra.state ? { state: extra.state } : {}),
    channel: {
      inbound: {
        dispatch: dispatchTurn,
        // 框架原语：构建 ctxPayload（core buildChannelInboundEventContextValue 的桩）
        buildContext: (params: any) => {
          pendingCtx.set(String(params?.messageId), params);
          return { ...params };
        },
        run: async (params: any) => {
          const ing = params.adapter.ingest({});
          const resolved = params.adapter.resolveTurn?.(params.raw, {}, {});
          const plan = resolved && typeof resolved.then === 'function' ? await resolved : resolved;
          const ctxPayload = pendingCtx.get(String(ing.id));
          pendingCtx.delete(String(ing.id));
          wire.captured.push({
            id: String(ing.id),
            textForCommands: String(ing.textForCommands ?? ''),
            textForAgent: String(ing.textForAgent ?? ''),
            rawText: String(ing.rawText ?? ''),
            sessionKey: plan?.route?.sessionKey === undefined ? undefined : String(plan.route.sessionKey),
            commandAuthorized: ctxPayload?.access?.commands?.authorized,
            commandBody: ctxPayload?.message?.commandBody === undefined ? undefined : String(ctxPayload.message.commandBody),
          });
          plan.runDispatch = () => dispatchTurn(plan);
          await plan.runDispatch();
          return { dispatched: true };
        },
      },
      routing: {
        resolveAgentRoute: (params: any) => ({
          sessionKey: `agent:main:qqbot:${params.peer.kind === 'group' ? 'group' : 'direct'}:${params.peer.id}`,
          accountId: params.accountId,
          agentId: 'main',
        }),
      },
      session: {
        resolveStorePath: () => '',
        recordInboundSession: async () => {},
      },
    },
    config: { current: () => wire.cfg ?? {} },
  } as unknown as PluginRuntime;
}

// ── 私聊夹具（对齐 tests/c2c-abort-cancel.test.ts 的真实管线入口） ──────

function makeC2CAccount(accountId = 'e2e-account', inboundDebounce?: unknown): any {
  return {
    accountId,
    appId: 'x',
    config: {
      deliverDebounce: { enabled: false },
      streaming: false,
      ...(inboundDebounce !== undefined ? { inboundDebounce } : {}),
    },
  };
}

let msgSeq = 0;

function makeC2CMessage(overrides: { content?: string; senderId?: string } = {}) {
  msgSeq += 1;
  const senderId = overrides.senderId ?? 'e2e-user';
  const msg = {
    kind: 'c2c',
    messageId: `e2e-c2c-${msgSeq}`,
    content: overrides.content ?? '',
    senderId,
    senderName: 'E2EUser',
    attachments: [],
    replyTarget: { scope: 'c2c', targetId: senderId },
    mentions: [],
    timestamp: new Date().toISOString(),
    raw: {},
  } as any;
  const ctx = {
    state: {
      // 对齐 access-control 中间件：到达防抖器的消息都已放行（授权事实读
      // ctx.state，不凭空构造）
      channelAdmission: { admitted: true, reason: 'e2e-admitted' },
    },
    message: { content: msg.content, senderId: msg.senderId },
    signal: undefined,
  } as any;
  return { msg, ctx };
}

interface C2CScenario {
  account: any;
  runtime: PluginRuntime;
  captured: FrameworkSubmission[];
}

function setupC2C(opts: { debounceMs?: number; cfg?: Record<string, unknown>; accountId?: string } = {}): C2CScenario {
  resetC2CInboundDebouncersForTest();
  resetC2CAbortLedgerForTest();
  _resetAdaptersCache();
  const accountId = opts.accountId ?? 'e2e-account';
  registerGateway(accountId, {
    sendText: async () => ({ id: 'out-1', timestamp: Date.now() }),
    sendMedia: async () => ({ id: 'media-out' }),
  } as any);
  const captured: FrameworkSubmission[] = [];
  const runtime = makeObservingRuntime({ cfg: opts.cfg, captured }, { accountId });
  return { account: makeC2CAccount(accountId, opts.debounceMs !== undefined ? { debounceMs: opts.debounceMs } : undefined), runtime, captured };
}

function fireC2C(scenario: C2CScenario, m: { msg: any; ctx: any }): Promise<boolean> {
  return enqueueC2CInboundMessage(m.ctx, m.msg, scenario.account, scenario.runtime);
}

// ── 群聊夹具（对齐 tests/group-abort-cancel.test.ts 的真实管线入口） ────

const G_ACCOUNT = 'e2e-account';
const G_GROUP = 'e2e-group-openid';
const JIA = 'e2e-member-jia'; // 甲（owner）
const YI = 'e2e-member-yi'; // 乙（普通成员）

/** owner 配置：甲在 commands.ownerAllowFrom ⇒ 甲的命令与中断已授权 */
const OWNER_CFG = { commands: { ownerAllowFrom: [JIA] } };

function makeFakeQueue(options: { failPendingDelete?: boolean } = {}) {
  interface FakeRow {
    id: string;
    payload: Record<string, unknown>;
    receivedAt: number;
    laneKey: string;
    status: 'pending' | 'claimed' | 'completed';
    claim?: { token: string; ownerId: string; claimedAt: number };
  }
  const rows = new Map<string, FakeRow>();
  const claimCalls: string[] = [];
  const deleteCalls: string[] = [];
  let tokenSeq = 0;
  const snapshot = (r: FakeRow) => ({ ...r, claim: r.claim ? { ...r.claim } : undefined });
  const queue = {
    async enqueue(id: string, payload: Record<string, unknown>, opt?: { receivedAt?: number; laneKey?: string }) {
      if (rows.has(id)) return { kind: 'pending', duplicate: true, record: snapshot(rows.get(id)!) };
      const row: FakeRow = {
        id,
        payload,
        receivedAt: opt?.receivedAt ?? (payload.receivedAtMs as number),
        laneKey: opt?.laneKey ?? '',
        status: 'pending',
      };
      rows.set(id, row);
      return { kind: 'accepted', duplicate: false, record: snapshot(row) };
    },
    async claim(id: string, opt?: { ownerId?: string }) {
      claimCalls.push(id);
      const row = rows.get(id);
      if (!row || row.status !== 'pending') return null;
      row.status = 'claimed';
      row.claim = { token: `tok-${++tokenSeq}`, ownerId: opt?.ownerId ?? 'owner-e2e', claimedAt: Date.now() };
      return snapshot(row);
    },
    async delete(idOrClaim: string | { id: string; claim?: { token: string } }) {
      const id = typeof idOrClaim === 'string' ? idOrClaim : idOrClaim.id;
      deleteCalls.push(id);
      const row = rows.get(id);
      if (!row) return false;
      if (options.failPendingDelete && typeof idOrClaim === 'string' && row.status === 'pending') return false;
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
    async listPending(): Promise<Array<ChannelIngressQueueRecord<never>>> {
      return [...rows.values()].filter((r) => r.status === 'pending').map(snapshot) as never;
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
  return { queue: queue as unknown as ChannelIngressQueue<never>, rows, claimCalls, deleteCalls };
}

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

function makeGroupRuntime(cfg: Record<string, unknown>, captured: FrameworkSubmission[], q: ReturnType<typeof makeFakeQueue>): PluginRuntime {
  const fakeDrain = makeFakeDrain();
  return makeObservingRuntime({ cfg, captured }, {
    state: {
      openChannelIngressQueue: () => q.queue,
      openChannelIngressDrain: () => fakeDrain.drain,
    },
  });
}

function makeGroupAccount(): any {
  return {
    accountId: G_ACCOUNT,
    enabled: true,
    appId: 'x',
    clientSecret: '',
    secretSource: 'config',
    markdownSupport: true,
    userAgentSuffix: '',
    config: {},
  };
}

function makeGroupCtx(content: string, receivedAt: number): MiddlewareContext {
  return {
    receivedAt,
    state: {
      mention: { wasMentioned: false, implicit: false },
      nameMentioned: false,
      channelAdmission: { admitted: true, reason: 'e2e-allowlist' },
    },
    message: { content },
  } as unknown as MiddlewareContext;
}

let gMsgSeq = 0;
/** 确定性单调到达戳：Date.now() 同毫秒碰撞会让到达序退化（组批合并不定） */
let gArrivalSeq = 1_000_000;

function makeGroupMsg(senderId: string, content: string): QQBotInboundMessage {
  gMsgSeq += 1;
  return {
    kind: 'group',
    messageId: `e2e-g-${gMsgSeq}`,
    content,
    senderId,
    senderName: senderId,
    attachments: [],
    mentions: [],
    timestamp: '2026-12-21T00:00:00+08:00',
    rawEventType: 'GROUP_MESSAGE_CREATE',
    replyTarget: { scope: 'group', targetId: G_GROUP },
  } as unknown as QQBotInboundMessage;
}

/** 经真实 enqueueDurableGroupInbound 入队一条群消息；返回平台 messageId */
async function enqueueGroup(wire: { runtime: PluginRuntime }, params: {
  senderId: string;
  content: string;
}): Promise<{ result: 'handled' | 'not_applicable'; messageId: string }> {
  const msg = makeGroupMsg(params.senderId, params.content);
  const result = await enqueueDurableGroupInbound({
    ctx: makeGroupCtx(params.content, gArrivalSeq++),
    msg,
    account: makeGroupAccount(),
    runtime: wire.runtime,
  });
  return { result, messageId: msg.messageId as string };
}

function makeLifecycle(q: ReturnType<typeof makeFakeQueue>, laneKey: string) {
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

function makeHandle(q: ReturnType<typeof makeFakeQueue>, runtime: PluginRuntime) {
  return {
    accountId: G_ACCOUNT,
    runtime,
    queue: q.queue,
    drain: makeFakeDrain().drain,
    ownerId: 'owner-e2e',
    log: undefined,
    wake: () => {},
    stop: () => {},
  };
}

const laneKeyOf = () => `qqbot:${G_ACCOUNT}:group:${G_GROUP}`;

/** 按到达序逐行领取并派发（模拟 drain 的逐轮循环，直到没有 pending 行） */
async function drainAllPending(q: ReturnType<typeof makeFakeQueue>, runtime: PluginRuntime): Promise<number> {
  installInMemoryEffectGuard(G_ACCOUNT);
  const laneKey = laneKeyOf();
  let rounds = 0;
  for (let i = 0; i < 16; i++) {
    const head = [...q.rows.values()]
      .filter((r) => r.status === 'pending' && r.laneKey === laneKey)
      .sort((a, b) => a.receivedAt - b.receivedAt)[0];
    if (!head) break;
    const claim = await q.queue.claim(head.id, { ownerId: 'owner-e2e' });
    if (!claim) break;
    rounds += 1;
    await dispatchClaimedGroupEvent(claim as never, makeLifecycle(q, laneKey) as never, makeHandle(q, runtime) as never, undefined);
  }
  return rounds;
}

/** 等群聊中断授权调度收尾（闸门落定 + 队列稳定） */
async function waitGroupAbortSettled(q: ReturnType<typeof makeFakeQueue>): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (!isAbortGatePending(G_ACCOUNT, G_GROUP)) {
      await sleep(20);
      if (!isAbortGatePending(G_ACCOUNT, G_GROUP)) return;
    }
    await sleep(10);
  }
  throw new Error('群聊中断授权调度 2s 内未落闸');
}

function resetAll() {
  resetIngressStateForTest();
  resetGroupAbortCancelStateForTest();
  resetIngressEffectGuardsForTest();
  installInMemoryEffectGuard(G_ACCOUNT);
  resetC2CInboundDebouncersForTest();
  resetC2CAbortLedgerForTest();
  _resetAdaptersCache();
}

// ── 1. 私聊保序：普通消息与命令交替 ──────────────────────────────────

group('1. 私聊保序：普通消息与命令交替到达');

await test('A、/status、B、/help 交替 ⇒ 4 次提交、到达序提交、无重复无吞', async () => {
  resetAll();
  const W = 120;
  const s = setupC2C({ debounceMs: W });
  const a = makeC2CMessage({ content: 'A 内容' });
  const st = makeC2CMessage({ content: '/status' });
  const b = makeC2CMessage({ content: 'B 内容' });
  const hp = makeC2CMessage({ content: '/help' });

  const pA = fireC2C(s, a);
  await sleep(20);
  const pSt = fireC2C(s, st);
  await sleep(20);
  const pB = fireC2C(s, b);
  await sleep(20);
  const pHp = fireC2C(s, hp);
  await keepAlive(withTimeout(Promise.all([pA, pSt, pB, pHp]), 5000, '交替入队'));

  assert.equal(s.captured.length, 4, `应提交 4 次，实际 ${s.captured.length}：${JSON.stringify(s.captured.map((c) => c.textForCommands))}`);
  const texts = s.captured.map((c) => c.textForCommands);
  assert.deepEqual(texts, ['A 内容', '/status', 'B 内容', '/help'], '提交次序必须与到达序一致');
  const ids = s.captured.map((c) => c.id);
  assert.equal(new Set(ids).size, ids.length, '每条消息恰好提交一次（无重复投递）');
});

// ── 2. 动态注册 / 未知命令：不拦截、不重复 ────────────────────────────

group('2. 动态注册 / 未知命令不被插件拦截');

await test('私聊未知命令与带参命令逐条转交、逐字保留（无白名单拦截）', async () => {
  resetAll();
  const s = setupC2C({ debounceMs: 60 });
  const cases = ['/foo', '/deploy prod --dry-run', '/model  fast  '];
  const fires: Array<Promise<boolean>> = [];
  for (const content of cases) {
    fires.push(fireC2C(s, makeC2CMessage({ content })));
    await sleep(10);
  }
  await keepAlive(withTimeout(Promise.all(fires), 5000, '未知命令入队'));

  assert.equal(s.captured.length, cases.length, `未知命令必须逐条转交 ${cases.length} 次，实际 ${s.captured.length}`);
  s.captured.forEach((c, i) => {
    const expected = cases[i]!.trim();
    assert.equal(c.textForCommands, expected, `第 ${i + 1} 条 textForCommands 必须逐字保留参数（去前导空白、保内部空白）`);
    assert.equal(c.commandBody, expected, 'ctxPayload.CommandBody 必须与 textForCommands 同源');
  });
  const ids = s.captured.map((c) => c.id);
  assert.equal(new Set(ids).size, ids.length, '无重复投递');
});

await test('群聊未知命令经持久化队列转交一次、正文逐字保留', async () => {
  resetAll();
  const q = makeFakeQueue();
  const captured: FrameworkSubmission[] = [];
  const runtime = makeGroupRuntime(OWNER_CFG, captured, q);
  assert.equal((await enqueueGroup({ runtime }, { senderId: JIA, content: '/unknown-cmd x  y' })).result, 'handled');
  const rounds = await drainAllPending(q, runtime);
  assert.equal(rounds, 1, '单条命令单独成轮');
  assert.equal(captured.length, 1, `恰好提交 1 次，实际 ${captured.length}`);
  assert.equal(captured[0]!.textForCommands, '/unknown-cmd x  y', '参数内部双空格必须逐字保留（不被改写）');
});

// ── 3. /new、/reset、/reset soft：普通命令交核心，插件不动会话 ────────

group('3. /new、/reset、/reset soft 按普通命令交给核心');

await test('私聊 /new 不清积压：窗口内 A、B 照常提交，/new 转交一次，会话键不变', async () => {
  resetAll();
  const W = 120;
  const s = setupC2C({ debounceMs: W, cfg: OWNER_CFG });
  const a = makeC2CMessage({ content: 'A 内容' });
  const b = makeC2CMessage({ content: 'B 内容' });
  const nw = makeC2CMessage({ content: '/new' });

  const pA = fireC2C(s, a);
  const pB = fireC2C(s, b);
  await sleep(20);
  const pNw = fireC2C(s, nw);
  await keepAlive(withTimeout(Promise.all([pA, pB, pNw]), 5000, '/new 场景入队'));

  // 插件不清积压：A、B 必须照常提交（/new 只是命令，不产生任何插件侧清理派发）
  const texts = s.captured.map((c) => c.textForCommands);
  assert.equal(s.captured.length, 2, `应提交 2 次（A+B 合并冲刷、/new），实际 ${s.captured.length}：${JSON.stringify(texts)}`);
  assert.ok(texts[0]!.includes('A 内容') && texts[0]!.includes('B 内容'), '第一条应是 A+B 的窗口冲刷');
  assert.equal(texts[1], '/new', '第二条是 /new 本身');
  const nwSub = s.captured[1]!;
  assert.equal(nwSub.commandBody, '/new', 'CommandBody 逐字保留');
  // 不改会话键：命令与普通消息同 peer ⇒ 同 sessionKey（插件不得注入自有键）
  assert.ok(nwSub.sessionKey, '框架必须拿到路由会话键');
  assert.ok(nwSub.sessionKey!.startsWith('agent:main:'), `会话键必须是框架文法，实际 ${nwSub.sessionKey}`);
  // 不自建会话：除窗口冲刷与 /new 外无任何额外派发（含插件自造的系统提示）
  assert.ok(s.captured.every((c) => !c.textForCommands.includes('session') || c.textForCommands === '/new'), '不得出现插件自造的会话操作派发');
});

await test('私聊 /reset 与 /reset soft 各转交一次、逐字保留', async () => {
  resetAll();
  const s = setupC2C({ debounceMs: 60 });
  const fires = ['/reset', '/reset soft'].map(async (content, i) => {
    const p = fireC2C(s, makeC2CMessage({ content }));
    await sleep(10);
    return p;
  });
  await keepAlive(withTimeout(Promise.all(fires), 5000, '/reset 入队'));
  assert.equal(s.captured.length, 2, `应转交 2 次，实际 ${s.captured.length}`);
  assert.deepEqual(s.captured.map((c) => c.textForCommands), ['/reset', '/reset soft'], '逐字保留（/reset soft 的参数不被截断）');
});

await test('群聊 /new 是批次分界：前批照发、/new 单独成轮、后续消息不丢', async () => {
  resetAll();
  const q = makeFakeQueue();
  const captured: FrameworkSubmission[] = [];
  const runtime = makeGroupRuntime(OWNER_CFG, captured, q);
  // 到达序：甲A(0) → 甲/new(1) → 甲C(2)
  await enqueueGroup({ runtime }, { senderId: JIA, content: '你好甲' });
  await enqueueGroup({ runtime }, { senderId: JIA, content: '/new' });
  await enqueueGroup({ runtime }, { senderId: JIA, content: '甲的后续' });
  const rounds = await drainAllPending(q, runtime);
  assert.equal(rounds, 3, `/new 是分界 ⇒ 3 轮（A、/new、C），实际 ${rounds} 轮`);
  assert.equal(captured.length, 3, `3 次框架提交，实际 ${captured.length}`);
  const texts = captured.map((c) => c.textForCommands);
  assert.equal(texts[0], '你好甲', '分界前的 A 照常提交');
  assert.equal(texts[1], '/new', '/new 单独成轮、逐字转交');
  assert.equal(texts[2], '甲的后续', '跨分界的 C 不被吞、不并入命令');
  const keys = captured.map((c) => c.sessionKey);
  assert.ok(keys.every((k) => k === keys[0]), '同群所有 turn 共享同一会话键（插件不改会话键）');
});

// ── 4. 中断端到端（跨模块贯穿） ──────────────────────────────────────

group('4. 中断端到端：提交集合与次数');

await test('私聊 A、B、中断、C（配置授权）⇒ 框架恰收到 [中断, C]', async () => {
  resetAll();
  const W = 120;
  // 授权走真实契约（无测试钩子）：cfg 名单含本发送者 ⇒ 授权 ⇒ 可取消
  const s = setupC2C({ debounceMs: W, cfg: { commands: { allowFrom: { qqbot: ['e2e-user'] } } } });
  const a = makeC2CMessage({ content: 'AAA 独有内容' });
  const b = makeC2CMessage({ content: 'BBB 独有内容' });
  const stop = makeC2CMessage({ content: '/stop' });
  const c = makeC2CMessage({ content: 'C 内容' });

  const pA = fireC2C(s, a);
  const pB = fireC2C(s, b);
  await sleep(20);
  const pStop = fireC2C(s, stop);
  await sleep(20);
  const pC = fireC2C(s, c);
  // 等待者全部结束（被取消项不得悬挂）
  await keepAlive(withTimeout(Promise.all([pA, pB, pStop, pC]), 5000, '私聊中断入队'));

  assert.equal(s.captured.length, 2, `应提交恰 2 次（中断、C），实际 ${s.captured.length}：${JSON.stringify(s.captured.map((x) => x.textForCommands))}`);
  assert.equal(s.captured[0]!.textForCommands, '/stop', '第一条是中断请求本身（旁路直转）');
  assert.equal(s.captured[1]!.textForCommands, 'C 内容', '中断之后的 C 保留并提交');
  const all = s.captured.map((c) => `${c.textForCommands}\n${c.textForAgent}`).join('\n');
  assert.ok(!all.includes('AAA 独有内容'), 'A 被取消 ⇒ 不得出现在任何框架提交');
  assert.ok(!all.includes('BBB 独有内容'), 'B 被取消 ⇒ 不得出现在任何框架提交');
  assert.equal(s.captured[0]!.id, stop.msg.messageId, '中断以自己的 messageId 提交（无重复投递）');
});

await test('私聊未授权（名单不含发送者）⇒ 一条都不取消，四条全部提交', async () => {
  resetAll();
  const W = 120;
  const s = setupC2C({ debounceMs: W, cfg: { commands: { allowFrom: { qqbot: ['someone-else'] } } } });
  const a = makeC2CMessage({ content: 'AAA 未授权内容' });
  const b = makeC2CMessage({ content: 'BBB 未授权内容' });
  const stop = makeC2CMessage({ content: '/stop' });
  const c = makeC2CMessage({ content: 'C 未授权内容' });

  const pA = fireC2C(s, a);
  const pB = fireC2C(s, b);
  await sleep(20);
  const pStop = fireC2C(s, stop);
  await sleep(20);
  const pC = fireC2C(s, c);
  await keepAlive(withTimeout(Promise.all([pA, pB, pStop, pC]), 5000, '私聊未授权入队'));

  const texts = s.captured.map((x) => x.textForCommands);
  // A+B 同窗口 ⇒ 合并为一次冲刷提交（一条派发含两条正文）；中断与 C 各一次
  assert.equal(s.captured.length, 3, `未授权 ⇒ 3 次派发（A+B 合并、stop、C），实际 ${s.captured.length}：${JSON.stringify(texts)}`);
  const joined = texts.join('\n');
  for (const t of ['AAA 未授权内容', 'BBB 未授权内容', '/stop', 'C 未授权内容']) {
    assert.ok(joined.includes(t), `「${t}」必须被提交（fail-closed 不取消）`);
  }
});

await test('群聊 甲A、乙B、甲中断、甲C（owner 授权）⇒ 只有甲的 A 被取消，框架收到 [乙B, 中断, 甲C]', async () => {
  resetAll();
  const q = makeFakeQueue();
  const captured: FrameworkSubmission[] = [];
  const runtime = makeGroupRuntime(OWNER_CFG, captured, q);
  const mA = (await enqueueGroup({ runtime }, { senderId: JIA, content: '甲A独有内容' })).messageId;
  const mB = (await enqueueGroup({ runtime }, { senderId: YI, content: '乙B独有内容' })).messageId;
  const mStop = (await enqueueGroup({ runtime }, { senderId: JIA, content: '/stop' })).messageId;
  const mC = (await enqueueGroup({ runtime }, { senderId: JIA, content: '甲C内容' })).messageId;

  // 入队后授权（真实调度）：等闸落定 ⇒ 甲A（同发送者、早于中断、未领取）被直删；
  // 乙B 是**另一发送者** ⇒ 不在甲的中断取消范围（发送者级范围）⇒ 保留
  await waitGroupAbortSettled(q);
  const pendingIds = [...q.rows.values()].filter((r) => r.status === 'pending').map((r) => String(r.payload.messageId));
  assert.deepEqual(
    [...pendingIds].sort(),
    [mB, mStop, mC].map(String).sort(),
    `取消范围只含甲自己的普通消息 ⇒ 剩余行应为乙B、中断行与甲C，实际 ${JSON.stringify(pendingIds)}`,
  );
  assert.ok(!q.rows.has(buildIngressQueueId(G_ACCOUNT, mA)), '甲A 行必须已从队列删除（未领取可删态）');

  // 框架提交：乙B（中断前但发送者不同）、中断行、甲C 逐行派发
  await drainAllPending(q, runtime);
  assert.equal(captured.length, 3, `框架应恰收到 3 次提交，实际 ${captured.length}：${JSON.stringify(captured.map((c) => c.textForCommands))}`);
  assert.equal(captured[0]!.textForCommands, '乙B独有内容', '乙B 不在甲的取消范围 ⇒ 照常提交');
  assert.equal(captured[1]!.textForCommands, '/stop', '第二轮提交中断请求');
  assert.equal(captured[2]!.textForCommands, '甲C内容', '第三轮提交甲C');
  const all = captured.map((c) => `${c.textForCommands}\n${c.textForAgent}`).join('\n');
  assert.ok(!all.includes('甲A独有内容'), '被取消的甲A不得提交（无「先执行后取消」）');
});

await test('群聊未授权（owner 名单不含甲）⇒ 0 删除、四行全部照常派发', async () => {
  resetAll();
  const q = makeFakeQueue();
  const captured: FrameworkSubmission[] = [];
  const runtime = makeGroupRuntime({ commands: { ownerAllowFrom: ['not-jia'] } }, captured, q);
  for (const [sender, content] of [
    [JIA, '甲A未授权内容'],
    [YI, '乙B未授权内容'],
    [JIA, '/stop'],
    [JIA, '甲C未授权内容'],
  ] as const) {
    await enqueueGroup({ runtime }, { senderId: sender, content });
  }
  await waitGroupAbortSettled(q);
  const pendingAfterAbort = [...q.rows.values()].filter((r) => r.status === 'pending').length;
  assert.equal(pendingAfterAbort, 4, `未授权 ⇒ 一行都不删，实际 pending=${pendingAfterAbort}`);
  await drainAllPending(q, runtime);
  // 到达序 [甲A, 乙B, stop(分界), 甲C]：甲A+乙B 合并为一轮、stop 分界单独成轮、甲C 一轮
  const texts = captured.map((c) => c.textForCommands);
  assert.equal(captured.length, 3, `3 轮派发（甲A+乙B 合并、stop 分界、甲C），实际 ${captured.length}：${JSON.stringify(texts)}`);
  const joined = captured.map((c) => `${c.textForCommands}\n${c.textForAgent}`).join('\n');
  for (const t of ['甲A未授权内容', '乙B未授权内容', '/stop', '甲C未授权内容']) {
    assert.ok(joined.includes(t), `「${t}」必须被提交（fail-closed）`);
  }
});

await test('群聊授权配置非法（allowFrom 非对象）⇒ fail-closed：0 删除、全部照常派发', async () => {
  resetAll();
  const q = makeFakeQueue();
  const captured: FrameworkSubmission[] = [];
  const runtime = makeGroupRuntime({ commands: { allowFrom: 'not-an-object' } }, captured, q);
  for (const [sender, content] of [
    [JIA, '甲A非法配置内容'],
    [JIA, '/stop'],
    [JIA, '甲C非法配置内容'],
  ] as const) {
    await enqueueGroup({ runtime }, { senderId: sender, content });
  }
  await waitGroupAbortSettled(q);
  const pendingAfterAbort = [...q.rows.values()].filter((r) => r.status === 'pending').length;
  assert.equal(pendingAfterAbort, 3, `配置非法 ⇒ fail-closed 一行不删，实际 pending=${pendingAfterAbort}`);
  await drainAllPending(q, runtime);
  const texts = captured.map((c) => c.textForCommands);
  assert.equal(captured.length, 3, `3 行全部提交，实际 ${captured.length}：${JSON.stringify(texts)}`);
  assert.ok(texts.includes('甲A非法配置内容') && texts.includes('甲C非法配置内容'), '普通消息不因配置非法被删');
});

// ── 5. 回复侧：命令完整转交（只断言到插件转交面） ────────────────────

group('5. 回复侧：/help /commands /status /model /models /usage 完整转交');

await test('六类命令逐条转交一次、逐字无截断、无重复回执（核心回复未验证——无 Gateway）', async () => {
  resetAll();
  const s = setupC2C({ debounceMs: 60 });
  const cases = [
    '/help',
    '/commands',
    '/status',
    '/model openai/gpt-5.2 --reasoning high',
    '/models',
    '/usage',
  ];
  const fires: Array<Promise<boolean>> = [];
  for (const content of cases) {
    fires.push(fireC2C(s, makeC2CMessage({ content })));
    await sleep(8);
  }
  await keepAlive(withTimeout(Promise.all(fires), 5000, '六类命令入队'));

  assert.equal(s.captured.length, cases.length, `每条命令恰好转交一次，实际 ${s.captured.length}`);
  s.captured.forEach((c, i) => {
    assert.equal(c.textForCommands, cases[i], `「${cases[i]}」必须逐字转交（不截断、不改写、保参数）`);
    assert.equal(c.rawText, cases[i], 'rawText 与命令正文一致（核心按同一份文本解析）');
  });
  const ids = s.captured.map((c) => c.id);
  assert.equal(new Set(ids).size, ids.length, '无重复回执（每 messageId 恰一次派发）');
});

await test('群聊 /status 与带参 /model 经持久化路径完整转交', async () => {
  resetAll();
  const q = makeFakeQueue();
  const captured: FrameworkSubmission[] = [];
  const runtime = makeGroupRuntime(OWNER_CFG, captured, q);
  await enqueueGroup({ runtime }, { senderId: JIA, content: '/status' });
  await enqueueGroup({ runtime }, { senderId: JIA, content: '/model openai/gpt-5.2 --reasoning high' });
  await drainAllPending(q, runtime);
  assert.equal(captured.length, 2, `两条命令各转交一次，实际 ${captured.length}`);
  assert.equal(captured[0]!.textForCommands, '/status');
  assert.equal(captured[1]!.textForCommands, '/model openai/gpt-5.2 --reasoning high', '带参命令逐字保留');
  assert.equal(captured[1]!.commandBody, '/model openai/gpt-5.2 --reasoning high', 'CommandBody 同源');
});

// ── 汇总 ─────────────────────────────────────────────────────────────

console.log(`\n${passed} passed, ${failed} failed${failedTests.length ? `：${failedTests.join('；')}` : ''}`);
if (failed > 0) process.exit(1);
