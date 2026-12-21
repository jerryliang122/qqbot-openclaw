/**
 * StreamingController 单元测试
 *
 * 针对当前控制器 API（onPartialReply / finalize / closeSegment / abort +
 * 状态机访问器），用 fake gateway 记录流式会话调用。
 *
 * 运行方式: npx tsx tests/streaming-controller.test.ts
 */

import assert from "node:assert";
import { StreamingController, shouldUseStreaming } from "../src/outbound/streaming-controller.js";

// ============ fake gateway / session ============

interface UpdateCall { text: string }
interface FakeSession {
  updates: UpdateCall[];
  completed: number;
  update: (text: string) => Promise<void>;
  complete: () => Promise<void>;
}

function makeFakeGateway(opts: { failUpdates?: boolean } = {}) {
  const sessions: FakeSession[] = [];
  const gateway: any = {
    openStream: () => {
      const s: FakeSession = {
        updates: [],
        completed: 0,
        update: async (text: string) => {
          if (opts.failUpdates) throw new Error("update API error");
          s.updates.push({ text });
        },
        complete: async () => { s.completed++; },
      };
      sessions.push(s);
      return s;
    },
  };
  return { gateway, sessions };
}

// ============ 辅助 ============

const logs: string[] = [];

function createController(
  deps: Partial<ConstructorParameters<typeof StreamingController>[0]> & {
    failUpdates?: boolean;
  } = {},
) {
  logs.length = 0;
  const { gateway, sessions } = makeFakeGateway({ failUpdates: deps.failUpdates });
  const ctrl = new StreamingController({
    gateway,
    target: { scope: "c2c", targetId: "USER_1" },
    accountId: "test",
    replyToId: "MSG_1",
    log: {
      info: (m: string) => logs.push(`[INFO] ${m}`),
      error: (m: string) => logs.push(`[ERROR] ${m}`),
      warn: (m: string) => logs.push(`[WARN] ${m}`),
      debug: (m: string) => logs.push(`[DEBUG] ${m}`),
    } as any,
    ...(deps.sendStatic ? { sendStatic: deps.sendStatic } : {}),
  });
  return { ctrl, sessions };
}

let passed = 0;
let failed = 0;
const failedTests: string[] = [];

async function test(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    console.log(`  ✅ ${name}`);
    passed++;
  } catch (e: any) {
    console.log(`  ❌ ${name}`);
    console.log(`     ${e.message}`);
    failed++;
    failedTests.push(name);
  }
}

// ============ 用例 ============

console.log("\n=== 1. stream 模式基本流 ===");

await test("基本流式：增长前缀 → 单会话连续 update，finalize 收尾", async () => {
  const { ctrl, sessions } = createController();

  await ctrl.onPartialReply("你好");
  await ctrl.onPartialReply("你好世界");
  await ctrl.finalize();

  assert.strictEqual(ctrl.currentPhase, "done", "finalize 后应 done");
  assert.strictEqual(sessions.length, 1, "只应开一个流式会话");
  const texts = sessions[0]!.updates.map((u) => u.text);
  assert.deepStrictEqual(texts, ["你好", "你好世界"], "两次 update 均下发");
  assert.ok(ctrl.hasSentChunks, "应有已发送分片");
  assert.ok(!ctrl.shouldFallbackToStatic, "不应降级");
  assert.strictEqual(sessions[0]!.completed, 1, "finalize 应 complete 会话");
});

await test("空文本被忽略，不启动会话；无内容 finalize → park（issue #80）", async () => {
  const { ctrl, sessions } = createController();
  await ctrl.onPartialReply("");
  await ctrl.finalize();
  assert.strictEqual(sessions.length, 0, "不应有流式会话");
  // 修复（issue #80）：从未承接内容的 finalize 不再终态化（旧 done/fallback 会把
  // 之后 follow-up 注入长跑投递的 partial 全部静默吞掉），改为 park 保持 idle
  assert.strictEqual(ctrl.currentPhase, "idle", "无内容 finalize 应 park 保持 idle");
  assert.strictEqual(ctrl.isTerminal, false, "非终态，后续内容可正常承接");
  assert.strictEqual(ctrl.parked, true, "park 标记应置位");
  assert.strictEqual(ctrl.shouldFallbackToStatic, false, "未终态化 → 不触发降级标记");
});

await test("markDeliveredExternally 阻止 finalize:fallback（ask_user 场景）", async () => {
  const { ctrl, sessions } = createController();
  // 模型未流式输出任何文本，直接调用 ask_user 工具
  assert.strictEqual(ctrl.hasStarted, false, "尚未启动");

  // 无外部投递且无内容 → park 待命而非终态化（issue #80：
  // 旧 done/fallback 会吞掉后续 follow-up 注入长跑的投递）
  const { ctrl: ctrl2 } = createController();
  await ctrl2.finalize();
  assert.strictEqual(ctrl2.currentPhase, "idle", "无内容 finalize 应 park 保持 idle");
  assert.strictEqual(ctrl2.parked, true, "park 标记应置位");

  // 插件成功投递 ask_user 卡片后标记
  ctrl.markDeliveredExternally();
  assert.ok(!ctrl.shouldFallbackToStatic, "外部投递后不应降级");

  await ctrl.finalize();
  assert.strictEqual(ctrl.currentPhase, "done", "应为 done 终态");
  assert.ok(!ctrl.shouldFallbackToStatic, "finalize 后仍不应降级");
  assert.strictEqual(sessions.length, 0, "不应有流式会话");
});

