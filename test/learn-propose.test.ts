import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { automationTemplate, parseRrule } from '../src/core/automations/index.js';
import { cmdLearnPropose } from '../src/cli/learn-propose.js';
import type { HarnessConfigV1 } from '../src/core/learn/harness-types.js';
import {
  clusterFailures, foldOutcomes, failureTheme, hypothesisFor, laneEngine, MAX_HYPOTHESES, proposeHarnessChanges, validateProposals,
} from '../src/core/learn/propose.js';

// Tier-1 registry modules are not imported here (that would make this suite an owner-lane test); the state file is read directly.
const BASELINE_HARNESS_CONFIG: HarnessConfigV1 = {
  v: 1, prompts: {}, effort: {}, sampling: {},
  routing: { lambdaCost: 1, lambdaPressure: 1, lambdaLatency: 0.25, bonThreshold: 'high' }, skills: [],
};
const harnessDir = (): string => join(homedir(), '.ashlr', 'learn', 'harness');
const loadHarnessState = (): { experiments: { id: string; status: string }[]; activeId: string | null } =>
  JSON.parse(readFileSync(join(harnessDir(), 'state.json'), 'utf8'));

const NOW = new Date('2026-11-27T12:00:00Z');
const DAY = 86_400_000;
const at = (daysAgo: number): string => new Date(NOW.getTime() - daysAgo * DAY).toISOString();

function rows(spec: { n: number; lane: string; tier: string; state: string; reason?: string; daysAgo?: number; prefix: string }): string[] {
  return Array.from({ length: spec.n }, (_, i) => JSON.stringify({
    job: `${spec.prefix}-${i}`, lane: spec.lane, tier: spec.tier, outcome: spec.state, reason: spec.reason, ts: at(spec.daysAgo ?? 1),
  }));
}

/** Merge/revert pairs: only a merge no revert evidence postdates stays merged. */
const REVERT_LEDGER = [
  // A revert verdict row after the merge: the merge did not hold.
  JSON.stringify({ job: 'rv', lane: 'claude', outcome: 'MERGED', ts: at(3) }),
  JSON.stringify({ job: 'rv', lane: 'claude', event: 'reverted', reason: 'post-merge ci red', ts: at(1) }),
  // A reverted_at stamp on the merge row itself, after the merge stamp.
  JSON.stringify({ job: 'rs', lane: 'codex', outcome: 'MERGED', ts: at(2), reverted_at: at(1) }),
  // A reverted:true marker on a later non-terminal row.
  JSON.stringify({ job: 'rt', lane: 'grok', outcome: 'MERGED', ts: at(4) }),
  JSON.stringify({ job: 'rt', lane: 'grok', phase: 'publish', ts: at(2), reverted: true }),
  // Reverts stamped BEFORE the merge are re-lands: the merge still holds.
  JSON.stringify({ job: 'rl', lane: 'devin', outcome: 'REVERTED', reason: 'bad merge', ts: at(5) }),
  JSON.stringify({ job: 'rl', lane: 'devin', outcome: 'MERGED', ts: at(2) }),
  JSON.stringify({ job: 'rs2', lane: 'local', outcome: 'MERGED', ts: at(3), reverted_at: at(6) }),
  // An explicit reverted:false is not evidence.
  JSON.stringify({ job: 'ok', lane: 'local', outcome: 'MERGED', ts: at(1), reverted: false }),
  // A bare revert marker with no verdict row invents no job fact.
  JSON.stringify({ job: 'ghost', lane: 'claude', phase: 'publish', ts: at(1), reverted: true }),
].join('\n');

/** Four failure clusters plus merges and rows that must be ignored. */
const LEDGER = [
  ...rows({ n: 5, lane: 'claude', tier: 'work', state: 'FAILED', reason: 'timed out after 40m', prefix: 'a' }),
  ...rows({ n: 4, lane: 'codex', tier: 'work', state: 'EMPTY', prefix: 'b' }),
  ...rows({ n: 3, lane: 'grok', tier: 'fix', state: 'FAILED', reason: '429 rate limit', prefix: 'c' }),
  ...rows({ n: 3, lane: 'devin', tier: 'fix', state: 'CLOSED', reason: 'ci checks failed', prefix: 'd' }),
  ...rows({ n: 2, lane: 'local', tier: 'work', state: 'FAILED', reason: 'malformed json', prefix: 'e' }),
  ...rows({ n: 6, lane: 'claude', tier: 'work', state: 'MERGED', prefix: 'm' }),
  ...rows({ n: 9, lane: 'claude', tier: 'work', state: 'FAILED', reason: 'timed out', daysAgo: 9, prefix: 'old' }),
  'not json',
  JSON.stringify({ lane: 'claude', outcome: 'FAILED', ts: at(1) }),
].join('\n');

