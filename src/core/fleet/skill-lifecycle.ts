/**
 * skill-lifecycle.ts - sanctioned status transitions for learned skill cards.
 *
 * The skill-card ledger is append-only revisions per skillId
 * (~/.ashlr/skills/cards, $ASHLR_HOME/skills/cards): the newest revision is
 * the card's live state, and retrieval (skill-retrieval.ts
 * inspectCurrentCards) keeps only the newest revision of each skill -
 * "a newer revoked/deprecated/candidate or non-proposal revision
 * suppresses older rows, so retrieval never falls back across an explicit
 * lifecycle update." The schema has carried 'deprecated' and 'revoked'
 * statuses since the ledger's first revision, `phm skills list --status`
 * filters on them, and the trajectory-outcome backlog
 * (improve/skill-outcome-backlog.ts) files work items for cards whose
 * observed selections keep landing adverse post-merge outcomes - but
 * until this module NOTHING could write those statuses. A verified card
 * whose guidance keeps company with reverted or regressed merges stayed
 * 'verified' forever: the backlog item itself had to tell the fleet the
 * withdrawal was owner-only, and the only theoretical path was an agent
 * hand-assembling an attested successor row - revision bump, canonical
 * content hash, domain-separated HMAC - which no sanctioned surface
 * performed or tested.
 *
 * transitionSkillCard closes that gap the way the ledger already models
 * it: one appended successor revision carrying the target status, every
 * other field preserved verbatim from the live revision (the learning
 * provenance - proposalId, runId, trajectoryId, routeSnapshot,
 * verification, labelBasis, learningEpoch - still describes where the
 * card came from; the status field alone carries the lifecycle verdict).
 *
 * Attestation is load-bearing, not decorative. inspectCurrentCards parses
 * every row through verifyAttestedSkillCard, so an unattested successor
 * is invisible to retrieval: appended beside a still-verified revision it
 * would suppress NOTHING while looking like a completed withdrawal. The
 * transition therefore re-signs the successor through the same boundary
 * the mint path uses - attestPostMergeCreditSkillCard when the card's
 * labelBasis carries a verifiable post-merge credit release token,
 * attestSkillCard otherwise - and REFUSES ('unattestable') when the live
 * revision verifies but the successor cannot be signed (a verified card
 * missing proposalId or verification.diffHash). A live revision that
 * does not verify was never retrieval-visible (candidate/imported drafts
 * carry no attestation by design), so its successor is written unsigned
 * and the report says attested:false - the ledger records the decision
 * and `phm skills list` shows it, while retrieval was never serving the
 * card anyway.
 *
 * Honesty rules, same as every other skill-ledger writer:
 *  - Read-only until the append. The corpus is read once through
 *    readSkillCardCorpus' complete bounded read; a 'degraded' corpus
 *    cannot prove which revision is live, so the transition refuses
 *    rather than supersede evidence it cannot see, and 'missing' is a
 *    clean empty source (no card can exist). Nothing is written and no
 *    network is touched before the decision is made.
 *  - Idempotent. A card whose live revision already carries the target
 *    status reports 'unchanged' and appends nothing; deprecating an
 *    already-revoked card (or the reverse) is a real transition - the
 *    statuses are distinct lifecycle verdicts, not aliases.
 *  - Verified persistence. recordSkillCard is best-effort and void, so
 *    the transition re-reads the corpus and confirms the successor
 *    revision actually landed before reporting 'applied'; a read-back
 *    that cannot confirm reports 'write-unverified', never a claimed
 *    write.
 *  - No re-activation. This module only moves a card toward the terminal
 *    statuses. deprecated/revoked → verified would need the full
 *    verification and credit-release evidence chain re-proven, which is
 *    the mint path's job (learnFromApplied), not a status flip.
 */
import type { SkillCard } from '../types.js';
import { attestPostMergeCreditSkillCard, hasReleasedPostMergeCredit } from './post-merge-credit.js';
import { attestSkillCard, verifyAttestedSkillCard } from './skill-attestation.js';
import { readSkillCardCorpus, recordSkillCard } from './skill-records.js';

/** The lifecycle statuses this module can write - the schema's non-live verdicts. */
export type SkillLifecycleStatus = 'deprecated' | 'revoked';

