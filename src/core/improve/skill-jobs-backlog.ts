/**
 * Learned-skill source-job merge evidence → self-improvement backlog items.
 *
 * The learned-skills pipeline is deliberately dormant: the post-merge
 * credit release hold keeps every attested card unselectable, so
 * observeShadowSkills records no skill-use events and the trajectory
 * outcome projection skillOutcomeBacklogItems folds stays empty. The one
 * outcome evidence the corpus does carry today is the jobs-ledger fold
 * behind `phm skills list --jobs` (src/core/fleet/skill-jobs-evidence.ts):
 * every card that recorded `sourceJobIds` — today only the shadow
 * skill-nudge drafts src/core/fleet/skill-nudge.ts appends — gets a tally
 * of what became of the jobs it was distilled from: held merges, recorded
 * reverts, recorded master breakages, failed/empty/cancelled finishes,
 * still-pending jobs and ids the retained tail never saw.
 *
 * Until now that tally only ever reached `phm skills list --jobs`, a
 * report someone had to run and read. A draft whose merge evidence has
 * collapsed — every recorded merge verdict among the jobs it cites came
 * back reverted or broke the default branch and none still holds — is
 * exactly the adverse verdict
 * the trajectory feed would queue for a verified card. No trajectory
 * selection ever happens for a candidate draft, though, so the collapse
 * stayed invisible to `phm improve discover`.
 * skillJobsBacklogItems carries the same gated
 * read into discoverBacklog, so `phm improve discover` and the
 * scheduler's autoDiscover queue it exactly like the sibling
 * skill-outcome and skill-evidence sources beside it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The corpus read is the same complete bounded read
 *    readSkillCardCorpus performs; the jobs evidence is the same
 *    bounded readSkillJobsEvidence fold `phm skills list --jobs` uses —
 *    the jobs.jsonl tail plus the termination journals' synthesized
 *    outcome rows, the standing revert-key join and the red-master
 *    breakage join, all under the runs dir. Nothing is written and no
 *    network is touched.
 *  - Healthy-only evidence bar. The corpus must read 'healthy' —
 *    'missing' is a clean empty source and 'degraded' withholds the
 *    whole source, the same bar skillOutcomeBacklogItems enforces. The
 *    jobs evidence must report state 'read'; missing, unreadable or
 *    not-file yields no tallies and no items — unknown stays unknown.
 *  - Live revisions only. The tally joins the card's NEWEST revision —
 *    the same recency rule `phm skills list` applies — and only while
 *    that revision's status is still live (candidate or verified).
 *    Deprecated and revoked cards were already handled; a superseded
 *    revision's evidence belongs to the revision that replaced it.
 *  - Merge evidence, not attempt evidence. The cited jobs' failed,
 *    empty and cancelled finishes are the drafting evidence itself —
 *    the pattern the card was distilled FROM — so they never count
 *    toward the bar. The emit condition is exactly `held === 0 &&
 *    (reverted + brokeMaster) >= 1`: every recorded merge verdict among
 *    the cited jobs came back reverted or was recorded as a red-master
 *    culprit and none still holds, so the draft's "this recovery works"
 *    proof has no surviving clean merge. Pending and unseen jobs are
 *    quoted in the prompt as coverage, never counted as adverse — a
 *    merge still inside its observation window has no verdict yet.
 *  - Fleet machinery only. Skill cards and the jobs ledger describe
 *    this install's learned memory, so items emit only for the fleet's
 *    own repository ('phantom' last-segment match, the same rule the
 *    sibling skill feeds apply); self-improvement pointed at another
 *    repository inherits nothing.
 *  - Association, not causation. The cited jobs are the evidence the
 *    draft was distilled from — they never ran under the card — so the
 *    prompt frames the collapse as the pattern's recorded merge
 *    evidence, not proof the card caused or would cause harm.
 *  - Dedup is downstream. The item id embeds a stable hash of the
 *    group identity (skillId + revision — never the counts or
 *    timestamps), so a refresh re-derives the same id and
 *    appendUserBacklogItems adds only what is new; shifted tallies do
 *    not spawn twin items, and a card whose evidence recovers (a held
 *    merge reappears in the retained fold) simply stops re-adding.
 *  - Every emitted prompt keeps the evidence framing: counts are
 *    quoted only as recorded, the card name and skill id are scrubbed
 *    and flattened to one line, and the brief names the projection,
 *    the ledgers and the report commands with the usual no-change
 *    escape — including the owner-only case of withdrawing the card.
 */
