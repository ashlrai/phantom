/**
 * Automations trigger poll-failure streaks → self-improvement backlog
 * items.
 *
 * Every enabled automation's trigger check ends inside collectEvents
 * (src/core/automations/engine.ts) with cursor.lastError assigned — a
 * github-issues/ci-red poll folding per-repo errors, an hourly watch
 * probe, a schedule occurrence's empty-grant check, a broken rrule, or
 * the tick's own thrown-check fallback ('The trigger check failed; it
 * will retry.'). Each completed check now also folds its outcome into
 * the cursor's pollErrorStreak/pollErrorSince (notePollOutcome): a
 * consecutive count of checks that ended in error plus the ISO time the
 * current streak began. The cursor persists inside
 * <ashlr home>/automations/state.json (AutomationStateV1 — store.ts
 * validCursor/emptyCursor), beside the definitions in automations.json
 * that say which automations exist, which are enabled, which trigger
 * kind they run and which repos they cover.
 *
 * Until now lastError was a point-in-time field: automationStats
 * exposes it to the Verse automations API as one sentence, and nothing
 * folded the recurrence. An automation whose GitHub polls kept failing
 * (dead credential, a repo the token cannot see, a rate limit), whose
 * watch probe kept erroring or whose schedule kept throwing produced
 * no firings — so the firing journal the sibling automationBacklogItems
 * folds stayed silent and the broken trigger never became work.
 *
 * automationPollBacklogItems carries the cursors into discoverBacklog,
 * so `phm improve discover` and the scheduler's autoDiscover queue a
 * persistently failing trigger exactly like the sibling fleet-evidence
 * feeds beside it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only, and the writer's own readers judge validity. Both
 *    documents are read through readAutomations/readAutomationState —
 *    the exact calls the engine makes — so the fold sees precisely the
 *    definitions and cursors the engine sees: entries that fail
 *    normaliseAutomation/validCursor are dropped by the same contract,
 *    never re-guessed here. A missing or mangled file reads as the
 *    store's empty state (the engine rebuilds cursors the same way) and
 *    yields no items; definitions that fail validation are counted and
 *    stated in the prompt, never silently folded.
 *  - Snapshot semantics, stated as such. This is a state document, not
 *    a journal: there is no window and no per-check history, so items
 *    assert present-tense conditions — "as of this read" — re-emitted
 *    while the streak stands. Counts are the cursor's own recorded
 *    fields quoted exactly; pollErrorSince supplies the streak's start
 *    and an unparseable or absent stamp reports the start as unknown,
 *    never zero.
 *  - Recurring means consecutive failed checks: a cell emits only when
 *    an enabled automation's cursor records lastError plus a
 *    pollErrorStreak of at least AUTOMATION_POLL_MIN_STREAK — three
 *    consecutive trigger checks ended in error. One failed poll is a
 *    transient; a streak is a trigger that keeps failing. Push
 *    triggers (webhook, telegram) never poll and schedule/watch paths
 *    that never ran a check leave the streak untouched, so only the
 *    four polling kinds can hold a live streak — and only those kinds
 *    emit.
 *  - The two deliberate empty-grant sentences never emit: 'No repos to
 *    check/run on — the standing grant lists none.' is the fleet-wide
 *    state every `['*']` automation shares when the grant lists no
 *    repos — a global hold, not one automation's defect (the sibling
 *    feed's KILL/no-grant exclusion, applied to the cursor's own
 *    vocabulary).
 *  - Repo attribution is the definition's own scope: an automation
 *    whose repos name the target owner/name (case-insensitive) covers
 *    it; `['*']` covers every repo in the standing grant, so it emits
 *    for any target with the grant scope stated verbatim in the prompt
 *    — the item is evidence the trigger itself is broken install-wide,
 *    and whether the grant's current stage includes the target is the
 *    investigating session's check, not a guess made here. Automations
 *    covering only other repos, disabled automations and orphaned
 *    cursors whose definition is gone never emit.
 *  - Dedup is downstream. The item id hashes the automation id only —
 *    never the streak, timestamps or error text — so a refresh
 *    re-derives the same id and appendUserBacklogItems adds only what
 *    is new; an automation whose checks recover simply resets its
 *    streak and stops re-adding.
 *  - Every emitted prompt keeps the evidence framing: the streak, the
 *    recorded error and every automation string are scrubbed, flattened
 *    and capped before they reach a prompt, and the brief names the
 *    state document, the engine paths and the usual no-change escape.
 */
