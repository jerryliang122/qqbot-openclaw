/**
 * 单题 ask_user 文本作答直提（仅 c2c）回归测试
 *
 * 背景：单题卡引导用户「直接回复」作答，改造前插件只把这条文本原样转发
 * 框架，「答案认领」完全依赖框架入站认领——多个静默失败闸门 ⇒ ask 挂到
 * 超时、用户无反馈。现在与多题同款插件直提
 * （`claimPendingAgentQuestionAnswer({ sessionKey, text })`）。
 *
 * 本文件锁定：
 * - pending 登记：带 / 不带 sessionKey（不带 ⇒ 不接管，走原路径转发）；
 * - 纯文本 + pending 单题 ⇒ 提交器被调用一次、文本**原样**、pending 清、不 dispatch；
 * - 斜杠命令 / 带附件 ⇒ 不接管（照旧转发）；
 * - 多题 pending 在场 ⇒ 单题捕获不介入（多题拦截层优先）；
 * - `invalid` ⇒ 回执 + pending 保持武装 + 不转发；
 * - `already-resolved` / `error` / `unsupported` ⇒ 回落转发（消息不丢）；
 * - 提交进行中再发文本 ⇒ 消费 + 回执、不转发；
 * - 答案来源仍是 `interaction-answer`（`resolveCommandIntakeSource` 行为不变）。
 *
 * 运行方式: npx tsx tests/ask-user-single-text.test.ts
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
    console.error(`  ✗ ${name}\n    ${msg}`);
    failed++;
    failedTests.push(name);
  }
}

// ── 真实模块 ──

const { dispatchToOpenClaw } = await import('../src/dispatch/dispatch.ts');
const { resolveCommandIntakeSource } = await import('../src/dispatch/dispatch.ts');
const { registerGateway, unregisterGateway } = await import('../src/outbound/outbound-service.ts');
const { _resetAdaptersCache } = await import('../src/adapter/resolve.ts');
const { clearQuotaCache, registerMsgIdWindow } = await import('../src/features/quota-manager.ts');
const {
  registerPendingSingleQuestion,
  registerPendingMultiQuestion,
  retirePendingMultiQuestion,
  findPendingSingleQuestionByConversation,
  findPendingMultiQuestionByConversation,
  markSingleQuestionSubmitting,
  markSingleQuestionSubmitFailed,
  getPendingSingleQuestionState,
  markSingleQuestionResolved,
  isPendingAskUserSessionOwner,
} = await import('../src/features/question-pending.ts');
const { recordSequentialAnswer } = await import('../src/features/question-sequential.ts');
const { setMultiQuestionSubmitterForTest, setClaimTimeoutForTest } = await import('../src/features/question-submit.ts');
const { enqueueC2CInboundMessage, resetC2CInboundDebouncersForTest, flushAllC2CInboundDebouncers } = await import('../src/features/inbound-debounce.ts');

/** 防抖 flush timer 是 unref 的：等待依赖 flush 的入队 promise 时挂 ref 心跳 */
async function keepAlive<T>(p: Promise<T>): Promise<T> {
  const heartbeat = setInterval(() => {}, 50);
  try {
    return await p;
  } finally {
    clearInterval(heartbeat);
  }
}

const ACCOUNT_ID = 'test-account';
const SENDER = 'USER_SINGLE';

const fakeLog = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  child: () => fakeLog,
} as any;

// ── 假提交器 ──

interface SubmitCall { sessionKey?: string; text: string }
let submitCalls: SubmitCall[] = [];
let submitImpl: (params: { sessionKey?: string; text: string }) => Promise<boolean> = async () => true;

function installFakeSubmitter(impl?: typeof submitImpl): void {
  submitCalls = [];
  submitImpl = impl ?? (async () => true);
  setMultiQuestionSubmitterForTest(async (params) => {
    submitCalls.push({ sessionKey: params.sessionKey, text: params.text });
    return submitImpl(params);
  });
}

function uninstallFakeSubmitter(): void {
  setMultiQuestionSubmitterForTest(null);
  submitCalls = [];
  submitLogArmed = false;
}

// 评审 3 用：日志陷阱开关（提交器 claim 成功后武装，log.info 抛错）
let submitLogArmed = false;
function armSubmitLogTrap(): void { submitLogArmed = true; }
function disarmSubmitLogTrap(): void { submitLogArmed = false; }

// ── 测试基础设施 ──

