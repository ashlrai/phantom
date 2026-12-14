/**
 * core/fleet/claim-store-drift.ts: one read-only verdict comparing the two
 * stores a bus work claim is written to. mutateBusWorkClaim writes the bus
 * claims table (`<root>/bus-work-claims/claims.json`) and the coordination
 * table (`<root>/coordination/claims.json`, origin 'message', key
 * `queue:<id>`, sourceId `<id>:<cursor>:<receivedAt>`) one after the other,
 * so a crash or a settle failure between the writes can leave them
 * disagreeing: a work-board owner can be shown for a lease the coordination
 * table no longer holds, or the reverse. Nothing reports that today.
 *
 * The comparison covers only live rows: uncompleted bus rows whose lease is
 * still running (`completedAt === null && now < leaseUntil`) against live
 * coordination rows with origin 'message' and a `queue:` key. A pair joins
 * only when BOTH the coordination sourceId equals
 * `<id>:<cursor>:<receivedAt>` AND its key equals `queue:<id>`; a joined pair
 * whose owners differ is ownerMismatch, not a match. Completed or expired
 * bus rows and non-message or non-queue coordination rows are out of scope.
 *
 * Every reader is injectable (defaults come from the modules themselves); a
 * reader that throws or returns a malformed result marks only its own source
 * 'unavailable' and the verdict UNKNOWN, naming the source in missing[].
 * DRIFT wins over VERIFIED only when a source read is usable. Fencing tokens
 * never leave the store modules and are never part of a Row. Pure read: no
 * lock, no write, no network, never throws, grants no authority.
 */
import {
  inspectBusWorkClaims,
  type BusWorkClaimsInspection,
  type BusWorkClaimView,
} from './bus-work-claims.js';
import { scanBusInbox } from './bus-inbox.js';
import {
  listCoordination,
  type CoordinationView,
} from '../agents/claim-store.js';
import { busBodyClaimKeyMatch, busBodyRepoMatch, parseClaimKey } from '../agents/bus-v2-schema.js';
import { busWorkFeedRepoKey } from '../agents/bus-work-feed-read.js';

export const CLAIM_DRIFT_SCHEMA = 'fleet.claim-drift.v1';
const QUEUE_PREFIX = 'queue:';

export type ClaimDriftSource = 'missing' | 'available' | 'unavailable';
export type ClaimDriftState = 'VERIFIED' | 'DRIFT' | 'UNKNOWN';

export interface ClaimDriftRow {
  id: string;
  cursor: number;
  /** ISO-8601 receipt timestamp carried by the sourceId triple. */
  receivedAt: string;
  owner: string;
  /** ISO-8601 lease expiry. */
  leaseUntil: string;
  /** ownerMismatch rows: the owner observed in the bus table. */
  busOwner?: string;
  /** ownerMismatch rows: the owner observed in the coordination table. */
  coordOwner?: string;
  /** coordOnly rows: the coordination sourceId as stored (join evidence). */
  sourceId?: string;
}

export interface ClaimStoreDrift {
  schema: typeof CLAIM_DRIFT_SCHEMA;
  /** ISO-8601 verdict clock. */
  asOf: string;
  bus: ClaimDriftSource;
  coordination: ClaimDriftSource;
  /** Joined pairs whose owners agree. */
  matched: number;
  busOnly: ClaimDriftRow[];
  coordOnly: ClaimDriftRow[];
  ownerMismatch: ClaimDriftRow[];
  state: ClaimDriftState;
  /** Sources that read 'unavailable' ('bus', 'coordination'). */
  missing: string[];
  /** The claim-key filter echoed when `key` was supplied — absent otherwise. */
  key?: string;
  /** Join coverage behind the `key` filter: 'available' the retained bus
   * receipts scanned, 'missing' a verified-absent bus inbox — every drift
   * row's envelope id then provably resolves to nothing — 'unavailable'
   * the message store could not be read and 'invalid' a value
   * `parseClaimKey` rejects. Present only alongside `key`. */
  keySource?: 'available' | 'missing' | 'unavailable' | 'invalid';
  /** Damaged retained rows the join's tolerant scan dropped — the same
   * verified count every bus read reports; present only when the scan ran
   * far enough to prove one. */
  keySkippedRows?: number;
  /** The repo filter echoed when `repo` was supplied — absent otherwise. */
  repo?: string;
  /** Join coverage behind the `repo` filter — the same
   * `available`/`missing`/`unavailable`/`invalid` verdict `keySource`
   * reports, 'invalid' a value `busWorkFeedRepoKey` rejects. Present only
   * alongside `repo`. */
  repoSource?: 'available' | 'missing' | 'unavailable' | 'invalid';
  /** Damaged retained rows the repo join's tolerant scan dropped — the
   * same verified count `keySkippedRows` reports; present only when the
   * scan ran far enough to prove one. */
  repoSkippedRows?: number;
}

