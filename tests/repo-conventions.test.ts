/**
 * 仓库级约定守卫（零 mock，全部读文件/JSON）
 *
 * 把原先只写在根 AGENTS.md 里的「靠人记」条目变成 CI 断言：
 * 插件 ID 一致性、preload.cjs 承重、CJS 单文件产物 + sanitizeDist、
 * nativeCommands 刻意不声明、无 formatter 依赖、allowScripts 不放行、
 * 不落密钥、不直用 console.*、模块文档层完整性、§ 锚点可解析、
 * 无悬空 docs/agents 指针、README 版本徽标与 package.json 一致。
 *
 * 运行方式: npx tsx tests/repo-conventions.test.ts
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8');
const readJson = (rel: string): any => JSON.parse(read(rel));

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

function walk(dir: string, exts: string[]): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist' || entry === '.git') continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full, exts));
    else if (exts.some((e) => entry.endsWith(e))) out.push(full);
  }
  return out;
}

const SRC_TS = walk(join(ROOT, 'src'), ['.ts']).filter((f) => !f.endsWith('.d.ts'));

// ── 插件 ID ──

group('插件 ID 一致性');

await test('manifest / package.json / channel 声明三处 ID 一致', () => {
  const manifest = readJson('openclaw.plugin.json');
  const pkg = readJson('package.json');
  const ids = [manifest.id, pkg.openclaw?.id, pkg.openclaw?.channel?.id];
  assert.equal(new Set(ids).size, 1, `ID 不一致：${JSON.stringify(ids)}`);
  assert.equal(ids[0], 'qqbot');
});

await test('源码侧 adapter id 与 manifest 一致', () => {
  const manifestId = readJson('openclaw.plugin.json').id as string;
  for (const rel of ['src/message-adapter.ts', 'src/plugin-base.ts']) {
    const declared = [...read(rel).matchAll(/^\s*id:\s*'([^']+)'/gm)].map((m) => m[1]);
    assert.ok(
      declared.includes(manifestId),
      `${rel} 未声明 id: '${manifestId}'（实际：${JSON.stringify(declared)}）`,
    );
  }
});

// ── preload / 产物形态 ──

group('preload.cjs 与构建产物');

await test('preload.cjs 存在且被 package.json 引用', () => {
  assert.ok(existsSync(join(ROOT, 'preload.cjs')), 'preload.cjs 缺失 ⇒ 插件在框架里加载失败');
  const pkg = readJson('package.json');
  assert.ok(pkg.files?.includes('preload.cjs'), 'package.json files 未包含 preload.cjs');
  assert.ok(
    (pkg.openclaw?.extensions ?? []).includes('./preload.cjs'),
    'package.json openclaw.extensions 未引用 ./preload.cjs',
  );
});

await test('tsup 只产出 CJS 单文件', () => {
  const cfg = read('tsup.config.ts');
  assert.ok(/format:\s*\['cjs'\]/.test(cfg), "format 必须是 ['cjs']");
  assert.ok(/outExtension:\s*\(\)\s*=>\s*\(\{\s*js:\s*'\.cjs'\s*\}\)/.test(cfg), '产物扩展名必须是 .cjs');
});

await test('sanitizeDist 的 new Function 改写仍在配置里', () => {
  const cfg = read('tsup.config.ts');
  assert.ok(cfg.includes('var _F=Function'), 'sanitizeDist 的别名注入被删');
  assert.ok(/new\s+_F\(/.test(cfg), 'sanitizeDist 的 new Function → new _F 改写被删');
});

await test('已构建的 dist/index.cjs 不含 new Function( 且含别名', () => {
  const dist = join(ROOT, 'dist', 'index.cjs');
  if (!existsSync(dist)) {
    console.log('    (跳过：dist/index.cjs 不存在，CI 中 build 先于 test)');
    return;
  }
  const src = readFileSync(dist, 'utf8');
  assert.ok(!/new\s+Function\s*\(/.test(src), '产物里出现 new Function( ⇒ sanitizeDist 被绕过');
  assert.ok(src.includes('var _F=Function'), '产物缺少 var _F=Function 别名');
});

// ── capabilities ──

group('capabilities 约定');

await test('nativeCommands 刻意不声明', () => {
  const hits: string[] = [];
  for (const f of SRC_TS) {
    readFileSync(f, 'utf8')
      .split('\n')
      .forEach((line, i) => {
        if (/^\s*nativeCommands\s*:/.test(line)) hits.push(`${relative(ROOT, f)}:${i + 1}`);
      });
  }
  assert.equal(
    hits.length,
    0,
    `发现 nativeCommands 声明：${hits.join(', ')}\n` +
      '声明它会与框架 commands.text=false 的文本斜杠指令路由语义冲突。',
  );
});

// ── 依赖面 ──

group('依赖面约定');

await test('不引入 eslint / prettier / biome', () => {
  const pkg = readJson('package.json');
  const banned = ['eslint', 'prettier', '@biomejs/biome', 'biome'];
  const all = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies };
  const hits = Object.keys(all).filter((k) => banned.some((b) => k === b || k.startsWith(`${b}-`) || k.startsWith(`@${b}/`)));
  assert.equal(hits.length, 0, `引入了 formatter/linter 依赖：${hits.join(', ')}`);
  for (const cfg of ['.eslintrc', '.eslintrc.js', '.eslintrc.json', 'eslint.config.js', '.prettierrc', 'biome.json']) {
    assert.ok(!existsSync(join(ROOT, cfg)), `不应存在 ${cfg}`);
  }
});

await test('allowScripts 只放行 esbuild', () => {
  const pkg = readJson('package.json');
  const keys = Object.keys(pkg.allowScripts ?? {});
  assert.ok(keys.length > 0, 'allowScripts 不应为空（esbuild 需要）');
  const bad = keys.filter((k) => !/^esbuild@/.test(k));
  assert.equal(
    bad.length,
    0,
    `allowScripts 放行了非 esbuild 包：${bad.join(', ')}\n` +
      'openclaw 的 postinstall 会往用户目录写 bundled plugins，保持不放行。',
  );
});

await test('devDependency openclaw 钉版 === peer 最低版本', () => {
  const pkg = readJson('package.json');
  assert.equal(pkg.devDependencies?.openclaw, pkg.peerDependencies?.openclaw?.replace(/^>=/, ''));
});

/**
 * CI 冒烟的 openclaw 目标必须是**仓库钉版**（或显式写死的版本号），不得向 registry
 * 查询「最新版」。为什么守：那是随上游发版漂移的移动靶，CI 会因与 PR 无关的上游
 * 变化无故变红（2026-12-12 openclaw 2026.12.10 发布当天即如此）。上游兼容性改为
 * 主动验证——要试某个新版，在 ci.yml 的冒烟 Resolve 步骤里写具体版本号。
 */
