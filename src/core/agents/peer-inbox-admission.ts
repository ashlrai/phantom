/**
 * The peer-inbox admission proofs — the one rule `phm agentnet peers read`
 * (the sessioned read), `phm agents bus status`'s `peerInbox` section and
 * the unified inbox's `peer-inbox` source share, extracted so the three
 * reads can never drift on what counts as admitted peer mail. A retained
 * bus envelope is admitted for a live-enrolled callsign when the
 * coordination ledger proves this host sent it to that callsign — same
 * envelope id, send instant equal to the receipt time, body digest
 * matching, inside the 24h live window — or when the private dispatch
 * journal proves this host published that `work.result` outcome to the
 * addressed callsign with the exact body it wrote. Callers keep their own
 * store reads — the sessioned and status reads use the canonical agentnet
 * readers while the unified inbox mirrors the schemas for its Tier-1
 * closure — and hand this module the parsed rows; only the matching rule
 * lives here. Read-only and pure: no store access, no clock of its own,
 * no writes.
 */
import { createHash } from 'node:crypto';

/** The live-admission window every peer-inbox read applies to coordination-ledger rows — 24h from the recorded send instant. */
export const PEER_INBOX_LIVE_MS = 86_400_000;

/** The wire id shape `consumePeerWork` stamps on published `work.result` replies — the same expression the sessioned read and the status probe apply. */
export const PEER_INBOX_WORK_RESULT_ID = /^(pw-[a-f0-9]{32})-(reserved|admitted|complete|failed)$/;

/** The coordination-ledger fields the admission proofs read — the canonical `PeerLedgerRow`/`Row` and the unified inbox's mirrored row all satisfy it. */
export interface PeerInboxAdmissionLedgerRow {
  /** Bus envelope id the send was admitted for. */
  id: string;
  /** The enrolled callsign the send was addressed to. */
  target: string;
  /** Recorded send instant, epoch ms. */
  at: number;
  /** sha256 hex of the posted envelope's JSON. */
  digest: string;
}

/** The dispatched `work.result` receipt fields the journal proof reads — the canonical `WorkDispatchReceipt` and the unified inbox's mirrored receipt both satisfy it. */
export interface PeerInboxWorkResultReceipt {
  /** The proposing peer callsign the result was published to. */
  peer: string;
  /** The consuming callsign that posted the result. */
  consumer: string;
  /** The outcome the journal recorded. */
  outcome: string;
  /** The outcome last confirmed sent; only the latest sent outcome admits. */
  sent?: string;
}

/**
 * The precomputed admission inputs one peer-inbox read builds once per
 * call: the live-enrolled callsigns (each surface's own bindings read,
 * already filtered to `expiresAt > now`), the dispatched `work.result`
 * receipts keyed by receipt id and the ledger rows admitted for a live
 * callsign inside the window grouped by bus envelope id. `R` stays the
 * caller's own receipt type so its body serializer applies unchanged.
 */
export interface PeerInboxAdmission<R extends PeerInboxWorkResultReceipt = PeerInboxWorkResultReceipt> {
  /** Live-enrolled callsigns — bindings whose `expiresAt` is still ahead of the read's clock. */
  callsigns: ReadonlySet<string>;
  /** Ledger rows admitted for a live callsign inside the window, grouped by the bus envelope `id` they prove. */
  ledgerByEnvelopeId: ReadonlyMap<string, readonly PeerInboxAdmissionLedgerRow[]>;
  /** Dispatched `work.result` receipts by receipt id — the journal's publish proof. */
  dispatched: ReadonlyMap<string, R>;
}

/**
 * Group the coordination ledger's admission rows the way every peer-inbox
 * read needs them: only rows whose `target` is a live-enrolled callsign
 * and whose recorded send instant `at` is not in the future and sits
 * inside the 24h live window — the same `callsigns.has(target)`,
 * `at <= nowMs` and `nowMs - at < PEER_INBOX_LIVE_MS` filter
 * `readPeerInbox`, `probePeerInbox` and `readPeerInboxSource` each applied
 * inline — grouped by the bus envelope `id` they prove. A row outside the
 * window or naming an unenrolled callsign can never admit, so it never
 * enters the map.
 */