export interface ClaimDriftDeps {
  root?: string;
  now?: number;
  inspectBus?: typeof inspectBusWorkClaims;
  listCoord?: typeof listCoordination;
  /** V2 claim key narrowing the three drift row lists to rows whose
   * envelope id resolves to a live retained bus receipt whose body declares
   * a claim key overlapping it — the same `busBodyClaimKeyMatch`/
   * `claimKeysOverlap` verdict every bus read's `--key` applies, joined the
   * way the hop-log `--key` read joins its id-only rows. A drift row names
   * no body of its own, so the verdict reads the retained receipt its
   * claim leases: a `work.post` body's `claimKeys` entry or a
   * `work.claim`/`work.release`/`work.result` body's own `claimKey`, every
   * other body kind and a body declaring no key never matching, and an id
   * no live receipt resolves — never posted, expired or pruned — naming no
   * provable scope and never matching. The filter narrows only the row
   * lists: `matched`, `state`, `bus`, `coordination`, `missing` and `asOf`
   * stay the unfiltered two-store verdict, so a scoped read can never pass
   * a partial join off as the store's own verdict. A value
   * `parseClaimKey` rejects answers `keySource:'invalid'` with empty rows —
   * never a widened read. */
  key?: string;
  /** `owner/name` repo narrowing the three drift row lists to rows whose
   * envelope id resolves to a live retained bus receipt whose body
   * provably scopes to that repo — the same `busBodyRepoMatch` verdict
   * and `busWorkFeedRepoKey` normalization every bus read's `--repo`
   * applies, joined through the same tolerant retained-store scan `key`
   * uses: a `work.post` body's own `repo` slug or a declared repo-scoped
   * claim key (`repo:`/`path:`/`pr:` — `queue:` keys name no repo) matches,
   * every other body kind and an id no live receipt resolves never
   * matching. Conjunctive with `key`: a row must satisfy every supplied
   * predicate, and the filter narrows only the row lists — `matched`,
   * `state`, `bus`, `coordination`, `missing` and `asOf` stay the
   * unfiltered two-store verdict. A value `busWorkFeedRepoKey` rejects
   * answers `repoSource:'invalid'` with empty rows — never a widened
   * read. */
  repo?: string;
  /** Retained-store scan seam for the key/repo joins; default `scanBusInbox`. */
  scanInbox?: typeof scanBusInbox;
}

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);

/** Store rows are already validated labels/integers; the guards keep an
 * injected or future-schema row from ever throwing inside the report. */
const iso = (n: unknown): string =>
  new Date(finite(n) && n >= 0 && n <= 8_640_000_000_000_000 ? n : 0).toISOString();

const text = (s: unknown): string => (typeof s === 'string' ? s : '');

function busRow(row: BusWorkClaimView): ClaimDriftRow {
  return {
    id: text(row.id), cursor: finite(row.cursor) ? row.cursor : 0,
    receivedAt: iso(row.receivedAt), owner: text(row.owner), leaseUntil: iso(row.leaseUntil),
  };
}

/** Recover the bus coordinates of an orphaned coordination row: id from the
 * `queue:` key, cursor and receivedAt from the `<id>:<n>:<n>` sourceId tail.
 * An id may itself contain ':', so the tail is split only after the known
 * `<id>:` prefix; an unparseable tail is reported as 0/epoch with the raw
 * sourceId kept on the row for evidence. */
