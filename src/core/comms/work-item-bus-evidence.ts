/** Build the Nov12 22:29 ET work-item evidence record for one bus message id
 * from the real durable stores: the bus inbox (`bus-inbox/messages.json`) and
 * the work-claims table (`bus-work-claims/claims.json`). Read-only: takes no
 * writer lock, writes nothing, makes no network calls and never throws.
 * Bus labels, claim owners and fencing tokens grant no authority; the claims
 * token never leaves bus-work-claims.ts and is not consulted here.
 *
 * The bounded inbox scan and claims inspection are shared helpers
 * (`readBusInboxEvidence`, `deriveBusWorkItemEvidence`) so `work-board.ts` can
 * classify every listed item from one settled inbox read plus one claims
 * inspection instead of rescanning both stores per item. Nothing is cached
 * across calls. */
import { scanBusInbox, type BusInboxReceipt } from '../fleet/bus-inbox.js';
import { inspectBusWorkClaims, type BusWorkClaimView } from '../fleet/bus-work-claims.js';
import { isGroupPresenceBody } from '../fleet/bus-group.js';
import { busReplyAnswersRequest, handoffAnswerScope, type HandoffAnswerScope } from '../fleet/handoff-body.js';
import { listCoordination } from '../agents/claim-store.js';
import { readAgentRegistry } from '../agents/bus-identity.js';
import { RUNNING_FRESH_MS, type WorkItemEvidence } from './work-item-state.js';

export interface BusWorkItemSources {
  /** 'found' when the message id was read; 'missing' when a settled scan did
   * not contain it; 'unavailable' when the store could not be read. */
  inbox: 'found' | 'missing' | 'unavailable';
  /** Damaged retained rows the settled inbox scan skipped and counted —
   * present only when the scan settled (`inbox` 'found'/'missing'), the
   * verified count so partial coverage never passes as complete; absent
   * when the store was unreadable (coverage unknown, never a verified
   * zero). */
  inboxSkipped?: number;
  /** Straight from inspectBusWorkClaims: table state, never evidence. */
  claims: 'available' | 'missing' | 'unavailable';
  /** The coordination lease table's read state behind the claim veto:
   * 'unavailable' means journal claims could not be verified against the
   * shared lease authority and stand as the journal reports them. */
  coordination: 'missing' | 'available' | 'unavailable';
}
export interface BusWorkItemEvidenceResult {
  evidence: WorkItemEvidence;
  sources: BusWorkItemSources;
}

const nonempty = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';

/** Explicit reply-thread metadata must agree; a missing reference retains
 * legacy compatibility. This correlation check confers no authority. */
export function sameBusReplyThread(
  request: Pick<BusInboxReceipt['envelope'], 'channel' | 'channel_ref'>,
  reply: Pick<BusInboxReceipt['envelope'], 'channel' | 'channel_ref'>,
): boolean {
  const a = request.channel_ref, b = reply.channel_ref;
  if (a === undefined || b === undefined || a === b) return true;
  if (request.channel !== 'slack' || reply.channel !== 'slack') return false;
  // Keep the read-only authority import graph unchanged. Use the bridge's
  // Slack id/timestamp grammar for the colon form and its legacy slash form.
  const parse = (ref: string) => /^(?:slack:([TE][A-Z0-9]{2,32}):([CDG][A-Z0-9]{2,32}):|([TE][A-Z0-9]{2,32})\/([CDG][A-Z0-9]{2,32})\/)(\d{1,20})\.(\d{1,10})$/.exec(ref);
  const left = parse(a), right = parse(b);
  if (!left || !right || (left[1] ?? left[3]) !== (right[1] ?? right[3]) ||
    (left[2] ?? left[4]) !== (right[2] ?? right[4])) return false;
  // Compare decimal representations without rounding 20-digit Slack seconds.
  return left[5]!.replace(/^0+/, '') === right[5]!.replace(/^0+/, '') &&
    left[6]!.replace(/0+$/, '') === right[6]!.replace(/0+$/, '');
}

/** Both aliases, when present, must name the same exact request. */
function replyTargets(body: Record<string, unknown>, id: string): boolean {
  const camel = Object.hasOwn(body, 'inReplyTo');
  const snake = Object.hasOwn(body, 'in_reply_to');
  return (camel || snake) && (!camel || body['inReplyTo'] === id) &&
    (!snake || body['in_reply_to'] === id) && id !== '';
}

