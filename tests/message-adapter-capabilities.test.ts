/**
 * 通道能力声明回归测试（message adapter + agent prompt）
 *
 * 背景：框架给模型开放哪些通道能力，取决于插件声明的
 * `messageToolCapabilities`（提示词侧）与 message adapter 的
 * `live.capabilities`（运行时侧）。声明与实现一旦错配，就会出现
 * 「模型以为能用、实际落地不了」的错配——本仓库此前就踩过：
 * `inlineButtons` 被无条件声明，但 QQ 侧没有通用按钮落地通路，
 * 模型的按钮块被框架降级成纯文本列表。
 *
 * 本测试锁定：
 * - `live.capabilities.nativeStreaming === true`（QQ 私聊原生流式）
 * - `draftPreview` 保持 false（QQ 无「草稿占位 + 原地改写」两阶段结构）
 * - `inlineButtons` 声明**必须**有对应的落地实现（renderPresentation +
 *   presentationCapabilities）——防止将来回退成「声明但不落地」
 * - `questionInputMode === 'buttons'`（openclaw 2026.11.5 起 core 按频道
 *   能力发放 `ask_user`；漏声明 ⇒ 工具目录里没有 ask_user ⇒ agent 静默
 *   退化为纯文本提问，issue #113），且该声明**必须**有原生按钮落地实现
 *
 * 运行方式：npx tsx tests/message-adapter-capabilities.test.ts
 */

import assert from 'node:assert';
import fs from 'node:fs';
import { qqbotMessageAdapter } from '../src/message-adapter.js';
import { qqbotChannelOutbound } from '../src/outbound-adapter.js';
import { qqbotAgentPromptAdapter } from '../src/agent-prompt-adapter.js';
import {
  readQQQuestionContext,
  renderQQBotKeyboard,
} from '../src/outbound/presentation-buttons.js';
import { buildQuestionOptionKeyboard } from '../src/features/question-card.js';
import {
  resolveQQBotInlineButtonsScope,
  isQQBotInlineButtonsEnabledForTarget,
  DEFAULT_QQBOT_INLINE_BUTTONS_SCOPE,
} from '../src/config.js';
import type { MessagePresentation } from 'openclaw/plugin-sdk/interactive-runtime';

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

/** 框架的合法 live 能力键（与 openclaw 的 channelMessageLiveCapabilities 一致） */
const VALID_LIVE_CAPABILITIES = [
  'draftPreview',
  'previewFinalization',
  'progressUpdates',
  'nativeStreaming',
  'quietFinalization',
] as const;

