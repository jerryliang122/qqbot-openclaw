/**
 * 回归测试（PR #209 审查发现）：媒体投递失败 + 正文成功 ⇒ 不得重复投递。
 *
 * 触发链：一条 payload 同时带 mediaUrl 与非空 text；媒体在平台侧被业务拒绝
 * （ApiError 带 bizCode ⇒ classifySendFailure 判 not_dispatched / 可重试），
 * 正文发送成功。
 *
 * 修复前：正文成功未计入 accepted ⇒ throwDeliveryOutcome 判 accepted=0 ⇒
 * 抛 retryable 的 PlatformMessageNotDispatchedError ⇒ core 以为「什么都没
 * 发出去」而重试整条 payload ⇒ 用户重复收到已送达的正文。
 *
 * 修复后：正文成功计入 accepted ⇒ 走 partialError，core 记 partial_failed
 * 并保留已送达的正文 id，不再重试 ⇒ 不会重复投递。
 *
 * 运行方式：npx tsx tests/media-partial-delivery.test.ts
 */

import assert from 'node:assert';
import { ApiError } from '@tencent-connect/qqbot-nodejs';
import { PlatformMessageNotDispatchedError } from 'openclaw/plugin-sdk/error-runtime';
import { isChannelPartialDeliveryError } from 'openclaw/plugin-sdk/channel-inbound';
import { deliverReply, type DeliverContext } from '../src/outbound/deliver-pipeline.js';
import { registerGateway, unregisterGateway } from '../src/outbound/outbound-service.js';

let passed = 0;
let failed = 0;
const failedTests: string[] = [];

async function test(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    passed++;
    console.log(`✓ ${name}`);
  } catch (err) {
    failed++;
    failedTests.push(name);
    console.error(`✗ ${name}`);
    console.error(`  ${err instanceof Error ? err.message : String(err)}`);
  }
}

const ACCOUNT = 'pr209-review-account';
const TARGET = 'qqbot:c2c:U1';
// 小 1x1 PNG，沿用 delivery-result.test.ts 的 data URL（无显式 mediaKind ⇒ file 路由）
const DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

/** 媒体发送按指定错误失败；文本/失败提示成功，逐条记账。 */
function installGateway(mediaError: Error) {
  const gw = {
    sendText: async () => ({ id: 'gw-text' }),
    sendImage: async () => { throw mediaError; },
    sendFile: async () => { throw mediaError; },
    sendVoice: async () => { throw mediaError; },
    sendVideo: async () => { throw mediaError; },
  } as any;
  registerGateway(ACCOUNT, gw);
  return gw;
}

/** 构造 deliverReply 的 ctx；sendText 成功并逐条记账 text→messageId。 */
function makeCtx() {
  const sends: Array<{ text: string; messageId: string }> = [];
  let seq = 0;
  const ctx: DeliverContext = {
    qualifiedTarget: TARGET,
    accountId: ACCOUNT,
    replyToId: '',
    sendText: async (_to, text) => {
      const messageId = `txt-${++seq}`;
      sends.push({ text, messageId });
      return { messageId };
    },
    sendMedia: async () => ({ messageId: 'ctx-media' }),
  };
  return { ctx, sends };
}

