/**
 * Unattended discovery pass journal → pass-cadence staleness items.
 *
 * autoDiscover (src/core/improve/discover.ts) journals one
 * {v:1, at, added, errors[]} row per pass that ran discovery — but only
 * AFTER discoverBacklog returns, appendUserBacklogItems records the items,
 * and appendDiscoveryPass lands the row (itself best-effort: its own
 * try/catch swallows every write failure). discoveryErrorsBacklogItems
 * folds the errors[] CONTENT of those rows; nothing folded the rows'
 * cadence. A journal whose newest pass row has aged past the pass
 * interval while discoverBacklog is itself running — this feed only ever
 * evaluates inside a pass — means the post-discovery path failed every
 * pass since: the journal write refused (unwritable metrics dir, disk
 * pressure, a planted non-regular file), appendUserBacklogItems or the
 * hot-patch import threw before the append (autoDiscover then returns
 * ran:false and the scheduler sees only the return value), or the cloud
 * scheduler's improve job stopped ticking entirely and this evaluation
 * came from a manual `phm improve discover`. In every case the loop's own
 * health evidence goes dark while discovery keeps looking alive — the
 * same degraded-evidence-becomes-work rule the sibling feed applies, one
 * level up: not "a source errored" but "the pass stopped being recorded".
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once through readLedgerTail's bounded
 *    no-follow tail; nothing is written and no network is touched. An
 *    unreadable or non-file journal emits nothing here — the sibling
 *    feed's degraded-source item already owns that signal, and filing it
 *    twice would split the work.
 *  - Missing is a clean empty source: a journal that does not exist may
 *    simply mean no unattended pass ever completed on this install
 *    (self-improvement off, scheduler never started, manual discovery
 *    only) — absence proves nothing, so it emits nothing.
 *  - Rows count only under the writer's contract: v:1 with a parseable
 *    `at`. Malformed lines are skipped and counted, never guessed; a
 *    journal with no valid stamp cannot prove staleness and stays quiet.
 *  - Staleness is measured against the pass cadence, not a wall clock
 *    guess: autoDiscover paces itself to AUTO_DISCOVER_EVERY_MS (6h) while
 *    the backlog has items and AUTO_DISCOVER_EMPTY_EVERY_MS (30min) once
 *    dry, on an hourly scheduler tick, so the newest healthy row is never
 *    more than ~8h old. DISCOVERY_CADENCE_SILENCE_HOURS sits well past
 *    that bound; future-dated rows (clock skew) read as fresh, never as
 *    evidence of a stall.
 *  - The deliberate-silence gates mirror autoDiscover's own: the item
 *    emits only when self-improvement is enabled in the cloud budget AND
 *    no unattended hold (kill switch or pause) is active — both checked
 *    only after staleness is proven, so the common fresh-journal path
 *    pays nothing. A manual `phm improve discover` on an install whose
 *    unattended discovery is off or held therefore stays quiet, while a
 *    stale journal under an enabled, unheld install is real evidence
 *    even when the evaluating pass itself was manual.
 *  - Fleet machinery only: the journal describes this install's
 *    self-improvement discovery, which targets this repository's
 *    machinery — items emit only when the backlog target's repository
 *    name is 'phantom', the same last-segment rule the sibling sources
 *    apply.
 *  - Dedup is downstream: the item id hashes a constant key, so a
 *    refresh re-derives the same id while the stall holds and a
 *    recovered journal simply stops re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN, readCloudBudget } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';
import { DISCOVERY_PASS_JOURNAL_RELATIVE } from './discovery-pass-journal.js';

/** Staleness bound: well past the worst healthy pass cadence (~8h). */
export const DISCOVERY_CADENCE_SILENCE_HOURS = 12;
/** Items one call may emit; the source space is a single cadence cell. */
export const DISCOVERY_CADENCE_BACKLOG_MAX_ITEMS = 1;
/** Bounded tail read; ~4 rows/day keeps months of passes inside this. */
const DISCOVERY_CADENCE_TAIL_BYTES = 512 * 1024;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** The fleet's own repository label: discovery evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';

export interface DiscoveryCadenceItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/improve-discovery.jsonl; $ASHLR_RUNS_DIR wins when set and non-empty, else <home>/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Journal override (default: join(runsDir, 'metrics', 'improve-discovery.jsonl')). */
  journalPath?: string;
  /** Staleness bound in hours (default DISCOVERY_CADENCE_SILENCE_HOURS). */
  silenceHours?: number;
  /** Most items one call emits (default DISCOVERY_CADENCE_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring staleness (default: now). */
  now?: Date;
  /** Self-improvement enabled gate (default: readCloudBudget().selfImprove.enabled). */
  enabled?: () => boolean;
  /** Unattended-hold gate mirroring cloud-api's unattendedHold (default: kill switch or pause). */
  held?: () => boolean | Promise<boolean>;
}

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

