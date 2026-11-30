/**
 * Daemon-activity heartbeat journal recurring unclean exits →
 * self-improvement backlog items.
 *
 * The resident daemon's lock heartbeat (startDaemonLockHeartbeat in
 * src/core/daemon/loop.ts, refreshActivity wired to it) appends one
 * metadata-only DaemonActivityRowV1 per beat to
 * <ashlr>/daemon-activity/<UTC-date>.jsonl — writeDaemonActivity in
 * src/core/daemon/activity.ts validates the row under a closed contract
 * (schemaVersion 1, authority 'none', canonical observedAt and
 * daemonStartedAt, a fresh instanceId per daemon process run, pid,
 * processStartRef, phase inside starting|tick|post-tick|idle|stopping,
 * and activeChildren only on post-tick), partitions per UTC day, keeps
 * the newest eight partitions and compacts a full one instead of
 * dropping appends. Every field is closed vocabulary or a canonical
 * timestamp — the journal carries no free text by design.
 *
 * Each daemon process run mints one instanceId. The loop's cleanup path
 * (transitionToStopping at the end of runDaemonLoop) writes a final
 * 'stopping' row on every handled exit — SIGINT/SIGTERM, the kill
 * switch, ownership loss, and even a caught loop exception all reach
 * it. An instance whose heartbeats simply stop on any other phase —
 * superseded by a successor instance's rows — never ran that cleanup:
 * SIGKILL, an OOM kill, a native crash, power loss, or an ownership
 * loss whose refreshActivity early-return suppressed the stopping row.
 * Those are the unclean exits this feed counts.
 *
 * Until now the journal's only readers were point-in-time freshness
 * views — readDaemonActivity feeds `phm fleet status`'s daemon card
 * (src/core/fleet/status.ts) and the web journal model
 * (src/web-ui/routes/journal/journal-model.ts) — so a daemon that kept
 * dying uncleanly looked like a healthy heartbeat between restarts,
 * never a pattern, never work. tickHealthBacklogItems folds the daemon
 * tick ledger's recorded phase outcomes, but a process that dies before
 * or outside a recorded tick leaves no tick evidence at all; the
 * heartbeat journal is the only record that sees every exit.
 * daemonActivityBacklogItems carries the recurring unclean exits into
 * discoverBacklog, so `phm improve discover` and the scheduler's
 * autoDiscover queue them exactly like the sibling fleet-evidence feeds
 * beside it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. Each in-scope partition is read once through
 *    readLedgerTail's bounded no-follow tail; the directory is listed,
 *    never written, and no lock, process or network is touched. A
 *    missing directory is the writer's normal first-run state (the
 *    daemon has never run here); a missing partition file is skipped, an
 *    unreadable one is counted in the prompt's coverage note — unknown
 *    stays unknown, never a guessed tally.
 *  - Rows count only under the writer's contract: parseDaemonActivityEntry
 *    mirrors parseRow in activity.ts — the exact nine-key shape,
 *    schemaVersion 1, authority 'none', canonical round-trip timestamps
 *    with daemonStartedAt not after observedAt, the instanceId UUID
 *    shape, a positive pid, a null-or-64-hex processStartRef, the closed
 *    phase vocabulary and the post-tick-only activeChildren bound.
 *    Malformed lines are counted, never guessed.
 *  - An exit is counted only when it is proven: an instance counts as
 *    ended only when a later heartbeat exists under a different
 *    instanceId — the journal's own newest row marks the possibly-live
 *    instance, which is never counted (a dead daemon that never
 *    restarted is indistinguishable from a quiet one and stays
 *    unknown). An ended instance whose last recorded phase is 'stopping'
 *    ran the loop's cleanup and is a clean exit, never evidence; any
 *    other last phase is one unclean exit, booked on the UTC day of its
 *    last heartbeat.
 *  - Recurring means recorded across days at a rate that cannot be a
 *    transient: the cell emits only at DAEMON_ACTIVITY_MIN_EXITS
 *    unclean exits across DAEMON_ACTIVITY_MIN_DAYS distinct UTC days
 *    inside the 7-day window — one crash is an ops event, a one-day
 *    burst is a deploy someone already retried through, recurrence
 *    across days is a daemon that keeps dying. Daily planned restarts
 *    write 'stopping' and never count.
 *  - The evidence is this install's daemon: every row describes the
 *    resident loop this repository ships, so items emit only when the
 *    backlog target's repository name is 'phantom', the same
 *    last-segment rule the sibling fleet-evidence sources apply.
 *  - Dedup is downstream. The item id hashes the single unclean-exit
 *    cell identity — never counts, phases or timestamps — so a refresh
 *    re-derives the same id while exits keep recurring, and a daemon
 *    that stabilizes simply stops re-adding.
 *  - Every quoted field is journal structure, not free text: phases,
 *    UTC days, canonical timestamps and instance-id prefixes are
 *    contract-validated before they reach a prompt, and coverage notes
 *    state truncated tails, malformed lines and unreadable files as
 *    recorded.
 */
