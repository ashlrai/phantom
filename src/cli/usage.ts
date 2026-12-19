/**
 * `ashlr usage` CLI command — M194: frontier-usage table.
 *
 * Usage:
 *   ashlr usage [--json]
 *
 * Prints a glanceable per-engine usage table:
 *   engine  calls/today  tokens/today  cost/today  window-state  used%  remaining  resets-in
 *
 * Data sources (all read-only, all local, never throws):
 *   - ~/.ashlr/fleet/quota.json        (dispatch ledger)
 *   - codex session files              (subscription rate limits)
 *   - ~/.claude/projects + .ashlr/runs (observability rollup for tokens/cost)
 *
 * With --json: preserves FrontierUsage and adds the desktop's spend snapshot.
 */

import { cmdUsageSensors } from './usage-sensors.js';
import { cmdUsagePools } from './usage-pools.js';
import { cmdUsageLive } from './usage-live.js';
import { cmdUsageResourceLive } from './usage-resource-live.js';
import { cmdUsageResourceEvidence } from './usage-resource-evidence.js';
import { cmdUsageHistory } from './usage-history.js';
import { makeColors, isTty } from './ui.js';
import { cliErrorMessage, reportCliError } from './errors.js';
import type { FrontierUsage } from '../core/usage/frontier-usage.js';
import type { SpendSnapshot } from '../core/usage/spend.js';

/** Additive CLI contract: legacy engine totals plus the desktop pool projection. */
export type UsageSnapshot = FrontierUsage & { spend: SpendSnapshot };

const { bold, dim, cyan, green, yellow, red } = makeColors(isTty());

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function fmtTokens(n: number | undefined): string {
  if (n === undefined || n === 0) return dim('—');
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000)     return `${(n / 1_000).toFixed(0)}k`;
  return String(n);
}

function fmtCost(n: number | undefined): string {
  if (n === undefined || n === 0) return dim('—');
  if (n < 0.01) return `<$0.01`;
  return `$${n.toFixed(2)}`;
}

