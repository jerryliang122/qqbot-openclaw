/**
 * 2xx 里的 error body（HTTP 201/202）—— 不得当普通成功（PR-3 阶段 2）
 *
 * 官方《API 调用指南》HTTP 状态码表：
 * > 201, 202：异步操作成功，虽然说成功，但是会返回一个 error body，需要特殊处理
 *
 * ⚠️ QQ SDK 的 `ApiClient.request` **只回传解析后的 body、不暴露 HTTP 状态码**
 * （只有非 2xx 才抛 `ApiError`）⇒ 201/202 的 error body 会被当成「成功响应」
 * 交给上层：消息其实没投递，插件却报成功（用户什么都没收到，框架却记成
 * 已投递）。
 *
 * 本文件钉住网关侧的处理：body 形如 error body（带业务错误码、没有消息 id）
 * ⇒ 抛 `ApiError(202)` ⇒ send-failure 的三态分类判 `dispatched`
 * （**明确已受理、不可重试**）——既不当普通成功，也不当可重试的失败。
 *
 * 运行方式: npx tsx tests/send-async-error-body.test.ts
 */
import assert from 'node:assert/strict';
import { ApiError } from '@tencent-connect/qqbot-nodejs';
import { QQBotGateway } from '../src/gateway/qqbot-gateway.ts';
import { classifySendFailure } from '../src/outbound/send-failure.ts';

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

/** 真网关原型 + 假 bot：让 bot.send 回指定的响应体 */
function makeGateway(response: unknown) {
  const account: any = { accountId: 'async-test', appId: 'x', markdownSupport: true, config: {} };
  const gw: any = Object.create(QQBotGateway.prototype);
  gw.account = account;
  gw.log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
  gw.textTimeout = 5_000;
  gw.mediaTimeout = 5_000;
  gw.bot = {
    send: async () => response,
    sendText: async () => response,
  };
  return gw;
}

group('2xx error body ⇒ 抛错并归类为「明确已发出」（不可重试）');

await test('body 带 err_code 且无消息 id ⇒ 抛 ApiError(202) ⇒ dispatched', async () => {
  const gw = makeGateway({ err_code: 304024, message: '回复消息异步调用成功，等待人工审核' });
  let thrown: unknown;
  try {
    await gw.sendText({ scope: 'c2c', targetId: 'u1' }, 'hi');
  } catch (err) {
    thrown = err;
  }
  assert.ok(thrown instanceof ApiError, 'error body 必须抛错（不能当成功返回）');
  assert.equal((thrown as ApiError).httpStatus, 202, '按 202（异步受理）构造');
  assert.equal((thrown as ApiError).bizCode, 304024, '业务码必须保留（供分类与排障）');
  const classified = classifySendFailure(thrown);
  assert.equal(classified.failure, 'dispatched', '平台已受理 ⇒ 明确已发出 ⇒ 不可重试');
});

await test('body 带 code（无 err_code）同样识别为 error body', async () => {
  const gw = makeGateway({ code: 40034006, message: '消息内容违规' });
  let thrown: unknown;
  try {
    await gw.sendText({ scope: 'c2c', targetId: 'u1' }, 'hi');
  } catch (err) {
    thrown = err;
  }
  assert.ok(thrown instanceof ApiError);
  assert.equal((thrown as ApiError).bizCode, 40034006);
});

group('正常成功体不受影响');

await test('正常成功体（有消息 id）⇒ 不抛错', async () => {
  const gw = makeGateway({ id: 'MSG_1', timestamp: '2026-12-13T10:00:00+08:00' });
  const result = await gw.sendText({ scope: 'c2c', targetId: 'u1' }, 'hi');
  assert.equal(result.id, 'MSG_1');
});

await test('成功体带 err_code=0 ⇒ 不抛错（官方：成功时 err_code 为 0）', async () => {
  const gw = makeGateway({ id: 'MSG_2', timestamp: '2026-12-13T10:00:00+08:00', err_code: 0 });
  const result = await gw.sendText({ scope: 'c2c', targetId: 'u1' }, 'hi');
  assert.equal(result.id, 'MSG_2');
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.error(`\n失败用例：\n${failedTests.map((t) => `  - ${t}`).join('\n')}`);
  process.exit(1);
}
