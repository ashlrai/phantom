/**
 * Selfrun tick journal recurring fail verdicts → self-improvement backlog items.
 *
 * contrib/mac/selfrun.sh is the pinned tick the ai.ashlr.selfrun
 * LaunchAgent runs every 600 seconds on the fleet host — deliberately
 * no dispatchd hook. Each run takes selfrun/run.lock, then executes
 * seven steps in fixed order through its run() wrapper: restock,
 * landonly and hold every tick; metrics, closegen and close behind a
 * 3600-second interval stamp under selfrun/<step>.stamp; gitlink
 * every tick. Every step — ran, interval-skipped or failed — appends
 * exactly one line to <runs>/selfrun/selfrun.log:
 *
 *   YYYY-MM-DDTHH:MM:SS+zzzz <step> ok <sanitized output|'-'>
 *   YYYY-MM-DDTHH:MM:SS+zzzz <step> skip interval
 *   YYYY-MM-DDTHH:MM:SS+zzzz <step> fail sha_mismatch[,<output>]
 *   YYYY-MM-DDTHH:MM:SS+zzzz <step> fail rc=<N>[,<output>]
 *
 * 'ok' stamps the step's interval and carries its stdout sanitized to
 * [A-Za-z0-9=_.,:-] and capped at 120 characters; 'skip interval' is
 * the hourly gate holding between runs. 'fail sha_mismatch' is the
 * run() wrapper's exit-9 branch: the step's shaok gate found a pinned
 * input under ~/.ashlr-runs/bin missing, a symlink or digest-drifted
 * and refused to run any of its work. 'fail rc=N' is the step's own
 * nonzero exit, detail carrying the same sanitized output tail.
 * Ticks that bounce off run.lock, die before the log touch, or never
 * launch (host asleep, agent unloaded) write no line at all — silence
 * is never evidence here, only recorded fail verdicts count.
 *
 * Until now the journal had no reader: nothing folds selfrun.log, the
 * steps' own side logs (selfrun/restock.out, selfrun/close.out) are
 * append-only detail nobody tails, and the LaunchAgent's health is
 * invisible to every fleet surface — so a pinned input that drifted
 * and kept every restock/metrics/close/gitlink step refusing, or a
 * step that kept exiting nonzero tick after tick, looked like quiet
 * ticks between the surviving ok lines. selfrunBacklogItems carries
 * the recorded fail verdicts into discoverBacklog.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once through readLedgerTail's
 *    bounded no-follow tail; nothing is written and no lock, process
 *    or network is touched. A missing, non-file or unreadable journal
 *    yields no items — unknown stays unknown, never a guessed tally —
 *    while a truncated tail still folds the retained rows with the
 *    prompts stating the counts as lower bounds.
 *  - Rows count only under the writer's contract: a parseable
 *    'YYYY-MM-DDTHH:MM:SS±HHMM' stamp inside the window (the log's
 *    local wall time with its own offset, so the true instant), a
 *    step name inside the seven the current selfrun.sh rev runs, a
 *    verdict inside {ok, skip, fail}, and a fail detail in the
 *    writer's sha_mismatch / rc=N vocabulary or a foreign detail
 *    folded as 'other' — still a recorded fail, never guessed away.
 *    Malformed lines, foreign step names and off-contract rows are
 *    skipped, never guessed.
 *  - Recurring means recorded across days: a (step, fail-kind) cell
 *    emits only at SELFRUN_MIN_FAILS fail verdicts across
 *    SELFRUN_MIN_DAYS distinct UTC days inside the window — a
 *    one-off refused tick or a couple of bad exits never queues a
 *    session.
 *  - The journal describes this install's pinned host machinery, so
 *    items emit only when the backlog target's repository name is
 *    'phantom'. Dedup is downstream: the item id hashes the step and
 *    fail kind — never counts or timestamps — so a refresh re-derives
 *    the same id while the failure persists and a recovered window
 *    simply stops re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; the seven steps times three fail kinds bounds the cells. */
