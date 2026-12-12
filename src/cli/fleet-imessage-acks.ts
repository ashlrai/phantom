import { readImessageAckEvidence } from '../core/comms/imessage-ack-evidence.js';

const USAGE = 'Usage: phm fleet imessage-acks [--limit N] [--rowid N] [--json]';
const HELP = `${USAGE}\nPrint the newest recorded iMessage intake acknowledgements: timestamp, rowid and status, with delivery always unknown — an ack is a recorded receipt, never delivery proof. --rowid N reports whether that rowid has a recorded ack inside the bounded tail. Coverage is honest: matched counts the valid rows the scanned window held before --limit, omitted the ones beyond the shown page, and tailTruncated says the 256 KiB tail bound cut older history — all null when the journal is unreadable, never an invented count. --json prints the acknowledgement evidence report verbatim.`;
export interface FleetImessageAcksDeps {
  runsDir?: string;
  output?: (line: string) => void;
  error?: (line: string) => void;
}

export async function cmdFleetImessageAcks(args: string[], deps: FleetImessageAcksDeps = {}): Promise<number> {
  const output = deps.output ?? console.log;
  const error = deps.error ?? console.error;
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) { output(HELP); return 0; }
  // A refused read answers --json with the standard command envelope on
  // stdout — {schemaVersion, command, readOnly, error:{code,message,fix}} —
  // the same shape the dispatcher-gated fleet verbs print, so a --json
  // consumer never parses prose on stderr for the verdict. --json is read
  // off raw argv because the failing token can precede it; the usage text
  // still goes to stderr and the exit code stays 2.
  const refuse = (): number => {
    if (args.includes('--json')) output(JSON.stringify({ schemaVersion: 1, command: 'imessage-acks', readOnly: true,
      error: { code: 'usage', message: USAGE, fix: 'Run: phm fleet imessage-acks --help' } }));
    error(USAGE);
    return 2;
  };
  let limit = 20;
  let json = false;
  let seenLimit = false;
  let rowid: number | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--json' && !json) json = true;
    else if (args[i] === '--limit' && !seenLimit) {
      seenLimit = true;
      const value = args[++i];
      if (!value || !/^[1-9]\d{0,2}$/.test(value) || Number(value) > 100) return refuse();
      limit = Number(value);
    } else if (args[i] === '--rowid' && rowid === undefined) {
      const value = args[++i];
      if (!value || !/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) return refuse();
      rowid = Number(value);
    } else return refuse();
  }
  const report = await readImessageAckEvidence(limit, deps.runsDir, rowid);
  if (json) output(JSON.stringify(report));
  else {
    // Coverage is stated only when it hides something: ack rows the
    // --limit slice dropped, or a tail window the 256 KiB bound cut — a
    // fully shown window and an unknown one add nothing a reader can act on.
    const coverage: string[] = [];
    if (typeof report.omitted === 'number' && report.omitted > 0) {
      coverage.push(`${report.omitted} older acknowledgement record${report.omitted === 1 ? '' : 's'} beyond --limit`);
    }
    if (report.tailTruncated === true) coverage.push('acknowledgement tail truncated — older records may be unscanned');
    output(`iMessage acknowledgement source: ${report.sourceState}; malformed rows: ${report.malformedRows}${coverage.length ? `; ${coverage.join('; ')}` : ''}`);
    if (rowid !== undefined) {
      if (report.match === 'unknown') output(`Cannot check rowid ${rowid}: acknowledgement source is ${report.sourceState}.`);
      else if (report.match === 'no-match') output(`No matching acknowledgement for rowid ${rowid} in the bounded tail; ingestion may have occurred outside it.`);
      else output(`Matching acknowledgement recorded for rowid ${rowid}.`);
    }
    for (const row of report.rows) output(`${row.timestamp} rowid ${row.rowid} ${row.status} ${row.delivery}`);
    output('Acknowledgement journal records do not establish delivery or non-delivery. Delivery status: unknown. Delivery proof: false.');
  }
  return 0;
}
