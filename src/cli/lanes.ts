import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readDispatchEventsLogWindow } from '../core/fleet/dispatch-events-read.js';
import { computeLanesHeld, lanesHeldLines } from '../core/fleet/lane-held.js';
import { jobsTailNote, readJobsTail } from '../core/fleet/report-ledger.js';
import { inferRequiredCapabilities, laneCanRun, laneCapabilities, LANE_CAPABILITIES } from '../core/fleet/lane-capabilities.js';
import { ORG_LANES } from '../core/fleet/org-map.js';
import { computeLaneFit } from '../core/fleet/lane-fit.js';
import { laneYieldAll, parseLaneJobs, type LaneYieldStats } from '../core/fleet/lane-yield-verdict.js';
import { parseSince } from '../core/fleet/agent-messages.js';
import { computeLaneYield, NEUTRAL_WEIGHT, type LaneYieldRow } from '../core/fleet/lane-yield-weight.js';
import { readFleetRunsDirState } from '../core/fleet/runs-dir-state.js';
import { readLaneTargets } from '../core/fleet/runs-lane-targets.js';
import { routeToEligibleLane, type LaneRouteDecision } from '../core/fleet/lane-route-eligibility.js';
import { buildFleetLiveSnapshot } from '../core/verse/fleet-live-api.js';
import { computeLaneHealth, laneHealthLine, stuckBadge } from '../core/fleet/lane-health.js';
import { readPauseState, pauseLine, type PausePaths } from '../core/fleet/pause-state.js';
import { defaultRunsDir } from '../core/fleet/landed-closes-read.js';
import { readLanePressure, type ReadLanePressureDeps } from '../core/fleet/lane-memory-pressure.js';
import { lanePoolWait, type PoolWait } from '../core/fleet/lane-pool-wait.js';
import { sanitizePublicJson } from '../core/util/public-json.js';

/** Newest bytes of metrics/jobs.jsonl the yield/route/fit verbs fold — the
 * same 32 MiB tail bound fleet unfed's claims fold and fleet class-share
 * apply to the append-only ledger. Older rows are not read; each verb
 * discloses the cut as ledgerTruncated instead of passing partial counts
 * off as the whole history. */
const LANES_JOBS_TAIL_BYTES = 32 * 1024 * 1024;

const USAGE = `Usage: phm lanes --json | phm lanes pool [--json] | phm lanes health [--json] | phm lanes fit --lane <lane> [--json]
       phm lanes yield [--json] [--since 24h] | phm lanes held [--json] | phm lanes caps [--check <prompt-file>] [--json]
       phm lanes pressure [--json] | phm lanes route [--size <size>] [--lane <name>] [--since <dur>] [--json]
"phm lanes pool" says per lane whether queued rows wait on a used-up pool (98% used or more, nothing running):
"waiting on a used-up pool until <time> (<n> rows)", "normal", or "no meter" (no pool reading, so unknown).
Calls, error rate, p50 latency and deployed commit per lane over the last 12 h,
plus a "stuck" badge with phase age for any run past its phase timeout.
"phm lanes yield" shows merged PRs per launch over each lane's last 50 jobs, the empty rate and the
weight the router uses (1 = neutral; unknown below 10 jobs), then a verdict per lane over --since (default 24h):
"low-yield" (80% or more of 20+ finished jobs ended empty; the router will not remap work there unless a job
names the lane), "productive", or "unknown" (under 10 finished jobs).
"phm lanes held" lists lanes whose own wrapper held launches in the last 60 min. A lane with 3 or more held
launches and no finished job is "self-held": the router skips it until a launch there finishes or 60 min pass.
"phm lanes caps" shows what each lane's sandbox can do (gh, network, browser, files outside the
worktree); with --check it says which lanes can run the job in that prompt file.
"phm lanes pressure" says, per lane, whether this Mac's memory is throttling it and why. Lanes whose model runs
on this Mac (codex-local by default, or memory_class "local" in queue/slots.json) step down first; cloud lanes keep
their target until memory is critical (under 15% free, or swap growing fast while memory is short). Read-only.
"phm lanes route" says which queue lane may take the next job, from the lane-targets snapshot
(queue/slots.json) and this fleet's running counts (queue/status.json). Held lanes, lanes at target 0
or already running their target, zero-paid lanes without a fresh flat-rate reading and low-yield lanes
are skipped with a reason; --size weighs recent yield for that row size, --lane names the lane the job
asks for (never skipped as low-yield) and --since sets the yield-verdict window (default 24h). Advisory
only: the dispatcher makes the real choice, and when a snapshot is not healthy no lane is chosen.
Health and pressure also report global or local-model launch pause switches.
Yield, route and fit read only the newest ${LANES_JOBS_TAIL_BYTES / (1024 * 1024)} MiB of
metrics/jobs.jsonl and say so (ledgerTruncated) when older rows were cut.
Figures that cannot be measured print "unknown".`;

