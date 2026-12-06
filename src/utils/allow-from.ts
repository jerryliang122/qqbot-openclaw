/**
 * allowFrom 白名单归一化（**单一事实源**，issue #134）。
 *
 * ## 为什么必须有
 *
 * 同一份 `allowFrom` 配置此前存在两套比对口径：
 * - core 侧（审批 / 命令鉴权 / status）经本插件的 `formatAllowFrom` 钩子
 *   （`src/channel.ts`）归一：`trim()` → 剥 `qqbot:` 前缀 → 大写折叠；
 * - 插件中间件（`src/middleware/access-control.ts`）拿**原样字符串**
 *   `includes` 精确匹配。
 *
 * 用户把 openid 写成大写、带 `qqbot:` 前缀或带空白时，core 面认为允许、
 * 插件中间件拦下（或反之）⇒「同一份配置时灵时不灵」。本模块把插件侧
 * 比对收敛到与 core 钩子**语义一致**的单一归一化，两侧结论一致。
 *
 * ## 折叠方向为什么是大写（而不是 openid 实际的小写）
 *
 * core 对本插件 `formatAllowFrom` 钩子产物的用法已逐处核实（钉版
 * 2026.11.12）：`command-auth` 把**白名单条目与发送者候选两侧**都过同一
 * 钩子再比对（自洽，折叠方向不影响结论）；`account-summary` /
 * `pairing allowlist list` 仅作展示。因此插件侧只要与钩子**同向折叠且
 * 两侧同用**，结论即与 core 一致。core 另有 `formatAllowFromLowercase`
 * （小写向）供 setup 流使用，与本通道钩子无关。锁定大写向以对齐
 * `src/channel.ts` 钩子与 `features/approval-capability.ts` 的既有归一化，
 * 避免本仓再出现第三套方向。
 */

/**
 * 归一单个白名单条目或发送者标识：`trim()` → 剥 `qqbot:` 前缀（大小写
 * 不敏感）→ 大写折叠。空值 / 纯空白返回空串（调用方自行决定丢弃语义）。
 */
export function normalizeAllowFromEntry(entry: string | number | null | undefined): string {
  if (entry === null || entry === undefined) return '';
  return String(entry).trim().replace(/^qqbot:/i, '').toUpperCase();
}

/**
 * 归一整份白名单：逐条 `normalizeAllowFromEntry` 后丢弃空条目。
 *
 * 注意：条目全为空白时产物是空数组，而**原始**数组长非零——调用方若
 * 依赖「空名单 ⇒ 开放」语义，长度判断应基于原始名单（见 access-control）。
 */
export function normalizeAllowFromList(entries: Array<string | number> | null | undefined): string[] {
  return (entries ?? [])
    .map((entry) => normalizeAllowFromEntry(entry))
    .filter((entry) => entry.length > 0);
}
