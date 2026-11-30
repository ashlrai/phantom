import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { discoverBacklog } from '../src/core/improve/discover.js';
import {
  foldScannerCoverage,
  scannerCoverageBacklogItems,
  SCANNER_COVERAGE_MAX_AGE_MS,
  SCANNER_COVERAGE_MIN_REPOS,
} from '../src/core/improve/scanner-coverage-backlog.js';
import type { Backlog, ScannerObservation, ScannerObservationReason } from '../src/core/types.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

let home: string;
let saved: { HOME?: string; ASHLR_HOME?: string };
beforeEach(() => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME };
  delete process.env.ASHLR_HOME;
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'improve-scanner-coverage-')));
  process.env.HOME = home;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(home, { recursive: true, force: true });
});

const NOW = new Date('2026-11-29T12:00:00Z');
const iso = (hoursAgo: number): string => new Date(NOW.getTime() - hoursAgo * 3_600_000).toISOString();
// Resolved lazily: `home` is only assigned inside beforeEach, after module eval.
const repoA = (): string => path.resolve(home, 'repos', 'alpha');
const repoB = (): string => path.resolve(home, 'repos', 'beta');
const repoC = (): string => path.resolve(home, 'repos', 'gamma');

/** One persisted unavailable observation row, as sanitizeScannerObservation accepts it. */
const unavailable = (
  repo: string,
  scannerId: string,
  reason: ScannerObservationReason,
  hoursAgo: number,
  over: Partial<ScannerObservation> = {},
): ScannerObservation => ({
  schemaVersion: 1,
  observedAt: iso(hoursAgo),
  repo,
  scannerId,
  domain: 'tests',
  source: 'test',
  status: 'unavailable',
  reason,
  ...over,
});

const backlog = (observations: ScannerObservation[], over: Partial<Backlog> = {}): Backlog => ({
  generatedAt: NOW.toISOString(),
  repos: [repoA(), repoB(), repoC()],
  items: [],
  observations,
  ...over,
});

/** Write a scratch ~/.ashlr/backlog.json and return nothing; loadBacklog() reads it back. */
const writeBacklogFile = (value: unknown): void => {
  const dir = path.join(home, '.ashlr');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'backlog.json'), JSON.stringify(value, null, 2));
};

describe('foldScannerCoverage', () => {
  it('folds actionable unavailable rows into per-scanner per-reason repo counts', () => {
    const cells = foldScannerCoverage(backlog([
      unavailable(repoA(), 'test-health', 'scanner-deadline', 1),
      unavailable(repoB(), 'test-health', 'scanner-deadline', 2),
      unavailable(repoC(), 'test-health', 'scanner-failed', 3),
      unavailable(repoA(), 'github-issues', 'source-unavailable', 4),
      unavailable(repoB(), 'github-issues', 'source-unavailable', 5),
    ]), NOW.getTime());
    expect(cells.map((c) => c.scannerId)).toEqual(['test-health', 'github-issues']);
    const health = cells[0]!;
    expect(health.repos).toBe(3);
    expect(health.enrolled).toBe(3);
    expect(health.reasons.map((r) => [r.reason, r.repos])).toEqual([
      ['scanner-deadline', 2],
      ['scanner-failed', 1],
    ]);
    expect(health.newestObservedAt).toBe(iso(1));
  });

  it('excludes phase-cancelled, legacy-empty-result, present and absent rows', () => {
    const cells = foldScannerCoverage(backlog([
      unavailable(repoA(), 'test-health', 'phase-cancelled', 1),
      unavailable(repoB(), 'test-health', 'phase-cancelled', 1),
      unavailable(repoA(), 'test-health', 'legacy-empty-result', 1),
      unavailable(repoB(), 'test-health', 'legacy-empty-result', 1),
      {
        schemaVersion: 1, observedAt: iso(1), repo: repoA(), scannerId: 'test-health',
        domain: 'tests', source: 'test', status: 'present', reason: 'item-observed',
        itemId: 'x', objectiveHash: 'a'.repeat(64),
      },
      {
        schemaVersion: 1, observedAt: iso(1), repo: repoB(), scannerId: 'test-health',
        domain: 'tests', source: 'test', status: 'absent', reason: 'source-confirmed-empty',
      },
    ]), NOW.getTime());
    expect(cells).toEqual([]);
  });

  it('drops observations older than the freshness bound', () => {
    const staleHours = SCANNER_COVERAGE_MAX_AGE_MS / 3_600_000 + 1;
    const cells = foldScannerCoverage(backlog([
      unavailable(repoA(), 'test-health', 'scanner-failed', staleHours),
      unavailable(repoB(), 'test-health', 'scanner-failed', staleHours),
      unavailable(repoA(), 'github-issues', 'scanner-failed', 1),
      unavailable(repoB(), 'github-issues', 'scanner-failed', 2),
    ]), NOW.getTime());
    expect(cells.map((c) => c.scannerId)).toEqual(['github-issues']);
  });

  it('withholds cells below the distinct-repo bar', () => {
    const cells = foldScannerCoverage(backlog([
      unavailable(repoA(), 'test-health', 'scanner-failed', 1),
      unavailable(repoA(), 'test-health', 'scanner-deadline', 1),
      unavailable(repoA(), 'github-issues', 'scanner-failed', 1),
      unavailable(repoB(), 'github-issues', 'scanner-failed', 1),
    ]), NOW.getTime());
    // test-health's two reasons share one repo — breadth, not reason count, is the bar.
    expect(cells.map((c) => c.scannerId)).toEqual(['github-issues']);
    expect(SCANNER_COVERAGE_MIN_REPOS).toBe(2);
  });
});

