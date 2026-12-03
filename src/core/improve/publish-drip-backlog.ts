/**
 * publish-drip-backlog.ts — the phantom publish drip's held finished work
 * becomes improvement-backlog items.
 *
 * Evidence (all under the runs dir — $ASHLR_RUNS_DIR when absolute, else
 * ~/.ashlr-runs, the same resolution remap-backlog applies):
 *
 *  - queue/run/<job>.phdrip markers. dispatchd's _ph_drip_hold holds a
 *    finished phantom job's reap step while ashlrai/phantom's open-PR
 *    count sits at or over PH_DRIP_MAX (400) — LAND, FIXUP, CONSOLIDATE,
 *    CLOSE-* and PHX kinds are exempt, a missing or empty .line repo
 *    fails closed into the same hold, and an unreadable count fails
 *    closed too. The marker is written once on the first held tick and
 *    NOTHING removes it when the job later publishes — the only removal
 *    is the launch path's same-id marker sweep — so a marker alone never
 *    proves the job is still held. Every scanned marker is therefore
 *    cross-checked against the job's own receipts before it counts:
 *      * <job>.publish's last RESULT line (readSource tail, the same
 *        64 KiB bound change-request.ts applies) classifies the publish
 *        side: RESULT PR/EMPTY/ARCHIVED is terminal, any other RESULT is
 *        a kept-path outcome the drip check never reaches, and no RESULT
 *        line means the publish step has not run;
 *      * <job>.base's worktree field (third whitespace field, the same
 *        convention job-state.ts reads) plus a stat of that directory
 *        says whether the reap pipeline still owes the job a worktree
 *        removal;
 *      * queue/run/<job>.line's repo field confirms the job is actually
 *        phantom-targeted — the writer only holds phantom rows (or rows
 *        whose repo record is missing, which fail closed).
 *    A marker on a job with no terminal RESULT and a live worktree is
 *    finished work still waiting to publish; a marker on a terminal
 *    RESULT with a live worktree is a published job whose worktree
 *    retirement the drip keeps deferring; a marker whose worktree is
 *    gone is stale residue; anything else stays unclassified and is only
 *    ever counted, never itemized.
 *
 *  - dispatch-events.log PHANTOM_DRIP hold lines — one per job per
 *    marker lifetime, carrying the open_prs count the hold decision saw
 *    ('None' when the count itself was unreadable — itself a fail-closed
 *    hold). Same bounded tail read remap-backlog applies; a cell emits
 *    only at the recurring bars of rows and distinct UTC days inside the
 *    window, so a drained-but-saturated week still becomes work.
 *
 *  - phantom-open-prs, the dispatcher's own "<epoch> <n>" open-PR cache
 *    (fresh under ten minutes by the writer's rule). Quoted inside the
 *    prompts as context only — a stale or absent cache reads 'unknown',
 *    never zero.
 *
 *  - `phm fleet drip` (src/cli/fleet-drip.ts) is the only other reader of
 *    the markers, and it is a point-in-time gauge: it counts marker files
 *    as 'waiting jobs' without the publish/worktree cross-check, so it
 *    over-reads permanently once any job has ever been held. Until this
 *    feed the hold evidence — markers, events and the open-PR cache —
 *    had no backlog surface at all.
 *
 * Honesty rules (the sibling feeds' own):
 *  - Read-only and bounded. readdir plus per-marker lstat capped at
 *    PUBLISH_DRIP_MAX_MARKERS, detail reads (publish tail, base head,
 *    line head, worktree stat) capped at PUBLISH_DRIP_DETAIL_MAX oldest
 *    markers first, one 8 MiB ledger tail and one small cache read.
 *    Nothing is written and no network is touched.
 *  - Unknown stays unknown: an unreadable marker directory, publish
 *    receipt, base record or open-PR cache degrades that slice to
 *    'unknown' — it never counts as zero held work and never becomes an
 *    item on its own.
 *  - Job ids are validated against the fleet id shape and scrubbed
 *    before they reach a prompt; ledger-recorded repo names are folded
 *    case-insensitively and only the fleet's own repository ('phantom',
 *    bare or owner/name) inherits items, since the drip only ever holds
 *    this install's phantom jobs.
 *  - Truncation is stated, never hidden: a cut marker scan or detail
 *    pass and a truncated journal tail are quoted as lower bounds.
 */

