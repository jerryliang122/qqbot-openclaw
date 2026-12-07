/**
 * 出站 / 配额 / 锚点 / 事实库模块级状态 sharedState 迁移守卫（issue #147 B2 C3 S2）
 *
 * 出站侧 8 个文件的 10 处模块级状态（msgid-cache 登记表、quota-manager 配额
 * 记账、access-notice 冷却表/每日计数/tokenSeq、proactive-budget 预算观测、
 * group-mode-store / push-authorization-store 观测存储、ref-index-store 单例
 * 注册表、history-store 惰性槽位）此前是裸模块级 Map / 可变 let：插件被
 * jiti / 二次加载成两个模块实例时各持一份——A 实例登记的锚点 B 实例查不到
 * ⇒ 锚点失效；配额计数 / msg_seq 发号分裂 ⇒ 40054005；群历史各写各的 ⇒
 * rolling 永不裁剪；ref-index 两实例各自回放/追加同一个 JSONL ⇒ 双写撕裂。
 * 现统一迁到 sharedState（src/utils/shared-state.ts，挂
 * globalThis[Symbol.for('openclaw-qqbot.<key>')]，与 issue #15 / #147 B2
 * 前三波同款修法）。
 *
 * 本文件锁定（issue #147 B2 C3 S2 验收标准）：
 * 1. 前提自检：`?instance=2` 对 8 个模块都产生**第二个模块实例**
 *    （不同 namespace / 不同函数引用），否则跨实例检查无意义；
 * 2. 行为级双实例：
 *    - historyStore：A 调 getHistoryStore() 创建 ⇒ B 的
 *      trimGroupHistoryAfterLastBot / clearGroupHistory 作用在**同一份**上；
 *      且 A、B 都没调 getHistoryStore() 时 clearGroupHistory 仍是空操作、
 *      **不创建 store**（「null 直到首次 getHistoryStore()」语义保持，
 *      不得改成「用到就创建」——那是行为变更）；
 *    - msgidCache.cache：A 登记 ⇒ B 查到接收时刻；B evict ⇒ A 也查不到；
 *    - quotaManager.quotaCache：A 预注册+记账发号 ⇒ B 读到同一计数、
 *      msg_seq 跨实例连续；`__test_getQuotaCache` 两实例同一 Map；
 *    - refIndexStore.stores：同账号两实例返回**同一** PersistedRefIndexStore；
 *    - accessNotice / proactiveBudget / groupModeStore / pushAuthorizationStore：
 *      A 写 ⇒ B 读到；B 的 `_reset*` 测试钩子对 A 同样生效（钩子继续可用）。
 * 3. 源码级反向锁（剥离注释后）：10 个 `sharedState('<key>'` 调用逐一存在
 *    （key 改名 = 换新状态 = 双加载修复失效）。
 *
 * 本文件不创建定时器（所用出口都不含 setTimeout）；结束后清掉全部 10 个
 * globalThis 键。ref-index 出口在首次 get 时会建数据目录（getQQBotDataDir
 * mkdirSync），测试期把 HOME 挪进 tmpdir、收尾恢复并删除——不碰真实
 * ~/.openclaw（照 tests/access-notice.test.ts 同款做法）。
 *
 * 运行方式: npx tsx tests/outbound-quota-stores-shared.test.ts
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as historyA from '../src/features/history-store.js';
import * as msgidA from '../src/features/msgid-cache.js';
import * as quotaA from '../src/features/quota-manager.js';
import * as accessNoticeA from '../src/features/access-notice.js';
import * as proactiveBudgetA from '../src/features/proactive-budget.js';
import * as groupModeA from '../src/features/group-mode-store.js';
import * as pushAuthorizeA from '../src/features/push-authorization-store.js';
import * as refIndexA from '../src/features/ref-index-store.js';

// ref-index 单例在首次 get 时按 ~/.openclaw 建数据目录（getQQBotDataDir 会
// mkdirSync），测试期先把 HOME 挪进 tmpdir——本文件不得在真实 ~/.openclaw 下
// 留下任何产物。getHomeDir() 每次调用时才读 HOME，静态 import 不触发落盘
// （落盘调用都在 test() 回调内），收尾恢复并删掉临时 HOME。
const fakeHome = mkdtempSync(join(tmpdir(), 'qqbot-s2-home-'));
const realHome = process.env.HOME;
process.env.HOME = fakeHome;

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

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

// ── 共享键清单（与 src/features/ 各文件一一对应）──────────

const SHARED_KEYS = [
  'msgidCache.cache',
  'quotaManager.quotaCache',
  'accessNotice.lastSentAt',
  'accessNotice.dailyCounters',
  'accessNotice.tokenSeq',
  'proactiveBudget.counters',
  'groupModeStore.store',
  'pushAuthorizationStore.store',
  'refIndexStore.stores',
  'historyStore',
] as const;

const globalStore = globalThis as unknown as Record<symbol, unknown>;

/**
 * 清掉本文件的 10 个 globalThis 键（防止残留状态）。
 *
 * ⚠️ **只能在测试收尾调用、不得在 import 前预清理**：实例 A 的静态 import
 * 在模块求值时就把对象登记到 globalThis——此刻删键会让后续 `?instance=2`
 * 的 B 实例拿不到已登记的键、重新 `init()` 出第二份状态（恰恰是本文件要防
 * 的事故形态复现）。本文件每个进程只跑一次、键由模块加载首次创建，无需预清理。
 */
