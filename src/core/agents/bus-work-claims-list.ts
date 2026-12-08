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
 * row it selects.
 *
 * Every journal row also resolves the live envelope its claim leased —
 * the same `(id, cursor, receivedAt)` receipt triple `bus next` pinned,
 * looked up over the read's one tolerant bus scan — so the list answers
 * "what did each claim cover" in the same read instead of one
 * `agents bus show` per row. A row whose pinned generation expired or was
 * reclaimed reports `message.status:'not-found'` — a same-id receipt that
 * replaced it is a different generation the claim does not cover — and an
 * unreadable store degrades every row's annotation to `unavailable`
 * rather than failing the journal read, the same rule `held` follows.
 * The resolved summary joins the `--contains` search and a `--job` filter
 * keeps only rows whose leased body cites that job under the shared
 * `busBodyJobMatch` citation rule — a row whose message cannot be read
 * names no provable citation and never matches, the same "unknown stays
 * out" rule every bus read's job filter applies.
 *
 * Rows sort newest `receivedAt` first (the claimed envelope's arrival, id
 * then cursor breaking ties), the recency order a claim-journal read
 * wants; `source` keeps the store state honest — `missing` is a
 * verified-empty table, `unavailable` means claims are unknown, not
 * absent.
 */
import { CLAIM_MAX_ROWS, inspectBusWorkClaims, type BusWorkClaimView } from '../fleet/bus-work-claims.js';
import { scanBusInbox, type BusInboxReceipt } from '../fleet/bus-inbox.js';
import type { BusPriority } from '../fleet/bus-envelope.js';
import { readAgentRegistry, resolveAgent, type AgentRegistry } from './bus-identity.js';
import { busBodyFallbackSummary, busBodyJobId, busBodyJobIds, busBodySummary, busReadContains,
  busReadContainsMatch, jobAnnotationFromFeed, type BusEnvelopeLookupJob } from './bus-unified.js';
import { busBodyKind } from './bus-v2-schema.js';
import { readBusWorkFeed, type BusWorkFeedReadResult } from './bus-work-feed-read.js';
import { scrubSecrets } from '../util/scrub.js';

/** The lifecycle state one journal row reports, computed against the read clock. */
export type BusWorkClaimState = 'live' | 'completed' | 'expired';

/** Every state the journal classifier can report, for CLI/API argument checks. */
export const BUS_WORK_CLAIM_STATES: readonly BusWorkClaimState[] = ['live', 'completed', 'expired'];

/**
 * The live envelope one journal row's claim leased — the same resolution
 * `agents bus show` performs per id and `work mine`'s claims section
 * shares across a digest, here pinned by the row's own
 * `(cursor, receivedAt)` receipt triple. `resolved` carries the scrubbed
 * one-line summary, the raw `to`/`from` routing labels (`fromAgent` the
 * resolved handle or null), the body's own kind discriminator, every job
 * id the body cites under the `busBodyJobMatch` rule, and `job` — the
 * live feed state of the primary citation, present only on job-citing
 * bodies and reporting the feed's own refusal/unavailable state when the
 * projection cannot answer. `not-found` means the pinned receipt is no
 * longer live — expired or reclaimed by a newer same-id generation the
 * claim does not cover; `unavailable` means the bus store itself could
 * not be read, so the message state is unknown, never absent.
 */
export type BusWorkClaimMessage =
  | { status: 'resolved'; id: string; cursor: number;
      /** ISO receipt time of the pinned envelope. */
      ts: string;
      /** ISO expiry of the retained envelope the claim leased. */
      expiresAt: string;
      priority: BusPriority;
      /** Raw `to` routing label the envelope was addressed to. */
      to: string;
      /** Raw `from` routing label; `fromAgent` is its resolved handle or null. */
      from: string;
      fromAgent: string | null;
      /** Protocol body kind verbatim (`task`, `work`, `note`, ...); null when the body carries none. */
      bodyKind: string | null;
      /** Scrubbed, single-line body summary, clipped to the list bound. */
      summary: string;
      /** Same live feed citation `agents bus show` resolves, present only on the primary job-citing body. */
      job?: BusEnvelopeLookupJob;
      /** Every job id the leased body names under the `busBodyJobMatch`
       * citation rule — the feed `jobId`/`taskId` citation plus the
       * `job:<id>` thread bucket — sorted and deduplicated; the set a
       * `--job` filter matches against. Absent when the body names no job. */
      jobIds?: string[] }
  | { status: 'not-found'; id: string }
  | { status: 'unavailable'; id: string };

