/**
 * `ashlr fleet seat-message` — the fleet-CLI spelling of seat messaging:
 * `phm bots message --from <seat> --to <seat|owner> --text <text>` and the
 * `ashlr_agent_bus_seat_message` MCP tool (`sendSeatMessage`, the
 * seat-to-seat bus DM and seat-to-owner thread notice). Until this verb
 * existed an agent confined to `ashlr fleet` could read every seat
 * projection — the roster (`fleet bot-seats`), the handoff plan
 * (`fleet seat-handoffs`) and the bot definitions (`fleet bots`) — and
 * send conversational bus messages (`fleet bus-send`), but had to shell
 * out to `phm` or reach for an MCP server to speak AS a configured
 * seat, breaking seat participation on the surface fleet agents
 * actually run.
 *
 * The verb is deliberately thin: it keeps the same flag grammar the
 * `phm bots message` spelling and the MCP wire arguments keep —
 * `--from`/`--to`/`--text` required, the v2 note fields
 * `--kind note|context`, `--thread`, the repeated `--ref` and
 * `--reply-to` riding the seat-to-seat leg only — and delegates to the
 * same `runAgentBusSeatMessage` runner the MCP tool dispatches to, so
 * the roster pre-check, the seat/participantId resolution (a
 * participantId wins over a seat id on either end), the owner-notice
 * leg, the secret-shape scrub and every honest verdict can never
 * disagree across surfaces. The only option either spelling shares is
 * `--root <abs>`: it retargets the fleet root the seat-to-seat send and
 * the owner notice's bus mirror read — the same split `phm bots
 * message`'s fleet root and `fleet seat-handoffs --root` keep — while
 * the seat store (`~/.phantom/bots`), runs dir and owner-thread settings
 * stay server-owned, exactly the boundary the MCP tool keeps with no
 * options at all.
 *
 * Output is always the `agent-bus.seat-message.v1` receipt as one JSON
 * line — the same object `ashlr_agent_bus_seat_message` returns —
 * `posted`/`duplicate` on the bus and `accepted`/`duplicate`/`sent` on
 * the owner thread carrying `id`/`cursor`/`to`/`wake` or
 * `seq`/`idempotencyKey`/`deliveries`, and every refused or failed
 * status carrying its honest `reason` and `error`: `refused` for
 * secret-shaped text or the send gate, `unknown-sender`/
 * `unknown-recipient` for unresolvable seat ends, `invalid` for note
 * fields on an owner notice, `unavailable`/`retryable` for store
 * faults — never an invented send. `--json` is accepted for spelling
 * compatibility; the receipt is JSON either way. Exit 0 posted,
 * duplicate, accepted or sent, 2 invalid input or usage (the fleet
 * write-verb convention `fleet bus-send` keeps), 1 any other refused or
 * failed status.
 *
 * Every send is untrusted routing data: seat labels are routing names
 * resolved against the configured roster, never authenticated
 * identities; a seat message grants no claim, release, dispatch or
 * execution authority, and a seat-to-seat send still needs both
 * participantIds registered as bus identities — the same
 * unknown-sender/unknown-recipient verdicts `fleet bus-send dm`
 * reports. Local coordination only: a posted message never dispatches
 * work, merges, pushes or spends.
 */
import { isAbsolute } from 'node:path';
import { runAgentBusSeatMessage } from '../core/agents/bus-seat-message-mcp.js';
import type { SeatOptions } from '../core/bots/seats.js';
import { sanitizePublicJson } from '../core/util/public-json.js';

const usage = `Usage: ashlr fleet seat-message --from <seat> --to <seat|owner> --text <text> [--kind note|context] [--thread <t>] [--ref <r>]... [--reply-to <id>] [--root <abs>] [--json]
Speak as a configured PhantomBot seat — the fleet spelling of
\`phm bots message\` and ashlr_agent_bus_seat_message. --from and --to each
take a seat id or participantId (a participantId wins over a seat id);
--to owner posts an owner-thread notice instead of a bus DM and refuses
the note fields, which have no bus body to ride. The seat-to-seat leg
carries the same v2 note fields \`fleet bus-send dm\` exposes, so a seat
message joins a job thread, cites refs and answers a specific envelope.
Every send prints the agent-bus.seat-message.v1 receipt as one JSON line —
posted/duplicate on the bus, accepted/duplicate/sent on the owner thread —
and every refused or failed status carries its honest reason. --root
retargets the fleet root the send resolves; the seat store, runs dir and
owner-thread settings stay server-owned. Exit 0 posted, duplicate,
accepted or sent, 2 invalid input or usage, 1 any other refused or
failed status.`;

/** The value flags the verb takes — the identical set `phm bots message` and the MCP wire arguments keep; `--ref` repeats. */
const VALUE_FLAGS = new Set(['--from', '--to', '--text', '--kind', '--thread', '--ref', '--reply-to', '--root']);
/** The v2 body's own refs bound (noteFields/the MCP optRefs rule) — checked here so a bad list is a usage error, not a send verdict. */
const REFS_MAX = 32;
const REF_MAX = 256;

