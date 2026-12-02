import { resolve } from 'node:path';
import type { GitRunOptions, GitRunResult, GitRunner } from './verse/git-ops.js';

const pending = new WeakMap<GitRunner, Map<string, Promise<GitRunResult>>>();

/** Share identical fetches within this process, only until they settle.
 * Keep refspecs, flags and limits in the key: the same remote alone does not
 * promise the same refs. Keep worktrees separate (their config can differ).
 * No completed result is cached; the next caller must refresh its evidence.
 */
export function coalescedGitFetch(run: GitRunner, args: readonly string[], options: GitRunOptions): Promise<GitRunResult> {
  let flights = pending.get(run);
  if (!flights) { flights = new Map(); pending.set(run, flights); }
  const argv = [...args];
  const opts = { ...options };
  const key = JSON.stringify([resolve(opts.cwd), argv, opts.timeoutMs, opts.maxStdoutBytes]);
  const existing = flights.get(key);
  if (existing) return existing;
  // Defer invocation so even a synchronous runner throw releases the entry.
  const flight = Promise.resolve().then(() => run('git', argv, opts)).finally(() => { flights.delete(key); });
  flights.set(key, flight);
  return flight;
}
