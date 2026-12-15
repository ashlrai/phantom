/**
 * Off-tick self-improvement pass journals → pass-cadence staleness items.
 *
 * The daemon's self-improvement off-tick block (src/core/daemon/loop.ts)
 * launches two dozen producer passes every twentieth maintenance tick
 * while foundry.selfImprove === true and no stop is requested. Each pass
 * journals one bounded {v:1, at, ...} row per completed pass — healthy,
 * designed-absence and thrown ('pass-error') outcomes alike — so every
 * watched journal doubles as its pass's heartbeat: appendXxxPass lands a
 * row for every non-aborted pass and appendXxxPassError lands one for a
 * pass that threw before reporting. The sibling *-pass-backlog.ts feeds
 * fold those rows' signal CONTENT (which failures recur); none of them
 * folded the rows' cadence. A journal whose newest row has aged past the
 * pass cadence while the machinery that writes it is provably alive means
 * the pass stopped being recorded: the off-tick job wedged single-flight
 * (launchOffTickJob never settles, so every later launch is skipped), the
 * append itself began failing (an unwritable metrics dir, disk pressure,
 * a planted non-regular file — both append and appendError are
 * best-effort and swallow their own write failures), or a gate regressed
 * so the job stopped launching while its siblings kept heartbeating. In
 * every case the self-improvement write-back goes dark while the daemon
 * looks healthy — the same degraded-evidence-becomes-work rule the
 * discovery-cadence feed applies to the cloud scheduler's pass journal,
 * one level down at the daemon's off-tick producers.
 *
 * The watched set is deliberately explicit, not a glob: only journals
 * whose producer is gated SOLELY on the shared self-improvement cadence
 * and that heartbeat every completed pass belong here. Excluded on
 * purpose — journals a dedicated cadence feed already owns
 * (improve-discovery.jsonl, the *-syncs.jsonl cloud-scheduled journals,
 * improve-launch-passes.jsonl), journals written by passes that are not
 * selfImprove-gated (improve-swapout-sync.jsonl and
 * improve-eval-prs-export.jsonl run every resident tick on
 * offTickMaintenance alone, improve-ci-baseline.jsonl is an on-demand
 * CLI), and journals whose producer carries an extra feature gate or no
 * per-pass heartbeat (improve-model-race.jsonl needs
 * foundry.modelRacing.enabled, improve-judge-playbook-sync.jsonl needs
 * foundry.acePlaybook, improve-post-merge-stability.jsonl only records
 * when a monitored repo has a candidate, and invent runs on its own
 * maintenance phase).
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. Each journal is read once through readLedgerTail's
 *    bounded no-follow tail; daemon.json is read once through
 *    readSource's bounded no-follow read; nothing is written and no
 *    network is touched. An unreadable or non-file journal emits
 *    nothing for that journal — its own pass-backlog's degraded-source
 *    item already owns that signal, and filing it twice would split the
 *    work.
 *  - Missing is a clean empty source: a journal that does not exist may
 *    simply mean its pass never completed on this install (self-
 *    improvement off, daemon never reached the cadence, a pass journal
 *    newer than the running daemon) — absence proves nothing, so it
 *    emits nothing and never counts toward the cohort.
 *  - Rows count only under the writer's contract: v:1 with a parseable
 *    `at`. Malformed lines are skipped and counted, never guessed; a
 *    journal with no valid stamp cannot prove staleness and stays quiet.
 *  - Staleness is measured against the pass cadence, not a wall clock
 *    guess: the block launches every twentieth tick (~5-minute ticks, so
 *    a healthy journal is never more than a few hours old even when
 *    ticks run slow). PASS_JOURNAL_CADENCE_SILENCE_HOURS sits well past
 *    that bound; future-dated rows (clock skew) read as fresh, never as
 *    evidence of a stall.
 *  - The deliberate-silence gates mirror the off-tick block's own: an
 *    item emits only when foundry.selfImprove === true in the daemon
 *    config (the exact flag loop.ts checks — NOT the cloud budget the
 *    scheduler feeds read) AND no dispatch hold is active
 *    (killSwitchOn() || daemonPaused(), the same causes stopRequested()
 *    consults — a held daemon keeps ticking but launches no self-
 *    improvement pass, so silence is expected, not a stall). Both are
 *    checked only after staleness is proven, so the common fresh-journal
 *    path pays nothing.
 *  - Daemon liveness disambiguates the all-dark case. When SOME watched
 *    journal is fresh, the cohort itself proves the machinery is
 *    producing and each stale journal is an independent pass failure —
 *    no state read is needed. When EVERY established journal is stale
 *    the whole block may be dark for one shared cause (an unwritable
 *    metrics dir, a regressed gate) OR the daemon itself may be stopped
 *    — which is a different, coarser failure the tick ledger and daemon
 *    status own. daemon.json's ticks[] newest stamp decides: a daemon
 *    that ticked within DAEMON_ALIVE_MS with enough recent ticks to have
 *    run a pass cycle is alive, so the silence is a real self-improvement
 *    gap and one aggregate item names the dark journals; a dark, missing
 *    or unreadable daemon.json suppresses the feed (cannot prove the
 *    daemon is alive — fail toward no work rather than a false stall).
 *  - Fleet machinery only: the journals describe this install's
 *    self-improvement producers, which target this repository's
 *    machinery — items emit only when the backlog target's repository
 *    name is 'phantom', the same last-segment rule the sibling sources
 *    apply.
 *  - Dedup is downstream: each item id hashes a constant per-journal
 *    key, so a refresh re-derives the same ids while the stall holds and
 *    a recovered journal simply stops re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { loadConfigReadOnly } from '../config.js';
import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';
import { readSource } from '../fleet/runs-parked-queue.js';
import { scrubSecrets } from '../util/scrub.js';

/**
 * Staleness bound: well past the worst healthy off-tick pass cadence.
 * The block launches every twentieth tick; even at a pathological
 * ~15-minute tick the cadence is ~5h, so 24h is ~5x that and matches the
 * sibling feeds' recency convention — only a genuinely dark journal
 * crosses it.
 */
