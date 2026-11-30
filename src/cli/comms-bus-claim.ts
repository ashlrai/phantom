import { claimNextBusWork, type BusNextResult } from '../core/fleet/bus-next-claim.js';
import { waitClaimBusWork } from '../core/fleet/bus-wait-claim.js';
import { mutateBusWorkClaim, type BusClaimRequest } from '../core/fleet/bus-work-claims.js';
import { BUS_PRIORITIES } from '../core/fleet/bus-envelope.js';
import { parseSince } from '../core/fleet/agent-messages.js';
import { wireAwaitCancel } from '../core/util/await-support.js';
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameCommsBusRead } from '../core/agents/bus-cli-adapters.js';

export const COMMS_BUS_CLAIM_HELP = `phm comms bus next --to <address|topic> --owner <label> --lease-ms <1..3600000> [--wait-ms <1..300000>] [--id <envelope-id>] [--in-reply-to <id>] [--body-kind <kind>] [--contains <text>] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--priority <P0|P1|P2|P3>] [--channel <name>] [--topic <topic>] [--from <agent>] [--exclude-from <agent>] [--with <agent>] [--frame <cli>]
phm comms bus claim acquire --id <message-id> --owner <label> --lease-ms <1..3600000>
phm comms bus claim renew|release|complete --id <message-id> --token <claim-token>
Leases make one claimant per message ID: a live lease answers 'conflict' to everyone else.
next claims the oldest highest-priority live task (protocol kind 'task' or legacy {kind:'work'})
addressed to --to. --to may be a topic name or any label of one agent identity — handle,
agent:<handle>, stable id or alias — or a group:<channel>:<topic> address of a channel the
identity belongs to (minus its own channel posts), resolved through the identity registry;
an unresolvable --to or unreadable registry keeps exact-label matching. --id keeps only the receipt whose own wire id is strictly
equal, so a hinted or listed envelope claims in one step under the same addressed-to,
claimable-work and filter rules; --in-reply-to keeps only receipts whose own body cites that
envelope id through its inReplyTo field and --body-kind only receipts whose body carries that
exact kind discriminator ('work' the legacy convention, 'task' the protocol-v1 task) — the two
own-field matches every bus read applies; --contains keeps only
receipts whose scrubbed one-line summary carries the text, --since only receipts received at or
after the cutoff (15m, 2h, 1d, epoch ms or an ISO time), --before only receipts received strictly
before its own cutoff so the two compose one [since, before) window, --priority only one
P0..P3 band, --channel only receipts addressed to group:<name>:* of one bus channel,
--topic only receipts addressed to a well-formed group:<room>:<topic> address carrying
that exact topic — composing with --channel into one room and one topic —
--from only receipts one sender wrote, --exclude-from drops receipts sent under
every registered spelling of one identity and --with keeps only the two-way
exchange the --to address and one peer name — one endpoint an agent-identity
label, the other the peer's, so a channel-addressed assignment's group: to is
a room, never the peer —
the same rules every bus read applies, so the claimable set is exactly what the matching read
would list; empty's {candidates, held} totals count only the filtered scan. --wait-ms
<1..300000> turns the one-shot claim into the same bounded wait agents bus work
next --wait-ms and fleet bus-wait-claim run: each poll re-applies every filter,
so the wait claims exactly what the matching read would list and ends 'timeout'
when the window closes with nothing acquirable or 'cancelled' on SIGINT/SIGTERM.
--frame <cli> (${BUS_CLIS.join(', ')}) marks the one peer-authored body an
acquired claim hands back: the claimed receipt renders as the same bounded
block comms bus read --frame produces — BEGIN/END UNTRUSTED AGENT BUS MESSAGES
markers, the same scrub and 32 KiB clip bound — carried as the framed field
beside the JSON result, so the message a next turn acts on is marked untrusted
data exactly like every bus read; only acquired carries a receipt, so empty and
refused outcomes frame nothing.
Exit 0 acquired or
empty, 1
unavailable/retryable/timeout/cancelled, 2 invalid. An empty result still reports {candidates, held}: the live
claimable receipts the scan found addressed to --to and how many answered conflict, so a dry
well (candidates 0) reads differently from held work. Claim output includes the token; never log it. Renew
reuses the original lease length.
Coordination only: a claim confers no authenticated identity and executes nothing.`;

