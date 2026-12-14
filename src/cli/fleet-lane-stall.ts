/** Read-only detection of old unfinished jobs on lanes reporting no running work. */
import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { queueStatusFailureMessage, queueStatusLanes, readQueueStatusDocument } from '../core/fleet/queue-status-read.js';

const USAGE = `Usage: ashlr fleet lane-stall [--min-minutes N] [--json]
List unfinished jobs older than N minutes (default 45) on lanes with running 0, grouped by lane. 
Age uses the .line file modification time. N must be a finite nonnegative number. 
Reads <ASHLR_RUNS_DIR or ~/.ashlr-runs>/queue. Exits 0 none, 1 stalled or the run markers cannot be read, 2 bad usage or a missing, unreadable, invalid or stale queue/status.json.
The verdict needs a fresh status.json: last_tick must parse, not be in the future, and be within two minutes of now — the same freshness rule fleet unfed applies. --json carries statusAsOf and statusFresh; a stale or untimestamped snapshot still lists the last published state, flagged never live, and exits 2.
The status read is classified like the sibling lane reports: a missing status names the probed path and the no-fleet fix, unreadable and invalid say which, and --json prints the failure as {"v":1,"readOnly":true,"error"} on stdout.`;

export interface LaneStallReader {
  runLines(): Promise<Array<{ text: string; mtimeMs: number }>>;
  finishedJobs(): Promise<ReadonlySet<string>>;
  queueStatus(): Promise<string>;
}
export interface FleetLaneStallDeps {
  reader?: LaneStallReader;
  runsDir?: string;
  now?: () => number;
}
export interface FleetLaneStallView {
  v: 1;
  minMinutes: number;
  lanes: Array<{ lane: string; jobs: Array<{ job: string; ageMinutes: number }> }>;
  /** status.json's `last_tick` as ISO-8601, or null when absent or unparseable. */
  statusAsOf: string | null;
  /**
   * Whether the snapshot is fresh enough to be a live verdict: a
   * dispatchd.status.v1 document whose `last_tick` parses, is not in the
   * future, and is within two minutes of the evaluation clock — the identical
   * rule the sibling lane reports apply.
   */
  statusFresh: boolean;
}

export function fsLaneStallReader(runsDir: string): LaneStallReader {
  const run = join(runsDir, 'queue', 'run');
  return {
    async runLines() {
      const rows = [];
      for (const name of (await readdir(run)).filter(n => n.endsWith('.line'))) {
        const path = join(run, name);
        rows.push({ text: await readFile(path, 'utf8'), mtimeMs: (await stat(path)).mtimeMs });
      }
      return rows;
    },
    async finishedJobs() {
      return new Set((await readdir(run)).filter(n => n.endsWith('.fin')).map(n => n.slice(0, -4)));
    },
    queueStatus: () => readFile(join(runsDir, 'queue', 'status.json'), 'utf8'),
  };
}

/** The status document's lanes map; any other shape is not a dispatchd status. */
function laneStatusMap(status: unknown): Record<string, { running?: unknown } | null> {
  const lanes = queueStatusLanes(status);
  if (lanes === null) throw new Error('invalid lane status');
  return lanes as Record<string, { running?: unknown } | null>;
}

/** Same freshness window `phm fleet unfed`, `starved`, `lane-share` and `idle-lanes` apply to status.json's last_tick. */
const STATUS_FRESH_MS = 120_000;

/**
 * status.json's `last_tick` freshness for the lane verdict: fresh only when the
 * document is a dispatchd.status.v1 status whose tick parses, is not in the
 * future, and is within STATUS_FRESH_MS of the evaluation clock — the identical
 * rule the sibling lane reports apply, so a dead dispatcher's last snapshot
 * never reads as a live "running 0" lane set.
 */
function statusSnapshotFreshness(status: unknown, nowMs: number): { statusAsOf: string | null; statusFresh: boolean } {
  const data = (typeof status === 'object' && status !== null && !Array.isArray(status) ? status : {}) as Record<string, unknown>;
  const tickMs = typeof data.last_tick === 'string' ? Date.parse(data.last_tick) : NaN;
  return {
    statusAsOf: Number.isFinite(tickMs) ? new Date(tickMs).toISOString() : null,
    statusFresh: data.schema === 'dispatchd.status.v1' && Number.isFinite(tickMs)
      && nowMs >= tickMs && nowMs - tickMs <= STATUS_FRESH_MS,
  };
}

/** Pure: group the marker scan's rows by explicitly idle lane. */
export function fleetLaneStallView(
  status: unknown,
  rows: ReadonlyArray<{ text: string; mtimeMs: number }>,
  finished: ReadonlySet<string>,
  now: number,
  minMinutes: number,
): FleetLaneStallView {
  const lanes = laneStatusMap(status);
  const groups = new Map<string, Array<{ job: string; ageMinutes: number }>>();
  for (const row of rows) {
    const fields = row.text.trimEnd().split('\t');
    const job = fields[0]?.trim(), lane = fields[2]?.trim();
    const age = (now - row.mtimeMs) / 60_000;
    if (!job || !lane || finished.has(job) || !Number.isFinite(age) || age <= minMinutes
      || !Object.hasOwn(lanes, lane) || lanes[lane]?.running !== 0) continue;
    const jobs = groups.get(lane) ?? [];
    jobs.push({ job, ageMinutes: Math.round(age * 10) / 10 });
    groups.set(lane, jobs);
  }
  return {
    v: 1,
    minMinutes,
    lanes: [...groups].sort(([a], [b]) => a.localeCompare(b))
      .map(([lane, jobs]) => ({ lane, jobs: jobs.sort((a, b) => b.ageMinutes - a.ageMinutes || a.job.localeCompare(b.job)) })),
    ...statusSnapshotFreshness(status, now),
  };
}

