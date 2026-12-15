/**
 * empty-retry.ts — dispatchd's per-job empty-retry lane blocks
 * (contrib/mac/launch_precheck.py `empty_retry_blocks` + `read_attempts`,
 * applied per ready row in contrib/mac/dispatchd.py's launch fill).
 *
 * A job whose latest finished attempt came back `empty` with a typed
 * capability/provider failure blocks that attempt's lane for the same task
 * or prompt for 24 hours — re-cuts under a new id, a re-route or a newer
 * base do not reset the bound, and only included-cost lanes may take the
 * retry (`empty_retry_requires_included_capacity`). Two unexplained Devin
 * exit-1 empties for the same work also block that lane. dispatchd computes the
 * blocks from metrics/jobs.jsonl plus a bounded tail scan of each recent
 * empty attempt's <job>.log for the gh-sandbox signature, and only when the
 * repo clone's `git rev-parse refs/remotes/origin/HEAD` resolves — a missing
 * clone or unresolvable ref fails open to no blocks.
 *
 * The replay cannot see dispatchd's per-tick caches, so this module reads
 * the same files the other market-input readers do: the jobs ledger tail
 * the caller already bounded, each ready row's own prompt cell (dispatchd's
 * `rd(f[4])` — no fallback), one local `git rev-parse` per distinct repo
 * cell and the runs-root <job>.log tails. Everything is injectable so the
 * whole gate stays hermetic in tests. Off the dispatchd host — no
 * ~/Projects/ashlrai checkout root — the function returns undefined and
 * every consumer keeps the gate unmodelled, exactly like readReadyAdmission.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { open, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ledgerEventName, ledgerJobId } from './empty-cause.js';
import { isNodePoolLedgerRow } from './jobs-ledger-dialect.js';
import { MARKET_REASON_CODE, parseReadyMarketRows } from './unfed-market.js';

const execFileAsync = promisify(execFile);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** launch_precheck `_EMPTY_RETRY_REASONS` plus the log-scan-only capability code. */
const EMPTY_RETRY_REASONS: ReadonlySet<string> = new Set([
  'provider_authentication', 'provider_rate_limit', 'provider_usage_limit',
  'provider_credits_exhausted', 'sandbox_denied', 'tool_missing',
  'empty_capability_gh_unavailable',
]);

/** dispatchd.py devin_failure() labels that imply a recoverable reroute target. */
const DEVIN_EMPTY_RETRY_REASON = new Map<string, string>([
  ['authentication', 'provider_authentication'],
  ['quota', 'provider_usage_limit'],
]);

/** launch_precheck `TASK_MIN_CHARS`: shorter normalized task text proves nothing. */
const TASK_MIN_CHARS = 16;
/** launch_precheck's evidence window: a finish older than a day never blocks. */
const RETRY_WINDOW_S = 86_400;
/** read_attempts' log scan: last 20 KB of <job>.log, mtime within 120 s of the finish. */
const LOG_TAIL_BYTES = 20_000;
const LOG_MTIME_SLACK_S = 120;
/** capability_failure()'s gh-sandbox signature, ported verbatim. */
const CAPABILITY_GH_UNAVAILABLE =
  /^.*(?:(?:error reading|failed to read) configuration:.*[/\\]gh[/\\]|gh:).*(?:operation not permitted|permission denied|command not found).*$/im;
const JOB_LOG_ID = /^[A-Za-z0-9._-]+$/;
const BASE_SHA = /^[0-9a-f]{40,64}$/;

/** Per-job lane -> failure reason maps for ready rows with live retry evidence. */
export type ReadyRetryBlocks = ReadonlyMap<string, ReadonlyMap<string, string>>;

const sha256Hex = (text: string): string =>
  createHash('sha256').update(text, 'utf8').digest('hex');

/** Python str.splitlines() boundaries (\n \r \r\n \x0b \x0c \x1c-\x1e \x85 \u2028 \u2029). */
// eslint-disable-next-line no-control-regex -- Python's splitlines break set is the point
const LINE_BREAK = /\r\n|[\n\r\x0b\x0c\x1c-\x1e\x85\u2028\u2029]/;

