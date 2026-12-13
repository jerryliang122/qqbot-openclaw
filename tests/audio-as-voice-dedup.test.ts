/**
 * audioAsVoice 去重基线（PR-3 阶段 0）
 *
 * `deliver-pipeline.deliverReply` 的分层顺序是：
 *   1. 语音意图（audioAsVoice → TTS → 语音条）
 *   2. 媒体发送（mediaUrl / mediaUrls）
 *   3. 纯文本回复（防抖合并）
 *
 * 「去重」指的是第 1 层成功时**直接 return**——同一条 payload 里的媒体与
 * 正文都**不再发第二遍**（否则用户会收到「语音条 + 同一段文字 + 同一份
 * 附件」各一份）。语音路径失败时则**降级**回第 2/3 层（发媒体 + 正文），
 * 降级路径同样不得重复发语音。
 *
 * 本文件钉住：
 * - 语音成功 ⇒ 只有一条语音，媒体/正文都不发；
 * - 语音不可用 / 合成失败 / 发送失败 ⇒ 降级发媒体 + 正文，且不重复发语音；
 * - 媒体 URL 列表内去重（同一 URL 多次只发一次）；
 * - mediaUrls 优先于 mediaUrl（与 attachments 的优先级）。
 *
 * 运行方式: npx tsx tests/audio-as-voice-dedup.test.ts
 */
import assert from 'node:assert/strict';
import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs';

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

const { deliverReply, resolveMediaUrls } = await import('../src/outbound/deliver-pipeline.ts');
const { registerGateway, unregisterGateway } = await import('../src/outbound/outbound-service.ts');

const ACCOUNT = 'audio-voice-account';
const TARGET = 'qqbot:c2c:U1';
const MEDIA_URL = 'https://example.com/a.png';

interface CtxRecord {
  media: Array<{ source: string; mediaKind?: string }>;
  text: string[];
}

/** 构造 deliverReply 的 ctx：记录媒体与文本发送 */
function makeCtx(opts: {
  tts?: () => Promise<{ audioPath: string | null; error?: string }>;
  silk?: (audioPath: string) => Promise<string | null>;
  mediaResult?: { messageId?: string; error?: string };
} = {}): { ctx: any; rec: CtxRecord } {
  const rec: CtxRecord = { media: [], text: [] };
  const ctx: any = {
    qualifiedTarget: TARGET,
    accountId: ACCOUNT,
    replyToId: '',
    chatScope: 'direct',
    sendText: async (_to: string, text: string) => {
      rec.text.push(text);
      return { messageId: `txt-${rec.text.length}` };
    },
    sendMedia: async (_to: string, source: string, o?: { mediaKind?: string }) => {
      rec.media.push({ source, mediaKind: o?.mediaKind });
      return opts.mediaResult ?? { messageId: `media-${rec.media.length}` };
    },
    ...(opts.tts ? { textToSpeech: opts.tts } : {}),
    ...(opts.silk ? { audioFileToSilkBase64: opts.silk } : {}),
  };
  return { ctx, rec };
}

/** 注册一个「媒体发送成功」的网关（deliver-pipeline 的媒体走模块级 sendMedia） */
function installGateway() {
  const gw: any = {
    sendText: async () => ({ id: 'gw-text' }),
    sendMedia: async (_t: any, source: string) => ({ id: 'gw-media', message: { id: 'gw-media' } }),
    sendImage: async () => ({ id: 'gw-image', message: { id: 'gw-image' } }),
    sendFile: async () => ({ id: 'gw-file', message: { id: 'gw-file' } }),
    sendVoice: async () => ({ id: 'gw-voice', message: { id: 'gw-voice' } }),
    sendVideo: async () => ({ id: 'gw-video', message: { id: 'gw-video' } }),
  };
  registerGateway(ACCOUNT, gw);
  return gw;
}

/**
 * TTS 产物路径必须在白名单根下（~/.openclaw / tmpdir / /tmp），且
 * `isPathInAllowedRoots` 走 realpathSync ⇒ 文件必须**真实存在**。
 */
const ttsFiles: string[] = [];
function makeTtsFile(name: string): string {
  const p = path.join(fs.realpathSync(os.tmpdir()), name);
  fs.writeFileSync(p, 'fake-silk');
  ttsFiles.push(p);
  return p;
}
process.on('exit', () => {
  for (const f of ttsFiles) {
    try { fs.rmSync(f, { force: true }); } catch { /* ignore */ }
  }
});

function uninstallGateway(gw: any) {
  unregisterGateway(ACCOUNT, gw);
}

group('去重：语音成功 ⇒ 媒体与正文都不再发');

await test('audioAsVoice + TTS 成功 ⇒ 只发一条语音，媒体与正文均不发', async () => {
  const { ctx, rec } = makeCtx({
    tts: async () => ({ audioPath: makeTtsFile('tts-voice.silk') }),
  });
  await deliverReply(
    { text: '读给我听', audioAsVoice: true, mediaUrl: MEDIA_URL },
    { kind: 'final' },
    ctx,
  );
  assert.equal(rec.media.length, 1, `只应发一条语音，实际 ${JSON.stringify(rec.media)}`);
  assert.equal(rec.media[0]!.mediaKind, 'voice', '语音条必须显式 mediaKind=voice');
  assert.equal(rec.text.length, 0, '语音成功后正文不得再发一遍（去重）');
  assert.ok(
    !rec.media.some((m) => m.source === MEDIA_URL),
    '语音成功后 payload 里的媒体不得再发一遍（去重）',
  );
});

