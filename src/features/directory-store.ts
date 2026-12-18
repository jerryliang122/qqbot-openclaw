import { cleanDisplayName } from '../utils/display-name.js';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import type { Middleware } from '@tencent-connect/qqbot-nodejs';
import type { ResolvedQQBotAccount } from '../types.js';
import { sharedState } from '../utils/shared-state.js';
import { createPluginLogger } from '../utils/plugin-logger.js';

type Account = Pick<ResolvedQQBotAccount, 'accountId' | 'appId'>;
type Contact = { id: string; name?: string; lastSeen: number } & (
  | { kind: 'c2c' | 'group' }
  | { kind: 'member'; groupId: string; card?: string }
);

const TTL = 30 * 86_400_000;
const LIMIT = 5000;
const log = createPluginLogger({ prefix: '[directory]' });
const stores = sharedState('directory.stores', () => new Map<string, DirectoryStore>());

function validId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,256}$/.test(value);
}

function key(row: Contact): string {
  return JSON.stringify([row.kind, row.kind === 'member' ? row.groupId : null, row.id]);
}

// 只投影允许持久化的字段，磁盘内容也按相同规则校验。
function parse(value: unknown, now: number): Contact | undefined {
  if (!value || typeof value !== 'object') return;
  const v = value as Record<string, unknown>;
  const { kind, id, groupId, lastSeen } = v;
  if (!validId(id) || typeof lastSeen !== 'number' || !Number.isSafeInteger(lastSeen)
    || lastSeen > now || now - lastSeen >= TTL) return;
  const name = cleanDisplayName(v.name);
  if (kind === 'member' && validId(groupId)) return { kind, id, groupId, name, card: cleanDisplayName(v.card), lastSeen };
  if (kind === 'group' || kind === 'c2c') return { kind, id, name, lastSeen };
}

// 单进程单写者。冷启动期间先收集消息，首次读取或冲刷时再与磁盘合并。
export class DirectoryStore {
  private rows = new Map<string, Contact>();
  private loaded = false;
  private unavailable = new Set<string>();
  private timer?: NodeJS.Timeout;
  private chain = Promise.resolve();
  private dirty = false;
  private failures = 0;

  constructor(private readonly file: string) {}

  isUnavailable(kind: 'c2c' | 'group', id: string): boolean {
    return this.unavailable.has(kind + ':' + id);
  }

  async invalidate(kind: 'c2c' | 'group', id: string): Promise<void> {
    const token = kind + ':' + id;
    this.unavailable.add(token);
    if (this.unavailable.size > LIMIT) this.unavailable.delete(this.unavailable.values().next().value!);
    // 先合并尚未加载的磁盘记录，删除与快照读取共用串行队列。
    const remove = this.chain.then(async () => {
      await this.load();
      if (!this.unavailable.has(token)) return;
      for (const [k, row] of this.rows) {
        if ((row.kind === kind && row.id === id)
          || (kind === 'group' && row.kind === 'member' && row.groupId === id)) {
          this.rows.delete(k);
          this.dirty = true;
        }
      }
    });
    this.chain = remove.catch(() => log.warn('Failed to invalidate directory contact'));
    await this.chain;
    if (this.dirty) await this.flush();
  }

  private put(row: Contact) {
    const id = key(row);
    const previous = this.rows.get(id);
    if (previous && previous.lastSeen > row.lastSeen) return;
    if (row.kind === 'group' && !row.name && previous && row.lastSeen - previous.lastSeen < TTL) row.name = previous.name;
    this.rows.delete(id);
    this.rows.set(id, row);
    if (this.rows.size > LIMIT) this.rows.delete(this.rows.keys().next().value!);
  }

  record(row: Contact) {
    const contact = parse(row, Date.now());
    if (!contact) return;
    if (contact.kind !== 'member') this.unavailable.delete(contact.kind + ':' + contact.id);
    this.put(contact);
    this.dirty = true;
    if (this.failures >= 3) this.failures = 0;
    this.schedule();
  }