import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';

/** The cell is singular — every unclean exit is the same phenomenon; the cap only bounds surprises. */
export const DAEMON_ACTIVITY_BACKLOG_MAX_ITEMS = 4;
const DAEMON_ACTIVITY_ITEM_HARD_MAX = 25;
/** Evidence window: seven days, the same convention the sibling feeds anchor on. */
export const DAEMON_ACTIVITY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Future-skew allowance on heartbeat timestamps, same convention the sibling folds tolerate. */
const DAEMON_ACTIVITY_FUTURE_SKEW_MS = 60_000;
/** Unclean exits the cell needs inside the window before its recurrence counts. */
export const DAEMON_ACTIVITY_MIN_EXITS = 3;
/** Distinct UTC days the exits must span — recurring means recorded across days. */
export const DAEMON_ACTIVITY_MIN_DAYS = 2;
/**
 * Bounded tail per partition. The writer caps a partition at 2 MiB and
 * 5,000 rows, so 3 MiB retains every contract-legal row plus slack; a
 * contract-violating larger file still folds its newest rows with
 * lower-bound counts.
 */
export const DAEMON_ACTIVITY_PARTITION_TAIL_BYTES = 3 * 1024 * 1024;
/** Partition names are UTC dates; only names inside the window can hold in-window rows. */
const PARTITION_RE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;
/** The writer retains at most eight partitions; a few extra names are read defensively, never relied on. */
const MAX_PARTITIONS_READ = 16;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** The fleet's own repository label: daemon evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Contract shapes mirrored from src/core/daemon/activity.ts (INSTANCE_RE, START_REF_RE, phase vocabulary). */
const INSTANCE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const START_REF_RE = /^[a-f0-9]{64}$/;
const PHASES = new Set(['starting', 'tick', 'post-tick', 'idle', 'stopping']);
const ROW_KEYS = new Set([
  'schemaVersion', 'observedAt', 'authority', 'instanceId', 'pid', 'processStartRef',
  'daemonStartedAt', 'phase', 'activeChildren',
]);

export interface DaemonActivityItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Daemon-activity directory override (default: <ashlrHome>/daemon-activity); tests only. */
  activityDir?: string;
  /** Home for the ashlrHome default when ASHLR_HOME is unset (default: os.homedir()). */
  homeDir?: string;
  /** Most items one call emits (default DAEMON_ACTIVITY_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Evidence window in ms (default DAEMON_ACTIVITY_WINDOW_MS). */
  windowMs?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/** One validated heartbeat row: the only fields the fold consumes. */
export interface DaemonActivityRow {
  /** observedAt as epoch ms. */
  atMs: number;
  /** UTC calendar day (YYYY-MM-DD) of observedAt — the exit's booking day. */
  utcDay: string;
  instanceId: string;
  phase: string;
}

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const utcDayOf = (atMs: number): string => new Date(atMs).toISOString().slice(0, 10);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** The writer's canonicalTimestamp: parses and round-trips through toISOString. */
function canonicalTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
}

/**
 * Pure: validate one parsed partition line against the writer's row
 * contract — the same checks parseRow in src/core/daemon/activity.ts
 * applies (exact nine-key shape, schemaVersion 1, authority 'none',
 * canonical timestamps ordered daemonStartedAt <= observedAt, the
 * instanceId UUID shape, a positive pid, null-or-64-hex
 * processStartRef, the closed phase vocabulary and the post-tick-only
 * activeChildren bound). Anything else is not a heartbeat row.
 */
