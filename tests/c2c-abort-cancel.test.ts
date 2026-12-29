/**
 * 私聊中断取消（issue #263 任务 B）· 行为回归
 *
 * 覆盖验收主线：
 * 1. **A、B、中断、C**：窗口内授权成功 ⇒ **只提交中断和 C**，A/B 的等待者
 *    均结束（不泄漏、不悬挂）；
 * 2. **「/status」回归**：换成普通命令 ⇒ 先提交 A+B（不被误取消）；
 * 3. 授权延迟（结算晚于窗口到期）/ 连续中断 / 防抖关闭 / 跨账号 /
 *    跨发送者 / 已有任务在跑 / 退出清理 / 等待者释放；
 * 4. **fail-closed**：未授权 / 授权异常 / 授权超时 ⇒ A、B、C 全部保留并照常
 *    提交，**无伪造回执**；
 * 5. 触发边界：`/stop`触发取消；引用伪指令、语音转写、
 *    附件名、ask_user 交互答案（单题）、问答输入**不**触发取消；
 *    文件/附件、语音消息的取消边界；
 * 6. 中断**不重复执行**（同一消息不得派发两次）、**不阻塞队列**。
 *
 * 时序控制：防抖窗口用短窗口（120ms）+ 明确同步点（`sleep`）复现竞态；
 * 授权时序用授权器替换钩子精确控制（延迟 / 抛错 / 不返回 / 按 cfg 裁决）。
 *
 * 运行方式: npx tsx tests/c2c-abort-cancel.test.ts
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

/**
 * 框架 debouncer 的 flush timer 是 unref() 的：裸测试环境里若无其他
 * ref'd 定时器，事件循环会在 flush 前空转退出。等待依赖 flush timer 的
 * promise 时用本 helper 挂一个 ref'd 心跳。
 */
async function keepAlive<T>(p: Promise<T>): Promise<T> {
  const heartbeat = setInterval(() => {}, 50);
  try {
    return await p;
  } finally {
    clearInterval(heartbeat);
  }
}

