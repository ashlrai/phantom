import { describe, expect, it } from 'vitest';
import type { FleetRepoRow, RepoHold } from '../../../../core/fleet/fleet-types.js';
import { isQuietRepo, orderReposForAttention, repoAttentionSummary } from './repo-table-attention.js';

const NOW = Date.parse('2026-09-24T15:00:00Z');
const RECENT = '2026-09-24T13:00:00Z';
const OLD = '2026-09-23T14:00:00Z';

function repoRow(repo: string, overrides: Partial<FleetRepoRow> = {}): FleetRepoRow {
  return {
    repo,
    stage: 'merge',
    enforcement: 'server',
    lastMergeAt: RECENT,
    mergesToday: 1,
    maxMergesPerDay: 6,
    greenPct7d: null,
    greenTrend: [],
    openFleetPrs: 0,
    holds: [],
    ...overrides,
  };
}

function hold(repo: string): RepoHold {
  return { v: 1, repo, kind: 'owner-hold', reason: 'Paused for review', since: RECENT, until: null, setBy: 'mason', landingId: null };
}

describe('isQuietRepo', () => {
  it.each([
    { lastMergeAt: null, quiet: true },
    { lastMergeAt: OLD, quiet: true },
    { lastMergeAt: 'invalid timestamp', quiet: true },
    { lastMergeAt: RECENT, quiet: false },
    { lastMergeAt: '2026-09-23T15:00:00Z', quiet: false },
  ])('returns $quiet for last merge $lastMergeAt', ({ lastMergeAt, quiet }) => {
    expect(isQuietRepo(repoRow('acme/alpha', { lastMergeAt }), NOW)).toBe(quiet);
  });

  it('excludes held repos and repos outside the grant', () => {
    expect(isQuietRepo(repoRow('acme/alpha', { lastMergeAt: OLD, holds: [hold('acme/alpha')] }), NOW)).toBe(false);
    expect(isQuietRepo(repoRow('acme/beta', { lastMergeAt: null, stage: null }), NOW)).toBe(false);
  });
});

describe('orderReposForAttention', () => {
  it('groups held, quiet, in-grant, and outside-grant repos while preserving server order inside each group', () => {
    const normalFirst = repoRow('acme/zeta');
    const normalSecond = repoRow('acme/alpha');
    const quietFirst = repoRow('acme/yellow', { lastMergeAt: null });
    const quietSecond = repoRow('acme/beta', { lastMergeAt: OLD });
    const heldFirst = repoRow('acme/whale', { lastMergeAt: OLD, holds: [hold('acme/whale')] });
    const heldSecond = repoRow('acme/delta', { stage: null, holds: [hold('acme/delta')] });
    const outsideFirst = repoRow('acme/xray', { stage: null });
    const outsideSecond = repoRow('acme/gamma', { stage: null });
    const rows = Object.freeze([normalFirst, outsideFirst, quietFirst, heldFirst, quietSecond, outsideSecond, heldSecond, normalSecond]);

    const ordered = orderReposForAttention(rows, NOW);
    expect(ordered).not.toBe(rows);
    expect(ordered).toEqual([heldFirst, heldSecond, quietFirst, quietSecond, normalFirst, normalSecond, outsideFirst, outsideSecond]);
  });
});

describe('repoAttentionSummary', () => {
  it('omits zero attention counts', () => {
    expect(repoAttentionSummary([repoRow('acme/alpha'), repoRow('acme/beta'), repoRow('acme/gamma')], NOW)).toBe('3 enrolled');
    expect(repoAttentionSummary([], NOW)).toBe('0 enrolled');
  });

  it('counts held and quiet repos without counting a held repo twice', () => {
    const rows = [
      repoRow('acme/alpha', { lastMergeAt: OLD, holds: [hold('acme/alpha')] }),
      repoRow('acme/beta', { lastMergeAt: null }),
      repoRow('acme/gamma', { lastMergeAt: OLD, stage: null }),
    ];
    expect(repoAttentionSummary(rows, NOW)).toBe('3 enrolled · 1 held · 1 no merge in 24 h');
  });
});
