/** Read-only status for one exact Slack ingress receipt, never a thread sibling. */
import { collectBusWorkItemEvidence } from './work-item-bus-evidence.js';
import { classifyWorkItem, type WorkItemState } from './work-item-state.js';
import { scrubSecrets } from '../util/scrub.js';

export interface SlackStatusReceipt {
  receiptId: string | null;
  state: WorkItemState;
  owner: string | null;
  claimReceipt: string | null;
  asOf: string;
  evidenceAsOf: string;
  source: string;
  /** Damaged retained rows the settled inbox scan skipped — present only
   * when the scan settled, so partial coverage never passes as complete;
   * absent when the store was unreadable (coverage unknown). */
  inboxSkipped?: number;
  text: string;
}

const safe = (value: string): string => scrubSecrets(value)
  .replace(/[\r\n\p{Cc}\p{Zl}\p{Zp}]/gu, ' ').replace(/[<>&]/g, '?').slice(0, 300);

/** Reuse the fleet's persisted evidence and classifier; this never creates a receipt. */
export function readSlackStatusReceipt(id: string, options: { root: string; now: number }): SlackStatusReceipt {
  const asOf = new Date(options.now).toISOString();
  const { evidence, sources } = collectBusWorkItemEvidence(id, options);
  const classified = classifyWorkItem(evidence, asOf);
  const receiptId = sources.inbox === 'found' ? id : null;
  const dependency = receiptId === null ? `bus-inbox/messages.json (${sources.inbox})`
    : sources.claims === 'unavailable' && !['VERIFIED', 'BLOCKED'].includes(classified.state)
      ? 'bus-work-claims/claims.json (unavailable)' : null;
  const state = dependency ? 'BLOCKED' : classified.state;
  const evidenceAsOf = dependency ? 'unknown' : safe(classified.asOf);
  const source = `bus-inbox/messages.json + bus-work-claims/claims.json; evidence: ${safe(classified.source)}`;
  const owner = evidence.owner ? safe(evidence.owner) : null;
  const claimReceipt = evidence.claimReceipt ? safe(evidence.claimReceipt) : null;
  let detail = `owner ${owner ?? 'unassigned'}; claim ${claimReceipt ?? 'none'}`;
  if (state === 'BLOCKED') detail = `missing dependency: ${safe(dependency ?? evidence.blocker!.dependency)}`;
  else if (state === 'VERIFIED') {
    const verified = evidence.verified!;
    detail = verified.pr && verified.head ? `PR ${verified.pr}; head ${safe(verified.head)}`
      : verified.tests ? `tests ${safe(verified.tests)}` : `artifact ${safe(verified.artifact!)}`;
  } else if (classified.missing.length) detail += `; missing: ${classified.missing.join(', ')}`;
  if (dependency) detail += '; dependency observed at read time; onset unknown';
  const coverage = sources.inbox === 'unavailable'
    ? '\ninbox coverage unknown: durable inbox scan unavailable at read time'
    : typeof sources.inboxSkipped === 'number' && sources.inboxSkipped > 0
      ? `\ninbox coverage partial: skipped ${sources.inboxSkipped} damaged retained ${sources.inboxSkipped === 1 ? 'row' : 'rows'}; retained inbox coverage is partial`
      : '';
  const text = `${state} · receipt ${receiptId === null ? 'unavailable' : safe(receiptId)} · as of ${asOf} · source ${source}\nevidence as of ${evidenceAsOf}\n${detail}${coverage}`;
  return { receiptId, state, owner, claimReceipt, asOf, evidenceAsOf, source,
    ...(sources.inboxSkipped === undefined ? {} : { inboxSkipped: sources.inboxSkipped }), text };
}
