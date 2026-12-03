/**
 * Agent tool-call telemetry → self-improvement backlog items.
 *
 * recordEvent (src/core/metrics/telemetry.ts) appends one schema-v1 row per
 * telemetry event to $ASHLR_HOME/metrics/events.jsonl — the Phantom home's
 * metrics dir, resolved by ashlrHome() ($ASHLR_HOME when absolute, else
 * ~/.ashlr). The `tool.called` kind records one attempted tool call per row:
 * `tool` (the executor's name), `ok` (the writer's honest verdict — true
 * only on a real success) and `ms` (the measured executor duration when an
 * executor ran), attributed by the usual sessionId/agent/model/repo
 * fields. Rows reach the journal through `phm metrics record` and through
 * the agent runtimes' per-call tool telemetry where a run supplies
 * attribution — the contract is fixed in telemetry.ts's validInput either
 * way, so the fold reads the same rows regardless of which producer
 * wrote them.
 *
 * Until now the journal's only consumers were gatherProposals' manual
 * metrics-quality proposal and the two sibling telemetry folds —
 * telemetryQualityBacklogItems folds pr.* quality evidence and
 * telemetryCaptureBacklogItems tallies per-kind capture coverage. Neither
 * reads what the tool rows SAY: which tools runs actually invoke and how
 * often they fail. A tool whose calls keep ending ok:false — an executor
 * that throws, a tool name no executor registers, an effect-authority
 * refusal the agent retries anyway — is broken or systematically refused
 * machinery, and it looked like ordinary per-call noise in a journal
 * nobody folds, never work.
 *
 * toolCalledBacklogItems carries the same recorded evidence into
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
 *  - Windowed and replay-safe. Only tool.called rows whose ts falls
 *    inside the 7-day window (plus the sibling skew tolerance) fold;
 *    event ids dedupe exactly as rollup() dedupes them, so a replayed
 *    receipt cannot inflate a tool's counts. ok:false is the writer's
 *    honest non-success verdict — executor failure, unavailable tool or
 *    effect-authority refusal — quoted as recorded, never reinterpreted.
 *  - Recurring means failing across days at a rate that cannot be a
 *    transient burst: a tool cell emits only when its in-window calls
 *    reach TOOL_CALLED_MIN_CALLS, its ok:false rows reach
 *    TOOL_CALLED_MIN_FAILURES, failures are at least
 *    TOOL_CALLED_MIN_FAILURE_SHARE of calls, and the rows span at least
 *    TOOL_CALLED_MIN_DAYS distinct UTC days — a single failure or a
 *    one-day burst stays quiet. The same bars apply to the whole-tool
 *    slice OR to any single agent's slice inside it, so a tool that
 *    fails only under one agent's calls still surfaces while a healthy
 *    majority never dilutes it into silence; the prompt names which
 *    pattern the cell shows.
 *  - Fleet machinery only. The journal describes this install's agents,
 *    so items emit only for the fleet's own repository ('phantom'
 *    last-segment match, the same rule the sibling machinery feeds
 *    apply); self-improvement pointed at another repository inherits
 *    nothing.
 *  - Dedup is downstream. The item id embeds a hash of the tool name —
 *    never the tallies or timestamps — so a refresh re-derives the same
 *    id and appendUserBacklogItems adds only what is new; a tool whose
 *    calls recover simply stops re-adding.
 *  - Every emitted prompt keeps the evidence framing: counts are quoted
 *    only as recorded, first/last-seen bounds are stated, a truncated
 *    tail read is named a lower bound, journal strings are scrubbed,
 *    flattened and capped before they reach a prompt, and the brief
 *    names the journal, the writer, the ok:false verdicts it covers and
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

/** Items one call may emit; tool cells are bounded by the limit and hard cap. */
export const TOOL_CALLED_BACKLOG_MAX_ITEMS = 8;
const TOOL_CALLED_ITEM_HARD_MAX = 25;
/** Evidence window: seven days, the same convention the sibling telemetry feeds anchor on. */
export const TOOL_CALLED_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Future-skew allowance on journal timestamps, same convention the sibling folds tolerate. */
const TOOL_CALLED_FUTURE_SKEW_MS = 60_000;
/** In-window calls a tool needs before its failure share means anything. */
export const TOOL_CALLED_MIN_CALLS = 10;
/** ok:false rows a tool needs in-window before recurrence is claimed. */
export const TOOL_CALLED_MIN_FAILURES = 4;
/** Failures must be at least this share of the slice's calls — half or more did not succeed. */
export const TOOL_CALLED_MIN_FAILURE_SHARE = 0.5;
/** Distinct UTC days the calls must span — recurring means recorded across days. */
export const TOOL_CALLED_MIN_DAYS = 2;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Journal-recorded strings are untrusted text; flatten, scrub and cap before use. */
const FIELD_MAX = 160;
/** The fleet's own repository label: tool-call evidence is this install's machinery. */
const FLEET_REPO_NAME = 'phantom';
/** Distinct agent attributions tracked per tool before the rest is summarized. */
const AGENT_SAMPLES_MAX = 8;
/** Distinct repo attributions quoted inside one prompt before the rest is summarized. */
const PROMPT_REPO_SAMPLES_MAX = 4;

