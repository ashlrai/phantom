import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { automationTemplate, parseRrule } from '../src/core/automations/index.js';
import { cmdLearnPropose } from '../src/cli/learn-propose.js';
import type { HarnessConfigV1 } from '../src/core/learn/harness-types.js';
import {
  clusterFailures, crossReviewDecisionTheme, foldOutcomes, failureTheme, hypothesisFor, laneEngine, MAX_HYPOTHESES, proposeHarnessChanges, validateProposals,
  type MergeQueueStageTheme,
  type ReviewDecisionTheme,
} from '../src/core/learn/propose.js';
import { dispatchEventOutcomeRows, terminationOutcomeRows } from '../src/core/fleet/jobs-ledger-dialect.js';

// Tier-1 registry modules are not imported here (that would make this suite an owner-lane test); the state file is read directly.
const BASELINE_HARNESS_CONFIG: HarnessConfigV1 = {
  v: 1, prompts: {}, effort: {}, sampling: {},
  routing: { lambdaCost: 1, lambdaPressure: 1, lambdaLatency: 0.25, bonThreshold: 'high' }, skills: [],
};
const harnessDir = (): string => join(homedir(), '.ashlr', 'learn', 'harness');
const loadHarnessState = (): { experiments: { id: string; status: string }[]; activeId: string | null } =>
  JSON.parse(readFileSync(join(harnessDir(), 'state.json'), 'utf8'));

const NOW = new Date('2026-11-27T12:00:00Z');
const DAY = 86_400_000;
const at = (daysAgo: number): string => new Date(NOW.getTime() - daysAgo * DAY).toISOString();

function rows(spec: { n: number; lane: string; tier: string; state: string; reason?: string; daysAgo?: number; prefix: string }): string[] {
  return Array.from({ length: spec.n }, (_, i) => JSON.stringify({
    job: `${spec.prefix}-${i}`, lane: spec.lane, tier: spec.tier, outcome: spec.state, reason: spec.reason, ts: at(spec.daysAgo ?? 1),
  }));
}

/** Merge/revert pairs: only a merge no revert evidence postdates stays merged. */
const REVERT_LEDGER = [
  // A revert verdict row after the merge: the merge did not hold.
  JSON.stringify({ job: 'rv', lane: 'claude', outcome: 'MERGED', ts: at(3) }),
  JSON.stringify({ job: 'rv', lane: 'claude', event: 'reverted', reason: 'post-merge ci red', ts: at(1) }),
  // A reverted_at stamp on the merge row itself, after the merge stamp.
  JSON.stringify({ job: 'rs', lane: 'codex', outcome: 'MERGED', ts: at(2), reverted_at: at(1) }),
  // A reverted:true marker on a later non-terminal row.
  JSON.stringify({ job: 'rt', lane: 'grok', outcome: 'MERGED', ts: at(4) }),
  JSON.stringify({ job: 'rt', lane: 'grok', phase: 'publish', ts: at(2), reverted: true }),
  // Reverts stamped BEFORE the merge are re-lands: the merge still holds.
  JSON.stringify({ job: 'rl', lane: 'devin', outcome: 'REVERTED', reason: 'bad merge', ts: at(5) }),
  JSON.stringify({ job: 'rl', lane: 'devin', outcome: 'MERGED', ts: at(2) }),
  JSON.stringify({ job: 'rs2', lane: 'local', outcome: 'MERGED', ts: at(3), reverted_at: at(6) }),
  // An explicit reverted:false is not evidence.
  JSON.stringify({ job: 'ok', lane: 'local', outcome: 'MERGED', ts: at(1), reverted: false }),
  // A bare revert marker with no verdict row invents no job fact.
  JSON.stringify({ job: 'ghost', lane: 'claude', phase: 'publish', ts: at(1), reverted: true }),
].join('\n');

/**
 * The runs-root dispatch-events.log's plain-text rows (dispatchd ev()'s
 * `%F %T KIND payload` local stamps). Only the watchdog's kill verdict is a
 * terminal job failure; every other shape must stay out of the fold.
 */
const EVENT_LOG = [
  // Kill verdicts — the fleet's terminal record for runtime-limit kills.
  // Local stamps sit days back so every host zone keeps them inside the window.
  '2026-11-25 09:00:00 REAP TIMEOUT RQ-T1 lane=codex age=3700s limit=3600s',
  '2026-11-25 08:00:00 REAP TIMEOUT RQ-T2 lane=claude age=7200s limit=3600s',
  '2026-11-24 20:00:00 REAP TIMEOUT RQ-T3 lane=? age=4000s limit=3600s',
  '2026-11-26T07:30:00Z REAP TIMEOUT RQ-T4 lane=grok age=5000s limit=3600s',
  // The kill's escalation sub-steps are the same decision, not new jobs.
  '2026-11-27 09:00:05 REAP TIMEOUT RQ-T1 SIGTERM retry',
  '2026-11-27 09:00:35 REAP TIMEOUT RQ-T1 SIGKILL',
  '2026-11-27 09:01:05 REAP TIMEOUT RQ-T1 escalation-complete group-gone',
  '2026-11-27 09:00:10 REAP TIMEOUT RQ-T1 identity-unknown retry',
  '2026-11-27 09:00:12 REAP TIMEOUT RQ-T5 skip identity-mismatch',
  // Admission, skip and launch-infrastructure verdicts carry no agent failure.
  '2026-11-27 07:00:00 DONE-NOOP RQ-N1 [already-merged]',
  '2026-11-27 07:00:00 SKIPPED_EMPTY RQ-N2',
  '2026-11-27 07:00:00 SKIP_DONE RQ-N3',
  '2026-11-27 07:00:00 SKIP_RETIRED RQ-N4',
  '2026-11-27 07:00:00 SKIP_BATCHED RQ-N5',
  '2026-11-27 07:00:00 LAUNCH_GAVE_UP RQ-N6 reason=provider_unavailable class=permanent attempts=3',
  '2026-11-27 07:00:00 LAUNCH RQ-N7 lane=codex',
  '2026-11-27 07:00:00 REAP RQ-N8 (codex)',
  '2026-11-27 07:00:00 LANE_HOLD codex reason=pressure',
  // Contract violations and near-miss kinds never fold.
  '2026-11-27 07:00:00 REAP TIMEOUT RQ-B1 lane=bad!lane age=1s limit=1s',
  '2026-11-27 07:00:00 REAP TIMEOUT RQ-B2 lane=codex age=soon limit=1s',
  '2026-11-27 07:00:00 REAP_TIMEOUT RQ-B3 lane=codex age=1s limit=1s',
  '2026-11-27 07:00:00 REAP TIMEOUT',
  'garbage line',
  '',
].join('\n');

/**
 * The stray-stop reaper's audit ledgers under queue/: job-stops.jsonl's
 * stopJob rows and stuck-jobs.jsonl's ghost-close rows. Only the reaper's
 * own interventions are fleet failure evidence — operator stops are
 * deliberate acts and refused/not-running calls stopped nothing.
 */
const REAPER_STOPS = [
  // Reaper kills — a hung job's only terminal record; jobs.jsonl never sees it.
  JSON.stringify({ at: at(1), id: 'RQ-K1', pids: [11, 12], outcome: 'stopped', by: 'stuck-jobs' }),
  JSON.stringify({ at: at(3), id: 'RQ-K2', pids: [21], outcome: 'stopped', by: 'stuck-jobs' }),
  // A second, older kill row for the same job: the newest stamp stands.
  JSON.stringify({ at: at(4), id: 'RQ-K1', pids: [11], outcome: 'stopped', by: 'stuck-jobs' }),
  // Unattributed kills still count — engine null, tier 'unknown'.
  JSON.stringify({ at: at(1), id: 'RQ-K3', pids: [41], outcome: 'stopped', by: 'stuck-jobs' }),
  JSON.stringify({ at: at(1), id: 'RQ-K4', pids: [42], outcome: 'stopped', by: 'stuck-jobs' }),
  // Deliberate stops and no-op outcomes are not reaper evidence.
  JSON.stringify({ at: at(1), id: 'RQ-O1', pids: [31], outcome: 'stopped', by: 'verse-operator' }),
  JSON.stringify({ at: at(1), id: 'RQ-O2', pids: [32], outcome: 'stopped', by: 'mobile' }),
  JSON.stringify({ at: at(1), id: 'RQ-O3', pids: [], outcome: 'not-running', by: 'stuck-jobs' }),
  JSON.stringify({ at: at(1), id: 'RQ-O4', pids: [], outcome: 'refused', by: 'stuck-jobs' }),
  // Contract violations never fold: bad ids, missing stamps, torn lines.
  JSON.stringify({ at: at(1), id: 'bad id!', outcome: 'stopped', by: 'stuck-jobs' }),
  JSON.stringify({ id: 'RQ-B1', outcome: 'stopped', by: 'stuck-jobs' }),
  'not json',
].join('\n');

const REAPER_GHOSTS = [
  JSON.stringify({ at: at(2), job: 'RQ-G1', action: 'ghost-closed' }),
  JSON.stringify({ at: at(2), job: 'RQ-G2', action: 'ghost-closed' }),
  // The ghost close that bookkeeping-follows a kill never masks its timeout verdict.
  JSON.stringify({ at: at(0.5), job: 'RQ-K2', action: 'ghost-closed' }),
  // Other actions and contract-violating rows stay out.
  JSON.stringify({ at: at(1), job: 'RQ-X1', action: 'reaped' }),
  JSON.stringify({ at: at(1), job: 'bad id!', action: 'ghost-closed' }),
  JSON.stringify({ job: 'RQ-B2', action: 'ghost-closed' }),
  'not json',
].join('\n');

/**
 * The merge pipeline's red-master journal rows (merge-bisect-backlog's
 * redMasterRow contract): detected_et is the writer's ET stamp, culprit_pr
 * the merged PR the bisect blamed, and the fix fields null together while
 * the incident is unresolved or set together once fixed forward. Both
 * resolved and unresolved incidents name their culprit — the breakage
 * happened either way.
 */
const RED_MASTER_JOURNAL = [
  JSON.stringify({ detected_et: '2026-11-26 09:00:00 EST', culprit_sha: 'abc1234', culprit_pr: 42, fix_pr: null, fixed_et: null, minutes_to_fix: null }),
  JSON.stringify({ detected_et: '2026-11-25 14:00:00 EDT', culprit_sha: 'def5678', culprit_pr: 43, fix_pr: 99, fixed_et: '2026-11-25 16:30:00 EDT', minutes_to_fix: 150 }),
  // Off-contract rows contribute no key: a null culprit and a torn line.
  JSON.stringify({ detected_et: '2026-11-24 09:00:00 EST', culprit_sha: null, culprit_pr: null, fix_pr: null, fixed_et: null, minutes_to_fix: null }),
  'not json',
].join('\n');

/**
 * Merge rows whose pull URLs the standing breakage set resolves — the
 * red-master journal's recorded culprits under both reviewed repo labels.
 * Claims, contests and unresolvable verdicts follow the same
 * unambiguous-claim rule the sibling outcome folds apply.
 */
const BREAKAGE_KEYS = new Set([
  'ashlrai/phantom#42', 'ashlrai/ashlr-hub#43', 'ashlrai/phantom#44',
  'ashlrai/phantom#45', 'ashlrai/phantom#47', 'ashlrai/phantom#48', 'ashlrai/phantom#49',
]);
const BREAKAGE_LEDGER = [
  // A merge whose verdict row names a recorded culprit, claimed by this job alone — under both repo labels.
  JSON.stringify({ job: 'bk', lane: 'claude', tier: 'work', outcome: 'MERGED', pr_url: 'https://github.com/ashlrai/phantom/pull/42', ts: at(2) }),
  JSON.stringify({ job: 'bl', lane: 'codex', tier: 'fix', outcome: 'MERGED', url: 'https://github.com/ashlrai/ashlr-hub/pull/43', ts: at(2) }),
  // A merged PR the journal never recorded stays merged.
  JSON.stringify({ job: 'bm', lane: 'grok', tier: 'work', outcome: 'MERGED', pr_url: 'https://github.com/ashlrai/phantom/pull/77', ts: at(1) }),
  // A contested claim: another job's publish row names the same culprit — neither resolves.
  JSON.stringify({ job: 'bc1', lane: 'claude', tier: 'work', outcome: 'MERGED', pr_url: 'https://github.com/ashlrai/phantom/pull/44', ts: at(2) }),
  JSON.stringify({ job: 'bc2', lane: 'codex', tier: 'work', event: 'publish', class: 'pr', pr_url: 'https://github.com/ashlrai/phantom/pull/44', ts: at(1) }),
  // A verdict naming two PRs is unresolvable even when one is a culprit.
  JSON.stringify({ job: 'bt', lane: 'devin', tier: 'fix', outcome: 'MERGED', pr_url: 'https://github.com/ashlrai/phantom/pull/45', html_url: 'https://github.com/ashlrai/phantom/pull/46', ts: at(1) }),
  // The publish row claimed the culprit but the verdict row names no PR — the verdict's own key is required.
  JSON.stringify({ job: 'bn', lane: 'local', tier: 'work', event: 'publish', class: 'pr', pr_url: 'https://github.com/ashlrai/phantom/pull/48', ts: at(3) }),
  JSON.stringify({ job: 'bn', lane: 'local', tier: 'work', outcome: 'MERGED', ts: at(1) }),
  // An already-failed job keeps its own theme; the join touches merges only.
  JSON.stringify({ job: 'bf', lane: 'grok', tier: 'fix', outcome: 'FAILED', reason: 'timed out after 40m', pr_url: 'https://github.com/ashlrai/phantom/pull/47', ts: at(1) }),
  // Inline revert evidence wins over the standing set: the merge already flipped and keeps the revert row's theme.
  JSON.stringify({ job: 'br', lane: 'claude', tier: 'work', outcome: 'MERGED', pr_url: 'https://github.com/ashlrai/phantom/pull/49', ts: at(3) }),
  JSON.stringify({ job: 'br', lane: 'claude', tier: 'work', phase: 'publish', reverted: true, reason: 'timed out', ts: at(1) }),
].join('\n');

/**
 * Merge rows whose pull URLs the standing revert set resolves — the
 * revertedPrKeys union every sibling outcome consumer joins (outcome
 * ledger, cloud tasks, the revert-outcomes scan ledger, post-merge
 * observations). Claims, contests and unresolvable verdicts follow the
 * same unambiguous-claim rule the sibling outcome folds apply.
 */
const REVERT_KEYS = new Set([
  'ashlrai/phantom#52', 'ashlrai/ashlr-hub#53', 'ashlrai/phantom#54',
  'ashlrai/phantom#55', 'ashlrai/phantom#57', 'ashlrai/phantom#58', 'ashlrai/phantom#59',
]);
const REVERT_STANDING_LEDGER = [
  // A merge whose verdict row names a reverted PR, claimed by this job alone — under both repo labels.
  JSON.stringify({ job: 'rk', lane: 'claude', tier: 'work', outcome: 'MERGED', pr_url: 'https://github.com/ashlrai/phantom/pull/52', ts: at(2) }),
  JSON.stringify({ job: 'rl', lane: 'codex', tier: 'fix', outcome: 'MERGED', url: 'https://github.com/ashlrai/ashlr-hub/pull/53', ts: at(2) }),
  // A merged PR the revert sets never recorded stays merged.
  JSON.stringify({ job: 'rm', lane: 'grok', tier: 'work', outcome: 'MERGED', pr_url: 'https://github.com/ashlrai/phantom/pull/87', ts: at(1) }),
  // A contested claim: another job's publish row names the same reverted PR — neither resolves.
  JSON.stringify({ job: 'rc1', lane: 'claude', tier: 'work', outcome: 'MERGED', pr_url: 'https://github.com/ashlrai/phantom/pull/54', ts: at(2) }),
  JSON.stringify({ job: 'rc2', lane: 'codex', tier: 'work', event: 'publish', class: 'pr', pr_url: 'https://github.com/ashlrai/phantom/pull/54', ts: at(1) }),
  // A verdict naming two PRs is unresolvable even when one was reverted.
  JSON.stringify({ job: 'rt', lane: 'devin', tier: 'fix', outcome: 'MERGED', pr_url: 'https://github.com/ashlrai/phantom/pull/55', html_url: 'https://github.com/ashlrai/phantom/pull/56', ts: at(1) }),
  // The publish row claimed the reverted PR but the verdict row names no PR — the verdict's own key is required.
  JSON.stringify({ job: 'rn', lane: 'local', tier: 'work', event: 'publish', class: 'pr', pr_url: 'https://github.com/ashlrai/phantom/pull/57', ts: at(3) }),
  JSON.stringify({ job: 'rn', lane: 'local', tier: 'work', outcome: 'MERGED', ts: at(1) }),
  // An already-failed job keeps its own theme; the join touches merges only.
  JSON.stringify({ job: 'rf', lane: 'grok', tier: 'fix', outcome: 'FAILED', reason: 'timed out after 40m', pr_url: 'https://github.com/ashlrai/phantom/pull/58', ts: at(1) }),
  // Inline revert evidence wins over the standing set: the merge already flipped and keeps the revert row's theme.
  JSON.stringify({ job: 'rr', lane: 'claude', tier: 'work', outcome: 'MERGED', pr_url: 'https://github.com/ashlrai/phantom/pull/59', ts: at(3) }),
  JSON.stringify({ job: 'rr', lane: 'claude', tier: 'work', phase: 'publish', reverted: true, reason: 'timed out', ts: at(1) }),
].join('\n');

/** Launch rows attributing lane and tier to the terminated jobs; excluded row kinds never attribute. */
const TERM_ATTRIBUTION = [
  JSON.stringify({ event: 'launch', job: 'RQ-K1', lane: 'claude', tier: 'work', ts: at(5) }),
  JSON.stringify({ event: 'launch', job: 'RQ-K2', lane: 'codex-local', tier: 'fix', ts: at(5) }),
  JSON.stringify({ event: 'launch', job: 'RQ-G1', lane: 'grok', tier: 'work', ts: at(5) }),
  JSON.stringify({ event: 'launch', job: 'RQ-G2', lane: 'devin', ts: at(5) }),
  // A declined launch and task_outcome bookkeeping never ran the job.
  JSON.stringify({ event: 'launch', job: 'RQ-K3', lane: 'claude', tier: 'work', launched: false, ts: at(1) }),
  JSON.stringify({ event: 'task_outcome', job: 'RQ-K4', lane: 'claude', outcome: 'failed', ts: at(1) }),
].join('\n');

