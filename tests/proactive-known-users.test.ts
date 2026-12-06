/**
 * proactive 已知用户记账回归测试 —— issue #133
 *
 * 覆盖：
 * 1. **入站热路径无同步文件 IO**：`recordKnownUser` 期间 `statSync` /
 *    `readFileSync` / `writeFileSync` / `existsSync` 调用数为 0；
 * 2. **去抖合并写盘**：连续 N 条消息在窗口内只触发 1 次写盘（不是 N 次）；
 * 3. **上限**：内存与落盘都按 `MAX_KNOWN_USERS` 封顶（超限淘汰最旧）；
 * 4. **TTL**：超过 TTL 未交互的条目被淘汰；
 * 5. **语义不变**：键仍是 `accountId:type:openid`，`firstInteractionAt`
 *    保留首次交互时刻，昵称沿用最近一次非空昵称；
 * 6. **日志脱敏**：INFO 日志不得落完整 openid（根级 Security 红线）。
 *
 * 运行方式: npx tsx tests/proactive-known-users.test.ts
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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
    console.log(`  ✗ ${name}\n    ${msg}`);
    failed++;
    failedTests.push(name);
  }
}

const {
  recordKnownUser,
  listKnownUsers,
  getKnownUser,
  flushKnownUsers,
  setKnownUsersStorageDirForTest,
  resetKnownUsersStateForTest,
} = await import('../src/features/proactive.ts');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-known-users-'));
const knownUsersFile = path.join(tmpDir, 'known-users.json');

/** 计数同步 FS 调用（入站热路径必须为 0） */
function countSyncFsCalls<T>(fn: () => T): { result: T; calls: number } {
  const names = ['statSync', 'readFileSync', 'writeFileSync', 'existsSync', 'appendFileSync'] as const;
  const originals = names.map((n) => fs[n]);
  let calls = 0;
  for (const name of names) {
    (fs as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => {
      calls += 1;
      return (originals[names.indexOf(name)] as (...a: unknown[]) => unknown)(...args);
    };
  }
  try {
    return { result: fn(), calls };
  } finally {
    names.forEach((name, i) => {
      (fs as unknown as Record<string, unknown>)[name] = originals[i];
    });
  }
}

/** 计数异步写盘次数 */
function countWrites<T>(fn: () => Promise<T>): Promise<{ result: T; writes: number }> {
  const original = fs.promises.writeFile;
  let writes = 0;
  (fs.promises as unknown as Record<string, unknown>).writeFile = async (...args: unknown[]) => {
    writes += 1;
    return (original as (...a: unknown[]) => unknown)(...args);
  };
  return fn()
    .then((result) => ({ result, writes }))
    .finally(() => {
      (fs.promises as unknown as Record<string, unknown>).writeFile = original;
    });
}

console.log('\n=== proactive 已知用户记账（issue #133） ===');

await test('入站热路径（recordKnownUser）无同步文件 IO', () => {
  setKnownUsersStorageDirForTest(tmpDir);
  resetKnownUsersStateForTest();
  fs.rmSync(knownUsersFile, { force: true });
  const { calls } = countSyncFsCalls(() => {
    for (let i = 0; i < 50; i += 1) {
      recordKnownUser({
        type: 'c2c',
        openid: `openid-${i}`,
        accountId: 'default',
        nickname: 'n',
        lastInteractionAt: Date.now(),
      });
    }
  });
  assert.equal(calls, 0, `入站热路径不得有同步文件 IO（实际 ${calls} 次）`);
});

await test('连续多条消息在去抖窗口内只触发 1 次写盘', async () => {
  setKnownUsersStorageDirForTest(tmpDir);
  resetKnownUsersStateForTest();
  fs.rmSync(knownUsersFile, { force: true });
  for (let i = 0; i < 20; i += 1) {
    recordKnownUser({
      type: 'c2c',
      openid: `user-${i}`,
      accountId: 'default',
      lastInteractionAt: Date.now(),
    });
  }
  const { writes } = await countWrites(async () => {
    await flushKnownUsers();
  });
  assert.equal(writes, 1, `20 条消息应合并成 1 次写盘（实际 ${writes} 次）`);
});

await test('落盘内容是已知用户数组，且保留首次交互时刻', async () => {
  setKnownUsersStorageDirForTest(tmpDir);
  resetKnownUsersStateForTest();
  fs.rmSync(knownUsersFile, { force: true });
  const t0 = Date.now() - 60_000; // TTL 之内（TTL = 30 天）
  recordKnownUser({
    type: 'c2c', openid: 'AAA', accountId: 'default', nickname: 'first', lastInteractionAt: t0,
  });
  await flushKnownUsers();
  recordKnownUser({
    type: 'c2c', openid: 'AAA', accountId: 'default', nickname: '', lastInteractionAt: t0 + 1000,
  });
  await flushKnownUsers();

  const raw = JSON.parse(fs.readFileSync(knownUsersFile, 'utf-8')) as Array<{
    openid: string; firstInteractionAt: number; lastInteractionAt: number; nickname?: string;
  }>;
  assert.equal(raw.length, 1);
  assert.equal(raw[0]!.firstInteractionAt, t0, '首次交互时刻必须保留');
  assert.equal(raw[0]!.lastInteractionAt, t0 + 1000);
  assert.equal(raw[0]!.nickname, 'first', '昵称沿用最近一次非空值');
});

await test('已知用户语义不变：键 = accountId:type:openid', () => {
  setKnownUsersStorageDirForTest(tmpDir);
  resetKnownUsersStateForTest();
  fs.rmSync(knownUsersFile, { force: true });
  recordKnownUser({
    type: 'group', openid: 'GRP', accountId: 'acc1', lastInteractionAt: Date.now(),
  });
  const found = getKnownUser('group', 'GRP', 'acc1');
  assert.ok(found, '按 (type, openid, accountId) 应能查到');
  assert.equal(found!.accountId, 'acc1');
  const listed = listKnownUsers({ accountId: 'acc1' });
  assert.equal(listed.length, 1);
});

await test('上限：内存与落盘都封顶（超限淘汰最旧）', async () => {
  setKnownUsersStorageDirForTest(tmpDir);
  resetKnownUsersStateForTest();
  fs.rmSync(knownUsersFile, { force: true });
  const base = Date.now() - 60_000; // TTL 之内
  // 写 5200 条（> 上限 5000）
  for (let i = 0; i < 5_200; i += 1) {
    recordKnownUser({
      type: 'c2c',
      openid: `user-${i}`,
      accountId: 'default',
      lastInteractionAt: base + i,
    });
  }
  await flushKnownUsers();
  const raw = JSON.parse(fs.readFileSync(knownUsersFile, 'utf-8')) as unknown[];
  assert.ok(raw.length <= 5_000, `落盘条数必须封顶（实际 ${raw.length}）`);
  const listed = listKnownUsers({});
  assert.ok(listed.length <= 5_000, `内存条数必须封顶（实际 ${listed.length}）`);
  // 最旧的被淘汰、最新的仍在
  assert.ok(!listed.some((u) => u.openid === 'user-0'), '最旧的应被淘汰');
  assert.ok(listed.some((u) => u.openid === 'user-5199'), '最新的应保留');
});

await test('TTL：超过 TTL 未交互的条目被淘汰', async () => {
  setKnownUsersStorageDirForTest(tmpDir);
  resetKnownUsersStateForTest();
  fs.rmSync(knownUsersFile, { force: true });
  const now = Date.now();
  const old = now - 31 * 24 * 60 * 60_000; // 31 天前
  recordKnownUser({
    type: 'c2c', openid: 'OLD', accountId: 'default', lastInteractionAt: old,
  });
  recordKnownUser({
    type: 'c2c', openid: 'NEW', accountId: 'default', lastInteractionAt: now,
  });
  await flushKnownUsers();
  const raw = JSON.parse(fs.readFileSync(knownUsersFile, 'utf-8')) as Array<{ openid: string }>;
  assert.equal(raw.length, 1, '超 TTL 的条目应被淘汰');
  assert.equal(raw[0]!.openid, 'NEW');
});

await test('日志脱敏：INFO 日志不得落完整 openid', async () => {
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const src = readFileSync(join(import.meta.dirname, '..', 'src/features/proactive.ts'), 'utf8');
  // 记账日志必须走 shortId()
  assert.match(src, /Recorded user:.*shortId\(/, '记账日志必须用 shortId() 脱敏 openid');
  // 发送日志同理
  const rawLogs = [...src.matchAll(/log\.info\(`([^`]*)`\)/g)].map((m) => m[1]!);
  for (const line of rawLogs) {
    assert.ok(
      !/\$\{to\}|\$\{user\.openid\}|\$\{key\}/.test(line),
      `日志里出现未脱敏的标识符：${line}`,
    );
  }
});

await test('落盘是原子写（临时文件 + rename），不留半截文件', async () => {
  setKnownUsersStorageDirForTest(tmpDir);
  resetKnownUsersStateForTest();
  fs.rmSync(knownUsersFile, { force: true });
  recordKnownUser({
    type: 'c2c', openid: 'ATOMIC', accountId: 'default', lastInteractionAt: Date.now(),
  });
  await flushKnownUsers();
  assert.ok(fs.existsSync(knownUsersFile), '目标文件应存在');
  assert.ok(!fs.existsSync(`${knownUsersFile}.tmp`), '临时文件应已被 rename 掉');
});

fs.rmSync(tmpDir, { recursive: true, force: true });

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.log('失败用例:');
  for (const t of failedTests) console.log(`  - ${t}`);
  process.exit(1);
}
