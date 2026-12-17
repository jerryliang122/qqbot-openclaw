import assert from 'node:assert/strict';
import { MediaFileType } from '@tencent-connect/qqbot-nodejs';
import { QQBotGateway } from '../src/gateway/qqbot-gateway.js';
import { getProactiveUsage } from '../src/features/proactive-budget.js';

const cases = [
  ['sendMedia', MediaFileType.IMAGE, 'data:image/png;base64,YQ==', { fileData: 'YQ==' }],
  ['sendVoice', MediaFileType.VOICE, { base64: 'Yg==', localPath: '/ignored' }, { fileData: 'Yg==' }],
  ['sendVideo', MediaFileType.VIDEO, 'https://example.org/v', { url: 'https://example.org/v' }],
  ['sendFile', MediaFileType.FILE, 'file:///tmp/a%20b', { localPath: '/tmp/a b' }],
] as const;

for (const [method, fileType, source, expected] of cases) {
  for (const scenario of ['success', 'proactive', 'reject', 'unknown', 'dead', 'passiveOnly', 'retryFailure']) {
    const accountId = method + scenario;
    const target = { scope: 'c2c', targetId: 'user' };
    const msgId = scenario === 'proactive' ? undefined : accountId;
    const messageReference = { message_id: 'ref' };
    const opts = { msgId, text: 'caption', messageReference, fileName: 'a b', passiveOnly: scenario === 'passiveOnly' };
    const gw = Object.create(QQBotGateway.prototype);
    gw.account = { accountId };
    gw.mediaTimeout = 5000;
    gw.log = { warn() {} };
    const events: string[] = [];
    const resolve = gw.resolveOutboundAnchor.bind(gw);
    gw.resolveOutboundAnchor = (...args: unknown[]) => ({
      ...resolve(...args), rollback: () => events.push('rollback'),
    });
    gw.notifyTypingRefresh = (dst: unknown) => {
      assert.deepEqual(dst, target);
      events.push('typing');
    };
    const dead = Object.assign(new Error('expired'), { bizCode: 40034005 });
    const rejected = Object.assign(new Error('rejected'), { bizCode: 40034006 });
    const unknown = new Error('connection lost');
    const message = { id: 'sent', timestamp: 123 };
    gw.sendRichMedia = async (params: any) => {
      assert.deepEqual(params.source, expected);
      assert.equal(params.fileType, fileType);
      assert.equal(params.content, opts.text);
      assert.equal(params.fileName, method === 'sendFile' ? opts.fileName : undefined);
      assert.deepEqual(params.messageReference, messageReference);
      assert.deepEqual(params.target, events.length || !msgId ? target : { ...target, msgId });
      events.push('send');
      if (scenario === 'reject') throw rejected;
      if (scenario === 'unknown') throw unknown;
      if (scenario === 'retryFailure' && !params.target.msgId) throw unknown;
      if (params.target.msgId && ['dead', 'passiveOnly', 'retryFailure'].includes(scenario)) throw dead;
      return { message };
    };
    const result = gw[method](target, source, opts);
    const success = ['success', 'proactive', 'dead'].includes(scenario);
    const retry = scenario === 'dead' || scenario === 'retryFailure';
    if (success) assert.equal(await result, message);
    else await assert.rejects(result, (e) => e === (scenario === 'reject' ? rejected : opts.passiveOnly ? dead : unknown));
    assert.deepEqual(events, [
      'send', ...(!success || retry ? ['rollback'] : []),
      ...(retry ? ['send'] : []), ...(success ? ['typing'] : []),
    ], accountId);
    assert.equal(getProactiveUsage(accountId).count, Number(retry || !msgId));
  }
}
console.log('Gateway media: 4 methods × 7 scenarios passed');
