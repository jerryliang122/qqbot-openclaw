/**
 * 媒体部分投递的「反向风险」基线（PR-3 阶段 0）
 *
 * 「正向」= 已有用户可见内容被平台接受后再失败 ⇒ 必须抛**部分投递错误**
 * （`accumulator.partialError`），保留已送达 id，core 记 partial_failed、
 * 不重试 ⇒ 已送达内容不会被重复投递。
 *
 * 「反向风险」= 修复「一律 partial」这种过度修复带来的风险：
 * **什么都没送达时不得抛 partial**——那会让 core 记 partial_failed 且
 * 不重试，把「本该重试成功的发送」永久放弃。同时「结果不明」（网络错）
 * 必须原样上抛，不得被改写成 not_dispatched / partial。
 *
 * 本文件把反向侧的判据钉住：
 * - 媒体全败 + 失败提示也败 + 无正文 ⇒ 无送达 ⇒ 禁止重试 not_dispatched（非 partial）
 * - 媒体全败 + 失败提示也败 + 正文也败 ⇒ 无送达 ⇒ 按分类抛（非 partial）
 * - 网络错（结果不明）⇒ 原样上抛（非 partial、非 not_dispatched）
 * - 媒体部分成功 ⇒ partial，且证据里保留**成功那条**的 id
 * - 媒体全败但失败提示成功 ⇒ partial（提示已送达，不能在重试里反复发）
 * - 媒体全败但正文成功 ⇒ partial（正文已送达）
 *
 * 运行方式: npx tsx tests/media-partial-reverse-risk.test.ts
 */
import assert from 'node:assert/strict';
import { ApiError } from '@tencent-connect/qqbot-nodejs';
import { PlatformMessageNotDispatchedError } from 'openclaw/plugin-sdk/error-runtime';
import { isChannelPartialDeliveryError } from 'openclaw/plugin-sdk/channel-inbound';
import type { DeliverContext } from '../src/outbound/deliver-pipeline.ts';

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

const { deliverReply } = await import('../src/outbound/deliver-pipeline.ts');
const { registerGateway, unregisterGateway } = await import('../src/outbound/outbound-service.ts');

const ACCOUNT = 'partial-reverse-account';
const TARGET = 'qqbot:c2c:U1';
const DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
/** 第二条媒体（同样走 data URL：远程 URL 会被 SSRF 预检拦掉，测不出网关侧行为） */
const DATA_URL_2 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJgggA=';

function wouldCoreRetry(error: unknown): boolean {
  return error instanceof PlatformMessageNotDispatchedError
    && (error as PlatformMessageNotDispatchedError).retryable !== false;
}

function platformIds(error: unknown): string[] {
  const ids = (error as any)?.deliveryResult?.receipt?.platformMessageIds;
  return Array.isArray(ids) ? ids : [];
}

/** 注册一个按 mediaBehavior 逐条成败的网关 */
function installGateway(mediaBehavior: Array<'ok' | Error>) {
  let i = 0;
  const counter = { n: 0 };
  const mediaCall = async () => {
    counter.n++;
    const behavior = mediaBehavior[Math.min(i, mediaBehavior.length - 1)];
    i++;
    if (behavior === 'ok') return { id: `media-${i}`, message: { id: `media-${i}` } };
    throw behavior;
  };
  const gw: any = {
    __counter: counter,
    sendText: async () => ({ id: 'gw-text' }),
    sendMedia: mediaCall,
    sendImage: mediaCall,
    sendFile: mediaCall,
    sendVoice: mediaCall,
    sendVideo: mediaCall,
  };
  registerGateway(ACCOUNT, gw);
  return gw;
}

/**
 * ctx：正文发送与失败提示发送分别可控。
 *
 * 失败结果必须带 issue #194 的失败分类（`failure: 'not_dispatched'`）——
 * 生产路径的 ctx.sendText 来自 dispatch 侧的包装，分类字段是在那里的。
 */
