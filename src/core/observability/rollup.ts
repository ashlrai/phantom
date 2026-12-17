import { neutralTokenEvidence, mergeTokenEvidence } from '../run/token-evidence.js';
/**
 * rollup.ts — build ActivityRollup from local usage events + git commit counts.
 *
 * Privacy: delegates to collectUsageEvents which reads METADATA ONLY.
 * Performance: skips files outside the window (mtime filtering in usage-source),
 *   git commit counts are cached per repo behind a stat fingerprint (see
 *   countCommitsSince), and request handlers read through getCachedRollup's
 *   stale-while-revalidate cache instead of recomputing. Never throws globally.
 */

import { execFile, execFileSync } from 'node:child_process';
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve as resolvePath } from 'node:path';

import type {
  AshlrConfig,
  ActivityRollup,
  JobLaneRollup,
  ProjectActivity,
  DailyUsage,
  ModelUsage,
  UsageEvent,
  MergedPrCost,
  MergedPrCostRollup,
  MergedPrPoolCost,
} from '../types.js';
import { collectUsageEvents, dashNormalize } from './usage-source.js';
import { evalBudget } from './budget-alert.js';
import { estCostUsd } from '../run/budget.js';
import { loadIndex } from '../index-engine.js';
import { localDay } from '../reasoning/insights.js';
import { FLEET_HOP_EVENT, FLEET_HOP_ID_RE, fleetHopSpoolPath } from './fleet-hop.js';
import type { AshlrIndex } from '../types.js';
import { asObservabilityRecord, collectHopEvents, isNonNegativeFinite, isPositiveSafeInt, parseHopEvent } from './hop-events.js';
import type { HopEfficiencyMetrics, HopEvent, HopRollup, HopSourceState } from './hop-events.js';
import { parseGithubRemote } from '../knowledge/wiki/scan.js';

/**
 * Interval productivity, not a merged-PR cohort: failed/unmerged work also
 * costs tokens and dollars. Merge evidence is explicit, never inferred from
 * commits or task completion. No transcript usage is mixed into this ledger.
 */
export function buildHopRollup(
  events: readonly unknown[],
  opts: { sinceMs: number; untilMs: number; project?: string; repos?: readonly string[]; sourceState?: HopSourceState },
): HopRollup {
  const { sinceMs, untilMs } = opts;
  if (!Number.isFinite(sinceMs) || !Number.isFinite(untilMs) || sinceMs > untilMs ||
      !Number.isFinite(new Date(sinceMs).getTime()) || !Number.isFinite(new Date(untilMs).getTime())) {
    throw new RangeError('Invalid hop rollup interval');
  }
  const sourceState = opts.sourceState ?? 'available';
  const diagnostics = { invalidEvents: 0, duplicateEvents: 0, conflictingEvents: 0, excludedEvents: 0 };
  const unique = new Map<string, HopEvent>();
  const signatures = new Map<string, Set<string>>();
  const conflicts = new Set<string>();
  for (const raw of events) {
    const event = parseHopEvent(raw);
    if (!event) { diagnostics.invalidEvents++; continue; }
    // Ids are scoped to a repository, allowing independent producers per repo.
    const key = JSON.stringify([event.repo, event.id]);
    const signature = JSON.stringify(event);
    const variants = signatures.get(key);
    if (!variants) {
      unique.set(key, event);
      signatures.set(key, new Set([signature]));
    } else if (variants.has(signature)) diagnostics.duplicateEvents++;
    else { variants.add(signature); conflicts.add(key); }
  }
  diagnostics.conflictingEvents = conflicts.size;
  for (const key of conflicts) unique.delete(key);

  // Pick the earliest observation before window filtering so a replay next
  // week cannot make the same PR count as another merge in that week's view.
  const merges = new Map<string, HopEvent>();
  const hops: HopEvent[] = [];
  for (const event of unique.values()) {
    if (event.kind === 'hop.completed') hops.push(event);
    else {
      const key = JSON.stringify([event.repo, event.prNumber]);
      const previous = merges.get(key);
      if (previous) diagnostics.duplicateEvents++;
      if (!previous || Date.parse(event.ts) < Date.parse(previous.ts)) merges.set(key, event);
    }
  }
  const empty = (): HopEfficiencyMetrics => ({
    hops: 0, mergedPrs: 0, tokens: 0, costUsd: 0, hopsWithTokens: 0, hopsWithCost: 0,
    tokensPerMergedPr: null, mergedPrsPerDollar: null,
  });
  const totals = empty();
  const byRepo = new Map<string, HopEfficiencyMetrics>();
  const project = opts.project?.trim().toLowerCase();
  const repos = opts.repos ? new Set(opts.repos.map((repo) => repo.toLowerCase())) : null;
  // Stable addition order also makes fractional dollar totals reproducible.
  const ordered = [...hops, ...merges.values()].sort((a, b) => a.repo.localeCompare(b.repo) || a.id.localeCompare(b.id));
  for (const event of ordered) {
    const ts = Date.parse(event.ts);
    const matchesProject = repos ? repos.has(event.repo) : !project || event.repo === project || basename(event.repo) === project;
    if (ts < sinceMs || ts > untilMs || !matchesProject) {
      diagnostics.excludedEvents++;
      continue;
    }
    let repo = byRepo.get(event.repo);
    if (!repo) { repo = empty(); byRepo.set(event.repo, repo); }
    for (const metric of [totals, repo]) {
      if (event.kind === 'pr.merged') metric.mergedPrs++;
      else {
        metric.hops++;
        if (event.tokensIn !== null && event.tokensOut !== null) {
          const tokens = (metric.tokens ?? NaN) + event.tokensIn + event.tokensOut;
          metric.tokens = Number.isSafeInteger(tokens) ? tokens : null;
          metric.hopsWithTokens++;
        }
        if (event.costUsd !== null) {
          const cost = (metric.costUsd ?? NaN) + event.costUsd;
          metric.costUsd = Number.isFinite(cost) ? cost : null;
          metric.hopsWithCost++;
        }
      }
    }
  }
  const evidenceValid = sourceState === 'available' && !diagnostics.invalidEvents && !conflicts.size;
  let ratioOverflow = false;
  for (const metric of [totals, ...byRepo.values()]) {
    // Overflow is unknown, never Infinity (which JSON would silently null).
    const tokensKnown = evidenceValid && metric.hops > 0 && metric.hopsWithTokens === metric.hops && metric.tokens !== null;
    const costKnown = evidenceValid && metric.hops > 0 && metric.hopsWithCost === metric.hops && metric.costUsd !== null;
    if (tokensKnown && metric.mergedPrs > 0) metric.tokensPerMergedPr = metric.tokens! / metric.mergedPrs;
    if (costKnown && metric.costUsd! > 0) {
      const ratio = metric.mergedPrs / metric.costUsd!;
      metric.mergedPrsPerDollar = Number.isFinite(ratio) ? ratio : null;
      if (!Number.isFinite(ratio)) ratioOverflow = true;
    }
  }
  const partial = !evidenceValid || ratioOverflow || totals.hopsWithTokens < totals.hops || totals.hopsWithCost < totals.hops ||
    totals.tokens === null || totals.costUsd === null || (totals.mergedPrs > 0 && totals.hops === 0);
  return {
    schemaVersion: 1, since: new Date(sinceMs).toISOString(), until: new Date(untilMs).toISOString(), sourceState,
    status: sourceState !== 'available' ? sourceState : partial ? 'partial' : totals.hops + totals.mergedPrs === 0 ? 'empty' : 'complete',
    diagnostics, totals,
    byRepo: [...byRepo].sort(([a], [b]) => a.localeCompare(b)).map(([repo, metric]) => ({ repo, ...metric })),
  };
}

