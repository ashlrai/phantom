import { mapWindowMinutes } from '../core/fleet/org-map.js';
import { readFleetOrgMap } from '../core/verse/fleet-org-map-api.js';
import { sanitizePublicJson } from '../core/util/public-json.js';

const usage = 'Usage: phm fleet map [--minutes N] [--json]\nShow the org and retained agent messages (default 60 minutes; 1..1440).';

export async function cmdFleetMap(args: string[]): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) {
    console.log(`${usage}\n       phm fleet map messages [--json] [--since <10m|2h|1d|ISO|epoch>] [--before <10m|2h|1d|ISO|epoch>] [--agent <name>] [--with <name>] [--kind <kind>] [--priority <P0-P3>] [--job <id>] [--thread <label>] [--channel <name>] [--topic <topic>] [--contains <text>] [--from <name>] [--exclude-from <name>] [--to <name|lane|label>] [--in-reply-to <id>] [--id <id>] [--body-kind <kind>] [--result <reserved|admitted|complete|failed>] [--limit N] [--frame <cli>]\nThe last agent-to-agent messages, one line each; every filter is the phm messages vocabulary (see phm fleet map messages --help).`);
    return 0;
  }
  if (args[0] === 'messages') return (await import('./fleet-map-messages.js')).cmdFleetMapMessages(args.slice(1));
  let minutes = 60;
  const seen = new Set<string>();
  // --json is read off raw argv since the failing token can precede it; the
  // typed read-only envelope keeps a --json consumer off the stderr prose.
  const refuse = (): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schemaVersion: 1, command: 'map', readOnly: true, error: { code: 'usage', message: usage.split('\n')[0], fix: 'Run: phm fleet map --help' } }));
    process.stderr.write(`${usage}\n`);
    return 2;
  };
  try {
    for (let i = 0; i < args.length; i++) {
      const flag = args[i]!;
      if (seen.has(flag)) return refuse();
      seen.add(flag);
      if (flag === '--minutes' && args[i + 1] !== undefined) minutes = mapWindowMinutes(args[++i]);
      else if (flag !== '--json') return refuse();
    }
  } catch { return refuse(); }
  const map = sanitizePublicJson(await readFleetOrgMap(minutes));
  console.log(args.includes('--json') ? JSON.stringify(map) : JSON.stringify(map, null, 2));
  return 0;
}
