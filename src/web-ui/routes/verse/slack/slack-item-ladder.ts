/**
 * One row per Slack thread with its honest work state (RQ-PHX-SLACKITEMLADDER573).
 * Pure: no React, no I/O. The state comes from the shared work-item classifier
 * in core/comms/work-item-state.ts — the same reporting contract the work
 * board, reply-state and work-trace apply — judged over the work-board read
 * plus the coordination-returns ledger; only returns the ledger still
 * qualifies `current` count as evidence. This module only joins the reads.
 */
import { classifyWorkItem, type WorkItemEvidence, type WorkItemState } from '../../../../core/comms/work-item-state.js';
import { returnTemporal } from '../fleet-board/returns-model.js';

export interface LadderThread { threadKey: string; label?: string; at: string }
export interface LadderClaim {
  threadKey: string; owner: string | null; claimId: string | null;
  /** Proof the owner is working (ISO). Absent means no live evidence. */
  liveAt?: string | null;
  /** The evidence source behind `liveAt` — the board classifier's own source
   * string when its verdict was RUNNING. */
  liveSource?: string | null;
  at?: string | null;
}
export interface LadderReturn {
  claimId: string; result: 'VERIFIED' | 'BLOCKED';
  evidenceKind: 'pr' | 'tests' | 'artifact' | 'dependency';
  pr: number | null; head: string | null; evidence: string; at: string;
  /** Freshness window the returns ledger qualifies each receipt with. Only a
   * `current` receipt is state evidence; expired, future, invalid or
   * unqualified rows are background — the same slice the returns strip's
   * headline counts as current verified or blocked. */
  expiresAt: string;
  temporal?: 'current' | 'expired' | 'future' | 'invalid' | 'unknown';
}
export interface LadderRow {
  threadLabel: string; firstSeenIso: string; state: WorkItemState; owner: string | 'unknown';
  evidence: string; asOf: string; stale: boolean;
}

const STALE_MS = 30 * 60_000;
const ms = (iso: string | null | undefined): number => (iso ? Date.parse(iso) : Number.NaN);
/** The source name the coordination-returns projection declares for its rows. */
const RETURNS_SOURCE = 'coordination-ledger';

export function slackItemLadder(
  threads: readonly LadderThread[], claims: readonly LadderClaim[],
  returns: readonly LadderReturn[], now: Date,
): LadderRow[] {
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  // Two deliveries of one thread collapse to one entry keyed by threadKey.
  const byThread = new Map<string, { label: string; first: number }>();
  for (const t of threads) {
    const at = ms(t.at);
    if (Number.isNaN(at) || t.threadKey === '') continue;
    const cur = byThread.get(t.threadKey);
    if (!cur) byThread.set(t.threadKey, { label: t.label ?? t.threadKey, first: at });
    else if (at < cur.first) cur.first = at;
  }
  const rows: LadderRow[] = [];
  for (const [key, t] of byThread) {
    const claim = claims.find(c => c.threadKey === key && c.claimId);
    const owned = claim ?? claims.find(c => c.threadKey === key);
    // Only a receipt the ledger still qualifies `current` is evidence.
    const mine = claim?.claimId
      ? returns.filter(r => r.claimId === claim.claimId && returnTemporal(r, nowMs) === 'current')
      : [];
    const pr = mine.find(r => r.result === 'VERIFIED' && r.evidenceKind === 'pr' && r.pr !== null && r.head !== null);
    const tests = mine.find(r => r.result === 'VERIFIED' && r.evidenceKind === 'tests');
    const artifact = mine.find(r => r.result === 'VERIFIED' && r.evidenceKind === 'artifact');
    const proof = pr ?? tests ?? artifact;
    const verified: WorkItemEvidence['verified'] = proof === undefined ? undefined
      : proof.evidenceKind === 'pr'
        ? { pr: proof.pr!, head: proof.head!, source: RETURNS_SOURCE, at: proof.at }
        : proof.evidenceKind === 'tests'
          ? { tests: proof.evidence, source: RETURNS_SOURCE, at: proof.at }
          : { artifact: proof.evidence, source: RETURNS_SOURCE, at: proof.at };
    const blocked = mine.find(r => r.result === 'BLOCKED');
    const firstIso = new Date(t.first).toISOString();
    const verdict = classifyWorkItem({
      id: key,
      receivedAt: firstIso,
      ...(owned?.owner ? { owner: owned.owner } : {}),
      ...(claim?.claimId ? { claimReceipt: claim.claimId } : {}),
      ...(claim?.liveAt ? { runningEvidence: { source: claim.liveSource || 'work-board', at: claim.liveAt } } : {}),
      ...(blocked ? { blocker: { dependency: blocked.evidence, source: RETURNS_SOURCE, at: blocked.at } } : {}),
      ...(verified ? { verified } : {}),
    }, nowIso);
    const times = [claim?.liveAt, claim?.at, ...mine.map(r => r.at)].map(ms).filter(n => !Number.isNaN(n));
    const newest = times.length ? Math.max(...times) : t.first;
    rows.push({
      threadLabel: t.label, firstSeenIso: firstIso, state: verdict.state,
      owner: owned?.owner || 'unknown',
      evidence: pr ? `PR #${pr.pr}` : claim?.claimId ?? 'none',
      asOf: new Date(newest).toISOString(),
      stale: nowMs - newest > STALE_MS,
    });
  }
  const rank = (r: LadderRow) => r.state === 'BLOCKED' ? 0 : r.state === 'RECEIVED' && r.owner === 'unknown' ? 1 : 2;
  return rows.sort((a, b) => rank(a) - rank(b) || a.firstSeenIso.localeCompare(b.firstSeenIso));
}
