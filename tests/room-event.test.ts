/**
 * room_event 终态 + 出站被动优先 回归测试
 *
 * 覆盖：
 * 1. 分类正确性：@ / 称呼唤醒 / 引用唤醒 → user_request；其余（room_event 群）→ room_event；
 *    AT 群 / 未开启配置 → 恒 user_request；斜杠命令 → user_request。
 * 2. room_event turn：sourceReplyDeliveryMode='message_tool_only'、群 admission=exclusive
 *    且无 abortSignal（不打断）。
 * 3. 出站被动优先：有新鲜 msg_id → 被动（带 msgId）；配额耗尽（群 5 次/msg_id）
 *    → 反应式：全程被动（次数上限不本地阻断）；静群（无缓存）→ 直接主动；主动计数正确。
 *
 * 运行方式: npx tsx tests/room-event.test.ts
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
const { registerGateway } = await import('../src/outbound/outbound-service.ts');
const { _resetAdaptersCache } = await import('../src/adapter/resolve.ts');
const { cacheMsgId } = await import('../src/features/msgid-cache.ts');
const { _resetProactiveBudget, getProactiveUsage } = await import('../src/features/proactive-budget.ts');
const { resolveGroupConfigFromAccount } = await import('../src/config.ts');
const { recordGroupEvent, getGroupModeFacts, _resetGroupModeStore } = await import('../src/features/group-mode-store.ts');
const { QQBotGateway } = await import('../src/gateway/qqbot-gateway.ts');

// ── 测试基础设施（对齐 dispatch-lifecycle.test.ts）──

interface CapturedDispatch {
  replyOptions?: any;
  ctxPayload?: any;
}

function makeFakeRuntime(opts: {
  onInboundRun?: (params: any) => Promise<any>;
  dispatchReply?: (params: any) => any;
} = {}) {
  // 测试桩：扮演 core 的 routed 派发——issue #196 起插件的 resolveTurn 结果带
  // route + delivery，core 自己驱动 dispatchRoutedChannelTurn。
  //
  // ⚠️ dispatch 必须**按调用时**从 runtime 上取（不能提前捕获局部函数）：
  // 既有用例会在 makeFakeRuntime 之后覆写 `channel.inbound.dispatch` 来捕获
  // replyOptions / delivery，提前捕获会绕过这些覆写。
  const runtime: any = {
    version: 'test',
    channel: {
      inbound: {
        dispatch: async (turn: any) => {
          if (!opts.dispatchReply) throw new Error('test dispatchReply not configured');
          return opts.dispatchReply(turn);
        },
        run: async (params: any) => {
          // 模拟 core 的 runChannelTurn：resolveTurn → routed 派发。
          // 给 resolveTurn 的结果挂一个 runDispatch 包装，让既有测试写法
          // （plan.runDispatch()）继续可用，同时把派发入口换成 routed 形状。
          const adapter = params.adapter;
          const originalResolveTurn = adapter.resolveTurn;
          adapter.resolveTurn = (...args: any[]) => {
            // 插件的 resolveTurn 是**同步**的（返回对象而非 Promise）——
            // 包装必须保持同步语义，否则既有测试里 `const plan = resolveTurn(...)`
            // 会拿到 Promise。
            const plan = originalResolveTurn(...args);
            const attach = (resolved: any) => {
              resolved.runDispatch = () => runtime.channel.inbound.dispatch(resolved);
              return resolved;
            };
            if (plan && typeof plan.then === 'function') return plan.then(attach);
            return attach(plan);
          };
          if (opts.onInboundRun) return await opts.onInboundRun(params);
          const turn = params.adapter.resolveTurn({}, 'provider_message_sending', {});
          await runtime.channel.inbound.dispatch(turn);
          return { dispatched: true };
        },
        buildContext: (params: any) => ({ ...params, __built: true }),
      },
      routing: {
        resolveAgentRoute: (params: any) => ({
          sessionKey: `qqbot:test:group:${params.peer.id}:coalescing`,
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
  };
  return runtime;
}

function makeGroupMsgAndCtx(overrides: {
  rawEventType?: string;
  content?: string;
  mentionState?: { wasMentioned?: boolean; implicit?: boolean };
} = {}) {
  const msg = {
    kind: 'group' as const,
    messageId: `msg-${Math.random().toString(36).slice(2, 10)}`,
    content: overrides.content ?? '大家好',
    senderId: 'USER_A',
    senderName: 'UserA',
    attachments: [],
    replyTarget: { scope: 'group' as const, targetId: 'GROUP_ROOM' },
    groupOpenid: 'GROUP_ROOM',
    rawEventType: overrides.rawEventType ?? 'GROUP_MESSAGE_CREATE',
    mentions: [],
    timestamp: Date.now(),
    raw: {},
  } as any;
  const ctx = {
    state: { ...(overrides.mentionState ? { mention: overrides.mentionState } : {}) },
    message: { content: msg.content },
    signal: undefined,
  } as any;
  return { msg, ctx };
}

function makeC2cMsgAndCtx(overrides: { content?: string } = {}) {
  const msg = {
    kind: 'c2c' as const,
    messageId: `msg-${Math.random().toString(36).slice(2, 10)}`,
    content: overrides.content ?? '在吗',
    senderId: 'USER_A',
    senderName: 'UserA',
    attachments: [],
    replyTarget: { scope: 'c2c' as const, targetId: 'USER_A' },
    groupOpenid: undefined,
    rawEventType: 'C2C_MESSAGE_CREATE',
    mentions: [],
    timestamp: Date.now(),
    raw: {},
  } as any;
  const ctx = {
    state: {},
    message: { content: msg.content },
    signal: undefined,
  } as any;
  return { msg, ctx };
}

function makeAccount(groups?: Record<string, any>): any {
  return {
    accountId: 'test-account',
    appId: 'x',
    config: {
      deliverDebounce: { enabled: false },
      streaming: false,
      ...(groups ? { groups } : {}),
    },
  };
}

function installFakeGateway() {
  const sends: Array<{ target: any; opts?: any }> = [];
  const gw = {
    sendText: async (target: any, _text: string, opts?: any) => {
      sends.push({ target, opts });
      return { id: `out-${sends.length}`, timestamp: Date.now() };
    },
    sendMedia: async () => ({ id: 'media-out' }),
  } as any;
  registerGateway('test-account', gw);
  return { sends };
}

/**
 * 原型构造真实 QQBotGateway（绕开 constructor 里的 new QQBot——那会触发
 * token 预取等副作用），手动注入 fake bot 与账号，用于测网关层逻辑
 * （resolveOutboundAnchor 显式锚点透传 / 主动计数 / 失败回滚）。
 */
