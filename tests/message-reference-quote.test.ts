/**
 * 引用回复（`message_reference`）—— 群聊显式指定回复目标（文本 + 媒体）
 *
 * 背景（真机探针 2026-12）：QQ 的两个参数**正交**——
 * - `msg_id` —— 这条算**被动回复**（走被动窗口、不耗主动额度/频控）；
 * - `message_reference` —— 客户端**引用回复 UI**（两者同挂 → HTTP 200 且
 *   客户端渲染为引用回复）。
 *
 * 本组锁定的契约：
 * 1. 群聊显式锚点（`replyToIdSource === 'explicit'`）
 *    + 锚点可用 ⇒ 出站请求带 `message_reference.message_id`，值 = 锚点 id；
 * 2. 锚点不可用（未知 id / 过期 / 死锚点）⇒ **不带** `message_reference`
 *    （不能引用一条不存在的消息），降级路径保持现状（主动、无引用）；
 * 3. 插件自己的主回复路径（内部 `sendTextWithQuota`）**不带**引用——
 *    锁死「不改变主回复现有行为」（主回复 = 被动回复但无引用 UI）；
 * 4. 媒体与文本同口径（同一个锚点就带）；隐式锚点 / 私聊目标不带；
 * 5. **媒体的降级三态**（网关层 `sendRichMedia`）：
 *    - `not_dispatched` ⇒ 去掉引用重发一次（媒体本体不丢）；
 *    - `dispatched` ⇒ **不重发**（可能已发出）+ 明确错误日志；
 *    - `unknown` ⇒ **不重发**（结果不明）+ 明确错误日志（不静默丢媒体）。
 *
 * 运行方式: npx tsx tests/message-reference-quote.test.ts
 */
import assert from 'node:assert/strict';
import dnsPromises from 'node:dns/promises';
import {
  clearQuotaCache,
  invalidateMsgIdQuota,
  registerMsgIdWindow,
} from '../src/features/quota-manager.js';

// ── DNS 桩 ──
// 网关的 SSRF 收口会在上传前校验远程媒体地址（`validateRemoteUrl` ⇒ DNS 解析）。
// 本组用例的媒体 URL 是任意外网地址 ⇒ 固定解析到公网 IP，让用例不依赖真实
// DNS（离线 / 慢 DNS 环境会让媒体超时，把用例变成测超时而非测行为）。
(dnsPromises as any).resolve = async () => ['1.1.1.1'];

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
interface MediaCall {
  to: string;
  source: string;
  replyToId?: string;
  messageReference?: { message_id: string };
}

function makeAdapter() {
  const textCalls: TextCall[] = [];
  const mediaCalls: MediaCall[] = [];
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
    sendMedia: async (params: any) => {
      mediaCalls.push({
        to: params.to,
        source: params.source,
        replyToId: params.replyToId,
        messageReference: params.messageReference,
      });
      return { messageId: `media-${mediaCalls.length}` };
    },
  });
  return { outbound, textCalls, mediaCalls };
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

group('群聊显式锚点+ 锚点可用 ⇒ 带 message_reference');

await test('显式锚点 + 群目标 ⇒ 出站带 message_reference.message_id == 锚点 id', async () => {
  clearQuotaCache();
  registerLiveAnchor('ANCHOR-1');
  const { outbound, textCalls } = makeAdapter();

  await (outbound as any).sendText({
    ...GROUP_CTX,
    text: '群里发言',
    replyToId: 'ANCHOR-1',
    replyToIdSource: 'explicit',
  });

  assert.equal(textCalls.length, 1);
  assert.deepEqual(
    textCalls[0]!.messageReference,
    { message_id: 'ANCHOR-1' },
    '引用目标必须等于显式指定的消息 ID',
  );
  assert.equal(textCalls[0]!.replyToId, 'ANCHOR-1', '被动锚点仍照常透传（msg_id）');
});

