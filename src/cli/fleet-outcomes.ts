/** Read-only outcomes: what each finished job produced (--lane), plus outcome learning stats, improvement jobs, and the next assignment. */
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  censorFromConfig,
  formatOutcomeLearning,
  learnedSeatPenalty,
  learnFleetOutcomes,
  offersFromLearning,
  outcomeLearningView,
  resourceWords,
  routeLearnedJob,
  type LearnedPriority,
  type LearnedRoute,
  type OutcomeLearningView,
  type ResourceOffer,
} from '../core/routing/outcome-learning.js';
import { standingRevertedPrKeys } from '../core/improve/reverted.js';
import { readFleetOutcomeEvidence } from '../core/routing/fleet-outcome-evidence.js';
import { readLedgerTail, readTerminationOutcomeRows, ROUTER_OUTCOME_LEDGER_RELATIVE } from '../core/router/outcomes.js';

const usage = `Usage: phm fleet outcomes --lane <lane|all> [--hours 24] [--json]
       phm fleet outcomes [--events <file>] [--ledger <file>] [--merge-events <file>] [--red-master <file>] [--cross-review <file>] [--json]
       phm fleet outcomes route --repo <repo> --type <jobType> [--priority critical|normal] [--job <id>] [--offers <file>] [--events <file>] [--ledger <file>] [--merge-events <file>] [--red-master <file>] [--cross-review <file>] [--json]

--events <file>  Dispatch event log. Default: ~/.ashlr-runs/queue/dispatch-events.log
--ledger <file>  Jobs ledger (launch/finish/reconciler rows). Default: <runs dir>/metrics/jobs.jsonl
--merge-events <file>  Merge-queue event ledger (conflicts, recuts, check failures, retries, first-pass CI
             verdicts) the dirty/fixup/ci-failure improvement patterns learn from. Default: <runs dir>/metrics/merge-events.jsonl
--red-master <file>  Red-master incident journal (culprit PRs that broke the default branch) the breakage
             rate and improvement pattern learn from. Default: <runs dir>/metrics/red-master.jsonl
--cross-review <file>  Cross-review verdict journal (independent approve/reject verdicts per pull request) the
             review-reject rate and improvement pattern learn from. Default: <ashlr home>/fleet/cross-review.jsonl
--offers <file>  JSON array of resources that can take the job. Without it, every resource in the log is treated as free.
--json           One JSON object on stdout.

--lane <lane>   What each finished job in the last --hours (default 24) produced: merged, pr open, pr closed, empty or failed. The exit code never decides alone: a job that exited 1 but whose PR merged is merged. Shows the top 3 plain-words reasons for empty and failed, from the end of each job log. JSON schema: fleet.job-outcomes.v1.
--runs-dir <dir> and --jobs <file> point that report at another runs folder or jobs ledger.

Without --lane, prints merge rate, time to merge, usage, and breakage for each resource, model, job type, and repo, plus improvement jobs for recurring failures. route adds the assignment, a plain-language reason and the per-resource seat record for the pair (seatPenalty in --json). The logs are the memory; there is no routing setting to tune.`;

const MAX_BYTES = 8 * 1024 * 1024;

async function readText(path: string, max = MAX_BYTES): Promise<string | null> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(path, 'r');
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > max) return null;
    const buffer = Buffer.alloc(stat.size);
    await handle.read(buffer, 0, stat.size, 0);
    return buffer.toString('utf8');
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function defaultEventLog(): string {
  return join(homedir(), '.ashlr-runs', 'queue', 'dispatch-events.log');
}

function fallbackEventLog(): string {
  return join(homedir(), '.ashlr-runs', 'dispatch-events.log');
}

async function readEvents(path: string | undefined): Promise<string | null> {
  // Bounded tail, same as the jobs ledger and every sibling outcome
  // consumer: an append-only event log that outgrows the cap still yields
  // its newest records instead of going dark on a whole-file read.
  const candidates = path !== undefined ? [path] : [defaultEventLog(), fallbackEventLog()];
  for (const candidate of candidates) {
    const tail = await readLedgerTail(candidate, MAX_BYTES);
    if (tail.state === 'read') return tail.text;
  }
  return null;
}

function defaultJobsLedger(): string {
  const runsDir = process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  return join(runsDir, ROUTER_OUTCOME_LEDGER_RELATIVE);
}

/** Bounded tail of the jobs ledger; null when the file is missing or unreadable. */
async function readJobsLedger(path: string | undefined): Promise<string | null> {
  const tail = await readLedgerTail(path ?? defaultJobsLedger());
  return tail.state === 'read' ? tail.text : null;
}

