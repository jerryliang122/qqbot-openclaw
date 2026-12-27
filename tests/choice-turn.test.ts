import assert from 'node:assert/strict';
import { registerPluginInteractiveHandler } from 'openclaw/plugin-sdk/plugin-runtime';
import { resolveChannelMessageIngress } from 'openclaw/plugin-sdk/channel-ingress-runtime';
import { buildChannelInboundEventContext } from 'openclaw/plugin-sdk/channel-inbound';
import { createQQBotChannelOutbound } from '../src/outbound-adapter.js';
import { registerGateway, unregisterGateway } from '../src/outbound/outbound-service.js';
import { getRequestContext } from '../src/request-context.js';
import { registration } from '../src/features/interactive-callback.js';
import { handleInteraction } from '../src/gateway/event-handlers.js';
import { resolveQQBotAccount } from '../src/config.js';
import {
  registerPendingSingleQuestion, markSingleQuestionResolved, findPendingSingleQuestionByConversation,
  registerPendingMultiQuestion, retirePendingMultiQuestion,
} from '../src/features/question-helpers.js';

const cfg = { channels: { qqbot: { appId: '123', allowFrom: ['alice'] } } };
const account = resolveQQBotAccount(cfg, 'default');
const target = 'qqbot:c2c:alice';
const sessionKey = 'agent:main:qqbot:direct:alice';
const sent: string[] = [];
const gateway = { sendText: async (_to: unknown, text: string) => {
  sent.push(text);
  return { id: 'sent' + sent.length };
} };
const log = { info() {}, debug() {}, error: console.error, warn: console.warn, child: () => log };
const deliveries: Array<{ text: string; suggestPrompt?: unknown; keyboard?: unknown }> = [];
const outbound = createQQBotChannelOutbound({ sendText: async params => {
  deliveries.push(params);
  return { messageId: params.keyboard ? 'card' : 'body' };
} });
let routeKey = sessionKey;
let turns = 0;
let acks = 0;
let denied = false;
const runtime = {
  config: { current: () => cfg },
  channel: {
    routing: { resolveAgentRoute: () => ({ accountId: 'default', agentId: 'main', sessionKey: routeKey }) },
    inbound: {
      ingress: { resolve: async (params: any) => denied
        ? { ingress: { admission: 'drop' }, senderAccess: { allowed: false } }
        : resolveChannelMessageIngress(params) },
      buildContext: buildChannelInboundEventContext,
      run: async ({ adapter, raw }: any) => {
        assert.ok(acks);
        const event = adapter.ingest(raw);
        const turn = adapter.resolveTurn(event);
        assert.equal(getRequestContext()?.target, target);
        assert.equal(turn.route.sessionKey, sessionKey);
        assert.equal(turn.replyOptions.queueModeOverride, 'followup');
        assert.equal(turn.ctxPayload.BodyForAgent, 'callback_data: 查看详情以及具体的实施步骤和详细时间安排表');
        assert.equal(turn.ctxPayload.CommandAuthorized, false);
        assert.equal(event.textForCommands, '');
        assert.equal(turn.ctxPayload.SenderId, 'alice');
        assert.equal(turn.ctxPayload.SessionKey, sessionKey);
        turns++;
        await turn.delivery.deliver({ text: '详情如下' }, { kind: 'final' });
      },
    },
  },
};

