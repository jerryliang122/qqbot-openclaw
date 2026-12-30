/**
 * ask_user 问题卡被动锚点守卫（PR3 / issue #93）
 *
 * 背景：ask_user 的问题卡此前走 SDK 直发（请求体不带 `msg_id`）⇒ 平台按
 * **主动消息**处理——白烧每日 1000 条主动预算，且用户关闭「允许主动发送」
 * 时问题卡根本发不出去（模型空等到 ask_user 超时）。
 *
 * 本文件锁定新口径：
 * 1. 单问题卡 / 多题卡 → **被动回复**（锚点 = 本轮 inbound 的 msg_id）
 * 2. 锚点不可用（TTL 过期 / 平台判死 40034005·40034128）⇒ **降级主动一次**
 * 3. 网络错（结果不明）⇒ **不重发**
 * 4. 多题的确认卡 / 状态回执 ⇒ 复用**同一个锚点**
 * 5. 回归守卫：ask_user 出站不再出现 SDK 直发（`sendTextWithKeyboard`）
 *
 * 运行方式: npx tsx tests/ask-user-passive-anchor.test.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ApiError } from '@tencent-connect/qqbot-nodejs';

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
    console.error(`  ✗ ${name}\n    ${msg}`);
    failed++;
    failedTests.push(name);
  }
}

// ── 真实模块 ──

const { dispatchToOpenClaw } = await import('../src/dispatch/dispatch.ts');
const { registerGateway, unregisterGateway } = await import('../src/outbound/outbound-service.ts');
const { _resetAdaptersCache } = await import('../src/adapter/resolve.ts');
const { clearQuotaCache, registerMsgIdWindow } = await import('../src/features/quota-manager.ts');
const { cacheMsgId, clearMsgIdCache } = await import('../src/features/msgid-cache.ts');
const {
  registerPendingMultiQuestion,
  registerPendingSingleQuestion,
  findPendingSingleQuestionByConversation,
  findPendingMultiQuestionByConversation,
  getPendingMultiQuestionState,
  markSingleQuestionResolved,
} = await import('../src/features/question-pending.ts');
const { recordSequentialAnswer } = await import('../src/features/question-sequential.ts');
const { setQuestionDeliveryRegistrarForTest } = await import('../src/features/question-payload.ts');
const { planQuestionTextCapture } = await import('../src/features/question-inbound.ts');
const { handleInteraction } = await import('../src/gateway/event-handlers.ts');

// ── 测试基础设施（沿用 dispatch-lifecycle.test.ts 的形态）──

const ACCOUNT_ID = 'test-account';
const QID = `ask_${'a'.repeat(32)}`;

function makeFakeRuntime(opts: {
  onInboundRun?: (params: any) => Promise<any>;
  dispatchReply?: (params: any) => any;
} = {}) {
    // routed 派发入口（测试桩）：对应 core 的 dispatchRoutedChannelTurn
  // ——issue #196 起插件的 resolveTurn 结果带 route + delivery，core 自己驱动
  // routed 派发；测试桩在这里扮演 core 的角色。
  const dispatchTurn = async (params: any) => {
            if (!opts.dispatchReply) throw new Error('test dispatchReply not configured');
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
        buildContext: (params: any) => ({ ...params, __built: true }),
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

function makeMsgAndCtx(opts: { scope?: 'group' | 'c2c'; targetId?: string; messageId: string }) {
  const scope = opts.scope ?? 'c2c';
  const targetId = opts.targetId ?? 'USER_123';
  const msg = {
    kind: scope,
    messageId: opts.messageId,
    content: 'hello',
    senderId: 'USER_123',
    senderName: 'Tester',
    attachments: [],
    replyTarget: { scope, targetId },
    timestamp: Date.now(),
  } as any;
  // ctx.signal 必须是**真实** AbortSignal：群聊路径下
  // `combinedAbortSignal = ctx.signal`（群 turn 不插嘴 ⇒ 不 combine），
  // 给 undefined 会在 deliverHandler 里读 `.aborted` 抛 TypeError。
  const ctx = {
    state: {},
    message: { content: 'hello' },
    signal: new AbortController().signal,
  } as any;
  return { msg, ctx };
}

function makeAccount(): any {
  return {
    accountId: ACCOUNT_ID,
    appId: 'x',
    config: { deliverDebounce: { enabled: false }, streaming: false },
  };
}

interface RecordedSend {
  target: any;
  text: string;
  opts: any;
}

/** 注册 fake gateway，记录 sendText 调用；可模拟平台判死 / 网络错 */
function installFakeGateway(opts: { failMode?: 'dead' | 'network' } = {}) {
  const sent: RecordedSend[] = [];
  const gw: any = {
    sendText: async (target: any, text: string, sendOpts: any) => {
      sent.push({ target, text, opts: sendOpts });
      if (opts.failMode === 'dead' && sendOpts?.msgId) {
        throw new ApiError('API Error: code=40034005', 400, '/v2/users/x/messages', 40034005, 'platform reject');
      }
      if (opts.failMode === 'network') {
        throw new ApiError('API Error: network', 0, '/v2/users/x/messages', 0, 'network');
      }
      return { id: `out-${sent.length}` };
    },
    sendMedia: async () => ({ id: 'media-out' }),
  };
  registerGateway(ACCOUNT_ID, gw);
  return { sent, gw };
}

