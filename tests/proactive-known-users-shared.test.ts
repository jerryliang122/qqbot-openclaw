/**
 * 已知用户账本 sharedState 共享守卫（issue #172 收尾）
 *
 * `src/features/proactive.ts`（只写账本：`recordKnownUser` / `scheduleFlush` /
 * `flushKnownUsers`）的全部模块级可变状态已收进单个
 * `sharedState('proactiveKnownUsers.ledger')` slot——挂到
 * `globalThis[Symbol.for('openclaw-qqbot.proactiveKnownUsers.ledger')]`，
 * `Symbol.for` 跨模块实例共享。此前是 11 处裸模块级状态（jiti / 二次加载产生
 * **另一个模块实例**时各持一份：A 实例记的账 B 实例看不到，落盘串行链分裂
 * ⇒ 并发写同一文件）。本文件锁定：
 *
 * 1. 前提自检：`?instance=2` 确实产生**第二个模块实例**（不同 namespace /
 *    不同函数引用），否则跨实例检查无意义；
 * 2. 跨实例共享账本：A 实例 `setKnownUsersStorageDirForTest(tmp)` +
 *    `recordKnownUser(...)`，B 实例 `await flushKnownUsers()` ⇒ tmp 目录里的
 *    `known-users.json` 含该条（pending / cache / dirty 是同一份）；
 * 3. 跨实例共享重置：A 实例 `resetKnownUsersStateForTest()` 后 B 实例看到的是
 *    **未加载**状态——经「B flush 后文件内容」可观测断言（A flush X → A reset →
 *    测试直接改写盘上文件为 EXT → B record Y + flush ⇒ 文件必须是 EXT + Y 且
 *    **不含 X**：EXT 进得来说明 B 走了重加载；X 不在说明缓存确实被清掉而非沿用）；
 * 4. 跨实例并发 flush（**smoke，不具判别力**）：A、B 各触发一次 flush，两条
 *    记录都落进同一文件、无丢失。⚠️ #180 评审变异：把 `flushChain` 单独私有化
 *    成实例私有 `let`，本例仍 6/0、行为锁仍 16/0——因为两次 flush 等的是同一个
 *    在途 `loadPromise`，随后写的都是同一份完整缓存 {A,B}，内容相同、rename
 *    先后无关；**真正拦住私有 `flushChain` 的是守卫**（shared-module-state 的
 *    「裸顶层可变 let 缺标记」必红）。改造为有判别力需让首个 `writeFile` 延迟、
 *    并在延迟期间从另一实例 record + flush，属后续加固，另开 issue 跟踪；
 * 5. 源码级反向锁（剥离注释后）：`sharedState('proactiveKnownUsers.ledger')`
 *    调用必须存在；原始源码（含注释）不得再出现任何 `shared-state:todo(`
 *    标记（todo 白名单已清空，见 tests/shared-module-state.test.ts）。
 *
 * 断言全程只经公开出口（测试钩子 + 落盘产物），**不读取模块内部变量**。
 *
 * HOME 隔离：文件顶部把 `process.env.HOME` 重定向到 `mkdtempSync` 的 tmpdir
 * （照 tests/outbound-quota-stores-shared.test.ts 的做法：备份 `realHome`、
 * 结束恢复并 `rmSync`）——不在真实 `~/.openclaw` 留任何产物；结束时清掉
 * globalThis 上的 slot 键与定时器。
 *
 * 运行方式: npx tsx tests/proactive-known-users-shared.test.ts
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

// ── HOME 隔离：必须在动态 import 之前完成（proactive.ts 的 sharedState init
//    在模块求值时就会经 getQQBotDataDir 在 HOME 下建数据目录）。动态 import
//    保证重定向先于两个实例的模块求值。─────────────────────────
const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-p2-home-'));
const realHome = process.env.HOME;
process.env.HOME = fakeHome;

let passed = 0;
let failed = 0;
const failedTests: string[] = [];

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

/**
 * 剥离注释（块注释逐字替换为空白、保留换行结构；整行 // 注释剔除），
 * 供源码级断言只在「纯代码」上匹配——注释里提及 key 不算数。
 * （与 tests/question-pending-shared.test.ts 同款 helper。）
 */
function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .split('\n')
    .filter((l) => !l.trim().startsWith('//'))
    .join('\n');
}

const proactiveA = await import('../src/features/proactive.ts');
const proactiveB = (await import('../src/features/proactive.ts?instance=2')) as typeof proactiveA;

