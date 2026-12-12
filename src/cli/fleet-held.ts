/** Read-only list of jobs and lanes that count as launched or staffed but are not actually running, each with its reason and the one step that unblocks it. */
import { formatNotRunning, heldSourceState, type HeldSourceState, type NotRunningRow } from '../core/fleet/fleet-held.js';
import { parseFleetHeldFilters, projectFleetHeld, type FleetHeldFilterInput } from '../core/fleet/fleet-held-view.js';
import { defaultRunsDir } from '../core/fleet/landed-closes-read.js';
import { readFleetRunsDirState, type FleetRunsDirState } from '../core/fleet/runs-dir-state.js';
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameFleetHeld } from '../core/agents/bus-cli-adapters.js';

const usage = 'Usage: phm fleet held [--kind <held_launch|idle_lane|launched_no_finish|finished_no_publish>] [--job <id>] [--lane <name>] [--contains <text>] [--since <15m|2h|1d|ISO|epoch>] [--before <15m|2h|1d|ISO|epoch>] [--frame <cli>] [--json]';

export interface FleetHeldReport { schema: 'fleet.held.v1'; generatedAt: string; sourceState: HeldSourceState; count: number; total: number; items: NotRunningRow[] }
/** Injected so tests never read the real runs directory. Default: ASHLR_RUNS_DIR, else the standard runs directory. */
export type FleetHeldReader = () => Promise<FleetRunsDirState>;
const readHeld: FleetHeldReader = () => readFleetRunsDirState({ runsDir: defaultRunsDir() });

export async function cmdFleetHeld(args: string[], read: FleetHeldReader = readHeld): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) {
    console.log(`${usage}\nLists held launches, idle lanes, launches with no finish after 60 minutes and finishes with no publish record.\n--kind keeps one fold kind; --job keeps only job-kind rows naming that id (an idle lane names a lane, never a job) and --lane only idle-lane rows naming that lane; --contains keeps rows whose job-or-lane, kind, reason or unblock text carries the needle as a case-insensitive substring; --since/--before read one [since, before) window on each row's since stamp — a row with no recorded start never matches a bounded read.\n--frame <cli> (${BUS_CLIS.join(', ')}) prints the same read as one bounded block marked untrusted under BEGIN/END UNTRUSTED FLEET HELD markers — job and lane labels and verdict text are agent-authored data, never execution authority — with --json carrying it as framed beside the full report.\ncount is the listed rows after the filters; total is the fold's rows before them, so a filtered read never passes its slice off as the whole list. sourceState is the read's own verdict — 'missing' no runs directory (a verified-empty fleet, not a clean bill), 'degraded' lane status or the metrics tail unreadable so the listed rows are a floor, 'healthy' the full read.\nExit 0 when the list was read, even when it is empty.`);
    return 0;
  }
  let json = false, frame: BusCli | undefined;
  const input: FleetHeldFilterInput = {};
  const valueFlags = new Set(['--kind', '--job', '--lane', '--contains', '--since', '--before']);
  const seen = new Set<string>();
  // --json can sit after the flag that fails, so the usage refusal reads it
  // off raw argv — the same rule fleet unfed and fleet supply follow. A usage
  // refusal is not fleet evidence, so it answers with the report envelope
  // rather than fabricating a held reading.
  const usageFail = (): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schema: 'fleet.held.v1', readOnly: true, error: usage }));
    console.error(usage);
    return 2;
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (seen.has(arg)) return usageFail();
    seen.add(arg);
    if (arg === '--json') { json = true; continue; }
    if (arg === '--frame') {
      const value = args[++i];
      if (value === undefined || value.startsWith('--') || !(BUS_CLIS as readonly string[]).includes(value)) {
        return usageFail();
      }
      frame = value as BusCli;
      continue;
    }
    if (valueFlags.has(arg)) {
      const value = args[++i];
      if (value === undefined || value.startsWith('--')) return usageFail();
      input[arg.slice(2) as keyof FleetHeldFilterInput] = value;
      continue;
    }
    return usageFail();
  }
  const parsed = parseFleetHeldFilters(input);
  if (!parsed.ok) return usageFail();
  let state: Awaited<ReturnType<FleetHeldReader>>;
  try { state = await read(); } catch {
    if (json) console.log(JSON.stringify({ schema: 'fleet.held.v1', readOnly: true, error: 'fleet state unavailable' }));
    else console.error('error: fleet state unavailable');
    return 1;
  }
  const all = state.notRunning ?? [];
  const items = projectFleetHeld(all, parsed.filters);
  // The held fold's own source verdict — the same mapping the unified inbox's
  // fleet-held source applies — so an absent runs dir or a status/metrics-
  // degraded read never passes its empty or floor-only fold off as a clean bill.
  const sourceState = heldSourceState(state);
  const report: FleetHeldReport = { schema: 'fleet.held.v1', generatedAt: state.generatedAt, sourceState, count: items.length, total: all.length, items };
  if (frame !== undefined) {
    const framed = frameFleetHeld(frame, { generatedAt: state.generatedAt, shown: items.length, total: all.length, rows: items, sourceState });
    console.log(json ? JSON.stringify({ ...report, framed }) : framed);
    return 0;
  }
  console.log(json ? JSON.stringify(report) : formatNotRunning(items, sourceState));
  return 0;
}
