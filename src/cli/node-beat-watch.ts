/**
 * `phm node beat --watch [--every <seconds>]`: keep this node's session alive by
 * repeating the ordinary beat on an interval. Each pass is exactly one
 * `phm node beat` through the normal dispatch, so a pooled Mac still reaches the
 * primary through the usual delegation and every refusal keeps its error
 * envelope. The watch flags are consumed here and never forwarded, so an older
 * primary or store parser never sees them.
 *
 * Capacity and host stats are re-measured on this machine each pass unless the
 * caller passed those flags explicitly — the same fresh samples the pool worker
 * reports — while usage is self-reported only when it can be derived: the live
 * claims the standalone registry says this session holds over this pass's
 * measured slot budget, the pool worker's own formula, so planRoutes' load
 * ranking sees a standalone node's real utilization instead of usage=0 on every
 * beat that never passed --usage. An unmeasurable pass — a pinned --capacity, a
 * failed probe, a held node's zero slots, a pool Mac whose claims live on the
 * primary's witness — leaves the flag off and the node reads unknown, never a
 * guessed load; auth is never invented either.
 *
 * A measured hold is easy to miss in that loop. The beat line names a hold the
 * sample can store, and repeats it every pass; a hold the sample cannot express
 * (cpu-*, host-slots-*) arrives only as zero slots. Each hold transition is
 * announced once — on entry, on a reason change, when it clears, and when
 * measurement stops — so the watch says why the node takes no work. A
 * caller-supplied --capacity leaves the hold unknown, and the watch never
 * claims a hold it did not measure.
 */
import { join } from 'node:path';
import { readNodeCapacity, type NodeCapacity } from '../core/drive/nodes/capacity.js';
import { sampleNodeHostStats } from '../core/drive/nodes/host-stats.js';
import { sweepNodeApps } from '../core/drive/nodes/app-lifecycle.js';
import { nodeBeatCapacity } from '../core/drive/nodes/capacity-sample.js';
import { readLocalNodesState } from '../core/drive/nodes/local-store.js';
import { sessionClaims } from '../core/drive/nodes/router.js';
import { isHostStats, type HostStats } from '../core/drive/nodes/state.js';
import { ashlrHome } from '../core/cloud/store.js';
import { canonicalPath, privateDirectory } from '../core/universe/artifacts.js';
import { hasNodePool } from './node-pool.js';
import { parseNodeWatchFlags, runNodeWatchLoop } from './node-watch.js';

/** Same bound the pool worker applies to one host-stats sample. */
const HOST_STATS_MAX_BYTES = 64 * 1024;

export interface NodeBeatWatchDeps {
  /** One beat pass; defaults to the `phm node beat` dispatch (pool-aware). */
  run?: (args: string[]) => Promise<number>;
  /** Session-expired recovery: return the session to beat with next (a fresh
   * rejoin or an adopted live one), or null to stop the watch. Production
   * wires the standalone registry's last-profile rejoin; a pool Mac passes
   * nothing because its sessions live on the primary's witness. */
  rejoin?: (nodeId: string) => Promise<number | null>;
  measure?: () => NodeCapacity;
  hostStats?: () => HostStats;
  /** This node's live claim count for the derived --usage report — the same
   * active-over-measured-slots permille the pool worker sends. Answers null
   * when the count cannot be read (a pool Mac's claims live on the primary's
   * witness, an unreadable or absent store, an unknown session): the flag
   * stays off and the node reads unknown, never a guessed load. */
  claims?: (nodeId: string, session: number, now: number) => number | null;
  /** Injectable for tests; production waits on a timer the stop signal can cut short. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  host?: () => string;
  log?: (line: string) => void;
  error?: (line: string) => void;
  /** Test seam: an aborted signal stops the loop exactly like SIGINT/SIGTERM. */
  signal?: AbortSignal;
}

function hasFlag(args: string[], name: string): boolean {
  return args.some(a => a === name || a.startsWith(`${name}=`));
}

/** `--capacity`/`--host-stats` with an empty value — the `$(phm node measure)`
 * paste on a held machine — pin no sample. Drop them before the pass measures
 * so the empty flag neither suppresses the fresh sample nor reaches the beat
 * parser beside the injected one (a duplicate-flag refusal). `--slots` is
 * untouched: an empty value there is malformed and must still be refused. */
function dropEmptySampleFlags(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--capacity=' || a === '--host-stats=') continue;
    if ((a === '--capacity' || a === '--host-stats') && args[i + 1] === '') { i++; continue; }
    out.push(a);
  }
  return out;
}

