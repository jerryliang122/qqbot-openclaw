/**
 * Dispatch lifecycle 回归测试
 *
 * 验证本次对齐 telegram 的三项修复（真实调用 dispatchToOpenClaw，不做逻辑复制）：
 * 1. turnAdoptionLifecycle 透传：issue #196 起插件的 resolveTurn 结果走 routed
 *    形状（route + delivery，无 runDispatch）⇒ lifecycle 由
 *    **replyOptions.turnAdoptionLifecycle** 单点承载，core 侧从它派生
 *    `runDispatchLifecycle`（openclaw dist/lifecycle-*.mjs 的
 *    `t.turnAdoptionLifecycle ?? t.replyOptions?.turnAdoptionLifecycle`）。
 * 2. onAbandoned → abortSignal 中止：排队 turn 被取代时 replyOptions.abortSignal 生效。
 * 3. 失败兜底：底层发送全部失败且无可见回复时，向用户发送兜底消息而非静默失败。
 *
 * 运行方式: npx tsx tests/dispatch-lifecycle.test.ts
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

// ── 真实模块 ──

const { dispatchToOpenClaw } = await import('../src/dispatch/dispatch.ts');
const { registerGateway, sendText } = await import('../src/outbound/outbound-service.ts');
const { _resetAdaptersCache } = await import('../src/adapter/resolve.ts');
const { isGroupBusy, resetGroupBusyStateForTests } = await import('../src/features/group-session-busy.ts');
const { registerMsgIdWindow } = await import('../src/features/quota-manager.ts');

// ── 测试基础设施 ──

interface CapturedPlan {
  /** routed 形状：lifecycle 由 replyOptions 单点承载（core 侧再派生 runDispatchLifecycle） */
  replyOptions?: { turnAdoptionLifecycle?: any };
  route?: { agentId?: string; sessionKey?: string };
  delivery?: { deliver?: (payload: any, info?: any) => Promise<unknown> };
  /** 测试桩挂上的派发入口（真实 core 自己驱动 routed 派发） */
  runDispatch: () => Promise<any>;
}

interface CapturedDispatch {
  replyOptions?: any;
  delivery?: { deliver?: (payload: any, info?: any) => Promise<void> };
}

