import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_REVERT_LEDGER_BYTES,
  readRevertOutcomeRecords,
  recordRevertOutcomes,
  revertOutcomesLedgerPath,
  standingRevertKeys,
  validateRevertOutcomeRecord,
} from '../src/core/improve/revert-ledger.js';
import { revertedPrKeys, standingRevertedPrKeys, type RevertOutcomeRecord } from '../src/core/improve/reverted.js';
import { appendLedger, type LedgerEvent, type LedgerRecord, type MetricSpec } from '../src/core/improve/outcomes.js';
import type { PostMergeObservation, PostMergeObservationReadResult } from '../src/core/fleet/post-merge-observations.js';
import type { RouterOutcomeEvidenceRow } from '../src/core/router/outcomes.js';
import { cmdFleetReverts } from '../src/cli/fleet-reverts.js';
import type { ObserveExec } from '../src/core/improve/observe.js';
import type { CloudTaskV1 } from '../src/core/cloud/types.js';

const MERGE = 'a'.repeat(40);
const REVERT = 'c'.repeat(40);
const RELAND = 'd'.repeat(40);
const HEAD_SHA = 'f'.repeat(40);
const MERGED_AT = '2026-10-27T00:00:00.000Z';
const REVERTED_AT = '2026-10-27T10:00:00.000Z';
const plus = (hours: number) => new Date(Date.parse(MERGED_AT) + hours * 3_600_000).toISOString();

const rec = (over: Partial<RevertOutcomeRecord> = {}): RevertOutcomeRecord => ({
  repository: 'ashlrai/phantom',
  number: 5,
  pr: 'ashlrai/phantom#5',
  mergeSha: MERGE,
  mergedAt: MERGED_AT,
  revertedBy: REVERT,
  revertedAt: REVERTED_AT,
  revertLatencyMs: 10 * 3_600_000,
  relandedBy: null,
  ...over,
});

const dirs: string[] = [];
function tmpdirPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'revert-ledger-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('validateRevertOutcomeRecord', () => {
  it('accepts a well-formed record and returns a clean copy', () => {
    const record = rec({ extra: 'dropped' } as Partial<RevertOutcomeRecord>);
    expect(validateRevertOutcomeRecord(record)).toEqual(rec());
  });

  it('rejects pr keys that do not match repository+number and malformed fields', () => {
    expect(() => validateRevertOutcomeRecord(rec({ pr: 'ashlrai/phantom#9' }))).toThrow('PR key');
    expect(() => validateRevertOutcomeRecord(rec({ mergeSha: 'xyz' }))).toThrow('merge commit');
    expect(() => validateRevertOutcomeRecord(rec({ revertedBy: 'notasha' }))).toThrow('revert commit');
    expect(() => validateRevertOutcomeRecord(rec({ relandedBy: 42 as unknown as string }))).toThrow('reland');
    expect(() => validateRevertOutcomeRecord(rec({ mergedAt: 'not a date' }))).toThrow('times');
    expect(() => validateRevertOutcomeRecord(rec({ revertLatencyMs: Number.NaN }))).toThrow('latency');
    expect(() => validateRevertOutcomeRecord(null)).toThrow('object');
  });
});

describe('revertOutcomesLedgerPath', () => {
  it('lives under the isolated ASHLR_HOME improve directory', () => {
    expect(revertOutcomesLedgerPath()).toBe(join(process.env.ASHLR_HOME!, 'improve', 'revert-outcomes.jsonl'));
  });
});

