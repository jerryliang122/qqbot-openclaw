/**
 * message adapter 契约与 durable-final 能力声明回归测试（issue #192）
 *
 * 背景：issue #192 分两步走。
 * - 步骤 A：把 message 适配器改由 SDK 原语 `createChannelMessageAdapterFromOutbound`
 *   构造（手写形状里的 `outbound` 是死键，框架读不到）。
 * - 步骤 B：声明 `durableFinal.capabilities`——这一步会**打开** core 的
 *   durable 最终回复投递路径（此前对 qqbot 恒为 `capability_mismatch`），
 *   属于新行为路径，必须有「声明前后行为对照」用例。
 *
 * 本文件锁三件事：
 * 1. 形状：适配器只有契约内的键（没有 `outbound` 死键），`send.*` 在位；
 * 2. **声明前后对照**：同一份「本次投递实际需要哪些能力」推导，
 *    声明前 core 判 `capability_mismatch`，声明后判 ok；
 * 3. 能力边界：声明的键必须在 SDK 白名单内；未声明的形态（媒体 / 线程 /
 *    reconcileUnknownSend）**如实**判 mismatch——它们退回非 durable 路径，
 *    与改动前一致，而不是被半吊子地当作已支持。
 *
 * 运行方式：npx tsx tests/message-adapter-durable-final.test.ts
 */

import assert from 'node:assert';
import {
  createChannelMessageAdapterFromOutbound,
  deriveDurableFinalDeliveryRequirements,
  verifyChannelMessageAdapterCapabilityProofs,
} from 'openclaw/plugin-sdk/channel-outbound';
import { qqbotMessageAdapter, qqbotDurableFinalCapabilities } from '../src/message-adapter.js';
import { qqbotChannelOutbound } from '../src/outbound-adapter.js';

let passed = 0;
let failed = 0;
const failedTests: string[] = [];

