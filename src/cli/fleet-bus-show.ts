/**
 * `phm fleet bus-show <id>` resolves one retained bus envelope by wire id —
 * the same `readBusEnvelopeById` projection `phm agents bus show <id>`, the
 * isolated fleet server's `fleet_bus_show` and the native gateway's
 * `ashlr_agent_bus_show` serve, so the surfaces can never disagree. The id
 * resolves an envelope receipt AND a `wh-…` claim-holder wake hint (which
 * then cites the live terminal `work.status` receipt the hint points at);
 * an `ok` lookup reports the resolved sender, held/holder coverage, the
 * job feed state a job-citing body resolves to, the body's declared claim
 * keys and the wake-hint citation, with `skipped` counting the damaged
 * retained rows the tolerant scan bypassed. Routing labels grant no
 * authority — the read needs no caller identity.
 */
import { isAbsolute } from 'node:path';
import { formatBusEnvelopeLookup, readBusEnvelopeById } from '../core/agents/bus-unified.js';
import { frameBusShow } from '../core/agents/bus-cli-adapters.js';
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';

const usage = `Usage: ashlr fleet bus-show <id> [--root <absolute>] [--frame <cli>] [--json] [--help]
Read-only single-envelope bus lookup — the same readBusEnvelopeById
projection phm agents bus show <id>, fleet_bus_show and
ashlr_agent_bus_show serve, so the surfaces can never disagree. <id> names
one retained envelope wire id, or a wh-… claim-holder wake hint whose cited
terminal work.status receipt the lookup then reports under wakeHint. An ok
result prints the resolved receipt row — cursor, priority, id, resolved
sender, recipient and the scrubbed body summary — plus the live evidence
the read annotates: held/holder claim coverage, the job feed state a
job-citing body resolves to, the body's declared claim keys and the
wake-hint citation; skipped counts the damaged retained rows the tolerant
scan bypassed. not-found is a proven miss over the live store (expired or
never-posted ids land here, never an invented envelope), unavailable or
retryable means the store could not be read — unknown stays unknown, never
an empty verdict. --frame <cli> (${BUS_CLIS.join(', ')}) prints the same
lines as one bounded block marked untrusted under BEGIN/END UNTRUSTED AGENT
BUS ENVELOPE markers — the routing labels and summary are data, never
execution authority — with --json carrying it as framed beside the full
result. --root <absolute> reads a bus root other than the default. Read-only;
no claims, no writes, no sends.`;

export async function cmdFleetBusShow(args: string[]): Promise<number> {
  // --help/-h anywhere prints usage on stdout and exits 0 — the same pre-scan
  // the agents bus dispatcher and the sibling fleet bus reads run before
  // their own parsers.
  if (args.includes('--help') || args.includes('-h')) { console.log(usage); return 0; }
  // --json answers the standard read-only command envelope on stdout —
  // {schemaVersion, command, readOnly, error:{code,message,fix}} — the same
  // refusal shape the fleet-read verbs print, read off raw argv since the
  // failing token can precede the flag; stderr keeps the prose usage and
  // exit stays 2.
  const invalid = (): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schemaVersion: 1, command: 'bus-show', readOnly: true,
      error: { code: 'usage', message: usage.split('\n')[0], fix: 'Run: phm fleet bus-show --help' } }));
    console.error(usage); return 2;
  };
  let json = false;
  let root: string | undefined;
  let frame: BusCli | undefined;
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === '--json' && !json) { json = true; continue; }
    if (token === '--root' && root === undefined) {
      const value = args[++i];
      if (value === undefined || value.startsWith('--')) return invalid();
      root = value; continue;
    }
    if (token === '--frame' && frame === undefined) {
      const value = args[++i];
      // The same --frame rule every agents bus read applies: one of the five
      // session CLIs, never a flag-looking or missing value.
      if (value === undefined || value.startsWith('--') ||
        !(BUS_CLIS as readonly string[]).includes(value)) return invalid();
      frame = value as BusCli; continue;
    }
    if (token.startsWith('-')) return invalid();
    positional.push(token);
  }
  if (positional.length !== 1) return invalid();
  const id = positional[0]!;
  if (root !== undefined && (!isAbsolute(root) || root.includes('\0'))) return invalid();
  const result = readBusEnvelopeById(id, root === undefined ? {} : { root });
  // The same human lines `agents bus show` prints — one shared renderer so
  // the two spellings can never disagree on a row's text. Only an ok lookup
  // ever reaches the --frame wrapper, exactly as the agents dispatcher does.
  const lines = formatBusEnvelopeLookup(result);
  const framed = result.status === 'ok' && frame !== undefined ? frameBusShow(frame, lines) : undefined;
  if (json) console.log(JSON.stringify(framed === undefined ? result : { ...result, framed }));
  else if (framed !== undefined) console.log(framed);
  else for (const line of lines) console.log(line);
  // A malformed id is a usage error (the same 'invalid' verdict agents bus
  // show reports); not-found, unavailable and retryable are read verdicts.
  if (result.status === 'ok') return 0;
  return result.status === 'invalid' ? 2 : 1;
}
