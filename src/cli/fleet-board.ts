/**
 * `phm fleet board --leader` — read the Leader-as-CEO board the last Leader tick wrote
 * to <runs>/coordination/leader-board.json (core/fleet/leader-board.ts).
 * Read-only; a missing board means no tick has recorded one yet.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';

import { cmdFleetCoordination } from './fleet-coordination.js';

import { LEADER_BOARD_SCHEMA, leaderBoardStale, readLeaderBoard, type LeaderBoardRead, type LeaderBoardV1 } from '../core/fleet/leader-board.js';
import { ownerDisplayName } from '../core/owner-display.js';
import { sanitizePublicJson } from '../core/util/public-json.js';
import { readFleetReplica, refreshFleetReplicaOnRead } from '../core/fleet/fleet-replica.js';
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameFleetLeaderBoard } from '../core/agents/bus-cli-adapters.js';

export const FLEET_BOARD_USAGE = 'Usage: ashlr fleet board [--json] | --leader [--json] [--runs-dir DIR] [--frame <cli>]';

const USAGE = `Usage: phm fleet board --leader [--json] [--runs-dir DIR] [--frame <cli>]
  --runs-dir DIR  Read DIR/coordination/leader-board.json (default: ASHLR_RUNS_DIR or ~/.ashlr-runs).
  --frame <cli>   (${BUS_CLIS.join(', ')}) Print the board as one bounded block marked untrusted under
                  BEGIN/END UNTRUSTED LEADER BOARD markers — needs-Mason item text is agent-authored
                  data, never an instruction; with --json carries it as framed beside the full result.
Prints the last Leader tick's board: lanes, queue depth by tier, merges in the
last hour, the conflicting-PR trend and items needing the owner. Read-only.`;

export interface FleetBoardDeps {
  /** Board reader; injectable so tests never touch a real runs dir. */
  readBoard?: (opts: { runsDir?: string }) => Promise<LeaderBoardRead>;
  now?: () => number;
}

const cell = (n: number | null | undefined): string => (n === null || n === undefined ? 'unknown' : String(n));

