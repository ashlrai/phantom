/**
 * `agents bus work statuses`: the durable per-job status registry — the
 * coordination `statuses` table every accepted `work.status` post writes
 * through `setWorkStatus`. One row per job id holds the last recorded
 * status, announcer, provider, repo and claim-key scope; unlike the work
 * feed's retained envelopes it survives feed retention, so "what status
 * did job X last report" stays answerable after the receipts roll off.
 * This read is the agent-facing view of that table: the same store
 * `agents bus status` counts and `claim list` joins claims against, but
 * listing the rows themselves. Every field is structured — job id, owner
 * label, provider, repo slug, claim keys, a `WORK_STATUSES` member and an
 * epoch-ms stamp — so a `--contains` match is always visible in the row
 * it selects and no free-text detail ever leaves the store. Each shown
 * row also joins the live coordination holds over its declared claim
 * keys — the same `busWorkFeedClaimOverlapIndex` verdict `work mine`'s
 * statuses section and the feed's `--claims` join apply — so a
 * feed-forgotten job's last status answers "who holds its claims" in the
 * one read that still lists it, coverage always complete because the
 * same `listCoordination` call that produced the rows lists every claim.
 * Rows sort
 * newest `updatedAt` first (job id breaks ties), the recency order a
 * status registry read wants; `source` keeps the store state honest —
 * `missing` is a verified-empty table, `unavailable` means statuses are
 * unknown, not absent.
 */
import { COORDINATION_STATUS_MAX_ROWS, listCoordination, type CoordinationOrigin, type WorkStatusView } from './claim-store.js';
import { readAgentRegistry, resolveAgent, type AgentRegistry } from './bus-identity.js';
import { busReadContains, busReadContainsMatch } from './bus-unified.js';
import { busWorkFeedClaimOverlapIndex, busWorkFeedRepoKey } from './bus-work-feed-read.js';
import { providerSchema, WORK_STATUSES } from './bus-v2-schema.js';

export interface BusWorkStatusesOptions {
  /** Coordination store root; defaults to the shared fleet root. */
  root?: string;
  /** Injectable clock for tests; defaults to Date.now(). */
  now?: number;
  /** When set, only the row recorded for this exact job id. */
  job?: string;
  /**
   * When set, only rows whose announcer owner matches this routing ref — a
   * handle, `agent:<handle>`, stable id or alias. A ref that resolves
   * through the identity registry matches every label of that identity; an
   * unresolvable ref, or an unreadable registry, matches the exact owner
   * label only — the same rule `claim list --owner` applies.
   */
  owner?: string;
  /**
   * When set, drop rows whose announcer owner matches this routing ref —
   * the same identity-label resolution `owner` applies, inverted. Composes
   * with `owner`: a holder both included and excluded lists nothing.
   */
  excludeOwner?: string;
  /** When set, only rows whose recorded status is this `WORK_STATUSES` member. */
  status?: string;
  /**
   * When set, only rows whose recorded provider is this `PROVIDERS` member —
   * the same closed enum and exact match `work feed --provider` validates
   * against, so "what status did one provider's jobs last report" is one
   * filtered read on both surfaces and the flag can never disagree about
   * what a provider name means.
   */
  provider?: string;
  /**
   * When set, only rows whose recorded repo equals this `owner/name` slug —
   * the same lowercase normalization `work feed --repo` and `claim list
   * --repo` apply; the stored repo is already a validated slug, so the
   * comparison is case-insensitive equality.
   */
  repo?: string;
  /**
   * When set, only rows whose `updatedAt` lands at or after this epoch-ms
   * cutoff — the inclusive lower bound every bus read's `--since` applies.
   */
  since?: number;
  /**
   * When set, only rows whose `updatedAt` lands strictly before this
   * epoch-ms cutoff — the exclusive upper bound every bus read's `--before`
   * applies.
   */
  before?: number;
  /**
   * When set, keep only rows whose rendered fields carry this needle — the
   * same `busReadContains`/`busReadContainsMatch` rule every bus read's
   * `--contains` applies, matched over the fields the list renders:
   * `jobId`, `owner`, `provider`, `repo`, `status` and each `claimKeys`
   * entry, so a match is always visible in the row it selects.
   */
  contains?: string;
  /**
   * When set, keep the first rows of the filtered order — newest
   * `updatedAt` first — and report `matched` (the filtered total before
   * the slice) and `omitted` (the rows beyond the shown page): the same
   * honest-truncation pair `claim list --limit` and the work feed's page
   * bound report, so a cut never passes a truncated slice off as the
   * whole registry.
   */
  limit?: number;
}

