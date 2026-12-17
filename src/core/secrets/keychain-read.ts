/**
 * The one way Phantom code reads a macOS Keychain secret.
 *
 * WHY: every direct `security find-generic-password -w` against an item whose
 * access list does not name /usr/bin/security raises a SecurityAgent password
 * dialog on the owner's screen. Callers that poll (the daemon every five
 * minutes, the pool-balance reader every twenty) turned one bad item into an
 * endless stream of dialogs, and a requester killed mid-prompt orphans the
 * dialog so it freezes on screen.
 *
 * What this reader guarantees:
 *   - metadata probe first (`find-generic-password` without -w never prompts): an
 *     absent item is never read;
 *   - a persistent circuit breaker per (service, account): after a denied or
 *     timed-out read it stays closed for 30 min, doubling to 24 h, across
 *     processes, so a bad item costs at most a few dialogs a day, not one per tick;
 *   - the reader owns its child: it runs in its own process group, a timeout
 *     kills the whole group, and an orphaned SecurityAgent dialog the timed-out
 *     read raised is dismissed, so no dialog outlives its requester;
 *   - single flight per key in process and a short cross-process lock, so two
 *     pollers never raise two dialogs for one item;
 *   - the value is returned to the caller only: never logged, never written
 *     to the breaker state, never put in an error.
 *
 * Nothing else in this repository may call `security find-generic-password`
 * with -w; test/no-direct-keychain-reads.test.ts enforces it. The Phantom
 * Secrets CLI (`phantom exec`) is the preferred reader for project secrets;
 * this module covers the few ashlr-owned Keychain items that are not.
 */
import { spawn } from 'node:child_process';
import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface KeychainTarget {
  service: string;
  account?: string;
}

export type KeychainReadFailure =
  | 'unsupported' | 'invalid' | 'absent' | 'backoff' | 'busy' | 'denied' | 'timeout';

export type KeychainReadResult =
  | { ok: true; value: string }
  | { ok: false; reason: KeychainReadFailure };

export interface SecurityRun {
  code: number | null;
  stdout: string;
  timedOut: boolean;
}

export interface KeychainReadDeps {
  platform?: NodeJS.Platform;
  now?: () => number;
  /** Runs /usr/bin/security with argv; must kill its whole process group on timeout. */
  run?: (args: string[], timeoutMs: number) => Promise<SecurityRun>;
  /** Dismisses a dialog orphaned by a timed-out read. */
  dismissDialog?: () => Promise<void>;
  stateDir?: string;
}

const SECURITY = '/usr/bin/security';
const READ_TIMEOUT_MS = 4_000;
const PROBE_TIMEOUT_MS = 3_000;
const MAX_OUTPUT = 16 * 1024;
const BASE_BACKOFF_MS = 30 * 60_000;
const MAX_BACKOFF_MS = 24 * 3_600_000;
const ABSENT_RECHECK_MS = 10 * 60_000;
const LOCK_STALE_MS = 15_000;
const NAME_OK = /^[A-Za-z0-9._:@/-]{1,128}$/;

const inflight = new Map<string, Promise<KeychainReadResult>>();

interface Breaker { failures: number; until: number }
type BreakerState = Record<string, Breaker>;

function stateDirOf(deps: KeychainReadDeps): string {
  return deps.stateDir ?? process.env['ASHLR_KEYCHAIN_STATE_DIR'] ?? join(homedir(), '.ashlr', 'state');
}

function keyOf(target: KeychainTarget): string {
  return target.service + '\u0000' + (target.account ?? '');
}

export function backoffMs(failures: number): number {
  return Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** Math.max(0, failures - 1));
}

async function loadState(dir: string): Promise<BreakerState> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(dir, 'keychain-read-breaker.json'), 'utf8'));
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as BreakerState) : {};
  } catch {
    return {};
  }
}

async function saveState(dir: string, state: BreakerState): Promise<void> {
  if (process.env['ASHLR_KEYCHAIN_NO_PERSIST'] === '1') return;
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, 'keychain-read-breaker.json');
    const tmp = file + '.' + process.pid + '.tmp';
    await writeFile(tmp, JSON.stringify(state), { mode: 0o600 });
    await rename(tmp, file);
  } catch {
    /* breaker state is best effort; the in-process single flight still holds */
  }
}

async function acquireLock(dir: string, now: number): Promise<(() => Promise<void>) | null> {
  const path = join(dir, 'keychain-read.lock');
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const handle = await open(path, 'wx', 0o600);
        await handle.close();
        return async () => { await rm(path, { force: true }); };
      } catch {
        const age = now - (await stat(path).then(s => s.mtimeMs, () => now));
        if (age < LOCK_STALE_MS) return null;
        await rm(path, { force: true });
      }
    }
  } catch {
    /* fall through: no lock means do not read */
  }
  return null;
}

