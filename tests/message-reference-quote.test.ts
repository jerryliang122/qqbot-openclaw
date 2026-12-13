/**
 * 引用回复（`message_reference`）—— message 工具路径专属（**文本**）
 *
 * 背景（真机探针 2026-12）：QQ 的两个参数**正交**——
 * - `msg_id` —— 这条算**被动回复**（走被动窗口、不耗主动额度/频控）；
 * - `message_reference` —— 客户端**引用回复 UI**（两者同挂 → HTTP 200 且
 *   客户端渲染为引用回复）。
 *
 * 本组锁定的契约（**只覆盖文本发送路径**）：
 * 1. message 工具路径（core 隐式锚点 `replyToIdSource === 'implicit'`）
 *    + 锚点可用 ⇒ 出站请求带 `message_reference.message_id`，值 = 锚点 id；
 * 2. 锚点不可用（未知 id / 过期 / 死锚点）⇒ **不带** `message_reference`
 *    （不能引用一条不存在的消息），降级路径保持现状（主动、无引用）；
 * 3. 插件自己的主回复路径（内部 `sendTextWithQuota`）**不带**引用——
 *    锁死「不改变主回复现有行为」（主回复 = 被动回复但无引用 UI）；
 * 4. 显式锚点 / 单聊目标 / 无锚点来源 ⇒ 不带引用。
 *
 * ⚠️ **媒体路径不在本组范围**：媒体 + 引用是另一条链路（SDK 的媒体 API
 * 不接受引用字段 ⇒ 需改走 uploadMedia + bot.send），单独一组守卫。
 *
 * 运行方式: npx tsx tests/message-reference-quote.test.ts
 */
import assert from 'node:assert/strict';
import {
  clearQuotaCache,
  invalidateMsgIdQuota,
  registerMsgIdWindow,
} from '../src/features/quota-manager.js';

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

// ── 被测模块 ──

const { createQQBotChannelOutbound, createQQBotOutboundAdapter } = await import(
  '../src/outbound-adapter.ts'
);

// ── 桩 ──

interface TextCall {
  to: string;
  text: string;
  replyToId?: string;
  messageReference?: { message_id: string };
}

function makeAdapter() {
  const textCalls: TextCall[] = [];
  const outbound = createQQBotChannelOutbound({
    sendText: async (params: any) => {
      textCalls.push({
        to: params.to,
        text: params.text,
        replyToId: params.replyToId,
        messageReference: params.messageReference,
      });
      return { messageId: `text-${textCalls.length}` };
    },
  });
  return { outbound, textCalls };
}

const ACCOUNT_ID = 'default';
const GROUP_CTX = {
  to: 'qqbot:group:G1',
  accountId: ACCOUNT_ID,
  cfg: {} as any,
};

/** 登记一个「活着」的锚点窗口（入站登记 ⇒ 配额闸门放行） */
function registerLiveAnchor(msgId: string, scope: 'c2c' | 'group' = 'group'): void {
  registerMsgIdWindow({
    accountId: ACCOUNT_ID,
    msgId,
    scope,
    receivedAt: Date.now(),
  });
}

// ── 1. message 工具路径 + 锚点可用 ⇒ 带引用 ──

group('message 工具路径（隐式锚点）+ 锚点可用 ⇒ 带 message_reference');

await test('隐式锚点 + 群目标 ⇒ 出站带 message_reference.message_id == 锚点 id', async () => {
  clearQuotaCache();
  registerLiveAnchor('ANCHOR-1');
  const { outbound, textCalls } = makeAdapter();

  await (outbound as any).sendText({
    ...GROUP_CTX,
    text: '群里发言',
    replyToId: 'ANCHOR-1',
    replyToIdSource: 'implicit',
  });

  assert.equal(textCalls.length, 1);
  assert.deepEqual(
    textCalls[0]!.messageReference,
    { message_id: 'ANCHOR-1' },
    '引用目标必须等于隐式锚点（= currentMessageId）',
  );
  assert.equal(textCalls[0]!.replyToId, 'ANCHOR-1', '被动锚点仍照常透传（msg_id）');
});

// ── 2. 锚点不可用 ⇒ 不带引用 ──

group('锚点不可用 ⇒ 不带 message_reference（降级主动，行为不变）');

await test('未知 id（未登记窗口）⇒ 无引用、无被动锚点', async () => {
  clearQuotaCache();
  const { outbound, textCalls } = makeAdapter();

  await (outbound as any).sendText({
    ...GROUP_CTX,
    text: 'x',
    replyToId: 'UNKNOWN-ANCHOR',
    replyToIdSource: 'implicit',
  });

  assert.equal(textCalls.length, 1);
  assert.equal(textCalls[0]!.messageReference, undefined, '未知 id ⇒ 不得引用不存在的消息');
  assert.equal(textCalls[0]!.replyToId, undefined, '锚点不可用 ⇒ 降级主动（现状不变）');
});