/** A reply names its request through the `inReplyTo` key that
 * bus-reply-post.ts stamps (`in_reply_to` is accepted for peer-protocol
 * bodies). Only a `verified` object carrying pr+head, tests or an artifact is
 * verification evidence under the reporting contract. */
function replyVerifiedEvidence(row: BusInboxReceipt, id: string): WorkItemEvidence['verified'] {
  const body = row.envelope.body;
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return undefined;
  if (!replyTargets(body, id)) return undefined;
  const verified = body['verified'];
  if (verified === null || verified === undefined || typeof verified !== 'object' || Array.isArray(verified)) return undefined;
  const pr = typeof verified['pr'] === 'number' && Number.isInteger(verified['pr']) && verified['pr'] > 0 ? verified['pr'] : undefined;
  const head = nonempty(verified['head']) ? verified['head'] : undefined;
  const tests = nonempty(verified['tests']) ? verified['tests'] : undefined;
  const artifact = nonempty(verified['artifact']) ? verified['artifact'] : undefined;
  if (!((pr !== undefined && head !== undefined) || tests !== undefined || artifact !== undefined)) return undefined;
  return { pr, head, tests, artifact, source: `bus-reply:${row.envelope.id}`, at: new Date(row.receivedAt).toISOString() };
}

/** Blocker evidence from an in-reply bus reply whose body carries
 * `{"blocked":{"dependency":"<what it waits on>"}}`. Only the trimmed
 * dependency (<= 200 chars, not "unknown") is kept; reply text is untrusted. */
function replyBlockedEvidence(row: BusInboxReceipt, id: string): WorkItemEvidence['blocker'] {
  const body = row.envelope.body;
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return undefined;
  if (!replyTargets(body, id)) return undefined;
  const blocked = body['blocked'];
  if (blocked === null || blocked === undefined || typeof blocked !== 'object' || Array.isArray(blocked)) return undefined;
  const dep = blocked['dependency'];
  if (!nonempty(dep)) return undefined;
  const dependency = dep.trim();
  if (dependency.length > 200 || dependency.toLowerCase() === 'unknown') return undefined;
  return { dependency, source: `bus-reply:${row.envelope.id}`, at: new Date(row.receivedAt).toISOString() };
}

/** Evidence for the claim bound to this receipt. The receipt coordinates
 * (id, cursor, receivedAt) must all match, so a stale claim for a re-posted
 * id cannot pass as current. */
function claimEvidence(evidence: WorkItemEvidence, claims: BusWorkClaimView[], receipt: BusInboxReceipt, now: number): void {
  const claim = claims.find(c => c.id === receipt.envelope.id && c.cursor === receipt.cursor && c.receivedAt === receipt.receivedAt);
  if (!claim) return;
  evidence.owner = claim.owner;
  evidence.claimReceipt = `bus-claim:${claim.id}:${claim.cursor}:${claim.receivedAt}`;
  if (claim.completedAt !== null) return;
  const until = new Date(claim.leaseUntil).toISOString();
  if (claim.leaseUntil > now) {
    evidence.runningEvidence = { source: `bus-work-claims lease-until ${until}`, at: new Date(now).toISOString() };
  } else if (now - claim.leaseUntil > RUNNING_FRESH_MS) {
    // A lease dead past the freshness window is stale running evidence: kept
    // so the classifier reports 'fresh running evidence' missing. A lease
    // lapsed within the window counts as no running evidence at all.
    evidence.runningEvidence = { source: `bus-work-claims lease-until ${until}`, at: until };
  }
}

/**
 * The coordination lease table's live message-claim set — the shared
 * authority every claim origin coordinates through. Seat handoffs,
 * work-visibility releases and session-handoff settles mutate it
 * directly, never the `bus-work-claims` journal, so a journal row can
 * outlive the lease it recorded. `liveSourceIds` carries each live
 * message-origin row's `<id>:<cursor>:<receivedAt>` sourceId — the same
 * coordinates the journal claim and its `bus-claim:` receipt encode —
 * and is null only when the table itself could not be read, so an
 * unreadable authority never vetoes journal evidence it cannot check.
 */
export interface BusClaimAuthority {
  source: 'missing' | 'available' | 'unavailable';
  liveSourceIds: ReadonlySet<string> | null;
}