describe('learn propose: ledger fold and clustering', () => {
  it('maps lanes to engines and reasons to themes', () => {
    expect(laneEngine('claude')).toBe('claude-cli');
    expect(laneEngine('codex-local')).toBe('local');
    expect(laneEngine('mystery')).toBeNull();
    expect(failureTheme('Timed out after 40m')).toBe('timeout');
    expect(failureTheme('HTTP 429')).toBe('capacity');
    expect(failureTheme('???')).toBe('other');
  });

  it('keeps one fact per job inside the 7-day window and ignores torn or id-less rows', () => {
    const jobs = foldOutcomes([LEDGER], NOW.getTime(), 7 * DAY);
    expect(jobs.size).toBe(5 + 4 + 3 + 3 + 2 + 6);
    expect([...jobs.keys()].some((k) => k.startsWith('old'))).toBe(false);
  });

  it('lets a merge win over an older failure for the same job', () => {
    const text = [
      JSON.stringify({ job: 'j', lane: 'claude', outcome: 'FAILED', ts: at(2) }),
      JSON.stringify({ job: 'j', lane: 'claude', outcome: 'MERGED', ts: at(1) }),
    ].join('\n');
    const jobs = foldOutcomes([text], NOW.getTime(), 7 * DAY);
    expect(jobs.get('j')?.merged).toBe(true);
    expect([...clusterFailures(jobs, null)]).toHaveLength(0);
  });

  it('reads a merge postdated by revert evidence as failed and a pre-merge revert as a re-land', () => {
    const jobs = foldOutcomes([REVERT_LEDGER], NOW.getTime(), 7 * DAY);
    // Post-merge revert evidence flips the merge to failed, theme from the revert row.
    expect(jobs.get('rv')).toMatchObject({ merged: false, failed: true, theme: 'checks' });
    expect(jobs.get('rs')).toMatchObject({ merged: false, failed: true, theme: 'checks' });
    expect(jobs.get('rt')).toMatchObject({ merged: false, failed: true, theme: 'checks' });
    // Reverts stamped before the merge, explicit reverted:false and unverdicted markers change nothing.
    for (const id of ['rl', 'rs2', 'ok']) expect(jobs.get(id)?.merged).toBe(true);
    expect(jobs.has('ghost')).toBe(false);
    // The reverted merges feed the same failure clusters a REVERTED verdict would.
    expect(clusterFailures(jobs, null).reduce((n, c) => n + c.failures, 0)).toBe(3);
  });

  it('ignores machinery-ledger rows the sibling jobs-ledger folds exclude', () => {
    const machinery = [
      // Node-runner finish receipts land in jobs.jsonl with outcome:'failed' — a different subsystem, never a fleet job.
      JSON.stringify({ schema: 'phm-node-runner.v1', event: 'finish', job: 'node-job-1:tok', jobId: 'node-job-1', ts: at(1), outcome: 'failed' }),
      // Session-pool rows are session infrastructure; the logical job's own dispatch rows carry its outcome.
      JSON.stringify({ schema: 'fleet.session-pool.v1', event: 'finish', sessionId: 'pool-1', job: 'pool-1:3', jobId: 'RQ-REAL-9', ts: at(1), outcome: 'lease-expiry' }),
      // A declined launch receipt never ran.
      JSON.stringify({ job: 'declined-1', lane: 'claude', outcome: 'FAILED', launched: false, ts: at(1) }),
      // The RQ-BATCH session wrapper is infrastructure; its members keep their own job ids.
      JSON.stringify({ job: 'RQ-BATCH-ABC', lane: 'claude', outcome: 'FAILED', ts: at(1) }),
    ].join('\n');
    const member = JSON.stringify({ job: 'RQ-MEMBER-1', batch: 'RQ-BATCH-ABC', lane: 'claude', outcome: 'MERGED', ts: at(1) });
    const jobs = foldOutcomes([machinery, member], NOW.getTime(), 7 * DAY);
    expect(jobs.size).toBe(1);
    expect(jobs.get('RQ-MEMBER-1')).toMatchObject({ merged: true });
  });

  it('clusters by engine / tier / theme, worst first, weighting by lane error rate', () => {
    const jobs = foldOutcomes([LEDGER], NOW.getTime(), 7 * DAY);
    const health = { lanes: [{ lane: 'grok-cli', errorRate: 1 }] } as never;
    const clusters = clusterFailures(jobs, health);
    expect(clusters[0]).toMatchObject({ key: 'grok-cli/fix/capacity', score: 6 });
    expect(clusters[1]).toMatchObject({ key: 'claude-cli/work/timeout', failures: 5, score: 5 });
    expect(clusters.find((c) => c.engine === 'grok-cli')).toMatchObject({ failures: 3, laneErrorRate: 1, score: 6 });
    expect(clusters.find((c) => c.engine === 'claude-cli')?.laneErrorRate).toBeNull();
  });
});

