/**
 * 运行时注入 / 适配器 / dispatch 杂项模块级状态 sharedState 迁移 · 守卫测试
 * （issue #147 B2 C3 S3）
 *
 * 这批状态靠**生命周期 setter 注入**或纯进程内登记，双加载（jiti / 二次加载
 * 产生另一个模块实例）下各持一份、互相看不见：
 * - `src/runtime.ts` 的 runtime 槽位——`setQQBotRuntime` 只注入到实例 A，
 *   实例 B 的 runtime 恒为 null（getQQBotRuntime 抛 not initialized，
 *   issue #15 `Bot "<accountId>" not running` 同款病）；退出钩子标记同理，
 *   双加载下会重复安装（迁移后共享 ⇒ 全进程只装一次，更好）；
 * - `src/bot-instance.ts` 的 _openclawVersion——第二实例恒 'unknown'，
 *   UserAgent / 版本能力门控读到假版本；
 * - `src/setup/login.ts` 的 pendingSessions——实例 A 登记的扫码会话实例 B
 *   查不到 ⇒ waitQrLogin 恒报「没有正在进行的登录会话」；
 * - `src/adapter/webhook.ts` 的 sharedTargets / _routeUnregisters——实例 A
 *   close() 的 unregister 清不掉实例 B 注册的路由，target 查找分裂；
 * - 其余一次性标记 / 去重集合（dispatch / ingress-evidence / attachment /
 *   outbound-service）分裂只影响日志一次性与去重，同批迁移。
 *
 * 本文件锁定（issue #147 B2 C3 S3 验收标准）：
 * 1. globalThis 桥：本批 11 个 Symbol 键在 globalThis 上都是预期形态
 *    （槽位对象 / Map / Set），且初值与迁移前逐字一致；
 * 2. 双实例行为级：`?instance=2` 动态导入拿到**不同**模块实例（先断言，
 *    否则后续检查无意义）——A 经 setter / 登记写入，B 必须读到同一份
 *    （runtime 同一对象、版本同值、登录会话与 webhook target 同条目）；
 *    退出钩子标记共享 ⇒ 双加载重复注入不重复安装（process 监听器计数不变）；
 * 3. 清理：测试结束还原 runtime 槽位为 null、版本为 'unknown'、清掉
 *    globalThis 键，进程正常退出（setQQBotRuntime 装的 beforeExit/SIGINT/
 *    SIGTERM 钩子不得挂住测试进程——本文件跑完即验证）。
 *
 * 运行方式: npx tsx tests/runtime-adapter-misc-shared.test.ts
 */
import assert from 'node:assert/strict';
import type { PluginRuntime } from 'openclaw/plugin-sdk';
import type { WebhookRequestHandler } from '@tencent-connect/qqbot-nodejs';
import * as runtimeA from '../src/runtime.js';
import * as botA from '../src/bot-instance.js';
import * as loginA from '../src/setup/login.js';
import * as webhookA from '../src/adapter/webhook.js';
// 加载型导入：使对应模块求值、其 sharedState 键完成挂载（供下方形态断言）
import * as dispatchA from '../src/dispatch/dispatch.js';
import * as evidenceA from '../src/dispatch/ingress-evidence.js';
import * as attachmentA from '../src/middleware/attachment.js';
import * as outboundA from '../src/outbound/outbound-service.js';

void dispatchA;
void evidenceA;
void attachmentA;
void outboundA;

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
    console.error(`  ✗ ${name}\n    ${msg}`);
    failed++;
    failedTests.push(name);
  }
}

// ── globalThis 桥键（与各源文件 sharedState('<key>' 一一对应）──

const SHARED_KEYS = [
  'runtime',
  'runtime.flags',
  'botInstance.openclawVersion',
  'login.pendingSessions',
  'webhook.sharedTargets',
  'webhook.routeUnregisters',
  'dispatch.flags',
  'dispatch.roomEventDegradedGroups',
  'ingressEvidence.flags',
  'attachment.flags',
  'outboundService.gatewayFallbackLogged',
] as const;

const keySymbol = (key: string) => Symbol.for(`openclaw-qqbot.${key}`);
const globalStore = globalThis as unknown as Record<symbol, unknown>;

function cleanGlobal(): void {
  for (const key of SHARED_KEYS) delete globalStore[keySymbol(key)];
}

// ── 1. globalThis 桥：11 个键都在，初值与迁移前逐字一致 ──

group('globalThis 桥：11 个键挂载且初值不变');

await test('runtime 槽位初始为 null，退出钩子标记初始为 false', () => {
  const slot = globalStore[keySymbol('runtime')] as { current: PluginRuntime | null } | undefined;
  assert.ok(slot && typeof slot === 'object' && 'current' in slot, 'runtime 槽位应挂 globalThis（{ current } 形态）');
  assert.equal(slot.current, null, 'runtime 槽位初值必须是 null（单实例零行为变更）');
  const flags = globalStore[keySymbol('runtime.flags')] as { exitHooksInstalled: boolean } | undefined;
  assert.ok(flags && typeof flags === 'object', 'runtime.flags 应挂 globalThis');
  assert.equal(flags.exitHooksInstalled, false, 'exitHooksInstalled 初值必须是 false');
});

