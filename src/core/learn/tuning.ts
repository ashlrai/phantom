/**
 * tuning.ts — M26 PROPOSAL-ONLY routing/policy/prompt tuning suggestions.
 *
 * Derives tuning suggestions from a deterministic ReflectionReport and — only
 * when explicitly asked — routes them to the M23 Approval Inbox as PENDING
 * proposals. It NEVER auto-applies anything.
 *
 * HARD SAFETY INVARIANTS (M26) — paramount:
 *  - PROPOSAL-ONLY. The ONLY sink is the inbox via createProposal (status
 *    pending). There is NO code path here that writes the global config path,
 *    saves config, or mutates routing policy or prompts. Suggestions reason
 *    ABOUT routing but never change it. Each proposal is kind 'note' (a no-op
 *    record that, even when applied, mutates nothing).
 *  - DETERMINISTIC. deriveTuning() is pure over the report — no LLM, no network.
 *  - NO OUTWARD ACTION. Proposals sit pending; nothing is shipped or deployed.
 *  - BOUNDED. Caps the number of suggestions emitted.
 *  - NEVER THROWS. Degrades to [] / a no-op emit.
 *
 * METADATA ONLY — proposals carry titles + rationale grounded in metrics; never
 * secret values, never raw payloads.
 *
 * V3.10 (U9): `harnessHypothesesFromTuning` turns the recurring-failure
 * suggestions into typed HarnessHypothesis records — DATA, returned to the
 * caller, still applying nothing. The only road from a hypothesis to a
 * harness in force is learn/experiments.ts (a paired, held-out experiment)
 * and then the adoption gate + canary in learn/harness-registry.ts. That is
 * the difference from a tuning note: a note asks a human to judge a
 * heuristic; a hypothesis is judged by a measurement.
 */

import type {
  Proposal,
  ReflectionReport,
  TuningProposal,
} from '../types.js';
import { createProposal } from '../inbox/store.js';
import type { HarnessHypothesis, HarnessRole } from './harness-types.js';
import { createHash } from 'node:crypto';
import { scrubSecrets } from '../util/scrub.js';

// ---------------------------------------------------------------------------
// Bounds
// ---------------------------------------------------------------------------

/** Max tuning suggestions derived/emitted per reflection. */
const MAX_TUNING = 6;

/** Minimum analyzed swarms before any quantitative heuristic fires (avoids
 *  drawing conclusions from a 1-2 run sample). */
const MIN_SAMPLE = 3;

/** A localShare at/above this with zero cloud spend => the org is already
 *  local-first; suggest raising the local-first routing threshold. */
const HIGH_LOCAL_SHARE = 0.9;

/** A failure cluster this size (or larger) is "recurring" => playbook-worthy. */
const RECURRING_FAILURE_MIN = 2;

/** A category costing at least this multiple of the fleet average looks
 *  over-provisioned => flag as over-budget. */
const OVER_BUDGET_MULTIPLE = 1.75;

/** A goal category whose success rate sits under this floor — with enough
 *  swarms to mean something — is chronically failing. Matches the floor the
 *  reflection-report backlog applies to the same GoalCategoryStat.successRate
 *  field (improve/reflection-report-backlog.ts REFLECTION_CATEGORY_SUCCESS_FLOOR);
 *  kept local because learn/ must not import improve/. */
const CATEGORY_FAIL_FLOOR = 0.5;

/** A per-swarm cost rise of this percent or more vs the prior snapshot is a
 *  cost regression worth a review note (computeDelta.costPct is a percent). */
const COST_REGRESSION_PCT = 50;

/** A local-share drop of this many percentage points or more vs the prior
 *  snapshot is a routing regression worth a review note. Mirrors the
 *  effectiveness watch's -10pp bar (computeDelta.localSharePct is points). */
const LOCAL_SHARE_REGRESSION_PP = 10;

// ---------------------------------------------------------------------------
// Pure derivation (exported for testing) — NO I/O, NO LLM, NO MUTATION
// ---------------------------------------------------------------------------

