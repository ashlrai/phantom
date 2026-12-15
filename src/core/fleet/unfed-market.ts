/**
 * Market eligibility inputs for the derived `phm fleet unfed` report.
 *
 * When the dispatcher does not publish `unfed_capacity`, the report can still
 * explain `blocked` by replaying the shared work market's eligibility rules —
 * the same lane_view + choose checks in contrib/mac/work_market.py — over the
 * files the dispatcher itself reads: queue/slots.json executor advertisements,
 * models.json tier coverage, queue/budget-overrides.json quota readings,
 * queue/adaptive.json backoff signals, queue/router-queue.md requirement
 * envelopes and the HOLD list. Needs come only from each row's declared
 * requirements. Prompt-inferred needs (needs_gh) are deliberately not
 * reconstructed: the market applies that inference only when restock writes
 * a spec cell, and dispatch resolves spec-less rows through
 * work_market.from_envelope(attrs) with no prompt, so a row whose prompt
 * secretly needs gh is not gh-gated by the real market either — replaying
 * the inference here would diverge from the eligibility being reported.
 * Rows are validated
 * exactly like work_market.requirements: an invalid job id, tier or spec
 * rejects the row before the market sees it, so it is counted as invalid and
 * never scored. dispatchd's candidate gate also probes the filesystem before
 * the market runs — the repo clone under ~/Projects/ashlrai, the prompt
 * cell's realpath under the literal queue/prompts/ prefix and the prompt
 * file itself (contrib/mac/dispatchd.py launch fill) — and rows failing any
 * leg are counted invalid there too. This module stays pure, so those
 * verdicts arrive precomputed through `admission` (readReadyAdmission in
 * ready-admission.ts): when supplied, a rejected (repo, prompt) pair marks
 * the row invalid exactly like dispatchd's `bad` count; when absent the
 * gate stays unmodelled and the row counts as waiting.
 * Pure: text in, codes out. No job ids, task text or credentials.
 */

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Reason codes are short lowercase identifiers written by the dispatcher. */
export const MARKET_REASON_CODE = /^[a-z][a-z0-9_]{0,63}$/;
export const MARKET_RECORDED_LANE = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,63}$/;
export const MAX_MARKET_CODES = 32;

/** Statuses that make the first bare cell of a positional ready.tsv row a
 * status column rather than a dispatcher job id. lane-console re-exports
 * this set for its other readers. */
export const KNOWN_STATUSES = new Set([
  'READY', 'CLAIMED', 'PR-OPEN', 'BLOCKED', 'HOLD', 'DONE', 'PROPOSED', 'LAND',
  'LANDED', 'MERGED', 'RUNNING', 'STARTING', 'QUEUED', 'WAITING', 'FAILED',
  'CANCELLED', 'SPLIT-PARENT', 'HELD', 'PUBLISHING', 'PUBLISHED', 'FINISHED',
  'PUBLISH_UNKNOWN', 'DISPATCHED', 'IN-PROGRESS', 'WORKING',
]);

const count = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** Each waiting job can contribute at most once to a given reason. */
export function marketBlockedCodes(value: unknown, waitingElsewhere: number): Record<string, number> {
  const out: Record<string, number> = {};
  if (!isRecord(value)) return out;
  for (const [code, n] of Object.entries(value)) {
    if (Object.keys(out).length >= MAX_MARKET_CODES) break;
    if (MARKET_REASON_CODE.test(code) && count(n) && n > 0 && n <= waitingElsewhere) out[code] = n;
  }
  return out;
}

/**
 * Bump one market reason code's count in a `Record<string, number>` tally.
 * Reason codes reach these tallies only through the `MARKET_REASON_CODE`
 * shape — journal-supplied strings such as a `skipped_empty` verdict's
 * `reason` or an empty-retry lane block — and that shape admits
 * `constructor`, the one Object.prototype member spelling it reaches. A
 * plain `{}` tally resolves the inherited constructor through `in`,
 * `!== undefined` and `?? 0` reads, and `+ by` then concatenates a string
 * into a field every consumer types as a number; own-property checks keep
 * every tally numeric. A code already counted still updates past the cap
 * while a new one respects it. `cap` bounds distinct codes where the fold
 * sets one (MAX_MARKET_CODES); pass null where the tally is bounded by its
 * input rows instead — the per-tick derived maps the replay builds carry
 * no code cap.
 */
export const bumpMarketCode = (tally: Record<string, number>, code: string, by = 1, cap: number | null = MAX_MARKET_CODES): void => {
  const own = Object.hasOwn(tally, code);
  if (!own && cap !== null && Object.keys(tally).length >= cap) return;
  const prior = own ? (tally[code] ?? 0) : 0;
  tally[code] = prior + by;
};

/** Usable lane observations in a decoded unfed_capacity row. */
export function unfedTickLanes(row: Record<string, unknown>): { lane: string; slots: number; blocked: Record<string, number> }[] {
  if (!isRecord(row.lanes)) return [];
  const waiting = count(row.waiting) ? row.waiting : null;
  const snapshot = [];
  for (const [lane, value] of Object.entries(row.lanes)) {
    if (!MARKET_RECORDED_LANE.test(lane) || !isRecord(value) || value.unfed !== true || value.held === true
      || !count(value.headroom) || value.headroom === 0
      || !count(value.waiting_elsewhere) || value.waiting_elsewhere === 0) continue;
    if (waiting !== null && value.waiting_elsewhere > waiting) continue;
    if (count(value.running) && count(value.target) &&
        value.headroom !== Math.max(0, value.target - value.running)) continue;
    snapshot.push({
      lane,
      slots: Math.min(value.headroom, value.waiting_elsewhere),
      blocked: marketBlockedCodes(value.blocked, value.waiting_elsewhere),
    });
  }
  return snapshot;
}

const finite = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

const MARKET_TIERS: Readonly<Record<string, number>> = { fast: 0, mid: 1, work: 2, frontier: 3 };
const MARKET_COSTS: Readonly<Record<string, number>> = { local: 0, included: 1, metered: 2 };
const MARKET_DATA: Readonly<Record<string, number>> = { public: 0, internal: 1, confidential: 2, restricted: 3 };
const MARKET_BUILTIN = new Set(['codex-personal', 'claude', 'devin', 'claude-api', 'codex-local', 'omlx']);
const MARKET_LOCAL = new Set(['codex-local', 'omlx']);
const METERED_API_LANES = new Set(['claude-api', 'openai-api']);
const MARKET_CAP = /^(?:[a-z][a-z0-9-]*|secrets:[A-Za-z0-9_.-]+)$/;
const MARKET_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
/** work_market preferred_lane spelling: lowercase lane ids only. */
export const MARKET_LANE_ID = /^[a-z][a-z0-9-]*$/;
/** Market lanes that execute only on this host (`local_execution_required` in
 * the market): a node never takes their ready rows. */
export const LOCAL_LANES: ReadonlySet<string> = MARKET_LOCAL;
/** The node cap a ready lane needs on a remote computer, or null when the lane
 * only runs on this host or on an API key. The claim bridge and the read-only
 * planners (`phm nodes plan`/`offload`, the fleet resource plan) share this
 * map so advice matches what a node can actually be offered. */
export function remoteLaneCap(lane: string): string | null {
  if (LOCAL_LANES.has(lane)) return null;
  if (lane === 'codex' || lane.startsWith('codex-')) return 'codex';
  if (lane === 'claude' || (lane.startsWith('claude-') && lane !== 'claude-api')) return 'claude';
  return null;
}
/**
 * Whether a market-resolved lane hint reads as lane-open supply for the
 * lanes in `knownLanes` — the lane set the caller counts supply for
 * (status.json's lanes, which mirror the dispatcher's view). work_market's
 * choose() gives a hint naming no lane in its view (`pref not in view`,
 * journaled `unknown_preference`) the same eligibility and ranking as an
 * open row: `lane != pref` holds for every lane either way, the local
 * lanes reject both spellings via `local_opt_in_required`, and no other
 * eligibility check reads the hint — so the row routes exactly like open
 * work and only the recorded override reason differs. Supply accounting
 * must therefore count it as shared supply every non-local lane may take,
 * never as hinted supply for a lane that does not run — and never drop it.
 * The local-execution hints (`codex-local`, `omlx`) are the exception:
 * with their lane absent from the view every lane rejects them
 * `local_execution_required`, so they are dead supply, not open work.
 * `hint` is a resolved non-empty hint; callers bucket `null`/empty
 * themselves.
 */
export function marketHintIsOpen(hint: string, knownLanes: ReadonlySet<string>): boolean {
  return !knownLanes.has(hint) && !LOCAL_LANES.has(hint);
}
const MAX_REQUIREMENTS = 8192;

const rank = (table: Readonly<Record<string, number>>, key: string): number | undefined =>
  Object.hasOwn(table, key) ? table[key] : undefined;
const known = (table: Readonly<Record<string, number>>, key: unknown): key is string =>
  typeof key === 'string' && rank(table, key) !== undefined;

/** dispatchd's candidate-gate rejection legs, in the dispatcher's `and` order:
 * the repo clone under ~/Projects/ashlrai, then the prompt cell's realpath
 * under the literal queue/prompts/ prefix, then the prompt file itself. */
export type ReadyAdmissionReason = 'repo_missing' | 'prompt_outside_prompts' | 'prompt_missing';
/** Precomputed candidate-gate verdicts keyed by readyAdmissionKey — only
 * rejected (repo, prompt) pairs appear; an absent key means the gate
 * admitted the row or was never evaluated on this host. */
export type ReadyAdmission = ReadonlyMap<string, ReadyAdmissionReason>;
/** The (repo, prompt) cell pair dispatchd's candidate gate probes for one row. */
export function readyAdmissionKey(repo: string, prompt: string): string {
  return `${repo}\0${prompt}`;
}

