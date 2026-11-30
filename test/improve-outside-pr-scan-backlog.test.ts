/**
 * outside-pr-scan-backlog — the outside-PR outcome journal's
 * fleet.outside-pr-scan.v1 coverage receipts folded into self-
 * improvement backlog items.
 *
 * Contract:
 *   - The sibling outside-pr feeds only quote the newest scan receipt
 *     inside prompts for cells that already cleared their bars; this
 *     feed reads the receipts themselves so degraded coverage and a
 *     stalled sync become work.
 *   - A degraded kind (sourceState != 'healthy', revertLedger
 *     'unreadable', per-repo hitLimit) emits only at
 *     OUTSIDE_PR_SCAN_RECURRING (3) adverse receipts inside the
 *     retained tail AND only while the newest receipt still carries
 *     it; 'missing' sourceState/revertLedger states are honest empty
 *     evidence, never adverse.
 *   - The newest receipt aging past OUTSIDE_PR_SCAN_STALE_HOURS emits
 *     one stale item — and only that item — gated on self-improvement
 *     being enabled with no unattended hold, mirroring the sibling
 *     cadence feed's deliberate-silence rule.
 *   - Items emit only for the fleet's own repository (the coverage
 *     machinery — sync, gh reads, revert ledger, fetch caps — lives
 *     in this repo); ids hash the signal kind (and repo for hit-limit
 *     cells) so refreshes re-derive the same id.
 *   - A missing journal or a journal with no scan receipts is a clean
 *     empty source; truncated tails and ignored lines make every
 *     receipt count a recorded floor ("at least").
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';
import {
  foldOutsidePrScanSignals,
  OUTSIDE_PR_SCAN_MAX_ITEMS,
  OUTSIDE_PR_SCAN_RECURRING,
  OUTSIDE_PR_SCAN_STALE_HOURS,
  outsidePrScanBacklogItems,
  type OutsidePrScanSignal,
} from '../src/core/improve/outside-pr-scan-backlog.js';
import {
  OUTSIDE_PR_OUTCOME_JOURNAL_NAME,
  OUTSIDE_PR_SCAN_SCHEMA,
  type OutsidePrScanJournalRow,
} from '../src/core/fleet/outside-pr-outcome-ledger.js';
import { discoverBacklog } from '../src/core/improve/discover.js';

const HOUR = 3_600_000;
const NOW_MS = Date.parse('2026-11-29T12:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();

const JOURNAL = join('metrics', OUTSIDE_PR_OUTCOME_JOURNAL_NAME);

/** One scan receipt in the writer's shape; overrides merge last. */
const scanRow = (atMs: number, over: Record<string, unknown> = {}): OutsidePrScanJournalRow => ({
  v: 1,
  kind: OUTSIDE_PR_SCAN_SCHEMA,
  at: iso(atMs),
  sourceState: 'healthy',
  windowDays: 30,
  since: iso(atMs - 30 * 24 * HOUR),
  revertLedger: 'read',
  repos: [{ repo: 'acme/widgets', state: 'healthy', listed: 5, hitLimit: false, prs: 2 }],
  ...over,
}) as OutsidePrScanJournalRow;

const scanLine = (atMs: number, over: Record<string, unknown> = {}): string =>
  JSON.stringify({ ...scanRow(atMs), ...over });

const kinds = (signals: readonly OutsidePrScanSignal[]): string[] => signals.map((s) => s.kind);

