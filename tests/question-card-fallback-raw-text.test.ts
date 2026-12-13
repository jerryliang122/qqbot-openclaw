/**
 * 多题卡兜底发「英文原文」——已知缺陷基线（issue #208，PR-3 阶段 0）
 *
 * 背景：框架的 ask_user 多问题投递文本由 core 的
 * `formatAgentHarnessUserInputPrompt` 生成，**是英文原文**：
 *
 * ```
 * Question for you:
 *
 * 1. 甲
 * 第一题？
 * 1. a1
 * 2. a2
 * ...
 * Reply by number or question id. ...
 * ```
 *
 * 插件用 `parseMultiQuestionPrompt` 反解结构、用 `formatMultiQuestionCard` /
 * `renderSequentialCard` 渲染成**中文题卡**（正文含「第 1/3 题」等）。
 *
 * ⚠️ **当前缺陷（issue #208）**：题卡发送失败时，dispatch 走**纯文本兜底**，
 * 兜底发出去的是**未经渲染的英文原文**（payload.text 原样），不是中文渲染的
 * 题卡正文 —— 用户看到的是一段机器生成的英文题目列表。
 *
 * 本文件把**当前的错误行为钉成测试**（阶段 0 语义：钉住现状，不修）。
 * 阶段 2 修完之后，本文件里标记为「当前缺陷」的两条用例应当**变红**——
 * 那正是「修对了」的信号。阶段 2 需要把这两条断言改成新期望（中文兜底正文）。
 *
 * 运行方式: npx tsx tests/question-card-fallback-raw-text.test.ts
 */
import assert from 'node:assert/strict';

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

const { dispatchToOpenClaw } = await import('../src/dispatch/dispatch.ts');
const { registerGateway, unregisterGateway } = await import('../src/outbound/outbound-service.ts');
const { _resetAdaptersCache } = await import('../src/adapter/resolve.ts');
const { clearQuotaCache } = await import('../src/features/quota-manager.ts');

// ── 假运行时 / 假网关 ──

const ACCOUNT_ID = 'test-account';
const QID = `ask_${'b'.repeat(32)}`;

