import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

import {
  hasPooledDatedEvent,
  idleLaneAges,
  DEFAULT_STUCK_AFTER_MIN,
  MAX_IDLE_LANE_LEDGER_BYTES,
  readIdleLaneEvents,
  type IdleLaneAge,
} from '../core/fleet/idle-lane-age.js';
import { IDLE_LANES_SCHEMA, parseIdleLanesDoc, type IdleLane } from '../core/fleet/idle-lanes.js';
import { queueStatusFailureMessage, readQueueStatusReport } from '../core/fleet/queue-status-read.js';
import { readLedgerTail } from '../core/router/outcomes.js';
export type { IdleLane } from '../core/fleet/idle-lanes.js';

export type IdleLaneReader = (path: string) => Promise<string>;

const COMMAND = 'phm fleet idle-lanes';

const usage = `Usage: ashlr fleet idle-lanes [--json]
Read lanes with queued work. Red: room to run. Warn: held. Exit 1 if any lane is red.
Each lane shows the age of its last jobs.jsonl event; a red lane quiet for 30 minutes or more is marked STUCK.
--stuck-after <min>  Mark a red lane STUCK after this many quiet minutes (default 30; the desktop uses 15).
The verdict needs a fresh status.json: last_tick must parse, not be in the future, and be within two minutes of now — the same freshness rule fleet unfed applies. Missing, unreadable, invalid or stale status exits 2, and --json carries statusAsOf and statusFresh.`;

/** Same freshness window `phm fleet unfed`, `starved` and `launchable` apply to status.json's last_tick. */
const STATUS_FRESH_MS = 120_000;

/**
 * status.json's `last_tick` freshness for the lane verdict: fresh only when the
 * document is a dispatchd.status.v1 status whose tick parses, is not in the
 * future, and is within STATUS_FRESH_MS of the evaluation clock — the identical
 * rule the sibling lane reports apply, so a dead dispatcher's last snapshot
 * never reads as a live verdict.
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

async function readBounded(path: string): Promise<string> {
  if (basename(path) === 'jobs.jsonl') {
    const ledger = await readLedgerTail(path, MAX_IDLE_LANE_LEDGER_BYTES);
    return ledger.state === 'read' ? ledger.text : '';
  }
  const info = await stat(path);
  if (!info.isFile() || info.size > MAX_IDLE_LANE_LEDGER_BYTES) throw new Error('unreadable or over read bound');
  return readFile(path, 'utf8');
}

/** Read dispatcher observations only; never change holds or launch work. */
export async function cmdFleetIdleLanes(
  args: string[],
  reader: IdleLaneReader = readBounded,
  now: number = Date.now(),
): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) {
    console.log(usage);
    return 0;
  }
  const stuckAfterArg = parseStuckAfterArg(args);
  if (stuckAfterArg === 'EXIT2') {
    // Every sibling lane report names the refused shape on stderr; a silent
    // exit 2 leaves a first-run operator or agent guessing which flag broke.
    // --json still answers with the report envelope — read off raw argv since
    // the refusal fires before the flag scan below — so a --json consumer
    // never parses the stderr usage text for the verdict.
    if (args.includes('--json')) console.log(JSON.stringify({ schema: IDLE_LANES_SCHEMA, readOnly: true, error: usage.split('\n')[0] }));
    console.error(usage);
    return 2;
  }
  const stuckAfterMin = stuckAfterArg ?? DEFAULT_STUCK_AFTER_MIN;
  const json = args.includes('--json');
  const runsDir = process.env.ASHLR_RUNS_DIR ?? join(homedir(), '.ashlr-runs');
  const statusPath = join(runsDir, 'queue', 'status.json');
  // The lane verdict and its ledger-age enrichment are one report, so the
  // status read's failure is classified exactly like the sibling lane reports
  // (starved, lane-starve, launchable, ...): missing names the probed path and
  // the no-fleet fix, unreadable and invalid say which — never one
  // content-free sentence for all three.
  const result = await readQueueStatusReport(statusPath, reader, async status => {
    const lanes = parseIdleLanesDoc(status);
    const events = await readIdleLaneEvents(runsDir, reader);
    const rows: Array<IdleLane & Partial<IdleLaneAge>> = hasPooledDatedEvent(events)
      ? idleLaneAges(lanes, events, now, stuckAfterMin) : lanes;
    return { lanes, rows, ...statusSnapshotFreshness(status, now) };
  });
  if (!result.ok) {
    const error = queueStatusFailureMessage(COMMAND, statusPath, result.failure);
    console.log(json ? JSON.stringify({ schema: IDLE_LANES_SCHEMA, readOnly: true, error }) : error);
    return 2;
  }
  const { lanes, rows, statusAsOf, statusFresh } = result.report;
  if (json) {
    console.log(JSON.stringify({ schema: IDLE_LANES_SCHEMA, readOnly: true, lanes: rows, stuckAfterMin, statusAsOf, statusFresh }));
  } else {
    const lines = rows.map(lane => {
      const base = `${lane.status}: ${lane.lane}: ${lane.running}/${lane.target} running, ${lane.queued} queued`;
      if (lane.quietMin === undefined) return base;
      return `${base}${lane.quietMin === null ? ', no ledger event' : `, last event ${lane.quietMin}m ago`}${lane.stuck ? ' STUCK' : ''}`;
    });
    if (lines.length === 0) lines.push('No idle lanes with queued work.');
    if (statusFresh === false) {
      lines.push(statusAsOf === null
        ? 'Status snapshot age unknown: status.json has no readable last_tick; counts above are the last published state.'
        : `Status snapshot is stale: last dispatcher tick ${statusAsOf}; counts above are the last published state, not live.`);
    }
    console.log(lines.join('\n'));
  }
  // A stale or untimestamped snapshot cannot support a live verdict: the lanes
  // above are the dispatcher's last published state, so exit 2 the same way
  // fleet starved, unfed, launchable and lane-starve do.
  if (statusFresh !== true) return 2;
  return lanes.some(lane => lane.status === 'red') ? 1 : 0;
}

