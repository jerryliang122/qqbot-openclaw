/**
 * 命令入站契约 · 行为回归（issue #263 任务 A）
 *
 * 覆盖三段：
 * 1. **契约本身**（`src/features/command-intake.ts`）：
 *    - 规范化：只从**当前用户正文**去前导空白与**平台确认的本机器人提及**；
 *      保留参数内部空白与换行；全角斜杠 / 他人提及 / 引用内容不得变成命令；
 *    - 中断意图：SDK `isAbortRequestText` 的**全量触发词**；引用 / 历史 /
 *      转写 / 附件名 / 交互答案一律不产生中断意图；
 *    - 异步授权：四类事实分开记录；owner / `commands.allowFrom` / 渠道准入
 *      的**实际组合**；异常一律 fail-closed。
 * 2. **接入点**（8 处判定统一到契约；`ctx-builder` 不再硬编码 `authorized: true`）。
 * 3. **端到端**：脱敏事件 → SDK `dispatchEvent` → `mentionGate` →
 *    `contentSanitizer` → 插件入队快照序列化与重建 → 模拟路由 → 真实
 *    `buildChannelTurnContext`，断言到框架提交为止。
 *
 * ⚠️ 夹具全部是脱敏占位符（`APPID_PLACEHOLDER` / `USER_OPENID_PLACEHOLDER` …），
 *    不含任何真实标识、凭据或聊天内容。
 *
 * 运行方式: npx tsx tests/command-intake.test.ts
 */
import assert from 'node:assert/strict';
import { contentSanitizer, mentionGate } from '@tencent-connect/qqbot-nodejs';
import { dispatchEvent } from '@tencent-connect/qqbot-nodejs/protocol';
import { buildChannelTurnContext } from 'openclaw/plugin-sdk/channel-inbound';
import { stripMentionText } from '../src/utils/mention.js';
import {
  evaluateCommandIntake,
  evaluateInboundCommandIntake,
  isCommandBody,
  normalizeCommandText,
  resolveCommandAuthorizationAsync,
  type CommandIntakeDecision,
} from '../src/features/command-intake.js';
import { buildIngressPayload, decodeIngressPayload, rebuildIngressMember } from '../src/features/ingress-payload.js';
import { buildCtxPayload } from '../src/dispatch/ctx-builder.js';
import { buildEnvelope } from '../src/dispatch/envelope-builder.js';
import { dispatchToOpenClaw } from '../src/dispatch/dispatch.js';
import { isBypassGroupItem } from '../src/features/group-inbound-shared.js';
import { _resetAdaptersCache } from '../src/adapter/resolve.js';
import { registerGateway } from '../src/outbound/outbound-service.js';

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

// ── 脱敏夹具 ────────────────────────────────────────────────────────

const APP_ID = 'APPID_PLACEHOLDER';
const BOT_OPENID = 'BOT_OPENID_PLACEHOLDER';
const OTHER_OPENID = 'OTHER_OPENID_PLACEHOLDER';
const USER_OPENID = 'USER_OPENID_PLACEHOLDER';
const GROUP_OPENID = 'GROUP_OPENID_PLACEHOLDER';
const ACCOUNT_ID = 'acc-command-intake';

const BOT_MENTION = { id: BOT_OPENID, member_openid: BOT_OPENID, is_you: true };
const OTHER_MENTION = { id: OTHER_OPENID, member_openid: OTHER_OPENID, is_you: false };

// ── 1. 契约 · 同步判定（规范化）────────────────────────────────────

group('契约 · 规范化：命令候选');

await test('裸命令正文 ⇒ 命令候选，正文即规范化结果', () => {
  const d = evaluateCommandIntake({ text: '/new' });
  assert.equal(d.candidate, true);
  assert.equal(d.commandBody, '/new');
  assert.equal(d.source, 'current-text');
});

