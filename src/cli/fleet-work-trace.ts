/** `ashlr fleet work-trace` — turn a bus message id into a RECEIVED /
 * ASSIGNED / RUNNING / BLOCKED / VERIFIED state built from the real durable
 * stores (bus inbox, bus work claims), never a hand-written evidence file.
 * Read-only: no writes, no network; labels and tokens grant no authority. */
import { isAbsolute, join } from 'node:path';
import { ashlrHome } from '../core/cloud/store.js';
import { collectBusWorkItemEvidence } from '../core/comms/work-item-bus-evidence.js';
import { classifyWorkItem } from '../core/comms/work-item-state.js';
import { frameFleetWorkTrace, getBusCliAdapter } from '../core/agents/bus-cli-adapters.js';
import { scrubSecrets } from '../core/util/scrub.js';

const usage = 'Usage: ashlr fleet work-trace --id <bus-message-id> [--root <absolute>] [--frame <cli>] [--json]\n'
  + 'Prints one line: ID STATE as-of=... source=... missing=... inbox=<found|missing|unavailable> claims=<available|missing|unavailable>.\n'
  + 'inboxSkipped=N appears when the settled inbox scan skipped N damaged retained rows — partial coverage,\n'
  + 'never a verified zero; an unreadable store reports inbox=unavailable with no skipped count.\n'
  + 'BLOCKED includes its dependency; VERIFIED includes pr, head, tests and artifact (null when absent).\n'
  + 'State comes only from the durable stores; an unknown id is RECEIVED with as-of=unknown. Read-only.\n'
  + '--frame <cli> (claude, codex, devin, cursor or grok) prints the same verdict line as one bounded\n'
  + 'untrusted-data block under its own WORK TRACE markers — the dependency, proof and owner fields are\n'
  + 'agent-authored evidence, data only and never execution authority; --json carries it as framed\n'
  + 'beside the full result.';

export async function cmdFleetWorkTrace(args: string[]): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) { console.log(usage); return 0; }
  // --json answers the standard read-only command envelope on stdout —
  // {schemaVersion, command, readOnly, error:{code,message,fix}} — the same
  // refusal shape the fleet-read verbs print, read off raw argv since the
  // failing token can precede the flag; stderr keeps the prose usage and
  // exit stays 2.
  const invalid = (): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schemaVersion: 1, command: 'work-trace', readOnly: true,
      error: { code: 'usage', message: usage.split('\n')[0], fix: 'Run: phm fleet work-trace --help' } }));
    console.error(usage); return 2;
  };
  let id: string | undefined, root: string | undefined, frame: string | undefined, json = false;
  for (let i = 0; i < args.length; i++) {
    const key = args[i]!;
    if (key === '--json' && !json) { json = true; continue; }
    if (key !== '--id' && key !== '--root' && key !== '--frame') { return invalid(); }
    const value = args[++i];
    if (!value || value.startsWith('--')) { return invalid(); }
    if (key === '--id' && id === undefined) id = value;
    else if (key === '--root' && root === undefined) root = value;
    else if (key === '--frame' && frame === undefined) frame = value;
    else { return invalid(); }
  }
  if (!id || !id.trim() || (root !== undefined && (!isAbsolute(root) || root.includes('\0')))) { return invalid(); }
  const adapter = frame === undefined ? undefined : getBusCliAdapter(frame);
  if (frame !== undefined && adapter === undefined) { return invalid(); }
  const now = Date.now();
  const { evidence, sources } = collectBusWorkItemEvidence(id, { root: root ?? join(ashlrHome(), 'fleet'), now });
  const classified = classifyWorkItem(evidence, new Date(now).toISOString());
  const safe = (value: string): string => scrubSecrets(value).replace(/[\r\n\p{Cc}\p{Zl}\p{Zp}]/gu, ' ');
  const field = (value: string | undefined): string | null => value === undefined ? null : safe(value.slice(0, 200));
  const proof = classified.state === 'BLOCKED' && evidence.blocker
    ? { kind: 'blocked' as const, dependency: safe(evidence.blocker.dependency) }
    : classified.state === 'VERIFIED' && evidence.verified
      ? { kind: 'verified' as const, pr: evidence.verified.pr ?? null, head: field(evidence.verified.head),
        tests: field(evidence.verified.tests), artifact: field(evidence.verified.artifact) }
      : undefined;
  const result = { id, ...classified, inbox: sources.inbox, claims: sources.claims,
    coordination: sources.coordination, owner: evidence.owner ?? null, claimReceipt: evidence.claimReceipt ?? null,
    ...(sources.inboxSkipped === undefined ? {} : { inboxSkipped: sources.inboxSkipped }),
    ...(proof ? { result: proof } : {}) };
  const skippedNote = sources.inboxSkipped !== undefined && sources.inboxSkipped > 0
    ? ` inboxSkipped=${sources.inboxSkipped}` : '';
  const line = safe(`${result.id} ${result.state} as-of=${result.asOf} source=${result.source} `
    + `missing=${result.missing.length ? result.missing.join(',') : 'none'} inbox=${result.inbox} claims=${result.claims} `
    + `coordination=${result.coordination} owner=${result.owner ?? 'null'} claimReceipt=${result.claimReceipt ?? 'null'}`
    + skippedNote + (proof ? ` result=${JSON.stringify(proof)}` : ''));
  if (adapter !== undefined) {
    const framed = frameFleetWorkTrace(adapter.cli, [line]);
    console.log(json ? JSON.stringify({ ...result, framed }) : framed);
    return 0;
  }
  if (json) console.log(JSON.stringify(result));
  else console.log(line);
  return 0;
}
