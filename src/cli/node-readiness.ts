/**
 * `phm node readiness [--json] [--write]` — this computer's versioned
 * readiness snapshot (schema phantom.node-readiness v1): grants, pool CLI
 * versions, capacity and concrete blockers with fixes. Read-only by default;
 * `--write` alone persists the snapshot atomically to
 * ~/.ashlr/node/readiness.json (mode 0600). Advisory: it never changes node
 * admission, leases or authority.
 */
import type { NodeReadinessSnapshot } from '../core/resources/node-readiness.js';

export const NODE_READINESS_USAGE = 'Usage: phm node readiness [--json] [--write]';

export interface NodeReadinessCliDeps {
  readonly collect?: () => Promise<NodeReadinessSnapshot>;
  readonly write?: (snapshot: NodeReadinessSnapshot) => string | null;
  readonly log?: (line: string) => void;
  readonly error?: (line: string) => void;
}

export function formatNodeReadinessText(s: NodeReadinessSnapshot, written?: string | null): string {
  const lines: string[] = [];
  lines.push(`Node readiness: ${s.status.toUpperCase()} (${s.node.id || s.node.hostname}, ${s.node.platform}/${s.node.arch})`);
  lines.push(`Capacity: ${s.capacity.free} free of ${s.capacity.lanes} lanes (${s.capacity.busy} busy)`);
  if (s.cli.length > 0) {
    lines.push('CLIs:');
    for (const c of s.cli) lines.push(`  [${c.status}] ${c.label}${c.detail ? ` — ${c.detail}` : ''}`);
  }
  if (s.blockers.length === 0) lines.push('Blockers: none');
  else {
    lines.push('Blockers:');
    for (const b of s.blockers) lines.push(`  ${b.severity === 'blocking' ? '✗' : '!'} ${b.id}: ${b.detail}${b.fix ? ` (fix: ${b.fix})` : ''}`);
  }
  for (const t of s.laneTriage ?? []) {
    if (t.state === 'stalled' || t.state === 'guardrail-stall') lines.push(`Lane ${t.id}: ${t.state}`);
  }
  if (written) lines.push(`Wrote ${written}`);
  else if (written === null) lines.push('Could not write the readiness snapshot.');
  return lines.join('\n');
}

export async function cmdNodeReadiness(args: string[], deps: NodeReadinessCliDeps = {}): Promise<number> {
  const log = deps.log ?? ((l: string) => console.log(l));
  const error = deps.error ?? ((l: string) => console.error(l));
  const json = args.includes('--json');
  const write = args.includes('--write');
  const unknown = args.filter(a => a !== '--json' && a !== '--write');
  if (unknown.length > 0) {
    const message = `Unknown flag '${unknown[0]}'. ${NODE_READINESS_USAGE}`;
    if (json) log(JSON.stringify({ schemaVersion: 1, command: 'node readiness', readOnly: !write, error: { code: 'usage', message, fix: 'Run: phm node readiness --help' } }));
    else error(message);
    return 2;
  }
  const core = deps.collect && deps.write ? null : await import('../core/resources/node-readiness.js');
  const snapshot = await (deps.collect ?? (() => core!.collectNodeReadiness()))();
  let written: string | null | undefined;
  if (write) written = (deps.write ?? ((s: NodeReadinessSnapshot) => core!.writeNodeReadinessSnapshot(s)))(snapshot);
  if (json) {
    log(JSON.stringify({ schemaVersion: 1, command: 'node readiness', readOnly: !write, ...(write ? { written: written ?? null } : {}), readiness: snapshot }));
  } else {
    log(formatNodeReadinessText(snapshot, written));
  }
  if (write && written === null) return 1;
  return snapshot.status === 'blocked' ? 1 : 0;
}
