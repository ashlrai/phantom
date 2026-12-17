import { afterEach, expect, it } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ciWindowFromRollup,
  parsePrView,
  parsePullRequestUrl,
  readCiBoundaryState,
  scanCiBoundaryLedger,
  syncCiBoundaries,
  CI_BOUNDARY_JOBS_LEDGER_RELATIVE,
  CI_BOUNDARY_SOURCE,
  CI_BOUNDARY_STATE_RELATIVE,
  CI_BOUNDARY_SYNC_SCHEMA,
  CI_BOUNDARY_GH_MISS_LIMIT,
  type CiBoundaryGhRunner,
} from '../src/core/fleet/ci-boundary-sync.js';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

const NOW = Date.parse('2026-11-28T21:00:00Z');
const JOB = 'RQ-TEST-JOB-1';
const PR_URL = 'https://github.com/ashlrai/phantom/pull/42';
const REPO = 'ashlrai/phantom';

const checkRun = (over: Record<string, unknown> = {}) => ({
  __typename: 'CheckRun', name: 'CI', workflowName: 'CI',
  status: 'COMPLETED', conclusion: 'SUCCESS',
  startedAt: '2026-11-28T20:05:00Z', completedAt: '2026-11-28T20:20:00Z',
  ...over,
});

const prView = (nodes: unknown[], over: Record<string, unknown> = {}) => JSON.stringify({
  headRefOid: 'abc123def456', state: 'OPEN', statusCheckRollup: nodes, ...over,
});

const publishRow = (over: Record<string, unknown> = {}) => JSON.stringify({
  job: JOB, event: 'publish', url: PR_URL, ts: '2026-11-28T20:00:00Z', ...over,
});

async function fixture(ledgerLines: string[] = []) {
  const root = await mkdtemp(join(tmpdir(), 'ci-boundary-')); roots.push(root);
  await mkdir(join(root, 'metrics'), { recursive: true });
  if (ledgerLines.length > 0) {
    await writeFile(join(root, CI_BOUNDARY_JOBS_LEDGER_RELATIVE), `${ledgerLines.join('\n')}\n`);
  }
  return root;
}

