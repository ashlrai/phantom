/**
 * Main-guardian stuck fix pull requests → self-improvement backlog items.
 *
 * The ops-side main guardian (docs/main-guardian.md) enqueues a FIXUP-MAIN
 * repair whenever a merge leaves a fleet repo's default branch needing
 * attention, and the repair job publishes a fix pull request. The host
 * metrics ledger `<runs>/metrics/jobs.jsonl` (ASHLR_RUNS_DIR overrides
 * ~/.ashlr-runs) records each job's rows; `findStuckFixes`
 * (src/core/fleet/stuck-fixes.ts) is the pure fold behind `phm fleet
 * stuck-fixes` and `GET /api/verse/runs-history/stuck-fixes`: a FIXUP-MAIN
 * job is stuck when some row carries a PR url, no row gives it a terminal
 * MERGED or CLOSED state, and the newest dated PR row is older than
 * STUCK_FIX_MIN_AGE_MINUTES (20).
 *
 * Until now the fold's only readers were point-in-time or display
 * surfaces — the CLI report, the verse API endpoint and the console's
 * Fleet needs-you rows — reports someone had to open. A guardian fix PR
 * that published and then never reached a terminal verdict means the
 * merge path for repairs is stalling: auto-merge never engaging, CI
 * never concluding, the PR orphaned on a repo the fleet no longer
 * watches, or the job's finish rows stopped landing. Recurring stuck
 * repairs across days never became work.
 *
 * stuckFixesBacklogItems carries the same fold into discoverBacklog, so
 * `phm improve discover` and the scheduler's autoDiscover queue it
 * exactly like the sibling fleet-evidence sources beside it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. jobs.jsonl is read once through readLedgerTail's bounded
 *    no-follow tail; nothing is written and no network is touched. A
 *    missing or unreadable ledger yields no items.
 *  - The fold is the report's own. findStuckFixes applies the writer's
 *    dialect — job ids, PR urls, ts spellings, terminal phases — so the
 *    backlog counts exactly the rows `phm fleet stuck-fixes --json`
 *    would list; malformed lines are skipped inside it, never guessed.
 *  - Stuck is present-tense. The fold counts jobs with no terminal row
 *    at read time — a repair whose PR later merges stops being evidence
 *    and simply stops re-adding, matching the report's semantics.
 *  - Recurring means recorded: a repo cell emits only at
 *    STUCK_FIXES_MIN_JOBS distinct stuck jobs published across at least
 *    STUCK_FIXES_MIN_DAYS distinct UTC days, so one slow repair or one
 *    busy afternoon never queues a session.
 *  - Fleet machinery only: the ledger describes this install's repairs,
 *    so items emit only when the backlog target's repository name is the
 *    fleet's own — the same last-segment rule the sibling fleet-evidence
 *    feeds apply. Items key on the evidence repo the stuck PR targets
 *    (the job id or pull url names it), so repairs stalling on one repo
 *    never masquerade as another's.
 *  - Truncation is stated, never hidden: when the bounded tail cuts
 *    older rows every prompt says the counts are a lower bound.
 *  - Dedup is downstream: item ids hash the evidence repo identity —
 *    never the counts or timestamps — so a refresh re-derives the same
 *    id while the cell stays material and a recovered repo stops
 *    re-adding.
 */
import { createHash } from 'node:crypto';
import { join } from 'node:path';