/** Raw text of the dispatcher's market inputs; absent files stay null. */
export interface UnfedMarketInputs {
  /** queue/slots.json: host executor advertisements. */
  slots?: string | null;
  /** models.json at the runs root: configured model keys filter lane tiers. */
  models?: string | null;
  /** queue/budget-overrides.json: per-lane quota readings — remainingPct/
   * creditsRemaining for the market's quota_exhausted check, and the raw
   * weekly_used_pct/reset_at pair dispatchd's usage_verdict paces routine
   * claims against. */
  budget?: string | null;
  /** queue/adaptive.json: optional host signals; needs nowMs to prove freshness. */
  adaptive?: string | null;
  /** HOLD at the runs root: operator-held lane names. */
  hold?: string | null;
  /** queue/router-queue.md: `(attrs)` envelopes resolve spec-less ready rows' requirements, and its `- READY <id>` P0/critical lines mark the jobs dispatchd's lane_admission lets spend a lane's 95% weekly-quota reserve. */
  routerQueue?: string | null;
  /** bin/batch-sessions.json at the runs root: the dispatcher's Devin routing scope (devin_route). */
  batchSessions?: string | null;
  /** queue/claude-recoveries.json: recovery children the dispatcher excludes from claude/metered lanes. */
  claudeRecoveries?: string | null;
  /** state/resource-live.json at the runs root: promotional windows that keep API lanes' included cost class. */
  resourceLive?: string | null;
  /** queue/prompts/<job>.md bodies — with the runs-root <job>.prompt fallback
   * already applied — keyed by job id, for rows whose router-queue.md envelope
   * is absent. dispatchd's `_size_hint` reads the same files for its
   * prompt-file leg; a job missing from the map keeps an unmodelled (null)
   * size hint exactly like a caller that never looked. */
  promptTexts?: ReadonlyMap<string, string> | null;
  /** dispatchd's candidate-gate verdicts — the repo clone under
   * ~/Projects/ashlrai, the prompt cell's realpath under the literal
   * queue/prompts/ prefix and the prompt file itself — keyed by
   * readyAdmissionKey(repoCell, prompt) with only rejected pairs present.
   * readReadyAdmission computes them because this replay never touches the
   * filesystem; absent or null keeps the gate unmodelled and those rows
   * count as waiting exactly like before. */
  admission?: ReadyAdmission | null;
  /** dispatchd's per-job empty-retry lane blocks — the lane -> failure
   * reason map empty_retry_blocks derives from metrics/jobs.jsonl for this
   * job's claim identity — keyed by job id with only blocked jobs present.
   * readReadyRetryBlocks computes them; absent or null keeps the gate
   * unmodelled and rows count exactly like before. */
  retryBlocks?: ReadonlyMap<string, ReadonlyMap<string, string>> | null;
  /** dispatchd's job-level empty-gate declines — the reason code each job's
   * newest live `skipped_empty` jobs.jsonl verdict records — keyed by job
   * id. emptyGateSkips folds them; absent or null keeps the gate unmodelled
   * and rows count exactly like before. */
  emptySkips?: ReadonlyMap<string, string> | null;
  /** dispatchd's pre-market dead-supply drops — the reason code each job
   * id carries when the dispatcher removes its ready row before the market
   * sees it: `retired` (queue/RETIRED or a router-queue.md RETIRED line),
   * `result_pr` (the job's publish receipt already says RESULT PR),
   * `result_empty` (a RESULT EMPTY receipt on an RQ-DRAIN job) or
   * `batch_leased` (a running batch holds the job's .batched lease).
   * readReadyDeadJobs computes them; absent or null keeps the gate
   * unmodelled and rows count exactly like before. */
  deadJobs?: ReadonlyMap<string, string> | null;
  /** dispatchd's finished-worktree deferrals — the reason code each job
   * id carries while its ~/Projects/ashlrai/wt/<job> directory still
   * awaits reap without a queue/keep.txt or supervisor-receipt exemption.
   * readReadyWorktrees computes them; absent or null keeps the gate
   * unmodelled and rows count exactly like before. */
  worktrees?: ReadonlyMap<string, string> | null;
  /** dispatchd's ACTIVE_LAUNCHES membership — the job ids whose newest
   * launch or launch_dedupe-claim receipt in metrics/jobs.jsonl has no
   * finish/launch_terminal release (activeLaunchJobs). dispatchd checks
   * the set per ready row before the market runs and defers a member as
   * `active-attempt` on every lane; absent or null keeps the gate
   * unmodelled and rows count exactly like before. */
  activeAttempts?: ReadonlySet<string> | null;
  /** dispatchd's duplicate-request deferrals — the owner job id each ready
   * row's request_hash matches in an ACTIVE_LAUNCHES claim's recorded
   * request_hashes (readReadyDuplicateRequests). dispatchd checks the fold
   * per ready row after the retired drop and before the RESULT/lease
   * drops, deferring a match as `duplicate-request` on every lane; absent
   * or null keeps the gate unmodelled and rows count exactly like before. */
  duplicateRequests?: ReadonlyMap<string, string> | null;
  /** dispatchd's repo-priority pause verdicts — the job ids whose repo
   * column repo_key()s to a repo the published queue/repo-shares.json marks
   * `pause` (readReadyRepoPauses). dispatchd checks repo_priority FIRST in
   * the launch fill's per-row gate order — before the claude-recovery drop,
   * ACTIVE_LAUNCHES, retired(), the recut/duplicate/RESULT/lease checks,
   * the empty gate and market selection — deferring a paused repo's rows
   * every tick on every lane; absent or null keeps the gate unmodelled and
   * rows count exactly like before. */
  repoPauses?: ReadonlySet<string> | null;
  /** dispatchd's parent-active deferrals — the job ids that are undone
   * `-CR1` recovery children whose parent is provably still active: in
   * queue/run's `.reaping` set, in ACTIVE_LAUNCHES, or holding a
   * ~/Projects/ashlrai/wt/<parent> dir (readReadyRecoveryWaits). dispatchd
   * checks the child right after the claude-recovery drop and before
   * ACTIVE_LAUNCHES, deferring it every tick while the parent union —
   * alive | reaping | publishing | ACTIVE_LAUNCHES | wt/<parent> — holds;
   * the replay models the runs-root and host legs, so a parent alive only
   * through dispatchd's process scan stays unmodelled — a lower bound,
   * never a guessed wait. Absent or null keeps the gate unmodelled and
   * rows count exactly like before. */
  recoveryWaits?: ReadonlySet<string> | null;
  /** dispatchd's DONE-NOOP candidate verdicts — the job id -> reason code
   * (`already_merged`, `target_pr_merged`, `target_pr_closed`,
   * `source_prs_terminal`) the launch fill records when a ready row's work
   * already landed: a merged_jobs receipt or a terminal_target source/target
   * PR (readReadyTerminalNoops). dispatchd removes these rows before the
   * market ranks them — ahead of the repo-priority pause and every later
   * per-row gate — so a live verdict makes derivedRowCodes emit the reason
   * alone on every lane. Absent or null keeps the gate unmodelled and rows
   * count exactly like before. */
  terminalNoops?: ReadonlyMap<string, string> | null;
  /** dispatchd's coded precheck/dupcheck DONE-NOOP declines — the job ids
   * whose newest live skip-gate ledger verdict is a coded `skipped_empty`/
   * `precheck_skip` row (precheckGateSkips). dispatchd drops those rows in
   * the launch fill's last per-job gate before claim — after the empty
   * gate and batch formation — so a live verdict makes derivedRowCodes
   * emit `precheck_skip` on every lane view instead of
   * `deferred_after_selection`, beside any genuine market rejections, and
   * the row never counts as feedable or launchable. Absent or null keeps
   * the gate unmodelled and rows count exactly like before. */
  precheckSkips?: ReadonlySet<string> | null;
  /** dispatchd's launch_hold verdicts — the job id -> reason code
   * (`launch_retry_wait` while a recorded launch-failure backoff still
   * holds the row, `launch_gave_up` once its bounded attempt budget is
   * spent) readReadyLaunchHolds derives from queue/launch-retries.json
   * keyed by launch_retry_key(job, prompt). dispatchd consults the hold
   * right after the finished-worktree mark and before the parked and
   * repair-freshness checks — only market-chosen, pacing-admitted,
   * worktree-clear rows reach it — so a live verdict makes derivedRowCodes
   * emit the code instead of `deferred_after_selection` on every lane
   * view where the row would otherwise defer, and the row never counts as
   * feedable or launchable there. Absent or null keeps the gate
   * unmodelled and rows count exactly like before. */
  launchHolds?: ReadonlyMap<string, string> | null;
  /** dispatchd's precheck park verdicts — the job id -> lane whose
   * normalized-line key still matches the job's queue/precheck-parked.json
   * entry while its retry_at backoff is future (readReadyParks). Because
   * park_key embeds the market's chosen lane, the park holds only while
   * dispatchd re-chooses that lane: derivedRowCodes emits `precheck_parked`
   * only on the matching lane's view, replacing `deferred_after_selection`
   * there like the other post-choose gates. Absent or null keeps the gate
   * unmodelled and rows count exactly like before. */
  parks?: ReadonlyMap<string, string> | null;
  /** dispatchd's recut admission verdicts — the job id -> reason code
   * (`recut_already_merged` when another identity sharing the row's
   * (pr, headSha) key already has a merged_jobs receipt, `recut_in_flight`
   * while a different identity job holding the key is still active)
   * readReadyRecuts derives from queue/recut-loop.jsonl plus the jobs
   * ledger's merged fold and ACTIVE_LAUNCHES. dispatchd asks decide() per
   * ready row right after retired() and before the duplicate-request
   * check — only the literal `phantom` repo column reaches it — so a live
   * verdict makes derivedRowCodes emit the code on every lane view like
   * the other pre-market gates. Absent or null keeps the gate unmodelled
   * and rows count exactly like before. */
  recuts?: ReadonlyMap<string, string> | null;
  /** dispatchd's fix_main/drain same-target in-flight deferrals — the job
   * id -> `fix_main_in_flight` | `drain_in_flight` code each ready row
   * carries while a still-running sibling holds its target
   * (readReadyTargetInflight). dispatchd checks the two sets after the
   * dead-supply drops and the disk reuse-only mark but before the market
   * chooses, deferring (`rest.append`) on every lane; absent or null keeps
   * the gate unmodelled and rows count exactly like before. */
  targetWaits?: ReadonlyMap<string, string> | null;
  /** dispatchd's post-choose in-flight deferral — the job id ->
   * `job_in_flight` code each ready row carries while its OWN job still
   * sits in dispatchd's alive/reaping/publishing sets
   * (readReadyInflight). dispatchd re-checks that membership right after
   * the market chooses a lane — ahead of the omlx, pacing, codex-local,
   * worktree, launch-hold, parked, freshness, empty-gate, batch and
   * precheck legs — so a live verdict makes derivedRowCodes emit the code
   * instead of `deferred_after_selection` on every lane view where the
   * row would otherwise defer, and the row never counts as feedable or
   * launchable there. Absent or null keeps the gate unmodelled and rows
   * count exactly like before. */
  inflight?: ReadonlyMap<string, string> | null;
  /** Evaluation instant (epoch ms); adaptive signals older than 300 s are ignored, status.json's last_tick freshness is judged against it, and the weekly-quota pacing gate measures each lane's reset_at window from it. */
  nowMs?: number;
  /** status.json admission.local_mid — codex-local mid-tier jobs holding slots at the tick; absent or null stays unknown. */
  localMid?: number | null;
  /** status.json admission.local_mid_cap — dispatchd's codex-local mid-tier cap (already published); absent or null stays unknown. */
  localMidCap?: number | null;
  /** status.json admission.codex_local_healthy — dispatchd's codex-local loopback probe verdict this tick; absent or null stays unknown. */
  codexLocalHealthy?: boolean | null;
  /**
   * dispatchd's desktop-update interlock, probed at report time the way the
   * disk gate is. `desktop_update_interlock.held` lstats
   * `~/.ashlr/DESKTOP_UPDATE_STOP` and skips the launch fill without writing
   * any status.json field — the one market stop the tick cannot explain
   * itself. True names that cause when an `admission_stopped` verdict
   * arrives with no recorded reason. Absent, null or false leaves the
   * reason unknown rather than guessed.
   */
  desktopInterlock?: boolean | null;
}

/**
 * The codex-local gate scalars status.json's admission block publishes for the
 * market replay: `local_mid` (mid-tier codex-local jobs holding slots) and
 * `local_mid_cap` beside dispatchd's `codex_local_healthy` loopback verdict.
 * The admission block is per-tick evidence only while its `ts` still names the
 * status document's `last_tick` — the same guard fleetStopVerdict applies — so
 * a stale or foreign block yields unknowns, never guessed counts. Each field
 * validates independently: a malformed count or flag reads null.
 */