describe('learn propose: hypotheses', () => {
  it('emits at most 3 validated hypotheses and refuses the overflow', async () => {
    const report = await proposeHarnessChanges({ now: NOW, jobsText: LEDGER, eventsText: null });
    expect(report.clusters.length).toBeGreaterThanOrEqual(5);
    expect(report.hypotheses).toHaveLength(MAX_HYPOTHESES);
    expect(report.refused.some((r) => /only 3 hypotheses/.test(r.reason))).toBe(true);
    // The 2-failure cluster is below the evidence floor and never becomes a hypothesis.
    expect(report.hypotheses.every((p) => p.clusterKey !== 'local/work/format')).toBe(true);
    expect(report.hypotheses.map((p) => p.hypothesis.target)).toEqual(expect.arrayContaining(['prompt']));
  });

  it('writes nothing on a dry run', async () => {
    const report = await proposeHarnessChanges({ now: NOW, jobsText: LEDGER, eventsText: null });
    expect(report.applied).toBe(false);
    expect(report.submitted).toEqual([]);
    expect(existsSync(harnessDir())).toBe(false);
  });

  it('counts a merge postdated by revert evidence as failed in the report totals', async () => {
    const report = await proposeHarnessChanges({ now: NOW, jobsText: REVERT_LEDGER, eventsText: null });
    expect(report.totals).toEqual({ jobs: 6, merged: 3, failed: 3 });
  });

  it('refuses invalid patches instead of clamping them', () => {
    const cluster = clusterFailures(foldOutcomes([LEDGER], NOW.getTime(), 7 * DAY), null)[0]!;
    const good = hypothesisFor(cluster, BASELINE_HARNESS_CONFIG, NOW) as { patch: unknown };
    const oversized = { ...good, id: 'bad-1', target: 'prompt', patch: { prompts: { producer: 'x'.repeat(5000) } } };
    const code = { ...good, id: 'bad-2', target: 'prompt', patch: { prompts: { producer: 'ok' }, code: 'rm -rf /' } };
    const wide = { ...good, id: 'bad-3', target: 'routing', patch: { routing: { ...BASELINE_HARNESS_CONFIG.routing, lambdaPressure: 99 } } };
    const noop = { ...good, id: 'bad-4', target: 'routing', patch: { routing: { ...BASELINE_HARNESS_CONFIG.routing } } };
    const out = validateProposals([oversized, code, wide, noop, good].map((raw) => ({ raw, clusterKey: 'k' })), BASELINE_HARNESS_CONFIG);
    expect(out.accepted).toHaveLength(1);
    expect(out.refused.map((r) => r.id)).toEqual(['bad-1', 'bad-2', 'bad-3', 'bad-4']);
  });

  it('apply queues local-testable hypotheses through startExperiment and never adopts', async () => {
    const report = await proposeHarnessChanges({ now: NOW, jobsText: LEDGER, eventsText: null, apply: true });
    expect(report.applied).toBe(true);
    const state = loadHarnessState();
    expect(state.experiments.map((e) => e.id).sort()).toEqual(report.submitted.map((s) => s.experimentId).sort());
    expect(state.experiments.every((e) => e.status === 'queued')).toBe(true);
    expect(state.activeId).toBeNull();
    // Whatever the evaluator cannot exercise is refused with a reason, not silently dropped.
    const untestable = report.hypotheses.filter((p) => !p.exercisable).map((p) => p.hypothesis.id);
    for (const id of untestable) expect(report.refused.some((r) => r.id === id)).toBe(true);
    // Running again is idempotent: same candidates, no duplicate experiments.
    await proposeHarnessChanges({ now: NOW, jobsText: LEDGER, eventsText: null, apply: true });
    expect(loadHarnessState().experiments).toHaveLength(report.submitted.length);
  });
});

describe('learn propose: CLI and schedule', () => {
  it('prints JSON, rejects unknown flags, and defaults to a dry run', async () => {
    const seen: boolean[] = [];
    const lines: string[] = [];
    const log = console.log;
    console.log = (m: string) => { lines.push(m); };
    try {
      const propose = async (o: { apply?: boolean }) => { seen.push(o.apply === true); return proposeHarnessChanges({ now: NOW, jobsText: LEDGER, eventsText: null, ...o }); };
      expect(await cmdLearnPropose(['--json'], { propose, laneHealth: async () => null })).toBe(0);
      expect(seen).toEqual([false]);
      expect(JSON.parse(lines[0]!).schema).toBe('learn.propose.v1');
      expect(await cmdLearnPropose(['--bogus'], { propose })).toBe(2);
    } finally { console.log = log; }
  });

  it('registers a disabled weekly automation template', () => {
    const t = automationTemplate('weekly-harness-propose');
    expect(t?.input.enabled).toBe(false);
    expect(t?.input.spendCapUsd).toBe(0);
    expect(t?.input.trigger.kind === 'schedule' && parseRrule(t.input.trigger.rrule).ok).toBe(true);
    expect(t?.input.instructions).toMatch(/phm learn propose --json --apply/);
  });
});
