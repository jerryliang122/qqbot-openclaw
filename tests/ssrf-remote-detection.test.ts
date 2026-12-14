/**
 * 远程 URL 判定 + SSRF 校验守卫
 *
 * 取代原先散落在根 AGENTS.md § Security 与 src/utils/README.md 的散文红线：
 * 「SSRF 守卫已按 protocol + DNS 加固，剩余风险在调用方的『是否远程』前缀
 * 判定（大小写 / 单斜杠 / 前导空格变体可绕过）」。
 *
 * 本文件守三件事：
 * 1. **判定面**——`isRemoteHttpUrl` 对所有已知绕过形态返回 true（大小写 scheme、
 *    单斜杠、反斜杠、前导/尾随空白），对本地路径 / data URL / 纯 base64 返回 false；
 * 2. **校验面**——`validateRemoteUrl` 拒内网 / 链路本地 / 云元数据 / 非 http(s)；
 * 3. **回归面**——源码级 lint：`src/` 下不得再出现 `startsWith('http` 这类前缀
 *    判定（ssrf-guard.ts 自身与显式 `// ssrf-exempt: <理由>` 除外）。散文里那句
 *    「剩余风险在调用方」现在由这条 lint 持续兜住，而不是靠人记得。
 *
 * 守卫有效性：下方「扫描器自检」组用合成违规片段验证它**能红**。
 *
 * 运行方式: npx tsx tests/ssrf-remote-detection.test.ts
 */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRemoteHttpUrl, isReservedAddr, validateRemoteUrl } from '../src/utils/ssrf-guard.js';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SRC = join(ROOT, 'src');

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

// ── 1. 判定面 ──

group('isRemoteHttpUrl — 绕过形态必须判为远程');

const REMOTE_VARIANTS = [
  'http://example.com/a.png',
  'https://example.com/a.png',
  'HTTPS://EXAMPLE.COM/a.png',
  'Http://example.com/a.png',
  'http:/example.com/a.png',
  'https:/example.com/a.png',
  'http:\\\\example.com\\a.png',
  ' https://example.com/a.png',
  '\thttps://example.com/a.png',
  'https://example.com/a.png ',
  'https://user:pw@example.com/a.png',
  'https://127.0.0.1/a.png',
];

for (const v of REMOTE_VARIANTS) {
  await test(`远程形态判 true: ${JSON.stringify(v)}`, () => {
    assert.equal(isRemoteHttpUrl(v), true, `漏判为非远程 ⇒ 绕过 SSRF 校验`);
  });
}

group('isRemoteHttpUrl — 本地 / data / base64 必须判为非远程');

const NON_REMOTE = [
  '',
  '   ',
  '/tmp/a.png',
  './a.png',
  '../a.png',
  '~/a.png',
  'C:\\Users\\a.png',
  '\\\\server\\share\\a.png',
  'file:///tmp/a.png',
  'data:image/png;base64,iVBORw0KGgo=',
  'iVBORw0KGgoAAAANSUhEUg==',
  'a.png',
  '//example.com/a.png',
  'ftp://example.com/a.png',
  'javascript:alert(1)',
];

for (const v of NON_REMOTE) {
  await test(`非远程形态判 false: ${JSON.stringify(v)}`, () => {
    assert.equal(isRemoteHttpUrl(v), false);
  });
}

// ── 2. 校验面 ──

group('validateRemoteUrl — 内网 / 元数据 / 协议');

const BLOCKED = [
  'http://127.0.0.1/a.png',
  'http://localhost/a.png',
  'http://10.0.0.5/a.png',
  'http://192.168.1.1/a.png',
  'http://172.16.0.1/a.png',
  'http://172.31.255.255/a.png',
  'http://169.254.169.254/latest/meta-data/',
  'http://[::1]/a.png',
  'http://0.0.0.0/a.png',
  'ftp://example.com/a.png',
  'file:///etc/passwd',
];

for (const u of BLOCKED) {
  await test(`拦截: ${u}`, async () => {
    await assert.rejects(() => validateRemoteUrl(u));
  });
}

