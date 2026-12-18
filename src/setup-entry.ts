import { createChatChannelPlugin, defineSetupPluginEntry } from 'openclaw/plugin-sdk/channel-core';
import { qqbotConfigAdapter, qqbotSetupAdapter, qqbotSecurityAdapter } from './channel-config.js';
import { qqbotDoctor } from './diagnostics.js';
import { createQQBotPluginBase } from './plugin-base.js';
import { qqbotStatusAdapter } from './status-adapter.js';

// Doctor and security audit discover external channels through the setup entry.
// Keep gateway, dispatch and persistent runtime stores out of this import graph.
export default defineSetupPluginEntry(createChatChannelPlugin({
  base: {
    ...createQQBotPluginBase(),
    config: qqbotConfigAdapter,
    setup: qqbotSetupAdapter,
    doctor: qqbotDoctor,
    status: qqbotStatusAdapter,
  },
  security: qqbotSecurityAdapter,
}));
