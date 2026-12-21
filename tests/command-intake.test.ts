/**
 * 命令入站契约 · 行为回归（issue #263 任务 A）
 *
 * 覆盖：
 * 1. **契约本身**（`src/features/command-intake.ts`）：
 *    - 规范化：只剥**前导**的、平台确认的本机器人提及；参数内部的提及与空白
 *      一律保留；全角斜杠 / 他人提及 / 引用内容不得变成命令；
 *    - 来源与作用域：`source` 必填、`scope` 必填、`order.receivedAtMs` 必填；
 *    - 中断意图：SDK `isAbortRequestText` 的全量触发词；引用 / 历史 / 转写 /
 *      附件名 / 交互答案一律不产生中断意图；
 *    - **群聊授权 fail-closed 矩阵**（未配置 / 显式空名单 / 普通成员 /
 *      已授权成员 / Owner / 非法配置 / 通配 / ownerAllowFrom 优先）；
 *    - **取消契约**：`cancellation.supported/eligible/reason`（群聊当前不可取消）。
 * 2. **`commands.text` 三态**：true / false / 未配置——插件**不得**丢弃
 *    `/` 开头消息（官方语义：没有 nativeCommands 的 surface 上 text 命令
 *    即使 `commands.text=false` 也照常工作）。
 * 3. **接入点**：群旁路判定（入队前同步，无 await）。
 * 4. **端到端**：脱敏事件 → SDK `dispatchEvent` → `mentionGate` →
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
import { shouldHandleTextCommands } from 'openclaw/plugin-sdk/command-surface';
import { stripMentionText } from '../src/utils/mention.js';
import {
  evaluateCommandIntake,
  evaluateInboundCommandIntake,
  inspectCommandAuthorizationBasis,
  isCommandBody,
  normalizeCommandText,
  resolveCommandAuthorizationAsync,
  type CommandIntakeDecision,
  type CommandScope,
} from '../src/features/command-intake.js';
import { buildIngressPayload, decodeIngressPayload, rebuildIngressMember } from '../src/features/ingress-payload.js';
import { dispatchToOpenClaw, readChannelAdmission } from '../src/dispatch/dispatch.js';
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

const DIRECT_SCOPE: CommandScope = {
  chatType: 'direct',
  accountId: ACCOUNT_ID,
  senderId: USER_OPENID,
};
const GROUP_SCOPE: CommandScope = {
  chatType: 'group',
  accountId: ACCOUNT_ID,
  senderId: USER_OPENID,
  groupId: GROUP_OPENID,
};

// ── 1. 契约 · 同步判定（规范化 / 来源 / 作用域）─────────────────────

group('1. 契约 · 同步判定');

await test('当前用户正文的斜杠命令 ⇒ 命令候选 + 规范化正文', () => {
  const d = evaluateCommandIntake({ text: ' /new ', source: 'current-text', scope: DIRECT_SCOPE });
  assert.equal(d.candidate, true);
  assert.equal(d.commandBody, '/new');
  assert.equal(d.normalizedText, '/new');
  assert.equal(d.source, 'current-text');
});

await test('平台原文以 / 开头但清洗后不是 ⇒ **不**是命令候选', () => {
  const d = evaluateCommandIntake({
    text: '（引用）/new',
    rawText: '/new',
    source: 'current-text',
    scope: DIRECT_SCOPE,
  });
  assert.equal(d.candidate, false, '平台原文不得直接参与命令判定');
  assert.equal(d.commandBody, undefined);
});

await test('前导机器人提及被剥离 ⇒ 仍是命令候选', () => {
  const d = evaluateCommandIntake({
    text: `<@${BOT_OPENID}> /new`,
    mentions: [BOT_MENTION],
    source: 'current-text',
    scope: GROUP_SCOPE,
  });
  assert.equal(d.candidate, true);
  assert.equal(d.commandBody, '/new');
});

await test('他人提及不得被无条件剥离 ⇒ 不构成命令', () => {
  const d = evaluateCommandIntake({
    text: `<@${OTHER_OPENID}> /new`,
    mentions: [OTHER_MENTION],
    source: 'current-text',
    scope: GROUP_SCOPE,
  });
  assert.equal(d.candidate, false);
});

await test('**参数内部**的机器人提及不得被改写（/say a<@BOT>b）', () => {
  const d = evaluateCommandIntake({
    text: `/say a<@${BOT_OPENID}>b`,
    mentions: [BOT_MENTION],
    source: 'current-text',
    scope: DIRECT_SCOPE,
  });
  assert.equal(d.candidate, true);
  assert.equal(d.commandBody, `/say a<@${BOT_OPENID}>b`, '参数内部的提及必须原样保留');
});

await test('normalizeCommandText：只剥前导提及，保留参数内部空白与换行', () => {
  assert.equal(normalizeCommandText(`<@!${BOT_OPENID}> /new`, [BOT_MENTION]), '/new');
  assert.equal(normalizeCommandText('/say  a  b'), '/say  a  b');
  assert.equal(normalizeCommandText('/line1\nline2'), '/line1\nline2');
  assert.equal(normalizeCommandText(`x <@${BOT_OPENID}> y`, [BOT_MENTION]), `x <@${BOT_OPENID}> y`);
});

await test('全角斜杠不是命令', () => {
  const d = evaluateCommandIntake({ text: '／new', source: 'current-text', scope: DIRECT_SCOPE });
  assert.equal(d.candidate, false);
  assert.equal(isCommandBody('/new'), true);
  assert.equal(isCommandBody('／new'), false);
  assert.equal(isCommandBody(undefined), false);
});

await test('未知命令 / 动态注册命令同样是候选（插件不自建命令白名单）', () => {
  const unknown = evaluateCommandIntake({ text: '/not-a-real-command x', source: 'current-text', scope: DIRECT_SCOPE });
  assert.equal(unknown.candidate, true, '插件不得按命令名过滤');
  const dynamic = evaluateCommandIntake({ text: '/skill-dynamic-name', source: 'current-text', scope: DIRECT_SCOPE });
  assert.equal(dynamic.candidate, true);
  assert.equal(dynamic.commandBody, '/skill-dynamic-name');
});

await test('文件路径不被插件误吞（候选只看首字符，执行由框架按自身规则判定）', () => {
  for (const p of ['/tmp/x', '/home/user/file.txt']) {
    const d = evaluateCommandIntake({ text: p, source: 'current-text', scope: DIRECT_SCOPE });
    assert.equal(d.candidate, true);
    assert.equal(d.commandBody, p);
  }
});

await test('不可信来源（引用 / 历史 / 转写 / 附件名 / 交互答案）不产生候选与中断意图', () => {
  for (const source of ['quote', 'history', 'transcript', 'attachment-name', 'interaction-answer'] as const) {
    const d = evaluateCommandIntake({ text: '/new', source, scope: DIRECT_SCOPE });
    assert.equal(d.candidate, false, `${source} 不得提取命令`);
    assert.equal(d.abortIntent.requested, false, `${source} 不得产生中断意图`);
    assert.equal(d.trust.trusted, false);
    assert.equal(d.trust.cancelEligible, false);
    assert.equal(d.trust.reason, 'untrusted-source');
    assert.equal(d.source, source);
  }
});

await test('交互答案里的 stop 不是中断请求（B 据此排除答案）', () => {
  const d = evaluateCommandIntake({ text: 'stop', source: 'interaction-answer', scope: DIRECT_SCOPE });
  assert.equal(d.abortIntent.requested, false);
  assert.equal(d.abortIntent.sourceTrusted, false);
  assert.equal(d.trust.reason, 'untrusted-source');
});

await test('中断意图：SDK 全量触发词；同步字段只表示「待授权」', () => {
  for (const t of ['stop', 'esc', 'abort', '停止']) {
    const d = evaluateCommandIntake({ text: t, source: 'current-text', scope: DIRECT_SCOPE });
    assert.equal(d.abortIntent.requested, true, `${t} 应命中中断触发词`);
    assert.equal(d.abortIntent.sourceTrusted, true);
    assert.equal(d.abortIntent.trigger, t);
    assert.equal(d.trust.cancelEligible, true, 'cancelEligible 只表示待授权');
  }
  const notAbort = evaluateCommandIntake({ text: 'hello', source: 'current-text', scope: DIRECT_SCOPE });
  assert.equal(notAbort.abortIntent.requested, false);
  assert.equal(notAbort.trust.cancelEligible, false);
  assert.equal(notAbort.trust.reason, 'not-abort-intent');
});

await test('scope / order / source 全部接线（receivedAtMs 缺省取本地到达时刻）', () => {
  const before = Date.now();
  const d = evaluateCommandIntake({ text: '/new', source: 'current-text', scope: GROUP_SCOPE });
  const after = Date.now();
  assert.equal(d.scope.chatType, 'group');
  assert.equal(d.scope.accountId, ACCOUNT_ID);
  assert.equal(d.scope.senderId, USER_OPENID);
  assert.equal(d.scope.groupId, GROUP_OPENID);
  assert.equal(typeof d.order.receivedAtMs, 'number');
  assert.ok(d.order.receivedAtMs >= before && d.order.receivedAtMs <= after, '缺省到达时刻取本地时刻');
  const explicit = evaluateCommandIntake({
    text: '/new',
    source: 'current-text',
    scope: DIRECT_SCOPE,
    receivedAtMs: 1234,
  });
  assert.equal(explicit.order.receivedAtMs, 1234);
});

await test('evaluateInboundCommandIntake：读清洗后正文，不读平台原文', () => {
  const ctx = { message: { content: '/new' } } as any;
  const msg = { content: '（引用）/new', mentions: [], rawEventType: 'GROUP_MESSAGE_CREATE' } as any;
  const d = evaluateInboundCommandIntake({ ctx, msg, source: 'current-text', scope: GROUP_SCOPE });
  assert.equal(d.candidate, true);
  assert.equal(d.commandBody, '/new');
});

// ── 2. 契约 · 群聊授权 fail-closed 矩阵 ─────────────────────────────

group('2. 契约 · 群聊命令授权（严格 fail-closed）');

const GROUP_CTX = {
  Provider: 'qqbot',
  Surface: 'qqbot',
  From: USER_OPENID,
  To: GROUP_OPENID,
  AccountId: ACCOUNT_ID,
  SenderId: USER_OPENID,
  ChatType: 'group',
};

const COMMAND_DECISION: CommandIntakeDecision = evaluateCommandIntake({
  text: '/new',
  source: 'current-text',
  scope: GROUP_SCOPE,
});

async function authorizeGroup(cfg: unknown, decision: CommandIntakeDecision = COMMAND_DECISION) {
  return resolveCommandAuthorizationAsync({
    ctx: GROUP_CTX,
    cfg,
    decision,
    channelAdmission: { admitted: true, reason: 'allowlist-match' },
  });
}

await test('群聊：未配置任何授权依据 ⇒ 拒绝（不依赖 SDK 的默认放行）', async () => {
  const facts = await authorizeGroup({});
  assert.equal(facts.commandAuthorization.access, 'denied');
  assert.equal(facts.commandAuthorization.frameworkAuthorized, false);
  assert.equal(facts.commandAuthorization.source, 'owner');
  assert.equal(facts.failClosed, false, '拒绝但不是异常');
});

await test('群聊：显式空名单 commands.allowFrom.qqbot=[] ⇒ 拒绝', async () => {
  const facts = await authorizeGroup({ commands: { allowFrom: { qqbot: [] } } });
  assert.equal(facts.commandAuthorization.access, 'denied');
  assert.equal(facts.commandAuthorization.frameworkAuthorized, false);
  assert.equal(facts.commandAuthorization.source, 'sdk-command-auth');
});

await test('群聊：普通成员不在名单 ⇒ 拒绝', async () => {
  const facts = await authorizeGroup({ commands: { allowFrom: { qqbot: ['OTHER_MEMBER_OPENID'] } } });
  assert.equal(facts.commandAuthorization.access, 'denied');
});

await test('群聊：名单内的成员 ⇒ 授权', async () => {
  const facts = await authorizeGroup({ commands: { allowFrom: { qqbot: [USER_OPENID] } } });
  assert.equal(facts.commandAuthorization.access, 'authorized');
  assert.equal(facts.commandAuthorization.frameworkAuthorized, true);
  assert.equal(facts.commandAuthorization.source, 'sdk-command-auth');
});

await test('群聊：通配名单 ⇒ 授权（官方语义）', async () => {
  const facts = await authorizeGroup({ commands: { allowFrom: { qqbot: ['*'] } } });
  assert.equal(facts.commandAuthorization.access, 'authorized');
});

await test('群聊：Owner（commands.ownerAllowFrom）⇒ 授权', async () => {
  const facts = await authorizeGroup({ commands: { ownerAllowFrom: [USER_OPENID] } });
  assert.equal(facts.commandAuthorization.access, 'authorized');
  assert.equal(facts.commandAuthorization.senderIsOwner, true);
  assert.equal(facts.commandAuthorization.source, 'owner');
});

await test('群聊：ownerAllowFrom 里的**别人** ⇒ 拒绝', async () => {
  const facts = await authorizeGroup({ commands: { ownerAllowFrom: ['OTHER_MEMBER_OPENID'] } });
  assert.equal(facts.commandAuthorization.access, 'denied');
  assert.equal(facts.commandAuthorization.senderIsOwner, false);
});

await test('群聊：官方优先级——全局 allowFrom 高于 ownerAllowFrom（不得自行合并）', async () => {
  const facts = await authorizeGroup({
    commands: { allowFrom: { qqbot: ['OTHER_MEMBER_OPENID'] }, ownerAllowFrom: [USER_OPENID] },
  });
  assert.equal(facts.commandAuthorization.access, 'denied', 'owner 身份不得绕过全局名单的显式拒绝');
});

await test('非法配置形态 ⇒ fail-closed（不授权、不取消）', async () => {
  for (const cfg of [
    { commands: { allowFrom: [USER_OPENID] } }, // 数组而非对象
    { commands: { allowFrom: { qqbot: USER_OPENID } } }, // 名单项不是数组
    { commands: { ownerAllowFrom: USER_OPENID } }, // ownerAllowFrom 不是数组
  ]) {
    const facts = await authorizeGroup(cfg);
    assert.equal(facts.failClosed, true, JSON.stringify(cfg));
    assert.equal(facts.commandAuthorization.access, 'denied');
    assert.equal(facts.commandAuthorization.source, 'invalid-config');
    assert.equal(facts.abortIntent.cancellable, false);
    assert.equal(facts.cancellation.eligible, false);
  }
});

await test('inspectCommandAuthorizationBasis：形态判定', () => {
  assert.equal(inspectCommandAuthorizationBasis({}).senderAllowlist, false);
  assert.equal(inspectCommandAuthorizationBasis({}).invalid, false);
  assert.equal(inspectCommandAuthorizationBasis({ commands: { allowFrom: { qqbot: ['x'] } } }).senderAllowlist, true);
  assert.equal(inspectCommandAuthorizationBasis({ commands: { allowFrom: { '*': ['x'] } } }).senderAllowlist, true);
  assert.equal(inspectCommandAuthorizationBasis({ commands: { ownerAllowFrom: ['x'] } }).ownerList, true);
  assert.equal(inspectCommandAuthorizationBasis({ commands: { allowFrom: ['x'] } }).invalid, true);
});

await test('私聊：沿用原有授权策略（已准入的发送者仍可执行命令）', async () => {
  const decision = evaluateCommandIntake({ text: '/new', source: 'current-text', scope: DIRECT_SCOPE });
  const facts = await resolveCommandAuthorizationAsync({
    ctx: { Provider: 'qqbot', Surface: 'qqbot', AccountId: ACCOUNT_ID, SenderId: USER_OPENID, ChatType: 'direct' },
    cfg: {},
    decision,
    channelAdmission: { admitted: true, reason: 'allowlist-match' },
  });
  assert.equal(facts.commandAuthorization.access, 'authorized');
  assert.equal(facts.commandAuthorization.frameworkAuthorized, true);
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
    decision: COMMAND_DECISION,
    channelAdmission: { admitted: true },
  });
  assert.equal(facts.failClosed, true);
  assert.equal(facts.commandAuthorization.access, 'denied');
  assert.equal(facts.commandAuthorization.source, 'fail-closed');
  assert.equal(facts.commandAuthorization.frameworkAuthorized, false);
  assert.equal(facts.abortIntent.cancellable, false);
});

// ── 3. 契约 · 取消能力（群聊当前不可取消）──────────────────────────

group('3. 契约 · 取消能力');

await test('群聊 stop ⇒ cancellation.supported=false（不得声称可取消）', async () => {
  const decision = evaluateCommandIntake({ text: '/stop', source: 'current-text', scope: GROUP_SCOPE });
  const facts = await authorizeGroup({ commands: { ownerAllowFrom: [USER_OPENID] } }, decision);
  assert.equal(facts.abortIntent.requested, true);
  assert.equal(facts.abortIntent.authorized, true);
  assert.equal(facts.cancellation.supported, false);
  assert.equal(facts.cancellation.eligible, false);
  assert.equal(facts.cancellation.reason, 'group-unsupported');
  assert.equal(facts.abortIntent.cancellable, false, '授权后的事实：群聊当前不可取消');
});

await test('私聊 stop（已授权）⇒ 可取消', async () => {
  const decision = evaluateCommandIntake({ text: '/stop', source: 'current-text', scope: DIRECT_SCOPE });
  const facts = await resolveCommandAuthorizationAsync({
    ctx: { Provider: 'qqbot', Surface: 'qqbot', AccountId: ACCOUNT_ID, SenderId: USER_OPENID, ChatType: 'direct' },
    cfg: {},
    decision,
    channelAdmission: { admitted: true, reason: 'allowlist-match' },
  });
  assert.equal(facts.cancellation.supported, true);
  assert.equal(facts.cancellation.eligible, true);
  assert.equal(facts.cancellation.reason, undefined);
  assert.equal(facts.abortIntent.cancellable, true);
  assert.equal(facts.abortIntent.trigger, '/stop');
});

await test('私聊 stop（未授权）⇒ 不可取消，原因 unauthorized', async () => {
  const decision = evaluateCommandIntake({ text: '/stop', source: 'current-text', scope: DIRECT_SCOPE });
  const facts = await resolveCommandAuthorizationAsync({
    ctx: { Provider: 'qqbot', Surface: 'qqbot', AccountId: ACCOUNT_ID, SenderId: USER_OPENID, ChatType: 'direct' },
    cfg: { commands: { allowFrom: { qqbot: ['OTHER_MEMBER_OPENID'] } } },
    decision,
    channelAdmission: { admitted: true, reason: 'allowlist-match' },
  });
  assert.equal(facts.cancellation.eligible, false);
  assert.equal(facts.cancellation.reason, 'unauthorized');
  assert.equal(facts.abortIntent.cancellable, false);
});

await test('授权事实保留 scope / order / source / trust（异步后不丢）', async () => {
  const decision = evaluateCommandIntake({
    text: '/stop',
    source: 'current-text',
    scope: GROUP_SCOPE,
    receivedAtMs: 4242,
  });
  const facts = await authorizeGroup({ commands: { ownerAllowFrom: [USER_OPENID] } }, decision);
  assert.equal(facts.scope.groupId, GROUP_OPENID);
  assert.equal(facts.scope.chatType, 'group');
  assert.equal(facts.order.receivedAtMs, 4242);
  assert.equal(facts.source, 'current-text');
  assert.equal(facts.trust.trusted, true);
  assert.equal(facts.candidate.isCandidate, true);
  assert.equal(facts.candidate.commandBody, '/stop');
});

// ── 4. commands.text 三态（官方语义核对）──────────────────────────

group('4. commands.text 三态（官方语义）');

await test('官方语义：没有 nativeCommands 的 surface 上，commands.text=false 仍处理文本命令', () => {
  // QQBot 未声明 nativeCommands ⇒ 框架照常解析 `/...`。
  assert.equal(shouldHandleTextCommands({ cfg: { commands: { text: false } }, surface: 'qqbot' } as any), true);
  assert.equal(shouldHandleTextCommands({ cfg: { commands: { text: true } }, surface: 'qqbot' } as any), true);
  assert.equal(shouldHandleTextCommands({ cfg: {}, surface: 'qqbot' } as any), true);
});

await test('插件不因 commands.text=false 丢弃命令（判定与配置无关）', () => {
  for (const text of [true, false, undefined] as const) {
    const d = evaluateCommandIntake({ text: '/new', source: 'current-text', scope: DIRECT_SCOPE });
    assert.equal(d.candidate, true, `commands.text=${String(text)} 不得改变候选判定`);
    assert.equal(d.commandBody, '/new');
  }
});

// ── 5. 接入点 · 群旁路判定（入队前，无 await）──────────────────────

group('5. 接入点 · 群入站旁路判定（入队前同步）');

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

// ── 6. 端到端 · 脱敏事件 → 框架上下文 ───────────────────────────────

group('6. 端到端 · dispatchEvent → mentionGate → contentSanitizer → 快照重建 → buildChannelTurnContext');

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

/**
 * 造一条脱敏入站事件，走完中间件链 → 入队快照 → 序列化 → 重建。
 *
 * `requireMentionInGroup`：全量群模式（true ⇒ 未 @ 不放行）/ 仅 @ 模式。
 */