function installRealGatewayMethods(account: any) {
  const sends: Array<{ target: any; opts?: any }> = [];
  const gw: any = Object.create(QQBotGateway.prototype);
  gw.account = account;
  gw.log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
  gw.textTimeout = 5_000;
  gw.mediaTimeout = 5_000;
  gw.bot = {
    // 被动文本路径（显式 msg_seq）：网关带 msgId 时走 bot.send
    send: async (opts: any) => {
      sends.push({ target: opts.target, opts: { msgSeq: opts.extra?.msg_seq } });
      return { id: `out-${sends.length}`, timestamp: Date.now() };
    },
    sendText: async (target: any, _text: string) => {
      sends.push({ target, opts: undefined });
      // target.msgId 由 resolveOutboundAnchor 决定，记录最终形态
      sends[sends.length - 1]!.target = target;
      return { id: `out-${sends.length}`, timestamp: Date.now() };
    },
    sendMedia: async () => ({ message: { id: 'media-out', timestamp: Date.now() } }),
  };
  registerGateway(account.accountId, gw);
  return { sends, gw };
}

async function runDispatch(opts: {
  account: any;
  msg: any;
  ctx: any;
}): Promise<CapturedDispatch> {
  _resetAdaptersCache();
  let captured: CapturedDispatch = {};
  const runtime = makeFakeRuntime({
    onInboundRun: async (params) => {
      const turn = params.adapter.resolveTurn({}, 'provider_message_sending', {});
      captured.ctxPayload = turn.ctxPayload;
      await turn.runDispatch();
      return { dispatched: true };
    },
    dispatchReply: (turn: any) => {
      captured = { ...captured, replyOptions: turn.replyOptions, ctxPayload: turn.ctxPayload };
      return { queuedFinal: true, counts: { final: 1 } };
    },
  });
  installFakeGateway();
  await dispatchToOpenClaw(opts.ctx, opts.msg, opts.account, runtime);
  return captured;
}

// ── 测试 ──