await test('前导 / 尾部空白被去掉（正文保留内部空白）', () => {
  const d = evaluateCommandIntake({ text: '  /new  ' });
  assert.equal(d.candidate, true);
  assert.equal(d.commandBody, '/new');
});

await test('平台确认的本机器人提及被剥离（<@BOT> / <@!BOT>）', () => {
  for (const marker of [`<@${BOT_OPENID}>`, `<@!${BOT_OPENID}>`]) {
    const d = evaluateCommandIntake({ text: `${marker} /new`, mentions: [BOT_MENTION] });
    assert.equal(d.candidate, true, `${marker} 应剥离后仍是命令候选`);
    assert.equal(d.commandBody, '/new');
  }
});

await test('机器人提及与命令紧邻（无空格）也能识别', () => {
  const d = evaluateCommandIntake({ text: `<@${BOT_OPENID}>/new`, mentions: [BOT_MENTION] });
  assert.equal(d.candidate, true);
  assert.equal(d.commandBody, '/new');
});

await test('他人提及**不剥离**、也不构成命令候选', () => {
  const d = evaluateCommandIntake({ text: `<@${OTHER_OPENID}> /new`, mentions: [OTHER_MENTION] });
  assert.equal(d.candidate, false, '他人 @ 不得被无条件剥离后变成命令');
  assert.equal(d.commandBody, undefined);
});

await test('全角斜杠不自动转成可执行命令', () => {
  const d = evaluateCommandIntake({ text: '／new' });
  assert.equal(d.candidate, false);
});

await test('参数内部空白与换行被保留', () => {
  const d = evaluateCommandIntake({ text: '/say  a  b' });
  assert.equal(d.commandBody, '/say  a  b');
  const multi = evaluateCommandIntake({ text: '/line1\nline2' });
  assert.equal(multi.commandBody, '/line1\nline2');
});

await test('非命令正文 ⇒ 不是候选', () => {
  assert.equal(evaluateCommandIntake({ text: '今天天气如何' }).candidate, false);
  assert.equal(evaluateCommandIntake({ text: '' }).candidate, false);
});

await test('平台原文不参与命令识别（只看清洗后正文）', () => {
  const d = evaluateCommandIntake({ text: '你好', rawText: '/new' });
  assert.equal(d.candidate, false, '平台原文以 / 开头不得被当成命令');
});

await test('normalizeCommandText / isCommandBody 是唯一口径', () => {
  assert.equal(normalizeCommandText(`<@!${BOT_OPENID}> /new`, [BOT_MENTION]), '/new');
  assert.equal(isCommandBody('/new'), true);
  assert.equal(isCommandBody('／new'), false);
  assert.equal(isCommandBody(undefined), false);
});

group('契约 · 中断意图（SDK 全量触发词）');

await test('裸词中断被识别（stop / esc / abort / 停止 …）', () => {
  for (const t of ['stop', 'esc', 'abort', 'exit', '停止', '停下来', 'やめて']) {
    const d = evaluateCommandIntake({ text: t });
    assert.equal(d.abortIntent.requested, true, `${t} 应命中中断触发词`);
    assert.equal(d.trust.cancellable, true);
  }
});

await test('斜杠命令与中断意图**分开记录**（/stop 两者都成立）', () => {
  const d = evaluateCommandIntake({ text: '/stop' });
  assert.equal(d.candidate, true);
  assert.equal(d.commandBody, '/stop');
  assert.equal(d.abortIntent.requested, true);
});

await test('全角斜杠的中断词不算中断意图', () => {
  assert.equal(evaluateCommandIntake({ text: '／stop' }).abortIntent.requested, false);
});