describe('recordRevertOutcomes / readRevertOutcomeRecords', () => {
  it('round-trips records through the append-only ledger', () => {
    const path = join(tmpdirPath(), 'improve', 'revert-outcomes.jsonl');
    const result = recordRevertOutcomes([rec(), rec({ number: 6, pr: 'ashlrai/phantom#6' })], { path, now: new Date(MERGED_AT) });
    expect(result).toMatchObject({ appended: 2, duplicates: 0, path });
    const read = readRevertOutcomeRecords(path);
    expect(read.intact).toBe(true);
    expect(read.records).toEqual([rec(), rec({ number: 6, pr: 'ashlrai/phantom#6' })]);
    expect(readFileSync(path, 'utf8').trim().split('\n')).toHaveLength(2);
  });

  it('skips exact duplicates but appends a reland found by a deeper scan', () => {
    const path = join(tmpdirPath(), 'revert-outcomes.jsonl');
    recordRevertOutcomes([rec()], { path });
    const again = recordRevertOutcomes([rec()], { path });
    expect(again).toMatchObject({ appended: 0, duplicates: 1 });
    // Same PR and revert commit but relandedBy now set: different evidence, must append.
    const relanded = recordRevertOutcomes([rec({ relandedBy: RELAND })], { path });
    expect(relanded).toMatchObject({ appended: 1, duplicates: 0 });
    const read = readRevertOutcomeRecords(path);
    expect(read.records).toHaveLength(2);
    expect(standingRevertKeys(read.records).has('ashlrai/phantom#5')).toBe(false);
  });

  it('dedups within a single batch too', () => {
    const path = join(tmpdirPath(), 'revert-outcomes.jsonl');
    const result = recordRevertOutcomes([rec(), rec()], { path });
    expect(result).toMatchObject({ appended: 1, duplicates: 1 });
  });

  it('reports a missing ledger as an empty intact read', () => {
    const read = readRevertOutcomeRecords(join(tmpdirPath(), 'nope.jsonl'));
    expect(read).toEqual({ records: [], intact: true, reasons: [], state: 'missing' });
  });

  it('keeps the verified prefix and refuses appends after a corrupt line', () => {
    const path = join(tmpdirPath(), 'revert-outcomes.jsonl');
    recordRevertOutcomes([rec()], { path });
    writeFileSync(path, 'not json\n', { flag: 'a' });
    const read = readRevertOutcomeRecords(path);
    expect(read.intact).toBe(false);
    expect(read.reasons[0]).toBe('unreadable-line-2');
    expect(read.records).toHaveLength(1);
    expect(() => recordRevertOutcomes([rec({ number: 7, pr: 'ashlrai/phantom#7' })], { path })).toThrow('not intact');
    // The refused append left the file byte-identical.
    expect(readRevertOutcomeRecords(path).records).toHaveLength(1);
  });

  it('refuses oversized ledgers and invalid record shapes on write', () => {
    const path = join(tmpdirPath(), 'revert-outcomes.jsonl');
    writeFileSync(path, 'x'.repeat(64));
    const read = readRevertOutcomeRecords(path, { maxBytes: 32 });
    expect(read).toMatchObject({ intact: false, reasons: ['ledger-too-large'], records: [] });
    expect(MAX_REVERT_LEDGER_BYTES).toBeGreaterThan(0);
    expect(() => recordRevertOutcomes([rec({ pr: 'wrong#5' })], { path: join(tmpdirPath(), 'ok.jsonl') })).toThrow('PR key');
  });
});

describe('standingRevertKeys', () => {
  it('keeps only PRs whose newest record has no reland', () => {
    const keys = standingRevertKeys([
      rec(),
      rec({ number: 6, pr: 'ashlrai/phantom#6' }),
      rec({ number: 7, pr: 'ashlrai/phantom#7', relandedBy: RELAND }),
      rec({ relandedBy: RELAND }), // later record for #5 clears it
    ]);
    expect([...keys].sort()).toEqual(['ashlrai/phantom#6']);
  });
});

describe('revertedPrKeys with recorded scan detections', () => {
  it('includes git-detected reverts and honours reland clearing', () => {
    const scan = { records: [rec(), rec({ number: 8, pr: 'ashlrai/phantom#8', relandedBy: RELAND })], intact: true, reasons: [], state: 'read' as const };
    const keys = revertedPrKeys([], [], scan);
    expect(keys.has('ashlrai/phantom#5')).toBe(true);
    expect(keys.has('ashlrai/phantom#8')).toBe(false);
  });

  it('contributes nothing when the ledger is not intact', () => {
    const scan = { records: [rec()], intact: false, reasons: ['unreadable-line-1'], state: 'unreadable' as const };
    const keys = revertedPrKeys([], [], scan);
    expect(keys.size).toBe(0);
  });
});

