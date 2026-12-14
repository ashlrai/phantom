/** `phm fleet score`: one scoreboard of what the fleet optimizes, with a trend for each number. */
import { join, resolve } from 'node:path';
import { defaultRunsDir } from '../core/fleet/landed-closes-read.js';
import { readScoreboard, scoreboardDays, scoreboardText, SCOREBOARD_MAX_DAYS } from '../core/fleet/scoreboard.js';
import { sanitizePublicJson } from '../core/util/public-json.js';

const usage = `Usage: phm fleet score [--days <n>] [--json] [--runs-dir <directory>]
One scoreboard: merged PRs, median time to merge, starts, empty finishes, merged per start and the
share of merged PRs that improve phantom itself. Shown per hour for the last 24 hours and per day,
each with a trend against the window before (up, down, flat or unknown). Read-only; a number with
no data prints as unknown, never zero.
  --days <n>         days in the daily view, 1 to ${SCOREBOARD_MAX_DAYS}, default 7
  --json             print JSON (schema fleet.scoreboard.v1), the same read as GET /api/verse/fleet/runs/scoreboard
  --runs-dir <dir>   fleet runs directory, default ASHLR_RUNS_DIR or ~/.ashlr-runs
Reads <runs-dir>/metrics/jobs.jsonl; exit 1 when it cannot be read, 2 on a bad option.`;

export interface FleetScoreDeps { now?: () => number; out?: (line: string) => void; err?: (line: string) => void }

export async function cmdFleetScore(args: string[], deps: FleetScoreDeps = {}): Promise<number> {
  const out = deps.out ?? console.log, err = deps.err ?? console.error;
  if (args.includes('--help') || args.includes('-h')) { out(usage); return 0; }
  let json = false, daysArg: string | undefined, runsArg: string | undefined;
  // --json can sit after the flag that fails, so the usage refusal reads it
  // off raw argv — the same rule the unfed/lane-starve report family
  // follows. The report envelope is the one the sibling read reports emit,
  // carrying the specific refusal reason the way fleet pool-readings does.
  const refuse = (reason: string): number => {
    if (args.includes('--json')) out(JSON.stringify({ schema: 'fleet.scoreboard.v1', readOnly: true, error: reason }));
    err(`phm fleet score: ${reason}\n${usage}`);
    return 2;
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!, next = args[i + 1];
    if (arg === '--json') json = true;
    else if (arg === '--days' && daysArg === undefined && next && !next.startsWith('-')) daysArg = args[++i];
    else if (arg === '--runs-dir' && runsArg === undefined && next && !next.startsWith('-')) runsArg = args[++i];
    else return refuse(`unknown or incomplete option ${arg}`);
  }
  const days = scoreboardDays(daysArg);
  if (days === null) return refuse(`--days takes a whole number from 1 to ${SCOREBOARD_MAX_DAYS}`);
  const runsDir = runsArg ? resolve(runsArg) : defaultRunsDir();
  const board = await readScoreboard({ metricsPath: join(runsDir, 'metrics', 'jobs.jsonl'), days, now: (deps.now ?? Date.now)() });
  out(json ? JSON.stringify(sanitizePublicJson(board)) : scoreboardText(board).join('\n'));
  return board.metrics === 'ok' ? 0 : 1;
}