/**
 * Port of launch_precheck `latest_attempts`: fold the jobs ledger into each
 * job's latest finished attempt. A claim row invalidates older finish
 * evidence for the same job (a newer unfinished claim means the old log
 * evidence no longer describes the current attempt), and a finish merges
 * over its claim so claim-carried identity fields (repo, task_hash,
 * prompt_hash, base_sha) survive onto the finish row. Insertion order is
 * finish order — a re-finish after a re-claim moves to the end, matching
 * the Python dict's pop/set behavior.
 */
export function latestJobAttempts(
  rows: readonly unknown[],
  previous?: Map<unknown, Record<string, unknown>>,
): Map<unknown, Record<string, unknown>> {
  const claims = new Map<unknown, Record<string, unknown>>();
  const latest = new Map<unknown, Record<string, unknown>>();
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const key = row['job'];
    if (row['event'] === 'claim') {
      claims.set(key, row);
      const finish = latest.get(key);
      if (previous && finish !== undefined) {
        if (devinExitOneEmpty(finish)) previous.set(key, finish);
        else previous.delete(key);
      }
      latest.delete(key);
    }
    if (row['event'] === 'finish') latest.set(key, { ...claims.get(key), ...row });
  }
  return latest;
}

function devinExitOneEmpty(row: Record<string, unknown>): boolean {
  return row['lane'] === 'devin' && row['empty'] === true && row['exit_code'] === 1
    && (row['failure_class'] == null || row['failure_class'] === 'failed_empty_unknown')
    && (row['failure_reason'] == null || row['failure_reason'] === 'agent_exit_nonzero')
    && row['pool_error'] == null && row['capability_failure'] == null;
}

/**
 * Port of launch_precheck `empty_retry_blocks`: the lane -> reason map a
 * ready row's claim identity blocks. `identity` is the with_prompt result —
 * {} (falsy) when the repo's origin/HEAD did not resolve, which fails open
 * to no blocks exactly like dispatchd. `attempts` is the iterable of merged
 * latest-attempt rows (latestJobAttempts().values()); `nowS` is epoch
 * seconds. Last matching finish wins per lane.
 */
export function emptyRetryBlocks(
  identity: Record<string, unknown> | null | undefined,
  attempts: Iterable<Record<string, unknown>>,
  nowS: number,
  previous?: ReadonlyMap<unknown, Record<string, unknown>>,
): Map<string, string> {
  const blocked = new Map<string, string>();
  // Python `not identity`: with_prompt's fail-open {} is falsy there but
  // truthy here, so the empty-object case needs the explicit key check.
  if (!identity || Object.keys(identity).length === 0) return blocked;
  const matchingStamp = (row: Record<string, unknown>): number | null => {
    const same = (Boolean(identity['task_hash']) && row['task_hash'] === identity['task_hash'])
      || (Boolean(identity['prompt_hash']) && row['prompt_hash'] === identity['prompt_hash']);
    if (!same || row['repo'] !== identity['repo']) return null;
    const stamp = isoEpochSeconds(row['ts']);
    return stamp !== null && nowS - stamp >= 0 && nowS - stamp < RETRY_WINDOW_S ? stamp : null;
  };
  let devinAttempts = 0;
  for (const row of attempts) {
    const stamp = matchingStamp(row);
    if (stamp === null || row['empty'] !== true || typeof row['lane'] !== 'string') continue;
    // Python `a or b`: the first truthy value wins, then the str check gates.
    const reason = (row['capability_failure'] || row['failure_reason']) as unknown;
    const mapped = typeof reason === 'string' && EMPTY_RETRY_REASONS.has(reason)
      ? reason
      : typeof row['failure_class'] === 'string'
        ? DEVIN_EMPTY_RETRY_REASON.get(row['failure_class']) ?? null
        : null;
    if (mapped !== null) {
      blocked.set(row['lane'], mapped);
    } else if (typeof row['job'] === 'string' && devinExitOneEmpty(row)) {
      devinAttempts++;
      const prior = previous?.get(row['job']);
      const priorStamp = prior ? matchingStamp(prior) : null;
      if (priorStamp !== null && priorStamp < stamp) devinAttempts++;
    }
  }
  if (devinAttempts >= 2 && !blocked.has('devin')) blocked.set('devin', 'devin_exit_1_empty_repeated');
  return blocked;
}