const ledgerPath = (root: string) => join(root, CI_BOUNDARY_JOBS_LEDGER_RELATIVE);
const statePath = (root: string) => join(root, CI_BOUNDARY_STATE_RELATIVE);
const ledgerRows = async (root: string) =>
  (await readFile(ledgerPath(root), 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>);

function ghSpy(documents: Record<string, string | null>) {
  const calls: string[][] = [];
  const gh: CiBoundaryGhRunner = async (args) => {
    calls.push([...args]);
    const repo = args[args.indexOf('--repo') + 1]!;
    const num = args[2]!;
    return documents[`${repo}#${num}`] ?? null;
  };
  return { gh, calls };
}

// ---------------------------------------------------------------------------
// Pure folds
// ---------------------------------------------------------------------------

it('parses pull-request URLs into refs the readers will join on', () => {
  expect(parsePullRequestUrl(PR_URL)).toEqual({ url: PR_URL, repo: REPO, number: 42 });
  expect(parsePullRequestUrl(`${PR_URL}/`)).not.toBeNull();
  expect(parsePullRequestUrl('https://github.com/ashlrai/phantom/pull/42/files')).toBeNull();
  expect(parsePullRequestUrl('https://gitlab.com/ashlrai/phantom/pull/42')).toBeNull();
  expect(parsePullRequestUrl('https://github.com/ashlrai/phantom/issues/42')).toBeNull();
  expect(parsePullRequestUrl('not a url')).toBeNull();
  expect(parsePullRequestUrl(42)).toBeNull();
  expect(parsePullRequestUrl('https://github.com/a/b/pull/0')).toBeNull();
});

it('folds a CheckRun rollup into the real CI window', () => {
  const window = ciWindowFromRollup([
    checkRun({ name: 'Lint', startedAt: '2026-11-28T20:06:00Z', completedAt: '2026-11-28T20:18:00Z' }),
    checkRun({ name: 'CI', startedAt: '2026-11-28T20:05:00Z', completedAt: '2026-11-28T20:20:00Z' }),
  ]);
  expect(window).toEqual({
    startMs: Date.parse('2026-11-28T20:05:00Z'),
    completeMs: Date.parse('2026-11-28T20:20:00Z'),
    allTerminal: true, checks: 2, pending: 0, green: true,
  });
});

it('keeps pending and StatusContext-only evidence honest', () => {
  // One check still running: start is known, completion is not.
  const running = ciWindowFromRollup([
    checkRun(),
    checkRun({ name: 'Pending', status: 'IN_PROGRESS', completedAt: null }),
  ]);
  expect(running).toMatchObject({ startMs: Date.parse('2026-11-28T20:05:00Z'), completeMs: Date.parse('2026-11-28T20:20:00Z'), allTerminal: false, pending: 1 });
  // A pending StatusContext gates completion even when every CheckRun finished.
  const gated = ciWindowFromRollup([
    checkRun(),
    { __typename: 'StatusContext', context: 'external/ci', state: 'PENDING' },
  ]);
  expect(gated).toMatchObject({ allTerminal: false, pending: 1, green: null });
  // StatusContext-only suites carry no measured boundaries: nothing to stamp.
  const contextsOnly = ciWindowFromRollup([{ __typename: 'StatusContext', context: 'ci', state: 'SUCCESS' }]);
  expect(contextsOnly).toMatchObject({ startMs: null, completeMs: null, allTerminal: true, checks: 1 });
  // Empty and malformed rollups are no evidence.
  expect(ciWindowFromRollup([])).toMatchObject({ allTerminal: false, checks: 0 });
  expect(ciWindowFromRollup('nope')).toBeNull();
  expect(ciWindowFromRollup([null, 7])).toMatchObject({ pending: 2, allTerminal: false });
  expect(ciWindowFromRollup([checkRun({ conclusion: 'FAILURE' })])).toMatchObject({ green: false });
  expect(ciWindowFromRollup([checkRun({ conclusion: null })])).toMatchObject({ green: null });
  expect(ciWindowFromRollup([checkRun({ conclusion: 'SKIPPED' })])).toMatchObject({ green: null });
});

it('parses the gh pr view envelope and rejects malformed documents', () => {
  const view = parsePrView(prView([checkRun()]));
  expect(view).toMatchObject({ head: 'abc123def456', state: 'OPEN' });
  expect(view?.window.startMs).toBe(Date.parse('2026-11-28T20:05:00Z'));
  expect(parsePrView(null)).toBeNull();
  expect(parsePrView('not json')).toBeNull();
  expect(parsePrView(JSON.stringify({ headRefOid: 'x' }))).toBeNull();
});

// ---------------------------------------------------------------------------
// Ledger scan
// ---------------------------------------------------------------------------

it('scans publish and outcome rows for PR candidates and ci dedup sets', () => {
  const text = [
    publishRow(),
    JSON.stringify({ job: JOB, event: 'outcome', state: 'MERGED', url: PR_URL, ts: '2026-11-28T20:30:00Z' }),
    JSON.stringify({ job: 'RQ-OTHER-1', event: 'publish', url: 'https://github.com/ashlrai/locus/pull/7', ts: '2026-11-28T20:31:00Z' }),
    JSON.stringify({ job: JOB, event: 'ci_start', ts: '2026-11-28T20:05:00Z', url: PR_URL }),
    JSON.stringify({ job: JOB, event: 'ci_complete', ts: '2026-11-28T20:20:00Z', url: PR_URL }),
    JSON.stringify({ job: 'RQ-OTHER-1', event: 'ci_start', ts: 'not a date' }),
    // Rows that must not count: non-candidate events, foreign dialects, unsafe ids.
    JSON.stringify({ job: JOB, event: 'git_operation', operation: 'fetch', url: PR_URL }),
    JSON.stringify({ job: 'RQ-BATCH-9', event: 'publish', url: 'https://github.com/ashlrai/phantom/pull/99' }),
    JSON.stringify({ job: 'bad id!', event: 'publish', url: PR_URL }),
    JSON.stringify({ job: 'RQ-NOLAUNCH', event: 'publish', url: PR_URL, launched: false }),
    JSON.stringify({ job: 'RQ-POOL', event: 'publish', url: PR_URL, schema: 'fleet.session-pool.v1' }),
    JSON.stringify({ job: JOB, event: 'publish', url: 'https://example.com/not-github/pull/1' }),
    'not json at all',
  ].join('\n');
  const scan = scanCiBoundaryLedger(text);
  expect(scan.candidates.get(JOB)).toEqual({ url: PR_URL, repo: REPO, number: 42 });
  expect(scan.candidates.get('RQ-OTHER-1')).toEqual({ url: 'https://github.com/ashlrai/locus/pull/7', repo: 'ashlrai/locus', number: 7 });
  expect(scan.candidates.size).toBe(2);
  expect(scan.starts.get(JOB)).toBe(Date.parse('2026-11-28T20:05:00Z'));
  expect(scan.completes.get(JOB)).toBe(Date.parse('2026-11-28T20:20:00Z'));
  expect(scan.starts.get('RQ-OTHER-1')).toBeNull();
  expect(scan.malformed).toBe(1);
});

it('reads state tolerantly and rejects foreign schemas', () => {
  const doc = {
    schema: CI_BOUNDARY_SYNC_SCHEMA,
    jobs: {
      [JOB]: {
        url: PR_URL, repo: REPO, number: 42, head: 'abc',
        start: '2026-11-28T20:05:00.000Z', complete: null,
        ghMisses: 2, dead: false, updated: '2026-11-28T21:00:00.000Z',
      },
      'bad id!': { url: PR_URL, repo: REPO, number: 1, updated: 'x' },
      RQ_BROKEN: { url: '', repo: REPO, number: 1, updated: 'x' },
    },
  };
  const state = readCiBoundaryState(JSON.stringify(doc));
  expect(state.size).toBe(1);
  expect(state.get(JOB)).toMatchObject({ start: '2026-11-28T20:05:00.000Z', ghMisses: 2 });
  expect(readCiBoundaryState(null).size).toBe(0);
  expect(readCiBoundaryState('not json').size).toBe(0);
  expect(readCiBoundaryState(JSON.stringify({ schema: 'other' })).size).toBe(0);
});

// ---------------------------------------------------------------------------
// The sync
// ---------------------------------------------------------------------------

it('stamps ci_start and ci_complete from real check timestamps', async () => {
  const root = await fixture([publishRow()]);
  const { gh, calls } = ghSpy({ [`${REPO}#42`]: prView([checkRun(), checkRun({ name: 'Lint', startedAt: '2026-11-28T20:06:00Z', completedAt: '2026-11-28T20:18:00Z' })]) });
  const res = await syncCiBoundaries({ runsDir: root, gh, now: () => NOW });
  expect(res).toMatchObject({ state: 'ok', ledgerState: 'read', stampedStart: 1, stampedComplete: 1, ghReads: 1 });
  expect(calls).toEqual([['pr', 'view', '42', '--repo', REPO, '--json', 'headRefOid,statusCheckRollup,state']]);
  const rows = await ledgerRows(root);
  expect(rows).toHaveLength(3);
  expect(rows[1]).toMatchObject({
    event: 'ci_start', job: JOB, ts: '2026-11-28T20:05:00.000Z',
    url: PR_URL, repo: REPO, head: 'abc123def456', checks: 2, source: CI_BOUNDARY_SOURCE,
  });
  expect(rows[2]).toMatchObject({
    event: 'ci_complete', job: JOB, ts: '2026-11-28T20:20:00.000Z',
    ci_green: true, ci_wall_ms: 900_000, observed_at: new Date(NOW).toISOString(),
  });
  // State persisted for durable dedup.
  const stateDoc = JSON.parse(await readFile(statePath(root), 'utf8')) as { schema: string; jobs: Record<string, { start: string; complete: string }> };
  expect(stateDoc.schema).toBe(CI_BOUNDARY_SYNC_SCHEMA);
  expect(stateDoc.jobs[JOB]).toMatchObject({ start: '2026-11-28T20:05:00.000Z', complete: '2026-11-28T20:20:00.000Z' });
  // Second pass: both boundaries known — no gh call, no new rows.
  const again = await syncCiBoundaries({ runsDir: root, gh, now: () => NOW + 60_000 });
  expect(again).toMatchObject({ state: 'ok', stampedStart: 0, stampedComplete: 0, settled: 1 });
  expect(calls).toHaveLength(1);
  expect(await ledgerRows(root)).toHaveLength(3);
});

it('stamps only ci_start while the suite is still running', async () => {
  const root = await fixture([publishRow()]);
  const { gh } = ghSpy({
    [`${REPO}#42`]: prView([
      checkRun(),
      checkRun({ name: 'Pending', status: 'IN_PROGRESS', completedAt: null }),
    ]),
  });
  const res = await syncCiBoundaries({ runsDir: root, gh, now: () => NOW });
  expect(res).toMatchObject({ state: 'ok', stampedStart: 1, stampedComplete: 0, pending: 1 });
  const rows = await ledgerRows(root);
  expect(rows.map(r => r['event'])).toEqual(['publish', 'ci_start']);
  // Next pass with the suite finished stamps only the completion.
  const done = ghSpy({ [`${REPO}#42`]: prView([checkRun(), checkRun({ name: 'Pending', status: 'COMPLETED', completedAt: '2026-11-28T20:25:00Z' })]) });
  const res2 = await syncCiBoundaries({ runsDir: root, gh: done.gh, now: () => NOW + 600_000 });
  expect(res2).toMatchObject({ stampedStart: 0, stampedComplete: 1 });
  const events = (await ledgerRows(root)).map(r => r['event']);
  expect(events).toEqual(['publish', 'ci_start', 'ci_complete']);
});

it('stamps nothing when no check has started or the suite is StatusContext-only', async () => {
  const root = await fixture([publishRow()]);
  const empty = ghSpy({ [`${REPO}#42`]: prView([]) });
  const res = await syncCiBoundaries({ runsDir: root, gh: empty.gh, now: () => NOW });
  expect(res).toMatchObject({ stampedStart: 0, stampedComplete: 0, pending: 1 });
  const contexts = ghSpy({ [`${REPO}#42`]: prView([{ __typename: 'StatusContext', context: 'ci', state: 'SUCCESS' }]) });
  const res2 = await syncCiBoundaries({ runsDir: root, gh: contexts.gh, now: () => NOW + 60_000 });
  expect(res2).toMatchObject({ stampedStart: 0, stampedComplete: 0, pending: 1 });
  expect(await ledgerRows(root)).toHaveLength(1);
});

it('never re-stamps when the PR head moves after the first window', async () => {
  const root = await fixture([publishRow()]);
  const first = ghSpy({ [`${REPO}#42`]: prView([checkRun()]) });
  await syncCiBoundaries({ runsDir: root, gh: first.gh, now: () => NOW });
  // New head, different check window — the job is already settled.
  const moved = ghSpy({
    [`${REPO}#42`]: prView([checkRun({ startedAt: '2026-11-28T22:00:00Z', completedAt: '2026-11-28T22:30:00Z' })], { headRefOid: 'newhead999' }),
  });
  const res = await syncCiBoundaries({ runsDir: root, gh: moved.gh, now: () => NOW + 3_600_000 });
  expect(res).toMatchObject({ stampedStart: 0, stampedComplete: 0, settled: 1 });
  expect(moved.calls).toHaveLength(0);
  expect(await ledgerRows(root)).toHaveLength(3);
});

it('dedups against ci rows already in the ledger without calling gh', async () => {
  const root = await fixture([
    publishRow(),
    JSON.stringify({ job: JOB, event: 'ci_start', ts: '2026-11-28T20:05:00Z', url: PR_URL }),
    JSON.stringify({ job: JOB, event: 'ci_complete', ts: '2026-11-28T20:20:00Z', url: PR_URL }),
  ]);
  const { gh, calls } = ghSpy({});
  const res = await syncCiBoundaries({ runsDir: root, gh, now: () => NOW });
  expect(res).toMatchObject({ state: 'ok', stampedStart: 0, stampedComplete: 0, settled: 1, ghReads: 0 });
  expect(calls).toHaveLength(0);
  expect(await ledgerRows(root)).toHaveLength(3);
});

it('keeps completion polling alive through state when the publish row ages out', async () => {
  const root = await fixture([]); // no ledger rows at all
  const stateText = JSON.stringify({
    schema: CI_BOUNDARY_SYNC_SCHEMA,
    jobs: {
      [JOB]: {
        url: PR_URL, repo: REPO, number: 42, head: 'abc123def456',
        start: '2026-11-28T20:05:00.000Z', complete: null,
        ghMisses: 0, dead: false, updated: '2026-11-28T20:30:00.000Z',
      },
    },
  });
  const { gh, calls } = ghSpy({ [`${REPO}#42`]: prView([checkRun()]) });
  const res = await syncCiBoundaries({ runsDir: root, gh, stateText, now: () => NOW });
  expect(res).toMatchObject({ state: 'ok', stampedStart: 0, stampedComplete: 1, ghReads: 1 });
  expect(calls[0]).toEqual(['pr', 'view', '42', '--repo', REPO, '--json', 'headRefOid,statusCheckRollup,state']);
  const rows = await ledgerRows(root);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ event: 'ci_complete', job: JOB, ts: '2026-11-28T20:20:00.000Z', url: PR_URL });
});