/** A journal row plus its computed lifecycle state and resolved message. */
export interface BusWorkClaimRow extends BusWorkClaimView {
  state: BusWorkClaimState;
  /** The live envelope this row's claim leased — resolved over the read's
   * one bus scan, so every listed row carries the annotation. */
  message: BusWorkClaimMessage;
}

export interface BusWorkClaimsListOptions {
  /** Fleet root the journal and bus store share; defaults to the shared fleet root. */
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
   * When set, only rows whose leased envelope cites this job under the
   * shared `busBodyJobMatch` citation rule — the feed `jobId`/`taskId`
   * citation or the `job:<id>` thread bucket — the same `--job` every bus
   * read applies. A row whose message cannot be resolved names no
   * provable citation and never matches, so unknown identity state never
   * widens the filter.
   */
  job?: string;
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
   * `owner`, `state` and the resolved message's scrubbed `summary`, so a
   * match is always visible in the row it selects.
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
      /** Damaged retained rows the shared bus scan skipped while resolving
       * leased messages — present only when at least one row ran the
       * resolution over a readable scan, so a `not-found` verdict never
       * passes off partial coverage as proven; absent when the store was
       * unreadable (coverage unknown, never a verified zero) or no rows
       * needed resolution. */
      messageSkipped?: number;
      /** Rows the filters kept before a `limit` page — present only when `limit` was given. */
      matched?: number;
      /** Matched rows beyond the shown page — present only when `limit` was given. */
      omitted?: number }
  | { status: 'invalid' | 'unavailable'; asOf: string };

const OWNER_LABEL = /^[\x21-\x7e]{1,256}$/;
/** The printable routing-label bound bus envelope ids share — the claim `id` and `job` grammar: 1-128 chars. */
const ID_LABEL = /^[\x21-\x7e]{1,128}$/;
/** The scrubbed, single-line, clipped display bound the resolved summary shares with `work mine`. */
const WORK_CLAIMS_SUMMARY_MAX = 200;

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