await test('openclawVersion 槽位初值为 unknown', () => {
  const slot = globalStore[keySymbol('botInstance.openclawVersion')] as { value: string } | undefined;
  assert.ok(slot && typeof slot === 'object' && 'value' in slot, '版本槽位应挂 globalThis（{ value } 形态）');
  assert.equal(slot.value, 'unknown', '版本初值必须仍是 unknown');
  assert.equal(botA.getOpenClawVersion(), 'unknown');
});

await test('login / webhook 注册表与 dispatch / outbound 去重集合都是 Map/Set', () => {
  assert.ok(globalStore[keySymbol('login.pendingSessions')] instanceof Map, 'login.pendingSessions 应是 Map');
  assert.ok(globalStore[keySymbol('webhook.sharedTargets')] instanceof Map, 'webhook.sharedTargets 应是 Map');
  assert.ok(globalStore[keySymbol('webhook.routeUnregisters')] instanceof Map, 'webhook.routeUnregisters 应是 Map');
  assert.ok(globalStore[keySymbol('dispatch.roomEventDegradedGroups')] instanceof Set, 'roomEventDegradedGroups 应是 Set');
  assert.ok(globalStore[keySymbol('outboundService.gatewayFallbackLogged')] instanceof Set, 'gatewayFallbackLogged 应是 Set');
  const dispatchFlags = globalStore[keySymbol('dispatch.flags')] as { frameworkQueueAnnounced: boolean } | undefined;
  assert.ok(dispatchFlags && dispatchFlags.frameworkQueueAnnounced === false, 'dispatch.flags 应挂 globalThis 且初值 false');
  const evidenceFlags = globalStore[keySymbol('ingressEvidence.flags')] as { custodyAttachedNoticeLogged: boolean } | undefined;
  assert.ok(evidenceFlags && evidenceFlags.custodyAttachedNoticeLogged === false, 'ingressEvidence.flags 应挂 globalThis 且初值 false');
  const attachmentFlags = globalStore[keySymbol('attachment.flags')] as { legacySttWarned: boolean } | undefined;
  assert.ok(attachmentFlags && attachmentFlags.legacySttWarned === false, 'attachment.flags 应挂 globalThis 且初值 false');
});

// ── 2. 双实例：setter 注入 / 登记跨实例可见 ──

group('双实例：A 注入 ⇒ B 读到同一份（?query 双导入）');

/** tsx 对本地 TS 文件的 `?query` 导入会重新求值 ⇒ 真正的第二个模块实例 */
const runtimeB = (await import('../src/runtime.ts?instance=2')) as typeof runtimeA;
const botB = (await import('../src/bot-instance.ts?instance=2')) as typeof botA;
const loginB = (await import('../src/setup/login.ts?instance=2')) as typeof loginA;
const webhookB = (await import('../src/adapter/webhook.ts?instance=2')) as typeof webhookA;

await test('前提自检：?query 双导入得到的是不同的 namespace 对象', () => {
  assert.notStrictEqual(runtimeB, runtimeA, '?query 必须产生第二个 runtime 模块实例，否则双实例检查无意义');
  assert.notStrictEqual(botB, botA, '?query 必须产生第二个 bot-instance 模块实例');
  assert.notStrictEqual(loginB, loginA, '?query 必须产生第二个 login 模块实例');
  assert.notStrictEqual(webhookB, webhookA, '?query 必须产生第二个 webhook 模块实例');
  assert.notStrictEqual(
    loginB._pendingSessionsForTest,
    loginA._pendingSessionsForTest,
    '两个实例的观察出口函数引用必须不同（确是两个模块实例）',
  );
});

await test('runtime：A setQQBotRuntime ⇒ B getQQBotRuntime 拿到同一对象', () => {
  // 最小假 runtime：setQQBotRuntime 只读 version 并装退出钩子；钩子的 flush
  // 全部 try/catch 吞错、无保活定时器 ⇒ 测试进程正常退出（本文件跑完即验证）。
  const fake = { version: '2026.11.12' } as unknown as PluginRuntime;
  runtimeA.setQQBotRuntime(fake);
  assert.strictEqual(runtimeA.getQQBotRuntime(), fake);
  assert.strictEqual(
    runtimeB.getQQBotRuntime(),
    fake,
    '第二实例必须读到同一 runtime——迁移前 B 恒 null（getQQBotRuntime 抛 not initialized，#15 同款病）',
  );
  assert.strictEqual(runtimeB.tryGetQQBotRuntime(), fake);
  // 槽位真身在 globalThis 那份共享对象上
  const slot = globalStore[keySymbol('runtime')] as { current: PluginRuntime | null };
  assert.strictEqual(slot.current, fake);
  // B 侧复位 ⇒ A 同样可见（同一份槽位，不是各持一份）
  runtimeB._runtimeSlotForTest().current = null;
  assert.strictEqual(runtimeA.tryGetQQBotRuntime(), null, 'B 复位槽位后 A 必须同样读到 null（共享同一份）');
  // A 重新注入仍走通（setter 不受复位影响）
  runtimeA.setQQBotRuntime(fake);
  assert.strictEqual(runtimeB.getQQBotRuntime(), fake);
});

