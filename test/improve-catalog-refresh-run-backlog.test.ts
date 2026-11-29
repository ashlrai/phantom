import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CATALOG_REFRESH_RUN_MIN_FAILURES,
  CATALOG_REFRESH_RUN_STALE_MS,
  catalogRefreshRunBacklogItems,
  foldCatalogRefreshRunEvidence,
  parseCatalogRefreshRunDoc,
  parseCatalogRefreshRunJournal,
  type CatalogRefreshRunEvent,
  type CatalogRefreshRunGap,
} from '../src/core/improve/catalog-refresh-run-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const NOW = new Date('2026-11-28T12:00:00.000Z');
const NOW_MS = NOW.getTime();
const DAY = 24 * 60 * 60 * 1000;
const iso = (msAgo: number): string => new Date(NOW_MS - msAgo).toISOString();

const SOURCES = [
  { id: 'claude', status: 'ok', models: ['claude-opus-4-1'] },
  { id: 'codex', status: 'unknown', models: [], reason: 'unavailable or unparseable source' },
  { id: 'ollama', status: 'ok', models: [] },
];

/** The single line `phm router catalog refresh --json` prints on success: JSON.stringify(report). */
const reportLine = (generatedAtMsAgo: number, over: Record<string, unknown> = {}): string => JSON.stringify({
  schema: 'router.catalog-refresh.v1',
  generatedAt: iso(generatedAtMsAgo),
  dryRun: true,
  sources: SOURCES,
  additions: [],
  reappeared: [],
  unseen: [],
  deprecations: [],
  proposedRemovals: [{ model: 'old-model-1', unseenSince: '2026-08-01T00:00:00.000Z' }],
  unknown: [{ model: 'mystery-model-9', reason: 'No owning source pattern' }],
  rejectedRules: [],
  ...over,
});

/** The non---json success verdict cmdRouterCatalog prints without --json. */
const okLine = (applied: boolean): string =>
  `Catalog ${applied ? 'applied' : 'dry run'}: 2 additions, 0 unseen, 1 unknown, 0 rejected rules.`;

/** The CLI's caught-failure verdict — exactly one per failed run. */
const failLine = (msg = 'Catalog refresh failed: ENOENT: no such file or directory'): string => msg;

/** A probable crashed run's stderr: an error line plus a stack trace. */
const crashLines = (): string[] => [
  'Error: spawn claude ENOENT',
  '    at collectCatalogSources (/x/src/core/routing/catalog-sources.ts:10:5)',
  '    at refreshCatalog (/x/src/core/routing/catalog-refresh.ts:20:3)',
  '    at async cmdRouterCatalog (/x/src/cli/router-catalog.ts:30:1)',
];

/** A torn report: a mid-write kill leaves a prefix of the single-line document. */
const tornLine = (): string => '{"schema":"router.catalog-refresh.v1","generatedAt":"2026-11-2';

const emptyGap: CatalogRefreshRunGap = { strayLines: 0, failureLines: 0, crashClusters: 0 };
const reportSummary = (atMsAgo: number, applied = false) => ({
  atMs: NOW_MS - atMsAgo,
  utcDay: iso(atMsAgo).slice(0, 10),
  applied,
  sourcesOk: 2,
  sourcesUnknown: 1,
  unknownModels: 1,
  rejectedRules: 0,
  proposedRemovals: 1,
});
const reportEvent = (atMsAgo: number, applied = false): CatalogRefreshRunEvent => ({
  kind: 'report',
  gap: emptyGap,
  report: reportSummary(atMsAgo, applied),
});
const okEvent = (applied: boolean): CatalogRefreshRunEvent => ({ kind: 'ok', gap: emptyGap, applied });
const abandonedEvent = (): CatalogRefreshRunEvent => ({ kind: 'abandoned', gap: emptyGap });

