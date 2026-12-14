/** One reply-state read for every channel adapter and agent (the Nov12 22:29
 * ET reporting contract). Given a request id it answers with exactly one of
 * RECEIVED, ASSIGNED, RUNNING, BLOCKED or VERIFIED, computed from the durable
 * bus inbox and work-claim records through the shared `classifyWorkItem` rule,
 * never from message text. No record means RECEIVED with "no owner yet".
 *
 * One thread per work item: a later request in the same channel thread
 * resolves to the first request's id, so its replies reuse that id.
 * Read-only: takes no lock, writes nothing, never throws. */
import { inspectBusWorkClaims, type BusWorkClaimView } from '../fleet/bus-work-claims.js';
import type { BusInboxReceipt } from '../fleet/bus-inbox.js';
import { handoffAnswerScope, type HandoffAnswerScope } from '../fleet/handoff-body.js';
import { readAgentRegistry } from '../agents/bus-identity.js';
import { deriveBusWorkItemEvidence, readBusClaimAuthority, readBusInboxEvidence } from './work-item-bus-evidence.js';
import { classifyWorkItem, type WorkItemState } from './work-item-state.js';
import { isRequest } from './work-board.js';
import { scrubSecrets } from '../util/scrub.js';

export const REPLY_STATE_SCHEMA = 'phantom.channels.reply-state.v1';

export interface ReplyState {
  schema: typeof REPLY_STATE_SCHEMA;
  /** Id the caller asked about. */
  requestId: string;
  /** Id every reply must use: the first request of the thread, else requestId. */
  id: string;
  /** The first request's id when requestId was a repeat in the same thread. */
  duplicateOf: string | null;
  state: WorkItemState;
  /** Named claim owner, or null (reply says "no owner yet"). */
  owner: string | null;
  /** Durable claim receipt (the job id), or null. */
  claim: string | null;
  /** What the state rests on; null for states that need none. */
  evidence: {
    running: { source: string; at: string } | null;
    blocked: { dependency: string } | null;
    verified: { pr: number | null; head: string | null; tests: string | null; artifact: string | null } | null;
  };
  /** What is still missing for the next state, in plain words. */
  missing: string[];
  asOf: string;
  source: string;
  /** Where each record was read: found, missing or unavailable. */
  records: { inbox: 'found' | 'missing' | 'unavailable'; claims: 'available' | 'missing' | 'unavailable';
    coordination: 'missing' | 'available' | 'unavailable';
    /** Damaged retained rows the settled inbox scan skipped — present only
     * when the scan settled, so partial coverage never passes as complete;
     * absent when the store was unreadable (coverage unknown). */
    inboxSkipped?: number };
  /** The one plain line a channel adapter posts. */
  text: string;
}

/** HH:MM (UTC) of an ISO stamp, or "unknown" when the stamp is not a time. */
function clock(asOf: string): string {
  const t = Date.parse(asOf);
  return Number.isNaN(t) ? 'unknown' : new Date(t).toISOString().slice(11, 16);
}

/** State, UTC evidence time and source, then one line of evidence. */
function line(r: Omit<ReplyState, 'text'>): string {
  // eslint-disable-next-line no-control-regex -- strip control bytes from untrusted receipt text.
  const safe = (value: string) => scrubSecrets(value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' '));
  const time = clock(r.asOf);
  const date = time === 'unknown' ? '' : `, evidence timestamp: ${new Date(r.asOf).toISOString()}`;
  const head = `${r.state} (as of ${time}${time === 'unknown' ? '' : ' UTC'}, source: ${safe(r.source)}${date})`;
  const who = r.owner !== null && r.claim !== null ? `owner ${r.owner}, claim ${r.claim}` : 'no owner yet';
  const dup = r.duplicateOf !== null ? `; repeat of ${r.duplicateOf}` : '';
  const e = r.evidence;
  let body: string;
  switch (r.state) {
    case 'VERIFIED': {
      const v = e.verified;
      const proof = [
        v?.pr != null ? `PR ${v.pr}${v.head ? ` at ${safe(v.head)}` : ''}` : v?.head ? `head ${safe(v.head)}` : null,
        v?.tests ? `tests ${safe(v.tests)}` : null,
        v?.artifact ? `artifact ${safe(v.artifact)}` : null,
      ];
      body = proof.filter(part => part !== null).join('; ');
      break;
    }
    case 'BLOCKED': body = `waiting on ${e.blocked?.dependency ?? 'unknown'}`; break;
    case 'RUNNING': {
      body = e.running ? `${who}; running evidence: ${safe(e.running.source)}, recorded at ${safe(e.running.at)}` : who;
      break;
    }
    case 'ASSIGNED': body = `${who}${r.missing.length ? ` (missing: ${r.missing.join(', ')})` : ''}`; break;
    default: body = `${who}${r.missing.length ? ` (missing: ${r.missing.join(', ')})` : ''}`;
  }
  const assignment = (r.state === 'BLOCKED' || r.state === 'VERIFIED') && r.owner !== null && r.claim !== null
    ? `${who}; ` : '';
  return `${head}\n${assignment}${body}${dup}`;
}

/** Normalize only fully valid Slack thread references; leave opaque refs untouched. */
function slackThreadIdentity(ref: string): string | undefined {
  const canonical = /^slack:([TE][A-Z0-9]{2,32}):([CDG][A-Z0-9]{2,32}):(\d{1,20})\.(\d{1,10})$/.exec(ref);
  const slash = /^([TE][A-Z0-9]{2,32})\/([CDG][A-Z0-9]{2,32})\/(\d{1,20})\.(\d{1,10})$/.exec(ref);
  const parts = canonical ?? slash;
  if (!parts || (canonical && ref.length > 128)) return undefined;
  return `${parts[1]}:${parts[2]}:${parts[3]!.replace(/^0+/, '') || '0'}.${parts[4]!.replace(/0+$/, '')}`;
}

