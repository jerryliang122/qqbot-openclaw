/**
 * Agent run 失败通知回归测试（issue #8）
 *
 * 场景：c2c 流式已启动且首分片已送达用户，随后模型失败，框架经 deliver
 * 回调投递带 isError 标记的失败通知 payload。
 *
 * 修复前：deliverHandler 的「流式已启动 → final 已由流式发过」去重早退把
 * 失败文案整个吞掉（dispatch.ts 流式分支的 return），用户只见首分片后静默，
 * WebUI ⚠️ 成为唯一失败信号。
 *
 * 修复后：isError payload 绕过流式去重早退，落到默认路径静态发出；
 * 非 error payload 的去重早退行为保持不变。
 *
 * 运行方式: npx tsx tests/dispatch-error-notify.test.ts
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

// ── 测试基础设施（对齐 dispatch-lifecycle.test.ts）──

interface CapturedDispatch {
  replyOptions?: any;
  delivery?: { deliver?: (payload: any, info?: any) => Promise<void> };
}

function makeFakeRuntime(opts: {
  onInboundRun?: (params: any) => Promise<any>;
  dispatchReply?: (params: any) => any;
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

function makeMsgAndCtx() {
  const messageId = `msg-${Math.random().toString(36).slice(2, 10)}`;
  const msg = {
    kind: 'c2c',
    messageId,
    content: 'hello',
    senderId: 'USER_123',
    senderName: 'Tester',
    attachments: [],
    replyTarget: { scope: 'c2c', targetId: 'USER_123' },
    timestamp: Date.now(),
  } as any;
  const ctx = { state: {}, message: { content: 'hello' }, signal: undefined } as any;
  return { msg, ctx, messageId };
}

/**
 * 账号配置的 streaming 形态对齐真实配置：
 *   { mode: 'partial', sendMode: 'stream' }  打字机（QQ 流式 API）
 *   { mode: 'partial', sendMode: 'static' }  思考链+最终回复走普通文本
 *   { mode: 'off' }                          只发最终回复（无流式 controller）
 */
function makeAccount(streaming: false | { mode: 'partial'; sendMode: 'stream' | 'static' } | { mode: 'off' }): any {
  return {
    accountId: 'test-account',
    appId: 'x',
    config: {
      deliverDebounce: { enabled: false },
      streaming,
    },
  };
}

interface FakeGatewayOpts {
  streamMode?: boolean;
}

function installFakeGateway(opts: FakeGatewayOpts = {}) {
  const sentTexts: Array<{ target: any; text: string; opts: any }> = [];
  const streamUpdates: string[] = [];
  const streamCompletes = { count: 0 };
  const gw = {
    sendText: async (target: any, text: string, sendOpts: any) => {
      sentTexts.push({ target, text, opts: sendOpts });
      return { id: `out-${sentTexts.length}` };
    },
    sendMedia: async () => ({ id: 'media-out' }),
    ...(opts.streamMode
      ? {
          openStream: () => ({
            update: async (text: string) => {
              streamUpdates.push(text);
            },
            complete: async () => {
              streamCompletes.count++;
              return { id: 'stream-done', timestamp: Date.now() };
            },
          }),
        }
      : {}),
  } as any;
  registerGateway('test-account', gw);
  return { sentTexts, streamUpdates, streamCompletes };
}

/** 跑一次 dispatch，fake dispatchReply 内模拟「流式首分片已送达 + 框架投递 payload」 */
async function runDispatchWithPayloads(opts: {
  account: any;
  payloads: Array<{ payload: any; info?: any }>;
  firstPartial?: string;
  flushFirstChunk?: boolean;
}) {
  let captured: CapturedDispatch | undefined;
  const runtime = makeFakeRuntime({
    onInboundRun: async (params) => {
      const plan = params.adapter.resolveTurn({}, 'provider_message_sending', {});
      await plan.runDispatch();
      return { dispatched: true };
    },
    dispatchReply: async (params2: any) => {
      captured = params2;
      // 流式启动：模型吐出首段（static 模式仅累积，stream 模式开流会话）
      if (opts.firstPartial !== undefined) {
        await params2.replyOptions?.onPartialReply?.({ text: opts.firstPartial });
        // static 模式：工具开始前 flush —— 模拟首分片实际送达用户
        if (opts.flushFirstChunk) {
          await params2.replyOptions?.onToolStart?.();
        }
      }
      // 框架投递 payload（按序）
      for (const { payload, info } of opts.payloads) {
        await params2.delivery?.deliver?.(payload, info);
      }
      return { queuedFinal: true, counts: { final: 1 } };
    },
  });
  const { msg, ctx } = makeMsgAndCtx();
  await dispatchToOpenClaw(ctx, msg, opts.account, runtime, undefined, { legacyProgress: true });
  return { captured };
}

// ── 测试 ──

group('issue #8: 流式已启动后 agent run 失败通知不被吞');

