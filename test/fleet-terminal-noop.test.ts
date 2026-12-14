import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  foldTerminalLedger, isLandJob, landSources, readReadyTerminalNoops, terminalNoopRecords, terminalTarget,
} from '../src/core/fleet/ready-terminal.js';
import { currentUnfed } from '../src/core/fleet/unfed-capacity.js';
import {
  derivedRowCodes, marketContext, marketLaneView, parseReadyMarketRows, readyMarketLine,
} from '../src/core/fleet/unfed-market.js';

const NOW_MS = Date.parse('2026-11-26T12:00:00Z');
const NOW_S = NOW_MS / 1000;
const PULL = 'https://github.com/ashlrai/phantom/pull/';
const states = (d: Record<string, string>): Map<string, string> =>
  new Map(Object.entries(d).map(([k, v]) => [PULL + k, v]));

const READY = 'RQ-DONE-1\tphantom\tclaude\twork\t/runs/queue/prompts/RQ-DONE-1.md\n'
  + 'RQ-FIXUP-phantom-42\tphantom\tdevin\tmid\t/runs/queue/prompts/RQ-FIXUP-phantom-42.md\n'
  + 'RQ-LAND-phantom-9\tphantom\tcodex-personal\tfast\t/runs/queue/prompts/RQ-LAND-phantom-9.md\n'
  + 'RQ-OPEN-1\tphantom\tclaude\twork\t/runs/queue/prompts/RQ-OPEN-1.md\n';

const line = (row: Record<string, unknown>): string => JSON.stringify(row);

describe('isLandJob', () => {
  // Vectors verified against contrib/mac/launch_precheck.py is_land_job.
  it.each([
    ['RQ-LAND-phantom-9', true],
    ['LAND-PR12', true],
    ['RQ-PHX-LAND-x', true],
    ['RQ-RELAND-1', true],
    ['RQ-LAND', true],
    ['phantom', false],
    ['RQ-FIXUP-phantom-1', false],
    ['LANDX', false],
  ])('%s -> %s', (job, want) => {
    expect(isLandJob(job)).toBe(want);
  });
});

describe('landSources', () => {
  // Every expected tuple was produced by running launch_precheck.land_sources
  // on the same inputs — the port must match, including the >8 and foreign
  // fail-open legs and the job-id target a LAND-<repo>-<pr> id always adds.
  it.each<[string, string, string, number[]]>([
    ['RQ-LAND-phantom-9', 'phantom',
      'RQ-LAND-phantom-9 (P1): land https://github.com/ashlrai/phantom/pull/11 and phantom#22 plus ashlrai/phantom#33 pr=44): tail\n',
      [9, 11, 22, 33]],
    ['RQ-LAND-phantom-9', 'phantom',
      'RQ-LAND-phantom-9 (P1): land other/repo#55 foreign\n', []],
    ['RQ-LAND-phantom-9', 'phantom',
      'RQ-LAND-phantom-9 (P1): no pr refs here at all\n', [9]],
    ['RQ-LAND-PR12', 'phantom',
      'RQ-LAND-PR12 (P1): sources phantom#7 phantom#8\n', [7, 8, 12]],
    ['RQ-LAND-phantom-9', 'ashlrai/phantom',
      'RQ-LAND-phantom-9 (P1): phantom#1\n', []],
    ['RQ-FIXUP-phantom-1', 'phantom',
      'RQ-FIXUP-phantom-1 (P1): phantom#99 not a land job\n', []],
  ])('%s over %s (row %#)', (job, repo, prompt, want) => {
    expect(landSources(job, repo, prompt)).toEqual(want);
  });
});

