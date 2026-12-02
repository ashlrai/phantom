import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { discoverBacklog } from '../src/core/improve/discover.js';
import {
  foldTunablesCountRows,
  parseTunablesCountLedger,
  tunablesCountBacklogItems,
  TUNABLES_COUNT_GROWTH_MIN,
  TUNABLES_COUNT_MIN_DAYS,
  TUNABLES_COUNT_MIN_ROWS,
  TUNABLES_COUNT_OVERRIDE_MAX_SHARE,
  TUNABLES_COUNT_OVERRIDE_MIN_TOTAL,
  TUNABLES_COUNT_PRECISION_DRIFT,
  TUNABLES_COUNT_PRECISION_MIN_AGE_MS,
  TUNABLES_COUNT_WINDOW_MS,
} from '../src/core/improve/tunables-count-backlog.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

let home: string;
let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
beforeEach(() => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
  delete process.env.ASHLR_HOME;
  delete process.env.ASHLR_RUNS_DIR;
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'improve-tunables-count-')));
  process.env.HOME = home;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(home, { recursive: true, force: true });
});

const NOW = new Date('2026-11-29T12:00:00Z');
/** Census `ts` `days` before NOW (fractional days via `hours`), ISO like the writer's. */
const stamp = (days: number, hours = 0): string =>
  new Date(NOW.getTime() - days * 86400_000 + hours * 3600_000).toISOString();

const REPO = 'ashlrai/phantom';

/** One embedded ashlr.tunables-precision/v1 snapshot, `checkedDays` before NOW. */
const precision = (checkedDays: number, populationTotal: number, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  schema: 'ashlr.tunables-precision/v1',
  checked_at: stamp(checkedDays),
  checked_by: 'Engineering Ops (hand check)',
  heuristic_version: 'v1 (2026-11-24, after refinement round 1)',
  sample: { size: 40, seed: 202611241, population_total: populationTotal, method: 'random.sample over all hits of the final heuristic' },
  true_positive: 33,
  false_positive: 7,
  precision: 0.825,
  false_positive_rate: 0.175,
  wilson_95: [0.68, 0.913],
  definition: 'true positive = a numeric literal fixed in code that acts as a runtime limit',
  ...over,
});

/** One ashlr.tunables-count/v1 census row `days` before NOW. */
const row = (days: number, hours = 0, over: Record<string, unknown> = {}, host = 'macbook-pro'): string =>
  JSON.stringify({
    schema: 'ashlr.tunables-count/v1',
    ts: stamp(days, hours),
    host,
    os: { family: 'darwin', version: '27.2.1', arch: 'arm64', kernel: '27.2.0' },
    total: 10000,
    estimated_true_tunables: 8250,
    with_external_override: 54,
    per_repo: { phantom: 8000, lexicon: 300, 'ashlr-runs-bin': 200 },
    per_category: { limits_caps: 6000, timeouts: 2000, retries: 300 },
    per_rule: { R1: 9000, R2: 200, R3: 54, R4: 236, R5: 79, R6: 49 },
    top_files: [
      { repo: 'phantom', path: 'src/core/local-eval/memory-benchmark-agent-writes.ts', count: 110 },
      { repo: 'ashlr-runs-bin', path: 'bin/dispatchd.py', count: 70 },
    ],
    repo_heads: { phantom: { git_dir: '/x', commit: 'abc', source: 'full clone' } },
    files_scanned: 9000,
    files_scanned_by_repo: { phantom: 8000 },
    heuristic: { doc: '/state/schemas/tunables-heuristic.md', rules: ['R1', 'R2', 'R3', 'R4', 'R5', 'R6'] },
    precision: precision(6, 10000),
    tunables_source: { max_file_bytes: 'code_default' },
    ...over,
  });

const ledgerText = (rows: string[]): string => `${rows.join('\n')}\n`;

const writeLedger = (content: string | string[]): string => {
  const dir = path.join(home, 'runs', 'ledger');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'tunables-count.jsonl');
  fs.writeFileSync(file, Array.isArray(content) ? ledgerText(content) : content);
  return file;
};