await test('显式锚点 + 群目标 ⇒ sendMedia 同样带引用（媒体与文本同口径）', async () => {
  clearQuotaCache();
  registerLiveAnchor('ANCHOR-2');
  const { outbound, mediaCalls, textCalls } = makeAdapter();

  await (outbound as any).sendMedia({
    ...GROUP_CTX,
    mediaUrl: 'https://example.com/a.png',
    text: '图',
    replyToId: 'ANCHOR-2',
    replyToIdSource: 'explicit',
  });

  assert.equal(mediaCalls.length, 1);
  assert.deepEqual(mediaCalls[0]!.messageReference, { message_id: 'ANCHOR-2' });
  assert.equal(mediaCalls[0]!.replyToId, 'ANCHOR-2');
  assert.deepEqual(textCalls[0]!.messageReference, { message_id: 'ANCHOR-2' });
});

await test('显式锚点 + 群目标 ⇒ sendPayload 的媒体与正文都带同一个引用', async () => {
  clearQuotaCache();
  registerLiveAnchor('ANCHOR-3');
  const { outbound, textCalls, mediaCalls } = makeAdapter();

  await (outbound as any).sendPayload({
    ...GROUP_CTX,
    text: '正文',
    replyToId: 'ANCHOR-3',
    replyToIdSource: 'explicit',
    payload: {
      text: '正文',
      mediaUrls: ['https://example.com/a.png'],
    },
  });

  assert.equal(mediaCalls.length, 1);
  assert.equal(textCalls.length, 1);
  assert.deepEqual(mediaCalls[0]!.messageReference, { message_id: 'ANCHOR-3' });
  assert.deepEqual(textCalls[0]!.messageReference, { message_id: 'ANCHOR-3' });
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
    replyToIdSource: 'explicit',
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
    replyToIdSource: 'explicit',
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
    replyToIdSource: 'explicit',
  });

  assert.equal(textCalls[0]!.messageReference, undefined, '死锚点 ⇒ 不得引用');
  assert.equal(textCalls[0]!.replyToId, undefined);
});

await test('媒体路径：锚点不可用 ⇒ 媒体也不带引用', async () => {
  clearQuotaCache();
  const { outbound, mediaCalls } = makeAdapter();

  await (outbound as any).sendMedia({
    ...GROUP_CTX,
    mediaUrl: 'https://example.com/a.png',
    replyToId: 'UNKNOWN-ANCHOR-2',
    replyToIdSource: 'explicit',
  });

  assert.equal(mediaCalls[0]!.messageReference, undefined);
});

group('隐式锚点 / 无来源 / 私聊 ⇒ 不带引用');

await test('群合批后接前一人的话，末条隐式锚点只用于被动发送', async () => {
  clearQuotaCache();
  registerLiveAnchor('LI-HOTPOT');
  registerLiveAnchor('WANG-LAST');
  const { outbound, textCalls, mediaCalls } = makeAdapter();
  const ctx = {
    ...GROUP_CTX,
    text: '我也觉得火锅不错！',
    replyToId: 'WANG-LAST',
    replyToIdSource: 'implicit',
  } as const;
  const mediaUrl = 'https://example.com/a.png';
  await outbound.sendText(ctx);
  await outbound.sendMedia({ ...ctx, mediaUrl });
  await outbound.sendPayload({ ...ctx, payload: { text: ctx.text, mediaUrls: [mediaUrl] } });
  assert.equal(textCalls.length, 3);
  assert.equal(mediaCalls.length, 2);
  for (const call of [...textCalls, ...mediaCalls]) {
    assert.equal(call.replyToId, 'WANG-LAST');
    assert.equal(call.messageReference, undefined);
  }

  await outbound.sendText({ ...ctx, replyToId: 'LI-HOTPOT', replyToIdSource: 'explicit' });
  assert.deepEqual(textCalls[3]!.messageReference, { message_id: 'LI-HOTPOT' });
});