describe('terminalTarget', () => {
  // Vectors verified against launch_precheck.terminal_target. states maps a
  // PR number to its pr_states verdict; the port must reproduce the
  // source_prs_terminal / target_pr_merged / target_pr_closed / null split.
  it.each<[string, string, string, Record<string, string>, string | null]>([
    ['RQ-LAND-phantom-9', 'phantom',
      'RQ-LAND-phantom-9 (P1): land phantom#11): x\n', { 9: 'MERGED', 11: 'CLOSED' }, 'source_prs_terminal'],
    ['RQ-LAND-phantom-9', 'phantom',
      'RQ-LAND-phantom-9 (P1): land phantom#11): x\n', { 9: 'MERGED', 11: 'OPEN' }, null],
    ['RQ-LAND-phantom-9', 'phantom',
      'RQ-LAND-phantom-9 (P1): nothing here\n', { 9: 'MERGED' }, 'source_prs_terminal'],
    ['RQ-LAND-phantom-9', 'phantom',
      'RQ-LAND-phantom-9 (P1): nothing\n', { 9: 'CLOSED' }, 'source_prs_terminal'],
    ['RQ-FIXUP-phantom-42', 'phantom',
      'RQ-FIXUP-phantom-42 (P1): fix it pr=42): tail\n', { 42: 'MERGED' }, 'target_pr_merged'],
    ['RQ-REBASE-phantom-7', 'phantom',
      'RQ-REBASE-phantom-7 (P1): rebase pr=7): tail\n', { 7: 'CLOSED' }, 'target_pr_closed'],
    ['RQ-DRAIN-phantom-7-abc1234', 'phantom',
      'RQ-DRAIN-phantom-7-abc1234 (P1): drain\n', { 7: 'MERGED' }, 'target_pr_merged'],
    // The drain leg fullmatches a 7-hex sha; a 5-hex id names no target.
    ['RQ-DRAIN-phantom-7-abc12', 'phantom',
      'RQ-DRAIN-phantom-7-abc12 (P1): drain\n', { 7: 'MERGED' }, null],
    ['RQ-T-1', 'phantom',
      'RQ-T-1 (P1, pr=55): do the thing): rest\n', { 55: 'MERGED' }, 'target_pr_merged'],
    // Two distinct envelope targets stay ambiguous — never a guessed verdict.
    ['RQ-T-1', 'phantom',
      'RQ-T-1 (P1, pr=55, pr=56): do): rest\n', { 55: 'MERGED', 56: 'MERGED' }, null],
    // An envelope pr= that agrees with the repair id collapses to one target.
    ['RQ-FIXUP-phantom-42', 'phantom',
      'RQ-FIXUP-phantom-42 (P1, pr=42): fix): rest\n', { 42: 'MERGED' }, 'target_pr_merged'],
    ['RQ-FIXUP-phantom-42', 'phantom',
      'RQ-FIXUP-phantom-42 (P1): fix pr=42): tail\n', { 42: 'OPEN' }, null],
    ['RQ-FIXUP-phantom-42', 'phantom',
      'RQ-FIXUP-phantom-42 (P1): fix pr=42): tail\n', { 42: 'unknown' }, null],
    // pr= in prose after "):" is not an envelope target.
    ['RQ-T-1', 'phantom',
      'RQ-T-1 (P1): do it): see pr=99 for context\n', { 99: 'MERGED' }, null],
    ['RQ-T-1', 'phantom', 'no task line at all\n', { 1: 'MERGED' }, null],
  ])('%s (row %#)', (job, repo, prompt, d, want) => {
    expect(terminalTarget(job, repo, prompt, states(d))).toBe(want);
  });
});