await test('非可信来源（引用 / 历史 / 转写 / 附件名 / 交互答案）不产生命令候选与中断意图', () => {
  for (const source of ['quote', 'history', 'transcript', 'attachment-name', 'interaction-answer'] as const) {
    const d = evaluateCommandIntake({ text: '/new', source });
    assert.equal(d.candidate, false, `${source} 不得提取命令`);
    assert.equal(d.abortIntent.requested, false, `${source} 不得产生中断意图`);
    assert.equal(d.trust.trusted, false);
    assert.equal(d.trust.cancellable, false);
    assert.equal(d.trust.reason, 'untrusted-source');
    assert.equal(d.source, source);
  }
  const abortFromQuote = evaluateCommandIntake({ text: 'stop', source: 'quote' });
  assert.equal(abortFromQuote.abortIntent.requested, false);
  assert.equal(abortFromQuote.trust.reason, 'untrusted-source');
});

await test('本地到达序标记被记录（供限定取消范围）', () => {
  const d = evaluateCommandIntake({ text: 'stop', receivedAtMs: 1234 });
  assert.equal(d.order.receivedAtMs, 1234);
});

await test('evaluateInboundCommandIntake 读清洗后正文、不读平台原文', () => {
  const d = evaluateInboundCommandIntake({
    ctx: { message: { content: '/new' } },
    msg: { mentions: [BOT_MENTION], rawEventType: 'GROUP_AT_MESSAGE_CREATE' },
  });
  assert.equal(d.candidate, true);
  assert.equal(d.commandBody, '/new');
});

// ── 2. 契约 · 异步授权（授权矩阵）──────────────────────────────────

group('契约 · 异步授权：四类事实与实际组合');

/** 授权用的 SDK 形状上下文 */
function authCtx(overrides: Record<string, unknown> = {}) {
  return {
    Provider: 'qqbot',
    Surface: 'qqbot',
    From: 'qqbot:c2c:USER_OPENID_PLACEHOLDER',
    To: 'qqbot:c2c:USER_OPENID_PLACEHOLDER',
    AccountId: ACCOUNT_ID,
    SenderId: USER_OPENID,
    ChatType: 'direct',
    ...overrides,
  } as any;
}

const DECIDED_COMMAND = evaluateCommandIntake({ text: '/new' });
const DECIDED_ABORT = evaluateCommandIntake({ text: 'stop' });

await test('既非命令候选也无中断意图 ⇒ 不评估授权', async () => {
  const plain = evaluateCommandIntake({ text: '你好' });
  const facts = await resolveCommandAuthorizationAsync({
    ctx: authCtx(),
    cfg: {},
    decision: plain,
    channelAdmission: { admitted: true },
  });
  assert.equal(facts.commandAuthorization.source, 'not-evaluated');
  assert.equal(facts.commandAuthorization.frameworkAuthorized, false);
  assert.equal(facts.failClosed, false);
});

await test('渠道准入 + 无 owner 限制 ⇒ 命令已授权（框架侧 authorized=true）', async () => {
  const facts = await resolveCommandAuthorizationAsync({
    ctx: authCtx(),
    cfg: {},
    decision: DECIDED_COMMAND,
    channelAdmission: { admitted: true },
  });
  assert.equal(facts.candidate.isCandidate, true);
  assert.equal(facts.candidate.commandBody, '/new');
  assert.equal(facts.channelAdmission.admitted, true);
  assert.equal(facts.commandAuthorization.access, 'authorized');
  assert.equal(facts.commandAuthorization.frameworkAuthorized, true);
  assert.equal(facts.commandAuthorization.source, 'sdk-command-auth');
  assert.equal(facts.failClosed, false);
});

await test('渠道准入被拒 ⇒ 不授权、不取消（fail-closed 语义）', async () => {
  const facts = await resolveCommandAuthorizationAsync({
    ctx: authCtx(),
    cfg: {},
    decision: DECIDED_COMMAND,
    channelAdmission: { admitted: false, reason: 'not_allowlisted' },
  });
  assert.equal(facts.commandAuthorization.access, 'denied');
  assert.equal(facts.commandAuthorization.frameworkAuthorized, false);
  assert.equal(facts.abortIntent.cancellable, false);
});

