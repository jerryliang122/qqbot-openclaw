/**
 * C2C 入站防抖·排序权威 = 本地到达戳 回归测试（issue #156）
 *
 * 与群路径的同款缺陷（#144）：按 QQ 平台 `timestamp` 排序不可靠——它是
 * RFC3339、官方示例精度只到秒，官方文档不保证投递顺序 ⇒ 同秒多条无法
 * 用它定序；且附件下载在中间件链内，链尾时刻被下载耗时污染。按它排序
 * 会把合并分节顺序排错，且载体 `messageId`
 * （被动回复锚点）可能挂到并非最后到达的消息上。
 *
 * 修法（与群路径同源）：排序权威改为**本地到达戳**（`arrival-stamp.ts`
 * 单一事实源）——捕获（`captureLocalArrivalMs`）在构造 item 时同步完成
 * （任何 await 之前），优先 SDK `ctx.receivedAt`、缺失回落构造时刻；
 * 排序键（`localArrivalMs`）本地戳优先、平台 timestamp 仅最后回落。
 *
 * 覆盖：
 * 1. 核心场景（改前失败 / 改后通过）：平台 timestamp 与本地到达序相反 ⇒
 *    合并顺序与载体锚点按本地到达序；
 * 2. 按 `ctx.receivedAt` 排序：入队顺序与到达序相反时仍按 `ctx.receivedAt`
 *    排（集成层）；**捕获时机**（同步段、任何 await 之前）集成层测不出
 *    ——ctx 上是固定值，捕获早晚不影响结果——由两条源码级切片断言锁定：
 *    ① 文本拦截分支之后 → `receivedAtMs: captureLocalArrivalMs(ctx)` 之间
 *    零 `await `（PR #155 群路径「注册前 await」的同款回归）；② 函数起点 →
 *    捕获行之间唯一的 `await ` 必须是文本作答拦截的早退分支
 *    （`await textCapture.capture();` → `return true`），堵住①覆盖不到的函数开头；
 * 3. 回落：本地戳缺失/非法 ⇒ 平台 timestamp（单元）；`ctx.receivedAt` 缺失
 *    ⇒ 构造时刻兜底（集成，平台 timestamp 不参与排序）；
 * 4. 单条 flush 行为零变化（无分节头、锚点 = 自身、非法 timestamp 不炸）；
 * 5. 单一事实源：群 durable 路径（ingress-queue）与 c2c 共用同一实现
 *    （源码级委托断言 + `arrival-stamp.ts` 零依赖无环 + ingress 边界守卫
 *    同款正则；群内存合批 `group-merge.ts` 曾是第三个消费方，已按
 *    #153 PR-B 删除）。
 *
 * 运行方式: npx tsx tests/c2c-arrival-order.test.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { MiddlewareContext, QQBotInboundMessage } from '@tencent-connect/qqbot-nodejs';
import type { PluginRuntime } from 'openclaw/plugin-sdk';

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

/**
 * 框架 debouncer 的 flush timer 是 unref() 的：裸测试环境里若无其他
 * ref'd 定时器，事件循环会在 flush 前空转退出。依赖 flush timer 的
 * await 一律用本 helper 保活（见 src/features/README.md §「入站防抖与回告」）。
 */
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
  enqueueC2CInboundMessage,
  resetC2CInboundDebouncersForTest,
} = await import('../src/features/inbound-debounce.ts');
const { captureLocalArrivalMs, localArrivalMs } = await import('../src/features/arrival-stamp.ts');
const { _resetAdaptersCache } = await import('../src/adapter/resolve.ts');
const { registerGateway } = await import('../src/outbound/outbound-service.ts');

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
function readSrc(rel: string): string {
  return readFileSync(join(ROOT, rel), 'utf8');
}

// ── 测试基础设施（对齐 tests/inbound-debounce.test.ts 的最小子集）──

const ACCOUNT_ID = 'c2c-arrival-test-account';

interface CapturedInbound {
  params: any;
  ingest: any;
  ctxPayload: any;
}