export function parseDaemonActivityEntry(value: unknown): DaemonActivityRow | null {
  if (!isRecord(value)) return null;
  const keys = Object.keys(value);
  if (keys.length !== ROW_KEYS.size || keys.some((key) => !ROW_KEYS.has(key))) return null;
  if (value['schemaVersion'] !== 1 || value['authority'] !== 'none') return null;
  const observedAt = value['observedAt'];
  const daemonStartedAt = value['daemonStartedAt'];
  if (!canonicalTimestamp(observedAt) || !canonicalTimestamp(daemonStartedAt)) return null;
  const atMs = Date.parse(observedAt);
  if (Date.parse(daemonStartedAt) > atMs) return null;
  const instanceId = value['instanceId'];
  if (typeof instanceId !== 'string' || !INSTANCE_RE.test(instanceId)) return null;
  const pid = value['pid'];
  if (!Number.isSafeInteger(pid) || (pid as number) <= 0) return null;
  const startRef = value['processStartRef'];
  if (!(startRef === null || (typeof startRef === 'string' && START_REF_RE.test(startRef)))) return null;
  const phase = value['phase'];
  if (typeof phase !== 'string' || !PHASES.has(phase)) return null;
  const children = value['activeChildren'];
  if (!(children === null ||
    (Number.isSafeInteger(children) && (children as number) >= 0 && (children as number) <= 64))) return null;
  if (phase !== 'post-tick' && children !== null) return null;
  return { atMs, utcDay: utcDayOf(atMs), instanceId, phase };
}

/**
 * Pure: parse one partition file's text into validated rows plus the
 * count of lines that were not on-contract records — malformed JSON
 * and off-contract rows are counted, never guessed.
 */
export function parseDaemonActivityPartition(text: string): { rows: DaemonActivityRow[]; invalidRows: number } {
  const rows: DaemonActivityRow[] = [];
  let invalidRows = 0;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    let value: unknown;
    try {
      value = JSON.parse(trimmed);
    } catch {
      invalidRows += 1;
      continue;
    }
    const row = parseDaemonActivityEntry(value);
    if (row === null) { invalidRows += 1; continue; }
    rows.push(row);
  }
  return { rows, invalidRows };
}

/** One daemon process run's heartbeat span, reduced to what the fold needs. */
interface InstanceSpan {
  instanceId: string;
  firstAtMs: number;
  lastAtMs: number;
  /** The phase of the instance's newest heartbeat — 'stopping' means the loop cleanup ran. */
  lastPhase: string;
}

/** The single recurring cell: unclean daemon exits inside the window. */
export interface DaemonActivityCell {
  /** Proven unclean exits (ended instances whose last phase was not 'stopping'). */
  exits: number;
  /** Distinct UTC days those exits' last heartbeats fall on. */
  days: Set<string>;
  /** Last-phase tallies across the exits — where each death caught the loop. */
  phaseCounts: Map<string, number>;
  /** Clean exits recorded for contrast — handled shutdowns never count as evidence. */
  cleanExits: number;
  /** Instance runs observed inside the window (ended plus the possibly-live one). */
  instances: number;
  firstExitAtMs: number;
  lastExitAtMs: number;
  /** Newest few exits for the prompt, oldest first: {atMs, phase, instanceId, uptimeMs}. */
  recent: { atMs: number; phase: string; instanceId: string; uptimeMs: number }[];
}

/**
 * Pure: fold validated heartbeat rows into the unclean-exit cell.
 * Rows are sorted by observedAt; the instance owning the journal's
 * newest heartbeat is possibly-live and never counted, every other
 * instance provably ended — 'stopping' last phase is a clean exit,
 * anything else is one unclean exit booked on its last heartbeat's UTC
 * day.
 */
