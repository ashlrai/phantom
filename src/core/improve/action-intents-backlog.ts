/**
 * Fleet action-intent journal recurring proposals → self-improvement
 * backlog items.
 *
 * `phm fleet act <pause|resume|kill|reassign|set-slot|vision-edit>
 * --dry-run [--path <target>]` (src/cli/fleet-act.ts) is the operator
 * surface for proposing a fleet action. Every successful call runs
 * recordFleetAction (src/core/fleet/action-intent.ts), which appends
 * one versioned intent — {v:1, id, at, verb, target, dryRun:true,
 * status:'intent'} — to ~/.ashlr/router-queue/actions.jsonl under the
 * same private-file discipline the router-queue store uses (O_NOFOLLOW,
 * 0600, single-link, owner-only). The record is explicitly a proposal:
 * dryRun is required, the module never applies anything, and the docs
 * state no executor consumes these intents automatically.
 *
 * Until now the journal had NO reader at all — not even a status
 * surface. Every intent ever recorded sits in the file forever with
 * status 'intent', so an operator or agent that kept proposing kills,
 * pauses, reassignments or vision edits left no recurring evidence:
 * the proposals themselves are the fleet's own report that the
 * autonomous machinery needed manual intervention it could not
 * perform, and nothing carried that signal into work.
 *
 * actionIntentsBacklogItems carries the journal into discoverBacklog,
 * so `phm improve discover` and the scheduler's autoDiscover queue it
 * exactly like the sibling fleet-evidence sources beside it. Two
 * evidence kinds cover the recurrence:
 *
 *   - a per-verb cell: one verb's intents reach
 *     FLEET_ACT_MIN_INTENTS inside the window across
 *     FLEET_ACT_MIN_DAYS distinct UTC days — kills recurring means
 *     jobs or processes that keep needing termination proposals,
 *     pauses recurring means lanes or jobs kept needing suspension,
 *     and so on;
 *   - a volume cell: the whole journal's intents reach
 *     FLEET_ACT_VOLUME_MIN_INTENTS across
 *     FLEET_ACT_VOLUME_MIN_DAYS distinct UTC days on their own
 *     stricter bar — the journal-wide churn signal, emitted whether
 *     or not a single verb also recurs.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once through
 *    readPrivateFileTailCapped's bounded no-follow tail (the same
 *    private-file read the sibling router-queue fold uses for
 *    read-diffs.jsonl); nothing is written and no network is touched.
 *    A missing, non-file, symlinked or unreadable journal yields no
 *    items — intents off and intents healthy look identical to an
 *    absent file, and both correctly emit nothing.
 *  - Rows count only under the contract recordFleetAction emits: v:1,
 *    a randomUUID-shaped id, an ISO-parseable `at`, a verb inside the
 *    writer's six-verb vocabulary, dryRun === true, status ===
 *    'intent', and a target that is absolute and confined to the
 *    writer's own two roots — <home>/.ashlr/router-queue or
 *    <home>/.ashlr/vision/leader, the same `within` check the writer
 *    applies. Anything less is skipped and counted, never guessed —
 *    unknown stays unknown.
 *  - Proposals are not outcomes. Every row records that someone ran
 *    the command, never that the action was needed, approved or
 *    applied — the writer cannot apply anything. A burst can be one
 *    operator exploring the CLI or an agent probing; the item asks
 *    the fixer to weigh the journal against the fleet's own outcome
 *    evidence before changing anything, and the prompt says so.
 *  - Recurring means recorded across days: a cell emits only inside
 *    the 7-day window (the sibling fleet-evidence convention) with
 *    the usual five-minute future-skew ceiling, and only when its
 *    intents span the distinct-UTC-day bar — one session of
 *    experimentation stays quiet.
 *  - Fleet machinery only. The journal describes this install's
 *    operator surface and carries no repository column, so items emit
 *    only when the backlog target's repository name is 'phantom',
 *    the same last-segment rule the sibling fleet-evidence sources
 *    apply.
 *  - Targets are normalized, never emitted raw: the writer confines
 *    them to two roots under the home directory, and the fold
 *    re-labels each as 'router-queue[/<rel>]' or
 *    'vision/leader[/<rel>]' — relative paths scrubbed, flattened and
 *    capped — so a prompt never prints an absolute home path.
 *  - Truncation is stated, never hidden: when the bounded tail cuts
 *    older rows, every prompt says the counts are a lower bound.
 *  - Dedup is downstream: item ids name the cell identity — the verb,
 *    or the volume cell — never the counts or timestamps, so a
 *    refresh re-derives the same ids and appendUserBacklogItems adds
 *    only what is new; a cell whose recurrence resolves simply stops
 *    re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readPrivateFileTailCapped } from '../verse/preferences.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; the six-verb vocabulary plus the volume cell stays well under this. */