/** 触发一次 ask_user payload 的投递（走真实 dispatchToOpenClaw） */
async function deliverAskUser(payload: any, opts: {
  messageId: string;
  scope?: 'c2c' | 'group';
  targetId?: string;
  gateway?: { failMode?: 'dead' | 'network' };
}) {
  _resetAdaptersCache();
  // 生产等价形态：入站事件处理器会为本轮 msg_id 预注册配额窗口
  // （无 receivedAt 的重建会被拒绝 ⇒ 题卡会降级主动、不再挂锚点）
  registerMsgIdWindow({
    accountId: ACCOUNT_ID,
    msgId: opts.messageId,
    scope: opts.scope ?? 'c2c',
    receivedAt: Date.now(),
  });
  const { msg, ctx } = makeMsgAndCtx(opts);
  const runtime = makeFakeRuntime({
    onInboundRun: async (params: any) => {
      const plan = params.adapter.resolveTurn({}, 'provider_message_sending', {});
      await plan.runDispatch();
      return { dispatched: true };
    },
    dispatchReply: async (params2: any) => {
      // ⚠️ 显式 catch：对齐框架的真实行为——openclaw 的 reply dispatcher 在
      // **每次 deliver 调用**外层都有 catch（`dist/reply-dispatcher-*.mjs` 的
      // `deliverOnce`），失败只结算本次 payload。插件的 deliver 自 issue #194
      // 起把失败抛给框架（错误类型决定 core 记「未派发」/「结果不明」），
      // mock 不 catch 就测不到失败后的兜底路径。
      try {
        await params2.delivery.deliver?.(payload, { kind: 'final' });
      } catch {
        // 框架侧结算失败（不中断本次 dispatch）
      }
      return { queuedFinal: true, counts: { final: 1 } };
    },
  });
  const account = makeAccount();
  const { sent, gw } = installFakeGateway(opts.gateway);
  await dispatchToOpenClaw(ctx, msg, account, runtime);
  unregisterGateway(ACCOUNT_ID, gw);
  return sent;
}

const SINGLE_QUESTION_PAYLOAD = {
  text: 'Question for you:\n\n甲\n选哪个？\n1. Yes\n2. No\n\nReply with the number or option text.',
  channelData: { askUser: { questionId: QID, optionValues: ['Yes', 'No'] } },
};

const MULTI_QUESTION_TEXT = [
  'Question for you:',
  '',
  '1. 甲', '第一题？', '1. a1', '2. a2',
  '',
  '2. 乙', '第二题？', '1. b1', '2. b2',
  '',
  'Reply by number or question id. Use a declared option where choices are fixed.',
].join('\n');

const MULTI_QUESTION_PAYLOAD = {
  text: MULTI_QUESTION_TEXT,
  channelData: { askUser: { questionId: QID } },
};

// ── 1. 单问题卡：被动回复 ──

group('1. 单问题卡 → 被动回复（锚点 = 本轮 inbound msg_id）');