export function admissionLocalGates(admission: unknown, lastTick?: unknown): {
  localMid: number | null;
  localMidCap: number | null;
  codexLocalHealthy: boolean | null;
} {
  const none = { localMid: null, localMidCap: null, codexLocalHealthy: null };
  if (!isRecord(admission)) return none;
  if (admission.ts !== undefined && admission.ts !== lastTick) return none;
  const int = (value: unknown): number | null =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
  return {
    localMid: int(admission.local_mid),
    localMidCap: int(admission.local_mid_cap),
    codexLocalHealthy: typeof admission.codex_local_healthy === 'boolean' ? admission.codex_local_healthy : null,
  };
}

/** The market-resolved requirement fields of one runnable ready row. */
export interface ReadyMarketFields {
  /** Resolved preferred lane (requirements preferred_lane, else the column hint); null is open. */
  hint: string | null;
  needs: string[];
  /** Repo name when the row or its requirements name a valid one. */
  repo: string | null;
  minTier: string | null;
  maxTier: string | null;
  maxCostClass: string | null;
  dataClass: string | null;
}

/** One runnable ready.tsv row with its resolved market requirements. */
export interface ReadyMarketRow extends ReadyMarketFields {
  /** The row's job id — its first cell. */
  id: string;
  /** The prompt path — the row's fifth cell; launch checks require the file. */
  prompt: string;
  /** Column tier; always a market tier — other rows are rejected before parsing finishes. */
  tier: string;
  /** The row's raw repo column — the value dispatchd's per-job gates see (f[1]),
   * which can differ from the resolved `repo` when the column is empty and the
   * requirements spec names one. */
  repoCell: string;
  /** The raw ready.tsv line the row parsed from — dispatchd's per-job gates
   * that hash queue input (the precheck park key's normalized line) rebuild
   * from these exact cells, so the replay keeps them verbatim. */
  line: string;
  /** dispatchd's `_size_hint`: the `size<=N` bound of the job's
   * router-queue.md `(attrs)` envelope — N when declared, Infinity when the
   * envelope exists without one (it shadows the prompt-file fallback) — or,
   * when no envelope matched, the same bound read from the job's prompt body
   * (`promptTexts`): N or Infinity, since dispatchd's math.inf covers "no
   * matching line" and "no size<= declaration" alike. Null only when the
   * caller supplied no prompt text for the row — the size stays unmodelled. */
  sizeHint: number | null;
  /** dispatchd's per-job `retry_blocks`: the lanes this job's latest empty
   * attempt blocks, lane -> failure reason. Null when the caller supplied
   * no evidence (unmodelled) or the job has no live blocks — both read the
   * same in derivedRowCodes, which needs only the lane lookup and the
   * map's non-emptiness for `empty_retry_requires_included_capacity`. */
  retryBlocks?: ReadonlyMap<string, string> | null;
  /** dispatchd's empty-gate decline code for this job (its newest live
   * `skipped_empty` ledger verdict), or null/absent when the gate has no
   * recorded verdict — unmodelled and clean verdicts read the same. */
  emptySkip?: string | null;
  /** dispatchd's pre-market dead-supply drop code for this job (`retired`,
   * `result_pr`, `result_empty` or `batch_leased`), or null/absent when
   * the dispatcher has no recorded drop — unmodelled and live rows read
   * the same. */
  deadCode?: string | null;
  /** dispatchd's finished-worktree deferral code for this job
   * (`worktree_pending_reap`), or null/absent when the gate has no
   * verdict — unmodelled and clean read the same. */
  worktreeCode?: string | null;
  /** dispatchd's ACTIVE_LAUNCHES membership for this job — true while its
   * newest launch/launch_dedupe-claim receipt has no finish or
   * launch_terminal release (activeLaunchJobs). Null/absent when the
   * caller supplied no evidence — unmodelled and clean read the same. */
  activeAttempt?: boolean | null;
  /** dispatchd's duplicate-request repeatOf for this job — the owner job
   * id whose live claim already holds this row's request_hash
   * (readReadyDuplicateRequests), including a self-match so
   * derivedRowCodes can apply dispatchd's `owner != j` exception where the
   * dispatcher applies it. Null/absent when the caller supplied no
   * evidence or the job's request is unclaimed — unmodelled and clean
   * read the same. */
  duplicateOwner?: string | null;
  /** dispatchd's repo-priority pause verdict for this job — true while the
   * row's repo column repo_key()s to a repo the published repo_shares marks
   * `pause` (readReadyRepoPauses). dispatchd checks the pause before every
   * other per-row gate, so a live verdict makes derivedRowCodes emit
   * `repo_paused` ahead of all of them. Null/absent when the caller
   * supplied no evidence or the repo is not paused — unmodelled and clean
   * read the same. */
  repoPaused?: boolean | null;
  /** dispatchd's parent-active deferral verdict for this job — true while
   * the row is an undone `-CR1` recovery child whose parent is provably
   * still active (readReadyRecoveryWaits: `.reaping`, ACTIVE_LAUNCHES or a
   * live wt/<parent> dir — the replay's modelled legs of dispatchd's
   * alive|reaping|publishing|ACTIVE_LAUNCHES|wt union). Null/absent when
   * the caller supplied no evidence or no modelled leg holds the parent —
   * unmodelled and clean read the same. */
  parentActive?: boolean | null;
  /** dispatchd's DONE-NOOP candidate verdict for this job — the reason code
   * the launch fill records when the row's work already landed
   * (`already_merged`, `target_pr_merged`, `target_pr_closed` or
   * `source_prs_terminal`; readReadyTerminalNoops). dispatchd removes these
   * rows before the market ranks them — ahead of the repo-priority pause and
   * every later per-row gate — so a live verdict makes derivedRowCodes emit
   * the reason alone on every lane. Null/absent when the caller supplied no
   * evidence or the job is not terminal — unmodelled and clean read the
   * same. */
  terminalCode?: string | null;
  /** dispatchd's coded precheck/dupcheck DONE-NOOP decline verdict for
   * this job — true while its newest live skip-gate ledger row is a coded
   * `skipped_empty`/`precheck_skip` decline (precheckGateSkips). Null/
   * absent when the caller supplied no evidence or the job holds no live
   * decline — unmodelled and clean read the same. */
  precheckSkip?: boolean | null;
  /** dispatchd's launch_hold verdict for this job — `launch_retry_wait`
   * while its recorded launch-failure backoff still holds the row, or
   * `launch_gave_up` once the bounded attempt budget is spent
   * (readReadyLaunchHolds over queue/launch-retries.json). Null/absent
   * when the caller supplied no evidence or the job carries no live hold
   * — unmodelled and clean read the same. */
  launchHold?: string | null;
  /** dispatchd's precheck park verdict for this job — the lane whose
   * normalized-line key still matches the job's queue/precheck-parked.json
   * entry while its retry_at backoff is future (readReadyParks). Because
   * park_key embeds the market's chosen lane, the park holds only while
   * dispatchd re-chooses that lane, so the verdict is per-lane: derivedRowCodes
   * emits `precheck_parked` only on this lane's view. Null/absent when the
   * caller supplied no evidence, the key no longer matches, or the backoff
   * is due — unmodelled and clean read the same. */
  parkedLane?: string | null;
  /** dispatchd's recut admission verdict for this job — `recut_already_merged`
   * when another identity sharing its (pr, headSha) key already has a
   * merged_jobs receipt (the skip leg drops the row before the market), or
   * `recut_in_flight` while a different identity job holding the key is
   * still active (the defer leg requeues it every tick). Only the literal
   * `phantom` repo column reaches decide(), and a job never defers against
   * itself. Null/absent when the caller supplied no evidence or the row is
   * not gated — unmodelled and clean read the same. */
  recutCode?: string | null;
  /** dispatchd's fix_main/drain same-target in-flight deferral code for
   * this job — `fix_main_in_flight` while another fix-main job for the
   * row's repo is still running, `drain_in_flight` while a drain job for
   * the row's (repo, PR) is (readReadyTargetInflight). Null/absent when
   * the caller supplied no evidence or no sibling holds the target —
   * unmodelled and clean read the same. */
  targetWaitCode?: string | null;
  /** dispatchd's post-choose in-flight deferral code for this job —
   * `job_in_flight` while the row's own job still sits in dispatchd's
   * alive/reaping/publishing sets (readReadyInflight: the `.reaping`
   * markers and `.dispatched` grace marks verbatim, plus `.base` records
   * still lacking publish evidence). Null/absent when the caller supplied
   * no evidence or the job is not in flight — unmodelled and clean read
   * the same. */
  inflightCode?: string | null;
}

const parseJson = (text: string | null | undefined): unknown => {
  if (text === null || text === undefined) return null;
  try { return JSON.parse(text); } catch { return null; }
};

const JOB_ID = /^[A-Za-z0-9._-]+$/;
const SPEC_KEYS = new Set(['preferred_lane', 'needs', 'min_tier', 'max_tier', 'max_cost_class',
  'data_class', 'work_class', 'repo', 'exclusive', 'priority', 'impact']);
const WORK_CLASSES = new Set(['bulk', 'standard', 'judgment']);
const MARKET_PRIORITY = /^P[0-9]{1,6}$/;
const MARKET_FLOAT = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** work_market.from_envelope's attr reader: first `name=value` after start/space/punct. */
function envelopeField(attrs: string, name: string): string | null {
  const match = new RegExp(`(?:^|[,;\\s])${name}=([^,;\\s]+)`).exec(attrs);
  return match === null ? null : match[1]!;
}

/**
 * Port of work_market.from_envelope: build the spec dict a five-column ready row
 * inherits from its `- STATUS ... (attrs):` line in queue/router-queue.md.
 * Returns null where from_envelope raises before requirements() runs
 * (a malformed exclusive or impact). needs_gh is skipped: the dispatcher calls
 * from_envelope without a prompt, so no gh need is ever inferred here.
 */
function envelopeSpec(attrs: string): Record<string, unknown> | null {
  const spec: Record<string, unknown> = {
    preferred_lane: envelopeField(attrs, 'preferred_lane')
      ?? envelopeField(attrs, 'lane') ?? envelopeField(attrs, 'pool') ?? null,
  };
  const needs = envelopeField(attrs, 'needs');
  if (needs !== null) spec.needs = needs.replace(/^[[\]]+|[[\]]+$/g, '').split('|');
  for (const key of ['min_tier', 'max_tier', 'max_cost_class', 'data_class', 'work_class'] as const) {
    const value = envelopeField(attrs, key);
    if (value !== null) spec[key] = value;
  }
  const exclusive = envelopeField(attrs, 'exclusive');
  if (exclusive !== null) {
    if (exclusive !== 'true' && exclusive !== 'false') return null;
    spec.exclusive = exclusive === 'true';
  }
  const priority = /\bP[0-9]+\b/.exec(attrs);
  if (priority !== null) spec.priority = priority[0];
  const impact = envelopeField(attrs, 'impact');
  if (impact !== null) {
    // Python float() also accepts digit underscores; strip them before Number().
    const text = impact.trim().replace(/(?<=\d)_(?=\d)/g, '');
    if (!MARKET_FLOAT.test(text)) return null;
    const value = Number(text);
    if (!Number.isFinite(value)) return null;
    spec.impact = value;
  }
  return spec;
}

