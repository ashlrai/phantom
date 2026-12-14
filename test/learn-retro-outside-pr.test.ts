/**
 * 3.16 outside-PR retros — the retro sweep's fifth source: community-scale
 * merges and unmerged closes recorded in the outside-PR outcome journal
 * (metrics/outside-pr-outcomes.jsonl) become retros and knowledge
 * candidates like every other task end. Journal rows are injected fakes;
 * HOME is isolated by test/setup/home.ts.
 */
import { rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';

import type { OutsidePrClosedJournalRow, OutsidePrOutcomeJournalRow } from '../src/core/fleet/outside-pr-outcome-ledger.js';
import { retroFromOutsidePr, type OutsidePrEndInput } from '../src/core/learn/retro/extract.js';
import { outsidePrEnds, sweepRetros, type RetroSweepDeps } from '../src/core/learn/retro/sweep.js';
import { listRetros, readKnowledge, retroIdFor } from '../src/core/learn/retro/store.js';

const NOW = Date.parse('2026-09-27T12:00:00.000Z');
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();
const SINCE = iso(NOW - 30 * DAY);
const CREATED = '2026-09-27T12:00:00.000Z';

function outcome(over: Partial<OutsidePrOutcomeJournalRow>): OutsidePrOutcomeJournalRow {
  return {
    v: 1,
    kind: 'fleet.outside-pr-outcome.v1',
    at: iso(NOW - DAY),
    repo: 'ashlrai/widget',
    number: 42,
    title: 'Fix flaky parser test',
    author: 'outside-dev',
    agent: 'devin',
    model: 'swe-2',
    mergedAt: iso(NOW - DAY),
    createdAt: iso(NOW - 2 * DAY),
    reviews: { decision: 'APPROVED', latest: 1 },
    ci: 'success',
    diff: { additions: 10, deletions: 4, changedFiles: 2 },
    areas: ['src/parser'],
    baseRefName: 'main',
    baseIsDefault: true,
    reverted: 'no',
    ...over,
  } as OutsidePrOutcomeJournalRow;
}

function closure(over: Partial<OutsidePrClosedJournalRow>): OutsidePrClosedJournalRow {
  return {
    v: 1,
    kind: 'fleet.outside-pr-closed.v1',
    at: iso(NOW - DAY),
    repo: 'ashlrai/widget',
    number: 43,
    title: 'Add CSV export',
    author: 'outside-dev',
    agent: null,
    model: null,
    closedAt: iso(NOW - DAY),
    createdAt: iso(NOW - 2 * DAY),
    reviews: null,
    ci: null,
    diff: null,
    areas: null,
    ...over,
  } as OutsidePrClosedJournalRow;
}

function end(over: Partial<OutsidePrEndInput>): OutsidePrEndInput {
  return {
    repo: 'ashlrai/widget',
    number: 42,
    title: 'Fix flaky parser test',
    agent: 'devin',
    model: 'swe-2',
    endKind: 'merged',
    standing: 'kept',
    endedAt: iso(NOW - DAY),
    reviews: { decision: 'APPROVED', latest: 1 },
    ci: 'success',
    areas: ['src/parser'],
    ...over,
  };
}

describe('outsidePrEnds', () => {
  it('maps standing verdicts to end kinds and windows on the event stamp', () => {
    const ends = outsidePrEnds({
      outcomes: [
        outcome({ number: 1, reverted: 'no', baseIsDefault: true }),
        outcome({ number: 2, reverted: 'yes', baseIsDefault: true }),
        outcome({ number: 3, reverted: 'unknown' }),
        outcome({ number: 4, reverted: 'no', baseIsDefault: false }),
        outcome({ number: 5, mergedAt: iso(NOW - 40 * DAY) }),
        outcome({ number: 6, mergedAt: 'not-a-date' }),
        outcome({ number: 7, mergedAt: iso(NOW + 2 * 60_000) }),
      ],
      closures: [],
    }, SINCE, NOW);
    expect(ends.map((e) => `${e.number}:${e.endKind}:${e.standing}`)).toEqual([
      '1:merged:kept',
      '2:reverted:reverted',
      '3:merged:unknown',
      '4:merged:unknown',
    ]);
  });

  it('a closure superseded by a same-key merge never becomes an end; others do', () => {
    const ends = outsidePrEnds({
      outcomes: [outcome({ number: 7, mergedAt: iso(NOW - DAY) })],
      closures: [
        closure({ number: 7, closedAt: iso(NOW - 2 * DAY) }),
        closure({ number: 8, closedAt: iso(NOW - DAY) }),
        closure({ number: 9, closedAt: iso(NOW - 40 * DAY) }),
        closure({ number: 10, closedAt: 'not-a-date' }),
      ],
    }, SINCE, NOW);
    expect(ends.map((e) => `${e.number}:${e.endKind}`)).toEqual(['7:merged', '8:closed']);
  });
});

describe('retroFromOutsidePr', () => {
  it('a kept merge is a success retro with no root cause and no candidates', () => {
    const r = retroFromOutsidePr(end({}), CREATED);
    expect(r).toMatchObject({
      source: 'outside-pr', endKind: 'merged', rootCause: null, candidates: [],
      taskId: 'ashlrai/widget#42', repo: 'ashlrai/widget', taskKind: 'fix',
    });
    expect(r.sourceKey).toBe('outside-pr:ashlrai/widget#42:merged');
    expect(r.id).toBe(retroIdFor('outside-pr:ashlrai/widget#42:merged'));
    expect(r.happened).toContain('devin');
    expect(r.happened).toContain('swe-2');
    expect(r.happened).toContain('no revert is recorded');
  });

  it('a merge with unverifiable standing says so instead of reading as kept', () => {
    const r = retroFromOutsidePr(end({ standing: 'unknown' }), CREATED);
    expect(r.endKind).toBe('merged');
    expect(r.happened).toContain('unverifiable');
  });

  it('a reverted merge teaches the checks lesson with PR/CI/review evidence', () => {
    const r = retroFromOutsidePr(end({
      endKind: 'reverted', standing: 'reverted',
      ci: 'failure',
      reviews: { decision: 'CHANGES_REQUESTED', latest: 2 },
    }), CREATED);
    expect(r.rootCause).toMatchObject({ code: 'outside-pr:reverted-ci-red' });
    expect(r.happened).toContain('reverted');
    expect(r.happened).toContain('failing at merge');
    expect(r.happened).toContain('asked for changes');
    expect(r.candidates).toHaveLength(1);
    const c = r.candidates[0]!;
    expect(c.scope).toEqual({ repo: 'ashlrai/widget', pathGlobs: ['src/parser/**'], taskKinds: [] });
    expect(c.evidence!.map((e) => e.kind).sort()).toEqual(['ci', 'pr', 'review']);
    expect(c.text).toContain('merged and reverted');
    expect(r.betterPrompt).toContain('CI checks');
  });

  it('a reverted merge with no decisive evidence keeps the generic cause', () => {
    const r = retroFromOutsidePr(end({
      endKind: 'reverted', standing: 'reverted', agent: null, model: null,
      reviews: null, ci: null, areas: null,
    }), CREATED);
    expect(r.rootCause).toMatchObject({ code: 'outside-pr:reverted' });
    expect(r.candidates[0]!.scope.pathGlobs).toEqual([]);
    expect(r.happened).not.toContain('attributed to');
  });

  it('a closed PR with failing checks becomes a CI-failed retro and a scoped candidate', () => {
    const r = retroFromOutsidePr(end({
      endKind: 'closed', standing: null, number: 43, title: 'Add CSV export',
      agent: null, model: null, ci: 'failure', reviews: null, areas: ['docs'],
    }), CREATED);
    expect(r).toMatchObject({ source: 'outside-pr', endKind: 'closed', taskKind: 'feature' });
    expect(r.rootCause).toMatchObject({ code: 'outside-pr:ci-failed' });
    expect(r.candidates).toHaveLength(1);
    expect(r.candidates[0]!.scope).toEqual({ repo: 'ashlrai/widget', pathGlobs: ['docs/**'], taskKinds: ['feature'] });
    expect(r.candidates[0]!.evidence!.some((e) => e.kind === 'ci')).toBe(true);
  });

  it('a closed PR with changes-requested reviews teaches the review lesson', () => {
    const r = retroFromOutsidePr(end({
      endKind: 'closed', standing: null, reviews: { decision: 'CHANGES_REQUESTED', latest: 1 },
    }), CREATED);
    expect(r.rootCause).toMatchObject({ code: 'outside-pr:changes-requested' });
    expect(r.candidates[0]!.text).toContain('changes-requested');
    expect(r.candidates[0]!.evidence![0]).toMatchObject({ kind: 'review', number: 42 });
  });

  it('a closed PR gh returned with zero reviews is unreviewed; one with no evidence stays generic', () => {
    const unreviewed = retroFromOutsidePr(end({
      endKind: 'closed', standing: null, reviews: { decision: null, latest: 0 },
    }), CREATED);
    expect(unreviewed.rootCause).toMatchObject({ code: 'outside-pr:closed-unreviewed' });
    expect(unreviewed.candidates).toHaveLength(0);
    const generic = retroFromOutsidePr(end({
      endKind: 'closed', standing: null, reviews: null, ci: null,
    }), CREATED);
    expect(generic.rootCause).toMatchObject({ code: 'outside-pr:closed' });
    expect(generic.candidates).toHaveLength(0);
    expect(generic.betterPrompt).toBeNull();
  });
});

describe('sweep integration', () => {
  function deps(over: Partial<RetroSweepDeps> = {}): RetroSweepDeps {
    return {
      now: () => NOW,
      readLedger: async () => ({ entries: [], head: null, chain: 'empty', brokenAtSeq: null, reason: null }) as never,
      decidedProposals: () => [],
      loadProposal: () => null,
      cloudTasks: () => [],
      leaderActions: () => [],
      model: null,
      ...over,
    };
  }

  beforeEach(() => {
    rmSync(join(homedir(), '.ashlr'), { recursive: true, force: true });
  });

  it('journal rows become retros and queued knowledge candidates, idempotently', async () => {
    const journal = {
      state: 'read' as const,
      outcomes: [
        outcome({ number: 1, reverted: 'yes', baseIsDefault: true, ci: 'failure' }),
        outcome({ number: 2, reverted: 'no', baseIsDefault: true }),
      ],
      closures: [closure({ number: 3, ci: 'failure', areas: ['src/parser'] })],
    };
    const r = await sweepRetros(deps({ outsidePrJournal: async () => journal }));
    expect(r.unavailable).toEqual([]);
    expect(r.created).toBe(3);
    const retros = await listRetros();
    const byKey = Object.fromEntries(retros.map((x) => [x.sourceKey, x]));
    expect(Object.keys(byKey).sort()).toEqual([
      'outside-pr:ashlrai/widget#1:reverted',
      'outside-pr:ashlrai/widget#2:merged',
      'outside-pr:ashlrai/widget#3:closed',
    ]);
    expect(byKey['outside-pr:ashlrai/widget#1:reverted']!.source).toBe('outside-pr');
    const knowledge = await readKnowledge();
    expect(knowledge.length).toBe(r.candidates);
    expect(knowledge.length).toBeGreaterThan(0);
    expect(knowledge.every((n) => n.status === 'pending' && n.source === 'outside-pr')).toBe(true);
    expect(knowledge.some((n) => n.evidence?.some((e) => e.kind === 'pr' && e.number === 1))).toBe(true);
    // Idempotent like every other source.
    expect((await sweepRetros(deps({ outsidePrJournal: async () => journal }))).created).toBe(0);
  });

  it('a missing journal is a designed absence; unreadable or thrown reads are unavailable', async () => {
    const missing = await sweepRetros(deps({ outsidePrJournal: async () => ({ state: 'missing' as const, outcomes: [], closures: [] }) }));
    expect(missing.unavailable).toEqual([]);
    expect(missing.created).toBe(0);
    const unreadable = await sweepRetros(deps({ outsidePrJournal: async () => ({ state: 'unreadable' as const, outcomes: [], closures: [] }) }));
    expect(unreadable.unavailable).toEqual(['outside-pr']);
    const thrown = await sweepRetros(deps({ outsidePrJournal: async () => { throw new Error('EACCES'); } }));
    expect(thrown.unavailable).toEqual(['outside-pr']);
    // A caller without the dep reads no outside-PR journal at all.
    const none = await sweepRetros(deps());
    expect(none.unavailable).toEqual([]);
  });
});