/**
 * Jobs-ledger rows exercising the recorded review-reject join: closed
 * unmerged verdicts whose pull URLs feed the same unambiguous-claim pass
 * the red-master fold makes, beside the failure shapes that must keep
 * their own theme or stay merged.
 */
const REVIEW_JOBS = [
  // rv1: a bare close — the review-bounce shape the join names.
  JSON.stringify({ job: 'rv1', lane: 'claude', tier: 'work', outcome: 'CLOSED', pr_url: 'https://github.com/ashlrai/phantom/pull/101', ts: at(1) }),
  // rv2: closed but the row's own reason already names a recorded cause.
  JSON.stringify({ job: 'rv2', lane: 'codex', tier: 'fix', outcome: 'CLOSED', reason: 'ci checks failed', pr_url: 'https://github.com/ashlrai/phantom/pull/102', ts: at(1) }),
  // rv3: the standing reject verdict postdates this close — never causal.
  JSON.stringify({ job: 'rv3', lane: 'grok', tier: 'work', outcome: 'CLOSED', pr_url: 'https://github.com/ashlrai/phantom/pull/103', ts: at(1) }),
  // rv4: merged — review iteration that landed is not a failure.
  JSON.stringify({ job: 'rv4', lane: 'devin', tier: 'work', outcome: 'MERGED', pr_url: 'https://github.com/ashlrai/phantom/pull/104', ts: at(1) }),
  // rv5: failed on its own recorded cause — a review verdict beside it is PR evidence, not the cause.
  JSON.stringify({ job: 'rv5', lane: 'local', tier: 'work', outcome: 'FAILED', reason: 'timed out after 40m', pr_url: 'https://github.com/ashlrai/phantom/pull/105', ts: at(1) }),
  // rv6: closed, but its PR was never rejected — stays 'other'.
  JSON.stringify({ job: 'rv6', lane: 'claude', tier: 'small', outcome: 'CLOSED', pr_url: 'https://github.com/ashlrai/phantom/pull/106', ts: at(1) }),
  // rv7/rv8: a contested claim — the publish row names the same PR, so neither resolves.
  JSON.stringify({ job: 'rv7', lane: 'claude', tier: 'work', outcome: 'CLOSED', pr_url: 'https://github.com/ashlrai/phantom/pull/107', ts: at(1) }),
  JSON.stringify({ job: 'rv8', lane: 'codex', tier: 'work', event: 'publish', class: 'pr', pr_url: 'https://github.com/ashlrai/phantom/pull/107', ts: at(2) }),
  // rv9: the verdict row names two PRs — unresolvable.
  JSON.stringify({ job: 'rv9', lane: 'grok', tier: 'fix', outcome: 'CLOSED', pr_url: 'https://github.com/ashlrai/phantom/pull/109', html_url: 'https://github.com/ashlrai/phantom/pull/110', ts: at(1) }),
  // rv10/rv11: contested — the close and a publish receipt claim the same rejected PR.
  JSON.stringify({ job: 'rv10', lane: 'claude', tier: 'work', outcome: 'CLOSED', pr_url: 'https://github.com/ashlrai/phantom/pull/111', ts: at(1) }),
  JSON.stringify({ job: 'rv11', lane: 'codex', tier: 'work', event: 'publish', class: 'pr', pr_url: 'https://github.com/ashlrai/phantom/pull/111', ts: at(2) }),
].join('\n');

/**
 * The standing reject verdicts the fold joins, keyed `owner/repo#n` to the
 * recorded reject's timestamp — the shape reviewRejectMap resolves from
 * the cross-review ledger. #103's verdict postdates rv3's close, #999
 * names a PR no job claims, and #106/#108 carry no reject at all.
 */
const REVIEW_REJECTS = new Map<string, number>([
  ['ashlrai/phantom#101', Date.parse(at(2))],
  ['ashlrai/phantom#102', Date.parse(at(2))],
  ['ashlrai/phantom#103', Date.parse(at(0.5))],
  ['ashlrai/phantom#104', Date.parse(at(2))],
  ['ashlrai/phantom#105', Date.parse(at(2))],
  ['ashlrai/phantom#107', Date.parse(at(2))],
  ['ashlrai/phantom#109', Date.parse(at(2))],
  ['ashlrai/phantom#110', Date.parse(at(2))],
  ['ashlrai/phantom#111', Date.parse(at(2))],
  ['ashlrai/phantom#999', Date.parse(at(2))],
]);

/**
 * One cross-review.jsonl row under the producer's CrossReviewRecord
 * contract — kind:'review' at schemaVersion 1 with the closed outcome
 * vocabulary; the fold validates repo/pr/outcome/at and ignores the rest.
 */
const crossReviewRow = (pr: number, outcome: string, atIso: string | null, repo = 'ashlrai/phantom') =>
  JSON.stringify({
    schemaVersion: 1, kind: 'review', at: atIso, repo, pr,
    prUrl: `https://github.com/${repo}/pull/${pr}`,
    reviewedHeadSha: 'a'.repeat(40), diffSha256: 'b'.repeat(64),
    producerPool: 'codex', producerFamily: 'openai',
    reviewerPool: 'claude', reviewerFamily: 'anthropic',
    outcome, reasons: [], failure: null, skippedFor: [],
  });

/**
 * One cross-review.jsonl kind:'decision' row under the producer's
 * CrossReviewDecision contract — the merge pipeline's recorded action on
 * the PR plus its bounded reason codes; the fold validates
 * repo/pr/action/codes/at and ignores the rest.
 */
const decisionRow = (pr: number, action: string, codes: string[], atIso: string | null, repo = 'ashlrai/phantom', over: Record<string, unknown> = {}) =>
  JSON.stringify({
    schemaVersion: 1, kind: 'decision', at: atIso, repo, pr,
    prUrl: `https://github.com/${repo}/pull/${pr}`,
    currentHeadSha: 'a'.repeat(40), reviewedHeadSha: 'a'.repeat(40),
    action, codes, protectedRules: [], contentFlags: [], matchHeadCommit: null, ...over,
  });

/**
 * The merge queue's sampled ledger (metrics/merge-events.jsonl rows under
 * the fleet merge-latency contract): check_observed conclusions per PR,
 * beside the observation shapes that never count as a failure — pending
 * and success conclusions, a blocked row's in-vocabulary reason,
 * conflicts, retries — and the rows the fold's own validation drops.
 */
const MERGE_EVENTS = [
  // PRs whose recorded check_observed rows include a failure conclusion —
  // required and unrelated alike.
  JSON.stringify({ at: at(2), repo: 'ashlrai/phantom', pr: 201, type: 'check_observed', conclusion: 'failure', required: true }),
  JSON.stringify({ at: at(1), repo: 'ashlrai/phantom', pr: 202, type: 'check_observed', conclusion: 'failure' }),
  JSON.stringify({ at: at(2), repo: 'ashlrai/phantom', pr: 204, type: 'check_observed', conclusion: 'failure', required: true }),
  JSON.stringify({ at: at(2), repo: 'ashlrai/phantom', pr: 205, type: 'check_observed', conclusion: 'failure' }),
  JSON.stringify({ at: at(2), repo: 'ashlrai/phantom', pr: 207, type: 'check_observed', conclusion: 'failure', required: true }),
  JSON.stringify({ at: at(2), repo: 'ashlrai/phantom', pr: 209, type: 'check_observed', conclusion: 'failure' }),
  JSON.stringify({ at: at(2), repo: 'ashlrai/phantom', pr: 211, type: 'check_observed', conclusion: 'failure', required: true }),
  JSON.stringify({ at: at(2), repo: 'ashlrai/phantom', pr: 212, type: 'check_observed', conclusion: 'failure' }),
  // Green and in-flight observations never join the check-failure set —
  // 203's PR passed or waited; its later blocked row still feeds the
  // standing stage join below.
  JSON.stringify({ at: at(2), repo: 'ashlrai/phantom', pr: 203, type: 'check_observed', conclusion: 'success', required: true }),
  JSON.stringify({ at: at(1), repo: 'ashlrai/phantom', pr: 203, type: 'check_observed', conclusion: 'pending' }),
  JSON.stringify({ at: at(1), repo: 'ashlrai/phantom', pr: 203, type: 'checks_passed' }),
  JSON.stringify({ at: at(1), repo: 'ashlrai/phantom', pr: 203, type: 'blocked', reason: 'required_checks' }),
  // Conflicts, retries and recuts are merge-pipeline evidence, not check
  // failures — 205's conflict row still feeds the standing stage join.
  JSON.stringify({ at: at(2), repo: 'ashlrai/phantom', pr: 205, type: 'conflict' }),
  JSON.stringify({ at: at(1), repo: 'ashlrai/phantom', pr: 205, type: 'retry_requested', head_sha: 'b'.repeat(40) }),
  // Off-contract rows the fold's own validation drops: no conclusion, an
  // out-of-vocabulary conclusion, an untyped row, an untimed observation,
  // and a torn line — none can mint a check-failure key.
  JSON.stringify({ at: at(1), repo: 'ashlrai/phantom', pr: 213, type: 'check_observed' }),
  JSON.stringify({ at: at(1), repo: 'ashlrai/phantom', pr: 213, type: 'check_observed', conclusion: 'weird' }),
  JSON.stringify({ at: at(1), repo: 'ashlrai/phantom', pr: 213, type: 'mystery' }),
  JSON.stringify({ repo: 'ashlrai/phantom', pr: 214, type: 'check_observed', conclusion: 'failure' }),
  'not json',
].join('\n');

/**
 * The `owner/repo#n` keys MERGE_EVENTS resolves to PRs with at least one
 * recorded check_observed failure — the shape mergeQueueCheckKeys hands
 * foldOutcomes. 203 never failed, 206 has no rows, 213/214's rows are all
 * off-contract, and 210 rides only as ck9's second unresolvable URL.
 */
const CHECK_KEYS = new Set([
  'ashlrai/phantom#201', 'ashlrai/phantom#202', 'ashlrai/phantom#204',
  'ashlrai/phantom#205', 'ashlrai/phantom#207', 'ashlrai/phantom#209',
  'ashlrai/phantom#211', 'ashlrai/phantom#212',
]);

/**
 * Jobs-ledger rows exercising the recorded merge-queue check-failure join:
 * closed unmerged verdicts whose pull URLs feed the same unambiguous-claim
 * pass the red-master and review folds make, beside the failure shapes
 * that must keep their own theme or stay merged.
 */
const CHECK_JOBS = [
  // ck1: a bare close — the merge-queue checks-bounce shape the join names.
  JSON.stringify({ job: 'ck1', lane: 'claude', tier: 'work', outcome: 'CLOSED', pr_url: 'https://github.com/ashlrai/phantom/pull/201', ts: at(1) }),
  // ck2: a bare reject verdict — the same unmerged-close shape.
  JSON.stringify({ job: 'ck2', lane: 'codex', tier: 'fix', outcome: 'REJECTED', pr_url: 'https://github.com/ashlrai/phantom/pull/202', ts: at(1) }),
  // ck3: closed, but its PR's recorded observations never failed — stays 'other'.
  JSON.stringify({ job: 'ck3', lane: 'grok', tier: 'work', outcome: 'CLOSED', pr_url: 'https://github.com/ashlrai/phantom/pull/203', ts: at(1) }),
  // ck4: merged — a red rollup the queue later merged through is not a failure.
  JSON.stringify({ job: 'ck4', lane: 'devin', tier: 'work', outcome: 'MERGED', pr_url: 'https://github.com/ashlrai/phantom/pull/204', ts: at(1) }),
  // ck5: failed on its own recorded cause — check evidence beside it is PR evidence, not the cause.
  JSON.stringify({ job: 'ck5', lane: 'local', tier: 'work', outcome: 'FAILED', reason: 'timed out after 40m', pr_url: 'https://github.com/ashlrai/phantom/pull/205', ts: at(1) }),
  // ck6: closed, but its PR never reached the merge queue's sampler — stays 'other'.
  JSON.stringify({ job: 'ck6', lane: 'claude', tier: 'small', outcome: 'CLOSED', pr_url: 'https://github.com/ashlrai/phantom/pull/206', ts: at(1) }),
  // ck7/ck8: a contested claim — the publish row names the same PR, so neither resolves.
  JSON.stringify({ job: 'ck7', lane: 'claude', tier: 'work', outcome: 'CLOSED', pr_url: 'https://github.com/ashlrai/phantom/pull/207', ts: at(1) }),
  JSON.stringify({ job: 'ck8', lane: 'codex', tier: 'work', event: 'publish', class: 'pr', pr_url: 'https://github.com/ashlrai/phantom/pull/207', ts: at(2) }),
  // ck9: the verdict row names two PRs — unresolvable even when one failed checks.
  JSON.stringify({ job: 'ck9', lane: 'grok', tier: 'fix', outcome: 'CLOSED', pr_url: 'https://github.com/ashlrai/phantom/pull/209', html_url: 'https://github.com/ashlrai/phantom/pull/210', ts: at(1) }),
  // ck10/ck11: contested — the close and a publish receipt claim the same failed-checks PR.
  JSON.stringify({ job: 'ck10', lane: 'claude', tier: 'work', outcome: 'CLOSED', pr_url: 'https://github.com/ashlrai/phantom/pull/211', ts: at(1) }),
  JSON.stringify({ job: 'ck11', lane: 'codex', tier: 'work', event: 'publish', class: 'pr', pr_url: 'https://github.com/ashlrai/phantom/pull/211', ts: at(2) }),
  // ck12: a recorded review reject claims 'review' first — check evidence never overrides it.
  JSON.stringify({ job: 'ck12', lane: 'devin', tier: 'work', outcome: 'CLOSED', pr_url: 'https://github.com/ashlrai/phantom/pull/212', ts: at(1) }),
].join('\n');

/**
 * Jobs-ledger rows exercising the recorded empty-tag join: generic
 * 'empty' failures whose post-hoc WHY tags the fold resolves, beside
 * the failure shapes that must keep their own theme or stay merged.
 */
const EMPTY_TAG_JOBS = [
  // et1: an empty verdict row — the generic bucket the pool_cap tag refines.
  JSON.stringify({ job: 'et1', lane: 'claude', tier: 'work', outcome: 'EMPTY', ts: at(1) }),
  // et2: failed on its own recorded cause — the tag is episode evidence, never the cause.
  JSON.stringify({ job: 'et2', lane: 'codex', tier: 'fix', outcome: 'FAILED', reason: 'timed out after 40m', ts: at(1) }),
  // et3/et4/et5: empty finishes whose tags name no theme-vocabulary cause.
  JSON.stringify({ job: 'et3', lane: 'grok', tier: 'work', outcome: 'EMPTY', ts: at(1) }),
  JSON.stringify({ job: 'et4', lane: 'devin', tier: 'fix', outcome: 'EMPTY', ts: at(1) }),
  JSON.stringify({ job: 'et5', lane: 'local', tier: 'work', outcome: 'EMPTY', ts: at(1) }),
  // et6: merged — a stale tag on a retried-into-merge job is episode evidence, never a verdict.
  JSON.stringify({ job: 'et6', lane: 'claude', tier: 'work', outcome: 'MERGED', ts: at(1) }),
  // et7: an unmerged close — the 'other' bucket, never the 'empty' one the tag refines.
  JSON.stringify({ job: 'et7', lane: 'codex', tier: 'work', outcome: 'CLOSED', ts: at(1) }),
  // et8: a finish receipt's recorded empty verdict — the other 'empty' shape the tag refines.
  JSON.stringify({ job: 'et8', lane: 'claude', tier: 'work', event: 'finish', empty: true, exit_code: 0, empty_class: 'error', ts: at(1) }),
].join('\n');

/**
 * The standing empty-tag map EMPTY_TAG_JOBS resolves to — the shape
 * foldEmptyTags hands foldOutcomes (job id -> recorded tag, first
 * append wins). et5 has no tag row; et6/et7 carry tags that must not
 * join their verdicts.
 */
const EMPTY_TAGS = new Map<string, string>([
  ['et1', 'pool_cap'],
  ['et2', 'pool_cap'],
  ['et3', 'blocked'],
  ['et4', 'unknown'],
  ['et6', 'pool_cap'],
  ['et7', 'pool_cap'],
  ['et8', 'pool_cap'],
]);

/**
 * Jobs-ledger rows exercising the recorded merge-decision join: closed
 * unmerged verdicts whose pull URLs feed the same unambiguous-claim pass
 * the red-master, review and merge-queue folds make, beside the failure
 * shapes that must keep their own theme or stay merged.
 */
const DECISION_JOBS = [
  // dm1: a bare close — the semantic-reject decision the verdict map cannot express.
  JSON.stringify({ job: 'dm1', lane: 'claude', tier: 'work', outcome: 'CLOSED', pr_url: 'https://github.com/ashlrai/phantom/pull/301', ts: at(1) }),
  // dm2: a bare close — the tier1-failed decision the verdict map cannot express.
  JSON.stringify({ job: 'dm2', lane: 'codex', tier: 'fix', outcome: 'CLOSED', pr_url: 'https://github.com/ashlrai/phantom/pull/302', ts: at(1) }),
  // dm3: a bare close — the checks-gate hold decision.
  JSON.stringify({ job: 'dm3', lane: 'grok', tier: 'work', outcome: 'CLOSED', pr_url: 'https://github.com/ashlrai/phantom/pull/303', ts: at(1) }),
  // dm4: closed, but its PR's standing decision postdates the close — never causal.
  JSON.stringify({ job: 'dm4', lane: 'claude', tier: 'work', outcome: 'CLOSED', pr_url: 'https://github.com/ashlrai/phantom/pull/304', ts: at(1) }),
  // dm5: merged — a recorded reject beside a landed PR is not a failure.
  JSON.stringify({ job: 'dm5', lane: 'devin', tier: 'work', outcome: 'MERGED', pr_url: 'https://github.com/ashlrai/phantom/pull/305', ts: at(1) }),
  // dm6: failed on its own recorded cause — decision evidence beside it is PR evidence, not the cause.
  JSON.stringify({ job: 'dm6', lane: 'local', tier: 'work', outcome: 'FAILED', reason: 'timed out after 40m', pr_url: 'https://github.com/ashlrai/phantom/pull/306', ts: at(1) }),
  // dm7/dm8: a contested claim — the publish row names the same PR, so neither resolves.
  JSON.stringify({ job: 'dm7', lane: 'claude', tier: 'work', outcome: 'CLOSED', pr_url: 'https://github.com/ashlrai/phantom/pull/307', ts: at(1) }),
  JSON.stringify({ job: 'dm8', lane: 'codex', tier: 'work', event: 'publish', class: 'pr', pr_url: 'https://github.com/ashlrai/phantom/pull/307', ts: at(2) }),
  // dm9: the verdict row names two PRs — unresolvable even when one carries a decision.
  JSON.stringify({ job: 'dm9', lane: 'grok', tier: 'fix', outcome: 'CLOSED', pr_url: 'https://github.com/ashlrai/phantom/pull/309', html_url: 'https://github.com/ashlrai/phantom/pull/310', ts: at(1) }),
  // dm10/dm11: contested — the close and a publish receipt claim the same decisioned PR.
  JSON.stringify({ job: 'dm10', lane: 'claude', tier: 'work', outcome: 'CLOSED', pr_url: 'https://github.com/ashlrai/phantom/pull/311', ts: at(1) }),
  JSON.stringify({ job: 'dm11', lane: 'codex', tier: 'work', event: 'publish', class: 'pr', pr_url: 'https://github.com/ashlrai/phantom/pull/311', ts: at(2) }),
  // dm12: a recorded review reject claims 'review' first — decision evidence never overrides it.
  JSON.stringify({ job: 'dm12', lane: 'devin', tier: 'work', outcome: 'CLOSED', pr_url: 'https://github.com/ashlrai/phantom/pull/312', ts: at(1) }),
].join('\n');