describe('parseCatalogRefreshRunDoc', () => {
  it('accepts an on-contract document and rejects off-contract shapes', () => {
    const doc = JSON.parse(reportLine(DAY)) as Record<string, unknown>;
    const run = parseCatalogRefreshRunDoc(doc);
    expect(run).not.toBeNull();
    expect(run).toMatchObject({ applied: false, sourcesOk: 2, sourcesUnknown: 1, unknownModels: 1, proposedRemovals: 1 });
    expect(run!.atMs).toBe(NOW_MS - DAY);

    const cases: unknown[] = [
      null,
      [],
      'text',
      {},
      { schema: 'router.catalog-refresh.v0' },
      { ...doc, schema: 'other.v1' },
      { ...doc, generatedAt: 'not-a-date' },
      { ...doc, generatedAt: 42 },
      { ...doc, dryRun: 'yes' },
      { ...doc, sources: 'none' },
      { ...doc, unknown: 'none' },
      { ...doc, rejectedRules: null },
      { ...doc, proposedRemovals: {} },
    ];
    for (const value of cases) expect(parseCatalogRefreshRunDoc(value)).toBeNull();
  });

  it('marks dryRun:false documents as applied and tolerates off-contract list entries', () => {
    const applied = parseCatalogRefreshRunDoc(JSON.parse(reportLine(DAY, { dryRun: false })));
    expect(applied!.applied).toBe(true);
    const messy = parseCatalogRefreshRunDoc(JSON.parse(reportLine(DAY, {
      sources: [{ id: 'claude', status: 'ok' }, { id: 'x', status: 'weird' }, 'junk', null],
      unknown: ['junk', 42],
    })));
    expect(messy).not.toBeNull();
    expect(messy!.sourcesOk).toBe(1);
    expect(messy!.sourcesUnknown).toBe(0);
    expect(messy!.unknownModels).toBe(2);
  });
});

describe('parseCatalogRefreshRunJournal', () => {
  it('frames single-line records and classifies the gap stderr', () => {
    const text = [
      'launchd preamble noise',
      reportLine(3 * DAY),
      okLine(false),
      okLine(true),
      reportLine(DAY),
      'trailing stderr',
      '',
    ].join('\n');
    const { events, tailGap, coverage } = parseCatalogRefreshRunJournal(text);
    expect(events.map((e) => e.kind)).toEqual(['report', 'ok', 'ok', 'report']);
    expect(events[1]!.kind === 'ok' && events[1]!.applied).toBe(false);
    expect(events[2]!.kind === 'ok' && events[2]!.applied).toBe(true);
    // Gap attribution: the first report's gap holds the preamble line;
    // EOF stderr lands in tailGap.
    expect(events[0]!.gap.strayLines).toBe(1);
    expect(tailGap.strayLines).toBe(1);
    expect(coverage.strayLines).toBe(2);
    expect(coverage.invalidDocs).toBe(0);
  });

  it('classifies failure verdicts, crash clusters and plain noise inside gaps', () => {
    const text = [
      reportLine(2 * DAY),
      failLine(),
      ...crashLines(),
      'a benign warning line',
      failLine('Catalog refresh failed: EACCES: permission denied'),
      okLine(false),
    ].join('\n');
    const { events, coverage } = parseCatalogRefreshRunJournal(text);
    expect(events.map((e) => e.kind)).toEqual(['report', 'ok']);
    const gap = events[1]!.gap;
    expect(gap.failureLines).toBe(2);
    expect(gap.crashClusters).toBe(1);
    expect(gap.strayLines).toBe(1);
    // Every non-record line counts toward coverage, classified or not.
    expect(coverage.strayLines).toBe(7);
  });

  it('counts a torn report prefix as an abandoned mid-write run', () => {
    const text = `${reportLine(2 * DAY)}\n${tornLine()}\n${reportLine(DAY)}\n`;
    const { events, coverage } = parseCatalogRefreshRunJournal(text);
    expect(events.map((e) => e.kind)).toEqual(['report', 'abandoned', 'report']);
    expect(coverage.invalidDocs).toBe(0);
  });

  it('counts off-contract JSON and non-doc brace lines as coverage, never verdicts', () => {
    const { events, tailGap, coverage } = parseCatalogRefreshRunJournal(
      '{"unrelated":true}\n{"schema":"other.v1","x":\n{not json}\nplain noise\n',
    );
    expect(events).toEqual([]);
    // The '{'-led lines fail to parse and open with neither the
    // on-contract schema nor the writer's document prefix — coverage,
    // not abandoned runs.
    expect(tailGap.strayLines).toBe(3);
    expect(coverage.invalidDocs).toBe(1);
    expect(coverage.strayLines).toBe(3);
  });
});