function coordRow(row: CoordinationView): ClaimDriftRow {
  const id = text(row.key).slice(QUEUE_PREFIX.length);
  const sourceId = text(row.sourceId);
  let cursor = 0, receivedAt = iso(0);
  const prefix = `${id}:`;
  const tail = sourceId.startsWith(prefix) ? sourceId.slice(prefix.length).split(':') : [];
  if (tail.length === 2 && tail.every(part => /^\d+$/.test(part))) {
    const [c, r] = tail.map(Number);
    if (Number.isSafeInteger(c) && Number.isSafeInteger(r)) {
      cursor = c;
      receivedAt = iso(r);
    }
  }
  return {
    id, cursor, receivedAt, owner: text(row.owner), leaseUntil: iso(row.leaseUntil), sourceId,
  };
}

function liveBus(row: BusWorkClaimView, now: number): boolean {
  return row.completedAt === null && now < row.leaseUntil;
}

function liveCoordination(row: CoordinationView): boolean {
  return row.live === true && row.origin === 'message' && text(row.key).startsWith(QUEUE_PREFIX);
}

function sourceOf(inspection: { source?: unknown; claims?: unknown } | undefined): ClaimDriftSource {
  const source = inspection?.source;
  return source === 'missing' || source === 'available' || source === 'unavailable' ? source : 'unavailable';
}

