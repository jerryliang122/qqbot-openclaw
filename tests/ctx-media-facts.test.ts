/**
 * ctx-builder media facts 单元测试
 *
 * 锁定正规媒体通道协议：全部附件（图片/语音/文件）按原始顺序映射为
 * core ChannelInboundMediaInput 形状（path / url / contentType / kind / transcribed），
 * 字段名必须是 path（不是 localPath），语音转写成功时带 transcribed: true。
 *
 * 运行方式:  npx tsx tests/ctx-media-facts.test.ts
 */
import assert from 'node:assert';
import { buildCtxPayload } from '../src/dispatch/ctx-builder.js';

// ── 测试基础设施 ──────────────────────────────────────────

let passed = 0;
let failed = 0;
const failedTests: string[] = [];

function test(name: string, fn: () => void) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`  ✗ ${name}\n    ${msg}`);
    failed++;
    failedTests.push(name);
  }
}

// ── 最小可用 mock ─────────────────────────────────────────

/** identity buildInboundContext：原样返回入参，便于断言传给 core 的字段 */
const adapters = {
  buildInboundContext: (params: Record<string, unknown>) => params,
} as never;

/**
 * mock 的 `processedAttachments` **刻意带上已被生产代码删除的三个旧平行数组**
 * （`localMediaPaths` / `localMediaTypes` / `remoteMediaUrls`）。
 *
 * 为什么必须带：反向锁要挡住的是「遗留字段投影」的**回潮**，而基线代码的形态
 * 是**条件投影**（`...(processed?.localMediaPaths?.length ? { MediaPaths: ... } : {})`）——
 * 若 mock 不带这些数组，条件恒为 falsy，投影分支根本不会进，回潮会**静默通过**
 * （实测：基线原代码在不带这些数组的 mock 下该用例仍绿）。
 */
function buildProcessedAttachments(processedMedia: unknown) {
  const media = Array.isArray(processedMedia) ? (processedMedia as Array<Record<string, unknown>>) : [];
  const withLocal = media.filter((m) => typeof m.localPath === 'string');
  return {
    media: processedMedia,
    localMediaPaths: withLocal.map((m) => m.localPath as string),
    localMediaTypes: withLocal.map((m) => m.contentType as string),
    remoteMediaUrls: media.filter((m) => typeof m.remoteUrl === 'string').map((m) => m.remoteUrl as string),
  };
}

function buildPayload(processedMedia: unknown, extraProcessed: Record<string, unknown> = {}) {
  const ctx = {
    state: { processedAttachments: { ...buildProcessedAttachments(processedMedia), ...extraProcessed } },
    signal: undefined,
  } as never;
  const msg = {
    replyTarget: { scope: 'c2c', targetId: 'user-1' },
    senderId: 'user-1',
    senderName: 'Alice',
    messageId: 'msg-1',
    content: 'hello',
    timestamp: '2026-08-17T00:00:00Z',
  } as never;
  const envelope = {
    targetId: 'qqbot:c2c:user-1',
    chatScope: 'direct',
    senderId: 'user-1',
    senderName: 'Alice',
    messageId: 'msg-1',
  } as never;
  const route = { sessionKey: 'qqbot:default:user-1', accountId: 'default' };
  return buildCtxPayload({
    assembled: { webBody: 'hi', agentBody: 'hi', rawBody: 'hello' },
    envelope,
    route,
    msg,
    ctx,
    adapters,
  });
}

// ── 用例 ──────────────────────────────────────────────────

console.log('\n=== media facts 正规通道映射 ===');

