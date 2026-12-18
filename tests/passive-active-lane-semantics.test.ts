/**
 * 两车道失败语义对照表（PR-3 阶段 0 基线）
 *
 * 「两条车道」= 被动车道（挂 msg_id 的回复）与主动车道（不带 msg_id 的
 * 主动发送）。二者的失败语义**不同**，且差异散落在网关 / 配额 / 预算三处。
 * 本文件把差异钉成一张对照表，作为阶段 1「等价收敛」的判据：
 * 收敛后这张表必须逐格不变（除阶段 1 明确标注的两处行为修正）。
 *
 * 对照维度（每种失败形态 × 两条车道）：
 * - 平台侧实际发出的请求次数（被动失败后是否转主动重发一次）
 * - 错误是否上抛、上抛的是哪个错误
 * - 配额记账（count / seq）
 * - 锚点状态（是否被剔除、是否判死）
 * - 每日主动预算计数
 * - 失败分类（not_dispatched / dispatched / unknown，issue #194；PR-3 阶段 2 改三态）
 *
 * ⚠️ 阶段 0 不写死「死锚点码集合」的具体内容：PR-3 阶段 1 会把 2026-12-13
 * 实测到的群锚点过期码 40034036 补进集合——本文件只钉「命中的码走兜底、
 * 未命中的码不走兜底」这条**规则**，不钉集合成员。
 *
 * 运行方式: npx tsx tests/passive-active-lane-semantics.test.ts
 */
import assert from 'node:assert/strict';
import { ApiError } from '@tencent-connect/qqbot-nodejs';
import { PlatformMessageNotDispatchedError } from 'openclaw/plugin-sdk/error-runtime';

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

// ── 真实模块 ──

const { QQBotGateway } = await import('../src/gateway/qqbot-gateway.ts');
const { clearQuotaCache, checkPassiveReplyQuota, __test_getQuotaCache } =
  await import('../src/features/quota-manager.ts');
const { cacheMsgId, clearMsgIdCache, peekMsgIdReceivedAt } =
  await import('../src/features/msgid-cache.ts');
const { registerMsgIdWindow } = await import('../src/features/quota-manager.ts');
const { _resetProactiveBudget, getProactiveUsage } =
  await import('../src/features/proactive-budget.ts');
const { registerGateway, unregisterGateway, sendText: serviceSendText } =
  await import('../src/outbound/outbound-service.ts');
const { classifySendFailure } = await import('../src/outbound/send-failure.ts');

// ── 网关替身（真实 QQBotGateway 原型 + mock bot）──

interface RecordedSend {
  kind: 'send' | 'sendText';
  target: any;
  text?: string;
  extra?: any;
}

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
      recorded.push({ kind: 'send', target: opts.target, text: opts.content ?? opts.markdown?.content, extra: opts.extra });
      return { id: `out-${recorded.length}`, timestamp: Date.now() };
    }),
    sendText: botOverrides.sendText ?? (async (target: any, text: string) => {
      recorded.push({ kind: 'sendText', target, text });
      return { id: `out-${recorded.length}`, timestamp: Date.now() };
    }),
  };
  return { gw, recorded, account };
}

// ── 失败形态矩阵 ──

function apiError(bizCode: number | undefined, httpStatus: number): ApiError {
  return new ApiError(
    `API Error [/v2/users/x/messages]: code=${bizCode ?? 'none'} status=${httpStatus}`,
    httpStatus,
    '/v2/users/x/messages',
    bizCode,
    'platform reject',
  );
}

interface FailureShape {
  name: string;
  make: () => unknown;
  /** 是否属于「锚点已死」业务码（死锚点兜底链会启动） */
  deadAnchor: boolean;
  /** 失败分类（issue #194；PR-3 阶段 2 改三态） */
  failure: 'not_dispatched' | 'dispatched' | 'unknown';
}