await test('runtime：退出钩子标记共享 ⇒ 双加载重复注入不重复安装', () => {
  const flagsA = globalStore[keySymbol('runtime.flags')] as { exitHooksInstalled: boolean };
  assert.equal(flagsA.exitHooksInstalled, true, 'A 注入 runtime 后钩子应标记为已安装');
  const beforeExitBefore = process.listenerCount('beforeExit');
  const sigintBefore = process.listenerCount('SIGINT');
  // 第二实例再注入（不同对象）——标记是同一份共享对象 ⇒ 不得重复安装钩子
  const fake2 = { version: '2026.11.12' } as unknown as PluginRuntime;
  runtimeB.setQQBotRuntime(fake2);
  assert.equal(
    process.listenerCount('beforeExit'),
    beforeExitBefore,
    '双加载下重复注入不得重复安装 beforeExit 钩子（共享标记只装一次）',
  );
  assert.equal(process.listenerCount('SIGINT'), sigintBefore, 'SIGINT 钩子同样不得重复安装');
  // 注入本身必须生效且跨实例可见（覆盖前一个用例的槽位值）
  assert.strictEqual(runtimeB.getQQBotRuntime(), fake2, 'B 槽位应指向最新注入的 runtime');
  assert.strictEqual(runtimeA.getQQBotRuntime(), fake2, 'A 必须同步看到 B 的注入（同一份槽位）');
});

await test('openclawVersion：A setOpenClawVersion ⇒ B 读到同值；falsy 不写入（语义逐字保持）', () => {
  botA.setOpenClawVersion('1.2.3');
  assert.strictEqual(botB.getOpenClawVersion(), '1.2.3', '第二实例必须读到同一版本——迁移前恒 unknown，版本门控失效');
  const slot = globalStore[keySymbol('botInstance.openclawVersion')] as { value: string };
  assert.strictEqual(slot.value, '1.2.3');
  // 「truthy 才写入」语义保持：空串不得覆盖
  botA.setOpenClawVersion('');
  assert.strictEqual(botB.getOpenClawVersion(), '1.2.3', 'falsy 版本不得覆盖（原 if (version) 守卫逐字保持）');
  assert.ok(botA.buildUserAgent().includes('OpenClaw/1.2.3'), 'UserAgent 必须读到共享槽位的版本');
});

await test('login.pendingSessions：A 登记 ⇒ B 查到；B 清理 ⇒ A 查不到', () => {
  const mapA = loginA._pendingSessionsForTest();
  const mapB = loginB._pendingSessionsForTest();
  assert.strictEqual(mapA, mapB, '两个实例必须拿到同一份 pendingSessions Map');
  assert.strictEqual(mapA, globalStore[keySymbol('login.pendingSessions')], '注册表必须就是 globalThis 上那份');
  const fakeSession = { credentialsPromise: Promise.resolve([]), dispose: () => {} };
  mapA.set('acct-shared', fakeSession);
  assert.strictEqual(mapB.get('acct-shared'), fakeSession, 'A 登记的扫码会话 B 必须查到——迁移前 waitQrLogin 恒报无会话');
  mapB.delete('acct-shared');
  assert.equal(mapA.has('acct-shared'), false, 'B 清理后 A 同样查不到（同一份 Map）');
});

await test('webhook.sharedTargets：A 注册 ⇒ B 读到同一 target', () => {
  const targetsA = webhookA._sharedTargetsForTest();
  const targetsB = webhookB._sharedTargetsForTest();
  assert.strictEqual(targetsA, targetsB, '两个实例必须拿到同一份 sharedTargets Map');
  const handler: WebhookRequestHandler = (async () => ({ status: 200 })) as WebhookRequestHandler;
  targetsA.set('/qqbot/test-path', [
    { path: '/qqbot/test-path', accountId: 'acct-w', appId: 'app-w', clientSecret: 'sec-w', handler },
  ]);
  const fromB = targetsB.get('/qqbot/test-path');
  assert.ok(fromB && fromB.length === 1, 'B 必须读到 A 注册的 target 数组');
  assert.strictEqual(fromB[0]?.accountId, 'acct-w', 'A 注册的 target B 必须可读——迁移前 target 查找分裂');
  assert.strictEqual(fromB[0]?.handler, handler);
  // 反向：B 侧清理 A 同样可见
  targetsB.delete('/qqbot/test-path');
  assert.equal(targetsA.has('/qqbot/test-path'), false);
});

// ── 3. 清理：还原槽位 / 清空容器 / 删 globalThis 键 ──

runtimeA._runtimeSlotForTest().current = null;
botA.setOpenClawVersion('unknown');
loginA._pendingSessionsForTest().clear();
webhookA._sharedTargetsForTest().clear();
cleanGlobal();

// ── 汇总 ─────────────────────────────────────────────────

console.log(`\n${passed} passed, ${failed} failed`);
if (failedTests.length > 0) {
  console.error('Failed tests:');
  for (const t of failedTests) console.error(`  - ${t}`);
  process.exit(1);
}
