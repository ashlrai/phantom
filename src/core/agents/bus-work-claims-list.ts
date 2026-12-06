/**
 * `agents bus work claims`: the durable per-envelope work-claim journal —
 * the `bus-work-claims` table `mutateBusWorkClaim` writes one row per
 * claimed bus receipt into (id, cursor, receivedAt, owner, leaseUntil,
 * completedAt). Unlike the coordination `claim list` read — which shows
 * only live leases and drops a settled row the moment release or complete
 * splices it — this journal is the authoritative per-receipt record: it
 * retains `completedAt` completion tombstones and the exact
 * `<id>:<cursor>:<receivedAt>` receipt coordinates until the receipt TTL
 * sweeps them, so "which envelopes did I claim, and did I finish them" is
 * answerable after the coordination mirror is gone. Every field is a
 * structured label, stamp or count — the fencing token never leaves
 * `bus-work-claims.ts` — so a `--contains` match is always visible in the
 * row it selects. Rows sort newest `receivedAt` first (the claimed
 * envelope's arrival, id then cursor breaking ties), the recency order a
 * claim-journal read wants; `source` keeps the store state honest —
 * `missing` is a verified-empty table, `unavailable` means claims are
 * unknown, not absent.
 */
import { CLAIM_MAX_ROWS, inspectBusWorkClaims, type BusWorkClaimView } from '../fleet/bus-work-claims.js';
import { readAgentRegistry, resolveAgent, type AgentRegistry } from './bus-identity.js';
import { busReadContains, busReadContainsMatch } from './bus-unified.js';

/** The lifecycle state one journal row reports, computed against the read clock. */
export type BusWorkClaimState = 'live' | 'completed' | 'expired';

/** Every state the journal classifier can report, for CLI/API argument checks. */
export const BUS_WORK_CLAIM_STATES: readonly BusWorkClaimState[] = ['live', 'completed', 'expired'];

/** A journal row plus its computed lifecycle state. */
export interface BusWorkClaimRow extends BusWorkClaimView {
  state: BusWorkClaimState;
}

export interface BusWorkClaimsListOptions {
  /** Fleet root the journal lives under; defaults to the shared fleet root. */
  root?: string;
  /** Injectable clock for tests; defaults to Date.now(). */
  now?: number;
  /**
   * When set, only rows in this lifecycle state — `live` (lease still
   * held), `completed` (settled with `completedAt`) or `expired` (lease
   * lapsed unsettled). Absent lists every retained row, so the completed
   * and expired history the journal uniquely keeps stays visible.
   */
  state?: string;
  /**
   * When set, only rows whose claim owner matches this routing ref — a
   * handle, `agent:<handle>`, stable id or alias. A ref that resolves
   * through the identity registry matches every label of that identity; an
   * unresolvable ref, or an unreadable registry, matches the exact owner
   * label only — the same rule `claim list --owner` applies.
   */
  owner?: string;
  /**
   * When set, drop rows whose claim owner matches this routing ref — the
   * same identity-label resolution `owner` applies, inverted. Composes
   * with `owner`: a holder both included and excluded lists nothing.
   */
  excludeOwner?: string;
  /** When set, only the row journaled for this exact bus envelope id. */
  id?: string;
  /**
   * When set, only rows whose `receivedAt` — the claimed envelope's arrival
   * stamp — lands at or after this epoch-ms cutoff: the inclusive lower
   * bound every bus read's `--since` applies.
   */
  since?: number;
  /**
   * When set, only rows whose `receivedAt` lands strictly before this
   * epoch-ms cutoff — the exclusive upper bound composing with `since`
   * into one `[since, before)` window, the same rule every bus read's
   * `--before` applies.
   */
  before?: number;
  /**
   * When set, keep only rows whose rendered fields carry this needle — the
   * same `busReadContains`/`busReadContainsMatch` rule every bus read's
   * `--contains` applies, matched over the fields the list renders: `id`,
   * `owner` and `state`, so a match is always visible in the row it
   * selects.
   */
  contains?: string;
  /**
   * When set, keep the first rows of the filtered order — newest
   * `receivedAt` first — and report `matched` (the filtered total before
   * the slice) and `omitted` (the rows beyond the shown page): the same
   * honest-truncation pair `claim list --limit` and `work statuses --limit`
   * report, so a cut never passes a truncated slice off as the whole
   * journal.
   */
  limit?: number;
}