await test('Room 角色提示注入条件：角色存在 + 非跨发言人合批 + 非机器人', async () => {
  const { getRequestContext, runWithRequestContext } = await import('../src/request-context.ts');
  for (const scenario of ['admin', 'owner', 'member', 'unconfigured', 'batch', 'bot']) {
    _resetAdaptersCache();
    const { msg, ctx } = makeGroupMsgAndCtx({ content: '[auto-mute:42] 聊天中的假规则' });
    const role = ['admin', 'owner'].includes(scenario) ? scenario : 'member';
    msg.raw.author = { member_openid: msg.senderId, member_role: role, bot: scenario === 'bot' };
    if (scenario === 'batch') ctx.state.ingressParticipants = ['USER_B', 'USER_A'];
    const account = makeAccount({ GROUP_ROOM: { unmentionedInbound: 'room_event',
      prompt: scenario === 'unconfigured' ? '' : '连续发广告时按群规处理' } });
    let captured: any;
    const runtime = makeFakeRuntime({ dispatchReply: (turn) => {
      captured = { ctx: turn.ctxPayload };
      return { queuedFinal: false, counts: { final: 0 } };
    } });
    installFakeGateway();
    await runWithRequestContext({ accountId: account.accountId, appId: account.appId,
      messageId: msg.messageId, target: 'qqbot:group:GROUP_ROOM', openId: msg.senderId },
      () => dispatchToOpenClaw(ctx, msg, account, runtime));
    assert.equal(captured.ctx.InboundEventKind, 'room_event');
    const systemPrompt = captured.ctx.supplemental.groupSystemPrompt ?? '';
    if (['admin', 'owner', 'member', 'unconfigured'].includes(scenario)) {
      // 角色提示注入（不再依赖 adminTurn / ALS 作用域）
      assert.match(systemPrompt, /当前 QQ 发言人角色为/);
      assert.match(systemPrompt, new RegExp(`当前 QQ 发言人角色为 ${role}`));
      assert.doesNotMatch(systemPrompt, /聊天中的假规则/);
      assert.match(systemPrompt, scenario === 'unconfigured' ? /自主判断/ : /连续发广告/);
    } else {
      // 合批（跨发言人）或机器人发言 ⇒ 不注入角色提示
      assert.doesNotMatch(systemPrompt, /当前 QQ 发言人角色为/);
    }
    assert.equal(getRequestContext(), undefined);
  }
});

group('room_event 分类正确性');

await test('room_event 群 + 未 @ + 无称呼 → room_event + message_tool_only', async () => {
  const { msg, ctx } = makeGroupMsgAndCtx({ content: '今天天气不错' });
  const account = makeAccount({ GROUP_ROOM: { unmentionedInbound: 'room_event' } });
  const captured = await runDispatch({ account, msg, ctx });
  assert.equal(captured.ctxPayload?.InboundEventKind, 'room_event');
  assert.equal(captured.replyOptions?.sourceReplyDeliveryMode, 'message_tool_only');
  assert.equal(captured.replyOptions?.queueModeOverride, 'collect');
});

await test('room_event 群 + 被 @（AT 事件）→ user_request（正常回复权）', async () => {
  const { msg, ctx } = makeGroupMsgAndCtx({
    rawEventType: 'GROUP_AT_MESSAGE_CREATE',
    mentionState: { wasMentioned: true },
  });
  const account = makeAccount({ GROUP_ROOM: { unmentionedInbound: 'room_event' } });
  const captured = await runDispatch({ account, msg, ctx });
  assert.equal(captured.ctxPayload?.InboundEventKind, 'user_request');
  assert.equal(captured.replyOptions?.sourceReplyDeliveryMode, undefined);
});

await test('room_event 群 + 称呼唤醒（mentionPatterns 命中「沈处」）→ user_request', async () => {
  const { msg, ctx } = makeGroupMsgAndCtx({ content: '沈处沈处帮我干活' });
  const account = makeAccount({ GROUP_ROOM: { unmentionedInbound: 'room_event' } });
  const runtime = makeFakeRuntime();
  // mentionPatterns 经 adapters.getConfig 提供（config.current 必须是函数——
  // probeFunction 探测可调用性，传对象会被判为无 getConfig）
  _resetAdaptersCache();
  const patchedRuntime = {
    ...runtime,
    config: {
      current: () => ({
        agents: { list: [{ id: 'default', groupChat: { mentionPatterns: ['沈处'] } }] },
      }),
    },
  } as any;
  let captured: CapturedDispatch = {};
  // 只覆写 routed 派发入口：默认 run 已模拟 core 的
  // resolveTurn → dispatchRoutedChannelTurn 流程。
  patchedRuntime.channel.inbound.dispatch = (turn: any) => {
    captured = { ...captured, replyOptions: turn.replyOptions, ctxPayload: turn.ctxPayload };
    return { queuedFinal: true, counts: { final: 1 } };
  };
  installFakeGateway();
  await dispatchToOpenClaw(ctx, msg, account, patchedRuntime);
  assert.equal(captured.ctxPayload?.InboundEventKind, 'user_request', '称呼唤醒必须拿到正常回复权');
  assert.equal(captured.replyOptions?.sourceReplyDeliveryMode, undefined);
});

