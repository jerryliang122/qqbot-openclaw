/**
 * 锚点死码兜底 + 「无 receivedAt 的重建」拒绝（PR-3 阶段 1 守卫）
 *
 * 钉住本阶段的三处行为：
 * 1. **40034036 是死锚点码**——2026-12-13 实测的群锚点过期码（T+61min 返回
 *    HTTP 400 / err_code 40034036）。此前集合里没有它 ⇒ 网关不判死 ⇒
 *    「剔除锚点 → 同内容转主动重发一次」的兜底链不启动，消息直接硬失败。
 * 2. **死锚点判定用鸭子类型**——跨模块实例时 `instanceof ApiError` 不可靠，
 *    网关改读 `bizCode` 字段；非 ApiError 形状但带死码的对象同样兜底。
 * 3. **缺 `receivedAt` 的重建被拒绝**（不再回落 `now+TTL`）——配额条目缺失
 *    且拿不到真实接收时刻时，拒绝重建（降级主动），不得给出超出平台真实
 *    窗口的 `expiresAt`。
 *
 * 运行方式: npx tsx tests/anchor-dead-fallback.test.ts
 */
import assert from 'node:assert/strict';
import { ApiError } from '@tencent-connect/qqbot-nodejs';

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

const { QQBotGateway } = await import('../src/gateway/qqbot-gateway.ts');
const {
  clearQuotaCache,
  checkPassiveReplyQuota,
  checkAndConsumePassiveReplyQuota,
  registerMsgIdWindow,
  __test_getQuotaCache,
  ANCHOR_DEAD_CODES,
} = await import('../src/features/quota-manager.ts');
const { cacheMsgId, clearMsgIdCache, peekMsgIdReceivedAt } =
  await import('../src/features/msgid-cache.ts');
const { _resetProactiveBudget, getProactiveUsage } =
  await import('../src/features/proactive-budget.ts');
const { reservePassiveReplyQuota } = await import('../src/features/passive-reserve.ts');

// ── 网关替身 ──

interface RecordedSend { kind: 'send' | 'sendText'; target: any; text?: string }

function makeGateway(botOverrides: {
  send?: (opts: any) => Promise<any>;
  sendText?: (target: any, text: string) => Promise<any>;
} = {}) {
  const recorded: RecordedSend[] = [];
  const account: any = { accountId: 'gwtest', appId: 'x', markdownSupport: true, config: {} };
  const gw: any = Object.create(QQBotGateway.prototype);
  gw.account = account;
  gw.log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
  gw.textTimeout = 5_000;
  gw.mediaTimeout = 5_000;
  gw.bot = {
    send: botOverrides.send ?? (async (opts: any) => {
      recorded.push({ kind: 'send', target: opts.target, text: opts.content ?? opts.markdown?.content });
      return { id: `out-${recorded.length}`, timestamp: Date.now() };
    }),
    sendText: botOverrides.sendText ?? (async (target: any, text: string) => {
      recorded.push({ kind: 'sendText', target, text });
      return { id: `out-${recorded.length}`, timestamp: Date.now() };
    }),
  };
  return { gw, recorded };
}

function apiError(bizCode: number, httpStatus = 400): ApiError {
  return new ApiError(
    `API Error [/v2/users/x/messages]: code=${bizCode}`,
    httpStatus,
    '/v2/users/x/messages',
    bizCode,
    'platform reject',
  );
}

group('死锚点码集合');

await test('ANCHOR_DEAD_CODES 含 40034036（2026-12-13 实测的群锚点过期码）', () => {
  assert.equal(ANCHOR_DEAD_CODES.has(40034036), true, '群锚点过期码必须判死');
  assert.equal(ANCHOR_DEAD_CODES.has(40034005), true, '旧文档口径的过期码保留');
  assert.equal(ANCHOR_DEAD_CODES.has(40034128), true, '历史事故码保留');
});

group('网关兜底链：死码 ⇒ 剔除锚点 + 同内容转主动重发一次');

for (const code of [40034036, 40034005, 40034128]) {
  await test(`${code} ⇒ 剔除锚点 + 主动重发一次（内容不变、计入每日预算）`, async () => {
    clearQuotaCache();
    _resetProactiveBudget();
    clearMsgIdCache('c2c', 'dead-code');
    cacheMsgId('c2c', 'dead-code', 'DC_M', { accountId: 'gwtest', receivedAt: Date.now() - 60_000 });

    const { gw, recorded } = makeGateway({
      send: async () => { throw apiError(code); },
    });
    const result = await gw.sendText(
      { scope: 'c2c', targetId: 'dead-code' }, 'must-deliver',
      { msgId: 'DC_M', msgSeq: 1 },
    );
    assert.ok(result.id, '兜底重发应成功');
    assert.equal(recorded.length, 1, '只重发一次');
    assert.equal(recorded[0]!.kind, 'sendText', '重发走主动通道');
    assert.equal(recorded[0]!.target.msgId, undefined, '重发不带 msg_id');
    assert.equal(recorded[0]!.text, 'must-deliver', '重发内容与原文一致');
    assert.equal(getProactiveUsage('gwtest').count, 1, '兜底重发计入每日主动预算');
    assert.equal(peekMsgIdReceivedAt('c2c', 'dead-code', 'DC_M'), undefined, '死锚点应剔除');
    assert.equal(
      checkPassiveReplyQuota({ accountId: 'gwtest', msgId: 'DC_M', scope: 'c2c' }),
      false,
      '死锚点应判死',
    );
  });
}