function makeFakeRuntime(opts: {
  onInboundRun?: (params: any) => Promise<any>;
  dispatchReply?: (params: any) => any;
} = {}) {
  const dispatchTurn = async (params: any) => {
    if (!opts.dispatchReply) throw new Error('test dispatchReply not configured');
    return opts.dispatchReply(params);
  };
  return {
    version: 'test',
    channel: {
      inbound: {
        dispatch: dispatchTurn,
        run: async (params: any) => {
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
          return await opts.onInboundRun!(params);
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

function makeMsgAndCtx(opts: { scope?: 'group' | 'c2c'; targetId?: string; messageId: string }) {
  const scope = opts.scope ?? 'c2c';
  const targetId = opts.targetId ?? 'USER_123';
  const msg = {
    kind: scope,
    messageId: opts.messageId,
    content: 'hello',
    senderId: 'USER_123',
    senderName: 'Tester',
    attachments: [],
    replyTarget: { scope, targetId },
    timestamp: Date.now(),
  } as any;
  const ctx = {
    state: {},
    message: { content: 'hello' },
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

interface RecordedSend {
  target: any;
  text: string;
  opts: any;
}

/**
 * 假网关：按需让「带 keyboard 的题卡发送」失败，其余（纯文本兜底）成功。
 *
 * 这样才能观察到兜底到底发了什么文本——若两者都失败就看不到兜底内容。
 */
function installFakeGateway(opts: { failCard: boolean }) {
  const sent: RecordedSend[] = [];
  const gw: any = {
    sendText: async (target: any, text: string, sendOpts: any) => {
      if (opts.failCard && sendOpts?.keyboard) {
        throw new Error('question card rejected by platform');
      }
      sent.push({ target, text, opts: sendOpts });
      return { id: `out-${sent.length}` };
    },
    sendMedia: async () => ({ id: 'media-out' }),
  };
  registerGateway(ACCOUNT_ID, gw);
  return { sent, gw };
}

const THREE_QUESTION_TEXT = [
  'Question for you:',
  '',
  '1. 甲', '第一题？', '1. a1', '2. a2',
  '',
  '2. 乙', '第二题？', '1. b1', '2. b2',
  '',
  '3. 丙', '第三题？', '1. c1', '2. c2',
  '',
  'Reply by number or question id. Use a declared option where choices are fixed.',
].join('\n');

const THREE_QUESTION_PAYLOAD = {
  text: THREE_QUESTION_TEXT,
  channelData: { askUser: { questionId: QID } },
};

async function deliverAskUser(payload: any, opts: {
  messageId: string;
  scope?: 'group' | 'c2c';
  targetId?: string;
  failCard: boolean;
}) {
  _resetAdaptersCache();
  clearQuotaCache();
  const { msg, ctx } = makeMsgAndCtx({
    messageId: opts.messageId,
    scope: opts.scope ?? 'c2c',
    targetId: opts.targetId ?? 'USER_123',
  });
  const runtime = makeFakeRuntime({
    onInboundRun: async (params: any) => {
      const plan = params.adapter.resolveTurn({}, 'provider_message_sending', {});
      await plan.runDispatch();
      return { dispatched: true };
    },
    dispatchReply: async (params2: any) => {
      await params2.delivery.deliver?.(payload, { kind: 'final' });
      return { queuedFinal: true, counts: { final: 1 } };
    },
  });
  const { sent, gw } = installFakeGateway({ failCard: opts.failCard });
  try {
    await dispatchToOpenClaw(ctx, msg, makeAccount(), runtime);
  } finally {
    unregisterGateway(ACCOUNT_ID, gw);
  }
  return { sent };
}

group('对照：题卡发送成功 ⇒ 发中文渲染卡文（不是英文原文）');

await test('c2c 顺序发题成功 ⇒ 正文含「第 1/3 题」、不含英文 intro 行', async () => {
  const { sent } = await deliverAskUser(THREE_QUESTION_PAYLOAD, {
    messageId: 'M_OK_1',
    failCard: false,
  });
  assert.equal(sent.length, 1, `顺序发题首轮只发 1 张卡，实际 ${sent.length}`);
  const body = String(sent[0]!.text ?? '');
  assert.ok(body.includes('第 1/3 题'), '成功路径应发中文渲染卡文');
  assert.ok(!body.includes('Question for you:'), '成功路径不得发英文原文');
  assert.ok(!body.includes('Reply by number or question id.'), '成功路径不得发英文原文');
});

group('当前缺陷（issue #208）：题卡发送失败 ⇒ 兜底发英文原文');

await test('c2c 顺序发题：首卡失败 ⇒ 兜底纯文本是英文原文（当前缺陷，阶段 2 后应变红）', async () => {
  const { sent } = await deliverAskUser(THREE_QUESTION_PAYLOAD, {
    messageId: 'M_FAIL_1',
    failCard: true,
  });

  const plain = sent.filter((s) => !s.opts?.keyboard);
  assert.equal(plain.length, 1, `兜底应发出 1 条纯文本，实际 ${plain.length}`);
  const body = String(plain[0]!.text ?? '');

  // ⚠️ 当前缺陷：兜底发的是**未经渲染的英文原文**（payload.text 原样）
  assert.equal(
    body,
    THREE_QUESTION_TEXT,
    '当前行为：兜底发的是英文原文（payload.text 原样，未渲染）',
  );
  assert.ok(body.includes('Question for you:'), '兜底文本含英文 intro 行');
  assert.ok(body.includes('Reply by number or question id.'), '兜底文本含英文收尾行');
  assert.ok(!body.includes('第 1/3 题'), '兜底文本不含中文卡文（这正是缺陷所在）');
});

await test('群聊多题（旧路径）：题卡失败 ⇒ 兜底纯文本是英文原文（当前缺陷，阶段 2 后应变红）', async () => {
  const { sent } = await deliverAskUser(THREE_QUESTION_PAYLOAD, {
    messageId: 'M_FAIL_G1',
    scope: 'group',
    targetId: 'GROUP_1',
    failCard: true,
  });

  const plain = sent.filter((s) => !s.opts?.keyboard);
  assert.equal(plain.length, 1, `兜底应发出 1 条纯文本，实际 ${plain.length}`);
  const body = String(plain[0]!.text ?? '');
  assert.equal(
    body,
    THREE_QUESTION_TEXT,
    '当前行为：兜底发的是英文原文（payload.text 原样，未渲染）',
  );
});

await test('兜底文本不带任何按钮（keyboard 缺失）⇒ 用户只能手打作答', async () => {
  const { sent } = await deliverAskUser(THREE_QUESTION_PAYLOAD, {
    messageId: 'M_FAIL_2',
    failCard: true,
  });
  const plain = sent.filter((s) => !s.opts?.keyboard);
  assert.equal(plain.length, 1);
  assert.equal(plain[0]!.opts?.keyboard, undefined, '纯文本兜底不带按钮');
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.error(`\n失败用例：\n${failedTests.map((t) => `  - ${t}`).join('\n')}`);
  process.exit(1);
}