function fmtResetIn(resetsAt: number | undefined): string {
  if (!resetsAt) return dim('—');
  const diffMs = resetsAt * 1000 - Date.now();
  if (diffMs <= 0) return dim('now');
  const h = Math.floor(diffMs / 3_600_000);
  const m = Math.floor((diffMs % 3_600_000) / 60_000);
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

function fmtState(
  state: 'active' | 'near' | 'exhausted' | 'unknown',
  usedPct: number,
): string {
  const pct = `${usedPct}%`;
  switch (state) {
    case 'active':    return green(pct);
    case 'near':      return yellow(pct);
    case 'exhausted': return red(pct);
    case 'unknown':   return dim('—');
  }
}

function usageBar(usedPct: number, width = 12): string {
  const filled = Math.round((Math.min(usedPct, 100) / 100) * width);
  const empty  = width - filled;
  const bar    = '█'.repeat(filled) + '░'.repeat(empty);
  if (usedPct >= 90) return red(bar);
  if (usedPct >= 80) return yellow(bar);
  return green(bar);
}

function pad(s: string, len: number): string {
  // Strip ANSI escape codes for width calculation.
  // eslint-disable-next-line no-control-regex -- ESC (\x1b) is the ANSI CSI introducer
  const plain = s.replace(/\x1b\[[0-9;]*m/g, '');
  return s + ' '.repeat(Math.max(0, len - plain.length));
}

// ---------------------------------------------------------------------------
// Render
// ---------------------------------------------------------------------------

function renderTable(usage: import('../core/usage/frontier-usage.js').FrontierUsage): void {
  console.log('');
  console.log(bold('  Frontier Usage') + dim(' — ' + new Date(usage.generatedAt).toLocaleTimeString()));
  console.log('');

  const COL_ENGINE  = 10;
  const COL_CALLS   = 8;
  const COL_TOKENS  = 10;
  const COL_COST    = 9;
  const COL_BAR     = 14;
  const COL_PCT     = 7;
  const COL_REMAIN  = 10;
  const COL_RESET   = 9;

  // Header
  const header = [
    pad(dim('engine'),  COL_ENGINE),
    pad(dim('calls'),   COL_CALLS),
    pad(dim('tokens'),  COL_TOKENS),
    pad(dim('cost'),    COL_COST),
    pad(dim('window'),  COL_BAR),
    pad(dim('used%'),   COL_PCT),
    pad(dim('remain'),  COL_REMAIN),
    pad(dim('resets'),  COL_RESET),
  ].join('  ');
  console.log('  ' + header);
  console.log('  ' + dim('─'.repeat(80)));

  if (usage.engines.length === 0) {
    console.log('  ' + dim('No frontier engines configured.'));
    console.log('');
    return;
  }

  for (const e of usage.engines) {
    const sw = e.subscriptionWindow;
    const bar = sw.state !== 'unknown' ? usageBar(sw.usedPct) : dim('░'.repeat(12));
    const row = [
      pad(cyan(String(e.engine)), COL_ENGINE),
      pad(String(e.callsToday),   COL_CALLS),
      pad(fmtTokens(e.tokensToday), COL_TOKENS),
      pad(fmtCost(e.costToday),   COL_COST),
      pad(bar,                    COL_BAR),
      pad(fmtState(sw.state, sw.usedPct), COL_PCT),
      pad(e.remainingEstimate !== undefined
            ? String(e.remainingEstimate) + (e.limit ? dim(`/${e.limit}`) : '')
            : dim('unlimited'),
          COL_REMAIN),
      pad(fmtResetIn(sw.resetsAt), COL_RESET),
    ].join('  ');
    console.log('  ' + row);
  }

  console.log('');

  // Legend / notes
  const notes: string[] = [];
  for (const e of usage.engines) {
    const sw = e.subscriptionWindow;
    if (sw.state === 'near' || sw.state === 'exhausted') {
      const wl = sw.windowLabel ? ` (${sw.windowLabel} window)` : '';
      notes.push(
        `  ${yellow('⚠')}  ${bold(String(e.engine))} subscription ${sw.usedPct}% used${wl}` +
        (sw.resetsAt ? ` — resets in ${fmtResetIn(sw.resetsAt)}` : ''),
      );
    }
    if (e.tokensToday === undefined && e.costToday === undefined) {
      notes.push(
        `  ${dim(`${e.engine}: no token/cost data (run \`ashlr serve\` to see Pulse for full history)`)}`,
      );
    }
  }
  for (const note of notes) {
    console.log(note);
  }
  if (notes.length > 0) console.log('');

  // Footnote for estimates
  const hasLimitedEngine = usage.engines.some((e) => e.limit !== undefined);
  if (hasLimitedEngine) {
    console.log(
      '  ' + dim('Calls are from the local quota ledger (dispatches). ') +
      dim('"remain" is an estimate (limit − calls in window).'),
    );
    console.log('');
  }

  console.log(
    '  ' + dim('Run `ashlr serve --open` to see the live dashboard with Frontier Usage panel.'),
  );
  console.log('');
}

// ---------------------------------------------------------------------------
// cmdUsage
// ---------------------------------------------------------------------------

export async function cmdUsage(args: string[]): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) { printUsage(); return 0; }
  if (args[0] === 'spend') {
    // Same verb as `phm fleet spend`; one printer for both spellings.
    const { cmdFleetSpend } = await import('./fleet-spend.js');
    return cmdFleetSpend(args.slice(1));
  }
  if (args[0] === 'limits') {
    const { cmdUsageLimits } = await import('./usage-limits.js');
    return cmdUsageLimits(args.slice(1));
  }
  if (args[0] === 'producers') {
    const { cmdUsageProducers } = await import('./usage-producers.js');
    return cmdUsageProducers(args.slice(1));
  }
  if (args[0] === 'pace') {
    if (args.length > 2 || (args[1] !== undefined && args[1] !== '--json')) { console.error('Usage: phm usage pace [--json]'); return 2; }
    const { readUsagePace } = await import('../core/usage/pace.js');
    const { readPlanPace } = await import('../core/usage/plan-pace.js');
    const [pace, plans] = await Promise.all([readUsagePace(), readPlanPace().then(p => p.plans, () => [])]);
    // `plans` is the per-plan runway check (plan-pace.ts); the rest is the dispatch forecast, unchanged.
    if (args[1] === '--json') console.log(JSON.stringify({ ...pace, plans }, null, 2));
    else for (const p of plans) console.log(`${p.plan}: ${p.verdict}${p.points_per_hour === null ? '' : ` (${p.points_per_hour} points an hour, even pace ${p.even_pace_points_per_hour})`}${p.reason ? ` - ${p.reason}` : ''}`);
    if (args[1] !== '--json') for (const row of pace.pools) console.log(`${row.pool}: ${row.projectedPercent === null ? 'unknown' : `on pace to use ${row.projectedPercent}% before reset (${row.hoursLeft} h left)`} · suggested running slots: ${row.recommendedSlots ?? 'unknown'}`);
    return 0;
  }
  if (args[0] === 'sensors') return cmdUsageSensors(args.slice(1));
  if (args[0] === 'pools') return cmdUsagePools(args.slice(1));
  if (args[0] === 'live') return cmdUsageLive(args.slice(1));
  if (args[0] === 'resource-live') return cmdUsageResourceLive(args.slice(1));
  if (args[0] === 'resource-evidence') return cmdUsageResourceEvidence(args.slice(1));
  if (args[0] === 'history') return cmdUsageHistory(args.slice(1));
  if (args[0] === 'validate') {
    if ((args.length !== 2 && args.length !== 3) || !args[1] || args[1].startsWith('-') ||
        (args.length === 3 && args[2] !== '--json')) {
      console.error('Usage: phm usage validate <file> [--json]');
      return 2;
    }
    const { validateUsageFile } = await import('./usage-validate.js');
    return validateUsageFile(args[1], args[2] === '--json');
  }
  let jsonMode = false;

  for (const arg of args) {
    if (arg === '--json') {
      jsonMode = true;
    } else if (arg === '--help' || arg === '-h') {
      printUsage();
      return 0;
    } else if (arg.startsWith('-')) {
      console.error(red('error: ') + `Unknown flag: ${arg}`);
      console.error(dim('Run `ashlr usage --help` for usage.'));
      return 2;
    }
  }

  // Load config + getFrontierUsage
  let cfg: import('../core/types.js').AshlrConfig;
  try {
    const { loadConfig } = await import('../core/config.js') as {
      loadConfig: () => import('../core/types.js').AshlrConfig;
    };
    cfg = loadConfig();
  } catch {
    // Degrade to minimal empty config
    cfg = {} as import('../core/types.js').AshlrConfig;
  }

  let usage: import('../core/usage/frontier-usage.js').FrontierUsage;
  try {
    const { getFrontierUsage } = await import('../core/usage/frontier-usage.js') as {
      getFrontierUsage: (cfg: import('../core/types.js').AshlrConfig) => Promise<import('../core/usage/frontier-usage.js').FrontierUsage>;
    };
    usage = await getFrontierUsage(cfg);
  } catch (err) {
    reportCliError(
      `Could not read frontier usage (${cliErrorMessage(err)}). ` +
      'Check the provider session files and ledgers with `phm doctor`, then retry (`phm --debug usage` for a stack trace).',
      err,
    );
    return 1;
  }

  if (jsonMode) {
    const { readUsageSpend } = await import('../core/usage/spend.js');
    const snapshot: UsageSnapshot = { ...usage, spend: await readUsageSpend() };
    console.log(JSON.stringify(snapshot, null, 2));
  } else {
    renderTable(usage);
  }

  return 0;
}

// ---------------------------------------------------------------------------
// Usage
// ---------------------------------------------------------------------------

function printUsage(): void {
  const { bold: b, dim: d, cyan: c } = makeColors(isTty());
  console.log('');
  console.log(b('  ashlr usage') + d(' [--json]'));
  console.log('');
  console.log('  Show per-engine frontier usage: calls, tokens, cost, and window state.');
  console.log('  --json also includes spend: the desktop pool usage, reset, burn and unused forecast.');
  console.log('  phm usage spend [--json] shows measured burn and unused capacity at reset.');
  console.log('  phm usage pace [--json] shows included-quota forecasts by pool.');
  console.log('  phm usage limits [--json] shows every provider account: used percent, flagged limits and reset times.');
  console.log('  phm usage producers [--since 6h] [--json] shows who started jobs: each lane and outside loop.');
  console.log('  phm usage validate <file> [--json] checks usage-reading.v1 JSONL records.');
  console.log('  phm usage pools [--json] [--runs-dir <abs>]');
  console.log('  reads every pool and writes state/pools-balance.json for the router.');
  console.log('  phm usage sensors --json [--refresh] [--file <snapshot>]');
  console.log('  prints each lane reading, its age and whether it is stale.');
  console.log('  A reading at or after staleAfter is unknown and is not headroom.');
  console.log('  --refresh uses official APIs and CLIs only.');
  console.log('  phm usage live [--json] [--watch] [--browser [--headed]] [--interval <seconds>]');
  console.log('  tracks usage, resets and alerts at 80 and 95 percent; --browser reads the usage pages.');
  console.log('  phm usage resource-live [--json] [--watch] [--force] [--show] [--browser [--headed]] [--runs-dir <abs>]');
  console.log('  phm usage resource-live --show --provider-balance <provider=scope-sha256> [--json]');
  console.log('  phm usage history --lane <id> [--json] [--runs-dir <abs>]');
  console.log('  writes state/resource-live.json: every allowance with source and observed time, plus the burn-down order.');
  console.log('  phm usage resource-evidence --targets <abs> [--watch] [--runs-dir <abs>]');
  console.log('  reads configured quota-only desktop windows and writes state/resource-evidence.json.');
  console.log('  Reading a snapshot automatically refreshes stale Codex personal usage');
  console.log('  when its pool home is configured; the snapshot is not rewritten.');
  console.log('  Codex refresh uses an explicitly configured PHANTOM_SENSOR_CODEX_PERSONAL_HOME.');
  console.log('  Operator credential directories are refused.');
  console.log('');
  console.log('  ' + b('Options:'));
  console.log(`    ${c('--json')}   Print raw JSON instead of the table`);
  console.log('');
  console.log('  ' + b('Sources (all local, read-only):'));
  console.log(`    ${d('• ~/.ashlr/fleet/quota.json         dispatch ledger (calls per engine)')}`);
  console.log(`    ${d('• codex session files               real subscription rate-limit %')}`);
  console.log(`    ${d('• ~/.claude/projects + .ashlr/runs  token/cost rollup (last 1d)')}`);
  console.log('');
  console.log('  ' + b('Examples:'));
  console.log(`    ${c('ashlr usage')}           # table view`);
  console.log(`    ${c('ashlr usage --json')}    # machine-readable JSON`);
  console.log('');
}