await test('commands.ownerAllowFrom 命中 ⇒ 授权且 senderIsOwner', async () => {
  const facts = await resolveCommandAuthorizationAsync({
    ctx: authCtx(),
    cfg: { commands: { ownerAllowFrom: [`qqbot:${USER_OPENID}`] } },
    decision: DECIDED_COMMAND,
    channelAdmission: { admitted: true },
  });
  assert.equal(facts.commandAuthorization.access, 'authorized');
  assert.equal(facts.commandAuthorization.senderIsOwner, true);
  assert.deepEqual(facts.commandAuthorization.ownerList, [USER_OPENID]);
});

await test('commands.ownerAllowFrom 未命中 ⇒ 不授权（非 owner 只能 reset）', async () => {
  const facts = await resolveCommandAuthorizationAsync({
    ctx: authCtx({ SenderId: 'OTHER_USER_OPENID_PLACEHOLDER' }),
    cfg: { commands: { ownerAllowFrom: [`qqbot:${USER_OPENID}`] } },
    decision: DECIDED_COMMAND,
    channelAdmission: { admitted: true },
  });
  assert.equal(facts.commandAuthorization.access, 'denied');
  assert.equal(facts.commandAuthorization.frameworkAuthorized, false);
  assert.equal(facts.commandAuthorization.senderIsOwner, false);
});

await test('commands.allowFrom（按渠道对象形态）命中 ⇒ 授权；未命中 ⇒ 不授权', async () => {
  const hit = await resolveCommandAuthorizationAsync({
    ctx: authCtx(),
    cfg: { commands: { allowFrom: { qqbot: [USER_OPENID] } } },
    decision: DECIDED_COMMAND,
    channelAdmission: { admitted: true },
  });
  assert.equal(hit.commandAuthorization.access, 'authorized');

  const miss = await resolveCommandAuthorizationAsync({
    ctx: authCtx({ SenderId: 'OTHER_USER_OPENID_PLACEHOLDER' }),
    cfg: { commands: { allowFrom: { qqbot: [USER_OPENID] } } },
    decision: DECIDED_COMMAND,
    channelAdmission: { admitted: true },
  });
  assert.equal(miss.commandAuthorization.access, 'denied');
  assert.equal(miss.commandAuthorization.frameworkAuthorized, false);
});

await test('中断意图同样走授权：未授权 ⇒ 不可取消', async () => {
  const facts = await resolveCommandAuthorizationAsync({
    ctx: authCtx({ SenderId: 'OTHER_USER_OPENID_PLACEHOLDER' }),
    cfg: { commands: { ownerAllowFrom: [`qqbot:${USER_OPENID}`] } },
    decision: DECIDED_ABORT,
    channelAdmission: { admitted: true },
  });
  assert.equal(facts.abortIntent.requested, true);
  assert.equal(facts.abortIntent.authorized, false);
  assert.equal(facts.abortIntent.cancellable, false);
  assert.equal(facts.abortIntent.reason, 'not-authorized');
});

await test('授权结果不确定（SDK 抛错）⇒ fail-closed：不授权、不取消', async () => {
  const boom = {
    get Surface(): string {
      throw new Error('provider resolution exploded');
    },
  } as any;
  const facts = await resolveCommandAuthorizationAsync({
    ctx: boom,
    cfg: {},
    decision: DECIDED_COMMAND,
    channelAdmission: { admitted: true },
  });
  assert.equal(facts.failClosed, true);
  assert.equal(facts.commandAuthorization.access, 'denied');
  assert.equal(facts.commandAuthorization.source, 'fail-closed');
  assert.equal(facts.commandAuthorization.frameworkAuthorized, false);
  assert.equal(facts.abortIntent.cancellable, false);
});

// ── 3. 接入点 · 群旁路判定（入队前，无 await）────────────────────────

group('接入点 · 群入站旁路判定（入队前同步）');

