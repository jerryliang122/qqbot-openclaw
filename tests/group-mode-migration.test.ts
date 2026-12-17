import assert from 'node:assert/strict';
import { migrateGroupModesOnStart } from '../src/gateway/group-mode-migration.js';

const channel = {
  groups: {
    '*': { requireMention: true, unmentionedInbound: 'user_request', historyLimit: 30 },
    room: { unmentionedInbound: 'room_event', prompt: 'keep' },
    mixed: { mode: 'mention', unmentionedInbound: 'room_event' },
  },
  accounts: {
    other: { groups: {
      '*': { unmentionedInbound: 'user_request' },
      always: { requireMention: false },
      legacy: { requireMention: false, unmentionedInbound: 'user_request' },
      named: { unmentionedInbound: 'room_event' },
    } },
    inherit: { defaultRequireMention: false, groups: {
      x: { requireMention: true }, y: { unmentionedInbound: 'room_event' },
    } },
  },
};
const snapshot = { channels: { qqbot: channel } } as any;
const disk = structuredClone(snapshot);
disk.channels.qqbot.groups.room.prompt = 'edited';
let writes = 0;
let warnings = 0;
const log = { info() {}, warn() { warnings++; } };
const persist = async (mutate: (draft: any) => unknown) => {
  await Promise.resolve();
  mutate(disk);
  writes++;
};
const start = () => migrateGroupModesOnStart(snapshot, persist, log);
await Promise.all([start(), start()]);
assert.equal(writes, 1);
const migrated = disk.channels.qqbot;
assert.deepEqual(migrated.groups['*'], { mode: 'mention', historyLimit: 30 });
assert.deepEqual(migrated.groups.room, { mode: 'room_event', prompt: 'edited' });
assert.deepEqual(migrated.groups.mixed, channel.groups.mixed);
assert.deepEqual(migrated.accounts.inherit, channel.accounts.inherit);
assert.deepEqual(migrated.accounts.other.groups, {
  ...channel.accounts.other.groups, named: { mode: 'room_event' },
});
assert.equal(channel.groups.room.unmentionedInbound, 'room_event');
await start();
assert.equal(migrateGroupModesOnStart(disk, persist, log), undefined);
assert.equal(writes, 1);
assert.equal(warnings, 0);
await migrateGroupModesOnStart(snapshot, async () => { throw new Error('read only'); }, log);
assert.equal(warnings, 1);
