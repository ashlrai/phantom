/**
 * outside-pr-outcomes — merged-PR outcome metrics for non-fleet work.
 *
 * Contract:
 *   - Per repo in the fleet repo set (running jobs' repos + workspace),
 *     recently-merged PRs whose head is not `codex-bridge/*` and whose
 *     author is not the fleet App are listed with a reverted verdict joined
 *     against the standing revert ledger (`owner/name#N` keys).
 *   - gh absent → sourceState 'missing'; an unreadable revert ledger marks
 *     every verdict 'unknown', never "not reverted"; a missing ledger is an
 *     honest empty evidence set. The author/agent rollups split every merge
 *     into reverted/kept/unknown so unsupported verdicts never read as held
 *     work (reverted + kept + unknown === prs).
 *   - agent is recorded attribution (branch/login convention first,
 *     else the body's declared "Agent used:" line read through the
 *     bounded per-PR `gh pr view` pass, null when nothing recorded
 *     matched); model is the declared parenthesized label that line
 *     records when it resolves consistently with the attribution —
 *     author-declared evidence, never a gh-verified claim.
 *   - createdAt and reviews carry gh's recorded open timestamp and review
 *     evidence (latestReviews count + reviewDecision); absent or
 *     unparseable fields read null, a real empty latestReviews stays a
 *     real "unreviewed" signal — never a guessed zero.
 *   - No path, URL, token or hostname is ever emitted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  declaredOutsidePrAgent,
  declaredOutsidePrAttribution,
  listOutsidePrClosures,
  listOutsidePrOutcomes,
  outsidePrAgentAttribution,
  outsidePrAgentFilterSlug,
  type ListOutsidePrClosuresOptions,
  type ListOutsidePrOutcomesOptions,
  type OutsidePrOutcomesV1,
} from '../src/core/fleet/outside-pr-outcomes.js';
import { cmdFleetOutsideOutcomes } from '../src/cli/fleet-outside-outcomes.js';
import { recordRevertOutcomes } from '../src/core/improve/revert-ledger.js';
import type { RevertOutcomeRecord } from '../src/core/improve/reverted.js';
import type { RouterOutcomeEvidenceRow } from '../src/core/router/outcomes.js';

let scratch: string;
const NOW = new Date('2026-11-20T12:00:00Z');
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'outside-pr-outcomes-'));
});
afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

function revertRecord(number: number, relandedBy: string | null = null): RevertOutcomeRecord {
  return {
    repository: 'acme/widgets', number, pr: `acme/widgets#${number}`,
    mergeSha: SHA_A, mergedAt: '2026-11-10T00:00:00Z',
    revertedBy: SHA_B, revertedAt: '2026-11-11T00:00:00Z',
    revertLatencyMs: 86_400_000, relandedBy,
  };
}

const MERGED_ROWS = [
  {
    number: 7, title: 'outside fix', author: { login: 'ext-dev' }, headRefName: 'fix/thing',
    mergedAt: '2026-11-15T00:00:00Z', createdAt: '2026-11-14T00:00:00Z',
    latestReviews: [{ author: { login: 'rev-a' } }, { author: { login: 'rev-b' } }],
    reviewDecision: 'APPROVED', additions: 42, deletions: 7, changedFiles: 3,
  },
  { number: 8, title: 'fleet bridge', author: { login: 'ext-dev' }, headRefName: 'codex-bridge/RQ-FAKE-1', mergedAt: '2026-11-16T00:00:00Z' },
  { number: 9, title: 'fleet bot', author: { login: 'ashlr-fleet[bot]' }, headRefName: 'fix/bot', mergedAt: '2026-11-16T00:00:00Z' },
  { number: 10, title: 'old outside', author: { login: 'ext-dev' }, headRefName: 'old/branch', mergedAt: '2026-09-01T00:00:00Z' },
  {
    number: 11, title: 'reverted outside', author: { login: 'other-dev' }, headRefName: 'feat/x',
    mergedAt: '2026-11-14T00:00:00Z', createdAt: '2026-11-13T12:00:00Z',
    latestReviews: [], reviewDecision: null,
  },
  {
    number: 12, title: 'relanded outside', author: { login: 'other-dev' }, headRefName: 'feat/y',
    mergedAt: '2026-11-13T00:00:00Z', createdAt: '2026-11-12T00:00:00Z',
    latestReviews: [{ author: { login: 'rev-c' } }], reviewDecision: 'CHANGES_REQUESTED',
  },
  // #13 carries no open/review fields at all — a pre-enrichment gh row reads them as null.
  { number: 13, title: 'ghost author', author: null, headRefName: 'feat/z', mergedAt: '2026-11-12T00:00:00Z' },
];

function fakeGh(rows: unknown = MERGED_ROWS): NonNullable<ListOutsidePrOutcomesOptions['gh']> {
  return async (_cwd, args) => {
    const key = args.join(' ');
    if (key === '--version') return 'gh version 2.99.0';
    if (key.startsWith('pr list')) return JSON.stringify(rows);
    return null;
  };
}

async function fixtureOpts(extra: Partial<ListOutsidePrOutcomesOptions> = {}): Promise<ListOutsidePrOutcomesOptions> {
  const ledgerPath = join(scratch, 'improve', 'revert-outcomes.jsonl');
  await recordRevertOutcomes([revertRecord(11), revertRecord(12, SHA_A)], { path: ledgerPath, now: NOW });
  return {
    runsDir: join(scratch, 'runs-empty'),
    homeDir: scratch,
    workspaceDir: scratch,
    gh: fakeGh(),
    runningJobs: () => [],
    repoIdentity: () => 'acme/widgets',
    revertLedgerPath: ledgerPath,
    now: () => NOW,
    ...extra,
  };
}

describe('listOutsidePrOutcomes', () => {
  it('lists merged outside PRs in-window, joined to the standing revert set', async () => {
    const result = await listOutsidePrOutcomes(await fixtureOpts());
    expect(result.v).toBe(1);
    expect(result.sourceState).toBe('healthy');
    expect(result.revertLedger).toBe('read');
    expect(result.windowDays).toBe(30);
    expect(result.since).toBe('2026-10-21T12:00:00.000Z');
    expect(result.repos).toHaveLength(1);
    const repo = result.repos[0]!;
    expect(repo).toMatchObject({ repo: 'acme/widgets', state: 'healthy', listed: 7, hitLimit: false });
    // Fleet-branch, fleet-bot and out-of-window rows are excluded; mergedAt desc.
    expect(repo.prs.map((pr) => pr.number)).toEqual([7, 11, 12, 13]);
    const byNumber = new Map(repo.prs.map((pr) => [pr.number, pr]));
    expect(byNumber.get(7)).toMatchObject({
      author: 'ext-dev', agent: null, model: null, reverted: 'no', mergedAt: '2026-11-15T00:00:00.000Z',
      createdAt: '2026-11-14T00:00:00.000Z', reviews: { decision: 'APPROVED', latest: 2 },
      diff: { additions: 42, deletions: 7, changedFiles: 3 },
    });
    expect(byNumber.get(11)).toMatchObject({ author: 'other-dev', reverted: 'yes' });
    // gh's empty latestReviews is a real "merged unreviewed" signal, not missing evidence.
    expect(byNumber.get(11)).toMatchObject({ createdAt: '2026-11-13T12:00:00.000Z', reviews: { decision: null, latest: 0 } });
    // A reland clears the standing revert: newest record wins.
    expect(byNumber.get(12)).toMatchObject({
      author: 'other-dev', reverted: 'no',
      reviews: { decision: 'CHANGES_REQUESTED', latest: 1 },
    });
    // No recorded open/review/diff fields → honest nulls, never guessed zeros.
    expect(byNumber.get(13)).toMatchObject({ author: null, reverted: 'no', createdAt: null, reviews: null, diff: null });
    // Author rollup stays per-login: agent/model are always null there —
    // one login pushes work for many agents.
    expect(result.authors).toEqual([
      { author: 'other-dev', agent: null, model: null, prs: 2, reverted: 1, kept: 1, unknown: 0 },
      { author: null, agent: null, model: null, prs: 1, reverted: 0, kept: 1, unknown: 0 },
      { author: 'ext-dev', agent: null, model: null, prs: 1, reverted: 0, kept: 1, unknown: 0 },
    ]);
    // Agent rollup: none of these heads/logins match a known convention,
    // so every PR lands in the honest unattributed bucket.
    expect(result.agents).toEqual([
      { agent: null, model: null, prs: 4, reverted: 1, kept: 3, unknown: 0 },
    ]);
    expect(JSON.stringify(result)).not.toMatch(/scratch|\/Users\/|github\.com|ghp_|token/i);
  });

  it('returns missing when gh cannot run at all', async () => {
    const result = await listOutsidePrOutcomes(await fixtureOpts({ gh: async () => null }));
    expect(result).toMatchObject({ sourceState: 'missing', repos: [], authors: [], revertLedger: 'read' });
  });

  it('marks every verdict unknown when the revert ledger is unreadable', async () => {
    const bad = join(scratch, 'improve', 'corrupt.jsonl');
    const { mkdir, writeFile } = await import('node:fs/promises');
    await mkdir(join(scratch, 'improve'), { recursive: true });
    await writeFile(bad, 'not json\n');
    const result = await listOutsidePrOutcomes(await fixtureOpts({ revertLedgerPath: bad }));
    expect(result.revertLedger).toBe('unreadable');
    expect(result.repos[0]!.prs.every((pr) => pr.reverted === 'unknown')).toBe(true);
    // Rollups keep the three verdicts distinct: an unreadable ledger marks
    // every merge 'unknown', never a kept ('no') record.
    expect(result.authors.every((a) => a.reverted === 0 && a.kept === 0 && a.unknown === a.prs)).toBe(true);
    expect(result.agents.every((a) => a.reverted === 0 && a.kept === 0 && a.unknown === a.prs)).toBe(true);
  });

  it('treats a missing revert ledger as honest empty evidence', async () => {
    const result = await listOutsidePrOutcomes(await fixtureOpts({ revertLedgerPath: join(scratch, 'nope.jsonl') }));
    expect(result.revertLedger).toBe('missing');
    expect(result.repos[0]!.prs.every((pr) => pr.reverted === 'no')).toBe(true);
    // 'no' verdicts tally as kept, never unknown — the ledger read cleanly, it is just empty.
    expect(result.authors.every((a) => a.kept === a.prs && a.unknown === 0)).toBe(true);
    expect(result.agents.every((a) => a.kept === a.prs && a.unknown === 0)).toBe(true);
  });

  it('joins authority-ledger revert evidence into the standing revert set', async () => {
    // acme/widgets#7 merged outside the scan ledger's recorded set: the
    // merge pipeline's own merge:landed/revert:landed records name it —
    // the evidence a community PR carries when it lands and is reverted
    // through the sanctioned path the git-history scan cannot reach.
    const mergeLanding = 'acme/widgets#7@' + SHA_A.slice(0, 12);
    const evidence: RouterOutcomeEvidenceRow[] = [
      { kind: 'merge:landed', landingId: mergeLanding },
      { kind: 'revert:landed', landingId: 'acme/widgets#7@' + SHA_B.slice(0, 12), revertsLandingId: mergeLanding },
    ];
    const result = await listOutsidePrOutcomes(await fixtureOpts({ authorityEvidence: () => evidence }));
    const byNumber = new Map(result.repos[0]!.prs.map((pr) => [pr.number, pr]));
    expect(byNumber.get(7)).toMatchObject({ reverted: 'yes' });
    // Scan-ledger verdicts still stand beside the authority join.
    expect(byNumber.get(11)).toMatchObject({ reverted: 'yes' });
    expect(byNumber.get(13)).toMatchObject({ reverted: 'no' });
    // ext-dev's only in-window merge moved kept → reverted.
    expect(result.authors).toContainEqual({ author: 'ext-dev', agent: null, model: null, prs: 1, reverted: 1, kept: 0, unknown: 0 });
  });

  it('ignores authority rows that do not resolve to a recorded merge landing', async () => {
    const evidence: RouterOutcomeEvidenceRow[] = [
      // revert:landed whose revertsLandingId names no merge:landed row.
      { kind: 'revert:landed', landingId: 'acme/widgets#7@' + SHA_B.slice(0, 12), revertsLandingId: 'acme/widgets#99@' + SHA_A.slice(0, 12) },
      // merge:landed with an unparseable landing id contributes no key.
      { kind: 'merge:landed', landingId: 'not a landing id' },
      // revert:landed with no revertsLandingId resolves nothing.
      { kind: 'revert:landed', landingId: 'acme/widgets#7@' + SHA_B.slice(0, 12), revertsLandingId: null },
    ];
    const result = await listOutsidePrOutcomes(await fixtureOpts({ authorityEvidence: () => evidence }));
    const byNumber = new Map(result.repos[0]!.prs.map((pr) => [pr.number, pr]));
    expect(byNumber.get(7)).toMatchObject({ reverted: 'no' });
    expect(result.authors).toContainEqual({ author: 'ext-dev', agent: null, model: null, prs: 1, reverted: 0, kept: 1, unknown: 0 });
  });

  it('treats a throwing authority read as no evidence', async () => {
    const result = await listOutsidePrOutcomes(await fixtureOpts({
      authorityEvidence: () => { throw new Error('ledger gone'); },
    }));
    const byNumber = new Map(result.repos[0]!.prs.map((pr) => [pr.number, pr]));
    expect(byNumber.get(7)).toMatchObject({ reverted: 'no' });
    expect(byNumber.get(11)).toMatchObject({ reverted: 'yes' });
  });

  it('reports a positive authority revert even when the scan ledger is unreadable', async () => {
    const bad = join(scratch, 'improve', 'corrupt.jsonl');
    const { mkdir, writeFile } = await import('node:fs/promises');
    await mkdir(join(scratch, 'improve'), { recursive: true });
    await writeFile(bad, 'not json\n');
    const mergeLanding = 'acme/widgets#7@' + SHA_A.slice(0, 12);
    const evidence: RouterOutcomeEvidenceRow[] = [
      { kind: 'merge:landed', landingId: mergeLanding },
      { kind: 'revert:landed', landingId: 'acme/widgets#7@' + SHA_B.slice(0, 12), revertsLandingId: mergeLanding },
    ];
    const result = await listOutsidePrOutcomes(await fixtureOpts({ revertLedgerPath: bad, authorityEvidence: () => evidence }));
    expect(result.revertLedger).toBe('unreadable');
    const byNumber = new Map(result.repos[0]!.prs.map((pr) => [pr.number, pr]));
    // Recorded evidence is not a guess: the chain-verified revert still
    // reports 'yes'; every verdict without one stays 'unknown'.
    expect(byNumber.get(7)).toMatchObject({ reverted: 'yes' });
    expect(byNumber.get(13)).toMatchObject({ reverted: 'unknown' });
  });

  it('degrades per-repo when gh returns an unparseable list', async () => {
    const gh: NonNullable<ListOutsidePrOutcomesOptions['gh']> = async (_cwd, args) =>
      args.join(' ') === '--version' ? 'gh version 2.99.0' : 'garbage';
    const result = await listOutsidePrOutcomes(await fixtureOpts({ gh }));
    expect(result.sourceState).toBe('degraded');
    expect(result.repos[0]).toMatchObject({ state: 'degraded', prs: [] });
  });

  it('parses open/review evidence per field and drops only what gh did not record', async () => {
    const rows = [
      {
        number: 30, title: 'reviewed', author: { login: 'ext-dev' }, headRefName: 'fix/a',
        mergedAt: '2026-11-15T00:00:00Z', createdAt: '2026-11-14T00:00:00Z',
        latestReviews: [{ author: { login: 'r1' } }, { author: { login: 'r2' } }], reviewDecision: 'APPROVED',
      },
      {
        number: 31, title: 'unreviewed', author: { login: 'ext-dev' }, headRefName: 'fix/b',
        mergedAt: '2026-11-15T00:00:00Z', createdAt: '2026-11-14T00:00:00Z',
        latestReviews: [], reviewDecision: null,
      },
      // No review fields at all → reviews null; createdAt still parses on its own.
      {
        number: 32, title: 'no evidence', author: { login: 'ext-dev' }, headRefName: 'fix/c',
        mergedAt: '2026-11-15T00:00:00Z', createdAt: '2026-11-14T00:00:00Z',
      },
      // latestReviews not an array → the whole review evidence is unknown, never partial.
      {
        number: 33, title: 'bogus reviews', author: { login: 'ext-dev' }, headRefName: 'fix/d',
        mergedAt: '2026-11-15T00:00:00Z', createdAt: '2026-11-14T00:00:00Z',
        latestReviews: 'oops', reviewDecision: 'APPROVED',
      },
      // An out-of-vocabulary decision reads null while the reviewer count still stands.
      {
        number: 34, title: 'odd decision', author: { login: 'ext-dev' }, headRefName: 'fix/e',
        mergedAt: '2026-11-15T00:00:00Z', createdAt: 'not a date',
        latestReviews: [{}], reviewDecision: 'MAYBE',
      },
    ];
    const result = await listOutsidePrOutcomes(await fixtureOpts({ gh: fakeGh(rows) }));
    const byNumber = new Map(result.repos[0]!.prs.map((pr) => [pr.number, pr]));
    expect(byNumber.get(30)).toMatchObject({
      createdAt: '2026-11-14T00:00:00.000Z', reviews: { decision: 'APPROVED', latest: 2 },
    });
    expect(byNumber.get(31)).toMatchObject({ reviews: { decision: null, latest: 0 } });
    expect(byNumber.get(32)).toMatchObject({ createdAt: '2026-11-14T00:00:00.000Z', reviews: null });
    expect(byNumber.get(33)).toMatchObject({ createdAt: '2026-11-14T00:00:00.000Z', reviews: null });
    expect(byNumber.get(34)).toMatchObject({ createdAt: null, reviews: { decision: null, latest: 1 } });
  });

  it('parses gh\'s recorded diff size and drops partial or malformed triples', async () => {
    const rows = [
      {
        number: 50, title: 'sized', author: { login: 'ext-dev' }, headRefName: 'fix/a',
        mergedAt: '2026-11-15T00:00:00Z', additions: 100, deletions: 25, changedFiles: 6,
      },
      // An empty diff is still recorded evidence — real zeros, not missing.
      {
        number: 51, title: 'empty diff', author: { login: 'ext-dev' }, headRefName: 'fix/b',
        mergedAt: '2026-11-15T00:00:00Z', additions: 0, deletions: 0, changedFiles: 0,
      },
      // A partial triple never counts — the whole record reads null.
      {
        number: 52, title: 'partial', author: { login: 'ext-dev' }, headRefName: 'fix/c',
        mergedAt: '2026-11-15T00:00:00Z', additions: 10, deletions: 2,
      },
      {
        number: 53, title: 'negative', author: { login: 'ext-dev' }, headRefName: 'fix/d',
        mergedAt: '2026-11-15T00:00:00Z', additions: -1, deletions: 2, changedFiles: 1,
      },
      {
        number: 54, title: 'float', author: { login: 'ext-dev' }, headRefName: 'fix/e',
        mergedAt: '2026-11-15T00:00:00Z', additions: 1.5, deletions: 2, changedFiles: 1,
      },
      // No diff fields at all → honest null, never a guessed zero.
      {
        number: 55, title: 'no fields', author: { login: 'ext-dev' }, headRefName: 'fix/f',
        mergedAt: '2026-11-15T00:00:00Z',
      },
    ];
    const result = await listOutsidePrOutcomes(await fixtureOpts({ gh: fakeGh(rows) }));
    const byNumber = new Map(result.repos[0]!.prs.map((pr) => [pr.number, pr]));
    expect(byNumber.get(50)?.diff).toEqual({ additions: 100, deletions: 25, changedFiles: 6 });
    expect(byNumber.get(51)?.diff).toEqual({ additions: 0, deletions: 0, changedFiles: 0 });
    expect(byNumber.get(52)?.diff).toBeNull();
    expect(byNumber.get(53)?.diff).toBeNull();
    expect(byNumber.get(54)?.diff).toBeNull();
    expect(byNumber.get(55)?.diff).toBeNull();
  });

  it('records each merge\'s base ref and resolves the repo default branch once', async () => {
    const rows = [
      { number: 70, title: 'on default', author: { login: 'ext-dev' }, headRefName: 'fix/a', mergedAt: '2026-11-15T00:00:00Z', baseRefName: 'master' },
      { number: 71, title: 'stacked', author: { login: 'ext-dev' }, headRefName: 'fix/b', mergedAt: '2026-11-14T00:00:00Z', baseRefName: 'feature/parent' },
      // No baseRefName field at all → honest unknowns, never a guessed verdict.
      { number: 72, title: 'no base field', author: { login: 'ext-dev' }, headRefName: 'fix/c', mergedAt: '2026-11-13T00:00:00Z' },
    ];
    const apiCalls: string[] = [];
    const gh: NonNullable<ListOutsidePrOutcomesOptions['gh']> = async (_cwd, args) => {
      const key = args.join(' ');
      if (key === '--version') return 'gh version 2.99.0';
      if (key.startsWith('pr list')) return JSON.stringify(rows);
      if (key.startsWith('api ')) {
        apiCalls.push(key);
        return JSON.stringify({ default_branch: 'master' });
      }
      return null;
    };
    const result = await listOutsidePrOutcomes(await fixtureOpts({ gh }));
    const repo = result.repos[0]!;
    expect(repo.defaultBranch).toBe('master');
    // One bounded repo read per repo with surviving outside merges — not per PR.
    expect(apiCalls).toEqual(['api repos/acme/widgets']);
    const byNumber = new Map(repo.prs.map((pr) => [pr.number, pr]));
    expect(byNumber.get(70)).toMatchObject({ baseRefName: 'master', baseIsDefault: true });
    expect(byNumber.get(71)).toMatchObject({ baseRefName: 'feature/parent', baseIsDefault: false });
    expect(byNumber.get(72)).toMatchObject({ baseRefName: null, baseIsDefault: null });
  });

  it('tallies a non-default-base merge\'s journaled \'no\' as unknown in the author/agent rollups', async () => {
    const rows = [
      // #80 merged into a feature branch: the standing revert ledger
      // scans only default-branch history, so its 'no' is unverifiable —
      // the rollup tallies unknown, never kept.
      { number: 80, title: 'stacked', author: { login: 'ext-dev' }, headRefName: 'fix/a', mergedAt: '2026-11-15T00:00:00Z', baseRefName: 'feature/parent' },
      // #81 merged to the recorded default branch: 'no' is a verifiable kept.
      { number: 81, title: 'on default', author: { login: 'ext-dev' }, headRefName: 'fix/b', mergedAt: '2026-11-14T00:00:00Z', baseRefName: 'master' },
      // #82 records no base ref → baseIsDefault null: absent evidence
      // never reclassifies the journaled 'no' — it stays kept.
      { number: 82, title: 'no base field', author: { login: 'ext-dev' }, headRefName: 'fix/c', mergedAt: '2026-11-13T00:00:00Z' },
    ];
    const gh: NonNullable<ListOutsidePrOutcomesOptions['gh']> = async (_cwd, args) => {
      const key = args.join(' ');
      if (key === '--version') return 'gh version 2.99.0';
      if (key.startsWith('pr list')) return JSON.stringify(rows);
      if (key.startsWith('api ')) return JSON.stringify({ default_branch: 'master' });
      return null;
    };
    const result = await listOutsidePrOutcomes(await fixtureOpts({ gh }));
    expect(result.authors).toEqual([
      { author: 'ext-dev', agent: null, model: null, prs: 3, reverted: 0, kept: 2, unknown: 1 },
    ]);
    expect(result.agents).toEqual([
      { agent: null, model: null, prs: 3, reverted: 0, kept: 2, unknown: 1 },
    ]);
  });

  it('keeps the base verdict unknown when the default-branch read fails or nothing survives', async () => {
    const rows = [
      { number: 70, title: 'on default', author: { login: 'ext-dev' }, headRefName: 'fix/a', mergedAt: '2026-11-15T00:00:00Z', baseRefName: 'master' },
    ];
    const gh: NonNullable<ListOutsidePrOutcomesOptions['gh']> = async (_cwd, args) => {
      const key = args.join(' ');
      if (key === '--version') return 'gh version 2.99.0';
      if (key.startsWith('pr list')) return JSON.stringify(rows);
      if (key.startsWith('api ')) return 'not json';
      return null;
    };
    const result = await listOutsidePrOutcomes(await fixtureOpts({ gh }));
    expect(result.repos[0]!.defaultBranch).toBeNull();
    expect(result.repos[0]!.prs[0]).toMatchObject({ baseRefName: 'master', baseIsDefault: null });

    // A repo whose merged list holds only fleet work never pays the
    // default-branch read — there is no outside merge to judge.
    const apiCalls: string[] = [];
    const fleetOnly = await listOutsidePrOutcomes(await fixtureOpts({
      gh: async (_cwd, args) => {
        const key = args.join(' ');
        if (key === '--version') return 'gh version 2.99.0';
        if (key.startsWith('pr list')) return JSON.stringify([
          { number: 8, title: 'fleet bridge', author: { login: 'ext-dev' }, headRefName: 'codex-bridge/RQ-FAKE-1', mergedAt: '2026-11-16T00:00:00Z' },
        ]);
        if (key.startsWith('api ')) { apiCalls.push(key); return '{}'; }
        return null;
      },
    }));
    expect(fleetOnly.repos[0]!.prs).toEqual([]);
    expect(fleetOnly.repos[0]!.defaultBranch).toBeNull();
    expect(apiCalls).toEqual([]);
  });

  it('reads bounded per-PR check-rollup CI verdicts for surviving outside PRs only', async () => {
    const rows = [
      { number: 40, title: 'green', author: { login: 'ext-dev' }, headRefName: 'fix/a', mergedAt: '2026-11-15T00:00:00Z' },
      { number: 41, title: 'red', author: { login: 'ext-dev' }, headRefName: 'fix/b', mergedAt: '2026-11-14T00:00:00Z' },
      { number: 42, title: 'pending', author: { login: 'ext-dev' }, headRefName: 'fix/c', mergedAt: '2026-11-13T00:00:00Z' },
      { number: 43, title: 'no checks', author: { login: 'ext-dev' }, headRefName: 'fix/d', mergedAt: '2026-11-12T00:00:00Z' },
      { number: 44, title: 'non-array rollup', author: { login: 'ext-dev' }, headRefName: 'fix/e', mergedAt: '2026-11-11T00:00:00Z' },
      { number: 45, title: 'fleet bridge', author: { login: 'ext-dev' }, headRefName: 'codex-bridge/RQ-X', mergedAt: '2026-11-10T00:00:00Z' },
      { number: 46, title: 'missing field', author: { login: 'ext-dev' }, headRefName: 'fix/f', mergedAt: '2026-11-09T00:00:00Z' },
    ];
    const views: string[] = [];
    const gh: NonNullable<ListOutsidePrOutcomesOptions['gh']> = async (_cwd, args) => {
      const key = args.join(' ');
      if (key === '--version') return 'gh version 2.99.0';
      if (key.startsWith('pr list')) return JSON.stringify(rows);
      if (key.startsWith('pr view')) {
        const n = args[2]!;
        views.push(n);
        if (n === '44') return JSON.stringify({ statusCheckRollup: 'oops' });
        if (n === '46') return '{}';
        const rollups: Record<string, unknown> = {
          '40': [{ name: 'Merge Gate', conclusion: 'SUCCESS', status: 'COMPLETED' }],
          '41': [
            { name: 'Merge Gate', conclusion: 'FAILURE', status: 'COMPLETED' },
            { name: 'test', conclusion: 'SUCCESS', status: 'COMPLETED' },
          ],
          '42': [{ name: 'test', status: 'IN_PROGRESS' }],
          '43': [],
        };
        return JSON.stringify({ statusCheckRollup: rollups[n] });
      }
      return null;
    };
    const result = await listOutsidePrOutcomes(await fixtureOpts({ gh }));
    const byNumber = new Map(result.repos[0]!.prs.map((pr) => [pr.number, pr]));
    expect(byNumber.get(40)?.ci).toBe('success');
    expect(byNumber.get(41)?.ci).toBe('failure');
    expect(byNumber.get(42)?.ci).toBe('pending');
    // An empty rollup is the real "no CI ran" signal, distinct from unreadable evidence.
    expect(byNumber.get(43)?.ci).toBe('none');
    expect(byNumber.get(44)?.ci).toBeNull();
    expect(byNumber.get(46)?.ci).toBeNull();
    // Fleet-branch rows are filtered before the CI pass — they never cost a pr view call.
    expect(views.sort()).toEqual(['40', '41', '42', '43', '44', '46']);
  });

  it('derives area labels from the bounded per-PR files read', async () => {
    const rows = [
      { number: 60, title: 'mixed', author: { login: 'ext-dev' }, headRefName: 'fix/a', mergedAt: '2026-11-15T00:00:00Z' },
      { number: 61, title: 'docs only', author: { login: 'ext-dev' }, headRefName: 'fix/b', mergedAt: '2026-11-14T00:00:00Z' },
      { number: 62, title: 'tests only', author: { login: 'ext-dev' }, headRefName: 'fix/c', mergedAt: '2026-11-13T00:00:00Z' },
      { number: 63, title: 'no files field', author: { login: 'ext-dev' }, headRefName: 'fix/d', mergedAt: '2026-11-12T00:00:00Z' },
      { number: 64, title: 'root files', author: { login: 'ext-dev' }, headRefName: 'fix/e', mergedAt: '2026-11-11T00:00:00Z' },
      { number: 65, title: 'malformed files', author: { login: 'ext-dev' }, headRefName: 'fix/f', mergedAt: '2026-11-10T00:00:00Z' },
    ];
    const files: Record<string, unknown> = {
      '60': [
        { path: 'src/core/router/outcomes.ts', additions: 5, deletions: 1 },
        { path: 'src/cli/metrics.ts', additions: 2, deletions: 0 },
        // Test trees never dilute a change that names a product surface.
        { path: 'test/outcomes.test.ts', additions: 9, deletions: 0 },
        { path: 'README.md', additions: 1, deletions: 0 },
      ],
      '61': [{ path: 'docs/guide.md', additions: 3, deletions: 0 }],
      '62': [
        { path: 'test/foo.test.ts', additions: 4, deletions: 0 },
        { path: 'tests/unit/bar.test.ts', additions: 2, deletions: 0 },
      ],
      '64': [{ path: 'README.md', additions: 1, deletions: 0 }, { path: 'LICENSE', additions: 0, deletions: 0 }],
      // A non-empty files list with no usable path strings is malformed — null, never [].
      '65': [{ additions: 3, deletions: 1 }],
    };
    const gh: NonNullable<ListOutsidePrOutcomesOptions['gh']> = async (_cwd, args) => {
      const key = args.join(' ');
      if (key === '--version') return 'gh version 2.99.0';
      if (key.startsWith('pr list')) return JSON.stringify(rows);
      if (key.startsWith('pr view')) {
        const n = args[2]!;
        return JSON.stringify({ statusCheckRollup: [], ...(n in files ? { files: files[n] } : {}) });
      }
      return null;
    };
    const result = await listOutsidePrOutcomes(await fixtureOpts({ gh }));
    const byNumber = new Map(result.repos[0]!.prs.map((pr) => [pr.number, pr]));
    expect(byNumber.get(60)?.areas).toEqual(['src/cli', 'src/core/router']);
    expect(byNumber.get(61)?.areas).toEqual(['docs']);
    expect(byNumber.get(62)?.areas).toEqual(['test', 'tests/unit']);
    // No files field, root-only files and malformed entries each read honestly.
    expect(byNumber.get(63)?.areas).toBeNull();
    expect(byNumber.get(64)?.areas).toEqual([]);
    expect(byNumber.get(65)?.areas).toBeNull();
  });

  it('honours --days window and drops malformed rows', async () => {
    const rows = [
      ...MERGED_ROWS,
      { number: 'x', title: 'bad', headRefName: 'a', mergedAt: '2026-11-01T00:00:00Z' },
      { number: 14, title: 'no merge time', headRefName: 'a', mergedAt: null },
    ];
    const result = await listOutsidePrOutcomes(await fixtureOpts({ gh: fakeGh(rows), days: 120 }));
    expect(result.windowDays).toBe(120);
    expect(result.repos[0]!.listed).toBe(7);
    expect(result.repos[0]!.prs.some((pr) => pr.number === 10)).toBe(true);
    expect(result.repos[0]!.prs.every((pr) => typeof pr.number === 'number')).toBe(true);
  });

  it('attributes agent by recorded branch/login convention and rolls up per agent', async () => {
    const rows = [
      { number: 20, title: 'devin session', author: { login: 'ext-dev' }, headRefName: 'devin/1700000000-fix-thing', mergedAt: '2026-11-15T00:00:00Z' },
      { number: 21, title: 'cursor session', author: { login: 'ext-dev' }, headRefName: 'cursor/fix-x-a1b2', mergedAt: '2026-11-14T00:00:00Z' },
      { number: 22, title: 'fleet devin task', author: { login: 'ext-dev' }, headRefName: 'ashlr-devin/task-9', mergedAt: '2026-11-13T00:00:00Z' },
      { number: 23, title: 'devin bot', author: { login: 'devin-ai-integration[bot]' }, headRefName: 'fix/bot-branch', mergedAt: '2026-11-12T00:00:00Z' },
      { number: 24, title: 'human branch', author: { login: 'ext-dev' }, headRefName: 'feat/plain', mergedAt: '2026-11-11T00:00:00Z' },
    ];
    // #21 carries a standing revert so the agents tally shows a nonzero reverted count.
    const ledgerPath = join(scratch, 'improve', 'revert-outcomes.jsonl');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(join(scratch, 'improve'), { recursive: true });
    await recordRevertOutcomes([revertRecord(21)], { path: ledgerPath, now: NOW });
    const result = await listOutsidePrOutcomes(await fixtureOpts({
      gh: fakeGh(rows), revertLedgerPath: ledgerPath,
    }));
    const byNumber = new Map(result.repos[0]!.prs.map((pr) => [pr.number, pr]));
    expect(byNumber.get(20)).toMatchObject({ agent: 'devin', model: null });
    expect(byNumber.get(21)).toMatchObject({ agent: 'cursor', model: null, reverted: 'yes' });
    expect(byNumber.get(22)).toMatchObject({ agent: 'devin' });
    expect(byNumber.get(23)).toMatchObject({ agent: 'devin' });
    expect(byNumber.get(24)).toMatchObject({ agent: null, model: null });
    // Sort: prs desc, then agent name with the unattributed (null) bucket
    // first on ties — the same convention the authors rollup applies.
    expect(result.agents).toEqual([
      { agent: 'devin', model: null, prs: 3, reverted: 0, kept: 3, unknown: 0 },
      { agent: null, model: null, prs: 1, reverted: 0, kept: 1, unknown: 0 },
      { agent: 'cursor', model: null, prs: 1, reverted: 1, kept: 0, unknown: 0 },
    ]);
  });

  it('narrows rows and rollups to one author login, case-insensitively, before evidence reads', async () => {
    const views: string[] = [];
    const gh: NonNullable<ListOutsidePrOutcomesOptions['gh']> = async (_cwd, args) => {
      const key = args.join(' ');
      if (key === '--version') return 'gh version 2.99.0';
      if (key.startsWith('pr list')) return JSON.stringify(MERGED_ROWS);
      if (key.startsWith('pr view')) { views.push(args[2]!); return JSON.stringify({ statusCheckRollup: [] }); }
      return null;
    };
    const result = await listOutsidePrOutcomes(await fixtureOpts({ gh, author: '  EXT-Dev ' }));
    const repo = result.repos[0]!;
    // `listed` stays the pre-filter gh count — coverage honesty — while
    // prs carries only the wanted login's in-window rows. The ghost-author
    // row (#13) has no login to match and drops with the rest.
    expect(repo.listed).toBe(7);
    expect(repo.prs.map((pr) => pr.number)).toEqual([7]);
    // Only #7 pays for a per-PR evidence read — other authors' rows never reach it.
    expect(views).toEqual(['7']);
    expect(result.authors).toEqual([
      { author: 'ext-dev', agent: null, model: null, prs: 1, reverted: 0, kept: 1, unknown: 0 },
    ]);
    expect(result.filter).toEqual({ author: 'ext-dev' });
  });

  it('keeps only the wanted agent slug, resolved after declared-agent fills', async () => {
    const rows = [
      // Convention-silent head whose body declares Devin — the fill must count under --agent devin.
      { number: 70, title: 'declared devin', author: { login: 'ext-dev' }, headRefName: 'fix/a', mergedAt: '2026-11-15T00:00:00Z' },
      { number: 71, title: 'convention cursor', author: { login: 'ext-dev' }, headRefName: 'cursor/x-a1b2', mergedAt: '2026-11-14T00:00:00Z' },
      { number: 72, title: 'undeclared', author: { login: 'other-dev' }, headRefName: 'fix/b', mergedAt: '2026-11-13T00:00:00Z' },
    ];
    const gh: NonNullable<ListOutsidePrOutcomesOptions['gh']> = async (_cwd, args) => {
      const key = args.join(' ');
      if (key === '--version') return 'gh version 2.99.0';
      if (key.startsWith('pr list')) return JSON.stringify(rows);
      if (key.startsWith('pr view')) {
        return JSON.stringify({ statusCheckRollup: [], body: args[2] === '70' ? 'Agent used: Devin (SWE-2)' : '' });
      }
      return null;
    };
    const devin = await listOutsidePrOutcomes(await fixtureOpts({ gh, agent: 'devin' }));
    expect(devin.repos[0]!.prs.map((pr) => pr.number)).toEqual([70]);
    expect(devin.agents).toEqual([{ agent: 'devin', model: null, prs: 1, reverted: 0, kept: 1, unknown: 0 }]);
    expect(devin.authors).toEqual([
      { author: 'ext-dev', agent: null, model: null, prs: 1, reverted: 0, kept: 1, unknown: 0 },
    ]);
    expect(devin.filter).toEqual({ agent: 'devin' });

    const cursor = await listOutsidePrOutcomes(await fixtureOpts({ gh, agent: 'cursor' }));
    expect(cursor.repos[0]!.prs.map((pr) => pr.number)).toEqual([71]);
    expect(cursor.agents.map((a) => a.agent)).toEqual(['cursor']);

    // A friendly product spelling resolves to the same recorded slug, and
    // the echo carries the canonical slug, not the input text.
    const spelled = await listOutsidePrOutcomes(await fixtureOpts({ gh, agent: 'Cursor Agent' }));
    expect(spelled.repos[0]!.prs.map((pr) => pr.number)).toEqual([71]);
    expect(spelled.filter).toEqual({ agent: 'cursor' });

    // agent: null keeps only rows with no recorded attribution.
    const unattributed = await listOutsidePrOutcomes(await fixtureOpts({ gh, agent: null }));
    expect(unattributed.repos[0]!.prs.map((pr) => pr.number)).toEqual([72]);
    expect(unattributed.agents).toEqual([
      { agent: null, model: null, prs: 1, reverted: 0, kept: 1, unknown: 0 },
    ]);
    expect(unattributed.filter).toEqual({ agent: null });
  });

  it('composes author and agent filters and echoes both under filter', async () => {
    const rows = [
      { number: 80, title: 'devin by ext', author: { login: 'ext-dev' }, headRefName: 'devin/1-x', mergedAt: '2026-11-15T00:00:00Z' },
      { number: 81, title: 'devin by other', author: { login: 'other-dev' }, headRefName: 'devin/2-y', mergedAt: '2026-11-14T00:00:00Z' },
      { number: 82, title: 'human by ext', author: { login: 'ext-dev' }, headRefName: 'fix/z', mergedAt: '2026-11-13T00:00:00Z' },
    ];
    const result = await listOutsidePrOutcomes(await fixtureOpts({ gh: fakeGh(rows), author: 'ext-dev', agent: 'devin' }));
    expect(result.repos[0]!.prs.map((pr) => pr.number)).toEqual([80]);
    expect(result.filter).toEqual({ author: 'ext-dev', agent: 'devin' });
    // A filter that matches nothing still reports an honest empty set, never an error.
    const none = await listOutsidePrOutcomes(await fixtureOpts({ gh: fakeGh(rows), author: 'nobody' }));
    expect(none.repos[0]!.prs).toEqual([]);
    expect(none.authors).toEqual([]);
    expect(none.agents).toEqual([]);
    expect(none.filter).toEqual({ author: 'nobody' });
  });

  it('fills agent attribution from the declared "Agent used:" line only when convention is silent', async () => {
    const rows = [
      // Convention-silent head + declared Devin → 'devin'.
      { number: 70, title: 'declared devin', author: { login: 'ext-dev' }, headRefName: 'fix/a', mergedAt: '2026-11-15T00:00:00Z' },
      // Convention 'devin' + a conflicting declaration → convention keeps precedence.
      { number: 71, title: 'convention devin', author: { login: 'ext-dev' }, headRefName: 'devin/1700000000-x', mergedAt: '2026-11-14T00:00:00Z' },
      // Two declared products → honest null, never a guess.
      { number: 72, title: 'ambiguous', author: { login: 'ext-dev' }, headRefName: 'fix/b', mergedAt: '2026-11-13T00:00:00Z' },
      // No declaration at all → stays unattributed.
      { number: 73, title: 'undeclared', author: { login: 'ext-dev' }, headRefName: 'fix/c', mergedAt: '2026-11-12T00:00:00Z' },
      // The template's own "local model" example → the honest local bucket.
      { number: 74, title: 'local model', author: { login: 'ext-dev' }, headRefName: 'fix/d', mergedAt: '2026-11-11T00:00:00Z' },
      // Convention 'devin' + a consistent declaration → the declared model rides.
      { number: 75, title: 'convention devin declared model', author: { login: 'ext-dev' }, headRefName: 'devin/3-z', mergedAt: '2026-11-10T00:00:00Z' },
      // One declared product but two distinct model asides → model stays null.
      { number: 76, title: 'ambiguous model', author: { login: 'ext-dev' }, headRefName: 'fix/e', mergedAt: '2026-11-09T00:00:00Z' },
    ];
    const views: Array<{ n: string; fields: string }> = [];
    const bodies: Record<string, string> = {
      '70': '## Agent used (optional)\n\nAgent used: Devin (SWE-2 Max)\n',
      '71': 'Agent used: Cursor',
      '72': 'Agent used: Devin and Cursor',
      '73': 'no declaration here',
      '74': 'Agent used: local model (qwen3-coder)',
      '75': 'Agent used: Devin (SWE-2 Max)',
      '76': 'Agent used: Devin (SWE-2 Max) (SWE-1)',
    };
    const gh: NonNullable<ListOutsidePrOutcomesOptions['gh']> = async (_cwd, args) => {
      const key = args.join(' ');
      if (key === '--version') return 'gh version 2.99.0';
      if (key.startsWith('pr list')) return JSON.stringify(rows);
      if (key.startsWith('pr view')) {
        const n = args[2]!;
        views.push({ n, fields: args[6] ?? '' });
        return JSON.stringify({ statusCheckRollup: [], body: bodies[n] ?? '' });
      }
      return null;
    };
    const result = await listOutsidePrOutcomes(await fixtureOpts({ gh }));
    const byNumber = new Map(result.repos[0]!.prs.map((pr) => [pr.number, pr]));
    expect(byNumber.get(70)).toMatchObject({ agent: 'devin', model: 'swe-2-max' });
    // A convention match the body contradicts keeps the convention agent and no model.
    expect(byNumber.get(71)).toMatchObject({ agent: 'devin', model: null });
    expect(byNumber.get(72)).toMatchObject({ agent: null, model: null });
    expect(byNumber.get(73)).toMatchObject({ agent: null, model: null });
    expect(byNumber.get(74)).toMatchObject({ agent: 'local-model', model: 'qwen3-coder' });
    // A convention match consistent with the declaration carries the declared model.
    expect(byNumber.get(75)).toMatchObject({ agent: 'devin', model: 'swe-2-max' });
    // Several distinct declared models stay null even with one product.
    expect(byNumber.get(76)).toMatchObject({ agent: 'devin', model: null });
    // The agents rollup tallies the FINAL attribution, not the pre-evidence convention value.
    const cell = (slug: string | null) => result.agents.find((a) => a.agent === slug);
    expect(cell('devin')).toMatchObject({ prs: 4, kept: 4 });
    expect(cell('local-model')).toMatchObject({ prs: 1, kept: 1 });
    expect(cell(null)).toMatchObject({ prs: 2, kept: 2 });
    // Every surviving PR pays for the body field now: a convention match
    // can still declare its model, so the read cannot skip it.
    const fieldsFor = (n: string) => views.find((v) => v.n === n)?.fields;
    for (const n of ['70', '71', '72', '73', '74', '75', '76']) {
      expect(fieldsFor(n)).toBe('statusCheckRollup,files,body');
    }
  });
});

const CLOSED_ROWS = [
  {
    number: 30, title: 'closed outside fix', author: { login: 'ext-dev' }, headRefName: 'fix/thing',
    closedAt: '2026-11-16T00:00:00Z', createdAt: '2026-11-10T00:00:00Z',
    latestReviews: [{ author: { login: 'rev-a' } }], reviewDecision: 'CHANGES_REQUESTED',
    additions: 10, deletions: 3, changedFiles: 2,
  },
  { number: 31, title: 'fleet bridge', author: { login: 'ext-dev' }, headRefName: 'codex-bridge/RQ-FAKE-2', closedAt: '2026-11-15T00:00:00Z' },
  { number: 32, title: 'fleet bot', author: { login: 'ashlr-fleet[bot]' }, headRefName: 'fix/bot', closedAt: '2026-11-15T00:00:00Z' },
  { number: 33, title: 'old close', author: { login: 'ext-dev' }, headRefName: 'old/branch', closedAt: '2026-08-01T00:00:00Z' },
  // #34 carries no open/review/diff fields — honest nulls, never guessed zeros.
  { number: 34, title: 'ghost close', author: null, headRefName: 'feat/z', closedAt: '2026-11-14T00:00:00Z' },
];

function fakeClosedGh(rows: unknown = CLOSED_ROWS): NonNullable<ListOutsidePrClosuresOptions['gh']> {
  return async (_cwd, args) => {
    const key = args.join(' ');
    if (key === '--version') return 'gh version 2.99.0';
    if (key.startsWith('pr list')) return JSON.stringify(rows);
    return null;
  };
}

async function closureOpts(extra: Partial<ListOutsidePrClosuresOptions> = {}): Promise<ListOutsidePrClosuresOptions> {
  return {
    runsDir: join(scratch, 'runs-empty'),
    homeDir: scratch,
    workspaceDir: scratch,
    gh: fakeClosedGh(),
    runningJobs: () => [],
    repoIdentity: () => 'acme/widgets',
    now: () => NOW,
    ...extra,
  };
}

describe('listOutsidePrClosures', () => {
  it('lists closed-without-merge outside PRs in-window with the same evidence fields', async () => {
    const result = await listOutsidePrClosures(await closureOpts());
    expect(result.v).toBe(1);
    expect(result.sourceState).toBe('healthy');
    expect(result.windowDays).toBe(30);
    expect(result.repos).toHaveLength(1);
    const repo = result.repos[0]!;
    // Fleet-branch, fleet-bot and out-of-window rows are excluded; closedAt desc.
    expect(repo.listed).toBe(5);
    expect(repo.prs.map((pr) => pr.number)).toEqual([30, 34]);
    const byNumber = new Map(repo.prs.map((pr) => [pr.number, pr]));
    expect(byNumber.get(30)).toMatchObject({
      author: 'ext-dev', agent: null, model: null, closedAt: '2026-11-16T00:00:00.000Z',
      createdAt: '2026-11-10T00:00:00.000Z',
      reviews: { decision: 'CHANGES_REQUESTED', latest: 1 },
      diff: { additions: 10, deletions: 3, changedFiles: 2 },
    });
    // gh's recorded close evidence rides the row; a close carries no
    // merge-only fields at all — no mergedAt member, no reverted verdict.
    expect(byNumber.get(30)).not.toHaveProperty('mergedAt');
    expect(byNumber.get(30)).not.toHaveProperty('reverted');
    expect(byNumber.get(34)).toMatchObject({ author: null, createdAt: null, reviews: null, diff: null });
    expect(JSON.stringify(result)).not.toMatch(/scratch|\/Users\/|github\.com|ghp_|token/i);
  });

  it('asks gh for --state closed and never --state merged', async () => {
    const calls: string[] = [];
    const gh: NonNullable<ListOutsidePrClosuresOptions['gh']> = async (_cwd, args) => {
      const key = args.join(' ');
      calls.push(key);
      if (key === '--version') return 'gh version 2.99.0';
      if (key.startsWith('pr list')) return JSON.stringify(CLOSED_ROWS);
      if (key.startsWith('pr view')) return JSON.stringify({ statusCheckRollup: [] });
      return null;
    };
    const result = await listOutsidePrClosures(await closureOpts({ gh }));
    expect(result.repos[0]!.prs.length).toBeGreaterThan(0);
    const listCalls = calls.filter((c) => c.startsWith('pr list'));
    expect(listCalls).toHaveLength(1);
    expect(listCalls[0]).toContain('--state closed');
    expect(listCalls[0]).not.toContain('--state merged');
  });

  it('reads bounded per-PR CI verdicts for surviving closures only', async () => {
    const rows = [
      { number: 50, title: 'green', author: { login: 'ext-dev' }, headRefName: 'fix/a', closedAt: '2026-11-15T00:00:00Z' },
      { number: 51, title: 'red', author: { login: 'ext-dev' }, headRefName: 'fix/b', closedAt: '2026-11-14T00:00:00Z' },
      { number: 52, title: 'fleet bridge', author: { login: 'ext-dev' }, headRefName: 'codex-bridge/RQ-X', closedAt: '2026-11-13T00:00:00Z' },
      { number: 53, title: 'no rollup', author: { login: 'ext-dev' }, headRefName: 'fix/d', closedAt: '2026-11-12T00:00:00Z' },
    ];
    const views: string[] = [];
    const gh: NonNullable<ListOutsidePrClosuresOptions['gh']> = async (_cwd, args) => {
      const key = args.join(' ');
      if (key === '--version') return 'gh version 2.99.0';
      if (key.startsWith('pr list')) return JSON.stringify(rows);
      if (key.startsWith('pr view')) {
        const n = args[2]!;
        views.push(n);
        if (n === '53') return JSON.stringify({});
        const rollups: Record<string, unknown> = {
          '50': [{ name: 'Merge Gate', conclusion: 'SUCCESS', status: 'COMPLETED' }],
          '51': [{ name: 'test', conclusion: 'FAILURE', status: 'COMPLETED' }],
        };
        return JSON.stringify({
          statusCheckRollup: rollups[n],
          ...(n === '50' ? { files: [{ path: 'src/web-ui/panel.tsx', additions: 4, deletions: 0 }] } : {}),
        });
      }
      return null;
    };
    const result = await listOutsidePrClosures(await closureOpts({ gh }));
    const byNumber = new Map(result.repos[0]!.prs.map((pr) => [pr.number, pr]));
    expect(byNumber.get(50)?.ci).toBe('success');
    expect(byNumber.get(51)?.ci).toBe('failure');
    expect(byNumber.get(53)?.ci).toBeNull();
    // The same files read feeds closure rows: #50's web-ui path derives
    // its area label; the unread rollup on #53 leaves areas null too.
    expect(byNumber.get(50)?.areas).toEqual(['src/web-ui']);
    expect(byNumber.get(51)?.areas).toBeNull();
    expect(byNumber.get(53)?.areas).toBeNull();
    // Fleet-branch rows are filtered before the CI pass — no pr view call for #52.
    expect(views.sort()).toEqual(['50', '51', '53']);
  });

  it('returns missing when gh cannot run at all and degrades on unparseable lists', async () => {
    const missing = await listOutsidePrClosures(await closureOpts({ gh: async () => null }));
    expect(missing).toMatchObject({ sourceState: 'missing', repos: [] });

    const gh: NonNullable<ListOutsidePrClosuresOptions['gh']> = async (_cwd, args) =>
      args.join(' ') === '--version' ? 'gh version 2.99.0' : 'garbage';
    const degraded = await listOutsidePrClosures(await closureOpts({ gh }));
    expect(degraded.sourceState).toBe('degraded');
    expect(degraded.repos[0]).toMatchObject({ state: 'degraded', prs: [] });
  });

  it('attributes agent by the same branch/login convention as the merged read', async () => {
    const rows = [
      { number: 60, title: 'devin session', author: { login: 'ext-dev' }, headRefName: 'devin/1700000000-fix-thing', closedAt: '2026-11-15T00:00:00Z' },
      { number: 61, title: 'human branch', author: { login: 'ext-dev' }, headRefName: 'feat/plain', closedAt: '2026-11-14T00:00:00Z' },
    ];
    const result = await listOutsidePrClosures(await closureOpts({ gh: fakeClosedGh(rows) }));
    const byNumber = new Map(result.repos[0]!.prs.map((pr) => [pr.number, pr]));
    expect(byNumber.get(60)).toMatchObject({ agent: 'devin', model: null });
    expect(byNumber.get(61)).toMatchObject({ agent: null, model: null });
  });

  it('fills agent attribution from the declared "Agent used:" line on closures too', async () => {
    const rows = [
      { number: 80, title: 'declared claude', author: { login: 'ext-dev' }, headRefName: 'fix/a', closedAt: '2026-11-15T00:00:00Z' },
      { number: 81, title: 'convention cursor', author: { login: 'ext-dev' }, headRefName: 'cursor/x-a1b2', closedAt: '2026-11-14T00:00:00Z' },
    ];
    const fieldsSeen: Record<string, string> = {};
    const gh: NonNullable<ListOutsidePrClosuresOptions['gh']> = async (_cwd, args) => {
      const key = args.join(' ');
      if (key === '--version') return 'gh version 2.99.0';
      if (key.startsWith('pr list')) return JSON.stringify(rows);
      if (key.startsWith('pr view')) {
        const n = args[2]!;
        fieldsSeen[n] = args[6] ?? '';
        return JSON.stringify({
          statusCheckRollup: [],
          body: fieldsSeen[n]!.includes('body') ? 'Agent used: Claude Code' : '',
        });
      }
      return null;
    };
    const result = await listOutsidePrClosures(await closureOpts({ gh }));
    const byNumber = new Map(result.repos[0]!.prs.map((pr) => [pr.number, pr]));
    expect(byNumber.get(80)).toMatchObject({ agent: 'claude', model: null });
    // The fetched body declares 'claude' — it contradicts the 'cursor'
    // convention, so the convention agent stands and no model rides.
    expect(byNumber.get(81)).toMatchObject({ agent: 'cursor', model: null });
    // Every surviving closure pays for the body field now: a convention
    // match can still declare its model.
    expect(fieldsSeen['80']).toBe('statusCheckRollup,files,body');
    expect(fieldsSeen['81']).toBe('statusCheckRollup,files,body');
  });
});

describe('listOutsidePrOutcomes enrolled surface', () => {
  /** gh that records each `pr list` cwd and answers every repo with the same merged rows. */
  function recordingGh(rows: unknown = []): { gh: NonNullable<ListOutsidePrOutcomesOptions['gh']>; listCwds: string[] } {
    const listCwds: string[] = [];
    const gh: NonNullable<ListOutsidePrOutcomesOptions['gh']> = async (cwd, args) => {
      const key = args.join(' ');
      if (key === '--version') return 'gh version 2.99.0';
      if (key.startsWith('pr list')) { listCwds.push(cwd); return JSON.stringify(rows); }
      return null;
    };
    return { gh, listCwds };
  }

  it('scans enrolled checkouts beside the active set, using each enrolled path as the gh cwd', async () => {
    const { gh, listCwds } = recordingGh(MERGED_ROWS);
    const result = await listOutsidePrOutcomes(await fixtureOpts({
      gh,
      enrolledRepos: () => ({ repos: ['/enrolled/alpha', '/enrolled/beta'], degraded: false }),
      repoIdentity: (path) => path === '/enrolled/alpha' ? 'acme/alpha' : path === '/enrolled/beta' ? 'acme/beta' : 'acme/widgets',
    }));
    // workspace scratch resolves to acme/widgets; the two enrolled repos join the scan.
    expect(result.repos.map((r) => r.repo).sort()).toEqual(['acme/alpha', 'acme/beta', 'acme/widgets']);
    expect(result.sourceState).toBe('healthy');
    expect(listCwds.sort()).toEqual(['/enrolled/alpha', '/enrolled/beta', scratch].sort());
  });

  it('does not scan an enrolled repo the active set already discovered', async () => {
    const { gh, listCwds } = recordingGh([]);
    const result = await listOutsidePrOutcomes(await fixtureOpts({
      gh,
      // Both enrolled paths resolve to the workspace repo — deduped, never double-scanned.
      enrolledRepos: () => ({ repos: ['/enrolled/one', '/enrolled/two'], degraded: false }),
      repoIdentity: () => 'acme/widgets',
    }));
    expect(result.repos.map((r) => r.repo)).toEqual(['acme/widgets']);
    expect(listCwds).toEqual([scratch]);
  });

  it('skips enrolled paths that cannot prove an owner/name', async () => {
    const { gh } = recordingGh([]);
    const result = await listOutsidePrOutcomes(await fixtureOpts({
      gh,
      enrolledRepos: () => ({ repos: ['/bad/path', '/enrolled/ok', '', 42 as unknown as string], degraded: false }),
      repoIdentity: (path) => path === '/enrolled/ok' ? 'acme/ok' : path === '/bad/path' ? 'not a repo!!' : 'acme/widgets',
    }));
    expect(result.repos.map((r) => r.repo).sort()).toEqual(['acme/ok', 'acme/widgets']);
  });

  it('rotates the enrolled window across hour buckets so every enrolled repo is covered', async () => {
    // 15 enrolled repos, 9 free slots (10 budget - 1 workspace repo) → 2 chunks of 9+6.
    const paths = Array.from({ length: 15 }, (_, i) => `/enrolled/r${i}`);
    const resultAt = async (iso: string) => listOutsidePrOutcomes(await fixtureOpts({
      gh: recordingGh([]).gh,
      enrolledRepos: () => ({ repos: paths, degraded: false }),
      repoIdentity: (path) => path.startsWith('/enrolled/') ? `acme/${path.slice('/enrolled/'.length)}` : 'acme/widgets',
      now: () => new Date(iso),
    }));
    const hour = 3_600_000;
    const t0 = Date.parse(NOW.toISOString());
    const first = await resultAt(new Date(t0).toISOString());
    const second = await resultAt(new Date(t0 + hour).toISOString());
    const firstRepos = new Set(first.repos.map((r) => r.repo));
    const secondRepos = new Set(second.repos.map((r) => r.repo));
    expect(firstRepos.has('acme/widgets')).toBe(true);
    expect(secondRepos.has('acme/widgets')).toBe(true);
    // Disjoint enrolled windows sized 9+6 in whichever order the hour
    // buckets select — no enrolled repo repeats across the two chunks.
    const enrolledFirst = [...firstRepos].filter((r) => r !== 'acme/widgets');
    const enrolledSecond = [...secondRepos].filter((r) => r !== 'acme/widgets');
    expect([enrolledFirst.length, enrolledSecond.length].sort((a, b) => a - b)).toEqual([6, 9]);
    expect(enrolledFirst.some((r) => enrolledSecond.includes(r))).toBe(false);
    // Union covers the whole enrolled surface.
    expect(new Set([...enrolledFirst, ...enrolledSecond]).size).toBe(15);
    // Same hour rescans the same window — deterministic, not random.
    const again = await resultAt(new Date(t0).toISOString());
    expect(again.repos.map((r) => r.repo).sort()).toEqual(first.repos.map((r) => r.repo).sort());
  });

  it('marks the pass degraded when the enrolled surface cannot be fully read', async () => {
    const result = await listOutsidePrOutcomes(await fixtureOpts({
      gh: recordingGh([]).gh,
      enrolledRepos: () => ({ repos: [], degraded: true }),
    }));
    expect(result.sourceState).toBe('degraded');
    expect(result.repos.map((r) => r.repo)).toEqual(['acme/widgets']);
  });

  it('gives discovered repos priority: a full active set leaves no enrolled slots', async () => {
    // Ten job repos fill the whole scan budget — enrolled repos wait for a pass with free slots.
    const jobs = Array.from({ length: 10 }, (_, i) => `RQ-JOB-${i}`);
    const result = await listOutsidePrOutcomes(await fixtureOpts({
      gh: recordingGh([]).gh,
      runningJobs: () => jobs,
      jobWorktree: async (job) => `/wt/${job}`,
      enrolledRepos: () => ({ repos: ['/enrolled/alpha'], degraded: false }),
      repoIdentity: (path) => {
        if (path.startsWith('/wt/')) return `acme/${path.slice('/wt/'.length).toLowerCase()}`;
        if (path === '/enrolled/alpha') return 'acme/alpha';
        return 'acme/widgets';
      },
    }));
    expect(result.repos).toHaveLength(10);
    expect(result.repos.some((r) => r.repo === 'acme/alpha')).toBe(false);
  });
});