import { createHash } from 'node:crypto';
import { lstat, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readSource } from '../fleet/runs-parked-queue.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Most items one discovery pass emits from this feed (hard cap below). */
export const PUBLISH_DRIP_BACKLOG_MAX_ITEMS = 6;
export const PUBLISH_DRIP_ITEM_HARD_MAX = 25;
/** Evidence window for the PHANTOM_DRIP event fold — the sibling fleet-evidence convention. */
export const PUBLISH_DRIP_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Bounded tail of the runs-root dispatch-events.log — the same bound remap-backlog applies. */
export const PUBLISH_DRIP_TAIL_BYTES = 8 * 1024 * 1024;
/** Marker lstats one pass performs; beyond it the scan is a stated lower bound. */
export const PUBLISH_DRIP_MAX_MARKERS = 1024;
/** Per-job receipt reads (publish tail + base + line + worktree stat) per pass, oldest markers first. */
export const PUBLISH_DRIP_DETAIL_MAX = 256;
/** Per-file byte bounds: the publish receipt tail change-request.ts applies, small heads for .base/.line, the cache line. */
const PUBLISH_RECEIPT_BYTES = 64 * 1024;
const RECORD_HEAD_BYTES = 4096;
const OPEN_PRS_BYTES = 256;
/**
 * Recurring bars. Waiting work emits at PUBLISH_DRIP_WAITING_MIN_JOBS
 * distinct jobs once the oldest first-hold marker is a day old — a
 * slow drip drain, not a burst — or at PUBLISH_DRIP_WAITING_FLOOD jobs
 * regardless of age. Published-with-worktree emits at
 * PUBLISH_DRIP_SETTLED_MIN_JOBS. Hold events emit at the sibling
 * MIN_ROWS/MIN_DAYS bars.
 */
export const PUBLISH_DRIP_WAITING_MIN_JOBS = 3;
export const PUBLISH_DRIP_WAITING_MIN_AGE_MS = 24 * 60 * 60 * 1000;
export const PUBLISH_DRIP_WAITING_FLOOD = 10;
export const PUBLISH_DRIP_SETTLED_MIN_JOBS = 3;
export const PUBLISH_DRIP_EVENTS_MIN_ROWS = 3;
export const PUBLISH_DRIP_EVENTS_MIN_DAYS = 2;
/** The fleet's own repository label: drip evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Fleet job-id shape for prompt quoting — the same bound lost-launch-backlog applies. */
const SAFE_JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Ledger-recorded text is unbounded; flatten, scrub and cap before use. */
const FIELD_MAX = 160;
/** Job ids quoted inside one prompt; the count stays exact. */
const SAMPLE_JOBS = 8;
/** Distinct UTC days quoted inside one prompt before the rest is summarized. */
const MAX_PROMPT_DAYS = 4;

const FUTURE_SKEW_MS = 60_000;

// The runs-root journal's own line grammar — the same stamps remap-backlog reads as UTC.
const EVENT = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) ([A-Z][A-Z0-9_-]{0,63})(?: (.*))?$/;
const CLOCK = /^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/;
/** `PHANTOM_DRIP hold <job> open_prs=<n|None>` — the only body dispatchd's drip branch writes. */
const DRIP_BODY = /^hold ([A-Za-z0-9][A-Za-z0-9._-]{0,127}) open_prs=(\d+|None)$/;

export interface PublishDripItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding queue/run markers, <job>.publish/.base receipts and dispatch-events.log; absolute $ASHLR_RUNS_DIR wins, else ~/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Evidence window in ms for the event fold (default PUBLISH_DRIP_WINDOW_MS). */
  windowMs?: number;
  /** Journal override (default: <runsDir>/dispatch-events.log). */
  journalPath?: string;
  /** Most items one call emits (default PUBLISH_DRIP_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window, marker ages and the open-PR cache age (default: now). */
  now?: Date;
}

/** One scanned .phdrip marker: the filename-proven job and its first-hold mtime. */
export interface PublishDripMarker {
  job: string;
  /** .phdrip mtime in ms — the first held tick; null when the lstat failed. */
  markerMs: number | null;
}