const FAILURE_SHAPES: FailureShape[] = [
  {
    name: '平台死锚点码（40034005：msg_id 已过期）',
    make: () => apiError(40034005, 400),
    deadAnchor: true,
    failure: 'not_dispatched',
  },
  {
    name: '平台其他业务码（40054007：消息长度超限）',
    make: () => apiError(40054007, 400),
    deadAnchor: false,
    failure: 'not_dispatched',
  },
  {
    name: 'HTTP 4xx 无业务码',
    make: () => apiError(undefined, 403),
    deadAnchor: false,
    failure: 'not_dispatched',
  },
  {
    name: 'HTTP 201/202（异步受理但回 error body）',
    make: () => apiError(undefined, 202),
    deadAnchor: false,
    failure: 'dispatched',
  },
  {
    name: 'HTTP 204（成功但无包体）',
    make: () => apiError(undefined, 204),
    deadAnchor: false,
    failure: 'dispatched',
  },
  {
    name: '未登记的业务码（保守按结果不明）',
    make: () => apiError(99999999, 400),
    deadAnchor: false,
    failure: 'unknown',
  },
  {
    name: '网络/超时（httpStatus=0，结果不明）',
    make: () => apiError(undefined, 0),
    deadAnchor: false,
    failure: 'unknown',
  },
  {
    name: '服务端错误（5xx，结果不明）',
    make: () => apiError(undefined, 500),
    deadAnchor: false,
    failure: 'unknown',
  },
  {
    name: '5xx 带业务码（仍是结果不明）',
    make: () => apiError(40054007, 500),
    deadAnchor: false,
    failure: 'unknown',
  },
  {
    name: '非 ApiError（普通 Error）',
    make: () => new Error('boom'),
    deadAnchor: false,
    failure: 'unknown',
  },
];

group('失败形态矩阵（分类口径，两车道一致）');

for (const shape of FAILURE_SHAPES) {
  await test(`${shape.name} ⇒ classifySendFailure = ${shape.failure}`, () => {
    const classified = classifySendFailure(shape.make());
    assert.equal(classified.failure, shape.failure);
    assert.equal(classified.permanent, shape.failure === 'not_dispatched');
  });
}

group('对照表：被动车道（挂 msg_id）');

for (const shape of FAILURE_SHAPES) {
  await test(`被动 · ${shape.name} ⇒ ${shape.deadAnchor ? '剔除锚点 + 同内容转主动重发一次' : '原错误上抛、不重发'}`, async () => {
    clearQuotaCache();
    clearMsgIdCache('c2c', 'lane-p');
    const receivedAt = Date.now() - 60_000;
    cacheMsgId('c2c', 'lane-p', 'LANE_M', { accountId: 'gwtest', receivedAt });

    let thrown: unknown;
    const { gw, recorded } = makeGateway({
      send: async () => { throw shape.make(); },
      sendText: async (target: any, text: string) => {
        recorded.push({ kind: 'sendText', target, text });
        return { id: `out-${recorded.length}`, timestamp: Date.now() };
      },
    });

    try {
      await gw.sendText({ scope: 'c2c', targetId: 'lane-p' }, 'payload', { msgId: 'LANE_M', msgSeq: 1 });
    } catch (err) {
      thrown = err;
    }

    if (shape.deadAnchor) {
      assert.equal(thrown, undefined, '死锚点兜底应重发成功 ⇒ 不抛错');
      assert.equal(recorded.length, 1, '被动失败后只应有一次主动重发');
      assert.equal(recorded[0]!.kind, 'sendText', '重发走主动通道');
      assert.equal(recorded[0]!.target.msgId, undefined, '重发不带 msg_id');
      assert.equal(recorded[0]!.text, 'payload', '重发内容与原文一致');
      assert.equal(
        peekMsgIdReceivedAt('c2c', 'lane-p', 'LANE_M'),
        undefined,
        '死锚点应从登记表剔除',
      );
      assert.equal(
        checkPassiveReplyQuota({ accountId: 'gwtest', msgId: 'LANE_M', scope: 'c2c' }),
        false,
        '死锚点应判死',
      );
    } else {
      assert.ok(thrown, '非死锚点失败必须原错误上抛');
      assert.equal(recorded.length, 0, '不得转主动重发（重发会重复投递）');
      assert.equal(
        peekMsgIdReceivedAt('c2c', 'lane-p', 'LANE_M'),
        receivedAt,
        '非死锚点失败不得剔除锚点',
      );
    }
  });
}

