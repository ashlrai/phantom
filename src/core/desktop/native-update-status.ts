import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { displaySurfaceTarget, evaluateStandingAuthority } from '../authority/effective-config.js';
import { censusExecutionLeases } from '../sandbox/execution-leases.js';
import { readHostedReleaseTrainPause } from '../release/train.js';
import { realHome } from '../real-home.js';
import { parents } from './consumer-install.js';
import { readDesktopHostInterlockCensus, type DesktopHostInterlockCensus } from './host-update-interlock.js';
import { desktopUpdateInterlockPresent } from './update-interlock.js';

const schema = 'desktop.native-update-status.v1';
const phases = new Set(['uncommissioned', 'disabled', 'checking', 'idle', 'available', 'downloading',
  'staged', 'waiting-for-idle', 'waiting-for-app-quit', 'adoption-held', 'installing', 'installed', 'current', 'failed']);
const remedies: Readonly<Record<string, string>> = {
  'stop-required': 'Engage Stop with phm authority stop, then let local work drain.',
  'drain-interlock-unsupported': 'This host cannot drain unattended. Keep Phantom running while work is active; verify authority status (Stop alone does not clear a grant hold) before coordinating a manual maintenance window.',
  'work-active-or-unknown': 'Wait for local work and execution leases to finish.',
  'authority-reapproval-required': 'Review and approve the changed authority before resuming the fleet.',
  'grant-unavailable': 'Review the standing grant in Fleet. Stop alone does not resolve a missing or unverified grant.',
  'update-grant-unavailable': 'Standing grant is missing, unreadable, or inactive. Review local authority status; Stop alone does not resolve a grant hold.',
  'operator-restart-required': 'Resume the fleet when ready with phm authority resident start.',
  'owned-pause-aborted': 'The update did not switch releases. Stage a fresh update when ready.',
  'owned-pause-cap-expired': 'The pause budget expired before switching. The previous resident was restored.',
  'waiting-for-low-activity': 'The update is waiting for a quiet queue. It will recheck automatically.',
  'resume-abort-unverified': 'Inspect the previous managed installation before resuming the fleet.',
  'resume-grant-changed': 'Review the standing grant in Fleet before resuming.',
  'resume-install-unverified': 'Inspect the managed installation before resuming the fleet.',
  'resume-local-pause-unverified': 'Inspect the local release-train pause before resuming.',
  'resume-ownership-lost': 'Check operator Stop and the local update pause before resuming.',
  'resume-resident-unverified': 'Inspect the managed resident registration before resuming.',
  'resume-surface-changed': 'Review and approve the changed authority before resuming.',
  'host-unavailable': 'Inspect the managed installation with phm desktop install --upgrade --require-app.',
  'running-current-mismatch': 'Inspect the managed installation with phm desktop install --upgrade --require-app.',
  'disabled': 'Enable Automatic updates in Phantom Settings.',
  'applied': 'The verified update was installed.',
};
const reasons = new Set([...Object.keys(remedies),
  'app-inventory-mismatch', 'app-source-unverified', 'app-version-unverified', 'artifact-mismatch', 'artifact-size-refused',
  'authority-changed', 'candidate-identity-regression', 'candidate-not-newer', 'candidate-surface-unverified',
  'current-or-stage-changed', 'current-version-unverified', 'download-failed', 'download-origin-refused', 'download-size',
  'download-unavailable', 'host-status-unavailable', 'incomplete-app-archive', 'installation-recovery-required',
  'installed-app-unavailable', 'installed-app-unverified', 'installed-current-unverified', 'invalid-manifest', 'invalid-stage',
  'native-exit-acknowledged', 'native-parent-changed-or-unknown', 'native-parent-proof-timeout', 'native-parent-still-running',
  'native-parent-unverified', 'no-update', 'package-archive-refused', 'pointer-recovery-unknown', 'preference-save-failed',
  'resident-stop-failed', 'result-persistence-unknown', 'rollback-held', 'signed-release-conflict', 'signed-release-regression',
  'stage-changed', 'trust-not-commissioned', 'uncommissioned-key', 'unknown', 'unsafe-app-archive', 'unsafe-installation-path',
  'unsafe-stage', 'unsupported-installed-runtime', 'unsupported-platform', 'update-attempt-already-recorded',
  'update-result-unverified', 'update-unavailable', 'verification-failed', 'waiting-native-exit']);

