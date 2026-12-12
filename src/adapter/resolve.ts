/**
 * Runtime Adapters — 一次 resolve，全程复用。
 *
 * Capability Probe 模式：按候选 API 路径探测，选出第一个可用函数。
 * 构建基线为 openclaw 2026.11.12（peer >=2026.11.12），不再保留对更旧版本的回退。
 *
 * 调用方通过 `resolveRuntimeAdapters(runtime)` 获取适配层对象，
 * 后续所有 dispatch / channel 代码只使用 adapters 上的方法。
 */

import type { PluginRuntime } from 'openclaw/plugin-sdk';
import type { PluginLogger } from '../utils/plugin-logger.js';

// ── 类型 ──

export interface RuntimeAdapters {
  /** 入站事件处理 */
  inboundRun: ((params: any) => Promise<any>) | null;
  /**
   * routed 回复派发（`runtime.channel.inbound.dispatch`）。
   *
   * issue #196：入站回复改走 routed API——core 独占 message_sending /
   * durable 分支 / delivery custody。插件**不直接调用**它：core 在
   * `inbound.run` 的 resolveTurn 结果里读到 `route` 且没有 `runDispatch` 时，
   * 内部就会走 routed 派发（`dispatchRoutedChannelTurn`）。
   *
   * 这里只做**能力探测**：钉版基线（2026.11.12）必须有它，否则插件的
   * resolveTurn 形状与 core 的期望对不上。
   */
  dispatchInbound: ((params: any) => Promise<any>) | null;
  /** Agent 路由解析 */
  resolveAgentRoute: ((params: any) => any) | null;
  /**
   * 构建 agent 作用域 session key（框架原语，与 resolveAgentRoute 同源）。
   * 缺失时调用方退到本地等价镜像——key 文法必须与框架逐字同形。
   */
  buildAgentSessionKey: ((params: any) => string) | null;
  /** 构建入站上下文 */
  buildInboundContext: ((params: any) => any) | null;
  /**
   * 入站 ingress 准入解析（owner 绑定，`runtime.channel.inbound.ingress.resolve`）。
   *
   * 产出可传入 buildContext `channelIngress` 的 admission evidence——openclaw
   * 2026.11.5 起 `sessions_spawn` 派发守卫要求 context 携带该 evidence 暗携带的
   * Gateway resolver（custody），否则 QQ 渠道子代理派发 100% 失败（issue #116）。
   * 该 API 自 2026.10.5 起注入（registry `createHostChannelIngressRuntime`），
   * 与 buildContext 的 evidence 包装共用同一 owner，`ownerMatches` 天然成立。
   * 缺失时调用方不传 `channelIngress`（行为=旧版：无 custody，其余功能不受影响）。
   */
  resolveChannelMessageIngress: ((params: any) => Promise<any>) | null;
  /** Session 记录 */
  recordInboundSession: ((params: any) => Promise<void>) | null;
  /** 格式化 envelope */
  formatEnvelope: ((params: any) => string) | null;
  /** 解析 envelope format options */
  resolveEnvelopeFormatOptions: ((cfg: any) => any) | null;
  /** Markdown 文本分块 */
  chunkMarkdownText: ((text: string, limit: number) => string[]) | null;
  /** 远程媒体保存（图片/语音下载） */
  saveRemoteMedia: ((opts: { url: string; subdir?: string; originalFilename?: string }) => Promise<{ path: string } | null>) | null;
  /** 获取当前配置快照 */
  getConfig: (() => any) | null;
  /**
   * 持久化配置变更。
   *
   * 接受一个 mutator 回调，接收当前 config 对象（可变），
   * 可直接修改或返回新对象。适配器负责确保写入和热重载。
   */
  persistConfig: ((mutator: (cfg: any) => any) => Promise<void>) | null;
  /** openclaw 版本 */
  version: string;
}

// ── Probe 辅助 ──

type ProbePath = string[];

/**
 * 从 runtime 对象沿路径探测函数。返回 bound function 或 null。
 */
function probeFunction(rt: any, paths: ProbePath[]): ((...args: any[]) => any) | null {
  for (const path of paths) {
    let target = rt;
    let parent = rt;
    for (let i = 0; i < path.length; i++) {
      parent = target;
      target = target?.[path[i]];
      if (target === undefined || target === null) break;
    }
    if (typeof target === 'function') {
      // bind 到 parent（倒数第二层），确保 this 上下文正确
      return target.bind(parent);
    }
  }
  return null;
}

// ── 主入口 ──

/**
 * 一次性 resolve 所有 runtime adapter。
 *
 * 通常在 gateway ready 后（首条消息到来前）调用一次，结果缓存复用。
 * 返回 null 的字段表示该能力不可用，调用方按需降级或走 fallback。
 */