export const SELFRUN_BACKLOG_MAX_ITEMS = 12;
const SELFRUN_ITEM_HARD_MAX = 25;
/** Evidence window: the sibling fleet-evidence convention. */
export const SELFRUN_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Future-skew allowance on record timestamps, same convention the sibling folds tolerate. */
const SELFRUN_FUTURE_SKEW_MS = 60_000;
/** Fail verdicts a (step, kind) cell needs inside the window before the count means recurring. */
export const SELFRUN_MIN_FAILS = 3;
/** Distinct UTC days the fail evidence must span — recurring means recorded across days. */
export const SELFRUN_MIN_DAYS = 2;
/**
 * Bounded tail of the append-only journal. selfrun.sh logs at most one
 * line per step per 600-second tick (~7 lines/tick, ~60 KiB/day at the
 * observed cadence), so 4 MiB retains months of ticks — far past the
 * seven-day window; prompts still state any truncation as a lower
 * bound.
 */
const SELFRUN_TAIL_BYTES = 4 * 1024 * 1024;
/** Journal path under the runs dir: the selfrun step state directory's log. */
export const SELFRUN_LOG_RELATIVE = 'selfrun/selfrun.log';
/** The fleet's own repository label: selfrun evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Journal-recorded strings are unbounded text; flatten, scrub and cap before use. */
const FIELD_MAX = 160;
/** Distinct sample details quoted inside one prompt before the rest is summarized. */
const PROMPT_SAMPLES_MAX = 4;
/** Distinct rc codes quoted inside one prompt before the rest is summarized. */
const RC_CODES_MAX = 8;

/**
 * The step vocabulary the current selfrun.sh rev runs, in its fixed
 * order — the run() calls at the foot of contrib/mac/selfrun.sh. A
 * step name outside this set is not this contract's evidence.
 */
export const SELFRUN_STEPS = ['restock', 'landonly', 'hold', 'metrics', 'closegen', 'close', 'gitlink'] as const;
export type SelfrunStep = (typeof SELFRUN_STEPS)[number];
const STEP_SET = new Set<string>(SELFRUN_STEPS);

/** The fail-detail classes the writer's run() wrapper produces. */
export type SelfrunFailKind = 'pin' | 'rc' | 'other';

export interface SelfrunItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding selfrun/selfrun.log; $ASHLR_RUNS_DIR wins when set, else ~/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Journal override (default: <runsDir>/selfrun/selfrun.log). */
  journalPath?: string;
  /** Most items one call emits (default SELFRUN_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Evidence window in ms (default SELFRUN_WINDOW_MS). */
  windowMs?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/** One validated journal line inside or outside the evidence window. */
export interface SelfrunLine {
  atMs: number;
  utcDay: string;
  step: SelfrunStep;
  verdict: 'ok' | 'skip' | 'fail';
  /** The writer's sanitized detail text ('' when the line carried none). */
  detail: string;
}

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

const dayOfMs = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const utcDayOf = (atMs: number): string => dayOfMs(atMs);

// ---------------------------------------------------------------------------
// Parse — one pass over the journal tail
// ---------------------------------------------------------------------------

/**
 * The writer's stamp shape: `date +%Y-%m-%dT%H:%M:%S%z` — local wall time
 * with a ±HHMM (or ±HH:MM) offset, never a zone name. The offset makes
 * each stamp a true instant, unlike the sibling dispatch-events.log
 * lines that read local-as-UTC.
 */