export const PASS_JOURNAL_CADENCE_SILENCE_HOURS = 24;
/**
 * Daemon-liveness bound for the all-dark case: the daemon's resident
 * tick is ~5 minutes, so a newest tick inside 6h means the loop is
 * alive; beyond it the daemon is stopped or wedged and its silence is a
 * different failure the tick ledger owns.
 */
export const PASS_JOURNAL_CADENCE_DAEMON_ALIVE_HOURS = 6;
/**
 * Minimum recent ticks before the all-dark silence counts as a missed
 * pass cycle: the block launches every twentieth tick, so a daemon that
 * restarted moments ago has not yet been due a pass — its still-stale
 * journals are grace, not a stall.
 */
export const PASS_JOURNAL_CADENCE_MIN_RECENT_TICKS = 20;
/** Most items one call may emit; the watch list is far smaller. */
export const PASS_JOURNAL_CADENCE_BACKLOG_MAX_ITEMS = 25;
/** Bounded tail read per journal; pass rows are small and the cadence is hours-to-days. */
const PASS_JOURNAL_CADENCE_TAIL_BYTES = 256 * 1024;
/** daemon.json is metadata-only state; 4 MiB is many times the realistic size (100 ticks × bounded ledgers). */
const DAEMON_STATE_MAX_BYTES = 4 * 1024 * 1024;
/** The daemon state file name under the ASHLR root (daemonStatePath()'s resolution — ASHLR_HOME does not relocate it). */
const DAEMON_STATE_RELATIVE = 'daemon.json';
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** The fleet's own repository label: pass-journal evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';

/**
 * The off-tick self-improvement pass journals this feed watches, as
 * metrics/-relative paths. Every entry is a journal whose producer is
 * gated solely on the shared selfImprove + every-twentieth-tick +
 * offTickMaintenance block and that appends a {v:1, at} row for every
 * completed (or thrown) pass — see the module header for the excluded
 * neighbours and why. An entry may precede its producer module (a pass
 * journal landing through a sibling change): a missing journal is a
 * clean empty source and emits nothing until the producer writes.
 */
