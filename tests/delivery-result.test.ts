/**
 * deliver 投递结果回传（v1）测试
 *
 * 背景：钉版框架把 deliver 的「非对象返回值」一律记为 delivered——即使底层发送
 * 全部失败，框架侧也记成已投递。本次改动让 deliverHandler 按「本次调用内实际
 * 发生的事」回传结算对象（框架 ChannelDeliveryResult 的子集）。
 *
 * 规则表（resolveDeliveryResult，按序判定）：
 *   1. 有观测到的同步发送成功 ⇒ { messageIds, visibleReplySent: true }
 *      （媒体发送经 onSendResult 钩子观测；防抖窗口首条文本在 deliver 返回前
 *      已实际发出，其结果同样在此列）
 *   2. 只有并入防抖窗口的后续文本（enqueued 且无任何观测结果）⇒ undefined
 *      （真发送在窗口到期，此刻结果未知）
 *   3. 存在不可观测的委托发送（流式控制器承接 / sendFinalTailRemainder）⇒ undefined
 *   4. 无并入、观测到的同步发送全部失败且无委托 ⇒ { visibleReplySent: false }
 *   5. 无任何发送 / deliver 抛错 ⇒ undefined
 *
 * 流式控制器 / sendFinalTailRemainder 的调用点置位 unobserved：hasStarted 块
 * 入口统一置位；块外另有 ask_user 单题 / 多题的前置 flush·closeSegment 两处。
 *
 * 运行方式: npx tsx tests/delivery-result.test.ts
 */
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
  dispatcherOptions?: { deliver?: (payload: any, info?: any) => Promise<unknown> };
}