/** Scrubbed, single-line, clipped display field; '' when nothing readable remains. */
function claimRowField(value: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  const flat = scrubSecrets(value).replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** The resolved variant of `BusWorkClaimMessage` — the shape job citations annotate in place. */
type ResolvedBusWorkClaimMessage = Extract<BusWorkClaimMessage, { status: 'resolved' }>;

/** A journal row before its leased envelope resolves — the state is computed, the message is not yet known. */
type BusWorkClaimSeed = BusWorkClaimView & { state: BusWorkClaimState };

/**
 * Resolve every journal row's leased envelope over the read's one tolerant
 * bus scan — the same `(id, cursor, receivedAt)` pin `bus next` recorded,
 * so a same-id receipt that replaced the pinned generation reports
 * `not-found`, never the wrong message. A store that cannot be read
 * degrades every annotation to `unavailable` and reports no skipped count
 * — coverage stays unknown rather than a verified zero; a readable scan
 * returns its skipped damaged-row count so partial coverage is never
 * passed off as complete. The feed read that annotates job citations runs
 * once, lazily, only when a resolved body names a job.
 */
function annotateClaimMessages(seeds: BusWorkClaimSeed[], root: string | undefined, now: number,
  registry: AgentRegistry | undefined): { rows: BusWorkClaimRow[]; skipped?: number } {
  if (seeds.length === 0) return { rows: [] };
  const scan = scanBusInbox({ root, now: () => now });
  if (scan.source === 'unavailable') {
    return { rows: seeds.map(seed => ({ ...seed, message: { status: 'unavailable', id: seed.id } })) };
  }
  const byId = new Map<string, BusInboxReceipt[]>();
  for (const receipt of scan.rows) {
    const list = byId.get(receipt.envelope.id);
    if (list === undefined) byId.set(receipt.envelope.id, [receipt]);
    else list.push(receipt);
  }
  const jobCitations: Array<{ message: ResolvedBusWorkClaimMessage; jobId: string }> = [];
  const rows = seeds.map((seed): BusWorkClaimRow => {
    const pinned = (byId.get(seed.id) ?? [])
      .find(candidate => candidate.cursor === seed.cursor && candidate.receivedAt === seed.receivedAt);
    if (pinned === undefined) {
      return { ...seed, message: { status: 'not-found', id: seed.id } };
    }
    const body = pinned.envelope.body;
    const jobId = busBodyJobId(body);
    const jobIds = busBodyJobIds(body);
    // The shared scan leaves the wire ttl unrewritten, so expiry is receipt
    // time plus the ttl the sender set — the same math `agents bus show`
    // reports for the same receipt.
    const ttl = pinned.originalEnvelope?.ttl ?? pinned.envelope.ttl;
    const message: ResolvedBusWorkClaimMessage = { status: 'resolved', id: seed.id, cursor: pinned.cursor,
      ts: new Date(pinned.receivedAt).toISOString(),
      expiresAt: new Date(pinned.receivedAt + ttl).toISOString(),
      priority: pinned.envelope.priority, to: pinned.envelope.to, from: pinned.envelope.from,
      fromAgent: registry === undefined ? null : resolveAgent(registry, pinned.envelope.from)?.handle ?? null,
      bodyKind: busBodyKind(body),
      summary: claimRowField(busBodySummary(body) ?? busBodyFallbackSummary(body), WORK_CLAIMS_SUMMARY_MAX),
      ...(jobIds.length === 0 ? {} : { jobIds }) };
    if (jobId !== undefined) jobCitations.push({ message, jobId });
    return { ...seed, message };
  });
  if (jobCitations.length > 0) {
    let feed: BusWorkFeedReadResult | undefined;
    try { feed = readBusWorkFeed({ root, now: () => now, claims: true }); }
    catch { feed = undefined; }
    for (const { message, jobId } of jobCitations) {
      message.job = feed === undefined ? { jobId, feed: 'unavailable' } : jobAnnotationFromFeed(feed, jobId);
    }
  }
  return { rows, skipped: scan.skipped };
}

/** The claim-row fields `contains` searches: the row's own rendered text plus the resolved summary, never a field the list hides. */
function busWorkClaimRowContains(row: BusWorkClaimRow, needle: string): boolean {
  return busReadContainsMatch(row.id, needle) ||
    busReadContainsMatch(row.owner, needle) ||
    busReadContainsMatch(row.state, needle) ||
    (row.message.status === 'resolved' &&
      row.message.summary.toLowerCase().replace(/\s+/g, ' ').includes(needle));
}

/** The `--job` verdict: only a resolved message's cited set can prove the citation; unresolved rows never match. */
function busWorkClaimRowJob(row: BusWorkClaimRow, job: string): boolean {
  return row.message.status === 'resolved' && row.message.jobIds?.includes(job) === true;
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
  const job = options.job;
  if (job !== undefined && !ID_LABEL.test(job)) return { status: 'invalid', asOf };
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
  const seeds: BusWorkClaimSeed[] = inspected.claims.map(claim => ({ ...claim, state: busWorkClaimState(claim, now) }));
  // One registry read serves the owner filters' identity-label resolution
  // and the resolved message's `fromAgent` decoration; each owner filter
  // reports how its ref resolved.
  const registryRead = readAgentRegistry({ root: options.root });
  const registry: AgentRegistry | undefined = registryRead.status === 'ok' ? registryRead.registry : undefined;
  const registryState = registryRead.status === 'ok' ? registryRead.source : 'unavailable';
  // Resolve each row's leased envelope before filtering so `--contains`
  // and `--job` can match the resolved summary and job citations — the
  // same evidence `agents bus show` reports per id, paid once per read.
  const annotated = annotateClaimMessages(seeds, options.root, now, registry);
  let rows = annotated.rows;
  const messageSkipped = annotated.skipped;
  let ownerMatch: BusWorkClaimsOwnerMatch | undefined;
  let excludeOwnerMatch: BusWorkClaimsOwnerMatch | undefined;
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
  if (job !== undefined) rows = rows.filter(row => busWorkClaimRowJob(row, job));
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
    ...(messageSkipped === undefined ? {} : { messageSkipped }),
    ...(page.matched === undefined ? {} : { matched: page.matched, omitted: page.omitted }),
    ...(ownerMatch === undefined ? {} : { owner: ownerMatch }),
    ...(excludeOwnerMatch === undefined ? {} : { excludeOwner: excludeOwnerMatch }) };
}
