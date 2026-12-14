/**
 * `phm fleet eval-report` — weekly "fleet IQ" post-merge durability report.
 *
 * Read-only analytics (RQ-SWE3-EVALFLEET-1): folds the metrics jobs ledger,
 * an optional gh-shaped merged-PR export, the signed post-merge
 * observation ledger, the standing revert set and the red-master
 * breakage journal into per-lane/tier/model/work-class revert, follow-up,
 * CI-correlation and time-to-merge rates. Never merges, routes, requeues
 * or releases credit; unknown evidence is reported, never guessed.
 */
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  buildFleetEvalReport,
  formatFleetEvalReport,
  DEFAULT_EVAL_DAYS,
  FLEET_EVAL_REPORT_SCHEMA,
  MAX_EVAL_DAYS,
  type EvalBreakageJoin,
  type EvalReportJobsRead,
  type EvalRevertJoin,
  type FleetEvalReport,
} from '../core/fleet/eval-report.js';
import {
  buildProofOutcomeReport,
  FLEET_PROOF_OUTCOMES_SCHEMA,
  formatProofOutcomeReport,
} from '../core/fleet/proof-outcome-join.js';
import { readPostMergeObservations, type PostMergeObservationReadResult } from '../core/fleet/post-merge-observations.js';
import { readLedgerTail } from '../core/router/outcomes.js';
import { readOutsidePrCommunitySeats, type OutsidePrCommunitySeatsRead } from '../core/router/community-seats.js';
import { standingRevertedPrKeys } from '../core/improve/reverted.js';
import { readRevertOutcomeRecords, type RevertLedgerRead } from '../core/improve/revert-ledger.js';
import { MERGE_BISECT_TAIL_BYTES, redMasterBreakageKeys } from '../core/improve/merge-bisect-backlog.js';

const usage = `Usage: phm fleet eval-report [--jobs <file>] [--market <file>] [--no-market] [--prs <file>]... [--days <n>] [--until <iso>] [--community <file>] [--no-community] [--no-observations] [--json]

Read-only weekly "fleet IQ" report: scores every merged PR for post-merge
durability (reverted / regressed / followed-up / stable / pending /
unobserved) and rolls revert, follow-up, CI-correlation and time-to-merge
rates up by lane, tier, lane+tier, repo, model, work class and author
(the recorded gh author login, so fleet-app and community-agent merges
compare on the same durability evidence; merges with no recorded author
group as 'unknown'). A Community seats section folds the outside-PR
outcome journal — merged non-fleet PRs per recorded agent convention —
as advisory context; outside PRs never enter the fleet cohort. The
standing revert set (outcome ledger, cloud tasks, the revert-outcomes
scan journal, post-merge observations and the authority index) and the
red-master breakage journal mark recorded reverts and default-branch
culprits 'reverted'/'regressed' even when no gh export covers the repo.

  --jobs <file>        Metrics jobs ledger. Default: ~/.ashlr-runs/metrics/jobs.jsonl
  --market <file>      Work-market decision journal (route_decision rows
                       supply each job's recorded work_class for the
                       by-work-class rollup). Default: work-market.jsonl
                       beside the jobs ledger.
  --no-market          Skip the work-market journal read.
  --prs <file>         gh-shaped merged-PR export; repeatable (JSON array or
                       JSONL). Adds mergeCommit joins, statusCheckRollup CI
                       evidence, and revert/overlapping-fix detection.
                       Produce with: gh pr list --state merged --json url,number,title,mergedAt,mergeCommit,files,statusCheckRollup,commits,body,author
                       phm fleet eval-prs-export requests the same author
                       field on its scalar export.
  --days <n>           Look-back window, 1-${MAX_EVAL_DAYS} days (default ${DEFAULT_EVAL_DAYS}).
  --until <iso>        Window end (default: now).
  --community <file>   Outside-PR outcome journal override. Default:
                       <runs>/metrics/outside-pr-outcomes.jsonl under the
                       ASHLR_RUNS_DIR runs root (else ~/.ashlr-runs).
  --no-community       Skip the outside-PR outcome journal read.
  --no-observations    Skip the signed post-merge observation ledger.
  --json               One JSON object on stdout.

Evidence honesty: a merge is "stable" only when the 72h window elapsed and
an evidence channel covered its repo; uncovered merges count as
"unobserved". Rankings sort on the Wilson lower bound. Nothing here merges,
routes or releases credit.`;

