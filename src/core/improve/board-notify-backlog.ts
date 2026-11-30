/**
 * Work-board notifier outcome journal recurring adverse evidence →
 * self-improvement backlog items.
 *
 * `ashlr fleet board-notify` (src/cli/fleet-board-notify.ts over
 * src/core/fleet/work-board-notify.ts) is the board → source-thread
 * notifier the fleet self-tick's board-notify step runs every tick: it
 * diffs the work board against its snapshot, plans ASSIGNED / BLOCKED /
 * VERIFIED notices that carry their required evidence, and replies in
 * each item's source thread through the channel sender. Once-only is
 * durable — sent.jsonl records a row only after a 'sent'/'duplicate'
 * receipt, so a failed send writes no ledger row, stays pending and
 * retries next pass while the step still exits 0.
 *
 * Until now that made the failure evidence ephemeral twice over: the
 * per-notice deliveries report lives only in the step's last-run JSON
 * (queue/self-tick-last.json, overwritten every tick, and the durable
 * self-tick.jsonl history records step verdicts, not report payloads),
 * and plan drops — a postable transition missing its required evidence,
 * or one the sent ledger already covers — were one stderr line per
 * pass. A channel whose sender keeps refusing, a sender that keeps
 * timing out, a ledger sink that keeps failing, or items that reach
 * ASSIGNED/BLOCKED/VERIFIED without the evidence the thread message
 * must cite produced no durable trace anything could fold. The pass
 * now appends one attempts.jsonl row per plan drop and per non-delivered
 * send result (appendBoardNotifyAttempts / boardNotifyAttemptRows in
 * work-board-notify.ts) under the same private state dir as
 * sent.jsonl and snapshot.json.
 *
 * boardNotifyBacklogItems carries that journal into discoverBacklog, so
 * `phm improve discover` and the scheduler's autoDiscover queue the
 * recurring failures exactly like the sibling self-tick, model-radar
 * and vision-playbook feeds beside it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once through readLedgerTail's
 *    bounded no-follow tail; nothing is written and no lock, process
 *    or network is touched. A missing, non-file or unreadable journal
 *    yields no items — unknown stays unknown, never a guessed tally —
 *    while a truncated tail still folds the retained rows with the
 *    prompts stating the counts as lower bounds.
 *  - Rows count only under the writer's contract: v:1, a parseable
 *    `at`, a non-empty itemId/channel inside the writer's byte caps, a
 *    state inside BOARD_NOTIFY_STATES, stage inside {plan, send},
 *    outcome 'drop' for plan rows and one of the three non-delivered
 *    send statuses for send rows — 'sent'/'duplicate' are durable
 *    receipts sent.jsonl already owns and can never appear here.
 *    Malformed lines and off-contract rows are skipped, never guessed.
 *  - Deliberate states never emit: 'already notified' plan drops are
 *    the sent ledger's dedupe working as designed, and a clean pass
 *    writes no rows at all — the journal holds adverse outcomes only.
 *  - Recurring means recorded across days at a rate that cannot be a
 *    transient burst: a cell emits only when its in-window rows reach
 *    BOARD_NOTIFY_MIN_UNITS across BOARD_NOTIFY_MIN_DAYS distinct UTC
 *    days — one bad pass or a one-day burst stays quiet. The window is
 *    anchored on the clock with the sibling feeds' future-skew
 *    allowance, and the journal is unbounded-append so an old failure
 *    that recovered simply ages out of the window.
 *  - The evidence carries no repository dimension — it describes this
 *    install's notifier and board. Items therefore emit only when the
 *    backlog target's repository name is 'phantom', the same
 *    last-segment rule the sibling fleet-evidence sources apply.
 *  - Dedup is downstream. Item ids key on the cell — channel + send
 *    outcome, or the plan-drop signal — never the counts or
 *    timestamps, so a refresh re-derives the same ids and
 *    appendUserBacklogItems adds only what is new; a channel that
 *    recovers or a drop reason that stops re-qualifying simply stops
 *    re-adding.
 *  - Every journal string is untrusted text: item ids, channels,
 *    threads and reasons are scrubbed, flattened and capped before
 *    they reach a prompt.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import {
  BOARD_NOTIFY_STATES,
  boardNotifyAttemptsPath,
  boardNotifyDir,
} from '../fleet/work-board-notify.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; the cap bounds the open-ended channel cells. */
export const BOARD_NOTIFY_BACKLOG_MAX_ITEMS = 12;
const BOARD_NOTIFY_ITEM_HARD_MAX = 25;
/** Evidence window: seven days, the same convention the sibling feeds anchor on. */
export const BOARD_NOTIFY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Future-skew allowance on row timestamps, same convention the sibling folds tolerate. */
const BOARD_NOTIFY_FUTURE_SKEW_MS = 60_000;
/** In-window rows a cell needs before its outcome counts as recurring. */
export const BOARD_NOTIFY_MIN_UNITS = 3;
/** Distinct UTC days the rows must span — recurring means recorded across days. */
export const BOARD_NOTIFY_MIN_DAYS = 2;
/**
 * Bounded tail for the journal; rows are a few hundred bytes each and a
 * stuck item re-drops once per self-tick pass, so 512 KiB retains far
 * more than the 7-day window can use.
 */