function makeFakeRuntime(opts: {
  onInboundRun?: (params: any) => Promise<any>;
  dispatchReply?: (params: any) => any;
  /** 可选：channel.inbound.ingress.resolve 桩（channelIngress admission evidence） */
  ingressResolve?: (params: any) => Promise<any>;
  /** 可选：捕获 buildContext 入参 */
  onBuildContext?: (params: any) => void;
} = {}) {
    // routed 派发入口（测试桩）：对应 core 的 dispatchRoutedChannelTurn
  // ——issue #196 起插件的 resolveTurn 结果带 route + delivery，core 自己驱动
  // routed 派发；测试桩在这里扮演 core 的角色。
  const dispatchTurn = async (params: any) => {
            if (!opts.dispatchReply) {
              throw new Error('test dispatchReply not configured');
            }
            return opts.dispatchReply(params);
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
          return await opts.onInboundRun!(params);
        },
        buildContext: (params: any) => {
          opts.onBuildContext?.(params);
          return { ...params, __built: true };
        },
        ...(opts.ingressResolve ? { ingress: { resolve: opts.ingressResolve } } : {}),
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

function makeMsgAndCtx(overrides: { scope?: 'group' | 'c2c'; targetId?: string; messageId?: string } = {}) {
  const scope = overrides.scope ?? 'c2c';
  const targetId = overrides.targetId ?? 'USER_123';
  const messageId = overrides.messageId ?? `msg-${Math.random().toString(36).slice(2, 10)}`;
  const msg = {
    kind: scope === 'group' ? 'group' : 'c2c',
    messageId,
    content: 'hello',
    senderId: 'USER_123',
    senderName: 'Tester',
    attachments: [],
    replyTarget: { scope, targetId },
    timestamp: Date.now(),
  } as any;
  const ctx = {
    state: {},
    message: { content: 'hello' },
    signal: undefined,
  } as any;
  return { msg, ctx, messageId };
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

/** 注册 fake gateway，记录 sendText 调用，可指定失败策略 */
function installFakeGateway(opts: { failTexts?: boolean } = {}) {
  const sentTexts: Array<{ target: any; text: string; opts: any }> = [];
  const gw = {
    sendText: async (target: any, text: string, sendOpts: any) => {
      sentTexts.push({ target, text, opts: sendOpts });
      if (opts.failTexts) throw new Error('QQ API unavailable');
      return { id: `out-${sentTexts.length}` };
    },
    sendMedia: async () => ({ id: 'media-out' }),
  } as any;
  registerGateway('test-account', gw);
  return { sentTexts };
}

// ── 测试 ──

group('修1: turnAdoptionLifecycle 双透传');

await test('turnAdoptionLifecycle 由 replyOptions 单点承载（routed 形状）', async () => {
  _resetAdaptersCache();
  const { msg, ctx } = makeMsgAndCtx();
  let capturedPlan: CapturedPlan | undefined;
  let capturedDispatch: CapturedDispatch | undefined;

  const runtime = makeFakeRuntime({
    onInboundRun: async (params) => {
      const plan = params.adapter.resolveTurn({}, 'provider_message_sending', {});
      capturedPlan = plan;
      await plan.runDispatch();
      return { dispatched: true };
    },
    dispatchReply: (params2: any) => {
      capturedDispatch = params2;
      return { queuedFinal: true, counts: { final: 1 } };
    },
  });

  const account = makeAccount();
  installFakeGateway();
  await dispatchToOpenClaw(ctx, msg, account, runtime);

  assert.ok(capturedPlan, 'resolveTurn plan 应被调用');
  const lifecycle = (capturedPlan as any).replyOptions?.turnAdoptionLifecycle;
  assert.ok(lifecycle, 'replyOptions.turnAdoptionLifecycle 必须存在（core 侧从它派生 runDispatchLifecycle）');
  assert.equal(lifecycle.admission, 'exclusive');
  assert.ok(lifecycle.abortSignal instanceof AbortSignal);
  assert.equal(typeof lifecycle.onAdopted, 'function');
  assert.equal(typeof lifecycle.onDeferred, 'function');
  assert.equal(typeof lifecycle.onAbandoned, 'function');

  assert.ok((capturedDispatch as any), '派发应进入 routed 派发入口');
  const replyLifecycle = (capturedDispatch as any).replyOptions?.turnAdoptionLifecycle;
  assert.ok(replyLifecycle, 'replyOptions.turnAdoptionLifecycle 必须存在');
  assert.strictEqual(
    replyLifecycle,
    lifecycle,
    'resolveTurn 结果与派发入口拿到的必须是同一对象（core 侧所有权校验要求）',
  );
  // routed 形状的另一半：core 见到 route 且没有 runDispatch ⇒ 自己驱动派发
  assert.ok((capturedPlan as any).route?.sessionKey, 'routed 形状必须带 route.sessionKey');
  assert.strictEqual(
    typeof (capturedPlan as any).delivery?.deliver,
    'function',
    'routed 形状必须带 delivery.deliver（core 的派发入口）',
  );
});

await test('onAbandoned 触发后 replyOptions.abortSignal 中止（排队 turn 被取代）', async () => {
  _resetAdaptersCache();
  const { msg, ctx } = makeMsgAndCtx();
  let lifecycle: any;
  let replyOptions: any;

  const runtime = makeFakeRuntime({
    onInboundRun: async (params) => {
      const plan = params.adapter.resolveTurn({}, 'provider_message_sending', {});
      lifecycle = plan.replyOptions?.turnAdoptionLifecycle;
      // 模拟：turn 先被 deferred，随后被新消息取代（abandoned）
      lifecycle.onDeferred?.();
      lifecycle.onAbandoned?.();
      await plan.runDispatch();
      return { dispatched: true };
    },
    dispatchReply: (params2: any) => {
      replyOptions = params2.replyOptions;
      return { queuedFinal: true, counts: { final: 1 } };
    },
  });

  const account = makeAccount();
  installFakeGateway();
  await dispatchToOpenClaw(ctx, msg, account, runtime);

  assert.ok(replyOptions?.abortSignal, 'replyOptions.abortSignal 必须存在（ctx.signal + turnAbort 合并）');
  assert.ok(
    replyOptions.abortSignal.aborted,
    'onAbandoned 之后合并 signal 必须处于 aborted 状态，供框架中止 superseded turn',
  );
});

group('修2: 失败兜底（无可见回复时通知用户）');

await test('底层 sendText 全部失败 → 发送兜底消息', async () => {
  _resetAdaptersCache();
  const { msg, ctx } = makeMsgAndCtx();

  const runtime = makeFakeRuntime({
    onInboundRun: async (params) => {
      const plan = params.adapter.resolveTurn({}, 'provider_message_sending', {});
      // 执行 dispatch：deliver 一条 final 文本
      await plan.runDispatch();
      return { dispatched: true };
    },
    dispatchReply: async (params2: any) => {
      // 同步触发一次 deliver（模拟框架回调），发送失败由 fake gateway 抛错。
      // ⚠️ 这里显式 catch：对齐框架的真实行为——openclaw 的 reply dispatcher
      // 在**每次 deliver 调用**外层都有 catch（`dist/reply-dispatcher-*.mjs`
      // 的 `deliverOnce`），失败只结算本次 payload，dispatch 继续走
      // 「失败兜底消息」那段。插件的 deliver 自 issue #194 起把失败抛给框架，
      // mock 不 catch 就测不到兜底逻辑。
      try {
        await params2.delivery.deliver?.({ text: 'final answer' }, { kind: 'final' });
      } catch {
        // 框架侧结算失败（不中断本次 dispatch）
      }
      return { queuedFinal: true, counts: { final: 1 } };
    },
  });

  const account = makeAccount();
  // 生产等价形态：入站登记预注册配额窗口（无 receivedAt 的重建会被拒绝）
  registerMsgIdWindow({ accountId: account.accountId, msgId: msg.messageId, scope: 'c2c', receivedAt: Date.now() });
  // 所有出站 sendText 均失败
  const { sentTexts } = installFakeGateway({ failTexts: true });
  await dispatchToOpenClaw(ctx, msg, account, runtime);

  const fallback = sentTexts.find((s) =>
    s.text === 'Something went wrong while processing your request. Please try again.');
  assert.ok(
    fallback,
    '全部发送失败后必须发出兜底消息（对齐 telegram），实际发送: '
      + JSON.stringify(sentTexts.map((s) => s.text)),
  );
  assert.equal(fallback!.opts?.msgId ?? fallback!.opts?.msgid, msg.messageId, '兜底消息应作为被动回复指向原消息');
});

await test('正常回复成功 → 不发送兜底消息', async () => {
  _resetAdaptersCache();
  const { msg, ctx } = makeMsgAndCtx();

  const runtime = makeFakeRuntime({
    onInboundRun: async (params) => {
      const plan = params.adapter.resolveTurn({}, 'provider_message_sending', {});
      await plan.runDispatch();
      return { dispatched: true };
    },
    dispatchReply: async (params2: any) => {
      await params2.delivery.deliver?.({ text: 'here is your answer' }, { kind: 'final' });
      return { queuedFinal: true, counts: { final: 1 } };
    },
  });

  const account = makeAccount();
  const { sentTexts } = installFakeGateway();
  await dispatchToOpenClaw(ctx, msg, account, runtime);

  const fallback = sentTexts.find((s) =>
    s.text === 'Something went wrong while processing your request. Please try again.');
  assert.ok(!fallback, '已有可见回复时不应发送兜底消息');
  assert.ok(sentTexts.some((s) => s.text === 'here is your answer'), '正常回复应已送达');
});

await test('dispatch 抛错且无可见回复 → 发送兜底消息并向上传播错误', async () => {
  _resetAdaptersCache();
  const { msg, ctx } = makeMsgAndCtx();

  const runtime = makeFakeRuntime({
    onInboundRun: async () => {
      throw new Error('agent runtime exploded');
    },
  });

  const account = makeAccount();
  const { sentTexts } = installFakeGateway();

  let thrown: unknown;
  try {
    await dispatchToOpenClaw(ctx, msg, account, runtime);
  } catch (err) {
    thrown = err;
  }

  assert.ok(thrown, 'dispatch 错误必须继续向上传播（保持原语义）');
  const fallback = sentTexts.find((s) =>
    s.text === 'Something went wrong while processing your request. Please try again.');
  assert.ok(fallback, 'dispatch 抛错且无可见回复时必须发送兜底消息');
});

// ── 结果 ──

group('修4: 群聊框架排队（排队交给框架队列）');

await test('群聊 turn：admission=exclusive、无 abortSignal（不打断）、queueModeOverride=collect', async () => {
  _resetAdaptersCache();
  const { msg, ctx } = makeMsgAndCtx({ scope: 'group', targetId: 'GROUP_X' });
  let capturedPlan: CapturedPlan | undefined;
  let capturedDispatch: CapturedDispatch | undefined;

  const runtime = makeFakeRuntime({
    onInboundRun: async (params) => {
      const plan = params.adapter.resolveTurn({}, 'provider_message_sending', {});
      capturedPlan = plan;
      await plan.runDispatch();
      return { dispatched: true };
    },
    dispatchReply: (params2: any) => {
      capturedDispatch = params2;
      return { queuedFinal: true, counts: { final: 1 } };
    },
  });

  const account = makeAccount();
  installFakeGateway();
  await dispatchToOpenClaw(ctx, msg, account, runtime);

  const lifecycle = (capturedPlan as any)?.replyOptions?.turnAdoptionLifecycle;
  assert.ok(lifecycle, '群聊 turn lifecycle 应存在');
  assert.equal(lifecycle.admission, 'exclusive', '群聊 admission 应为 exclusive（durable ingress 约定）');
  assert.equal(lifecycle.abortSignal, undefined, '群聊不传 abortSignal（不打断正在处理的 turn）');

  const replyOptions = (capturedDispatch as any)?.replyOptions;
  assert.equal(replyOptions?.queueModeOverride, 'collect', '默认 framework 策略 → collect 合并批处理');
});

await test('群聊 coalesce.enabled=false → queueModeOverride=followup（排队不合并）', async () => {
  _resetAdaptersCache();
  const { msg, ctx } = makeMsgAndCtx({ scope: 'group', targetId: 'GROUP_X' });
  let capturedDispatch: CapturedDispatch | undefined;

  const runtime = makeFakeRuntime({
    onInboundRun: async (params) => {
      const plan = params.adapter.resolveTurn({}, 'provider_message_sending', {});
      await plan.runDispatch();
      return { dispatched: true };
    },
    dispatchReply: (params2: any) => {
      capturedDispatch = params2;
      return { queuedFinal: true, counts: { final: 1 } };
    },
  });

  const account = makeAccount();
  account.config.groups = { GROUP_X: { coalesce: { enabled: false } } };
  installFakeGateway();
  await dispatchToOpenClaw(ctx, msg, account, runtime);

  const replyOptions = (capturedDispatch as any)?.replyOptions;
  assert.equal(replyOptions?.queueModeOverride, 'followup', '关闭合并但保留不打断语义 → followup');
});

await test('c2c turn：queueModeOverride 不传（c2c 插嘴语义不变）', async () => {
  _resetAdaptersCache();
  const { msg, ctx } = makeMsgAndCtx();
  let capturedDispatch: CapturedDispatch | undefined;

  const runtime = makeFakeRuntime({
    onInboundRun: async (params) => {
      const plan = params.adapter.resolveTurn({}, 'provider_message_sending', {});
      await plan.runDispatch();
      return { dispatched: true };
    },
    dispatchReply: (params2: any) => {
      capturedDispatch = params2;
      return { queuedFinal: true, counts: { final: 1 } };
    },
  });

  const account = makeAccount();
  installFakeGateway();
  await dispatchToOpenClaw(ctx, msg, account, runtime);

  const replyOptions = (capturedDispatch as any)?.replyOptions;
  assert.equal(replyOptions?.queueModeOverride, undefined, 'c2c 不传 queueModeOverride');
});

// ── channelIngress admission evidence（issue #116）──

group('修3: channelIngress admission evidence（openclaw 11.5+ spawn custody）');
await test('dispatch 全链路：buildContext 收到 channelIngress 与 message.inboundEventKind', async () => {
  _resetAdaptersCache();
  const { msg, ctx, messageId } = makeMsgAndCtx();

  const ingressCalls: any[] = [];
  const resolvedEvidence = { ingress: { admission: 'dispatch' }, senderAccess: { allowed: true } };
  let builtParams: any;

  const runtime = makeFakeRuntime({
    onInboundRun: async () => ({ dispatched: true }),
    ingressResolve: async (params) => {
      ingressCalls.push(params);
      return resolvedEvidence;
    },
    onBuildContext: (params) => { builtParams = params; },
  });

  const account = makeAccount();
  installFakeGateway();
  await dispatchToOpenClaw(ctx, msg, account, runtime);

  assert.ok(builtParams, 'buildContext 应被调用');
  assert.strictEqual(builtParams.channelIngress, resolvedEvidence, 'channelIngress 必须原样透传');
  assert.equal(builtParams.message.inboundEventKind, 'user_request', 'c2c turn 的入参 inboundEventKind');
  assert.equal(ingressCalls.length, 1, '每 turn 恰好一次 ingress resolve');

  // resolve 入参的 binding 与 buildContext 入参逐字段对齐（evidence 契约）
  const binding = ingressCalls[0].contextBinding;
  assert.equal(binding.messageId, messageId);
  assert.equal(binding.messageId, builtParams.messageId);
  assert.equal(binding.sessionKey, builtParams.route.routeSessionKey);
  assert.equal(binding.agentId, builtParams.route.agentId);
  assert.equal(binding.inboundEventKind, builtParams.message.inboundEventKind);
  assert.equal(binding.nativeChannelId, undefined, 'binding 不含 nativeChannelId（与 buildContext 一致）');
  assert.equal(ingressCalls[0].channelId, 'qqbot');
  assert.equal(ingressCalls[0].subject.stableId, builtParams.sender.id);
  assert.deepEqual(ingressCalls[0].conversation, { kind: builtParams.conversation.kind, id: builtParams.conversation.id });
});

await test('两次 dispatch → 两次独立 resolve，buildContext 各收本 turn 的新证据（评审）', async () => {
  _resetAdaptersCache();

  const ingressCalls: any[] = [];
  const ingressResults: any[] = [];
  const builtInputs: any[] = [];
  const runtime = makeFakeRuntime({
    onInboundRun: async () => ({ dispatched: true }),
    ingressResolve: async (params) => {
      ingressCalls.push(params);
      // 每次 resolve 返回新鲜对象，模拟 recordChannelIngressResolution 单次移交语义
      const result = { ingress: { admission: 'dispatch' }, senderAccess: { allowed: true }, n: ingressCalls.length };
      ingressResults.push(result);
      return result;
    },
    onBuildContext: (params) => { builtInputs.push(params); },
  });

  const account = makeAccount();
  installFakeGateway();
  {
    const a = makeMsgAndCtx();
    const b = makeMsgAndCtx();
    await dispatchToOpenClaw(a.ctx, a.msg, account, runtime);
    await dispatchToOpenClaw(b.ctx, b.msg, account, runtime);
  }

  assert.equal(ingressCalls.length, 2, '每个 turn 独立 resolve');
  assert.notEqual(
    ingressCalls[0].contextBinding.messageId,
    ingressCalls[1].contextBinding.messageId,
    '两个 turn 的 binding 各自新鲜（绑定各自的消息）',
  );
  assert.notStrictEqual(ingressResults[0], ingressResults[1], '两次 resolve 返回不同对象（无复用）');
  // 证据新鲜度必须穿透到 buildContext：每个 context 收到的正是本 turn resolve
  // 返回的那个对象（防「resolve 两次却复用第一次结果」的回归）
  assert.equal(builtInputs.length, 2);
  assert.strictEqual(builtInputs[0].channelIngress, ingressResults[0], '第 1 个 context 收到第 1 次的证据');
  assert.strictEqual(builtInputs[1].channelIngress, ingressResults[1], '第 2 个 context 收到第 2 次的证据');
});

await test('resolve 失败 → 派发继续且不传 channelIngress（降级不阻断）', async () => {
  _resetAdaptersCache();
  const { msg, ctx } = makeMsgAndCtx();

  let builtParams: any;
  let dispatchReached = false;
  const runtime = makeFakeRuntime({
    onInboundRun: async () => { dispatchReached = true; return { dispatched: true }; },
    ingressResolve: async () => { throw new Error('ingress unavailable'); },
    onBuildContext: (params) => { builtParams = params; },
  });

  const account = makeAccount();
  installFakeGateway();
  await dispatchToOpenClaw(ctx, msg, account, runtime);

  assert.ok(dispatchReached, 'resolve 失败不得阻断派发');
  assert.equal(builtParams.channelIngress, undefined, '失败时不携带 channelIngress');
  assert.equal('channelIngress' in builtParams, false);
});

await test('runtime 无 ingress API（旧桩）→ 行为同现状，不传 channelIngress', async () => {
  _resetAdaptersCache();
  const { msg, ctx } = makeMsgAndCtx();

  let builtParams: any;
  const runtime = makeFakeRuntime({
    onInboundRun: async () => ({ dispatched: true }),
    onBuildContext: (params) => { builtParams = params; },
  });

  const account = makeAccount();
  installFakeGateway();
  await dispatchToOpenClaw(ctx, msg, account, runtime);

  assert.ok(builtParams, 'buildContext 正常调用');
  assert.equal('channelIngress' in builtParams, false, '无 ingress 时保持旧版入参形态');
});

// ── 评审补强：busy 窗口 / accountId 归一 / 多参与者透传 ──

group('修5: 群 busy 窗口（evidence resolve 不得阻塞 busy 标记，评审 #4）');

await test('evidence 挂起期间群 busy 已标记；resolve 放行后 turn 完成且 busy 归零', async () => {
  _resetAdaptersCache();
  resetGroupBusyStateForTests();
  const { msg, ctx } = makeMsgAndCtx({ scope: 'group', targetId: 'GROUP_BUSY' });

  let release!: (v: any) => void;
  const gate = new Promise<any>((res) => { release = res; });
  let builtParams: any;
  const runtime = makeFakeRuntime({
    onInboundRun: async () => ({ dispatched: true }),
    ingressResolve: () => gate,
    onBuildContext: (params) => { builtParams = params; },
  });

  const account = makeAccount();
  installFakeGateway();
  const dispatchPromise = dispatchToOpenClaw(ctx, msg, account, runtime);

  // gate 未放行 ⇒ dispatch 停在 try 内 await evidence；但 markGroupTurnStarted
  // 已同步执行——合批判定（isGroupBusy）必须立即看到「该群在忙」，否则
  // 窗口内到达的群消息会绕过合批直发（并发 turn / 语义退化）
  assert.ok(isGroupBusy('test-account', 'GROUP_BUSY'), 'evidence 挂起期间群 busy 必须已标记');
  assert.equal(builtParams, undefined, 'evidence 未决时 buildContext 不得先行');

  release({ ingress: { admission: 'dispatch' }, senderAccess: { allowed: true } });
  await dispatchPromise;
  assert.ok(builtParams, 'evidence 放行后 buildContext 执行');
  assert.notEqual(builtParams.channelIngress, undefined);
  assert.ok(!isGroupBusy('test-account', 'GROUP_BUSY'), 'turn 结束后 busy 归零');
});

group('修6: accountId 归一（evidence 与 context 同源，评审 #1）');

await test('route 缺 accountId → evidence 与 buildContext 两侧同用归一 accountId', async () => {
  _resetAdaptersCache();
  const { msg, ctx } = makeMsgAndCtx();

  const ingressCalls: any[] = [];
  let builtParams: any;
  const runtime = makeFakeRuntime({
    onInboundRun: async () => ({ dispatched: true }),
    ingressResolve: async (p: any) => {
      ingressCalls.push(p);
      return { ingress: { admission: 'dispatch' }, senderAccess: { allowed: true } };
    },
    onBuildContext: (params) => { builtParams = params; },
  });
  // 模拟 resolveAgentRoute 返回缺 accountId 的 route（防御边角）
  runtime.channel.routing.resolveAgentRoute = () => ({ sessionKey: 'qqbot:test:USER_123', agentId: 'default' });

  const account = makeAccount();
  installFakeGateway();
  await dispatchToOpenClaw(ctx, msg, account, runtime);

  assert.equal(ingressCalls.length, 1);
  assert.equal(ingressCalls[0].accountId, 'test-account', 'evidence 用归一 accountId');
  assert.equal(builtParams.route.accountId, 'test-account', 'context 的 route.accountId 同源');
  assert.equal(builtParams.accountId, 'test-account', '顶层 accountId 同源');
});

group('修7: 多参与者证据透传（跨发言人合批，评审 #3）');

await test('载体 ctx.state.ingressParticipants → 逐参与者 resolve，buildContext 收到数组', async () => {
  _resetAdaptersCache();
  resetGroupBusyStateForTests();
  const { msg, ctx } = makeMsgAndCtx({ scope: 'group', targetId: 'GROUP_M' });
  // 到达序去重、载体（msg.senderId）末位——与合批路径写入的形态一致
  (ctx.state as Record<string, unknown>).ingressParticipants = ['A_OPENID', 'B_OPENID', 'USER_123'];

  const ingressCalls: any[] = [];
  let builtParams: any;
  const runtime = makeFakeRuntime({
    onInboundRun: async () => ({ dispatched: true }),
    ingressResolve: async (p: any) => {
      ingressCalls.push(p);
      return { ingress: { admission: 'dispatch' }, senderAccess: { allowed: true }, stableId: p.subject.stableId };
    },
    onBuildContext: (params) => { builtParams = params; },
  });

  const account = makeAccount();
  installFakeGateway();
  await dispatchToOpenClaw(ctx, msg, account, runtime);

  assert.deepEqual(
    ingressCalls.map((p) => p.subject.stableId),
    ['A_OPENID', 'B_OPENID', 'USER_123'],
    '逐参与者 resolve，载体（= sender.id）末位',
  );
  assert.ok(Array.isArray(builtParams.channelIngress), '多参与者透传为数组');
  assert.equal(builtParams.channelIngress.length, 3);
  // 数组成员与顺序如实（评审：防换序/替换回归），载体末项对应 sender.id
  assert.deepEqual(
    builtParams.channelIngress.map((r: any) => r.stableId),
    ['A_OPENID', 'B_OPENID', 'USER_123'],
  );
  assert.equal(ingressCalls[2].subject.stableId, builtParams.sender.id);
});

console.log('\n' + '='.repeat(60));
console.log(`测试结果: ${passed} passed, ${failed} failed`);
if (failedTests.length > 0) {
  console.log('\n失败的测试:');
  failedTests.forEach((name) => console.log(`  - ${name}`));
  process.exit(1);
}
console.log('\n✅ 所有测试通过！');
process.exit(0);
