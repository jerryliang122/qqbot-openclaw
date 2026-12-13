/**
 * Progress Card（进度卡片）回归测试
 *
 * 覆盖：
 * 1. 渲染：normalizePlanSteps 宽容归一 + renderProgressCardText（头部 ✅/▸/▢、
 *    explanation 可选、超 maxLines 压缩为 N/M done 头）。
 * 2. 发布器：去重（无状态变化不重发）、防抖窗口、maxPerTurn 保险丝
 *    （反应式配额：无本地次数门，maxPerTurn 是唯一保险丝）、清卡
 *    （steps=[]）停止/恢复、**锚点失效降级主动**（passive-quota-exhausted /
 *    平台判死 40034005 ⇒ 主动重发一次 + 本轮记忆）、stop/dispose/abort 关闭。
 * 3. 配置解析：resolveProgressCardConfig 默认值/覆盖/非法值钳制。
 * 4. outbound sendText passiveOnly：锚点判死返回 error 且不触达网关
 *    （不降级主动）；非 passiveOnly 判死后降级主动发送。
 * 5. dispatch 装配（真实 dispatchToOpenClaw）：c2c 默认启用挂 onPlanUpdate +
 *    suppressDefaultToolProgressMessages；群默认/scope 不匹配/enabled:false/
 *    room_event 不挂；端到端发送（被动挂 msgId）+ deliver final 停止发布。
 *
 * 运行方式: npx tsx tests/progress-card.test.ts
 */
import assert from 'node:assert/strict';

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

// ── 被测模块 ──

const {
  ProgressCardPublisher,
  normalizePlanSteps,
  renderProgressCardText,
  renderProgressCardNoteText,
} = await import('../src/outbound/progress-card-publisher.ts');
const { resolveProgressCardConfig } = await import('../src/config.ts');
const {
  checkAndConsumePassiveReplyQuota,
  invalidateMsgIdQuota,
  registerMsgIdWindow,
  clearQuotaCache,
} = await import('../src/features/quota-manager.ts');
const { dispatchToOpenClaw } = await import('../src/dispatch/dispatch.ts');
const { registerGateway, sendText } = await import('../src/outbound/outbound-service.ts');
const { _resetAdaptersCache } = await import('../src/adapter/resolve.ts');

// ── 单元测试基础设施 ──

interface PublisherHarness {
  publisher: ProgressCardPublisher;
  sends: string[];
  /** 每次 sendCard 尝试的详情（区分被动首试与主动降级重试） */
  attempts: Array<{ text: string; active: boolean }>;
  failNext: () => void;
}

function makePublisher(overrides: {
  config?: Record<string, unknown>;
  signal?: AbortSignal;
} = {}): PublisherHarness {
  const sends: string[] = [];
  const attempts: Array<{ text: string; active: boolean }> = [];
  let failNext = false;
  const config = {
    enabled: true,
    scope: 'c2c' as const,
    minIntervalMs: 1500,
    maxPerTurn: 3,
    maxLines: 8,
    ...overrides.config,
  };
  const publisher = new ProgressCardPublisher({
    config: config as never,
    sendCard: async (text: string, opts?: { allowActiveFallback?: boolean }) => {
      const active = opts?.allowActiveFallback === true;
      attempts.push({ text, active });
      if (failNext) {
        failNext = false;
        return { error: 'passive-quota-exhausted' };
      }
      sends.push(text);
      return {};
    },
    signal: overrides.signal,
    log: undefined,
  });
  return {
    publisher,
    sends,
    attempts,
    failNext: () => { failNext = true; },
  };
}

const STEPS_A = [
  { step: '分析现有包结构', status: 'completed' },
  { step: 'pack 8.0(覆盖 8.0.tar, 沿用现有 logs.txt)', status: 'in_progress' },
  { step: '运行回归测试', status: 'pending' },
  { step: '清理临时文件', status: 'pending' },
];

const STEPS_B = STEPS_A.map((s, i) =>
  i === 1 ? { ...s, status: 'completed' as const } : i === 2 ? { ...s, status: 'in_progress' as const } : s,
);

// ── 1. 渲染 ──

group('渲染');

await test('normalizePlanSteps：过滤非法条目、压缩空白', () => {
  const steps = normalizePlanSteps([
    { step: '  正常  步骤  ', status: 'pending' },
    { step: '', status: 'completed' },
    { step: 42, status: 'pending' },
    { step: '状态非法', status: 'done' },
    { step: '缺少状态' },
    'not-an-object',
    null,
  ] as never);
  assert.equal(steps.length, 1);
  assert.equal(steps[0]!.step, '正常 步骤');
  assert.equal(steps[0]!.status, 'pending');
});

await test('渲染：头部 + ✅/▸/▢ 标记（无 explanation，2026.9.1 形态）', () => {
  const text = renderProgressCardText(normalizePlanSteps(STEPS_A));
  const lines = text.split('\n');
  assert.equal(lines[0], '📋 进度 1/4');
  assert.ok(lines[1]!.startsWith('✅ 分析现有包结构'));
  assert.ok(lines[2]!.startsWith('▸ pack 8.0(覆盖 8.0.tar, 沿用现有 logs.txt)'));
  assert.ok(lines[3]!.startsWith('▢ 运行回归测试'));
  assert.ok(lines[4]!.startsWith('▢ 清理临时文件'));
  assert.equal(lines.length, 5);
});

await test('渲染：explanation 存在时插在头部之后（前向兼容）', () => {
  const text = renderProgressCardText(normalizePlanSteps(STEPS_A), '失败隔离在会话所有权，无阻塞。');
  const lines = text.split('\n');
  assert.equal(lines[0], '📋 进度 1/4');
  assert.equal(lines[1], '失败隔离在会话所有权，无阻塞。');
  assert.ok(lines[2]!.startsWith('✅ '));
});

