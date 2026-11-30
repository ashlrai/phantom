import { homedir } from 'node:os';
import { join } from 'node:path';
import { closeSync, constants, fstatSync, openSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { readFollowCheckpoint, writeFollowCheckpointWithRoot, normalizeRoot } from '../core/fleet/apps-follow-checkpoint.js';
import { readAppsRecoveryHistory } from '../core/fleet/apps-recovery-history.js';

const usage = 'Usage: ashlr fleet apps-follow --duration-ms <1..300000> [--root <dir>] [--after <cursor> | --checkpoint <path>] [--invocation-id <uuid>] [--until-summary] [--interval-ms <100..60000>] [--max-events <1..1000>] [--stop-file <path>] --jsonl';
type Deps = {
  reader?: typeof readAppsRecoveryHistory;
  emit?: (line: string) => void | Promise<void>;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
};

function stdoutLine(line: string, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const fail = (error: Error): void => { cleanup(); reject(error); };
    const cleanup = (): void => { process.stdout.off('error', fail); signal.removeEventListener('abort', cleanup); };
    process.stdout.once('error', fail);
    signal.addEventListener('abort', cleanup, { once: true });
    try {
      process.stdout.write(line + '\n', error => {
        if (error) reject(error); else resolve();
        // A stream can emit its error after invoking the write callback.
        setImmediate(cleanup);
      });
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}

export async function cmdFleetAppsFollow(args: string[], deps: Deps = {}): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) { console.log(usage); return 0; }
  const invalid = (): number => { console.error(`error: invalid fleet apps-follow arguments\n${usage}`); return 2; };
  let root = process.env.ASHLR_RUNS_DIR ?? join(homedir(), '.ashlr-runs');
  let explicitRoot = false, after = 0, duration = 0, interval = 1000, maxEvents = 1000, invocationId: string | undefined, checkpoint: string | undefined, stopFile: string | undefined;
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!['--root', '--after', '--checkpoint', '--duration-ms', '--interval-ms', '--max-events', '--invocation-id', '--until-summary', '--stop-file', '--jsonl'].includes(arg) || seen.has(arg)) return invalid();
    seen.add(arg);
    if (arg === '--jsonl' || arg === '--until-summary') continue;
    const value = args[++i]!;
    if (!value || value.startsWith('-')) return invalid();
    if (arg === '--root') { root = value; explicitRoot = true; }
    else if (arg === '--checkpoint') checkpoint = value;
    else if (arg === '--stop-file') stopFile = value;
    else if (arg === '--invocation-id') {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) return invalid();
      invocationId = value;
    } else {
      if (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(Number(value))) return invalid();
      const n = Number(value);
      if (arg === '--after') after = n;
      else if (arg === '--duration-ms') { if (n < 1 || n > 300000) return invalid(); duration = n; }
      else if (arg === '--interval-ms') { if (n < 100 || n > 60000) return invalid(); interval = n; }
      else { if (n < 1 || n > 1000) return invalid(); maxEvents = n; }
    }
  }
  if (!duration || !seen.has('--jsonl') || (seen.has('--until-summary') && !invocationId) || (checkpoint && seen.has('--after'))) return invalid();
  if (checkpoint) {
    const normalized = normalizeRoot(root);
    if (explicitRoot) {
      try { after = readFollowCheckpoint(checkpoint, invocationId, normalized); }
      catch (err) {
        const msg = (err as Error).message;
        if (msg === 'root does not match checkpoint' || msg === 'checkpoint requires migration to root-scoped format') {
          console.error(`error: ${msg}`);
        } else {
          console.error('error: unable to read or validate checkpoint');
        }
        return 2;
      }
    } else {
      try { after = readFollowCheckpoint(checkpoint, invocationId); }
      catch { console.error('error: unable to read or validate checkpoint'); return 2; }
    }
  }
  const reader = deps.reader ?? readAppsRecoveryHistory, now = deps.now ?? (() => performance.now());
  const sleep = deps.sleep ?? (async (ms, signal) => { await delay(ms, undefined, { signal }); });
  const deadline = now() + duration;
  // Use the existing invocation deadline for each pending write, including the summary.
  const deliver = async (line: string, summary = false): Promise<boolean> => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort: (() => void) | undefined;
    let settled = false;
    try {
      const stopped = new Promise<false>(resolve => {
        timer = setTimeout(() => resolve(false), deps.signal?.aborted ? 0 : Math.max(0, deadline - now()));
        if (!summary && deps.signal) {
          abort = () => resolve(false);
          deps.signal.addEventListener('abort', abort, { once: true });
          if (deps.signal.aborted) abort();
        }
      });
      return await Promise.race([Promise.resolve().then(() => deps.emit ? deps.emit(line) : stdoutLine(line, controller.signal)).then(() => { settled = true; return true; }, () => { settled = true; return false; }), stopped]);
    } finally {
      if (!settled) controller.abort();
      if (timer !== undefined) clearTimeout(timer);
      if (abort) deps.signal?.removeEventListener('abort', abort);
    }
  };
  let delivered = 0, outcome: unknown, skipped: number | undefined;
  let reason: 'deadline' | 'event_limit' | 'cancelled' | 'unavailable' | 'invalid_cursor' | 'invocation_finished' | 'stopped';
  const checkStop = (): boolean => {
    if (!stopFile) return false;
    let fd: number | undefined;
    try {
      // Opening checks readability without reading an unbounded stop-file body.
      fd = openSync(stopFile, constants.O_RDONLY | constants.O_NONBLOCK);
      if (!fstatSync(fd).isFile()) throw new Error('invalid stop file');
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      console.error('error: unable to check stop-file');
      return true;
    } finally { if (fd !== undefined) closeSync(fd); }
  };
  for (;;) {
    if (checkStop()) { reason = 'stopped'; break; }
    if (deps.signal?.aborted) { reason = 'cancelled'; break; }
    if (now() >= deadline) { reason = 'deadline'; break; }
    // normalizeRoot is a checkpoint-comparison fold, not a filesystem path:
    // its lowercasing must never reach the reader on a case-sensitive host.
    const page = reader(root, after, Math.min(100, maxEvents - delivered), invocationId);
    if (page.availability !== 'available') { reason = page.availability === 'invalid-cursor' ? 'invalid_cursor' : 'unavailable'; break; }
    // Whole-store damaged-row count the page scan proved — the summary
    // reports the last verified value, never a per-page sum.
    if (page.skipped !== undefined) skipped = page.skipped;
    let finished = false;
    for (const event of page.events) {
      if (!await deliver(JSON.stringify({ type: 'event', event }))) {
        console.error('error: unable to deliver event'); return 1;
      }
      delivered++;
      if (seen.has('--until-summary') && typeof event.invocationId === 'string' && event.invocationId.toLowerCase() === invocationId?.toLowerCase() && event.kind === 'apps-watch.summary.v1') {
        after = event.cursor as number; outcome = event.outcome; finished = true; break;
      }
    }
    if (!finished) after = page.nextCursor;
    if (checkpoint) {
      try {
        const normalized = normalizeRoot(root);
        writeFollowCheckpointWithRoot(checkpoint, after, invocationId, normalized);
      } catch { console.error('error: unable to write checkpoint'); }
    }
    if (finished) { reason = 'invocation_finished'; break; }
    if (delivered >= maxEvents) { reason = 'event_limit'; break; }
    if (page.hasMore) continue;
    if (checkStop()) { reason = 'stopped'; break; }
    if (deps.signal?.aborted) { reason = 'cancelled'; break; }
    const remaining = deadline - now();
    if (remaining <= 0) { reason = 'deadline'; break; }
    try { await sleep(Math.min(interval, stopFile ? 250 : Infinity, remaining), deps.signal); }
    catch (error) { if (!deps.signal?.aborted) throw error; }
  }
  if (!await deliver(JSON.stringify({ type: 'summary', reason, delivered, nextCursor: after,
    ...(skipped === undefined ? {} : { skipped }),
    ...(reason === 'invocation_finished' ? { outcome } : {}) }), true)) {
    console.error('error: unable to deliver summary'); return 1;
  }
  return reason === 'invalid_cursor' ? 2 : reason === 'unavailable' || reason === 'stopped' || outcome === 'failed' ? 1 : 0;
}
