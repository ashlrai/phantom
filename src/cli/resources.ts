/**
 * resources.ts — M253 `ashlr resources` CLI command.
 *
 * Prints the god-view: per-backend resource state (availability, used%,
 * cap, resets-in, $/1M-out) from the ResourceMonitor.
 *
 * Usage:
 *   ashlr resources           — table view
 *   ashlr resources --json    — raw JSON (ResourceSnapshot)
 *   ashlr resources --ledger --json — resource and pool budget ledger
 *   ashlr resources --watch   — refresh every 30s (Ctrl-C to stop)
 */

import { isAbsolute, parse, resolve } from 'node:path';

import type { BackendResourceState } from '../core/fabric/resource-monitor.js';
import { noColorRequested } from './ui.js';
import { didYouMean } from './completions.js';
import { shownToken, unknownSubcommandMessage } from './errors.js';

function optionHint(flag: string): string {
  const near = didYouMean(flag, ['--json', '--watch', '--ledger', '--help']);
  return near ? ` (did you mean ${near}?)` : '';
}

// ---------------------------------------------------------------------------
// ANSI color helpers (inline — avoids circular dep on cli/ui.ts)
// ---------------------------------------------------------------------------

const _isTTY = process.stdout.isTTY;

function color(code: string, s: string): string {
  return _isTTY && !noColorRequested() ? `\x1b[${code}m${s}\x1b[0m` : s;
}

const green  = (s: string) => color('32', s);
const yellow = (s: string) => color('33', s);
const red    = (s: string) => color('31', s);
const cyan   = (s: string) => color('36', s);
const gray   = (s: string) => color('90', s);
const bold   = (s: string) => color('1',  s);
const dim    = (s: string) => color('2',  s);

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

function availColor(avail: BackendResourceState['availability']): string {
  switch (avail) {
    case 'open':        return green(avail);
    case 'near':        return yellow(avail);
    case 'throttled':   return yellow(avail);
    case 'exhausted':   return red(avail);
    case 'unreachable': return red(avail);
    default:            return dim(avail);
  }
}

function formatUsedPct(state: BackendResourceState): string {
  if (state.usedPct === null) return dim('—');
  const pct = `${state.usedPct}%`;
  if (state.usedPct >= 90) return red(pct);
  if (state.usedPct >= 75) return yellow(pct);
  return green(pct);
}

function formatCap(state: BackendResourceState): string {
  if (state.cap === null) return dim('—');
  return `${state.cap}${state.capWindow ? `/${state.capWindow}` : ''}`;
}