await test('渲染：超长 explanation 截断到 80 字符', () => {
  const long = 'x'.repeat(200);
  const text = renderProgressCardText(normalizePlanSteps(STEPS_A), long);
  const line = text.split('\n')[1]!;
  assert.ok(line.length <= 80, `explanation 行长度 ${line.length} 应 ≤ 80`);
  assert.ok(line.endsWith('…'));
});

await test('渲染：步骤超过 maxLines 压缩为 N/M done 头', () => {
  const many = Array.from({ length: 10 }, (_, i) => ({
    step: `步骤 ${i + 1}`,
    status: i < 5 ? ('completed' as const) : i === 5 ? ('in_progress' as const) : ('pending' as const),
  }));
  const text = renderProgressCardText(normalizePlanSteps(many), undefined, 8);
  const lines = text.split('\n');
  assert.equal(lines[0], '📋 进度 5/10');
  assert.equal(lines[1], '✅ 5/10 done');
  assert.ok(lines.includes('▸ 步骤 6'), '应保留当前步');
  assert.ok(lines.includes('▢ 步骤 10'), '应保留待办尾部');
  assert.ok(!lines.includes('✅ 步骤 1') && !lines.includes('✅ 步骤 2') && !lines.includes('✅ 步骤 3'),
    '早期完成步应被压缩掉');
});

// ── 2. 发布器行为 ──

group('发布器');

await test('状态更新即发送：步骤状态变化 → 新快照发出', async () => {
  const h = makePublisher({ config: { minIntervalMs: 0 } });
  await h.publisher.onPlanUpdate({ phase: 'update', steps: STEPS_A });
  await h.publisher.onPlanUpdate({ phase: 'update', steps: STEPS_B });
  assert.equal(h.sends.length, 2, '两次状态不同的更新各发一条');
  assert.ok(h.sends[0]!.includes('▸ pack 8.0'));
  assert.ok(h.sends[1]!.includes('✅ pack 8.0'));
});

await test('去重：相同状态的重复写卡不重发', async () => {
  const h = makePublisher();
  await h.publisher.onPlanUpdate({ phase: 'update', steps: STEPS_A });
  await h.publisher.onPlanUpdate({ phase: 'update', steps: STEPS_A });
  assert.equal(h.sends.length, 1);
});

await test('防抖窗口：minIntervalMs 内的第二次不同渲染被跳过', async () => {
  const h = makePublisher({ config: { minIntervalMs: 60_000 } });
  await h.publisher.onPlanUpdate({ phase: 'update', steps: STEPS_A });
  await h.publisher.onPlanUpdate({ phase: 'update', steps: STEPS_B });
  assert.equal(h.sends.length, 1, '防抖窗口内只发首条');
});

await test('maxPerTurn 保险丝用尽后跳过', async () => {
  const h = makePublisher({ config: { minIntervalMs: 0, maxPerTurn: 2 } });
  const c1 = STEPS_A.map((s, i) => (i === 0 ? { ...s, status: 'in_progress' as const } : s));
  const c2 = STEPS_A.map((s, i) => (i === 0 ? { ...s, status: 'completed' as const } : i === 1 ? { ...s, status: 'in_progress' as const } : s));
  const c3 = STEPS_A.map((s, i) => (i < 2 ? { ...s, status: 'completed' as const } : i === 2 ? { ...s, status: 'in_progress' as const } : s));
  await h.publisher.onPlanUpdate({ phase: 'update', steps: c1 });
  await h.publisher.onPlanUpdate({ phase: 'update', steps: c2 });
  await h.publisher.onPlanUpdate({ phase: 'update', steps: c3 });
  assert.equal(h.sends.length, 2, 'maxPerTurn=2 后停发');
});

await test('清卡：steps=[] 不发消息；后续非空 update 恢复发布', async () => {
  const h = makePublisher({ config: { minIntervalMs: 0 } });
  await h.publisher.onPlanUpdate({ phase: 'update', steps: STEPS_A });
  await h.publisher.onPlanUpdate({ phase: 'update', steps: [] });
  assert.equal(h.sends.length, 1, '清卡本身不产生消息');
  await h.publisher.onPlanUpdate({ phase: 'update', steps: STEPS_B });
  assert.equal(h.sends.length, 2, '清空后的新卡片恢复发布');
});

await test('反应式配额：本地无次数门，maxPerTurn 内连续快照全部发出', async () => {
  const h = makePublisher({ config: { minIntervalMs: 0, maxPerTurn: 5 } });
  const states = [
    STEPS_A,
    STEPS_B,
    // 第 3 步完成（区别于 STEPS_B：step2 completed、step3 in_progress）
    STEPS_A.map((s, i) => (i < 3 ? { ...s, status: 'completed' as const } : { ...s, status: 'in_progress' as const })),
    // 全部完成
    STEPS_A.map((s) => ({ ...s, status: 'completed' as const })),
  ];
  for (const steps of states) {
    await h.publisher.onPlanUpdate({ phase: 'update', steps });
  }
  assert.equal(h.sends.length, 4, '反应式：次数不再是本地门（旧口径第 4 条会被 reserve 保槽拦截）');
});

