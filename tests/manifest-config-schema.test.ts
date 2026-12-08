/**
 * manifest 配置 schema 回归测试
 *
 * 背景：`channels.qqbot` 段的配置 schema **只能**来自
 * `openclaw.plugin.json` 的 `channelConfigs.qqbot.schema`（手写 JSON Schema）——
 * 框架的 registry 只从 manifest 采集通道 schema（`manifest-registry` 的
 * `buildRecord` → `collectChannelSchemaMetadataWithOwnership` →
 * `prepareChannelConfigSchema`），插件运行时的 `plugin.configSchema` 走的是
 * **插件级** `plugins.<id>` 段，管不到 `channels.qqbot`。
 *
 * 该 schema 的作用：
 * 1. **Control UI 配置表单**（哪些字段出现、什么控件、help 文本）
 * 2. **UI 默认值**（schema 的 `default`）
 * 3. **schema 合法性自检**（框架会拒绝非法 schema）
 *
 * 此前 manifest 只声明了 `appId` / `clientSecret`，导致 Control UI 的 QQ
 * 配置表单只有两个字段——用户想配 `groups` / `dmPolicy` / `allowFrom` 等
 * 十几个实际被插件读取的配置项，只能手写 JSON。
 *
 * 本测试锁定：
 * - manifest 能被框架的 `loadPluginManifest` 正常解析
 * - schema 覆盖 `QQBotAccountConfig` 的**全部**键（顶层 + accounts 段）
 *   ——`additionalProperties: false` 下漏一个键，用户写了就会被拒
 * - schema 本身合法（框架的 `validateJsonSchemaValue` 通过）
 * - 典型配置能通过校验
 *
 * 运行方式：npx tsx tests/manifest-config-schema.test.ts
 */

import assert from 'node:assert';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * 按模式发现并加载框架 dist 内部模块（跨 openclaw 版本）。
 * 2026-10-22 抬地板 9.1→10.5 时引入：框架 dist 文件名带构建哈希且
 * 10.x 起后缀 .js→.mjs，硬编码路径每版必碎。绑定字母（minified exports）
 * 两版恰好一致（manifest.r=loadPluginManifest、validator.n=validateJsonSchemaValue、
 * validator.r=validatePluginSchemaValue），但仍按行为探测兜底：
 * - manifest：r(root) 返回含 ok:boolean 的结果对象
 * - validator：n/r 均为函数（named-export 版文件会被跳过）
 */
async function loadFrameworkModules(): Promise<{
  manifest: { r: (root: string) => { ok: boolean; manifest?: unknown; error?: unknown } };
  validator: {
    n: (params: { schema: unknown; value: unknown }) => void;
    r: (params: {
      origin: string;
      schema: unknown;
      cacheKey: string;
      value: unknown;
      applyDefaults: boolean;
    }) => { ok: boolean; errors?: unknown[] };
  };
}> {
  const distDir = join(process.cwd(), 'node_modules/openclaw/dist');
  const importAll = async (stemRe: RegExp): Promise<Array<Record<string, unknown>>> => {
    const files = readdirSync(distDir).filter((f) => stemRe.test(f));
    const mods: Array<Record<string, unknown>> = [];
    for (const f of files) {
      try {
        mods.push(await import(pathToFileURL(join(distDir, f)).href));
      } catch {
        /* 个别内部模块可能因缺可选依赖加载失败——跳过，找得到目标即可 */
      }
    }
    return mods;
  };

  let manifest: { r: (root: string) => { ok: boolean } } | undefined;
  for (const m of await importAll(/^manifest-{1,2}[A-Za-z0-9_-]+\.(mjs|js)$/)) {
    const fn = m.r;
    if (typeof fn !== 'function') continue;
    try {
      const res = fn(process.cwd());
      if (res && typeof (res as { ok?: unknown }).ok === 'boolean') {
        manifest = m as typeof manifest;
        break;
      }
    } catch {
      /* 继续探测下一个候选 */
    }
  }
  assert.ok(manifest, '未能在 openclaw dist 中按行为探测到 loadPluginManifest（manifest.r）');

  let validator: { n: unknown; r: unknown } | undefined;
  for (const m of await importAll(/^schema-validator-[A-Za-z0-9_-]+\.(mjs|js)$/)) {
    if (typeof m.n === 'function' && typeof m.r === 'function') {
      validator = m as typeof validator;
      break;
    }
  }
  assert.ok(validator, '未能在 openclaw dist 中探测到 schema-validator（n=validateJsonSchemaValue, r=validatePluginSchemaValue）');

  return { manifest: manifest as never, validator: validator as never };
}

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

// ── 权威来源：src/types.ts 的 QQBotAccountConfig ────────────────────

/** 从 src/types.ts 提取 QQBotAccountConfig 的键清单 */
function readAccountConfigKeys(): string[] {
  const src = readFileSync(join(process.cwd(), 'src', 'types.ts'), 'utf8');
  const start = src.indexOf('export interface QQBotAccountConfig');
  assert.ok(start > 0, '应能在 src/types.ts 找到 QQBotAccountConfig');
  const seg = src.slice(start, src.indexOf('\n}', start));
  return [...seg.matchAll(/^\s{2}([a-zA-Z][a-zA-Z0-9]*)\??:/gm)].map((m) => m[1]);
}

/** 从 src/types.ts 提取任意具名 interface 的键清单 */
function readInterfaceKeys(iface: string): string[] {
  const src = readFileSync(join(process.cwd(), 'src', 'types.ts'), 'utf8');
  const start = src.indexOf(`export interface ${iface}`);
  assert.ok(start > 0, `应能在 src/types.ts 找到 ${iface}`);
  const seg = src.slice(start, src.indexOf('\n}', start));
  return [...seg.matchAll(/^\s{2}([a-zA-Z][a-zA-Z0-9]*)\??:/gm)].map((m) => m[1]);
}

