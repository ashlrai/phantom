/**
 * `phm trail list` / `ashlr_agent_bus_trail` `list`: the filtered read of
 * the stigmergy trail-marker store — the environment-claim markers
 * (`repo:`/`path:`/`queue:`/`pr:` keys) `phm trail claim|beat|release|
 * save|sweep` write under `<ashlr home>/stigmergy` (docs/STIGMERGY.md).
 *
 * Until now the only unfiltered reads were `listTrailClaims` — the legacy
 * scan `phm trail list` ran, which cannot tell a verified-absent claims
 * dir from one it cannot prove and so reported "no trail claims" on an
 * unreadable or unsafe store — while every sibling claim/work read
 * (`claim list`, `work statuses`, `work claims`, `work feed`, the work
 * digest's trail section, the unified inbox's trail source and the bus
 * status trail probe) already applies the shared filter vocabulary and
 * the `missing`/`available`/`unavailable` store honesty. This read is the
 * same `readTrailClaims` state-aware scan those surfaces share — live
 * markers first, freshest heartbeat first — so the surfaces can never
 * disagree about the marker set, and it adds exactly the filters a
 * marker can honestly answer, the same ones `work mine`'s trail section
 * already applies:
 *
 * - `status` keeps `live` or `expired` markers — the marker's own
 *   classification against the read clock.
 * - `job` keeps markers whose claimant-recorded `jobId` citation equals
 *   it; a marker naming none never matches, the same "unknown stays out"
 *   rule every bus read's job filter applies.
 * - `key` keeps markers whose claim key overlaps the value under
 *   `claimKeysOverlap` — the same overlap verdict `claim list --key`,
 *   `work statuses --key` and claim acquire enforce, so "which markers
 *   collide with my scope" is one read.
 * - `repo` keeps markers scoped to one `owner/name` slug — a `repo:`,
 *   `path:` or `pr:` key naming it; `queue:` keys name no provable repo
 *   and never match, the same rule `claim list --repo` applies.
 * - `owner`/`excludeOwner` match the owner label through the same
 *   identity-label resolution every bus read applies: a ref that
 *   resolves through the agent registry matches every label of that
 *   identity; an unresolvable ref or unreadable registry keeps
 *   exact-label matching, so unknown identity state never widens or
 *   narrows a filter. Each reports how its ref resolved.
 * - `contains` searches the scrubbed text fields the list renders —
 *   claimKey, owner, status, jobId, note, worktree and the checkpoint
 *   slot path — never the numeric stamps, the same all-text-fields rule
 *   `claim list --contains` keeps, so a match is always visible in the
 *   row it selects.
 * - `since`/`before` bound `leaseUntil` on the shared `[since, before)`
 *   window — the instant the claim stops being held, the same
 *   pending-since the unified inbox's trail item and the work digest's
 *   trail section report.
 * - `limit` keeps the first markers of the store's own order and reports
 *   `matched` (the filtered total before the slice) and `omitted` (the
 *   markers beyond the shown page) — the same honest-truncation pair
 *   every bus read's `--limit` reports, so a cut never passes a
 *   truncated slice off as the whole store.
 *
 * The result keeps the scan's own honesty: `state` is the store's verdict
 * — `missing` a verified-absent claims dir (a proven empty set, never an
 * undecidable miss), `available` the classified views — while a store
 * that cannot be proven, or a scan that throws, answers `unavailable`
 * rather than an invented empty list. `unreadable` counts damaged marker
 * files the strict per-file read skipped and `truncated` marks a scan
 * capped at TRAIL_MAX_CLAIMS whose tail was never read, so a partial
 * marker set is a floor, never a complete list. Read-only like every bus
 * read: markers coordinate the machine's environment and grant no
 * execution, claim, merge, push, spend or dispatch authority; this read
 * reports, it never claims, beats, releases, saves, sweeps or resumes.
 */
import { readAgentRegistry, resolveAgent, type AgentRegistry } from './bus-identity.js';
import { busReadContains } from './bus-unified.js';
import { busWorkFeedRepoKey } from './bus-work-feed-read.js';
import { claimKeysOverlap, parseClaimKey } from './bus-v2-schema.js';
import { readTrailClaims, TRAIL_MAX_CLAIMS, type TrailClaimView } from '../stigmergy.js';
import { scrubSecrets } from '../util/scrub.js';

/** Every lifecycle state a trail marker can report — `live` held, `expired` lapsed into the pickup set. */
export const TRAIL_CLAIM_STATES = ['live', 'expired'] as const;
export type TrailClaimState = (typeof TRAIL_CLAIM_STATES)[number];

