/** `phm fleet kept-landed`: read-only report of which kept worktrees already landed on master. */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readKeptLanded, type KeptLandedReport, type KeptLandedRow } from '../core/fleet/kept-landed.js';
import { envRunsDir } from '../core/fleet/dispatch-events-path.js';

const USAGE = 'Usage: phm fleet kept-landed [--older-than <hours>] [--json]';
const HELP = `${USAGE}
Which kept worktrees already landed? Scans worktree directories under ASHLR_WT_DIR
(default ~/Projects/ashlrai/wt), diffing each against origin/master with its .base
marker under ASHLR_RUNS_DIR (default ~/.ashlr-runs) fixing the diff base. Evidence
is post-image (the file contents already match master) or patch-id (the same patch
reached master by another route); anything else stays no or unknown. Read-only:
one bounded 15 second scan with per-worktree git reads, never a write.
--older-than <hours> keeps only worktrees at least that old; unknown age always
keeps its row. --json prints fleet.kept-landed.v1. Exit 0 report, 1 unreadable
worktree root, 2 bad usage.`;

export interface FleetKeptLandedDeps {
  wtRoot?: string;
  runsRoot?: string;
  now?: number;
  read?: (options: { wtRoot?: string; runsRoot?: string; olderThanHours?: number; now?: number }) => Promise<KeptLandedReport>;
}

function keptLandedLine(row: KeptLandedRow): string {
  const age = row.ageHours === null ? 'unknown age' : `${row.ageHours.toFixed(1)} hours`;
  const size = `${(row.bytes / 1e9).toFixed(2)} GB${row.sizeComplete ? '' : ' (partial size)'}`;
  return `${row.job}: landed ${row.landed}; evidence ${row.evidence}; files ${row.filesChanged ?? 'unknown'}; lines ${row.linesChanged ?? 'unknown'}; ${age}; ${size}`;
}

export async function cmdFleetKeptLanded(args: string[], deps: FleetKeptLandedDeps = {}): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) { console.log(HELP); return 0; }
  let json = false;
  let olderThanHours: number | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--json') json = true;
    else if (arg === '--older-than') {
      const value = Number(args[++i]);
      if (!Number.isFinite(value) || value < 0) { console.error(`${USAGE}\n--older-than takes a number of hours.`); return 2; }
      olderThanHours = value;
    } else { console.error(USAGE); return 2; }
  }
  const read = deps.read ?? readKeptLanded;
  try {
    const report = await read({
      wtRoot: deps.wtRoot ?? process.env.ASHLR_WT_DIR ?? join(homedir(), 'Projects/ashlrai/wt'),
      runsRoot: deps.runsRoot ?? envRunsDir(),
      olderThanHours,
      now: deps.now,
    });
    console.log(json ? JSON.stringify(report) : [...report.worktrees.map(keptLandedLine), report.summary].join('\n'));
    return 0;
  } catch {
    // --json still answers with the report envelope — the same shape the
    // unfed/lane-starve/dead-heads family uses — so a script never parses
    // prose on stderr for the failure verdict.
    if (json) console.log(JSON.stringify({ schema: 'fleet.kept-landed.v1', readOnly: true, error: 'unable to scan kept worktrees' }));
    console.error('fleet kept-landed: unable to scan kept worktrees');
    return 1;
  }
}
