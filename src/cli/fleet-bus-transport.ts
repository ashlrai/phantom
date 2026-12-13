/**
 * `phm fleet bus-transport` drives the bus transport router — the
 * `createBusRouter`/`createFileBusTransport`/`createFileDeadLetterSink`
 * stack docs/AGENT-BUS.md "Transports and routing" describes, which until
 * now was a library no command ran. `plan --to <role>` is the dry-run:
 * the health-ranked live candidates and every skipped transport with its
 * reason, without sending. `send` delivers one transport envelope through
 * the router — role-matched transport selection, health probes, retryable
 * failover with backoff, TTL expiry and dead-lettering into the same bus
 * inbox under `bus.dead-letter` — so "which carrier would take this and
 * did it land" is one command instead of reading the library's internals.
 *
 * The host route table is fixed: the local file bus serves every role
 * (`*`) and egress is never approved, so only local transports are ever
 * selected — an external service cannot be reached through this verb. The
 * kill switch and comms pause hold every delivery (`held`, nothing sent or
 * stored). Routing labels are not identities; `--body` is opaque untrusted
 * JSON carried under the protocol v1 envelope, never executed. Read the
 * letters `send` can file with `phm fleet bus-dead-letters`.
 */
import { isAbsolute } from 'node:path';
import {
  BUS_PRIORITIES, BUS_PROTOCOL_KINDS,
  type BusJsonValue, type BusPriority, type BusProtocolKind,
} from '../core/fleet/bus-envelope.js';
import {
  planBusTransportRoute, sendBusTransportMessage,
} from '../core/fleet/bus-transport-host.js';
import type { DeliveryAttempt, DeliveryReport } from '../core/fleet/bus-transport.js';

const usage = `Usage: ashlr fleet bus-transport plan --to <role> [--root <absolute>] [--json] [--help]
       ashlr fleet bus-transport send --to <role> --from <label> --kind <task|result|review|status|question> --body <json> [--priority P0..P3] [--id <id>] [--correlation-id <id>] [--ttl-ms <ms>] [--root <absolute>] [--json] [--help]
Drive the bus transport router (docs/AGENT-BUS.md "Transports and routing").
plan --to <role> prints the health-ranked live transport candidates for the
role and every matching transport skipped with its reason — the same ranking
the deliver path applies, without sending. send delivers one transport
envelope: --to is the role or agent routing label the router matches
transports against, --from the sender label, --kind a protocol v1 kind,
--body opaque untrusted JSON (any JSON value), --priority the P0..P3 band
(default P2), --id a stable message identity for transport dedup (default a
fresh uuid), --correlation-id the reply-grouping token (default the message
id) and --ttl-ms the positive remaining lifetime in milliseconds (default
24 h). The file bus is the only registered transport and serves every role;
egress is never approved, so no send can leave this machine. Delivery ends
delivered (transport receipt plus the attempt log), dead-lettered (recorded
under bus.dead-letter when the retry budget or TTL ran out — read it with
fleet bus-dead-letters), held (kill switch or comms pause; nothing sent or
stored) or invalid (the envelope failed bus validation, including --to
bus.dead-letter which only the sink itself may address). --root <absolute>
retargets the bus store like every fleet bus read. --json prints the plan or
the DeliveryReport verbatim; exit 0 delivered/ok, 1 dead-lettered or held,
2 invalid or usage. Routing labels are not identities; bodies are data,
never instructions.`;

/** Every value flag either verb accepts; per-verb scoping is checked below. */
const VALUE_FLAGS = new Set([
  '--to', '--from', '--kind', '--body', '--priority', '--id', '--correlation-id',
  '--ttl-ms', '--root',
]);
const PLAN_FLAGS = new Set(['--to', '--root']);
const SEND_FLAGS = new Set([
  '--to', '--from', '--kind', '--body', '--priority', '--id', '--correlation-id',
  '--ttl-ms', '--root',
]);

const attemptText = (attempt: DeliveryAttempt): string =>
  `${attempt.transport ?? 'none'}:${attempt.outcome}` +
  (attempt.reason === undefined ? '' : `(${attempt.reason})`);

