import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  foldShadowPolicyJournal,
  resolveShadowPolicyPairs,
  shadowPolicyEvidenceBacklogItems,
  SHADOW_POLICY_EVIDENCE_MIN_DISAGREED,
  SHADOW_POLICY_EVIDENCE_MIN_PAIRS,
  SHADOW_POLICY_EVIDENCE_WINDOW_MS,
} from '../src/core/improve/shadow-policy-evidence-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';
import { SHADOW_POLICY_NAMES } from '../src/core/router/shadow-policy.js';

const DAY = 86_400_000;
const HOUR = 3_600_000;
const J = (o: Record<string, unknown>): string => JSON.stringify(o);

/** Fixed evaluation instant; fixture `at` stamps are ISO like recordShadowPolicyDecision writes. */
const NOW_MS = Date.parse('2026-11-23T12:00:00.000Z');
/** ISO timestamp `msAgo` milliseconds before NOW_MS. */
const iso = (msAgo: number): string => new Date(NOW_MS - msAgo).toISOString();

/** One advisory route.shadow.v1 record in the producer's shape; spec keys override the defaults. */
function shadowRow(atIso: string, spec: Record<string, unknown> = {}): string {
  return J({
    schema: 'route.shadow.v1',
    advisory: true,
    dispatched: false,
    at: atIso,
    policy: 'tune-weights',
    job: 'RQ-E01',
    repo: 'phantom',
    task_class: 'bug-fix',
    work_class: 'standard',
    tier_hint: 'work',
    eligible_lanes: ['claude', 'codex'],
    live_lane: 'claude',
    shadow_lane: 'codex',
    disagreed: true,
    support_status: 'supported',
    reason_codes: ['tune_weight_preference', 'no_escalation'],
    lane_stats: [],
    ...spec,
  });
}

