/** Public, read-only claim projection. Advisory ownership grants no authority. */
import { parseSince } from './agent-messages.js';
import type { FleetBoard, FleetClaim } from './coordination.js';

function iso(ms: number): string {
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date.toISOString() : 'unknown';
}

/** The newest-first page the claims read serves; coverage reports what the cap hid. */
const CLAIMS_VIEW_CAP = 50;

/** Printable routing label — the same bound the ledger's own id/from/to/agent fields carry. */
const IDENT = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
/** The owner/name repo shape claim acquisition itself accepts. */
const REPO = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
const CONTAINS_MAX = 512;

/** Resolved claims filters: every field narrows the live claim set, none fabricates rows. */
export interface CoordinationClaimsFilters {
  /** Exact claim id — the structured key, never a substring. */
  claim?: string;
  /** Lowercase `owner/name` repo key — repo names compare case-insensitively. */
  repo?: string;
  /** Exact claim-owner label; the ledger's agent labels are coordination names, never resolved through the bus registry. */
  agent?: string;
  /** Inclusive lower bound on the claim's `claimedAt` stamp, epoch ms. */
  since?: number;
  /** Exclusive upper bound on the claim's `claimedAt` stamp, epoch ms. */
  before?: number;
  /** Normalized case-insensitive needle matched against the row's repo, task and agent text. */
  contains?: string;
}

/** The stringly flags the CLI and MCP callers hand the parser — the same names `CoordinationClaimsFilters` resolves to. */
export interface CoordinationClaimsFilterInput {
  claim?: string;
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
 * Shared validation for the claims flags; `now` anchors the relative grammar
 * once per read — the same rules `parseCoordinationReturnsFilters` applies to
 * the sibling returns read, minus the receipt-only verdict key and with the
 * claim owner spelled `agent`, the label every coordination write already
 * takes. `--since`/`--before` compose one [since, before) window on each
 * claim's `claimedAt` stamp — a claim stamped exactly at `before` never
 * matches, the same exclusive upper bound the bus reads apply.
 */
export function parseCoordinationClaimsFilters(input: CoordinationClaimsFilterInput, now = Date.now()): CoordinationClaimsQuery {
  const filters: CoordinationClaimsFilters = {};
  if (input.claim !== undefined) {
    if (!IDENT.test(input.claim)) return { ok: false };
    filters.claim = input.claim;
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

/**
 * One live claim against the resolved filters — the same slice rule the
 * returns projection applies: the [since, before) window on `claimedAt`,
 * exact structured matches on claim/repo/agent, and the needle as a
 * case-insensitive substring over the row's repo, task and agent text (the
 * same fields the row displays; the claim id stays structured).
 */
function claimsRowMatch(claim: FleetClaim, filters: CoordinationClaimsFilters): boolean {
  if (filters.claim !== undefined && claim.id !== filters.claim) return false;
  if (filters.repo !== undefined && claim.repo.toLowerCase() !== filters.repo) return false;
  if (filters.agent !== undefined && claim.agent !== filters.agent) return false;
  if (filters.since !== undefined && claim.claimedAt < filters.since) return false;
  if (filters.before !== undefined && claim.claimedAt >= filters.before) return false;
  if (filters.contains !== undefined &&
      !fold(`${claim.repo} ${claim.task} ${claim.agent}`).includes(filters.contains)) return false;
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
  // the claims the filters kept; `omitted` is the filtered truncation, so
  // matched = claims.length + omitted under every filter combination, with
  // nulls (never zeros) while the ledger state is unknown.
  const matchedRows = filters === undefined ? board.claims : board.claims.filter(claim => claimsRowMatch(claim, filters));
  const matched = matchedRows.length;
  const claims = [...matchedRows]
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
