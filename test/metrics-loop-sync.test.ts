import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { HINTS_SCHEMA } from '../src/core/metrics/loop.js';
import type { LoopCollection, LoopWrites } from '../src/core/metrics/loop-collect.js';
import { LOOP_SYNC_MIN_AGE_MS, syncLoopReport } from '../src/core/metrics/loop-sync.js';

const T0 = Date.parse('2026-11-24T12:00:00Z');
const iso = (msAgo: number) => new Date(T0 - msAgo).toISOString();

const runs = () => mkdtempSync(join(tmpdir(), 'loop-sync-'));

function hints(dir: string, at: string, over: Record<string, unknown> = {}): void {
  mkdirSync(join(dir, 'metrics'), { recursive: true });
  writeFileSync(join(dir, 'metrics', 'selection-hints.json'),
    JSON.stringify({ schema: HINTS_SCHEMA, advisory: true, at, ...over }));
}

const collection = (at = iso(60_000)): LoopCollection =>
  ({ report: { at } }) as unknown as LoopCollection;

const writeOk = async (): Promise<LoopWrites> => ({ loop: '', hints: '', share: '', morning: '' });

describe('syncLoopReport', () => {
  it('skips collectLoop entirely while the hints stamp is fresh', async () => {
    const dir = runs();
    hints(dir, iso(60 * 60 * 1000)); // 1h old
    const collect = vi.fn(async () => collection());
    const write = vi.fn(writeOk);
    const res = await syncLoopReport({ runsDir: dir, collectLoop: collect, writeLoop: write, now: () => T0 });
    expect(res).toMatchObject({ intact: true, fresh: true, wrote: false });
    expect(res.hintsAt).toBe(iso(60 * 60 * 1000));
    expect(collect).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it('stays fresh just inside the refresh floor', async () => {
    const dir = runs();
    hints(dir, iso(LOOP_SYNC_MIN_AGE_MS - 60_000)); // 19h59m old — fresh
    const collect = vi.fn(async () => collection());
    const res = await syncLoopReport({ runsDir: dir, collectLoop: collect, writeLoop: writeOk, now: () => T0 });
    expect(res.fresh).toBe(true);
    expect(collect).not.toHaveBeenCalled();
  });

  it('collects and writes when the hints stamp is exactly at the refresh floor', async () => {
    const dir = runs();
    hints(dir, iso(LOOP_SYNC_MIN_AGE_MS)); // exactly 20h — stale
    const collect = vi.fn(async () => collection());
    const write = vi.fn(writeOk);
    const res = await syncLoopReport({ runsDir: dir, collectLoop: collect, writeLoop: write, now: () => T0 });
    expect(res).toMatchObject({ intact: true, fresh: false, wrote: true });
    expect(collect).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(1);
    expect(res.at).toBe(iso(60_000));
  });

  it('collects on a missing hints file and reports hintsAt null', async () => {
    const dir = runs();
    const collect = vi.fn(async () => collection());
    const res = await syncLoopReport({ runsDir: dir, collectLoop: collect, writeLoop: writeOk, now: () => T0 });
    expect(res).toMatchObject({ intact: true, fresh: false, wrote: true, hintsAt: null });
    expect(collect).toHaveBeenCalledTimes(1);
  });

  it('collects on a corrupt hints file', async () => {
    const dir = runs();
    mkdirSync(join(dir, 'metrics'), { recursive: true });
    writeFileSync(join(dir, 'metrics', 'selection-hints.json'), 'not json{');
    const collect = vi.fn(async () => collection());
    const res = await syncLoopReport({ runsDir: dir, collectLoop: collect, writeLoop: writeOk, now: () => T0 });
    expect(res.wrote).toBe(true);
    expect(res.hintsAt).toBeNull();
    expect(collect).toHaveBeenCalledTimes(1);
  });

  it('collects when the hints file carries a foreign schema or stamp', async () => {
    const dir = runs();
    hints(dir, iso(60_000), { schema: 'metrics.other.v1' });
    const collect = vi.fn(async () => collection());
    const res = await syncLoopReport({ runsDir: dir, collectLoop: collect, writeLoop: writeOk, now: () => T0 });
    expect(res.wrote).toBe(true);
    expect(collect).toHaveBeenCalledTimes(1);

    const dir2 = runs();
    hints(dir2, 'not-a-date');
    const collect2 = vi.fn(async () => collection());
    const res2 = await syncLoopReport({ runsDir: dir2, collectLoop: collect2, writeLoop: writeOk, now: () => T0 });
    expect(res2.wrote).toBe(true);
    expect(collect2).toHaveBeenCalledTimes(1);
  });

  it('never throws: a collect failure returns collect-failed and writes nothing', async () => {
    const dir = runs();
    hints(dir, iso(3 * 24 * 60 * 60 * 1000)); // 3 days — past even the consumer bound
    const write = vi.fn(writeOk);
    const res = await syncLoopReport({
      runsDir: dir,
      collectLoop: async () => { throw new Error('gh exploded'); },
      writeLoop: write,
      now: () => T0,
    });
    expect(res).toMatchObject({ intact: true, fresh: false, wrote: false, reason: 'collect-failed' });
    expect(write).not.toHaveBeenCalled();
  });

  it('never throws: a write failure returns write-failed after a successful collect', async () => {
    const dir = runs();
    const collect = vi.fn(async () => collection());
    const res = await syncLoopReport({
      runsDir: dir,
      collectLoop: collect,
      writeLoop: async () => { throw new Error('disk full'); },
      now: () => T0,
    });
    expect(res).toMatchObject({ intact: true, fresh: false, wrote: false, reason: 'write-failed' });
    expect(collect).toHaveBeenCalledTimes(1);
  });
});