const STAMP_BODY = '\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}[+-]\\d{2}:?\\d{2}';
const LINE = new RegExp(`^(${STAMP_BODY}) ([A-Za-z][A-Za-z0-9_-]{0,31}) (ok|skip|fail)(?: (.*))?$`);
const STAMP_PARTS = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})([+-])(\d{2}):?(\d{2})$/;
/** A line that opens like a record but fails the full contract is counted malformed. */
const TIMESTAMPED = /^\d{4}-\d{2}-\d{2}T/;
const SHA_MISMATCH = /^sha_mismatch(?:,|$)/;
const RC_CODE = /^rc=(\d+)(?:,|$)/;
/**
 * The writer sanitizes every logged detail through `tr -cd
 * 'A-Za-z0-9=_.,:-'` capped at 120 characters — a detail outside that
 * charset cannot be the writer's contract.
 */
const DETAIL_CHARS = /^[A-Za-z0-9=_.,:-]{0,200}$/;

/**
 * Pure: the stamp's wall time plus its own offset is a real instant.
 * Date.parse alone rolls impossible days forward (2026-02-30 parses as
 * March 2) and tolerates impossible clock times, so the calendar date
 * and clock fields are verified before the instant is trusted; NaN
 * stays NaN.
 */
function stampMs(stamp: string): number {
  const m = STAMP_PARTS.exec(stamp);
  if (m === null) return NaN;
  const date = m[1]!;
  const hh = m[2]!;
  const mm = m[3]!;
  const ss = m[4]!;
  const sign = m[5]!;
  const oh = m[6]!;
  const om = m[7]!;
  const offHours = Number(oh);
  const offMinutes = Number(om);
  if (offHours > 14 || offMinutes > 59) return NaN;
  const [y, mo, d] = date.split('-').map(Number);
  const h = Number(hh);
  const mi = Number(mm);
  const s = Number(ss);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return NaN;
  if (d > new Date(Date.UTC(y, mo, 0)).getUTCDate()) return NaN;
  // Canonical ±HH:MM form — Date.parse resolves the offset itself.
  return Date.parse(`${date}T${hh}:${mm}:${ss}${sign}${oh}:${om}`);
}

/**
 * Pure: parse journal text into validated lines plus the count of
 * timestamped rows that failed the writer's contract — bad stamps,
 * foreign step names, unknown verdicts. Non-timestamped text (a
 * partial append, stray output) is ignored, never evidence.
 */
export function parseSelfrunJournal(text: string): { lines: SelfrunLine[]; invalidRows: number } {
  const lines: SelfrunLine[] = [];
  let invalidRows = 0;
  for (const raw of text.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line.trim() === '') continue;
    const m = LINE.exec(line);
    if (m === null) {
      if (TIMESTAMPED.test(line)) invalidRows += 1;
      continue;
    }
    const atMs = stampMs(m[1]!);
    if (!Number.isFinite(atMs)) { invalidRows += 1; continue; }
    const step = m[2]!;
    if (!STEP_SET.has(step)) { invalidRows += 1; continue; }
    const verdict = m[3]!;
    const detail = m[4] ?? '';
    if (!DETAIL_CHARS.test(detail)) { invalidRows += 1; continue; }
    lines.push({ atMs, utcDay: utcDayOf(atMs), step: step as SelfrunStep, verdict: verdict as SelfrunLine['verdict'], detail });
  }
  return { lines, invalidRows };
}

// ---------------------------------------------------------------------------
// Fold — one pass over the parsed lines
// ---------------------------------------------------------------------------

/** Per-(step, fail-kind) selfrun fail evidence accumulated inside the window. */
export interface SelfrunCell {
  step: SelfrunStep;
  kind: SelfrunFailKind;
  /** Fail verdicts recorded for the cell inside the window. */
  fails: number;
  /** Distinct UTC days the fails landed on. */
  days: Set<string>;
  /** Distinct rc=<N> codes recorded (kind 'rc' cells; capped at RC_CODES_MAX). */
  rcCodes: Set<string>;
  /** True when more distinct rc codes existed than were kept. */
  rcOverflow: boolean;
  /** Distinct scrubbed detail samples, capped at PROMPT_SAMPLES_MAX. */
  samples: string[];
  /** True when more distinct samples existed than were kept. */
  sampleOverflow: boolean;
  firstMs: number | null;
  lastMs: number | null;
}

