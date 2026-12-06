import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const m = await import('./src/features/proactive.ts');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbg-'));
m.setKnownUsersStorageDirForTest(tmpDir);
const base = Date.now() - 60_000;
for (let i = 0; i < 5200; i++) {
  m.recordKnownUser({ type: 'c2c', openid: `user-${i}`, accountId: 'default', lastInteractionAt: base + i });
}
const before = m.listKnownUsers({});
console.log('count before flush', before.length);
console.log('has newest', before.some(u => u.openid === 'user-5199'));
console.log('min/max last', Math.min(...before.map(u=>u.lastInteractionAt)), Math.max(...before.map(u=>u.lastInteractionAt)));
await m.flushKnownUsers();
const after = m.listKnownUsers({});
console.log('count after flush', after.length);
console.log('has newest', after.some(u => u.openid === 'user-5199'));