/**
 * The `(attrs)` of this job's first matching line in router-queue.md, or null.
 * Same shape as dispatchd's per-row re.search over PRIORITY_QUEUE.
 */
function envelopeAttrs(routerQueue: string | null | undefined, job: string): string | null {
  if (routerQueue === null || routerQueue === undefined || !routerQueue.includes(job)) return null;
  const match = new RegExp(
    `^- [A-Z][A-Z-]* (?:[A-Za-z0-9._:@/-]+ )*?${escapeRe(job)}(?: r\\d+)? \\(([^)\\n]*)\\):`,
    'm',
  ).exec(routerQueue);
  return match === null ? null : match[1]!;
}

/**
 * dispatchd's `_size_hint` prompt-file leg: the `size<=N` bound declared on
 * the job's own `^JOB(rN)? (attrs):` line inside its prompt body, or Infinity
 * when the body carries no such declaration — Python's math.inf covers both
 * "no matching line" and "a matching line without size<=". The caller decides
 * which file served the body (queue/prompts/<job>.md, the row's own prompt
 * path under that directory, then the runs-root <job>.prompt fallback).
 */
export function promptSizeHint(job: string, promptText: string): number {
  const match = new RegExp(`^${escapeRe(job)}(?: r\\d+)? \\(([^)\\n]*)\\):`, 'm').exec(promptText);
  if (match === null) return Infinity;
  const size = /(?:^|[,;\s])size<=([0-9]+)(?=[,;\s]|$)/.exec(match[1]!);
  return size === null ? Infinity : Number(size[1]);
}

/**
 * The spec a spec-less (five-column) ready row inherits from its
 * router-queue.md `(attrs)` envelope, resolved like dispatchd's routed pass:
 * a matching envelope replaces the requirements wholesale — its
 * preferred_lane (or explicit open) decides the hint and the lane column is
 * never consulted — while no match returns null so the caller falls back to
 * work_market.requirements on the row itself (the lane column). 'invalid'
 * where from_envelope or requirements would reject the row before the
 * market sees it (a malformed exclusive or impact).
 */
export function readyEnvelopeSpec(
  routerQueue: string | null | undefined, job: string,
): Record<string, unknown> | 'invalid' | null {
  const attrs = envelopeAttrs(routerQueue, job);
  if (attrs === null) return null;
  return envelopeSpec(attrs) ?? 'invalid';
}

/**
 * Strict port of work_market.requirements: returns the row's resolved fields,
 * or null where the Python raises (unknown key, malformed field, tier order,
 * repo disagreement). The dispatcher drops such rows before the market sees
 * them, so they are invalid rather than open. Exported for lane-console's
 * ready.tsv dialect, which must resolve the same effective lane hint.
 */
export function resolveReadyMarketRow(cols: string[], spec: Record<string, unknown>):
  ReadyMarketFields | null {
  if (Object.keys(spec).some(key => !SPEC_KEYS.has(key))) return null;
  const has = (key: string): boolean => Object.hasOwn(spec, key);
  let hint: string | null;
  if (has('preferred_lane')) {
    const value = spec.preferred_lane;
    if (value === null) hint = null;
    else if (typeof value === 'string' && MARKET_LANE_ID.test(value)) hint = value;
    else return null;
  } else {
    const lane = cols[2] ?? '';
    if (lane === '') hint = null;
    else if (MARKET_LANE_ID.test(lane)) hint = lane;
    else return null;
  }
  let needs: string[] = [];
  if (has('needs')) {
    const value = spec.needs;
    if (!Array.isArray(value) || value.length > 64
      || !value.every(n => typeof n === 'string' && n.length <= 128 && MARKET_CAP.test(n))) return null;
    needs = [...value as string[]];
  }
  const tierField = (key: 'min_tier' | 'max_tier'): string | null | false => {
    if (!has(key)) return null;
    const value = spec[key];
    return known(MARKET_TIERS, value) ? value : false;
  };
  const minTier = tierField('min_tier');
  const maxTier = tierField('max_tier');
  if (minTier === false || maxTier === false) return null;
  if (minTier !== null && maxTier !== null
    && (rank(MARKET_TIERS, minTier) ?? 0) > (rank(MARKET_TIERS, maxTier) ?? 0)) return null;
  if ((has('data_class') && !known(MARKET_DATA, spec.data_class))
    || (has('work_class') && !(typeof spec.work_class === 'string' && WORK_CLASSES.has(spec.work_class)))
    || (has('max_cost_class') && !known(MARKET_COSTS, spec.max_cost_class))
    || (has('exclusive') && typeof spec.exclusive !== 'boolean')
    || (has('priority') && !(typeof spec.priority === 'string' && MARKET_PRIORITY.test(spec.priority)))
    || (has('impact') && !(typeof spec.impact === 'number' && Number.isFinite(spec.impact)))) return null;
  const rowRepo = (cols[1] ?? '') === '' ? null : cols[1]!;
  let repo: string | null = null;
  if (has('repo') && spec.repo !== null && spec.repo !== undefined) {
    if (typeof spec.repo !== 'string' || !MARKET_NAME.test(spec.repo)) return null;
    if (rowRepo !== null && spec.repo !== rowRepo) return null;
    repo = spec.repo;
  }
  if (rowRepo !== null && MARKET_NAME.test(rowRepo)) repo = rowRepo;
  return {
    hint, needs, repo, minTier, maxTier,
    maxCostClass: has('max_cost_class') && known(MARKET_COSTS, spec.max_cost_class) ? spec.max_cost_class : null,
    dataClass: has('data_class') && known(MARKET_DATA, spec.data_class) ? spec.data_class : null,
  };
}

/**
 * The requirements JSON cell of a dispatcher ready row: the parsed spec
 * record, 'invalid' where work_market.requirements would reject it before
 * the market sees the row (not JSON, not an object, over the size bound), or
 * null when the row carries no requirements column.
 */
export function readySpecCell(cell: string | undefined): Record<string, unknown> | 'invalid' | null {
  if (cell === undefined) return null;
  if ([...cell].length > MAX_REQUIREMENTS) return 'invalid';
  try {
    const value: unknown = JSON.parse(cell);
    return isRecord(value) ? value : 'invalid';
  } catch { return 'invalid'; }
}

/**
 * One ready.tsv line's market verdict, shared by every ready-row reader.
 * Returns null when the line is not a dispatcher market row at all — blank,
 * comment, parked, or shorter than the five-column job/repo/lane/tier/prompt
 * shape — so tolerant readers can apply their own dialect to it; 'invalid'
 * when the row carries the dispatcher's shape but work_market.requirements
 * would reject it before the market sees it (bad job id, repo or tier, or a
 * malformed spec/envelope — dead work, never supply); otherwise the resolved
 * market row, whose `hint` is null for lane-open supply. Status-first rows
 * (`READY job lane ...`) share the file but are not dispatcher jobs — the
 * KNOWN_STATUSES check below returns null for them, exactly like countReady's
 * pre-filter. `admission` optionally carries dispatchd's candidate-gate
 * verdicts (readReadyAdmission): the repo clone, prompt realpath prefix and
 * prompt file probes the dispatcher runs before requirements(), so a
 * rejected (repo, prompt) pair is 'invalid' here exactly like dispatchd's
 * `bad` count; absent keeps the gate unmodelled.
 */
export function readyMarketLine(
  line: string, routerQueue?: string | null, promptTexts?: ReadonlyMap<string, string> | null,
  admission?: ReadyAdmission | null,
  retryBlocks?: ReadonlyMap<string, ReadonlyMap<string, string>> | null,
  emptySkips?: ReadonlyMap<string, string> | null,
  deadJobs?: ReadonlyMap<string, string> | null,
  worktrees?: ReadonlyMap<string, string> | null,
  activeAttempts?: ReadonlySet<string> | null,
  duplicateRequests?: ReadonlyMap<string, string> | null,
  repoPauses?: ReadonlySet<string> | null,
  recoveryWaits?: ReadonlySet<string> | null,
  terminalNoops?: ReadonlyMap<string, string> | null,
  precheckSkips?: ReadonlySet<string> | null,
  launchHolds?: ReadonlyMap<string, string> | null,
  parks?: ReadonlyMap<string, string> | null,
  recuts?: ReadonlyMap<string, string> | null,
  targetWaits?: ReadonlyMap<string, string> | null,
  inflight?: ReadonlyMap<string, string> | null,
): ReadyMarketRow | 'invalid' | null {
  if (!line.trim() || line.startsWith('#')) return null;
  const cols = line.split('\t');
  if (cols.length < 5 || !cols[0] || cols[0].startsWith('PARKED-') || (cols[2] ?? '').startsWith('PARKED-')) return null;
  if (KNOWN_STATUSES.has(cols[0]!.trim().toUpperCase())) return null;
  const job = cols[0]!;
  if (!JOB_ID.test(job) || cols[1]!.includes('/')) return 'invalid';
  const tier = cols[3]!;
  if (!known(MARKET_TIERS, tier)) return 'invalid';
  // dispatchd's candidate gate probes the filesystem before requirements():
  // a row whose (repo, prompt) pair the gate rejected never reaches the
  // market there, so it is invalid here too.
  if (admission?.has(readyAdmissionKey(cols[1]!, cols[4]!))) return 'invalid';
  let spec: Record<string, unknown> = {};
  if (cols.length > 5) {
    const cell = readySpecCell(cols[5]);
    if (cell === 'invalid' || cell === null) return 'invalid';
    spec = cell;
  } else {
    // Like dispatchd's routed pass, a matching router-queue.md `(attrs)`
    // envelope replaces the requirements wholesale: its spec decides the hint
    // and the lane column is never consulted — the dispatcher's routed pass
    // writes that spec into the row's requirements cell before launch, so a
    // lane cell that is not a lane id cannot reject an enveloped row. Only a
    // spec-less row with no envelope falls back to work_market.requirements
    // on the row itself, where the lane column defaults to preferred_lane.
    const env = readyEnvelopeSpec(routerQueue, job);
    if (env === 'invalid') return 'invalid';
    if (env !== null) spec = env;
  }
  const row = resolveReadyMarketRow(cols, spec);
  if (row === null) return 'invalid';
  // dispatchd's _size_hint: the job's router-queue.md `(attrs)` envelope is
  // searched for every row — spec cell or not — and a matching envelope
  // shadows the prompt-file fallback entirely, so an envelope without
  // `size<=N` proves the unbounded hint (Infinity). With no envelope the
  // prompt body is the fallback leg: a supplied prompt text resolves to its
  // declared bound or Infinity, and a job the caller never read keeps the
  // unmodelled null.
  const attrs = envelopeAttrs(routerQueue, job);
  let sizeHint: number | null = null;
  if (attrs !== null) {
    const size = /(?:^|[,;\s])size<=([0-9]+)(?=[,;\s]|$)/.exec(attrs);
    sizeHint = size === null ? Infinity : Number(size[1]);
  } else {
    const promptText = promptTexts?.get(job);
    if (promptText !== undefined) sizeHint = promptSizeHint(job, promptText);
  }
  return {
    ...row, id: job, prompt: cols[4]!, tier, repoCell: cols[1] ?? '', line, sizeHint,
    retryBlocks: retryBlocks?.get(job) ?? null,
    emptySkip: emptySkips?.get(job) ?? null,
    deadCode: deadJobs?.get(job) ?? null,
    worktreeCode: worktrees?.get(job) ?? null,
    activeAttempt: activeAttempts?.has(job) === true ? true : null,
    duplicateOwner: duplicateRequests?.get(job) ?? null,
    repoPaused: repoPauses?.has(job) === true ? true : null,
    parentActive: recoveryWaits?.has(job) === true ? true : null,
    terminalCode: terminalNoops?.get(job) ?? null,
    precheckSkip: precheckSkips?.has(job) === true ? true : null,
    launchHold: launchHolds?.get(job) ?? null,
    parkedLane: parks?.get(job) ?? null,
    recutCode: recuts?.get(job) ?? null,
    targetWaitCode: targetWaits?.get(job) ?? null,
    inflightCode: inflight?.get(job) ?? null,
  };
}