export function readBusClaimAuthority(root: string, now: number): BusClaimAuthority {
  const listed = listCoordination(root, now);
  if (listed.source === 'unavailable') return { source: 'unavailable', liveSourceIds: null };
  const liveSourceIds = new Set<string>();
  for (const row of listed.claims) {
    if (row.origin === 'message' && row.live) liveSourceIds.add(row.sourceId);
  }
  return { source: listed.source, liveSourceIds };
}

/**
 * The journal claims the coordination authority still backs. Only a claim
 * asserting a currently valid lease (`completedAt` unset and `leaseUntil`
 * in the future) can be vetoed: it stands only while a live message-origin
 * coordination row carries its `<id>:<cursor>:<receivedAt>` sourceId —
 * released through any bypass path it drops out and the work reads
 * claimable again, the same verdict `claim list`, `work mine` and the
 * unified inbox already reach through the coordination table. Completed
 * and already-expired journal rows are durable history the settled
 * coordination row legitimately no longer lists, so they always stand.
 * `authority` undefined or unreadable keeps every journal claim: unknown
 * lease state never erases recorded evidence.
 */
export function authoritativeBusClaims(
  claims: readonly BusWorkClaimView[], authority: BusClaimAuthority | undefined, now: number,
): BusWorkClaimView[] {
  if (authority === undefined || authority.liveSourceIds === null) return [...claims];
  const live = authority.liveSourceIds;
  return claims.filter(claim => claim.completedAt !== null || claim.leaseUntil <= now ||
    live.has(`${claim.id}:${claim.cursor}:${claim.receivedAt}`));
}

export interface BusInboxEvidenceRead {
  /** 'ok' only when the bounded scan settled; 'unavailable' carries no
   * receipts, so a partial scan is never mistaken for evidence. */
  status: 'ok' | 'unavailable';
  receipts: BusInboxReceipt[];
  /** Damaged retained rows the tolerant scan skipped and counted — present
   * only on 'ok' (0 on a clean or verified-missing store), absent on
   * 'unavailable' where coverage is unknown, never a verified zero. */
  skipped?: number;
}

/** One bounded inbox scan shared by the single-item collector and the work
 * board. The tolerant `scanBusInbox` snapshot read replaces the strict page
 * walk: it keeps every retained receipt in cursor order with the stored TTL
 * unrewritten — a zero clock counts every retained row live, so
 * retained-but-expired receipts still count as evidence exactly as the page
 * read's zero clock did — skips and counts damaged rows instead of letting
 * one bad row hide every reply the way the paged read did, and answers
 * unavailable only when the store itself cannot be read. A verified-missing
 * store scans to the same empty read the page walk settled on. */
export function readBusInboxEvidence(root: string): BusInboxEvidenceRead {
  const scan = scanBusInbox({ root, now: () => 0 });
  if (scan.source === 'unavailable') return { status: 'unavailable', receipts: [] };
  return { status: 'ok', receipts: scan.rows, skipped: scan.skipped };
}

export interface BusWorkItemDerived {
  evidence: WorkItemEvidence;
  /** 'found' when the request receipt is in the settled scan. */
  inbox: 'found' | 'missing';
}

/** Pure derivation of one item's evidence from an already-read inbox scan
 * and one claims inspection: the request receipt, its newest valid structured
 * result, and the claim bound to the exact receipt coordinates. `answerScope`
 * is the identity scope reply correlation resolves participant labels
 * through — the same `handoffAnswerScope` binding every other bus read's
 * recipient -> sender rule applies; undefined keeps literal-label matching,
 * so an unreadable registry narrows the check rather than widening it. */