/**
 * Port of launch_precheck `task_hash`: sha256 of the normalized
 * `<job> (attrs): <task>` text — the job id inside the text becomes
 * `<job>`, attrs and whitespace/case differences are excluded, and text
 * under TASK_MIN_CHARS proves nothing (null, fail open).
 */
export function taskHash(job: string, prompt: string): string | null {
  const prefix = `${job} (`;
  const line = prompt.split(LINE_BREAK).find(t => t.startsWith(prefix)) ?? '';
  const cut = line.indexOf('): ');
  if (cut < 0) return null;
  // Python str.replace is a literal all-occurrences replace; split/join matches it.
  const text = line.slice(cut + 3).split(job).join('<job>').toLowerCase()
    // Python str.split() treats Unicode whitespace plus \x1c-\x1f and \x85 as
    // separators; JS \s additionally covers \ufeff, which Python does not.
    // eslint-disable-next-line no-control-regex -- matching Python's str.split() separator set is the point
    .split(/[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\x85\u001c-\u001f]+/)
    .filter(part => part !== '').join(' ');
  if ([...text].length < TASK_MIN_CHARS) return null;
  return sha256Hex(text);
}

/**
 * datetime.fromisoformat(str(ts).replace('Z','+00:00')) with the tzinfo
 * requirement empty_retry_blocks applies: only tz-aware ISO instants count.
 * Returns epoch seconds or null where Python would raise or produce a
 * naive stamp. Accepts the strftime '%Y-%m-%dT%H:%M:%S%z' shape dispatchd's
 * own writers emit (offset without a colon) as well as 'Z' and '+HH:MM'.
 */
function isoEpochSeconds(value: unknown): number | null {
  if (typeof value !== 'string' || value.length > 64) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d+))?)?(Z|[+-]\d{2}:?\d{2})$/.exec(value);
  if (match === null) return null;
  const [, y, mo, d, h, mi, s, frac, zone] = match;
  const year = Number(y), month = Number(mo), day = Number(d);
  const hour = Number(h), minute = Number(mi), second = s === undefined ? 0 : Number(s);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null;
  // Real-calendar check: Python fromisoformat rejects e.g. February 30.
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day > daysInMonth) return null;
  const ms = frac === undefined ? 0 : Number((frac + '000').slice(0, 3));
  let offsetMin = 0;
  if (zone !== 'Z') {
    const digits = zone.slice(1).replace(':', '');
    const oh = Number(digits.slice(0, 2)), om = Number(digits.slice(2, 4));
    if (oh > 23 || om > 59) return null;
    offsetMin = (zone.startsWith('-') ? -1 : 1) * (oh * 60 + om);
  }
  return Date.UTC(year, month - 1, day, hour, minute, second, ms) / 1000 - offsetMin * 60;
}

/** The filesystem/exec seams a caller may substitute; all default to local probes. */
export interface EmptyRetryIo {
  /** Directory probe matching os.path.isdir — false on any error. */
  isDirectory?: (path: string) => Promise<boolean>;
  /** dispatchd's rd(f[4]) for one prompt cell: full text, '' on any failure
   * (missing file, unreadable, over the read bound, non-UTF-8 — Python's
   * strict text read raises and rd returns its default). */
  readPrompt?: (path: string) => Promise<string>;
  /** stat probe for the log-backfill mtime/size check; null on any error. */
  statFile?: (path: string) => Promise<{ mtimeMs: number; size: number } | null>;
  /** Last maxBytes of a file decoded utf8-lossy (Python 'replace'); null on error. */
  readTail?: (path: string, maxBytes: number) => Promise<string | null>;
  /** `git -C <repoDir> rev-parse --verify refs/remotes/origin/HEAD^{commit}`
   * stdout, or null on any failure/timeout — attempt_identity's runner. */
  gitBase?: (repoDir: string) => Promise<string | null>;
}