/**
 * Parse dispatcher ready.tsv rows (job, repo, lane hint, tier, prompt[, requirements]).
 * Parked rows, comments and short rows are skipped exactly like readyHints; rows
 * the dispatcher's ok-check or work_market.requirements would reject are counted
 * in `invalid` and never reach the market. Five-column rows resolve their spec
 * from the matching router-queue.md envelope; dispatchd then re-validates that
 * spec against the row's own fields (market_specs), so the repo column still
 * feeds spec.repo — repo_unserved is scored by the real repo, not dropped.
 * `admission` carries dispatchd's candidate-gate verdicts through to
 * readyMarketLine; absent keeps the filesystem legs unmodelled.
 * `retryBlocks` carries dispatchd's per-job empty-retry lane blocks through
 * the same way (readReadyRetryBlocks); absent keeps that gate unmodelled.
 * `emptySkips` carries dispatchd's job-level empty-gate decline codes the
 * same way (emptyGateSkips); absent keeps that gate unmodelled.
 * `deadJobs` carries dispatchd's pre-market dead-supply drop codes the
 * same way (readReadyDeadJobs); absent keeps that gate unmodelled.
 * `worktrees` carries dispatchd's finished-worktree deferral codes the
 * same way (readReadyWorktrees); absent keeps that gate unmodelled.
 * `activeAttempts` carries dispatchd's ACTIVE_LAUNCHES membership the
 * same way (activeLaunchJobs); absent keeps that gate unmodelled.
 * `duplicateRequests` carries dispatchd's duplicate-request owners the
 * same way (readReadyDuplicateRequests); absent keeps that gate
 * unmodelled.
 * `repoPauses` carries dispatchd's repo-priority pause verdicts the same
 * way (readReadyRepoPauses) — the job ids whose repo the owner paused;
 * absent keeps that gate unmodelled.
 * `recoveryWaits` carries dispatchd's parent-active deferral verdicts the
 * same way (readReadyRecoveryWaits) — the job ids of undone recovery
 * children whose parent is provably still active; absent keeps that gate
 * unmodelled.
 * `terminalNoops` carries dispatchd's DONE-NOOP candidate verdicts the
 * same way (readReadyTerminalNoops) — the job id -> reason code for rows
 * whose work already landed; absent keeps that gate unmodelled.
 * `precheckSkips` carries dispatchd's coded precheck/dupcheck DONE-NOOP
 * declines the same way (precheckGateSkips) — the job ids whose newest
 * live skip-gate ledger verdict is coded; absent keeps that gate
 * unmodelled.
 * `launchHolds` carries dispatchd's launch_hold verdicts the same way
 * (readReadyLaunchHolds) — the job id -> `launch_retry_wait`/
 * `launch_gave_up` code keyed by launch_retry_key(job, prompt); absent
 * keeps that gate unmodelled.
 * `parks` carries dispatchd's precheck park verdicts the same way
 * (readReadyParks) — the job id -> lane whose normalized-line key still
 * matches the job's queue/precheck-parked.json entry while retry_at is
 * future; absent keeps that gate unmodelled.
 * `recuts` carries dispatchd's recut admission verdicts the same way
 * (readReadyRecuts) — the job id -> `recut_already_merged`/
 * `recut_in_flight` code decide() records for phantom-column rows; absent
 * keeps that gate unmodelled.
 * `inflight` carries dispatchd's post-choose own-job in-flight verdicts
 * the same way (readReadyInflight) — the job id -> `job_in_flight` code
 * for rows whose own job still sits in alive/reaping/publishing; absent
 * keeps that gate unmodelled.
 */
export function parseReadyMarketRows(
  readyTsv: string, routerQueue?: string | null, promptTexts?: ReadonlyMap<string, string> | null,
  admission?: ReadyAdmission | null,
  retryBlocks?: ReadonlyMap<string, ReadonlyMap<string, string>> | null,
  emptySkips?: ReadonlyMap<string, string> | null,
  deadJobs?: ReadonlyMap<string, string> | null,
  worktrees?: ReadonlyMap<string, string> | null,
  activeAttempts?: ReadonlySet<string> | null,
  duplicateRequests?: ReadonlyMap<string, string> | null,
  repoPauses?: ReadonlySet<string> | null,
  recoveryWaits?: ReadonlySet<string> | null,
  terminalNoops?: ReadonlyMap<string, string> | null,
  precheckSkips?: ReadonlySet<string> | null,
  launchHolds?: ReadonlyMap<string, string> | null,
  parks?: ReadonlyMap<string, string> | null,
  recuts?: ReadonlyMap<string, string> | null,
  targetWaits?: ReadonlyMap<string, string> | null,
  inflight?: ReadonlyMap<string, string> | null,
): { rows: ReadyMarketRow[]; invalid: number } {
  const rows: ReadyMarketRow[] = [];
  let invalid = 0;
  for (const line of readyTsv.split('\n')) {
    const row = readyMarketLine(line, routerQueue, promptTexts, admission, retryBlocks, emptySkips, deadJobs, worktrees, activeAttempts, duplicateRequests, repoPauses, recoveryWaits, terminalNoops, precheckSkips, launchHolds, parks, recuts, targetWaits, inflight);
    if (row === 'invalid') invalid++;
    else if (row !== null) rows.push(row);
  }
  return { rows, invalid };
}

/**
 * The dispatcher's admission-stopped waiting set (dispatchd's `_waiting` else
 * branch): when the launch gate kept the market from running, every non-parked
 * row with a valid job id and tier can count. Use the first such row per job
 * and its raw lane column. Requirements are never parsed, so spec-invalid
 * rows still wait. Status-first rows count here exactly like dispatchd's own
 * `_waiting` — deliberately unlike readyMarketLine, which models the market
 * pass those rows never reach.
 */
export function stoppedReadyHints(readyTsv: string): { waiting: number; byLane: Map<string, number> } {
  const byLane = new Map<string, number>();
  const jobs = new Set<string>();
  for (const line of readyTsv.split('\n')) {
    if (!line.trim() || line.startsWith('#')) continue;
    const cols = line.split('\t');
    if (cols.length < 5 || cols[0]!.startsWith('PARKED-') || (cols[2] ?? '').startsWith('PARKED-')) continue;
    if (!JOB_ID.test(cols[0]!) || !known(MARKET_TIERS, cols[3]!)) continue;
    const job = cols[0]!;
    if (jobs.has(job)) continue;
    jobs.add(job);
    const lane = cols[2] || '';
    byLane.set(lane, (byLane.get(lane) ?? 0) + 1);
  }
  return { waiting: jobs.size, byLane };
}

/** dispatchd's Devin routing scope (batch_sessions.load_config + devin_route):
 * null when the config file is absent or fails its schema, which leaves
 * Devin routing off and the scope gate inert — the same as the dispatcher. */
interface DevinRouteGate {
  /** batch_sessions `devin.eligible_repos`: repos Devin keeps lines for. */
  eligibleRepos: ReadonlySet<string>;
  /** batch_sessions `devin.sm_max_lines`: the declared-size bound for Devin work. */
  smMaxLines: number;
  /** batch_sessions `devin.fallback_lanes`: lanes a devin-hinted row may fall back to. */
  fallbackLanes: readonly string[];
}

/** Shared market inputs parsed once per report. */
interface MarketContext {
  slots: Record<string, unknown>;
  modelKeys: ReadonlySet<string>;
  /** lane -> quota readings, the fleet_controller.lane_quota projection.
   * `usedPct`/`resetAt` carry the raw budget-overrides weekly_used_pct
   * (validated to dispatchd's 0-100 usage_verdict domain, null when the
   * reading is missing or out of range) and reset_at epoch seconds for the
   * pacing gate; remainingPct/creditsRemaining stay the market's own
   * quota_exhausted readings. */
  quota: ReadonlyMap<string, { remainingPct: number | null; creditsRemaining: number | null;
    usedPct: number | null; resetAt: number | null }>;
  /** lane -> adaptive signal record; empty unless adaptive.json is fresh. */
  signals: Record<string, unknown>;
  holds: ReadonlySet<string>;
  /** Job ids heading P0/critical READY lines in router-queue.md — dispatchd's
   * urgent_jobs, the rows lane_admission lets spend the 95% critical reserve. */
  urgentJobs: ReadonlySet<string>;
  /** The evaluation instant in epoch seconds; null when the caller supplied
   * no nowMs — the reset-window leg of usage_verdict then stays unmodelled. */
  nowS: number | null;
  /** API lanes with an active promotional window (dispatchd `_PROMOS`). */
  promos: ReadonlySet<string>;
  /** Active claude-recovery child job ids (queue/claude-recoveries.json, done !== true). */
  recoveryChildren: ReadonlySet<string>;
  /** The Devin scope gate's config; null when batch-sessions.json keeps routing off. */
  devinRoute: DevinRouteGate | null;
  /** True when a Devin fallback lane is in the market view and unheld — the
   * dispatcher's `any(x in view and not view[x]["held"])` clause for
   * devin-hinted rows. "In view" is approximated as a builtin lane or an
   * executor-ready slots.json advertisement. */
  devinFallbackOpen: boolean;
  /** dispatchd's codex-local gate scalars from status.json's admission block
   * (admissionLocalGates): the mid-tier holder count, its cap and the
   * loopback probe verdict. Each stays null when unpublished or malformed. */
  localGates: {
    localMid: number | null;
    localMidCap: number | null;
    codexLocalHealthy: boolean | null;
  };
}

const BATCH_SESSIONS_SCHEMA = 'ashlr.batch-sessions.v1';

/** Port of batch_sessions.load_config's devin section + devin_route inputs:
 * a valid-schema file turns routing on unless `devin.route` says false;
 * absent or malformed files keep the defaults (route off). */
function devinRouteGate(text: string | null | undefined): DevinRouteGate | null {
  const raw = parseJson(text);
  if (!isRecord(raw) || raw.schema !== BATCH_SESSIONS_SCHEMA) return null;
  const dv = isRecord(raw.devin) ? raw.devin : {};
  const route = typeof dv.route === 'boolean' ? dv.route : true;
  if (!route) return null;
  const eligible = Array.isArray(dv.eligible_repos)
    ? dv.eligible_repos.filter((r): r is string => typeof r === 'string') : ['phantom'];
  const sm = dv.sm_max_lines;
  const fallback = Array.isArray(dv.fallback_lanes)
    ? dv.fallback_lanes.filter((l): l is string => typeof l === 'string'
      && l !== 'devin' && l !== 'claude-api' && l !== 'codex-cmp')
    : ['claude', 'codex-personal'];
  return {
    eligibleRepos: new Set(eligible),
    smMaxLines: typeof sm === 'number' && Number.isInteger(sm) && sm > 0 ? sm : 100,
    fallbackLanes: fallback,
  };
}