describe('scannerCoverageBacklogItems', () => {
  it('emits a valid priority-3 item quoting reason tallies and deadline skips', async () => {
    const items = await scannerCoverageBacklogItems({
      repo: 'ashlrai/phantom',
      now: NOW,
      backlog: backlog([
        unavailable(repoA(), 'test-health', 'scanner-deadline', 1),
        unavailable(repoB(), 'test-health', 'scanner-deadline', 2),
        unavailable(repoA(), 'test-health', 'scanner-failed', 3),
      ], {
        skippedScanners: [
          { repo: repoA(), scannerId: 'test-health', reason: 'scanner-deadline', durationMs: 47_000 },
          { repo: repoB(), scannerId: 'test-health', reason: 'scanner-deadline', durationMs: 51_000 },
          { repo: repoC(), scannerId: 'test-health', reason: 'phase-cancelled', durationMs: 900 },
        ],
      }),
    });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.id).toBe('fleet-scanner-coverage-test-health');
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'fleet-scanner-coverage' });
    expect(item.title).toContain('test-health');
    expect(item.prompt).toContain('scanner-deadline');
    expect(item.prompt).toContain('scanner-failed');
    expect(item.prompt).toContain('2 repo(s)');
    expect(item.prompt).toContain('51');
    expect(item.prompt).toContain('scanners.ts');
    expect(item.prompt).toContain('no-change');
    // Phase-cancelled skips never leak into the deadline evidence.
    expect(item.prompt).not.toContain('900');
  });

  it('emits nothing for another repository — the scanner machinery is this repo\'s', async () => {
    const snap = backlog([
      unavailable(repoA(), 'test-health', 'scanner-failed', 1),
      unavailable(repoB(), 'test-health', 'scanner-failed', 1),
    ]);
    expect(await scannerCoverageBacklogItems({ repo: 'ashlrai/other', backlog: snap, now: NOW })).toEqual([]);
    expect(await scannerCoverageBacklogItems({ repo: 'other-owner/phantom', backlog: snap, now: NOW })).toEqual([]);
    expect(await scannerCoverageBacklogItems({ repo: 'AshlrAI/Phantom', backlog: snap, now: NOW }))
      .toEqual([expect.objectContaining({ id: 'fleet-scanner-coverage-test-health' })]);
    expect(await scannerCoverageBacklogItems({ repo: 'phantom', backlog: snap, now: NOW })).not.toEqual([]);
  });

  it('emits nothing without a snapshot or when every cell is stale/below the bar', async () => {
    expect(await scannerCoverageBacklogItems({ repo: 'ashlrai/phantom', backlog: null, now: NOW })).toEqual([]);
    expect(await scannerCoverageBacklogItems({
      repo: 'ashlrai/phantom', now: NOW,
      backlog: backlog([
        unavailable(repoA(), 'test-health', 'scanner-failed', SCANNER_COVERAGE_MAX_AGE_MS / 3_600_000 + 2),
        unavailable(repoB(), 'test-health', 'scanner-failed', SCANNER_COVERAGE_MAX_AGE_MS / 3_600_000 + 2),
      ]),
    })).toEqual([]);
    expect(await scannerCoverageBacklogItems({
      repo: 'ashlrai/phantom', now: NOW,
      backlog: backlog([unavailable(repoA(), 'test-health', 'scanner-failed', 1)]),
    })).toEqual([]);
  });

  it('honours the limit and derives stable ids across refreshes', async () => {
    const snap = backlog([
      unavailable(repoA(), 'alpha-scan', 'scanner-failed', 1),
      unavailable(repoB(), 'alpha-scan', 'scanner-failed', 1),
      unavailable(repoA(), 'beta-scan', 'scanner-deadline', 1),
      unavailable(repoB(), 'beta-scan', 'scanner-deadline', 1),
    ]);
    const first = await scannerCoverageBacklogItems({ repo: 'ashlrai/phantom', backlog: snap, now: NOW });
    const second = await scannerCoverageBacklogItems({ repo: 'ashlrai/phantom', backlog: snap, now: NOW });
    expect(first.map((i) => i.id)).toEqual(second.map((i) => i.id));
    expect(first).toHaveLength(2);
    const one = await scannerCoverageBacklogItems({ repo: 'ashlrai/phantom', backlog: snap, now: NOW, limit: 1 });
    expect(one.map((i) => i.id)).toEqual([first[0]!.id]);
    for (const item of first) expect(validBacklogItem(item)).not.toBeNull();
  });

  it('reads the real ~/.ashlr/backlog.json through loadBacklog and sanitizes rows', async () => {
    // A malformed observation row is dropped by loadBacklog's sanitizer; the
    // well-formed pair still folds.
    writeBacklogFile({
      generatedAt: NOW.toISOString(),
      repos: [repoA(), repoB()],
      items: [],
      observations: [
        unavailable(repoA(), 'test-health', 'scanner-failed', 1),
        unavailable(repoB(), 'test-health', 'scanner-failed', 2),
        { schemaVersion: 99, observedAt: iso(1), repo: repoA(), scannerId: 'bad', domain: 'tests', source: 'test', status: 'unavailable', reason: 'scanner-failed' },
        { not: 'an observation' },
      ],
    });
    const items = await scannerCoverageBacklogItems({ repo: 'ashlrai/phantom', now: NOW });
    expect(items.map((i) => i.id)).toEqual(['fleet-scanner-coverage-test-health']);
    expect(items[0]!.prompt).toContain('scanner-failed');
  });

  it('emits nothing when ~/.ashlr/backlog.json is absent or malformed', async () => {
    expect(await scannerCoverageBacklogItems({ repo: 'ashlrai/phantom', now: NOW })).toEqual([]);
    writeBacklogFile('{not json');
    expect(await scannerCoverageBacklogItems({ repo: 'ashlrai/phantom', now: NOW })).toEqual([]);
    writeBacklogFile({ generatedAt: NOW.toISOString(), repos: 'nope', items: [] });
    expect(await scannerCoverageBacklogItems({ repo: 'ashlrai/phantom', now: NOW })).toEqual([]);
  });

  it('appends scanner-coverage items through discovery and dedupes on refresh', async () => {
    // discoverBacklog anchors the fold at the real clock, so fixture rows
    // stamp relative to it — the 72h freshness bound is the fold's own.
    const recent = (hoursAgo: number): string => new Date(Date.now() - hoursAgo * 3_600_000).toISOString();
    const r1 = path.resolve(home, 'repos', 'live-a');
    const r2 = path.resolve(home, 'repos', 'live-b');
    writeBacklogFile({
      generatedAt: new Date().toISOString(),
      repos: [r1, r2],
      items: [],
      observations: [
        { ...unavailable(r1, 'test-health', 'scanner-failed', 0), observedAt: recent(1) },
        { ...unavailable(r2, 'test-health', 'scanner-failed', 0), observedAt: recent(2) },
      ],
    });
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    const covered = first.items.filter((i) => i.id.startsWith('fleet-scanner-coverage-'));
    expect(covered.map((i) => i.id)).toEqual(['fleet-scanner-coverage-test-health']);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(covered)).toBe(1);
    const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-scanner-coverage-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-scanner-coverage-'))).toHaveLength(1);
  });
});
