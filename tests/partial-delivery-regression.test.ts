/**
 * 部分投递证据回归测试（PR #209 审查发现的发现 2 / 发现 3）
 *
 * 共同根因：发送过程中「已有可见内容被平台接受」后再失败，若仍抛
 * retryable 的 PlatformMessageNotDispatchedError，core 会以为整条 payload
 * 没发出去而重投，导致已送达内容重复投递。正确做法是用
 * createChannelDeliveryAccumulator.partialError 保留已送达证据。
 *
 * 发现 2（sendPayload）：媒体/失败提示已送达，随后正文（+按钮）失败 ⇒
 *   必须抛部分投递错误，保留已送达媒体 id。
 * 发现 3（deliver-pipeline 媒体失败提示）：媒体失败但「⚠️ 媒体发送失败」
 *   提示已送达且无正文 ⇒ 必须抛部分投递错误，避免提示在重试中反复发送。
 *
 * 每组都带「什么都没送达」的守卫用例：确保没有把「一律 partial」的
 * 过度修复带进来——这在无可见内容时仍须按分类抛 retryable not_dispatched。
 *
 * 运行方式：npx tsx tests/partial-delivery-regression.test.ts
 */

import assert from 'node:assert';
import { ApiError } from '@tencent-connect/qqbot-nodejs';
import { PlatformMessageNotDispatchedError } from 'openclaw/plugin-sdk/error-runtime';
import { isChannelPartialDeliveryError } from 'openclaw/plugin-sdk/channel-inbound';
import { createQQBotChannelOutbound } from '../src/outbound-adapter.js';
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

function wouldCoreRetry(error: unknown): boolean {
  return error instanceof PlatformMessageNotDispatchedError
    && (error as PlatformMessageNotDispatchedError).retryable !== false;
}

function platformIds(error: unknown): string[] {
  const ids = (error as any)?.deliveryResult?.receipt?.platformMessageIds;
  return Array.isArray(ids) ? ids : [];
}

// ── 发现 2：sendPayload 部分投递 ─────────────────────────────────────

const KEYBOARD = {
  content: { rows: [{ buttons: [{ id: 'b1', label: 'ok', type: 0, data: 'x' }] }] },
};
const BASE_CTX = {
  to: 'qqbot:c2c:USER1',
  accountId: 'default',
  cfg: {} as any,
  replyToId: 'MSG_IN',
};

await test('sendMedia 文件成功后正文失败，保留文件回执并阻止整条重试', async () => {
  const calls: string[] = [];
  const outbound = createQQBotChannelOutbound({
    sendMedia: async ({ source, text }) => {
      assert.equal(text, undefined);
      calls.push(source);
      return { messageId: 'file-id' };
    },
    sendText: async ({ text }) => {
      calls.push(text);
      return { error: 'caption failed', failure: 'not_dispatched' as const };
    },
  });
  await assert.rejects(
    () => outbound.sendMedia({ ...BASE_CTX, text: '报告', mediaUrl: '/tmp/report.md' }),
    (error: unknown) => {
      assert.ok(isChannelPartialDeliveryError(error));
      assert.equal(wouldCoreRetry(error), false);
      assert.deepEqual(platformIds(error), ['file-id']);
      return true;
    },
  );
  assert.deepEqual(calls, ['/tmp/report.md', '报告']);
});

await test('发现2：媒体已送达 + 正文 not_dispatched ⇒ 部分投递错误，保留媒体 id，不重试', async () => {
  const bizErr = new ApiError('invalid markdown', 400, '/v2/users/u/messages', 40034011);
  const mediaSends: string[] = [];
  const outbound = createQQBotChannelOutbound({
    sendText: async (params: any) => {
      if (params.text === 'BODY') {
        return {
          error: 'biz rejected caption',
          failure: 'not_dispatched' as const,
          permanent: false,
          cause: bizErr,
        };
      }
      return { messageId: `text-${params.text}` };
    },
    sendMedia: async (params: any) => {
      mediaSends.push(params.source);
      return { messageId: `media-${params.source}` };
    },
  });

  let error: unknown;
  try {
    await (outbound as any).sendPayload({
      ...BASE_CTX,
      payload: {
        text: 'BODY',
        mediaUrls: ['https://example.com/kept.png'],
        channelData: { qqbot: { keyboard: KEYBOARD } },
      },
    });
  } catch (err) {
    error = err;
  }

  assert.ok(error, '正文失败必须以错误形式交给框架');
  assert.equal(wouldCoreRetry(error), false, '已有媒体送达 ⇒ 不能抛 retryable not_dispatched，否则媒体被重复发送');
  assert.ok(isChannelPartialDeliveryError(error), '必须为部分投递错误');
  assert.deepEqual(mediaSends, ['https://example.com/kept.png'], '媒体只发送一次');
  assert.ok(
    platformIds(error).includes('media-https://example.com/kept.png'),
    `部分投递证据须保留已送达媒体 id，实际 ${JSON.stringify(platformIds(error))}`,
  );
  assert.equal((error as Error).cause, bizErr, '原始业务错误须作为 cause 保留');
});