// ── 通用守卫：manifest 声明面 ↔ src/ 实现面的「声明漂移」防线 ──────────
//
// 背景（issue #141）：`urlDirectUpload` 在 manifest 三处完整声明、UI 文案
// 还承诺「失败自动回退为下载后 Base64 上传」，但 `src/` 内**零实现** ⇒
// 用户按 manifest / Control UI 配这个键完全无效，是一句假承诺。本组用例
// 防同类漂移复发（与 #136 同类：都属于「声明面漂移」）。
//
// 口径（缺一条守卫就会漏，三条都硬）：
// 1. **键集合 = manifest schema 递归全量**——顶层 + `accounts.<id>` +
//    `groups.<id>` + 各类嵌套块的 `properties` 全收。只取顶层会让**群级键
//    整体逃逸**，而群配置正是漂移高发区（`groups.<id>.*`）。
// 2. **扫描面 = `src/**` 的实现文件 + 仓库根 `*.ts`**——框架侧 adapter
//    可能落在根（AGENTS.md § Project layout）；漏掉根会让只在根级被读取
//    的键**误红**。`*.d.ts` 是纯类型声明面（ambient stub / 类型增强），
//    不算实现，排除。
// 3. **只认真实读取**——先剥离注释、字符串字面量、`interface` / `type`
//    **声明体**，再匹配。`urlDirectUpload` 原本只躲在 `src/types.ts` 的
//    interface 里；不剥声明体它就会被当成「有引用」而漏判。
//    模板字面量的 `${}` 插值**保留**（插值里是真实代码），边界解析沿用
//    `tests/log-redaction-lint.test.ts` 的帧栈手法（string / template /
//    interp / regex 四种帧），不写朴素正则剥离。
//
// **已知限制**（评审合成注入实测；本守卫是「名字级下限」防线，不是语义
// 审计——不要夸大它的能力，放宽或收紧判据都要先想清楚这四类）：
// - **通用词键名近乎无效**：`enabled` / `max` / `name` / `mode` / `scope` /
//   `path` 这类键在多个无关文件里都有 `.key` 成员访问，任何无关代码都能
//   满足「有实现引用」——对这类键测不出「块级零实现」。
// - **仍会假绿的形态**：① 必选成员藏在交叉类型别名（`type X = A & {…}`）
//   或函数参数类型字面量里（`stripDeclarationBodies` 只剥 `interface` /
//   `type X = {…}` 直接形态）——**注：该类与「defaults 字面量只写不读」
//   已被解构判据收窄关闭**（`{ key: value }` 写入与类型位置不再计入证据，
//   `mediaMaxMb` 因此改为显式豁免）；② 新增嵌套块后代码只读 `cfg.zzBlock`、
//   块内子键零实现；③ 简写属性 `{ key }` 恰好来自同名局部变量 / import 绑定
//   而非配置对象（纯正则分不出来源）。
// - **会误红（fail-closed）**：① 真实读取走 `cfg['key']` 字符串下标会被漏判；
//   ② 解构重命名 `const { key: alias } = cfg`、带默认值 `const { key = d } = cfg`
//   会被判未实现——重命名与对象字面量写入在正则上同形，无法纯正则区分。
//   当前树均无这些形态；真出现时按红提示人工复核，不要为过测改写实现。
// - **正则启发式两处失手**（合成用例证实，当前语料未触发）：`if (…)
//   /re/.test(x)` 的 `/re/` 被当成除法、`x! / 2` 的 `/` 被当成正则开头。

/** 守卫用的扫描语料：`src/**` 实现文件（排除 `*.d.ts`）+ 仓库根 `*.ts`。 */
function collectScanCorpus(): string[] {
  const root = process.cwd();
  const files: string[] = [];
  for (const rel of readdirSync(join(root, 'src'), { recursive: true })) {
    if (typeof rel !== 'string') continue;
    // `*.d.ts` = ambient stub / 类型增强（纯类型声明面），不算实现
    if (!rel.endsWith('.ts') || rel.endsWith('.d.ts')) continue;
    files.push(join(root, 'src', rel));
  }
  for (const name of readdirSync(root)) {
    if (typeof name !== 'string' || !name.endsWith('.ts')) continue;
    // 构建配置不是插件实现，排除
    if (name === 'tsup.config.ts') continue;
    files.push(join(root, name));
  }
  return files.sort();
}

/** 帧栈边界解析的帧种类（与 log-redaction-lint 同款手法 + regex 帧）。 */
type GuardFrame =
  | { kind: 'string'; quote: string }
  | { kind: 'template' }
  | { kind: 'interp'; depth: number }
  | { kind: 'regex'; inClass: boolean };

/** 出现在正则字面量之前时允许开启 regex 的关键字（`return /re/` 形态）。 */
const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void',
  'throw', 'case', 'do', 'else', 'yield', 'await',
]);

/**
 * 把源码剥成「只剩真实代码」：注释、字符串字面量、正则字面量内容全部去掉；
 * **模板字面量的 `${}` 插值内容保留**（那是真实代码，可能就读着配置键）。
 *
 * 正则字面量必须单独成帧：裸 `/` 既可能是除法也可能是正则，靠「上一个
 * 有效符号」启发式区分（`(` `=` `,` `return` 等之后是正则，其余是除法）。
 * 漏掉 regex 帧会让 `src/` 里 4 个文件的括号配对失衡，进而把声明体边界
 * 切错——已实测：无 regex 帧时 `src/adapter/lint.ts`、`src/dispatch/dispatch.ts`、
 * `src/features/approval-helpers.ts`、`src/features/display-mentions.ts` 失衡。
 */
function lexToCodeOnly(src: string): string {
  let out = '';
  let i = 0;
  const stack: GuardFrame[] = [];
  // 上一个有效符号（判定 `/` 是除法还是正则）
  let lastSig = '';
  let lastWord = '';
  const emit = (ch: string): void => {
    out += ch;
    if (/\s/.test(ch)) return;
    lastSig = ch;
    if (/[A-Za-z0-9_$]/.test(ch)) lastWord += ch;
    else lastWord = '';
  };
  const regexAllowed = (): boolean =>
    lastSig === '' ||
    REGEX_PRECEDING_KEYWORDS.has(lastWord) ||
    '(,=:[!&|?{};+-*%^~<>'.includes(lastSig);

  while (i < src.length) {
    const frame = stack[stack.length - 1];
    const ch = src[i];

    // interp 帧：插值内部是真实代码，继续按 code 处理
    if (frame?.kind === 'interp') {
      if (ch === '{') { frame.depth++; emit(ch); i++; continue; }
      if (ch === '}') {
        if (frame.depth === 0) { stack.pop(); i++; continue; }
        frame.depth--; emit(ch); i++; continue;
      }
    } else if (frame?.kind === 'string') {
      if (ch === '\\') { i += 2; continue; }
      if (ch === frame.quote) { stack.pop(); i++; continue; }
      i++; continue;
    } else if (frame?.kind === 'template') {
      if (ch === '\\') { i += 2; continue; }
      if (ch === '`') { stack.pop(); i++; continue; }
      if (ch === '$' && src[i + 1] === '{') { stack.push({ kind: 'interp', depth: 0 }); i += 2; continue; }
      i++; continue; // 模板的字面文本不算代码
    } else if (frame?.kind === 'regex') {
      if (ch === '\\') { i += 2; continue; }
      if (ch === '[') { frame.inClass = true; i++; continue; }
      if (ch === ']') { frame.inClass = false; i++; continue; }
      if (ch === '/' && !frame.inClass) {
        stack.pop(); i++;
        while (i < src.length && /[a-z]/.test(src[i])) i++;
        continue;
      }
      if (ch === '\n') { stack.pop(); continue; } // 其实不是正则
      i++; continue;
    }

    // code 帧
    if (ch === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i++;
      out += ' ';
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end < 0 ? src.length : end + 2;
      out += ' ';
      continue;
    }
    if (ch === "'" || ch === '"') { stack.push({ kind: 'string', quote: ch }); i++; continue; }
    if (ch === '`') { stack.push({ kind: 'template' }); i++; continue; }
    if (ch === '/' && regexAllowed()) { stack.push({ kind: 'regex', inClass: false }); i++; continue; }
    emit(ch);
    i++;
  }
  return out;
}

