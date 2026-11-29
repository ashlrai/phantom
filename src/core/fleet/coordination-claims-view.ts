/** Public, read-only claim projection. Advisory ownership grants no authority. */
import { parseSince } from './agent-messages.js';
import type { FleetBoard } from './coordination.js';

function iso(ms: number): string {
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date.toISOString() : 'unknown';
}

/** The newest-first page the claims read serves; coverage reports what the cap hid. */
const CLAIMS_VIEW_CAP = 50;
/** The task text bound the row displays — `contains` matches this same text so a match is always visible in the row it selects. */
const CLAIM_TASK_MAX = 200;
/** Printable routing label — the same bound the ledger's own id/agent fields carry. */
const IDENT = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
/** The owner/name repo shape the ledger's own claim validation enforces. */
const REPO = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
const CONTAINS_MAX = 512;

/** Resolved claims filters: every field narrows the live claim set, none fabricates rows. */
export interface CoordinationClaimsFilters {
  /** Exact claim id. */
  id?: string;
  /** Lowercase `owner/name` repo key — repo names compare case-insensitively. */
  repo?: string;
  /** Exact holder label; the ledger's agent labels are coordination names, never resolved through the bus registry. */
  agent?: string;
  /** Inclusive lower bound on the claim's `claimedAt` stamp, epoch ms. */
  since?: number;
  /** Exclusive upper bound on the claim's `claimedAt` stamp, epoch ms. */
  before?: number;
  /** Normalized case-insensitive needle matched against the row's repo and displayed task text. */
  contains?: string;
}

/** The stringly flags the CLI hands the parser — the same names `CoordinationClaimsFilters` resolves to. */
export interface CoordinationClaimsFilterInput {
  id?: string;
  repo?: string;
  agent?: string;
  /** `15m`, `2h`, `1d`, epoch ms or an ISO time — the shared parseSince grammar. */
  since?: string;
  before?: string;
  contains?: string;
}

export type CoordinationClaimsQuery = { ok: true; filters: CoordinationClaimsFilters } | { ok: false };

function claimsContainsNeedle(value: string | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  if (value.trim() === '' || value.length > CONTAINS_MAX) return null;
  return value.toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * Shared validation for the claims flags; `now` anchors the relative
 * grammar once per read — the same rules `parseCoordinationReturnsFilters`
 * and `parseCoordinationInboxFilters` apply to the sibling reads. `--since`/
 * `--before` compose one [since, before) window on each claim's `claimedAt`
 * stamp — a claim stamped exactly at `before` never matches, the same
 * exclusive upper bound the bus reads apply.
 */
export function parseCoordinationClaimsFilters(input: CoordinationClaimsFilterInput, now = Date.now()): CoordinationClaimsQuery {
  const filters: CoordinationClaimsFilters = {};
  if (input.id !== undefined) {
    if (!IDENT.test(input.id)) return { ok: false };
    filters.id = input.id;
  }
  if (input.repo !== undefined) {
    if (!REPO.test(input.repo)) return { ok: false };
    filters.repo = input.repo.toLowerCase();
  }
  if (input.agent !== undefined) {
    if (!IDENT.test(input.agent)) return { ok: false };
    filters.agent = input.agent;
  }
  if (input.since !== undefined) {
    const since = parseSince(input.since, now);
    if (since === null) return { ok: false };
    filters.since = since;
  }
  if (input.before !== undefined) {
    const before = parseSince(input.before, now);
    if (before === null) return { ok: false };
    filters.before = before;
  }
  const needle = claimsContainsNeedle(input.contains);
  if (needle === null) return { ok: false };
  if (needle !== undefined) filters.contains = needle;
  return { ok: true, filters };
}

const fold = (text: string): string => text.toLowerCase().replace(/\s+/g, ' ');

/** The displayed task text the row reports — the same 200-char bound `projectCoordinationClaims` applies, so `contains` never selects a match the row cannot show. */
const claimTask = (task: string): string => String(task).slice(0, CLAIM_TASK_MAX);

/**
 * One live claim against the resolved filters — the same slice rule the
 * sibling inbox and returns projections apply: the [since, before) window
 * on `claimedAt`, exact structured matches on id/repo/agent, and the needle
 * as a case-insensitive substring over the row's repo and displayed task
 * text (the same fields the row shows; ids and the holder stay structured).
 */
function claimsRowMatch(claim: { id: string; repo: string; task: string; agent: string; claimedAt: number }, filters: CoordinationClaimsFilters): boolean {
  if (filters.id !== undefined && claim.id !== filters.id) return false;
  if (filters.repo !== undefined && claim.repo.toLowerCase() !== filters.repo) return false;
  if (filters.agent !== undefined && claim.agent !== filters.agent) return false;
  if (filters.since !== undefined && claim.claimedAt < filters.since) return false;
  if (filters.before !== undefined && claim.claimedAt >= filters.before) return false;
  if (filters.contains !== undefined &&
      !fold(`${claim.repo} ${claimTask(claim.task)}`).includes(filters.contains)) return false;
  return true;
}

/** Explicitly select fields so messages, proposals and lease material stay local. */
export function projectCoordinationClaims(board: FleetBoard | null, nowMs: number,
  filters?: CoordinationClaimsFilters) {
  const base = { v: 1 as const, source: 'coordination-ledger' as const, asOf: iso(nowMs) };
  if (board === null || board.state === 'unknown') {
    return { ...base, state: 'unknown' as const, claims: [], expiredClaims: null,
      coverage: { matched: null, omitted: null },
      reason: 'coordination ledger: reader failed' };
  }
  const observationKnown = base.asOf !== 'unknown';
  // Filters narrow the live set before the newest-50 slice, so a filtered
  // read reaches claims the unfiltered cap would hide — the same reason
  // `fleet coordination returns` filters its parsed set. `matched` counts
  // every live claim the filters kept; `omitted` is the filtered
  // truncation, so matched = claims.length + omitted under every filter
  // combination, while unknown state keeps both null, never zeros.
  const matchedRows = filters === undefined ? board.claims : board.claims.filter(claim => claimsRowMatch(claim, filters));
  const matched = matchedRows.length;
  const claims = [...matchedRows]
    .sort((a, b) => b.claimedAt - a.claimedAt)
    .slice(0, CLAIMS_VIEW_CAP)
    .map(c => ({
      id: c.id, repo: c.repo, task: claimTask(c.task), agent: c.agent,
      claimedAt: iso(c.claimedAt), expiresAt: iso(c.expiresAt),
      expiresInSeconds: observationKnown && iso(c.expiresAt) !== 'unknown'
        ? Math.round((c.expiresAt - nowMs) / 1000) : null,
    }));
  return { ...base, state: board.state, claims, expiredClaims: board.expiredClaims,
    coverage: { matched, omitted: matched - claims.length } };
}
