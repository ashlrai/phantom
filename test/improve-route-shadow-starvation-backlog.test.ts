import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  foldShadowSupplyJournal,
  routeShadowStarvationBacklogItems,
  routeShadowWitnessActive,
  ROUTE_SHADOW_MIN_MATCHED_EVIDENCE,
  ROUTE_SHADOW_STARVATION_WINDOW_MS,
  ROUTE_SHADOW_WITNESS_MIN_OBSERVED,
  shadowSupplyVerdict,
} from '../src/core/improve/route-shadow-starvation-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const DAY = 86_400_000;
const HOUR = 3_600_000;
const J = (o: Record<string, unknown>): string => JSON.stringify(o);

/** Fixed evaluation instant; fixture `at` stamps are ISO like recordShadowPolicyDecision writes. */
const NOW_MS = Date.parse('2026-11-23T12:00:00.000Z');
const NOW_S = Math.floor(NOW_MS / 1000);
/** ISO timestamp `msAgo` milliseconds before NOW_MS. */
const iso = (msAgo: number): string => new Date(NOW_MS - msAgo).toISOString();
/** Epoch seconds `msAgo` milliseconds before NOW_MS — route.explain.v1's `ts` unit. */
const sec = (msAgo: number): number => Math.floor((NOW_MS - msAgo) / 1000);

/** One advisory route.shadow.v1 record in the producer's shape; spec keys override the defaults. */
function shadowRow(atIso: string, spec: Record<string, unknown> = {}): string {
  return J({
    schema: 'route.shadow.v1',
    advisory: true,
    dispatched: false,
    at: atIso,
    policy: 'class-failure-avoidance',
    job: 'RQ-AAA1',
    repo: 'phantom',
    task_class: 'bug-fix',
    tier_hint: 'work',
    eligible_lanes: ['claude', 'codex'],
    live_lane: 'claude',
    shadow_lane: 'codex',
    disagreed: true,
    support_status: 'supported',
    reason_codes: ['task_class_failure_avoidance', 'no_escalation'],
    lane_stats: [],
    ...spec,
  });
}

/** One route.explain.v1 observed row in dispatchd's producer shape. */
function explainRow(tsSec: number, spec: Record<string, unknown> = {}): string {
  return J({
    schema: 'route.explain.v1', event: 'route.explain', ts: tsSec, advisory: true, status: 'observed',
    decision: { lane: 'claude', model: 'claude-opus-4.5', effort: 'high', speed_tier: 'workhorse', reason_codes: ['jev'] },
    duration_ms: 412, attempts: 1, candidate_count: 4,
    ...spec,
  });
}

/**
 * A witness series: ROUTE_SHADOW_WITNESS_MIN_OBSERVED + 2 observed rows
 * two hours apart ending one hour ago — span 22 h, newest fresh.
 */
function witnessRows(): string[] {
  const rows: string[] = [];
  const count = ROUTE_SHADOW_WITNESS_MIN_OBSERVED + 2;
  for (let i = 0; i < count; i++) rows.push(explainRow(sec(HOUR + i * 2 * HOUR)));
  return rows;
}

/** jobs.jsonl rows resolving the given job ids: 'fail' closes, 'good' merges, 'open' stays unresolved. */
function outcomeRows(jobs: Record<string, 'fail' | 'good' | 'open'>): string[] {
  const rows: string[] = [];
  for (const [job, kind] of Object.entries(jobs)) {
    if (kind === 'fail') rows.push(J({ job, state: 'CLOSED', ts: iso(HOUR) }));
    else if (kind === 'good') rows.push(J({ job, state: 'MERGED', ts: iso(HOUR) }));
    else rows.push(J({ job, ts: iso(HOUR) }));
  }
  return rows;
}