/** The statuses registry's own row bound — a page can cover the whole table. */
export const BUS_WORK_STATUSES_LIMIT_MAX = COORDINATION_STATUS_MAX_ROWS;

/** One live coordination hold blocking a status row's declared claim key — who holds it and until when, never fencing tokens or lease source ids. */
export interface BusWorkStatusHold {
  /** The status row's declared claim key the hold blocks — the same key `claimKeys` carries. */
  claimKey: string;
  /** Owner label of the blocking claim — a coordination name, never a resolved identity. */
  owner: string;
  /** Epoch-ms lease deadline the hold runs until. */
  leaseUntil: number;
  /** Claim origin class — `resource`, `message`, `team`, `board` or `queue`, the same union the coordination view reports. */
  origin: CoordinationOrigin | 'queue';
}

/**
 * A registry row plus its live claim coverage — the same join `agents bus
 * work mine`'s statuses section computes over the same coordination read,
 * so the standalone list and the digest can never disagree on which of a
 * job's declared keys are held. `held` is true when a declared key has a
 * live hold; `heldKeys`/`freeKeys` partition `claimKeys` in declaration
 * order; `holders` names each blocking claim capped at
 * `BUS_WORK_STATUS_HOLDERS_MAX` per row and `holdersTruncated` marks the
 * cut. Hold coverage is always complete here — a statuses row exists only
 * when the coordination read is `available`, which lists every claim row —
 * so the tri-state the feed sections report never applies.
 */
export interface BusWorkStatusRow extends WorkStatusView {
  held: boolean;
  heldKeys: string[];
  freeKeys: string[];
  holders: BusWorkStatusHold[];
  holdersTruncated: boolean;
}

/** How an `owner`/`excludeOwner` filter resolved, so a label match is never mistaken for identity proof. */
export interface BusWorkStatusesOwnerMatch {
  /** The routing ref exactly as passed. */
  ref: string;
  /** Stable id the ref resolved to; null means rows matched the exact owner label only. */
  identity: string | null;
  /** Registry state behind the resolution; 'unavailable' means same-identity labels may be missed. */
  registry: 'missing' | 'available' | 'unavailable';
}

export type BusWorkStatusesResult =
  | { status: 'ok'; source: 'missing' | 'available'; statuses: BusWorkStatusRow[]; asOf: string;
      owner?: BusWorkStatusesOwnerMatch; excludeOwner?: BusWorkStatusesOwnerMatch;
      /** Rows the filters kept before a `limit` page — present only when `limit` was given. */
      matched?: number;
      /** Matched rows beyond the shown page — present only when `limit` was given. */
      omitted?: number }
  | { status: 'invalid' | 'unavailable'; asOf: string };

const OWNER_LABEL = /^[\x21-\x7e]{1,256}$/;
/** The printable routing-label bound job ids share — the feed `--job` grammar: 1-128 chars. */
const JOB_LABEL = /^[\x21-\x7e]{1,128}$/;
/** Live hold entries one status row shows before `holdersTruncated` marks the cut — the same per-row cap `work mine`'s statuses section applies. */
const BUS_WORK_STATUS_HOLDERS_MAX = 20;

/** The status-row fields `contains` searches: the row's own rendered text, never a field the list hides. */
function busWorkStatusRowContains(row: WorkStatusView, needle: string): boolean {
  return busReadContainsMatch(row.jobId, needle) ||
    busReadContainsMatch(row.owner, needle) ||
    busReadContainsMatch(row.provider, needle) ||
    busReadContainsMatch(row.repo, needle) ||
    busReadContainsMatch(row.status, needle) ||
    row.claimKeys.some(key => busReadContainsMatch(key, needle));
}