export interface EmptyRetryReadOptions {
  /** The home dispatchd's H expands to; defaults to os.homedir(). */
  home?: string;
  /** Evaluation instant (epoch ms); defaults to Date.now. */
  now?: number;
  io?: EmptyRetryIo;
}

async function probeIsDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function probeStatFile(path: string): Promise<{ mtimeMs: number; size: number } | null> {
  try {
    const info = await stat(path);
    return info.isFile() ? { mtimeMs: info.mtimeMs, size: info.size } : null;
  } catch {
    return null;
  }
}

/** rd() semantics: dispatchd reads the prompt in text mode — strict decode,
 * UTF-8 BOM retained (matching Python's open(..., encoding='utf-8')),
 * universal newlines (\r\n and \r collapse to \n), whole file, no bound —
 * and '' on any failure. The newline translation matters: the ledger's
 * prompt_hash was computed over the translated text, so hashing raw bytes
 * would never match a CRLF prompt; the BOM matters the same way — rd()
 * keeps the leading \uFEFF and so must this read. */
async function probeReadPrompt(path: string): Promise<string> {
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    return decoder.decode(await readFile(path)).replace(/\r\n?/g, '\n');
  } catch {
    return '';
  }
}

/** Raw tail bytes decoded utf8-lossy — Python's decode('utf-8', 'replace'). */
async function probeReadTail(path: string, maxBytes: number): Promise<string | null> {
  try {
    const info = await stat(path);
    if (!info.isFile()) return null;
    const handle = await open(path, 'r');
    try {
      const size = (await handle.stat()).size;
      const length = Math.min(maxBytes, size);
      const buf = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buf, 0, length, size - length);
      return buf.toString('utf8', 0, bytesRead);
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

/** attempt_identity's runner: one bounded local rev-parse, no fetch. */
async function probeGitBase(repoDir: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git',
      ['-C', repoDir, 'rev-parse', '--verify', 'refs/remotes/origin/HEAD^{commit}'],
      { timeout: 2000, maxBuffer: 4096, encoding: 'utf8' });
    return stdout.trim();
  } catch {
    return null;
  }
}

/**
 * read_attempts' log backfill: a latest attempt that finished `empty`
 * without a typed capability_failure can still carry the gh-sandbox
 * signature in the tail of its <job>.log — dispatchd scans the last 20 KB
 * when the log mtime agrees with the finish timestamp, then stamps
 * `empty_capability_gh_unavailable` onto that finish row. Mutates the
 * merged latest-attempt rows in place, exactly like read_attempts mutates
 * the ledger rows before empty_retry_blocks folds them.
 */
async function backfillCapabilityFailures(
  latest: ReadonlyMap<unknown, Record<string, unknown>>,
  root: string,
  nowS: number,
  statFile: (path: string) => Promise<{ mtimeMs: number; size: number } | null>,
  readTail: (path: string, maxBytes: number) => Promise<string | null>,
): Promise<void> {
  for (const [job, row] of latest) {
    if (row['empty'] !== true || 'capability_failure' in row) continue;
    if (typeof job !== 'string' || !JOB_LOG_ID.test(job)) continue;
    const at = isoEpochSeconds(row['ts']);
    // dispatchd judges this freshness on the wall clock, not the tick's NOW;
    // the report's injected instant is the same clock within read latency.
    if (at === null || !(nowS - at >= 0 && nowS - at < RETRY_WINDOW_S)) continue;
    const path = join(root, `${job}.log`);
    const info = await statFile(path);
    if (info === null || Math.abs(info.mtimeMs / 1000 - at) > LOG_MTIME_SLACK_S) continue;
    const tail = await readTail(path, LOG_TAIL_BYTES);
    if (tail !== null && CAPABILITY_GH_UNAVAILABLE.test(tail)) {
      row['capability_failure'] = 'empty_capability_gh_unavailable';
    }
  }
}

