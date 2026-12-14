/**
 * ask_user 题卡发送失败 + **流式已启动** ⇒ 纯文本兜底必须真的发出去
 * （issue #208 的另一半：#208 前半「兜底正文重渲成中文卡文」已修，见
 * `tests/question-card-fallback-raw-text.test.ts`）
 *
 * 缺陷面：ask_user 的问题卡走框架的 **block reply**（队列 key 'block' ⇒
 * deliver 的 `info.kind === 'block'`）。而 dispatch 的流式早退块里承接文本的
 * 分支**只认 'final'** ⇒ `kind='block'` 的兜底正文没有任何承接分支，被早退
 * 整体越过（早退在默认路径 `deliverReply` 之前 ⇒ 兜底文本**根本没发出去**，
 * 也没进 `pendingStreamFinalText`，用户看不到任何问题）。
 *
 * ⚠️ **用例必须用 `kind='block'`**（沿用既有题卡用例的 `kind:'final'` 会在
 * `absorbFinalText` 的 rescue（`src/outbound/streaming-controller.ts` 的
 * `canRescueUndeliveredFinal`）上**假绿**——即使不修也能通过）。本文件所有
 * 题卡用例一律 `kind:'block'`，并额外 spy 断言**未走 absorbFinalText rescue**。
 *
 * 运行方式: npx tsx tests/ask-user-stream-fallback.test.ts
 */
import assert from 'node:assert/strict';

let passed = 0;
let failed = 0;
const failedTests: string[] = [];

async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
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

function group(title: string): void {
  console.log(`\n=== ${title} ===`);
}

// ── 真实模块 ──

const { dispatchToOpenClaw } = await import('../src/dispatch/dispatch.ts');
const { resolveDeliveryResult } = await import('../src/dispatch/delivery-settlement.ts');
const { registerGateway, unregisterGateway } = await import('../src/outbound/outbound-service.ts');
const { _resetAdaptersCache } = await import('../src/adapter/resolve.ts');
const { clearQuotaCache } = await import('../src/features/quota-manager.ts');
const { StreamingController } = await import('../src/outbound/streaming-controller.ts');

// ── absorbFinalText spy（排除 rescue 假绿）──

const absorbCalls: string[] = [];
const ctrlProto = StreamingController.prototype as any;
const originalAbsorb = ctrlProto.absorbFinalText;
ctrlProto.absorbFinalText = function patchedAbsorb(this: unknown, text: string, opts: unknown) {
  absorbCalls.push(text);
  return originalAbsorb.call(this, text, opts);
};

// ── 假运行时 / 假网关 ──

const ACCOUNT_ID = 'test-account';
const QID = `ask_${'c'.repeat(32)}`;

interface CapturedDispatch {
  replyOptions?: any;
  delivery?: { deliver?: (payload: any, info?: any) => Promise<unknown> };
}