const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_PRS_FILES = 8;

async function readText(path: string, max = MAX_FILE_BYTES): Promise<string | null> {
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

/** Newest bounded tail of the append-only jobs ledger; null when missing/unreadable. */
const readJobsTail: NonNullable<FleetEvalReportDeps['read']> = async (path) => {
  const tail = await readLedgerTail(path);
  return tail.state === 'read' ? { text: tail.text, truncated: tail.truncated } : null;
};

/**
 * The standing revert join's live read: the same resolved set
 * `phm fleet outcomes`/`phm select` fold (standingRevertedPrKeys —
 * outcome-ledger reverts, cloud tasks, the revert-outcomes scan
 * journal, post-merge observations and the authority index), with the
 * scan journal read once and shared so `ledgerState` reports exactly
 * the read the fold consumed. A failed scan read is 'unreadable' and
 * contributes no scan keys; the sibling sources still fold.
 */
const defaultRevertJoin = (): EvalRevertJoin => {
  let scan: RevertLedgerRead;
  try {
    scan = readRevertOutcomeRecords();
  } catch {
    scan = { records: [], intact: false, reasons: ['read-failed'], state: 'unreadable' };
  }
  const ledgerState = scan.state === 'missing' ? 'missing'
    : scan.state === 'read' ? 'read'
    : scan.reasons.includes('ledger-too-large') ? 'too-large' : 'unreadable';
  return { keys: standingRevertedPrKeys(undefined, undefined, scan), ledgerState };
};

/** The red-master breakage join's live read: bounded tail of red-master.jsonl folded to culprit keys. */
const defaultBreakageJoin = async (journalPath: string): Promise<EvalBreakageJoin> => {
  const tail = await readLedgerTail(journalPath, MERGE_BISECT_TAIL_BYTES);
  if (tail.state !== 'read') {
    return { keys: new Set<string>(), state: tail.state, truncated: false };
  }
  return { keys: redMasterBreakageKeys(tail.text), state: 'read', truncated: tail.truncated };
};

export interface FleetEvalReportDeps {
  /** File reader for --jobs/--prs paths. A bare string is a complete read;
   * { text, truncated } marks a bounded tail. Defaults: the jobs ledger reads
   * its newest tail (readLedgerTail), --prs exports read whole-file. */
  read?: (path: string) => Promise<string | EvalReportJobsRead | null>;
  observations?: () => PostMergeObservationReadResult;
  /**
   * Community-seat journal read; defaults to readOutsidePrCommunitySeats.
   * Receives the --community path override, the report window in days and
   * the window end as `now`. --no-community skips the call entirely; a
   * thrown read degrades the report's communitySeats state to 'unreadable'.
   */
  communitySeats?: (opts: {
    journalPath?: string;
    windowDays?: number;
    now?: Date;
  }) => Promise<OutsidePrCommunitySeatsRead>;
  /**
   * Standing revert join read; defaults to the live fold. A throwing
   * read degrades sources.revertLedger to 'unreadable' with no keys —
   * never a command failure.
   */
  revertJoin?: () => EvalRevertJoin | Promise<EvalRevertJoin>;
  /**
   * Red-master breakage join read; defaults to a bounded tail of
   * red-master.jsonl beside the jobs ledger folded through
   * redMasterBreakageKeys. Receives the resolved journal path. A
   * throwing read degrades sources.redMaster to 'unreadable'.
   */
  breakageJoin?: (journalPath: string) => EvalBreakageJoin | Promise<EvalBreakageJoin>;
  now?: () => number;
}

interface Parsed {
  json: boolean;
  jobs?: string;
  market: boolean;
  marketPath?: string;
  prs: string[];
  days: number;
  until?: number;
  community: boolean;
  communityPath?: string;
  observations: boolean;
  resultsDir?: string;
}

function parseArgs(args: string[], allowResultsDir = false): Parsed | null {
  const parsed: Parsed = { json: false, market: true, prs: [], days: DEFAULT_EVAL_DAYS, community: true, observations: true };
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const next = args[i + 1];
    const take = (flag: string): string | null => {
      if (arg !== flag || next === undefined || next.startsWith('--')) return null;
      i += 1;
      return next;
    };
    if (arg === '--json' && !parsed.json) parsed.json = true;
    else if (arg === '--no-observations' && parsed.observations) parsed.observations = false;
    else if (arg === '--no-community' && parsed.community) parsed.community = false;
    else if (arg === '--no-market' && parsed.market) parsed.market = false;
    else if (arg === '--market' && parsed.marketPath === undefined) {
      const value = take('--market');
      if (value === null) return null;
      parsed.marketPath = value;
    }
    else if (arg === '--community' && parsed.communityPath === undefined) {
      const value = take('--community');
      if (value === null) return null;
      parsed.communityPath = value;
    }
    else if (allowResultsDir && arg === '--results-dir' && parsed.resultsDir === undefined) {
      const value = take('--results-dir');
      if (value === null) return null;
      parsed.resultsDir = value;
    } else if (arg === '--jobs' && parsed.jobs === undefined) {
      const value = take('--jobs');
      if (value === null) return null;
      parsed.jobs = value;
    } else if (arg === '--prs') {
      if (parsed.prs.length >= MAX_PRS_FILES) return null;
      const value = take('--prs');
      if (value === null) return null;
      parsed.prs.push(value);
    } else if (arg === '--days' && !seen.has('--days')) {
      const value = take('--days');
      const days = Number(value);
      if (value === null || !Number.isInteger(days) || days < 1 || days > MAX_EVAL_DAYS) return null;
      parsed.days = days;
    } else if (arg === '--until' && parsed.until === undefined) {
      const value = take('--until');
      const at = value === null ? NaN : Date.parse(value);
      if (!Number.isFinite(at)) return null;
      parsed.until = at;
    } else return null;
    seen.add(arg);
  }
  return parsed;
}