await test('QQ 官方域名白名单免 DNS 直接放行', async () => {
  await validateRemoteUrl('https://multimedia.nt.qq.com/a.png');
  await validateRemoteUrl('https://api.sgroup.qq.com/x');
});

await test('公网 IP 放行', async () => {
  await validateRemoteUrl('https://1.1.1.1/a.png');
});

await test('isReservedAddr 边界：172.15 / 172.32 为公网', () => {
  assert.equal(isReservedAddr('172.15.0.1'), false);
  assert.equal(isReservedAddr('172.32.0.1'), false);
  assert.equal(isReservedAddr('172.16.0.1'), true);
  assert.equal(isReservedAddr('172.31.0.1'), true);
});

// ── 3. 回归面：源码级前缀判定 lint ──

const PREFIX_RE = /startsWith\(\s*['"]https?:/;
const EXEMPT_MARKER = 'ssrf-exempt';
const ALLOWED_FILES = new Set(['ssrf-guard.ts']);

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist') continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (entry.endsWith('.ts') && !entry.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

/**
 * 取出某个方法所在的源码块（从方法签名起，到下一个同缩进的成员定义止）——
 * 源码级断言用。按大括号配平取「方法体」会被参数/返回类型里的 `{` 干扰，
 * 故改用「同缩进下一个成员」切块。
 */
function extractMethodBlock(text: string, signature: string): string {
  const start = text.indexOf(signature);
  if (start < 0) return '';
  const rest = text.slice(start + signature.length);
  const m = rest.match(/\n {2}(?:async |private |public |static |get |set )/);
  const end = m ? start + signature.length + m.index : text.length;
  return text.slice(start, end);
}

function scanPrefixViolations(sources: { rel: string; text: string }[]): string[] {
  const hits: string[] = [];
  for (const { rel, text } of sources) {
    if (ALLOWED_FILES.has(rel.split('/').pop() ?? '')) continue;
    text.split('\n').forEach((line, i) => {
      if (line.includes(EXEMPT_MARKER)) return;
      if (PREFIX_RE.test(line)) hits.push(`${rel}:${i + 1}: ${line.trim().slice(0, 100)}`);
    });
  }
  return hits;
}

group('源码级 lint — 禁止 startsWith(\'http\') 前缀判定');

await test('src/ 下无未豁免的 http 前缀判定', () => {
  const sources = walk(SRC).map((f) => ({
    rel: relative(ROOT, f),
    text: readFileSync(f, 'utf8'),
  }));
  const hits = scanPrefixViolations(sources);
  assert.ok(
    hits.length === 0,
    `发现 ${hits.length} 处前缀判定：\n${hits.map((h) => `  ${h}`).join('\n')}\n` +
      '「是否远程」必须走 src/utils/ssrf-guard.ts 的 isRemoteHttpUrl()；' +
      '确需例外时在该行加 `// ssrf-exempt: <理由>`。',
  );
});

group('扫描器自检（守卫必须能红）');

await test('合成违规片段会被扫出', () => {
  const hits = scanPrefixViolations([
    { rel: 'src/outbound/fake.ts', text: `if (s.startsWith('https://')) return {};` },
  ]);
  assert.equal(hits.length, 1);
});

await test('带 ssrf-exempt 标记的行被放行', () => {
  const hits = scanPrefixViolations([
    {
      rel: 'src/middleware/fake.ts',
      text: `if (!url.startsWith('https://')) return null; // ssrf-exempt: 入站仅接受 https`,
    },
  ]);
  assert.equal(hits.length, 0);
});

await test('ssrf-guard.ts 自身被放行', () => {
  const hits = scanPrefixViolations([
    { rel: 'src/utils/ssrf-guard.ts', text: `if (s.startsWith('http://')) return true;` },
  ]);
  assert.equal(hits.length, 0);
});

// ── 4. 网关收口：远程地址在任何上传/发送之前必须被校验 ──

group('网关 SSRF 收口 — 四个公开发送方法');

const { QQBotGateway } = await import('../src/gateway/qqbot-gateway.ts');
const { SsrfBlockedError, isSsrfBlockedError } = await import('../src/outbound/send-failure.ts');
const { registerGateway, unregisterGateway, sendMedia: sendMediaPublic } =
  await import('../src/outbound/outbound-service.ts');
const { sendMedia: sendMediaModule } = await import('../src/outbound/media-send.ts');
const { registerMsgIdWindow, getQuotaStats, clearQuotaCache } =
  await import('../src/features/quota-manager.ts');
const dnsPromises = (await import('node:dns/promises')).default;

const API_ACCOUNT = 'ssrf-api-account';
const MEDIA_ACCOUNT = 'ssrf-media-account';

interface BotCall { kind: 'send' | 'sendMedia' | 'uploadMedia'; params: any }

/** 网关 mock：记录所有真实落到 SDK 的上传/发送调用 */
function makeGateway() {
  const calls: BotCall[] = [];
  const logs: string[] = [];
  const gw: any = Object.create(QQBotGateway.prototype);
  gw.account = { accountId: 'ssrf-gw', appId: 'x', markdownSupport: true, config: {} };
  gw.log = {
    debug: () => {},
    info: () => {},
    warn: (m: string) => { logs.push(`warn ${m}`); },
    error: (m: string) => { logs.push(`error ${m}`); },
  };
  gw.textTimeout = 5_000;
  gw.mediaTimeout = 5_000;
  gw.bot = {
    send: async (opts: any) => {
      calls.push({ kind: 'send', params: opts });
      return { id: 'sent-1', timestamp: Date.now() };
    },
    sendMedia: async (params: any) => {
      calls.push({ kind: 'sendMedia', params });
      return { message: { id: 'media-1', timestamp: Date.now() } };
    },
    uploadMedia: async (params: any) => {
      calls.push({ kind: 'uploadMedia', params });
      return { file_info: 'fi-1' };
    },
  };
  return { gw, calls, logs };
}

/** 临时替换 DNS 解析（确定性模拟「解析失败」与「解析到内网」） */
async function withDnsResolve<T>(
  impl: (host: string) => Promise<string[]>,
  fn: () => Promise<T>,
): Promise<T> {
  const orig = dnsPromises.resolve;
  (dnsPromises as any).resolve = impl;
  try {
    return await fn();
  } finally {
    (dnsPromises as any).resolve = orig;
  }
}

const GATEWAY_CASES: { name: string; url: string; run: (gw: any) => Promise<unknown> }[] = [
  {
    name: 'sendMedia',
    url: 'http://127.0.0.1/a.png',
    run: (gw) => gw.sendMedia({ scope: 'c2c', targetId: 'U1' }, 'http://127.0.0.1/a.png'),
  },
  {
    name: 'sendVoice',
    url: 'http://10.0.0.5/a.silk',
    run: (gw) => gw.sendVoice({ scope: 'c2c', targetId: 'U1' }, { url: 'http://10.0.0.5/a.silk' }),
  },
  {
    name: 'sendVideo',
    url: 'http://192.168.1.1/a.mp4',
    run: (gw) => gw.sendVideo({ scope: 'c2c', targetId: 'U1' }, 'http://192.168.1.1/a.mp4'),
  },
  {
    name: 'sendFile',
    url: 'http://169.254.169.254/latest/meta-data/',
    run: (gw) => gw.sendFile({ scope: 'c2c', targetId: 'U1' }, 'http://169.254.169.254/latest/meta-data/'),
  },
];

for (const c of GATEWAY_CASES) {
  await test(`${c.name}：远程内网地址被拒且没有发生任何上传/发送`, async () => {
    const { gw, calls, logs } = makeGateway();
    await assert.rejects(
      () => c.run(gw),
      (err: unknown) => {
        assert.ok(isSsrfBlockedError(err), `应抛 SSRF 拦截错误，实际：${String(err)}`);
        return true;
      },
    );
    assert.equal(calls.length, 0, `被拦时不得调用 bot.sendMedia / bot.uploadMedia（实际 ${calls.length} 次）`);
    assert.ok(
      logs.some((l) => l.startsWith('error') && l.includes(c.url)),
      '必须有写明入口与 URL 的可定位错误日志',
    );
  });
}

await test('带引用回复的媒体：被拦且绝不「去掉引用重发」（上传/发送均未发生）', async () => {
  const { gw, calls } = makeGateway();
  await assert.rejects(
    () => gw.sendMedia(
      { scope: 'c2c', targetId: 'U1' },
      'http://10.0.0.1/a.png',
      { messageReference: { message_id: 'M1' } },
    ),
    (err: unknown) => isSsrfBlockedError(err),
  );
  // 校验必须早于「上传失败 ⇒ 去掉引用重发」的 try ⇒ 被拦的地址不会被换个姿势再发一次
  assert.equal(calls.length, 0, '被拦时不得发生 uploadMedia / sendMedia');
});

await test('QQ 官方域名：免 DNS 直接放行（媒体确实发出）', async () => {
  const { gw, calls } = makeGateway();
  const result = await gw.sendMedia(
    { scope: 'c2c', targetId: 'U1' },
    'https://multimedia.nt.qq.com/a.png',
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.kind, 'sendMedia');
  assert.equal(result.id, 'media-1');
});

await test('DNS 解析失败：不拦（只告警）', async () => {
  const { gw, calls } = makeGateway();
  await withDnsResolve(
    async () => { throw new Error('ENOTFOUND simulated'); },
    async () => {
      await gw.sendMedia({ scope: 'c2c', targetId: 'U1' }, 'https://dns-fail.example.com/a.png');
    },
  );
  assert.equal(calls.length, 1, 'DNS 解析失败不得拦截');
});

await test('域名解析到内网地址：被拒且没有发生任何上传/发送', async () => {
  const { gw, calls } = makeGateway();
  await withDnsResolve(
    async () => ['10.1.2.3'],
    async () => {
      await assert.rejects(
        () => gw.sendMedia({ scope: 'c2c', targetId: 'U1' }, 'https://rebind.example.com/a.png'),
        (err: unknown) => isSsrfBlockedError(err),
      );
    },
  );
  assert.equal(calls.length, 0, '被拦时不得调用 bot.sendMedia / bot.uploadMedia');
});

await test('本地路径与 data URL：不受影响（不进远程校验）', async () => {
  const { gw, calls } = makeGateway();
  await gw.sendMedia({ scope: 'c2c', targetId: 'U1' }, '/tmp/a.png');
  await gw.sendMedia({ scope: 'c2c', targetId: 'U1' }, 'data:image/png;base64,iVBORw0KGgo=');
  assert.equal(calls.length, 2);
  assert.equal(calls[0]!.params.localPath, '/tmp/a.png');
  assert.ok(calls[1]!.params.fileData, 'data URL 应走 fileData');
  assert.equal(calls[0]!.params.url, undefined);
  assert.equal(calls[1]!.params.url, undefined);
});

group('公开 API 导出面（outbound-service.sendMedia）');

for (const kind of ['image', 'voice', 'video', 'file'] as const) {
  await test(`公开 API sendMedia（${kind}）：远程内网地址被拒且没有发生任何上传/发送`, async () => {
    const { gw, calls } = makeGateway();
    registerGateway(API_ACCOUNT, gw as never);
    try {
      const result = await sendMediaPublic({
        to: 'qqbot:c2c:U1',
        mediaUrl: 'http://10.0.0.9/a.png',
        mediaKind: kind,
        account: { accountId: API_ACCOUNT } as never,
      });
      assert.ok(result.error, '必须报错');
      assert.match(result.error, /SSRF/);
      assert.equal(result.failure, 'not_dispatched', '确定未派发');
      assert.equal(result.permanent, true, '永久拒绝 ⇒ 框架不重试');
      assert.equal(calls.length, 0, '被拦时不得发生任何上传/发送');
    } finally {
      unregisterGateway(API_ACCOUNT);
    }
  });
}

await test('公开 API 被拦：被动额度回滚（不消耗锚点）', async () => {
  clearQuotaCache();
  const { gw, calls } = makeGateway();
  registerGateway(API_ACCOUNT, gw as never);
  try {
    registerMsgIdWindow({
      accountId: API_ACCOUNT,
      msgId: 'MSG-1',
      scope: 'c2c',
      receivedAt: Date.now(),
    });
    const result = await sendMediaPublic({
      to: 'qqbot:c2c:U1',
      mediaUrl: 'http://10.0.0.9/a.png',
      replyToId: 'MSG-1',
      account: { accountId: API_ACCOUNT } as never,
    });
    assert.ok(result.error);
    assert.equal(getQuotaStats(API_ACCOUNT, 'c2c').totalUsage, 0, '被拦时被动额度必须回滚');
    assert.equal(calls.length, 0);
  } finally {
    unregisterGateway(API_ACCOUNT);
  }
});

group('媒体路径早校验（保留）— 不烧额度 / 不碰网关');

await test('媒体路径：内网地址被拦 + 不烧被动额度 + 不发生任何发送', async () => {
  clearQuotaCache();
  registerMsgIdWindow({
    accountId: MEDIA_ACCOUNT,
    msgId: 'MSG-2',
    scope: 'c2c',
    receivedAt: Date.now(),
  });
  const result = await sendMediaModule({
    to: 'qqbot:c2c:U1',
    source: 'http://127.0.0.1/a.png',
    accountId: MEDIA_ACCOUNT,
    replyToId: 'MSG-2',
  });
  assert.ok(result.error, '必须报错');
  assert.match(result.error, /SSRF/);
  assert.equal(result.failure, 'not_dispatched');
  assert.equal(result.permanent, true);
  // 早校验在 reservePassiveReplyQuota 之前 ⇒ 被拦时不烧被动额度
  assert.equal(getQuotaStats(MEDIA_ACCOUNT, 'c2c').totalUsage, 0, '被拦时不得消耗被动额度');
});

await test('语音被 SSRF 拦截时：绝不降级成文件再发一次', async () => {
  const fileCalls: unknown[] = [];
  const gw: any = {
    sendVoice: async () => {
      throw new SsrfBlockedError('SSRF 防护拦截远程媒体地址', { url: 'http://10.0.0.5/a.silk' });
    },
    sendFile: async (target: unknown, source: string) => {
      fileCalls.push({ target, source });
      return { id: 'file-1' };
    },
  };
  registerGateway(MEDIA_ACCOUNT, gw as never);
  const tmpFile = join(tmpdir(), `ssrf-voice-${process.pid}.wav`);
  writeFileSync(tmpFile, 'RIFF');
  try {
    const result = await sendMediaModule({
      to: 'qqbot:c2c:U1',
      source: tmpFile,
      mediaKind: 'voice',
      accountId: MEDIA_ACCOUNT,
    });
    assert.ok(result.error, '必须报错');
    assert.equal(result.failure, 'not_dispatched');
    assert.equal(result.permanent, true);
    assert.equal(fileCalls.length, 0, 'SSRF 拦截不得触发「语音失败 → 降级成文件」');
  } finally {
    unregisterGateway(MEDIA_ACCOUNT);
    rmSync(tmpFile, { force: true });
  }
});

// ── 5. 回归面：媒体上传路径必须经过校验（源码级 lint）──

group('源码级 lint — 媒体上传路径必须经过 SSRF 校验');

const MEDIA_CALL_RE = /\bbot\.(uploadMedia|sendMedia)\s*\(/;
const CHOKEPOINT_FILE = 'src/gateway/qqbot-gateway.ts';

/** 扫描：所有把媒体交给 SDK 的调用点必须落在收口点内、且收口点先做校验 */
function scanMediaUploadPaths(sources: { rel: string; text: string }[]): string[] {
  const hits: string[] = [];
  for (const { rel, text } of sources) {
    const lines = text.split('\n');
    const fnIdx = lines.findIndex((l) => l.includes('private async sendRichMedia('));
    const validateIdx = lines.findIndex((l) => l.includes('await validateRemoteUrl('));
    lines.forEach((line, i) => {
      if (!MEDIA_CALL_RE.test(line)) return;
      if (rel !== CHOKEPOINT_FILE) {
        hits.push(`${rel}:${i + 1}: 绕过收口点直接调用 ${line.trim()}`);
        return;
      }
      if (fnIdx < 0 || validateIdx < 0 || validateIdx < fnIdx || validateIdx > i) {
        hits.push(`${rel}:${i + 1}: 媒体上传路径未经 SSRF 校验`);
      }
    });
  }
  return hits;
}

await test('src/ 下所有 bot.uploadMedia / bot.sendMedia 调用都经过收口点校验', () => {
  const sources = walk(SRC).map((f) => ({
    rel: relative(ROOT, f),
    text: readFileSync(f, 'utf8'),
  }));
  const hits = scanMediaUploadPaths(sources);
  assert.ok(
    hits.length === 0,
    `发现 ${hits.length} 处未校验的媒体上传路径：\n${hits.map((h) => `  ${h}`).join('\n')}\n` +
      '远程地址必须先过 validateRemoteUrl（收口点：src/gateway/qqbot-gateway.ts 的 sendRichMedia）。',
  );
});

await test('四个公开发送方法全部经过 sendRichMedia 收口点', () => {
  const text = readFileSync(join(SRC, 'gateway/qqbot-gateway.ts'), 'utf8');
  for (const name of ['sendMedia', 'sendVoice', 'sendVideo', 'sendFile']) {
    const block = extractMethodBlock(text, `async ${name}(`);
    assert.ok(block.length > 0, `${name} 方法体未找到`);
    assert.ok(block.includes('this.sendRichMedia('), `${name} 必须经过 sendRichMedia 收口点`);
  }
});

await test('收口点里的校验早于任何上传/发送尝试', () => {
  const text = readFileSync(join(SRC, 'gateway/qqbot-gateway.ts'), 'utf8');
  const block = extractMethodBlock(text, 'private async sendRichMedia(');
  const validateAt = block.indexOf('await validateRemoteUrl(');
  const uploadAt = block.indexOf('this.bot.uploadMedia(');
  const sendAt = block.indexOf('this.bot.sendMedia(');
  assert.ok(validateAt >= 0, '收口点内必须有 validateRemoteUrl');
  assert.ok(uploadAt >= 0 && sendAt >= 0);
  assert.ok(validateAt < uploadAt, '校验必须早于 uploadMedia');
  assert.ok(validateAt < sendAt, '校验必须早于 sendMedia');
});

group('扫描器自检（上传路径守卫必须能红）');

await test('绕过收口点的上传路径会被扫出', () => {
  const hits = scanMediaUploadPaths([
    { rel: 'src/outbound/fake.ts', text: `await this.bot.uploadMedia({ target });` },
  ]);
  assert.equal(hits.length, 1);
});

await test('收口点内缺少校验的上传路径会被扫出', () => {
  const hits = scanMediaUploadPaths([
    {
      rel: CHOKEPOINT_FILE,
      text: [
        '  private async sendRichMedia() {',
        '    await this.bot.sendMedia({ target });',
        '  }',
      ].join('\n'),
    },
  ]);
  assert.equal(hits.length, 1);
});

await test('收口点内校验在上传之后会被扫出', () => {
  const hits = scanMediaUploadPaths([
    {
      rel: CHOKEPOINT_FILE,
      text: [
        '  private async sendRichMedia() {',
        '    await this.bot.uploadMedia({ target });',
        '    await validateRemoteUrl(url);',
        '  }',
      ].join('\n'),
    },
  ]);
  assert.equal(hits.length, 1);
});

// ── 结果 ──

console.log('\n' + '='.repeat(50));
console.log(`测试结果: ${passed} 通过, ${failed} 失败`);
if (failed > 0) {
  console.error('失败用例：');
  for (const name of failedTests) console.error(`  - ${name}`);
  process.exit(1);
}
console.log('全部通过');