describe('foldOutsidePrScanSignals', () => {
  const opts = { nowMs: NOW_MS };

  it('emits nothing for an empty tail or all-healthy receipts', () => {
    expect(foldOutsidePrScanSignals([], opts)).toEqual([]);
    const scans = [0, 1, 2, 3].map((h) => scanRow(NOW_MS - h * HOUR));
    expect(foldOutsidePrScanSignals(scans, opts)).toEqual([]);
  });

  it('emits source-degraded only at the recurring bar with the newest receipt still adverse', () => {
    const degraded = { sourceState: 'degraded' as const };
    // Below the bar: two adverse receipts among healthy ones.
    expect(foldOutsidePrScanSignals([
      scanRow(NOW_MS - 4 * HOUR), scanRow(NOW_MS - 3 * HOUR, degraded),
      scanRow(NOW_MS - 2 * HOUR, degraded), scanRow(NOW_MS - HOUR),
    ], opts)).toEqual([]);
    // At the bar but the newest receipt recovered — the condition cleared.
    expect(foldOutsidePrScanSignals([
      scanRow(NOW_MS - 4 * HOUR, degraded), scanRow(NOW_MS - 3 * HOUR, degraded),
      scanRow(NOW_MS - 2 * HOUR, degraded), scanRow(NOW_MS - HOUR),
    ], opts)).toEqual([]);
    // Sustained and still standing.
    const signals = foldOutsidePrScanSignals([
      scanRow(NOW_MS - 5 * HOUR, degraded), scanRow(NOW_MS - 4 * HOUR, degraded),
      scanRow(NOW_MS - 3 * HOUR, degraded), scanRow(NOW_MS - HOUR, degraded),
    ], opts);
    expect(kinds(signals)).toEqual(['source-degraded']);
    expect(signals[0]).toMatchObject({ adverse: OUTSIDE_PR_SCAN_RECURRING + 1, receipts: 4, repo: null });
    expect(signals[0]!.newestSourceState).toBe('degraded');
  });

  it('emits revert-ledger-unreadable at the bar; missing ledger state is honest empty, not adverse', () => {
    const unreadable = { revertLedger: 'unreadable' as const };
    const signals = foldOutsidePrScanSignals([
      scanRow(NOW_MS - 4 * HOUR, unreadable), scanRow(NOW_MS - 3 * HOUR, unreadable),
      scanRow(NOW_MS - 2 * HOUR, unreadable), scanRow(NOW_MS - HOUR, unreadable),
    ], opts);
    expect(kinds(signals)).toEqual(['revert-ledger-unreadable']);
    expect(signals[0]!.adverse).toBe(4);
    // 'missing' is a genuine empty evidence set on a fresh install.
    const missing = { revertLedger: 'missing' as const };
    expect(foldOutsidePrScanSignals([
      scanRow(NOW_MS - 4 * HOUR, missing), scanRow(NOW_MS - 3 * HOUR, missing),
      scanRow(NOW_MS - 2 * HOUR, missing), scanRow(NOW_MS - HOUR, missing),
    ], opts)).toEqual([]);
  });

  it('emits repo-hit-limit per repo at the bar and only while the newest receipt still flags it', () => {
    const hit = (repo: string) => ({
      repos: [{ repo, state: 'healthy' as const, listed: 100, hitLimit: true, prs: 3 }],
    });
    // Two repos each below the bar; one repo sustained.
    const signals = foldOutsidePrScanSignals([
      scanRow(NOW_MS - 5 * HOUR, hit('acme/widgets')), scanRow(NOW_MS - 4 * HOUR, hit('acme/other')),
      scanRow(NOW_MS - 3 * HOUR, hit('acme/widgets')), scanRow(NOW_MS - 2 * HOUR, hit('acme/widgets')),
      scanRow(NOW_MS - HOUR, { repos: [
        { repo: 'acme/widgets', state: 'healthy' as const, listed: 100, hitLimit: true, prs: 3 },
        { repo: 'acme/other', state: 'healthy' as const, listed: 4, hitLimit: false, prs: 1 },
      ] }),
    ], opts);
    expect(kinds(signals)).toEqual(['repo-hit-limit']);
    expect(signals[0]).toMatchObject({ kind: 'repo-hit-limit', repo: 'acme/widgets', adverse: 4 });
    // A repo whose newest receipt stopped flagging it does not emit.
    expect(foldOutsidePrScanSignals([
      scanRow(NOW_MS - 3 * HOUR, hit('acme/widgets')), scanRow(NOW_MS - 2 * HOUR, hit('acme/widgets')),
      scanRow(NOW_MS - HOUR, hit('acme/widgets')),
      scanRow(NOW_MS - 30 * 60_000),
    ], opts)).toEqual([]);
  });

  it('emits only the stale signal once the newest receipt ages past the bound', () => {
    const degraded = { sourceState: 'degraded' as const };
    const signals = foldOutsidePrScanSignals([
      scanRow(NOW_MS - (OUTSIDE_PR_SCAN_STALE_HOURS + 2) * HOUR, degraded),
      scanRow(NOW_MS - (OUTSIDE_PR_SCAN_STALE_HOURS + 1) * HOUR, degraded),
      scanRow(NOW_MS - (OUTSIDE_PR_SCAN_STALE_HOURS + 1) * HOUR + 30 * 60_000, degraded),
    ], { ...opts, staleHours: OUTSIDE_PR_SCAN_STALE_HOURS });
    expect(kinds(signals)).toEqual(['stale']);
    expect(signals[0]!.ageMs).not.toBeNull();
    expect(signals[0]!.newestSourceState).toBe('degraded');
    // A custom bound moves the verdict.
    expect(foldOutsidePrScanSignals([
      scanRow(NOW_MS - 2 * HOUR), scanRow(NOW_MS - HOUR),
    ], { ...opts, staleHours: 30 })).toEqual([]);
  });

  it('never proves a stall from an unparseable or future-dated newest stamp', () => {
    expect(foldOutsidePrScanSignals([
      scanRow(NOW_MS - 2 * HOUR), { ...scanRow(NOW_MS - HOUR), at: 'not-a-date' } as OutsidePrScanJournalRow,
    ], opts)).toEqual([]);
    // Future-dated newest receipt reads fresh, not stalled.
    expect(foldOutsidePrScanSignals([
      scanRow(NOW_MS - 2 * HOUR), scanRow(NOW_MS + 48 * HOUR),
    ], opts)).toEqual([]);
  });
});