import { createHash } from 'node:crypto';

import { triggerSummary } from '../automations/engine.js';
import { readAutomations, readAutomationState } from '../automations/store.js';
import {
  AUTOMATION_ALL_GRANT_REPOS,
  AUTOMATION_ID_PATTERN,
  AUTOMATION_POLL_NO_REPOS_ERROR,
  AUTOMATION_RUN_NO_REPOS_ERROR,
  type AutomationCursor,
  type AutomationTriggerKind,
  type AutomationV1,
} from '../automations/types.js';
import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; failing automations are bounded by AUTOMATION_LIMITS.maxAutomations (50). */
export const AUTOMATION_POLL_BACKLOG_MAX_ITEMS = 8;
const AUTOMATION_POLL_ITEM_HARD_MAX = 25;
/** Consecutive failed trigger checks before a cursor's streak counts as recurring. */
export const AUTOMATION_POLL_MIN_STREAK = 3;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Recorded strings are unbounded text; flatten, scrub and cap before use. */
const FIELD_MAX = 200;
/** Trigger kinds that run trigger checks — webhook/telegram never poll, so they can never hold a live streak. */
const POLLING_KINDS = new Set<AutomationTriggerKind>(['github-issues', 'ci-red', 'watch', 'schedule']);
/** The two fleet-wide empty-grant sentences the cursor can record — deliberate holds, never per-automation evidence. */
const GLOBAL_HOLD_ERRORS = new Set([AUTOMATION_POLL_NO_REPOS_ERROR, AUTOMATION_RUN_NO_REPOS_ERROR]);
/** Repo names quoted inside one prompt before the rest collapse to a count. */
const MAX_PROMPT_REPOS = 8;

/** One enabled automation whose cursor records a failing streak inside the target's repo scope. */
export interface AutomationPollCell {
  automationId: string;
  /** The definition's display name, scrubbed and capped. */
  name: string;
  triggerKind: AutomationTriggerKind;
  /** The writer's own human sentence for the trigger (triggerSummary). */
  triggerSummary: string;
  /** The automation's lane. */
  lane: string;
  /** Repo scope as recorded: explicit owner/name list, or ['*'] for the whole standing grant. */
  repos: string[];
  /** Total repos the definition lists (repos is capped for the prompt). */
  repoCount: number;
  /** Consecutive failed trigger checks the cursor records. */
  streak: number;
  /** ISO time the current streak began, or null when the cursor carries none. */
  since: string | null;
  /** ms epoch the streak began parsed from `since`; null when absent or unparseable. */
  sinceMs: number | null;
  /** The cursor's recorded lastError, scrubbed and capped. */
  lastError: string;
  /** ISO of the last completed check, or null. */
  lastPolledAt: string | null;
}

export interface AutomationPollItemsOptions {
  /** Backlog target in owner/name form; cells emit only for automations covering it. */
  repo: string;
  /** Evaluation clock (default: now); anchors the quoted streak age. */
  now?: Date;
  /** Most items one call emits (default AUTOMATION_POLL_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
}

/** Recorded text is unbounded; scrub secrets, flatten to one line and cap. */
function fieldText(value: string, max = FIELD_MAX): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

function ageText(ageMs: number | null): string {
  if (ageMs === null || !Number.isFinite(ageMs) || ageMs < 0) return 'an unknown span';
  if (ageMs < 60_000) return 'under a minute';
  const minutes = Math.round(ageMs / 60_000);
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'}`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    const rest = minutes % 60;
    return rest === 0 ? `${hours} hour${hours === 1 ? '' : 's'}` : `${hours}h ${rest}m`;
  }
  const days = (ageMs / (24 * 60 * 60_000)).toFixed(1);
  return `${days} day${days === '1.0' ? '' : 's'}`;
}

/**
 * Pure: fold the store's validated definitions and cursors into one cell
 * per enabled automation whose trigger checks are failing at the
 * recurring bar and whose repo scope covers opts.repo. Definitions that
 * fail the store's own validation never reach this fold — the reader
 * drops them exactly as the engine does.
 */
