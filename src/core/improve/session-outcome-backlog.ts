/**
 * Agent session-lifecycle telemetry → self-improvement backlog items.
 *
 * recordEvent (src/core/metrics/telemetry.ts) appends one schema-v1 row per
 * telemetry event to $ASHLR_HOME/metrics/events.jsonl — the Phantom home's
 * metrics dir, resolved by ashlrHome() ($ASHLR_HOME when absolute, else
 * ~/.ashlr). The `session.ended` kind closes one recorded run attempt per
 * row: `outcome` is the writer's honest verdict — 'success' (the run
 * finished, including the healthy no_diff empty), 'failure' (a nonzero
 * exit, an empty_class 'error' finish or a recorded failure label) or
 * 'abandoned' (a launch timeout, an empty finish with no recorded
 * verdict, or a classified launch_failed receipt — the attempt ended
 * without one, never a guessed outcome) — plus
 * `wallMs`, the dispatcher's own wall_s or the launch→finish /
 * launch→launch_failed stamp delta.
 * The `usage` kind records the same attempt's honest input/output token
 * split with `costUsd` joined from the dispatch collector's api-spend
 * receipts inside the attempt window. Rows reach the journal through the
 * session-telemetry-sync off-tick job (src/core/metrics/session-lifecycle.ts)
 * folding the fleet jobs ledger's launch/finish/launch_failed rows on the
 * daemon's self-improvement cadence — the contract is fixed in telemetry.ts's
 * validInput either way, so the fold reads the same rows regardless of
 * which producer wrote them.
 *
 * Until now the journal's session evidence had no backlog consumer:
 * telemetryQualityBacklogItems folds pr.* quality,
 * telemetryCaptureBacklogItems tallies per-kind capture coverage,
 * toolCalledBacklogItems folds tool.called failures,
 * decisionBacklogItems folds decision unknowns and scoring.ts's rollup
 * turns session.ended/usage into per-agent leaderboards and the
 * dashboard — but none of them folds what the ended rows SAY about
 * per-agent session failure recurrence. An
 * agent whose runs keep ending 'failure' or 'abandoned' across days —
 * provider walls, quota exhaustion, a harness or work-class mismatch, or
 * sessions that burn tokens and dollars and still never reach a verdict —
 * looked like ordinary per-run noise in a journal nobody folds, never
 * work.
 *
 * sessionOutcomeBacklogItems carries the same recorded evidence into
 * discoverBacklog, so `phm improve discover` and the scheduler's
 * autoDiscover queue it exactly like the sibling feeds beside it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once through readLedgerTail's bounded
 *    no-follow tail at TELEMETRY_JOURNAL_MAX_BYTES — the same bound and
 *    reader the sibling telemetry feeds use; nothing is written and no
 *    network is touched. A missing journal is the writer's normal
 *    first-run/unused state and yields no items; an unreadable or
 *    non-file path emits nothing here because the sibling
 *    telemetryQualityBacklogItems already emits the journal-health item
 *    for the same path — one journal, one health signal.
 *  - Rows count only under the writer's contract. A journal line parses
 *    only as a recordEvent row — schema v1, a bounded id, an ISO ts, the
 *    closed kind vocabulary, the attribution field set and the per-kind
 *    required fields validInput enforces — via the sibling fold's own
 *    parseTelemetryQualityText, so this feed and the quality/capture
 *    folds can never disagree about what a valid row is. Malformed lines
 *    are counted as invalid rows and skipped, never folded; they are
 *    stated in prompts as coverage, not re-flagged (the sibling's
 *    corrupt-lines item owns that signal at its own bar).
 *  - Windowed and replay-safe. Only session.ended and usage rows whose ts
 *    falls inside the 7-day window (plus the sibling skew tolerance)
 *    fold; event ids dedupe exactly as rollup() dedupes them, so a
 *    replayed receipt cannot inflate an agent's counts. session.started
 *    rows are deliberately not folded: an open start is a still-running
 *    or out-of-window finish, not a verdict. The outcome words are the
 *    writer's recorded verdicts, quoted as recorded, never reinterpreted.
 *  - Usage joins only on an exact attempt pair. A usage row attaches to
 *    an ended row only when both share the same sessionId and ts AND
 *    each key resolves to exactly one row of its kind inside the window
 *    — the producer stamps a finish's ended and usage rows at the same
 *    recorded instant, so the pair is the same attempt. A key shared by
 *    several ended or usage rows, a usage row with no in-window ended
 *    counterpart, and an ended row with no usage row all stay
 *    unattributed: spend-on-outcome is quoted only where the pairing is
 *    unambiguous, and uncovered sessions read as unknown, never zero.
 *  - Recurring means non-success across days at a rate that cannot be a
 *    transient burst: an agent cell emits only when its in-window ended
 *    rows reach SESSION_OUTCOME_MIN_ENDED, its failure+abandoned rows
 *    reach SESSION_OUTCOME_MIN_ADVERSE, non-success is at least
 *    SESSION_OUTCOME_MIN_ADVERSE_SHARE of ended rows, and the rows span
 *    at least SESSION_OUTCOME_MIN_DAYS distinct UTC days — a single bad
 *    run or a one-day outage stays quiet.
 *  - Fleet machinery only. The journal describes this install's agents,
 *    so items emit only for the fleet's own repository ('phantom'
 *    last-segment match, the same rule the sibling machinery feeds
 *    apply); self-improvement pointed at another repository inherits
 *    nothing.
 *  - Dedup is downstream. The item id embeds a hash of the agent key —
 *    never the tallies or timestamps — so a refresh re-derives the same
 *    id and appendUserBacklogItems adds only what is new; an agent whose
 *    sessions recover simply stops re-adding.
 *  - Every emitted prompt keeps the evidence framing: counts are quoted
 *    only as recorded, first/last-seen bounds are stated, a truncated
 *    tail read is named a lower bound, journal strings are scrubbed,
 *    flattened and capped before they reach a prompt, and the brief
 *    names the journal, the writer, the outcome verdicts it covers and
 *    the usual no-change escape.
 */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { ashlrHome, CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import type { TelemetryEvent } from '../metrics/telemetry.js';
import { readLedgerTail, type LedgerTailRead } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';
import {
  parseTelemetryQualityText,
  TELEMETRY_JOURNAL_MAX_BYTES,
} from './telemetry-quality-backlog.js';

/** Items one call may emit; agent cells are bounded by the limit and hard cap. */
export const SESSION_OUTCOME_BACKLOG_MAX_ITEMS = 8;
const SESSION_OUTCOME_ITEM_HARD_MAX = 25;
/** Evidence window: seven days, the same convention the sibling telemetry feeds anchor on. */
export const SESSION_OUTCOME_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Future-skew allowance on journal timestamps, same convention the sibling folds tolerate. */
const SESSION_OUTCOME_FUTURE_SKEW_MS = 60_000;
/** Ended sessions an agent needs in-window before its non-success share means anything. */
export const SESSION_OUTCOME_MIN_ENDED = 10;
/** failure+abandoned rows an agent needs in-window before recurrence is claimed. */
export const SESSION_OUTCOME_MIN_ADVERSE = 4;
/** Non-success must be at least this share of ended rows — half or more ended without a successful verdict. */
export const SESSION_OUTCOME_MIN_ADVERSE_SHARE = 0.5;
/** Distinct UTC days the ended rows must span — recurring means recorded across days. */
export const SESSION_OUTCOME_MIN_DAYS = 2;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Journal-recorded strings are untrusted text; flatten, scrub and cap before use. */
const FIELD_MAX = 160;
/** The fleet's own repository label: session evidence is this install's machinery. */
const FLEET_REPO_NAME = 'phantom';
/** Distinct repo attributions quoted inside one prompt before the rest is summarized. */
const PROMPT_REPO_SAMPLES_MAX = 4;

export interface SessionOutcomeItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Most items one call emits (default SESSION_OUTCOME_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Evidence window in ms (default SESSION_OUTCOME_WINDOW_MS). */
  windowMs?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
  /** Journal path override (default: join(ashlrHome(), 'metrics', 'events.jsonl'), metricsFile()'s resolution). */
  journalPath?: string;
  /**
   * Injected journal read (tests); skips the readLedgerTail call when set.
   * An explicit non-'read' state withholds the evidence — missing stays
   * quiet and every other state yields nothing because the sibling
   * telemetry-quality feed owns the journal-health item for this path.
   */
  journal?: LedgerTailRead;
}

// ---------------------------------------------------------------------------
// Fold — per-agent session outcome tallies plus the unambiguous usage join
// ---------------------------------------------------------------------------

const utcDayOf = (atMs: number): string => new Date(atMs).toISOString().slice(0, 10);

type EndedEvent = Extract<TelemetryEvent, { kind: 'session.ended' }>;
type UsageEvent = Extract<TelemetryEvent, { kind: 'usage' }>;

/** Journal-recorded strings are untrusted text; flatten runs of whitespace before use. */
function flatText(value: string): string {
  return value.replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim();
}

function fieldText(value: string, max = FIELD_MAX): string {
  return scrubSecrets(flatText(value)).slice(0, max);
}

/** The exact attempt pair key: the producer stamps a finish's ended and usage rows at the same instant. */
function attemptKey(e: { sessionId: string; ts: string }): string {
  return JSON.stringify([e.sessionId, e.ts]);
}

/** Usage tallies joined onto one agent cell's ended rows. */
export interface SessionUsageJoin {
  /** Non-success ended rows that paired with exactly one usage row. */
  sessions: number;
  inputTokens: number;
  outputTokens: number;
  /** Joined rows carrying the complete input/output split. */
  splitRows: number;
  /** Sum of recorded totalTokens over joined rows carrying one — total-only rows have no split to sum. */
  totalTokens: number;
  totalRows: number;
  /** Cached-token sum over the joined rows that recorded one. */
  cachedTokens: number;
  cachedRows: number;
  /** costUsd sum over the joined rows that recorded a price. */
  costUsd: number;
  costRows: number;
}

function emptyUsageJoin(): SessionUsageJoin {
  return { sessions: 0, inputTokens: 0, outputTokens: 0, splitRows: 0, totalTokens: 0, totalRows: 0, cachedTokens: 0, cachedRows: 0, costUsd: 0, costRows: 0 };
}

function mergeUsage(join: SessionUsageJoin, e: UsageEvent): void {
  join.sessions += 1;
  // Each recorded measure tallies on its own: the complete split sums into
  // input/output, totalTokens sums separately — a partial split beside a
  // total is fragmentary evidence, not a measure.
  if (e.inputTokens !== undefined && e.outputTokens !== undefined) {
    join.inputTokens += e.inputTokens;
    join.outputTokens += e.outputTokens;
    join.splitRows += 1;
  }
  if (e.totalTokens !== undefined) { join.totalTokens += e.totalTokens; join.totalRows += 1; }
  if (e.cachedTokens !== undefined) { join.cachedTokens += e.cachedTokens; join.cachedRows += 1; }
  if (e.costUsd !== undefined) { join.costUsd += e.costUsd; join.costRows += 1; }
}

/** One agent attribution's session-outcome cell inside the window. */
export interface SessionOutcomeCell {
  agent: string;
  /** session.ended rows attributed to the agent inside the window. */
  ended: number;
  success: number;
  failure: number;
  abandoned: number;
  /** Distinct UTC days the ended rows fall on. */
  days: Set<string>;
  firstSeen: string;
  lastSeen: string;
  /** Summed wallMs over the failure+abandoned rows — recorded wall time on non-success sessions. */
  adverseWallMs: number;
  /** Ended rows (any outcome) that paired with exactly one usage row. */
  endedWithUsage: number;
  /** Usage tallies joined onto the cell's failure+abandoned rows only. */
  adverseUsage: SessionUsageJoin;
  /** Distinct recorded repo attributions, capped at PROMPT_REPO_SAMPLES_MAX. */
  repos: string[];
  repoOverflow: boolean;
}

export interface SessionOutcomeFold {
  /** Contract-valid in-window session.ended and usage rows folded. */
  events: number;
  /** session.ended/usage rows skipped: outside the window or future-dated beyond skew. */
  skippedRows: number;
  /** In-window usage rows whose attempt key matched no in-window ended row. */
  usageUnjoined: number;
  /** In-window usage rows on a key shared by multiple rows of either kind — never guessed. */
  usageAmbiguous: number;
  /** Per-agent cells meeting the recurring bars, strongest adverse evidence first. */
  cells: SessionOutcomeCell[];
}

/**
 * Pure: fold validated in-window events into per-agent session-outcome
 * cells. Only session.ended and usage rows contribute — every other kind
 * is contract-checked by the shared parser and simply not session
 * evidence. A cell emits when its ended rows meet the recurring bars;
 * usage tallies join only through the unambiguous (sessionId, ts) attempt
 * pair described in the module header.
 */
export function foldSessionOutcomeEvents(
  events: readonly TelemetryEvent[],
  opts: { nowMs: number; windowMs?: number },
): SessionOutcomeFold {
  const windowMs = opts.windowMs ?? SESSION_OUTCOME_WINDOW_MS;
  const windowStart = opts.nowMs - windowMs;
  const fold: SessionOutcomeFold = {
    events: 0, skippedRows: 0, usageUnjoined: 0, usageAmbiguous: 0, cells: [],
  };
  const ended: EndedEvent[] = [];
  const usage: UsageEvent[] = [];

  // rollup()'s replay dedupe (the Map keeps the last row per id) applies
  // before windowing, so a replayed receipt cannot inflate an agent's counts.
  for (const e of [...new Map(events.map((ev) => [ev.id, ev])).values()]) {
    if (e.kind !== 'session.ended' && e.kind !== 'usage') continue;
    const atMs = Date.parse(e.ts);
    if (!Number.isFinite(atMs) || atMs < windowStart || atMs > opts.nowMs + SESSION_OUTCOME_FUTURE_SKEW_MS) {
      fold.skippedRows += 1;
      continue;
    }
    fold.events += 1;
    if (e.kind === 'session.ended') ended.push(e);
    else usage.push(e);
  }

  // The attempt-pair join: a usage row attaches to an ended row only when
  // the (sessionId, ts) key carries exactly one row of each kind — any
  // other shape stays unattributed rather than guessed.
  const endedPerKey = new Map<string, number>();
  for (const e of ended) endedPerKey.set(attemptKey(e), (endedPerKey.get(attemptKey(e)) ?? 0) + 1);
  const usageByKey = new Map<string, UsageEvent[]>();
  for (const e of usage) {
    const key = attemptKey(e);
    const rows = usageByKey.get(key);
    if (rows === undefined) usageByKey.set(key, [e]);
    else rows.push(e);
  }
  const cleanUsageByKey = new Map<string, UsageEvent>();
  for (const [key, rows] of usageByKey) {
    const endedCount = endedPerKey.get(key) ?? 0;
    if (rows.length === 1 && endedCount === 1) {
      cleanUsageByKey.set(key, rows[0]!);
    } else if (endedCount === 0) {
      fold.usageUnjoined += rows.length;
    } else {
      fold.usageAmbiguous += rows.length;
    }
  }

  const byAgent = new Map<string, SessionOutcomeCell>();
  for (const e of ended) {
    const atMs = Date.parse(e.ts);
    const iso = new Date(atMs).toISOString();
    const utcDay = utcDayOf(atMs);
    const agent = e.agent;
    let cell = byAgent.get(agent);
    if (cell === undefined) {
      cell = {
        agent, ended: 0, success: 0, failure: 0, abandoned: 0,
        days: new Set<string>(), firstSeen: iso, lastSeen: iso,
        adverseWallMs: 0, endedWithUsage: 0,
        adverseUsage: emptyUsageJoin(),
        repos: [], repoOverflow: false,
      };
      byAgent.set(agent, cell);
    }
    cell.ended += 1;
    const adverse = e.outcome !== 'success';
    if (e.outcome === 'success') cell.success += 1;
    else if (e.outcome === 'failure') cell.failure += 1;
    else cell.abandoned += 1;
    cell.days.add(utcDay);
    cell.firstSeen = iso < cell.firstSeen ? iso : cell.firstSeen;
    cell.lastSeen = iso > cell.lastSeen ? iso : cell.lastSeen;
    if (adverse) cell.adverseWallMs += e.wallMs;
    if (e.repo !== undefined && e.repo !== '' && !cell.repos.includes(e.repo)) {
      if (cell.repos.length >= PROMPT_REPO_SAMPLES_MAX) { cell.repoOverflow = true; }
      else { cell.repos.push(e.repo); }
    }
    const usageRow = cleanUsageByKey.get(attemptKey(e));
    if (usageRow !== undefined) {
      cell.endedWithUsage += 1;
      if (adverse) mergeUsage(cell.adverseUsage, usageRow);
    }
  }

  const recurring = [...byAgent.values()].filter((cell) => {
    const adverse = cell.failure + cell.abandoned;
    return cell.days.size >= SESSION_OUTCOME_MIN_DAYS
      && cell.ended >= SESSION_OUTCOME_MIN_ENDED
      && adverse >= SESSION_OUTCOME_MIN_ADVERSE
      && adverse / cell.ended >= SESSION_OUTCOME_MIN_ADVERSE_SHARE;
  });
  recurring.sort((a, b) =>
    (b.failure + b.abandoned) - (a.failure + a.abandoned)
    || b.ended - a.ended
    || a.agent.localeCompare(b.agent));
  fold.cells = recurring;
  return fold;
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

const NO_CHANGE = 'If the window has rolled forward, the agent\'s sessions recovered on their own, the non-success rows were a one-off burst (a provider outage, a bad deploy, a quota wall the fleet already routed around) the later rows absorbed, the failure/abandoned verdicts are deliberate states the fleet intends (timeouts on legitimately long work, empty-unknown finishes that are honest no-verdicts rather than defects), the cause is pinned ops machinery (dispatchd, launchd, the lane CLIs) or owner-side state this repo does not own — report no-change and name the evidence.';

/** The evidence pointers every prompt shares; the journal, its writer and its existing readers are named so the session can reproduce the fold. */
const EVIDENCE = 'The evidence is metrics/events.jsonl under the Phantom state directory ($ASHLR_HOME when absolute, else ~/.ashlr — ashlrHome()\'s resolution; ensurePrivateDirectory makes the dirs 0700 and recordEvent writes the file 0600 with O_APPEND|O_NOFOLLOW): the append-only telemetry journal src/core/metrics/telemetry.ts recordEvent writes one v1 row per session/usage/tool.called/decision/pr event into, attributed by sessionId/agent/model/repo/owner. session.started/session.ended/usage rows are written by the session-telemetry-sync off-tick job (src/core/metrics/session-lifecycle.ts), which folds the fleet jobs ledger\'s launch/finish/launch_failed rows on the daemon\'s self-improvement cadence — session.ended.outcome is the finish row\'s own verdict, or \'abandoned\' on a classified launch_failed receipt whose attempt never reached a run verdict, and usage.costUsd joins the dispatch collector\'s api-spend.jsonl receipts inside each attempt window — with `phm metrics record` as the manual path and the contract fixed in telemetry.ts\'s validInput regardless of producer. Its readers until this feed were scoring.ts\'s rollup (per-agent/strategy leaderboards, the dashboard and the UCB1 allocator — aggregate views, never per-agent recurring-work evidence), gatherProposals\' manual metrics-quality proposal, and the sibling telemetryQualityBacklogItems/telemetryCaptureBacklogItems/toolCalledBacklogItems/decisionBacklogItems folds (pr.* quality cells, per-kind capture coverage, per-tool call failures and per-use decision unknowns) — none of which folded what the ended rows say about per-agent session failure recurrence, so an agent whose runs kept ending without a successful verdict never became scheduled work until sessionOutcomeBacklogItems carried the journal into discoverBacklog for `phm improve discover` and the scheduler\'s autoDiscover.';

function round(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Math.round(value * 1000) / 1000);
}

function seenText(firstSeen: string, lastSeen: string): string {
  return firstSeen === lastSeen
    ? ` First recorded ${firstSeen}.`
    : ` First recorded ${firstSeen}, last ${lastSeen}.`;
}

function coverageNote(fold: SessionOutcomeFold, invalidRows: number, truncated: boolean): string {
  const notes: string[] = [];
  if (truncated) notes.push('the bounded journal tail read dropped older rows, so every count is a lower bound');
  if (fold.skippedRows > 0) notes.push(`${fold.skippedRows} journal row(s) fell outside the window and were not folded`);
  if (fold.usageUnjoined > 0) notes.push(`${fold.usageUnjoined} usage row(s) matched no in-window session.ended row and were not joined`);
  if (fold.usageAmbiguous > 0) notes.push(`${fold.usageAmbiguous} usage row(s) sat on an ambiguous attempt key and were not joined`);
  if (invalidRows > 0) notes.push(`${invalidRows} journal line(s) failed the recordEvent contract and were not folded`);
  return notes.length > 0 ? ` ${notes.join('; ')}.` : '';
}

function reposText(cell: SessionOutcomeCell): string {
  if (cell.repos.length === 0) return 'no repo attribution was recorded on these rows';
  const joined = cell.repos.map((r) => `'${fieldText(r, 80)}'`).join(', ');
  return cell.repoOverflow ? `recorded repo attributions include ${joined}, and more` : `recorded repo attributions: ${joined}`;
}

/** The usage-on-non-success evidence, quoted only where the attempt pairing was unambiguous. */
function usageText(cell: SessionOutcomeCell): string {
  const u = cell.adverseUsage;
  if (u.sessions === 0) {
    return cell.endedWithUsage === 0
      ? ' No ended session in this cell paired with a usage row — token and cost coverage for these sessions is unknown, not zero.'
      : ` ${cell.endedWithUsage} ended session(s) paired with usage rows, but none of the non-success sessions did — spend-on-outcome for the failures is unknown, not zero.`;
  }
  const measures: string[] = [];
  if (u.splitRows > 0) measures.push(`${u.inputTokens} input + ${u.outputTokens} output tokens across ${u.splitRows} row(s)`);
  if (u.totalRows > 0) measures.push(`${u.totalTokens} total tokens across ${u.totalRows} row(s)`);
  const parts = [`${u.sessions} of the ${cell.failure + cell.abandoned} non-success session(s) also recorded usage` +
    (measures.length > 0 ? `: ${measures.join('; ')}` : '')];
  if (u.cachedRows > 0) parts.push(`plus ${u.cachedTokens} cached tokens across ${u.cachedRows} row(s)`);
  if (u.costRows > 0) parts.push(`and ${round(u.costUsd)} USD across ${u.costRows} priced row(s)`);
  else parts.push('with no priced costUsd recorded — spend in dollars is unknown, not zero');
  return ` ${parts.join(' ')} — recorded spend without a successful outcome.`;
}

function wallText(cell: SessionOutcomeCell): string {
  if (cell.adverseWallMs <= 0) return '';
  const minutes = Math.round((cell.adverseWallMs / 60000) * 10) / 10;
  return ` Recorded wall time on the non-success sessions totals ${minutes} minutes.`;
}

function cellCounts(cell: SessionOutcomeCell): string {
  const adverse = cell.failure + cell.abandoned;
  const share = cell.ended > 0 ? Math.round((adverse / cell.ended) * 100) : 0;
  const daySpan = cell.days.size === 1 ? 'one UTC day' : `${cell.days.size} distinct UTC days`;
  return `${cell.ended} ended session(s), ${cell.success} success / ${cell.failure} failure / ${cell.abandoned} abandoned — ${adverse} without a successful verdict (${share}%) across ${daySpan}`;
}

function sessionPrompt(cell: SessionOutcomeCell, fold: SessionOutcomeFold, invalidRows: number, truncated: boolean, windowDays: number): string {
  const agent = fieldText(cell.agent, 80) || 'unknown';
  return [
    `Phantom's session telemetry keeps recording '${agent}' runs that end without a successful verdict — the self-improvement signal this backlog exists for.`,
    '',
    `${cellCounts(cell)} inside the ${windowDays}-day window${seenText(cell.firstSeen, cell.lastSeen)}${usageText(cell)}${wallText(cell)} ${reposText(cell)}.${coverageNote(fold, invalidRows, truncated)}`,
    '',
    `The outcome words are the writer's recorded verdicts, never guesses: 'failure' is a finish row's nonzero exit_code, an empty_class 'error' verdict or a recorded failure_reason/failure_class label; 'abandoned' is a launch timeout (exit 124), an empty finish whose empty_class stayed 'unknown', or a launch_failed receipt — the attempt ended without a verdict; 'success' covers every other finish including the healthy no_diff empty, matching the dispatcher's own rule that a legitimate no-op is a completed run. usage rows pair to an ended row only on the exact (sessionId, ts) attempt key when each side is unique — the producer stamps both at the finish row's recorded instant — so the token and costUsd tallies are per-attempt evidence joined from api-spend receipts, never job totals.`,
    '',
    EVIDENCE,
    '',
    `Find why '${agent}' sessions keep ending badly: the telemetry rows derive from jobs.jsonl finish and launch_failed receipts, so fold the lane's finish and launch_failed rows directly for the recorded failure_reason/empty_class/exit_code/wall_s tallies and the launch classifier's reason/action fields ('phm friction', 'phm fleet job-latency' and the jobs-ledger tail itself carry the same evidence with more fields), check the lane's provider walls, quota posture and recent dispatch errors, whether the non-success rows cluster on one repo or work class, and whether the joined usage.costUsd shows spend continuing through the failures. If the window has rolled forward, the lane recovered, the verdicts are deliberate states the fleet intends, or the cause is pinned ops machinery — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function sessionItem(cell: SessionOutcomeCell, fold: SessionOutcomeFold, invalidRows: number, truncated: boolean, windowDays: number, repo: string): CloudBacklogItem {
  const adverse = cell.failure + cell.abandoned;
  const share = cell.ended > 0 ? Math.round((adverse / cell.ended) * 100) : 0;
  const title = `Agent '${fieldText(cell.agent, 60)}' sessions keep ending failure/abandoned (${adverse} of ${cell.ended}, ${share}%)`;
  return {
    id: `session-outcome-${sha(`session-agent:${cell.agent}`)}`,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt: sessionPrompt(cell, fold, invalidRows, truncated, windowDays),
    area: 'agent-sessions',
    priority: 2,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

/**
 * Backlog items for agent session-lifecycle telemetry's recurring
 * non-success evidence. Total: a withheld journal read, another
 * repository, or any unexpected failure yields no items rather than
 * throwing into discovery — journal health and corruption are the
 * sibling quality feed's items, not this one's.
 */
export async function sessionOutcomeBacklogItems(opts: SessionOutcomeItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const journalPath = opts.journalPath ?? join(ashlrHome(), 'metrics', 'events.jsonl');
    const journal = opts.journal !== undefined
      ? opts.journal
      : await readLedgerTail(journalPath, TELEMETRY_JOURNAL_MAX_BYTES).catch((): LedgerTailRead => ({ state: 'unreadable' }));
    if (journal.state !== 'read') return [];

    const { events, invalidRows } = parseTelemetryQualityText(journal.text);
    const fold = foldSessionOutcomeEvents(events, {
      nowMs: (opts.now ?? new Date()).getTime(),
      windowMs: opts.windowMs,
    });

    const items: CloudBacklogItem[] = [];
    const limit = Math.max(1, Math.min(opts.limit ?? SESSION_OUTCOME_BACKLOG_MAX_ITEMS, SESSION_OUTCOME_ITEM_HARD_MAX));
    const windowDays = Math.round((opts.windowMs ?? SESSION_OUTCOME_WINDOW_MS) / 86_400_000);
    for (const cell of fold.cells.slice(0, limit)) {
      items.push(sessionItem(cell, fold, invalidRows, journal.truncated, windowDays, repo));
    }
    return items;
  } catch {
    return [];
  }
}