describe('revertedPrKeys task claims vs the scan journal', () => {
  const taskWithRevert = (number: number) => ({
    id: `t${number}`, repo: 'ashlrai/phantom', state: 'merged',
    pr: { number, url: `https://github.com/ashlrai/phantom/pull/${number}`, state: 'merged', draft: false, title: 'x' },
    outcome: { observedAt: 'x', headSha: null, mergeSha: null, ci: null, failedChecks: [], reviewDecision: null, changesRequested: 0, revertedBy: REVERT },
  }) as unknown as CloudTaskV1;

  it('yields a stale task revertedBy to the journal\'s recorded re-land', () => {
    // The task field still says reverted, but the journal's newest record for
    // the same PR resolved the revert as re-landed — the merge held.
    const scan = { records: [rec({ relandedBy: RELAND })], intact: true, reasons: [], state: 'read' as const };
    expect(revertedPrKeys([taskWithRevert(5)], [], scan).has('ashlrai/phantom#5')).toBe(false);
  });

  it('keeps the task claim when the journal never scanned the PR or agrees it stands', () => {
    const uncovered = { records: [rec({ number: 6, pr: 'ashlrai/phantom#6' })], intact: true, reasons: [], state: 'read' as const };
    expect(revertedPrKeys([taskWithRevert(5)], [], uncovered).has('ashlrai/phantom#5')).toBe(true);
    const standing = { records: [rec()], intact: true, reasons: [], state: 'read' as const };
    expect(revertedPrKeys([taskWithRevert(5)], [], standing).has('ashlrai/phantom#5')).toBe(true);
  });

  it('keeps the task claim when the ledger is not intact', () => {
    const scan = { records: [rec({ relandedBy: RELAND })], intact: false, reasons: ['unreadable-line-1'], state: 'unreadable' as const };
    expect(revertedPrKeys([taskWithRevert(5)], [], scan).has('ashlrai/phantom#5')).toBe(true);
  });
});

