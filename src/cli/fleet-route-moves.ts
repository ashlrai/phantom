import { homedir } from 'node:os';
import { join } from 'node:path';
import { FLEET_ROUTE_MOVES_SCHEMA, readRouteMoves, type RouteMovesReport } from '../core/fleet/route-moves.js';

const usage = 'Usage: phm fleet route-moves [--hours N] [--json]\nShow dispatcher route moves and refusals in the last N hours (default 6).\nExit 0 when the journal reads (zero moves is a valid report), 2 when it cannot be read.';

export async function cmdFleetRouteMoves(args: string[]): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) { console.log(usage); return 0; }
  let hours = 6, seenHours = false, json = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--json' && !json) { json = true; continue; }
    // --hours=<N> spells the same flag as --hours <N> — the form the node, org
    // and fleet unfed parsers already take.
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg : arg.slice(0, eq);
    if (name !== '--hours' || seenHours) { console.error(usage); return 2; }
    const raw = eq === -1 ? args[i + 1] : arg.slice(eq + 1);
    if (raw === undefined || !/^(?:\d+\.?\d*|\.\d+)$/.test(raw)) { console.error(usage); return 2; }
    if (eq === -1) i++;
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0 || value > 87600) { console.error(usage); return 2; }
    hours = value;
    seenHours = true;
  }
  // The journal lives at the runs root (dispatchd.py's ev() stream), a
  // different file from queue/dispatch-events.log's planner events. A failed
  // read is a report-unavailable verdict, not a crash: like fleet unfed,
  // starved and idle-lanes it prints one line — the schema'd error envelope
  // under --json so scripted readers never see empty stdout — and exits 2.
  const logPath = join(process.env.ASHLR_RUNS_DIR || join(homedir(), '.ashlr-runs'), 'dispatch-events.log');
  let report: RouteMovesReport;
  try { report = await readRouteMoves(logPath, hours); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    const message = code === 'ENOENT' || code === 'ENOTDIR'
      ? `No dispatch-events.log at ${logPath}: this machine has no fleet publishing the runs-root dispatch journal. `
        + 'phm fleet route-moves reads the local dispatcher\'s route ledger — run it on a node running the fleet, or set ASHLR_RUNS_DIR to a runs root that has one.'
      : `${logPath} exists but cannot be read.`;
    console.log(json ? JSON.stringify({ schema: FLEET_ROUTE_MOVES_SCHEMA, readOnly: true, error: message }) : message);
    return 2;
  }
  console.log(json ? JSON.stringify(report) : [
    `Last ${hours} hours: ${report.moves} moves, ${report.refused} refused`,
    // journalStart is the retained evidence floor — journal content older
    // than it (cut by the bounded tail read or simply absent) is not counted.
    `Journal evidence from ${report.journalStart ?? 'unknown'}`,
    'By route (moves, refused):', ...report.pairs.map(p => `  ${p.from} -> ${p.to}: ${p.moves}, ${p.refused}`),
    'By tier (moves, refused):', ...report.tiers.map(t => `  ${t.tier}: ${t.moves}, ${t.refused}`),
    // The managed supervisor's ROUTE_HOLD lines carry the hysteresis reason
    // (launched lock, move cap, minimum residency); candidate-format
    // refusals have none, so the section prints only when reasons exist.
    ...(report.refusalReasons.length > 0
      ? ['Refusal reasons:', ...report.refusalReasons.map(r => `  ${r.reason}: ${r.refused}`)]
      : []),
    'Latest moves:', ...report.latest.map(e => `  ${e.at} ${e.id} ${e.from} -> ${e.to} (tier ${e.tier})`),
  ].join('\n'));
  return 0;
}