await test('passive-quota-exhausted：锚点失效 → 降级主动发送一次（卡片按前置消息处理）', async () => {
  const h = makePublisher({ config: { minIntervalMs: 0 } });
  h.failNext();
  await h.publisher.onPlanUpdate({ phase: 'update', steps: STEPS_A });
  assert.equal(h.attempts.length, 2, '首试被动被本地拦截 → 应再试一次主动');
  assert.equal(h.attempts[0]!.active, false, '首试走被动');
  assert.equal(h.attempts[1]!.active, true, '第二次走主动降级');
  assert.equal(h.sends.length, 1, '卡片经主动通道发出（未被静默丢弃）');
  assert.equal(h.publisher.sentCards, 1, '降级重发只计一次');
});

await test('锚点失效降级主动后本轮记忆：后续快照直接走主动', async () => {
  const h = makePublisher({ config: { minIntervalMs: 0 } });
  h.failNext();
  await h.publisher.onPlanUpdate({ phase: 'update', steps: STEPS_A });
  assert.equal(h.attempts.length, 2);

  // 本轮锚点已死 ⇒ 后续快照直接走主动（不再重复被动尝试与本地拦截）
  await h.publisher.onPlanUpdate({ phase: 'update', steps: STEPS_B });
  assert.equal(h.attempts.length, 3, '第二次快照只应有一次尝试');
  assert.equal(h.attempts[2]!.active, true, '后续快照直接走主动');
  assert.equal(h.sends.length, 2);
});

await test('平台判死锚点（qqBizCode=40034005）→ 降级主动重试一次', async () => {
  let calls = 0;
  const publisher = new ProgressCardPublisher({
    config: { enabled: true, scope: 'c2c', minIntervalMs: 0, maxPerTurn: 3, maxLines: 8 } as never,
    sendCard: async (_text: string, opts?: { allowActiveFallback?: boolean }) => {
      calls++;
      if (calls === 1) {
        // 平台确定性拒绝（40034005 msg_id 已过期）——网关已剔除死锚点
        return { error: 'reply msg_id expired', qqBizCode: 40034005 };
      }
      assert.equal(opts?.allowActiveFallback, true, '降级重试应走主动');
      return {};
    },
  });
  await publisher.onPlanUpdate({ phase: 'update', steps: STEPS_A });
  assert.equal(calls, 2, '平台判死后应降级重试一次');
  assert.equal(publisher.sentCards, 1);
});

await test('发送异常：丢弃该条卡片不抛错（结果未知，保守计数为已发送）', async () => {
  const publisher = new ProgressCardPublisher({
    config: { enabled: true, scope: 'c2c', minIntervalMs: 1500, maxPerTurn: 3, maxLines: 8 } as never,
    sendCard: async () => { throw new Error('QQ API unavailable'); },
  });
  await assert.doesNotReject(publisher.onPlanUpdate({ phase: 'update', steps: STEPS_A }));
  assert.equal(publisher.sentCards, 1, '结果未知 → 计入保险丝（宁可少发不可刷屏）');
});

await test('stop() 后 onPlanUpdate no-op', async () => {
  const h = makePublisher();
  h.publisher.stop('final delivery started');
  await h.publisher.onPlanUpdate({ phase: 'update', steps: STEPS_A });
  assert.equal(h.sends.length, 0);
});

await test('dispose() 后不再发布', async () => {
  const h = makePublisher();
  await h.publisher.onPlanUpdate({ phase: 'update', steps: STEPS_A });
  h.publisher.dispose();
  await h.publisher.onPlanUpdate({ phase: 'update', steps: STEPS_B });
  assert.equal(h.sends.length, 1);
});

await test('abort 信号中止后不发送', async () => {
  const controller = new AbortController();
  controller.abort();
  const h = makePublisher({ signal: controller.signal });
  await h.publisher.onPlanUpdate({ phase: 'update', steps: STEPS_A });
  assert.equal(h.sends.length, 0);
});

await test('phase !== "update" 忽略', async () => {
  const h = makePublisher();
  await h.publisher.onPlanUpdate({ phase: 'other', steps: STEPS_A });
  await h.publisher.onPlanUpdate({ steps: STEPS_A });
  await h.publisher.onPlanUpdate(undefined as never);
  assert.equal(h.sends.length, 0);
});

// ── 2b. 评审修复回归（Sourcery #37）──

group('评审修复回归');

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

await test('清卡重置去重：恢复的同文本 checklist 会重新发布', async () => {
  const h = makePublisher({ config: { minIntervalMs: 0 } });
  await h.publisher.onPlanUpdate({ phase: 'update', steps: STEPS_A });
  assert.equal(h.sends.length, 1);
  await h.publisher.onPlanUpdate({ phase: 'update', steps: [] }); // 清卡
  await h.publisher.onPlanUpdate({ phase: 'update', steps: STEPS_A }); // 恢复同文本
  assert.equal(h.sends.length, 2, '恢复的卡片必须重新发布，不被去重挡住');
});

await test('防抖尾随补发：窗口内跳过的最新快照在窗口到期后发出', async () => {
  const h = makePublisher({ config: { minIntervalMs: 80 } });
  await h.publisher.onPlanUpdate({ phase: 'update', steps: STEPS_A });
  await h.publisher.onPlanUpdate({ phase: 'update', steps: STEPS_B }); // 窗口内 → pending
  assert.equal(h.sends.length, 1, '窗口内不立即发');
  await sleep(250); // 尾随定时器到期补发
  assert.equal(h.sends.length, 2, '窗口到期后补发最新快照');
  assert.ok(h.sends[1]!.includes('✅ pack 8.0'), '补发的是最新状态');
});