class UsageError extends Error {}

interface ParsedMessage {
  values: Map<string, string[]>;
  bools: Set<string>;
}

/** The same argv grammar `fleet bus-send` parses: `--flag value`, `--flag=value`, repeated `--ref`, bare `--json`. */
function parseMessageArgs(argv: string[]): ParsedMessage {
  const parsed: ParsedMessage = { values: new Map(), bools: new Set() };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === '--json') {
      if (parsed.bools.has('--json')) throw new UsageError('Duplicate --json.');
      parsed.bools.add('--json');
      continue;
    }
    const equal = token.startsWith('--') ? token.indexOf('=') : -1;
    const flag = equal > 0 ? token.slice(0, equal) : token;
    if (flag.startsWith('--')) {
      if (!VALUE_FLAGS.has(flag)) throw new UsageError(`Unknown option ${flag}.`);
      const value = equal > 0 ? token.slice(equal + 1) : argv[++i];
      if (value === undefined || (equal < 0 && value.startsWith('--'))) {
        throw new UsageError(`${flag} requires a value.`);
      }
      const list = parsed.values.get(flag) ?? [];
      if (list.length > 0 && flag !== '--ref') throw new UsageError(`Duplicate ${flag}.`);
      parsed.values.set(flag, [...list, value]);
      continue;
    }
    if (token.startsWith('-')) throw new UsageError(`Unknown option ${token.slice(0, 32)}.`);
    throw new UsageError('Unexpected operand.');
  }
  return parsed;
}

function requiredFlag(parsed: ParsedMessage, flag: string): string {
  const value = parsed.values.get(flag)?.[0];
  if (value === undefined || value.length === 0) throw new UsageError(`${flag} is required.`);
  return value;
}

/** `phm bots message`'s `--kind` enum — a usage error here, the same verdict the MCP adapter's optEnum reports as a call error. */
function kindFlag(parsed: ParsedMessage): 'note' | 'context' | undefined {
  const value = parsed.values.get('--kind')?.[0];
  if (value !== undefined && value !== 'note' && value !== 'context') {
    throw new UsageError('--kind must be note or context.');
  }
  return value as 'note' | 'context' | undefined;
}

/** The repeated `--ref` list under the same bound the MCP optRefs keeps: at most 32 strings of 1-256 chars each. */
function refsFlag(parsed: ParsedMessage): string[] | undefined {
  const refs = parsed.values.get('--ref');
  if (refs === undefined) return undefined;
  if (refs.length > REFS_MAX || refs.some(ref => ref.length < 1 || ref.length > REF_MAX)) {
    throw new UsageError(`--ref takes at most ${REFS_MAX} values of 1-${REF_MAX} chars each.`);
  }
  return refs;
}

/**
 * Convention loader entry; root/env/output injection stays programmatic —
 * the CLI resolves `--root` and stdout exactly as `phm bots message` and
 * `fleet bus-send` do.
 */
export async function cmdFleetSeatMessage(args: string[]): Promise<number> {
  // --help/-h anywhere prints usage on stdout and exits 0 — the same
  // pre-scan every fleet verb runs, before any send can dispatch.
  if (args.includes('--help') || args.includes('-h')) { console.log(usage); return 0; }
  const invalid = (): number => { console.error(usage); return 2; };
  let parsed: ParsedMessage;
  try {
    parsed = parseMessageArgs(args);
  } catch (error) {
    if (error instanceof UsageError) return invalid();
    throw error;
  }
  const root = parsed.values.get('--root')?.[0];
  if (root !== undefined && (!isAbsolute(root) || root.includes('\0'))) return invalid();
  const options: SeatOptions | undefined = root === undefined ? undefined : { fleetRoot: root };
  let result: Record<string, unknown>;
  try {
    const kind = kindFlag(parsed);
    const thread = parsed.values.get('--thread')?.[0];
    const refs = refsFlag(parsed);
    const replyTo = parsed.values.get('--reply-to')?.[0];
    result = await runAgentBusSeatMessage({
      from: requiredFlag(parsed, '--from'),
      to: requiredFlag(parsed, '--to'),
      text: requiredFlag(parsed, '--text'),
      ...(kind === undefined ? {} : { kind }),
      ...(thread === undefined ? {} : { thread }),
      ...(refs === undefined ? {} : { refs }),
      ...(replyTo === undefined ? {} : { replyTo }),
    }, options);
  } catch (error) {
    if (error instanceof UsageError) return invalid();
    throw error;
  }
  try { console.log(JSON.stringify(sanitizePublicJson(result))); } catch { return 1; }
  const status = result['status'];
  if (status === 'posted' || status === 'duplicate' || status === 'accepted' || status === 'sent') return 0;
  if (status === 'invalid') return 2;
  return 1;
}