function makeFakeRuntime(captured: CapturedInbound[]) {
  let pendingCtxPayload: any;
    // routed 派发入口（测试桩）：对应 core 的 dispatchRoutedChannelTurn
  // ——issue #196 起插件的 resolveTurn 结果带 route + delivery，core 自己驱动
  // routed 派发；测试桩在这里扮演 core 的角色。
  const dispatchTurn = async (params: any) => {
            params?.replyOptions?.turnAdoptionLifecycle?.onAdopted?.();
            return { queuedFinal: true, counts: { final: 1 } };
          };

  return {
    version: 'test',
    channel: {
      inbound: {
        dispatch: dispatchTurn,
        run: async (params: any) => {

          // 测试桩：模拟 core 的 **routed** 派发——core 见到 resolveTurn 结果里的
          // `route` 且没有 `runDispatch` 时，自己走 dispatchRoutedChannelTurn。
          // 这里给 resolveTurn 的结果挂一个 runDispatch 包装，让既有测试写法
          // （plan.runDispatch()）继续可用，同时把派发入口换成 routed 形状。
          const adapter = params.adapter;
          const originalResolveTurn = adapter.resolveTurn;
          adapter.resolveTurn = (...args: any[]) => {
            // 插件的 resolveTurn 是**同步**的（返回对象而非 Promise）——
            // 包装必须保持同步语义，否则既有测试里 `const plan = resolveTurn(...)`
            // 会拿到 Promise。
            const plan = originalResolveTurn(...args);
            if (plan && typeof plan.then === 'function') {
              return plan.then((resolved: any) => {
                resolved.runDispatch = () => dispatchTurn(resolved);
                return resolved;
              });
            }
            plan.runDispatch = () => dispatchTurn(plan);
            return plan;
          };

          captured.push({ params, ingest: params.adapter.ingest({}), ctxPayload: pendingCtxPayload });
          pendingCtxPayload = undefined;
          const resolved = params.adapter.resolveTurn?.(params.raw, {}, {});
          try {
            await resolved?.runDispatch?.();
          } catch {
            /* dispatchReply 抛错由 dispatchToOpenClaw 自行处理 */
          }
          return { dispatched: true };
        },
        buildContext: (params: any) => {
          pendingCtxPayload = params;
          return { ...params, __built: true };
        },
      },
      routing: {
        resolveAgentRoute: (params: any) => ({
          sessionKey: `qqbot:test:${params.peer.id}`,
          accountId: params.accountId,
          agentId: 'default',
        }),
      },
      session: {
        resolveStorePath: () => '',
        recordInboundSession: async () => {},
      },
    },
    config: { current: {} },
  } as any;
}

function installFakeGateway() {
  const gw = {
    sendText: async () => ({ id: 'out-1', timestamp: Date.now() }),
    sendMedia: async () => ({ id: 'media-out' }),
  } as any;
  registerGateway(ACCOUNT_ID, gw);
}

function makeAccount(): any {
  return {
    accountId: ACCOUNT_ID,
    appId: 'x',
    config: { deliverDebounce: { enabled: false }, streaming: false },
  };
}

/** 每个集成用例独立 runtime / 防抖器 */
function setupScenario() {
  resetC2CInboundDebouncersForTest();
  _resetAdaptersCache();
  installFakeGateway();
  const captured: CapturedInbound[] = [];
  const runtime = makeFakeRuntime(captured) as unknown as PluginRuntime;
  return { account: makeAccount(), runtime, captured };
}

let msgSeq = 0;

function makeMsg(overrides: {
  content: string;
  receivedAt?: number;
  timestamp?: number | string;
  senderId?: string;
} = {}) {
  msgSeq += 1;
  const senderId = overrides.senderId ?? 'USER_ARR';
  const ts = overrides.timestamp ?? Date.now();
  const msg = {
    kind: 'c2c',
    messageId: `arr-msg-${msgSeq}`,
    content: overrides.content,
    senderId,
    senderName: 'UserArr',
    attachments: [],
    replyTarget: { scope: 'c2c', targetId: senderId },
    mentions: [],
    timestamp: typeof ts === 'number' ? new Date(ts).toISOString() : ts,
    raw: {},
  } as unknown as QQBotInboundMessage;
  const ctx = {
    state: {},
    message: { content: overrides.content },
    ...(overrides.receivedAt !== undefined ? { receivedAt: overrides.receivedAt } : {}),
    signal: undefined,
  } as unknown as MiddlewareContext;
  return { msg, ctx };
}