/** Job ids of active claude recoveries: queue/claude-recoveries.json entries
 * whose `done` flag is falsy — the set dispatchd's `recovery_children` maps
 * back to parents for the per-job lane exclusions. */
function recoveryChildIds(text: string | null | undefined): ReadonlySet<string> {
  const out = new Set<string>();
  const raw = parseJson(text);
  if (!isRecord(raw)) return out;
  for (const entry of Object.values(raw)) {
    if (isRecord(entry) && typeof entry.job === 'string' && !entry.done) out.add(entry.job);
  }
  return out;
}

/** work_market._epoch: a finite epoch number or an ISO-8601 instant (naive
 * reads as UTC, like fromisoformat with the utc fallback). */
function epochValue(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || value.length > 40 || !/^\d{4}-\d{2}-\d{2}/.test(value)) return null;
  let text = value.replace('Z', '+00:00').replace(' ', 'T');
  if (!text.includes('T')) text += 'T00:00:00';
  if (!/([zZ]|[+-]\d{2}:?\d{2})$/.test(text)) text += 'Z';
  const ms = Date.parse(text);
  return Number.isNaN(ms) ? null : ms / 1000;
}

/** dispatchd's usage_verdict reset parse (contrib/mac/dispatchd.py): a finite
 * number is the epoch itself; anything else goes through
 * `datetime.fromisoformat(str(reset).replace("Z", "+00:00")).timestamp()`.
 * Naive forms read as local time on both sides — Date.parse already treats an
 * offset-less date-time as local, and a bare `YYYY-MM-DD` gets the local
 * midnight Date.parse's UTC reading would miss. The ISO-date gate keeps
 * Date.parse's lenient non-ISO forms out, matching fromisoformat's
 * strictness; failures read as no reset (the 60% fallback), never a guessed
 * window. */
function usageResetEpoch(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || value.length > 64 || !/^\d{4}-\d{2}-\d{2}/.test(value)) return null;
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  const ms = day !== null
    ? new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3])).getTime()
    : Date.parse(value.replace('Z', '+00:00'));
  return Number.isNaN(ms) ? null : ms / 1000;
}

/** dispatchd's urgent_jobs scan (contrib/mac/dispatchd.py launch fill): the
 * job id heading a `- READY <id>` router-queue.md line whose own text names
 * P0 or critical — the rows allowed to spend a lane's 95% critical reserve
 * instead of pacing against the routine limit. */
const URGENT_READY = /^- READY ([A-Za-z0-9][A-Za-z0-9._-]*)/;
const URGENT_LINE = /\b(?:p0|critical)\b/i;
export function urgentReadyJobs(routerQueue: string | null | undefined): ReadonlySet<string> {
  const jobs = new Set<string>();
  if (routerQueue === null || routerQueue === undefined) return jobs;
  for (const line of routerQueue.split('\n')) {
    const match = URGENT_READY.exec(line);
    if (match !== null && URGENT_LINE.test(line)) jobs.add(match[1]!);
  }
  return jobs;
}

/** dispatchd's live_allowance + promo_window for one API lane: the lane has an
 * active promotional window only when resource-live.json carries a verified,
 * fresh metered-included USD reading with headroom left. */
function promoWindow(row: Record<string, unknown>, nowS: number): boolean {
  if (row.class !== 'metered-included' || row.unit !== 'usd') return false;
  const expiry = epochValue(row.expires_at);
  const used = typeof row.used === 'number' && Number.isFinite(row.used) ? row.used : null;
  const limit = typeof row.limit === 'number' && Number.isFinite(row.limit) ? row.limit : null;
  return expiry !== null && expiry > nowS && used !== null && limit !== null && used >= 0 && used < limit;
}

/** API lanes (dispatchd `_API_LANES`) with an active promo in resource-live.json. */
function promoLanes(text: string | null | undefined, nowMs: number | undefined): ReadonlySet<string> {
  const out = new Set<string>();
  const sidecar = parseJson(text);
  if (!isRecord(sidecar) || sidecar.schema !== 'resource-live.v1' || !Array.isArray(sidecar.readings)) return out;
  const nowS = nowMs === undefined ? NaN : nowMs / 1000;
  if (!Number.isFinite(nowS)) return out;
  for (const lane of METERED_API_LANES) {
    const row = sidecar.readings.find(r => isRecord(r) && r.id === lane);
    if (!isRecord(row) || row.verified !== true) continue;
    const obs = epochValue(row.observed_at);
    const stale = epochValue(row.stale_after);
    // live_allowance: 0 <= now - observed_at < 900 and now < stale_after.
    if (obs === null || stale === null || !(nowS - obs >= 0 && nowS - obs < 900) || !(nowS < stale)) continue;
    if (promoWindow(row, nowS)) out.add(lane);
  }
  return out;
}

/** dispatchd's lane-in-view test for the Devin fallback clause: a builtin lane
 * or a slots.json advertisement with executor_ready and valid target/ceiling/
 * hard_cap integers (contrib/mac/dispatchd.py LANES construction). */
function laneInView(lane: string, slots: Record<string, unknown>): boolean {
  if (MARKET_BUILTIN.has(lane)) return true;
  const slot = slots[lane];
  return MARKET_LANE_ID.test(lane) && isRecord(slot) && slot.executor_ready === true
    && Array.isArray(slot.capabilities)
    && ['target', 'ceiling', 'hard_cap'].every(k => typeof slot[k] === 'number' && Number.isInteger(slot[k]) && (slot[k] as number) >= 0);
}

/** Parse the optional market inputs. Null when slots.json is absent or unreadable. */
export function marketContext(market: UnfedMarketInputs | undefined): MarketContext | null {
  if (market === undefined) return null;
  const slots = parseJson(market.slots);
  if (!isRecord(slots)) return null;
  const models = parseJson(market.models);
  const modelKeys = isRecord(models) ? new Set(Object.keys(models)) : new Set<string>();
  const budget = parseJson(market.budget);
  const quota = new Map<string, { remainingPct: number | null; creditsRemaining: number | null;
    usedPct: number | null; resetAt: number | null }>();
  if (isRecord(budget)) {
    for (const [lane, value] of Object.entries(budget)) {
      const o = isRecord(value) ? value : {};
      const used = finite(o.weekly_used_pct);
      // usage_verdict's domain check: a finite number inside 0-100 — booleans
      // and out-of-range readings read as "usage unknown" and admit.
      const usedPct = used !== null && used >= 0 && used <= 100 ? used : null;
      quota.set(lane, {
        remainingPct: used === null ? null : Math.round(Math.max(0, 100 - used) * 10) / 10,
        creditsRemaining: finite(o.credits_remaining),
        usedPct,
        resetAt: usageResetEpoch(o.reset_at),
      });
    }
  }
  let signals: Record<string, unknown> = {};
  const adaptive = parseJson(market.adaptive);
  if (isRecord(adaptive)) {
    const ts = finite(adaptive.ts);
    const nowS = market.nowMs === undefined ? null : market.nowMs / 1000;
    if (ts !== null && nowS !== null && nowS - ts >= 0 && nowS - ts <= 300 && isRecord(adaptive.lanes)) {
      signals = adaptive.lanes;
    }
  }
  const holds = new Set((market.hold ?? '').split(/\s+/).filter(Boolean));
  const devinRoute = devinRouteGate(market.batchSessions);
  const devinFallbackOpen = devinRoute !== null && devinRoute.fallbackLanes.some(lane => {
    const slot = isRecord(slots[lane]) ? slots[lane] : {};
    return laneInView(lane, slots) && !(slot.held === true || holds.has(lane));
  });
  const nonNegInt = (value: unknown): number | null =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
  return {
    slots, modelKeys, quota, signals, holds,
    urgentJobs: urgentReadyJobs(market.routerQueue),
    nowS: typeof market.nowMs === 'number' && Number.isFinite(market.nowMs) ? market.nowMs / 1000 : null,
    promos: promoLanes(market.resourceLive, market.nowMs),
    recoveryChildren: recoveryChildIds(market.claudeRecoveries),
    devinRoute, devinFallbackOpen,
    localGates: {
      localMid: nonNegInt(market.localMid),
      localMidCap: nonNegInt(market.localMidCap),
      codexLocalHealthy: typeof market.codexLocalHealthy === 'boolean' ? market.codexLocalHealthy : null,
    },
  };
}

/** The eligibility-relevant slice of work_market.lane_view for one lane. */
interface MarketLaneView {
  capabilities: ReadonlySet<string> | null;
  tiers: string[];
  costClass: string | null;
  held: boolean;
  authFailed: boolean;
  quota: number | null;
  backoff: boolean;
  local: boolean;
  repos: ReadonlySet<string> | null;
  dataClass: string;
  running: number;
  target: number;
  /** dispatchd's per-tick omlx loopback verdict, published as the lane's
   * status.json `healthy`; only a proven false marks the lane unhealthy —
   * missing or non-boolean stays unknown and never blocks. */
  localUnhealthy: boolean;
  /** dispatchd's lane_admission pacing verdicts (usage_verdict): whether a
   * routine claim and a P0/critical claim would be admitted on this lane's
   * weekly_used_pct/reset_at reading. Both admit when the reading is
   * missing, unusable or the evaluation instant is unknown — the gate
   * never blocks on unknown usage. */
  quotaPacing: { routine: boolean; critical: boolean };
  /** Shared per-job gate inputs (recovery children, Devin scope, urgent
   * READY ids, codex-local admission scalars); identical across lanes, carried on the view so
   * derivedRowCodes keeps its signature. */
  gates: {
    recoveryChildren: ReadonlySet<string>;
    devinRoute: DevinRouteGate | null;
    devinFallbackOpen: boolean;
    localMid: number | null;
    localMidCap: number | null;
    codexLocalHealthy: boolean | null;
    urgentJobs: ReadonlySet<string>;
  };
}

function executorCapabilities(lane: string, slot: Record<string, unknown>): ReadonlySet<string> | null {
  const defaults = ['git', 'node',
    ...(lane === 'claude' ? [] : ['gh']),
    ...(lane.startsWith('codex') ? ['codex-cli'] : lane === 'claude' ? ['claude-cli'] : [])];
  const advertised = slot.capabilities;
  if (advertised === undefined) return new Set(defaults);
  return Array.isArray(advertised) && advertised.every(c => typeof c === 'string' && MARKET_CAP.test(c))
    ? new Set(advertised as string[]) : null;
}

/** Port of work_market.hard_down for the derived view; operator_hold comes from HOLD. */
function hardDown(slot: Record<string, unknown>, operatorHold: boolean): boolean {
  if (slot.auth_failed === true || finite(slot.quota) === 0) return true;
  if (!slot.held) return false;
  if (slot.held_reason === 'auth_failure') return true;
  return !operatorHold && (slot.held_by === 'autobackoff'
    || String(slot.held_reason ?? '').startsWith('credits exhausted'));
}

/** Build the lane_view slice for one status.json lane. `localHealthy` is the
 * dispatcher's published health for the lane's on-host executor — status.json
 * carries `healthy` for omlx only, so other lanes and missing readings stay
 * unknown. dispatchd gates every omlx row on that verdict
 * (`local_unhealthy`), independent of slot holds. */
