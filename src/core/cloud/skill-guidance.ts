/**
 * cloud/skill-guidance.ts — verified learned-skill guidance for cloud task
 * prompts: the consumption half of the learned-skill loop on the cloud lane.
 *
 * The fleet dispatch path already puts verified skill cards in front of the
 * agent: daemon/loop.ts loads the eligible corpus once per tick
 * (readSkillCards, gated on foundry.skillLibrary) and
 * producerGoalWithGuidance renders the selection through
 * withVerifiedSkillGuidance (src/core/fleet/skill-inject.ts). Cloud sessions
 * — operator, leader and self-improvement launches alike — never got the
 * same treatment: buildCloudPrompt composed task text, constitution rules,
 * the playbook, approved lessons, companion guidance and the delivery
 * contract, but no verified-skill block, so the self-improvement lane's own
 * cloud work could not be steered by the workflows the factory verified on
 * merged PRs.
 *
 * cloudSkillGuidanceBlock closes that gap for every cloud origin. It mirrors
 * the fleet path exactly:
 *
 *   - Gate: foundry.skillLibrary !== false (default ON), the same hold
 *     learnFromApplied and the daemon's per-tick load honor — an explicit
 *     false is a deliberate ops hold and yields an empty block.
 *   - Corpus: readSkillCards({complete:true}), the same bounded verified
 *     read the fleet load and `phm skills list` share.
 *   - Selection + render: prepareSkillGuidance over a query built from the
 *     task's title and prompt — the same selectVerifiedSkills eligibility
 *     fold (verified status, verified-proposal source, attestation,
 *     credit-released, untainted) and the same SKILL_GUIDANCE_CAP_BYTES
 *     renderer, so a card that could not steer a fleet item cannot steer a
 *     cloud session either.
 *   - Record: recordSkillInjections writes one active/injected
 *     skill-use event per selected skill under a `cloud-task:<id>`
 *     trajectory identity — the same consumption evidence the fleet path
 *     records, keyed so a cloud task's own merge/revert outcome can be
 *     joined back to what steered it.
 *
 * Honesty rules, same as the fleet path:
 *   - Never throws and never blocks a launch: every read and the render are
 *     guarded; any failure returns '' so buildCloudPrompt emits a
 *     byte-identical prompt to a fleet with no eligible cards.
 *   - No selection ⇒ '': an empty eligible set (today's deliberate
 *     post-merge-credit hold, or simply no matching card) contributes no
 *     block and records no events.
 *   - The block is metadata-only (bounded name + summary, already scrubbed
 *     at card write); no diff, prompt, output or reasoning text.
 */
import { loadConfigReadOnly } from '../config.js';
import { readSkillCards } from '../fleet/skill-records.js';
import {
  prepareSkillGuidance,
  recordSkillInjections,
  skillGuidanceQuery,
} from '../fleet/skill-inject.js';
import type { AshlrConfig, SkillCard } from '../types.js';
import type { CloudTaskV1 } from './types.js';

/** The slice of a cloud task the guidance query and event identity read. */
export type CloudSkillGuidanceTask = Pick<CloudTaskV1, 'id' | 'title' | 'prompt'>;

export interface CloudSkillGuidanceDeps {
  /** Config reader for the foundry.skillLibrary gate; default loadConfigReadOnly. */
  config?: () => AshlrConfig;
  /** Eligible-card corpus reader; default readSkillCards({complete:true}). */
  cards?: () => readonly SkillCard[];
  /** Clock for the recorded selectedAt; default the wall clock. */
  now?: () => string;
}

/**
 * The rendered verified-skill guidance block for a cloud task, or '' when the
 * gate is held, the corpus is empty/unreadable, no card is eligible, or
 * anything threw. When a block is produced, one active/injected skill-use
 * event per selected skill is recorded under the task's cloud-task trajectory
 * identity — best-effort, never fatal to the launch.
 */
export function cloudSkillGuidanceBlock(
  task: CloudSkillGuidanceTask,
  deps: CloudSkillGuidanceDeps = {},
): string {
  try {
    const foundry = (deps.config ?? loadConfigReadOnly)().foundry as
      | Record<string, unknown>
      | undefined;
    if (foundry?.['skillLibrary'] === false) return '';
    const cards = (deps.cards ?? (() => readSkillCards({ complete: true })))();
    const prepared = prepareSkillGuidance(
      cards,
      skillGuidanceQuery({ title: task.title, detail: task.prompt }),
    );
    if (!prepared.block) return '';
    recordSkillInjections(
      prepared.selection.selected,
      { trajectoryId: `cloud-task:${task.id}` },
      (deps.now ?? (() => new Date().toISOString()))(),
    );
    return prepared.block;
  } catch {
    return '';
  }
}
