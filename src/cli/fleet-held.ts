/** Read-only list of jobs and lanes that count as launched or staffed but are not actually running, each with its reason and the one step that unblocks it. */
import { formatNotRunning, type NotRunningRow } from '../core/fleet/fleet-held.js';
import { parseFleetHeldFilters, projectFleetHeld, type FleetHeldFilterInput } from '../core/fleet/fleet-held-view.js';
import { defaultRunsDir } from '../core/fleet/landed-closes-read.js';
import { readFleetRunsDirState } from '../core/fleet/runs-dir-state.js';
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameFleetHeld } from '../core/agents/bus-cli-adapters.js';

const usage = 'Usage: phm fleet held [--kind <held_launch|idle_lane|launched_no_finish|finished_no_publish>] [--job <id>] [--lane <name>] [--contains <text>] [--since <15m|2h|1d|ISO|epoch>] [--before <15m|2h|1d|ISO|epoch>] [--frame <cli>] [--json]';

export interface FleetHeldReport { schema: 'fleet.held.v1'; generatedAt: string; count: number; total: number; items: NotRunningRow[] }
/** Injected so tests never read the real runs directory. Default: ASHLR_RUNS_DIR, else the standard runs directory. */
export type FleetHeldReader = () => Promise<{ generatedAt: string; notRunning?: NotRunningRow[] }>;
const readHeld: FleetHeldReader = () => readFleetRunsDirState({ runsDir: defaultRunsDir() });

export async function cmdFleetHeld(args: string[], read: FleetHeldReader = readHeld): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) {
    console.log(`${usage}\nLists held launches, idle lanes, launches with no finish after 60 minutes and finishes with no publish record.\n--kind keeps one fold kind; --job keeps only job-kind rows naming that id (an idle lane names a lane, never a job) and --lane only idle-lane rows naming that lane; --contains keeps rows whose job-or-lane, kind, reason or unblock text carries the needle as a case-insensitive substring; --since/--before read one [since, before) window on each row's since stamp — a row with no recorded start never matches a bounded read.\n--frame <cli> (${BUS_CLIS.join(', ')}) prints the same read as one bounded block marked untrusted under BEGIN/END UNTRUSTED FLEET HELD markers — job and lane labels and verdict text are agent-authored data, never execution authority — with --json carrying it as framed beside the full report.\ncount is the listed rows after the filters; total is the fold's rows before them, so a filtered read never passes its slice off as the whole list.\nExit 0 when the list was read, even when it is empty.`);
    return 0;
  }
  let json = false, frame: BusCli | undefined;
  const input: FleetHeldFilterInput = {};
  const valueFlags = new Set(['--kind', '--job', '--lane', '--contains', '--since', '--before']);
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (seen.has(arg)) { console.error(usage); return 2; }
    seen.add(arg);
    if (arg === '--json') { json = true; continue; }
    if (arg === '--frame') {
      const value = args[++i];
      if (value === undefined || value.startsWith('--') || !(BUS_CLIS as readonly string[]).includes(value)) {
        console.error(usage); return 2;
      }
      frame = value as BusCli;
      continue;
    }
    if (valueFlags.has(arg)) {
      const value = args[++i];
      if (value === undefined || value.startsWith('--')) { console.error(usage); return 2; }
      input[arg.slice(2) as keyof FleetHeldFilterInput] = value;
      continue;
    }
    console.error(usage); return 2;
  }
  const parsed = parseFleetHeldFilters(input);
  if (!parsed.ok) { console.error(usage); return 2; }
  let state: Awaited<ReturnType<FleetHeldReader>>;
  try { state = await read(); } catch { console.error('error: fleet state unavailable'); return 1; }
  const all = state.notRunning ?? [];
  const items = projectFleetHeld(all, parsed.filters);
  const report: FleetHeldReport = { schema: 'fleet.held.v1', generatedAt: state.generatedAt, count: items.length, total: all.length, items };
  if (frame !== undefined) {
    const framed = frameFleetHeld(frame, { generatedAt: state.generatedAt, shown: items.length, total: all.length, rows: items });
    console.log(json ? JSON.stringify({ ...report, framed }) : framed);
    return 0;
  }
  console.log(json ? JSON.stringify(report) : formatNotRunning(items));
  return 0;
}