import { ashlrHome, CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { findStuckFixes, STUCK_FIX_MIN_AGE_MINUTES, type StuckFixRow } from '../fleet/stuck-fixes.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; the evidence-repo set is bounded by fleet repo count. */
export const STUCK_FIXES_BACKLOG_MAX_ITEMS = 8;
const STUCK_FIXES_ITEM_HARD_MAX = 25;
/** Bounded tail of metrics/jobs.jsonl; past this the prompts say counts are lower bounds. */
const STUCK_FIXES_LEDGER_MAX_BYTES = 8 * 1024 * 1024;
/** Distinct stuck repairs one evidence repo needs before the cell emits. */
export const STUCK_FIXES_MIN_JOBS = 3;
/** Distinct UTC publish days that evidence must span — recurring means recorded across days. */
export const STUCK_FIXES_MIN_DAYS = 2;
/** Job ids and PR urls quoted inside one prompt before the remainder is summarized. */
const PROMPT_ROWS_MAX = 5;
/** Journal-recorded fields are unbounded text; flatten, scrub and cap before use. */
const FIELD_MAX = 160;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** The fleet's own repository label: the ledger describes this install's machinery. */
const FLEET_REPO_NAME = 'phantom';

const JOBS_LEDGER_RELATIVE = join('metrics', 'jobs.jsonl');

export interface StuckFixesItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/jobs.jsonl; $ASHLR_RUNS_DIR wins when absolute, else ~/.ashlr-runs. */
  runsDir?: string;
  /** Ledger override (default: <runsDir>/metrics/jobs.jsonl). */
  jobsPath?: string;
  /** Ashlr home for the default runs-dir fallback (default: ashlrHome()). */
  homeDir?: string;
  /** Most items one call emits (default STUCK_FIXES_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock the stuck age and publish days anchor on (default: now). */
  now?: Date;
}

const fleetRepoName = (repo: string): string => (repo.split('/').pop() ?? repo).trim().toLowerCase();

/** Journal-recorded fields are unbounded text; flatten, scrub and cap before prompt use. */
function fieldText(value: string, max = FIELD_MAX): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

const utcDayOf = (iso: string): string => {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : '';
};

/** One evidence repo's recurring stuck-repair cell. */
export interface StuckFixesCell {
  /** The repo the stuck fix PRs target, as the fold resolved it; 'unknown' when unattributed. */
  repo: string;
  rows: StuckFixRow[];
  /** Distinct UTC days the stuck PRs were published on. */
  days: string[];
}

/**
 * Pure: group stuck-fix rows by evidence repo and keep the cells that
 * clear the recurring bars — distinct jobs across distinct publish days.
 */
export function foldStuckFixCells(rows: readonly StuckFixRow[]): StuckFixesCell[] {
  const byRepo = new Map<string, StuckFixRow[]>();
  for (const row of rows) {
    const key = (row.repo ?? '').trim() || 'unknown';
    const list = byRepo.get(key) ?? [];
    list.push(row);
    byRepo.set(key, list);
  }
  const cells: StuckFixesCell[] = [];
  for (const [repo, list] of byRepo) {
    const days = [...new Set(list.map((r) => utcDayOf(r.publishedAt)).filter((d) => d !== ''))].sort();
    if (list.length >= STUCK_FIXES_MIN_JOBS && days.length >= STUCK_FIXES_MIN_DAYS) {
      cells.push({ repo, rows: list, days });
    }
  }
  // Oldest publish first inside a cell; cells ordered by stuck count desc then repo.
  cells.sort((a, b) => b.rows.length - a.rows.length || a.repo.localeCompare(b.repo));
  for (const cell of cells) cell.rows.sort((a, b) => b.ageMinutes - a.ageMinutes || a.job.localeCompare(b.job));
  return cells;
}

const STUCK_AGE = `${STUCK_FIX_MIN_AGE_MINUTES} minutes`;

const NO_CHANGE = 'If the window has rolled forward, the repairs landed since, the stuck PRs were deliberate operator state, or the cause is owner-side (credentials, billing, a protected gate or the ops-side guardian install itself) — report no-change and name the evidence.';

const EVIDENCE = 'The evidence is metrics/jobs.jsonl under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR): the host metrics ledger the fleet writes one JSON object per job event — launch, phase and finish rows — into. `phm fleet stuck-fixes --json` (src/cli/fleet-main-health.ts over src/core/fleet/stuck-fixes.ts findStuckFixes) is the only reader: it folds the same ledger into the stuck-fixes verdict — a FIXUP-MAIN job is stuck when a row carries a PR url, no row records a terminal MERGED or CLOSED phase, and the newest dated PR row is older than the stuck bar — and `phm fleet main-repair-time --json` pairs the guardian enqueue and finish ledgers for the repair lifecycle. docs/main-guardian.md documents the repair flow.';

