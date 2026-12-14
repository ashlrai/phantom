/**
 * improve-proposal-pr-states — the draft-proposal loop's outcome
 * journal: opened proposal PRs (proposal-prs.jsonl) joined to the
 * scheduled GitHub state reads (proposal-pr-states.jsonl) that
 * syncProposalPrStates appends on the hourly improve tick, the pass
 * rows appendProposalPrSyncPass journals, and the fold
 * `phm improve outcomes` reports. Hermetic: every journal path is a
 * temp file, stateOf is injected — no gh, no real home.
 */
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendProposalPr } from '../src/core/improve/loop.js';
import {
  appendProposalPrState,
  latestProposalPrStates,
  proposalPrOpenedState,
  proposalPrOutcomeReport,
  proposalPrStatesJournalPath,
  readProposalPrStates,
  PROPOSAL_PR_STATES_JOURNAL_MAX_BYTES,
} from '../src/core/improve/proposal-pr-states.js';
import { syncProposalPrStates } from '../src/core/improve/proposal-pr-sync.js';
import { appendProposalPrSyncPass, appendScheduledSyncPassError } from '../src/core/improve/scheduled-sync-pass-journal.js';
import { cmdImprove } from '../src/cli/improve.js';

let dir: string;
let opened: string;
let states: string;
const ID1 = '0123456789';
const ID2 = 'aaaaaaaaaa';
const ID3 = 'bbbbbbbbbb';
const URL1 = 'https://github.com/ashlrai/phantom/pull/101';
const URL2 = 'https://github.com/ashlrai/phantom/pull/102';
const URL3 = 'https://github.com/ashlrai/phantom/pull/103';

const openPr = (proposalId: string, url: string, kind: string | null = null, at?: Date) =>
  appendProposalPr({ proposalId, url, title: `Proposal ${proposalId}`, kind }, { journalPath: opened, now: at });
const stateRow = (proposalId: string, url: string, state: 'open' | 'merged' | 'closed', at?: Date) =>
  appendProposalPrState({ proposalId, url, state }, { journalPath: states, now: at });

beforeEach(() => {
  dir = fs.mkdtempSync(join(tmpdir(), 'phm-proposal-pr-states-'));
  opened = join(dir, 'proposal-prs.jsonl');
  states = join(dir, 'proposal-pr-states.jsonl');
});
afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.ASHLR_HOME;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('proposal PR state journal', () => {
  it('appends a validated row and reads it back oldest-first', async () => {
    expect(await stateRow(ID1, URL1, 'merged')).toBe(true);
    const read = await readProposalPrStates({ journalPath: states });
    expect(read.state).toBe('read');
    expect(read.records).toHaveLength(1);
    expect(read.records[0]).toMatchObject({
      v: 1, proposalId: ID1, repo: 'ashlrai/phantom', number: 101, url: URL1, state: 'merged',
    });
    expect(read.malformed).toBe(0);
    expect(proposalPrStatesJournalPath()).toMatch(/improve[/\\]proposal-pr-states\.jsonl$/);
  });

  it('dedups unchanged evidence: same state appends nothing, a change appends once', async () => {
    expect(await stateRow(ID1, URL1, 'open')).toBe(true);
    expect(await stateRow(ID1, URL1, 'open')).toBe(false);
    expect(await stateRow(ID1, URL1, 'closed')).toBe(true);
    expect(await stateRow(ID1, URL1, 'closed')).toBe(false);
    const read = await readProposalPrStates({ journalPath: states });
    expect(read.records.map((r) => r.state)).toEqual(['open', 'closed']);
    expect(latestProposalPrStates(read.records).get(URL1)?.state).toBe('closed');
  });

  it('refuses off-contract identity, url and state without throwing', async () => {
    for (const bad of [
      { proposalId: 'bad!', url: URL1, state: 'open' as const },
      { proposalId: ID1, url: '', state: 'open' as const },
      { proposalId: ID1, url: URL1, state: 'unknown' as never },
      { proposalId: ID1, url: URL1, state: 'weird' as never },
    ]) {
      expect(await appendProposalPrState(bad, { journalPath: states })).toBe(false);
    }
    expect((await readProposalPrStates({ journalPath: states })).records).toEqual([]);
  });

  it('reports missing as a clean empty ledger and counts malformed lines', async () => {
    const absent = await readProposalPrStates({ journalPath: join(dir, 'absent.jsonl') });
    expect(absent).toMatchObject({ state: 'missing', records: [], truncated: false });
    fs.writeFileSync(states, [
      'not json',
      JSON.stringify({ v: 1, at: 't', proposalId: 'bad!', repo: null, number: null, url: 'u', state: 'open' }),
      JSON.stringify({ v: 2, at: 't', proposalId: ID1, repo: null, number: null, url: 'u', state: 'open' }),
      '',
    ].join('\n'));
    const read = await readProposalPrStates({ journalPath: states });
    expect(read.state).toBe('read');
    expect(read.records).toEqual([]);
    expect(read.malformed).toBe(3);
  });

  it('reads a non-file journal as not-file and skips appends past the byte bound', async () => {
    fs.mkdirSync(states);
    expect((await readProposalPrStates({ journalPath: states })).state).toBe('not-file');
    expect(await stateRow(ID1, URL1, 'open')).toBe(false);
    fs.rmSync(states, { recursive: true });
    fs.writeFileSync(states, 'x'.repeat(PROPOSAL_PR_STATES_JOURNAL_MAX_BYTES + 1));
    expect(await stateRow(ID1, URL1, 'open')).toBe(false);
  });
});

