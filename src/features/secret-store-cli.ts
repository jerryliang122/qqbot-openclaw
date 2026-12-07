/**
 * openclaw CLI 入口解析器
 *
 * 把「调用 openclaw CLI」这件事收敛到一处：命令形态（`[node, cli.mjs]`）
 * 的解析与缓存。
 *
 * 当前唯一调用方是 `src/adapter/pairing.ts`（配对码审批走
 * `openclaw channels pairing approve`）——配对属通道契约，不可移除。
 *
 * 为什么 CLI 必须与网关同源：CLI 直写本地共享 state 库，而库 schema 归
 * 网关版本所有；dev 场景插件仓库 node_modules 里常 pin 着旧版副本，旧 CLI
 * 会拒写新 schema 库（2026-08-30：dev 副本 2026.8.1-beta.3/schema 9 拒写
 * 全局 2026.9.1-beta.1/schema 12 的库，exit 1）。
 *
 * 注：本文件读 node:fs / node:path 做包根定位，不 spawn 任何子进程。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

// CJS 兼容：__filename 在 CJS 中可用，ESM 中使用 import.meta.url
const __file = typeof __filename !== 'undefined'
  ? __filename
  : fileURLToPath(import.meta.url);
const require_ = createRequire(__file);

// ── CLI 入口解析 ───────────────────────────────────────────────────────────

export interface CliCommand {
  cmd: string;
  /** CLI 入口自身的前置参数（如 [cli.js]） */
  args: string[];
}

let cachedCli: CliCommand | undefined; // shared-state:exempt(lazy-cache)

/**
 * 解析 openclaw CLI 命令形态。
 *
 * 优先级：
 * 1. 正在运行的网关自身的 openclaw 安装（process.argv[1] 向上定位包根）。
 *    CLI 直写本地 state 库，而库 schema 归网关版本所有，CLI 必须与网关同源；
 *    dev 场景插件仓库 node_modules 里常 pin 着旧版副本，旧 CLI 会拒写新
 *    schema 库（2026-08-30：dev 副本 2026.8.1-beta.3/schema 9 拒写全局
 *    2026.9.1-beta.1/schema 12 的库，exit 1）。
 * 2. require.resolve('openclaw')（生产安装经 preload symlink 指向全局安装）。
 * 两种解析均得 `[node, cli.mjs]`（跨平台、不依赖 PATH）；兜底 PATH 上的
 * `openclaw`。
 */
export function resolveOpenClawCli(): CliCommand {
  if (cachedCli) return cachedCli;
  const gatewayEntry = process.argv[1];
  if (gatewayEntry) {
    const cli = cliFromPackageRoot(
      findOpenClawPackageRoot(path.dirname(path.resolve(gatewayEntry))),
    );
    if (cli) {
      cachedCli = cli;
      return cachedCli;
    }
  }
  try {
    const entryPath = require_.resolve('openclaw');
    const cli = cliFromPackageRoot(findOpenClawPackageRoot(path.dirname(entryPath)));
    if (cli) {
      cachedCli = cli;
      return cachedCli;
    }
  } catch {
    // openclaw 不可解析（理论上不会——preload 保证 peer 可用）→ 走 PATH
  }
  cachedCli = { cmd: 'openclaw', args: [] };
  return cachedCli;
}

/** 从起始目录向上查找 name 为 openclaw 的包根（最多 6 层，跳过无关包） */
function findOpenClawPackageRoot(startDir: string): string | undefined {
  let dir = startDir;
  for (let i = 0; i < 6; i += 1) {
    const pkgPath = path.join(dir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { name?: string };
        if (pkg.name === 'openclaw') return dir;
      } catch {
        // 损坏的 package.json → 继续向上
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
  return undefined;
}

/** 读取包根 bin 字段，构造 [node, <bin>] 形态的 CLI 命令；不可用返回 undefined */
function cliFromPackageRoot(pkgRoot: string | undefined): CliCommand | undefined {
  if (!pkgRoot) return undefined;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(pkgRoot, 'package.json'), 'utf8')) as {
      bin?: Record<string, string> | string;
    };
    const binField = pkg.bin;
    const binEntry =
      typeof binField === 'string'
        ? binField
        : binField?.openclaw ?? Object.values(binField ?? {})[0];
    if (binEntry) {
      return { cmd: process.execPath, args: [path.resolve(pkgRoot, binEntry)] };
    }
  } catch {
    // 不可读 → 落下一优先级
  }
  return undefined;
}

/** 测试辅助：清除缓存的 CLI 解析结果 */
export function __resetCachedCliForTest(): void {
  cachedCli = undefined;
}