const pct = (n: number | null): string => n === null ? 'unknown' : `${Math.round(n * 100)}%`;
function yieldLine(row: LaneYieldRow, min: number): string {
  const head = `${row.lane} / ${row.size === 'all' ? 'all sizes' : row.size}`;
  if (!row.known) return `${head}: unknown (${row.launches} of ${min} launches needed); router weight ${NEUTRAL_WEIGHT.toFixed(2)} (neutral)`;
  return `${head}: yield ${pct(row.yield)} (${row.merged} merged of ${row.launches} launches${row.reverted ? `, ${row.reverted} reverted` : ''}), empty ${pct(row.emptyRate)}; router weight ${row.weight.toFixed(2)}`;
}

function verdictLine(l: { lane: string } & LaneYieldStats, since: string): string {
  if (l.verdict === 'unknown') return `${l.lane}: unknown (${l.jobs} finished jobs in ${since}, 10 needed)`;
  return `${l.lane}: ${l.verdict} (${l.empty} of ${l.jobs} finished jobs ended empty, ${l.merged} merged in ${since})`;
}

const capWord = (v: boolean | null): string => v === null ? 'unknown' : v ? 'yes' : 'no';

/** `phm lanes caps [--check <prompt-file>] [--json]`: the capability table, or which lanes fit one job. */
async function lanesCaps(flags: string[]): Promise<number> {
  const checkAt = flags.indexOf('--check');
  const file = checkAt >= 0 ? flags[checkAt + 1] : undefined;
  const json = flags.includes('--json');
  const rest = flags.filter((x, i) => x !== '--json' && !(checkAt >= 0 && (i === checkAt || i === checkAt + 1)));
  if (rest.length || flags.filter(x => x === '--json').length > 1 || (checkAt >= 0 && (!file || file.startsWith('-') || flags.filter(x => x === '--check').length > 1))) {
    console.error(USAGE); return 2;
  }
  const table = ORG_LANES.map(lane => ({ lane, ...laneCapabilities(lane) }));
  if (file === undefined) {
    if (json) console.log(JSON.stringify(sanitizePublicJson({ schema: 'lanes.caps.v1', readOnly: true, capabilities: LANE_CAPABILITIES, lanes: table })));
    else for (const row of table) console.log(`${row.lane}: ${LANE_CAPABILITIES.map(c => `${c} ${capWord(row[c])}`).join(', ')}`);
    return 0;
  }
  let prompt: string;
  try { prompt = await readFile(file, 'utf8'); } catch { console.error(`Cannot read ${file}.`); return 1; }
  const needs = inferRequiredCapabilities(prompt);
  const lanes = ORG_LANES.map(lane => {
    const { ok, missing } = laneCanRun(lane, needs);
    return { lane, ok, missing, reason: ok ? null : `${lane} lacks ${missing.join(', ')}` };
  });
  if (json) console.log(JSON.stringify(sanitizePublicJson({ schema: 'lanes.caps.check.v1', readOnly: true, needs, lanes })));
  else {
    console.log(needs.length ? `This job needs: ${[...new Set(needs.map(n => n.capability))].join(', ')}.` : 'This job needs no special capability.');
    for (const l of lanes) console.log(l.ok ? `${l.lane}: can run` : `${l.lane}: skipped, ${l.reason}`);
  }
  return 0;
}

const laneWait = (l: { queued: number; running: number; seat?: { usedPct: number | null; resetAt: string | null } }, now: number): PoolWait =>
  lanePoolWait({ queued: l.queued, running: l.running, usedPct: l.seat?.usedPct ?? null, resetAt: l.seat?.resetAt ?? null }, now);