describe('revertedPrKeys post-merge observation evidence', () => {
  const M_A = '1'.repeat(40);
  const M_B = '2'.repeat(40);
  const metric: MetricSpec = { name: 'gate-ms', direction: 'decrease', runner: { kind: 'npm', script: 'bench:gate' } };
  const ledgerRec = (e: LedgerEvent): LedgerRecord =>
    ({ v: 1, at: '2026-11-01T00:00:00.000Z', prev: '', digest: '', ...e }) as LedgerRecord;
  const proposalRecords = (proposalId: string, pr: number, mergeSha: string): LedgerRecord[] => [
    ledgerRec({ type: 'registered', proposalId, title: `Proposal ${proposalId}`, proposalKind: 'perf', source: { kind: 'deterministic', rule: 'test' }, metric, predictedDelta: null }),
    ledgerRec({ type: 'pr', proposalId, repository: 'ashlrai/phantom', number: pr }),
    ledgerRec({ type: 'observed', proposalId, observation: 'merged', sha: mergeSha }),
  ];
  const obs = (over: Partial<PostMergeObservation> = {}): PostMergeObservation => ({
    schemaVersion: 1, eventId: 'evt-1', observedAt: '2026-11-02T00:00:00.000Z',
    authority: 'observation-only', outcome: 'reverted', basis: 'git-revert-reference',
    confidence: 'deterministic', repo: 'ashlrai/phantom', proposalId: 'p1',
    mergeCommit: M_A, observedHead: '3'.repeat(40), labelBasis: 'post-merge-regression',
    attestation: 'attested', ...over,
  });
  const pmRead = (
    rows: PostMergeObservation[],
    state: PostMergeObservationReadResult['sourceState'] = 'healthy',
  ): PostMergeObservationReadResult => ({
    observations: rows, sourceState: state, sourcePresent: state !== 'missing', complete: true,
    stopReasons: [], filesRead: 1, bytesRead: 0, physicalRows: rows.length, invalidRows: 0,
    conflictingEvents: 0, duplicateRows: 0, supersededRows: 0, limitExceeded: false,
  });
  const emptyScan = { records: [], intact: true, reasons: [], state: 'read' as const };

  it('marks the carrier PR whose merge commit a reverted observation names', () => {
    const records = [
      ...proposalRecords('p1', 5, M_A),
      ...proposalRecords('p2', 6, M_B),
    ];
    const keys = revertedPrKeys([], records, emptyScan, () => pmRead([obs()]));
    expect(keys.has('ashlrai/phantom#5')).toBe(true);
    expect(keys.has('ashlrai/phantom#6')).toBe(false);
  });

  it('ignores regressed and followed-up observations and unmatched commits', () => {
    const records = proposalRecords('p1', 5, M_A);
    const keys = revertedPrKeys([], records, emptyScan, () => pmRead([
      obs({ outcome: 'regressed', basis: 'bisect-first-bad' }),
      obs({ outcome: 'followed-up', basis: 'overlapping-fix', mergeCommit: '4'.repeat(40) }),
      obs({ mergeCommit: '9'.repeat(40) }),
    ]));
    expect(keys.size).toBe(0);
  });

  it('contributes nothing on a degraded or missing ledger or a throwing read', () => {
    const records = proposalRecords('p1', 5, M_A);
    expect(revertedPrKeys([], records, emptyScan, () => pmRead([obs()], 'degraded')).size).toBe(0);
    expect(revertedPrKeys([], records, emptyScan, () => pmRead([], 'missing')).size).toBe(0);
    expect(revertedPrKeys([], records, emptyScan, () => { throw new Error('io'); }).size).toBe(0);
  });
});

describe('revertedPrKeys authority-ledger evidence', () => {
  const emptyScan = { records: [], intact: true, reasons: [], state: 'read' as const };
  const noPostMerge = (): PostMergeObservationReadResult => ({
    observations: [], sourceState: 'healthy', sourcePresent: true, complete: true,
    stopReasons: [], filesRead: 0, bytesRead: 0, physicalRows: 0, invalidRows: 0,
    conflictingEvents: 0, duplicateRows: 0, supersededRows: 0, limitExceeded: false,
  });
  const ev = (kind: string, landingId: string | null, revertsLandingId?: string | null): RouterOutcomeEvidenceRow =>
    ({ kind, at: '2026-11-01T00:00:00.000Z', landingId, ...(revertsLandingId === undefined ? {} : { revertsLandingId }) });
  const MERGE_LANDING = 'ashlrai/phantom#5@aaaaaaaaaaaa';
  const REVERT_LANDING = 'ashlrai/phantom#9@bbbbbbbbbbbb';

  it('marks the PR a landed revert chain names, not the revert PR itself', () => {
    const keys = revertedPrKeys([], [], emptyScan, noPostMerge, () => [
      ev('merge:landed', MERGE_LANDING),
      ev('revert:landed', REVERT_LANDING, MERGE_LANDING),
    ]);
    expect(keys.has('ashlrai/phantom#5')).toBe(true);
    expect(keys.has('ashlrai/phantom#9')).toBe(false);
  });

  it('lowercases the repo the landing id carries, matching prKey form', () => {
    const keys = revertedPrKeys([], [], emptyScan, noPostMerge, () => [
      ev('merge:landed', 'Ashlrai/Phantom#5@aaaaaaaaaaaa'),
      ev('revert:landed', 'ashlrai/phantom#9@bbbbbbbbbbbb', 'Ashlrai/Phantom#5@aaaaaaaaaaaa'),
    ]);
    expect(keys.has('ashlrai/phantom#5')).toBe(true);
  });

  it('ignores reverts of non-merge landings, unchained reverts and unparseable merge ids', () => {
    const keys = revertedPrKeys([], [], emptyScan, noPostMerge, () => [
      ev('merge:landed', MERGE_LANDING),
      ev('revert:landed', REVERT_LANDING),
      ev('revert:landed', 'ashlrai/phantom#8@cccccccccccc', 'gate:would-merge#2@dddddddddddd'),
      ev('revert:landed', 'ashlrai/phantom#7@eeeeeeeeeeee', 'not-a-landing-id'),
      ev('merge:landed', 'malformed'),
    ]);
    expect(keys.size).toBe(0);
  });

  it('contributes nothing on an empty read or a throwing one, and never disturbs the other sources', () => {
    expect(revertedPrKeys([], [], emptyScan, noPostMerge, () => []).size).toBe(0);
    expect(revertedPrKeys([], [], emptyScan, noPostMerge, () => { throw new Error('io'); }).size).toBe(0);
    const scan = { records: [rec()], intact: true, reasons: [], state: 'read' as const };
    const keys = revertedPrKeys([], [], scan, noPostMerge, () => { throw new Error('io'); });
    expect(keys.has('ashlrai/phantom#5')).toBe(true);
  });

  it('reads the live authority ledger as no evidence under an empty home', () => {
    expect(revertedPrKeys([], [], emptyScan, noPostMerge).size).toBe(0);
  });
});

