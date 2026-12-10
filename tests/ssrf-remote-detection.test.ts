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
import { readFileSync, readdirSync, statSync } from 'node:fs';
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

// ── 结果 ──

console.log('\n' + '='.repeat(50));
console.log(`测试结果: ${passed} 通过, ${failed} 失败`);
if (failed > 0) {
  console.error('失败用例：');
  for (const name of failedTests) console.error(`  - ${name}`);
  process.exit(1);
}
console.log('全部通过');