/**
 * Per-job empty-retry lane blocks for the ready rows the market replay can
 * see, keyed by job id with only non-empty lane->reason maps present. The
 * shape mirrors what dispatchd's `retry_blocks` gives choose per row:
 * `empty_retry_blocks(claim_identity(j, repo, f[4]), read_attempts(R), NOW)`.
 *
 * Undefined — the gate stays unmodelled — when there is no ready text or
 * jobs ledger to fold, or when ~/Projects/ashlrai is absent (the same
 * dispatchd-host probe readReadyAdmission applies). A repo whose
 * origin/HEAD does not resolve contributes no blocks, matching
 * attempt_identity's fail-open {}.
 */
export async function readReadyRetryBlocks(
  root: string, ready: string | null, routerQueue: string | null, jobsText: string | null,
  options: EmptyRetryReadOptions = {},
): Promise<ReadyRetryBlocks | undefined> {
  if (ready === null || jobsText === null) return undefined;
  const home = options.home ?? homedir();
  const io = options.io ?? {};
  const isDirectory = io.isDirectory ?? probeIsDirectory;
  const readPrompt = io.readPrompt ?? probeReadPrompt;
  const statFile = io.statFile ?? probeStatFile;
  const readTail = io.readTail ?? probeReadTail;
  const gitBase = io.gitBase ?? probeGitBase;
  const projectsRoot = join(home, 'Projects', 'ashlrai');
  if (!(await isDirectory(projectsRoot))) return undefined;
  const nowMs = options.now ?? Date.now();
  const nowS = nowMs / 1000;
  const { rows } = parseReadyMarketRows(ready, routerQueue);
  // First row per job id, like dispatchd's `seen` dedupe and readyHints.
  const jobs = new Map<string, { repo: string; prompt: string }>();
  for (const row of rows) {
    if (!jobs.has(row.id)) jobs.set(row.id, { repo: row.repoCell, prompt: row.prompt });
  }
  if (jobs.size === 0) return new Map();
  const [promptBodies, repoOk] = await Promise.all([
    Promise.all([...new Set([...jobs.values()].map(job => job.prompt))]
      .map(async path => [path, await readPrompt(path)] as const)),
    Promise.all([...new Set([...jobs.values()].map(job => job.repo))]
      .map(async repo => {
        const sha = await gitBase(join(projectsRoot, repo));
        return [repo, sha !== null && BASE_SHA.test(sha)] as const;
      })),
  ]);
  const promptText = new Map(promptBodies);
  const repoReady = new Map(repoOk);
  const ledger: unknown[] = [];
  for (const line of jobsText.split('\n')) {
    if (!line.trim()) continue;
    try {
      ledger.push(JSON.parse(line));
    } catch {
      // dispatchd's read_attempts skips unparseable lines the same way.
    }
  }
  const previous = new Map<unknown, Record<string, unknown>>();
  const latest = latestJobAttempts(ledger, previous);
  await backfillCapabilityFailures(latest, root, nowS, statFile, readTail);
  const out = new Map<string, Map<string, string>>();
  for (const [id, { repo, prompt }] of jobs) {
    // with_prompt(base_identities[repo], j, rd(prompt_path)): a resolved
    // origin/HEAD yields {repo, prompt_hash, task_hash?}; anything else is
    // the falsy {} that makes empty_retry_blocks return no blocks. base_sha
    // rides along in dispatchd's identity but this gate never reads it.
    const body = promptText.get(prompt) ?? '';
    const identity: Record<string, unknown> = {};
    if (repoReady.get(repo) === true) {
      identity['repo'] = repo;
      identity['prompt_hash'] = sha256Hex(body);
      const task = taskHash(id, body);
      if (task !== null) identity['task_hash'] = task;
    }
    const blocks = emptyRetryBlocks(identity, latest.values(), nowS, previous);
    if (blocks.size > 0) out.set(id, blocks);
  }
  return out;
}

