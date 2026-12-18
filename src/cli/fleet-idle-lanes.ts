import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';

import {
  hasPooledDatedEvent,
  idleLaneAges,
  DEFAULT_STUCK_AFTER_MIN,
  MAX_IDLE_LANE_LEDGER_BYTES,
  readIdleLaneEvents,
  type IdleLaneAge,
} from '../core/fleet/idle-lane-age.js';
import { IDLE_LANES_SCHEMA, parseIdleLanesDoc, type IdleLane } from '../core/fleet/idle-lanes.js';
import { queueStatusFailureMessage, queueStatusFreshness, readQueueStatusReport } from '../core/fleet/queue-status-read.js';
import { readLedgerTail } from '../core/router/outcomes.js';
export type { IdleLane } from '../core/fleet/idle-lanes.js';

export type IdleLaneReader = (path: string) => Promise<string>;

const COMMAND = 'phm fleet idle-lanes';

const usage = `Usage: ashlr fleet idle-lanes [--json] [--runs-dir <absolute-path>]
Read lanes with queued work. Red: room to run. Warn: held. Exit 1 if any lane is red.
Each lane shows the age of its last jobs.jsonl event; a red lane quiet for 30 minutes or more is marked STUCK.
--stuck-after <min>  Mark a red lane STUCK after this many quiet minutes (default 30; the desktop uses 15).
--runs-dir <absolute-path>  Read one copied standby snapshot instead of ASHLR_RUNS_DIR or ~/.ashlr-runs. Snapshot mode never falls back to this machine's live fleet.
The verdict needs a fresh status.json: last_tick must parse, not be in the future, and be within two minutes of now — the same freshness rule fleet unfed applies. Missing, unreadable, invalid or stale status exits 2, and --json carries statusAsOf and statusFresh.`;

async function readBounded(path: string): Promise<string> {
  if (basename(path) === 'jobs.jsonl') {
    const ledger = await readLedgerTail(path, MAX_IDLE_LANE_LEDGER_BYTES);
    return ledger.state === 'read' ? ledger.text : '';
  }
  const info = await stat(path);
  if (!info.isFile() || info.size > MAX_IDLE_LANE_LEDGER_BYTES) throw new Error('unreadable or over read bound');
  return readFile(path, 'utf8');
}

const CONTROL_OR_SEPARATOR = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

function validSnapshotRoot(path: string): boolean {
  return isAbsolute(path) && !CONTROL_OR_SEPARATOR.test(path)
    && !path.split(/[\\/]+/).some(part => part.toLowerCase().startsWith('.codex'));
}

function snapshotStatusFailureMessage(failure: 'missing' | 'unreadable' | 'invalid'): string {
  if (failure === 'missing') {
    return `No dispatcher status in the selected snapshot: queue/status.json is missing. `
      + `${COMMAND} --runs-dir reads snapshot evidence only and never falls back to this machine's live fleet.`;
  }
  if (failure === 'unreadable') {
    return `Cannot read the selected snapshot's queue/status.json: the file exists but cannot be read. `
      + `Snapshot mode never falls back to this machine's live fleet.`;
  }
  return `Cannot read the selected snapshot's queue/status.json: it is not a valid dispatchd status document. `
    + `Snapshot mode never falls back to this machine's live fleet.`;
}

