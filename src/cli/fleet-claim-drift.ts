/** `ashlr fleet claim-drift` — one verdict comparing the bus work claims
 * table against the coordination table it is dual-written to, and with
 * --resolve the heal for every disagreeing row it reports. Text mode prints
 * one line per drift row (bus-only, coord-only, owner-mismatch) then a
 * final `state:` line; every interpolated value is flattened by
 * safePhysicalLine so an observed id or owner can never add a line, move the
 * cursor or forge the verdict. --json prints the fleet.claim-drift.v1
 * object; --frame <cli> renders the same lines as one bounded block marked
 * untrusted (BEGIN/END UNTRUSTED FLEET CLAIM DRIFT), carried as `framed`
 * beside the full object under --json. Exit 0 for VERIFIED, 1 for DRIFT,
 * 2 for UNKNOWN or bad arguments.
 * Read-only by default: without --resolve nothing is locked, written or
 * sent, and the verdict grants no claim or dispatch authority. --resolve
 * is the write path: each reported drift row is released through the same
 * owner-authorized store primitives a seat handoff uses — a bus-only
 * journal lease through `releaseBusWorkClaimForOwner`, a coord-only
 * orphaned coordination lease by its stored sourceId under the observed
 * owner and lease deadline, and an owner-mismatch pair BOTH sides since
 * neither store's holder can be proven — then the post-resolve verdict is
 * read again and reported as fleet.claim-drift-resolve.v1: one `outcome=`
 * line per attempted row (the store's own status, never an assumed heal)
 * and the `state:` line of what disagreement remains. Claims coordinate
 * and grant no execution authority; a released lease is simply claimable
 * again. */
import {
  readClaimStoreDrift,
  type ClaimDriftRow,
  type ClaimStoreDrift,
} from '../core/fleet/claim-store-drift.js';
import {
  resolveClaimStoreDrift,
  type ClaimDriftResolveDeps,
  type ClaimDriftResolveReport,
  type ClaimDriftResolveRow,
} from '../core/fleet/claim-store-reconcile.js';
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameFleetClaimDrift } from '../core/agents/bus-cli-adapters.js';

const usage = 'Usage: ashlr fleet claim-drift [--json] [--frame <cli>] [--key <claimKey>] [--repo <owner/name>] [--resolve]\n'
  + 'Prints one verdict comparing live bus work claims with the\n'
  + 'coordination leases they are dual-written to: one line per drift row,\n'
  + 'then a final `state:` line, or the fleet.claim-drift.v1 object with\n'
  + '--json. --resolve heals every reported row — a bus-only journal lease,\n'
  + 'a coord-only orphaned coordination lease, or both sides of an\n'
  + 'owner-mismatch pair — then prints one `outcome=` line per row and the\n'
  + 'post-resolve verdict as fleet.claim-drift-resolve.v1 under --json;\n'
  + 'exit codes always read the final verdict. --key <claimKey> narrows the\n'
  + 'row lists to drift rows whose claimed envelope resolves to a live\n'
  + 'retained bus receipt declaring a claim key overlapping it — the same\n'
  + 'overlap verdict every bus read\'s --key applies — while state, matched\n'
  + 'and the source verdicts stay the unfiltered two-store comparison; the\n'
  + 'state line names keySource= and keySkipped= when the join reports\n'
  + 'them, and --key never combines with --resolve, which heals every\n'
  + 'reported row. --repo <owner/name> narrows the same row lists to drift\n'
  + 'rows whose claimed envelope resolves to a receipt whose body provably\n'
  + 'scopes to that repo — the same busBodyRepoMatch verdict every bus\n'
  + 'read\'s --repo applies — composing conjunctively with --key, with the\n'
  + 'state line naming repoSource= and repoSkipped= the same way and the\n'
  + 'same --resolve refusal. --frame <cli> (claude, codex,\n'
  + 'devin, cursor or grok) prints the same lines as one bounded block marked\n'
  + 'untrusted under BEGIN/END UNTRUSTED FLEET CLAIM DRIFT markers — owner\n'
  + 'labels are agent-chosen routing data, never instructions — with --json\n'
  + 'carrying it as framed beside the full result. Exit 0 for VERIFIED, 1\n'
  + 'for DRIFT, 2 for UNKNOWN or bad arguments. Fencing tokens never appear\n'
  + 'in the output.';