describe('outsidePrScanBacklogItems', () => {
  let directory: string;
  let runsDir: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'outside-pr-scan-'));
    runsDir = join(directory, 'runs');
    await mkdir(join(runsDir, 'metrics'), { recursive: true });
  });
  afterEach(async () => rm(directory, { recursive: true, force: true }));

  const writeJournal = async (lines: string[]): Promise<void> => {
    await writeFile(join(runsDir, JOURNAL), `${lines.join('\n')}\n`, { mode: 0o600 });
  };

  /** Three degraded receipts ending at the newest — the sustained case. */
  const degradedLines = (newestAtMs = NOW_MS - HOUR): string[] => [
    scanLine(NOW_MS - 4 * HOUR, { sourceState: 'degraded' }),
    scanLine(NOW_MS - 3 * HOUR, { sourceState: 'degraded' }),
    scanLine(NOW_MS - 2 * HOUR, { sourceState: 'degraded' }),
    scanLine(newestAtMs, { sourceState: 'degraded' }),
  ];

  it('emits nothing on a missing journal, a journal with no scan rows, or all-healthy coverage', async () => {
    expect(await outsidePrScanBacklogItems({ repo: 'ashlrai/phantom', runsDir: join(directory, 'absent'), now: new Date(NOW_MS) })).toEqual([]);
    // Outcome rows alone carry no coverage evidence.
    await writeJournal([JSON.stringify({ v: 1, kind: 'fleet.outside-pr-outcome.v1', at: iso(NOW_MS - HOUR) })]);
    expect(await outsidePrScanBacklogItems({ repo: 'ashlrai/phantom', runsDir, now: new Date(NOW_MS) })).toEqual([]);
    await writeJournal([scanLine(NOW_MS - 2 * HOUR), scanLine(NOW_MS - HOUR)]);
    expect(await outsidePrScanBacklogItems({ repo: 'ashlrai/phantom', runsDir, now: new Date(NOW_MS) })).toEqual([]);
  });

  it('emits one fleet-repo item for sustained degraded coverage', async () => {
    await writeJournal(degradedLines());
    const items = await outsidePrScanBacklogItems({ repo: 'ashlrai/phantom', runsDir, now: new Date(NOW_MS) });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ area: 'outside-prs', priority: 3, repo: 'ashlrai/phantom' });
    expect(item.id).toMatch(/^outside-pr-scan-[a-f0-9]{16}$/);
    expect(item.title).toContain('degraded coverage');
    expect(item.prompt).toContain("sourceState 'degraded'");
    expect(item.prompt).toContain('fleet.outside-pr-scan.v1');
    expect(item.prompt).toContain('syncOutsidePrOutcomes');
    // A refresh while the condition holds re-derives the same id.
    const again = await outsidePrScanBacklogItems({ repo: 'ashlrai/phantom', runsDir, now: new Date(NOW_MS + HOUR) });
    expect(again.map((i) => i.id)).toEqual([item.id]);
  });

  it('emits nothing for a non-fleet repository — the coverage machinery is this repo\'s', async () => {
    await writeJournal(degradedLines());
    const items = await outsidePrScanBacklogItems({ repo: 'acme/widgets', runsDir, now: new Date(NOW_MS) });
    expect(items).toEqual([]);
  });

  it('emits nothing below the recurring bar or once the newest receipt recovers', async () => {
    await writeJournal([
      scanLine(NOW_MS - 3 * HOUR, { sourceState: 'degraded' }),
      scanLine(NOW_MS - 2 * HOUR, { sourceState: 'degraded' }),
      scanLine(NOW_MS - HOUR),
    ]);
    expect(await outsidePrScanBacklogItems({ repo: 'ashlrai/phantom', runsDir, now: new Date(NOW_MS) })).toEqual([]);
  });

  it('emits the stale item only past the bound and only when enabled and unheld', async () => {
    const staleAt = NOW_MS - (OUTSIDE_PR_SCAN_STALE_HOURS + 2) * HOUR;
    await writeJournal([scanLine(staleAt), scanLine(staleAt + HOUR)]);
    const base = { repo: 'ashlrai/phantom', runsDir, now: new Date(NOW_MS) };
    // Fresh newest receipt — inside the bound.
    await writeJournal([scanLine(NOW_MS - HOUR)]);
    expect(await outsidePrScanBacklogItems({ ...base, enabled: () => true, held: () => false })).toEqual([]);
    // Stale but deliberately silenced.
    await writeJournal([scanLine(staleAt), scanLine(staleAt + HOUR)]);
    expect(await outsidePrScanBacklogItems({ ...base, enabled: () => false, held: () => false })).toEqual([]);
    expect(await outsidePrScanBacklogItems({ ...base, enabled: () => true, held: () => true })).toEqual([]);
    expect(await outsidePrScanBacklogItems({ ...base, enabled: () => true, held: async () => true })).toEqual([]);
    // Enabled and unheld: the stall becomes work.
    const items = await outsidePrScanBacklogItems({ ...base, enabled: () => true, held: () => false });
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toMatch(/^outside-pr-scan-[a-f0-9]{16}$/);
    expect(items[0]!.prompt).toContain('gone quiet');
    expect(items[0]!.prompt).toContain('CLOUD_IMPROVE_EVERY_MS');
  });

  it('emits the unreadable-ledger and hit-limit items for their own signals', async () => {
    const unreadable = { revertLedger: 'unreadable' };
    await writeJournal([
      scanLine(NOW_MS - 4 * HOUR, unreadable), scanLine(NOW_MS - 3 * HOUR, unreadable),
      scanLine(NOW_MS - 2 * HOUR, unreadable), scanLine(NOW_MS - HOUR, unreadable),
    ]);
    const ledgerItems = await outsidePrScanBacklogItems({ repo: 'ashlrai/phantom', runsDir, now: new Date(NOW_MS) });
    expect(ledgerItems).toHaveLength(1);
    expect(ledgerItems[0]!.title).toContain('revert verdicts');
    expect(ledgerItems[0]!.prompt).toContain("revertLedger 'unreadable'");

    const hit = { repos: [{ repo: 'acme/widgets', state: 'healthy', listed: 100, hitLimit: true, prs: 3 }] };
    await writeJournal([
      scanLine(NOW_MS - 4 * HOUR, hit), scanLine(NOW_MS - 3 * HOUR, hit),
      scanLine(NOW_MS - 2 * HOUR, hit), scanLine(NOW_MS - HOUR, hit),
    ]);
    const hitItems = await outsidePrScanBacklogItems({ repo: 'ashlrai/phantom', runsDir, now: new Date(NOW_MS) });
    expect(hitItems).toHaveLength(1);
    expect(hitItems[0]!.title).toContain('acme/widgets');
    expect(hitItems[0]!.prompt).toContain('hitLimit');
  });

  it('marks counts as recorded floors when the tail truncated or lines were ignored', async () => {
    await writeJournal(['{broken', ...degradedLines()]);
    const items = await outsidePrScanBacklogItems({ repo: 'ashlrai/phantom', runsDir, now: new Date(NOW_MS) });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('at least');
    expect(items[0]!.prompt).toContain('recorded floor');
  });

  it('re-asserts the same item id on refresh so dedupe holds', async () => {
    await writeJournal(degradedLines());
    const first = await outsidePrScanBacklogItems({ repo: 'ashlrai/phantom', runsDir, now: new Date(NOW_MS) });
    const second = await outsidePrScanBacklogItems({ repo: 'ashlrai/phantom', runsDir, now: new Date(NOW_MS + 60_000) });
    expect(second[0]!.id).toBe(first[0]!.id);
    const added = appendUserBacklogItems([...first, ...second], new Date(NOW_MS));
    expect(added).toBe(1);
    expect(readUserBacklogItems().filter((i) => i.id === first[0]!.id)).toHaveLength(1);
  });

  it('caps emitted items at OUTSIDE_PR_SCAN_MAX_ITEMS', async () => {
    // Two global kinds plus six per-repo hit-limit cells = the max.
    const lines: string[] = [];
    const degraded = { sourceState: 'degraded', revertLedger: 'unreadable' };
    for (let h = 8; h >= 1; h--) {
      lines.push(scanLine(NOW_MS - h * HOUR, {
        ...degraded,
        repos: Array.from({ length: 6 }, (_, i) => ({
          repo: `acme/repo-${i}`, state: 'healthy', listed: 100, hitLimit: true, prs: 2,
        })),
      }));
    }
    await writeJournal(lines);
    const items = await outsidePrScanBacklogItems({ repo: 'ashlrai/phantom', runsDir, now: new Date(NOW_MS) });
    expect(items.length).toBeLessThanOrEqual(OUTSIDE_PR_SCAN_MAX_ITEMS);
    expect(items.length).toBe(OUTSIDE_PR_SCAN_MAX_ITEMS);
    expect(OUTSIDE_PR_SCAN_RECURRING).toBe(3);
  });
});