function bypassCtx(rawContent: string, sanitizedContent: string, mentions: unknown[] = []) {
  const msg = {
    kind: 'group',
    messageId: 'MSG_PLACEHOLDER',
    content: rawContent,
    senderId: USER_OPENID,
    mentions,
    replyTarget: { scope: 'group', targetId: GROUP_OPENID },
    rawEventType: 'GROUP_AT_MESSAGE_CREATE',
  } as any;
  const ctx = {
    message: { content: sanitizedContent, mentions },
    state: { mention: { wasMentioned: true, implicit: false } },
  } as any;
  return { ctx, msg };
}

await test('清洗后正文是命令 ⇒ 旁路（不参与合批）', () => {
  const { ctx, msg } = bypassCtx('/new', '/new');
  assert.equal(isBypassGroupItem({ ctx, msg, accountId: ACCOUNT_ID, groupOpenid: GROUP_OPENID, cfg: {} }), true);
});

await test('平台原文是命令但清洗后不是 ⇒ **不**旁路（不按平台原文首字符判定）', () => {
  const { ctx, msg } = bypassCtx('/new', '（引用）/new');
  assert.equal(
    isBypassGroupItem({ ctx, msg, accountId: ACCOUNT_ID, groupOpenid: GROUP_OPENID, cfg: {} }),
    false,
    '平台原文不得直接参与命令判定',
  );
});

await test('引用内容里的命令不旁路（来源不可信）', () => {
  const { ctx, msg } = bypassCtx('/new', '（引用）/new');
  assert.equal(isBypassGroupItem({ ctx, msg, accountId: ACCOUNT_ID, groupOpenid: GROUP_OPENID, cfg: {} }), false);
});

// ── 4. 端到端 · 脱敏事件 → 框架上下文 ───────────────────────────────

group('端到端 · dispatchEvent → mentionGate → contentSanitizer → 快照重建 → buildChannelTurnContext');

interface Captured {
  ctxPayload: any;
}

/** 假 runtime：buildContext 直接调用 SDK 的真实 buildChannelTurnContext */
function makeFakeRuntime(captured: Captured[], cfg: Record<string, unknown>) {
  let pending: any;
  return {
    version: 'test',
    channel: {
      inbound: {
        dispatch: async () => ({ queuedFinal: true, counts: { final: 1 } }),
        run: async (params: any) => {
          captured.push({ ctxPayload: pending ?? params.ctxPayload });
          pending = undefined;
          const resolved = params.adapter.resolveTurn?.(params.raw, {}, {});
          try {
            await resolved?.runDispatch?.();
          } catch {
            /* 派发失败由 dispatchToOpenClaw 自行处理 */
          }
          return { dispatched: true };
        },
        buildContext: (params: any) => {
          pending = buildChannelTurnContext(params as any);
          return pending;
        },
      },
      routing: {
        resolveAgentRoute: (params: any) => ({
          sessionKey: `qqbot:test:${params.peer.id}`,
          accountId: params.accountId,
          agentId: 'default',
        }),
      },
      session: { resolveStorePath: () => '', recordInboundSession: async () => {} },
    },
    config: { current: () => cfg },
  } as any;
}

function installFakeGateway() {
  registerGateway(ACCOUNT_ID, {
    sendText: async () => ({ id: 'out-placeholder', timestamp: Date.now() }),
    sendMedia: async () => ({ id: 'media-placeholder' }),
  } as any);
}