describe('standingRevertedPrKeys', () => {
  const metric: MetricSpec = { name: 'gate-ms', direction: 'decrease', runner: { kind: 'npm', script: 'bench:gate' } };
  const improveFile = (name: string) => join(process.env.ASHLR_HOME!, 'improve', name);
  // Live fixtures land under the suite's relocated ASHLR_HOME; drop them so
  // one test's standing keys never leak into the next read.
  afterEach(() => {
    rmSync(improveFile('outcomes.jsonl'), { recursive: true, force: true });
    rmSync(improveFile('revert-outcomes.jsonl'), { recursive: true, force: true });
  });

  const creditRevertedProposal = (proposalId: string, pr: number) => {
    appendLedger({ type: 'registered', proposalId, title: `Proposal ${proposalId}`, proposalKind: 'perf', source: { kind: 'deterministic', rule: 'test' }, metric, predictedDelta: null });
    appendLedger({ type: 'pr', proposalId, repository: 'ashlrai/phantom', number: pr });
    appendLedger({ type: 'observed', proposalId, observation: 'merged', sha: MERGE });
    appendLedger({ type: 'observed', proposalId, observation: 'reverted', sha: REVERT });
  };

  it('resolves the full union from the live stores, not the scan journal alone', () => {
    // The gap this helper closes: a merge reverted through the outcome
    // ledger — evidence the git-history scan never records — must join
    // the standing set the fleet outcome folds consume.
    creditRevertedProposal('a1b2c3d4e5', 6);
    recordRevertOutcomes([rec()], { now: new Date(MERGED_AT) });
    const keys = standingRevertedPrKeys();
    expect(keys.has('ashlrai/phantom#5')).toBe(true);
    expect(keys.has('ashlrai/phantom#6')).toBe(true);
  });

  it('keeps the surviving sources when one store read throws', () => {
    creditRevertedProposal('a1b2c3d4e5', 6);
    recordRevertOutcomes([rec()], { now: new Date(MERGED_AT) });
    // A directory where the outcome ledger belongs makes readLedger throw —
    // the guarded read contributes nothing while the scan journal still joins.
    rmSync(improveFile('outcomes.jsonl'));
    mkdirSync(improveFile('outcomes.jsonl'));
    const keys = standingRevertedPrKeys();
    expect(keys.has('ashlrai/phantom#5')).toBe(true);
    expect(keys.has('ashlrai/phantom#6')).toBe(false);
  });

  it('passes every injected source through to the union fold', () => {
    const scan = { records: [rec()], intact: true, reasons: [], state: 'read' as const };
    const ledgerRec = (e: LedgerEvent): LedgerRecord =>
      ({ v: 1, at: '2026-11-01T00:00:00.000Z', prev: '', digest: '', ...e }) as LedgerRecord;
    const records = [
      ledgerRec({ type: 'registered', proposalId: 'a1b2c3d4e5', title: 'Proposal', proposalKind: 'perf', source: { kind: 'deterministic', rule: 'test' }, metric, predictedDelta: null }),
      ledgerRec({ type: 'pr', proposalId: 'a1b2c3d4e5', repository: 'ashlrai/phantom', number: 7 }),
      ledgerRec({ type: 'observed', proposalId: 'a1b2c3d4e5', observation: 'merged', sha: MERGE }),
      ledgerRec({ type: 'observed', proposalId: 'a1b2c3d4e5', observation: 'reverted', sha: REVERT }),
    ];
    // A throwing post-merge read and an empty authority read change nothing,
    // matching the guards revertedPrKeys already applies inside the fold.
    const keys = standingRevertedPrKeys([], records, scan, () => { throw new Error('io'); }, () => []);
    expect(keys.has('ashlrai/phantom#5')).toBe(true);
    expect(keys.has('ashlrai/phantom#7')).toBe(true);
  });
});

