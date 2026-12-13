/**
 * 出站失败语义回归测试（issue #194）
 *
 * 背景：发送失败此前被吞成返回值再抛成裸 `Error`，core 无法区分
 * - 「确定没发出去（可安全重试）」
 * - 「发出去了但结果不明（不可重试）」
 *
 * durable 投递路径一开，这个区分直接决定 core 的 durable 队列会���会
 * **反复重试注定失败的发送**（或把本该重试的发送丢掉）。
 *
 * 本测试锁定三条线：
 * 1. `classifySendFailure` 的分类口径（三态：明确没发 / 明确已发出 / 结果不明；
 *    按错误码白名单判定，未登记的业务码保守按「结果不明」）；
 * 2. 抛错层：确定没发 ⇒ `PlatformMessageNotDispatchedError`（永久拒绝再带
 *    `retryable: false`）；已发出 / 结果不明 ⇒ **原样抛**，绝不标 not_dispatched；
 * 3. 部分投递：已发出部分内容后失败 ⇒ `createChannelPartialDeliveryError`，
 *    且已接受的消息 id 留在证据里。
 *
 * 运行方式：npx tsx tests/send-failure-semantics.test.ts
 */

import assert from 'node:assert';
import { ApiError } from '@tencent-connect/qqbot-nodejs';
import { PlatformMessageNotDispatchedError } from 'openclaw/plugin-sdk/error-runtime';
import { isChannelPartialDeliveryError } from 'openclaw/plugin-sdk/channel-inbound';
import { createChannelDeliveryAccumulator } from 'openclaw/plugin-sdk/channel-outbound';
import { classifySendFailure, permanentLocalRejection } from '../src/outbound/send-failure.js';
import { createQQBotChannelOutbound } from '../src/outbound-adapter.js';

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

const CFG = {} as never;

