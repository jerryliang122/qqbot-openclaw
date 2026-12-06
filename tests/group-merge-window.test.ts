/**
 * 合批窗口解析（features/group-merge-window.ts）回归测试
 *
 * 背景（评审：Sourcery 三条意见，同一根因 = enqueue 路径上的动态 import + await）：
 * 窗口解析此前在 `group-merge.ts` 里「先 await 动态 import ingress-batcher 再注册」，
 * 引出三个问题；修法是把实现下沉到无环共享模块 `group-merge-window.ts`，
 * enqueue 路径零 await、零动态 import。本文件锁定：
 *
 * 1. **单一事实源**：`ingress-batcher` 导出的 `resolveGroupMergeWindowMs` 与
 *    新模块的导出是**同一个函数对象**（不是各写一份），且三种情形（未配置⇒0 /
 *    超上限⇒60s / 异常⇒0）两处产物逐字相等；
 * 2. **失败模式 1**（回退消息停止派发）：窗口解析抛错 ⇒ 回落 0，消息仍被派发
 *    （busy 群也逐条直发，不静默丢失）；
 * 3. **失败模式 2**（空闲转换绕过合批）：busy 期间到达的消息在入队**同步段**
 *    完成注册——不存在「注册前 await」，空闲转换无法让其绕过缓冲；
 * 4. **失败模式 3**（到达戳捕获过晚）：`ctx.receivedAt` 缺失时，本地到达戳在
 *    入队同步段捕获（Date.now 探针），并发入队按到达序合并。
 *
 * 运行方式: npx tsx tests/group-merge-window.test.ts
 */
import assert from 'node:assert/strict';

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

/** 框架 debouncer 的 flush timer 是 unref() 的，等待依赖它的 promise 时挂心跳 */
async function keepAlive<T>(p: Promise<T>): Promise<T> {
  const heartbeat = setInterval(() => {}, 50);
  try {
    return await p;
  } finally {
    clearInterval(heartbeat);
  }
}

// ── 真实模块 ──

const {
  enqueueGroupInboundMessage,
  resetGroupMergeStateForTest,
} = await import('../src/features/group-merge.ts');
const { resolveGroupMergeWindowMs, MAX_GROUP_MERGE_WINDOW_MS } = await import(
  '../src/features/group-merge-window.ts'
);
const { resolveGroupMergeWindowMs: fromBatcher } = await import('../src/features/ingress-batcher.ts');
const { _resetAdaptersCache } = await import('../src/adapter/resolve.ts');
const { isGroupBusy, resetGroupBusyStateForTests } = await import('../src/features/group-session-busy.ts');
const { registerGateway } = await import('../src/outbound/outbound-service.ts');

// ── 测试基础设施（对齐 group-merge.test.ts）──

interface CapturedInbound {
  params: any;
  ingest: any;
}

/** 框架合批窗口（毫秒）——**合批窗口的唯一来源** */
const FRAMEWORK_MERGE_WINDOW_MS = 1000;

function makeFrameworkCfg(windowMs?: number): Record<string, unknown> {
  if (windowMs === undefined) return {};
  return { messages: { inbound: { byChannel: { qqbot: windowMs } } } };
}

function makeFakeRuntime(
  captured: CapturedInbound[],
  hang?: Promise<void>,
  frameworkCfg: Record<string, unknown> = makeFrameworkCfg(FRAMEWORK_MERGE_WINDOW_MS),
) {
  return {
    version: 'test',
    channel: {
      inbound: {
        run: async (params: any) => {
          captured.push({ params, ingest: params.adapter.ingest({}) });
          const resolved = params.adapter.resolveTurn?.(params.raw, {}, {});
          try {
            await resolved?.runDispatch?.();
          } catch {
            /* dispatchReply 抛错由 dispatchToOpenClaw 自行处理 */
          }
          if (hang) await hang;
          return { dispatched: true };
        },
        buildContext: (params: any) => ({ ...params, __built: true }),
      },
      reply: {
        dispatchReplyWithBufferedBlockDispatcher: (params: any) => {
          params?.replyOptions?.turnAdoptionLifecycle?.onAdopted?.();
          return { queuedFinal: true, counts: { final: 1 } };
        },
      },
      routing: {
        resolveAgentRoute: (params: any) => ({
          sessionKey: `qqbot:test:group:${params.peer.id}`,
          accountId: params.accountId,
          agentId: 'default',
        }),
      },
      session: {
        resolveStorePath: () => '',
        recordInboundSession: async () => {},
      },
    },
    // 框架配置快照：合批窗口从这里解析（`resolveInboundDebounceMs(cfg,'qqbot')`）
    config: { current: () => frameworkCfg },
  } as any;
}