it('counts gh misses and retires a candidate at the miss limit', async () => {
  const root = await fixture([publishRow()]);
  const { gh } = ghSpy({}); // every call misses
  const first = await syncCiBoundaries({ runsDir: root, gh, now: () => NOW });
  expect(first).toMatchObject({ ghFailures: 1, ghReads: 1, pending: 1 });
  const stateDoc = JSON.parse(await readFile(statePath(root), 'utf8')) as { jobs: Record<string, { ghMisses: number; dead: boolean }> };
  expect(stateDoc.jobs[JOB]).toMatchObject({ ghMisses: 1, dead: false });
  // Seed near the limit and confirm one more miss retires the candidate.
  const nearLimit = JSON.stringify({
    schema: CI_BOUNDARY_SYNC_SCHEMA,
    jobs: { [JOB]: { url: PR_URL, repo: REPO, number: 42, head: null, start: null, complete: null, ghMisses: CI_BOUNDARY_GH_MISS_LIMIT - 1, dead: false, updated: '2026-11-28T20:30:00.000Z' } },
  });
  const res = await syncCiBoundaries({ runsDir: root, gh, stateText: nearLimit, now: () => NOW + 60_000 });
  expect(res.ghFailures).toBe(1);
  const after = JSON.parse(await readFile(statePath(root), 'utf8')) as { jobs: Record<string, { dead: boolean; ghMisses: number }> };
  expect(after.jobs[JOB]).toMatchObject({ dead: true, ghMisses: CI_BOUNDARY_GH_MISS_LIMIT });
  // Dead candidates are not polled again.
  const settled = await syncCiBoundaries({ runsDir: root, gh, now: () => NOW + 120_000 });
  expect(settled.ghReads).toBe(0);
});