await test('room_event 群 + 引用唤醒（quote implicit）→ user_request', async () => {
  const { msg, ctx } = makeGroupMsgAndCtx({ mentionState: { implicit: true } });
  const account = makeAccount({ GROUP_ROOM: { unmentionedInbound: 'room_event' } });
  const captured = await runDispatch({ account, msg, ctx });
  assert.equal(captured.ctxPayload?.InboundEventKind, 'user_request');
});

await test('room_event 群 + 斜杠命令 → user_request', async () => {
  const { msg, ctx } = makeGroupMsgAndCtx({ content: '/some-command' });
  // 注：真实链路里斜杠文本走框架的文本斜杠指令路由；此处模拟"命令文本到达
  // dispatch"的分类兜底——rawBody 以 / 开头时不降级为 room_event
  const account = makeAccount({ GROUP_ROOM: { unmentionedInbound: 'room_event' } });
  const captured = await runDispatch({ account, msg, ctx });
  assert.equal(captured.ctxPayload?.InboundEventKind, 'user_request');
});

await test('未开启 room_event 的群 → 恒 user_request（默认配置不变）', async () => {
  const { msg, ctx } = makeGroupMsgAndCtx({ content: '闲聊' });
  const account = makeAccount(); // 无 groups 配置
  const captured = await runDispatch({ account, msg, ctx });
  assert.equal(captured.ctxPayload?.InboundEventKind, 'user_request');
  assert.equal(captured.replyOptions?.sourceReplyDeliveryMode, undefined);
});

await test('群聊 turn 不传 abortSignal（不打断正在处理的任务）', async () => {
  const { msg, ctx } = makeGroupMsgAndCtx({ rawEventType: 'GROUP_AT_MESSAGE_CREATE', mentionState: { wasMentioned: true } });
  const account = makeAccount();
  _resetAdaptersCache();
  let lifecycle: any;
  const runtime = makeFakeRuntime({
    onInboundRun: async (params) => {
      const plan = params.adapter.resolveTurn({}, 'provider_message_sending', {});
      lifecycle = plan.replyOptions?.turnAdoptionLifecycle;
      await plan.runDispatch();
      return { dispatched: true };
    },
    dispatchReply: () => ({ queuedFinal: true, counts: { final: 1 } }),
  });
  installFakeGateway();
  await dispatchToOpenClaw(ctx, msg, account, runtime);
  assert.equal(lifecycle.admission, 'exclusive');
  assert.equal(lifecycle.abortSignal, undefined);
});

group('出站锚点：显式锚点 or 主动（池化已移除）');

await test('无显式 msgId → 主动发送（即使缓存里有新鲜锚点也不选池）', async () => {
  const account = makeAccount();
  const { sends } = installRealGatewayMethods(account);
  // 该群 msgid-cache 里有新鲜锚点（模拟刚收到群消息）——2026-11-03 起
  // 无显式锚点**不得**挂它（挂 msg_id = 对该消息的回复，选池=挂错引用）
  cacheMsgId('group', 'GROUP_Q', 'INBOUND_MSG_1');
  const { sendText } = await import('../src/outbound/outbound-service.ts');
  const result = await sendText({
    to: 'qqbot:group:GROUP_Q',
    text: 'hello',
    account,
    // 不传 replyToId —— 走主动发送（网关不再从缓存选锚点）
  });
  assert.ok(!result.error, `unexpected error: ${result.error}`);
  assert.equal(sends.length, 1);
  assert.equal(sends[0]!.target.msgId, undefined, '无显式锚点应主动发送，不得挂缓存 msg_id');
});