function installFakeGateway() {
  const gw = {
    sendText: async () => ({ id: 'out-1', timestamp: Date.now() }),
    sendMedia: async () => ({ id: 'media-out' }),
  } as any;
  registerGateway('test-account', gw);
}

let msgSeq = 0;

function makeGroupMsgAndCtx(overrides: {
  content?: string;
  senderId?: string;
  groupId?: string;
  mentioned?: boolean;
  timestamp?: string;
  /** 本地到达时刻（SDK 打的戳）；不传 = 缺失 ⇒ 走构造时刻回落 */
  receivedAt?: number;
} = {}) {
  msgSeq += 1;
  const senderId = overrides.senderId ?? 'USER_A';
  const groupId = overrides.groupId ?? 'GROUP_X';
  const msg = {
    kind: 'group',
    messageId: `g-msg-${msgSeq}`,
    content: overrides.content ?? '',
    senderId,
    senderName: senderId,
    attachments: [],
    replyTarget: { scope: 'group', targetId: groupId },
    mentions: [],
    timestamp: overrides.timestamp ?? new Date().toISOString(),
    raw: {},
  } as any;
  const ctx = {
    state: { mention: { wasMentioned: overrides.mentioned === true, implicit: false } },
    message: { content: msg.content },
    signal: undefined,
    ...(overrides.receivedAt !== undefined ? { receivedAt: overrides.receivedAt } : {}),
  } as any;
  return { msg, ctx };
}

function makeAccount(): any {
  return {
    accountId: 'test-account',
    appId: 'x',
    config: {
      deliverDebounce: { enabled: false },
      streaming: false,
    },
  };
}

function setupScenario(opts: {
  hang?: Promise<void>;
  frameworkCfg?: Record<string, unknown>;
} = {}) {
  resetGroupMergeStateForTest();
  resetGroupBusyStateForTests();
  _resetAdaptersCache();
  installFakeGateway();
  const captured: CapturedInbound[] = [];
  const runtime = makeFakeRuntime(captured, opts.hang, opts.frameworkCfg ?? makeFrameworkCfg(FRAMEWORK_MERGE_WINDOW_MS));
  return { account: makeAccount(), runtime, captured };
}

function fire(scenario: { account: any; runtime: any }, mc: { msg: any; ctx: any }): Promise<boolean> {
  return enqueueGroupInboundMessage(mc.ctx, mc.msg, scenario.account, scenario.runtime);
}

// ── 1. 单一事实源 ──

group('单一事实源：ingress-batcher 导出与新模块是同一份实现');

await test('两处导出是同一个函数对象（不是各写一份）', () => {
  assert.equal(fromBatcher, resolveGroupMergeWindowMs,
    'ingress-batcher 的 resolveGroupMergeWindowMs 必须就是 group-merge-window 的导出（re-export，不是复制）');
});

/** 最小假 runtime：resolver 只经过 getConfig（config.current） */
function makeWindowRuntime(cfg: Record<string, unknown> | (() => Record<string, unknown>)) {
  return {
    version: 'test',
    config: { current: typeof cfg === 'function' ? cfg : () => cfg },
  } as any;
}

await test('三种情形下两处导出的产物逐字相等（未配置⇒0 / 超上限⇒60s / 异常⇒0）', () => {
  const cases: Array<[string, ReturnType<typeof makeWindowRuntime>, number]> = [
    ['未配置⇒0', makeWindowRuntime({}), 0],
    ['超上限⇒60s', makeWindowRuntime({ messages: { inbound: { byChannel: { qqbot: 120_000 } } } }), MAX_GROUP_MERGE_WINDOW_MS],
    ['异常⇒0', makeWindowRuntime(() => { throw new Error('config store unavailable'); }), 0],
  ];
  for (const [name, rt, expected] of cases) {
    _resetAdaptersCache();
    const viaWindow = resolveGroupMergeWindowMs(rt);
    _resetAdaptersCache();
    const viaBatcher = fromBatcher(rt);
    assert.equal(viaWindow, expected, `${name}: 新模块产物应为 ${expected}，实际 ${viaWindow}`);
    assert.equal(viaBatcher, viaWindow, `${name}: 两处导出的产物必须逐字相等（${viaBatcher} vs ${viaWindow}）`);
  }
});