function makeCtx(opts: {
  body?: 'ok' | 'fail';
  notice?: 'ok' | 'fail';
}) {
  const sends: Array<{ text: string; auxiliary: boolean; messageId?: string }> = [];
  const ctx: DeliverContext = {
    qualifiedTarget: TARGET,
    accountId: ACCOUNT,
    replyToId: '',
    sendText: async (_to, text, o) => {
      const auxiliary = Boolean(o?.auxiliary);
      const behavior = auxiliary ? (opts.notice ?? 'ok') : (opts.body ?? 'ok');
      if (behavior === 'ok') {
        const messageId = `txt-${sends.length + 1}`;
        sends.push({ text, auxiliary, messageId });
        return { messageId };
      }
      sends.push({ text, auxiliary });
      const cause = new Error(`send failed: ${text.slice(0, 12)}`);
      return {
        error: cause.message,
        failure: 'not_dispatched' as const,
        permanent: false,
        cause,
      };
    },
    sendMedia: async () => ({ messageId: 'ctx-media' }),
  };
  return { ctx, sends };
}

group('反向：什么都没送达 ⇒ 不得抛 partial（否则该重试的被永久放弃）');

await test('媒体全败 + 失败提示也败 + 无正文 ⇒ 禁止重试 not_dispatched（非 partial）', async () => {
  const bizErr = new ApiError('media transfer failed', 400, '/v2/users/u/messages', 40034004);
  const gw = installGateway([bizErr]);
  const { ctx } = makeCtx({ notice: 'fail' });
  let error: unknown;
  try {
    await deliverReply({ mediaUrl: DATA_URL }, { kind: 'final' }, ctx);
  } catch (err) {
    error = err;
  } finally {
    unregisterGateway(ACCOUNT, gw);
  }
  assert.ok(error, '失败必须以错误形式交给框架');
  assert.ok(!isChannelPartialDeliveryError(error), '无可见内容 ⇒ 不得是部分投递');
  assert.ok(error instanceof PlatformMessageNotDispatchedError, '应是未派发错误');
  assert.equal(wouldCoreRetry(error), false, '禁止重放被拒绝的媒体');
});

await test('媒体全败 + 失败提示也败 + 正文也败 ⇒ 禁止重试 not_dispatched（非 partial）', async () => {
  const bizErr = new ApiError('media transfer failed', 400, '/v2/users/u/messages', 40034004);
  const gw = installGateway([bizErr]);
  const { ctx } = makeCtx({ notice: 'fail', body: 'fail' });
  let error: unknown;
  try {
    await deliverReply({ text: 'BODY', mediaUrl: DATA_URL }, { kind: 'final' }, ctx);
  } catch (err) {
    error = err;
  } finally {
    unregisterGateway(ACCOUNT, gw);
  }
  assert.ok(error);
  assert.ok(!isChannelPartialDeliveryError(error), '无可见内容 ⇒ 不得是部分投递');
  assert.ok(error instanceof PlatformMessageNotDispatchedError);
  assert.equal(wouldCoreRetry(error), false);
});

await test('网络错（结果不明）⇒ 原样上抛：非 partial、也非 not_dispatched', async () => {
  const netErr = new Error('socket hang up');
  const gw = installGateway([netErr]);
  const { ctx } = makeCtx({ notice: 'fail' });
  let error: unknown;
  try {
    await deliverReply({ mediaUrl: DATA_URL }, { kind: 'final' }, ctx);
  } catch (err) {
    error = err;
  } finally {
    unregisterGateway(ACCOUNT, gw);
  }
  assert.ok(error, '必须抛错');
  assert.ok(!isChannelPartialDeliveryError(error), '结果不明不得被改写成部分投递');
  assert.ok(
    !(error instanceof PlatformMessageNotDispatchedError),
    '结果不明不得被改写成「可重试未派发」（重试会让用户收到两条一样的消息）',
  );
  assert.equal(error, netErr, '原样上抛原始错误');
});

group('正向：已有可见内容被接受 ⇒ 必须 partial 且保留已送达 id');

