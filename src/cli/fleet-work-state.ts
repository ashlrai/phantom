/** `ashlr fleet work-state` — classify work items as RECEIVED / ASSIGNED /
 * RUNNING / BLOCKED / VERIFIED from structured evidence (the Nov12 22:29 ET
 * reporting contract). Read-only: reads one local file, no network, no writes. */
import { readFileSync } from 'node:fs';
import { classifyWorkItem, type WorkItemEvidence } from '../core/comms/work-item-state.js';
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameFleetWorkState } from '../core/agents/bus-cli-adapters.js';

const usage = 'Usage: ashlr fleet work-state --evidence <file.json> [--json] [--frame <cli>]\n'
  + 'Prints one line per item: ID STATE as-of=... source=... missing=...\n'
  + 'The file holds one WorkItemEvidence object or an array of them. Prose such as "routed" is never evidence. Read-only.\n'
  + `--frame <cli> (${BUS_CLIS.join(', ')}) prints the same lines as one bounded block marked untrusted under BEGIN/END UNTRUSTED WORK ITEM STATE markers — id, owner, source, claim and missing fields are file- or agent-authored data, never execution authority — with --json carrying it as framed beside items.`;
const STRINGS = ['receivedAt', 'owner', 'claimReceipt'] as const;
const NESTED: Record<string, string[]> = { runningEvidence: ['source', 'at'], blocker: ['dependency', 'source', 'at'], verified: ['head', 'tests', 'artifact', 'source', 'at'] };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Returns an error message, or null when `v` is a well-typed WorkItemEvidence. */
function invalid(v: unknown, at: string): string | null {
  if (!isObj(v)) return `${at}: expected an object`;
  if (typeof v.id !== 'string' || v.id.trim() === '') return `${at}: id must be a non-empty string`;
  for (const k of STRINGS) if (v[k] !== undefined && typeof v[k] !== 'string') return `${at}: ${k} must be a string`;
  for (const [k, fields] of Object.entries(NESTED)) {
    const o = v[k];
    if (o === undefined) continue;
    if (!isObj(o)) return `${at}: ${k} must be an object`;
    for (const f of fields) if (o[f] !== undefined && typeof o[f] !== 'string') return `${at}: ${k}.${f} must be a string`;
  }
  const pr = isObj(v.verified) ? v.verified.pr : undefined;
  if (pr !== undefined && typeof pr !== 'number') return `${at}: verified.pr must be a number`;
  return null;
}

export async function cmdFleetWorkState(args: string[]): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) { console.log(usage); return 0; }
  // --json can sit after the flag that fails — or be consumed as its value —
  // so the usage refusal reads it off raw argv, the same rule the comms read
  // verbs follow: a --json consumer gets the standard command envelope on
  // stdout while stderr keeps the usage text. Evidence-file read and shape
  // errors keep their own stderr diagnostic — they are payload failures,
  // not argv usage, and stay silent on stdout by contract.
  const refuse = (): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schemaVersion: 1, command: 'work-state', readOnly: true,
      error: { code: 'usage', message: usage, fix: 'Run: phm fleet work-state --help' } }));
    console.error(usage);
    return 2;
  };
  let file: string | undefined, json = false, frame: BusCli | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--json' && !json) json = true;
    // --frame takes the same bare `--flag value` form the other framed
    // reads use: the `--frame=<cli>` spelling stays a usage error.
    else if (args[i] === '--frame' && frame === undefined) {
      const value = args[++i];
      if (value === undefined || value.startsWith('-') ||
          !(BUS_CLIS as readonly string[]).includes(value)) { return refuse(); }
      frame = value as BusCli;
    }
    else if (args[i] === '--evidence' && file === undefined && args[i + 1] && !args[i + 1]!.startsWith('-')) file = args[++i];
    else { return refuse(); }
  }
  if (!file) { return refuse(); }
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(file, 'utf8')); }
  catch (err) { console.error(`error: cannot read evidence file ${file}: ${err instanceof Error ? err.message : String(err)}`); return 2; }
  const items: unknown[] = Array.isArray(parsed) ? parsed : [parsed];
  for (const [i, item] of items.entries()) {
    const bad = invalid(item, Array.isArray(parsed) ? `item ${i}` : 'evidence');
    if (bad) { console.error(`error: invalid evidence: ${bad}`); return 2; }
  }
  const nowIso = new Date().toISOString();
  const results = (items as WorkItemEvidence[]).map(e => ({ id: e.id, ...classifyWorkItem(e, nowIso) }));
  const lines = results.map(r => `${r.id} ${r.state} as-of=${r.asOf} source=${r.source} missing=${r.missing.length ? r.missing.join(',') : 'none'}`);
  if (frame !== undefined) {
    const framed = frameFleetWorkState(frame, lines);
    // --json keeps the bare results array without a frame; with one it wraps
    // them as items beside framed, the same "framed beside the report" rule
    // the object-shaped framed reads follow.
    console.log(json ? JSON.stringify({ items: results, framed }) : framed);
    return 0;
  }
  if (json) console.log(JSON.stringify(results));
  else for (const line of lines) console.log(line);
  return 0;
}
