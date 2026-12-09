/**
 * deliver 投递结果回传（v1）测试
 *
 * 背景：钉版框架把 deliver 的「非对象返回值」一律记为 delivered——即使底层发送
 * 全部失败，框架侧也记成已投递。本次改动让 deliverHandler 按「本次调用内实际
 * 发生的事」回传结算对象（框架 ChannelDeliveryResult 的子集）。
 *
 * 规则表（resolveDeliveryResult，按序判定）：
 *   1. 有同步发送成功 ⇒ { messageIds, visibleReplySent: true }
 *   2. 无入队、有同步发送且全部失败 ⇒ { visibleReplySent: false }
 *   3. 有入队到防抖 debouncer ⇒ undefined（真发送发生在派发返回后的 flushAll）
 *   4. 无任何发送 ⇒ undefined（空 payload / 取消 / 去重跳过 / 流式承接）
 *   5. deliver 抛错 ⇒ undefined（结果不明）
 *
 * v1 已知观测边界（测试内显式断言）：deliverReply 的媒体路径（sendMediaUrls）与
 * forwardMediaUrls 为了不与 trackOutbound 双重计数，直接调模块级 sendMedia、不经
 * ctx.sendMedia——这两条路径的媒体发送结果观测不到；经 ctx.sendMedia 的语音路径
 * 的媒体 ID 可以回传。
 *
 * 运行方式: npx tsx tests/delivery-result.test.ts
 */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';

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

/** 注册 fake gateway：文本 / 媒体 / 语音 / 文件分别记账，可独立指定文本失败 */
function installFakeGateway(opts: { failTexts?: boolean } = {}) {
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
      return { id: `media-${sentMedia.length}` };
    },
    sendVoice: async (target: any, source: any) => {
      sentVoices.push(typeof source === 'string' ? source : JSON.stringify(source));
      return { id: `voice-${sentVoices.length}` };
    },
    sendFile: async (target: any, source: string) => {
      sentFiles.push(source);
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

// ── 规则 3：有入队到防抖 debouncer ──

group('规则 3: 有入队 → undefined（真发送发生在派发返回后的 flush）');

await test('纯文本进防抖 → 本次调用回传 undefined，文本随后经 flush 发出', async () => {
  const { sentTexts } = installFakeGateway();
  const { result } = await runDeliver({
    account: makeAccount({ debounce: { enabled: true, windowMs: 30, maxWaitMs: 200 } }),
    payload: { text: 'debounced text' },
  });

  assert.equal(result, undefined, '结算时刻真发送尚未发生 ⇒ undefined（框架记 delivered，与改动前一致）');
  assert.ok(
    sentTexts.some((s) => s.text === 'debounced text'),
    '文本最终经 debouncer flush 发出（证明 undefined ≠ 没发送）',
  );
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

// ── 媒体路径 ──

group('媒体路径: ctx.sendMedia 可观测，模块级 sendMedia（v1 边界）不可观测');

await test('媒体 + 文本同步发送 → 回传文本 messageId；媒体经模块级 sendMedia 不入 messageIds（v1 边界）', async () => {
  const { sentTexts, sentFiles } = installFakeGateway();
  const dataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const { result } = await runDeliver({
    account: makeAccount(),
    payload: { text: 'caption', mediaUrl: dataUrl },
  });

  assert.equal(sentFiles.length, 1, '媒体确实发出（经 deliverReply 的 sendMediaUrls；data URL 无显式 mediaKind ⇒ file 路由）');
  assert.ok(sentTexts.some((s) => s.text === 'caption'), '附带文本同步发出（媒体路径不走 debounce）');
  assert.deepEqual(
    result,
    { messageIds: ['txt-1'], visibleReplySent: true },
    'visibleReplySent: true（用户已看到真实消息）；messageIds 只含可观测的文本 ID',
  );
  assert.ok(
    !(result as { messageIds?: string[] }).messageIds?.some((id) => id.startsWith('file-') || id.startsWith('media-')),
    'v1 边界：模块级 sendMedia 的媒体 ID 观测不到（不与 trackOutbound 双重计数的前提下）',
  );
});

await test('语音意图经 ctx.sendMedia 成功 → 回传平台 messageId + visibleReplySent: true', async () => {
  // 基线怪癖（与本任务无关的既有行为）：deliverCtx.sendMedia 不透传 opts.mediaKind，
  // SILK base64 被 resolveOutboundMediaKind 推断为 file ⇒ 走 gw.sendFile（非 voice 气泡）。
  // 本用例守的是「经 ctx.sendMedia 的发送，其结果可以回传」——平台 ID 出现在 messageIds。
  const { sentTexts, sentVoices, sentFiles } = installFakeGateway();
  // isTtsPathSafe 走 realpathSync：TTS 产物必须是真实存在的 /tmp 下文件
  const ttsAudioPath = `/tmp/opencode/delivery-result-tts-${Date.now()}.silk`;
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
    fs.rmSync(ttsAudioPath, { force: true });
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