/** 便捷封装：fire-and-forget 入队（buffered 项的 promise 到 flush 才 resolve） */
function fire(
  scenario: { account: any; runtime: any },
  mc: { msg: any; ctx: any },
): Promise<boolean> {
  return enqueueC2CInboundMessage(mc.ctx, mc.msg, scenario.account, scenario.runtime);
}

// ── 1. 核心场景（改前失败 / 改后通过）──

group('排序权威 = 本地到达戳（issue #156 核心）');

await test('平台 timestamp 乱序 → 合并顺序与载体锚点按本地到达序', async () => {
  const scenario = setupScenario();
  const base = Date.now();
  // A：本地先到达（base），平台 timestamp 反而最晚（base+9000）——模拟 timestamp 与到达序脱钩
  const a = makeMsg({ content: '到达一', receivedAt: base, timestamp: base + 9000 });
  // B：本地后到达（base+1000），平台 timestamp 反而最早（base）——模拟 timestamp 与到达序脱钩
  const b = makeMsg({ content: '到达二', receivedAt: base + 1000, timestamp: base });

  // 入队顺序 = 倒序（中间件链并发：快消息先完成 enqueue）⇒ 与本地到达序相反
  const pb = fire(scenario, b);
  await sleep(20);
  const pa = fire(scenario, a);
  await keepAlive(Promise.all([pb, pa]));

  assert.equal(scenario.captured.length, 1, `expected 1 dispatch, got ${scenario.captured.length}`);
  const { ingest, params } = scenario.captured[0]!;
  const body = ingest.textForAgent as string;
  const idxA = body.indexOf('[消息 1/2]\n到达一');
  const idxB = body.indexOf('[消息 2/2]\n到达二');
  assert.ok(idxA >= 0 && idxB >= 0, `分节缺失: ${body}`);
  // 合并正文按本地到达序（A 先到达在前）；按平台 timestamp 会排成 B → A
  assert.ok(idxA < idxB, `合并顺序应按本地到达序（A 在前），实际: ${body}`);
  // 载体 = 排序后最后一条 = 本地最新到达（B）：被动回复锚点挂它；
  // 按平台 timestamp 排序（改前）载体会是 A——锚点挂到并非最后到达的消息
  assert.equal(params.raw.messageId, b.msg.messageId, '载体锚点应为本地最新到达的消息');
});

await test('排序键取 ctx.receivedAt：入队顺序与到达序相反时仍按 receivedAt 排（与入队序无关）', async () => {
  const scenario = setupScenario();
  // X 先入队但 receivedAt 晚；Y 后入队但 receivedAt 早。
  // 本用例验证的是**排序键 = item 上的 receivedAtMs（源自 ctx.receivedAt）**
  // 而非入队序。⚠️ 它**测不出捕获时机**——ctx 上的 receivedAt 是固定值，
  // 捕获挪到 await 之后结果不变；捕获必须在同步段一事由下方源码级
  // 切片断言锁定。
  const x = makeMsg({ content: '晚到达', receivedAt: Date.now() + 2000 });
  const y = makeMsg({ content: '先到达', receivedAt: Date.now() + 1000 });

  const px = fire(scenario, x);
  await sleep(20);
  const py = fire(scenario, y);
  await keepAlive(Promise.all([px, py]));

  assert.equal(scenario.captured.length, 1, `expected 1 dispatch, got ${scenario.captured.length}`);
  const body = scenario.captured[0]!.ingest.textForAgent as string;
  assert.ok(
    body.indexOf('[消息 1/2]\n先到达') < body.indexOf('[消息 2/2]\n晚到达'),
    `应按 receivedAt 序（先到达在前），实际: ${body}`,
  );
  assert.equal(scenario.captured[0]!.params.raw.messageId, x.msg.messageId, '载体 = 本地最新到达（x）');
});

// ── 2. 回落规则 ──

group('回落：本地戳缺失/非法 ⇒ 平台 timestamp 仅最后回落');