describe('foldShadowSupplyJournal', () => {
  it('keeps only in-window route.shadow.v1 records of the producer contract', () => {
    const rows = [
      shadowRow(iso(0)),
      shadowRow(iso(HOUR)),
      // Wrong schema, wrong advisory/dispatched, unknown policy, bad repo, bad support, bad at, non-JSON.
      J({ ...JSON.parse(shadowRow(iso(0))), schema: 'other.v9' }),
      J({ ...JSON.parse(shadowRow(iso(0))), advisory: false }),
      J({ ...JSON.parse(shadowRow(iso(0))), dispatched: true }),
      shadowRow(iso(0), { policy: 'made-up-policy' }),
      shadowRow(iso(0), { repo: 'not a repo!' }),
      shadowRow(iso(0), { support_status: 'maybe' }),
      shadowRow('not a date'),
      'not json {"schema":"route.shadow.v1"',
      '',
      // Out-of-window and beyond the +300 s skew: skipped as non-evidence, not invalid.
      shadowRow(iso(ROUTE_SHADOW_STARVATION_WINDOW_MS + 10_000)),
      shadowRow(new Date(NOW_MS + 600_000).toISOString()),
    ].join('\n');
    const fold = foldShadowSupplyJournal(rows, NOW_MS, ROUTE_SHADOW_STARVATION_WINDOW_MS);
    expect(fold.records).toBe(2);
    // The wrong-schema row never reaches the parse — the schema prefilter
    // skips it silently; the seven route.shadow.v1 claimants that fail the
    // contract all count invalid. Out-of-window/future rows are skipped.
    expect(fold.invalidRows).toBe(7);
    expect(fold.supported).toBe(2);
    expect(fold.supportedWithJob).toBe(2);
    expect(fold.supportedNoJob).toBe(0);
    expect(fold.disagreedSupported).toBe(2);
    expect(fold.days.size).toBe(1);
  });

  it('counts support statuses and joinability separately', () => {
    const rows = [
      shadowRow(iso(0), { job: 'RQ-A1' }),                                    // supported + job
      shadowRow(iso(HOUR), { job: 'RQ-A2', disagreed: false }),               // stored flag never trusted
      shadowRow(iso(2 * HOUR), { job: null }),                                // supported, structurally unjoinable
      shadowRow(iso(3 * HOUR), { support_status: 'insufficient_support', shadow_lane: 'claude' }),
      shadowRow(iso(4 * HOUR), { support_status: 'no_candidates', shadow_lane: null, live_lane: 'claude' }),
      shadowRow(iso(5 * HOUR), { job: 'RQ-A3', live_lane: 'codex', shadow_lane: 'codex' }), // agreement — supported, not disagreed
    ].join('\n');
    const fold = foldShadowSupplyJournal(rows, NOW_MS, ROUTE_SHADOW_STARVATION_WINDOW_MS);
    expect(fold.records).toBe(6);
    expect(fold.supported).toBe(4);
    expect(fold.insufficientSupport).toBe(1);
    expect(fold.noCandidates).toBe(1);
    expect(fold.supportedWithJob).toBe(3);
    expect(fold.supportedNoJob).toBe(1);
    // A1, A2 (recomputed live!==shadow despite disagreed:false), the job-less
    // row and the agreeing A3: disagreements are A1+A2+jobless = 3; A3 agrees.
    expect(fold.disagreedSupported).toBe(3);
    expect(fold.pending).toHaveLength(4);
  });

  it('scopes supply metrics to the class-failure-avoidance policy — other registered policies never inflate matched evidence', () => {
    const rows = [
      // Valid tune-weights supported records would otherwise masquerade as
      // promotion-gate evidence for the policy this feed watches.
      shadowRow(iso(0), { job: 'RQ-TW1', policy: 'tune-weights' }),
      shadowRow(iso(HOUR), { job: 'RQ-TW2', policy: 'tune-weights', support_status: 'insufficient_support' }),
      shadowRow(iso(2 * HOUR), { job: 'RQ-C1' }),
    ].join('\n');
    const fold = foldShadowSupplyJournal(rows, NOW_MS, ROUTE_SHADOW_STARVATION_WINDOW_MS);
    expect(fold.records).toBe(1);
    expect(fold.supported).toBe(1);
    expect(fold.insufficientSupport).toBe(0);
    expect(fold.pending).toHaveLength(1);
    const onlyTw = foldShadowSupplyJournal(
      [shadowRow(iso(0), { job: 'RQ-TW3', policy: 'tune-weights' })].join('\n'),
      NOW_MS, ROUTE_SHADOW_STARVATION_WINDOW_MS,
    );
    expect(onlyTw.records).toBe(0);
    expect(onlyTw.supported).toBe(0);
  });
});