// ---------------------------------------------------------------------------
// Row contract — the cadence fields of one persisted pass row
// ---------------------------------------------------------------------------

/** One projected pass stamp: when the pass journaled and what it appended. */
interface PassStamp {
  atMs: number;
  /** Pass's appended-item count; null when the row recorded unknown or the field was malformed. */
  added: number | null;
}

/**
 * Structural validation of one persisted pass row against the writer's
 * contract, narrowed to the cadence fields this feed folds: v:1 and a
 * parseable `at`. `added` is carried for prompt context when it matches
 * the writer's non-negative-integer-or-null shape, else null — the row
 * still stamps a completed pass. Returns null for a corrupted or foreign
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
  const addedRaw = row['added'];
  const added = addedRaw === null ? null
    : typeof addedRaw === 'number' && Number.isSafeInteger(addedRaw) && addedRaw >= 0 ? addedRaw
    : null;
  return { atMs, added };
}

// ---------------------------------------------------------------------------
// Gates — the deliberate-silence checks, evaluated only after staleness
// ---------------------------------------------------------------------------

/**
 * Self-improvement enabled gate, shared by the cadence feeds whose
 * evidence producers run inside the same scheduler improve job:
 * the same budget read autoDiscover applies. Total — an unreadable
 * budget falls back to defaults.
 */
export function selfImproveEnabledGate(): boolean {
  try {
    return readCloudBudget().selfImprove.enabled;
  } catch {
    return true;
  }
}

/**
 * Unattended-hold gate, shared by the cadence feeds, mirroring
 * cloud-api's unattendedHold: the autonomy kill switch or the comms
 * pause holds every unattended self-improvement job — including the
 * outside-PR outcome sync that runs earlier in the same improve tick —
 * so a stale journal under a hold is expected silence, not a stall.
 * Unreadable stop state holds — the same fail-closed direction the
 * scheduler takes.
 */
export async function unattendedHoldGate(): Promise<boolean> {
  try {
    const [{ killSwitchOn }, { isPaused }] = await Promise.all([
      import('../sandbox/policy.js'),
      import('../comms/pause.js'),
    ]);
    return killSwitchOn() || isPaused();
  } catch {
    return true;
  }
}

// ---------------------------------------------------------------------------
// Item builder
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is <runs dir>/metrics/improve-discovery.jsonl — appendDiscoveryPass in src/core/improve/discovery-pass-journal.ts writes one {v:1, at, added, errors[]} row per pass that ran discovery, appended by autoDiscover (src/core/improve/discover.ts) only after discoverBacklog returns and appendUserBacklogItems records the items; the append itself is best-effort and swallows write failures. autoDiscover paces passes to AUTO_DISCOVER_EVERY_MS (6h) while the backlog has items and AUTO_DISCOVER_EMPTY_EVERY_MS (30min) once dry on the cloud scheduler\'s hourly improve tick (CLOUD_IMPROVE_EVERY_MS in src/core/cloud/cloud-api.ts), so the newest healthy row is never more than ~8h old. Until this feed nothing folded the rows\' cadence: discovery-errors-backlog.ts reads the errors[] content of in-window rows, and a journal that simply stopped recording passes looked identical to a healthy one.';

const NO_CHANGE = 'If self-improvement is disabled in the cloud budget, Phantom is paused or the kill switch is armed, the runs dir moved ($ASHLR_RUNS_DIR resolving differently for the scheduler process than for this read — a moved dir reads as a missing journal, a clean empty source), or unattended discovery was never enabled on this install and this evaluation came from a manual `phm improve discover`, the stale journal is expected silence — report no-change and name the evidence.';

function ageText(ageMs: number): string {
  const hours = ageMs / 3_600_000;
  if (hours >= 48) return `${(hours / 24).toFixed(1)} day(s)`;
  return `${hours.toFixed(1)} hour(s)`;
}

