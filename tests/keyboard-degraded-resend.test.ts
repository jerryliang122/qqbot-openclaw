/**
 * 键盘拒收的降级重发门槛与新 msg_seq（PR-3 阶段 2）
 *
 * 原实现（阶段 2 之前）的两个缺陷：
 * ① **对任何异常都降级**（含超时）：失败结果不明时消息可能已经送出，降级重发
 *    = 用户收到两条；
 * ② **用同一个 msg_seq 重发**：探针实测相同 msg_id + msg_seq 重发必然返回
 *    40054005「消息被去重」——这条兜底路径每次都自造一次平台拒绝，从未真正
 *    成功过（而且首次发送其实成功时，插件还会把「已送达」报成失败）。
 *
 * 现在的两个门槛：
 * ① 只在「确定没发出去」（`not_dispatched`，send-failure 三态分类）时降级；
 * ② 降级重发走 `reservePassiveReplyQuota` 发**新 msg_seq**。
 *
 * 运行方式: npx tsx tests/keyboard-degraded-resend.test.ts
 */
import assert from 'node:assert/strict';
import { ApiError } from '@tencent-connect/qqbot-nodejs';
import { QQBotGateway } from '../src/gateway/qqbot-gateway.ts';
import { clearQuotaCache, registerMsgIdWindow, checkAndConsumePassiveReplyQuota, invalidateMsgIdQuota } from '../src/features/quota-manager.ts';
import { cacheMsgId, clearMsgIdCache } from '../src/features/msgid-cache.ts';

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

const ACCOUNT_ID = 'kb-acct';
const KEYBOARD = { content: { rows: [{ buttons: [{ id: 'b1', render_data: { label: '确定', visited_label: '已确定', style: 1 as const }, action: { type: 1 as const, data: 'x', permission: { type: 2 as const } } }] }] } };

interface Attempt {
  seq: number | undefined;
  keyboard: boolean;
}

/** 真网关原型 + 假 bot：按脚本依次返回 / 抛错，并记录每次发送的 msg_seq 与是否带键盘 */
function makeGateway(script: Array<{ result?: any; error?: unknown }>) {
  const attempts: Attempt[] = [];
  const account: any = { accountId: ACCOUNT_ID, appId: 'x', markdownSupport: true, config: {} };
  const gw: any = Object.create(QQBotGateway.prototype);
  gw.account = account;
  gw.log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
  gw.textTimeout = 5_000;
  gw.mediaTimeout = 5_000;
  let i = 0;
  gw.bot = {
    send: async (opts: any) => {
      const step = script[Math.min(i, script.length - 1)]!;
      i++;
      attempts.push({ seq: opts?.extra?.msg_seq, keyboard: !!opts?.keyboard });
      if (step.error !== undefined) throw step.error;
      return step.result;
    },
    sendText: async () => ({ id: 'x' }),
  };
  return { gw, attempts };
}

async function sendWithKeyboard(gw: any): Promise<{ thrown: unknown; result: any }> {
  let thrown: unknown;
  let result: any;
  try {
    result = await gw.sendText({ scope: 'c2c', targetId: 'kb-u1' }, '正文', { msgId: 'KB_M', msgSeq: 1, keyboard: KEYBOARD });
  } catch (err) {
    thrown = err;
  }
  return { thrown, result };
}

group('keyboard 拒收（确定没发出去）⇒ 降级重发，且用新 msg_seq');