describe('outsidePrAgentAttribution', () => {
  it('matches known branch namespaces case-insensitively and requires the slash', () => {
    expect(outsidePrAgentAttribution('devin/1700000000-x', 'ext-dev')).toBe('devin');
    expect(outsidePrAgentAttribution('Devin/1700000000-x', 'ext-dev')).toBe('devin');
    expect(outsidePrAgentAttribution('cursor/fix-x-a1b2', null)).toBe('cursor');
    expect(outsidePrAgentAttribution('claude/feat-x', 'ext-dev')).toBe('claude');
    expect(outsidePrAgentAttribution('copilot/fix-x', 'ext-dev')).toBe('copilot');
    // A bare product name is not the namespace convention.
    expect(outsidePrAgentAttribution('devin', 'ext-dev')).toBeNull();
    // Human conventions and unknown prefixes stay unattributed.
    expect(outsidePrAgentAttribution('fix/thing', 'ext-dev')).toBeNull();
    expect(outsidePrAgentAttribution('feat/x', 'some-agent')).toBeNull();
  });

  it('falls back to known agent-bot author logins, branch winning first', () => {
    expect(outsidePrAgentAttribution('fix/x', 'devin-ai-integration[bot]')).toBe('devin');
    expect(outsidePrAgentAttribution('fix/x', 'App/Devin-AI-Integration')).toBe('devin');
    expect(outsidePrAgentAttribution('fix/x', 'chatgpt-codex-connector[bot]')).toBe('codex');
    expect(outsidePrAgentAttribution('fix/x', 'app/dependabot')).toBe('dependabot');
    // Branch evidence outranks the login: a devin bot author on a cursor branch is cursor work.
    expect(outsidePrAgentAttribution('cursor/x-a1b2', 'devin-ai-integration[bot]')).toBe('cursor');
    // Human logins and ghost authors never attribute on their own.
    expect(outsidePrAgentAttribution('fix/x', 'ext-dev')).toBeNull();
    expect(outsidePrAgentAttribution('fix/x', null)).toBeNull();
    expect(outsidePrAgentAttribution('fix/x', 'github-actions[bot]')).toBeNull();
  });
});