/** 配对大括号：返回与 `open` 处 `{` 对应的 `}` 下标；未闭合返回 -1。 */
function matchBrace(src: string, open: number): number {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * 剥掉 `interface` / `type X = {…}` 的**声明体**——类型声明不是「读取」。
 * 已在 lexToCodeOnly 之后调用（字符串/注释/正则已消失），括号配对可靠。
 */
function stripDeclarationBodies(code: string): string {
  let out = code;
  const cut = (re: RegExp): boolean => {
    const m = re.exec(out);
    if (!m) return false;
    const open = out.indexOf('{', m.index);
    const end = matchBrace(out, open);
    if (end < 0) return false;
    out = out.slice(0, m.index) + ' '.repeat(end - m.index + 1) + out.slice(end + 1);
    return true;
  };
  // interface Foo { … } / interface Foo extends Bar { … }
  while (cut(/(?<![\w$.])(?:export\s+)?(?:declare\s+)?interface\s+[A-Za-z_$][\w$]*(?:<[^>]*>)?(?:\s+extends\s+[^{]+)?\s*\{/)) {
    /* 反复剥到没有为止 */
  }
  // type Foo = { … }
  while (cut(/(?<![\w$.])(?:export\s+)?type\s+[A-Za-z_$][\w$]*(?:<[^>]*>)?\s*=\s*\{/)) {
    /* 同上 */
  }
  return out;
}

/** 递归收集 manifest schema 声明的全部键（含嵌套块与映射值型）。 */
function collectManifestSchemaKeys(
  node: unknown,
  path: string,
  into: Map<string, string[]>,
): void {
  if (!node || typeof node !== 'object') return;
  const rec = node as Record<string, unknown>;
  const props = rec.properties;
  if (props && typeof props === 'object') {
    for (const [key, value] of Object.entries(props as Record<string, unknown>)) {
      const paths = into.get(key) ?? [];
      paths.push(`${path}.${key}`);
      into.set(key, paths);
      collectManifestSchemaKeys(value, `${path}.${key}`, into);
    }
  }
  // 映射值型（accounts.<id> / groups.<id>）
  const addl = rec.additionalProperties;
  if (addl && typeof addl === 'object') {
    collectManifestSchemaKeys(addl, `${path}.<id>`, into);
  }
}

/** 正则元字符转义（键名一般是 camelCase，但别赌）。 */
function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 配置键豁免白名单：**显式**列出 manifest 声明了、但插件 `src/` 内确实
 * 没有实现引用的键。每条都必须写明「谁消费它」的证据路径。
 *
 * 严禁「扫不到就跳过」的隐式逻辑——新增豁免必须同时改下面那条
 * 「豁免集合恰好是 defaultAccount + mediaMaxMb」的断言，让放宽显式可见。
 */
const CONFIG_KEY_EXEMPTIONS: Record<string, string> = {
  defaultAccount:
    '框架侧消费，插件不读。证据：openclaw 钉版 2026.11.12 的 ' +
    'node_modules/openclaw/dist/account-helpers-*.mjs 内 resolveConfiguredDefaultAccountId() ' +
    '读 channels?.[e]?.defaultAccount；同 dist/spawn-plan-*.mjs 的 ' +
    'resolveSpawnChannelAccountId() 读 cfg.channels?.[t]?.defaultAccount；' +
    '且框架 dist/plugin-sdk/bundled-channel-config-schema.js 里 WhatsApp / GoogleChat ' +
    '等内置通道的 config schema 同样声明该键' +
    '（属框架统一的通道账号约定，非插件自有配置；同目录 ' +
    'dist/bundled-channel-config-metadata.generated-*.mjs 亦可交叉核对）。' +
    '插件侧走 resolveDefaultQQBotAccountId()。',
  mediaMaxMb:
    '框架侧消费，插件不读。证据：node_modules/openclaw/dist/media-runtime-*.mjs 按 ' +
    'accounts[acct].mediaMaxMb ?? channels[id].mediaMaxMb 兜底读取（媒体大小上限）；' +
    '框架内置通道 schema（dist/plugin-sdk/bundled-channel-config-schema.js 的 ' +
    'WhatsAppConfigSchema）同样声明该键。插件侧只在 src/setup/finalize.ts 的 ' +
    'defaults 字面量写下默认值交给框架读——形态同「defaults 字面量只写不读」，' +
    '解构判据收窄后该形态不再计入证据，故需显式豁免。',
};

/**
 * 键的「有实现」判据：出现在**成员访问**（`cfg.key`）或**解构**（`{ key }` /
 * `const { key } = cfg`）位置。
 *
 * 只认标识符出现会太松（`name` / `max` / `path` 这类通用词在无关代码里
 * 满地都是）；**不认 `{ key: value }` 这种纯写入**——写进 defaults 字面量
 * 交给框架读的键（如 `mediaMaxMb`）走 CONFIG_KEY_EXEMPTIONS 显式豁免，
 * 而不是靠写入位置侥幸过关（那正是守卫头注释已知限制②「只写不读」的
 * 来源）。两者取并集，既排除「只在注释/字符串/类型声明里出现」，又排除
 * 「只写不读」。
 */
function hasImplementationEvidence(code: string, key: string): boolean {
  const k = escapeRe(key);
  if (new RegExp(`\\.${k}\\b`).test(code)) return true;
  // 只认解构/简写位置（`{ key }`、`{ key, … }`、`{ …, key }`），不认 `{ key: value }` 写入
  if (new RegExp(`[{,]\\s*${k}\\s*[,}]`).test(code)) return true;
  return false;
}

// ── manifest 加载 ───────────────────────────────────────────────────

type Manifest = {
  id: string;
  channels?: string[];
  channelConfigs?: Record<string, {
    schema?: {
      type?: string;
      additionalProperties?: boolean;
      properties?: Record<string, unknown>;
    };
    uiHints?: Record<string, unknown>;
    label?: string;
    description?: string;
  }>;
};

const manifestRaw = JSON.parse(
  readFileSync(join(process.cwd(), 'openclaw.plugin.json'), 'utf8'),
) as Manifest;

const qqbotChannel = manifestRaw.channelConfigs?.qqbot;
const qqbotSchema = qqbotChannel?.schema;
const topProps = (qqbotSchema?.properties ?? {}) as Record<string, unknown>;
const accountsProp = topProps.accounts as
  | { additionalProperties?: { properties?: Record<string, unknown> } }
  | undefined;
const accountProps = accountsProp?.additionalProperties?.properties ?? {};

async function main() {
  const fw = await loadFrameworkModules();

  // ── manifest 可被框架解析 ─────────────────────────────────────────

  await test('manifest 能被框架的 loadPluginManifest 正常解析', () => {
    const res = fw.manifest.r(process.cwd()) as { ok: boolean; manifest?: Manifest; error?: unknown };
    assert.ok(res.ok, `manifest 解析失败：${JSON.stringify(res.error ?? {}, null, 2)}`);
    assert.strictEqual(res.manifest?.id, 'qqbot');
    assert.ok(res.manifest?.channels?.includes('qqbot'), '应声明 qqbot 通道');
  });

  await test('channelConfigs.qqbot 存在 schema 与 uiHints', () => {
    assert.ok(qqbotChannel, 'manifest 应有 channelConfigs.qqbot');
    assert.ok(qqbotSchema, 'manifest 应有 channelConfigs.qqbot.schema');
    assert.ok(qqbotChannel?.uiHints, 'manifest 应有 channelConfigs.qqbot.uiHints');
    assert.ok(
      Object.keys(qqbotChannel?.uiHints ?? {}).length > 0,
      'uiHints 不应为空（否则 Control UI 无 help 文本）',
    );
  });

  // ── preferOver 守卫（channel owner 归属声明） ──────────────────────
  //
  // 背景：本仓库 fork 自上游时，manifest 带 `preferOver: ["qqbot"]`——
  // 那个年代上游**内建**插件的 id 叫 `qqbot`，该声明用于压过内建版。
  // 上游内建版已不存在后，这条声明变成**自引用**：框架在
  // `plugin-auto-enable.prefer-over.ts` 里显式跳过 `other.pluginId ===
  // entry.pluginId` 的候选 ⇒ 自引用是纯空操作，却长得像「我们声明了优先」。
  //
  // 现行约定：腾讯官方插件 `@tencent-connect/openclaw-qqbot` 的 plugin id 是
  // `openclaw-qqbot`（channel id 同为 `qqbot`），是唯一真正提供同一 channel
  // 的竞争者 ⇒ preferOver 指向它。
  //
  // 边界（openclaw 官方文档 docs/plugins/manifest/surfaces.md
  // §「Replacing another channel plugin」）：preferOver **仅**在自动启用裁决
  // 里生效，**不改用户配置键**；用户显式启用两个插件时框架保留用户选择并
  // 报 duplicate channel 诊断，不静默替用户裁决。

  /** 读 manifest 的 channelConfigs.qqbot.preferOver（原始字符串数组） */
  function readPreferOver(): string[] {
    const manifest = JSON.parse(
      readFileSync(join(process.cwd(), 'openclaw.plugin.json'), 'utf-8'),
    ) as { channelConfigs?: { qqbot?: { preferOver?: unknown } } };
    const raw = manifest.channelConfigs?.qqbot?.preferOver;
    if (raw === undefined) return [];
    assert.ok(Array.isArray(raw), 'preferOver 必须是数组');
    return (raw as unknown[]).map((v) => {
      assert.strictEqual(typeof v, 'string', 'preferOver 的每一项都必须是字符串');
      return v as string;
    });
  }

  await test('preferOver 不含自引用（自引用是空操作，fork 遗留坑）', () => {
    const manifest = JSON.parse(
      readFileSync(join(process.cwd(), 'openclaw.plugin.json'), 'utf-8'),
    ) as { id?: string };
    const preferOver = readPreferOver();
    assert.ok(
      !preferOver.includes(manifest.id ?? ''),
      `preferOver 不得包含本插件自己的 id（${manifest.id}）——框架显式跳过自引用候选，` +
        '该声明是空操作；同时它暗示「我们压过了某个竞争者」，与事实不符',
    );
  });

  await test('preferOver 只指向真实提供同一 channel 的竞争者', () => {
    const preferOver = readPreferOver();
    for (const target of preferOver) {
      assert.ok(
        target !== 'qqbot',
        'preferOver 的目标是 plugin id（不是 channel id）——`qqbot` 是本插件自己的 id',
      );
    }
    // 唯一真实竞争者：腾讯官方插件的 plugin id。
    assert.ok(
      preferOver.includes('openclaw-qqbot'),
      'preferOver 应指向腾讯官方插件的 plugin id `openclaw-qqbot`（其 channel id 同为 qqbot）',
    );
  });

  await test('preferOver 与 docs/agents 记载一致', () => {
    const preferOver = readPreferOver();
    const docPath = join(process.cwd(), 'docs', 'agents', 'config-and-credentials.md');
    let doc: string;
    try {
      doc = readFileSync(docPath, 'utf-8');
    } catch {
      return; // 叙事层文件缺失时不阻塞（结论层已由上面两条守卫锁住）
    }
    if (!doc.includes('preferOver')) return; // 未记载 ⇒ 无一致性约束
    for (const target of preferOver) {
      assert.ok(
        doc.includes(target),
        `docs/agents/config-and-credentials.md 记载了 preferOver，但未提到当前目标 \`${target}\`——文档与 manifest 漂移`,
      );
    }
  });

  // ── 字段覆盖完整性 ────────────────────────────────────────────────

  await test('schema 顶层覆盖 QQBotAccountConfig 的全部键', () => {
    const truth = readAccountConfigKeys();
    const missing = truth.filter((k) => !(k in topProps));
    assert.strictEqual(
      missing.length,
      0,
      `schema 顶层缺少配置键：${missing.join(', ')}。` +
        `additionalProperties=false 下用户写了这些键会被拒。`,
    );
  });

  await test('schema 的 accounts 段覆盖 QQBotAccountConfig 的全部键', () => {
    const truth = readAccountConfigKeys();
    const missing = truth.filter((k) => !(k in accountProps));
    assert.strictEqual(
      missing.length,
      0,
      `schema 的 accounts 段缺少配置键：${missing.join(', ')}。` +
        `additionalProperties=false 下用户写了这些键会被拒。`,
    );
  });

  // ── 嵌套字段名正确性 ──────────────────────────────────────────────
  //
  // 顶层只查「键在不在」是不够的：`deliverDebounce` 的**子字段**写错名字
  // （曾把 windowMs 写成 debounceMs）时，顶层差集检查照样通过，但用户在
  // Control UI 里配 `windowMs` 会被 additionalProperties=false 拒掉。
  // 故对每个嵌套配置块，用其 TS 接口的键清单逐项核对。

  await test('嵌套配置块的子字段与 TS 接口一致', () => {
    const checks: Array<[string, string]> = [
      ['deliverDebounce', 'DeliverDebounceConfig'],
      ['progressCard', 'ProgressCardConfig'],
      ['typing', 'TypingIndicatorConfig'],
      ['inboundDebounce', 'InboundDebounceConfig'],
      ['groupCoalesce', 'GroupCoalesceConfig'],
      ['capabilities', 'QQBotCapabilities'],
    ];
    for (const [key, iface] of checks) {
      const truth = readInterfaceKeys(iface);
      const schema = (topProps[key] as { properties?: Record<string, unknown> } | undefined)
        ?.properties ?? {};
      const missing = truth.filter((k) => !(k in schema));
      const extra = Object.keys(schema).filter((k) => !truth.includes(k));
      assert.strictEqual(
        missing.length,
        0,
        `schema.${key} 缺少子字段：${missing.join(', ')}（${iface}）。` +
          `additionalProperties=false 下用户配了会被拒。`,
      );
      assert.strictEqual(
        extra.length,
        0,
        `schema.${key} 有 ${iface} 里不存在的子字段：${extra.join(', ')}（配了会被静默忽略）。`,
      );
    }
  });

  await test('顶层与 accounts 段的嵌套 schema 逐字一致', () => {
    for (const key of [
      'groups',
      'rateLimit',
      'audioFormatPolicy',
      'groupCoalesce',
      'deliverDebounce',
      'typing',
      'inboundDebounce',
      'streaming',
      'progressCard',
      'capabilities',
    ]) {
      assert.deepStrictEqual(
        accountProps[key],
        topProps[key],
        `schema.${key} 在顶层与 accounts 段不一致——` +
          `两者读的是同一个 QQBotAccountConfig，不一致会出现「顶层能配、账号里配不了」的割裂。`,
      );
    }
  });

  // ── groups.<id> 子字段对照（GroupConfig）─────────────────────────
  //
  // 嵌套对照清单（上方 checks）救不了 groups：它的字段不在
  // schema.groups.properties 下，而在 schema.groups.additionalProperties.properties
  // （按群 openid 索引的映射值）。2026-10-21 审查发现该处漏了 #57 新增的
  // tools / roomEventRequireMessageTool，导致用户照插件 WARN 指引配置
  // groups.<id>.tools.allow 被校验器直接拒掉——本组用例把这条防线补上。

  /** 取 groups.<id> 的子字段 schema（顶层或 accounts 段） */
  const groupEntryProps = (source: Record<string, unknown>): Record<string, unknown> =>
    ((source.groups as { additionalProperties?: { properties?: Record<string, unknown> } } | undefined)
      ?.additionalProperties?.properties ?? {});

  await test('groups.<id> 子字段与 GroupConfig 接口一致（顶层）', () => {
    const truth = readInterfaceKeys('GroupConfig');
    const schema = groupEntryProps(topProps);
    const missing = truth.filter((k) => !(k in schema));
    assert.strictEqual(
      missing.length,
      0,
      `schema.groups.<id> 缺少子字段：${missing.join(', ')}。` +
        `additionalProperties=false 下用户配了会被拒（如 room_event 降级 WARN 指引的 tools.allow）。`,
    );
    const extra = Object.keys(schema).filter((k) => !truth.includes(k));
    assert.strictEqual(
      extra.length,
      0,
      `schema.groups.<id> 有 GroupConfig 里不存在的子字段：${extra.join(', ')}（配了会被静默忽略）。`,
    );
  });

  await test('groups.<id> 子字段与 GroupConfig 接口一致（accounts 段）', () => {
    const truth = readInterfaceKeys('GroupConfig');
    const schema = groupEntryProps(accountProps);
    const missing = truth.filter((k) => !(k in schema));
    assert.strictEqual(
      missing.length,
      0,
      `accounts.<id>.groups.<id> 缺少子字段：${missing.join(', ')}。`,
    );
  });

  await test('groups.<id>.coalesce 子字段与 GroupCoalesceConfig 接口一致', () => {
    // groups.<id>.coalesce 是**映射值型**嵌套块（按 openid 索引），
    // 上方 checks 只覆盖顶层 groupCoalesce，这里单独穿透一层取。
    // 2026-10-23 新增 strategy / maxBatchSize、2026-12（#153 PR-B）删除
    // maxHoldMs 时都靠这条防线：schema 与 TS 配置类型少一边 → 用户配置
    // 被拒收或死键漂移（additionalProperties=false 下少一个字段 = 用户
    // 配了被拒）。
    const truth = readInterfaceKeys('GroupCoalesceConfig');
    for (const [label, source] of [['顶层', topProps], ['accounts 段', accountProps]] as const) {
      const coalesceSchema = (groupEntryProps(source as Record<string, unknown>).coalesce as
        | { properties?: Record<string, unknown> }
        | undefined)?.properties ?? {};
      const missing = truth.filter((k) => !(k in coalesceSchema));
      assert.strictEqual(
        missing.length,
        0,
        `schema.groups.<id>.coalesce（${label}）缺少子字段：${missing.join(', ')}（GroupCoalesceConfig）。`,
      );
      const extra = Object.keys(coalesceSchema).filter((k) => !truth.includes(k));
      assert.strictEqual(
        extra.length,
        0,
        `schema.groups.<id>.coalesce（${label}）有 GroupCoalesceConfig 里不存在的子字段：${extra.join(', ')}（配了会被静默忽略）。`,
      );
    }
  });

  await test('groups.<id>.tools 子字段与 GroupToolPolicy 接口一致', () => {
    const truth = readInterfaceKeys('GroupToolPolicy');
    const toolsSchema = (groupEntryProps(topProps).tools as
      | { properties?: Record<string, unknown> }
      | undefined)?.properties ?? {};
    const missing = truth.filter((k) => !(k in toolsSchema));
    assert.strictEqual(
      missing.length,
      0,
      `groups.<id>.tools 缺少子字段：${missing.join(', ')}（GroupToolPolicy）。`,
    );
    const extra = Object.keys(toolsSchema).filter((k) => !truth.includes(k));
    assert.strictEqual(
      extra.length,
      0,
      `groups.<id>.tools 有 GroupToolPolicy 里不存在的子字段：${extra.join(', ')}。`,
    );
  });

  await test('schema 的 accounts 段不是 catchall（应逐字段列举以获得 UI 表单）', () => {
    const truth = readAccountConfigKeys();
    // accounts 段应覆盖大部分字段；若只列少数几个说明漏补
    const covered = truth.filter((k) => k in accountProps).length;
    assert.ok(
      covered >= truth.length - 2,
      `accounts 段只覆盖了 ${covered}/${truth.length} 个键，疑似漏补`,
    );
  });

  await test('schema 顶层保留框架约定的 accounts / defaultAccount 字段', () => {
    assert.ok('accounts' in topProps, '应声明 accounts（多账号）');
    assert.ok('defaultAccount' in topProps, '应声明 defaultAccount');
  });

  // ── 通用守卫：manifest 声明的每个键都必须在 src/ 内有实现引用 ─────────
  //
  // issue #141：`urlDirectUpload` 在 manifest 三处完整声明、UI 文案还承诺
  // 「失败自动回退为下载后 Base64 上传」，src/ 内却零实现 ⇒ 用户配了完全
  // 无效。本组用例防同类漂移复发。

  await test('manifest 声明的每个配置键在 src/ 内至少有一处实现引用（#141 通用守卫）', () => {
    // 键集合：递归全量（顶层 + accounts.<id> + groups.<id> + 各嵌套块）
    const declared = new Map<string, string[]>();
    collectManifestSchemaKeys(qqbotSchema, 'schema', declared);

    // 扫描面：src/** 实现文件 + 仓库根 *.ts
    const corpus = collectScanCorpus();
    assert.ok(
      corpus.length > 50,
      `扫描语料只有 ${corpus.length} 个文件，扫描面可能漏了目录`,
    );
    const code = corpus.map((f) => stripDeclarationBodies(lexToCodeOnly(readFileSync(f, 'utf8'))));

    const missing: string[] = [];
    for (const [key, paths] of declared) {
      if (key in CONFIG_KEY_EXEMPTIONS) continue;
      const found = code.some((c) => hasImplementationEvidence(c, key));
      if (!found) missing.push(`${key}（声明于 ${paths.join(' / ')}）`);
    }

    assert.strictEqual(
      missing.length,
      0,
      `manifest 声明了但 src/ 内没有任何实现引用的配置键：${missing.join('; ')}。\n` +
        `这正是 issue #141 的形态（urlDirectUpload：声明完整、实现为零、UI 文案假承诺）。\n` +
        `修法二选一：① 在 src/ 内真正实现它；② 从 manifest schema + src/types.ts 一并删除。\n` +
        `若确属框架侧消费 / 动态键访问，加进本文件的 CONFIG_KEY_EXEMPTIONS 并写明理由。`,
    );
  });

  await test('配置键豁免清单恰好是 defaultAccount + mediaMaxMb（新增豁免必须显式改这条断言）', () => {
    // 豁免是「显式、带理由」的白名单，不是「扫不到就跳过」的隐式逻辑。
    // 锁死集合大小，防止日后静默放宽。
    assert.deepStrictEqual(
      Object.keys(CONFIG_KEY_EXEMPTIONS).sort(),
      ['defaultAccount', 'mediaMaxMb'],
      `配置键豁免清单应恰好是 ['defaultAccount', 'mediaMaxMb']，实际是 ${JSON.stringify(Object.keys(CONFIG_KEY_EXEMPTIONS))}。` +
        `新增豁免必须同时更新本条断言（并在本文件里写明理由与证据路径）。`,
    );
    // 每条豁免都必须带非空理由
    for (const [key, reason] of Object.entries(CONFIG_KEY_EXEMPTIONS)) {
      assert.ok(
        reason.trim().length > 20,
        `豁免 ${key} 必须写明理由与证据路径（不得留空或只写一句话）`,
      );
    }
  });

  await test('豁免键 defaultAccount 在 src/ 内确实零代码引用（豁免仍然成立）', () => {
    // 反向断言：防止「插件哪天自己开始消费 defaultAccount 了、豁免却还留着」
    // ——那种情况下豁免应当被删掉（走正常的「有实现引用」路径），而不是继续挂豁免。
    // 扫的是剥掉注释/字符串/正则/类型声明体**之后**的代码文本：注释或类型
    // 声明里提到 defaultAccount 不算消费（否则 src/ 里一句注释就能把豁免
    // 误判成失效）。
    const corpus = collectScanCorpus();
    const code = corpus.map((f) => stripDeclarationBodies(lexToCodeOnly(readFileSync(f, 'utf8'))));
    const hits = corpus.filter((_, i) => new RegExp('\\bdefaultAccount\\b').test(code[i]));
    assert.deepStrictEqual(
      hits,
      [],
      `defaultAccount 在以下文件的代码（剥除注释/字符串/类型声明体后）里出现了：${hits.join(', ')}。` +
        `若属插件侧真实消费，豁免已不成立——应删掉豁免、改走实现引用路径；` +
        `若只是同名巧合标识符，请人工复核后在 CONFIG_KEY_EXEMPTIONS 的理由里说明。`,
    );
  });

  await test('manifest 声明的键集合覆盖群级配置（groups.<id>.* 不许逃逸）', () => {
    // 只查顶层会让群级键整体逃逸，而群配置正是漂移高发区。
    const declared = new Map<string, string[]>();
    collectManifestSchemaKeys(qqbotSchema, 'schema', declared);
    const groupKeys = Object.keys(
      (topProps.groups as { additionalProperties?: { properties?: Record<string, unknown> } } | undefined)
        ?.additionalProperties?.properties ?? {},
    );
    assert.ok(groupKeys.length > 0, 'groups.<id> 应有子字段');
    for (const key of groupKeys) {
      assert.ok(
        declared.has(key),
        `群级键 ${key} 未被递归枚举到——通用守卫会漏掉群配置（漂移高发区）`,
      );
    }
    // 群级块的嵌套对象（groups.<id>.coalesce）也要覆盖到
    for (const key of ['coalesce', 'tools']) {
      assert.ok(declared.has(key), `群级嵌套键 ${key} 未被递归枚举到`);
    }
  });

  // ── schema 本身合法 ───────────────────────────────────────────────

  await test('schema 通过框架的 JSON Schema 合法性校验', () => {
    fw.validator.n({ schema: qqbotSchema, value: {} });
  });

  await test('框架的通道配置校验路径能接受 setup 产出的配置', async () => {
    // 用框架**真实**的通道配置校验器（validatePluginSchemaValue，与 Control UI
    // 打开/保存配置、以及 config validate 走的是同一条路径）验证。
    //
    // 注意：不能用 validateJsonSchemaValue 代替——它只校验 schema 本身的
    // 形状，不做**实例值**校验（对 additionalProperties:false 完全不敏感），
    // 那样测出来的「通过」是假的。
    const validator = fw.validator;
    const { applyAccountDefaults } = await import('../src/setup/finalize.js');

    const withDefault = applyAccountDefaults({ channels: { qqbot: {} } } as never, 'default');
    const defaultCfg = (withDefault as any).channels.qqbot;
    const r1 = validator.r({
      origin: 'external',
      schema: qqbotSchema,
      cacheKey: 'channel:qqbot',
      value: defaultCfg,
      applyDefaults: true,
    });
    assert.ok(
      r1.ok,
      `setup 产出的默认账号配置被通道 schema 拒绝：${JSON.stringify(r1.errors ?? [], null, 2)}`,
    );

    const withNamed = applyAccountDefaults(
      { channels: { qqbot: {} } } as never,
      'second',
      'openid-abc',
    );
    const namedCfg = (withNamed as any).channels.qqbot;
    const r2 = validator.r({
      origin: 'external',
      schema: qqbotSchema,
      cacheKey: 'channel:qqbot',
      value: namedCfg,
      applyDefaults: true,
    });
    assert.ok(
      r2.ok,
      `setup 产出的命名账号配置被通道 schema 拒绝：${JSON.stringify(r2.errors ?? [], null, 2)}`,
    );
  });

  await test('通道 schema 确实会拒未知字段（否则以上断言是假的）', () => {
    // 反向断言：确认校验路径对 additionalProperties 敏感。
    // 若这条红了，说明框架换了校验路径，上面的「通过」不再有保证。
    const validator = fw.validator;
    const r = validator.r({
      origin: 'external',
      schema: qqbotSchema,
      cacheKey: 'channel:qqbot',
      value: { appId: '1', clientSecret: 's', totallyBogusField: 1 },
      applyDefaults: true,
    });
    assert.strictEqual(r.ok, false, '未知字段应被 additionalProperties:false 拒绝');
  });

  await test('典型配置能通过框架校验器', () => {
    fw.validator.n({
      schema: qqbotSchema,
      value: {
        appId: '123',
        clientSecret: 'sec',
        dmPolicy: 'pairing',
        allowFrom: ['openid1'],
        groups: { g1: { requireMention: true, toolPolicy: 'restricted' } },
        streaming: { mode: 'partial', sendMode: 'stream' },
      },
    });
  });

  // ── 字符串枚举的「值」逐项对照（2026-10-22 补）─────────────────────
  //
  // 上方的键名对照救不了枚举成员：给 TS 联合类型加一个值（stream-all）
  // 而 manifest enum 不跟，字段名检查照样全绿，但用户配新值会被
  // validatePluginSchemaValue 直接拒掉——v2.8.0 之前的实际事故。
  // 故：① TS 内联联合类型 ↔ schema enum 集合相等（双向）；
  //    ② 每个枚举成员经**真实校验器**验证可被接受。

  /**
   * 提取配置字段的字符串联合类型成员：内联联合（`sendMode?: 'a' | 'b'`）与
   * 具名别名（`sendMode?: StreamingSendMode` + `type StreamingSendMode = 'a' | 'b'`）
   * 都支持——字段日后重构成具名别名时守卫不得误报（别名声明可能在
   * types.ts 之外的 src 文件里，如 streaming-controller.ts）。
   */
  function readInlineUnion(field: string): string[] {
    const typesSrc = readFileSync(join(process.cwd(), 'src', 'types.ts'), 'utf8');
    const inlineRe = new RegExp(`${field}\\??:\\s*((?:'[^']+'\\s*\\|\\s*)+'[^']+')`);
    const aliasRe = new RegExp(`${field}\\??:\\s*([A-Za-z][A-Za-z0-9]*)`);

    const inline = typesSrc.match(inlineRe);
    if (inline) return [...inline[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);

    // 具名别名：到 src/**/*.ts 里找 `type <Name> = 'a' | 'b'` 声明
    const alias = typesSrc.match(aliasRe)?.[1];
    assert.ok(alias, `应能在 src/types.ts 找到 ${field} 的内联联合类型或具名别名`);
    const defRe = new RegExp(`type ${alias}\\s*=\\s*((?:'[^']+'\\s*\\|\\s*)+'[^']+')`);
    const srcFiles = readdirSync(join(process.cwd(), 'src'), { recursive: true })
      .filter((f) => typeof f === 'string' && f.endsWith('.ts'))
      .map((f) => join(process.cwd(), 'src', f as string));
    for (const file of [join(process.cwd(), 'src', 'types.ts'), ...srcFiles]) {
      const def = readFileSync(file, 'utf8').match(defRe);
      if (def) return [...def[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
    }
    assert.fail(`字段 ${field} 的具名别名 ${alias} 未在 src/**/*.ts 中找到字符串联合声明`);
  }

  await test('streaming.sendMode：TS 联合类型与两份 schema enum 逐值一致', () => {
    const tsUnion = readInlineUnion('sendMode');
    // 顶层与 accounts 段两份 enum 都对照（另有逐字一致用例兜底整体同步，
    // 值级对照两份都查可直接定位漂移发生在哪一份）
    const schemaEnumOf = (source: Record<string, unknown>) =>
      ((source.streaming as { properties?: { sendMode?: { enum?: string[] } } })
        ?.properties?.sendMode?.enum ?? []);
    for (const [where, source] of [['顶层', topProps], ['accounts 段', accountProps]] as const) {
      const schemaEnum = schemaEnumOf(source);
      const missingInSchema = tsUnion.filter((v) => !schemaEnum.includes(v));
      const extraInSchema = schemaEnum.filter((v) => !tsUnion.includes(v));
      assert.strictEqual(
        missingInSchema.length,
        0,
        `${where} schema.streaming.sendMode.enum 缺少 TS 联合类型的值：${missingInSchema.join(', ')}——` +
          `additionalProperties/enum 校验下用户配了会被直接拒（v2.8.0 前的 stream-all 事故）`,
      );
      assert.strictEqual(
        extraInSchema.length,
        0,
        `${where} schema.streaming.sendMode.enum 有 TS 联合类型之外的值：${extraInSchema.join(', ')}——配了会被运行时静默当 'stream' 处理`,
      );
    }
  });

  await test('streaming.sendMode：每个枚举成员都能通过真实校验器', () => {
    const validator = fw.validator;
    // 遍历提取出的 TS 联合类型而非硬编码清单——新增成员自动纳入验证
    for (const member of readInlineUnion('sendMode')) {
      const r = validator.r({
        origin: 'test',
        schema: qqbotSchema,
        cacheKey: `qqbot-streaming-${member}`,
        value: { appId: '123', clientSecret: 'sec', streaming: { mode: 'partial', sendMode: member } },
        applyDefaults: true,
      });
      assert.strictEqual(
        r.ok,
        true,
        `sendMode='${member}' 应能通过真实校验器（errors=${JSON.stringify(r.errors)}）`,
      );
    }
  });

  await test('capabilities.inlineButtons：TS 联合类型与两份 schema enum 逐值一致', () => {
    const tsUnion = readInlineUnion('inlineButtons');
    const schemaEnumOf = (source: Record<string, unknown>) =>
      ((source.capabilities as { properties?: { inlineButtons?: { enum?: string[] } } })
        ?.properties?.inlineButtons?.enum ?? []);
    for (const [where, source] of [['顶层', topProps], ['accounts 段', accountProps]] as const) {
      const schemaEnum = schemaEnumOf(source);
      const missingInSchema = tsUnion.filter((v) => !schemaEnum.includes(v));
      const extraInSchema = schemaEnum.filter((v) => !tsUnion.includes(v));
      assert.strictEqual(
        missingInSchema.length,
        0,
        `${where} schema.capabilities.inlineButtons.enum 缺少 TS 联合类型的值：${missingInSchema.join(', ')}——` +
          `用户配了会被直接拒`,
      );
      assert.strictEqual(
        extraInSchema.length,
        0,
        `${where} schema.capabilities.inlineButtons.enum 有 TS 联合类型之外的值：${extraInSchema.join(', ')}——` +
          `配了会被运行时静默按默认值处理`,
      );
    }
  });

  await test('capabilities.inlineButtons：每个枚举成员都能通过真实校验器', () => {
    const validator = fw.validator;
    for (const member of readInlineUnion('inlineButtons')) {
      const r = validator.r({
        origin: 'test',
        schema: qqbotSchema,
        cacheKey: `qqbot-capabilities-${member}`,
        value: {
          appId: '123',
          clientSecret: 'sec',
          capabilities: { inlineButtons: member },
        },
        applyDefaults: true,
      });
      assert.strictEqual(
        r.ok,
        true,
        `inlineButtons='${member}' 应能通过真实校验器（errors=${JSON.stringify(r.errors)}）`,
      );
    }
  });

  await test('room_event 群的 tools / roomEventRequireMessageTool 配置能通过真实校验器', () => {
    // 2026-10-21 审查缺陷的回归锚点：这两个键是 room_event 的核心配置面
    // （降级 WARN 的第一条修法就是 groups.<id>.tools.allow），曾因 schema
    // 漏声明被 validatePluginSchemaValue 直接拒掉。必须用真实校验器
    // （r 实例校验）而非 validateJsonSchemaValue（n 只查 schema 形状）。
    const validator = fw.validator;
    const r = validator.r({
      origin: 'external',
      schema: qqbotSchema,
      cacheKey: 'channel:qqbot',
      value: {
        appId: '102030405',
        clientSecret: 'x'.repeat(32),
        groups: {
          ABC123: {
            unmentionedInbound: 'room_event',
            roomEventRequireMessageTool: false,
            tools: { allow: ['message', 'web_search'], alsoAllow: ['tts'], deny: ['exec'] },
          },
          '*': { unmentionedInbound: 'user_request' },
        },
      },
      applyDefaults: true,
    });
    assert.ok(
      r.ok,
      `room_event 群的工具白名单配置被通道 schema 拒绝：${JSON.stringify(r.errors ?? [], null, 2)}`,
    );

    // 反向：groups 条目内的未知键仍应被拒（确认本组断言对 additionalProperties 敏感）
    const r2 = validator.r({
      origin: 'external',
      schema: qqbotSchema,
      cacheKey: 'channel:qqbot',
      value: {
        appId: '102030405',
        clientSecret: 'x'.repeat(32),
        groups: { ABC123: { bogusGroupField: 1 } },
      },
      applyDefaults: true,
    });
    assert.strictEqual(r2.ok, false, 'groups.<id> 的未知字段应被 additionalProperties:false 拒绝');
  });

  await test('progressCard.reserveQuota 已删除：配置残留会被真实校验器拒收', () => {
    // 反应式配额（2026-11-03）删除了 reserveQuota（保槽语义随本地次数门
    // 一起失效）。反向断言：老配置残留该键时 validatePluginSchemaValue
    // 必须拒收——证明配置键在 TS 与 schema 两侧都真删了，而不是「留着
    // 被静默忽略」的死配置面。
    const validator = fw.validator;
    const r = validator.r({
      origin: 'external',
      schema: qqbotSchema,
      cacheKey: 'channel:qqbot',
      value: {
        appId: '102030405',
        clientSecret: 'x'.repeat(32),
        progressCard: { reserveQuota: 1 },
      },
      applyDefaults: true,
    });
    assert.strictEqual(
      r.ok,
      false,
      'progressCard.reserveQuota 应已从 schema 删除（残留配置被拒收是升级可见的 Breaking 信号，CHANGELOG 已注明）',
    );
  });

  await test('urlDirectUpload 已删除（顶层残留会被真实校验器拒收，#141）', () => {
    // #141：urlDirectUpload 曾被完整声明（TS 类型 + manifest 顶层/accounts.<id>/
    // uiHints 三处，UI 文案还承诺自动回退）但 src/ 内零实现，本分支连同声明面
    // 一并删除。反向断言：升级后老配置若残留该键，必须被真实校验器拒收
    // （validatePluginSchemaValue，与 config validate / Control UI 同源）——
    // 否则它会变成「留着被静默忽略」的死配置面。
    const validator = fw.validator;
    const r = validator.r({
      origin: 'external',
      schema: qqbotSchema,
      cacheKey: 'channel:qqbot',
      value: {
        appId: '102030405',
        clientSecret: 'x'.repeat(32),
        urlDirectUpload: true,
      },
      applyDefaults: true,
    });
    assert.strictEqual(
      r.ok,
      false,
      'channels.qqbot.urlDirectUpload 应已从 schema 删除：升级后残留该键会导致配置被拒收' +
        '（config validate 报 must not have additional properties，网关 loadConfig 抛 ' +
        'InvalidConfigError、无法启动）——升级可见的 Breaking 信号，CHANGELOG 已注明',
    );
  });

  await test('urlDirectUpload 已删除（accounts.<id> 残留会被真实校验器拒收，#141）', () => {
    // 同上，但落在多账号段里：accounts.<id> 的 schema 是独立一份，须单独
    // 证明残留键同样被拒收。
    const validator = fw.validator;
    const r = validator.r({
      origin: 'external',
      schema: qqbotSchema,
      cacheKey: 'channel:qqbot',
      value: {
        appId: '102030405',
        clientSecret: 'x'.repeat(32),
        accounts: {
          legacy: { appId: '209030406', clientSecret: 'y'.repeat(32), urlDirectUpload: true },
        },
      },
      applyDefaults: true,
    });
    assert.strictEqual(
      r.ok,
      false,
      'channels.qqbot.accounts.<id>.urlDirectUpload 应已从 schema 删除：升级后残留该键会导致配置被拒收' +
        '（网关 loadConfig 抛 InvalidConfigError、无法启动）——CHANGELOG 已注明',
    );
  });

  await test('多账号配置能通过框架校验器', () => {
    fw.validator.n({
      schema: qqbotSchema,
      value: {
        appId: '1',
        clientSecret: 's',
        accounts: {
          second: { appId: '2', clientSecret: 's2', dmPolicy: 'open' },
        },
        defaultAccount: 'default',
      },
    });
  });

  // ── uiHints 质量 ──────────────────────────────────────────────────

  await test('uiHints 覆盖关键配置项（不是只有根级一条）', () => {
    const hints = qqbotChannel?.uiHints ?? {};
    const keys = Object.keys(hints);
    assert.ok(keys.length >= 10, `uiHints 只有 ${keys.length} 条，偏少`);
    for (const expected of ['dmPolicy', 'groupPolicy', 'allowFrom', 'groups']) {
      assert.ok(
        keys.includes(expected),
        `uiHints 应包含 ${expected}（否则该字段在 UI 上无 help 文本）`,
      );
    }
  });

  await test('uiHints 每条都有 label 与 help', () => {
    for (const [key, hint] of Object.entries(qqbotChannel?.uiHints ?? {})) {
      const record = hint as { label?: unknown; help?: unknown };
      assert.ok(
        typeof record.label === 'string' && record.label.length > 0,
        `uiHints.${key} 缺 label`,
      );
      assert.ok(
        typeof record.help === 'string' && record.help.length > 0,
        `uiHints.${key} 缺 help`,
      );
    }
  });

  // ── 插件 id 一致性守卫（issue #120：6.0.0 曾因 index.ts 顶层导出漏改被 loader 拒载）──

  await test('插件 id 三处一致：manifest / package.json openclaw.id / index.ts 默认导出（#120 守卫）', async () => {
    const manifest = JSON.parse(
      readFileSync(join(process.cwd(), 'openclaw.plugin.json'), 'utf-8'),
    ) as { id?: string; channels?: string[] };
    const pkg = JSON.parse(
      readFileSync(join(process.cwd(), 'package.json'), 'utf-8'),
    ) as { openclaw?: { id?: string } };
    const pluginDefault = (await import('../index.ts')).default as { id?: string };
    assert.ok(manifest.id, 'manifest.id 必须存在');
    assert.ok(pkg.openclaw?.id, 'package.json openclaw.id 必须存在');
    assert.ok(pluginDefault.id, 'index.ts 默认导出的 plugin.id 必须存在');
    // loader 的拒载校验点：manifest id（config 侧）必须与导出 id 逐字相等
    assert.strictEqual(
      pluginDefault.id,
      manifest.id,
      'index.ts 导出 id 与 manifest id 不一致——loader 会以 "plugin id mismatch" 拒载（6.0.0 事故，issue #120）',
    );
    assert.strictEqual(pkg.openclaw.id, manifest.id, 'package.json openclaw.id 必须与 manifest id 一致');
    // custody 前提：插件 record id 与 channel id 对齐（core 按 record id 建 ingress owner）
    assert.ok(
      manifest.channels?.includes(manifest.id),
      `manifest id（${manifest.id}）必须与其 channels 声明一致（custody 前提，见 docs/agents/ingress-custody.md）`,
    );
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