await test('static 模式：首分片已送达，isError final payload 必须静态发出', async () => {
  _resetAdaptersCache();
  const { sentTexts } = installFakeGateway();
  const errorText = '⚠️ Agent run failed (model: minimax/MiniMax-M3).';

  await runDispatchWithPayloads({
    account: makeAccount({ mode: 'partial', sendMode: 'static' }),
    firstPartial: '这是已送达用户的首段回答（1062 字符）。',
    flushFirstChunk: true,
    payloads: [{ payload: { text: errorText, isError: true }, info: { kind: 'final' } }],
  });

  assert.ok(
    sentTexts.some((s) => s.text === errorText),
    `失败通知必须经 sendText 发出，实际发送: ${JSON.stringify(sentTexts.map((s) => s.text))}`,
  );
  assert.equal(sentTexts.length, 2, '应恰好两条：首分片（static flush）+ 失败通知');
});

await test('static 模式：非 error final payload 的流式去重早退保持不变', async () => {
  _resetAdaptersCache();
  const { sentTexts } = installFakeGateway();
  const firstChunk = '这是已送达用户的首段回答。';
  // fixture 修正（issue #44 修复后）：本用例要守的是「非 error final 仍走流式去重
  // 早退」，final 文本必须是**已流出内容**才能真正走到去重分支。原 fixture 用的是
  // 一段与流式内容毫不相干的文本（注释却写「与流式内容一致」），实际断言的其实是
  // 「final 与流内无关时不得发送」——那正是 issue #44 认定的静默丢失行为。现按用例
  // 本意改为已流出段落的精确复现（末段还有 footer 增量时由 absorb 并入缓冲）。
  const finalText = firstChunk;

  await runDispatchWithPayloads({
    account: makeAccount({ mode: 'partial', sendMode: 'static' }),
    firstPartial: firstChunk,
    flushFirstChunk: true,
    payloads: [{ payload: { text: finalText }, info: { kind: 'final' } }],
  });

  assert.equal(
    sentTexts.length,
    1,
    `final 与已流出内容一致时应只有一条消息（去重早退），实际: ${JSON.stringify(sentTexts.map((s) => s.text))}`,
  );
  assert.equal(
    sentTexts[0]?.text,
    firstChunk,
    '唯一一条应是工具开始时 flush 的首段',
  );
});

await test('stream 模式：打字机流收尾后，isError final payload 静态发出', async () => {
  _resetAdaptersCache();
  const { sentTexts, streamUpdates, streamCompletes } = installFakeGateway({ streamMode: true });
  const errorText = '⚠️ Something went wrong while processing your request. Please try again, or use /new to start a fresh session.';

  await runDispatchWithPayloads({
    account: makeAccount({ mode: 'partial', sendMode: 'stream' }),
    firstPartial: '打字机流中的首段文本',
    payloads: [{ payload: { text: errorText, isError: true }, info: { kind: 'final' } }],
  });

  assert.ok(streamUpdates.length > 0, '打字机流应有分片下发');
  assert.ok(streamCompletes.count >= 1, '流会话应已收尾（deliver 时 finalize）');
  assert.ok(
    sentTexts.some((s) => s.text === errorText),
    `失败通知必须经 sendText 发出，实际发送: ${JSON.stringify(sentTexts.map((s) => s.text))}`,
  );
});

group('回归守卫：流式未启用时失败通知原本就走默认路径');

await test('mode:off（只发最终回复）：isError payload 正常发出', async () => {
  _resetAdaptersCache();
  const { sentTexts } = installFakeGateway();
  const errorText = '⚠️ Agent run failed (model: minimax/MiniMax-M3).';

  await runDispatchWithPayloads({
    account: makeAccount({ mode: 'off' }),
    payloads: [{ payload: { text: errorText, isError: true }, info: { kind: 'final' } }],
  });

  assert.ok(
    sentTexts.some((s) => s.text === errorText),
    'mode:off 无流式 controller，失败通知走默认路径，不应受本次修复影响',
  );
});

await test('无流式配置（streaming:false）：isError payload 正常发出', async () => {
  _resetAdaptersCache();
  const { sentTexts } = installFakeGateway();
  const errorText = '⚠️ Agent run failed (model: minimax/MiniMax-M3).';

  await runDispatchWithPayloads({
    account: makeAccount(false),
    payloads: [{ payload: { text: errorText, isError: true }, info: { kind: 'final' } }],
  });

  assert.ok(
    sentTexts.some((s) => s.text === errorText),
    '非流式路径的失败通知发送行为不应受本次修复影响',
  );
});

// ── 汇总 ──

console.log(`\n${'='.repeat(50)}`);
if (failed > 0) {
  console.log(`✗ ${failed} failed, ${passed} passed`);
  process.exit(1);
} else {
  console.log(`✓ All ${passed} tests passed`);
}
