/**
 * 群准入策略默认值守卫（issue #160）。
 *
 * `groupPolicy` 的默认值在仓库**四处（五个字面量）必须同值**（'allowlist'）：
 * 1. `openclaw.plugin.json` —— 顶层与 `accounts.<id>` 两处 schema `default`（配置面声明）；
 * 2. `src/middleware/access-policy.ts` —— `resolveQqbotAccessPolicy` 兜底（准入解析层）；
 * 3. `src/middleware/access-control.ts` —— `dynamicAccessControl` 群分支兜底
 *    （仅在 `ctx.state.policy` 整体缺失时生效：policy-injector 总会注入 groupMode，
 *    此时名单必为空、按 #132 fail-open 放行，与 open 分支同效——零行为回归，
 *    本文件钉有回归锁）；
 * 4. `src/config.ts` —— `DEFAULT_GROUP_POLICY`（只喂互动事件 ack 的
 *    `claw_cfg.group_policy` 遥测，**不是准入闸门**）。
 *
 * 同时锁住空名单 fail-open（#132 刻意保留，防止被无意改回 fail-closed），
 * 以及反向锁：allowlist + 非空名单未命中必须照常拦截——证明上面两条
 * 「放行」断言不是恒真。
 *
 * 叙事层见 docs/agents/config-and-credentials.md；结论层见 src/middleware/README.md。
 *
 * 运行方式: npx tsx tests/group-policy-default.test.ts
 */
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';

const { resolveGroupPolicy } = await import('../src/config.js');
const { resolveQqbotAccessPolicy } = await import('../src/middleware/access-policy.js');
const { dynamicAccessControl } = await import('../src/middleware/access-control.js');

// 源码 / manifest 读取：用 import.meta.url 锚定仓库布局，不依赖 cwd
const readSrc = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const manifest = JSON.parse(readSrc('../openclaw.plugin.json')) as {
  channelConfigs?: {
    qqbot?: {
      schema?: {
        properties?: Record<string, {
          default?: unknown;
          additionalProperties?: { properties?: Record<string, { default?: unknown }> };
        }>;
      };
    };
  };
};

/** 构造最小可用 cfg（与 openclaw 的 channels.qqbot 布局一致） */
const makeCfg = (qqbot: Record<string, unknown>) =>
  ({ channels: { qqbot } }) as never;

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`  ✅ ${name}`);
  } catch (e) {
    failed += 1;
    console.error(`  ❌ ${name}`);
    console.error(`     ${e instanceof Error ? e.message : String(e)}`);
  }
}

// ---------- 1. resolveGroupPolicy（config.ts，遥测面） ----------

await test('resolveGroupPolicy：未配置 groupPolicy → allowlist（默认值对齐 issue #160）', () => {
  const cfg = makeCfg({ appId: '1', clientSecret: 's' });
  assert.strictEqual(resolveGroupPolicy(cfg), 'allowlist');
});

await test('resolveGroupPolicy：显式 open / disabled / allowlist 原样返回，不被默认值覆盖', () => {
  for (const explicit of ['open', 'disabled', 'allowlist'] as const) {
    const cfg = makeCfg({ appId: '1', clientSecret: 's', groupPolicy: explicit });
    assert.strictEqual(resolveGroupPolicy(cfg), explicit, `显式 ${explicit} 应原样返回`);
  }
});

await test('resolveGroupPolicy：命名账户未配置 → allowlist（accounts.<id> 自包含，不继承顶层）', () => {
  const cfg = makeCfg({
    appId: '1', clientSecret: 's', groupPolicy: 'open',
    accounts: { work: { appId: '2', clientSecret: 's2' } },
  });
  assert.strictEqual(resolveGroupPolicy(cfg, 'work'), 'allowlist');
  // 顶层显式 open 仍然原样
  assert.strictEqual(resolveGroupPolicy(cfg), 'open');
});

// ---------- 2. manifest 两处 default（配置面声明） ----------

await test('manifest：顶层 schema 的 groupPolicy.default = allowlist', () => {
  const top = manifest.channelConfigs?.qqbot?.schema?.properties?.groupPolicy;
  assert.ok(top, 'manifest 应有顶层 groupPolicy schema');
  assert.strictEqual(top.default, 'allowlist');
});

await test('manifest：accounts.<id> 段的 groupPolicy.default = allowlist（两处同值）', () => {
  const accountLevel = manifest.channelConfigs?.qqbot?.schema?.properties?.accounts
    ?.additionalProperties?.properties?.groupPolicy;
  assert.ok(accountLevel, 'manifest 应有 accounts.<id> 段的 groupPolicy schema');
  assert.strictEqual(accountLevel.default, 'allowlist');
});

// ---------- 3. resolveQqbotAccessPolicy（准入解析层，与遥测面同值） ----------

await test('resolveQqbotAccessPolicy：未配置 → groupMode allowlist，与 resolveGroupPolicy 同值', () => {
  const shared = resolveQqbotAccessPolicy(null);
  assert.strictEqual(shared.groupMode, 'allowlist');
  assert.deepStrictEqual(shared.groupAllowFrom, []);
  const cfg = makeCfg({ appId: '1', clientSecret: 's' });
  assert.strictEqual(resolveQqbotAccessPolicy({ config: undefined }).groupMode, resolveGroupPolicy(cfg));
});

// ---------- 4. 源码级防漂移断言 ----------