describe('foldCatalogRefreshRunEvidence', () => {
  it('anchors the tail on the newest non-skewed report', () => {
    const skewed: CatalogRefreshRunEvent = {
      kind: 'report',
      gap: emptyGap,
      report: { ...reportSummary(DAY), atMs: NOW_MS + 10 * 60_000 },
    };
    const events: CatalogRefreshRunEvent[] = [
      reportEvent(5 * DAY),
      skewed,
      abandonedEvent(), abandonedEvent(),
      reportEvent(DAY),
      okEvent(false),
    ];
    const { evidence, skewedReports } = foldCatalogRefreshRunEvidence(events, emptyGap, { nowMs: NOW_MS });
    // The skewed report cannot anchor; the DAY-ago report is newest valid.
    expect(skewedReports).toBe(1);
    expect(evidence.reports).toBe(2);
    expect(evidence.lastReportAt).toBe(iso(DAY));
    expect(evidence.prevReportAt).toBe(iso(5 * DAY));
    // Only the events after the newest report join the tail.
    expect(evidence.tailAbandoned).toBe(0);
    expect(evidence.tailOkLines).toBe(1);
    expect(evidence.tailUnmeasured).toBe(1);
  });

  it('treats the whole stream as tail when no report exists', () => {
    const events: CatalogRefreshRunEvent[] = [okEvent(false), abandonedEvent(), okEvent(true)];
    const { evidence } = foldCatalogRefreshRunEvidence(events, { strayLines: 0, failureLines: 2, crashClusters: 1 }, { nowMs: NOW_MS });
    expect(evidence.reports).toBe(0);
    expect(evidence.lastReportAt).toBeNull();
    expect(evidence.tailOkLines).toBe(2);
    expect(evidence.tailOkApplied).toBe(1);
    expect(evidence.tailAbandoned).toBe(1);
    expect(evidence.tailFailureLines).toBe(2);
    expect(evidence.tailCrashClusters).toBe(1);
    expect(evidence.tailUnmeasured).toBe(2 + 1 + 2 + 1);
  });

  it('folds gap classification and the EOF gap into the tail counts', () => {
    const events: CatalogRefreshRunEvent[] = [
      reportEvent(2 * DAY),
      { kind: 'ok', gap: { strayLines: 1, failureLines: 2, crashClusters: 1 }, applied: false },
      { kind: 'abandoned', gap: { strayLines: 0, failureLines: 1, crashClusters: 0 } },
    ];
    const { evidence } = foldCatalogRefreshRunEvidence(events, { strayLines: 3, failureLines: 1, crashClusters: 0 }, { nowMs: NOW_MS });
    expect(evidence.tailOkLines).toBe(1);
    expect(evidence.tailAbandoned).toBe(1);
    expect(evidence.tailFailureLines).toBe(2 + 1 + 1);
    expect(evidence.tailCrashClusters).toBe(1);
    expect(evidence.tailStrayLines).toBe(1 + 3);
    expect(evidence.tailUnmeasured).toBe(1 + (4 + 1 + 1));
  });

  it('counts consecutive newest completed refreshes that applied', () => {
    const events: CatalogRefreshRunEvent[] = [
      reportEvent(20 * DAY, true),
      okEvent(true),
      abandonedEvent(), // died mid-write: unmeasured, skipped not counted
      reportEvent(14 * DAY, true),
      reportEvent(7 * DAY, true),
      reportEvent(DAY, false), // a dry run breaks the streak
      okEvent(true),
    ];
    const { evidence } = foldCatalogRefreshRunEvidence(events, emptyGap, { nowMs: NOW_MS });
    expect(evidence.appliedStreak).toBe(1);

    const allApplied: CatalogRefreshRunEvent[] = [
      reportEvent(21 * DAY, true),
      okEvent(true),
      abandonedEvent(),
      reportEvent(14 * DAY, true),
      okEvent(true),
    ];
    const second = foldCatalogRefreshRunEvidence(allApplied, emptyGap, { nowMs: NOW_MS });
    expect(second.evidence.appliedStreak).toBe(4);
  });
});

