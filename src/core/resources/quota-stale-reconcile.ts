/**
 * Supported reconcile for a stale quota-collector pending marker.
 *
 * The desktop installer refuses ("collector-pending") while
 * .resource-quota-refresh-pending.json exists. A marker whose owner process is
 * gone and which has no collector lock beside it is stale. This moves it aside
 * (never deletes it) so it can be restored.
 */
import { lstatSync, readFileSync, renameSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

export interface ReconcileResult {
  state: 'none' | 'stale' | 'live' | 'unknown' | 'moved';
  reason: string;
  pendingPath: string;
  movedTo?: string;
  ownerPid?: number;
}

function alive(pid: number): boolean | null {
  try { process.kill(pid, 0); return true; }
  catch (e) { const code = (e as NodeJS.ErrnoException).code; return code === 'ESRCH' ? false : code === 'EPERM' ? true : null; }
}

export function quotaLedgerRoot(home = homedir()): string {
  return join(home, '.ashlr', 'account-connections', 'ledger');
}

export function reconcileStaleQuotaPending(opts: { apply?: boolean; root?: string; now?: Date } = {}): ReconcileResult {
  const root = opts.root ?? quotaLedgerRoot();
  const pendingPath = join(root, '.resource-quota-refresh-pending.json');
  let st;
  try { st = lstatSync(pendingPath); } catch { return { state: 'none', reason: 'no pending marker', pendingPath }; }
  if (!st.isFile() || st.isSymbolicLink()) return { state: 'unknown', reason: 'pending marker is not a regular file', pendingPath };
  if (existsSync(join(root, '.resource-quota-refresh.lock'))) return { state: 'live', reason: 'a collector lock is present; not stale', pendingPath };
  let marker: { ownerPid?: unknown };
  try { marker = JSON.parse(readFileSync(pendingPath, 'utf8')); } catch { return { state: 'unknown', reason: 'pending marker is unreadable', pendingPath }; }
  const pid = marker.ownerPid;
  if (!Number.isSafeInteger(pid) || (pid as number) < 1) return { state: 'unknown', reason: 'marker has no owner pid; left in place', pendingPath };
  const live = alive(pid as number);
  if (live !== false) return { state: live ? 'live' : 'unknown', reason: live ? 'owner process is still running' : 'owner liveness unknown', pendingPath, ownerPid: pid as number };
  if (!opts.apply) return { state: 'stale', reason: 'owner process is gone and no collector lock is present; rerun with --apply to move it aside', pendingPath, ownerPid: pid as number };
  const stamp = (opts.now ?? new Date()).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const movedTo = pendingPath + '.stale-' + stamp;
  if (existsSync(movedTo)) return { state: 'unknown', reason: 'destination already exists', pendingPath };
  renameSync(pendingPath, movedTo);
  return { state: 'moved', reason: 'stale marker moved aside (restore by renaming it back)', pendingPath, movedTo, ownerPid: pid as number };
}

export async function cmdQuota(args: string[]): Promise<number> {
  const [sub, ...rest] = args;
  if (args.includes('--help') || args.includes('-h')) {
    console.log('usage: phm quota reconcile [--stale] [--apply] [--json]');
    console.log('Reports a stale resource-quota refresh marker; --apply moves it aside.');
    return 0;
  }
  if (sub !== 'reconcile') {
    console.error('usage: phm quota reconcile [--stale] [--apply] [--json]');
    return 2;
  }
  const result = reconcileStaleQuotaPending({ apply: rest.includes('--apply') });
  if (rest.includes('--json')) console.log(JSON.stringify(result));
  else console.log(result.state + ': ' + result.reason + (result.movedTo ? ' -> ' + result.movedTo : ''));
  return result.state === 'live' || result.state === 'unknown' ? 1 : 0;
}
