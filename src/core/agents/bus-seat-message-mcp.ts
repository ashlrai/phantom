/**
 * MCP adapter for `phm bots message` — seat messaging over the native
 * gateway: `sendSeatMessage`, the seat-to-seat bus DM and seat-to-owner
 * thread notice `phm bots message --from <seat> --to <seat|owner> --text
 * <text>` runs. Until this surface existed an MCP-connected agent could
 * read the seat roster (`ashlr_agent_bus_bot_seats`), the handoff plan
 * (`ashlr_agent_bus_seat_handoffs`) and every bus slice, and send bus
 * messages through `ashlr_agent_bus_send`, but had to shell out to `phm`
 * to speak AS a configured seat — breaking seat participation for an
 * agent that only speaks MCP.
 *
 * The adapter is deliberately thin: it validates the wire arguments —
 * the same flags the CLI takes, `from`, `to`, `text` and the v2 note
 * fields `kind`/`thread`/`refs`/`replyTo` — reads the configured roster
 * once through the same `readSeatRoster` read `sendSeatMessage`
 * resolves against (any roster failure is `unavailable`, never an
 * invented send), names which seat end an unknown label failed on, and
 * delegates to `sendSeatMessage` with default options, so the fleet
 * root, runs dir and owner-thread settings all resolve server-side
 * exactly as `phm` resolves them. No caller root, path, cwd or
 * `SeatOptions` key — `home`, `runs`, `fleetRoot`, `nodesStore`,
 * `readQuota`, `ownerOptions`, `ownerNotice`, `busPost`, `releaseNode`,
 * `now` — is accepted; the per-key allowlist refuses them outright, so
 * no send option can be retargeted or smuggled past the CLI's own
 * rules.
 *
 * `from`/`to` accept a seat id or participantId resolved the same way
 * on both ends (a participantId wins over a seat id); `to: 'owner'`
 * posts an owner-thread desktop notice instead of a bus DM and refuses
 * the note fields, which have no bus body to ride — the same rule the
 * CLI applies. Nothing here weakens a gate: `safety: 'append'` on the
 * tool def makes the native pipeline refuse under KILL before the
 * handler runs. Every result keeps its honest status — `posted`/
 * `duplicate` on the bus and `accepted`/`duplicate`/`sent` on the owner
 * thread are clean, and every refused or failed status carries an
 * `error` field so MCP clients see the failure, the same contract
 * `ashlr_agent_bus_send` reports. Thrown domain verdicts map onto the
 * same honest statuses: secret-shaped text is `refused`, an
 * unresolvable seat end is `unknown-sender`/`unknown-recipient`, note
 * fields on an owner notice are `invalid`, and a roster that fails
 * between the validation read and the send is `unavailable`/`retryable`
 * — never a silent success and never an invented send. Seat labels are
 * routing names resolved against the configured roster, never
 * authenticated identities; a seat message grants no claim, release,
 * dispatch or execution authority, and a seat-to-seat send still needs
 * both participantIds registered as bus identities — the same
 * unknown-sender/unknown-recipient verdicts `ashlr_agent_bus_send`'s dm
 * reports.
 *
 * `runAgentBusSeatMessage` is the send half the surfaces share:
 * `ashlr fleet seat-message` runs this same validation-to-receipt path
 * with only `fleetRoot` retargetable through `--root`, so the fleet
 * CLI and this tool can never disagree on a verdict.
 */
import { ConnectorError, assertMetadata } from '../connectors/profile.js';
import { readSeatRoster, sendSeatMessage, type BotSeat, type SeatOptions } from '../bots/seats.js';

/** The `phm bots message` flags as wire arguments — the CLI's exact set. */
const SEAT_MESSAGE_KEYS = ['from', 'to', 'text', 'kind', 'thread', 'refs', 'replyTo'] as const;

const BODY_KINDS = ['note', 'context'] as const;
/** The v2 body's own refs bound (noteFields) — checked here so a bad list is a call error like the CLI's flag grammar, not a send verdict. */
const REFS_MAX = 32;
const REF_MAX = 256;

function invalid(message: string): never {
  throw new Error(message);
}

function reqString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== 'string' || value.length === 0) invalid(`${key} is required.`);
  return value;
}

function optString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') invalid(`${key} must be a string.`);
  return value;
}

