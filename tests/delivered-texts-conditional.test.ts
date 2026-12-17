/**
 * 去重集合只登记「确实送达」的文本（issue #207）
 *
 * `deliveredTexts` 是 dispatch 级的**同文本去重集合**：某个 final 的正文已经
 * 在此前调用中发出并可见时，后续同文本的 final 会被跳过（不重复投递）。
 *
 * ⚠️ 旧实现**无条件登记**：默认路径 `await deliverReply(...)` 之后直接把
 * `text` 塞进集合——**发送失败也进**。此后同文本的 final 命中去重跳过，
 * 但「已可见」这个前提并不成立：首次发送其实失败了，用户什么都没收到，
 * 框架却把它记成 delivered ⇒ 用户**永久看不到**那条回复。
 *
 * 本文件钉住正确行为：
 * - 首次发送**失败** ⇒ 不登记 ⇒ 后续同文本 final 仍会再发一次（用户能看到）；
 * - 首次发送**成功** ⇒ 登记 ⇒ 后续同文本 final 只投递新增附件。
 *
 * 运行方式: npx tsx tests/delivered-texts-conditional.test.ts
 */
import assert from 'node:assert/strict';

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
    console.error(`  ✗ ${name}\n    ${msg}`);
    failed++;
    failedTests.push(name);
  }
}

function group(title: string): void {
  console.log(`\n=== ${title} ===`);
}

// ── 真实模块 ──

const { dispatchToOpenClaw } = await import('../src/dispatch/dispatch.ts');
const { registerGateway, unregisterGateway } = await import('../src/outbound/outbound-service.ts');
const { _resetAdaptersCache } = await import('../src/adapter/resolve.ts');
const { clearQuotaCache } = await import('../src/features/quota-manager.ts');

const ACCOUNT_ID = 'dedup-test-account';

function makeFakeRuntime(onDeliver: (params: any) => Promise<void>) {
  const dispatchTurn = async (params: any) => {
    await onDeliver(params);
    return { queuedFinal: true, counts: { final: 1 } };
  };
  return {
    version: 'test',
    channel: {
      inbound: {
        dispatch: dispatchTurn,
        run: async (params: any) => {
          const adapter = params.adapter;
          const originalResolveTurn = adapter.resolveTurn;
          adapter.resolveTurn = (...args: any[]) => {
            const plan = originalResolveTurn(...args);
            if (plan && typeof plan.then === 'function') {
              return plan.then((resolved: any) => {
                resolved.runDispatch = () => dispatchTurn(resolved);
                return resolved;
              });
            }
            plan.runDispatch = () => dispatchTurn(plan);
            return plan;
          };
          const plan = await adapter.resolveTurn({}, 'provider_message_sending', {});
          await plan.runDispatch();
          return { dispatched: true };
        },
        buildContext: (params: any) => ({ ...params, __built: true }),
      },
      routing: {
        resolveAgentRoute: (params: any) => ({
          sessionKey: `qqbot:test:${params.peer.id}`,
          accountId: params.accountId,
          agentId: 'default',
        }),
      },
      session: {
        resolveStorePath: () => '',
        recordInboundSession: async () => {},
      },
    },
    config: { current: {} },
  } as any;
}

function makeAccount(): any {
  return {
    accountId: ACCOUNT_ID,
    appId: 'x',
    config: { deliverDebounce: { enabled: false }, streaming: false },
  };
}

/**
 * 假网关：前 `failures` 次发送失败（模拟平台/网关拒绝），之后成功。
 * 返回每次尝试的文本，便于断言「实际发了几次、发了什么」。
 */
function installFakeGateway(failures: number, failFirstMedia = false) {
  const attempts: string[] = [];
  const mediaAttempts: string[] = [];
  let remaining = failures;
  const gw: any = {
    sendText: async (_target: any, text: string) => {
      attempts.push(text);
      if (remaining > 0) {
        remaining--;
        throw new Error('platform rejected the send');
      }
      return { id: `out-${attempts.length}` };
    },
    sendMedia: async (_target: unknown, source: string) => {
      mediaAttempts.push(source);
      if (failFirstMedia && mediaAttempts.length === 1) throw new Error('media rejected');
      return { id: 'media-out' };
    },
  };
  registerGateway(ACCOUNT_ID, gw);
  return { attempts, mediaAttempts, gw };
}

type MediaPayload = { attachments?: readonly { url: string }[]; mediaUrl?: string; mediaUrls?: string[] };

