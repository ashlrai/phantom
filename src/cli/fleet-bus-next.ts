import { claimNextBusWork } from '../core/fleet/bus-next-claim.js';
import { BUS_PRIORITIES } from '../core/fleet/bus-envelope.js';
import { parseSince } from '../core/fleet/agent-messages.js';
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameCommsBusRead } from '../core/agents/bus-cli-adapters.js';

const usage = `Usage: ashlr fleet bus-next --to <agent-or-topic> --owner <label> --lease-ms <1..3600000> [--id <envelope-id>] [--in-reply-to <id>] [--body-kind <kind>] [--contains <text>] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--priority <P0|P1|P2|P3>] [--channel <name>] [--topic <topic>] [--from <agent>] [--exclude-from <agent>] [--with <agent>] [--frame <cli>] [--root <absolute>] --json
Messages with an object body containing {"kind":"work"} or protocol kind 'task' addressed to --to are eligible; when --to names a registered agent identity, work addressed under any of its labels (handle, agent: address, stable id, aliases) or to a group:<channel>:<topic> address of a channel it belongs to — minus its own channel posts — qualifies. --id keeps only the receipt whose own wire id is strictly equal, so a hinted or listed envelope claims in one step under the same addressed-to, claimable-work and filter rules; --in-reply-to keeps only receipts whose own body cites that envelope id through its inReplyTo field and --body-kind only receipts whose body carries that exact kind discriminator ('work' the legacy convention, 'task' the protocol-v1 task) — the two own-field matches every bus read applies; --contains keeps only receipts whose scrubbed one-line summary carries the text, --since only receipts received at or after the cutoff (15m, 2h, 1d, epoch ms or an ISO time), --before only receipts received strictly before its own cutoff so the two compose one [since, before) window, --priority only one P0..P3 band, --channel only receipts addressed to group:<name>:* of one bus channel, --topic only receipts addressed to a well-formed group:<room>:<topic> address carrying that exact topic — composing with --channel into one room and one topic — --from only receipts one sender wrote, --exclude-from drops receipts sent under every registered spelling of one identity and --with keeps only the two-way exchange the --to address and one peer name — one endpoint an agent-identity label, the other the peer's, so a channel-addressed assignment's group: to is a room, never the peer — the same rules every bus read applies, so the claimable set is exactly what the matching read would list. An empty result reports {candidates, held}: live claimable receipts the filtered scan found and how many answered conflict, distinguishing a dry well from held work.
--frame <cli> (${BUS_CLIS.join(', ')}) marks the one peer-authored body an acquired claim hands back: the claimed receipt renders as the same bounded block comms bus read --frame produces — BEGIN/END UNTRUSTED AGENT BUS MESSAGES markers, the same scrub and 32 KiB clip bound — carried as the framed field beside the JSON result, so the message a next turn acts on is marked untrusted data exactly like every bus read; only acquired carries a receipt, so empty and refused outcomes frame nothing. Local coordination only; labels are not identity or authority, and message bodies are never executed.`;

/** Claims one opted-in receipt; never interprets or executes its body. */
export async function cmdFleetBusNext(args: string[]): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) {
    console.log(usage);
    return 0;
  }
  const values = new Map<string, string>();
  let json = false, invalid = false;
  for (let i = 0; i < args.length; i++) {
    const key = args[i]!;
    if (key === '--json' && !json) { json = true; continue; }
    if (!['--to', '--owner', '--lease-ms', '--root', '--id', '--in-reply-to', '--body-kind', '--contains', '--since', '--before', '--priority', '--channel', '--topic', '--from', '--exclude-from', '--with', '--frame'].includes(key) || values.has(key)) { invalid = true; break; }
    const value = args[++i];
    if (!value || value.startsWith('--')) { invalid = true; break; }
    values.set(key, value);
  }
  const lease = values.get('--lease-ms');
  const sinceRaw = values.get('--since');
  const since = sinceRaw === undefined ? undefined : parseSince(sinceRaw);
  const beforeRaw = values.get('--before');
  const before = beforeRaw === undefined ? undefined : parseSince(beforeRaw);
  const priority = values.get('--priority');
  const frame = values.get('--frame');
  const result = invalid || !json || (sinceRaw !== undefined && since === null) ||
    (beforeRaw !== undefined && before === null) ||
    (priority !== undefined && !(BUS_PRIORITIES as readonly string[]).includes(priority)) ||
    (frame !== undefined && !(BUS_CLIS as readonly string[]).includes(frame)) ? { status: 'invalid' } : claimNextBusWork({
    to: values.get('--to')!, owner: values.get('--owner')!, root: values.get('--root'),
    leaseMs: lease !== undefined && /^\d+(?![\s\S])/.test(lease) ? Number(lease) : NaN,
    contains: values.get('--contains'), since: since ?? undefined, before: before ?? undefined, id: values.get('--id'),
    inReplyTo: values.get('--in-reply-to'), bodyKind: values.get('--body-kind'),
    priority: priority as (typeof BUS_PRIORITIES)[number] | undefined,
    channel: values.get('--channel'), topic: values.get('--topic'), from: values.get('--from'), excludeFrom: values.get('--exclude-from'),
    with: values.get('--with'),
  });
  const framed = frame !== undefined && 'receipt' in result
    ? frameCommsBusRead(frame as BusCli, [result.receipt]) : undefined;
  try { console.log(JSON.stringify(framed === undefined ? result : { ...result, framed })); } catch { return 1; }
  return result.status === 'acquired' || result.status === 'empty' ? 0 : result.status === 'invalid' ? 2 : 1;
}