it('blocks all writes when the ledger cannot be read', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ci-boundary-')); roots.push(root);
  // jobs.jsonl as a directory: openLedger reports not-file.
  await mkdir(join(root, 'metrics', 'jobs.jsonl'), { recursive: true });
  const { gh, calls } = ghSpy({ [`${REPO}#42`]: prView([checkRun()]) });
  const res = await syncCiBoundaries({ runsDir: root, gh, now: () => NOW });
  expect(res).toMatchObject({ state: 'ledger-blocked', ledgerState: 'not-file', ghReads: 0 });
  expect(calls).toHaveLength(0);
});

it('degrades an oversized state file to ledger-only dedup and rewrites it bounded', async () => {
  const root = await fixture([publishRow()]);
  const big = JSON.stringify({ schema: CI_BOUNDARY_SYNC_SCHEMA, jobs: {}, pad: 'x'.repeat(1024 * 1024 + 1) });
  await writeFile(statePath(root), big);
  const { gh } = ghSpy({ [`${REPO}#42`]: prView([checkRun()]) });
  const res = await syncCiBoundaries({ runsDir: root, gh, now: () => NOW });
  expect(res).toMatchObject({ state: 'ok', stateFile: 'degraded', stampedStart: 1, stampedComplete: 1 });
  const rewritten = await readFile(statePath(root), 'utf8');
  expect(Buffer.byteLength(rewritten)).toBeLessThan(1024 * 1024);
});