/** The default claims read for a standalone beat's usage report: this
 * machine's own node registry is the authority — a pool-configured Mac's
 * beats reach the primary's witness (or carry the worker's own --usage), so
 * the provider answers null there and the flag stays unreported. Any read
 * failure degrades the same way: unknown stays unknown, never a crash — a
 * beat must never die on its own telemetry. */
export function standaloneClaims(nodeId: string, session: number, now: number): number | null {
  try {
    if (hasNodePool()) return null;
    const state = readLocalNodesState(privateDirectory(canonicalPath(join(ashlrHome(), 'nodes'))));
    if (state === null || state.pool !== undefined) return null;
    return sessionClaims(state, nodeId, session, now);
  } catch { return null; }
}

/** Plain words for every measured hold `readNodeCapacity` can report. The four
 * the beat sample stores also appear on the beat line; cpu-* and host-slots-*
 * have no sample form, so this watch's announcement is where they are named. */
const HELD_WORDS: Record<Exclude<NodeCapacity['held'], null>, string> = {
  'memory-unmeasured': 'memory not measured',
  'memory-pressure': 'memory pressure',
  'disk-unmeasured': 'disk not measured',
  'disk-pressure': 'disk pressure',
  'cpu-unmeasured': 'cpu not measured',
  'cpu-pressure': 'cpu pressure',
  'host-slots-unmeasured': 'host slots not measured',
  'host-slots-exhausted': 'host slots exhausted',
};

/** The capacity verdict one successful watch pass can tell the operator. */
type CapacityWatchState =
  | { kind: 'hold'; reason: Exclude<NodeCapacity['held'], null> }
  | { kind: 'ready' }
  | { kind: 'unknown' };

type CapacityWatchEvent = 'capacity-held' | 'capacity-cleared' | 'capacity-unknown';

interface BeatPassMeasurement {
  readonly flags: [string, string][];
  /** null when this pass measured the node ready. undefined when it did not
   * measure — a caller-supplied --capacity, or a probe that threw — so the
   * watch never claims a hold it did not take itself. */
  readonly held: NodeCapacity['held'] | undefined;
}

function capacityWatchState(held: NodeCapacity['held'] | undefined): CapacityWatchState {
  if (held === undefined) return { kind: 'unknown' };
  if (held === null) return { kind: 'ready' };
  return { kind: 'hold', reason: held };
}

function capacityWatchEvent(state: CapacityWatchState): CapacityWatchEvent {
  switch (state.kind) {
    case 'hold': return 'capacity-held';
    case 'ready': return 'capacity-cleared';
    case 'unknown': return 'capacity-unknown';
    default: {
      const _exhaustive: never = state;
      return _exhaustive;
    }
  }
}

/** A hold's entry, a reason change, or the exit from a hold. The same verdict
 * repeating is silent, and ready or unknown is silent unless a hold was
 * announced — a first-pass unknown is startup, not news. */
function shouldAnnounceCapacity(previous: CapacityWatchState | null, state: CapacityWatchState): boolean {
  if (previous?.kind === 'hold' && state.kind === 'hold' && previous.reason === state.reason) return false;
  return state.kind === 'hold' || previous?.kind === 'hold';
}

function announceCapacityWatch(state: CapacityWatchState, out: { json: boolean; log: (line: string) => void }): void {
  if (out.json) {
    out.log(JSON.stringify({ schemaVersion: 1, command: 'beat',
      watch: { event: capacityWatchEvent(state), ...(state.kind === 'hold' ? { held: state.reason } : {}) } }));
    return;
  }
  switch (state.kind) {
    case 'hold':
      out.log(`capacity held: ${HELD_WORDS[state.reason]} — this node advertises no free job slots until it clears ('phm node status' reports the same hold).`);
      return;
    case 'ready':
      out.log('capacity hold cleared — the node advertises its measured slots again.');
      return;
    case 'unknown':
      out.log('capacity measurement unavailable — the node\'s hold state is unknown until a fresh sample lands.');
      return;
    default: {
      const _exhaustive: never = state;
      return _exhaustive;
    }
  }
}

/** The fresh machine samples one beat reports, plus the hold that measurement
 * actually took. Capacity and host stats are measured on this machine — never
 * invented, never read off another node — so a paced (non-watch) beater reports
 * the same honest samples the watch loop sends each pass. A measurement that
 * throws or cannot be expressed stays absent: unknown, never a guess; an
 * unreportable hold still advertises --slots 0, the same zero bound the pool
 * worker sends, unless the caller set --slots. `target` names the node/session
 * the beat is for; with it and a fresh measured slot budget, the pass also
 * self-reports --usage as live claims over measured slots — the pool worker's
 * formula — unless the caller passed --usage or the claims read answers null. */