await test('防抖尾随补发：连续多次更新只补发最新一条', async () => {
  const h = makePublisher({ config: { minIntervalMs: 80 } });
  await h.publisher.onPlanUpdate({ phase: 'update', steps: STEPS_A });
  const c2 = STEPS_A.map((s, i) => (i === 0 ? { ...s, status: 'in_progress' as const } : s));
  const c3 = STEPS_A.map((s, i) => (i < 1 ? { ...s, status: 'completed' as const } : i === 1 ? { ...s, status: 'in_progress' as const } : s));
  await h.publisher.onPlanUpdate({ phase: 'update', steps: c2 });
  await h.publisher.onPlanUpdate({ phase: 'update', steps: c3 });
  await sleep(250);
  assert.equal(h.sends.length, 2, '只补发最新（c3），中间态 c2 不发');
  assert.ok(h.sends[1]!.includes('▸ pack 8.0'), '补发的是 c3 状态');
});

await test('防抖尾随补发：stop 后不再补发', async () => {
  const h = makePublisher({ config: { minIntervalMs: 80 } });
  await h.publisher.onPlanUpdate({ phase: 'update', steps: STEPS_A });
  await h.publisher.onPlanUpdate({ phase: 'update', steps: STEPS_B }); // pending
  h.publisher.stop('final delivery started');
  await sleep(250);
  assert.equal(h.sends.length, 1, 'stop 清掉尾随定时器，不补发');
});

await test('防抖尾随补发：dispose 后不再补发', async () => {
  const h = makePublisher({ config: { minIntervalMs: 80 } });
  await h.publisher.onPlanUpdate({ phase: 'update', steps: STEPS_A });
  await h.publisher.onPlanUpdate({ phase: 'update', steps: STEPS_B }); // pending
  h.publisher.dispose();
  await sleep(250);
  assert.equal(h.sends.length, 1);
});

await test('通用发送错误防重发：同状态 update 不再重复（passive-quota 除外）', async () => {
  const sends: string[] = [];
  let failAll = true;
  const publisher = new ProgressCardPublisher({
    config: { enabled: true, scope: 'c2c', minIntervalMs: 0, maxPerTurn: 3, maxLines: 8 } as never,
    sendCard: async (text: string) => {
      if (failAll) return { error: 'HTTP 500 upstream' }; // 结果未知（可能已落地）
      sends.push(text);
      return {};
    },
  });
  await publisher.onPlanUpdate({ phase: 'update', steps: STEPS_A });
  await publisher.onPlanUpdate({ phase: 'update', steps: STEPS_A }); // 同状态重复
  assert.equal(sends.length, 0, '防重：ack 丢失后同状态不再发');
  failAll = false;
  await publisher.onPlanUpdate({ phase: 'update', steps: STEPS_B }); // 新状态照常发
  assert.equal(sends.length, 1);
});

await test('drain：等待 in-flight 发送落地（卡片先于答案完成）', async () => {
  const sends: string[] = [];
  let sendEntered: (() => void) | undefined;
  let releaseSend: (() => void) | undefined;
  const publisher = new ProgressCardPublisher({
    config: { enabled: true, scope: 'c2c', minIntervalMs: 0, maxPerTurn: 3, maxLines: 8 } as never,
    sendCard: async (text: string) => {
      sendEntered?.();
      await new Promise<void>((resolve) => { releaseSend = resolve; });
      sends.push(text);
      return {};
    },
  });
  const pending = publisher.onPlanUpdate({ phase: 'update', steps: STEPS_A });
  // 等 sendCard 真正进入（已过 stop/abort/配额检查，正在 await 网络）
  await new Promise<void>((resolve) => { sendEntered = resolve; });
  // deliverHandler 语义：stop 后 drain 应等 in-flight 完成
  publisher.stop('final delivery started');
  const drained = publisher.drain();
  let settled = false;
  void drained.then(() => { settled = true; });
  await sleep(30);
  assert.equal(settled, false, 'in-flight 未完成时 drain 不得提前返回');
  releaseSend!();
  await Promise.all([pending, drained]);
  assert.equal(sends.length, 1, 'in-flight 卡片最终落地（早于正文放行）');
  assert.equal(settled, true);
});

// ── 2c. note 形态（markdown-only 卡片，2026-11-03 支持）──

group('note 形态（markdown-only）');

await test('note-only update（steps=[] + explanation）→ 发送 📋 状态 卡', async () => {
  const h = makePublisher({ config: { minIntervalMs: 0 } });
  await h.publisher.onPlanUpdate({
    phase: 'update', steps: [],
    explanation: 'Update remains open and paused. Waiting for the source owner.',
    explanationFormat: 'plain',
  });
  assert.equal(h.sends.length, 1, 'note 形态必须发出（此前被当清卡静默丢弃）');
  const lines = h.sends[0]!.split('\n');
  assert.equal(lines[0], '📋 状态', 'note 卡头为 📋 状态（无计数）');
  assert.equal(lines[1], 'Update remains open and paused. Waiting for the source owner.');
  assert.equal(lines.length, 2, 'note 卡只有头 + 正文两行');
});

await test('note 去重：同文本重复 update 不重发', async () => {
  const h = makePublisher({ config: { minIntervalMs: 0 } });
  await h.publisher.onPlanUpdate({ phase: 'update', steps: [], explanation: 'still blocked', explanationFormat: 'plain' });
  await h.publisher.onPlanUpdate({ phase: 'update', steps: [], explanation: 'still blocked', explanationFormat: 'plain' });
  assert.equal(h.sends.length, 1);
});

await test('note 变更：不同文本发出新卡', async () => {
  const h = makePublisher({ config: { minIntervalMs: 0 } });
  await h.publisher.onPlanUpdate({ phase: 'update', steps: [], explanation: 'first note' });
  await h.publisher.onPlanUpdate({ phase: 'update', steps: [], explanation: 'second note' });
  assert.equal(h.sends.length, 2);
  assert.ok(h.sends[1]!.includes('second note'));
});

