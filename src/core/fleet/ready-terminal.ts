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
 *
 * The prediction is only half the verdict: the same launch fill also
 * *records* DONE-NOOP `outcome`/`launched:false` rows when the candidate
 * gate, the recut gate's skip leg, or — decisively — the repair/land
 * freshness legs prove a ready row's work already landed through a live
 * `gh pr view` the pr_states fold cannot see. `terminalNoopRecords` folds
 * those logged rows (terminal PR-state reasons only; the non-terminal
 * `*_resolved` freshness verdicts and `recut-*` codes stay unmodelled) and
 * `readReadyTerminalNoops` unions them under the prediction, so a
 * live-verified terminal verdict the bounded ledger evidence missed still
 * keeps the row out of feedable and launchable supply.
 */
import { readFile } from 'node:fs/promises';
import { parseLedgerTs } from '../metrics/loop.js';
import { ledgerEventName, ledgerJobId } from './empty-cause.js';
import { isNodePoolLedgerRow } from './jobs-ledger-dialect.js';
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

/** Rows that can carry a recorded DONE-NOOP verdict or supersede one — the
 * prefilter keeps the fold off JSON.parse for the ledger's unrelated
 * telemetry. */
const NOOP_RECORD_ROW =
  /"(?:event|type|kind)"\s*:\s*"(?:outcome|batch_claim|launch_terminal|launch|claim|finish|publish|published|task_outcome)"/i;

const SAFE_JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** dispatchd's QUEUE_DISPATCH_EVENTS (src/core/router/outcomes.ts): a later
 * claim, batch_claim or launch receipt proves the job left the DONE-NOOP
 * state — re-minted and chosen — so the recorded decline no longer describes
 * its supply state. */
const NOOP_DISPATCH_EVENTS: ReadonlySet<string> = new Set([
  'claim', 'batch_claim', 'launch',
]);

/** Resolution events that supersede a recorded DONE-NOOP verdict: the job's
 * attempt finished or it published/merged, so the recorded decline is stale.
 * `outcome` rows carrying `launched:false` are dispatchd's DONE-NOOP
 * declines — the job was refused, not resolved — so they update the verdict
 * instead of clearing it. */
const NOOP_RESOLVED_EVENTS: ReadonlySet<string> = new Set([
  'finish', 'launch_terminal', 'publish', 'task_outcome',
]);

/**
 * The DONE-NOOP reasons that retire work on terminal PR state, keyed by the
 * spelling dispatchd writes into the ledger's `reason` cell and valued by the
 * market reason code the replay reports. The candidate gate's merged_jobs leg
 * records the hyphenated `already-merged` while terminal_target and the
 * repair/land freshness legs record the underscore `target_pr_*` /
 * `source_prs_terminal` codes. Recorded `target_pr_conflicts_resolved` /
 * `target_pr_checks_resolved` freshness verdicts are non-terminal — the live
 * check re-verifies them every tick and a resolved repair can regress — and
 * `recut-*` codes are a different gate's verdict, so neither is folded here:
 * unknown stays unmodelled, never a guessed retirement.
 */
const NOOP_RECORD_REASONS: ReadonlyMap<string, string> = new Map([
  ['already-merged', TERMINAL_ALREADY_MERGED],
  ['already_merged', TERMINAL_ALREADY_MERGED],
  ['target_pr_merged', 'target_pr_merged'],
  ['target_pr_closed', 'target_pr_closed'],
  [TERMINAL_SOURCE_PRS, TERMINAL_SOURCE_PRS],
]);

/** Irreversible merge verdicts stay sticky across the tail; close-based
 * verdicts (`target_pr_closed`, `source_prs_terminal`) decay after
 * PR_STATE_FRESH_S so a historical close never hides a reopened PR. */
const STICKY_NOOP_RECORD_REASONS: ReadonlySet<string> = new Set([
  TERMINAL_ALREADY_MERGED,
  'target_pr_merged',
]);

