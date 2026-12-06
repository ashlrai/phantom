import { createRequire } from 'node:module';
import { validCap } from './state.js';

/**
 * Nodes advertise the phm build they run as a `phm-<version>` capability on join.
 * A cap (not a new flag/field) because a primary still on an older build refuses unknown
 * flags: a worker upgraded before its primary must keep joining. Caps never gate routing
 * unless a job requires them, so this is observation only.
 */
const VERSION_CAP_PREFIX = 'phm-';
const SEMVER = /^(\d{1,9})\.(\d{1,9})\.(\d{1,9})(?:[-+][0-9a-z.-]*)?$/;

/** ASHLR_VERSION is set by the SEA shim, where package.json is not resolvable. */
export function localPhmVersion(): string | null {
  const env = process.env['ASHLR_VERSION'];
  if (env) return env;
  try { return (createRequire(import.meta.url)('../../../../package.json') as { version?: string }).version ?? null; } catch { return null; }
}

export function versionCap(version: string | null): string | null {
  const cap = version === null ? null : `${VERSION_CAP_PREFIX}${version.toLowerCase()}`;
  return cap !== null && SEMVER.test(version!.toLowerCase()) && validCap(cap) ? cap : null;
}

/** True for the `phm-<semver>` build marker a join advertises. It is
 * observation metadata for self-update drift — never a lane or pack a job
 * can require — so lane projections filter it out while `caps` keeps it. */
export function isVersionCap(cap: string): boolean {
  return cap.startsWith(VERSION_CAP_PREFIX) && SEMVER.test(cap.slice(VERSION_CAP_PREFIX.length));
}

export function versionFromCaps(caps: readonly string[]): string | null {
  const cap = caps.find(isVersionCap);
  return cap ? cap.slice(VERSION_CAP_PREFIX.length) : null;
}

/** Negative when a<b. Compares major.minor.patch only; prerelease tags are not ordered.
 * Unparseable input compares equal (0), so callers judging drift must gate on
 * the release pattern first — compareReleaseVersions does that for them. */
export function compareVersions(a: string, b: string): number {
  const x = SEMVER.exec(a), y = SEMVER.exec(b);
  if (!x || !y) return 0;
  for (let i = 1; i <= 3; i++) { const d = Number(x[i]) - Number(y[i]); if (d !== 0) return d; }
  return 0;
}

/** compareVersions for spellings that must both be comparable release
 *  versions: null when either fails the release pattern, since
 *  compareVersions' 0-for-unparseable cannot stand in for 'current' — the
 *  same gate planNodeSelfUpdate applies to its target before trusting a
 *  comparison. */
export function compareReleaseVersions(a: string, b: string): number | null {
  return SEMVER.test(a) && SEMVER.test(b) ? compareVersions(a, b) : null;
}

/** 'unknown': the node reported a build but no comparable target exists, so
 * drift is unmeasured — never a fabricated 'current'. */
export type DriftStatus = 'current' | 'behind' | 'ahead' | 'unreported' | 'unknown';
export interface NodeDrift { nodeId: string; live: boolean; version: string | null; status: DriftStatus; slots: number | null }
export interface SelfUpdatePlan {
  schemaVersion: 1;
  dryRun: true;
  executable: false;
  target: string | null;
  nodes: NodeDrift[];
  drifted: string[];
  steps: string[];
}

/** 'pool': the nodes span the SSH pool's primary, backup and worker hosts.
 * 'standalone': the local registry's nodes all joined from this machine, so
 * drift means this install moved on while the node records still advertise
 * the build they joined under — there is no witness ordering to preserve. */
export type SelfUpdateTopology = 'pool' | 'standalone';

interface ViewedNode { nodeId: string; live: boolean; caps: string[]; slots?: number; slotsBound?: number; owners?: string[]; session?: number }

/** The advertised-profile fields a rejoin hint restores — the same pieces
 * `phm node join` takes. Injected rather than imported because the canonical
 * formatter (joinHintCommand) lives in commands.ts, which already imports
 * this module for isVersionCap; a direct import would cycle. */
export interface SelfUpdateRejoinNode { nodeId: string; owners?: string[]; caps: string[]; slots?: number;
  /** The durable join/rejoin `--slots` bound (`NodeView.slotsBound`) — the
   * only slot value a profile-restoring rejoin may print. `slots` is the
   * effective bound measured beats can zero on a hold; absent `slotsBound`
   * means the node never advertised one, so the hint omits `--slots` rather
   * than pin a transient measurement. Producers that cannot prove the bound
   * (an older pool primary's status reply) leave it absent. */
  slotsBound?: number }

export interface SelfUpdateOptions {
  /** Renders the profile-restoring `phm node join` command for one drifted
   * node (joinHintCommand in the CLI). Without it the step falls back to the
   * bare `--owner <scope>` skeleton — honest, but the operator must add the
   * caps and slots the node last advertised themselves. */
  rejoin?: (node: SelfUpdateRejoinNode) => string;
}

