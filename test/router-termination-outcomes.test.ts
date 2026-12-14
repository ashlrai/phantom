import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  foldRouterOutcomes,
  readRouterOutcomes,
} from '../src/core/router/outcomes.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/**
 * The synthesized rows fleet/jobs-ledger-dialect.ts emits for kills
 * jobs.jsonl never records — `event:'job_terminated'`, a name no producer
 * writes, stamped at the kill instant.
 */
const kill = (job: string, ts: string, over: Record<string, unknown> = {}): string =>
  JSON.stringify({ ts, job, event: 'job_terminated', state: 'TIMEOUT', reason: 'reap_timeout', lane: 'devin', tier: 'work', ...over });

const job = (id: string, event: string, ts: string, over: Record<string, unknown> = {}): string =>
  JSON.stringify({ job: id, event, lane: 'claude', ts, ...over });

const byId = (text: string) => {
  const folded = foldRouterOutcomes(text);
  return new Map(folded.outcomes.map((o) => [o.job_id, o]));
};

describe('foldRouterOutcomes job_terminated evidence', () => {
  it('resolves a recorded kill as the non-merge for a job no verdict reached', () => {
    const outcomes = byId([
      // Synthesized rows precede the tail, so real jobs.jsonl
      // attribution wins wherever both name the job.
      kill('J-KILLED', '2026-11-01T02:00:00Z'),
      job('J-KILLED', 'launch', '2026-11-01T00:00:00Z'),
      job('J-KILLED', 'finish', '2026-11-01T01:00:00Z', { exit_code: 124 }),
    ].join('\n'));
    const o = outcomes.get('J-KILLED')!;
    // The kill is evidence, not a verdict the job reached: the recorded
    // non-merge stands while every other field keeps its own evidence —
    // the real launch row's lane wins over the synthesized row's.
    expect(o.merged).toBe(false);
    expect(o.lane).toBe('claude');
    expect(o.exit_code).toBe(124);
  });

  it('keeps a recorded merge verdict authoritative over a later kill stamp', () => {
    const outcomes = byId([
      job('J-MERGED', 'launch', '2026-11-01T00:00:00Z'),
      kill('J-MERGED', '2026-11-01T04:00:00Z'),
      job('J-MERGED', 'verdict', '2026-11-01T03:00:00Z', { phase: 'MERGED' }),
    ].join('\n'));
    expect(outcomes.get('J-MERGED')!.merged).toBe(true);
  });

  it('keeps a closed verdict authoritative over a later kill stamp', () => {
    const outcomes = byId([
      job('J-CLOSED', 'launch', '2026-11-01T00:00:00Z'),
      job('J-CLOSED', 'verdict', '2026-11-01T03:00:00Z', { phase: 'CLOSED' }),
      kill('J-CLOSED', '2026-11-01T04:00:00Z', { state: 'FAILED', reason: 'ghost-closed' }),
    ].join('\n'));
    expect(outcomes.get('J-CLOSED')!.merged).toBe(false);
  });

  it('leaves a relaunched attempt unresolved when the kill predates its launch', () => {
    const outcomes = byId([
      job('J-RELAUNCH', 'launch', '2026-11-01T00:00:00Z'),
      kill('J-RELAUNCH', '2026-11-01T01:00:00Z'),
      // The relaunch's launch row is a newer attempt boundary: the kill
      // ended the superseded attempt, never this one.
      job('J-RELAUNCH', 'launch', '2026-11-01T02:00:00Z'),
    ].join('\n'));
    expect(outcomes.get('J-RELAUNCH')!.merged).toBeNull();
  });

  it('resolves the newest kill when it postdates the last attempt boundary', () => {
    const outcomes = byId([
      job('J-TWICE', 'launch', '2026-11-01T00:00:00Z'),
      kill('J-TWICE', '2026-11-01T01:00:00Z'),
      job('J-TWICE', 'launch', '2026-11-01T02:00:00Z'),
      kill('J-TWICE', '2026-11-01T03:00:00Z', { reason: 'stuck-kill' }),
    ].join('\n'));
    expect(outcomes.get('J-TWICE')!.merged).toBe(false);
  });

  it('resolves a kill-only outcome with the journal row\'s own attribution', () => {
    const outcomes = byId(kill('J-ORPHAN', '2026-11-01T02:00:00Z'));
    const o = outcomes.get('J-ORPHAN')!;
    expect(o.merged).toBe(false);
    expect(o.lane).toBe('devin');
    expect(o.tier).toBe('work');
  });

  it('never resolves on an unparseable kill stamp', () => {
    const outcomes = byId([
      job('J-BADCLOCK', 'launch', '2026-11-01T00:00:00Z'),
      kill('J-BADCLOCK', 'not-a-timestamp'),
    ].join('\n'));
    expect(outcomes.get('J-BADCLOCK')!.merged).toBeNull();
  });

  it('ignores kill rows for jobs outside the fold and batch session wrappers', () => {
    const outcomes = byId(kill('RQ-BATCH-2026-11-01', '2026-11-01T02:00:00Z'));
    expect(outcomes.size).toBe(0);
    expect(foldRouterOutcomes(kill('RQ-BATCH-2026-11-01', '2026-11-01T02:00:00Z')).session_rows).toBe(1);
  });
});