export function buildPeerInboxAdmission<R extends PeerInboxWorkResultReceipt>(input: {
  callsigns: Iterable<string>;
  ledgerRows: readonly PeerInboxAdmissionLedgerRow[];
  dispatched: ReadonlyMap<string, R>;
  nowMs: number;
}): PeerInboxAdmission<R> {
  const callsigns = new Set(input.callsigns);
  const ledgerByEnvelopeId = new Map<string, PeerInboxAdmissionLedgerRow[]>();
  for (const row of input.ledgerRows) {
    if (!callsigns.has(row.target) || row.at > input.nowMs || input.nowMs - row.at >= PEER_INBOX_LIVE_MS) continue;
    const list = ledgerByEnvelopeId.get(row.id);
    if (list === undefined) ledgerByEnvelopeId.set(row.id, [row]);
    else list.push(row);
  }
  return { callsigns, ledgerByEnvelopeId, dispatched: input.dispatched };
}

/**
 * The live-enrolled callsigns one bindings read yields — every peer whose
 * `expiresAt` is still ahead of the read's clock, the same liveness split
 * `listPeers`/`authenticatePeer` apply. Each surface keeps its own bindings
 * parse (the canonical `readPeerBindings` or the unified inbox's mirrored
 * schema); this is only the shared expiry filter.
 */
export function peerInboxLiveCallsigns(
  peers: readonly { callsign: string; expiresAt: number }[], nowMs: number,
): Set<string> {
  const callsigns = new Set<string>();
  for (const peer of peers) if (peer.expiresAt > nowMs) callsigns.add(peer.callsign);
  return callsigns;
}

/**
 * The callsigns one retained bus envelope's admission proofs accept it
 * for — the sorted set `readPeerInbox` reduces to a boolean,
 * `probePeerInbox` counts non-empty and `readPeerInboxSource` reports as
 * `admittedFor`. `original` is the stored envelope record the send-time
 * digest covers — hashed whole, exactly as `sendPeerMessage` stamped it —
 * so callers pass the unrewritten original (`originalEnvelope` on the
 * paged reads, `row.envelope` on the tolerant scan), never the
 * TTL-adjusted view. `receivedAt` is the receipt's own store time, which
 * must equal the ledger row's recorded send instant. A `work.result` wire
 * id additionally needs the dispatch journal's proof that this host
 * published that outcome to the addressed callsign;
 * `resultBodyJson` serializes the expected body through the caller's own
 * receipt type (the canonical `workDispatchResultBody` or the unified
 * inbox's mirrored `peerInboxResultBody`, which parse to identical JSON).
 * An empty result means not admitted; the caller decides how an empty set
 * reports (skip the row, leave it uncounted, omit the item).
 */
export function peerInboxAdmittedCallsigns<R extends PeerInboxWorkResultReceipt, T extends {
  id: string; from: string; to: string; body: unknown;
}>(original: T, receivedAt: number, admission: PeerInboxAdmission<R>,
  resultBodyJson: (receipt: R) => string): string[] {
  const admitted = new Set<string>();
  const candidates = admission.ledgerByEnvelopeId.get(original.id);
  if (candidates !== undefined && candidates.length > 0) {
    const digest = createHash('sha256').update(JSON.stringify(original)).digest('hex');
    for (const row of candidates) {
      if (receivedAt === row.at && row.digest === digest) admitted.add(row.target);
    }
  }
  const match = PEER_INBOX_WORK_RESULT_ID.exec(original.id);
  if (match !== null && admission.callsigns.has(original.to)) {
    const receipt = admission.dispatched.get(match[1]!);
    if (receipt !== undefined && receipt.peer === original.to &&
        receipt.sent === match[2] && receipt.outcome === match[2] &&
        original.from === receipt.consumer &&
        JSON.stringify(original.body) === resultBodyJson(receipt)) {
      admitted.add(original.to);
    }
  }
  return [...admitted].sort();
}