function makeFakeRuntime(counters?: { inboundRuns: number }) {
  const dispatchTurn = async () => ({ queuedFinal: true, counts: { final: 0 } });
  return {
    version: 'test',
    channel: {
      inbound: {
        dispatch: dispatchTurn,
        run: async (params: any) => {
          if (counters) counters.inboundRuns++;
          const adapter = params.adapter;
          const originalResolveTurn = adapter.resolveTurn;
          adapter.resolveTurn = (...args: any[]) => {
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
          await params.adapter.resolveTurn({}, 'provider_message_sending', {}).runDispatch?.();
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

function makeMsgAndCtx(opts: { content: string; messageId: string; attachments?: unknown[]; senderId?: string }) {
  const senderId = opts.senderId ?? SENDER;
  const msg = {
    kind: 'c2c',
    messageId: opts.messageId,
    content: opts.content,
    senderId,
    senderName: 'Tester',
    attachments: opts.attachments ?? [],
    replyTarget: { scope: 'c2c', targetId: senderId },
    timestamp: Date.now(),
  } as any;
  const ctx = {
    state: {},
    message: { content: opts.content },
    signal: new AbortController().signal,
  } as any;
  return { msg, ctx };
}

function makeAccount(): any {
  return {
    accountId: ACCOUNT_ID,
    appId: 'x',
    config: { deliverDebounce: { enabled: false }, streaming: false },
  };
}

interface RecordedSend { target: any; text: string; opts: any }

function installFakeGateway() {
  const sent: RecordedSend[] = [];
  const gw: any = {
    sendText: async (target: any, text: string, sendOpts: any) => {
      sent.push({ target, text, opts: sendOpts });
      return { id: `out-${sent.length}` };
    },
    sendMedia: async () => ({ id: 'media-out' }),
  };
  registerGateway(ACCOUNT_ID, gw);
  return { sent, gw };
}

/** 派发一条 c2c 普通消息（直发路径，不经防抖），返回派发是否发生 */
async function dispatchPlain(opts: { content: string; messageId: string; attachments?: unknown[] }) {
  _resetAdaptersCache();
  const { msg, ctx } = makeMsgAndCtx(opts);
  const counters = { inboundRuns: 0 };
  const runtime = makeFakeRuntime(counters);
  await dispatchToOpenClaw(ctx, msg, makeAccount(), runtime);
  return counters.inboundRuns;
}

/** 经入队口派发（真实接管路径），返回 { handled, forwarded, sent } */
async function fireEnqueue(opts: {
  content: string;
  messageId: string;
  attachments?: unknown[];
  senderId?: string;
}, log: any = fakeLog) {
  _resetAdaptersCache();
  const { msg, ctx } = makeMsgAndCtx(opts);
  const counters = { inboundRuns: 0 };
  const runtime = makeFakeRuntime(counters);
  const { sent, gw } = installFakeGateway();
  const account = makeAccount();
  try {
    const handled = await enqueueC2CInboundMessage(ctx, msg, account, runtime, log);
    return { handled, forwarded: counters.inboundRuns > 0, sent };
  } finally {
    unregisterGateway(ACCOUNT_ID, gw);
  }
}

function makeQuestionId(seed: string): string {
  return `ask_${seed.padEnd(32, '0').slice(0, 32).replace(/[^a-f0-9]/g, '0')}`;
}

function armPending(opts: { sessionKey?: string; qid?: string; senderId?: string } = {}) {
  const qid = opts.qid ?? makeQuestionId(Math.random().toString(16).slice(2));
  registerPendingSingleQuestion(ACCOUNT_ID, qid, 'c2c', opts.senderId ?? SENDER, 30_000, 'M_ANCHOR', opts.sessionKey);
  return qid;
}

function armMultiPending(opts: { sessionKey?: string; senderId?: string } = {}) {
  const qid = `ask_${'d'.repeat(32)}`;
  registerPendingMultiQuestion(
    ACCOUNT_ID, qid, 'c2c', opts.senderId ?? SENDER,
    [
      { header: '甲', question: 'q1', options: ['a1', 'a2'] },
      { header: '乙', question: 'q2', options: ['b1', 'b2'] },
    ],
    30_000,
    undefined,
    opts.sessionKey,
  );
  return qid;
}

async function fresh(name: string, fn: () => Promise<void> | void) {
  clearQuotaCache();
  resetC2CInboundDebouncersForTest();
  await test(name, fn);
}

// ── 1. 登记与形状 ──

group('1. pending 登记：sessionKey 形状');

await fresh('登记不带 sessionKey ⇒ find 返回形状与旧版逐字相同', () => {
  const qid = makeQuestionId('aa');
  registerPendingSingleQuestion(ACCOUNT_ID, qid, 'c2c', 'peer-shape', 30_000);
  assert.deepEqual(findPendingSingleQuestionByConversation(ACCOUNT_ID, 'c2c', 'peer-shape'), { questionId: qid });
  markSingleQuestionResolved(qid);
});

await fresh('登记带 sessionKey ⇒ find 返回带 sessionKey', () => {
  const qid = armPending({ sessionKey: 'qqbot:test:k1' });
  assert.deepEqual(findPendingSingleQuestionByConversation(ACCOUNT_ID, 'c2c', SENDER), {
    questionId: qid,
    sessionKey: 'qqbot:test:k1',
  });
  markSingleQuestionResolved(qid);
});

await fresh('提交锁：armed ⇒ true；已持有 ⇒ false；释放后可再取', () => {
  const qid = armPending({ sessionKey: 'qqbot:test:k2' });
  assert.equal(markSingleQuestionSubmitting(qid), true);
  assert.equal(getPendingSingleQuestionState(qid)!.submitting, true);
  assert.equal(markSingleQuestionSubmitting(qid), false);
  markSingleQuestionSubmitFailed(qid);
  assert.equal(getPendingSingleQuestionState(qid)!.submitting, false);
  assert.equal(markSingleQuestionSubmitting(qid), true, '释放后可重取');
  markSingleQuestionSubmitFailed(qid);
  markSingleQuestionResolved(qid);
});

await fresh('提交锁：已过期 / 不存在 ⇒ false', () => {
  const qid = `ask_${'e'.repeat(32)}`;
  registerPendingSingleQuestion(ACCOUNT_ID, qid, 'c2c', 'peer-exp', 0);
  assert.equal(markSingleQuestionSubmitting(qid), false, '已过期 ⇒ 取锁失败');
  assert.equal(markSingleQuestionSubmitting(`ask_${'f'.repeat(32)}`), false, '不存在 ⇒ 取锁失败');
});

// ── 2. 直提成功路径 ──

group('2. 纯文本直提（成功）');

await fresh('纯文本 + pending 带 sessionKey ⇒ 提交一次、文本原样、pending 清、不转发', async () => {
  armPending({ sessionKey: 'qqbot:test:USER_SINGLE' });
  installFakeSubmitter();
  try {
    const answer = '第 二 个 选 项\n中间换行也原样保留';
    const { handled, forwarded } = await fireEnqueue({ content: answer, messageId: 'M_S1' });
    assert.equal(handled, true, '必须接管');
    assert.equal(forwarded, false, '不得转发框架');
    assert.equal(submitCalls.length, 1, '提交器调用一次');
    assert.equal(submitCalls[0]!.text, answer, '提交文本 = 用户输入原样（含换行）');
    assert.equal(submitCalls[0]!.sessionKey, 'qqbot:test:USER_SINGLE', '带框架 sessionKey');
    assert.equal(findPendingSingleQuestionByConversation(ACCOUNT_ID, 'c2c', SENDER), undefined, 'submitted ⇒ pending 清');
  } finally {
    uninstallFakeSubmitter();
  }
});

await fresh('无 sessionKey ⇒ 不接管，照旧转发框架', async () => {
  armPending({});
  installFakeSubmitter();
  try {
    const { handled, forwarded } = await fireEnqueue({ content: '我的答案', messageId: 'M_S2' });
    assert.equal(submitCalls.length, 0, '无 sessionKey 不得直提');
    assert.equal(forwarded, true, '走原路径转发（防抖旁路 → dispatch）');
    void handled;
  } finally {
    uninstallFakeSubmitter();
  }
});

// ── 3. 逃生通道 / 不介入 ──

group('3. 逃生通道与多题优先');

await fresh('斜杠命令 ⇒ 不接管，照旧 dispatch', async () => {
  armPending({ sessionKey: 'qqbot:test:USER_SINGLE' });
  installFakeSubmitter();
  try {
    const { handled, forwarded } = await fireEnqueue({ content: '/status', messageId: 'M_S3' });
    assert.equal(submitCalls.length, 0, '命令不得当答案提交');
    assert.equal(forwarded, true, '斜杠命令是逃生通道，照旧转发');
    void handled;
  } finally {
    uninstallFakeSubmitter();
  }
});

await fresh('带附件 ⇒ 不接管，照旧转发框架', async () => {
  armPending({ sessionKey: 'qqbot:test:USER_SINGLE' });
  installFakeSubmitter();
  try {
    const { handled, forwarded } = await fireEnqueue({
      content: '看这张图',
      messageId: 'M_S4',
      attachments: [{ contentType: 'image', url: 'https://example.test/x.png' }],
    });
    assert.equal(submitCalls.length, 0, '带附件不得当答案提交');
    assert.equal(forwarded, true, '附件消息照旧放行');
    void handled;
  } finally {
    uninstallFakeSubmitter();
  }
});

await fresh('统一 conversation 索引：同会话登记单题 ⇒ 多题 pending 退役（一会话一单）', async () => {
  const multiQid = armMultiPending();
  armPending({ sessionKey: 'qqbot:test:USER_SINGLE' });
  installFakeSubmitter();
  try {
    assert.equal(
      findPendingMultiQuestionByConversation(ACCOUNT_ID, 'c2c', SENDER),
      undefined,
      '多题 pending 必须被同会话的单题登记顶掉（统一 store：同一会话同一时刻只有一单）',
    );
    assert.equal(
      recordMultiAnswer(multiQid).status,
      'terminal',
      '被顶掉的多题按 terminal 静默忽略（旧卡片点不动）',
    );
    const { handled, forwarded } = await fireEnqueue({ content: '单题的答案', messageId: 'M_S5' });
    assert.equal(handled, true, '单题拦截层接管');
    assert.equal(forwarded, false, '不得转发框架');
    assert.equal(submitCalls.length, 1, '单题直提一次');
  } finally {
    retirePendingMultiQuestion(`ask_${'d'.repeat(32)}`);
    uninstallFakeSubmitter();
  }
});

// ── 4. 失败语义 ──

group('4. 提交结果语义表');

await fresh('invalid ⇒ 回执 + pending 保持武装 + 不转发', async () => {
  armPending({ sessionKey: 'qqbot:test:USER_SINGLE' });
  installFakeSubmitter(async () => {
    const err: any = new Error('invalid answer');
    err.code = 'INVALID_REQUEST';
    err.details = { reason: 'QUESTION_INVALID_ANSWER' };
    throw err;
  });
  try {
    const { forwarded, sent } = await fireEnqueue({ content: '坏答案', messageId: 'M_S6' });
    assert.equal(forwarded, false, 'invalid 不转发框架');
    const receipt = sent.find((s) => String(s.text).includes('答案没被接受'));
    assert.ok(receipt, '必须回执「答案没被接受」');
    assert.ok(
      findPendingSingleQuestionByConversation(ACCOUNT_ID, 'c2c', SENDER),
      'pending 保持武装（可重答、按钮仍可用）',
    );
    assert.equal(getPendingSingleQuestionState(submitCalls[0] ? findPendingSingleQuestionByConversation(ACCOUNT_ID, 'c2c', SENDER)!.questionId : '')?.submitting ?? false, false, '锁已释放');
  } finally {
    uninstallFakeSubmitter();
  }
});

await fresh('already-resolved ⇒ 回落转发（消息不丢）+ warn 留痕', async () => {
  armPending({ sessionKey: 'qqbot:test:USER_SINGLE' });
  installFakeSubmitter(async () => false);
  try {
    const { forwarded } = await fireEnqueue({ content: '迟到的答案', messageId: 'M_S7' });
    assert.equal(submitCalls.length, 1, '确实先尝试过直提');
    assert.equal(forwarded, true, '回落原路径转发框架（不吞消息）');
  } finally {
    uninstallFakeSubmitter();
  }
});

await fresh('error ⇒ 回落转发（消息不丢）', async () => {
  armPending({ sessionKey: 'qqbot:test:USER_SINGLE' });
  installFakeSubmitter(async () => { throw new Error('transport down'); });
  try {
    const { forwarded } = await fireEnqueue({ content: '网络挂了也要留话', messageId: 'M_S8' });
    assert.equal(forwarded, true, '回落转发，消息不得被吞');
  } finally {
    uninstallFakeSubmitter();
  }
});

await fresh('提交进行中再发文本 ⇒ 消费 + 回执、不转发', async () => {
  armPending({ sessionKey: 'qqbot:test:USER_SINGLE' });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  installFakeSubmitter(async () => {
    await gate;
    return true;
  });
  try {
    // 第一条：拿锁进入提交窗口（不 await——锁在同步决策段已置上）
    const first = fireEnqueue({ content: '第一个答案', messageId: 'M_S9A' });
    // 等微任务排空，保证第一条约真的已拿锁
    await new Promise((r) => setTimeout(r, 20));
    const second = await fireEnqueue({ content: '怎么没反应？', messageId: 'M_S9B' });
    assert.equal(second.handled, true, '窗口内文本仍被接管');
    assert.equal(second.forwarded, false, '窗口内文本绝不转发框架');
    const receipt = second.sent.find((s) => String(s.text).includes('正在提交答案'));
    assert.ok(receipt, '必须回执「正在提交答案，请稍候」');
    assert.equal(submitCalls.length, 1, '窗口内文本不得触发第二次提交');
    release();
    const firstResult = await first;
    assert.equal(firstResult.forwarded, false);
    assert.equal(
      findPendingSingleQuestionByConversation(ACCOUNT_ID, 'c2c', SENDER),
      undefined,
      '第一单 submitted ⇒ pending 清',
    );
  } finally {
    release();
    uninstallFakeSubmitter();
  }
});

await fresh('提交窗口内意外抛错 ⇒ 锁必须释放 + 消息不吞（回落转发）', async () => {
  const qid = armPending({ sessionKey: 'qqbot:test:USER_SINGLE' });
  installFakeSubmitter();
  // thunk 的第一条日志抛错（一次性）⇒ 模拟提交窗口内的意外异常；runtime 缺
  // inbound.run ⇒ dispatch 早退（不清 pending），便于断言锁已释放。
  let armed = true;
  const explodingLog = {
    info: () => {
      if (!armed) return;
      armed = false;
      throw new Error('logger exploded');
    },
    warn: () => {},
    error: () => {},
    debug: () => {},
    child: () => explodingLog,
  } as any;
  _resetAdaptersCache();
  const { msg, ctx } = makeMsgAndCtx({ content: '意外也要留话', messageId: 'M_S10' });
  const runtime = makeFakeRuntime();
  delete (runtime as any).channel.inbound.run;
  try {
    await enqueueC2CInboundMessage(ctx, msg, makeAccount(), runtime, explodingLog);
    assert.equal(submitCalls.length, 0, '抛错发生在提交之前');
    assert.ok(
      findPendingSingleQuestionByConversation(ACCOUNT_ID, 'c2c', SENDER),
      'pending 未被清（dispatch 早退）',
    );
    assert.equal(
      getPendingSingleQuestionState(qid)!.submitting,
      false,
      '锁必须释放——否则该会话后续文本会被「正在提交」吞到 TTL',
    );
    // 后续文本仍能正常直提 ⇒ 证明没有被上一条留下的锁卡住
    const second = await fireEnqueue({ content: '重答一次', messageId: 'M_S11' });
    assert.equal(second.forwarded, false, '后续答案仍走直提');
    assert.equal(submitCalls.length, 1, '锁已释放 ⇒ 第二次提交照常发生');
  } finally {
    uninstallFakeSubmitter();
    markSingleQuestionResolved(qid);
  }
});

// ── 5. 来源口径 ──

group('5. 答案来源口径（resolveCommandIntakeSource 行为不变）');

await fresh('pending 单题在场 + 非命令 ⇒ 来源 interaction-answer', () => {
  const qid = makeQuestionId('ab');
  registerPendingSingleQuestion(ACCOUNT_ID, qid, 'c2c', 'peer-src', 30_000);
  assert.equal(
    resolveCommandIntakeSource({ chatScope: 'c2c', hasPendingSingleQuestion: true, isCommandCandidate: false }),
    'interaction-answer',
  );
    assert.equal(
      resolveCommandIntakeSource({ chatScope: 'c2c', hasPendingSingleQuestion: true, isCommandCandidate: true }),
      'current-text',
      '命令候选不升格为答案来源（答题期间 /new 照常可用）',
    );
  markSingleQuestionResolved(qid);
});

await fresh('无 pending 单题 ⇒ 来源 current-text（行为不变）', () => {
  assert.equal(
    resolveCommandIntakeSource({ chatScope: 'c2c', hasPendingSingleQuestion: false, isCommandCandidate: false }),
    'current-text',
  );
});

// ── 6. 红线守卫 ──

group('6. 红线守卫');

await test('直提只走官方认领通道，不合成入站消息', async () => {
  const { readFileSync } = await import('node:fs');
  // 单题直提 planner 已迁到 question-inbound.ts：该文件不得构造入站事件
  //（合成入站 = steer 进挂起 run，红线）
  const src = readFileSync(new URL('../src/features/question-inbound.ts', import.meta.url), 'utf-8');
  assert.ok(
    src.includes('function planSingleQuestionTextCapture'),
    '前置：单题直提 planner 应在该文件',
  );
  assert.ok(!/enqueueC2CInboundMessage\s*\(/.test(src), '单题直提不得合成入站消息');
  const debounceSrc = readFileSync(new URL('../src/features/inbound-debounce.ts', import.meta.url), 'utf-8');
  // 入队口保持**单一** textCapture 早退分支（c2c-arrival-order 唯一 await 守卫的载体）
  const earlyBranch = debounceSrc.slice(
    debounceSrc.indexOf('export async function enqueueC2CInboundMessage'),
    debounceSrc.indexOf('const cfg = (getAdapters'),
  ).split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  assert.ok(earlyBranch.includes('await textCapture.capture();'), '早退分支必须仍是 await textCapture.capture()');
  assert.equal((earlyBranch.match(/await /g) ?? []).length, 1, '早退分支内只允许这一个 await（剥注释后）');
  const submitSrc = readFileSync(new URL('../src/features/question-submit.ts', import.meta.url), 'utf-8');
  assert.ok(submitSrc.includes('claimPendingAgentQuestionAnswer'), '提交必须走框架官方认领通道');
  assert.ok(
    submitSrc.includes('export const submitQuestionAnswerText = submitMultiQuestionAnswer'),
    '单题直提复用多题提交器（同一官方通道）',
  );
});

// ── 7. PR #285 评审修复 ──

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

group('7. 评审 1a：同 session 旧 pending 退役（dmScope=main 共享 session）');

await fresh('同 sessionKey 登记新单题 ⇒ 旧单题退役、旧用户文本不直提、照旧转发', async () => {
  // A 登记单题 pending（sessionKey=S）；随后 B 在同一 session（S）发起新题
  const qidA = armPending({ sessionKey: 'qqbot:test:shared-session', senderId: 'PEER_A' });
  armPending({ sessionKey: 'qqbot:test:shared-session', senderId: 'PEER_B' });
  installFakeSubmitter();
  try {
    assert.equal(
      findPendingSingleQuestionByConversation(ACCOUNT_ID, 'c2c', 'PEER_A'),
      undefined,
      'A 的陈旧 pending 必须被退役',
    );
    assert.ok(
      findPendingSingleQuestionByConversation(ACCOUNT_ID, 'c2c', 'PEER_B'),
      'B 的 pending 武装',
    );
    const pendingFire = fireEnqueue({ content: 'A 的迟到答案', messageId: 'M_R1', senderId: 'PEER_A' });
    await sleep(20); // 等入队落入防抖缓冲
    const heartbeat = setInterval(() => {}, 50);
    try {
      await flushAllC2CInboundDebouncers();
    } finally {
      clearInterval(heartbeat);
    }
    const { forwarded } = await pendingFire;
    assert.equal(submitCalls.length, 0, 'A 的文本不得直提（会命中 B 的新题）');
    assert.equal(forwarded, true, '照旧走原路径转发');
  } finally {
    uninstallFakeSubmitter();
    retirePendingSingleFor('PEER_B');
  }
});

await fresh('同 sessionKey 登记**多题** pending ⇒ 旧单题退役、不直提', async () => {
  const qidA = armPending({ sessionKey: 'qqbot:test:shared-session-2', senderId: 'PEER_A' });
  const multiQid = armMultiPending({ sessionKey: 'qqbot:test:shared-session-2', senderId: 'PEER_B' });
  installFakeSubmitter();
  try {
    assert.equal(
      findPendingSingleQuestionByConversation(ACCOUNT_ID, 'c2c', 'PEER_A'),
      undefined,
      'A 的单题 pending 必须被多题登记退役',
    );
    const pendingFire = fireEnqueue({ content: 'A 的迟到答案', messageId: 'M_R2', senderId: 'PEER_A' });
    await sleep(20);
    const heartbeat = setInterval(() => {}, 50);
    try {
      await flushAllC2CInboundDebouncers();
    } finally {
      clearInterval(heartbeat);
    }
    const { forwarded } = await pendingFire;
    assert.equal(submitCalls.length, 0, '不得直提');
    assert.equal(forwarded, true, '照旧转发');
    assert.ok(
      isPendingAskUserSessionOwner('qqbot:test:shared-session-2', multiQid),
      'session 索引归属新多题',
    );
    void qidA;
  } finally {
    uninstallFakeSubmitter();
    retirePendingMultiQuestion(multiQid);
  }
});

group('7c. 评审 2：认领超时（结果未知）不回落转发');

await fresh('claim 超时后才 resolve(true) ⇒ 不转发、回执超时、pending 武装、无二次 dispatch', async () => {
  armPending({ sessionKey: 'qqbot:test:USER_SINGLE' });
  setClaimTimeoutForTest(10);
  installFakeSubmitter(async () => {
    // 底层 claim 挂 40ms 才成功——本地 10ms 已判超时（结果未知）
    await sleep(40);
    return true;
  });
  try {
    const { forwarded, sent } = await fireEnqueue({ content: '慢答案', messageId: 'M_R5' });
    assert.equal(submitCalls.length, 1, '只提交一次');
    assert.equal(forwarded, false, '超时（结果未知）绝不回落转发');
    const receipt = sent.find((s) => String(s.text).includes('答案提交超时'));
    assert.ok(receipt, '必须回执超时');
    assert.ok(
      findPendingSingleQuestionByConversation(ACCOUNT_ID, 'c2c', SENDER),
      'pending 保持武装（用户可重试）',
    );
    await sleep(60); // 等底层 promise 落地——原答案不得被二次处理/转发
    const pendingFire = fireEnqueue({ content: '第二条消息', messageId: 'M_R5B' });
    await sleep(20);
    const heartbeat = setInterval(() => {}, 50);
    try {
      await flushAllC2CInboundDebouncers();
    } finally {
      clearInterval(heartbeat);
    }
    const { forwarded: forwardedAgain } = await pendingFire;
    assert.equal(forwardedAgain, false, '新答案仍被接管（pending 武装可重试）');
    assert.equal(submitCalls.length, 2, '第二次提交来自**新**消息');
    assert.equal(submitCalls[0]!.text, '慢答案', '第一次提交 = 原答案');
    assert.equal(submitCalls[1]!.text, '第二条消息', '底层落地不会让原答案被重复提交');
  } finally {
    setClaimTimeoutForTest(null);
    uninstallFakeSubmitter();
  }
});

group('7d. 评审 3：成功日志抛错不改变提交结果');

await fresh('claim 返回 true 后 log.info 抛错 ⇒ 仍 submitted（pending 清、不转发、提交一次）', async () => {
  armPending({ sessionKey: 'qqbot:test:USER_SINGLE' });
  installFakeSubmitter(async () => {
    armSubmitLogTrap(); // claim 成功后武装日志陷阱
    return true;
  });
  const captured: string[] = [];
  const trapLog: any = {
    info: (m: unknown) => {
      const line = String(m);
      captured.push(line);
      // 只炸提交器内部的成功日志（精确匹配，thunk 自己的日志不炸）
      if (submitLogArmed && line.startsWith('[question] answer submitted')) throw new Error('logger exploded');
    },
    warn: (m: unknown) => { captured.push(String(m)); },
    error: (m: unknown) => { captured.push(String(m)); },
    debug: () => {},
    child: () => trapLog,
  };
  try {
    const { forwarded } = await fireEnqueue({ content: '日志会炸的答案', messageId: 'M_R6' }, trapLog);
    assert.equal(submitCalls.length, 1, '提交器调用一次');
    assert.equal(forwarded, false, '绝不因日志抛错而回落转发');
    assert.equal(
      findPendingSingleQuestionByConversation(ACCOUNT_ID, 'c2c', SENDER),
      undefined,
      'submitted ⇒ pending 已清',
    );
  } finally {
    disarmSubmitLogTrap();
    uninstallFakeSubmitter();
  }
});

group('7e. 评审 4：提交文本原样（含首尾空白）');

await fresh('首尾空白与换行逐字保留', async () => {
  armPending({ sessionKey: 'qqbot:test:USER_SINGLE' });
  installFakeSubmitter();
  try {
    const answer = '  答案中间  保留空格  \n尾随换行\n';
    const { forwarded } = await fireEnqueue({ content: answer, messageId: 'M_R7' });
    assert.equal(submitCalls.length, 1);
    assert.equal(submitCalls[0]!.text, answer, '提交文本必须与用户输入逐字相同（含首尾空白）');
    assert.equal(forwarded, false);
  } finally {
    uninstallFakeSubmitter();
  }
});

function recordMultiAnswer(questionId: string): { status: string } {
  return recordSequentialAnswer(questionId, 0, 0);
}

function retirePendingSingleFor(targetId: string): void {
  const pending = findPendingSingleQuestionByConversation(ACCOUNT_ID, 'c2c', targetId);
  if (pending) markSingleQuestionResolved(pending.questionId);
}

// ── 8. PR #286 评审修复：单题 pending TTL 覆盖框架最长超时 ──

group('8. 默认 TTL 覆盖框架上限（3600s + 10min 余量 = 70min）');

/**
 * 时钟推进手法：登记（真实 Date.now 算 expiresAtMs）之后覆盖 Date.now，
 * finally 恢复原实现。cleanup 定时器是真实 setTimeout（70min，unref），
 * 测试里不会触发；推进量远大于防抖窗口（秒级），不影响到达戳逻辑。
 */
async function withClockShift<T>(shiftMs: number, fn: () => Promise<T> | T): Promise<T> {
  const realNow = Date.now;
  const base = realNow();
  Date.now = () => base + shiftMs;
  try {
    return await fn();
  } finally {
    Date.now = realNow;
  }
}

await fresh('60 分钟有效的题在第 35 分钟收到答案 ⇒ 直提一次、不转发（TTL 恒不短于框架生命周期）', async () => {
  // 默认 TTL（不显式传 ttlMs），模拟模型指定 timeoutSeconds = 3600 的题
  const qid = registerPendingSingleQuestion(ACCOUNT_ID, makeQuestionId('cc'), 'c2c', SENDER, undefined, 'M_ANCHOR', 'qqbot:test:USER_SINGLE');
  installFakeSubmitter();
  try {
    const { forwarded } = await withClockShift(35 * 60 * 1000, async () =>
      fireEnqueue({ content: '迟到但仍在题内的答案', messageId: 'M_T1' }),
    );
    assert.equal(submitCalls.length, 1, '直提一次');
    assert.equal(forwarded, false, '不转发框架');
    assert.equal(
      findPendingSingleQuestionByConversation(ACCOUNT_ID, 'c2c', SENDER),
      undefined,
      'submitted ⇒ pending 清',
    );
  } finally {
    uninstallFakeSubmitter();
    markSingleQuestionResolved(qid);
  }
});

await fresh('默认 TTL 下推进到 3600s + 5min ⇒ 仍直提、不转发（TTL 覆盖框架上限）', async () => {
  const qid = registerPendingSingleQuestion(ACCOUNT_ID, makeQuestionId('cd'), 'c2c', SENDER, undefined, 'M_ANCHOR', 'qqbot:test:USER_SINGLE');
  installFakeSubmitter();
  try {
    const { forwarded } = await withClockShift((3600 + 5 * 60) * 1000, async () =>
      fireEnqueue({ content: '一小时后仍在题内的答案', messageId: 'M_T2' }),
    );
    assert.equal(submitCalls.length, 1, 'TTL 未到期 ⇒ 仍直提');
    assert.equal(forwarded, false, '不转发框架');
    assert.equal(
      findPendingSingleQuestionByConversation(ACCOUNT_ID, 'c2c', SENDER),
      undefined,
      'submitted ⇒ pending 清',
    );
  } finally {
    uninstallFakeSubmitter();
    markSingleQuestionResolved(qid);
  }
});

await fresh('推进到默认 TTL（70min）之后 ⇒ 不接管、照旧转发（消息不丢）', async () => {
  const qid = registerPendingSingleQuestion(ACCOUNT_ID, makeQuestionId('ce'), 'c2c', SENDER, undefined, 'M_ANCHOR', 'qqbot:test:USER_SINGLE');
  installFakeSubmitter();
  try {
    // 照旧转发 ⇒ 走防抖缓冲：flush timer 是 unref 的（同既有约定），用
    // 「入队不等待 + 显式 flushAll + ref 心跳」手法（同测试 7c），不走
    // await fireEnqueue（会因 timer unref 永不结算）。时钟推进须覆盖
    // 入队同步拦截段的过期判定，故包住整个流程。
    await withClockShift((70 * 60 + 60) * 1000, async () => {
      const pendingFire = fireEnqueue({ content: 'TTL 过期后的普通消息', messageId: 'M_T3' });
      await sleep(20);
      const heartbeat = setInterval(() => {}, 50);
      try {
        await flushAllC2CInboundDebouncers();
      } finally {
        clearInterval(heartbeat);
      }
      const result = await pendingFire;
      assert.equal(submitCalls.length, 0, '插件侧 TTL 到期 ⇒ 不再直提');
      assert.equal(result.forwarded, true, '照旧转发框架（消息不丢）');
    });
  } finally {
    uninstallFakeSubmitter();
    markSingleQuestionResolved(qid);
  }
});

// 「框架侧题目已到期（提交器返回 false）⇒ 不吞消息、照旧转发」由既有
// 「already-resolved ⇒ 回落转发（消息不丢）+ warn 留痕」用例覆盖（提交器
// 返回 false = readClaimableQuestion 查不到挂起记录的同款语义），不重复。

// ── 汇总 ──

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.error('failed:', failedTests);
  process.exit(1);
}
void dispatchPlain;
