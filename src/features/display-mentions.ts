/**
 * QQ 原生 @提及的**读取期展示投影**解析（issue #123）
 *
 * ## 这是什么
 *
 * 框架契约 `mentions.readDisplayMentions(text)`：通道提供一个**纯函数**，
 * 把源文本里的「原生用户引用」解析成有序、互不重叠的 UTF-16 区间，
 * core 在**读的时候**把区间替换成 `@显示名`（可读的档案名）。
 *
 * 上游原文（openclaw 2026.11.12 `docs/plugins/sdk-channel-plugins.md`）：
 * > A channel can provide `mentions.readDisplayMentions(text)` for native user
 * > references. Return ordered, non-overlapping UTF-16 `start`/`end` ranges,
 * > the channel's canonical `senderId`, and an optional `fallbackLabel` already
 * > present in the source text. Include the whole native ID/name form in the
 * > range so it can be displayed as one name. Keep this parser pure: the
 * > Gateway resolves verified profile links using the captured channel and
 * > account, and applies the reader's existing session and profile-visibility
 * > policy. References inside Markdown code remain literal.
 *
 * ## 边界（上游明确，别越界）
 *
 * > It is a read-time display projection, not a recipient selection. It does
 * > not rewrite stored/model text, change routing or authorization, or create
 * > mention notifications.
 *
 * ⇒ 只影响「读的时候怎么显示名字」：**不改**路由、**不改**授权、
 * **不改**模型看到的文本、**不产生**提及通知。
 *
 * ## 与 `stripMentions` 的关系（职责不同，不要合并）
 *
 * - `stripMentions`（`src/utils/mention.ts` → `src/channel.ts`）= **入站清洗**：
 *   把 `<@!openid>` 换成 `@昵称`，这是**模型看到的那份文本**的加工；
 * - `readDisplayMentions`（本模块）= **读取期展示投影**：只影响归档消息在
 *   会话列表 / WebUI 里的显示形态，源文本与模型文本都不动。
 *
 * 两者共用同一套「QQ 原生 @形态」的认知（`<@openid>` / `<@!openid>`），
 * 但**不是**同一个函数、也不互相调用。
 *
 * ## QQ 的原生 @形态
 *
 * 文本里是 `<@openid>` 或 `<@!openid>`（`src/utils/mention.ts` 与
 * `src/features/access-notice.ts` 用的就是 `<@!?${openid}>` 形态）。
 *
 * openid 用**仓库内唯一的口径**判定：`src/outbound/target.ts` 的
 * `OPENID_HEX_RE`（32 位 hex）/ `OPENID_UUID_RE`（UUID 形态）。
 * 副作用（是特性不是 bug）：**机器人自身的 `<@appid>` 不会被当成用户提及**
 * ——appid 是数字串，不满足 openid 形态。
 */

import type { ChannelDisplayMention } from 'openclaw/plugin-sdk/channel-contract';
import { OPENID_HEX_RE, OPENID_UUID_RE } from '../outbound/target.js';

/**
 * QQ 原生 @提及的匹配形态（**源码模板**，不直接 exec）。
 *
 * 捕获组 1：`!`（QQ 的用户提及标记，可有可无）
 * 捕获组 2：被提及的 id（**先宽匹配、再按 openid 口径校验**——
 *           这样「无效 openid」是一条显式的判定分支，而不是「正则没匹上」）
 *
 * ⚠️ 每次调用都新建正则实例：带 `g` 标志的正则带 `lastIndex` 状态，
 * 复用同一个实例会让第二次调用从上次的位置继续（漏匹配）。
 */
const QQ_MENTION_PATTERN = '<@(!?)([^<>]+)>';

/** 是否是合法的 QQ openid（仓库统一口径，见 `src/outbound/target.ts`） */
function isQQOpenId(value: string): boolean {
  return OPENID_HEX_RE.test(value) || OPENID_UUID_RE.test(value);
}