group('对照表：主动车道（不带 msg_id）');

for (const shape of FAILURE_SHAPES) {
  await test(`主动 · ${shape.name} ⇒ 原错误上抛、绝不重发`, async () => {
    clearQuotaCache();
    _resetProactiveBudget();
    const { gw, recorded } = makeGateway({
      sendText: async () => { throw shape.make(); },
    });

    let thrown: unknown;
    try {
      await gw.sendText({ scope: 'c2c', targetId: 'lane-a' }, 'payload');
    } catch (err) {
      thrown = err;
    }

    assert.ok(thrown, '主动车道失败必须原错误上抛');
    assert.equal(recorded.length, 0, '主动车道没有任何兜底重发');
    assert.equal(
      getProactiveUsage('gwtest').count,
      1,
      '主动车道的预算计数发生在**发送前**、失败不回退 ⇒ 失败也烧掉一条主动预算' +
        '（与被动车道「失败回滚观测计数」的口径不同）',
    );
  });
}

group('对照表：配额记账（被动消耗 + seq 发号 vs 主动零记账）');

await test('被动车道：消耗 count + 发号 seq；失败时回滚 count、seq 不回退', async () => {
  clearQuotaCache();
  const { gw } = makeGateway({ send: async () => { throw new Error('boom'); } });
  await assert.rejects(
    () => gw.sendText({ scope: 'c2c', targetId: 'lane-q' }, 'x', { msgId: 'Q_M', msgSeq: 1 }),
    /boom/,
  );
  // 网关层只负责透传 seq；记账发生在 adapter / service 层（见下方用例）
  const entry = __test_getQuotaCache().get('gwtest:c2c:Q_M');
  assert.equal(entry, undefined, '网关层不做配额记账（记账在 adapter/service 层）');
});

await test('service 层：被动车道消耗配额并发号 seq=1；失败回滚 count、seq 保留', async () => {
  clearQuotaCache();
  // 生产等价形态：入站登记时预注册配额窗口（无 receivedAt 的重建会被拒绝）
  registerMsgIdWindow({ accountId: 'lane-svc', msgId: 'SVC_M', scope: 'c2c', receivedAt: Date.now() });
  const gw: any = {
    sendText: async () => { throw new Error('boom'); },
  };
  registerGateway('lane-svc', gw);
  try {
    const result = await serviceSendText({
      to: 'qqbot:c2c:lane-u1',
      text: 'hi',
      accountId: 'lane-svc',
      replyToId: 'SVC_M',
      account: { accountId: 'lane-svc' } as any,
    });
    assert.ok(result.error, '失败应如实回传 error');
    const entry = __test_getQuotaCache().get('lane-svc:c2c:SVC_M');
    assert.ok(entry, '被动车道应有配额条目');
    assert.equal(entry!.count, 0, '失败回滚观测计数');
    assert.ok((entry!.seq ?? 0) >= 1, 'seq 不回退（防同 msg_id+msg_seq 精确重复）');
  } finally {
    unregisterGateway('lane-svc', gw);
  }
});

await test('service 层：主动车道（无 replyToId）零配额记账', async () => {
  clearQuotaCache();
  const gw: any = { sendText: async () => ({ id: 'ok' }) };
  registerGateway('lane-svc2', gw);
  try {
    await serviceSendText({
      to: 'qqbot:c2c:lane-u2',
      text: 'hi',
      accountId: 'lane-svc2',
      account: { accountId: 'lane-svc2' } as any,
    });
    const entry = __test_getQuotaCache().get('lane-svc2:c2c:');
    assert.equal(entry, undefined, '主动车道不产生配额条目');
    assert.equal(__test_getQuotaCache().size, 0, '主动车道不产生任何配额条目');
  } finally {
    unregisterGateway('lane-svc2', gw);
  }
});

