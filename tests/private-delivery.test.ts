import assert from 'node:assert/strict';
import { StreamSession, StreamInputState } from '@tencent-connect/qqbot-nodejs';
import { QQBotGateway } from '../src/gateway/qqbot-gateway.js';
import { StreamingController } from '../src/outbound/streaming-controller.js';

const target = { scope: 'c2c' as const, targetId: 'alice' };
const frames: string[] = [];
let seq = 0;
let release!: () => void;
const gate = new Promise<void>(resolve => { release = resolve; });
let failDone = false;
const gw = Object.assign(Object.create(QQBotGateway.prototype), {
  account: { accountId: 'test', appId: '123', markdownSupport: true, config: {} },
  log: { debug() {}, info() {}, warn() {}, error() {} },
  textTimeout: 5000,
  bot: {
    openStream: () => {
      const id = ++seq;
      return new StreamSession({
        sendC2CStreamMessage: async (_creds: unknown, _peer: string, req: any) => {
          const done = req.input_state === StreamInputState.DONE;
          frames.push([id, done ? 'done' : 'update', req.content_raw].join(':'));
          if (done && failDone) throw Error('failed DONE');
          return { id: String(id) };
        },
      } as never, { openid: 'alice', msgId: 'origin', creds: {} as never, throttleMs: 60000 });
    },
    send: async (opts: any) => {
      if (opts.keyboard) {
        frames.push('card');
        await gate;
      } else frames.push('text');
      return { id: 'out' };
    },
  },
}) as QQBotGateway;
const stream = new StreamingController({ gateway: gw, target, accountId: 'test', replyToId: 'origin' });
const opts = { msgId: 'origin', msgSeq: 1 };
await stream.onPartialReply('正在');
await stream.onPartialReply('正在分析'); // pending in the real SDK throttle buffer
await gw.sendText({ ...target, targetId: 'bob' }, '另一会话', opts);
const card = gw.sendText(target, '请选择', { ...opts, keyboard: { content: { rows: [] } } });
const next = stream.onPartialReply('正在分析结果');
await new Promise(resolve => setImmediate(resolve));
assert.deepEqual(frames, ['1:update:正在', 'text', '1:done:正在分析', 'card']);
release();
await Promise.all([card, next]);
await stream.onPartialReply('正在分析结果如下');
await gw.sendText(target, '提示', opts);
await stream.onPartialReply('正在分析结果如下');
await stream.onPartialReply('正在分析结果如下。');
await stream.finalize();
assert.deepEqual(frames.slice(4), ['2:update:结果', '2:done:结果如下', 'text', '3:update:。', '3:done:。']);

failDone = true;
const second = gw.openStream(target, 'origin');
await second.update('A  B');
await gw.sendText(target, '新提示', opts);
failDone = false;
await second.update('A B C');
await second.complete();
assert.deepEqual(frames.slice(-5), ['4:update:A  B', '4:done:A  B', 'text', '5:update: C', '5:done: C']);
const cancelled = gw.openStream(target, 'cancel');
await cancelled.update('first');
await cancelled.update('pending');
cancelled.cancel();
await gw.sendText(target, 'after cancel', opts);
await cancelled.update('ignored');
await cancelled.complete();
assert.deepEqual(frames.slice(-2), ['6:update:first', 'text']);
console.log('QQ stream interruption: SDK throttle, ordering, DM isolation, failed DONE and suffix delivery passed');