/** Per-step ok-verdict context for the prompts — a step with fails but fresh oks reads differently from a dead one. */
export interface SelfrunStepStat {
  oks: number;
  lastOkMs: number | null;
}

export interface SelfrunFold {
  /** Recurring (step, kind) cells only, sorted fails-desc then step then kind. */
  cells: SelfrunCell[];
  /** Every in-window (step, kind) cell, recurring or not — exposed for tests and diagnostics. */
  allCells: Map<string, SelfrunCell>;
  /** Per-step ok tallies inside the window. */
  stepStats: Map<SelfrunStep, SelfrunStepStat>;
  /** Parsed lines inside the window (ok + skip + fail). */
  records: number;
  /** Parsed lines outside the window. */
  outsideWindow: number;
}

const cellKey = (step: string, kind: SelfrunFailKind): string => `${step}:${kind}`;

const newCell = (step: SelfrunStep, kind: SelfrunFailKind): SelfrunCell =>
  ({ step, kind, fails: 0, days: new Set(), rcCodes: new Set(), rcOverflow: false, samples: [], sampleOverflow: false, firstMs: null, lastMs: null });

/** Journal-recorded strings are untrusted text; flatten, scrub and cap before use. */
function fieldText(value: string, max = FIELD_MAX): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

/** The writer's fail-detail classes: pin refusal, the step's own exit code, or a foreign detail still recorded as a fail. */
function failKindOf(detail: string): { kind: SelfrunFailKind; rc: string | null } {
  if (SHA_MISMATCH.test(detail)) return { kind: 'pin', rc: null };
  const rc = RC_CODE.exec(detail);
  if (rc !== null) return { kind: 'rc', rc: rc[1]! };
  return { kind: 'other', rc: null };
}

function addSample(cell: SelfrunCell, detail: string): void {
  const cleaned = fieldText(detail === '' ? '-' : detail);
  if (cleaned === '') return;
  if (cell.samples.includes(cleaned)) return;
  if (cell.samples.length >= PROMPT_SAMPLES_MAX) { cell.sampleOverflow = true; return; }
  cell.samples.push(cleaned);
}

const KIND_RANK: Record<SelfrunFailKind, number> = { pin: 0, rc: 1, other: 2 };

/**
 * Pure: fold validated journal lines into per-(step, fail-kind) cells
 * plus per-step ok context. Only in-window lines count; ok verdicts
 * feed stepStats, skip verdicts are the writer's deliberate interval
 * gate and never evidence, fail verdicts feed cells. Cells below the
 * recurring bars stay in allCells but out of cells.
 */