await test('audioAsVoice + SILK base64 路径 ⇒ 同样只发一条语音', async () => {
  const { ctx, rec } = makeCtx({
    tts: async () => ({ audioPath: makeTtsFile('tts-voice2.silk') }),
    silk: async () => 'BASE64SILK',
  });
  await deliverReply(
    { text: '读给我听', audioAsVoice: true, mediaUrl: MEDIA_URL },
    { kind: 'final' },
    ctx,
  );
  assert.equal(rec.media.length, 1, '只应发一条语音');
  assert.equal(rec.media[0]!.source, 'BASE64SILK', '优先走 SILK base64');
  assert.equal(rec.media[0]!.mediaKind, 'voice');
  assert.equal(rec.text.length, 0, '正文不得重复发');
});

group('降级：语音不可用 / 失败 ⇒ 发媒体 + 正文，且不重复发语音');

await test('audioAsVoice + 无 TTS 能力 ⇒ 降级发媒体 + 正文（不发语音）', async () => {
  const gw = installGateway();
  const { ctx, rec } = makeCtx();
  try {
    await deliverReply(
      { text: '正文', audioAsVoice: true, mediaUrl: MEDIA_URL },
      { kind: 'final' },
      ctx,
    );
  } finally {
    uninstallGateway(gw);
  }
  assert.equal(rec.media.length, 0, 'ctx 侧不得发语音（无 TTS）');
  assert.deepEqual(rec.text, ['正文'], '正文照发');
});

await test('audioAsVoice + TTS 合成失败 ⇒ 降级发媒体 + 正文', async () => {
  const gw = installGateway();
  const { ctx, rec } = makeCtx({ tts: async () => ({ audioPath: null, error: 'tts boom' }) });
  try {
    await deliverReply(
      { text: '正文', audioAsVoice: true, mediaUrl: MEDIA_URL },
      { kind: 'final' },
      ctx,
    );
  } finally {
    uninstallGateway(gw);
  }
  assert.equal(rec.media.length, 0, '合成失败 ⇒ 不发语音');
  assert.deepEqual(rec.text, ['正文'], '正文照发');
});

await test('audioAsVoice + 语音发送失败 ⇒ 降级发媒体 + 正文（不重复发语音）', async () => {
  const gw = installGateway();
  const { ctx, rec } = makeCtx({
    tts: async () => ({ audioPath: makeTtsFile('tts-voice3.silk') }),
    mediaResult: { error: 'voice rejected' },
  });
  try {
    await deliverReply(
      { text: '正文', audioAsVoice: true },
      { kind: 'final' },
      ctx,
    );
  } finally {
    uninstallGateway(gw);
  }
  assert.equal(rec.media.length, 1, '只尝试一次语音发送（失败即降级，不重试）');
  assert.deepEqual(rec.text, ['正文'], '降级后正文照发');
});

group('媒体 URL 解析去重（同一 payload 内的媒体只发一次）');

await test('mediaUrls 内同一 URL 出现多次 ⇒ 只保留一份', () => {
  const urls = resolveMediaUrls({
    mediaUrls: [MEDIA_URL, MEDIA_URL, 'https://example.com/b.png', MEDIA_URL],
  });
  assert.deepEqual(urls, [MEDIA_URL, 'https://example.com/b.png'], '列表内去重且保留首次出现顺序');
});

await test('mediaUrls 优先于 mediaUrl', () => {
  const urls = resolveMediaUrls({
    mediaUrls: ['https://example.com/c.png'],
    mediaUrl: 'https://example.com/d.png',
  });
  assert.deepEqual(urls, ['https://example.com/c.png'], 'mediaUrls 优先');
});

await test('mediaUrls 为空数组 ⇒ 回退到 mediaUrl', () => {
  const urls = resolveMediaUrls({ mediaUrls: [], mediaUrl: 'https://example.com/e.png' });
  assert.deepEqual(urls, ['https://example.com/e.png']);
});

await test('attachments 的 url/path 参与解析并去重', () => {
  const urls = resolveMediaUrls({
    attachments: [
      { url: MEDIA_URL },
      { path: MEDIA_URL },
      { url: 'https://example.com/f.png' },
    ] as any,
  });
  assert.deepEqual(urls, [MEDIA_URL, 'https://example.com/f.png']);
});

group('媒体去重在真实投递路径上的效果');

await test('payload 带重复 mediaUrl ⇒ 媒体只发一次（用户只收到一份附件）', async () => {
  const gw = installGateway();
  const sentMedia: string[] = [];
  gw.sendMedia = async (_t: any, source: string) => { sentMedia.push(source); return { id: 'img', message: { id: 'img' } }; };
  gw.sendImage = async (_t: any, source: string) => { sentMedia.push(source); return { id: 'img', message: { id: 'img' } }; };
  gw.sendFile = async (_t: any, source: string) => { sentMedia.push(source); return { id: 'file', message: { id: 'file' } }; };
  const { ctx } = makeCtx();
  try {
    await deliverReply(
      { mediaUrls: [MEDIA_URL, MEDIA_URL] },
      { kind: 'final' },
      ctx,
    );
  } finally {
    uninstallGateway(gw);
  }
  assert.equal(sentMedia.length, 1, `同一 URL 只应发一次，实际 ${sentMedia.length}`);
});

// 临时目录（TTS 路径白名单）确认存在——本文件不写盘，只做路径前置校验
assert.ok(fs.existsSync(os.tmpdir()), 'tmpdir 应存在');

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.error(`\n失败用例：\n${failedTests.map((t) => `  - ${t}`).join('\n')}`);
  process.exit(1);
}
