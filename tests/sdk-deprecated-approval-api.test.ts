/**
 * 已弃用审批 SDK API 守卫（钉版回归测试）
 *
 * 背景：openclaw 对同步审批工厂标了 `@deprecated`，最终兼容日 **2026-12-31**，
 * 移除随**首个 2027 年 1 月 stable 版**发布（不走 Plugin SDK major）：
 *   - `openclaw/plugin-sdk/approval-handler-runtime.createChannelApprovalNativeRuntimeAdapter`
 *     → 替代：`createChannelApprovalNativeRuntimeAdapterAsync`
 *   - `openclaw/plugin-sdk/approval-handler-adapter-runtime.createLazyChannelApprovalNativeRuntimeAdapter`
 *     → 替代：`createLazyChannelApprovalNativeRuntimeAdapterAsync`
 *
 * 这类弃用的危险形态是**静默降级**而非立即报错：同步工厂在兼容期内仍能工作，
 * 但 openclaw 的 doctor 会记下 `deprecated-sdk-api` 使用（提示「Uses older
 * OpenClaw APIs」），到期后同步工厂被移除 ⇒ 审批卡投递路径在加载期就断。
 *
 * 守卫口径（与 src/features/approval-capability.ts 的实现对齐）：
 * 1. 源码**不得**再引用两个已弃用的同步工厂（按引号字面量扫，防动态 import 漏检）；
 * 2. 必须使用对应的 `*Async` 变体；
 * 3. capability 必须把适配器挂在 `nativeRuntimeAsync` 槽位上——框架侧
 *    `createChannelApprovalHandlerFromCapability` 读的是 `nativeRuntimeAsync ?? nativeRuntime`，
 *    只挂 `nativeRuntime` 会让 async 适配器拿不到；
 * 4. 钉版（package.json devDependency）必须同时具备 `*Async` 变体，
 *    否则抬高 peer 地板后编译期直接红（钉版 == 最旧受支持 API 面）。
 *
 * 运行方式: npx tsx tests/sdk-deprecated-approval-api.test.ts
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

let passed = 0;
let failed = 0;
const failedTests: string[] = [];

function test(name: string, fn: () => void): void {
  try {
    fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed++;
    failedTests.push(name);
    console.error(`  ✗ ${name}`);
    console.error(`    ${err instanceof Error ? err.message : String(err)}`);
  }
}

const CAPABILITY_FILE = join(ROOT, "src/features/approval-capability.ts");
const capabilitySource = readFileSync(CAPABILITY_FILE, "utf8");
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
};

/** 已弃用的同步审批工厂 → 对应的 Async 替代品。 */
const DEPRECATED_FACTORIES: Array<{ name: string; replacement: string }> = [
  {
    name: "createChannelApprovalNativeRuntimeAdapter",
    replacement: "createChannelApprovalNativeRuntimeAdapterAsync",
  },
  {
    name: "createLazyChannelApprovalNativeRuntimeAdapter",
    replacement: "createLazyChannelApprovalNativeRuntimeAdapterAsync",
  },
];

console.log("\n=== 已弃用审批工厂：源码零引用 ===");

for (const { name, replacement } of DEPRECATED_FACTORIES) {
  test(`src/ 不再引用 ${name}（替代品 ${replacement}）`, () => {
    // 按标识符边界匹配，避免 `createChannelApprovalNativeRuntimeAdapterAsync`
    // 这类含旧名子串的名字被误判为旧名引用。
    const uses = new RegExp(`\\b${name}\\b(?!Async)`).test(capabilitySource);
    assert.equal(
      uses,
      false,
      `src/features/approval-capability.ts 仍引用已弃用的 ${name}——` +
        `请改用 ${replacement}（兼容日 2026-12-31，2027.1 首个 stable 移除）`,
    );
  });

  test(`src/features/approval-capability.ts 使用 ${replacement}`, () => {
    assert.ok(
      capabilitySource.includes(replacement),
      `未找到 ${replacement}——审批适配器必须走 Async 变体`,
    );
  });
}

console.log("\n=== capability 槽位 ===");

test("审批适配器挂在 nativeRuntimeAsync 槽位（框架读 nativeRuntimeAsync ?? nativeRuntime）", () => {
  assert.ok(
    /nativeRuntimeAsync\s*:/.test(capabilitySource),
    "capability 未挂 nativeRuntimeAsync——框架侧 createChannelApprovalHandlerFromCapability " +
      "读的是 nativeRuntimeAsync ?? nativeRuntime，只挂 nativeRuntime 会让 async 适配器拿不到",
  );
});

console.log("\n=== 钉版能力面 ===");

test("钉版 openclaw 同时提供两个 *Async 变体", () => {
  const pinned = pkg.devDependencies?.openclaw;
  assert.ok(pinned, "package.json 缺 devDependencies.openclaw 钉版");
  assert.equal(
    pinned,
    pkg.peerDependencies?.openclaw?.replace(/^>=/, ""),
    "钉版必须恒等于 peer 承诺的最低版本",
  );
  const sdk = join(ROOT, "node_modules/openclaw/dist/plugin-sdk");
  const handler = readFileSync(join(sdk, "approval-handler-runtime.d.ts"), "utf8");
  const adapter = readFileSync(join(sdk, "approval-handler-adapter-runtime.d.ts"), "utf8");
  assert.ok(
    handler.includes("createChannelApprovalNativeRuntimeAdapterAsync"),
    `钉版 ${pinned} 缺 createChannelApprovalNativeRuntimeAdapterAsync`,
  );
  assert.ok(
    adapter.includes("createLazyChannelApprovalNativeRuntimeAdapterAsync"),
    `钉版 ${pinned} 缺 createLazyChannelApprovalNativeRuntimeAdapterAsync`,
  );
});

console.log("\n==================================================");
console.log(
  failed === 0
    ? `✓ all ${passed} tests passed`
    : `✗ ${failed} failed, ${passed} passed\n  失败项：\n  - ${failedTests.join("\n  - ")}`,
);
console.log("==================================================");

if (failed > 0) process.exit(1);
