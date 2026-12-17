import { parseArgs } from 'node:util';
import { loadConfig } from '../core/config.js';
import { ingestSignal, sendReceipts, SIGNAL_KINDS, telegramNotifier, SEVERITIES, type IncidentSignal } from '../core/incident/pipeline.js';
import { QueueStore } from '../core/queue/store.js';

const HELP = `Usage: phm incident report --kind <${SIGNAL_KINDS.join('|')}> --repo <repo> --message <text> [--target-revision <sha>] [--source <name>] [--service <name>] [--exit-code <n>] [--count <n>] [--severity <${SEVERITIES.join('|')}>] [--dir <queue-directory>] [--json]
       phm incident receipts [--dir <queue-directory>] [--json]
Turns a production signal into one bounded READY fix job. Repeats of the same
error and target revision join the open incident; failed attempts raise severity.
A plan-limit exit queues nothing; it reports the reset time. Hourly caps limit how many jobs a noisy source can open, and severity picks
priority and tier (sev4 is
only recorded). "receipts" messages the reporter once for each incident whose job
is DONE. Messages go to Telegram only when proactive comms are on.`;

export async function cmdIncident(args: string[]): Promise<number> {
  let json = args.includes('--json');
  try {
    const [verb, ...rest] = args;
    const { values } = parseArgs({ args: rest, strict: true, allowPositionals: false, options: {
      json: { type: 'boolean' }, dir: { type: 'string' }, help: { type: 'boolean', short: 'h' },
      kind: { type: 'string' }, repo: { type: 'string' }, message: { type: 'string' }, source: { type: 'string' },
      service: { type: 'string' }, 'exit-code': { type: 'string' }, count: { type: 'string' }, severity: { type: 'string' },
      'target-revision': { type: 'string' },
    } });
    json = values.json === true;
    // Usage errors exit 2 (the spec/pages/world/orient convention); domain
    // errors (invalid signal, store failure) exit 1; success exits 0.
    if (values.help || !verb || verb === 'help' || verb === '--help' || verb === '-h') { console.log(HELP); return verb || values.help ? 0 : 2; }
    if (verb !== 'report' && verb !== 'receipts') { console.error(HELP); return 2; }
    const deps = { store: new QueueStore(values.dir), notify: telegramNotifier(loadConfig()) };
    let out: unknown, text: string;
    if (verb === 'report') {
      const signal = { kind: values.kind, repo: values.repo, message: values.message, source: values.source ?? 'cli', service: values.service,
        targetRevision: values['target-revision'],
        exitCode: values['exit-code'] === undefined ? undefined : Number(values['exit-code']),
        count: values.count === undefined ? undefined : Number(values.count), severity: values.severity } as IncidentSignal;
      const result = await ingestSignal(signal, deps);
      out = result;
      text = result.status === 'invalid' ? `Rejected: ${result.reason}` : result.status === 'enqueued' ? `Queued ${result.jobId} (${result.severity}${result.regression ? ', regression' : ''}).`
        : result.status === 'duplicate' ? `Already open as ${result.jobId}.` : result.status === 'plan-limit' ? `Plan limit: ${result.reason} No job queued.` : result.status === 'rate-limited' ? `Rate limited: ${result.reason}.` : `Recorded ${result.severity}; no job queued.`;
      if (result.status === 'invalid') { console.error(json ? JSON.stringify(result) : text); return 1; }
    } else {
      const receipts = await sendReceipts(deps);
      out = { v: 1, receipts };
      text = receipts.length ? `Sent ${receipts.length} receipt${receipts.length === 1 ? '' : 's'}.` : 'No receipts due.';
    }
    console.log(json ? JSON.stringify(out) : text);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Incident pipeline unavailable';
    if (json) console.log(JSON.stringify({ error: message })); else console.error(message);
    // Argument-parse failures are bad usage; everything else is a domain error.
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' && code.startsWith('ERR_PARSE_ARGS') ? 2 : 1;
  }
}