export const SKILL_LIFECYCLE_STATUSES: readonly SkillLifecycleStatus[] = ['deprecated', 'revoked'];

/**
 * The transition's outcome. 'applied' means the successor revision was
 * appended AND confirmed by the read-back; 'unchanged' means the live
 * revision already carried the target status; 'not-found' means no card
 * with the skillId exists in a readable corpus; 'corpus-degraded' and
 * 'corpus-missing' report the corpus read's own state; 'unattestable'
 * means the live revision verifies for retrieval but the successor could
 * not be signed - writing it anyway would leave the verified revision
 * live while claiming a withdrawal, so the transition refuses;
 * 'write-unverified' means the append was attempted but the read-back
 * could not confirm the successor (the write may or may not have landed
 * - unknown, never claimed); 'refused' means the transition cannot be
 * constructed at all (a live revision number that cannot be incremented
 * safely).
 */
export type SkillLifecycleState =
  | 'applied'
  | 'unchanged'
  | 'not-found'
  | 'corpus-degraded'
  | 'corpus-missing'
  | 'unattestable'
  | 'write-unverified'
  | 'refused';

export interface SkillLifecycleReport {
  schemaVersion: 1;
  /** The requested transition. */
  status: SkillLifecycleStatus;
  state: SkillLifecycleState;
  skillId: string;
  /** The live revision the decision was computed against; absent when no card was found. */
  fromRevision?: number;
  /** The live revision's status before the transition. */
  fromStatus?: SkillCard['status'];
  /** The appended successor revision when state is 'applied'. */
  toRevision?: number;
  /** Whether the appended successor carries a verifying attestation. */
  attested?: boolean;
  /** One bounded sentence of human-readable detail for the CLI's text output. */
  detail?: string;
}

export interface SkillLifecycleOptions {
  /** Timestamp for the successor revision (default: current time); tests inject a fixed instant. */
  now?: string;
}

/**
 * The newest revision per skillId - the same recency rule skill-list and
 * skill-nudge apply: higher revision wins, timestamp breaks ties. The
 * corpus read returns every retained revision as its own row.
 */
function newestCardRevisions(cards: readonly SkillCard[]): Map<string, SkillCard> {
  const latest = new Map<string, SkillCard>();
  for (const card of cards) {
    const old = latest.get(card.skillId);
    if (!old || (card.revision !== old.revision ? card.revision > old.revision : card.ts > old.ts)) {
      latest.set(card.skillId, card);
    }
  }
  return latest;
}

function report(
  status: SkillLifecycleStatus,
  skillId: string,
  state: SkillLifecycleState,
  extra: Partial<SkillLifecycleReport> = {},
  detail?: string,
): SkillLifecycleReport {
  return {
    schemaVersion: 1,
    status,
    state,
    skillId,
    ...(extra.fromRevision !== undefined ? { fromRevision: extra.fromRevision } : {}),
    ...(extra.fromStatus !== undefined ? { fromStatus: extra.fromStatus } : {}),
    ...(extra.toRevision !== undefined ? { toRevision: extra.toRevision } : {}),
    ...(extra.attested !== undefined ? { attested: extra.attested } : {}),
    ...(detail ? { detail } : {}),
  };
}

/**
 * Append the successor revision that moves `skillId`'s live card to
 * `status` ('deprecated' or 'revoked'). Total: every failure mode is a
 * typed report state, never a throw into the caller.
 */
