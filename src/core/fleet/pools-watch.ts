/**
 * `phm pools --watch`: the pools.v1 view re-read on an interval so usage can be spent down as it happens.
 *
 * Each frame is a fresh read of the resource ledger and stored usage readings (nothing is cached between frames),
 * led by one alert line per pool whose current reading projects more than POOLS_WASTE_ALERT_PCT unused at its reset,
 * with the burn it needs (remaining over hours to reset) beside the burn it has. Text frames redraw the terminal;
 * `--json` writes one pools.v1 object per line (NDJSON) so an agent can follow the same stream.
 *
 * Read-only: the watch never changes a lane, a target or the queue. It stops on the abort signal (Ctrl-C) or after
 * `frames` frames, and a frame that fails to read is reported in place and retried at the next interval.
 */
import { poolLabel } from '../usage/runway.js';
import { scrubPrivateText } from '../util/scrub.js';
import { formatPoolsText, POOLS_WASTE_ALERT_PCT, type PoolRow, type PoolsViewV1 } from './pools-view.js';

export const POOLS_WATCH_DEFAULT_INTERVAL_S = 30;
/** Below this the ledger is re-read faster than any sensor writes it. */
export const POOLS_WATCH_MIN_INTERVAL_S = 5;
export const POOLS_WATCH_MAX_INTERVAL_S = 3_600;
/** Clear the screen and home the cursor. Only written to a terminal. */
const CLEAR = '\u001b[2J\u001b[H';

/** Whole seconds within the allowed range, or null for anything else ("10s", "1.5", "0"). */
export function parsePoolsWatchInterval(raw: string | undefined): number | null {
  if (raw === undefined || !/^\d{1,5}$/.test(raw)) return null;
  const seconds = Number(raw);
  return seconds >= POOLS_WATCH_MIN_INTERVAL_S && seconds <= POOLS_WATCH_MAX_INTERVAL_S ? seconds : null;
}

const pct = (value: number | null): string => value === null ? 'unknown' : `${value}%/h`;

/** One line per pool with `wasteAlert`, largest projected waste first. Empty when nothing would be wasted. */
export function poolsWatchAlerts(view: Pick<PoolsViewV1, 'pools'>): string[] {
  return view.pools
    .filter((row): row is PoolRow & { projectedUnusedPct: number } => row.wasteAlert && row.projectedUnusedPct !== null)
    .sort((a, b) => b.projectedUnusedPct - a.projectedUnusedPct || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map(row => {
      const hours = row.hoursLeft === null ? 'unknown' : `${Math.max(1, Math.round(row.hoursLeft))} h`;
      const held = row.held === true ? '; lane is held' : '';
      return `ALERT ${row.label ?? poolLabel(row.id)}: ${Math.round(row.projectedUnusedPct)}% will go unused at reset in ${hours} `
        + `(burn ${pct(row.burnPctPerHour)}, needs ${pct(row.burnTargetPctPerHour)}${held})`;
    });
}

/** One text frame: a header naming the cadence, the alerts (or that there are none), then `phm pools --text`. */
export function formatPoolsWatchFrame(view: PoolsViewV1, intervalS: number): string {
  const alerts = poolsWatchAlerts(view);
  const known = view.pools.filter(row => row.wasteRisk !== 'unknown').length;
  const head = `phm pools --watch: every ${intervalS} s, Ctrl-C to stop. Alerts when a pool would leave over ${POOLS_WASTE_ALERT_PCT}% unused.`;
  const status = alerts.length > 0 ? alerts
    : [known > 0 ? `No pool is projected to leave over ${POOLS_WASTE_ALERT_PCT}% unused.` : 'No pool has a current reading, so waste is unknown.'];
  return [head, ...status, '', formatPoolsText(view)].join('\n');
}

export interface PoolsWatchOptions {
  /** Reads a fresh pools.v1 view; called once per frame. */
  read: () => Promise<PoolsViewV1>;
  write: (text: string) => void;
  intervalS: number;
  json: boolean;
  /** Redraw in place (text only); false appends frames, for a pipe or a log. */
  clear: boolean;
  signal?: AbortSignal;
  /** Stop after this many frames; absent runs until the signal aborts. */
  frames?: number;
  /** Waits between frames; resolves early when the signal aborts. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal?.aborted) { resolve(); return; }
    const timer = setTimeout(done, ms);
    function done() { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); }
    signal?.addEventListener('abort', done, { once: true });
  });
}

/** Runs the watch loop. Returns the number of frames written. */
export async function runPoolsWatch(options: PoolsWatchOptions): Promise<number> {
  const sleep = options.sleep ?? abortableSleep;
  let written = 0;
  while (!options.signal?.aborted && (options.frames === undefined || written < options.frames)) {
    let frame: string;
    try {
      const view = await options.read();
      frame = options.json ? JSON.stringify(view) : formatPoolsWatchFrame(view, options.intervalS);
    } catch (error) {
      // A failed read is said in place and retried; it never ends the watch or prints a stale view as current.
      const message = scrubPrivateText(error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').slice(0, 200);
      frame = options.json ? JSON.stringify({ schema: 'pools.watch.error.v1', at: new Date().toISOString(), error: message })
        : `phm pools --watch: could not read pools (${message}); retrying in ${options.intervalS} s.`;
    }
    if (options.signal?.aborted) break;
    options.write(`${!options.json && options.clear ? CLEAR : ''}${frame}\n`);
    written += 1;
    if (options.frames !== undefined && written >= options.frames) break;
    await sleep(options.intervalS * 1_000, options.signal);
  }
  return written;
}