await test("hasStarted 同步置位（不等异步发送）", async () => {
  const { ctrl } = createController();
  const p = ctrl.onPartialReply("第一段");
  assert.ok(ctrl.hasStarted, "onPartialReply 调用后应立即为 true");
  await p;
});

await test("文本缩短 → 判定新段：收尾旧消息 + 另起一条（原样送达）", async () => {
  const { ctrl, sessions } = createController();

  await ctrl.onPartialReply("第一段回复");
  await ctrl.onPartialReply("新"); // 前缀不匹配 → 新段（不再按长度猜边界）

  assert.strictEqual(sessions.length, 2, "新段应另起一条消息");
  assert.ok(sessions[0]!.completed >= 1, "旧消息应已收尾（DONE 帧）");
  assert.deepStrictEqual(
    sessions[0]!.updates.map((u) => u.text),
    ["第一段回复"],
    "旧消息只含本段内容，不含下一段的任何字符",
  );
  assert.strictEqual(sessions[1]!.updates[0]!.text, "新", "新消息首片为新段原文");
});

await test("前缀不匹配但增长 → 仍是新段：另起一条，绝不跨段截断拼接（issue #67）", async () => {
  const { ctrl, sessions } = createController();

  await ctrl.onPartialReply("abcdefg");
  await ctrl.onPartialReply("abcXYZ!"); // 公共前缀 abc，但整段不是延续 → 新段

  // 红线：新段**原样**作为一条新消息，绝不把新段截断后拼到旧文本后面
  // （旧行为会产出 "abcdefgXYZ!" 这种两次尝试的缝合体——用户看到的内容重叠）
  assert.strictEqual(sessions.length, 2, "新段应另起一条消息");
  assert.deepStrictEqual(
    sessions[0]!.updates.map((u) => u.text),
    ["abcdefg"],
    "旧消息只含本段内容",
  );
  assert.strictEqual(sessions[1]!.updates[0]!.text, "abcXYZ!", "新消息首片为新段原文");
  for (const s of sessions) {
    for (const u of s.updates) {
      assert.ok(!u.text.includes("abcdefgXYZ!"), `不得出现跨段截断的缝合体：${JSON.stringify(u.text)}`);
    }
  }
});

await test("update 失败 → failed 终态 + 降级标记", async () => {
  const { ctrl } = createController({ failUpdates: true });
  await ctrl.onPartialReply("会失败");
  assert.strictEqual(ctrl.currentPhase, "failed", "update 抛错应进入 failed");
  assert.ok(ctrl.shouldFallbackToStatic, "无已发分片 → 降级");
});

await test("abort → failed 终态，complete 会话", async () => {
  const { ctrl, sessions } = createController();
  await ctrl.onPartialReply("some text");
  await ctrl.abort("test");
  assert.strictEqual(ctrl.currentPhase, "failed");
  assert.ok(ctrl.isTerminal);
  assert.strictEqual(sessions[0]!.completed, 1, "abort 应 complete 会话");
});

await test("终态后 onPartialReply 被忽略", async () => {
  const { ctrl, sessions } = createController();
  await ctrl.onPartialReply("a");
  await ctrl.finalize();
  await ctrl.onPartialReply("b");
  assert.strictEqual(sessions[0]!.updates.length, 1, "终态后不再发送");
});

await test("matchFinalText: 三态分类（identical / extension / unrelated）", async () => {
  const ctrl = createController().ctrl;
  await ctrl.onPartialReply("已承接段落");
  await ctrl.finalize();

  assert.deepStrictEqual(
    ctrl.matchFinalText("已承接段落"),
    { kind: "identical" },
    "与已承接一致 → identical",
  );
  assert.deepStrictEqual(
    ctrl.matchFinalText("已承接段落\nUsage: 1 in / 2 out"),
    { kind: "extension", remainder: "\nUsage: 1 in / 2 out" },
    "已承接段的扩展 → extension",
  );
  assert.deepStrictEqual(
    ctrl.matchFinalText("毫不相干的最终回答"),
    { kind: "unrelated" },
    "毫无关系 → unrelated（issue #44 的指纹）",
  );
  // 对外语义不变：非 extension 一律空串
  assert.strictEqual(ctrl.computeUnsentRemainder("已承接段落"), "");
  assert.strictEqual(ctrl.computeUnsentRemainder("毫不相干的最终回答"), "");
});

console.log("\n=== 2. shouldUseStreaming ===");

await test("shouldUseStreaming 配置矩阵", async () => {
  const acct = (streaming: unknown) => ({ config: { streaming } }) as any;
  assert.strictEqual(shouldUseStreaming(acct({ mode: "partial" }), "c2c"), true);
  assert.strictEqual(shouldUseStreaming(acct({ mode: "partial", sendMode: "static" }), "c2c"), false);
  assert.strictEqual(shouldUseStreaming(acct({ mode: "off" }), "c2c"), false);
  assert.strictEqual(shouldUseStreaming(acct(undefined), "c2c"), false);
  assert.strictEqual(shouldUseStreaming(acct({ mode: "partial" }), "group"), false, "群聊不支持流式");
});

// ============ 结果 ============

console.log(`\n========================================`);
console.log(`  总计: ${passed + failed} | ✅ 通过: ${passed} | ❌ 失败: ${failed}`);
if (failedTests.length > 0) {
  console.log(`  失败用例:`);
  for (const t of failedTests) console.log(`    - ${t}`);
}
console.log(`========================================\n`);

process.exit(failed > 0 ? 1 : 0);
