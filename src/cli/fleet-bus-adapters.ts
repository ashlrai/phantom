/**
 * `phm fleet bus-adapters` prints the Agent Bus CLI adapter roster — the
 * fleet spelling of `ashlr agents bus adapters`. Both spellings read the
 * same `listBusCliAdapters` projection and `busCliAdapterLines` text, so
 * the surfaces can never disagree on which session CLIs ride the bus, the
 * providers each may report, whether an engine runner exists for the CLI
 * and which env markers detect a session of it. Read-only: the roster is a
 * constant projection — no store, registry, network or clock is touched —
 * and the adapter metadata is routing data, never authenticated identity
 * or execution authority.
 */
import { busCliAdapterLines, listBusCliAdapters } from '../core/agents/bus-cli-adapters.js';

const usage = `Usage: ashlr fleet bus-adapters [--json] [--help]
Print the Agent Bus CLI adapter roster: every session CLI on the bus
(claude, codex, devin, cursor, grok) with its display name, the providers
it may report, its session-detection env markers (names only, values are
never read), the engine runner entry or 'session' when the live session
reads its own inbox, and its note — the fleet spelling of
\`ashlr agents bus adapters\`, reading the same listBusCliAdapters
projection and busCliAdapterLines text so the surfaces can never
disagree. --json prints the { adapters } object verbatim; without it the
human-readable lines print. The command is read-only and grants no
dispatch, claim, merge or spend authority.`;

export async function cmdFleetBusAdapters(args: string[]): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) { console.log(usage); return 0; }
  let json = false;
  for (const arg of args) {
    if (arg === '--json' && !json) { json = true; continue; }
    console.error(`Invalid arguments. ${usage}`);
    return 2;
  }
  const adapters = listBusCliAdapters();
  console.log(json ? JSON.stringify({ adapters }) : busCliAdapterLines(adapters).join('\n'));
  return 0;
}