// ---------------------------------------------------------------------------
// windowToMs
// ---------------------------------------------------------------------------

/**
 * Convert a window label to milliseconds.
 * Unknown labels fall back to 7d.
 */
export function windowToMs(window: string): number {
  switch (window) {
    case '1d':  return 86_400_000;
    case '7d':  return 7  * 86_400_000;
    case '30d': return 30 * 86_400_000;
    default:    return 7  * 86_400_000;
  }
}

// ---------------------------------------------------------------------------
// Git commit counting (best-effort, never throws)
// ---------------------------------------------------------------------------
//
// PERF (3.10): the rollup used to spawn one `git log --oneline --after=…` per
// indexed repo on EVERY call — 239 synchronous spawns (~2.5 s of frozen event
// loop) to produce counts that change only when someone commits. Each repo's
// committer timestamps for the widest window are now fetched once and kept,
// keyed on a cheap stat signature of the files a commit must touch (HEAD, the
// checked-out ref, packed-refs, logs/HEAD). A warm rollup costs ~5 stat calls
// per repo and zero spawns; counts for 1d/7d/30d are derived by filtering the
// cached timestamps, so they age correctly without a refetch.

const GIT_TIMEOUT = 5_000;
/** Widest window any caller asks for (windowToMs('30d')). */
const COMMIT_HISTORY_SPAN_MS = 30 * 86_400_000;
/** A repo whose git dir cannot be fingerprinted is refetched at most this often. */
const UNSIGNED_HISTORY_TTL_MS = 60_000;
/** Committer timestamps are ~11 bytes a line; 8 MiB is ~700k commits in a month. */
const GIT_MAX_BUFFER = 8 * 1024 * 1024;
/** Parallel async `git log` spawns when warming many repos at once. */
const ASYNC_GIT_CONCURRENCY = 8;
/** Bound the cache so a pathological index cannot grow it without limit. */
const MAX_COMMIT_HISTORY_ENTRIES = 2_048;

interface CommitHistory {
  /** Stat fingerprint of the repo's git state; null = could not fingerprint. */
  signature: string | null;
  /** Earliest committer time (epoch ms) the fetch covered. */
  coversFromMs: number;
  fetchedAt: number;
  /** Committer times (epoch ms) of commits reachable from HEAD within the span. */
  times: number[];
}

const commitHistory = new Map<string, CommitHistory>();

// ---------------------------------------------------------------------------
// On-disk persistence: a fresh process starts warm instead of respawning
// `git log` for every indexed repo on each `phm status` / `phm pulse` /
// dashboard poll. Entries persist with their stat signature, so validation
// after a reload is exactly the check the in-memory cache already ran.
// ---------------------------------------------------------------------------

const COMMIT_HISTORY_DISK_VERSION = 1;
/** Minimum gap between writes, so a polling daemon does not rewrite per tick. */
const COMMIT_HISTORY_SAVE_MIN_MS = 5_000;
let commitHistoryLoaded = false;
let commitHistoryDirty = false;
let commitHistorySavedMs = 0;

function commitHistoryPath(): string {
  // ASHLR_COMMIT_HISTORY_DIR relocates the cache — sandboxed agents and tests
  // can point it at a writable dir when ~/.ashlr is read-only to them.
  const override = process.env.ASHLR_COMMIT_HISTORY_DIR;
  if (override) return join(override, 'commit-history.json');
  return join(homedir(), '.ashlr', 'cache', 'commit-history.json');
}

function commitHistoryPersistEnabled(): boolean {
  return process.env.ASHLR_COMMIT_HISTORY !== '0';
}

/** Read the persisted cache into commitHistory; any defect means "cold". */
function ensureCommitHistoryLoaded(): void {
  if (commitHistoryLoaded) return;
  commitHistoryLoaded = true;
  if (!commitHistoryPersistEnabled()) return;
  let root: unknown;
  try {
    root = JSON.parse(readFileSync(commitHistoryPath(), 'utf8'));
  } catch {
    return; // missing or unreadable — first run pays the spawns once
  }
  try {
    const entries = (root as { v?: number; entries?: unknown }).entries;
    if ((root as { v?: number }).v !== COMMIT_HISTORY_DISK_VERSION || !Array.isArray(entries)) return;
    for (const entry of entries) {
      if (commitHistory.size >= MAX_COMMIT_HISTORY_ENTRIES) break;
      if (!Array.isArray(entry) || entry.length !== 2) continue;
      const [repoPath, h] = entry as [unknown, unknown];
      if (typeof repoPath !== 'string' || typeof h !== 'object' || h === null) continue;
      const rec = h as Record<string, unknown>;
      if ((rec.signature !== null && typeof rec.signature !== 'string') ||
          typeof rec.coversFromMs !== 'number' || typeof rec.fetchedAt !== 'number' ||
          !Array.isArray(rec.times) ||
          !rec.times.every((t) => typeof t === 'number' && Number.isFinite(t))) continue;
      commitHistory.set(repoPath, {
        signature: rec.signature as string | null,
        coversFromMs: rec.coversFromMs,
        fetchedAt: rec.fetchedAt,
        times: rec.times as number[],
      });
    }
  } catch {
    commitHistory.clear(); // corrupt shape — drop everything rather than trust it
  }
}

/**
 * Persist the cache atomically when it changed. Only repo paths, the stat
 * fingerprint and committer timestamps are written — never diff content.
 */
