export type NodeAdmission = { verdict: 'open' | 'held' | 'unknown'; reason: string | null };
export type NodeParityGap = { apps: string[] | null; clis: string[] | null; signIns: string[] | null };

export interface NodeHealth {
  sampledAt: string;
  stale: boolean;
  daemon: 'running' | 'not-running' | 'busy' | 'unknown';
  daemonReason: string | null;
  swapUsedGiB: number | null;
  cpuCount: number | null;
  diskFloorBytes: number;
  admission: NodeAdmission;
  dispatchSlots?: { used: number; free: number };
  apps: string[] | null;
  runningApps: string[] | null;
  clis: string[];
  signedIn: string[];
  parity: NodeParityGap | null;
}

export function parityFacts(gap: NodeParityGap | null): string[] {
  if (!gap) return ['Parity unknown'];
  return ([['apps', gap.apps], ['CLIs', gap.clis], ['sign-ins', gap.signIns]] as const).flatMap(([name, missing]) =>
    missing === null ? [`${name} parity unknown`] : missing.length ? [`Missing ${name} ${missing.join(', ')}`] : []);
}

export function nodeHealthFacts(health: NodeHealth): string[] {
  const words = (names: string[] | null) => names?.join(', ') || (names ? 'none' : 'unknown');
  return [
    `Phantom ${health.daemon}${health.daemonReason ? ` (${health.daemonReason})` : ''}`,
    `swap used ${health.swapUsedGiB === null ? 'unknown' : `${health.swapUsedGiB.toFixed(2)} GiB`}`,
    `CPUs ${health.cpuCount ?? 'unknown'}`,
    `disk floor ${health.diskFloorBytes / 1e9} GB`,
    ...(health.dispatchSlots && !health.stale ? [`dispatch slots ${health.dispatchSlots.used} used / ${health.dispatchSlots.free} free`] : []),
    `admission ${health.admission.verdict}${health.admission.reason ? ` (${health.admission.reason})` : ''}`,
    `running apps ${words(health.runningApps)}`, `CLIs ${words(health.clis)}`, `signed in ${words(health.signedIn)}`,
    ...(health.parity && Object.values(health.parity).every(missing => missing?.length === 0) ? ['Parity matches primary'] : parityFacts(health.parity)),
    ...(health.stale ? [`last sample ${health.sampledAt} (stale)`] : []),
  ];
}