describe('declaredOutsidePrAgent', () => {
  it('reads the template "Agent used:" line case-insensitively anywhere in the body', () => {
    expect(declaredOutsidePrAgent('Agent used: Devin')).toBe('devin');
    expect(declaredOutsidePrAgent('agent used:cursor')).toBe('cursor');
    expect(declaredOutsidePrAgent('## Summary\n\nDid the thing.\n\nAgent used: Claude Code\n\n## Notes')).toBe('claude');
    // Markdown emphasis around the label still parses.
    expect(declaredOutsidePrAgent('**Agent used:** Gemini CLI')).toBe('gemini');
    // Parenthesized model/runtime asides never become the attribution.
    expect(declaredOutsidePrAgent('Agent used: Devin (SWE-2 Max)')).toBe('devin');
    expect(declaredOutsidePrAgent('Agent used: local model (qwen3-coder)')).toBe('local-model');
    // The template's own example spellings.
    expect(declaredOutsidePrAgent('Agent used: GitHub Copilot')).toBe('copilot');
    expect(declaredOutsidePrAgent('Agent used: OpenCode')).toBe('opencode');
    expect(declaredOutsidePrAgent('Agent used: aider')).toBe('aider');
  });

  it('stays null on empty, missing, ambiguous or unrecognized declarations', () => {
    expect(declaredOutsidePrAgent(null)).toBeNull();
    expect(declaredOutsidePrAgent(undefined)).toBeNull();
    expect(declaredOutsidePrAgent(42)).toBeNull();
    expect(declaredOutsidePrAgent('')).toBeNull();
    // The template heading alone declares nothing.
    expect(declaredOutsidePrAgent('## Agent used (optional)\n\nAgent used:\n')).toBeNull();
    expect(declaredOutsidePrAgent('no declaration in this body')).toBeNull();
    expect(declaredOutsidePrAgent('Agent used: my homegrown script')).toBeNull();
    // Two distinct products — one line or two — is an honest unknown.
    expect(declaredOutsidePrAgent('Agent used: Devin and Cursor')).toBeNull();
    expect(declaredOutsidePrAgent('Agent used: Devin\nAgent used: Cursor')).toBeNull();
    // Token boundaries: 'opencode' is not 'open source', 'qwen' is not 'qwen3'.
    expect(declaredOutsidePrAgent('Agent used: open source tooling')).toBeNull();
    expect(declaredOutsidePrAgent('Agent used: qwen3-coder via ollama')).toBeNull();
  });

  it('repeated declarations of the same product still attribute cleanly', () => {
    // The template line left blank plus an agent-appended filled line.
    expect(declaredOutsidePrAgent('Agent used:\n\nAgent used: Devin')).toBe('devin');
    expect(declaredOutsidePrAgent('Agent used: Devin\nAgent used: devin ai')).toBe('devin');
    // An unparseable aside does not veto the one recorded product.
    expect(declaredOutsidePrAgent('Agent used: Devin\nAgent used: my tooling')).toBe('devin');
  });
});