/**
 * The `owner/repo#n` -> {at, theme} map crossReviewDecisionThemes resolves
 * from the cross-review ledger's kind:'decision' rows — the shape
 * foldOutcomes' reviewDecisions join reads. #304's decision postdates
 * dm4's close, #999 names a PR no job claims, and #308's decision is
 * unmapped (kill-switch hold) so it never enters the map.
 */
const DECISION_THEMES = new Map<string, ReviewDecisionTheme>([
  ['ashlrai/phantom#301', { at: Date.parse(at(2)), theme: 'review' }],
  ['ashlrai/phantom#302', { at: Date.parse(at(2)), theme: 'checks' }],
  ['ashlrai/phantom#303', { at: Date.parse(at(2)), theme: 'checks' }],
  ['ashlrai/phantom#304', { at: Date.parse(at(0.5)), theme: 'review' }],
  ['ashlrai/phantom#305', { at: Date.parse(at(2)), theme: 'review' }],
  ['ashlrai/phantom#306', { at: Date.parse(at(2)), theme: 'checks' }],
  ['ashlrai/phantom#307', { at: Date.parse(at(2)), theme: 'review' }],
  ['ashlrai/phantom#309', { at: Date.parse(at(2)), theme: 'review' }],
  ['ashlrai/phantom#310', { at: Date.parse(at(2)), theme: 'checks' }],
  ['ashlrai/phantom#311', { at: Date.parse(at(2)), theme: 'review' }],
  ['ashlrai/phantom#312', { at: Date.parse(at(2)), theme: 'checks' }],
  ['ashlrai/phantom#999', { at: Date.parse(at(2)), theme: 'review' }],
]);

/**
 * Jobs-ledger rows exercising the provider-wall receipt join: the
 * session-handoff advisory's rate-limit verdicts and the autobackoff
 * scanners' confirmed holds beside the failure shapes that must keep
 * their own theme, stay merged or never mint a fact at all.
 */
const WALL_JOBS = [
  // w1: a bare close — the unexplained failure a recorded rate-limit wall names.
  JSON.stringify({ job: 'w1', lane: 'claude', tier: 'work', outcome: 'CLOSED', ts: at(1) }),
  JSON.stringify({ schema: 'session-failover.v1', event: 'session_handoff_advisory', advisory: true, job: 'w1', lane: 'claude', trigger: 'rate-limit', target: 'codex', dispatched: false, ts: at(0.5) }),
  // w2: an empty verdict — the generic bucket the wall receipt refines.
  JSON.stringify({ job: 'w2', lane: 'codex', tier: 'fix', outcome: 'EMPTY', ts: at(1) }),
  JSON.stringify({ event: 'autobackoff_hold', lane: 'codex', job: 'w2', pattern: 'codex_usage_limit', until: at(-1), src: 'cli_line', ts: at(0.5) }),
  // w3: a finish receipt's recorded empty verdict plus an auth-streak hold.
  JSON.stringify({ job: 'w3', lane: 'devin', tier: 'work', event: 'finish', empty: true, exit_code: 1, empty_class: 'error', ts: at(1) }),
  JSON.stringify({ event: 'autobackoff_hold', lane: 'devin', job: 'w3', pattern: 'devin_auth_failure', until: at(-1), src: 'default', auth_failures: 2, ts: at(0.5) }),
  // w4: failed on its own recorded cause — wall evidence beside it is episode evidence, never the cause.
  JSON.stringify({ job: 'w4', lane: 'grok', tier: 'work', outcome: 'FAILED', reason: 'timed out after 40m', ts: at(1) }),
  JSON.stringify({ event: 'autobackoff_hold', lane: 'grok', job: 'w4', pattern: 'grok_build_rate_limit', until: at(-1), src: 'cli_line', ts: at(0.5) }),
  // w5: merged — a stale wall on a retried-into-merge job is episode evidence, never a verdict.
  JSON.stringify({ job: 'w5', lane: 'claude', tier: 'work', outcome: 'MERGED', ts: at(1) }),
  JSON.stringify({ schema: 'session-failover.v1', event: 'session_handoff_advisory', advisory: true, job: 'w5', lane: 'claude', trigger: 'rate-limit', ts: at(0.5) }),
  // w6: closed, but its advisory is the pending-job quota verdict — dispatch evidence, not a run failure.
  JSON.stringify({ job: 'w6', lane: 'codex', tier: 'work', outcome: 'CLOSED', ts: at(1) }),
  JSON.stringify({ schema: 'session-failover.v1', event: 'session_handoff_advisory', advisory: true, job: 'w6', lane: 'codex', trigger: 'quota-exhausted', target: 'claude', ts: at(0.5) }),
  // w7: closed, but its pool row is a scan-time detection — it fires on recovered and in-flight runs alike.
  JSON.stringify({ job: 'w7', lane: 'local', tier: 'work', outcome: 'CLOSED', ts: at(1) }),
  JSON.stringify({ event: 'pool', lane: 'local', job: 'w7', kind: 'usage_limit', ts: at(0.5) }),
  // w8: closed, but every receipt beside it is off-contract — foreign schema, foreign trigger, unbounded pattern.
  JSON.stringify({ job: 'w8', lane: 'claude', tier: 'work', outcome: 'CLOSED', ts: at(1) }),
  JSON.stringify({ schema: 'other.v9', event: 'session_handoff_advisory', job: 'w8', trigger: 'rate-limit', ts: at(0.5) }),
  JSON.stringify({ schema: 'session-failover.v1', event: 'session_handoff_advisory', job: 'w8', trigger: 'provider-down', ts: at(0.4) }),
  JSON.stringify({ event: 'autobackoff_hold', lane: 'claude', job: 'w8', pattern: 'NOT A PATTERN!!', ts: at(0.3) }),
  // w9: a wall receipt alone mints no job fact — the run's verdict never landed in the window.
  JSON.stringify({ schema: 'session-failover.v1', event: 'session_handoff_advisory', advisory: true, job: 'w9', lane: 'claude', trigger: 'rate-limit', ts: at(0.5) }),
  // w10: a publish-gate denial is the job's terminal record — minted after the wall pass, it keeps its own class theme.
  JSON.stringify({ event: 'publish', job: 'w10', lane: 'claude', class: 'denied', ts: at(1) }),
  JSON.stringify({ event: 'autobackoff_hold', lane: 'claude', job: 'w10', pattern: 'claude_usage_limit', ts: at(0.5) }),
].join('\n');

/**
 * The merge queue's sampled ledger rows exercising the standing
 * queue-stage join: the blocked reasons, conflicts and check
 * observations whose replay names why each PR never landed, beside the
 * transitions that clear or withhold the stage and the rows the fold's
 * own validation drops.
 */
const STAGE_EVENTS = [
  // PRs whose standing stage maps to a theme: a review block, a conflict,
  // a required-checks block and a required check failure.
  JSON.stringify({ at: at(3), repo: 'ashlrai/phantom', pr: 401, type: 'queued' }),
  JSON.stringify({ at: at(2), repo: 'ashlrai/phantom', pr: 401, type: 'blocked', reason: 'review' }),
  JSON.stringify({ at: at(2), repo: 'ashlrai/phantom', pr: 402, type: 'conflict' }),
  JSON.stringify({ at: at(2), repo: 'ashlrai/phantom', pr: 403, type: 'blocked', reason: 'required_checks' }),
  JSON.stringify({ at: at(2), repo: 'ashlrai/phantom', pr: 404, type: 'check_observed', conclusion: 'failure', required: true }),
  // Unmapped stages never join: a bare queue admission and the
  // out-of-vocabulary 'other' blocker.
  JSON.stringify({ at: at(2), repo: 'ashlrai/phantom', pr: 405, type: 'queued' }),
  JSON.stringify({ at: at(2), repo: 'ashlrai/phantom', pr: 406, type: 'blocked', reason: 'other' }),
  // A review block the pipeline later cleared through eligible stands 'queue'.
  JSON.stringify({ at: at(3), repo: 'ashlrai/phantom', pr: 407, type: 'blocked', reason: 'review' }),
  JSON.stringify({ at: at(1), repo: 'ashlrai/phantom', pr: 407, type: 'eligible' }),
  // A block recorded after the close cannot have caused it (PR 408).
  JSON.stringify({ at: at(0.5), repo: 'ashlrai/phantom', pr: 408, type: 'blocked', reason: 'review' }),
  // Same-instant contradictory verdicts withhold the PR's evidence.
  JSON.stringify({ at: at(2), repo: 'ashlrai/phantom', pr: 409, type: 'blocked', reason: 'review' }),
  JSON.stringify({ at: at(2), repo: 'ashlrai/phantom', pr: 409, type: 'conflict' }),
  // A merged job's PR still records its block — merged jobs are untouched.
  JSON.stringify({ at: at(2), repo: 'ashlrai/phantom', pr: 411, type: 'blocked', reason: 'review' }),
  // A contested claim's PR records a block neither job can take.
  JSON.stringify({ at: at(2), repo: 'ashlrai/phantom', pr: 412, type: 'blocked', reason: 'review' }),
  // A non-close failure's PR records a block that is never the cause.
  JSON.stringify({ at: at(2), repo: 'ashlrai/phantom', pr: 413, type: 'blocked', reason: 'review' }),
  // Off-contract rows never mint a stage: an out-of-vocabulary reason, a
  // conclusion-less observation, an untimed block and a torn line.
  JSON.stringify({ at: at(2), repo: 'ashlrai/phantom', pr: 410, type: 'blocked', reason: 'sideways' }),
  JSON.stringify({ at: at(2), repo: 'ashlrai/phantom', pr: 410, type: 'check_observed' }),
  JSON.stringify({ repo: 'ashlrai/phantom', pr: 410, type: 'blocked', reason: 'review' }),
  'not json',
].join('\n');

/**
 * Jobs-ledger rows exercising the standing merge-queue stage join: closed
 * unmerged verdicts whose pull URLs feed the same unambiguous-claim pass
 * the red-master, review, check-failure and decision folds make, beside
 * the failure shapes that must keep their own theme or stay merged.
 */
const STAGE_JOBS = [
  // sq1: a bare close — the review-blocked PR the queue's own sampler recorded.
  JSON.stringify({ job: 'sq1', lane: 'claude', tier: 'work', outcome: 'CLOSED', pr_url: 'https://github.com/ashlrai/phantom/pull/401', ts: at(1) }),
  // sq2: a bare reject — the conflicted PR reads checks.
  JSON.stringify({ job: 'sq2', lane: 'codex', tier: 'fix', outcome: 'REJECTED', pr_url: 'https://github.com/ashlrai/phantom/pull/402', ts: at(1) }),
  // sq3: a bare close — the required-checks-blocked PR reads checks.
  JSON.stringify({ job: 'sq3', lane: 'grok', tier: 'work', outcome: 'CLOSED', pr_url: 'https://github.com/ashlrai/phantom/pull/403', ts: at(1) }),
  // sq4: a bare close — the required check failure reads checks through the stage replay.
  JSON.stringify({ job: 'sq4', lane: 'devin', tier: 'work', outcome: 'CLOSED', pr_url: 'https://github.com/ashlrai/phantom/pull/404', ts: at(1) }),
  // sq5: closed, but its PR only ever stood queued — no blocker names a cause.
  JSON.stringify({ job: 'sq5', lane: 'claude', tier: 'small', outcome: 'CLOSED', pr_url: 'https://github.com/ashlrai/phantom/pull/405', ts: at(1) }),
  // sq6: closed, but its PR's blocker was the out-of-vocabulary 'other'.
  JSON.stringify({ job: 'sq6', lane: 'codex', tier: 'work', outcome: 'CLOSED', pr_url: 'https://github.com/ashlrai/phantom/pull/406', ts: at(1) }),
  // sq7: closed after the queue cleared its review block to eligible — stands 'queue'.
  JSON.stringify({ job: 'sq7', lane: 'grok', tier: 'fix', outcome: 'CLOSED', pr_url: 'https://github.com/ashlrai/phantom/pull/407', ts: at(1) }),
  // sq8: closed before its PR's review block was recorded — never causal.
  JSON.stringify({ job: 'sq8', lane: 'devin', tier: 'work', outcome: 'CLOSED', pr_url: 'https://github.com/ashlrai/phantom/pull/408', ts: at(1) }),
  // sq9: closed, but its PR's same-instant rows contradict — evidence withheld.
  JSON.stringify({ job: 'sq9', lane: 'claude', tier: 'work', outcome: 'CLOSED', pr_url: 'https://github.com/ashlrai/phantom/pull/409', ts: at(1) }),
  // sq10: merged — a recorded block beside a landed PR is not a failure.
  JSON.stringify({ job: 'sq10', lane: 'codex', tier: 'work', outcome: 'MERGED', pr_url: 'https://github.com/ashlrai/phantom/pull/411', ts: at(1) }),
  // sq11/sq12: a contested claim — the publish row names the same blocked PR.
  JSON.stringify({ job: 'sq11', lane: 'claude', tier: 'work', outcome: 'CLOSED', pr_url: 'https://github.com/ashlrai/phantom/pull/412', ts: at(1) }),
  JSON.stringify({ job: 'sq12', lane: 'codex', tier: 'work', event: 'publish', class: 'pr', pr_url: 'https://github.com/ashlrai/phantom/pull/412', ts: at(2) }),
  // sq13: failed on its own recorded cause — stage evidence beside it is PR evidence, not the cause.
  JSON.stringify({ job: 'sq13', lane: 'local', tier: 'work', outcome: 'FAILED', reason: 'timed out after 40m', pr_url: 'https://github.com/ashlrai/phantom/pull/413', ts: at(1) }),
  // sq14: closed, but its PR's rows are all off-contract — stays 'other'.
  JSON.stringify({ job: 'sq14', lane: 'grok', tier: 'work', outcome: 'CLOSED', pr_url: 'https://github.com/ashlrai/phantom/pull/410', ts: at(1) }),
].join('\n');

/**
 * The `owner/repo#n` -> {at, theme} map mergeQueueStageThemes resolves from
 * the merge-events ledger's standing queue stages — the shape foldOutcomes'
 * mergeQueueStages join reads. #405-#407's stages are unmapped, #408's
 * stage postdates sq8's close, #409's evidence is withheld and #410's rows
 * are off-contract, so none enter the map; #999 names a PR no job claims.
 */
const STAGE_THEMES = new Map<string, MergeQueueStageTheme>([
  ['ashlrai/phantom#401', { at: Date.parse(at(2)), theme: 'review' }],
  ['ashlrai/phantom#402', { at: Date.parse(at(2)), theme: 'checks' }],
  ['ashlrai/phantom#403', { at: Date.parse(at(2)), theme: 'checks' }],
  ['ashlrai/phantom#404', { at: Date.parse(at(2)), theme: 'checks' }],
  ['ashlrai/phantom#408', { at: Date.parse(at(0.5)), theme: 'review' }],
  ['ashlrai/phantom#411', { at: Date.parse(at(2)), theme: 'review' }],
  ['ashlrai/phantom#412', { at: Date.parse(at(2)), theme: 'review' }],
  ['ashlrai/phantom#413', { at: Date.parse(at(2)), theme: 'review' }],
  ['ashlrai/phantom#999', { at: Date.parse(at(2)), theme: 'review' }],
]);

/** Four failure clusters plus merges and rows that must be ignored. */
const LEDGER = [
  ...rows({ n: 5, lane: 'claude', tier: 'work', state: 'FAILED', reason: 'timed out after 40m', prefix: 'a' }),
  ...rows({ n: 4, lane: 'codex', tier: 'work', state: 'EMPTY', prefix: 'b' }),
  ...rows({ n: 3, lane: 'grok', tier: 'fix', state: 'FAILED', reason: '429 rate limit', prefix: 'c' }),
  ...rows({ n: 3, lane: 'devin', tier: 'fix', state: 'CLOSED', reason: 'ci checks failed', prefix: 'd' }),
  ...rows({ n: 2, lane: 'local', tier: 'work', state: 'FAILED', reason: 'malformed json', prefix: 'e' }),
  ...rows({ n: 6, lane: 'claude', tier: 'work', state: 'MERGED', prefix: 'm' }),
  ...rows({ n: 9, lane: 'claude', tier: 'work', state: 'FAILED', reason: 'timed out', daysAgo: 9, prefix: 'old' }),
  'not json',
  JSON.stringify({ lane: 'claude', outcome: 'FAILED', ts: at(1) }),
].join('\n');