describe('shadowSupplyVerdict', () => {
  const map = (entries: Record<string, { merged: boolean | null; reverted: boolean | null; repo?: string | null }>) =>
    new Map(Object.entries(entries).map(([k, v]) => [k, { repo: null, ...v }]));

  it('counts only supported records joined to resolved outcomes', () => {
    const fold = foldShadowSupplyJournal([
      shadowRow(iso(0), { job: 'RQ-V1' }),
      shadowRow(iso(HOUR), { job: 'RQ-V2' }),
      shadowRow(iso(2 * HOUR), { job: 'RQ-V3' }),
      shadowRow(iso(3 * HOUR), { job: 'RQ-V4' }),
      shadowRow(iso(4 * HOUR), { job: null }),
      shadowRow(iso(5 * HOUR), { job: 'RQ-V5', support_status: 'insufficient_support' }),
    ].join('\n'), NOW_MS, ROUTE_SHADOW_STARVATION_WINDOW_MS);
    const verdict = shadowSupplyVerdict(fold, map({
      'RQ-V1': { merged: true, reverted: null },    // good
      'RQ-V2': { merged: false, reverted: null },   // failure
      'RQ-V3': { merged: null, reverted: true },    // failure (reverted alone)
      'RQ-V4': { merged: null, reverted: null },    // unresolved
      'RQ-V5': { merged: true, reverted: null },    // insufficient_support — never pending, never counted
    }));
    expect(verdict).toMatchObject({ matched: 3, good: 1, failures: 2, unresolvedJoinable: 1, noJob: 1 });
  });

  it('applies the report repo-match guard and treats a missing map as all-unresolved', () => {
    const fold = foldShadowSupplyJournal([
      shadowRow(iso(0), { job: 'RQ-W1', repo: 'phantom' }),
      shadowRow(iso(HOUR), { job: 'RQ-W2', repo: 'otherrepo' }),
    ].join('\n'), NOW_MS, ROUTE_SHADOW_STARVATION_WINDOW_MS);
    const guarded = shadowSupplyVerdict(fold, map({
      'RQ-W1': { merged: true, reverted: null, repo: 'lexicon' },  // repo mismatch → unresolved
      'RQ-W2': { merged: true, reverted: null },                  // joins otherrepo's own record
    }));
    expect(guarded.matched).toBe(1);
    expect(guarded.unresolvedJoinable).toBe(1);
    // No outcome map at all: every joinable record stays unresolved — unknown, never zeroed into matched.
    const blind = shadowSupplyVerdict(fold);
    expect(blind.matched).toBe(0);
    expect(blind.unresolvedJoinable).toBe(2);
  });
});

describe('routeShadowWitnessActive', () => {
  const digest = (over: Record<string, unknown> = {}) => ({
    state: 'read', observed: ROUTE_SHADOW_WITNESS_MIN_OBSERVED + 2,
    oldest_ts: sec(22 * HOUR), newest_ts: sec(HOUR), truncated: false, ...over,
  });

  it('requires read state, the observed bar, a sustained span and a fresh newest row', () => {
    expect(routeShadowWitnessActive(digest(), NOW_MS, ROUTE_SHADOW_STARVATION_WINDOW_MS)).not.toBeNull();
    expect(routeShadowWitnessActive(digest({ state: 'missing' }), NOW_MS, ROUTE_SHADOW_STARVATION_WINDOW_MS)).toBeNull();
    expect(routeShadowWitnessActive(digest({ observed: ROUTE_SHADOW_WITNESS_MIN_OBSERVED - 1 }), NOW_MS, ROUTE_SHADOW_STARVATION_WINDOW_MS)).toBeNull();
    // A one-hour burst is not sustained routing.
    expect(routeShadowWitnessActive(digest({ oldest_ts: sec(HOUR + 3_600), newest_ts: sec(HOUR) }), NOW_MS, ROUTE_SHADOW_STARVATION_WINDOW_MS)).toBeNull();
    // Newest row older than the window: the fleet routed historically, not now.
    expect(routeShadowWitnessActive(digest({ newest_ts: sec(ROUTE_SHADOW_STARVATION_WINDOW_MS + DAY), oldest_ts: sec(ROUTE_SHADOW_STARVATION_WINDOW_MS + 2 * DAY) }), NOW_MS, ROUTE_SHADOW_STARVATION_WINDOW_MS)).toBeNull();
    // Newest row beyond the future skew is corrupt, not fresh.
    expect(routeShadowWitnessActive(digest({ newest_ts: NOW_S + 3_600, oldest_ts: NOW_S - 20 * HOUR }), NOW_MS, ROUTE_SHADOW_STARVATION_WINDOW_MS)).toBeNull();
  });
});

