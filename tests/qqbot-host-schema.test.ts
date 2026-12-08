/**
 * `channels.qqbot` 宿主侧 schema 约束守卫
 *
 * 背景（2026-12-08 真实网关实测发现）：
 * 框架把 `channels.<id>` 的配置 schema 交给
 * `prepareChannelConfigSchema` → `widenOfficialExternalChannelSecretSchema` 加工
 * （dist `validation-*.mjs`），对**官方外部插件目录**里登记的 channel 会追加
 * `channelHostConfig.schemaAllOf` 约束。`qqbot` 在该目录内（条目
 * `@tencent-connect/openclaw-qqbot`，plugin id `openclaw-qqbot`，channel id `qqbot`），
 * 故 `channels.qqbot` 的**最终生效 schema = 本插件 manifest schema ∧ 框架注入的 schemaAllOf**。
 *
 * 注入内容（钉版 2026.11.12 与 2026.12.4 一致）：
 * - `allowFrom` **必填** 且 `minItems: 1`
 * - `allowFrom` 条目**不得为 `"*"`**
 * - 条目须匹配 `^[^a-z]*$`（**全大写**）或等于 `openclaw:approval-disabled`
 * - `accounts.<id>` 段同规则；`accounts.default` 不得存在
 *
 * 实测（钉版 2026.11.12，真实 `openclaw config validate`）：
 * - `allowFrom: []`            ⇒ 拒收 `must not have fewer than 1 items`
 * - `allowFrom: ["*"]`         ⇒ 拒收 `must not be valid`
 * - `allowFrom: ["小写openid"]` ⇒ 拒收 `must match pattern "^[^a-z]*$"`
 * - `allowFrom: ["MOCKOPENID0001"]` ⇒ **通过**
 * - 省略 `allowFrom`            ⇒ 拒收 `must be array`
 *
 * ⇒ 本插件 manifest 的 `allowFrom` schema（**无** `minItems` / `pattern`）**不是**
 * 真实生效的约束面。此前 manifest 的 description / uiHints 文案写着
 * 「为空 ⇒ 不施加限制，等于开放」「含 * 即全放行」，与框架实际行为**不符**。
 *
 * 本测试锁定两件事：
 * 1. **注入面是真实存在的**（不靠文档断言，靠框架自己的函数跑出来）——
 *    框架升级若改了注入内容，守卫会红，提醒复核文案。
 * 2. **manifest 文案不再承诺框架禁止的形态**（不得再写「为空 ⇒ 开放」/「* 即全放行」）。
 *
 * 运行方式：npx tsx tests/qqbot-host-schema.test.ts
 */

import assert from 'node:assert';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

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

/**
 * 判据：返回值须是「schema 片段数组」——含 properties.allowFrom 且带 minItems/type。
 * 只看字符串包含会误命中无关形状。
 */
function looksLikeSchemaAllOf(out: unknown): boolean {
  if (!Array.isArray(out) || out.length === 0) return false;
  for (const item of out) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const props = rec.properties as Record<string, unknown> | undefined;
    const af = props?.allowFrom as Record<string, unknown> | undefined;
    if (af && (af.minItems !== undefined || af.type === 'array')) return true;
    const accounts = props?.accounts as Record<string, unknown> | undefined;
    const accProps = (accounts?.additionalProperties as Record<string, unknown> | undefined)
      ?.properties as Record<string, unknown> | undefined;
    const accAf = accProps?.allowFrom as Record<string, unknown> | undefined;
    if (accAf && (accAf.minItems !== undefined || accAf.type === 'array')) return true;
  }
  return false;
}

/**
 * 从框架 dist 里定位「宿主侧 channel schema 注入」的实现。
 *
 * 定位方式（确定性，不靠试调随机导出）：
 * 1. 读模块**源码文本**筛出同时含 `getOfficialExternalChannelHostSchemaAllOf`
 *    与 `schemaAllOf` 的候选模块（真身模块必然两者都有）；
 * 2. 从该模块的 `export{...}` 语句里解析出该函数被导出成哪个**别名**
 *    （dist 用 minified exports，函数名本身通常不保留）；
 * 3. import 该模块，按解析出的别名取函数并调用。
 *
 * 为什么不「遍历所有导出逐个试调」：dist 里有需要特殊参数的导出（stream reader
 * 之类），误调会抛**异步**异常并带崩测试进程；按源码特征定位 + 解析别名可精确命中。
 */