export const FLEET_ACT_MAX_ITEMS = 8;
const FLEET_ACT_ITEM_HARD_MAX = 16;
/** Evidence window: the sibling fleet-evidence convention, in milliseconds because the journal stamps ISO `at`. */
export const FLEET_ACT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Bounded tail of the append-only journal — ~1 MiB covers thousands of intents, far past plausible manual volume. */
export const FLEET_ACT_TAIL_BYTES = 1024 * 1024;
/** Future-skew allowance on row timestamps, the sibling folds' convention. */
const FLEET_ACT_FUTURE_SKEW_MS = 300_000;
/** Intents one verb needs inside the window before its proposals read as recurring. */
export const FLEET_ACT_MIN_INTENTS = 3;
/** Distinct UTC days a verb's intents must span — recurring means recorded across days. */
export const FLEET_ACT_MIN_DAYS = 2;
/** Total intents the journal needs before diffuse cross-verb churn reads as recurring. */
export const FLEET_ACT_VOLUME_MIN_INTENTS = 5;
/** Distinct UTC days the volume cell must span — stricter than a single verb's bar. */
export const FLEET_ACT_VOLUME_MIN_DAYS = 3;
/** The writer's verb vocabulary, restated from action-intent.ts VERBS — the row carries no schema marker beyond v:1. */
const FLEET_ACT_VERBS = ['pause', 'resume', 'kill', 'reassign', 'set-slot', 'vision-edit'] as const;
type FleetActVerb = (typeof FLEET_ACT_VERBS)[number];
const FLEET_ACT_VERB_SET: ReadonlySet<string> = new Set(FLEET_ACT_VERBS);
/** randomUUID() shape — the only id recordFleetAction emits. */
const FLEET_ACT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The fleet's own repository label: journal evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Normalized target labels quoted inside one prompt before the rest is summarized. */
const MAX_PROMPT_TARGETS = 3;
/** Relative target path cap inside a normalized label. */
const MAX_TARGET_REL_CHARS = 80;
/** Distinct UTC days quoted inside one prompt before the rest is summarized. */
const MAX_PROMPT_DAYS = 4;

export interface ActionIntentsItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Home the writer resolves its two confinement roots from (default: os.homedir()). */
  homeDir?: string;
  /** Queue directory override (default: <homeDir>/.ashlr/router-queue — the writer's own root). */
  queueDir?: string;
  /** Journal override (default: <queueDir>/actions.jsonl). */
  journalPath?: string;
  /** Evidence window in milliseconds (default FLEET_ACT_WINDOW_MS). */
  windowMs?: number;
  /** Most items one call emits (default FLEET_ACT_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

/** Journal-recorded strings are unbounded text; flatten, scrub and cap before use. */
function fieldText(value: string, max: number): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/**
 * The writer's own confinement check (action-intent.ts `within`): the
 * target must resolve inside one of the two roots, with '..' and
 * absolute-relative escapes refused exactly as the writer refuses
 * them. The row carries the already-resolved absolute path.
 */
function within(root: string, path: string): boolean {
  const part = relative(root, path);
  return part !== '..' && !part.startsWith(`..${sep}`) && !isAbsolute(part);
}

/** Which writer root a contract-valid target sits under, or null. */
function targetRoot(target: string, queueRoot: string, leaderRoot: string): 'queue' | 'leader' | null {
  if (within(queueRoot, target)) return 'queue';
  if (within(leaderRoot, target)) return 'leader';
  return null;
}