export function foldAutomationPollCells(
  automations: readonly AutomationV1[],
  cursors: Record<string, AutomationCursor>,
  opts: { repo: string },
): AutomationPollCell[] {
  const targetRepo = opts.repo.trim().toLowerCase();
  if (targetRepo === '') return [];
  const byId = new Map(automations.map((a) => [a.id, a]));
  const cells: AutomationPollCell[] = [];
  for (const [automationId, cursor] of Object.entries(cursors)) {
    if (!AUTOMATION_ID_PATTERN.test(automationId)) continue;
    const automation = byId.get(automationId);
    if (automation === undefined || !automation.enabled) continue;
    if (!POLLING_KINDS.has(automation.trigger.kind)) continue;
    const lastError = typeof cursor.lastError === 'string' ? cursor.lastError : null;
    if (lastError === null || GLOBAL_HOLD_ERRORS.has(lastError)) continue;
    const streak = typeof cursor.pollErrorStreak === 'number' && Number.isSafeInteger(cursor.pollErrorStreak)
      ? cursor.pollErrorStreak
      : 0;
    if (streak < AUTOMATION_POLL_MIN_STREAK) continue;
    const covers = automation.repos[0] === AUTOMATION_ALL_GRANT_REPOS
      || automation.repos.some((r) => r.toLowerCase() === targetRepo);
    if (!covers) continue;
    const sinceMs = typeof cursor.pollErrorSince === 'string' ? Date.parse(cursor.pollErrorSince) : NaN;
    cells.push({
      automationId,
      name: fieldText(automation.name) || automationId,
      triggerKind: automation.trigger.kind,
      triggerSummary: fieldText(triggerSummary(automation), 240),
      lane: automation.lane,
      repos: automation.repos.slice(0, MAX_PROMPT_REPOS).map((r) => fieldText(r, 120)),
      repoCount: automation.repos.length,
      streak,
      since: typeof cursor.pollErrorSince === 'string' ? cursor.pollErrorSince : null,
      sinceMs: Number.isFinite(sinceMs) ? sinceMs : null,
      lastError: fieldText(lastError),
      lastPolledAt: typeof cursor.lastPolledAt === 'string' ? cursor.lastPolledAt : null,
    });
  }
  return cells.sort((a, b) => b.streak - a.streak || a.automationId.localeCompare(b.automationId));
}

const EVIDENCE = 'The evidence is <ashlr home>/automations/state.json and automations.json — AutomationStateV1 cursors and AutomationV1 definitions under $ASHLR_HOME or ~/.ashlr (ashlrHome in src/core/cloud/store.ts), read through the store\'s own readAutomationState/readAutomations (src/core/automations/store.ts), the same validation the engine runs. In src/core/automations/engine.ts collectEvents assigns cursor.lastError at the end of every completed trigger check — the github-issues/ci-red per-repo polls (pollIssues/pollRedBranch in github.ts over the gh client), the hourly watch probe, the schedule occurrence and the tick\'s thrown-check fallback — and notePollOutcome folds each outcome into pollErrorStreak/pollErrorSince. automationStats exposes only the point-in-time lastError to the Verse automations API; until this feed nothing folded the streak.';

const NO_CHANGE = 'If the automation has since recovered (the streak reset on the next successful check), was disabled or retuned, the recorded error was a transient GitHub or grant state that has passed, the cause is ops-side state this repo does not own (gh auth on the host, repo permissions, GitHub availability, pinned machinery under contrib/mac and ~/.ashlr-runs/bin), or the automation was deleted — report no-change and name the evidence.';

const OWNERSHIP = 'What this repository owns: the trigger checks and their error recording (engine.ts collectEvents, notePollOutcome, pollDue), the cursor schema and its persistence contract (types.ts AutomationCursor, store.ts validCursor/emptyCursor/mutateAutomationState), the poll implementations (github.ts pollIssues/pollRedBranch), the rrule handling (rrule.ts) and the automation definitions\' validation (validate.ts). What it does not own: the gh credential and GitHub-side repo visibility, the standing grant\'s contents, and Security-pinned ops machinery.';

function reposText(cell: AutomationPollCell): string {
  if (cell.repos[0] === AUTOMATION_ALL_GRANT_REPOS) return "'*' (every repo in the standing grant)";
  const more = cell.repoCount > cell.repos.length ? ` … +${cell.repoCount - cell.repos.length} more` : '';
  return `${cell.repos.join(', ')}${more}`;
}