function cleanGlobal(): void {
  for (const key of SHARED_KEYS) delete globalStore[Symbol.for(`openclaw-qqbot.${key}`)];
}

// ── 实例 B：?instance=2 双导入 ───────────────────────────

const historyB = (await import('../src/features/history-store.ts?instance=2')) as typeof historyA;
const msgidB = (await import('../src/features/msgid-cache.ts?instance=2')) as typeof msgidA;
const quotaB = (await import('../src/features/quota-manager.ts?instance=2')) as typeof quotaA;
const accessNoticeB = (await import('../src/features/access-notice.ts?instance=2')) as typeof accessNoticeA;
const proactiveBudgetB = (await import('../src/features/proactive-budget.ts?instance=2')) as typeof proactiveBudgetA;
const groupModeB = (await import('../src/features/group-mode-store.ts?instance=2')) as typeof groupModeA;
const pushAuthorizeB = (await import('../src/features/push-authorization-store.ts?instance=2')) as typeof pushAuthorizeA;
const refIndexB = (await import('../src/features/ref-index-store.ts?instance=2')) as typeof refIndexA;

// ── 1. 前提自检 ──────────────────────────────────────────

group('前提自检：?instance=2 得到的是不同模块实例');

await test('8 个模块的 ?instance=2 namespace 与实例 A 全部不同', () => {
  const pairs: Array<[string, unknown, unknown]> = [
    ['history-store', historyB, historyA],
    ['msgid-cache', msgidB, msgidA],
    ['quota-manager', quotaB, quotaA],
    ['access-notice', accessNoticeB, accessNoticeA],
    ['proactive-budget', proactiveBudgetB, proactiveBudgetA],
    ['group-mode-store', groupModeB, groupModeA],
    ['push-authorization-store', pushAuthorizeB, pushAuthorizeA],
    ['ref-index-store', refIndexB, refIndexA],
  ];
  for (const [name, b, a] of pairs) {
    assert.notEqual(b, a, `?instance=2 必须为 ${name} 产生第二个模块实例，否则双实例检查无意义`);
  }
  assert.notEqual(quotaB.__test_getQuotaCache, quotaA.__test_getQuotaCache, '函数引用也必须不同（确是两个实例）');
});

// ── 2. historyStore：null 语义 + 跨实例同一份 ─────────────
// 注意顺序：本组必须在任何 getHistoryStore() 调用之前执行。

group('historyStore：null 直到首次 getHistoryStore()，之后两实例同一份');

const HISTORY_SLOT_KEY = Symbol.for('openclaw-qqbot.historyStore');
type Slot = { store: historyA.HistoryStore | null };
const slotOf = () => globalStore[HISTORY_SLOT_KEY] as Slot | undefined;

await test('import 后 holder 已挂 globalThis 且 store 为 null；clearGroupHistory 空操作、不创建 store', () => {
  const slot = slotOf();
  assert.ok(slot, 'historyStore holder 应在模块加载后挂上 globalThis');
  assert.equal(slot!.store, null, '未调 getHistoryStore() 前 store 必须是 null');

  // A / B 两实例的 clear / record / trim 在 null 态都是空操作，且不得创建 store
  historyA.clearGroupHistory('acc-h', 'group-h');
  historyB.recordOutboundToGroupHistory('acc-h', 'group-h', {
    messageId: 'm-none',
    senderId: 'bot',
    content: 'noop',
  }, 20);
  assert.equal(historyB.trimGroupHistoryAfterLastBot('acc-h', 'group-h', 20), 0, 'null 态 trim 返回 0');
  assert.equal(slotOf()!.store, null, '上述空操作不得创建 store（「用到就创建」是行为变更）');
});