export const PASS_JOURNAL_CADENCE_WATCHED: readonly string[] = [
  'improve-reflection.jsonl',
  'improve-reward-sync.jsonl',
  'improve-pr-telemetry-sync.jsonl',
  'improve-session-telemetry-sync.jsonl',
  'improve-outside-pr-telemetry-sync.jsonl',
  'improve-tool-telemetry-sync.jsonl',
  'improve-pr-rating-sync.jsonl',
  'improve-skill-nudge.jsonl',
  'improve-empty-tag-sync.jsonl',
  'improve-model-cap-sync.jsonl',
  'improve-visit-sync.jsonl',
  'improve-runs-history-sample.jsonl',
  'improve-ci-boundary-sync.jsonl',
  'improve-learn-propose.jsonl',
  'improve-scorecard-snapshot.jsonl',
  'improve-weight-replay-sync.jsonl',
  'improve-tune-weights-sync.jsonl',
  'improve-prompt-eval-sync.jsonl',
  'improve-experiment-stamp.jsonl',
  'improve-experiment-policy-apply.jsonl',
  'improve-telemetry-sync.jsonl',
  'improve-route-shadow-eval-sync.jsonl',
  'improve-retro-sweep-sync.jsonl',
  'improve-test-supply-probe.jsonl',
];

/**
 * The improve-* pass journals this feed deliberately does NOT watch, as
 * metrics/-relative name → why. The coverage contract in
 * test/improve-pass-journal-cadence-backlog.test.ts requires every
 * *-pass-journal.ts module's journals to land in exactly one of
 * PASS_JOURNAL_CADENCE_WATCHED or this map, so a new producer forces a
 * cadence decision instead of silently going unwatched. Entries here
 * mirror the module header's exclusion categories: journals a
 * dedicated cadence feed already owns, journals written by passes that
 * are not selfImprove+20-gated, and journals whose producer carries an
 * extra feature gate, a conditional heartbeat, or its own phase.
 */
export const PASS_JOURNAL_CADENCE_EXCLUDED: Readonly<Record<string, string>> = {
  'improve-ci-baseline.jsonl': 'on-demand `phm ci baseline` CLI pass — no scheduled cadence to go stale against',
  'improve-ci-rerun.jsonl': 'interval-gated resident-tick job on offTickMaintenance — outside the selfImprove+20 block',
  'improve-cloud-refresh.jsonl': 'cloud scheduler\'s 10-minute delivery-tracker refresh — cloud-refresh-backlog owns its stall fold',
  'improve-counterfactual-replay.jsonl': 'extra foundry.counterfactual feature gate plus the producer-maintenance ancillary cadence — designed silence while the flag is off, outside the selfImprove+20 block; counterfactual-replay-pass-backlog owns its signal fold',
  'improve-discovery.jsonl': 'owned by the dedicated discovery-cadence feed (discovery-cadence-backlog.ts)',
  'improve-eval-prs-export.jsonl': 'interval-gated resident-tick job on offTickMaintenance — outside the selfImprove+20 block',
  'improve-invent.jsonl': 'invent runs on its own maintenance phase — outside the shared off-tick block',
  'improve-judge-playbook-sync.jsonl': 'extra foundry.acePlaybook feature gate — designed silence while the flag is off',
  'improve-launch-passes.jsonl': 'owned by the dedicated improve-launch staleness fold (improve-launch-backlog.ts)',
  'improve-model-race.jsonl': 'extra foundry.modelRacing.enabled feature gate — designed silence while the flag is off',
  'improve-outcome-syncs.jsonl': 'cloud scheduler\'s hourly sync journal — outcome-sync-backlog owns its stall fold',
  'improve-outcome-watcher.jsonl': 'extra foundry.outcomeWatcher feature gate plus the producer-maintenance ancillary cadence — designed silence while the flag is off, outside the selfImprove+20 block',
  'improve-outside-pr-syncs.jsonl': 'cloud scheduler\'s hourly sync journal — outside-pr-sync-pass-backlog owns its stall fold',
  'improve-post-merge-stability.jsonl': 'only records when a monitored repo has a stability candidate — conditional producer',
  'improve-revert-syncs.jsonl': 'cloud scheduler\'s hourly sync journal — revert-sync-backlog owns its stall fold',
  'improve-scheduled-syncs.jsonl': 'cloud scheduler\'s hourly sync journal — scheduled-sync-backlog owns its stall fold',
  'improve-swapout-sync.jsonl': 'resident-tick job on offTickMaintenance — outside the selfImprove+20 block',
};

