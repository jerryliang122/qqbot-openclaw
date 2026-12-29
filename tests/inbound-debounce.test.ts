/**
 * C2C 入站消息防抖合并 回归测试
 *
 * 覆盖：
 * 1. 配置解析：插件显式值 / enabled:false / 框架 messages.inbound.byChannel.qqbot
 *    与全局 debounceMs / 插件优先 / 默认 3000 / 钳制 [0,60000]。
 * 2. 纯合并函数：mergeAssembledBodies（[消息 i/N] 分节头 + 拼接）、
 *    mergeProcessedAttachments（media 顺序 concat / 平行数组配对 / 去重）。
 * 3. 集成（真实框架 debouncer + 真实 dispatchToOpenClaw）：
 *    - 窗口内两条消息 → 单次 dispatch，textForAgent 含分节头与两段内容，
 *      锚点 messageId = 最后一条；media facts 合并；
 *    - 单条消息 → 原样直发，无分节头；
 *    - 三类旁路（控制命令 stop / 斜杠命令 / 多问题 pending 期间的文本）：
 *      不被合并且原样直发；有 pending buffer 时先冲刷再执行（保序）；
 *      运行中的 turn 不阻塞旁路（admission 在 lane 决策时放行，
 *      /stop 挡在 keyChains 后排队是 2026-10-16 修复的回归缺陷）；
 *      挂起 ask_user 的 keyed 答案在入队口被拦截层消费并提交
 *      （插件直提整单答案；死锁类钉子：不被运行中的 turn 排队）；
 *      跨窗口消息在运行中的 turn 期间即 dispatch（插嘴语义显式拍板）；
 *      放行时点取 lane 决策而非 inboundRun 调用（入队前不抢先，
 *      Sourcery 意见 2）；dispatch 失败（run 抛错）不悬挂 enqueue、
 *      不卡死同 key 后续旁路；
 *    - 退出冲刷两段式：flushAll 先等 lane 决策、再等在途 completion，
 *      宽限内能完成的 turn 不丢回复（Sourcery 意见 1）；
 *    - 滑动窗口：窗口内新消息重置计时（宽裕量 400ms 防事件循环延迟抖动）；
 *    - 超窗消息 → 各自独立 dispatch；不同发送者互不合并；
 *    - 到达顺序排序：入队顺序与本地到达序不同时按本地到达戳排序
 *      （平台 timestamp 仅回落，issue #156），载体 = 本地最新到达的消息；
 *    - 入队 await 语义：enqueue 的 promise 在 flush dispatch 完成后才
 *      resolve（typing 中间件链据此续命到 turn 结束）；
 *    - 防抖中途禁用：pending buffer 先冲刷再返回 false（消息不乱序）；
 *    - 群消息 / 防抖关闭 → enqueue 返回 false（调用方走直发路径）；
 *    - 退出冲刷：flushAllC2CInboundDebouncers 强制发出窗口内 pending 消息。
 *
 * 运行方式: npx tsx tests/inbound-debounce.test.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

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
 * ref'd 定时器，事件循环会在 flush 前空转退出（进程带着未决 await 静默
 * 终止）。生产环境由 WS 心跳/typing 续期等长活定时器撑住，无此问题。
 * 等待任何依赖 flush timer 的 promise 时用本 helper 挂一个 ref'd 心跳。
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
  resolveC2CInboundDebounceMs,
  mergeAssembledBodies,
  mergeProcessedAttachments,
  enqueueC2CInboundMessage,
  flushAllC2CInboundDebouncers,
  resetC2CInboundDebouncersForTest,
  DEFAULT_C2C_INBOUND_DEBOUNCE_MS,
} = await import('../src/features/inbound-debounce.ts');
const { _resetAdaptersCache } = await import('../src/adapter/resolve.ts');
const { registerGateway } = await import('../src/outbound/outbound-service.ts');
const { registerPendingMultiQuestion, registerPendingSingleQuestion } = await import('../src/features/question-helpers.ts');
const { setMultiQuestionSubmitterForTest } = await import('../src/features/question-submit.ts');

// ── 假提交器（插件直提整单答案的替身）──

interface SubmitCall {
  sessionKey?: string;
  text: string;
}

let submitCalls: SubmitCall[] = [];

function installFakeSubmitter(): void {
  submitCalls = [];
  setMultiQuestionSubmitterForTest(async (params) => {
    submitCalls.push({ sessionKey: params.sessionKey, text: params.text });
    return true;
  });
}

function uninstallFakeSubmitter(): void {
  setMultiQuestionSubmitterForTest(null);
  submitCalls = [];
}

// ── 测试基础设施（对齐 room-event.test.ts）──

interface CapturedInbound {
  /** adapters.inboundRun 收到的 params */
  params: any;
  /** params.adapter.ingest({}) 的产物（textForAgent 等） */
  ingest: any;
  /** adapters.buildContext 收到的 ctxPayload（media facts 等） */
  ctxPayload: any;
}

