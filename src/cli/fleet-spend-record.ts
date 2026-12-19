/** phm fleet spend-record: append one measured coding-pool spend row to an explicit local ledger. */
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { Readable } from 'node:stream';
import { parseSpendDecision, type SpendDecision } from '../core/providers/coding-cli/ledger.js';
import {
  appendSpendDecision,
  canonicalSpendLine,
  checkSpendLedgerTarget,
  SPEND_ROW_MAX_BYTES,
  SpendLedgerAppendError,
} from '../core/providers/coding-cli/ledger-append.js';

export const FLEET_SPEND_RECORD_SCHEMA = 'fleet.spend-record.v1';

const USAGE = `Usage: phm fleet spend-record --file <absolute-existing-jsonl-path> (--row-file <absolute-json-file-path> | --row-stdin [--stdin-timeout-ms <positive safe integer>]) [--apply] [--json]
Append one recorded coding-pool spend decision (a single JSON object) to an existing local JSONL ledger.
Preview is the default and writes nothing. --apply appends exactly the normalized row as one line.
--stdin-timeout-ms bounds the whole standard-input read; expiry refuses the row and writes nothing.
Refused without writing: relative paths, missing or non-regular or symlink targets, unterminated ledgers,
ledgers at the read ceiling, row inputs over ${SPEND_ROW_MAX_BYTES} bytes, and any row the source parser rejects.
Nothing is created, no parent directory is made and no home directory is scanned. Null quota and cost stay null.
Recording is a measured assertion only: not provider verification, live balance evidence, dispatch authorization,
or a VERIFIED work claim. No network call, no reweighting, no routing change.
Receipt output never includes account identifiers, row contents or raw errors. Exit 0 on preview or applied, 2 on refusal or bad usage.`;

const NOTE = 'Recorded assertion only: not provider verification, balance evidence, dispatch authorization or a VERIFIED claim.';

/** Read a bounded, explicit, non-symlink regular row file; the caller validates its contents. */
function readRowFile(file: string): string {
  if (!isAbsolute(file)) throw new SpendLedgerAppendError('row file path must be absolute');
  const noFollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | noFollow | constants.O_NONBLOCK);
  } catch {
    throw new SpendLedgerAppendError('row file is missing, unreadable, or a symlink');
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new SpendLedgerAppendError('row file is not a regular file');
    if (st.size > SPEND_ROW_MAX_BYTES) throw new SpendLedgerAppendError('row file exceeds the row ceiling');
    // Read one byte past the ceiling so a file that grows during the read is still refused.
    const buf = Buffer.alloc(SPEND_ROW_MAX_BYTES + 1);
    let n = 0;
    while (n < buf.length) {
      const got = readSync(fd, buf, n, buf.length - n, n);
      if (got === 0) break;
      n += got;
    }
    if (n > SPEND_ROW_MAX_BYTES) throw new SpendLedgerAppendError('row file exceeds the row ceiling');
    return buf.subarray(0, n).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

const STDIN_READ_ERROR = 'standard input could not be read';
const STDIN_TIMEOUT_ERROR = 'standard input exceeded the input deadline';
const MAX_TIMER_MS = 2_147_483_647;

function armInputDeadline(timeoutMs: number, onTimeout: () => void): () => void {
  let remaining = timeoutMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = (): void => {
    const wait = Math.min(remaining, MAX_TIMER_MS);
    timer = setTimeout(() => {
      remaining -= wait;
      if (remaining > 0) arm();
      else onTimeout();
    }, wait);
  };
  arm();
  return () => { if (timer !== undefined) clearTimeout(timer); };
}

function eventedInput(input: NodeJS.ReadableStream): NodeJS.ReadableStream {
  if (typeof input.on === 'function' && typeof input.once === 'function' && typeof input.removeListener === 'function'
    && typeof input.pause === 'function' && typeof input.resume === 'function') return input;
  // NodeJS.ReadableStream is already AsyncIterable<string | Buffer>, and a
  // Readable is a NodeJS.ReadableStream, so neither side needs a cast.
  return Readable.from(input);
}

function bestEffort(action: () => void): void {
  try { action(); } catch { return; }
}

function destroyInput(input: NodeJS.ReadableStream): void {
  const destroy = (input as { destroy?: unknown }).destroy;
  if (typeof destroy === 'function') bestEffort(() => destroy.call(input));
}

/** Read at most one bounded row from a noninteractive stream. */
async function readRowStdin(input: NodeJS.ReadableStream, stdinTimeoutMs?: number): Promise<string> {
  if ('isTTY' in input && input.isTTY) throw new SpendLedgerAppendError('standard input must not be interactive');
  let stream: NodeJS.ReadableStream;
  try {
    stream = eventedInput(input);
  } catch {
    throw new SpendLedgerAppendError(STDIN_READ_ERROR);
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    let disarmDeadline: (() => void) | undefined;
    const finish = (error?: SpendLedgerAppendError): void => {
      if (settled) return;
      settled = true;
      stream.removeListener('data', onData);
      stream.removeListener('end', onEnd);
      stream.removeListener('error', onError);
      stream.removeListener('close', onClose);
      disarmDeadline?.();
      bestEffort(() => stream.pause());
      if (error) {
        destroyInput(stream);
        reject(error);
      } else {
        resolve(Buffer.concat(chunks, size).toString('utf8'));
      }
    };
    const onData = (chunk: Buffer | string): void => {
      if (settled) return;
      let bytes: Buffer;
      try {
        bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      } catch {
        finish(new SpendLedgerAppendError(STDIN_READ_ERROR));
        return;
      }
      size += bytes.length;
      if (size > SPEND_ROW_MAX_BYTES) {
        finish(new SpendLedgerAppendError(STDIN_READ_ERROR));
        return;
      }
      chunks.push(bytes);
    };
    const onEnd = (): void => finish();
    const onError = (): void => finish(new SpendLedgerAppendError(STDIN_READ_ERROR));
    const onClose = (): void => finish(new SpendLedgerAppendError(STDIN_READ_ERROR));
    const onTimeout = (): void => finish(new SpendLedgerAppendError(STDIN_TIMEOUT_ERROR));
    stream.on('data', onData);
    stream.once('end', onEnd);
    stream.once('error', onError);
    stream.once('close', onClose);
    if (stdinTimeoutMs !== undefined) disarmDeadline = armInputDeadline(stdinTimeoutMs, onTimeout);
    try { stream.resume(); } catch { finish(new SpendLedgerAppendError(STDIN_READ_ERROR)); }
  });
}

