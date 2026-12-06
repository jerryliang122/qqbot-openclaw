/**
 * openclaw CLI 入口解析回归测试
 *
 * 背景：`src/features/secret-store-cli.ts` 是插件里**唯一**解析 openclaw CLI
 * 入口的位置，当前唯一调用方是 `src/adapter/pairing.ts`（配对码审批走
 * `openclaw channels pairing approve`）——配对属通道契约，不可移除。
 *
 * 为什么 CLI 必须与网关同源：CLI 直写本地共享 state 库，而库 schema 归
 * 网关版本所有；dev 场景插件仓库 node_modules 里常 pin 着旧版副本，旧 CLI
 * 会拒写新 schema 库（2026-08-30：dev 副本 2026.8.1-beta.3/schema 9 拒写
 * 全局 2026.9.1-beta.1/schema 12 的库，exit 1）。故解析优先级必须锁死：
 *
 * 1. 正在运行的网关自身的 openclaw 安装（process.argv[1] 向上定位包根）
 * 2. require.resolve('openclaw')
 * 3. 兜底 PATH 上的 `openclaw`——兜底要求「require.resolve 失败」，同进程内
 *    制造不出来，故用**子进程隔离**验证：把 secret-store-cli.ts 复制到仓库外
 *    临时目录、以该目录为 cwd 跑 probe，断言输出严格为兜底形态
 *    `{ cmd: 'openclaw', args: [] }`；若仍解析到 openclaw 则显式 skip，不假装通过。
 *
 * 另锁定：解析结果被缓存（每次调用不再读盘），`__resetCachedCliForTest`
 * 能清缓存（否则测试之间互相污染）。
 *
 * 运行方式: npx tsx tests/openclaw-cli-resolution.test.ts
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

let passed = 0;
let failed = 0;
let skipped = 0;
const failedTests: string[] = [];

/** 显式跳过哨兵：由 test() 记为 skipped——不计入 passed，也不算 failed */
class TestSkipped extends Error {
  reason: string;
  constructor(reason: string) {
    super(reason);
    this.name = 'TestSkipped';
    this.reason = reason;
  }
}

/** 在用例内显式跳过（抛哨兵终止该用例）；name 仅用于调用点自描述 */
function skipTest(_name: string, reason: string): never {
  throw new TestSkipped(reason);
}

function group(title: string) {
  console.log(`\n=== ${title} ===`);
}

async function test(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (e) {
    if (e instanceof TestSkipped) {
      console.log(`  ⏭ ${name} — 跳过：${e.reason}`);
      skipped++;
      return;
    }
    const msg = e instanceof Error ? e.message : String(e);
    console.log(`  ✗ ${name}\n    ${msg}`);
    failed++;
    failedTests.push(name);
  }
}

const { resolveOpenClawCli, __resetCachedCliForTest } = await import(
  '../src/features/secret-store-cli.ts'
);

// ── 测试夹具 ──────────────────────────────────────────────────────────────

/** 造一个「假的 openclaw 包根」：package.json 的 name 必须是 openclaw */
function makeFakeOpenClawRoot(binEntry: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-cli-root-'));
  fs.writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'openclaw', version: '0.0.0-test', bin: { openclaw: binEntry } }),
    'utf8',
  );
  fs.writeFileSync(path.join(root, binEntry), '// fake cli entry\n', 'utf8');
  return root;
}

/** 临时改写 process.argv[1]，返回还原函数 */
function withArgv1(value: string | undefined): () => void {
  const original = process.argv[1];
  if (value === undefined) {
    // 删除该位（process.argv 是可变数组）
    process.argv.splice(1, 1);
  } else {
    process.argv[1] = value;
  }
  return () => {
    if (original === undefined) {
      if (process.argv[1] !== undefined) process.argv.splice(1, 1);
    } else {
      process.argv[1] = original;
    }
  };
}

/** 断言是「[node, <bin>]」形态且 bin 入口真实存在 */
function assertNodeForm(cli: { cmd: string; args: string[] }, label: string): void {
  assert.equal(cli.cmd, process.execPath, `${label}：cmd 应为 process.execPath`);
  assert.equal(cli.args.length, 1, `${label}：args 应恰好 1 项（bin 入口）`);
  assert.ok(fs.existsSync(cli.args[0]!), `${label}：bin 入口文件应存在（${cli.args[0]}）`);
}

// ── 用例 ──────────────────────────────────────────────────────────────────

group('解析优先级');

