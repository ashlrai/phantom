/* global Buffer */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { hashParts, proveReuse, receiptFor } from '../scripts/ci-green-reuse.mjs';

test('a matching receipt proves reuse and every other receipt is a miss', () => {
  const hash = hashParts(['typecheck', 'abc']);
  const job = 'typecheck-backend';
  assert.equal(proveReuse(receiptFor(job, hash), job, hash), true);
  assert.equal(proveReuse('', job, hash), false);
  assert.equal(proveReuse('{}', job, hash), false);
  assert.equal(proveReuse(receiptFor(job, hash), 'typecheck-web', hash), false);
  assert.equal(proveReuse(receiptFor(job, hash), job, hashParts(['other'])), false);
  assert.equal(proveReuse(receiptFor(job, hash).replace('success', 'failure'), job, hash), false);
  const extra = JSON.parse(receiptFor(job, hash));
  extra.note = 'forged';
  assert.equal(proveReuse(JSON.stringify(extra), job, hash), false);
  assert.equal(proveReuse(receiptFor(job, hash), job, 'not-a-hash'), false);
});

test('hash parts change when any input changes and ignore part boundaries', () => {
  assert.equal(hashParts(['ab', 'c']), hashParts(['ab', 'c']));
  assert.notEqual(hashParts(['ab', 'c']), hashParts(['a', 'bc']));
  assert.notEqual(hashParts(['a']), hashParts(['a', '']));
});

test('hash parts match per-part framing across Buffers, UTF-8 multibyte text, and large chunk flushes', () => {
  const reference = (parts) => {
    const hash = createHash('sha256');
    for (const part of parts) {
      const buf = Buffer.isBuffer(part) ? part : Buffer.from(String(part));
      hash.update(String(buf.length));
      hash.update('\0');
      hash.update(buf);
      hash.update('\0');
    }
    return hash.digest('hex');
  };
  const many = Array.from({ length: 1500 }, (_, i) => `${'a'.repeat(40)} src/dir/file-${i}-é.ts`);
  const parts = ['fast-tests', Buffer.from('{"tests":["a.test.ts"]}\n'), ...many, Buffer.from([0x00, 0xff, 0x10]), 'tail-日本語'];
  assert.equal(hashParts(parts), reference(parts));
});
