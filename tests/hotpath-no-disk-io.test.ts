/**
 * 热路径「全程不读盘」守卫 —— issue #140 / #143
 *
 * 根级红线（AGENTS.md § Security）：
 * > `resolveQQBotAccount` 是热路径（每次出站发送都解析一次账号），全程不读盘
 * > ——同步 `stat`/`readFileSync` 会阻塞事件循环。
 *
 * 本测试用 `fs` 探针锁死该红线：
 * 1. `resolveQQBotAccount` / `resolveDefaultQQBotAccountId` /
 *    `inspectQQBotAccount` 在**任何入参组合**下都不产生同步 FS 调用；
 * 2. 凭据暂存备份机制已整体移除（issue #143）⇒ 源码里不再有任何引用，
 *    机制文件本身也不存在。
 *
 * 运行方式: npx tsx tests/hotpath-no-disk-io.test.ts
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  inspectQQBotAccount,
  resolveDefaultQQBotAccountId,
  resolveQQBotAccount,
} from '../src/config.js';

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

/** 统计同步 FS 调用次数 */
function countSyncFsCalls<T>(fn: () => T): number {
  const names = [
    'statSync', 'readFileSync', 'writeFileSync', 'existsSync', 'openSync', 'readdirSync',
  ] as const;
  const originals = names.map((n) => fs[n]);
  let calls = 0;
  names.forEach((name, i) => {
    (fs as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => {
      calls += 1;
      return (originals[i] as (...a: unknown[]) => unknown)(...args);
    };
  });
  try {
    fn();
  } finally {
    names.forEach((name, i) => {
      (fs as unknown as Record<string, unknown>)[name] = originals[i];
    });
  }
  return calls;
}

const root = join(import.meta.dirname, '..');

function join(...parts: string[]): string {
  return path.join(...parts);
}

console.log('\n=== 热路径不读盘（issue #140 / #143） ===');

const CFGS: Array<{ name: string; cfg: unknown }> = [
  { name: '内联密钥', cfg: { channels: { qqbot: { appId: 'A', clientSecret: 'S' } } } },
  { name: '凭据文件', cfg: { channels: { qqbot: { appId: 'A', clientSecretFile: '/etc/qqbot/secret' } } } },
  { name: '无任何凭据', cfg: { channels: { qqbot: { appId: 'A' } } } },
  { name: '空配置', cfg: { channels: { qqbot: {} } } },
  {
    name: '命名账号（部分可运行）',
    cfg: {
      channels: {
        qqbot: {
          appId: 'STALE',
          accounts: { live: { appId: 'L', clientSecret: 'S' }, dead: { appId: 'D' } },
        },
      },
    },
  },
];

for (const { name, cfg } of CFGS) {
  await test(`resolveQQBotAccount：${name} ⇒ 零同步 FS 调用`, () => {
    const calls = countSyncFsCalls(() => {
      resolveQQBotAccount(cfg as never, undefined);
      resolveQQBotAccount(cfg as never, 'live');
    });
    assert.equal(calls, 0, `账号解析不得读盘（实际 ${calls} 次同步 FS 调用）`);
  });

  await test(`resolveDefaultQQBotAccountId：${name} ⇒ 零同步 FS 调用`, () => {
    const calls = countSyncFsCalls(() => {
      resolveDefaultQQBotAccountId(cfg as never);
    });
    assert.equal(calls, 0, `默认账号解析不得读盘（实际 ${calls} 次同步 FS 调用）`);
  });

  await test(`inspectQQBotAccount：${name} ⇒ 零同步 FS 调用`, () => {
    const calls = countSyncFsCalls(() => {
      inspectQQBotAccount(cfg as never, undefined);
    });
    assert.equal(calls, 0, `只读巡检不得读盘（实际 ${calls} 次同步 FS 调用）`);
  });
}

await test('凭据暂存备份机制已移除（源码零引用 + 文件不存在）', () => {
  assert.equal(
    fs.existsSync(join(root, 'src/features/credential-backup.ts')),
    false,
    '凭据暂存备份模块应已删除',
  );
  const srcDir = join(root, 'src');
  const offenders: string[] = [];
  // 只查**可执行引用**（import / 调用）：注释里的历史提及不算
  const codeRef = /from\s+['"][^'"]*credential-backup[^'"]*['"]|loadCredentialBackup\s*\(|saveCredentialBackup\s*\(/;
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.name.endsWith('.ts')) continue;
      const content = fs.readFileSync(full, 'utf8');
      if (codeRef.test(content)) offenders.push(path.relative(root, full));
    }
  };
  walk(srcDir);
  assert.deepEqual(offenders, [], `src/ 下仍有凭据备份的代码引用：${offenders.join(', ')}`);
});

await test('无凭据来源 ⇒ 账号不可运行（机制移除后的新语义）', () => {
  const cfg = {
    channels: { qqbot: { appId: 'STALE', accounts: { live: { appId: 'L', clientSecret: 'S' } } } },
  } as never;
  assert.equal(resolveDefaultQQBotAccountId(cfg), 'live');
  const dead = {
    channels: { qqbot: { appId: 'STALE', accounts: { dead: { appId: 'D' } } } },
  } as never;
  assert.equal(resolveDefaultQQBotAccountId(dead), 'default', '无凭据来源的账号不可运行');
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.log('失败用例:');
  for (const t of failedTests) console.log(`  - ${t}`);
  process.exit(1);
}