const BOARD_NOTIFY_TAIL_BYTES = 512 * 1024;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Journal-recorded strings are unbounded text; flatten, scrub and cap before use. */
const FIELD_MAX = 160;
/** Distinct sample texts quoted inside one prompt before the rest is summarized. */
const PROMPT_SAMPLES_MAX = 4;
/** The fleet's own repository label: notifier evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';

/** The send outcomes the journal can carry — the non-delivered statuses
 * sendNotifications reports. 'sent'/'duplicate' are durable receipts and
 * 'no-sender' is included: a channel with no wired sender can never
 * deliver, which is exactly the recurrence this feed exists to surface. */
const SEND_OUTCOMES = new Set(['refused', 'unavailable', 'no-sender']);
const PLAN_OUTCOME = 'drop';
const STAGES = new Set(['plan', 'send']);
const POSTABLE_STATES = new Set<string>(BOARD_NOTIFY_STATES);

/** The planner's fixed drop vocabulary (missingNoticeEvidence plus the
 * dedupe drop) mapped to stable cell signals; any other recorded reason
 * folds into 'other' with the raw text quoted as samples. */
const PLAN_DROP_SIGNALS: Readonly<Record<string, string>> = {
  'ASSIGNED dropped: no named owner': 'assigned-no-owner',
  'ASSIGNED dropped: no durable claim receipt': 'assigned-no-claim',
  'BLOCKED dropped: no dependency named': 'blocked-no-dependency',
  'VERIFIED dropped: no PR, head or test artifact': 'verified-no-artifact',
};

export interface BoardNotifyItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding work-board-notify/attempts.jsonl; $ASHLR_RUNS_DIR wins when set. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Direct board-notify state-dir override (default: boardNotifyDir(runsDir) — the writer's own resolution). */
  stateDir?: string;
  /** Most items one call emits (default BOARD_NOTIFY_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Evidence window in ms (default BOARD_NOTIFY_WINDOW_MS). */
  windowMs?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/** One validated attempt row inside the evidence window. */
export interface BoardNotifyAttempt {
  atMs: number;
  utcDay: string;
  stage: 'plan' | 'send';
  outcome: string;
  itemId: string;
  state: string;
  channel: string;
  thread: string | null;
  reason: string;
}

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const utcDayOf = (atMs: number): string => new Date(atMs).toISOString().slice(0, 10);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const boundedNonEmpty = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.trim() !== '' && value.length <= max;

const boundedString = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length <= max;

/**
 * Pure: validate one parsed journal line against the writer's attempt
 * contract — the v:1 stamp, a parseable `at`, bounded identity fields, a
 * postable state, the stage/outcome pairing the writer can produce, and
 * a reason inside the writer's cap. Anything else is not an attempt row.
 */
export function parseBoardNotifyAttempt(value: unknown): BoardNotifyAttempt | null {
  if (!isRecord(value)) return null;
  if (value['v'] !== 1) return null;
  const at = value['at'];
  const atMs = typeof at === 'string' && at.length <= 64 ? Date.parse(at) : NaN;
  if (!Number.isFinite(atMs)) return null;
  const itemId = value['itemId'];
  const state = value['state'];
  const channel = value['channel'];
  const thread = value['thread'];
  const stage = value['stage'];
  const outcome = value['outcome'];
  const reason = value['reason'];
  if (!boundedNonEmpty(itemId, 128)) return null;
  if (typeof state !== 'string' || !POSTABLE_STATES.has(state)) return null;
  if (!boundedNonEmpty(channel, 64)) return null;
  if (!(thread === null || boundedString(thread, 256))) return null;
  if (typeof stage !== 'string' || !STAGES.has(stage)) return null;
  if (typeof outcome !== 'string' || outcome.length > 32) return null;
  if (stage === 'plan' ? outcome !== PLAN_OUTCOME : !SEND_OUTCOMES.has(outcome)) return null;
  if (!boundedString(reason, 256)) return null;
  return {
    atMs, utcDay: utcDayOf(atMs),
    stage: stage as 'plan' | 'send', outcome,
    itemId, state, channel, thread, reason,
  };
}

/**
 * Pure: parse journal text into validated rows plus the count of lines
 * that were not on-contract rows — malformed JSON, foreign shapes and
 * off-contract records are counted, never guessed.
 */
export function parseBoardNotifyJournal(text: string): { rows: BoardNotifyAttempt[]; invalidRows: number } {
  const rows: BoardNotifyAttempt[] = [];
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
    const row = parseBoardNotifyAttempt(value);
    if (row === null) { invalidRows += 1; continue; }
    rows.push(row);
  }
  return { rows, invalidRows };
}

