/**
 * fleet-needs-you.ts — the fleet spelling of the `phm needs-you` reads: the
 * NEEDS-MASON.md ledger classified into hard-limit (waits on Mason) and auto
 * (the fleet clears itself) buckets, the one-message batch, and the
 * auto-resolve audit log. Thin: the same listNeedsYou/batchNeedsYou/
 * readNeedsYouAudit projections and needsYou*Lines/needsYou*FrameLines
 * renderers `phm needs-you` prints through, so the surfaces can never
 * disagree — an agent confined to `ashlr fleet` no longer shells out to
 * `phm` for "what actually waits on Mason".
 *
 * Read-only: `resolve --auto` stays on `phm needs-you resolve --auto` (the
 * audited write); the fleet surface already resolves per item through
 * `fleet needs-resolve <nm-id>` and in bulk through `fleet needs-triage
 * --apply`, so this verb takes the three reads only and points a stray
 * `resolve` at those spellings.
 */
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameNeedsYouList } from '../core/agents/bus-cli-adapters.js';
import {
  batchNeedsYou, listNeedsYou, needsYouAuditFrameLines, needsYouAuditLines,
  needsYouBatchFrameLines, needsYouBatchLines, needsYouListFrameLines, needsYouListLines,
  readNeedsYouAudit,
  type NeedsYouOptions,
} from '../core/needs-you/index.js';
import { scrubSecrets } from '../core/util/scrub.js';

const usage = `Usage: ashlr fleet needs-you [list] [--json] [--runs-dir DIR] [--frame <cli>]
       ashlr fleet needs-you batch [--json] [--runs-dir DIR] [--frame <cli>]
       ashlr fleet needs-you log [--json] [--runs-dir DIR] [--frame <cli>]
  --runs-dir DIR  Read DIR/NEEDS-MASON.md (default: ASHLR_RUNS_DIR or ~/.ashlr-runs).
  --frame <cli>   (${BUS_CLIS.join(', ')}) prints the read as one bounded block marked
                  untrusted — BEGIN/END UNTRUSTED NEEDS-YOU LIST — with --json
                  carrying it as framed beside the full read.
  The reads are the same projections phm needs-you serves: the classified
  list (hard_limit waits on Mason, auto the fleet clears), the one-message
  batch and the auto-resolve audit log. resolve --auto stays on
  phm needs-you resolve --auto; per-item answers use fleet needs-resolve.`;

export async function cmdFleetNeedsYou(args: string[], deps: {
  list?: typeof listNeedsYou;
  batch?: typeof batchNeedsYou;
  audit?: typeof readNeedsYouAudit;
  output?: (text: string) => void;
  error?: (text: string) => void;
} = {}): Promise<number> {
  const output = deps.output ?? ((text: string) => console.log(text));
  const error = deps.error ?? ((text: string) => { process.stderr.write(`${text}\n`); });
  if (args.some(arg => arg === '--help' || arg === '-h')) { output(usage); return 0; }
  if (args[0] === 'resolve') {
    error('ashlr fleet needs-you is read-only: resolve --auto stays on phm needs-you resolve --auto; per-item answers use ashlr fleet needs-resolve <nm-id>.');
    return 2;
  }
  const verbArg = args[0];
  const verb = verbArg === 'batch' || verbArg === 'log' ? verbArg : 'list';
  const start = verbArg === 'list' || verbArg === 'batch' || verbArg === 'log' ? 1 : 0;
  let json = false;
  let runsDir: string | undefined;
  let frame: BusCli | undefined;
  for (let i = start; i < args.length; i++) {
    const arg = args[i]!, next = args[i + 1];
    if (arg === '--json' && !json) json = true;
    else if (arg === '--runs-dir' && runsDir === undefined && next && !next.startsWith('-')) { runsDir = next; i++; }
    else if (arg === '--frame' && frame === undefined && next && !next.startsWith('-')) {
      if (!(BUS_CLIS as readonly string[]).includes(next)) { error(usage); return 2; }
      frame = next as BusCli; i++;
    }
    else { error(usage); return 2; }
  }
  const options: NeedsYouOptions = { runsDir };

  if (verb === 'log') {
    const records = (deps.audit ?? readNeedsYouAudit)(options);
    const lines = needsYouAuditLines(records);
    const framed = frame !== undefined
      ? frameNeedsYouList(frame, needsYouAuditFrameLines(records))
      : undefined;
    if (json) output(JSON.stringify(framed === undefined
      ? { schema: 'phantom.needs-you.log.v1', count: records.length, records }
      : { schema: 'phantom.needs-you.log.v1', count: records.length, records, framed }));
    else output(framed ?? scrubSecrets(lines.join('\n')));
    return 0;
  }

  if (verb === 'batch') {
    const batch = (deps.batch ?? batchNeedsYou)(options);
    const framed = frame !== undefined && batch.ledger !== 'unavailable'
      ? frameNeedsYouList(frame, needsYouBatchFrameLines(batch))
      : undefined;
    if (json) output(JSON.stringify(framed === undefined ? batch : { ...batch, framed }));
    else if (batch.ledger === 'unavailable') error('The needs-you list could not be read.');
    else output(framed ?? scrubSecrets(needsYouBatchLines(batch).join('\n')));
    return batch.ledger === 'unavailable' ? 1 : 0;
  }

  const list = (deps.list ?? listNeedsYou)(options);
  const framed = frame !== undefined && list.ledger !== 'unavailable'
    ? frameNeedsYouList(frame, needsYouListFrameLines(list))
    : undefined;
  if (json) { output(JSON.stringify(framed === undefined ? list : { ...list, framed })); return list.ledger === 'unavailable' ? 1 : 0; }
  if (list.ledger === 'unavailable') { error('The needs-you list could not be read.'); return 1; }
  if (framed !== undefined) { output(framed); return 0; }
  output(scrubSecrets(needsYouListLines(list).join('\n')));
  return 0;
}