test('图片 + 文件 + 语音：全部附件按原始顺序映射，字段名为 path', () => {
  const payload = buildPayload([
    { kind: 'image', localPath: '/tmp/a.jpg', contentType: 'image/png' },
    { kind: 'document', localPath: '/tmp/doc.pdf', contentType: 'application/pdf', filename: 'doc.pdf' },
    { kind: 'audio', localPath: '/tmp/v.wav', contentType: 'audio/wav', transcribed: true },
  ]);
  const media = payload.media as Array<Record<string, unknown>>;
  assert.equal(media.length, 3);
  // 归一化交给官方原语（toInboundMediaFacts）——键集是官方 MediaFact 形状，
  // 断言逐字段而非整对象相等（官方输出含 fileName/sizeBytes/messageId 等键）。
  assert.equal(media[0].kind, 'image');
  assert.equal(media[0].path, '/tmp/a.jpg');
  assert.equal(media[0].url, '/tmp/a.jpg');
  assert.equal(media[0].contentType, 'image/png');
  assert.equal(media[1].kind, 'document');
  assert.equal(media[1].path, '/tmp/doc.pdf');
  assert.equal(media[1].url, '/tmp/doc.pdf');
  assert.equal(media[1].contentType, 'application/pdf');
  assert.equal(media[1].fileName, 'doc.pdf');
  assert.equal(media[2].kind, 'audio');
  assert.equal(media[2].path, '/tmp/v.wav');
  assert.equal(media[2].url, '/tmp/v.wav');
  assert.equal(media[2].contentType, 'audio/wav');
  assert.equal(media[2].transcribed, true);
  // 绝不能再出现 localPath 字段（core 不识别）
  assert.ok(!('localPath' in media[0]));
});

test('无本地文件的附件回退到 remoteUrl（只有 url，无 path）', () => {
  const payload = buildPayload([
    { kind: 'image', remoteUrl: 'https://example.multimedia.qq.com.cn/i.jpg', contentType: 'image/jpeg' },
  ]);
  const media = payload.media as Array<Record<string, unknown>>;
  assert.equal(media[0].kind, 'image');
  assert.equal(media[0].url, 'https://example.multimedia.qq.com.cn/i.jpg');
  assert.equal(media[0].path, undefined);
  assert.equal(media[0].contentType, 'image/jpeg');
});

test('语音转写失败（fallback）时 transcribed 为 false', () => {
  const payload = buildPayload([
    { kind: 'audio', localPath: '/tmp/v.wav', contentType: 'audio/wav', transcribed: false },
  ]);
  const media = payload.media as Array<Record<string, unknown>>;
  assert.equal(media[0].transcribed, false);
});

test('不再投影遗留 Media* 兼容字段（已过 removeAfter，且与 facts 下标不同源）', () => {
  const media = [{ kind: 'image', localPath: '/tmp/a.jpg', contentType: 'image/png' }];

  // 锁的前提自检：fixture 必须真的带着旧平行数组，否则「条件投影」形态的
  // 回潮（基线原代码）条件恒为 falsy，用例会误报通过（见上方注释）。
  const fixture = buildProcessedAttachments(media);
  assert.deepEqual(fixture.localMediaPaths, ['/tmp/a.jpg']);
  assert.deepEqual(fixture.localMediaTypes, ['image/png']);

  const payload = buildPayload(media);
  for (const key of ['MediaPath', 'MediaPaths', 'MediaType', 'MediaTypes', 'MediaUrl', 'MediaUrls']) {
    assert.ok(!(key in payload), `ctxPayload 不应再携带遗留字段 ${key}`);
    assert.ok(!(key in (payload.extra as Record<string, unknown>)), `extra 不应再携带遗留字段 ${key}`);
  }
});

test('无附件时 media 为 undefined', () => {
  const payload = buildPayload([]);
  assert.equal(payload.media, undefined);
});

test('processedAttachments 缺失（纯文本消息）时 media 为 undefined 且不抛错', () => {
  const payload = buildPayload(undefined);
  assert.equal(payload.media, undefined);
});

// ── 汇总 ──────────────────────────────────────────────────

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.error(`FAILED: ${failedTests.join(', ')}`);
  process.exit(1);
}