/** Parse the row file as one JSON object through the source parser; null means refused. */
export function decodeSpendRow(text: string): SpendDecision {
  const row = parseSpendDecision(text.trim());
  if (!row) throw new SpendLedgerAppendError('row file does not hold a valid spend decision');
  return row;
}

export function buildSpendRecordReceipt(status: 'preview' | 'applied', bytes: number) {
  return {
    schema: FLEET_SPEND_RECORD_SCHEMA,
    status,
    appended: status === 'applied',
    bytes,
    note: NOTE,
  };
}

export async function cmdFleetSpendRecord(args: string[], input: NodeJS.ReadableStream = process.stdin): Promise<number> {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) { console.log(USAGE); return 0; }
  let file: string | undefined;
  let rowFile: string | undefined;
  let rowStdin = false;
  let stdinTimeoutText: string | undefined;
  let apply = false;
  let seenJson = false;
  const json = args.includes('--json');
  const refuseUsage = (): number => {
    if (json) console.log(JSON.stringify({ schema: FLEET_SPEND_RECORD_SCHEMA, status: 'refused', appended: false, error: 'Invalid arguments. See fleet spend-record --help.' }));
    else console.error(USAGE);
    return 2;
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--json' && !seenJson) seenJson = true;
    else if (a === '--apply' && !apply) apply = true;
    else if (a === '--file' && file === undefined && args[i + 1] !== undefined) file = args[++i];
    else if (a.startsWith('--file=') && file === undefined) file = a.slice('--file='.length);
    else if (a === '--row-stdin' && !rowStdin) rowStdin = true;
    else if (a === '--stdin-timeout-ms' && stdinTimeoutText === undefined && args[i + 1] !== undefined) stdinTimeoutText = args[++i];
    else if (a === '--row-file' && rowFile === undefined && args[i + 1] !== undefined) rowFile = args[++i];
    else if (a.startsWith('--row-file=') && rowFile === undefined) rowFile = a.slice('--row-file='.length);
    else return refuseUsage();
  }
  let stdinTimeoutMs: number | undefined;
  if (stdinTimeoutText !== undefined) {
    const parsed = Number(stdinTimeoutText);
    if (!/^\d+$/.test(stdinTimeoutText) || !Number.isSafeInteger(parsed) || parsed <= 0) return refuseUsage();
    stdinTimeoutMs = parsed;
  }
  if (!file || !isAbsolute(file) || (rowStdin === (rowFile !== undefined)) || (rowFile !== undefined && !isAbsolute(rowFile))
    || (stdinTimeoutMs !== undefined && !rowStdin)) return refuseUsage();
  try {
    if (rowStdin) checkSpendLedgerTarget(file, 0);
    const row = decodeSpendRow(rowStdin ? await readRowStdin(input, stdinTimeoutMs) : readRowFile(rowFile!));
    const lineBytes = Buffer.byteLength(canonicalSpendLine(row), 'utf8');
    let bytes = lineBytes;
    if (apply) bytes = appendSpendDecision(file, row).bytes;
    else checkSpendLedgerTarget(file, lineBytes);
    const receipt = buildSpendRecordReceipt(apply ? 'applied' : 'preview', bytes);
    if (json) console.log(JSON.stringify(receipt));
    else console.log(`Spend record ${receipt.status}: ${bytes} bytes${apply ? ' appended' : ' (nothing written; pass --apply to append)'}. ${NOTE}`);
    return 0;
  } catch (error) {
    const message = error instanceof SpendLedgerAppendError ? error.message : 'Spend record refused: the target could not be written.';
    if (json) console.log(JSON.stringify({ schema: FLEET_SPEND_RECORD_SCHEMA, status: 'refused', appended: false, error: message }));
    else console.error(message);
    return 2;
  }
}