/** 超时护栏：等待者悬挂时给出明确失败，而不是整个测试进程挂死 */
async function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} 超时（${ms}ms）未结束——等待者悬挂`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ── 真实模块 ──

const {
  enqueueC2CInboundMessage,
  flushAllC2CInboundDebouncers,
  resetC2CInboundDebouncersForTest,
} = await import('../src/features/inbound-debounce.ts');
const { _resetAdaptersCache } = await import('../src/adapter/resolve.ts');
const { registerGateway } = await import('../src/outbound/outbound-service.ts');
const {
  _setC2CAbortAuthorizerForTest,
  _setC2CAbortAuthTimeoutForTest,
  resetC2CAbortLedgerForTest,
} = await import('../src/features/c2c-abort-ledger.ts');
const { resolveCommandAuthorizationAsync, evaluateInboundCommandIntake } = await import('../src/features/command-intake.ts');
const { registerPendingSingleQuestion } = await import('../src/features/question-helpers.ts');

// ── 测试基础设施（对齐 inbound-debounce.test.ts）──

interface CapturedInbound {
  params: any;
  ingest: any;
  ctxPayload: any;
}

function makeFakeRuntime(
  captured: CapturedInbound[],
  opts: { hang?: Promise<void>; cfg?: Record<string, unknown> } = {},
) {
  let pendingCtxPayload: any;
  // routed 派发入口（测试桩）：模拟框架 lane 仲裁——真实框架在 session lane
  // 接纳 turn 时调用 replyOptions.turnAdoptionLifecycle 的 onAdopted。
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
          // 测试桩：给插件的 resolveTurn 结果挂 runDispatch（routed 形状，
          // 对应 core 的 dispatchRoutedChannelTurn）。
          const adapter = params.adapter;
          const originalResolveTurn = adapter.resolveTurn;
          adapter.resolveTurn = (...args: any[]) => {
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
          if (opts.hang) await opts.hang;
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
    // adapters.getConfig = bindMethod(config, 'current') ⇒ current 必须是函数
    config: { current: () => opts.cfg ?? {} },
  } as any;
}

function installFakeGateway(accountId = 'test-account') {
  registerGateway(accountId, {
    sendText: async () => ({ id: 'out-1', timestamp: Date.now() }),
    sendMedia: async () => ({ id: 'media-out' }),
  } as any);
}

let msgSeq = 0;

function makeC2CMsgAndCtx(overrides: {
  content?: string;
  senderId?: string;
  receivedAt?: number;
  assembledBody?: any;
  processedAttachments?: any;
  attachments?: unknown[];
  /** 准入结论（access-control 中间件写入 ctx.state 的真实事实）；默认已放行 */
  admitted?: boolean;
} = {}) {
  msgSeq += 1;
  const msg = {
    kind: 'c2c',
    messageId: `c2c-msg-${msgSeq}`,
    content: overrides.content ?? '',
    senderId: overrides.senderId ?? 'USER_ABORT',
    senderName: 'UserAbort',
    attachments: overrides.attachments ?? [],
    replyTarget: { scope: 'c2c', targetId: overrides.senderId ?? 'USER_ABORT' },
    mentions: [],
    timestamp: new Date().toISOString(),
    raw: {},
  } as any;
  const ctx = {
    state: {
      // 对齐 access-control 中间件：到达防抖器的消息都是已放行的（未放行的
      // 消息进不了 handleMessage）——授权事实读自 ctx.state，不得凭空构造。
      channelAdmission: { admitted: overrides.admitted ?? true, reason: 'test-admitted' },
      ...(overrides.assembledBody ? { assembledBody: overrides.assembledBody } : {}),
      ...(overrides.processedAttachments ? { processedAttachments: overrides.processedAttachments } : {}),
    },
    // 对齐 SDK：ctx.message 是平台原始消息（携带 senderId；判定作用域与
    // 授权上下文都从这里读，见 buildCommandScope / shouldDebounceC2CItem）
    message: { content: msg.content, senderId: msg.senderId },
    ...(overrides.receivedAt !== undefined ? { receivedAt: overrides.receivedAt } : {}),
    signal: undefined,
  } as any;
  return { msg, ctx };
}

function makeAccount(accountId = 'test-account', inboundDebounce?: any): any {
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

function setupScenario(
  inboundDebounce?: any,
  opts: { hang?: Promise<void>; cfg?: Record<string, unknown>; accountId?: string } = {},
) {
  resetC2CInboundDebouncersForTest();
  resetC2CAbortLedgerForTest();
  _resetAdaptersCache();
  installFakeGateway(opts.accountId ?? 'test-account');
  const captured: CapturedInbound[] = [];
  const runtime = makeFakeRuntime(captured, opts);
  return {
    account: makeAccount(opts.accountId ?? 'test-account', inboundDebounce),
    runtime,
    captured,
  };
}

function fire(scenario: { account: any; runtime: any }, mc: { msg: any; ctx: any }): Promise<boolean> {
  return enqueueC2CInboundMessage(mc.ctx, mc.msg, scenario.account, scenario.runtime);
}

/** 派发文本（中断走 textForCommands，普通消息走 textForAgent） */
function dispatchedText(c: CapturedInbound): string {
  return String(c.ingest?.textForAgent ?? c.ingest?.textForCommands ?? '');
}

/**
 * 确定性的「已授权」授权器：走**真实契约**，但把 cfg 覆盖为「名单含本发送者」
 * ⇒ 授权 ⇒ cancellable（能力注入 { supported: true }，私聊逐项取消已实现）。
 */
function installAuthorizedAuthorizer(): void {
  _setC2CAbortAuthorizerForTest(async (params) =>
    resolveCommandAuthorizationAsync({
      ...params,
      cfg: { commands: { allowFrom: { qqbot: [params.decision.scope.senderId] } } },
    }),
  );
}

function restoreDefaultAuthorizer(): void {
  _setC2CAbortAuthorizerForTest(null);
  _setC2CAbortAuthTimeoutForTest(5_000);
}

function body(text: string): any {
  return { webBody: text, agentBody: text, rawBody: text };
}

const W = 120;

// ── 1. 主线：A、B、中断、C ─────────────────────────────────────────────

group('主线：窗口内 A、B、中断、C');

await test('授权成功 ⇒ 只提交中断和 C；A/B 的等待者均结束', async () => {
  const scenario = setupScenario({ debounceMs: W });
  installAuthorizedAuthorizer();
  const a = makeC2CMsgAndCtx({ content: 'A 内容', assembledBody: body('A 内容') });
  const b = makeC2CMsgAndCtx({ content: 'B 内容', assembledBody: body('B 内容') });
  const stop = makeC2CMsgAndCtx({ content: '/stop', assembledBody: body('/stop') });
  const c = makeC2CMsgAndCtx({ content: 'C 内容', assembledBody: body('C 内容') });

  const pA = fire(scenario, a);
  const pB = fire(scenario, b);
  await sleep(20);
  const pStop = fire(scenario, stop);
  await sleep(20);
  const pC = fire(scenario, c);

  // 等待者全部结束（A/B 被取消 ⇒ 不得悬挂）
  await keepAlive(withTimeout(Promise.all([pA, pB, pStop, pC]), 3000, 'A/B/中断/C 入队'));
  restoreDefaultAuthorizer();

  assert.equal(scenario.captured.length, 2, `只应提交中断与 C，实际 ${scenario.captured.length} 次派发`);
  assert.equal(dispatchedText(scenario.captured[0]!), '/stop', '第一条必须是中断请求本身');
  assert.ok(
    !dispatchedText(scenario.captured[0]!).includes('A 内容'),
    '中断不得与 A/B 合并（合并会把中断稀释掉）',
  );
  assert.equal(dispatchedText(scenario.captured[1]!), 'C 内容', '中断之后的 C 必须保留并提交');
});

await test('A/B 的内容不得出现在任何一次派发里（消息误删红线）', async () => {
  const scenario = setupScenario({ debounceMs: W });
  installAuthorizedAuthorizer();
  const a = makeC2CMsgAndCtx({ content: 'AAA 独有内容', assembledBody: body('AAA 独有内容') });
  const b = makeC2CMsgAndCtx({ content: 'BBB 独有内容', assembledBody: body('BBB 独有内容') });
  const stop = makeC2CMsgAndCtx({ content: '/stop', assembledBody: body('/stop') });

  const pA = fire(scenario, a);
  const pB = fire(scenario, b);
  await sleep(20);
  const pStop = fire(scenario, stop);
  await keepAlive(withTimeout(Promise.all([pA, pB, pStop]), 3000, '入队'));
  restoreDefaultAuthorizer();

  const texts = scenario.captured.map(dispatchedText).join('\n');
  assert.ok(!texts.includes('AAA 独有内容'), 'A 不得被提交');
  assert.ok(!texts.includes('BBB 独有内容'), 'B 不得被提交');
  assert.ok(texts.includes('/stop'), '中断必须被转交');
});

await test('/status 回归：普通命令不取消 A+B（先提交 A+B，再提交命令）', async () => {
  const scenario = setupScenario({ debounceMs: W });
  const a = makeC2CMsgAndCtx({ content: 'A 内容', assembledBody: body('A 内容') });
  const b = makeC2CMsgAndCtx({ content: 'B 内容', assembledBody: body('B 内容') });
  const status = makeC2CMsgAndCtx({ content: '/status', assembledBody: body('/status') });

  const pA = fire(scenario, a);
  const pB = fire(scenario, b);
  await sleep(20);
  const pStatus = fire(scenario, status);
  await keepAlive(withTimeout(Promise.all([pA, pB, pStatus]), 3000, '入队'));

  assert.equal(scenario.captured.length, 2, `A+B 合并一次 + 命令一次，实际 ${scenario.captured.length}`);
  const first = dispatchedText(scenario.captured[0]!);
  assert.ok(first.includes('A 内容') && first.includes('B 内容'), 'A+B 必须先合并提交');
  assert.equal(dispatchedText(scenario.captured[1]!), '/status', '命令原样直发');
});

await test('/stop（斜杠命令形态的中断）同样取消 A/B', async () => {
  const scenario = setupScenario({ debounceMs: W });
  installAuthorizedAuthorizer();
  const a = makeC2CMsgAndCtx({ content: 'A 内容', assembledBody: body('A 内容') });
  const stop = makeC2CMsgAndCtx({ content: '/stop', assembledBody: body('/stop') });
  const pA = fire(scenario, a);
  await sleep(20);
  const pStop = fire(scenario, stop);
  await keepAlive(withTimeout(Promise.all([pA, pStop]), 3000, '入队'));
  restoreDefaultAuthorizer();
  assert.equal(scenario.captured.length, 1, `只应提交 /stop，实际 ${scenario.captured.length}`);
  assert.equal(dispatchedText(scenario.captured[0]!), '/stop');
});

await test('裸词「停止」作为普通消息保留', async () => {
  const scenario = setupScenario({ debounceMs: W });
  installAuthorizedAuthorizer();
  const a = makeC2CMsgAndCtx({ content: 'A 内容', assembledBody: body('A 内容') });
  const stop = makeC2CMsgAndCtx({ content: '停止', assembledBody: body('停止') });
  const pA = fire(scenario, a);
  await sleep(20);
  const pStop = fire(scenario, stop);
  await keepAlive(withTimeout(Promise.all([pA, pStop]), 3000, '入队'));
  restoreDefaultAuthorizer();
  assert.equal(scenario.captured.length, 1);
  assert.match(dispatchedText(scenario.captured[0]!), /A 内容[\s\S]*停止/);
});

// ── 2. fail-closed：未授权 / 授权异常 / 授权超时 ─────────────────────────

group('fail-closed：未授权 / 授权异常 / 授权超时');

await test('未授权 ⇒ A、B、C 全部保留并照常提交（无伪造回执）', async () => {
  const scenario = setupScenario({ debounceMs: W });
  _setC2CAbortAuthorizerForTest(async (params) =>
    resolveCommandAuthorizationAsync({ ...params, cfg: { commands: { allowFrom: { qqbot: ['OTHER_SENDER'] } } } }),
  );
  const a = makeC2CMsgAndCtx({ content: 'A 内容', assembledBody: body('A 内容') });
  const b = makeC2CMsgAndCtx({ content: 'B 内容', assembledBody: body('B 内容') });
  const stop = makeC2CMsgAndCtx({ content: '/stop', assembledBody: body('/stop') });
  const c = makeC2CMsgAndCtx({ content: 'C 内容', assembledBody: body('C 内容') });

  const pA = fire(scenario, a);
  const pB = fire(scenario, b);
  await sleep(20);
  const pStop = fire(scenario, stop);
  await sleep(20);
  const pC = fire(scenario, c);
  await keepAlive(withTimeout(Promise.all([pA, pB, pStop, pC]), 3000, '入队'));
  restoreDefaultAuthorizer();

  const texts = scenario.captured.map(dispatchedText).join('\n');
  assert.ok(texts.includes('A 内容'), '未授权时 A 必须保留');
  assert.ok(texts.includes('B 内容'), '未授权时 B 必须保留');
  assert.ok(texts.includes('C 内容'), '未授权时 C 必须保留');
  assert.ok(texts.includes('/stop'), '中断本身仍要转交（核心按自己的策略处理）');
});

await test('真实 SDK 授权：allowFrom 不含发送者 ⇒ 不取消（fail-closed）', async () => {
  const scenario = setupScenario(
    { debounceMs: W },
    { cfg: { commands: { allowFrom: { qqbot: ['OTHER_SENDER'] } } } },
  );
  const a = makeC2CMsgAndCtx({ content: 'A 内容', assembledBody: body('A 内容') });
  const stop = makeC2CMsgAndCtx({ content: '/stop', assembledBody: body('/stop') });
  const pA = fire(scenario, a);
  await sleep(20);
  const pStop = fire(scenario, stop);
  await keepAlive(withTimeout(Promise.all([pA, pStop]), 3000, '入队'));
  const texts = scenario.captured.map(dispatchedText).join('\n');
  assert.ok(texts.includes('A 内容'), '未授权时 A 必须保留');
});

await test('真实 SDK 授权：allowFrom 含发送者 ⇒ 取消', async () => {
  const scenario = setupScenario({ debounceMs: W }, { cfg: { commands: { allowFrom: { qqbot: ['USER_ABORT'] } } } });
  const a = makeC2CMsgAndCtx({ content: 'A 内容', assembledBody: body('A 内容') });
  const stop = makeC2CMsgAndCtx({ content: '/stop', assembledBody: body('/stop') });
  const pA = fire(scenario, a);
  await sleep(20);
  const pStop = fire(scenario, stop);
  await keepAlive(withTimeout(Promise.all([pA, pStop]), 3000, '入队'));
  const texts = scenario.captured.map(dispatchedText).join('\n');
  assert.ok(!texts.includes('A 内容'), '名单内的发送者 ⇒ A 应被取消');
  assert.ok(texts.includes('/stop'), '中断必须转交');
});

await test('授权抛错 ⇒ 不取消（fail-closed），消息照常提交', async () => {
  const scenario = setupScenario({ debounceMs: W });
  _setC2CAbortAuthorizerForTest(async () => {
    throw new Error('authorization exploded');
  });
  const a = makeC2CMsgAndCtx({ content: 'A 内容', assembledBody: body('A 内容') });
  const stop = makeC2CMsgAndCtx({ content: '/stop', assembledBody: body('/stop') });
  const pA = fire(scenario, a);
  await sleep(20);
  const pStop = fire(scenario, stop);
  await keepAlive(withTimeout(Promise.all([pA, pStop]), 3000, '入队'));
  restoreDefaultAuthorizer();
  const texts = scenario.captured.map(dispatchedText).join('\n');
  assert.ok(texts.includes('A 内容'), '授权异常时 A 必须保留');
  assert.ok(texts.includes('/stop'), '中断仍要转交');
});

await test('授权超时（不返回）⇒ 不取消，且闸门不悬挂', async () => {
  const scenario = setupScenario({ debounceMs: W });
  _setC2CAbortAuthorizerForTest(() => new Promise(() => {}));
  _setC2CAbortAuthTimeoutForTest(50);
  const a = makeC2CMsgAndCtx({ content: 'A 内容', assembledBody: body('A 内容') });
  const stop = makeC2CMsgAndCtx({ content: '/stop', assembledBody: body('/stop') });
  const pA = fire(scenario, a);
  await sleep(20);
  const pStop = fire(scenario, stop);
  await keepAlive(withTimeout(Promise.all([pA, pStop]), 3000, '入队'));
  restoreDefaultAuthorizer();
  const texts = scenario.captured.map(dispatchedText).join('\n');
  assert.ok(texts.includes('A 内容'), '授权超时时 A 必须保留');
  assert.ok(texts.includes('/stop'), '中断仍要转交（闸门超时不得堵死队列）');
});

// ── 3. 时序与边界 ───────────────────────────────────────────────────────

group('时序与边界');

await test('授权延迟（结算晚于窗口到期）⇒ 仍在提交前取消 A/B', async () => {
  const scenario = setupScenario({ debounceMs: W });
  _setC2CAbortAuthorizerForTest(async (params) => {
    await sleep(W * 2);
    return resolveCommandAuthorizationAsync({
      ...params,
      cfg: { commands: { allowFrom: { qqbot: [params.decision.scope.senderId] } } },
    });
  });
  const a = makeC2CMsgAndCtx({ content: 'A 内容', assembledBody: body('A 内容') });
  const stop = makeC2CMsgAndCtx({ content: '/stop', assembledBody: body('/stop') });
  const pA = fire(scenario, a);
  await sleep(20);
  const pStop = fire(scenario, stop);
  await keepAlive(withTimeout(Promise.all([pA, pStop]), 5000, '入队'));
  restoreDefaultAuthorizer();
  const texts = scenario.captured.map(dispatchedText).join('\n');
  assert.ok(!texts.includes('A 内容'), '授权在提交前结算 ⇒ A 仍应被取消');
  assert.ok(texts.includes('/stop'), '中断必须转交');
});

await test('连续中断：第二次中断仍被转交，且不重复提交任何消息', async () => {
  const scenario = setupScenario({ debounceMs: W });
  installAuthorizedAuthorizer();
  const a = makeC2CMsgAndCtx({ content: 'A 内容', assembledBody: body('A 内容') });
  const s1 = makeC2CMsgAndCtx({ content: '/stop', assembledBody: body('/stop') });
  const s2 = makeC2CMsgAndCtx({ content: '/stop', assembledBody: body('/stop') });
  const pA = fire(scenario, a);
  await sleep(20);
  const p1 = fire(scenario, s1);
  await sleep(20);
  const p2 = fire(scenario, s2);
  await keepAlive(withTimeout(Promise.all([pA, p1, p2]), 3000, '入队'));
  restoreDefaultAuthorizer();

  const texts = scenario.captured.map(dispatchedText);
  assert.ok(!texts.join('\n').includes('A 内容'), 'A 必须被取消');
  assert.equal(texts.filter((t) => t === '/stop').length, 2, '两次中断各转交一次（不重复执行）');
});

await test('防抖关闭 ⇒ 中断仍被转交（交还调用方直发，不吞掉）', async () => {
  const scenario = setupScenario({ debounceMs: 0 });
  const stop = makeC2CMsgAndCtx({ content: '/stop', assembledBody: body('/stop') });
  // 防抖关闭 ⇒ enqueue 返回 false（调用方直发），此处只断言「未被吞掉」
  const handled = await keepAlive(withTimeout(fire(scenario, stop), 2000, '中断入队'));
  assert.equal(handled, false, '防抖关闭 ⇒ 不接管（交还调用方直发）');
  assert.equal(scenario.captured.length, 0, '直发由调用方负责（此处只验证中断未被吞）');
});

await test('防抖中途关闭：pending buffer 先冲刷，中断照常转交', async () => {
  const scenario = setupScenario({ debounceMs: W });
  const a = makeC2CMsgAndCtx({ content: 'A 内容', assembledBody: body('A 内容') });
  const pA = fire(scenario, a);
  await sleep(20);
  // 防抖配置改为 0（热更新）⇒ 下一条走直发路径
  scenario.account.config.inboundDebounce = { debounceMs: 0 };
  const stop = makeC2CMsgAndCtx({ content: '/stop', assembledBody: body('/stop') });
  const handled = await keepAlive(withTimeout(fire(scenario, stop), 3000, '中断入队'));
  await keepAlive(withTimeout(pA, 3000, 'A 入队'));
  assert.equal(handled, false, '防抖关闭 ⇒ 交还调用方直发');
  const texts = scenario.captured.map(dispatchedText).join('\n');
  assert.ok(texts.includes('A 内容'), '旧 buffer 先冲刷（A 照常提交）');
});

await test('跨发送者：A 的中断不取消 B 发送者的待提交消息', async () => {
  const scenario = setupScenario({ debounceMs: W });
  installAuthorizedAuthorizer();
  const aOther = makeC2CMsgAndCtx({
    senderId: 'USER_OTHER',
    content: '别人的消息',
    assembledBody: body('别人的消息'),
  });
  const mine = makeC2CMsgAndCtx({ content: '我的消息', assembledBody: body('我的消息') });
  const stop = makeC2CMsgAndCtx({ content: '/stop', assembledBody: body('/stop') });

  const pOther = fire(scenario, aOther);
  const pMine = fire(scenario, mine);
  await sleep(20);
  const pStop = fire(scenario, stop);
  await keepAlive(withTimeout(Promise.all([pOther, pMine, pStop]), 3000, '入队'));
  restoreDefaultAuthorizer();

  const texts = scenario.captured.map(dispatchedText).join('\n');
  assert.ok(texts.includes('别人的消息'), '别的发送者的消息不得被取消');
  assert.ok(!texts.includes('我的消息'), '同发送者的待提交消息应被取消');
});

await test('跨账号：账号 A 的中断不取消账号 B 的待提交消息', async () => {
  const scenarioA = setupScenario({ debounceMs: W }, { accountId: 'acc-a' });
  installAuthorizedAuthorizer();
  const scenarioB = setupScenario({ debounceMs: W }, { accountId: 'acc-b' });
  installAuthorizedAuthorizer();
  const mineB = makeC2CMsgAndCtx({
    senderId: 'USER_ABORT',
    content: 'B 账号的消息',
    assembledBody: body('B 账号的消息'),
  });
  const pB = fire(scenarioB, mineB);
  await sleep(20);
  // 账号 A 的中断（另一个防抖器实例）
  const stopA = makeC2CMsgAndCtx({
    senderId: 'USER_ABORT',
    content: '/stop',
    assembledBody: body('/stop'),
  });
  const pA = fire(scenarioA, stopA);
  await keepAlive(withTimeout(Promise.all([pB, pA]), 3000, '入队'));
  restoreDefaultAuthorizer();

  const texts = scenarioB.captured.map(dispatchedText).join('\n');
  assert.ok(texts.includes('B 账号的消息'), '跨账号不得互相取消');
});

await test('已有任务在跑时，中断不被运行中的 turn 阻塞（及时入 lane）', async () => {
  let release!: () => void;
  const hang = new Promise<void>((r) => {
    release = r;
  });
  const scenario = setupScenario({ debounceMs: W }, { hang });
  const a = makeC2CMsgAndCtx({ content: 'A 内容', assembledBody: body('A 内容') });
  // A 先进窗口并提交（turn 挂起）
  const pA = fire(scenario, a);
  await sleep(W * 2);
  assert.equal(scenario.captured.length, 1, 'A 应已提交（turn 运行中）');

  const stop = makeC2CMsgAndCtx({ content: '/stop', assembledBody: body('/stop') });
  const pStop = fire(scenario, stop);
  // 中断的 turn 必须在运行中的 turn 释放前就进入框架 lane（captured 收到
  // 它）——「及时转交」指入 lane，而非 dispatch 完成（enqueue 按设计阻塞到
  // 本批 dispatch 完成，typing 续命语义）。
  await keepAlive(withTimeout(sleep(100).then(() => {
    assert.equal(
      scenario.captured.length,
      2,
      `运行中的 turn 不得阻塞中断转交（实际 ${scenario.captured.length} 次派发）`,
    );
    assert.equal(dispatchedText(scenario.captured[1]!), '/stop', '第二条派发必须是中断本身');
  }), 2000, '中断转交'));
  release();
  await keepAlive(withTimeout(Promise.all([pA, pStop]), 3000, 'A/中断 入队'));
});

await test('退出冲刷：窗口内消息在 flushAll 时被发出（不被中断标记牵连）', async () => {
  const scenario = setupScenario({ debounceMs: W });
  const a = makeC2CMsgAndCtx({ content: 'A 内容', assembledBody: body('A 内容') });
  const pA = fire(scenario, a);
  await sleep(20);
  await keepAlive(withTimeout(flushAllC2CInboundDebouncers(), 3000, '退出冲刷'));
  await keepAlive(withTimeout(pA, 3000, 'A 入队'));
  assert.equal(scenario.captured.length, 1, '退出冲刷必须发出窗口内的消息');
  assert.ok(dispatchedText(scenario.captured[0]!).includes('A 内容'));
});

await test('纯附件消息（文件/图片）可被取消（ordinary 类别）', async () => {
  const scenario = setupScenario({ debounceMs: W });
  installAuthorizedAuthorizer();
  const file = makeC2CMsgAndCtx({
    content: '',
    assembledBody: body('[文件] 报告.pdf'),
  });
  const stop = makeC2CMsgAndCtx({ content: '/stop', assembledBody: body('/stop') });
  const pFile = fire(scenario, file);
  await sleep(20);
  const pStop = fire(scenario, stop);
  await keepAlive(withTimeout(Promise.all([pFile, pStop]), 3000, '入队'));
  restoreDefaultAuthorizer();
  const texts = scenario.captured.map(dispatchedText).join('\n');
  assert.ok(!texts.includes('报告.pdf'), '纯附件消息（中断之前到达）应被取消');
  assert.ok(texts.includes('/stop'), '中断必须转交');
});

await test('语音消息：转写含触发词不触发取消（同窗消息照常提交）', async () => {
  const scenario = setupScenario({ debounceMs: W });
  // 语音消息：正文为空、转写文本在 processedAttachments（转写不进命令判定）
  const voice = makeC2CMsgAndCtx({
    content: '',
    assembledBody: body('[语音]'),
    processedAttachments: { voiceText: '/stop', imageUrls: [], transcripts: [{ text: '/stop' }], media: [] },
  });
  const a = makeC2CMsgAndCtx({ content: 'A 内容', assembledBody: body('A 内容') });
  const pVoice = fire(scenario, voice);
  const pA = fire(scenario, a);
  // 窗口自然到期冲刷（没有真实中断）⇒ 语音与 A 都照常提交
  await keepAlive(withTimeout(Promise.all([pVoice, pA]), 3000, '入队'));
  const texts = scenario.captured.map(dispatchedText).join('\n');
  assert.ok(texts.includes('A 内容'), '转写里的触发词不得取消待提交消息');
  assert.ok(texts.includes('[语音]'), '语音消息照常提交');
});

await test('语音消息（纯附件形态）可被文本中断取消', async () => {
  const scenario = setupScenario({ debounceMs: W });
  installAuthorizedAuthorizer();
  const voice = makeC2CMsgAndCtx({
    content: '',
    assembledBody: body('[语音]'),
    processedAttachments: { voiceText: '', imageUrls: [], transcripts: [], media: [] },
  });
  const stop = makeC2CMsgAndCtx({ content: '/stop', assembledBody: body('/stop') });
  const pVoice = fire(scenario, voice);
  await sleep(20);
  const pStop = fire(scenario, stop);
  await keepAlive(withTimeout(Promise.all([pVoice, pStop]), 3000, '入队'));
  restoreDefaultAuthorizer();
  const texts = scenario.captured.map(dispatchedText).join('\n');
  assert.ok(!texts.includes('[语音]'), '语音消息（中断之前到达）应被取消');
  assert.ok(texts.includes('/stop'), '中断必须转交');
});

// ── 4. 触发边界：哪些文本**不**产生中断 ─────────────────────────────────

group('触发边界：哪些文本**不**产生中断');

await test('ask_user 单题待答期间的作答文本不触发取消（答案不被吞）', async () => {
  const scenario = setupScenario({ debounceMs: W });
  registerPendingSingleQuestion('test-account', 'q-single-abort', 'c2c', 'USER_ABORT', 60_000);
  const a = makeC2CMsgAndCtx({ content: 'A 内容', assembledBody: body('A 内容') });
  const answer = makeC2CMsgAndCtx({ content: 'stop', assembledBody: body('stop') });
  const pA = fire(scenario, a);
  await sleep(20);
  const pAnswer = fire(scenario, answer);
  await keepAlive(withTimeout(Promise.all([pA, pAnswer]), 3000, '入队'));
  const texts = scenario.captured.map(dispatchedText).join('\n');
  assert.ok(texts.includes('A 内容'), '单题答案（stop）不得被当成中断取消待提交消息');
  assert.ok(texts.includes('stop'), '单题答案本身照常提交（不吞答案）');
});

await test('契约级：引用 / 转写 / 附件名 / 交互答案 / 历史来源均不产生中断意图', async () => {
  for (const source of ['quote', 'transcript', 'attachment-name', 'interaction-answer', 'history'] as const) {
    const d = evaluateInboundCommandIntake({
      ctx: { message: { content: '/stop' } } as any,
      msg: { mentions: [] } as any,
      source,
      scope: { chatType: 'direct', accountId: 'test-account', senderId: 'USER_ABORT' },
    });
    assert.equal(d.abortIntent.requested, false, `${source} 不得产生中断意图`);
    assert.equal(d.trust.cancelEligible, false, `${source} 不得成为中断候选`);
    assert.equal(d.trust.trusted, false, `${source} 来源不可信`);
  }
});

await test('普通问答输入（既非命令也非触发词）不触发取消', async () => {
  const scenario = setupScenario({ debounceMs: W });
  const a = makeC2CMsgAndCtx({ content: 'A 内容', assembledBody: body('A 内容') });
  const q = makeC2CMsgAndCtx({ content: '今天天气怎么样', assembledBody: body('今天天气怎么样') });
  const pA = fire(scenario, a);
  await sleep(20);
  const pQ = fire(scenario, q);
  await keepAlive(withTimeout(Promise.all([pA, pQ]), 3000, '入队'));
  const texts = scenario.captured.map(dispatchedText).join('\n');
  assert.ok(texts.includes('A 内容'), '普通追问不得取消待提交消息');
  assert.ok(texts.includes('今天天气怎么样'), '普通追问照常提交');
});

// ── 5. 不重复执行 / 不阻塞 ──────────────────────────────────────────────

group('不重复执行 / 不阻塞');

await test('同一条消息不得被派发两次（中断不制造重复 turn）', async () => {
  const scenario = setupScenario({ debounceMs: W });
  installAuthorizedAuthorizer();
  const a = makeC2CMsgAndCtx({ content: 'A 内容', assembledBody: body('A 内容') });
  const stop = makeC2CMsgAndCtx({ content: '/stop', assembledBody: body('/stop') });
  const pA = fire(scenario, a);
  await sleep(20);
  const pStop = fire(scenario, stop);
  await keepAlive(withTimeout(Promise.all([pA, pStop]), 3000, '入队'));
  restoreDefaultAuthorizer();
  const texts = scenario.captured.map(dispatchedText);
  assert.equal(texts.filter((t) => t.includes('A 内容')).length, 0, 'A 一次也不能派发');
  assert.equal(texts.filter((t) => t === '/stop').length, 1, '中断只派发一次');
});

await test('中断之后同 key 的新消息不被堵死（队列不阻塞）', async () => {
  const scenario = setupScenario({ debounceMs: W });
  installAuthorizedAuthorizer();
  const a = makeC2CMsgAndCtx({ content: 'A 内容', assembledBody: body('A 内容') });
  const stop = makeC2CMsgAndCtx({ content: '/stop', assembledBody: body('/stop') });
  const pA = fire(scenario, a);
  await sleep(20);
  const pStop = fire(scenario, stop);
  const after = makeC2CMsgAndCtx({ content: '中断之后的消息', assembledBody: body('中断之后的消息') });
  const pAfter = fire(scenario, after);
  await keepAlive(withTimeout(Promise.all([pA, pStop, pAfter]), 3000, '入队'));
  restoreDefaultAuthorizer();
  const texts = scenario.captured.map(dispatchedText).join('\n');
  assert.ok(texts.includes('中断之后的消息'), '中断之后的消息必须照常提交');
  assert.ok(!texts.includes('A 内容'), '中断之前的消息被取消');
});

// ── 汇总 ────────────────────────────────────────────────────────────────

console.log('\n' + '='.repeat(50));
console.log(`测试结果: ${passed} 通过, ${failed} 失败`);
if (failed > 0) {
  console.error('失败用例：');
  for (const name of failedTests) console.error(`  - ${name}`);
  process.exit(1);
}
console.log('全部通过');