/** The marker store's own scan bound — a page can cover the whole table. */
export const TRAIL_CLAIMS_LIST_LIMIT_MAX = TRAIL_MAX_CLAIMS;

export interface TrailClaimsListOptions {
  /** Trail store root override — `trailDir` resolves `<ashlr home>/stigmergy` by default; tests inject a scratch root. */
  dir?: string;
  /** Fleet root the identity registry resolves under for the owner filters — `$ASHLR_HOME/fleet` by default, the same root every bus read shares. */
  root?: string;
  /** Injectable clock for tests; defaults to Date.now(). */
  now?: number;
  /**
   * When set, only markers in this lifecycle state — `live` (lease still
   * held at the read clock) or `expired` (lease lapsed into the
   * stalled-work pickup set). Absent lists every retained marker.
   */
  status?: string;
  /**
   * When set, only markers whose claimant-recorded `jobId` citation
   * equals this routing label — a marker naming no job never matches,
   * the same rule `work mine`'s trail section and every bus read's
   * `--job` filter apply.
   */
  job?: string;
  /**
   * When set, only markers whose claim key overlaps this v2 claim key
   * under `claimKeysOverlap` — the same overlap verdict `claim list
   * --key`, `work statuses --key` and claim acquire enforce. The value
   * is a validated claim key (`parseClaimKey` rejects anything else); a
   * well-formed key no marker's scope overlaps is an honest empty match.
   */
  key?: string;
  /**
   * When set, only markers scoped to this `owner/name` repo slug — the
   * same lowercase normalization `claim list --repo` and the work feed's
   * `repo` filter apply: a `repo:`, `path:` or `pr:` marker key naming it.
   * `queue:` keys name no provable repo and never match.
   */
  repo?: string;
  /**
   * When set, only markers whose owner label matches this routing ref —
   * a handle, `agent:<handle>`, stable id or alias. A ref that resolves
   * through the identity registry matches every label of that identity;
   * an unresolvable ref, or an unreadable registry, keeps exact-label
   * matching, so unknown identity state never widens or narrows a filter.
   */
  owner?: string;
  /**
   * When set, drop markers whose owner label matches this routing ref —
   * the same identity-label resolution `owner` applies, inverted.
   * Composes with `owner`: a holder both included and excluded lists
   * nothing.
   */
  excludeOwner?: string;
  /**
   * When set, keep only markers whose rendered text fields carry this
   * needle — the same `busReadContains`/`busReadContainsMatch` rule every
   * bus read's `--contains` applies, matched over the fields the list
   * renders: `claimKey`, `owner`, `status`, `jobId`, `note`, `worktree`
   * and `checkpoint`, so a match is always visible in the row it
   * selects. The numeric lease/heartbeat stamps carry no searchable
   * text.
   */
  contains?: string;
  /**
   * When set, only markers whose `leaseUntil` — the instant the claim
   * stops being held, the pending-since the inbox's trail item and the
   * work digest's trail section report — lands at or after this epoch-ms
   * cutoff: the inclusive lower bound every bus read's `--since` applies.
   */
  since?: number;
  /**
   * When set, only markers whose `leaseUntil` lands strictly before this
   * epoch-ms cutoff — the exclusive upper bound composing with `since`
   * into one `[since, before)` window, the same rule every bus read's
   * `--before` applies.
   */
  before?: number;
  /**
   * When set, keep the first markers of the store's own order — live
   * first, freshest heartbeat first — and report `matched` (the filtered
   * total before the slice) and `omitted` (the markers beyond the shown
   * page): the same honest-truncation pair `claim list --limit` and
   * `work statuses --limit` report, so a cut never passes a truncated
   * slice off as the whole store.
   */
  limit?: number;
}

/** How an `owner`/`excludeOwner` filter resolved, so a label match is never mistaken for identity proof. */
export interface TrailClaimsOwnerMatch {
  /** The routing ref exactly as passed. */
  ref: string;
  /** Stable id the ref resolved to; null means markers matched the exact owner label only. */
  identity: string | null;
  /** Registry state behind the resolution; 'unavailable' means same-identity labels may be missed. */
  registry: 'missing' | 'available' | 'unavailable';
}

export type TrailClaimsListResult =
  | { status: 'ok'; state: 'missing' | 'available'; claims: TrailClaimView[];
      /** Damaged marker files the strict per-file read skipped — degraded coverage, the set a floor. */
      unreadable: number;
      /** True when the scan hit TRAIL_MAX_CLAIMS and never read the tail — `claims` is then a floor. */
      truncated: boolean;
      asOf: string;
      owner?: TrailClaimsOwnerMatch; excludeOwner?: TrailClaimsOwnerMatch;
      /** Markers the filters kept before a `limit` page — present only when `limit` was given. */
      matched?: number;
      /** Matched markers beyond the shown page — present only when `limit` was given. */
      omitted?: number }
  | { status: 'invalid'; asOf: string }
  | { status: 'unavailable'; asOf: string };