async function loadHostSchemaInjected(): Promise<(channelId: string) => unknown[]> {
  const distDir = join(process.cwd(), 'node_modules/openclaw/dist');
  const files = readdirSync(distDir).filter((f) => /\.mjs$/.test(f));

  const FN = 'getOfficialExternalChannelHostSchemaAllOf';
  const candidates = files.filter((f) => {
    try {
      const s = readFileSync(join(distDir, f), 'utf8');
      return s.includes(FN) && s.includes('schemaAllOf');
    } catch {
      return false;
    }
  });
  if (candidates.length === 0) {
    throw new Error(
      '未在框架 dist 中找到宿主侧 channel schema 注入的实现——' +
        '框架版本可能变了该机制（该注入决定 channels.qqbot 的真实约束面），需人工复核。',
    );
  }

  for (const f of candidates) {
    const source = readFileSync(join(distDir, f), 'utf8');
    // 解析 export{...} 里 `原名 as 别名` / `别名` 两种写法
    const exportStmt = source.match(/export\s*\{([^}]*)\}/);
    if (!exportStmt) continue;
    let alias: string | undefined;
    for (const part of exportStmt[1].split(',')) {
      const seg = part.trim();
      if (!seg) continue;
      const m = seg.match(/^(.+?)\s+as\s+([A-Za-z_$][\w$]*)$/);
      if (m && m[1].trim() === FN) {
        alias = m[2];
      } else if (seg === FN) {
        alias = FN;
      }
    }
    if (!alias) continue;

    let mod: Record<string, unknown>;
    try {
      mod = await import(pathToFileURL(join(distDir, f)).href);
    } catch {
      continue;
    }
    const fn = mod[alias];
    if (typeof fn !== 'function') continue;

    const call = (id: string): unknown[] => {
      const r = (fn as (x: string) => unknown).call(fn, id);
      if (!Array.isArray(r)) {
        throw new Error('宿主 schema 注入函数返回值不再是数组——框架可能改了机制，需人工复核');
      }
      return r;
    };
    // 确认命中的是真身：返回值须是含 allowFrom 约束的 schemaAllOf 数组
    if (!looksLikeSchemaAllOf(call('qqbot'))) continue;
    return call;
  }

  throw new Error(
    '未能在框架 dist 中定位「宿主侧 channel schema 注入」实现——' +
      '框架版本可能变了该机制（该注入决定 channels.qqbot 的真实约束面），需人工复核。',
  );
}

