/**
 * Devin review-signal journal writer (src/core/devin/review-signal.ts) —
 * recordDevinReviewSignal appends one bounded row per merge-autopilot
 * fleetDevinReview observation with the merge-state producer attribution.
 *
 * Hermetic: every call passes an explicit journalPath under a temp dir —
 * no HOME/ASHLR_HOME reliance, no network, no config.
 */
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { recordDevinReviewSignal, reviewSignalJournalPath, type DevinReviewSignalInput } from '../src/core/devin/review-signal.js';
import { REVIEW_SIGNAL_JOURNAL_MAX_BYTES } from '../src/core/devin/store.js';
import type { DevinReviewSignal } from '../src/core/devin/pr-review.js';
import type { LandingProducer } from '../src/core/fleet/fleet-types.js';

const NOW = new Date('2026-11-23T12:00:00.000Z');
const SHA = 'a'.repeat(40);

const producer: LandingProducer = { engine: 'grok-cli', model: 'grok-4', family: 'xai', seatId: 'seat-7' };

function input(over: Partial<DevinReviewSignalInput> = {}, signal: Partial<DevinReviewSignal> = {}): DevinReviewSignalInput {
  return {
    repo: 'ashlrai/phantom',
    number: 42,
    headSha: SHA,
    signal: { state: 'triggered', findings: { count: 7, items: [{ path: 'x.ts', line: 1, body: 'secret-ish body' }] }, ...signal } as DevinReviewSignal,
    producer,
    ...over,
  };
}

describe('recordDevinReviewSignal', () => {
  let dir: string;
  let journal: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'review-signal-'));
    journal = join(dir, 'review-signals.jsonl');
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('appends one contract row with findings count and producer attribution', async () => {
    expect(recordDevinReviewSignal(input(), { journalPath: journal, now: NOW })).toBe(true);
    const rows = (await readFile(journal, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      v: 1,
      at: NOW.toISOString(),
      repo: 'ashlrai/phantom',
      number: 42,
      headSha: SHA,
      key: 'ashlrai/phantom#42@' + 'a'.repeat(40),
      state: 'triggered',
      findingsCount: 7,
      findingsSampled: 1,
      engine: 'grok-cli',
      model: 'grok-4',
      family: 'xai',
      seatId: 'seat-7',
    });
    // Finding bodies/paths are untrusted text — never journaled.
    expect(JSON.stringify(rows[0])).not.toContain('secret-ish body');
    expect(rows[0]).not.toHaveProperty('reason');
  });

  it('journals refused rows with reason and null findings', async () => {
    expect(recordDevinReviewSignal(
      input({}, { state: 'refused', reason: 'daily-cap', findings: undefined }),
      { journalPath: journal, now: NOW },
    )).toBe(true);
    const row = JSON.parse((await readFile(journal, 'utf8')).trim());
    expect(row).toMatchObject({ state: 'refused', reason: 'daily-cap', findingsCount: null, findingsSampled: 0 });
  });

  it('journals triggered rows whose findings fetch failed as null count', async () => {
    expect(recordDevinReviewSignal(
      input({}, { state: 'triggered', findings: null }),
      { journalPath: journal, now: NOW },
    )).toBe(true);
    const row = JSON.parse((await readFile(journal, 'utf8')).trim());
    expect(row).toMatchObject({ state: 'triggered', findingsCount: null, findingsSampled: 0 });
  });

  it('skips planned predictions and off-contract identities without writing', async () => {
    expect(recordDevinReviewSignal(input({}, { state: 'planned' }), { journalPath: journal, now: NOW })).toBe(false);
    expect(recordDevinReviewSignal(input({ repo: 'not a repo' }), { journalPath: journal, now: NOW })).toBe(false);
    expect(recordDevinReviewSignal(input({ number: 0 }), { journalPath: journal, now: NOW })).toBe(false);
    expect(recordDevinReviewSignal(input({ headSha: 'xyz' }), { journalPath: journal, now: NOW })).toBe(false);
    await expect(readFile(journal, 'utf8')).rejects.toThrow();
  });

  it('records a null producer as all-null attribution, never guessed', async () => {
    expect(recordDevinReviewSignal(input({ producer: null }), { journalPath: journal, now: NOW })).toBe(true);
    const row = JSON.parse((await readFile(journal, 'utf8')).trim());
    expect(row).toMatchObject({ engine: null, model: null, family: null, seatId: null });
  });

  it('drops over-long or control-bearing producer fields to null', async () => {
    const bad = { ...producer, engine: 'x'.repeat(121), model: 'bad\nengine', family: 'ok-family' };
    expect(recordDevinReviewSignal(input({ producer: bad }), { journalPath: journal, now: NOW })).toBe(true);
    const row = JSON.parse((await readFile(journal, 'utf8')).trim());
    expect(row).toMatchObject({ engine: null, model: null, family: 'ok-family' });
  });

  it('skips appends once the journal passes the soft bound', async () => {
    await mkdir(dir, { recursive: true });
    await writeFile(journal, '');
    const { truncate } = await import('node:fs/promises');
    await truncate(journal, REVIEW_SIGNAL_JOURNAL_MAX_BYTES + 1);
    expect(recordDevinReviewSignal(input(), { journalPath: journal, now: NOW })).toBe(false);
    expect((await readFile(journal)).length).toBe(REVIEW_SIGNAL_JOURNAL_MAX_BYTES + 1);
  });

  it('never throws — an unwritable path returns false', async () => {
    // A path under a regular file cannot be created.
    const blocker = join(dir, 'blocker');
    await writeFile(blocker, 'x');
    expect(recordDevinReviewSignal(input(), { journalPath: join(blocker, 'j.jsonl'), now: NOW })).toBe(false);
    // A missing parent is created.
    expect(recordDevinReviewSignal(input(), { journalPath: join(dir, 'nested', 'j.jsonl'), now: NOW })).toBe(true);
  });

  it('resolves the production path under devinHome', () => {
    expect(reviewSignalJournalPath()).toMatch(/devin[/\\]review-signals\.jsonl$/);
  });
});