async function buildRebuiltMember(params: {
  content: string;
  mentions?: unknown[];
  rawEventType?: string;
  requireMentionInGroup?: boolean;
  kind?: 'group' | 'c2c';
}) {
  const isC2C = params.kind === 'c2c';
  const rawEvent = isC2C
    ? {
        id: 'MSG_PLACEHOLDER',
        content: params.content,
        timestamp: '2026-01-01T00:00:00+08:00',
        author: { user_openid: USER_OPENID, username: '占位用户' },
      }
    : {
        id: 'MSG_PLACEHOLDER',
        content: params.content,
        timestamp: '2026-01-01T00:00:00+08:00',
        author: { member_openid: USER_OPENID, username: '占位用户' },
        group_openid: GROUP_OPENID,
        mentions: params.mentions,
      };
  const dispatched = dispatchEvent(
    params.rawEventType ?? (isC2C ? 'C2C_MESSAGE_CREATE' : 'GROUP_AT_MESSAGE_CREATE'),
    rawEvent as any,
    ACCOUNT_ID,
  );
  assert.equal(dispatched.action, 'message');
  const message = {
    ...(dispatched as any).msg,
    replyTarget: isC2C
      ? { scope: 'c2c', targetId: USER_OPENID }
      : { scope: 'group', targetId: GROUP_OPENID },
  } as any;
  const ctx = {
    bot: { appId: APP_ID },
    message,
    replyTarget: message.replyTarget,
    state: {
      // 渠道准入事实（中间件写入）：本用例默认「已准入」
      channelAdmission: { admitted: true, reason: 'allowlist-match' },
    },
    log: { info() {}, warn() {}, error() {}, debug() {} },
    stop() {
      (this as any).stopped = true;
    },
    stopped: false,
    stopReason: undefined,
    signal: undefined,
  } as any;

  if (!isC2C) {
    // mentionGate → contentSanitizer（与 src/gateway/middleware-setup.ts 同款配置）
    await mentionGate({
      resolveConfig: () => ({
        requireMentionInGroup: params.requireMentionInGroup ?? true,
        ignoreOtherMentions: false,
      }),
    })(ctx, async () => {});
  }
  await contentSanitizer({
    parseFaceTags: true,
    transform: (content: string, c: any) => stripMentionText(content, c.message.mentions),
  })(ctx, async () => {});

  // 门控结论（快照重建后 ctx.state 会被重建，故先取出来断言）
  const gateDecision = ctx.state.mention;

  if (isC2C) {
    return { ctx, msg: ctx.message, gateDecision };
  }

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
  const rebuilt = rebuildIngressMember({ payload: (decoded as any).payload });
  return { ...rebuilt, gateDecision };
}