export interface PassJournalCadenceItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/improve-*.jsonl; $ASHLR_RUNS_DIR wins when set and non-empty, else <home>/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** ASHLR root holding daemon.json for the all-dark liveness read (default: <home>/.ashlr — ASHLR_HOME does not relocate daemon.json). */
  ashlrRoot?: string;
  /** Journal watch-list override (default PASS_JOURNAL_CADENCE_WATCHED) — metrics/-relative names. */
  watched?: readonly string[];
  /** Staleness bound in hours (default PASS_JOURNAL_CADENCE_SILENCE_HOURS). */
  silenceHours?: number;
  /** Daemon-liveness bound in hours for the all-dark case (default PASS_JOURNAL_CADENCE_DAEMON_ALIVE_HOURS). */
  daemonAliveHours?: number;
  /** Minimum recent ticks proving a pass cycle was due in the all-dark case (default PASS_JOURNAL_CADENCE_MIN_RECENT_TICKS). */
  minRecentTicks?: number;
  /** Most items one call emits (default PASS_JOURNAL_CADENCE_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring staleness and liveness (default: now). */
  now?: Date;
  /** Self-improvement armed gate (default: foundry.selfImprove === true via loadConfigReadOnly — the flag loop.ts checks). */
  selfImprove?: () => boolean;
  /** Dispatch-hold gate mirroring stopRequested's deliberate causes (default: killSwitchOn() || daemonPaused()). */
  held?: () => boolean | Promise<boolean>;
  /** Daemon-liveness gate for the all-dark case (default: daemon.json ticks[] shows a live, pass-due daemon). */
  daemonAlive?: () => boolean | Promise<boolean>;
}

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

// ---------------------------------------------------------------------------
// Row contract — the cadence fields of one persisted pass row
// ---------------------------------------------------------------------------

/** One projected pass stamp: when the pass journaled. */
interface PassStamp {
  atMs: number;
}

/**
 * Structural validation of one persisted pass row against the writer's
 * contract, narrowed to the cadence field this feed folds: v:1 and a
 * parseable `at`. Pass rows and 'pass-error' rows share this shape, so a
 * thrown pass still heartbeats. Returns null for a corrupted or foreign
 * row so the caller counts it skipped rather than let damaged evidence
 * masquerade as a real pass.
 */
function projectStamp(value: unknown): PassStamp | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row['v'] !== 1) return null;
  if (typeof row['at'] !== 'string') return null;
  const atMs = Date.parse(row['at']);
  if (!Number.isFinite(atMs)) return null;
  return { atMs };
}

// ---------------------------------------------------------------------------
// Gates — the deliberate-silence checks, evaluated only after staleness
// ---------------------------------------------------------------------------

/**
 * Self-improvement armed gate: the exact flag the off-tick block checks
 * (`foundry.selfImprove === true` in loop.ts), read through
 * loadConfigReadOnly — deliberately NOT the cloud budget
 * selfImproveEnabledGate() the scheduler feeds use, because these
 * producers are daemon-side. Total: an absent or unreadable flag reads
 * as off, which suppresses the feed — cannot prove armed, cannot prove
 * a stall.
 */
function selfImproveArmedGate(): boolean {
  try {
    return (loadConfigReadOnly().foundry as Record<string, unknown> | undefined)?.['selfImprove'] === true;
  } catch {
    return false;
  }
}

/**
 * Dispatch-hold gate, mirroring the deliberate causes stopRequested()
 * consults before launching any off-tick self-improvement pass:
 * killSwitchOn() (the global KILL sentinel) or daemonPaused() (the
 * daemon.paused sentinel). A held daemon keeps ticking — daemon.json
 * stays fresh — but launches no self-improvement pass, so journal
 * silence under a hold is expected, not a stall. Unreadable state holds
 * — the same fail-closed direction the daemon takes.
 */