export interface ToolCalledItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Most items one call emits (default TOOL_CALLED_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Evidence window in ms (default TOOL_CALLED_WINDOW_MS). */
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
// Fold — per-tool call/failure tallies inside the window
// ---------------------------------------------------------------------------

const utcDayOf = (atMs: number): string => new Date(atMs).toISOString().slice(0, 10);

/** Journal-recorded strings are untrusted text; flatten runs of whitespace before use. */
function flatText(value: string): string {
  return value.replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim();
}

function fieldText(value: string, max = FIELD_MAX): string {
  return scrubSecrets(flatText(value)).slice(0, max);
}

/** One agent attribution's slice of a tool's calls. */
interface ToolAgentSlice {
  calls: number;
  failures: number;
  days: Set<string>;
}

/** One evidence cell's recurring tally across the in-window tool.called rows. */
export interface ToolCalledCell {
  tool: string;
  /** Contract-valid tool.called rows for this tool inside the window. */
  calls: number;
  /** Rows whose ok verdict was false — executor failure, unavailable tool or authority refusal. */
  failures: number;
  /** Distinct UTC days the calls fall on. */
  days: Set<string>;
  firstSeen: string;
  lastSeen: string;
  /** Per-agent slices, capped at AGENT_SAMPLES_MAX; overflow counted, never guessed. */
  agents: Map<string, ToolAgentSlice>;
  agentOverflow: number;
  /** Distinct recorded repo attributions, capped at PROMPT_REPO_SAMPLES_MAX. */
  repos: string[];
  repoOverflow: boolean;
  /** Longest recorded ms inside the cell, when any row carried one. */
  maxMs: number | null;
}

export interface ToolCalledFold {
  /** Contract-valid in-window events folded. */
  events: number;
  /** tool.called rows skipped: outside the window or future-dated beyond skew. */
  skippedRows: number;
  /** Per-tool cells, strongest adverse evidence first. */
  cells: ToolCalledCell[];
}

/**
 * Pure: does one call/failure slice meet the recurring bars? The bars are
 * the same at tool level and per-agent level — enough calls for a share
 * to mean anything, enough failures to be recurrence, at least half not
 * succeeding, across the cell's distinct days (the caller enforces the
 * day bar once per cell).
 */
function sliceRecurring(calls: number, failures: number): boolean {
  return calls >= TOOL_CALLED_MIN_CALLS
    && failures >= TOOL_CALLED_MIN_FAILURES
    && failures / calls >= TOOL_CALLED_MIN_FAILURE_SHARE;
}

/**
 * Pure: fold validated in-window events into per-tool call/failure cells.
 * Only tool.called rows contribute — every other kind is contract-checked
 * by the shared parser and simply not tool evidence. A cell emits when the
 * whole-tool slice OR any tracked agent slice meets the recurring bars;
 * the cell's own days must span TOOL_CALLED_MIN_DAYS either way.
 */
export function foldToolCalledEvents(
  events: readonly TelemetryEvent[],
  opts: { nowMs: number; windowMs?: number },
): ToolCalledFold {
  const windowMs = opts.windowMs ?? TOOL_CALLED_WINDOW_MS;
  const windowStart = opts.nowMs - windowMs;
  const byTool = new Map<string, ToolCalledCell>();
  const fold: ToolCalledFold = { events: 0, skippedRows: 0, cells: [] };

  // rollup()'s replay dedupe (the Map keeps the last row per id) applies
  // before windowing, so a replayed receipt cannot inflate a tool's counts.
  for (const e of [...new Map(events.map((ev) => [ev.id, ev])).values()]) {
    if (e.kind !== 'tool.called') continue;
    const atMs = Date.parse(e.ts);
    if (!Number.isFinite(atMs) || atMs < windowStart || atMs > opts.nowMs + TOOL_CALLED_FUTURE_SKEW_MS) {
      fold.skippedRows += 1;
      continue;
    }
    fold.events += 1;

    const iso = new Date(atMs).toISOString();
    const utcDay = utcDayOf(atMs);
    let cell = byTool.get(e.tool);
    if (cell === undefined) {
      cell = {
        tool: e.tool, calls: 0, failures: 0, days: new Set<string>(),
        firstSeen: iso, lastSeen: iso,
        agents: new Map(), agentOverflow: 0,
        repos: [], repoOverflow: false, maxMs: null,
      };
      byTool.set(e.tool, cell);
    }
    cell.calls += 1;
    const failed = e.ok === false;
    if (failed) cell.failures += 1;
    cell.days.add(utcDay);
    cell.firstSeen = iso < cell.firstSeen ? iso : cell.firstSeen;
    cell.lastSeen = iso > cell.lastSeen ? iso : cell.lastSeen;
    if (e.ms !== undefined && (cell.maxMs === null || e.ms > cell.maxMs)) cell.maxMs = e.ms;
    if (e.repo !== undefined && e.repo !== '' && !cell.repos.includes(e.repo)) {
      if (cell.repos.length >= PROMPT_REPO_SAMPLES_MAX) { cell.repoOverflow = true; }
      else { cell.repos.push(e.repo); }
    }

    const agent = e.agent;
    let slice = cell.agents.get(agent);
    if (slice === undefined) {
      if (cell.agents.size >= AGENT_SAMPLES_MAX) { cell.agentOverflow += 1; }
      else {
        slice = { calls: 0, failures: 0, days: new Set<string>() };
        cell.agents.set(agent, slice);
      }
    }
    if (slice !== undefined) {
      slice.calls += 1;
      if (failed) slice.failures += 1;
      slice.days.add(utcDay);
    }
  }

  const recurring = [...byTool.values()].filter((cell) => {
    if (cell.days.size < TOOL_CALLED_MIN_DAYS || cell.failures < TOOL_CALLED_MIN_FAILURES) return false;
    if (sliceRecurring(cell.calls, cell.failures)) return true;
    for (const slice of cell.agents.values()) {
      if (slice.days.size >= TOOL_CALLED_MIN_DAYS && sliceRecurring(slice.calls, slice.failures)) return true;
    }
    return false;
  });
  recurring.sort((a, b) => b.failures - a.failures || b.calls - a.calls || a.tool.localeCompare(b.tool));
  fold.cells = recurring;
  return fold;
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

const NO_CHANGE = 'If the window has rolled forward, the tool\'s calls recovered on their own, the failures were a one-off burst (a bad deploy, a provider outage, a single runaway session) the later rows absorbed, the ok:false rows are deliberate refusals the fleet intends (a policy the agent should stop attempting rather than a broken tool), the failures trace to pinned ops machinery or owner-side state this repo does not own — report no-change and name the evidence.';

/** The evidence pointers every prompt shares; the journal, its writer and its existing readers are named so the session can reproduce the fold. */
const EVIDENCE = 'The evidence is metrics/events.jsonl under the Phantom state directory ($ASHLR_HOME when absolute, else ~/.ashlr — ashlrHome()\'s resolution; ensurePrivateDirectory makes the dirs 0700 and recordEvent writes the file 0600 with O_APPEND|O_NOFOLLOW): the append-only telemetry journal src/core/metrics/telemetry.ts recordEvent writes one v1 row per session/usage/tool.called/decision/pr event into, attributed by sessionId/agent/model/repo/owner. tool.called rows are written by `phm metrics record` and by the agent runtimes\' per-call tool telemetry where a run supplies attribution — the row contract (tool name, honest ok verdict, measured ms when an executor ran) is fixed in telemetry.ts\'s validInput regardless of producer. Its readers until this feed were scoring.ts\'s rollup (which counts usage/session/pr evidence, not per-tool failures), gatherProposals\' manual metrics-quality proposal, and the sibling telemetryQualityBacklogItems/telemetryCaptureBacklogItems folds (pr.* quality cells and per-kind capture coverage) — none of which folded what the tool rows say about per-tool failure recurrence, so a tool whose calls kept failing never became scheduled work until toolCalledBacklogItems carried the journal into discoverBacklog for `phm improve discover` and the scheduler\'s autoDiscover.';

function seenText(firstSeen: string, lastSeen: string): string {
  return firstSeen === lastSeen
    ? ` First recorded ${firstSeen}.`
    : ` First recorded ${firstSeen}, last ${lastSeen}.`;
}

function coverageNote(fold: ToolCalledFold, invalidRows: number, truncated: boolean): string {
  const notes: string[] = [];
  if (truncated) notes.push('the bounded journal tail read dropped older rows, so every count is a lower bound');
  if (fold.skippedRows > 0) notes.push(`${fold.skippedRows} journal row(s) fell outside the window and were not folded`);
  if (invalidRows > 0) notes.push(`${invalidRows} journal line(s) failed the recordEvent contract and were not folded`);
  return notes.length > 0 ? ` ${notes.join('; ')}.` : '';
}

/** The cell's worst agent slice — the concentration the aggregate share can hide. */
function worstAgent(cell: ToolCalledCell): { agent: string; slice: ToolAgentSlice } | null {
  let best: { agent: string; slice: ToolAgentSlice } | null = null;
  for (const [agent, slice] of cell.agents) {
    if (best === null || slice.failures > best.slice.failures || (slice.failures === best.slice.failures && slice.calls > best.slice.calls)) {
      best = { agent, slice };
    }
  }
  return best;
}

function agentText(cell: ToolCalledCell): string {
  const worst = worstAgent(cell);
  if (worst === null) return '';
  const share = worst.slice.calls > 0 ? Math.round((worst.slice.failures / worst.slice.calls) * 100) : 0;
  const parts = [`'${fieldText(worst.agent, 60)}' accounts for ${worst.slice.failures} of the ${cell.failures} failures across its own ${worst.slice.calls} calls (${share}% not succeeding)`];
  const others = cell.agents.size - 1 + cell.agentOverflow;
  if (others > 0) parts.push(`${others} other agent attribution(s) also recorded calls`);
  return ` Concentration: ${parts.join('; ')}.`;
}

function reposText(cell: ToolCalledCell): string {
  if (cell.repos.length === 0) return 'no repo attribution was recorded on these rows';
  const joined = cell.repos.map((r) => `'${fieldText(r, 80)}'`).join(', ');
  return cell.repoOverflow ? `recorded repo attributions include ${joined}, and more` : `recorded repo attributions: ${joined}`;
}

function cellCounts(cell: ToolCalledCell): string {
  const share = cell.calls > 0 ? Math.round((cell.failures / cell.calls) * 100) : 0;
  const daySpan = cell.days.size === 1 ? 'one UTC day' : `${cell.days.size} distinct UTC days`;
  return `${cell.calls} in-window calls, ${cell.failures} not succeeding (${share}%) across ${daySpan}`;
}

function durationText(cell: ToolCalledCell): string {
  if (cell.maxMs === null) return '';
  return ` Longest recorded executor duration ${Math.round(cell.maxMs)} ms.`;
}

function toolPrompt(cell: ToolCalledCell, fold: ToolCalledFold, invalidRows: number, truncated: boolean, windowDays: number): string {
  const tool = fieldText(cell.tool, 120) || 'unknown';
  return [
    `Phantom's agent tool-call telemetry keeps recording '${tool}' calls that do not succeed — the self-improvement signal this backlog exists for.`,
    '',
    `${cellCounts(cell)} inside the ${windowDays}-day window${seenText(cell.firstSeen, cell.lastSeen)}${agentText(cell)} ${reposText(cell)}.${durationText(cell)}${coverageNote(fold, invalidRows, truncated)}`,
    '',
    `ok:false is the writer's honest non-success verdict, not a guess: a per-call producer resolves it for every attempted call — an executor that threw or returned failure, a tool name no executor registers ('unavailable'), and an effect-authority refusal all land here, with ms recorded only when an executor actually ran. One failure is a fault; this share recurring across days means the tool's machinery is broken, the tool surface drifted from what agents are told exists, or agents keep attempting calls the authority layer refuses — working as recorded, never a hidden error count.`,
    '',
    EVIDENCE,
    '',
    `Find why '${tool}' keeps failing: locate the tool's executor registration and dispatch (the agent loop's toolExecutors/toolSafety maps in src/core/run/agent-loop.ts and the engine's tool surface in src/core/run/), check whether the failures cluster on one agent, one repo or one argument shape (the journal rows carry agent/model/repo attribution — 'phm metrics' rollups and the journal tail itself show the same evidence), and whether ok:false rows are executor exceptions (a real bug), unavailable-tool calls (agents attempting tools that do not exist — a prompt or catalog gap), or authority refusals (a policy the agent should stop attempting — a routing or capability gap). If the failures were a transient burst the window has since absorbed, deliberate refusals the fleet intends, or pinned ops machinery — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function toolItem(cell: ToolCalledCell, fold: ToolCalledFold, invalidRows: number, truncated: boolean, windowDays: number, repo: string): CloudBacklogItem {
  const share = cell.calls > 0 ? Math.round((cell.failures / cell.calls) * 100) : 0;
  const title = `Tool '${fieldText(cell.tool, 80)}' keeps failing (${cell.failures} of ${cell.calls} calls, ${share}%)`;
  return {
    id: `tool-called-${sha(`tool:${cell.tool}`)}`,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt: toolPrompt(cell, fold, invalidRows, truncated, windowDays),
    area: 'agent-tools',
    priority: 2,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

/**
 * Backlog items for agent tool-call telemetry's recurring failure
 * evidence. Total: a withheld journal read, another repository, or any
 * unexpected failure yields no items rather than throwing into discovery
 * — journal health and corruption are the sibling quality feed's items,
 * not this one's.
 */
export async function toolCalledBacklogItems(opts: ToolCalledItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const journalPath = opts.journalPath ?? join(ashlrHome(), 'metrics', 'events.jsonl');
    const journal = opts.journal !== undefined
      ? opts.journal
      : await readLedgerTail(journalPath, TELEMETRY_JOURNAL_MAX_BYTES).catch((): LedgerTailRead => ({ state: 'unreadable' }));
    if (journal.state !== 'read') return [];

    const { events, invalidRows } = parseTelemetryQualityText(journal.text);
    const fold = foldToolCalledEvents(events, {
      nowMs: (opts.now ?? new Date()).getTime(),
      windowMs: opts.windowMs,
    });

    const items: CloudBacklogItem[] = [];
    const limit = Math.max(1, Math.min(opts.limit ?? TOOL_CALLED_BACKLOG_MAX_ITEMS, TOOL_CALLED_ITEM_HARD_MAX));
    const windowDays = Math.round((opts.windowMs ?? TOOL_CALLED_WINDOW_MS) / 86_400_000);
    for (const cell of fold.cells.slice(0, limit)) {
      items.push(toolItem(cell, fold, invalidRows, journal.truncated, windowDays, repo));
    }
    return items;
  } catch {
    return [];
  }
}
