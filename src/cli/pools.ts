/** `phm pools`: thin argv layer over the fleet view and connector commands. */
import { refuseUsage } from './errors.js';

export const POOLS_USAGE = `Usage: phm pools [--text]
One row per resource: used percent, reset time, hours left, burn per hour
(slope of the last 6 h of readings, with its reading count), the burn target
(what is left over the hours to reset: spend at this rate to end at about 100%), projected unused
percent at reset, wasteAlert (over 10% would go unused), when it runs empty, a plain-words verdict ("empty about 3 PM
Thu, 27 h before reset: slow down" or "40% will go unused: add work"), waste risk, running jobs against the slot
target, the reader behind the reading, its as-of time and any per-model windows.
JSON (pools.v1) by default; --text for people. Most at risk first, then soonest reset.
A stale or missing reading is unknown with a reason, never zero.

Usage: phm pools --watch [--interval <seconds>] [--json]
The same view, re-read every --interval seconds (default 30, 5 to 3600) until Ctrl-C. Each frame opens with one
ALERT line per pool that would leave over 10% unused at its reset, with the burn it has and the burn it needs.
Text redraws the terminal (appends frames when stdout is not a terminal); --json writes one pools.v1 object per line.
Read-only.

Usage: phm pools spenddown [--text]
One row per plan for a spend-down chart: used_frac, reset_at, even_pace_frac (where a straight line
from the last reset would be now), projected_at_reset and a verdict in plain words ("spending on pace",
"behind: will waste ~12%", "exhausted until Fri 6 PM", "refilled, lane idle", "unknown: no reading"). Also running
jobs against the slot target and rows queued for the lane. JSON (pools.spenddown.v1) by default; --text for people.

Usage: phm pools waste [--json]
Which pool is about to waste included usage, and the one fix, in plain words: "Gemini: 85% will go unused in 5 h.
Sign in to Gemini once: run gemini in a terminal." Flags a pool that resets within 12 h and has waste risk high or
at least 25% projected unused. A pool with no current reading is listed as unknown, never flagged. When the fix needs
you (a one-time sign-in) it is also put on the phone Asks card. People text by default; --json is pools.waste.v1.

Usage: phm pools discover [--json]
       phm pools nodes [--sync <ssh-alias>] [--json]
       phm pools add <id|file> [--json]
       phm pools test <id> [--json]
       phm pools remove <id> [--json]
Discover verifies logins in the headless usage browser and refreshes this node.
Run it on each node holding a login, then sync its trusted SSH alias.
Add registers a reader manifest. Remove deletes its local registration.
Test runs every configured reader and reports its readings and selection.`;

export async function cmdPools(args: string[]): Promise<number> {
  if (args.some(a => a === '--help' || a === '-h' || a === 'help')) { console.log(POOLS_USAGE); return 0; }
  if (['discover', 'nodes', 'add', 'test', 'remove'].some(verb => verb === args[0])) {
    return (await import('./pools-connectors.js')).cmdPoolConnectors(args);
  }
  const spenddown = args[0] === 'spenddown';
  if (args[0] === 'waste') {
    const flags = args.slice(1);
    if (flags.some(a => a !== '--text' && a !== '--json')) return refuseUsage('pools waste', flags, POOLS_USAGE);
    const { readPoolsWaste, formatPoolsWasteText } = await import('../core/fleet/pools-waste.js');
    const waste = await readPoolsWaste();
    await (await import('../core/fleet/asks-sync.js')).syncAsks().catch(() => null);
    console.log(flags.includes('--json') ? JSON.stringify(waste, null, 2) : formatPoolsWasteText(waste));
    return 0;
  }
  if (!spenddown && args.includes('--watch')) return watch(args);
  const flags = spenddown ? args.slice(1) : args;
  if (flags.some(a => a !== '--text' && a !== '--json')) {
    return refuseUsage(spenddown ? 'pools spenddown' : 'pools', flags, POOLS_USAGE, !spenddown && flags.includes('--interval')
      ? { reason: '--interval only applies with --watch. Run `phm pools --watch --interval 30`.' } : {});
  }
  const { formatPoolsText } = await import('../core/fleet/pools-view.js');
  const now = Date.now();
  const view = await readView(now);
  if (spenddown) {
    const { readSpendDown, formatSpendDownText } = await import('../core/fleet/pools-spenddown.js');
    const chart = await readSpendDown(view, { nowMs: now });
    console.log(flags.includes('--text') ? formatSpendDownText(chart) : JSON.stringify(chart, null, 2));
    return 0;
  }
  console.log(flags.includes('--text') ? formatPoolsText(view) : JSON.stringify(view, null, 2));
  return 0;
}

async function readView(now: number) {
  const [{ readResourceLedger }, { buildPoolsView }, { readUsageSamples }, { readLiveCaps }] = await Promise.all([
    import('../core/fleet/runs-resource-ledger.js'), import('../core/fleet/pools-view.js'), import('../core/fleet/usage-history.js'),
    import('../core/fleet/model-caps.js'),
  ]);
  return buildPoolsView(await readResourceLedger({ now: () => now }), now, await readUsageSamples({ nowMs: now }), await readLiveCaps(now));
}

async function watch(args: string[]): Promise<number> {
  const { parsePoolsWatchInterval, runPoolsWatch, POOLS_WATCH_DEFAULT_INTERVAL_S, POOLS_WATCH_MIN_INTERVAL_S, POOLS_WATCH_MAX_INTERVAL_S } = await import('../core/fleet/pools-watch.js');
  let intervalS = POOLS_WATCH_DEFAULT_INTERVAL_S;
  let json = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--watch' || arg === '--text') continue;
    if (arg === '--json') { json = true; continue; }
    const parsed = arg === '--interval' ? parsePoolsWatchInterval(args[++i]) : null;
    if (parsed === null) {
      return refuseUsage('pools', args, POOLS_USAGE, arg === '--interval'
        ? { reason: `--interval takes whole seconds from ${POOLS_WATCH_MIN_INTERVAL_S} to ${POOLS_WATCH_MAX_INTERVAL_S}, e.g. \`phm pools --watch --interval ${POOLS_WATCH_DEFAULT_INTERVAL_S}\`.` } : {});
    }
    intervalS = parsed;
  }
  const stop = new AbortController();
  const onSignal = () => stop.abort();
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  try {
    await runPoolsWatch({ read: () => readView(Date.now()), write: text => process.stdout.write(text), intervalS, json,
      clear: process.stdout.isTTY === true, signal: stop.signal });
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
  return 0;
}
