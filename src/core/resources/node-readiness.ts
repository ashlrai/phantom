/**
 * Per-node readiness snapshot — one versioned, machine-readable readiness.json
 * per fleet node, so a coordinator can see at a glance whether a node can take
 * work and, if not, exactly what to fix.
 *
 *   buildNodeReadiness(input)            — pure: evidence → snapshot (+ blockers)
 *   collectNodeReadiness(input, deps?)   — probes pool CLI versions through the
 *                                          existing doctor check, optionally
 *                                          triages lanes with decideLaneStall
 *   writeNodeReadinessSnapshot(snap)     — atomic temp + rename, owner-only
 *   readNodeReadinessSnapshot(path?)     — schema-checked read, null on mismatch
 *
 * Read-only and advisory: it never changes grants, pools or lanes, and a lane
 * marked stalled is a hint for triage, not an action.
 */

import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { arch, homedir, hostname, platform, release } from 'node:os';
import { dirname, join } from 'node:path';
import type { DoctorCheck } from '../types.js';
import type { LaneEvidence, LaneStallState } from '../decide/fleet-triage.js';
import { tryEnsureDir } from '../util/ensure-dir.js';

export const NODE_READINESS_SCHEMA = 'phantom.node-readiness' as const;
export const NODE_READINESS_SCHEMA_VERSION = 1 as const;

export type ReadinessStatus = 'ready' | 'degraded' | 'blocked';
export type BlockerSeverity = 'blocking' | 'warning';

export interface NodeGrantState {
  readonly name: string;
  readonly granted: boolean;
  /** Is the node unusable without it? Default true. */
  readonly required?: boolean;
}

export interface NodePoolState {
  readonly id: string;
  readonly provider: string;
  readonly available: boolean;
  readonly laneCapacity: number;
  readonly lanesBusy: number;
  readonly reason?: string;
}

export interface NodeLaneInput extends LaneEvidence {
  readonly id: string;
}

export interface NodeCliVersion {
  readonly id: string;
  readonly label: string;
  readonly status: 'pass' | 'warn' | 'fail';
  readonly detail: string;
}

export interface NodeReadinessBlocker {
  readonly id: string;
  readonly severity: BlockerSeverity;
  readonly detail: string;
  readonly fix: string;
}

export interface NodeLaneTriage {
  readonly id: string;
  readonly state: LaneStallState;
  readonly path: string;
}

export interface NodeReadinessSnapshot {
  readonly schema: typeof NODE_READINESS_SCHEMA;
  readonly schemaVersion: typeof NODE_READINESS_SCHEMA_VERSION;
  readonly generatedAt: string;
  readonly node: { readonly id: string; readonly hostname: string; readonly platform: string; readonly arch: string; readonly release: string };
  readonly status: ReadinessStatus;
  readonly grants: readonly NodeGrantState[];
  readonly cli: readonly NodeCliVersion[];
  readonly pools: readonly NodePoolState[];
  readonly capacity: { readonly lanes: number; readonly busy: number; readonly free: number };
  readonly blockers: readonly NodeReadinessBlocker[];
  readonly laneTriage?: readonly NodeLaneTriage[];
}

export interface NodeReadinessInput {
  readonly nodeId?: string;
  readonly grants?: readonly NodeGrantState[];
  readonly cliChecks?: readonly DoctorCheck[];
  readonly pools?: readonly NodePoolState[];
  readonly laneTriage?: readonly NodeLaneTriage[];
  readonly now?: Date;
  readonly identity?: Partial<NodeReadinessSnapshot['node']>;
}

const MAX_ITEMS = 64;
const MAX_TEXT = 300;

