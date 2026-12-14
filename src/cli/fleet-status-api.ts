import { fleetStatusApi } from '../core/fleet/status-api.js';

const usage = 'Usage: phm fleet status-api --json';
/** Every nonzero exit answers this typed read-only envelope on stdout;
 * stderr keeps the prose line and the exit codes stay pinned. */
const envelope = (reason: string): string =>
  JSON.stringify({ schema: 'fleet.status-api.v1', readOnly: true, error: reason });
export async function cmdFleetStatusApi(args: string[]): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) { console.log(usage); return 0; }
  // This verb speaks only --json, so every caller is a --json consumer: the
  // refusal answers the same typed read-only envelope the report schema
  // carries, while stderr keeps the prose usage and the exit stays 2.
  if (args.length !== 1 || args[0] !== '--json') {
    console.log(envelope(usage.split('\n')[0]));
    console.error(usage); return 2;
  }
  try { console.log(JSON.stringify(await fleetStatusApi())); return 0; }
  catch {
    console.log(envelope('fleet status unavailable'));
    console.error('error: fleet status unavailable'); return 1;
  }
}