/** Round a 0..1 confidence to 2 decimals, clamped into [0,1]. */
function clampConfidence(n: number): number {
  if (!Number.isFinite(n)) return 0;
  const c = Math.max(0, Math.min(1, n));
  return Math.round(c * 100) / 100;
}

/**
 * Derive PROPOSAL-ONLY tuning suggestions from a ReflectionReport. Pure over
 * the report; never throws; never mutates anything; makes ZERO I/O or network
 * calls. Returns at most MAX_TUNING suggestions, highest-confidence first.
 *
 * Heuristics (deterministic, grounded in report metrics):
 *  - High localShare + zero cloud spend     -> "raise local-first threshold".
 *  - A recurring failure cluster            -> "add a playbook for failure Y".
 *  - A category succeeding ~every time      -> "lower retry cap for category X".
 *  - A category far costlier than the fleet -> "flag over-budget category X".
 *  - A category under half success           -> "add a playbook for chronically-
 *    failing category X" (a playbook.category.* suggestion the hypothesis
 *    converter turns into a re-check prompt overlay, the same held-out path a
 *    recurring failure mode takes).
 *  - Effectiveness regressed vs prior        -> "review recent routing/policy".
 *  - Per-swarm cost jumped vs prior          -> "review recent cost controls".
 *  - Local share fell vs prior               -> "review local routing".
 *
 * NOTE: every suggestion only DESCRIBES a possible change. Nothing here applies
 * it — emitTuningProposals() routes them to the inbox as inert pending notes.
 */