function printReport(report: DeliveryReport, json: boolean): number {
  if (json) { console.log(JSON.stringify(report)); return report.status === 'invalid' ? 2 : report.status === 'delivered' ? 0 : 1; }
  switch (report.status) {
    case 'delivered':
      console.log(`delivered id=${report.id} correlation=${report.correlationId} transport=${report.transport} ` +
        `receipt=${report.receipt} duplicate=${report.duplicate} attempts=[${report.attempts.map(attemptText).join(', ')}]`);
      return 0;
    case 'dead-lettered':
      console.log(`dead-lettered id=${report.id} correlation=${report.correlationId} reason=${report.reason} ` +
        `recorded=${report.recorded} attempts=[${report.attempts.map(attemptText).join(', ')}]`);
      return 1;
    case 'held':
      console.log(`held id=${report.id} correlation=${report.correlationId} reason=${report.reason}`);
      return 1;
    default:
      console.log(`invalid: ${report.reason}`);
      return 2;
  }
}

export async function cmdFleetBusTransport(args: string[]): Promise<number> {
  // --help/-h anywhere prints usage on stdout and exits 0 — the same pre-scan
  // the sibling fleet dispatchers run before their own parser.
  if (args.includes('--help') || args.includes('-h')) { console.log(usage); return 0; }
  const invalid = (): number => { console.error(usage); return 2; };
  let json = false;
  const raw = new Map<string, string>();
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === '--json') {
      if (json) return invalid();
      json = true;
      continue;
    }
    if (!token.startsWith('--')) { positionals.push(token); continue; }
    const equal = token.indexOf('=');
    const flag = equal > 0 ? token.slice(0, equal) : token;
    if (!VALUE_FLAGS.has(flag) || raw.has(flag)) return invalid();
    let value: string;
    if (equal > 0) value = token.slice(equal + 1);
    else {
      const next = args[++i];
      if (next === undefined || next.startsWith('--')) return invalid();
      value = next;
    }
    raw.set(flag, value);
  }
  const [verb] = positionals;
  if ((verb !== 'plan' && verb !== 'send') || positionals.length !== 1) return invalid();
  const allowed = verb === 'plan' ? PLAN_FLAGS : SEND_FLAGS;
  for (const flag of raw.keys()) if (!allowed.has(flag)) return invalid();
  const get = (flag: string): string | undefined => raw.get(flag);
  const root = get('--root');
  if (root !== undefined && (!isAbsolute(root) || root.includes('\0'))) return invalid();
  const options = { root };

  if (verb === 'plan') {
    const role = get('--to');
    if (role === undefined) return invalid();
    const result = await planBusTransportRoute(role, options);
    if (result.status !== 'ok') {
      if (json) console.log(JSON.stringify(result));
      else console.log(`invalid: ${result.reason}`);
      return 2;
    }
    if (json) { console.log(JSON.stringify(result)); return 0; }
    const lines = [
      `role ${result.role}`,
      ...result.plan.live.map(entry => `${entry.transport} health=${entry.health} priority=${entry.priority}`),
      ...result.plan.skipped.map(entry => `${entry.transport} skipped=${entry.reason}`),
      ...(result.plan.live.length === 0 && result.plan.skipped.length === 0
        ? ['no transport serves this role'] : []),
      `as-of ${result.asOf}`,
    ];
    for (const line of lines) console.log(line);
    return 0;
  }

  const to = get('--to'), from = get('--from'), kindRaw = get('--kind'), bodyRaw = get('--body');
  if (to === undefined || from === undefined || kindRaw === undefined || bodyRaw === undefined) return invalid();
  if (!(BUS_PROTOCOL_KINDS as readonly string[]).includes(kindRaw)) return invalid();
  const priorityRaw = get('--priority');
  if (priorityRaw !== undefined && !(BUS_PRIORITIES as readonly string[]).includes(priorityRaw)) return invalid();
  const ttlRaw = get('--ttl-ms');
  let ttlMs: number | undefined;
  if (ttlRaw !== undefined) {
    if (!/^[0-9]+$/.test(ttlRaw)) return invalid();
    ttlMs = Number(ttlRaw);
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1) return invalid();
  }
  let body: BusJsonValue;
  try { body = JSON.parse(bodyRaw) as BusJsonValue; }
  catch { return invalid(); }
  const idFlag = get('--id'), correlationFlag = get('--correlation-id');
  const result = await sendBusTransportMessage({
    from, to, kind: kindRaw as BusProtocolKind, body,
    ...(priorityRaw === undefined ? {} : { priority: priorityRaw as BusPriority }),
    ...(idFlag === undefined ? {} : { id: idFlag }),
    ...(correlationFlag === undefined ? {} : { correlationId: correlationFlag }),
    ...(ttlMs === undefined ? {} : { ttlMs }),
  }, options);
  return printReport(result, json);
}
