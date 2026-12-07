/**
 * proactive 已知用户记账回归测试 —— issue #133
 *
 * 覆盖：
 * 1. **入站热路径无同步文件 IO**：`recordKnownUser` 期间 `statSync` /
 *    `readFileSync` / `writeFileSync` / `existsSync` 调用数为 0；
 * 2. **去抖合并写盘**：连续 N 条消息在窗口内只触发 1 次写盘（不是 N 次）；
 * 3. **上限**：落盘（= 裁剪后的内存表）按 `MAX_KNOWN_USERS` 封顶（超限淘汰最旧）；
 * 4. **TTL**：超过 TTL 未交互的条目被淘汰；
 * 5. **语义不变**：键仍是 `accountId:type:openid`，`firstInteractionAt`
 *    保留首次交互时刻，昵称沿用最近一次非空昵称；
 * 6. **日志脱敏**：INFO 日志不得落完整 openid（根级 Security 红线）；
 * 7. **读错保护（#151 review）**：非 ENOENT 读错不得把空表当权威快照——
 *    已有 `known-users.json` 不被空内容覆盖；
 * 8. **写失败重试（#151 review）**：写/rename 失败保留 dirty 退避重试
 *    （3 次上限，之后等下次 recordKnownUser 重新计次）；
 * 9. **唯一临时文件（#151 review）**：tmp 文件名带 pid+UUID、`wx` 独占创建、
 *    失败后不留遗留 tmp、rename 失败清理；
 * 10. **pending 合并（#151 review）**：加载完成前同一用户多条记录保留最早
 *     交互时刻、最新 lastInteractionAt 与任一非空昵称；
 * 11. **安装时裁剪（#151 review）**：TTL / 条数上限在安装与落盘时生效；
 * 12. **自动持久化（#151 review）**：不显式 flush 也由去抖定时器落盘。
 *
 * 断言口径（issue #172 方案 A）：模块的「读账本 + 发送」半边（查询导出 /
 * 主动发送 / 广播）已移除，本测试**全部经由落盘产物验证**——
 * `recordKnownUser(...)` → `await flushKnownUsers()` → 读测试目录里的
 * `known-users.json`（结构 = `KnownUser[]`），过滤在测试内自己做。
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
  flushKnownUsers,
  setKnownUsersStorageDirForTest,
  resetKnownUsersStateForTest,
  setFlushDebounceMsForTest,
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

const sleep = (ms: number): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** 轮询等待条件成立（供异步重试链路的断言用） */
async function waitFor(cond: () => boolean, label: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await sleep(20);
  }
  throw new Error(`waitFor 超时：${label}`);
}

/** 临时替换对象上的方法（沿用 countWrites 的猴子补丁做法），返回恢复函数 */
function patchFn(obj: object, name: string, impl: (...args: never[]) => unknown): () => void {
  const holder = obj as unknown as Record<string, unknown>;
  const original = holder[name];
  holder[name] = impl as unknown;
  return () => {
    holder[name] = original;
  };
}

/** 构造带 code 的注入错误（模拟 EACCES 等非 ENOENT 读错） */
function errWithCode(code: string): Error {
  return Object.assign(new Error(`${code}: injected by test`), { code });
}