await test('note-only 后清卡（steps=[] 无 explanation）→ 不发消息、进入抑制态', async () => {
  const h = makePublisher({ config: { minIntervalMs: 0 } });
  await h.publisher.onPlanUpdate({ phase: 'update', steps: [], explanation: 'working' });
  assert.equal(h.sends.length, 1);
  await h.publisher.onPlanUpdate({ phase: 'update', steps: [] });
  assert.equal(h.sends.length, 1, '清卡不发消息');
  // 抑制态：后续 note 更新恢复发布
  await h.publisher.onPlanUpdate({ phase: 'update', steps: [], explanation: 'resumed' });
  assert.equal(h.sends.length, 2, '清卡后的 note 是新一轮，重新发布');
});

await test('清卡重置去重：同文本 note 在清卡后会重新发布', async () => {
  const h = makePublisher({ config: { minIntervalMs: 0 } });
  await h.publisher.onPlanUpdate({ phase: 'update', steps: [], explanation: 'same note' });
  await h.publisher.onPlanUpdate({ phase: 'update', steps: [] }); // 清卡
  await h.publisher.onPlanUpdate({ phase: 'update', steps: [], explanation: 'same note' }); // 同文本恢复
  assert.equal(h.sends.length, 2, '清卡重置去重——同文本 note 必须重新发布');
});

await test('checklist → note-only 转换：note 卡正常发出（不被当清卡）', async () => {
  const h = makePublisher({ config: { minIntervalMs: 0 } });
  await h.publisher.onPlanUpdate({ phase: 'update', steps: STEPS_A });
  await h.publisher.onPlanUpdate({ phase: 'update', steps: [], explanation: 'paused, waiting on owner' });
  assert.equal(h.sends.length, 2, '转换必须发 note 卡');
  assert.ok(h.sends[1]!.startsWith('📋 状态'));
});

await test('note-only → checklist 转换：checklist 卡正常渲染', async () => {
  const h = makePublisher({ config: { minIntervalMs: 0 } });
  await h.publisher.onPlanUpdate({ phase: 'update', steps: [], explanation: 'starting' });
  await h.publisher.onPlanUpdate({ phase: 'update', steps: STEPS_A });
  assert.equal(h.sends.length, 2);
  assert.ok(h.sends[1]!.startsWith('📋 进度 1/4'), 'checklist 卡恢复计数头渲染');
});

await test('长 note 截断：≤300 字符且以 … 结尾', async () => {
  const h = makePublisher({ config: { minIntervalMs: 0 } });
  const longNote = 'x'.repeat(500);
  await h.publisher.onPlanUpdate({ phase: 'update', steps: [], explanation: longNote });
  assert.equal(h.sends.length, 1);
  const noteLine = h.sends[0]!.split('\n')[1]!;
  assert.ok(noteLine.length <= 300, `截断后长度 ${noteLine.length} 应 ≤ 300`);
  assert.ok(noteLine.endsWith('…'));
});

await test('框架 fallback 文本 "Progress updated" 原样送达', async () => {
  const h = makePublisher({ config: { minIntervalMs: 0 } });
  await h.publisher.onPlanUpdate({ phase: 'update', steps: [], explanation: 'Progress updated' });
  assert.equal(h.sends.length, 1);
  assert.ok(h.sends[0]!.includes('Progress updated'));
});

await test('note-only 计入 maxPerTurn 保险丝', async () => {
  const h = makePublisher({ config: { minIntervalMs: 0, maxPerTurn: 2 } });
  await h.publisher.onPlanUpdate({ phase: 'update', steps: [], explanation: 'n1' });
  await h.publisher.onPlanUpdate({ phase: 'update', steps: [], explanation: 'n2' });
  await h.publisher.onPlanUpdate({ phase: 'update', steps: [], explanation: 'n3' });
  assert.equal(h.sends.length, 2, 'maxPerTurn=2 后停发（note 与 checklist 同口径）');
});

await test('explanationFormat 在场不影响判定（宽容解析回归）', async () => {
  const h = makePublisher({ config: { minIntervalMs: 0 } });
  // 缺省 explanationFormat（宽容解析）：note 判定只看 steps+explanation
  await h.publisher.onPlanUpdate({ phase: 'update', steps: [], explanation: 'no format field' });
  assert.equal(h.sends.length, 1);
  assert.ok(h.sends[0]!.startsWith('📋 状态'));
  // steps>0 时 explanationFormat 在场仍走 checklist 渲染
  await h.publisher.onPlanUpdate({ phase: 'update', steps: STEPS_A, explanation: '2/4 complete', explanationFormat: 'plain' });
  assert.equal(h.sends.length, 2);
  assert.ok(h.sends[1]!.startsWith('📋 进度 1/4'));
});

// ── 2d. 字形安全截断 + 计数行抑制（评审 #87-F1 / #87-F2）──

group('字形安全与渲染细节');

await test('renderProgressCardNoteText：直接单测（📋 状态 + note）', () => {
  const text = renderProgressCardNoteText('hello world');
  assert.equal(text, '📋 状态\nhello world');
});