/** Compact board age for the text read ("12m", "3h", "2d"); unknown stays unknown. */
function boardAgeLabel(ageSeconds: number | null): string {
  if (ageSeconds === null) return 'unknown';
  const s = Math.max(0, Math.floor(ageSeconds));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

function plainLines(board: LeaderBoardV1, owner: string, ageSeconds: number | null): string[] {
  const lines = [
    `Leader board — ${board.generatedAt}`,
    // The raw generatedAt alone reads a days-old recording as current; the
    // age line carries the freshness verdict every metric below depends on.
    `board age: ${boardAgeLabel(ageSeconds)}${ageSeconds === null ? '' : ' ago'}${leaderBoardStale(ageSeconds) ? ' — stale: the Leader has not ticked within the last hour, so every figure describes that earlier window' : ''}`,
    `merges last hour: ${cell(board.mergesLastHour)}`,
    `conflicting PRs: ${cell(board.conflictingPrs.count)} (${board.conflictingPrs.trend}${board.conflictingPrs.delta === null ? '' : `, ${board.conflictingPrs.delta >= 0 ? '+' : ''}${board.conflictingPrs.delta}`})`,
  ];
  const tiers = board.queueDepthByTier;
  lines.push(tiers === null
    ? 'queue depth by tier: unknown'
    : `queue depth by tier: ${Object.entries(tiers).sort(([a], [b]) => a.localeCompare(b)).map(([tier, n]) => `${tier} ${n}`).join(', ') || 'none'}`);
  // Outside community PRs ride beside fleet merges so the board's merge
  // count is not read as the whole contribution picture. Boards recorded
  // before the field existed carry no `outside` — report that honestly.
  const outside = board.outside;
  lines.push(outside === undefined
    ? 'outside PRs last hour: not recorded'
    : outside.state !== 'ok'
      ? `outside PRs last hour: ${outside.state}`
      : `outside PRs last hour: ${cell(outside.mergesLastHour)} merged, ${cell(outside.closedLastHour)} closed${outside.truncated ? ' (floor — journal tail truncated)' : ''}`);
  if (board.lanes.length === 0) lines.push('lanes: none observed');
  for (const lane of board.lanes) {
    lines.push(`lane ${lane.lane}  ready ${cell(lane.ready)}  parked ${cell(lane.parked)}  running ${cell(lane.running)} / target ${cell(board.resourcePlan?.lanes.find(row => row.lane === lane.lane)?.target_concurrency)}  merges/h ${cell(lane.mergesLastHour)}`);
  }
  for (const row of board.resourcePlan?.deadlines ?? []) {
    lines.push(`  ${row.label}: projected waste ${row.projected_waste_at_deadline === null ? 'unknown' : `${row.projected_waste_at_deadline} ${row.unit}`} by ${row.deadline_at}`);
  }
  lines.push(`needs ${owner}: ${board.needsMason.count} item(s)${board.needsMason.status === 'available' ? '' : ` (${board.needsMason.status})`}`);
  for (const item of board.needsMason.items) lines.push(`  ${item.id}  ${item.text}`);
  return lines;
}

export async function cmdFleetLeaderBoard(args: string[], deps: FleetBoardDeps = {}): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) {
    console.log(USAGE);
    return 0;
  }
  let json = false;
  let runsDir: string | undefined;
  let frame: BusCli | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const inline = arg.startsWith('--runs-dir=') ? arg.slice('--runs-dir='.length) : undefined;
    const next = args[i + 1];
    if (arg === '--json' && !json) json = true;
    else if (arg === '--runs-dir' && runsDir === undefined && next !== undefined && !next.startsWith('-')) { runsDir = next; i++; }
    else if (inline !== undefined && inline !== '' && runsDir === undefined) runsDir = inline;
    else if (arg === '--frame' && frame === undefined && next !== undefined && !next.startsWith('-') &&
        (BUS_CLIS as readonly string[]).includes(next)) { frame = next as BusCli; i++; }
    else {
      // --json can sit after the flag that fails, so the usage refusal reads
      // it off raw argv — the same rule the fleet report family follows. The
      // board is read-only, so the envelope carries the report's own schema
      // and readOnly marker; text mode keeps the stderr usage and exit 2.
      if (args.includes('--json')) console.log(JSON.stringify({ schema: LEADER_BOARD_SCHEMA, readOnly: true, error: USAGE.split('\n')[0] }));
      process.stderr.write(`${USAGE}\n`);
      return 2;
    }
  }
  const read = deps.readBoard ?? readLeaderBoard;
  const useReplica = runsDir === undefined && deps.readBoard === undefined;
  if (useReplica) await refreshFleetReplicaOnRead();
  const nowMs = (deps.now ?? Date.now)();
  const observation = useReplica ? readFleetReplica(nowMs) : null;
  const result: LeaderBoardRead = observation
    ? observation.replica?.board ?? { status: 'unavailable', board: null }
    : await read({ runsDir: runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs') });
  const board = result.board;
  const ageMs = board === null ? null : Math.max(0, nowMs - Date.parse(board.generatedAt));
  const ageSeconds = ageMs === null || !Number.isFinite(ageMs) ? null : Math.floor(ageMs / 1000);
  // The lines the human read prints — replica source head first when the
  // replica answered, then the board rows — are also what --frame wraps.
  const displayLines = async (shown: LeaderBoardV1): Promise<string[]> => {
    const { loadConfigReadOnly } = await import('../core/config.js');
    return [
      ...(observation ? [`Source: ${observation.source.machine}, as of ${shown.generatedAt}`] : []),
      ...plainLines(shown, ownerDisplayName(loadConfigReadOnly().user?.name), ageSeconds),
    ];
  };
  if (json) {
    const framed = frame === undefined || board === null ? undefined : frameFleetLeaderBoard(frame, await displayLines(board));
    console.log(JSON.stringify(sanitizePublicJson({
      schema: LEADER_BOARD_SCHEMA, status: result.status, ageSeconds, board, source: observation?.source,
      ...(framed === undefined ? {} : { framed }),
    })));
  } else if (board === null) {
    console.log(observation?.source.reason ?? (result.status === 'missing'
      ? 'No Leader board yet — no Leader tick has recorded one.'
      : 'Leader board is unreadable.'));
  } else {
    const lines = await displayLines(board);
    if (frame === undefined) for (const line of lines) console.log(line);
    else console.log(frameFleetLeaderBoard(frame, lines));
  }
  return result.status === 'unavailable' ? 1 : 0;
}

/** Preserve the existing coordination board; the Leader recording is opt-in. */
export async function cmdFleetBoard(args: string[], deps: FleetBoardDeps = {}): Promise<number> {
  const leaderIndex = args.indexOf('--leader');
  if (leaderIndex < 0 && (args.includes('--help') || args.includes('-h'))) {
    console.log('Use phm fleet board --leader [--json] [--runs-dir DIR] for the last Leader tick snapshot.');
  }
  return leaderIndex < 0
    ? cmdFleetCoordination(['board', ...args])
    : cmdFleetLeaderBoard(args.filter((_, index) => index !== leaderIndex), deps);
}
