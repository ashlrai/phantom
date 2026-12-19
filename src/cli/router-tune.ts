import { isAbsolute } from 'node:path';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  COMMUNITY_SEATS_DEFAULT_WINDOW_DAYS,
  readOutsidePrCommunitySeats,
  type OutsidePrCommunitySeatsRead,
} from '../core/router/community-seats.js';
import {
  readControllerQuality,
  type ControllerQualityRead,
  type ControllerQualityReceipt,
} from '../core/router/controller-quality.js';
import { tuneRouterWeights, type RouterTuneReport } from '../core/router/tune.js';
import { communitySeatLines } from './community-seats-render.js';
import { cliErrorMessage, reportCliError } from './errors.js';

export const ROUTER_TUNE_USAGE =
  'Usage: phm router tune [--root <runs-dir>] [--min-sample <n>] [--max-shift <0<f<=1>] [--apply] [--json]\n' +
  'Folds metrics/jobs.jsonl outcomes (enriched by work-market.v1 route_decision rows) into\n' +
  'per-(work_class, lane) cohorts and proposes bounded router.weights.v1 multipliers vs the\n' +
  'work-class pool merge rate. Advisory only: dry run writes nothing; --apply appends\n' +
  'deduplicated proposal rows to metrics/router-weights.jsonl — consumed only as\n' +
  'observational evidence by the route-shadow-eval-sync tune-weights policy; no\n' +
  'router, bandit, queue or spend path routes on it.\n' +
  'Cohorts below --min-sample resolved outcomes (default 5) or with an unmeasurable pool are\n' +
  'refused, never guessed. The report also carries the outside-PR outcome journal\n' +
  '(metrics/outside-pr-outcomes.jsonl) as advisory per-agent community-seat tallies — outside\n' +
  'PRs carry no lane/work_class and never enter the proposals — and the fleet controller\'s\n' +
  'recorded lane-quality verdicts in <runs-dir>/queue/fleet-controller.json, joined onto each\n' +
  'cohort by lane as advisory context that never feeds the weight. Unknown evidence stays null.';

interface Parsed {
  root?: string;
  minSample?: number;
  maxShift?: number;
  apply: boolean;
  json: boolean;
  help: boolean;
}

function parse(args: string[]): Parsed | null {
  const out: Parsed = { apply: false, json: false, help: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--help' || arg === '-h') { out.help = true; return out; }
    else if (arg === '--json' && !out.json) out.json = true;
    else if (arg === '--apply' && !out.apply) out.apply = true;
    else if (arg === '--root' && out.root === undefined && args[i + 1] && !args[i + 1]!.startsWith('--')) out.root = args[++i];
    else if (arg === '--min-sample' && out.minSample === undefined && args[i + 1] && /^\d+$/.test(args[i + 1]!)) out.minSample = Number(args[++i]);
    else if (arg === '--max-shift' && out.maxShift === undefined && args[i + 1] && /^0?\.\d+$|^1(\.0+)?$/.test(args[i + 1]!)) out.maxShift = Number(args[++i]);
    else return null;
  }
  return out;
}

/** One compact text rendering of a validated route.quality.v1 receipt; nulls print as unknown. */
function qualityLine(r: ControllerQualityReceipt): string {
  const num = (v: number | null): string => v === null ? 'unknown' : String(v);
  const parts = [
    `weight ${num(r.from)}->${num(r.to)}`,
    `score=${num(r.score)}`,
    `resolved=${num(r.resolved)}`,
  ];
  if (r.ci_adverse_delta !== null) parts.push(`ci_adverse=${r.ci_adverse_delta}`);
  parts.push(`reason=${r.reason ?? 'unknown'}`, `mode=${r.mode ?? 'unknown'}`);
  if (r.decided_at !== null) parts.push(`decided_at=${r.decided_at}`);
  if (r.target_from !== null || r.target_to !== null) parts.push(`target ${num(r.target_from)}->${num(r.target_to)}`);
  return `  ${r.lane}: ${parts.join(' ')}`;
}

/**
 * The controller-quality section: per-lane route.quality.v1 verdicts when
 * the state file read, a coverage line for degraded states, nothing when
 * the caller supplied no read ('unreported' — the library default).
 */
