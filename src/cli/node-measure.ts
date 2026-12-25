/** `phm node measure`: print the self-measured `phm node beat --capacity` sample. Thin: core maps the measurement. */
import { readNodeCapacity, type NodeCapacity } from '../core/drive/nodes/capacity.js';
import { nodeBeatCapacity } from '../core/drive/nodes/capacity-sample.js';

export const NODE_MEASURE_USAGE = `Usage: phm node measure [--json]

Measures this node's capacity (RAM headroom, disk floor, host slot registry) and prints
the JSON object to pass as --capacity to 'phm node beat', for example:
  phm node beat --node <id> --session <n> --capacity "$(phm node measure)" --json

Default output is the bare sample, so command substitution pastes it directly; --json
wraps it in the standard {schemaVersion,command} envelope, which 'phm node beat --capacity'
accepts as the same sample. Every number is measured on
this machine; nothing is invented, nothing leaves it. A node whose measured hold the
sample schema cannot express (cpu-*, host-slots-*) exits 1. Omit --capacity to let
a local beat measure again. For an explicitly held beat, pass --slots 0 so the
node does not reuse a previous positive slot bound. The paste stays safe either way — an empty --capacity value (this
exit-1 case under command substitution) pins no sample, so the beat measures
fresh exactly as if the flag were omitted.`;

export interface NodeMeasureDeps {
  measure?: () => NodeCapacity;
  host?: () => string;
  now?: () => number;
}

export async function cmdNodeMeasure(args: string[], deps: NodeMeasureDeps = {}): Promise<number> {
  // --json is a bare switch: a repeat is a usage error, the same refusal the
  // fleet, lanes and self-update parsers give a doubled flag — never a
  // silently accepted second spelling. The first --json is the flag; every
  // later one lands in `extra` and is named like any other bad argument.
  const extra: string[] = [];
  let json = false;
  for (const a of args) {
    if (a === '--json' && !json) { json = true; continue; }
    extra.push(a);
  }
  const fail = (message: string, fix: string, code: string, exit: number): number => {
    // measure only reads this machine's capacity tables — it never writes, so
    // every envelope carries the read-only marker the node/fleet reads print.
    if (json) console.log(JSON.stringify({ schemaVersion: 1, command: 'measure', readOnly: true, error: { code, message, fix } }));
    else console.error(`${message} Fix: ${fix}`);
    return exit;
  };
  if (extra.length) return fail(`Unknown argument${extra.length === 1 ? '' : 's'} ${extra.join(' ')}.\n${NODE_MEASURE_USAGE}`,
    'Run: phm node measure --help', 'usage', 2);
  let capacity: NodeCapacity;
  try { capacity = (deps.measure ?? (() => readNodeCapacity()))(); }
  catch { return fail('Node capacity measurement failed.', 'Check that this node can read its own memory, disk and process tables, then retry.', 'error', 1); }
  const report = nodeBeatCapacity(capacity, { ...(deps.host ? { host: deps.host } : {}), ...(deps.now ? { now: deps.now } : {}) });
  if (!report.sample) {
    return fail(`This node cannot report a capacity sample (held: ${capacity.reason ?? report.held}).`,
      'Omit --capacity on the beat and pass --slots 0 if the node should hold admission; the sample schema cannot express this hold.', 'held', 1);
  }
  // The admission reason rides beside the sample in the --json envelope only:
  // the bare output is pasted into --capacity, whose schema has no reason.
  console.log(json ? JSON.stringify({ schemaVersion: 1, command: 'measure', readOnly: true, capacity: report.sample,
    ...(capacity.reason ? { reason: capacity.reason } : {}) }) : JSON.stringify(report.sample));
  return 0;
}