describe('catalogRefreshRunBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string };

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME };
    delete process.env.ASHLR_HOME;
    home = await mkdtemp(join(tmpdir(), 'catalog-run-backlog-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  /** Write journal lines as the schedule's append sink would. */
  async function journal(name: string, lines: string[]): Promise<string> {
    const dir = join(home, '.ashlr', 'logs');
    await mkdir(dir, { recursive: true });
    const path = join(dir, name);
    await writeFile(path, lines.join('\n') + '\n');
    return path;
  }
  const opts = (journalPath: string, repo = 'ashlrai/phantom') => ({ repo, journalPath, now: NOW });

  it('emits the failures item at the recorded-run bar', async () => {
    const path = await journal('router-catalog.jsonl', [
      reportLine(6 * 7 * DAY),
      failLine(),
      ...crashLines(),
      failLine('Catalog refresh failed: EACCES: permission denied'),
    ]);
    const items = await catalogRefreshRunBacklogItems(opts(path));
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ id: 'catalog-refresh-run-failures', priority: 3, repo: 'ashlrai/phantom', area: 'router-catalog' });
    expect(item!.prompt).toContain('router-catalog.jsonl');
    expect(item!.prompt).toContain('phm router catalog refresh');
    expect(item!.prompt).toContain('Catalog refresh failed:');
    expect(item!.prompt).toContain('no-change');
  });

  it('emits nothing below the failure bar or once a report lands again', async () => {
    const two = await journal('two.jsonl', [reportLine(14 * DAY), failLine(), failLine()]);
    expect(await catalogRefreshRunBacklogItems(opts(two))).toEqual([]);

    const recovered = await journal('recovered.jsonl', [
      reportLine(21 * DAY),
      failLine(), failLine(), failLine(),
      reportLine(DAY),
    ]);
    expect(await catalogRefreshRunBacklogItems(opts(recovered))).toEqual([]);
  });

  it('emits the applied item on a streak of mutating refreshes', async () => {
    const path = await journal('applied.jsonl', [
      reportLine(21 * DAY),
      reportLine(14 * DAY, { dryRun: false }),
      okLine(true),
      reportLine(7 * DAY, { dryRun: false }),
      reportLine(DAY, { dryRun: false }),
    ]);
    const items = await catalogRefreshRunBacklogItems(opts(path));
    expect(items.map((i) => i.id)).toEqual(['catalog-refresh-run-applied']);
    const [item] = items;
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item!.prompt).toContain('--apply');
    expect(item!.prompt).toContain('dryRun');
    expect(item!.prompt).toContain('no-change');
  });

  it('breaks the applied streak on a dry-run verdict and below the bar', async () => {
    const broke = await journal('broke.jsonl', [
      reportLine(21 * DAY, { dryRun: false }),
      reportLine(14 * DAY, { dryRun: false }),
      reportLine(7 * DAY, { dryRun: false }),
      okLine(false),
      reportLine(DAY, { dryRun: false }),
      okLine(true),
    ]);
    // Only the two newest completions applied — below the streak bar.
    expect(await catalogRefreshRunBacklogItems(opts(broke))).toEqual([]);

    const thin = await journal('thin.jsonl', [
      reportLine(14 * DAY, { dryRun: false }),
      reportLine(DAY, { dryRun: false }),
    ]);
    expect(await catalogRefreshRunBacklogItems(opts(thin))).toEqual([]);
  });

  it('emits the stale item for an old report with a thin unmeasured tail', async () => {
    const oldEnough = Math.ceil(CATALOG_REFRESH_RUN_STALE_MS / DAY) * DAY + DAY;
    const path = await journal('stale.jsonl', [
      reportLine(oldEnough),
      okLine(false),
      failLine(),
    ]);
    const items = await catalogRefreshRunBacklogItems(opts(path));
    expect(items.map((i) => i.id)).toEqual(['catalog-refresh-run-stale']);
    const [item] = items;
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item!.prompt).toContain('has not landed a report');
    expect(item!.prompt).toContain('summary line');
    expect(item!.prompt).toContain('Catalog refresh failed:');
  });

  it('stays silent on pure silence, recent reports and ambiguous noise', async () => {
    // Journal ends at the report — host-off vs uninstalled is unknowable.
    const silent = await journal('silent.jsonl', [reportLine(CATALOG_REFRESH_RUN_STALE_MS + 5 * DAY)]);
    expect(await catalogRefreshRunBacklogItems(opts(silent))).toEqual([]);

    // Recent report plus a thin tail: nothing recurring, nothing stale.
    const fresh = await journal('fresh.jsonl', [reportLine(DAY), okLine(false), 'a warning']);
    expect(await catalogRefreshRunBacklogItems(opts(fresh))).toEqual([]);

    // Old report but only unclassified noise after it: no definite
    // unmeasured run, so the stale axis stays silent too.
    const noisy = await journal('noisy.jsonl', [reportLine(CATALOG_REFRESH_RUN_STALE_MS + 5 * DAY), 'a warning', 'another warning']);
    expect(await catalogRefreshRunBacklogItems(opts(noisy))).toEqual([]);
  });

  it('emits failures and applied together on a mixed tail, suppressing stale', async () => {
    const path = await journal('mixed.jsonl', [
      reportLine(CATALOG_REFRESH_RUN_STALE_MS + 4 * DAY, { dryRun: false }),
      reportLine(CATALOG_REFRESH_RUN_STALE_MS + 3 * DAY, { dryRun: false }),
      reportLine(CATALOG_REFRESH_RUN_STALE_MS + 2 * DAY, { dryRun: false }),
      ...Array.from({ length: CATALOG_REFRESH_RUN_MIN_FAILURES }, () => failLine()),
    ]);
    const items = await catalogRefreshRunBacklogItems(opts(path));
    expect(items.map((i) => i.id).sort()).toEqual(['catalog-refresh-run-applied', 'catalog-refresh-run-failures']);
  });

  it('emits nothing on missing, foreign-repo or noise-only evidence', async () => {
    expect(await catalogRefreshRunBacklogItems(opts(join(home, 'no-such.jsonl')))).toEqual([]);
    const noise = await journal('noise.jsonl', ['plain stderr', '{"half":']);
    expect(await catalogRefreshRunBacklogItems(opts(noise))).toEqual([]);
    const path = await journal('router-catalog.jsonl', [reportLine(6 * DAY), failLine(), failLine(), failLine()]);
    expect(await catalogRefreshRunBacklogItems(opts(path, 'ashlrai/other'))).toEqual([]);
    expect(await catalogRefreshRunBacklogItems(opts(path, 'AshlrAI/Phantom'))).toHaveLength(1);
    expect(await catalogRefreshRunBacklogItems({ repo: '', journalPath: path, now: NOW })).toEqual([]);
  });

  it('folds a records-free all-stderr journal into the failures item', async () => {
    const path = await journal('all-dead.jsonl', [
      failLine(),
      failLine('Catalog refresh failed: EACCES: permission denied'),
      failLine('Catalog refresh failed: catalog file unreadable'),
    ]);
    const items = await catalogRefreshRunBacklogItems(opts(path));
    expect(items.map((i) => i.id)).toEqual(['catalog-refresh-run-failures']);
    expect(items[0]!.prompt).toContain('no report has ever landed');
  });

  it('honors homeDir resolution and the limit', async () => {
    const path = await journal('router-catalog.jsonl', [
      reportLine(CATALOG_REFRESH_RUN_STALE_MS + 4 * DAY, { dryRun: false }),
      reportLine(CATALOG_REFRESH_RUN_STALE_MS + 3 * DAY, { dryRun: false }),
      reportLine(CATALOG_REFRESH_RUN_STALE_MS + 2 * DAY, { dryRun: false }),
      ...Array.from({ length: CATALOG_REFRESH_RUN_MIN_FAILURES }, () => failLine()),
    ]);
    const viaHome = await catalogRefreshRunBacklogItems({ repo: 'ashlrai/phantom', now: NOW });
    expect(viaHome.map((i) => i.id).sort()).toEqual(['catalog-refresh-run-applied', 'catalog-refresh-run-failures']);
    const viaOpts = await catalogRefreshRunBacklogItems({ repo: 'ashlrai/phantom', homeDir: home, journalPath: path, now: NOW });
    expect(viaOpts.map((i) => i.id).sort()).toEqual(viaHome.map((i) => i.id).sort());
    expect(await catalogRefreshRunBacklogItems({ repo: 'ashlrai/phantom', journalPath: path, now: NOW, limit: 1 })).toHaveLength(1);
  });

  it('derives stable ids so a refresh re-adds nothing', async () => {
    const path = await journal('router-catalog.jsonl', [
      reportLine(21 * DAY),
      ...Array.from({ length: CATALOG_REFRESH_RUN_MIN_FAILURES + 1 }, () => failLine()),
    ]);
    const first = await catalogRefreshRunBacklogItems(opts(path));
    const second = await catalogRefreshRunBacklogItems(opts(path));
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
  });

  it('appends catalog-run items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await journal('router-catalog.jsonl', [
        reportLine(21 * DAY),
        ...Array.from({ length: CATALOG_REFRESH_RUN_MIN_FAILURES }, () => failLine()),
      ]);
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      const runItems = first.items.filter((i) => i.id.startsWith('catalog-refresh-run-'));
      expect(runItems.map((i) => i.id)).toEqual(['catalog-refresh-run-failures']);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(runItems)).toBe(1);
      const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('catalog-refresh-run-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('catalog-refresh-run-'))).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