await test('单问题卡带显式锚点 + keyboard + passiveOnly', async () => {
  clearQuotaCache();
  const messageId = 'M_SINGLE_1';
  const sent = await deliverAskUser(SINGLE_QUESTION_PAYLOAD, { messageId });
  assert.equal(sent.length, 1, `应只发一条问题卡，实际 ${sent.length}`);
  const call = sent[0]!;
  assert.equal(call.opts?.msgId, messageId, '问题卡必须挂本轮 inbound 的 msg_id（被动回复）');
  assert.ok((call.opts?.msgSeq ?? 0) >= 1, '被动回复必须带单调发号的 msg_seq');
  assert.equal(call.opts?.passiveOnly, true, '首尝试必须是 passiveOnly（锚点不可用时才降级主动）');
  assert.ok(call.opts?.keyboard, '问题卡必须带 keyboard');
  assert.ok(
    (call.opts?.keyboard?.content?.rows ?? []).length > 0,
    'keyboard 必须有按钮行',
  );
});

await test('单问题卡正文与按钮 = 插件自渲染（PR1），不再直吐框架原文', async () => {
  clearQuotaCache();
  const sent = await deliverAskUser(SINGLE_QUESTION_PAYLOAD, { messageId: 'M_SINGLE_RENDER' });
  assert.equal(sent.length, 1);
  const call = sent[0]!;
  const body = String(call.text ?? '');
  assert.ok(body.includes('**甲**'), '正文应是渲染后的卡片（标题加粗）');
  assert.ok(body.includes('**1.** Yes'), '正文应是渲染后的编号选项');
  assert.ok(body.includes('👇 点下方按钮作答'), '正文应是渲染后的引导行');
  assert.ok(!body.includes('Question for you:'), '框架英文脚手架不得出现在正文里');
  const buttons = (call.opts?.keyboard?.content?.rows ?? []).flatMap((r: any) => r.buttons ?? []);
  assert.equal(buttons.length, 2);
  assert.equal(buttons[0].render_data.label, '① Yes');
  assert.equal(buttons[1].render_data.label, '② No');
  assert.equal(buttons[0].action.data, `qqbot:q:${QID}:0`);
  assert.equal(buttons[1].action.data, `qqbot:q:${QID}:1`);
});

await test('卡片发送失败 ⇒ 纯文本兜底不带按钮指引（keyboardAttached:false）+ 撤掉单问题 pending', async () => {
  clearQuotaCache();
  const sent: RecordedSend[] = [];
  const gw: any = {
    sendText: async (target: any, text: string, sendOpts: any) => {
      sent.push({ target, text, opts: sendOpts });
      // 模拟键盘被平台拒收：带 keyboard 的发送一律失败，纯文本放行
      if (sendOpts?.keyboard) throw new Error('keyboard not permitted');
      return { id: `out-${sent.length}` };
    },
    sendMedia: async () => ({ id: 'media-out' }),
  };
  registerGateway(ACCOUNT_ID, gw);
  const runtime = makeFakeRuntime({
    onInboundRun: async (params: any) => {
      const plan = params.adapter.resolveTurn({}, 'provider_message_sending', {});
      await plan.runDispatch();
      return { dispatched: true };
    },
    dispatchReply: async (params2: any) => {
      await params2.delivery.deliver?.(SINGLE_QUESTION_PAYLOAD, { kind: 'final' });
      return { queuedFinal: true, counts: { final: 1 } };
    },
  });
  try {
    _resetAdaptersCache();
    const { msg, ctx } = makeMsgAndCtx({ messageId: 'M_SINGLE_KBFAIL' });
    await dispatchToOpenClaw(ctx, msg, makeAccount(), runtime);
    assert.equal(sent.length, 2, `应有卡片（失败）+ 纯文本兜底两次发送，实际 ${sent.length}`);
    const fallback = sent[1]!;
    assert.ok(!fallback.opts?.keyboard, '兜底不得携带 keyboard');
    assert.ok(!fallback.text.includes('👇 点下方按钮作答'), '兜底正文不得指引点不存在的按钮（评审 F1）');
    assert.ok(!fallback.text.includes('Question for you:'), '兜底正文仍是渲染后的中文卡片');
    assert.ok(fallback.text.includes('**甲**'), '兜底正文保留渲染标题');
    assert.ok(fallback.text.includes('直接回复「序号 / 选项名」'), 'isOther=false 的兜底应给直接回复引导');
    // 卡片没送达 ⇒ 单问题 pending 应已撤掉（该会话恢复防抖合并）
    assert.equal(
      findPendingSingleQuestionByConversation(ACCOUNT_ID, 'c2c', 'USER_123'),
      undefined,
      '卡片发送失败应撤掉单问题 pending',
    );
  } finally {
    unregisterGateway(ACCOUNT_ID, gw);
  }
});