async function test(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    passed++;
    console.log(`✓ ${name}`);
  } catch (err) {
    failed++;
    failedTests.push(name);
    console.error(`✗ ${name}`);
    console.error(`  ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * core 的 durable 能力判定口径的**精确复刻**。
 *
 * 源：openclaw `dist/deliver-prepare-*.mjs` 的
 * `resolveOutboundDurableFinalDeliverySupport`——
 *   「for (const [t, n] of Object.entries(e.requirements ?? {}))
 *      if (n === true && (a?.[t] !== true || ...)) return {ok:false, reason:'capability_mismatch', capability:t}」
 *
 * 其中 `a` = `message.durableFinal.capabilities ?? outbound.deliveryCapabilities.durableFinal`。
 */
function resolveDurableFinalDeliverySupport(
  requirements: Record<string, boolean | undefined>,
  capabilities: Record<string, boolean | undefined> | undefined,
): { ok: boolean; reason?: string; capability?: string } {
  for (const [capability, required] of Object.entries(requirements ?? {})) {
    if (required === true && capabilities?.[capability] !== true) {
      return { ok: false, reason: 'capability_mismatch', capability };
    }
  }
  return { ok: true };
}

/** 框架的 durable 能力白名单（openclaw `durableFinalDeliveryCapabilities`） */
const DURABLE_FINAL_CAPABILITIES = [
  'text',
  'media',
  'poll',
  'payload',
  'silent',
  'replyTo',
  'thread',
  'nativeQuote',
  'messageSendingHooks',
  'batch',
  'reconcileUnknownSend',
  'afterSendSuccess',
  'afterCommit',
] as const;

async function main() {
  console.log('\n=== message adapter 契约与 durable-final 能力（issue #192）===\n');

  // ── 1. 形状 ────────────────────────────────────────────────────────

  await test('适配器只有契约内的键（outbound 死键已消失）', () => {
    const keys = Object.keys(qqbotMessageAdapter);
    assert.deepStrictEqual(
      keys.sort(),
      ['durableFinal', 'id', 'live', 'receive', 'send'],
      `适配器形状与框架契约 ChannelMessageAdapterShape 不符：${keys.join(', ')}`,
    );
    assert.ok(
      !('outbound' in qqbotMessageAdapter),
      'message.outbound 是死键：框架契约没有它，createChatChannelPlugin 也不会提升它',
    );
  });

  await test('send.text / send.media / send.payload 都在位（框架读得到出站实现）', () => {
    const send = qqbotMessageAdapter.send;
    assert.ok(send, '必须有 send');
    assert.strictEqual(typeof send.text, 'function', 'message.send.text 是框架的第一发送入口');
    assert.strictEqual(typeof send.media, 'function');
    assert.strictEqual(typeof send.payload, 'function', '含 channelData 的 payload 走 sendPayload');
  });

  await test('出站实现本体仍在 base.outbound（没被搬家）', () => {
    assert.strictEqual(typeof qqbotChannelOutbound.sendText, 'function');
    assert.strictEqual(typeof qqbotChannelOutbound.sendMedia, 'function');
    assert.strictEqual(typeof qqbotChannelOutbound.sendPayload, 'function');
  });

  // ── 2. 声明前后行为对照 ────────────────────────────────────────────

  await test('声明前：core 的 durable 能力判定判 capability_mismatch', () => {
    // 「声明前」= 用 SDK 原语构造但不传 capabilities（等价于本 PR 步骤 A）
    const before = createChannelMessageAdapterFromOutbound({
      id: 'qqbot',
      outbound: qqbotChannelOutbound,
    });
    const requirements = deriveDurableFinalDeliveryRequirements({
      payload: { text: '最终回复' },
      replyToId: 'msg-1',
    });
    const verdict = resolveDurableFinalDeliverySupport(
      requirements,
      before.durableFinal?.capabilities,
    );
    assert.strictEqual(verdict.ok, false, '声明前 durable 投递必然 unsupported');
    assert.strictEqual(verdict.reason, 'capability_mismatch');
    assert.strictEqual(verdict.capability, 'text', 'text 是恒要求项 ⇒ 第一个不满足的就是它');
  });

  await test('声明后：同一份 requirements 判定 ok（durable 路径打开）', () => {
    const requirements = deriveDurableFinalDeliveryRequirements({
      payload: { text: '最终回复' },
      replyToId: 'msg-1',
    });
    const verdict = resolveDurableFinalDeliverySupport(
      requirements,
      qqbotMessageAdapter.durableFinal?.capabilities,
    );
    assert.strictEqual(
      verdict.ok,
      true,
      `声明后仍判不满足：${verdict.reason}（${verdict.capability}）`,
    );
  });

  await test('声明覆盖「纯文本 + 带锚点」的最终回复（真实入站形态）', () => {
    const requirements = deriveDurableFinalDeliveryRequirements({
      payload: { text: '最终回复' },
      replyToId: 'msg-1',
    });
    assert.deepStrictEqual(
      requirements,
      { text: true, replyTo: true, messageSendingHooks: true },
      '推导口径变了 ⇒ 覆盖判定也要跟着复核（text/replyTo/messageSendingHooks）',
    );
    for (const capability of Object.keys(requirements)) {
      assert.strictEqual(
        qqbotDurableFinalCapabilities[capability as keyof typeof qqbotDurableFinalCapabilities],
        true,
        `未覆盖恒要求能力：${capability}`,
      );
    }
  });

  await test('声明覆盖「纯文本 + 无锚点」的最终回复', () => {
    const requirements = deriveDurableFinalDeliveryRequirements({
      payload: { text: '最终回复' },
      replyToId: null,
    });
    const verdict = resolveDurableFinalDeliverySupport(
      requirements,
      qqbotMessageAdapter.durableFinal?.capabilities,
    );
    assert.strictEqual(verdict.ok, true, `未满足：${verdict.capability}`);
  });

  // ── 3. 能力边界（如实化）───────────────────────────────────────────

  await test('声明的键都在 SDK 白名单内', () => {
    for (const key of Object.keys(qqbotDurableFinalCapabilities)) {
      assert.ok(
        (DURABLE_FINAL_CAPABILITIES as readonly string[]).includes(key),
        `非法 durable-final 能力键：${key}`,
      );
    }
  });

  await test('媒体形态未声明 media ⇒ 如实判 mismatch（退回非 durable 路径）', () => {
    const requirements = deriveDurableFinalDeliveryRequirements({
      payload: { text: '带图', mediaUrl: 'https://example.com/a.png' },
      replyToId: 'msg-1',
    });
    assert.strictEqual(requirements.media, true, '带媒体的 payload 会追加 media 要求');
    const verdict = resolveDurableFinalDeliverySupport(
      requirements,
      qqbotMessageAdapter.durableFinal?.capabilities,
    );
    assert.strictEqual(
      verdict.ok,
      false,
      '声明了 media 却没有兑现能力 ⇒ 比「不声明」更危险（core 会以为已支持）',
    );
    assert.strictEqual(verdict.capability, 'media');
  });

  await test('线程形态未声明 thread ⇒ 如实判 mismatch（QQ 无 thread 概念）', () => {
    const requirements = deriveDurableFinalDeliveryRequirements({
      payload: { text: '最终回复' },
      replyToId: 'msg-1',
      threadId: 'thread-1',
    });
    const verdict = resolveDurableFinalDeliverySupport(
      requirements,
      qqbotMessageAdapter.durableFinal?.capabilities,
    );
    assert.strictEqual(verdict.ok, false);
    assert.strictEqual(verdict.capability, 'thread');
  });

  await test('message 工具的 required-durable 路径仍未开启（缺 reconcileUnknownSend）', () => {
    // message 工具走 `deriveDurableFinalDeliveryRequirementsForBatch`
    // （reconcileUnknownSend: true）⇒ requirements 多一项 reconcileUnknownSend。
    // 本插件未实现未知发送对账 ⇒ 该路径**仍**判 mismatch（与改动前一致），
    // 不能因为声明了 text/replyTo 就误以为 durable 队列已经接管。
    const requirements = {
      text: true,
      replyTo: true,
      messageSendingHooks: true,
      reconcileUnknownSend: true,
    };
    const verdict = resolveDurableFinalDeliverySupport(
      requirements,
      qqbotMessageAdapter.durableFinal?.capabilities,
    );
    assert.strictEqual(verdict.ok, false);
    assert.strictEqual(verdict.capability, 'reconcileUnknownSend');
  });

  // ── 4. SDK 能力证明 ────────────────────────────────────────────────

  await test('SDK 能力证明：声明的三项 verified，其余 not_declared', async () => {
    const results = await verifyChannelMessageAdapterCapabilityProofs({
      adapterName: 'qqbot',
      adapter: { durableFinal: qqbotMessageAdapter.durableFinal },
      proofs: {
        text: () => {},
        replyTo: () => {},
        messageSendingHooks: () => {},
      },
    });
    const byCapability = new Map(results.map((r) => [r.capability, r.status]));
    for (const capability of ['text', 'replyTo', 'messageSendingHooks']) {
      assert.strictEqual(
        byCapability.get(capability),
        'verified',
        `${capability} 未通过 SDK 能力证明`,
      );
    }
    for (const capability of ['media', 'payload', 'silent', 'thread']) {
      assert.strictEqual(
        byCapability.get(capability),
        'not_declared',
        `${capability} 不应被声明`,
      );
    }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) {
    console.error(`\n失败用例：\n${failedTests.map((t) => `  - ${t}`).join('\n')}`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
