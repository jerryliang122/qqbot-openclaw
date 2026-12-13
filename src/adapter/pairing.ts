/**
 * Pairing Runtime — openclaw/plugin-sdk/conversation-runtime
 *
 * readAllowFromStore / issueChallenge / buildReply 直接来自 `conversation-runtime`。
 *
 * ⚠️ 该子路径在钉版 2026.12.10 的 `docs/plugins/sdk-subpaths.md` 里标为
 * **Deprecated broad barrel**（"prefer focused binding subpaths"）——**仍导出、
 * 仍可用**（钉版包内文档未载移除日期），但**不是「稳定 subpath」**。聚焦子路径
 * `plugin-sdk/channel-pairing` 仅 re-export read 系两个函数
 * （`readChannelAllowFromStore` / `readChannelAllowFromStoreSync`，其余导出是
 * controller 形态 helper），**就 `upsertChannelPairingRequest` /
 * `buildPairingReply` 而言没有等价直接导出**（要走 `createChannelPairingController`
 * + `PluginRuntime` 注入形态）⇒ 迁移需重新设计，跟踪 issue #98。
 *
 * approveCode 例外：`approveChannelPairingCode` 至今未从任何 plugin-sdk
 * 子路径导出（逐版核对 9.1 / 9.2 / 10.5 均无；只存在于内部 pairing-store
 * chunk 与 `openclaw pairing approve` CLI），走与网关同源的 CLI 执行
 * （见 secret-store-cli 的 resolveOpenClawCli 同源约束）。
 *
 * ## 为什么用 ESM `import()` 而不是 `createRequire`（钉版 2026.12.10）
 *
 * `conversation-runtime` 是 **ESM-only** 子路径。原先走 `createRequire`（CJS
 * require）加载：生产（Node 24 的 require(esm)）能过，但**测试运行器会把
 * openclaw 的 ESM 图降级成 CJS**（tsx 的 CJS hook）⇒ openclaw 12.10 新增的
 * 依赖 `agentprofiles` 是 **ESM-only**（其 package.json 的 `exports` 只有
 * `import` 条件、没有 `require` 条件）⇒ CJS require 直接
 * `ERR_PACKAGE_PATH_NOT_EXPORTED`（"No \"exports\" main defined in
 * .../agentprofiles/package.json"），配对相关用例全红。
 * 改用动态 `import()` 后一律走 ESM 解析（`import` 条件命中），测试与生产
 * 同源。代价：`buildReply` 从同步变异步（模块加载本身是异步的）。
 */
import { spawn } from 'node:child_process';
import * as path from 'node:path';
import { resolveOpenClawCli } from '../features/secret-store-cli.js';
import { createPluginLogger } from '../utils/plugin-logger.js';

const pairingLog = createPluginLogger({ prefix: '[pairing]' });

export interface PairingApi {
  readAllowFromStore: (params: { channel: string; accountId: string }) => Promise<string[]>;
  issueChallenge: (params: { channel: string; id: string; accountId: string }) => Promise<{ code: string }>;
  /** 异步：模块本身是 ESM-only 子路径（见文件头「为什么用 ESM import()」） */
  buildReply: (params: { code: string; channel: string }) => Promise<string>;
  /** 经 `openclaw pairing approve` 执行；返回是否成功 */
  approveCode: (params: { channel: string; code: string; accountId?: string }) => Promise<{ approved: boolean }>;
}

type PairingModule = {
  readChannelAllowFromStore: (channel: string, env?: unknown, accountId?: string) => Promise<string[]>;
  upsertChannelPairingRequest: (params: { channel: string; id: string; accountId?: string }) => Promise<{ code: string }>;
  buildPairingReply: (params: { channel: string; idLine?: string; code: string }) => string;
};

let _modPromise: Promise<PairingModule> | undefined; // shared-state:exempt(lazy-cache)

function loadMod(): Promise<PairingModule> {
  _modPromise ??= import('openclaw/plugin-sdk/conversation-runtime') as unknown as Promise<PairingModule>;
  return _modPromise;
}

/**
 * 获取 Pairing API（conversation-runtime 为已弃用的 broad barrel，12.10 仍导出；
 * 加载失败即抛错——由调用方的 try/catch 兜住）。
 */
export function getPairingApi(): PairingApi {
  return {
    readAllowFromStore: async (params) =>
      (await loadMod()).readChannelAllowFromStore(params.channel, undefined, params.accountId),
    issueChallenge: async (params) =>
      (await loadMod()).upsertChannelPairingRequest({
        channel: params.channel,
        id: params.id,
        accountId: params.accountId,
      }).then((r) => ({ code: r.code })),
    buildReply: async (params) =>
      (await loadMod()).buildPairingReply({
        channel: params.channel,
        idLine: '', // qqbot 无额外 ID 信息，留空即可
        code: params.code,
      }),
    approveCode: (params) => approveViaCli(params),
  };
}

const APPROVE_TIMEOUT_MS = 30_000;
const STDERR_TAIL_LIMIT = 500;

async function approveViaCli(params: {
  channel: string;
  code: string;
  accountId?: string;
}): Promise<{ approved: boolean }> {
  const cli = resolveOpenClawCli();
  const args = [
    ...cli.args,
    'pairing',
    'approve',
    '--channel',
    params.channel,
    ...(params.accountId ? ['--account', params.accountId] : []),
    params.code,
  ];
  return new Promise((resolve) => {
    const child = spawn(cli.cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    // 收集 stderr 尾部：spawn 失败/非零退出时区分「CLI 坏了」与「码无效」
    let stderrTail = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-STDERR_TAIL_LIMIT);
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), APPROVE_TIMEOUT_MS);
    child.on('error', (err) => {
      clearTimeout(timer);
      pairingLog.warn(`approve CLI spawn failed: ${err.message}`, { cmd: cli.cmd });
      resolve({ approved: false });
    });
    child.on('close', (codeNum) => {
      clearTimeout(timer);
      if (codeNum !== 0) {
        pairingLog.warn(`approve CLI exited ${codeNum}`, { channel: params.channel, accountId: params.accountId, stderr: stderrTail || undefined });
      }
      resolve({ approved: codeNum === 0 });
    });
  });
}
