import assert from 'node:assert/strict';
import { resolveReplyMode } from '../src/reply-mode.js';
import { qqbotDoctor } from '../src/diagnostics.js';
import { applyAccountDefaults } from '../src/setup/finalize.js';
import { DEFAULT_ACCOUNT_ID } from '../src/config.js';

assert.equal(resolveReplyMode({}), 'final');
for (const mode of [undefined, 'off', 'partial'] as const) {
  for (const sendMode of [undefined, 'static', 'stream'] as const) {
    const cfg = { channels: { qqbot: { streaming: { mode, sendMode } } } };
    const expected = mode === 'off' ? 'final' : sendMode === 'static' ? 'progress' : 'stream';
    assert.equal(resolveReplyMode(cfg.channels.qqbot), expected);
    assert.deepEqual(qqbotDoctor.repairConfig({ cfg }).config.channels.qqbot, { replyMode: expected });
  }
}
const accounts = {
  work: { replyMode: 'final', streaming: { mode: 'partial' } },
  old: { streaming: { sendMode: 'static' }, clientSecretFile: '/example' },
  unknown: { streaming: { mode: 'future' } },
  extra: { streaming: { mode: 'off', custom: true } },
};
const cfg = { channels: { qqbot: { accounts, streaming: {} } } };
const { config, changes } = qqbotDoctor.repairConfig({ cfg });
assert.equal(changes.length, 3);
assert.deepEqual(config.channels.qqbot, { replyMode: 'stream', accounts: {
  ...accounts, work: { replyMode: 'final' }, old: { replyMode: 'progress', clientSecretFile: '/example' },
}});
assert.equal(qqbotDoctor.repairConfig({ cfg: config }).config, config);
assert.deepEqual(cfg.channels.qqbot.streaming, {});
assert.equal(applyAccountDefaults({}, DEFAULT_ACCOUNT_ID).channels.qqbot.replyMode, 'stream');
assert.equal(applyAccountDefaults(cfg, 'old').channels.qqbot.accounts.old.replyMode, undefined);
assert.equal(applyAccountDefaults(config, 'work').channels.qqbot.accounts.work.replyMode, 'final');
