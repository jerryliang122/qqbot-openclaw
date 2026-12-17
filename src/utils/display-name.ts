// 外部名称仅可作为单行显示数据。拒绝控制符、双向覆盖、隐藏分隔符和
// 伪造的角色标签；整项丢弃，不删除字符拼出另一个可以命中的地址。
export function cleanDisplayName(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  const text = value.trim();
  if (!text || text.length > 256 || /[\p{Cc}\p{Bidi_Control}\u200b\u2028\u2029\ufeff]/u.test(text)) return;
  if (/<\/?(?:system|assistant|developer|tool|user)\b|<\|[^>]*\|>/i.test(text)) return;
  return text;
}