await test('note 截断不切开代理对——无落单高代理（评审 #87-F1）', () => {
  // 构造代理对正好跨在切点：298 个 a + 🚀 + 后缀
  // 旧实现按码元硬切会留下落单高代理（→ U+FFFD 豆腐块）
  const text = `${'a'.repeat(298)}🚀tail`;
  const rendered = renderProgressCardNoteText(text);
  const noteLine = rendered.split('\n')[1]!;
  assert.ok(noteLine.length <= 300, `截断后长度 ${noteLine.length} 应 ≤ 300`);
  assert.ok(noteLine.endsWith('…'));
  // 关键断言：不得出现落单代理
  const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  assert.ok(!lone.test(noteLine), `截断后不得有落单代理：${JSON.stringify(noteLine.slice(-8))}`);
  // 且被截掉的高代理不得残留在正文里（不成对）
  const tail = noteLine.slice(0, -1); // 去掉省略号
  assert.equal(
    tail.split('').filter((ch) => ch.codePointAt(0)! > 0xffff).length % 2,
    0,
    '代理对不得只留一半',
  );
});

await test('note 截断：emoji 落在切点内时整簇保留或整簇丢弃', () => {
  const text = `${'a'.repeat(298)}🚀tail`;
  const noteLine = renderProgressCardNoteText(text).split('\n')[1]!;
  const body = noteLine.slice(0, -1);
  assert.ok(
    body.endsWith('a') || body.endsWith('🚀'),
    `emoji 应整簇保留或整簇丢弃，实际结尾：${JSON.stringify(body.slice(-4))}`,
  );
});

await test('checklist 形态抑制框架自动计数行（评审 #87-F2）', async () => {
  const h = makePublisher({ config: { minIntervalMs: 0 } });
  // 框架投影在 steps>0 时恒设 explanation = "N/M complete"
  await h.publisher.onPlanUpdate({
    phase: 'update', steps: STEPS_A, explanation: '1/4 complete', explanationFormat: 'plain',
  });
  assert.equal(h.sends.length, 1);
  const lines = h.sends[0]!.split('\n');
  assert.equal(lines[0], '📋 进度 1/4', '头保留计数');
  assert.ok(
    !lines.includes('1/4 complete'),
    `不应出现与头重复的自动计数行，实际：${JSON.stringify(lines)}`,
  );
  assert.ok(lines[1]!.startsWith('✅'), '计数行之后直接是 checklist 行');
});

// ── 3. 配置解析 ──

group('配置解析');

await test('缺省默认值：enabled=true / scope=c2c / 1500ms / 3 / 8', () => {
  const cfg = resolveProgressCardConfig({ config: {} } as never);
  assert.deepEqual(cfg, {
    enabled: true,
    scope: 'c2c',
    minIntervalMs: 1500,
    maxPerTurn: 3,
    maxLines: 8,
  });
});

await test('账号级覆盖', () => {
  const cfg = resolveProgressCardConfig({
    config: { progressCard: { enabled: false, scope: 'both', minIntervalMs: 300, maxPerTurn: 5, maxLines: 6 } },
  } as never);
  assert.equal(cfg.enabled, false);
  assert.equal(cfg.scope, 'both');
  assert.equal(cfg.minIntervalMs, 300);
  assert.equal(cfg.maxPerTurn, 5);
  assert.equal(cfg.maxLines, 6);
});

await test('非法数值钳制回默认（maxPerTurn 0.x 向下取整视为显式 0=禁发）', () => {
  const cfg = resolveProgressCardConfig({
    config: { progressCard: { minIntervalMs: -5, maxPerTurn: 0.7, maxLines: 0 } },
  } as never);
  assert.equal(cfg.minIntervalMs, 1500, '负数 → 默认');
  assert.equal(cfg.maxPerTurn, 0, '0.7 floor=0（显式禁发语义）');
  assert.equal(cfg.maxLines, 8, '0 → 默认 8');
});

// ── 4. outbound sendText passiveOnly ──

group('outbound passiveOnly');

await test('反应式：次数超文档上限 + passiveOnly → 仍正常发送（不因 count 拦截）', async () => {
  clearQuotaCache();
  const accountId = 'pc-over-limit';
  const msgId = 'pc-msg-0';
  const gwCalls: unknown[] = [];
  registerGateway(accountId, {
    sendText: async (...args: unknown[]) => {
      gwCalls.push(args);
      return { id: 'x' };
    },
    sendMedia: async () => ({ id: 'm' }),
  } as never);
  // 消耗 6 次（超文档上限 4）——反应式下全部放行，第 7 次发送照常被动
  // （生产等价形态：入站登记时预注册窗口——无 receivedAt 的重建会被拒绝）
  registerMsgIdWindow({ accountId, msgId, scope: 'c2c', receivedAt: Date.now() });
  for (let i = 0; i < 6; i++) {
    assert.equal(checkAndConsumePassiveReplyQuota({ accountId, msgId, scope: 'c2c' }).canReply, true);
  }
  const result = await sendText({
    to: 'qqbot:c2c:USER_X',
    text: '卡片',
    replyToId: msgId,
    account: { accountId, config: {} } as never,
    passiveOnly: true,
  });
  assert.equal(result.error, undefined);
  assert.equal(gwCalls.length, 1, '网关被调用（被动发送）');
});

await test('锚点判死 + passiveOnly → 返回 error 且不触达网关（不降级主动）', async () => {
  clearQuotaCache();
  const accountId = 'pc-passive-only';
  const msgId = 'pc-msg-1';
  const gwCalls: unknown[] = [];
  registerGateway(accountId, {
    sendText: async (...args: unknown[]) => {
      gwCalls.push(args);
      return { id: 'x' };
    },
    sendMedia: async () => ({ id: 'm' }),
  } as never);
  // 模拟平台 40034128/40034005 判死锚点
  registerMsgIdWindow({ accountId, msgId, scope: 'c2c', receivedAt: Date.now() });
  invalidateMsgIdQuota({ accountId, msgId, scope: 'c2c' });
  const result = await sendText({
    to: 'qqbot:c2c:USER_X',
    text: '卡片',
    replyToId: msgId,
    account: { accountId, config: {} } as never,
    passiveOnly: true,
  });
  assert.equal(result.error, 'passive-quota-exhausted');
  assert.equal(gwCalls.length, 0, '网关不应被调用');
});