async function daemonHoldGate(): Promise<boolean> {
  try {
    const [{ killSwitchOn }, { daemonPaused }] = await Promise.all([
      import('../sandbox/policy.js'),
      import('../daemon/pause.js'),
    ]);
    return killSwitchOn() || daemonPaused();
  } catch {
    return true;
  }
}

// ---------------------------------------------------------------------------
// Daemon liveness — the all-dark disambiguator
// ---------------------------------------------------------------------------

interface DaemonLiveness {
  /** Newest persisted tick stamp in ms, or null when no tick parses. */
  newestTickMs: number | null;
  /** Ticks stamped inside the alive window. */
  recentTicks: number;
}

/**
 * Read daemon.json's ticks[] history and project the liveness fields the
 * all-dark case needs: the newest tick stamp and how many ticks landed
 * inside the alive window. Tolerant: a missing, non-file, oversized or
 * unparseable state yields nulls — the caller treats that as "cannot
 * prove the daemon is alive" and suppresses. Only ticks[].ts is folded;
 * reasons and phase ledgers are the tick-health feed's evidence, not
 * this one's.
 */
async function readDaemonLiveness(ashlrRoot: string, nowMs: number, aliveMs: number): Promise<DaemonLiveness | null> {
  const read = await readSource(join(ashlrRoot, DAEMON_STATE_RELATIVE), DAEMON_STATE_MAX_BYTES, false);
  if (read.state !== 'healthy' || read.text.trim() === '') return null;
  let parsed: unknown;
  try { parsed = JSON.parse(read.text); } catch { return null; }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const ticks = (parsed as Record<string, unknown>)['ticks'];
  if (!Array.isArray(ticks)) return null;
  let newestTickMs: number | null = null;
  let recentTicks = 0;
  const aliveFloorMs = nowMs - aliveMs;
  for (const entry of ticks) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
    const ts = (entry as Record<string, unknown>)['ts'];
    if (typeof ts !== 'string') continue;
    const tsMs = Date.parse(ts);
    if (!Number.isFinite(tsMs)) continue;
    if (newestTickMs === null || tsMs > newestTickMs) newestTickMs = tsMs;
    if (tsMs >= aliveFloorMs && tsMs <= nowMs) recentTicks++;
  }
  return { newestTickMs, recentTicks };
}

/**
 * Daemon-liveness gate shared by the cadence feeds that fold a pass
 * journal's silence: true only when daemon.json shows a daemon that
 * ticked inside the alive window AND recorded enough recent ticks to
 * have launched at least one pass cycle — so a daemon that restarted
 * moments ago (still inside its first few ticks) reads as not-yet-due
 * rather than a stall. Injectable for tests; the default performs the
 * bounded state read above.
 */