function sinceText(cell: AutomationPollCell, nowMs: number): string {
  if (cell.since === null || cell.sinceMs === null) return 'The cursor carries no parseable streak-start stamp';
  return `Failing since ${cell.since} (${ageText(nowMs - cell.sinceMs)} as of this read)`;
}

function lastPollText(cell: AutomationPollCell): string {
  return cell.lastPolledAt === null ? 'no completed check is recorded' : `last completed check ${cell.lastPolledAt}`;
}

function kindHint(cell: AutomationPollCell): string {
  switch (cell.triggerKind) {
    case 'github-issues':
    case 'ci-red':
      return 'the poll path is pollIssues/pollRedBranch in src/core/automations/github.ts over the engine\'s gh client — check whether the recorded error names a repo the token cannot see (404), a rate limit or revoked credential, a since/etag cursor the API now rejects, or per-repo errors that only started after a trigger retune; the automation\'s own pollMinutes/labels/query/branch live in automations.json';
    case 'watch':
      return 'the probe is the automation\'s fixed `gh pr|issue view … --json state,…` command scoped to its repos — check whether the recorded error is the hourly probe failing (gh auth, repo scope, a JSON shape the parser rejects) or the watch condition path no longer matching the API fields; watch probes also fail closed when the repo falls outside the standing grant';
    case 'schedule':
      return 'a schedule records an error only when its rrule no longer parses or a thrown check lands — check automations.json\'s rrule against parseRrule/nextOccurrence in rrule.ts and whether the definition predates a validator change; the empty-grant sentence is excluded from this feed, so a live streak here is the rrule or a thrown check';
    default:
      return 'check the trigger kind\'s check path in engine.ts collectEvents';
  }
}

function pollPrompt(cell: AutomationPollCell, nowMs: number, invalidDefinitions: number): string {
  const coverage = invalidDefinitions > 0
    ? ` ${invalidDefinitions} stored definition(s) failed validation and were skipped — the same entries the engine drops.`
    : '';
  return [
    `Phantom's automation '${cell.name}' (${cell.automationId}) keeps failing its trigger checks — ${cell.streak} consecutive failed checks as of this read, the self-improvement work this backlog exists for.`,
    '',
    `The automations engine's cursor records the failure: trigger '${cell.triggerKind}' (${cell.triggerSummary}), lane '${cell.lane}', repos ${reposText(cell)}. Latest recorded error: "${cell.lastError}". ${sinceText(cell, nowMs)}; ${lastPollText(cell)}.${coverage}`,
    '',
    EVIDENCE,
    '',
    `Find why the trigger keeps failing: ${kindHint(cell)}. The engine, triggers, cursor store, rrule and validation are this repository's own; gh credentials, GitHub-side repo visibility, the standing grant's contents and pinned ops machinery are not.`,
    '',
    `Decide whether the pattern is an automation definition this repo's templates or validation should catch, a trigger-implementation bug, a credential or grant problem only ops can clear, or a transient that has already passed — and fix what lives here. ${OWNERSHIP} ${NO_CHANGE}`,
  ].join('\n');
}

function pollItem(cell: AutomationPollCell, repo: string, nowMs: number, invalidDefinitions: number): CloudBacklogItem {
  return {
    id: `automation-poll-${createHash('sha256').update(`automation-poll:${cell.automationId}`).digest('hex').slice(0, 16)}`,
    title: `Automation ${cell.automationId} keeps failing its trigger checks`.slice(0, MAX_TITLE_CHARS),
    prompt: pollPrompt(cell, nowMs, invalidDefinitions),
    area: 'automations',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for enabled automations whose trigger checks are failing
 * at the recurring streak bar. Total: another repository, an invalid
 * repo target, a failed store read or any internal error yields no items
 * rather than throwing into discovery.
 */
export async function automationPollBacklogItems(opts: AutomationPollItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || !CLOUD_REPO_PATTERN.test(repo)) return [];
    const nowMs = (opts.now ?? new Date()).getTime();
    if (!Number.isFinite(nowMs)) return [];
    const [definitions, state] = await Promise.all([readAutomations(), readAutomationState()]);
    const cells = foldAutomationPollCells(definitions.automations, state.cursors, { repo });
    if (cells.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? AUTOMATION_POLL_BACKLOG_MAX_ITEMS, AUTOMATION_POLL_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => pollItem(cell, repo, nowMs, definitions.invalid));
  } catch {
    return [];
  }
}
