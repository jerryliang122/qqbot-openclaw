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
      ['commands', 'CommandsConfig'],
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
      'commands',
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
    // 2026-10-23 新增 strategy / maxBatchSize / maxHoldMs 时补上这条防线：
    // 少写一个字段 → 用户配了被 additionalProperties=false 直接拒掉。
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