/** The claim-store owner-label bound — wider than the 128-char marker owner field because filter refs are routing labels, not stored owners. */
const OWNER_LABEL = /^[\x21-\x7e]{1,256}$/;
/** The printable routing-label bound job ids share — the trail `jobId` citation grammar: 1-128 chars. */
const JOB_LABEL = /^[\x21-\x7e]{1,128}$/;

// eslint-disable-next-line no-control-regex
const CONTROL_RUN = /[\u0000-\u001f\u007f-\u009f]+/g;

/**
 * Scrubbed, single-line, lowercased field text for `contains` — the same
 * normalization `busSummaryField`/`busReadContainsMatch` apply, without
 * the 512-char display clip: marker fields are store-bounded (a note
 * caps at TRAIL_MAX_NOTE, a worktree is a path) and the list renders them
 * whole, so a match is always visible in the row it selects.
 */
function trailContainsField(value: string, needle: string): boolean {
  return scrubSecrets(value)
    .replace(CONTROL_RUN, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .includes(needle);
}

/** The marker fields `contains` searches: every text field the list renders — never a field the list hides, the same all-text-fields rule `claim list --contains` keeps. */
function trailClaimRowContains(claim: TrailClaimView, needle: string): boolean {
  return trailContainsField(claim.claimKey, needle) ||
    trailContainsField(claim.owner, needle) ||
    trailContainsField(claim.status, needle) ||
    (claim.jobId !== undefined && trailContainsField(claim.jobId, needle)) ||
    (claim.note !== undefined && trailContainsField(claim.note, needle)) ||
    (claim.worktree !== undefined && trailContainsField(claim.worktree, needle)) ||
    (claim.checkpoint !== undefined && trailContainsField(claim.checkpoint, needle));
}

/**
 * The `repo` filter's verdict for one marker: true when the marker's
 * claim key provably sits inside the named repo — a `repo:`/`path:`/`pr:`
 * key whose parsed repo equals the normalized slug. `queue:` keys name no
 * provable repo and never match — the same rule `claim list --repo`
 * applies to its coordination rows.
 */
function trailClaimRepoMatch(claim: TrailClaimView, repo: string): boolean {
  const parsed = parseClaimKey(claim.claimKey);
  return parsed !== undefined && parsed.kind !== 'queue' && parsed.repo === repo;
}

export function listTrailClaimsFiltered(options: TrailClaimsListOptions = {}): TrailClaimsListResult {
  const now = options.now ?? Date.now();
  const asOf = new Date(now).toISOString();
  const status = options.status;
  if (status !== undefined && !(TRAIL_CLAIM_STATES as readonly string[]).includes(status)) {
    return { status: 'invalid', asOf };
  }
  const job = options.job;
  if (job !== undefined && !JOB_LABEL.test(job)) return { status: 'invalid', asOf };
  const key = options.key;
  if (key !== undefined && parseClaimKey(key) === undefined) return { status: 'invalid', asOf };
  const repo = options.repo === undefined ? undefined : busWorkFeedRepoKey(options.repo);
  if (options.repo !== undefined && repo === undefined) return { status: 'invalid', asOf };
  const owner = options.owner;
  if (owner !== undefined && !OWNER_LABEL.test(owner)) return { status: 'invalid', asOf };
  const excludeOwner = options.excludeOwner;
  if (excludeOwner !== undefined && !OWNER_LABEL.test(excludeOwner)) return { status: 'invalid', asOf };
  const containsNeedle = busReadContains(options.contains);
  if (containsNeedle === null) return { status: 'invalid', asOf };
  const since = options.since;
  if (since !== undefined && (!Number.isSafeInteger(since) || since < 0)) return { status: 'invalid', asOf };
  const before = options.before;
  if (before !== undefined && (!Number.isSafeInteger(before) || before < 0)) return { status: 'invalid', asOf };
  const limit = options.limit;
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > TRAIL_CLAIMS_LIST_LIMIT_MAX)) {
    return { status: 'invalid', asOf };
  }
  let scan;
  try { scan = readTrailClaims({ dir: options.dir, now }); }
  catch { return { status: 'unavailable', asOf }; }
  if (scan.state === 'unavailable') return { status: 'unavailable', asOf };
  let claims = [...scan.claims];
  let ownerMatch: TrailClaimsOwnerMatch | undefined;
  let excludeOwnerMatch: TrailClaimsOwnerMatch | undefined;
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
    claims = claims.filter(claim => identity === undefined ? claim.owner === owner : ownerId(claim.owner) === identity);
  }
  if (excludeOwner !== undefined) {
    const identity = identityOf(excludeOwner);
    excludeOwnerMatch = { ref: excludeOwner, identity: identity ?? null, registry: registryState };
    claims = claims.filter(claim => !(identity === undefined ? claim.owner === excludeOwner : ownerId(claim.owner) === identity));
  }
  if (key !== undefined) claims = claims.filter(claim => claimKeysOverlap(key, claim.claimKey));
  if (repo !== undefined) claims = claims.filter(claim => trailClaimRepoMatch(claim, repo));
  if (status !== undefined) claims = claims.filter(claim => claim.status === status);
  if (job !== undefined) claims = claims.filter(claim => claim.jobId === job);
  if (containsNeedle !== undefined) claims = claims.filter(claim => trailClaimRowContains(claim, containsNeedle));
  if (since !== undefined || before !== undefined) {
    claims = claims.filter(claim =>
      (since === undefined || claim.leaseUntil >= since) && (before === undefined || claim.leaseUntil < before));
  }
  // The page bound applies last, over the fully filtered list, so
  // `matched`/`omitted` count exactly what the other filters kept — the
  // same honest-truncation pair `claim list --limit` reports.
  const page = limit === undefined ? { claims } :
    { claims: claims.slice(0, limit), matched: claims.length, omitted: claims.length - Math.min(limit, claims.length) };
  return { status: 'ok', state: scan.state, claims: page.claims,
    unreadable: scan.unreadable, truncated: scan.truncated, asOf,
    ...(page.matched === undefined ? {} : { matched: page.matched, omitted: page.omitted }),
    ...(ownerMatch === undefined ? {} : { owner: ownerMatch }),
    ...(excludeOwnerMatch === undefined ? {} : { excludeOwner: excludeOwnerMatch }) };
}