function controllerQualityLines(report: RouterTuneReport): string[] {
  const state = report.controller_quality_state;
  if (state === 'unreported') return [];
  if (state !== 'read') {
    return [`controller-quality coverage: fleet-controller.json ${state}; no lane-quality verdicts joined`];
  }
  const lines = [
    'controller quality verdicts (route.quality.v1, newest per lane; advisory — the controller\'s own post-merge quality assessment beside each cohort\'s merge-rate inputs, never the weight):',
    ...(report.controller_quality !== null && report.controller_quality.length === 0
      ? ['  no lane-quality verdicts recorded']
      : (report.controller_quality ?? []).map(qualityLine)),
  ];
  if (report.controller_quality_invalid_rows !== null && report.controller_quality_invalid_rows > 0) {
    lines.push(`controller quality: ${report.controller_quality_invalid_rows} receipt rows failed validation and were not joined`);
  }
  return lines;
}

function textReport(report: RouterTuneReport): string {
  const lines = report.weights.map((w) =>
    `${w.work_class ?? 'unclassified'}\t${w.lane}\t${w.weight}\t${w.evidence_n}`);
  const refused = report.cohorts.filter((c) => c.status !== 'proposed').length;
  const community = communitySeatLines(report);
  const quality = controllerQualityLines(report);
  return (lines.length ? lines.join('\n') : 'No weight proposals.') +
    `\n${report.cohorts.length} cohorts, ${refused} refused, ${report.unattributed_outcomes} unattributed outcomes` +
    (report.applied ? `; applied ${report.applied.appended} rows (${report.applied.deduplicated} deduplicated)` : '') +
    (community.length > 0 ? `\n${community.join('\n')}` : '') +
    (quality.length > 0 ? `\n${quality.join('\n')}` : '');
}

/** Every argument-shape refusal lands here. --json can sit after the flag
 * that fails, so the refusal reads it off raw argv — the same rule the node
 * and fleet dispatchers follow — and a --json caller gets the standard
 * command envelope on stdout ({schemaVersion, command, error:{code,message,
 * fix}}) instead of prose alone on stderr; the usage text stays on stderr
 * and the exit code stays 2. tune can --apply (it appends router.weights.v1
 * proposal rows), so the envelope carries no readOnly marker. */
function tuneUsage(args: string[]): number {
  if (args.includes('--json')) {
    console.log(JSON.stringify({ schemaVersion: 1, command: 'router tune',
      error: { code: 'usage', message: ROUTER_TUNE_USAGE, fix: 'Run: phm router tune --help' } }));
  }
  console.error(ROUTER_TUNE_USAGE);
  return 2;
}

export async function cmdRouterTune(args: string[]): Promise<number> {
  const parsed = parse(args);
  if (!parsed) return tuneUsage(args);
  if (parsed.help) { console.log(ROUTER_TUNE_USAGE); return 0; }
  if (parsed.root !== undefined && !isAbsolute(parsed.root)) return tuneUsage(args);
  try {
    const runsDir = parsed.root ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
    // The community-seat and controller-quality reads are advisory
    // context like the sibling router-weights report: a journal problem
    // degrades to an 'unreadable' state on the report, never to a
    // command failure. Both are independent of the jobs ledger, so they
    // are read even when the outcome fold will find no usable jobs
    // ledger.
    const communitySeats = await readOutsidePrCommunitySeats({ runsDir }).catch(
      (): OutsidePrCommunitySeatsRead => ({
        state: 'unreadable', path: '', truncated: false, ignored_rows: null,
        window_days: COMMUNITY_SEATS_DEFAULT_WINDOW_DAYS, since: '', seats: [],
        areas: { cells: [], unknown: null, empty: null }, coverage: null,
      }));
    const controllerQuality = await readControllerQuality({ runsDir }).catch(
      (): ControllerQualityRead => ({ state: 'unreadable', path: '', receipts: [], invalid_rows: null }));
    const report = await tuneRouterWeights({
      runsDir,
      minSample: parsed.minSample,
      maxShift: parsed.maxShift,
      apply: parsed.apply,
      communitySeats,
      controllerQuality,
    });
    console.log(parsed.json ? JSON.stringify(report) : textReport(report));
    return 0;
  } catch (error) {
    if (error instanceof RangeError) return tuneUsage(args);
    reportCliError(
      `Could not tune the router (${cliErrorMessage(error)}). ` +
      'Check the routing evidence with `phm router models` and `phm doctor`, then retry (`phm --debug router tune` for a stack trace).',
      error,
    );
    return 1;
  }
}