function makeAccount(): any {
  return {
    accountId: ACCOUNT_ID,
    appId: APP_ID,
    config: { deliverDebounce: { enabled: false }, streaming: false },
  };
}

async function dispatchCaptured(rebuilt: { ctx: any; msg: any }, cfg: Record<string, unknown> = {}) {
  const captured: Captured[] = [];
  _resetAdaptersCache();
  installFakeGateway();
  await dispatchToOpenClaw(
    rebuilt.ctx as any,
    rebuilt.msg as any,
    makeAccount(),
    makeFakeRuntime(captured, cfg),
  );
  return captured;
}

await test('GROUP_AT_MESSAGE_CREATE：正文 /new ⇒ CommandBody = /new、CommandSource = text', async () => {
  const rebuilt = await buildRebuiltMember({ content: ' /new ', mentions: undefined });
  const captured = await dispatchCaptured(rebuilt);
  assert.equal(captured.length, 1, '应提交一条 turn');
  const payload = captured[0]!.ctxPayload;
  assert.equal(payload.CommandBody, '/new');
  assert.equal(payload.CommandSource, 'text');
  assert.equal(payload.CommandTurn?.kind, 'text-slash');
  assert.equal(payload.CommandTurn?.body, '/new');
});

await test('GROUP_AT_MESSAGE_CREATE：带 <@!BOT> 标记 + is_you ⇒ CommandBody 仍是 /new', async () => {
  const rebuilt = await buildRebuiltMember({ content: `<@!${BOT_OPENID}> /new`, mentions: [BOT_MENTION] });
  const captured = await dispatchCaptured(rebuilt);
  assert.equal(captured.length, 1);
  assert.equal(captured[0]!.ctxPayload.CommandBody, '/new');
  assert.equal(captured[0]!.ctxPayload.CommandTurn?.body, '/new');
});