describe('foldTerminalLedger', () => {
  // The ledger rows and the merged_jobs / admission_history.pr_states output
  // below were produced by running launch_precheck.merged_jobs and
  // launch_precheck.admission_history on the same rows at NOW — the port
  // must reproduce both folds, including the repo:null asymmetry (merged_jobs
  // keeps a fleet-wide leg, the states fold drops the row), the 300 s
  // CLOSED/OPEN decay, MERGED stickiness and last-write-wins ordering.
  const rows = [
    { event: 'outcome', state: 'MERGED', job: 'RQ-DONE-1', repo: 'phantom', launched: true, ts: '2026-11-26T10:00:00+00:00' },
    { event: 'outcome', state: 'MERGED', job: 'RQ-DONE-2', repo: 'ashlrai/phantom', launched: true },
    { event: 'outcome', state: 'MERGED', job: 'RQ-DONE-3', repo: null, launched: true },
    { event: 'outcome', state: 'MERGED', job: 'RQ-DONE-4', repo: 'phantom', launched: false },
    { event: 'outcome', state: 'MERGED', job: 'RQ-DONE-5', repo: 'phantom', launched: true, outcome: 'x' },
    { event: 'outcome', outcome: 'MERGED', job: 'RQ-DONE-6', repo: 'phantom', launched: true },
    { event: 'finish', state: 'MERGED', job: 'RQ-DONE-7', repo: 'phantom' },
    { event: 'outcome', state: 'CLOSED', job: 'RQ-DONE-8', repo: 'phantom', launched: true },
    { event: 'outcome', state: 'MERGED', job: 'RQ-P1', repo: 'phantom', url: PULL + '1', ts: '2026-11-26T11:00:00+00:00' },
    { event: 'outcome', state: 'CLOSED', job: 'RQ-P2', repo: 'phantom', url: PULL + '2', ts: '2026-11-26T11:50:00+00:00' },
    { event: 'outcome', state: 'CLOSED', job: 'RQ-P3', repo: 'phantom', url: PULL + '3', ts: '2026-11-26T10:00:00+00:00' },
    { event: 'outcome', state: 'OPEN', job: 'RQ-P4', repo: 'phantom', url: PULL + '4', ts: '2026-11-26T11:59:00+00:00' },
    { event: 'outcome', state: 'MERGED', job: 'RQ-P5', repo: 'phantom', url: PULL + '5', ts: '2026-11-27T00:00:00+00:00' },
    { event: 'outcome', state: 'MERGED', job: 'RQ-P6', repo: null, url: PULL + '6', ts: '2026-11-26T11:00:00+00:00' },
    { event: 'outcome', state: 'MERGED', job: 'RQ-P7', url: PULL + '7', ts: '2026-11-26T11:00:00+00:00' },
    { event: 'outcome', state: 'MERGED', job: 'RQ-P8', repo: 'phantom', url: PULL + '8', timestamp: '2026-11-26T11:00:00+00:00' },
    { event: 'outcome', state: 'MERGED', job: 'RQ-P9', repo: 'phantom', url: PULL + '9', ts: '2026-11-26T11:00:00' },
    { event: 'outcome', state: 'MERGED', job: 'RQ-P10', repo: 'phantom', url: PULL + '10', ts: '2026-11-26T11:00:00Z' },
    { event: 'outcome', state: 'MERGED', job: 'RQ-P11', repo: 'phantom', prUrl: PULL + '11', ts: '2026-11-26T11:00:00+00:00' },
    { event: 'outcome', state: 'MERGED', job: 'RQ-P12', repo: 'phantom', url: PULL + '12', ts: '2026-11-26T10:00:00+00:00' },
    { event: 'outcome', state: 'CLOSED', job: 'RQ-P13', repo: 'phantom', url: PULL + '12', ts: '2026-11-26T11:55:00+00:00' },
  ];
  const jobsText = rows.map(line).join('\n');

  it('folds merged_jobs repo-scoped and fleet-wide legs', () => {
    const fold = foldTerminalLedger(jobsText, NOW_S);
    // repo normalized (ashlrai/ stripped once), state-key only, launched not
    // False, event outcome — RQ-DONE-4/-6/-7/-8 contribute nothing.
    const repoJob = [...fold.repoJob].map(k => k.split('\u0001')).sort();
    expect(repoJob).toEqual([
      ['phantom', 'RQ-DONE-1'], ['phantom', 'RQ-DONE-2'], ['phantom', 'RQ-DONE-5'],
      ['phantom', 'RQ-P1'], ['phantom', 'RQ-P10'], ['phantom', 'RQ-P11'],
      ['phantom', 'RQ-P12'], ['phantom', 'RQ-P5'], ['phantom', 'RQ-P8'], ['phantom', 'RQ-P9'],
    ]);
    // repo null-or-absent MERGED outcomes land on the fleet-wide leg.
    expect([...fold.anyJob].sort()).toEqual(['RQ-DONE-3', 'RQ-P6', 'RQ-P7']);
  });

  it('folds admission_history pr_states with freshness and ordering', () => {
    const fold = foldTerminalLedger(jobsText, NOW_S);
    const want: Record<string, string> = {
      [PULL + '1']: 'MERGED',   // MERGED is sticky at any age
      [PULL + '2']: 'unknown',  // CLOSED 600 s ago decayed past the 300 s window
      [PULL + '3']: 'unknown',  // CLOSED 2 h ago decayed
      [PULL + '4']: 'OPEN',     // fresh OPEN keeps its state
      [PULL + '7']: 'MERGED',   // repo absent -> "" still a string
      [PULL + '8']: 'MERGED',   // timestamp key picked up
      [PULL + '10']: 'MERGED',  // Z suffix
      [PULL + '11']: 'MERGED',  // prUrl key
      [PULL + '12']: 'CLOSED',  // fresh CLOSED (300 s) overwrote the older MERGED
    };
    // pull/5 future ts, pull/6 repo:null and pull/9 naive ts are all skipped.
    expect(Object.fromEntries(fold.states)).toEqual(want);
  });
});