/** The publish receipt's last RESULT classification. */
export type PublishDripPublishState = 'pr' | 'empty' | 'archived' | 'other' | 'none' | 'unreadable';

/** Whether the job's recorded worktree still exists. */
export type PublishDripWorktree = 'present' | 'absent' | 'unknown';

/** What the job's own .line repo field says; 'unknown' covers missing or unparseable records (the writer's fail-closed case). */
export type PublishDripRepo = 'phantom' | 'other' | 'unknown';

/** One marker job's folded receipts. */
export interface PublishDripJobFact {
  job: string;
  markerMs: number | null;
  publish: PublishDripPublishState;
  worktree: PublishDripWorktree;
  repo: PublishDripRepo;
}

/** The marker fold's four verdicts. */
export type PublishDripVerdict = 'waiting' | 'settled' | 'residue' | 'unresolved';

export interface PublishDripMarkerCells {
  waiting: PublishDripJobFact[];
  settled: PublishDripJobFact[];
  /** Markers on fully-reaped jobs — stale residue the writer never removes. */
  residue: number;
  /** Markers that cannot be honestly classified — counted, never itemized. */
  unresolved: number;
  /** Markers beyond the detail-read cap — counts cover only the scanned prefix. */
  unscanned: number;
}

/** The PHANTOM_DRIP event fold — one fleet-wide cell; the drip only ever holds phantom jobs. */
export interface PublishDripEventCell {
  rows: number;
  jobs: Set<string>;
  days: Set<string>;
  /** Largest recorded open_prs; null when every hold recorded an unreadable count. */
  maxOpenPrs: number | null;
  /** Most recent recorded open_prs; null when the newest holds were unreadable. */
  lastOpenPrs: number | null;
  /** Holds recorded with open_prs=None — the count was unreadable and the hold failed closed. */
  unreadableCount: number;
  firstSeen: string | null;
  lastSeen: string | null;
}

/** The dispatcher's cached open-PR reading, or null when absent/malformed. */
export interface PublishDripOpenPrs {
  count: number;
  /** Cache epoch in ms. */
  epochMs: number;
}

const utcDayOf = (atMs: number): string => new Date(atMs).toISOString().slice(0, 10);

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

/**
 * The log's local wall-time stamps carry no zone; reading them as UTC
 * keeps every row on one clock — the same convention remap-backlog and
 * lane-empty-streak apply to this journal.
 */
function eventMs(date: string, clock: string): number {
  if (!CLOCK.test(clock)) return NaN;
  const ms = Date.parse(date + 'T' + clock + 'Z');
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === date ? ms : NaN;
}

/**
 * Pure: fold one journal tail into the PHANTOM_DRIP cell. Only lines
 * whose whole body matches the writer's `hold <job> open_prs=<n|None>`
 * shape count; anything else PHANTOM_DRIP-shaped is ignored rather than
 * guessed at.
 */
export function foldPublishDripEvents(
  text: string,
  opts: { nowMs: number; windowMs?: number; futureSkewMs?: number },
): PublishDripEventCell {
  const windowMs = opts.windowMs ?? PUBLISH_DRIP_WINDOW_MS;
  const skew = opts.futureSkewMs ?? FUTURE_SKEW_MS;
  const windowStart = opts.nowMs - windowMs;
  const cell: PublishDripEventCell = {
    rows: 0, jobs: new Set(), days: new Set(), maxOpenPrs: null, lastOpenPrs: null,
    unreadableCount: 0, firstSeen: null, lastSeen: null,
  };
  for (const line of text.split('\n')) {
    const event = EVENT.exec(line.trim());
    if (event === null || event[3] !== 'PHANTOM_DRIP') continue;
    const body = DRIP_BODY.exec(event[4] ?? '');
    if (body === null) continue;
    const atMs = eventMs(event[1]!, event[2]!);
    if (!Number.isFinite(atMs) || atMs < windowStart || atMs > opts.nowMs + skew) continue;
    cell.rows += 1;
    cell.jobs.add(body[1]!);
    cell.days.add(utcDayOf(atMs));
    const openPrs = body[2] === 'None' ? null : Number(body[2]);
    if (openPrs === null) {
      cell.unreadableCount += 1;
    } else {
      cell.maxOpenPrs = cell.maxOpenPrs === null ? openPrs : Math.max(cell.maxOpenPrs, openPrs);
      cell.lastOpenPrs = openPrs;
    }
    const iso = new Date(atMs).toISOString();
    cell.firstSeen = cell.firstSeen === null ? iso : (iso < cell.firstSeen ? iso : cell.firstSeen);
    cell.lastSeen = cell.lastSeen === null ? iso : (iso > cell.lastSeen ? iso : cell.lastSeen);
  }
  return cell;
}