describe('opened journal probe', () => {
  it('distinguishes missing, read and unreadable', () => {
    expect(proposalPrOpenedState(opened)).toBe('missing');
    fs.writeFileSync(opened, '');
    expect(proposalPrOpenedState(opened)).toBe('missing');
    expect(openPr(ID1, URL1)).toBe(true);
    expect(proposalPrOpenedState(opened)).toBe('read');
    fs.writeFileSync(opened, 'garbage\nmore garbage\n');
    expect(proposalPrOpenedState(opened)).toBe('unreadable');
    fs.rmSync(opened);
    fs.mkdirSync(opened);
    expect(proposalPrOpenedState(opened)).toBe('unreadable');
  });
});

describe('proposal PR outcome report', () => {
  it('reports an empty install as true zeros, never nulls', async () => {
    const report = await proposalPrOutcomeReport({ openedPath: opened, statesPath: states });
    expect(report.opened).toEqual({ state: 'missing', rows: 0 });
    expect(report.states.state).toBe('missing');
    expect(report.prs).toEqual([]);
    expect(report.byState).toEqual({ open: 0, merged: 0, reverted: 0, closed: 0, unresolved: 0 });
    expect(report.byKind).toEqual([]);
  });

  it('joins opened PRs to their newest state per kind, unresolved honestly', async () => {
    openPr(ID1, URL1, 'declined-handoffs', new Date('2026-01-01T00:00:00Z'));
    openPr(ID2, URL2, 'CI Fix', new Date('2026-01-02T00:00:00Z'));
    openPr(ID3, URL3, null, new Date('2026-01-03T00:00:00Z'));
    await stateRow(ID1, URL1, 'merged', new Date('2026-01-04T00:00:00Z'));
    await stateRow(ID2, URL2, 'closed', new Date('2026-01-05T00:00:00Z'));
    // A second state row for URL1 supersedes the first (last wins).
    await stateRow(ID1, URL1, 'closed', new Date('2026-01-06T00:00:00Z'));
    const report = await proposalPrOutcomeReport({ openedPath: opened, statesPath: states });
    expect(report.opened).toEqual({ state: 'read', rows: 3 });
    expect(report.byState).toEqual({ open: 0, merged: 0, reverted: 0, closed: 2, unresolved: 1 });
    const byId = Object.fromEntries((report.prs ?? []).map((r) => [r.proposalId, r]));
    expect(byId[ID1]).toMatchObject({ state: 'closed', kind: 'declined-handoffs', repo: 'ashlrai/phantom', number: 101 });
    expect(byId[ID2]).toMatchObject({ state: 'closed', kind: 'ci-fix' });
    expect(byId[ID3]).toMatchObject({ state: 'unresolved', kind: 'unlabelled', stateAt: null });
    // Newest openedAt first.
    expect((report.prs ?? []).map((r) => r.proposalId)).toEqual([ID3, ID2, ID1]);
    const kinds = Object.fromEntries((report.byKind ?? []).map((k) => [k.kind, k]));
    expect(kinds['declined-handoffs']).toMatchObject({ opened: 1, closed: 1, unresolved: 0 });
    expect(kinds['ci-fix']).toMatchObject({ opened: 1, closed: 1 });
    expect(kinds['unlabelled']).toMatchObject({ opened: 1, unresolved: 1 });
  });

  it('counts every recorded PR url — a reopened proposal keeps each verdict', async () => {
    openPr(ID1, URL1, 'k', new Date('2026-01-01T00:00:00Z'));
    openPr(ID1, URL2, 'k', new Date('2026-01-02T00:00:00Z')); // reopened as a new draft
    await stateRow(ID1, URL1, 'closed');
    await stateRow(ID1, URL2, 'open');
    const report = await proposalPrOutcomeReport({ openedPath: opened, statesPath: states });
    // Per-PR grain: both recorded PRs report their own verdict — the
    // first draft's rejection is not hidden by the second's pending.
    expect(report.opened.rows).toBe(2);
    expect(report.prs).toHaveLength(2);
    const byUrl = Object.fromEntries((report.prs ?? []).map((r) => [r.url, r]));
    expect(byUrl[URL1]).toMatchObject({ state: 'closed' });
    expect(byUrl[URL2]).toMatchObject({ state: 'open' });
    expect(report.byState).toEqual({ open: 1, merged: 0, reverted: 0, closed: 1, unresolved: 0 });
    expect(report.byKind).toEqual([{ kind: 'k', opened: 2, merged: 0, reverted: 0, closed: 1, open: 1, unresolved: 0 }]);

    fs.writeFileSync(opened, 'not json\n');
    const broken = await proposalPrOutcomeReport({ openedPath: opened, statesPath: states });
    expect(broken.opened).toEqual({ state: 'unreadable', rows: null });
    expect(broken.prs).toBeNull();
    expect(broken.byState).toBeNull();
    expect(broken.byKind).toBeNull();
    // The states journal still reports what it recorded.
    expect(broken.states.records).toBe(2);
  });

  it('reports every PR unresolved when the states journal cannot be read', async () => {
    openPr(ID1, URL1, 'k');
    fs.mkdirSync(states);
    const report = await proposalPrOutcomeReport({ openedPath: opened, statesPath: states });
    expect(report.states.state).toBe('not-file');
    expect(report.prs![0]).toMatchObject({ state: 'unresolved', stateAt: null });
    expect(report.byState).toEqual({ open: 0, merged: 0, reverted: 0, closed: 0, unresolved: 1 });
  });

  it('reclassifies a journaled merge the standing revert set names as reverted', async () => {
    openPr(ID1, URL1, 'ci-fix', new Date('2026-01-01T00:00:00Z'));
    openPr(ID2, URL2, 'ci-fix', new Date('2026-01-02T00:00:00Z'));
    openPr(ID3, 'https://example.com/not-a-pull', 'ci-fix', new Date('2026-01-03T00:00:00Z'));
    await stateRow(ID1, URL1, 'merged');
    await stateRow(ID2, URL2, 'merged');
    await stateRow(ID3, 'https://example.com/not-a-pull', 'merged');
    const report = await proposalPrOutcomeReport({
      openedPath: opened,
      statesPath: states,
      // ashlrai/phantom#101 stands reverted; #102 and the unparseable
      // url (no repo+number key can form) keep their journaled verdict.
      revertedKeys: () => new Set(['ashlrai/phantom#101']),
    });
    expect(report.byState).toEqual({ open: 0, merged: 2, reverted: 1, closed: 0, unresolved: 0 });
    const byUrl = Object.fromEntries((report.prs ?? []).map((r) => [r.url, r]));
    expect(byUrl[URL1]).toMatchObject({ state: 'reverted', stateAt: expect.any(String) });
    expect(byUrl[URL2]).toMatchObject({ state: 'merged' });
    expect(byUrl['https://example.com/not-a-pull']).toMatchObject({ state: 'merged', repo: null, number: null });
    expect(report.byKind).toEqual([
      { kind: 'ci-fix', opened: 3, merged: 2, reverted: 1, closed: 0, open: 0, unresolved: 0 },
    ]);
  });

  it('never pays for the standing-set read without a joinable merged row, and fails closed on a throwing read', async () => {
    openPr(ID1, URL1, 'k');
    await stateRow(ID1, URL1, 'closed');
    let calls = 0;
    const counting = () => { calls += 1; return new Set<string>(); };
    const closedOnly = await proposalPrOutcomeReport({ openedPath: opened, statesPath: states, revertedKeys: counting });
    expect(closedOnly.byState).toEqual({ open: 0, merged: 0, reverted: 0, closed: 1, unresolved: 0 });
    expect(calls).toBe(0);

    fs.writeFileSync(states, '');
    await stateRow(ID1, URL1, 'merged');
    const throwing = await proposalPrOutcomeReport({
      openedPath: opened,
      statesPath: states,
      revertedKeys: () => { throw new Error('store down'); },
    });
    // A throwing injected read contributes an empty set — the
    // journaled 'merged' stands, never a fabricated 'reverted'.
    expect(throwing.prs![0]).toMatchObject({ state: 'merged' });
    expect(throwing.byState).toEqual({ open: 0, merged: 1, reverted: 0, closed: 0, unresolved: 0 });
  });
});