/**
 * Display label for a confined target: the root's stable name plus the
 * scrubbed, capped relative path — never the absolute home path. A
 * target equal to the root itself labels as the bare root name.
 */
function targetLabel(target: string, root: 'queue' | 'leader', queueRoot: string, leaderRoot: string): string {
  const base = root === 'queue' ? queueRoot : leaderRoot;
  const name = root === 'queue' ? 'router-queue' : 'vision/leader';
  const rel = relative(base, target);
  if (rel === '') return name;
  const clean = fieldText(rel.split(sep).join('/'), MAX_TARGET_REL_CHARS);
  return clean === '' ? name : `${name}/${clean}`;
}

// ---------------------------------------------------------------------------
// Fold — one pass over the journal tail
// ---------------------------------------------------------------------------

/** Per-verb in-window proposal evidence. */
interface VerbCell {
  verb: FleetActVerb;
  intents: number;
  days: Set<string>;
  /** Normalized target label → intent count, for prompt context. */
  targets: Map<string, number>;
  firstMs: number | null;
  lastMs: number | null;
}

export interface ActionIntentsFold {
  /** Valid in-window intent rows (rows that passed the producer contract). */
  records: number;
  /** Retained-tail lines that failed JSON parse or the producer contract. */
  invalidRows: number;
  /** Per-verb aggregates inside the window, keyed by verb. */
  verbs: Map<FleetActVerb, VerbCell>;
  /** Every valid in-window intent's UTC day, for the volume cell. */
  days: Set<string>;
}

const bumpTarget = (cell: VerbCell, label: string): void => {
  cell.targets.set(label, (cell.targets.get(label) ?? 0) + 1);
};

/**
 * Pure: fold one journal tail into per-verb proposal cells. Rows
 * outside the window, malformed JSON, off-contract envelopes (v, id,
 * at, verb, target confinement, dryRun, status) are skipped — out-of-
 * window rows silently, contract failures into invalidRows. `at` must
 * parse to a non-negative finite instant; the future-skew ceiling is
 * the sibling folds' convention.
 */
export function foldActionJournal(
  text: string,
  nowMs: number,
  windowMs: number,
  roots: { queueRoot: string; leaderRoot: string },
): ActionIntentsFold {
  const fold: ActionIntentsFold = { records: 0, invalidRows: 0, verbs: new Map(), days: new Set() };
  const since = nowMs - windowMs;
  const until = nowMs + FLEET_ACT_FUTURE_SKEW_MS;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    let row: unknown;
    try { row = JSON.parse(trimmed); } catch { fold.invalidRows += 1; continue; }
    if (!isRecord(row) || row['v'] !== 1 ||
        typeof row['id'] !== 'string' || !FLEET_ACT_ID_RE.test(row['id']) ||
        typeof row['verb'] !== 'string' || !FLEET_ACT_VERB_SET.has(row['verb']) ||
        typeof row['target'] !== 'string' || row['target'] === '' || row['target'].length > 4096 ||
        !isAbsolute(row['target']) ||
        row['dryRun'] !== true || row['status'] !== 'intent' ||
        typeof row['at'] !== 'string') {
      fold.invalidRows += 1;
      continue;
    }
    // Confinement is part of the writer's contract — recordFleetAction
    // refuses out-of-scope targets — so it validates before the window
    // filter like every other contract field.
    const confined = targetRoot(row['target'], roots.queueRoot, roots.leaderRoot);
    if (confined === null) {
      fold.invalidRows += 1;
      continue;
    }
    const atMs = Date.parse(row['at']);
    if (!Number.isFinite(atMs) || atMs < 0) {
      fold.invalidRows += 1;
      continue;
    }
    if (atMs < since || atMs > until) continue;
    fold.records += 1;
    const day = dayOf(atMs);
    fold.days.add(day);
    const verb = row['verb'] as FleetActVerb;
    let cell = fold.verbs.get(verb);
    if (cell === undefined) {
      cell = { verb, intents: 0, days: new Set(), targets: new Map(), firstMs: null, lastMs: null };
      fold.verbs.set(verb, cell);
    }
    cell.intents += 1;
    cell.days.add(day);
    bumpTarget(cell, targetLabel(row['target'], confined, roots.queueRoot, roots.leaderRoot));
    cell.firstMs = cell.firstMs === null ? atMs : Math.min(cell.firstMs, atMs);
    cell.lastMs = cell.lastMs === null ? atMs : Math.max(cell.lastMs, atMs);
  }
  return fold;
}