/** The shared bounded jobs-ledger read: newest `maxBytes` of
 * metrics/jobs.jsonl, first partial line dropped. `text` is null when the
 * ledger is absent or unreadable — the same "history unavailable" signal
 * the unbounded readFile produced — and `truncated` marks a retained tail
 * so callers disclose the cut rather than read it as whole history. */
async function readLanesLedger(runsDir: string, maxBytes: number): Promise<{ text: string | null; truncated: boolean }> {
  const read = await readJobsTail(join(runsDir, 'metrics', 'jobs.jsonl'), maxBytes);
  return { text: read.text, truncated: read.truncated };
}

/** One text-mode line naming the retained-tail bound when the ledger was cut. */
const ledgerTailNote = jobsTailNote;

/** `phm lanes route [--size <size>] [--lane <name>] [--since <dur>] [--json]`: which lane may take the next job. */
async function lanesRoute(flags: string[], runsDir: string, jobsBytes: number): Promise<number> {
  const json = flags.includes('--json');
  const at = (name: string): number => flags.indexOf(name);
  const sizeAt = at('--size'); const laneAt = at('--lane'); const sinceAt = at('--since');
  const value = (i: number): string | undefined => i >= 0 ? flags[i + 1] : undefined;
  const size = value(sizeAt); const named = value(laneAt); const sinceText = value(sinceAt) ?? '24h';
  const consumed = new Set<number>();
  for (const i of [sizeAt, laneAt, sinceAt]) if (i >= 0) { consumed.add(i); consumed.add(i + 1); }
  const rest = flags.filter((x, i) => x !== '--json' && !consumed.has(i));
  const badValue = [sizeAt, laneAt, sinceAt].some(i => i >= 0 && (flags.filter(x => x === flags[i]).length > 1 || i + 1 >= flags.length || flags[i + 1]!.startsWith('-')));
  const now = Date.now();
  const since = parseSince(sinceText, now);
  if (rest.length || badValue || flags.filter(x => x === '--json').length > 1 || since === null) { console.error(USAGE); return 2; }
  const [targets, state, ledgerRead] = await Promise.all([readLaneTargets({ runsDir }), readFleetRunsDirState({ runsDir }), readLanesLedger(runsDir, jobsBytes)]);
  const live: Record<string, number> = {};
  for (const lane of state.lanes) live[lane.lane] = lane.running;
  const ledger = ledgerRead.text;
  const yields = ledger === null ? undefined : computeLaneYield(ledger).rows;
  const verdicts: Record<string, LaneYieldStats> = {};
  if (ledger !== null) {
    for (const row of laneYieldAll(parseLaneJobs(ledger), ORG_LANES, { since, until: now })) verdicts[row.lane] = row;
  }
  let decision: LaneRouteDecision = routeToEligibleLane({ targets, live, yields, verdicts, size, named, now: new Date(now) });
  // Running counts are a snapshot input too: when status.json cannot be read, room is
  // unknown, so a lane the pure rule would pick is withheld rather than guessed.
  if (decision.lane !== null && state.sources.status !== 'healthy') {
    decision = { lane: null, testOnly: false, skipped: [{ lane: '*', kind: 'snapshot', reason: `Running counts are ${state.sources.status}, so room cannot be checked.` }, ...decision.skipped] };
  }
  if (json) {
    console.log(JSON.stringify(sanitizePublicJson({
      schema: 'lanes.route.v1', readOnly: true, lane: decision.lane, testOnly: decision.testOnly, skipped: decision.skipped,
      targetsState: targets.sourceState, statusState: state.sources.status, ledgerKnown: ledger !== null,
      ledgerTruncated: ledgerRead.truncated,
      size: size ?? null, named: named ?? null, since: new Date(since).toISOString(),
    })));
    return 0;
  }
  const tailNote = ledgerTailNote(ledgerRead.truncated, jobsBytes);
  if (tailNote !== null) console.log(tailNote);
  if (ledger === null) console.log('Job history is unavailable. Yield is unknown, so every lane is neutral.');
  if (state.sources.status !== 'healthy') console.log(`Running counts are ${state.sources.status}.`);
  if (decision.lane === null) console.log('No lane chosen.');
  else console.log(`Chosen: ${decision.lane}${decision.testOnly ? ' (low recent yield: give it a small, test-only row)' : ''}.`);
  for (const skip of decision.skipped) console.log(`  ${skip.lane}: ${skip.reason}`);
  return 0;
}