await test('下一条 c2c 入站消息清理单问题 pending（该会话恢复防抖合并）', async () => {
  clearQuotaCache();
  const { sent, gw } = installFakeGateway();
  const runtime = makeFakeRuntime({
    onInboundRun: async () => ({ dispatched: true }),
    dispatchReply: async () => ({ queuedFinal: true, counts: { final: 1 } }),
  });
  try {
    // 第一轮：发出问题卡（登记 pending）
    _resetAdaptersCache();
    const first = makeMsgAndCtx({ messageId: 'M_SINGLE_Q1' });
    await dispatchToOpenClaw(first.ctx, first.msg, makeAccount(), runtime);
    // 手动模拟「卡片已发 + pending 已登记」（deliver 回调在真实链路里登记）
    registerPendingSingleQuestion(ACCOUNT_ID, QID, 'c2c', 'USER_123', undefined, 'M_SINGLE_Q1');
    assert.ok(
      findPendingSingleQuestionByConversation(ACCOUNT_ID, 'c2c', 'USER_123'),
      'pending 应已登记',
    );

    // 第二轮：用户回话 ⇒ pending 被清理（该会话恢复防抖合并）
    _resetAdaptersCache();
    const second = makeMsgAndCtx({ messageId: 'M_SINGLE_Q2' });
    await dispatchToOpenClaw(second.ctx, second.msg, makeAccount(), runtime);
    assert.equal(
      findPendingSingleQuestionByConversation(ACCOUNT_ID, 'c2c', 'USER_123'),
      undefined,
      '下一条入站消息应清理单问题 pending',
    );
  } finally {
    unregisterGateway(ACCOUNT_ID, gw);
  }
});

await test('单题文本反解失败 ⇒ 回退到框架原文 + 旧键盘（零回归）', async () => {
  clearQuotaCache();
  const sent = await deliverAskUser(
    {
      // 结构异常：选项行与 optionValues 不匹配
      text: 'Question for you:\n\n甲\n选哪个？\n1. Alpha\n2. Beta',
      channelData: { askUser: { questionId: QID, optionValues: ['Yes', 'No'] } },
    },
    { messageId: 'M_SINGLE_FALLBACK' },
  );
  assert.equal(sent.length, 1);
  const call = sent[0]!;
  assert.equal(call.text, 'Question for you:\n\n甲\n选哪个？\n1. Alpha\n2. Beta');
  const buttons = (call.opts?.keyboard?.content?.rows ?? []).flatMap((r: any) => r.buttons ?? []);
  assert.equal(buttons.length, 2);
  assert.equal(buttons[0].render_data.label, 'Yes');
  assert.equal(buttons[0].action.data, `qqbot:q:${QID}:0`);
});

// ── 2. 多问题卡 ──

group('2. 多问题卡 → c2c 顺序发题（只发第 1 题）/ 群聊旧路径（全部发出）');

await test('c2c 多题：只发第 1 题（PR2 顺序发题），带同一 msgId + keyboard', async () => {
  clearQuotaCache();
  const messageId = 'M_MULTI_1';
  const sent = await deliverAskUser(MULTI_QUESTION_PAYLOAD, { messageId });
  assert.equal(sent.length, 1, `c2c 顺序发题应只发第 1 张卡，实际 ${sent.length}`);
  assert.equal(sent[0]!.opts?.msgId, messageId, '题卡必须挂本轮 inbound 的 msg_id（被动回复）');
  assert.equal(sent[0]!.opts?.passiveOnly, true, '题卡首尝试应 passiveOnly');
  assert.ok(sent[0]!.opts?.keyboard, '题卡必须带 keyboard');
  const body = String(sent[0]!.text ?? '');
  assert.ok(body.includes('第 1/2 题'), '首卡应是第 1 题');
  assert.ok(!body.includes('第 2/2 题'), '首卡不得含第 2 题（顺序发题）');
});

// 「群聊多题一次发全部题卡」用例已随群聊 legacy ask_user 路径删除：
// 群聊没有 ask_user 工具，ask_user 投递路径仅 c2c（reply-delivery 群聊不进 deliverAskUser）。