await test('窗口契约：全局 debounceMs 回落键同样受 60s 上限；非法值与缺席 config 面回落 0', () => {
  _resetAdaptersCache();
  assert.equal(
    resolveGroupMergeWindowMs(makeWindowRuntime({ messages: { inbound: { debounceMs: 120_000 } } })),
    MAX_GROUP_MERGE_WINDOW_MS,
    'fallback 键（messages.inbound.debounceMs）同样封顶 60s',
  );
  _resetAdaptersCache();
  assert.equal(
    resolveGroupMergeWindowMs(makeWindowRuntime({ messages: { inbound: { byChannel: { qqbot: -5 } } } })),
    0,
    '负数 ⇒ 0',
  );
  _resetAdaptersCache();
  assert.equal(
    resolveGroupMergeWindowMs(makeWindowRuntime({ messages: { inbound: { byChannel: { qqbot: Number.NaN } } } })),
    0,
    'NaN ⇒ 0',
  );
  _resetAdaptersCache();
  assert.equal(
    resolveGroupMergeWindowMs({ version: 'test', config: {} } as any),
    0,
    'config 面缺席（getConfig 不可用）⇒ 0',
  );
});

// ── 2. 失败模式 1：窗口解析不可用 ⇒ 消息仍被派发 ──

group('失败模式1：窗口解析抛错 ⇒ 回落 0，群消息不静默丢失');

await test('config.current 抛错 ⇒ 入队成功，busy 群的消息仍被派发（不静默丢失）', async () => {
  let release!: () => void;
  const hang = new Promise<void>((r) => { release = r; });
  const scenario = setupScenario({ hang });

  // 起手：正常 runtime，turn 挂起 ⇒ 群 busy
  const pa = fire(scenario, makeGroupMsgAndCtx({ content: '起手', senderId: 'UA', mentioned: true }));
  await sleep(30);
  assert.equal(scenario.captured.length, 1, '起手消息应已 dispatch');
  assert.equal(isGroupBusy('test-account', 'GROUP_X'), true, '前提：群应处于 busy');

  // 窗口解析不可用的 runtime：config.current **仅窗口解析那一次调用**抛错
  // （确定性：enqueue 同步段第 1 次调用是 cfg 快照，第 2 次正是
  // resolveGroupMergeWindowMs 内部那次；之后的调用恢复正常——dispatch 链路
  // 的合法配置读取不受影响，模拟的是「一次短暂解析失败」，
  // 旧实现的问题正是把一次失败永久缓存成 rejected promise）
  let cfgCalls = 0;
  const brokenRuntime = {
    ...scenario.runtime,
    config: {
      current: () => {
        cfgCalls += 1;
        if (cfgCalls === 2) throw new Error('config store transient failure');
        return makeFrameworkCfg(FRAMEWORK_MERGE_WINDOW_MS);
      },
    },
  } as any;

  const b = makeGroupMsgAndCtx({ content: '解析坏了也要发', senderId: 'UB' });
  const handled = await keepAlive(enqueueGroupInboundMessage(b.ctx, b.msg, scenario.account, brokenRuntime));
  assert.equal(handled, true, '入队必须成功（窗口解析失败不得让入队失败/reject）');
  await sleep(30);
  assert.ok(cfgCalls >= 2, `前提：窗口解析确实走到抛错分支（cfg 调用 ${cfgCalls} 次）`);

  // serializeImmediate 保序：B 的立即冲刷排在 A 在途 flush 的 lane 任务链之后，
  // turn 释放后发出——旧实现（cached rejected promise）里 B 会在 enqueue 处
  // reject、被 gateway catch 吞掉，**永远**发不出来；新实现只延迟、不丢失。
  release();
  await keepAlive(pa);
  await keepAlive(sleep(120));

  assert.equal(scenario.captured.length, 2, 'busy 群的消息必须已被派发（不得滞留/丢失）');
  const lastBody = scenario.captured[1]!.ingest.textForAgent;
  assert.ok(lastBody.includes('解析坏了也要发'), `消息正文必须已投出：${lastBody}`);
  assert.ok(!lastBody.includes('[消息 1/'), '窗口回落 0 ⇒ 该条逐条直发（不合批、无分节头）');
});

// ── 3. 失败模式 2：注册在入队同步段完成，空闲转换无法绕过合批 ──

group('失败模式2：busy 期间到达的消息入队即注册（不得被单独派发）');