describe('declaredOutsidePrAttribution', () => {
  it('carries the parenthesized model label only with a single resolved product', () => {
    expect(declaredOutsidePrAttribution('Agent used: Devin (SWE-2 Max)')).toEqual({ agent: 'devin', model: 'swe-2-max' });
    expect(declaredOutsidePrAttribution('Agent used: local model (qwen3-coder)')).toEqual({ agent: 'local-model', model: 'qwen3-coder' });
    // Repeated spellings of the same label still resolve to one.
    expect(declaredOutsidePrAttribution('Agent used: Devin (SWE-2) (swe-2)')).toEqual({ agent: 'devin', model: 'swe-2' });
    // No parenthesized aside, an ambiguous product set, or several
    // distinct model asides all keep model null.
    expect(declaredOutsidePrAttribution('Agent used: Devin')).toEqual({ agent: 'devin', model: null });
    expect(declaredOutsidePrAttribution('Agent used: Devin and Cursor (SWE-2)')).toEqual({ agent: null, model: null });
    expect(declaredOutsidePrAttribution('Agent used: Devin (SWE-2) (SWE-1)')).toEqual({ agent: 'devin', model: null });
    // An aside that normalizes to nothing label-shaped contributes no model.
    expect(declaredOutsidePrAttribution('Agent used: Devin (!!!)')).toEqual({ agent: 'devin', model: null });
    // Non-string bodies stay the honest unknown pair.
    expect(declaredOutsidePrAttribution(null)).toEqual({ agent: null, model: null });
    expect(declaredOutsidePrAttribution('no declaration')).toEqual({ agent: null, model: null });
  });
});