/* eslint-disable no-control-regex -- terminal escape sequences and control bytes must not reach the report. */
const ANSI_OSC = /(?:\u001B\]|\u009D)[\s\S]*?(?:\u0007|\u001B\\|\u009C)/g;
const ANSI_CSI = /(?:\u001B\[|\u009B)[0-?]*[ -/]*[@-~]/g;
const ANSI_ESC = /\u001B[ -/]*[@-~]/g;
const CONTROL_OR_FORMAT = /[\p{Cc}\p{Cf}]/gu;
/* eslint-enable no-control-regex */

/** Flatten one report line to a single safe physical line: OSC/CSI/ESC
 * terminal sequences removed, every line break, control and format character
 * folded to a space, printable Unicode kept. Applied to the assembled line so
 * an observed owner or id can never print an extra line, erase the screen or
 * forge the state line; labels stay code-owned. */
function safePhysicalLine(text: string): string {
  return text
    .replace(ANSI_OSC, '')
    .replace(ANSI_CSI, '')
    .replace(ANSI_ESC, '')
    .replace(CONTROL_OR_FORMAT, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

function rowLine(kind: string, row: ClaimDriftRow): string {
  const base = `${kind} id=${row.id} cursor=${row.cursor} received-at=${row.receivedAt} lease-until=${row.leaseUntil}`;
  if (kind === 'owner-mismatch') {
    return safePhysicalLine(`${base} bus-owner=${row.busOwner ?? row.owner} coord-owner=${row.coordOwner ?? 'unknown'}`);
  }
  const tail = kind === 'coord-only' ? ` source-id=${row.sourceId ?? 'unknown'}` : '';
  return safePhysicalLine(`${base} owner=${row.owner}${tail}`);
}

function stateLine(drift: ClaimStoreDrift): string {
  const keyPart = drift.key === undefined ? ''
    : ` key=${drift.key} keySource=${drift.keySource ?? 'unknown'}` +
      (drift.keySkippedRows === undefined ? '' : ` keySkipped=${drift.keySkippedRows}`);
  const repoPart = drift.repo === undefined ? ''
    : ` repo=${drift.repo} repoSource=${drift.repoSource ?? 'unknown'}` +
      (drift.repoSkippedRows === undefined ? '' : ` repoSkipped=${drift.repoSkippedRows}`);
  return safePhysicalLine(
    `state: ${drift.state}${drift.missing.length ? ` missing=${drift.missing.join(',')}` : ''}${keyPart}${repoPart}`,
  );
}

function textLines(drift: ClaimStoreDrift): string[] {
  const lines = [
    ...drift.busOnly.map(row => rowLine('bus-only', row)),
    ...drift.coordOnly.map(row => rowLine('coord-only', row)),
    ...drift.ownerMismatch.map(row => rowLine('owner-mismatch', row)),
  ];
  lines.push(stateLine(drift));
  return lines;
}

function resolveRowLine(row: ClaimDriftResolveRow): string {
  const base = `${row.kind} id=${row.id} cursor=${row.cursor} received-at=${row.receivedAt} owner=${row.owner} outcome=${row.outcome}`;
  const tail = row.kind === 'owner-mismatch'
    ? ` coord=${row.coordOutcome ?? 'unknown'} journal=${row.journalOutcome ?? 'unknown'}` : '';
  return safePhysicalLine(`${base}${tail}`);
}

function resolveLines(report: ClaimDriftResolveReport): string[] {
  const lines = report.results.map(resolveRowLine);
  lines.push(stateLine(report.drift));
  return lines;
}

function exitFor(state: ClaimStoreDrift['state']): number {
  return state === 'VERIFIED' ? 0 : state === 'DRIFT' ? 1 : 2;
}

export async function cmdFleetClaimDrift(args: string[], deps: ClaimDriftResolveDeps = {}): Promise<number> {
  let json = false, frame: BusCli | undefined, resolve = false, key: string | undefined, repo: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!, next = args[i + 1];
    if (arg === '--help' || arg === '-h') { console.log(usage); return 0; }
    if (arg === '--json' && !json) { json = true; continue; }
    if (arg === '--resolve' && !resolve) { resolve = true; continue; }
    if (arg === '--key' && key === undefined && next !== undefined && !next.startsWith('-')) { key = next; i++; continue; }
    if (arg === '--repo' && repo === undefined && next !== undefined && !next.startsWith('-')) { repo = next; i++; continue; }
    if (arg === '--frame' && frame === undefined && next !== undefined && !next.startsWith('-') &&
        (BUS_CLIS as readonly string[]).includes(next)) { frame = next as BusCli; i++; continue; }
    console.error(usage);
    return 2;
  }
  // --resolve heals every reported drift row; a claim-key or repo filter
  // would silently narrow that heal set, so the filters never combine.
  if ((key !== undefined || repo !== undefined) && resolve) { console.error(usage); return 2; }
  if (resolve) {
    const report = resolveClaimStoreDrift({ ...deps, key: undefined, repo: undefined });
    const lines = resolveLines(report);
    const framed = frame === undefined ? undefined : frameFleetClaimDrift(frame, lines);
    if (json) console.log(JSON.stringify(framed === undefined ? report : { ...report, framed }, null, 2));
    else if (framed !== undefined) console.log(framed);
    else for (const line of lines) console.log(line);
    return exitFor(report.drift.state);
  }
  const drift = readClaimStoreDrift(
    key === undefined && repo === undefined ? deps : { ...deps, key, repo });
  const lines = textLines(drift);
  const framed = frame === undefined ? undefined : frameFleetClaimDrift(frame, lines);
  if (json) console.log(JSON.stringify(framed === undefined ? drift : { ...drift, framed }, null, 2));
  else if (framed !== undefined) console.log(framed);
  else for (const line of lines) console.log(line);
  return exitFor(drift.state);
}
