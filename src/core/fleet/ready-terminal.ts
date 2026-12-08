/**
 * ready-terminal.ts — dispatchd's DONE-NOOP candidate gate.
 *
 * Before the shared work market ranks a ready.tsv row the dispatcher retires
 * candidates whose work already landed (contrib/mac/dispatchd.py launch
 * fill, the `for f in cand` loop that runs `terminal_target`/`merged_jobs`
 * and drops every `outcome == "DONE-NOOP"` row before `cand` reaches the
 * per-lane claim pass). Two legs produce the verdict, in dispatchd's order:
 *
 *   - `already-merged`: the job's (repo, job) or (repo-less, job) pair sits
 *     in `merged_jobs(JOBS)` — a jobs.jsonl `outcome`/`MERGED` receipt for
 *     the same work;
 *   - `terminal_target`: a LAND job whose every named source PR, or a
 *     repair/drain/envelope-targeted job whose single target PR, already
 *     reads MERGED or CLOSED in `admission_history`'s `pr_states` fold —
 *     the same jobs-ledger projection the ranker uses, never a live `gh`
 *     call, so the replay can compute it from the same bounded tail.
 *
 * `phm fleet unfed`/`supply`/`lane-starve`/`launchable` must not count a
 * DONE-NOOP row as feedable or launchable supply: dispatchd removes it
 * before the market, ahead of the repo-priority pause and every later
 * per-row gate, so derivedRowCodes reports the recorded reason alone.
 *
 * Both legs are pure folds over the jobs ledger plus the ready row's own
 * prompt cell (`rd(f[4])` semantics — the literal prompt path, strict
 * UTF-8, '' on any failure), so the gate evaluates on any host with a runs
 * directory and stays unmodelled (`undefined`) without ready text or a
 * jobs-ledger tail to fold — never a guessed retirement. The `pr_states`
 * fold keeps dispatchd's freshness rule verbatim: a MERGED outcome is
 * sticky, while a CLOSED/OPEN outcome only holds its state for 300 s
 * before decaying to `unknown`, so an old closed PR never retires work
 * the dispatcher would still launch.
 */
import { readFile } from 'node:fs/promises';
import { parseLedgerTs } from '../metrics/loop.js';
import { parseReadyMarketRows } from './unfed-market.js';
import { repairTargetIdent } from './duplicate-request.js';

/** The DONE-NOOP reason codes dispatchd records, in its check order, spelled
 * as market reason codes (MARKET_REASON_CODE admits no hyphen, so dispatchd's
 * `already-merged` leg reports as `already_merged`; the terminal_target legs
 * already use underscores). */
export const TERMINAL_ALREADY_MERGED = 'already_merged';
export const TERMINAL_SOURCE_PRS = 'source_prs_terminal';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Python str.splitlines() boundaries: \n \r \r\n \x0b \x0c \x1c-\x1e \x85 \u2028 \u2029. */
// eslint-disable-next-line no-control-regex -- Python's splitlines break set is the point
const LINE_BREAK = /\r\n|[\n\r\x0b\x0c\x1c-\x1e\x85\u2028\u2029]/;

const splitLines = (text: string): string[] => text.split(LINE_BREAK);

/** dispatchd's launch_precheck `is_land_job` — the LAND job-id shape. */
export function isLandJob(job: string): boolean {
  return /^(?:RQ-)?(?:PHX-)?[A-Z]*LAND(?:[-_0-9].*)?$/.test(job);
}

/**
 * launch_precheck `land_sources`: only a LAND identity's verbatim task line
 * names source PRs — wrapper/context references never count. Missing,
 * foreign or oversized (>8) source sets stay unknown (empty), so a partial
 * set can never prove the whole job obsolete.
 */