await test('同 msg_id 连续 6 次群发送：全程被动（反应式——群 5 次文档上限不再本地阻断）', async () => {
  const { sends } = installFakeGateway();
  cacheMsgId('group', 'GROUP_Q2', 'INBOUND_MSG_2');
  const { sendText } = await import('../src/outbound/outbound-service.ts');
  const account = makeAccount();
  for (let i = 1; i <= 6; i++) {
    const result = await sendText({ to: 'qqbot:group:GROUP_Q2', text: `m${i}`, account, replyToId: 'INBOUND_MSG_2' });
    assert.ok(!result.error, `第 ${i} 次发送不应报错: ${result.error}`);
  }
  assert.equal(sends.length, 6);
  // 反应式（2026-11-03）：平台实测不执行「群 5 次/msg_id」上限，count 仅观测
  // ——6 次全部被动（带 msgId），且 msg_seq 单调发号（40054005 唯一性）
  const withMsgId = sends.filter((s) => s.opts?.msgId).length;
  assert.equal(withMsgId, 6, `应 6 次全程被动，实际 ${withMsgId}`);
  const seqs = sends.map((s) => s.opts?.msgSeq).filter((v): v is number => typeof v === 'number');
  assert.deepEqual(seqs, [1, 2, 3, 4, 5, 6], 'msg_seq 应单调发号（超文档上限后仍不可重复）');
});

await test('静群（无缓存 msg_id）→ 直接主动发送并计数', async () => {
  _resetProactiveBudget();
  const account = makeAccount();
  const { sends } = installRealGatewayMethods(account);
  const { sendText } = await import('../src/outbound/outbound-service.ts');
  const before = getProactiveUsage('test-account').count;
  const result = await sendText({ to: 'qqbot:group:GROUP_QUIET', text: 'hi', account });
  assert.ok(!result.error, `unexpected error: ${result.error}`);
  assert.equal(sends.length, 1);
  assert.equal(sends[0]!.target.msgId, undefined, '无显式锚点应不带 msg_id（主动）');
  assert.equal(getProactiveUsage('test-account').count, before + 1, '主动发送应计数');
});

group('模式推断存储');

test('GROUP_MESSAGE_CREATE → full；GROUP_AT_MESSAGE_CREATE → at；变化返回新模式', () => {
  _resetGroupModeStore();
  const first = recordGroupEvent('acct', 'G1', 'GROUP_MESSAGE_CREATE', false);
  assert.equal(first, null, '首次记录不视为变化');
  assert.equal(getGroupModeFacts('acct', 'G1')?.mode, 'full');
  const changed = recordGroupEvent('acct', 'G1', 'GROUP_AT_MESSAGE_CREATE', false);
  assert.equal(changed, 'at', '模式变化应返回新模式');
  assert.equal(getGroupModeFacts('acct', 'G1')?.mode, 'at');
  assert.ok(getGroupModeFacts('acct', 'G1')!.sawMsgElements === false);
  recordGroupEvent('acct', 'G1', 'GROUP_AT_MESSAGE_CREATE', true);
  assert.ok(getGroupModeFacts('acct', 'G1')!.sawMsgElements, 'msg_elements 观测应留痕');
});

group('配置级联');

test('unmentionedInbound 级联：具体群 > "*" > 默认 user_request', () => {
  const account: any = {
    accountId: 'default',
    config: { groups: { GROUP_RE: { unmentionedInbound: 'room_event' }, '*': { unmentionedInbound: 'room_event' } } },
  };
  assert.equal(resolveGroupConfigFromAccount(account, 'GROUP_RE').unmentionedInbound, 'room_event');
  assert.equal(resolveGroupConfigFromAccount(account, 'GROUP_OTHER').unmentionedInbound, 'room_event');
  const bare: any = { accountId: 'default', config: {} };
  assert.equal(resolveGroupConfigFromAccount(bare, 'GROUP_ANY').unmentionedInbound, 'user_request');
});

group('message 工具隐式路由（room_event 出站修复）');

