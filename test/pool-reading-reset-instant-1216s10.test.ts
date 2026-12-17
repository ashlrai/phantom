import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { showPoolReadings } from '../src/core/usage/pool-reading.js';

const NOW = 1_800_000_000;
let root = '';

afterEach(async () => {
  vi.useRealTimers();
  if (root) await rm(root, { recursive: true, force: true });
  root = '';
});

describe('pool reading reset instant validation', () => {
  it('keeps an out-of-range reset unknown while preserving valid measured evidence', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW * 1000);
    root = await mkdtemp(join(tmpdir(), 'pool-reading-reset-instant-'));
    const queue = join(root, 'queue');
    await mkdir(queue);
    const records = {
      expired: { pct: 80, ts: NOW - 10, reset_at: NOW - 1, src: 'fixture expired reset' },
      fractional: { pct: 10.5, ts: NOW - 20, reset_at: NOW + 100.25, src: 'fixture fractional reset' },
      fresh: { pct: 25, ts: NOW - 30, reset_at: NOW + 300, src: 'fixture future reset' },
      impossible: { pct: 5, ts: NOW - 1, reset_at: 1e20, src: 'fixture impossible reset' },
      zero: { pct: 0, ts: NOW - 1, reset_at: NOW + 1, src: 'fixture measured zero' },
    };
    const contents: Record<string, string> = {};
    for (const [pool, record] of Object.entries(records)) {
      contents[pool] = JSON.stringify(record);
      await writeFile(join(queue, `${pool}-reading.json`), contents[pool]);
    }

    const result = await showPoolReadings(undefined, root);
    const byPool = Object.fromEntries(result.readings.map(view => [view.pool, view]));
    expect(result.staleAfterSeconds).toBe(28_800);
    expect(byPool.impossible).toEqual({
      pool: 'impossible', reading: null, ageSeconds: null, stale: true, error: 'Reading missing or invalid',
    });
    expect(byPool.fresh).toMatchObject({ reading: records.fresh, ageSeconds: 30, stale: false });
    expect(byPool.fractional).toMatchObject({ reading: records.fractional, ageSeconds: 20, stale: false });
    expect(byPool.expired).toMatchObject({ reading: records.expired, ageSeconds: 10, stale: true });
    expect(byPool.zero).toMatchObject({ reading: records.zero, ageSeconds: 1, stale: false });

    const single = await showPoolReadings('impossible', root);
    expect(single.readings).toEqual([byPool.impossible]);
    for (const [pool, content] of Object.entries(contents)) {
      expect(await readFile(join(queue, `${pool}-reading.json`), 'utf8')).toBe(content);
    }
  });
});
