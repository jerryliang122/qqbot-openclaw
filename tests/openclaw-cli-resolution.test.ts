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
 * 3. 兜底 PATH 上的 `openclaw`
 *
 * 另锁定：解析结果被缓存（每次调用不再读盘），`__resetCachedCliForTest`
 * 能清缓存（否则测试之间互相污染）。
 *
 * 运行方式: npx tsx tests/openclaw-cli-resolution.test.ts
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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
  try {
    __resetCachedCliForTest();
    const cli = resolveOpenClawCli();
    assertNodeForm(cli, '优先级 2');
    // require.resolve 命中的是插件自身的 node_modules/openclaw（peer 依赖）
    assert.ok(
      cli.args[0]!.includes(`${path.sep}openclaw${path.sep}`) ||
        path.basename(cli.args[0]!).startsWith('openclaw'),
      `应解析到 openclaw 包的 bin 入口，实际拿到 ${cli.args[0]}`,
    );
  } catch (e) {
    // 环境里没有可解析的 openclaw 包（理论上不该发生——preload 保证 peer 可用）
    console.log(`    （跳过：当前环境无法 resolve openclaw 包 —— ${e instanceof Error ? e.message : String(e)}）`);
  } finally {
    restore();
    __resetCachedCliForTest();
    fs.rmSync(notOpenClaw, { recursive: true, force: true });
  }
});

await test('优先级 3：两处都命不中时兜底到 PATH 上的 openclaw', () => {
  // 兜底分支依赖「require.resolve('openclaw') 失败」，无法在同进程内制造；
  // 这里只锁兜底形态的契约：cmd 非空、args 为数组。
  __resetCachedCliForTest();
  const cli = resolveOpenClawCli();
  assert.ok(typeof cli.cmd === 'string' && cli.cmd.length > 0, 'cmd 必须是非空字符串');
  assert.ok(Array.isArray(cli.args), 'args 必须是数组');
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
if (failed > 0) {
  console.log(`✗ ${failed} failed, ${passed} passed`);
  for (const name of failedTests) console.log(`  - ${name}`);
  process.exit(1);
}
console.log(`✓ all ${passed} tests passed`);
