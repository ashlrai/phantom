import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { launchEvent, BETS_LEDGER_SCHEMA, type BetDecision, type BetLedgerEvent } from '../src/core/metrics/bets.js';
import { readBets, type ScoreCycle } from '../src/core/metrics/bets-store.js';
import { syncBetScoring } from '../src/core/metrics/bets-score-sync.js';
import type { LoopReaders } from '../src/core/metrics/loop-collect.js';

const T0 = Date.parse('2026-11-16T12:00:00Z');
const iso = (minutesAgo: number) => new Date(T0 - minutesAgo * 60_000).toISOString();

function launch(id: string, over: Record<string, unknown> = {}): BetLedgerEvent {
  return launchEvent({
    id, hypothesis: 'h', metric: 'merges_per_hour.6h', baseline: 2,
    budget: { maxLaneHours: 4, maxCycles: 3 }, ...over,
  } as Parameters<typeof launchEvent>[0], iso(600));
}

const append = (runs: string, ...events: BetLedgerEvent[]) => {
  mkdirSync(join(runs, 'metrics'), { recursive: true });
  writeFileSync(join(runs, 'metrics', 'bets.jsonl'), events.map((e) => `${JSON.stringify(e)}\n`).join(''), { flag: 'a' });
};

const decision = (id: string, decision: BetDecision['decision']): BetDecision => ({
  id, decision, cycle: 1, reason: `${decision}: r`,
  numbers: { value: null, laneHours: null, merged: 0, jobs: 0, baseline: null, delta: null, moved: false, overBudget: false, maxLaneHours: 4, maxCycles: 3 },
});

const scoreResult = (decisions: BetDecision[], written = true): ScoreCycle => ({ decisions, written, shareFile: null });

const runs = () => mkdtempSync(join(tmpdir(), 'bets-score-sync-'));

describe('syncBetScoring', () => {
  it('skips the expensive cycle when no bet is launched — one ledger read, no collectLoop', async () => {
    const dir = runs();
    // A ledger holding only terminal bets: kept and killed rows fold, nothing waits.
    append(dir, launch('RQ-BET-DONE'),
      { schema: BETS_LEDGER_SCHEMA, event: 'kill', ts: iso(10), id: 'RQ-BET-DONE', reason: 'killed by operator: r' });
    const score = vi.fn(async () => scoreResult([]));
    const res = await syncBetScoring({ runsDir: dir, scoreCycle: score });
    expect(res).toMatchObject({ intact: true, bets: 1, launched: 0, reason: 'no-launched-bets', decisions: 0, appended: 0 });
    expect(score).not.toHaveBeenCalled();
  });

  it('skips cleanly on a missing ledger', async () => {
    const dir = runs();
    const score = vi.fn(async () => scoreResult([]));
    const res = await syncBetScoring({ runsDir: dir, scoreCycle: score });
    expect(res).toMatchObject({ intact: true, bets: 0, launched: 0, reason: 'no-launched-bets' });
    expect(score).not.toHaveBeenCalled();
  });

  it('runs one cycle when a bet is launched and tallies the decisions', async () => {
    const dir = runs();
    append(dir, launch('RQ-BET-A'), launch('RQ-BET-B'), launch('RQ-BET-C'));
    const score = vi.fn(async () => scoreResult([decision('RQ-BET-A', 'hold'), decision('RQ-BET-B', 'kept'), decision('RQ-BET-C', 'killed')]));
    const res = await syncBetScoring({ runsDir: dir, scoreCycle: score });
    expect(res).toMatchObject({ intact: true, bets: 3, launched: 3, decisions: 3, appended: 3, kept: 1, killed: 1, hold: 1 });
    expect(res.reason).toBeUndefined();
    expect(score).toHaveBeenCalledTimes(1);
  });

  it('passes through a cycle skip reason without tallying phantom decisions', async () => {
    const dir = runs();
    append(dir, launch('RQ-BET-A'));
    const res = await syncBetScoring({
      runsDir: dir,
      scoreCycle: async () => ({ decisions: [], written: false, shareFile: null, reason: 'jobs-ledger-unreadable' }),
    });
    expect(res).toMatchObject({ intact: true, bets: 1, launched: 1, decisions: 0, appended: 0, reason: 'jobs-ledger-unreadable' });
  });

  it('counts appended as zero when the cycle reports nothing written', async () => {
    const dir = runs();
    append(dir, launch('RQ-BET-A'));
    const res = await syncBetScoring({ runsDir: dir, scoreCycle: async () => scoreResult([decision('RQ-BET-A', 'hold')], false) });
    expect(res).toMatchObject({ decisions: 1, appended: 0, hold: 1 });
    expect(res.reason).toBeUndefined();
  });

  it('surfaces fold-ignored lines without failing the pass', async () => {
    const dir = runs();
    mkdirSync(join(dir, 'metrics'), { recursive: true });
    writeFileSync(join(dir, 'metrics', 'bets.jsonl'), `${JSON.stringify(launch('RQ-BET-A'))}\nnot json\n{"schema":"other"}\n`);
    const res = await syncBetScoring({ runsDir: dir, scoreCycle: async () => scoreResult([]) });
    expect(res).toMatchObject({ intact: true, bets: 1, launched: 1, ignored: 2 });
  });

  it('degrades without throwing: ledger read failure and score failure', async () => {
    const dir = runs();
    append(dir, launch('RQ-BET-A'));
    expect(await syncBetScoring({ runsDir: dir, readBets: async () => { throw new Error('store down'); } }))
      .toMatchObject({ intact: false, reason: 'ledger-unavailable', appended: 0 });
    expect(await syncBetScoring({ runsDir: dir, scoreCycle: async () => { throw new Error('gh down'); } }))
      .toMatchObject({ intact: true, launched: 1, reason: 'score-failed', decisions: 0, appended: 0 });
  });

  it('passes readers carrying the resolved runs dir to the cycle', async () => {
    const dir = runs();
    append(dir, launch('RQ-BET-A'));
    const box: { readers?: LoopReaders } = {};
    const res = await syncBetScoring({
      runsDir: dir,
      env: {},
      scoreCycle: async (r) => { box.readers = r; return scoreResult([]); },
    });
    expect(res.intact).toBe(true);
    expect(box.readers?.runsDir).toBe(dir);
  });
});