function makeFakeRuntime(opts: { onInboundRun?: (params: any) => Promise<any> } = {}) {
  const runtime: any = {
    version: 'test',
    channel: {
      inbound: {
        dispatch: async (_turn: any) => {
          throw new Error('test inbound.dispatch not configured');
        },
        run: async (params: any) => {
          const adapter = params.adapter;
          const originalResolveTurn = adapter.resolveTurn;
          adapter.resolveTurn = (...args: any[]) => {
            const plan = originalResolveTurn(...args);
            const attach = (resolved: any) => {
              resolved.runDispatch = () => runtime.channel.inbound.dispatch(resolved);
              return resolved;
            };
            if (plan && typeof plan.then === 'function') return plan.then(attach);
            return attach(plan);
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
  };
  return runtime;
}

interface GatewayOpts {
  /** 返回 true ⇒ 这次题卡发送失败（平台拒收） */
  failCard?: (text: string) => boolean;
  /** 纯文本兜底发送也失败 */
  failPlainText?: boolean;
}

interface GatewayState {
  /** 所有题卡发送尝试（含失败的） */
  cardAttempts: string[];
  /** 成功发出的题卡 */
  cardOk: string[];
  /** 成功发出的纯文本（正文 / 兜底） */
  plainTexts: string[];
  /** 流式会话的 update 文本 */
  streamUpdates: string[];
  /** 流式会话封口次数 */
  streamCompletes: number;
  gw: any;
}

function installFakeGateway(opts: GatewayOpts = {}): GatewayState {
  const state: GatewayState = {
    cardAttempts: [],
    cardOk: [],
    plainTexts: [],
    streamUpdates: [],
    streamCompletes: 0,
    gw: null,
  };
  state.gw = {
    sendText: async (_target: any, text: string, sendOpts?: any) => {
      // ask_user 问题卡走 outbound-service → 网关 sendText（带 keyboard），
      // 与正文同一条出口——按是否带 keyboard 区分记录
      if (sendOpts?.keyboard) {
        state.cardAttempts.push(text);
        if (opts.failCard?.(text)) throw new Error('question card rejected by platform');
        state.cardOk.push(text);
        return { id: `card-${state.cardOk.length}` };
      }
      state.plainTexts.push(text);
      if (opts.failPlainText) throw new Error('plain text rejected by platform');
      return { id: `out-${state.plainTexts.length}` };
    },
    sendMedia: async () => ({ id: 'media-out' }),
    openStream: () => ({
      update: async (text: string) => {
        state.streamUpdates.push(text);
      },
      complete: async () => {
        state.streamCompletes++;
        return { id: 'stream-done', timestamp: Date.now() };
      },
    }),
  };
  registerGateway(ACCOUNT_ID, state.gw);
  return state;
}

async function runDispatch(opts: {
  scope?: 'c2c' | 'group';
  targetId?: string;
  streaming: false | { mode: string; sendMode?: 'static' };
  simulate?: (captured: CapturedDispatch) => Promise<void>;
  gateway?: GatewayOpts;
}): Promise<GatewayState & { captured: CapturedDispatch }> {
  _resetAdaptersCache();
  clearQuotaCache();
  const scope = opts.scope ?? 'c2c';
  const targetId = opts.targetId ?? 'USER_123';
  const msg = {
    kind: scope,
    messageId: `msg-${Math.random().toString(36).slice(2, 10)}`,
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
    signal: new AbortController().signal,
  } as any;
  let captured: CapturedDispatch = {};

  const runtime = makeFakeRuntime({
    onInboundRun: async (params: any) => {
      const plan = params.adapter.resolveTurn({}, 'provider_message_sending', {});
      await plan.runDispatch();
    },
  });
  (runtime.channel.inbound as any).dispatch = async (params: any) => {
    captured = { replyOptions: params.replyOptions, delivery: params.delivery };
    await opts.simulate?.(captured);
    return { ok: true };
  };

  const account = {
    accountId: ACCOUNT_ID,
    appId: 'x',
    config: {
      deliverDebounce: { enabled: false },
      streaming: opts.streaming,
    },
  } as any;

  const state = installFakeGateway(opts.gateway);
  // ⚠️ 网关**不注销**：框架的投递发生在 dispatchToOpenClaw 返回**之后**
  // （本文件的用例都在 dispatch 返回后驱动 delivery.deliver）——注销会让
  // 后续发送撞上「Bot not running」。
  await dispatchToOpenClaw(ctx, msg, account, runtime);
  return { ...state, captured };
}

// ── 题卡载荷 ──

const SINGLE_QUESTION_PAYLOAD = {
  text: 'Question for you:\n\n甲\n选哪个？\n1. Yes\n2. No\n\nReply with the number or option text.',
  channelData: { askUser: { questionId: QID, optionValues: ['Yes', 'No'] } },
};

const TWO_QUESTION_TEXT = [
  'Question for you:',
  '',
  '1. 甲', '第一题？', '1. a1', '2. a2',
  '',
  '2. 乙', '第二题？', '1. b1', '2. b2',
  '',
  'Reply by number or question id. Use a declared option where choices are fixed.',
].join('\n');

const TWO_QUESTION_PAYLOAD = {
  text: TWO_QUESTION_TEXT,
  channelData: { askUser: { questionId: QID } },
};

/** 单题兜底正文（重渲后的中文卡文，无键盘引导） */
const SINGLE_FALLBACK_TEXT = [
  '**甲**',
  '',
  '选哪个？',
  '',
  '**1.** Yes',
  '',
  '**2.** No',
  '',
  '直接回复「序号 / 选项名」',
].join('\n');

// ═══════════════════════════════════════════════════════════════

group('1. 主用例：流式已启动 + kind=block + 题卡失败 ⇒ 中文兜底经 deliverReply 发出');

await test('兜底正文真的发出（重渲后的中文卡文，非英文原文）', async () => {
  absorbCalls.length = 0;
  const { plainTexts, streamUpdates, captured } = await runDispatch({
    streaming: { mode: 'partial' },
    gateway: { failCard: () => true },
  });

  // 前置非空白 partial ⇒ 流式已启动（hasStarted=true、hasSentChunks>0）
  await captured.replyOptions?.onPartialReply?.({ text: '前置说明' });
  assert.deepStrictEqual(streamUpdates, ['前置说明'], '前置文本应走流式通道');

  await captured.delivery?.deliver?.(SINGLE_QUESTION_PAYLOAD, { kind: 'block' });

  assert.deepStrictEqual(
    plainTexts,
    [SINGLE_FALLBACK_TEXT],
    '兜底正文必须经 deliverReply 发出（修复前：被流式早退整体越过，plainTexts 为空 ⇒ 用户看不到问题）',
  );
  assert.ok(
    !plainTexts[0]!.includes('Question for you:'),
    '兜底不得发框架英文原文',
  );
  assert.ok(
    !plainTexts[0]!.includes('👇 点下方按钮作答'),
    '键盘没发出去 ⇒ 兜底正文不得指引用户点按钮',
  );
  assert.deepStrictEqual(
    absorbCalls,
    [],
    '兜底不得走 absorbFinalText 的 rescue 路径（kind=block 不吸收；此断言排除沿用 kind=final 造成的假绿）',
  );
});

group('1b. 多题（c2c 顺序发题）：题卡失败 ⇒ 兜底只补本轮尝试过的那张题');

await test('c2c 顺序发题失败 ⇒ 兜底只含第 1 题（重渲后的中文卡文）', async () => {
  absorbCalls.length = 0;
  const { plainTexts, captured } = await runDispatch({
    streaming: { mode: 'partial' },
    gateway: { failCard: () => true },
  });

  await captured.replyOptions?.onPartialReply?.({ text: '前置说明' });
  await captured.delivery?.deliver?.(TWO_QUESTION_PAYLOAD, { kind: 'block' });

  assert.deepStrictEqual(plainTexts.length, 1, `兜底应只发 1 条纯文本，实际 ${plainTexts.length}`);
  assert.ok(plainTexts[0]!.includes('第 1/2 题'), '兜底应补本轮尝试过的第 1 题');
  assert.ok(!plainTexts[0]!.includes('第 2/2 题'), '本轮未尝试的第 2 题不得出现在兜底里');
  assert.ok(!plainTexts[0]!.includes('Question for you:'), '兜底不得发框架英文原文');
  assert.deepStrictEqual(absorbCalls, [], '兜底不得走 absorbFinalText rescue');
});

group('2. 回归：题卡发送成功 ⇒ 标志不置位，早退行为不变');
await test('题卡成功 ⇒ 只发卡，不发兜底纯文本；后续 block 文本仍走早退（守卫未被永久旁路）', async () => {
  absorbCalls.length = 0;
  const { plainTexts, cardOk, captured } = await runDispatch({ streaming: { mode: 'partial' } });

  await captured.replyOptions?.onPartialReply?.({ text: '前置说明' });
  await captured.delivery?.deliver?.(SINGLE_QUESTION_PAYLOAD, { kind: 'block' });

  assert.deepStrictEqual(cardOk.length, 1, `题卡应成功发出，实际 ${cardOk.length}`);
  assert.deepStrictEqual(plainTexts, [], '卡成功 ⇒ 不得发兜底纯文本');

  // 标志是**函数内局部**（每次 deliver 调用新建）⇒ 不跨调用泄漏：
  // 后续一次普通 block 投递仍走流式早退（不发正文）
  await captured.delivery?.deliver?.({ text: '普通 block 文本' }, { kind: 'block' });
  assert.deepStrictEqual(plainTexts, [], '后续 block 投递仍应早退（标志不得跨调用泄漏）');
  assert.deepStrictEqual(absorbCalls, [], 'block kind 不吸收终稿（早退行为不变）');
});

group('3. 群聊旧路径（legacy）多题：首卡成功、次卡失败 ⇒ 兜底只补未送达的题');

await test('兜底只含第 2 题，首卡不重复', async () => {
  // ⚠️ 群聊**不开流式**（`shouldUseStreaming` 只对 c2c 生效）⇒ 本用例钉的是
  // 「兜底只补未送达题目 + 首卡不重复」的正文口径（本次改动不得让已送达的
  // 首卡在兜底里重来一遍），不是流式旁路本身（旁路由 1 / 1b 用例覆盖）。
  const { plainTexts, cardOk, captured } = await runDispatch({
    scope: 'group',
    targetId: 'GROUP_1',
    streaming: { mode: 'partial' },
    gateway: { failCard: (text) => text.includes('第 2/2 题') },
  });

  await captured.replyOptions?.onPartialReply?.({ text: '前置说明' });
  await captured.delivery?.deliver?.(TWO_QUESTION_PAYLOAD, { kind: 'block' });

  assert.deepStrictEqual(cardOk.length, 1, `首卡应成功发出，实际 ${cardOk.length}`);
  assert.deepStrictEqual(plainTexts.length, 1, `兜底应只发 1 条纯文本，实际 ${plainTexts.length}`);
  assert.ok(plainTexts[0]!.includes('第 2/2 题'), '兜底应补未送达的第 2 题');
  assert.ok(!plainTexts[0]!.includes('第 1/2 题'), '已送达的首卡不得在兜底里重复');
});

group('4. 结算断言：兜底成功 ⇒ 规则 1；兜底失败 ⇒ 仍规则 4（undefined，不是规则 5）');

await test('兜底成功 ⇒ visibleReplySent:true + 真实 messageId + content=兜底正文', async () => {
  const { captured } = await runDispatch({
    streaming: { mode: 'partial' },
    gateway: { failCard: () => true },
  });
  await captured.replyOptions?.onPartialReply?.({ text: '前置说明' });
  const result: any = await captured.delivery?.deliver?.(SINGLE_QUESTION_PAYLOAD, { kind: 'block' });
  assert.equal(result?.visibleReplySent, true, '兜底成功 ⇒ 规则 1（visibleReplySent:true）');
  assert.equal(result?.content, SINGLE_FALLBACK_TEXT, 'content 必须是实际发出的兜底正文');
  assert.ok(Array.isArray(result?.messageIds) && result.messageIds.length > 0, '必须带真实 messageId');
  assert.ok(result?.receipt, '必须带 receipt');
});

await test('兜底文本发送失败 ⇒ 异常上抛给框架，绝不返回规则 5 的 {visibleReplySent:false}', async () => {
  const { captured } = await runDispatch({
    streaming: { mode: 'partial' },
    gateway: { failCard: () => true, failPlainText: true },
  });
  await captured.replyOptions?.onPartialReply?.({ text: '前置说明' });

  let settled: unknown = 'NOT_SETTLED';
  let threw = false;
  try {
    settled = await captured.delivery?.deliver?.(SINGLE_QUESTION_PAYLOAD, { kind: 'block' });
  } catch {
    threw = true;
  }
  assert.ok(threw, '兜底发送失败必须把失败抛给框架（由错误类型决定重试与否），不得静默吞掉');
  assert.equal(settled, 'NOT_SETTLED', '失败时不返回任何结算对象（尤其不是规则 5 的 {visibleReplySent:false}）');
});

await test('兜底失败（有失败结果 + unobserved）⇒ undefined（规则 4），绝不是规则 5', async () => {
  // 直接钉结算规则：unobserved（不可观测的委托发送）**不因本次失败被清除**
  // ⇒ 有失败结果也走规则 4（undefined），而不是规则 5（visibleReplySent:false）
  const failed = resolveDeliveryResult(
    [{ error: 'boom' }] as any,
    [],
    0,
    0,
    false,
    true, // unobserved：题卡发送**之前**就已置位（流式前置文本的「结果未知」语义）
    false,
  );
  assert.equal(
    failed,
    undefined,
    'unobserved 未被清除 ⇒ 失败也走规则 4（undefined）',
  );

  // 对照：同样的失败结果，若 unobserved 被误清 ⇒ 走规则 5
  const rule5 = resolveDeliveryResult(
    [{ error: 'boom' }] as any,
    [],
    0,
    0,
    false,
    false,
    false,
  );
  assert.deepStrictEqual(
    rule5,
    { visibleReplySent: false },
    '对照：unobserved 被清 ⇒ 才是规则 5（本修复**不得**走到这里）',
  );
});

// ═══════════════════════════════════════════════════════════════

ctrlProto.absorbFinalText = originalAbsorb;

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.error(`\n失败用例：\n${failedTests.map((t) => `  - ${t}`).join('\n')}`);
  process.exit(1);
}