describe('parseTunablesCountLedger', () => {
  it('parses schema-tagged rows and drops everything else', () => {
    const rows = parseTunablesCountLedger(ledgerText([
      'not json at all',
      '{}',
      JSON.stringify({ schema: 'other/v9', ts: stamp(1), total: 5 }),
      JSON.stringify({ schema: 'ashlr.tunables-count/v1', ts: stamp(1) }),
      JSON.stringify({ schema: 'ashlr.tunables-count/v1', ts: 'not-a-date', total: 5 }),
      JSON.stringify({ schema: 'ashlr.tunables-count/v1', ts: stamp(1), total: 'many' }),
      row(1),
      row(2, 0, { total: 0, estimated_true_tunables: null, with_external_override: null, precision: null }),
    ]));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ host: 'macbook-pro', total: 10000, estimatedTrue: 8250, withOverride: 54 });
    expect(rows[0]!.perRepo['phantom']).toBe(8000);
    expect(rows[0]!.topFiles[0]).toMatchObject({ repo: 'phantom', count: 110 });
    expect(rows[0]!.precision).toMatchObject({ populationTotal: 10000, precision: 0.825, checkedBy: 'Engineering Ops (hand check)' });
    expect(rows[1]).toMatchObject({ total: 0, estimatedTrue: null, withOverride: null, precision: null });
  });

  it('validates breakdown fields structurally and caps fan-out', () => {
    const wide: Record<string, number> = {};
    for (let i = 0; i < 10; i++) wide[`repo-${i}`] = i;
    wide['bad key!'] = 5;
    for (let i = 10; i < 50; i++) wide[`repo-${i}`] = i;
    const [r] = parseTunablesCountLedger(ledgerText([
      row(1, 0, {
        per_repo: wide,
        per_category: { limits_caps: 'lots', timeouts: 12 },
        top_files: [
          { repo: 'phantom', path: 'a.ts', count: 3 },
          { repo: 'bad repo!', path: 'b.ts', count: 2 },
          { repo: 'phantom', path: '', count: 1 },
          { repo: 'phantom', path: 'c.ts', count: -4 },
          'garbage',
        ],
        files_scanned: 42.5,
      }),
    ]));
    expect(Object.keys(r!.perRepo)).toHaveLength(31);
    expect(r!.perRepo['repo-0']).toBe(0);
    expect(r!.perRepo['bad key!']).toBeUndefined();
    expect(r!.perCategory).toEqual({ timeouts: 12 });
    expect(r!.topFiles).toEqual([{ repo: 'phantom', path: 'a.ts', count: 3 }]);
    expect(r!.filesScanned).toBeNull();
  });

  it('keeps only contract-valid precision blocks', () => {
    const snap = (over: Record<string, unknown>): Record<string, unknown> => ({
      schema: 'ashlr.tunables-precision/v1',
      checked_at: stamp(6),
      sample: { population_total: 500 },
      precision: 0.5,
      ...over,
    });
    const rows = parseTunablesCountLedger(ledgerText([
      row(1, 0, { precision: { checked_at: 'nope', sample: { population_total: 5 }, precision: 0.5 } }),
      row(2, 0, { precision: snap({ sample: { population_total: 0 } }) }),
      row(3, 0, { precision: snap({ precision: 1.7 }) }),
      row(4, 0, { precision: precision(6, 500, { checked_by: `ops ghp_${'a'.repeat(36)}` }) }),
      row(5, 0, { precision: 'stale-string' }),
    ]));
    expect(rows[0]!.precision).toBeNull();
    expect(rows[1]!.precision).toBeNull();
    expect(rows[2]!.precision).toBeNull();
    expect(rows[3]!.precision).not.toBeNull();
    expect(rows[3]!.precision!.checkedBy).not.toContain('ghp_');
    expect(rows[4]!.precision).toBeNull();
  });
});