/** A both-lanes record: disagreed picks codex over live claude; agreed echoes claude. */
function pairRow(policy: string, job: string, disagreed: boolean, atIso: string): string {
  return shadowRow(atIso, {
    policy,
    job,
    live_lane: 'claude',
    shadow_lane: disagreed ? 'codex' : 'claude',
    disagreed,
    reason_codes: disagreed ? ['tune_weight_preference', 'no_escalation'] : ['live_weight_best'],
  });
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

/** A run of `count` hourly records for one policy — the first `disagreed` disagree, the rest agree. */
function evidenceRun(policy: string, count: number, disagreed: number, jobPrefix: string): string[] {
  const rows: string[] = [];
  for (let i = 0; i < count; i++) {
    rows.push(pairRow(policy, `${jobPrefix}${String(i + 1).padStart(2, '0')}`, i < disagreed, iso(i * HOUR)));
  }
  return rows;
}

/** jobs map resolving every generated id in an evidenceRun as 'good'. */
function allGood(count: number, jobPrefix: string): Record<string, 'good'> {
  const jobs: Record<string, 'good'> = {};
  for (let i = 1; i <= count; i++) jobs[`${jobPrefix}${String(i).padStart(2, '0')}`] = 'good';
  return jobs;
}

describe('foldShadowPolicyJournal', () => {
  it('keeps only in-window route.shadow.v1 records of the producer contract, grouped per policy', () => {
    const rows = [
      shadowRow(iso(0)),
      shadowRow(iso(HOUR), { policy: 'class-failure-avoidance', job: 'RQ-C01' }),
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
      shadowRow(iso(SHADOW_POLICY_EVIDENCE_WINDOW_MS + 10_000)),
      shadowRow(new Date(NOW_MS + 600_000).toISOString()),
    ].join('\n');
    const fold = foldShadowPolicyJournal(rows, NOW_MS, SHADOW_POLICY_EVIDENCE_WINDOW_MS);
    expect(fold.records).toBe(2);
    // The wrong-schema row never reaches the parse — the schema prefilter
    // skips it silently; the seven route.shadow.v1 claimants that fail the
    // contract all count invalid. Out-of-window/future rows are skipped.
    expect(fold.invalidRows).toBe(7);
    expect(fold.policies.size).toBe(2);
    const tw = fold.policies.get('tune-weights')!;
    const cfa = fold.policies.get('class-failure-avoidance')!;
    expect(tw.records).toBe(1);
    expect(cfa.records).toBe(1);
    // Both default rows disagree (live claude vs shadow codex) and carry both lanes.
    expect(tw.disagreed).toBe(1);
    expect(tw.pending).toHaveLength(1);
    expect(tw.supported).toBe(1);
  });

  it('counts support statuses and collects only both-lane records as pending', () => {
    const rows = [
      pairRow('tune-weights', 'RQ-P1', true, iso(0)),                                  // supported + disagreed
      pairRow('tune-weights', 'RQ-P2', false, iso(HOUR)),                             // supported + agreed
      shadowRow(iso(2 * HOUR), { job: null, policy: 'tune-weights', shadow_lane: 'claude' }), // supported + agreed, job-less
      shadowRow(iso(3 * HOUR), { job: 'RQ-P4', policy: 'tune-weights', support_status: 'insufficient_support', shadow_lane: 'claude' }), // echo — pending, never disagreed
      shadowRow(iso(4 * HOUR), { job: 'RQ-P5', policy: 'tune-weights', support_status: 'no_candidates', shadow_lane: null }),           // no shadow pick — never pending
    ].join('\n');
    const fold = foldShadowPolicyJournal(rows, NOW_MS, SHADOW_POLICY_EVIDENCE_WINDOW_MS);
    const cell = fold.policies.get('tune-weights')!;
    expect(cell.records).toBe(5);
    expect(cell.supported).toBe(3);
    expect(cell.insufficientSupport).toBe(1);
    expect(cell.noCandidates).toBe(1);
    // Only the one true disagreement counts — echoes and no_candidates never do.
    expect(cell.disagreed).toBe(1);
    // Pending = both lanes recorded: P1, P2, job-less, P4-echo = 4; P5 has no shadow lane.
    expect(cell.pending).toHaveLength(4);
    expect(cell.pending.filter((p) => p.job === null)).toHaveLength(1);
  });

  it('recomputes disagreement — the stored disagreed flag is never trusted', () => {
    const rows = [
      // Stored disagreed:false but live !== shadow — still a disagreement.
      pairRow('tune-weights', 'RQ-D1', true, iso(0)),
      // Stored disagreed:true but live === shadow — agreement, never divergence.
      pairRow('tune-weights', 'RQ-D2', false, iso(HOUR)),
    ].map((r, i) => {
      const o = JSON.parse(r);
      o['disagreed'] = i === 0 ? false : true;
      return J(o);
    }).join('\n');
    const fold = foldShadowPolicyJournal(rows, NOW_MS, SHADOW_POLICY_EVIDENCE_WINDOW_MS);
    const cell = fold.policies.get('tune-weights')!;
    expect(cell.disagreed).toBe(1);
    expect(cell.pending.map((p) => p.disagreed)).toEqual([true, false]);
  });
});

describe('resolveShadowPolicyPairs', () => {
  const map = (entries: Record<string, { merged: boolean | null; reverted: boolean | null; repo?: string | null }>) =>
    new Map(Object.entries(entries).map(([k, v]) => [k, { repo: null, ...v }]));

  it('counts only both-lane records joined to resolved outcomes, applying the repo-match guard', () => {
    const fold = foldShadowPolicyJournal([
      pairRow('tune-weights', 'RQ-V1', true, iso(0)),
      pairRow('tune-weights', 'RQ-V2', true, iso(DAY)),
      pairRow('tune-weights', 'RQ-V3', false, iso(2 * DAY)),
      pairRow('tune-weights', 'RQ-V4', true, iso(3 * HOUR)),
      shadowRow(iso(4 * HOUR), { job: null, policy: 'tune-weights' }),
      pairRow('tune-weights', 'RQ-V5', true, iso(5 * HOUR)),
    ].join('\n'), NOW_MS, SHADOW_POLICY_EVIDENCE_WINDOW_MS);
    resolveShadowPolicyPairs(fold, map({
      'RQ-V1': { merged: true, reverted: null },    // good + disagreed
      'RQ-V2': { merged: false, reverted: null },   // failure + disagreed
      'RQ-V3': { merged: null, reverted: true },    // failure + agreed
      'RQ-V4': { merged: null, reverted: null },    // unresolved
      'RQ-V5': { merged: true, reverted: null, repo: 'lexicon' }, // repo mismatch → unresolved
    }));
    const cell = fold.policies.get('tune-weights')!;
    expect(cell.pairs).toBe(3);
    expect(cell.pairsGood).toBe(1);
    expect(cell.pairsFailures).toBe(2);
    expect(cell.pairsDisagreed).toBe(2);
    expect(cell.unresolvedJoinable).toBe(2);
    expect(cell.noJobPairs).toBe(1);
    expect(cell.pairDays.size).toBe(3);
    // A second resolve is a no-op — pending was drained.
    resolveShadowPolicyPairs(fold, map({}));
    expect(cell.pairs).toBe(3);
  });
});

describe('shadowPolicyEvidenceBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'shadow-policy-evidence-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  /** A runs dir whose metrics journals carry the given rows. */
  async function runsDir(name: string, spec: { shadow?: string[]; jobs?: string[] } = {}): Promise<string> {
    const dir = join(home, name);
    await mkdir(join(dir, 'metrics'), { recursive: true });
    if (spec.shadow !== undefined) await writeFile(join(dir, 'metrics', 'route.shadow.jsonl'), spec.shadow.join('\n') + '\n');
    if (spec.jobs !== undefined) await writeFile(join(dir, 'metrics', 'jobs.jsonl'), spec.jobs.join('\n') + '\n');
    return dir;
  }

  it('emits one item per policy whose resolved pairs clear both bars', async () => {
    // tune-weights, class-failure-avoidance, ci-first-pass,
    // wall-time-per-merge, review-acceptance, merge-latency,
    // empty-finish-rate, merge-queue-friction, review-load,
    // launch-failure-rate, provider-wall-rate, empty-error-rate and
    // pool-throttle-rate:
    // MIN_PAIRS resolved pairs each, enough disagreed to clear
    // MIN_DISAGREED — over both bars.
    const pairs = SHADOW_POLICY_EVIDENCE_MIN_PAIRS;
    const shadow = [
      ...evidenceRun('tune-weights', pairs, SHADOW_POLICY_EVIDENCE_MIN_DISAGREED + 4, 'RQ-T'),
      ...evidenceRun('class-failure-avoidance', pairs, SHADOW_POLICY_EVIDENCE_MIN_DISAGREED + 1, 'RQ-C'),
      ...evidenceRun('ci-first-pass', pairs, SHADOW_POLICY_EVIDENCE_MIN_DISAGREED + 2, 'RQ-I'),
      ...evidenceRun('wall-time-per-merge', pairs, SHADOW_POLICY_EVIDENCE_MIN_DISAGREED + 3, 'RQ-W'),
      ...evidenceRun('review-acceptance', pairs, SHADOW_POLICY_EVIDENCE_MIN_DISAGREED + 4, 'RQ-R'),
      ...evidenceRun('merge-latency', pairs, SHADOW_POLICY_EVIDENCE_MIN_DISAGREED + 5, 'RQ-M'),
      ...evidenceRun('empty-finish-rate', pairs, SHADOW_POLICY_EVIDENCE_MIN_DISAGREED + 6, 'RQ-E'),
      ...evidenceRun('merge-queue-friction', pairs, SHADOW_POLICY_EVIDENCE_MIN_DISAGREED + 7, 'RQ-Q'),
      ...evidenceRun('review-load', pairs, SHADOW_POLICY_EVIDENCE_MIN_DISAGREED + 8, 'RQ-L'),
      ...evidenceRun('launch-failure-rate', pairs, SHADOW_POLICY_EVIDENCE_MIN_DISAGREED + 9, 'RQ-F'),
      ...evidenceRun('provider-wall-rate', pairs, SHADOW_POLICY_EVIDENCE_MIN_DISAGREED + 10, 'RQ-P'),
      ...evidenceRun('empty-error-rate', pairs, SHADOW_POLICY_EVIDENCE_MIN_DISAGREED + 11, 'RQ-X'),
      ...evidenceRun('pool-throttle-rate', pairs, SHADOW_POLICY_EVIDENCE_MIN_DISAGREED + 12, 'RQ-Y'),
    ];
    const jobs = { ...allGood(pairs, 'RQ-T'), ...allGood(pairs, 'RQ-C'), ...allGood(pairs, 'RQ-I'), ...allGood(pairs, 'RQ-W'), ...allGood(pairs, 'RQ-R'), ...allGood(pairs, 'RQ-M'), ...allGood(pairs, 'RQ-E'), ...allGood(pairs, 'RQ-Q'), ...allGood(pairs, 'RQ-L'), ...allGood(pairs, 'RQ-F'), ...allGood(pairs, 'RQ-P'), ...allGood(pairs, 'RQ-X'), ...allGood(pairs, 'RQ-Y') };
    const dir = await runsDir('runs-both', { shadow, jobs: outcomeRows(jobs) });
    const items = await shadowPolicyEvidenceBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW_MS) });
    expect(items).toHaveLength(13);
    for (const item of items) {
      expect(validBacklogItem(item)).not.toBeNull();
      expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'route-shadow' });
      expect(item.id).toMatch(/^shadow-policy-evidence-[0-9a-f]{16}$/);
      expect(item.prompt).toContain('phm route shadow report --policy');
      expect(item.prompt).toContain('prospective matched evidence');
      expect(item.prompt).toContain('no-change');
    }
    // The title quotes the policy name; the prompt body names every policy in its guidance.
    const tw = items.find((i) => i.title.includes("'tune-weights'"))!;
    const cfa = items.find((i) => i.title.includes("'class-failure-avoidance'"))!;
    const ci = items.find((i) => i.title.includes("'ci-first-pass'"))!;
    const wt = items.find((i) => i.title.includes("'wall-time-per-merge'"))!;
    const ra = items.find((i) => i.title.includes("'review-acceptance'"))!;
    const ml = items.find((i) => i.title.includes("'merge-latency'"))!;
    const ef = items.find((i) => i.title.includes("'empty-finish-rate'"))!;
    const mq = items.find((i) => i.title.includes("'merge-queue-friction'"))!;
    const rl = items.find((i) => i.title.includes("'review-load'"))!;
    const lf = items.find((i) => i.title.includes("'launch-failure-rate'"))!;
    const pw = items.find((i) => i.title.includes("'provider-wall-rate'"))!;
    const ee = items.find((i) => i.title.includes("'empty-error-rate'"))!;
    const pt = items.find((i) => i.title.includes("'pool-throttle-rate'"))!;
    expect(tw.prompt).toContain('8 resolved record');
    expect(tw.prompt).toContain('6 disagreed');
    expect(cfa.prompt).toContain('3 disagreed');
    expect(ci.prompt).toContain('CI first-pass rate');
    expect(wt.prompt).toContain('wall time');
    expect(ra.prompt).toContain('review accept rate');
    expect(ml.prompt).toContain('opened-to-merged latency');
    expect(ef.prompt).toContain('empty-finish rate');
    expect(mq.prompt).toContain('merge-queue friction rate');
    expect(rl.prompt).toContain('review-gate findings count');
    expect(lf.prompt).toContain('launch-failure rate');
    expect(pw.prompt).toContain('provider-wall rate');
    expect(ee.prompt).toContain('empty-error rate');
    expect(pt.prompt).toContain('slot-throttle rate');
    // Stable ids: a refresh re-derives the same item, never a twin.
    const again = await shadowPolicyEvidenceBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW_MS) });
    expect(again.map((i) => i.id).sort()).toEqual(items.map((i) => i.id).sort());
  });

  it('emits for every registered policy past the bars — the registry, not a lagging literal, bounds the feed', async () => {
    // The retired fixed cap (14) predated most of the registry: policies
    // ranked below it by resolved pairs could never surface a promotion
    // item. Every registered policy crossing both bars must emit — the
    // feed's bound derives from SHADOW_POLICY_NAMES itself.
    expect(SHADOW_POLICY_NAMES.length).toBeGreaterThan(14);
    const pairs = SHADOW_POLICY_EVIDENCE_MIN_PAIRS;
    const shadow: string[] = [];
    const jobs: Record<string, 'good'> = {};
    SHADOW_POLICY_NAMES.forEach((policy, i) => {
      const prefix = `RQ-V${String(i).padStart(2, '0')}`;
      shadow.push(...evidenceRun(policy, pairs, SHADOW_POLICY_EVIDENCE_MIN_DISAGREED, prefix));
      Object.assign(jobs, allGood(pairs, prefix));
    });
    const dir = await runsDir('runs-registry', { shadow, jobs: outcomeRows(jobs) });
    const items = await shadowPolicyEvidenceBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW_MS) });
    expect(items).toHaveLength(SHADOW_POLICY_NAMES.length);
    for (const item of items) {
      expect(validBacklogItem(item)).not.toBeNull();
      expect(item).toMatchObject({ priority: 3, area: 'route-shadow' });
      expect(item.id).toMatch(/^shadow-policy-evidence-[0-9a-f]{16}$/);
    }
    // An explicit limit still bounds the call below the registry size.
    const capped = await shadowPolicyEvidenceBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW_MS), limit: 3 });
    expect(capped).toHaveLength(3);
  });

  it('emits nothing below the pairs bar, below the disagreed bar, or with unresolved outcomes', async () => {
    const pairs = SHADOW_POLICY_EVIDENCE_MIN_PAIRS;
    // Fewer than MIN_PAIRS resolved pairs.
    const thin = await runsDir('runs-thin', {
      shadow: evidenceRun('tune-weights', pairs - 3, pairs - 3, 'RQ-A'),
      jobs: outcomeRows(allGood(pairs - 3, 'RQ-A')),
    });
    expect(await shadowPolicyEvidenceBacklogItems({ repo: 'ashlrai/phantom', runsDir: thin, now: new Date(NOW_MS) })).toEqual([]);

    // MIN_PAIRS resolved pairs but under MIN_DISAGREED disagreed — the rest agree.
    const agreed = await runsDir('runs-agreed', {
      shadow: evidenceRun('tune-weights', pairs, SHADOW_POLICY_EVIDENCE_MIN_DISAGREED - 1, 'RQ-B'),
      jobs: outcomeRows(allGood(pairs, 'RQ-B')),
    });
    expect(await shadowPolicyEvidenceBacklogItems({ repo: 'ashlrai/phantom', runsDir: agreed, now: new Date(NOW_MS) })).toEqual([]);

    // Enough disagreed records but outcomes never resolve — pairs stay zero.
    const open = await runsDir('runs-open', {
      shadow: evidenceRun('tune-weights', pairs, pairs, 'RQ-D'),
      jobs: outcomeRows(Object.fromEntries(Array.from({ length: pairs }, (_, i) => [`RQ-D${String(i + 1).padStart(2, '0')}`, 'open' as const]))),
    });
    expect(await shadowPolicyEvidenceBacklogItems({ repo: 'ashlrai/phantom', runsDir: open, now: new Date(NOW_MS) })).toEqual([]);

    // Disagreed records exist but carry no job id — structurally unjoinable.
    const noJobs = await runsDir('runs-nojobs', {
      shadow: Array.from({ length: 8 }, (_, i) => shadowRow(iso(i * HOUR), { policy: 'tune-weights', job: null })),
    });
    expect(await shadowPolicyEvidenceBacklogItems({ repo: 'ashlrai/phantom', runsDir: noJobs, now: new Date(NOW_MS) })).toEqual([]);
  });

  it('emits nothing for another repository, a missing journal, or an unreadable one', async () => {
    const dir = await runsDir('runs-ok', {
      shadow: evidenceRun('tune-weights', SHADOW_POLICY_EVIDENCE_MIN_PAIRS, SHADOW_POLICY_EVIDENCE_MIN_PAIRS, 'RQ-E'),
      jobs: outcomeRows(allGood(SHADOW_POLICY_EVIDENCE_MIN_PAIRS, 'RQ-E')),
    });
    // Another repository never inherits fleet-machinery items.
    expect(await shadowPolicyEvidenceBacklogItems({ repo: 'ashlrai/lexicon', runsDir: dir, now: new Date(NOW_MS) })).toEqual([]);
    expect(await shadowPolicyEvidenceBacklogItems({ repo: '', runsDir: dir, now: new Date(NOW_MS) })).toEqual([]);

    // Missing journal — designed absence.
    const missing = await runsDir('runs-missing', {});
    expect(await shadowPolicyEvidenceBacklogItems({ repo: 'ashlrai/phantom', runsDir: missing, now: new Date(NOW_MS) })).toEqual([]);

    // Journal path is a directory — 'not-file', cannot characterize.
    const notFile = join(home, 'runs-notfile');
    await mkdir(join(notFile, 'metrics', 'route.shadow.jsonl'), { recursive: true });
    expect(await shadowPolicyEvidenceBacklogItems({ repo: 'ashlrai/phantom', runsDir: notFile, now: new Date(NOW_MS) })).toEqual([]);
  });

  it('skips the heavy outcome read when no policy can reach the bars', async () => {
    // Records exist and disagree, but too few both-lane records to reach the
    // pairs bar. readRouterOutcomes is never reached: jobs.jsonl is absent
    // entirely and the feed still answers [] rather than failing on the
    // missing ledger.
    const dir = await runsDir('runs-quiet', {
      shadow: evidenceRun('tune-weights', SHADOW_POLICY_EVIDENCE_MIN_PAIRS - 5, SHADOW_POLICY_EVIDENCE_MIN_PAIRS - 5, 'RQ-Q'),
    });
    expect(await shadowPolicyEvidenceBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW_MS) })).toEqual([]);
  });

  it('derives a stable id so a refresh re-adds nothing and honours discovery dedup', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW_MS);
    try {
      const runs = join(home, '.ashlr-runs');
      await mkdir(join(runs, 'metrics'), { recursive: true });
      await writeFile(join(runs, 'metrics', 'route.shadow.jsonl'),
        [...evidenceRun('tune-weights', SHADOW_POLICY_EVIDENCE_MIN_PAIRS, SHADOW_POLICY_EVIDENCE_MIN_PAIRS, 'RQ-Z')].join('\n') + '\n');
      await writeFile(join(runs, 'metrics', 'jobs.jsonl'),
        outcomeRows(allGood(SHADOW_POLICY_EVIDENCE_MIN_PAIRS, 'RQ-Z')).join('\n') + '\n');
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      const mine = first.items.filter((i) => i.id.startsWith('shadow-policy-evidence-'));
      expect(mine).toHaveLength(1);
      expect(mine[0]!.area).toBe('route-shadow');
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(mine)).toBe(1);
      const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('shadow-policy-evidence-')))).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