function isOffer(value: unknown): value is ResourceOffer {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return typeof row['resource'] === 'string' && typeof row['model'] === 'string'
    && typeof row['slots'] === 'number'
    && (row['usageLeftPercent'] === null || typeof row['usageLeftPercent'] === 'number')
    && (row['resetAt'] === null || typeof row['resetAt'] === 'string')
    && (row['exhausted'] === undefined || typeof row['exhausted'] === 'boolean');
}

async function readOffers(path: string): Promise<ResourceOffer[] | null> {
  const text = await readText(path, 1024 * 1024);
  if (text === null) return null;
  try {
    const value: unknown = JSON.parse(text);
    if (!Array.isArray(value) || !value.every(isOffer)) return null;
    return value;
  } catch {
    return null;
  }
}

interface Parsed {
  mode: 'report' | 'route';
  json: boolean;
  events?: string;
  ledger?: string;
  mergeEvents?: string;
  redMaster?: string;
  crossReview?: string;
  offers?: string;
  repo?: string;
  jobType?: string;
  job: string;
  priority: LearnedPriority;
}

function parseArgs(args: string[]): Parsed | null {
  const parsed: Parsed = { mode: 'report', json: false, job: 'route', priority: 'normal' };
  let jobSet = false;
  let prioritySet = false;
  const rest = args[0] === 'route' ? (parsed.mode = 'route', args.slice(1)) : args;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    const next = rest[i + 1];
    const take = (flag: string): string | null => {
      if (arg !== flag || next === undefined || next.startsWith('--')) return null;
      i += 1;
      return next;
    };
    if (arg === '--json' && !parsed.json) parsed.json = true;
    else if (arg === '--events' && parsed.events === undefined) {
      const value = take('--events');
      if (value === null) return null;
      parsed.events = value;
    } else if (arg === '--ledger' && parsed.ledger === undefined) {
      const value = take('--ledger');
      if (value === null) return null;
      parsed.ledger = value;
    } else if (arg === '--merge-events' && parsed.mergeEvents === undefined) {
      const value = take('--merge-events');
      if (value === null) return null;
      parsed.mergeEvents = value;
    } else if (arg === '--red-master' && parsed.redMaster === undefined) {
      const value = take('--red-master');
      if (value === null) return null;
      parsed.redMaster = value;
    } else if (arg === '--cross-review' && parsed.crossReview === undefined) {
      const value = take('--cross-review');
      if (value === null) return null;
      parsed.crossReview = value;
    } else if (arg === '--offers' && parsed.offers === undefined) {
      const value = take('--offers');
      if (value === null) return null;
      parsed.offers = value;
    } else if (arg === '--repo' && parsed.repo === undefined) {
      const value = take('--repo');
      if (value === null) return null;
      parsed.repo = value;
    } else if (arg === '--type' && parsed.jobType === undefined) {
      const value = take('--type');
      if (value === null) return null;
      parsed.jobType = value;
    } else if (arg === '--job' && !jobSet) {
      const value = take('--job');
      if (value === null) return null;
      parsed.job = value;
      jobSet = true;
    } else if (arg === '--priority' && !prioritySet) {
      const value = take('--priority');
      if (value !== 'critical' && value !== 'normal') return null;
      parsed.priority = value;
      prioritySet = true;
    } else return null;
  }
  if (parsed.mode === 'route' && (parsed.repo === undefined || parsed.jobType === undefined)) return null;
  return parsed;
}

function payload(view: OutcomeLearningView, route: LearnedRoute | null, seatPenalty: Record<string, number> | null): OutcomeLearningView & { route: LearnedRoute | null; seatPenalty: Record<string, number> | null } {
  return { ...view, route, seatPenalty };
}

/**
 * The resource-level seat record for the routed (repo, jobType): learnedSeatPenalty
 * pools each resource's best recorded cell on that pair, lower penalty is better.
 * Rendered only when the fold recorded evidence — an empty map means no finished
 * job on the pair, never a zeroed ranking.
 */
function formatSeatPenalty(repo: string, jobType: string, penalty: Record<string, number>): string {
  const ranked = Object.entries(penalty).sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]));
  if (ranked.length === 0) return '';
  const lines = ranked.slice(0, 5).map(([resource, p], i) => `  ${i + 1}. ${resourceWords(resource)} — penalty ${p.toFixed(2)}`);
  return `\nSeat record for ${repo} ${jobType} jobs (lower penalty is better; best stays 0):\n${lines.join('\n')}\n`;
}

const JOB_FLAGS = new Set(['--lane', '--hours', '--runs-dir', '--jobs']);