describe('foldTunablesCountRows', () => {
  it('emits census-growth only at the row, day and growth bars', () => {
    const growing = [
      row(5, 0, { total: 10000, per_repo: { phantom: 8000 }, per_category: { limits_caps: 6000 } }),
      row(3, 0, { total: 10500, per_repo: { phantom: 8400 }, per_category: { limits_caps: 6300 } }),
      row(1, 0, { total: 12000, per_repo: { phantom: 9600, lexicon: 400 }, per_category: { limits_caps: 7000, timeouts: 2500 } }),
    ];
    const verdicts = foldTunablesCountRows(parseTunablesCountLedger(ledgerText(growing)), NOW.getTime());
    const growth = verdicts.filter((v) => v.kind === 'census-growth');
    expect(growth).toHaveLength(1);
    expect(growth[0]).toMatchObject({
      host: 'macbook-pro', rows: 3, days: 3,
      fromTotal: 10000, toTotal: 12000,
    });
    expect(growth[0]!.kind === 'census-growth' && growth[0]!.growthPct).toBeCloseTo(0.2, 5);
    expect(growth[0]!.kind === 'census-growth' && growth[0]!.repoDeltas[0]).toMatchObject({ key: 'phantom', delta: 1600 });
    expect(growth[0]!.kind === 'census-growth' && growth[0]!.categoryDeltas.map((d) => d.key)).toContain('limits_caps');

    // Below the growth bar: +4% stays silent.
    const flat = [
      row(5, 0, { total: 10000 }), row(3, 0, { total: 10200 }), row(1, 0, { total: 10400 }),
    ];
    expect(foldTunablesCountRows(parseTunablesCountLedger(ledgerText(flat)), NOW.getTime())
      .filter((v) => v.kind === 'census-growth')).toEqual([]);
    expect(TUNABLES_COUNT_GROWTH_MIN).toBe(0.05);
    expect(TUNABLES_COUNT_MIN_ROWS).toBe(3);
    expect(TUNABLES_COUNT_MIN_DAYS).toBe(2);
  });

  it('needs the row and day bars even when totals climb', () => {
    const twoRows = [row(3, 0, { total: 10000 }), row(1, 0, { total: 13000 })];
    expect(foldTunablesCountRows(parseTunablesCountLedger(ledgerText(twoRows)), NOW.getTime())
      .filter((v) => v.kind === 'census-growth')).toEqual([]);
    // Three rows on ONE utc day cannot satisfy the day bar.
    const oneDay = [row(1, 0, { total: 10000 }), row(1, 2, { total: 11000 }), row(1, 4, { total: 12000 })];
    expect(foldTunablesCountRows(parseTunablesCountLedger(ledgerText(oneDay)), NOW.getTime())
      .filter((v) => v.kind === 'census-growth')).toEqual([]);
  });

  it('drops rows outside the window and past the future skew', () => {
    const old = TUNABLES_COUNT_WINDOW_MS / 86_400_000 + 1;
    const rows = parseTunablesCountLedger(ledgerText([
      row(1, 0, { total: 11000 }), row(3, 0, { total: 10500 }), row(5, 0, { total: 10000 }),
      row(old, 0, { total: 1 }), row(old + 1, 0, { total: 1 }), row(old + 2, 0, { total: 1 }),
      row(-1, 0, { total: 99999 }), row(-2, 0, { total: 99999 }),
    ]));
    const verdicts = foldTunablesCountRows(rows, NOW.getTime());
    // The three in-window rows grow 10000→11000 (+10%) — the future and
    // ancient rows contribute nothing.
    const growth = verdicts.filter((v) => v.kind === 'census-growth');
    expect(growth).toHaveLength(1);
    expect(growth[0]).toMatchObject({ fromTotal: 10000, toTotal: 11000, rows: 3 });
  });

  it('emits precision-stale only when the freshest check is old and outgrown', () => {
    const stale = [
      row(5, 0, { total: 12000, precision: precision(6, 10000) }),
      row(3, 0, { total: 12100, precision: precision(6, 10000) }),
      row(1, 0, { total: 12200, precision: precision(6, 10000) }),
    ];
    const verdicts = foldTunablesCountRows(parseTunablesCountLedger(ledgerText(stale)), NOW.getTime());
    const ps = verdicts.filter((v) => v.kind === 'precision-stale');
    expect(ps).toHaveLength(1);
    expect(ps[0]).toMatchObject({
      kind: 'precision-stale', host: 'macbook-pro',
      censusTotal: 12200, populationTotal: 10000,
      checkedBy: 'Engineering Ops (hand check)',
    });
    expect(ps[0]!.kind === 'precision-stale' && ps[0]!.driftPct).toBeCloseTo(0.22, 5);
    expect(ps[0]!.kind === 'precision-stale' && ps[0]!.ageDays).toBeCloseTo(5, 5);

    // A fresh embedded check on the latest row silences the verdict even
    // when earlier rows carry the stale one — the fold reads the freshest
    // check on record.
    const refreshed = [
      row(5, 0, { total: 12000, precision: precision(6, 10000) }),
      row(3, 0, { total: 12100, precision: precision(6, 10000) }),
      row(1, 0, { total: 12200, precision: precision(0.5, 10000) }),
    ];
    expect(foldTunablesCountRows(parseTunablesCountLedger(ledgerText(refreshed)), NOW.getTime())
      .filter((v) => v.kind === 'precision-stale')).toEqual([]);

    // Under the drift bar the old check still describes the population.
    const smallDrift = [
      row(5, 0, { total: 10500, precision: precision(6, 10000) }),
      row(1, 0, { total: 10800, precision: precision(6, 10000) }),
    ];
    expect(foldTunablesCountRows(parseTunablesCountLedger(ledgerText(smallDrift)), NOW.getTime())
      .filter((v) => v.kind === 'precision-stale')).toEqual([]);
    expect(TUNABLES_COUNT_PRECISION_DRIFT).toBe(0.10);
    expect(TUNABLES_COUNT_PRECISION_MIN_AGE_MS).toBe(3 * 86_400_000);
  });

  it('emits override-gap only at the census-size and share bars', () => {
    const gap = [
      row(3, 0, { total: 12000, with_external_override: 54, estimated_true_tunables: 9900 }),
      row(1, 0, { total: 12100, with_external_override: 60, estimated_true_tunables: 9982 }),
    ];
    const verdicts = foldTunablesCountRows(parseTunablesCountLedger(ledgerText(gap)), NOW.getTime());
    const og = verdicts.filter((v) => v.kind === 'override-gap');
    expect(og).toHaveLength(1);
    expect(og[0]).toMatchObject({
      kind: 'override-gap', censusTotal: 12100, overrideHits: 60,
      censusEstimated: 9982,
    });
    expect(og[0]!.kind === 'override-gap' && og[0]!.overrideSharePct).toBeCloseTo(60 / 12100, 6);
    expect(og[0]!.kind === 'override-gap' && og[0]!.topFiles[0]).toMatchObject({ repo: 'phantom', count: 110 });

    // A healthy override share stays silent.
    const covered = [row(3, 0, { total: 12000, with_external_override: 400 }), row(1, 0, { total: 12100, with_external_override: 410 })];
    expect(foldTunablesCountRows(parseTunablesCountLedger(ledgerText(covered)), NOW.getTime())
      .filter((v) => v.kind === 'override-gap')).toEqual([]);

    // Below the census-size bar a thin share is noise, not evidence.
    const small = [row(3, 0, { total: 500, with_external_override: 1 }), row(1, 0, { total: 600, with_external_override: 2 })];
    expect(foldTunablesCountRows(parseTunablesCountLedger(ledgerText(small)), NOW.getTime())
      .filter((v) => v.kind === 'override-gap')).toEqual([]);
    expect(TUNABLES_COUNT_OVERRIDE_MIN_TOTAL).toBe(1000);
    expect(TUNABLES_COUNT_OVERRIDE_MAX_SHARE).toBe(0.02);
  });

  it('evaluates each recorded host independently', () => {
    const climbing = parseTunablesCountLedger(ledgerText([
      row(5, 0, { total: 10000 }, 'macbook-pro'),
      row(3, 0, { total: 11000 }, 'macbook-pro'),
      row(1, 0, { total: 13000 }, 'macbook-pro'),
      row(5, 0, { total: 500, with_external_override: 0 }, 'studio-mini'),
      row(3, 0, { total: 600, with_external_override: 0 }, 'studio-mini'),
      row(1, 0, { total: 9000, with_external_override: 10 }, 'studio-mini'),
    ]));
    const verdicts = foldTunablesCountRows(climbing, NOW.getTime());
    const growthHosts = verdicts.filter((v) => v.kind === 'census-growth').map((v) => v.host);
    expect(growthHosts).toEqual(['macbook-pro', 'studio-mini']);
    const studioGrowth = verdicts.find((v) => v.kind === 'census-growth' && v.host === 'studio-mini')!;
    expect(studioGrowth.kind === 'census-growth' && studioGrowth.fromTotal).toBe(500);
    // macbook-pro's rows carry the default stale precision block while
    // studio-mini's latest census undercuts the sampled population — the
    // freshest-check comparison stays per host.
    const staleHosts = verdicts.filter((v) => v.kind === 'precision-stale').map((v) => v.host);
    expect(staleHosts).toEqual(['macbook-pro']);
  });
});