await test('A getHistoryStore() 创建 ⇒ B 的 trim / clear 作用在同一份 store 上', () => {
  const acc = 'acc-hist-shared';
  const grp = 'group-hist-shared';
  const key = historyA.historyGroupKey(acc, grp);

  const storeA = historyA.getHistoryStore();
  assert.ok(slotOf()!.store, '首次 getHistoryStore() 后 slot.store 非 null');
  assert.strictEqual(historyB.getHistoryStore(), storeA, 'B 实例拿到的是同一个 store 对象');

  // A 写入：bot 出站经 recordOutboundToGroupHistory + 模拟一条人类入站
  historyA.recordOutboundToGroupHistory(acc, grp, {
    messageId: 'm-bot',
    senderId: 'bot',
    content: 'bot speaks',
  }, 20);
  storeA.append(key, { messageId: 'm-human', senderId: 'user', content: 'human talks', timestamp: Date.now() }, 20);

  // B 裁剪：删除最后一条 bot（含）之前 ⇒ 只剩 1 条人类消息
  assert.equal(historyB.trimGroupHistoryAfterLastBot(acc, grp, 20), 1, 'B 的裁剪必须作用于 A 写入的同一份 store');
  const listed = storeA.list(key, 100) as { messageId: string }[];
  assert.equal(listed.length, 1, '裁剪后只剩人类消息');
  assert.equal(listed[0]!.messageId, 'm-human');

  // B 清空 ⇒ A 也读不到
  historyB.clearGroupHistory(acc, grp);
  assert.equal((storeA.list(key, 100) as unknown[]).length, 0, 'B 的 clear 必须清空同一份 store');
});

// ── 3. msgidCache.cache ──────────────────────────────────

group('msgidCache.cache：A 登记 ⇒ B 查到；B evict ⇒ A 查不到');

await test('锚点登记表挂 globalThis 且是 Map', () => {
  assert.ok(globalStore[Symbol.for('openclaw-qqbot.msgidCache.cache')] instanceof Map);
});

await test('双实例：A cacheMsgId ⇒ B peekMsgIdReceivedAt 命中；B evictMsgId ⇒ A 也查不到', () => {
  msgidA.cacheMsgId('c2c', 'user-msgid-shared', 'MSG_SHARED_1', { receivedAt: 1_234_567 });
  assert.equal(
    msgidB.peekMsgIdReceivedAt('c2c', 'user-msgid-shared', 'MSG_SHARED_1'),
    1_234_567,
    'B 实例必须查到 A 登记的锚点（分裂 ⇒ 锚点失效 / 窗口重建失真）',
  );
  msgidB.evictMsgId('c2c', 'user-msgid-shared', 'MSG_SHARED_1');
  assert.equal(
    msgidA.peekMsgIdReceivedAt('c2c', 'user-msgid-shared', 'MSG_SHARED_1'),
    undefined,
    'B 的 evict 必须作用在同一份登记表上',
  );
});

// ── 4. quotaManager.quotaCache ───────────────────────────

group('quotaManager.quotaCache：A 记账发号 ⇒ B 读到同一计数、seq 连续');

await test('配额记账挂 globalThis 且是 Map；__test_getQuotaCache 两实例同一 Map', () => {
  assert.ok(globalStore[Symbol.for('openclaw-qqbot.quotaManager.quotaCache')] instanceof Map);
  assert.strictEqual(quotaB.__test_getQuotaCache(), quotaA.__test_getQuotaCache(), '测试钩子必须透传同一份共享 Map');
});