// ── 3. 锚点不可用 → 降级主动 ──

group('3. 锚点不可用 → 降级为主动发送一次');

await test('本地 TTL 预检判死（窗口过期）⇒ 直接降级主动，且键盘保留', async () => {
  clearQuotaCache();
  clearMsgIdCache('c2c', 'USER_123');
  const messageId = 'M_EXPIRED_1';
  // 登记一个**已过期**的窗口（c2c TTL 60min，接收时刻在 61min 前）
  cacheMsgId('c2c', 'USER_123', messageId, {
    accountId: ACCOUNT_ID,
    receivedAt: Date.now() - 61 * 60_000,
  });
  const sent = await deliverAskUser(SINGLE_QUESTION_PAYLOAD, { messageId });
  // 本地预检直接拦下被动请求（不触达平台）⇒ 只发一次主动形态
  assert.equal(sent.length, 1, `窗口过期应只发一次主动消息，实际 ${sent.length}`);
  const active = sent[0]!;
  assert.equal(active.opts?.msgId, undefined, '降级主动不得再挂锚点');
  assert.notEqual(active.opts?.passiveOnly, true, '降级主动不是 passiveOnly');
  assert.ok(active.opts?.keyboard, '降级主动必须保留 keyboard（否则用户无从作答）');
  clearMsgIdCache('c2c', 'USER_123');
});

await test('平台判死 40034005 ⇒ 降级主动重试一次（带 keyboard）', async () => {
  clearQuotaCache();
  const messageId = 'M_DEAD_1';
  const sent = await deliverAskUser(SINGLE_QUESTION_PAYLOAD, {
    messageId,
    gateway: { failMode: 'dead' },
  });
  assert.equal(sent.length, 2, `被动被判死后应降级主动重试一次，实际 ${sent.length}`);
  assert.equal(sent[0]!.opts?.msgId, messageId, '首次应带锚点');
  assert.equal(sent[1]!.opts?.msgId, undefined, '重试应走主动');
  assert.ok(sent[1]!.opts?.keyboard, '重试必须保留 keyboard');
});

await test('网络错（结果不明）⇒ 卡片不重发（避免重复）', async () => {
  clearQuotaCache();
  const messageId = 'M_NET_1';
  const sent = await deliverAskUser(SINGLE_QUESTION_PAYLOAD, {
    messageId,
    gateway: { failMode: 'network' },
  });
  // 卡片只尝试一次（带 keyboard 的调用恰好 1 次）；其后是既有的纯文本
  // 兜底与失败提示（无 keyboard），不是卡片重发。
  const cardCalls = sent.filter((s) => !!s.opts?.keyboard);
  assert.equal(cardCalls.length, 1, `网络错不得重发问题卡，实际卡片调用 ${cardCalls.length} 次`);
  assert.equal(cardCalls[0]!.opts?.msgId, messageId, '首次尝试应带锚点');
});

// ── 4. 多题后续（确认卡 / 状态回执）复用同一锚点 ──

group('4. 多题续卡 / 确认卡 / 状态回执 → 复用同一锚点');

function makeInteractionEvent(buttonData: string): any {
  return {
    id: `int-${Math.random().toString(36).slice(2, 8)}`,
    type: 11,
    data: { type: 11, resolved: { button_data: buttonData } },
    user_openid: 'USER_123',
    timestamp: new Date().toISOString(),
  };
}

const fakeLog = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  child: () => fakeLog,
} as any;

await test('状态回执（已记录 1/2）挂同一锚点', async () => {
  clearQuotaCache();
  const messageId = 'M_FEEDBACK_1';
  // 生产等价形态：入站登记预注册配额窗口（无 receivedAt 的重建会被拒绝）
  registerMsgIdWindow({ accountId: ACCOUNT_ID, msgId: messageId, scope: 'c2c', receivedAt: Date.now() });
  const { sent, gw } = installFakeGateway();
  registerPendingMultiQuestion(
    ACCOUNT_ID,
    QID,
    'c2c',
    'USER_123',
    [
      { header: '甲', question: '第一题？', options: ['a1', 'a2'] },
      { header: '乙', question: '第二题？', options: ['b1', 'b2'] },
    ],
    undefined,
    messageId,
  );
  try {
    await handleInteraction(
      makeInteractionEvent(`qqbot:qm:${QID}:0:0`),
      makeAccount(),
      makeFakeRuntime(),
      fakeLog,
      async () => {},
    );
    assert.equal(sent.length, 1, `应发一条状态回执，实际 ${sent.length}`);
    assert.equal(sent[0]!.opts?.msgId, messageId, '状态回执应复用登记时的锚点');
  } finally {
    unregisterGateway(ACCOUNT_ID, gw);
  }
});

