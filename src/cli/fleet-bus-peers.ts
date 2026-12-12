import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameCommsBusPeers } from '../core/agents/bus-cli-adapters.js';
import { validateBusEnvelope } from '../core/fleet/bus-envelope.js';
import { withCodexBusPeersSession } from '../core/fleet/adapters/bus-peer-relay.js';
import { withCodexPeersSession, type LocusPeersEndpoint } from '../core/fleet/adapters/codex-peers.js';

export interface FleetBusPeersDeps {
  /** Locus CLI presence probe; defaults to locusAvailableAsync. */
  available?: () => boolean | Promise<boolean>;
  /** Defaults to the Locus CLI transport. */
  endpoint?: LocusPeersEndpoint;
  /** Isolated bus storage root, primarily for tests. */
  busRoot?: string;
}

const usage = `Usage: ashlr fleet bus-peers [--session-id <id>] [--to <recipient>] [--frame <cli>]
Reports the Codex transport; --to delivers one untrusted session snapshot to the bus.
--frame <cli> (${BUS_CLIS.join(', ')}) adds a framed field to the session read's JSON:
the same bounded BEGIN/END UNTRUSTED LOCUS PEERS SESSION block phm comms bus peers
--frame produces for the identical snapshot — refused without --session-id and with
--to, the two modes that return no messages.`;

/** Session ids are bounded before any I/O — the same limit the peers adapter enforces. */
const PEERS_SESSION_ID = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;

/**
 * `ashlr fleet bus-peers [--session-id <id>] [--to <recipient>] [--frame <cli>]` — Codex peers visibility
 * through the Locus peers contract. The choice is off when the locus CLI is
 * missing; every failure fails closed as 'unavailable' and child output is
 * never echoed. With a session id the adapter registers, relays one untrusted
 * inbox snapshot and always unregisters. An explicit recipient delivers the
 * snapshot to the bus as untrusted data. --frame marks that snapshot's rows
 * under the same untrusted LOCUS PEERS SESSION block the comms peers read
 * renders. Never throws.
 */
export async function cmdFleetBusPeers(args: string[], deps: FleetBusPeersDeps = {}): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) {
    console.log(usage);
    return 0;
  }
  const emit = async (result: Record<string, unknown>, code: number): Promise<number> => {
    try { console.log(JSON.stringify(result)); } catch { return 1; }
    return code;
  };
  let sessionId: string | undefined, to: string | undefined, frame: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!, match = /^(--session-id|--to|--frame)(?:=(.*))?$/s.exec(token);
    if (!match) return emit({ status: 'invalid' }, 2);
    const value = match[2] ?? args[++i];
    const seen = match[1] === '--session-id' ? sessionId : match[1] === '--to' ? to : frame;
    if (!value || seen !== undefined) return emit({ status: 'invalid' }, 2);
    if (match[1] === '--session-id') sessionId = value;
    else if (match[1] === '--to') to = value;
    else {
      // The same --frame rule every bus read applies: one of the five
      // session CLIs, never a flag-looking, missing or repeated value.
      if (!(BUS_CLIS as readonly string[]).includes(value)) return emit({ status: 'invalid' }, 2);
      frame = value;
    }
  }
  if (sessionId !== undefined && !PEERS_SESSION_ID.test(sessionId)) return emit({ status: 'invalid' }, 2);
  if (to !== undefined && (sessionId === undefined || !validateBusEnvelope({
    id: 'validation', from: 'locus-peers', to, priority: 'P2', ttl: 1, body: null,
  }).ok)) return emit({ status: 'invalid' }, 2);
  // --frame renders the session snapshot's untrusted messages; the
  // availability probe and the --to delivery receipt carry none, so the
  // flag is refused in both — the same rule comms bus peers applies.
  if (frame !== undefined && (sessionId === undefined || to !== undefined)) return emit({ status: 'invalid' }, 2);
  const identity = { client: 'codex', transport: 'locus-peers' } as const;
  let available = false;
  try {
    const probe = deps.available ?? (await import('../core/integrations/locus.js')).locusAvailableAsync;
    available = await probe();
  } catch { /* A probe failure is indistinguishable from a missing CLI: stay off. */ }
  if (!available) return emit({ status: 'unavailable', peers: { ...identity, locus: 'missing' } }, 1);
  if (sessionId === undefined) {
    return emit({ status: 'ok', peers: { ...identity, locus: 'present', contract: 'unverified' }, read: 'fleet bus-peers --session-id <id>' }, 0);
  }
  try {
    if (to !== undefined) {
      await withCodexBusPeersSession({
        sessionId, to, endpoint: deps.endpoint, busOptions: { root: deps.busRoot },
        run: async () => undefined,
      });
      return emit({ status: 'ok', delivery: 'confirmed' }, 0);
    }
    let messages: unknown[] = [];
    await withCodexPeersSession({
      sessionId,
      endpoint: deps.endpoint,
      relay: async (inbox) => { messages = JSON.parse(inbox.data) as unknown[]; },
      run: async () => undefined,
    });
    // The framed block marks the snapshot's untrusted rows exactly like
    // the comms peers read of the identical snapshot; an unavailable read
    // answers its own status and frames nothing.
    const result: Record<string, unknown> = { status: 'ok',
      peers: { ...identity, source: 'locus-peers', trust: 'untrusted', sessionId, messages } };
    if (frame !== undefined) result.framed = frameCommsBusPeers(frame as BusCli, messages);
    return emit(result, 0);
  } catch {
    return emit({ status: 'unavailable', peers: { ...identity } }, 1);
  }
}

