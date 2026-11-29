/**
 * dispatchd process-snapshot health state → self-improvement backlog items.
 *
 * The fleet dispatcher's liveness phase samples the host process table
 * once per tick and persists the verdict to
 * queue/process-snapshot.json under the runs directory (~/.ashlr-runs or
 * $ASHLR_RUNS_DIR). The pinned dispatcher (contrib/mac/dispatchd.py is
 * this repository's source candidate for it) writes one small document
 * through jsave — an atomic tmp+rename — on every tick:
 *
 *   {"observed_at": "2026-11-28T19:26:38-0500", "known": true, "reason": null}
 *
 *   - observed_at  the tick's local stamp (strftime '%Y-%m-%dT%H:%M:%S%z').
 *   - known        false when `ps` failed outright, or when worker
 *                  worktrees exist and the `lsof -d cwd` inspection
 *                  failed or returned nothing.
 *   - reason       the failing command's stderr, or the fixed
 *                  'worker cwd inspection unavailable' label; null on
 *                  a healthy tick.
 *
 * known:false is the dispatcher's fail-closed verdict: ownership of
 * every worker and queue claim is unknown, so the tick logs
 * 'PROCESS_SNAPSHOT unknown' and exits 0 BEFORE reaping, launching or
 * writing any of the tick's other state — queue/status.json,
 * queue/slots.json, queue/route-state.json, queue/ranking.json and
 * queue/repo-shares.json all keep their last completed tick's values.
 * The early exit is deliberate (unknown ownership is never permission
 * to reap or launch) but it is also silent: the log line goes to the
 * dispatcher's stdout only — no ev() row reaches dispatch-events.log,
 * no jobs.jsonl row, no journal of any kind — and launchd records exit
 * 0, so the run-sample journal reads a healthy tick. Until now the
 * state file itself had no reader anywhere in src/: a dispatcher
 * whose process inspection keeps failing stalls the whole fleet —
 * nothing reaps, nothing launches, the queue stands still — while
 * every journal the self-improvement loop reads stays green.
 * processSnapshotBacklogItems carries the recorded verdict into
 * discoverBacklog so `phm improve discover` and the scheduler's
 * autoDiscover queue the investigation exactly like the sibling
 * fleet-evidence feeds beside it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. Both files are read once through readLedgerFile's
 *    bounded no-follow read; nothing is written and no process,
 *    network or launchctl is touched. A missing, unreadable,
 *    oversized or non-regular file yields no items — a dispatcher
 *    revision that stopped writing the snapshot, or a fresh install
 *    whose first tick has not landed, simply has no evidence.
 *  - The document counts only under the writer's contract: a plain
 *    JSON object (jsave's json.dump shape — never JSONL) with a
 *    boolean `known` and an `observed_at` string parseLedgerTs reads.
 *    `reason` stays an optional string-or-null; every other shape —
 *    malformed JSON, arrays, missing fields, off-type values — is
 *    skipped, never guessed.
 *  - Fresh means the dispatcher is still ticking. observed_at is
 *    rewritten on every tick attempt, so a stamp inside
 *    PROCESS_SNAPSHOT_FRESH_MS of the clock is a live verdict; an
 *    older stamp means the writer stopped — a dead dispatcher is a
 *    different failure the tick journals own, not this feed's
 *    evidence — and a future stamp is off-contract.
 *  - known:true is the healthy verdict and emits nothing.
 *  - Recovery is proven, never assumed. queue/status.json's
 *    `last_tick` is stamped near the END of a completed tick while
 *    process-snapshot's observed_at is stamped in the liveness phase
 *    — so on the latest failed tick last_tick MUST predate
 *    observed_at, and any status.json whose last_tick parses at or
 *    after observed_at proves a later tick completed: the blindness
 *    was transient and already recovered, and the feed stays silent.
 *    A missing, unreadable or unstamped status.json cannot prove
 *    recovery, so the snapshot stands alone as the evidence and the
 *    prompt says the corroboration is absent.
 *  - The writer is ops-side: the liveness branch lives in the pinned
 *    ~/.ashlr-runs/bin/dispatchd.py this repository does not control,
 *    though contrib/mac/dispatchd.py is the reviewed source candidate
 *    and this feed reads the install's record regardless of which
 *    revision is pinned. Prompts therefore scope the fix to what this
 *    repository owns — the candidate's fail-closed path, the missing
 *    durable journal row, and every reader of the queue state — and
 *    keep host-level causes (a broken ps/lsof, sandbox or PATH) named
 *    as evidence, not assumed away.
 *  - Dedup is downstream. The item id hashes a constant cell key —
 *    there is exactly one process snapshot per install — so a refresh
 *    re-derives the same id while the blindness persists and a
 *    recovered dispatcher simply stops re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { parseLedgerTs } from '../metrics/loop.js';
import { readLedgerFile } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** The fleet's own repository label: dispatcher evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/**
 * Freshness bound on observed_at. dispatchd ticks back-to-back under
 * dispatchd.sh's lockf and a single tick can run for minutes, so the
 * stamp legitimately ages by one tick interval; thirty minutes is far
 * past any healthy cadence while still admitting a dispatcher that
 * ticks slowly under load.
 */