describe('readReadyTerminalNoops', () => {
  const PROMPTS: Record<string, string> = {
    '/runs/queue/prompts/RQ-DONE-1.md': 'RQ-DONE-1 (P1): already landed work\n',
    '/runs/queue/prompts/RQ-FIXUP-phantom-42.md': 'RQ-FIXUP-phantom-42 (P1): fix pr=42): tail\n',
    '/runs/queue/prompts/RQ-LAND-phantom-9.md': 'RQ-LAND-phantom-9 (P1): nothing here\n',
    '/runs/queue/prompts/RQ-OPEN-1.md': 'RQ-OPEN-1 (P1): live work\n',
  };
  const io = { readPrompt: async (path: string) => PROMPTS[path] ?? '' };
  const jobs = [
    // already-merged: a MERGED outcome receipt for the same (repo, job).
    line({ event: 'outcome', state: 'MERGED', job: 'RQ-DONE-1', repo: 'phantom', launched: true, ts: '2026-11-26T10:00:00+00:00' }),
    // target_pr_merged: the repair job's PR 42 reads MERGED in pr_states.
    line({ event: 'outcome', state: 'MERGED', job: 'RQ-OTHER', repo: 'phantom', url: PULL + '42', ts: '2026-11-26T11:00:00+00:00' }),
    // source_prs_terminal: the LAND job's own target PR 9 reads MERGED.
    line({ event: 'outcome', state: 'MERGED', job: 'RQ-OTHER2', repo: 'phantom', url: PULL + '9', ts: '2026-11-26T11:00:00+00:00' }),
  ].join('\n');

  it('returns undefined without ready text or a jobs ledger', async () => {
    await expect(readReadyTerminalNoops(null, null, jobs, NOW_MS)).resolves.toBeUndefined();
    await expect(readReadyTerminalNoops(READY, null, null, NOW_MS)).resolves.toBeUndefined();
  });

  it('names each DONE-NOOP reason and leaves live rows out', async () => {
    const noops = await readReadyTerminalNoops(READY, null, jobs, NOW_MS, { io });
    expect(noops?.get('RQ-DONE-1')).toBe('already_merged');
    expect(noops?.get('RQ-FIXUP-phantom-42')).toBe('target_pr_merged');
    expect(noops?.get('RQ-LAND-phantom-9')).toBe('source_prs_terminal');
    expect(noops?.has('RQ-OPEN-1')).toBe(false);
  });

  it('reads each surviving prompt cell once and fails open on a missing one', async () => {
    const seen: string[] = [];
    const noops = await readReadyTerminalNoops(READY, null, jobs, NOW_MS, {
      io: { readPrompt: async (path: string) => { seen.push(path); return PROMPTS[path] ?? ''; } },
    });
    // RQ-DONE-1 is already-merged, so its prompt cell is never read — only
    // the rows that survive that leg pay for terminal_target's parse.
    expect(seen.sort()).toEqual([
      '/runs/queue/prompts/RQ-FIXUP-phantom-42.md',
      '/runs/queue/prompts/RQ-LAND-phantom-9.md',
      '/runs/queue/prompts/RQ-OPEN-1.md',
    ]);
    // A prompt that does not resolve yields no prompt-derived verdict — the
    // already-merged and repair-id legs still stand on their own (repair_target
    // reads the job id, never the prompt), while the LAND-source leg fails open.
    const blind = await readReadyTerminalNoops(READY, null, jobs, NOW_MS, { io: { readPrompt: async () => '' } });
    expect(blind?.get('RQ-DONE-1')).toBe('already_merged');
    expect(blind?.get('RQ-FIXUP-phantom-42')).toBe('target_pr_merged');
    expect(blind?.has('RQ-LAND-phantom-9')).toBe(false);
    expect(noops?.size).toBe(3);
  });

  it('retains a leading UTF-8 BOM when reading prompt files on disk to match dispatchd rd()', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'phantom-terminal-bom-'));
    try {
      await mkdir(join(dir, 'queue', 'prompts'), { recursive: true });
      const promptPath = join(dir, 'queue', 'prompts', 'RQ-LAND-phantom-9.md');
      // The task line is the file's first line, so the BOM prefixes it:
      // rd() keeps '\uFEFF', land_sources' startswith(job + ' (') finds no task
      // line, and dispatchd records no terminal verdict for the row.
      const body = 'RQ-LAND-phantom-9 (P1): land phantom#11): x\n';
      await writeFile(promptPath, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(body, 'utf8')]));
      const readyLine = `RQ-LAND-phantom-9\tphantom\tclaude\twork\t${promptPath}\n`;
      const bomJobs = [
        line({ event: 'outcome', state: 'MERGED', job: 'RQ-OTHER', repo: 'phantom', url: PULL + '9', ts: '2026-11-26T11:00:00+00:00' }),
        line({ event: 'outcome', state: 'MERGED', job: 'RQ-OTHER2', repo: 'phantom', url: PULL + '11', ts: '2026-11-26T11:00:00+00:00' }),
      ].join('\n');
      // No io seam: the default probe must read the BOM'd file like rd() does —
      // the BOM'd first line is not the job's task line, so no verdict.
      const noops = await readReadyTerminalNoops(readyLine, null, bomJobs, NOW_MS);
      expect(noops?.has('RQ-LAND-phantom-9')).toBe(false);
      // The same body without the BOM does parse: both source PRs read MERGED.
      const cleanPath = join(dir, 'queue', 'prompts', 'RQ-LAND-phantom-9-clean.md');
      await writeFile(cleanPath, body);
      const cleanReady = `RQ-LAND-phantom-9\tphantom\tclaude\twork\t${cleanPath}\n`;
      const clean = await readReadyTerminalNoops(cleanReady, null, bomJobs, NOW_MS);
      expect(clean?.get('RQ-LAND-phantom-9')).toBe('source_prs_terminal');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('terminalNoopRecords', () => {
  // The recorded DONE-NOOP outcome rows dispatchd's launch fill writes —
  // candidate gate, recut skip leg and the repair/land freshness legs —
  // carry terminal PR-state verdicts the pr_states prediction cannot see.
  // Only the allowlisted reasons fold; non-terminal *_resolved freshness
  // verdicts and recut-* codes stay unmodelled.
  it('returns an empty map without a jobs ledger', () => {
    expect(terminalNoopRecords(null).size).toBe(0);
  });

  it('folds terminal DONE-NOOP reasons and normalizes the hyphenated leg', () => {
    const freshTs = new Date(NOW_MS - 60_000).toISOString();
    const jobs = [
      line({ event: 'outcome', state: 'DONE-NOOP', job: 'RQ-A', repo: 'phantom', lane: 'claude', reason: 'already-merged', launched: false }),
      line({ event: 'outcome', state: 'DONE-NOOP', job: 'RQ-B', repo: 'phantom', lane: 'devin', reason: 'target_pr_merged', launched: false }),
      line({ event: 'outcome', state: 'DONE-NOOP', job: 'RQ-C', repo: 'phantom', lane: 'codex', reason: 'target_pr_closed', launched: false, ts: freshTs }),
      line({ event: 'outcome', state: 'DONE-NOOP', job: 'RQ-D', repo: 'phantom', lane: 'claude', reason: 'source_prs_terminal', launched: false, ts: freshTs }),
    ].join('\n');
    const records = terminalNoopRecords(jobs, NOW_MS / 1000);
    expect(records.get('RQ-A')).toBe('already_merged');
    expect(records.get('RQ-B')).toBe('target_pr_merged');
    expect(records.get('RQ-C')).toBe('target_pr_closed');
    expect(records.get('RQ-D')).toBe('source_prs_terminal');
  });

  it('decays historical close-based DONE-NOOP verdicts after 300s so reopened PRs stay visible', () => {
    const staleTs = new Date(NOW_MS - 301_000).toISOString();
    const freshTs = new Date(NOW_MS - 300_000).toISOString();
    const futureTs = new Date(NOW_MS + 60_000).toISOString();
    const jobs = [
      line({ event: 'outcome', state: 'DONE-NOOP', job: 'RQ-STALE-CLOSED', repo: 'phantom', reason: 'target_pr_closed', launched: false, ts: staleTs }),
      line({ event: 'outcome', state: 'DONE-NOOP', job: 'RQ-STALE-SRC', repo: 'phantom', reason: 'source_prs_terminal', launched: false, ts: staleTs }),
      line({ event: 'outcome', state: 'DONE-NOOP', job: 'RQ-UNDATED-CLOSED', repo: 'phantom', reason: 'target_pr_closed', launched: false }),
      line({ event: 'outcome', state: 'DONE-NOOP', job: 'RQ-FUTURE-CLOSED', repo: 'phantom', reason: 'target_pr_closed', launched: false, ts: futureTs }),
      line({ event: 'outcome', state: 'DONE-NOOP', job: 'RQ-FRESH-CLOSED', repo: 'phantom', reason: 'target_pr_closed', launched: false, ts: freshTs }),
      line({ event: 'outcome', state: 'DONE-NOOP', job: 'RQ-STALE-MERGED', repo: 'phantom', reason: 'target_pr_merged', launched: false, ts: staleTs }),
    ].join('\n');
    const records = terminalNoopRecords(jobs, NOW_MS / 1000);
    expect(records.has('RQ-STALE-CLOSED')).toBe(false);
    expect(records.has('RQ-STALE-SRC')).toBe(false);
    expect(records.has('RQ-UNDATED-CLOSED')).toBe(false);
    expect(records.has('RQ-FUTURE-CLOSED')).toBe(false);
    expect(records.get('RQ-FRESH-CLOSED')).toBe('target_pr_closed');
    expect(records.get('RQ-STALE-MERGED')).toBe('target_pr_merged');
    // Without an evaluation clock, only irreversible merge verdicts hold.
    const noClock = terminalNoopRecords(jobs);
    expect(noClock.has('RQ-FRESH-CLOSED')).toBe(false);
    expect(noClock.get('RQ-STALE-MERGED')).toBe('target_pr_merged');
  });

  it('keeps the newest DONE-NOOP verdict and lets a non-terminal reason clear it', () => {
    const jobs = [
      line({ event: 'outcome', state: 'DONE-NOOP', job: 'RQ-A', repo: 'phantom', reason: 'target_pr_merged', launched: false }),
      // A later freshness verdict that is not terminal replaces the standing
      // one — the newest recorded decline is the verdict, and an unmodelled
      // reason reports nothing rather than the stale terminal code.
      line({ event: 'outcome', state: 'DONE-NOOP', job: 'RQ-A', repo: 'phantom', reason: 'target_pr_conflicts_resolved', launched: false }),
      line({ event: 'outcome', state: 'DONE-NOOP', job: 'RQ-B', repo: 'phantom', reason: 'target_pr_checks_resolved', launched: false }),
      line({ event: 'outcome', state: 'DONE-NOOP', job: 'RQ-B', repo: 'phantom', reason: 'recut-already-merged', launched: false }),
    ].join('\n');
    const records = terminalNoopRecords(jobs);
    expect(records.has('RQ-A')).toBe(false);
    expect(records.has('RQ-B')).toBe(false);
  });

  it('excludes non-terminal freshness and recut reasons outright', () => {
    const jobs = [
      line({ event: 'outcome', state: 'DONE-NOOP', job: 'RQ-A', repo: 'phantom', reason: 'target_pr_conflicts_resolved', launched: false }),
      line({ event: 'outcome', state: 'DONE-NOOP', job: 'RQ-B', repo: 'phantom', reason: 'target_pr_checks_resolved', launched: false }),
      line({ event: 'outcome', state: 'DONE-NOOP', job: 'RQ-C', repo: 'phantom', reason: 'recut-already-merged', launched: false }),
      line({ event: 'outcome', state: 'DONE-NOOP', job: 'RQ-D', repo: 'phantom', reason: 'something_else', launched: false }),
    ].join('\n');
    expect(terminalNoopRecords(jobs).size).toBe(0);
  });

  it('ignores DONE-NOOP rows that launched and non-DONE-NOOP outcomes', () => {
    const jobs = [
      line({ event: 'outcome', state: 'DONE-NOOP', job: 'RQ-A', repo: 'phantom', reason: 'target_pr_merged', launched: true }),
      line({ event: 'outcome', state: 'MERGED', job: 'RQ-B', repo: 'phantom', launched: true }),
      line({ event: 'outcome', state: 'DONE-NOOP', job: 'RQ-C', repo: 'phantom', reason: 'target_pr_merged' }),
    ].join('\n');
    expect(terminalNoopRecords(jobs).size).toBe(0);
  });

  it('supersedes a verdict on dispatch and resolution evidence', () => {
    const verdict = line({ event: 'outcome', state: 'DONE-NOOP', job: 'RQ-A', repo: 'phantom', reason: 'target_pr_merged', launched: false });
    for (const after of [
      line({ event: 'claim', job: 'RQ-A', repo: 'phantom' }),
      line({ event: 'batch_claim', job: 'RQ-A', repo: 'phantom' }),
      line({ event: 'launch', job: 'RQ-A', repo: 'phantom' }),
      line({ event: 'finish', job: 'RQ-A', repo: 'phantom' }),
      line({ event: 'launch_terminal', job: 'RQ-A', repo: 'phantom' }),
      line({ event: 'publish', job: 'RQ-A', repo: 'phantom' }),
      line({ event: 'task_outcome', job: 'RQ-A', repo: 'phantom' }),
      line({ event: 'outcome', state: 'MERGED', job: 'RQ-A', repo: 'phantom', launched: true }),
    ]) {
      expect(terminalNoopRecords(verdict + '\n' + after).has('RQ-A')).toBe(false);
    }
    // A DONE-NOOP decline is not a resolution — it re-stamps the verdict.
    const restated = verdict + '\n' + line({ event: 'outcome', state: 'DONE-NOOP', job: 'RQ-A', repo: 'phantom', reason: 'source_prs_terminal', launched: false, ts: new Date(NOW_MS - 30_000).toISOString() });
    expect(terminalNoopRecords(restated, NOW_MS / 1000).get('RQ-A')).toBe('source_prs_terminal');
  });
});

