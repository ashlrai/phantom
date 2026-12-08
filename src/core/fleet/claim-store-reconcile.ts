/**
 * core/fleet/claim-store-reconcile.ts: the write side of the claim-store
 * drift verdict. `mutateBusWorkClaim` writes the bus claims journal
 * (`<root>/bus-work-claims/claims.json`) and the coordination table
 * (`<root>/coordination/claims.json`, origin 'message', key `queue:<id>`,
 * sourceId `<id>:<cursor>:<receivedAt>`) one after the other, so a crash or
 * a settle failure between the writes leaves them disagreeing — exactly
 * the rows `readClaimStoreDrift` (claim-store-drift.ts) reports as
 * busOnly, coordOnly and ownerMismatch. Until now every surface only
 * re-reported that verdict; nothing could heal it before the lease lapsed.
 *
 * `resolveClaimStoreDrift` closes the loop: it reads the verdict, heals
 * each reported row through the same owner-authorized primitives a seat
 * handoff already trusts, then reads the verdict again so the report
 * carries what disagreement REMAINS — never an assumed clean pair.
 *
 * The heal per kind:
 *
 * - bus-only: the journal lease is live with no coordination partner.
 *   `releaseBusWorkClaimForOwner` splices the journal row under the
 *   journal writer lock and tolerates the missing or dead partner — the
 *   orphan is exactly the drift this release clears. A live partner that
 *   disagrees (a different lease holding `queue:<id>`) still refuses
 *   'mismatched-token' rather than splicing over live evidence.
 * - coord-only: the coordination lease is live with no journal row. The
 *   journal row cannot be recreated — its fencing token never leaves the
 *   store — so the heal releases the orphaned coordination row by its
 *   stored sourceId, guarded by the observed owner and lease deadline so a
 *   post-verdict renewal or ownership change answers 'stale' instead of
 *   being dropped. The freed `queue:<id>` key is claimable again.
 * - owner-mismatch: the same live lease shows two different holders. No
 *   side can be proven authoritative — the coordination acquire refuses
 *   cross-owner replacement of a live same-sourceId row, so a live pair
 *   disagreeing on owner is anomalous evidence, not a lease to preserve —
 *   so the heal releases BOTH sides: the coordination row by its
 *   reconstructed `<id>:<cursor>:<receivedAt>` sourceId under coordOwner,
 *   then the journal row under busOwner (which then finds its partner
 *   gone and splices). Freeing the disputed claim is the only state both
 *   stores can agree on; the next acquire re-establishes a clean pair.
 *   Claims coordinate and grant no execution authority, so releasing a
 *   disputed lease costs at most a re-acquire — never lost work.
 *
 * Every write re-validates at store time: owner, sourceId, lease deadline
 * and live-ness are checked inside the same locks the mutators take, so a
 * row that changed between the verdict read and the heal answers its own
 * status ('lost', 'expired', 'stale', 'mismatched-token') instead of being
 * spliced over. A heal that throws reports 'unavailable' for its row only.
 * An UNKNOWN verdict — a store that could not be read — attempts nothing:
 * its row arrays are empty by construction and healing blind could drop a
 * healthy lease. The whole read never throws; unknown stays unknown.
 */
import {
  readClaimStoreDrift,
  type ClaimDriftDeps,
  type ClaimDriftRow,
  type ClaimStoreDrift,
} from './claim-store-drift.js';
import { releaseBusWorkClaimForOwner } from './bus-work-claims.js';
import { releaseCoordinationBySource } from '../agents/claim-store.js';

export const CLAIM_DRIFT_RESOLVE_SCHEMA = 'fleet.claim-drift-resolve.v1';

export type ClaimDriftResolveKind = 'bus-only' | 'coord-only' | 'owner-mismatch';

export interface ClaimDriftResolveRow {
  kind: ClaimDriftResolveKind;
  id: string;
  cursor: number;
  /** ISO-8601 receipt timestamp, the same rendering the verdict row carries. */
  receivedAt: string;
  /** The owner the heal authorized against: the journal owner on bus-only
   * and owner-mismatch rows, the coordination owner on coord-only rows. */
  owner: string;
  /** The row's terminal heal status: 'released' when the disputed lease was
   * freed, or the refusing store's own status — 'lost', 'expired',
   * 'completed', 'stale', 'mismatched-token', 'unavailable', 'retryable',
   * 'invalid', 'full' — when the write found nothing to settle or could
   * not run. A row another actor already settled reports that actor's
   * outcome honestly; it is not counted as this pass's release. */
  outcome: string;
  /** owner-mismatch only: the coordination release's own status. */
  coordOutcome?: string;
  /** owner-mismatch only: the journal release's own status. */
  journalOutcome?: string;
}

export interface ClaimDriftResolveDeps extends ClaimDriftDeps {
  /** Journal-side owner-authorized release; default `releaseBusWorkClaimForOwner`. */
  releaseJournal?: typeof releaseBusWorkClaimForOwner;
  /** Coordination-side by-source release; default `releaseCoordinationBySource`. */
  releaseCoordination?: typeof releaseCoordinationBySource;
}

export interface ClaimDriftResolveReport {
  schema: typeof CLAIM_DRIFT_RESOLVE_SCHEMA;
  /** ISO-8601 resolve clock — the instant the before/after verdicts share. */
  asOf: string;
  /** One entry per drift row the pre-resolve verdict listed, in verdict
   * order (bus-only, then coord-only, then owner-mismatch). Empty when the
   * verdict was VERIFIED — nothing to heal — or UNKNOWN — nothing proven
   * enough to touch. */
  results: ClaimDriftResolveRow[];
  /** The post-resolve `fleet.claim-drift.v1` verdict read over the same
   * stores after every attempted heal — what disagreement remains, never
   * an assumed clean pair. */
  drift: ClaimStoreDrift;
}

