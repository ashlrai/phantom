/**
 * Per-request Slack trace (RQ-PHX-SLACKTRACEVERB339): for every ingested
 * journal entry that carries the ids a reply can bind to, join the durable
 * ingress receipt (journal `bus` outcome) with the send-store evidence and
 * report one outcome. Binding is causal, not temporal: a request is ANSWERED
 * only by the `sent` receipt stored under the exact key of its Leader reply
 * (journaled `requestId`), UNCERTAIN when that key is only `attempted` or its
 * stored evidence is inconsistent, UNANSWERED when no send exists for the key,
 * and BUS-FAILED when the bus append failed (reply evidence is still kept).
 * Rows with no reply identity (legacy rows, the peer path, owner requests not
 * routed to the Leader) are UNCERTAIN with `evidence: 'unverified'`: they are
 * never claimed answered and never certified unanswered, and no timestamp
 * fallback is used. A matching key is correlation evidence, not proof that the
 * content answered the request. Unknown ingress never reports a replyTs.
 * Message text, author ids, request ids and paths are never read or repeated;
 * the output is ids and timestamps only.
 */
import { readSlackJournal, type SlackJournalRead, type SlackObservation } from './slack-journal.js';
import { isSlackChannelId, isSlackTs } from './slack-network.js';
import { readSlackSendReceipts, type SlackSendReceiptRead } from './slack-send-receipts.js';
import { bindSlackReplies, type InboundRequest, type SentReceipt } from './slack-reply-binding.js';

export type SlackTraceIngress = 'posted' | 'duplicate' | 'failed' | 'unknown';
export type SlackTraceOutcome = 'answered' | 'uncertain' | 'bus-failed' | 'unanswered';

export interface SlackTraceRow {
  /** ISO journal receive time. */
  at: string;
  channelId: string;
  threadTs: string;
  messageTs: string;
  /** Local bus append outcome recorded at ingress; `unknown` when the row carries none. */
  ingress: SlackTraceIngress;
  outcome: SlackTraceOutcome;
  /** `sent` receipt ts bound by exact reply key; on bus failure this does not prove execution. */
  replyTs?: string;
  /** `unverified` when identity or receive time cannot establish an eligible request. */
  evidence?: 'unverified';
}

export interface SlackRequestTrace {
  asOf: string;
  rows: SlackTraceRow[];
  /** Counts cover returned rows only, never observations omitted by the journal projection. */
  counts: { total: number; answered: number; uncertain: number; busFailed: number; unanswered: number };
}

export interface SlackRequestTraceRead extends SlackRequestTrace {
  sources: { journal: SlackJournalRead['state']; sends: SlackSendReceiptRead['state'] };
  /**
   * The bounded journal projection dropped valid stored observations
   * (`SlackJournalRead.projectionOmitted`): `rows`/`counts` then cover only
   * the retained newest window, never the whole journal — a verdict drawn
   * from them is unproven for the omitted tail. Present only when true.
   * `projectionOmitted` is the same fact under the coverage-check name.
   */
  journalProjectionOmitted?: boolean;
  /** True when valid observations were omitted; absent when none are reported. Independent of source state. */
  projectionOmitted?: boolean;
  /**
   * Damaged stored observations the bounded journal parse skipped and
   * counted (`SlackJournalRead.skipped`): `rows`/`counts` then cover only
   * verified rows — a verdict drawn from them is unproven for the dropped
   * records. `sources.journal` is already 'degraded' whenever this is
   * nonzero. Present only when at least one row was skipped.
   */
  journalSkipped?: number;
}

export interface SlackRequestTraceOptions {
  runsDir?: string;
  stateRoot?: string;
  now?: () => Date;
  /** Restrict rows to one thread root ts. */
  thread?: string;
}

const compareText = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;

// Only use this comparison for selection; retain the journal's original identity.
function sameThread(a: string, b: string): boolean {
  if (!isSlackTs(a) || !isSlackTs(b)) return false;
  const canonical = (ts: string): string => {
    const [seconds, fraction] = ts.split('.');
    return `${seconds.replace(/^0+(?=\d)/, '')}.${fraction.replace(/0+$/, '')}`;
  };
  return canonical(a) === canonical(b);
}

/**
 * Pure evidence join. Ingested entries missing channel/message/thread ids are
 * skipped (the same rule slackInboundRequests uses: they cannot be bound).
 * Rows sort oldest first by journal `at`.
 */