function clip(v: unknown, max = MAX_TEXT): string {
  if (typeof v !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  const s = v.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return s.length <= max ? s : s.slice(0, max - 1) + '…';
}

function count(n: unknown): number {
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** Pure: build the snapshot and its concrete blockers from gathered evidence. */
export function buildNodeReadiness(input: NodeReadinessInput = {}): NodeReadinessSnapshot {
  const now = input.now ?? new Date();
  const host = clip(input.identity?.hostname ?? hostname(), 120) || 'unknown';
  const node = {
    id: clip(input.nodeId ?? input.identity?.id ?? host, 120) || host,
    hostname: host,
    platform: clip(input.identity?.platform ?? platform(), 40),
    arch: clip(input.identity?.arch ?? arch(), 40),
    release: clip(input.identity?.release ?? release(), 80),
  };
  const grants = (input.grants ?? []).slice(0, MAX_ITEMS).map((g) => ({
    name: clip(g.name, 80), granted: g.granted === true, required: g.required !== false,
  }));
  const cli: NodeCliVersion[] = (input.cliChecks ?? []).slice(0, MAX_ITEMS)
    .filter((c) => c.status === 'pass' || c.status === 'warn' || c.status === 'fail')
    .map((c) => ({ id: clip(c.id, 80), label: clip(c.label, 120), status: c.status as NodeCliVersion['status'], detail: clip(c.detail) }));
  const pools = (input.pools ?? []).slice(0, MAX_ITEMS).map((p) => {
    const laneCapacity = count(p.laneCapacity);
    return {
      id: clip(p.id, 80), provider: clip(p.provider, 40), available: p.available === true,
      laneCapacity, lanesBusy: Math.min(count(p.lanesBusy), laneCapacity),
      ...(p.reason ? { reason: clip(p.reason) } : {}),
    };
  });

  const blockers: NodeReadinessBlocker[] = [];
  for (const g of grants) {
    if (g.granted) continue;
    blockers.push({
      id: 'grant:' + g.name, severity: g.required ? 'blocking' : 'warning',
      detail: 'Permission "' + g.name + '" is not granted on this node',
      fix: 'Grant "' + g.name + '" to the Phantom node runtime on ' + node.hostname + ', then rerun phm doctor',
    });
  }
  for (const c of input.cliChecks ?? []) {
    if (c.status !== 'fail' && c.status !== 'warn') continue;
    blockers.push({
      id: 'cli:' + clip(c.id, 80), severity: c.status === 'fail' ? 'blocking' : 'warning',
      detail: clip(c.detail) || clip(c.label),
      fix: clip(c.fix) || 'Update ' + (clip(c.label) || 'this CLI') + ' and rerun phm doctor',
    });
  }
  for (const p of pools) {
    if (!p.available) {
      blockers.push({
        id: 'pool:' + p.id, severity: 'warning',
        detail: 'Pool ' + p.id + ' (' + p.provider + ') is unavailable' + (p.reason ? ': ' + p.reason : ''),
        fix: 'Check ' + p.provider + ' sign-in and usage limits for pool ' + p.id + ' (phm usage), or route work to another pool',
      });
    }
  }
  const lanes = pools.filter((p) => p.available).reduce((n, p) => n + p.laneCapacity, 0);
  const busy = pools.filter((p) => p.available).reduce((n, p) => n + p.lanesBusy, 0);
  if (pools.length > 0 && lanes === 0) {
    blockers.push({
      id: 'capacity:none', severity: 'blocking', detail: 'No available pool lanes on this node',
      fix: 'Restore at least one pool (sign in or wait for its reset) so the node can admit work',
    });
  }
  const laneTriage = input.laneTriage?.slice(0, MAX_ITEMS).map((l) => ({ id: clip(l.id, 80), state: l.state, path: clip(l.path, 40) }));
  for (const l of laneTriage ?? []) {
    if (l.state !== 'stalled' && l.state !== 'guardrail-stall') continue;
    blockers.push({
      id: 'lane:' + l.id, severity: 'warning',
      detail: l.state === 'guardrail-stall' ? 'Lane ' + l.id + ' is held by a guardrail or approval prompt' : 'Lane ' + l.id + ' is busy with no recent progress',
      fix: l.state === 'guardrail-stall'
        ? 'Answer the pending prompt or hand the job to another lane through its normal authority gates'
        : 'Inspect the lane output; retry or reassign the job if it stays quiet',
    });
  }
  const status: ReadinessStatus = blockers.some((b) => b.severity === 'blocking') ? 'blocked'
    : blockers.length > 0 ? 'degraded' : 'ready';
  return {
    schema: NODE_READINESS_SCHEMA,
    schemaVersion: NODE_READINESS_SCHEMA_VERSION,
    generatedAt: now.toISOString(),
    node, status, grants, cli, pools,
    capacity: { lanes, busy, free: Math.max(0, lanes - busy) },
    blockers: blockers.slice(0, MAX_ITEMS),
    ...(laneTriage ? { laneTriage } : {}),
  };
}

export interface CollectNodeReadinessDeps {
  readonly checkCli?: () => Promise<DoctorCheck[]>;
  readonly triageLane?: (lane: LaneEvidence, now: number) => Promise<{ value: LaneStallState; path: string }>;
}

/**
 * Gather evidence and build the snapshot. Pool CLI versions come from the
 * existing doctor check unless cliChecks are supplied; lanes are triaged with
 * decideLaneStall (heuristic fallback when Jev is off). Never throws.
 */
export async function collectNodeReadiness(
  input: Omit<NodeReadinessInput, 'laneTriage'> & { lanes?: readonly NodeLaneInput[] } = {},
  deps: CollectNodeReadinessDeps = {},
): Promise<NodeReadinessSnapshot> {
  const now = input.now ?? new Date();
  let cliChecks = input.cliChecks;
  if (!cliChecks) {
    try {
      const checkCli = deps.checkCli ?? (async () => (await import('./pool-cli-doctor.js')).checkPoolCliVersions());
      cliChecks = await checkCli();
    } catch {
      cliChecks = [{ id: 'pool-cli-probe', label: 'Pool CLI versions', status: 'warn',
        detail: 'Could not probe pool CLI versions', fix: 'Run phm doctor on this node' }];
    }
  }
  let laneTriage: NodeLaneTriage[] | undefined;
  if (input.lanes && input.lanes.length > 0) {
    const triage = deps.triageLane ?? (async (lane: LaneEvidence, at: number) => {
      const { decideLaneStall } = await import('../decide/fleet-triage.js');
      return decideLaneStall(lane, { now: at });
    });
    laneTriage = [];
    for (const lane of input.lanes.slice(0, MAX_ITEMS)) {
      try {
        const d = await triage(lane, now.getTime());
        laneTriage.push({ id: lane.id, state: d.value, path: d.path });
      } catch { /* a lane we cannot triage is simply omitted */ }
    }
  }
  return buildNodeReadiness({ ...input, now, cliChecks, ...(laneTriage ? { laneTriage } : {}) });
}

export function nodeReadinessPath(): string {
  return join(homedir(), '.ashlr', 'node', 'readiness.json');
}

/** Atomic write (sibling temp + rename, mode 0600). Returns the path, or null on failure. */
export function writeNodeReadinessSnapshot(snapshot: NodeReadinessSnapshot, path: string = nodeReadinessPath()): string | null {
  tryEnsureDir(dirname(path));
  const tmp = path + '.write-' + process.pid + '-' + Date.now() + '.tmp';
  try {
    writeFileSync(tmp, JSON.stringify(snapshot, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, path);
    return path;
  } catch {
    try { unlinkSync(tmp); } catch { /* best-effort cleanup only */ }
    return null;
  }
}

/** Read a snapshot back; null when missing, corrupt, or another schema/version. */
export function readNodeReadinessSnapshot(path: string = nodeReadinessPath()): NodeReadinessSnapshot | null {
  try {
    if (!existsSync(path)) return null;
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<NodeReadinessSnapshot> | null;
    if (!parsed || parsed.schema !== NODE_READINESS_SCHEMA || parsed.schemaVersion !== NODE_READINESS_SCHEMA_VERSION) return null;
    if (typeof parsed.generatedAt !== 'string' || !parsed.node || !Array.isArray(parsed.blockers)
      || !Array.isArray(parsed.pools) || !Array.isArray(parsed.cli) || !Array.isArray(parsed.grants)) return null;
    if (parsed.status !== 'ready' && parsed.status !== 'degraded' && parsed.status !== 'blocked') return null;
    return parsed as NodeReadinessSnapshot;
  } catch {
    return null;
  }
}
