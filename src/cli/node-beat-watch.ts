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
 * reports — while usage and auth are never invented: an unreported node stays
 * unknown. A held or unmeasurable sample is simply omitted that pass; a hold the
 * sample schema cannot express (cpu-*, host-slots-*) still advertises --slots 0,
 * the same zero bound the pool worker sends, so the node holds admission instead
 * of keeping its last reported slots or reading unbounded.
 *
 * A measured hold is otherwise invisible in the watch's own output — every pass
 * prints the same heartbeat line whether the node takes work or is parked — so
 * each hold transition is announced once: on entry, on a reason change, when it
 * clears, and when measurement stops. A caller-supplied --capacity leaves the
 * hold unknown every pass, so the watch never claims a hold it did not measure.
 */
import { readNodeCapacity, sampleHostStats, type NodeCapacity } from '../core/drive/nodes/capacity.js';
import { nodeBeatCapacity } from '../core/drive/nodes/capacity-sample.js';
import { isHostStats, type HostStats } from '../core/drive/nodes/state.js';
import { parseNodeWatchFlags, runNodeWatchLoop } from './node-watch.js';

/** Same bound the pool worker applies to one host-stats sample. */
const HOST_STATS_MAX_BYTES = 64 * 1024;

export interface NodeBeatWatchDeps {
  /** One beat pass; defaults to the `phm node beat` dispatch (pool-aware). */
  run?: (args: string[]) => Promise<number>;
  measure?: () => NodeCapacity;
  hostStats?: () => HostStats;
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

/** Plain words for every measured hold `readNodeCapacity` can report — the four
 * the beat sample carries plus the four it cannot express (cpu-*, host-slots-*),
 * which reach the operator only through this watch's own announcement. */
const HELD_WORDS: Record<string, string> = {
  'memory-unmeasured': 'memory not measured',
  'memory-pressure': 'memory pressure',
  'disk-unmeasured': 'disk not measured',
  'disk-pressure': 'disk pressure',
  'cpu-unmeasured': 'cpu not measured',
  'cpu-pressure': 'cpu pressure',
  'host-slots-unmeasured': 'host slots not measured',
  'host-slots-exhausted': 'host slots exhausted',
};

interface BeatArgs {
  args: string[];
  /** The hold this pass's measurement reported; undefined when the watch did
   * not measure — a caller-supplied --capacity or a failed measurement. */
  held: NodeCapacity['held'] | undefined;
}

/** One beat's arguments: the caller's flags plus a freshly measured capacity sample
 * and host stats, each only when the caller did not supply that flag. */
function beatArgs(base: string[], deps: NodeBeatWatchDeps): BeatArgs {
  const args = [...base];
  let held: NodeCapacity['held'] | undefined;
  if (!hasFlag(base, '--capacity')) {
    try {
      const report = nodeBeatCapacity((deps.measure ?? readNodeCapacity)(),
        { ...(deps.now ? { now: deps.now } : {}), ...(deps.host ? { host: deps.host } : {}) });
      held = report.held;
      if (report.sample) args.push('--capacity', JSON.stringify(report.sample));
      // The pool worker zeroes its advertised slots on every hold
      // (routerSlots in worker.ts); a standalone keep-alive must do the same for
      // the holds the sample cannot carry, or the node keeps its last bound —
      // or none — and the router keeps assigning it work it measured as held.
      // An explicit --slots still wins, and a measurement that throws stays
      // unknown rather than held.
      else if (report.omit === 'unreportable-held' && !hasFlag(base, '--slots')) args.push('--slots', '0');
    } catch { /* unmeasured capacity stays absent: the node reads unknown, never a guess */ }
  }
  if (!hasFlag(base, '--host-stats')) {
    try {
      const stats = (deps.hostStats ?? sampleHostStats)();
      const encoded = JSON.stringify(stats);
      if (isHostStats(stats) && encoded.length <= HOST_STATS_MAX_BYTES) args.push('--host-stats', encoded);
    } catch { /* host stats are advisory; a failed sample is simply not sent */ }
  }
  return { args, held };
}

/** What the watch last told the operator about this node's measured capacity. */
type CapacityWatchState = { kind: 'hold'; reason: string } | { kind: 'ready' } | { kind: 'unknown' };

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
  // argsFor runs immediately before each pass's run, so passHeld always carries
  // the hold that pass's own measurement reported — never a stale or guessed one.
  let passHeld: NodeCapacity['held'] | undefined;
  let announced: CapacityWatchState | null = null;
  const announce = (state: CapacityWatchState) => {
    if (json) {
      const event = state.kind === 'hold' ? 'capacity-held' : state.kind === 'ready' ? 'capacity-cleared' : 'capacity-unknown';
      log(JSON.stringify({ schemaVersion: 1, command: 'beat',
        watch: { event, ...(state.kind === 'hold' ? { held: state.reason } : {}) } }));
      return;
    }
    if (state.kind === 'hold') {
      log(`capacity held: ${HELD_WORDS[state.reason] ?? state.reason} — this node advertises no free job slots until it clears ('phm node status' reports the same hold).`);
    } else if (state.kind === 'ready') {
      log('capacity hold cleared — the node advertises its measured slots again.');
    } else {
      log('capacity measurement unavailable — the node\'s hold state is unknown until a fresh sample lands.');
    }
  };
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
      if (code !== 0) return code;
      const state: CapacityWatchState = passHeld === undefined ? { kind: 'unknown' }
        : passHeld === null ? { kind: 'ready' } : { kind: 'hold', reason: passHeld };
      // Announce a hold's entry, a reason change, and the exit — silent while
      // the same verdict repeats, and silent for ready/unknown unless a hold
      // was announced (a first-pass 'unknown' is startup, not news).
      const sameHold = announced?.kind === 'hold' && state.kind === 'hold' && announced.reason === state.reason;
      if (!sameHold && (state.kind === 'hold' || announced?.kind === 'hold')) announce(state);
      announced = state;
      return code;
    },
    argsFor: base => {
      const pass = beatArgs(base, deps);
      passHeld = pass.held;
      return pass.args;
    },
    sleep: deps.sleep,
    signal: deps.signal,
    log,
  });
}