export async function daemonAliveGate(opts: {
  ashlrRoot: string;
  nowMs: number;
  aliveMs: number;
  minRecentTicks: number;
  override?: () => boolean | Promise<boolean>;
}): Promise<boolean> {
  if (opts.override !== undefined) return await opts.override();
  const live = await readDaemonLiveness(opts.ashlrRoot, opts.nowMs, opts.aliveMs);
  if (live === null || live.newestTickMs === null) return false;
  if (opts.nowMs - live.newestTickMs > opts.aliveMs) return false;
  return live.recentTicks >= opts.minRecentTicks;
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is <runs dir>/metrics/improve-<pass>.jsonl — the daemon\'s self-improvement off-tick block (src/core/daemon/loop.ts, every twentieth maintenance tick while foundry.selfImprove === true and no stop is requested) launches each producer and its appendXxxPass / appendXxxPassError (src/core/improve/*-pass-journal.ts) lands one {v:1, at, ...} row per completed or thrown pass, so the journal doubles as the pass\'s heartbeat. The sibling *-pass-backlog.ts feeds fold the rows\' signal content; this feed folds their cadence.';

const NO_CHANGE = 'If foundry.selfImprove is off in the daemon config, the daemon is stopped or paused (daemon.json\'s ticks[] goes quiet — a different, coarser failure the tick ledger owns), the KILL switch or daemon.paused sentinel is armed (stopRequested() launches no self-improvement pass while the daemon keeps ticking — deliberate silence, not a stall), the runs dir moved ($ASHLR_RUNS_DIR resolving differently for the daemon process than for this read — a moved dir reads as a missing journal, a clean empty source), the pass\'s own feature gate is off (the watched set excludes feature-gated producers, but verify the job still launches in the tick phases), or repairing the cause needs an owner decision (credentials, billing, a protected gate, or the host-pinned dispatcher machinery — report no-change and name the evidence).';

function ageText(ageMs: number): string {
  const hours = ageMs / 3_600_000;
  if (hours >= 48) return `${(hours / 24).toFixed(1)} day(s)`;
  return `${hours.toFixed(1)} hour(s)`;
}

function passLabel(journalName: string): string {
  return journalName.replace(/^improve-/, '').replace(/\.jsonl$/, '');
}

interface StaleJournal {
  journal: string;
  newestMs: number;
  ageMs: number;
  rows: number;
  skippedRows: number;
  truncated: boolean;
}

function stalePrompt(stats: {
  stale: readonly StaleJournal[];
  silenceMs: number;
  repo: string;
}): string {
  const lines = stats.stale.map((s) => {
    const iso = new Date(s.newestMs).toISOString();
    const coverage = [
      s.truncated ? 'tail truncated' : null,
      s.skippedRows > 0 ? `${s.skippedRows} malformed row(s)` : null,
    ].filter((x): x is string => x !== null).join('; ');
    return `  - ${s.journal} (${passLabel(s.journal)}): newest pass ${ageText(s.ageMs)} old (${iso}), ${s.rows} valid row(s) read${coverage === '' ? '' : `, ${coverage}`}`;
  });
  return [
    `Phantom's self-improvement off-tick pass journals (${stats.repo}) have gone stale while sibling passes keep heartbeating: ${stats.stale.length} watched journal(s) under <runs dir>/metrics/ have no pass row inside the ${ageText(stats.silenceMs)} bound, yet at least one sibling journal is fresh — so the daemon is alive, self-improvement is armed and the shared every-twentieth-tick block is launching, but these passes stopped being recorded.`,
    '',
    ...lines,
    '',
    'A journal only records a pass when its off-tick job runs to completion: appendXxxPass lands a row for every non-aborted pass (healthy and designed-absence included) and appendXxxPassError lands one for a throw — and both appends are best-effort, swallowing their own write failures. For each named journal find which side owns the silence: check the daemon tick phases for the job still launching (a wedged single-flight launchOffTickJob never settles and skips every later launch), whether the metrics/ dir under the resolved runs dir ($ASHLR_RUNS_DIR else ~/.ashlr-runs) is writable and still a regular-file path the O_APPEND|O_NOFOLLOW open accepts, and the daemon log for the pass throwing before its append. A pass whose own gate legitimately keeps it from launching is a designed absence — but the watched set excludes feature-gated producers, so a watched journal this stale while siblings heartbeat is real evidence. Run the affected suite. ' + NO_CHANGE,
    '',
    EVIDENCE,
  ].join('\n');
}

function darkPrompt(stats: {
  stale: readonly StaleJournal[];
  silenceMs: number;
  repo: string;
}): string {
  const names = stats.stale.map((s) => s.journal).join(', ');
  const oldest = stats.stale.reduce((a, b) => (a.newestMs <= b.newestMs ? a : b));
  const count = stats.stale.length;
  return [
    count === 1
      ? `Phantom's self-improvement off-tick pass journal (${stats.repo}) has gone silent with no fresh sibling to compare against: the only watched journal that has ever recorded a pass (${stats.stale[0]!.journal}) has a newest row older than the ${ageText(stats.silenceMs)} bound (oldest evidence ${new Date(oldest.newestMs).toISOString()}), while daemon.json shows the daemon alive and ticking enough to have launched pass cycles — so the shared every-twentieth-tick self-improvement block stopped producing rows for it.`
      : `Phantom's self-improvement off-tick pass journals (${stats.repo}) have ALL gone silent together: every watched journal under <runs dir>/metrics/ that has ever recorded a pass has a newest row older than the ${ageText(stats.silenceMs)} bound (oldest evidence ${new Date(oldest.newestMs).toISOString()}), while daemon.json shows the daemon alive and ticking enough to have launched pass cycles — so the shared every-twentieth-tick self-improvement block itself stopped producing rows, not any single pass.`,
    '',
    `Silent journals: ${names}.`,
    '',
    'When no watched journal is fresh the likely causes are shared, not per-pass: check whether the metrics/ directory under the resolved runs dir ($ASHLR_RUNS_DIR else ~/.ashlr-runs) became unwritable or non-regular (every appendXxxPass and appendXxxPassError is best-effort and swallows its own write failure, so a dead journal write leaves the passes running but recording nothing), whether the self-improvement off-tick block in src/core/daemon/loop.ts still launches (the foundry.selfImprove === true && ticks.length % 20 === 0 && offTickMaintenance gate, and stopRequested()\'s killSwitchOn/daemonPaused causes), and the daemon log for a regression that skips the block or this pass. A deliberately held or stopped daemon is NOT this case — daemon.json\'s fresh ticks already ruled that out. Run the affected suite. ' + NO_CHANGE,
    '',
    EVIDENCE,
  ].join('\n');
}

function staleItem(stats: {
  stale: readonly StaleJournal[];
  silenceMs: number;
  repo: string;
  /** True when NO watched journal is fresh — the whole established cohort is dark (shared-cause framing). */
  cohortDark: boolean;
}): CloudBacklogItem {
  const count = stats.stale.length;
  const title = (count === 1
    ? `${passLabel(stats.stale[0]!.journal)} pass journal has gone stale`
    : `${count} self-improvement pass journals have gone stale`).slice(0, MAX_TITLE_CHARS);
  const single = count === 1 ? stats.stale[0]! : null;
  return {
    id: `improve-pass-cadence-${sha(`pass-cadence:stale:${stats.cohortDark ? 'cohort' : (single?.journal ?? 'multi')}`)}`,
    title,
    prompt: scrubSecrets(stats.cohortDark ? darkPrompt(stats) : stalePrompt(stats)),
    area: 'improve-pass-cadence',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(stats.repo) ? { repo: stats.repo } : {}),
  };
}