// 「确认卡（全部答完）挂同一锚点」用例已随群聊 legacy ask_user 路径删除：
// c2c 顺序发题答齐即插件直提（提交回执口径见 ask-user-multi-sequential.test.ts）。

await test('未登记锚点的 pending ⇒ 回执走主动（无 msg_id）', async () => {
  clearQuotaCache();
  const { sent, gw } = installFakeGateway();
  registerPendingMultiQuestion(
    ACCOUNT_ID,
    QID,
    'c2c',
    'USER_123',
    [
      { header: '甲', question: '第一题？', options: ['a1', 'a2'] },
      { header: '乙', question: '第二题？', options: ['b1', 'b2'] },
    ],
    undefined,
    undefined,
  );
  try {
    await handleInteraction(
      makeInteractionEvent(`qqbot:qm:${QID}:0:0`),
      makeAccount(),
      makeFakeRuntime(),
      fakeLog,
      async () => {},
    );
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.opts?.msgId, undefined, '无锚点时不得凭空挂 msg_id');
  } finally {
    unregisterGateway(ACCOUNT_ID, gw);
  }
});

// ── 5. 框架终态回调：expired / cancelled / answered 立刻清理 pending ──

group('5. 框架终态回调 → 不再猜 timeoutSeconds');

await test('单题题卡发送成功 ⇒ 登记 finalize；Expired 回调立刻清掉 pending', async () => {
  clearQuotaCache();
  const registrations: any[] = [];
  setQuestionDeliveryRegistrarForTest((params) => registrations.push(params));
  try {
    await deliverAskUser(SINGLE_QUESTION_PAYLOAD, { messageId: 'M_TERM_SINGLE_1' });
    assert.equal(registrations.length, 1, '单题首卡送达后应登记一次框架终态回调');
    assert.equal(registrations[0].questionId, QID);
    assert.equal(
      registrations[0].deliveryId,
      `qqbot:${ACCOUNT_ID}:question:${QID}`,
      'deliveryId 不得泄露对端 openid',
    );
    assert.ok(
      findPendingSingleQuestionByConversation(ACCOUNT_ID, 'c2c', 'USER_123'),
      '回调触发前 pending 应存在',
    );

    // 回调触发时会发过期提醒；用保留的 fake gateway 捕获
    const { sent: noticeSent, gw } = installFakeGateway();
    try {
      await registrations[0].finalize('Expired');
      assert.equal(
        findPendingSingleQuestionByConversation(ACCOUNT_ID, 'c2c', 'USER_123'),
        undefined,
        'Expired 回调后单题 pending 必须立刻清除（不必等 60min 兜底 TTL）',
      );
      assert.equal(noticeSent.length, 1, 'Expired 且未作答应发一条过期提醒');
      assert.equal(noticeSent[0]!.text, '询问已过期，无需继续作答。');
      // 幂等：重复终态回调不抛错、不重复发提醒
      await registrations[0].finalize('Expired');
      assert.equal(noticeSent.length, 1, '重复终态回调不得重复提醒');
    } finally {
      unregisterGateway(ACCOUNT_ID, gw);
    }
  } finally {
    setQuestionDeliveryRegistrarForTest(null);
  }
});

await test('多题 Expired 未作答 ⇒ 发过期提醒并终结 pending', async () => {
  clearQuotaCache();
  const registrations: any[] = [];
  setQuestionDeliveryRegistrarForTest((params) => registrations.push(params));
  try {
    await deliverAskUser(MULTI_QUESTION_PAYLOAD, { messageId: 'M_TERM_MULTI_EXPIRED_1' });
    assert.equal(registrations.length, 1);
    const { sent: noticeSent, gw } = installFakeGateway();
    try {
      await registrations[0].finalize('Expired');
      assert.equal(
        findPendingMultiQuestionByConversation(ACCOUNT_ID, 'c2c', 'USER_123'),
        undefined,
        '多题 Expired 后不再武装',
      );
      assert.equal(noticeSent.length, 1, '多题 Expired 未作答也应发过期提醒');
      assert.equal(noticeSent[0]!.text, '询问已过期，无需继续作答。');
      await registrations[0].finalize('Expired');
      assert.equal(noticeSent.length, 1, '多题终态条目保留期间重复 Expired 回调不得重复提醒');
    } finally {
      unregisterGateway(ACCOUNT_ID, gw);
    }
  } finally {
    setQuestionDeliveryRegistrarForTest(null);
  }
});

