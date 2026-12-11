/**
 * sendPayload 媒体下发测试 — issue #193
 *
 * 背景：sendPayload 此前只读 payload.text 与 channelData（取 keyboard），
 * 完全不看 ctx.mediaUrl / payload.mediaUrls / attachments / audioAsVoice。
 * 而插件自己的 renderPresentation 会给带按钮的 payload 写入
 * channelData.qqbot.keyboard ⇒ 命中 core 的 hasReplyPayloadContent ⇒ core
 * 改走 sendPayload 分支 ⇒ 媒体与语音被静默丢掉，只发出文本 + 按钮。
 *
 * 锁定的契约：
 * 1. keyboard + 媒体的 payload：媒体逐项下发、文本 + 按钮随后发出（媒体先行）。
 * 2. audioAsVoice → 显式 mediaKind:'voice'（语音气泡；无扩展名音频不再误判文件）。
 * 3. 媒体失败不抛错：既有「媒体失败提示」口径回告，正文照发。
 * 4. 无按钮且无媒体 → 普通文本路径（行为不变，sendMedia 不被调用）。
 * 5. keyboard 且无媒体 → 行为不变（原路径）。
 * 6. 无按钮但有媒体（audioAsVoice 场景）→ 媒体 + 正文照发。
 * 7. 媒体解析与默认路径同源：mediaUrls → mediaUrl → attachments。
 *
 * 运行方式: npx tsx tests/outbound-payload-media.test.ts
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

const { createQQBotChannelOutbound } = await import('../src/outbound-adapter.ts');

// ── 桩 ──

interface TextCall {
  to: string;
  text: string;
  keyboard?: unknown;
  replyToId?: string;
}
interface MediaCall {
  to: string;
  source: string;
  mediaKind?: string;
  replyToId?: string;
}

function makeAdapter(opts?: { failMediaUrls?: Set<string> }) {
  const textCalls: TextCall[] = [];
  const mediaCalls: MediaCall[] = [];
  const outbound = createQQBotChannelOutbound({
    sendText: async (params: any) => {
      textCalls.push({ to: params.to, text: params.text, keyboard: params.keyboard, replyToId: params.replyToId });
      return { messageId: `text-${textCalls.length}` };
    },
    sendMedia: async (params: any) => {
      mediaCalls.push({ to: params.to, source: params.source, mediaKind: params.mediaKind, replyToId: params.replyToId });
      if (opts?.failMediaUrls?.has(params.source)) {
        return { error: 'media upload failed' };
      }
      return { messageId: `media-${mediaCalls.length}` };
    },
  });
  return { outbound, textCalls, mediaCalls };
}

const KEYBOARD = {
  content: {
    rows: [{ buttons: [{ id: 'b1', label: '点我', type: 0, data: 'x' }] }],
  },
};

const BASE_CTX = {
  to: 'qqbot:c2c:USER1',
  accountId: 'default',
  cfg: {} as any,
  replyToId: 'MSG_IN',
};

// ── 1. 核心 bug 场景：keyboard + 媒体 ──

group('#193 核心场景：keyboard + 媒体的 payload 不再丢媒体');

await test('keyboard + mediaUrls：媒体逐项下发，文本 + keyboard 随后发出（媒体先行）', async () => {
  const { outbound, textCalls, mediaCalls } = makeAdapter();
  const result = await (outbound as any).sendPayload({
    ...BASE_CTX,
    payload: {
      text: '审批结果如下',
      mediaUrls: ['https://example.com/a.png', 'https://example.com/b.png'],
      channelData: { qqbot: { keyboard: KEYBOARD } },
    },
  });
  assert.equal(mediaCalls.length, 2, `两个媒体都应下发（实际 ${mediaCalls.length}）`);
  assert.deepEqual(mediaCalls.map((c) => c.source), ['https://example.com/a.png', 'https://example.com/b.png']);
  assert.equal(textCalls.length, 1, '正文一条');
  assert.equal(textCalls[0].text, '审批结果如下');
  assert.deepEqual(textCalls[0].keyboard, KEYBOARD, 'keyboard 原样透传');
  assert.ok(result.messageId, '返回主 messageId');
});

await test('keyboard + 单媒体（ctx.mediaUrl 形态）：媒体下发 + 文本', async () => {
  const { outbound, textCalls, mediaCalls } = makeAdapter();
  await (outbound as any).sendPayload({
    ...BASE_CTX,
    mediaUrl: 'https://example.com/single.png',
    payload: {
      text: '图文回复',
      channelData: { qqbot: { keyboard: KEYBOARD } },
    },
  });
  assert.equal(mediaCalls.length, 1);
  assert.equal(mediaCalls[0].source, 'https://example.com/single.png');
  assert.equal(textCalls.length, 1);
  assert.equal(textCalls[0].text, '图文回复');
});

await test('媒体从 attachments 解析（默认路径同源口径）', async () => {
  const { outbound, mediaCalls } = makeAdapter();
  await (outbound as any).sendPayload({
    ...BASE_CTX,
    payload: {
      text: '附件',
      attachments: [{ url: 'https://example.com/att-1.png' }, { path: '/tmp/outbound/att-2.png' }],
      channelData: { qqbot: { keyboard: KEYBOARD } },
    },
  });
  assert.deepEqual(mediaCalls.map((c) => c.source), [
    'https://example.com/att-1.png',
    '/tmp/outbound/att-2.png',
  ]);
});

await test('重复 URL 去重（与 resolveMediaUrls 去重口径一致）', async () => {
  const { outbound, mediaCalls } = makeAdapter();
  await (outbound as any).sendPayload({
    ...BASE_CTX,
    payload: {
      text: '去重',
      mediaUrls: ['https://example.com/same.png', 'https://example.com/same.png'],
      channelData: { qqbot: { keyboard: KEYBOARD } },
    },
  });
  assert.equal(mediaCalls.length, 1, '同一 URL 只发一次');
});

// ── 2. audioAsVoice ──

group('audioAsVoice：显式 mediaKind voice');

await test('payload.audioAsVoice → mediaKind voice（语音气泡）', async () => {
  const { outbound, mediaCalls } = makeAdapter();
  await (outbound as any).sendPayload({
    ...BASE_CTX,
    payload: {
      text: '语音回复',
      mediaUrls: ['https://example.com/tts-audio'], // 无扩展名：此前误判 file
      audioAsVoice: true,
      channelData: { qqbot: { keyboard: KEYBOARD } },
    },
  });
  assert.equal(mediaCalls.length, 1);
  assert.equal(mediaCalls[0].mediaKind, 'voice', 'audioAsVoice 必须显式 voice（无扩展名时不再误判 file）');
});

await test('顶层 ctx.audioAsVoice 回退生效（框架 sendTextMediaPayload 同口径）', async () => {
  const { outbound, mediaCalls } = makeAdapter();
  await (outbound as any).sendPayload({
    ...BASE_CTX,
    audioAsVoice: true,
    payload: {
      text: '语音回复',
      mediaUrls: ['https://example.com/tts-audio'],
      channelData: { qqbot: { keyboard: KEYBOARD } },
    },
  });
  assert.equal(mediaCalls[0].mediaKind, 'voice');
});

await test('无 audioAsVoice 时 mediaKind 不指定（扩展名/MIME 推断口径不变）', async () => {
  const { outbound, mediaCalls } = makeAdapter();
  await (outbound as any).sendPayload({
    ...BASE_CTX,
    payload: {
      text: '图片',
      mediaUrls: ['https://example.com/pic.png'],
      channelData: { qqbot: { keyboard: KEYBOARD } },
    },
  });
  assert.equal(mediaCalls[0].mediaKind, undefined);
});

// ── 3. 失败语义 ──

group('媒体失败：既有口径回告，正文不丢');

await test('部分媒体失败 → formatMediaFailureNotice 回告 + 正文照发', async () => {
  const { outbound, textCalls, mediaCalls } = makeAdapter({
    failMediaUrls: new Set(['https://example.com/bad.png']),
  });
  const result = await (outbound as any).sendPayload({
    ...BASE_CTX,
    payload: {
      text: '正文仍在',
      mediaUrls: ['https://example.com/good.png', 'https://example.com/bad.png'],
      channelData: { qqbot: { keyboard: KEYBOARD } },
    },
  });
  assert.equal(mediaCalls.length, 2, '失败也要逐项尝试');
  const notice = textCalls.find((c) => c.text.includes('媒体发送失败'));
  assert.ok(notice, '应有失败提示');
  assert.match(notice!.text, /1\/2 个媒体发送失败/);
  const body = textCalls.find((c) => c.text === '正文仍在');
  assert.ok(body, '正文不得因媒体失败而丢失');
  assert.deepEqual(body!.keyboard, KEYBOARD);
  assert.ok(result.messageId, '正文成功 ⇒ 仍有主 id');
});

await test('全部媒体失败 → 全量失败提示', async () => {
  const { outbound, textCalls } = makeAdapter({
    failMediaUrls: new Set(['https://example.com/x.png']),
  });
  await (outbound as any).sendPayload({
    ...BASE_CTX,
    payload: {
      text: '正文',
      mediaUrls: ['https://example.com/x.png'],
      channelData: { qqbot: { keyboard: KEYBOARD } },
    },
  });
  const notice = textCalls.find((c) => c.text.includes('媒体发送失败'));
  assert.ok(notice, '应有失败提示');
  assert.match(notice!.text, /媒体发送失败（1 个）请重试|媒体发送失败（1 个），请重试/);
});

// ── 4. 回归：行为不变的场景 ──

group('回归：无媒体场景行为不变');

await test('keyboard 且无媒体 → 原路径（sendMedia 不被调用）', async () => {
  const { outbound, textCalls, mediaCalls } = makeAdapter();
  const result = await (outbound as any).sendPayload({
    ...BASE_CTX,
    payload: {
      text: '纯按钮',
      channelData: { qqbot: { keyboard: KEYBOARD } },
    },
  });
  assert.equal(mediaCalls.length, 0);
  assert.equal(textCalls.length, 1);
  assert.deepEqual(textCalls[0].keyboard, KEYBOARD);
  assert.ok(result.messageId);
});

await test('无 keyboard 且无媒体 → 普通文本路径（不引入行为差异）', async () => {
  const { outbound, textCalls, mediaCalls } = makeAdapter();
  await (outbound as any).sendPayload({
    ...BASE_CTX,
    payload: { text: '普通文本' },
  });
  assert.equal(mediaCalls.length, 0);
  assert.equal(textCalls.length, 1);
  assert.equal(textCalls[0].keyboard, undefined);
});

await test('无 keyboard 但有媒体（audioAsVoice 持久传输场景）→ 媒体 + 正文照发', async () => {
  const { outbound, textCalls, mediaCalls } = makeAdapter();
  await (outbound as any).sendPayload({
    ...BASE_CTX,
    payload: {
      text: '无按钮图文',
      mediaUrls: ['https://example.com/v.png'],
      audioAsVoice: false,
    },
  });
  assert.equal(mediaCalls.length, 1);
  assert.equal(textCalls.length, 1);
  assert.equal(textCalls[0].keyboard, undefined);
  assert.equal(textCalls[0].text, '无按钮图文');
});

await test('replyToId 透传（锚点感知不变）', async () => {
  const { outbound, textCalls, mediaCalls } = makeAdapter();
  await (outbound as any).sendPayload({
    ...BASE_CTX,
    payload: {
      text: '带锚点',
      mediaUrls: ['https://example.com/a.png'],
      channelData: { qqbot: { keyboard: KEYBOARD } },
    },
  });
  assert.equal(mediaCalls[0].replyToId, 'MSG_IN');
  assert.equal(textCalls[0].replyToId, 'MSG_IN');
});

// ── 汇总 ──

console.log(`\n${passed} passed, ${failed} failed${failedTests.length ? `: ${failedTests.join(', ')}` : ''}`);
if (failed > 0) process.exit(1);