// ---------------------------------------------------------------------------
// Feed
// ---------------------------------------------------------------------------

interface JournalFold {
  journal: string;
  state: 'fresh' | 'stale' | 'empty';
  newestMs: number | null;
  rows: number;
  skippedRows: number;
  truncated: boolean;
}

/**
 * Backlog items for self-improvement off-tick pass journals that stopped
 * recording while the machinery is provably alive. Total: a missing or
 * unreadable journal yields no items for that journal (missing is a clean
 * empty source; unreadable is the sibling feed's degraded signal), a
 * journal whose newest valid stamp is inside the silence bound yields no
 * items, an install whose watched journals are all absent yields no items
 * (no pass may ever have completed), and any stale evidence under a
 * disabled, held or unproven-alive install yields no items — deliberate
 * silence is not a stall.
 */
export async function passJournalCadenceBacklogItems(
  opts: PassJournalCadenceItemsOptions,
): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    const runsDir = opts.runsDir ?? (process.env['ASHLR_RUNS_DIR'] !== undefined && process.env['ASHLR_RUNS_DIR'] !== ''
      ? process.env['ASHLR_RUNS_DIR']
      : join(home, '.ashlr-runs'));
    const ashlrRoot = opts.ashlrRoot ?? join(home, '.ashlr');
    const watched = opts.watched ?? PASS_JOURNAL_CADENCE_WATCHED;
    const nowMs = (opts.now ?? new Date()).getTime();
    const silenceMs = opts.silenceHours !== undefined && Number.isFinite(opts.silenceHours) && opts.silenceHours > 0
      ? opts.silenceHours * 3_600_000
      : PASS_JOURNAL_CADENCE_SILENCE_HOURS * 3_600_000;

    // Fold every watched journal's newest valid stamp. Missing and
    // unreadable journals fold to 'empty' — they prove nothing and never
    // count toward the cohort.
    const folds: JournalFold[] = [];
    for (const journal of watched) {
      const journalPath = join(runsDir, 'metrics', journal);
      const tail = await readLedgerTail(journalPath, PASS_JOURNAL_CADENCE_TAIL_BYTES);
      if (tail.state !== 'read') {
        folds.push({ journal, state: 'empty', newestMs: null, rows: 0, skippedRows: 0, truncated: false });
        continue;
      }
      let newestMs: number | null = null;
      let rows = 0;
      let skippedRows = 0;
      for (const line of tail.text.split('\n')) {
        if (line.trim() === '') continue;
        let parsed: unknown;
        try { parsed = JSON.parse(line); } catch { skippedRows++; continue; }
        const stamp = projectStamp(parsed);
        if (stamp === null) { skippedRows++; continue; }
        rows++;
        if (newestMs === null || stamp.atMs > newestMs) newestMs = stamp.atMs;
      }
      const state: JournalFold['state'] = newestMs === null ? 'empty'
        : nowMs - newestMs > silenceMs ? 'stale' : 'fresh';
      folds.push({ journal, state, newestMs, rows, skippedRows, truncated: tail.truncated });
    }

    const established = folds.filter((f) => f.state !== 'empty');
    const stale = established.filter((f) => f.state === 'stale');
    const fresh = established.filter((f) => f.state === 'fresh');
    if (stale.length === 0) return [];

    // Deliberate-silence gates, evaluated only now that staleness is proven.
    const armed = opts.selfImprove ?? selfImproveArmedGate;
    if (!armed()) return [];
    const held = opts.held ?? daemonHoldGate;
    if (await held()) return [];

    const staleJournals: StaleJournal[] = stale.map((f) => ({
      journal: f.journal,
      newestMs: f.newestMs!,
      ageMs: nowMs - f.newestMs!,
      rows: f.rows,
      skippedRows: f.skippedRows,
      truncated: f.truncated,
    }));

    // Some sibling fresh → the cohort proves the machinery is producing;
    // each stale journal is an independent pass failure. Emit per journal.
    if (fresh.length > 0) {
      const limit = Math.max(1, Math.min(opts.limit ?? PASS_JOURNAL_CADENCE_BACKLOG_MAX_ITEMS, PASS_JOURNAL_CADENCE_BACKLOG_MAX_ITEMS));
      return staleJournals.slice(0, limit).map((s) => staleItem({
        stale: [s],
        silenceMs,
        repo,
        cohortDark: false,
      }));
    }

    // Every established journal is stale — the whole block may be dark for
    // one shared cause, or the daemon itself may be stopped. Only a daemon
    // provably alive (ticked inside the window, enough recent ticks to have
    // run a pass cycle) turns the silence into self-improvement evidence.
    const aliveMs = opts.daemonAliveHours !== undefined && Number.isFinite(opts.daemonAliveHours) && opts.daemonAliveHours > 0
      ? opts.daemonAliveHours * 3_600_000
      : PASS_JOURNAL_CADENCE_DAEMON_ALIVE_HOURS * 3_600_000;
    const minRecentTicks = opts.minRecentTicks !== undefined && Number.isFinite(opts.minRecentTicks) && opts.minRecentTicks > 0
      ? Math.floor(opts.minRecentTicks)
      : PASS_JOURNAL_CADENCE_MIN_RECENT_TICKS;
    const alive = await daemonAliveGate({
      ashlrRoot,
      nowMs,
      aliveMs,
      minRecentTicks,
      override: opts.daemonAlive,
    });
    if (!alive) return [];

    const limit = Math.max(1, Math.min(opts.limit ?? PASS_JOURNAL_CADENCE_BACKLOG_MAX_ITEMS, PASS_JOURNAL_CADENCE_BACKLOG_MAX_ITEMS));
    return [staleItem({ stale: staleJournals, silenceMs, repo, cohortDark: true })].slice(0, limit);
  } catch {
    return [];
  }
}