describe('readReadyTerminalNoops recorded-verdict union', () => {
  const PROMPTS: Record<string, string> = {
    '/runs/queue/prompts/RQ-FRESH.md': 'RQ-FRESH (P1): repair work\n',
    '/runs/queue/prompts/RQ-PRED.md': 'RQ-PRED (P1, pr=77): repair): tail\n',
  };
  const io = { readPrompt: async (path: string) => PROMPTS[path] ?? '' };
  const ready = 'RQ-FRESH\tphantom\tdevin\tmid\t/runs/queue/prompts/RQ-FRESH.md\n'
    + 'RQ-PRED\tphantom\tclaude\twork\t/runs/queue/prompts/RQ-PRED.md\n'
    + 'RQ-LIVE\tphantom\tclaude\twork\t/runs/queue/prompts/RQ-LIVE.md\n';

  it('fills a terminal verdict the pr_states prediction cannot see', async () => {
    // No pr_states evidence for PR 42 — the prediction is silent — but the
    // launch fill's recorded freshness DONE-NOOP proves the repair landed.
    const jobs = line({ event: 'outcome', state: 'DONE-NOOP', job: 'RQ-FRESH', repo: 'phantom', lane: 'devin', reason: 'target_pr_merged', launched: false });
    const noops = await readReadyTerminalNoops(ready, null, jobs, NOW_MS, { io });
    expect(noops?.get('RQ-FRESH')).toBe('target_pr_merged');
    expect(noops?.has('RQ-LIVE')).toBe(false);
  });

  it('keeps the prediction reason on a conflict and ignores non-ready jobs', async () => {
    // RQ-PRED's pr=77 reads MERGED in pr_states (prediction: target_pr_merged)
    // while its recorded row says target_pr_closed — the earlier candidate
    // gate's reason stands. A recorded verdict for a job absent from ready
    // never enters the map.
    const jobs = [
      line({ event: 'outcome', state: 'MERGED', job: 'RQ-OTHER', repo: 'phantom', url: PULL + '77', ts: '2026-11-26T11:00:00+00:00' }),
      line({ event: 'outcome', state: 'DONE-NOOP', job: 'RQ-PRED', repo: 'phantom', reason: 'target_pr_closed', launched: false }),
      line({ event: 'outcome', state: 'DONE-NOOP', job: 'RQ-GONE', repo: 'phantom', reason: 'source_prs_terminal', launched: false }),
    ].join('\n');
    const noops = await readReadyTerminalNoops(ready, null, jobs, NOW_MS, { io });
    expect(noops?.get('RQ-PRED')).toBe('target_pr_merged');
    expect(noops?.has('RQ-GONE')).toBe(false);
  });
});

