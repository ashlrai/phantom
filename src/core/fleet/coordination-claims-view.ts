/** Public, read-only claim projection. Advisory ownership grants no authority. */
import type { FleetBoard } from './coordination.js';

function iso(ms: number): string {
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date.toISOString() : 'unknown';
}

/** The newest-first page the claims read serves; coverage reports what the cap hid. */
const CLAIMS_VIEW_CAP = 50;

/** Explicitly select fields so messages, proposals and lease material stay local. */
export function projectCoordinationClaims(board: FleetBoard | null, nowMs: number) {
  const base = { v: 1 as const, source: 'coordination-ledger' as const, asOf: iso(nowMs) };
  if (board === null || board.state === 'unknown') {
    return { ...base, state: 'unknown' as const, claims: [], expiredClaims: null,
      coverage: { matched: null, omitted: null },
      reason: 'coordination ledger: reader failed' };
  }
  const observationKnown = base.asOf !== 'unknown';
  // `matched` counts every live claim the ledger reported before the newest-50
  // slice; `omitted` is the truncation the cap hid, so matched = claims.length
  // + omitted on every read — the same coverage contract the returns view
  // reports, with nulls (never zeros) while the ledger state is unknown.
  const matched = board.claims.length;
  const claims = [...board.claims]
    .sort((a, b) => b.claimedAt - a.claimedAt)
    .slice(0, CLAIMS_VIEW_CAP)
    .map(c => ({
      id: c.id, repo: c.repo, task: String(c.task).slice(0, 200), agent: c.agent,
      claimedAt: iso(c.claimedAt), expiresAt: iso(c.expiresAt),
      expiresInSeconds: observationKnown && iso(c.expiresAt) !== 'unknown'
        ? Math.round((c.expiresAt - nowMs) / 1000) : null,
    }));
  return { ...base, state: board.state, claims, expiredClaims: board.expiredClaims,
    coverage: { matched, omitted: matched - claims.length } };
}
