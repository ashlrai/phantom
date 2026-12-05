/**
 * core/fleet/route-moves.ts — dispatcher route moves and refusals from
 * dispatch-events.log. Backs `phm fleet route-moves [--hours N] [--json]`.
 *
 * The log is append-only and never compacted, so readers fold it line by
 * line. Two dispatcher grammars share the stream:
 *
 * - The managed tick supervisor (contrib/mac/dispatchd.py — the pinned
 *   ~/.ashlr-runs/bin/dispatchd.py install.sh ships) journals the hysteresis
 *   router's verdict once per ready row per tick: `ROUTE <job> <from>-><to>`
 *   on an accepted pool change and
 *   `ROUTE_HOLD <job> <from>-><to> reason=<launched|move_cap|minimum_residency>`
 *   while a proposed move stays refused. Neither line carries the job's
 *   tier — that lives on the ready row, not the event — so live-format
 *   events tally under tier 'unknown' rather than a guessed bucket. A held
 *   row is re-judged every tick, so the identical verdict re-emitted for one
 *   job is a single refusal episode, not N refusals: the fold counts an event
 *   only when its signature differs from that job's previous route verdict
 *   inside the window (a move between two identical holds makes the second
 *   hold a new episode).
 * - The host-integration candidate (contrib/mac/host-integration/
 *   dispatchd.candidate.py) spells the same two verdicts from its
 *   shared-pool router with spaced arrows and a tier suffix:
 *   `ROUTE <job> <from> -> <to> (tier <tier>)` and
 *   `ROUTE_REFUSED <job> <from> -> <to> (tier <tier> not accepted)`.
 *
 * Claim-time market events — FLEET_REBALANCE, ROUTE_BOOST, DEVIN_ROUTE — are
 * a different layer (the shared work market's choice at claim, already
 * accounted by `phm fleet unfed`'s override folds), not hysteresis route
 * verdicts, and are not counted here.
 *
 * Lines that do not parse or fall outside the window are skipped, never
 * thrown. The per-job signature map grows with distinct jobs holding route
 * verdicts in the window — bounded by queue throughput, not ledger size.
 */
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { localTimestamp } from './runs-parked-queue.js';

export interface RouteMove { at: string; id: string; from: string; to: string; tier: string; refused: boolean }
export const FLEET_ROUTE_MOVES_SCHEMA = 'fleet.route-moves.v1';
export interface RouteMovesReport {
  schema: typeof FLEET_ROUTE_MOVES_SCHEMA; hours: number; windowStart: string; windowEnd: string;
  moves: number; refused: number;
  pairs: Array<{ from: string; to: string; moves: number; refused: number }>;
  tiers: Array<{ tier: string; moves: number; refused: number }>;
  /** Refused episodes by the reason code the journal recorded — the
   *  managed supervisor's ROUTE_HOLD `reason=` (launched, move_cap,
   *  minimum_residency). Candidate-format refusals carry no reason code —
   *  their refusal is the tier check itself — and do not appear here. */
  refusalReasons: Array<{ reason: string; refused: number }>;
  latest: RouteMove[];
}

/** The candidate dispatcher's shared-pool router verdicts: spaced arrows, a
 *  tier suffix, and 'not accepted' marking the refusal. */
const CANDIDATE_LINE = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) (ROUTE|ROUTE_REFUSED) ([\w.-]+) ([\w.-]+) -> ([\w.-]+) \(tier ([\w.-]+)(?: (not accepted))?\)$/;
/** The managed supervisor's hysteresis verdicts: tight `->` arrows and no
 *  tier on the line; a refused proposal is ROUTE_HOLD with its hold reason. */
const LIVE_HOLD_LINE = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) ROUTE_HOLD ([\w.-]+) ([\w.-]+)->([\w.-]+) reason=(\S+)$/;
const LIVE_MOVE_LINE = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) ROUTE ([\w.-]+) ([\w.-]+)->([\w.-]+)$/;

interface ParsedRouteEvent {
  stamp: string;
  id: string;
  from: string;
  to: string;
  tier: string;
  refused: boolean;
  /** The journal's own refusal reason code; null when the format carries none. */
  reason: string | null;
}

/** One dispatch-events.log line -> its route verdict, or null when the line
 *  is not a route record or is internally inconsistent (a ROUTE verb
 *  carrying 'not accepted', or a ROUTE_REFUSED without it). */