// ---------------------------------------------------------------------------
// Cells — recurring evidence only
// ---------------------------------------------------------------------------

export interface ActionIntentCell {
  kind: 'verb' | 'volume';
  /** The verb for kind 'verb'; null for the cross-verb volume cell. */
  verb: FleetActVerb | null;
  /** In-window intents the cell covers (one verb's, or the journal's total). */
  intents: number;
  /** Distinct UTC days inside the window. */
  days: string[];
  firstSeen: string | null;
  lastSeen: string | null;
  /** Top normalized targets by intent count, for prompt context. */
  targets: { label: string; intents: number }[];
  /** Verbs seen across the whole journal, for the volume cell's prompt. */
  verbsSeen: FleetActVerb[];
  lowerBound: boolean;
}

const isoOrNull = (ms: number | null): string | null => ms === null ? null : new Date(ms).toISOString();

const daysText = (days: readonly string[]): string => {
  const shown = days.slice(0, MAX_PROMPT_DAYS).join(', ');
  return days.length > MAX_PROMPT_DAYS ? `${shown} (+${days.length - MAX_PROMPT_DAYS} more)` : shown;
};

const boundNote = (lowerBound: boolean): string =>
  lowerBound ? ' The journal tail was truncated at the bounded read, so these counts cover only the retained window — a lower bound, not the full window.' : '';

const topTargets = (targets: ReadonlyMap<string, number>, cap: number): { label: string; intents: number }[] =>
  [...targets.entries()]
    .map(([label, intents]) => ({ label, intents }))
    .sort((a, b) => b.intents - a.intents || a.label.localeCompare(b.label))
    .slice(0, cap);

/**
 * Pure: the recurring cells the fold justifies. A verb cell emits only
 * while its intents reach FLEET_ACT_MIN_INTENTS across
 * FLEET_ACT_MIN_DAYS distinct UTC days; the volume cell emits only at
 * FLEET_ACT_VOLUME_MIN_INTENTS across FLEET_ACT_VOLUME_MIN_DAYS days.
 * Sorted by intents, then kind/verb — deterministic across refreshes.
 */