export function deriveBusWorkItemEvidence(
  id: string, receipts: BusInboxReceipt[], claims: BusWorkClaimView[], now: number,
  authority?: BusClaimAuthority, answerScope?: HandoffAnswerScope,
): BusWorkItemDerived {
  const evidence: WorkItemEvidence = { id };
  const request = receipts.find(row => row.envelope.id === id);
  let resultCursor = -Infinity;
  for (const row of receipts) {
    if (!request || row.cursor <= request.cursor || row.cursor <= resultCursor
      || row.receivedAt < request.receivedAt) continue;
    // Routing labels correlate replies; they do not authenticate participants.
    // The pair resolves through the shared identity scope — a reply under
    // any label of either identity, or from a member of a group-addressed
    // room, answers the request exactly as the handoff/awaiting surfaces
    // already credit it.
    if (!busReplyAnswersRequest(request.envelope, row.envelope, answerScope)) continue;
    if (!sameBusReplyThread(request.envelope, row.envelope)) continue;
    if (isGroupPresenceBody(row.envelope.body)) continue;
    // Match the classifier's private five-minute future-skew boundary; it has
    // no historical TTL. Check Date validity before reply conversion to ISO.
    if (!Number.isFinite(new Date(row.receivedAt).getTime()) ||
      !(row.receivedAt - now <= 5 * 60 * 1000)) continue;
    // Verification wins when both result kinds are valid on the same receipt.
    const verified = replyVerifiedEvidence(row, id);
    if (verified) {
      evidence.verified = verified;
      delete evidence.blocker;
      resultCursor = row.cursor;
      continue;
    }
    const blocker = replyBlockedEvidence(row, id);
    if (blocker) {
      evidence.blocker = blocker;
      delete evidence.verified;
      resultCursor = row.cursor;
    }
  }
  if (request) {
    evidence.receivedAt = new Date(request.receivedAt).toISOString();
    claimEvidence(evidence, authoritativeBusClaims(claims, authority, now), request, now);
  }
  return { evidence, inbox: request ? 'found' : 'missing' };
}

export interface BusWorkItemReaders {
  inbox: typeof readBusInboxEvidence;
  claims: typeof inspectBusWorkClaims;
  coordination: typeof readBusClaimAuthority;
  /** The identity scope reply correlation resolves through, bound from the
   * agent registry beside the bus store under the same root; undefined —
   * unreadable or absent — keeps literal-label matching. Optional so custom
   * reader seams keep the literal-label read they were written against. */
  answerScope?: (root: string) => HandoffAnswerScope | undefined;
}

/** Bind the agent registry the reply-correlation rule resolves labels
 * through: the registry sits beside the bus store under the same root, and
 * an unreadable or absent registry binds undefined (or an empty registry's
 * literal-equivalent scope) so unknown identity state never widens which
 * replies count as the request's answer. */
function readBusReplyAnswerScope(root: string): HandoffAnswerScope | undefined {
  const read = readAgentRegistry({ root });
  return read.status === 'ok' ? handoffAnswerScope(read.registry) : undefined;
}

/** One observation per call; the stores are not an atomic transaction. */
export function collectBusWorkItemEvidenceBatch(
  ids: readonly string[], opts: { root: string; now: number },
  readers: BusWorkItemReaders = { inbox: readBusInboxEvidence, claims: inspectBusWorkClaims,
    coordination: readBusClaimAuthority, answerScope: readBusReplyAnswerScope },
): BusWorkItemEvidenceResult[] {
  const now = Number.isSafeInteger(opts.now) && opts.now >= 0 ? opts.now : 0;
  let read: BusInboxEvidenceRead = { status: 'unavailable', receipts: [] };
  try { read = readers.inbox(opts.root); } catch { /* stays unavailable */ }
  let claims: BusWorkClaimView[] = [];
  let claimsSource: BusWorkItemSources['claims'] = 'unavailable';
  try {
    const inspection = readers.claims(opts.root);
    claimsSource = inspection.source;
    claims = inspection.claims;
  } catch { /* stays unavailable */ }
  let authority: BusClaimAuthority = { source: 'unavailable', liveSourceIds: null };
  try { authority = readers.coordination(opts.root, now); } catch { /* stays unavailable */ }
  let answerScope: HandoffAnswerScope | undefined;
  try { answerScope = readers.answerScope?.(opts.root); } catch { /* stays undefined: literal labels */ }
  return ids.map(id => {
    const derived = deriveBusWorkItemEvidence(id, read.receipts, claims, now, authority, answerScope);
    return { evidence: derived.evidence, sources: {
      inbox: read.status === 'ok' ? derived.inbox : 'unavailable',
      ...(read.status === 'ok' && read.skipped !== undefined ? { inboxSkipped: read.skipped } : {}),
      claims: claimsSource, coordination: authority.source,
    } };
  });
}

export function collectBusWorkItemEvidence(id: string, opts: { root: string; now: number }): BusWorkItemEvidenceResult {
  return collectBusWorkItemEvidenceBatch([id], opts)[0]!;
}