async function main() {
  // ── live.capabilities ─────────────────────────────────────────────

  await test('live.capabilities 声明 nativeStreaming（QQ 私聊原生流式）', () => {
    const caps = qqbotMessageAdapter.live.capabilities;
    assert.strictEqual(caps.nativeStreaming, true, 'nativeStreaming 应为 true');
  });

  await test('live.capabilities 的 draftPreview 保持 false（QQ 无草稿占位语义）', () => {
    const caps = qqbotMessageAdapter.live.capabilities;
    assert.strictEqual(
      caps.draftPreview,
      false,
      'draftPreview 是 Telegram 的 edit-preview 模型；QQ 流式是单消息前缀增长，不适用',
    );
  });

  await test('live.capabilities 保留 progressUpdates: true', () => {
    assert.strictEqual(qqbotMessageAdapter.live.capabilities.progressUpdates, true);
  });

  await test('live.capabilities 只使用框架白名单内的键', () => {
    const caps = qqbotMessageAdapter.live.capabilities as Record<string, unknown>;
    for (const key of Object.keys(caps)) {
      assert.ok(
        (VALID_LIVE_CAPABILITIES as readonly string[]).includes(key),
        `非法 live 能力键：${key}（框架白名单：${VALID_LIVE_CAPABILITIES.join(', ')}）`,
      );
    }
  });

  await test('live.finalizer.capabilities 保留 finalEdit: false（QQ 无编辑接口）', () => {
    assert.strictEqual(qqbotMessageAdapter.live.finalizer.capabilities.finalEdit, false);
  });

  // ── messageToolCapabilities ───────────────────────────────────────

  await test('messageToolCapabilities 声明 inlineButtons', () => {
    const caps = qqbotAgentPromptAdapter.messageToolCapabilities({
      cfg: undefined,
      accountId: null,
    });
    assert.ok(Array.isArray(caps), '应返回数组');
    assert.ok(caps.includes('inlineButtons'), '应包含 inlineButtons');
  });

  await test('messageToolCapabilities 只使用框架认可的两个值', () => {
    const caps = qqbotAgentPromptAdapter.messageToolCapabilities({
      cfg: undefined,
      accountId: null,
    }) as string[];
    for (const cap of caps) {
      assert.ok(
        cap === 'inlineButtons' || cap === 'markdownDetails',
        `非法 messageToolCapabilities 值：${cap}`,
      );
    }
  });

  // ── 声明与实现的一致性守卫 ─────────────────────────────────────────

  await test('声明 inlineButtons 则必须存在落地实现（renderPresentation + presentationCapabilities）', () => {
    const outbound = qqbotChannelOutbound as unknown as Record<string, unknown>;
    assert.ok(
      typeof outbound.renderPresentation === 'function',
      '声明了 inlineButtons 就必须有 renderPresentation 实现，否则模型按钮会被降级成纯文本',
    );
    assert.ok(
      outbound.presentationCapabilities &&
        typeof outbound.presentationCapabilities === 'object',
      '声明了 inlineButtons 就必须有 presentationCapabilities 声明',
    );
    const caps = outbound.presentationCapabilities as { buttons?: boolean; supported?: boolean };
    assert.strictEqual(caps.supported, true, 'presentationCapabilities.supported 应为 true');
    assert.strictEqual(caps.buttons, true, 'presentationCapabilities.buttons 应为 true');
  });

  await test('outbound 提供 sendPayload（按钮经 channelData 传递到发送层）', () => {
    const outbound = qqbotChannelOutbound as unknown as Record<string, unknown>;
    assert.ok(
      typeof outbound.sendPayload === 'function',
      '框架对含 channelData 的 payload 走 sendPayload 路径；缺它按钮到不了发送层',
    );
  });

  // ── questionInputMode（ask_user 工具目录闸门）──────────────────────
  //
  // ⚠️ openclaw 2026.11.5 起，core 按频道能力发放 `ask_user`：
  // `shouldIncludePrimarySessionToolForOpenClawTools` 读
  // `questionInputMode`，既不是 "native" 也不是 "buttons" 就把 ask_user
  // 从**工具目录**里剔除（缺省 "none"）。core 的解析来源是入站频道插件：
  //   getChannelPlugin(channel)?.agentPrompt?.questionInputMode ?? "none"
  //
  // 漏声明的后果是**静默降级**：插件不报错、编译不通过也不会提示，
  // 只是 ask_user 从目录消失 ⇒ agent 改用纯文本提问，QQ 用户看到的
  // 单题 / 多题卡片与按钮全部消失（issue #113，11.4 → 11.5 升级触发）。

  await test('questionInputMode 声明为 buttons（ask_user 进入工具目录的前提）', () => {
    assert.strictEqual(
      qqbotAgentPromptAdapter.questionInputMode,
      'buttons',
      'questionInputMode 必须是 "buttons"——删掉/写错会让 core 把 ask_user ' +
        '从工具目录剔除，agent 静默退化为纯文本提问（issue #113）',
    );
  });

  await test('questionInputMode 只使用 core 认可的字面量', () => {
    const mode = qqbotAgentPromptAdapter.questionInputMode as string;
    assert.ok(
      mode === 'buttons' || mode === 'native' || mode === 'none',
      `非法 questionInputMode 值：${mode}（core 字面量联合：buttons | native | none）`,
    );
    assert.notStrictEqual(
      mode,
      'none',
      '"none" 等同于未声明——core 会把 ask_user 从工具目录剔除',
    );
  });

  await test('声明 buttons 则必须存在原生按钮落地实现（question action → qqbot:q: 回调）', () => {
    // 框架 presentation 的 question action → QQ 回调型按钮的落地通路。
    // 声明 questionInputMode = "buttons" 是对「QQ 有原生 ask_user 控件」
    // 的承诺，这条通路消失时声明就成了空头支票。
    const context = readQQQuestionContext({
      askUser: { questionId: 'ask_1', optionValues: ['选项A', '选项B'] },
    });
    assert.ok(context, '应解析出 ask_user 上下文');

    const kb = renderQQBotKeyboard(
      {
        blocks: [
          {
            type: 'buttons',
            buttons: [
              {
                label: '选项B',
                action: { type: 'question', questionId: 'ask_1', optionValue: '选项B' },
              },
            ],
          },
        ],
      } as unknown as MessagePresentation,
      context,
    );
    assert.ok(kb, 'question action 应渲染出 QQ 原生键盘');
    const btn = kb.content.rows[0].buttons[0];
    assert.strictEqual(btn.action.type, 1, 'question action 应落地为 QQ 回调型按钮');
    assert.strictEqual(
      btn.action.data,
      'qqbot:q:ask_1:1',
      'question action 应生成 qqbot:q:<questionId>:<optionIndex> 回调',
    );
  });

  await test('ask_user 选项键盘渲染原语存在（question-card）', () => {
    assert.strictEqual(
      typeof buildQuestionOptionKeyboard,
      'function',
      '单题/多题共用的选项键盘渲染原语必须存在——它是 ask_user 卡片按钮的来源',
    );
  });

  // ── customInlineButtonHint + messageToolHints（配对红线，issue #123）───
  //
  // ⚠️ openclaw 2026.11.12 起，core 在拼 system prompt 的 `### message tool`
  // 段时有两条**通用**按钮指导：
  //   1. 通用 callback 示例 —— **QQ 当前无法承载 callback 型按钮**
  //      （插件侧还没接「按钮点击回流到会话」这条通道），每轮都在给模型
  //      注定无效的指导；
  //   2. 「Inline buttons OFF for qqbot; ask owner for ...」的能力配置提示。
  //
  // core 的判定是 `const omit = !customInlineButtonHint`——**只认这一个布尔**：
  // 置 true ⇒ 上面两条通用指导**一起被省略**，改由本频道的 `messageToolHints`
  // 提供。
  //
  // ⇒ **红线：这两个必须成对存在**。只置 customInlineButtonHint 而不实现
  // messageToolHints ⇒ 模型完全不知道这个频道的按钮怎么用（比现状更差）。

  await test('customInlineButtonHint 声明为 true（本频道自供按钮指导）', () => {
    assert.strictEqual(
      qqbotAgentPromptAdapter.customInlineButtonHint,
      true,
      'customInlineButtonHint 必须是 true——它让 core 省略对 QQ 无效的通用 callback 示例；' +
        '删掉只是退回现状（不会更差），但声明了却不补 messageToolHints 会更差',
    );
  });

  await test('配对红线：声明 customInlineButtonHint 就必须实现 messageToolHints', () => {
    assert.strictEqual(
      typeof qqbotAgentPromptAdapter.messageToolHints,
      'function',
      '声明 customInlineButtonHint 后 core 不再给通用按钮指导——' +
        '不实现 messageToolHints 的话模型完全不知道 QQ 的按钮怎么用',
    );
    const hints = qqbotAgentPromptAdapter.messageToolHints({
      cfg: undefined,
      accountId: null,
    });
    assert.ok(Array.isArray(hints), '应返回字符串数组');
    assert.ok(hints.length > 0, '按钮启用时必须给出按钮指导');
    for (const hint of hints) {
      assert.strictEqual(typeof hint, 'string');
      assert.ok(hint.trim().length > 0, '指导不能是空串');
    }
  });

  await test('messageToolHints 说明 QQ 四种常规 action 和私聊连接检查', () => {
    const hints = qqbotAgentPromptAdapter.messageToolHints({
      cfg: { channels: { qqbot: { appId: '123' } } } as never, accountId: 'default',
    });
    const joined = hints.join('\n');

    // ⚠️ 断言**可落地清单本身**，不是「某处出现过这个词」——只查子串的话，
    // 一条「url 的地址必须是 https」这样的**约束**也能让 url 的检查通过，
    // 而模型其实没被告知 url 可用（Sourcery 评审发现）。
    const listMatch = /能落地\s*4\s*种按钮 action：(.+?)[；。]/.exec(joined);
    assert.ok(listMatch, '指导里必须有一份显式的「可落地 action」清单');
    const listed = listMatch[1]
      .split('、')
      .map((segment) => /^\s*([a-z][a-z-]*)/.exec(segment)?.[1])
      .filter((name): name is string => Boolean(name));
    assert.strictEqual(listed.length, 4, `清单应恰好 4 项，实际 ${JSON.stringify(listed)}`);
    assert.deepStrictEqual(
      [...listed].sort(),
      ['approval', 'command', 'question', 'url'],
      '可落地清单必须恰好是 url / command / approval / question',
    );

    assert.ok(
      joined.includes('qqbot:status') && joined.includes('不可用'),
      '指导里必须写明 callback 限制',
    );
  });

  await test('仅私聊可用建议，普通按钮能力与私聊 callback 分开声明', () => {
    const hints = (inlineButtons: string, extra = {}) => {
      const cfg = { channels: { qqbot: { appId: '123', capabilities: { inlineButtons }, ...extra } } };
      const params = { cfg: cfg as never, accountId: 'default' };
      assert.deepEqual(qqbotAgentPromptAdapter.messageToolCapabilities(params), ['inlineButtons']);
      return qqbotAgentPromptAdapter.messageToolHints(params).join(' ');
    };
    for (const text of [hints('group'), hints('allowlist'), hints('all', { dmPolicy: 'disabled' }),
      hints('all', { markdownSupport: false })]) {
      assert.doesNotMatch(text, /qqbot:choice|qqbot:status|suggest_prompt/);
    }
    for (const text of [hints('dm'), hints('all'), hints('allowlist', { allowFrom: ['alice'] })]) {
      assert.match(text, /仅限私聊.*20 个字.*qqbot:choice/);
      assert.match(text, /群聊或目标类型不明时禁止使用 callback/);
    }
  });

  // ── 内联按钮作用域（capabilities.inlineButtons）────────────────────

  await test('按钮关闭时 messageToolHints 返回 []（上游明确要求）', () => {
    const cfg = {
      channels: { qqbot: { capabilities: { inlineButtons: 'off' } } },
    };
    const hints = qqbotAgentPromptAdapter.messageToolHints({ cfg: cfg as never, accountId: null });
    assert.deepStrictEqual(hints, [], '按钮关闭时不得给任何按钮指导');
  });

  await test('按钮关闭时 messageToolCapabilities 不再声明 inlineButtons', () => {
    const cfg = {
      channels: { qqbot: { capabilities: { inlineButtons: 'off' } } },
    };
    const caps = qqbotAgentPromptAdapter.messageToolCapabilities({
      cfg: cfg as never,
      accountId: null,
    });
    assert.deepStrictEqual(caps, [], '按钮关闭时不得向模型声明按钮能力');
  });

  await test('按钮启用时（默认）声明 inlineButtons 且给出指导', () => {
    const caps = qqbotAgentPromptAdapter.messageToolCapabilities({
      cfg: undefined,
      accountId: null,
    });
    assert.ok(caps.includes('inlineButtons'), '默认应声明 inlineButtons');
    const hints = qqbotAgentPromptAdapter.messageToolHints({ cfg: undefined, accountId: null });
    assert.ok(hints.length > 0);
  });

  await test('作用域级联：账号级覆盖通道级，通道级兜底，默认 all', () => {
    const base = {
      channels: {
        qqbot: {
          capabilities: { inlineButtons: 'group' },
          accounts: {
            second: { capabilities: { inlineButtons: 'off' } },
            third: {},
          },
        },
      },
    };
    assert.strictEqual(
      resolveQQBotInlineButtonsScope(base as never, 'default'),
      'group',
      'default 账号读通道顶层',
    );
    assert.strictEqual(
      resolveQQBotInlineButtonsScope(base as never, 'second'),
      'off',
      '账号级覆盖通道级',
    );
    assert.strictEqual(
      resolveQQBotInlineButtonsScope(base as never, 'third'),
      'group',
      '账号级未配时回落通道级（与 core resolveChannelCapabilities 同口径）',
    );
    assert.strictEqual(
      resolveQQBotInlineButtonsScope({ channels: { qqbot: {} } } as never, 'default'),
      DEFAULT_QQBOT_INLINE_BUTTONS_SCOPE,
      '都没配时走默认值',
    );
    assert.strictEqual(DEFAULT_QQBOT_INLINE_BUTTONS_SCOPE, 'all', '默认必须是 all（保持既有行为）');
  });

  await test('非法作用域值回落到默认值（不抛错）', () => {
    const cfg = { channels: { qqbot: { capabilities: { inlineButtons: 'garbage' } } } };
    assert.strictEqual(
      resolveQQBotInlineButtonsScope(cfg as never, 'default'),
      DEFAULT_QQBOT_INLINE_BUTTONS_SCOPE,
    );
  });

  await test('会话级作用域按投递目标判定', () => {
    const account = { config: { allowFrom: ['openid-1'], groupAllowFrom: ['group-1'] } };
    assert.strictEqual(isQQBotInlineButtonsEnabledForTarget('off', 'qqbot:c2c:x', account), false);
    assert.strictEqual(isQQBotInlineButtonsEnabledForTarget('all', 'qqbot:c2c:x', account), true);
    assert.strictEqual(isQQBotInlineButtonsEnabledForTarget('dm', 'qqbot:c2c:x', account), true);
    assert.strictEqual(isQQBotInlineButtonsEnabledForTarget('dm', 'qqbot:group:g', account), false);
    assert.strictEqual(isQQBotInlineButtonsEnabledForTarget('group', 'qqbot:group:g', account), true);
    assert.strictEqual(isQQBotInlineButtonsEnabledForTarget('group', 'qqbot:c2c:x', account), false);
    assert.strictEqual(
      isQQBotInlineButtonsEnabledForTarget('allowlist', 'qqbot:c2c:openid-1', account),
      true,
      '私聊白名单命中',
    );
    assert.strictEqual(
      isQQBotInlineButtonsEnabledForTarget('allowlist', 'qqbot:c2c:other', account),
      false,
      '私聊白名单未命中',
    );
    assert.strictEqual(
      isQQBotInlineButtonsEnabledForTarget('allowlist', 'qqbot:group:group-1', account),
      true,
      '群白名单命中',
    );
    assert.strictEqual(
      isQQBotInlineButtonsEnabledForTarget('allowlist', 'qqbot:group:group-2', account),
      false,
      '群白名单未命中',
    );
  });

  await test('allowlist 比较前归一化：大小写 + 前缀形态', () => {
    // QQ openid 原生大写，而出站目标可能派生自框架 session key（小写）；
    // 白名单条目也可能写成 `qqbot:group:<id>` ⇒ 比较前两侧都要归一，
    // 否则**已在白名单里的会话会凭空丢掉按钮**。
    const account = {
      config: {
        allowFrom: ['ABCDEF0123456789ABCDEF0123456789'],
        groupAllowFrom: ['qqbot:group:FAAB4EEF00000000FAAB4EEF00000000'],
      },
    };
    assert.strictEqual(
      isQQBotInlineButtonsEnabledForTarget(
        'allowlist',
        'qqbot:c2c:abcdef0123456789abcdef0123456789',
        account,
      ),
      true,
      'openid 大小写不同仍应命中白名单',
    );
    assert.strictEqual(
      isQQBotInlineButtonsEnabledForTarget(
        'allowlist',
        'qqbot:group:faab4eef00000000faab4eef00000000',
        account,
      ),
      true,
      '白名单条目带 qqbot:group: 前缀、目标为小写，仍应命中',
    );
    assert.strictEqual(
      isQQBotInlineButtonsEnabledForTarget(
        'allowlist',
        'qqbot:group:00000000000000000000000000000000',
        account,
      ),
      false,
      '归一化后仍不匹配 ⇒ 未命中',
    );
  });

  await test('无账号上下文时的作用域兜底（不猜账号）', () => {
    // 钩子入参可能不带 accountId（框架在 CLI / 早期装配路径上就会缺）。
    // 此时「猜一个账号」= 那个账号的开关可能被无声忽略 ⇒ 口径是
    // 「所有显式声明了 inlineButtons 的账号」：一致 ⇒ 用它；不一致 ⇒ 用通道级。
    const single = {
      channels: {
        qqbot: {
          capabilities: { inlineButtons: 'group' },
          accounts: { main: { capabilities: { inlineButtons: 'off' } } },
        },
      },
    };
    assert.strictEqual(
      resolveQQBotInlineButtonsScope(single as never, undefined),
      'off',
      '只有一个账号声明过 ⇒ 采用它的值（覆盖通道级）',
    );

    const conflicting = {
      channels: {
        qqbot: {
          capabilities: { inlineButtons: 'group' },
          accounts: {
            main: { capabilities: { inlineButtons: 'off' } },
            other: { capabilities: { inlineButtons: 'dm' } },
          },
        },
      },
    };
    assert.strictEqual(
      resolveQQBotInlineButtonsScope(conflicting as never, undefined),
      'group',
      '多个账号声明不一致 ⇒ 用通道级（没有账号上下文时唯一有定义的答案）',
    );

    const none = {
      channels: { qqbot: { capabilities: { inlineButtons: 'group' }, accounts: { main: {} } } },
    };
    assert.strictEqual(
      resolveQQBotInlineButtonsScope(none as never, null),
      'group',
      '没有账号声明 ⇒ 用通道级',
    );
  });

  await test('作用域解析不读盘（账号 id 缺省时也不碰凭据备份）', () => {
    // ⚠️ 凭据只在**账号启动时读一次**（根 AGENTS.md § Security）；作用域解析
    // 在每轮提示词装配 + 每次出站渲染都会走 ⇒ 必须无盘，否则同步读盘会阻塞
    // 事件循环（Sourcery 评审发现）。
    const fsAny = fs as unknown as Record<string, unknown>;
    const originalExistsSync = fsAny.existsSync;
    const originalReadFileSync = fsAny.readFileSync;
    let diskCalls = 0;
    fsAny.existsSync = (...args: unknown[]) => {
      diskCalls++;
      return (originalExistsSync as (...a: unknown[]) => boolean)(...args);
    };
    fsAny.readFileSync = (...args: unknown[]) => {
      diskCalls++;
      return (originalReadFileSync as (...a: unknown[]) => string)(...args);
    };
    try {
      resolveQQBotInlineButtonsScope(
        {
          channels: {
            qqbot: {
              // ⚠️ 必须带 appId：否则旧路径（resolveDefaultQQBotAccountId）
              // 在「无可运行账号」分支上根本不会碰盘，这条守卫就成了空跑。
              appId: '1234567890',
              accounts: { main: { capabilities: { inlineButtons: 'off' } } },
            },
          },
        } as never,
        undefined,
      );
    } finally {
      fsAny.existsSync = originalExistsSync;
      fsAny.readFileSync = originalReadFileSync;
    }
    assert.strictEqual(diskCalls, 0, '作用域解析不得读盘');
  });

  await test('提示词侧与出站渲染侧共用同一份作用域结论', () => {
    // 出站侧（resolvePresentationCapabilities / renderPresentation）与提示词侧
    // 都必须走 resolveQQBotInlineButtonsScope——两处各算各的必然出现
    // 「提示词说有按钮、实际发不出去」的错配。
    const cfg = { channels: { qqbot: { capabilities: { inlineButtons: 'off' } } } };
    const scope = resolveQQBotInlineButtonsScope(cfg as never, 'default');
    assert.strictEqual(scope, 'off');
    const caps = qqbotAgentPromptAdapter.messageToolCapabilities({
      cfg: cfg as never,
      accountId: null,
    });
    assert.deepStrictEqual(caps, [], '同一份结论 ⇒ 提示词侧同步关闭');

    const outbound = qqbotChannelOutbound as unknown as Record<string, unknown>;
    const resolveCaps = outbound.resolvePresentationCapabilities as
      | ((p: { cfg: unknown; accountId?: string | null }) => { buttons?: boolean })
      | undefined;
    assert.strictEqual(typeof resolveCaps, 'function', '出站侧应实现 resolvePresentationCapabilities');
    assert.strictEqual(
      resolveCaps!({ cfg, accountId: null }).buttons,
      false,
      '按钮关闭时出站侧也要声明 buttons=false（框架据此降级为纯文本）',
    );
  });

  await test('出站侧：会话级收窄时丢弃控件、保留正文', () => {
    const outbound = qqbotChannelOutbound as unknown as Record<string, unknown>;
    const renderPresentation = outbound.renderPresentation as (
      p: { payload: Record<string, unknown>; presentation: unknown; ctx: Record<string, unknown> },
    ) => Record<string, unknown>;

    const presentation = {
      blocks: [
        {
          type: 'buttons',
          buttons: [{ label: '是', action: { type: 'url', url: 'https://example.com' } }],
        },
      ],
    };
    const cfg = { channels: { qqbot: { capabilities: { inlineButtons: 'dm' } } } };
    const render = (to: string) =>
      renderPresentation({
        payload: { text: '正文', presentation },
        presentation,
        ctx: { cfg, to, accountId: 'default' },
      });

    // 群目标：作用域 'dm' 不允许 ⇒ 丢弃控件、保留正文
    const groupResult = render('qqbot:group:g1');
    assert.ok(!('presentation' in groupResult), '不允许的场景不应保留 presentation');
    assert.strictEqual(groupResult.text, '正文', '正文必须一字不丢');
    const groupKeyboard = (groupResult.channelData as { qqbot?: { keyboard?: unknown } } | undefined)
      ?.qqbot?.keyboard;
    assert.strictEqual(groupKeyboard, undefined, '不允许的场景不应生成 keyboard');

    // 私聊目标：作用域 'dm' 允许 ⇒ 正常渲染按钮
    const dmResult = render('qqbot:c2c:0123456789abcdef0123456789abcdef');
    const dmKeyboard = (dmResult.channelData as { qqbot?: { keyboard?: unknown } } | undefined)
      ?.qqbot?.keyboard;
    assert.ok(dmKeyboard, '允许的场景应生成 keyboard');
    assert.strictEqual(dmResult.text, '正文', '正文不受影响');
  });

  await test('出站侧：scope=off 时按钮一律不渲染（正文保留）', () => {
    const outbound = qqbotChannelOutbound as unknown as Record<string, unknown>;
    const renderPresentation = outbound.renderPresentation as (
      p: { payload: Record<string, unknown>; presentation: unknown; ctx: Record<string, unknown> },
    ) => Record<string, unknown>;
    const presentation = {
      blocks: [
        {
          type: 'buttons',
          buttons: [{ label: '是', action: { type: 'url', url: 'https://example.com' } }],
        },
      ],
    };
    const cfg = { channels: { qqbot: { capabilities: { inlineButtons: 'off' } } } };
    const result = renderPresentation({
      payload: { text: '正文', presentation },
      presentation,
      ctx: { cfg, to: 'qqbot:c2c:0123456789abcdef0123456789abcdef', accountId: 'default' },
    });
    assert.ok(!('presentation' in result), 'scope=off 不应保留 presentation');
    assert.strictEqual(result.text, '正文', '正文必须一字不丢');
    assert.strictEqual(
      (result.channelData as { qqbot?: { keyboard?: unknown } } | undefined)?.qqbot?.keyboard,
      undefined,
      'scope=off 不应生成 keyboard',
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
