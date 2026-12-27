import assert from 'node:assert/strict';
import { QQBot } from '@tencent-connect/qqbot-nodejs';
import { QQBotGateway } from '../src/gateway/qqbot-gateway.js';

// Capture the SDK's actual message body before authentication and network I/O.
const bodies: Record<string, unknown>[] = [];
const bot = Object.assign(Object.create(QQBot.prototype), {
  messageApi: { sendRaw: async (_scope: string, _id: string, _creds: unknown, body: Record<string, unknown>) => {
    bodies.push(body);
    return { id: 'sent' };
  } },
});
const account = { accountId: 'suggest-test', appId: '111', markdownSupport: false };
const gw: QQBotGateway = Object.assign(Object.create(QQBotGateway.prototype), {
  account, bot, textTimeout: 5000, log: { warn() {}, debug() {} },
});
const suggestPrompt = [{ text: '简版' }, { text: '详版' }];
const target = { scope: 'c2c' as const, targetId: 'alice' };
await gw.sendText(target, '正文', { suggestPrompt });
assert.deepEqual(bodies[0], { msg_type: 0, content: '正文', suggest_prompt: suggestPrompt });
account.markdownSupport = true;
const opts = { msgId: 'anchor', msgSeq: 7, suggestPrompt };
await gw.sendText(target, '正文', opts);
assert.deepEqual(bodies[1], {
  msg_id: 'anchor', msg_seq: 7, markdown: { content: '正文' }, suggest_prompt: suggestPrompt,
});
await gw.sendText({ scope: 'group', targetId: 'G' }, '正文', opts);
assert.equal('suggest_prompt' in bodies[2], false);
assert.equal(bodies.length, 3);