await test('双实例：A 预注册+消耗 ⇒ B 统计可见、B 续发 seq=2、A rollback 生效', () => {
  const acc = 'acc-quota-shared';
  quotaA.registerMsgIdWindow({ accountId: acc, msgId: 'MSG_Q_SHARED', scope: 'c2c', receivedAt: Date.now() });
  const r1 = quotaA.checkAndConsumePassiveReplyQuota({ accountId: acc, msgId: 'MSG_Q_SHARED', scope: 'c2c' });
  assert.ok(r1.canReply && r1.seq === 1, 'A 首次消耗发号 seq=1');
  assert.deepEqual(
    quotaB.getQuotaStats(acc, 'c2c'),
    { activeSessions: 1, totalUsage: 1 },
    'B 实例必须读到 A 的记账（分裂 ⇒ 配额计数分裂 / 重复发号）',
  );
  const r2 = quotaB.checkAndConsumePassiveReplyQuota({ accountId: acc, msgId: 'MSG_Q_SHARED', scope: 'c2c' });
  assert.ok(r2.canReply && r2.seq === 2, 'B 续发必须接在同一序列上（seq=2，分裂 ⇒ 40054005）');
  r2.rollback();
  assert.deepEqual(quotaA.getQuotaStats(acc, 'c2c'), { activeSessions: 1, totalUsage: 1 }, 'B 的 rollback 回滚 A 可见（count 1+1-1）');
  quotaA.clearQuotaCache();
  assert.equal(quotaB.getQuotaStats(acc, 'c2c').totalUsage, 0, 'clearQuotaCache 清的是共享实例（测试钩子继续可用）');
});

// ── 5. refIndexStore.stores ──────────────────────────────

group('refIndexStore.stores：同账号两实例同一 store 对象');

await test('双实例：同账号 getPersistedRefIndexStore 返回同一实例（splitting ⇒ JSONL 双写撕裂）', () => {
  const a = refIndexA.getPersistedRefIndexStore('acc-ref-shared-s2');
  const b = refIndexB.getPersistedRefIndexStore('acc-ref-shared-s2');
  assert.strictEqual(a, b, '两个模块实例必须拿到同一个 PersistedRefIndexStore 单例');
  assert.ok(a.isInitialized, '首次创建的 store 已完成磁盘回放初始化');
});

// ── 6. accessNotice / proactiveBudget / groupMode / pushAuthorize ──

group('其余观测 / 节流状态：A 写 ⇒ B 读到；B 的 _reset* 钩子对 A 生效');

await test('accessNotice：A 预留 ⇒ B 命中冷却；release 回滚跨实例生效；_resetAccessNotice 清共享表', () => {
  const now = 1_700_000_000_000;
  const params = { accountId: 'acc-notice-shared', scope: 'c2c' as const, id: 'user-notice-shared' };
  const r1 = accessNoticeA.reserveAccessNotice({ ...params, now });
  assert.ok(r1.allowed, 'A 首次预留应放行');
  const denied = accessNoticeB.reserveAccessNotice({ ...params, now: now + 1000 });
  assert.deepEqual(denied, { allowed: false, reason: 'cooldown' }, 'B 必须看到 A 的预留（分裂 ⇒ 节流失效刷屏）');
  r1.release();
  const r2 = accessNoticeB.reserveAccessNotice({ ...params, now: now + 2000 });
  assert.ok(r2.allowed, 'A 的 release 必须在 B 可见的共享表上回滚');
  accessNoticeB._resetAccessNotice();
  const r3 = accessNoticeA.reserveAccessNotice({ ...params, now: now + 3000 });
  assert.ok(r3.allowed, 'B 的 _reset 钩子清的是共享实例（A 的冷却已被清掉）');
  accessNoticeA._resetAccessNotice();
});

await test('proactiveBudget：A 记账 ⇒ B 读到同一计数；_resetProactiveBudget 清共享表', () => {
  proactiveBudgetA.recordProactiveSend('acc-budget-shared');
  proactiveBudgetA.recordProactiveSend('acc-budget-shared');
  assert.equal(proactiveBudgetB.getProactiveUsage('acc-budget-shared').count, 2, 'B 必须读到 A 的记账');
  proactiveBudgetB._resetProactiveBudget();
  assert.equal(proactiveBudgetA.getProactiveUsage('acc-budget-shared').count, 0, 'B 的 _reset 钩子清共享实例');
});

await test('groupModeStore：A 观测 ⇒ B 读到同一 facts；_resetGroupModeStore 清共享表', () => {
  assert.equal(groupModeA.recordGroupEvent('acc-gmode-shared', 'group-gmode-shared', 'GROUP_MESSAGE_CREATE', false), null, '首次观测不视为变化');
  assert.equal(
    groupModeA.recordGroupEvent('acc-gmode-shared', 'group-gmode-shared', 'GROUP_AT_MESSAGE_CREATE', true),
    'at',
    '模式变化返回新模式',
  );
  const facts = groupModeB.getGroupModeFacts('acc-gmode-shared', 'group-gmode-shared');
  assert.ok(facts && facts.mode === 'at' && facts.sawMsgElements === true, 'B 必须读到 A 的观测');
  groupModeB._resetGroupModeStore();
  assert.equal(groupModeA.getGroupModeFacts('acc-gmode-shared', 'group-gmode-shared'), undefined, 'B 的 _reset 钩子清共享实例');
});