function optEnum<T extends string>(args: Record<string, unknown>, key: string, allowed: readonly T[]): T | undefined {
  const value = optString(args, key);
  if (value === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(value)) invalid(`${key} must be one of: ${allowed.join(', ')}.`);
  return value as T;
}

/** The body's `refs` list: the CLI's repeated `--ref` flag as one array — up to 32 strings of at most 256 chars, the bound `noteFields` enforces. */
function optRefs(args: Record<string, unknown>): string[] | undefined {
  const value = args['refs'];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some(entry => typeof entry !== 'string')) {
    invalid('refs must be an array of strings.');
  }
  if (value.length > REFS_MAX || value.some(entry => entry.length < 1 || entry.length > REF_MAX)) {
    invalid(`refs takes at most ${REFS_MAX} strings of 1-${REF_MAX} chars.`);
  }
  return value as string[];
}

/** Send outcomes that are honest successes rather than call failures — the same set `seatMessageDelivered` applies to exit 0. */
const SEAT_MESSAGE_OK = new Set(['posted', 'duplicate', 'accepted', 'sent']);

/**
 * Wrap the send receipt: `{schema, target, ...result}` keeps every honest
 * status field (id, cursor, to, wake on the bus; seq, idempotencyKey,
 * deliveries on the owner thread), and a status outside the
 * posted/duplicate/accepted/sent set carries an `error` so MCP clients
 * flag the refused or failed send.
 */
function seatMessageResult(target: string, result: unknown): Record<string, unknown> {
  const fields = result !== null && typeof result === 'object' && !Array.isArray(result)
    ? result as Record<string, unknown>
    : {};
  const receipt = {
    schema: 'agent-bus.seat-message.v1',
    target: target === 'owner' ? 'owner' : 'seat',
    ...fields,
  };
  const status = fields['status'];
  return typeof status === 'string' && SEAT_MESSAGE_OK.has(status)
    ? receipt
    : { ...receipt, error: typeof status === 'string' ? status : 'send-failed' };
}

/** One honest failure verdict in the same receipt shape — `error` marks it for MCP clients. */
function seatMessageFailure(target: string, status: string, reason: string): Record<string, unknown> {
  return {
    schema: 'agent-bus.seat-message.v1',
    target: target === 'owner' ? 'owner' : 'seat',
    status, reason, error: status,
  };
}

/** The seat-end existence check `sendSeatMessage`'s resolution applies — a participantId or seat id match on either side. */
const seatKnown = (seats: BotSeat[], label: string): boolean =>
  seats.some(seat => seat.participantId === label) || seats.some(seat => seat.id === label);

/**
 * Map a `sendSeatMessage` throw onto the honest send verdicts. Past the
 * adapter's own roster read and text check, the core can only throw the
 * fixed value-free phrases its send path owns — 'Unknown seat.' when the
 * roster moved between the two reads, 'Note fields need a seat
 * recipient.', and a `ConnectorError` or roster-guard phrase when the
 * seats.json it re-read turned unreadable mid-send. Anything
 * unrecognized rethrows to the native pipeline as a call error.
 */
async function seatMessageFailureFor(input: { from: string; to: string }, err: unknown, options?: SeatOptions): Promise<Record<string, unknown>> {
  if (err instanceof ConnectorError) {
    // The message text already passed the adapter's own check, so a
    // secret-shaped metadata refusal here came from the roster re-read —
    // an unreadable store, not a refused send.
    return seatMessageFailure(input.to, 'unavailable', 'Seat roster is unreadable.');
  }
  if (!(err instanceof Error)) throw err;
  if (err.message === 'Unknown seat.') {
    // With to 'owner' only the sender can miss — the core resolves the
    // target to undefined on that leg. Re-read the same roster the send
    // resolved to name which end a mid-send roster change stranded;
    // both ends still resolving means the store moved under the send.
    if (input.to === 'owner') return seatMessageFailure(input.to, 'unknown-sender', 'Unknown seat.');
    let seats: BotSeat[];
    try {
      seats = await readSeatRoster(options);
    } catch {
      return seatMessageFailure(input.to, 'unavailable', 'Seat roster is unreadable.');
    }
    if (!seatKnown(seats, input.from)) return seatMessageFailure(input.to, 'unknown-sender', 'Unknown seat.');
    if (!seatKnown(seats, input.to)) return seatMessageFailure(input.to, 'unknown-recipient', 'Unknown seat.');
    return seatMessageFailure(input.to, 'retryable', 'Unknown seat.');
  }
  if (err.message === 'Note fields need a seat recipient.') {
    return seatMessageFailure(input.to, 'invalid', err.message);
  }
  if (['Unsafe bot directory.', 'Unsafe seat file.', 'Invalid seat configuration.', 'Duplicate seat identity.'].includes(err.message)) {
    return seatMessageFailure(input.to, 'unavailable', err.message);
  }
  throw err;
}