await test('GROUP_MESSAGE_CREATE + is_you 提及 ⇒ 同样识别为命令', async () => {
  const rebuilt = await buildRebuiltMember({
    content: `<@${BOT_OPENID}> /new `,
    mentions: [BOT_MENTION],
    rawEventType: 'GROUP_MESSAGE_CREATE',
  });
  const captured = await dispatchCaptured(rebuilt);
  assert.equal(captured.length, 1);
  assert.equal(captured[0]!.ctxPayload.CommandBody, '/new');
});

await test('AT 事件的他人标记残留 ⇒ 不构成命令（不得无条件剥离他人提及）', async () => {
  const rebuilt = await buildRebuiltMember({ content: `<@${OTHER_OPENID}> /new`, mentions: [OTHER_MENTION] });
  const captured = await dispatchCaptured(rebuilt);
  assert.equal(captured.length, 1);
  const payload = captured[0]!.ctxPayload;
  assert.notEqual(payload.CommandBody, '/new', '他人提及不得被剥离后变成命令');
  assert.equal(payload.CommandSource, undefined);
});

await test('真实引用夹具：引用里的 /new 不得被当成命令', async () => {
  const rebuilt = await buildRebuiltMember({
    content: '看看这个 /new 怎么用',
    mentions: [BOT_MENTION],
  });
  const captured = await dispatchCaptured(rebuilt);
  assert.equal(captured.length, 1);
  const payload = captured[0]!.ctxPayload;
  // 正文里的 /new 不是行首 ⇒ 不是命令候选（引用里的命令同理）
  assert.equal(payload.CommandSource, undefined);
  assert.notEqual(payload.CommandTurn?.kind, 'text-slash');
});