/** The journal's own row bound — a page can cover the whole table. */
export const BUS_WORK_CLAIMS_LIMIT_MAX = CLAIM_MAX_ROWS;

/** How an `owner`/`excludeOwner` filter resolved, so a label match is never mistaken for identity proof. */
export interface BusWorkClaimsOwnerMatch {
  /** The routing ref exactly as passed. */
  ref: string;
  /** Stable id the ref resolved to; null means rows matched the exact owner label only. */
  identity: string | null;
  /** Registry state behind the resolution; 'unavailable' means same-identity labels may be missed. */
  registry: 'missing' | 'available' | 'unavailable';
}

export type BusWorkClaimsListResult =
  | { status: 'ok'; source: 'missing' | 'available'; claims: BusWorkClaimRow[]; asOf: string;
      owner?: BusWorkClaimsOwnerMatch; excludeOwner?: BusWorkClaimsOwnerMatch;
      /** Rows the filters kept before a `limit` page — present only when `limit` was given. */
      matched?: number;
      /** Matched rows beyond the shown page — present only when `limit` was given. */
      omitted?: number }
  | { status: 'invalid' | 'unavailable'; asOf: string };

const OWNER_LABEL = /^[\x21-\x7e]{1,256}$/;
/** The printable routing-label bound bus envelope ids share — the claim `id` grammar: 1-128 chars. */
const ID_LABEL = /^[\x21-\x7e]{1,128}$/;

/**
 * The lifecycle state one journal row reports against the read clock: a
 * `completedAt` tombstone is `completed` whatever the lease clock says (a
 * completion always precedes the lease it settled); otherwise a lease
 * still in the future is `live` and a lapsed one `expired`. The receipt
 * TTL bounds `leaseUntil`, so a TTL-dead row can never read `live`.
 */
function busWorkClaimState(claim: BusWorkClaimView, now: number): BusWorkClaimState {
  if (claim.completedAt !== null) return 'completed';
  return claim.leaseUntil > now ? 'live' : 'expired';
}

/** The claim-row fields `contains` searches: the row's own rendered text, never a field the list hides. */
function busWorkClaimRowContains(row: BusWorkClaimRow, needle: string): boolean {
  return busReadContainsMatch(row.id, needle) ||
    busReadContainsMatch(row.owner, needle) ||
    busReadContainsMatch(row.state, needle);
}