export function marketLaneView(
  lane: string, running: number, target: number, statusHeld: boolean, ctx: MarketContext,
  localHealthy?: boolean | null,
): MarketLaneView {
  const slot = isRecord(ctx.slots[lane]) ? ctx.slots[lane] as Record<string, unknown> : {};
  const family = lane.startsWith('codex') && lane !== 'codex-local' ? 'codex' : lane;
  const local = MARKET_LOCAL.has(lane);
  const capabilities = executorCapabilities(lane, slot);
  let tiers: string[];
  const slotTiers = slot.tiers;
  if (slotTiers === undefined) {
    tiers = local ? ['fast', 'mid'] : MARKET_BUILTIN.has(lane) ? Object.keys(MARKET_TIERS) : [];
  } else {
    tiers = Array.isArray(slotTiers) && slotTiers.every(t => typeof t === 'string' && known(MARKET_TIERS, t))
      ? [...slotTiers as string[]] : [];
  }
  if (ctx.modelKeys.size > 0 && (ctx.modelKeys.has(family) || [...ctx.modelKeys].some(k => k.startsWith(family + '.')))) {
    tiers = tiers.filter(t => ctx.modelKeys.has(family) || ctx.modelKeys.has(family + '.' + t));
  }
  const costRaw = slot.cost_class;
  let costClass = typeof costRaw === 'string' ? costRaw
    : costRaw === undefined
      ? (local ? 'local' : lane === 'claude-api' || lane === 'devin' ? 'metered' : MARKET_BUILTIN.has(lane) ? 'included' : null)
      : null;
  // dispatchd rewrites an API lane's advertised 'included' to 'metered' when no
  // promotional window is active (contrib/mac/dispatchd.py per-destination gate);
  // resource-live.json is the same reading readFleetResourcePlan already uses.
  if (METERED_API_LANES.has(lane) && costClass === 'included' && !ctx.promos.has(lane)) {
    costClass = 'metered';
  }
  const knownQuota = [finite(slot.quota), ctx.quota.get(lane)?.remainingPct ?? null, ctx.quota.get(lane)?.creditsRemaining ?? null]
    .filter((n): n is number => n !== null);
  let repos: ReadonlySet<string> | null = null;
  // work_market.lane_view guards on `slot.get("repos") is not None`: an absent
  // or explicit-null advertisement is no allowlist (every repo is served); only
  // a present value — valid list or garbage — restricts.
  if (slot.repos !== undefined && slot.repos !== null) {
    repos = Array.isArray(slot.repos) && slot.repos.every(r => typeof r === 'string' && MARKET_NAME.test(r))
      ? new Set(slot.repos as string[]) : new Set<string>();
  }
  const clearance = slot.data_class;
  const dataClass = typeof clearance === 'string' && known(MARKET_DATA, clearance) ? clearance
    : clearance === undefined ? (local ? 'restricted' : MARKET_BUILTIN.has(lane) ? 'internal' : 'public') : 'public';
  const signal = isRecord(ctx.signals[lane]) ? ctx.signals[lane] as Record<string, unknown> : {};
  return {
    capabilities, tiers, costClass,
    held: Boolean(slot.held) || ctx.holds.has(lane) || statusHeld,
    authFailed: hardDown(slot, ctx.holds.has(lane)),
    quota: knownQuota.length ? Math.min(...knownQuota) : null,
    backoff: Boolean(slot.backoff) || signal.backoff === true,
    local, repos, dataClass,
    running, target,
    localUnhealthy: lane === 'omlx' && localHealthy === false,
    quotaPacing: quotaPacingVerdict(ctx, lane),
    gates: {
      recoveryChildren: ctx.recoveryChildren,
      devinRoute: ctx.devinRoute,
      devinFallbackOpen: ctx.devinFallbackOpen,
      localMid: ctx.localGates.localMid,
      localMidCap: ctx.localGates.localMidCap,
      codexLocalHealthy: ctx.localGates.codexLocalHealthy,
      urgentJobs: ctx.urgentJobs,
    },
  };
}

/** Port of dispatchd's usage_verdict admit decision for one lane: routine
 * claims defer while weekly_used_pct is ahead of the reset window —
 * min(1, elapsed + 0.10) with a usable reset_at, else the flat 60% fallback —
 * while P0/critical claims may spend into the 95% reserve. Missing or
 * out-of-domain readings admit ("usage unknown"); a usable reset_at with no
 * evaluation instant leaves the routine verdict unmodelled and reads admit,
 * the same never-guess rule the adaptive freshness check applies. */
function quotaPacingVerdict(ctx: MarketContext, lane: string): { routine: boolean; critical: boolean } {
  const row = ctx.quota.get(lane);
  const used = row?.usedPct ?? null;
  if (used === null) return { routine: true, critical: true };
  const admit = (limit: number): boolean => used / 100 <= limit;
  if (ctx.nowS === null) {
    return { routine: row?.resetAt == null ? admit(0.60) : true, critical: admit(0.95) };
  }
  const reset = row?.resetAt ?? null;
  const elapsed = reset !== null && ctx.nowS < reset && reset <= ctx.nowS + 604800
    ? Math.max(0, 1 - (reset - ctx.nowS) / 604800) : null;
  const routineLimit = elapsed === null ? 0.60 : Math.min(1, elapsed + 0.10);
  return { routine: admit(routineLimit), critical: admit(0.95) };
}

/**
 * The reason codes work_market.choose would record for this row on this lane:
 * the eligibility rejections in dispatcher order, or deferred_after_selection
 * when the row fits on paper but still waits (deferral, batch limit, tick end,
 * or a pre-choose gate like RETIRED/diskguard this view cannot see — the
 * dispatcher's own not_evaluated for those).
 */
