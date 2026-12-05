import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  CI_METRICS_BACKLOG_MAX_ITEMS,
  CI_METRICS_FUTURE_SKEW_MS,
  CI_METRICS_ITEM_HARD_MAX,
  CI_METRICS_STALE_MS,
  CI_METRICS_TTG_SLOW_S,
  ciMetricsBacklogItems,
  foldCiMetricsCells,
} from '../src/core/improve/ci-metrics-backlog.js';
import type { CiMetricEntry, CiMetrics } from '../src/core/ci-metrics.js';
import { DAILY_TTG_TARGET_S } from '../src/core/ci-metrics.js';
import { validBacklogItem } from '../src/core/cloud/backlog.js';

const REPO = 'ashlrai/phantom';
const OTHER_REPO = 'ashlrai/other';
const NOW = new Date('2026-12-01T12:00:00.000Z');
const NOW_MS = NOW.getTime();
const FRESH_STAMP = new Date(NOW_MS - 60 * 60 * 1000).toISOString();

let home: string;
let saved: { HOME?: string; ASHLR_HOME?: string };
beforeEach(() => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME };
  delete process.env.ASHLR_HOME;
  home = mkdtempSync(join(tmpdir(), 'ci-metrics-backlog-'));
  process.env.HOME = home;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(home, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Document fixtures — the CiMetrics shape saveMetrics persists.
// ---------------------------------------------------------------------------

function entry(over: Partial<CiMetricEntry> = {}): CiMetricEntry {
  return { repo: 'ashlrai/lexicon', daily_ttg_s: 21_600, lastRedRunId: 101, lastGreenRunId: 102, ...over };
}

function metrics(repos: Record<string, CiMetricEntry>, over: Partial<CiMetrics> = {}): CiMetrics {
  return { v: 1, generatedAt: FRESH_STAMP, target_s: DAILY_TTG_TARGET_S, repos, ...over };
}

function metricsFileWith(value: unknown): void {
  const dir = join(home, '.ashlr');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'ci-metrics.json'), typeof value === 'string' ? value : `${JSON.stringify(value)}\n`, 'utf8');
}

const loadDoc = (doc: CiMetrics | null) => async () => doc;

// ---------------------------------------------------------------------------
// Repo gating and missing/corrupt evidence
// ---------------------------------------------------------------------------