function makeFakeRuntime(captured: CapturedInbound[], hang?: Promise<void>, admissionGate?: Promise<void>) {
  // dispatchToOpenClaw 的执行序：buildCtxPayload（调 buildContext）→
  // adapters.inboundRun——ctxPayload 先产出、后入栈，用暂存变量衔接。
  // hang：run 在 lane 采纳并调用 runDispatch 后挂起直至该 promise resolve
  // ——模拟"turn 已入 lane 队列但仍在运行"的长任务场景。
  // admissionGate：run 在 resolveTurn 前先等该 promise——模拟框架
  // runChannelTurn 入队前的异步管线（ingest/classify/preflight/
  // resolveTurn 多个 await 段，dist/run-channel-turn-*.js），用于验证
  // 放行信号取 lane 决策而非「inboundRun 已调用」。
  let pendingCtxPayload: any;
    // routed 派发入口（测试桩）：对应 core 的 dispatchRoutedChannelTurn
  // ——issue #196 起插件的 resolveTurn 结果带 route + delivery，core 自己驱动
  // routed 派发；测试桩在这里扮演 core 的角色。
  const dispatchTurn = async (params: any) => {
            // 模拟框架 lane 仲裁：真实框架在 session lane 接纳 turn 时调用
            // replyOptions.turnAdoptionLifecycle 的 onAdopted/onDeferred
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
          if (admissionGate) await admissionGate;
          const resolved = params.adapter.resolveTurn?.(params.raw, {}, {});
          try {
            await resolved?.runDispatch?.();
          } catch {
            /* dispatchReply 抛错由 dispatchToOpenClaw 自行处理 */
          }
          if (hang) await hang;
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
  registerGateway('test-account', gw);
}

let msgSeq = 0;

function makeC2CMsgAndCtx(overrides: {
  content?: string;
  senderId?: string;
  scope?: 'c2c' | 'group';
  timestamp?: string;
  /** SDK 本地到达时刻（`ctx.receivedAt`，排序权威的捕获来源） */
  receivedAt?: number;
  assembledBody?: any;
  processedAttachments?: any;
} = {}) {
  const scope = overrides.scope ?? 'c2c';
  msgSeq += 1;
  const msg = {
    kind: scope,
    messageId: `c2c-msg-${msgSeq}`,
    content: overrides.content ?? '',
    senderId: overrides.senderId ?? 'USER_C2C',
    senderName: 'UserC2C',
    attachments: [],
    replyTarget: { scope, targetId: overrides.senderId ?? 'USER_C2C' },
    mentions: [],
    timestamp: overrides.timestamp ?? new Date().toISOString(),
    raw: {},
  } as any;
  const ctx = {
    state: {
      ...(overrides.assembledBody ? { assembledBody: overrides.assembledBody } : {}),
      ...(overrides.processedAttachments ? { processedAttachments: overrides.processedAttachments } : {}),
    },
    message: { content: msg.content },
    ...(overrides.receivedAt !== undefined ? { receivedAt: overrides.receivedAt } : {}),
    signal: undefined,
  } as any;
  return { msg, ctx };
}

function makeAccount(inboundDebounce?: any): any {
  return {
    accountId: 'test-account',
    appId: 'x',
    config: {
      deliverDebounce: { enabled: false },
      streaming: false,
      ...(inboundDebounce !== undefined ? { inboundDebounce } : {}),
    },
  };
}

/** 场景重置 + 组装（每个集成用例独立 runtime / 防抖器） */
function setupScenario(inboundDebounce?: any, hang?: Promise<void>, admissionGate?: Promise<void>) {
  resetC2CInboundDebouncersForTest();
  _resetAdaptersCache();
  installFakeGateway();
  const captured: CapturedInbound[] = [];
  const runtime = makeFakeRuntime(captured, hang, admissionGate);
  return { account: makeAccount(inboundDebounce), runtime, captured };
}

/** 便捷封装：fire-and-forget 入队（buffered 项的 promise 要到 flush 才 resolve） */
function fire(scenario: { account: any; runtime: any }, mc: { msg: any; ctx: any }): Promise<boolean> {
  return enqueueC2CInboundMessage(mc.ctx, mc.msg, scenario.account, scenario.runtime);
}

// ── 配置解析 ──

group('resolveC2CInboundDebounceMs 配置解析');

await test('无任何配置 → 默认 3000', () => {
  assert.equal(resolveC2CInboundDebounceMs(makeAccount(), {}), DEFAULT_C2C_INBOUND_DEBOUNCE_MS);
  assert.equal(DEFAULT_C2C_INBOUND_DEBOUNCE_MS, 3000);
});

await test('插件显式 debounceMs 优先', () => {
  assert.equal(resolveC2CInboundDebounceMs(makeAccount({ debounceMs: 8000 }), {}), 8000);
});

await test('插件 debounceMs: 0 → 关闭', () => {
  assert.equal(resolveC2CInboundDebounceMs(makeAccount({ debounceMs: 0 }), {}), 0);
});

await test('插件 enabled: false → 关闭（即使框架配了窗口）', () => {
  assert.equal(
    resolveC2CInboundDebounceMs(makeAccount({ enabled: false }), {
      messages: { inbound: { debounceMs: 5000 } },
    }),
    0,
  );
});

await test('框架 messages.inbound.byChannel.qqbot 生效', () => {
  const cfg = { messages: { inbound: { byChannel: { qqbot: 5000 }, debounceMs: 9000 } } };
  assert.equal(resolveC2CInboundDebounceMs(makeAccount(), cfg), 5000);
});

await test('框架全局 messages.inbound.debounceMs 生效', () => {
  const cfg = { messages: { inbound: { debounceMs: 4000 } } };
  assert.equal(resolveC2CInboundDebounceMs(makeAccount(), cfg), 4000);
});

await test('插件显式值压过框架值', () => {
  const cfg = { messages: { inbound: { byChannel: { qqbot: 9000 } } } };
  assert.equal(resolveC2CInboundDebounceMs(makeAccount({ debounceMs: 2500 }), cfg), 2500);
});

await test('钳制：负数 → 0；超限 → 60000', () => {
  assert.equal(resolveC2CInboundDebounceMs(makeAccount({ debounceMs: -5 }), {}), 0);
  assert.equal(resolveC2CInboundDebounceMs(makeAccount({ debounceMs: 999999 }), {}), 60000);
});

// ── 纯合并函数 ──

group('mergeAssembledBodies');

await test('单条原样返回（无分节头）', () => {
  const body = { webBody: 'w', agentBody: 'a', rawBody: 'r', systemPrompt: undefined };
  assert.equal(mergeAssembledBodies([body]), body);
});

await test('多条：分节头 + 拼接 + systemPrompt 取首个非空', () => {
  const merged = mergeAssembledBodies([
    { webBody: 'w1', agentBody: 'a1', rawBody: 'r1', systemPrompt: undefined },
    { webBody: 'w2', agentBody: 'a2', rawBody: 'r2', systemPrompt: 'SP' },
  ]);
  assert.equal(merged.agentBody, '[消息 1/2]\na1\n\n[消息 2/2]\na2');
  assert.equal(merged.webBody, '[消息 1/2]\nw1\n\n[消息 2/2]\nw2');
  assert.equal(merged.rawBody, 'r1\nr2');
  assert.equal(merged.systemPrompt, 'SP');
});

await test('历史块只保留第 1 条那份（批次内的消息不被说两遍）', () => {
  // 回归（2026-10-23）：SDK 的 historyBuffer 暴露的快照「不含当前消息、
  // 但含此前所有消息」⇒ 第 2 条的 agentBody 里的历史块含第 1 条的内容，
  // 直接拼起来第 1 条会被说两遍、历史块还重复 N 份。第 1 条的历史块
  // 才是「批次开始之前」的基线，保留它、剥掉其余的。
  const merged = mergeAssembledBodies([
    {
      webBody: 'w1',
      agentBody: '[Chat history begins]\n批次前的旧消息\n\n[Chat history ends]\n[Current message]\n第一条内容',
      rawBody: '第一条内容',
    },
    {
      webBody: 'w2',
      agentBody: '[Chat history begins]\n批次前的旧消息\n第一条内容\n\n[Chat history ends]\n[Current message]\n第二条内容',
      rawBody: '第二条内容',
    },
  ]);
  const firstCount = merged.agentBody.split('第一条内容').length - 1;
  assert.equal(firstCount, 1, `第一条应只出现一次，实际 ${firstCount} 次`);
  const historyBlocks = merged.agentBody.split('[Chat history begins]').length - 1;
  assert.equal(historyBlocks, 1, `历史块应只出现一次，实际 ${historyBlocks} 次`);
  const baselineCount = merged.agentBody.split('批次前的旧消息').length - 1;
  assert.equal(baselineCount, 1, `批前基线应只出现一次，实际 ${baselineCount} 次`);
  assert.ok(merged.agentBody.includes('[Current message]'), '应保留当前消息标记');
  assert.ok(merged.agentBody.includes('第二条内容'), '第二条内容不应丢');
});

group('mergeProcessedAttachments');

await test('media 顺序 concat、URL 去重、文本行拼接', () => {
  const merged = mergeProcessedAttachments([
    {
      voiceText: '',
      imageUrls: ['u1', 'u2'],
      otherInfo: '[文件] a.pdf',
      transcripts: [],
      media: [{ kind: 'document', localPath: '/tmp/a' }] as any,
    },
    {
      voiceText: '[语音] 你好',
      imageUrls: ['u2', 'u3'],
      otherInfo: '',
      transcripts: [],
      media: [{ kind: 'image', localPath: '/tmp/b' }] as any,
    },
  ]);
  assert.equal(merged.media.length, 2);
  assert.equal(merged.media[0].kind, 'document');
  assert.equal(merged.media[1].kind, 'image');
  // media facts 的本地路径必须逐条保真（不再有下标不同源的平行数组）
  assert.equal(merged.media[0].localPath, '/tmp/a');
  assert.equal(merged.media[1].localPath, '/tmp/b');
  assert.deepEqual(merged.imageUrls, ['u1', 'u2', 'u3']);
  assert.equal(merged.voiceText, '[语音] 你好');
  assert.equal(merged.otherInfo, '[文件] a.pdf');
});

// ── 集成（真实 debouncer + 真实 dispatchToOpenClaw）──

group('集成：窗口内合并 / 单条直发 / 旁路 / 滑动窗口');

// 短窗口控制用例时长；框架内部硬上限 = debounceMs × 5 不受影响
const W = 120;

await test('窗口内「文件 + 文字」→ 单次 dispatch，合并 body，锚点为最后一条', async () => {
  const scenario = setupScenario({ debounceMs: W });
  const file = makeC2CMsgAndCtx({
    content: '',
    assembledBody: {
      webBody: '[文件] report.pdf',
      agentBody: '- Images: \n\n[文件] report.pdf',
      rawBody: '',
    },
    processedAttachments: {
      voiceText: '',
      imageUrls: [],
      otherInfo: '[文件] report.pdf',
      transcripts: [],
      media: [{ kind: 'document', localPath: '/tmp/report.pdf' }],
    },
  });
  const text = makeC2CMsgAndCtx({
    content: '总结一下这个文件',
    assembledBody: { webBody: '总结一下这个文件', agentBody: '总结一下这个文件', rawBody: '总结一下这个文件' },
  });

  // fire-and-forget：buffered 项的 promise 到 flush dispatch 完成才 resolve
  const pf = fire(scenario, file);
  await sleep(40);
  const pt = fire(scenario, text);
  await keepAlive(Promise.all([pf, pt]));
  assert.equal(scenario.captured.length, 1, `expected 1 dispatch, got ${scenario.captured.length}`);

  const { ingest, params, ctxPayload } = scenario.captured[0]!;
  assert.ok(ingest.textForAgent.includes('[消息 1/2]'), 'missing section header 1');
  assert.ok(ingest.textForAgent.includes('[消息 2/2]'), 'missing section header 2');
  assert.ok(ingest.textForAgent.includes('report.pdf'), 'file info missing');
  assert.ok(ingest.textForAgent.includes('总结一下这个文件'), 'companion text missing');
  // 载体 = 最后一条消息：锚点 messageId / 回复目标都取自最后一条
  assert.equal(params.raw.messageId, text.msg.messageId);
  assert.ok(String(params.raw.targetId).endsWith(text.msg.senderId));
  // media facts 合并进 ctxPayload（框架正规媒体通道）
  assert.equal(ctxPayload.media?.length, 1);
  assert.equal(ctxPayload.media[0].kind, 'document');
});

await test('文件 + 文本合并只停止首条 typing，两个 webhook 根任务均保留到派发结束', async () => {
  const { runDetachedWebhookWork } = await import('openclaw/plugin-sdk/webhook-request-guards');
  const gate = Promise.withResolvers<void>();
  const scenario = setupScenario({ debounceMs: W }, gate.promise);
  const file = makeC2CMsgAndCtx({
    assembledBody: { webBody: '[文件]', agentBody: '[文件]', rawBody: '' },
  });
  const text = makeC2CMsgAndCtx({
    content: '总结', assembledBody: { webBody: '总结', agentBody: '总结', rawBody: '总结' },
  });
  const stopped: number[] = [];
  const released: number[] = [];
  const tasks = [file, text].map((item, index) => {
    item.ctx.state.stopC2CTyping = () => stopped.push(index);
    return runDetachedWebhookWork(async () => {
      await fire(scenario, item);
    }).finally(() => released.push(index));
  });
  try {
    await keepAlive(sleep(W + 100));
    assert.equal(scenario.captured.length, 1);
    assert.deepEqual(released, [], '提前释放首条 webhook 根会触发 GatewayDrainingError');
    assert.deepEqual(stopped, [0]);
  } finally {
    gate.resolve();
    await keepAlive(Promise.all(tasks));
  }
  assert.deepEqual(released.sort(), [0, 1]);
});

await test('单条消息 → 原样直发（无分节头，body 不变）', async () => {
  const scenario = setupScenario({ debounceMs: W });
  const one = makeC2CMsgAndCtx({
    content: '你好',
    assembledBody: { webBody: '你好', agentBody: '你好', rawBody: '你好' },
  });
  assert.equal(await keepAlive(fire(scenario, one)), true);
  assert.equal(scenario.captured.length, 1);
  assert.equal(scenario.captured[0]!.ingest.textForAgent, '你好');
  assert.ok(!scenario.captured[0]!.ingest.textForAgent.includes('[消息'));
});

await test('控制命令（stop）旁路防抖，立即 dispatch', async () => {
  const scenario = setupScenario({ debounceMs: W });
  const stop = makeC2CMsgAndCtx({
    content: '/stop',
    assembledBody: { webBody: '/stop', agentBody: '/stop', rawBody: '/stop' },
  });
  assert.equal(await keepAlive(fire(scenario, stop)), true);
  // 旁路路径在 enqueue 内同步完成 dispatch，无需等窗口
  assert.equal(scenario.captured.length, 1, `expected immediate dispatch, got ${scenario.captured.length}`);
  assert.equal(scenario.captured[0]!.ingest.textForCommands, '/stop');
});

await test('斜杠命令旁路：不被合并，原样直发（pending buffer 先冲刷，保序）', async () => {
  const scenario = setupScenario({ debounceMs: W });
  const file = makeC2CMsgAndCtx({
    content: '',
    assembledBody: { webBody: '[文件] a.pdf', agentBody: '[文件] a.pdf', rawBody: '' },
  });
  const slash = makeC2CMsgAndCtx({
    content: '/status',
    assembledBody: { webBody: '/status', agentBody: '/status', rawBody: '/status' },
  });

  const pf = fire(scenario, file); // 进 buffer
  await sleep(30); // 窗口内
  assert.equal(await keepAlive(fire(scenario, slash)), true); // 旁路：先冲刷 buffer 再执行命令
  await keepAlive(pf);
  assert.equal(scenario.captured.length, 2, `expected buffer-flush + command dispatch, got ${scenario.captured.length}`);
  assert.equal(scenario.captured[0]!.ingest.textForAgent, '[文件] a.pdf', 'buffer must flush before command');
  assert.equal(scenario.captured[1]!.ingest.textForCommands, '/status', 'command text must stay unmerged');
});

await test('带前导空白的文本命令同样旁路（统一契约按规范化正文判定）', async () => {
  const scenario = setupScenario({ debounceMs: W });
  const first = makeC2CMsgAndCtx({
    content: '前半句',
    assembledBody: { webBody: '前半句', agentBody: '前半句', rawBody: '前半句' },
  });
  const spaced = makeC2CMsgAndCtx({
    content: ' /new ',
    assembledBody: { webBody: ' /new ', agentBody: ' /new ', rawBody: ' /new ', commandText: '/new' },
  });
  const pf = fire(scenario, first);
  await sleep(30);
  assert.equal(await keepAlive(fire(scenario, spaced)), true, '「 /new 」是命令 ⇒ 旁路');
  await keepAlive(pf);
  assert.equal(scenario.captured.length, 2, `expected buffer-flush + command dispatch, got ${scenario.captured.length}`);
  // 核心看到的必须是**规范化**的命令正文（与插件判定同源），不是平台原文
  assert.equal(scenario.captured[1]!.ingest.textForCommands, '/new', '命令正文必须是规范化后的 /new');
});

await test('多问题 sequential pending：整单形态文本被拦截层消费（不进框架）', async () => {
  installFakeSubmitter();
  const scenario = setupScenario({ debounceMs: W });
  // 独立 sender：pending 记录 TTL 内仍在注册表里，同 sender 会让后续用例
  // 的消息误命中旁路 / 文本作答拦截（跨测试污染）
  const answer = makeC2CMsgAndCtx({
    senderId: 'USER_QM',
    content: '1: 3\n2: 1',
    assembledBody: { webBody: '1: 3\n2: 1', agentBody: '1: 3\n2: 1', rawBody: '1: 3\n2: 1' },
  });
  // 两题都给 3 个选项 ⇒ '1: 3\n2: 1' 是整单形态（行数=题数、题号 1..2）
  // ⇒ 拦截层「覆盖全部答案 + 提交」，**不转发框架**
  registerPendingMultiQuestion(
    'test-account',
    'q-bypass-test',
    'c2c',
    answer.msg.replyTarget.targetId,
    [
      { header: '题1', question: '选一个', options: ['a', 'b', 'c'] },
      { header: '题2', question: '选一个', options: ['a', 'b', 'c'] },
    ],
    200, // 短 TTL：cleanup timer 不悬挂测试进程
    undefined,
    'sequential',
  );
  assert.equal(await keepAlive(fire(scenario, answer)), true, '整单形态被接管');
  assert.equal(scenario.captured.length, 0, '整单形态不得转发框架（插件直提整单答案）');
  uninstallFakeSubmitter();
});

await test('非 sequential 形态的 pending 不参与文本拦截：文本照旧旁路直发不被合并', async () => {
  const scenario = setupScenario({ debounceMs: W });
  const answer = makeC2CMsgAndCtx({
    senderId: 'USER_QM_LEGACY',
    content: '1: 3\n2: 1',
    assembledBody: { webBody: '1: 3\n2: 1', agentBody: '1: 3\n2: 1', rawBody: '1: 3\n2: 1' },
  });
  // legacy 形态（群聊旧路径）：文本不走「当前题答案」拦截，原样直发
  // ——这是拦截层未识别时「转发框架」的第 3 层兜底路径（原文不被改写）
  registerPendingMultiQuestion(
    'test-account',
    'q-legacy-bypass',
    'c2c',
    answer.msg.replyTarget.targetId,
    [
      { header: '题1', question: '选一个', options: ['a', 'b', 'c'] },
      { header: '题2', question: '选一个', options: ['a', 'b', 'c'] },
    ],
    200,
  );
  assert.equal(await keepAlive(fire(scenario, answer)), true);
  assert.equal(scenario.captured.length, 1, 'legacy 形态的文本照旧直发');
  assert.equal(scenario.captured[0]!.ingest.textForCommands, '1: 3\n2: 1');
});

await test('旧的 keyed 副本丢弃窗口已退役：客户端不再代发 ⇒ 无副本可丢', async () => {
  // 退役原因：末题选项改成回调型（type=1）、提交由插件直提 ⇒ 客户端不再
  // 代发机器文本 ⇒ 不存在「同一份 keyed 答案的重复投递」。
  // 重复提交由框架 claim 的幂等覆盖（第二次 claim 返回 false）。
  const src2 = readFileSync(new URL('../src/features/question-helpers.ts', import.meta.url), 'utf-8');
  assert.ok(
    !src2.includes('isDuplicateClaimedKeyedAnswerDelivery'),
    '副本丢弃窗口必须退役（否则会误吞用户改答案重发的文本）',
  );
  assert.ok(!src2.includes('claimedKeyedAnswers'), '副本登记表必须退役');
});

await test('文本作答拦截：pending 武装时单行文本被消费为当前题答案（不转发框架）', async () => {
  const scenario = setupScenario({ debounceMs: W });
  const answer = makeC2CMsgAndCtx({
    senderId: 'USER_QM_KEEP',
    content: '就选 a 吧',
    assembledBody: { webBody: '就选 a 吧', agentBody: '就选 a 吧', rawBody: '就选 a 吧' },
  });
  registerPendingMultiQuestion(
    'test-account',
    'q-text-capture',
    'c2c',
    'USER_QM_KEEP',
    [
      { header: '题1', question: '选一个', options: ['a', 'b'] },
      { header: '题2', question: '选一个', options: ['a', 'b'] },
    ],
    1000,
    undefined,
    'sequential',
  );
  // sequential-text-answer 改造：窗口内文本即作答意图——被插件消费为
  // 当前题答案（不再旁路直发框架，框架对 partial 答案只会拒收重问）
  assert.equal(await keepAlive(fire(scenario, answer)), true, '已接管（消费为当前题答案）');
  assert.equal(scenario.captured.length, 0, '不得转发框架成轮');
  const { getPendingMultiQuestionState } = await import('../src/features/question-helpers.ts');
  const st = getPendingMultiQuestionState('q-text-capture');
  assert.ok(st, 'pending 保持武装（终态化仍由最终 keyed 认领负责）');
  assert.equal(st!.cursor, 1, 'cursor 推进到下一题');
  assert.equal(
    (st!.answers.get(0) as { text?: string }).text,
    '就选 a 吧',
    '文本被记为第 1 题答案',
  );
});

await test('文本作答拦截：多行非 keyed 消费 + 引导；斜杠命令照旧放行', async () => {
  const scenario = setupScenario({ debounceMs: W });
  registerPendingMultiQuestion(
    'test-account',
    'q-multiline-guide',
    'c2c',
    'USER_QM_ML',
    [
      { header: '题1', question: '选一个', options: ['a', 'b'] },
      { header: '题2', question: '选一个', options: ['a', 'b'] },
    ],
    1000,
    undefined,
    'sequential',
  );
  // 整单形态但某题留空（典型：粘贴手打模板没填完）→ 消费 + 回执要求补全，
  // 不成轮（空值行会被框架的行序兜底捡成字面量「N:」静默收下）
  const partial = makeC2CMsgAndCtx({
    senderId: 'USER_QM_ML',
    content: '1: 1\n2: ',
    assembledBody: { webBody: '1: 1\n2: ', agentBody: '1: 1\n2: ', rawBody: '1: 1\n2: ' },
  });
  assert.equal(await keepAlive(fire(scenario, partial)), true, '留空的整单被接管（回执要求补全）');
  assert.equal(scenario.captured.length, 0, '半成品不得到框架（空值会被静默收下）');
  // 斜杠命令 = 逃生通道：pending 武装期间照旧旁路直发
  const slash = makeC2CMsgAndCtx({
    senderId: 'USER_QM_ML',
    content: '/status',
    assembledBody: { webBody: '/status', agentBody: '/status', rawBody: '/status' },
  });
  assert.equal(await keepAlive(fire(scenario, slash)), true);
  assert.equal(scenario.captured.length, 1, '斜杠命令旁路立即 dispatch');
  assert.equal(scenario.captured[0]!.ingest.textForCommands, '/status');
});

await test('文本作答拦截：带前导空白的文本命令不被当成答案消费（逃生通道）', async () => {
  const scenario = setupScenario({ debounceMs: W });
  registerPendingMultiQuestion(
    'test-account',
    'q-spaced-slash',
    'c2c',
    'USER_SPACED_SLASH',
    [
      { header: '题1', question: '选一个', options: ['a', 'b'] },
      { header: '题2', question: '选一个', options: ['a', 'b'] },
    ],
    1000,
    undefined,
    'sequential',
  );
  // 「 /new 」规范化后是命令 ⇒ 不得被当成 ask_user 的答案消费掉
  const spaced = makeC2CMsgAndCtx({
    senderId: 'USER_SPACED_SLASH',
    content: ' /new ',
    assembledBody: { webBody: ' /new ', agentBody: ' /new ', rawBody: ' /new ', commandText: '/new' },
  });
  assert.equal(await keepAlive(fire(scenario, spaced)), true);
  assert.equal(scenario.captured.length, 1, '文本命令必须旁路直发，不得被答案拦截层消费');
  assert.equal(scenario.captured[0]!.ingest.textForCommands, '/new', '命令正文必须是规范化后的 /new');
});

await test('单问题作答旁路（PR1）：原样直发不被合并（答案文本不被改写）', async () => {
  const scenario = setupScenario({ debounceMs: W });
  // 独立 sender：pending 记录 TTL（200ms）内仍在注册表里，同 sender 会
  // 让后续用例的消息误命中单题旁路（跨测试污染）
  const answer = makeC2CMsgAndCtx({
    senderId: 'USER_SINGLE',
    content: '2',
    assembledBody: { webBody: '2', agentBody: '2', rawBody: '2' },
  });
  registerPendingSingleQuestion(
    'test-account',
    'q-single-bypass-test',
    'c2c',
    answer.msg.replyTarget.targetId,
    200, // 短 TTL：cleanup timer 不悬挂测试进程
    'msg-anchor',
  );
  assert.equal(await keepAlive(fire(scenario, answer)), true);
  assert.equal(scenario.captured.length, 1, 'single-question answer must bypass debounce immediately');
  assert.equal(scenario.captured[0]!.ingest.textForCommands, '2');
});

await test('keyed 旁路按账号隔离：他账号的 pending 不影响本账号合并', async () => {
  const scenario = setupScenario({ debounceMs: W });
  const a = makeC2CMsgAndCtx({ content: '前半句', assembledBody: { webBody: '前半句', agentBody: '前半句', rawBody: '前半句' } });
  const b = makeC2CMsgAndCtx({ content: '后半句', assembledBody: { webBody: '后半句', agentBody: '后半句', rawBody: '后半句' } });
  // openid 是 per-account 的：另一账号（other-account）同 targetId 的 pending
  // 多问题不应让本账号（test-account）的消息误走 keyed 旁路
  registerPendingMultiQuestion(
    'other-account',
    'q-cross-account',
    'c2c',
    a.msg.replyTarget.targetId,
    [{ header: '题', question: '选一个', options: ['a', 'b'] }],
    200,
  );
  const pa = fire(scenario, a);
  await sleep(30);
  const pb = fire(scenario, b);
  await keepAlive(Promise.all([pa, pb]));
  assert.equal(scenario.captured.length, 1, 'other-account pending must not bypass this account');
  assert.ok((scenario.captured[0]!.ingest.textForAgent as string).includes('[消息 1/2]'));
});

group('回归：旁路不被运行中的 turn 阻塞（2026-10-16 /stop 卡死修复）');

await test('turn 运行中到达的 /stop 立即 dispatch，不等 turn 跑完', async () => {
  // 场景：任务 turn 已提交进网关且仍在运行（run 挂起）。此时同发送者
  // 发来 /stop——框架 debouncer 的 enqueue 对旁路项在同 key 有 in-flight
  // 任务链时会排队等其 settle；修复前 admission === completion（覆盖整个
  // turn run），/stop 要等任务 turn 跑完才 dispatch，插嘴语义失效。
  // 修复后 admission 在 turn 提交（onTurnSubmitted）时即放行，/stop
  // 在 turn 仍在运行时就完成 dispatch（fake run 在入口记录 captured）。
  let releaseTurn!: () => void;
  const turnHanging = new Promise<void>((r) => {
    releaseTurn = r;
  });
  const scenario = setupScenario({ debounceMs: 120 }, turnHanging);

  const task = makeC2CMsgAndCtx({
    content: '长任务',
    assembledBody: { webBody: '长任务', agentBody: '长任务', rawBody: '长任务' },
  });
  const pf = fire(scenario, task); // 进 buffer
  await keepAlive(sleep(200)); // 窗口过 → flush → dispatchToOpenClaw → run 入口挂起（turn 运行中）
  assert.equal(scenario.captured.length, 1, 'task turn must be submitted and still running');
  assert.equal(scenario.captured[0]!.ingest.textForAgent, '长任务');

  const stop = makeC2CMsgAndCtx({
    content: '/stop',
    assembledBody: { webBody: '/stop', agentBody: '/stop', rawBody: '/stop' },
  });
  const ps = fire(scenario, stop); // 旁路：无 pending buffer；key 链须已随 turn 提交释放
  await keepAlive(sleep(80)); // 同步前缀 → inboundRun 入口，远小于窗口/turn 时长
  assert.equal(
    scenario.captured.length,
    2,
    '/stop must dispatch while previous turn is still running (was queued behind it before fix)',
  );
  assert.equal(scenario.captured[1]!.ingest.textForCommands, '/stop', 'command text must stay unmerged');

  releaseTurn(); // 放行挂起的 turn（两条 run 共用同一 hang）
  await keepAlive(Promise.all([pf, ps]));
  assert.equal(scenario.captured.length, 2);
});

await test('turn 运行中到达的控制命令（stop）同样立即 dispatch', async () => {
  // 同机制的控制命令词形态（非斜杠）：shouldDebounceTextInbound 判定旁路
  let releaseTurn!: () => void;
  const turnHanging = new Promise<void>((r) => {
    releaseTurn = r;
  });
  const scenario = setupScenario({ debounceMs: 120 }, turnHanging);

  const task = makeC2CMsgAndCtx({
    content: '另一个长任务',
    assembledBody: { webBody: '另一个长任务', agentBody: '另一个长任务', rawBody: '另一个长任务' },
  });
  const pf = fire(scenario, task);
  await keepAlive(sleep(200));
  assert.equal(scenario.captured.length, 1);

  const stopWord = makeC2CMsgAndCtx({
    content: '/stop',
    assembledBody: { webBody: '/stop', agentBody: '/stop', rawBody: '/stop' },
  });
  const ps = fire(scenario, stopWord);
  await keepAlive(sleep(80));
  assert.equal(
    scenario.captured.length,
    2,
    'control word must dispatch while previous turn is still running',
  );
  assert.equal(scenario.captured[1]!.ingest.textForCommands, '/stop');

  releaseTurn();
  await keepAlive(Promise.all([pf, ps]));
});

await test('dispatch 失败（run 抛错）不卡死同 key 后续旁路，enqueue promise 不悬挂', async () => {
  // completion reject 路径：dispatchToOpenClaw 尾部 rethrow → onFlush 的
  // completion 拒绝 → finally 兜底 admit + settleItems（onError 再 settle 幂等）。
  // 若无兜底，失败批次的 key 链悬挂，同 key 后续旁路消息被永久卡死。
  let failFirst = true;
  const captured: CapturedInbound[] = [];
  const runtime = {
    version: 'test',
    channel: {
      inbound: {
        run: async (params: any) => {
          captured.push({ params, ingest: params.adapter.ingest({}), ctxPayload: undefined });
          if (failFirst) {
            failFirst = false;
            throw new Error('gateway exploded');
          }
          return { dispatched: true };
        },
        buildContext: (params: any) => ({ ...params, __built: true }),
        // routed 派发入口（测试桩）：对应 core 的 dispatchRoutedChannelTurn
        dispatch: async () => ({ queuedFinal: true, counts: { final: 1 } }),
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
  resetC2CInboundDebouncersForTest();
  _resetAdaptersCache();
  installFakeGateway();
  const scenario = { account: makeAccount({ debounceMs: 120 }), runtime, captured };

  const first = makeC2CMsgAndCtx({
    content: '会失败的消息',
    assembledBody: { webBody: '会失败的消息', agentBody: '会失败的消息', rawBody: '会失败的消息' },
  });
  const p1 = fire(scenario, first);
  await keepAlive(sleep(200)); // flush → dispatch → run 抛错 → completion reject → 兜底 admit + onError settle
  await keepAlive(p1); // onError/onCancel 路径必须放行 done 信号（不悬挂）
  assert.equal(captured.length, 1);

  const stop = makeC2CMsgAndCtx({
    content: '/stop',
    assembledBody: { webBody: '/stop', agentBody: '/stop', rawBody: '/stop' },
  });
  const p2 = fire(scenario, stop); // key 链必须已释放（不能被失败批次卡住）
  await keepAlive(p2);
  assert.equal(captured.length, 2, 'bypass after failed batch must not be blocked');
  assert.equal(captured[1]!.ingest.textForCommands, '/stop');
});

await test('放行取 lane 决策而非 inboundRun 调用时点——入队前 /stop 不抢先 dispatch', async () => {
  // Sourcery 意见 2：框架 runChannelTurn 在真正入队前还有 ingest →
  // classify → preflight → resolveTurn 多个异步段。若放行信号取
  // 「adapters.inboundRun 已调用」，任务批次尚未入 lane 时链已释放，
  // /stop 会抢先到达 lane 而无处可取消，任务随后入队继续跑（stop 落空）。
  // admissionGate 把 lane 决策闸住：闸门释放前（turn 已 dispatch、
  // captured 已记录，但尚未入队），/stop 不得 dispatch。
  let releaseAdoption!: () => void;
  const adoptionGate = new Promise<void>((r) => {
    releaseAdoption = r;
  });
  const scenario = setupScenario({ debounceMs: 120 }, undefined, adoptionGate);

  const task = makeC2CMsgAndCtx({
    content: '闸门中的任务',
    assembledBody: { webBody: '闸门中的任务', agentBody: '闸门中的任务', rawBody: '闸门中的任务' },
  });
  const pf = fire(scenario, task);
  await keepAlive(sleep(200)); // flush → dispatch → run 入口已记录，但 lane 决策被闸住
  assert.equal(scenario.captured.length, 1, 'task dispatched but not yet admitted into lane');

  const stop = makeC2CMsgAndCtx({
    content: '/stop',
    assembledBody: { webBody: '/stop', agentBody: '/stop', rawBody: '/stop' },
  });
  const ps = fire(scenario, stop);
  await keepAlive(sleep(80));
  assert.equal(
    scenario.captured.length,
    1,
    '/stop must NOT dispatch before previous turn is admitted into the lane (pre-enqueue release race)',
  );

  releaseAdoption(); // lane 采纳任务批次 → 链放行
  await keepAlive(sleep(80));
  assert.equal(scenario.captured.length, 2, '/stop dispatches right after lane admission');
  assert.equal(scenario.captured[1]!.ingest.textForCommands, '/stop');
  await keepAlive(Promise.all([pf, ps]));
});

await test('退出冲刷两段式：flushAll 等在途 turn 的 completion，宽限内完成的回复不丢', async () => {
  // Sourcery 意见 1：SIGINT/SIGTERM 时若 flushAll 只等 admission（lane
  // 决策）就返回，shutdown handler 立即 forceExit，正在运行的 turn 即使
  // 能在 1.5s 宽限内跑完也会被杀掉、回复丢失。flushAll 必须再等在途
  // completion（调用方 runtime.ts 以 1.5s 有界封顶，不会无限等）。
  let releaseTurn!: () => void;
  const turnHanging = new Promise<void>((r) => {
    releaseTurn = r;
  });
  const scenario = setupScenario({ debounceMs: 120 }, turnHanging);

  const task = makeC2CMsgAndCtx({
    content: '退出前的任务',
    assembledBody: { webBody: '退出前的任务', agentBody: '退出前的任务', rawBody: '退出前的任务' },
  });
  const pf = fire(scenario, task);
  await keepAlive(sleep(200)); // turn 已入 lane（onAdopted 已触发）且运行中
  assert.equal(scenario.captured.length, 1);

  let flushDone = false;
  const flushP = keepAlive(
    flushAllC2CInboundDebouncers().then(() => {
      flushDone = true;
    }),
  );
  await keepAlive(sleep(80));
  assert.equal(flushDone, false, 'flushAll must keep waiting for the in-flight turn completion');
  releaseTurn();
  await keepAlive(Promise.all([pf, flushP]));
  assert.equal(flushDone, true);
});

await test('跨窗口第二文件在 turn A 运行中即 dispatch——插嘴语义（二轮评审显式拍板）', async () => {
  // 拍板结论：放行在 lane 决策处 ⇒ 窗口外的同发送者消息不再串行在
  // 运行中的 turn 之后（v2.5.0–v2.6.0 的意外串行被放弃，c2c 恢复
  // pre-v2.5.0 插嘴语义，对齐框架 createInboundDebounceFlush 契约；
  // 窗口内合并不受影响）。本用例钉住该决策：turn A 运行中，窗口外的
  // 文件 2 必须能 dispatch（真实框架里它 exclusive 入场 abort turn A，
  // 插件级测试钉 dispatch 时机即可）。修复前（admission === completion）
  // 文件 2 会排在 turn A 之后——本用例红。
  let releaseTurn!: () => void;
  const turnHanging = new Promise<void>((r) => {
    releaseTurn = r;
  });
  const scenario = setupScenario({ debounceMs: 120 }, turnHanging);

  const file1 = makeC2CMsgAndCtx({
    content: '',
    assembledBody: { webBody: '[文件] 1.pdf', agentBody: '[文件] 1.pdf', rawBody: '' },
  });
  const p1 = fire(scenario, file1);
  await keepAlive(sleep(250)); // 窗口过 → turn A 已入 lane 且运行中（hang）
  assert.equal(scenario.captured.length, 1);

  const file2 = makeC2CMsgAndCtx({
    content: '',
    assembledBody: { webBody: '[文件] 2.pdf', agentBody: '[文件] 2.pdf', rawBody: '' },
  });
  const p2 = fire(scenario, file2); // 窗口外、非旁路 → 新 buffer
  await keepAlive(sleep(450)); // 文件 2 的窗口走完 → flush → dispatch
  assert.equal(
    scenario.captured.length,
    2,
    'out-of-window message must dispatch while previous turn still runs (interjection semantics)',
  );
  assert.ok((scenario.captured[1]!.ingest.textForAgent as string).includes('2.pdf'));

  releaseTurn();
  await keepAlive(Promise.all([p1, p2]));
});

await test('挂起 ask_user 的整单答案在 turn 运行中立即被消费并提交（死锁类钉子）', async () => {
  installFakeSubmitter();
  // 与 /stop 同一诉求、但后果更重：ask_user turn 运行中（等待答案），
  // 答案若被同 key 链排队即死锁——答案等 turn 完成、turn 等答案。
  // 现在的机制：多题文本在**入队口**（debouncer 之外）被拦截层消费并
  // 直提整单答案 ⇒ 既不排队、也不成轮（成轮 = 白烧一轮 + 重问循环）。
  let releaseTurn!: () => void;
  const turnHanging = new Promise<void>((r) => {
    releaseTurn = r;
  });
  const scenario = setupScenario({ debounceMs: 120 }, turnHanging);
  const senderId = 'USER_ASK'; // 独立 sender 防 pending 跨测试污染
  const ask = makeC2CMsgAndCtx({
    senderId,
    content: '帮我选一下',
    assembledBody: { webBody: '帮我选一下', agentBody: '帮我选一下', rawBody: '帮我选一下' },
  });
  const p1 = fire(scenario, ask);
  await keepAlive(sleep(250)); // ask turn 已入 lane 且运行中（模拟挂起 ask_user）
  assert.equal(scenario.captured.length, 1);

  registerPendingMultiQuestion(
    'test-account',
    'q-deadlock-pin',
    'c2c',
    senderId,
    [{ header: '题1', question: '选一个', options: ['a', 'b'] }],
    200, // 短 TTL：cleanup timer 不悬挂测试进程
    undefined,
    'sequential',
    'qqbot:test:USER_ASK',
  );
  const answer = makeC2CMsgAndCtx({
    senderId,
    content: '1: a',
    assembledBody: { webBody: '1: a', agentBody: '1: a', rawBody: '1: a' },
  });
  const p2 = fire(scenario, answer); // 入队口消费：不得被运行中的 turn 排队
  await keepAlive(sleep(80));
  assert.equal(
    scenario.captured.length,
    1,
    '整单答案不得成轮（拦截层消费 + 插件直提；成轮 = 白烧一轮 + 重问循环）',
  );
  assert.equal(submitCalls.length, 1, '答案必须被直提一次');
  assert.equal(submitCalls[0]!.text, '1: a', '直提的整单文本');
  assert.equal(submitCalls[0]!.sessionKey, 'qqbot:test:USER_ASK', '直提必须带框架 sessionKey');

  releaseTurn();
  await keepAlive(Promise.all([p1, p2]));
  uninstallFakeSubmitter();
});

await test('到达顺序排序：入队顺序颠倒时按本地到达序排序（平台 timestamp 乱序不影响），载体 = 本地最新到达', async () => {
  const scenario = setupScenario({ debounceMs: W });
  const base = Date.now();
  // 用户真实发送序：文件先发（本地到达早）、说明后发（晚 1s）；快消息（文字）
  // 先完成中间件先入队，慢消息（附件下载耗时）后入队。平台 timestamp 与
  // 本地到达序**刻意相反**（timestamp 与到达序脱钩，issue #156）⇒ 排序权威必须是
  // 本地到达戳，平台 timestamp 仅作回落。
  const file = makeC2CMsgAndCtx({
    content: '',
    receivedAt: base,
    timestamp: new Date(base + 9000).toISOString(),
    assembledBody: { webBody: '[文件] early.pdf', agentBody: '[文件] early.pdf', rawBody: '' },
  });
  const text = makeC2CMsgAndCtx({
    content: '后到的说明',
    receivedAt: base + 1000,
    timestamp: new Date(base).toISOString(),
    assembledBody: { webBody: '后到的说明', agentBody: '后到的说明', rawBody: '后到的说明' },
  });

  const pt = fire(scenario, text); // 先入队（中间件完成顺序）
  await sleep(20);
  const pf = fire(scenario, file); // 后入队（本地到达更早）
  await keepAlive(Promise.all([pt, pf]));

  assert.equal(scenario.captured.length, 1);
  const { ingest, params } = scenario.captured[0]!;
  const body = ingest.textForAgent as string;
  assert.ok(
    body.indexOf('[消息 1/2]\n[文件] early.pdf') < body.indexOf('[消息 2/2]\n后到的说明'),
    'arrival order must follow local arrival stamps, not platform timestamp',
  );
  // 载体 = 本地最新到达（text），锚点取其 messageId
  assert.equal(params.raw.messageId, text.msg.messageId);
});

await test('入队 await 语义：promise 在 flush dispatch 完成后才 resolve（typing 续命）', async () => {
  const scenario = setupScenario({ debounceMs: 150 });
  const one = makeC2CMsgAndCtx({
    content: 'hold',
    assembledBody: { webBody: 'hold', agentBody: 'hold', rawBody: 'hold' },
  });
  const p = fire(scenario, one);
  // 窗口未过：无 dispatch，promise 未 resolve
  const early = await Promise.race([p.then(() => 'done' as const), sleep(20).then(() => 'pending' as const)]);
  assert.equal(early, 'pending');
  assert.equal(scenario.captured.length, 0);
  await keepAlive(p); // resolve 时 dispatch 必已完成
  assert.equal(scenario.captured.length, 1, 'enqueue promise must resolve after flush dispatch');
});

await test('滑动窗口：窗口期内的新消息重置计时（宽窗口防事件循环抖动）', async () => {
  // 用 400ms 窗口：入队间隙需 >400ms 的事件循环停顿才会破坏前提（CI 低概率），
  // 断言点的裕量同样放大；计时器按到期顺序执行，后断言稳健
  const W2 = 400;
  const scenario = setupScenario({ debounceMs: W2 });
  const a = makeC2CMsgAndCtx({ content: 'a', assembledBody: { webBody: 'a', agentBody: 'a', rawBody: 'a' } });
  const b = makeC2CMsgAndCtx({ content: 'b', assembledBody: { webBody: 'b', agentBody: 'b', rawBody: 'b' } });

  const pa = fire(scenario, a);
  await sleep(120); // 30% 窗口：未过
  const pb = fire(scenario, b); // 重置计时，deadline = b + 400ms
  const mid = await Promise.race([Promise.all([pa, pb]).then(() => 'flushed' as const), sleep(280).then(() => 'pending' as const)]);
  assert.equal(mid, 'pending', `flushed too early (~400ms after a, only ~280ms after b)`);
  await keepAlive(Promise.all([pa, pb]));
  assert.equal(scenario.captured.length, 1);
  assert.ok((scenario.captured[0]!.ingest.textForAgent as string).includes('a'));
  assert.ok((scenario.captured[0]!.ingest.textForAgent as string).includes('b'));
});

await test('超窗消息 → 各自独立 dispatch', async () => {
  const scenario = setupScenario({ debounceMs: W });
  const a = makeC2CMsgAndCtx({ content: '先到', assembledBody: { webBody: '先到', agentBody: '先到', rawBody: '先到' } });
  const b = makeC2CMsgAndCtx({ content: '后到', assembledBody: { webBody: '后到', agentBody: '后到', rawBody: '后到' } });
  await keepAlive(fire(scenario, a)); // await 到第一次 flush 完成
  await keepAlive(fire(scenario, b));
  assert.equal(scenario.captured.length, 2);
  assert.equal(scenario.captured[0]!.ingest.textForAgent, '先到');
  assert.equal(scenario.captured[1]!.ingest.textForAgent, '后到');
});

await test('不同发送者互不合并', async () => {
  const scenario = setupScenario({ debounceMs: W });
  const u1 = makeC2CMsgAndCtx({ senderId: 'USER_1', content: '来自1', assembledBody: { webBody: '来自1', agentBody: '来自1', rawBody: '来自1' } });
  const u2 = makeC2CMsgAndCtx({ senderId: 'USER_2', content: '来自2', assembledBody: { webBody: '来自2', agentBody: '来自2', rawBody: '来自2' } });
  const p1 = fire(scenario, u1);
  const p2 = fire(scenario, u2);
  await keepAlive(Promise.all([p1, p2]));
  assert.equal(scenario.captured.length, 2);
  assert.equal(scenario.captured[0]!.ingest.textForAgent, '来自1');
  assert.equal(scenario.captured[1]!.ingest.textForAgent, '来自2');
});

await test('防抖中途禁用：pending buffer 先冲刷再返回 false（消息不乱序）', async () => {
  const scenario = setupScenario({ debounceMs: 200 });
  const old = makeC2CMsgAndCtx({ content: '旧消息', assembledBody: { webBody: '旧消息', agentBody: '旧消息', rawBody: '旧消息' } });
  const fresh = makeC2CMsgAndCtx({ content: '新消息', assembledBody: { webBody: '新消息', agentBody: '新消息', rawBody: '新消息' } });

  const pOld = fire(scenario, old); // 进 buffer
  await sleep(30);
  (scenario.account.config as any).inboundDebounce = { debounceMs: 0 }; // 配置热更新为关闭
  // 返回 false 前必须先把该发送者的 pending buffer 冲刷掉（保序）
  assert.equal(await keepAlive(fire(scenario, fresh)), false);
  await keepAlive(pOld);
  assert.equal(scenario.captured.length, 1, 'pending buffer must be flushed before returning false');
  assert.equal(scenario.captured[0]!.ingest.textForAgent, '旧消息');
});

await test('群消息 → 返回 false（不接管，调用方走直发）', async () => {
  const scenario = setupScenario({ debounceMs: W });
  const g = makeC2CMsgAndCtx({ scope: 'group', content: '群消息' });
  assert.equal(await fire(scenario, g), false);
  await sleep(60);
  assert.equal(scenario.captured.length, 0);
});

await test('防抖关闭（debounceMs: 0）→ 返回 false', async () => {
  const scenario = setupScenario({ debounceMs: 0 });
  const one = makeC2CMsgAndCtx({ content: 'x' });
  assert.equal(await fire(scenario, one), false);
  await sleep(60);
  assert.equal(scenario.captured.length, 0);
});

await test('退出冲刷：flushAllC2CInboundDebouncers 强制发出窗口内 pending 消息', async () => {
  const scenario = setupScenario({ debounceMs: 10_000 });
  const a = makeC2CMsgAndCtx({ content: 'pending', assembledBody: { webBody: 'pending', agentBody: 'pending', rawBody: 'pending' } });
  const pa = fire(scenario, a);
  assert.equal(scenario.captured.length, 0);
  await keepAlive(flushAllC2CInboundDebouncers());
  assert.equal(scenario.captured.length, 1, 'flushKey should force-dispatch pending buffer');
  assert.equal(scenario.captured[0]!.ingest.textForAgent, 'pending');
  await keepAlive(pa); // 冲刷触发 onFlush，入队 promise 随之 resolve
});

// ── 结果 ──

console.log(`\n${'-'.repeat(50)}`);
if (failed > 0) {
  console.log(`✗ ${failed} failed, ${passed} passed`);
  for (const t of failedTests) console.log(`  - ${t}`);
  process.exit(1);
}
console.log(`✓ all ${passed} tests passed`);