export function traceSlackRequests(input: {
  entries: readonly SlackObservation[];
  receipts: readonly SentReceipt[];
  now: Date;
  thread?: string;
}): SlackRequestTrace {
  const entries = Array.isArray(input.entries) ? input.entries : [];
  const receipts = Array.isArray(input.receipts) ? input.receipts : [];
  const now = input.now instanceof Date && Number.isFinite(input.now.getTime()) ? input.now : new Date(0);
  interface Pending { req: InboundRequest; ingress: SlackTraceIngress }
  const pending: Pending[] = [];
  for (const entry of entries) {
    if (entry.decision !== 'ingested' || !entry.channelId || !entry.messageTs || !entry.threadTs) continue;
    pending.push({
      req: { at: entry.at, channelId: entry.channelId, messageTs: entry.messageTs, threadTs: entry.threadTs,
        ...(entry.requestId !== undefined ? { requestId: entry.requestId } : {}) },
      ingress: entry.bus ?? 'unknown',
    });
  }
  // Bind all observations before filtering output: a conflicting location or
  // identity in a different ingress state or thread must not certify this
  // request as answered, including when one observation failed its bus append.
  const binding = bindSlackReplies({ requests: pending.map((p) => p.req), receipts, now });
  const nowMs = now.getTime();
  const eligible = (req: InboundRequest): boolean =>
    isSlackChannelId(req.channelId) && isSlackTs(req.messageTs) && isSlackTs(req.threadTs) &&
    Number.isFinite(Date.parse(req.at)) && Date.parse(req.at) <= nowMs;
  const counts = { total: 0, answered: 0, uncertain: 0, busFailed: 0, unanswered: 0 };
  const rows: SlackTraceRow[] = pending.filter((p) => input.thread === undefined || sameThread(p.req.threadTs, input.thread)).map((p) => {
    const { req, ingress } = p;
    const { requestId, ...evidence } = req;
    const row: SlackTraceRow = { ...evidence, ingress, outcome: 'unanswered' };
    const verified = requestId !== undefined && eligible(req);
    const found = verified ? binding.byRequestId.get(requestId) : undefined;
    if (ingress === 'failed') {
      row.outcome = 'bus-failed';
      if (found?.replyTs !== undefined) row.replyTs = found.replyTs;
      if (!verified) row.evidence = 'unverified';
    } else if (!verified) {
      // Missing identity or invalid ingress cannot prove or rule out a reply.
      row.outcome = 'uncertain';
      row.evidence = 'unverified';
    } else if (ingress === 'unknown') {
      // Send evidence cannot establish whether the request was admitted.
      row.outcome = 'uncertain';
    } else if (found?.verdict === 'answered') {
      row.outcome = 'answered';
      row.replyTs = found.replyTs!;
    } else if (found?.verdict === 'uncertain') {
      // Exact-key attempt or inconsistent stored evidence cannot prove a reply.
      row.outcome = 'uncertain';
    }
    counts.total++;
    if (row.outcome === 'answered') counts.answered++;
    else if (row.outcome === 'uncertain') counts.uncertain++;
    else if (row.outcome === 'bus-failed') counts.busFailed++;
    else counts.unanswered++;
    return row;
  });
  rows.sort((a, b) => compareText(a.at, b.at) || compareText(a.messageTs, b.messageTs) || compareText(a.channelId, b.channelId));
  return { asOf: now.toISOString(), rows, counts };
}

/** Read-only join of the on-disk journal and send store; never throws, never writes. */
export function readSlackRequestTrace(options: SlackRequestTraceOptions = {}): SlackRequestTraceRead {
  const now = options.now ?? (() => new Date());
  const journal = readSlackJournal({ ...(options.runsDir !== undefined ? { runsDir: options.runsDir } : {}), limit: 4096 });
  const sends = readSlackSendReceipts(options.stateRoot !== undefined ? { stateRoot: options.stateRoot } : {});
  const trace = traceSlackRequests({
    entries: journal.entries, receipts: sends.receipts, now: now(),
    ...(options.thread !== undefined ? { thread: options.thread } : {}),
  });
  if (sends.state !== 'ok') {
    for (const row of trace.rows) {
      if (row.outcome === 'unanswered') {
        row.outcome = 'uncertain';
        trace.counts.unanswered--;
        trace.counts.uncertain++;
      }
    }
  }
  return {
    ...trace,
    sources: { journal: journal.state, sends: sends.state },
    ...(journal.projectionOmitted === true ? { journalProjectionOmitted: true, projectionOmitted: true } : {}),
    ...((journal.skipped ?? 0) > 0 ? { journalSkipped: journal.skipped } : {}),
  };
}
