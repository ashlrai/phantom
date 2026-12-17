import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendCiBaselinePass,
  appendCiBaselinePassError,
  ciBaselinePassJournalPath,
  ciBaselinePassSignals,
  ciBaselineSignalSlug,
  CI_BASELINE_PASS_JOURNAL_RELATIVE,
  type CiBaselinePassInput,
} from '../src/core/improve/ci-baseline-pass-journal.js';
import { ciBaselinePassBacklogItems } from '../src/core/improve/ci-baseline-pass-backlog.js';

let dir = '';
let journalPath = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'phm-ci-baseline-pass-'));
  journalPath = join(dir, 'metrics', 'improve-ci-baseline.jsonl');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function pass(over: Partial<CiBaselinePassInput> = {}): CiBaselinePassInput {
  return {
    repo: 'ashlrai/phantom',
    report: {
      groups: [],
      freshness: [],
      master: { known: true },
    },
    ...over,
  };
}

function group(testId: string, over: Record<string, unknown> = {}) {
  return { testId, classification: 'shared-baseline', master: 'fail', unaffectedPrs: [11, 12], prs: [11], ...over };
}

async function rows(): Promise<Array<Record<string, unknown>>> {
  return (await readFile(journalPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
}

async function writeRows(entries: Array<Record<string, unknown>>): Promise<void> {
  await mkdir(join(dir, 'metrics'), { recursive: true });
  await writeFile(journalPath, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
}

function journalRow(at: string, signals: string[], over: Record<string, unknown> = {}) {
  return {
    v: 1, at, repo: 'ashlrai/phantom', state: signals.includes('pass-error') ? 'error' : signals.length ? 'degraded' : 'ok',
    signals, detail: `groups=3 shared=1 top=test/x.test.ts`, groups: 3, sharedBaseline: 1, masterFail: 1,
    prsUnknown: 0, masterKnown: 1, queued: null, applied: null, ...over,
  };
}

describe('appendCiBaselinePass', () => {
  it('journals a clean analysis as an ok row with tallies', async () => {
    appendCiBaselinePass(pass({ queued: ['RQ-CIBASE-1'], applied: [{ pr: 3, state: 'updated' }] }), { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', repo: 'ashlrai/phantom', state: 'ok',
      signals: [], groups: 0, sharedBaseline: 0, masterFail: 0, prsUnknown: 0, masterKnown: 1,
      queued: 1, applied: 1,
    });
    expect(row!['detail']).toContain('groups=0');
    expect(row!['detail']).toContain('queued=1');
  });

  it('leaves unrequested action tallies null — unknown, never zeroed', async () => {
    appendCiBaselinePass(pass(), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', queued: null, applied: null });
    expect(row!['detail']).toContain('queued=?');
  });

  it('signals each unresolved shared-baseline group and each shadow class', async () => {
    appendCiBaselinePass(pass({
      report: {
        groups: [
          group('test/a.test.ts > suite > case one'),
          group('test/b.test.ts > suite > case two', { master: 'pass' }),
          group('test/c.test.ts > suite > case three', { classification: 'probable-flake' }),
        ],
        freshness: [{ state: 'unknown' }, { state: 'fresh' }],
        master: { known: false },
      },
      repairShadow: { candidates: [{ repairClass: 'refresh-generated-docs' }, { repairClass: 'refresh-generated-docs' }, { repairClass: 'refresh-generated-adapters' }] },
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', groups: 3, sharedBaseline: 2, masterFail: 1, prsUnknown: 1, masterKnown: 0 });
    // master.known false emits the pass-level master-unproven cell first;
    // master 'pass' and probable-flake groups emit no bg- signal; shadow classes dedupe.
    expect(row!['signals']).toEqual(['master-unproven', 'bg-test-a-test-ts-suite-case-one', 'shadow-refresh-generated-docs', 'shadow-refresh-generated-adapters']);
    expect(row!['detail']).toContain('top=test/a.test.ts');
  });

  it('signals degraded evidence reads, all-unknown freshness and records the tally', async () => {
    appendCiBaselinePass(pass({
      report: {
        groups: [],
        freshness: [{ state: 'unknown' }, { state: 'unknown' }],
        master: { known: true },
        degradedReads: { runsLists: 2, jobLogs: 5, masterRef: 0, failureLogs: 1 },
      },
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', degradedReads: 8 });
    expect(row!['signals']).toEqual(['evidence-degraded', 'prs-unverified']);
    expect(row!['detail']).toContain('degReads=8');
    expect(row!['detail']).toContain('degRuns=2');
    expect(row!['detail']).toContain('degLogs=5');
    expect(row!['detail']).toContain('degParse=1');
    expect(row!['detail']).not.toContain('degRef=');
  });

  it('keeps partial freshness and absent degradedReads unreported — unknown, never zeroed', async () => {
    appendCiBaselinePass(pass({
      report: {
        groups: [],
        freshness: [{ state: 'unknown' }, { state: 'fresh' }],
        master: { known: true },
      },
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', degradedReads: null });
    expect(row!['signals']).toEqual([]);
    expect(row!['detail']).toContain('degReads=?');
    expect(row!['detail']).not.toContain('degRuns=');
  });

  it('journals measured-zero degraded reads distinctly from unreported', async () => {
    appendCiBaselinePass(pass({
      report: {
        groups: [], freshness: [{ state: 'fresh' }], master: { known: true },
        degradedReads: { runsLists: 0, jobLogs: 0, masterRef: 0, failureLogs: 0 },
      },
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', degradedReads: 0 });
    expect(row!['detail']).toContain('degReads=0');
  });

  it('caps group and shadow signals while tallies keep the true counts', async () => {
    const groups = Array.from({ length: 8 }, (_, i) => group(`test/g${i}.test.ts > s > c`));
    const candidates = Array.from({ length: 5 }, (_, i) => ({ repairClass: `class-${i}` }));
    appendCiBaselinePass(pass({
      report: { groups, freshness: [], master: { known: true } },
      repairShadow: { candidates },
    }), { journalPath });
    const [row] = await rows();
    const signals = row!['signals'] as string[];
    expect(signals.length).toBe(8);
    expect(signals.filter((s) => s.startsWith('bg-')).length).toBe(5);
    expect(signals.filter((s) => s.startsWith('shadow-')).length).toBe(3);
    expect(row).toMatchObject({ sharedBaseline: 8 });
  });

  it('journals a thrown pass as an error row with null tallies', async () => {
    appendCiBaselinePassError('ashlrai/phantom', 'gh api failed: timeout', { journalPath, now: new Date('2026-12-01T11:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      state: 'error', signals: ['pass-error'], repo: 'ashlrai/phantom',
      groups: null, sharedBaseline: null, masterFail: null, prsUnknown: null,
      masterKnown: null, queued: null, applied: null,
    });
    expect(row!['detail']).toContain('gh api failed');
  });

  it('signals pr-evidence-blind when the open-PR list read failed — tallies stay empty', async () => {
    appendCiBaselinePass(pass({
      report: {
        groups: [], freshness: [], master: { known: true },
        errors: ['open PRs unreadable'],
      },
    }), { journalPath });
    const [row] = await rows();
    // The pass completed and measured nothing PR-side: prsUnknown reads 0
    // because freshness is empty, not because every PR proved fresh — the
    // blindness is exactly what the tallies cannot show.
    expect(row).toMatchObject({ state: 'degraded', signals: ['pr-evidence-blind'], groups: 0, prsUnknown: 0, masterKnown: 1 });
  });
});

describe('ciBaselineSignalSlug / ciBaselinePassSignals', () => {
  it('slugs testIds into bounded signal-safe keys', () => {
    expect(ciBaselineSignalSlug('Test/Foo Bar.Baz > Suite (v2)')).toBe('test-foo-bar-baz-suite-v2');
    expect(ciBaselineSignalSlug('')).toBe('unknown');
    expect(ciBaselineSignalSlug('!!!')).toBe('unknown');
    expect(ciBaselineSignalSlug('a'.repeat(200))).toHaveLength(48);
  });

  it('returns no signals for a clean report', () => {
    expect(ciBaselinePassSignals(pass())).toEqual([]);
  });

  it('signals pr-evidence-blind on either blindness error and ranks it first', () => {
    expect(ciBaselinePassSignals(pass({
      report: { groups: [], freshness: [], master: { known: true }, errors: ['open PRs unreadable'] },
    }))).toEqual(['pr-evidence-blind']);
    expect(ciBaselinePassSignals(pass({
      report: { groups: [], freshness: [], master: { known: true }, errors: ['invalid PR list'] },
    }))).toEqual(['pr-evidence-blind']);
    // Blindness leads the signal list even beside group and shadow signals.
    expect(ciBaselinePassSignals(pass({
      report: {
        groups: [group('test/a.test.ts > s > c')],
        freshness: [], master: { known: true },
        errors: ['open PRs unreadable', 'PR list capped at 100'],
      },
      repairShadow: { candidates: [{ repairClass: 'refresh-generated-docs' }] },
    }))).toEqual(['pr-evidence-blind', 'bg-test-a-test-ts-s-c', 'shadow-refresh-generated-docs']);
  });

  it('does not signal pr-evidence-blind for bounded or unrelated errors', () => {
    // 'PR list capped at 100' is a designed bound on partial evidence.
    expect(ciBaselinePassSignals(pass({
      report: { groups: [], freshness: [], master: { known: true }, errors: ['PR list capped at 100'] },
    }))).toEqual([]);
    // Absent errors read as no recorded errors — never a guess.
    expect(ciBaselinePassSignals(pass({
      report: { groups: [], freshness: [], master: { known: true }, errors: [] },
    }))).toEqual([]);
  });
});

describe('ciBaselinePassJournalPath', () => {
  it('resolves under the runs dir metrics folder', () => {
    expect(ciBaselinePassJournalPath('/tmp/runs')).toBe(join('/tmp/runs', CI_BASELINE_PASS_JOURNAL_RELATIVE));
  });
});

describe('ciBaselinePassBacklogItems', () => {
  // journalPath is assigned in beforeEach — resolve it lazily per call.
  const opts = () => ({ repo: 'ashlrai/phantom', journalPath, now: new Date('2026-12-10T00:00:00.000Z') });

  it('returns no items for a missing journal', async () => {
    expect(await ciBaselinePassBacklogItems(opts())).toEqual([]);
  });

  it('returns no items for a non-fleet repository', async () => {
    expect(await ciBaselinePassBacklogItems({ ...opts(), repo: 'other/repo' })).toEqual([]);
  });

  it('emits the degraded-source item when the journal is not a file', async () => {
    await mkdir(journalPath, { recursive: true });
    const items = await ciBaselinePassBacklogItems(opts());
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ area: 'improve-ci-baseline', priority: 3 });
    expect(items[0]!.title).toContain('cannot be read');
  });

  it('emits one item for a signal recurring across days inside the window', async () => {
    await writeRows([
      journalRow('2026-12-08T10:00:00.000Z', ['bg-test-a-test-ts-suite-case-one']),
      journalRow('2026-12-09T10:00:00.000Z', ['bg-test-a-test-ts-suite-case-one']),
      journalRow('2026-12-09T22:00:00.000Z', ['bg-test-a-test-ts-suite-case-one']),
    ]);
    const items = await ciBaselinePassBacklogItems(opts());
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('test-a-test-ts-suite-case-one');
    expect(items[0]!.prompt).toContain('bg-test-a-test-ts-suite-case-one');
    expect(items[0]!.prompt).toContain('phm ci baseline');
  });

  it('derives master-unproven from recurring masterKnown=0 tallies — no writer key needed', async () => {
    await writeRows([
      journalRow('2026-12-08T10:00:00.000Z', [], { masterKnown: 0 }),
      journalRow('2026-12-09T10:00:00.000Z', [], { masterKnown: 0 }),
      journalRow('2026-12-09T22:00:00.000Z', [], { masterKnown: 0 }),
    ]);
    const items = await ciBaselinePassBacklogItems(opts());
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('cannot prove master');
    expect(items[0]!.prompt).toContain('master-unproven');
    expect(items[0]!.prompt).toContain('masterKnown');
    expect(items[0]!.prompt).toContain('parseBaselineFailures');
  });

  it('clears master-unproven when a later completed analysis proves master', async () => {
    await writeRows([
      journalRow('2026-12-08T10:00:00.000Z', [], { masterKnown: 0 }),
      journalRow('2026-12-09T10:00:00.000Z', [], { masterKnown: 0 }),
      journalRow('2026-12-09T12:00:00.000Z', [], { masterKnown: 0 }),
      journalRow('2026-12-09T18:00:00.000Z', []),
    ]);
    expect(await ciBaselinePassBacklogItems(opts())).toEqual([]);
  });

  it('never derives master-unproven from error rows, even when a tally is present', async () => {
    const errorRow = (at: string) => journalRow(at, ['pass-error'], {
      state: 'error', groups: null, sharedBaseline: null, masterFail: null,
      prsUnknown: null, masterKnown: 0, queued: null, applied: null,
    });
    await writeRows([
      errorRow('2026-12-08T10:00:00.000Z'),
      errorRow('2026-12-09T10:00:00.000Z'),
      errorRow('2026-12-09T12:00:00.000Z'),
    ]);
    const items = await ciBaselinePassBacklogItems(opts());
    // Only the pass-error cell may emit; master-unproven must not appear
    // as the recorded signal (the shared prompt template names every
    // signal kind, so assert on the cell's own identity instead).
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('failing before reporting');
    expect(items[0]!.prompt).toContain("keeps recording 'pass-error'");
    expect(items[0]!.prompt).not.toContain("keeps recording 'master-unproven'");
  });

  it('does not derive master-unproven from unmeasured (null) masterKnown tallies', async () => {
    await writeRows([
      journalRow('2026-12-08T10:00:00.000Z', [], { masterKnown: null }),
      journalRow('2026-12-09T10:00:00.000Z', [], { masterKnown: null }),
      journalRow('2026-12-09T12:00:00.000Z', [], { masterKnown: null }),
    ]);
    expect(await ciBaselinePassBacklogItems(opts())).toEqual([]);
  });

  it('folds master-unproven alongside writer signals on the same rows', async () => {
    await writeRows([
      journalRow('2026-12-08T10:00:00.000Z', ['bg-test-a-test-ts-suite-case-one'], { masterKnown: 0 }),
      journalRow('2026-12-09T10:00:00.000Z', ['bg-test-a-test-ts-suite-case-one'], { masterKnown: 0 }),
      journalRow('2026-12-09T12:00:00.000Z', ['bg-test-a-test-ts-suite-case-one'], { masterKnown: 0 }),
    ]);
    const items = await ciBaselinePassBacklogItems(opts());
    expect(items).toHaveLength(2);
    const titles = items.map((item) => item.title).join(' | ');
    expect(titles).toContain('test-a-test-ts-suite-case-one');
    expect(titles).toContain('cannot prove master');
  });

  it('emits a titled item for a recurring evidence-degraded signal', async () => {
    await writeRows([
      journalRow('2026-12-08T10:00:00.000Z', ['evidence-degraded'], { detail: 'groups=0 shared=0 masterFail=0 prsUnknown=2 masterKnown=1 degReads=3 degRuns=1 degLogs=2 queued=? applied=?' }),
      journalRow('2026-12-09T10:00:00.000Z', ['evidence-degraded'], { detail: 'groups=0 shared=0 masterFail=0 prsUnknown=2 masterKnown=1 degReads=4 degRuns=1 degLogs=3 queued=? applied=?' }),
      journalRow('2026-12-09T22:00:00.000Z', ['evidence-degraded'], { detail: 'groups=0 shared=0 masterFail=0 prsUnknown=2 masterKnown=1 degReads=5 degRuns=2 degLogs=3 queued=? applied=?' }),
    ]);
    const items = await ciBaselinePassBacklogItems(opts());
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('evidence reads');
    expect(items[0]!.prompt).toContain('evidence-degraded');
    expect(items[0]!.prompt).toContain('degReads=3');
  });

  it('suppresses a cell a later completed analysis cleared', async () => {
    await writeRows([
      journalRow('2026-12-08T10:00:00.000Z', ['bg-test-a-test-ts-suite-case-one']),
      journalRow('2026-12-09T10:00:00.000Z', ['bg-test-a-test-ts-suite-case-one']),
      journalRow('2026-12-09T12:00:00.000Z', ['bg-test-a-test-ts-suite-case-one']),
      journalRow('2026-12-09T18:00:00.000Z', ['bg-other-group']),
    ]);
    // bg-test-a cleared by the last row (a completed analysis omitting it);
    // bg-other-group has only one sighting — below the bars.
    expect(await ciBaselinePassBacklogItems(opts())).toEqual([]);
  });

  it('does not let an error row clear other signals', async () => {
    await writeRows([
      journalRow('2026-12-08T10:00:00.000Z', ['bg-test-a-test-ts-suite-case-one']),
      journalRow('2026-12-09T10:00:00.000Z', ['bg-test-a-test-ts-suite-case-one']),
      journalRow('2026-12-09T12:00:00.000Z', ['bg-test-a-test-ts-suite-case-one']),
      journalRow('2026-12-09T18:00:00.000Z', ['pass-error'], { state: 'error', groups: null, sharedBaseline: null, masterFail: null, prsUnknown: null, masterKnown: null, queued: null, applied: null }),
    ]);
    const items = await ciBaselinePassBacklogItems(opts());
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('test-a-test-ts-suite-case-one');
  });

  it('emits a pass-error item for a recurring error streak and suppresses it after a success', async () => {
    await writeRows([
      journalRow('2026-12-08T10:00:00.000Z', ['pass-error'], { state: 'error', groups: null, sharedBaseline: null, masterFail: null, prsUnknown: null, masterKnown: null, queued: null, applied: null, detail: 'boom' }),
      journalRow('2026-12-09T10:00:00.000Z', ['pass-error'], { state: 'error', groups: null, sharedBaseline: null, masterFail: null, prsUnknown: null, masterKnown: null, queued: null, applied: null, detail: 'boom' }),
      journalRow('2026-12-09T12:00:00.000Z', ['pass-error'], { state: 'error', groups: null, sharedBaseline: null, masterFail: null, prsUnknown: null, masterKnown: null, queued: null, applied: null, detail: 'boom' }),
      journalRow('2026-12-09T18:00:00.000Z', []),
    ]);
    expect(await ciBaselinePassBacklogItems(opts())).toEqual([]);
  });

  it('emits a pr-evidence-blind item for recurring blind analyses and clears on recovery', async () => {
    await writeRows([
      journalRow('2026-12-08T10:00:00.000Z', ['pr-evidence-blind']),
      journalRow('2026-12-09T10:00:00.000Z', ['pr-evidence-blind']),
      journalRow('2026-12-09T22:00:00.000Z', ['pr-evidence-blind']),
    ]);
    const items = await ciBaselinePassBacklogItems(opts());
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('cannot read open PRs');
    expect(items[0]!.prompt).toContain('pr-evidence-blind');
    expect(items[0]!.prompt).toContain('open PRs unreadable');
    expect(items[0]!.prompt).toContain('report.errors');
    // A later completed analysis that read the PR list clears the cell.
    await writeRows([
      journalRow('2026-12-08T10:00:00.000Z', ['pr-evidence-blind']),
      journalRow('2026-12-09T10:00:00.000Z', ['pr-evidence-blind']),
      journalRow('2026-12-09T22:00:00.000Z', ['pr-evidence-blind']),
      journalRow('2026-12-09T23:00:00.000Z', []),
    ]);
    expect(await ciBaselinePassBacklogItems(opts())).toEqual([]);
  });

  it('ignores rows recorded for other repositories', async () => {
    await writeRows([
      journalRow('2026-12-08T10:00:00.000Z', ['bg-x'], { repo: 'other/repo' }),
      journalRow('2026-12-09T10:00:00.000Z', ['bg-x'], { repo: 'other/repo' }),
      journalRow('2026-12-09T12:00:00.000Z', ['bg-x'], { repo: 'other/repo' }),
    ]);
    expect(await ciBaselinePassBacklogItems(opts())).toEqual([]);
  });

  it('skips malformed rows and rows outside the window', async () => {
    await writeRows([
      { garbage: true },
      journalRow('2026-01-01T00:00:00.000Z', ['bg-old-group']),
      journalRow('2026-12-08T10:00:00.000Z', ['bg-new-group']),
      journalRow('2026-12-09T10:00:00.000Z', ['bg-new-group']),
      journalRow('2026-11-01T10:00:00.000Z', ['bg-new-group']),
    ]);
    // bg-new-group: 2 in-window sightings on 2 days — below MIN_PASSES.
    expect(await ciBaselinePassBacklogItems(opts())).toEqual([]);
  });
});