describe('syncBetScoring end to end', () => {
  it('appends real score events through the real store and readers', async () => {
    const dir = runs();
    mkdirSync(join(dir, 'metrics'), { recursive: true });
    // jobs ledger: one bet job launched and finished inside the window.
    const jobs = [
      { event: 'enqueue', job: 'RQ-BET-A', lane: 'claude', tier: 'work', ts: iso(200) },
      { event: 'launch', job: 'RQ-BET-A', lane: 'claude', ts: iso(180) },
      { event: 'finish', job: 'RQ-BET-A', lane: 'claude', wall_s: 7200, ts: iso(60) },
      { event: 'outcome', job: 'RQ-BET-A', lane: 'claude', state: 'MERGED', url: 'https://github.com/ashlrai/phantom/pull/9', ts: iso(30) },
    ].map((r) => JSON.stringify(r)).join('\n');
    const readers: LoopReaders = {
      runsDir: dir, now: () => T0,
      readText: async (path) => {
        const rel = path.slice(dir.length + 1);
        if (rel === 'metrics/jobs.jsonl') return { text: jobs, truncated: false };
        try { return { text: readFileSync(path, 'utf8'), truncated: false }; } catch { return null; }
      },
      gh: async () => null, installed: async () => null, nodes: () => null, peerTasks: async () => null, ncpu: () => 8,
    };
    // Launch through the real store so the ledger is the production shape.
    const { launchBet } = await import('../src/core/metrics/bets-store.js');
    await launchBet(dir, { id: 'RQ-BET-A', hypothesis: 'h', metric: 'merges_per_hour.6h', budget: { maxLaneHours: 1, maxCycles: 1 } }, new Date(T0));

    const res = await syncBetScoring({ runsDir: dir, readers });
    expect(res).toMatchObject({ intact: true, bets: 1, launched: 1, decisions: 1, appended: 1 });
    // The bet's own readBets gate saw the launch; the cycle scored it killed
    // (over the 1-cycle budget with the metric unmoved) and wrote the share file.
    const after = await readBets(dir);
    expect(after.bets[0]?.status).toBe('killed');
    const share = JSON.parse(readFileSync(join(dir, 'metrics', 'bets-share.json'), 'utf8')) as { schema?: string };
    expect(share.schema).toBe('bets.share.v1');

    // A second pass finds no launched bet and skips the cycle entirely.
    const again = await syncBetScoring({ runsDir: dir, readers, scoreCycle: vi.fn(async () => scoreResult([])) });
    expect(again).toMatchObject({ launched: 0, reason: 'no-launched-bets' });
  });

  it('reports jobs-ledger-unreadable end to end and leaves the bet unscored', async () => {
    const dir = runs();
    mkdirSync(join(dir, 'metrics'), { recursive: true });
    const { launchBet } = await import('../src/core/metrics/bets-store.js');
    // maxCycles:1 — before the refusal this bet was killed on cycle 1 over
    // fabricated zero observations while jobs.jsonl could not be read.
    await launchBet(dir, { id: 'RQ-BET-A', hypothesis: 'h', metric: 'merges_per_hour.6h', budget: { maxLaneHours: 1, maxCycles: 1 } }, new Date(T0));
    const readers: LoopReaders = {
      runsDir: dir, now: () => T0,
      readText: async (path) => {
        try { return { text: readFileSync(path, 'utf8'), truncated: false }; } catch { return null; }
      },
      gh: async () => null, installed: async () => null, nodes: () => null, peerTasks: async () => null, ncpu: () => 8,
    };
    // metrics/jobs.jsonl does not exist under dir, so every read misses and
    // collectLoop's jobsText is null.
    const res = await syncBetScoring({ runsDir: dir, readers });
    expect(res).toMatchObject({ intact: true, bets: 1, launched: 1, decisions: 0, appended: 0, reason: 'jobs-ledger-unreadable' });
    const after = await readBets(dir);
    expect(after.bets[0]).toMatchObject({ status: 'launched', cycles: 0 });
  });
});