/** 列出数据目录里遗留的 tmp 文件 */
function leftoverTmpFiles(): string[] {
  return fs.readdirSync(tmpDir).filter((f) => f.startsWith('known-users.json.') && f.endsWith('.tmp'));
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

await test('已知用户语义不变：键 = accountId:type:openid', async () => {
  setKnownUsersStorageDirForTest(tmpDir);
  resetKnownUsersStateForTest();
  fs.rmSync(knownUsersFile, { force: true });
  recordKnownUser({
    type: 'group', openid: 'GRP', accountId: 'acc1', lastInteractionAt: Date.now(),
  });
  await flushKnownUsers();
  const raw = JSON.parse(fs.readFileSync(knownUsersFile, 'utf-8')) as Array<{
    type: string; openid: string; accountId: string;
  }>;
  const found = raw.find((u) => u.type === 'group' && u.openid === 'GRP' && u.accountId === 'acc1');
  assert.ok(found, '按 (type, openid, accountId) 记账的条目应落盘');
  assert.equal(found!.accountId, 'acc1');
  // 键含 accountId：同 openid 同 type、不同账号 ⇒ 两个独立条目
  recordKnownUser({
    type: 'group', openid: 'GRP', accountId: 'acc2', lastInteractionAt: Date.now(),
  });
  await flushKnownUsers();
  const after = JSON.parse(fs.readFileSync(knownUsersFile, 'utf-8')) as Array<{
    openid: string; accountId: string;
  }>;
  assert.equal(after.filter((u) => u.openid === 'GRP').length, 2, '同 openid 不同 accountId 必须是独立条目（键含 accountId）');
  // 同一三元组重复记账必须合并，不得产生重复条目
  recordKnownUser({
    type: 'group', openid: 'GRP', accountId: 'acc1', lastInteractionAt: Date.now() + 1,
  });
  await flushKnownUsers();
  const final = JSON.parse(fs.readFileSync(knownUsersFile, 'utf-8')) as Array<{
    openid: string; accountId: string;
  }>;
  assert.equal(final.filter((u) => u.openid === 'GRP' && u.accountId === 'acc1').length, 1, '同一 accountId:type:openid 重复记账必须合并为一条');
});

await test('上限：落盘封顶（超限淘汰最旧；落盘内容即裁剪后的内存表）', async () => {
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
  // flush 在序列化前对同一张内存表 pruneUsers ⇒ 落盘产物即裁剪后的内存表
  const raw = JSON.parse(fs.readFileSync(knownUsersFile, 'utf-8')) as Array<{ openid: string }>;
  assert.ok(raw.length <= 5_000, `落盘条数必须封顶（实际 ${raw.length}）`);
  assert.ok(!raw.some((u) => u.openid === 'user-0'), '最旧的应被淘汰');
  assert.ok(raw.some((u) => u.openid === 'user-5199'), '最新的应保留');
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
  assert.deepEqual(
    leftoverTmpFiles(),
    [],
    `临时文件应已被 rename 掉（唯一文件名形态 known-users.json.<pid>.<uuid>.tmp），实际遗留: ${leftoverTmpFiles().join(', ')}`,
  );
});

// ===== #151 review 第二轮：pending 合并 / 只读裁剪 / 自动持久化 =====

await test('pending 合并：加载完成前同一用户多条记录保留最早交互时刻与非空昵称', async () => {
  setKnownUsersStorageDirForTest(tmpDir);
  resetKnownUsersStateForTest();
  fs.rmSync(knownUsersFile, { force: true });
  const t0 = Date.now() - 60_000;
  // 同步连发 3 条（此刻首次异步加载尚未完成 ⇒ 全走 pending 分支）。
  // 后两条昵称故意为空：替换式 pending 会丢掉第一条的非空昵称，并把
  // firstInteractionAt 推到最晚时刻；lastInteractionAt 则必须取最新。
  recordKnownUser({
    type: 'c2c', openid: 'MERGE', accountId: 'default', nickname: 'early-nick', lastInteractionAt: t0,
  });
  recordKnownUser({
    type: 'c2c', openid: 'MERGE', accountId: 'default', nickname: '', lastInteractionAt: t0 + 1000,
  });
  recordKnownUser({
    type: 'c2c', openid: 'MERGE', accountId: 'default', nickname: '', lastInteractionAt: t0 + 2000,
  });
  await flushKnownUsers();
  const raw = JSON.parse(fs.readFileSync(knownUsersFile, 'utf-8')) as Array<{
    openid: string; firstInteractionAt: number; lastInteractionAt: number; nickname?: string;
  }>;
  const u = raw.find((x) => x.openid === 'MERGE');
  assert.ok(u, '合并后的用户应落盘');
  assert.equal(u!.firstInteractionAt, t0, '首次交互时刻必须保留最早');
  assert.equal(u!.lastInteractionAt, t0 + 2000, 'lastInteractionAt 必须取最新（TTL / 淘汰依据）');
  assert.equal(u!.nickname, 'early-nick', '早期的非空昵称不得丢失');
});

await test('安装时裁剪：文件里的过期 / 超量条目在加载后的落盘产物里不可见', async () => {
  setKnownUsersStorageDirForTest(tmpDir);
  resetKnownUsersStateForTest();
  fs.rmSync(knownUsersFile, { force: true });
  const now = Date.now();
  type Row = {
    type: string; openid: string; accountId: string;
    firstInteractionAt: number; lastInteractionAt: number;
  };
  // 文件里塞 > 上限的条目 + 一条超 TTL 的（parseKnownUsers 过滤 TTL，
  // 条数上限留给 installLoaded 的 pruneUsers）
  const rows: Row[] = Array.from({ length: 5_050 }, (_, i) => ({
    type: 'c2c', openid: `BULK-${i}`, accountId: 'default',
    firstInteractionAt: now, lastInteractionAt: now - 1000 + i,
  }));
  rows.push({
    type: 'c2c', openid: 'STALE-FILE', accountId: 'default',
    firstInteractionAt: now, lastInteractionAt: now - 31 * 24 * 60 * 60_000,
  });
  fs.writeFileSync(knownUsersFile, JSON.stringify(rows), 'utf-8');

  // 触发加载 + 落盘：加载会合并 pending 增量、按上限与 TTL 裁剪后写回
  recordKnownUser({
    type: 'c2c', openid: 'PROBE', accountId: 'default', lastInteractionAt: now,
  });
  await flushKnownUsers();
  const after = JSON.parse(fs.readFileSync(knownUsersFile, 'utf-8')) as Array<{ openid: string }>;
  assert.ok(after.length <= 5_000, `安装后须封顶到上限（实际 ${after.length}）`);
  assert.ok(!after.some((u) => u.openid === 'STALE-FILE'), '文件里的过期条目不可见');
  assert.ok(after.some((u) => u.openid === 'PROBE'), '加载期间的新记账应合并落盘');

  // 安装之后再追加一条「过期」记录（全新 key ⇒ 采用其旧时刻）；落盘产物
  // 必须裁掉它（缓存老化保护，非仅文件解析期过滤）。
  recordKnownUser({
    type: 'c2c', openid: 'STALE-MEM', accountId: 'default',
    lastInteractionAt: now - 31 * 24 * 60 * 60_000,
  });
  await flushKnownUsers();
  const final = JSON.parse(fs.readFileSync(knownUsersFile, 'utf-8')) as Array<{ openid: string }>;
  assert.ok(!final.some((u) => u.openid === 'STALE-MEM'), '安装后新增的过期记录不得落盘');
  assert.ok(final.length <= 5_000, '追加记录后仍须封顶');
});

await test('自动持久化：只调 recordKnownUser、不显式 flush，去抖刷新最终落盘', async () => {
  setKnownUsersStorageDirForTest(tmpDir);
  resetKnownUsersStateForTest();
  setFlushDebounceMsForTest(25); // 压小去抖窗口
  fs.rmSync(knownUsersFile, { force: true });
  // 关键：全程不调用 flushKnownUsers()，落盘只能来自 scheduleFlush 排的定时器。
  recordKnownUser({
    type: 'c2c', openid: 'AUTO', accountId: 'default', lastInteractionAt: Date.now(),
  });
  await waitFor(
    () => {
      if (!fs.existsSync(knownUsersFile)) return false;
      try {
        const rows = JSON.parse(fs.readFileSync(knownUsersFile, 'utf-8') as string) as Array<{ openid: string }>;
        return rows.some((u) => u.openid === 'AUTO');
      } catch {
        return false; // 原子 rename 前可能撞上半截读取，下一轮再查
      }
    },
    '已安排的去抖刷新应把 AUTO 自动落盘',
  );
  setFlushDebounceMsForTest(null);
});

// ===== #151 review：读错保护 / 写失败重试 / 唯一临时文件 =====

await test('读错保护：非 ENOENT 读错不得把空表当权威快照（已有文件不被覆盖）', async () => {
  setKnownUsersStorageDirForTest(tmpDir);
  resetKnownUsersStateForTest();
  setFlushDebounceMsForTest(25); // 加速退避重试窗口
  fs.rmSync(knownUsersFile, { force: true });
  const existing = [
    { type: 'c2c', openid: 'KEEP-1', accountId: 'default', firstInteractionAt: Date.now(), lastInteractionAt: Date.now() },
    { type: 'group', openid: 'KEEP-2', accountId: 'acc1', firstInteractionAt: Date.now(), lastInteractionAt: Date.now() },
  ];
  fs.writeFileSync(knownUsersFile, JSON.stringify(existing), 'utf-8');
  const before = fs.readFileSync(knownUsersFile, 'utf-8');

  // 注入异步读错（EACCES；模块只经 fs.promises.readFile 读盘）。
  // 断言用读走补丁前的原函数，避免注入错误把断言本身炸掉。
  const realReadFileSync = fs.readFileSync.bind(fs);
  const restoreAsyncRead = patchFn(fs.promises, 'readFile', async () => {
    throw errWithCode('EACCES');
  });
  try {
    // 异步路径：record + flush 必须被阻塞，不能把空表写回
    recordKnownUser({
      type: 'c2c', openid: 'NEWBIE', accountId: 'default', lastInteractionAt: Date.now(),
    });
    await flushKnownUsers(); // 应被「无权威快照」守卫跳过
    // 覆盖两次退避重试（25×2=50ms、25×4=100ms）直至暂停
    await sleep(600);
    assert.equal(
      realReadFileSync(knownUsersFile, 'utf-8'),
      before,
      '读错期间 known-users.json 必须保持原样（不得被空表覆盖）',
    );
    assert.deepEqual(leftoverTmpFiles(), [], '读错期间不得产生遗留 tmp 文件');
  } finally {
    restoreAsyncRead();
  }

  // 恢复后：既有用户 + 读错期间的增量都必须保住（无数据丢失）
  await flushKnownUsers();
  const after = JSON.parse(fs.readFileSync(knownUsersFile, 'utf-8')) as Array<{ openid: string }>;
  const openids = after.map((u) => u.openid).sort();
  assert.deepEqual(openids, ['KEEP-1', 'KEEP-2', 'NEWBIE'], '恢复后既有用户与增量应合并落盘');
  setFlushDebounceMsForTest(null);
});

await test('写失败重试：写盘失败保留 dirty 退避重试，最终成功落盘', async () => {
  setKnownUsersStorageDirForTest(tmpDir);
  resetKnownUsersStateForTest();
  setFlushDebounceMsForTest(25);
  fs.rmSync(knownUsersFile, { force: true });
  const original = fs.promises.writeFile;
  let writeCalls = 0;
  const restore = patchFn(fs.promises, 'writeFile', async (...args: never[]) => {
    writeCalls += 1;
    if (writeCalls === 1) throw errWithCode('EACCES'); // 第一次失败，其后放行
    return (original as (...a: never[]) => unknown)(...args);
  });
  try {
    recordKnownUser({
      type: 'c2c', openid: 'RETRY-1', accountId: 'default', lastInteractionAt: Date.now(),
    });
    await waitFor(
      () => fs.existsSync(knownUsersFile)
        && JSON.parse(fs.readFileSync(knownUsersFile, 'utf-8') as string).some((u: { openid: string }) => u.openid === 'RETRY-1'),
      '写失败后重试应最终落盘 RETRY-1',
    );
    assert.ok(writeCalls >= 2, `应至少重试过一次（实际写盘调用 ${writeCalls} 次）`);
    assert.deepEqual(leftoverTmpFiles(), [], '重试成功后不得遗留 tmp 文件');
  } finally {
    restore();
  }
  setFlushDebounceMsForTest(null);
});

await test('写失败上限：连续失败 3 次后暂停自动重试，新的 recordKnownUser 重新计次', async () => {
  setKnownUsersStorageDirForTest(tmpDir);
  resetKnownUsersStateForTest();
  setFlushDebounceMsForTest(25);
  fs.rmSync(knownUsersFile, { force: true });
  let writeCalls = 0;
  const restore = patchFn(fs.promises, 'writeFile', async () => {
    writeCalls += 1;
    throw errWithCode('EACCES'); // 一直失败
  });
  try {
    recordKnownUser({
      type: 'c2c', openid: 'FAIL-1', accountId: 'default', lastInteractionAt: Date.now(),
    });
    // 尝试序列：去抖 25ms → 退避 50ms → 退避 100ms = 3 次尝试后暂停
    await sleep(1_000);
    assert.equal(writeCalls, 3, `连续失败应在 3 次尝试后暂停（实际 ${writeCalls} 次）`);
    await sleep(600);
    assert.equal(writeCalls, 3, '暂停后不得继续自动重试');

    // 新的记账活动 ⇒ 重新计次再试
    recordKnownUser({
      type: 'c2c', openid: 'FAIL-2', accountId: 'default', lastInteractionAt: Date.now(),
    });
    await waitFor(() => writeCalls > 3, '新 recordKnownUser 后应重新尝试落盘');
  } finally {
    restore();
  }
  setFlushDebounceMsForTest(null);
});

await test('唯一临时文件名 + wx 独占创建：两次落盘的 tmp 路径互不相同', async () => {
  setKnownUsersStorageDirForTest(tmpDir);
  resetKnownUsersStateForTest();
  fs.rmSync(knownUsersFile, { force: true });
  const tmpPaths: string[] = [];
  const flags: unknown[] = [];
  const original = fs.promises.writeFile;
  const restore = patchFn(fs.promises, 'writeFile', async (file: never, _data: never, opts: never) => {
    tmpPaths.push(String(file));
    flags.push((opts as { flag?: string } | undefined)?.flag);
    return (original as (...a: never[]) => unknown)(file, _data, opts);
  });
  try {
    recordKnownUser({ type: 'c2c', openid: 'TMP-A', accountId: 'default', lastInteractionAt: Date.now() });
    await flushKnownUsers();
    recordKnownUser({ type: 'c2c', openid: 'TMP-B', accountId: 'default', lastInteractionAt: Date.now() });
    await flushKnownUsers();
  } finally {
    restore();
  }
  assert.ok(tmpPaths.length >= 2, `应捕获到两次 tmp 写入（实际 ${tmpPaths.length} 次）`);
  assert.notEqual(tmpPaths[0], tmpPaths[1], '两次落盘的 tmp 路径必须互不相同（不得用固定 .tmp）');
  for (const p of tmpPaths) {
    assert.match(p, /known-users\.json\.\d+\.[0-9a-f-]+\.tmp$/, `tmp 文件名应带 pid + 随机后缀：${p}`);
  }
  for (const flag of flags) {
    assert.equal(flag, 'wx', 'tmp 写入必须用独占创建（flag: wx）');
  }
});

await test('rename 失败：遗留 tmp 必须被清理，随后重试成功落盘', async () => {
  setKnownUsersStorageDirForTest(tmpDir);
  resetKnownUsersStateForTest();
  setFlushDebounceMsForTest(25);
  fs.rmSync(knownUsersFile, { force: true });
  const original = fs.promises.rename;
  let renameCalls = 0;
  const restore = patchFn(fs.promises, 'rename', async (...args: never[]) => {
    renameCalls += 1;
    if (renameCalls === 1) throw errWithCode('EIO'); // 首次 rename 失败
    return (original as (...a: never[]) => unknown)(...args);
  });
  try {
    recordKnownUser({ type: 'c2c', openid: 'RN-1', accountId: 'default', lastInteractionAt: Date.now() });
    await flushKnownUsers(); // 本次失败 ⇒ catch 内应 rm 掉 tmp
    assert.deepEqual(leftoverTmpFiles(), [], 'rename 失败后不得遗留 tmp 文件');
  } finally {
    restore();
  }
  // 退避重试（rename 已恢复）应最终成功
  await waitFor(
    () => fs.existsSync(knownUsersFile)
      && JSON.parse(fs.readFileSync(knownUsersFile, 'utf-8') as string).some((u: { openid: string }) => u.openid === 'RN-1'),
    'rename 失败重试后应落盘 RN-1',
  );
  setFlushDebounceMsForTest(null);
});

fs.rmSync(tmpDir, { recursive: true, force: true });

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.log('失败用例:');
  for (const t of failedTests) console.log(`  - ${t}`);
  process.exit(1);
}
