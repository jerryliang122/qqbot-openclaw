/**
 * SDK 1.1.0 升级回归守卫（PR-1）
 *
 * 1.1.0 有两处行为变化会直接影响插件的网关语义：
 *   a. `MAX_RECONNECT_ATTEMPTS` 默认值从 100 变成 `Infinity`——无限重连会让
 *      「重连耗尽 → `bot.start()` reject → 框架感知失败并重启」这条兜底失效，
 *      插件必须**显式**给回有限预算（现钉 100 = 1.0.4 默认值）。
 *   b. 启动失败改为以 `GatewayError` reject `bot.start()`——插件必须把失败
 *      **继续往上抛**（框架的通道启动任务靠这个 rejection 判定失败并进入重启
 *      监督），吞掉只会得到无信息量的「channel exited without an error」。
 *
 * 另：SDK 1.0.5 起新增 `disconnected` 事件，插件据此把 status 的 `connected`
 * 置回 false（长断线期间不再对外谎报「已连接」）。
 *
 * 覆盖到**真实 lifecycle 接线**：驱动 `startAccountWithCredentialRecovery`，
 * 验证 SDK 触发 `disconnected` 后对外 status 的 `connected` 确实变 false——
 * lifecycle 里 `onDisconnected → setStatus` 那条接线被删/改 no-op 时本文件必红。
 *
 * 运行方式: npx tsx tests/sdk-1.1.0-reconnect-status.test.ts
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GatewayError, GatewayErrorCode } from '@tencent-connect/qqbot-nodejs';
import { MAX_RECONNECT_ATTEMPTS } from '@tencent-connect/qqbot-nodejs/protocol';
import { QQBotGateway } from '../src/gateway/qqbot-gateway.js';
import { disconnectedStatusPatch, startAccountWithCredentialRecovery } from '../src/gateway/lifecycle.js';
import { getGateway, unregisterGateway } from '../src/outbound/outbound-service.js';
import { setQQBotRuntime } from '../src/runtime.js';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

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
    console.log(`  ✗ ${name}\n    ${msg}`);
    failed++;
    failedTests.push(name);
  }
}

function group(title: string): void {
  console.log(`\n=== ${title} ===`);
}

// ── 假 bot（真实 QQBotGateway 原型 + mock bot，不触网不落盘）──

interface MockBot {
  bot: any;
  emit: (event: string, ...args: any[]) => void;
}

function makeGateway(startImpl?: () => Promise<void>): { gw: any; mock: MockBot; errors: string[] } {
  const handlers = new Map<string, Array<(...args: any[]) => void>>();
  const errors: string[] = [];
  const bot: any = {
    on(event: string, handler: (...args: any[]) => void) {
      const arr = handlers.get(event) ?? [];
      arr.push(handler);
      handlers.set(event, arr);
      return bot;
    },
    start: startImpl ?? (async () => {}),
    stop: async () => {},
  };
  const log: any = {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: (m: string) => { errors.push(m); },
  };
  log.child = () => log;

  const gw: any = Object.create(QQBotGateway.prototype);
  gw.account = { accountId: 'acct-sdk-110' };
  gw.log = log;
  gw.bot = bot;

  return {
    gw,
    errors,
    mock: {
      bot,
      emit: (event: string, ...args: any[]) => {
        for (const h of handlers.get(event) ?? []) h(...args);
      },
    },
  };
}

group('重连预算');

await test('SDK 默认已是无限重连（Infinity）——插件必须显式给有限预算', () => {
  assert.equal(
    MAX_RECONNECT_ATTEMPTS,
    Infinity,
    `SDK 的 MAX_RECONNECT_ATTEMPTS 应为 Infinity（实际 ${String(MAX_RECONNECT_ATTEMPTS)}）。` +
      `\n    若默认值变了，重新评估插件显式预算是否还需要、取值是否合理。`,
  );
});

await test('构造 QQBot 时显式传了有限的重连预算（100 = 1.0.4 默认值）', () => {
  const src = readFileSync(join(ROOT, 'src/gateway/qqbot-gateway.ts'), 'utf8');
  assert.ok(
    /reconnect:\s*\{\s*maxAttempts:\s*RECONNECT_MAX_ATTEMPTS\s*\}/.test(src),
    'QQBot 构造未传 reconnect.maxAttempts——SDK 1.1.0 默认无限重连，' +
      '「重连耗尽 → start() reject → 框架重启」这条兜底会失效。',
  );
  assert.ok(
    /const\s+RECONNECT_MAX_ATTEMPTS\s*=\s*100\s*;/.test(src),
    '重连预算应为 100（1.0.4 的默认值），不得静默改数。',
  );
});

group('disconnected 事件 → status.connected');

await test('SDK 的 disconnected 事件被接住并回调给上层', async () => {
  const { gw, mock } = makeGateway();
  const seen: any[] = [];
  await gw.start({ onDisconnected: (e: any) => seen.push(e) });

  mock.emit('disconnected', { code: 4009, reason: 'server requested reconnect', willReconnect: true });

  assert.equal(seen.length, 1, 'disconnected 事件应回调一次');
  assert.equal(seen[0].code, 4009);
  assert.equal(seen[0].willReconnect, true);
});

await test('断线补丁只翻 connected，不动 running / lastConnectedAt', () => {
  const patched = disconnectedStatusPatch({
    running: true,
    connected: true,
    lastConnectedAt: 1234,
  });
  assert.equal(patched.connected, false, '断线后 connected 必须为 false');
  assert.equal(patched.running, true, 'running 不应被断线改写（账号进程仍在）');
  assert.equal(patched.lastConnectedAt, 1234, 'lastConnectedAt 不应被断线改写');
});

group('bot.start() 失败');

await test('启动失败：继续向上抛（框架靠 rejection 感知失败并重启）', async () => {
  const boom = new GatewayError(
    'Max reconnect attempts reached (100)',
    GatewayErrorCode.RETRY_EXHAUSTED,
    4009,
  );
  const { gw } = makeGateway(async () => { throw boom; });

  let caught: unknown;
  try {
    await gw.start();
  } catch (err) {
    caught = err;
  }
  assert.equal(caught, boom, 'start() 的失败必须原样抛给上层，不能被吞掉');
});

await test('启动失败：走既有 onError 口径（status.lastError 有值）', async () => {
  const boom = new GatewayError('Gateway closed (4915): banned', GatewayErrorCode.FATAL_CLOSE, 4915);
  const { gw, errors } = makeGateway(async () => { throw boom; });

  const reported: Error[] = [];
  let caught: unknown;
  try {
    await gw.start({ onError: (e: Error) => reported.push(e) });
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, '应抛出');
  assert.equal(reported.length, 1, 'onError 应被调用一次');
  assert.equal(reported[0].message, boom.message);
  assert.ok(
    errors.some((m) => m.includes('Gateway start failed')),
    `应记一条 error 日志（实际：${JSON.stringify(errors)}）`,
  );
});

group('lifecycle 接线（真实入口）');

await test('真实 lifecycle：SDK 触发 disconnected → 对外 status.connected 变 false', async () => {
  // 隔离 HOME：插件的 session/媒体目录挂在 ~/.openclaw/qqbot 下，别落进真实用户目录
  const tmpHome = mkdtempSync(join(tmpdir(), 'qqbot-sdk110-'));
  const prevHome = process.env.HOME;
  const prevBase = process.env.QQBOT_BASE_URL;
  const prevTokenBase = process.env.QQBOT_TOKEN_BASE_URL;
  process.env.HOME = tmpHome;
  // 令牌/网关地址指向本地不可达端口 ⇒ 启动快速失败（预期），全程不触外网
  process.env.QQBOT_BASE_URL = 'http://127.0.0.1:1';
  process.env.QQBOT_TOKEN_BASE_URL = 'http://127.0.0.1:1';

  const accountId = 'sdk110-lifecycle';
  // 前置状态：已连接（ready/resumed 之后的形态）
  const status: Record<string, unknown> = {
    running: true,
    connected: true,
    lastConnectedAt: 1_700_000_000_000,
  };
  const controller = new AbortController();
  const ctx: any = {
    account: {
      accountId,
      appId: '102400000',
      clientSecret: 'fake-secret',
      secretSource: 'config',
      markdownSupport: false,
      enabled: true,
      config: { transport: 'websocket' },
    },
    abortSignal: controller.signal,
    cfg: {},
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    getStatus: () => ({ ...status }),
    setStatus: (s: Record<string, unknown>) => { Object.assign(status, s); },
  };

  setQQBotRuntime({ version: '2026.11.12' } as any);

  let startPromise: Promise<unknown> | undefined;
  try {
    // 不 await：启动必然失败（令牌拉不到），但 `disconnected` 监听器在此之前已挂上
    startPromise = startAccountWithCredentialRecovery(ctx).catch((e) => e);
    const gw = getGateway(accountId);
    assert.ok(gw, 'lifecycle 应已注册 gateway');
    assert.equal(status.connected, true, '前置：status 应处于「已连接」');

    // 用 SDK 自己的事件分发路径触发 disconnected（TS `private` 只在编译期生效）
    await (gw.bot as any).emit('disconnected', {
      code: 4009,
      reason: 'server requested reconnect',
      willReconnect: true,
    });

    assert.equal(
      status.connected,
      false,
      'SDK 触发 disconnected 后，插件对外 status.connected 必须变 false'
      + '（lifecycle 的 onDisconnected → setStatus 接线被删/改 no-op 时本例必须变红）。',
    );
  } finally {
    controller.abort();
    await startPromise?.catch(() => undefined);
    unregisterGateway(accountId);
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevBase === undefined) delete process.env.QQBOT_BASE_URL; else process.env.QQBOT_BASE_URL = prevBase;
    if (prevTokenBase === undefined) delete process.env.QQBOT_TOKEN_BASE_URL; else process.env.QQBOT_TOKEN_BASE_URL = prevTokenBase;
    // 临时 HOME 的清理放到进程退出时：ref-index store 的初始化是异步的，
    // 在这里立刻删目录会让它的落盘报 ENOENT（噪声，且与断言无关）。
    process.on('exit', () => rmSync(tmpHome, { recursive: true, force: true }));
  }
});

console.log(`\n${'='.repeat(50)}`);
if (failed > 0) {
  console.log(`✗ ${failed} failed, ${passed} passed`);
  for (const name of failedTests) console.log(`  - ${name}`);
  process.exit(1);
}
console.log(`✓ ${passed} passed`);