const LEASE_FLAG = '--lease-ms';
const CLAIM_ACTIONS = ['acquire', 'renew', 'release', 'complete'] as const;
const CLAIM_OK = ['acquired', 'renewed', 'released', 'completed'];

/** Parses `--flag value` pairs from the allowed set; flag-like values need `--flag=value`, which this rejects. */
function flagValues(args: string[], allowed: readonly string[]): Map<string, string> | undefined {
  const values = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const key = args[i]!, value = args[++i];
    if (!allowed.includes(key) || values.has(key) || value === undefined || value.startsWith('--')) return undefined;
    values.set(key, value);
  }
  return values;
}

function wholeNumber(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  return /^\d+$/.test(value) ? Number(value) : NaN;
}

/** Thin handler for `comms bus next` and `comms bus claim`; all lease logic lives in core. */
export async function cmdCommsBusClaim(verb: 'next' | 'claim', args: string[], root: string | undefined): Promise<number> {
  const invalid = (): number => { console.log(JSON.stringify({ status: 'invalid' })); return 2; };
  if (verb === 'next') {
    const values = flagValues(args, ['--to', '--owner', LEASE_FLAG, '--wait-ms', '--id', '--in-reply-to', '--body-kind', '--contains', '--since', '--before', '--priority', '--channel', '--topic', '--from', '--exclude-from', '--with', '--frame']);
    const to = values?.get('--to'), owner = values?.get('--owner'), lease = wholeNumber(values?.get(LEASE_FLAG));
    const sinceRaw = values?.get('--since');
    const since = sinceRaw === undefined ? undefined : parseSince(sinceRaw);
    const beforeRaw = values?.get('--before');
    const before = beforeRaw === undefined ? undefined : parseSince(beforeRaw);
    const priority = values?.get('--priority');
    const waitMs = wholeNumber(values?.get('--wait-ms'));
    const frame = values?.get('--frame');
    if (!values || to === undefined || owner === undefined || lease === undefined ||
        (sinceRaw !== undefined && since === null) ||
        (beforeRaw !== undefined && before === null) ||
        (priority !== undefined && !(BUS_PRIORITIES as readonly string[]).includes(priority)) ||
        (frame !== undefined && !(BUS_CLIS as readonly string[]).includes(frame))) return invalid();
    const claim = { to, owner, leaseMs: lease, root, id: values.get('--id'),
      inReplyTo: values.get('--in-reply-to'), bodyKind: values.get('--body-kind'),
      contains: values.get('--contains'), since: since ?? undefined, before: before ?? undefined,
      priority: priority as (typeof BUS_PRIORITIES)[number] | undefined,
      channel: values.get('--channel'), topic: values.get('--topic'), from: values.get('--from'), excludeFrom: values.get('--exclude-from'),
      with: values.get('--with') };
    let result: BusNextResult;
    if (waitMs === undefined) {
      result = claimNextBusWork(claim);
    } else {
      const controller = new AbortController();
      const detach = wireAwaitCancel(controller);
      try {
        result = await waitClaimBusWork({ ...claim, waitMs }, controller.signal);
      } finally { detach(); }
    }
    const framed = frame !== undefined && 'receipt' in result
      ? frameCommsBusRead(frame as BusCli, [result.receipt]) : undefined;
    console.log(JSON.stringify(framed === undefined ? result : { ...result, framed }));
    return result.status === 'acquired' || result.status === 'empty' ? 0 : result.status === 'invalid' ? 2 : 1;
  }
  const [action, ...rest] = args;
  if (!(CLAIM_ACTIONS as readonly string[]).includes(action!)) return invalid();
  const acquire = action === 'acquire';
  const values = flagValues(rest, acquire ? ['--id', '--owner', LEASE_FLAG] : ['--id', '--token']);
  if (!values || values.get('--id') === undefined) return invalid();
  const lease = wholeNumber(values.get(LEASE_FLAG));
  const request: BusClaimRequest = { action: action as BusClaimRequest['action'], id: values.get('--id')!, root,
    ...(acquire ? { owner: values.get('--owner'), leaseMs: lease } : { token: values.get('--token') }) };
  const result = mutateBusWorkClaim(request);
  console.log(JSON.stringify(result));
  return CLAIM_OK.includes(result.status) ? 0 : result.status === 'invalid' ? 2 : 1;
}
