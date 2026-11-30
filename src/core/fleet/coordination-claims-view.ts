/** Public, read-only claim projection. Advisory ownership grants no authority. */
import { parseSince } from './agent-messages.js';
import { readFleetBoard, type FleetBoard, type FleetClaim } from './coordination.js';

function iso(ms: number): string {
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date.toISOString() : 'unknown';
}

/** The newest-first page the claims read serves; coverage reports what the cap hid. */
const CLAIMS_VIEW_CAP = 50;
const CLAIM_TASK_MAX = 200;
const IDENT = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const REPO = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
const CONTAINS_MAX = 512;

export interface CoordinationClaimsFilters {
  id?: string;
  repo?: string;
  agent?: string;
  since?: number;
  before?: number;
  contains?: string;
}

export type CoordinationClaimsFilterInput = { [Key in keyof CoordinationClaimsFilters | 'claim']?: string };

const fold = (text: string): string => text.toLowerCase().replace(/\s+/g, ' ');
const claimTask = (task: string): string => String(task).slice(0, CLAIM_TASK_MAX);

export function parseCoordinationClaimsFilters(input: CoordinationClaimsFilterInput, now = Date.now()):
  { ok: true; filters: CoordinationClaimsFilters } | { ok: false } {
  const { claim, repo, agent, contains } = input;
  const id = input.id ?? claim;
  if ((input.id !== undefined && claim !== undefined && input.id !== claim) ||
      (id !== undefined && !IDENT.test(id)) || (agent !== undefined && !IDENT.test(agent)) ||
      (repo !== undefined && !REPO.test(repo)) ||
      (contains !== undefined && (contains.length > CONTAINS_MAX || contains.trim() === ''))) {
    return { ok: false };
  }
  const since = input.since === undefined ? undefined : parseSince(input.since, now);
  const before = input.before === undefined ? undefined : parseSince(input.before, now);
  if (since === null || before === null) return { ok: false };
  return { ok: true, filters: { id, repo: repo?.toLowerCase(), agent, since, before,
    contains: contains === undefined ? undefined : fold(contains).trim() } };
}

function matchesClaim(claim: FleetClaim, filters: CoordinationClaimsFilters): boolean {
  if (filters.id !== undefined && claim.id !== filters.id) return false;
  if (filters.repo !== undefined && claim.repo.toLowerCase() !== filters.repo) return false;
  if (filters.agent !== undefined && claim.agent !== filters.agent) return false;
  if (filters.since !== undefined && claim.claimedAt < filters.since) return false;
  if (filters.before !== undefined && claim.claimedAt >= filters.before) return false;
  return filters.contains === undefined || fold(`${claim.repo} ${claimTask(claim.task)} ${claim.agent}`).includes(filters.contains);
}

/** Explicitly select fields so messages, proposals and lease material stay local. */
export function projectCoordinationClaims(board: FleetBoard | null, nowMs: number, filters?: CoordinationClaimsFilters) {
  const base = { v: 1 as const, source: 'coordination-ledger' as const, asOf: iso(nowMs) };
  if (board === null || board.state === 'unknown') {
    return { ...base, state: 'unknown' as const, claims: [], expiredClaims: null,
      coverage: { parsedTotal: null, matched: null, omitted: null },
      reason: 'coordination ledger: reader failed' };
  }
  const observationKnown = base.asOf !== 'unknown';
  const parsedTotal = board.claims.length;
  const matchedRows = filters ? board.claims.filter(claim => matchesClaim(claim, filters)) : [...board.claims];
  const matched = matchedRows.length;
  const claims = matchedRows
    .sort((a, b) => b.claimedAt - a.claimedAt)
    .slice(0, CLAIMS_VIEW_CAP)
    .map(c => ({
      id: c.id, repo: c.repo, task: claimTask(c.task), agent: c.agent,
      claimedAt: iso(c.claimedAt), expiresAt: iso(c.expiresAt),
      expiresInSeconds: observationKnown && iso(c.expiresAt) !== 'unknown'
        ? Math.round((c.expiresAt - nowMs) / 1000) : null,
    }));
  return { ...base, state: board.state, claims, expiredClaims: board.expiredClaims,
    coverage: { parsedTotal, matched, omitted: matched - claims.length } };
}

export function readCoordinationClaims(filters: CoordinationClaimsFilters, now = Date.now()) {
  let board: FleetBoard | null = null;
  try { board = readFleetBoard({ now, reap: false }); } catch { /* unknown stays unknown */ }
  return projectCoordinationClaims(board, now, filters);
}
