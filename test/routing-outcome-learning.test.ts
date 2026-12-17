/**
 * Outcome learning: log posteriors, Thompson exploration, usage-before-reset,
 * critical jobs, and the shared desktop/CLI view.
 */
import { mkdirSync, readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cmdFleetOutcomes } from '../src/cli/fleet-outcomes.js';
import { formatOutcomeLearning } from '../src/core/routing/outcome-learning.js';
import {
  learnFleetOutcomes,
  learnOutcomes,
  learnedSeatPenalty,
  offersFromLearning,
  outcomeLearningView,
  replayLearnedRoutes,
  routeLearnedJob,
  type LearnedJob,
  type ResourceOffer,
} from '../src/core/routing/outcome-learning.js';
import { routeSeat } from '../src/core/routing/router.js';
import { defaultBudgetPolicy } from '../src/core/routing/policy.js';
import type { SeatCapacity } from '../src/core/routing/headroom.js';
import { foldCrossReviewRejectEvidence, foldCrossReviewRejects, type MergeQueueEvidence } from '../src/core/router/outcomes.js';

const LOG_PATH = join(import.meta.dirname, 'fixtures/routing/outcome-events.txt');
const LOG = readFileSync(LOG_PATH, 'utf8');
const NOW = Date.parse('2026-11-02T00:00:00.000Z');
const PROBE: LearnedJob = { id: 'probe', repo: 'phantom', jobType: 'code', priority: 'normal' };

function offer(resource: string, model: string, usageLeftPercent: number | null, minutesToReset: number | null, slots = 1): ResourceOffer {
  return {
    resource,
    model,
    usageLeftPercent,
    resetAt: minutesToReset === null ? null : new Date(NOW + minutesToReset * 60_000).toISOString(),
    slots,
  };
}

function localSeat(seatId: string): SeatCapacity {
  return {
    seatId, engine: 'local', label: seatId, free: true, windows: [],
    signedOut: false, reachable: true, contextWindow: 65_536, observedAt: null, spentTodayUsd: null,
  };
}

async function run(args: string[]) {
  let out = '';
  let err = '';
  const stdout = process.stdout.write;
  const stderr = process.stderr.write;
  process.stdout.write = ((chunk: unknown) => { out += String(chunk); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: unknown) => { err += String(chunk); return true; }) as typeof process.stderr.write;
  try { return { code: await cmdFleetOutcomes(args), out, err }; }
  finally { process.stdout.write = stdout; process.stderr.write = stderr; }
}

let home: string | undefined;
afterEach(() => { if (home !== undefined) rmSync(home, { recursive: true, force: true }); home = undefined; });