// ── Markdown 代码区识别 ──────────────────────────────────────────────
//
// core 侧也会过滤代码区（`readDisplayMentionsOutsideCode` → mdast 解析），
// 但本模块**自己也要认代码区**：上游契约写的是「References inside Markdown
// code remain literal」，本模块作为纯函数应当自带这条语义（可单测、不依赖
// core 的实现细节）。
//
// ⚠️ 判定口径必须**不比 core 更激进**——core 的过滤是最后一道闸：
// 本模块漏认（把代码里的引用当普通提及）⇒ core 仍会过滤掉，最终一致；
// 本模块多认（把代码外的引用当代码里的）⇒ 该提及被插件侧提前丢掉，
// core 永远没机会渲染 ⇒ 真丢引用。故这里只认两种最稳的构造：
// **围栏代码块**与**行内代码段**，不做缩进代码块（4 空格缩进）判定。

/** 一段代码区（UTF-16 区间，[start, end)） */
interface CodeRegion {
  start: number;
  end: number;
}

/**
 * 找围栏代码块（``` / ~~~）。
 *
 * 规则（CommonMark 的保守子集）：
 * - 开围栏：行首最多 3 个**空格** + 连续 3 个以上同字符（反引号或波浪号）；
 * - 闭围栏：同字符、长度 ≥ 开围栏、其后只允许空白；
 * - 未闭合 ⇒ 按 CommonMark 视作一直延续到文末。
 *
 * ⚠️ **缩进只认空格，不认制表符**（Sourcery 评审发现）：CommonMark 里制表符
 * 按**列宽**展开（一个 tab = 4 列）⇒ 制表符缩进的 ``` 不是围栏，而是
 * **缩进代码块**。若把它当围栏，围栏之后到下一个 ``` 之间的正文会被整段
 * 排除在展示投影之外 ⇒ 真丢引用。本模块**不做**缩进代码块判定（见文件头），
 * 所以制表符缩进的标记一律**不当围栏**。
 */
function findFencedCodeRegions(text: string): CodeRegion[] {
  const regions: CodeRegion[] = [];
  let offset = 0;
  let open: { char: string; length: number; start: number } | undefined;

  for (const line of text.split('\n')) {
    const lineStart = offset;
    const lineEnd = offset + line.length;
    offset = lineEnd + 1; // 跳过 '\n'

    const fence = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (!fence) continue;

    if (!open) {
      // 反引号围栏的 info string 里不能再出现反引号（否则不算围栏）
      if (fence[1][0] === '`' && line.slice(fence[0].length).includes('`')) continue;
      open = { char: fence[1][0], length: fence[1].length, start: lineStart };
      continue;
    }

    const rest = line.slice(fence[0].length);
    if (fence[1][0] === open.char && fence[1].length >= open.length && rest.trim() === '') {
      regions.push({ start: open.start, end: lineEnd });
      open = undefined;
    }
  }

  // 未闭合的围栏 ⇒ 延续到文末
  if (open) regions.push({ start: open.start, end: text.length });
  return regions;
}

/**
 * 该位置的反引号是否被反斜杠转义（`\``）。
 *
 * CommonMark：反斜杠转义的反引号是**字面量**，不是代码段分隔符。
 */
function isEscapedBacktick(text: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i--) backslashes++;
  return backslashes % 2 === 1;
}

/**
 * 该反引号串是否**独占一行**（行首只有空白、行尾只有空白）。
 *
 * 独占一行的反引号串在 Markdown 里是**围栏标记**（``` / ~~~）的形态，不是
 * 行内代码段——围栏是**块级**构造，它的配对由块级规则负责。
 * 把它当行内分隔符参与配对，会跨块吞掉中间的正文（如制表符缩进的 ```，
 * 它不是合法围栏、却被当成分隔符与后面的 ``` 配成一段）。
 */
function isStandaloneLineRun(text: string, start: number, end: number): boolean {
  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  const lineEndIndex = text.indexOf('\n', end);
  const lineEnd = lineEndIndex === -1 ? text.length : lineEndIndex;
  return (
    text.slice(lineStart, start).trim() === ''
    && text.slice(end, lineEnd).trim() === ''
  );
}

