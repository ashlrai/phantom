import * as fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  REVERT_SYNC_GH_LIMIT,
  REVERT_SYNC_LOG_BASE_MS,
  syncRevertOutcomes,
  type RevertSyncDeps,
} from '../src/core/improve/revert-sync.js';
import { type RevertOutcomeRecord } from '../src/core/improve/reverted.js';
import { prKey } from '../src/core/improve/lesson-trial.js';
import { readRevertOutcomeRecords, recordRevertOutcomes } from '../src/core/improve/revert-ledger.js';
import type { ObserveExec } from '../src/core/improve/observe.js';
import type { MirrorStatus } from '../src/core/fleet/mirrors.js';
import type { OutsidePrsGhRunner } from '../src/core/fleet/outside-prs.js';

const NOW = new Date('2026-11-26T00:00:00.000Z');
const NOW_MS = NOW.getTime();
const REPO = 'ashlrai/phantom';
const MIRROR = join('mirrors', 'ashlrai__phantom');
const MERGE = 'a'.repeat(40);
const OTHER_MERGE = 'b'.repeat(40);
const REVERT = 'c'.repeat(40);
const RELAND = 'd'.repeat(40);
const HEAD_SHA = 'f'.repeat(40);
const MERGED_AT = '2026-11-24T00:00:00.000Z'; // 48h before NOW — inside every window
const ago = (hours: number, from = NOW_MS) => new Date(from - hours * 3_600_000).toISOString();
const commit = (sha: string, at: string, body: string) => `${sha}\x1f${at}\x1f${body}\x1e`;