await test('C2C_MESSAGE_CREATE：/new ⇒ 命令候选且作用域为私聊', async () => {
  const rebuilt = await buildRebuiltMember({ content: '/new', kind: 'c2c' });
  const captured = await dispatchCaptured(rebuilt);
  assert.equal(captured.length, 1);
  const payload = captured[0]!.ctxPayload;
  assert.equal(payload.CommandBody, '/new');
  assert.equal(payload.CommandSource, 'text');
  assert.equal(payload.CommandTurn?.kind, 'text-slash');
});

await test('全量群模式对照：requireMention=true 未 @ 不放行 / false 放行', async () => {
  const blocked = await buildRebuiltMember({
    content: '/new',
    mentions: undefined,
    rawEventType: 'GROUP_MESSAGE_CREATE',
    requireMentionInGroup: true,
  });
  assert.equal(blocked.gateDecision?.shouldAnswer, false, 'requireMention=true ⇒ 未 @ 的群消息被门控拦截');

  const allowed = await buildRebuiltMember({
    content: '/new',
    mentions: undefined,
    rawEventType: 'GROUP_MESSAGE_CREATE',
    requireMentionInGroup: false,
  });
  assert.equal(allowed.gateDecision?.shouldAnswer, true, 'requireMention=false ⇒ 放行');
  const captured = await dispatchCaptured(allowed);
  assert.equal(captured.length, 1);
  assert.equal(captured[0]!.ctxPayload.CommandBody, '/new', '全量模式：正文即命令正文');
});