export function actionIntentCells(fold: ActionIntentsFold, lowerBound = false): ActionIntentCell[] {
  const cells: ActionIntentCell[] = [];
  const verbsSeen = [...fold.verbs.keys()].sort();
  for (const cell of fold.verbs.values()) {
    if (cell.intents < FLEET_ACT_MIN_INTENTS || cell.days.size < FLEET_ACT_MIN_DAYS) continue;
    cells.push({
      kind: 'verb', verb: cell.verb, intents: cell.intents,
      days: [...cell.days].sort(),
      firstSeen: isoOrNull(cell.firstMs), lastSeen: isoOrNull(cell.lastMs),
      targets: topTargets(cell.targets, MAX_PROMPT_TARGETS),
      verbsSeen, lowerBound,
    });
  }
  if (fold.records >= FLEET_ACT_VOLUME_MIN_INTENTS && fold.days.size >= FLEET_ACT_VOLUME_MIN_DAYS) {
    // The volume cell aggregates every verb's targets so its prompt can
    // name where the churn concentrates without a second fold pass.
    const merged = new Map<string, number>();
    let firstMs: number | null = null;
    let lastMs: number | null = null;
    for (const cell of fold.verbs.values()) {
      for (const [label, count] of cell.targets) merged.set(label, (merged.get(label) ?? 0) + count);
      if (cell.firstMs !== null) firstMs = firstMs === null ? cell.firstMs : Math.min(firstMs, cell.firstMs);
      if (cell.lastMs !== null) lastMs = lastMs === null ? cell.lastMs : Math.max(lastMs, cell.lastMs);
    }
    cells.push({
      kind: 'volume', verb: null, intents: fold.records,
      days: [...fold.days].sort(),
      firstSeen: isoOrNull(firstMs), lastSeen: isoOrNull(lastMs),
      targets: topTargets(merged, MAX_PROMPT_TARGETS),
      verbsSeen, lowerBound,
    });
  }
  return cells.sort((a, b) => b.intents - a.intents ||
    (a.verb ?? '').localeCompare(b.verb ?? '') || a.kind.localeCompare(b.kind));
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is actions.jsonl inside the router-queue store (~/.ashlr/router-queue/actions.jsonl): `phm fleet act <pause|resume|kill|reassign|set-slot|vision-edit> --dry-run [--path <target>]` runs recordFleetAction (src/core/fleet/action-intent.ts), which appends one {v:1, id, at, verb, target, dryRun:true, status:\'intent\'} row per call under the store\'s private-file contract. Every row is a proposal only — the command cannot apply anything and no executor consumes the intents — so the journal records that someone judged a fleet action worth proposing, never that it was needed or taken. Until this feed the file had no reader at all: the intents accumulated with no surface reporting them.';

const NO_CHANGE = 'If the window has rolled forward, the intents were one operator or agent exploring the command rather than recurring pressure, the underlying condition already resolved (the stuck job finished, the lane stabilized, the vision edit landed), the proposals target a retired lane or a since-removed job, or this checkout is not the fleet repository the journal describes — report no-change and name the evidence.';

/** Per-verb "what recurring proposals of this kind point at" guidance. */
const VERB_GUIDANCE: Record<FleetActVerb, string> = {
  kill: 'recurring kill proposals point at jobs, sessions or processes that keep needing termination — cross-check the stuck-job, stray-stop, lost-launch and dispatchd-health evidence (metrics/jobs.jsonl finish rows, queue job-control and job-stops journals) for whatever keeps surviving or reappearing',
  pause: 'recurring pause proposals point at lanes, jobs or windows that keep needing suspension — cross-check lane stability, rate-limit and resource-pause evidence (usage readings, fleet capacity history, work-market posture) for whatever keeps needing to be stopped',
  resume: 'resume proposals usually pair with pauses — recurring resumes without matching pauses may mean the pause side never lands, so check whether paused state is being recorded and honored where the fleet reads it',
  reassign: 'recurring reassign proposals point at work that keeps needing a different seat — cross-check seat outcome learning, lane yield and work-market routing hints (metrics/work-market.jsonl, route decisions) for whichever seat or lane the work bounces away from',
  'set-slot': 'recurring set-slot proposals point at concurrency caps being adjusted by hand — cross-check capacity history, lane targets and the work-market slot hints for a cap the configuration keeps getting wrong',
  'vision-edit': 'recurring vision-edit proposals point at the leader vision under ~/.ashlr/vision/leader being retargeted — check whether the edits belong in versioned config or a different surface, and whether whatever keeps needing the edit is a symptom of a stale or wrong vision document',
};

const cellDays = (cell: ActionIntentCell): string =>
  `across ${cell.days.length} UTC day(s) (${daysText(cell.days)})`;

const targetsText = (cell: ActionIntentCell): string =>
  cell.targets.length === 0 ? 'no per-target detail survived the fold'
    : cell.targets.map((t) => `${t.label} (${t.intents})`).join(', ');

function verbPrompt(cell: ActionIntentCell & { verb: FleetActVerb }): string {
  const verb = cell.verb;
  return [
    `Phantom's fleet action-intent journal records recurring '${verb}' proposals — ${cell.intents} intents inside the 7-day window ${cellDays(cell)}, each a dry-run \`phm fleet act ${verb}\` call against this install's queue or leader-vision store.`,
    '',
    `First recorded ${cell.firstSeen ?? 'unknown'}, last ${cell.lastSeen ?? 'unknown'}. Proposals cluster on: ${targetsText(cell)}.${boundNote(cell.lowerBound)}`,
    '',
    `Every row is a proposal, not an outcome — nothing applies these intents, so the recurrence means someone kept judging this action worth proposing, not that it kept being needed or taken. ${VERB_GUIDANCE[verb]}.`,
    '',
    EVIDENCE,
    '',
    `Investigate whether the underlying condition is real and still live: if the journal shows the same verb proposed across days while the fleet's own outcome journals show the corresponding failures stopped, the pressure was transient — report no-change. If the condition persists (jobs still needing kills, lanes still needing pauses, caps still being hand-adjusted), fix the root cause the proposals were compensating for rather than the proposal path itself — the command working as designed is not the bug. ${NO_CHANGE}`,
  ].join('\n');
}

function volumePrompt(cell: ActionIntentCell): string {
  const verbs = cell.verbsSeen.map((v) => `'${v}'`).join(', ');
  return [
    `Phantom's fleet action-intent journal records recurring intervention proposals across verbs — ${cell.intents} intents inside the 7-day window ${cellDays(cell)} spanning ${verbs}, more than any single verb's own recurrence bar without one verb dominating.`,
    '',
    `First recorded ${cell.firstSeen ?? 'unknown'}, last ${cell.lastSeen ?? 'unknown'}. Proposals cluster on: ${targetsText(cell)}.${boundNote(cell.lowerBound)}`,
    '',
    `Every row is a proposal, not an outcome — nothing applies these intents, so the recurrence means someone kept judging fleet actions worth proposing, not that they kept being needed or taken. Diffuse cross-verb churn points at the fleet needing manual intervention the autonomous machinery does not provide — cross-check the outcome journals (metrics/jobs.jsonl, work-market, seat outcome learning) for the recurring conditions behind whichever verbs dominate the window.`,
    '',
    EVIDENCE,
    '',
    `Investigate which underlying conditions keep generating proposals: if the churn traces to one recurring failure mode (a flaky lane, a stuck job family, a misconfigured cap), fix that root cause. If the intents were exploratory or the conditions already resolved, report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function actionIntentItem(cell: ActionIntentCell, repo: string): CloudBacklogItem {
  const identity = cell.kind === 'verb' ? `verb:${cell.verb}` : 'volume';
  const title = cell.kind === 'verb'
    ? `Recurring '${cell.verb}' proposals in the fleet action-intent journal`.slice(0, MAX_TITLE_CHARS)
    : 'Recurring cross-verb proposals in the fleet action-intent journal'.slice(0, MAX_TITLE_CHARS);
  return {
    id: `fleet-act-${sha(identity)}`,
    title,
    prompt: cell.kind === 'verb' && cell.verb !== null ? verbPrompt(cell as ActionIntentCell & { verb: FleetActVerb }) : volumePrompt(cell),
    area: 'fleet-act',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the fleet action-intent journal's recurring
 * proposals. Total: a missing journal, another repository, a quiet
 * journal (no cell past its recurrence bars) or any read or fold
 * failure yields no items rather than throwing into discovery.
 */
export async function actionIntentsBacklogItems(opts: ActionIntentsItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    // The writer anchors both confinement roots at the home directory —
    // os.homedir(), never $ASHLR_HOME — so the reader resolves the same
    // way; queueDir/journalPath only relocate the file for tests.
    const queueRoot = join(home, '.ashlr', 'router-queue');
    const leaderRoot = join(home, '.ashlr', 'vision', 'leader');
    const queueDir = opts.queueDir ?? queueRoot;
    const path = opts.journalPath ?? join(queueDir, 'actions.jsonl');
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowMs = opts.windowMs ?? FLEET_ACT_WINDOW_MS;
    const tail = readPrivateFileTailCapped(path, FLEET_ACT_TAIL_BYTES);
    if (tail === null) return [];
    const fold = foldActionJournal(tail.text, nowMs, windowMs, { queueRoot, leaderRoot });
    if (fold.records === 0) return [];
    const cells = actionIntentCells(fold, tail.truncated);
    const limit = Math.max(1, Math.min(opts.limit ?? FLEET_ACT_MAX_ITEMS, FLEET_ACT_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => actionIntentItem(cell, repo));
  } catch {
    return [];
  }
}