describe('learn propose: ledger fold and clustering', () => {
  it('maps lanes to engines and reasons to themes', () => {
    expect(laneEngine('claude')).toBe('claude-cli');
    expect(laneEngine('codex-local')).toBe('local');
    expect(laneEngine('mystery')).toBeNull();
    expect(failureTheme('Timed out after 40m')).toBe('timeout');
    expect(failureTheme('HTTP 429')).toBe('capacity');
    expect(failureTheme('???')).toBe('other');
  });

  it('keeps one fact per job inside the 7-day window and ignores torn or id-less rows', () => {
    const jobs = foldOutcomes([LEDGER], NOW.getTime(), 7 * DAY);
    expect(jobs.size).toBe(5 + 4 + 3 + 3 + 2 + 6);
    expect([...jobs.keys()].some((k) => k.startsWith('old'))).toBe(false);
  });

  it('lets a merge win over an older failure for the same job', () => {
    const text = [
      JSON.stringify({ job: 'j', lane: 'claude', outcome: 'FAILED', ts: at(2) }),
      JSON.stringify({ job: 'j', lane: 'claude', outcome: 'MERGED', ts: at(1) }),
    ].join('\n');
    const jobs = foldOutcomes([text], NOW.getTime(), 7 * DAY);
    expect(jobs.get('j')?.merged).toBe(true);
    expect([...clusterFailures(jobs, null)]).toHaveLength(0);
  });

  it('reads a merge postdated by revert evidence as failed and a pre-merge revert as a re-land', () => {
    const jobs = foldOutcomes([REVERT_LEDGER], NOW.getTime(), 7 * DAY);
    // Post-merge revert evidence flips the merge to failed, theme from the revert row.
    expect(jobs.get('rv')).toMatchObject({ merged: false, failed: true, theme: 'checks' });
    expect(jobs.get('rs')).toMatchObject({ merged: false, failed: true, theme: 'checks' });
    expect(jobs.get('rt')).toMatchObject({ merged: false, failed: true, theme: 'checks' });
    // Reverts stamped before the merge, explicit reverted:false and unverdicted markers change nothing.
    for (const id of ['rl', 'rs2', 'ok']) expect(jobs.get(id)?.merged).toBe(true);
    expect(jobs.has('ghost')).toBe(false);
    // The reverted merges feed the same failure clusters a REVERTED verdict would.
    expect(clusterFailures(jobs, null).reduce((n, c) => n + c.failures, 0)).toBe(3);
  });

  it('folds recorded red-master culprit merges as failed and keeps every unproven claim merged', () => {
    const jobs = foldOutcomes([BREAKAGE_LEDGER], NOW.getTime(), 7 * DAY, BREAKAGE_KEYS);
    expect(jobs.size).toBe(8);
    // The culprit merges flip to failed under the checks theme — the
    // incident is default-branch check breakage — keeping engine, tier
    // and the merge's own stamp.
    expect(jobs.get('bk')).toMatchObject({ merged: false, failed: true, theme: 'checks', engine: 'claude-cli', tier: 'work', at: Date.parse(at(2)) });
    expect(jobs.get('bl')).toMatchObject({ merged: false, failed: true, theme: 'checks', engine: 'codex', tier: 'fix' });
    // A PR the journal never recorded, a contested claim, a verdict naming
    // two PRs and a verdict naming none all stay merged — the same
    // unambiguous-claim rule the sibling outcome folds apply.
    for (const id of ['bm', 'bc1', 'bt', 'bn']) expect(jobs.get(id)?.merged).toBe(true);
    // An already-failed job keeps its own theme; the join touches merges only.
    expect(jobs.get('bf')).toMatchObject({ failed: true, theme: 'timeout' });
    // Inline revert evidence wins over the standing set: the merge already
    // flipped and keeps the revert row's theme, not the breakage read.
    expect(jobs.get('br')).toMatchObject({ merged: false, failed: true, theme: 'timeout' });
    // The flipped merges cluster like any other failure evidence.
    expect(clusterFailures(jobs, null).reduce((n, c) => n + c.failures, 0)).toBe(4);
    expect(clusterFailures(jobs, null).find((c) => c.key === 'claude-cli/work/checks')?.failures).toBe(1);
  });

  it('changes nothing when the breakage set is absent, empty, null or unmatched', () => {
    for (const keys of [undefined, null, new Set<string>()]) {
      const jobs = foldOutcomes([BREAKAGE_LEDGER], NOW.getTime(), 7 * DAY, keys);
      expect(jobs.get('bk')?.merged).toBe(true);
      expect(jobs.get('bl')?.merged).toBe(true);
    }
    const jobs = foldOutcomes([BREAKAGE_LEDGER], NOW.getTime(), 7 * DAY, new Set(['ashlrai/phantom#999']));
    expect(jobs.get('bk')?.merged).toBe(true);
    expect(jobs.get('bl')?.merged).toBe(true);
  });

  it('folds standing revert-set members as failed on merged jobs only', () => {
    const jobs = foldOutcomes([REVERT_STANDING_LEDGER], NOW.getTime(), 7 * DAY, null, null, null, null, REVERT_KEYS);
    expect(jobs.size).toBe(8);
    // The reverted merges flip to failed under the checks theme — recorded
    // evidence the merge failed verification downstream, the same theme the
    // fold's own 'reverted' fallback produces — keeping engine, tier and
    // the merge's own stamp.
    expect(jobs.get('rk')).toMatchObject({ merged: false, failed: true, theme: 'checks', engine: 'claude-cli', tier: 'work', at: Date.parse(at(2)) });
    expect(jobs.get('rl')).toMatchObject({ merged: false, failed: true, theme: 'checks', engine: 'codex', tier: 'fix' });
    // A PR the revert sets never recorded, a contested claim, a verdict
    // naming two PRs and a verdict naming none all stay merged — the same
    // unambiguous-claim rule the sibling outcome folds apply.
    for (const id of ['rm', 'rc1', 'rt', 'rn']) expect(jobs.get(id)?.merged).toBe(true);
    // An already-failed job keeps its own theme; the join touches merges only.
    expect(jobs.get('rf')).toMatchObject({ failed: true, theme: 'timeout' });
    // Inline revert evidence wins over the standing set: the merge already
    // flipped and keeps the revert row's theme, not the standing read.
    expect(jobs.get('rr')).toMatchObject({ merged: false, failed: true, theme: 'timeout' });
    // The flipped merges cluster like any other failure evidence.
    expect(clusterFailures(jobs, null).reduce((n, c) => n + c.failures, 0)).toBe(4);
    expect(clusterFailures(jobs, null).find((c) => c.key === 'claude-cli/work/checks')?.failures).toBe(1);
  });

  it('changes nothing when the revert set is absent, empty, null or unmatched', () => {
    for (const keys of [undefined, null, new Set<string>()]) {
      const jobs = foldOutcomes([REVERT_STANDING_LEDGER], NOW.getTime(), 7 * DAY, null, null, null, null, keys);
      expect(jobs.get('rk')?.merged).toBe(true);
      expect(jobs.get('rl')?.merged).toBe(true);
    }
    const jobs = foldOutcomes([REVERT_STANDING_LEDGER], NOW.getTime(), 7 * DAY, null, null, null, null, new Set(['ashlrai/phantom#999']));
    expect(jobs.get('rk')?.merged).toBe(true);
    expect(jobs.get('rl')?.merged).toBe(true);
  });

  it('folds recorded review rejects as the review theme on unmerged-close failures only', () => {
    const jobs = foldOutcomes([REVIEW_JOBS], NOW.getTime(), 7 * DAY, null, REVIEW_REJECTS);
    expect(jobs.size).toBe(9);
    // The bare close whose claimed PR's newest verdict is a dated reject
    // themes 'review' — the failure mode the review overlay addresses.
    expect(jobs.get('rv1')).toMatchObject({ failed: true, merged: false, theme: 'review', engine: 'claude-cli', tier: 'work', unmergedClose: true });
    // A recorded cause on the close row always wins over joined evidence.
    expect(jobs.get('rv2')).toMatchObject({ failed: true, theme: 'checks' });
    // A reject stamped after the close cannot have caused it.
    expect(jobs.get('rv3')).toMatchObject({ failed: true, theme: 'other' });
    // A merged PR is not a failure, whatever its review history.
    expect(jobs.get('rv4')?.merged).toBe(true);
    // A non-close failure keeps its recorded theme: the verdict is PR
    // evidence, never the cause of the timeout.
    expect(jobs.get('rv5')).toMatchObject({ failed: true, theme: 'timeout' });
    // A close whose PR was never rejected, a contested claim, a verdict
    // naming two PRs and a foreign claim all stay 'other'.
    for (const id of ['rv6', 'rv7', 'rv9', 'rv10']) expect(jobs.get(id)).toMatchObject({ failed: true, theme: 'other' });
    // Publish-only claimants mint no job fact of their own.
    expect(jobs.has('rv8')).toBe(false);
    expect(jobs.has('rv11')).toBe(false);
    // The review-bounce failures cluster under their own theme.
    expect(clusterFailures(jobs, null).find((c) => c.key === 'claude-cli/work/review')?.failures).toBe(1);
  });

  it('changes nothing when the reject map is absent, empty, null or unmatched', () => {
    for (const rejects of [undefined, null, new Map<string, number>()]) {
      const jobs = foldOutcomes([REVIEW_JOBS], NOW.getTime(), 7 * DAY, null, rejects);
      expect(jobs.get('rv1')?.theme).toBe('other');
    }
    const jobs = foldOutcomes([REVIEW_JOBS], NOW.getTime(), 7 * DAY, null, new Map([['ashlrai/phantom#999', Date.parse(at(2))]]));
    expect(jobs.get('rv1')?.theme).toBe('other');
  });

  it('folds recorded merge-queue check failures as the checks theme on unmerged-close failures only', () => {
    // ck12's PR carries a dated review reject too — the review join runs
    // first and claims 'review', so check evidence never overrides it.
    const rejects = new Map([['ashlrai/phantom#212', Date.parse(at(2))]]);
    const jobs = foldOutcomes([CHECK_JOBS], NOW.getTime(), 7 * DAY, null, rejects, CHECK_KEYS);
    expect(jobs.size).toBe(10);
    // The bare close and the bare reject whose claimed PRs recorded a
    // check_observed failure theme 'checks' — the failure mode the checks
    // overlay addresses.
    expect(jobs.get('ck1')).toMatchObject({ failed: true, merged: false, theme: 'checks', engine: 'claude-cli', tier: 'work', unmergedClose: true });
    expect(jobs.get('ck2')).toMatchObject({ failed: true, merged: false, theme: 'checks', engine: 'codex', tier: 'fix', unmergedClose: true });
    // A merged PR is not a failure, whatever its check history.
    expect(jobs.get('ck4')?.merged).toBe(true);
    // A non-close failure keeps its recorded theme: the check verdict is
    // PR evidence, never the cause of the timeout.
    expect(jobs.get('ck5')).toMatchObject({ failed: true, theme: 'timeout' });
    // A recorded review reject claims 'review' before check evidence joins.
    expect(jobs.get('ck12')).toMatchObject({ failed: true, theme: 'review' });
    // A close whose PR only ever passed or stayed pending, one the sampler
    // never saw, a contested claim, a verdict naming two PRs and a foreign
    // claim all stay 'other'.
    for (const id of ['ck3', 'ck6', 'ck7', 'ck9', 'ck10']) expect(jobs.get(id)).toMatchObject({ failed: true, theme: 'other' });
    // Publish-only claimants mint no job fact of their own.
    expect(jobs.has('ck8')).toBe(false);
    expect(jobs.has('ck11')).toBe(false);
    // The checks-bounce failures cluster under their own theme.
    expect(clusterFailures(jobs, null).find((c) => c.key === 'claude-cli/work/checks')?.failures).toBe(1);
    expect(clusterFailures(jobs, null).find((c) => c.key === 'codex/fix/checks')?.failures).toBe(1);
  });

  it('changes nothing when the check set is absent, empty, null or unmatched', () => {
    for (const keys of [undefined, null, new Set<string>()]) {
      const jobs = foldOutcomes([CHECK_JOBS], NOW.getTime(), 7 * DAY, null, null, keys);
      expect(jobs.get('ck1')?.theme).toBe('other');
      expect(jobs.get('ck2')?.theme).toBe('other');
    }
    const jobs = foldOutcomes([CHECK_JOBS], NOW.getTime(), 7 * DAY, null, null, new Set(['ashlrai/phantom#999']));
    expect(jobs.get('ck1')?.theme).toBe('other');
    expect(jobs.get('ck2')?.theme).toBe('other');
  });

  it('folds recorded empty tags as the capacity theme on generic empty failures only', () => {
    const jobs = foldOutcomes([EMPTY_TAG_JOBS], NOW.getTime(), 7 * DAY, null, null, null, null, null, EMPTY_TAGS);
    expect(jobs.size).toBe(8);
    // The recorded pool_cap tag names the quota wall a generic 'empty'
    // bucket cannot — both the EMPTY verdict row and the finish
    // receipt's empty verdict re-theme to 'capacity', the failure mode
    // the lambdaPressure routing patch addresses.
    expect(jobs.get('et1')).toMatchObject({ failed: true, merged: false, theme: 'capacity', engine: 'claude-cli', tier: 'work' });
    expect(jobs.get('et8')).toMatchObject({ failed: true, merged: false, theme: 'capacity', engine: 'claude-cli', tier: 'work' });
    // A recorded specific cause always wins: the timeout keeps its theme
    // and the unmerged close stays 'other' — the tag is episode evidence
    // beside them, never the cause.
    expect(jobs.get('et2')).toMatchObject({ failed: true, theme: 'timeout' });
    expect(jobs.get('et7')).toMatchObject({ failed: true, theme: 'other' });
    // Tags naming no theme-vocabulary cause and missing tags leave the
    // recorded 'empty' theme standing.
    for (const id of ['et3', 'et4', 'et5']) expect(jobs.get(id)).toMatchObject({ failed: true, theme: 'empty' });
    // A merged job keeps its merge — a stale tag is episode evidence.
    expect(jobs.get('et6')?.merged).toBe(true);
    // The re-themed failures cluster under capacity beside the untouched empties.
    const clusters = clusterFailures(jobs, null);
    expect(clusters.find((c) => c.key === 'claude-cli/work/capacity')?.failures).toBe(2);
    expect(clusters.find((c) => c.key === 'grok-cli/work/empty')?.failures).toBe(1);
  });

  it('changes nothing when the tag map is absent, empty, null or unmatched', () => {
    for (const tags of [undefined, null, new Map<string, string>()]) {
      const jobs = foldOutcomes([EMPTY_TAG_JOBS], NOW.getTime(), 7 * DAY, null, null, null, null, null, tags);
      expect(jobs.get('et1')?.theme).toBe('empty');
      expect(jobs.get('et8')?.theme).toBe('empty');
    }
    for (const tags of [new Map([['et1', 'unknown']]), new Map([['et9', 'pool_cap']])]) {
      const jobs = foldOutcomes([EMPTY_TAG_JOBS], NOW.getTime(), 7 * DAY, null, null, null, null, null, tags);
      expect(jobs.get('et1')?.theme).toBe('empty');
      expect(jobs.get('et8')?.theme).toBe('empty');
    }
  });

  it('folds the jobs ledger’s own provider-wall receipts as capacity on generic failures only', () => {
    const jobs = foldOutcomes([WALL_JOBS], NOW.getTime(), 7 * DAY);
    expect(jobs.size).toBe(9);
    // The recorded rate-limit advisory and confirmed holds name the
    // provider wall a generic 'other'/'empty' bucket cannot — both
    // re-theme to 'capacity', the failure mode the lambdaPressure
    // routing patch addresses.
    expect(jobs.get('w1')).toMatchObject({ failed: true, merged: false, theme: 'capacity', engine: 'claude-cli', tier: 'work' });
    expect(jobs.get('w2')).toMatchObject({ failed: true, merged: false, theme: 'capacity', engine: 'codex', tier: 'fix' });
    expect(jobs.get('w3')).toMatchObject({ failed: true, merged: false, theme: 'capacity', engine: 'devin-cli', tier: 'work' });
    // A recorded specific cause always wins: the timeout keeps its theme
    // — wall evidence beside it is episode evidence, never the cause.
    expect(jobs.get('w4')).toMatchObject({ failed: true, theme: 'timeout' });
    // A merged job keeps its merge — a stale wall is episode evidence.
    expect(jobs.get('w5')?.merged).toBe(true);
    // The pending-job quota verdict, the scan-time pool detection and
    // the off-contract receipts never join — 'other' stands.
    for (const id of ['w6', 'w7', 'w8']) expect(jobs.get(id)).toMatchObject({ failed: true, theme: 'other' });
    // A publish-gate denial is the job's terminal record — minted after
    // the wall pass, it keeps its own class theme.
    expect(jobs.get('w10')).toMatchObject({ failed: true, theme: 'other', engine: 'claude-cli', tier: 'unknown' });
    // A wall receipt alone mints no job fact.
    expect(jobs.has('w9')).toBe(false);
    // The re-themed failures cluster under capacity beside the untouched causes.
    const clusters = clusterFailures(jobs, null);
    expect(clusters.find((c) => c.key === 'claude-cli/work/capacity')?.failures).toBe(1);
    expect(clusters.find((c) => c.key === 'codex/fix/capacity')?.failures).toBe(1);
    expect(clusters.find((c) => c.key === 'devin-cli/work/capacity')?.failures).toBe(1);
    expect(clusters.find((c) => c.key === 'grok-cli/work/timeout')?.failures).toBe(1);
  });

  it('maps recorded merge-decision actions and codes to the themes they evidence', () => {
    // A reject action's review and semantic reason codes are review-bounce evidence.
    expect(crossReviewDecisionTheme('reject', ['verdict-reject'])).toBe('review');
    expect(crossReviewDecisionTheme('reject', ['verdict-reject', 'review:findings'])).toBe('review');
    expect(crossReviewDecisionTheme('reject', ['tier1-semantic-reject', 'semantic:untested-behavior'])).toBe('review');
    // Its tier1 failure codes are deterministic verification evidence — checks, not review.
    expect(crossReviewDecisionTheme('reject', ['tier1-failed', 'test-tamper'])).toBe('checks');
    expect(crossReviewDecisionTheme('reject', ['tier1-failed', 'regression-too-large'])).toBe('checks');
    expect(crossReviewDecisionTheme('reject', ['tier1-failed', 'regression-tests-shrink'])).toBe('checks');
    expect(crossReviewDecisionTheme('reject', ['tier1-failed', 'regression-untested'])).toBe('checks');
    // A hold action's checks-gate codes are recorded CI-gate evidence.
    for (const code of ['checks-unreadable', 'checks-stale', 'checks-missing', 'checks-not-successful', 'tier1-full-ci-missing']) {
      expect(crossReviewDecisionTheme('hold', [code])).toBe('checks');
    }
    // Pipeline and reviewer-infrastructure states never name the producer's failure.
    expect(crossReviewDecisionTheme('hold', ['kill-switch'])).toBeNull();
    expect(crossReviewDecisionTheme('hold', ['paused'])).toBeNull();
    expect(crossReviewDecisionTheme('hold', ['invalid-current-head'])).toBeNull();
    expect(crossReviewDecisionTheme('hold', ['review-failed'])).toBeNull();
    expect(crossReviewDecisionTheme('hold', ['tier1-no-reviewer'])).toBeNull();
    expect(crossReviewDecisionTheme('re-review', ['no-review'])).toBeNull();
    expect(crossReviewDecisionTheme('re-review', ['head-moved'])).toBeNull();
    expect(crossReviewDecisionTheme('re-review', ['tier1-review-missing'])).toBeNull();
    expect(crossReviewDecisionTheme('escalate', ['repo-not-allowed'])).toBeNull();
    expect(crossReviewDecisionTheme('escalate', ['review-failed'])).toBeNull();
    expect(crossReviewDecisionTheme('escalate', ['tier1-floor', 'floor-scan'])).toBeNull();
    expect(crossReviewDecisionTheme('enable-auto-merge', ['verdict-approve'])).toBeNull();
    expect(crossReviewDecisionTheme('reject', ['verdict-approve'])).toBeNull();
    expect(crossReviewDecisionTheme('reject', [])).toBeNull();
  });

  it('folds recorded merge decisions as review/checks themes on unmerged-close failures only', () => {
    // dm12's PR carries a dated review reject too — the review join runs
    // first and claims 'review', so decision evidence never overrides it.
    const rejects = new Map([['ashlrai/phantom#312', Date.parse(at(2))]]);
    const jobs = foldOutcomes([DECISION_JOBS], NOW.getTime(), 7 * DAY, null, rejects, null, DECISION_THEMES);
    expect(jobs.size).toBe(10);
    // The bare closes whose claimed PRs' standing decisions carry mapped
    // themes read them — semantic/tier1 rejects as 'review', tier1
    // failures and checks-gate holds as 'checks'.
    expect(jobs.get('dm1')).toMatchObject({ failed: true, merged: false, theme: 'review', engine: 'claude-cli', tier: 'work', unmergedClose: true });
    expect(jobs.get('dm2')).toMatchObject({ failed: true, merged: false, theme: 'checks', engine: 'codex', tier: 'fix', unmergedClose: true });
    expect(jobs.get('dm3')).toMatchObject({ failed: true, merged: false, theme: 'checks', engine: 'grok-cli', tier: 'work', unmergedClose: true });
    // A decision stamped after the close cannot have caused it.
    expect(jobs.get('dm4')).toMatchObject({ failed: true, theme: 'other' });
    // A merged PR is not a failure, whatever its decision history.
    expect(jobs.get('dm5')?.merged).toBe(true);
    // A non-close failure keeps its recorded theme: the decision is PR
    // evidence, never the cause of the timeout.
    expect(jobs.get('dm6')).toMatchObject({ failed: true, theme: 'timeout' });
    // A recorded review reject claims 'review' before decision evidence joins.
    expect(jobs.get('dm12')).toMatchObject({ failed: true, theme: 'review' });
    // A contested claim, a verdict naming two PRs and a foreign claim all stay 'other'.
    for (const id of ['dm7', 'dm9', 'dm10']) expect(jobs.get(id)).toMatchObject({ failed: true, theme: 'other' });
    // Publish-only claimants mint no job fact of their own.
    expect(jobs.has('dm8')).toBe(false);
    expect(jobs.has('dm11')).toBe(false);
    // The decision themes cluster under their own keys like any other evidence.
    expect(clusterFailures(jobs, null).find((c) => c.key === 'claude-cli/work/review')?.failures).toBe(1);
    expect(clusterFailures(jobs, null).find((c) => c.key === 'codex/fix/checks')?.failures).toBe(1);
    expect(clusterFailures(jobs, null).find((c) => c.key === 'grok-cli/work/checks')?.failures).toBe(1);
  });

  it('changes nothing when the decision map is absent, empty, null or unmatched', () => {
    for (const decisions of [undefined, null, new Map<string, ReviewDecisionTheme>()]) {
      const jobs = foldOutcomes([DECISION_JOBS], NOW.getTime(), 7 * DAY, null, null, null, decisions);
      expect(jobs.get('dm1')?.theme).toBe('other');
      expect(jobs.get('dm2')?.theme).toBe('other');
      expect(jobs.get('dm3')?.theme).toBe('other');
    }
    const jobs = foldOutcomes([DECISION_JOBS], NOW.getTime(), 7 * DAY, null, null, null, new Map([['ashlrai/phantom#999', { at: Date.parse(at(2)), theme: 'review' as const }]]));
    expect(jobs.get('dm1')?.theme).toBe('other');
    expect(jobs.get('dm2')?.theme).toBe('other');
    expect(jobs.get('dm3')?.theme).toBe('other');
  });

  it('folds recorded merge-queue blocker stages as review/checks themes on unmerged-close failures only', () => {
    const jobs = foldOutcomes([STAGE_JOBS], NOW.getTime(), 7 * DAY, null, null, null, null, null, null, STAGE_THEMES);
    expect(jobs.size).toBe(13);
    // The bare close and bare reject whose claimed PRs' standing stages
    // carry mapped themes read them — a review block as 'review', a
    // conflict and required-checks evidence as 'checks'.
    expect(jobs.get('sq1')).toMatchObject({ failed: true, merged: false, theme: 'review', engine: 'claude-cli', tier: 'work', unmergedClose: true });
    expect(jobs.get('sq2')).toMatchObject({ failed: true, merged: false, theme: 'checks', engine: 'codex', tier: 'fix', unmergedClose: true });
    expect(jobs.get('sq3')).toMatchObject({ failed: true, merged: false, theme: 'checks', engine: 'grok-cli', tier: 'work', unmergedClose: true });
    expect(jobs.get('sq4')).toMatchObject({ failed: true, merged: false, theme: 'checks', engine: 'devin-cli', tier: 'work', unmergedClose: true });
    // Unmapped stages (queue/other), a cleared block, a stage that began
    // after the close, withheld evidence, a contested claim and
    // off-contract rows all stay 'other'.
    for (const id of ['sq5', 'sq6', 'sq7', 'sq8', 'sq9', 'sq11', 'sq14']) {
      expect(jobs.get(id)).toMatchObject({ failed: true, theme: 'other' });
    }
    // A merged PR is not a failure, whatever its queue history; a
    // non-close failure keeps its recorded theme — the stage is PR
    // evidence, never the cause of the timeout.
    expect(jobs.get('sq10')?.merged).toBe(true);
    expect(jobs.get('sq13')).toMatchObject({ failed: true, theme: 'timeout' });
    // Publish-only claimants mint no job fact of their own.
    expect(jobs.has('sq12')).toBe(false);
    // The stage themes cluster under their own keys like any other evidence.
    expect(clusterFailures(jobs, null).find((c) => c.key === 'claude-cli/work/review')?.failures).toBe(1);
    expect(clusterFailures(jobs, null).find((c) => c.key === 'codex/fix/checks')?.failures).toBe(1);
    expect(clusterFailures(jobs, null).find((c) => c.key === 'grok-cli/work/checks')?.failures).toBe(1);
  });

  it('lets recorded check failures claim checks before the standing stage joins', () => {
    // sq1's PR recorded both a check_observed failure and a review block —
    // the check-failure join runs first and claims 'checks', so the
    // stage's 'review' theme never overrides recorded check evidence.
    const checkKeys = new Set(['ashlrai/phantom#401']);
    const jobs = foldOutcomes([STAGE_JOBS], NOW.getTime(), 7 * DAY, null, null, checkKeys, null, null, null, STAGE_THEMES);
    expect(jobs.get('sq1')).toMatchObject({ failed: true, theme: 'checks' });
    expect(jobs.get('sq2')).toMatchObject({ failed: true, theme: 'checks' });
  });

  it('changes nothing when the stage map is absent, empty, null or unmatched', () => {
    for (const stages of [undefined, null, new Map<string, MergeQueueStageTheme>()]) {
      const jobs = foldOutcomes([STAGE_JOBS], NOW.getTime(), 7 * DAY, null, null, null, null, null, null, stages);
      expect(jobs.get('sq1')?.theme).toBe('other');
      expect(jobs.get('sq2')?.theme).toBe('other');
      expect(jobs.get('sq3')?.theme).toBe('other');
    }
    const jobs = foldOutcomes([STAGE_JOBS], NOW.getTime(), 7 * DAY, null, null, null, null, null, null, new Map([['ashlrai/phantom#999', { at: Date.parse(at(2)), theme: 'review' as const }]]));
    expect(jobs.get('sq1')?.theme).toBe('other');
    expect(jobs.get('sq2')?.theme).toBe('other');
  });

  it('ignores machinery-ledger rows the sibling jobs-ledger folds exclude', () => {
    const machinery = [
      // Node-runner finish receipts land in jobs.jsonl with outcome:'failed' — a different subsystem, never a fleet job.
      JSON.stringify({ schema: 'phm-node-runner.v1', event: 'finish', job: 'node-job-1:tok', jobId: 'node-job-1', ts: at(1), outcome: 'failed' }),
      // Session-pool rows are session infrastructure; the logical job's own dispatch rows carry its outcome.
      JSON.stringify({ schema: 'fleet.session-pool.v1', event: 'finish', sessionId: 'pool-1', job: 'pool-1:3', jobId: 'RQ-REAL-9', ts: at(1), outcome: 'lease-expiry' }),
      // A declined launch receipt never ran.
      JSON.stringify({ job: 'declined-1', lane: 'claude', outcome: 'FAILED', launched: false, ts: at(1) }),
      // The RQ-BATCH session wrapper is infrastructure; its members keep their own job ids.
      JSON.stringify({ job: 'RQ-BATCH-ABC', lane: 'claude', outcome: 'FAILED', ts: at(1) }),
    ].join('\n');
    const member = JSON.stringify({ job: 'RQ-MEMBER-1', batch: 'RQ-BATCH-ABC', lane: 'claude', outcome: 'MERGED', ts: at(1) });
    const jobs = foldOutcomes([machinery, member], NOW.getTime(), 7 * DAY);
    expect(jobs.size).toBe(1);
    expect(jobs.get('RQ-MEMBER-1')).toMatchObject({ merged: true });
  });

  it('never lets a batch member\'s task_outcome word mint a job verdict', () => {
    const member = (job: string, word: string, daysAgo = 1) =>
      JSON.stringify({ event: 'task_outcome', job, batch: 'RQ-BATCH-ABC', lane: 'claude', repo: 'o/r', outcome: word, reason: 'bridge notes verdict', ts: at(daysAgo) });
    const jobs = foldOutcomes([[
      // Every closed word is bookkeeping: the requeue words send the line
      // back to ready.tsv and done/skipped hand the member to its own
      // publish — 'failed' included, so none mints a terminal job state.
      member('RQ-T1', 'failed'),
      member('RQ-T2', 'deferred'),
      member('RQ-T3', 'unreported'),
      member('RQ-T4', 'done'),
      member('RQ-T5', 'skipped'),
      // The member's own terminal rows still fold: an older session word
      // never masks a newer real failure, and a merge stays final.
      member('RQ-T6', 'failed', 2),
      JSON.stringify({ job: 'RQ-T6', lane: 'claude', outcome: 'FAILED', reason: 'timed out', ts: at(1) }),
      member('RQ-T7', 'failed', 2),
      JSON.stringify({ job: 'RQ-T7', lane: 'claude', outcome: 'MERGED', ts: at(0.5) }),
    ].join('\n')], NOW.getTime(), 7 * DAY);
    for (const id of ['RQ-T1', 'RQ-T2', 'RQ-T3', 'RQ-T4', 'RQ-T5']) {
      expect(jobs.has(id)).toBe(false);
    }
    expect(jobs.get('RQ-T6')).toMatchObject({ failed: true, theme: 'timeout' });
    expect(jobs.get('RQ-T7')?.merged).toBe(true);
  });

  it('emits one synthetic timeout row per reap-timeout kill verdict and skips every other shape', () => {
    expect(dispatchEventOutcomeRows(null)).toBeNull();
    expect(dispatchEventOutcomeRows('')).toBeNull();
    expect(dispatchEventOutcomeRows('not a log line\n2026-11-27 09:00:00 LAUNCH RQ-X lane=codex')).toBeNull();
    const rows = (dispatchEventOutcomeRows(EVENT_LOG) ?? '').split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(rows).toHaveLength(4);
    expect(rows[0]).toMatchObject({ job: 'RQ-T1', lane: 'codex', state: 'TIMEOUT', reason: 'reap_timeout' });
    expect(typeof rows[0]!['ts']).toBe('string');
  });

  it('folds kill verdicts as timeout failures with lane attribution inside the window', () => {
    const jobs = foldOutcomes([dispatchEventOutcomeRows(EVENT_LOG)], NOW.getTime(), 7 * DAY);
    expect(jobs.size).toBe(4);
    expect(jobs.get('RQ-T1')).toMatchObject({ failed: true, merged: false, theme: 'timeout', engine: 'codex', tier: 'unknown' });
    expect(jobs.get('RQ-T2')).toMatchObject({ engine: 'claude-cli', theme: 'timeout' });
    expect(jobs.get('RQ-T3')).toMatchObject({ engine: null });
    expect(jobs.get('RQ-T4')).toMatchObject({ engine: 'grok-cli' });
    for (const id of ['RQ-T5', 'RQ-N1', 'RQ-N2', 'RQ-N3', 'RQ-N4', 'RQ-N5', 'RQ-N6', 'RQ-N7', 'RQ-N8', 'RQ-B1', 'RQ-B2', 'RQ-B3']) {
      expect(jobs.has(id)).toBe(false);
    }
  });

  it('keeps kill verdicts inside the same newest-wins and window rules as ledger rows', () => {
    const kill = (job: string, iso: string) => dispatchEventOutcomeRows(`[${iso}] REAP TIMEOUT ${job} lane=codex age=1s limit=1s`);
    // A merge stamped after the kill is the job's final state.
    const merged = foldOutcomes([
      kill('RQ-M1', '2026-11-25T00:00:00Z'),
      JSON.stringify({ job: 'RQ-M1', lane: 'codex', outcome: 'MERGED', ts: at(1) }),
    ], NOW.getTime(), 7 * DAY);
    expect(merged.get('RQ-M1')?.merged).toBe(true);
    // A kill stamped after the merge is the newer fact and reads failed.
    const killed = foldOutcomes([
      kill('RQ-M2', '2026-11-27T11:00:00Z'),
      JSON.stringify({ job: 'RQ-M2', lane: 'codex', outcome: 'MERGED', ts: at(2) }),
    ], NOW.getTime(), 7 * DAY);
    expect(killed.get('RQ-M2')).toMatchObject({ merged: false, failed: true, theme: 'timeout' });
    // Kills outside the window — stale or future — never count.
    const stale = foldOutcomes([
      kill('RQ-OLD', '2026-10-01T00:00:00Z'),
      kill('RQ-FUT', '2026-11-28T00:00:00Z'),
    ], NOW.getTime(), 7 * DAY);
    expect(stale.size).toBe(0);
  });

  it('joins kill-verdict tier and unknown lanes from the jobs ledger evidence', () => {
    // The verdict names the lane that timed out but never a tier, and a
    // lane=? verdict names no lane — the kill's finish row can age out of
    // the retained tail while its launch rows stay inside the window. The
    // job's newest stamped jobs.jsonl row supplies both, the same join the
    // reaper journals make; a verdict lane always wins over the ledger's.
    const jobsLedger = [
      JSON.stringify({ event: 'launch', job: 'RQ-T1', lane: 'codex', tier: 'work', ts: at(5) }),
      JSON.stringify({ event: 'launch', job: 'RQ-T2', lane: 'claude', tier: 'fix', ts: at(5) }),
      JSON.stringify({ event: 'launch', job: 'RQ-T3', lane: 'grok', tier: 'small', ts: at(5) }),
      JSON.stringify({ event: 'launch', job: 'RQ-T4', lane: 'devin', tier: 'work', ts: at(5) }),
      // Excluded row kinds never attribute: a declined launch and
      // task_outcome bookkeeping.
      JSON.stringify({ event: 'launch', job: 'RQ-T5', lane: 'claude', tier: 'work', launched: false, ts: at(1) }),
      JSON.stringify({ event: 'task_outcome', job: 'RQ-T6', lane: 'claude', outcome: 'failed', ts: at(1) }),
    ].join('\n');
    const kills = [
      '[2026-11-25T09:00:00Z] REAP TIMEOUT RQ-T1 lane=codex age=1s limit=1s',
      '[2026-11-25T09:00:00Z] REAP TIMEOUT RQ-T2 lane=claude age=1s limit=1s',
      '[2026-11-25T09:00:00Z] REAP TIMEOUT RQ-T3 lane=? age=1s limit=1s',
      '[2026-11-25T09:00:00Z] REAP TIMEOUT RQ-T4 lane=grok age=1s limit=1s',
      '[2026-11-25T09:00:00Z] REAP TIMEOUT RQ-T5 lane=claude age=1s limit=1s',
      '[2026-11-25T09:00:00Z] REAP TIMEOUT RQ-T6 lane=claude age=1s limit=1s',
    ].join('\n');
    const rows = (dispatchEventOutcomeRows(kills, jobsLedger, NOW.getTime()) ?? '')
      .split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    const byJob = new Map(rows.map((r) => [r['job'], r]));
    expect(byJob.get('RQ-T1')).toMatchObject({ lane: 'codex', tier: 'work' });
    expect(byJob.get('RQ-T2')).toMatchObject({ lane: 'claude', tier: 'fix' });
    // A '?' verdict lane fills from the ledger; a named verdict lane wins.
    expect(byJob.get('RQ-T3')).toMatchObject({ lane: 'grok', tier: 'small' });
    expect(byJob.get('RQ-T4')).toMatchObject({ lane: 'grok', tier: 'work' });
    // Declined launches and task_outcome rows never attribute tier.
    expect(byJob.get('RQ-T5')).toMatchObject({ lane: 'claude' });
    expect(byJob.get('RQ-T5')).not.toHaveProperty('tier');
    expect(byJob.get('RQ-T6')).not.toHaveProperty('tier');
    // Without jobsText the rows are the verdict-only fold, tier absent.
    const bare = (dispatchEventOutcomeRows(kills) ?? '').split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(bare.find((r) => r['job'] === 'RQ-T1')).not.toHaveProperty('tier');

    const jobs = foldOutcomes(
      [jobsLedger, dispatchEventOutcomeRows(kills, jobsLedger, NOW.getTime())],
      NOW.getTime(), 7 * DAY,
    );
    expect(jobs.get('RQ-T1')).toMatchObject({ failed: true, theme: 'timeout', engine: 'codex', tier: 'work' });
    expect(jobs.get('RQ-T2')).toMatchObject({ failed: true, theme: 'timeout', engine: 'claude-cli', tier: 'fix' });
    expect(jobs.get('RQ-T3')).toMatchObject({ failed: true, theme: 'timeout', engine: 'grok-cli', tier: 'small' });
    expect(jobs.get('RQ-T4')).toMatchObject({ failed: true, theme: 'timeout', engine: 'grok-cli', tier: 'work' });
    expect(jobs.get('RQ-T5')).toMatchObject({ failed: true, engine: 'claude-cli', tier: 'unknown' });
    expect(jobs.get('RQ-T6')).toMatchObject({ failed: true, engine: 'claude-cli', tier: 'unknown' });
  });

  it('folds dispatchd finish receipts as failures on their recorded evidence', () => {
    const finish = (job: string, fields: Record<string, unknown>) =>
      JSON.stringify({ event: 'finish', job, lane: 'codex', ts: at(1), ...fields });
    const jobs = foldOutcomes([[
      // A diff-producing run that exited nonzero: the solo job's only terminal
      // record — no state row ever follows a no-PR failure.
      finish('RQ-F1', { exit_code: 1, empty: false, diff_files: 3 }),
      // A recorded pool error is failure evidence even on a clean exit.
      finish('RQ-F2', { exit_code: 0, empty: false, pool_error: 'rate-limit' }),
      // The watchdog's 124 themes timeout, matching dispatchd's launch_timeout label.
      finish('RQ-F3', { exit_code: 124, empty: false }),
      // A devin classified cause with no other label still counts.
      finish('RQ-F4', { exit_code: -9, empty: false, failure_class: 'failed_with_work' }),
      // Clean finishes stay in flight: exit 0, a diff, no failure fields.
      finish('RQ-OK1', { exit_code: 0, empty: false, diff_files: 2, pool_error: null, failure_reason: null }),
      // The producer's no_diff verdict — recorded empty_class, or re-derived
      // from a clean exit-0 with no pool error on a pre-field row — is the
      // legitimate no-op classify_empty calls "never a failure": it folds
      // to nothing rather than minting an empty-theme failure.
      finish('RQ-N1', { exit_code: 0, empty: true, empty_class: 'no_diff' }),
      finish('RQ-N2', { exit_code: 0, empty: true }),
      // An empty finish that cannot prove the no-op — no exit status, a
      // recorded 'unknown', or a pool error — still reads failed.
      finish('RQ-E1', { empty: true }),
      finish('RQ-E2', { exit_code: 0, empty: true, empty_class: 'unknown' }),
      finish('RQ-E3', { empty: true, pool_error: 'rate-limit' }),
      // A no_diff label never hides contradictory failure evidence on the row.
      finish('RQ-E4', { exit_code: 1, empty: true, empty_class: 'no_diff' }),
    ].join('\n')], NOW.getTime(), 7 * DAY);
    expect(jobs.get('RQ-F1')).toMatchObject({ failed: true, merged: false, theme: 'other', engine: 'codex' });
    expect(jobs.get('RQ-F2')).toMatchObject({ failed: true, theme: 'capacity' });
    expect(jobs.get('RQ-F3')).toMatchObject({ failed: true, theme: 'timeout' });
    expect(jobs.get('RQ-F4')).toMatchObject({ failed: true, theme: 'other' });
    expect(jobs.has('RQ-OK1')).toBe(false);
    expect(jobs.has('RQ-N1')).toBe(false);
    expect(jobs.has('RQ-N2')).toBe(false);
    // An empty finish that cannot prove the no-op stays the empty theme, not a guess.
    expect(jobs.get('RQ-E1')).toMatchObject({ failed: true, theme: 'empty' });
    expect(jobs.get('RQ-E2')).toMatchObject({ failed: true, theme: 'empty' });
    expect(jobs.get('RQ-E3')).toMatchObject({ failed: true, theme: 'capacity' });
    expect(jobs.get('RQ-E4')).toMatchObject({ failed: true, theme: 'empty' });
    // A proven no-op is not failure evidence: it neither clusters nor
    // erases an earlier recorded failure for the same job.
    const resolved = foldOutcomes([[
      finish('RQ-R1', { exit_code: 1, empty: false, ts: at(2) }),
      finish('RQ-R1', { exit_code: 0, empty: true, empty_class: 'no_diff', ts: at(1) }),
    ].join('\n')], NOW.getTime(), 7 * DAY);
    expect(resolved.get('RQ-R1')).toMatchObject({ failed: true });
    // A later merge is the final state over an earlier finish failure.
    const merged = foldOutcomes([[
      finish('RQ-M1', { exit_code: 1, empty: false }),
      JSON.stringify({ job: 'RQ-M1', lane: 'codex', outcome: 'MERGED', ts: at(0.5) }),
    ].join('\n')], NOW.getTime(), 7 * DAY);
    expect(merged.get('RQ-M1')?.merged).toBe(true);
  });

  it('folds launch_failed give_up receipts as terminal failures and keeps transient launch rows out', () => {
    const launch = (job: string, fields: Record<string, unknown>, daysAgo = 1) =>
      JSON.stringify({ event: 'launch_failed', job, lane: 'codex', ts: at(daysAgo), ...fields });
    const jobs = foldOutcomes([[
      // Budget spent or permanent: the ready line dropped and no finish or
      // publish ever follows — the solo job's only terminal record.
      launch('RQ-L1', { reason: 'provider_unavailable', class: 'permanent', action: 'give_up', attempt: 1, max_attempts: 3 }),
      // A retryable reason still gives up once the bounded attempt budget is spent.
      launch('RQ-L2', { reason: 'resource_exhausted', class: 'retryable', action: 'give_up', attempt: 3, max_attempts: 3 }),
      launch('RQ-L3', { reason: 'launch_timeout', class: 'retryable', action: 'give_up', attempt: 3, max_attempts: 3 }),
      launch('RQ-L4', { reason: 'local_backend_unavailable', class: 'retryable', action: 'give_up', attempt: 3, max_attempts: 3, lane: 'local' }),
      launch('RQ-L5', { reason: 'authentication', class: 'permanent', action: 'give_up', attempt: 1, max_attempts: 3 }),
      // Transient backoff requeues the job — still in flight, never a verdict.
      launch('RQ-R1', { reason: 'provider_unavailable', class: 'retryable', action: 'retry', attempt: 1, max_attempts: 3, retry_at: 123 }),
      // A receipt with no action cannot prove the give-up verdict.
      launch('RQ-R2', { reason: 'provider_unavailable', class: 'retryable', attempt: 1 }),
      // launch_terminal fires on deferrals, skips and spawn failures beside
      // the classified receipt — queue machinery, never a verdict.
      JSON.stringify({ event: 'launch_terminal', job: 'RQ-T1', lane: 'codex', reason: 'launcher-exited', ts: at(1) }),
      // A merge stamped after the give-up is the job's final state.
      launch('RQ-M1', { reason: 'provider_unavailable', action: 'give_up', attempt: 3 }, 2),
      JSON.stringify({ job: 'RQ-M1', lane: 'codex', outcome: 'MERGED', ts: at(1) }),
      // And a merge is final over a newer give-up receipt.
      JSON.stringify({ job: 'RQ-M2', lane: 'codex', outcome: 'MERGED', ts: at(3) }),
      launch('RQ-M2', { reason: 'launch_interrupted', action: 'give_up', attempt: 3 }, 1),
      // A give_up outside the window stays out.
      launch('RQ-OLD', { reason: 'provider_unavailable', action: 'give_up', attempt: 3 }, 9),
    ].join('\n')], NOW.getTime(), 7 * DAY);
    // The closed launch_precheck reason vocabulary themes capacity causes
    // onto the patch that weighs them; the rest fall back to the free-text read.
    expect(jobs.get('RQ-L1')).toMatchObject({ failed: true, merged: false, theme: 'capacity', engine: 'codex', tier: 'unknown' });
    expect(jobs.get('RQ-L2')).toMatchObject({ failed: true, theme: 'capacity' });
    expect(jobs.get('RQ-L3')).toMatchObject({ failed: true, theme: 'timeout' });
    expect(jobs.get('RQ-L4')).toMatchObject({ failed: true, theme: 'capacity', engine: 'local' });
    expect(jobs.get('RQ-L5')).toMatchObject({ failed: true, theme: 'other' });
    for (const id of ['RQ-R1', 'RQ-R2', 'RQ-T1', 'RQ-OLD']) {
      expect(jobs.has(id)).toBe(false);
    }
    expect(jobs.get('RQ-M1')?.merged).toBe(true);
    expect(jobs.get('RQ-M2')?.merged).toBe(true);
  });

  it('folds publish-gate refusals as failures and keeps non-refusal verdicts out', () => {
    const pub = (job: string, cls: string | null, daysAgo = 1, extra: Record<string, unknown> = {}) =>
      JSON.stringify({ event: 'publish', job, lane: 'codex', class: cls, ts: at(daysAgo), ...extra });
    const jobs = foldOutcomes([[
      // Terminal refusals: denied and abort_* gate verdicts.
      pub('RQ-P1', 'denied'),
      pub('RQ-P2', 'abort_secret_shape'),
      pub('RQ-P3', 'abort_timeout', 1, { tier: 'work' }),
      // Non-refusal verdicts never count.
      pub('RQ-P4', 'pr'),
      pub('RQ-P5', 'archived'),
      pub('RQ-P6', 'empty'),
      pub('RQ-P7', 'unknown'),
      // A republish's non-refusal verdict supersedes an earlier abort.
      pub('RQ-P8', 'abort_quota', 2),
      pub('RQ-P8', 'pr', 1),
      // A later refusal supersedes an earlier non-refusal verdict.
      pub('RQ-P9', 'pr', 2),
      pub('RQ-P9', 'denied', 1),
      // A held merge stands over an earlier refusal — merge is final.
      pub('RQ-P10', 'abort_other', 3),
      JSON.stringify({ job: 'RQ-P10', lane: 'codex', outcome: 'MERGED', ts: at(1) }),
      // An earlier failure keeps its own theme over a later refusal.
      JSON.stringify({ job: 'RQ-P11', lane: 'codex', outcome: 'FAILED', reason: 'timed out', ts: at(3) }),
      pub('RQ-P11', 'denied', 1),
      // Classes outside the bounded shape never join — the standing verdict survives.
      pub('RQ-P12', 'abort:quota'),
      pub('RQ-P12', 'NOT A CLASS!', 0.5),
      pub('RQ-P15', 'denied', 2),
      pub('RQ-P15', 'bogus class!', 1),
      // A phase-spelled publish receipt counts the same.
      JSON.stringify({ job: 'RQ-P13', lane: 'grok', phase: 'PUBLISHED', class: 'abort_timeout', ts: at(1) }),
      // The reconciler's terminal copies are merge evidence, never a second publish.
      JSON.stringify({ job: 'RQ-P14', event: 'publish', outcome: 'MERGED', class: 'pr', ts: at(1) }),
      // Publish rows outside the window stay out.
      pub('RQ-OLD', 'denied', 9),
    ].join('\n')], NOW.getTime(), 7 * DAY);
    expect(jobs.get('RQ-P1')).toMatchObject({ failed: true, merged: false, theme: 'other', engine: 'codex', tier: 'unknown' });
    expect(jobs.get('RQ-P2')).toMatchObject({ failed: true, theme: 'other' });
    expect(jobs.get('RQ-P3')).toMatchObject({ failed: true, theme: 'timeout', tier: 'work' });
    expect(jobs.get('RQ-P9')).toMatchObject({ failed: true, theme: 'other' });
    expect(jobs.get('RQ-P13')).toMatchObject({ failed: true, theme: 'timeout', engine: 'grok-cli' });
    expect(jobs.get('RQ-P15')).toMatchObject({ failed: true, theme: 'other' });
    for (const id of ['RQ-P4', 'RQ-P5', 'RQ-P6', 'RQ-P7', 'RQ-P8', 'RQ-P12', 'RQ-OLD']) {
      expect(jobs.has(id)).toBe(false);
    }
    expect(jobs.get('RQ-P10')?.merged).toBe(true);
    expect(jobs.get('RQ-P11')).toMatchObject({ failed: true, theme: 'timeout' });
    expect(jobs.get('RQ-P14')?.merged).toBe(true);
    // The refusals cluster like any other failure evidence: six minted by
    // publish verdicts plus RQ-P11's pre-existing finish failure.
    const clusters = clusterFailures(jobs, null);
    expect(clusters.reduce((n, c) => n + c.failures, 0)).toBe(7);
    expect(clusters.find((c) => c.key === 'codex/unknown/other')?.failures).toBe(4);
    expect(clusters.find((c) => c.key === 'codex/work/timeout')?.failures).toBe(1);
  });

  it('emits one synthetic row per reaper termination and skips every non-reaper shape', () => {
    expect(terminationOutcomeRows(null, null, null, NOW.getTime())).toBeNull();
    expect(terminationOutcomeRows('', '', null, NOW.getTime())).toBeNull();
    expect(terminationOutcomeRows('not json\n{"by":"verse-operator"}', null, null, NOW.getTime())).toBeNull();
    const text = terminationOutcomeRows(REAPER_STOPS, REAPER_GHOSTS, TERM_ATTRIBUTION, NOW.getTime());
    const rows = (text ?? '').split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    // K1 once at its newest kill, K2's kill standing over its newer ghost
    // close, G1/G2 ghosts and the two unattributed kills — six facts; the
    // operator stops, no-op outcomes, bad ids, missing stamps and other
    // actions never reach a row.
    expect(rows).toHaveLength(6);
    const byJob = new Map(rows.map((r) => [r['job'], r]));
    expect(byJob.get('RQ-K1')).toMatchObject({ state: 'TIMEOUT', reason: 'stuck-kill', lane: 'claude', tier: 'work', ts: at(1) });
    expect(byJob.get('RQ-K2')).toMatchObject({ state: 'TIMEOUT', reason: 'stuck-kill', lane: 'codex-local', tier: 'fix' });
    expect(byJob.get('RQ-G1')).toMatchObject({ state: 'FAILED', reason: 'ghost-closed', lane: 'grok', tier: 'work' });
    expect(byJob.get('RQ-G2')).toMatchObject({ state: 'FAILED', reason: 'ghost-closed', lane: 'devin' });
    // K3's only jobs.jsonl row is a declined launch and K4's is
    // task_outcome bookkeeping — neither attributes, so no lane/tier keys.
    expect(byJob.get('RQ-K3')).not.toHaveProperty('lane');
    expect(byJob.get('RQ-K3')).not.toHaveProperty('tier');
    expect(byJob.get('RQ-K4')).not.toHaveProperty('lane');
    for (const id of ['RQ-O1', 'RQ-O2', 'RQ-O3', 'RQ-O4', 'RQ-B1', 'RQ-X1', 'RQ-B2']) {
      expect(byJob.has(id)).toBe(false);
    }
  });

  it('folds termination rows as failures with jobs-ledger lane and tier attribution', () => {
    const jobs = foldOutcomes(
      [TERM_ATTRIBUTION, terminationOutcomeRows(REAPER_STOPS, REAPER_GHOSTS, TERM_ATTRIBUTION, NOW.getTime())],
      NOW.getTime(), 7 * DAY,
    );
    expect(jobs.size).toBe(6);
    // The reaper's stuck bar is a hang diagnosis: kills theme timeout like
    // the REAP verdict; a silent death with no recorded cause stays other.
    expect(jobs.get('RQ-K1')).toMatchObject({ failed: true, merged: false, theme: 'timeout', engine: 'claude-cli', tier: 'work' });
    expect(jobs.get('RQ-K2')).toMatchObject({ failed: true, theme: 'timeout', engine: 'local', tier: 'fix' });
    expect(jobs.get('RQ-G1')).toMatchObject({ failed: true, theme: 'other', engine: 'grok-cli', tier: 'work' });
    expect(jobs.get('RQ-G2')).toMatchObject({ failed: true, theme: 'other', engine: 'devin-cli', tier: 'unknown' });
    expect(jobs.get('RQ-K3')).toMatchObject({ failed: true, engine: null, tier: 'unknown' });
    expect(jobs.get('RQ-K4')).toMatchObject({ failed: true, engine: null, tier: 'unknown' });
    for (const id of ['RQ-O1', 'RQ-O2', 'RQ-O3', 'RQ-O4', 'RQ-B1', 'RQ-X1', 'RQ-B2']) {
      expect(jobs.has(id)).toBe(false);
    }
  });

  it('keeps termination rows inside the same newest-wins, merge-final and window rules', () => {
    const kill = (job: string, iso: string) => JSON.stringify({ at: iso, id: job, pids: [1], outcome: 'stopped', by: 'stuck-jobs' });
    const ghost = (job: string, iso: string) => JSON.stringify({ at: iso, job, action: 'ghost-closed' });
    const term = (stops: string | null, ghosts: string | null, jobs: string | null = null) =>
      terminationOutcomeRows(stops, ghosts, jobs, NOW.getTime());
    // A merge stamped after the kill is the job's final state.
    const merged = foldOutcomes([
      JSON.stringify({ job: 'RQ-M1', lane: 'codex', outcome: 'MERGED', ts: at(1) }),
      term(kill('RQ-M1', '2026-11-25T00:00:00Z'), null),
    ], NOW.getTime(), 7 * DAY);
    expect(merged.get('RQ-M1')?.merged).toBe(true);
    // A merge is final even over a newer kill — a post-merge reaper row is
    // lingering-process noise, never a new failure.
    const mergedNewer = foldOutcomes([
      JSON.stringify({ job: 'RQ-M2', lane: 'codex', outcome: 'MERGED', ts: at(2) }),
      term(kill('RQ-M2', '2026-11-27T11:00:00Z'), null),
    ], NOW.getTime(), 7 * DAY);
    expect(mergedNewer.get('RQ-M2')?.merged).toBe(true);
    // A newer failure receipt in jobs.jsonl supersedes an older kill.
    const superseded = foldOutcomes([
      JSON.stringify({ job: 'RQ-S1', lane: 'codex', outcome: 'FAILED', reason: 'ci checks failed', ts: at(1) }),
      term(kill('RQ-S1', '2026-11-25T00:00:00Z'), null),
    ], NOW.getTime(), 7 * DAY);
    expect(superseded.get('RQ-S1')).toMatchObject({ failed: true, theme: 'checks' });
    // And a newer kill supersedes an older jobs.jsonl failure.
    const killed = foldOutcomes([
      JSON.stringify({ job: 'RQ-S2', lane: 'codex', outcome: 'FAILED', reason: 'ci checks failed', ts: at(3) }),
      term(kill('RQ-S2', '2026-11-26T00:00:00Z'), null),
    ], NOW.getTime(), 7 * DAY);
    expect(killed.get('RQ-S2')).toMatchObject({ failed: true, theme: 'timeout' });
    // Stale rows still emit but foldOutcomes' window drops them; future
    // stamps never become candidates at all.
    const stale = foldOutcomes([
      term(kill('RQ-OLD', '2026-10-01T00:00:00Z'), ghost('RQ-FUT', '2026-11-28T00:00:00Z')),
    ], NOW.getTime(), 7 * DAY);
    expect(stale.size).toBe(0);
    // A ghost alone counts as a silent-death failure.
    const solo = foldOutcomes([term(null, ghost('RQ-G9', '2026-11-26T00:00:00Z'))], NOW.getTime(), 7 * DAY);
    expect(solo.get('RQ-G9')).toMatchObject({ failed: true, theme: 'other' });
  });

  it('clusters by engine / tier / theme, worst first, weighting by lane error rate', () => {
    const jobs = foldOutcomes([LEDGER], NOW.getTime(), 7 * DAY);
    const health = { lanes: [{ lane: 'grok-cli', errorRate: 1 }] } as never;
    const clusters = clusterFailures(jobs, health);
    // codex failed every recorded job (share 1) so its 4-failure cluster
    // outscores claude's 5-failure cluster, whose lane the snapshot did
    // not cover and which falls back to its 5/11 in-window share.
    expect(clusters[0]).toMatchObject({ key: 'codex/work/empty', score: 8 });
    expect(clusters[1]).toMatchObject({ key: 'claude-cli/work/timeout', failures: 5, score: 7.272 });
    expect(clusters.find((c) => c.engine === 'grok-cli')).toMatchObject({ failures: 3, laneErrorRate: 1, score: 6 });
    const claude = clusters.find((c) => c.engine === 'claude-cli');
    expect(claude?.laneErrorRate).toBeNull();
    expect(claude?.engineFailureShare).toBe(0.4545);
  });

  it('weights clusters by the engine in-window failure share when no lane health is supplied', () => {
    const jobs = foldOutcomes([LEDGER], NOW.getTime(), 7 * DAY);
    const clusters = clusterFailures(jobs, null);
    // No snapshot: every engine's score uses its own failed share of the
    // same window — codex 4/4, grok-cli 3/3, devin-cli 3/3, local 2/2 all
    // at share 1, claude-cli 5/11 ≈ 0.4545.
    expect(clusters.find((c) => c.key === 'codex/work/empty')).toMatchObject({ failures: 4, laneErrorRate: null, engineFailureShare: 1, score: 8 });
    expect(clusters.find((c) => c.key === 'claude-cli/work/timeout')).toMatchObject({ failures: 5, laneErrorRate: null, engineFailureShare: 0.4545, score: 7.272 });
    expect(clusters.find((c) => c.key === 'local/work/format')).toMatchObject({ failures: 2, engineFailureShare: 1, score: 4 });
    // An engine-null cluster has no share to weight by: raw failures.
    const withNull = new Map(jobs);
    withNull.set('RQ-N1', { engine: null, tier: 'work', at: NOW.getTime() - DAY, merged: false, failed: true, theme: 'other', unmergedClose: false });
    const unknown = clusterFailures(withNull, null).find((c) => c.engine === null);
    expect(unknown).toMatchObject({ failures: 1, laneErrorRate: null, engineFailureShare: null, score: 1 });
  });
});

