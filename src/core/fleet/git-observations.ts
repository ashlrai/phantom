import { appendFileSync, mkdirSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';

type Operation = 'worktree_add' | 'worktree_remove' | 'fetch' | 'push';

/** Default fleet jobs ledger, shared by local Git observers and latency readers.
 * Resolves the runs root the same way as `runsRoot`: an absolute `ASHLR_RUNS_DIR`, otherwise `~/.ashlr-runs`. */
export function jobsLedgerPath(): string {
  const override = process.env.ASHLR_RUNS_DIR;
  const runsDir = override && isAbsolute(override) ? override : join(homedir(), '.ashlr-runs');
  return join(runsDir, 'metrics', 'jobs.jsonl');
}

export function recordGitOperation(lane: string, operation: Operation | undefined, elapsed_ms: number, ts: string, indexLocked: boolean, repo?: string): void {
  if (!operation && !indexLocked) return;
  try {
    const path = jobsLedgerPath();
    // `repo` is the repository folder name only, never a full path; omitted when unknown.
    const base = { event: 'git_operation', machine: hostname(), lane, ts, ...(repo ? { repo } : {}) };
    const rows = [];
    if (operation) rows.push({ ...base, operation, elapsed_ms, ...(
      operation === 'fetch' || operation === 'push' ? { retries: 0 } : {}) });
    // The diagnostic proves failure, not how much time Git spent on the lock.
    if (indexLocked) rows.push({ ...base, operation: 'index.lock', failed: true });
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    appendFileSync(path, rows.map(row => JSON.stringify(row) + '\n').join(''), { mode: 0o600 });
  } catch { /* telemetry must not affect Git */ }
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
  return (stderr?: string | Buffer | null) => recordGitOperation(lane, operation, Math.round(performance.now() - start),
    new Date().toISOString(), /\bindex\.lock\b/.test(typeof stderr === 'string' || Buffer.isBuffer(stderr) ? stderr.toString() : ''),
    dir ? basename(dir.replace(/[\\/]+$/, '')) || undefined : undefined);
}

export function observeGitSync<T>(lane: string, args: readonly string[], run: () => T, cwd?: string): T {
  const finish = observeGit(lane, args, cwd);
  try {
    const result = run();
    finish();
    return result;
  } catch (error) {
    finish((error as { stderr?: string | Buffer } | null)?.stderr);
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
    finish((error as { stderr?: string | Buffer } | null)?.stderr);
    throw error;
  }
}