export const PROCESS_SNAPSHOT_FRESH_MS = 30 * 60_000;
/** The snapshot document is ~120 bytes; anything past this is not the writer's shape. */
const SNAPSHOT_MAX_BYTES = 256 * 1024;
/** status.json carries the whole tick status; the fleet's own readers bound it at 2 MiB. */
const STATUS_MAX_BYTES = 2 * 1024 * 1024;
/** Journal path under the runs dir: queue/process-snapshot.json, the writer's own location. */
export const PROCESS_SNAPSHOT_RELATIVE = join('queue', 'process-snapshot.json');
/** Corroboration path: queue/status.json's last_tick stamps the last completed tick. */
export const STATUS_RELATIVE = join('queue', 'status.json');
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Recorded reason text is untrusted stderr; flatten, scrub and cap before quoting. */
const MAX_REASON_CHARS = 200;

export interface ProcessSnapshotItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding queue/process-snapshot.json; $ASHLR_RUNS_DIR wins when absolute, else ~/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Snapshot document override (default: <runsDir>/queue/process-snapshot.json). */
  snapshotPath?: string;
  /** Status document override (default: <runsDir>/queue/status.json). */
  statusPath?: string;
  /** Clock judging freshness (default: now). */
  now?: Date;
}

/** The validated snapshot verdict: when the liveness phase ran and whether it could see the process table. */
export interface ProcessSnapshotVerdict {
  /** observed_at as epoch ms. */
  observedAtMs: number;
  /** The writer's known flag. */
  known: boolean;
  /** The recorded failure detail, flattened/scrubbed/capped; null when the writer recorded none. */
  reason: string | null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Journal-recorded strings are untrusted text; flatten runs of whitespace before use. */
function flatText(value: string): string {
  return value.replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim();
}

/**
 * Pure: validate the snapshot document against the writer's contract.
 * jsave emits one JSON object (indent=1), never JSONL; the fold needs a
 * boolean `known` and an `observed_at` parseLedgerTs reads, with `reason`
 * an optional string-or-null. Anything else returns null — off-contract
 * shapes are skipped, never guessed.
 */
export function parseProcessSnapshotDocument(text: string): ProcessSnapshotVerdict | null {
  let doc: unknown;
  try { doc = JSON.parse(text); } catch { return null; }
  if (!isRecord(doc)) return null;
  const known = doc['known'];
  if (typeof known !== 'boolean') return null;
  const observedAtMs = parseLedgerTs(doc['observed_at']);
  if (observedAtMs === null) return null;
  const rawReason = doc['reason'];
  const reason = typeof rawReason === 'string' && rawReason.trim() !== ''
    ? scrubSecrets(flatText(rawReason)).slice(0, MAX_REASON_CHARS)
    : null;
  return { observedAtMs, known, reason };
}

/**
 * Pure: the last completed tick's stamp from a status.json document.
 * The writer stamps `last_tick` (and mirrors it as admission.ts) with
 * the same strftime '%Y-%m-%dT%H:%M:%S%z' dialect; parseLedgerTs reads
 * it. Anything off-contract — malformed JSON, a non-status document,
 * a missing or unparseable stamp — returns null, which the caller
 * treats as "recovery unproven", never as healthy.
 */
export function parseStatusLastTick(text: string): number | null {
  let doc: unknown;
  try { doc = JSON.parse(text); } catch { return null; }
  if (!isRecord(doc)) return null;
  if (doc['schema'] !== 'dispatchd.status.v1') return null;
  return parseLedgerTs(doc['last_tick']);
}

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const iso = (ms: number): string => new Date(ms).toISOString();

function snapshotPrompt(verdict: ProcessSnapshotVerdict, statusLastTickMs: number | null): string {
  const reason = verdict.reason === null ? '' : ` Recorded reason: ${verdict.reason}.`;
  const corroboration = statusLastTickMs === null
    ? ' queue/status.json carries no completed-tick stamp this fold could read, so persistence beyond this snapshot is unverified.'
    : ` The last completed tick recorded in queue/status.json is ${iso(statusLastTickMs)} — before this snapshot — so ticks keep reaching the liveness phase and dying before the status write.`;
  return [
    `Phantom's dispatcher process snapshot reports unknown — the latest recorded tick could not inspect the host process table and exited early, the self-improvement work this backlog exists for.`,
    '',
    `The liveness phase writes queue/process-snapshot.json on every tick: observed_at ${iso(verdict.observedAtMs)} with known=false means \`ps\` failed, or worker worktrees existed and the \`lsof -d cwd\` inspection failed or returned nothing. Ownership of every worker and queue claim is then unknown, so the tick preserves them all and exits 0 — fail-closed by design, and silent by accident: the only durable trace is this state file.${reason}${corroboration}`,
    '',
    'The evidence is queue/process-snapshot.json under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR), corroborated by queue/status.json\'s last_tick when it parses. The writer is the pinned ops-side dispatcher (~/.ashlr-runs/bin/dispatchd.py); this repository owns the reviewed source candidate contrib/mac/dispatchd.py and every reader of the queue state. `phm fleet unfed --json`, `phm pool admission --json` and the metrics loop all read status.json — none of them sees this file, and the early exit writes no dispatch-events.log row, so the blindness is invisible to every journal the improvement loop folds.',
    '',
    `Find which side owns the failure before changing anything: check whether \`ps\`/\`lsof\` actually fail on this host (PATH, sandbox profile, proc visibility, a hung process table) — that is host state, report what the evidence shows; check whether the candidate's liveness phase should journal an ev() row or metric() record when it fails closed, since today the early exit leaves no durable trace beyond this file; and check whether any reader (fleet status, admission report, this feed) should surface the verdict. If the snapshot now reads known=true — the blindness was a transient the next tick recovered from — or the file is gone because a dispatcher revision replaced the writer, report no-change and name the evidence. If the cause is ops-side — the pinned dispatcher, the host process tools, or launchd state — name it for Security review rather than editing re-pinned files from a session.`,
  ].join('\n');
}

/**
 * Backlog items for the dispatcher's recorded fail-closed liveness
 * verdicts. Total: any read or parse failure yields no items rather
 * than throwing into discovery.
 */
export async function processSnapshotBacklogItems(opts: ProcessSnapshotItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    // Same precedence the sibling fleet-evidence feeds apply: explicit
    // dir, then a non-empty ASHLR_RUNS_DIR, then ~/.ashlr-runs.
    const envRuns = process.env['ASHLR_RUNS_DIR']?.trim();
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns !== '' ? envRuns : join(home, '.ashlr-runs'));
    const nowMs = (opts.now ?? new Date()).getTime();
    const snapshotPath = opts.snapshotPath ?? join(runsDir, PROCESS_SNAPSHOT_RELATIVE);
    const statusPath = opts.statusPath ?? join(runsDir, STATUS_RELATIVE);