function readStatusFile(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const identity = fstatSync(fd);
    if (!identity.isFile() || identity.nlink !== 1 || identity.uid !== process.getuid?.() ||
      (identity.mode & 0o077) !== 0 || identity.size < 1 || identity.size > 4096) throw new Error();
    const data = Buffer.alloc(identity.size + 1);
    let size = 0;
    while (size < data.length) {
      const count = readSync(fd, data, size, data.length - size, size);
      if (count === 0) break;
      size += count;
    }
    const after = fstatSync(fd);
    if (size !== identity.size || after.size !== size || after.mtimeMs !== identity.mtimeMs || after.ctimeMs !== identity.ctimeMs) throw new Error();
    return { data: data.subarray(0, size), identity };
  } finally { closeSync(fd); }
}

export function readNativeUpdateStatus(home = userInfo().homedir, now = Date.now()) {
  const unavailable = (reason: 'native-status-unavailable' | 'native-status-stale' | 'native-status-invalid') => ({
    schema, source: 'unavailable', phase: null, reason, version: null, enabled: null, observedAt: null,
    remedy: 'Open an up-to-date Phantom desktop app and check Desktop updates in Settings.',
  });
  try {
    const parent = join(home, '.ashlr', 'updates');
    parents(home, parent, false);
    const { data, identity } = readStatusFile(join(parent, 'native-status.json'));
    const observed = Math.floor(identity.mtimeMs);
    if (observed > now || now - observed > 20 * 60_000) return unavailable('native-status-stale');
    const value: unknown = JSON.parse(data.toString('utf8'));
    if (!value || typeof value !== 'object') return unavailable('native-status-invalid');
    const { schema: recordSchema, phase, reason, enabled, version } = value as Record<string, unknown>;
    if (recordSchema !== schema || typeof phase !== 'string' || !phases.has(phase) || typeof enabled !== 'boolean' ||
      (reason !== null && (typeof reason !== 'string' || !reasons.has(reason))) ||
      (version !== null && (typeof version !== 'string' || !/^\d{1,10}\.\d{1,10}\.\d{1,10}$/.test(version)))) {
      return unavailable('native-status-invalid');
    }
    return { schema, source: 'last-native-observation', phase, reason, version, enabled,
      observedAt: identity.mtime.toISOString(),
      remedy: phase === 'disabled' ? remedies.disabled! :
        reason === null ? null : Object.hasOwn(remedies, reason) ? remedies[reason]! : 'Check Desktop updates in Phantom Settings.' };
  } catch (error) {
    return unavailable((error as NodeJS.ErrnoException).code === 'ENOENT' ? 'native-status-unavailable' : 'native-status-invalid');
  }
}

export type DesktopUpdateGrantStatusState = 'active' | 'missing' | 'unreadable' | 'expired' | 'paused' | 'revoked' | 'unavailable';
export interface DesktopUpdateGrantStatus {
  state: DesktopUpdateGrantStatusState;
  active: boolean;
  reason: string;
}

const candidatePhases = new Set(['available', 'downloading', 'staged', 'waiting-for-idle', 'waiting-for-app-quit', 'adoption-held']);

function readLocalGrantStatus(): DesktopUpdateGrantStatus {
  try {
    const evaluated = evaluateStandingAuthority({ mode: 'fresh', surface: displaySurfaceTarget() });
    if (evaluated.grantState === 'active' && evaluated.ledger.chain === 'ok') {
      return { state: 'active', active: true, reason: 'An active standing grant is installed on this host.' };
    }
    if (evaluated.grantState === 'none') {
      return { state: 'missing', active: false, reason: 'No standing grant is installed on this host.' };
    }
    if (evaluated.grantState === 'invalid') {
      return { state: 'unreadable', active: false, reason: evaluated.grantReason ?? 'The installed standing grant is unreadable or invalid.' };
    }
    if (evaluated.grantState === 'expired') {
      return { state: 'expired', active: false, reason: evaluated.grantReason ?? 'The installed standing grant has expired.' };
    }
    if (evaluated.grantState === 'paused') {
      return { state: 'paused', active: false, reason: evaluated.grantReason ?? 'The installed standing grant is paused.' };
    }
    if (evaluated.grantState === 'revoked') {
      return { state: 'revoked', active: false, reason: evaluated.grantReason ?? 'The installed standing grant was revoked.' };
    }
    return { state: 'unavailable', active: false, reason: evaluated.grantReason ?? 'Standing grant status is unavailable.' };
  } catch {
    return { state: 'unreadable', active: false, reason: 'Standing grant status could not be read on this host.' };
  }
}

function readLocalLeaseSummary(): { active: number; unknown: number } {
  try {
    const leases = censusExecutionLeases();
    return { active: Math.max(0, leases.leases.length), unknown: Math.max(0, leases.unknown) };
  } catch {
    return { active: 0, unknown: 1 };
  }
}