async function main() {
  console.log('\n=== 媒体失败 + 正文成功 ⇒ 不重复投递（PR #209 审查回归）===\n');

  await test('媒体 not_dispatched（可重试）+ 正文成功 ⇒ partial delivery，而非 retryable not_dispatched', async () => {
    const bizErr = new ApiError('media transfer failed', 400, '/v2/users/u/messages', 40034004);
    installGateway(bizErr);
    const { ctx, sends } = makeCtx();
    let error: unknown;
    try {
      // 一次性投递：mediaUrl 走模块级 sendMedia（网关抛 400+bizCode ⇒
      // not_dispatched/retryable），随附正文经 ctx.sendText 成功。
      await deliverReply({ text: 'BODY', mediaUrl: DATA_URL }, { kind: 'final' }, ctx);
    } catch (err) {
      error = err;
    } finally {
      unregisterGateway(ACCOUNT);
    }

    assert.ok(error, '媒体失败必须以错误形式交给框架');

    // 关键 1：core 的「可重试未派发」判据必须为 false——否则 core 重试整条
    // payload，已送达的正文被重复投递。
    const wouldRetry = error instanceof PlatformMessageNotDispatchedError
      && (error as PlatformMessageNotDispatchedError).retryable !== false;
    assert.equal(
      wouldRetry,
      false,
      '不能抛 retryable not_dispatched：core 会据此重试，导致正文重复投递',
    );

    // 关键 2：必须是部分投递，core 据此记 partial_failed、不重试。
    assert.ok(
      isChannelPartialDeliveryError(error),
      `正文已成功送达 ⇒ 必须是部分投递错误，实际: ${error instanceof Error ? error.message : String(error)}`,
    );

    // 关键 3：正文只发送一次（没有因错误分类被强制重发）。
    const bodySends = sends.filter((s) => s.text === 'BODY');
    assert.equal(bodySends.length, 1, `正文只应发送一次，实际 ${bodySends.length} 次`);

    // 关键 4：部分投递证据保留已送达正文的 message id。
    const bodyId = bodySends[0]?.messageId;
    const ids = (error as any)?.deliveryResult?.receipt?.platformMessageIds;
    assert.ok(
      Array.isArray(ids) && bodyId && ids.includes(bodyId),
      `部分投递须保留已送达正文的 id（${bodyId}），实际 ${JSON.stringify(ids)}`,
    );
  });

  await test('媒体 not_dispatched（可重试）+ 正文成功且无 messageId ⇒ 仍走 partial delivery', async () => {
    // 正文成功但平台未回 id：accepted 仍应 ++（可见即证据），不能退回 not_dispatched。
    const bizErr = new ApiError('media transfer failed', 400, '/v2/users/u/messages', 40034004);
    installGateway(bizErr);
    const sends: string[] = [];
    const ctx: DeliverContext = {
      qualifiedTarget: TARGET,
      accountId: ACCOUNT,
      replyToId: '',
      sendText: async (_to, text) => {
        sends.push(text);
        return {}; // 成功但无 messageId
      },
      sendMedia: async () => ({ messageId: 'ctx-media' }),
    };
    let error: unknown;
    try {
      await deliverReply({ text: 'BODY', mediaUrl: DATA_URL }, { kind: 'final' }, ctx);
    } catch (err) {
      error = err;
    } finally {
      unregisterGateway(ACCOUNT);
    }

    assert.ok(error);
    assert.ok(
      isChannelPartialDeliveryError(error),
      '正文成功即「部分可见」，即使平台未回 id 也不能报 retryable not_dispatched',
    );
    assert.equal(sends.filter((t) => t === 'BODY').length, 1, '正文只发送一次');
  });

  await test('守卫：媒体 + 正文都失败（均 not_dispatched）⇒ 平台拒绝后不可重试', async () => {
    // 防止「一律 partial」的过度修复：没有任何可见内容时，仍须按分类抛
    // not_dispatched，让 core 有机会重试注定能成功的发送。
    const bizErr = new ApiError('media transfer failed', 400, '/v2/users/u/messages', 40034004);
    installGateway(bizErr);
    const ctx: DeliverContext = {
      qualifiedTarget: TARGET,
      accountId: ACCOUNT,
      replyToId: '',
      sendText: async () => ({
        error: 'biz rejected',
        failure: 'not_dispatched' as const,
        permanent: false,
        cause: bizErr,
      }),
      sendMedia: async () => ({ messageId: 'ctx-media' }),
    };
    let error: unknown;
    try {
      await deliverReply({ text: 'BODY', mediaUrl: DATA_URL }, { kind: 'final' }, ctx);
    } catch (err) {
      error = err;
    } finally {
      unregisterGateway(ACCOUNT);
    }

    assert.ok(error);
    assert.ok(
      error instanceof PlatformMessageNotDispatchedError,
      '什么都没送达 ⇒ 仍是未派发错误',
    );
    assert.equal(error.retryable, false);
    assert.ok(!isChannelPartialDeliveryError(error), '无可见内容 ⇒ 不是部分投递');
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) {
    console.error(`\n失败用例：\n${failedTests.map((t) => `  - ${t}`).join('\n')}`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
