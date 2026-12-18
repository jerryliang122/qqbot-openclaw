import type { StreamSession } from '@tencent-connect/qqbot-nodejs';

type PhysicalStream = Pick<StreamSession, 'update' | 'complete' | 'cancel'>;
interface Lane {
  tail: Promise<void>;
  seal?: () => Promise<void>;
}

// The SDK receives cumulative text. After a card only the unsent suffix
// belongs to the next physical stream. Match the controller's whitespace rule.
function suffix(full: string, sent: string): string {
  if (full.startsWith(sent)) return full.slice(sent.length);
  let i = 0;
  let j = 0;
  while (i < sent.length) {
    if (/\s/.test(sent[i]) && /\s/.test(full[j] ?? '')) {
      while (/\s/.test(sent[i] ?? '')) i++;
      while (/\s/.test(full[j] ?? '')) j++;
    } else if (sent[i++] !== full[j++]) {
      return full; // provider rewrote the segment
    }
  }
  return full.slice(j);
}

/** Per gateway (account), serialize only the same DM. QQ stops displaying
 * updates to an older stream as soon as a different message arrives. */
export class PrivateDelivery {
  private readonly lanes = new Map<string, Lane>();

  private enqueue<T>(peer: string, task: (lane: Lane) => Promise<T>): Promise<T> {
    const lane: Lane = this.lanes.get(peer) ?? { tail: Promise.resolve() };
    this.lanes.set(peer, lane);
    const result = lane.tail.then(() => task(lane));
    const cleanup = () => {
      if (lane.tail === tail && !lane.seal) this.lanes.delete(peer);
    };
    const tail = result.then(cleanup, cleanup);
    lane.tail = tail;
    return result;
  }

  send<T>(peer: string, send: () => Promise<T>) {
    return this.enqueue(peer, async lane => {
      await lane.seal?.();
      return send();
    });
  }

  stream(peer: string, open: () => StreamSession, onSealError: () => void): StreamSession {
    // Keep QQBotGateway.openStream's public SDK type and cancel() contract.
    // Capture the original methods (including the gateway's ref-index hooks)
    // before installing the logical stream on the first session.
    const handle = open();
    let initial: PhysicalStream | undefined = {
      update: handle.update.bind(handle),
      complete: handle.complete.bind(handle),
      cancel: handle.cancel.bind(handle),
    };
    let session: PhysicalStream | undefined;
    let sealed = '';
    let latest = '';
    let done = false;
    const finish = async (lane: Lane) => {
      const current = session;
      if (!current) return;
      // Detach before awaiting DONE. Even a failed DONE must never allow a
      // later update to target this message or block the next static send.
      session = undefined;
      lane.seal = undefined;
      sealed = latest;
      return current.complete();
    };
    const methods: PhysicalStream = {
      cancel: () => {
        done = true;
        initial?.cancel();
        initial = undefined;
        session?.cancel();
        void this.enqueue(peer, async lane => {
          if (session) {
            session = undefined;
            lane.seal = undefined;
          }
        });
      },
      update: full => this.enqueue(peer, async lane => {
        if (done) return;
        const text = suffix(full, sealed);
        if (!text) return;
        const first = !session;
        if (!session) {
          await lane.seal?.();
          if (done) return;
          session = initial ?? open();
          initial = undefined;
          lane.seal = async () => {
            try { await finish(lane); } catch { onSealError(); }
          };
        }
        try {
          await session.update(text);
          latest = full;
        } catch (error) {
          if (first || done) {
            // No acknowledged chunk: a DONE frame would resend rejected text.
            session.cancel();
            session = undefined;
            lane.seal = undefined;
          } else {
            await lane.seal?.();
          }
          throw error;
        }
      }),
      complete: () => this.enqueue(peer, async lane => {
        done = true;
        return finish(lane);
      }),
    };
    return Object.assign(handle, methods);
  }
}
