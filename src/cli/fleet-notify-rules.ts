/**
 * `ashlr fleet notify-rules` — which channel each owner update type routes
 * to, on the fleet surface: the same `readCommsNotifyRules` projection the
 * isolated fleet server's `fleet_notify_rules` and the native
 * `ashlr_comms_notify_rules` tools serve through the one shared adapter, so
 * the surfaces can never disagree — the `phantom.notify.rules.v1` view plus
 * MCP metadata (source file-or-defaults with the stated problem, the six
 * editable rule rows with channel/isDefault/note, the channel labels and
 * the desktop mirror). An agent confined to `ashlr fleet` answers "which
 * channel does a decision, incident, digest, shipped or FYI update go to
 * under the owner's rules" in one call instead of shelling out to
 * `phm notify rules` or reaching for an MCP server; `phm notify rules set`
 * stays the human rule write this read-only verb never runs. The rules file
 * resolves at the server-owned owner config dir (`fixedOwnerConfigDir` —
 * the real account home `phm notify rules` reads, never retargeted by HOME
 * or ASHLR_* variables) and every key, caller root, path, cwd or
 * environment override is refused. Read-only: the projection opens one JSON
 * file, writes nothing, sends nothing and changes no rule; a throwing read
 * reports the adapter's own `unavailable: notify-rules-unreadable` verdict,
 * never an invented ruleset. Routing labels are untrusted data; the verb
 * grants no send, rule-change, pairing, dispatch or delivery authority.
 */
import { readCommsNotifyRules, type CommsNotifyRulesResult } from '../core/comms/notify-mcp.js';
import { notifyRulesLines } from '../core/comms/notify-rules.js';
import type { NotifyRulesView } from '../core/comms/notify-rules-schema.js';

const usage = `Usage: ashlr fleet notify-rules [--json]

The fleet spelling of \`phm notify rules\` — the same readCommsNotifyRules
projection the isolated fleet server's fleet_notify_rules and the native
ashlr_comms_notify_rules tools serve, so the surfaces can never disagree:
one phantom.notify.rules.v1 view plus MCP metadata answering which channel
each owner update type routes to — source file-or-defaults with the stated
problem, the six editable rule rows (decision, incident, texts-digest,
digest, shipped, fyi) each with channel/isDefault/note, the channel labels
and the desktop mirror every update also lands on. The default output is
the same lines \`phm notify rules\` prints and --json prints the
readCommsNotifyRules result verbatim. The rules file stays server-owned at
the real account home (fixedOwnerConfigDir — never retargeted by HOME or
ASHLR_* variables); \`phm notify rules set <type> <channel>\` stays the
human rule write this read-only verb never runs. Read-only — it writes
nothing, sends nothing and changes no rule; a throwing read answers
unavailable: notify-rules-unreadable, never an invented ruleset; exit 0 on
a successful read, 1 when the read reports unavailable, 2 on usage.`;

export interface FleetNotifyRulesDeps {
  /** The rules read; tests inject a bound read or a spy. Production runs the same server-owned root `phm notify rules` does. */
  read?: () => CommsNotifyRulesResult | Promise<CommsNotifyRulesResult>;
  output?: (text: string) => void;
  error?: (text: string) => void;
}

export async function cmdFleetNotifyRules(args: string[], deps: FleetNotifyRulesDeps = {}): Promise<number> {
  const output = deps.output ?? console.log;
  const error = deps.error ?? console.error;
  // --help/-h anywhere prints usage on stdout and exits 0 — the same
  // pre-scan every fleet read runs, ahead of the argument check so a
  // help token can never be mistaken for a value.
  if (args.includes('--help') || args.includes('-h')) { output(usage); return 0; }
  // The rules read takes no arguments but --json — the same surface
  // `phm notify rules [--json]` offers; every other token is a usage
  // error. A refused read answers --json with the standard command
  // envelope on stdout — {schemaVersion, command, readOnly,
  // error:{code,message,fix}} — the same shape the dispatcher-gated fleet
  // verbs print, so a --json consumer never parses prose on stderr for
  // the verdict. --json is read off raw argv because the failing token
  // can precede it.
  if (args.length > 1 || (args.length === 1 && args[0] !== '--json') || args.filter(a => a === '--json').length > 1) {
    if (args.includes('--json')) output(JSON.stringify({ schemaVersion: 1, command: 'notify-rules', readOnly: true,
      error: { code: 'usage', message: usage, fix: 'Run: phm fleet notify-rules --help' } }));
    error(usage);
    return 2;
  }
  const result = await (deps.read ?? (() => readCommsNotifyRules()))();
  if ('status' in result && result.status === 'unavailable') {
    if (args[0] === '--json') output(JSON.stringify(result));
    else output(`unavailable: ${result.reason}`);
    return 1;
  }
  if (args[0] === '--json') output(JSON.stringify(result));
  else for (const line of notifyRulesLines(result as NotifyRulesView)) output(line);
  return 0;
}
