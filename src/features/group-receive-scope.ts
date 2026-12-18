import { clearTimeout, setTimeout } from 'node:timers';
// 每个网关独立持有。只缓存 QQ 是否确认全量接收，不推断管理员权限。
type Entry = { all: boolean; expires: number; pending?: Promise<boolean> };

export class GroupReceiveScope {
  private readonly entries = new Map<string, Entry>();
  private starts: number[] = [];

  constructor(
    private readonly get: (path: string) => Promise<unknown>,
    private readonly now = Date.now,
    private readonly timeoutMs = 1200,
  ) {}

  clear(): void {
    this.entries.clear();
  }

  // 事件可能重复、乱序。只失效，下一条已准入消息重新读取权威值。
  invalidate(data: unknown): void {
    const id = (data as { group_openid?: unknown } | null)?.group_openid;
    if (typeof id === 'string') this.entries.delete(id);
  }

  peek(id: string): boolean {
    const entry = this.entries.get(id);
    return !!entry?.all && entry.expires > this.now();
  }

  async receivesAll(id: string): Promise<boolean> {
    if (!/^[A-Za-z0-9_-]{1,256}$/.test(id)) return false;
    const now = this.now();
    const cached = this.entries.get(id);
    if (cached?.pending) return cached.pending;
    if (cached && cached.expires > now) return cached.all;

    // 滚动窗口留出平台 30 QPS 的余量，冷启动突发时不排队阻塞群消息。
    this.starts = this.starts.filter(t => t > now - 1000);
    if (this.starts.length >= 25) return false;
    this.starts.push(now);
    this.entries.delete(id);
    if (this.entries.size >= 2048) this.entries.delete(this.entries.keys().next().value!);
    const entry: Entry = { all: false, expires: 0 };
    this.entries.set(id, entry);
    entry.pending = this.fetch(id, entry);
    return entry.pending;
  }

  private async fetch(id: string, entry: Entry): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        Promise.resolve().then(() => this.get('/v2/groups/' + id + '/bot_state')),
        new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), this.timeoutMs); }),
      ]);
      // 变更事件或重连之前发出的请求不能重新打开门控。
      if (this.entries.get(id) !== entry) return false;
      const scope = (result as { recv_msg_setting?: unknown } | null)?.recv_msg_setting;
      entry.all = scope === 'all';
      if (entry.all || scope === 'only_mention' || scope === 'mention_and_context') {
        entry.expires = this.now() + 60_000;
      }
      return entry.all;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
      entry.pending = undefined;
      if (!entry.expires) entry.expires = this.now() + 30_000;
    }
  }
}