describe('learn propose: hypotheses', () => {
  it('emits at most 3 validated hypotheses and refuses the overflow', async () => {
    const report = await proposeHarnessChanges({ now: NOW, jobsText: LEDGER, eventsText: null });
    expect(report.clusters.length).toBeGreaterThanOrEqual(5);
    expect(report.hypotheses).toHaveLength(MAX_HYPOTHESES);
    expect(report.refused.some((r) => /only 3 hypotheses/.test(r.reason))).toBe(true);
    // The 2-failure cluster is below the evidence floor and never becomes a hypothesis.
    expect(report.hypotheses.every((p) => p.clusterKey !== 'local/work/format')).toBe(true);
    expect(report.hypotheses.map((p) => p.hypothesis.target)).toEqual(expect.arrayContaining(['prompt']));
  });

  it('writes nothing on a dry run', async () => {
    const report = await proposeHarnessChanges({ now: NOW, jobsText: LEDGER, eventsText: null });
    expect(report.applied).toBe(false);
    expect(report.submitted).toEqual([]);
    expect(existsSync(harnessDir())).toBe(false);
  });

  it('counts a merge postdated by revert evidence as failed in the report totals', async () => {
    const report = await proposeHarnessChanges({ now: NOW, jobsText: REVERT_LEDGER, eventsText: null });
    expect(report.totals).toEqual({ jobs: 6, merged: 3, failed: 3 });
  });

  it('reads the red-master journal under the runs metrics dir and folds recorded culprits as failed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'learn-propose-'));
    try {
      mkdirSync(join(dir, 'metrics'), { recursive: true });
      writeFileSync(join(dir, 'metrics', 'jobs.jsonl'), [
        // The journal's culprit_pr 42 resolves under both repo labels; PR 77 was never an incident.
        JSON.stringify({ job: 'bk', lane: 'claude', tier: 'work', outcome: 'MERGED', pr_url: 'https://github.com/ashlrai/phantom/pull/42', ts: at(1) }),
        JSON.stringify({ job: 'bm', lane: 'claude', tier: 'work', outcome: 'MERGED', pr_url: 'https://github.com/ashlrai/phantom/pull/77', ts: at(1) }),
      ].join('\n') + '\n');
      writeFileSync(join(dir, 'metrics', 'red-master.jsonl'), RED_MASTER_JOURNAL + '\n');
      const report = await proposeHarnessChanges({ now: NOW, runsDir: dir });
      expect(report.totals).toEqual({ jobs: 2, merged: 1, failed: 1 });
      expect(report.clusters).toEqual([expect.objectContaining({ key: 'claude-cli/work/checks', failures: 1 })]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('honors the redMasterText seam — the legacy repo label resolves and an absent journal adds no evidence', async () => {
    const jobs = JSON.stringify({ job: 'bl', lane: 'codex', tier: 'fix', outcome: 'MERGED', url: 'https://github.com/ashlrai/ashlr-hub/pull/43', ts: at(1) });
    const seams = { now: NOW, jobsText: jobs, eventsText: null, stopsText: null, ghostsText: null } as const;
    // culprit_pr 43 resolves under the pre-rename label the URL carries.
    const report = await proposeHarnessChanges({ ...seams, redMasterText: RED_MASTER_JOURNAL });
    expect(report.totals).toEqual({ jobs: 1, merged: 0, failed: 1 });
    expect(report.clusters).toEqual([expect.objectContaining({ key: 'codex/fix/checks', failures: 1 })]);
    // A missing (null), empty or malformed journal is absent evidence — the merge stays held.
    for (const redMasterText of [null, '', 'not json\n']) {
      const r = await proposeHarnessChanges({ ...seams, redMasterText });
      expect(r.totals).toEqual({ jobs: 1, merged: 1, failed: 0 });
    }
  });

  it('honors the crossReviewText seam — recorded rejects theme review-bounce closes end to end', async () => {
    const close = (job: string, pr: number) =>
      JSON.stringify({ job, lane: 'claude', tier: 'work', outcome: 'CLOSED', pr_url: `https://github.com/ashlrai/phantom/pull/${pr}`, ts: at(1) });
    const jobs = [
      // Three review-bounce closes on claude/work — a real cluster.
      close('rv-a', 201), close('rv-b', 202), close('rv-c', 203),
      // Rejected then approved before the close: the standing verdict is approve, never a rejection.
      close('rv-d', 204),
      // An undated reject orders nothing against the close stamp.
      close('rv-e', 205),
      // A merged job is untouched whatever its review history.
      JSON.stringify({ job: 'rv-f', lane: 'claude', tier: 'work', outcome: 'MERGED', pr_url: 'https://github.com/ashlrai/phantom/pull/206', ts: at(1) }),
    ].join('\n');
    const crossReview = [
      crossReviewRow(201, 'reject', at(2)), crossReviewRow(202, 'reject', at(2)), crossReviewRow(203, 'reject', at(2)),
      crossReviewRow(204, 'reject', at(3)), crossReviewRow(204, 'approve', at(2)),
      crossReviewRow(205, 'reject', null),
      crossReviewRow(206, 'reject', at(2)),
      // Non-verdicts and off-contract rows never join.
      crossReviewRow(207, 'failed', at(1)), crossReviewRow(208, 'skipped', at(1)),
      JSON.stringify({ schemaVersion: 2, kind: 'review', at: at(1), repo: 'ashlrai/phantom', pr: 209, outcome: 'reject' }),
      JSON.stringify({ schemaVersion: 1, kind: 'decision', at: at(1), repo: 'ashlrai/phantom', pr: 210, outcome: 'reject' }),
      'not json',
    ].join('\n');
    const seams = { now: NOW, jobsText: jobs, eventsText: null, stopsText: null, ghostsText: null, redMasterText: null } as const;
    const report = await proposeHarnessChanges({ ...seams, crossReviewText: crossReview });
    expect(report.totals).toEqual({ jobs: 6, merged: 1, failed: 5 });
    expect(report.clusters).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'claude-cli/work/review', failures: 3 }),
      expect.objectContaining({ key: 'claude-cli/work/other', failures: 2 }),
    ]));
    // The review cluster clears the floor and becomes a prompt-overlay hypothesis.
    const hyp = report.hypotheses.find((p) => p.clusterKey === 'claude-cli/work/review');
    expect(hyp?.hypothesis.target).toBe('prompt');
    expect(hyp?.exercisable).toBe(true);
    // An absent, empty or malformed journal is absent evidence — every close stays 'other'.
    for (const crossReviewText of [null, '', 'not json\n']) {
      const r = await proposeHarnessChanges({ ...seams, crossReviewText });
      expect(r.clusters).toEqual([expect.objectContaining({ key: 'claude-cli/work/other', failures: 5 })]);
    }
  });

  it('honors the crossReviewText seam — recorded merge decisions theme decision-bounce closes end to end', async () => {
    const close = (job: string, pr: number, lane = 'claude', tier = 'work') =>
      JSON.stringify({ job, lane, tier, outcome: 'CLOSED', pr_url: `https://github.com/ashlrai/phantom/pull/${pr}`, ts: at(1) });
    const jobs = [
      // Review-theme decisions: the semantic-pass reject the verdict map cannot express, and a verdict reject.
      close('dc-a', 501), close('dc-b', 502),
      // Checks-theme decisions on codex/fix: a tier1 failure and a checks-gate hold.
      close('dc-c', 503, 'codex', 'fix'), close('dc-d', 504, 'codex', 'fix'),
      // A checks-gate hold on claude/work.
      close('dc-e', 505),
      // A merged job is untouched whatever its decision history.
      JSON.stringify({ job: 'dc-f', lane: 'claude', tier: 'work', outcome: 'MERGED', pr_url: 'https://github.com/ashlrai/phantom/pull/506', ts: at(1) }),
      // Unmapped and unproven decisions stay 'other': a kill-switch hold,
      // a reject stamped after the close, an enable-auto-merge arm, a
      // same-time conflict the fold withholds, and off-contract rows.
      close('dc-g', 507), close('dc-h', 508), close('dc-j', 510), close('dc-k', 511),
      close('dc-l', 512), close('dc-m', 513), close('dc-n', 514),
      // A recorded review reject with no decision row still themes through the verdict join.
      close('dc-i', 509),
    ].join('\n');
    const crossReview = [
      decisionRow(501, 'reject', ['tier1-semantic-reject', 'semantic:untested-behavior'], at(2)),
      decisionRow(502, 'reject', ['verdict-reject', 'review:findings'], at(2)),
      decisionRow(503, 'reject', ['tier1-failed', 'regression-untested'], at(2)),
      decisionRow(504, 'hold', ['checks-stale'], at(2)),
      decisionRow(505, 'hold', ['tier1-full-ci-missing'], at(2)),
      decisionRow(506, 'reject', ['verdict-reject'], at(2)),
      decisionRow(507, 'hold', ['kill-switch'], at(2)),
      decisionRow(508, 'reject', ['verdict-reject'], at(0.5)),
      decisionRow(510, 'enable-auto-merge', ['verdict-approve'], at(2)),
      // Same-time conflicting decisions withhold the PR's evidence.
      decisionRow(511, 'reject', ['verdict-reject'], at(2)),
      decisionRow(511, 'hold', ['checks-missing'], at(2)),
      // Off-contract rows never join: wrong schema, out-of-vocabulary
      // action, non-array codes.
      decisionRow(512, 'reject', ['verdict-reject'], at(2), 'ashlrai/phantom', { schemaVersion: 2 }),
      decisionRow(513, 'merge-now', ['verdict-reject'], at(2)),
      decisionRow(514, 'reject', [], at(2), 'ashlrai/phantom', { codes: 'verdict-reject' }),
      // PR 509's verdict join evidence — a review reject, no decision row.
      crossReviewRow(509, 'reject', at(2)),
      // Non-verdict and off-contract review rows never join.
      crossReviewRow(515, 'failed', at(1)), crossReviewRow(516, 'skipped', at(1)),
      'not json',
    ].join('\n');
    const seams = { now: NOW, jobsText: jobs, eventsText: null, stopsText: null, ghostsText: null, redMasterText: null, mergeEventsText: null } as const;
    const report = await proposeHarnessChanges({ ...seams, crossReviewText: crossReview });
    expect(report.totals).toEqual({ jobs: 14, merged: 1, failed: 13 });
    expect(report.clusters).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'claude-cli/work/review', failures: 3 }),
      expect.objectContaining({ key: 'claude-cli/work/checks', failures: 1 }),
      expect.objectContaining({ key: 'codex/fix/checks', failures: 2 }),
      expect.objectContaining({ key: 'claude-cli/work/other', failures: 7 }),
    ]));
    // The review cluster clears the floor and becomes a prompt-overlay hypothesis.
    const hyp = report.hypotheses.find((p) => p.clusterKey === 'claude-cli/work/review');
    expect(hyp?.hypothesis.target).toBe('prompt');
    expect(hyp?.exercisable).toBe(true);
    // An absent, empty or malformed journal is absent evidence — every close stays 'other'.
    for (const crossReviewText of [null, '', 'not json\n']) {
      const r = await proposeHarnessChanges({ ...seams, crossReviewText });
      expect(r.clusters).toEqual(expect.arrayContaining([
        expect.objectContaining({ key: 'claude-cli/work/other', failures: 11 }),
        expect.objectContaining({ key: 'codex/fix/other', failures: 2 }),
      ]));
      expect(r.clusters.some((c) => c.key.endsWith('/review') || c.key.endsWith('/checks'))).toBe(false);
    }
  });

  it('honors the mergeEventsText seam — recorded check failures and queue stages theme closes end to end', async () => {
    const seams = { now: NOW, jobsText: CHECK_JOBS, eventsText: null, stopsText: null, ghostsText: null, redMasterText: null, crossReviewText: null } as const;
    const report = await proposeHarnessChanges({ ...seams, mergeEventsText: MERGE_EVENTS });
    expect(report.totals).toEqual({ jobs: 10, merged: 1, failed: 9 });
    // Every unmerged close whose claimed PR recorded a check_observed
    // failure themes 'checks' through the real ledger fold — the bare
    // close, the bare reject and ck12's close; ck3's PR stood
    // required_checks-blocked at the close, so the stage join themes it
    // 'checks' too. Unproven closes stay 'other'.
    expect(report.clusters).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'claude-cli/work/checks', failures: 1 }),
      expect.objectContaining({ key: 'codex/fix/checks', failures: 1 }),
      expect.objectContaining({ key: 'devin-cli/work/checks', failures: 1 }),
      expect.objectContaining({ key: 'grok-cli/work/checks', failures: 1 }),
      expect.objectContaining({ key: 'claude-cli/work/other', failures: 2 }),
    ]));
    expect(report.clusters.some((c) => c.key.endsWith('/review'))).toBe(false);
    // An absent, empty or malformed ledger is absent evidence — every
    // close stays 'other' and no checks cluster survives.
    for (const mergeEventsText of [null, '', 'not json\n']) {
      const r = await proposeHarnessChanges({ ...seams, mergeEventsText });
      expect(r.clusters.some((c) => c.key.endsWith('/checks'))).toBe(false);
      expect(r.clusters).toEqual(expect.arrayContaining([
        expect.objectContaining({ key: 'claude-cli/work/other', failures: 3 }),
        expect.objectContaining({ key: 'codex/fix/other', failures: 1 }),
      ]));
    }
  });

  it('honors the mergeEventsText seam — recorded queue blocker stages theme review/checks closes end to end', async () => {
    const seams = { now: NOW, jobsText: STAGE_JOBS, eventsText: null, stopsText: null, ghostsText: null, redMasterText: null, crossReviewText: null } as const;
    const report = await proposeHarnessChanges({ ...seams, mergeEventsText: STAGE_EVENTS });
    expect(report.totals).toEqual({ jobs: 13, merged: 1, failed: 12 });
    // The queue's recorded review block, conflict, required-checks block
    // and required check failure theme their closes through the real
    // ledger fold — evidence the check-failure set alone cannot name.
    expect(report.clusters).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'claude-cli/work/review', failures: 1 }),
      expect.objectContaining({ key: 'codex/fix/checks', failures: 1 }),
      expect.objectContaining({ key: 'grok-cli/work/checks', failures: 1 }),
      expect.objectContaining({ key: 'devin-cli/work/checks', failures: 1 }),
      expect.objectContaining({ key: 'claude-cli/work/other', failures: 2 }),
    ]));
    // Unmapped stages, a cleared block, post-close evidence, withheld
    // rows, contested claims and off-contract rows never join — the seven
    // unexplained closes stay 'other' beside sq13's recorded timeout.
    expect(report.clusters.filter((c) => c.key.endsWith('/other')).reduce((n, c) => n + c.failures, 0)).toBe(7);
    expect(report.clusters).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'local/work/timeout', failures: 1 }),
    ]));
    // An absent, empty or malformed ledger is absent evidence — every
    // close stays 'other' and no review cluster survives.
    for (const mergeEventsText of [null, '', 'not json\n']) {
      const r = await proposeHarnessChanges({ ...seams, mergeEventsText });
      expect(r.clusters.some((c) => c.key.endsWith('/review'))).toBe(false);
      expect(r.clusters.filter((c) => c.key.endsWith('/other')).reduce((n, c) => n + c.failures, 0)).toBe(11);
    }
  });

  it('reads the merge-events ledger under the runs metrics dir', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'learn-propose-'));
    try {
      mkdirSync(join(dir, 'metrics'), { recursive: true });
      writeFileSync(join(dir, 'metrics', 'jobs.jsonl'), [
        JSON.stringify({ job: 'ck-r', lane: 'claude', tier: 'work', outcome: 'CLOSED', pr_url: 'https://github.com/ashlrai/phantom/pull/401', ts: at(1) }),
      ].join('\n') + '\n');
      writeFileSync(join(dir, 'metrics', 'merge-events.jsonl'), [
        JSON.stringify({ at: at(2), repo: 'ashlrai/phantom', pr: 401, type: 'check_observed', conclusion: 'failure', required: true }),
      ].join('\n') + '\n');
      const report = await proposeHarnessChanges({ now: NOW, runsDir: dir });
      expect(report.totals).toEqual({ jobs: 1, merged: 0, failed: 1 });
      expect(report.clusters).toEqual([expect.objectContaining({ key: 'claude-cli/work/checks', failures: 1 })]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('honors the emptyTagsText seam — recorded pool_cap tags theme capacity clusters end to end', async () => {
    const jobs = [
      // Three generic empty failures on claude/work — a real capacity
      // cluster once the recorded tags name the quota wall.
      JSON.stringify({ job: 'et-a', lane: 'claude', tier: 'work', outcome: 'EMPTY', ts: at(1) }),
      JSON.stringify({ job: 'et-b', lane: 'claude', tier: 'work', outcome: 'EMPTY', ts: at(1) }),
      JSON.stringify({ job: 'et-c', lane: 'claude', tier: 'work', outcome: 'EMPTY', ts: at(1) }),
      // A blocked tag and an untagged job keep the 'empty' theme.
      JSON.stringify({ job: 'et-d', lane: 'claude', tier: 'work', outcome: 'EMPTY', ts: at(1) }),
      JSON.stringify({ job: 'et-e', lane: 'grok', tier: 'work', outcome: 'EMPTY', ts: at(1) }),
      // A merged job keeps its merge whatever its tag says.
      JSON.stringify({ job: 'et-f', lane: 'claude', tier: 'work', outcome: 'MERGED', ts: at(1) }),
      // A job whose only tag row postdates the fold cutoff joins nothing.
      JSON.stringify({ job: 'et-g', lane: 'grok', tier: 'work', outcome: 'EMPTY', ts: at(1) }),
    ].join('\n');
    const emptyTags = [
      JSON.stringify({ schema: 'job.empty-tag.v1', job: 'et-a', lane: 'claude', tag: 'pool_cap', ts: at(1) }),
      JSON.stringify({ schema: 'job.empty-tag.v1', job: 'et-b', lane: 'claude', tag: 'pool_cap', ts: at(1) }),
      // First append wins: the later blocked row never overwrites pool_cap.
      JSON.stringify({ schema: 'job.empty-tag.v1', job: 'et-c', lane: 'claude', tag: 'pool_cap', ts: at(1) }),
      JSON.stringify({ schema: 'job.empty-tag.v1', job: 'et-c', lane: 'claude', tag: 'blocked', ts: at(0.5) }),
      JSON.stringify({ schema: 'job.empty-tag.v1', job: 'et-d', lane: 'claude', tag: 'blocked', ts: at(1) }),
      JSON.stringify({ schema: 'job.empty-tag.v1', job: 'et-e', lane: 'grok', tag: 'unknown', ts: at(1) }),
      JSON.stringify({ schema: 'job.empty-tag.v1', job: 'et-f', lane: 'claude', tag: 'pool_cap', ts: at(1) }),
      // Off-contract and post-cutoff rows never join.
      JSON.stringify({ schema: 'job.empty-tag.v1', job: 'et-g', lane: 'grok', tag: 'pool_cap', ts: new Date(NOW.getTime() + DAY).toISOString() }),
      JSON.stringify({ schema: 'job.empty-tag.v1', job: 'et-h', lane: 'grok', tag: 'bogus', ts: at(1) }),
      JSON.stringify({ schema: 'other.v9', job: 'et-i', tag: 'pool_cap', ts: at(1) }),
      'not json',
    ].join('\n');
    const seams = { now: NOW, jobsText: jobs, eventsText: null, stopsText: null, ghostsText: null, redMasterText: null, crossReviewText: null, mergeEventsText: null } as const;
    const report = await proposeHarnessChanges({ ...seams, emptyTagsText: emptyTags });
    expect(report.totals).toEqual({ jobs: 7, merged: 1, failed: 6 });
    expect(report.clusters).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'claude-cli/work/capacity', failures: 3 }),
      expect.objectContaining({ key: 'claude-cli/work/empty', failures: 1 }),
      expect.objectContaining({ key: 'grok-cli/work/empty', failures: 2 }),
    ]));
    expect(report.clusters.some((c) => c.key.endsWith('/capacity') && !c.key.startsWith('claude-cli/'))).toBe(false);
    // The capacity cluster clears the floor and becomes the routing
    // hypothesis the lambdaPressure patch exists for — not a prompt overlay.
    const hyp = report.hypotheses.find((p) => p.clusterKey === 'claude-cli/work/capacity');
    expect(hyp?.hypothesis.target).toBe('routing');
    // An absent, empty or malformed ledger is absent evidence — every
    // empty stays 'empty' and no capacity cluster survives.
    for (const emptyTagsText of [null, '', 'not json\n']) {
      const r = await proposeHarnessChanges({ ...seams, emptyTagsText });
      expect(r.clusters).toEqual(expect.arrayContaining([
        expect.objectContaining({ key: 'claude-cli/work/empty', failures: 4 }),
        expect.objectContaining({ key: 'grok-cli/work/empty', failures: 2 }),
      ]));
      expect(r.clusters.some((c) => c.key.endsWith('/capacity'))).toBe(false);
    }
  });

  it('reads the empty-tags ledger under the runs metrics dir', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'learn-propose-'));
    try {
      mkdirSync(join(dir, 'metrics'), { recursive: true });
      writeFileSync(join(dir, 'metrics', 'jobs.jsonl'), [
        JSON.stringify({ job: 'et-r1', lane: 'claude', tier: 'work', outcome: 'EMPTY', ts: at(1) }),
        JSON.stringify({ job: 'et-r2', lane: 'claude', tier: 'work', outcome: 'EMPTY', ts: at(1) }),
        JSON.stringify({ job: 'et-r3', lane: 'claude', tier: 'work', outcome: 'EMPTY', ts: at(1) }),
      ].join('\n') + '\n');
      writeFileSync(join(dir, 'metrics', 'empty-tags.jsonl'), [
        JSON.stringify({ schema: 'job.empty-tag.v1', job: 'et-r1', tag: 'pool_cap', ts: at(1) }),
        JSON.stringify({ schema: 'job.empty-tag.v1', job: 'et-r2', tag: 'pool_cap', ts: at(1) }),
        JSON.stringify({ schema: 'job.empty-tag.v1', job: 'et-r3', tag: 'pool_cap', ts: at(1) }),
      ].join('\n') + '\n');
      const report = await proposeHarnessChanges({ now: NOW, runsDir: dir });
      expect(report.totals).toEqual({ jobs: 3, merged: 0, failed: 3 });
      expect(report.clusters).toEqual([expect.objectContaining({ key: 'claude-cli/work/capacity', failures: 3 })]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('honors the revertedPrKeys seam — standing revert sets flip merged jobs to failed end to end', async () => {
    const jobs = [
      JSON.stringify({ job: 'rk-a', lane: 'claude', tier: 'work', outcome: 'MERGED', pr_url: 'https://github.com/ashlrai/phantom/pull/301', ts: at(1) }),
      JSON.stringify({ job: 'rk-b', lane: 'claude', tier: 'work', outcome: 'MERGED', pr_url: 'https://github.com/ashlrai/phantom/pull/302', ts: at(1) }),
      JSON.stringify({ job: 'rk-c', lane: 'claude', tier: 'work', outcome: 'MERGED', pr_url: 'https://github.com/ashlrai/phantom/pull/303', ts: at(1) }),
      JSON.stringify({ job: 'rk-d', lane: 'grok', tier: 'fix', outcome: 'MERGED', pr_url: 'https://github.com/ashlrai/phantom/pull/304', ts: at(1) }),
    ].join('\n');
    const seams = { now: NOW, jobsText: jobs, eventsText: null, stopsText: null, ghostsText: null, redMasterText: null, crossReviewText: null, mergeEventsText: null } as const;
    const report = await proposeHarnessChanges({ ...seams, revertedPrKeys: () => new Set(['ashlrai/phantom#301', 'ashlrai/phantom#302']) });
    expect(report.totals).toEqual({ jobs: 4, merged: 2, failed: 2 });
    expect(report.clusters).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'claude-cli/work/checks', failures: 2 }),
    ]));
    // An empty set or a throwing resolver is absent evidence — every merge stays held.
    const resolvers: Array<() => ReadonlySet<string>> = [
      () => new Set<string>(),
      () => { throw new Error('stores unreadable'); },
    ];
    for (const revertedPrKeys of resolvers) {
      const r = await proposeHarnessChanges({ ...seams, revertedPrKeys });
      expect(r.totals).toEqual({ jobs: 4, merged: 4, failed: 0 });
    }
    // The default resolver reads the real stores; under the hermetic test
    // HOME they are absent, so the join contributes nothing.
    const live = await proposeHarnessChanges(seams);
    expect(live.totals).toEqual({ jobs: 4, merged: 4, failed: 0 });
  });

  it('reads the runs-ROOT dispatch-events.log for kill verdicts, never the planner queue log', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'learn-propose-'));
    try {
      mkdirSync(join(dir, 'metrics'), { recursive: true });
      mkdirSync(join(dir, 'queue'), { recursive: true });
      writeFileSync(join(dir, 'metrics', 'jobs.jsonl'), '');
      writeFileSync(join(dir, 'dispatch-events.log'), '2026-11-26 09:00:00 REAP TIMEOUT RQ-ROOT lane=codex age=3700s limit=3600s\n');
      writeFileSync(join(dir, 'queue', 'dispatch-events.log'), '2026-11-26 09:00:00 REAP TIMEOUT RQ-QUEUE lane=codex age=3700s limit=3600s\n');
      const report = await proposeHarnessChanges({ now: NOW, runsDir: dir });
      expect(report.totals).toEqual({ jobs: 1, merged: 0, failed: 1 });
      expect(report.clusters).toEqual([expect.objectContaining({ key: 'codex/unknown/timeout', failures: 1 })]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('reads the reaper termination journals under the runs queue dir', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'learn-propose-'));
    try {
      mkdirSync(join(dir, 'metrics'), { recursive: true });
      mkdirSync(join(dir, 'queue'), { recursive: true });
      // Three reaper kills on claude/work plus one unattributed ghost close;
      // an operator stop in the same ledger never counts.
      writeFileSync(join(dir, 'metrics', 'jobs.jsonl'), [
        JSON.stringify({ event: 'launch', job: 'RQ-D1', lane: 'claude', tier: 'work', ts: at(5) }),
        JSON.stringify({ event: 'launch', job: 'RQ-D2', lane: 'claude', tier: 'work', ts: at(5) }),
        JSON.stringify({ event: 'launch', job: 'RQ-D3', lane: 'claude', tier: 'work', ts: at(5) }),
      ].join('\n') + '\n');
      writeFileSync(join(dir, 'queue', 'job-stops.jsonl'), [
        JSON.stringify({ at: at(1), id: 'RQ-D1', pids: [1], outcome: 'stopped', by: 'stuck-jobs' }),
        JSON.stringify({ at: at(1), id: 'RQ-D2', pids: [2], outcome: 'stopped', by: 'stuck-jobs' }),
        JSON.stringify({ at: at(1), id: 'RQ-D3', pids: [3], outcome: 'stopped', by: 'stuck-jobs' }),
        JSON.stringify({ at: at(1), id: 'RQ-D9', pids: [9], outcome: 'stopped', by: 'verse-operator' }),
      ].join('\n') + '\n');
      writeFileSync(join(dir, 'queue', 'stuck-jobs.jsonl'),
        JSON.stringify({ at: at(1), job: 'RQ-D4', action: 'ghost-closed' }) + '\n');
      const report = await proposeHarnessChanges({ now: NOW, runsDir: dir });
      expect(report.totals).toEqual({ jobs: 4, merged: 0, failed: 4 });
      expect(report.clusters).toEqual(expect.arrayContaining([
        expect.objectContaining({ key: 'claude-cli/work/timeout', failures: 3 }),
        expect.objectContaining({ key: 'unknown/unknown/other', failures: 1 }),
      ]));
      // The three-kill cluster clears the evidence floor and becomes a hypothesis.
      expect(report.hypotheses.some((p) => p.clusterKey === 'claude-cli/work/timeout')).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('refuses invalid patches instead of clamping them', () => {
    const cluster = clusterFailures(foldOutcomes([LEDGER], NOW.getTime(), 7 * DAY), null)[0]!;
    const good = hypothesisFor(cluster, BASELINE_HARNESS_CONFIG, NOW) as { patch: unknown };
    const oversized = { ...good, id: 'bad-1', target: 'prompt', patch: { prompts: { producer: 'x'.repeat(5000) } } };
    const code = { ...good, id: 'bad-2', target: 'prompt', patch: { prompts: { producer: 'ok' }, code: 'rm -rf /' } };
    const wide = { ...good, id: 'bad-3', target: 'routing', patch: { routing: { ...BASELINE_HARNESS_CONFIG.routing, lambdaPressure: 99 } } };
    const noop = { ...good, id: 'bad-4', target: 'routing', patch: { routing: { ...BASELINE_HARNESS_CONFIG.routing } } };
    const out = validateProposals([oversized, code, wide, noop, good].map((raw) => ({ raw, clusterKey: 'k' })), BASELINE_HARNESS_CONFIG);
    expect(out.accepted).toHaveLength(1);
    expect(out.refused.map((r) => r.id)).toEqual(['bad-1', 'bad-2', 'bad-3', 'bad-4']);
  });

  it('apply queues local-testable hypotheses through startExperiment and never adopts', async () => {
    const report = await proposeHarnessChanges({ now: NOW, jobsText: LEDGER, eventsText: null, apply: true });
    expect(report.applied).toBe(true);
    const state = loadHarnessState();
    expect(state.experiments.map((e) => e.id).sort()).toEqual(report.submitted.map((s) => s.experimentId).sort());
    expect(state.experiments.every((e) => e.status === 'queued')).toBe(true);
    expect(state.activeId).toBeNull();
    // Whatever the evaluator cannot exercise is refused with a reason, not silently dropped.
    const untestable = report.hypotheses.filter((p) => !p.exercisable).map((p) => p.hypothesis.id);
    for (const id of untestable) expect(report.refused.some((r) => r.id === id)).toBe(true);
    // Running again is idempotent: same candidates, no duplicate experiments.
    await proposeHarnessChanges({ now: NOW, jobsText: LEDGER, eventsText: null, apply: true });
    expect(loadHarnessState().experiments).toHaveLength(report.submitted.length);
  });

  it('reports per-source read states — real reads, absences and injected overrides stay distinct', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'learn-propose-'));
    try {
      mkdirSync(join(dir, 'metrics'), { recursive: true });
      writeFileSync(join(dir, 'metrics', 'jobs.jsonl'),
        JSON.stringify({ job: 's1', lane: 'claude', tier: 'work', outcome: 'MERGED', ts: at(1) }) + '\n');
      // A directory at the dispatch-events path reads 'not-file', never 'missing'.
      mkdirSync(join(dir, 'dispatch-events.log'), { recursive: true });
      const report = await proposeHarnessChanges({ now: NOW, runsDir: dir });
      // The fold input is unchanged: one merged job fact.
      expect(report.totals).toEqual({ jobs: 1, merged: 1, failed: 0 });
      expect(report.sources.jobs).toEqual({ state: 'read', truncated: false });
      expect(report.sources.dispatchEvents.state).toBe('not-file');
      // Absent side ledgers report their own state — never a guessed 'read'.
      expect(report.sources.jobStops.state).toBe('missing');
      expect(report.sources.stuckJobs.state).toBe('missing');
      expect(report.sources.redMaster.state).toBe('missing');
      expect(report.sources.crossReview.state).toBe('missing');
      expect(report.sources.mergeEvents.state).toBe('missing');
      expect(report.sources.emptyTags.state).toBe('missing');
    } finally { rmSync(dir, { recursive: true, force: true }); }

    // Injected text reports 'read' (evidence reached the fold by
    // injection); an explicit null override reports 'missing' — the
    // caller asserted no evidence, the same answer an absent file gives.
    const seams = await proposeHarnessChanges({
      now: NOW, jobsText: LEDGER, eventsText: null, stopsText: LEDGER,
    });
    expect(seams.sources.jobs).toEqual({ state: 'read', truncated: false });
    expect(seams.sources.jobStops).toEqual({ state: 'read', truncated: false });
    expect(seams.sources.dispatchEvents).toEqual({ state: 'missing', truncated: false });
  });
});

describe('learn propose: CLI and schedule', () => {
  it('prints JSON, rejects unknown flags, and defaults to a dry run', async () => {
    const seen: boolean[] = [];
    const lines: string[] = [];
    const log = console.log;
    console.log = (m: string) => { lines.push(m); };
    try {
      const propose = async (o: { apply?: boolean }) => { seen.push(o.apply === true); return proposeHarnessChanges({ now: NOW, jobsText: LEDGER, eventsText: null, ...o }); };
      expect(await cmdLearnPropose(['--json'], { propose, laneHealth: async () => null })).toBe(0);
      expect(seen).toEqual([false]);
      expect(JSON.parse(lines[0]!).schema).toBe('learn.propose.v1');
      expect(await cmdLearnPropose(['--bogus'], { propose })).toBe(2);
    } finally { console.log = log; }
  });

  it('registers a disabled weekly automation template', () => {
    const t = automationTemplate('weekly-harness-propose');
    expect(t?.input.enabled).toBe(false);
    expect(t?.input.spendCapUsd).toBe(0);
    expect(t?.input.trigger.kind === 'schedule' && parseRrule(t.input.trigger.rrule).ok).toBe(true);
    expect(t?.input.instructions).toMatch(/phm learn propose --json --apply/);
  });
});