await test('源码锁：config.ts 的 DEFAULT_GROUP_POLICY 字面量是 allowlist（非 open）', () => {
  const src = readSrc('../src/config.ts');
  assert.match(
    src,
    /const DEFAULT_GROUP_POLICY:\s*GroupPolicy\s*=\s*["']allowlist["']/,
    'DEFAULT_GROUP_POLICY 应为 "allowlist"（issue #160）',
  );
  assert.doesNotMatch(
    src,
    /const DEFAULT_GROUP_POLICY:\s*GroupPolicy\s*=\s*["']open["']/,
    'DEFAULT_GROUP_POLICY 不得回退为 "open"',
  );
});

await test('源码锁：access-control.ts 群兜底是 ?? allowlist（非 ?? open），c2c 分支不动', () => {
  const src = readSrc('../src/middleware/access-control.ts');
  assert.doesNotMatch(
    src,
    /\?\s*\(p\?\.groupMode as string\)\s*\?\?\s*["']open["']/,
    '群分支兜底不得是 ?? "open"（五个字面量之一：四处同值、manifest 占两处；issue #160 对齐为 allowlist）',
  );
  assert.match(
    src,
    /\?\s*\(p\?\.groupMode as string\)\s*\?\?\s*["']allowlist["']/,
    '群分支兜底应为 ?? "allowlist"',
  );
  assert.match(
    src,
    /[:?]\s*\(p\?\.c2cMode as string\)\s*\?\?\s*["']allowlist["']/,
    'c2c 分支兜底保持 ?? "allowlist"（本次不动 c2c 侧）',
  );
});

await test('源码锁：access-policy.ts 群兜底保持 ?? allowlist（单一事实源不被顺手改动）', () => {
  const src = readSrc('../src/middleware/access-policy.ts');
  assert.match(
    src,
    /groupMode:\s*config\?\.groupPolicy\s*\?\?\s*["']allowlist["']/,
    'resolveQqbotAccessPolicy 的 groupMode 兜底必须是 ?? "allowlist"',
  );
});

// ---------- 5. 行为等价回归 + fail-open 锁（access-control 裁决面） ----------

type GroupCtxOpts = { policy?: Record<string, unknown>; groupOpenid?: string };

function makeGroupCtx(opts: GroupCtxOpts) {
  let nextCalled = false;
  let stopReason: string | undefined;
  const notices: string[] = [];
  const ctx = {
    message: { kind: 'group', senderId: 'USER_1', groupOpenid: opts.groupOpenid ?? 'GRP_X' },
    replyTarget: { scope: 'group', targetId: 'GRP_X', msgId: 'm-1' },
    bot: {
      appId: '998877',
      sendText: async (_target: unknown, text: string) => {
        notices.push(text);
      },
    },
    // policy 整体缺失 = policy-injector 未运行（如中间件顺序异常 / 单测直达）
    state: opts.policy === undefined ? {} : { policy: opts.policy },
    stop: (reason: string) => {
      stopReason = reason;
    },
  };
  return {
    ctx,
    notices,
    getStop: () => stopReason,
    getNext: () => nextCalled,
    setNext: (v: boolean) => {
      nextCalled = v;
    },
  };
}

const mw = dynamicAccessControl({ accountId: 'acct-gpd', getRuntime: () => ({}) });

async function run(h: ReturnType<typeof makeGroupCtx>): Promise<void> {
  await mw(h.ctx as never, (async () => h.setNext(true)) as never);
}

await test('行为等价回归：群消息 ctx.state 无 policy → 仍放行（兜底改 allowlist 与 open 同效）', async () => {
  const h = makeGroupCtx({});
  await run(h);
  assert.equal(h.getStop(), undefined, '不得 ctx.stop');
  assert.equal(h.getNext(), true, 'next() 必须被调用');
  assert.equal(h.notices.length, 0, '空名单放行不得触发回告');
});

await test('fail-open 锁（#132）：allowlist + 空 groupAllowFrom → 放行', async () => {
  const h = makeGroupCtx({ policy: { groupMode: 'allowlist', groupAllowFrom: [] } });
  await run(h);
  assert.equal(h.getStop(), undefined);
  assert.equal(h.getNext(), true);
  assert.equal(h.notices.length, 0);
});

await test('fail-open 锁（#132）：allowlist + groupAllowFrom=["*"] → 放行', async () => {
  const h = makeGroupCtx({ policy: { groupMode: 'allowlist', groupAllowFrom: ['*'] } });
  await run(h);
  assert.equal(h.getStop(), undefined);
  assert.equal(h.getNext(), true);
});

await test('显式 groupMode=open → 放行（open 分支不受本次改动影响）', async () => {
  const h = makeGroupCtx({ policy: { groupMode: 'open', groupAllowFrom: ['GRP_OK'] } });
  await run(h);
  assert.equal(h.getStop(), undefined);
  assert.equal(h.getNext(), true);
});

await test('反向锁：allowlist + 非空名单未命中 → 照常拦截（证明放行断言非恒真）', async () => {
  const h = makeGroupCtx({
    policy: { groupMode: 'allowlist', groupAllowFrom: ['GRP_OK'] },
    groupOpenid: 'GRP_OTHER',
  });
  await run(h);
  assert.equal(h.getNext(), false, '未命中不得放行');
  assert.equal(h.getStop(), 'access:not_allowlisted');
});

console.log(`\n通过 ${passed} / 失败 ${failed}`);
if (failed > 0) process.exit(1);
