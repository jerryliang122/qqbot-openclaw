import type { OpenClawConfig } from 'openclaw/plugin-sdk/config-contracts';
import type { PluginLogger } from '../utils/plugin-logger.js';

type Scope = 'c2c' | 'group';
type Item = { type: 'command'; name: string; desc: string };
type PanelRecord = {
  panel_id: string;
  scope: Scope;
  target_type: 'all' | 'specific';
  panel: { remark?: string; items?: (Item & { only_admin?: boolean })[] };
};
interface PanelApi {
  get(path: string, query: Record<string, string | number>): Promise<unknown>;
  post(path: string, body: unknown): Promise<unknown>;
  put(path: string, body: unknown): Promise<unknown>;
}

// QQ 点击指令只填入文本。必须选取框架实际接受的文本别名，不能截短命令名。
export async function commandPanelItems(cfg: OpenClawConfig): Promise<Item[]> {
  const { listNativeCommandSpecsForConfig, findCommandByNativeName } =
    await import('openclaw/plugin-sdk/native-command-registry');
  const options = { includeBundledChannelFallback: false };
  const items: Item[] = [];
  for (const spec of listNativeCommandSpecsForConfig(cfg, { ...options, provider: 'qqbot' })) {
    if (spec.isAlias) continue;
    const command = findCommandByNativeName(spec.name, 'qqbot', options);
    if (command?.tier !== 'essential') continue;
    const name = command.textAliases.find(alias => /^\/[\w-]{1,13}$/.test(alias));
    if (!name || items.some(item => item.name === name)) continue;
    const desc = Array.from(spec.description.replace(/\s+/g, ' ').trim()).slice(0, 30).join('');
    items.push({ type: 'command', name, desc });
    if (items.length === 20) break;
  }
  return items;
}

// https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_panels.get.html
// 只有完整查完该场景才能决定是否创建。平台每个机器人最多 20 个面板。
async function listPanels(api: PanelApi, scope: Scope, signal?: AbortSignal) {
  const records: PanelRecord[] = [];
  let cursor = '';
  for (let page = 0; page < 20; page++) {
    signal?.throwIfAborted();
    const data = await api.get('/v2/panels', { scope, limit: 50, ...(cursor ? { cursor } : {}) }) as {
      records: PanelRecord[]; next_cursor?: string; is_end?: boolean;
    };
    if (!Array.isArray(data?.records) || data.records.some(r =>
      r?.scope !== scope || !r.panel || !['all', 'specific'].includes(r.target_type))) {
      throw new Error('invalid QQ panel list');
    }
    records.push(...data.records);
    if (data.is_end === true || (data.next_cursor === '' && data.is_end !== false)) return records;
    if (!data.next_cursor || data.next_cursor === cursor) break;
    cursor = data.next_cursor;
  }
  throw new Error('incomplete QQ panel list');
}

async function syncScope(api: PanelApi, scope: Scope, items: Item[], signal?: AbortSignal) {
  const records = await listPanels(api, scope, signal);
  signal?.throwIfAborted();
  // 沿用旧版标记。手建全局面板优先，绝不接管指定用户/群的面板。
  const remark = 'openclaw-qqbot:auto:' + scope;
  const global = records.filter(record => record.target_type === 'all');
  const panel = { remark, items };
  if (!global.length) {
    await api.post('/v2/panels', { scope, target_type: 'all', panel });
    return 'created';
  }
  if (global.length !== 1 || global[0]!.panel.remark !== remark) return 'unmanaged or ambiguous';
  const current = global[0]!;
  const old = current.panel.items;
  if (old?.length === items.length && old.every((item, i) =>
    item.type === 'command' && !item.only_admin && item.name === items[i]!.name && item.desc === items[i]!.desc,
  )) return 'unchanged';
  if (!/^[\w-]+$/.test(current.panel_id ?? '')) throw new Error('invalid QQ panel id');
  await api.put('/v2/panels/' + current.panel_id, { panel });
  return 'updated';
}

function privateSessionItems(items: Item[]): Item[] {
  const commands: Item[] = [
    { type: 'command', name: '/sessions', desc: '查看和管理我的会话' },
    { type: 'command', name: '/switch', desc: '切换已有会话' },
  ];
  const core = items.filter(item => !commands.some(cmd => cmd.name === item.name.toLowerCase()));
  return [...core.slice(0, 20 - commands.length), ...commands];
}

// 每个网关实例独立持有进度。ready/resumed 重入时不重复写，失败的场景留待下次连接。
export function createCommandPanelSync(
  api: PanelApi, cfg: OpenClawConfig, log: Pick<PluginLogger, 'info' | 'warn'>,
  { signal, sessionSwitching = false, loadItems = commandPanelItems }: {
    signal?: AbortSignal; sessionSwitching?: boolean; loadItems?: typeof commandPanelItems;
  } = {},
) {
  const pending = new Set<Scope>(['c2c', 'group']);
  let busy = false;
  return async () => {
    if (busy || !pending.size || signal?.aborted) return;
    busy = true;
    try {
      const items = await loadItems(cfg);
      if (!items.length) return;
      for (const scope of pending) {
        if (signal?.aborted) return;
        try {
          const panelItems = scope === 'c2c' && sessionSwitching ? privateSessionItems(items) : items;
          const action = await syncScope(api, scope, panelItems, signal);
          pending.delete(scope);
          log.info(`[command-panel] ${scope} ${action}`);
        } catch (err) {
          if (!signal?.aborted) log.warn(`[command-panel] ${scope} sync failed: ${String(err)}`);
        }
      }
    } catch (err) {
      log.warn(`[command-panel] command lookup failed: ${String(err)}`);
    } finally {
      busy = false;
    }
  };
}