await test('锚点判死 + 非 passiveOnly → 降级主动发送（不带 msgId）', async () => {
  clearQuotaCache();
  const accountId = 'pc-passive-fallback';
  const msgId = 'pc-msg-2';
  const gwCalls: Array<{ msgId?: string }> = [];
  registerGateway(accountId, {
    sendText: async (target: { msgId?: string }) => {
      gwCalls.push(target);
      return { id: 'x' };
    },
    sendMedia: async () => ({ id: 'm' }),
  } as never);
  registerMsgIdWindow({ accountId, msgId, scope: 'c2c', receivedAt: Date.now() });
  invalidateMsgIdQuota({ accountId, msgId, scope: 'c2c' });
  const result = await sendText({
    to: 'qqbot:c2c:USER_X',
    text: '正文',
    replyToId: msgId,
    account: { accountId, config: {} } as never,
  });
  assert.equal(result.error, undefined);
  assert.equal(gwCalls.length, 1);
  assert.equal(gwCalls[0]!.msgId, undefined, '降级主动：不带 msgId');
});

// ── 5. dispatch 装配（真实 dispatchToOpenClaw）──

group('dispatch 装配');

interface CapturedDispatch {
  replyOptions?: any;
  delivery?: { deliver?: (payload: unknown, info?: { kind?: string }) => Promise<void> };
}

/**
 * 构造 fake runtime。midRun 钩子在 dispatchReply mock 内部执行——真实框架里
 * plan 事件（onPlanUpdate）与 deliver 都发生在 agent run 进行中、
 * dispatchToOpenClaw 返回（publisher dispose）之前，必须在该时机触发。
 */