describe('syncProposalPrStates', () => {
  const stateOf = (map: Record<string, 'open' | 'merged' | 'closed' | 'unknown'>) =>
    vi.fn((url: string) => map[url] ?? 'unknown');

  it('is a clean no-op when no proposal PR was ever opened', async () => {
    const read = stateOf({});
    const res = await syncProposalPrStates({ openedPath: opened, statesPath: states, stateOf: read });
    expect(res).toMatchObject({
      intact: true, opened: 0, openedState: 'missing', states: 'missing',
      pending: 0, candidates: 0, resolved: 0, appended: 0, unknown: 0,
    });
    expect(res.reason).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
  });

  it('resolves recorded PRs and appends only changed states', async () => {
    openPr(ID1, URL1, 'declined-handoffs', new Date('2026-01-01T00:00:00Z'));
    openPr(ID2, URL2, 'ci-fix', new Date('2026-01-02T00:00:00Z'));
    const read = stateOf({ [URL1]: 'merged', [URL2]: 'open' });
    const res = await syncProposalPrStates({ openedPath: opened, statesPath: states, stateOf: read, now: new Date('2026-02-01T00:00:00Z') });
    expect(res).toMatchObject({ intact: true, opened: 2, pending: 2, candidates: 2, resolved: 2, appended: 2, unknown: 0 });
    const rows = (await readProposalPrStates({ journalPath: states })).records;
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.url === URL1)).toMatchObject({ proposalId: ID1, state: 'merged', repo: 'ashlrai/phantom', number: 101 });
    expect(rows.find((r) => r.url === URL2)).toMatchObject({ proposalId: ID2, state: 'open' });
    // Second pass on unchanged evidence: URL1's journaled 'merged' is
    // GitHub-terminal and leaves the candidate set for good, so only
    // URL2 re-resolves — to the same 'open', appending nothing.
    read.mockClear();
    const again = await syncProposalPrStates({ openedPath: opened, statesPath: states, stateOf: read });
    expect(again).toMatchObject({ resolved: 1, appended: 0, pending: 1, candidates: 1 });
    expect(read.mock.calls.map((c) => c[0])).toEqual([URL2]);
    expect((await readProposalPrStates({ journalPath: states })).records).toHaveLength(2);
  });

  it('never re-reads a merged PR but keeps watching open and closed ones', async () => {
    openPr(ID1, URL1, 'k', new Date('2026-01-01T00:00:00Z'));
    openPr(ID2, URL2, 'k', new Date('2026-01-02T00:00:00Z'));
    openPr(ID3, URL3, 'k', new Date('2026-01-03T00:00:00Z'));
    await stateRow(ID1, URL1, 'merged');
    await stateRow(ID2, URL2, 'closed');
    const read = stateOf({ [URL2]: 'open', [URL3]: 'open' });
    const res = await syncProposalPrStates({ openedPath: opened, statesPath: states, stateOf: read });
    // URL1 (merged) is GitHub-terminal: no read. URL2 closed→open is a
    // real transition (a reopen) and appends; URL3 is first-seen.
    expect(read.mock.calls.map((c) => c[0]).sort()).toEqual([URL2, URL3].sort());
    expect(res).toMatchObject({ pending: 2, candidates: 2, resolved: 2, appended: 2 });
    const latest = latestProposalPrStates((await readProposalPrStates({ journalPath: states })).records);
    expect(latest.get(URL2)?.state).toBe('open');
  });

  it('counts unknown reads as evidence-free and flags an all-unknown pass', async () => {
    openPr(ID1, URL1, 'k');
    openPr(ID2, URL2, 'k');
    const read = vi.fn((url: string) => { if (url === URL1) throw new Error('gh down'); return 'unknown' as const; });
    const res = await syncProposalPrStates({ openedPath: opened, statesPath: states, stateOf: read });
    expect(res).toMatchObject({ resolved: 0, appended: 0, unknown: 2, candidates: 2 });
    expect(res.reason).toBe('all-reads-unknown');
    expect((await readProposalPrStates({ journalPath: states })).records).toEqual([]);
    // A pass where SOME reads resolve carries no reason — gh works.
    const partial = stateOf({ [URL1]: 'open' });
    const res2 = await syncProposalPrStates({ openedPath: opened, statesPath: states, stateOf: partial });
    expect(res2).toMatchObject({ resolved: 1, unknown: 1, appended: 1 });
    expect(res2.reason).toBeUndefined();
  });

  it('gates on an unreadable opened journal before any gh read', async () => {
    fs.writeFileSync(opened, 'garbage\n');
    const read = stateOf({ [URL1]: 'open' });
    const res = await syncProposalPrStates({ openedPath: opened, statesPath: states, stateOf: read });
    expect(res).toMatchObject({ intact: false, opened: null, openedState: 'unreadable', reason: 'opened-unreadable' });
    expect(read).not.toHaveBeenCalled();
  });

  it('gates on an unreadable states journal — the dedup map cannot be trusted', async () => {
    openPr(ID1, URL1, 'k');
    fs.mkdirSync(states);
    const read = stateOf({ [URL1]: 'open' });
    const res = await syncProposalPrStates({ openedPath: opened, statesPath: states, stateOf: read });
    expect(res).toMatchObject({ intact: true, opened: 1, states: 'not-file', reason: 'states-unreadable', resolved: 0 });
    expect(read).not.toHaveBeenCalled();
  });

  it('bounds gh reads per pass, stalest-first, and drains the never-observed backlog', async () => {
    openPr(ID1, URL1, 'k', new Date('2026-01-03T00:00:00Z'));
    openPr(ID2, URL2, 'k', new Date('2026-01-01T00:00:00Z')); // oldest opened first
    openPr(ID3, URL3, 'k', new Date('2026-01-02T00:00:00Z'));
    const read = stateOf({ [URL1]: 'open', [URL2]: 'open', [URL3]: 'open' });
    const res = await syncProposalPrStates({ openedPath: opened, statesPath: states, stateOf: read, limit: 2 });
    expect(res).toMatchObject({ pending: 3, candidates: 2, resolved: 2, appended: 2 });
    expect(read.mock.calls.map((c) => c[0])).toEqual([URL2, URL3]);
    // Next pass: URL1 was never observed so it is now the stalest and
    // goes first; the two already-observed 'open' urls still qualify
    // (open can still transition) but re-resolve to unchanged evidence.
    const res2 = await syncProposalPrStates({ openedPath: opened, statesPath: states, stateOf: read, limit: 2 });
    expect(res2).toMatchObject({ pending: 3, candidates: 2, resolved: 2, appended: 1 });
    expect(read.mock.calls.map((c) => c[0])).toEqual([URL2, URL3, URL1, URL2]);
    // Third pass: everything observed and stable — resolves, appends nothing.
    const res3 = await syncProposalPrStates({ openedPath: opened, statesPath: states, stateOf: read, limit: 2 });
    expect(res3).toMatchObject({ pending: 3, candidates: 2, resolved: 2, appended: 0 });
  });
});

