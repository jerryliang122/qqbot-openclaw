/**
 * QQBot 插件运行时管理。
 *
 * 日志统一由 `utils/plugin-logger.ts` 提供，此处只管理 runtime 实例。
 */

import type { PluginRuntime } from "openclaw/plugin-sdk";
import { setOpenClawVersion } from "./bot-instance.js";
import { flushAllRefIndexStores } from "./features/ref-index-store.js";
import { getOpenclawVersion } from "./utils/pkg-version.js";

let runtime: PluginRuntime | null = null; // shared-state:exempt(lazy-cache)
let exitHooksInstalled = false; // shared-state:todo(#147-B2-C3)

export function setQQBotRuntime(next: PluginRuntime) {
  runtime = next;
  const version = getOpenclawVersion(next.version);
  setOpenClawVersion(version);
  installExitHooksOnce();
}

function installExitHooksOnce(): void {
  if (exitHooksInstalled) return;
  exitHooksInstalled = true;

  const flushStores = () => {
    try { flushAllRefIndexStores(); } catch {}
  };

  // c2c 入站防抖缓冲冲刷：动态 import 断开静态环
  // plugin-logger → runtime → inbound-debounce → dispatch → plugin-logger
  // （静态边会让 dispatch 图内的模块顶层求值撞上未初始化的 plugin-logger，
  // tsx/esbuild 下表现为 `__name is not a function`，见 CI 事故）。
  // 群合批缓冲同理（features/group-merge.ts 依赖 dispatch）——一并冲刷，
  // 否则退出时攒批的群消息会随进程消失。
  // 已知用户记账只补一次：flushKnownUsers 每次都做文件 IO，而 beforeExit
  // 处理器里安排的 IO 会让 beforeExit 再次触发 ⇒ 不加幂等守卫会无限循环。
  let knownUsersFlushAttempted = false;
  const flushDebounceBuffers = async (): Promise<void> => {
    try {
      const m = await import("./features/inbound-debounce.js");
      await m.flushAllC2CInboundDebouncers();
    } catch {}
    try {
      const m = await import("./features/group-merge.js");
      await m.flushAllGroupMergeQueues();
    } catch {}
    // 群聊持久化入站：先把队列里 pending 的行派发出去，再停 drain。
    // （不冲刷的话，退出时已落盘但未派发的群消息会一直留在队列里，
    //  下次启动才被 recoverStaleClaims 捞出来重投。）
    try {
      const m = await import("./features/ingress-queue.js");
      await m.flushIngressQueues();
      await m.disposeIngressQueues();
    } catch {}
    // 已知用户记账（#151 review）：scheduleFlush 的定时器是 unref 的，进程退出
    // 不会等它 ⇒ 最后 5 秒的记账会随进程丢失。这里补一次冲刷。
    // 「读盘失败无权威快照」时 flushKnownUsers 走退避重试而不写盘（内部已 catch、
    // 返回的 promise 不会 reject）⇒ 不额外拉长等待，1.5s 退出宽限保持不变。
    if (!knownUsersFlushAttempted) {
      knownUsersFlushAttempted = true;
      try {
        const m = await import("./features/proactive.js");
        await m.flushKnownUsers();
      } catch {}
    }
  };

  process.on('beforeExit', () => {
    flushStores();
    // flush 的异步 dispatch 会重新拉起事件循环，turn 自然跑完后再进 beforeExit
    void flushDebounceBuffers();
  });

  // SIGINT/SIGTERM：有界等待（≤1.5s）缓冲冲刷完成再退出。flushAll 是
  // 两段式：先 flushKey 等「turn 已入 lane 队列」（admission），再等在途
  // dispatch 的 completion（整个 turn run）——退出宽限内能跑完的 turn
  // 把回复发完；不为更长的 agent turn 无界等待（turn 被框架队列 defer 时
  // 后台继续，无界等待会让 Ctrl+C 卡死）。二次信号不受影响（handler
  // 幂等，超时定时器兜底强退）。
  const shutdown = () => {
    flushStores();
    const forceExit = () => process.exit(0);
    const timer = setTimeout(forceExit, 1500);
    void flushDebounceBuffers().finally(() => {
      clearTimeout(timer);
      forceExit();
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

export function getQQBotRuntime(): PluginRuntime {
  if (!runtime) throw new Error("QQBot runtime not initialized");
  return runtime;
}

export function tryGetQQBotRuntime(): PluginRuntime | null {
  return runtime;
}
