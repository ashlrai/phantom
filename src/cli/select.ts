/** `phm select`: rank candidates, fund the top few as READY lines, record the picks. Logic lives in core/routing/selector. */
import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { appendBusInbox, type BusInboxOptions } from '../core/fleet/bus-inbox.js';
import { collectFrictionTop, frictionLedgerPath, type FrictionItem } from '../core/fleet/friction-ledger.js';
import { syncPickGrades } from '../core/fleet/pick-grade-sync.js';
import { censorFromConfig, learnFleetOutcomes } from '../core/routing/outcome-learning.js';
import { MERGE_BISECT_TAIL_BYTES, redMasterBreakageKeys, RED_MASTER_JOURNAL_RELATIVE } from '../core/improve/merge-bisect-backlog.js';
import { readStandingRevertKeys } from '../core/improve/revert-ledger.js';
import { readLedgerTail, readTerminationOutcomeRows, ROUTER_OUTCOME_LEDGER_RELATIVE } from '../core/router/outcomes.js';
import {
  DEFAULT_FUND_COUNT, fundedIds, parseCandidates, pickRecords, rankCandidates, readyLine,
  type SelectorCandidate, type SelectorResult,
} from '../core/routing/selector.js';
import { selectorSchedule } from '../core/routing/selector-schedule.js';

const usage = `Usage: phm select [--json] [--dry-run] [--top <n>] [--candidates <file>] [--events <file>] [--ledger <file>] [--runs-dir <abs>]
       phm select schedule [--write] [--phm-path <abs>]

Scores each candidate value x leverage / (minutes + usage), takes the top n (default ${DEFAULT_FUND_COUNT}),
prints them as READY lines, appends them with their predicted value to <runs-dir>/selector/picks.jsonl and
posts a summary to the local bus inbox. A candidate already in picks.jsonl is not funded twice.
--dry-run   Rank and print only; write and post nothing.
--candidates <file>  JSONL, one candidate per line: id (RQ-*), scope, repo, value, and optional acceptance,
             jobType, pool, tier, priority, leverage, estMinutes, estUsage.
             Default: <runs-dir>/selector/candidates.jsonl
--events <file>      Dispatch event log the minutes, usage and merge rate are learned from.
             Default: <runs-dir>/queue/dispatch-events.log
--ledger <file>      Jobs ledger (launch/finish/reconciler rows) the merge rate and minutes are also
             learned from; its token readings stay out of the usage prior, which keeps the
             dispatch log's allowance unit. Default: <runs-dir>/metrics/jobs.jsonl
--friction <file>    Friction ledger (JSONL): top open items join the pool as RQ-FRICTION-*
             ids carrying friction_id=<item id>. Default: ~/.ashlr/friction-ledger.jsonl
--runs-dir   Default: $ASHLR_RUNS_DIR or ~/.ashlr-runs
schedule     Preview the hourly launchd agent (macOS); --write installs the plist without loading it.`;

const MAX_BYTES = 8 * 1024 * 1024;

/** A top ledger item becomes one candidate: a stable RQ-FRICTION id (picks.jsonl dedupes it) and the ledger id end to end. */
export function frictionCandidate(item: FrictionItem): SelectorCandidate {
  const id = `RQ-FRICTION-${createHash('sha256').update(item.id).digest('hex').slice(0, 24).toUpperCase()}`;
  return { id, scope: `${item.title} — ${item.detail}`.slice(0, 400), acceptance: '', repo: item.repo,
    jobType: 'friction', priority: 'P2', value: Math.max(1, item.score), leverage: 1, pool: 'claude',
    tier: 'work', estMinutes: null, estUsage: null, frictionId: item.id };
}

export interface SelectDeps {
  now?: () => Date;
  bus?: BusInboxOptions;
  out?: (text: string) => void;
  err?: (text: string) => void;
}

async function readCapped(path: string): Promise<string | null> {
  try {
    const info = await stat(path);
    return info.isFile() && info.size <= MAX_BYTES ? await readFile(path, 'utf8') : null;
  } catch { return null; }
}

interface Parsed { json: boolean; dryRun: boolean; top: number; candidates?: string; events?: string; ledger?: string; runsDir?: string; friction?: string }

function parse(args: string[]): Parsed | null {
  const p: Parsed = { json: false, dryRun: false, top: DEFAULT_FUND_COUNT };
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (seen.has(arg)) return null;
    seen.add(arg);
    if (arg === '--json') p.json = true;
    else if (arg === '--dry-run') p.dryRun = true;
    else if (arg === '--top' || arg === '--candidates' || arg === '--events' || arg === '--ledger' || arg === '--runs-dir' || arg === '--friction') {
      const value = args[++i];
      if (value === undefined || value.startsWith('--')) return null;
      if (arg === '--top') {
        if (!/^\d{1,3}$/.test(value)) return null;
        p.top = Number(value);
      } else if (arg === '--runs-dir' || arg === '--friction') {
        if (!isAbsolute(value)) return null;
        if (arg === '--runs-dir') p.runsDir = value; else p.friction = value;
      } else p[arg === '--candidates' ? 'candidates' : arg === '--ledger' ? 'ledger' : 'events'] = value;
    } else return null;
  }
  return p;
}

