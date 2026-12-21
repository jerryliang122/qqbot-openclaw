// Real pinned dispatcher, synthetic resolver. Tests routing, not provider emission.
// A block may queue before transport starts. Only its ordering relative to final is guaranteed.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'qqbot-commentary-'));
process.env.OPENCLAW_HOME = dir;
process.env.OPENCLAW_STATE_DIR = dir;
process.env.OPENCLAW_CONFIG_PATH = join(dir, 'openclaw.json');
const { dispatchReplyWithBufferedBlockDispatcher, finalizeInboundContext } =
  await import('openclaw/plugin-sdk/reply-runtime');
for (const lane of ['payload', 'item', 'off', 'progress']) {
  const enabled = lane !== 'off';
  const events: string[] = [];
  await dispatchReplyWithBufferedBlockDispatcher({
    ctx: finalizeInboundContext({
      Body: 'test', From: 'qqbot:probe', To: 'qqbot:bot', ChatType: 'direct',
      SessionKey: 'agent:main:qqbot:direct:probe' + lane, Provider: 'qqbot',
      MessageSid: 'probe-' + lane,
    }),
    cfg: { plugins: { enabled: false }, agents: { defaults: { verboseDefault: 'off' } } },
    replyOptions: {
      disableBlockStreaming: true,
      progressPreambleEnabled: true,
      ...(lane === 'progress' ? {
        suppressDefaultToolProgressMessages: true,
        preserveProgressCallbackStartOrder: true,
      } : { commentaryProgressEnabled: true }),
      commentaryPayloadsEnabled: enabled,
      ...(lane === 'progress' ? {} : { shouldDeliverCommentaryPayloads: () => lane === 'payload' }),
      onItemEvent: item => { events.push('item:' + item.phase); },
    },
    dispatcherOptions: {
      deliver: async (payload, info) => {
        events.push([info.kind, payload.isCommentary ? 'commentary' : 'body', payload.text].join(':'));
      },
    },
    replyResolver: async (_, opts) => {
      events.push('start');
      await opts?.onItemEvent?.({ kind: 'preamble', phase: 'end', progressText: 'before' });
      await opts?.onBlockReply?.({ text: 'before', isCommentary: true });
      events.push('tool');
      await opts?.onBlockReply?.({ text: 'before', isCommentary: true });
      return { text: 'after' };
    },
  });
  assert.equal(events[0], 'start');
  assert.equal(events.at(-1), 'final:body:after');
  assert.deepEqual(events.filter(event => event !== 'tool'), [
    'start',
    ...(lane === 'progress' ? ['item:end'] : []),
    ...(lane === 'payload' || lane === 'progress' ? Array(2).fill('block:commentary:before') : []),
    'final:body:after',
  ]);
}
