/**
 * 跨模块实例共享的进程级状态（issue #147 B2 C3）。
 *
 * **为什么需要它**：插件可能在一个进程里被加载两次——openclaw 框架在部分
 * 执行上下文（后台任务 / bootstrap 兜底注册表等）会经 jiti / 二次加载产生
 * 插件的**另一个模块实例**。文件顶层的 `Map` / `Set` / 可变 `let` 在两个
 * 实例里各持一份、互相看不见：实例 A 登记的状态，实例 B 查不到。已修的三波
 * 都是同一形态的事故：
 * - `src/outbound/outbound-service.ts` 的 gateway 注册表（issue #15）——第二
 *   实例注册表为空，主动发送全部报 `Bot "<accountId>" not running`；
 * - `src/features/ingress-batcher.ts` 的幂等守卫（issue #147 B2）——守卫分裂，
 *   同一批群消息被判「未派发过」⇒ 重复派发；
 * - `src/features/question-helpers.ts` 的 ask_user 待答 pending（issue #147 B2）
 *   ——按钮回调 / 文字答案进了另一实例 ⇒ 用户作答丢失。
 *
 * **修法**：把状态挂到 `globalThis[Symbol.for('openclaw-qqbot.<key>')]`——
 * `Symbol.for` 返回全进程同一 symbol（跨模块实例、含 dist 单文件产物共享），
 * 先读后写：键已存在直接复用，不存在才 `init()` 并写回。同一 key 的 `init`
 * 只会执行一次。
 *
 * **单一实现家**：本文件是 `src/` 内唯一允许直接写
 * `Symbol.for('openclaw-qqbot…')` 的地方（守卫只扫 `src/`，见
 * tests/shared-module-state.test.ts；tests/ 里的守卫测试合法地直接写该键）。
 * 其余模块一律经本工具取共享状态；未迁移的裸顶层可变状态必须带
 * `// shared-state:todo(<id>)` / `// shared-state:exempt(<reason>)` 行尾标记。
 *
 * 本文件刻意**零 import**：它是全仓共享状态的底层叶子，处于多条循环依赖环的
 * 路径上（如 outbound-service 环），任何反向 import 都会把环带进来。
 */

/**
 * 按 key 取（或惰性初始化）一份进程级共享状态。
 *
 * - 同一 key 返回同一个对象（跨模块实例亦然）；
 * - `init` 只在该 key 尚无共享值时执行一次；
 * - key 命名：新 key 用 `<module>.<name>` 小驼峰（如
 *   `'webhookDispatchTracker.nextDispatchId'`）；既有扁平 key（`'gateways'` /
 *   `'runtime'` / `'historyStore'` / `'ingressEffectGuards'` /
 *   `'pendingMultiQuestions'` 等）保留不改。实际 Symbol key 为
 *   `openclaw-qqbot.<key>`，**改 key 等于换一份新状态**——全部 key 由
 *   tests/shared-module-state.test.ts 的 REQUIRED_SHARED_KEYS 锁定
 *   （改 key / 新增未登记都必红）。
 */
export function sharedState<T>(key: string, init: () => T): T {
  const symbol = Symbol.for(`openclaw-qqbot.${key}`);
  const registry = globalThis as unknown as Record<symbol, unknown>;
  if (symbol in registry) return registry[symbol] as T;
  const created = init();
  registry[symbol] = created;
  return created;
}