function makeFakeRuntime(opts: {
  dispatchReply?: (params: any) => any;
} = {}) {
  return {
    version: 'test',
    channel: {
      inbound: {
        run: async (params: any) => {
          // 对齐 dispatch-lifecycle.test.ts：入站 run 驱动 resolveTurn → runDispatch
          const plan = params.adapter.resolveTurn({}, 'provider_message_sending', {});
          await plan.runDispatch();
          return { dispatched: true };
        },
        buildContext: (params: any) => ({ ...params, __built: true }),
      },
      reply: {
        dispatchReplyWithBufferedBlockDispatcher: (params: any) => {
          if (!opts.dispatchReply) {
            throw new Error('test dispatchReply not configured');
          }
          return opts.dispatchReply(params);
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
function installFakeGateway(opts: { failTexts?: boolean; failMedia?: boolean } = {}) {
  const sentTexts: Array<{ text: string; opts: any }> = [];
  const sentMedia: string[] = [];
  const sentVoices: string[] = [];
  const sentFiles: string[] = [];
  const gw = {
    sendText: async (target: any, text: string, sendOpts: any) => {
      sentTexts.push({ text, opts: sendOpts });
      if (opts.failTexts) throw new Error('QQ API unavailable');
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

/** 跑一次 dispatch；返回 deliver 的回传值（= deliverHandler 的返回值） */
async function runDeliver(opts: RunOpts): Promise<{ result: unknown; captured: CapturedDispatch | undefined }> {
  _resetAdaptersCache();
  let captured: CapturedDispatch | undefined;
  let result: unknown;
  const runtime = makeFakeRuntime({
    dispatchReply: async (params2: any) => {
      captured = params2;
      result = await params2.dispatcherOptions?.deliver?.(opts.payload, opts.info ?? { kind: 'final' });
      return { queuedFinal: true, counts: { final: 1 } };
    },
  });
  opts.runtimeExtras?.(runtime);
  const { msg, ctx } = makeMsgAndCtx();
  await dispatchToOpenClaw(ctx, msg, opts.account, runtime);
  return { result, captured };
}

// ── 规则 1：同步发送成功 ──

group('规则 1: 有同步发送成功 → { messageIds, visibleReplySent: true }');

await test('纯文本同步发送成功 → 回传平台消息 ID', async () => {
  const { sentTexts } = installFakeGateway();
  const { result } = await runDeliver({
    account: makeAccount(),
    payload: { text: 'final answer' },
  });

  assert.deepEqual(result, { messageIds: ['txt-1'], visibleReplySent: true });
  assert.equal(sentTexts.length, 1, '应恰好一条文本出站');
});

await test('返回对象只含 messageIds / visibleReplySent 两个允许字段', async () => {
  installFakeGateway();
  const { result } = await runDeliver({
    account: makeAccount(),
    payload: { text: 'hello' },
  });

  assert.ok(result && typeof result === 'object', '应是对象（非对象会被框架一律记 delivered）');
  const keys = Object.keys(result as object).sort();
  assert.ok(
    keys.every((k) => k === 'messageIds' || k === 'visibleReplySent'),
    `v1 只允许 messageIds / visibleReplySent，实际: ${keys.join(',')}`,
  );
});

// ── 规则 2：无入队、同步发送全部失败 ──

group('规则 2: 无入队、同步发送全部失败 → { visibleReplySent: false }');

await test('底层 sendText 失败（返回 {error} 不抛错）→ visibleReplySent: false', async () => {
  const { sentTexts } = installFakeGateway({ failTexts: true });
  const { result } = await runDeliver({
    account: makeAccount(),
    payload: { text: 'will fail' },
  });

  assert.deepEqual(result, { visibleReplySent: false }, '不应带 messageIds 键');
  assert.ok(sentTexts.length >= 1, '出站尝试确实发生过');
});

// ── 规则 1/2/4：防抖窗口（首条文本在 deliver 返回前已实际发出，如实回传）──

group('防抖窗口: 首条文本如实回传；并入窗口的后续文本结果未知');

await test('防抖开启、首条文本发送成功 → { messageIds, visibleReplySent: true }', async () => {
  const { sentTexts } = installFakeGateway();
  const { result } = await runDeliver({
    account: makeAccount({ debounce: { enabled: true, windowMs: 50, maxWaitMs: 200 } }),
    payload: { text: 'debounced text' },
  });

  assert.ok(sentTexts.some((s) => s.text === 'debounced text'), '文本经窗口 flush 实际发出（enqueue 在 flush 后才 resolve）');
  assert.deepEqual(
    result,
    { messageIds: ['txt-1'], visibleReplySent: true },
    'deliver 返回时发送已发生 ⇒ 如实回传（不再是「入队 ⇒ 未知」）',
  );
});

await test('防抖开启、首条文本发送失败 → { visibleReplySent: false }', async () => {
  const { sentTexts } = installFakeGateway({ failTexts: true });
  const { result } = await runDeliver({
    account: makeAccount({ debounce: { enabled: true, windowMs: 50, maxWaitMs: 200 } }),
    payload: { text: 'debounced fail' },
  });

  assert.ok(sentTexts.some((s) => s.text === 'debounced fail'), 'flush 尝试过（失败）；第二条是 dispatch 末尾失败兜底消息的额外尝试，不属于本次 deliver 调用');
  assert.deepEqual(result, { visibleReplySent: false }, 'flush 真实发生且失败 ⇒ 如实回传 false');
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

// ── 规则 4：无任何发送 ──

group('规则 4: 无任何发送 → undefined');

await test('空 payload（无文本无媒体）→ undefined', async () => {
  const { sentTexts } = installFakeGateway();
  const { result } = await runDeliver({
    account: makeAccount(),
    payload: {},
  });

  assert.equal(result, undefined);
  assert.equal(sentTexts.length, 0, '不应有任何出站');
});

await test('同文本去重跳过（第二次 deliver）→ undefined', async () => {
  const { sentTexts } = installFakeGateway();
  _resetAdaptersCache();
  const results: unknown[] = [];
  const runtime = makeFakeRuntime({
    dispatchReply: async (params2: any) => {
      const deliver = params2.dispatcherOptions?.deliver;
      results.push(await deliver?.({ text: 'same text' }, { kind: 'final' }));
      results.push(await deliver?.({ text: 'same text' }, { kind: 'final' }));
      return { queuedFinal: true, counts: { final: 2 } };
    },
  });
  const { msg, ctx } = makeMsgAndCtx();
  await dispatchToOpenClaw(ctx, msg, makeAccount(), runtime);

  assert.deepEqual(results[0], { messageIds: ['txt-1'], visibleReplySent: true }, '首次发送成功');
  assert.equal(results[1], undefined, '同文本去重跳过 ⇒ 本次调用无发送 ⇒ undefined');
  assert.equal(sentTexts.length, 1, '文本只发一次');
});

// ── 媒体路径：onSendResult 钩子使模块级 sendMedia 可观测 ──

group('媒体路径: 经 onSendResult 钩子观测，假「不可见」消除');

await test('媒体成功 + 附带文本发送失败 → { messageIds 含媒体 ID, visibleReplySent: true }', async () => {
  const { sentTexts, sentFiles } = installFakeGateway({ failTexts: true });
  const dataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const { result } = await runDeliver({
    account: makeAccount(),
    payload: { text: 'caption', mediaUrl: dataUrl },
  });

  assert.equal(sentFiles.length, 1, '媒体确实发出（经 deliverReply 的 sendMediaUrls；data URL 无显式 mediaKind ⇒ file 路由）');
  assert.ok(sentTexts.some((s) => s.text === 'caption'), '附带文本确实尝试过（失败）');
  assert.deepEqual(
    result,
    { messageIds: ['file-1'], visibleReplySent: true },
    '用户看到了媒体 ⇒ 不得回传 false（修复前的假「不可见」）',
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
  assert.deepEqual(result, { messageIds: ['file-1', 'txt-1'], visibleReplySent: true });
});

await test('媒体全部失败 + 失败提示发送成功 → visibleReplySent: true（提示是用户确实看到的消息）', async () => {
  const { sentTexts, sentFiles } = installFakeGateway({ failMedia: true });
  const dataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const { result } = await runDeliver({
    account: makeAccount(),
    payload: { text: 'caption', mediaUrl: dataUrl },
  });

  assert.equal(sentFiles.length, 1, '媒体尝试过（失败）');
  assert.ok(sentTexts.some((s) => s.text === 'caption'), '附带文本发出（媒体失败不拦截 caption）');
  assert.ok(sentTexts.some((s) => s.text.includes('媒体发送失败')), '失败提示确实发出');
  assert.deepEqual(
    result,
    { messageIds: ['txt-1', 'txt-2'], visibleReplySent: true },
    'caption 与失败提示都成功（txt-1 / txt-2），用户看到了真实消息',
  );
});

await test('媒体全部失败 + 失败提示也失败 → { visibleReplySent: false }（属实）', async () => {
  const { sentTexts, sentFiles } = installFakeGateway({ failMedia: true, failTexts: true });
  const dataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const { result } = await runDeliver({
    account: makeAccount(),
    payload: { text: 'caption', mediaUrl: dataUrl },
  });

  assert.equal(sentFiles.length, 1);
  assert.ok(
    sentTexts.some((s) => s.text === 'caption') && sentTexts.some((s) => s.text.includes('媒体发送失败')),
    'caption 与失败提示都尝试过（均失败）；dispatch 末尾另有失败兜底消息的额外尝试，不属于本次 deliver 调用',
  );
  assert.deepEqual(result, { visibleReplySent: false }, '用户确实什么都没看到 ⇒ 如实回传 false');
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
      result = await params2.dispatcherOptions?.deliver?.(
        { text: '已流出内容', mediaUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==' },
        { kind: 'final' },
      );
      return { queuedFinal: true, counts: { final: 1 } };
    },
  });
  const { msg, ctx } = makeMsgAndCtx();
  const account: any = makeAccount();
  account.config.streaming = { mode: 'partial', sendMode: 'static' };
  await dispatchToOpenClaw(ctx, msg, account, runtime);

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
    assert.deepEqual(result, { messageIds: ['file-1'], visibleReplySent: true }, 'ctx.sendMedia 的发送 ID 可以回传');
  } finally {
    fs.rmSync(ttsDir, { recursive: true, force: true });
  }
});

// ── 失败语义不变 ──

group('失败语义不变');

await test('deliver 失败不抛错、不中断；回传 { visibleReplySent: false }', async () => {
  installFakeGateway({ failTexts: true });
  _resetAdaptersCache();
  let deliverResult: unknown;
  let deliverThrew = false;
  const runtime = makeFakeRuntime({
    dispatchReply: async (params2: any) => {
      const deliver = params2.dispatcherOptions?.deliver;
      try {
        deliverResult = await deliver?.({ text: 'boom payload' }, { kind: 'final' });
      } catch {
        deliverThrew = true;
      }
      return { queuedFinal: true, counts: { final: 1 } };
    },
  });
  const { msg, ctx } = makeMsgAndCtx();
  await dispatchToOpenClaw(ctx, msg, makeAccount(), runtime);

  assert.equal(deliverThrew, false, 'deliver 不抛错（失败语义与改动前一致）');
  assert.deepEqual(deliverResult, { visibleReplySent: false });
});

// ── 汇总 ──

console.log(`\n=== 结果: ${passed} passed, ${failed} failed ===`);
if (failed > 0) {
  console.log(`失败用例: ${failedTests.join(' | ')}`);
  process.exit(1);
}
