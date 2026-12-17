/**
 * `ashlr fleet reply-state <request-id> [--frame <cli>] [--json]` — the one
 * reply-state read on the fleet surface: the same `readReplyState`
 * projection `phm channels reply-state <id>`, `phm work state <id>`, the
 * isolated fleet server's `fleet_work_state` tool and the native gateway's
 * `ashlr_comms_work_state` serve, so the surfaces can never disagree. This
 * is the contracted read every channel adapter and agent runs once before
 * replying about a work item (docs/WORK-ORDERS.md): RECEIVED / ASSIGNED /
 * RUNNING / BLOCKED / VERIFIED computed from the durable bus inbox,
 * work-claim and coordination records — never from message text — with the
 * canonical reply id (a repeat request in the same channel thread resolves
 * to the first request's id, so replies stay in one thread per work item),
 * the named owner and claim receipt or null, the running/blocker/verified
 * evidence fields, the missing-evidence list, the per-store `records`
 * coverage (`inboxSkipped` counted only when the settled scan proves it)
 * and `text`, the scrubbed STATE line plus one line of evidence a channel
 * adapter posts verbatim. `fleet work-status` answers the same verdict
 * family for a bus message id with the Slack journal ingress check and
 * `fleet work-trace` the deep evidence composition; this verb is the
 * reply-contract read itself — id, duplicateOf, records and the postable
 * line. An agent confined to `ashlr fleet` runs the contracted pre-reply
 * read in one call instead of shelling out to `phm`; the fleet root stays
 * server-owned at join(ashlrHome(), 'fleet'), the same root every spelling
 * reads — no caller root, path or cwd is accepted. `--frame <cli>` prints
 * the same verdict, as-of stamp and RUNNING/VERIFIED evidence detail lines
 * as one bounded block under the BEGIN/END UNTRUSTED CHANNEL REPLY STATE
 * markers — owner, claim, running-source, dependency and proof fields are
 * agent-authored evidence, data only and never execution authority — with
 * `--json` carrying it as `framed` beside the full
 * `phantom.channels.reply-state.v1` result. Read-only: the projection takes
 * no lock, writes nothing, sends nothing, claims nothing and grants no
 * dispatch, claim or merge authority; an id with no record answers
 * RECEIVED with "no owner yet" — an honest verdict, never an invented
 * assignment — and an unreadable store degrades inside the projection to
 * RECEIVED with `records` naming what could not be read, never an invented
 * state.
 */
import { BUS_CLIS } from '../core/agents/bus-identity.js';
import { runReplyStateCli } from './channels-reply-state.js';

const usage = `Usage: ashlr fleet reply-state <request-id> [--frame <cli>] [--json]

The fleet spelling of \`phm channels reply-state\` / \`phm work state\` —
the same readReplyState projection, flag grammar, human lines, framed
untrusted block and phantom.channels.reply-state.v1 JSON, so the surfaces
can never disagree. <request-id> is the retained bus envelope wire id of
the request; a repeat in the same channel thread resolves to the first
request's id. --frame <cli> (${BUS_CLIS.join(', ')}) prints the same lines
as one bounded untrusted block and --json prints the full result with
framed beside it. Read-only: writes nothing, sends nothing, claims nothing;
an unrecorded id answers RECEIVED, no owner yet — never an invented
assignment.`;

export async function cmdFleetReplyState(args: string[]): Promise<number> {
  return runReplyStateCli(args, usage, 'Run: phm fleet reply-state --help');
}