export interface DesktopUpdateStatusDeps {
  home?: string | null;
  platform?: NodeJS.Platform;
  readNative?: () => ReturnType<typeof readNativeUpdateStatus>;
  readGrant?: () => DesktopUpdateGrantStatus;
  readLeases?: () => { active: number; unknown: number };
  readInterlock?: (home?: string | null) => boolean;
  readHostCensus?: (home: string) => DesktopHostInterlockCensus;
  readHostedPause?: () => ReturnType<typeof readHostedReleaseTrainPause>;
}

export function buildDesktopUpdateStatus(deps: DesktopUpdateStatusDeps = {}) {
  const home = deps.home !== undefined ? deps.home : realHome();
  const platform = deps.platform ?? process.platform;
  const native = deps.readNative ? deps.readNative() : readNativeUpdateStatus();
  const grant = deps.readGrant ? deps.readGrant() : readLocalGrantStatus();
  const leaseCounts = deps.readLeases ? deps.readLeases() : readLocalLeaseSummary();
  const localInterlock = (deps.readInterlock ? deps.readInterlock(home) : desktopUpdateInterlockPresent())
    ? 'held-or-unreadable'
    : 'clear';
  const hostCensus = platform === 'darwin'
    ? (home ? (deps.readHostCensus ? deps.readHostCensus(home) : readDesktopHostInterlockCensus(home)) : { state: 'unsupported', activeJobs: 0, unknown: 1 } as const)
    : undefined;
  const hostedReleaseTrain = deps.readHostedPause ? deps.readHostedPause() : readHostedReleaseTrainPause();

  const nativeReceiptAvailable = native.source === 'last-native-observation';
  const candidateAvailable = nativeReceiptAvailable && native.phase !== null && candidatePhases.has(native.phase);
  const hostUnsupported = hostCensus ? hostCensus.state === 'unsupported' : true;
  const keepAppRunning = leaseCounts.active > 0 || leaseCounts.unknown > 0 || hostUnsupported ||
    (hostCensus ? hostCensus.activeJobs > 0 || hostCensus.unknown > 0 : false);

  const missingPreconditions: string[] = ['drain-interlock-unsupported'];
  if (!nativeReceiptAvailable) missingPreconditions.push('native-receipt-unavailable');
  if (!grant.active) missingPreconditions.push(`grant-${grant.state}`);

  const steps: string[] = [
    candidateAvailable
      ? `Signed desktop update${native.version ? ` ${native.version}` : ''} is reported by the native updater, but cannot drain unattended on this host.`
      : 'No fresh native updater receipt is available. Inspect the signed candidate with phm desktop install --upgrade --require-app.',
    'This host cannot use the unattended drain interlock (drain-interlock-unsupported).',
    grant.active
      ? 'An active standing grant is installed, so manual maintenance can proceed after work drains and Stop is engaged.'
      : `${grant.reason} Review local authority status (phm authority status); Stop alone does not resolve a missing, unreadable, or inactive grant.`,
    keepAppRunning
      ? 'Keep Phantom running while active or unknown work/leases exist. Do not quit or replace the app until work finishes.'
      : 'Engage Stop (phm authority stop), quit Phantom normally, and run the manual upgrade when ready.',
  ];
  if (!grant.active) {
    steps.push(
      grant.state === 'missing'
        ? 'For a manual one-off upgrade on a grant-less host, wait for work to drain, engage Stop (phm authority stop), quit Phantom, and run phm desktop install --upgrade --require-app --apply --owner-confirm from a terminal on this Mac (Touch ID).'
        : 'Restore or re-approve local authority (phm authority grant), wait for work to drain, engage Stop (phm authority stop), quit Phantom, and run phm desktop install --upgrade --require-app --apply.',
    );
  }

  return {
    ...native,
    candidate: {
      available: candidateAvailable,
      signed: nativeReceiptAvailable ? candidateAvailable : null,
      version: candidateAvailable ? native.version : null,
      source: nativeReceiptAvailable ? 'native-receipt' as const : 'unavailable' as const,
    },
    drain: {
      automaticDrain: false,
      reason: 'drain-interlock-unsupported' as const,
      localInterlock,
      ...(hostCensus !== undefined && { hostCensus }),
      remedy: grant.active
        ? 'This host cannot drain unattended. Wait for local work and leases to finish, then engage operator Stop (phm authority stop) before installing manually.'
        : 'This host cannot drain unattended and has no active standing grant. Keep Phantom running while work is active; Stop alone does not clear a grant hold. Inspect with phm desktop install --upgrade --require-app.',
    },
    grant,
    leases: {
      active: leaseCounts.active,
      unknown: leaseCounts.unknown,
      keepAppRunning,
    },
    approvalOffer: {
      available: false,
      missingPreconditions,
    },
    recovery: {
      stopClearsGrantHold: false as const,
      steps,
    },
    hostedReleaseTrain,
  };
}
