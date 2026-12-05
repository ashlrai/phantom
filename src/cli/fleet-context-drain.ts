import { isAbsolute } from 'node:path';
import type { ContextWorkerIO } from '../core/fleet/context-worker-run.js';
import type { BusInboxOptions } from '../core/fleet/bus-inbox.js';
import { defaultContextReplySpoolDir } from '../core/fleet/context-reply-spool.js';
import { drainContextReplySpool, DRAIN_MAX_LIMIT } from '../core/fleet/context-spool-drain.js';
import { sanitizePublicJson } from '../core/util/public-json.js';

const usage = 'Usage: ashlr fleet context-drain [--spool-dir <absolute-directory>] --json [--apply] [--limit <1..64>] [--after-record <reply-[0-9a-f]{32}.json>]';
const AFTER_RECORD_PATTERN = /^reply-[0-9a-f]{32}\.json$/;

/** Preview or republish pending context-reply spool records. Apply only calls
 * the existing per-record delivery path — it never executes argv or reruns a
 * worker. Output is counts and hashed record names only. */
export async function cmdFleetContextDrain(args: string[], io: ContextWorkerIO = {}, bus: BusInboxOptions = {}): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) {
    (io.stdout ?? process.stdout).write(`${usage}\nDefault previews the bounded batch; --apply republishes each selected record through the existing spool delivery (workers are never rerun). --after-record resumes the sweep after the named record; report.nextRecord is the resume cursor (null at end of sweep). --spool-dir defaults to the shared private context-replies directory under the bus root that agents bus status reads. Exit: 0 complete, 1 incomplete/retryable, 2 invalid or refused.\n`);
    return 0;
  }
  const invalid = (): number => { (io.stderr ?? process.stderr).write(`${usage}\n`); return 2; };
  const values = new Map<string, string>();
  let json = false, apply = false;
  for (let i = 0; i < args.length; i++) {
    const key = args[i]!;
    if (key === '--json' && !json) { json = true; continue; }
    if (key === '--apply' && !apply) { apply = true; continue; }
    if (!['--spool-dir', '--limit', '--after-record'].includes(key) || values.has(key)) return invalid();
    const value = args[++i];
    if (!value || value.startsWith('--') || value.includes('\0')) return invalid();
    values.set(key, value);
  }
  // --spool-dir is optional: omitted, the drain sweeps the shared private
  // context-replies directory under the bus root that agents bus status and
  // the default-configured deliver/handoff-reply verbs use.
  const spoolDir = values.get('--spool-dir') ?? defaultContextReplySpoolDir(bus.root);
  const limitText = values.get('--limit');
  const limit = limitText === undefined ? undefined : Number(limitText);
  const afterRecord = values.get('--after-record');
  if (!json || !isAbsolute(spoolDir) ||
    (limit !== undefined && (!/^\d+$/.test(limitText!) || !Number.isSafeInteger(limit) || limit < 1 || limit > DRAIN_MAX_LIMIT)) ||
    (afterRecord !== undefined && !AFTER_RECORD_PATTERN.test(afterRecord))) {
    return invalid();
  }
  const report = drainContextReplySpool({ spoolDir, apply, limit, afterRecord }, bus);
  try { (io.stdout ?? process.stdout).write(`${JSON.stringify(sanitizePublicJson(report))}\n`); }
  catch { return 1; }
  return report.exitCode;
}
