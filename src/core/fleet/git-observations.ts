import { appendFileSync, mkdirSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';

type Operation = 'worktree_add' | 'worktree_remove' | 'fetch' | 'push';
interface GitObservationOutcome {
  stderr?: string | Buffer | null;
  timedOut?: boolean;
  retries?: number | null;
}

/** Default fleet jobs ledger, shared by local Git observers and latency readers.
 * Resolves the runs root the same way as `runsRoot`: an absolute `ASHLR_RUNS_DIR`, otherwise `~/.ashlr-runs`. */
export function jobsLedgerPath(): string {
  const override = process.env.ASHLR_RUNS_DIR;
  const runsDir = override && isAbsolute(override) ? override : join(homedir(), '.ashlr-runs');
  return join(runsDir, 'metrics', 'jobs.jsonl');
}

export function recordGitOperation(
  lane: string,
  operation: Operation | undefined,
  elapsed_ms: number,
  ts: string,
  indexLocked: boolean,
  repo?: string,
  options: GitObservationOutcome = {},
): void {
  if (!operation && !indexLocked) return;
  try {
    const path = jobsLedgerPath();
    // `repo` is the repository folder name only, never a full path; omitted when unknown.
    const base = { event: 'git_operation', machine: hostname(), lane, ts, ...(repo ? { repo } : {}) };
    const rows = [];
    const timedOut = options.timedOut === true;
    const retries = typeof options.retries === 'number' && Number.isSafeInteger(options.retries) && options.retries >= 0 ? options.retries : 0;
    if (operation) rows.push({ ...base, operation, elapsed_ms, ...(timedOut ? { timed_out: true } : {}), ...(
      operation === 'fetch' || operation === 'push' ? { retries } : {}) });
    // The diagnostic proves failure, not how much time Git spent on the lock.
    if (indexLocked) rows.push({ ...base, operation: 'index.lock', failed: true });
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    appendFileSync(path, rows.map(row => JSON.stringify(row) + '\n').join(''), { mode: 0o600 });
  } catch { /* telemetry must not affect Git */ }
}

function observationOutcome(input?: string | Buffer | null | GitObservationOutcome): { stderr: string | Buffer | null; timedOut: boolean; retries: number | null } {
  if (typeof input === 'string' || Buffer.isBuffer(input) || input === null || input === undefined) return {
    stderr: input ?? null,
    timedOut: false,
    retries: null,
  };
  return {
    stderr: input.stderr ?? null,
    timedOut: input.timedOut === true,
    retries: typeof input.retries === 'number' ? input.retries : null,
  };
}

function errorTimedOut(error: unknown): boolean {
  const candidate = error as { timedOut?: unknown; killed?: unknown; signal?: unknown; code?: unknown } | null;
  return candidate?.timedOut === true || candidate?.killed === true || candidate?.signal === 'SIGTERM' || candidate?.code === 'ETIMEDOUT';
}

export function observeGit(lane: string, args: readonly string[], cwd?: string) {
  let i = 0, dir = cwd;
  while (args[i]?.startsWith('-')) {
    if (args[i] === '-C' && args[i + 1]) dir = args[i + 1];
    i += args[i] === '-c' || args[i] === '-C' || args[i] === '--git-dir' || args[i] === '--work-tree' ? 2 : 1;
  }
  const verb = args[i], sub = args[i + 1];
  const operation = verb === 'fetch' || verb === 'push' ? verb
    : verb === 'worktree' && (sub === 'add' || sub === 'remove') ? `worktree_${sub}` as const : undefined;
  const start = performance.now();
  return (input?: string | Buffer | null | GitObservationOutcome) => {
    const outcome = observationOutcome(input);
    const stderr = typeof outcome.stderr === 'string' || Buffer.isBuffer(outcome.stderr) ? outcome.stderr.toString() : '';
    recordGitOperation(lane, operation, Math.round(performance.now() - start),
      new Date().toISOString(), /\bindex\.lock\b/.test(stderr),
      dir ? basename(dir.replace(/[\\/]+$/, '')) || undefined : undefined,
      outcome);
  };
}

export function observeGitSync<T>(lane: string, args: readonly string[], run: () => T, cwd?: string): T {
  const finish = observeGit(lane, args, cwd);
  try {
    const result = run();
    finish();
    return result;
  } catch (error) {
    finish({ stderr: (error as { stderr?: string | Buffer } | null)?.stderr, timedOut: errorTimedOut(error) });
    throw error;
  }
}

export async function observeGitAsync<T>(lane: string, args: readonly string[], run: () => Promise<T>, cwd?: string): Promise<T> {
  const finish = observeGit(lane, args, cwd);
  try {
    const result = await run();
    finish();
    return result;
  } catch (error) {
    finish({ stderr: (error as { stderr?: string | Buffer } | null)?.stderr, timedOut: errorTimedOut(error) });
    throw error;
  }
}