export function derivedRowCodes(row: ReadyMarketRow, lane: string, v: MarketLaneView): string[] {
  const reasons: string[] = [];
  if (!row.needs.every(n => v.capabilities !== null && v.capabilities.has(n))) reasons.push('missing_capability');
  const tierRank = rank(MARKET_TIERS, row.tier) ?? -1;
  const minRank = row.minTier === null ? 0 : rank(MARKET_TIERS, row.minTier) ?? 0;
  const laneTop = v.tiers.reduce((m, t) => Math.max(m, rank(MARKET_TIERS, t) ?? -1), -1);
  if (!v.tiers.includes(row.tier) || laneTop < Math.max(tierRank, minRank) || tierRank < minRank) {
    reasons.push('tier_unavailable');
  }
  if (row.maxTier !== null && tierRank > (rank(MARKET_TIERS, row.maxTier) ?? -1)) reasons.push('tier_ceiling_exceeded');
  if (v.repos !== null && (row.repo === null || !v.repos.has(row.repo))) reasons.push('repo_unserved');
  if (row.dataClass !== null && (rank(MARKET_DATA, row.dataClass) ?? 0) > (rank(MARKET_DATA, v.dataClass) ?? 0)) {
    reasons.push('data_class_exceeded');
  }
  if (v.local && row.hint !== lane) reasons.push('local_opt_in_required');
  if ((row.hint === 'codex-local' || row.hint === 'omlx') && lane !== row.hint) reasons.push('local_execution_required');
  const cost = v.costClass === null ? undefined : rank(MARKET_COSTS, v.costClass);
  if (cost === undefined) reasons.push('cost_class_unknown');
  else if (cost > (row.maxCostClass === null ? 2 : rank(MARKET_COSTS, row.maxCostClass) ?? 2)) {
    reasons.push('cost_class_exceeded');
  }
  if (v.held) reasons.push('held');
  // dispatchd sets view.auth_failed unconditionally when this job's
  // retry_blocks name the lane provider_authentication — it is not gated
  // on the lane already being unavailable.
  if (v.authFailed || row.retryBlocks?.get(lane) === 'provider_authentication') {
    reasons.push('auth_failed_or_zero_quota');
  }
  if (v.quota !== null && v.quota <= 0) reasons.push('quota_exhausted');
  if (v.backoff) reasons.push('provider_backoff');
  if (v.running >= v.target) reasons.push('saturated');
  // dispatchd keeps one `unavailable` verdict per lane, last writer wins, in
  // this order: lane_view's invalid_capability_advertisement, the metered-API
  // opt-in gate, the per-job empty-retry gate (guarded — it never overwrites
  // an earlier verdict), the recovery-lane exclusion, the Devin scope gate,
  // then the local-executor gates (omlx loopback health, codex-local scope).
  // Each later writer replaces the earlier code — never both.
  let unavailable: string | null = null;
  if (v.capabilities === null) unavailable = 'invalid_capability_advertisement';
  if (METERED_API_LANES.has(lane) && v.costClass === 'metered' && row.maxCostClass !== 'metered') {
    unavailable = 'metered_api_opt_in_required';
  }
  // dispatchd's empty-retry gate writes only while the lane is still
  // available: this job's own block names its reason, then any live block
  // on a non-included lane collapses to empty_retry_requires_included_capacity
  // — an included lane keeps the specific reason (or stays open when the
  // block names another lane).
  if (unavailable === null && row.retryBlocks != null) {
    const blocked = row.retryBlocks.get(lane);
    if (blocked !== undefined) unavailable = blocked;
    if (row.retryBlocks.size > 0 && v.costClass !== 'included') {
      unavailable = 'empty_retry_requires_included_capacity';
    }
  }
  if (v.gates.recoveryChildren.has(row.id)
      && (lane === 'claude' || lane === 'claude-api' || v.costClass === 'metered')) {
    unavailable = 'claude_recovery_lane_excluded';
  }
  if (lane === 'devin' && devinScopeUnavailable(row, v.gates)) {
    unavailable = 'devin_scope_unavailable';
  }
  if (v.localUnhealthy) unavailable = 'local_unhealthy';
  if (lane === 'codex-local' && row.hint === 'codex-local') {
    // dispatchd gates codex-local-preferred rows on its loopback probe
    // (local_unhealthy) before the scope check (local_scope_unavailable): an
    // oversize prompt always, a mid-tier row once local_mid reaches the cap.
    // An unpublished probe stays unknown — the oversize leg keeps its
    // status-quo verdict, the mid-cap leg needs both published counts.
    if (v.gates.codexLocalHealthy === false) {
      unavailable = 'local_unhealthy';
    } else if ((row.sizeHint !== null && row.sizeHint > 60)
        || (row.tier === 'mid' && v.gates.localMid !== null && v.gates.localMidCap !== null
          && v.gates.localMid >= v.gates.localMidCap)) {
      unavailable = 'local_scope_unavailable';
    }
  }
  if (unavailable !== null) reasons.push(unavailable);
  // dispatchd's DONE-NOOP candidate gate runs before the market ranks the
  // ready rows — ahead of the repo-priority pause and every later per-row
  // gate: a row whose work already landed (a merged_jobs receipt or a
  // terminal_target source/target PR) is removed from the candidate set
  // before choose() ever sees it, so it reports the recorded reason alone
  // on every lane and never counts as feedable or launchable supply. Like
  // the other pre-market verdicts it keeps genuine market rejections
  // beside it and supersedes deferred_after_selection.
  if (row.terminalCode != null) {
    return reasons.length ? [...reasons, row.terminalCode] : [row.terminalCode];
  }
  // dispatchd's repo-priority pause is the FIRST per-row gate in the launch
  // fill's claim loop — before the claude-recovery drop, ACTIVE_LAUNCHES,
  // retired(), the recut/duplicate/RESULT/lease checks, the empty gate and
  // market selection: a ready row whose repo_key the owner paused defers
  // (`rest.append`) on every lane until the pause lifts. Like the other
  // pre-market verdicts it keeps genuine market rejections beside it and
  // supersedes deferred_after_selection — and it precedes even the
  // recovery_superseded/recovery_done dead codes, which dispatchd evaluates
  // only after the pause check passes.
  if (row.repoPaused === true) {
    return reasons.length ? [...reasons, 'repo_paused'] : ['repo_paused'];
  }
  // dispatchd's claude-recovery drop runs before ACTIVE_LAUNCHES and every
  // later candidate gate: a ready row that is a recovery parent superseded
  // by its -CR1 child, or a -CR1 child whose recovery already finished, is
  // dead supply on every lane — ahead of the active-attempt, retired,
  // duplicate-request and RESULT/lease verdicts dispatchd checks after it.
  // Like the dead-supply verdicts it keeps genuine market rejections beside
  // it and supersedes deferred_after_selection.
  if (row.deadCode === 'recovery_superseded' || row.deadCode === 'recovery_done') {
    return reasons.length ? [...reasons, row.deadCode] : [row.deadCode];
  }
  // dispatchd's parent-active deferral runs right after the
  // claude-recovery drop and before ACTIVE_LAUNCHES: a ready row that is
  // an undone -CR1 recovery child waits (`rest.append`) every tick while
  // its parent job is still active — dispatchd's union is alive | reaping
  // | publishing | ACTIVE_LAUNCHES | wt/<parent>, of which the replay
  // models the queue/run .reaping listing, the jobs-ledger
  // ACTIVE_LAUNCHES fold and the host wt/<parent> probe; a parent alive
  // only through dispatchd's process scan stays unmodelled, the same
  // lower-bound caveat the sibling folds carry. Like the other
  // pre-market verdicts it keeps genuine market rejections beside it and
  // supersedes deferred_after_selection.
  if (row.parentActive === true) {
    return reasons.length ? [...reasons, 'parent_active'] : ['parent_active'];
  }
  // dispatchd's ACTIVE_LAUNCHES gate runs per ready row before the market
  // chooses: a row whose job still has an unfinished launch or
  // launch_dedupe-claim receipt defers as active-attempt on every lane —
  // ahead of the retired/recut/duplicate-request checks, the empty gate
  // and every post-choose gate, so it supersedes all of them this tick.
  // Like the dead-supply verdicts it keeps genuine market rejections
  // beside it.
  if (row.activeAttempt === true) {
    return reasons.length ? [...reasons, 'active_attempt'] : ['active_attempt'];
  }
  // dispatchd's retired() drop precedes the duplicate-request check while
  // the RESULT PR/EMPTY and .batched drops follow it, so the dead-supply
  // verdict splits around the duplicate check exactly like the launch
  // fill's order.
  if (row.deadCode === 'retired') {
    return reasons.length ? [...reasons, row.deadCode] : [row.deadCode];
  }
  // dispatchd's recut admission gate runs right after retired() and before
  // the duplicate-request check: RecutAdmission.decide asks each phantom-
  // column ready row whether another identity sharing its (pr, headSha)
  // key already merged (`recut-already-merged` — the row drops out of
  // ready.tsv like the other dead-supply verdicts, ahead of the market)
  // or is still alive under a different job id (`recut-in-flight` — the
  // row requeues every tick until the owner finishes; a job never defers
  // against itself). Like the other pre-market verdicts it keeps genuine
  // market rejections beside it and supersedes deferred_after_selection —
  // and it precedes the duplicate-request, RESULT/lease and empty-gate
  // verdicts dispatchd evaluates only after it passes.
  if (row.recutCode != null) {
    return reasons.length ? [...reasons, row.recutCode] : [row.recutCode];
  }
  // dispatchd's duplicate-request check hashes each candidate's request
  // (launch_precheck.request_hash over the repo cell, sorted non-scheduling
  // attrs, task text and prompt context) and defers it while an active
  // claim's request_hashes already owns that identity — ahead of the
  // RESULT/lease drops, the empty gate and every post-choose gate.
  // `owner != j` means a job never defers against itself. Like the
  // dead-supply verdicts it keeps genuine market rejections beside it.
  if (row.duplicateOwner != null && row.duplicateOwner !== row.id) {
    return reasons.length ? [...reasons, 'duplicate_request'] : ['duplicate_request'];
  }
  // dispatchd's pre-market dead-supply drops run before the empty gate and
  // launch admission: a retired, already-published, drained-empty or
  // batch-leased row is dead supply on every lane. The recorded code
  // replaces the post-selection deferral — and supersedes any empty-gate
  // verdict, since dispatchd drops the row before that gate can run —
  // while genuine market rejections still report beside it.
  if (row.deadCode != null) {
    return reasons.length ? [...reasons, row.deadCode] : [row.deadCode];
  }
  // dispatchd's fix_main/drain same-target in-flight deferrals run after
  // the dead-supply drops and the disk reuse-only mark but before the
  // market chooses a lane: a fix-main row waits (`rest.append`) while
  // another fix-main job for its repo still runs, and a drain row while
  // a drain job for its (repo, PR) still runs — one target, one agent.
  // Like the dead-supply verdicts the code replaces
  // deferred_after_selection on every lane view — superseding the
  // empty-gate, pacing and worktree verdicts the row never meaningfully
  // reaches — while genuine market rejections still report beside it.
  if (row.targetWaitCode != null) {
    return reasons.length ? [...reasons, row.targetWaitCode] : [row.targetWaitCode];
  }
  // dispatchd's empty gate is the last per-job check before launch: a ready
  // row whose job the gate already declined is dead supply on every lane.
  // The recorded reason replaces the post-selection deferral — and the
  // pacing verdict the row never meaningfully reaches — while genuine
  // market rejections still report beside it.
  if (row.emptySkip != null) {
    return reasons.length ? [...reasons, row.emptySkip] : [row.emptySkip];
  }
  // dispatchd's coded precheck/dupcheck DONE-NOOP declines run after the
  // empty gate and batch formation — the last per-job gate before claim:
  // a ready row whose job the coded skipped_empty/precheck_skip ledger
  // verdict already declined is dead supply on every lane. Like the
  // empty-gate verdict it keeps genuine market rejections beside it,
  // supersedes deferred_after_selection and the pacing/worktree verdicts
  // the row never meaningfully reaches — and it yields to the empty
  // gate's earlier verdict when both stand.
  if (row.precheckSkip === true) {
    return reasons.length ? [...reasons, 'precheck_skip'] : ['precheck_skip'];
  }
  // dispatchd's post-choose admission re-check runs right after the market
  // chooses a lane and before every later per-job leg: a market-chosen row
  // whose OWN job still sits in alive/reaping/publishing defers
  // (`rest.append`) on every lane — "never double up" on an attempt that
  // is still live. Like pacing and the worktree mark it only sees rows
  // the market passed, so it replaces deferred_after_selection alone and
  // precedes the pacing, worktree, launch-hold and park verdicts dispatchd
  // consults only after this check clears.
  if (reasons.length === 0 && row.inflightCode != null) {
    reasons.push(row.inflightCode);
  }
  // dispatchd's lane_admission pacing gate runs after the market chooses a
  // lane: routine claims defer while weekly_used_pct is ahead of its reset
  // window, and only P0/critical READY lines may spend the 95% reserve. The
  // gate sees only rows the market passed, so it replaces the
  // deferred_after_selection verdict alone — a row already carrying
  // rejection codes never reaches it and keeps them.
  if (reasons.length === 0) {
    const admit = v.gates.urgentJobs.has(row.id) ? v.quotaPacing.critical : v.quotaPacing.routine;
    if (!admit) reasons.push('quota_pacing');
  }
  // dispatchd's finished-worktree check runs after pacing and the
  // codex-local scope gates, before launch_hold, the parked/repair
  // freshness checks and the empty gate: a market-chosen row whose job's
  // worktree still awaits reap defers on every lane — "never double up".
  // Like pacing it only sees rows the market passed, so it replaces
  // deferred_after_selection alone — a pacing-blocked row keeps
  // quota_pacing since dispatchd consults the mark only after pacing
  // admits, and a row carrying rejections was never chosen. An emptySkip
  // verdict keeps its dead-supply precedence: the gate's recorded decline
  // is the job's terminal truth once the worktree clears.
  if (reasons.length === 0 && row.worktreeCode != null) {
    reasons.push(row.worktreeCode);
  }
  // dispatchd's launch_hold gate runs right after the finished-worktree
  // check and before the parked and repair-freshness checks: a
  // market-chosen, worktree-clear row whose job still owes launch-failure
  // backoff defers (`rest.append`) until retry_at, and a row whose bounded
  // launch budget is spent drops out of ready.tsv entirely — dead supply
  // on every lane. Like pacing and the worktree mark it only sees rows
  // the market passed, so it replaces deferred_after_selection alone and
  // yields to every earlier verdict — a worktree-blocked row keeps
  // worktree_pending_reap since dispatchd consults the hold only after
  // the worktree check clears.
  if (reasons.length === 0 && row.launchHold != null) {
    reasons.push(row.launchHold);
  }
  // dispatchd's precheck park gate runs right after launch_hold and before
  // the repair/land freshness checks, the empty gate, batch formation, the
  // desktop interlock and the precheck itself: a market-chosen,
  // worktree-clear, hold-clear row whose job still sits inside its
  // precheck-parked.json backoff defers (`rest.append`) every tick — but
  // only while the market re-chooses the lane the park key was minted
  // under, since park_key embeds the normalized line's chosen lane. Like
  // launch_hold it only sees rows the market passed, so it replaces
  // deferred_after_selection alone and yields to every earlier verdict —
  // and it emits only on the lane whose key still matches, the same lane
  // dispatchd must pick for the park to keep holding. The due-entry leg
  // (a passed retry_at deferred only while the tick's precheck budget is
  // spent) is tick-transient like every other budget gate and stays
  // unmodelled.
  if (reasons.length === 0 && row.parkedLane != null && row.parkedLane === lane) {
    reasons.push('precheck_parked');
  }
  return reasons.length ? reasons : ['deferred_after_selection'];
}

/** dispatchd's Devin scope gate (devin_route): fires when the scope is
 * provably out — repo not eligible, or a size hint over sm_max_lines (or
 * unbounded, whether the router-queue.md envelope or the prompt-file leg
 * proved it) — and the row would leave Devin: any non-devin hint, or a
 * devin hint while a fallback lane stays open. A devin-hinted row with
 * every fallback held or absent keeps its deferred verdict instead. A row
 * whose caller never read a prompt body keeps sizeHint null — unmodelled,
 * never a guessed bound. */
function devinScopeUnavailable(
  row: ReadyMarketRow,
  gates: { devinRoute: DevinRouteGate | null; devinFallbackOpen: boolean },
): boolean {
  const cfg = gates.devinRoute;
  if (cfg === null) return false;
  const outOfScope = !cfg.eligibleRepos.has(row.repoCell)
    || (row.sizeHint !== null && (row.sizeHint === Infinity || row.sizeHint > cfg.smMaxLines));
  if (!outOfScope) return false;
  return row.hint !== 'devin' || gates.devinFallbackOpen;
}