import { createHash } from 'node:crypto';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import {
  foldSkillCardJobs,
  readSkillJobsEvidence,
  type SkillJobsEvidenceRead,
  type SkillJobsTally,
} from '../fleet/skill-jobs-evidence.js';
import {
  readSkillCardCorpus,
  type SkillCardCorpusReadResult,
} from '../fleet/skill-records.js';
import type { SkillCard } from '../types.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; per-card rows are bounded upstream but unbounded in practice. */
export const SKILL_JOBS_MAX_ITEMS = 8;
const SKILL_JOBS_ITEM_HARD_MAX = 25;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Card statuses that still describe a live revision; deprecated/revoked cards were already handled. */
const LIVE_STATUSES = new Set<SkillCard['status']>(['candidate', 'verified']);
/** Ledger-recorded names are unbounded text; flatten, scrub and cap before use. */
const MAX_FIELD_CHARS = 96;

export interface SkillJobsItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir override forwarded to the jobs-evidence read (default: the reader's own resolution). */
  runsDir?: string;
  /** Most items one call emits (default SKILL_JOBS_MAX_ITEMS, hard-capped). */
  limit?: number;
  /**
   * Injected card-corpus read (tests); skips the corpus read when set.
   * Same contract as readSkillCardCorpus.
   */
  corpus?: SkillCardCorpusReadResult;
  /**
   * Injected jobs-evidence read (tests); skips the ledger fold when set.
   * Same contract as readSkillJobsEvidence — a state other than 'read'
   * carries no tallies.
   */
  jobsEvidence?: SkillJobsEvidenceRead;
}

/** Ledger-recorded names are unbounded text; flatten, scrub and cap before use. */
function fieldText(value: string, max: number = MAX_FIELD_CHARS): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

/** Newest revision per skillId, mirroring the recency rule skill-list applies. */
function latestCards(cards: readonly SkillCard[]) {
  const latest = new Map<string, SkillCard>();
  for (const card of cards) {
    const old = latest.get(card.skillId);
    if (!old || (card.revision !== old.revision ? card.revision > old.revision : card.ts > old.ts)) {
      latest.set(card.skillId, card);
    }
  }
  return latest;
}

const NO_CHANGE = 'If the card is already superseded or withdrawn, the retained jobs tail has since shown a held merge for it, the window has rolled the cited jobs out of coverage, or the right fix is withdrawing or rewriting the card itself (a host-signed ledger act only the owner can take) — report no-change and name the evidence.';

function tallyText(tally: SkillJobsTally): string {
  return `cited ${tally.cited}, resolved ${tally.resolved} (held ${tally.held}, reverted ${tally.reverted}, broke-master ${tally.brokeMaster}, failed ${tally.failed}, empty ${tally.empty}, cancelled ${tally.cancelled}), pending ${tally.pending}, unseen ${tally.unseen}`;
}

/** Recorded adverse merge marks quoted verbatim in titles and prompts; both counts are zero only off the emit path. */
function collapseText(tally: SkillJobsTally): string {
  return [
    ...(tally.reverted > 0 ? [`${tally.reverted} recorded merge revert${tally.reverted === 1 ? '' : 's'}`] : []),
    ...(tally.brokeMaster > 0 ? [`${tally.brokeMaster} recorded master breakage${tally.brokeMaster === 1 ? '' : 's'}`] : []),
  ].join(', ');
}

function skillJobsPrompt(card: SkillCard, tally: SkillJobsTally, revision: number, truncated: boolean): string {
  const name = fieldText(card.name) || fieldText(card.skillId, 160);
  const skillId = fieldText(card.skillId, 160);
  const trigger = typeof card.trigger === 'string' && card.trigger.trim() !== ''
    ? ` Trigger recorded on the card: '${fieldText(card.trigger)}'.`
    : '';
  return [
    `Phantom's jobs-ledger evidence fold recorded that every merge verdict the learned skill '${name}' (${skillId} revision ${revision}, status ${card.status}, source ${card.source}) cites has come back reverted or broken the default branch (${collapseText(tally)}) — none of its cited merges still holds a clean ship, the self-improvement work this backlog exists for.`,
    '',
    `The card's newest revision recorded ${tallyText(tally)} source job(s)${truncated ? ' — the jobs.jsonl tail was truncated, so the fold covers only the retained newest bytes and unseen/pending counts are a recorded floor, not a total' : ''}.${trigger}`,
    '',
    'The evidence is the per-card jobs tally `phm skills list --jobs` joins: readSkillJobsEvidence (src/core/fleet/skill-jobs-evidence.ts) folds the same bounded jobs.jsonl tail the daemon\'s skill-nudge off-tick job reads — plus the termination journals\' synthesized outcome rows, the standing revert-key join and the red-master breakage join — through skillNudgeJobsFromLedger, and foldSkillCardJobs partitions each recorded sourceJobIds set into held merges, recorded reverts, recorded master breakages, failed/empty/cancelled finishes, pending and unseen ids. The cited jobs are the evidence the draft was distilled from (src/core/fleet/skill-nudge.ts): the failed jobs whose recurring class met the drafting bar plus the qualifying merge — they never ran under the card, so this is the pattern\'s recorded merge evidence collapsing, not proof the card steered anything. A held count of zero with at least one recorded revert or master breakage means the "this recovery works" proof the draft rests on has no surviving clean merge.',
    '',
    'Find out why the cited merges did not hold: check whether the failure class or lane the draft teaches (its trigger, summary and steps under ~/.ashlr/skills/cards) keeps producing work that reverts or breaks master — the same jobs-ledger fold, the red-master incident journal (metrics/red-master.jsonl) and the sibling outcome reports (`phm router outcomes`, `phm fleet router-weights`) carry the detail — and whether the nudge drafting rules in src/core/fleet/skill-nudge.ts should weight reverted or master-breaking qualifying merges differently when they recur. Promotion or withdrawal of the card itself is owner-only (host-signed ledger); if the right fix is a superseding revision or a ledger act, report no-change and name the evidence. Run the affected suite. ' + NO_CHANGE,
  ].join('\n');
}