await test('仅 @ 模式（无 mentions、原始正文 " /new "）⇒ 两种门控配置下都是命令', async () => {
  for (const requireMentionInGroup of [true, false]) {
    const rebuilt = await buildRebuiltMember({
      content: ' /new ',
      mentions: undefined,
      rawEventType: 'GROUP_AT_MESSAGE_CREATE',
      requireMentionInGroup,
    });
    const captured = await dispatchCaptured(rebuilt);
    assert.equal(captured.length, 1, `requireMention=${requireMentionInGroup} ⇒ 应提交一条 turn`);
    assert.equal(captured[0]!.ctxPayload.CommandBody, '/new');
    assert.equal(captured[0]!.ctxPayload.CommandSource, 'text');
  }
});

await test('群聊未授权 ⇒ 框架侧不得声称命令已授权（access.commands.authorized=false）', async () => {
  const rebuilt = await buildRebuiltMember({ content: ' /new ', mentions: undefined });
  const captured = await dispatchCaptured(rebuilt, {}); // 未配置任何授权依据
  assert.equal(captured.length, 1);
  const payload = captured[0]!.ctxPayload;
  assert.equal(payload.CommandAuthorized, false, '未授权 ⇒ 不得写成已授权');
  assert.equal(payload.CommandTurn?.authorized, false);
});

