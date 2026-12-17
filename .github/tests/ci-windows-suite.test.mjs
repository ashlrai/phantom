import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { affectedShardHasWork, fullShard, WINDOWS_FULL_SHARDS } from '../scripts/ci-windows-suite.mjs';

test('the full Windows suite is four non-empty shards of real files', () => {
  assert.equal(WINDOWS_FULL_SHARDS.length, 4);
  const seen = new Set();
  for (const shard of WINDOWS_FULL_SHARDS) {
    const files = shard.filter((entry) => entry.startsWith('test/'));
    assert.ok(files.length > 0);
    for (const file of files) {
      assert.equal(seen.has(file), false, file);
      seen.add(file);
      assert.equal(existsSync(file), true, file);
    }
  }
  assert.deepEqual(fullShard('1/4'), WINDOWS_FULL_SHARDS[0]);
  assert.deepEqual(fullShard('4/4'), WINDOWS_FULL_SHARDS[3]);
  assert.throws(() => fullShard('5/4'), /outside 1\.\.4/);
});

test('a pull request shard with no selected files does not install', () => {
  assert.equal(affectedShardHasWork({ mode: 'docs', tests: ['test/a.test.ts'], web: [], node: [] }, '1/2'), false);
  assert.equal(affectedShardHasWork({ mode: 'related', tests: [], web: [], node: [] }, '1/2'), false);
  assert.equal(affectedShardHasWork({ mode: 'related', tests: ['test/a.test.ts'], web: [], node: [] }, '1/2'), true);
  assert.equal(affectedShardHasWork({ mode: 'related', tests: ['test/a.test.ts'], web: [], node: [] }, '2/2'), false);
});