/** 造一条脱敏群 @ 事件，走完中间件链 → 入队快照 → 序列化 → 重建 */
async function buildRebuiltMember(params: {
  content: string;
  mentions?: unknown[];
  rawEventType?: string;
}) {
  const rawEvent = {
    id: 'MSG_PLACEHOLDER',
    content: params.content,
    timestamp: '2026-01-01T00:00:00+08:00',
    author: { member_openid: USER_OPENID, username: '占位用户' },
    group_openid: GROUP_OPENID,
    mentions: params.mentions,
  };
  const dispatched = dispatchEvent(params.rawEventType ?? 'GROUP_AT_MESSAGE_CREATE', rawEvent, ACCOUNT_ID);
  assert.equal(dispatched.action, 'message');
  const message = {
    ...(dispatched as any).msg,
    replyTarget: { scope: 'group', targetId: GROUP_OPENID },
  } as any;
  const ctx = {
    bot: { appId: APP_ID },
    message,
    replyTarget: message.replyTarget,
    state: {},
    log: { info() {}, warn() {}, error() {}, debug() {} },
    stop() {},
    stopped: false,
    stopReason: undefined,
    signal: undefined,
  } as any;

  // mentionGate → contentSanitizer（与 src/gateway/middleware-setup.ts 同款配置）
  await mentionGate({
    resolveConfig: () => ({ requireMentionInGroup: true, ignoreOtherMentions: false }),
  })(ctx, async () => {});
  await contentSanitizer({
    parseFaceTags: true,
    transform: (content: string, c: any) => stripMentionText(content, c.message.mentions),
  })(ctx, async () => {});

  // 插件入队快照 → 序列化 → 重建
  const payload = buildIngressPayload({
    ctx,
    msg: ctx.message,
    accountId: ACCOUNT_ID,
    groupOpenid: GROUP_OPENID,
    receivedAtMs: 1_700_000_000_000,
  });
  const wire = JSON.parse(JSON.stringify(payload));
  const decoded = decodeIngressPayload(wire);
  assert.equal(decoded.ok, true);
  return rebuildIngressMember({ payload: (decoded as any).payload });
}

function makeAccount(): any {
  return {
    accountId: ACCOUNT_ID,
    appId: APP_ID,
    config: { deliverDebounce: { enabled: false }, streaming: false },
  };
}

await test('GROUP_AT_MESSAGE_CREATE：正文 /new ⇒ CommandBody = /new、CommandSource = text', async () => {
  const rebuilt = await buildRebuiltMember({ content: ' /new ', mentions: undefined });
  const captured: Captured[] = [];
  _resetAdaptersCache();
  installFakeGateway();
  await dispatchToOpenClaw(
    rebuilt.ctx as any,
    rebuilt.msg as any,
    makeAccount(),
    makeFakeRuntime(captured, {}),
  );
  assert.equal(captured.length, 1, '应提交一条 turn');
  const payload = captured[0]!.ctxPayload;
  assert.equal(payload.CommandBody, '/new');
  assert.equal(payload.CommandSource, 'text');
  assert.equal(payload.CommandTurn?.kind, 'text-slash');
  assert.equal(payload.CommandTurn?.body, '/new');
});

await test('GROUP_AT_MESSAGE_CREATE：带 <@!BOT> 标记 + is_you ⇒ CommandBody 仍是 /new', async () => {
  const rebuilt = await buildRebuiltMember({
    content: `<@!${BOT_OPENID}> /new`,
    mentions: [BOT_MENTION],
  });
  const captured: Captured[] = [];
  _resetAdaptersCache();
  installFakeGateway();
  await dispatchToOpenClaw(
    rebuilt.ctx as any,
    rebuilt.msg as any,
    makeAccount(),
    makeFakeRuntime(captured, {}),
  );
  assert.equal(captured.length, 1);
  const payload = captured[0]!.ctxPayload;
  assert.equal(payload.CommandBody, '/new');
  assert.equal(payload.CommandTurn?.body, '/new');
});

await test('GROUP_MESSAGE_CREATE + is_you 提及 ⇒ 同样识别为命令', async () => {
  const rebuilt = await buildRebuiltMember({
    content: `<@${BOT_OPENID}> /new `,
    mentions: [BOT_MENTION],
    rawEventType: 'GROUP_MESSAGE_CREATE',
  });
  const captured: Captured[] = [];
  _resetAdaptersCache();
  installFakeGateway();
  await dispatchToOpenClaw(
    rebuilt.ctx as any,
    rebuilt.msg as any,
    makeAccount(),
    makeFakeRuntime(captured, {}),
  );
  assert.equal(captured.length, 1);
  assert.equal(captured[0]!.ctxPayload.CommandBody, '/new');
});