function measureBeatPass(has: (name: string) => boolean, deps: NodeBeatWatchDeps,
  target?: { nodeId?: string; session?: number }): BeatPassMeasurement {
  const flags: [string, string][] = [];
  // The fresh measurement's slot budget is the usage denominator — the same
  // measured capacity.slots the pool worker divides its active count by. It
  // stays null when this pass did not measure (a pinned --capacity or a failed
  // probe), so usage is never derived against a stale or caller-pinned bound.
  let measuredSlots: number | null = null;
  let held: NodeCapacity['held'] | undefined;
  if (!has('--capacity')) {
    try {
      const capacity = (deps.measure ?? readNodeCapacity)();
      if (Number.isFinite(capacity.slots) && capacity.slots > 0) measuredSlots = capacity.slots;
      const report = nodeBeatCapacity(capacity,
        { ...(deps.now ? { now: deps.now } : {}), ...(deps.host ? { host: deps.host } : {}) });
      held = report.held;
      if (report.sample) flags.push(['--capacity', JSON.stringify(report.sample)]);
      // The pool worker zeroes its advertised slots on every hold
      // (routerSlots in worker.ts); a standalone keep-alive must do the same for
      // the holds the sample cannot carry, or the node keeps its last bound —
      // or none — and the router keeps assigning it work it measured as held.
      // An explicit --slots still wins, and a measurement that throws stays
      // unknown rather than held.
      else if (report.omit === 'unreportable-held' && !has('--slots')) flags.push(['--slots', '0']);
    } catch { /* unmeasured capacity stays absent: the node reads unknown, never a guess */ }
  }
  if (!has('--host-stats')) {
    try {
      if (!deps.hostStats) sweepNodeApps();
      const stats = (deps.hostStats ?? sampleNodeHostStats)();
      const encoded = JSON.stringify(stats);
      if (isHostStats(stats) && encoded.length <= HOST_STATS_MAX_BYTES) flags.push(['--host-stats', encoded]);
    } catch { /* host stats are advisory; a failed sample is simply not sent */ }
  }
  // --usage is the one report the machine cannot measure locally: the claim
  // count lives in the node registry, not in host stats. When this pass
  // measured a slot budget and the claims read answers a count, the beat
  // self-reports active-over-slots permille — capped at 1000 like the pool
  // worker — so routing's load ranking sees this node's real utilization
  // instead of treating every standalone beat as zero load. Every gap —
  // pinned --usage, pinned --capacity, failed measurement, held node's zero
  // slots, pool Mac, unreadable store, unknown session — leaves the flag off:
  // unreported stays unknown, never a guessed load.
  if (!has('--usage') && measuredSlots !== null && target?.nodeId !== undefined &&
      target.session !== undefined && deps.claims !== undefined) {
    const active = deps.claims(target.nodeId, target.session, (deps.now ?? Date.now)());
    if (active !== null && Number.isSafeInteger(active) && active >= 0) {
      flags.push(['--usage', String(Math.min(1000, Math.round(active / measuredSlots * 1000)))]);
    }
  }
  return { flags, held };
}

/** The fresh machine samples one beat reports, as [flag, value] pairs, each only
 * when the caller did not supply that flag (`has`). */
export function beatMeasurementFlags(has: (name: string) => boolean, deps: NodeBeatWatchDeps,
  target?: { nodeId?: string; session?: number }): [string, string][] {
  return measureBeatPass(has, deps, target).flags;
}

/** One beat's arguments: the caller's flags plus the fresh samples above, and
 * the hold that pass measured (undefined when it did not measure). */
function beatArgs(base: string[], deps: NodeBeatWatchDeps, target: { nodeId?: string; session?: number }):
  { args: string[]; held: NodeCapacity['held'] | undefined } {
  const kept = dropEmptySampleFlags(base);
  const args = [...kept];
  const measured = measureBeatPass(flag => hasFlag(kept, flag), deps, target);
  for (const [name, value] of measured.flags) args.push(name, value);
  return { args, held: measured.held };
}

/** The production session-expired recovery for a standalone watch: undefined
 * on a pool Mac — its sessions live on the primary's witness, not this store —
 * or when the hook cannot be built. Everything else delegates to the fleet
 * layer's last-profile rejoin against this machine's own registry. */
async function defaultSessionRejoin(): Promise<NodeBeatWatchDeps['rejoin']> {
  try {
    const { hasNodePool } = await import('./node-pool.js');
    if (hasNodePool()) return undefined;
    const { rejoinStandaloneSession } = await import('./node-fleet.js');
    return nodeId => rejoinStandaloneSession(nodeId);
  } catch { return undefined; }
}

