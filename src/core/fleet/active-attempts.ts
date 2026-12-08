/**
 * active-attempts.ts — dispatchd's ACTIVE_LAUNCHES gate
 * (contrib/mac/launch_precheck.py `update_launch_state`, applied per
 * candidate in contrib/mac/dispatchd.py's launch fill).
 *
 * Before the shared work market chooses a lane, dispatchd folds the whole
 * jobs ledger into ACTIVE_LAUNCHES and removes every ready row whose job
 * still has an unfinished launch attempt: a `launch` receipt or a `claim`
 * carrying `launch_dedupe` reserves the job, and a `finish` or
 * `launch_terminal` receipt releases it. A ready row naming such a job
 * defers every tick — `dispatch_deferred` with reason `active-attempt` —
 * ahead of the retired/recut/duplicate-request checks, the market itself
 * and every post-choose gate: re-queued work never double-launches while
 * its earlier attempt is still in flight. The gate is lane-independent,
 * so the replay records it on every lane view.
 *
 * The fold is a pure jobs-ledger read — the same metrics/jobs.jsonl tail
 * the other market-input folds consume — with no host probes, so it
 * evaluates wherever a ledger tail is readable. dispatchd folds the full
 * ledger every tick; the caller's bounded tail is the evidence window, so
 * an attempt whose launch receipt aged out of the tail reads unmodelled —
 * the same lower-bound caveat the sibling folds carry.
 */

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The market reason code the replay records for an active-attempt deferral. */
export const ACTIVE_ATTEMPT = 'active_attempt';

/**
 * Rows that can add or release an attempt — a prefilter keeps the fold off
 * JSON.parse for the ledger's unrelated telemetry. dispatchd reads only
 * the `event` key, so the prefilter matches that spelling alone; a row it
 * misses can never carry one of these events anyway.
 */
const ACTIVE_ROW = /"event"\s*:\s*"(?:launch|claim|finish|launch_terminal)"/;

/**
 * Port of launch_precheck `update_launch_state` folded over the jobs
 * ledger tail: job ids whose newest launch evidence has no terminal
 * receipt. A `launch` event or a `claim` with `launch_dedupe === true`
 * reserves the job; `finish` and `launch_terminal` release it. Every
 * other event — including `claim` rows without the dedupe flag and the
 * node-pool dialect's own rows — leaves the set untouched, exactly like
 * dispatchd's raw-row fold. Non-object rows and rows without a non-empty
 * string `job` are skipped, matching `not isinstance(job, str) or not job`.
 */
export function activeLaunchJobs(jobsText: string): ReadonlySet<string> {
  const active = new Set<string>();
  for (const line of jobsText.split('\n')) {
    if (!ACTIVE_ROW.test(line)) continue;
    let row: unknown;
    try { row = JSON.parse(line); } catch { continue; }
    if (!isRecord(row)) continue;
    const job = row['job'];
    if (typeof job !== 'string' || job === '') continue;
    const event = row['event'];
    if (event === 'launch' || (event === 'claim' && row['launch_dedupe'] === true)) {
      active.add(job);
    } else if (event === 'finish' || event === 'launch_terminal') {
      active.delete(job);
    }
  }
  return active;
}
