/**
 * ci-boundaries.json state-file health → self-improvement backlog items.
 *
 * metrics/ci-boundaries.json under the fleet runs directory (~/.ashlr-runs
 * or $ASHLR_RUNS_DIR) is the ci-boundary-sync state file — the durable
 * dedup behind the 8 MiB jobs.jsonl tail. syncCiBoundaries
 * (src/core/fleet/ci-boundary-sync.ts), launched as the daemon's
 * ci-boundary-sync off-tick job every 20 ticks when foundry.selfImprove is
 * on (src/core/daemon/loop.ts), polls each published fleet job's pull
 * request with `gh pr view --json headRefOid,statusCheckRollup,state` and
 * appends the suite's real ci_start/ci_complete boundaries into
 * metrics/jobs.jsonl. The file holds {schema: 'fleet.ci-boundary-sync.v1',
 * jobs: Record<jobId, {url, repo, number, head, start, complete,
 * ghMisses, dead, updated}>} — one entry per candidate job carrying the
 * stamped boundaries, the consecutive gh-miss streak, the dead flag and
 * the last state touch the 30-day/4096-job prune keys on.
 *
 * Until now the file's only reader was the sync itself — the pass's own
 * result (stateFile verdict, ghReads, ghFailures, stampedStart,
 * stampedComplete, settled, pending) is computed and then discarded by
 * the off-tick launcher. Four kinds of recorded evidence never became
 * work:
 *
 *  - A state file the writer's own reader cannot use. The file read maps
 *    unreadable/not-file/>1 MiB to 'unreadable'/'degraded', and
 *    readCiBoundaryState tolerates every content failure — bad JSON,
 *    wrong schema, non-record jobs, per-entry contract failures — by
 *    returning an empty or partial map. Every pass then runs with no
 *    durable dedup: jobs whose publish row aged out of the ledger tail
 *    lose the state entry that keeps their completion polling alive,
 *    gh-miss streaks and dead retirements are forgotten, and nothing
 *    surfaces the loss.
 *  - Jobs retired dead on gh misses. dead:true with ghMisses at
 *    CI_BOUNDARY_GH_MISS_LIMIT means twelve consecutive `gh pr view`
 *    failures — roughly a day of passes — after which the sync never
 *    polls the job again: ci_start/ci_complete can never stamp for it,
 *    so job-latency's check_wait/ci/merge phases, visit-sync's pr-ci and
 *    merge-queue stations and reward-feed's ciWallMs stay unknown for
 *    that job unless the ledger tail already carries its rows. A cluster
 *    on one repo smells like a renamed or transferred repo, a deleted
 *    repo, or a gh auth/rate-limit outage scoped to it.
 *  - Jobs retired dead on terminal rollups. dead:true below the miss
 *    limit means the last successful gh read saw the PR MERGED or CLOSED
 *    with a check rollup that never went all-terminal — pending nodes
 *    there will never resolve, so ci_complete can never stamp. Single
 *    retirements are routine (optional checks still running at merge);
 *    a cluster on one repo suggests a check suite that never concludes.
 *  - Jobs mid-miss-streak. ghMisses > 0 and not dead means the last
 *    processed pass's gh read failed for that job — transient by design
 *    (a success resets the streak), but a cluster across jobs or a deep
 *    streak on one is early warning before the permanent retirement
 *    above.
 *
 * ciBoundarySyncBacklogItems carries the same file into discoverBacklog
 * so `phm improve discover` and the scheduler's autoDiscover queue the
 * investigation exactly like the fleet outcome-learning, post-merge
 * watch, ci-rerun and orchestration sources beside it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The file is read once through readLedgerFile's bounded
 *    no-follow read at the writer's own CI_BOUNDARY_STATE_MAX_BYTES
 *    bound; nothing is written and no network, git, gh or launchctl is
 *    touched. A missing file is the writer's clean empty state — the
 *    sync simply never persisted dedup state — and yields no items,
 *    while a file that exists but is unreadable, oversized, malformed
 *    or off the writer's own schema emits the invalid cell because that
 *    is exactly the state that silently empties every pass's dedup.
 *  - The document counts only under the writer's contract:
 *    readCiBoundaryState accepts {schema: 'fleet.ci-boundary-sync.v1',
 *    jobs: a record of at most the file bound's worth of entries keyed
 *    by fleet job id, each passing stateEntryOf}; the feed mirrors those
 *    checks — isFleetJobId on the key, the same required-field and
 *    type tests on url/repo/number/updated/head/start/complete/
 *    ghMisses/dead — so 'invalid' means the sync's reader would see an
 *    empty map too. Entries the writer tolerates dropping are counted
 *    as dropped and quoted in the snapshot, never guessed at.
 *  - Recurring means recorded. Cells group the recorded entries by
 *    their own repo field; ids hash the cell kind plus that repo (or
 *    the aggregate marker), never counts, timestamps or streak depth,
 *    so a refresh re-derives the same id while the condition persists
 *    and a recovered file stops re-adding.
 *  - Fleet machinery, fleet repo. Every cell describes this install's
 *    daemon off-tick sync and runs-dir state, so items emit only for
 *    the fleet's own repository ('phantom'), the same gate the sibling
 *    fleet-evidence feeds apply; the recorded entry repos are quoted
 *    as evidence inside the prompt.
 *  - Every emitted prompt keeps the evidence framing: counts are quoted
 *    only as recorded, job ids are scrubbed and flattened to one line,
 *    lists are capped, and the brief names the state file,
 *    syncCiBoundaries, the ci-boundary-sync off-tick job and the gh
 *    read contract with the usual no-change escape when the window no
 *    longer reproduces or the cause is owner-side (selfImprove
 *    deliberately off, a pinned ops revision).
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import {
  CI_BOUNDARY_GH_MISS_LIMIT,
  CI_BOUNDARY_STATE_MAX_BYTES,
  CI_BOUNDARY_STATE_RELATIVE,
  CI_BOUNDARY_SYNC_SCHEMA,
  type CiBoundaryJobState,
} from '../fleet/ci-boundary-sync.js';
import { isFleetJobId } from '../fleet/runs-job-detail.js';
import { readLedgerFile } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** The fleet's own repository label: sync-state health is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Items one call may emit: invalid plus per-repo dead/miss cells. */
export const CI_BOUNDARY_SYNC_MAX_ITEMS = 8;
/**
 * A 'misses' cell fires for a repo at this many miss-carrying jobs —
 * single transient gh timeouts self-heal, a cluster does not.
 */