/**
 * The seat-message send `sendSeatMessage` backs on every surface —
 * `phm bots message`, `ashlr_agent_bus_seat_message` and
 * `ashlr fleet seat-message`: `from`/`to` resolve a seat
 * id or participantId on either end (a participantId wins over a seat
 * id), `to: 'owner'` posts an owner-thread notice, and `kind`/`thread`/
 * `refs`/`replyTo` carry the v2 note fields the seat-to-seat leg rides.
 * `options` is the caller's `SeatOptions` — the MCP adapter passes none
 * so every root stays server-owned, the fleet CLI passes only
 * `fleetRoot` so `--root` retargets the bus store while the seat store
 * and owner thread keep their own roots.
 */
export interface AgentBusSeatMessageSend {
  from: string;
  to: string;
  text: string;
  kind?: 'note' | 'context';
  thread?: string;
  refs?: string[];
  replyTo?: string;
}

/**
 * Run one validated seat message and return the
 * `agent-bus.seat-message.v1` receipt — clean on `posted`/`duplicate`/
 * `accepted`/`sent`, `error`-marked on every refused or failed status.
 * The same secret-shape check `sendSeatMessage` runs first is applied
 * here so a ConnectorError past this point can only come from a roster
 * read — secret-shaped message text is a refused send, a secret-shaped
 * roster is an unreadable store. The configured roster is read once up
 * front through the same seats.json parse `sendSeatMessage` resolves
 * against: any failure — unsafe paths, invalid or duplicate
 * configuration, secret-shaped or unparseable content — is
 * `unavailable`, the same honesty the seat read tools keep, and a
 * missing store is a verified-empty roster whose ends all report
 * unknown. The send below re-reads its own consistent snapshot; this
 * read only names which end an unknown label failed on.
 */
export async function runAgentBusSeatMessage(send: AgentBusSeatMessageSend, options?: SeatOptions): Promise<Record<string, unknown>> {
  const { from, to, text } = send;
  try {
    assertMetadata(text);
  } catch (err) {
    if (err instanceof ConnectorError) return seatMessageFailure(to, 'refused', err.message);
    throw err;
  }
  let seats: BotSeat[];
  try {
    seats = await readSeatRoster(options);
  } catch {
    return seatMessageFailure(to, 'unavailable', 'Seat roster is unreadable.');
  }
  if (!seatKnown(seats, from)) return seatMessageFailure(to, 'unknown-sender', 'Unknown seat.');
  if (to !== 'owner' && !seatKnown(seats, to)) {
    return seatMessageFailure(to, 'unknown-recipient', 'Unknown seat.');
  }
  try {
    return seatMessageResult(to, await sendSeatMessage(send, options));
  } catch (err) {
    return seatMessageFailureFor({ from, to }, err, options);
  }
}

/**
 * Execute one `ashlr_agent_bus_seat_message` call. Throws on malformed
 * arguments (the native pipeline reports them as call errors); send-level
 * refusals come back as the honest result status with an `error`.
 */
export async function handleAgentBusSeatMessageTool(args: Record<string, unknown>): Promise<unknown> {
  const extra = Object.keys(args).filter(key => !(SEAT_MESSAGE_KEYS as readonly string[]).includes(key));
  if (extra.length > 0) invalid(`Unexpected argument(s): ${extra.sort().join(', ')}.`);
  const from = reqString(args, 'from');
  const to = reqString(args, 'to');
  const text = reqString(args, 'text');
  const kind = optEnum(args, 'kind', BODY_KINDS);
  const thread = optString(args, 'thread');
  const refs = optRefs(args);
  const replyTo = optString(args, 'replyTo');
  return runAgentBusSeatMessage({
    from, to, text,
    ...(kind === undefined ? {} : { kind }),
    ...(thread === undefined ? {} : { thread }),
    ...(refs === undefined ? {} : { refs }),
    ...(replyTo === undefined ? {} : { replyTo }),
  });
}
