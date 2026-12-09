import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SwapoutSyncResult } from '../src/core/fleet/swapout-sync.js';
import {
  appendSwapoutPass,
  appendSwapoutPassError,
  swapoutPassJournalPath,
  SWAPOUT_PASS_JOURNAL_RELATIVE,
  SWAPOUT_SAMPLE_STALE_MS,
} from '../src/core/improve/swapout-pass-journal.js';

let dir = '';
let journalPath = '';

/** Fixed pass clock; fixture sample timestamps are ISO-8601 UTC like the writer's. */
const PASS_NOW = new Date('2026-12-01T10:00:00.000Z');
const FRESH_SAMPLE = '2026-12-01T09:59:00.000Z';
const STALE_SAMPLE = new Date(PASS_NOW.getTime() - SWAPOUT_SAMPLE_STALE_MS - 60_000).toISOString();

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'phm-swapout-journal-'));
  journalPath = join(dir, 'metrics', 'improve-swapout-sync.jsonl');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function pass(over: Partial<SwapoutSyncResult> = {}): SwapoutSyncResult {
  return {
    state: 'ok',
    memstatState: 'healthy',
    ledgerState: 'read',
    ledgerTruncated: false,
    sampledAt: FRESH_SAMPLE,
    appended: 1,
    duplicate: false,
    ...over,
  };
}

const at = () => ({ journalPath, now: PASS_NOW });

async function rows(): Promise<Array<Record<string, unknown>>> {
  return (await readFile(journalPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('appendSwapoutPass', () => {
  it('journals a healthy pass as an ok heartbeat row with tallies and source states', async () => {
    appendSwapoutPass(pass(), at());
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: PASS_NOW.toISOString(), state: 'ok',
      signals: [],
    });
    expect(row!['detail']).toContain('state=ok');
    expect(row!['detail']).toContain('memstat=healthy');
    expect(row!['detail']).toContain('ledger=read');
    expect(row!['detail']).toContain('sampledAt=2026-12-01T09:59:00.000Z');
    expect(row!['detail']).toContain('appended=1');
  });

  it('marks a truncated ledger tail in the detail without signalling it', async () => {
    appendSwapoutPass(pass({ ledgerTruncated: true, appended: 0, duplicate: true }), at());
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('ledger=read+T');
    expect(row!['detail']).toContain('dup=true');
  });

  it('signals a missing or degraded memstat read on a no-sample pass', async () => {
    for (const state of ['missing', 'degraded'] as const) {
      await rm(journalPath, { force: true });
      appendSwapoutPass(pass({
        state: 'no-sample', memstatState: state,
        ledgerState: 'not-read', sampledAt: null, appended: 0,
      }), at());
      const [row] = await rows();
      expect(row).toMatchObject({ state: 'degraded' });
      expect(row!['signals']).toEqual([`src-memstat-${state}`]);
      expect(row!['detail']).toContain(`memstat=${state}`);
    }
  });

  it('signals a healthy memstat document that carried no usable measurement', async () => {
    appendSwapoutPass(pass({
      state: 'no-sample', memstatState: 'healthy',
      ledgerState: 'not-read', sampledAt: null, appended: 0,
    }), at());
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['memstat-no-measurement'] });
    expect(row!['detail']).toContain('state=no-sample');
  });

  it('does not label a parsed-but-aborted no-sample pass as missing a measurement', async () => {
    // The sync's only other no-sample+healthy shape: a valid sample was
    // parsed but the pass aborted before the append — no measurement
    // problem, so no memstat signal (the daemon never journals it anyway).
    appendSwapoutPass(pass({
      state: 'no-sample', memstatState: 'healthy',
      ledgerState: 'not-read', appended: 0,
    }), at());
    const [row] = await rows();
    expect(row!['signals']).not.toContain('memstat-no-measurement');
  });

  it('signals every unreadable dedup-ledger state that blocks the append', async () => {
    for (const state of ['unreadable', 'not-file'] as const) {
      await rm(journalPath, { force: true });
      appendSwapoutPass(pass({
        state: 'ledger-blocked', ledgerState: state, appended: 0,
      }), at());
      const [row] = await rows();
      expect(row).toMatchObject({ state: 'degraded' });
      expect(row!['signals']).toEqual([`src-ledger-${state}`]);
      expect(row!['detail']).toContain(`ledger=${state}`);
    }
  });

  it('signals a blocked pass whose ledger read state went unreported', async () => {
    appendSwapoutPass(pass({
      state: 'ledger-blocked', ledgerState: 'not-read', appended: 0,
    }), at());
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['ledger-blocked'] });
    expect(row!['detail']).toContain('ledger=not-read');
  });

  it('does not signal a clean first-run ledger on a completed pass', async () => {
    appendSwapoutPass(pass({ ledgerState: 'missing' }), at());
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('ledger=missing');
  });

  it('signals sample-stale only when the recorded timestamp is past the bound', async () => {
    appendSwapoutPass(pass({ sampledAt: STALE_SAMPLE, appended: 0, duplicate: true }), at());
    let [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded' });
    expect(row!['signals']).toContain('sample-stale');

    // A fresh sample on the same pass shape stays clean.
    await rm(journalPath, { force: true });
    appendSwapoutPass(pass({ sampledAt: FRESH_SAMPLE, appended: 0, duplicate: true }), at());
    [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });

    // Exactly at the bound is not yet stale.
    await rm(journalPath, { force: true });
    const atBound = new Date(PASS_NOW.getTime() - SWAPOUT_SAMPLE_STALE_MS).toISOString();
    appendSwapoutPass(pass({ sampledAt: atBound }), at());
    [row] = await rows();
    expect(row!['signals']).not.toContain('sample-stale');
  });

  it('signals sample-stale on a ledger-blocked pass alongside the ledger signal', async () => {
    appendSwapoutPass(pass({
      state: 'ledger-blocked', ledgerState: 'unreadable',
      sampledAt: STALE_SAMPLE, appended: 0,
    }), at());
    const [row] = await rows();
    expect(row!['signals']).toEqual(['src-ledger-unreadable', 'sample-stale']);
  });

  it('journals a reported error as an error row without zeroed tallies', async () => {
    appendSwapoutPass(pass({
      state: 'error',
      error: 'swapout-rate append failed: EACCES',
      memstatState: 'missing' as SwapoutSyncResult['memstatState'],
      ledgerState: 'not-read', sampledAt: null, appended: 0,
    }), at());
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'error', signals: ['pass-error'] });
    expect(row!['detail']).toContain('swapout-rate append failed');
    expect(row!['detail']).not.toContain('appended=0');
    expect(row!['detail']).not.toContain('memstat=');
  });

  it('scrubs and caps the detail line', async () => {
    const token = '123456789:AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHJ';
    appendSwapoutPass(pass({ state: 'error', error: `saw ${token}` }), at());
    const [row] = await rows();
    expect(row!['detail']).not.toContain(token);
    expect(row!['detail']).toContain('[REDACTED]');
  });
});

describe('appendSwapoutPassError', () => {
  it('journals a thrown pass as an error row with pass-error', async () => {
    appendSwapoutPassError('module blew up: nope', at());
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: PASS_NOW.toISOString(), state: 'error',
      signals: ['pass-error'],
    });
    expect(row!['detail']).toContain('module blew up');
  });
});

describe('swapoutPassJournalPath', () => {
  it('resolves under the runs dir metrics path', () => {
    expect(swapoutPassJournalPath('/tmp/runs')).toBe(join('/tmp/runs', SWAPOUT_PASS_JOURNAL_RELATIVE));
  });
});
