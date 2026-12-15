/** Thin argv adapter for `phm bus post|tail|ack <id> --by`, the append-only agent log. Exit 0 ok, 1 error, 2 usage. */
import { readFileSync } from 'node:fs';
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

export async function cmdBusLog(args: string[]): Promise<number> {
  const [verb, ...rest] = args;
  if (rest.includes('--help') || rest.includes('-h')) { console.log(BUS_LOG_USAGE); return 0; }
  const flags = new Map<string, string | true>();
  const positional: string[] = [];
  try {
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i]!;
      const [name, inline] = arg.startsWith('--') && arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined];
      if (BOOL_FLAGS.has(name)) flags.set(name, true);
      else if (VALUE_FLAGS.has(name)) {
        const value = inline ?? rest[++i];
        if (value === undefined) throw new Error(`${name} needs a value.`);
        flags.set(name, value);
      } else if (arg.startsWith('--') && arg !== '-') throw new Error(`Unknown option ${arg}.`);
      else positional.push(arg);
    }
    const str = (name: string): string | undefined => { const v = flags.get(name); return typeof v === 'string' ? v : undefined; };
    const need = (name: string): string => { const v = str(name); if (!v) throw new Error(`${name} is required.`); return v; };
    const file = agentLogFile();
    const emit = (value: unknown, line: string): void => { console.log(flags.has('--json') ? JSON.stringify(value) : line); };

    if (verb === 'post') {
      const kind = (str('--kind') ?? 'msg') as AgentLogKind;
      if (!(AGENT_LOG_POST_KINDS as readonly string[]).includes(kind)) throw new Error(`--kind takes one of ${AGENT_LOG_POST_KINDS.join(', ')}.`);
      const raw = need('--body');
      const rec = postAgentLog(file, { from: need('--from'), to: need('--to'), kind, ref: str('--ref'), body: raw === '-' ? readFileSync(0, 'utf8') : raw });
      emit(rec, JSON.stringify(rec));
    } else if (verb === 'ack') {
      if (positional.length !== 1) throw new Error('ack takes exactly one <id>.');
      const rec = ackAgentLog(file, positional[0]!, need('--by'));
      emit(rec, JSON.stringify(rec));
    } else {
      if (positional.length) throw new Error(`Unexpected argument ${positional[0]}.`);
      const kind = str('--kind') as AgentLogKind | undefined;
      if (kind && !(AGENT_LOG_KINDS as readonly string[]).includes(kind)) throw new Error(`--kind takes one of ${AGENT_LOG_KINDS.join(', ')}.`);
      const sinceRaw = str('--since');
      const sinceMs = sinceRaw === undefined ? undefined : parseSince(sinceRaw);
      if (sinceMs === null) throw new Error('--since takes 15m, 2h, 1d or an ISO date.');
      const limitRaw = str('--limit') ?? '50';
      if (!/^[1-9][0-9]*$/.test(limitRaw)) throw new Error('--limit takes a positive integer.');
      const rows = tailAgentLog(file, { to: str('--to'), from: str('--from'), kind, sinceMs, limit: Number(limitRaw), pending: flags.has('--pending') });
      for (const r of rows) console.log(flags.has('--json') ? JSON.stringify(r) : formatAgentLogLine(r));
    }
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(message);
    if (/^(--|Unknown|Unexpected|ack takes)/.test(message) || message.includes('is required') || message.includes('takes ')) { console.error(BUS_LOG_USAGE); return 2; }
    return 1;
  }
}