let dir: string;
let mirrorDir: string;
let ledgerPath: string;
beforeEach(() => {
  dir = fs.mkdtempSync(join(tmpdir(), 'phm-revert-sync-'));
  mirrorDir = join(dir, MIRROR);
  fs.mkdirSync(join(mirrorDir, '.git'), { recursive: true });
  ledgerPath = join(dir, 'improve', 'revert-outcomes.jsonl');
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const mirror = (over: Partial<MirrorStatus> = {}): MirrorStatus => ({
  nameWithOwner: REPO, path: mirrorDir, present: true, problem: null, state: null, ...over,
});

const prRow = (over: Record<string, unknown> = {}) => ({
  url: `https://github.com/${REPO}/pull/5`,
  number: 5,
  mergeCommit: { oid: MERGE },
  mergedAt: MERGED_AT,
  ...over,
});

/** gh runner answering --version plus a canned pr-list export; records calls. */
function fakeGh(rows: unknown[] | null, calls?: string[][]): OutsidePrsGhRunner {
  return (cwd, args) => {
    calls?.push([...args]);
    if (args.includes('--version')) return 'gh version 2.0.0';
    if (args[0] === 'pr' && args[1] === 'list') return rows === null ? null : JSON.stringify(rows);
    return null;
  };
}

/** git exec answering the -n1 head probe and the --since history log; records calls. */
function fakeExec(log: string, head: { sha?: string; at?: string } | null = { sha: HEAD_SHA, at: NOW.toISOString() }, calls?: string[][]): ObserveExec {
  return (_cmd, args) => {
    calls?.push(args);
    if (args.includes('-n1')) {
      if (head === null) throw new Error('unknown revision');
      return `${head.sha ?? HEAD_SHA}\x1f${head.at ?? NOW.toISOString()}`;
    }
    if (args.some((a) => a.startsWith('--since='))) return log;
    throw new Error(`unexpected git args: ${args.join(' ')}`);
  };
}

/** A history with PR #5's merge reverted 10h before NOW (38h after merge). */
const revertedLog = [
  commit(REVERT, ago(10), `Revert "x"\n\nThis reverts commit ${MERGE}.`),
  commit(MERGE, MERGED_AT, 'feat (#5)'),
].join('');

const baseDeps = (over: Partial<RevertSyncDeps> = {}): RevertSyncDeps => ({
  mirrors: () => [mirror()],
  gh: fakeGh([prRow()]),
  exec: fakeExec(revertedLog),
  ledgerPath,
  now: () => NOW,
  ...over,
});

const ledgerRecords = () => readRevertOutcomeRecords(ledgerPath).records;
const seedLedger = (records: readonly RevertOutcomeRecord[]) => recordRevertOutcomes(records, { path: ledgerPath, now: NOW });

/** The record the detector derives from revertedLog for prRow() — canonical-equal for dedup. */
const revertRecord = (over: Partial<RevertOutcomeRecord> = {}): RevertOutcomeRecord => ({
  repository: REPO, number: 5, pr: prKey(REPO, 5), mergeSha: MERGE,
  mergedAt: MERGED_AT, revertedBy: REVERT, revertedAt: ago(10),
  revertLatencyMs: 38 * 3_600_000, relandedBy: null, ...over,
});

describe('syncRevertOutcomes', () => {
  it('scans each present mirror and appends detected reverts once', async () => {
    const calls: string[][] = [];
    const first = await syncRevertOutcomes(baseDeps({ exec: fakeExec(revertedLog, undefined, calls) }));
    expect(first.state).toBe('ok');
    expect(first.gh).toBe('available');
    expect(first).toMatchObject({ repos: 1, scanned: 1, skipped: 0, failed: 0, overflow: 0 });
    expect(first.repoResults[0]).toMatchObject({
      repo: REPO, state: 'scanned', gh: 'ok', ref: 'origin/HEAD',
      candidates: 1, records: 1, listed: 1,
    });
    expect(first.repoResults[0]!.head?.sha).toBe(HEAD_SHA);
    expect(first).toMatchObject({ candidates: 1, records: 1, appended: 1, duplicates: 0 });
    expect(ledgerRecords()).toHaveLength(1);
    expect(ledgerRecords()[0]).toMatchObject({ pr: `${REPO}#5`, revertedBy: REVERT, relandedBy: null });
    // The history log ran under a --since bound, not the full ref.
    expect(calls.some((a) => a.some((x) => x.startsWith('--since=')))).toBe(true);

    // Second pass on unchanged evidence: detection repeats, append dedups.
    const second = await syncRevertOutcomes(baseDeps());
    expect(second.records).toBe(1);
    expect(second.appended).toBe(0);
    expect(second.duplicates).toBe(1);
    expect(ledgerRecords()).toHaveLength(1);
  });

  it('windows the gh export to the lookback and drops provably dead merges', async () => {
    const old = '2026-10-01T00:00:00.000Z'; // ~8 weeks back — outside the 7d lookback
    const ghCalls: string[][] = [];
    const res = await syncRevertOutcomes(baseDeps({
      gh: fakeGh([prRow({ mergedAt: old }), prRow({ number: 6, url: `https://github.com/${REPO}/pull/6`, mergeCommit: { oid: OTHER_MERGE } })], ghCalls),
      exec: fakeExec(''),
    }));
    const listCall = ghCalls.find((a) => a[0] === 'pr');
    expect(listCall).toBeDefined();
    expect(listCall!.join(' ')).toContain('merged:>=');
    expect(res.repoResults[0]).toMatchObject({ candidates: 1, records: 0, listed: 2 });
    expect(ledgerRecords()).toHaveLength(0);
  });

  it('keeps ledger-recorded PRs as candidates and resolves a later reland without gh', async () => {
    seedLedger([revertRecord()]);
    const relandLog = [
      commit(RELAND, ago(2), `Revert "revert"\n\nThis reverts commit ${REVERT}.`),
      commit(REVERT, ago(10), `Revert "x"\n\nThis reverts commit ${MERGE}.`),
      commit(MERGE, MERGED_AT, 'feat (#5)'),
    ].join('');
    const res = await syncRevertOutcomes(baseDeps({
      gh: fakeGh(null), // every pr-list call fails — ledger candidates must still scan
      exec: fakeExec(relandLog),
    }));
    expect(res.gh).toBe('available'); // the --version probe still answered
    expect(res.repoResults[0]).toMatchObject({ state: 'scanned', gh: 'failed', candidates: 1, records: 1 });
    const records = ledgerRecords();
    expect(records).toHaveLength(2);
    expect(records[1]).toMatchObject({ pr: `${REPO}#5`, relandedBy: RELAND });
  });

  it('scans ledger candidates with gh fully absent', async () => {
    seedLedger([revertRecord()]);
    const res = await syncRevertOutcomes(baseDeps({ gh: () => null, exec: fakeExec(revertedLog) }));
    expect(res.gh).toBe('missing');
    expect(res.repoResults[0]).toMatchObject({ state: 'scanned', gh: 'unavailable', candidates: 1 });
    // The same revert re-derives; dedup keeps the ledger at the seeded record.
    expect(res.appended).toBe(0);
    expect(res.duplicates).toBe(1);
    expect(ledgerRecords()).toHaveLength(1);
  });

  it('extends the log window back to the oldest recorded revert for reland resolution', async () => {
    // A revert recorded 20 days ago: since must reach before it, not just the 8d base.
    const oldRevertedAt = ago(20 * 24);
    seedLedger([revertRecord({ revertedAt: oldRevertedAt, revertLatencyMs: 46 * 3_600_000 })]);
    const sinceArgs: string[] = [];
    const exec: ObserveExec = (_cmd, args) => {
      if (args.includes('-n1')) return `${HEAD_SHA}\x1f${NOW.toISOString()}`;
      const since = args.find((a) => a.startsWith('--since='));
      if (since) { sinceArgs.push(since); return revertedLog; }
      throw new Error('unexpected git args');
    };
    const res = await syncRevertOutcomes(baseDeps({ gh: fakeGh([]), exec }));
    expect(res.state).toBe('ok');
    expect(sinceArgs).toHaveLength(1);
    const sinceMs = Date.parse(sinceArgs[0]!.slice('--since='.length));
    expect(sinceMs).toBeLessThanOrEqual(Date.parse(oldRevertedAt) - 3_000_000);
    expect(sinceMs).toBeLessThan(NOW_MS - REVERT_SYNC_LOG_BASE_MS);
  });

  it('refuses the whole pass on a non-intact ledger', async () => {
    fs.mkdirSync(join(dir, 'improve'), { recursive: true });
    fs.writeFileSync(ledgerPath, 'not json\n');
    const res = await syncRevertOutcomes(baseDeps());
    expect(res.state).toBe('ledger-unreadable');
    expect(res.reasons.length).toBeGreaterThan(0);
    expect(res.scanned).toBe(0);
    expect(res.appended).toBe(0);
    expect(fs.readFileSync(ledgerPath, 'utf8')).toBe('not json\n');
  });

  it('treats a missing ledger as an empty evidence set and creates it on append', async () => {
    const res = await syncRevertOutcomes(baseDeps());
    expect(res.state).toBe('ok');
    expect(readRevertOutcomeRecords(ledgerPath).state).toBe('read');
    expect(ledgerRecords()).toHaveLength(1);
  });

  it('skips mirrors without a git dir, unresolvable refs and stale heads', async () => {
    const bareDir = join(dir, 'bare');
    fs.mkdirSync(bareDir, { recursive: true }); // no .git
    const staleDir = join(dir, 'stale');
    fs.mkdirSync(join(staleDir, '.git'), { recursive: true });
    const deadDir = join(dir, 'dead');
    fs.mkdirSync(join(deadDir, '.git'), { recursive: true });
    const exec: ObserveExec = (cmd, args, cwd) => {
      if (cwd === deadDir) throw new Error('not a git repository');
      if (args.includes('-n1')) {
        const at = cwd === staleDir ? ago(10 * 24) : NOW.toISOString();
        return `${HEAD_SHA}\x1f${at}`;
      }
      if (args.some((a) => a.startsWith('--since='))) return '';
      throw new Error(`unexpected git args: ${args.join(' ')}`);
    };
    const res = await syncRevertOutcomes(baseDeps({
      mirrors: () => [
        mirror({ nameWithOwner: 'ashlrai/bare', path: bareDir }),
        mirror({ nameWithOwner: 'ashlrai/stale', path: staleDir }),
        mirror({ nameWithOwner: 'ashlrai/dead', path: deadDir }),
        mirror(),
      ],
      gh: fakeGh([]),
      exec,
    }));
    expect(res.repoResults.map((r) => `${r.state}:${r.reason ?? '-'}`)).toEqual([
      'skipped:no-git-dir', 'skipped:stale-head', 'failed:no-ref', 'scanned:-',
    ]);
    expect(res).toMatchObject({ repos: 4, scanned: 1, skipped: 2, failed: 1 });
  });

  it('fails a repo whose git log fails but keeps scanning the others', async () => {
    const otherDir = join(dir, 'other');
    fs.mkdirSync(join(otherDir, '.git'), { recursive: true });
    let logCalls = 0;
    const exec: ObserveExec = (_cmd, args) => {
      if (args.includes('-n1')) return `${HEAD_SHA}\x1f${NOW.toISOString()}`;
      logCalls += 1;
      if (logCalls === 1) throw new Error('fatal: bad object');
      return revertedLog;
    };
    const res = await syncRevertOutcomes(baseDeps({
      mirrors: () => [mirror(), mirror({ nameWithOwner: 'ashlrai/other', path: otherDir })],
      gh: (cwd, args) => {
        if (args.includes('--version')) return 'gh version 2.0.0';
        if (cwd === otherDir) return JSON.stringify([prRow({ url: 'https://github.com/ashlrai/other/pull/9', number: 9, mergeCommit: { oid: OTHER_MERGE } })]);
        return JSON.stringify([prRow()]);
      },
      exec,
    }));
    expect(res.repoResults.map((r) => r.state)).toEqual(['failed', 'scanned']);
    expect(res.repoResults[0]).toMatchObject({ reason: 'log-failed' });
    // The other repo's candidate merge sha is not in the fixture log — its
    // scan ran and honestly found nothing; the pass still completes.
    expect(res.state).toBe('ok');
    expect(res).toMatchObject({ failed: 1, scanned: 1 });
  });

  it('caps mirrors per pass and counts the overflow', async () => {
    const mirrors = [1, 2, 3].map((i) => {
      const p = join(dir, `m${i}`);
      fs.mkdirSync(join(p, '.git'), { recursive: true });
      return mirror({ nameWithOwner: `ashlrai/m${i}`, path: p });
    });
    const res = await syncRevertOutcomes(baseDeps({ mirrors: () => mirrors, gh: fakeGh([]), maxRepos: 2 }));
    expect(res.repos).toBe(3);
    expect(res.scanned).toBe(2);
    expect(res.overflow).toBe(1);
    expect(res.repoResults).toHaveLength(2);
  });

  it('reports append-failed when the ledger write refuses', async () => {
    const res = await syncRevertOutcomes(baseDeps({
      record: () => { throw new Error('Revert outcomes ledger is not intact'); },
    }));
    expect(res.state).toBe('ok');
    expect(res.reason).toBe('append-failed');
    expect(res.records).toBe(1);
    expect(res.appended).toBe(0);
  });

  it('reports source-unavailable when the ledger read throws', async () => {
    const res = await syncRevertOutcomes(baseDeps({
      ledger: () => { throw new Error('boom'); },
    }));
    expect(res.state).toBe('source-unavailable');
    expect(res.scanned).toBe(0);
  });

  it('reports source-unavailable when mirror enumeration throws', async () => {
    const res = await syncRevertOutcomes(baseDeps({
      mirrors: () => { throw new Error('boom'); },
    }));
    expect(res.state).toBe('source-unavailable');
  });

  it('marks hitLimit when the gh export reaches the row cap', async () => {
    const rows = Array.from({ length: REVERT_SYNC_GH_LIMIT }, (_, i) => prRow({
      number: 100 + i, url: `https://github.com/${REPO}/pull/${100 + i}`, mergeCommit: { oid: MERGE },
    }));
    const res = await syncRevertOutcomes(baseDeps({ gh: fakeGh(rows), exec: fakeExec('') }));
    expect(res.repoResults[0]).toMatchObject({ hitLimit: true, listed: REVERT_SYNC_GH_LIMIT });
  });
});