/**
 * Pure: classify one publish receipt's text. The last RESULT line
 * decides, the same rule dispatchd's result() applies; the three
 * terminal classes are the ones after which the reap step owes the job
 * nothing but a worktree removal. 'other' is a RESULT the kept-path
 * branch handles before the drip check ever runs; 'unreadable' means the
 * receipt exists but its tail could not be read.
 */
export function publishStateOf(read: { state: string; text: string }): PublishDripPublishState {
  if (read.state === 'degraded') return 'unreadable';
  if (read.state !== 'healthy') return 'none';
  const lines = read.text.split('\n').map(l => l.trim()).filter(l => /^RESULT\b/.test(l));
  const last = lines.at(-1);
  if (last === undefined) return 'none';
  if (/^RESULT\s+PR\s+\S+/.test(last)) return 'pr';
  if (/^RESULT\s+EMPTY(?:\s|$)/.test(last)) return 'empty';
  if (/^RESULT\s+ARCHIVED\s/.test(last)) return 'archived';
  return 'other';
}

/**
 * Pure: fold per-job facts into the four marker verdicts. 'waiting' is
 * the starvation set — no terminal RESULT and a live worktree, so the
 * publish step genuinely has not run. 'settled' is publish-done with
 * retirement still owed. Worktree-absent markers are residue regardless
 * of publish state EXCEPT a missing RESULT, which is a job that vanished
 * mid-pipeline — unresolved, never silently residue. Anything the
 * receipts cannot prove stays unresolved.
 */
export function classifyDripMarkerJobs(facts: readonly PublishDripJobFact[]): PublishDripMarkerCells {
  const cells: PublishDripMarkerCells = { waiting: [], settled: [], residue: 0, unresolved: 0, unscanned: 0 };
  for (const fact of facts) {
    if (fact.worktree === 'unknown' || fact.publish === 'unreadable' || fact.publish === 'other' || fact.repo === 'other') {
      cells.unresolved += 1;
      continue;
    }
    if (fact.worktree === 'absent') {
      if (fact.publish === 'none') cells.unresolved += 1;
      else cells.residue += 1;
      continue;
    }
    if (fact.publish === 'none') cells.waiting.push(fact);
    else if (fact.publish === 'pr' || fact.publish === 'empty' || fact.publish === 'archived') cells.settled.push(fact);
    else cells.unresolved += 1;
  }
  return cells;
}

/** Parse the dispatcher's "<epoch> <n>" open-PR cache line; anything else is no reading. */
export function parseOpenPrsCache(text: string): PublishDripOpenPrs | null {
  const match = /^(\d+(?:\.\d+)?)\s+(\d+)\s*$/.exec(text.trim());
  if (match === null) return null;
  const epochMs = Number(match[1]) * 1000;
  const count = Number(match[2]);
  if (!Number.isFinite(epochMs) || !Number.isSafeInteger(count)) return null;
  return { count, epochMs };
}

/** Ledger-recorded text is unbounded; scrub secrets, flatten to one line and cap. */
function fieldText(value: string, max = FIELD_MAX): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

function sampleJobs(jobs: readonly string[]): string {
  const safe = jobs.filter(job => SAFE_JOB_ID.test(job)).map(job => fieldText(job)).slice(0, SAMPLE_JOBS);
  return safe.join(', ');
}

