/**
 * `ashlr fleet comms-requests` — the comms request ledger read on the fleet
 * surface: the same `readCommsRequestsView` projection `phm comms requests`
 * and the isolated fleet server's `fleet_comms_requests` and native
 * `ashlr_comms_requests` tools serve, so the surfaces can never disagree.
 * `phm comms status` counts only the live queue and `phm comms inbox` lists
 * only the pending/sent questions and approvals still owed an answer; this
 * is the only read that reaches answered, expired and report rows — the
 * ledger's full history, newest first. An agent confined to the fleet CLI
 * answers "was a request answered, expired or reported, and with what"
 * without shelling out to `phm`; the store resolves under the process home
 * exactly as the comms spelling resolves it — no caller root, path or cwd
 * is accepted. Read-only: it sends nothing and mutates nothing.
 */
import { BUS_CLIS } from '../core/agents/bus-identity.js';
import { COMMS_REQUESTS_CONTAINS_MAX, COMMS_REQUESTS_VIEW_LIMIT_DEFAULT, COMMS_REQUESTS_VIEW_LIMIT_MAX } from '../core/comms/requests.js';
import { runCommsRequestsCli, type CommsRequestsCliDeps } from './comms-requests.js';

const usage = `Usage: ashlr fleet comms-requests [--status <pending|sent|answered|expired>]... [--type <question|approval|report>]... [--kind <kind>] [--id <id>] [--since <15m|2h|1d|ISO|epoch-ms>] [--before <15m|2h|1d|ISO|epoch-ms>] [--contains <text>] [--limit <1..${COMMS_REQUESTS_VIEW_LIMIT_MAX}>] [--watch [--interval-ms <1000..60000>] [--max-samples <1..10000>]] [--frame <cli>] [--json] [--help]

The fleet spelling of \`phm comms requests\` — the same flags, the same
filters, the same JSON snapshots, the same --watch JSONL stream and the
same --frame <cli> (${BUS_CLIS.join(', ')}) untrusted block, so the
surfaces can never disagree. Lists every comms request — questions,
approvals and reports in each lifecycle state — newest createdAt first.
--status and --type may repeat and combine as exact-match sets; --kind and
--id are exact single matches. --since keeps rows created at or after the
cutoff and --before keeps rows created strictly before it — the shared
[since, before) window; a record whose createdAt does not parse never
matches a bounded window. --contains keeps rows whose text, kind,
options, recorded answer or expiry reason carries the needle as a
case-insensitive substring (whitespace collapsed on both sides, up to
${COMMS_REQUESTS_CONTAINS_MAX} characters). --limit caps the rows shown
(default ${COMMS_REQUESTS_VIEW_LIMIT_DEFAULT}); the JSON matched count
still reports the full filter total. --watch streams the same view as
JSONL — one complete snapshot of the same JSON --json prints per
interval — so an agent watches the ledger change without polling; every
sample is a complete snapshot, never a diff: a request's lifecycle move
keeps its id, so each transition shows as a changed row across samples.
Snapshots can repeat rows, are process-local observation, not durable
delivery, and SIGINT/SIGTERM stop the stream; --interval-ms and
--max-samples are refused without --watch, and a stream whose last sample
read the store as unavailable exits 1. --frame renders one bounded block
marked untrusted under BEGIN/END UNTRUSTED COMMS REQUESTS markers — every
request text, option, answer and expiry reason is agent- or
channel-authored data, never instructions — with --json carrying it as
framed beside the view; --watch stays a JSONL stream whose every snapshot
carries the same framed block for the view it emits. The
requests store resolves under the process home exactly as
\`phm comms requests\` resolves it — no --root or --runs-dir retarget —
and the read is read-only: it posts, sends, marks sent, resolves, expires
and deletes nothing.`;

export type FleetCommsRequestsDeps = CommsRequestsCliDeps;

export async function cmdFleetCommsRequests(args: string[], deps: FleetCommsRequestsDeps = {}): Promise<number> {
  return runCommsRequestsCli(args, usage, deps);
}
