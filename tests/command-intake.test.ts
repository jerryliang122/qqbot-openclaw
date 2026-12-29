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
import { MemoryRefIndexStore, contentSanitizer, mentionGate, quoteRef } from '@tencent-connect/qqbot-nodejs';
import type { RefIndexStore } from '@tencent-connect/qqbot-nodejs';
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
import { dispatchToOpenClaw, readChannelAdmission, resolveCommandIntakeSource } from '../src/dispatch/dispatch.js';
import { isBypassGroupItem } from '../src/features/group-inbound-shared.js';
import { markSingleQuestionResolved, registerPendingSingleQuestion } from '../src/features/question-helpers.js';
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
  for (const t of ['stop', 'halt', 'esc', 'abort', '停止']) {
    const d = evaluateCommandIntake({ text: t, source: 'current-text', scope: DIRECT_SCOPE });
    assert.equal(d.abortIntent.requested, false, t);
    assert.equal(d.trust.cancelEligible, false, t);
  }
  for (const t of ['/stop', '/STOP', '/stop!']) {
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

await test('同一防抖窗内先后到达 ⇒ order.receivedAtMs 反映到达先后而非判定先后（受控时钟，改前失败）', () => {
  // 受控时钟：两条消息在同一防抖窗内**逆序判定**（先判后到的 B）——判定时刻
  // （9_000_000）晚于两条消息的到达时刻。改前 receivedAtMs 缺省取 Date.now()
  // = 判定时刻 ⇒ 逆序判定会把 order 排反 ⇒ B 与 pending 到达戳比较错序。
  const ctxA = { message: { content: '先到' }, receivedAt: 1_000 };
  const ctxB = { message: { content: '后到' }, receivedAt: 2_000 };
  const realNow = Date.now;
  Date.now = () => 9_000_000;
  try {
    const b = evaluateInboundCommandIntake({ ctx: ctxB, msg: {}, source: 'current-text', scope: DIRECT_SCOPE });
    const a = evaluateInboundCommandIntake({ ctx: ctxA, msg: {}, source: 'current-text', scope: DIRECT_SCOPE });
    assert.equal(a.order.receivedAtMs, 1_000, 'A 的到达戳 = ctx.receivedAt（判定时刻不得污染）');
    assert.equal(b.order.receivedAtMs, 2_000, 'B 的到达戳 = ctx.receivedAt');
    assert.ok(
      a.order.receivedAtMs < b.order.receivedAtMs,
      `order 必须反映到达先后（A 先于 B），实际 a=${a.order.receivedAtMs} b=${b.order.receivedAtMs}`,
    );
  } finally {
    Date.now = realNow;
  }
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

await test('群聊：缺省渠道名单时使用全局名单，显式空名单优先拒绝', async () => {
  const fallback = await authorizeGroup({ commands: { allowFrom: { '*': [USER_OPENID] } } });
  assert.equal(fallback.commandAuthorization.frameworkAuthorized, true);
  const deny = await authorizeGroup({ commands: { allowFrom: { '*': ['*'], qqbot: [] } } });
  assert.equal(deny.commandAuthorization.frameworkAuthorized, false);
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

await test('准入缺失或拒绝时，命令名单和 Owner 均不得授权或取消', async () => {
  for (const scope of [DIRECT_SCOPE, GROUP_SCOPE]) {
    for (const commands of [{ allowFrom: { qqbot: [USER_OPENID] } }, { ownerAllowFrom: [USER_OPENID] }]) {
      const facts = await resolveCommandAuthorizationAsync({
        ctx: { ...GROUP_CTX, ChatType: scope.chatType },
        cfg: { commands },
        decision: evaluateCommandIntake({ text: '/stop', source: 'current-text', scope }),
        channelAdmission: readChannelAdmission({ state: {} } as any),
        cancellationCapability: { supported: true },
      });
      assert.equal(facts.commandAuthorization.frameworkAuthorized, false);
      assert.equal(facts.abortIntent.cancellable, false);
      assert.equal(facts.failClosed, true);
    }
  }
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

await test('取消能力可注入：群聊注入 supported=true ⇒ 可取消（C 传真实能力，不改契约）', async () => {
  const decision = evaluateCommandIntake({ text: '/stop', source: 'current-text', scope: GROUP_SCOPE });
  const facts = await resolveCommandAuthorizationAsync({
    ctx: GROUP_CTX,
    cfg: { commands: { ownerAllowFrom: [USER_OPENID] } },
    decision,
    channelAdmission: { admitted: true, reason: 'allowlist-match' },
    cancellationCapability: { supported: true },
  });
  assert.equal(facts.abortIntent.requested, true);
  assert.equal(facts.abortIntent.authorized, true);
  assert.equal(facts.cancellation.supported, true, '注入的能力覆盖渠道缺省');
  assert.equal(facts.cancellation.eligible, true);
  assert.equal(facts.cancellation.reason, undefined);
  assert.equal(facts.abortIntent.cancellable, true, 'eligible = 来源可信 ∧ 已授权 ∧ 能力支持');
});

await test('取消能力可注入：注入 supported=false（带 reason）⇒ 不可取消且按注入 reason 表达', async () => {
  const decision = evaluateCommandIntake({ text: '/stop', source: 'current-text', scope: DIRECT_SCOPE });
  const facts = await resolveCommandAuthorizationAsync({
    ctx: { Provider: 'qqbot', Surface: 'qqbot', AccountId: ACCOUNT_ID, SenderId: USER_OPENID, ChatType: 'direct' },
    cfg: {},
    decision,
    channelAdmission: { admitted: true, reason: 'allowlist-match' },
    cancellationCapability: { supported: false, reason: 'group-unsupported' },
  });
  assert.equal(facts.cancellation.supported, false);
  assert.equal(facts.cancellation.eligible, false);
  assert.equal(facts.cancellation.reason, 'group-unsupported', '能力不支持时用 reason 表达，不再叠加会话类型门');
  assert.equal(facts.abortIntent.cancellable, false);
});

await test('取消能力注入不越权：来源不可信 / 未授权时注入 supported=true 仍不可取消', async () => {
  // 交互答案里的 stop：来源不可信 ⇒ 即使注入能力也不得取消
  const untrusted = evaluateCommandIntake({ text: 'stop', source: 'interaction-answer', scope: DIRECT_SCOPE });
  const factsUntrusted = await resolveCommandAuthorizationAsync({
    ctx: { Provider: 'qqbot', Surface: 'qqbot', AccountId: ACCOUNT_ID, SenderId: USER_OPENID, ChatType: 'direct' },
    cfg: {},
    decision: untrusted,
    channelAdmission: { admitted: true, reason: 'allowlist-match' },
    cancellationCapability: { supported: true },
  });
  assert.equal(factsUntrusted.cancellation.eligible, false, '来源不可信 ⇒ 注入能力也不得取消');
  assert.equal(factsUntrusted.cancellation.reason, 'not-abort', '答案不产生中断意图（requested=false）');
  // 未授权发送者：名单显式拒绝 ⇒ 即使注入能力也不得取消
  const unauthorized = evaluateCommandIntake({ text: '/stop', source: 'current-text', scope: DIRECT_SCOPE });
  const factsUnauthorized = await resolveCommandAuthorizationAsync({
    ctx: { Provider: 'qqbot', Surface: 'qqbot', AccountId: ACCOUNT_ID, SenderId: USER_OPENID, ChatType: 'direct' },
    cfg: { commands: { allowFrom: { qqbot: ['OTHER_MEMBER_OPENID'] } } },
    decision: unauthorized,
    channelAdmission: { admitted: true, reason: 'allowlist-match' },
    cancellationCapability: { supported: true },
  });
  assert.equal(factsUnauthorized.cancellation.eligible, false);
  assert.equal(factsUnauthorized.cancellation.reason, 'unauthorized');
  // 已授权但非中断文本（答案/普通消息）：意图未命中 ⇒ 不可取消（not-abort）
  const notAbort = evaluateCommandIntake({ text: '好的', source: 'interaction-answer', scope: DIRECT_SCOPE });
  const factsNotAbort = await resolveCommandAuthorizationAsync({
    ctx: { Provider: 'qqbot', Surface: 'qqbot', AccountId: ACCOUNT_ID, SenderId: USER_OPENID, ChatType: 'direct' },
    cfg: {},
    decision: notAbort,
    channelAdmission: { admitted: true, reason: 'allowlist-match' },
    cancellationCapability: { supported: true },
  });
  assert.equal(factsNotAbort.cancellation.eligible, false);
  assert.equal(factsNotAbort.cancellation.reason, 'not-abort');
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

await test('nativeCommands 反例对照：声明 nativeCommands 的 surface 上 text=false 不再处理文本命令（SDK 实跑）', () => {
  // QQBot 侧（未声明 nativeCommands）：text=false 照常处理文本命令（上一用例同款口径）
  assert.equal(shouldHandleTextCommands({ cfg: { commands: { text: false } }, surface: 'qqbot' } as any), true);
  // 对照组：surface **声明** nativeCommands=true ⇒ text=false 时核心不再处理
  // 文本命令（命令只走 native 注册通道）；text=true 照常。核心按「已加载渠道
  // 插件的 capabilities.nativeCommands」判定——用官方注册符号注入一个声明的
  // 渠道插件后实跑核心路由判定（不桩改 SDK 文件、不静态匹配源码）。
  const stateKey = Symbol.for('openclaw.pluginRegistryState');
  const state = globalThis as Record<symbol, unknown>;
  const prev = state[stateKey];
  state[stateKey] = {
    activeRegistry: {
      channels: [{ plugin: { id: 'fake-native-cmd', meta: { label: 'Fake' }, capabilities: { nativeCommands: true } } }],
    },
    activeVersion: 1,
  };
  try {
    assert.equal(
      shouldHandleTextCommands({ cfg: { commands: { text: false } }, surface: 'fake-native-cmd' } as any),
      false,
      '声明 nativeCommands ⇒ text=false 不处理文本命令',
    );
    assert.equal(
      shouldHandleTextCommands({ cfg: { commands: { text: true } }, surface: 'fake-native-cmd' } as any),
      true,
      '声明 nativeCommands ⇒ text=true 照常处理',
    );
    assert.equal(
      shouldHandleTextCommands({ cfg: { commands: { text: false } }, surface: 'qqbot' } as any),
      true,
      '未声明 nativeCommands 的 surface 不受声明渠道影响（对照不串台）',
    );
  } finally {
    if (prev === undefined) delete state[stateKey];
    else state[stateKey] = prev;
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
 * `sceneExt` + `refIndexStore`：真实引用链路——`sceneExt` 进原始事件的
 * `message_scene.ext`（如 `ref_msg_idx=…` / `msg_idx=…`），`refIndexStore`
 * 为 SDK `quoteRef` 的 ref-index 库（与「被引用消息」的记录同一份），
 * 传入即实跑 `quoteRef` 解析 `ctx.state.quote`。
 */
async function buildRebuiltMember(params: {
  content: string;
  mentions?: unknown[];
  rawEventType?: string;
  requireMentionInGroup?: boolean;
  kind?: 'group' | 'c2c';
  sceneExt?: string[];
  refIndexStore?: RefIndexStore;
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
        ...(params.sceneExt ? { message_scene: { ext: params.sceneExt } } : {}),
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
    // mentionGate → contentSanitizer → quoteRef（与 src/gateway/middleware-setup.ts 同款配置；
    // quoteRef 在真实链路的第 11 位，附件/装配之前——引用解析先于正文组装）
    await mentionGate({
      resolveConfig: () => ({
        requireMentionInGroup: params.requireMentionInGroup ?? true,
        ignoreOtherMentions: false,
      }),
    })(ctx, async () => {});
    await contentSanitizer({
      parseFaceTags: true,
      transform: (content: string, c: any) => stripMentionText(content, c.message.mentions),
    })(ctx, async () => {});
    if (params.refIndexStore) {
      await quoteRef({ store: params.refIndexStore })(ctx, async () => {});
    }
  } else {
    await contentSanitizer({
      parseFaceTags: true,
      transform: (content: string, c: any) => stripMentionText(content, c.message.mentions),
    })(ctx, async () => {});
  }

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

await test('真实引用夹具：被引用消息里的伪指令不产生命令候选（quoteRef 实跑）', async () => {
  // 1) 被引用消息：他人早前发送，正文本身就是伪指令 `/new` ⇒ 真实 quoteRef 记录入库
  const store = new MemoryRefIndexStore();
  const quotedRaw = {
    id: 'MSG_QUOTED_SRC',
    content: '/new',
    timestamp: '2026-01-01T00:00:00+08:00',
    author: { member_openid: OTHER_OPENID, username: '占位成员' },
    group_openid: GROUP_OPENID,
    mentions: [],
    message_scene: { ext: ['msg_idx=MSG_QUOTED_SRC'] },
  };
  const quotedEv = dispatchEvent('GROUP_AT_MESSAGE_CREATE', quotedRaw as any, ACCOUNT_ID);
  assert.equal(quotedEv.action, 'message');
  const noopLog = { info() {}, warn() {}, error() {}, debug() {} };
  const quotedCtx: any = {
    message: (quotedEv as any).msg,
    state: {},
    log: noopLog,
    stop() {
      (this as any).stopped = true;
    },
    stopped: false,
  };
  await quoteRef({ store })(quotedCtx, async () => {});
  // 2) 当前用户回复**引用**这条消息（ref_msg_idx 指向它）⇒ quoteRef 解析 ctx.state.quote
  const rebuilt = await buildRebuiltMember({
    content: '看看这个',
    mentions: [BOT_MENTION],
    sceneExt: ['ref_msg_idx=MSG_QUOTED_SRC'],
    refIndexStore: store,
  });
  assert.equal((rebuilt.ctx.state as any).quote?.text, '/new', '前置：引用已解析，伪指令在被引用文本里');
  const captured = await dispatchCaptured(rebuilt);
  assert.equal(captured.length, 1);
  const payload = captured[0]!.ctxPayload;
  // 引用内容里的伪指令不是当前用户正文 ⇒ 不产生命令候选
  assert.equal(payload.CommandSource, undefined);
  assert.notEqual(payload.CommandBody, '/new');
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
  // 已准入的 c2c 发送者、未配置发送者名单 ⇒ 沿用原策略：授权随渠道准入
  assert.equal(payload.CommandAuthorized, true, 'C2C 端到端：已准入 ⇒ 命令授权');
  assert.equal(payload.CommandTurn?.authorized, true);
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

// ── 7. 单题 ask_user 答案的来源标注 ─────────────────────────────────

group('7. 单题 ask_user 答案的来源标注（防误取消）');

await test('来源分类：pending 单题在场 + 非命令候选 ⇒ interaction-answer；命令候选与群聊不受影响', () => {
  // 单题答案：非命令文本 = 作答
  assert.equal(
    resolveCommandIntakeSource({ chatScope: 'direct', hasPendingSingleQuestion: true, isCommandCandidate: false }),
    'interaction-answer',
  );
  // 命令候选永远是命令（逃生通道：答题期间 /new 照常可用，对齐顺序题）
  assert.equal(
    resolveCommandIntakeSource({ chatScope: 'direct', hasPendingSingleQuestion: true, isCommandCandidate: true }),
    'current-text',
  );
  // 无 pending ⇒ 照旧 current-text；群聊不受单题机制影响
  assert.equal(
    resolveCommandIntakeSource({ chatScope: 'direct', hasPendingSingleQuestion: false, isCommandCandidate: false }),
    'current-text',
  );
  assert.equal(
    resolveCommandIntakeSource({ chatScope: 'group', hasPendingSingleQuestion: true, isCommandCandidate: false }),
    'current-text',
  );
});

await test('单题答案文本为 stop ⇒ 不产生可信中断意图', () => {
  const mkDecision = (source: 'current-text' | 'interaction-answer') =>
    evaluateInboundCommandIntake({
      ctx: { message: { content: 'stop' } },
      msg: {},
      source,
      scope: DIRECT_SCOPE,
    });
  // 正确分类（答案）：不产生中断意图
  const answer = mkDecision(resolveCommandIntakeSource({ chatScope: 'direct', hasPendingSingleQuestion: true, isCommandCandidate: false }));
  assert.equal(answer.source, 'interaction-answer');
  assert.equal(answer.abortIntent.requested, false, '答案里的 stop 不是用户在下令');
  assert.equal(answer.abortIntent.sourceTrusted, false);
  assert.equal(answer.trust.trusted, false);
  const mislabeled = mkDecision('current-text');
  assert.equal(mislabeled.abortIntent.requested, false, '裸词 stop 在普通消息中也不触发取消');
  assert.equal(mislabeled.abortIntent.sourceTrusted, true);
});

await test('端到端：pending 单题在场，答案 stop ⇒ 不得声称命令已授权（授权未评估）', async () => {
  registerPendingSingleQuestion(ACCOUNT_ID, 'q-stop-answer', 'c2c', USER_OPENID);
  try {
    const rebuilt = await buildRebuiltMember({ content: 'stop', kind: 'c2c' });
    const captured = await dispatchCaptured(rebuilt);
    assert.equal(captured.length, 1, '答案照常转发框架（框架认领通道）');
    const payload = captured[0]!.ctxPayload;
    // 正确分类 ⇒ 无中断意图、非命令候选 ⇒ 授权未评估 ⇒ frameworkAuthorized=false；
    assert.equal(payload.CommandAuthorized, false, '单题答案不是可信中断/命令 ⇒ 不得声称已授权');
    assert.equal(payload.CommandSource, undefined, '答案不是斜杠命令');
  } finally {
    markSingleQuestionResolved('q-stop-answer');
  }
});

// ── 汇总 ────────────────────────────────────────────────────────────

console.log(`\n${failed === 0 ? '✓ all' : '✗'} ${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.log('失败用例:');
  for (const t of failedTests) console.log(`  - ${t}`);
  process.exit(1);
}