/** `--lane <lane|all> [--hours N] [--runs-dir d] [--jobs f] [--json]`: what each finished job produced. */
async function cmdJobOutcomes(args: string[]): Promise<number> {
  const seen = new Map<string, string | true>();
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (seen.has(arg)) { process.stderr.write(`${usage}\n`); return 2; }
    if (arg === '--json') { seen.set(arg, true); continue; }
    const value = args[i + 1];
    if (!JOB_FLAGS.has(arg) || value === undefined || value.startsWith('--')) { process.stderr.write(`${usage}\n`); return 2; }
    seen.set(arg, value);
    i += 1;
  }
  const hoursText = seen.get('--hours');
  const hours = hoursText === undefined ? 24 : /^\d+(?:\.\d+)?$/.test(String(hoursText)) ? Number(hoursText) : NaN;
  const lane = seen.get('--lane');
  if (!Number.isFinite(hours) || hours <= 0 || hours > 2160 || (lane !== undefined && lane === true)) { process.stderr.write(`${usage}\n`); return 2; }
  const { readJobOutcomes, jobOutcomesText } = await import('../core/fleet/job-outcomes.js');
  const report = await readJobOutcomes({
    hours,
    ...(typeof lane === 'string' && lane !== 'all' ? { lane } : {}),
    ...(typeof seen.get('--runs-dir') === 'string' ? { runsDir: seen.get('--runs-dir') as string } : {}),
    ...(typeof seen.get('--jobs') === 'string' ? { jobsPath: seen.get('--jobs') as string } : {}),
  });
  process.stdout.write(seen.has('--json') ? `${JSON.stringify(report)}\n` : `${jobOutcomesText(report).join('\n')}\n`);
  return report.known ? 0 : 1;
}

export async function cmdFleetOutcomes(args: string[]): Promise<number> {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    process.stdout.write(`${usage}\n`);
    return 0;
  }
  if (args.some(arg => JOB_FLAGS.has(arg))) return cmdJobOutcomes(args);
  const parsed = parseArgs(args);
  if (!parsed) {
    process.stderr.write(`${usage}\n`);
    return 2;
  }
  const [text, ledger, evidence] = await Promise.all([
    readEvents(parsed.events), readJobsLedger(parsed.ledger),
    readFleetOutcomeEvidence({ mergeEventsPath: parsed.mergeEvents, redMasterPath: parsed.redMaster, crossReviewPath: parsed.crossReview }),
  ]);
  if (text === null && ledger === null) {
    const empty = payload({ schema: 'routing.outcome-learning.v1', finished: 0, malformed: 0, cells: [], improvementJobs: [] }, null, null);
    if (parsed.json) process.stdout.write(`${JSON.stringify(empty)}\n`);
    else process.stderr.write('error: event log unavailable\n');
    return 1;
  }
  // The termination journals' synthesized kill rows join the same fold
  // learn/propose and the learned-skills consumers already read — a job
  // killed outside the dispatch pipeline still counts as a finished
  // attempt instead of waiting out the censor horizon.
  const runsDir = process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  const terminationRows = await readTerminationOutcomeRows(runsDir, ledger, Date.now());
  const jobsText = terminationRows === null ? ledger : ledger === null ? terminationRows : `${terminationRows}\n${ledger}`;
  const { loadConfigReadOnly } = await import('../core/config.js');
  const learning = learnFleetOutcomes(text, jobsText, censorFromConfig(loadConfigReadOnly().router, Date.now()), standingRevertedPrKeys(), evidence.mergeQueue, evidence.breakagePrKeys, evidence.emptyTags, evidence.reviewRejects, evidence.ciFirstPass, evidence.reviewRejectReasons);
  const view = outcomeLearningView(learning);
  let route: LearnedRoute | null = null;
  let seatPenalty: Record<string, number> | null = null;
  if (parsed.mode === 'route') {
    const offers = parsed.offers ? await readOffers(parsed.offers) : offersFromLearning(learning);
    if (offers === null) {
      process.stderr.write(`${usage}\n`);
      return 2;
    }
    route = routeLearnedJob(learning, {
      id: parsed.job,
      repo: parsed.repo!,
      jobType: parsed.jobType!,
      priority: parsed.priority,
    }, offers, { nowMs: Date.now() });
    // The resource-level record beside the route's per-offer pick:
    // learnedSeatPenalty pools each resource's best cell on this exact
    // (repo, jobType) — the same cells evidenceFor matches — so it is
    // empty exactly when the route found no recorded evidence either.
    seatPenalty = learnedSeatPenalty(learning, parsed.jobType!, parsed.repo!);
  }
  process.stdout.write(parsed.json
    ? `${JSON.stringify(payload(view, route, seatPenalty))}\n`
    : `${formatOutcomeLearning(view, route)}${seatPenalty === null ? '' : formatSeatPenalty(parsed.repo!, parsed.jobType!, seatPenalty)}`);
  return 0;
}