/**
 * The one human line every trail surface prints per marker — `phm trail
 * claim|beat|release|show|resume` rows and the `phm trail list` /
 * `phm fleet trail` reads share it, so a marker reads identically wherever
 * it is shown. `prefix` carries the verb's own leading word (`claimed `,
 * `beat `, `conflict: held by `); the list read passes ''.
 */
export function formatTrailClaimRow(prefix: string, claim: TrailClaimView): string {
  const parts = [claim.claimKey, claim.owner, claim.status,
    `lease ${Math.round(claim.leaseRemainingMs / 1000)}s`, `beat ${Math.round(claim.heartbeatAgeMs / 1000)}s ago`];
  if (claim.jobId) parts.push(`job ${claim.jobId}`);
  if (claim.note) parts.push(`note ${JSON.stringify(claim.note)}`);
  if (claim.worktree) parts.push(`worktree ${claim.worktree}`);
  if (claim.checkpoint) parts.push(`checkpoint ${claim.checkpoint}`);
  return `${prefix}${parts.join('  ')}`;
}

/**
 * The `phm trail list` human block — `phm fleet trail` prints the same
 * lines, so the two spellings can never disagree about a marker row or the
 * coverage footer: `no trail claims` on a verified-empty store, one row
 * per marker, the `unreadable`/`truncated` qualifiers and the closing
 * `claims=`/`state=`/`as-of=` summary carrying the owner-filter
 * resolutions and the `matched`/`omitted` page counts when `limit` ran.
 */
export function formatTrailClaimsListText(result: Extract<TrailClaimsListResult, { status: 'ok' }>): string {
  const lines: string[] = [];
  if (result.state === 'missing') lines.push('no trail claims');
  for (const claim of result.claims) lines.push(formatTrailClaimRow('', claim));
  if (result.unreadable > 0) lines.push(`unreadable markers: ${result.unreadable}`);
  if (result.truncated) lines.push('truncated: marker store exceeded the scan bound');
  const ownerNote = result.owner === undefined ? '' :
    ` owner=${result.owner.ref} identity=${result.owner.identity ?? 'label'} registry=${result.owner.registry}`;
  const excludeNote = result.excludeOwner === undefined ? '' :
    ` excludeOwner=${result.excludeOwner.ref} identity=${result.excludeOwner.identity ?? 'label'} registry=${result.excludeOwner.registry}`;
  const pageNote = result.matched === undefined ? '' : ` matched=${result.matched} omitted=${result.omitted ?? 0}`;
  lines.push(`claims=${result.claims.length} state=${result.state}${ownerNote}${excludeNote}${pageNote} as-of=${result.asOf}`);
  return lines.join('\n');
}
