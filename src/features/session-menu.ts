import { KEYBOARD_PERMISSION_EVERYONE, type InlineKeyboard } from '../types.js';

export type SessionReply = { text: string; keyboard?: InlineKeyboard };
type Summary = { sessionKey: string; entry: { sessionId: string; updatedAt: number; label?: string } };
const PAGE_SIZE = 4;

export async function privateSessionMenu(
  command: string, entries: Summary[], prefix: string, current: string, base: string,
  select: (key: string, sessionId?: string) => Promise<void>,
): Promise<SessionReply> {
  // The SDK lists an entire agent. Only keys issued for this exact private scope are selectable.
  const owned = entries.filter(({ sessionKey, entry }) =>
    sessionKey.startsWith(prefix) && /^[a-f0-9]{64}$/.test(sessionKey.slice(prefix.length)) && entry.sessionId);
  const code = (key: string) => key.slice(-10);
  const pick = /^\/switch\s+(default|[a-f0-9]{10})$/i.exec(command)?.[1]?.toLowerCase();
  if (pick) {
    const matches = owned.filter(row => code(row.sessionKey) === pick);
    if (pick !== 'default' && matches.length !== 1) return { text: '会话不可用，请发送 /sessions 重新选择。' };
    const key = pick === 'default' ? base : matches[0].sessionKey;
    if (key === current) return { text: '已在该会话中。' };
    await select(key, matches[0]?.entry.sessionId);
    return { text: '已切换到' + (key === base ? '默认会话' : '会话 ' + pick) + '。' };
  }
  const list = /^\/sessions(?:\s+([1-9]\d{0,5}))?$/i.exec(command);
  if (!list && !/^\/switch$/i.test(command)) return { text: '用法：/sessions [页码] 或 /switch 编号' };
  const page = Number(list?.[1] ?? 1);
  const pages = Math.max(1, Math.ceil(owned.length / PAGE_SIZE));
  if (page > pages) return { text: '页码超出范围，请发送 /sessions。' };
  owned.sort((a, b) => b.entry.updatedAt - a.entry.updatedAt || a.sessionKey.localeCompare(b.sessionKey));
  const lines = [`我的会话 · ${page}/${pages}`, current === base ? '当前为默认会话' :
    current.startsWith(prefix) ? '当前会话 ' + code(current) : '当前为旧版会话，切走后无法从列表切回。'];
  const controls: [string, string][] = [];
  for (const { sessionKey, entry } of owned.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE)) {
    const id = code(sessionKey);
    const time = new Date(entry.updatedAt).toISOString().slice(0, 16).replace('T', ' ');
    const label = entry.label?.replace(/\s+/g, ' ').slice(0, 30);
    lines.push(`${sessionKey === current ? '● ' : ''}${id} · ${time} UTC${label ? ' · ' + label : ''}`);
    if (sessionKey !== current) controls.push([id, '/switch ' + id]);
  }
  if (!owned.length) lines.push('暂无可切换的独立会话。');
  lines.push('/new 新建 · /switch 编号 · /switch default 返回默认会话');
  if (pages > 1) lines.push('/sessions 页码');
  if (page > 1) controls.push(['上一页', '/sessions ' + (page - 1)]);
  if (page < pages) controls.push(['下一页', '/sessions ' + (page + 1)]);
  if (current !== base) controls.push(['默认会话', '/switch default']);
  controls.push(['新建会话', '/new']);
  const rows: InlineKeyboard['content']['rows'] = [];
  for (let i = 0; i < controls.length; i += 2) {
    rows.push({ buttons: controls.slice(i, i + 2).map(([label, data], j) => ({
      id: 'session_' + (i + j), render_data: { label, visited_label: label, style: 0 },
      action: { type: 2, data, enter: true, permission: { type: KEYBOARD_PERMISSION_EVERYONE } },
    })) });
  }
  return { text: lines.join('\n'), keyboard: { content: { rows } } };
}