describe('proposal-PR scheduled-sync pass journal', () => {
  const journal = () => join(dir, 'improve-scheduled-syncs.jsonl');
  const rows = () => fs.readFileSync(journal(), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
  const base = { opened: 2, openedState: 'read' as const, states: 'read' as const, statesTruncated: false, pending: 2, candidates: 2, resolved: 2, appended: 1, unknown: 0 };

  it('journals a healthy pass clean with its tallies', () => {
    appendProposalPrSyncPass({ ...base, intact: true }, { journalPath: journal(), now: new Date('2026-02-01T00:00:00Z') });
    expect(rows()[0]).toMatchObject({ v: 1, sync: 'proposal-prs', state: 'ok', signals: [], intact: true });
    expect(String(rows()[0]!['detail'])).toContain('appended=1');
    expect(String(rows()[0]!['detail'])).toContain('resolved=2');
  });

  it('classifies each degraded verdict under its own bounded signal', () => {
    appendProposalPrSyncPass({ ...base, intact: false, opened: null, openedState: 'unreadable', reason: 'opened-unreadable' }, { journalPath: journal() });
    appendProposalPrSyncPass({ ...base, intact: true, states: 'unreadable', reason: 'states-unreadable', resolved: 0, appended: 0, candidates: 0 }, { journalPath: journal() });
    appendProposalPrSyncPass({ ...base, intact: true, reason: 'all-reads-unknown', resolved: 0, unknown: 2, appended: 0 }, { journalPath: journal() });
    const rs = rows();
    expect(rs[0]).toMatchObject({ state: 'degraded', signals: ['gate-unreadable'], intact: false });
    expect(String(rs[0]!['detail'])).toContain('opened-unreadable');
    expect(rs[1]).toMatchObject({ state: 'degraded', signals: ['states-unreadable'], intact: true });
    expect(rs[2]).toMatchObject({ state: 'degraded', signals: ['all-reads-unknown'], intact: true });
    appendScheduledSyncPassError('proposal-prs', 'boom', { journalPath: journal() });
    expect(rows()[3]).toMatchObject({ state: 'error', signals: ['pass-error'], intact: null });
  });
});

describe('phm improve outcomes proposalPrs', () => {
  it('reports the joined lifecycle evidence in --json and text', async () => {
    process.env.ASHLR_HOME = join(dir, 'ashlr');
    const homeOpened = join(process.env.ASHLR_HOME, 'improve', 'proposal-prs.jsonl');
    const homeStates = join(process.env.ASHLR_HOME, 'improve', 'proposal-pr-states.jsonl');
    fs.mkdirSync(join(process.env.ASHLR_HOME, 'improve'), { recursive: true });
    appendProposalPr({ proposalId: ID1, url: URL1, title: 'P1', kind: 'ci-fix' }, { journalPath: homeOpened });
    appendProposalPrState({ proposalId: ID1, url: URL1, state: 'merged' }, { journalPath: homeStates });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await cmdImprove(['outcomes', '--json'])).toBe(0);
    const report = JSON.parse(String(log.mock.calls.at(-1)![0]));
    expect(report.proposalPrs.opened).toEqual({ state: 'read', rows: 1 });
    expect(report.proposalPrs.byState).toEqual({ open: 0, merged: 1, reverted: 0, closed: 0, unresolved: 0 });
    expect(report.proposalPrs.byKind).toEqual([
      { kind: 'ci-fix', opened: 1, merged: 1, reverted: 0, closed: 0, open: 0, unresolved: 0 },
    ]);
    expect(report.proposalPrs.prs[0]).toMatchObject({ proposalId: ID1, state: 'merged', url: URL1 });
    // Text mode prints the same section.
    log.mockClear();
    expect(await cmdImprove(['outcomes'])).toBe(0);
    const text = log.mock.calls.map((c) => String(c[0])).join('\n');
    expect(text).toContain('proposal PRs — 1 recorded draft PR(s)');
    expect(text).toContain('1 merged, 0 reverted, 0 closed, 0 open, 0 unresolved');
    expect(text).toContain('ci-fix');
  });
});