export function foldDaemonActivityEvidence(
  rows: readonly DaemonActivityRow[],
  opts: { nowMs: number; windowMs?: number },
): { cell: DaemonActivityCell | null; inWindow: number; outsideWindow: number } {
  const windowMs = opts.windowMs ?? DAEMON_ACTIVITY_WINDOW_MS;
  const windowStart = opts.nowMs - windowMs;
  const windowEnd = opts.nowMs + DAEMON_ACTIVITY_FUTURE_SKEW_MS;
  const spans = new Map<string, InstanceSpan>();
  let inWindow = 0;
  let outsideWindow = 0;
  const ordered = [...rows].sort((a, b) => a.atMs - b.atMs);
  for (const row of ordered) {
    if (row.atMs < windowStart || row.atMs > windowEnd) {
      outsideWindow += 1;
      continue;
    }
    inWindow += 1;
    let span = spans.get(row.instanceId);
    if (span === undefined) {
      span = { instanceId: row.instanceId, firstAtMs: row.atMs, lastAtMs: row.atMs, lastPhase: row.phase };
      spans.set(row.instanceId, span);
    }
    // Rows arrive time-sorted; a later row always owns the span's tail.
    if (row.atMs >= span.lastAtMs) {
      span.lastAtMs = row.atMs;
      span.lastPhase = row.phase;
    }
    span.firstAtMs = Math.min(span.firstAtMs, row.atMs);
  }
  if (spans.size === 0) return { cell: null, inWindow, outsideWindow };

  // The instance owning the newest in-window heartbeat may still be
  // alive; every span whose last heartbeat precedes it provably ended.
  let newestMs = -Infinity;
  for (const span of spans.values()) newestMs = Math.max(newestMs, span.lastAtMs);
  const cell: DaemonActivityCell = {
    exits: 0,
    days: new Set(),
    phaseCounts: new Map(),
    cleanExits: 0,
    instances: spans.size,
    firstExitAtMs: Infinity,
    lastExitAtMs: -Infinity,
    recent: [],
  };
  const exits: { atMs: number; phase: string; instanceId: string; uptimeMs: number }[] = [];
  for (const span of spans.values()) {
    if (span.lastAtMs >= newestMs) continue; // possibly-live instance — unknown stays unknown
    if (span.lastPhase === 'stopping') {
      cell.cleanExits += 1;
      continue;
    }
    cell.exits += 1;
    cell.days.add(utcDayOf(span.lastAtMs));
    cell.phaseCounts.set(span.lastPhase, (cell.phaseCounts.get(span.lastPhase) ?? 0) + 1);
    cell.firstExitAtMs = Math.min(cell.firstExitAtMs, span.lastAtMs);
    cell.lastExitAtMs = Math.max(cell.lastExitAtMs, span.lastAtMs);
    exits.push({ atMs: span.lastAtMs, phase: span.lastPhase, instanceId: span.instanceId, uptimeMs: span.lastAtMs - span.firstAtMs });
  }
  exits.sort((a, b) => a.atMs - b.atMs);
  cell.recent = exits.slice(-6);
  const recurring = cell.exits >= DAEMON_ACTIVITY_MIN_EXITS && cell.days.size >= DAEMON_ACTIVITY_MIN_DAYS;
  return { cell: recurring ? cell : null, inWindow, outsideWindow };
}

/** The evidence pointers every prompt shares; the journal, its writer and its existing readers are named so the session can reproduce the fold. */
const EVIDENCE = 'The evidence is daemon-activity/<UTC-date>.jsonl under the Phantom state home ($ASHLR_HOME/daemon-activity, else ~/.ashlr/daemon-activity): writeDaemonActivity in src/core/daemon/activity.ts appends one DaemonActivityRowV1 per heartbeat — the resident daemon loop wires refreshActivity to the lock heartbeat in src/core/daemon/loop.ts (startDaemonLockHeartbeat) and to every phase transition, so a row lands roughly every lock-heartbeat interval plus on each phase change; each daemon process run mints one instanceId and the loop\'s cleanup path writes a final \'stopping\' row on every handled exit (SIGINT/SIGTERM, the kill switch, ownership loss, a caught loop exception), while SIGKILL, an OOM kill, a native crash, power loss or an ownership loss that suppressed the heartbeat never writes one. The store keeps the newest eight day partitions (MAX_PARTITIONS) at 2 MiB / 5,000 rows each, compacting a full partition rather than dropping appends. Until this feed the journal\'s only readers were point-in-time freshness views — readDaemonActivity feeds `phm fleet status`\'s daemon card in src/core/fleet/status.ts and the web journal model in src/web-ui/routes/journal/journal-model.ts — never a recurrence fold; the daemon tick ledger tickHealthBacklogItems reads only sees exits that happened inside a recorded tick.';