describe('cmdFleetReverts --record', () => {
  const MERGE_LOG = [
    `${REVERT}\x1f${plus(10)}\x1fRevert "x"\n\nThis reverts commit ${MERGE}.\x1e`,
    `${MERGE}\x1f${MERGED_AT}\x1fx (#5)\x1e`,
  ].join('');
  const exportsJson = JSON.stringify([{
    url: 'https://github.com/ashlrai/phantom/pull/5',
    number: 5,
    mergeCommit: { oid: MERGE },
    mergedAt: MERGED_AT,
  }]);
  const fakeExec: ObserveExec = (_cmd, args) => {
    if (args.includes('-n1')) return `${HEAD_SHA}\x1f${plus(100)}`;
    return MERGE_LOG;
  };

  it('appends detected records through the injected writer and reports counts', async () => {
    const seen: RevertOutcomeRecord[][] = [];
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const code = await cmdFleetReverts(['--repo-dir', '/repo', '--prs', 'prs.json', '--record', '--json'], {
      read: async () => exportsJson,
      exec: fakeExec,
      record: (records) => {
        seen.push([...records]);
        return { appended: records.length, duplicates: 0, path: '/tmp/revert-outcomes.jsonl' };
      },
    });
    expect(code).toBe(0);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toHaveLength(1);
    expect(seen[0]![0]).toMatchObject({ pr: 'ashlrai/phantom#5', revertedBy: REVERT });
    const body = JSON.parse(String(out.mock.calls[0]![0])) as { recorded?: { appended: number } };
    expect(body.recorded).toMatchObject({ appended: 1, duplicates: 0 });
  });

  it('writes nothing without --record and fails loudly when the ledger refuses', async () => {
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    let calls = 0;
    const code = await cmdFleetReverts(['--repo-dir', '/repo', '--prs', 'prs.json', '--record'], {
      read: async () => exportsJson,
      exec: fakeExec,
      record: () => {
        calls += 1;
        throw new Error('Revert outcomes ledger is not intact (unreadable-line-2); refusing to append.');
      },
    });
    expect(calls).toBe(1);
    expect(code).toBe(1);
    expect(String(err.mock.calls.at(-1)![0])).toContain('revert ledger:');
    // Without --record the writer is never invoked.
    calls = 0;
    await cmdFleetReverts(['--repo-dir', '/repo', '--prs', 'prs.json', '--json'], {
      read: async () => exportsJson,
      exec: fakeExec,
      record: () => { calls += 1; return { appended: 0, duplicates: 0, path: 'x' }; },
    });
    expect(calls).toBe(0);
  });
});