describe('outcome learning', () => {
  it('learns merge, time, usage, and breakage, and ignores legacy launch lines', () => {
    const view = outcomeLearningView(learnOutcomes(LOG));
    expect(view).toMatchObject({ schema: 'routing.outcome-learning.v1', finished: 60, malformed: 1 });
    const devin = view.cells.find((cell) => cell.resource === 'devin' && cell.model === 'swe-2-max' && cell.jobType === 'code');
    const cmp = view.cells.find((cell) => cell.resource === 'codex-cmp' && cell.jobType === 'code');
    expect(devin).toMatchObject({ attempts: 12, merges: 10, goodMerges: 10, breakages: 0, meanMinutesToMerge: 30 });
    expect(devin?.meanUsage).toBeCloseTo(0.35);
    expect(cmp).toMatchObject({ attempts: 10, merges: 7, goodMerges: 4, breakages: 3, meanMinutesToMerge: 70 });
    expect(cmp?.meanUsage).toBeCloseTo(1.2);
    expect(view.improvementJobs.map((job) => job.pattern)).toEqual(expect.arrayContaining(['breakage', 'dirty', 'fixup', 'low-merge']));
    expect(view.improvementJobs.every((job) => job.id.startsWith('improve-') && job.task.length > 40)).toBe(true);
  });

  it('orders recurring improvement jobs within a pattern by observed rate', () => {
    // Two cells recur on the same 'breakage' pattern at different severities:
    // zzzseat broke main on all 3 of its merges (rate 1.0) while aaaseat broke
    // main on 3 of 10 (rate 0.3). Alphabetically aaaseat sorts first, so only a
    // rate-aware order surfaces the more consistently broken cell ahead of it.
    const lines: string[] = [];
    let minute = 0;
    const pair = (job: string, resource: string, breakage: number) => {
      const stamp = `2026-11-01 00:${String(minute++).padStart(2, '0')}:00`;
      lines.push(`${stamp} ASSIGN job=${job} resource=${resource} model=m1 type=code repo=phantom priority=normal`);
      lines.push(`${stamp} OUTCOME job=${job} state=merged usage=0.1 minutes=10 breakage=${breakage}`);
    };
    for (const job of ['A1', 'A2', 'A3']) pair(job, 'zzzseat', 1);
    for (let i = 1; i <= 7; i += 1) pair(`B${i}`, 'aaaseat', 0);
    for (let i = 8; i <= 10; i += 1) pair(`B${i}`, 'aaaseat', 1);
    const view = outcomeLearningView(learnOutcomes(lines.join('\n')));
    const breakage = view.improvementJobs.filter((job) => job.pattern === 'breakage');
    expect(breakage.map((job) => job.resource)).toEqual(['zzzseat', 'aaaseat']);
    expect(breakage.map((job) => job.rate)).toEqual([1, 0.3]);
  });

  it('surfaces a slow-merge job for a cell shipping far below its job type\'s pace', () => {
    // fastseat merges 8 jobs at 10 min each; slowseat merges 3 at 150 min.
    // The 'code' job-type baseline is merges-weighted ((8*10 + 3*150) / 11
    // ≈ 48 min), so slowseat's 150 min mean is >3x it while fastseat's is
    // not — the efficiency outlier becomes named work, the fast cell does not.
    const lines: string[] = [];
    let minute = 0;
    const pair = (job: string, resource: string, minutes: number) => {
      const stamp = `2026-11-01 00:${String(minute++).padStart(2, '0')}:00`;
      lines.push(`${stamp} ASSIGN job=${job} resource=${resource} model=m1 type=code repo=phantom priority=normal`);
      lines.push(`${stamp} OUTCOME job=${job} state=merged usage=0.1 minutes=${minutes} breakage=0`);
    };
    for (let i = 1; i <= 8; i += 1) pair(`F${i}`, 'fastseat', 10);
    for (let i = 1; i <= 3; i += 1) pair(`S${i}`, 'slowseat', 150);
    const view = outcomeLearningView(learnOutcomes(lines.join('\n')));
    const slow = view.improvementJobs.filter((job) => job.pattern === 'slow-merge');
    expect(slow.map((job) => job.resource)).toEqual(['slowseat']);
    expect(slow[0]).toMatchObject({ jobType: 'code', repo: 'phantom', attempts: 3, rate: 150 });
    expect(slow[0]?.task).toContain('48 min');
    // A cell under the merge floor and a lone-cell job type never flag:
    // two merges cannot prove a pace and one cell is its own baseline.
    const thin = outcomeLearningView(learnOutcomes(lines.slice(0, 4).join('\n')));
    expect(thin.improvementJobs.map((job) => job.pattern)).not.toContain('slow-merge');
    const lone = outcomeLearningView(learnOutcomes(lines.slice(16, 22).join('\n')));
    expect(lone.improvementJobs.map((job) => job.pattern)).not.toContain('slow-merge');
  });

  it('shifts a replay from the early cheap arm to the arm that ships', () => {
    const learning = learnOutcomes(LOG);
    const routes = replayLearnedRoutes(LOG, PROBE, offersFromLearning(learning), { nowMs: NOW, explore: false });
    expect(routes[0]).toMatchObject({ action: 'dispatch', resource: 'claude', model: 'haiku' });
    expect(routes.at(-1)).toMatchObject({ action: 'dispatch', resource: 'devin', model: 'swe-2-max' });
    const code = learning.cells.filter((cell) => cell.jobType === 'code' && cell.repo === 'phantom');
    const mix = (cells: typeof code) => {
      const attempts = cells.reduce((sum, cell) => sum + cell.attempts, 0);
      return {
        good: cells.reduce((sum, cell) => sum + cell.goodMerges, 0) / attempts,
        usage: cells.reduce((sum, cell) => sum + cell.usage, 0) / attempts,
      };
    };
    const chosen = code.find((cell) => cell.resource === 'devin' && cell.model === 'swe-2-max')!;
    expect(mix([chosen]).good).toBeGreaterThan(mix(code).good);
    expect(mix([chosen]).usage).toBeLessThan(mix(code).usage);
    expect(chosen.meanUsage).toBeLessThan(code.find((cell) => cell.resource === 'codex-cmp')!.meanUsage);
  });

  it('explores while the log is empty', () => {
    const empty = learnOutcomes('');
    const offers = [
      offer('devin', 'swe-2-max', null, null),
      offer('codex-cmp', 'gpt-5.4', null, null),
      offer('claude', 'haiku', null, null),
      offer('local-omlx', 'local', null, null),
    ];
    const picked = new Set<string>();
    for (let i = 0; i < 24; i += 1) {
      const route = routeLearnedJob(empty, { ...PROBE, id: `seed-${i}` }, offers, { nowMs: NOW });
      picked.add(`${route.resource}/${route.model}`);
      expect(route.action).toBe('dispatch');
    }
    expect(picked.size).toBeGreaterThan(1);
  });

  it('sends the job to Devin when personal Codex cannot finish before reset', () => {
    const learning = learnOutcomes(LOG.replaceAll('codex-cmp', 'codex-personal'));
    const offers = [offer('codex-personal', 'gpt-5.4', 5, 40), offer('devin', 'swe-2-max', 55, 7 * 24 * 60)];
    const route = routeLearnedJob(learning, PROBE, offers, { nowMs: NOW, explore: false });
    expect(route).toMatchObject({ action: 'dispatch', resource: 'devin', model: 'swe-2-max', explored: false });
    expect(route.explanation).toBe('Sent to Devin because personal Codex resets in 40 min with 5% left.');
  });

  it('spends the allowance that resets soon when that resource still ships', () => {
    const learning = learnOutcomes(LOG);
    const offers = [offer('claude', 'opus', 70, 25), offer('devin', 'swe-2-max', 80, 7 * 24 * 60)];
    const route = routeLearnedJob(learning, PROBE, offers, { nowMs: NOW, explore: false });
    expect(route).toMatchObject({ action: 'dispatch', resource: 'claude', model: 'opus' });
    expect(route.explanation).toBe('Sent to Claude because it resets in 25 min with 70% left and still ships this work.');
  });

  it('does not make a critical job wait on an exhausted resource', () => {
    const learning = learnOutcomes(LOG.replaceAll('codex-cmp', 'codex-personal'));
    const offers = [offer('codex-personal', 'gpt-5.4', 5, 40)];
    const critical = routeLearnedJob(learning, { ...PROBE, priority: 'critical' }, offers, { nowMs: NOW, explore: false });
    const patient = routeLearnedJob(learning, PROBE, offers, { nowMs: NOW, explore: false });
    expect(critical).toMatchObject({
      action: 'nowhere',
      resource: null,
      explanation: 'No resource can take this critical job right now, so it is not waiting on a reset.',
    });
    expect(patient).toMatchObject({ action: 'wait', resource: 'codex-personal' });
    expect(patient.explanation).toBe('Waiting until personal Codex resets in 40 min with 5% left, because nothing else can take this job.');
  });

  it('does not route or wait on a retired offer even with historical evidence', () => {
    const learning = learnOutcomes(LOG);
    const offers = [offer('codex-cmp', 'gpt-5.4', 80, 40)];
    expect(routeLearnedJob(learning, PROBE, offers, { nowMs: NOW, explore: false }))
      .toMatchObject({ action: 'nowhere', resource: null });
  });

  it('feeds posterior means into seat ranking without changing the default sentence', () => {
    const learning = learnOutcomes(LOG);
    const penalty = learnedSeatPenalty(learning, 'code', 'phantom');
    expect(penalty['devin']).toBe(0);
    expect(penalty['codex-cmp']).toBeGreaterThan(0);
    const fleet = [localSeat('codex-cmp'), localSeat('devin')];
    const policy = defaultBudgetPolicy();
    const req = { task: 'code' as const, difficulty: 'medium' as const, autonomous: true };
    const plain = routeSeat(req, fleet, policy, { nowMs: NOW });
    const same = routeSeat(req, fleet, policy, { nowMs: NOW, learnedPenalty: {} });
    expect(same.why).toBe(plain.why);
    expect(plain.why).not.toContain('Sent to');
    expect(plain.candidates[0]).toBe('codex-cmp');
    const learned = routeSeat(req, fleet, policy, { nowMs: NOW, learnedPenalty: penalty, learningNote: 'Sent to Devin because it ships.' });
    expect(learned.candidates).toEqual(['devin', 'codex-cmp']);
    expect(learned.why.endsWith('Sent to Devin because it ships.')).toBe(true);
  });

  it('parses a positional launch and shows the same sentences in the desktop view', () => {
    const text = [
      '2026-11-01 00:00:00 LAUNCH RQ-POS phantom devin swe-2-max code',
      '2026-11-01 00:10:00 OUTCOME RQ-POS merged usage=0.2 minutes=5 breakage=0',
    ].join('\n');
    const view = outcomeLearningView(learnOutcomes(text));
    expect(view.finished).toBe(1);
    const panel = formatOutcomeLearning(view, {
      action: 'dispatch', resource: 'devin', model: 'swe-2-max', explored: false, score: 1,
      explanation: 'Sent to Devin because CMP Codex resets in 40 min with 5% left.',
    });
    expect(panel.startsWith('Sent to Devin because CMP Codex resets in 40 min with 5% left.')).toBe(true);
    expect(panel).toContain('100% merge');
    expect(panel).toContain('5 min to merge');
  });

  it('serves the view and a route from the fleet CLI', async () => {
    const help = await run(['--help']);
    expect(help.code).toBe(0);
    expect(help.out).toContain('Usage: phm fleet outcomes');
    expect(help.out).toContain('--events');
    const missing = await run(['--events', join(tmpdir(), 'missing-outcome-log.log')]);
    expect(missing).toMatchObject({ code: 1, out: '', err: 'error: event log unavailable\n' });
    expect((await run(['--bogus'])).code).toBe(2);
    expect((await run(['route', '--events', LOG_PATH])).code).toBe(2);
    const report = await run(['--events', LOG_PATH, '--json']);
    expect(report.code).toBe(0);
    const body = JSON.parse(report.out) as { schema: string; finished: number; route: null; seatPenalty: null; improvementJobs: unknown[] };
    expect(body).toMatchObject({ schema: 'routing.outcome-learning.v1', finished: 60, route: null, seatPenalty: null });
    expect(body.improvementJobs.length).toBeGreaterThan(0);
    const routed = await run(['route', '--events', LOG_PATH, '--repo', 'phantom', '--type', 'code', '--job', 'probe', '--json']);
    expect(routed.code).toBe(0);
    const decision = JSON.parse(routed.out) as { route: { action: string; explanation: string }; seatPenalty: Record<string, number> };
    expect(decision.route.action).toBe('dispatch');
    expect(decision.route.explanation.startsWith('Sent to ')).toBe(true);
    // The resource-level seat record rides beside the route's per-offer pick:
    // same (repo, jobType) cells evidenceFor matches, pooled per resource.
    expect(decision.seatPenalty['devin']).toBe(0);
    expect(decision.seatPenalty['codex-cmp']).toBeGreaterThan(0);
    const text = await run(['route', '--events', LOG_PATH, '--repo', 'phantom', '--type', 'code', '--job', 'probe']);
    expect(text.code).toBe(0);
    expect(text.out).toContain('Seat record for phantom code jobs');
    expect(text.out).toContain('Devin');
    home = mkdtempSync(join(tmpdir(), 'outcome-offers-'));
    const offers = join(home, 'offers.json');
    const events = join(home, 'events.jsonl');
    writeFileSync(events, LOG.replaceAll('codex-cmp', 'codex-personal'));
    const at = Date.now();
    writeFileSync(offers, JSON.stringify([
      { resource: 'codex-personal', model: 'gpt-5.4', usageLeftPercent: 5, resetAt: new Date(at + 40 * 60_000).toISOString(), slots: 1 },
      { resource: 'devin', model: 'swe-2-max', usageLeftPercent: 55, resetAt: new Date(at + 7 * 24 * 60 * 60_000).toISOString(), slots: 2 },
    ]));
    const explained = await run(['route', '--events', events, '--repo', 'phantom', '--type', 'code', '--priority', 'critical', '--offers', offers, '--json']);
    expect(explained.code).toBe(0);
    const critical = JSON.parse(explained.out) as { route: { explanation: string; action: string; resource: string } };
    expect(critical.route).toMatchObject({ action: 'dispatch', resource: 'devin' });
    expect(critical.route.explanation).toBe('Sent to Devin because personal Codex resets in 40 min with 5% left.');
  });

  it('reads the tail of an event log that outgrows the whole-file cap', async () => {
    home = mkdtempSync(join(tmpdir(), 'outcome-events-tail-'));
    const events = join(home, 'events.log');
    // One comment line past the 8 MiB bound: the fold skips '#' rows, so the
    // stamped outcome at the tail is the evidence a bounded read keeps where
    // a whole-file read returned nothing.
    const outcome = [
      '2026-11-01 00:00:00 ASSIGN job=RQ-E1 resource=claude model=haiku type=code repo=phantom priority=normal',
      '2026-11-01 00:10:00 OUTCOME job=RQ-E1 state=merged usage=0.2 minutes=5 breakage=0',
    ].join('\n');
    writeFileSync(events, `${'#'.repeat(8 * 1024 * 1024)}\n${outcome}\n`);
    const report = await run(['--events', events, '--json']);
    expect(report.code).toBe(0);
    const body = JSON.parse(report.out) as { finished: number };
    expect(body.finished).toBe(1);
  });

  describe('jobs ledger outcomes', () => {
    const LEDGER = [
      JSON.stringify({ event: 'launch', job: 'J-1', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T00:00:00+00:00' }),
      JSON.stringify({ event: 'finish', job: 'J-1', lane: 'devin', tokens_total: 1200, wall_s: 600 }),
      JSON.stringify({ event: 'launch', job: 'J-2', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T01:00:00+00:00' }),
      JSON.stringify({ event: 'finish', job: 'J-2', lane: 'devin', tokens_total: 800, wall_s: 300 }),
      JSON.stringify({ event: 'launch', job: 'J-3', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T02:00:00+00:00' }),
      JSON.stringify({ event: 'concurrency', from: 1, to: 2, reason: 'test', zones: {} }),
      JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-1', prUrl: 'https://github.com/ashlrai/phantom/pull/1', outcome: 'MERGED', mergedAt: '2026-11-01T00:30:00+00:00', ts: '2026-11-01T00:31:00+00:00' }),
      JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-2', prUrl: 'https://github.com/ashlrai/phantom/pull/2', outcome: 'CLOSED', closedAt: '2026-11-01T02:00:00+00:00', ts: '2026-11-01T02:01:00+00:00' }),
      JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-3', prUrl: 'https://github.com/ashlrai/phantom/pull/3', outcome: 'MERGED', mergedAt: '2026-11-01T03:00:00+00:00', ts: '2026-11-01T03:01:00+00:00' }),
      'not json at all',
    ].join('\n');

    it('folds launch, finish and reconciler rows into outcome cells', () => {
      const view = outcomeLearningView(learnFleetOutcomes(null, LEDGER));
      expect(view.finished).toBe(3);
      expect(view.malformed).toBe(1);
      const cell = view.cells.find((c) => c.resource === 'devin' && c.jobType === 'work');
      // J-3 merged with no finish row: its usage is charged the cell mean (1000), never zeroed.
      expect(cell).toMatchObject({
        resource: 'devin', model: 'swe-2-max', jobType: 'work', repo: 'phantom',
        attempts: 3, merges: 2, goodMerges: 2, censored: 0,
      });
      expect(cell?.meanUsage).toBeCloseTo(1000);
      expect(cell?.meanMinutesToMerge).toBeCloseTo(45);
    });

    it('counts each recorded dead launch as a failed attempt a relaunch cannot erase', () => {
      const ledger = [
        JSON.stringify({ event: 'launch', job: 'J-9', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T00:00:00+00:00' }),
        JSON.stringify({ event: 'launch_failed', job: 'J-9', lane: 'devin', reason: 'launcher_exited', action: 'retry', attempt: 1, ts: '2026-11-01T00:05:00+00:00' }),
        // The sweep emits launch_terminal beside every dead launch; the second
        // row for the same attempt must not count a second failure.
        JSON.stringify({ event: 'launch_terminal', job: 'J-9', reason: 'launcher-exited', ts: '2026-11-01T00:05:01+00:00' }),
        // Requeued relaunch of the same job id: a fresh assign, not an overwrite.
        JSON.stringify({ event: 'launch', job: 'J-9', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T01:00:00+00:00' }),
        JSON.stringify({ event: 'finish', job: 'J-9', lane: 'devin', tokens_total: 700, wall_s: 300 }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-9', prUrl: 'https://github.com/ashlrai/phantom/pull/9', outcome: 'MERGED', mergedAt: '2026-11-01T02:00:00+00:00', ts: '2026-11-01T02:01:00+00:00' }),
        // A spawn failure never wrote a launch row: no assign to resolve, and
        // the row is operational evidence, not malformed input.
        JSON.stringify({ event: 'launch_terminal', job: 'J-ORPHAN', reason: 'spawn-failed', ts: '2026-11-01T03:00:00+00:00' }),
        // A give_up verdict resolves the same way; no relaunch follows.
        JSON.stringify({ event: 'launch', job: 'J-10', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T04:00:00+00:00' }),
        JSON.stringify({ event: 'launch_failed', job: 'J-10', lane: 'devin', reason: 'provider_credits', action: 'give_up', attempt: 3, ts: '2026-11-01T04:10:00+00:00' }),
      ].join('\n');
      const view = outcomeLearningView(learnFleetOutcomes(null, ledger));
      expect(view.finished).toBe(3);
      expect(view.malformed).toBe(0);
      const cell = view.cells.find((c) => c.resource === 'devin' && c.jobType === 'work');
      // Two attempts on J-9 (dead launch + merged relaunch) plus J-10's
      // give_up: three attempts, one merge — the dead launches are counted,
      // not erased by the relaunch's assign.
      expect(cell).toMatchObject({ attempts: 3, merges: 1, goodMerges: 1, censored: 0 });
      expect(cell?.mergeRate).toBeCloseTo(1 / 3);
      // The cause is named too: J-9's first attempt and J-10's give_up are
      // launch deaths; J-9's merged relaunch and the orphan row are not.
      expect(cell).toMatchObject({ launchDeaths: 2, emptyFailures: 0 });
      expect(cell?.launchDeathRate).toBeCloseTo(2 / 3);
      expect(cell?.emptyFailureRate).toBe(0);
    });

    it('closes an attempt a termination journal killed, honoring launch eras and real verdicts', () => {
      const ledger = [
        // Synthesized rows precede the tail exactly like every sibling
        // consumer places them; the fold reads them as evidence.
        JSON.stringify({ ts: '2026-11-01T00:30:00+00:00', job: 'J-K1', event: 'job_terminated', state: 'TIMEOUT', reason: 'reap_timeout', lane: 'devin', tier: 'work' }),
        JSON.stringify({ ts: '2026-11-01T01:30:00+00:00', job: 'J-K2', event: 'job_terminated', state: 'FAILED', reason: 'ghost-closed' }),
        JSON.stringify({ ts: '2026-11-01T02:30:00+00:00', job: 'J-K3', event: 'job_terminated', state: 'TIMEOUT', reason: 'stuck-kill' }),
        JSON.stringify({ ts: '2026-11-01T03:30:00+00:00', job: 'J-ORPHAN', event: 'job_terminated', state: 'TIMEOUT', reason: 'reap_timeout' }),
        JSON.stringify({ event: 'launch', job: 'J-K1', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T00:00:00+00:00' }),
        JSON.stringify({ event: 'finish', job: 'J-K1', lane: 'devin', tokens_total: 500, wall_s: 1800, exit_code: 124 }),
        // J-K2's kill predates its only launch: an earlier era's death
        // proves nothing about this attempt, which stays open unresolved.
        JSON.stringify({ event: 'launch', job: 'J-K2', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T02:00:00+00:00' }),
        // J-K3 was killed, relaunched, and its relaunch merged: the stale
        // kill cannot close the attempt that shipped.
        JSON.stringify({ event: 'launch', job: 'J-K3', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T01:00:00+00:00' }),
        JSON.stringify({ event: 'launch', job: 'J-K3', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T03:00:00+00:00' }),
        JSON.stringify({ event: 'finish', job: 'J-K3', lane: 'devin', tokens_total: 900, wall_s: 400 }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-K3', prUrl: 'https://github.com/ashlrai/phantom/pull/30', outcome: 'MERGED', mergedAt: '2026-11-01T04:00:00+00:00', ts: '2026-11-01T04:01:00+00:00' }),
      ].join('\n');
      const view = outcomeLearningView(learnFleetOutcomes(null, ledger));
      expect(view.finished).toBe(3);
      expect(view.malformed).toBe(0);
      const cell = view.cells.find((c) => c.resource === 'devin' && c.jobType === 'work');
      // J-K1's watchdog kill closes its open attempt as an unexplained
      // non-merge carrying the finish row's recorded spend; J-K3 counts
      // both eras — the killed first attempt and the merged relaunch.
      // J-K2's pre-launch kill and the orphan row resolve nothing.
      expect(cell).toMatchObject({ attempts: 3, merges: 1, goodMerges: 1, censored: 0 });
      expect(cell?.meanUsage).toBeCloseTo(700);
    });

    it('leaves a recorded verdict authoritative over a termination kill', () => {
      const ledger = [
        JSON.stringify({ ts: '2026-11-01T00:30:00+00:00', job: 'J-V1', event: 'job_terminated', state: 'TIMEOUT', reason: 'reap_timeout' }),
        JSON.stringify({ event: 'launch', job: 'J-V1', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T00:00:00+00:00' }),
        JSON.stringify({ event: 'finish', job: 'J-V1', lane: 'devin', tokens_total: 600, wall_s: 900 }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-V1', prUrl: 'https://github.com/ashlrai/phantom/pull/31', outcome: 'MERGED', mergedAt: '2026-11-01T01:00:00+00:00', ts: '2026-11-01T01:01:00+00:00' }),
      ].join('\n');
      const view = outcomeLearningView(learnFleetOutcomes(null, ledger));
      expect(view.finished).toBe(1);
      const cell = view.cells.find((c) => c.resource === 'devin');
      expect(cell).toMatchObject({ attempts: 1, merges: 1, goodMerges: 1 });
    });

    it('closes an attempt whose finish recorded an empty diff, carrying its spend', () => {
      const ledger = [
        // J-E1 finished with nothing publishable: the row is the attempt's own
        // death certificate — no PR can ever carry a reconciler verdict, so
        // the open assign resolves now instead of staying invisible.
        JSON.stringify({ event: 'launch', job: 'J-E1', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T00:00:00+00:00' }),
        JSON.stringify({ event: 'finish', job: 'J-E1', lane: 'devin', tokens_total: 400, wall_s: 200, empty: true, empty_class: 'no_diff' }),
        // J-E2 measured a real diff (empty:false): still open for the
        // reconciler's CLOSED verdict.
        JSON.stringify({ event: 'launch', job: 'J-E2', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T01:00:00+00:00' }),
        JSON.stringify({ event: 'finish', job: 'J-E2', lane: 'devin', tokens_total: 900, wall_s: 300, empty: false }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-E2', prUrl: 'https://github.com/ashlrai/phantom/pull/21', outcome: 'CLOSED', closedAt: '2026-11-01T02:00:00+00:00', ts: '2026-11-01T02:01:00+00:00' }),
        // J-E3's finish predates the empty field (absent = unmeasured): open
        // for the MERGED verdict.
        JSON.stringify({ event: 'launch', job: 'J-E3', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T03:00:00+00:00' }),
        JSON.stringify({ event: 'finish', job: 'J-E3', lane: 'devin', tokens_total: 700, wall_s: 300 }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-E3', prUrl: 'https://github.com/ashlrai/phantom/pull/22', outcome: 'MERGED', mergedAt: '2026-11-01T04:00:00+00:00', ts: '2026-11-01T04:01:00+00:00' }),
        // J-E4's empty finish closes attempt one; the requeued relaunch is a
        // fresh assign whose non-empty finish merges.
        JSON.stringify({ event: 'launch', job: 'J-E4', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T05:00:00+00:00' }),
        JSON.stringify({ event: 'finish', job: 'J-E4', lane: 'devin', tokens_total: 300, wall_s: 100, empty: true }),
        JSON.stringify({ event: 'launch', job: 'J-E4', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T06:00:00+00:00' }),
        JSON.stringify({ event: 'finish', job: 'J-E4', lane: 'devin', tokens_total: 1100, wall_s: 400, empty: false }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-E4', prUrl: 'https://github.com/ashlrai/phantom/pull/23', outcome: 'MERGED', mergedAt: '2026-11-01T07:00:00+00:00', ts: '2026-11-01T07:01:00+00:00' }),
        // J-E5's empty finish names no open assign (its launch fell out of
        // the window): the usage reading records and nothing resolves.
        JSON.stringify({ event: 'finish', job: 'J-E5', lane: 'devin', tokens_total: 200, wall_s: 90, empty: true }),
        // J-E6's non-empty finish still carries failure fields; the diff
        // published, so only the reconciler verdict may close it.
        JSON.stringify({ event: 'launch', job: 'J-E6', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T08:00:00+00:00' }),
        JSON.stringify({ event: 'finish', job: 'J-E6', lane: 'devin', tokens_total: 500, wall_s: 250, empty: false, failure_class: 'rate_limited', pool_error: 'throttled' }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-E6', prUrl: 'https://github.com/ashlrai/phantom/pull/24', outcome: 'MERGED', mergedAt: '2026-11-01T09:00:00+00:00', ts: '2026-11-01T09:01:00+00:00' }),
        // J-E7's diff metrics were unmeasured (empty:null): not a death
        // certificate, so the reconciler's MERGED verdict still resolves it.
        JSON.stringify({ event: 'launch', job: 'J-E7', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T10:00:00+00:00' }),
        JSON.stringify({ event: 'finish', job: 'J-E7', lane: 'devin', tokens_total: 600, wall_s: 280, empty: null }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-E7', prUrl: 'https://github.com/ashlrai/phantom/pull/25', outcome: 'MERGED', mergedAt: '2026-11-01T11:00:00+00:00', ts: '2026-11-01T11:01:00+00:00' }),
      ].join('\n');
      const view = outcomeLearningView(learnFleetOutcomes(null, ledger));
      expect(view.finished).toBe(7);
      expect(view.malformed).toBe(0);
      const cell = view.cells.find((c) => c.resource === 'devin' && c.jobType === 'work');
      // E1 closed-empty, E2 closed, E3 merged, E4 closed + merged, E6 merged,
      // E7 merged: seven attempts, four merges — the empty finishes count as
      // their own failed attempts instead of vanishing.
      expect(cell).toMatchObject({ attempts: 7, merges: 4, goodMerges: 4, censored: 0 });
      expect(cell?.mergeRate).toBeCloseTo(4 / 7);
      // Every resolved attempt carried its own tokens_total: the empty
      // finishes' spend is recorded, not imputed.
      expect(cell?.meanUsage).toBeCloseTo(4500 / 7);
      // Each merged attempt launched one hour before its verdict.
      expect(cell?.meanMinutesToMerge).toBeCloseTo(60);
      // None of these empties is infrastructure-dead evidence: E1 is a
      // recorded no_diff no-op, E4's pre-field row re-derives unknown (no
      // exit status), and E5's finish names no open assign.
      expect(cell).toMatchObject({ emptyFailures: 0, launchDeaths: 0 });
      expect(cell?.emptyFailureRate).toBe(0);
      expect(cell?.launchDeathRate).toBe(0);
    });

    it('names infrastructure-dead empty finishes and dead launches as their own evidence', () => {
      const ledger = [
        // Three error-class empties in one cell — the recurring threshold
        // the empty-failure improvement pattern reads. F1 records the
        // class; F2 and F3 predate empty_class and re-derive it from the
        // row's own exit_code/pool_error exactly like classify_empty.
        JSON.stringify({ event: 'launch', job: 'J-F1', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T00:00:00+00:00' }),
        JSON.stringify({ event: 'finish', job: 'J-F1', lane: 'devin', tokens_total: 300, wall_s: 120, empty: true, empty_class: 'error', exit_code: 1 }),
        JSON.stringify({ event: 'launch', job: 'J-F2', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T01:00:00+00:00' }),
        JSON.stringify({ event: 'finish', job: 'J-F2', lane: 'devin', tokens_total: 400, wall_s: 140, empty: true, exit_code: 1 }),
        JSON.stringify({ event: 'launch', job: 'J-F3', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T02:00:00+00:00' }),
        JSON.stringify({ event: 'finish', job: 'J-F3', lane: 'devin', tokens_total: 500, wall_s: 160, empty: true, pool_error: 'rate_limited' }),
        // The exclusions that keep healthy work out of the count: a clean
        // exit re-derives no_diff, a recorded unknown wins over the fields
        // beside it, and a non-empty finish never qualifies at all.
        JSON.stringify({ event: 'launch', job: 'J-F4', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T03:00:00+00:00' }),
        JSON.stringify({ event: 'finish', job: 'J-F4', lane: 'devin', tokens_total: 600, wall_s: 180, empty: true, exit_code: 0 }),
        JSON.stringify({ event: 'launch', job: 'J-F5', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T04:00:00+00:00' }),
        JSON.stringify({ event: 'finish', job: 'J-F5', lane: 'devin', tokens_total: 700, wall_s: 200, empty: true, empty_class: 'unknown' }),
        JSON.stringify({ event: 'launch', job: 'J-F6', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T05:00:00+00:00' }),
        JSON.stringify({ event: 'finish', job: 'J-F6', lane: 'devin', tokens_total: 800, wall_s: 220, empty: false, exit_code: 0 }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-F6', prUrl: 'https://github.com/ashlrai/phantom/pull/41', outcome: 'CLOSED', closedAt: '2026-11-01T06:00:00+00:00', ts: '2026-11-01T06:01:00+00:00' }),
        // Three dead launches in the same cell: retry and give_up rows
        // count alike — the attempt died before producing anything.
        JSON.stringify({ event: 'launch', job: 'J-L1', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T07:00:00+00:00' }),
        JSON.stringify({ event: 'launch_failed', job: 'J-L1', lane: 'devin', reason: 'spawn-failed', action: 'retry', attempt: 1, ts: '2026-11-01T07:05:00+00:00' }),
        JSON.stringify({ event: 'launch', job: 'J-L2', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T08:00:00+00:00' }),
        JSON.stringify({ event: 'launch_terminal', job: 'J-L2', reason: 'launcher-exited', ts: '2026-11-01T08:05:00+00:00' }),
        JSON.stringify({ event: 'launch', job: 'J-L3', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T09:00:00+00:00' }),
        JSON.stringify({ event: 'launch_failed', job: 'J-L3', lane: 'devin', reason: 'provider_credits', action: 'give_up', attempt: 2, ts: '2026-11-01T09:10:00+00:00' }),
        // One healthy merged attempt keeps the cell from being all-dead.
        JSON.stringify({ event: 'launch', job: 'J-L4', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T10:00:00+00:00' }),
        JSON.stringify({ event: 'finish', job: 'J-L4', lane: 'devin', tokens_total: 1000, wall_s: 400 }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-L4', prUrl: 'https://github.com/ashlrai/phantom/pull/42', outcome: 'MERGED', mergedAt: '2026-11-01T11:00:00+00:00', ts: '2026-11-01T11:01:00+00:00' }),
      ].join('\n');
      const view = outcomeLearningView(learnFleetOutcomes(null, ledger));
      expect(view.finished).toBe(10);
      expect(view.malformed).toBe(0);
      const cell = view.cells.find((c) => c.resource === 'devin' && c.jobType === 'work');
      // F1-F3 empty-error, F4-F6 clean closes, L1-L3 dead launches, L4
      // merged: ten attempts, one merge.
      expect(cell).toMatchObject({
        attempts: 10, merges: 1, goodMerges: 1,
        emptyFailures: 3, launchDeaths: 3,
      });
      expect(cell?.emptyFailureRate).toBeCloseTo(3 / 10);
      expect(cell?.launchDeathRate).toBeCloseTo(3 / 10);
      // Both named causes reach the improvement backlog; the blunt
      // low-merge pattern still fires alongside them.
      const patterns = view.improvementJobs
        .filter((job) => job.resource === 'devin' && job.repo === 'phantom' && job.jobType === 'work')
        .map((job) => job.pattern);
      expect(patterns).toEqual(expect.arrayContaining(['empty-failure', 'launch-death', 'low-merge']));
      const emptyJob = view.improvementJobs.find((job) => job.pattern === 'empty-failure');
      const launchJob = view.improvementJobs.find((job) => job.pattern === 'launch-death');
      expect(emptyJob).toMatchObject({ attempts: 10, resource: 'devin', repo: 'phantom', jobType: 'work' });
      expect(emptyJob?.rate).toBeCloseTo(3 / 10);
      expect(launchJob?.rate).toBeCloseTo(3 / 10);
      expect(emptyJob?.task).toContain('3 of 10');
      expect(launchJob?.task).toContain('3 of 10');
    });

    it('counts recorded pool-cap and no-op empty tags as named cell evidence', () => {
      const ledger = [
        // Three pool_cap-tagged empties in one cell — the recurring
        // threshold the pool-cap improvement pattern reads. The tag is
        // the fleet's post-hoc WHY (job.empty-tag.v1), joined by job id:
        // the class-derived emptyFailures stays 0 because these rows
        // recorded no_diff/unknown classes, not infrastructure errors.
        JSON.stringify({ event: 'launch', job: 'J-T1', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T00:00:00+00:00' }),
        JSON.stringify({ event: 'finish', job: 'J-T1', lane: 'devin', tokens_total: 300, wall_s: 120, empty: true, empty_class: 'unknown' }),
        JSON.stringify({ event: 'launch', job: 'J-T2', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T01:00:00+00:00' }),
        JSON.stringify({ event: 'finish', job: 'J-T2', lane: 'devin', tokens_total: 400, wall_s: 140, empty: true, empty_class: 'no_diff' }),
        JSON.stringify({ event: 'launch', job: 'J-T3', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T02:00:00+00:00' }),
        JSON.stringify({ event: 'finish', job: 'J-T3', lane: 'devin', tokens_total: 500, wall_s: 160, empty: true }),
        // Recorded healthy no-ops: evidence beside the failure counts,
        // never a pattern.
        JSON.stringify({ event: 'launch', job: 'J-T4', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T03:00:00+00:00' }),
        JSON.stringify({ event: 'finish', job: 'J-T4', lane: 'devin', tokens_total: 600, wall_s: 180, empty: true, empty_class: 'no_diff' }),
        JSON.stringify({ event: 'launch', job: 'J-T5', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T04:00:00+00:00' }),
        JSON.stringify({ event: 'finish', job: 'J-T5', lane: 'devin', tokens_total: 700, wall_s: 200, empty: true, empty_class: 'no_diff' }),
        // blocked/unknown tags name causes this fold does not pattern on.
        JSON.stringify({ event: 'launch', job: 'J-T6', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T05:00:00+00:00' }),
        JSON.stringify({ event: 'finish', job: 'J-T6', lane: 'devin', tokens_total: 800, wall_s: 220, empty: true }),
        JSON.stringify({ event: 'launch', job: 'J-T7', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T06:00:00+00:00' }),
        JSON.stringify({ event: 'finish', job: 'J-T7', lane: 'devin', tokens_total: 900, wall_s: 240, empty: true }),
        // One merged attempt keeps the cell from reading all-dead.
        JSON.stringify({ event: 'launch', job: 'J-T8', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T07:00:00+00:00' }),
        JSON.stringify({ event: 'finish', job: 'J-T8', lane: 'devin', tokens_total: 1000, wall_s: 300 }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-T8', prUrl: 'https://github.com/ashlrai/phantom/pull/51', outcome: 'MERGED', mergedAt: '2026-11-01T08:00:00+00:00', ts: '2026-11-01T08:01:00+00:00' }),
      ].join('\n');
      const emptyTags = new Map<string, string>([
        ['J-T1', 'pool_cap'], ['J-T2', 'pool_cap'], ['J-T3', 'pool_cap'],
        ['J-T4', 'already_done'], ['J-T5', 'no_change_needed'],
        ['J-T6', 'blocked'], ['J-T7', 'unknown'],
        // J-T8 merged: a tag on a job that never emptied joins nothing.
        ['J-T8', 'pool_cap'],
        // A tag for a job outside the ledger window creates no outcome.
        ['J-FOREIGN', 'pool_cap'],
      ]);
      const view = outcomeLearningView(learnFleetOutcomes(null, ledger, undefined, undefined, undefined, undefined, emptyTags));
      expect(view.finished).toBe(8);
      const cell = view.cells.find((c) => c.resource === 'devin' && c.jobType === 'work');
      expect(cell).toMatchObject({
        attempts: 8, merges: 1, goodMerges: 1,
        poolCaps: 3, emptyNoops: 2, emptyFailures: 0,
      });
      expect(cell?.poolCapRate).toBeCloseTo(3 / 8);
      // The pool-cap pattern fires at the recurring threshold; the recorded
      // no-ops stay evidence and blocked/unknown tags pattern on nothing.
      const patterns = view.improvementJobs
        .filter((job) => job.resource === 'devin' && job.repo === 'phantom' && job.jobType === 'work')
        .map((job) => job.pattern);
      expect(patterns).toEqual(expect.arrayContaining(['pool-cap']));
      expect(patterns).not.toContain('empty-failure');
      const poolJob = view.improvementJobs.find((job) => job.pattern === 'pool-cap');
      expect(poolJob).toMatchObject({ attempts: 8, resource: 'devin', repo: 'phantom', jobType: 'work' });
      expect(poolJob?.rate).toBeCloseTo(3 / 8);
      expect(poolJob?.task).toContain('3 of 8');
      // Without the tag map the same ledger folds identically to before:
      // the closes stay plain failures with no named-cause counts.
      const untagged = outcomeLearningView(learnFleetOutcomes(null, ledger));
      const plain = untagged.cells.find((c) => c.resource === 'devin' && c.jobType === 'work');
      expect(plain).toMatchObject({ poolCaps: 0, emptyNoops: 0 });
      expect(plain?.poolCapRate).toBe(0);
      expect(untagged.improvementJobs.map((job) => job.pattern)).not.toContain('pool-cap');
    });

    it('consumes a recorded empty tag once across a relaunch\'s repeated empties', () => {
      const ledger = [
        // J-R empties, relaunches and empties again: the tag ledger keeps
        // one verdict per job, so only the first recorded empty close may
        // carry it — the second close is an untagged failure.
        JSON.stringify({ event: 'launch', job: 'J-R', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T00:00:00+00:00' }),
        JSON.stringify({ event: 'finish', job: 'J-R', lane: 'devin', tokens_total: 300, wall_s: 120, empty: true }),
        JSON.stringify({ event: 'launch', job: 'J-R', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T01:00:00+00:00' }),
        JSON.stringify({ event: 'finish', job: 'J-R', lane: 'devin', tokens_total: 400, wall_s: 140, empty: true }),
        // Two more pool_cap jobs reach the recurring threshold honestly.
        JSON.stringify({ event: 'launch', job: 'J-S1', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T02:00:00+00:00' }),
        JSON.stringify({ event: 'finish', job: 'J-S1', lane: 'devin', tokens_total: 500, wall_s: 160, empty: true }),
        JSON.stringify({ event: 'launch', job: 'J-S2', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T03:00:00+00:00' }),
        JSON.stringify({ event: 'finish', job: 'J-S2', lane: 'devin', tokens_total: 600, wall_s: 180, empty: true }),
      ].join('\n');
      const emptyTags = new Map<string, string>([
        ['J-R', 'pool_cap'], ['J-S1', 'pool_cap'], ['J-S2', 'pool_cap'],
      ]);
      const view = outcomeLearningView(learnFleetOutcomes(null, ledger, undefined, undefined, undefined, undefined, emptyTags));
      const cell = view.cells.find((c) => c.resource === 'devin' && c.jobType === 'work');
      // Four attempts (J-R twice, J-S1, J-S2), three recorded pool_cap
      // tags consumed once each — J-R's second empty close is untagged.
      expect(cell).toMatchObject({ attempts: 4, poolCaps: 3, emptyNoops: 0 });
      expect(cell?.poolCapRate).toBeCloseTo(3 / 4);
    });

    it('tallies the finish row\'s recorded failure_reason per cell as named empty causes', () => {
      const launch = (job: string, ts: string) =>
        JSON.stringify({ event: 'launch', job, repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts });
      const finish = (job: string, extra: Record<string, unknown>) =>
        JSON.stringify({ event: 'finish', job, lane: 'devin', tokens_total: 300, wall_s: 120, empty: true, ...extra });
      const ledger = [
        // Three provider_authentication empties — two on the error class
        // the emptyFailures count reads, one on the unknown class it
        // deliberately skips: the recorded cause still tallies all three.
        launch('J-C1', '2026-11-01T00:00:00+00:00'),
        finish('J-C1', { empty_class: 'error', exit_code: 1, failure_reason: 'provider_authentication' }),
        launch('J-C2', '2026-11-01T01:00:00+00:00'),
        finish('J-C2', { empty_class: 'error', exit_code: 1, failure_reason: 'provider_authentication' }),
        launch('J-C3', '2026-11-01T02:00:00+00:00'),
        finish('J-C3', { empty_class: 'unknown', failure_reason: 'provider_authentication' }),
        // A tool_missing and a residual agent_exit_nonzero join the tally.
        launch('J-C4', '2026-11-01T03:00:00+00:00'),
        finish('J-C4', { empty_class: 'error', exit_code: 127, failure_reason: 'tool_missing' }),
        launch('J-C5', '2026-11-01T04:00:00+00:00'),
        finish('J-C5', { empty_class: 'error', exit_code: 1, failure_reason: 'agent_exit_nonzero' }),
        // Rows without a recorded cause, malformed labels and a
        // non-empty finish carrying the field contribute nothing.
        launch('J-C6', '2026-11-01T05:00:00+00:00'),
        finish('J-C6', { empty_class: 'error', exit_code: 1 }),
        launch('J-C7', '2026-11-01T06:00:00+00:00'),
        finish('J-C7', { empty_class: 'error', exit_code: 1, failure_reason: 'Provider Auth Failed!' }),
        launch('J-C8', '2026-11-01T07:00:00+00:00'),
        JSON.stringify({ event: 'finish', job: 'J-C8', lane: 'devin', tokens_total: 900, wall_s: 200, failure_reason: 'provider_error' }),
        // One merged attempt keeps the cell from reading all-dead.
        launch('J-C9', '2026-11-01T08:00:00+00:00'),
        JSON.stringify({ event: 'finish', job: 'J-C9', lane: 'devin', tokens_total: 1000, wall_s: 300 }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-C9', prUrl: 'https://github.com/ashlrai/phantom/pull/52', outcome: 'MERGED', mergedAt: '2026-11-01T09:00:00+00:00', ts: '2026-11-01T09:01:00+00:00' }),
      ].join('\n');
      const view = outcomeLearningView(learnFleetOutcomes(null, ledger));
      const cell = view.cells.find((c) => c.resource === 'devin' && c.jobType === 'work');
      // J-C8's finish carries no `empty: true`, so its attempt stays
      // open and censored — eight closed attempts total, six of them
      // error-class empty deaths (J-C6 and J-C7 included; the
      // malformed label still records its class, just no cause).
      expect(cell).toMatchObject({ attempts: 8, merges: 1, goodMerges: 1, emptyFailures: 6 });
      // Count-descending, label-ascending: provider_authentication leads
      // with all three recorded rows including the unknown-class one;
      // the malformed and non-empty rows never joined.
      expect(cell?.failureReasons).toEqual([
        { reason: 'provider_authentication', count: 3 },
        { reason: 'agent_exit_nonzero', count: 1 },
        { reason: 'tool_missing', count: 1 },
      ]);
      // The dominant recorded cause reaches the recurring threshold and
      // names the improvement job; agent_exit_nonzero tallies as
      // evidence but never patterns — the generic empty-failure count
      // already covers it.
      const causeJob = view.improvementJobs.find((job) => job.pattern === 'empty-cause');
      expect(causeJob).toMatchObject({ attempts: 8, resource: 'devin', repo: 'phantom', jobType: 'work' });
      expect(causeJob?.rate).toBeCloseTo(3 / 8);
      expect(causeJob?.title).toContain('provider authentication');
      expect(causeJob?.task).toContain('"provider_authentication"');
      expect(causeJob?.task).toContain('provider-side failure');
      expect(causeJob?.task).toContain('agent_exit_nonzero (1)');
      expect(causeJob?.task).toContain('tool_missing (1)');
      const patterns = view.improvementJobs
        .filter((job) => job.resource === 'devin' && job.repo === 'phantom' && job.jobType === 'work')
        .map((job) => job.pattern);
      expect(patterns).toEqual(expect.arrayContaining(['empty-cause', 'empty-failure']));
      // Without any recorded failure_reason the tally stays null —
      // unknown, never a zeroed list.
      const bare = outcomeLearningView(learnFleetOutcomes(null, [
        launch('J-B1', '2026-11-01T00:00:00+00:00'),
        finish('J-B1', { empty_class: 'error', exit_code: 1 }),
      ].join('\n')));
      expect(bare.cells[0]?.failureReasons).toBeNull();
      expect(bare.improvementJobs.map((job) => job.pattern)).not.toContain('empty-cause');
    });

    it('patterns the exit-status capture gap the class counts cannot see', () => {
      const launch = (job: string, ts: string) =>
        JSON.stringify({ event: 'launch', job, repo: 'phantom', lane: 'claude', tier: 'work', model: 'sonnet', ts });
      const ledger = [
        // Three unknown-class empties whose only recorded evidence is
        // the missing exit status — emptyFailures stays 0 by design,
        // so without the failure_reason join nothing would ever name
        // this recurring capture gap.
        launch('J-X1', '2026-11-01T00:00:00+00:00'),
        JSON.stringify({ event: 'finish', job: 'J-X1', lane: 'claude', tokens_total: 300, wall_s: 120, empty: true, empty_class: 'unknown', failure_reason: 'exit_status_missing' }),
        launch('J-X2', '2026-11-01T01:00:00+00:00'),
        JSON.stringify({ event: 'finish', job: 'J-X2', lane: 'claude', tokens_total: 300, wall_s: 120, empty: true, empty_class: 'unknown', failure_reason: 'exit_status_missing' }),
        launch('J-X3', '2026-11-01T02:00:00+00:00'),
        JSON.stringify({ event: 'finish', job: 'J-X3', lane: 'claude', tokens_total: 300, wall_s: 120, empty: true, empty_class: 'unknown', failure_reason: 'exit_status_missing' }),
        launch('J-X4', '2026-11-01T03:00:00+00:00'),
        JSON.stringify({ event: 'finish', job: 'J-X4', lane: 'claude', tokens_total: 300, wall_s: 120, empty: true, empty_class: 'unknown', failure_reason: 'exit_status_missing' }),
      ].join('\n');
      const view = outcomeLearningView(learnFleetOutcomes(null, ledger));
      const cell = view.cells.find((c) => c.resource === 'claude');
      expect(cell).toMatchObject({ attempts: 4, emptyFailures: 0 });
      expect(cell?.failureReasons).toEqual([{ reason: 'exit_status_missing', count: 4 }]);
      const causeJob = view.improvementJobs.find((job) => job.pattern === 'empty-cause');
      expect(causeJob).toMatchObject({ attempts: 4, resource: 'claude', repo: 'phantom', jobType: 'work' });
      expect(causeJob?.rate).toBeCloseTo(1);
      expect(causeJob?.title).toContain('exit status missing');
      expect(causeJob?.task).toContain('exit capture');
      expect(view.improvementJobs.map((job) => job.pattern)).not.toContain('empty-failure');
    });

    it('counts a relaunch\'s repeated empty causes per attempt, not once per job', () => {
      const launch = (job: string, ts: string) =>
        JSON.stringify({ event: 'launch', job, repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts });
      const ledger = [
        // J-R empties twice with the same recorded cause: each finish
        // row is its own attempt's death certificate, so both count —
        // unlike the per-job post-hoc tag's consume-once rule.
        launch('J-R', '2026-11-01T00:00:00+00:00'),
        JSON.stringify({ event: 'finish', job: 'J-R', lane: 'devin', tokens_total: 300, wall_s: 120, empty: true, empty_class: 'error', exit_code: 1, failure_reason: 'launch_timeout' }),
        launch('J-R', '2026-11-01T01:00:00+00:00'),
        JSON.stringify({ event: 'finish', job: 'J-R', lane: 'devin', tokens_total: 400, wall_s: 140, empty: true, empty_class: 'error', exit_code: 124, failure_reason: 'launch_timeout' }),
        launch('J-S', '2026-11-01T02:00:00+00:00'),
        JSON.stringify({ event: 'finish', job: 'J-S', lane: 'devin', tokens_total: 500, wall_s: 160, empty: true, empty_class: 'error', exit_code: 124, failure_reason: 'launch_timeout' }),
      ].join('\n');
      const view = outcomeLearningView(learnFleetOutcomes(null, ledger));
      const cell = view.cells.find((c) => c.resource === 'devin');
      expect(cell).toMatchObject({ attempts: 3 });
      expect(cell?.failureReasons).toEqual([{ reason: 'launch_timeout', count: 3 }]);
      const causeJob = view.improvementJobs.find((job) => job.pattern === 'empty-cause');
      expect(causeJob?.rate).toBeCloseTo(1);
      expect(causeJob?.task).toContain('timeout budget');
    });

    it('closes still-open attempts on the publish station\'s recorded non-PR verdict', () => {
      const launch = (job: string, ts: string) =>
        JSON.stringify({ event: 'launch', job, repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts });
      const finish = (job: string, tokens: number) =>
        JSON.stringify({ event: 'finish', job, lane: 'devin', tokens_total: tokens, wall_s: 200 });
      const pub = (job: string, cls: string, ts: string, extra: Record<string, unknown> = {}) =>
        JSON.stringify({ event: 'publish', job, lane: 'devin', class: cls, ts, ...extra });
      const verdict = (job: string, pr: number, outcome: 'MERGED' | 'CLOSED', ts: string) =>
        JSON.stringify({
          event: 'publish', source: 'metrics-outcomes-reconciler', jobId: job,
          prUrl: `https://github.com/ashlrai/phantom/pull/${pr}`, outcome,
          ...(outcome === 'MERGED' ? { mergedAt: ts } : { closedAt: ts }), ts,
        });
      const ledger = [
        // J-PD1's publish station denied the PR: a recorded non-PR verdict,
        // so the attempt resolves now as a publish death — carrying its
        // recorded spend — instead of waiting out the censor horizon.
        launch('J-PD1', '2026-11-01T00:00:00+00:00'),
        finish('J-PD1', 600),
        pub('J-PD1', 'denied', '2026-11-01T01:00:00+00:00'),
        // J-PD2 gate-aborted and J-PD3's work was archived: the same
        // recorded non-PR disposition under the station's other labels.
        launch('J-PD2', '2026-11-01T00:10:00+00:00'),
        finish('J-PD2', 800),
        pub('J-PD2', 'abort_secret_shape', '2026-11-01T01:10:00+00:00'),
        launch('J-PD3', '2026-11-01T00:20:00+00:00'),
        finish('J-PD3', 400),
        pub('J-PD3', 'archived', '2026-11-01T01:20:00+00:00'),
        // J-PD4's station found nothing publishable — even a reaper-inferred
        // empty is the recorded verdict.
        launch('J-PD4', '2026-11-01T00:30:00+00:00'),
        finish('J-PD4', 500),
        pub('J-PD4', 'empty', '2026-11-01T01:30:00+00:00', { inferred: true }),
        // J-PD5's station reported a PR: only the reconciler's MERGED
        // verdict may resolve the attempt.
        launch('J-PD5', '2026-11-01T00:40:00+00:00'),
        finish('J-PD5', 700),
        pub('J-PD5', 'pr', '2026-11-01T01:40:00+00:00', { url: 'https://github.com/ashlrai/phantom/pull/105' }),
        verdict('J-PD5', 105, 'MERGED', '2026-11-01T02:40:00+00:00'),
        // J-PD6's station could not classify the publish: 'unknown'
        // records no disposition, so the attempt stays open.
        launch('J-PD6', '2026-11-01T00:50:00+00:00'),
        finish('J-PD6', 900),
        pub('J-PD6', 'unknown', '2026-11-01T01:50:00+00:00'),
        // J-PD7 was denied then republished into a PR: the denial is
        // superseded and the reconciler's MERGED verdict resolves it.
        launch('J-PD7', '2026-11-01T01:00:00+00:00'),
        finish('J-PD7', 300),
        pub('J-PD7', 'denied', '2026-11-01T02:00:00+00:00'),
        pub('J-PD7', 'pr', '2026-11-01T02:30:00+00:00', { url: 'https://github.com/ashlrai/phantom/pull/107' }),
        verdict('J-PD7', 107, 'MERGED', '2026-11-01T03:30:00+00:00'),
        // J-PD8's station reported a PR, then a later republish was denied:
        // the recorded `pr` class is sticky — the pull request's verdict is
        // still the reconciler's to render, so the attempt stays open.
        launch('J-PD8', '2026-11-01T01:10:00+00:00'),
        finish('J-PD8', 300),
        pub('J-PD8', 'pr', '2026-11-01T02:10:00+00:00', { url: 'https://github.com/ashlrai/phantom/pull/108' }),
        pub('J-PD8', 'denied', '2026-11-01T02:40:00+00:00'),
        // J-PD9's publish row carries a bounded label outside the station's
        // vocabulary: foreign evidence records no disposition either.
        launch('J-PD9', '2026-11-01T01:20:00+00:00'),
        finish('J-PD9', 300),
        pub('J-PD9', 'mystery_state', '2026-11-01T02:20:00+00:00'),
        // J-PD10 never reached the station: no publish row, stays open.
        launch('J-PD10', '2026-11-01T01:30:00+00:00'),
        finish('J-PD10', 300),
        // J-PD11's PR closed unmerged: the reconciler's CLOSED verdict
        // resolves it — a plain closed attempt, not a publish death.
        launch('J-PD11', '2026-11-01T01:40:00+00:00'),
        finish('J-PD11', 300),
        pub('J-PD11', 'pr', '2026-11-01T02:50:00+00:00', { url: 'https://github.com/ashlrai/phantom/pull/111' }),
        verdict('J-PD11', 111, 'CLOSED', '2026-11-01T04:00:00+00:00'),
        // A publish verdict naming no open assign records nothing.
        pub('J-PD-ORPHAN', 'denied', '2026-11-01T03:00:00+00:00'),
      ].join('\n');
      const view = outcomeLearningView(learnFleetOutcomes(null, ledger));
      expect(view.finished).toBe(7);
      expect(view.malformed).toBe(0);
      const cell = view.cells.find((c) => c.resource === 'devin' && c.jobType === 'work');
      // PD1-PD4 publish deaths, PD5 and PD7 merged, PD11 closed-unmerged:
      // seven attempts, two merges — the station verdicts count as their
      // own recorded failures instead of censored pendings.
      expect(cell).toMatchObject({
        attempts: 7, merges: 2, goodMerges: 2, censored: 0,
        publishDeaths: 4, launchDeaths: 0, emptyFailures: 0,
      });
      expect(cell?.publishDeathRate).toBeCloseTo(4 / 7);
      // Every resolved attempt carried its own tokens_total.
      expect(cell?.meanUsage).toBeCloseTo(3600 / 7);
      // Only the two merged attempts report minutes-to-merge: PD5 ran
      // 120 min to merge, PD7's relaunch-path merge 150.
      expect(cell?.meanMinutesToMerge).toBeCloseTo(135);
      // Four publish deaths clear the recurring bar: the cell names the
      // stage that keeps killing its attempts.
      const job = view.improvementJobs.find((j) => j.pattern === 'publish-death');
      expect(job).toMatchObject({ resource: 'devin', model: 'swe-2-max', jobType: 'work', repo: 'phantom', attempts: 7 });
      expect(job?.rate).toBeCloseTo(4 / 7);
      expect(job?.task).toContain('4 of 7');
    });

    it('folds batch members per line and never the session id', () => {
      // A typical session id fits ident(): before this fold it opened an
      // attempt that could never resolve. It must now skip as infrastructure.
      const bid = 'RQ-BATCH-PHANTOM-CONTRIB-MAC-A1B2C3D4E5F6';
      const ledger = [
        JSON.stringify({ event: 'batch_claim', job: 'J-A', batch: bid, repo: 'phantom', lane: 'claude', tier: 'work', area: 'core', model: 'sonnet', ts: '2026-11-01T00:00:00+00:00' }),
        JSON.stringify({ event: 'batch_claim', job: 'J-B', batch: bid, repo: 'phantom', lane: 'claude', tier: 'work', area: 'core', model: 'sonnet', ts: '2026-11-01T00:00:00+00:00' }),
        JSON.stringify({ event: 'launch', job: bid, repo: 'phantom', lane: 'claude', tier: 'work', model: 'sonnet', batch_size: 2, ts: '2026-11-01T00:10:00+00:00' }),
        JSON.stringify({ event: 'finish', job: bid, lane: 'claude', tokens_total: 9000, wall_s: 3600, batch_size: 2 }),
        // done publishes on its own and resolves on the reconciler verdict;
        // failed requeues with no publish, so its attempt is dead.
        JSON.stringify({ event: 'task_outcome', job: 'J-A', batch: bid, lane: 'claude', repo: 'phantom', outcome: 'done', model: 'sonnet', ts: '2026-11-01T01:10:00+00:00' }),
        JSON.stringify({ event: 'task_outcome', job: 'J-B', batch: bid, lane: 'claude', repo: 'phantom', outcome: 'failed', model: 'sonnet', reason: 'no diff', ts: '2026-11-01T01:10:00+00:00' }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-A', prUrl: 'https://github.com/ashlrai/phantom/pull/11', outcome: 'MERGED', mergedAt: '2026-11-01T02:00:00+00:00', ts: '2026-11-01T02:01:00+00:00' }),
        // J-B requeued and relaunched solo: a fresh attempt, not an overwrite.
        JSON.stringify({ event: 'launch', job: 'J-B', repo: 'phantom', lane: 'claude', tier: 'work', model: 'sonnet', ts: '2026-11-01T03:00:00+00:00' }),
        JSON.stringify({ event: 'finish', job: 'J-B', lane: 'claude', tokens_total: 1500, wall_s: 600 }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-B', prUrl: 'https://github.com/ashlrai/phantom/pull/12', outcome: 'MERGED', mergedAt: '2026-11-01T04:00:00+00:00', ts: '2026-11-01T04:01:00+00:00' }),
      ].join('\n');
      const view = outcomeLearningView(learnFleetOutcomes(null, ledger));
      expect(view.finished).toBe(3);
      expect(view.malformed).toBe(0);
      const cell = view.cells.find((c) => c.resource === 'claude' && c.jobType === 'work');
      // J-A merged in the batch, J-B's batch attempt died and its solo
      // relaunch merged: three attempts, two merges. Member usage is
      // unmeasured (no per-member finish), so the cell mean is imputed.
      expect(cell).toMatchObject({ attempts: 3, merges: 2, goodMerges: 2, censored: 0 });
      expect(cell?.meanUsage).toBeCloseTo(1500);
      // J-A merged 110 min after the session launch; J-B's solo relaunch 60.
      expect(cell?.meanMinutesToMerge).toBeCloseTo(85);
    });

    it('closes member attempts when the batch session dies, and counts nothing for a batch that never launched', () => {
      // Past the 64-char ident bound: the session rows must skip cleanly
      // rather than count malformed.
      const dead = 'RQ-BATCH-PHANTOM-CONTRIB-MAC-DISPATCHD-QUEUE-BATCH-SESSIONS-2-A1B2C3D4';
      const unborn = 'RQ-BATCH-PHANTOM-CONTRIB-MAC-C3D4E5F6A7B8';
      const ledger = [
        JSON.stringify({ event: 'batch_claim', job: 'J-C', batch: dead, repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T00:00:00+00:00' }),
        JSON.stringify({ event: 'batch_claim', job: 'J-D', batch: dead, repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T00:00:00+00:00' }),
        JSON.stringify({ event: 'launch', job: dead, repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', batch_size: 2, ts: '2026-11-01T00:10:00+00:00' }),
        // The launcher died before the session reported: both member
        // attempts close unmerged, like a solo dead launch.
        JSON.stringify({ event: 'launch_terminal', job: dead, reason: 'launcher-exited', ts: '2026-11-01T00:20:00+00:00' }),
        // J-C requeued and relaunched solo, then merged.
        JSON.stringify({ event: 'launch', job: 'J-C', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T01:00:00+00:00' }),
        JSON.stringify({ event: 'finish', job: 'J-C', lane: 'devin', tokens_total: 900, wall_s: 400 }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-C', prUrl: 'https://github.com/ashlrai/phantom/pull/13', outcome: 'MERGED', mergedAt: '2026-11-01T02:00:00+00:00', ts: '2026-11-01T02:01:00+00:00' }),
        // Claims for a bundle released before launch (spawn failure writes
        // launch_terminal with no launch row): no attempt ever opened.
        JSON.stringify({ event: 'batch_claim', job: 'J-E', batch: unborn, repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T03:00:00+00:00' }),
        JSON.stringify({ event: 'launch_terminal', job: unborn, reason: 'spawn-failed', ts: '2026-11-01T03:01:00+00:00' }),
      ].join('\n');
      const view = outcomeLearningView(learnFleetOutcomes(null, ledger));
      expect(view.finished).toBe(3);
      expect(view.malformed).toBe(0);
      const cell = view.cells.find((c) => c.resource === 'devin' && c.jobType === 'work');
      // J-C dead-in-batch + J-C merged solo + J-D dead-in-batch = 3 attempts,
      // 1 merge. J-E's unborn bundle contributes nothing.
      expect(cell).toMatchObject({ attempts: 3, merges: 1, goodMerges: 1, censored: 0 });
      expect(cell?.mergeRate).toBeCloseTo(1 / 3);
      // The dead session's launch_terminal closes its member attempts as
      // launch deaths; J-C's solo relaunch merge is not one.
      expect(cell).toMatchObject({ launchDeaths: 2, emptyFailures: 0 });
      expect(cell?.launchDeathRate).toBeCloseTo(2 / 3);
    });

    it('keeps jobs-ledger token readings out of the allowance-unit fields', () => {
      const ledgerView = outcomeLearningView(learnFleetOutcomes(null, LEDGER));
      const ledgerCell = ledgerView.cells.find((c) => c.resource === 'devin' && c.jobType === 'work');
      // tokens_total is a different unit: it feeds usage/meanUsage but never
      // the allowance fields a dispatch-unit consumer like the selector reads.
      expect(ledgerCell).toMatchObject({ usageAllowance: 0, usageAllowanceKnown: 0 });
      expect(ledgerCell!.usage).toBeGreaterThan(0);
      const mixed = outcomeLearningView(learnFleetOutcomes(LOG, LEDGER));
      const dispatchCell = mixed.cells.find((c) => c.resource === 'devin' && c.model === 'swe-2-max' && c.jobType === 'code');
      // Every dispatch-log outcome carries a measured allowance reading, so
      // the allowance sum equals the cell's usage sum and known equals attempts.
      expect(dispatchCell).toMatchObject({ usageAllowanceKnown: dispatchCell!.attempts });
      expect(dispatchCell!.usageAllowance).toBeCloseTo(dispatchCell!.usage);
    });

    it('keeps dispatch-log learning identical when the ledger is absent', () => {
      const viaFleet = learnFleetOutcomes(LOG, null);
      const viaPlain = learnOutcomes(LOG);
      expect(viaFleet).toEqual(viaPlain);
      expect(learnFleetOutcomes(null, null)).toMatchObject({ finished: 0, malformed: 0, cells: [] });
    });

    it('counts a merge recorded as reverted as a failed attempt, never a held merge', () => {
      const ledger = [
        JSON.stringify({ event: 'launch', job: 'J-R', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T00:00:00+00:00' }),
        JSON.stringify({ event: 'finish', job: 'J-R', lane: 'devin', tokens_total: 500, wall_s: 200 }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-R', prUrl: 'https://github.com/ashlrai/phantom/pull/21', outcome: 'MERGED', mergedAt: '2026-11-01T01:00:00+00:00', ts: '2026-11-01T01:01:00+00:00' }),
        // The fleet's own revert record lands after the merge verdict.
        JSON.stringify({ event: 'revert', job: 'J-R', lane: 'devin', ts: '2026-11-01T05:00:00+00:00' }),
        // An explicit reverted:false is not evidence: the merge stays held.
        JSON.stringify({ event: 'launch', job: 'J-K', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T02:00:00+00:00' }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-K', prUrl: 'https://github.com/ashlrai/phantom/pull/22', outcome: 'MERGED', mergedAt: '2026-11-01T03:00:00+00:00', ts: '2026-11-01T03:01:00+00:00', reverted: false }),
      ].join('\n');
      const view = outcomeLearningView(learnFleetOutcomes(null, ledger));
      expect(view.finished).toBe(2);
      expect(view.malformed).toBe(0);
      const cell = view.cells.find((c) => c.resource === 'devin' && c.jobType === 'work');
      // J-R's merge did not hold: one failed attempt that still spent its
      // 500 recorded tokens; J-K's held merge counts normally.
      expect(cell).toMatchObject({ attempts: 2, merges: 1, goodMerges: 1, reverted: 1, censored: 0 });
      expect(cell?.mergeRate).toBeCloseTo(0.5);
      expect(cell?.meanUsage).toBeCloseTo(500);
    });

    it('keeps a merge held when the revert evidence predates the verdict', () => {
      const ledger = [
        // Revert evidence from an earlier merge era of the same job id.
        JSON.stringify({ event: 'revert', job: 'J-E', lane: 'devin', ts: '2026-11-01T00:00:00+00:00' }),
        JSON.stringify({ event: 'launch', job: 'J-E', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T01:00:00+00:00' }),
        // A revert recorded after the launch but before this attempt's merge
        // verdict cannot have undone a merge that did not exist yet.
        JSON.stringify({ event: 'revert', job: 'J-M', lane: 'devin', reverted_at: '2026-11-01T01:30:00+00:00', ts: '2026-11-01T01:31:00+00:00' }),
        JSON.stringify({ event: 'launch', job: 'J-M', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T01:00:00+00:00' }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-E', prUrl: 'https://github.com/ashlrai/phantom/pull/23', outcome: 'MERGED', mergedAt: '2026-11-01T02:00:00+00:00', ts: '2026-11-01T02:01:00+00:00' }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-M', prUrl: 'https://github.com/ashlrai/phantom/pull/24', outcome: 'MERGED', mergedAt: '2026-11-01T02:30:00+00:00', ts: '2026-11-01T02:31:00+00:00' }),
      ].join('\n');
      const view = outcomeLearningView(learnFleetOutcomes(null, ledger));
      expect(view.finished).toBe(2);
      const cell = view.cells.find((c) => c.resource === 'devin' && c.jobType === 'work');
      expect(cell).toMatchObject({ attempts: 2, merges: 2, goodMerges: 2, reverted: 0 });
    });

    it('counts a relaunch merge after the revert as a fresh held merge', () => {
      const ledger = [
        JSON.stringify({ event: 'launch', job: 'J-2A', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T00:00:00+00:00' }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-2A', prUrl: 'https://github.com/ashlrai/phantom/pull/25', outcome: 'MERGED', mergedAt: '2026-11-01T01:00:00+00:00', ts: '2026-11-01T01:01:00+00:00' }),
        JSON.stringify({ event: 'revert', job: 'J-2A', lane: 'devin', ts: '2026-11-01T02:00:00+00:00' }),
        // Recut relaunch of the same job id after the revert: a fresh attempt.
        JSON.stringify({ event: 'launch', job: 'J-2A', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T03:00:00+00:00' }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-2A', prUrl: 'https://github.com/ashlrai/phantom/pull/26', outcome: 'MERGED', mergedAt: '2026-11-01T04:00:00+00:00', ts: '2026-11-01T04:01:00+00:00' }),
      ].join('\n');
      const view = outcomeLearningView(learnFleetOutcomes(null, ledger));
      expect(view.finished).toBe(2);
      const cell = view.cells.find((c) => c.resource === 'devin' && c.jobType === 'work');
      // First attempt's merge was reverted; the relaunch's merge post-dates
      // the revert and stays held.
      expect(cell).toMatchObject({ attempts: 2, merges: 1, goodMerges: 1, reverted: 1 });
    });

    it('closes an unresolved attempt as reverted on post-launch revert evidence, and ignores pre-launch evidence', () => {
      const ledger = [
        // J-O's merge verdict never reached the window, but its revert did:
        // the attempt is a recorded failure, not missing data.
        JSON.stringify({ event: 'launch', job: 'J-O', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T00:00:00+00:00' }),
        JSON.stringify({ event: 'finish', job: 'J-O', lane: 'devin', tokens_total: 300, wall_s: 100 }),
        JSON.stringify({ event: 'revert', job: 'J-O', lane: 'devin', ts: '2026-11-01T01:00:00+00:00' }),
        // J-P's only revert evidence predates its launch — an earlier era —
        // so the still-open attempt is untouched.
        JSON.stringify({ event: 'revert', job: 'J-P', lane: 'devin', ts: '2026-11-01T00:30:00+00:00' }),
        JSON.stringify({ event: 'launch', job: 'J-P', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T02:00:00+00:00' }),
      ].join('\n');
      const view = outcomeLearningView(learnFleetOutcomes(null, ledger));
      expect(view.finished).toBe(1);
      expect(view.malformed).toBe(0);
      const cell = view.cells.find((c) => c.resource === 'devin' && c.jobType === 'work');
      expect(cell).toMatchObject({ attempts: 1, merges: 0, goodMerges: 0, reverted: 1 });
      expect(cell?.meanUsage).toBeCloseTo(300);
    });

    it('discounts a batch member merge recorded as reverted', () => {
      const bid = 'RQ-BATCH-PHANTOM-REV-A1B2C3D4';
      const ledger = [
        JSON.stringify({ event: 'batch_claim', job: 'J-M1', batch: bid, repo: 'phantom', lane: 'claude', tier: 'work', model: 'sonnet', ts: '2026-11-01T00:00:00+00:00' }),
        JSON.stringify({ event: 'launch', job: bid, repo: 'phantom', lane: 'claude', tier: 'work', model: 'sonnet', batch_size: 1, ts: '2026-11-01T00:10:00+00:00' }),
        JSON.stringify({ event: 'task_outcome', job: 'J-M1', batch: bid, lane: 'claude', repo: 'phantom', outcome: 'done', model: 'sonnet', ts: '2026-11-01T01:00:00+00:00' }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-M1', prUrl: 'https://github.com/ashlrai/phantom/pull/27', outcome: 'MERGED', mergedAt: '2026-11-01T02:00:00+00:00', ts: '2026-11-01T02:01:00+00:00' }),
        JSON.stringify({ event: 'revert', job: 'J-M1', lane: 'claude', ts: '2026-11-01T05:00:00+00:00' }),
      ].join('\n');
      const view = outcomeLearningView(learnFleetOutcomes(null, ledger));
      expect(view.finished).toBe(1);
      const cell = view.cells.find((c) => c.resource === 'claude' && c.jobType === 'work');
      expect(cell).toMatchObject({ attempts: 1, merges: 0, goodMerges: 0, reverted: 1 });
    });

    it('discounts merges the standing revert-outcomes keys name through each verdict\'s own PR claim', () => {
      const ledger = [
        // J-S1 merged pull/41 — a git-only revert the jobs ledger never
        // recorded; only the supplied standing keys can discount it.
        JSON.stringify({ event: 'launch', job: 'J-S1', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T00:00:00+00:00' }),
        JSON.stringify({ event: 'finish', job: 'J-S1', lane: 'devin', tokens_total: 500, wall_s: 200 }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-S1', prUrl: 'https://github.com/ashlrai/phantom/pull/41', outcome: 'MERGED', mergedAt: '2026-11-01T01:00:00+00:00', ts: '2026-11-01T01:01:00+00:00' }),
        // J-S2 merged pull/42 with no revert record: stays held.
        JSON.stringify({ event: 'launch', job: 'J-S2', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T02:00:00+00:00' }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-S2', prUrl: 'https://github.com/ashlrai/phantom/pull/42', outcome: 'MERGED', mergedAt: '2026-11-01T03:00:00+00:00', ts: '2026-11-01T03:01:00+00:00' }),
        // J-S3 and J-S4 both claim pull/43: a contested claim never discounts.
        JSON.stringify({ event: 'launch', job: 'J-S3', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T04:00:00+00:00' }),
        JSON.stringify({ event: 'launch', job: 'J-S4', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T04:30:00+00:00' }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-S3', prUrl: 'https://github.com/ashlrai/phantom/pull/43', outcome: 'MERGED', mergedAt: '2026-11-01T05:00:00+00:00', ts: '2026-11-01T05:01:00+00:00' }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-S4', prUrl: 'https://github.com/ashlrai/phantom/pull/43', outcome: 'CLOSED', closedAt: '2026-11-01T05:30:00+00:00', ts: '2026-11-01T05:31:00+00:00' }),
        // J-S5's first merge (pull/44) was reverted; its recut relaunch
        // merged pull/45 — a different PR, so the second merge stays held.
        JSON.stringify({ event: 'launch', job: 'J-S5', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T06:00:00+00:00' }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-S5', prUrl: 'https://github.com/ashlrai/phantom/pull/44', outcome: 'MERGED', mergedAt: '2026-11-01T07:00:00+00:00', ts: '2026-11-01T07:01:00+00:00' }),
        JSON.stringify({ event: 'launch', job: 'J-S5', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T08:00:00+00:00' }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-S5', prUrl: 'https://github.com/ashlrai/phantom/pull/45', outcome: 'MERGED', mergedAt: '2026-11-01T09:00:00+00:00', ts: '2026-11-01T09:01:00+00:00' }),
      ].join('\n');
      const keys = new Set(['ashlrai/phantom#41', 'ashlrai/phantom#43', 'ashlrai/phantom#44']);
      const view = outcomeLearningView(learnFleetOutcomes(null, ledger, undefined, keys));
      expect(view.finished).toBe(6);
      expect(view.malformed).toBe(0);
      const cell = view.cells.find((c) => c.resource === 'devin' && c.jobType === 'work');
      // J-S1 and J-S5's first merge did not hold; J-S2, the contested J-S3
      // merge and J-S5's relaunch merge stay held; J-S4 closed unmerged.
      expect(cell).toMatchObject({ attempts: 6, merges: 3, goodMerges: 3, reverted: 2, censored: 0 });
      // Without the keys the same ledger reads every merge as held.
      const plain = outcomeLearningView(learnFleetOutcomes(null, ledger));
      expect(plain.cells.find((c) => c.resource === 'devin' && c.jobType === 'work'))
        .toMatchObject({ attempts: 6, merges: 5, goodMerges: 5, reverted: 0 });
      // An empty key set is the same as no join at all.
      const empty = outcomeLearningView(learnFleetOutcomes(null, ledger, undefined, new Set()));
      expect(empty.cells.find((c) => c.resource === 'devin' && c.jobType === 'work'))
        .toMatchObject({ attempts: 6, merges: 5, reverted: 0 });
    });

    it('surfaces recurring reverted merges as a revert improvement job', () => {
      const ledger = [
        // Three merges the fleet's own revert evidence proved did not hold,
        // beside three held merges: the cell's held-merge rate stays healthy
        // (low-merge stays quiet) but the undone work is a recurring failure
        // of its own — the pattern the revert counts existed for.
        ...[1, 2, 3].flatMap((n) => [
          JSON.stringify({ event: 'launch', job: `J-V${n}`, repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T00:00:00+00:00' }),
          JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: `J-V${n}`, prUrl: `https://github.com/ashlrai/phantom/pull/${n}`, outcome: 'MERGED', mergedAt: '2026-11-01T01:00:00+00:00', ts: '2026-11-01T01:01:00+00:00' }),
          JSON.stringify({ event: 'revert', job: `J-V${n}`, lane: 'devin', ts: '2026-11-01T05:00:00+00:00' }),
        ]),
        ...[1, 2, 3].flatMap((n) => [
          JSON.stringify({ event: 'launch', job: `J-H${n}`, repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T02:00:00+00:00' }),
          JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: `J-H${n}`, prUrl: `https://github.com/ashlrai/phantom/pull/${10 + n}`, outcome: 'MERGED', mergedAt: '2026-11-01T03:00:00+00:00', ts: '2026-11-01T03:01:00+00:00' }),
        ]),
      ].join('\n');
      const view = outcomeLearningView(learnFleetOutcomes(null, ledger));
      const cell = view.cells.find((c) => c.resource === 'devin' && c.jobType === 'work');
      expect(cell).toMatchObject({ attempts: 6, merges: 3, goodMerges: 3, reverted: 3 });
      expect(view.improvementJobs).toHaveLength(1);
      expect(view.improvementJobs[0]).toMatchObject({
        pattern: 'revert', resource: 'devin', model: 'swe-2-max', jobType: 'work', repo: 'phantom', attempts: 6,
      });
      expect(view.improvementJobs[0]!.rate).toBeCloseTo(0.5);
      expect(view.improvementJobs[0]!.title).toContain('reverted');
      expect(view.improvementJobs[0]!.task).toContain('did not hold');
    });

    it('counts merge-queue friction through each verdict\'s own PR claim', () => {
      const ledger = [
        // J-Q1 merged pull/61 — recorded conflicts plus a required-check
        // failure: dirty AND fixup friction on a held merge.
        JSON.stringify({ event: 'launch', job: 'J-Q1', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T00:00:00+00:00' }),
        JSON.stringify({ event: 'finish', job: 'J-Q1', lane: 'devin', tokens_total: 500, wall_s: 200 }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-Q1', prUrl: 'https://github.com/ashlrai/phantom/pull/61', outcome: 'MERGED', mergedAt: '2026-11-01T01:00:00+00:00', ts: '2026-11-01T01:01:00+00:00' }),
        // J-Q2 merged pull/62 — only a non-required check failure and a
        // plain retry request: queue friction, but neither dirty nor fixup.
        JSON.stringify({ event: 'launch', job: 'J-Q2', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T02:00:00+00:00' }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-Q2', prUrl: 'https://github.com/ashlrai/phantom/pull/62', outcome: 'MERGED', mergedAt: '2026-11-01T03:00:00+00:00', ts: '2026-11-01T03:01:00+00:00' }),
        // J-Q3 and J-Q4 both claim pull/63: a contested claim never joins
        // the PR's conflict evidence to either attempt.
        JSON.stringify({ event: 'launch', job: 'J-Q3', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T04:00:00+00:00' }),
        JSON.stringify({ event: 'launch', job: 'J-Q4', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T04:30:00+00:00' }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-Q3', prUrl: 'https://github.com/ashlrai/phantom/pull/63', outcome: 'MERGED', mergedAt: '2026-11-01T05:00:00+00:00', ts: '2026-11-01T05:01:00+00:00' }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-Q4', prUrl: 'https://github.com/ashlrai/phantom/pull/63', outcome: 'CLOSED', closedAt: '2026-11-01T05:30:00+00:00', ts: '2026-11-01T05:31:00+00:00' }),
        // J-Q5 merged pull/64 — merge-events rows exist only for pull/65,
        // which no verdict claims: nothing joins.
        JSON.stringify({ event: 'launch', job: 'J-Q5', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T06:00:00+00:00' }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-Q5', prUrl: 'https://github.com/ashlrai/phantom/pull/64', outcome: 'MERGED', mergedAt: '2026-11-01T07:00:00+00:00', ts: '2026-11-01T07:01:00+00:00' }),
      ].join('\n');
      const mq = (over: Partial<MergeQueueEvidence>): MergeQueueEvidence => ({
        events: 0, blocked_reasons: [], conflicts: 0, check_failures: 0,
        required_check_failures: 0, check_observations: 0, checks_passed: 0,
        retries: 0, retry_failures: 0, recuts: 0, auto_merge: null, ...over,
      });
      const queue = new Map<string, MergeQueueEvidence>([
        ['ashlrai/phantom#61', mq({ events: 6, conflicts: 2, recuts: 1, blocked_reasons: ['conflict'], check_failures: 2, required_check_failures: 1, check_observations: 4, retries: 1 })],
        ['ashlrai/phantom#62', mq({ events: 3, check_failures: 1, check_observations: 2, retries: 1, checks_passed: 1 })],
        ['ashlrai/phantom#63', mq({ events: 4, conflicts: 3, recuts: 2 })],
        ['ashlrai/phantom#65', mq({ events: 2, conflicts: 1 })],
      ]);
      const view = outcomeLearningView(learnFleetOutcomes(null, ledger, undefined, undefined, queue));
      expect(view.finished).toBe(5);
      expect(view.malformed).toBe(0);
      const cell = view.cells.find((c) => c.resource === 'devin' && c.jobType === 'work');
      // Friction is additive: J-Q1's merge still counts, and only its own
      // PR's unambiguous claim contributes dirty/fixup evidence.
      expect(cell).toMatchObject({ attempts: 5, merges: 4, goodMerges: 4, dirty: 1, fixups: 1, censored: 0 });
      expect(cell?.dirtyRate).toBeCloseTo(1 / 5);
      expect(cell?.fixupRate).toBeCloseTo(1 / 5);
      // Without the join the same ledger records no friction at all.
      const plain = outcomeLearningView(learnFleetOutcomes(null, ledger));
      expect(plain.cells.find((c) => c.resource === 'devin' && c.jobType === 'work'))
        .toMatchObject({ attempts: 5, merges: 4, dirty: 0, fixups: 0 });
      const empty = outcomeLearningView(learnFleetOutcomes(null, ledger, undefined, undefined, new Map()));
      expect(empty.cells.find((c) => c.resource === 'devin' && c.jobType === 'work'))
        .toMatchObject({ attempts: 5, dirty: 0, fixups: 0 });
    });

    it('surfaces recurring merge-queue friction as dirty and fixup improvement jobs', () => {
      const ledger = [
        JSON.stringify({ event: 'launch', job: 'J-R1', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T00:00:00+00:00' }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-R1', prUrl: 'https://github.com/ashlrai/phantom/pull/71', outcome: 'MERGED', mergedAt: '2026-11-01T01:00:00+00:00', ts: '2026-11-01T01:01:00+00:00' }),
        JSON.stringify({ event: 'launch', job: 'J-R2', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T02:00:00+00:00' }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-R2', prUrl: 'https://github.com/ashlrai/phantom/pull/72', outcome: 'MERGED', mergedAt: '2026-11-01T03:00:00+00:00', ts: '2026-11-01T03:01:00+00:00' }),
        JSON.stringify({ event: 'launch', job: 'J-R3', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T04:00:00+00:00' }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-R3', prUrl: 'https://github.com/ashlrai/phantom/pull/73', outcome: 'MERGED', mergedAt: '2026-11-01T05:00:00+00:00', ts: '2026-11-01T05:01:00+00:00' }),
      ].join('\n');
      const mq = (over: Partial<MergeQueueEvidence>): MergeQueueEvidence => ({
        events: 0, blocked_reasons: [], conflicts: 0, check_failures: 0,
        required_check_failures: 0, check_observations: 0, checks_passed: 0,
        retries: 0, retry_failures: 0, recuts: 0, auto_merge: null, ...over,
      });
      // Every merged PR recorded a conflict and a required-check failure:
      // three dirty and three fixup attempts in one cell — the recurring
      // threshold the improvement patterns read.
      const queue = new Map<string, MergeQueueEvidence>([
        ['ashlrai/phantom#71', mq({ events: 5, conflicts: 1, recuts: 1, required_check_failures: 1, check_failures: 1, check_observations: 3 })],
        ['ashlrai/phantom#72', mq({ events: 5, conflicts: 2, blocked_reasons: ['conflict'], required_check_failures: 2, check_failures: 2, check_observations: 4, retry_failures: 1 })],
        ['ashlrai/phantom#73', mq({ events: 4, conflicts: 1, required_check_failures: 1, check_failures: 1, check_observations: 2 })],
      ]);
      const view = outcomeLearningView(learnFleetOutcomes(null, ledger, undefined, undefined, queue));
      const cell = view.cells.find((c) => c.resource === 'devin' && c.jobType === 'work');
      expect(cell).toMatchObject({ attempts: 3, merges: 3, goodMerges: 3, dirty: 3, fixups: 3 });
      expect(cell?.dirtyRate).toBe(1);
      expect(cell?.fixupRate).toBe(1);
      const patterns = view.improvementJobs.filter((job) => job.resource === 'devin').map((job) => job.pattern);
      expect(patterns).toEqual(expect.arrayContaining(['dirty', 'fixup']));
      // The merges still count: friction feeds improvement jobs, never the
      // merge-rate posterior routing samples.
      expect(cell?.mergeRate).toBe(1);
      expect(cell?.goodMergeRate).toBe(1);
    });

    it('folds merge-events ledger rows into the view through --merge-events', async () => {
      home = mkdtempSync(join(tmpdir(), 'outcome-mergeq-'));
      const ledgerPath = join(home, 'jobs.jsonl');
      writeFileSync(ledgerPath, [
        JSON.stringify({ event: 'launch', job: 'J-M1', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T00:00:00+00:00' }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-M1', prUrl: 'https://github.com/ashlrai/phantom/pull/81', outcome: 'MERGED', mergedAt: '2026-11-01T01:00:00+00:00', ts: '2026-11-01T01:01:00+00:00' }),
      ].join('\n'));
      const mergePath = join(home, 'merge-events.jsonl');
      writeFileSync(mergePath, [
        JSON.stringify({ repo: 'ashlrai/phantom', pr: 81, type: 'conflict', at: '2026-11-01T00:20:00+00:00' }),
        JSON.stringify({ repo: 'ashlrai/phantom', pr: 81, type: 'check_observed', conclusion: 'failure', required: true, at: '2026-11-01T00:25:00+00:00' }),
        // A row outside the closed vocabulary never folds into evidence.
        JSON.stringify({ repo: 'ashlrai/phantom', pr: 81, type: 'noise', at: '2026-11-01T00:26:00+00:00' }),
      ].join('\n'));
      const res = await run(['--ledger', ledgerPath, '--merge-events', mergePath, '--json']);
      expect(res.code).toBe(0);
      const view = JSON.parse(res.out) as { cells: Array<{ resource?: string; dirty?: number; fixups?: number; merges?: number }> };
      expect(view.cells).toHaveLength(1);
      expect(view.cells[0]).toMatchObject({ resource: 'devin', merges: 1, dirty: 1, fixups: 1 });
    });

    it('marks recorded red-master culprits as breakage through each verdict\'s own PR claim', () => {
      const ledger = [
        // J-B1 merged pull/91 — a recorded culprit: breakage on a held merge.
        JSON.stringify({ event: 'launch', job: 'J-B1', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T00:00:00+00:00' }),
        JSON.stringify({ event: 'finish', job: 'J-B1', lane: 'devin', tokens_total: 500, wall_s: 200 }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-B1', prUrl: 'https://github.com/ashlrai/phantom/pull/91', outcome: 'MERGED', mergedAt: '2026-11-01T01:00:00+00:00', ts: '2026-11-01T01:01:00+00:00' }),
        // J-B2 merged pull/92 — no culprit record: a clean good merge.
        JSON.stringify({ event: 'launch', job: 'J-B2', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T02:00:00+00:00' }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-B2', prUrl: 'https://github.com/ashlrai/phantom/pull/92', outcome: 'MERGED', mergedAt: '2026-11-01T03:00:00+00:00', ts: '2026-11-01T03:01:00+00:00' }),
        // J-B3 and J-B4 both claim pull/93 — a contested claim never marks
        // either attempt, even though the PR is a recorded culprit.
        JSON.stringify({ event: 'launch', job: 'J-B3', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T04:00:00+00:00' }),
        JSON.stringify({ event: 'launch', job: 'J-B4', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T04:30:00+00:00' }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-B3', prUrl: 'https://github.com/ashlrai/phantom/pull/93', outcome: 'MERGED', mergedAt: '2026-11-01T05:00:00+00:00', ts: '2026-11-01T05:01:00+00:00' }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-B4', prUrl: 'https://github.com/ashlrai/phantom/pull/93', outcome: 'CLOSED', closedAt: '2026-11-01T05:30:00+00:00', ts: '2026-11-01T05:31:00+00:00' }),
        // J-B5 closed pull/94 unmerged — a culprit key on a CLOSED verdict
        // never counts a breakage: breakage is a property of a merge.
        JSON.stringify({ event: 'launch', job: 'J-B5', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T06:00:00+00:00' }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-B5', prUrl: 'https://github.com/ashlrai/phantom/pull/94', outcome: 'CLOSED', closedAt: '2026-11-01T06:30:00+00:00', ts: '2026-11-01T06:31:00+00:00' }),
        // J-B6 merged pull/95 under the pre-rename hub label — the same
        // repository, so its culprit key marks it too.
        JSON.stringify({ event: 'launch', job: 'J-B6', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T07:00:00+00:00' }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-B6', prUrl: 'https://github.com/ashlrai/ashlr-hub/pull/95', outcome: 'MERGED', mergedAt: '2026-11-01T08:00:00+00:00', ts: '2026-11-01T08:01:00+00:00' }),
      ].join('\n');
      const keys = new Set(['ashlrai/phantom#91', 'ashlrai/phantom#93', 'ashlrai/phantom#94', 'ashlrai/ashlr-hub#95']);
      const view = outcomeLearningView(learnFleetOutcomes(null, ledger, undefined, undefined, undefined, keys));
      expect(view.finished).toBe(6);
      expect(view.malformed).toBe(0);
      const cell = view.cells.find((c) => c.resource === 'devin' && c.jobType === 'work');
      // J-B1 and J-B6 broke main on held merges; J-B2 and the contested
      // J-B3 merge stay good; J-B4 and J-B5 closed unmerged.
      expect(cell).toMatchObject({ attempts: 6, merges: 4, goodMerges: 2, breakages: 2, censored: 0 });
      expect(cell?.breakageRate).toBeCloseTo(2 / 6);
      // Without the keys the same ledger reads every merge as clean.
      const plain = outcomeLearningView(learnFleetOutcomes(null, ledger));
      expect(plain.cells.find((c) => c.resource === 'devin' && c.jobType === 'work'))
        .toMatchObject({ attempts: 6, merges: 4, goodMerges: 4, breakages: 0 });
      // An empty key set is the same as no join at all.
      const empty = outcomeLearningView(learnFleetOutcomes(null, ledger, undefined, undefined, undefined, new Set()));
      expect(empty.cells.find((c) => c.resource === 'devin' && c.jobType === 'work'))
        .toMatchObject({ attempts: 6, merges: 4, goodMerges: 4, breakages: 0 });
    });

    it('surfaces recurring red-master breakage as a breakage improvement job', () => {
      const ledger = [
        // Three merges the red-master journal recorded as culprits beside
        // three clean merges: every attempt still reads merged, so only the
        // breakage evidence can name the recurring failure.
        ...[1, 2, 3].flatMap((n) => [
          JSON.stringify({ event: 'launch', job: `J-C${n}`, repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T00:00:00+00:00' }),
          JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: `J-C${n}`, prUrl: `https://github.com/ashlrai/phantom/pull/${n}`, outcome: 'MERGED', mergedAt: '2026-11-01T01:00:00+00:00', ts: '2026-11-01T01:01:00+00:00' }),
        ]),
        ...[1, 2, 3].flatMap((n) => [
          JSON.stringify({ event: 'launch', job: `J-D${n}`, repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T02:00:00+00:00' }),
          JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: `J-D${n}`, prUrl: `https://github.com/ashlrai/phantom/pull/${10 + n}`, outcome: 'MERGED', mergedAt: '2026-11-01T03:00:00+00:00', ts: '2026-11-01T03:01:00+00:00' }),
        ]),
      ].join('\n');
      const keys = new Set(['ashlrai/phantom#1', 'ashlrai/phantom#2', 'ashlrai/phantom#3']);
      const view = outcomeLearningView(learnFleetOutcomes(null, ledger, undefined, undefined, undefined, keys));
      const cell = view.cells.find((c) => c.resource === 'devin' && c.jobType === 'work');
      expect(cell).toMatchObject({ attempts: 6, merges: 6, goodMerges: 3, breakages: 3 });
      const job = view.improvementJobs.find((j) => j.pattern === 'breakage');
      expect(job).toMatchObject({
        pattern: 'breakage', resource: 'devin', model: 'swe-2-max', jobType: 'work', repo: 'phantom', attempts: 6,
      });
      expect(job?.rate).toBeCloseTo(0.5);
      expect(job?.title).toContain('breakage');
      expect(job?.task).toContain('broke main');
    });

    it('folds red-master culprit rows into the view through --red-master', async () => {
      home = mkdtempSync(join(tmpdir(), 'outcome-redmaster-'));
      const ledgerPath = join(home, 'jobs.jsonl');
      writeFileSync(ledgerPath, [
        JSON.stringify({ event: 'launch', job: 'J-RM1', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T00:00:00+00:00' }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-RM1', prUrl: 'https://github.com/ashlrai/phantom/pull/91', outcome: 'MERGED', mergedAt: '2026-11-01T01:00:00+00:00', ts: '2026-11-01T01:01:00+00:00' }),
      ].join('\n'));
      const redPath = join(home, 'red-master.jsonl');
      // One contract row through the writer's own shape: detected, culprit
      // attributed, fixed forward — the case the reverted join cannot see.
      writeFileSync(redPath, [
        JSON.stringify({
          detected_et: '2026-11-01 02:00:00 EST', culprit_sha: 'a'.repeat(40), culprit_pr: 91,
          fix_pr: 95, fixed_et: '2026-11-01 04:00:00 EST', minutes_to_fix: 120,
        }),
        // An unattributed incident contributes nothing.
        JSON.stringify({
          detected_et: '2026-11-01 05:00:00 EST', culprit_sha: null, culprit_pr: null,
          fix_pr: null, fixed_et: null, minutes_to_fix: null,
        }),
      ].join('\n') + '\n');
      const res = await run(['--ledger', ledgerPath, '--red-master', redPath, '--json']);
      expect(res.code).toBe(0);
      const view = JSON.parse(res.out) as { cells: Array<{ resource?: string; merges?: number; goodMerges?: number; breakages?: number; breakageRate?: number }> };
      expect(view.cells).toHaveLength(1);
      expect(view.cells[0]).toMatchObject({ resource: 'devin', merges: 1, goodMerges: 0, breakages: 1 });
      expect(view.cells[0]!.breakageRate).toBeCloseTo(1);
    });

    it('counts recorded cross-review rejects on closed-unmerged verdicts through each verdict\'s own PR claim', () => {
      const ledger = [
        // J-V1 closed pull/101 unmerged — the PR's newest recorded verdict
        // is a reject stamped before the close: the review-bounce failure.
        JSON.stringify({ event: 'launch', job: 'J-V1', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T00:00:00+00:00' }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-V1', prUrl: 'https://github.com/ashlrai/phantom/pull/101', outcome: 'CLOSED', closedAt: '2026-11-01T01:30:00+00:00', ts: '2026-11-01T01:31:00+00:00' }),
        // J-V2 closed pull/102 — the reject stamp lands after the close,
        // so it cannot have caused it: causality orders the join.
        JSON.stringify({ event: 'launch', job: 'J-V2', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T02:00:00+00:00' }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-V2', prUrl: 'https://github.com/ashlrai/phantom/pull/102', outcome: 'CLOSED', closedAt: '2026-11-01T02:30:00+00:00', ts: '2026-11-01T02:31:00+00:00' }),
        // J-V3 merged pull/103 — a reject before the merge is review
        // iteration that landed, never a failure: only CLOSED verdicts count.
        JSON.stringify({ event: 'launch', job: 'J-V3', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T03:00:00+00:00' }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-V3', prUrl: 'https://github.com/ashlrai/phantom/pull/103', outcome: 'MERGED', mergedAt: '2026-11-01T03:30:00+00:00', ts: '2026-11-01T03:31:00+00:00' }),
        // J-V4 and J-V5 both closed-verdict pull/104 — a contested claim
        // never joins the PR's reject evidence to either attempt.
        JSON.stringify({ event: 'launch', job: 'J-V4', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T04:00:00+00:00' }),
        JSON.stringify({ event: 'launch', job: 'J-V5', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T04:30:00+00:00' }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-V4', prUrl: 'https://github.com/ashlrai/phantom/pull/104', outcome: 'CLOSED', closedAt: '2026-11-01T05:00:00+00:00', ts: '2026-11-01T05:01:00+00:00' }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-V5', prUrl: 'https://github.com/ashlrai/phantom/pull/104', outcome: 'CLOSED', closedAt: '2026-11-01T05:10:00+00:00', ts: '2026-11-01T05:11:00+00:00' }),
        // J-V6 closed pull/105 — a reject then a newer approve: the newest
        // recorded verdict is approve, so no reject stamp exists.
        JSON.stringify({ event: 'launch', job: 'J-V6', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T06:00:00+00:00' }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-V6', prUrl: 'https://github.com/ashlrai/phantom/pull/105', outcome: 'CLOSED', closedAt: '2026-11-01T06:30:00+00:00', ts: '2026-11-01T06:31:00+00:00' }),
        // J-V7 closed pull/106 — no review row names the PR: unknown stays
        // unknown, the close counts but no cause is named.
        JSON.stringify({ event: 'launch', job: 'J-V7', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T07:00:00+00:00' }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-V7', prUrl: 'https://github.com/ashlrai/phantom/pull/106', outcome: 'CLOSED', closedAt: '2026-11-01T07:30:00+00:00', ts: '2026-11-01T07:31:00+00:00' }),
        // J-V8 closed pull/107 — an undated reject cannot order causality
        // against the verdict's own timestamp and never joins.
        JSON.stringify({ event: 'launch', job: 'J-V8', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T08:00:00+00:00' }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-V8', prUrl: 'https://github.com/ashlrai/phantom/pull/107', outcome: 'CLOSED', closedAt: '2026-11-01T08:30:00+00:00', ts: '2026-11-01T08:31:00+00:00' }),
      ].join('\n');
      const review = (pr: number, outcome: string, at: string) => JSON.stringify({
        schemaVersion: 1, kind: 'review', at,
        repo: 'ashlrai/phantom', pr,
        reviewedHeadSha: 'a'.repeat(40), diffSha256: 'b'.repeat(64),
        producerPool: 'mac-a', producerFamily: 'openai',
        reviewerPool: 'mac-b', reviewerFamily: 'claude',
        outcome, reasons: outcome === 'reject' ? ['findings'] : [], failure: null, skippedFor: [],
      });
      const xreview = [
        review(101, 'reject', '2026-11-01T01:00:00Z'),
        review(102, 'reject', '2026-11-01T03:00:00Z'),
        review(103, 'reject', '2026-11-01T03:15:00Z'),
        review(104, 'reject', '2026-11-01T04:45:00Z'),
        review(105, 'reject', '2026-11-01T05:50:00Z'),
        review(105, 'approve', '2026-11-01T06:00:00Z'),
        review(107, 'reject', 'not a time'),
      ].join('\n');
      const rejects = foldCrossReviewRejects(xreview);
      const view = outcomeLearningView(learnFleetOutcomes(null, ledger, undefined, undefined, undefined, undefined, undefined, rejects));
      expect(view.finished).toBe(8);
      expect(view.malformed).toBe(0);
      const cell = view.cells.find((c) => c.resource === 'devin' && c.jobType === 'work');
      // Only J-V1's close drew a reject stamped before it: one merge held,
      // seven closes, one named review-bounce cause.
      expect(cell).toMatchObject({ attempts: 8, merges: 1, goodMerges: 1, reviewRejects: 1, censored: 0 });
      expect(cell?.reviewRejectRate).toBeCloseTo(1 / 8);
      // Without the join the same ledger names no cause at all.
      const plain = outcomeLearningView(learnFleetOutcomes(null, ledger));
      expect(plain.cells.find((c) => c.resource === 'devin' && c.jobType === 'work'))
        .toMatchObject({ attempts: 8, merges: 1, reviewRejects: 0 });
      const empty = outcomeLearningView(learnFleetOutcomes(null, ledger, undefined, undefined, undefined, undefined, undefined, new Map()));
      expect(empty.cells.find((c) => c.resource === 'devin' && c.jobType === 'work'))
        .toMatchObject({ attempts: 8, merges: 1, reviewRejects: 0 });
    });

    it('surfaces recurring review-reject closes as a review-reject improvement job', () => {
      const ledger = [
        // Three closed-unmerged verdicts whose PRs each drew a recorded
        // cross-review reject, beside three closes whose PRs drew approve
        // verdicts: reviewRejects names the recurring cause the generic
        // closed state cannot.
        ...[1, 2, 3].flatMap((n) => [
          JSON.stringify({ event: 'launch', job: `J-E${n}`, repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: `2026-11-01T0${n}:00:00+00:00` }),
          JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: `J-E${n}`, prUrl: `https://github.com/ashlrai/phantom/pull/${200 + n}`, outcome: 'CLOSED', closedAt: `2026-11-01T0${n}:30:00+00:00`, ts: `2026-11-01T0${n}:31:00+00:00` }),
        ]),
        ...[1, 2, 3].flatMap((n) => [
          JSON.stringify({ event: 'launch', job: `J-F${n}`, repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: `2026-11-01T1${n}:00:00+00:00` }),
          JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: `J-F${n}`, prUrl: `https://github.com/ashlrai/phantom/pull/${210 + n}`, outcome: 'CLOSED', closedAt: `2026-11-01T1${n}:30:00+00:00`, ts: `2026-11-01T1${n}:31:00+00:00` }),
        ]),
      ].join('\n');
      const review = (pr: number, outcome: string, at: string) => JSON.stringify({
        schemaVersion: 1, kind: 'review', at,
        repo: 'ashlrai/phantom', pr,
        reviewedHeadSha: 'a'.repeat(40), diffSha256: 'b'.repeat(64),
        producerPool: 'mac-a', producerFamily: 'openai',
        reviewerPool: 'mac-b', reviewerFamily: 'claude',
        outcome, reasons: [], failure: null, skippedFor: [],
      });
      const xreview = [
        review(201, 'reject', '2026-11-01T01:10:00Z'),
        review(202, 'reject', '2026-11-01T02:10:00Z'),
        review(203, 'reject', '2026-11-01T03:10:00Z'),
        review(211, 'approve', '2026-11-01T11:10:00Z'),
        review(212, 'approve', '2026-11-01T12:10:00Z'),
        review(213, 'approve', '2026-11-01T13:10:00Z'),
      ].join('\n');
      const view = outcomeLearningView(learnFleetOutcomes(null, ledger, undefined, undefined, undefined, undefined, undefined, foldCrossReviewRejects(xreview)));
      const cell = view.cells.find((c) => c.resource === 'devin' && c.jobType === 'work');
      expect(cell).toMatchObject({ attempts: 6, merges: 0, goodMerges: 0, reviewRejects: 3 });
      expect(cell?.reviewRejectRate).toBeCloseTo(0.5);
      const job = view.improvementJobs.find((j) => j.pattern === 'review-reject');
      expect(job).toMatchObject({
        pattern: 'review-reject', resource: 'devin', model: 'swe-2-max', jobType: 'work', repo: 'phantom', attempts: 6,
      });
      expect(job?.rate).toBeCloseTo(0.5);
      expect(job?.title).toContain('review-rejected');
      expect(job?.task).toContain('cross-review');
    });

    it('tallies the recorded review reason codes on review-rejected closes and names them in the improvement job', () => {
      const ledger = [
        // Four closed-unmerged verdicts whose PRs each drew a recorded
        // cross-review reject: three cite usable reason codes, one
        // cites only an unrecognized label — the mark counts, the code
        // names nothing.
        ...[1, 2, 3, 4].flatMap((n) => [
          JSON.stringify({ event: 'launch', job: `J-R${n}`, repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: `2026-11-01T0${n}:00:00+00:00` }),
          JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: `J-R${n}`, prUrl: `https://github.com/ashlrai/phantom/pull/${300 + n}`, outcome: 'CLOSED', closedAt: `2026-11-01T0${n}:30:00+00:00`, ts: `2026-11-01T0${n}:31:00+00:00` }),
        ]),
      ].join('\n');
      const review = (pr: number, outcome: string, at: string, reasons: string[]) => JSON.stringify({
        schemaVersion: 1, kind: 'review', at,
        repo: 'ashlrai/phantom', pr,
        reviewedHeadSha: 'a'.repeat(40), diffSha256: 'b'.repeat(64),
        producerPool: 'mac-a', producerFamily: 'openai',
        reviewerPool: 'mac-b', reviewerFamily: 'claude',
        outcome, reasons, failure: null, skippedFor: [],
      });
      const xreview = [
        review(301, 'reject', '2026-11-01T01:10:00Z', ['incorrect-logic']),
        review(302, 'reject', '2026-11-01T02:10:00Z', ['incorrect-logic', 'missing-tests']),
        review(303, 'reject', '2026-11-01T03:10:00Z', ['missing-tests']),
        review(304, 'reject', '2026-11-01T04:10:00Z', ['not-a-recorded-code']),
      ].join('\n');
      const evidence = foldCrossReviewRejectEvidence(xreview);
      expect(evidence.get('ashlrai/phantom#301')).toMatchObject({ reasons: ['incorrect-logic'] });
      expect(evidence.get('ashlrai/phantom#304')?.reasons).toBeNull();
      const rejects = new Map([...evidence].map(([key, entry]) => [key, entry.at]));
      const reasons = new Map([...evidence].map(([key, entry]) => [key, entry.reasons]));
      const view = outcomeLearningView(learnFleetOutcomes(
        null, ledger, undefined, undefined, undefined, undefined, undefined, rejects, undefined, reasons,
      ));
      const cell = view.cells.find((c) => c.resource === 'devin' && c.jobType === 'work');
      expect(cell).toMatchObject({ attempts: 4, merges: 0, goodMerges: 0, reviewRejects: 4 });
      // Each reject contributes its own recorded codes once: incorrect-logic
      // on two verdicts, missing-tests on two — the unrecognized label on
      // pull/304 tallies nothing.
      expect(cell?.reviewRejectReasons).toEqual([
        { reason: 'incorrect-logic', count: 2 },
        { reason: 'missing-tests', count: 2 },
      ]);
      const job = view.improvementJobs.find((j) => j.pattern === 'review-reject');
      expect(job?.task).toContain('recorded review reasons');
      expect(job?.task).toContain('incorrect-logic (2)');
      expect(job?.task).toContain('missing-tests (2)');
      // The stamps alone still mark the attempts but name no recurring code.
      const stampsOnly = outcomeLearningView(learnFleetOutcomes(
        null, ledger, undefined, undefined, undefined, undefined, undefined, rejects,
      ));
      const stampsCell = stampsOnly.cells.find((c) => c.resource === 'devin' && c.jobType === 'work');
      expect(stampsCell).toMatchObject({ reviewRejects: 4 });
      expect(stampsCell?.reviewRejectReasons).toBeNull();
      const stampsOnlyJob = stampsOnly.improvementJobs.find((j) => j.pattern === 'review-reject');
      expect(stampsOnlyJob?.task).not.toContain('recorded review reasons');
      // The reasons map alone never marks an attempt — causality still
      // needs the stamp join.
      const reasonsOnly = outcomeLearningView(learnFleetOutcomes(
        null, ledger, undefined, undefined, undefined, undefined, undefined, undefined, undefined, reasons,
      ));
      const reasonsCell = reasonsOnly.cells.find((c) => c.resource === 'devin' && c.jobType === 'work');
      expect(reasonsCell).toMatchObject({ reviewRejects: 0 });
      expect(reasonsCell?.reviewRejectReasons).toBeNull();
    });

    it('folds cross-review reject rows into the view through --cross-review', async () => {
      home = mkdtempSync(join(tmpdir(), 'outcome-xreview-'));
      const ledgerPath = join(home, 'jobs.jsonl');
      writeFileSync(ledgerPath, [
        JSON.stringify({ event: 'launch', job: 'J-X1', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T00:00:00+00:00' }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-X1', prUrl: 'https://github.com/ashlrai/phantom/pull/301', outcome: 'CLOSED', closedAt: '2026-11-01T01:30:00+00:00', ts: '2026-11-01T01:31:00+00:00' }),
        // A decision row is merge-action evidence, never a review verdict.
        JSON.stringify({ schemaVersion: 1, kind: 'decision', at: '2026-11-01T01:00:00Z', repo: 'ashlrai/phantom', pr: 302, action: 'reject' }),
      ].join('\n'));
      const xreviewPath = join(home, 'cross-review.jsonl');
      writeFileSync(xreviewPath, [
        JSON.stringify({
          schemaVersion: 1, kind: 'review', at: '2026-11-01T01:00:00Z',
          repo: 'ashlrai/phantom', pr: 301,
          reviewedHeadSha: 'a'.repeat(40), diffSha256: 'b'.repeat(64),
          producerPool: 'mac-a', producerFamily: 'openai',
          reviewerPool: 'mac-b', reviewerFamily: 'claude',
          outcome: 'reject', reasons: ['findings'], failure: null, skippedFor: [],
        }),
      ].join('\n') + '\n');
      const res = await run(['--ledger', ledgerPath, '--cross-review', xreviewPath, '--json']);
      expect(res.code).toBe(0);
      const view = JSON.parse(res.out) as { cells: Array<{ resource?: string; reviewRejects?: number; reviewRejectRate?: number }> };
      expect(view.cells).toHaveLength(1);
      expect(view.cells[0]).toMatchObject({ resource: 'devin', reviewRejects: 1 });
      expect(view.cells[0]!.reviewRejectRate).toBeCloseTo(1);
    });

    it('joins resolved merge-queue CI verdicts through each verdict\'s own PR claim', () => {
      const ledger = [
        // J-C1 merged pull/401 — a recorded first-pass success.
        JSON.stringify({ event: 'launch', job: 'J-C1', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T00:00:00+00:00' }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-C1', prUrl: 'https://github.com/ashlrai/phantom/pull/401', outcome: 'MERGED', mergedAt: '2026-11-01T01:00:00+00:00', ts: '2026-11-01T01:01:00+00:00' }),
        // J-C2 merged pull/402 — a recorded check failure: CI was red.
        JSON.stringify({ event: 'launch', job: 'J-C2', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T02:00:00+00:00' }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-C2', prUrl: 'https://github.com/ashlrai/phantom/pull/402', outcome: 'MERGED', mergedAt: '2026-11-01T03:00:00+00:00', ts: '2026-11-01T03:01:00+00:00' }),
        // J-C3 closed pull/403 unmerged — CI evidence is state-independent:
        // the closed attempt's pull request still went through checks.
        JSON.stringify({ event: 'launch', job: 'J-C3', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T04:00:00+00:00' }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-C3', prUrl: 'https://github.com/ashlrai/phantom/pull/403', outcome: 'CLOSED', closedAt: '2026-11-01T04:30:00+00:00', ts: '2026-11-01T04:31:00+00:00' }),
        // J-C4 and J-C5 both claim pull/404 — a contested claim never
        // joins the PR's failed verdict to either attempt.
        JSON.stringify({ event: 'launch', job: 'J-C4', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T05:00:00+00:00' }),
        JSON.stringify({ event: 'launch', job: 'J-C5', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T05:30:00+00:00' }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-C4', prUrl: 'https://github.com/ashlrai/phantom/pull/404', outcome: 'MERGED', mergedAt: '2026-11-01T06:00:00+00:00', ts: '2026-11-01T06:01:00+00:00' }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-C5', prUrl: 'https://github.com/ashlrai/phantom/pull/404', outcome: 'CLOSED', closedAt: '2026-11-01T06:30:00+00:00', ts: '2026-11-01T06:31:00+00:00' }),
        // J-C6 merged pull/406 — merge-events coverage exists for other
        // PRs but this one is unproven: no entry, never a guessed verdict.
        JSON.stringify({ event: 'launch', job: 'J-C6', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T07:00:00+00:00' }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-C6', prUrl: 'https://github.com/ashlrai/phantom/pull/406', outcome: 'MERGED', mergedAt: '2026-11-01T08:00:00+00:00', ts: '2026-11-01T08:01:00+00:00' }),
      ].join('\n');
      const ci = new Map<string, boolean>([
        ['ashlrai/phantom#401', true],
        ['ashlrai/phantom#402', false],
        ['ashlrai/phantom#403', false],
        ['ashlrai/phantom#404', false],
        ['ashlrai/phantom#405', true],
      ]);
      const view = outcomeLearningView(learnFleetOutcomes(null, ledger, undefined, undefined, undefined, undefined, undefined, undefined, ci));
      expect(view.finished).toBe(6);
      expect(view.malformed).toBe(0);
      const cell = view.cells.find((c) => c.resource === 'devin' && c.jobType === 'work');
      // Three resolved verdicts joined — one pass, two failures — and the
      // contested pull/404 claim plus the uncovered pull/406 join nothing.
      expect(cell).toMatchObject({ attempts: 6, merges: 4, ciFirstPassKnown: 3, ciFirstPasses: 1, censored: 0 });
      expect(cell?.ciFirstPassRate).toBeCloseTo(1 / 3);
      // Without the join the same ledger records no CI evidence at all.
      const plain = outcomeLearningView(learnFleetOutcomes(null, ledger));
      expect(plain.cells.find((c) => c.resource === 'devin' && c.jobType === 'work'))
        .toMatchObject({ attempts: 6, ciFirstPassKnown: 0, ciFirstPasses: 0 });
      expect(plain.cells[0]?.ciFirstPassRate).toBeNull();
      const empty = outcomeLearningView(learnFleetOutcomes(null, ledger, undefined, undefined, undefined, undefined, undefined, undefined, new Map()));
      expect(empty.cells.find((c) => c.resource === 'devin' && c.jobType === 'work'))
        .toMatchObject({ attempts: 6, ciFirstPassKnown: 0, ciFirstPassRate: null });
    });

    it('surfaces recurring first-pass CI failures as a ci-failure improvement job', () => {
      const ledger = [
        // Three merged pull requests whose recorded checks went red, beside
        // one clean first pass: ciFirstPass names the recurring cause the
        // merge-rate posterior cannot see — every attempt still merged.
        ...[1, 2, 3].flatMap((n) => [
          JSON.stringify({ event: 'launch', job: `J-G${n}`, repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: `2026-11-01T0${n}:00:00+00:00` }),
          JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: `J-G${n}`, prUrl: `https://github.com/ashlrai/phantom/pull/${301 + n}`, outcome: 'MERGED', mergedAt: `2026-11-01T0${n}:30:00+00:00`, ts: `2026-11-01T0${n}:31:00+00:00` }),
        ]),
        JSON.stringify({ event: 'launch', job: 'J-G4', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T04:00:00+00:00' }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-G4', prUrl: 'https://github.com/ashlrai/phantom/pull/305', outcome: 'MERGED', mergedAt: '2026-11-01T04:30:00+00:00', ts: '2026-11-01T04:31:00+00:00' }),
      ].join('\n');
      const ci = new Map<string, boolean>([
        ['ashlrai/phantom#302', false],
        ['ashlrai/phantom#303', false],
        ['ashlrai/phantom#304', false],
        ['ashlrai/phantom#305', true],
      ]);
      const view = outcomeLearningView(learnFleetOutcomes(null, ledger, undefined, undefined, undefined, undefined, undefined, undefined, ci));
      const cell = view.cells.find((c) => c.resource === 'devin' && c.jobType === 'work');
      expect(cell).toMatchObject({ attempts: 4, merges: 4, goodMerges: 4, ciFirstPassKnown: 4, ciFirstPasses: 1 });
      expect(cell?.ciFirstPassRate).toBeCloseTo(0.25);
      const job = view.improvementJobs.find((j) => j.pattern === 'ci-failure');
      expect(job).toMatchObject({
        pattern: 'ci-failure', resource: 'devin', model: 'swe-2-max', jobType: 'work', repo: 'phantom', attempts: 4,
      });
      expect(job?.rate).toBeCloseTo(0.75);
      expect(job?.title).toContain('first-pass CI');
      expect(job?.task).toContain('merge-queue checks');
      // The merges still count: CI evidence feeds improvement jobs, never
      // the merge-rate posterior routing samples.
      expect(cell?.mergeRate).toBe(1);
      expect(cell?.goodMergeRate).toBe(1);
    });

    it('folds merge-queue CI verdicts into the view through --merge-events', async () => {
      home = mkdtempSync(join(tmpdir(), 'outcome-cifirst-'));
      const ledgerPath = join(home, 'jobs.jsonl');
      writeFileSync(ledgerPath, [
        JSON.stringify({ event: 'launch', job: 'J-I1', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T00:00:00+00:00' }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-I1', prUrl: 'https://github.com/ashlrai/phantom/pull/501', outcome: 'MERGED', mergedAt: '2026-11-01T01:00:00+00:00', ts: '2026-11-01T01:01:00+00:00' }),
        JSON.stringify({ event: 'launch', job: 'J-I2', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T02:00:00+00:00' }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-I2', prUrl: 'https://github.com/ashlrai/phantom/pull/502', outcome: 'MERGED', mergedAt: '2026-11-01T03:00:00+00:00', ts: '2026-11-01T03:01:00+00:00' }),
      ].join('\n'));
      const mergePath = join(home, 'merge-events.jsonl');
      writeFileSync(mergePath, [
        // pull/501 recorded a check failure: CI was red at least once.
        JSON.stringify({ repo: 'ashlrai/phantom', pr: 501, type: 'check_observed', conclusion: 'failure', required: false, at: '2026-11-01T00:20:00+00:00' }),
        JSON.stringify({ repo: 'ashlrai/phantom', pr: 501, type: 'checks_passed', at: '2026-11-01T00:40:00+00:00' }),
        // pull/502's clean checks_passed boundary with no failures, retries
        // or recuts is the recorded first-pass success.
        JSON.stringify({ repo: 'ashlrai/phantom', pr: 502, type: 'checks_passed', at: '2026-11-01T02:20:00+00:00' }),
      ].join('\n') + '\n');
      const res = await run(['--ledger', ledgerPath, '--merge-events', mergePath, '--json']);
      expect(res.code).toBe(0);
      const view = JSON.parse(res.out) as { cells: Array<{ resource?: string; ciFirstPassKnown?: number; ciFirstPasses?: number; ciFirstPassRate?: number | null }> };
      expect(view.cells).toHaveLength(1);
      expect(view.cells[0]).toMatchObject({ resource: 'devin', ciFirstPassKnown: 2, ciFirstPasses: 1 });
      expect(view.cells[0]!.ciFirstPassRate).toBeCloseTo(0.5);
    });

    it('counts recorded provider-wall deaths as named cell evidence', () => {
      const launch = (job: string, ts: string) =>
        JSON.stringify({ event: 'launch', job, repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts });
      const finish = (job: string, tokens: number, empty = false) =>
        JSON.stringify({ event: 'finish', job, lane: 'devin', tokens_total: tokens, wall_s: 200, ...(empty ? { empty: true } : {}) });
      const advisory = (job: string, trigger: string, ts: string, schema = 'session-failover.v1') =>
        JSON.stringify({ schema, event: 'session_handoff_advisory', advisory: true, job, lane: 'devin', trigger, ts });
      const hold = (job: string, pattern: string, ts: string) =>
        JSON.stringify({ event: 'autobackoff_hold', lane: 'devin', job, pattern, until: '2026-11-02T00:00:00+00:00', src: 'cli_line', ts });
      const verdict = (job: string, pr: number, outcome: 'MERGED' | 'CLOSED', ts: string) =>
        JSON.stringify({
          event: 'publish', source: 'metrics-outcomes-reconciler', jobId: job,
          prUrl: `https://github.com/ashlrai/phantom/pull/${pr}`, outcome,
          ...(outcome === 'MERGED' ? { mergedAt: ts } : { closedAt: ts }), ts,
        });
      const ledger = [
        // J-W1's empty finish closes the attempt; the advisory the scanner
        // writes after the run ends still lands inside the attempt's era —
        // post-hoc receipts are the normal case, not the exception.
        launch('J-W1', '2026-11-01T00:00:00+00:00'),
        finish('J-W1', 300, true),
        advisory('J-W1', 'rate-limit', '2026-11-01T00:30:00+00:00'),
        // J-W2 and J-W3 close on reconciler CLOSED verdicts; J-W3's receipt
        // lands after the verdict stamp — still the same attempt era.
        launch('J-W2', '2026-11-01T01:00:00+00:00'),
        finish('J-W2', 400),
        hold('J-W2', 'codex_usage_limit', '2026-11-01T01:30:00+00:00'),
        verdict('J-W2', 201, 'CLOSED', '2026-11-01T02:00:00+00:00'),
        launch('J-W3', '2026-11-01T02:00:00+00:00'),
        finish('J-W3', 500),
        verdict('J-W3', 202, 'CLOSED', '2026-11-01T03:00:00+00:00'),
        advisory('J-W3', 'rate-limit', '2026-11-01T03:30:00+00:00'),
        // J-W4 merged: the wall receipt in its era is episode evidence —
        // a retried-into-merge job's wall never counts, matching the
        // learn propose re-theme's merged-job rule.
        launch('J-W4', '2026-11-01T04:00:00+00:00'),
        finish('J-W4', 600),
        advisory('J-W4', 'rate-limit', '2026-11-01T04:30:00+00:00'),
        verdict('J-W4', 203, 'MERGED', '2026-11-01T05:00:00+00:00'),
        // J-W5's receipt predates its launch: it belongs to an era this
        // fold never counted, so the close stays a plain failure.
        advisory('J-W5', 'rate-limit', '2026-11-01T05:30:00+00:00'),
        launch('J-W5', '2026-11-01T06:00:00+00:00'),
        finish('J-W5', 700, true),
        // J-W6 walls twice: the hold between the empty close and the
        // relaunch belongs to attempt one; the second hold belongs to
        // the relaunched attempt — each dead attempt counts once.
        launch('J-W6', '2026-11-01T07:00:00+00:00'),
        finish('J-W6', 800, true),
        hold('J-W6', 'grok_build_rate_limit', '2026-11-01T07:30:00+00:00'),
        launch('J-W6', '2026-11-01T08:00:00+00:00'),
        finish('J-W6', 900, true),
        hold('J-W6', 'devin_auth_failure', '2026-11-01T08:30:00+00:00'),
        // J-W11's first attempt closed before any wall was recorded; the
        // hold lands inside the relaunched attempt's era, so only the
        // second attempt counts — era isolation keeps the first close a
        // plain failure.
        launch('J-W11', '2026-11-01T09:00:00+00:00'),
        finish('J-W11', 300, true),
        launch('J-W11', '2026-11-01T10:00:00+00:00'),
        finish('J-W11', 400),
        hold('J-W11', 'claude_usage_limit', '2026-11-01T10:30:00+00:00'),
        verdict('J-W11', 211, 'CLOSED', '2026-11-01T11:00:00+00:00'),
        // The excluded receipt kinds: quota-exhausted is a dispatch-market
        // verdict, not a run failure; a foreign schema, an unbounded
        // pattern and a pool throttle row never join either.
        launch('J-W7', '2026-11-01T12:00:00+00:00'),
        finish('J-W7', 300, true),
        advisory('J-W7', 'quota-exhausted', '2026-11-01T12:30:00+00:00'),
        launch('J-W8', '2026-11-01T13:00:00+00:00'),
        finish('J-W8', 300, true),
        advisory('J-W8', 'rate-limit', '2026-11-01T13:30:00+00:00', 'other.v9'),
        launch('J-W9', '2026-11-01T14:00:00+00:00'),
        finish('J-W9', 300, true),
        hold('J-W9', 'NOT A PATTERN!!', '2026-11-01T14:30:00+00:00'),
        launch('J-W10', '2026-11-01T15:00:00+00:00'),
        finish('J-W10', 300, true),
        JSON.stringify({ event: 'pool', job: 'J-W10', lane: 'devin', pattern: 'codex_usage_limit', ts: '2026-11-01T15:30:00+00:00' }),
        // Receipts that name no counted attempt: an orphaned job and a
        // batch session id — neither can attribute to an attempt era.
        hold('J-ORPHAN', 'codex_usage_limit', '2026-11-01T16:00:00+00:00'),
        advisory('RQ-BATCH-PHANTOM-A1B2C3D4E5F6', 'rate-limit', '2026-11-01T16:30:00+00:00'),
      ].join('\n');
      const view = outcomeLearningView(learnFleetOutcomes(null, ledger));
      expect(view.finished).toBe(13);
      expect(view.malformed).toBe(0);
      const cell = view.cells.find((c) => c.resource === 'devin' && c.jobType === 'work');
      // W1, W2, W3, both of W6's attempts and W11's relaunched attempt
      // died on recorded walls; W4's merge, W5's pre-launch receipt,
      // W11's first close and the excluded receipt kinds do not count.
      expect(cell).toMatchObject({ attempts: 13, merges: 1, goodMerges: 1, wallDeaths: 6 });
      expect(cell?.wallDeathRate).toBeCloseTo(6 / 13);
      expect(cell?.wallCauses).toEqual([
        { cause: 'rate-limit', count: 2 },
        { cause: 'claude_usage_limit', count: 1 },
        { cause: 'codex_usage_limit', count: 1 },
        { cause: 'devin_auth_failure', count: 1 },
        { cause: 'grok_build_rate_limit', count: 1 },
      ]);
      const patterns = view.improvementJobs
        .filter((job) => job.resource === 'devin' && job.repo === 'phantom' && job.jobType === 'work')
        .map((job) => job.pattern);
      expect(patterns).toContain('provider-wall');
      const wallJob = view.improvementJobs.find((job) => job.pattern === 'provider-wall');
      expect(wallJob).toMatchObject({ attempts: 13, resource: 'devin', repo: 'phantom', jobType: 'work' });
      expect(wallJob?.rate).toBeCloseTo(6 / 13);
      expect(wallJob?.task).toContain('6 of 13');
      expect(wallJob?.task).toContain('rate-limit (2)');
      expect(formatOutcomeLearning(view)).toContain('6 provider-walled');
    });

    it('skips node-pool producer rows instead of counting them malformed or minting attempts', () => {
      const ledger = [
        // fleet.session-pool.v1 lifecycle rows: `job` is the per-attempt id
        // (`<sessionId>:<n>`) and `jobId` the logical ready:* queue id —
        // neither is a dispatchd assign, so none of these rows may count
        // malformed or open an attempt. A `launch` row carries the
        // dispatchd event name but none of the assign fields.
        JSON.stringify({ schema: 'fleet.session-pool.v1', ts: '2026-11-01T00:00:00+00:00', sessionId: 'sess-a', event: 'session_start', context: 0 }),
        JSON.stringify({ schema: 'fleet.session-pool.v1', ts: '2026-11-01T00:00:01+00:00', sessionId: 'sess-a', event: 'launch', context: 0, job: 'sess-a:1', jobId: 'ready:RQ-NODE-1:1' }),
        JSON.stringify({ schema: 'fleet.session-pool.v1', ts: '2026-11-01T00:05:00+00:00', sessionId: 'sess-a', event: 'finish', context: 0, job: 'sess-a:1', jobId: 'ready:RQ-NODE-1:1', outcome: 'completed' }),
        JSON.stringify({ schema: 'fleet.session-pool.v1', ts: '2026-11-01T00:05:01+00:00', sessionId: 'sess-a', event: 'session_rotate', context: 1, job: 'sess-a:1', jobId: 'ready:RQ-NODE-1:1' }),
        JSON.stringify({ schema: 'fleet.session-pool.v1', ts: '2026-11-01T00:05:02+00:00', sessionId: 'sess-a', event: 'launch', context: 1, job: 'sess-a:2', jobId: 'ready:RQ-NODE-2:1' }),
        JSON.stringify({ schema: 'fleet.session-pool.v1', ts: '2026-11-01T00:09:00+00:00', sessionId: 'sess-a', event: 'finish', context: 1, job: 'sess-a:2', jobId: 'ready:RQ-NODE-2:1', outcome: 'lease-expiry' }),
        JSON.stringify({ schema: 'fleet.session-pool.v1', ts: '2026-11-01T00:09:01+00:00', sessionId: 'sess-a', event: 'session_stop', context: 1 }),
        // phm-node-runner.v1 finish receipts: the runner's closed verdict
        // vocabulary, `job` the per-claim id (`<jobId>:<token>`). Execution
        // evidence the cell fold cannot use — no repo/lane/model/tier — and
        // must neither count malformed nor key usage on the claim id.
        JSON.stringify({ schema: 'phm-node-runner.v1', ts: '2026-11-01T00:10:00+00:00', event: 'finish', job: 'ready:RQ-NODE-1:1:4', jobId: 'ready:RQ-NODE-1:1', node: 'muse', pack: 'shell-check', token: 4, leaderToken: 3, outcome: 'succeeded', outputBytes: 4242 }),
        JSON.stringify({ schema: 'phm-node-runner.v1', ts: '2026-11-01T00:11:00+00:00', event: 'finish', job: 'ready:RQ-NODE-2:1:7', jobId: 'ready:RQ-NODE-2:1', node: 'mini', pack: 'omlx-chat', token: 7, leaderToken: 3, outcome: 'failed' }),
        JSON.stringify({ schema: 'phm-node-runner.v1', ts: '2026-11-01T00:12:00+00:00', event: 'finish', job: 'ready:RQ-NODE-3:1:2', jobId: 'ready:RQ-NODE-3:1', node: 'studio', pack: 'codex-file', token: 2, leaderToken: 5, outcome: 'fenced' }),
        // A real dispatchd attempt still folds beside them.
        JSON.stringify({ event: 'launch', job: 'J-N', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T01:00:00+00:00' }),
        JSON.stringify({ event: 'finish', job: 'J-N', lane: 'devin', tokens_total: 700, wall_s: 300 }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-N', prUrl: 'https://github.com/ashlrai/phantom/pull/31', outcome: 'MERGED', mergedAt: '2026-11-01T02:00:00+00:00', ts: '2026-11-01T02:01:00+00:00' }),
      ].join('\n');
      const view = outcomeLearningView(learnFleetOutcomes(null, ledger));
      expect(view.finished).toBe(1);
      expect(view.malformed).toBe(0);
      expect(view.cells).toHaveLength(1);
      expect(view.cells[0]).toMatchObject({ resource: 'devin', jobType: 'work', attempts: 1, merges: 1, goodMerges: 1 });
    });

    it('serves the ledger view through --ledger and the default runs path', async () => {
      home = mkdtempSync(join(tmpdir(), 'outcome-ledger-'));
      const ledgerPath = join(home, 'jobs.jsonl');
      writeFileSync(ledgerPath, LEDGER);
      const flagged = await run(['--ledger', ledgerPath, '--json']);
      expect(flagged.code).toBe(0);
      expect(JSON.parse(flagged.out)).toMatchObject({ schema: 'routing.outcome-learning.v1', finished: 3 });
      // Default path: <runs>/metrics/jobs.jsonl, runs dir pinned for determinism.
      const runsDir = join(home, 'runs');
      const priorRunsDir = process.env['ASHLR_RUNS_DIR'];
      process.env['ASHLR_RUNS_DIR'] = runsDir;
      try {
        mkdirSync(join(runsDir, 'metrics'), { recursive: true });
        writeFileSync(join(runsDir, 'metrics', 'jobs.jsonl'), LEDGER);
        const def = await run(['--json']);
        expect(def.code).toBe(0);
        expect(JSON.parse(def.out)).toMatchObject({ finished: 3 });
      } finally {
        if (priorRunsDir === undefined) delete process.env['ASHLR_RUNS_DIR'];
        else process.env['ASHLR_RUNS_DIR'] = priorRunsDir;
      }
    });

    it('reads standing revert keys from the improve ledger through the CLI', async () => {
      home = mkdtempSync(join(tmpdir(), 'outcome-revert-'));
      const ledgerPath = join(home, 'jobs.jsonl');
      writeFileSync(ledgerPath, [
        JSON.stringify({ event: 'launch', job: 'J-W1', repo: 'phantom', lane: 'devin', tier: 'work', model: 'swe-2-max', ts: '2026-11-01T00:00:00+00:00' }),
        JSON.stringify({ event: 'publish', source: 'metrics-outcomes-reconciler', jobId: 'J-W1', prUrl: 'https://github.com/ashlrai/phantom/pull/51', outcome: 'MERGED', mergedAt: '2026-11-01T01:00:00+00:00', ts: '2026-11-01T01:01:00+00:00' }),
      ].join('\n'));
      const ashlr = process.env['ASHLR_HOME'];
      expect(ashlr).toBeTruthy();
      mkdirSync(join(ashlr!, 'improve'), { recursive: true });
      const revertLedger = join(ashlr!, 'improve', 'revert-outcomes.jsonl');
      writeFileSync(revertLedger, `${JSON.stringify({
        v: 1, at: '2026-11-02T00:00:00.000Z',
        record: {
          repository: 'ashlrai/phantom', number: 51, pr: 'ashlrai/phantom#51',
          mergeSha: 'a'.repeat(40), mergedAt: '2026-11-01T01:00:00+00:00',
          revertedBy: 'b'.repeat(40), revertedAt: '2026-11-01T05:00:00+00:00',
          revertLatencyMs: 14_400_000, relandedBy: null,
        },
      })}\n`);
      try {
        const res = await run(['--ledger', ledgerPath, '--json']);
        expect(res.code).toBe(0);
        const view = JSON.parse(res.out) as { cells: Array<{ attempts?: number; merges?: number; reverted?: number }> };
        expect(view.cells).toHaveLength(1);
        expect(view.cells[0]).toMatchObject({ attempts: 1, merges: 0, reverted: 1 });
      } finally {
        rmSync(revertLedger, { force: true });
      }
    });
  });
});