await test('过期锚点（TTL 窗口已过）⇒ 无引用', async () => {
  clearQuotaCache();
  registerMsgIdWindow({
    accountId: ACCOUNT_ID,
    msgId: 'EXPIRED-ANCHOR',
    scope: 'group',
    receivedAt: Date.now() - 2 * 60 * 60 * 1000, // 2 小时前 ⇒ 超出 60 分钟被动窗口
  });
  const { outbound, textCalls } = makeAdapter();

  await (outbound as any).sendText({
    ...GROUP_CTX,
    text: 'x',
    replyToId: 'EXPIRED-ANCHOR',
    replyToIdSource: 'implicit',
  });

  assert.equal(textCalls[0]!.messageReference, undefined, '过期锚点 ⇒ 不得引用');
  assert.equal(textCalls[0]!.replyToId, undefined);
});

await test('死锚点（平台判死）⇒ 无引用', async () => {
  clearQuotaCache();
  registerLiveAnchor('DEAD-ANCHOR');
  invalidateMsgIdQuota({
    accountId: ACCOUNT_ID,
    msgId: 'DEAD-ANCHOR',
    scope: 'group',
  });
  const { outbound, textCalls } = makeAdapter();

  await (outbound as any).sendText({
    ...GROUP_CTX,
    text: 'x',
    replyToId: 'DEAD-ANCHOR',
    replyToIdSource: 'implicit',
  });

  assert.equal(textCalls[0]!.messageReference, undefined, '死锚点 ⇒ 不得引用');
  assert.equal(textCalls[0]!.replyToId, undefined);
});

// ── 3. 只加在 message 工具路径（隐式锚点）──

group('非隐式锚点 ⇒ 不带引用（显式锚点 / 无锚点 / 私聊）');

await test('显式锚点（replyToIdSource=explicit）⇒ 不带引用', async () => {
  clearQuotaCache();
  registerLiveAnchor('EXPLICIT-ANCHOR');
  const { outbound, textCalls } = makeAdapter();

  await (outbound as any).sendText({
    ...GROUP_CTX,
    text: 'x',
    replyToId: 'EXPLICIT-ANCHOR',
    replyToIdSource: 'explicit',
  });

  assert.equal(textCalls[0]!.messageReference, undefined, '显式锚点不是 currentMessageId ⇒ 不带引用');
  assert.equal(textCalls[0]!.replyToId, 'EXPLICIT-ANCHOR', '显式锚点仍照常透传');
});

await test('无锚点来源（框架直发 / cron announce）⇒ 不带引用', async () => {
  clearQuotaCache();
  const { outbound, textCalls } = makeAdapter();

  await (outbound as any).sendText({
    ...GROUP_CTX,
    text: 'x',
    replyToId: 'SOME-ANCHOR',
  });

  assert.equal(textCalls[0]!.messageReference, undefined);
});

await test('单聊目标 ⇒ 不带引用（锚点可用时也不带；被动锚点本身不受影响）', async () => {
  clearQuotaCache();
  registerLiveAnchor('C2C-ANCHOR', 'c2c');
  const { outbound, textCalls } = makeAdapter();

  await (outbound as any).sendText({
    to: 'qqbot:c2c:USER1',
    accountId: ACCOUNT_ID,
    cfg: {} as any,
    text: 'x',
    replyToId: 'C2C-ANCHOR',
    replyToIdSource: 'implicit',
  });

  assert.equal(textCalls[0]!.messageReference, undefined, '单聊不加引用 UI（用户裁定）');
  assert.equal(textCalls[0]!.replyToId, 'C2C-ANCHOR', '被动锚点仍照常生效（范围不变）');
});

await test('单聊目标 + 锚点不可用 ⇒ 同样不带引用', async () => {
  clearQuotaCache();
  const { outbound, textCalls } = makeAdapter();

  await (outbound as any).sendText({
    to: 'qqbot:c2c:USER1',
    accountId: ACCOUNT_ID,
    cfg: {} as any,
    text: 'x',
    replyToId: 'C2C-UNKNOWN',
    replyToIdSource: 'implicit',
  });

  assert.equal(textCalls[0]!.messageReference, undefined);
  assert.equal(textCalls[0]!.replyToId, undefined);
});

// ── 4. 主回复路径不带引用（锁死「不改变主回复现有行为」）──

group('插件主回复路径（内部 sendTextWithQuota）⇒ 永远不带引用');

await test('sendTextWithQuota 不传 messageReference ⇒ 下游拿不到引用', async () => {
  clearQuotaCache();
  registerLiveAnchor('MAIN-REPLY-ANCHOR');
  let captured: any;
  const adapter = createQQBotOutboundAdapter({
    sendText: async (params: any) => {
      captured = params;
      return { messageId: 'main-1' };
    },
  });

  await adapter.sendTextWithQuota({
    to: 'qqbot:group:G1',
    text: '主回复',
    replyToId: 'MAIN-REPLY-ANCHOR',
    account: {
      accountId: ACCOUNT_ID,
      appId: 'a',
      appIdSource: 'config',
      clientSecret: 's',
      secretSource: 'config',
      enabled: true,
      markdownSupport: true,
      userAgentSuffix: '',
      config: {},
    } as any,
  });

  assert.equal(captured.replyToId, 'MAIN-REPLY-ANCHOR', '主回复仍是「被动回复」');
  assert.equal(captured.messageReference, undefined, '主回复不得带引用 UI（现状不变）');
});