export function readClaimStoreDrift(opts: ClaimDriftDeps = {}): ClaimStoreDrift {
  const now = finite(opts.now) ? (opts.now as number) : Date.now();
  let bus: BusWorkClaimsInspection = { source: 'unavailable', claims: [] };
  let coord: { source?: unknown; claims?: CoordinationView[] } = { source: 'unavailable', claims: [] };
  try {
    bus = (opts.inspectBus ?? inspectBusWorkClaims)(opts.root) ?? bus;
  } catch { /* an unreadable table is reported, never thrown */ }
  try {
    coord = (opts.listCoord ?? listCoordination)(opts.root, now) ?? coord;
  } catch { /* same: a throwing reader degrades only its own source */ }

  const busSource = sourceOf(bus);
  const coordSource = sourceOf(coord);
  const missing: string[] = [];
  if (busSource === 'unavailable') missing.push('bus');
  if (coordSource === 'unavailable') missing.push('coordination');

  const matchedCoord = new Set<CoordinationView>();
  const matchedRows: [BusWorkClaimView, CoordinationView][] = [];
  const busOnly: ClaimDriftRow[] = [];
  if (busSource === 'available' && coordSource !== 'unavailable') {
    const coordination = (Array.isArray(coord.claims) ? coord.claims : []).filter(liveCoordination);
    for (const row of (Array.isArray(bus.claims) ? bus.claims : []).filter(r => liveBus(r, now))) {
      const sourceId = `${text(row.id)}:${row.cursor}:${row.receivedAt}`;
      const partner = coordination.find(c =>
        !matchedCoord.has(c) && c.sourceId === sourceId && c.key === `${QUEUE_PREFIX}${text(row.id)}`);
      if (partner === undefined) busOnly.push(busRow(row));
      else { matchedCoord.add(partner); matchedRows.push([row, partner]); }
    }
  }
  const ownerMismatch: ClaimDriftRow[] = [];
  let matched = 0;
  for (const [busClaim, coordClaim] of matchedRows) {
    if (busClaim.owner === coordClaim.owner) { matched++; continue; }
    ownerMismatch.push({
      ...busRow(busClaim), busOwner: text(busClaim.owner), coordOwner: text(coordClaim.owner),
    });
  }
  const coordOnly: ClaimDriftRow[] = [];
  if (coordSource === 'available' && busSource !== 'unavailable') {
    for (const row of (Array.isArray(coord.claims) ? coord.claims : []).filter(liveCoordination)) {
      if (!matchedCoord.has(row)) coordOnly.push(coordRow(row));
    }
  }

  const state: ClaimDriftState = missing.length > 0 ? 'UNKNOWN'
    : busOnly.length + coordOnly.length + ownerMismatch.length > 0 ? 'DRIFT' : 'VERIFIED';
  const report: ClaimStoreDrift = {
    schema: CLAIM_DRIFT_SCHEMA, asOf: iso(now), bus: busSource, coordination: coordSource,
    matched, busOnly, coordOnly, ownerMismatch, state, missing,
  };
  const wantsKey = opts.key !== undefined;
  const wantsRepo = opts.repo !== undefined;
  if (!wantsKey && !wantsRepo) return report;
  // The claim-key and repo filters narrow only the row lists — the verdict
  // fields above stay the unfiltered two-store comparison, and the two
  // predicates compose conjunctively. A drift row carries an envelope id
  // and no body, so each verdict joins candidate ids through the tolerant
  // retained-store scan, the same live-receipt join the hop-log and wakes
  // `--key` reads run: a row matches a filter only when its id resolves to
  // a receipt whose body satisfies it — an overlapping declared claim key
  // for `key`, a provable `owner/name` scope for `repo`. An unproven
  // join — an unreadable store or a value the grammar rejects — empties
  // the rows under its own `*Source` rather than passing unfiltered or
  // partially proven rows off as the scoped answer.
  const repoKey = wantsRepo ? busWorkFeedRepoKey(opts.repo as string) : undefined;
  const keyInvalid = wantsKey && parseClaimKey(opts.key as string) === undefined;
  const repoInvalid = wantsRepo && repoKey === undefined;
  const scoped: ClaimStoreDrift = { ...report };
  if (wantsKey) scoped.key = opts.key;
  if (wantsRepo) scoped.repo = opts.repo;
  if ((!wantsKey || keyInvalid) && (!wantsRepo || repoInvalid)) {
    // Every supplied filter rejects its value: no row can satisfy the
    // conjunctive set, and no join ever ran — each filter reports
    // 'invalid' without paying for a scan that could prove nothing.
    if (wantsKey) scoped.keySource = 'invalid';
    if (wantsRepo) scoped.repoSource = 'invalid';
    return { ...scoped, busOnly: [], coordOnly: [], ownerMismatch: [] };
  }
  const scan = (opts.scanInbox ?? scanBusInbox)({
    ...(opts.root === undefined ? {} : { root: opts.root }), now: () => now,
  });
  if (scan.source === 'unavailable') {
    if (wantsKey) scoped.keySource = keyInvalid ? 'invalid' : 'unavailable';
    if (wantsRepo) scoped.repoSource = repoInvalid ? 'invalid' : 'unavailable';
    return { ...scoped, busOnly: [], coordOnly: [], ownerMismatch: [] };
  }
  const keyIds = new Set<string>();
  const repoIds = new Set<string>();
  for (const row of scan.rows) {
    if (wantsKey && !keyInvalid && busBodyClaimKeyMatch(row.envelope.body, opts.key as string)) {
      keyIds.add(row.envelope.id);
    }
    if (wantsRepo && !repoInvalid && busBodyRepoMatch(row.envelope.body, repoKey as string)) {
      repoIds.add(row.envelope.id);
    }
  }
  if (wantsKey) {
    scoped.keySource = keyInvalid ? 'invalid' : scan.source;
    if (!keyInvalid) scoped.keySkippedRows = scan.skipped;
  }
  if (wantsRepo) {
    scoped.repoSource = repoInvalid ? 'invalid' : scan.source;
    if (!repoInvalid) scoped.repoSkippedRows = scan.skipped;
  }
  // A filter whose value failed validation is an unsatisfiable predicate:
  // the conjunctive row set is empty even when a sibling filter's join
  // proved matches — the invalid `*Source` is what explains the emptiness.
  const passes = (row: ClaimDriftRow): boolean =>
    !keyInvalid && !repoInvalid &&
    (!wantsKey || keyIds.has(row.id)) && (!wantsRepo || repoIds.has(row.id));
  return {
    ...scoped,
    busOnly: busOnly.filter(passes),
    coordOnly: coordOnly.filter(passes),
    ownerMismatch: ownerMismatch.filter(passes),
  };
}