  updateGroupName(groupId: string, name: string) {
    const row = this.rows.get(key({ kind: 'group', id: groupId, lastSeen: 0 }));
    if (row && row.name !== name) {
      row.name = name;
      this.dirty = true;
      this.schedule();
    }
  }

  private schedule() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, 5000 * 2 ** this.failures);
    this.timer.unref();
  }

  private async load() {
    if (this.loaded) return;
    let data: unknown = [];
    try {
      data = JSON.parse(await readFile(this.file, 'utf8'));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    if (!Array.isArray(data)) throw new Error('Invalid directory snapshot');
    const now = Date.now();
    const disk = data.map(v => parse(v, now)).filter((v): v is Contact => !!v);
    if (disk.length !== data.length || disk.length > LIMIT) this.dirty = true;
    const pending = this.rows;
    this.rows = new Map();
    for (const row of disk.sort((a, b) => a.lastSeen - b.lastSeen)) this.put(row);
    for (const row of pending.values()) this.put(row);
    this.loaded = true;
  }

  private prune() {
    const cutoff = Date.now() - TTL;
    for (const [id, row] of this.rows) {
      if (row.lastSeen <= cutoff) {
        this.rows.delete(id);
        this.dirty = true;
      }
    }
  }

  async snapshot(readOnly = false): Promise<Contact[]> {
    const read = this.chain.then(async () => {
      await this.load();
      this.prune();
      if (this.dirty && !readOnly) this.schedule();
      return Array.from(this.rows.values(), row => ({ ...row }));
    });
    this.chain = read.then(() => {}, () => {});
    return read;
  }

  flush(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.chain = this.chain.then(async () => {
      if (!this.dirty) return;
      await this.load();
      this.prune();
      await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const tmp = this.file + '.' + randomUUID() + '.tmp';
      // 在第一个写盘 await 前清标志，写入途中到达的消息会再次标脏。
      this.dirty = false;
      try {
        await writeFile(tmp, JSON.stringify([...this.rows.values()]), { flag: 'wx', mode: 0o600 });
        await rename(tmp, this.file);
        this.failures = 0;
      } catch (err) {
        await unlink(tmp).catch(() => {});
        throw err;
      }
    }).catch(() => {
      this.dirty = true;
      log.warn('Directory sync failed; retaining pending contacts');
      if (this.failures < 3) {
        this.failures++;
        this.schedule();
      }
    });
    return this.chain;
  }
}

function directoryFile(account: Account): string {
  const hash = createHash('sha256').update(JSON.stringify([account.accountId, account.appId])).digest('hex');
  return path.join(homedir(), '.openclaw', 'qqbot', 'data', 'directory', hash + '.json');
}

// 网关内读取尚未写盘的记录。独立 CLI 每次重新读盘，不注册写者或安排清理写回。
export function readDirectory(account: Account): Promise<Contact[]> {
  const file = directoryFile(account);
  return (stores.get(file) ?? new DirectoryStore(file)).snapshot(true);
}

export function directoryFor(account: Account): DirectoryStore {
  const file = directoryFile(account);
  let store = stores.get(file);
  if (!store) {
    store = new DirectoryStore(file);
    stores.set(file, store);
  }
  return store;
}

export async function flushDirectories(): Promise<void> {
  await Promise.all(Array.from(stores.values(), store => store.flush()));
}

export function observeContacts(store: DirectoryStore): Middleware {
  return async (ctx, next) => {
    const msg = ctx.message;
    const author = (msg.raw as { author?: { username?: unknown; member_nickname?: unknown } } | undefined)?.author;
    const name = cleanDisplayName(author?.username) ?? cleanDisplayName(msg.senderName);
    const lastSeen = Date.now();
    if (msg.kind === 'c2c') {
      store.record({ kind: 'c2c', id: msg.senderId, name, lastSeen });
    } else if (msg.kind === 'group' && validId(msg.groupOpenid)) {
      const groupId = msg.groupOpenid;
      store.record({ kind: 'member', id: msg.senderId, groupId, name, card: cleanDisplayName(author?.member_nickname), lastSeen });
      store.record({ kind: 'group', id: groupId, lastSeen });
    }
    await next();
  };
}