export async function cmdFleetEvalReport(args: string[], deps: FleetEvalReportDeps = {}): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) {
    process.stdout.write(`${usage}\n`);
    return 0;
  }
  const parsed = parseArgs(args);
  if (!parsed) {
    process.stderr.write(`${usage}\n`);
    return 2;
  }
  return runEvalReport(parsed, deps, FLEET_EVAL_REPORT_SCHEMA, (report) =>
    parsed.json ? `${JSON.stringify(report)}\n` : `${formatFleetEvalReport(report)}\n`);
}

/** `phm fleet proof outcomes`: eval-report inputs plus --results-dir, joined to proof artifacts. */
export async function cmdFleetProofOutcomes(args: string[], deps: FleetEvalReportDeps = {}): Promise<number> {
  const parsed = parseArgs(args, true);
  if (!parsed) {
    process.stderr.write(`${PROOF_OUTCOMES_USAGE}\n`);
    return 2;
  }
  const resultsDir = parsed.resultsDir ?? join(homedir(), '.ashlr-runs');
  return runEvalReport(parsed, deps, FLEET_PROOF_OUTCOMES_SCHEMA, (report) => {
    const joined = buildProofOutcomeReport(report, resultsDir);
    return parsed.json ? `${JSON.stringify(joined)}\n` : `${formatProofOutcomeReport(joined)}\n`;
  });
}

export const PROOF_OUTCOMES_USAGE = `Usage: phm fleet proof outcomes [--results-dir <dir>] [--jobs <file>] [--prs <file>]... [--days <n>] [--until <iso>] [--no-observations] [--json]

Read-only join of publisher proof artifacts to post-merge outcomes: did a
verified proof predict a durable merge? Each merged PR is attributed to its
job, the job's <id>.publish proof marker is verified (never executing recorded
commands), and durability is rolled up by proof state with Wilson intervals.
Missing or unreadable proof is reported as such, never guessed.

  --results-dir <dir>  Directory holding <job>.publish and proof files. Default: ~/.ashlr-runs
  Other flags match \`phm fleet eval-report\`. Emits fleet.proof-outcomes.v1.`;

