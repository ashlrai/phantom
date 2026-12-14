/**
 * Host wiring for the bus transport router (docs/AGENT-BUS.md, "Transports
 * and routing"): the one route table this host serves — the file bus
 * carrying every role — behind the file dead-letter sink, so
 * `phm fleet bus-transport plan|send` and any in-process caller drive the
 * same `createBusRouter` the library tests exercise. There is still no
 * daemon and no shipped external transport: `egress` is never passed, only
 * the local file bus is registered, and the host hold (`localBusHold`, the
 * kill switch and comms pause every local bus write honours) runs before
 * every delivery — a held send answers `held`, never a leaked outbound.
 *
 * Routing labels are not identities; bodies are untrusted data. Nothing
 * here authenticates, dispatches or grants authority.
 */
import { randomUUID } from 'node:crypto';
import type { BusJsonValue, BusPriority, BusProtocolKind } from './bus-envelope.js';
import type { BusInboxOptions } from './bus-inbox.js';
import {
  BUS_DEAD_LETTER_ADDRESS, createFileBusTransport, createFileDeadLetterSink,
} from './bus-transport-file.js';
import {
  createBusRouter,
  type BusRouter, type BusRouterBackoff, type CandidatePlan, type DeliveryReport,
  type TransportEnvelope,
} from './bus-transport.js';

/** The single route pattern the host registers: the file bus carries every role. */
const HOST_ROUTE_PATTERN = '*';
/** Sole registered transport's route-table priority; lower wins, and nothing else competes. */
const HOST_ROUTE_PRIORITY = 0;
/** Default remaining lifetime for a CLI-driven send — the same 24 h the unified bus's DM default keeps. */
export const BUS_TRANSPORT_SEND_DEFAULT_TTL_MS = 24 * 60 * 60_000;

const ROLE_TOKEN = /^[\x21-\x7e]+(?![\s\S])/;

export interface BusTransportHostOptions extends BusInboxOptions {
  /** Per-call health probe budget; the router's own 2000 ms default applies when absent. */
  healthTimeoutMs?: number;
  /** Attempts before dead-lettering, 1 to 20; the router's own default (5) applies when absent. */
  maxAttempts?: number;
  /** Retry backoff overrides; the router's own defaults apply when absent. */
  backoff?: Partial<BusRouterBackoff>;
  /** Interval sleeper override; the router's own timer applies when absent. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * The production route table: one file-bus transport serving `*` — the
 * local inbox accepts a post to any routing label, so the catch-all is the
 * honest claim — with dead letters recorded back into the same store under
 * `bus.dead-letter` by `createFileDeadLetterSink`. `root`/`now` retarget the
 * store exactly as every bus read's `--root` does; `healthTimeoutMs`,
 * `maxAttempts`, `backoff` and `sleep` pass through to the router for
 * bounded tests. Egress is never configured: an external transport can be
 * registered by a caller building its own `BusRouter`, never by this host.
 */
export function createHostBusRouter(options: BusTransportHostOptions = {}): BusRouter {
  const inbox: BusInboxOptions = { root: options.root, now: options.now };
  const transport = createFileBusTransport({ ...inbox, addresses: [HOST_ROUTE_PATTERN] });
  return createBusRouter({
    routes: [{ transport, roles: [HOST_ROUTE_PATTERN], priority: HOST_ROUTE_PRIORITY }],
    deadLetter: createFileDeadLetterSink(inbox),
    ...(options.healthTimeoutMs === undefined ? {} : { healthTimeoutMs: options.healthTimeoutMs }),
    ...(options.maxAttempts === undefined ? {} : { maxAttempts: options.maxAttempts }),
    ...(options.backoff === undefined ? {} : { backoff: options.backoff }),
    ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
    ...(options.now === undefined ? {} : { now: options.now }),
  });
}

export type BusTransportPlanResult =
  | { status: 'ok'; role: string; plan: CandidatePlan; asOf: string }
  | { status: 'invalid'; reason: string };

/**
 * The dry-run half of the router surface: health-ranked candidates for one
 * role with every matching transport's skip reason, without sending — the
 * same `router.plan` the deliver path ranks by, so the preview can never
 * disagree with the delivery it previews. `role` keeps the bus `to` token
 * grammar (printable ASCII, 1-128 chars); anything else is `invalid` before
 * a probe runs. `asOf` is the host clock the probes ran under.
 */
export async function planBusTransportRoute(role: string, options: BusTransportHostOptions = {}): Promise<BusTransportPlanResult> {
  if (typeof role !== 'string' || role.length === 0 || role.length > 128 || !ROLE_TOKEN.test(role)) {
    return { status: 'invalid', reason: 'Role must be a printable ASCII token of 1 to 128 characters.' };
  }
  const plan = await createHostBusRouter(options).plan(role);
  return { status: 'ok', role, plan, asOf: new Date((options.now ?? Date.now)()).toISOString() };
}

export interface BusTransportSendInput {
  /** Sender routing label — required; the wire `from` token grammar decides validity. */
  from: string;
  /** Role or agent routing label the router matches transports against — required. */
  to: string;
  /** Bus protocol v1 kind — `task`, `result`, `review`, `status` or `question`. */
  kind: BusProtocolKind;
  /** Opaque untrusted JSON payload carried under the transport body. */
  body: BusJsonValue;
  /** P0..P3 band; default `P2`. */
  priority?: BusPriority;
  /** Sender-assigned message identity for transport dedup; default a fresh uuid. */
  id?: string;
  /** Reply grouping token; default the resolved message id. */
  correlationId?: string;
  /** Positive remaining lifetime in milliseconds; default BUS_TRANSPORT_SEND_DEFAULT_TTL_MS. */
  ttlMs?: number;
}

/**
 * Deliver one transport envelope through the host router — the send half of
 * the surface. Defaults resolve first (fresh `id`, `correlationId` = id,
 * `P2`, 24 h TTL), then `router.deliver` revalidates the whole envelope
 * through `checkTransportEnvelope`, so every malformed field answers the
 * router's own `invalid` report rather than a guessed send. `to` naming the
 * reserved `bus.dead-letter` sink address is refused up front — the same
 * reservation `bus-unified`'s sends keep, so only the dead-letter sink
 * itself writes letters there. The returned `DeliveryReport` passes through
 * untouched: `delivered` carries the transport receipt and attempt log,
 * `dead-lettered` says whether the sink recorded it, `held` is the host
 * gate verdict and `invalid` the envelope refusal.
 */
export async function sendBusTransportMessage(input: BusTransportSendInput, options: BusTransportHostOptions = {}): Promise<DeliveryReport> {
  if (input === null || typeof input !== 'object') {
    return { status: 'invalid', reason: 'Envelope cannot travel on the bus.' };
  }
  if (input.to === BUS_DEAD_LETTER_ADDRESS) {
    return { status: 'invalid', reason: 'Address is reserved for the transport dead-letter sink.' };
  }
  const id = input.id ?? randomUUID();
  const envelope: TransportEnvelope = {
    id,
    from: input.from,
    to: input.to,
    kind: input.kind,
    priority: input.priority ?? 'P2',
    body: input.body,
    correlationId: input.correlationId ?? id,
    ttlMs: input.ttlMs ?? BUS_TRANSPORT_SEND_DEFAULT_TTL_MS,
  };
  return createHostBusRouter(options).deliver(envelope);
}