// ── 账本落盘目录（测试自管，与 fakeHome 分离）──────────────
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-ledger-shared-'));
const knownUsersFile = path.join(tmpDir, 'known-users.json');

/** 每个用例前置：账本重定向到 tmpDir + 清内存态（含定时器）+ 删落盘文件 */
function freshLedger(): void {
  proactiveA.setKnownUsersStorageDirForTest(tmpDir);
  proactiveA.resetKnownUsersStateForTest();
  fs.rmSync(knownUsersFile, { force: true });
}

type Row = { openid: string };

function readRows(): Row[] {
  return JSON.parse(fs.readFileSync(knownUsersFile, 'utf-8')) as Row[];
}

const SLOT_KEY_NAME = 'openclaw-qqbot.proactiveKnownUsers.ledger';

// ── 1. 前提自检 ──────────────────────────────────────────

console.log('\n=== 前提自检：?instance=2 得到的是不同模块实例 ===');

await test('?instance=2 产生第二个模块实例（不同 namespace / 不同函数引用）', () => {
  assert.notEqual(proactiveB, proactiveA, '?instance=2 必须产生第二个模块实例，否则双实例检查无意义');
  assert.notEqual(
    proactiveB.recordKnownUser,
    proactiveA.recordKnownUser,
    'recordKnownUser 不应是同一函数引用（确是两个模块实例）',
  );
  assert.notEqual(
    proactiveB.flushKnownUsers,
    proactiveA.flushKnownUsers,
    'flushKnownUsers 不应是同一函数引用（确是两个模块实例）',
  );
});

// ── 2. 跨实例共享账本 ────────────────────────────────────

console.log('\n=== 跨实例共享账本：A 记账 ⇒ B flush 落盘同一份 pending/cache ===');

await test('双实例：A recordKnownUser ⇒ B flushKnownUsers 把该条落进同一 known-users.json', async () => {
  freshLedger();
  // A 记账（此刻首次异步加载尚未完成 ⇒ 走 pending 分支）；落盘必须由 B 实例完成
  // ——若两个实例各持一份 pending / dirty，B 的 flush 就不会带上 A 的记录。
  proactiveA.recordKnownUser({
    type: 'c2c',
    openid: 'SHARED-LEDGER-A',
    accountId: 'default',
    nickname: 'from-a',
    lastInteractionAt: Date.now(),
  });
  await proactiveB.flushKnownUsers();
  const rows = readRows();
  const found = rows.find((u) => u.openid === 'SHARED-LEDGER-A');
  assert.ok(found, 'B 实例的 flush 必须落盘 A 实例记的账（pending / cache / dirty 是同一份）');
  assert.equal((found as { nickname?: string }).nickname, 'from-a', '昵称随共享条目一并落盘');
});

// ── 3. 跨实例共享重置 ────────────────────────────────────

console.log('\n=== 跨实例共享重置：A reset ⇒ B 看到未加载状态（经落盘产物观测） ===');

await test('双实例：A resetKnownUsersStateForTest 后，B flush 走重加载且不沿用被清掉的缓存', async () => {
  freshLedger();
  // ① A 先落一条 X（cache 已加载且含 X）
  proactiveA.recordKnownUser({
    type: 'c2c', openid: 'RESET-X', accountId: 'default', lastInteractionAt: Date.now(),
  });
  await proactiveA.flushKnownUsers();
  assert.ok(readRows().some((u) => u.openid === 'RESET-X'), '前置：X 应已落盘');

  // ② A reset（清缓存 / pending / 失败计数 / dirty，自增 loadGeneration）
  proactiveA.resetKnownUsersStateForTest();

  // ③ 测试直接改写盘上文件为 EXT（绕开模块，制造「盘上 ≠ 旧内存」的判据）
  fs.writeFileSync(
    knownUsersFile,
    JSON.stringify([{ type: 'c2c', openid: 'RESET-EXT', accountId: 'default', firstInteractionAt: Date.now(), lastInteractionAt: Date.now() }]),
    'utf-8',
  );

  // ④ B 记账 + flush：共享 slot ⇒ B 看到未加载状态 ⇒ 必须重读盘（拿到 EXT）并
  //    合并 pending Y；若 A 的 reset 没作用到共享 slot，B 会沿用旧缓存 {X} ⇒
  //    产物里不会有 EXT。
  proactiveB.recordKnownUser({
    type: 'c2c', openid: 'RESET-Y', accountId: 'default', lastInteractionAt: Date.now(),
  });
  await proactiveB.flushKnownUsers();

  const openids = readRows().map((u) => u.openid);
  assert.ok(openids.includes('RESET-EXT'), 'EXT 进盘说明 B 走了重加载（A 的 reset 已作用到共享状态）');
  assert.ok(openids.includes('RESET-Y'), 'B 的记账照常合并落盘');
  assert.ok(!openids.includes('RESET-X'), 'X 不得出现——说明被清掉的是同一份缓存，而非沿用旧内存表');
});

