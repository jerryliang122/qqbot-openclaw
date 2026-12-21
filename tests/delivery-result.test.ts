/**
 * deliver 投递结果回传测试（v1.2，issue #195）
 *
 * 背景：钉版框架把 deliver 的「非对象返回值」一律记为 delivered——即使底层发送
 * 全部失败，框架侧也记成已投递。v1 让 deliverHandler 按「本次调用内实际发生的
 * 事」回传结算对象；v1.2 补 receipt / content / suppression（issue #195）：
 * 平台 id 进 receipt.parts、终态观察用真实 content、「有意不发」回传 suppression
 * （框架记 intentional suppression 而非 adapter_returned_no_identity）。
 *
 * 规则表（resolveDeliveryResult，按序判定）：
 *   1. 有观测到的同步发送成功 ⇒ { messageIds, receipt, content?, visibleReplySent: true }
 *      （receipt 聚合全部成功子发送——ask_user 问题卡经 recordCard 登记、kind
 *      归 card；content 取最后一条成功正文（辅助提示不冒充正文）；媒体发送经
 *      onSendResult 钩子观测；防抖窗口首条文本在 deliver 返回前已实际发出，
 *      其结果同样在此列）
 *   2. 同文本去重跳过（dedupSkipped）⇒ undefined（内容已可见，维持 delivered；
 *      判 suppression 会让框架账本把该 final 结算成 missing）
 *   3. 只有并入防抖窗口的后续文本（enqueued 且无任何观测结果）⇒ undefined
 *      （真发送在窗口到期，此刻结果未知）
 *   4. 存在不可观测的委托发送（流式控制器承接 / sendFinalTailRemainder）⇒ undefined
 *   5. 无并入、观测到的同步发送全部失败且无委托 ⇒ { visibleReplySent: false }
 *      （发送失败 ≠ 有意不发，不带 suppression）
 *   6. 无任何发送 ⇒ { visibleReplySent: false, suppression: { reason:
 *      'no_visible_result' } }（空 payload / turn 取消 / tool 纯文本摘要跳过）
 *   deliver 抛错 ⇒ undefined（结算时刻结果不明）
 *
 * 流式控制器 / sendFinalTailRemainder 的调用点置位 unobserved：hasStarted 块
 * 入口统一置位；块外另有 ask_user 单题 / 多题的前置 flush·closeSegment 两处。
 *
 * 另含 outbound-adapter 三个发送入口的 receipt 契约用例（issue #195）。
 *
 * 运行方式: npx tsx tests/delivery-result.test.ts
 */
import { PlatformMessageNotDispatchedError } from 'openclaw/plugin-sdk/error-runtime';
import { isChannelPartialDeliveryError } from 'openclaw/plugin-sdk/channel-inbound';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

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

// ── 测试基础设施（对齐 dispatch-lifecycle.test.ts 的 mock 手法）──

interface CapturedDispatch {
  replyOptions?: any;
  delivery?: { deliver?: (payload: any, info?: any) => Promise<unknown> };
}