describe('discoverBacklog wiring', () => {
  it('surfaces coverage signals through the discovery feed list', async () => {
    // The feed is registered beside its siblings; a journal with
    // sustained degraded receipts produces an item through
    // discoverBacklog's feed plumbing. Receipts are stamped relative
    // to real now so no clock seam is needed.
    const directory = await mkdtemp(join(tmpdir(), 'outside-pr-scan-disc-'));
    try {
      const runsDir = join(directory, 'runs');
      await mkdir(join(runsDir, 'metrics'), { recursive: true });
      const realNow = Date.now();
      const lines = [4, 3, 2, 1].map((h) => scanLine(realNow - h * HOUR, { sourceState: 'degraded' }));
      await writeFile(join(runsDir, JOURNAL), `${lines.join('\n')}\n`, { mode: 0o600 });
      const prior = process.env['ASHLR_RUNS_DIR'];
      process.env['ASHLR_RUNS_DIR'] = runsDir;
      try {
        const res = await discoverBacklog('ashlrai/phantom');
        expect(res.items.some((i) => i.id.startsWith('outside-pr-scan-'))).toBe(true);
      } finally {
        if (prior === undefined) delete process.env['ASHLR_RUNS_DIR'];
        else process.env['ASHLR_RUNS_DIR'] = prior;
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