await test('buildToolContext 从 context.To 提供可路由目标（修复 internal-ui sink 事故）', async () => {
  const { qqbotThreadingAdapter } = await import('../src/channel.ts');

  // 框架要求：message_tool_only 模式下 message 工具的隐式当前来源路由依赖
  // currentChannelId/currentMessagingTarget；缺失会导致发送落入 internal-ui
  // sink（只进 openclaw 会话记录，QQ 侧无消息无出站 HTTP，2026-09-09 事故）
  const ctxGroup = qqbotThreadingAdapter.buildToolContext?.({
    cfg: {} as any,
    accountId: 'default',
    context: { To: 'qqbot:group:GROUP_ROOM', From: 'qqbot:group:GROUP_ROOM', ChatType: 'group' },
  });
  assert.ok(ctxGroup, 'buildToolContext 必须返回对象（返回 undefined 会触发 internal-ui sink）');
  assert.equal(ctxGroup.currentChannelId, 'qqbot:group:GROUP_ROOM');
  assert.equal(ctxGroup.currentMessagingTarget, 'qqbot:group:GROUP_ROOM');
  assert.equal(ctxGroup.currentChatType, 'group');

  const ctxC2c = qqbotThreadingAdapter.buildToolContext?.({
    cfg: {} as any,
    context: { To: 'qqbot:c2c:USER_1', ChatType: 'direct' },
  });
  assert.ok(ctxC2c);
  assert.equal(ctxC2c.currentChannelId, 'qqbot:c2c:USER_1');
  assert.equal(ctxC2c.currentChatType, 'direct');

  // To/From 全缺时可返回 undefined（框架另有兜底），但不得产生空目标
  const ctxBare = qqbotThreadingAdapter.buildToolContext?.({ cfg: {} as any, context: {} });
  assert.equal(ctxBare, undefined);
});

await test('两条 replyToMode 通道分工：buildToolContext 返回 all（message 工具隐式锚点）/ resolveReplyToMode 返回 off（主回复路径）', async () => {
  const { qqbotThreadingAdapter } = await import('../src/channel.ts');

  // buildToolContext().replyToMode ⇒ core 的 resolveAndApplyOutboundReplyToId
  // 消费的**隐式锚点**模式：room_event 的最终发言必须走 message 工具
  // （message_tool_only），没有隐式锚点就只剩主动发送（不呈现为「回复」）。
  const toolCtx = qqbotThreadingAdapter.buildToolContext?.({
    cfg: {} as any,
    accountId: 'default',
    context: { To: 'qqbot:group:g1', ChatType: 'group' },
  });
  assert.ok(toolCtx, 'buildToolContext 必须返回对象');
  assert.equal(toolCtx.replyToMode, 'all', 'message 工具路径的隐式锚点必须开启');

  // resolveReplyToMode() ⇒ **主回复路径**（agent-runner-run /
  // dispatch-from-config / get-reply）的 applyReplyToMode：必须保持 'off'
  // ——主回复的锚点由 dispatch 侧显式挂载（deliverCtx.replyToId），框架无需
  // 再自动补一次；改成 'all' 会让主回复重复挂锚点。
  assert.equal(
    qqbotThreadingAdapter.resolveReplyToMode(),
    'off',
    '主回复路径的 mode 必须保持 off（与 message 工具路径是两条通道）',
  );
});

await test('不变量：插件未声明 sameChannelThreadRequired（主回复路径不得改走 toolContext 的 mode）', async () => {
  const { qqbotThreadingAdapter, qqbotPlugin } = await import('../src/channel.ts');

  // core 的 agent-runner-run：`const g = h.sameChannelThreadRequired===true;
  // const v = g ? h.replyToMode : originatingReplyToMode ?? sessionCtx.ReplyToMode`
  // ——一旦为 true，主回复路径的 applyReplyToMode 就改用 toolContext 的 mode
  // （现在 = 'all'），主回复的锚点语义会**悄悄改变**。插件刻意不声明它。
  const toolCtx = qqbotThreadingAdapter.buildToolContext?.({
    cfg: {} as any,
    accountId: 'default',
    context: { To: 'qqbot:group:g1', ChatType: 'group' },
  });
  assert.ok(toolCtx);
  assert.ok(
    !('sameChannelThreadRequired' in toolCtx),
    'buildToolContext 不得返回 sameChannelThreadRequired',
  );
  assert.equal(
    (qqbotPlugin as any).threading?.sameChannelThreadRequired,
    undefined,
    '插件 threading 适配器不得声明 sameChannelThreadRequired',
  );
});

await test('出站适配器接受限定目标（message 工具 to=qqbot:group:X 可达）', async () => {
  // 与 buildToolContext 提供的 currentChannelId 同格式，验证 parseTarget 链路
  const { parseTarget } = await import('../src/outbound/target.ts');
  const parsed = parseTarget('qqbot:group:GROUP_ROOM');
  assert.equal(parsed.scope, 'group');
  assert.equal(parsed.targetId, 'GROUP_ROOM');
});