function stalePrompt(stats: {
  newestMs: number;
  newestAdded: number | null;
  ageMs: number;
  silenceMs: number;
  rows: number;
  skippedRows: number;
  truncated: boolean;
  repo: string;
}): string {
  const addedText = stats.newestAdded === null ? 'unknown' : `${stats.newestAdded}`;
  const newestIso = new Date(stats.newestMs).toISOString();
  const coverage = [
    stats.truncated ? 'the journal tail was truncated — older passes are outside the read window' : null,
    stats.skippedRows > 0 ? `${stats.skippedRows} malformed row(s) skipped` : null,
  ].filter((s): s is string => s !== null).join('; ');
  return [
    `Phantom's unattended self-improvement discovery pass journal (${DISCOVERY_PASS_JOURNAL_RELATIVE} under the runs dir) has gone stale for ${stats.repo}: the newest recorded pass is ${ageText(stats.ageMs)} old (${newestIso}), past the ${ageText(stats.silenceMs)} staleness bound — while this evaluation is itself running inside a discovery pass, so passes are reaching discoverBacklog yet no pass row has been journaled since.`,
    '',
    `The journal only records a pass AFTER discoverBacklog returns: appendUserBacklogItems must record the items and appendDiscoveryPass must land the row — and that append is deliberately best-effort, its try/catch swallowing every write failure. ${stats.rows} valid pass row(s) were read inside the tail window; the newest recorded ${addedText} appended item(s).${coverage === '' ? '' : ` Coverage: ${coverage}.`}`,
    '',
    'Find which post-discovery step is failing every pass: check the metrics/ directory under the resolved runs dir ($ASHLR_RUNS_DIR else ~/.ashlr-runs) is writable and still a regular-file path the O_APPEND|O_NOFOLLOW open accepts, whether the volume is full, and the cloud scheduler\'s improve-job log for autoDiscover\'s ran:false returns — an exception between discoverBacklog and appendDiscoveryPass (appendUserBacklogItems, the hot-patch import) produces exactly this silence. If the scheduler\'s improve tick has stopped entirely — the Verse server down, the scheduler refused at boot, or the job wedged — no unattended pass runs at all and this evaluation came from a manual `phm improve discover`; restart or repair the scheduler path rather than the journal. Run the affected suite. ' + NO_CHANGE,
    '',
    EVIDENCE,
  ].join('\n');
}

function staleItem(stats: {
  newestMs: number;
  newestAdded: number | null;
  ageMs: number;
  silenceMs: number;
  rows: number;
  skippedRows: number;
  truncated: boolean;
  repo: string;
}): CloudBacklogItem {
  const title = 'Discovery pass journal has gone stale'.slice(0, MAX_TITLE_CHARS);
  return {
    id: `improve-discovery-${sha('discovery-cadence:stale-journal')}`,
    title,
    prompt: scrubSecrets(stalePrompt(stats)),
    area: 'improve-discovery',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(stats.repo) ? { repo: stats.repo } : {}),
  };
}

/**
 * Backlog items for a stale unattended discovery pass journal. Total: a
 * missing journal yields no items (no unattended pass may ever have
 * completed — a clean empty source), an unreadable or non-file journal
 * yields no items (the sibling feed's degraded-source item owns that
 * signal), a journal whose newest valid stamp is inside the silence bound
 * yields no items, and a stale journal under a disabled or held install
 * yields no items — deliberate silence is not a stall.
 */
export async function discoveryCadenceBacklogItems(opts: DiscoveryCadenceItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    const runsDir = opts.runsDir ?? (process.env['ASHLR_RUNS_DIR'] !== undefined && process.env['ASHLR_RUNS_DIR'] !== ''
      ? process.env['ASHLR_RUNS_DIR']
      : join(home, '.ashlr-runs'));
    const journalPath = opts.journalPath ?? join(runsDir, DISCOVERY_PASS_JOURNAL_RELATIVE);
    const nowMs = (opts.now ?? new Date()).getTime();
    const silenceMs = opts.silenceHours !== undefined && Number.isFinite(opts.silenceHours) && opts.silenceHours > 0
      ? opts.silenceHours * 3_600_000
      : DISCOVERY_CADENCE_SILENCE_HOURS * 3_600_000;
    const tail = await readLedgerTail(journalPath, DISCOVERY_CADENCE_TAIL_BYTES);
    if (tail.state !== 'read') return [];
    let newestMs: number | null = null;
    let newestAdded: number | null = null;
    let rows = 0;
    let skippedRows = 0;
    for (const line of tail.text.split('\n')) {
      if (line.trim() === '') continue;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { skippedRows++; continue; }
      const stamp = projectStamp(parsed);
      if (stamp === null) { skippedRows++; continue; }
      rows++;
      if (newestMs === null || stamp.atMs > newestMs) {
        newestMs = stamp.atMs;
        newestAdded = stamp.added;
      }
    }
    if (newestMs === null) return [];
    const ageMs = nowMs - newestMs;
    if (ageMs <= silenceMs) return [];
    const enabled = opts.enabled ?? selfImproveEnabledGate;
    if (!enabled()) return [];
    const held = opts.held ?? unattendedHoldGate;
    if (await held()) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? DISCOVERY_CADENCE_BACKLOG_MAX_ITEMS, DISCOVERY_CADENCE_BACKLOG_MAX_ITEMS));
    const items = [staleItem({ newestMs, newestAdded, ageMs, silenceMs, rows, skippedRows, truncated: tail.truncated, repo })];
    return items.slice(0, limit);
  } catch {
    return [];
  }
}
