import { normalizeMessagePresentation, renderPresentationForDelivery, stampAgentControls } from 'openclaw/plugin-sdk/interactive-runtime';
import assert from 'node:assert/strict';
import { registerPluginInteractiveHandler } from 'openclaw/plugin-sdk/plugin-runtime';
import { decideOnce, dispatchCallback, registration } from '../src/features/interactive-callback.js';
import { createQQBotChannelOutbound, qqbotChannelOutbound } from '../src/outbound-adapter.js';

const cfg = { channels: { qqbot: { appId: '123', allowFrom: ['alice'] } } };
function render(to = 'qqbot:c2c:alice', config = cfg, value = 'qqbot:status') {
  const presentation = { blocks: [{ type: 'buttons', buttons: [
    { label: '检查连接', action: { type: 'callback', value } },
  ] }] };
  const result = (qqbotChannelOutbound.renderPresentation as Function)({
    ctx: { cfg: config, to, accountId: 'default' }, presentation,
    payload: { presentation, text: '检查连接，或发送你好' },
  });
  assert.equal(result.text, '检查连接，或发送你好');
  return result.channelData?.qqbot?.keyboard.content.rows[0].buttons[0];
}

async function main() {
  let decisions = 0;
  const approve = () => decideOnce('exec', 'request', async () => { decisions++; });
  assert.deepEqual(await Promise.all([approve(), approve()]), [true, false]);
  assert.equal(await approve(), false);
  assert.equal(decisions, 1);
  await assert.rejects(decideOnce('exec', 'retry', async () => { throw Error('failed'); }));
  assert.equal(await decideOnce('exec', 'retry', async () => {}), true);
  const order: string[] = [];
  assert.ok(registerPluginInteractiveHandler('qqbot', {
    ...registration,
    handler: (ctx: any) => registration.handler(ctx.senderId === 'alice' && ctx.callback.data === 'qqbot:status' &&
      order.length ? { ...ctx, respond: { reply: async () => { order.push('reply'); } } } : ctx),
  }).ok);
  assert.equal(render('qqbot:group:alice'), undefined);
  assert.equal(render('qqbot:c2c:bob'), undefined);
  for (const extra of [{ capabilities: { inlineButtons: 'off' } }, { markdownSupport: false }, { dmPolicy: 'disabled' }]) {
    assert.equal(render(undefined, { channels: { qqbot: { ...cfg.channels.qqbot, ...extra } } }), undefined);
  }
  for (const value of ['approve:v2:x', 'qqbot:q:x', '/exec', 'other:status']) {
    assert.equal(render(undefined, cfg, value), undefined);
  }
  // Mirror the message(action=send) control stamping and normalization before delivery.
  async function fromMessageTool(value: string, to = 'qqbot:c2c:alice') {
    const stamped = stampAgentControls({ presentation: { blocks: [
      { type: 'buttons', buttons: [{ label: '检查连接', action: { type: 'callback', value } }] },
    ] } });
    const result = await renderPresentationForDelivery({
      presentationCapabilities: qqbotChannelOutbound.presentationCapabilities,
      renderPresentation: (payload, presentation) => (qqbotChannelOutbound.renderPresentation as Function)({
        payload, presentation, ctx: { cfg, to, accountId: 'default' },
      }),
    }, { text: '检查连接', presentation: normalizeMessagePresentation(stamped.presentation) });
    assert.equal(result.text, '检查连接');
    return (result.channelData as any)?.qqbot?.keyboard.content.rows[0].buttons[0];
  }
  assert.equal(await fromMessageTool('qqbot:status', 'qqbot:group:alice'), undefined);
  for (const value of ['::qqbot:status', 'qqbot:status:extra', '/exec', 'approve:v2:x', 'qqbot:q:x']) {
    assert.equal(await fromMessageTool(value), undefined);
  }
  assert.ok(render(), 'direct, unstamped presentations still work');
  const button = await fromMessageTool('qqbot:status');
  assert.ok(button, 'stamped status action must reach the QQ keyboard');

  const attempts: boolean[] = [];
  const outbound = createQQBotChannelOutbound({
    sendText: async ({ keyboard }) => {
      attempts.push(Boolean(keyboard));
      return keyboard ? { error: 'rejected', failure: 'not_dispatched', qqBizCode: 40034029 } : { messageId: 'text' };
    },
  });
  await (outbound.sendPayload as Function)({
    cfg, to: 'qqbot:c2c:alice', accountId: 'default',
    payload: { text: '你好', channelData: { qqbot: { keyboard: {
      content: { rows: [{ buttons: [button] }] },
    } } } },
  });
  assert.deepEqual(attempts, [true, false]);
  assert.equal(button.action.type, 1);
  assert.match(button.action.data, /^cb:[a-f0-9-]+$/);
  const replies: string[] = [];
  const click = (id: string, peer = 'alice', account = 'default', data = button.action.data, config = cfg) =>
    dispatchCallback(config, account, peer, data, button.id, id, async text => { replies.push(text); });
  await click('1', 'bob');
  await click('1', 'alice', 'other');
  await click('1', 'alice', 'default', 'cb:fake');
  await click('1', 'alice', 'default', undefined, { channels: { qqbot: { appId: '123', allowFrom: ['bob'] } } });
  assert.equal(replies.length, 0);
  await Promise.all([click('1'), click('1'), click('2')]);
  assert.equal(replies.length, 1);
  assert.match(replies[0], /连接正常/);
  const expired = render();
  const now = Date.now;
  try {
    Date.now = () => now() + 301000;
    await click('3', 'alice', 'default', expired.action.data);
  } finally {
    Date.now = now;
  }
  assert.equal(replies.length, 2);
  assert.match(replies.pop()!, /过期/);
  const { handleInteraction } = await import('../src/gateway/event-handlers.js');
  const fresh = render();
  const event = { type: 11, id: 'gate', user_openid: 'alice', scene: 'c2c', version: 1,
    data: { type: 11, resolved: { button_id: fresh.id, button_data: fresh.action.data } } };
  const account = { accountId: 'default', appId: '123' };
  const runtime = { config: { current: () => cfg } };
  let acks = 0;
  const log = { debug() {}, warn() {} };
  for (const extra of [{ scene: 'group' }, { group_openid: 'group' }, { application_id: 'other' }, { type: 12 }]) {
    await handleInteraction({ ...event, ...extra }, account as never, runtime as never, log as never,
      async () => { acks++; });
  }
  assert.equal(acks, 4);
  await click('4', 'alice', 'default', fresh.action.data);
  assert.equal(replies.length, 2, 'invalid scenes must not consume the handle');
  const live = render();
  event.data.resolved.button_data = live.action.data;
  const ack = async () => { order.push('ack'); throw Error('timeout'); };
  for (const id of ['live', 'live', 'retry']) {
    await handleInteraction({ ...event, id }, account as never, runtime as never, log as never, ack);
  }
  assert.deepEqual(order, ['ack', 'reply', 'ack', 'ack']);
  console.log('QQ callback presentation → OpenClaw dispatcher → read-only reply OK');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