const LATEST_TRACKING_RE = /\b(?:view|show|info)\s+['"]?openclaw['"]?\b|dist-tags|openclaw@latest\b/;

function scanLatestTracking(text: string): string[] {
  const hits: string[] = [];
  text.split('\n').forEach((line, i) => {
    if (LATEST_TRACKING_RE.test(line)) hits.push(`${i + 1}: ${line.trim().slice(0, 100)}`);
  });
  return hits;
}

await test('CI 冒烟按钉版测：不向 registry 查 openclaw 最新版', () => {
  const hits = scanLatestTracking(read('.github/workflows/ci.yml'));
  assert.equal(
    hits.length,
    0,
    `ci.yml 在追 openclaw 最新版：\n${hits.map((h) => `  ${h}`).join('\n')}\n` +
      '冒烟目标 = 仓库钉版（package.json devDependencies.openclaw）；定向验证新版须写具体版本号。',
  );
});

await test('自检：最新版追踪扫描器能红', () => {
  assert.equal(scanLatestTracking('latest="$(npm view openclaw dist-tags --json)"').length, 1);
  assert.equal(scanLatestTracking('npm install --no-save "openclaw@latest"').length, 1);
  assert.equal(scanLatestTracking('v="$(npm show \'openclaw\' version)"').length, 1);
  assert.equal(scanLatestTracking('npm install --no-save "openclaw@2026.12.10"').length, 0);
  assert.equal(scanLatestTracking('runs-on: ubuntu-latest').length, 0);
});

// ── 密钥 / 日志 ──

const SECRET_RE = /(?:appSecret|clientSecret|appId|secret|token)\s*[:=]\s*['"][^'"$\s{][^'"$\s{]{7,}['"]/i;

function scanSecrets(sources: { rel: string; text: string }[]): string[] {
  const hits: string[] = [];
  for (const { rel, text } of sources) {
    text.split('\n').forEach((line, i) => {
      if (line.includes('secret-exempt')) return;
      if (SECRET_RE.test(line)) hits.push(`${rel}:${i + 1}: ${line.trim().slice(0, 100)}`);
    });
  }
  return hits;
}

group('密钥与日志');

await test('src/ 与配置文件里没有硬编码凭据', () => {
  const sources = [
    ...SRC_TS.map((f) => ({ rel: relative(ROOT, f), text: readFileSync(f, 'utf8') })),
    { rel: 'openclaw.plugin.json', text: read('openclaw.plugin.json') },
    { rel: 'package.json', text: read('package.json') },
  ];
  const hits = scanSecrets(sources);
  assert.equal(
    hits.length,
    0,
    `疑似硬编码凭据：\n${hits.map((h) => `  ${h}`).join('\n')}\n` +
      '凭据只经 `openclaw channels add --token` 或 QQBOT_APPID / QQBOT_SECRET 配置。',
  );
});

await test('自检：凭据扫描器能红', () => {
  const hits = scanSecrets([
    { rel: 'src/fake.ts', text: `const appSecret = "abcdef1234567890";` },
  ]);
  assert.equal(hits.length, 1);
});

const CONSOLE_ALLOWED = new Set([
  'src/utils/plugin-logger.ts', // sink 本身
  'src/setup/login.ts', // CLI 交互（扫码 / 提示）
  'src/adapter/lint.ts', // 独立 CLI 工具，退出码 + 终端输出即其接口
]);

function scanConsole(sources: { rel: string; text: string }[]): string[] {
  const hits: string[] = [];
  for (const { rel, text } of sources) {
    if (CONSOLE_ALLOWED.has(rel)) continue;
    text.split('\n').forEach((line, i) => {
      if (line.includes('console-exempt')) return;
      if (/\bconsole\.(log|info|warn|error|debug)\s*\(/.test(line)) {
        hits.push(`${rel}:${i + 1}: ${line.trim().slice(0, 100)}`);
      }
    });
  }
  return hits;
}

await test('src/ 不直用 console.*（统一走 createPluginLogger）', () => {
  const sources = SRC_TS.map((f) => ({ rel: relative(ROOT, f), text: readFileSync(f, 'utf8') }));
  const hits = scanConsole(sources);
  assert.equal(
    hits.length,
    0,
    `直用 console.*：\n${hits.map((h) => `  ${h}`).join('\n')}\n` +
      '例外见 CONSOLE_ALLOWED（logger sink / CLI 交互 / 独立 lint 工具）。' +
      '其他位置确需直出时加 `// console-exempt: <理由>`。',
  );
});

await test('自检：console 扫描器能红', () => {
  const hits = scanConsole([{ rel: 'src/fake.ts', text: 'console.warn("x");' }]);
  assert.equal(hits.length, 1);
});

// ── 模块文档层 ──

group('模块文档层');

await test('每个含源码的 src 子目录都有 README.md，且被 AGENTS.md 索引', () => {
  const agents = read('AGENTS.md');
  const dirs = new Set(
    SRC_TS.map((f) => relative(ROOT, f).split('/'))
      .filter((parts) => parts.length > 2)
      .map((parts) => parts.slice(0, 2).join('/')),
  );
  for (const dir of [...dirs].sort()) {
    const rel = `${dir}/README.md`;
    assert.ok(existsSync(join(ROOT, rel)), `缺少 ${rel}`);
    assert.ok(agents.includes(rel), `AGENTS.md 的模块文档层未索引 ${rel}`);
  }
});

/** 「关键文件」式源码清单表的一行：| `xxx.ts` | ... | */
const FILE_TABLE_ROW = /^\|\s*`[^|`]*\.(ts|cjs|js|json)`\s*\|/;

function scanFileTableRows(text: string): string[] {
  return text.split('\n').filter((line) => FILE_TABLE_ROW.test(line));
}

group('模块文档层防回潮');

await test('模块 README 单文件 ≤ 2KB、合计 ≤ 12KB', () => {
  const files = walk(join(ROOT, 'src'), ['README.md']).map((f) => relative(ROOT, f));
  let total = 0;
  for (const rel of files) {
    const size = statSync(join(ROOT, rel)).size;
    total += size;
    assert.ok(
      size <= 2048,
      `${rel} 已 ${size} 字节（上限 2048）——说明在往里写文档。` +
        '新增规则先问能否变成测试 / lint / 类型；只留无法机械化的判断。',
    );
  }
  assert.ok(total <= 12 * 1024, `模块 README 合计 ${total} 字节，超过 12KB 上限`);
});

await test('模块 README 不得加回「关键文件」表', () => {
  const hits: string[] = [];
  for (const f of walk(join(ROOT, 'src'), ['README.md'])) {
    for (const line of scanFileTableRows(readFileSync(f, 'utf8'))) {
      hits.push(`${relative(ROOT, f)}: ${line.slice(0, 80)}`);
    }
  }
  assert.equal(
    hits.length,
    0,
    `发现源码清单表：\n${hits.map((h) => `  ${h}`).join('\n')}\n` +
      '文件清单复述代码结构，删掉不损失信息——用 ls / grep 即可。',
  );
});

await test('自检：源码清单表扫描器能红', () => {
  const fake = '| 文件 | 作用 |\n|---|---|\n| `dispatch.ts` | 主流程 |';
  assert.equal(scanFileTableRows(fake).length, 1);
});

/** 收集 AGENTS.md + 模块 README 的全部标题文本 */
function headings(): { file: string; text: string }[] {
  const files = ['AGENTS.md', ...walk(join(ROOT, 'src'), ['README.md']).map((f) => relative(ROOT, f))];
  const out: { file: string; text: string }[] = [];
  for (const rel of files) {
    for (const line of read(rel).split('\n')) {
      const m = line.match(/^#{1,6}\s+(.*)$/);
      if (m) out.push({ file: rel, text: m[1].trim() });
    }
  }
  return out;
}

/** 扫描面：src + tests + AGENTS.md，排除本文件自身（含自检用的合成违规片段） */
function scanSources(): { rel: string; text: string }[] {
  const self = 'tests/repo-conventions.test.ts';
  return [
    ...walk(join(ROOT, 'src'), ['.ts', '.md']).map((f) => ({ rel: relative(ROOT, f), text: readFileSync(f, 'utf8') })),
    ...walk(join(ROOT, 'tests'), ['.ts']).map((f) => ({ rel: relative(ROOT, f), text: readFileSync(f, 'utf8') })),
    { rel: 'AGENTS.md', text: read('AGENTS.md') },
  ].filter((s) => s.rel !== self);
}

interface AnchorRef {
  rel: string;
  line: number;
  anchor: string;
  target: string;
}

/** 抽取「指向仓内文档」的 § 锚点引用：同一行或前两行点名了 AGENTS.md / README */
function collectAnchorRefs(sources: { rel: string; text: string }[]): AnchorRef[] {
  const refs: AnchorRef[] = [];
  for (const { rel, text } of sources) {
    const lines = text.split('\n');
    lines.forEach((line, i) => {
      const m = line.match(/§\s*(?:「([^」]+)」|([A-Za-z][A-Za-z0-9 &_-]*))/);
      if (!m) return;
      const ctx = lines.slice(Math.max(0, i - 2), i + 1).join(' ');
      const target = ctx.match(/(AGENTS\.md|[\w./-]*README\.md)/)?.[1];
      if (!target) return; // 指向仓外文档（如上游 openclaw 文档）——不在本守卫范围
      refs.push({ rel, line: i + 1, anchor: (m[1] ?? m[2]).trim(), target });
    });
  }
  return refs;
}

await test('仓内 § 锚点引用都能解析到真实标题', () => {
  const all = headings();
  const sources = scanSources();
  const unresolved = collectAnchorRefs(sources).filter(
    (r) => !all.some((h) => h.text.includes(r.anchor)),
  );
  assert.equal(
    unresolved.length,
    0,
    `悬空 § 锚点：\n${unresolved.map((r) => `  ${r.rel}:${r.line} § ${r.anchor}（→ ${r.target}）`).join('\n')}`,
  );
});

await test('自检：锚点解析器能识别悬空引用', () => {
  const refs = collectAnchorRefs([
    { rel: 'src/fake.ts', text: '// 见 AGENTS.md § Nonexistent Heading' },
  ]);
  assert.equal(refs.length, 1);
  assert.ok(!headings().some((h) => h.text.includes(refs[0].anchor)));
});

await test('没有指向已删除 docs/agents/ 的悬空指针（CHANGELOG 历史除外）', () => {
  const sources = scanSources();
  const hits = sources.filter((s) => s.text.includes('docs/agents/')).map((s) => s.rel);
  assert.equal(hits.length, 0, `悬空 docs/agents/ 引用：${hits.join(', ')}`);
});

// ── 用户文档版本 ──

group('用户文档版本');

await test('README 版本徽标与 package.json version 一致', () => {
  const version = readJson('package.json').version as string;
  for (const rel of ['README.md', 'README.zh.md']) {
    const text = read(rel);
    const badge = text.match(/Current Version:\s*`v?([\d.]+)`|当前版本：\s*`v?([\d.]+)`/);
    assert.ok(badge, `${rel} 找不到版本徽标`);
    assert.equal(badge[1] ?? badge[2], version, `${rel} 版本徽标与 package.json (${version}) 不一致`);
  }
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