await test('发现2 守卫：无已送达内容 + 正文 not_dispatched ⇒ 仍是 retryable not_dispatched', async () => {
  const bizErr = new ApiError('invalid markdown', 400, '/v2/users/u/messages', 40034011);
  const outbound = createQQBotChannelOutbound({
    sendText: async (params: any) => ({
      error: 'biz rejected',
      failure: 'not_dispatched' as const,
      permanent: false,
      cause: bizErr,
    }),
    sendMedia: async () => ({ messageId: 'should-not-be-used' }),
  });

  let error: unknown;
  try {
    // 只有 keyboard + 正文，无媒体 ⇒ 正文失败时没有任何已送达内容
    await (outbound as any).sendPayload({
      ...BASE_CTX,
      payload: {
        text: 'BODY',
        channelData: { qqbot: { keyboard: KEYBOARD } },
      },
    });
  } catch (err) {
    error = err;
  }

  assert.ok(error);
  assert.ok(error instanceof PlatformMessageNotDispatchedError, '什么都没送达 ⇒ 仍是可重试未派发错误');
  assert.equal(wouldCoreRetry(error), true);
  assert.ok(!isChannelPartialDeliveryError(error), '无可见内容 ⇒ 不是部分投递');
});

// ── 发现 3：媒体失败提示已送达 ────────────────────────────────────────

const ACCOUNT = 'pr209-finding3-account';
const TARGET = 'qqbot:c2c:U1';
const DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

/** 媒体发送按 bizErr 失败；文本（失败提示）成功并记账。 */
function installFailingMediaGateway(bizErr: Error) {
  registerGateway(ACCOUNT, {
    sendText: async () => ({ id: 'gw-text' }),
    sendImage: async () => { throw bizErr; },
    sendFile: async () => { throw bizErr; },
    sendVoice: async () => { throw bizErr; },
    sendVideo: async () => { throw bizErr; },
  } as any);
}

await test('发现3：媒体 not_dispatched + 失败提示已送达（无正文）⇒ 部分投递，不重试', async () => {
  const bizErr = new ApiError('media transfer failed', 400, '/v2/users/u/messages', 40034004);
  installFailingMediaGateway(bizErr);
  const notices: Array<{ text: string; messageId: string }> = [];
  let seq = 0;
  const ctx: DeliverContext = {
    qualifiedTarget: TARGET,
    accountId: ACCOUNT,
    replyToId: '',
    sendText: async (_to, text) => {
      const messageId = `notice-${++seq}`;
      notices.push({ text, messageId });
      return { messageId };
    },
    sendMedia: async () => ({ messageId: 'ctx-media' }),
  };

  let error: unknown;
  try {
    // 只有媒体、没有正文 ⇒ 失败提示是唯一送达的可见内容
    await deliverReply({ mediaUrl: DATA_URL }, { kind: 'final' }, ctx);
  } catch (err) {
    error = err;
  } finally {
    unregisterGateway(ACCOUNT);
  }

  assert.ok(error, '媒体失败必须以错误形式交给框架');
  assert.equal(wouldCoreRetry(error), false, '提示已送达 ⇒ 不能重试，否则提示被反复发送');
  assert.ok(isChannelPartialDeliveryError(error), '必须为部分投递错误');
  const noticeCalls = notices.filter((n) => n.text.includes('媒体发送失败'));
  assert.equal(noticeCalls.length, 1, '失败提示只发送一次');
  assert.ok(
    platformIds(error).includes(noticeCalls[0].messageId),
    `部分投递证据须保留已送达提示 id，实际 ${JSON.stringify(platformIds(error))}`,
  );
});

await test('发现3 守卫：媒体 not_dispatched + 失败提示也失败 ⇒ 平台拒绝后不可重试', async () => {
  const bizErr = new ApiError('media transfer failed', 400, '/v2/users/u/messages', 40034004);
  installFailingMediaGateway(bizErr);
  const ctx: DeliverContext = {
    qualifiedTarget: TARGET,
    accountId: ACCOUNT,
    replyToId: '',
    sendText: async () => ({
      error: 'notice rejected',
      failure: 'not_dispatched' as const,
      permanent: false,
      cause: bizErr,
    }),
    sendMedia: async () => ({ messageId: 'ctx-media' }),
  };

  let error: unknown;
  try {
    await deliverReply({ mediaUrl: DATA_URL }, { kind: 'final' }, ctx);
  } catch (err) {
    error = err;
  } finally {
    unregisterGateway(ACCOUNT);
  }

  assert.ok(error);
  assert.ok(error instanceof PlatformMessageNotDispatchedError, '什么都没送达 ⇒ 仍是未派发错误');
  assert.equal(wouldCoreRetry(error), false);
  assert.ok(!isChannelPartialDeliveryError(error), '无可见内容 ⇒ 不是部分投递');
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.error(`\n失败用例：\n${failedTests.map((t) => `  - ${t}`).join('\n')}`);
  process.exit(1);
}