/** The verdict renders lease stamps as ISO; the journal and sourceId
 * coordinates are epoch milliseconds. Null when the stamp cannot be a
 * date — the row then heals nothing rather than guessing a coordinate. */
function epochMs(iso: string): number | null {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function base(row: ClaimDriftRow, kind: ClaimDriftResolveKind) {
  return { kind, id: row.id, cursor: row.cursor, receivedAt: row.receivedAt, owner: row.owner };
}

function resolveBusOnly(row: ClaimDriftRow, deps: ClaimDriftResolveDeps, now: number): ClaimDriftResolveRow {
  const receivedAt = epochMs(row.receivedAt);
  if (receivedAt === null) return { ...base(row, 'bus-only'), outcome: 'invalid' };
  const release = deps.releaseJournal ?? releaseBusWorkClaimForOwner;
  const result = release({ id: row.id, cursor: row.cursor, receivedAt, owner: row.owner, root: deps.root, now });
  return { ...base(row, 'bus-only'), outcome: result.status };
}

function resolveCoordOnly(row: ClaimDriftRow, deps: ClaimDriftResolveDeps, now: number): ClaimDriftResolveRow {
  // The stored sourceId is the join evidence; a row that cannot name it
  // cannot be addressed to the coordination store at all.
  if (!row.sourceId) return { ...base(row, 'coord-only'), outcome: 'invalid' };
  const leaseUntil = epochMs(row.leaseUntil);
  const release = deps.releaseCoordination ?? releaseCoordinationBySource;
  const result = release({
    root: deps.root, origin: 'message', sourceId: row.sourceId, owner: row.owner,
    // The verdict's lease deadline guards the release: a row renewed or
    // re-owned after the read answers 'stale' instead of being dropped.
    ...(leaseUntil === null ? {} : { leaseUntil }), now,
  });
  return { ...base(row, 'coord-only'), outcome: result.status };
}

function resolveOwnerMismatch(row: ClaimDriftRow, deps: ClaimDriftResolveDeps, now: number): ClaimDriftResolveRow {
  const receivedAt = epochMs(row.receivedAt);
  // The verdict row carries the bus side's stamps; the coordination
  // partner's sourceId is the same `<id>:<cursor>:<receivedAt>` triple the
  // join matched on — epoch milliseconds, exactly what the acquire wrote.
  const sourceId = receivedAt === null ? null : `${row.id}:${row.cursor}:${receivedAt}`;
  const coordOwner = row.coordOwner ?? '';
  const releaseCoord = deps.releaseCoordination ?? releaseCoordinationBySource;
  const coord: { status: string } = sourceId === null || coordOwner === ''
    ? { status: 'invalid' }
    // No leaseUntil guard here: the verdict row carries the BUS side's
    // deadline, not the coordination row's, and the heal frees both sides
    // of the disagreement regardless — owner + sourceId + live is the
    // address this release needs.
    : releaseCoord({ root: deps.root, origin: 'message', sourceId, owner: coordOwner, now });
  // The journal release runs even when the coordination step refused: it
  // is independently guarded — it splices only when no live coordination
  // row still holds the queue key under a different token — so its own
  // status is the honest second half of the evidence.
  const journal: { status: string } = receivedAt === null
    ? { status: 'invalid' }
    : (deps.releaseJournal ?? releaseBusWorkClaimForOwner)({
      id: row.id, cursor: row.cursor, receivedAt, owner: row.owner, root: deps.root, now,
    });
  const coordCleared = coord.status === 'released' || coord.status === 'lost' || coord.status === 'expired';
  const outcome = journal.status === 'released' ? 'released'
    : !coordCleared ? coord.status
    : journal.status;
  return { ...base(row, 'owner-mismatch'), outcome, coordOutcome: coord.status, journalOutcome: journal.status };
}

/**
 * Read the claim-store drift verdict, heal every row it reports, then read
 * the verdict again. Never throws: an unreadable store degrades its own
 * verdict side exactly as the read does, a throwing heal reports
 * 'unavailable' for its row only, and an UNKNOWN verdict attempts nothing.
 * The report's `drift` is the post-resolve verdict — VERIFIED only when
 * the stores provably agree afterwards.
 */
export function resolveClaimStoreDrift(deps: ClaimDriftResolveDeps = {}): ClaimDriftResolveReport {
  const now = typeof deps.now === 'number' && Number.isFinite(deps.now) ? deps.now : Date.now();
  const clocked: ClaimDriftResolveDeps = { ...deps, now };
  const before = readClaimStoreDrift(clocked);
  const results: ClaimDriftResolveRow[] = [];
  if (before.state === 'DRIFT') {
    const attempt = (row: ClaimDriftRow, kind: ClaimDriftResolveKind, heal: () => ClaimDriftResolveRow): void => {
      try { results.push(heal()); }
      catch { results.push({ ...base(row, kind), outcome: 'unavailable' }); }
    };
    for (const row of before.busOnly) attempt(row, 'bus-only', () => resolveBusOnly(row, clocked, now));
    for (const row of before.coordOnly) attempt(row, 'coord-only', () => resolveCoordOnly(row, clocked, now));
    for (const row of before.ownerMismatch) attempt(row, 'owner-mismatch', () => resolveOwnerMismatch(row, clocked, now));
  }
  return {
    schema: CLAIM_DRIFT_RESOLVE_SCHEMA,
    asOf: new Date(now).toISOString(),
    results,
    drift: readClaimStoreDrift(clocked),
  };
}