it('retires candidates whose PR closed with an unresolved suite', async () => {
  const root = await fixture([publishRow()]);
  const { gh } = ghSpy({
    [`${REPO}#42`]: prView([checkRun({ status: 'IN_PROGRESS', completedAt: null })], { state: 'CLOSED' }),
  });
  const res = await syncCiBoundaries({ runsDir: root, gh, now: () => NOW });
  expect(res).toMatchObject({ stampedStart: 1, stampedComplete: 0 });
  const stateDoc = JSON.parse(await readFile(statePath(root), 'utf8')) as { jobs: Record<string, { dead: boolean }> };
  expect(stateDoc.jobs[JOB]?.dead).toBe(true);
});

it('reports bounded error text on failed appends and unexpected throws', async () => {
  // A throwing gh runner reaches the catch-all: the pass reports
  // state:'error' with the failure text the pass journal records.
  const root = await fixture([publishRow()]);
  const threw = await syncCiBoundaries({
    runsDir: root,
    gh: async () => { throw new Error('gh exploded'); },
    now: () => NOW,
  });
  expect(threw.state).toBe('error');
  expect(threw.error).toContain('gh exploded');

  // A failed ledger append reports failAppend's own bounded text:
  // ledgerText injects the readable scan while the real ledger path
  // is a directory appendLedgerLine cannot open.
  const appendRoot = await fixture([]);
  await mkdir(join(appendRoot, 'metrics', 'jobs.jsonl'), { recursive: true });
  const { gh } = ghSpy({ [`${REPO}#42`]: prView([checkRun()]) });
  const appendFailed = await syncCiBoundaries({
    runsDir: appendRoot, gh, ledgerText: `${publishRow()}\n`, now: () => NOW,
  });
  expect(appendFailed).toMatchObject({ state: 'error', error: 'jobs ledger append failed', ghReads: 1 });
});