await test('多题题卡发送成功 ⇒ 登记 finalize；Cancelled 回调置 terminal 并清会话索引', async () => {
  clearQuotaCache();
  const registrations: any[] = [];
  setQuestionDeliveryRegistrarForTest((params) => registrations.push(params));
  try {
    await deliverAskUser(MULTI_QUESTION_PAYLOAD, { messageId: 'M_TERM_MULTI_1' });
    assert.equal(registrations.length, 1, '多题首卡送达后应登记一次框架终态回调');
    assert.equal(registrations[0].questionId, QID);
    assert.ok(
      findPendingMultiQuestionByConversation(ACCOUNT_ID, 'c2c', 'USER_123'),
      '回调触发前多题 pending 应存在',
    );

    await registrations[0].finalize('Cancelled');
    assert.equal(
      findPendingMultiQuestionByConversation(ACCOUNT_ID, 'c2c', 'USER_123'),
      undefined,
      'Cancelled 回调后多题 pending 不再武装（入站文本不再被拦截）',
    );
    assert.equal(
      recordSequentialAnswer(QID, 0, 0).status,
      'terminal',
      '多题终态保留 terminal 条目：旧卡片点选静默忽略',
    );
    assert.ok(getPendingMultiQuestionState(QID), '多题终态快照仍在 TTL 内可查（供 terminal 判定）');
  } finally {
    setQuestionDeliveryRegistrarForTest(null);
  }
});

await test('题目终态回调 Answered 同样清理 pending（与按钮/文本提交路径幂等）', async () => {
  clearQuotaCache();
  const registrations: any[] = [];
  setQuestionDeliveryRegistrarForTest((params) => registrations.push(params));
  try {
    await deliverAskUser(SINGLE_QUESTION_PAYLOAD, { messageId: 'M_TERM_ANSWERED_1' });
    assert.equal(registrations.length, 1);
    assert.ok(findPendingSingleQuestionByConversation(ACCOUNT_ID, 'c2c', 'USER_123'));
    const { sent: noticeSent, gw } = installFakeGateway();
    try {
      await registrations[0].finalize('Answered: Yes');
      assert.equal(
        findPendingSingleQuestionByConversation(ACCOUNT_ID, 'c2c', 'USER_123'),
        undefined,
        'Answered 回调后 pending 应清理',
      );
      assert.equal(noticeSent.length, 0, 'Answered 不得误发过期提醒');
    } finally {
      unregisterGateway(ACCOUNT_ID, gw);
    }
  } finally {
    setQuestionDeliveryRegistrarForTest(null);
  }
});

await test('用户已作答（pending 已清）后收到 Expired ⇒ 不发过期提醒', async () => {
  clearQuotaCache();
  const registrations: any[] = [];
  setQuestionDeliveryRegistrarForTest((params) => registrations.push(params));
  try {
    await deliverAskUser(SINGLE_QUESTION_PAYLOAD, { messageId: 'M_TERM_ANSWERED_BEFORE_EXPIRED_1' });
    assert.equal(registrations.length, 1);
    // 模拟按钮/文本作答路径先清掉 pending
    markSingleQuestionResolved(QID);
    const { sent: noticeSent, gw } = installFakeGateway();
    try {
      await registrations[0].finalize('Expired');
      assert.equal(noticeSent.length, 0, '用户已作答时不得再发过期提醒');
    } finally {
      unregisterGateway(ACCOUNT_ID, gw);
    }
  } finally {
    setQuestionDeliveryRegistrarForTest(null);
  }
});