export const CI_BOUNDARY_MISS_CELL_MIN = 3;
/**
 * ...or when one job's streak reaches this depth — half the retire
 * limit, roughly five passes of consecutive gh failure.
 */
export const CI_BOUNDARY_MISS_CELL_DEPTH = Math.floor(CI_BOUNDARY_GH_MISS_LIMIT / 2);
/**
 * Terminal-rollup retirements are routine one at a time (optional
 * checks still running at merge); a cluster on one repo is the signal.
 */
export const CI_BOUNDARY_DEAD_RETIRED_MIN = 3;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Recorded detail text is untrusted file content; flatten, scrub and cap before quoting. */
const MAX_FIELD_CHARS = 120;
/** Example job ids quoted inside one prompt. */
const MAX_EXAMPLES = 5;

export interface CiBoundarySyncItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** State file override (default: <runsDir>/metrics/ci-boundaries.json). */
  statePath?: string;
  /** Runs dir holding metrics/ci-boundaries.json; $ASHLR_RUNS_DIR wins when set, else <home>/.ashlr-runs. */
  runsDir?: string;
  /** Home dir for the ~/.ashlr-runs fallback (default: os.homedir()). */
  homeDir?: string;
  /** Most items one call emits (default CI_BOUNDARY_SYNC_MAX_ITEMS). */
  limit?: number;
}

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Mirrors the writer's private isIso helpers: a short string Date.parse accepts. */
function isIso(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value));
}