/** Rows that can carry a verdict or supersede one — the prefilter keeps the
 * fold off JSON.parse for the ledger's unrelated telemetry. */
const SKIP_ROW =
  /"(?:event|type|kind)"\s*:\s*"(?:skipped_empty|finish|launch_terminal|publish|published|task_outcome|outcome)"/i;

const SAFE_JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * Resolution events that supersede an empty-gate skip verdict: the job's
 * attempt finished or the job published/merged, so the recorded decline no
 * longer describes its state and the gate re-decides on the next candidate
 * pass. `outcome` rows carrying `launched:false` are dispatchd's DONE-NOOP
 * declines — the job was refused, not resolved — so they do not supersede.
 * Claims and launches deliberately do not supersede: an in-flight attempt
 * has produced no new finish evidence, and the gate's own verdict for that
 * window (e.g. rebase_claim_in_flight) is still a decline.
 */
const SKIP_RESOLVED_EVENTS: ReadonlySet<string> = new Set([
  'finish', 'launch_terminal', 'publish', 'task_outcome',
]);

/**
 * dispatchd's job-level empty gate as the jobs ledger records it
 * (launch_precheck.empty_reason via dispatchd's per-candidate empty_gate and
 * restock's pick pass): a ready row whose job the gate already declined is
 * dead supply on every lane — dispatchd drops the line from ready.tsv and
 * each re-minted candidate re-emits a `skipped_empty` row naming the
 * standing reason, so the newest such row per job in the append-ordered
 * tail is the dispatcher's own current verdict (the same fold
 * `phm fleet dead-heads` applies, plus the resolution supersession a
 * supply count needs — dead-heads' last-skip-wins read can call a since-
 * resolved job dead).
 *
 * A row carrying a finite numeric `code` or `precheck_code` is a precheck
 * DONE-NOOP decline, not the empty gate, and `applied:false` is the gate's
 * dry run — the job still launched, so it vetoes the skip. Verdicts carry
 * no freshness bound of their own: the gate re-emits one per candidate
 * evaluation, unbounded reasons (upkeep_empty_same_base, the rebase
 * verdicts) have no 24h evidence horizon to expire against, and the
 * caller's bounded tail read is the evidence window — a verdict ages out
 * only when superseded or truncated. Returns job id -> blocked reason
 * code; reasons that are not MARKET_REASON_CODE-safe collapse to
 * 'skipped_empty'.
 */
export function emptyGateSkips(jobsText: string | null): Map<string, string> {
  const verdicts = new Map<string, string>();
  if (jobsText === null) return verdicts;
  for (const line of jobsText.split('\n')) {
    if (!SKIP_ROW.test(line)) continue;
    let row: Record<string, unknown>;
    try {
      const value: unknown = JSON.parse(line);
      if (!isRecord(value) || isNodePoolLedgerRow(value)) continue;
      row = value;
    } catch {
      continue;
    }
    const job = ledgerJobId(row);
    if (job === null || !SAFE_JOB_ID.test(job)) continue;
    const event = ledgerEventName(row);
    if (event === 'skipped_empty') {
      const code = row['code'];
      const precheckCode = row['precheck_code'];
      if ((typeof code === 'number' && Number.isFinite(code))
          || (typeof precheckCode === 'number' && Number.isFinite(precheckCode))) continue;
      if (row['applied'] === false) {
        verdicts.delete(job);
        continue;
      }
      const reason = row['reason'];
      verdicts.set(job, typeof reason === 'string' && MARKET_REASON_CODE.test(reason) ? reason : 'skipped_empty');
      continue;
    }
    if (event !== null && (SKIP_RESOLVED_EVENTS.has(event)
        || (event === 'outcome' && row['launched'] !== false))) {
      verdicts.delete(job);
    }
  }
  return verdicts;
}

