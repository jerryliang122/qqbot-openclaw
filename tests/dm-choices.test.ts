import assert from 'node:assert/strict';
import { registerPluginInteractiveHandler } from 'openclaw/plugin-sdk/plugin-runtime';
import {
  normalizeMessagePresentation,
  renderPresentationForDelivery,
  stampAgentControls,
} from 'openclaw/plugin-sdk/interactive-runtime';
import { qqbotChannelOutbound } from '../src/outbound-adapter.js';
import { dispatchCallback, registration, bindCallbackAnchor } from '../src/features/interactive-callback.js';
import type { InlineKeyboard, KeyboardButton } from '../src/types.js';

const cfg = { channels: { qqbot: { appId: '123', allowFrom: ['alice', 'bob'] } } };
async function render(labels: string[], to = 'qqbot:c2c:alice', config = cfg) {
  const stamped = stampAgentControls({ presentation: { blocks: labels.map(label => ({
    type: 'buttons', buttons: [{ label, action: { type: 'callback', value: 'qqbot:choice' } }],
  })) } });
  const result = await renderPresentationForDelivery({
    presentationCapabilities: qqbotChannelOutbound.presentationCapabilities,
    renderPresentation: (payload, presentation) => (qqbotChannelOutbound.renderPresentation as Function)({
      payload, presentation, ctx: { cfg: config, to, accountId: 'default' },
    }),
  }, { text: '简版或详版', presentation: normalizeMessagePresentation(stamped.presentation) });
  assert.equal(result.text, '简版或详版');
  const keyboard = (result.channelData?.qqbot as { keyboard?: InlineKeyboard })?.keyboard;
  return keyboard?.content.rows.flatMap(row => row.buttons) ?? [];
}

async function main() {
  assert.ok(registerPluginInteractiveHandler('qqbot', registration).ok);
  const labels = ['简版', '详版'];
  for (const to of ['qqbot:group:alice', 'unknown', '']) {
    assert.deepEqual(await render(labels, to), []);
  }
  for (const extra of [{ capabilities: { inlineButtons: 'group' } }, { dmPolicy: 'disabled' }, { markdownSupport: false }, { capabilities: { inlineButtons: 'off' } }]) {
    assert.deepEqual(await render(labels, undefined, { channels: { qqbot: { ...cfg.channels.qqbot, ...extra } } }), []);
  }
  assert.deepEqual(await render(['/exec', '[link](url)', '文\u202e字', '长'.repeat(48)]), []);
  const [a, b] = await render(labels);
  assert.equal(a.action.type, 1);
  assert.equal(a.group_id, 'choice');
  assert.equal(a.group_id, b.group_id);
  assert.match(a.action.data, /^cb:[0-9a-f-]{36}$/);
  assert.notEqual(a.action.data, b.action.data);
  assert.equal(b.render_data.label, '详版');
  const replies: Array<[string, string | undefined]> = [];
  const notices: string[] = [];
  const click = (button: KeyboardButton, id: string, peer = 'alice', account = 'default', config = cfg) =>
    dispatchCallback(config, account, peer, button.action.data, button.id, id,
      async text => { notices.push(text); },
      async (label, key, anchor) => {
        assert.equal(key, 'session');
        replies.push([label, anchor]);
      });
  await click(a, 'wrong-peer', 'bob');
  await click(a, 'wrong-account', 'alice', 'second');
  await click({ ...a, id: b.id }, 'mismatch');
  await click(a, 'revoked', 'alice', 'default', { channels: { qqbot: { appId: '123', allowFrom: ['bob'] } } });
  assert.equal(replies.length, 0);
  bindCallbackAnchor(b.action.data, 'default', 'qqbot:c2c:alice', 'msg1', 'session');
  assert.deepEqual(notices, []);
  await Promise.all([click(b, 'first'), click(a, 'second'), click(b, 'first'), click(b, 'retry')]);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /已选择「详版」/);
  assert.equal(replies.length, 1);
  assert.equal(replies[0][0], '详版');
  assert.equal(replies[0][1], 'msg1');
  const [fresh] = await render(labels);
  bindCallbackAnchor(fresh.action.data, 'default', 'qqbot:c2c:alice', undefined, 'session');
  await click(fresh, 'fresh');
  assert.equal(replies[1][0], '简版');
  const [expired, sibling] = await render(labels);
  const [old] = await render(labels);
  const now = Date.now;
  try {
    Date.now = () => now() + 300001;
    await render(labels); // pruning must retain the short feedback window
    await click(expired, 'wrong', 'bob');
    assert.equal(notices.length, 1);
    await Promise.all([click(expired, 'expired'), click(sibling, 'expired2')]);
    assert.equal(notices.length, 2);
    assert.match(notices[1], /过期/);
    Date.now = () => now() + 600001;
    await click(old, 'too-late');
    assert.equal(notices.length, 2);
  } finally {
    Date.now = now;
  }
  assert.equal(replies.length, 2);
  console.log('DM choices: SDK rendering, account/peer isolation, expiry, retry and card exclusion passed');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