async function deliverTwice(
  text: string,
  failures: number,
  secondPayload: MediaPayload = {},
  options: { first?: MediaPayload; concurrent?: boolean; failFirstMedia?: boolean; tool?: boolean } = {},
) {
  let finalResult: { messageIds?: string[]; content?: string } | undefined;
  _resetAdaptersCache();
  clearQuotaCache();
  const msg = {
    kind: 'c2c',
    messageId: 'DEDUP_M1',
    content: 'hello',
    senderId: 'USER_1',
    senderName: 'Tester',
    attachments: [],
    replyTarget: { scope: 'c2c', targetId: 'USER_1' },
    timestamp: Date.now(),
  } as any;
  const ctx = {
    state: {},
    message: { content: 'hello' },
    signal: new AbortController().signal,
  } as any;
  const runtime = makeFakeRuntime(async (params: any) => {
    const deliver = params.delivery.deliver;
    const first = deliver({ text, ...options.first }, { kind: options.tool ? 'tool' : options.first ? 'block' : 'final' });
    const final = () => deliver({ text, ...secondPayload }, { kind: 'final' });
    if (options.concurrent) {
      [, finalResult] = await Promise.all([first, final()]);
    } else {
      // 首次发送失败交给框架结算，第二次仍应重试。
      await first.catch((err: unknown) => {
        if (!failures && !options.failFirstMedia) throw err;
      });
      finalResult = await final();
    }
  });
  const { attempts, mediaAttempts, gw } = installFakeGateway(failures, options.failFirstMedia);
  try {
    await dispatchToOpenClaw(ctx, msg, makeAccount(), runtime);
  } finally {
    unregisterGateway(ACCOUNT_ID, gw);
  }
  return { attempts, mediaAttempts, finalResult };
}

group('首次发送失败 ⇒ 不进去重集合 ⇒ 后续同文本 final 仍会再发');

await test('首次失败、第二次成功 ⇒ 实际发出 2 次（第二次没被去重跳过）', async () => {
  const { attempts } = await deliverTwice('同一条正文', 1);
  assert.equal(attempts.length, 2, `失败的那次不应阻止后续同文本 final，实际发出 ${attempts.length} 次`);
  assert.deepEqual(attempts, ['同一条正文', '同一条正文']);
});

group('首次发送成功 ⇒ 进去重集合 ⇒ 后续同文本 final 被跳过');

await test('两次都成功 ⇒ 实际只发出 1 次（第二次命中同文本去重）', async () => {
  const { attempts } = await deliverTwice('同一条正文', 0);
  assert.equal(attempts.length, 1, `同文本去重应跳过第二次，实际发出 ${attempts.length} 次`);
});

const attachment = 'https://93.184.216.34/new.png';
for (const [field, payload] of [
  ['attachments[]', { attachments: [{ url: attachment }] }],
  ['mediaUrl', { mediaUrl: attachment }],
] as const) {
  await test(`同文本 final 带 ${field}：只投递新附件并返回其回执`, async () => {
    const { attempts, mediaAttempts, finalResult } = await deliverTwice('同一条正文', 0, payload);
    assert.deepEqual(attempts, ['同一条正文']);
    assert.deepEqual(mediaAttempts, [attachment]);
    assert.deepEqual(finalResult?.messageIds, ['media-out']);
    assert.equal(finalResult?.content, undefined);
  });
}

const other = 'https://93.184.216.34/other.png';
for (const first of [{ mediaUrl: attachment }, { attachments: [{ url: attachment }] }]) {
  await test(`block 和 final 重复附件只发送一次 (${Object.keys(first)[0]})`, async () => {
    const { attempts, mediaAttempts } = await deliverTwice('正文', 0, first, { first });
    assert.deepEqual(attempts, ['正文']);
    assert.deepEqual(mediaAttempts, [attachment]);
  });
}

await test('混合新旧附件仅补发新增项', async () => {
  const { mediaAttempts } = await deliverTwice('正文', 0, { mediaUrls: [attachment, other] }, {
    first: { mediaUrl: attachment },
  });
  assert.deepEqual(mediaAttempts, [attachment, other]);
});

await test('部分失败只重试失败附件', async () => {
  const first = { mediaUrls: [attachment, other] };
  const { mediaAttempts } = await deliverTwice('正文', 0, first, { first, failFirstMedia: true });
  assert.deepEqual(mediaAttempts, [attachment, other, attachment]);
});

for (const tool of [false, true]) {
  await test(`并发 ${tool ? 'tool' : 'block'} 和 final 共享在途附件`, async () => {
    const first = { mediaUrl: attachment };
    const { mediaAttempts, finalResult } = await deliverTwice('', 0, first, { first, concurrent: true, tool });
    assert.deepEqual(mediaAttempts, [attachment]);
    assert.deepEqual(finalResult?.messageIds, ['media-out']);
  });
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.error(`\n失败用例：\n${failedTests.map((t) => `  - ${t}`).join('\n')}`);
  process.exit(1);
}