function ageText(ageMs: number): string {
  if (ageMs < 0) return 'future-dated';
  if (ageMs < 60_000) return 'under a minute old';
  const minutes = Math.floor(ageMs / 60_000);
  if (minutes < 120) return `${minutes} minutes old`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h old`;
  return `${Math.floor(hours / 24)}d old`;
}

/** The shared context line every prompt carries: marker census plus the dispatcher's own open-PR cache reading. */
function censusText(cells: PublishDripMarkerCells, totalMarkers: number, openPrs: PublishDripOpenPrs | null, nowMs: number): string {
  const parts = [
    `${totalMarkers} .phdrip marker(s) scanned: ${cells.waiting.length} waiting-to-publish, ${cells.settled.length} published-with-worktree, ${cells.residue} stale residue on reaped jobs, ${cells.unresolved} unclassifiable${cells.unscanned > 0 ? `, ${cells.unscanned} beyond the detail cap` : ''}.`,
  ];
  if (openPrs === null) {
    parts.push('The phantom-open-prs cache holds no readable count — the open-PR total is unknown, never zero.');
  } else {
    parts.push(`The dispatcher's phantom-open-prs cache last recorded ${openPrs.count} open PR(s) ${ageText(nowMs - openPrs.epochMs)} (fresh under ten minutes by the writer's rule).`);
  }
  return parts.join(' ');
}

const EVIDENCE = 'The evidence is the fleet runs directory (~/.ashlr-runs or absolute $ASHLR_RUNS_DIR): queue/run/<job>.phdrip markers written once by dispatchd\'s _ph_drip_hold reap branch while ashlrai/phantom\'s open-PR count sits at or over PH_DRIP_MAX=400 (LAND, FIXUP, CONSOLIDATE, CLOSE-* and PHX kinds exempt; a missing .line repo or an unreadable count fails closed into the same hold), each marker cross-checked here against the job\'s own <job>.publish last RESULT line, <job>.base worktree record and queue/run/<job>.line repo field; the runs-root dispatch-events.log\'s PHANTOM_DRIP hold lines carrying the open_prs count each hold saw; and the phantom-open-prs "<epoch> <n>" cache. `phm fleet drip` is the only other marker reader — a point-in-time gauge that counts markers as waiting without the publish/worktree cross-check, so it over-reads permanently once any job has ever been held. The pinned writer is contrib/mac/dispatchd.py; this repo owns the readers, the queue contract and the improvement loop.';

const NO_CHANGE = 'If the window has rolled forward, the holds were a one-off saturation burst the merge pipeline already absorbed, the waiting jobs were superseded or landed through another path, the cause is pinned ops machinery or owner-side state this repo does not own (the pinned dispatcher under contrib/mac, GitHub merge-queue and auto-merge policy, host capacity on this machine, Security GATES v3 files), or the cause is owner-only — report no-change and name the evidence.';

function openPrsSeen(cell: PublishDripEventCell): string {
  const parts: string[] = [];
  if (cell.maxOpenPrs !== null) parts.push(`recorded open_prs up to ${cell.maxOpenPrs}`);
  if (cell.lastOpenPrs !== null) parts.push(`last recorded ${cell.lastOpenPrs}`);
  if (cell.unreadableCount > 0) parts.push(`${cell.unreadableCount} hold(s) recorded open_prs=None — the count was unreadable and the hold failed closed`);
  if (parts.length === 0) return '';
  return ` ${parts.join('; ')}.`;
}

function daysText(days: ReadonlySet<string>): string {
  const sorted = [...days].sort();
  const shown = sorted.slice(0, MAX_PROMPT_DAYS).join(', ');
  return sorted.length > MAX_PROMPT_DAYS ? `${shown}, and ${sorted.length - MAX_PROMPT_DAYS} more` : shown;
}

function waitingPrompt(cells: PublishDripMarkerCells, totalMarkers: number, openPrs: PublishDripOpenPrs | null, nowMs: number, scanLowerBound: boolean): string {
  const jobs = cells.waiting.map(f => f.job).sort();
  const oldest = cells.waiting.reduce<number | null>((acc, f) => f.markerMs === null ? acc : (acc === null || f.markerMs < acc ? f.markerMs : acc), null);
  const oldestText = oldest === null ? 'unknown' : `${new Date(oldest).toISOString()} (${ageText(nowMs - oldest)})`;
  const quoted = jobs.filter(job => SAFE_JOB_ID.test(job)).slice(0, SAMPLE_JOBS);
  const unquoted = jobs.length - quoted.length;
  return [
    `Phantom's publish drip is holding ${cells.waiting.length} finished job(s) unpublished — work that completed but has not reached GitHub while ashlrai/phantom's open-PR count sat at or over the dispatcher's 400 threshold, the self-improvement work this backlog exists for.`,
    '',
    `Each counted job carries a queue/run/<job>.phdrip marker, no terminal RESULT PR/EMPTY/ARCHIVED in its <job>.publish receipt and a worktree that still exists — the reap step has not completed. Oldest first-held marker ${oldestText}; sample jobs: ${sampleJobs(jobs)}${unquoted > 0 ? `, and ${unquoted} more not quoted` : ''}.`,
    '',
    censusText(cells, totalMarkers, openPrs, nowMs) + (scanLowerBound ? ' Marker coverage is a lower bound: the scan or detail pass hit its cap.' : ''),
    '',
    EVIDENCE,
    '',
    `Find why finished phantom work keeps queueing behind the publish drip: the merge pipeline this repo owns — auto-merge arming (arm_gate), merge-queue health, supersede/close machinery, PR review stalls — and the production rate feeding it. The drip itself is designed pressure relief; the question is whether the >=400 open-PR condition is a transient burst or a structural merge bottleneck, and whether merge-side machinery here (automerge canary, merge bisect, outcome reconciliation) is missing signal it should have. Fix what lives here; if the cause is ops-pinned machinery, host state or owner-only — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function settledPrompt(cells: PublishDripMarkerCells, totalMarkers: number, openPrs: PublishDripOpenPrs | null, nowMs: number, scanLowerBound: boolean): string {
  const jobs = cells.settled.map(f => f.job).sort();
  const oldest = cells.settled.reduce<number | null>((acc, f) => f.markerMs === null ? acc : (acc === null || f.markerMs < acc ? f.markerMs : acc), null);
  const oldestText = oldest === null ? 'unknown' : `${new Date(oldest).toISOString()} (${ageText(nowMs - oldest)})`;
  const quoted = jobs.filter(job => SAFE_JOB_ID.test(job)).slice(0, SAMPLE_JOBS);
  const unquoted = jobs.length - quoted.length;
  return [
    `Phantom's publish drip is holding ${cells.settled.length} already-published job(s)' worktree retirements — PRs or terminal receipts exist but the worktrees survive because the drip keeps deferring the reap step, the self-improvement work this backlog exists for.`,
    '',
    `Each counted job carries a queue/run/<job>.phdrip marker, a terminal RESULT PR/EMPTY/ARCHIVED in its <job>.publish receipt and a worktree that still exists — reap-one.sh's publish half completed but its remove_wt half has not (refused, failed, or never reached while the drip held the reap step). Oldest first-held marker ${oldestText}; sample jobs: ${sampleJobs(jobs)}${unquoted > 0 ? `, and ${unquoted} more not quoted` : ''}.`,
    '',
    censusText(cells, totalMarkers, openPrs, nowMs) + (scanLowerBound ? ' Marker coverage is a lower bound: the scan or detail pass hit its cap.' : ''),
    '',
    EVIDENCE,
    '',
    `Find why published worktrees keep accumulating behind the drip: whether the retire path (reap-one.sh's remove_wt, wt-prune, archive-reap) should run independent of the publish hold for jobs whose publish side already terminated, whether held worktrees are measurable disk/branch pressure the disk feeds should see, and whether the marker residue itself should be cleaned on publish. The dispatcher is pinned; the readers, queue contract and improvement loop are this repo's. Fix what lives here; if the cause is ops-pinned machinery, host state or owner-only — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function eventsPrompt(cell: PublishDripEventCell, lowerBound: boolean): string {
  const sample = sampleJobs([...cell.jobs].sort());
  return [
    `Phantom's dispatch-events.log keeps recording PHANTOM_DRIP holds — ${cell.rows} hold record(s) across ${cell.days.size} UTC day(s) inside the window, the self-improvement work this backlog exists for.`,
    '',
    `Each line is one finished phantom job's first held reap evaluation while the open-PR count sat at or over 400; ${cell.jobs.size} distinct job(s) appear${sample !== '' ? ` (sample: ${sample})` : ''}, on UTC days ${daysText(cell.days)}.${cell.firstSeen !== null && cell.lastSeen !== null ? ` First ${cell.firstSeen}, last ${cell.lastSeen}.` : ''}${openPrsSeen(cell)}${lowerBound ? ' The bounded journal tail was truncated, so these counts cover only the retained window — a lower bound.' : ''}`,
    '',
    EVIDENCE,
    '',
    `Find why the publish drip keeps engaging: whether ashlrai/phantom's open-PR count is structurally pinned above the 400 threshold — merge throughput vs production rate, auto-merge arming health, merge-queue or review stalls — or whether PH_DRIP_MAX and the exempt kind list need retuning against the fleet's real merge cadence. The hold mechanism is pinned dispatcher code; the merge pipeline's readers and the improvement loop are this repo's. Fix what lives here; if the cause is ops-pinned machinery, host state or owner-only — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function itemId(kind: string, key: string): string {
  return `publish-drip-${sha(`publish-drip:${kind}:${key}`)}`;
}

function item(kind: string, key: string, title: string, prompt: string, repo: string): CloudBacklogItem {
  return {
    id: itemId(kind, key),
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt,
    area: 'publish-drip',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the publish drip's three recorded signals: finished
 * jobs still waiting to publish behind held reap steps, published jobs
 * whose worktree retirements the drip keeps deferring, and recurring
 * PHANTOM_DRIP hold events inside the window. Total: any read or fold
 * failure yields no items rather than throwing into discovery.
 */
export async function publishDripBacklogItems(opts: PublishDripItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    // Same precedence remap-backlog applies to this runs root: explicit
    // dir, then an absolute ASHLR_RUNS_DIR, then ~/.ashlr-runs — a
    // relative or empty env value is never the process cwd.
    const envRuns = process.env['ASHLR_RUNS_DIR'];
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns.startsWith('/') ? envRuns : join(home, '.ashlr-runs'));
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowMs = opts.windowMs ?? PUBLISH_DRIP_WINDOW_MS;

    // --- marker side: queue/run/*.phdrip, oldest first-hold first ---------
    const runDir = join(runsDir, 'queue', 'run');
    let names: string[] | null = null;
    try {
      names = await readdir(runDir);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      // A missing run dir is a clean empty marker set; any other read
      // failure means the held set cannot be counted, so marker cells
      // stay silent while the event fold may still speak.
      if (code === 'ENOENT' || code === 'ENOTDIR') names = [];
    }

    const markers: PublishDripMarker[] = [];
    let scanLowerBound = false;
    if (names !== null) {
      const candidates = names
        .filter(name => name.endsWith('.phdrip') && name.length > '.phdrip'.length)
        .map(name => ({ job: name.slice(0, -'.phdrip'.length), name }))
        .filter(entry => SAFE_JOB_ID.test(entry.job));
      // lstat every candidate up to the scan cap; a failed lstat keeps the
      // marker with an unknown first-hold time rather than dropping it.
      const scanned = candidates.slice(0, PUBLISH_DRIP_MAX_MARKERS);
      scanLowerBound = candidates.length > scanned.length;
      for (const { job, name } of scanned) {
        let markerMs: number | null = null;
        try {
          const info = await lstat(join(runDir, name));
          if (info.isFile()) markerMs = info.mtimeMs;
        } catch { /* marker vanished mid-scan or is unreadable: keep it, age unknown */ }
        markers.push({ job, markerMs });
      }
      markers.sort((a, b) => (a.markerMs ?? Number.POSITIVE_INFINITY) - (b.markerMs ?? Number.POSITIVE_INFINITY) || a.job.localeCompare(b.job));
    }

    // Detail reads cover the oldest markers first — the starvation
    // evidence lives at the head of the held set.
    const detailed = markers.slice(0, PUBLISH_DRIP_DETAIL_MAX);
    const facts: PublishDripJobFact[] = [];
    for (let i = 0; i < detailed.length; i += 16) {
      const chunk = detailed.slice(i, i + 16);
      facts.push(...await Promise.all(chunk.map(async (marker): Promise<PublishDripJobFact> => {
        const [publishRead, baseRead, lineRead] = await Promise.all([
          readSource(join(runsDir, `${marker.job}.publish`), PUBLISH_RECEIPT_BYTES, true),
          readSource(join(runsDir, `${marker.job}.base`), RECORD_HEAD_BYTES, false),
          readSource(join(runDir, `${marker.job}.line`), RECORD_HEAD_BYTES, false),
        ]);
        // The worktree path is .base's third whitespace field — the same
        // convention job-state.ts's readJobState applies.
        let worktree: PublishDripWorktree = 'unknown';
        if (baseRead.state === 'healthy') {
          const wt = baseRead.text.trim().split(/\s+/)[2];
          if (wt !== undefined && isAbsolute(wt)) {
            try {
              worktree = (await stat(wt)).isDirectory() ? 'present' : 'absent';
            } catch (error) {
              worktree = (error as NodeJS.ErrnoException | null)?.code === 'ENOENT' ? 'absent' : 'unknown';
            }
          }
        }
        let repo: PublishDripRepo = 'unknown';
        if (lineRead.state === 'healthy') {
          const field = lineRead.text.split('\n', 1)[0]?.split('\t')[1]?.trim() ?? '';
          if (field !== '') repo = field === FLEET_REPO_NAME ? 'phantom' : 'other';
        }
        return { job: marker.job, markerMs: marker.markerMs, publish: publishStateOf(publishRead), worktree, repo };
      })));
    }
    const cells = classifyDripMarkerJobs(facts);
    cells.unscanned = markers.length - detailed.length;
    scanLowerBound = scanLowerBound || cells.unscanned > 0;

    // --- event side: the runs-root journal's PHANTOM_DRIP lines -----------
    const journalPath = opts.journalPath ?? join(runsDir, 'dispatch-events.log');
    const tail = await readLedgerTail(journalPath, PUBLISH_DRIP_TAIL_BYTES);
    const eventCell = tail.state === 'read'
      ? foldPublishDripEvents(tail.text, { nowMs, windowMs })
      : null;

    // --- the dispatcher's own open-PR cache, context only ------------------
    const openPrsRead = await readSource(join(runsDir, 'phantom-open-prs'), OPEN_PRS_BYTES, false);
    const openPrs = openPrsRead.state === 'healthy' ? parseOpenPrsCache(openPrsRead.text) : null;

    const waitingEmits = cells.waiting.length >= PUBLISH_DRIP_WAITING_FLOOD
      || (cells.waiting.length >= PUBLISH_DRIP_WAITING_MIN_JOBS
        && cells.waiting.some(f => f.markerMs !== null && nowMs - f.markerMs >= PUBLISH_DRIP_WAITING_MIN_AGE_MS));
    const settledEmits = cells.settled.length >= PUBLISH_DRIP_SETTLED_MIN_JOBS;
    const eventsEmit = eventCell !== null && eventCell.rows >= PUBLISH_DRIP_EVENTS_MIN_ROWS && eventCell.days.size >= PUBLISH_DRIP_EVENTS_MIN_DAYS;
    if (!waitingEmits && !settledEmits && !eventsEmit) return [];

    const limit = Math.max(1, Math.min(opts.limit ?? PUBLISH_DRIP_BACKLOG_MAX_ITEMS, PUBLISH_DRIP_ITEM_HARD_MAX));
    const items: CloudBacklogItem[] = [];
    if (waitingEmits) {
      items.push(item('waiting', 'fleet',
        `Finished Phantom jobs keep waiting behind the publish drip (${cells.waiting.length} held)`,
        waitingPrompt(cells, markers.length, openPrs, nowMs, scanLowerBound),
        repo));
    }
    if (settledEmits) {
      items.push(item('settled', 'fleet',
        `Published Phantom jobs keep worktrees held by the publish drip (${cells.settled.length} pending)`,
        settledPrompt(cells, markers.length, openPrs, nowMs, scanLowerBound),
        repo));
    }
    if (eventsEmit && eventCell !== null) {
      items.push(item('events', 'fleet',
        `Phantom publish-drip holds keep recurring (${eventCell.rows} holds, ${eventCell.days.size} days)`,
        eventsPrompt(eventCell, tail.state === 'read' && tail.truncated),
        repo));
    }
    return items.slice(0, limit);
  } catch {
    return [];
  }
}