/**
 * 找行内代码段（`…`）。
 *
 * 规则（CommonMark）：一段反引号串开、**等长**的反引号串闭；
 * 找不到等长闭合 ⇒ 不是代码段（这正是「不更激进」的关键：孤立的反引号
 * 不会把后半个消息吞成代码）。
 *
 * ⚠️ **围栏内的反引号不参与配对**（Sourcery 评审发现）：CommonMark 是
 * **块结构先于行内解析**——围栏代码块里的反引号是**字面量**，不是分隔符。
 * 若把它们也纳入配对，围栏内的一个反引号会和围栏外等长的一个配成一段，
 * 把两者之间的正文（含真实提及）整段吞成代码 ⇒ 提及投影被漏掉。
 * 例：`~~~` 围栏里一个反引号 + 围栏外一个反引号 + 中间的 `<@openid>`。
 *
 * ⚠️ **被转义的反引号同样不参与配对**（Sourcery 评审发现）：`\`` 是字面量。
 * 若把它当分隔符，它会与后面等长的反引号配成一段，把中间的提及吞掉。
 */
function findInlineCodeRegions(text: string, fencedRegions: CodeRegion[]): CodeRegion[] {
  const runs: Array<{ start: number; end: number; length: number }> = [];
  const re = /`+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    // 围栏内的 run（含围栏标记本身）跳过——见上方说明
    if (fencedRegions.some((r) => m!.index >= r.start && m!.index < r.end)) continue;
    // 被反斜杠转义的首反引号是字面量，不是分隔符
    if (isEscapedBacktick(text, m.index)) continue;
    // 独占一行的反引号串是围栏标记形态（块级构造），不参与行内配对
    if (isStandaloneLineRun(text, m.index, m.index + m[0].length)) continue;
    runs.push({ start: m.index, end: m.index + m[0].length, length: m[0].length });
  }

  const regions: CodeRegion[] = [];
  for (let i = 0; i < runs.length; i++) {
    const opener = runs[i];
    for (let j = i + 1; j < runs.length; j++) {
      if (runs[j].length !== opener.length) continue;
      regions.push({ start: opener.start, end: runs[j].end });
      i = j; // 跳过已配对的闭合串
      break;
    }
  }
  return regions;
}

/** 区间是否与任一代码区重叠 */
function overlapsCodeRegion(start: number, end: number, regions: CodeRegion[]): boolean {
  return regions.some((r) => start < r.end && end > r.start);
}

/**
 * 解析文本里的 QQ 原生 @提及，返回**读取期展示投影**用的区间列表。
 *
 * 纯函数：只吃 `text`，不碰 ctx / cfg / 网络 / 状态。
 *
 * 返回的每个元素：
 * - `start` / `end`：UTF-16 偏移，覆盖**整个** `<@!openid>` 形态（含尖括号）
 *   ——core 用它整段替换成一个名字，区间不完整就会残留半截尖括号；
 * - `senderId`：QQ openid（频道的 canonical sender id，与
 *   `src/dispatch/ingress-evidence.ts` 的 `qqbot-openid` stableId 同源）；
 * - `fallbackLabel`：**源文本里已有**的字符串（就是 openid 本身）——
 *   core 在「找不到可见档案」时用它兜底显示（上游要求 fallbackLabel 必须是
 *   源文本里已有的字符串，不能编造）。
 *
 * 区间**有序且互不重叠**：按正则扫描顺序天然满足（`exec` 的 lastIndex 单调前进）。
 */
export function readQQBotDisplayMentions(text: string): ChannelDisplayMention[] {
  if (!text || typeof text !== 'string') return [];
  if (!text.includes('<@')) return [];

  // 围栏先算：围栏内的反引号是字面量，不能参与行内代码配对
  const fencedRegions = findFencedCodeRegions(text);
  const codeRegions = [...fencedRegions, ...findInlineCodeRegions(text, fencedRegions)];

  const mentions: ChannelDisplayMention[] = [];
  const re = new RegExp(QQ_MENTION_PATTERN, 'g');
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const [full, , rawId] = match;
    const start = match.index;
    const end = start + full.length;

    // 无效 openid ⇒ 不是「原生用户引用」（例如机器人自身的 `<@appid>`）⇒ 跳过
    if (!isQQOpenId(rawId)) continue;

    // Markdown 代码里的引用保持字面（core 侧还会再过滤一次，这里先守一道）
    if (overlapsCodeRegion(start, end, codeRegions)) continue;

    mentions.push({
      start,
      end,
      senderId: rawId,
      // fallbackLabel 必须是**源文本里已有**的字符串 ⇒ 用 openid 本身
      // （它逐字出现在 `<@!openid>` 里），不编造昵称。
      fallbackLabel: rawId,
    });
  }

  return mentions;
}