group('对照表：每日主动预算');

await test('主动车道成功 ⇒ 计入每日主动预算', async () => {
  clearQuotaCache();
  _resetProactiveBudget();
  const { gw } = makeGateway({});
  await gw.sendText({ scope: 'c2c', targetId: 'lane-b1' }, 'hi');
  assert.equal(getProactiveUsage('gwtest').count, 1, '主动发送计入每日预算');
});

await test('被动车道成功 ⇒ 不计入每日主动预算', async () => {
  clearQuotaCache();
  _resetProactiveBudget();
  const { gw } = makeGateway({});
  await gw.sendText({ scope: 'c2c', targetId: 'lane-b2' }, 'hi', { msgId: 'B2_M', msgSeq: 1 });
  assert.equal(getProactiveUsage('gwtest').count, 0, '被动回复不烧主动预算');
});

await test('被动车道撞死锚点 ⇒ 兜底重发计入每日主动预算（只一次）', async () => {
  clearQuotaCache();
  _resetProactiveBudget();
  const { gw } = makeGateway({
    send: async () => { throw apiError(40034005, 400); },
  });
  await gw.sendText({ scope: 'c2c', targetId: 'lane-b3' }, 'hi', { msgId: 'B3_M', msgSeq: 1 });
  assert.equal(getProactiveUsage('gwtest').count, 1, '兜底重发烧一次主动预算');
});

group('对照表：失败分类上抛形态（issue #194）');

await test('被动车道：平台业务拒绝 ⇒ not_dispatched（禁止重试）', async () => {
  clearQuotaCache();
  const gw: any = {
    sendText: async () => {
      throw apiError(40054007, 400);
    },
  };
  registerGateway('lane-svc3', gw);
  try {
    const result = await serviceSendText({
      to: 'qqbot:c2c:lane-u3',
      text: 'hi',
      accountId: 'lane-svc3',
      account: { accountId: 'lane-svc3' } as any,
    });
    assert.equal(result.failure, 'not_dispatched');
    assert.equal(result.permanent, true);
  } finally {
    unregisterGateway('lane-svc3', gw);
  }
});

await test('主动车道：网络错 ⇒ unknown（结果不明，不重试）', async () => {
  clearQuotaCache();
  const gw: any = {
    sendText: async () => { throw apiError(undefined, 0); },
  };
  registerGateway('lane-svc4', gw);
  try {
    const result = await serviceSendText({
      to: 'qqbot:c2c:lane-u4',
      text: 'hi',
      accountId: 'lane-svc4',
      account: { accountId: 'lane-svc4' } as any,
    });
    assert.equal(result.failure, 'unknown');
  } finally {
    unregisterGateway('lane-svc4', gw);
  }
});

await test('两车道共同：账号未运行 ⇒ 本地预检永久拒绝（not_dispatched + permanent）', async () => {
  clearQuotaCache();
  const result = await serviceSendText({
    to: 'qqbot:c2c:lane-u5',
    text: 'hi',
    accountId: 'never-registered',
    account: { accountId: 'never-registered' } as any,
  });
  assert.equal(result.failure, 'not_dispatched');
  assert.equal(result.permanent, true, '账号不会自己起来 ⇒ 永久拒绝，框架不重试');
});

group('对照表：框架侧错误类型');

await test('not_dispatched ⇒ PlatformMessageNotDispatchedError（禁止重试）', async () => {
  const classified = classifySendFailure(apiError(40054007, 400));
  assert.equal(classified.failure, 'not_dispatched');
  // 抛错形态在 throwSendFailure 里统一转换（此处只钉分类口径）
  assert.ok(classified.failure !== 'unknown');
  assert.ok(PlatformMessageNotDispatchedError.prototype instanceof Error);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.error(`\n失败用例：\n${failedTests.map((t) => `  - ${t}`).join('\n')}`);
  process.exit(1);
}