/** Production runner: own process group, bounded output, group kill on timeout. */
export const defaultSecurityRun = (args: string[], timeoutMs: number): Promise<SecurityRun> =>
  new Promise(resolve => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    let timedOut = false;
    const child = (() => {
      try {
        return spawn(SECURITY, args, {
          detached: true,
          env: { PATH: '/usr/bin:/bin', HOME: process.env['HOME'] ?? '' },
          stdio: ['ignore', 'pipe', 'ignore'],
        });
      } catch {
        return null;
      }
    })();
    if (child === null || child.pid === undefined) { resolve({ code: null, stdout: '', timedOut: false }); return; }
    const pid = child.pid;
    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(chunks).toString('utf8'), timedOut });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* gone */ } }
      finish(null);
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on('data', (chunk: Buffer) => {
      if (bytes >= MAX_OUTPUT) return;
      chunks.push(chunk.subarray(0, MAX_OUTPUT - bytes));
      bytes += chunk.length;
    });
    child.on('error', () => finish(null));
    child.on('close', code => finish(code));
  });

/** Dismiss the SecurityAgent dialog a timed-out read left behind (best effort). */
export const defaultDismissDialog = (): Promise<void> =>
  new Promise(resolve => {
    try {
      const child = spawn('/usr/bin/pkill', ['-x', 'SecurityAgent'], { stdio: 'ignore' });
      child.on('error', () => resolve());
      child.on('close', () => resolve());
    } catch {
      resolve();
    }
  });

async function readOnce(target: KeychainTarget, deps: KeychainReadDeps): Promise<KeychainReadResult> {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'darwin') return { ok: false, reason: 'unsupported' };
  if (!NAME_OK.test(target.service) || (target.account !== undefined && !NAME_OK.test(target.account))) {
    return { ok: false, reason: 'invalid' };
  }
  const now = deps.now ?? Date.now;
  const run = deps.run ?? defaultSecurityRun;
  const dir = stateDirOf(deps);
  const key = keyOf(target);

  // An injected runner without a state dir is a test double: keep state in memory.
  const persist = deps.run === undefined || deps.stateDir !== undefined;
  // Cheap pre-check: an open breaker answers without contending for the lock.
  const snapshot = persist ? await loadState(dir) : {};
  if ((snapshot[key]?.until ?? 0) > now()) return { ok: false, reason: 'backoff' };

  const release = persist ? await acquireLock(dir, now()) : async (): Promise<void> => {};
  if (release === null) return { ok: false, reason: 'busy' };
  try {
    // Re-read under the lock: another process may have tripped this item (or
    // another one) since the snapshot. Acting on the snapshot would raise a
    // second dialog for an item that just failed, and saving it would drop the
    // other process's breaker entries.
    const state = persist ? await loadState(dir) : snapshot;
    const open = state[key];
    if (open !== undefined && open.until > now()) return { ok: false, reason: 'backoff' };
    const selector = ['-s', target.service, ...(target.account === undefined ? [] : ['-a', target.account])];
    // Attributes only: never prompts. An absent item is never read.
    const probe = await run(['find-generic-password', ...selector], PROBE_TIMEOUT_MS);
    if (probe.timedOut) return trip(dir, state, key, now(), 'timeout');
    if (probe.code !== 0) {
      state[key] = { failures: open?.failures ?? 0, until: now() + ABSENT_RECHECK_MS };
      await saveState(dir, state);
      return { ok: false, reason: 'absent' };
    }
    const read = await run(['find-generic-password', ...selector, '-w'], READ_TIMEOUT_MS);
    if (read.timedOut) {
      await (deps.dismissDialog ?? defaultDismissDialog)();
      return trip(dir, state, key, now(), 'timeout');
    }
    const value = read.stdout.replace(/\r?\n$/, '');
    if (read.code !== 0 || value.length === 0) return trip(dir, state, key, now(), 'denied');
    if (open !== undefined) {
      delete state[key];
      await saveState(dir, state);
    }
    return { ok: true, value };
  } finally {
    await release();
  }
}

async function trip(
  dir: string, state: BreakerState, key: string, now: number, reason: 'denied' | 'timeout',
): Promise<KeychainReadResult> {
  const failures = (state[key]?.failures ?? 0) + 1;
  state[key] = { failures, until: now + backoffMs(failures) };
  await saveState(dir, state);
  return { ok: false, reason };
}

/** Read a Keychain secret. Never throws, never prompts twice for one bad item. */
export function readKeychainSecret(
  target: KeychainTarget,
  deps: KeychainReadDeps = {},
): Promise<KeychainReadResult> {
  const key = keyOf(target);
  const existing = inflight.get(key);
  if (existing !== undefined) return existing;
  const pending = readOnce(target, deps)
    .catch((): KeychainReadResult => ({ ok: false, reason: 'denied' }))
    .finally(() => { inflight.delete(key); });
  inflight.set(key, pending);
  return pending;
}