/** First request of the thread holding `id`, by arrival order; `id` itself when it has no thread. */
function firstInThread(id: string, receipts: readonly BusInboxReceipt[], scope?: HandoffAnswerScope): string {
  const own = receipts.find(row => row.envelope.id === id);
  const ref = own?.envelope.channel_ref;
  if (!own || ref === undefined || ref.trim() === '' || !isRequest(own)) return id;
  const channel = own.envelope.channel ?? 'bus';
  const slackIdentity = channel === 'slack' ? slackThreadIdentity(ref) : undefined;
  // The participant pair resolves through the same identity scope the reply
  // evidence check applies: a repeat posted under another label of either
  // identity is still the same work item's request, while an unreadable
  // registry keeps literal-label matching.
  const sameLabel = (a: string, b: string) => scope?.sameAgent(a, b) ?? a === b;
  let first = own;
  for (const row of receipts) {
    const otherRef = row.envelope.channel_ref;
    const sameRef = otherRef === ref || (slackIdentity !== undefined && otherRef !== undefined &&
      slackThreadIdentity(otherRef) === slackIdentity);
    if ((row.envelope.channel ?? 'bus') !== channel || !sameRef ||
        !sameLabel(row.envelope.to, own.envelope.to) || !sameLabel(row.envelope.from, own.envelope.from) ||
        !isRequest(row)) continue;
    if (row.cursor < first.cursor) first = row;
  }
  return first.envelope.id;
}

export function readReplyState(requestId: string, opts: { root: string; now: number }): ReplyState {
  const now = Number.isSafeInteger(opts.now) && opts.now >= 0 ? opts.now : 0;
  let receipts: BusInboxReceipt[] = [];
  let inboxOk = false;
  let inboxSkipped: number | undefined;
  try {
    const read = readBusInboxEvidence(opts.root);
    inboxOk = read.status === 'ok';
    receipts = read.receipts;
    inboxSkipped = read.status === 'ok' ? read.skipped : undefined;
  } catch { /* unavailable: reported below, state stays RECEIVED */ }
  let claims: BusWorkClaimView[] = [];
  let claimsSource: ReplyState['records']['claims'] = 'unavailable';
  try {
    const inspection = inspectBusWorkClaims(opts.root);
    claimsSource = inspection.source;
    claims = inspection.claims;
  } catch { /* unavailable */ }
  const authority = readBusClaimAuthority(opts.root, now);
  // Reply correlation and thread dedup resolve participant labels through
  // the same registry read every other bus read binds; an unreadable or
  // absent registry keeps literal-label matching.
  const registryRead = readAgentRegistry({ root: opts.root });
  const answerScope = handoffAnswerScope(registryRead.status === 'ok' ? registryRead.registry : undefined);
  const id = firstInThread(requestId, receipts, answerScope);
  const { evidence, inbox } = deriveBusWorkItemEvidence(id, receipts, claims, now, authority, answerScope);
  const c = classifyWorkItem(evidence, new Date(now).toISOString());
  const v = c.state === 'VERIFIED' ? evidence.verified : undefined;
  const b = c.state === 'BLOCKED' ? evidence.blocker : undefined;
  const run = c.state === 'RUNNING' ? evidence.runningEvidence : undefined;
  const base: Omit<ReplyState, 'text'> = {
    schema: REPLY_STATE_SCHEMA, requestId, id, duplicateOf: id === requestId ? null : id,
    state: c.state, owner: evidence.owner ?? null, claim: evidence.claimReceipt ?? null,
    evidence: {
      running: run ? { source: run.source, at: run.at } : null,
      blocked: b ? { dependency: b.dependency } : null,
      verified: v ? { pr: v.pr ?? null, head: v.head ?? null, tests: v.tests ?? null, artifact: v.artifact ?? null } : null,
    },
    missing: c.missing, asOf: c.asOf, source: c.source,
    records: { inbox: inboxOk ? inbox : 'unavailable', claims: claimsSource, coordination: authority.source,
      ...(inboxSkipped === undefined ? {} : { inboxSkipped }) },
  };
  return { ...base, text: line(base) };
}

/** The human lines every CLI spelling prints for a reply state: the state's
 * own `text`, the as-of stamp and — for RUNNING and VERIFIED — the evidence
 * detail lines, each untrusted field scrubbed and control-stripped exactly
 * as `line` scrubs the text. Shared so `phm channels reply-state`,
 * `phm work state` and `ashlr fleet reply-state` can never disagree. */
export function replyStateLines(state: ReplyState): string[] {
  const clean = (value: string) => scrubSecrets(value.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' '));
  const lines = [...state.text.split('\n'), `Evidence as of: ${state.asOf}`];
  if (state.state === 'RUNNING' && state.evidence.running) {
    lines.push('Running evidence:', `Source: ${clean(state.evidence.running.source)}`,
      `Recorded at: ${clean(state.evidence.running.at)}`);
  }
  if (state.state === 'VERIFIED' && state.evidence.verified) {
    const proof = state.evidence.verified;
    const fields = [['PR', proof.pr], ['Head', proof.head], ['Tests', proof.tests], ['Artifact', proof.artifact]] as const;
    const detail = fields.filter(([, value]) => value != null && value !== '')
      .map(([label, value]) => `${label}: ${clean(String(value))}`);
    if (detail.length) lines.push('Verification details:', ...detail);
  }
  return lines;
}