await test('优先级 1：process.argv[1] 所在目录向上命中 openclaw 包根', () => {
  const root = makeFakeOpenClawRoot('cli.mjs');
  const restore = withArgv1(path.join(root, 'cli.mjs'));
  try {
    __resetCachedCliForTest();
    const cli = resolveOpenClawCli();
    assertNodeForm(cli, '优先级 1');
    assert.equal(
      path.resolve(cli.args[0]!),
      path.resolve(root, 'cli.mjs'),
      '应指向 argv[1] 命中的那个包根的 bin 入口',
    );
  } finally {
    restore();
    __resetCachedCliForTest();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

await test('优先级 1 胜过优先级 2：argv[1] 命中时不得回退到 require.resolve', () => {
  const root = makeFakeOpenClawRoot('cli.mjs');
  const restore = withArgv1(path.join(root, 'cli.mjs'));
  try {
    __resetCachedCliForTest();
    const cli = resolveOpenClawCli();
    assert.ok(
      !cli.args[0]!.includes('node_modules'),
      `argv[1] 命中包根时应优先用它，实际拿到 ${cli.args[0]}`,
    );
  } finally {
    restore();
    __resetCachedCliForTest();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

await test('优先级 2：argv[1] 命不中包根时回退到 require.resolve("openclaw")', () => {
  // 用一个既不是 openclaw 包根、向上 6 层也找不到 openclaw 的临时路径
  const notOpenClaw = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-cli-notpkg-'));
  const restore = withArgv1(path.join(notOpenClaw, 'entry.mjs'));
  let cli: { cmd: string; args: string[] } | undefined;
  __resetCachedCliForTest();
  try {
    // 只把解析调用包在 try/catch：解析失败 ⇒ 显式跳过（不计入 passed）。
    // 断言一律放在 catch 之外，失败要能直接抛给 test() 记为 failed。
    cli = resolveOpenClawCli();
  } catch (e) {
    // 环境里没有可解析的 openclaw 包（理论上不该发生——preload 保证 peer 可用）
    skipTest('优先级 2', `当前环境无法 resolve openclaw 包 —— ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    restore();
    __resetCachedCliForTest();
    fs.rmSync(notOpenClaw, { recursive: true, force: true });
  }
  assertNodeForm(cli!, '优先级 2');
  // require.resolve 命中的是插件自身的 node_modules/openclaw（peer 依赖）
  assert.ok(
    cli!.args[0]!.includes(`${path.sep}openclaw${path.sep}`) ||
      path.basename(cli!.args[0]!).startsWith('openclaw'),
    `应解析到 openclaw 包的 bin 入口，实际拿到 ${cli!.args[0]}`,
  );
});

await test('优先级 3：子进程隔离下两处都命不中 → 兜底 PATH 形态（cmd=openclaw, args=[]）', () => {
  // 兜底分支依赖「require.resolve('openclaw') 失败」，同进程内制造不出来
  // （createRequire 锚定仓库内 __filename，必然能解析到 peer openclaw）。
  // 故把无相对依赖的 secret-store-cli.ts 复制到仓库外临时目录、以该目录
  // 为 cwd 跑 probe：argv[1] 与 require.resolve 都落不到仓库 node_modules，
  // 才能真正走到兜底，并断言输出严格等于兜底形态。
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-cli-fallback-'));
  try {
    // 固定为 ESM：与仓库内该文件的加载形态一致，避免 CJS/ESM 判型漂移。
    fs.writeFileSync(path.join(tmpRoot, 'package.json'), '{"type":"module"}\n', 'utf8');
    const cliSrc = fs.readFileSync(
      new URL('../src/features/secret-store-cli.ts', import.meta.url),
      'utf8',
    );
    fs.writeFileSync(path.join(tmpRoot, 'secret-store-cli.ts'), cliSrc, 'utf8');
    const probePath = path.join(tmpRoot, 'probe.ts');
    fs.writeFileSync(
      probePath,
      [
        "import { resolveOpenClawCli } from './secret-store-cli.ts';",
        'const cli = resolveOpenClawCli();',
        "console.log('__QQBOT_CLI_PROBE__' + JSON.stringify({ cli, execPath: process.execPath }));",
        '',
      ].join('\n'),
      'utf8',
    );

    // 直接调用仓库内 tsx CLI，避免 npx 在临时目录触发安装/联网。
    const tsxCli = createRequire(import.meta.url).resolve('tsx/cli');

    // 清掉会把仓库 node_modules 泄漏给子进程的环境变量：NODE_PATH 会进
    // require.resolve 搜索路径，NODE_OPTIONS 可能注入额外 loader/preload。
    const childEnv: NodeJS.ProcessEnv = { ...process.env };
    delete childEnv.NODE_PATH;
    delete childEnv.NODE_OPTIONS;

    const result = spawnSync(process.execPath, [tsxCli, probePath], {
      cwd: tmpRoot,
      env: childEnv,
      encoding: 'utf8',
      timeout: 30_000,
    });
    assert.ok(!result.error, `probe 子进程启动失败：${result.error?.message ?? ''}`);
    assert.equal(
      result.status,
      0,
      `probe 子进程非零退出（status=${result.status}）：${result.stderr ?? ''}`,
    );

    const marker = '__QQBOT_CLI_PROBE__';
    const line = (result.stdout ?? '').split('\n').find((l) => l.startsWith(marker));
    assert.ok(line, `probe 未输出结果行，stdout=${result.stdout ?? ''}, stderr=${result.stderr ?? ''}`);
    const parsed = JSON.parse(line!.slice(marker.length)) as {
      cli: { cmd: string; args: string[] };
      execPath: string;
    };
    const cli = parsed.cli;
    assert.ok(
      cli && typeof cli.cmd === 'string' && Array.isArray(cli.args),
      `probe 输出不是合法 CliCommand：${line}`,
    );

    // 仍解析到 openclaw（[node, <bin>] 形态）⇒ 环境没隔离干净：显式 skip，
    // 不假装通过；其余任何非兜底形态都继续往下断言、算失败。
    const resolvedNodeForm =
      cli.cmd === parsed.execPath || (path.isAbsolute(cli.cmd) && cli.args.length === 1);
    if (resolvedNodeForm) {
      skipTest('优先级 3', '当前环境无法隔离 require.resolve("openclaw")，PATH 兜底未覆盖');
    }

    assert.equal(cli.cmd, 'openclaw', `两处都命不中应兜底到 PATH openclaw，实际 cmd=${cli.cmd}`);
    assert.equal(cli.args.length, 0, `兜底 args 应为空，实际 ${JSON.stringify(cli.args)}`);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

group('缓存与复位');

await test('解析结果被缓存：两次调用返回同一对象（不再重复读盘）', () => {
  const root = makeFakeOpenClawRoot('cli.mjs');
  const restore = withArgv1(path.join(root, 'cli.mjs'));
  try {
    __resetCachedCliForTest();
    const first = resolveOpenClawCli();
    const second = resolveOpenClawCli();
    assert.equal(first, second, '缓存命中时应返回同一对象引用');
  } finally {
    restore();
    __resetCachedCliForTest();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

await test('__resetCachedCliForTest 清缓存：复位后重新解析（不同对象）', () => {
  const root = makeFakeOpenClawRoot('cli.mjs');
  const restore = withArgv1(path.join(root, 'cli.mjs'));
  try {
    __resetCachedCliForTest();
    const first = resolveOpenClawCli();
    __resetCachedCliForTest();
    const second = resolveOpenClawCli();
    assert.notEqual(first, second, '复位后应重新解析出新对象');
    assert.deepEqual(first, second, '复位后重新解析的结果应等价');
  } finally {
    restore();
    __resetCachedCliForTest();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

await test('复位后能切换到另一个包根（缓存不串味）', () => {
  const rootA = makeFakeOpenClawRoot('cli-a.mjs');
  const rootB = makeFakeOpenClawRoot('cli-b.mjs');
  try {
    __resetCachedCliForTest();
    const restoreA = withArgv1(path.join(rootA, 'cli-a.mjs'));
    const a = resolveOpenClawCli();
    restoreA();
    __resetCachedCliForTest();
    const restoreB = withArgv1(path.join(rootB, 'cli-b.mjs'));
    const b = resolveOpenClawCli();
    restoreB();
    assert.equal(path.resolve(a.args[0]!), path.resolve(rootA, 'cli-a.mjs'));
    assert.equal(path.resolve(b.args[0]!), path.resolve(rootB, 'cli-b.mjs'));
  } finally {
    __resetCachedCliForTest();
    fs.rmSync(rootA, { recursive: true, force: true });
    fs.rmSync(rootB, { recursive: true, force: true });
  }
});

// ── 汇总 ──────────────────────────────────────────────────────────────────

console.log(`\n${'='.repeat(50)}`);
console.log(`passed / failed / skipped: ${passed} / ${failed} / ${skipped}`);
if (failed > 0) {
  console.log(`✗ ${failed} failed`);
  for (const name of failedTests) console.log(`  - ${name}`);
  process.exit(1);
}
console.log(`✓ ${passed} passed${skipped > 0 ? `, ${skipped} skipped` : ''}`);