/** Journal-recorded strings are unbounded text; flatten, scrub and cap before use. */
function fieldText(value: unknown, max: number): string {
  return scrubSecrets(typeof value === 'string' ? value : String(value ?? ''))
    .replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

// ---------------------------------------------------------------------------
// State file — the writer's readCiBoundaryState contract, mirrored field for field
// ---------------------------------------------------------------------------

/** One state-file entry plus the job id the writer keys it under. */
export interface CiBoundaryStateJob {
  job: string;
  entry: CiBoundaryJobState;
}

export interface CiBoundaryStateRead {
  jobs: CiBoundaryStateJob[];
  /**
   * Entries the writer's own contract rejects — bad job key or a record
   * failing stateEntryOf. The sync's tolerant read drops them silently,
   * so those jobs lose durable dedup; the count is quoted, never guessed.
   */
  dropped: number;
}

/**
 * The writer's stateEntryOf (ci-boundary-sync.ts), mirrored: required
 * url/repo/number/updated, nullable head/start/complete, non-negative
 * safe-integer ghMisses, boolean dead. Anything else is no entry.
 */
function stateEntryOf(value: unknown): CiBoundaryJobState | null {
  if (!isRecord(value)) return null;
  const url = value['url'];
  const repo = value['repo'];
  const number = value['number'];
  const updated = value['updated'];
  if (typeof url !== 'string' || url === '' || typeof repo !== 'string' || repo === ''
      || typeof number !== 'number' || !Number.isSafeInteger(number) || number <= 0
      || typeof updated !== 'string' || updated === '') return null;
  const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
  return {
    url, repo, number,
    head: str(value['head']),
    start: str(value['start']),
    complete: str(value['complete']),
    ghMisses: typeof value['ghMisses'] === 'number' && Number.isSafeInteger(value['ghMisses']) && value['ghMisses'] >= 0
      ? value['ghMisses'] : 0,
    dead: value['dead'] === true,
    updated,
  };
}

/**
 * Pure: validate the state document against the writer's own contract.
 * readCiBoundaryState (ci-boundary-sync.ts) accepts only
 * {schema: 'fleet.ci-boundary-sync.v1', jobs: a record keyed by fleet
 * job id whose values pass stateEntryOf}; the feed mirrors those checks
 * so 'invalid' means the sync's reader sees an empty map too. Anything
 * else returns null: the caller reports the invalid cell, never a
 * partial read. Per-entry failures are tolerated exactly like the
 * writer — counted as dropped, kept out of the job list.
 */
export function parseCiBoundaryState(text: string): CiBoundaryStateRead | null {
  let doc: unknown;
  try { doc = JSON.parse(text); } catch { return null; }
  if (!isRecord(doc) || doc['schema'] !== CI_BOUNDARY_SYNC_SCHEMA || !isRecord(doc['jobs'])) return null;
  const jobs: CiBoundaryStateJob[] = [];
  let dropped = 0;
  for (const [job, value] of Object.entries(doc['jobs'])) {
    if (!isFleetJobId(job)) { dropped += 1; continue; }
    const entry = stateEntryOf(value);
    if (entry === null) { dropped += 1; continue; }
    jobs.push({ job, entry });
  }
  return { jobs, dropped };
}

// ---------------------------------------------------------------------------
// Cells — recorded health shapes only
// ---------------------------------------------------------------------------

export type CiBoundarySyncKind =
  | 'invalid'
  | 'dead-misses'
  | 'dead-retired'
  | 'misses';

/** One emitted cell: a machinery-health shape recorded in the state file. */
export interface CiBoundarySyncCell {
  kind: CiBoundarySyncKind;
  /** Recorded entry repo for per-repo cells; '' for the aggregate invalid cell. */
  repo: string;
  /** State entries inside the cell. */
  count: number;
  /** Distinct repos inside an aggregate cell. */
  repos: string[];
  /** Newest recorded `updated` inside the cell (ISO), when one parses. */
  newest: string | null;
  /** Oldest recorded `updated` inside the cell (ISO), when one parses. */
  oldest: string | null;
  /** Up to MAX_EXAMPLES sanitized job ids inside the cell. */
  examples: string[];
  /** Sanitized recorded detail (read failure reason, peak miss streak). */
  detail: string;
}

function pushBound(bounds: { oldest: string | null; newest: string | null }, iso: string | null): void {
  if (iso === null) return;
  if (bounds.oldest === null || iso < bounds.oldest) bounds.oldest = iso;
  if (bounds.newest === null || iso > bounds.newest) bounds.newest = iso;
}

/**
 * Group the recorded entries a predicate selects into per-repo cells.
 * `keep` sees the raw group before emission so a kind can apply its own
 * recurrence bar (cluster counts, streak depth) instead of emitting on
 * a single recorded row.
 */
function groupJobs(
  jobs: readonly CiBoundaryStateJob[],
  pick: (entry: CiBoundaryJobState) => boolean,
  kind: Exclude<CiBoundarySyncKind, 'invalid'>,
  keep?: (list: readonly CiBoundaryStateJob[]) => boolean,
): CiBoundarySyncCell[] {
  const groups = new Map<string, CiBoundaryStateJob[]>();
  for (const f of jobs) {
    if (!pick(f.entry)) continue;
    const key = f.entry.repo === '' ? '(unrecorded repo)' : f.entry.repo;
    const list = groups.get(key);
    if (list === undefined) groups.set(key, [f]);
    else list.push(f);
  }
  const cells: CiBoundarySyncCell[] = [];
  for (const [repo, list] of groups) {
    if (keep !== undefined && !keep(list)) continue;
    const bounds = { oldest: null as string | null, newest: null as string | null };
    for (const f of list) pushBound(bounds, isIso(f.entry.updated) ? f.entry.updated : null);
    const peakMisses = kind === 'misses'
      ? Math.max(...list.map((f) => f.entry.ghMisses))
      : 0;
    cells.push({
      kind,
      repo,
      count: list.length,
      repos: repo === '(unrecorded repo)' ? [] : [repo],
      newest: bounds.newest,
      oldest: bounds.oldest,
      examples: list.slice(0, MAX_EXAMPLES).map((f) => fieldText(f.job, 80)).filter((s) => s !== ''),
      detail: kind === 'misses' ? `peak recorded ghMisses ${peakMisses}` : '',
    });
  }
  return cells.sort((a, b) => b.count - a.count || a.repo.localeCompare(b.repo));
}

/** dead:true at the miss limit — the sync never polls the job again. */
const isDeadOnMisses = (e: CiBoundaryJobState): boolean =>
  e.dead && e.ghMisses >= CI_BOUNDARY_GH_MISS_LIMIT;

/** dead:true below the miss limit — the PR's rollup never went all-terminal. */
const isDeadOnRollup = (e: CiBoundaryJobState): boolean =>
  e.dead && e.ghMisses < CI_BOUNDARY_GH_MISS_LIMIT;

/** A live gh-miss streak: not retired, last processed pass's gh read failed. */
const isMissing = (e: CiBoundaryJobState): boolean =>
  !e.dead && e.ghMisses > 0;

/**
 * Pure: emit-worthy cells from a validated state read. invalid is
 * aggregate; dead-misses, dead-retired and misses group the recorded
 * entries by their own repo field. A doc whose schema passes but whose
 * every entry fails the writer's entry contract reads as empty to the
 * sync — the invalid cell names that too.
 */
export function ciBoundarySyncCells(
  state: CiBoundaryStateRead | null,
  invalidReason: string | null,
): CiBoundarySyncCell[] {
  const cells: CiBoundarySyncCell[] = [];
  if (state === null) {
    cells.push({
      kind: 'invalid', repo: '', count: 0, repos: [], newest: null, oldest: null, examples: [],
      detail: fieldText(invalidReason ?? 'the state could not be read or validated', MAX_FIELD_CHARS),
    });
    return cells;
  }
  if (state.jobs.length === 0 && state.dropped > 0) {
    cells.push({
      kind: 'invalid', repo: '', count: state.dropped, repos: [], newest: null, oldest: null, examples: [],
      detail: fieldText(`${state.dropped} state ${state.dropped === 1 ? 'entry' : 'entries'} fail the writer's own entry contract — the sync reads the file as an empty dedup map`, MAX_FIELD_CHARS),
    });
    return cells;
  }
  const jobs = state.jobs;
  cells.push(...groupJobs(jobs, isDeadOnMisses, 'dead-misses'));
  cells.push(...groupJobs(jobs, isDeadOnRollup, 'dead-retired',
    (list) => list.length >= CI_BOUNDARY_DEAD_RETIRED_MIN));
  cells.push(...groupJobs(jobs, isMissing, 'misses',
    (list) => list.length >= CI_BOUNDARY_MISS_CELL_MIN ||
      Math.max(...list.map((f) => f.entry.ghMisses)) >= CI_BOUNDARY_MISS_CELL_DEPTH));
  // Severity order: dead machinery first, then the permanent-loss cells, then the in-flight streaks.
  const rank = (c: CiBoundarySyncCell): number =>
    c.kind === 'invalid' ? 0 : c.kind === 'dead-misses' ? 1 :
    c.kind === 'dead-retired' ? 2 : 3;
  return cells.sort((a, b) => rank(a) - rank(b) || b.count - a.count || a.repo.localeCompare(b.repo));
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is metrics/ci-boundaries.json under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR) — the ci-boundary-sync state file, schema fleet.ci-boundary-sync.v1, one {url, repo, number, head, start, complete, ghMisses, dead, updated} entry per candidate job. syncCiBoundaries (src/core/fleet/ci-boundary-sync.ts) appends ci_start/ci_complete rows into metrics/jobs.jsonl from each published fleet job\'s `gh pr view --json headRefOid,statusCheckRollup,state` rollup; the daemon launches it as the ci-boundary-sync off-tick job every 20 ticks when foundry.selfImprove is on (src/core/daemon/loop.ts, deadline TICK_PHASE_CI_BOUNDARY_SYNC_MS in tick-phases.ts). Its readers are job-latency\'s check_wait/ci/merge phases, visit-sync\'s pr-ci and merge-queue stations and reward-feed\'s ciWallMs. Until this feed the file\'s only reader was the sync itself — the pass result is computed and discarded by the off-tick launcher, so the recorded gh-miss streaks and dead retirements never became work.';

function cellTitle(cell: CiBoundarySyncCell): string {
  const base = cell.kind === 'invalid'
    ? 'CI boundary sync state file unreadable — dedup state degraded'
    : cell.kind === 'dead-misses'
      ? `CI boundary coverage lost on ${cell.repo} — gh reads kept failing`
      : cell.kind === 'dead-retired'
        ? `CI boundaries unresolvable on merged/closed PRs on ${cell.repo}`
        : `gh reads failing for pending CI-boundary jobs on ${cell.repo}`;
  return base.slice(0, MAX_TITLE_CHARS);
}

function cellId(cell: CiBoundarySyncCell): string {
  const key = cell.kind === 'invalid' ? cell.kind : `${cell.kind}:${cell.repo}`;
  return `fleet-ci-boundary-sync-${createHash('sha256').update(`ci-boundary-sync:${key}`).digest('hex').slice(0, 16)}`;
}

function repoList(repos: readonly string[]): string {
  return repos.length === 0 ? '' : ` Recorded repos include: ${repos.join(', ')}.`;
}

function snapshotText(state: CiBoundaryStateRead | null): string {
  if (state === null) {
    return ' The state file could not be validated, so no job counts are recorded — unknown stays unknown.';
  }
  const total = state.jobs.length;
  const dead = state.jobs.filter((f) => f.entry.dead).length;
  const unresolved = state.jobs.filter((f) => !f.entry.dead && (f.entry.start === null || f.entry.complete === null)).length;
  const streaks = state.jobs.filter((f) => isMissing(f.entry)).length;
  const droppedText = state.dropped > 0
    ? `, and ${state.dropped} state ${state.dropped === 1 ? 'entry' : 'entries'} rejected by the writer's own entry contract`
    : '';
  return ` The state currently records ${total} job(s): ${dead} retired dead, ${unresolved} still unresolved, ${streaks} mid gh-miss streak${droppedText} — a snapshot, not a journal: settled jobs keep entries until the 30-day/4096-job prune and the stamped boundaries also live in metrics/jobs.jsonl.`;
}

function cellPrompt(cell: CiBoundarySyncCell, state: CiBoundaryStateRead | null): string {
  const scope = cell.kind === 'invalid'
    ? `The ci-boundaries.json state file exists but fails the contract the sync's own reader applies${cell.detail !== '' ? ` (${cell.detail})` : ''} — readCiBoundaryState tolerates every failure by returning an empty or partial map, so each pass runs with no durable dedup: jobs whose publish row aged out of the 8 MiB jobs.jsonl tail lose the state entry that keeps their completion polling alive, gh-miss streaks and dead retirements are forgotten, and the pass's own stateFile verdict is computed then discarded.`
    : cell.kind === 'dead-misses'
      ? `${cell.count} job(s) on ${cell.repo} are recorded dead after ${CI_BOUNDARY_GH_MISS_LIMIT} consecutive gh read failures — the sync never polls them again, so ci_start/ci_complete can never stamp for them: job-latency's check_wait/ci/merge phases, visit-sync's pr-ci and merge-queue stations and reward-feed's ciWallMs stay unknown for those jobs unless the ledger tail already carries their rows.`
      : cell.kind === 'dead-retired'
        ? `${cell.count} job(s) on ${cell.repo} are recorded dead because their pull request reached MERGED or CLOSED with a check rollup that never went all-terminal — pending nodes there will never resolve, so ci_complete can never stamp for them; single retirements are routine when optional checks are still running at merge, a cluster suggests a check suite that never concludes.`
        : `${cell.count} job(s) on ${cell.repo} carry a recorded gh-miss streak (${cell.detail === '' ? 'depth unrecorded' : cell.detail}) without being retired — each failed \`gh pr view\` counts toward the ${CI_BOUNDARY_GH_MISS_LIMIT}-miss limit that retires the job permanently, so a cluster or deep streak means gh auth, rate limits or repo access is failing now.`;
  const examples = cell.examples.length === 0 ? '' : ` Example job ids: ${cell.examples.join(', ')}.`;
  const times = [
    cell.oldest !== null && cell.newest !== null && cell.oldest !== cell.newest
      ? `recorded touches span ${cell.oldest} to ${cell.newest}` : null,
    cell.newest !== null && cell.oldest === cell.newest ? `recorded touch ${cell.newest}` : null,
  ].filter((s): s is string => s !== null).join('; ');
  return [
    `Phantom's CI-boundary evidence may be going dark — the ci_start/ci_complete rows job-latency, visit-sync and reward-feed read are stamped by one off-tick sync, and recorded gh failures or dead retirements mean those boundaries silently never land.`,
    '',
    `${scope}${repoList(cell.repos)}${examples}`,
    '',
    EVIDENCE,
    '',
    `Find which side owns it before changing anything: check whether the ci-boundary-sync off-tick job is running at all (every 20 ticks under foundry.selfImprove — a deliberately disabled selfImprove is owner-side, name it rather than working around it), whether \`gh pr view --repo ${cell.repo === '' ? '<repo>' : cell.repo} --json headRefOid,statusCheckRollup,state\` works (auth, rate limit, repo rename or transfer), whether the state file is approaching its 4096-job/30-day/1 MiB bounds, and whether metrics/jobs.jsonl still lacks ci_start/ci_complete rows for the named jobs. For dead-retired cells check which check suites stay pending on merged or closed PRs. If the state is healthy now — streaks reset, retirements explained by merged PRs with pending optional checks — report no-change and name the evidence.${times === '' ? '' : ` ${times}.`}${snapshotText(state)}`,
  ].join('\n');
}

/**
 * Backlog items for the ci-boundary-sync state file's recorded health.
 * Total: a missing file is a clean empty source and any read or parse
 * failure yields the invalid cell rather than throwing into discovery.
 */
export async function ciBoundarySyncBacklogItems(
  opts: CiBoundarySyncItemsOptions,
): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    // Same precedence the sibling fleet-evidence feeds apply: explicit
    // dir, then a non-empty ASHLR_RUNS_DIR, then ~/.ashlr-runs — an
    // empty env value is no dir at all, never the process cwd.
    const envRuns = process.env['ASHLR_RUNS_DIR']?.trim();
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns !== '' ? envRuns : join(home, '.ashlr-runs'));
    const statePath = opts.statePath ?? join(runsDir, CI_BOUNDARY_STATE_RELATIVE);

    const read = await readLedgerFile(statePath, CI_BOUNDARY_STATE_MAX_BYTES);
    if (read.state === 'missing') return [];
    if (read.state !== 'read') {
      const cells = ciBoundarySyncCells(null, `the state read returned '${read.state}'`);
      return emitItems(cells, repo, null, opts.limit);
    }
    const state = parseCiBoundaryState(read.text);
    const cells = ciBoundarySyncCells(state, state === null ? 'the state failed the writer\'s schema' : null);
    return emitItems(cells, repo, state, opts.limit);
  } catch {
    return [];
  }
}

function emitItems(cells: CiBoundarySyncCell[], repo: string, state: CiBoundaryStateRead | null,
  limit: number | undefined): CloudBacklogItem[] {
  const bounded = Math.max(1, Math.min(limit ?? CI_BOUNDARY_SYNC_MAX_ITEMS, CI_BOUNDARY_SYNC_MAX_ITEMS));
  return cells.slice(0, bounded).map((cell) => ({
    id: cellId(cell),
    title: cellTitle(cell),
    prompt: cellPrompt(cell, state),
    area: 'ci-boundary-sync',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  }));
}