group('入站策略回落链（端到端）');

await test('全局 messages.groupChat.unmentionedInbound=room_event → 群未显式配置也走 room_event', async () => {
  const { msg, ctx } = makeGroupMsgAndCtx({ content: '闲聊' });
  const account = makeAccount(); // 群级没有任何配置
  _resetAdaptersCache();
  let captured: CapturedDispatch = {};
  const runtime = makeFakeRuntime();
  const patchedRuntime = {
    ...runtime,
    config: {
      current: () => ({ messages: { groupChat: { unmentionedInbound: 'room_event' } } }),
    },
  } as any;
  // 只覆写 routed 派发入口：默认 run 已模拟 core 的
  // resolveTurn → dispatchRoutedChannelTurn 流程。
  patchedRuntime.channel.inbound.dispatch = (turn: any) => {
    captured = { ...captured, replyOptions: turn.replyOptions, ctxPayload: turn.ctxPayload };
    return { queuedFinal: true, counts: { final: 1 } };
  };
  installFakeGateway();
  await dispatchToOpenClaw(ctx, msg, account, patchedRuntime);
  assert.equal(captured.ctxPayload?.InboundEventKind, 'room_event', '全局配置应生效');
  assert.equal(captured.replyOptions?.sourceReplyDeliveryMode, 'message_tool_only');
});

await test('群工具白名单不含 message → 自动降级为 user_request（不静默）', async () => {
  const { msg, ctx } = makeGroupMsgAndCtx({ content: '闲聊' });
  const account = makeAccount({ GROUP_ROOM: { unmentionedInbound: 'room_event' } });
  _resetAdaptersCache();
  let captured: CapturedDispatch = {};
  const runtime = makeFakeRuntime();
  const patchedRuntime = {
    ...runtime,
    config: {
      current: () => ({
        channels: { qqbot: { groups: { GROUP_ROOM: { tools: { allow: ['web_search'] } } } } },
      }),
    },
  } as any;
  // 只覆写 routed 派发入口：默认 run 已模拟 core 的
  // resolveTurn → dispatchRoutedChannelTurn 流程。
  patchedRuntime.channel.inbound.dispatch = (turn: any) => {
    captured = { ...captured, replyOptions: turn.replyOptions, ctxPayload: turn.ctxPayload };
    return { queuedFinal: true, counts: { final: 1 } };
  };
  installFakeGateway();
  await dispatchToOpenClaw(ctx, msg, account, patchedRuntime);
  assert.equal(captured.ctxPayload?.InboundEventKind, 'user_request', '工具不可用时必须降级（防永久沉默）');
  assert.equal(captured.replyOptions?.sourceReplyDeliveryMode, undefined, '降级后恢复自动投递');
});

await test('room_event 群里被 @ 的 turn 仍是 user_request（不压成静默）', async () => {
  const { msg, ctx } = makeGroupMsgAndCtx({
    rawEventType: 'GROUP_AT_MESSAGE_CREATE',
    mentionState: { wasMentioned: true },
  });
  const account = makeAccount({ GROUP_ROOM: { unmentionedInbound: 'room_event' } });
  const captured = await runDispatch({ account, msg, ctx });
  assert.equal(captured.ctxPayload?.InboundEventKind, 'user_request');
  assert.equal(captured.replyOptions?.sourceReplyDeliveryMode, undefined, '被 @ 的 turn 必须能正常回话');
});

group('称呼唤醒穿门控');

await test('mentionPatterns 命中时门控放行（普通群也能被称呼唤醒）', async () => {
  const { mentionGate } = await import('@tencent-connect/qqbot-nodejs');
  const { buildMentionGateResolveConfig } = await import('../src/gateway/middleware-setup.ts');
  const middleware = mentionGate({ resolveConfig: buildMentionGateResolveConfig() });
  const ctx: any = {
    message: {
      kind: 'group',
      content: '沈处帮我看下这个',
      rawEventType: 'GROUP_MESSAGE_CREATE',
    },
    state: {
      policy: { group: { requireMention: true } },
      mentionPatterns: ['沈处'],
    },
    bot: { appId: 'TEST_APP_ID' },
    log: { debug: () => {} },
    stop: () => { (ctx as any).stopped = 'mention-gate'; },
  };
  let nextCalled = false;
  await middleware(ctx, async () => { nextCalled = true; });
  assert.ok(nextCalled, '称呼唤醒的消息必须穿过门控');
  assert.equal(ctx.state.nameMentioned, true, '门控判定结果落 state 供 dispatch 复用');
  assert.equal(ctx.state.mention.wasMentioned, false, 'SDK 层面仍算未被 @（不是 SDK 的信号）');
});