function saveCommitHistory(): void {
  if (!commitHistoryDirty || !commitHistoryPersistEnabled()) return;
  const now = Date.now();
  if (now - commitHistorySavedMs < COMMIT_HISTORY_SAVE_MIN_MS) return;
  commitHistorySavedMs = now;
  try {
    const target = commitHistoryPath();
    mkdirSync(dirname(target), { recursive: true });
    const tmp = `${target}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ v: COMMIT_HISTORY_DISK_VERSION, entries: [...commitHistory] }), 'utf8');
    renameSync(tmp, target);
    commitHistoryDirty = false;
  } catch {
    // Best-effort cache: a failed save only means the next run respawns git.
  }
}

function statPart(path: string): string {
  try {
    const st = statSync(path);
    return `${st.ino}:${st.size}:${st.mtimeMs}`;
  } catch {
    return '-';
  }
}

/**
 * Resolve the git dir and common dir for a working tree. Handles the `.git`
 * FILE form (worktrees, submodules). Returns null for anything unexpected —
 * the caller then falls back to a short TTL instead of guessing.
 */
function resolveGitDirs(repoPath: string): { gitDir: string; commonDir: string } | null {
  try {
    const dotGit = join(repoPath, '.git');
    const st = lstatSync(dotGit);
    let gitDir: string;
    if (st.isDirectory()) {
      gitDir = dotGit;
    } else if (st.isFile()) {
      const text = readFileSync(dotGit, 'utf8').trim();
      const m = /^gitdir:\s*(.+)$/m.exec(text);
      if (!m) return null;
      gitDir = isAbsolute(m[1]!) ? m[1]! : resolvePath(repoPath, m[1]!);
    } else {
      return null;
    }
    let commonDir = gitDir;
    try {
      const rel = readFileSync(join(gitDir, 'commondir'), 'utf8').trim();
      if (rel) commonDir = isAbsolute(rel) ? rel : resolvePath(gitDir, rel);
    } catch {
      // Not a linked worktree: the git dir is its own common dir.
    }
    return { gitDir, commonDir };
  } catch {
    return null;
  }
}

/**
 * Fingerprint every file a new commit, checkout, reset or rebase of HEAD must
 * rewrite. `git log` with no revision walks HEAD only, so these are exactly
 * the inputs its answer depends on (plus the clock, handled by filtering).
 * Exported for tests.
 */
export function gitStateSignature(repoPath: string): string | null {
  const dirs = resolveGitDirs(repoPath);
  if (!dirs) return null;
  let head: string;
  try {
    head = readFileSync(join(dirs.gitDir, 'HEAD'), 'utf8').trim();
  } catch {
    return null;
  }
  const parts = [head, statPart(join(dirs.gitDir, 'HEAD')), statPart(join(dirs.gitDir, 'logs', 'HEAD'))];
  const ref = /^ref:\s*(refs\/\S+)$/.exec(head)?.[1];
  if (ref) {
    // A branch ref lives loose in the common dir, or packed; watch both.
    parts.push(statPart(join(dirs.commonDir, ref)));
  }
  parts.push(statPart(join(dirs.commonDir, 'packed-refs')));
  return parts.join('|');
}

function parseCommitTimes(out: string): number[] {
  const times: number[] = [];
  for (const line of out.split('\n')) {
    const trimmed = line.trim();
    if (!/^\d+$/.test(trimmed)) continue;
    times.push(Number(trimmed) * 1000);
  }
  return times;
}

function gitLogArgs(fromMs: number): string[] {
  return ['log', '--format=%ct', `--after=${new Date(fromMs).toISOString()}`];
}

function historyIsFresh(entry: CommitHistory | undefined, signature: string | null, sinceMs: number, now: number): boolean {
  if (!entry) return false;
  if (entry.coversFromMs > sinceMs) return false;
  if (signature === null || entry.signature === null) {
    return now - entry.fetchedAt < UNSIGNED_HISTORY_TTL_MS;
  }
  return entry.signature === signature;
}

function storeHistory(repoPath: string, entry: CommitHistory): void {
  if (!commitHistory.has(repoPath) && commitHistory.size >= MAX_COMMIT_HISTORY_ENTRIES) {
    // Oldest-inserted first: Map iteration order is insertion order.
    const oldest = commitHistory.keys().next().value;
    if (oldest !== undefined) commitHistory.delete(oldest);
  }
  commitHistory.set(repoPath, entry);
  commitHistoryDirty = true;
}

function countFrom(entry: CommitHistory, sinceMs: number): number {
  let n = 0;
  for (const t of entry.times) if (t > sinceMs) n++;
  return n;
}

/** Earliest instant a fetch should cover so every supported window is answerable. */
function fetchFromMs(sinceMs: number, now: number): number {
  return Math.min(sinceMs, now - COMMIT_HISTORY_SPAN_MS);
}

/**
 * Count commits in `repoPath` with committer date after sinceMs (the same
 * predicate as `git log --after`). Returns 0 on any error (git unavailable,
 * not a repo, timeout, etc.). Served from the fingerprinted cache when the
 * repo has not changed; otherwise ONE synchronous `git log` refills it.
 */
function countCommitsSince(repoPath: string, sinceMs: number): number {
  try {
    ensureCommitHistoryLoaded();
    if (!existsSync(repoPath)) return 0;
    const now = Date.now();
    const signature = gitStateSignature(repoPath);
    const cached = commitHistory.get(repoPath);
    if (historyIsFresh(cached, signature, sinceMs, now)) return countFrom(cached!, sinceMs);
    const from = fetchFromMs(sinceMs, now);
    let times: number[] = [];
    try {
      const out = execFileSync('git', gitLogArgs(from), {
        cwd: repoPath, timeout: GIT_TIMEOUT, stdio: 'pipe', encoding: 'utf8', maxBuffer: GIT_MAX_BUFFER,
      });
      times = parseCommitTimes(out);
    } catch {
      // Not a repo / no commits / git missing: remember "0" under the same
      // fingerprint so a non-repo in the index is not respawned every call.
      times = [];
    }
    const entry: CommitHistory = { signature, coversFromMs: from, fetchedAt: now, times };
    storeHistory(repoPath, entry);
    return countFrom(entry, sinceMs);
  } catch {
    return 0;
  }
}

function execFileText(file: string, args: string[], cwd: string): Promise<string | null> {
  return new Promise((resolveText) => {
    try {
      execFile(file, args, {
        cwd, timeout: GIT_TIMEOUT, encoding: 'utf8', maxBuffer: GIT_MAX_BUFFER, windowsHide: true,
      }, (err, stdout) => {
        resolveText(err ? null : String(stdout));
      });
    } catch {
      resolveText(null);
    }
  });
}

/**
 * Refill the commit-history cache for every stale repo with ASYNC spawns
 * (bounded concurrency), so a following synchronous buildRollup() finds a
 * warm cache and spawns nothing. Never throws. Returns how many repos were
 * actually refetched (for tests and the perf benchmark).
 */
export async function warmCommitCounts(repoPaths: readonly string[], sinceMs: number): Promise<number> {
  ensureCommitHistoryLoaded();
  const now = Date.now();
  const pending: Array<{ repoPath: string; signature: string | null }> = [];
  for (const repoPath of new Set(repoPaths)) {
    try {
      if (!existsSync(repoPath)) continue;
      const signature = gitStateSignature(repoPath);
      if (historyIsFresh(commitHistory.get(repoPath), signature, sinceMs, now)) continue;
      pending.push({ repoPath, signature });
    } catch {
      // A repo that cannot even be stat'ed simply stays cold.
    }
  }
  const from = fetchFromMs(sinceMs, now);
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < pending.length) {
      const job = pending[cursor++]!;
      const out = await execFileText('git', gitLogArgs(from), job.repoPath);
      storeHistory(job.repoPath, {
        signature: job.signature,
        coversFromMs: from,
        fetchedAt: now,
        times: out === null ? [] : parseCommitTimes(out),
      });
    }
  };
  await Promise.all(Array.from({ length: Math.min(ASYNC_GIT_CONCURRENCY, pending.length) }, worker));
  saveCommitHistory();
  return pending.length;
}

// ---------------------------------------------------------------------------
// Cost estimation — map model id to a provider key for estCostUsd()
// ---------------------------------------------------------------------------

/**
 * Derive a provider key from a model id so estCostUsd() can match it.
 *
 * Examples:
 *   'claude-3-5-sonnet-20241022' -> 'claude'
 *   'gpt-4o'                     -> 'gpt'
 *   'gemini-1.5-pro'             -> 'gemini'
 *   'ollama/llama3'              -> 'ollama'
 *   unknown                      -> model id as-is (budget fallback applies)
 */
export function modelToProviderKey(model: string): string {
  const m = model.toLowerCase();
  // Before the `gpt` prefix: a Verse local seat drives the Claude Code CLI at
  // Ollama, so its transcript names the OLLAMA tag — `gpt-oss:20b`,
  // `qwen3.8:27b-q8_0` — and a free local chat was priced as OpenAI (gpt-*)
  // or at the $3/$15 fallback on the Usage page.
  if (isOllamaTag(m)) return 'ollama';
  if (m.startsWith('claude'))  return 'claude';
  if (m.startsWith('gpt'))     return 'gpt';
  if (m.startsWith('gemini'))  return 'gemini';
  if (m.startsWith('mistral')) return 'mistral';
  if (m.startsWith('cohere'))  return 'cohere';
  if (m.includes('ollama'))    return 'ollama';
  if (m.includes('lmstudio'))  return 'lmstudio';
  // Pass through: estCostUsd will fallback to conservative $3/$15
  return model;
}

/**
 * An Ollama model reference: `name:tag`, optionally namespaced
 * (`hf.co/org/model:Q4_K_M`). Cloud ids that also carry a colon are excluded:
 * Bedrock (`us.anthropic.claude-…-v1:0`), OpenAI fine-tunes (`ft:gpt-4o:org::id`)
 * and Ollama's own hosted `*-cloud` tags, which do not run on this machine.
 */
function isOllamaTag(lowerModel: string): boolean {
  if (!/^[a-z0-9][\w./-]*:[\w.-]+$/.test(lowerModel)) return false;
  if (lowerModel.startsWith('ft:') || lowerModel.includes('anthropic')) return false;
  return !lowerModel.endsWith('-cloud') && !lowerModel.endsWith(':cloud');
}

/**
 * Local (zero-cost) provider keys. A model whose `modelToProviderKey` lands in
 * this set is served by a LOCAL backend and costs $0. Shared with forecast.ts so
 * the local/cloud split stays consistent across rollup and savings computation.
 */
export const LOCAL_PROVIDER_KEYS: ReadonlySet<string> = new Set(['ollama', 'lmstudio']);

/** True when `model` is served by a local provider (cost $0). */
export function isLocalProviderModel(model: string): boolean {
  return LOCAL_PROVIDER_KEYS.has(modelToProviderKey(model));
}

// ---------------------------------------------------------------------------
// buildRollup
// ---------------------------------------------------------------------------

type IndexedRepo = AshlrIndex['items'][number];

/** Indexed repos matching the optional project filter — the commit-count set. */
function indexedRepos(index: AshlrIndex, projectFilter: string | undefined): IndexedRepo[] {
  const repos: IndexedRepo[] = [];
  for (const item of index.items) {
    if (item.kind !== 'repo') continue;
    if (projectFilter) {
      const matches =
        item.path === projectFilter ||
        item.name === projectFilter ||
        item.path.includes(projectFilter);
      if (!matches) continue;
    }
    repos.push(item);
  }
  return repos;
}

/**
 * The calendar day (YYYY-MM-DD) an event belongs to, in the server's LOCAL
 * zone — the operator's zone, since the daemon runs on their machine.
 *
 * WHY not `ts.slice(0, 10)`: event stamps are UTC ISO strings, so slicing
 * them bucketed by the UTC day. At 22:52 EDT on Sep 25 (02:52Z Sep 26) the
 * evening's usage landed in a "2026-09-26" row and the Usage page named
 * "Sep 26" as the heaviest day while it was still Sep 25 on the operator's
 * clock. Same `localDay` the reasoning trends already use. A stamp that does
 * not parse keeps its written date rather than being dropped.
 */
export function rollupDay(ts: string): string {
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? localDay(ms) : ts.slice(0, 10);
}

/**
 * Read ~/.ashlr/jobs.jsonl (or $ASHLR_HOME/jobs.jsonl) outcome snapshots.
 * Each row has lane, jobId, ts, optional project, startedAt, completedAt,
 * prUrl and merged. Latest snapshot per lane/job wins, including updates
 * outside the window. Jobs belong to the window by completedAt, else ts.
 * Missing files and malformed rows contribute no observations.
 */
export function rollupJobLanes(sinceMs: number, now: number, project?: string): JobLaneRollup[] {
  const latest = new Map<string, Record<string, unknown>>();
  let contents: string;
  try {
    contents = readFileSync(join(process.env['ASHLR_HOME'] || join(homedir(), '.ashlr'), 'jobs.jsonl'), 'utf8');
  } catch {
    return [];
  }
  for (const line of contents.split('\n')) {
    try {
      const r = asObservabilityRecord(JSON.parse(line));
      if (!r) continue;
      if (typeof r['lane'] !== 'string' || !r['lane'].trim() ||
          typeof r['jobId'] !== 'string' || !r['jobId'] ||
          typeof r['ts'] !== 'string' || !Number.isFinite(Date.parse(r['ts']))) continue;
      if (Date.parse(r['ts']) > now) continue;
      const key = JSON.stringify([r['lane'], r['jobId']]);
      const previous = latest.get(key);
      if (!previous || Date.parse(r['ts']) >= Date.parse(previous['ts'] as string)) latest.set(key, r);
    } catch {
      // An interrupted append must not discard the rest of the ledger.
    }
  }
  const lanes = new Map<string, { jobs: number; prs: Map<string, boolean>; durations: number[] }>();
  for (const row of latest.values()) {
    const timestamp = typeof row['completedAt'] === 'string' ? Date.parse(row['completedAt']) : Date.parse(row['ts'] as string);
    if (!Number.isFinite(timestamp) || timestamp < sinceMs || timestamp > now) continue;
    if (project && (typeof row['project'] !== 'string' ||
        !(row['project'] === project || basename(row['project']) === project || row['project'].includes(project)))) continue;
    const lane = row['lane'] as string;
    const acc = lanes.get(lane) ?? { jobs: 0, prs: new Map<string, boolean>(), durations: [] };
    lanes.set(lane, acc);
    acc.jobs++;
    if (typeof row['prUrl'] === 'string' && row['prUrl'].trim()) {
      acc.prs.set(row['prUrl'], acc.prs.get(row['prUrl']) === true || row['merged'] === true);
    }
    if (typeof row['startedAt'] === 'string' && typeof row['completedAt'] === 'string') {
      const start = Date.parse(row['startedAt']);
      const end = Date.parse(row['completedAt']);
      if (Number.isFinite(start) && Number.isFinite(end) && end >= start) acc.durations.push(end - start);
    }
  }
  return [...lanes].sort(([a], [b]) => a.localeCompare(b)).map(([lane, acc]) => {
    const merged = [...acc.prs.values()].filter(Boolean).length;
    return {
      lane, jobs: acc.jobs, prs: acc.prs.size, merged,
      mergeRate: acc.prs.size ? merged / acc.prs.size : null,
      wallTimePerJobMs: acc.durations.length ? acc.durations.reduce((a, b) => a + b, 0) / acc.durations.length : null,
      prsPerHour: now > sinceMs ? acc.prs.size / ((now - sinceMs) / 3_600_000) : 0,
    };
  });
}

export function buildRollup(
  window: '1d' | '7d' | '30d',
  cfg: AshlrConfig,
  opts?: { project?: string },
): ActivityRollup {
  const now = Date.now();
  const sinceMs = now - windowToMs(window);
  const sinceIso = new Date(sinceMs).toISOString();

  // ── Collect usage events ─────────────────────────────────────────────────
  let events: UsageEvent[] = [];
  try {
    events = collectUsageEvents(sinceMs);
  } catch {
    // partial data ok
  }

  // ── Load the index ONCE ───────────────────────────────────────────────────
  // Reused for (a) reconciling mangled transcript paths to real repo paths and
  // (b) git commit counting — avoids the previous double loadIndex().
  let index: AshlrIndex | null = null;
  try {
    index = loadIndex();
  } catch {
    // missing index is fine — degrade to best-effort decode + no commits
  }

  // Build a lookup from the dash-normalized form of each indexed repo path to
  // its REAL path. Transcript events carry a LOSSY decode (every '-' became
  // '/'), but dashNormalize collapses both the real and the lossy form to the
  // same key, so we can recover the correct real path for dashed repo names.
  const realByNorm = new Map<string, string>();
  if (index) {
    for (const item of index.items) {
      if (item.kind !== 'repo') continue;
      realByNorm.set(dashNormalize(item.path), item.path);
    }
  }

  // Reconcile each event's (possibly mangled) project path to the real index
  // path so token activity joins the git-commit activity on the SAME key and
  // by-project labels/--project matching work for dashed repos. Falls back to
  // the original decode when there is no index match.
  if (realByNorm.size > 0) {
    for (const ev of events) {
      if (!ev.project) continue;
      const real = realByNorm.get(dashNormalize(ev.project));
      if (real) ev.project = real;
    }
  }

  // ── Optional project filter ──────────────────────────────────────────────
  const projectFilter = opts?.project?.trim();
  // Reuse indexed origins rather than guessing a slug from a checkout's name
  // (especially worktrees). This performs no new git or network reads.
  const matchedRepos = index && projectFilter ? indexedRepos(index, projectFilter) : [];
  const hopRepos = matchedRepos.length > 0 ? matchedRepos.flatMap((item) => {
    const repo = item.remote ? parseGithubRemote(item.remote) : null;
    return repo ? [repo] : [];
  }) : undefined;
  const hops = collectHopEvents();
  const hopEfficiency = buildHopRollup(hops.events, {
    sinceMs, untilMs: now, project: projectFilter, repos: hopRepos, sourceState: hops.state,
  });
  if (projectFilter) {
    events = events.filter((e) => {
      if (!e.project) return false;
      return (
        e.project === projectFilter ||
        basename(e.project) === projectFilter ||
        e.project.includes(projectFilter)
      );
    });
  }

  // ── Aggregation maps ─────────────────────────────────────────────────────

  // project key -> ProjectActivity accumulator
  const projectMap = new Map<string, {
    sessions: Set<string>;  // session file paths (for distinct count)
    tokenEvidence?: import('../types.js').RunTokenEvidence;
    tokensIn: number;
    tokensOut: number;
    estCostUsd: number;
    lastActive: string | null;
  }>();

  // YYYY-MM-DD -> DailyUsage accumulator
  const dayMap = new Map<string, {
    tokenEvidence?: import('../types.js').RunTokenEvidence;
    tokensIn: number;
    tokensOut: number;
    estCostUsd: number;
    sessions: Set<string>;
    cacheRead: number;
    cacheWrite: number;
  }>();

  // model id -> ModelUsage accumulator
  const modelMap = new Map<string, {
    tokenEvidence?: import('../types.js').RunTokenEvidence;
    tokensIn: number;
    tokensOut: number;
    estCostUsd: number;
    calls: number;
    cacheRead: number;
    cacheWrite: number;
  }>();

  // Grand totals
  let totalTokenEvidence: import('../types.js').RunTokenEvidence | undefined = neutralTokenEvidence();
  let totalTokensIn  = 0;
  let totalTokensOut = 0;
  let totalCost      = 0;
  // Track distinct session files globally for totals.sessions
  const allSessions = new Set<string>();

  for (const ev of events) {
    const cost = estCostUsd(modelToProviderKey(ev.model), ev.tokensIn, ev.tokensOut);

    // Grand totals
    totalTokenEvidence = mergeTokenEvidence({ tokensIn: totalTokensIn, tokensOut: totalTokensOut, tokenEvidence: totalTokenEvidence }, ev);
    totalTokensIn  += ev.tokensIn;
    totalTokensOut += ev.tokensOut;
    totalCost      += cost;

    // Session key: for 'claude' events the session file is implicit per-event
    // grouping; we use (project + day) as a session proxy when we don't have
    // the actual filename, but usage-source may embed it in model/ts combos.
    // For simplicity, use a session key = project + day to count sessions.
    const day = rollupDay(ev.ts);
    const sessionKey = `${ev.project ?? '__none__'}::${day}`;
    allSessions.add(sessionKey);

    // ── Per-project ────────────────────────────────────────────────────────
    const proj = ev.project ?? '__unknown__';
    if (!projectMap.has(proj)) {
      projectMap.set(proj, { sessions: new Set(), tokensIn: 0, tokensOut: 0, tokenEvidence: neutralTokenEvidence(), estCostUsd: 0, lastActive: null });
    }
    const pa = projectMap.get(proj)!;
    pa.sessions.add(sessionKey);
    pa.tokenEvidence = mergeTokenEvidence(pa, ev);
    pa.tokensIn  += ev.tokensIn;
    pa.tokensOut += ev.tokensOut;
    pa.estCostUsd += cost;
    if (pa.lastActive === null || ev.ts > pa.lastActive) {
      pa.lastActive = ev.ts;
    }

    // ── Per-day ────────────────────────────────────────────────────────────
    if (!dayMap.has(day)) {
      dayMap.set(day, { tokensIn: 0, tokensOut: 0, tokenEvidence: neutralTokenEvidence(), estCostUsd: 0, sessions: new Set(), cacheRead: 0, cacheWrite: 0 });
    }
    const du = dayMap.get(day)!;
    du.tokenEvidence = mergeTokenEvidence(du, ev);
    du.tokensIn  += ev.tokensIn;
    du.tokensOut += ev.tokensOut;
    du.estCostUsd += cost;
    du.sessions.add(sessionKey);
    du.cacheRead  += ev.cacheRead;
    du.cacheWrite += ev.cacheWrite;

    // ── Per-model ──────────────────────────────────────────────────────────
    const modelKey = ev.model || 'unknown';
    if (!modelMap.has(modelKey)) {
      modelMap.set(modelKey, { tokensIn: 0, tokensOut: 0, tokenEvidence: neutralTokenEvidence(), estCostUsd: 0, calls: 0, cacheRead: 0, cacheWrite: 0 });
    }
    const mu = modelMap.get(modelKey)!;
    mu.tokenEvidence = mergeTokenEvidence(mu, ev);
    mu.tokensIn  += ev.tokensIn;
    mu.tokensOut += ev.tokensOut;
    mu.estCostUsd += cost;
    mu.calls++;
    mu.cacheRead  += ev.cacheRead;
    mu.cacheWrite += ev.cacheWrite;
  }

  // ── Git commit counts (single pass) ──────────────────────────────────────
  // For each indexed repo matching the (optional) project filter, count commits
  // within the window EXACTLY ONCE. Derive totalCommits by summing the map, and
  // seed commit-only project buckets in the same pass. Reuses the index loaded
  // above — no second loadIndex(), no second countCommitsSince() per repo.
  const commitsByProject = new Map<string, number>();
  let totalCommits = 0;

  if (index) {
    for (const item of indexedRepos(index, projectFilter)) {
      const repoCommits = countCommitsSince(item.path, sinceMs);
      if (repoCommits <= 0) continue;

      commitsByProject.set(item.path, repoCommits);
      totalCommits += repoCommits;

      // Seed a minimal project entry for commit-only repos (no token events),
      // carrying lastActive from the repo's last commit. Token-active repos
      // already have an entry keyed on the reconciled real path.
      if (!projectMap.has(item.path)) {
        projectMap.set(item.path, {
          sessions: new Set(),
          tokensIn: 0,
          tokensOut: 0,
          estCostUsd: 0,
          lastActive: item.git?.lastCommit ?? null,
        });
      }
    }
  }

  // ── Freeze byProject ─────────────────────────────────────────────────────
  const byProject: ProjectActivity[] = [];
  for (const [proj, pa] of projectMap.entries()) {
    byProject.push({
      project: proj,
      sessions: pa.sessions.size,
      commits: commitsByProject.get(proj) ?? 0,
      ...( pa.tokenEvidence ? { tokenEvidence: pa.tokenEvidence } : {}),
      tokensIn: pa.tokensIn,
      tokensOut: pa.tokensOut,
      estCostUsd: pa.estCostUsd,
      lastActive: pa.lastActive,
    });
  }
  // Sort by cost desc, then tokens desc
  byProject.sort((a, b) =>
    b.estCostUsd !== a.estCostUsd
      ? b.estCostUsd - a.estCostUsd
      : (b.tokensIn + b.tokensOut) - (a.tokensIn + a.tokensOut),
  );

  // ── Freeze byDay (ascending) ──────────────────────────────────────────────
  const byDay: DailyUsage[] = [];
  for (const [day, du] of dayMap.entries()) {
    const dayCacheHitRate = (du.tokensIn + du.cacheRead) > 0
      ? du.cacheRead / (du.tokensIn + du.cacheRead)
      : 0;
    byDay.push({
      day,
      ...( du.tokenEvidence ? { tokenEvidence: du.tokenEvidence } : {}),
      tokensIn: du.tokensIn,
      tokensOut: du.tokensOut,
      estCostUsd: du.estCostUsd,
      sessions: du.sessions.size,
      cacheRead: du.cacheRead,
      cacheWrite: du.cacheWrite,
      cacheHitRate: dayCacheHitRate,
    });
  }
  byDay.sort((a, b) => a.day.localeCompare(b.day));

  // ── Freeze byModel (desc by cost) ────────────────────────────────────────
  const byModel: ModelUsage[] = [];
  for (const [model, mu] of modelMap.entries()) {
    const modelCacheHitRate = (mu.tokensIn + mu.cacheRead) > 0
      ? mu.cacheRead / (mu.tokensIn + mu.cacheRead)
      : 0;
    byModel.push({
      model,
      ...( mu.tokenEvidence ? { tokenEvidence: mu.tokenEvidence } : {}),
      tokensIn: mu.tokensIn,
      tokensOut: mu.tokensOut,
      estCostUsd: mu.estCostUsd,
      calls: mu.calls,
      cacheRead: mu.cacheRead,
      cacheWrite: mu.cacheWrite,
      cacheHitRate: modelCacheHitRate,
    });
  }
  byModel.sort((a, b) =>
    b.estCostUsd !== a.estCostUsd
      ? b.estCostUsd - a.estCostUsd
      : (b.tokensIn + b.tokensOut) - (a.tokensIn + a.tokensOut),
  );

  // ── Budget alert ──────────────────────────────────────────────────────────
  const budget = evalBudget(
    { spentUsd: totalCost, spentTokens: totalTokensIn + totalTokensOut },
    cfg,
    window,
  );

  saveCommitHistory();

  return {
    window,
    since: sinceIso,
    hopEfficiency,
    totals: {
      ...(totalTokenEvidence ? { tokenEvidence: totalTokenEvidence } : {}),
      tokensIn:   totalTokensIn,
      tokensOut:  totalTokensOut,
      estCostUsd: totalCost,
      sessions:   allSessions.size,
      commits:    totalCommits,
    },
    byProject,
    byDay,
    byModel,
    byLane: rollupJobLanes(sinceMs, now, projectFilter),
    budget,
  };
}

// ---------------------------------------------------------------------------
// Async + cached entry points for request handlers
// ---------------------------------------------------------------------------

/**
 * buildRollup, but the only expensive part it controls — one `git log` per
 * stale repo — runs as async, bounded-concurrency spawns first, so the
 * synchronous pass that follows finds a warm commit cache. Usage-event
 * collection (usage-source.ts) is still synchronous; request paths that must
 * never block go through getCachedRollup, whose refresh can be handed to the
 * read-projection worker. Never throws.
 */
export async function buildRollupAsync(
  window: '1d' | '7d' | '30d',
  cfg: AshlrConfig,
  opts?: { project?: string },
): Promise<ActivityRollup> {
  try {
    const index = loadIndex();
    if (index) {
      const repos = indexedRepos(index, opts?.project?.trim() || undefined).map((item) => item.path);
      await warmCommitCounts(repos, Date.now() - windowToMs(window));
    }
  } catch {
    // A cold cache just means buildRollup pays for the spawns itself.
  }
  return buildRollup(window, cfg, opts);
}

/** Fresh for this long; then served stale while one refresh runs. */
export const ROLLUP_CACHE_TTL_MS = 60_000;
/** Older than this, a caller waits for a recompute instead of reading stale. */
export const ROLLUP_CACHE_MAX_STALE_MS = 10 * 60_000;

export interface CachedRollup {
  rollup: ActivityRollup;
  /** True when older than ROLLUP_CACHE_TTL_MS (a refresh is in flight). */
  stale: boolean;
  /** Milliseconds since the rollup was computed. */
  ageMs: number;
}

interface RollupCacheEntry {
  value: ActivityRollup | null;
  computedAt: number;
  inFlight: Promise<ActivityRollup> | null;
}

const rollupCache = new Map<string, RollupCacheEntry>();

/**
 * Key on everything that relocates the sources collectUsageEvents reads, so
 * a relocated HOME (tests, `ashlr` under another user) never reads another
 * home's cached numbers.
 */
function rollupCacheKey(window: string, project: string | undefined): string {
  return JSON.stringify([
    window,
    project ?? '',
    homedir(),
    process.env['ASHLR_HOME'] ?? '',
    process.env['CLAUDE_PROJECTS_DIR'] ?? '',
    process.env['CODEX_HOME'] ?? '',
  ]);
}

/**
 * Re-evaluate the budget against the CALLER's config: the cached token and
 * cost totals are config-independent, the budget verdict is not, and a cap
 * edited a second ago must show up now rather than after the TTL.
 */
function withCurrentBudget(rollup: ActivityRollup, cfg: AshlrConfig): ActivityRollup {
  try {
    return {
      ...rollup,
      budget: evalBudget(
        { spentUsd: rollup.totals.estCostUsd, spentTokens: rollup.totals.tokensIn + rollup.totals.tokensOut },
        cfg,
        rollup.window,
      ),
    };
  } catch {
    return rollup;
  }
}

/**
 * Stale-while-revalidate rollup for request handlers.
 *   - cold: await one computation (single-flight across concurrent callers);
 *   - fresh (< TTL): return immediately;
 *   - stale (< MAX_STALE): return immediately with `stale: true` and start
 *     one background refresh;
 *   - older: wait for a refresh (serving hour-old numbers as current is a lie).
 * `compute` defaults to buildRollupAsync; the Verse server passes a
 * read-projection-worker reader so the refresh never runs on the request
 * thread at all. A failed refresh keeps the last good value. Throws only when
 * there is no value at all and the computation fails.
 */
function rollupCacheEntry(window: string, project: string | undefined): RollupCacheEntry {
  const key = rollupCacheKey(window, project);
  let entry = rollupCache.get(key);
  if (!entry) {
    entry = { value: null, computedAt: 0, inFlight: null };
    rollupCache.set(key, entry);
  }
  return entry;
}

/** Start (or join) the entry's single-flight refresh. */
function refreshRollupEntry(entry: RollupCacheEntry, compute: () => Promise<ActivityRollup>): Promise<ActivityRollup> {
  if (entry.inFlight) return entry.inFlight;
  entry.inFlight = compute()
    .then((value) => {
      entry.value = value;
      entry.computedAt = Date.now();
      return value;
    })
    .finally(() => {
      entry.inFlight = null;
    });
  return entry.inFlight;
}

/**
 * The cached rollup WITHOUT ever waiting for, or computing, one on the
 * calling thread — for request paths that only decorate their answer with it
 * (the Verse cockpit's quota row). Returns the cached value (null when there
 * is none, or it is older than ROLLUP_CACHE_MAX_STALE_MS) and, when it is
 * missing or past ROLLUP_CACHE_TTL_MS, starts one background refresh through
 * `compute` — only if a `compute` is given: a caller without a worker gets
 * whatever another caller cached and never pays for the rollup itself (its
 * usage collection and per-repo git state reads are synchronous; the repos
 * are operator folders, see verse/folder-io.ts). Never throws.
 */
export function peekCachedRollup(
  window: '1d' | '7d' | '30d',
  cfg: AshlrConfig,
  opts: { compute?: () => Promise<ActivityRollup> } = {},
): CachedRollup | null {
  const entry = rollupCacheEntry(window, undefined);
  const now = Date.now();
  const ageMs = now - entry.computedAt;
  if (opts.compute && (entry.value === null || ageMs >= ROLLUP_CACHE_TTL_MS)) {
    void refreshRollupEntry(entry, opts.compute).catch(() => { /* keep serving the last good value */ });
  }
  if (entry.value === null || ageMs > ROLLUP_CACHE_MAX_STALE_MS) return null;
  return { rollup: withCurrentBudget(entry.value, cfg), stale: ageMs >= ROLLUP_CACHE_TTL_MS, ageMs };
}

export async function getCachedRollup(
  window: '1d' | '7d' | '30d',
  cfg: AshlrConfig,
  opts: { project?: string; compute?: () => Promise<ActivityRollup> } = {},
): Promise<CachedRollup> {
  const project = opts.project?.trim() || undefined;
  const current = rollupCacheEntry(window, project);
  const compute = opts.compute ?? (() => buildRollupAsync(window, cfg, project ? { project } : undefined));
  const refresh = (): Promise<ActivityRollup> => refreshRollupEntry(current, compute);

  const now = Date.now();
  if (current.value === null || now - current.computedAt > ROLLUP_CACHE_MAX_STALE_MS) {
    try {
      const value = await refresh();
      return { rollup: withCurrentBudget(value, cfg), stale: false, ageMs: 0 };
    } catch (err) {
      if (current.value === null) throw err;
      return { rollup: withCurrentBudget(current.value, cfg), stale: true, ageMs: Date.now() - current.computedAt };
    }
  }
  const ageMs = now - current.computedAt;
  if (ageMs >= ROLLUP_CACHE_TTL_MS) {
    void refresh().catch(() => { /* keep serving the last good value */ });
    return { rollup: withCurrentBudget(current.value, cfg), stale: true, ageMs };
  }
  return { rollup: withCurrentBudget(current.value, cfg), stale: false, ageMs };
}

/** Drop cached rollups and commit histories (tests; after a reindex). */
export function invalidateRollupCache(): void {
  rollupCache.clear();
  commitHistory.clear();
  commitHistoryLoaded = false;
  commitHistoryDirty = false;
  commitHistorySavedMs = 0;
}

// ---------------------------------------------------------------------------
// Merged-PR cost rollup (queue.v1 fleet_hop)
// ---------------------------------------------------------------------------
//
// RADAR-OTEL-COST (RQ-PLAN-OTEL-COST-B): tokens and dollars per merged PR by
// pool, feeding the coding pool cost feed (RQ-PARITY-COST-FEED).
//
// Source: the local fleet-hop spool written by emitFleetHop (fleet-hop.ts).
// The spool retains hops that PostHog delivery could not confirm, so the local
// view is a floor on spend, not the whole fleet's; the coverage counters
// (missingTokens, missingUsd, hops) let consumers judge completeness the same
// way the feed's own missing* fields do.
//
// Semantics mirror the feed contract (docs/router/README.md on the feed
// branch): a PR counts once any hop exits the 'merged' station; ALL of its
// recorded hops then contribute cost, whenever they happened, because no time
// filter runs before the PR join. opts.sinceMs filters the merged timestamp
// only, never the contributing hops. Re-emitted copies of one hop collapse on
// $insert_id, so identical replays stay idempotent. test:true hops are
// synthetic traffic and never count as spend. A hop without a pool labels its
// spend 'unknown' rather than dropping it, matching the feed's explicit
// 'unknown' dimension.
//
// METADATA ONLY in and out: hop properties are already allowlisted ids and
// counters (fleet-hop.ts); the rollup emits ids, timestamps and sums. No env,
// no credentials, never throws.

const MERGED_STATION = 'merged';
const UNKNOWN_POOL = 'unknown';
/** Cap on spool bytes scanned; a larger spool still contributes its prefix. */
const FLEET_HOP_SPOOL_MAX_BYTES = 32 * 1024 * 1024;
/**
 * Repo labels additionally allow '/' ('ashlrai/phantom'), matching the coding
 * pool cost feed's record label charset.
 */
const HOP_REPO_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/+~-]{0,199}$/;

interface FleetHopCostRow {
  pr: number | null;
  station: string;
  pool: string | null;
  repo: string | null;
  jobId: string | null;
  tokens: number | null;
  usd: number | null;
  /** Station exit timestamp; supplies mergedAt for merged hops. */
  ts: string;
  dedupKey: string;
  test: boolean;
}

interface PoolAcc {
  hops: number;
  jobs: Set<string>;
  tokens: number;
  usd: number;
  missingTokens: number;
  missingUsd: number;
}

/**
 * null and absent both mean unattributed. A present value that is not
 * id-shaped is malformed, so the whole hop is refused (returns undefined).
 */
function idOrAbsent(v: unknown): string | null | undefined {
  if (v === null || v === undefined) return null;
  return typeof v === 'string' && FLEET_HOP_ID_RE.test(v) ? v : undefined;
}

/** Prefer the station exit time; fall back to the event timestamp. */
function hopTimestamp(props: Record<string, unknown>, envelopeTs: unknown): string | null {
  for (const v of [props['exit_ts'], envelopeTs]) {
    if (typeof v === 'string' && Number.isFinite(Date.parse(v))) return v;
  }
  return null;
}

/**
 * Fallback dedup key for hops the emitter could not tag ($insert_id absent).
 * Covers byte-identical re-emits of the same station exit.
 */
function stableHopIdentity(props: Record<string, unknown>): string {
  return JSON.stringify([
    props['job_id'], props['pr'], props['station'], props['enter_ts'],
    props['exit_ts'], props['pool'], props['tokens'], props['usd'],
  ]);
}

/** Reduce an emitted fleet_hop envelope to cost fields, or null when malformed. */
function hopCostRow(value: unknown): FleetHopCostRow | null {
  const envelope = asObservabilityRecord(value);
  if (!envelope || envelope['event'] !== FLEET_HOP_EVENT) return null;
  const p = asObservabilityRecord(envelope['properties']);
  if (!p) return null;

  const station = idOrAbsent(p['station']);
  const ts = hopTimestamp(p, envelope['timestamp']);
  if (!station || !ts) return null;
  const pool = idOrAbsent(p['pool']);
  const repo = p['repo'] === null || p['repo'] === undefined
    ? null
    : typeof p['repo'] === 'string' && HOP_REPO_RE.test(p['repo']) ? p['repo'] : undefined;
  const jobId = idOrAbsent(p['job_id']);
  if (pool === undefined || repo === undefined || jobId === undefined) return null;
  const insertId = p['$insert_id'];

  return {
    pr: isPositiveSafeInt(p['pr']) ? p['pr'] : null,
    station,
    pool,
    repo,
    jobId,
    tokens: isNonNegativeFinite(p['tokens']) ? p['tokens'] : null,
    usd: isNonNegativeFinite(p['usd']) ? p['usd'] : null,
    ts,
    dedupKey: typeof insertId === 'string' && insertId.length > 0
      ? `i:${insertId}` : `c:${stableHopIdentity(p)}`,
    test: p['test'] === true,
  };
}

/**
 * Read the local fleet-hop spool as raw parsed rows. Malformed JSON lines
 * surface as null elements so buildMergedPrCostRollup can count them as
 * invalidDropped; at most FLEET_HOP_SPOOL_MAX_BYTES are scanned. Never throws.
 */
export function collectFleetHopEvents(opts: { spoolPath?: string } = {}): unknown[] {
  const events: unknown[] = [];
  try {
    const path = opts.spoolPath ?? fleetHopSpoolPath();
    const st = statSync(path);
    if (!st.isFile()) return events;
    const size = Math.min(st.size, FLEET_HOP_SPOOL_MAX_BYTES);
    const fd = openSync(path, 'r');
    try {
      const buf = Buffer.alloc(size);
      let offset = 0;
      while (offset < size) {
        const n = readSync(fd, buf, offset, size - offset, null);
        if (n <= 0) break;
        offset += n;
      }
      for (const line of buf.toString('utf8', 0, offset).split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          events.push(JSON.parse(trimmed));
        } catch {
          events.push(null);
        }
      }
    } finally {
      closeSync(fd);
    }
  } catch {
    // Missing or unreadable spool: an empty feed, never a thrown rollup.
  }
  return events;
}

/**
 * Tokens and dollars per merged PR by pool, over parsed fleet_hop envelopes.
 * Pure: callers may pass fixture events directly, or the rows
 * collectFleetHopEvents returns. A PR joins once a hop exits 'merged' at or
 * after opts.sinceMs (when given); every attributed hop then counts.
 */
export function buildMergedPrCostRollup(
  input: readonly unknown[],
  opts: { sinceMs?: number } = {},
): MergedPrCostRollup {
  const rollup: MergedPrCostRollup = {
    schemaVersion: 1,
    hops: 0,
    invalidDropped: 0,
    duplicatesDropped: 0,
    testDropped: 0,
    mergedPrs: [],
  };

  const seen = new Set<string>();
  const rows: FleetHopCostRow[] = [];
  for (const value of input) {
    const row = hopCostRow(value);
    if (row === null) { rollup.invalidDropped++; continue; }
    if (seen.has(row.dedupKey)) { rollup.duplicatesDropped++; continue; }
    seen.add(row.dedupKey);
    if (row.test) { rollup.testDropped++; continue; }
    rollup.hops++;
    rows.push(row);
  }

  // A PR counts as merged when any hop exits the merged station in window.
  const mergedAtByPr = new Map<number, string>();
  for (const row of rows) {
    if (row.pr === null || row.station !== MERGED_STATION) continue;
    const ms = Date.parse(row.ts);
    if (opts.sinceMs !== undefined && ms < opts.sinceMs) continue;
    const prior = mergedAtByPr.get(row.pr);
    if (prior === undefined || ms < Date.parse(prior)) mergedAtByPr.set(row.pr, row.ts);
  }
  if (mergedAtByPr.size === 0) return rollup;

  const byPr = new Map<number, { repo: string | null; jobs: Set<string>; pools: Map<string, PoolAcc> }>();
  for (const row of rows) {
    if (row.pr === null || !mergedAtByPr.has(row.pr)) continue;
    let pr = byPr.get(row.pr);
    if (!pr) {
      pr = { repo: null, jobs: new Set(), pools: new Map() };
      byPr.set(row.pr, pr);
    }
    if (pr.repo === null && row.repo !== null) pr.repo = row.repo;
    if (row.jobId !== null) pr.jobs.add(row.jobId);
    const label = row.pool ?? UNKNOWN_POOL;
    let acc = pr.pools.get(label);
    if (!acc) {
      acc = { hops: 0, jobs: new Set(), tokens: 0, usd: 0, missingTokens: 0, missingUsd: 0 };
      pr.pools.set(label, acc);
    }
    acc.hops++;
    if (row.jobId !== null) acc.jobs.add(row.jobId);
    if (row.tokens === null) acc.missingTokens++; else acc.tokens += row.tokens;
    if (row.usd === null) acc.missingUsd++; else acc.usd += row.usd;
  }

  for (const [prNumber, pr] of byPr) {
    const byPool: MergedPrPoolCost[] = [...pr.pools.entries()]
      .map(([pool, a]) => ({
        pool,
        hops: a.hops,
        jobs: [...a.jobs].sort(),
        tokens: a.tokens,
        usd: a.usd,
        missingTokens: a.missingTokens,
        missingUsd: a.missingUsd,
      }))
      .sort((a, b) => a.pool.localeCompare(b.pool));
    const totals = { hops: 0, tokens: 0, usd: 0, missingTokens: 0, missingUsd: 0 };
    for (const a of byPool) {
      totals.hops += a.hops;
      totals.tokens += a.tokens;
      totals.usd += a.usd;
      totals.missingTokens += a.missingTokens;
      totals.missingUsd += a.missingUsd;
    }
    const merged: MergedPrCost = {
      pr: prNumber,
      repo: pr.repo,
      mergedAt: mergedAtByPr.get(prNumber)!,
      jobs: [...pr.jobs].sort(),
      totals,
      byPool,
    };
    rollup.mergedPrs.push(merged);
  }
  rollup.mergedPrs.sort((a, b) => a.mergedAt.localeCompare(b.mergedAt) || a.pr - b.pr);
  return rollup;
}

/**
 * File-backed entry point: read the fleet-hop spool, then roll up. opts.window
 * is a convenience for sinceMs = now - windowToMs(window); an explicit
 * opts.sinceMs wins. With neither, every merged PR in the spool counts.
 */
export function mergedPrCostRollupFromSpool(
  opts: { spoolPath?: string; window?: '1d' | '7d' | '30d'; sinceMs?: number } = {},
): MergedPrCostRollup {
  const sinceMs = opts.sinceMs ?? (opts.window ? Date.now() - windowToMs(opts.window) : undefined);
  return buildMergedPrCostRollup(
    collectFleetHopEvents(opts),
    sinceMs === undefined ? {} : { sinceMs },
  );
}