export function transitionSkillCard(
  skillId: string,
  status: SkillLifecycleStatus,
  opts: SkillLifecycleOptions = {},
): SkillLifecycleReport {
  // Set once the successor append is attempted: a throw before it means
  // nothing was written ('refused'); a throw after it leaves the write
  // unconfirmed ('write-unverified').
  let writeAttempted = false;
  try {
    const id = typeof skillId === 'string' ? skillId.trim() : '';
    if (id === '') {
      return report(status, '', 'not-found', {}, 'empty skill id');
    }
    const corpus = readSkillCardCorpus();
    if (corpus.sourceState === 'degraded') {
      return report(status, id, 'corpus-degraded', {},
        'the skill card corpus read is degraded - the live revision cannot be proven, so no transition was attempted');
    }
    if (corpus.sourceState === 'missing' || corpus.cards.length === 0) {
      return report(status, id, 'corpus-missing', {},
        'no skill card corpus exists on this install - nothing to transition');
    }
    const current = newestCardRevisions(corpus.cards).get(id);
    if (current === undefined) {
      return report(status, id, 'not-found', {},
        `no skill card named '${id}' exists in the corpus`);
    }
    const base = {
      fromRevision: current.revision,
      fromStatus: current.status,
    };
    if (current.status === status) {
      return report(status, id, 'unchanged', base,
        `the live revision ${current.revision} already carries status '${status}'`);
    }
    if (!Number.isSafeInteger(current.revision + 1)) {
      return report(status, id, 'refused', base,
        `revision ${current.revision} cannot be incremented safely`);
    }

    // The successor preserves every content and provenance field verbatim;
    // only revision, ts and status change, and the stale signature fields
    // are dropped so the attestation below binds the new payload.
    const { contentHash: _contentHash, attestation: _attestation, ...payload } = current;
    const ts = opts.now ?? new Date().toISOString();
    const successor: SkillCard = {
      ...payload,
      revision: current.revision + 1,
      ts,
      status,
    };

    // Re-sign through the same boundary the mint path uses. A live
    // revision retrieval can see MUST be superseded by one retrieval can
    // also see - an unsigned successor beside a verified revision would
    // leave the card live while reporting a withdrawal.
    const liveVerifies = verifyAttestedSkillCard(current);
    const signed = hasReleasedPostMergeCredit(successor.labelBasis)
      ? attestPostMergeCreditSkillCard(successor)
      : attestSkillCard(successor);
    if (signed === null) {
      if (liveVerifies) {
        return report(status, id, 'unattestable', base,
          `the live revision verifies for retrieval but the successor cannot be attested (a verified card needs proposalId and verification.diffHash) - refusing rather than writing a withdrawal retrieval cannot see`);
      }
      // The live revision never verified, so retrieval never served it;
      // an unsigned successor records the decision honestly.
      writeAttempted = true;
      recordSkillCard(successor);
      return confirmWrite(status, id, successor, false, base,
        `appended unsigned revision ${successor.revision} - the live revision carried no verifying attestation, so retrieval never served this card`);
    }

    writeAttempted = true;
    recordSkillCard(signed);
    return confirmWrite(status, id, signed, true, base,
      `appended attested revision ${signed.revision} with status '${status}'`);
  } catch {
    return report(status, typeof skillId === 'string' ? skillId.trim() : '',
      writeAttempted ? 'write-unverified' : 'refused', {},
      writeAttempted
        ? 'the transition threw after the append was attempted - the write may or may not have landed'
        : 'the transition threw before any write was attempted');
  }
}

/**
 * recordSkillCard is best-effort and void: confirm the successor actually
 * persisted by re-reading the corpus before claiming 'applied'. A
 * read-back that cannot confirm reports 'write-unverified' - the append
 * may or may not have landed, and unknown stays unknown.
 */
function confirmWrite(
  status: SkillLifecycleStatus,
  skillId: string,
  successor: SkillCard,
  attested: boolean,
  base: { fromRevision: number; fromStatus: SkillCard['status'] },
  detail: string,
): SkillLifecycleReport {
  const after = readSkillCardCorpus();
  const landed = after.sourceState !== 'degraded'
    && newestCardRevisions(after.cards).get(skillId)?.revision === successor.revision;
  if (!landed) {
    return report(status, skillId, 'write-unverified',
      { ...base, toRevision: successor.revision, attested },
      `${detail}; the read-back could not confirm the successor revision - the write may or may not have landed`);
  }
  return report(status, skillId, 'applied',
    { ...base, toRevision: successor.revision, attested }, detail);
}

/** One-line-per-field text rendering of a transition report for the CLI. */
export function formatSkillLifecycleReport(report: SkillLifecycleReport): string {
  const lines = [
    `skill ${report.skillId}: ${report.state} (${report.status})`,
  ];
  if (report.fromRevision !== undefined) {
    lines.push(`  live revision ${report.fromRevision} (status ${report.fromStatus ?? 'unknown'})`);
  }
  if (report.toRevision !== undefined) {
    lines.push(`  successor revision ${report.toRevision}${report.attested === true ? ' (attested)' : report.attested === false ? ' (unsigned)' : ''}`);
  }
  if (report.detail) lines.push(`  ${report.detail}`);
  return lines.join('\n');
}