await test('无锚点来源（框架直发 / cron announce）⇒ 不带引用', async () => {
  clearQuotaCache();
  registerLiveAnchor('SOME-ANCHOR');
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
    replyToIdSource: 'explicit',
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
    replyToIdSource: 'explicit',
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
  const logs: Array<{ level: string; message: string }> = [];
  const account: any = {
    accountId: 'gwref',
    appId: 'x',
    markdownSupport: true,
    config: {},
  };
  const gw: any = Object.create(QQBotGateway.prototype);
  gw.account = account;
  gw.log = {
    debug: (m: string) => { logs.push({ level: 'debug', message: m }); },
    info: (m: string) => { logs.push({ level: 'info', message: m }); },
    warn: (m: string) => { logs.push({ level: 'warn', message: m }); },
    error: (m: string) => { logs.push({ level: 'error', message: m }); },
  };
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
  return { gw, recorded, logs };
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

// ── 6. 网关层：媒体 + 引用 ──

group('网关层：媒体 + 引用（uploadMedia → bot.send msg_type=7）');

await test('媒体 + 引用 ⇒ 上传后走 bot.send（msg_type=7 + media + 引用）', async () => {
  clearQuotaCache();
  const { gw, recorded } = makeGateway();
  await gw.sendMedia(
    { scope: 'group', targetId: 'G1' },
    'https://example.com/a.png',
    { msgId: 'ANCHOR-GW-3', messageReference: { message_id: 'ANCHOR-GW-3' } },
  );

  const upload = recorded.find((r) => r.kind === 'uploadMedia');
  const send = recorded.find((r) => r.kind === 'send');
  assert.ok(upload, '应先上传拿 file_info');
  assert.ok(send, '再用 bot.send 下发富媒体消息');
  assert.deepEqual(send!.media, { file_info: 'FILE_INFO' });
  assert.deepEqual(send!.messageReference, { message_id: 'ANCHOR-GW-3' });
  assert.equal(send!.target.msgId, 'ANCHOR-GW-3');
});

await test('媒体不带引用 ⇒ 仍走 SDK 的 bot.sendMedia（现状不变）', async () => {
  clearQuotaCache();
  const { gw, recorded } = makeGateway();
  await gw.sendMedia({ scope: 'group', targetId: 'G1' }, 'https://example.com/a.png', {
    msgId: 'ANCHOR-GW-4',
  });

  assert.ok(recorded.some((r) => r.kind === 'sendMedia'), '无引用时保持原路径');
  assert.ok(!recorded.some((r) => r.kind === 'send'), '无引用时不得走 bot.send 分支');
});

// ── 7. 媒体降级三态（兜底缺口修复）──

group('媒体 + 引用发送失败 ⇒ 按「消息是否确定未创建」分档降级');

/** 造一个网关桩：bot.send 抛指定错误，bot.sendMedia 记录（重发）。 */
function makeFailingMediaGateway(sendError: () => Error) {
  const recorded: RecordedSend[] = [];
  const logs: Array<{ level: string; message: string }> = [];
  const account: any = { accountId: 'gwref', appId: 'x', markdownSupport: true, config: {} };
  const gw: any = Object.create(QQBotGateway.prototype);
  gw.account = account;
  gw.log = {
    debug: (m: string) => { logs.push({ level: 'debug', message: m }); },
    info: (m: string) => { logs.push({ level: 'info', message: m }); },
    warn: (m: string) => { logs.push({ level: 'warn', message: m }); },
    error: (m: string) => { logs.push({ level: 'error', message: m }); },
  };
  gw.textTimeout = 5_000;
  gw.mediaTimeout = 5_000;
  let sendAttempts = 0;
  gw.bot = {
    send: async (opts: any) => {
      sendAttempts++;
      recorded.push({ kind: 'send', target: opts.target, messageReference: opts.messageReference });
      throw sendError();
    },
    sendMedia: async (params: any) => {
      recorded.push({ kind: 'sendMedia', target: params.target });
      return { message: { id: 'media-ok', timestamp: Date.now() } };
    },
    uploadMedia: async () => ({ file_info: 'FILE_INFO', ttl: 60 }),
  };
  return { gw, recorded, logs, sendAttempts: () => sendAttempts };
}

await test('媒体业务拒绝不去掉引用重发', async () => {
  clearQuotaCache();
  const { ApiError } = await import('@tencent-connect/qqbot-nodejs');
  const err = new ApiError('rejected', 400, '/v2/groups/G1/messages', 40034105);
  const { gw, recorded } = makeFailingMediaGateway(() => err);
  await assert.rejects(gw.sendMedia({ scope: 'group', targetId: 'G1' }, 'https://example.com/a.png', {
    msgId: 'ANCHOR-GW-5',
    messageReference: { message_id: 'ANCHOR-GW-5' },
  }), (e: unknown) => e === err);
  assert.equal(recorded.filter(r => r.kind === 'send').length, 1);
  assert.ok(!recorded.some(r => r.kind === 'sendMedia'));
});

await test('媒体 + 引用被平台判定已发出（dispatched）⇒ 不重发 + 明确错误日志', async () => {
  clearQuotaCache();
  const { ApiError } = await import('@tencent-connect/qqbot-nodejs');
  const { gw, recorded, logs } = makeFailingMediaGateway(
    // 40054005「消息被去重」= 平台已创建该 msg_seq 对应的消息 ⇒ 已发出
    () => new ApiError('dedup', 400, '/v2/groups/G1/messages', 40054005, '消息被去重'),
  );

  await assert.rejects(
    () => gw.sendMedia({ scope: 'group', targetId: 'G1' }, 'https://example.com/a.png', {
      msgId: 'ANCHOR-GW-6',
      messageReference: { message_id: 'ANCHOR-GW-6' },
    }),
    'dispatched ⇒ 原错误上抛（不吞）',
  );

  assert.ok(
    !recorded.some((r) => r.kind === 'sendMedia'),
    'dispatched ⇒ 绝不重发（重发 = 用户收到两条）',
  );
  const errLogs = logs.filter((l) => l.level === 'error');
  assert.ok(errLogs.length > 0, 'dispatched ⇒ 必须留下可定位的错误日志');
  assert.match(errLogs.map((l) => l.message).join('\n'), /dispatched|duplicate/i);
});

await test('媒体 + 引用结果不明（unknown）⇒ 不重发 + 明确错误日志（不静默丢媒体）', async () => {
  clearQuotaCache();
  const { ApiError } = await import('@tencent-connect/qqbot-nodejs');
  const { gw, recorded, logs } = makeFailingMediaGateway(
    // 5xx ⇒ 结果不明（消息可能已在平台侧创建）
    () => new ApiError('server error', 500, '/v2/groups/G1/messages'),
  );

  await assert.rejects(
    () => gw.sendMedia({ scope: 'group', targetId: 'G1' }, 'https://example.com/a.png', {
      msgId: 'ANCHOR-GW-7',
      messageReference: { message_id: 'ANCHOR-GW-7' },
    }),
    'unknown ⇒ 原错误上抛（不吞）',
  );

  assert.ok(
    !recorded.some((r) => r.kind === 'sendMedia'),
    'unknown ⇒ 保守不重发（可能已发出）',
  );
  const errLogs = logs.filter((l) => l.level === 'error');
  assert.ok(errLogs.length > 0, 'unknown ⇒ 必须留下可定位的错误日志（媒体不得静默消失）');
  assert.match(errLogs.map((l) => l.message).join('\n'), /unknown/i);
});

await test('媒体 + 引用：上传失败 ⇒ 消息根本没创建 ⇒ 去掉引用重发一次', async () => {
  clearQuotaCache();
  const recorded: RecordedSend[] = [];
  const account: any = { accountId: 'gwref', appId: 'x', markdownSupport: true, config: {} };
  const gw: any = Object.create(QQBotGateway.prototype);
  gw.account = account;
  gw.log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
  gw.textTimeout = 5_000;
  gw.mediaTimeout = 5_000;
  gw.bot = {
    send: async (opts: any) => {
      recorded.push({ kind: 'send', target: opts.target, messageReference: opts.messageReference });
      return { id: 'out-1', timestamp: Date.now() };
    },
    sendMedia: async (params: any) => {
      recorded.push({ kind: 'sendMedia', target: params.target });
      return { message: { id: 'media-ok', timestamp: Date.now() } };
    },
    uploadMedia: async () => { throw new Error('upload failed'); },
  };

  const result = await gw.sendMedia({ scope: 'group', targetId: 'G1' }, 'https://example.com/a.png', {
    msgId: 'ANCHOR-GW-8',
    messageReference: { message_id: 'ANCHOR-GW-8' },
  });

  assert.ok(recorded.some((r) => r.kind === 'sendMedia'), '上传失败 ⇒ 回退到不带引用的 sendMedia');
  assert.ok(!recorded.some((r) => r.kind === 'send'), '上传失败 ⇒ 不该下发 bot.send');
  assert.equal(result.id, 'media-ok', '降级重发成功即视为送达');
});

// ── 结果 ──

console.log(`\n通过 ${passed} / 失败 ${failed}`);
if (failed > 0) {
  console.error('失败用例：\n' + failedTests.map((t) => `  - ${t}`).join('\n'));
  process.exitCode = 1;
}
