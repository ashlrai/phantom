/** Read-only work status from existing receipts; never sends or dispatches. */
import { join } from 'node:path';
import { ashlrHome } from '../core/cloud/store.js';
import { readSlackJournal } from '../core/agents/slack-journal.js';
import { collectBusWorkItemEvidence } from '../core/comms/work-item-bus-evidence.js';
import { classifyWorkItem, formatWorkItemStatusLine } from '../core/comms/work-item-state.js';
import { scrubSecrets } from '../core/util/scrub.js';
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameFleetWorkStatus } from '../core/agents/bus-cli-adapters.js';

const usage = 'Usage: ashlr fleet work-status <id> [--json] [--frame <cli>]\n'
  + 'Read a bus message id or exact Slack journal event/envelope/request id. No writes or sends.\n'
  + `--frame <cli> (${BUS_CLIS.join(', ')}) prints the verdict line as one bounded block marked untrusted under BEGIN/END UNTRUSTED WORK ITEM STATUS markers — owner, source, claim and missing fields are agent-authored data, never execution authority — with --json carrying it as framed beside the full result.`;

export async function cmdFleetWorkStatus(args: string[]): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) { console.log(usage); return 0; }
  // --json answers the standard read-only command envelope on stdout —
  // {schemaVersion, command, readOnly, error:{code,message,fix}} — the same
  // refusal shape the fleet-read verbs print, read off raw argv since the
  // failing token can precede the flag; stderr keeps the prose usage and
  // exit stays 2.
  const invalid = (): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schemaVersion: 1, command: 'work-status', readOnly: true,
      error: { code: 'usage', message: usage.split('\n')[0], fix: 'Run: phm fleet work-status --help' } }));
    console.error(usage); return 2;
  };
  let id: string | undefined, json = false, frame: BusCli | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--json') { if (json) { return invalid(); } json = true; continue; }
    // --frame takes the same bare `--flag value` form the other framed
    // reads use: the `--frame=<cli>` spelling stays a usage error.
    if (arg === '--frame') {
      if (frame !== undefined) { return invalid(); }
      const value = args[++i];
      if (value === undefined || value.startsWith('-') ||
          !(BUS_CLIS as readonly string[]).includes(value)) { return invalid(); }
      frame = value as BusCli;
      continue;
    }
    if (id !== undefined || arg.startsWith('-') || !/^[\x21-\x7e]{1,256}$/.test(arg)) {
      return invalid();
    }
    id = arg;
  }
  if (id === undefined) { return invalid(); }
  const now = Date.now();
  const { evidence, sources } = collectBusWorkItemEvidence(id, { root: join(ashlrHome(), 'fleet'), now });
  const journal = readSlackJournal({ limit: 4096 });
  // An exact ingress identity proves receipt only, even when the bus append failed.
  const ingress = journal.entries.find(row => row.decision === 'ingested' && Date.parse(row.at) <= now
    && [row.eventId, row.envelopeId, row.requestId].includes(id));
  if (evidence.receivedAt === undefined && ingress) {
    evidence.receivedAt = new Date(ingress.at).toISOString();
  }
  const result = { ...classifyWorkItem(evidence, new Date(now).toISOString()),
    ...(evidence.owner ? { owner: evidence.owner } : {}),
    sources: { ...sources, journal: journal.state } };
  if (result.source === 'receivedAt') result.source = sources.inbox === 'found'
    ? 'bus-inbox/messages.json' : 'slack-bridge/journal.jsonl';
  if (journal.state !== 'ok') result.missing.push(`journal ${journal.state}`);
  if (sources.claims === 'missing') result.missing.push('claim store missing');
  if (sources.inbox !== 'found' && !ingress) result.missing.push('ingress receipt');
  if (sources.inbox === 'unavailable') result.missing.push('bus inbox unavailable');
  if (sources.claims === 'unavailable') result.missing.push('claim store unavailable');
  // Scrub each value before serialization, preserving valid JSON even for escaped input.
  const scrub = (_key: string, value: unknown): unknown => typeof value === 'string' ? scrubSecrets(value) : value;
  const line = formatWorkItemStatusLine(result);
  if (frame !== undefined) {
    const framed = frameFleetWorkStatus(frame, [line]);
    console.log(json ? JSON.stringify({ ...result, framed }, scrub) : framed);
    return 0;
  }
  console.log(json ? JSON.stringify(result, scrub) : line);
  return 0;
}