    const snapshotRead = await readLedgerFile(snapshotPath, SNAPSHOT_MAX_BYTES);
    if (snapshotRead.state !== 'read') return [];
    const verdict = parseProcessSnapshotDocument(snapshotRead.text);
    if (verdict === null || verdict.known) return [];
    // Freshness: the stamp is rewritten on every tick attempt, so only a
    // stamp inside the bound is a live verdict; older means the writer
    // stopped (a different failure), future is off-contract.
    if (verdict.observedAtMs > nowMs || nowMs - verdict.observedAtMs > PROCESS_SNAPSHOT_FRESH_MS) return [];

    // Recovery check: a status.json last_tick at or after the failed
    // snapshot proves a later tick completed — the blindness was
    // transient. Unreadable or unstamped status cannot prove recovery.
    const statusRead = await readLedgerFile(statusPath, STATUS_MAX_BYTES);
    const statusLastTickMs = statusRead.state === 'read' ? parseStatusLastTick(statusRead.text) : null;
    if (statusLastTickMs !== null && statusLastTickMs >= verdict.observedAtMs) return [];

    const id = `fleet-process-snapshot-${createHash('sha256').update('process-snapshot:dispatchd').digest('hex').slice(0, 16)}`;
    return [{
      id,
      title: `Dispatcher process snapshot reports unknown — fleet failing closed`.slice(0, MAX_TITLE_CHARS),
      prompt: snapshotPrompt(verdict, statusLastTickMs),
      area: 'process-snapshot',
      priority: 3,
      ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
    }];
  } catch {
    return [];
  }
}