/**
 * dispatchd's recorded DONE-NOOP verdicts as the jobs ledger keeps them —
 * the `outcome` rows carrying `state:"DONE-NOOP"`, `launched:false` and a
 * terminal-work `reason` that the launch fill writes when the candidate gate
 * (merged_jobs/terminal_target), the recut gate's skip leg, or the
 * repair/land freshness legs (`gh pr view` through the host's scoped
 * identity) refuse a ready row whose work already landed or resolved
 * (contrib/mac/dispatchd.py's DONE-NOOP branches; launch_precheck
 * land_freshness/repair_freshness). The pr_states fold the candidate
 * prediction replays only sees PR states past jobs outcomes recorded, so a
 * freshness verdict proven by a live read — or a candidate verdict whose
 * ledger evidence the bounded tail has since rotated past — is invisible to
 * readReadyTerminalNoops' prediction; the recorded row is the dispatcher's
 * own logged verdict for exactly that gap.
 *
 * Supersession mirrors the sibling skip-gate folds: a later claim,
 * batch_claim or launch receipt proves the job was re-minted and chosen, a
 * finish/launch_terminal/publish/task_outcome or a resolved (`launched`
 * not false) outcome proves the attempt ended, and either way the recorded
 * decline no longer describes the job's supply state. A newer DONE-NOOP row
 * always replaces the standing verdict — an allowlisted reason re-stamps it,
 * any other reason clears it, so the newest recorded decline is the verdict
 * the fold reports. Irreversible merge verdicts (`already_merged`,
 * `target_pr_merged`) stay sticky across the tail, while close-based
 * verdicts (`target_pr_closed`, `source_prs_terminal`) require a valid,
 * non-future timestamp within PR_STATE_FRESH_S (300 s) of `nowSec`, matching
 * `foldTerminalLedger` so a historical close never hides reopened work.
 * Returns job id -> market reason code; only jobs holding a live terminal
 * verdict appear.
 */
export function terminalNoopRecords(
  jobsText: string | null,
  nowSec: number = Number.NaN,
): ReadonlyMap<string, string> {
  const verdicts = new Map<string, string>();
  if (jobsText === null) return verdicts;
  for (const line of jobsText.split('\n')) {
    if (!NOOP_RECORD_ROW.test(line)) continue;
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
    if (event === 'outcome' && row['state'] === 'DONE-NOOP' && row['launched'] === false) {
      const reason = typeof row['reason'] === 'string' ? NOOP_RECORD_REASONS.get(row['reason']) : undefined;
      if (reason === undefined) {
        verdicts.delete(job);
      } else if (STICKY_NOOP_RECORD_REASONS.has(reason)) {
        verdicts.set(job, reason);
      } else {
        const at = admissionRowSeconds(row);
        if (at !== null && Number.isFinite(nowSec) && at <= nowSec && nowSec - at <= PR_STATE_FRESH_S) {
          verdicts.set(job, reason);
        } else {
          verdicts.delete(job);
        }
      }
      continue;
    }
    if (event !== null && (NOOP_DISPATCH_EVENTS.has(event) || NOOP_RESOLVED_EVENTS.has(event)
        || (event === 'outcome' && row['launched'] !== false))) {
      verdicts.delete(job);
    }
  }
  return verdicts;
}

/** rd() semantics for one prompt cell: strict UTF-8 text with the BOM
 * retained (matching Python's open(..., encoding='utf-8')), '' on any
 * failure. */
async function probeReadPrompt(path: string): Promise<string> {
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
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
  // The prediction only sees what the bounded pr_states fold can prove; the
  // launch fill's own logged DONE-NOOP rows carry the terminal verdicts that
  // fold misses — above all the repair/land freshness legs' live `gh pr
  // view` reads. Union them for the ready rows this report can see: the
  // prediction keeps dispatchd's earlier candidate-gate reason on a conflict
  // and a recorded verdict only ever fills a gap, never overrides.
  const readyIds = new Set(rows.map(row => row.id));
  const nowSec = nowMs === undefined ? Number.NaN : nowMs / 1000;
  for (const [job, reason] of terminalNoopRecords(jobsText, nowSec)) {
    if (readyIds.has(job) && !out.has(job)) out.set(job, reason);
  }
  return out;
}