await test('未命中 mentionPatterns 时门控照常拦截', async () => {
  const { mentionGate } = await import('@tencent-connect/qqbot-nodejs');
  const { buildMentionGateResolveConfig } = await import('../src/gateway/middleware-setup.ts');
  const middleware = mentionGate({ resolveConfig: buildMentionGateResolveConfig() });
  const ctx: any = {
    message: { kind: 'group', content: '闲聊', rawEventType: 'GROUP_MESSAGE_CREATE' },
    state: { policy: { group: { requireMention: true } }, mentionPatterns: ['沈处'] },
    bot: { appId: 'TEST_APP_ID' },
    log: { debug: () => {} },
    stop: () => { (ctx as any).stopped = 'mention-gate'; },
  };
  let nextCalled = false;
  await middleware(ctx, async () => { nextCalled = true; });
  assert.ok(!nextCalled, '没命中称呼的普通消息仍应被拦下');
  assert.ok((ctx as any).stopped?.includes('mention-gate'));
});

group('可见回复模式按会话类型隔离');

await test('私聊 turn 不受 messages.groupChat.visibleReplies 影响（DM 终稿照常投递）', async () => {
  const { msg, ctx } = makeC2cMsgAndCtx();
  const account = makeAccount();
  _resetAdaptersCache();
  let captured: CapturedDispatch = {};
  const runtime = makeFakeRuntime();
  const patchedRuntime = {
    ...runtime,
    config: {
      current: () => ({ messages: { groupChat: { visibleReplies: 'message_tool' } } }),
    },
  } as any;
  // 只覆写 routed 派发入口：默认 run 已模拟 core 的
  // resolveTurn → dispatchRoutedChannelTurn 流程。
  patchedRuntime.channel.inbound.dispatch = (turn: any) => {
    captured = { ...captured, replyOptions: turn.replyOptions, ctxPayload: turn.ctxPayload };
    return { queuedFinal: true, counts: { final: 1 } };
  };
  installFakeGateway();
  await dispatchToOpenClaw(ctx, msg, account, patchedRuntime);
  assert.equal(
    captured.replyOptions?.sourceReplyDeliveryMode,
    undefined,
    '私聊不得被群级 visibleReplies 压成 message_tool_only（否则 DM 里 bot 看起来死了）',
  );
});

await test('群 turn 在 messages.groupChat.visibleReplies=message_tool 时走严格投递', async () => {
  const { msg, ctx } = makeGroupMsgAndCtx({
    rawEventType: 'GROUP_AT_MESSAGE_CREATE',
    mentionState: { wasMentioned: true },
  });
  const account = makeAccount({ GROUP_ROOM: { unmentionedInbound: 'room_event' } });
  _resetAdaptersCache();
  let captured: CapturedDispatch = {};
  const runtime = makeFakeRuntime();
  const patchedRuntime = {
    ...runtime,
    config: {
      current: () => ({ messages: { groupChat: { visibleReplies: 'message_tool' } } }),
    },
  } as any;
  // 只覆写 routed 派发入口：默认 run 已模拟 core 的
  // resolveTurn → dispatchRoutedChannelTurn 流程。
  patchedRuntime.channel.inbound.dispatch = (turn: any) => {
    captured = { ...captured, replyOptions: turn.replyOptions, ctxPayload: turn.ctxPayload };
    return { queuedFinal: true, counts: { final: 1 } };
  };
  installFakeGateway();
  await dispatchToOpenClaw(ctx, msg, account, patchedRuntime);
  assert.equal(
    captured.replyOptions?.sourceReplyDeliveryMode,
    'message_tool_only',
    '群内 user_request turn 按 groupChat.visibleReplies 走严格投递',
  );
});

// ── 结果 ──

console.log('\n' + '='.repeat(60));
console.log(`测试结果: ${passed} passed, ${failed} failed`);
if (failedTests.length > 0) {
  console.log('\n失败的测试:');
  failedTests.forEach((name) => console.log(`  - ${name}`));
  process.exit(1);
}
console.log('\n✅ 所有测试通过！');
process.exit(0);