export function landSources(job: string, repo: string, prompt: string): number[] {
  if (!isLandJob(job)) return [];
  if (!/^[a-z0-9][a-z0-9-]*$/.test(repo)) return [];
  const tasks = splitLines(prompt).filter(t => t.startsWith(job + ' (') && t.includes('):'));
  if (tasks.length !== 1) return [];
  const task = tasks[0]!;
  const qualified: [string, string][] = [];
  const bare: string[] = [];
  const prAttrs: string[] = [];
  const sources = new Set<number>();
  let foreign = false;
  for (const m of task.matchAll(/https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9][0-9]*)\b/g)) {
    if (m[1] !== `ashlrai/${repo}`) { foreign = true; break; }
    sources.add(Number(m[2]));
  }
  if (!foreign) {
    for (const m of task.matchAll(/(?<![\w/])((?:[\w.-]+\/)?[a-z0-9-]+)#([1-9][0-9]*)\b/g)) {
      qualified.push([m[1]!, m[2]!]);
    }
    for (const m of task.matchAll(/(?<!\w)#([1-9][0-9]*)\b/g)) bare.push(m[1]!);
    const at = task.indexOf('):');
    const head = at === -1 ? task : task.slice(0, at);
    for (const m of head.matchAll(/\bpr=([1-9][0-9]*)\b/g)) prAttrs.push(m[1]!);
    if (qualified.some(([r]) => r !== repo && r !== `ashlrai/${repo}`)) foreign = true;
  }
  if (foreign) return [];
  for (const [, n] of qualified) sources.add(Number(n));
  for (const n of bare) sources.add(Number(n));
  for (const n of prAttrs) sources.add(Number(n));
  const target = new RegExp(`^(?:RQ-)?LAND-(?:(?:RECUT-)?${escapeRe(repo)}-|PR)([1-9][0-9]*)$`).exec(job);
  if (target !== null) sources.add(Number(target[1]));
  return sources.size <= 8 ? [...sources].sort((a, b) => a - b) : [];
}

/**
 * launch_precheck `terminal_target`: the DONE-NOOP reason for one ready row,
 * or null when its work is not provably terminal. `states` is the
 * admission_history `pr_states` fold (PR URL -> MERGED/CLOSED/OPEN/unknown).
 */
export function terminalTarget(
  job: string, repo: string, prompt: string, states: ReadonlyMap<string, string>,
): string | null {
  const sources = landSources(job, repo, prompt);
  if (isLandJob(job)) {
    if (sources.length === 0) return null;
    const allTerminal = sources.every(n =>
      states.get(`https://github.com/ashlrai/${repo}/pull/${n}`) === 'MERGED'
      || states.get(`https://github.com/ashlrai/${repo}/pull/${n}`) === 'CLOSED');
    return allTerminal ? TERMINAL_SOURCE_PRS : null;
  }
  // Only explicit task-envelope targets or the refix producer's exact id
  // count; incidental PR references in prose must never retire new work.
  const task = splitLines(prompt).find(t => t.startsWith(job + ' (')) ?? '';
  const at = task.indexOf('):');
  const envelope = at === -1 ? '' : task.slice(0, at);
  const targets = new Set<string>();
  for (const m of envelope.matchAll(/(?:^|[(,\s])pr=([1-9][0-9]*)(?=[,\s)]|$)/gi)) targets.add(m[1]!);
  // terminal_target's drain leg is stricter than dispatchd's drain_target:
  // it fullmatches the job id directly with NO -CR1 strip.
  const drain = new RegExp(`^RQ-DRAIN-${escapeRe(repo)}-([1-9][0-9]*)-[0-9a-fA-F]{7}$`).exec(job);
  if (drain !== null) targets.add(drain[1]!);
  const repair = repairTargetIdent(job, repo);
  if (repair !== null) targets.add(repair[1]);
  if (targets.size !== 1) return null;
  const state = states.get(`https://github.com/ashlrai/${repo}/pull/${[...targets][0]}`);
  return state === 'MERGED' || state === 'CLOSED' ? `target_pr_${state.toLowerCase()}` : null;
}

/** The PR states a terminal verdict may rest on (MERGED sticky; CLOSED decays). */
const PR_OUTCOME_STATES = new Set(['MERGED', 'CLOSED', 'OPEN']);
/** dispatchd's 300 s window a non-MERGED outcome keeps its state before `unknown`. */
const PR_STATE_FRESH_S = 300;

/**
 * launch_precheck's timestamp pick for the admission_history fold:
 * `row.get("ts", row.get("timestamp", row.get("at", "")))` — ts, else
 * timestamp, else at — then Python's `.replace("Z", "+00:00")` and
 * fromisoformat. Only a timezone-aware ISO stamp yields `stamp.tzinfo`;
 * naive or malformed rows are skipped (`not stamp.tzinfo` / the except).
 * Returns epoch seconds like `stamp.timestamp()`, or null.
 */
function admissionRowSeconds(row: Record<string, unknown>): number | null {
  const raw = 'ts' in row ? row['ts'] : 'timestamp' in row ? row['timestamp'] : 'at' in row ? row['at'] : '';
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  // A stamp with no trailing Z or ±hh[:]?mm offset is naive -> tzinfo None -> skipped.
  if (!/(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(text)) return null;
  const ms = parseLedgerTs(text);
  return ms === null ? null : ms / 1000;
}

/** Python `repo.removeprefix("ashlrai/")` — the prefix stripped once. */
const normalizeRepo = (repo: string): string => repo.startsWith('ashlrai/') ? repo.slice('ashlrai/'.length) : repo;

export interface TerminalLedgerFold {
  /** `merged_jobs(JOBS)`: `${normalizedRepo}\u0001${job}` for repo-scoped MERGED outcomes. */
  repoJob: ReadonlySet<string>;
  /** `merged_jobs(JOBS)`: bare job ids whose MERGED outcome carried no repo. */
  anyJob: ReadonlySet<string>;
  /** `admission_history`'s `states`/`pr_states`: PR URL -> MERGED/CLOSED/OPEN/unknown. */
  states: ReadonlyMap<string, string>;
}

/**
 * One pass over the jobs-ledger tail producing both DONE-NOOP evidence
 * folds. `merged_jobs` has no clock — every `outcome`/`MERGED` receipt
 * counts — while `admission_history`'s `states` keeps only timezone-aware,
 * non-future rows and lets MERGED stay sticky where CLOSED/OPEN decay to
 * `unknown` after PR_STATE_FRESH_S. Rows are folded in timestamp order so
 * the last outcome per PR URL wins, exactly like dispatchd's sorted fold.
 */
export function foldTerminalLedger(jobsText: string, nowSec: number): TerminalLedgerFold {
  const repoJob = new Set<string>();
  const anyJob = new Set<string>();
  const timed: { at: number; url: string; state: string }[] = [];
  for (const line of jobsText.split('\n')) {
    let row: unknown;
    try { row = JSON.parse(line); } catch { continue; }
    if (!isRecord(row)) continue;
    const event = row['event'];
    const job = row['job'];
    const repo = row['repo'];
    // merged_jobs leg: launched is not False, event outcome, state MERGED (the
    // 'state' key alone — merged_jobs never falls back to 'outcome'), job str,
    // repo null-or-str.
    if (row['launched'] !== false && event === 'outcome' && row['state'] === 'MERGED'
        && typeof job === 'string') {
      if (repo === null || repo === undefined) anyJob.add(job);
      else if (typeof repo === 'string') repoJob.add(`${normalizeRepo(repo)}\u0001${job}`);
    }
    // admission_history states leg: the fold skips any row whose job or repo
    // cell is not a string before states is written — repo defaults to ""
    // when the key is absent, but an explicit null/non-string repo drops the
    // whole row (unlike merged_jobs, which keeps a null repo on its own
    // fleet-wide leg). An outcome row then needs a PR url and a
    // MERGED/CLOSED/OPEN state under a valid, non-future timestamp.
    if (event !== 'outcome' || typeof job !== 'string') continue;
    const repoCell = 'repo' in row ? row['repo'] : '';
    if (typeof repoCell !== 'string') continue;
    const state = 'state' in row ? row['state'] : row['outcome'];
    const url = 'url' in row ? row['url'] : row['prUrl'];
    if (typeof state !== 'string' || !PR_OUTCOME_STATES.has(state)) continue;
    if (typeof url !== 'string' || url === '') continue;
    const at = admissionRowSeconds(row);
    if (at === null || at > nowSec) continue;
    timed.push({ at, url: url.replace(/\/+$/, ''), state });
  }
  timed.sort((a, b) => a.at - b.at);
  const states = new Map<string, string>();
  for (const { at, url, state } of timed) {
    states.set(url, state === 'MERGED' || nowSec - at <= PR_STATE_FRESH_S ? state : 'unknown');
  }
  return { repoJob, anyJob, states };
}

/** rd() semantics for one prompt cell: strict UTF-8 text, '' on any failure. */
async function probeReadPrompt(path: string): Promise<string> {
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    return decoder.decode(await readFile(path)).replace(/\r\n?/g, '\n');
  } catch {
    return '';
  }
}

export interface TerminalReadOptions {
  io?: { readPrompt?: (path: string) => Promise<string> };
}

/**
 * DONE-NOOP verdicts for the ready rows the market replay can see:
 * job id -> `already_merged` | `target_pr_merged` | `target_pr_closed` |
 * `source_prs_terminal`, with only retired rows present. `jobsText` is the
 * same bounded jobs-ledger tail the sibling folds read; `nowMs` is the
 * evaluation clock the 300 s PR-state freshness is measured against.
 *
 * dispatchd's `for f in cand` evaluates every candidate row — there is no
 * `seen` dedup on this pass — and `admission[job].update` overwrites, so a
 * job id retires when ANY of its rows is terminal and the last terminal
 * row's reason is the one recorded. Every valid market row is therefore
 * evaluated in ready order; only rows that survive the already-merged leg
 * pay a prompt read for terminal_target's envelope/LAND-source parse.
 * Returns `undefined` without ready text or a jobs ledger to fold; an
 * empty map when nothing is terminal.
 */
export async function readReadyTerminalNoops(
  ready: string | null,
  routerQueue: string | null | undefined,
  jobsText: string | null,
  nowMs: number | undefined,
  options: TerminalReadOptions = {},
): Promise<ReadonlyMap<string, string> | undefined> {
  if (ready === null || jobsText === null) return undefined;
  const readPrompt = options.io?.readPrompt ?? probeReadPrompt;
  const { rows } = parseReadyMarketRows(ready, routerQueue);
  if (rows.length === 0) return new Map();
  const fold = foldTerminalLedger(jobsText, nowMs === undefined ? Number.NaN : nowMs / 1000);
  // already-merged needs no prompt; only the rows that survive it pay a
  // prompt read for terminal_target's envelope/LAND-source parse.
  const reasons: (string | null)[] = new Array<string | null>(rows.length).fill(null);
  const needPrompt: number[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (fold.repoJob.has(`${row.repoCell}\u0001${row.id}`) || fold.anyJob.has(row.id)) {
      reasons[i] = TERMINAL_ALREADY_MERGED;
    } else {
      needPrompt.push(i);
    }
  }
  const promptPaths = [...new Set(needPrompt.map(i => rows[i]!.prompt))];
  const bodies = new Map<string, string>();
  await Promise.all(promptPaths.map(async path => {
    bodies.set(path, await readPrompt(path));
  }));
  for (const i of needPrompt) {
    const row = rows[i]!;
    reasons[i] = terminalTarget(row.id, row.repoCell, bodies.get(row.prompt) ?? '', fold.states);
  }
  const out = new Map<string, string>();
  for (let i = 0; i < rows.length; i++) {
    const reason = reasons[i];
    if (reason !== null) out.set(rows[i]!.id, reason);
  }
  return out;
}