await test('群聊 Owner 授权 ⇒ 框架侧写 access.commands.authorized=true', async () => {
  const rebuilt = await buildRebuiltMember({ content: ' /new ', mentions: undefined });
  const captured = await dispatchCaptured(rebuilt, { commands: { ownerAllowFrom: [USER_OPENID] } });
  assert.equal(captured.length, 1);
  const payload = captured[0]!.ctxPayload;
  assert.equal(payload.CommandAuthorized, true);
  assert.equal(payload.CommandTurn?.authorized, true);
});

await test('准入事实只能来自中间件写入的 ctx.state（缺失 ⇒ fail-closed）', () => {
  assert.deepEqual(readChannelAdmission({ state: {} } as any), { admitted: false, reason: 'admission-unknown' });
  assert.deepEqual(
    readChannelAdmission({ state: { channelAdmission: { admitted: true, reason: 'allowlist-match' } } } as any),
    { admitted: true, reason: 'allowlist-match' },
  );
  assert.deepEqual(
    readChannelAdmission({ state: { channelAdmission: { admitted: false, reason: 'not-allowlisted' } } } as any),
    { admitted: false, reason: 'not-allowlisted' },
  );
});

// ── 汇总 ────────────────────────────────────────────────────────────

console.log(`\n${failed === 0 ? '✓ all' : '✗'} ${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.log('失败用例:');
  for (const t of failedTests) console.log(`  - ${t}`);
  process.exit(1);
}