await test('sendTextWithQuota 显式传入引用时仍只随活锚点下发（配额闸门是唯一闸门）', async () => {
  clearQuotaCache();
  registerLiveAnchor('QUOTA-ANCHOR');
  let captured: any;
  const adapter = createQQBotOutboundAdapter({
    sendText: async (params: any) => {
      captured = params;
      return { messageId: 'q-1' };
    },
  });
  const account = {
    accountId: ACCOUNT_ID,
    appId: 'a',
    appIdSource: 'config',
    clientSecret: 's',
    secretSource: 'config',
    enabled: true,
    markdownSupport: true,
    userAgentSuffix: '',
    config: {},
  } as any;

  await adapter.sendTextWithQuota({
    to: 'qqbot:group:G1',
    text: 'x',
    replyToId: 'QUOTA-ANCHOR',
    account,
    messageReference: { message_id: 'QUOTA-ANCHOR' },
  });
  assert.deepEqual(captured.messageReference, { message_id: 'QUOTA-ANCHOR' });

  clearQuotaCache();
  await adapter.sendTextWithQuota({
    to: 'qqbot:group:G1',
    text: 'x',
    replyToId: 'NO-WINDOW-ANCHOR',
    account,
    messageReference: { message_id: 'NO-WINDOW-ANCHOR' },
  });
  assert.equal(captured.messageReference, undefined, '锚点不可用 ⇒ 引用一并丢弃');
});

// ── 5. 网关层：引用真正落到平台请求体 ──

group('网关层：message_reference 落到 bot.send 的请求体');

const { QQBotGateway } = await import('../src/gateway/qqbot-gateway.ts');

interface RecordedSend {
  kind: 'send' | 'sendText' | 'sendMedia' | 'uploadMedia';
  target?: any;
  text?: string;
  messageReference?: { message_id: string };
  media?: { file_info: string };
  extra?: any;
}

function makeGateway() {
  const recorded: RecordedSend[] = [];
  const account: any = {
    accountId: 'gwref',
    appId: 'x',
    markdownSupport: true,
    config: {},
  };
  const gw: any = Object.create(QQBotGateway.prototype);
  gw.account = account;
  gw.log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
  gw.textTimeout = 5_000;
  gw.mediaTimeout = 5_000;
  gw.bot = {
    send: async (opts: any) => {
      recorded.push({
        kind: 'send',
        target: opts.target,
        text: opts.content ?? opts.markdown?.content,
        messageReference: opts.messageReference,
        media: opts.media,
        extra: opts.extra,
      });
      return { id: `out-${recorded.length}`, timestamp: Date.now() };
    },
    sendText: async (target: any, text: string) => {
      recorded.push({ kind: 'sendText', target, text });
      return { id: `out-${recorded.length}`, timestamp: Date.now() };
    },
    sendMedia: async (params: any) => {
      recorded.push({ kind: 'sendMedia', target: params.target });
      return { message: { id: `media-${recorded.length}`, timestamp: Date.now() } };
    },
    uploadMedia: async (params: any) => {
      recorded.push({ kind: 'uploadMedia', target: params.target });
      return { file_info: 'FILE_INFO', ttl: 60 };
    },
  };
  return { gw, recorded };
}

await test('被动文本 + 引用 ⇒ bot.send 带 messageReference（msg_id 仍走 target.msgId）', async () => {
  clearQuotaCache();
  const { gw, recorded } = makeGateway();
  await gw.sendText(
    { scope: 'group', targetId: 'G1' },
    '引用我',
    { msgId: 'ANCHOR-GW', msgSeq: 1, messageReference: { message_id: 'ANCHOR-GW' } },
  );

  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]!.kind, 'send');
  assert.deepEqual(recorded[0]!.messageReference, { message_id: 'ANCHOR-GW' });
  assert.equal(recorded[0]!.target.msgId, 'ANCHOR-GW', '被动锚点仍在（msg_id ≠ message_reference）');
});

await test('被动文本不带引用 ⇒ bot.send 无 messageReference（现状不变）', async () => {
  clearQuotaCache();
  const { gw, recorded } = makeGateway();
  await gw.sendText({ scope: 'group', targetId: 'G1' }, '普通', { msgId: 'ANCHOR-GW-2', msgSeq: 1 });

  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]!.messageReference, undefined);
});

// ── 结果 ──

console.log(`\n通过 ${passed} / 失败 ${failed}`);
if (failed > 0) {
  console.error('失败用例：\n' + failedTests.map((t) => `  - ${t}`).join('\n'));
  process.exitCode = 1;
}