function makeFakeRuntime(opts: {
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

          // 对齐 dispatch-lifecycle.test.ts：入站 run 驱动 resolveTurn → runDispatch
          const plan = params.adapter.resolveTurn({}, 'provider_message_sending', {});
          await plan.runDispatch();
          return { dispatched: true };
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

interface AccountOpts {
  debounce?: { enabled: boolean; windowMs?: number; maxWaitMs?: number };
}

function makeAccount(opts: AccountOpts = {}): any {
  return {
    accountId: 'test-account',
    appId: 'x',
    config: {
      deliverDebounce: opts.debounce ?? { enabled: false },
      streaming: false,
    },
  };
}

/** 注册 fake gateway：文本 / 媒体 / 语音 / 文件分别记账，可独立指定文本或媒体失败 */
function installFakeGateway(opts: { failTexts?: boolean; failMedia?: boolean; failTextsMatching?: (text: string) => boolean } = {}) {
  const sentTexts: Array<{ text: string; opts: any }> = [];
  const sentMedia: string[] = [];
  const sentVoices: string[] = [];
  const sentFiles: string[] = [];
  const gw = {
    sendText: async (target: any, text: string, sendOpts: any) => {
      sentTexts.push({ text, opts: sendOpts });
      if (opts.failTexts || opts.failTextsMatching?.(text)) throw new Error('QQ API unavailable');
      return { id: `txt-${sentTexts.length}` };
    },
    sendMedia: async (target: any, source: string) => {
      sentMedia.push(source);
      if (opts.failMedia) throw new Error('media upload failed');
      return { id: `media-${sentMedia.length}` };
    },
    sendVoice: async (target: any, source: any) => {
      sentVoices.push(typeof source === 'string' ? source : JSON.stringify(source));
      if (opts.failMedia) throw new Error('voice upload failed');
      return { id: `voice-${sentVoices.length}` };
    },
    sendFile: async (target: any, source: string) => {
      sentFiles.push(source);
      if (opts.failMedia) throw new Error('file upload failed');
      return { id: `file-${sentFiles.length}` };
    },
  } as any;
  registerGateway('test-account', gw);
  return { sentTexts, sentMedia, sentVoices, sentFiles };
}

interface RunOpts {
  account: any;
  gateway?: ReturnType<typeof installFakeGateway>;
  runtimeExtras?: (runtime: any) => void;
  /** dispatchReply mock 内执行一次 deliver 并捕获返回值 */
  payload: any;
  info?: { kind: string };
}

/**
 * 跑一次 dispatch；返回 deliver 的回传值（= deliverHandler 的返回值）与抛出的错误。
 *
 * ⚠️ mock 里对 deliver **显式 catch**，对齐框架的真实行为：openclaw 的
 * reply dispatcher 在**每次 deliver 调用**外层都有 catch
 * （`dist/reply-dispatcher-*.mjs` 的 `deliverOnce`），失败只结算本次 payload，
 * 不中断后续 payload。插件的 deliver 自 issue #194 起会把失败**抛给框架**
 * （错误类型决定 core 记「可重试的未派发」/「终态拒绝」/「结果不明」/
 * 「部分投递」），mock 不 catch 就测不到框架侧的处置。
 */
async function runDeliver(opts: RunOpts): Promise<{
  result: unknown;
  error: unknown;
  captured: CapturedDispatch | undefined;
}> {
  _resetAdaptersCache();
  let captured: CapturedDispatch | undefined;
  let result: unknown;
  let error: unknown;
  const runtime = makeFakeRuntime({
    dispatchReply: async (params2: any) => {
      captured = params2;
      try {
        result = await params2.delivery?.deliver?.(opts.payload, opts.info ?? { kind: 'final' });
      } catch (err) {
        error = err;
      }
      return { queuedFinal: true, counts: { final: 1 } };
    },
  });
  opts.runtimeExtras?.(runtime);
  const { msg, ctx } = makeMsgAndCtx();
  await dispatchToOpenClaw(ctx, msg, opts.account, runtime);
  return { result, error, captured };
}

// ── 规则 1：同步发送成功 ──

group('规则 1: 有同步发送成功 → { messageIds, receipt, content?, visibleReplySent: true }');

await test('纯文本同步发送成功 → 回传平台消息 ID + receipt（issue #195）', async () => {
  const { sentTexts } = installFakeGateway();
  const { result } = await runDeliver({
    account: makeAccount(),
    payload: { text: 'final answer' },
  });

  assert.ok(result && typeof result === 'object');
  const r = result as any;
  assert.deepEqual(r.messageIds, ['txt-1']);
  assert.equal(r.visibleReplySent, true);
  assert.equal(r.content, 'final answer', 'content = 实际发出的可见文本');
  assert.ok(r.receipt, 'receipt 必须在场（平台 id 进 receipt.parts）');
  assert.deepEqual(r.receipt.platformMessageIds, ['txt-1'], '平台 id 透传进 receipt');
  assert.equal(r.receipt.primaryPlatformMessageId, 'txt-1');
  assert.equal(r.receipt.parts?.length, 1);
  assert.equal(r.receipt.parts?.[0]?.platformMessageId, 'txt-1');
  assert.equal(sentTexts.length, 1, '应恰好一条文本出站');
});

await test('返回对象字段白名单：messageIds / receipt / content / visibleReplySent / suppression', async () => {
  installFakeGateway();
  const { result } = await runDeliver({
    account: makeAccount(),
    payload: { text: 'hello' },
  });

  assert.ok(result && typeof result === 'object', '应是对象（非对象会被框架一律记 delivered）');
  const keys = Object.keys(result as object).sort();
  assert.ok(
    keys.every((k) => ['content', 'messageIds', 'receipt', 'suppression', 'visibleReplySent'].includes(k)),
    `只允许 ChannelDeliveryResult 子集字段（无 messageId——它不属于 ChannelDeliveryResult），实际: ${keys.join(',')}`,
  );
  assert.ok((result as any).suppression === undefined, '发送成功不得带 suppression');
});

// ── 规则 2：无入队、同步发送全部失败 ──

group('规则 5: 无入队、同步发送全部失败 → { visibleReplySent: false }');

await test('底层 sendText 失败 → 抛给框架（结果不明 ⇒ 原样抛，不标 not_dispatched）', async () => {
  const { sentTexts } = installFakeGateway({ failTexts: true });
  const { result, error } = await runDeliver({
    account: makeAccount(),
    payload: { text: 'will fail' },
  });

  assert.equal(result, undefined, '失败走抛错通道，不再用返回值表达');
  assert.ok(error instanceof Error, '失败必须以错误形式交给框架');
  assert.ok(
    !(error instanceof PlatformMessageNotDispatchedError),
    '普通网络类错误是「结果不明」：不能标 not_dispatched（否则 core 会重试，' +
      '用户可能收到两条一样的消息）',
  );
  assert.ok(sentTexts.length >= 1, '出站尝试确实发生过');
});

// ── 规则 1/2/4：防抖窗口（首条文本在 deliver 返回前已实际发出，如实回传）──

group('防抖窗口: 首条文本如实回传；并入窗口的后续文本结果未知');

await test('防抖开启、首条文本发送成功 → { messageIds, receipt, content, visibleReplySent: true }', async () => {
  const { sentTexts } = installFakeGateway();
  const { result } = await runDeliver({
    account: makeAccount({ debounce: { enabled: true, windowMs: 50, maxWaitMs: 200 } }),
    payload: { text: 'debounced text' },
  });

  assert.ok(sentTexts.some((s) => s.text === 'debounced text'), '文本经窗口 flush 实际发出（enqueue 在 flush 后才 resolve）');
  const r = result as any;
  assert.deepEqual(r.messageIds, ['txt-1'], 'deliver 返回时发送已发生 ⇒ 如实回传（不再是「入队 ⇒ 未知」）');
  assert.equal(r.visibleReplySent, true);
  assert.equal(r.content, 'debounced text', '防抖首条文本也计入 content');
  assert.deepEqual(r.receipt.platformMessageIds, ['txt-1']);
});

await test('防抖开启、首条文本发送失败 → 抛给框架（不再回传 false）', async () => {
  const { sentTexts } = installFakeGateway({ failTexts: true });
  const { result, error } = await runDeliver({
    account: makeAccount({ debounce: { enabled: true, windowMs: 50, maxWaitMs: 200 } }),
    payload: { text: 'debounced fail' },
  });

  assert.ok(sentTexts.some((s) => s.text === 'debounced fail'), 'flush 尝试过（失败）；第二条是 dispatch 末尾失败兜底消息的额外尝试，不属于本次 deliver 调用');
  assert.equal(result, undefined, '失败走抛错通道');
  assert.ok(error instanceof Error, 'flush 真实发生且失败 ⇒ 错误交给框架判定');
});

await test('并入防抖窗口的后续文本 → enqueue resolve undefined（单元级，串行 deliver 构造不了并发入队）', async () => {
  // 说明：框架 sendChain 保证 deliver 严格串行（debounce.ts 头注释），经
  // deliverReply 的 enqueue 永远等前一次 flush 完成后才发生 ⇒ deliverHandler
  // 级构造不了「并入 existing」分支；这里直调 DeliverDebouncer 覆盖该分支的
  // 返回契约（并发 enqueue 两条，第二条并入窗口）
  const { DeliverDebouncer } = await import('../src/outbound/debounce.ts');
  const flushResults: Array<string | undefined> = [];
  const debouncer = new DeliverDebouncer(
    { enabled: true, windowMs: 30, maxWaitMs: 500 },
    async (_targetId, mergedText) => {
      flushResults.push(mergedText);
      return { messageId: `merged-${flushResults.length}` };
    },
  );
  const first = debouncer.enqueue('target-a', 'first');
  const second = debouncer.enqueue('target-a', 'second');

  assert.equal(await second, undefined, '并入窗口（只重排定时器）⇒ 结果未知');
  const firstResult = await first;
  assert.deepEqual(firstResult, { messageId: 'merged-1' }, '首条文本在 flush 后拿到结果');
  assert.equal(flushResults.length, 1);
  assert.ok(flushResults[0]!.includes('first') && flushResults[0]!.includes('second'), '两条文本合并为一条发出');
});

// ── 规则 5：无任何发送 → 有意不发（intentional suppression）──

group('规则 6: 无任何发送 → { visibleReplySent: false, suppression: no_visible_result }（issue #195）');

await test('空 payload（无文本无媒体）→ suppression no_visible_result', async () => {
  const { sentTexts } = installFakeGateway();
  const { result } = await runDeliver({
    account: makeAccount(),
    payload: {},
  });

  assert.deepEqual(
    result,
    { visibleReplySent: false, suppression: { reason: 'no_visible_result' } },
    '空 payload 是有意不发 ⇒ suppression（框架记 intentional suppression 而非 no_identity）',
  );
  assert.equal(sentTexts.length, 0, '不应有任何出站');
});

await test('同文本去重跳过（第二次 deliver）→ undefined（内容已可见，不判有意不发）', async () => {
  const { sentTexts } = installFakeGateway();
  _resetAdaptersCache();
  const results: unknown[] = [];
  const runtime = makeFakeRuntime({
    dispatchReply: async (params2: any) => {
      const deliver = params2.delivery?.deliver;
      results.push(await deliver?.({ text: 'same text' }, { kind: 'final' }));
      results.push(await deliver?.({ text: 'same text' }, { kind: 'final' }));
      return { queuedFinal: true, counts: { final: 2 } };
    },
  });
  const { msg, ctx } = makeMsgAndCtx();
  await dispatchToOpenClaw(ctx, msg, makeAccount(), runtime);

  const first = results[0] as any;
  assert.deepEqual(first.messageIds, ['txt-1'], '首次发送成功');
  assert.equal(first.visibleReplySent, true);
  assert.equal(
    results[1],
    undefined,
    '去重跳过的内容已在此前调用中可见 ⇒ 维持 delivered 记法（issue #205 审查 major：判 suppression 会把框架账本的 final 结算成 missing）',
  );
  assert.equal(sentTexts.length, 1, '文本只发一次');
});

// ── 媒体路径：onSendResult 钩子使模块级 sendMedia 可观测 ──

group('媒体路径: 经 onSendResult 钩子观测，假「不可见」消除');

await test('媒体成功 + 附带文本发送失败 → 抛 partial-delivery error（保留媒体 id）', async () => {
  const { sentTexts, sentFiles } = installFakeGateway({ failTexts: true });
  const dataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const { result, error } = await runDeliver({
    account: makeAccount(),
    payload: { text: 'caption', mediaUrl: dataUrl },
  });

  assert.equal(sentFiles.length, 1, '媒体确实发出（经 deliverReply 的 sendMediaUrls；data URL 无显式 mediaKind ⇒ file 路由）');
  assert.ok(sentTexts.some((s) => s.text === 'caption'), '附带文本确实尝试过（失败）');
  assert.equal(result, undefined, '失败走抛错通道');
  assert.ok(
    isChannelPartialDeliveryError(error),
    '媒体已落地、caption 失败 ⇒ 部分投递错误（issue #194），core 据此记 partial_failed',
  );
  const partial = error as any;
  assert.deepEqual(
    partial.deliveryResult.receipt.platformMessageIds,
    ['file-1'],
    '已接受的媒体 id 必须留在证据里（否则 core 只知道「失败」，用户却已看到媒体）',
  );
});

await test('媒体 + 文本同步发送全部成功 → messageIds 按发送顺序含媒体与文本 ID', async () => {
  const { sentFiles, sentTexts } = installFakeGateway();
  const dataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const { result } = await runDeliver({
    account: makeAccount(),
    payload: { text: 'caption', mediaUrl: dataUrl },
  });

  assert.equal(sentFiles.length, 1);
  assert.equal(sentTexts.length, 1);
  const r = result as any;
  assert.deepEqual(r.messageIds, ['file-1', 'txt-1'], 'messageIds 按发送顺序含媒体与文本 ID');
  assert.equal(r.visibleReplySent, true);
  assert.equal(r.content, 'caption');
  assert.deepEqual(r.receipt.platformMessageIds, ['file-1', 'txt-1'], 'receipt 聚合全部成功子发送');
});

await test('媒体全部失败 + 失败提示发送成功 → 抛失败错误（正文已送达，但媒体投递失败）', async () => {
  const { sentTexts, sentFiles } = installFakeGateway({ failMedia: true });
  const dataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const { result, error } = await runDeliver({
    account: makeAccount(),
    payload: { text: 'caption', mediaUrl: dataUrl },
  });

  assert.equal(sentFiles.length, 1, '媒体尝试过（失败）');
  assert.ok(sentTexts.some((s) => s.text === 'caption'), '附带文本发出（媒体失败不拦截 caption）');
  assert.ok(sentTexts.some((s) => s.text.includes('媒体发送失败')), '失败提示确实发出');
  assert.equal(result, undefined, '媒体投递失败 ⇒ 抛给框架判定，不回传「已可见」');
  assert.ok(error instanceof Error, '媒体投递失败必须以错误形式交给框架');
});

await test('媒体全部失败 + 失败提示也失败 → 抛失败错误（用户确实什么都没看到）', async () => {
  const { sentTexts, sentFiles } = installFakeGateway({ failMedia: true, failTexts: true });
  const dataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const { result, error } = await runDeliver({
    account: makeAccount(),
    payload: { text: 'caption', mediaUrl: dataUrl },
  });

  assert.equal(sentFiles.length, 1);
  assert.ok(
    sentTexts.some((s) => s.text === 'caption') && sentTexts.some((s) => s.text.includes('媒体发送失败')),
    'caption 与失败提示都尝试过（均失败）；dispatch 末尾另有失败兜底消息的额外尝试，不属于本次 deliver 调用',
  );
  assert.equal(result, undefined, '失败走抛错通道');
  assert.ok(error instanceof Error, '全部失败必须以错误形式交给框架');
});

await test('流式控制器承接的调用 + 观测到的媒体失败 → undefined（不得假报不可见）', async () => {
  // static 流式：首分片已在流内承接（缓冲），本次 deliver 的 final 被 absorb 承接、
  // 其媒体转发失败且失败提示也失败——观测到的发送全部失败，但调用委托给了
  // 流式控制器（缓冲文本的送达情况此刻未知）⇒ 不得回传 { visibleReplySent: false }
  const { sentTexts, sentFiles } = installFakeGateway({ failMedia: true, failTexts: true });
  _resetAdaptersCache();
  let result: unknown;
  const runtime = makeFakeRuntime({
    dispatchReply: async (params2: any) => {
      // 流式启动：partial 进入 static 缓冲（controller.hasStarted ⇒ true）
      await params2.replyOptions?.onPartialReply?.({ text: '已流出内容' });
      result = await params2.delivery?.deliver?.(
        { text: '已流出内容', mediaUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==' },
        { kind: 'final' },
      );
      return { queuedFinal: true, counts: { final: 1 } };
    },
  });
  const { msg, ctx } = makeMsgAndCtx();
  const account: any = makeAccount();
  account.config.streaming = { mode: 'partial', sendMode: 'static' };
  await dispatchToOpenClaw(ctx, msg, account, runtime, undefined, { legacyProgress: true });

  assert.ok(sentFiles.length >= 1, 'final 携带的媒体经 forwardMediaUrls 尝试过（失败）');
  assert.equal(result, undefined, '委托发送不可观测 ⇒ undefined（修复前会假报 { visibleReplySent: false }）');
});

await test('语音意图经 ctx.sendMedia 成功 → 回传平台 messageId + visibleReplySent: true', async () => {
  // 基线怪癖（与本任务无关的既有行为）：deliverCtx.sendMedia 不透传 opts.mediaKind，
  // SILK base64 被 resolveOutboundMediaKind 推断为 file ⇒ 走 gw.sendFile（非 voice 气泡）。
  // 本用例守的是「经 ctx.sendMedia 的发送，其结果可以回传」——平台 ID 出现在 messageIds。
  const { sentTexts, sentVoices, sentFiles } = installFakeGateway();
  // isTtsPathSafe 走 realpathSync：TTS 产物必须是真实存在的文件，且路径在白名单
  // （os.tmpdir()）内。用仓库约定的 mkdtemp 临时目录，不依赖任何机器的本机布局。
  const ttsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-delivery-tts-'));
  const ttsAudioPath = path.join(ttsDir, 'tts-out.silk');
  fs.writeFileSync(ttsAudioPath, 'fake-silk-bytes');
  const tts = {
    textToSpeech: async () => ({ audioPath: ttsAudioPath }),
    audioFileToSilkBase64: async () => 'UklGRsilkBASE64payload',
  };
  try {
    const { result } = await runDeliver({
      account: makeAccount(),
      runtimeExtras: (runtime) => {
        runtime.tts = tts;
      },
      payload: { text: '读给我听', audioAsVoice: true },
    });

    assert.equal(sentFiles.length, 1, 'SILK base64 经 ctx.sendMedia → file 路由发出（mediaKind 丢弃是既有行为）');
    assert.equal(sentVoices.length, 0, '非 voice 路由（deliverCtx.sendMedia 丢 mediaKind，与本任务无关）');
    assert.equal(sentTexts.length, 0, '语音意图处理成功后不再重复发文本');
    const r = result as any;
    assert.deepEqual(r.messageIds, ['file-1'], 'ctx.sendMedia 的发送 ID 可以回传');
    assert.equal(r.visibleReplySent, true);
    assert.deepEqual(r.receipt.platformMessageIds, ['file-1']);
  } finally {
    fs.rmSync(ttsDir, { recursive: true, force: true });
  }
});

// ── 失败语义不变 ──

group('失败语义不变');

await test('deliver 失败抛给框架（错误类型决定 core 记什么）；不中断后续 payload', async () => {
  installFakeGateway({ failTexts: true });
  _resetAdaptersCache();
  let deliverResult: unknown;
  let deliverError: unknown;
  const runtime = makeFakeRuntime({
    dispatchReply: async (params2: any) => {
      const deliver = params2.delivery?.deliver;
      try {
        deliverResult = await deliver?.({ text: 'boom payload' }, { kind: 'final' });
      } catch (err) {
        deliverError = err;
      }
      return { queuedFinal: true, counts: { final: 1 } };
    },
  });
  const { msg, ctx } = makeMsgAndCtx();
  await dispatchToOpenClaw(ctx, msg, makeAccount(), runtime);

  assert.equal(deliverResult, undefined, '失败不再用返回值表达');
  assert.ok(deliverError instanceof Error, '失败必须抛给框架（issue #194）');
});

// ── outbound-adapter 三个发送入口的 receipt 契约（issue #195）──

group('outbound-adapter: sendText / sendMedia / sendPayload 返回 receipt（平台 id 透传）');

await test('sendText → receipt.parts 携带平台 id（issue #195 验收）', async () => {
  const { createQQBotChannelOutbound } = await import('../src/outbound-adapter.ts');
  const outbound = createQQBotChannelOutbound({
    sendText: async () => ({ messageId: 'plat-text-1' }),
  }) as any;
  const result = await outbound.sendText({ to: 'qqbot:c2c:U1', text: 'hi', cfg: {} });

  assert.equal(result.channel, 'qqbot');
  assert.equal(result.messageId, 'plat-text-1');
  assert.deepEqual(result.messageIds, ['plat-text-1']);
  assert.ok(result.receipt, 'receipt 必填（契约）');
  assert.deepEqual(result.receipt.platformMessageIds, ['plat-text-1']);
  assert.equal(result.receipt.primaryPlatformMessageId, 'plat-text-1');
  assert.equal(result.receipt.parts[0].kind, 'text');
  assert.equal(result.receipt.sentAt > 0, true, 'sentAt 必填');
});

await test('sendMedia → receipt kind=media', async () => {
  const { createQQBotChannelOutbound } = await import('../src/outbound-adapter.ts');
  const outbound = createQQBotChannelOutbound({
    sendMedia: async () => ({ messageId: 'plat-media-1' }),
  }) as any;
  const result = await outbound.sendMedia({ to: 'qqbot:c2c:U1', mediaUrl: 'https://example.com/a.png', cfg: {} });

  assert.equal(result.messageId, 'plat-media-1');
  assert.equal(result.receipt.parts[0].kind, 'media');
  assert.deepEqual(result.receipt.platformMessageIds, ['plat-media-1']);
});

await test('sendPayload（带 keyboard）→ receipt kind=card', async () => {
  const { createQQBotChannelOutbound } = await import('../src/outbound-adapter.ts');
  const outbound = createQQBotChannelOutbound({
    sendText: async () => ({ messageId: 'plat-card-1' }),
  }) as any;
  const result = await outbound.sendPayload({
    to: 'qqbot:c2c:U1',
    cfg: {},
    payload: {
      text: '审批',
      channelData: { qqbot: { keyboard: { content: { rows: [{ buttons: [] }] } } } },
    },
  });

  assert.equal(result.messageId, 'plat-card-1');
  assert.equal(result.receipt.parts[0].kind, 'card');
  assert.deepEqual(result.receipt.platformMessageIds, ['plat-card-1']);
});

await test('平台无 id 的接受发送 → receipt.sourceResults 留证（不再只靠空串 messageId）', async () => {
  const { createQQBotChannelOutbound } = await import('../src/outbound-adapter.ts');
  const outbound = createQQBotChannelOutbound({
    sendText: async () => ({}),
  }) as any;
  const result = await outbound.sendText({ to: 'qqbot:c2c:U1', text: 'hi', cfg: {} });

  assert.equal(result.messageId, '', 'legacy OutboundDeliveryResult 契约要求 messageId: string（空串兜底）');
  assert.equal(result.messageIds, undefined);
  assert.ok(result.receipt, 'receipt 必填');
  assert.deepEqual(result.receipt.platformMessageIds, [], '无平台 id ⇒ parts 为空');
  assert.ok(
    Array.isArray(result.receipt.sourceResults) && result.receipt.sourceResults.length === 1,
    'sourceResults 保留「平台已接受」的物理发送证据',
  );
  assert.equal((result.receipt.sourceResults as any[])[0].channel, 'qqbot');
  assert.equal((result.receipt.sourceResults as any[])[0].outcome, undefined, '接受发送不得标 not_sent');
});

// ── ask_user 卡片 / tool 文本 / content 排除（issue #205 审查修复）──

group('ask_user 问题卡：直发成功 ⇒ 规则 1（修复前被判 suppression 打断 ask_user）');

const ASK_ID = `ask_${'ab'.repeat(16)}`;

await test('单题卡直发成功 → { messageIds, receipt(kind=card), visibleReplySent: true }（blocker 修复）', async () => {
  installFakeGateway();
  const { result } = await runDeliver({
    account: makeAccount(),
    payload: {
      text: '请选择一个选项：',
      channelData: { askUser: { questionId: ASK_ID, optionValues: ['选项一', '选项二'] } },
    },
  });

  const r = result as any;
  assert.equal(r.visibleReplySent, true, '问题卡已成功发出 ⇒ 规则 1（修复前规则 6 误判 suppression ⇒ 框架结算 delivered-not-visible ⇒ ask_user prompt delivery failed）');
  assert.equal(r.suppression, undefined, '已发出的卡绝不是有意不发');
  assert.deepEqual(r.messageIds, ['txt-1']);
  assert.equal(r.receipt.parts[0].kind, 'card', '问题卡 receipt kind 归 card');
  assert.equal(r.content, undefined, '卡走 recordCard 登记，不占正文 content');
});

await test('多题 sequential 首卡直发成功 → 规则 1（多题逐卡登记）', async () => {
  installFakeGateway();
  // 框架 formatAgentHarnessUserInputPrompt 多问题格式（docstring 契约）
  const multiText = [
    '请回答以下问题：',
    '',
    '1. 基本信息1092',
    '你的称呼是？',
    '1. 张三 - 描述',
    '2. 李四 - 描述',
    '',
    '2. 饮品偏好',
    '你想喝什么？',
    '1. 咖啡 - 描述',
    '2. 茶 - 描述',
    '',
    'Reply by number or question id...',
  ].join('\n');
  // 前置自证：fixture 必须能被 parseMultiQuestionPrompt 解析（否则走纯文本
  // 兜底，用例会静默测到另一条路径）
  const { parseMultiQuestionPrompt } = await import('../src/features/question-helpers.ts');
  const parsed = parseMultiQuestionPrompt(multiText);
  assert.ok(parsed && parsed.length === 2, `fixture 必须可解析为 2 题（实际 ${parsed?.length ?? 'null'}）`);

  const { result } = await runDeliver({
    account: makeAccount(),
    payload: {
      text: multiText,
      channelData: { askUser: { questionId: ASK_ID } }, // 无 optionValues ⇒ 非单问题
    },
  });

  const r = result as any;
  assert.equal(r.visibleReplySent, true, 'sequential 首卡已发出 ⇒ 规则 1');
  assert.equal(r.suppression, undefined);
  assert.deepEqual(r.messageIds, ['txt-1'], 'c2c sequential 只发第 1 题');
  assert.equal(r.receipt.parts[0].kind, 'card');
});

await test('tool 纯文本摘要（无媒体）→ suppression no_visible_result（有意不发：工具摘要不作消息投递）', async () => {
  const { sentTexts } = installFakeGateway();
  const { result } = await runDeliver({
    account: makeAccount(),
    payload: { text: '工具进度摘要' },
    info: { kind: 'tool' },
  });

  assert.deepEqual(
    result,
    { visibleReplySent: false, suppression: { reason: 'no_visible_result' } },
    'tool 文本按既有设计不作消息投递 ⇒ 有意不发（框架记 intentional suppression；重试无害——媒体经 deliveredMediaUrls 去重）',
  );
  assert.equal(sentTexts.length, 0, 'tool 文本确实未发送');
});

await test('tool 携带媒体 → 媒体经 forwardMediaUrls 观测 ⇒ 规则 1（不误判 suppression）', async () => {
  const { sentFiles } = installFakeGateway();
  const dataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const { result } = await runDeliver({
    account: makeAccount(),
    payload: { text: '工具进度', mediaUrl: dataUrl },
    info: { kind: 'tool' },
  });

  const r = result as any;
  assert.equal(sentFiles.length, 1, 'tool 媒体确实转发');
  assert.equal(r.visibleReplySent, true);
  assert.deepEqual(r.messageIds, ['file-1']);
});

await test('媒体失败 + caption 失败 + 失败提示成功 → 部分投递（提示已送达，不得让 core 重试重发提示）', async () => {
  const { sentTexts, sentFiles } = installFakeGateway({
    failMedia: true,
    failTextsMatching: (text) => text === 'caption', // caption 失败、失败提示成功
  });
  const dataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const { result, error } = await runDeliver({
    account: makeAccount(),
    payload: { text: 'caption', mediaUrl: dataUrl },
  });

  assert.ok(sentTexts.some((s) => s.text === 'caption') && sentTexts.some((s) => s.text.includes('媒体发送失败')), 'caption 与失败提示都尝试过');
  assert.equal(result, undefined, '媒体与正文都失败 ⇒ 抛给框架');
  assert.ok(error instanceof Error, '失败必须以错误形式交给框架');
  // PR #209 审查发现 3：失败提示是**用户已经看到的消息**，构成「部分可见」的
  // 证据。此前它不计入 accepted ⇒ throwDeliveryOutcome 判 accepted=0 ⇒ 抛
  // retryable not_dispatched ⇒ core 重投整条 payload ⇒ 「⚠️ 媒体发送失败」在
  // 退避重试中被反复发送。计入后走 partialError，core 记 partial_failed、不重试。
  assert.ok(
    isChannelPartialDeliveryError(error),
    '失败提示已送达 ⇒ 部分投递错误（core 据此记 partial_failed，不再重试）',
  );
  assert.ok(
    !(error instanceof PlatformMessageNotDispatchedError),
    '不得抛 retryable not_dispatched：提示已送达，重试只会把提示重复发给用户',
  );
  const partial = error as any;
  assert.deepEqual(
    partial.deliveryResult.receipt.platformMessageIds,
    ['txt-1'],
    '已送达提示的 id 必须留在证据里（媒体与 caption 均失败 ⇒ 证据里只有提示）',
  );
});

await test('tool + 媒体失败（提示成功）→ content undefined（forwardMediaUrls 回告也是辅助提示，审查复核 K）', async () => {
  const { sentTexts, sentFiles } = installFakeGateway({ failMedia: true });
  const dataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const { result } = await runDeliver({
    account: makeAccount(),
    payload: { text: '工具进度', mediaUrl: dataUrl },
    info: { kind: 'tool' },
  });

  assert.equal(sentFiles.length, 1, 'tool 媒体尝试过（失败）');
  assert.ok(sentTexts.some((s) => s.text.includes('媒体发送失败')), '失败提示确实发出');
  const r = result as any;
  assert.equal(r.visibleReplySent, true, '回告是用户看到的消息 ⇒ 规则 1');
  assert.equal(
    r.content,
    undefined,
    'forwardMediaUrls 的回告同样是辅助提示——不冒充正文（复核 K：tool / block / 流式早退三条路径共用此口径）',
  );
  assert.equal(r.receipt.parts[0].kind, 'text', '只剩辅助提示文本 ⇒ kind 归 text（复核 J2：不再误标 media）');
});

await test('sendPayload（#204+#205 合并语义）：keyboard + 媒体 → receipt 聚合媒体与正文、主 id 正文优先', async () => {
  const { createQQBotChannelOutbound } = await import('../src/outbound-adapter.ts');
  let mediaSeq = 0;
  const outbound = createQQBotChannelOutbound({
    sendText: async () => ({ messageId: 'body-1' }),
    sendMedia: async () => ({ messageId: `media-${++mediaSeq}` }),
  }) as any;
  const result = await outbound.sendPayload({
    to: 'qqbot:c2c:U1',
    cfg: {},
    payload: {
      text: '审批结果',
      mediaUrls: ['https://example.com/a.png', 'https://example.com/b.png'],
      channelData: { qqbot: { keyboard: { content: { rows: [{ buttons: [] }] } } } },
    },
  });

  // 主 id 正文优先（#204 口径），receipt 聚合全部成功子发送（媒体…→正文）
  assert.equal(result.messageId, 'body-1');
  assert.deepEqual(result.messageIds, ['media-1', 'media-2', 'body-1'], '按发送顺序聚合（正文在末）');
  assert.equal(result.receipt.parts.length, 3);
  assert.equal(result.receipt.parts[0].kind, 'card', '带 keyboard ⇒ 整包 kind 归 card');
  assert.equal(result.receipt.primaryPlatformMessageId, 'media-1', 'receipt 主 id 取首个子发送（媒体先行）');
});

await test('sendPayload（合并语义）：全部媒体失败 + 回告成功 + 正文成功 → 失败媒体不入 receipt、主 id 正文优先', async () => {
  const { createQQBotChannelOutbound } = await import('../src/outbound-adapter.ts');
  const outbound = createQQBotChannelOutbound({
    sendText: async () => ({ messageId: 'body-1' }),
    sendMedia: async () => ({ error: 'upload failed' }),
  }) as any;
  const result = await outbound.sendPayload({
    to: 'qqbot:c2c:U1',
    cfg: {},
    payload: {
      text: '正文',
      mediaUrls: ['https://example.com/x.png'],
      channelData: { qqbot: { keyboard: { content: { rows: [{ buttons: [] }] } } } },
    },
  });

  assert.equal(result.messageId, 'body-1', '媒体全败 ⇒ 主 id 回退正文');
  assert.deepEqual(result.messageIds, ['body-1'], '失败媒体与失败回告都不入 receipt（只收平台已接受的发送）');
  assert.equal(result.receipt.parts.length, 2, '回告（text）+ 正文（card 包）两条成功子发送');
  assert.equal(result.receipt.parts[0].kind, 'card');
});

// ── 汇总 ──

console.log(`\n=== 结果: ${passed} passed, ${failed} failed ===`);
if (failed > 0) {
  console.log(`失败用例: ${failedTests.join(' | ')}`);
  process.exit(1);
}