type CellKind = 'send-failed' | 'plan-dropped';

/** One evidence cell's recurring tally across the in-window rows. */
interface BoardNotifyCell {
  kind: CellKind;
  /** Stable cell key: dedupes the fold and feeds the item id hash. */
  key: string;
  /** Display label — the channel for send cells, the drop signal for plan cells. */
  label: string;
  /** The send outcome for send cells ('' for plan cells). */
  outcome: string;
  /** Rows carrying this cell inside the window. */
  units: number;
  /** Distinct UTC days those rows fall on. */
  days: Set<string>;
  /** Distinct scrubbed sample texts (send reasons / drop reasons), capped at PROMPT_SAMPLES_MAX. */
  samples: string[];
  /** True when more distinct samples existed than were kept. */
  sampleOverflow: boolean;
  firstAtMs: number;
  lastAtMs: number;
}

/** Journal-recorded strings are untrusted text; flatten, scrub and cap before use. */
function fieldText(value: string | null, max = FIELD_MAX): string {
  if (value === null) return '';
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

function cellFor(cells: Map<string, BoardNotifyCell>, kind: CellKind, key: string, label: string, outcome = ''): BoardNotifyCell {
  let cell = cells.get(key);
  if (cell === undefined) {
    cell = { kind, key, label, outcome, units: 0, days: new Set(), samples: [], sampleOverflow: false, firstAtMs: Infinity, lastAtMs: -Infinity };
    cells.set(key, cell);
  }
  return cell;
}

function addSample(cell: BoardNotifyCell, text: string): void {
  const cleaned = fieldText(text);
  if (cleaned === '') return;
  if (cell.samples.includes(cleaned)) return;
  if (cell.samples.length >= PROMPT_SAMPLES_MAX) { cell.sampleOverflow = true; return; }
  cell.samples.push(cleaned);
}

function touch(cell: BoardNotifyCell, row: BoardNotifyAttempt): void {
  cell.units += 1;
  cell.days.add(row.utcDay);
  cell.firstAtMs = Math.min(cell.firstAtMs, row.atMs);
  cell.lastAtMs = Math.max(cell.lastAtMs, row.atMs);
}

/** The planner's dedupe drop is the sent ledger working as designed —
 * never adverse evidence. Everything else maps to its signal or 'other'. */
function planDropSignal(reason: string): string | null {
  if (reason.endsWith('dropped: already notified')) return null;
  return PLAN_DROP_SIGNALS[reason] ?? 'other';
}

/**
 * Pure: fold validated in-window rows into per-cell tallies. Only the
 * journal's adverse vocabulary counts: non-delivered send results keyed
 * by (channel, outcome) and plan drops keyed by their evidence-contract
 * signal. 'already notified' drops are context, never evidence.
 */
export function foldBoardNotifyEvidence(
  rows: readonly BoardNotifyAttempt[],
  opts: { nowMs: number; windowMs?: number },
): { cells: BoardNotifyCell[]; records: number; outsideWindow: number } {
  const windowMs = opts.windowMs ?? BOARD_NOTIFY_WINDOW_MS;
  const windowStart = opts.nowMs - windowMs;
  const cells = new Map<string, BoardNotifyCell>();
  let inWindow = 0;
  let outsideWindow = 0;
  for (const row of rows) {
    if (row.atMs < windowStart || row.atMs > opts.nowMs + BOARD_NOTIFY_FUTURE_SKEW_MS) {
      outsideWindow += 1;
      continue;
    }
    inWindow += 1;
    if (row.stage === 'send') {
      const cell = cellFor(cells, 'send-failed', `send:${row.channel}:${row.outcome}`, row.channel, row.outcome);
      touch(cell, row);
      addSample(cell, row.reason === '' ? 'no reason recorded' : row.reason);
      continue;
    }
    const signal = planDropSignal(row.reason);
    if (signal === null) continue;
    const cell = cellFor(cells, 'plan-dropped', `plan:${signal}`, signal);
    touch(cell, row);
    addSample(cell, row.reason === '' ? 'no reason recorded' : row.reason);
  }
  const recurring = [...cells.values()]
    .filter((cell) => cell.units >= BOARD_NOTIFY_MIN_UNITS && cell.days.size >= BOARD_NOTIFY_MIN_DAYS)
    .sort((a, b) => b.units - a.units || a.key.localeCompare(b.key));
  return { cells: recurring, records: inWindow, outsideWindow };
}

/** The evidence pointers every prompt shares; the journal, its writer and its existing readers are named so the session can reproduce the fold. */
const EVIDENCE = 'The evidence is attempts.jsonl under the board-notify state dir (~/.ashlr-runs/work-board-notify/ or $ASHLR_RUNS_DIR/work-board-notify/, or the --state-dir override) — one row per plan drop and per non-delivered send result appended by cmdFleetBoardNotify via appendBoardNotifyAttempts in src/core/fleet/work-board-notify.ts after each completed pass. sent.jsonl beside it records only durable receipts and snapshot.json holds the last board; `phm fleet board-notify --json` prints the same per-pass deliveries and drops for the latest run only. Nothing else folds this journal.';

const NO_CHANGE = 'If the window has rolled forward, the failures were a one-off burst the later passes recovered from, the channel is deliberately unconfigured on this install, or the cause is owner-side configuration (agent-network.toml, Slack credentials, billing, pinned ops machinery under contrib/mac and ~/.ashlr-runs/bin) — report no-change and name the evidence.';

function spanText(firstAtMs: number, lastAtMs: number): string {
  if (!Number.isFinite(firstAtMs) || !Number.isFinite(lastAtMs)) return '';
  const first = new Date(firstAtMs).toISOString();
  const last = new Date(lastAtMs).toISOString();
  return first === last ? ` Recorded ${first}.` : ` Recorded ${first} through ${last}.`;
}

function coverageNote(truncated: boolean, invalidRows: number, outsideWindow: number): string {
  const notes: string[] = [];
  if (truncated) notes.push('the bounded tail dropped older rows, so every count is a lower bound');
  if (invalidRows > 0) notes.push(`${invalidRows} malformed or off-contract lines dropped`);
  if (outsideWindow > 0) notes.push(`${outsideWindow} rows outside the window not counted`);
  return notes.length === 0 ? '' : ` ${notes.join('; ')}.`;
}

function samplesText(cell: BoardNotifyCell): string {
  if (cell.samples.length === 0) return 'no sample texts were recorded';
  const joined = cell.samples.map((s) => `'${s}'`).join(', ');
  return cell.sampleOverflow ? `${joined}, and more` : joined;
}

function cellCounts(cell: BoardNotifyCell): string {
  return `${cell.units} in-window rows across ${cell.days.size} UTC days`;
}

/** What a recurring send outcome means, keyed by the writer's send-status vocabulary. */
const SEND_OUTCOME_EXPLANATION: Readonly<Record<string, string>> = {
  refused: `'refused' means the channel's sender actively rejected the notice — a thread ref it cannot use, a channel its map does not cover, an envelope that failed validation, or the underlying bus post refusing (the recorded reasons name which).`,
  unavailable: `'unavailable' means the send could not complete or be proven — the sender timed out or threw, returned no usable receipt, the durable ledger append failed, or no ledger sink was configured. The notice stays pending and retries every pass.`,
  'no-sender': `'no-sender' means no sender is wired for the channel at all — planned notices route to it but nothing can ever deliver them. The CLI wires bus replies and the configured Slack drain note by default; a channel beyond those needs its own sender or its items need another source channel.`,
};

function sendPrompt(cell: BoardNotifyCell, truncated: boolean, invalidRows: number, outsideWindow: number): string {
  const channel = fieldText(cell.label, 60) || 'unknown';
  const outcome = fieldText(cell.outcome, 32) || 'unknown';
  const explanation = SEND_OUTCOME_EXPLANATION[outcome] ?? 'the send outcome is outside the three non-delivered statuses this journal was built to carry';
  return [
    `Phantom's work-board notifier keeps failing to deliver notices on channel '${channel}' — ${cellCounts(cell)} inside the window ended '${outcome}', the self-improvement work this backlog exists for.`,
    '',
    `${explanation} The step still exits 0 — a failed send is a pending retry, not a failed run — so nothing escalates these recurring failures on its own.${spanText(cell.firstAtMs, cell.lastAtMs)} Recorded reasons: ${samplesText(cell)}.${coverageNote(truncated, invalidRows, outsideWindow)}`,
    '',
    EVIDENCE,
    '',
    `Find why the sends keep failing: reproduce with \`phm fleet board-notify --json\` against a scratch --root/--state-dir and read the per-notice status and reason the report carries — then trace the channel's sender wiring in src/cli/fleet-board-notify.ts (busReplySender, slackNoteSender and the agent-network.toml slack map) and the sender contract in sendNotifications (src/core/fleet/work-board-notify.ts). A 'refused' cell is routing or envelope evidence; an 'unavailable' cell is transport, receipt or local-ledger failure; 'no-sender' is missing wiring. If the cause is owner-side configuration or pinned ops machinery rather than repo code — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

/** What a recurring plan-drop signal means, keyed by the fold's signal vocabulary. */
const PLAN_SIGNAL_EXPLANATION: Readonly<Record<string, string>> = {
  'assigned-no-owner': `The drops are 'ASSIGNED dropped: no named owner' — items reach ASSIGNED on the board without the owner field the thread message must cite.`,
  'assigned-no-claim': `The drops are 'ASSIGNED dropped: no durable claim receipt' — items reach ASSIGNED without the claim receipt that proves the assignment is durable.`,
  'blocked-no-dependency': `The drops are 'BLOCKED dropped: no dependency named' — items reach BLOCKED without the dependency the thread message must name.`,
  'verified-no-artifact': `The drops are 'VERIFIED dropped: no PR, head or test artifact' — items reach VERIFIED without any citable verification field.`,
  'other': `The drops carry reasons outside the four known evidence-contract misses — the recorded samples name them.`,
};

const PLAN_SIGNAL_TITLES: Readonly<Record<string, string>> = {
  'assigned-no-owner': 'Work-board ASSIGNED notices keep dropping: no named owner',
  'assigned-no-claim': 'Work-board ASSIGNED notices keep dropping: no durable claim receipt',
  'blocked-no-dependency': 'Work-board BLOCKED notices keep dropping: no dependency named',
  'verified-no-artifact': 'Work-board VERIFIED notices keep dropping: no PR, head or test artifact',
  'other': 'Work-board notify plan keeps dropping notices',
};

function planPrompt(cell: BoardNotifyCell, truncated: boolean, invalidRows: number, outsideWindow: number): string {
  const signal = fieldText(cell.label, 60) || 'unknown';
  const explanation = PLAN_SIGNAL_EXPLANATION[signal] ?? PLAN_SIGNAL_EXPLANATION['other']!;
  return [
    `Phantom's work-board notifier keeps dropping planned notices — ${cellCounts(cell)} inside the window for signal '${signal}', the self-improvement work this backlog exists for.`,
    '',
    `planNotifications (src/core/fleet/work-board-notify.ts) posts only transitions that carry their required evidence: ASSIGNED names the owner plus its durable claim receipt, BLOCKED names the dependency, VERIFIED cites a PR, head, tests or artifact. ${explanation} 'already notified' drops are the sent ledger's dedupe working and never count here, so every recorded row is an item that reached a postable state without the evidence its notice must carry — and a stuck item re-drops on every self-tick pass.${spanText(cell.firstAtMs, cell.lastAtMs)} Recorded drop reasons: ${samplesText(cell)}.${coverageNote(truncated, invalidRows, outsideWindow)}`,
    '',
    EVIDENCE,
    '',
    `Find which producer puts items on the board without the required evidence: the board rows and their evidence are assembled by listWorkBoard and collectBusWorkItemEvidence (src/core/comms/work-board.ts, work-item-bus-evidence.ts) over the work-item state classifier (src/core/comms/work-item-state.ts) — check whether claims complete without receipts, blockers are named late, or items are marked VERIFIED before their artifact fields land. If the drops are correct refusals of items that should never have reached a postable state, the fix is upstream of the notifier, not in it. ${NO_CHANGE}`,
  ].join('\n');
}

function cellSlug(cell: BoardNotifyCell): string {
  if (cell.kind === 'plan-dropped') return `plan-${cell.label}`;
  const channelHash = createHash('sha256').update(cell.label).digest('hex').slice(0, 12);
  return `send-${channelHash}-${cell.outcome}`;
}

function cellTitle(cell: BoardNotifyCell): string {
  if (cell.kind === 'plan-dropped') {
    return (PLAN_SIGNAL_TITLES[cell.label] ?? PLAN_SIGNAL_TITLES['other']!).slice(0, MAX_TITLE_CHARS);
  }
  const channel = fieldText(cell.label, 60) || 'unknown';
  const outcome = fieldText(cell.outcome, 32) || 'unknown';
  return `Work-board notify sends keep failing on '${channel}' (${outcome})`.slice(0, MAX_TITLE_CHARS);
}

function cellPrompt(cell: BoardNotifyCell, truncated: boolean, invalidRows: number, outsideWindow: number): string {
  return cell.kind === 'send-failed'
    ? sendPrompt(cell, truncated, invalidRows, outsideWindow)
    : planPrompt(cell, truncated, invalidRows, outsideWindow);
}

function boardNotifyItem(cell: BoardNotifyCell, repo: string, truncated: boolean, invalidRows: number, outsideWindow: number): CloudBacklogItem {
  return {
    id: `boardnotify-${cellSlug(cell)}`,
    title: cellTitle(cell),
    prompt: cellPrompt(cell, truncated, invalidRows, outsideWindow),
    area: 'board-notify',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the board-notify attempt journal's recurring
 * adverse evidence. Total: any read or fold failure yields no items
 * rather than throwing into discovery.
 */
export async function boardNotifyBacklogItems(opts: BoardNotifyItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    // Same precedence the notifier and self-tick reads apply: explicit
    // state dir, then explicit runs dir, then a non-empty ASHLR_RUNS_DIR,
    // then ~/.ashlr-runs — an empty env value is no dir at all.
    const envRuns = process.env['ASHLR_RUNS_DIR']?.trim();
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns !== '' ? envRuns : join(home, '.ashlr-runs'));
    const stateDir = opts.stateDir ?? boardNotifyDir(runsDir);
    const nowMs = (opts.now ?? new Date()).getTime();
    const ledger = await readLedgerTail(boardNotifyAttemptsPath(stateDir), BOARD_NOTIFY_TAIL_BYTES);
    if (ledger.state !== 'read') return [];
    const { rows, invalidRows } = parseBoardNotifyJournal(ledger.text);
    const folded = foldBoardNotifyEvidence(rows, { nowMs, windowMs: opts.windowMs });
    const items: CloudBacklogItem[] = [];
    for (const cell of folded.cells) {
      items.push(boardNotifyItem(cell, repo, ledger.truncated, invalidRows, folded.outsideWindow));
    }
    const limit = Math.max(1, Math.min(opts.limit ?? BOARD_NOTIFY_BACKLOG_MAX_ITEMS, BOARD_NOTIFY_ITEM_HARD_MAX));
    return items.slice(0, limit);
  } catch {
    return [];
  }
}