function formatResetsIn(state: BackendResourceState): string {
  if (state.resetsAt === null) return dim('—');
  const diffMs = state.resetsAt * 1000 - Date.now();
  if (diffMs <= 0) return dim('now');
  const diffSec = Math.floor(diffMs / 1000);
  const h = Math.floor(diffSec / 3600);
  const m = Math.floor((diffSec % 3600) / 60);
  if (h > 24) {
    const d = Math.floor(h / 24);
    return `${d}d ${h % 24}h`;
  }
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

function formatCost(state: BackendResourceState): string {
  if (state.costPerMTokenOut === 0) return dim('$0');
  return `$${state.costPerMTokenOut.toFixed(2)}`;
}

function formatLatency(state: BackendResourceState): string {
  if (state.p50LatencyMs === null) return dim('—');
  return `${state.p50LatencyMs}ms`;
}

function pad(s: string, n: number): string {
  // Strip ANSI codes for length calculation
  // eslint-disable-next-line no-control-regex -- ESC (\x1b) is the ANSI CSI introducer
  const stripped = s.replace(/\x1b\[[0-9;]*m/g, '');
  const padLen = Math.max(0, n - stripped.length);
  return s + ' '.repeat(padLen);
}

// ---------------------------------------------------------------------------
// Table printer
// ---------------------------------------------------------------------------

function printSnapshot(snapshot: import('../core/fabric/resource-monitor.js').ResourceSnapshot): void {
  const ts = new Date(snapshot.generatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  console.log('');
  console.log(bold('  Resource Snapshot') + gray(`  —  ${ts}`));
  console.log('');

  const COL = { engine: 21, avail: 14, used: 7, cap: 14, resets: 10, cost: 10, latency: 8 };
  const header =
    `  ${bold(pad('engine', COL.engine))}` +
    `  ${bold(pad('avail', COL.avail))}` +
    `  ${bold(pad('used%', COL.used))}` +
    `  ${bold(pad('cap', COL.cap))}` +
    `  ${bold(pad('resets-in', COL.resets))}` +
    `  ${bold(pad('$/1M-out', COL.cost))}` +
    `  ${bold('p50-ms')}`;
  const divider = `  ${'─'.repeat(COL.engine)}  ${'─'.repeat(COL.avail)}  ${'─'.repeat(COL.used)}  ${'─'.repeat(COL.cap)}  ${'─'.repeat(COL.resets)}  ${'─'.repeat(COL.cost)}  ${'─'.repeat(COL.latency)}`;

  console.log(header);
  console.log(gray(divider));

  for (const b of snapshot.backends) {
    const localName = b.backend === 'local-coder' && /^(oMLX reachable|ollama (idle|saturated))/.test(b.reason)
      ? `local-coder (${b.reason.startsWith('oMLX') ? 'oMLX' : 'ollama'})` : b.backend;
    const row =
      `  ${pad(cyan(localName), COL.engine)}` +
      `  ${pad(availColor(b.availability), COL.avail)}` +
      `  ${pad(formatUsedPct(b), COL.used)}` +
      `  ${pad(formatCap(b), COL.cap)}` +
      `  ${pad(formatResetsIn(b), COL.resets)}` +
      `  ${pad(formatCost(b), COL.cost)}` +
      `  ${formatLatency(b)}`;
    console.log(row);
  }

  console.log('');

  // Summary warnings
  const warnings: string[] = [];
  for (const b of snapshot.backends) {
    if (b.availability === 'throttled' || b.availability === 'near') {
      const pctStr = b.usedPct !== null ? `at ${b.usedPct}%` : '';
      warnings.push(`  ${yellow('!')}  ${b.backend} ${pctStr} — ${b.reason}`);
    } else if (b.availability === 'exhausted') {
      warnings.push(`  ${red('!')}  ${b.backend} exhausted — ${b.reason}`);
    } else if (b.availability === 'unreachable') {
      warnings.push(`  ${red('!')}  ${b.backend} unreachable — ${b.reason}`);
    }
  }

  if (warnings.length > 0) {
    for (const w of warnings) console.log(w);
    console.log('');
  }

  console.log(dim(`  Run ${cyan('phm resources --json')} for machine-readable snapshot.`));
  console.log('');
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

function printResourcesHelp(): void {
  console.log('');
  console.log(bold('  phm resources') + dim(' — per-backend resource control plane (read-only)'));
  console.log(dim('  Phantom CLI (ashlr remains compatible)'));
  console.log('');
  console.log('  Usage: phm resources [--json] [--watch] [--ledger]');
  console.log('         phm resources stale [--json]');
  console.log('         phm resources sample [--json]');
  console.log('         phm resources ledger [--json]');
  console.log('         phm resources personal [--refresh] [--json] [--home <absolute-path>]');
  console.log('         phm resources pool status|run|observe|probe|console|benchmark --help');
  console.log('         phm resources launcher --help');
  console.log('         phm resources profile --help');
  console.log('         phm resources claude-promotion --help');
  console.log('');
  console.log(`    ${cyan('phm resources')}          ${dim('table view of availability/used%/cap/resets')}`);
  console.log(`    ${cyan('phm resources --json')}   ${dim('raw JSON (ResourceSnapshot)')}`);
  console.log(`    ${cyan('phm resources --ledger --json')} ${dim('remaining quota, burn, exhaustion and observed final-hour usage by pool/bucket')}`);
  console.log(`    ${cyan('phm resources plan --json')} ${dim('compute-constrained concurrency and waste at quota deadlines')}`);
  console.log(`    ${cyan('phm resources autopilot --json')} ${dim('read-only lane targets from disk, inode and credit readings')}`);
  console.log(`    ${cyan('phm resources --watch')}  ${dim('refresh every 30s (Ctrl-C to stop)')}`);
  console.log('');
}

export async function cmdResources(args: string[]): Promise<number> {
  if (args[0] === 'evidence') {
    const { cmdResourcesEvidence } = await import('./resources-evidence.js');
    return cmdResourcesEvidence(args.slice(1));
  }
  if (args[0] === 'plan') {
    const { cmdResourcesPlan } = await import('./resources-plan.js');
    return cmdResourcesPlan(args.slice(1));
  }
  if (args[0] === 'stale') {
    const { cmdResourceStale } = await import('./resource-stale.js');
    return cmdResourceStale(args.slice(1));
  }
  if (args[0] === 'sample') {
    if (args.length > 2 || args[1] !== undefined && !['--json', '--help', '-h'].includes(args[1])) {
      process.stderr.write('Usage: phm resources sample [--json]\n');
      return 2;
    }
    if (args[1] === '--help' || args[1] === '-h') {
      console.log('Usage: phm resources sample [--json]\nRequires telemetry.machine.enabled = true. Updates ~/.ashlr-runs/fleet.json.');
      return 0;
    }
    const { loadConfig } = await import('../core/config.js');
    const { machineTelemetryEnabled, sampleMachineForDispatch } = await import('../core/resources/telemetry-store.js');
    let cfg: unknown;
    try { cfg = loadConfig(); } catch {
      process.stderr.write('Machine telemetry configuration is unavailable.\n'); return 1;
    }
    if (!machineTelemetryEnabled(cfg)) {
      process.stderr.write('Machine telemetry is disabled; set telemetry.machine.enabled = true.\n'); return 2;
    }
    const sample = await sampleMachineForDispatch(cfg);
    if (!sample) {
      process.stderr.write('Machine telemetry unavailable: fleet state is locked, invalid or not writable.\n'); return 1;
    }
    console.log(JSON.stringify(sample, null, 2));
    return 0;
  }
  if (args[0] === 'ledger') {
    const { cmdResourceLedger } = await import('./resource-ledger.js');
    return cmdResourceLedger(args.slice(1));
  }
  if (args[0] === 'personal') {
    let json = false;
    let refresh = false;
    let help = false;
    let home: string | undefined;
    for (let i = 1; i < args.length; i++) {
      const arg = args[i];
      if (arg === '--json' && !json) json = true;
      else if (arg === '--refresh' && !refresh) refresh = true;
      else if ((arg === '--help' || arg === '-h') && !help) help = true;
      else if (arg === '--home' && home === undefined) {
        const value = args[++i];
        if (!value || !isAbsolute(value) || value !== value.trim() || /\p{Cc}/u.test(value) || value.length > 4096 ||
            resolve(value) === parse(value).root || value.split(/[\\/]+/).some(part => ['.codex', '..'].includes(part))) {
          process.stderr.write('Invalid personal home; provide an absolute personal path.\n');
          return 2;
        }
        home = value;
      } else {
        process.stderr.write('Invalid personal arguments; use phm resources personal --help.\n');
        return 2;
      }
    }
    if (help) {
      console.log('Usage: phm resources personal [--refresh] [--json] [--home <absolute-path>]');
      console.log('Read personal Codex session usage (default: ~/.codex-2); use --refresh for a bounded native metadata read; no usage history is written.');
      return 0;
    }
    const { cmdResourcePersonalUsage } = await import('./resource-personal-usage.js');
    return cmdResourcePersonalUsage({ json, home, refresh });
  }
  if (args[0] === 'claude-promotion') {
    const { cmdClaudePromotion } = await import('./claude-promotion.js');
    return cmdClaudePromotion(args.slice(1));
  }
  if (args[0] === 'profile') {
    const { cmdResourceProfile } = await import('./resource-profile.js');
    return cmdResourceProfile(args.slice(1));
  }
  if (args[0] === 'launcher') {
    const { cmdResourceLauncher } = await import('./resource-launcher.js');
    return cmdResourceLauncher(args.slice(1));
  }
  if (args[0] === 'autopilot') {
    const { cmdResourceAutopilot } = await import('./resource-autopilot.js');
    return cmdResourceAutopilot(args.slice(1));
  }
  if (args[0] === 'pool') {
    const { cmdResourcePool } = await import('./resource-pool.js');
    return cmdResourcePool(args.slice(1));
  }
  // Reject an unknown command before help or provider discovery. Otherwise a
  // misspelled credit operation looks successful and may read unrelated accounts.
  const stray = args.find(arg => !['--json', '--watch', '--ledger', '--help', '-h'].includes(arg));
  if (stray !== undefined || new Set(args).size !== args.length) {
    // Name the token that missed and, for a near miss, the command meant.
    const reason = stray === undefined ? 'each flag may be given once.'
      : stray.startsWith('-') ? `unknown option ${shownToken(stray)}${optionHint(stray)}. The overview takes --json, --watch and --ledger.`
      : unknownSubcommandMessage('resources', stray);
    process.stderr.write(`Invalid resource arguments: ${reason}${reason.includes('--help') ? '' : ' Run `phm resources --help`.'}\n`);
    return 2;
  }
  if (args.includes('--help') || args.includes('-h')) {
    printResourcesHelp();
    return 0;
  }
  const jsonMode  = args.includes('--json') || args.includes('--ledger');
  const watchMode = args.includes('--watch');

  // Explicit resource pools never import the default-home legacy monitor/config.
  const { loadConfig } = await import('../core/config.js');
  const { getResourceSnapshot } = await import('../core/fabric/resource-monitor.js');

  let cfg: unknown;
  try {
    cfg = loadConfig();
  } catch {
    cfg = {};
  }

  async function tick(): Promise<void> {
    if (args.includes('--ledger')) {
      const { getResourceLedger } = await import('../core/fabric/resource-ledger.js');
      console.log(JSON.stringify(await getResourceLedger(cfg), null, 2));
      return;
    }
    const [{ readBankedResets, codexResetBankUpgradeHint }, { defaultResourceLiveRunsDir },
      { readResourceLiveFile, parseResourceLiveSidecar }, { antigravityQuota, formatAntigravityQuota }] = await Promise.all([
      import('../core/usage/resource-live/banked-resets.js'), import('../core/usage/resource-live/feed.js'),
      import('../core/usage/resource-live/store.js'), import('../core/usage/resource-live/antigravity-quota.js'),
    ]);
    const now = Date.now(), runsDir = defaultResourceLiveRunsDir();
    const [snapshot, resetBank, live] = await Promise.all([
      getResourceSnapshot(cfg), readBankedResets(runsDir, now).catch(() => null), readResourceLiveFile(runsDir).catch(() => null),
    ]);
    const antigravity = antigravityQuota(parseResourceLiveSidecar(live).readings.find(row => row.id === 'antigravity'), now);
    const resetReason = resetBank?.unknown_reason;
    const resetHint = codexResetBankUpgradeHint(resetReason);
    if (jsonMode) {
      console.log(JSON.stringify({ ...snapshot, antigravity, ...(resetReason ? { codex_reset_bank: {
        count: null, unknown_reason: resetReason, ...(resetHint ? { hint: resetHint } : {}),
      } } : {}) }, null, 2));
    } else {
      printSnapshot(snapshot);
      for (const line of formatAntigravityQuota(antigravity)) console.log(`  ${line}`);
      if (resetReason) console.log(`  Codex reset bank: unknown (${resetReason})${resetHint ? `. ${resetHint}` : ''}`);
    }
  }

  if (watchMode) {
    await tick();
    const interval = setInterval(async () => {
      if (!jsonMode) {
        // Clear screen for watch mode
        process.stdout.write('\x1b[2J\x1b[0f');
      }
      await tick();
    }, 30_000);

    // Keep process alive; Ctrl-C exits
    await new Promise<never>(() => {
      process.on('SIGINT', () => {
        clearInterval(interval);
        process.exit(0);
      });
    });
  } else {
    await tick();
  }

  return 0;
}

/**
 * One-line resource summary for `ashlr status`.
 * Returns a string like: "Resources  claude:near(82%)  codex:ok(31%)  nim:ok  local:ok"
 * or null when all backends are open/unknown (no noise in status output).
 */
export async function resourceStatusLine(cfg: unknown): Promise<string | null> {
  try {
    const { getResourceSnapshot } = await import('../core/fabric/resource-monitor.js');
    const snapshot = await getResourceSnapshot(cfg);
    const parts: string[] = [];

    for (const b of snapshot.backends) {
      if (b.backend === 'builtin') continue; // builtin is always ok — skip for brevity

      const pctStr = b.usedPct !== null ? `(${b.usedPct}%)` : '';
      switch (b.availability) {
        case 'open':
          parts.push(`${b.backend}:ok`);
          break;
        case 'near':
          parts.push(`${yellow(b.backend + ':near' + pctStr)}`);
          break;
        case 'throttled':
          parts.push(`${yellow(b.backend + ':throttled' + pctStr)}`);
          break;
        case 'exhausted':
          parts.push(`${red(b.backend + ':exhausted' + pctStr)}`);
          break;
        case 'unreachable':
          parts.push(`${red(b.backend + ':unreachable')}`);
          break;
        default:
          // unknown — omit
          break;
      }
    }

    if (parts.length === 0) return null;

    // Only emit the line if there's at least one non-open state
    const hasAlert = snapshot.backends.some(b =>
      b.backend !== 'builtin' &&
      (b.availability === 'near' || b.availability === 'throttled' ||
       b.availability === 'exhausted' || b.availability === 'unreachable')
    );
    if (!hasAlert) return null;

    return `${bold('Resources')}  ${parts.join('  ')}`;
  } catch {
    return null;
  }
}