describe('tunablesCountBacklogItems', () => {
  it('turns a growing census into one item', async () => {
    const items = await tunablesCountBacklogItems({
      repo: REPO, now: NOW, ledgerPath: writeLedger([
        row(5, 0, { total: 10000, per_repo: { phantom: 8000 }, per_category: { limits_caps: 6000 } }),
        row(3, 0, { total: 11000, per_repo: { phantom: 9000 }, per_category: { limits_caps: 6600 } }),
        row(1, 0, { total: 12500, per_repo: { phantom: 10200, lexicon: 500 }, per_category: { limits_caps: 7500 } }),
      ]),
    });
    const growth = items.filter((i) => i.id.includes('census-growth'));
    expect(growth).toHaveLength(1);
    const item = growth[0]!;
    expect(item.id).toMatch(/^tunables-count-census-growth-macbook-pro-[0-9a-f]{16}$/);
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ priority: 3, repo: REPO, area: 'tunables-count' });
    expect(item.title).toContain('25.0%');
    expect(item.title).toContain('macbook-pro');
    expect(item.prompt).toContain('tunables-count.jsonl');
    expect(item.prompt).toContain('10000→12500');
    expect(item.prompt).toContain('no-change');
    expect(item.prompt).toContain('ashlr.tunables-count/v1');
  });

  it('emits separate items per verdict kind', async () => {
    const items = await tunablesCountBacklogItems({
      repo: REPO, now: NOW, ledgerPath: writeLedger([
        row(5, 0, { total: 10000, precision: precision(6, 9000) }),
        row(3, 0, { total: 11000, precision: precision(6, 9000) }),
        row(1, 0, { total: 12500, with_external_override: 60, estimated_true_tunables: 10312, precision: precision(6, 9000) }),
      ]), limit: 25,
    });
    const kinds = items.map((i) => i.id.split('-')[2]);
    expect(kinds).toEqual(['census', 'precision', 'override']);
    const ps = items.find((i) => i.id.includes('precision-stale'))!;
    expect(ps.title).toContain('days');
    expect(ps.prompt).toContain('population of 9000');
    expect(ps.prompt).toContain('38.9%');
    const og = items.find((i) => i.id.includes('override-gap'))!;
    expect(og.prompt).toContain('60 carry the R3');
    expect(og.prompt).toContain('memory-benchmark-agent-writes.ts');
  });

  it('keeps verdicts quiet on a flat healthy census', async () => {
    const items = await tunablesCountBacklogItems({
      repo: REPO, now: NOW, ledgerPath: writeLedger([
        row(5, 0, { total: 10000, with_external_override: 400 }),
        row(3, 0, { total: 10100, with_external_override: 410, precision: precision(1, 10000) }),
        row(1, 0, { total: 10200, with_external_override: 420, precision: precision(1, 10000) }),
      ]),
    });
    expect(items).toEqual([]);
  });

  it('emits only for the fleet repository', async () => {
    const file = writeLedger([
      row(5, 0, { total: 10000 }), row(3, 0, { total: 11000 }), row(1, 0, { total: 13000 }),
    ]);
    expect(await tunablesCountBacklogItems({ repo: 'ashlrai/lexicon', ledgerPath: file, now: NOW })).toEqual([]);
    expect(await tunablesCountBacklogItems({ repo: '', ledgerPath: file, now: NOW })).toEqual([]);
    const items = await tunablesCountBacklogItems({ repo: 'AshlrAI/Phantom', ledgerPath: file, now: NOW });
    expect(items.length).toBeGreaterThan(0);
    expect(items[0]).toMatchObject({ repo: 'AshlrAI/Phantom' });
  });

  it('yields nothing for a missing, unreadable or empty ledger', async () => {
    expect(await tunablesCountBacklogItems({ repo: REPO, ledgerPath: path.join(home, 'no-such.jsonl'), now: NOW })).toEqual([]);
    const dir = path.join(home, 'runs', 'ledger');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'tunables-count.jsonl'), 'garbage\n{"schema":"x"}\n');
    expect(await tunablesCountBacklogItems({ repo: REPO, now: NOW })).toEqual([]);
  });

  it('derives stable ids so a refresh re-adds nothing', async () => {
    const file = writeLedger([
      row(5, 0, { total: 10000 }), row(3, 0, { total: 11000 }), row(1, 0, { total: 13000 }),
    ]);
    const first = await tunablesCountBacklogItems({ repo: REPO, ledgerPath: file, now: NOW });
    const second = await tunablesCountBacklogItems({ repo: REPO, ledgerPath: file, now: NOW });
    expect(first.length).toBeGreaterThan(0);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
  });

  it('scrubs secret-shaped text out of recorded fields before it reaches a prompt', async () => {
    const token = `ghp_${'a'.repeat(36)}`;
    const items = await tunablesCountBacklogItems({
      repo: REPO, now: NOW,
      ledgerPath: writeLedger([
        row(5, 0, { total: 10000, precision: precision(6, 9000, { checked_by: `ops ${token}` }) }),
        row(3, 0, { total: 11000, precision: precision(6, 9000, { checked_by: `ops ${token}` }) }),
        row(1, 0, { total: 12500, with_external_override: 60, precision: precision(6, 9000, { checked_by: `ops ${token}` }) }),
      ]),
    });
    const ps = items.find((i) => i.id.includes('precision-stale'));
    expect(ps).toBeDefined();
    expect(ps!.prompt).not.toContain(token);
    expect(ps!.prompt).toContain('[REDACTED]');
  });

  it('keys verdicts by recorded host so a second host never merges into the first', async () => {
    const items = await tunablesCountBacklogItems({
      repo: REPO, now: NOW,
      ledgerPath: writeLedger([
        row(5, 0, { total: 10000 }, 'macbook-pro'),
        row(3, 0, { total: 11000 }, 'macbook-pro'),
        row(1, 0, { total: 13000 }, 'macbook-pro'),
        row(5, 0, { total: 10000 }, 'studio-mini'),
        row(3, 0, { total: 11000 }, 'studio-mini'),
        row(1, 0, { total: 13000 }, 'studio-mini'),
      ]),
    });
    const growth = items.filter((i) => i.id.includes('census-growth'));
    expect(growth).toHaveLength(2);
    expect(growth.map((i) => i.id).join(' ')).toContain('macbook-pro');
    expect(growth.map((i) => i.id).join(' ')).toContain('studio-mini');
  });

  it('reads the default ledger under the runs dir', async () => {
    process.env.ASHLR_RUNS_DIR = path.join(home, 'runs');
    writeLedger([
      row(5, 0, { total: 10000 }), row(3, 0, { total: 11000 }), row(1, 0, { total: 13000 }),
    ]);
    const items = await tunablesCountBacklogItems({ repo: REPO, now: NOW });
    expect(items.length).toBeGreaterThan(0);
  });

  it('honours the item limit', async () => {
    const rows = [
      row(5, 0, { total: 10000, precision: precision(6, 9000) }),
      row(3, 0, { total: 11000, precision: precision(6, 9000) }),
      row(1, 0, { total: 12500, with_external_override: 60, precision: precision(6, 9000) }),
    ];
    const all = await tunablesCountBacklogItems({ repo: REPO, ledgerPath: writeLedger(rows), now: NOW });
    expect(all.length).toBeGreaterThanOrEqual(3);
    const one = await tunablesCountBacklogItems({ repo: REPO, ledgerPath: writeLedger(rows), now: NOW, limit: 1 });
    expect(one).toHaveLength(1);
    expect(one[0]!.id).toBe(all[0]!.id);
  });

  it('appends tunables-count items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    try {
      process.env.ASHLR_RUNS_DIR = path.join(home, 'runs');
      writeLedger([
        row(5, 0, { total: 10000 }), row(3, 0, { total: 11000 }), row(1, 0, { total: 13000 }),
      ]);
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog(REPO, { gh: greenGh });
      const tunables = first.items.filter((i) => i.id.startsWith('tunables-count-'));
      expect(tunables.length).toBeGreaterThan(0);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(tunables)).toBe(tunables.length);
      const second = await discoverBacklog(REPO, { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('tunables-count-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('tunables-count-'))).toHaveLength(tunables.length);
    } finally {
      vi.useRealTimers();
    }
  });
});