/** Parse `--stuck-after <min>` or `--stuck-after=<min>` — the `=` spelling
 * matches the `--flag=value` form the node, org and pool parsers take. */
function parseStuckAfterArg(args: string[]): number | 'EXIT2' {
  let found = false;
  let jsonSeen = 0;
  let value: number | null = null;
  const consumed = new Set<number>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg : arg.slice(0, eq);
    if (name === '--stuck-after') {
      if (found) return 'EXIT2'; // repeated flag
      const raw = eq === -1 ? args[i + 1] : arg.slice(eq + 1);
      if (raw === undefined) return 'EXIT2'; // missing value
      const n = Number(raw);
      if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1 || n > 1440) return 'EXIT2';
      found = true;
      value = n;
      if (eq === -1) {
        consumed.add(i + 1); // mark the value token so it isn't treated as unknown
        i++; // skip the value token
      }
    } else if (arg === '--json') {
      jsonSeen++;
    }
  }
  // Reject unknown or duplicate flags. Only --stuck-after takes `=`; --json
  // stays exact-match so `--json=<x>` is refused rather than silently ignored.
  if (found || jsonSeen > 0) {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      const eq = arg.indexOf('=');
      const name = eq === -1 ? arg : arg.slice(0, eq);
      if (!(arg === '--json' || name === '--stuck-after') && !consumed.has(i)) return 'EXIT2';
    }
    if (jsonSeen > 1) return 'EXIT2'; // duplicate --json
    return value ?? DEFAULT_STUCK_AFTER_MIN;
  }
  if (args.length > 0) return 'EXIT2';
  return DEFAULT_STUCK_AFTER_MIN;
}