export async function cmdNodeBeatWatch(args: string[], deps: NodeBeatWatchDeps = {}): Promise<number> {
  const json = args.includes('--json');
  const log = deps.log ?? ((line: string) => console.log(line));
  const errorOut = deps.error ?? ((line: string) => console.error(line));
  const parsed = parseNodeWatchFlags(args);
  if ('error' in parsed) {
    const fix = 'Run: phm node beat --help';
    if (json) {
      log(JSON.stringify({ schemaVersion: 1, command: 'beat', error: { code: 'usage', message: parsed.error, fix } }));
    } else errorOut(`${parsed.error} Fix: ${fix}`);
    return 2;
  }
  // --session is rewritten per pass so a session-expired rejoin flows into the
  // next beat without restarting the watch; --node never changes on rejoin.
  const base: string[] = [];
  let nodeId: string | undefined;
  let session: number | undefined;
  let sessionSeen = false;
  for (let i = 0; i < parsed.base.length; i++) {
    const arg = parsed.base[i]!;
    // Only a well-formed session is lifted out for rewriting; anything else —
    // a bad value, or a second --session the beat parser must refuse as a
    // duplicate — stays in the args so the parser names it.
    if (!sessionSeen && arg === '--session') {
      const value = parsed.base[i + 1];
      if (value !== undefined && /^\d+$/.test(value)) { session = Number(value); sessionSeen = true; i++; continue; }
      base.push(arg);
      continue;
    }
    if (!sessionSeen && arg.startsWith('--session=')) {
      const value = arg.slice('--session='.length);
      if (/^\d+$/.test(value)) { session = Number(value); sessionSeen = true; continue; }
      base.push(arg);
      continue;
    }
    if (arg === '--node') nodeId = parsed.base[i + 1];
    else if (arg.startsWith('--node=')) nodeId = arg.slice('--node='.length);
    base.push(arg);
  }
  const beatBase = () => [...base, ...(session === undefined ? [] : ['--session', String(session)])];
  const rejoin = deps.rejoin ?? await defaultSessionRejoin();
  // The derived --usage read defaults to this machine's standalone registry —
  // the same authority the beats themselves write — unless the caller pinned
  // a claims seam. A pool Mac's provider answers null inside, so a pooled
  // watch never reports a count read off the wrong store.
  const claims = deps.claims ?? standaloneClaims;
  // argsFor runs immediately before each pass's run, so passHeld always carries
  // the hold that pass's own measurement reported — never a stale or guessed one.
  let passHeld: NodeCapacity['held'] | undefined;
  let announced: CapacityWatchState | null = null;
  const inner = deps.run ?? (async (beat: string[]) => {
    void import('../core/fleet/fleet-replica.js')
      .then(({ syncFleetReplica }) => syncFleetReplica())
      .catch(() => undefined);
    return (await import('./node-fleet.js')).cmdNodeFleet('beat', beat);
  });
  return runNodeWatchLoop({
    command: 'beat',
    flags: parsed,
    stoppedText: 'Heartbeat stopped; the node session expires on its own within 30 seconds.',
    run: async beat => {
      const code = await inner(beat);
      // A beat that did not land did not apply the hold. Leave the last
      // announcement in place so a later success still reports the transition.
      if (code !== 0) return code;
      const state = capacityWatchState(passHeld);
      if (shouldAnnounceCapacity(announced, state)) announceCapacityWatch(state, { json, log });
      announced = state;
      return code;
    },
    // nodeId/session are read per pass, not captured once: a session-expired
    // rejoin rewrites `session`, and the next pass's usage must count the new
    // session's claims — the record the beat itself will renew.
    argsFor: () => {
      const pass = beatArgs(beatBase(), { ...deps, claims }, { nodeId, session });
      passHeld = pass.held;
      return pass.args;
    },
    recover: rejoin !== undefined && nodeId !== undefined ? async (code: number) => {
      // Only an operational failure can be a dead session; usage errors (2)
      // and a still-live session's other exit-1 failures keep their exit.
      if (code !== 1 || session === undefined) return false;
      const next = await rejoin(nodeId);
      // The same session back means the beat failed for another reason; a
      // new or adopted session means the keep-alive can carry on.
      if (next === null || next === session) return false;
      session = next;
      if (json) log(JSON.stringify({ schemaVersion: 1, command: 'beat', watch: { rejoined: nodeId, session: next } }));
      else log(`Session expired; rejoined ${nodeId} as session ${next}.`);
      return true;
    } : undefined,
    sleep: deps.sleep,
    signal: deps.signal,
    log,
  });
}
