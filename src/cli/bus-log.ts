/** Thin argv adapter for `phm bus post|tail|ack <id> --by`, the append-only agent log. Exit 0 ok, 1 error, 2 usage. */
import * as fs from 'node:fs';
import { parseSince } from '../core/fleet/agent-messages.js';
import {
  AGENT_LOG_KINDS, AGENT_LOG_POST_KINDS, ackAgentLog, agentLogFile, formatAgentLogLine, postAgentLog, tailAgentLog,
  type AgentLogKind,
} from '../core/fleet/agent-log.js';

export const BUS_LOG_USAGE = `Usage: phm bus post --from <a> --to <b> [--kind ${AGENT_LOG_POST_KINDS.join('|')}] [--ref <r>] --body <text|->
       phm bus tail [--to <a>] [--from <a>] [--kind ${AGENT_LOG_KINDS.join('|')}] [--since <15m|2h|1d|ISO>] [--limit <n>] [--pending] [--json]
       phm bus ack <id> --by <a>
Append-only agent log at ~/.ashlr-runs/queue/agent-bus.jsonl (override: PHM_BUS_FILE).
post refuses secret-shaped bodies; --body - reads stdin. tail --pending hides records acked by their recipient.
(ack <id> --to <label> is the separate mailbox ack.)`;

const VALUE_FLAGS = new Set(['--from', '--to', '--kind', '--ref', '--body', '--since', '--limit', '--by']);
const BOOL_FLAGS = new Set(['--pending', '--json']);
const POST_FLAGS = new Set(['--from', '--to', '--kind', '--ref', '--body', '--json']);
const TAIL_FLAGS = new Set(['--to', '--from', '--kind', '--since', '--limit', '--pending', '--json']);
const ACK_FLAGS = new Set(['--by', '--json']);

class UsageError extends Error {}

type Verb = 'post' | 'tail' | 'ack';
type BusLogDeps = {
  resolveFile?: () => string;
  readStdin?: () => string;
};

function parseFlags(rest: string[]): { flags: Map<string, string | true>; positional: string[] } {
  const flags = new Map<string, string | true>();
  const positional: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    const [name, inline] = arg.startsWith('--') && arg.includes('=')
      ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)]
      : [arg, undefined];
    if (BOOL_FLAGS.has(name)) {
      if (inline !== undefined) throw new UsageError(`${name} does not take a value.`);
      flags.set(name, true);
      continue;
    }
    if (VALUE_FLAGS.has(name)) {
      const value = inline ?? rest[i + 1];
      if (value === undefined || (inline === undefined && value.startsWith('--') && value !== '-')) {
        throw new UsageError(`${name} needs a value.`);
      }
      if (inline === undefined) i += 1;
      flags.set(name, value);
      continue;
    }
    if (arg.startsWith('--') && arg !== '-') throw new UsageError(`Unknown option ${arg}.`);
    positional.push(arg);
  }
  return { flags, positional };
}

function requireVerb(verb: string | undefined): Verb {
  if (verb === 'post' || verb === 'tail' || verb === 'ack') return verb;
  throw new UsageError(`Unknown verb ${verb ?? '(missing)'}.`);
}

function ensureOnlyFlags(verb: Verb, flags: Map<string, string | true>, allowed: ReadonlySet<string>): void {
  for (const name of flags.keys()) {
    if (!allowed.has(name)) throw new UsageError(`${name} is not supported with ${verb}.`);
  }
}

function str(flags: Map<string, string | true>, name: string): string | undefined {
  const value = flags.get(name);
  return typeof value === 'string' ? value : undefined;
}

function need(flags: Map<string, string | true>, name: string): string {
  const value = str(flags, name);
  if (!value) throw new UsageError(`${name} is required.`);
  return value;
}

function parseTailLimit(limitRaw: string): number {
  if (!/^[1-9][0-9]*$/.test(limitRaw)) throw new UsageError('--limit takes a positive integer.');
  const limit = Number(limitRaw);
  if (!Number.isSafeInteger(limit)) throw new UsageError('--limit takes a safe positive integer.');
  return limit;
}

export async function cmdBusLog(args: string[], deps: BusLogDeps = {}): Promise<number> {
  const [rawVerb, ...rest] = args;
  if (rest.includes('--help') || rest.includes('-h')) { console.log(BUS_LOG_USAGE); return 0; }
  const resolveFile = deps.resolveFile ?? (() => agentLogFile());
  const readStdin = deps.readStdin ?? (() => fs.readFileSync(0, 'utf8'));
  try {
    const verb = requireVerb(rawVerb);
    const { flags, positional } = parseFlags(rest);
    const emit = (value: unknown, line: string): void => { console.log(flags.has('--json') ? JSON.stringify(value) : line); };

    if (verb === 'post') {
      ensureOnlyFlags(verb, flags, POST_FLAGS);
      if (positional.length) throw new UsageError(`Unexpected argument ${positional[0]}.`);
      const kind = (str(flags, '--kind') ?? 'msg') as AgentLogKind;
      if (!(AGENT_LOG_POST_KINDS as readonly string[]).includes(kind)) throw new UsageError(`--kind takes one of ${AGENT_LOG_POST_KINDS.join(', ')}.`);
      const raw = need(flags, '--body');
      const body = raw === '-' ? readStdin() : raw;
      const file = resolveFile();
      const rec = postAgentLog(file, { from: need(flags, '--from'), to: need(flags, '--to'), kind, ref: str(flags, '--ref'), body });
      emit(rec, JSON.stringify(rec));
      return 0;
    }

    if (verb === 'tail') {
      ensureOnlyFlags(verb, flags, TAIL_FLAGS);
      if (positional.length) throw new UsageError(`Unexpected argument ${positional[0]}.`);
      const kind = str(flags, '--kind') as AgentLogKind | undefined;
      if (kind && !(AGENT_LOG_KINDS as readonly string[]).includes(kind)) throw new UsageError(`--kind takes one of ${AGENT_LOG_KINDS.join(', ')}.`);
      const sinceRaw = str(flags, '--since');
      const sinceMs = sinceRaw === undefined ? undefined : parseSince(sinceRaw);
      if (sinceMs === null) throw new UsageError('--since takes 15m, 2h, 1d or an ISO date.');
      const limit = parseTailLimit(str(flags, '--limit') ?? '50');
      const rows = tailAgentLog(resolveFile(), {
        to: str(flags, '--to'),
        from: str(flags, '--from'),
        kind,
        sinceMs,
        limit,
        pending: flags.has('--pending'),
      });
      for (const row of rows) console.log(flags.has('--json') ? JSON.stringify(row) : formatAgentLogLine(row));
      return 0;
    }

    ensureOnlyFlags(verb, flags, ACK_FLAGS);
    if (positional.length !== 1) throw new UsageError('ack takes exactly one <id>.');
    const rec = ackAgentLog(resolveFile(), positional[0]!, need(flags, '--by'));
    emit(rec, JSON.stringify(rec));
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(message);
    if (error instanceof UsageError) { console.error(BUS_LOG_USAGE); return 2; }
    return 1;
  }
}
