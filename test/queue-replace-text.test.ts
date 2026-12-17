import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { replaceQueueText, replaceQueueTextPortable } from '../src/core/queue/dedupe.js';
import { lockfileReady } from '../src/core/queue/order.js';

// replaceQueueText is python3 + fcntl on POSIX and the portable exclusive-lockfile
// path on Windows; the same contract is asserted through both entry points, so the
// native Windows leg runs the real Windows implementation.
let dir = '';
let queue = '';
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'queue-replace-')); queue = join(dir, 'router-queue.md'); writeFileSync(queue, '# Router queue\n- CLAIMED 09:15 a RQ-ONE (P1): one.\n'); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const leftovers = () => readdirSync(dir).filter(name => name !== 'router-queue.md');

for (const [name, swap] of [['replaceQueueText', replaceQueueText], ['replaceQueueTextPortable', replaceQueueTextPortable]] as const) {
  describe(name, () => {
    it('swaps the queue text when it still equals the snapshot, leaving no lock or temp file', () => {
      const before = readFileSync(queue, 'utf8');
      swap(queue, before, before.replace('CLAIMED', 'DROPPED'));
      expect(readFileSync(queue, 'utf8')).toBe('# Router queue\n- DROPPED 09:15 a RQ-ONE (P1): one.\n');
      expect(leftovers().filter(file => file.endsWith('.tmp') || file.endsWith('.writer-lock'))).toEqual([]);
    });
    it('refuses a changed snapshot and keeps the file byte for byte', () => {
      expect(() => swap(queue, '# stale\n', 'x')).toThrow();
      expect(readFileSync(queue, 'utf8')).toBe('# Router queue\n- CLAIMED 09:15 a RQ-ONE (P1): one.\n');
    });
    it('refuses a path that is not a regular file', () => {
      const link = join(dir, 'link.md'); mkdirSync(join(dir, 'sub'));
      expect(() => swap(join(dir, 'sub'), '', 'x')).toThrow();
      try { symlinkSync(queue, link); expect(() => swap(link, readFileSync(queue, 'utf8'), 'x')).toThrow(); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error; }
    });
  });
}

describe('replaceQueueTextPortable lock', () => {
  it('breaks a stale writer lock and proceeds', () => {
    const lock = join(dir, 'router-queue.md.writer-lock'); writeFileSync(lock, '');
    const old = new Date(Date.now() - 120_000); utimesSync(lock, old, old);
    const before = readFileSync(queue, 'utf8');
    replaceQueueTextPortable(queue, before, 'after\n');
    expect(readFileSync(queue, 'utf8')).toBe('after\n');
    expect(leftovers()).toEqual([]);
  });
  it('waits out a live writer lock and then fails closed without touching the file', () => {
    const lock = join(dir, 'router-queue.md.writer-lock'); writeFileSync(lock, '');
    const started = Date.now();
    expect(() => replaceQueueTextPortable(queue, readFileSync(queue, 'utf8'), 'after\n')).toThrow(/locked|changed/);
    expect(Date.now() - started).toBeGreaterThanOrEqual(4000);
    expect(readFileSync(queue, 'utf8')).toBe('# Router queue\n- CLAIMED 09:15 a RQ-ONE (P1): one.\n');
    expect(leftovers()).toEqual(['router-queue.md.writer-lock']);
  }, 15_000);
});

describe('lockfileReady', () => {
  it('takes and releases ready.lock.node, waits for a holder, and breaks a stale lock', async () => {
    const path = join(dir, 'ready.lock.node');
    const first = await lockfileReady(dir);
    expect(first.quiet).toBe(true);
    expect(readdirSync(dir)).toContain('ready.lock.node');
    setTimeout(() => { void first.release(); }, 150);
    const started = Date.now();
    const second = await lockfileReady(dir);
    expect(Date.now() - started).toBeGreaterThanOrEqual(100);
    await second.release();
    expect(readdirSync(dir)).not.toContain('ready.lock.node');
    writeFileSync(path, '');
    const old = new Date(Date.now() - 120_000); utimesSync(path, old, old);
    await (await lockfileReady(dir)).release();
    expect(readdirSync(dir)).not.toContain('ready.lock.node');
  });
  it('reports queue-missing when the queue directory is gone', async () => {
    await expect(lockfileReady(join(dir, 'nope'))).rejects.toMatchObject({ code: 'queue-missing' });
  });
});
