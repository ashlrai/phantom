/**
 * Opt-in guardian recovery (`phm fleet health-age --recover`).
 *
 * Only restarts the user's own `ai.ashlr.main-guardian` LaunchAgent: kickstart
 * when it is loaded but stale/failing, bootstrap from the user's installed plist
 * when it is unloaded. Never edits the status file, the plist or any protected
 * file, never touches the MAIN_GUARDIAN_OFF kill switch (an active switch blocks
 * recovery), and never runs on a healthy or unknown-only diagnosis.
 */
import { existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { GuardianDiagnosis } from './health-age.js';

export const GUARDIAN_LABEL = 'ai.ashlr.main-guardian';

export interface GuardianRecovery {
  attempted: boolean;
  action: 'none' | 'kickstart' | 'bootstrap';
  ok: boolean;
  reason: string;
}

export type LaunchctlRun = (args: string[]) => Promise<{ ok: boolean }>;

const defaultRun: LaunchctlRun = args => new Promise(resolve => {
  execFile('/bin/launchctl', args, { timeout: 10_000, maxBuffer: 64 * 1024 }, error => resolve({ ok: !error }));
});

export async function recoverGuardian(diagnosis: GuardianDiagnosis, opts: {
  runsDir?: string; home?: string; platform?: NodeJS.Platform; uid?: number; run?: LaunchctlRun;
} = {}): Promise<GuardianRecovery> {
  const skip = (reason: string): GuardianRecovery => ({ attempted: false, action: 'none', ok: diagnosis.healthy, reason });
  if (diagnosis.healthy) return skip('Guardian is healthy; nothing to recover.');
  if (diagnosis.state === 'unknown') return skip('Evidence is incomplete; not restarting on unknown state.');
  const uid = opts.uid ?? process.getuid?.();
  if ((opts.platform ?? process.platform) !== 'darwin' || uid === undefined) return skip('Recovery requires a macOS user session.');
  const runsDir = opts.runsDir ?? join(opts.home ?? homedir(), '.ashlr-runs');
  if (existsSync(join(runsDir, 'queue', 'MAIN_GUARDIAN_OFF'))) return skip('Guardian kill switch MAIN_GUARDIAN_OFF is active; not restarting.');
  const domain = `gui/${uid}`;
  const run = opts.run ?? defaultRun;
  if (diagnosis.state === 'unloaded') {
    const plist = join(opts.home ?? homedir(), 'Library', 'LaunchAgents', `${GUARDIAN_LABEL}.plist`);
    if (!existsSync(plist)) return skip(`No installed ${GUARDIAN_LABEL}.plist to bootstrap; reinstall the LaunchAgent.`);
    const r = await run(['bootstrap', domain, plist]).catch(() => ({ ok: false }));
    return { attempted: true, action: 'bootstrap', ok: r.ok, reason: r.ok ? 'Bootstrapped the guardian service.' : 'launchctl bootstrap failed; reinstall the LaunchAgent by hand.' };
  }
  const r = await run(['kickstart', '-k', `${domain}/${GUARDIAN_LABEL}`]).catch(() => ({ ok: false }));
  return { attempted: true, action: 'kickstart', ok: r.ok, reason: r.ok ? 'Restarted the guardian service; its next pass rewrites the status file.' : 'launchctl kickstart failed; inspect the service and guardian/guardian.log.' };
}