export function deriveTuning(report: ReflectionReport): TuningProposal[] {
  const out: TuningProposal[] = [];
  try {
    const analyzed = report.swarmsAnalyzed | 0;

    // -- 1. Routing: already local-first => suggest raising the threshold. ----
    // Only when we have a real sample, the local share is dominant, and there
    // was no cloud spend to justify keeping headroom for escalation.
    if (
      analyzed >= MIN_SAMPLE &&
      report.localShare >= HIGH_LOCAL_SHARE &&
      report.totalCostUsd <= 0
    ) {
      const localPct = Math.round(report.localShare * 100);
      out.push({
        key: 'routing.local-first-threshold',
        area: 'routing',
        title: 'Raise the local-first routing threshold',
        rationale:
          `${localPct}% of token usage already ran on LOCAL providers across ` +
          `${analyzed} swarms with $0 cloud spend. Routing could bias even more ` +
          `work to local models before escalating to cloud. (Suggestion only — ` +
          `routing is not changed.)`,
        // More confident the larger the sample and the higher the local share.
        confidence: clampConfidence(
          0.4 + report.localShare * 0.4 + (Math.min(analyzed, 20) / 20) * 0.2,
        ),
      });
    }

    // -- 2. Playbook: recurring failure clusters => suggest a playbook. -------
    for (const fm of report.topFailures ?? []) {
      if (fm.count < RECURRING_FAILURE_MIN) continue;
      const phases = (fm.phases ?? []).filter(Boolean);
      const where = phases.length ? ` (most often in phase ${phases[0]})` : '';
      out.push({
        key: `playbook.failure.${fm.key}`,
        area: 'playbook',
        title: `Add a playbook for recurring failure: ${fm.label}`,
        rationale:
          `"${fm.label}" recurred ${fm.count} time(s)${where}. A distilled ` +
          `playbook capturing the fix would auto-inject into future agents and ` +
          `reduce repeat failures.`,
        // Confidence scales with how often the failure recurred (caps at 1.0).
        confidence: clampConfidence(0.45 + (Math.min(fm.count, 8) / 8) * 0.45),
      });
    }

    // -- 3/4/5. Per-category retry, budget and failing-category heuristics. ---
    const cats = report.goalCategories ?? [];
    const fleetAvgCost = report.avgCostUsd;
    for (const cat of cats) {
      // 3. A category that essentially always succeeds first-try => the retry
      //    cap for that kind of work is likely larger than needed.
      if (cat.swarms >= MIN_SAMPLE && cat.successRate >= 1) {
        out.push({
          key: `policy.retry-cap.${cat.category}`,
          area: 'policy',
          title: `Lower the retry cap for "${cat.category}" work`,
          rationale:
            `"${cat.category}" succeeded on ${cat.swarms}/${cat.swarms} swarms ` +
            `(100%). Retries for this category may rarely fire — a lower retry ` +
            `cap could cut wasted steps with little risk. (Suggestion only.)`,
          confidence: clampConfidence(
            0.35 + (Math.min(cat.swarms, 12) / 12) * 0.4,
          ),
        });
      }

      // 4. A category costing far more than the fleet average => flag it.
      if (
        cat.swarms >= MIN_SAMPLE &&
        fleetAvgCost > 0 &&
        cat.avgCostUsd >= fleetAvgCost * OVER_BUDGET_MULTIPLE
      ) {
        const x = cat.avgCostUsd / fleetAvgCost;
        out.push({
          key: `policy.budget.${cat.category}`,
          area: 'policy',
          title: `Flag over-budget goal category: "${cat.category}"`,
          rationale:
            `"${cat.category}" averaged $${cat.avgCostUsd.toFixed(4)} per swarm ` +
            `— ${x.toFixed(1)}x the fleet average of ` +
            `$${fleetAvgCost.toFixed(4)}. Worth a budget cap or a cheaper ` +
            `routing tier for this category. (Suggestion only.)`,
          confidence: clampConfidence(0.4 + (Math.min(x - 1, 3) / 3) * 0.4),
        });
      }

      // 5. A category under half success with enough swarms to mean something
      //    => chronically-failing work the heuristics above cannot see: the
      //    retry-cap wants ~100%, the budget flag wants cost, and the
      //    playbook.failure clusters key on error signatures, not goal
      //    buckets. Emitting it as a playbook.category.* suggestion lets
      //    harnessHypothesesFromTuning give it the same held-out prompt-overlay
      //    form a recurring failure mode takes — the only config-only,
      //    locally testable response a losing category has.
      if (cat.swarms >= MIN_SAMPLE && cat.successRate < CATEGORY_FAIL_FLOOR) {
        const pct = Math.round(cat.successRate * 100);
        out.push({
          key: `playbook.category.${cat.category}`,
          area: 'playbook',
          title: `Add a playbook for chronically-failing "${cat.category}" work`,
          rationale:
            `"${cat.category}" work succeeded on only ${pct}% of ${cat.swarms} ` +
            `swarm(s) this window — under half. A goal bucket failing this ` +
            `consistently usually means the work is mis-scoped, mis-routed or ` +
            `missing a verification step; a prompt hypothesis requiring a ` +
            `re-check before claiming success is the bounded, testable ` +
            `response. (Suggestion only.)`,
          confidence: clampConfidence(
            0.45 +
              (Math.min(cat.swarms, 12) / 12) * 0.3 +
              (CATEGORY_FAIL_FLOOR - cat.successRate) * 0.25,
          ),
        });
      }
    }

    // -- 6. Regression watch: effectiveness dropped week-over-week. ----------
    const eff = report.delta?.effectivenessPct;
    if (analyzed >= MIN_SAMPLE && typeof eff === 'number' && eff <= -10) {
      out.push({
        key: 'policy.effectiveness-regression',
        area: 'policy',
        title: 'Review recent routing/policy: effectiveness regressed',
        rationale:
          `Success rate fell ${Math.abs(Math.round(eff))} points vs the prior ` +
          `snapshot. Recent routing or policy changes may be worth reviewing. ` +
          `(Suggestion only — nothing is reverted.)`,
        confidence: clampConfidence(
          0.4 + (Math.min(Math.abs(eff), 50) / 50) * 0.4,
        ),
      });
    }

    // -- 7/8. Regression watch: cost and local share moved week-over-week. ---
    // computeDelta already reports all three movements in the report headline,
    // but effectiveness was the only one turned into a suggestion — a fleet
    // whose per-swarm spend jumped or whose local share collapsed produced a
    // headline yet no tuning signal. Both emit the same proposal-only
    // 'policy.*' note the effectiveness watch does: a prompt overlay cannot fix
    // a cost or routing regression, so they never become harness hypotheses.
    const cost = report.delta?.costPct;
    if (analyzed >= MIN_SAMPLE && typeof cost === 'number' && cost >= COST_REGRESSION_PCT) {
      out.push({
        key: 'policy.cost-regression',
        area: 'policy',
        title: 'Review recent cost controls: per-swarm cost regressed',
        rationale:
          `Average cost per swarm rose ${Math.round(cost)}% vs the prior ` +
          `snapshot. A sustained jump usually means a pricier lane or engine ` +
          `took share, a retry or verification loop started firing, or usage ` +
          `attribution widened. Worth reviewing before it compounds. ` +
          `(Suggestion only — nothing is reverted.)`,
        confidence: clampConfidence(
          0.4 + (Math.min(cost, 100) / 100) * 0.4,
        ),
      });
    }

    const localDelta = report.delta?.localSharePct;
    if (
      analyzed >= MIN_SAMPLE &&
      typeof localDelta === 'number' &&
      localDelta <= -LOCAL_SHARE_REGRESSION_PP
    ) {
      const drop = Math.abs(Math.round(localDelta));
      out.push({
        key: 'policy.local-share-regression',
        area: 'policy',
        title: 'Review local routing: local-model share regressed',
        rationale:
          `Local-provider token share fell ${drop} points vs the prior ` +
          `snapshot — more of the same work moved to metered cloud seats. If ` +
          `the drop is intentional (local seats saturated or unhealthy) this ` +
          `is the market working; if not, the local-first bias may have ` +
          `drifted. (Suggestion only — routing is not changed.)`,
        confidence: clampConfidence(
          0.4 + (Math.min(drop, 40) / 40) * 0.4,
        ),
      });
    }

    // Highest-confidence first, then stable by key. Bounded by MAX_TUNING.
    out.sort(
      (a, b) => b.confidence - a.confidence || a.key.localeCompare(b.key),
    );
    return out.slice(0, MAX_TUNING);
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Public: emit to the Approval Inbox (the SOLE sink)
// ---------------------------------------------------------------------------

/**
 * Convert derived TuningProposals into PENDING M23 inbox proposals via
 * createProposal(). Returns the created Proposal records.
 *
 * GUARDRAIL: this is the ONLY outward sink for tuning. Each proposal is created
 * with kind 'note' (a no-op record — applying it mutates NOTHING), origin
 * 'manual', repo null, status 'pending'. There is NO path here that touches the
 * global config, routing policy, or prompts. Never throws.
 */
export function emitTuningProposals(suggestions: TuningProposal[]): Proposal[] {
  const created: Proposal[] = [];
  try {
    // Bounded defensively even though deriveTuning already caps the input.
    for (const s of (suggestions ?? []).slice(0, MAX_TUNING)) {
      try {
        const pct = Math.round(clampConfidence(s.confidence) * 100);
        const proposal = createProposal({
          repo: null,
          origin: 'manual',
          // 'note' is a no-op record: approving/applying it mutates NOTHING.
          kind: 'note',
          title: `[tuning] ${s.title}`,
          summary:
            `${s.rationale}\n\n` +
            `area: ${s.area} · key: ${s.key} · confidence: ${pct}%\n` +
            `This is a tuning SUGGESTION only — approving it records the ` +
            `decision but changes no configuration, routing, policy, or prompt.`,
        });
        created.push(proposal);
      } catch {
        // Skip a single failed proposal; keep emitting the rest.
      }
    }
    return created;
  } catch {
    return created;
  }
}

// ---------------------------------------------------------------------------
// V3.10 (U9): recurring failures -> testable harness hypotheses (pure)
// ---------------------------------------------------------------------------

/** At most this many hypotheses per reflection (the Leader's own memo cap is 3 too). */
const MAX_TUNING_HYPOTHESES = 3;

/** Longest failure label quoted into a prompt overlay. */
const MAX_LABEL_CHARS = 120;

/** The prompt-overlay byte cap a harness enforces (HARNESS_CONFIG_BOUNDS.maxPromptBytes). */
const MAX_OVERLAY_BYTES = 4096;

/**
 * The lift a tuning hypothesis TARGETS on the held-out pass rate, in
 * percentage points. The reflection heuristics carry no effect-size estimate,
 * so this is the bar the experiment must clear to be worth adopting — not a
 * forecast — and the statement says so.
 */
const TUNING_HYPOTHESIS_TARGET_LIFT_PP = 10;

/**
 * Turn recurring-failure suggestions (area 'playbook', key
 * `playbook.failure.*`) and chronically-failing-category suggestions
 * (`playbook.category.*`) into prompt hypotheses for the producer role: a
 * fixed, reviewed instruction that names the failure or losing work
 * category and requires the agent to re-run the task's own check before
 * claiming success. Pure: no I/O, no model.
 *
 * `basePrompts` is the ACTIVE harness's prompt overlays. A patch replaces the
 * whole `prompts` field, so the other roles' overlays are carried over and the
 * producer overlay is extended, never silently dropped. A suggestion whose
 * overlay would exceed the harness cap is skipped rather than truncated
 * (a truncated instruction is not the one that would be tested).
 *
 * Other suggestion areas have no config-only, locally testable form yet
 * (routing moves through the Leader's bounded router.tune; retry caps and
 * budget flags are policy), so they produce nothing here.
 */
export function harnessHypothesesFromTuning(
  suggestions: readonly TuningProposal[],
  basePrompts: Readonly<Partial<Record<HarnessRole, string>>> = {},
  now: Date = new Date(),
): HarnessHypothesis[] {
  const out: HarnessHypothesis[] = [];
  try {
    for (const s of suggestions ?? []) {
      if (out.length >= MAX_TUNING_HYPOTHESES) break;
      if (s.area !== 'playbook') continue;
      const failure = s.key.startsWith('playbook.failure.');
      const category = s.key.startsWith('playbook.category.');
      if (!failure && !category) continue;
      // The discriminating label: a failure mode's display label lives in the
      // suggestion title (its key is a normalized signature); a goal
      // category's label IS its key suffix. Both are scrubbed and bounded
      // before they can reach a prompt overlay.
      const label = scrubSecrets(
        failure
          ? String(s.title).replace(/^Add a playbook for recurring failure:\s*/i, '')
          : s.key.slice('playbook.category.'.length),
      )
        // eslint-disable-next-line no-control-regex -- stripping control characters is the point
        .replace(/[\u0000-\u001f\u007f"`]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, MAX_LABEL_CHARS);
      if (label.length === 0) continue;
      const instruction = failure
        ? `A failure that keeps recurring in this fleet: "${label}". Before you report the task as done, `
          + 'run the check the task or project provides (its tests or the command it names) and confirm that '
          + 'failure did not happen. If you cannot confirm it, say so plainly instead of claiming success.'
        : `Work in the "${label}" category keeps failing in this fleet. Before you report such a task as done, `
          + 'run the check the task or project provides (its tests or the command it names) and confirm the '
          + 'work actually succeeded. If you cannot confirm it, say so plainly instead of claiming success.';
      const existing = basePrompts.producer ?? '';
      const producer = existing.length > 0 ? `${existing}\n\n${instruction}` : instruction;
      if (Buffer.byteLength(producer, 'utf8') > MAX_OVERLAY_BYTES) continue;
      const id = `tuning-${createHash('sha256').update(`${s.key}\0${label}`, 'utf8').digest('hex').slice(0, 16)}`;
      out.push({
        v: 1,
        id,
        source: { kind: 'insight', ref: s.key.slice(0, 128) },
        target: 'prompt',
        patch: { prompts: { ...basePrompts, producer } },
        statement:
          (failure
            ? `Naming the recurring failure "${label}" in the producer prompt and requiring a re-check before `
            : `Naming the chronically-failing "${label}" work category in the producer prompt and requiring a re-check before `)
          + `claiming success raises the held-out pass rate (target: +${TUNING_HYPOTHESIS_TARGET_LIFT_PP} pp; `
          + 'the reflection heuristic gives no effect-size estimate).',
        metric: 'local-eval.heldout.pass-rate',
        predictedDelta: TUNING_HYPOTHESIS_TARGET_LIFT_PP,
        createdAt: now.toISOString(),
      });
    }
    return out;
  } catch {
    return out;
  }
}