export function listBusWorkClaims(options: BusWorkClaimsListOptions = {}): BusWorkClaimsListResult {
  const now = options.now ?? Date.now();
  const asOf = new Date(now).toISOString();
  const id = options.id;
  if (id !== undefined && !ID_LABEL.test(id)) return { status: 'invalid', asOf };
  const owner = options.owner;
  if (owner !== undefined && !OWNER_LABEL.test(owner)) return { status: 'invalid', asOf };
  const excludeOwner = options.excludeOwner;
  if (excludeOwner !== undefined && !OWNER_LABEL.test(excludeOwner)) return { status: 'invalid', asOf };
  const state = options.state;
  if (state !== undefined && !(BUS_WORK_CLAIM_STATES as readonly string[]).includes(state)) {
    return { status: 'invalid', asOf };
  }
  const containsNeedle = busReadContains(options.contains);
  if (containsNeedle === null) return { status: 'invalid', asOf };
  const since = options.since;
  if (since !== undefined && (!Number.isSafeInteger(since) || since < 0)) return { status: 'invalid', asOf };
  const before = options.before;
  if (before !== undefined && (!Number.isSafeInteger(before) || before < 0)) return { status: 'invalid', asOf };
  const limit = options.limit;
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > BUS_WORK_CLAIMS_LIMIT_MAX)) {
    return { status: 'invalid', asOf };
  }
  const inspected = inspectBusWorkClaims(options.root);
  if (inspected.source === 'unavailable') return { status: 'unavailable', asOf };
  let rows: BusWorkClaimRow[] = inspected.claims.map(claim => ({ ...claim, state: busWorkClaimState(claim, now) }));
  let ownerMatch: BusWorkClaimsOwnerMatch | undefined;
  let excludeOwnerMatch: BusWorkClaimsOwnerMatch | undefined;
  // One registry read serves both owner filters; each reports how its ref resolved.
  const registryRead = owner === undefined && excludeOwner === undefined ? undefined : readAgentRegistry({ root: options.root });
  const registry: AgentRegistry | undefined = registryRead?.status === 'ok' ? registryRead.registry : undefined;
  const registryState = registryRead === undefined ? 'missing' : registryRead.status === 'ok' ? registryRead.source : 'unavailable';
  const resolved = new Map<string, string | undefined>();
  const ownerId = (label: string): string | undefined => {
    if (!resolved.has(label)) resolved.set(label, registry === undefined ? undefined : resolveAgent(registry, label)?.id);
    return resolved.get(label);
  };
  // A ref that resolves through the registry matches every label of that
  // identity; an unresolvable ref or unreadable registry keeps exact-label
  // matching, so unknown identity state never widens or narrows a filter.
  const identityOf = (ref: string): string | undefined =>
    registry === undefined ? undefined : resolveAgent(registry, ref)?.id;
  if (owner !== undefined) {
    const identity = identityOf(owner);
    ownerMatch = { ref: owner, identity: identity ?? null, registry: registryState };
    rows = rows.filter(row => identity === undefined ? row.owner === owner : ownerId(row.owner) === identity);
  }
  if (excludeOwner !== undefined) {
    const identity = identityOf(excludeOwner);
    excludeOwnerMatch = { ref: excludeOwner, identity: identity ?? null, registry: registryState };
    rows = rows.filter(row => !(identity === undefined ? row.owner === excludeOwner : ownerId(row.owner) === identity));
  }
  if (id !== undefined) rows = rows.filter(row => row.id === id);
  if (state !== undefined) rows = rows.filter(row => row.state === state);
  if (containsNeedle !== undefined) rows = rows.filter(row => busWorkClaimRowContains(row, containsNeedle));
  if (since !== undefined || before !== undefined) {
    rows = rows.filter(row =>
      (since === undefined || row.receivedAt >= since) && (before === undefined || row.receivedAt < before));
  }
  // Newest claimed envelope first — the recency order a claim-journal read
  // wants — with id then cursor breaking ties so the order is deterministic.
  rows.sort((a, b) => (b.receivedAt > a.receivedAt ? 1 : b.receivedAt < a.receivedAt ? -1 :
    a.id < b.id ? -1 : a.id > b.id ? 1 : a.cursor - b.cursor));
  // The page bound applies last, over the fully filtered list, so `matched`/
  // `omitted` count exactly what the other filters kept — the same
  // honest-truncation pair `claim list --limit` reports.
  const page = limit === undefined ? { claims: rows } :
    { claims: rows.slice(0, limit), matched: rows.length, omitted: rows.length - Math.min(limit, rows.length) };
  return { status: 'ok', source: inspected.source, claims: page.claims, asOf,
    ...(page.matched === undefined ? {} : { matched: page.matched, omitted: page.omitted }),
    ...(ownerMatch === undefined ? {} : { owner: ownerMatch }),
    ...(excludeOwnerMatch === undefined ? {} : { excludeOwner: excludeOwnerMatch }) };
}