async function runEvalReport(
  parsed: Parsed,
  deps: FleetEvalReportDeps,
  schema: string,
  render: (report: FleetEvalReport) => string,
): Promise<number> {
  const jobsPath = parsed.jobs ?? join(homedir(), '.ashlr-runs', 'metrics', 'jobs.jsonl');
  const jobsText = await (deps.read ?? readJobsTail)(jobsPath);
  // The market journal defaults beside the jobs ledger so a --jobs
  // override keeps its sibling work-market.jsonl; --no-market reports
  // 'unreported' rather than reading anything.
  const marketPath = parsed.marketPath ?? join(dirname(jobsPath), 'work-market.jsonl');
  const marketText = !parsed.market ? undefined : await (deps.read ?? readJobsTail)(marketPath);
  const prsTexts: string[] = [];
  let prsUnreadable = 0;
  for (const path of parsed.prs) {
    const raw = await (deps.read ?? readText)(path);
    const text = raw === null ? null : typeof raw === 'string' ? raw : raw.text;
    if (text === null) prsUnreadable++;
    else prsTexts.push(text);
  }
  const observations = parsed.observations
    ? (deps.observations ?? readPostMergeObservations)()
    : null;
  if (jobsText === null && prsTexts.length === 0 && !observations?.observations.length) {
    // --json still answers with the report envelope: the same schema the
    // success path emits, readOnly and an error reason, so a script never
    // parses prose on stderr for the failure verdict — the contract the
    // queue-* and lane-* report families already keep.
    if (parsed.json) {
      process.stdout.write(`${JSON.stringify({ schema, readOnly: true, error: 'no eval-report inputs available' })}\n`);
    }
    process.stderr.write('error: no eval-report inputs available (jobs ledger unreadable, no --prs export, observation ledger empty)\n');
    return 1;
  }
  const nowMs = (deps.now ?? Date.now)();
  const untilMs = parsed.until ?? nowMs;
  // Advisory context like the controller-quality read in router-weights: a
  // failed community-seat read degrades to 'unreadable', never a command
  // failure, and --no-community skips the read entirely ('unreported').
  const communitySeats = !parsed.community ? null : await (deps.communitySeats ?? readOutsidePrCommunitySeats)({
    ...(parsed.communityPath === undefined ? {} : { journalPath: parsed.communityPath }),
    windowDays: parsed.days,
    now: new Date(untilMs),
  }).catch((): OutsidePrCommunitySeatsRead => ({
    state: 'unreadable', path: '', truncated: false, ignored_rows: null,
    window_days: parsed.days, since: '', seats: [],
    areas: { cells: [], unknown: null, empty: null }, coverage: null,
  }));
  // Standing post-merge evidence joins — the same resolved sets every
  // sibling outcome consumer folds: the standing revert union and the
  // red-master journal's recorded culprit PRs (red-master.jsonl sits
  // beside jobs.jsonl in the metrics dir, like work-market.jsonl). A
  // failed read degrades that channel's sources state and contributes
  // no keys — never a command failure, never a fabricated verdict.
  const redMasterPath = join(dirname(jobsPath), 'red-master.jsonl');
  const revertJoin = await Promise.resolve()
    .then(() => (deps.revertJoin ?? defaultRevertJoin)())
    .catch((): EvalRevertJoin => ({ keys: new Set<string>(), ledgerState: 'unreadable' }));
  const breakageJoin = await Promise.resolve()
    .then(() => (deps.breakageJoin ?? defaultBreakageJoin)(redMasterPath))
    .catch((): EvalBreakageJoin => ({ keys: new Set<string>(), state: 'unreadable', truncated: false }));
  const report: FleetEvalReport = buildFleetEvalReport({
    jobsText,
    prsTexts,
    observations: observations === null
      ? null
      : {
          sourceState: observations.sourceState,
          rows: observations.observations.map((o) => ({
            outcome: o.outcome,
            mergeCommit: o.mergeCommit,
            confidence: o.confidence,
          })),
        },
    nowMs,
    windowDays: parsed.days,
    untilMs,
    communitySeats,
    marketText,
    revertJoin,
    breakageJoin,
  });
  if (prsUnreadable > 0) {
    process.stderr.write(`warning: ${prsUnreadable} --prs file(s) unreadable\n`);
  }
  process.stdout.write(render(report));
  return 0;
}