describe('terminal_noop through the market replay', () => {
  const ctx = marketContext({ slots: '{}', nowMs: NOW_MS })!;
  const noops = new Map([
    ['RQ-DONE-1', 'already_merged'],
    ['RQ-FIXUP-phantom-42', 'target_pr_merged'],
  ]);
  const rowsFor = (map: ReadonlyMap<string, string> | null = noops) =>
    parseReadyMarketRows(READY, null, null, null, null, null, null, null, null, null, null, null, map).rows;

  it('populates terminalCode and leaves clean rows null', () => {
    const rows = rowsFor();
    expect(rows.find(r => r.id === 'RQ-DONE-1')!.terminalCode).toBe('already_merged');
    expect(rows.find(r => r.id === 'RQ-FIXUP-phantom-42')!.terminalCode).toBe('target_pr_merged');
    expect(rows.find(r => r.id === 'RQ-OPEN-1')!.terminalCode ?? null).toBeNull();
  });

  it('emits the recorded reason ahead of every other per-row gate', () => {
    const row = rowsFor().find(r => r.id === 'RQ-DONE-1')!;
    const view = marketLaneView('claude', 0, 2, false, ctx);
    expect(derivedRowCodes(row, 'claude', view)).toEqual(['already_merged']);
    const personal = marketLaneView('codex-personal', 0, 2, false, ctx);
    expect(derivedRowCodes(row, 'codex-personal', personal)).toEqual(['already_merged']);
  });

  it('beats repo_paused and the recovery/active/dead chain like dispatchd', () => {
    // DONE-NOOP removes the row before the market ranks it — ahead of the
    // repo-priority pause and every later per-row gate — so even a paused,
    // parent-waiting, active-attempt or dead-coded row reports the terminal
    // reason alone on every lane.
    const row = parseReadyMarketRows(READY, null, null, null, null, null,
      new Map([['RQ-DONE-1', 'retired']]), null, new Set(['RQ-DONE-1']),
      new Map([['RQ-DONE-1', 'RQ-OWNER']]), new Set(['phantom']), new Set(['RQ-DONE-1']), noops).rows
      .find(r => r.id === 'RQ-DONE-1')!;
    const view = marketLaneView('claude', 0, 2, false, ctx);
    expect(derivedRowCodes(row, 'claude', view)).toEqual(['already_merged']);
  });

  it('keeps genuine market rejections beside the terminal verdict', () => {
    const row = rowsFor().find(r => r.id === 'RQ-FIXUP-phantom-42')!;
    // codex-local is not a tier this mid row can use there — the market
    // rejection stays beside the DONE-NOOP reason, exactly like the sibling
    // pre-market verdicts.
    const view = marketLaneView('codex-local', 0, 2, false, ctx);
    const codes = derivedRowCodes(row, 'codex-local', view);
    expect(codes).toContain('target_pr_merged');
    expect(codes).not.toContain('deferred_after_selection');
  });

  it('leaves rows unchanged when no terminal evidence is supplied', () => {
    const [row] = parseReadyMarketRows(READY, null).rows;
    expect(row!.terminalCode ?? null).toBeNull();
    const view = marketLaneView('claude', 0, 2, false, ctx);
    expect(derivedRowCodes(row!, 'claude', view)).toEqual(['deferred_after_selection']);
  });

  it('readyMarketLine resolves the same terminalCode field', () => {
    const row = readyMarketLine(READY.split('\n')[0]!, null, null, null, null, null, null, null, null, null, null, null, noops);
    expect(row !== null && row !== 'invalid' ? row.terminalCode : null).toBe('already_merged');
  });
});

describe('terminal_noop through currentUnfed', () => {
  const row = (job: string, lane: string) => [job, 'phantom', lane, 'work', `/q/prompts/${job}.md`].join('\t');
  const statusWith = (lanes: Record<string, unknown>) => JSON.stringify({ lanes });
  const LANES = {
    claude: { running: 0, target: 2, held: false },
    'codex-personal': { running: 0, target: 2, held: false },
  };

  it('names the DONE-NOOP reason instead of feedable deferred_after_selection', () => {
    const report = currentUnfed(statusWith(LANES), row('RQ-A', 'claude') + '\n', {
      slots: '{}',
      terminalNoops: new Map([['RQ-A', 'target_pr_closed']]),
      nowMs: NOW_MS,
    });
    const claude = report.resources.find(r => r.lane === 'claude')!;
    expect(claude.hintedBlocked?.['target_pr_closed']).toBe(1);
    expect(claude.hintedBlocked?.['deferred_after_selection']).toBeUndefined();
    const personal = report.resources.find(r => r.lane === 'codex-personal')!;
    expect(personal.blocked['target_pr_closed']).toBe(1);
    expect(personal.blocked['deferred_after_selection']).toBeUndefined();
    expect(personal.feedable).toBe(0);
  });
});