describe('routeShadowStarvationBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'route-shadow-starvation-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  /** A runs dir whose metrics journals carry the given rows; shadow/explain/jobs files are optional. */
  async function runsDir(name: string, spec: { shadow?: string[]; explain?: string[]; jobs?: string[] } = {}): Promise<string> {
    const dir = join(home, name);
    await mkdir(join(dir, 'metrics'), { recursive: true });
    if (spec.shadow !== undefined) await writeFile(join(dir, 'metrics', 'route.shadow.jsonl'), spec.shadow.join('\n') + '\n');
    if (spec.explain !== undefined) await writeFile(join(dir, 'metrics', 'route.explain.jsonl'), spec.explain.join('\n') + '\n');
    if (spec.jobs !== undefined) await writeFile(join(dir, 'metrics', 'jobs.jsonl'), spec.jobs.join('\n') + '\n');
    return dir;
  }

  it('emits one item when the shadow journal is missing while the fleet routes', async () => {
    const dir = await runsDir('runs-missing', { explain: witnessRows() });
    const items = await routeShadowStarvationBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW_MS) });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'route-shadow' });
    expect(item.id).toMatch(/^route-shadow-starvation-[0-9a-f]{16}$/);
    expect(item.prompt).toContain('does not exist');
    expect(item.prompt).toContain('route.shadow.jsonl');
    expect(item.prompt).toContain('route.explain.jsonl');
    expect(item.prompt).toContain('prospective matched evidence');
    expect(item.prompt).toContain('no-change');
  });

  it('emits when records exist but produce no matched evidence, and when supply is a trickle', async () => {
    // Records exist, all insufficient_support — zero supported picks, zero matched.
    const dry = await runsDir('runs-dry', {
      explain: witnessRows(),
      shadow: [
        shadowRow(iso(0), { support_status: 'insufficient_support', shadow_lane: 'claude' }),
        shadowRow(iso(HOUR), { support_status: 'no_candidates', shadow_lane: null }),
      ],
    });
    const dryItems = await routeShadowStarvationBacklogItems({ repo: 'ashlrai/phantom', runsDir: dry, now: new Date(NOW_MS) });
    expect(dryItems).toHaveLength(1);
    expect(dryItems[0]!.prompt).toContain('none of them produced prospective matched evidence');

    // Two supported records join to resolved outcomes — below the recurring bar of three.
    const trickle = await runsDir('runs-trickle', {
      explain: witnessRows(),
      shadow: [shadowRow(iso(0), { job: 'RQ-T1' }), shadowRow(iso(HOUR), { job: 'RQ-T2' })],
      jobs: outcomeRows({ 'RQ-T1': 'good', 'RQ-T2': 'fail' }),
    });
    const trickleItems = await routeShadowStarvationBacklogItems({ repo: 'ashlrai/phantom', runsDir: trickle, now: new Date(NOW_MS) });
    expect(trickleItems).toHaveLength(1);
    expect(trickleItems[0]!.prompt).toContain('trickle');
    expect(trickleItems[0]!.prompt).toContain(`${ROUTE_SHADOW_MIN_MATCHED_EVIDENCE}`);
  });

  it('emits nothing without a witness, for another repository, or when supply is healthy', async () => {
    const explain = witnessRows();
    // No typed journal at all — routing activity unproven.
    const noWitness = await runsDir('runs-nowitness', {});
    expect(await routeShadowStarvationBacklogItems({ repo: 'ashlrai/phantom', runsDir: noWitness, now: new Date(NOW_MS) })).toEqual([]);

    // Typed journal present but only 'unavailable' rows — no observed decisions.
    const unavailable = await runsDir('runs-unavailable', {});
    await writeFile(join(unavailable, 'metrics', 'route.explain.jsonl'),
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((i) => J({
        schema: 'route.explain.v1', event: 'route.explain', ts: sec(HOUR + i * 2 * HOUR), advisory: true, status: 'unavailable',
      })).join('\n') + '\n');
    expect(await routeShadowStarvationBacklogItems({ repo: 'ashlrai/phantom', runsDir: unavailable, now: new Date(NOW_MS) })).toEqual([]);

    // A burst, not sustained routing: 12 observed rows inside two hours.
    const burst = await runsDir('runs-burst', {
      explain: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((i) => explainRow(sec(HOUR + i * 600_000))),
    });
    expect(await routeShadowStarvationBacklogItems({ repo: 'ashlrai/phantom', runsDir: burst, now: new Date(NOW_MS) })).toEqual([]);

    // Healthy supply: three supported records joined to resolved outcomes reach the bar.
    const healthy = await runsDir('runs-healthy', {
      explain,
      shadow: [shadowRow(iso(0), { job: 'RQ-H1' }), shadowRow(iso(HOUR), { job: 'RQ-H2' }), shadowRow(iso(2 * HOUR), { job: 'RQ-H3' })],
      jobs: outcomeRows({ 'RQ-H1': 'good', 'RQ-H2': 'fail', 'RQ-H3': 'good' }),
    });
    expect(await routeShadowStarvationBacklogItems({ repo: 'ashlrai/phantom', runsDir: healthy, now: new Date(NOW_MS) })).toEqual([]);
    // Another repository never inherits fleet-machinery items.
    const starved = await runsDir('runs-starved', { explain });
    expect(await routeShadowStarvationBacklogItems({ repo: 'ashlrai/lexicon', runsDir: starved, now: new Date(NOW_MS) })).toEqual([]);
    expect(await routeShadowStarvationBacklogItems({ repo: '', runsDir: starved, now: new Date(NOW_MS) })).toEqual([]);
  });

  it('treats unverifiable evidence honestly: unreadable journals and joins emit nothing', async () => {
    const explain = witnessRows();
    // Shadow journal path is a directory — 'not-file', cannot characterize.
    const notFile = join(home, 'runs-notfile');
    await mkdir(join(notFile, 'metrics', 'route.shadow.jsonl'), { recursive: true });
    await writeFile(join(notFile, 'metrics', 'route.explain.jsonl'), explain.join('\n') + '\n');
    expect(await routeShadowStarvationBacklogItems({ repo: 'ashlrai/phantom', runsDir: notFile, now: new Date(NOW_MS) })).toEqual([]);

    // Joinable supported records exist but the outcome ledger is a directory —
    // 'not-file' leaves the join unverifiable: unknown stays unknown, no item.
    const badOutcomes = await runsDir('runs-badoutcomes', {
      explain,
      shadow: [shadowRow(iso(0), { job: 'RQ-J1' })],
    });
    await rm(join(badOutcomes, 'metrics', 'jobs.jsonl'), { force: true });
    await mkdir(join(badOutcomes, 'metrics', 'jobs.jsonl'), { recursive: true });
    expect(await routeShadowStarvationBacklogItems({ repo: 'ashlrai/phantom', runsDir: badOutcomes, now: new Date(NOW_MS) })).toEqual([]);

    // Job-less supported evals need no outcome read at all — they are
    // structurally unjoinable, so matched is certainly zero and the item emits.
    const noJobs = await runsDir('runs-nojobs', {
      explain,
      shadow: [shadowRow(iso(0), { job: null })],
    });
    const items = await routeShadowStarvationBacklogItems({ repo: 'ashlrai/phantom', runsDir: noJobs, now: new Date(NOW_MS) });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('carried none');
  });

  it('derives a stable id so a refresh re-adds nothing and honours discovery dedup', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW_MS);
    try {
      const runs = join(home, '.ashlr-runs');
      await mkdir(join(runs, 'metrics'), { recursive: true });
      await writeFile(join(runs, 'metrics', 'route.explain.jsonl'), witnessRows().join('\n') + '\n');
      // No route.shadow.jsonl — the missing-journal starvation case.
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      const starved = first.items.filter((i) => i.id.startsWith('route-shadow-starvation-'));
      expect(starved).toHaveLength(1);
      expect(starved[0]!.area).toBe('route-shadow');
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(starved)).toBe(1);
      const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('route-shadow-starvation-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('route-shadow-starvation-'))).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