async function cmdSchedule(args: string[], io: Required<Pick<SelectDeps, 'out' | 'err'>>): Promise<number> {
  let write = false;
  let phmPath = process.argv[1] ?? '';
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--write' && !write) write = true;
    else if (args[i] === '--phm-path' && args[i + 1] !== undefined) phmPath = args[++i]!;
    else { io.err(usage); return 2; }
  }
  try {
    for (const unit of selectorSchedule({ phmPath })) {
      if (write) {
        await mkdir(dirname(unit.path), { recursive: true });
        await writeFile(unit.path, unit.contents, { mode: 0o644 });
        io.out(`wrote ${unit.path}\nload with: ${unit.activate.join(' ')}`);
      } else io.out(`${unit.path}\n${unit.contents}`);
    }
    return 0;
  } catch (error) {
    io.err(`error: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
}

export async function cmdSelect(args: string[], deps: SelectDeps = {}): Promise<number> {
  const io = { out: deps.out ?? ((t: string) => console.log(t)), err: deps.err ?? ((t: string) => console.error(t)) };
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) { io.out(usage); return 0; }
  if (args[0] === 'schedule') return cmdSchedule(args.slice(1), io);
  const parsed = parse(args);
  if (!parsed) { io.err(usage); return 2; }

  const root = parsed.runsDir ?? (process.env['ASHLR_RUNS_DIR'] || join(homedir(), '.ashlr-runs'));
  const dir = join(root, 'selector');
  const picksPath = join(dir, 'picks.jsonl');
  const candidateText = await readCapped(parsed.candidates ?? join(dir, 'candidates.jsonl'));
  if (candidateText === null) { io.err('error: candidate file unavailable'); return 1; }
  // A missing log is a cold start, not a failure: defaults apply and every merge rate is the prior.
  const events = await readCapped(parsed.events ?? join(root, 'queue', 'dispatch-events.log')) ?? '';
  // The jobs ledger is the fleet's real outcome memory; a missing or
  // unreadable one contributes nothing, like a missing dispatch log.
  const ledgerTail = await readLedgerTail(parsed.ledger ?? join(root, ROUTER_OUTCOME_LEDGER_RELATIVE));
  const ledger = ledgerTail.state === 'read' ? ledgerTail.text : null;
  // The red-master journal's recorded culprit PRs join the same unambiguous-claim
  // rule `phm fleet outcomes` applies: a merge that broke the default branch stops
  // reading as a good merge in the cells the selector ranks on. Missing or
  // unreadable contributes an empty set, never a fabricated breakage.
  const redMasterTail = await readLedgerTail(join(root, RED_MASTER_JOURNAL_RELATIVE), MERGE_BISECT_TAIL_BYTES);
  const breakagePrKeys = redMasterTail.state === 'read' ? redMasterBreakageKeys(redMasterTail.text) : new Set<string>();

  const { candidates, rejected } = parseCandidates(candidateText);
  // The ledger is a second candidate pool: top open items fund RQ-FRICTION-* lines (noop churn absorbed first; dry run writes nothing).
  const top = collectFrictionTop(parsed.friction ?? frictionLedgerPath(homedir()),
    parsed.dryRun ? undefined : join(root, 'queue', 'noop-streak.json'), 20);
  candidates.push(...top.map(frictionCandidate).filter((c) => !candidates.some((f) => f.id === c.id)));
  const now = (deps.now ?? (() => new Date()))();
  const { loadConfigReadOnly } = await import('../core/config.js');
  // The termination journals' synthesized kill rows join the same fold the
  // sibling outcome consumers read — a job killed outside the dispatch
  // pipeline still counts as a finished attempt in the cells ranked on.
  const terminationRows = await readTerminationOutcomeRows(root, ledger, now.getTime());
  const jobsText = terminationRows === null ? ledger : ledger === null ? terminationRows : `${terminationRows}\n${ledger}`;
  const learning = learnFleetOutcomes(events, jobsText, censorFromConfig(loadConfigReadOnly().router, now.getTime()), readStandingRevertKeys(), undefined, breakagePrKeys);
  const result: SelectorResult = rankCandidates(candidates, learning, {
    count: parsed.top, rejected, exclude: fundedIds(await readCapped(picksPath) ?? ''),
  });
  let bus = 'skipped';
  if (!parsed.dryRun && result.picks.length > 0) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await appendFile(picksPath, pickRecords(result, now).map((r) => `${JSON.stringify(r)}\n`).join(''), { mode: 0o600 });
    const post = appendBusInbox({
      id: `selector-${now.getTime()}`, from: 'selector', to: 'planner', priority: 'P2', ttl: 3_600_000,
      body: { kind: 'selector.picks', picks: result.picks.map((p) => ({ id: p.id, score: p.score, predictedValue: p.predictedValue })) },
    }, deps.bus);
    bus = post.status;
  }
  // Grade due picks against the jobs ledger on every real pass — the
  // prediction→outcome loop the pick grader was built for, including the
  // 7d friction close the selector contract promises. Dry runs write nothing.
  const grading = parsed.dryRun ? null : await syncPickGrades({
    runsDir: root,
    frictionPath: parsed.friction ?? frictionLedgerPath(homedir()),
    now: () => now,
  });
  if (parsed.json) io.out(JSON.stringify({ ...result, dryRun: parsed.dryRun, bus, grading, picks: result.picks.map((p) => ({ ...p, ready: readyLine(p) })) }));
  else {
    io.out(result.picks.length === 0 ? 'no candidates to fund' : result.picks.map(readyLine).join('\n'));
    io.err(`${result.picks.length} funded of ${result.considered} (${result.skipped} already funded, ${result.rejected} rejected)${parsed.dryRun ? ' [dry run]' : ''}`);
    if (grading !== null) io.err(grading.line);
  }
  return 0;
}