const NO_CHANGE = 'If the window has rolled forward, the exits were a bounded incident a restart or deploy already fixed, the unclean endings trace to host power state, manual kills or ops-pinned machinery no repository change owns — report no-change and name the evidence.';

function coverageNote(truncatedFiles: number, invalidRows: number, unreadableFiles: number, outsideWindow: number, skippedPartitions: number): string {
  const notes: string[] = [];
  if (truncatedFiles > 0) notes.push(`${truncatedFiles} partition tail(s) dropped older rows, so every count is a lower bound`);
  if (unreadableFiles > 0) notes.push(`${unreadableFiles} partition file(s) unreadable`);
  if (invalidRows > 0) notes.push(`${invalidRows} malformed or off-contract lines dropped`);
  if (outsideWindow > 0) notes.push(`${outsideWindow} rows outside the window not counted`);
  if (skippedPartitions > 0) notes.push(`${skippedPartitions} partition file(s) outside the read scope not read`);
  return notes.length === 0 ? '' : ` ${notes.join('; ')}.`;
}

function spanText(firstAtMs: number, lastAtMs: number): string {
  if (!Number.isFinite(firstAtMs) || !Number.isFinite(lastAtMs)) return '';
  const first = new Date(firstAtMs).toISOString();
  const last = new Date(lastAtMs).toISOString();
  return first === last ? ` Recorded ${first}.` : ` First ${first}, last ${last}.`;
}

function phaseTally(cell: DaemonActivityCell): string {
  const order = ['starting', 'tick', 'post-tick', 'idle'];
  const parts = order
    .filter((phase) => (cell.phaseCounts.get(phase) ?? 0) > 0)
    .map((phase) => `${phase}×${cell.phaseCounts.get(phase)}`);
  for (const [phase, count] of cell.phaseCounts) {
    if (!order.includes(phase)) parts.push(`${phase}×${count}`);
  }
  return parts.join(', ');
}