// ── 4. 跨实例并发 flush（smoke——串行链私有化由守卫兜底，见头注释第 4 条）──

console.log('\n=== 跨实例并发 flush：均落盘、无丢失（smoke，不具判别力） ===');

await test('双实例：A、B 并发 flush 均落盘、无丢失（smoke——串行链私有化由 shared-module-state 守卫兜底，本例不具判别力）', async () => {
  freshLedger();
  proactiveA.recordKnownUser({
    type: 'c2c', openid: 'CHAIN-FROM-A', accountId: 'default', lastInteractionAt: Date.now(),
  });
  proactiveB.recordKnownUser({
    type: 'c2c', openid: 'CHAIN-FROM-B', accountId: 'default', lastInteractionAt: Date.now(),
  });
  // ⚠️ #180 评审推演：本例不具判别力——两次并发 flush 各自 `await` 的是同一个
  // 在途 loadPromise（共享 slot），加载完成后写的是同一份完整缓存 {A,B}，
  // 内容相同 ⇒ 即使 flushChain 被私有化（各实例一条链），rename 先后无关、
  // 文件内容仍是 {A,B}，本例照样绿。拦住「flushChain 私有化」的是
  // tests/shared-module-state.test.ts 的「裸顶层可变 let 缺标记」规则。
  // 有判别力的形态（首个 writeFile 延迟 + 延迟期间另一实例 record + flush）
  // 属后续加固，另开 issue 跟踪。
  await Promise.all([proactiveA.flushKnownUsers(), proactiveB.flushKnownUsers()]);
  const openids = readRows().map((u) => u.openid);
  assert.ok(openids.includes('CHAIN-FROM-A'), 'A 的记录必须落盘');
  assert.ok(openids.includes('CHAIN-FROM-B'), 'B 的记录必须落盘（同一串行链上合并，无丢失）');
});

// ── 5. 源码级反向锁 ──────────────────────────────────────

console.log('\n=== 源码级反向锁（剥离注释后）：sharedState slot 必须存在、todo 标记必为零 ===');

const RAW_SRC = fs.readFileSync(join(ROOT, 'src/features/proactive.ts'), 'utf8');
const STRIPPED_SRC = stripComments(RAW_SRC);

await test("proactive.ts 必须保留 sharedState('proactiveKnownUsers.ledger') 调用（key 改名 = 换新状态）", () => {
  assert.match(
    STRIPPED_SRC,
    /sharedState\s*(?:<[^()]*>)?\s*\(\s*'proactiveKnownUsers\.ledger'/,
    "proactive.ts 必须包含 sharedState('proactiveKnownUsers.ledger') 调用",
  );
});

await test('proactive.ts 不得再出现任何 shared-state:todo( 标记（todo 白名单已清空）', () => {
  // 扫原始源码（含注释）：迁移完成后任何形式的 todo 标记都应清零
  assert.ok(
    !RAW_SRC.includes('shared-state:todo('),
    'proactive.ts 里仍有 shared-state:todo( 标记——迁移应把 11 处标记全部移除',
  );
});

// ── 收尾：清定时器 + globalThis slot 键，恢复 HOME 并删除临时目录 ──

proactiveA.setKnownUsersStorageDirForTest(null); // 清掉去抖定时器 + 复位内存态
delete (globalThis as unknown as Record<symbol, unknown>)[Symbol.for(SLOT_KEY_NAME)];

if (realHome === undefined) delete process.env.HOME;
else process.env.HOME = realHome;
fs.rmSync(fakeHome, { recursive: true, force: true });
fs.rmSync(tmpDir, { recursive: true, force: true });

console.log(`\n—— 结果：${passed} 通过, ${failed} 失败 ——`);
if (failed > 0) {
  console.error(`失败用例: ${failedTests.join(' | ')}`);
  process.exitCode = 1;
}