function makeFakeRuntime(captured: CapturedDispatch, midRun?: (captured: CapturedDispatch) => Promise<void> | void) {
    // routed 派发入口（测试桩）：对应 core 的 dispatchRoutedChannelTurn
  // ——issue #196 起插件的 resolveTurn 结果带 route + delivery，core 自己驱动
  // routed 派发；测试桩在这里扮演 core 的角色。
  const dispatchTurn = async (params: any) => {
            captured.replyOptions = params.replyOptions;
            captured.delivery = params.delivery;
            if (midRun) await midRun(captured);
            return { queuedFinal: true, counts: { final: 1 } };
          };

  return {
    version: 'test',
    channel: {
      inbound: {
        dispatch: dispatchTurn,
        run: async (params: any) => {

          // 测试桩：模拟 core 的 **routed** 派发——core 见到 resolveTurn 结果里的
          // `route` 且没有 `runDispatch` 时，自己走 dispatchRoutedChannelTurn。
          // 这里给 resolveTurn 的结果挂一个 runDispatch 包装，让既有测试写法
          // （plan.runDispatch()）继续可用，同时把派发入口换成 routed 形状。
          const adapter = params.adapter;
          const originalResolveTurn = adapter.resolveTurn;
          adapter.resolveTurn = (...args: any[]) => {
            // 插件的 resolveTurn 是**同步**的（返回对象而非 Promise）——
            // 包装必须保持同步语义，否则既有测试里 `const plan = resolveTurn(...)`
            // 会拿到 Promise。
            const plan = originalResolveTurn(...args);
            if (plan && typeof plan.then === 'function') {
              return plan.then((resolved: any) => {
                resolved.runDispatch = () => dispatchTurn(resolved);
                return resolved;
              });
            }
            plan.runDispatch = () => dispatchTurn(plan);
            return plan;
          };

          const plan = params.adapter.resolveTurn({}, 'provider_message_sending', {});
          await plan.runDispatch();
          return { dispatched: true };
        },
        buildContext: (params: any) => ({ ...params, __built: true }),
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

function makeMsgAndCtx(overrides: { scope?: 'group' | 'c2c'; groupOpenid?: string } = {}) {
  const scope = overrides.scope ?? 'c2c';
  const msg = {
    kind: scope === 'group' ? 'group' : 'c2c',
    messageId: `msg-${Math.random().toString(36).slice(2, 10)}`,
    content: 'hello',
    senderId: scope === 'group' ? 'USER_A' : 'USER_123',
    senderName: 'Tester',
    attachments: [],
    replyTarget: { scope, targetId: scope === 'group' ? (overrides.groupOpenid ?? 'GROUP_1') : 'USER_123' },
    ...(scope === 'group' ? { groupOpenid: overrides.groupOpenid ?? 'GROUP_1', rawEventType: 'GROUP_MESSAGE_CREATE', mentions: [] } : {}),
    timestamp: Date.now(),
  } as any;
  const ctx = { state: {}, message: { content: 'hello' }, signal: undefined } as any;
  return { msg, ctx };
}

function makeAccount(overrides: { scope?: 'group' | 'c2c'; progressCard?: unknown; groups?: Record<string, unknown> } = {}): any {
  return {
    accountId: 'test-account',
    appId: 'x',
    config: {
      deliverDebounce: { enabled: false },
      streaming: false,
      ...(overrides.progressCard !== undefined ? { progressCard: overrides.progressCard } : {}),
      ...(overrides.groups ? { groups: overrides.groups } : {}),
    },
  };
}

function installFakeGateway() {
  const sentTexts: Array<{ target: any; text: string; opts: any }> = [];
  registerGateway('test-account', {
    sendText: async (target: any, text: string, opts?: any) => {
      sentTexts.push({ target, text, opts });
      return { id: `out-${sentTexts.length}`, timestamp: Date.now() };
    },
    sendMedia: async () => ({ id: 'media-out', timestamp: Date.now() }),
  } as never);
  return { sentTexts };
}

async function runDispatch(opts: {
  account: any;
  msg: any;
  ctx: any;
  midRun?: (captured: CapturedDispatch) => Promise<void> | void;
}): Promise<CapturedDispatch> {
  _resetAdaptersCache();
  const captured: CapturedDispatch = {};
  await dispatchToOpenClaw(opts.ctx, opts.msg, opts.account, makeFakeRuntime(captured, opts.midRun));
  return captured;
}

await test('c2c 默认启用：replyOptions 挂 onPlanUpdate + suppressDefaultToolProgressMessages', async () => {
  installFakeGateway();
  const captured = await runDispatch({ account: makeAccount(), msg: makeMsgAndCtx().msg, ctx: makeMsgAndCtx().ctx });
  assert.equal(typeof captured.replyOptions?.onPlanUpdate, 'function');
  assert.equal(captured.replyOptions?.suppressDefaultToolProgressMessages, true);
});

await test('端到端：onPlanUpdate → 卡片消息被动发送（挂入站 msgId）', async () => {
  clearQuotaCache();
  const { sentTexts } = installFakeGateway();
  const { msg, ctx } = makeMsgAndCtx();
  // 生产等价形态：入站事件处理器会为本轮 msg_id 预注册配额窗口
  // （无 receivedAt 的重建会被拒绝 ⇒ 卡片会降级主动）
  registerMsgIdWindow({
    accountId: 'test-account',
    msgId: msg.messageId,
    scope: 'c2c',
    receivedAt: Date.now(),
  });
  await runDispatch({
    account: makeAccount(),
    msg,
    ctx,
    midRun: async (captured) => {
      await captured.replyOptions!.onPlanUpdate({ phase: 'update', steps: STEPS_A });
    },
  });
  const card = sentTexts.find((s) => s.text.startsWith('📋 进度'));
  assert.ok(card, '应发出卡片消息');
  assert.ok(card!.text.includes('▸ pack 8.0(覆盖 8.0.tar, 沿用现有 logs.txt)'));
  assert.equal(card!.opts?.msgId, msg.messageId, '卡片走被动回复（挂 msgId）');
});

await test('端到端：deliver kind=final 后停止卡片发布（kind=tool 不停止）', async () => {
  clearQuotaCache();
  const { sentTexts } = installFakeGateway();
  const { msg, ctx } = makeMsgAndCtx();
  await runDispatch({
    account: makeAccount(),
    msg,
    ctx,
    midRun: async (captured) => {
      // verbose 工具进度通知：不停止发布
      await captured.delivery!.deliver!({ text: '工具进度通知' }, { kind: 'tool' });
      await captured.replyOptions!.onPlanUpdate({ phase: 'update', steps: STEPS_A });
      // final 投递：停止发布
      await captured.delivery!.deliver!({ text: '最终答案' }, { kind: 'final' });
      await captured.replyOptions!.onPlanUpdate({ phase: 'update', steps: STEPS_B });
    },
  });
  assert.equal(sentTexts.filter((s) => s.text.startsWith('📋 进度')).length, 1, 'tool 通知后可发送、final 后不再发卡片');
});

await test('群默认（scope=c2c）不挂 onPlanUpdate', async () => {
  installFakeGateway();
  const { msg, ctx } = makeMsgAndCtx({ scope: 'group' });
  const captured = await runDispatch({ account: makeAccount(), msg, ctx });
  assert.equal(captured.replyOptions?.onPlanUpdate, undefined);
  assert.equal(captured.replyOptions?.suppressDefaultToolProgressMessages, undefined);
});

await test('群 + scope=both 挂 onPlanUpdate', async () => {
  installFakeGateway();
  const { msg, ctx } = makeMsgAndCtx({ scope: 'group' });
  const captured = await runDispatch({
    account: makeAccount({ progressCard: { scope: 'both' } }),
    msg,
    ctx,
  });
  assert.equal(typeof captured.replyOptions?.onPlanUpdate, 'function');
});

await test('enabled=false 不挂 onPlanUpdate', async () => {
  installFakeGateway();
  const { msg, ctx } = makeMsgAndCtx();
  const captured = await runDispatch({
    account: makeAccount({ progressCard: { enabled: false } }),
    msg,
    ctx,
  });
  assert.equal(captured.replyOptions?.onPlanUpdate, undefined);
});

await test('room_event 群不挂 onPlanUpdate（结构性无卡片）', async () => {
  installFakeGateway();
  const { msg, ctx } = makeMsgAndCtx({ scope: 'group', groupOpenid: 'GROUP_ROOM' });
  const captured = await runDispatch({
    account: makeAccount({
      progressCard: { scope: 'both' },
      groups: { GROUP_ROOM: { unmentionedInbound: 'room_event' } },
    }),
    msg,
    ctx,
  });
  assert.equal(captured.replyOptions?.sourceReplyDeliveryMode, 'message_tool_only', '前置：确实是 room_event turn');
  assert.equal(captured.replyOptions?.onPlanUpdate, undefined);
});

// ── 汇总 ──

console.log(`\n${'='.repeat(50)}`);
if (failed > 0) {
  console.log(`✗ ${failed} failed, ${passed} passed`);
  for (const name of failedTests) console.log(`  - ${name}`);
  process.exit(1);
}
console.log(`✓ all ${passed} tests passed`);