await test('localArrivalMs：本地到达戳优先，平台 timestamp 仅作最后回落', () => {
  const msg = { timestamp: new Date(5_000).toISOString() } as any;
  // 本地戳在 ⇒ 平台 timestamp 一律不看
  assert.equal(localArrivalMs({ receivedAtMs: 1_000, msg }), 1_000);
  // 本地戳缺失 / 非法 ⇒ 回落平台 timestamp
  assert.equal(localArrivalMs({ msg }), 5_000);
  assert.equal(localArrivalMs({ receivedAtMs: 0, msg }), 5_000);
  assert.equal(localArrivalMs({ receivedAtMs: Number.NaN, msg }), 5_000);
  assert.equal(localArrivalMs({ receivedAtMs: Number.POSITIVE_INFINITY, msg }), 5_000);
  // 平台 timestamp 也不可解析 ⇒ 0（沉到最前＝最旧）
  assert.equal(localArrivalMs({ msg: { timestamp: 'not-a-date' } as any }), 0);
  assert.equal(localArrivalMs({ msg: {} as any }), 0);
});

await test('captureLocalArrivalMs：ctx.receivedAt 优先，缺失/非法回落构造时刻', () => {
  assert.equal(captureLocalArrivalMs({ receivedAt: 123_456 } as any), 123_456);
  const before = Date.now();
  for (const bad of [undefined, 0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
    const t = captureLocalArrivalMs({ receivedAt: bad } as any);
    assert.ok(t >= before, `非法 receivedAt=${bad} 应回落 Date.now()，实际 ${t}`);
  }
  const t2 = captureLocalArrivalMs({} as any);
  assert.ok(t2 >= before, `receivedAt 缺失应回落 Date.now()，实际 ${t2}`);
});

await test('ctx.receivedAt 缺失 ⇒ 构造时刻兜底：合并按捕获序，平台 timestamp 不参与', async () => {
  const scenario = setupScenario();
  const base = Date.now();
  // P 先入队（捕获早），平台 timestamp 晚；Q 后入队（捕获晚），平台 timestamp 早。
  // 排序权威 = 捕获时刻 ⇒ P 在前；若误用平台 timestamp ⇒ Q 在前（改前行为）。
  const p = makeMsg({ content: '捕获早', timestamp: base + 9000 });
  const q = makeMsg({ content: '捕获晚', timestamp: base });

  const pp = fire(scenario, p);
  await sleep(20);
  const pq = fire(scenario, q);
  await keepAlive(Promise.all([pp, pq]));

  assert.equal(scenario.captured.length, 1, `expected 1 dispatch, got ${scenario.captured.length}`);
  const body = scenario.captured[0]!.ingest.textForAgent as string;
  assert.ok(
    body.indexOf('[消息 1/2]\n捕获早') < body.indexOf('[消息 2/2]\n捕获晚'),
    `本地戳缺失应按构造时刻序（平台 timestamp 不得参与排序），实际: ${body}`,
  );
});

// ── 3. 单条 flush 行为零变化 ──

group('单条 flush 行为零变化');

await test('单条消息原样直发：无分节头、锚点 = 自身、非法 timestamp 不影响', async () => {
  const scenario = setupScenario();
  const one = makeMsg({ content: '单条消息', receivedAt: Date.now(), timestamp: 'not-a-date' });
  assert.equal(await keepAlive(fire(scenario, one)), true);
  assert.equal(scenario.captured.length, 1);
  const { ingest, params } = scenario.captured[0]!;
  assert.equal(ingest.textForAgent, '单条消息', '单条直发正文不得被改写');
  assert.ok(!(ingest.textForAgent as string).includes('[消息'), '不应出现合并分节头');
  assert.equal(params.raw.messageId, one.msg.messageId, '锚点 = 自身 messageId');
});

// ── 4. 单一事实源（群 durable 路径与 c2c 同源）──

group('单一事实源：arrival-stamp.ts（无环共享模块）');

await test('群 durable 路径与 c2c 用同一实现：到达戳捕获同源（arrival-stamp.ts）', () => {
  assert.equal(typeof captureLocalArrivalMs, 'function');
  assert.equal(typeof localArrivalMs, 'function');
  // 群 durable 路径：enqueueDurableGroupInbound 在构建载荷前同步捕获
  // captureLocalArrivalMs(ctx)（行为级断言见 tests/durable-arrival-capture.test.ts；
  // 载荷排序键 ingressPayloadOrderKey = 载荷冻结的 receivedAtMs）。
  // c2c 路径：本文件 1-3 组的集成用例已断言 localArrivalMs 排序权威。
});

await test('源码级：c2c 与群 durable 两条路径都委托共享模块，不再各持一份实现', () => {
  const queueSrc = readSrc('src/features/ingress-queue.ts');
  const debounceSrc = readSrc('src/features/inbound-debounce.ts');
  const stampSrc = readSrc('src/features/arrival-stamp.ts');

  // 群 durable 路径（ingress-queue）：静态 import + 到达戳必须捕获自共享模块，
  // 不得保留链尾打戳 / 平台 timestamp 排序拷贝（内存合批 group-merge.ts 已按
  // #153 PR-B 删除，此前它也是本共享模块的消费方）
  assert.ok(queueSrc.includes("from './arrival-stamp.js'"), 'ingress-queue 必须静态 import 共享模块');
  assert.ok(queueSrc.includes('captureLocalArrivalMs'), '群 durable 入队路径必须同步捕获本地到达戳');
  assert.ok(!/function\s+captureLocalArrivalMs/.test(queueSrc), 'ingress-queue 不得保留捕获实现拷贝');
  assert.ok(!/Date\.parse\s*\(\s*\w*\.?timestamp/.test(queueSrc), 'ingress-queue 不得按平台 timestamp 排序');

  // c2c：静态 import + 平台 timestamp 解析逻辑不得回潮
  assert.ok(debounceSrc.includes("from './arrival-stamp.js'"), 'inbound-debounce 必须静态 import 共享模块');
  assert.ok(debounceSrc.includes('captureLocalArrivalMs'), '入队路径必须同步捕获本地到达戳');
  assert.ok(!/function\s+arrivalMs\s*\(/.test(debounceSrc), 'inbound-debounce 不得自持排序键实现');
  assert.ok(
    !/Date\.parse/.test(debounceSrc),
    'inbound-debounce 内不得解析平台 timestamp（排序权威在共享模块）',
  );

  // 无环：arrival-stamp 只 import SDK 类型（不 import 任何 ingress / 功能模块）
  const importLines = stampSrc.split('\n').filter((l) => /^import\s/.test(l));
  assert.ok(importLines.length > 0, 'arrival-stamp 应有 SDK 类型 import');
  for (const line of importLines) {
    assert.ok(
      line.includes('@tencent-connect/qqbot-nodejs'),
      `arrival-stamp 必须保持零依赖（只允许 SDK 类型 import），发现: ${line.trim()}`,
    );
  }

  // ingress 边界守卫同款正则（defense-in-depth；权威断言在 ingress-boundary.test.ts）
  assert.ok(
    !/from\s+['"].*ingress-(queue|batcher|payload)['"]/.test(debounceSrc),
    'inbound-debounce 不得引用 ingress 模块',
  );
});

/**
 * 取「文本作答拦截分支之后」→ `receivedAtMs: captureLocalArrivalMs(ctx)` 之间的
 * 源码片段，即**会走到防抖注册的同步段里、到达戳捕获之前**的全部代码。
 *
 * 切片手法同 `tests/ingress-boundary.test.ts` 的 `sliceC2CBranch`：起点 /
 * 终点各取 indexOf 并断言起止顺序——不依赖行号，行号漂移不失效；任一锚点
 * 找不到时立即红（而不是切出空片段后静默通过）。
 *
 * ⚠️ 起点刻意**不是**函数签名：函数开头有多题 ask_user 的文本作答拦截分支
 * （`await textCapture.capture(); return true;`），它在构造 item 之前就 return，那条
 * 消息根本不进防抖器，不构成「注册前 await」的排序回归——把它圈进切片会
 * 让断言在正确实现上误红。真正要锁的是「走到注册的路径上零 await」。
 */
function sliceSyncSegmentBeforeCapture(src: string): string {
  const fnStart = src.indexOf('export async function enqueueC2CInboundMessage');
  assert.ok(fnStart > 0, '未找到 enqueueC2CInboundMessage 函数起点');
  const start = src.indexOf('const cfg = (getAdapters(runtime)', fnStart);
  assert.ok(start > fnStart, '未找到同步段起点（getAdapters 取 cfg 处，或它出现在函数之前）');
  const end = src.indexOf('receivedAtMs: captureLocalArrivalMs(ctx)', start);
  assert.ok(end > start, '未找到到达戳捕获行（或它出现在同步段起点之前）');
  return src.slice(start, end);
}

await test('源码级：到达戳捕获在同步段——构造 item 前的同步路径零 await', () => {
  const segment = sliceSyncSegmentBeforeCapture(readSrc('src/features/inbound-debounce.ts'));
  // PR #155 群路径的同款教训：注册前多一个 await，并发入队就按「恢复顺序」
  // 而非「到达时刻」打戳 ⇒ 排序错。集成层测不出（ctx.receivedAt 是固定值，
  // 捕获早晚结果相同），只能源码级锁定。
  //
  // 只审代码、不审注释：该段恰好有解释「任何 await 之前」的行注释，字面
  // 检测会对正确实现误红。切片是纯语句区（无块注释/字符串含 await），
  // 剥掉 `//` 行注释即可。
  const code = stripLineComments(segment);
  const awaitIdx = code.indexOf('await ');
  assert.equal(
    awaitIdx,
    -1,
    '到达戳捕获之前不得出现 await（捕获必须同步完成）：\n'
      + `  偏移 ${awaitIdx} 处：${JSON.stringify(code.slice(Math.max(0, awaitIdx - 40), awaitIdx + 60))}`,
  );
});

/**
 * 取 `enqueueC2CInboundMessage` **函数起点** → 到达戳捕获行的完整片段
 * （含上条断言刻意排除的文本作答拦截分支）。切片手法同上：起止 indexOf +
 * 断言顺序，锚点丢失即红。
 */
function sliceFnStartToCapture(src: string): string {
  const start = src.indexOf('export async function enqueueC2CInboundMessage');
  assert.ok(start > 0, '未找到 enqueueC2CInboundMessage 函数起点');
  const end = src.indexOf('receivedAtMs: captureLocalArrivalMs(ctx)', start);
  assert.ok(end > start, '未找到到达戳捕获行（或它出现在函数起点之前）');
  return src.slice(start, end);
}

/** 剥掉 `//` 行注释（只审代码、不审注释） */
function stripLineComments(code: string): string {
  return code
    .split('\n')
    .map((line) => line.replace(/\/\/.*$/, ''))
    .join('\n');
}

await test('源码级：函数起点到捕获行之间唯一的 await 是文本作答拦截的早退分支', () => {
  const code = stripLineComments(sliceFnStartToCapture(readSrc('src/features/inbound-debounce.ts')));
  // 上条断言的起点在文本拦截分支**之后**，覆盖不到「函数起点 →
  // planSequentialTextCapture( 之前」这一段。若有人在函数体开头插入 await，
  // 消息仍会走到 item 构造与防抖注册，捕获与注册一起被推迟 ⇒ 正是 PR #155
  // 那类回归，而上条断言不会红。故这里从函数起点起算、审**全部** await：
  // 只允许恰好 1 个，且必须是 `await textCapture.capture();`——它在 `return true`
  // 之前早退，那条消息根本不进防抖器，不构成注册前 await。
  const awaits = [...code.matchAll(/await\s+[^\n]*/g)].map((m) => m[0].trim());
  assert.equal(
    awaits.length,
    1,
    '函数起点到捕获行之间必须恰好 1 个 await（仅文本作答拦截的早退分支）：\n'
      + `  实际 ${awaits.length} 个：${JSON.stringify(awaits)}`,
  );
  assert.equal(
    awaits[0],
    'await textCapture.capture();',
    '唯一允许的 await 是文本作答拦截分支的 `await textCapture.capture();`，发现：' + JSON.stringify(awaits[0]),
  );
  // 早退保证：该 await 之后必须紧接 return（不得落到 item 构造 / 注册路径）
  const awaitAt = code.indexOf('await textCapture.capture();');
  const returnAt = code.indexOf('return true;', awaitAt);
  assert.ok(returnAt > awaitAt, 'await textCapture.capture() 之后必须紧接 return true（早退分支）');
  assert.ok(
    !code.slice(awaitAt + 'await textCapture.capture();'.length, returnAt).includes('captureLocalArrivalMs'),
    'textCapture 分支内不得触达到达戳捕获',
  );
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.log('失败用例:');
  for (const t of failedTests) console.log(`  - ${t}`);
  process.exit(1);
}