async function card(origin: string | undefined = sessionKey) {
  const ctx = { cfg, accountId: 'default', sessionKey: origin, to: target, replyToId: 'original' };
  const presentation = { blocks: [{ type: 'buttons', buttons: [
    { label: '查看详情以及具体的实施步骤和详细时间安排表', action: { type: 'callback', value: 'qqbot:choice' } },
  ] }] };
  const payload = (outbound.renderPresentation as Function)({ ctx, presentation, payload: { text: '请选择' } });
  deliveries.length = 0;
  const result = await (outbound.sendPayload as Function)({ ...ctx, payload });
  assert.equal(result.messageId, 'body');
  assert.deepEqual(result.receipt.platformMessageIds, ['body', 'card']);
  assert.equal(deliveries.length, 2);
  assert.equal(deliveries[0].text, '请选择');
  assert.equal(deliveries[0].keyboard, undefined);
  assert.match(deliveries[1].text, /^建议回复/);
  assert.equal(deliveries[1].keyboard, payload.channelData.qqbot.keyboard);
  const b = payload.channelData.qqbot.keyboard.content.rows[0].buttons[0];
  return (id: string) => handleInteraction({
    type: 11, version: 1, id, scene: 'c2c', user_openid: 'alice',
    data: { type: 11, resolved: { button_id: b.id, button_data: b.action.data } },
  } as never, account, runtime as never, log as never, async () => { acks++; });
}

assert.ok(registerPluginInteractiveHandler('qqbot', registration).ok);
registerGateway('default', gateway as never);
try {
  for (const labels of [['简版'], ['简版', '详版', '字'.repeat(20)], ['一', '二', '三', '四']]) {
    const ctx = { cfg, accountId: 'default', sessionKey, to: target };
    const presentation = { blocks: [{ type: 'buttons', buttons: labels.map(label => ({
      label, action: { type: 'callback', value: 'qqbot:choice' },
    })) }] };
    const payload = (outbound.renderPresentation as Function)({ ctx, presentation, payload: { text: '请选择' } });
    deliveries.length = 0;
    await (outbound.sendPayload as Function)({ ...ctx, payload });
    assert.equal(deliveries.length, labels.length > 3 ? 2 : 1);
    assert.equal(deliveries[0].keyboard, undefined);
    assert.deepEqual(deliveries[0].suggestPrompt, labels.length > 3 ? undefined : labels.map(text => ({ text })));
  }
  const failing = createQQBotChannelOutbound({ sendText: async ({ keyboard }) =>
    keyboard ? { error: 'card rejected' } : { messageId: 'body' } });
  const choice = { group_id: 'choice' };
  const keyboard = { content: { rows: [{ buttons: [choice] }] } };
  await assert.rejects((failing.sendPayload as Function)({
    cfg, to: target, payload: { text: '正文', channelData: { qqbot: { keyboard } } },
  }), (error: any) => {
    assert.deepEqual(error.deliveryResult.receipt.platformMessageIds, ['body']);
    return true;
  });
  const tap = await card();
  await Promise.all([tap('one'), tap('one')]);
  assert.deepEqual(sent, ['详情如下']);
  await tap('retry');
  assert.equal(acks, 3);
  assert.match(sent.at(-1)!, /不会重复提交/);
  await (await card(''))('missing');
  assert.match(sent.at(-1)!, /原会话/);
  const old = await card();
  routeKey = 'agent:other:main';
  await old('rerouted');
  assert.match(sent.at(-1)!, /原会话/);
  routeKey = sessionKey;
  denied = true;
  await (await card())('denied');
  denied = false;
  registerPendingSingleQuestion('default', 'single', 'c2c', 'alice');
  await (await card())('busy');
  assert.ok(findPendingSingleQuestionByConversation('default', 'c2c', 'alice'));
  assert.match(sent.at(-1)!, /当前问答/);
  markSingleQuestionResolved('single');
  registerPendingMultiQuestion('default', 'multi', 'c2c', 'alice', [
    { header: '格式', question: '格式？', options: ['A', 'B'] },
    { header: '大小', question: '大小？', options: ['C', 'D'] },
  ]);
  await (await card())('multi');
  assert.match(sent.at(-1)!, /当前问答/);
  assert.equal(turns, 1);
  console.log('Choice turn: route, ingress, answer delivery, replay, and pending question isolation passed');
} finally {
  markSingleQuestionResolved('single');
  retirePendingMultiQuestion('multi');
  unregisterGateway('default', gateway as never);
}