/** Missing or invalid running counts are unknown, never inferred to be zero. */
export async function readFleetLaneStall(reader: LaneStallReader, now: number, minMinutes = 45): Promise<FleetLaneStallView> {
  const status = JSON.parse(await reader.queueStatus());
  laneStatusMap(status);
  const rows = await reader.runLines();
  // Read markers after rows, so jobs completed during the scan are excluded.
  const finished = await reader.finishedJobs();
  return fleetLaneStallView(status, rows, finished, now, minMinutes);
}

export async function cmdFleetLaneStall(args: string[], deps: FleetLaneStallDeps = {}): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) { console.log(USAGE); return 0; }
  let minMinutes = 45, json = false;
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!;
    // --json still answers with the report envelope — read off raw argv since
    // the refusal can fire before a later --json token is consumed — so a
    // --json consumer never parses the stderr usage text for the verdict.
    if (!['--json', '--min-minutes'].includes(flag) || seen.has(flag)) {
      if (args.includes('--json')) console.log(JSON.stringify({ v: 1, readOnly: true, error: USAGE.split('\n')[0] }));
      console.error(USAGE); return 2;
    }
    seen.add(flag);
    if (flag === '--json') { json = true; continue; }
    const raw = args[++i];
    if (raw === undefined || !/^\d+(\.\d+)?$/.test(raw) || !Number.isFinite(Number(raw))) {
      if (args.includes('--json')) console.log(JSON.stringify({ v: 1, readOnly: true, error: '--min-minutes needs a finite nonnegative number' }));
      console.error(`error: --min-minutes needs a finite nonnegative number\n${USAGE}`); return 2;
    }
    minMinutes = Number(raw);
  }
  const runsDir = deps.runsDir ?? process.env.ASHLR_RUNS_DIR ?? join(homedir(), '.ashlr-runs');
  const reader = deps.reader ?? fsLaneStallReader(runsDir);
  const now = (deps.now ?? Date.now)();
  const statusPath = join(runsDir, 'queue', 'status.json');
  const fail = (error: string): number => {
    console.log(json ? JSON.stringify({ v: 1, readOnly: true, error }) : error);
    return 2;
  };
  // status.json is the verdict's required input, so its failure is classified
  // exactly like the sibling lane reports (starved, idle-lanes, lane-idle,
  // lane-starve, launchable, unfed): missing names the probed path and the
  // no-fleet fix, unreadable and invalid say which — never the old
  // content-free sentence for all three. The lanes shape is checked before
  // the marker reads, the same order readFleetLaneStall applies, so an
  // invalid document reports 'invalid' even when queue/run is also gone.
  const status = await readQueueStatusDocument(statusPath, () => reader.queueStatus());
  if (!status.ok) return fail(queueStatusFailureMessage('phm fleet lane-stall', statusPath, status.failure));
  try { laneStatusMap(status.status); } catch { return fail(queueStatusFailureMessage('phm fleet lane-stall', statusPath, 'invalid')); }
  let view: FleetLaneStallView;
  try {
    const rows = await reader.runLines();
    // Read markers after rows, so jobs completed during the scan are excluded.
    const finished = await reader.finishedJobs();
    view = fleetLaneStallView(status.status, rows, finished, now, minMinutes);
  } catch {
    const error = `Cannot read lane stall markers under ${join(runsDir, 'queue', 'run')}: the directory is missing or cannot be read.`;
    console.log(json ? JSON.stringify({ v: 1, readOnly: true, error }) : error);
    return 1;
  }
  if (json) console.log(JSON.stringify(view));
  else {
    if (!view.lanes.length) console.log('No stalled lane jobs.');
    else for (const group of view.lanes) {
      console.log(`${group.lane} (running 0):`);
      for (const job of group.jobs) console.log(`  ${job.job}: ${job.ageMinutes} min old`);
    }
    if (view.statusFresh === false) {
      console.log(view.statusAsOf === null
        ? 'Status snapshot age unknown: status.json has no readable last_tick; the lane list above is the last published state.'
        : `Status snapshot is stale: last dispatcher tick ${view.statusAsOf}; the lane list above is the last published state, not live.`);
    }
  }
  // A stale or untimestamped snapshot cannot support a live verdict: the
  // running-0 lane set above is the dispatcher's last published state, so
  // exit 2 the same way fleet starved, unfed, launchable, lane-share,
  // idle-lanes, lane-idle, lane-starve, trim and admission --details do.
  if (view.statusFresh !== true) return 2;
  return view.lanes.length ? 1 : 0;
}
