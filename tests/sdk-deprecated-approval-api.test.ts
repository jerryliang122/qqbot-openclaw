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
 * 1. **src/ 全树**不得再引用两个已弃用的同步工厂——只扫单个文件不够：
 *    换一个文件 import 就绕过了（评审意见），故扫全部 src 源码；
 * 2. 必须使用对应的 `*Async` 变体；
 * 3. capability 必须把适配器挂在 `nativeRuntimeAsync` 槽位上——框架侧
 *    `createChannelApprovalHandlerFromCapability` 读的是 `nativeRuntimeAsync ?? nativeRuntime`，
 *    只挂 `nativeRuntime` 会让 async 适配器拿不到；断言的是**该槽位上的值**
 *    （属性名匹配不够：`nativeRuntimeAsync: undefined` 也匹配属性名）；
 * 4. 钉版（package.json devDependency）必须**在运行时真正导出**两个 `*Async` 变体——
 *    光看 .d.ts 里的名字不够（名字可能只存在于注释或未导出的声明里），
 *    故按 sdk-surface.test.ts 的同款做法放**裸 node 子进程**里 require 探测
 *    （tsx 会 patch Module._resolveFilename，进程内 require 会误报 ESM-only 依赖缺失）。
 *
 * 运行方式: npx tsx tests/sdk-deprecated-approval-api.test.ts
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, statSync } from "node:fs";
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

/** 递归收集 src/ 下的全部 .ts 源码。 */
function collectSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      collectSourceFiles(full, out);
    } else if (entry.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out;
}

const srcFiles = collectSourceFiles(join(ROOT, "src"));
const srcSources = srcFiles.map((f) => ({
  file: f.slice(ROOT.length + 1),
  text: readFileSync(f, "utf8"),
}));

const CAPABILITY_FILE = "src/features/approval-capability.ts";
const capabilitySource = srcSources.find((s) => s.file === CAPABILITY_FILE)?.text ?? "";

const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
};

/** 已弃用的同步审批工厂 → 对应的 Async 替代品（及其所在子路径）。 */
const DEPRECATED_FACTORIES: Array<{
  name: string;
  replacement: string;
  subpath: string;
}> = [
  {
    name: "createChannelApprovalNativeRuntimeAdapter",
    replacement: "createChannelApprovalNativeRuntimeAdapterAsync",
    subpath: "openclaw/plugin-sdk/approval-handler-runtime",
  },
  {
    name: "createLazyChannelApprovalNativeRuntimeAdapter",
    replacement: "createLazyChannelApprovalNativeRuntimeAdapterAsync",
    subpath: "openclaw/plugin-sdk/approval-handler-adapter-runtime",
  },
];

/**
 * 运行时导出探测放**裸 node 子进程**——复刻生产解析路径（CJS 加载器），
 * 结论才可信；进程内 require 会被 tsx 的 Module._resolveFilename patch 干扰。
 */
function probeRuntimeExport(
  subpath: string,
  name: string,
): { error?: string; missing: boolean } {
  const script = `
    try {
      const m = require(${JSON.stringify(subpath)});
      process.stdout.write(JSON.stringify({ missing: !(${JSON.stringify(name)} in m) }));
    } catch (e) {
      process.stdout.write(JSON.stringify({ error: String((e && e.message) || e).split('\\n')[0] }));
    }
  `;
  const out = execFileSync(process.execPath, ["-e", script], {
    cwd: ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return JSON.parse(out) as { error?: string; missing: boolean };
}

console.log(`\n=== 已弃用审批工厂：src/ 全树零引用（扫描 ${srcFiles.length} 个文件）===`);

for (const { name, replacement } of DEPRECATED_FACTORIES) {
  test(`src/ 全树不再引用 ${name}（替代品 ${replacement}）`, () => {
    // 按标识符边界匹配，避免 `createChannelApprovalNativeRuntimeAdapterAsync`
    // 这类含旧名子串的名字被误判为旧名引用。
    const pattern = new RegExp(`\\b${name}\\b(?!Async)`);
    const hits = srcSources.filter((s) => pattern.test(s.text)).map((s) => s.file);
    assert.equal(
      hits.length,
      0,
      `以下文件仍引用已弃用的 ${name}：${hits.join(", ")}——` +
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
  // 断言**该槽位上的值**是 async 适配器——只匹配属性名不够：
  // `nativeRuntimeAsync: undefined` 同样匹配属性名，却等于没有适配器。
  assert.ok(
    /nativeRuntimeAsync\s*:\s*createLazyChannelApprovalNativeRuntimeAdapterAsync\s*\(/.test(
      capabilitySource,
    ),
    "capability 未把 async 适配器挂到 nativeRuntimeAsync——框架侧 " +
      "createChannelApprovalHandlerFromCapability 读的是 nativeRuntimeAsync ?? nativeRuntime，" +
      "只挂 nativeRuntime 会让 async 适配器拿不到",
  );
  assert.ok(
    !/nativeRuntime\s*:\s*create/.test(capabilitySource),
    "capability 仍在 nativeRuntime 槽位挂适配器——框架优先读 nativeRuntimeAsync，" +
      "挂错槽位 = 适配器静默不被使用",
  );
});

console.log("\n=== 钉版能力面（运行时导出探测）===");

test("钉版恒等于 peer 承诺的最低版本", () => {
  const pinned = pkg.devDependencies?.openclaw;
  assert.ok(pinned, "package.json 缺 devDependencies.openclaw 钉版");
  assert.equal(
    pinned,
    pkg.peerDependencies?.openclaw?.replace(/^>=/, ""),
    "钉版必须恒等于 peer 承诺的最低版本",
  );
});

for (const { replacement, subpath } of DEPRECATED_FACTORIES) {
  test(`钉版 openclaw 在运行时导出 ${replacement}（${subpath}）`, () => {
    const probe = probeRuntimeExport(subpath, replacement);
    assert.equal(probe.error, undefined, `钉版 require ${subpath} 失败：${probe.error ?? ""}`);
    assert.equal(
      probe.missing,
      false,
      `钉版 openclaw 未导出 ${replacement}（${subpath}）——` +
        `Async 变体缺失 ⇒ 抬地板后编译期直接红`,
    );
  });
}

console.log("\n==================================================");
console.log(
  failed === 0
    ? `✓ all ${passed} tests passed`
    : `✗ ${failed} failed, ${passed} passed\n  失败项：\n  - ${failedTests.join("\n  - ")}`,
);
console.log("==================================================");

if (failed > 0) process.exit(1);