/** Rows that can carry a coded decline, veto one or supersede one — the
 * prefilter keeps the fold off JSON.parse for the ledger's unrelated
 * telemetry. Wider than SKIP_ROW: the dispatch events join the resolution
 * set and `precheck_skip` is the staged candidate dialect's spelling of
 * the same decline (jobs-ledger-dialect.isPrecheckSkipRow). */
const SKIP_GATE_ROW =
  /"(?:event|type|kind)"\s*:\s*"(?:skipped_empty|precheck_skip|claim|batch_claim|launch|finish|launch_terminal|publish|published|task_outcome|outcome)"/i;

/** dispatchd's QUEUE_DISPATCH_EVENTS (src/core/router/outcomes.ts): a later
 * claim, batch_claim or launch receipt proves the candidate passed the
 * precheck/dupcheck gate — or was batched past it — so the recorded
 * decline no longer describes the job's supply state. */
const SKIP_GATE_DISPATCH_EVENTS: ReadonlySet<string> = new Set([
  'claim', 'batch_claim', 'launch',
]);

/**
 * dispatchd's coded precheck/dupcheck DONE-NOOP declines as the jobs ledger
 * records them — the `skipped_empty` rows carrying a finite numeric `code`
 * (or `precheck_code`) that the launch fill writes when `precheck()` or
 * `dupcheck_gate()` refuses a candidate (contrib/mac/dispatchd.py's
 * DONE-NOOP branch; `precheck_skip` is the same decline under the staged
 * candidate dialect, jobs-ledger-dialect.isPrecheckSkipRow). Reason-flavor
 * `skipped_empty` rows are the empty gate's declines — emptyGateSkips owns
 * those — and code 13 parks as `precheck_parked`, a defer that never
 * reaches this fold.
 *
 * Supersession is wider than the empty gate's: a later claim, batch_claim
 * or launch receipt proves the candidate passed the gate (or was batched
 * past it), and a finish, launch_terminal, publish, task_outcome or
 * resolved outcome proves the attempt ended — either way the recorded
 * decline no longer describes the job's supply state. An `applied:false`
 * row on either skip-gate spelling is the gate's dry run — the job still
 * launched — and vetoes the verdict. Verdicts carry no freshness bound of
 * their own: dispatchd re-emits one per candidate evaluation and the
 * caller's bounded tail read is the evidence window — a verdict ages out
 * only when superseded or truncated. Returns the job ids holding a live
 * decline; every verdict reports the same `precheck_skip` reason code.
 */
export function precheckGateSkips(jobsText: string | null): ReadonlySet<string> {
  const declined = new Set<string>();
  if (jobsText === null) return declined;
  for (const line of jobsText.split('\n')) {
    if (!SKIP_GATE_ROW.test(line)) continue;
    let row: Record<string, unknown>;
    try {
      const value: unknown = JSON.parse(line);
      if (!isRecord(value) || isNodePoolLedgerRow(value)) continue;
      row = value;
    } catch {
      continue;
    }
    const job = ledgerJobId(row);
    if (job === null || !SAFE_JOB_ID.test(job)) continue;
    const event = ledgerEventName(row);
    if (event === 'skipped_empty' || event === 'precheck_skip') {
      if (row['applied'] === false) {
        declined.delete(job);
        continue;
      }
      const coded = event === 'precheck_skip'
        || (typeof row['code'] === 'number' && Number.isFinite(row['code']))
        || (typeof row['precheck_code'] === 'number' && Number.isFinite(row['precheck_code']));
      if (coded) declined.add(job);
      continue;
    }
    if (event !== null && (SKIP_GATE_DISPATCH_EVENTS.has(event) || SKIP_RESOLVED_EVENTS.has(event)
        || (event === 'outcome' && row['launched'] !== false))) {
      declined.delete(job);
    }
  }
  return declined;
}