describe('readRouterOutcomes termination-journal join', () => {
  it('folds REAP kills, reaper stops and ghost closes beside the jobs tail', async () => {
    const root = mkdtempSync(join(tmpdir(), 'router-termination-'));
    roots.push(root);
    mkdirSync(join(root, 'metrics'), { recursive: true });
    mkdirSync(join(root, 'queue'), { recursive: true });
    writeFileSync(join(root, 'metrics', 'jobs.jsonl'), [
      // Killed by the watchdog: finish receipt, no verdict row.
      job('J-REAP', 'launch', '2026-11-01T00:00:00Z'),
      job('J-REAP', 'finish', '2026-11-01T01:00:00Z', { exit_code: 124 }),
      // Merged, then a posthumous reap stamp: the verdict stands.
      job('J-MERGED', 'launch', '2026-11-01T00:10:00Z'),
      job('J-MERGED', 'verdict', '2026-11-01T03:00:00Z', { phase: 'MERGED' }),
      // Killed, relaunched, still in flight: no verdict.
      job('J-RELAUNCH', 'launch', '2026-11-01T00:20:00Z'),
      job('J-RELAUNCH', 'launch', '2026-11-01T02:30:00Z'),
      // Ordinary resolved job untouched by any journal.
      job('J-PLAIN', 'launch', '2026-11-01T00:30:00Z'),
      job('J-PLAIN', 'verdict', '2026-11-01T04:00:00Z', { phase: 'CLOSED' }),
    ].join('\n'));
    writeFileSync(join(root, 'dispatch-events.log'), [
      '[2026-11-01T02:00:00Z] REAP TIMEOUT J-REAP lane=devin age=3700s limit=3600s',
      '[2026-11-01T05:00:00Z] REAP TIMEOUT J-MERGED lane=devin age=10s limit=3600s',
      '[2026-11-01T01:00:00Z] REAP TIMEOUT J-RELAUNCH lane=devin age=3700s limit=3600s',
      // Non-kill verdicts never synthesize rows.
      '[2026-11-01T02:00:00Z] DONE-NOOP J-REAP [already-merged]',
    ].join('\n'));
    writeFileSync(join(root, 'queue', 'job-stops.jsonl'), [
      JSON.stringify({ at: '2026-11-01T02:10:00Z', id: 'J-STOP', pids: [11], outcome: 'stopped', by: 'stuck-jobs' }),
      // Operator stops are deliberate acts, never reaper evidence.
      JSON.stringify({ at: '2026-11-01T02:10:00Z', id: 'J-OPERATOR', pids: [12], outcome: 'stopped', by: 'verse-operator' }),
    ].join('\n'));
    writeFileSync(join(root, 'queue', 'stuck-jobs.jsonl'), [
      JSON.stringify({ at: '2026-11-01T02:20:00Z', job: 'J-GHOST', action: 'ghost-closed' }),
    ].join('\n'));
    const read = await readRouterOutcomes({ runsDir: root, authorityEvidence: null });
    expect(read.state).toBe('read');
    const outcomes = new Map(read.outcomes.map((o) => [o.job_id, o]));
    expect(outcomes.get('J-REAP')!.merged).toBe(false);
    expect(outcomes.get('J-REAP')!.lane).toBe('claude');
    expect(outcomes.get('J-MERGED')!.merged).toBe(true);
    expect(outcomes.get('J-RELAUNCH')!.merged).toBeNull();
    expect(outcomes.get('J-PLAIN')!.merged).toBe(false);
    // Reaper-stop and ghost-close kills resolve the same recorded
    // non-merge, attributed from the jobs tail where it names the job.
    expect(outcomes.get('J-STOP')!.merged).toBe(false);
    expect(outcomes.get('J-GHOST')!.merged).toBe(false);
    // The operator stop synthesized nothing: no outcome exists for it.
    expect(outcomes.has('J-OPERATOR')).toBe(false);
  });
});