await test('媒体部分成功（1 成 1 败）+ 无正文 + 提示失败 ⇒ partial，保留成功媒体的 id', async () => {
  const bizErr = new ApiError('media transfer failed', 400, '/v2/users/u/messages', 40034004);
  const gw = installGateway(['ok', bizErr]);
  const { ctx } = makeCtx({ notice: 'fail' });
  let error: unknown;
  try {
    await deliverReply(
      { mediaUrls: [DATA_URL, DATA_URL_2] },
      { kind: 'final' },
      ctx,
    );
  } catch (err) {
    error = err;
  } finally {
    unregisterGateway(ACCOUNT, gw);
  }
  assert.ok(error, '失败必须抛');
  assert.ok(isChannelPartialDeliveryError(error), '有一条媒体已送达 ⇒ 必须是部分投递');
  assert.equal(wouldCoreRetry(error), false, '部分投递 ⇒ core 不重试');
  assert.ok(
    platformIds(error).includes('media-1'),
    `证据须保留已送达媒体的 id，实际 ${JSON.stringify(platformIds(error))}`,
  );
});

await test('媒体全败但失败提示成功 ⇒ partial（提示已送达，不能在重试里反复发）', async () => {
  const bizErr = new ApiError('media transfer failed', 400, '/v2/users/u/messages', 40034004);
  const gw = installGateway([bizErr]);
  const { ctx, sends } = makeCtx({ notice: 'ok' });
  let error: unknown;
  try {
    await deliverReply({ mediaUrl: DATA_URL }, { kind: 'final' }, ctx);
  } catch (err) {
    error = err;
  } finally {
    unregisterGateway(ACCOUNT, gw);
  }
  assert.ok(error);
  assert.ok(isChannelPartialDeliveryError(error), '提示已送达 ⇒ 必须是部分投递');
  assert.equal(wouldCoreRetry(error), false);
  const notice = sends.find((s) => s.auxiliary);
  assert.ok(notice, '失败提示确实发出过');
  assert.ok(
    platformIds(error).includes(notice!.messageId!),
    `证据须保留失败提示的 id（${notice!.messageId}），实际 ${JSON.stringify(platformIds(error))}`,
  );
});

await test('媒体全败但正文成功 ⇒ partial（正文已送达）', async () => {
  const bizErr = new ApiError('media transfer failed', 400, '/v2/users/u/messages', 40034004);
  const gw = installGateway([bizErr]);
  const { ctx, sends } = makeCtx({ notice: 'fail', body: 'ok' });
  let error: unknown;
  try {
    await deliverReply({ text: 'BODY', mediaUrl: DATA_URL }, { kind: 'final' }, ctx);
  } catch (err) {
    error = err;
  } finally {
    unregisterGateway(ACCOUNT, gw);
  }
  assert.ok(error);
  assert.ok(isChannelPartialDeliveryError(error), '正文已送达 ⇒ 必须是部分投递');
  assert.equal(wouldCoreRetry(error), false);
  const bodyId = sends.find((s) => !s.auxiliary)?.messageId;
  assert.ok(bodyId, '正文应发出过');
  assert.ok(
    platformIds(error).includes(bodyId!),
    `证据须保留已送达正文的 id（${bodyId}），实际 ${JSON.stringify(platformIds(error))}`,
  );
});

group('媒体发送次数：同一 payload 的每条媒体只尝试一次');

await test('2 条媒体（1 成 1 败）⇒ 恰好 2 次发送尝试', async () => {
  const bizErr = new ApiError('media transfer failed', 400, '/v2/users/u/messages', 40034004);
  const gw = installGateway(['ok', bizErr]);
  const { ctx } = makeCtx({ notice: 'fail' });
  try {
    await deliverReply(
      { mediaUrls: [DATA_URL, DATA_URL_2] },
      { kind: 'final' },
      ctx,
    );
  } catch { /* 预期抛错 */ } finally {
    unregisterGateway(ACCOUNT, gw);
  }
  const attempts = gw.__counter.n;
  assert.equal(attempts, 2, `每条媒体只尝试一次，实际 ${attempts} 次`);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.error(`\n失败用例：\n${failedTests.map((t) => `  - ${t}`).join('\n')}`);
  process.exit(1);
}
