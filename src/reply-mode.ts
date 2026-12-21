import type { QQBotAccountConfig } from './types.js';

export type QQBotReplyMode = 'stream' | 'progress' | 'final';
type Settings = Pick<QQBotAccountConfig, 'replyMode' | 'streaming'>;

export function resolveReplyMode(config?: Settings): QQBotReplyMode {
  if (config?.replyMode !== undefined) return config.replyMode;
  const legacy = config?.streaming;
  if (!legacy || legacy.mode === 'off') return 'final';
  return legacy.sendMode === 'static' ? 'progress' : 'stream';
}

// Doctor may receive raw input before schema validation. Never discard unknown settings.
export function planReplyMigration(config: Settings) {
  const legacy = config.streaming;
  if (legacy === undefined) return;
  if (!legacy || typeof legacy !== 'object' || Array.isArray(legacy)
    || Object.keys(legacy).some(key => key !== 'mode' && key !== 'sendMode')
    || (legacy.mode !== undefined && legacy.mode !== 'partial' && legacy.mode !== 'off')
    || (legacy.sendMode !== undefined && legacy.sendMode !== 'stream' && legacy.sendMode !== 'static')
    || (config.replyMode !== undefined && !['stream', 'progress', 'final'].includes(config.replyMode))) {
    return null;
  }
  return resolveReplyMode(config);
}