/** Pure: reports drift from viewed nodes against a target build. Never touches a node.
 * `topology` picks the rejoin wording in steps: a pool's witness ordering does
 * not exist on a standalone registry, where every node re-joins this host. */
export function planNodeSelfUpdate(nodes: readonly ViewedNode[], target: string | null, topology: SelfUpdateTopology = 'pool', opts: SelfUpdateOptions = {}): SelfUpdatePlan {
  // An empty scope has no reporting nodes at all, so drift is unmeasured —
  // never the "no drift" verdict a matching pool earns. Name the join that
  // creates the first node, the same first-run pointer `phm node status` prints.
  if (nodes.length === 0) {
    return { schemaVersion: 1, dryRun: true, executable: false, target, nodes: [], drifted: [],
      steps: ['Plan only: this command never updates, restarts or edits any node.',
        'No nodes are reporting in this scope — drift is unmeasured. Join a node first: phm node join --owner <scope> --watch, then re-run this plan.'] };
  }
  // Only a parseable release version can judge drift. compareVersions returns
  // 0 for input it cannot order, so an absent or unparseable target (a build
  // that cannot name itself, or a --target compareVersions rejects) must not
  // fall through to 'current' — reported versions read 'unknown' instead.
  const comparable = target !== null && SEMVER.test(target) ? target : null;
  const rows: NodeDrift[] = nodes.map(n => {
    const version = versionFromCaps(n.caps);
    const status: DriftStatus = version === null ? 'unreported'
      : comparable === null ? 'unknown'
      : compareVersions(version, comparable) < 0 ? 'behind' : compareVersions(version, comparable) > 0 ? 'ahead' : 'current';
    return { nodeId: n.nodeId, live: n.live, version, status, slots: n.slots ?? null };
  });
  const drifted = rows.filter(r => r.status === 'behind' || r.status === 'unreported').map(r => r.nodeId);
  // The rejoin a drifted node needs is topology-shaped: a pool worker reports
  // again on its next worker join, a standalone node on its next `phm node
  // join` — beats renew sessions but never re-stamp caps either way.
  const rejoinNote = topology === 'standalone'
    ? 'they report again after they re-join'
    : 'they report again after their next worker join';
  // A standalone re-join is not a formality: `phm node join` replaces the whole
  // advertised profile, so a bare repeat would drop explicit --caps and the
  // --slots bound the node last advertised — and a live session refuses the
  // join outright. Each drifted node therefore gets its own step naming the
  // profile-restoring command (owners, caps and slots back; the phm-<version>
  // cap re-derives from the running build) and, while the session is live,
  // the leave that must end it first.
  const viewed = new Map(nodes.map(n => [n.nodeId, n]));
  const rejoinStep = (id: string): string => {
    const src = viewed.get(id);
    const hint = src !== undefined && opts.rejoin !== undefined ? opts.rejoin(src)
      : `phm node join --node ${id} --owner <scope>`;
    if (src?.live !== true) return `  node ${id}: ${hint}`;
    return src.session === undefined
      ? `  node ${id} (live — end its session first): ${hint}`
      : `  node ${id} (live — end it first: \`phm node leave --node ${id} --session ${src.session}\`): ${hint}`;
  };
  const steps = comparable === null ? [
    'Plan only: this command never updates, restarts or edits any node.',
    target === null
      ? 'No comparison target: this build\'s phm version could not be determined, so reported versions read "unknown" rather than a drift verdict. Pass --target <x.y.z> to compare, or repair this install.'
      : `Comparison target ${target} is not a comparable release version, so reported versions read "unknown". Pass --target <x.y.z>.`,
    ...(drifted.length ? [`Nodes marked "unreported" predate version reporting or have not joined; ${rejoinNote}.`] : []),
  ] : drifted.length ? topology === 'standalone' ? [
    'Plan only: this command never updates, restarts or edits any node.',
    'Update this machine\'s Phantom install through its normal install path (reviewed build, no copied credentials) — every node in this registry runs on this host.',
    'Then re-join each drifted node so it advertises the new build — a re-join replaces the advertised profile, so each command keeps the owners, caps and slots the node last advertised; a live session must end first (the leave its `phm node status` line names, or let it expire):',
    ...drifted.map(rejoinStep),
    'Re-run this plan: a node reports its version again only after it re-joins; "unreported" means it predates version reporting or has not joined.',
  ] : [
    'Plan only: this command never updates, restarts or edits any node.',
    'Update the primary and backup hosts first, one at a time, so the pool keeps a witness.',
    'Then update each drifted worker host through its normal install path (reviewed build, no copied credentials).',
    'Re-run this plan: a node reports its version again only after its next worker join; "unreported" means it predates version reporting or has not joined.',
  ] : ['No drift: every reporting node matches the target.'];
  return { schemaVersion: 1, dryRun: true, executable: false, target, nodes: rows, drifted, steps };
}
