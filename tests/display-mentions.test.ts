/**
 * QQ 原生 @提及的**读取期展示投影**解析测试（issue #123）
 *
 * 背景：框架契约 `mentions.readDisplayMentions(text)`——通道提供纯函数，
 * core 在**读的时候**把原生用户引用区间替换成 `@显示名`。
 *
 * 本测试锁住契约的每一条硬约束：
 * - 区间**有序、互不重叠**、UTF-16 偏移正确（代理对算 2 个单位）
 * - 区间**覆盖整个** `<@!openid>` 形态（含尖括号）——不完整会残留半截尖括号
 * - `senderId` 是 QQ openid（频道 canonical id）
 * - `fallbackLabel` **必须是源文本里已有的字符串**（不能编造昵称）
 * - Markdown 代码区里的引用保持**字面**（不解析）
 * - 无效 openid（例如机器人自身的 `<@appid>`）不算「原生用户引用」
 *
 * 运行方式：npx tsx tests/display-mentions.test.ts
 */

import assert from 'node:assert';
import { readQQBotDisplayMentions } from '../src/features/display-mentions.js';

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

/** 32 位 hex openid（仓库统一口径，见 src/outbound/target.ts） */
const OPENID_A = '0123456789abcdef0123456789abcdef';
/** 另一个 32 位 hex openid */
const OPENID_B = 'fedcba9876543210fedcba9876543210';
/** UUID 形态的 openid */
const OPENID_UUID = '01234567-89ab-cdef-0123-456789abcdef';