await test('终态回调登记失败 ⇒ 题卡仍正常投递、pending 保留由 TTL 兜底', async () => {
  clearQuotaCache();
  setQuestionDeliveryRegistrarForTest(() => {
    throw new Error('simulated registrar failure');
  });
  try {
    const sent = await deliverAskUser(SINGLE_QUESTION_PAYLOAD, { messageId: 'M_TERM_FAIL_1' });
    assert.equal(sent.length, 1, '登记失败不得影响题卡发送');
    assert.ok(sent[0]!.opts?.keyboard, '题卡按钮仍应送达');
    assert.ok(
      findPendingSingleQuestionByConversation(ACCOUNT_ID, 'c2c', 'USER_123'),
      '登记失败时 pending 仍在，TTL 兜底',
    );
  } finally {
    setQuestionDeliveryRegistrarForTest(null);
  }
});

await test('题卡发送失败 ⇒ 不登记终态回调（没有可绑定的已送达题卡）', async () => {
  clearQuotaCache();
  const registrations: any[] = [];
  setQuestionDeliveryRegistrarForTest((params) => registrations.push(params));
  try {
    await deliverAskUser(SINGLE_QUESTION_PAYLOAD, {
      messageId: 'M_TERM_SENDFAIL_1',
      gateway: { failMode: 'network' },
    });
    assert.equal(registrations.length, 0, '首卡发送失败不应登记 finalize（走纯文本兜底）');
  } finally {
    setQuestionDeliveryRegistrarForTest(null);
  }
});

await test('SDK 静默跳过终态登记（不抛错也不回调）⇒ 超 60min 兜底放行普通文本', async () => {
  clearQuotaCache();
  let registrarCalls = 0;
  // 模拟 openclaw registerChannelDelivery 查不到记录且无投递上下文时静默 return
  setQuestionDeliveryRegistrarForTest(() => { registrarCalls++; });
  try {
    const sent = await deliverAskUser(MULTI_QUESTION_PAYLOAD, {
      messageId: 'M_TERM_SILENT_1',
    });
    assert.equal(registrarCalls, 1, '应调用过登记函数');
    assert.equal(sent.length, 1, '静默返回不得影响题卡发送');
    assert.ok(
      findPendingMultiQuestionByConversation(ACCOUNT_ID, 'c2c', 'USER_123'),
      '静默未登记时 pending 在 60min 兜底期内仍存在',
    );

    const realNow = Date.now;
    const base = realNow();
    try {
      Date.now = () => base + (60 * 60 + 1) * 1000;
      assert.equal(
        findPendingMultiQuestionByConversation(ACCOUNT_ID, 'c2c', 'USER_123'),
        undefined,
        '超框架最长等待后 pending 必须兜底放行',
      );
      const plan = planQuestionTextCapture({
        ctx: {
          state: {},
          message: { content: '帮我看一下今天的日程', senderId: 'USER_123' },
          signal: new AbortController().signal,
        } as any,
        msg: {
          kind: 'c2c',
          content: '帮我看一下今天的日程',
          senderId: 'USER_123',
          messageId: 'M_TERM_SILENT_TEXT',
          attachments: [],
          replyTarget: { scope: 'c2c', targetId: 'USER_123' },
        } as any,
        account: makeAccount(),
        runtime: makeFakeRuntime() as any,
        log: fakeLog,
      });
      assert.equal(plan, null, '超 60min 后普通文本不得再被旧多题拦截');
    } finally {
      Date.now = realNow;
    }
  } finally {
    setQuestionDeliveryRegistrarForTest(null);
  }
});

// ── 6. 回归守卫：ask_user 出站不再走 SDK 直发 ──

group('6. 回归守卫：ask_user 出站不得回到 SDK 直发（主动形态）');

await test('问答投递路径不再出现 sendTextWithKeyboard', () => {
  for (const file of ['src/dispatch/dispatch.ts', 'src/dispatch/reply-delivery.ts', 'src/features/question-flow.ts', 'src/gateway/event-handlers.ts']) {
    const src = readFileSync(new URL(`../${file}`, import.meta.url), 'utf-8');
    assert.ok(
      !src.includes('sendTextWithKeyboard'),
      `${file} 仍在用 SDK 直发（不带 msg_id ⇒ 主动消息），问题卡必须走 sendQuestionMessage`,
    );
  }
});

console.log(`\n${failed === 0 ? '✅' : '❌'} ask-user-passive-anchor: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.error('失败用例：\n  - ' + failedTests.join('\n  - '));
  process.exitCode = 1;
}