/** 把 schemaAllOf 里与 allowFrom 相关的约束摊平成可断言的形状 */
function collectAllowFromConstraints(schemaAllOf: unknown[]): {
  required: boolean;
  minItems: number | undefined;
  rejectsWildcard: boolean;
  requiresUppercase: boolean;
} {
  const text = JSON.stringify(schemaAllOf);
  const required = /"required"\s*:\s*\[\s*"allowFrom"\s*\]/.test(text);
  const minItemsMatch = text.match(/"allowFrom"\s*:\s*\{[^}]*?"minItems"\s*:\s*(\d+)/);
  const rejectsWildcard = /"not"\s*:\s*\{\s*"const"\s*:\s*"\*"/.test(text);
  const requiresUppercase = /\^\[\^a-z\]\*\$/.test(text);
  return {
    required,
    minItems: minItemsMatch ? Number(minItemsMatch[1]) : undefined,
    rejectsWildcard,
    requiresUppercase,
  };
}

async function main() {
  const injected = await loadHostSchemaInjected();
  const constraints = collectAllowFromConstraints(injected('qqbot'));

  // ── 注入面存在性 ──────────────────────────────────────────────────

  await test('框架确实对 qqbot 通道注入了宿主侧 allowFrom 约束', () => {
    assert.ok(
      constraints.required,
      '未发现 allowFrom 的 required 约束——框架若不再注入，真实约束面会变，需复核 manifest 文案',
    );
  });

  await test('宿主约束：allowFrom 至少 1 项 / 禁 "*" / 须全大写', () => {
    assert.strictEqual(
      constraints.minItems,
      1,
      `allowFrom 的 minItems 应为 1，实际 ${String(constraints.minItems)}——框架若改了需同步复核文案`,
    );
    assert.ok(constraints.rejectsWildcard, '宿主约束应拒绝 "*" 条目');
    assert.ok(constraints.requiresUppercase, '宿主约束应要求 openid 全大写（^[^a-z]*$）');
  });

  // ── manifest 文案不得承诺被禁形态 ─────────────────────────────────

  await test('manifest 文案不再承诺「空名单 ⇒ 开放」/「* 即全放行」', () => {
    const manifest = JSON.parse(
      readFileSync(join(process.cwd(), 'openclaw.plugin.json'), 'utf-8'),
    ) as {
      channelConfigs?: {
        qqbot?: {
          schema?: {
            properties?: {
              allowFrom?: { description?: string };
              dmPolicy?: { description?: string };
            };
            properties?: unknown;
          };
          uiHints?: { allowFrom?: { help?: string }; dmPolicy?: { help?: string } };
        };
      };
    };
    const ch = manifest.channelConfigs?.qqbot;
    const texts: string[] = [];
    const props = ch?.schema?.properties as
      | { allowFrom?: { description?: string }; dmPolicy?: { description?: string } }
      | undefined;
    if (props?.allowFrom?.description) texts.push(props.allowFrom.description);
    if (props?.dmPolicy?.description) texts.push(props.dmPolicy.description);
    if (ch?.uiHints?.allowFrom?.help) texts.push(ch.uiHints.allowFrom.help);
    if (ch?.uiHints?.dmPolicy?.help) texts.push(ch.uiHints.dmPolicy.help);

    assert.ok(texts.length > 0, '应能读到 manifest 的 allowFrom / dmPolicy 文案');

    // 禁止再出现「为空 ⇒ 不施加限制 / 等于开放」这类与宿主约束冲突的承诺
    const forbidden = [
      '为空 ⇒ 不施加限制',
      '为空时不施加限制',
      '为空时同样不施加限制',
      '默认为开放',
      '等于开放',
    ];
    for (const t of texts) {
      for (const bad of forbidden) {
        assert.ok(
          !t.includes(bad),
          `manifest 文案仍承诺「${bad}」，与框架宿主约束（allowFrom 必填非空）冲突：${t.slice(0, 80)}`,
        );
      }
    }
  });

  await test('manifest 文案已声明框架侧宿主约束', () => {
    const manifest = JSON.parse(
      readFileSync(join(process.cwd(), 'openclaw.plugin.json'), 'utf-8'),
    ) as {
      channelConfigs?: {
        qqbot?: {
          schema?: { properties?: { allowFrom?: { description?: string } } };
          uiHints?: { allowFrom?: { help?: string } };
        };
      };
    };
    const ch = manifest.channelConfigs?.qqbot;
    const props = ch?.schema?.properties as { allowFrom?: { description?: string } } | undefined;
    const afDesc = props?.allowFrom?.description ?? '';
    const afHelp = ch?.uiHints?.allowFrom?.help ?? '';

    // schema description 与 uiHints help **各自**都要带约束提示——
    // 两者是不同消费面（前者给 API/文档，后者给 Control UI 表单），
    // 任一处漏写都会让对应用户按已被框架禁止的形态配置。
    assert.ok(
      afDesc.includes('框架'),
      'manifest 的 allowFrom schema description 应提示「框架侧宿主约束」',
    );
    assert.ok(
      afHelp.includes('框架'),
      'manifest 的 allowFrom uiHints.help 应提示「框架侧宿主约束」（Control UI 表单是独立消费面）',
    );
    assert.ok(
      afDesc.includes('大写'),
      'manifest 的 allowFrom schema description 应说明 openid 须全大写',
    );
    assert.ok(
      afHelp.includes('大写'),
      'manifest 的 allowFrom uiHints.help 应说明 openid 须全大写',
    );
    // 必填 + 非空 + 禁 "*" 三条约束都要在文案里点明
    for (const [label, text] of [
      ['schema description', afDesc],
      ['uiHints.help', afHelp],
    ] as const) {
      assert.ok(
        text.includes('必填'),
        `manifest 的 allowFrom ${label} 应说明 allowFrom 为必填`,
      );
      assert.ok(
        text.includes('至少一项') || text.includes('至少 1 项'),
        `manifest 的 allowFrom ${label} 应说明 allowFrom 至少一项`,
      );
    }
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