/** Read dispatcher observations only; never change holds or launch work. */
export async function cmdFleetIdleLanes(
  args: string[],
  reader: IdleLaneReader = readBounded,
  now: number = Date.now(),
): Promise<number> {
  const parsed = parseIdleLanesArgs(args);
  if (parsed === 'HELP') {
    console.log(usage);
    return 0;
  }
  if (parsed === 'EXIT2') {
    // Every sibling lane report names the refused shape on stderr; a silent
    // exit 2 leaves a first-run operator or agent guessing which flag broke.
    // --json still answers with the report envelope — read off raw argv since
    // the refusal fires before the flag scan below — so a --json consumer
    // never parses the stderr usage text for the verdict.
    if (args.includes('--json')) {
      console.log(JSON.stringify({
        schema: IDLE_LANES_SCHEMA, readOnly: true,
        ...(args.includes('--runs-dir') ? { source_mode: 'snapshot' } : {}), error: usage.split('\n')[0],
      }));
    }
    console.error(usage);
    return 2;
  }
  const { json, stuckAfterMin } = parsed;
  const snapshot = parsed.runsDir !== undefined;
  const runsDir = parsed.runsDir ?? process.env.ASHLR_RUNS_DIR ?? join(homedir(), '.ashlr-runs');
  const statusPath = join(runsDir, 'queue', 'status.json');
  // The lane verdict and its ledger-age enrichment are one report, so the
  // status read's failure is classified exactly like the sibling lane reports
  // (starved, lane-starve, launchable, ...): live mode names the probed path
  // and the no-fleet fix, while snapshot mode keeps the class without naming
  // the private root — never one content-free sentence for all three.
  const result = await readQueueStatusReport(statusPath, reader, async status => {
    const lanes = parseIdleLanesDoc(status);
    const events = await readIdleLaneEvents(runsDir, reader);
    const rows: Array<IdleLane & Partial<IdleLaneAge>> = hasPooledDatedEvent(events)
      ? idleLaneAges(lanes, events, now, stuckAfterMin) : lanes;
    return { lanes, rows, ...queueStatusFreshness(status, now) };
  });
  if (!result.ok) {
    const error = snapshot
      ? snapshotStatusFailureMessage(result.failure)
      : queueStatusFailureMessage(COMMAND, statusPath, result.failure);
    console.log(json ? JSON.stringify({
      schema: IDLE_LANES_SCHEMA, readOnly: true, ...(snapshot ? { source_mode: 'snapshot' } : {}), error,
    }) : error);
    return 2;
  }
  const { lanes, rows, statusAsOf, statusFresh } = result.report;
  if (json) {
    console.log(JSON.stringify({
      schema: IDLE_LANES_SCHEMA, readOnly: true, ...(snapshot ? { source_mode: 'snapshot' } : {}),
      lanes: rows, stuckAfterMin, statusAsOf, statusFresh,
    }));
  } else {
    const lines = rows.map(lane => {
      const base = `${lane.status}: ${lane.lane}: ${lane.running}/${lane.target} running, ${lane.queued} queued`;
      if (lane.quietMin === undefined) return base;
      return `${base}${lane.quietMin === null ? ', no ledger event' : `, last event ${lane.quietMin}m ago`}${lane.stuck ? ' STUCK' : ''}`;
    });
    if (lines.length === 0) lines.push('No idle lanes with queued work.');
    if (snapshot) lines.unshift('Snapshot evidence: selected standby snapshot; not live fleet state.');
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

type ParsedIdleLanesArgs = { json: boolean; stuckAfterMin: number; runsDir?: string };

/** Parse `--stuck-after <min>` or `--stuck-after=<min>` — the `=` spelling
 * matches the `--flag=value` form the node, org and pool parsers take. */
function parseIdleLanesArgs(args: string[]): ParsedIdleLanesArgs | 'EXIT2' | 'HELP' {
  let json = false;
  let help = false;
  let stuckAfterMin = DEFAULT_STUCK_AFTER_MIN;
  let stuckAfterSeen = false;
  let runsDir: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--help' || arg === '-h') {
      if (help) return 'EXIT2';
      help = true;
      continue;
    }
    if (arg === '--json') {
      if (json) return 'EXIT2'; // duplicate --json
      json = true;
      continue;
    }
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg : arg.slice(0, eq);
    if (name === '--stuck-after') {
      if (stuckAfterSeen) return 'EXIT2'; // repeated flag
      const raw = eq === -1 ? args[i + 1] : arg.slice(eq + 1);
      if (raw === undefined) return 'EXIT2'; // missing value
      const n = Number(raw);
      if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1 || n > 1440) return 'EXIT2';
      stuckAfterSeen = true;
      stuckAfterMin = n;
      if (eq === -1) i++; // skip the value token
      continue;
    }
    if (arg === '--runs-dir') {
      if (runsDir !== undefined) return 'EXIT2';
      const value = args[i + 1];
      if (value === undefined || !validSnapshotRoot(value)) return 'EXIT2';
      runsDir = value;
      i++;
      continue;
    }
    return 'EXIT2';
  }
  if (help) return 'HELP';
  return { json, stuckAfterMin, ...(runsDir === undefined ? {} : { runsDir }) };
}