await test('busy 期间入队返回后消息已在缓冲区，turn 结束后进合并批', async () => {
  let release!: () => void;
  const hang = new Promise<void>((r) => { release = r; });
  const scenario = setupScenario({ hang });

  const pa = fire(scenario, makeGroupMsgAndCtx({ content: '起手', senderId: 'UA', mentioned: true }));
  await sleep(30);
  assert.equal(scenario.captured.length, 1, '起手消息应已 dispatch');

  // busy 期间到达：若注册被任何 await 推迟（旧实现），空闲转换会让该消息
  // 绕过缓冲单独直发；固定实现必须在入队同步段完成注册 ⇒ 入队返回后仍 1 次 dispatch
  const b = makeGroupMsgAndCtx({ content: '忙时到达一', senderId: 'UB' });
  const c = makeGroupMsgAndCtx({ content: '忙时到达二', senderId: 'UC' });
  await keepAlive(fire(scenario, b));
  await keepAlive(fire(scenario, c));
  assert.equal(scenario.captured.length, 1, 'busy 期间入队返回后不得已被单独派发（必须已注册进缓冲）');

  release();
  await keepAlive(pa);
  await keepAlive(sleep(120));

  assert.equal(scenario.captured.length, 2, 'turn 结束后应一次性冲刷合并批');
  const body = scenario.captured[1]!.ingest.textForAgent;
  assert.ok(body.includes('忙时到达一') && body.includes('忙时到达二'), `两条都应在合并批里：${body}`);
});

// ── 4. 失败模式 3：到达戳在入队同步段捕获，排序按到达序 ──

group('失败模式3：receivedAt 缺失 ⇒ 戳在入队同步段捕获，排序按到达序');

await test('receivedAt 缺失时，入队调用的同步段内已捕获本地到达戳（Date.now 探针）', async () => {
  const scenario = setupScenario();
  // 暖一条（带 receivedAt，避免 debouncer 首建的噪声混进探针）
  const warm = makeGroupMsgAndCtx({ content: '暖场', senderId: 'UW', mentioned: true, receivedAt: 1 });
  await keepAlive(fire(scenario, warm));
  assert.equal(scenario.captured.length, 1);

  const noStamp = makeGroupMsgAndCtx({ content: '无戳', senderId: 'UN' });
  const realNow = Date.now;
  let syncCalls = 0;
  let p: Promise<boolean>;
  try {
    Date.now = () => { syncCalls += 1; return realNow(); };
    // 调用的同步段：到本行返回为止（实现若在注册前 await，戳不可能已捕获）
    p = enqueueGroupInboundMessage(noStamp.ctx, noStamp.msg, scenario.account, scenario.runtime);
  } finally {
    Date.now = realNow;
  }
  const stampsDuringSync = syncCalls;
  await keepAlive(p);
  assert.ok(
    stampsDuringSync >= 1,
    `本地到达戳必须在入队同步段捕获（同步段 Date.now 调用 ${stampsDuringSync} 次）——` +
    '晚于 await 捕获会让并发入队按恢复顺序而非到达时刻打戳',
  );
});

await test('receivedAt 缺失的并发入队按到达序合并（戳 = 入队时刻，不是恢复时刻）', async () => {
  let release!: () => void;
  const hang = new Promise<void>((r) => { release = r; });
  const scenario = setupScenario({ hang });

  const pa = fire(scenario, makeGroupMsgAndCtx({ content: '起手', senderId: 'UA', mentioned: true }));
  await sleep(30);

  // A 无 SDK 戳（缺失 ⇒ 入队同步段用构造时刻兜底）；B 带显式更晚的 SDK 戳。
  // 排序权威 = 本地到达时刻：A 的戳早于 B ⇒ 冲刷顺序必须 A → B。
  const stampBase = Date.now();
  const a = makeGroupMsgAndCtx({ content: '先到无戳', senderId: 'UB' });
  const b = makeGroupMsgAndCtx({ content: '后到有戳', senderId: 'UC', receivedAt: stampBase + 5_000 });
  await fire(scenario, a);
  await fire(scenario, b);
  await sleep(20);

  release();
  await keepAlive(pa);
  await keepAlive(sleep(120));

  assert.equal(scenario.captured.length, 2, `expected 2 dispatches, got ${scenario.captured.length}`);
  const body = scenario.captured[1]!.ingest.textForAgent;
  const idxA = body.indexOf('先到无戳');
  const idxB = body.indexOf('后到有戳');
  assert.ok(idxA >= 0 && idxB >= 0, `批次缺成员：${body}`);
  assert.ok(idxA < idxB, `无戳消息（入队同步段打戳）应排在带更晚 SDK 戳的消息之前：${body}`);
});

// ── 汇总 ──

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.log('失败用例：');
  for (const name of failedTests) console.log(`  - ${name}`);
  process.exit(1);
}
