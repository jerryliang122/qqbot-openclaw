import type { OpenClawConfig } from 'openclaw/plugin-sdk/config-contracts';
import type { QQBotAccountConfig } from '../types.js';
import type { RuntimeAdapters } from '../adapter/resolve.js';
import type { PluginLogger } from '../utils/plugin-logger.js';
import { sharedState } from '../utils/shared-state.js';

type Channel = QQBotAccountConfig & { accounts?: Record<string, QQBotAccountConfig> };

// 只迁移显式策略。单独的 requireMention 仍须继承 agent/global 的入站策略。
// false 也影响 room_event 缺少 message 工具时的降级行为，不能丢弃。
function visitLegacyGroups(cfg: OpenClawConfig, apply: boolean): number {
  const channel = cfg.channels?.qqbot as Channel | undefined;
  if (!channel) return 0;
  let count = 0;
  for (const account of [channel, ...Object.values(channel.accounts ?? {})]) {
    const groups = account?.groups;
    if (!groups) continue;
    const wildcard = groups['*'];
    const fallback = wildcard?.requireMention ?? account.defaultRequireMention ?? true;
    const hasAlwaysOverride = Object.values(groups).some(g =>
      g?.requireMention === false && !g.mode && !g.unmentionedInbound);
    for (const [key, group] of Object.entries(groups)) {
      if (!group || group.mode) continue;
      const legacy = group.unmentionedInbound;
      if (legacy !== 'user_request' && legacy !== 'room_event') continue;
      if ((group.requireMention ?? fallback) !== true) continue;
      // 通配 mode 会强制打开门控，不能覆盖具体群原来的全量响应。
      if (key === '*' && hasAlwaysOverride) continue;
      count++;
      if (!apply) continue;
      group.mode = legacy === 'user_request' ? 'mention' : 'room_event';
      delete group.unmentionedInbound;
      // 通配门控可能还被使用旧字段的具体群继承。
      if (key !== '*' || account.defaultRequireMention !== false) delete group.requireMention;
    }
  }
  return count;
}

const migration = sharedState('groupModeMigration', () => ({ pending: null as Promise<void> | null }));

export function migrateGroupModesOnStart(
  cfg: OpenClawConfig,
  persist: RuntimeAdapters['persistConfig'],
  log: Pick<PluginLogger, 'info' | 'warn'>,
): Promise<void> | undefined {
  if (!visitLegacyGroups(cfg, false)) return;
  if (migration.pending) return migration.pending;
  if (!persist) {
    log.warn('群模式自动迁移不可用，继续兼容旧配置');
    return;
  }
  // 多账号共用一次原子更新。只修改框架提供的最新草稿，禁止回写运行时凭据。
  const unchanged = new Error('No group migration needed');
  const run = async () => {
    let count = 0;
    try {
      await persist(draft => {
        count = visitLegacyGroups(draft, true);
        // mutateConfigFile 忽略回调返回值，旧启动快照不能触发空写入和重复热加载。
        if (!count) throw unchanged;
      });
      log.info(`已自动迁移 ${count} 项 QQ 群模式配置`);
    } catch (error) {
      if (error !== unchanged) log.warn('群模式自动迁移写入失败，继续兼容旧配置，下次启动重试');
    }
  };
  migration.pending = run().finally(() => { migration.pending = null; });
  return migration.pending;
}