async function main() {
  console.log('\n=== 出站失败语义（issue #194）===\n');

  // ── 1. 分类口径 ────────────────────────────────────────────────────

  await test('平台业务拒绝（白名单业务码）⇒ 确定没发出去', () => {
    const err = new ApiError('invalid markdown', 400, '/v2/users/u/messages', 40034011);
    const verdict = classifySendFailure(err);
    assert.strictEqual(verdict.failure, 'not_dispatched');
    assert.strictEqual(verdict.permanent, false, '平台业务拒绝不是「本地永久拒绝」——平台可能只是临时限流');
    assert.strictEqual(verdict.cause, err, '原始 cause 必须保留');
  });

  await test('HTTP 4xx（无 bizCode）⇒ 确定没发出去', () => {
    const verdict = classifySendFailure(new ApiError('bad request', 400, '/v2/users/u/messages'));
    assert.strictEqual(verdict.failure, 'not_dispatched');
  });

  await test('网络错误（httpStatus=0）⇒ 结果不明（不得重试）', () => {
    const verdict = classifySendFailure(new ApiError('socket hang up', 0, '/v2/users/u/messages'));
    assert.strictEqual(
      verdict.failure,
      'unknown',
      '网络中断时消息可能已在平台侧创建 ⇒ 标 not_dispatched 会让 core 重试 ⇒ 用户收两条',
    );
  });

  await test('服务端错误（5xx）⇒ 结果不明（不得重试）', () => {
    const verdict = classifySendFailure(new ApiError('bad gateway', 502, '/v2/users/u/messages'));
    assert.strictEqual(verdict.failure, 'unknown');
  });

  await test('5xx 带业务码 ⇒ 仍是结果不明（不得重试）', () => {
    // 阶段 2 修掉的冲突：旧实现「见 bizCode 即 not_dispatched」⇒ 服务端错误
    // 被判「没发出去」⇒ core 盲重投 ⇒ 用户收到两条。
    const verdict = classifySendFailure(new ApiError('server error', 500, '/v2/users/u/messages', 40034005));
    assert.strictEqual(
      verdict.failure,
      'unknown',
      '5xx 时消息可能已在平台侧创建 ⇒ 不能按业务码判「没发出去」',
    );
  });

  await test('HTTP 201/202（异步受理但回 error body）⇒ 明确已发出（不可重试）', () => {
    for (const status of [201, 202]) {
      const verdict = classifySendFailure(new ApiError('async accepted', status, '/v2/users/u/messages'));
      assert.strictEqual(
        verdict.failure,
        'dispatched',
        `HTTP ${status}：官方定义为「异步操作成功但回 error body」⇒ 平台已受理，不能当成功也不能当失败重试`,
      );
    }
  });

  await test('HTTP 204（成功但无包体）⇒ 明确已发出（不可重试）', () => {
    const verdict = classifySendFailure(new ApiError('no content', 204, '/v2/users/u/messages'));
    assert.strictEqual(verdict.failure, 'dispatched');
  });

  await test('审核码（304024 回复消息异步成功，等待人工审核）⇒ 明确已发出', () => {
    const verdict = classifySendFailure(new ApiError('pending review', 400, '/v2/users/u/messages', 304024));
    assert.strictEqual(verdict.failure, 'dispatched', '平台已受理（待人工审核）⇒ 重试＝重复投递');
  });

  await test('去重码（40054005）⇒ 明确已发出（该 msg_seq 对应的消息此前已创建）', () => {
    const verdict = classifySendFailure(new ApiError('duplicated', 400, '/v2/users/u/messages', 40054005));
    assert.strictEqual(verdict.failure, 'dispatched');
  });

  await test('安全打击码（40034006 消息内容违规）⇒ 明确没发出去（可安全重试）', () => {
    const verdict = classifySendFailure(new ApiError('content violation', 400, '/v2/users/u/messages', 40034006));
    assert.strictEqual(verdict.failure, 'not_dispatched', '消息被拦截、未创建 ⇒ 重试不会重复投递');
  });

  await test('探针实测过期码（40034036，不在官方错误码表）⇒ 明确没发出去', () => {
    // 2026-12-13 探针：群锚点 T+61min 返回 HTTP 400 / err_code 40034036
    // （「回复的msgid已经过期」）。该码不在当前官方错误码表里，但平台确实在
    // 业务层拒绝、消息未创建 ⇒ 不能因「未登记」被保守地判成结果不明。
    const verdict = classifySendFailure(new ApiError('msg_id expired', 400, '/v2/groups/g/messages', 40034036));
    assert.strictEqual(verdict.failure, 'not_dispatched');
  });

  await test('未登记的业务码 ⇒ 结果不明（不盲目重试）', () => {
    const verdict = classifySendFailure(new ApiError('brand new code', 400, '/v2/users/u/messages', 99999999));
    assert.strictEqual(
      verdict.failure,
      'unknown',
      '未登记码保守按「结果不明」：宁可少重试，不可重复投递（补进白名单即可改判）',
    );
  });

  await test('非 ApiError ⇒ 结果不明（保守）', () => {
    const verdict = classifySendFailure(new Error('boom'));
    assert.strictEqual(verdict.failure, 'unknown');
  });

  await test('本地预检拒绝 ⇒ 确定没发出去 + 永久', () => {
    const verdict = permanentLocalRejection('Bot "default" not running');
    assert.strictEqual(verdict.failure, 'not_dispatched');
    assert.strictEqual(verdict.permanent, true);
  });

  // ── 2. 抛错层 ──────────────────────────────────────────────────────

  await test('确定没发出去（永久预检拒绝）⇒ PlatformMessageNotDispatchedError(retryable:false)', async () => {
    const outbound = createQQBotChannelOutbound({
      sendText: async () => ({
        error: 'Bot "default" not running',
        failure: 'not_dispatched' as const,
        permanent: true,
        cause: new Error('Bot "default" not running'),
      }),
    });
    let caught: unknown;
    try {
      await outbound.sendText({ to: 'qqbot:c2c:u1', text: 'hi', cfg: CFG });
    } catch (err) {
      caught = err;
    }
    assert.ok(
      caught instanceof PlatformMessageNotDispatchedError,
      '本地预检拒绝必须抛 PlatformMessageNotDispatchedError，core 据此判定「未派发」',
    );
    assert.strictEqual(
      (caught as PlatformMessageNotDispatchedError).retryable,
      false,
      '永久性本地预检拒绝 ⇒ retryable:false ⇒ core 不再重试注定失败的发送',
    );
    assert.ok((caught as PlatformMessageNotDispatchedError).cause instanceof Error, '原始 cause 必须保留');
  });

  await test('确定没发出去（平台业务拒绝）⇒ PlatformMessageNotDispatchedError(retryable:true)', async () => {
    const bizErr = new ApiError('invalid markdown', 400, '/v2/users/u/messages', 40034011);
    const outbound = createQQBotChannelOutbound({
      sendText: async () => ({
        error: bizErr.message,
        failure: 'not_dispatched' as const,
        permanent: false,
        cause: bizErr,
      }),
    });
    let caught: unknown;
    try {
      await outbound.sendText({ to: 'qqbot:c2c:u1', text: 'hi', cfg: CFG });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof PlatformMessageNotDispatchedError);
    assert.strictEqual(
      (caught as PlatformMessageNotDispatchedError).retryable,
      true,
      '平台业务拒绝 ≠ 本地永久拒绝 ⇒ 仍可重试',
    );
    assert.strictEqual((caught as PlatformMessageNotDispatchedError).cause, bizErr, 'cause 必须是原始 ApiError');
  });

  await test('结果不明 ⇒ 原样抛原始错误（绝不标 not_dispatched）', async () => {
    const netErr = new ApiError('socket hang up', 0, '/v2/users/u/messages');
    const outbound = createQQBotChannelOutbound({
      sendText: async () => ({
        error: netErr.message,
        failure: 'unknown' as const,
        permanent: false,
        cause: netErr,
      }),
    });
    let caught: unknown;
    try {
      await outbound.sendText({ to: 'qqbot:c2c:u1', text: 'hi', cfg: CFG });
    } catch (err) {
      caught = err;
    }
    assert.ok(
      !(caught instanceof PlatformMessageNotDispatchedError),
      '结果不明不能标 not_dispatched——core 会据此重试，用户可能收到两条一样的消息',
    );
    assert.strictEqual(caught, netErr, '原始错误（含 bizCode / httpStatus）必须原样抛出');
  });

  await test('明确已发出（平台已受理）⇒ 原样抛原始错误（不可重试）', async () => {
    const dispatchedErr = new ApiError('async accepted', 202, '/v2/users/u/messages', 304024);
    const outbound = createQQBotChannelOutbound({
      sendText: async () => ({
        error: dispatchedErr.message,
        failure: 'dispatched' as const,
        permanent: false,
        cause: dispatchedErr,
      }),
    });
    let caught: unknown;
    try {
      await outbound.sendText({ to: 'qqbot:c2c:u1', text: 'hi', cfg: CFG });
    } catch (err) {
      caught = err;
    }
    assert.ok(
      !(caught instanceof PlatformMessageNotDispatchedError),
      '明确已发出的失败不能标 not_dispatched——core 会据此重投，用户会收到两条',
    );
    assert.strictEqual(caught, dispatchedErr, '原始错误必须原样抛出');
  });

  await test('账号未运行（真实链路）⇒ 永久性未派发错误', async () => {
    // 不注册任何 gateway ⇒ resolveGatewayForSend miss ⇒ 本地预检拒绝
    const outbound = createQQBotChannelOutbound();
    let caught: unknown;
    try {
      await outbound.sendText({
        to: 'qqbot:c2c:0123456789abcdef0123456789abcdef',
        text: 'hi',
        accountId: 'definitely-not-running',
        cfg: CFG,
      });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof PlatformMessageNotDispatchedError);
    assert.strictEqual(
      (caught as PlatformMessageNotDispatchedError).retryable,
      false,
      '账号未运行是永久性本地预检拒绝 ⇒ 不重试',
    );
  });

  // ── 3. 部分投递 ────────────────────────────────────────────────────

  await test('部分投递错误保留已接受的消息 id（SDK 语义）', () => {
    const accumulator = createChannelDeliveryAccumulator({ kind: 'media' });
    accumulator.add({ channel: 'qqbot', messageId: 'media-1' });
    const err = accumulator.partialError(new Error('media 2 failed'));
    assert.ok(
      isChannelPartialDeliveryError(err),
      '部分投递错误必须能被 core 的 isChannelPartialDeliveryError 识别',
    );
    const envelope = err as { deliveryResult?: { receipt?: { platformMessageIds?: string[] } } };
    assert.deepStrictEqual(
      envelope.deliveryResult?.receipt?.platformMessageIds,
      ['media-1'],
      '已接受的消息 id 必须留在证据里（core 据此记 partial_failed）',
    );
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