export interface LanesDeps extends PausePaths {
  runsDir?: string;
  pressure?: ReadLanePressureDeps;
  snapshot?: typeof buildFleetLiveSnapshot;
  /** Newest-bytes bound for the metrics/jobs.jsonl tail the yield, route and
   * fit verbs fold; defaults to LANES_JOBS_TAIL_BYTES. Tests inject a small
   * bound to exercise the truncated-ledger path without a 32 MiB fixture. */
  jobsLedgerBytes?: number;
  /** Newest-bytes bound for the dispatch-events.log tail the held verb folds;
   * defaults to the reader's own bound. Tests inject a small bound to exercise
   * the truncated-log disclosure without an 8 MiB fixture. */
  dispatchEventsTailBytes?: number;
}

export async function cmdLanes(args: string[], deps: LanesDeps = {}): Promise<number> {
  // Honor --help/-h in any position before a verb runs, so `phm lanes pool --help`
  // prints usage and exits 0 instead of being treated as an unknown flag (exit 2).
  if (args.includes('--help') || args.includes('-h')) {
    console.log(USAGE);
    return 0;
  }
  const runsDir = deps.runsDir ?? defaultRunsDir();
  const jobsBytes = deps.jobsLedgerBytes ?? LANES_JOBS_TAIL_BYTES;
  if (args.length === 1 && args[0] === '--json') {
    const state = await readFleetRunsDirState({ runsDir });
    const pause = await readPauseState(deps, runsDir);
    console.log(JSON.stringify(sanitizePublicJson({ schema: 'lanes.dispatchd.v1', readOnly: true, lastTick: state.lastTick,
      sourceState: state.sources.status, pause, pauseLine: pauseLine(pause), lanes: state.lanes.map(l => ({ ...l, poolWait: laneWait(l, Date.now()) })) })));
    return 0;
  }
  if (args[0] === 'pool') {
    const flags = args.slice(1);
    if (flags.some(x => x !== '--json') || flags.length > 1) { console.error(USAGE); return 2; }
    const state = await readFleetRunsDirState({ runsDir });
    const now = Date.now();
    const lanes = state.lanes.map(l => ({ lane: l.lane, ...laneWait(l, now) }));
    if (flags.length) console.log(JSON.stringify(sanitizePublicJson({ schema: 'lanes.pool.v1', readOnly: true, lastTick: state.lastTick, lanes })));
    else if (!lanes.length) console.log('No lane readings. Pool state is unknown.');
    else for (const l of lanes) console.log(`${l.lane}: ${l.words}`);
    return 0;
  }
  if (args.length === 0) {
    console.log(USAGE);
    return 2;
  }
  if (args[0] === 'held') {
    const flags = args.slice(1);
    if (flags.some(x => x !== '--json') || flags.length > 1) { console.error(USAGE); return 2; }
    // The window read keeps the tail's cut flag: launches older than the
    // retained tail cannot be matched to their lane, so a severed join is
    // disclosed (logTruncated + a closing note) rather than read as whole
    // history — the same discipline the jobs-ledger verbs apply.
    const events = await readDispatchEventsLogWindow(runsDir, deps.dispatchEventsTailBytes)
      .catch(() => ({ text: null as string | null, truncated: false }));
    const report = computeLanesHeld(events.text, Date.now(), events.truncated);
    if (flags.length) console.log(JSON.stringify(sanitizePublicJson(report)));
    else for (const line of lanesHeldLines(report)) console.log(line);
    return 0;
  }
  if (args[0] === 'yield') {
    const flags = args.slice(1);
    const at = flags.indexOf('--since');
    const sinceText = at >= 0 ? flags[at + 1] : '24h';
    const rest = flags.filter((x, i) => x !== '--json' && !(at >= 0 && (i === at || i === at + 1)));
    const now = Date.now();
    const since = sinceText ? parseSince(sinceText, now) : null;
    if (rest.length || flags.filter(x => x === '--json').length > 1 || flags.filter(x => x === '--since').length > 1 || since === null) { console.error(USAGE); return 2; }
    const ledgerRead = await readLanesLedger(runsDir, jobsBytes);
    const ledger = ledgerRead.text;
    const report = computeLaneYield(ledger);
    const lanes = ledger === null ? [] : laneYieldAll(parseLaneJobs(ledger), ORG_LANES, { since, until: now });
    if (flags.includes('--json')) console.log(JSON.stringify(sanitizePublicJson({ ...report, since: new Date(since).toISOString(), lanes, ledgerTruncated: ledgerRead.truncated })));
    else {
      const tailNote = ledgerTailNote(ledgerRead.truncated, jobsBytes);
      if (tailNote !== null) console.log(tailNote);
      if (!report.known) console.log('Job history is unavailable. Yield is unknown.');
      else {
        for (const l of lanes) console.log(verdictLine(l, sinceText!));
        if (!report.rows.length) console.log('No launches recorded yet. Every lane is neutral (weight 1).');
        for (const row of report.rows) console.log(yieldLine(row, report.minJobs));
      }
    }
    return 0;
  }
  if (args[0] === 'caps') return lanesCaps(args.slice(1));
  if (args[0] === 'pressure') {
    const flags = args.slice(1);
    if (flags.some(x => x !== '--json') || flags.length > 1) { console.error(USAGE); return 2; }
    const report = await readLanePressure({ ...deps.pressure, pausePath: deps.pausePath, pauseLocalPath: deps.pauseLocalPath, runsDir });
    if (flags.length) console.log(JSON.stringify(sanitizePublicJson(report)));
    else {
      if (report.pauseLine) console.log(report.pauseLine);
      for (const row of report.lanes) console.log(row.reason);
      for (const gap of report.gaps) console.log(`Note: ${gap}`);
    }
    return 0;
  }
  if (args[0] === 'fit') {
    const flags = args.slice(1);
    const laneIndex = flags.indexOf('--lane');
    const lane = laneIndex >= 0 ? flags[laneIndex + 1] : undefined;
    if (!lane || lane.startsWith('-') || flags.filter(x => x === '--lane').length !== 1 || flags.filter(x => x === '--json').length > 1 || flags.some((x, i) => i !== laneIndex && i !== laneIndex + 1 && x !== '--json')) {
      console.error(USAGE); return 2;
    }
    const ledgerRead = await readLanesLedger(runsDir, jobsBytes);
    const report = computeLaneFit(ledgerRead.text, lane);
    if (flags.includes('--json')) console.log(JSON.stringify(sanitizePublicJson({ ...report, ledgerTruncated: ledgerRead.truncated })));
    else {
      const tailNote = ledgerTailNote(ledgerRead.truncated, jobsBytes);
      if (tailNote !== null) console.log(tailNote);
      if (!report.known) console.log('Job history is unavailable. Fit is unknown.');
      else if (!report.kinds.length) console.log('No job history for this lane. Fit is unknown.');
      else for (const kind of report.kinds) console.log(`${kind.repo ?? 'unknown repo'} / ${kind.tier ?? 'unknown tier'} / ${kind.verb ?? 'unknown verb'}: ${kind.recommendation}; ${kind.prs}/${kind.jobs - kind.unknownOutcomes} produced a PR, ${kind.unknownOutcomes} unknown`);
    }
    return 0;
  }
  if (args[0] === 'route') return lanesRoute(args.slice(1), runsDir, jobsBytes);
  if (args[0] !== 'health' || args.slice(1).some((a) => a !== '--json')) {
    console.error(USAGE);
    return 2;
  }
  const { snapshot } = await (deps.snapshot ?? buildFleetLiveSnapshot)();
  const health = computeLaneHealth(snapshot);
  const pause = await readPauseState(deps, runsDir);
  if (args.includes('--json')) {
    console.log(JSON.stringify(sanitizePublicJson({ ...health, pause, pauseLine: pauseLine(pause) })));
    return 0;
  }
  const paused = pauseLine(pause);
  if (paused) console.log(paused);
  console.log(`Lane health, last ${health.window.hours} h (to ${health.window.until})`);
  for (const lane of health.lanes) {
    const badge = stuckBadge(lane);
    console.log(`${lane.lane}: ${laneHealthLine(lane)}${badge ? `  [${badge}]` : ''}`);
  }
  return 0;
}