function parseRouteEvent(line: string): ParsedRouteEvent | null {
  const candidate = CANDIDATE_LINE.exec(line);
  if (candidate !== null) {
    const refused = candidate[2] === 'ROUTE_REFUSED';
    if (refused !== (candidate[7] !== undefined)) return null;
    return { stamp: candidate[1]!, id: candidate[3]!, from: candidate[4]!, to: candidate[5]!,
      tier: candidate[6]!, refused, reason: null };
  }
  const hold = LIVE_HOLD_LINE.exec(line);
  if (hold !== null) {
    return { stamp: hold[1]!, id: hold[2]!, from: hold[3]!, to: hold[4]!,
      tier: 'unknown', refused: true, reason: hold[5]! };
  }
  const move = LIVE_MOVE_LINE.exec(line);
  if (move === null) return null;
  return { stamp: move[1]!, id: move[2]!, from: move[3]!, to: move[4]!,
    tier: 'unknown', refused: false, reason: null };
}

export interface RouteMoveTally {
  /** Fold one dispatch-events.log line; unparseable and out-of-window lines are skipped. */
  add(line: string): void;
  report(): RouteMovesReport;
}

/** Incremental fold of the route verdicts inside [now-hours, now]. */
export function routeMoveTally(hours: number, now: number): RouteMoveTally {
  const since = now - hours * 3_600_000;
  const events: RouteMove[] = [];
  const pairs = new Map<string, RouteMovesReport['pairs'][number]>();
  const tiers = new Map<string, RouteMovesReport['tiers'][number]>();
  const reasons = new Map<string, number>();
  /** Each job's last counted verdict signature: the managed supervisor
   *  re-judges a held row every tick, so an identical repeat is one episode
   *  re-emitted — counted once — while any different verdict (a move, a new
   *  target, a new hold reason) starts a new count. */
  const lastSignature = new Map<string, string>();
  return {
    add(line: string) {
      const parsed = parseRouteEvent(line);
      if (parsed === null) return;
      const ms = localTimestamp(parsed.stamp).ms;
      if (!Number.isFinite(ms) || ms < since || ms > now) return;
      const signature = parsed.refused
        ? `refused:${parsed.from}>${parsed.to}:${parsed.tier}:${parsed.reason ?? ''}`
        : `move:${parsed.from}>${parsed.to}`;
      if (lastSignature.get(parsed.id) === signature) return;
      lastSignature.set(parsed.id, signature);
      const event: RouteMove = { at: new Date(ms).toISOString(), id: parsed.id, from: parsed.from, to: parsed.to, tier: parsed.tier, refused: parsed.refused };
      events.push(event);
      const key = `${event.from}\0${event.to}`;
      const pair = pairs.get(key) ?? { from: event.from, to: event.to, moves: 0, refused: 0 };
      const tier = tiers.get(event.tier) ?? { tier: event.tier, moves: 0, refused: 0 };
      if (event.refused) { pair.refused++; tier.refused++; } else { pair.moves++; tier.moves++; }
      pairs.set(key, pair); tiers.set(event.tier, tier);
      if (parsed.refused && parsed.reason !== null) reasons.set(parsed.reason, (reasons.get(parsed.reason) ?? 0) + 1);
    },
    report() {
      const moves = events.filter(event => !event.refused);
      return { schema: FLEET_ROUTE_MOVES_SCHEMA, hours, windowStart: new Date(since).toISOString(), windowEnd: new Date(now).toISOString(),
        moves: moves.length, refused: events.length - moves.length,
        pairs: [...pairs.values()].sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to)),
        tiers: [...tiers.values()].sort((a, b) => a.tier.localeCompare(b.tier)),
        refusalReasons: [...reasons.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([reason, refused]) => ({ reason, refused })),
        latest: moves.sort((a, b) => b.at.localeCompare(a.at)).slice(0, 10) };
    },
  };
}

/** Parse only dispatcher route records with valid local timestamps in the requested window. */
export function routeMoves(text: string, hours = 6, now = Date.now()): RouteMovesReport {
  const tally = routeMoveTally(hours, now);
  for (const line of text.split(/\r?\n/)) tally.add(line);
  return tally.report();
}

/** Stream dispatch-events.log line by line; a missing or failed read rejects like readFile did. */
export async function readRouteMoves(path: string, hours = 6, now = Date.now()): Promise<RouteMovesReport> {
  const tally = routeMoveTally(hours, now);
  const lines = createInterface({ input: createReadStream(path, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of lines) tally.add(line);
  return tally.report();
}