await test('首次业务拒绝（40034029 键盘超限）⇒ 降级重发成功，seq 前进', async () => {
  clearQuotaCache();
  clearMsgIdCache('c2c', 'kb-u1');
  const receivedAt = Date.now() - 1000;
  cacheMsgId('c2c', 'kb-u1', 'KB_M', { accountId: ACCOUNT_ID, receivedAt });
  registerMsgIdWindow({ accountId: ACCOUNT_ID, msgId: 'KB_M', scope: 'c2c', receivedAt });

  // 生产等价形态：首次发送的 msg_seq 已由预留层发好（outbound-service →
  // reservePassiveReplyQuota ⇒ seq=1）。网关测试直接驱动 sendText，这里
  // 手动补一次消耗把 seq 推到 1。
  const first = checkAndConsumePassiveReplyQuota({ accountId: ACCOUNT_ID, msgId: 'KB_M', scope: 'c2c' });
  assert.equal(first.seq, 1, '前置：首次发送的 seq=1');

  const { gw, attempts } = makeGateway([
    { error: new ApiError('键盘超限', 400, '/v2/users/u/messages', 40034029) },
    { result: { id: 'out-2', timestamp: Date.now() } },
  ]);
  const { thrown, result } = await sendWithKeyboard(gw);

  assert.equal(thrown, undefined, '降级重发成功 ⇒ 不抛错');
  assert.equal(result.id, 'out-2');
  assert.equal(attempts.length, 2, `应恰好发送两次（原发 + 降级），实际 ${attempts.length}`);
  assert.equal(attempts[0]!.seq, 1, '首次发送用调用方发好的 seq');
  assert.equal(attempts[1]!.seq, 2, `降级重发必须用新 msg_seq（相同 msg_id+msg_seq 必吃 40054005），实际 ${attempts[1]!.seq}`);
  assert.equal(attempts[1]!.keyboard, false, '降级重发不带键盘');
});

group('结果不明 / 明确已发出 ⇒ 不降级（防重复投递）');

await test('首次超时（结果不明）⇒ 不降级、原错误上抛', async () => {
  clearQuotaCache();
  const { gw, attempts } = makeGateway([
    { error: new Error('出站超时: sendText (5000ms)') },
    { result: { id: 'should-not-happen' } },
  ]);
  const { thrown } = await sendWithKeyboard(gw);
  assert.ok(thrown, '结果不明的失败必须上抛（不得降级重发）');
  assert.equal(attempts.length, 1, `不得降级重发，实际发送 ${attempts.length} 次`);
});

await test('首次 msg_seq 去重（40054005，明确已发出）⇒ 不降级', async () => {
  clearQuotaCache();
  const { gw, attempts } = makeGateway([
    { error: new ApiError('消息被去重', 400, '/v2/users/u/messages', 40054005) },
    { result: { id: 'should-not-happen' } },
  ]);
  const { thrown } = await sendWithKeyboard(gw);
  assert.ok(thrown, '明确已发出的失败必须上抛');
  assert.equal(attempts.length, 1, '不得降级重发');
});

await test('首次网络错（httpStatus=0，结果不明）⇒ 不降级', async () => {
  clearQuotaCache();
  const { gw, attempts } = makeGateway([
    { error: new ApiError('Network error', 0, '/v2/users/u/messages') },
    { result: { id: 'should-not-happen' } },
  ]);
  const { thrown } = await sendWithKeyboard(gw);
  assert.ok(thrown);
  assert.equal(attempts.length, 1);
});

group('锚点不可用 ⇒ 不降级（不做无锚点的主动降级）');

await test('锚点判死后 keyboard 被拒 ⇒ 不降级重发', async () => {
  clearQuotaCache();
  const receivedAt = Date.now() - 1000;
  registerMsgIdWindow({ accountId: ACCOUNT_ID, msgId: 'KB_DEAD', scope: 'c2c', receivedAt });
  // 先判死
  invalidateMsgIdQuota({ accountId: ACCOUNT_ID, msgId: 'KB_DEAD', scope: 'c2c' });

  const { gw, attempts } = makeGateway([
    { error: new ApiError('键盘超限', 400, '/v2/users/u/messages', 40034029) },
    { result: { id: 'should-not-happen' } },
  ]);
  let thrown: unknown;
  try {
    await gw.sendText({ scope: 'c2c', targetId: 'kb-u1' }, '正文', { msgId: 'KB_DEAD', msgSeq: 1, keyboard: KEYBOARD });
  } catch (err) {
    thrown = err;
  }
  assert.ok(thrown, '锚点不可用 ⇒ 不降级，按原错误上抛');
  assert.equal(attempts.length, 1);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.error(`\n失败用例：\n${failedTests.map((t) => `  - ${t}`).join('\n')}`);
  process.exit(1);
}