await test('pushAuthorizationStore：A 记录 ⇒ B 累计同一 facts；_resetPushAuthorizeStore 清共享表', () => {
  const acc = 'acc-pushauth-shared';
  const peer = 'peer-pushauth-shared';
  const f1 = pushAuthorizeA.recordPushAuthorizeEvent(acc, peer, { eventType: 18, scope: 'c2c_push', optScene: 'setting' });
  assert.equal(f1.eventCount, 1);
  const f2 = pushAuthorizeB.recordPushAuthorizeEvent(acc, peer, { eventType: 20, scope: 'c2c_push', optScene: 'dialog' });
  assert.equal(f2.eventCount, 2, 'B 的累计必须接在 A 的事实上（分裂 ⇒ 事件数从 1 重数）');
  assert.equal(f2.lastEventType, 20, '最新事件类型按共享事实更新');
  pushAuthorizeB._resetPushAuthorizeStore();
  assert.equal(pushAuthorizeA.getPushAuthorizeFacts(acc, peer), undefined, 'B 的 _reset 钩子清共享实例');
});

// ── 3'. 源码级反向锁：10 个 sharedState key 逐一存在 ─────

group('源码级反向锁（剥离注释后）：10 个 sharedState 调用逐一存在');

const REQUIRED_CALLS: Array<[string, string]> = [
  ['src/features/msgid-cache.ts', 'msgidCache.cache'],
  ['src/features/quota-manager.ts', 'quotaManager.quotaCache'],
  ['src/features/access-notice.ts', 'accessNotice.lastSentAt'],
  ['src/features/access-notice.ts', 'accessNotice.dailyCounters'],
  ['src/features/access-notice.ts', 'accessNotice.tokenSeq'],
  ['src/features/proactive-budget.ts', 'proactiveBudget.counters'],
  ['src/features/group-mode-store.ts', 'groupModeStore.store'],
  ['src/features/push-authorization-store.ts', 'pushAuthorizationStore.store'],
  ['src/features/ref-index-store.ts', 'refIndexStore.stores'],
  ['src/features/history-store.ts', 'historyStore'],
];

function sharedStateCallRe(key: string): RegExp {
  return new RegExp(`sharedState\\s*(?:<[^()]*>)?\\s*\\(\\s*'${key}'`);
}

await test('10 个 Symbol key 的 sharedState 调用逐一存在（key 改名 = 换新状态）', () => {
  const missing: string[] = [];
  for (const [rel, key] of REQUIRED_CALLS) {
    const code = stripComments(readFileSync(join(ROOT, rel), 'utf8'));
    if (!sharedStateCallRe(key).test(code)) missing.push(`${rel} 缺少 sharedState('${key}') 调用`);
  }
  assert.equal(missing.length, 0, `迁移键被改动或回退为裸声明：\n${missing.join('\n')}`);
});

await test('8 个文件不得残留裸模块级声明形态（迁移不回潮）', () => {
  const bare = /(?:const|let)\s+(?:cache|quotaCache|lastSentAt|dailyCounters|tokenSeq|counters|stores|_store)\s*(?::[^=]+)?=\s*(?:new\s+(?:Map|Set)|0|null)\b/;
  for (const [rel] of REQUIRED_CALLS) {
    const code = stripComments(readFileSync(join(ROOT, rel), 'utf8'));
    assert.doesNotMatch(code, bare, `${rel} 不得回退为裸模块级声明（必须走 sharedState）`);
  }
});

// ── 收尾：清掉 globalThis 状态，恢复 HOME 并删除临时目录 ──
// （本文件所用出口都不含定时器；ref-index 未调 set()、无异步写链，直接删安全。）

cleanGlobal();

if (realHome === undefined) delete process.env.HOME;
else process.env.HOME = realHome;
rmSync(fakeHome, { recursive: true, force: true });

console.log(`\n—— 结果：${passed} 通过, ${failed} 失败 ——`);
if (failed > 0) {
  console.error(`失败用例: ${failedTests.join(' | ')}`);
  process.exitCode = 1;
}