const truncationNote = (truncated: boolean): string =>
  truncated ? ' A bounded ledger tail was truncated, so these counts cover only the retained bytes — treat every tally as a lower bound.' : '';

function stuckPrompt(cell: StuckFixesCell, truncated: boolean): string {
  const shown = cell.rows.slice(0, PROMPT_ROWS_MAX)
    .map((r) => `'${fieldText(r.job)}' → ${fieldText(r.prUrl)} (${r.ageMinutes}m old, published ${utcDayOf(r.publishedAt)})`);
  const rest = cell.rows.length > shown.length ? `, and ${cell.rows.length - shown.length} more` : '';
  const oldest = cell.rows.reduce((max, r) => Math.max(max, r.ageMinutes), 0);
  return [
    `Phantom's main-guardian fix pull requests on ${cell.repo} keep never reaching a terminal verdict — ${cell.rows.length} distinct FIXUP-MAIN job(s) have a published PR older than ${STUCK_AGE} with no MERGED or CLOSED row, across ${cell.days.length} distinct UTC publish day(s) (${cell.days.join(', ')}); the oldest has been open about ${Math.floor(oldest / 60)}h${oldest % 60}m.`,
    '',
    `Stuck repairs: ${shown.join('; ')}${rest}.${truncationNote(truncated)}`,
    '',
    EVIDENCE,
    '',
    `A guardian fix PR that publishes and then never lands leaves the repo's default branch unverified or red with no fleet trace beyond the open PR — and every later repair queues behind the same stall. Reproduce the fold first: run \`phm fleet stuck-fixes --json\` and confirm the same jobs report stuck, then \`phm fleet main-repair-time --json\` for the repair lifecycle and the PR's own checks (gh pr checks on the recorded url) to see which side is silent — auto-merge never engaging, CI never concluding, the PR orphaned on a repo the fleet no longer watches, or the job's finish rows stopped landing. Fix what lives here — the queue, dispatch, merge or outcome paths in this repository's src/ — and keep the ops-side guardian install, credentials and protected gates out of scope. ${NO_CHANGE}`,
  ].join('\n');
}

function itemId(repo: string): string {
  const hash = createHash('sha256').update(`stuck-fixes:${repo.toLowerCase()}`).digest('hex').slice(0, 16);
  return `stuck-fixes-${hash}`;
}

function makeItem(repo: string, prompt: string): CloudBacklogItem {
  return {
    id: itemId(repo),
    title: `Main-guardian fix PRs keep never landing on ${repo}`.slice(0, MAX_TITLE_CHARS),
    prompt,
    area: 'main-guardian',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the stuck-fixes fold's recurring cells. Total: a
 * missing or unreadable jobs ledger, a fold failure, or a target that is
 * not the fleet's own repository yields no items rather than throwing
 * into discovery.
 */
export async function stuckFixesBacklogItems(opts: StuckFixesItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const nowMs = (opts.now ?? new Date()).getTime();
    if (!Number.isFinite(nowMs)) return [];
    // Same precedence the sibling fleet feeds apply: an absolute
    // ASHLR_RUNS_DIR wins, then ~/.ashlr-runs under the Ashlr home.
    const home = opts.homeDir ?? ashlrHome();
    const envRuns = process.env['ASHLR_RUNS_DIR'];
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns.startsWith('/') ? envRuns : join(home, '.ashlr-runs'));
    const jobsPath = opts.jobsPath ?? join(runsDir, JOBS_LEDGER_RELATIVE);
    const tail = await readLedgerTail(jobsPath, STUCK_FIXES_LEDGER_MAX_BYTES);
    if (tail.state !== 'read') return [];
    const { stuck } = findStuckFixes(tail.text, nowMs);
    if (stuck.length === 0) return [];
    const cells = foldStuckFixCells(stuck);
    const limit = Math.max(1, Math.min(opts.limit ?? STUCK_FIXES_BACKLOG_MAX_ITEMS, STUCK_FIXES_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => makeItem(cell.repo, stuckPrompt(cell, tail.truncated)));
  } catch {
    return [];
  }
}