await test('AT 事件的他人标记残留 ⇒ 不构成命令（不得无条件剥离他人提及）', async () => {
  const rebuilt = await buildRebuiltMember({
    content: `<@${OTHER_OPENID}> /new`,
    mentions: [OTHER_MENTION],
  });
  const captured: Captured[] = [];
  _resetAdaptersCache();
  installFakeGateway();
  await dispatchToOpenClaw(
    rebuilt.ctx as any,
    rebuilt.msg as any,
    makeAccount(),
    makeFakeRuntime(captured, {}),
  );
  assert.equal(captured.length, 1);
  const payload = captured[0]!.ctxPayload;
  assert.notEqual(payload.CommandBody, '/new', '他人提及不得被剥离后变成命令');
  assert.equal(payload.CommandSource, undefined);
});

await test('commands.text=false ⇒ 文本命令既不作为命令执行、也不当普通聊天执行', async () => {
  const rebuilt = await buildRebuiltMember({ content: ' /new ', mentions: undefined });
  const captured: Captured[] = [];
  _resetAdaptersCache();
  installFakeGateway();
  await dispatchToOpenClaw(
    rebuilt.ctx as any,
    rebuilt.msg as any,
    makeAccount(),
    makeFakeRuntime(captured, { commands: { text: false } }),
  );
  assert.equal(captured.length, 0, '文本命令被禁用时不得提交任何 turn');
});

await test('commands.text=false ⇒ 中断类命令（/stop）仍放行（不能关掉"停不下来"）', async () => {
  const rebuilt = await buildRebuiltMember({ content: ' /stop ', mentions: undefined });
  const captured: Captured[] = [];
  _resetAdaptersCache();
  installFakeGateway();
  await dispatchToOpenClaw(
    rebuilt.ctx as any,
    rebuilt.msg as any,
    makeAccount(),
    makeFakeRuntime(captured, { commands: { text: false } }),
  );
  assert.equal(captured.length, 1, '中断意图的消息必须继续到达框架');
  assert.equal(captured[0]!.ctxPayload.CommandBody, '/stop');
});

await test('owner 限制下非 owner 的命令不获授权（frameworkAuthorized=false）', async () => {
  const rebuilt = await buildRebuiltMember({ content: ' /new ', mentions: undefined });
  const captured: Captured[] = [];
  _resetAdaptersCache();
  installFakeGateway();
  await dispatchToOpenClaw(
    rebuilt.ctx as any,
    rebuilt.msg as any,
    makeAccount(),
    makeFakeRuntime(captured, { commands: { ownerAllowFrom: [`qqbot:${OTHER_OPENID}`] } }),
  );
  assert.equal(captured.length, 1);
  const payload = captured[0]!.ctxPayload;
  assert.equal(payload.CommandAuthorized, false, '非 owner 不得拿到命令授权');
});

// ── 5. 契约类型面（B、C 只消费不改）────────────────────────────────

group('契约 · 导出面');

await test('契约模块导出判定 / 授权 / 规范化三件套', async () => {
  const mod = await import('../src/features/command-intake.js');
  for (const name of [
    'evaluateCommandIntake',
    'evaluateInboundCommandIntake',
    'resolveCommandAuthorizationAsync',
    'normalizeCommandText',
    'isCommandBody',
  ]) {
    assert.equal(typeof (mod as any)[name], 'function', `缺少导出 ${name}`);
  }
});

await test('判定结论是纯数据（可序列化、可跨进程传递）', () => {
  const d: CommandIntakeDecision = evaluateCommandIntake({ text: '/new', receivedAtMs: 7 });
  assert.deepEqual(JSON.parse(JSON.stringify(d)), d);
});

// ── 汇总 ────────────────────────────────────────────────────────────

console.log(`\n${passed} passed, ${failed} failed${failedTests.length ? `：${failedTests.join('；')}` : ''}`);
if (failed > 0) process.exit(1);