function uptimeText(uptimeMs: number): string {
  if (!Number.isFinite(uptimeMs) || uptimeMs < 0) return '';
  const minutes = Math.round(uptimeMs / 60_000);
  if (minutes < 60) return ` after ~${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return ` after ~${hours}h${minutes % 60 === 0 ? '' : `${minutes % 60}m`}`;
  return ` after ~${Math.floor(hours / 24)}d${hours % 24 === 0 ? '' : `${hours % 24}h`}`;
}

function exitLines(cell: DaemonActivityCell): string {
  return cell.recent
    .map((exit) => `- ${new Date(exit.atMs).toISOString()} last phase '${exit.phase}'${uptimeText(exit.uptimeMs)}, instance ${exit.instanceId.slice(0, 8)}`)
    .join('\n');
}

function uncleanExitPrompt(cell: DaemonActivityCell, windowDays: number, truncatedFiles: number, invalidRows: number, unreadableFiles: number, outsideWindow: number, skippedPartitions: number): string {
  const tally = phaseTally(cell);
  return [
    `Phantom's resident daemon keeps exiting without a clean stop — ${cell.exits} unclean exits across ${cell.days.size} distinct UTC days inside the ${windowDays}-day window, the self-improvement work this backlog exists for.`,
    '',
    `Each exit is one daemon process run whose heartbeats stopped on a phase other than 'stopping': the loop's cleanup path writes 'stopping' on every handled exit, so a missing one means the process never got there — SIGKILL, an OOM kill, a native crash, power loss, or an ownership loss whose heartbeat early-return suppressed the row. ${cell.instances} instance run(s) heartbeated inside the window; ${cell.cleanExits} ended cleanly on 'stopping' and are not counted.${tally === '' ? '' : ` Unclean exits by last phase: ${tally}.`}${spanText(cell.firstExitAtMs, cell.lastExitAtMs)} Newest exits:\n${exitLines(cell)}${coverageNote(truncatedFiles, invalidRows, unreadableFiles, outsideWindow, skippedPartitions)}`,
    '',
    EVIDENCE,
    '',
    `Find why the daemon keeps dying uncleanly: the last phase names where the heartbeat stopped — 'tick' means a tick was in flight (check the tick ledger and daemon logs for the kill or hang), 'starting' means startup never completed, 'idle'/'post-tick' means the loop was between units of work. Cross-reference the exit timestamps with launchd exit codes and the daemon's own log output around each instance's last heartbeat; an OOM kill or watchdog SIGKILL leaves a different signature than a native crash. The journal proves the exits happened; it does not prove why — if the cause is host power state, manual kills or ops-pinned machinery, report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

function daemonActivityItem(cell: DaemonActivityCell, repo: string, windowDays: number, truncatedFiles: number, invalidRows: number, unreadableFiles: number, outsideWindow: number, skippedPartitions: number): CloudBacklogItem {
  return {
    id: `daemon-activity-${sha('daemon-activity:unclean-exit')}`,
    title: `Resident daemon keeps exiting without a clean stop`.slice(0, MAX_TITLE_CHARS),
    prompt: uncleanExitPrompt(cell, windowDays, truncatedFiles, invalidRows, unreadableFiles, outsideWindow, skippedPartitions),
    area: 'daemon-activity',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the daemon-activity journal's recurring unclean
 * exits. Total: any read or fold failure yields no items rather than
 * throwing into discovery.
 */
export async function daemonActivityBacklogItems(opts: DaemonActivityItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    if (!CLOUD_REPO_PATTERN.test(repo)) return [];
    const home = opts.homeDir ?? homedir();
    // Same resolution activity.ts's storageRoot applies: $ASHLR_HOME when
    // absolute, else <home>/.ashlr — resolved per call so a test HOME is honored.
    const configured = process.env['ASHLR_HOME'];
    const stateHome = typeof configured === 'string' && configured.trim() !== '' && isAbsolute(configured)
      ? configured
      : join(home, '.ashlr');
    const dir = typeof opts.activityDir === 'string' && opts.activityDir !== ''
      ? opts.activityDir
      : join(stateHome, 'daemon-activity');
    if (typeof dir !== 'string' || dir === '') return [];
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowMs = opts.windowMs ?? DAEMON_ACTIVITY_WINDOW_MS;
    const windowStartDay = utcDayOf(nowMs - windowMs - 24 * 60 * 60 * 1000);

    let names: string[];
    try {
      names = (await readdir(dir)).filter((name) => PARTITION_RE.test(name));
    } catch {
      return [];
    }
    // Only partitions whose UTC date can hold in-window rows are read;
    // the row-level window does the precise filtering. Names sort
    // lexically because they are ISO dates. skippedPartitions counts
    // every contract-named file left unread — out-of-window dates and
    // any beyond the defensive read cap.
    const scoped = names
      .filter((name) => name.slice(0, 10) >= windowStartDay)
      .sort()
      .slice(-MAX_PARTITIONS_READ);
    const skippedPartitions = names.length - scoped.length;

    const reads = await Promise.all(
      scoped.map((name) => readLedgerTail(join(dir, name), DAEMON_ACTIVITY_PARTITION_TAIL_BYTES)),
    );
    const rows: DaemonActivityRow[] = [];
    let invalidRows = 0;
    let truncatedFiles = 0;
    let unreadableFiles = 0;
    for (const read of reads) {
      if (read.state !== 'read') {
        // A partition that vanished between list and open is a
        // non-event; anything else unreadable is stated, never guessed.
        if (read.state !== 'missing') unreadableFiles += 1;
        continue;
      }
      if (read.truncated) truncatedFiles += 1;
      const parsed = parseDaemonActivityPartition(read.text);
      rows.push(...parsed.rows);
      invalidRows += parsed.invalidRows;
    }

    const { cell, outsideWindow } = foldDaemonActivityEvidence(rows, { nowMs, windowMs });
    if (cell === null) return [];

    const windowDays = Math.max(1, Math.round(windowMs / (24 * 60 * 60 * 1000)));
    const limit = Math.max(1, Math.min(opts.limit ?? DAEMON_ACTIVITY_BACKLOG_MAX_ITEMS, DAEMON_ACTIVITY_ITEM_HARD_MAX));
    return [daemonActivityItem(cell, repo, windowDays, truncatedFiles, invalidRows, unreadableFiles, outsideWindow, skippedPartitions)].slice(0, limit);
  } catch {
    return [];
  }
}