export function resolveRuntimeAdapters(
  rt: PluginRuntime,
  log?: PluginLogger,
): RuntimeAdapters {
  const version = (rt as any).version ?? 'unknown';

  const inboundRun = probeFunction(rt, [
    ['channel', 'inbound', 'run'],
  ]);

  const dispatchInbound = probeFunction(rt, [
    ['channel', 'inbound', 'dispatch'],
  ]);

  const resolveAgentRoute = probeFunction(rt, [
    ['channel', 'routing', 'resolveAgentRoute'],
  ]);

  const buildAgentSessionKey = probeFunction(rt, [
    ['channel', 'routing', 'buildAgentSessionKey'],
  ]);

  const rawBuildContext = probeFunction(rt, [
    ['channel', 'inbound', 'buildContext'],
  ]);

  const buildInboundContext: RuntimeAdapters['buildInboundContext'] = rawBuildContext
    ? (params) => rawBuildContext(params)
    : null;

  const resolveChannelMessageIngress = probeFunction(rt, [
    ['channel', 'inbound', 'ingress', 'resolve'],
  ]);

  const recordInboundSession = probeFunction(rt, [
    ['channel', 'session', 'recordInboundSession'],
  ]);

  const formatEnvelope = probeFunction(rt, [
    ['channel', 'reply', 'formatAgentEnvelope'],
  ]);

  const resolveEnvelopeFormatOptions = probeFunction(rt, [
    ['channel', 'reply', 'resolveEnvelopeFormatOptions'],
  ]);

  const chunkMarkdownText = probeFunction(rt, [
    ['channel', 'text', 'chunkMarkdownText'],
  ]);

  const saveRemoteMedia = probeFunction(rt, [
    ['channel', 'media', 'saveRemoteMedia'],
  ]);

  const getConfig = probeFunction(rt, [
    ['config', 'current'],
  ]);

  const rawMutateConfig = probeFunction(rt, [['config', 'mutateConfigFile']]);

  const persistConfig: RuntimeAdapters['persistConfig'] = rawMutateConfig
    ? async (mutator: (cfg: any) => any) => {
        await rawMutateConfig({
          afterWrite: 'hot-reload',
          mutate: mutator,
        });
      }
    : null;

  // 日志汇总
  const resolved = [
    inboundRun && 'inboundRun',
    dispatchInbound && 'dispatchInbound',
    resolveAgentRoute && 'resolveAgentRoute',
    buildAgentSessionKey && 'buildAgentSessionKey',
    buildInboundContext && 'buildInboundContext',
    resolveChannelMessageIngress && 'resolveChannelMessageIngress',
    recordInboundSession && 'recordInboundSession',
    formatEnvelope && 'formatEnvelope',
    chunkMarkdownText && 'chunkMarkdownText',
    saveRemoteMedia && 'saveRemoteMedia',
    getConfig && 'getConfig',
    persistConfig && 'persistConfig',
  ].filter(Boolean);

  log?.info(
    `[qqbot:adapter] openclaw=${version} resolved ${resolved.length} adapters: ${resolved.join(', ')}`,
  );

  return {
    inboundRun,
    dispatchInbound,
    resolveAgentRoute,
    buildAgentSessionKey,
    buildInboundContext,
    resolveChannelMessageIngress,
    recordInboundSession,
    formatEnvelope,
    resolveEnvelopeFormatOptions,
    chunkMarkdownText,
    saveRemoteMedia,
    getConfig,
    persistConfig,
    version,
  };
}

// ── 全局缓存（所有消费者共享同一份 adapters） ──

let _cachedAdapters: RuntimeAdapters | null = null; // shared-state:exempt(lazy-cache)
let _cachedRuntimeRef: WeakRef<PluginRuntime> | null = null; // shared-state:exempt(lazy-cache)

/**
 * 获取 RuntimeAdapters 的全局缓存版本。
 *
 * - 自动基于 runtime 实例的 WeakRef 判断是否需要重新 resolve
 * - 如果 runtime 被替换（框架热更新、二次 register），自动刷新
 * - 所有消费者（dispatch / channel / middleware）共用一份，避免重复 probe
 *
 * @param rt 当前 PluginRuntime 实例
 * @param log 可选日志（仅在首次 resolve 或 runtime 变更时输出）
 */
export function getAdapters(
  rt: PluginRuntime,
  log?: PluginLogger,
): RuntimeAdapters {
  const cached = _cachedRuntimeRef?.deref();
  if (cached === rt && _cachedAdapters) {
    return _cachedAdapters;
  }
  // runtime 引用变化（首次 / 热更新）→ 重新 resolve
  _cachedAdapters = resolveRuntimeAdapters(rt, log);
  _cachedRuntimeRef = new WeakRef(rt);
  return _cachedAdapters;
}

/**
 * 持久化配置（auth.login 场景）。
 *
 * 走 config.mutateConfigFile（原子操作，支持 afterWrite 策略）。
 */
export async function persistAuthConfig(
  runtime: Record<string, unknown>,
  cfg: Record<string, unknown>,
  afterWrite = 'restart',
): Promise<void> {
  const config: Record<string, unknown> | undefined = runtime.config as any;

  if (typeof config?.mutateConfigFile !== 'function') {
    throw new Error('persistAuthConfig: runtime.config.mutateConfigFile is unavailable (requires openclaw >= 2026.11.12)');
  }
  await (config.mutateConfigFile as Function)({
    mutate: () => cfg,
    afterWrite,
  });
}

/**
 * 强制清除 adapter 缓存（仅测试用）
 */
export function _resetAdaptersCache(): void {
  _cachedAdapters = null;
  _cachedRuntimeRef = null;
}

