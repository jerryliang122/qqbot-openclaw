import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import seconds from './test-seconds.json' with { type: 'json' };

// Rounded file durations from Actions run 52425823118. New files get the median.
export function plan(files, count) {
  const weight = file => seconds[file] ?? 8;
  const shards = Array.from({ length: count }, () => ({ files: [], seconds: 0 }));
  for (const file of files.toSorted((a, b) => weight(b) - weight(a) || a.localeCompare(b, 'en'))) {
    const next = shards.reduce((a, b) => a.seconds <= b.seconds ? a : b);
    next.files.push(file);
    next.seconds += weight(file);
  }
  return shards;
}

if (import.meta.main) {
  const [index, count] = process.argv.slice(2).map(Number);
  const files = readdirSync('tests').filter(f => f.endsWith('.test.ts'));
  if (!Number.isInteger(count) || count < 1 || count > files.length ||
      !Number.isInteger(index) || index < 0 || index >= count) {
    throw new Error('Expected a zero-based shard index and a valid shard count');
  }
  const shard = plan(files, count)[index];
  console.log(`Shard ${index + 1}/${count}: ${shard.files.length} files, estimated ${shard.seconds}s`);
  for (const file of shard.files) {
    const path = 'tests/' + file;
    console.log('::group::' + path);
    const result = spawnSync(resolve('node_modules/.bin/tsx'), [path], { stdio: 'inherit' });
    if (result.status !== 0) {
      console.error(`::error file=${path}::${result.error ?? result.signal ?? 'test failed'}`);
      process.exitCode = 1;
    }
    console.log('::endgroup::');
  }
}