function skillJobsItem(card: SkillCard, tally: SkillJobsTally, repo: string, truncated: boolean): CloudBacklogItem {
  const name = fieldText(card.name) || fieldText(card.skillId, 160);
  const displayName = name.length > 120 ? `${name.slice(0, 119)}…` : name;
  const title = `Learned skill '${displayName}' rev ${card.revision} cites no held merges — ${collapseText(tally)}`;
  const id = `skill-jobs-${createHash('sha256').update(`skill-jobs:${card.skillId}:${card.revision}`).digest('hex').slice(0, 16)}`;
  return {
    id,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt: skillJobsPrompt(card, tally, card.revision, truncated),
    area: 'skill-jobs',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

interface LiveRow {
  card: SkillCard;
  tally: SkillJobsTally;
}

/**
 * Backlog items for live learned-skill revisions whose recorded source-job
 * merge evidence has fully collapsed: held === 0 with at least one recorded
 * revert or red-master breakage among the cited jobs. Total: another
 * repository, an injected or real read failure, a non-healthy corpus, a
 * non-read jobs fold or no qualifying card yields no items rather than
 * throwing into discovery.
 */
export async function skillJobsBacklogItems(opts: SkillJobsItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    const repoKey = repo.toLowerCase();
    if (repoKey !== 'ashlrai/phantom' && repoKey !== 'phantom') return [];
    const corpus = opts.corpus ?? readSkillCardCorpus();
    // Healthy-only evidence bar: 'missing' is a clean empty corpus (no live
    // card can exist), 'degraded' means the revision/status fold cannot be
    // trusted — both yield no items rather than guessing which cards live.
    if (corpus.sourceState !== 'healthy') return [];
    const jobsEvidence = opts.jobsEvidence ?? await readSkillJobsEvidence({
      ...(opts.runsDir !== undefined ? { runsDir: opts.runsDir } : {}),
    });
    // Tallies exist only on a 'read' fold; every other state is absent
    // coverage, never a zeroed tally.
    if (jobsEvidence.state !== 'read') return [];
    const latest = latestCards(corpus.cards);

    const candidates: LiveRow[] = [];
    for (const card of latest.values()) {
      if (!LIVE_STATUSES.has(card.status)) continue;
      const tally = foldSkillCardJobs(card.sourceJobIds, jobsEvidence.jobsById);
      if (tally === undefined) continue;
      // The emit condition is exactly the collapsed merge evidence: no held
      // merge among the cited jobs and at least one recorded revert or
      // master breakage — a merge the red-master journal names as the
      // default-branch culprit is held-merge evidence that did not hold.
      // Failed, empty and cancelled finishes are the drafting evidence
      // itself and never count toward the bar; pending and unseen stay
      // quoted coverage.
      if (tally.held !== 0 || tally.reverted + tally.brokeMaster < 1) continue;
      candidates.push({ card, tally });
    }
    // Strongest recorded collapse first; identity fields last so the order is total.
    candidates.sort((a, b) =>
      (b.tally.reverted + b.tally.brokeMaster) - (a.tally.reverted + a.tally.brokeMaster)
      || b.tally.resolved - a.tally.resolved
      || a.card.skillId.localeCompare(b.card.skillId)
      || a.card.revision - b.card.revision);
    const limit = Math.max(1, Math.min(opts.limit ?? SKILL_JOBS_MAX_ITEMS, SKILL_JOBS_ITEM_HARD_MAX));
    return candidates.slice(0, limit).map(({ card, tally }) =>
      skillJobsItem(card, tally, repo, jobsEvidence.truncated));
  } catch {
    return [];
  }
}
