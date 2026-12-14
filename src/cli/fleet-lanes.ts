/** Per-lane engineering console, including launch-file hold evidence. */
import { isAbsolute } from 'node:path';
import { formatFleetLanes as formatBase } from './fleet.js';
import { getFleetLaneSnapshot, type FleetLaneSnapshot } from '../core/fleet/lane-console.js';

const usage = 'Usage: phm fleet lanes [--json] [--queue-dir <abs>]';

export function formatFleetLanes(snapshot: FleetLaneSnapshot): string {
  const held = snapshot.lanes.flatMap(lane => lane.held ? [
    `  HELD ${lane.lane}: ${lane.held.reason} · ${lane.held.launches_held_1h} held in the last hour · since ${lane.held.since}`,
    `    Next: ${lane.held.next_step}`,
  ] : []);
  return [formatBase(snapshot), ...held].join('\n');
}

export async function cmdFleetLanes(args: string[], read = getFleetLaneSnapshot): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) { console.log(usage); return 0; }
  // --json answers a usage refusal with the standard command envelope on
  // stdout — {schemaVersion, command, readOnly, error:{code,message,fix}} —
  // the same shape the dispatcher-gated fleet verbs, node, org and supply
  // print, so a --json consumer never parses prose on stderr for the verdict.
  // --json is read off raw argv because the failing token can precede it.
  const usageFail = (message: string): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schemaVersion: 1, command: 'lanes', readOnly: true,
      error: { code: 'usage', message: `fleet lanes: ${message}\n${usage}`, fix: 'Run: phm fleet lanes --help' } }));
    else process.stderr.write(`error: fleet lanes: ${message}\n`);
    return 2;
  };
  let queueDir: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--json') continue;
    if (arg === '--queue-dir') {
      const value = args[i + 1];
      if (!value || !isAbsolute(value)) return usageFail('--queue-dir requires an absolute path');
      queueDir = value;
      i++;
      continue;
    }
    return usageFail(`unknown option ${arg}`);
  }
  try {
    const snapshot = await read(queueDir ? { queueDir } : {});
    console.log(args.includes('--json') ? JSON.stringify(snapshot) : formatFleetLanes(snapshot));
    return 0;
  } catch {
    // --json still answers with the report envelope: no lanes key, an error
    // reason, exit 1 — the same shape the unfed/lane-starve/dead-heads family
    // uses, so a script never parses prose on stderr for the failure verdict.
    if (args.includes('--json')) console.log(JSON.stringify({ schema: 'fleet.lanes.v1', readOnly: true, error: 'lane snapshot unavailable' }));
    console.error('error: fleet lanes failed; check the queue directory');
    return 1;
  }
}