async function main() {
  await test('<@openid> 形态：解析出 1 个提及', () => {
    const text = `你好 <@${OPENID_A}>`;
    const mentions = readQQBotDisplayMentions(text);
    assert.strictEqual(mentions.length, 1, '应解析出 1 个提及');
    assert.strictEqual(mentions[0].senderId, OPENID_A);
    assert.strictEqual(mentions[0].start, text.indexOf('<@'));
    assert.strictEqual(mentions[0].end, text.length, '区间应覆盖到 > 为止');
  });

  await test('<@!openid> 形态：解析出 1 个提及（与无 ! 形态同构）', () => {
    const text = `你好 <@!${OPENID_A}>`;
    const mentions = readQQBotDisplayMentions(text);
    assert.strictEqual(mentions.length, 1);
    assert.strictEqual(mentions[0].senderId, OPENID_A);
    assert.strictEqual(mentions[0].start, text.indexOf('<@!'));
    assert.strictEqual(mentions[0].end, text.length);
  });

  await test('UUID 形态的 openid 也认（仓库统一口径）', () => {
    const mentions = readQQBotDisplayMentions(`<@!${OPENID_UUID}>`);
    assert.strictEqual(mentions.length, 1);
    assert.strictEqual(mentions[0].senderId, OPENID_UUID);
  });

  await test('多 mention：区间有序且互不重叠', () => {
    const text = `<@!${OPENID_A}> 和 <@${OPENID_B}> 还有 <@!${OPENID_A}>`;
    const mentions = readQQBotDisplayMentions(text);
    assert.strictEqual(mentions.length, 3, '应解析出 3 个提及');
    for (let i = 0; i < mentions.length; i++) {
      assert.ok(mentions[i].start < mentions[i].end, '区间必须非空');
      if (i > 0) {
        assert.ok(
          mentions[i - 1].end <= mentions[i].start,
          `区间 ${i} 与前一个重叠：${mentions[i - 1].end} > ${mentions[i].start}`,
        );
      }
      assert.ok(
        mentions[i].start >= 0 && mentions[i].end <= text.length,
        '区间必须落在文本内',
      );
    }
    assert.deepStrictEqual(
      mentions.map((m) => m.senderId),
      [OPENID_A, OPENID_B, OPENID_A],
    );
  });

  await test('UTF-16 偏移正确（代理对按 2 个单位算）', () => {
    // '👋' 是 1 个码点 / 2 个 UTF-16 码元 ⇒ <@ 起始偏移是 3 而不是 2
    const text = `👋 <@${OPENID_A}>`;
    const mentions = readQQBotDisplayMentions(text);
    assert.strictEqual(mentions.length, 1);
    assert.strictEqual(mentions[0].start, 3, '偏移必须是 UTF-16 码元下标');
    assert.strictEqual(text.slice(mentions[0].start, mentions[0].end), `<@${OPENID_A}>`);
  });

  await test('区间覆盖整个原生形态（含尖括号）', () => {
    const text = `前缀 <@!${OPENID_A}> 后缀`;
    const [mention] = readQQBotDisplayMentions(text);
    assert.strictEqual(
      text.slice(mention.start, mention.end),
      `<@!${OPENID_A}>`,
      '区间必须覆盖整个 <@!openid>，否则 core 替换后会残留半截尖括号',
    );
  });

  await test('无效 openid 不算提及（机器人自身的 <@appid> 被排除）', () => {
    assert.strictEqual(readQQBotDisplayMentions('<@102089370>').length, 0);
    assert.strictEqual(readQQBotDisplayMentions('<@!not-an-openid>').length, 0);
    assert.strictEqual(readQQBotDisplayMentions('<@>').length, 0);
    assert.strictEqual(readQQBotDisplayMentions('<@123>').length, 0);
  });

  await test('fallbackLabel 必须是源文本里已有的字符串', () => {
    const text = `你好 <@!${OPENID_A}>`;
    const mentions = readQQBotDisplayMentions(text);
    // ⚠️ 先断言样例**确实解析出了提及**——否则下面的循环跑 0 次、断言空过
    // （Sourcery 评审发现）。
    assert.strictEqual(mentions.length, 1, '样例必须解析出 1 个提及，否则断言会空过');
    for (const mention of mentions) {
      assert.ok(mention.fallbackLabel, '应给出 fallbackLabel');
      assert.ok(
        text.includes(mention.fallbackLabel!),
        `fallbackLabel "${mention.fallbackLabel}" 必须逐字出现在源文本里`,
      );
      assert.strictEqual(mention.fallbackLabel, mention.senderId);
    }
  });

  await test('围栏代码块里的引用保持字面', () => {
    const text = [
      '正常：<@!0123456789abcdef0123456789abcdef>',
      '```',
      '代码里的 <@!fedcba9876543210fedcba9876543210>',
      '```',
    ].join('\n');
    const mentions = readQQBotDisplayMentions(text);
    assert.strictEqual(mentions.length, 1, '只应解析出代码块外的那一个');
    assert.strictEqual(mentions[0].senderId, OPENID_A);
  });

  await test('波浪号围栏代码块里的引用保持字面', () => {
    const text = ['~~~', '代码里的 <@!0123456789abcdef0123456789abcdef>', '~~~'].join('\n');
    assert.strictEqual(readQQBotDisplayMentions(text).length, 0);
  });

  await test('行内代码段里的引用保持字面', () => {
    const text = '看这个 `<@!0123456789abcdef0123456789abcdef>` 就行';
    assert.strictEqual(readQQBotDisplayMentions(text).length, 0);
  });

  await test('未闭合的围栏按「延续到文末」处理', () => {
    const text = '```\n<@!0123456789abcdef0123456789abcdef>';
    assert.strictEqual(readQQBotDisplayMentions(text).length, 0);
  });

  await test('孤立的反引号不吞掉后文（比 core 更保守，不误伤代码外的引用）', () => {
    // 单个反引号没有等长闭合 ⇒ 不是代码段 ⇒ 后面的提及仍应解析
    const text = '前面有个 ` 符号 <@!0123456789abcdef0123456789abcdef>';
    const mentions = readQQBotDisplayMentions(text);
    assert.strictEqual(mentions.length, 1, '孤立反引号不应把后半个消息吞成代码');
  });

  await test('围栏内的反引号不与围栏外的配对（不得跨围栏吞掉真实提及）', () => {
    // CommonMark：块结构先于行内解析——围栏里的反引号是**字面量**，不是分隔符。
    // 若把它纳入行内配对，围栏内的一个反引号会与围栏外等长的那个配成一段，
    // 把两者之间的正文（含真实提及）整段吞成代码 ⇒ 提及投影被漏掉。
    const text = [
      '~~~',
      '代码里的 ` 反引号',
      '~~~',
      `<@!${OPENID_A}> 中间的提及`,
      '尾巴上的 ` 反引号',
    ].join('\n');
    const mentions = readQQBotDisplayMentions(text);
    assert.strictEqual(mentions.length, 1, '跨围栏的配对不应把围栏外的提及吞掉');
    assert.strictEqual(mentions[0].senderId, OPENID_A);
  });

  await test('制表符缩进的 ``` 不是围栏（CommonMark：tab = 4 列 ⇒ 缩进代码块）', () => {
    // 把它当围栏 ⇒ 围栏之后到下一个 ``` 之间的正文被整段排除 ⇒ 真丢引用。
    const text = [
      '\t```js',
      `<@!${OPENID_A}> 在正文里`,
      '```',
    ].join('\n');
    const mentions = readQQBotDisplayMentions(text);
    assert.strictEqual(mentions.length, 1, '制表符缩进的标记不得把正文里的提及吞掉');
    assert.strictEqual(mentions[0].senderId, OPENID_A);
  });

  await test('被转义的反引号不是代码段分隔符', () => {
    // `\`` 是字面量；若把它当分隔符，它会与后面等长的反引号配成一段，
    // 把中间的提及吞掉。
    const text = '前面有个 \\` 符号 <@!' + OPENID_A + '> 中间的提及 尾巴 \\`';
    const mentions = readQQBotDisplayMentions(text);
    assert.strictEqual(mentions.length, 1, '转义的反引号不得吞掉中间的提及');
    assert.strictEqual(mentions[0].senderId, OPENID_A);
  });

  await test('空输入 / 无提及文本返回空数组', () => {
    assert.deepStrictEqual(readQQBotDisplayMentions(''), []);
    assert.deepStrictEqual(readQQBotDisplayMentions('普通消息，没有提及'), []);
  });

  await test('纯函数：同样输入两次结果一致（无 lastIndex 残留）', () => {
    const text = `<@!${OPENID_A}> <@${OPENID_B}>`;
    const first = readQQBotDisplayMentions(text);
    const second = readQQBotDisplayMentions(text);
    assert.deepStrictEqual(second, first, '带 g 标志的正则复用会漏匹配——本函数必须是纯函数');
    assert.strictEqual(first.length, 2);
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