export function listBusWorkStatuses(options: BusWorkStatusesOptions = {}): BusWorkStatusesResult {
  const now = options.now ?? Date.now();
  const asOf = new Date(now).toISOString();
  const job = options.job;
  if (job !== undefined && !JOB_LABEL.test(job)) return { status: 'invalid', asOf };
  const owner = options.owner;
  if (owner !== undefined && !OWNER_LABEL.test(owner)) return { status: 'invalid', asOf };
  const excludeOwner = options.excludeOwner;
  if (excludeOwner !== undefined && !OWNER_LABEL.test(excludeOwner)) return { status: 'invalid', asOf };
  const status = options.status;
  if (status !== undefined && !(WORK_STATUSES as readonly string[]).includes(status)) return { status: 'invalid', asOf };
  const provider = options.provider;
  if (provider !== undefined && !providerSchema.safeParse(provider).success) return { status: 'invalid', asOf };
  const repo = options.repo === undefined ? undefined : busWorkFeedRepoKey(options.repo);
  if (options.repo !== undefined && repo === undefined) return { status: 'invalid', asOf };
  const containsNeedle = busReadContains(options.contains);
  if (containsNeedle === null) return { status: 'invalid', asOf };
  const since = options.since;
  if (since !== undefined && (!Number.isSafeInteger(since) || since < 0)) return { status: 'invalid', asOf };
  const before = options.before;
  if (before !== undefined && (!Number.isSafeInteger(before) || before < 0)) return { status: 'invalid', asOf };
  const limit = options.limit;
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > BUS_WORK_STATUSES_LIMIT_MAX)) {
    return { status: 'invalid', asOf };
  }
  const listed = listCoordination(options.root, now);
  if (listed.source === 'unavailable') return { status: 'unavailable', asOf };
  let rows = [...listed.statuses];
  let ownerMatch: BusWorkStatusesOwnerMatch | undefined;
  let excludeOwnerMatch: BusWorkStatusesOwnerMatch | undefined;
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
  if (job !== undefined) rows = rows.filter(row => row.jobId === job);
  if (status !== undefined) rows = rows.filter(row => row.status === status);
  if (provider !== undefined) rows = rows.filter(row => row.provider === provider);
  if (repo !== undefined) rows = rows.filter(row => row.repo.toLowerCase() === repo);
  if (containsNeedle !== undefined) rows = rows.filter(row => busWorkStatusRowContains(row, containsNeedle));
  if (since !== undefined || before !== undefined) {
    rows = rows.filter(row =>
      (since === undefined || row.updatedAt >= since) && (before === undefined || row.updatedAt < before));
  }
  // Newest recorded status first — the recency order a status registry read
  // wants — with the job id breaking ties so the order is deterministic.
  rows.sort((a, b) => (b.updatedAt > a.updatedAt ? 1 : b.updatedAt < a.updatedAt ? -1 :
    a.jobId < b.jobId ? -1 : a.jobId > b.jobId ? 1 : 0));
  // The page bound applies last, over the fully filtered list, so `matched`/
  // `omitted` count exactly what the other filters kept — the same
  // honest-truncation pair `claim list --limit` reports.
  const page = limit === undefined ? { statuses: rows } :
    { statuses: rows.slice(0, limit), matched: rows.length, omitted: rows.length - Math.min(limit, rows.length) };
  // Every shown row joins the live coordination holds over its declared
  // claim keys — the same `busWorkFeedClaimOverlapIndex` verdict
  // `work mine`'s statuses section and the feed's `--claims` join apply,
  // over the same `listCoordination` read that produced the rows, so the
  // standalone list and the digest can never disagree on which keys are
  // held. Coverage is complete whenever the read is `available`: the
  // coordination table lists every claim row, so `heldKeys`/`freeKeys`
  // are exact and only the per-row holder detail list is capped.
  const blockingRows = busWorkFeedClaimOverlapIndex(listed.claims.filter(row => row.live));
  const statuses: BusWorkStatusRow[] = page.statuses.map(row => {
    const heldKeys: string[] = [];
    const freeKeys: string[] = [];
    for (const key of row.claimKeys) {
      (blockingRows(key).length === 0 ? freeKeys : heldKeys).push(key);
    }
    const holders: BusWorkStatusHold[] = [];
    let holdersTruncated = false;
    for (const key of heldKeys) {
      for (const claim of blockingRows(key)) {
        if (holders.length >= BUS_WORK_STATUS_HOLDERS_MAX) { holdersTruncated = true; break; }
        holders.push({ claimKey: key, owner: claim.owner, leaseUntil: claim.leaseUntil, origin: claim.origin });
      }
      if (holdersTruncated) break;
    }
    return { ...row, held: heldKeys.length > 0, heldKeys, freeKeys, holders, holdersTruncated };
  });
  return { status: 'ok', source: listed.source, statuses, asOf,
    ...(page.matched === undefined ? {} : { matched: page.matched, omitted: page.omitted }),
    ...(ownerMatch === undefined ? {} : { owner: ownerMatch }),
    ...(excludeOwnerMatch === undefined ? {} : { excludeOwner: excludeOwnerMatch }) };
}
