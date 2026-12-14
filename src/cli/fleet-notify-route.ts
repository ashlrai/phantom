/**
 * `ashlr fleet notify-route <update.json>` — where one owner-bound update
 * would be delivered, on the fleet surface: the same
 * `readCommsNotifyRoute`/`planUpdateDelivery` projection the isolated fleet
 * server's `fleet_notify_route` and the native `ashlr_comms_notify_route`
 * tools serve through the one shared adapter, so the surfaces can never
 * disagree — the `phantom.notify.plan.v1` delivery plan plus MCP metadata:
 * the classified update type and rule (a named type wins; the approval,
 * merged and status aliases map to decision, shipped and fyi; otherwise the
 * text decides and plain news is an FYI; an unrecognized type stays unknown
 * and goes to the desktop app only), status pass-through, the recipient
 * (owner or the supplied `to` — outside the [mason]/[team] allowlist it
 * plans a draft, never a send), insideTeam/draftOnly, the replyFormat for
 * decision updates, rulesSource and the ordered deliveries steps on the one
 * owner threadId. An agent confined to `ashlr fleet` answers "if this
 * update went out now, which channel would it land on, would it send or
 * draft" in one call instead of shelling out to `phm notify route` or
 * reaching for an MCP server. `<update.json>` is the same file
 * `phm notify route <update.json>` reads — one JSON object of at most 64
 * KiB with only the id/type/source/text/status/to{channel,id} fields the
 * plan.v1 input admits (every field optional; unknown keys and mistyped
 * fields are refused before the read, the same argument rule the MCP tools
 * keep) — and `--available`/`--unavailable <imessage|email|desktop>` are
 * the same supplied availability scenario the CLI flags and the MCP
 * `availability` arg apply: omitted channels stay unknown, never a live
 * probe. The owner config dir stays server-owned (`fixedOwnerConfigDir` —
 * the real account home, never retargeted by HOME or ASHLR_* variables).
 * Read-only: routing never sends — `sent` is always false, the
 * owner-thread adapters do the sending under their own gates — the verb
 * writes nothing, queues nothing, reads no credential and grants no send,
 * pairing, dispatch, rule-change or delivery authority; a throwing read
 * answers unavailable: notify-route-unreadable, never an invented plan.
 * Update text and the echoed recipient are caller-supplied untrusted data,
 * never a secret value or owner handle.
 */
import { NOTIFY_CHANNELS, type NotifyAvailability, type NotifyChannel } from '../core/comms/owner-channel.js';
import {
  parseCommsNotifyRouteArgs, readCommsNotifyRoute,
  type CommsNotifyRouteArgs, type CommsNotifyRouteResult,
} from '../core/comms/notify-mcp.js';
import { notifyUpdatePlanLines, readNotifyUpdateFile } from '../core/comms/notify-rules.js';
import type { NotifyDeliveryPlan } from '../core/comms/notify-rules-schema.js';

const usage = `Usage: ashlr fleet notify-route <update.json> [--available <imessage|email|desktop>] [--unavailable <imessage|email|desktop>] [--json]

The fleet spelling of \`phm notify route <update.json>\` — the same
readCommsNotifyRoute/planUpdateDelivery projection the isolated fleet
server's fleet_notify_route and the native ashlr_comms_notify_route tools
serve, so the surfaces can never disagree: one phantom.notify.plan.v1
delivery plan plus MCP metadata classifying the update (a named type wins;
approval/merged/status alias to decision/shipped/fyi; otherwise the text
decides and plain news is an FYI; an unrecognized type stays unknown and
goes to the desktop app only), passing status through, resolving the
recipient (owner, or the supplied to — outside the [mason]/[team]
allowlist it plans a draft, never a send), and ordering the deliveries
steps on the one owner threadId. <update.json> is one JSON object of at
most 64 KiB carrying only the id/type/source/text/status/to{channel,id}
fields the plan.v1 input admits — every field optional, unknown keys and
mistyped fields refused before the read, the same argument rule the MCP
tools keep. --available/--unavailable <channel> repeat for the supplied
availability scenario (imessage, email, desktop; a channel named twice —
under either flag — is refused); omitted channels stay unknown, never a
live probe. The default output is the same lines \`phm notify route
<update.json>\` prints and --json prints the readCommsNotifyRoute result
verbatim. Read-only — routing never sends (sent is always false), it
writes nothing, queues nothing, reads no credential and grants no send,
pairing, dispatch, rule-change or delivery authority; a throwing read
answers unavailable: notify-route-unreadable, never an invented plan;
exit 0 on a successful read, 1 when the read reports unavailable, 2 on
usage.`;

export interface FleetNotifyRouteDeps {
  /** The plan read; tests inject a bound read or a spy. Production runs the same server-owned root `phm notify route` does. */
  plan?: (input: CommsNotifyRouteArgs) => CommsNotifyRouteResult | Promise<CommsNotifyRouteResult>;
  output?: (text: string) => void;
  error?: (text: string) => void;
}

export async function cmdFleetNotifyRoute(args: string[], deps: FleetNotifyRouteDeps = {}): Promise<number> {
  const output = deps.output ?? console.log;
  const error = deps.error ?? console.error;
  // --help/-h anywhere prints usage on stdout and exits 0 — the same
  // pre-scan every fleet read runs, ahead of the argument check so a
  // help token can never be mistaken for a value.
  if (args.includes('--help') || args.includes('-h')) { output(usage); return 0; }
  let updatePath: string | undefined;
  const availability: Partial<Record<NotifyChannel, NotifyAvailability>> = {};
  let json = false;
  const refuse = (why?: string): number => {
    const message = why === undefined ? usage : `${why}\n${usage}`;
    // --json is read off raw argv: the failing token can precede it, so a
    // --json consumer never parses prose on stderr for the verdict.
    if (json || args.includes('--json')) output(JSON.stringify({ schemaVersion: 1, command: 'notify-route', readOnly: true,
      error: { code: 'usage', message, fix: 'Run: phm fleet notify-route --help' } }));
    error(message);
    return 2;
  };
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === '--json') {
      if (json) return refuse();
      json = true;
      continue;
    }
    if (token === '--available' || token === '--unavailable') {
      const channel = args[++i];
      if (channel === undefined || !(NOTIFY_CHANNELS as readonly string[]).includes(channel) || Object.hasOwn(availability, channel)) {
        return refuse();
      }
      availability[channel as NotifyChannel] = token === '--available' ? 'available' : 'unavailable';
      continue;
    }
    if (token.startsWith('-') || updatePath !== undefined) return refuse();
    updatePath = token;
  }
  if (updatePath === undefined) return refuse();
  const file = readNotifyUpdateFile(updatePath);
  if (!file.ok) return refuse(file.error);
  // The same argument rule the MCP tools keep: only the plan.v1 input
  // fields, every one optional, refused before the read runs.
  const parsed = parseCommsNotifyRouteArgs({ update: file.update, availability });
  if (parsed === null) {
    return refuse('The update must be a phantom.notify.plan.v1 input object — only id, type, source, text, status and to{channel,id}, every field optional.');
  }
  const result = await (deps.plan ?? ((input: CommsNotifyRouteArgs) => readCommsNotifyRoute(input)))(parsed);
  if ('status' in result && result.status === 'unavailable') {
    if (json) output(JSON.stringify(result));
    else output(`unavailable: ${result.reason}`);
    return 1;
  }
  if (json) output(JSON.stringify(result));
  else for (const line of notifyUpdatePlanLines(result as NotifyDeliveryPlan)) output(line);
  return 0;
}