export function foldSelfrunEvidence(
  lines: readonly SelfrunLine[],
  opts: { nowMs: number; windowMs?: number },
): SelfrunFold {
  const windowMs = opts.windowMs ?? SELFRUN_WINDOW_MS;
  const windowStart = opts.nowMs - windowMs;
  const until = opts.nowMs + SELFRUN_FUTURE_SKEW_MS;
  const allCells = new Map<string, SelfrunCell>();
  const stepStats = new Map<SelfrunStep, SelfrunStepStat>();
  let records = 0;
  let outsideWindow = 0;
  for (const line of lines) {
    if (line.atMs < windowStart || line.atMs > until) {
      outsideWindow += 1;
      continue;
    }
    records += 1;
    if (line.verdict === 'ok') {
      let stat = stepStats.get(line.step);
      if (stat === undefined) {
        stat = { oks: 0, lastOkMs: null };
        stepStats.set(line.step, stat);
      }
      stat.oks += 1;
      stat.lastOkMs = stat.lastOkMs === null ? line.atMs : Math.max(stat.lastOkMs, line.atMs);
      continue;
    }
    if (line.verdict !== 'fail') continue;
    const { kind, rc } = failKindOf(line.detail);
    const key = cellKey(line.step, kind);
    let cell = allCells.get(key);
    if (cell === undefined) {
      cell = newCell(line.step, kind);
      allCells.set(key, cell);
    }
    cell.fails += 1;
    cell.days.add(line.utcDay);
    if (rc !== null) {
      if (cell.rcCodes.size < RC_CODES_MAX || cell.rcCodes.has(rc)) cell.rcCodes.add(rc);
      else cell.rcOverflow = true;
    }
    addSample(cell, line.detail);
    cell.firstMs = cell.firstMs === null ? line.atMs : Math.min(cell.firstMs, line.atMs);
    cell.lastMs = cell.lastMs === null ? line.atMs : Math.max(cell.lastMs, line.atMs);
  }
  const cells = [...allCells.values()]
    .filter((cell) => cell.fails >= SELFRUN_MIN_FAILS && cell.days.size >= SELFRUN_MIN_DAYS)
    .sort((a, b) => b.fails - a.fails || a.step.localeCompare(b.step) || KIND_RANK[a.kind] - KIND_RANK[b.kind]);
  return { cells, allCells, stepStats, records, outsideWindow };
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

/** What each step does and which pinned inputs its shaok gate checks — pinned to contrib/mac/selfrun.sh's run() calls. */
interface StepInfo {
  /** The PIN_* constants (or inline digest) the step's shaok gate names; 'none' for the gate-free steps. */
  pins: string;
  /** One-line description of the work a fail verdict costs. */
  does: string;
  /** Where the step's own detail output lands or what consumes its inputs, for the rc prompt. */
  investigate: string;
}

const STEP_INFO: Record<SelfrunStep, StepInfo> = {
  restock: {
    pins: 'restock.sh (PIN_RESTOCK_SH) and restock.py (PIN_RESTOCK_PY)',
    does: 'the queue top-up — restock.sh claims ready work and keeps the lanes fed',
    investigate: 'restock.sh appends its own output to selfrun/restock.out under the runs dir; a nonzero exit means the top-up pass itself failed. Check queue/ready.tsv depth and metrics/jobs.jsonl launch rows around the failure times — a restock that keeps failing starves every lane.',
  },
  landonly: {
    pins: 'none — this step has no shaok gate in the current selfrun.sh rev',
    does: 'the publish-land-only list maintenance — derives allowed RQ-DESK-* ids into PUBLISH_LANDONLY',
    investigate: 'the step is pure shell over PUBLISH_LANDONLY, queue/landonly.add and queue/landonly.allow; a nonzero exit means one of those reads failed. Check the sentinel files exist as mode-0600 regular files under the runs dir.',
  },
  hold: {
    pins: 'none — this step has no shaok gate in the current selfrun.sh rev',
    does: 'the PUBLISH_HOLD probe — reports the Actions-backlog publish hold sentinel and its queued count',
    investigate: 'the step only reads PUBLISH_HOLD and PUBLISH_HOLD.queued; a nonzero exit means the stat or read failed. Check both files under the runs dir.',
  },
  metrics: {
    pins: 'scrub.pl (PIN_SCRUB)',
    does: 'the hourly msync bundle — stages metrics/jobs.jsonl, queue/status.json, queue/claimed.tsv and export/fleet-snapshot.json into a 0700 dir, scrub-checks each and writes queue/msync.tgz',
    investigate: 'files=0 means none of the four inputs existed to stage; scrub_hit:<name> means the pinned secret gate withheld the tarball — a gate firing correctly, never a bug to bypass; other rc=1 means the tar or mv failed. Check the staged inputs exist under the runs dir.',
  },
  closegen: {
    pins: 'closegen.sh (PIN_CLOSEGEN)',
    does: 'the hourly closegen pass — a pinned host-side script with no repo mirror',
    investigate: 'closegen.sh is pinned host machinery; its sanitized stdout is the recorded detail. Check queue/run/close-dup.candidates and the runs dir for the inputs it consumes.',
  },
  close: {
    pins: 'close-dup-run.sh (PIN_CLOSE_RUN) and close-precheck.sh (PIN_CLOSE_PRE)',
    does: 'the hourly duplicate-close pass — runs close-dup-run.sh over queue/run/close-dup.candidates, dry-run unless CLOSE_DUP_APPLY exists',
    investigate: 'the step echoes mode/eligible/ineligible/closed counts and appends the runner\'s full output to selfrun/close.out under the runs dir. A nonzero exit means the runner or precheck failed — check the candidates file and close.out for the appended detail.',
  },
  gitlink: {
    pins: 'git-safe-env.sh (PIN_GITSAFE) and reaper-plan.py (inline sha256)',
    does: 'the reaper-plan audit — runs reaper-plan.py audit over the host home, the selfrun state dir and the pinned git-safe-env.sh every tick',
    investigate: 'contrib/mac/reaper-plan.py is the reviewable mirror of the pinned classifier (fleet manifest class pinned); a nonzero audit exit means the plan itself failed — check the directories it audits under the runs dir and home.',
  },
};

/** The evidence pointers every prompt shares; the journal, its writer and its pin contract are named so the session can reproduce the fold. */
const EVIDENCE = 'The evidence is selfrun/selfrun.log under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR) — appended by contrib/mac/selfrun.sh, the pinned tick the ai.ashlr.selfrun LaunchAgent runs every 600 seconds (restock, landonly, hold and gitlink every tick; metrics, closegen and close hourly behind selfrun/<step>.stamp interval gates). Each step logs one line: ok with sanitized output, skip interval when the gate held, or fail — sha_mismatch when the step\'s shaok pin check refused (exit 9: the live file under ~/.ashlr-runs/bin is missing, a symlink or no longer matches the PIN_* digest), rc=N when the step ran and exited nonzero. Ticks that bounce off selfrun/run.lock, die before the log touch, or never launch write no line, and a sleeping host or unloaded agent goes quiet the same way — silence is never evidence; only recorded fail verdicts count. The script, its pins and the LaunchAgent are GATES v3 ops machinery agents never edit live.';

const NO_CHANGE = 'If the window has rolled forward, the failures were a one-off burst the later ok verdicts recovered from, the drifted pin was already re-pinned through the Security workflow, this checkout is not the fleet repository the journal describes, or the cause is pinned/host-side machinery — report no-change and name the evidence.';

function spanText(firstMs: number | null, lastMs: number | null): string {
  if (firstMs === null || lastMs === null) return '';
  const first = new Date(firstMs).toISOString();
  const last = new Date(lastMs).toISOString();
  return first === last ? ` Recorded ${first}.` : ` Recorded ${first} through ${last}.`;
}

function coverageNote(truncated: boolean, invalidRows: number, outsideWindow: number): string {
  const notes: string[] = [];
  if (truncated) notes.push('the bounded tail dropped older rows, so every count is a lower bound');
  if (invalidRows > 0) notes.push(`${invalidRows} malformed or off-contract lines dropped`);
  if (outsideWindow > 0) notes.push(`${outsideWindow} lines outside the window not counted`);
  return notes.length === 0 ? '' : ` ${notes.join('; ')}.`;
}

function samplesText(cell: SelfrunCell): string {
  if (cell.samples.length === 0) return 'no detail text was recorded';
  const joined = cell.samples.map((s) => `'${s}'`).join(', ');
  return cell.sampleOverflow ? `${joined}, and more` : joined;
}

function rcText(cell: SelfrunCell): string {
  if (cell.rcCodes.size === 0) return '';
  const codes = [...cell.rcCodes].sort();
  const joined = codes.slice(0, 6).join(', ');
  const more = cell.rcOverflow || codes.length > 6 ? ` and more` : '';
  return ` Exit codes recorded: ${joined}${more}.`;
}

function okText(stepStat: SelfrunStepStat | undefined, step: SelfrunStep): string {
  if (stepStat === undefined || stepStat.oks === 0) {
    return ` No ok verdict for '${step}' is recorded inside the window — the step has not completed cleanly in the retained evidence.`;
  }
  const last = stepStat.lastOkMs === null ? '' : `, last at ${new Date(stepStat.lastOkMs).toISOString()}`;
  return ` The same window also recorded ${stepStat.oks} ok verdict(s) for '${step}'${last}.`;
}

function cellCounts(cell: SelfrunCell): string {
  return `${cell.fails} fail verdict(s) across ${cell.days.size} UTC days`;
}

function pinPrompt(cell: SelfrunCell, stepStat: SelfrunStepStat | undefined, truncated: boolean, invalidRows: number, outsideWindow: number): string {
  const info = STEP_INFO[cell.step];
  return [
    `Phantom's selfrun tick keeps refusing step '${cell.step}' at its sha-pin gate — ${cellCounts(cell)} inside the window carry the writer's sha_mismatch detail, the pinned-machinery drift this backlog exists to surface.`,
    '',
    `selfrun.sh gates this step on shaok before running it: ${info.pins}. A sha_mismatch verdict means the live file under ~/.ashlr-runs/bin is missing, a symlink, or its sha256 no longer equals the pinned digest — the step exits 9 and none of its work happens. The work it gates is ${info.does}.${spanText(cell.firstMs, cell.lastMs)} Recorded details: ${samplesText(cell)}.${rcText(cell)}${coverageNote(truncated, invalidRows, outsideWindow)}${okText(stepStat, cell.step)}`,
    '',
    EVIDENCE,
    '',
    `Find which pinned input drifted: sha256 each file the step's gate names under ~/.ashlr-runs/bin and compare against the PIN_* constant in contrib/mac/selfrun.sh (the reviewable mirror of the pinned live script). If the live digest matches a newer reviewed contrib/mac or fleet-managed source, the fix is a Security re-pin — docs/SECURITY-REPIN-QUEUE.md tracks the queue and fleet/manifest.json records each file's class. If the live file drifted away from every reviewed source, the step is correctly refusing unreviewed code: treat it as an ops incident, not a repo change. ${NO_CHANGE}`,
  ].join('\n');
}

function rcPrompt(cell: SelfrunCell, stepStat: SelfrunStepStat | undefined, truncated: boolean, invalidRows: number, outsideWindow: number): string {
  const info = STEP_INFO[cell.step];
  return [
    `Phantom's selfrun tick keeps failing step '${cell.step}' — ${cellCounts(cell)} inside the window carry the writer's rc=N detail: the step ran and exited nonzero.`,
    '',
    `The step ${info.does}. selfrun.sh prefixes the fail detail with the exit code and appends the step's own stdout, sanitized to [A-Za-z0-9=_.,:-] and capped at 120 characters — the recorded details are the step's own report, truncated.${spanText(cell.firstMs, cell.lastMs)} Recorded details: ${samplesText(cell)}.${rcText(cell)}${coverageNote(truncated, invalidRows, outsideWindow)}${okText(stepStat, cell.step)}`,
    '',
    EVIDENCE,
    '',
    `Find why the step keeps exiting nonzero: ${info.investigate} Reproduce against a scratch runs dir rather than the live ~/.ashlr-runs where the step's inputs live (queue/, metrics/, the PUBLISH_* sentinels). If the recurring cause is pinned host machinery, host resources or an unloaded agent rather than repo code — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function otherPrompt(cell: SelfrunCell, stepStat: SelfrunStepStat | undefined, truncated: boolean, invalidRows: number, outsideWindow: number): string {
  const info = STEP_INFO[cell.step];
  return [
    `Phantom's selfrun tick keeps failing step '${cell.step}' — ${cellCounts(cell)} inside the window carry fail verdicts whose detail matches neither the sha_mismatch nor the rc=N shape the current selfrun.sh rev writes.`,
    '',
    `The step ${info.does}. A foreign fail detail means either a newer selfrun.sh rev changed the run() wrapper's vocabulary or the line was written by something else appending to the same file — the verdict is still a recorded fail, but its cause is unnamed.${spanText(cell.firstMs, cell.lastMs)} Recorded details: ${samplesText(cell)}.${coverageNote(truncated, invalidRows, outsideWindow)}${okText(stepStat, cell.step)}`,
    '',
    EVIDENCE,
    '',
    `Find what wrote the foreign detail: compare the live selfrun.sh under ~/.ashlr-runs/bin against contrib/mac/selfrun.sh — a re-pinned newer rev explains new vocabulary; anything else appending to selfrun.log is itself worth reporting. ${NO_CHANGE}`,
  ].join('\n');
}

function cellPrompt(cell: SelfrunCell, stepStat: SelfrunStepStat | undefined, truncated: boolean, invalidRows: number, outsideWindow: number): string {
  switch (cell.kind) {
    case 'pin': return pinPrompt(cell, stepStat, truncated, invalidRows, outsideWindow);
    case 'rc': return rcPrompt(cell, stepStat, truncated, invalidRows, outsideWindow);
    case 'other': return otherPrompt(cell, stepStat, truncated, invalidRows, outsideWindow);
  }
}

function cellTitle(cell: SelfrunCell): string {
  switch (cell.kind) {
    case 'pin': return `selfrun '${cell.step}' keeps refusing its sha-pin gate`;
    case 'rc': return `selfrun '${cell.step}' keeps exiting nonzero`;
    case 'other': return `selfrun '${cell.step}' keeps failing`;
  }
}

function selfrunItem(cell: SelfrunCell, repo: string, stepStat: SelfrunStepStat | undefined, truncated: boolean, invalidRows: number, outsideWindow: number): CloudBacklogItem {
  return {
    id: `fleet-selfrun-${sha(`selfrun:${cell.step}:${cell.kind}`)}`,
    title: cellTitle(cell).slice(0, MAX_TITLE_CHARS),
    prompt: cellPrompt(cell, stepStat, truncated, invalidRows, outsideWindow),
    area: 'selfrun-tick',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the selfrun tick journal's recurring fail verdicts.
 * Total: any read or fold failure yields no items rather than throwing
 * into discovery.
 */
export async function selfrunBacklogItems(opts: SelfrunItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    // Same precedence the sibling fleet-evidence feeds apply: explicit dir,
    // then a non-empty ASHLR_RUNS_DIR, then ~/.ashlr-runs.
    const envRuns = process.env['ASHLR_RUNS_DIR']?.trim();
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns !== '' ? envRuns : join(home, '.ashlr-runs'));
    const journalPath = opts.journalPath ?? join(runsDir, SELFRUN_LOG_RELATIVE);
    const nowMs = (opts.now ?? new Date()).getTime();
    const ledger = await readLedgerTail(journalPath, SELFRUN_TAIL_BYTES);
    if (ledger.state !== 'read') return [];
    const { lines, invalidRows } = parseSelfrunJournal(ledger.text);
    const folded = foldSelfrunEvidence(lines, { nowMs, windowMs: opts.windowMs });
    const items: CloudBacklogItem[] = [];
    for (const cell of folded.cells) {
      items.push(selfrunItem(cell, repo, folded.stepStats.get(cell.step), ledger.truncated, invalidRows, folded.outsideWindow));
    }
    const limit = Math.max(1, Math.min(opts.limit ?? SELFRUN_BACKLOG_MAX_ITEMS, SELFRUN_ITEM_HARD_MAX));
    return items.slice(0, limit);
  } catch {
    return [];
  }
}