describe('outsidePrAgentFilterSlug', () => {
  it('resolves product spellings through the declared-agent alias table', () => {
    expect(outsidePrAgentFilterSlug('devin')).toBe('devin');
    expect(outsidePrAgentFilterSlug('Claude Code')).toBe('claude');
    expect(outsidePrAgentFilterSlug('local model')).toBe('local-model');
    expect(outsidePrAgentFilterSlug('local-model')).toBe('local-model');
    expect(outsidePrAgentFilterSlug('GitHub Copilot')).toBe('copilot');
    expect(outsidePrAgentFilterSlug(' devin-ai-integration[bot] ')).toBe('devin');
  });

  it('maps unattributed to the null bucket and refuses unknown or ambiguous values', () => {
    expect(outsidePrAgentFilterSlug('unattributed')).toBeNull();
    expect(outsidePrAgentFilterSlug('Unattributed')).toBeNull();
    expect(outsidePrAgentFilterSlug('mytool')).toBeUndefined();
    expect(outsidePrAgentFilterSlug('devin cursor')).toBeUndefined();
    expect(outsidePrAgentFilterSlug('')).toBeUndefined();
    expect(outsidePrAgentFilterSlug('qwen3')).toBeUndefined();
  });
});

describe('cmdFleetOutsideOutcomes argument parsing', () => {
  const report: OutsidePrOutcomesV1 = {
    v: 1, generatedAt: '2026-11-20T12:00:00.000Z', sourceState: 'healthy',
    windowDays: 30, since: '2026-10-21T12:00:00.000Z', revertLedger: 'read',
    repos: [], authors: [], agents: [],
  };

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => { vi.restoreAllMocks(); });

  function stubList(calls: ListOutsidePrOutcomesOptions[]) {
    return vi.fn(async (opts: ListOutsidePrOutcomesOptions = {}) => {
      calls.push(opts);
      return { ...report, windowDays: opts.days ?? report.windowDays };
    });
  }

  it('accepts --days <n> and --days=<n> spellings identically', async () => {
    const space: ListOutsidePrOutcomesOptions[] = [];
    expect(await cmdFleetOutsideOutcomes(['--days', '7', '--json'], { list: stubList(space) })).toBe(0);
    expect(space).toEqual([{ days: 7 }]);
    const inline: ListOutsidePrOutcomesOptions[] = [];
    expect(await cmdFleetOutsideOutcomes(['--days=45', '--json'], { list: stubList(inline) })).toBe(0);
    expect(inline).toEqual([{ days: 45 }]);
  });

  it('rejects out-of-range, non-numeric and duplicate --days without calling gh', async () => {
    for (const args of [['--days=0'], ['--days=366'], ['--days=abc'], ['--days='], ['--days=1.5'], ['--days=30', '--days=40'], ['--daysx=5'], ['--days', '--json']]) {
      const calls: ListOutsidePrOutcomesOptions[] = [];
      expect(await cmdFleetOutsideOutcomes([...args, '--json'], { list: stubList(calls) })).toBe(2);
      expect(calls).toEqual([]);
    }
  });

  it('answers --json usage failures with the typed report envelope', async () => {
    const calls: ListOutsidePrOutcomesOptions[] = [];
    const logSpy = vi.mocked(console.log);
    expect(await cmdFleetOutsideOutcomes(['--days=abc'], { list: stubList(calls) })).toBe(2);
    expect(logSpy).not.toHaveBeenCalled();
    expect(await cmdFleetOutsideOutcomes(['--days=abc', '--json'], { list: stubList(calls) })).toBe(2);
    expect(JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]))).toEqual({
      schema: 'fleet.outside-outcomes.v1', readOnly: true,
      error: 'Usage: phm fleet outside-outcomes [--days <n>] [--author <login>] [--agent <product|unattributed>] [--json]',
    });
    expect(calls).toEqual([]);
  });

  it('keeps boolean flags bare: --json=1 and --help=x are usage errors', async () => {
    const calls: ListOutsidePrOutcomesOptions[] = [];
    expect(await cmdFleetOutsideOutcomes(['--json=1'], { list: stubList(calls) })).toBe(2);
    expect(await cmdFleetOutsideOutcomes(['--help=x'], { list: stubList(calls) })).toBe(2);
    expect(calls).toEqual([]);
  });

  it('still answers --help without touching gh', async () => {
    const calls: ListOutsidePrOutcomesOptions[] = [];
    expect(await cmdFleetOutsideOutcomes(['--help'], { list: stubList(calls) })).toBe(0);
    expect(calls).toEqual([]);
  });

  it('accepts --author and --agent in space and = spellings', async () => {
    const calls: ListOutsidePrOutcomesOptions[] = [];
    expect(await cmdFleetOutsideOutcomes(['--author', 'Ext-Dev', '--agent', 'Claude Code', '--json'], { list: stubList(calls) })).toBe(0);
    expect(calls).toEqual([{ days: undefined, author: 'Ext-Dev', agent: 'claude' }]);
    const inline: ListOutsidePrOutcomesOptions[] = [];
    expect(await cmdFleetOutsideOutcomes(['--author=ext-dev', '--agent=local-model', '--json'], { list: stubList(inline) })).toBe(0);
    expect(inline).toEqual([{ days: undefined, author: 'ext-dev', agent: 'local-model' }]);
  });

  it('maps --agent unattributed to the null bucket and passes it through', async () => {
    const calls: ListOutsidePrOutcomesOptions[] = [];
    expect(await cmdFleetOutsideOutcomes(['--agent', 'unattributed', '--json'], { list: stubList(calls) })).toBe(0);
    expect(calls).toEqual([{ days: undefined, author: undefined, agent: null }]);
  });

  it('rejects missing, empty, duplicate and unresolvable filter values without calling gh', async () => {
    for (const args of [
      ['--author'], ['--author='], ['--author', '--json'], ['--author', 'a', '--author', 'b'],
      ['--agent'], ['--agent='], ['--agent', '--json'], ['--agent', 'devin', '--agent', 'cursor'],
      ['--agent', 'not-a-product'], ['--agent', 'devin cursor'], ['--agentx=devin'],
    ]) {
      const calls: ListOutsidePrOutcomesOptions[] = [];
      expect(await cmdFleetOutsideOutcomes([...args, '--json'], { list: stubList(calls) })).toBe(2);
      expect(calls).toEqual([]);
    }
  });
});