await test('鸭子类型：非 ApiError 形状但带死码的对象同样兜底（跨模块实例）', async () => {
  clearQuotaCache();
  _resetProactiveBudget();
  clearMsgIdCache('c2c', 'duck');
  cacheMsgId('c2c', 'duck', 'DUCK_M', { accountId: 'gwtest', receivedAt: Date.now() - 60_000 });

  // 模拟「另一个模块实例」的 ApiError：只有 bizCode 字段，没有 instanceof 关系
  const duckError = Object.assign(new Error('cross-instance api error'), { bizCode: 40034036 });
  const { gw, recorded } = makeGateway({ send: async () => { throw duckError; } });
  const result = await gw.sendText(
    { scope: 'c2c', targetId: 'duck' }, 'must-deliver',
    { msgId: 'DUCK_M', msgSeq: 1 },
  );
  assert.ok(result.id, '跨模块实例的死码同样应兜底');
  assert.equal(recorded.length, 1, '只重发一次');
  assert.equal(recorded[0]!.target.msgId, undefined, '重发不带 msg_id');
});

await test('非死码（400001）⇒ 不兜底、原错误上抛', async () => {
  clearQuotaCache();
  const { gw, recorded } = makeGateway({ send: async () => { throw apiError(400001); } });
  await assert.rejects(
    () => gw.sendText({ scope: 'c2c', targetId: 'not-dead' }, 'x', { msgId: 'ND_M', msgSeq: 1 }),
  );
  assert.equal(recorded.length, 0, '非死码不得转主动重发');
});

group('配额预留：缺 receivedAt 的重建被拒绝');

await test('配额层：条目缺失 + 无 receivedAt ⇒ 拒绝（不回落 now+TTL）', () => {
  clearQuotaCache();
  const accountId = 'no-received-at';
  const res = checkAndConsumePassiveReplyQuota({ accountId, msgId: 'NR_M', scope: 'c2c' });
  assert.equal(res.canReply, false, '无 receivedAt ⇒ 拒绝重建');
  assert.equal(
    __test_getQuotaCache().get(`${accountId}:c2c:NR_M`),
    undefined,
    '被拒绝的重建不得留下配额条目',
  );
});

await test('配额层：条目缺失 + receivedAt 在窗口内 ⇒ 诚实重建（放行）', () => {
  clearQuotaCache();
  const accountId = 'with-received-at';
  const res = checkAndConsumePassiveReplyQuota({
    accountId,
    msgId: 'WR_M',
    scope: 'c2c',
    receivedAt: Date.now() - 30 * 60_000,
  });
  assert.equal(res.canReply, true, '有真实接收时刻 ⇒ 诚实重建并放行');
  const entry = __test_getQuotaCache().get(`${accountId}:c2c:WR_M`);
  assert.ok(entry);
  assert.ok(
    entry!.expiresAt <= Date.now() + 31 * 60_000,
    '窗口起点必须是真实接收时刻（不得是「此刻 + TTL」）',
  );
});

await test('统一入口：msgid-cache 有登记 ⇒ 自动补齐 receivedAt（被动放行）', () => {
  clearQuotaCache();
  clearMsgIdCache('c2c', 'reserve-u1');
  cacheMsgId('c2c', 'reserve-u1', 'RS_M', { accountId: 'rsacct', receivedAt: Date.now() - 10_000 });
  const res = reservePassiveReplyQuota({
    accountId: 'rsacct',
    msgId: 'RS_M',
    scope: 'c2c',
    targetId: 'reserve-u1',
  });
  assert.equal(res.canReply, true, '登记过接收时刻 ⇒ 被动放行');
  assert.equal(res.msgId, 'RS_M');
});

await test('统一入口：登记表也没有 ⇒ 拒绝重建（降级主动）', () => {
  clearQuotaCache();
  clearMsgIdCache('c2c', 'reserve-u2');
  const res = reservePassiveReplyQuota({
    accountId: 'rsacct',
    msgId: 'RS_MISSING',
    scope: 'c2c',
    targetId: 'reserve-u2',
  });
  assert.equal(res.canReply, false, '既无配额条目也无接收时刻 ⇒ 拒绝');
  assert.equal(res.msgId, undefined, '不得挂锚点');
});

await test('统一入口：无锚点 ⇒ 不消耗配额（主动车道）', () => {
  clearQuotaCache();
  const res = reservePassiveReplyQuota({ accountId: 'rsacct', msgId: '', scope: 'c2c' });
  assert.equal(res.canReply, false);
  assert.equal(__test_getQuotaCache().size, 0, '主动车道不产生配额条目');
});

await test('统一入口：quotaReserved ⇒ 透传已发好的 seq，不重复计数', () => {
  clearQuotaCache();
  registerMsgIdWindow({ accountId: 'rsacct', msgId: 'QR_M', scope: 'c2c', receivedAt: Date.now() });
  const res = reservePassiveReplyQuota({
    accountId: 'rsacct',
    msgId: 'QR_M',
    scope: 'c2c',
    quotaReserved: true,
    msgSeq: 7,
  });
  assert.equal(res.canReply, true);
  assert.equal(res.msgSeq, 7, 'seq 原样透传');
  const entry = __test_getQuotaCache().get('rsacct:c2c:QR_M');
  assert.equal(entry!.count, 0, 'quotaReserved 不得重复计数');
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.error(`\n失败用例：\n${failedTests.map((t) => `  - ${t}`).join('\n')}`);
  process.exit(1);
}