describe('ciMetricsBacklogItems gating', () => {
  it('emits nothing for a non-fleet repository target', async () => {
    const items = await ciMetricsBacklogItems({
      repo: OTHER_REPO,
      load: loadDoc(metrics({ 'ashlrai/lexicon': entry({ daily_ttg_s: null, lastRedRunId: 7, lastGreenRunId: null }) })),
      now: NOW,
    });
    expect(items).toEqual([]);
  });

  it('emits nothing for an empty repository target', async () => {
    expect(await ciMetricsBacklogItems({ repo: '  ', load: loadDoc(metrics({})), now: NOW })).toEqual([]);
  });

  it('emits nothing when the document is absent', async () => {
    expect(await ciMetricsBacklogItems({ repo: REPO, load: loadDoc(null), now: NOW })).toEqual([]);
  });

  it('emits nothing when the on-disk file is missing', async () => {
    expect(await ciMetricsBacklogItems({ repo: REPO, now: NOW })).toEqual([]);
  });

  it('emits nothing when the on-disk file is off-contract', async () => {
    metricsFileWith('{not json');
    expect(await ciMetricsBacklogItems({ repo: REPO, now: NOW })).toEqual([]);
    metricsFileWith({ v: 2, generatedAt: FRESH_STAMP, target_s: 7200, repos: {} });
    expect(await ciMetricsBacklogItems({ repo: REPO, now: NOW })).toEqual([]);
  });

  it('emits nothing for a healthy document', async () => {
    const items = await ciMetricsBacklogItems({
      repo: REPO,
      load: loadDoc(metrics({
        'ashlrai/lexicon': entry(),
        'ashlrai/phantom': entry({ repo: 'ashlrai/phantom', daily_ttg_s: null, lastRedRunId: null, lastGreenRunId: null }),
      })),
      now: NOW,
    });
    expect(items).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// recovery-absent cells
// ---------------------------------------------------------------------------

describe('recovery-absent cells', () => {
  it('emits one item per fleet repo whose reds never produced a measured pair', async () => {
    const items = await ciMetricsBacklogItems({
      repo: REPO,
      load: loadDoc(metrics({
        'ashlrai/lexicon': entry({ daily_ttg_s: null, lastRedRunId: 555, lastGreenRunId: null }),
        'ashlrai/phantom-secrets': entry({ repo: 'ashlrai/phantom-secrets', daily_ttg_s: null, lastRedRunId: 777, lastGreenRunId: 778 }),
        'ashlrai/locus': entry({ repo: 'ashlrai/locus' }),
      })),
      now: NOW,
    });
    expect(items).toHaveLength(2);
    for (const item of items) {
      expect(validBacklogItem(item)).not.toBeNull();
      expect(item.area).toBe('ci-metrics');
      expect(item.priority).toBe(3);
      expect(item.repo).toBe(REPO);
      expect(item.id).toMatch(/^ci-metrics-recovery-absent-[0-9a-f]{16}$/);
    }
    const lexicon = items.find((i) => i.title.includes('ashlrai/lexicon'))!;
    expect(lexicon.prompt).toContain('daily_ttg_s null');
    expect(lexicon.prompt).toContain('lastRedRunId 555');
    expect(lexicon.prompt).toContain('lastGreenRunId none recorded');
    expect(lexicon.prompt).toContain(FRESH_STAMP);
    expect(lexicon.prompt).toContain('report no-change');
    expect(lexicon.prompt).toContain('src/core/ci-metrics.ts');
  });

  it('does not fire when no red run is recorded (all-green or no runs stay unknown)', async () => {
    const items = await ciMetricsBacklogItems({
      repo: REPO,
      load: loadDoc(metrics({
        'ashlrai/lexicon': entry({ daily_ttg_s: null, lastRedRunId: null, lastGreenRunId: null }),
      })),
      now: NOW,
    });
    expect(items).toEqual([]);
  });

  it('skips entries whose repo is not a current fleet member', async () => {
    const items = await ciMetricsBacklogItems({
      repo: REPO,
      load: loadDoc(metrics({
        'ashlrai/removed-repo': entry({ repo: 'ashlrai/removed-repo', daily_ttg_s: null, lastRedRunId: 1, lastGreenRunId: null }),
        'ashlrai/lexicon': entry(),
      })),
      now: NOW,
    });
    expect(items).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// ttg-slow cells
// ---------------------------------------------------------------------------

describe('ttg-slow cells', () => {
  it('emits when the newest measured pair exceeds the slow bar', async () => {
    const items = await ciMetricsBacklogItems({
      repo: REPO,
      load: loadDoc(metrics({
        'ashlrai/lexicon': entry({ daily_ttg_s: CI_METRICS_TTG_SLOW_S + 1, lastRedRunId: 900, lastGreenRunId: 901 }),
      })),
      now: NOW,
    });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.id).toMatch(/^ci-metrics-ttg-slow-[0-9a-f]{16}$/);
    expect(item.title).toContain('ashlrai/lexicon');
    expect(item.prompt).toContain(`${CI_METRICS_TTG_SLOW_S + 1}s`);
    expect(item.prompt).toContain(`target_s ${DAILY_TTG_TARGET_S}`);
    expect(item.prompt).toContain('lastRedRunId 900');
    expect(item.prompt).toContain('lastGreenRunId 901');
  });

  it('stays quiet at the bar and for ordinary multi-hour pairs', async () => {
    const items = await ciMetricsBacklogItems({
      repo: REPO,
      load: loadDoc(metrics({
        // Exactly at the bar: not over.
        'ashlrai/lexicon': entry({ daily_ttg_s: CI_METRICS_TTG_SLOW_S }),
        // A normal pair well under a day — and still above the file's
        // unreachable target_s, which must not fire the cell.
        'ashlrai/phantom': entry({ repo: 'ashlrai/phantom', daily_ttg_s: DAILY_TTG_TARGET_S + 60 }),
      })),
      now: NOW,
    });
    expect(items).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// metrics-stale cell
// ---------------------------------------------------------------------------

describe('metrics-stale cell', () => {
  it('emits only the stale item when generatedAt is past the freshness bound, suppressing repo cells', async () => {
    const stale = new Date(NOW_MS - CI_METRICS_STALE_MS - 60_000).toISOString();
    const items = await ciMetricsBacklogItems({
      repo: REPO,
      load: loadDoc(metrics({
        'ashlrai/lexicon': entry({ daily_ttg_s: null, lastRedRunId: 555, lastGreenRunId: null }),
      }, { generatedAt: stale })),
      now: NOW,
    });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.id).toBe('ci-metrics-stale');
    expect(item.title).toContain('stale');
    expect(item.prompt).toContain(stale);
    expect(item.prompt).toContain('per-repo cells stay quiet');
    expect(item.prompt).not.toContain('ashlrai/lexicon');
  });

  it('emits the stale item for a future-dated stamp beyond the skew bound', async () => {
    const future = new Date(NOW_MS + CI_METRICS_FUTURE_SKEW_MS + 60_000).toISOString();
    const items = await ciMetricsBacklogItems({
      repo: REPO,
      load: loadDoc(metrics({}, { generatedAt: future })),
      now: NOW,
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toBe('ci-metrics-stale');
    expect(items[0]!.prompt).toContain('in the future');
  });

  it('treats a stamp inside the skew bound as fresh', async () => {
    const slight = new Date(NOW_MS + CI_METRICS_FUTURE_SKEW_MS - 60_000).toISOString();
    const items = await ciMetricsBacklogItems({
      repo: REPO,
      load: loadDoc(metrics({
        'ashlrai/lexicon': entry({ daily_ttg_s: CI_METRICS_TTG_SLOW_S + 1 }),
      }, { generatedAt: slight })),
      now: NOW,
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toMatch(/^ci-metrics-ttg-slow-/);
  });
});

// ---------------------------------------------------------------------------
// Id stability, limits and the fold helper
// ---------------------------------------------------------------------------

describe('id stability and limits', () => {
  it('derives the same ids across refreshes — never counts or timestamps', async () => {
    const doc = metrics({ 'ashlrai/lexicon': entry({ daily_ttg_s: CI_METRICS_TTG_SLOW_S + 1 }) });
    const first = await ciMetricsBacklogItems({ repo: REPO, load: loadDoc(doc), now: NOW });
    const later = await ciMetricsBacklogItems({ repo: REPO, load: loadDoc(doc), now: new Date(NOW_MS + 3_600_000) });
    expect(first.map((i) => i.id)).toEqual(later.map((i) => i.id));
  });

  it('honors the per-call limit and the hard cap', async () => {
    const repos: Record<string, CiMetricEntry> = {};
    for (const name of ['lexicon', 'locus', 'ashlr-stack', 'ashlr-plugin', 'ashlr-md', 'phantom-secrets', 'phantom']) {
      repos[`ashlrai/${name}`] = entry({ repo: `ashlrai/${name}`, daily_ttg_s: CI_METRICS_TTG_SLOW_S + name.length });
    }
    const limited = await ciMetricsBacklogItems({ repo: REPO, load: loadDoc(metrics(repos)), now: NOW, limit: 3 });
    expect(limited).toHaveLength(3);
    const all = await ciMetricsBacklogItems({ repo: REPO, load: loadDoc(metrics(repos)), now: NOW, limit: CI_METRICS_ITEM_HARD_MAX + 50 });
    expect(all.length).toBeLessThanOrEqual(CI_METRICS_BACKLOG_MAX_ITEMS);
    expect(all.length).toBeGreaterThan(0);
  });
});

describe('foldCiMetricsCells', () => {
  it('returns only the stale cell for an unstamped-age document', () => {
    const cells = foldCiMetricsCells(metrics({ 'ashlrai/lexicon': entry({ daily_ttg_s: null, lastRedRunId: 1, lastGreenRunId: null }) }, {
      generatedAt: new Date(NOW_MS - CI_METRICS_STALE_MS - 1).toISOString(),
    }), NOW_MS);
    expect(cells).toHaveLength(1);
    expect(cells[0]!.kind).toBe('metrics-stale');
  });

  it('orders repo cells by repo name for deterministic output', () => {
    const cells = foldCiMetricsCells(metrics({
      'ashlrai/phantom': entry({ repo: 'ashlrai/phantom', daily_ttg_s: null, lastRedRunId: 1, lastGreenRunId: null }),
      'ashlrai/lexicon': entry({ daily_ttg_s: CI_METRICS_TTG_SLOW_S + 1 }),
      'ashlrai/locus': entry({ repo: 'ashlrai/locus', daily_ttg_s: null, lastRedRunId: 2, lastGreenRunId: null }),
    }), NOW_MS);
    expect(cells.map((c) => ('repo' in c ? c.repo : ''))).toEqual(['ashlrai/lexicon', 'ashlrai/locus', 'ashlrai/phantom']);
  });
});

// ---------------------------------------------------------------------------
// On-disk path — the writer's own reader end to end
// ---------------------------------------------------------------------------

describe('on-disk document', () => {
  it('reads ~/.ashlr/ci-metrics.json under the test home', async () => {
    metricsFileWith(metrics({
      'ashlrai/lexicon': entry({ daily_ttg_s: null, lastRedRunId: 42, lastGreenRunId: null }),
    }));
    const items = await ciMetricsBacklogItems({ repo: REPO, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toMatch(/^ci-metrics-recovery-absent-/);
    expect(validBacklogItem(items[0]!)).not.toBeNull();
  });
});
