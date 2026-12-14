/** Records Claude's native weekly usage for the resource ledger; writes only with --write. */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { toClaudeQuotaReading, writeClaudeQuotaReading, type ClaudeQuotaReadingV1 } from '../core/fleet/claude-quota-reading.js';
import { findClaude, type Probe } from '../core/fleet/claude-quota-refresh.js';
import { probeClaudeAccountUsage } from '../core/resources/claude-account-usage.js';

const usage = 'Usage: ashlr fleet claude-quota [--root <dir>] [--write] [--json]';

export function formatClaudeQuota(reading: ClaudeQuotaReadingV1): string {
  if (!reading.windows.length) return `claude quota unavailable: ${reading.reason}`;
  return reading.windows.map(w => `${w.id}: ${w.usedPct}% resets ${w.resetAt ?? 'unknown'}`).join('\n');
}

export async function cmdFleetClaudeQuota(args: string[], probe: Probe = probeClaudeAccountUsage, now = () => new Date()): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) {
    console.log(`${usage}\nProbes Claude's native weekly usage once. With --write, stores the percentages (no account details) at <root>/metrics/claude-quota.json (default ~/.ashlr-runs) for the resource ledger. Exits 0 even when no fresh reading is available.`);
    return 0;
  }
  let root = join(homedir(), '.ashlr-runs');
  let json = false; let write = false;
  const seen = new Set<string>();
  // --json answers every failure with the standard command envelope on
  // stdout — {schemaVersion, command, readOnly, error:{code,message,fix}} —
  // the same shape the node, org, fleet-usage, supply, lanes and unfed verbs
  // print, so a --json consumer never parses prose on stderr for the verdict.
  // --json is read off raw argv because the failing token can precede it. A
  // usage refusal returns before the probe or the --write publish, so the
  // envelope's readOnly marker is always true there; the write failure below
  // attempted the publish, so its envelope carries none.
  const usageFail = (message: string): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schemaVersion: 1, command: 'claude-quota', readOnly: true,
      error: { code: 'usage', message: `fleet claude-quota: ${message}\n${usage}`, fix: 'Run: phm fleet claude-quota --help' } }));
    else console.error(`error: fleet claude-quota: ${message}\n${usage}`);
    return 2;
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (seen.has(arg)) return usageFail(`'${arg}' was given more than once`);
    // --flag=value spells the same flag as --flag value — the form the node,
    // org, fleet and pool parsers already take — so --root=<dir> reaches the
    // same checks as --root <dir>. A bare flag with '=' (--json=x) stays
    // unknown: its name before the '=' is --json but the token is not the
    // bare switch.
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg : arg.slice(0, eq);
    if (name === '--root') {
      if (seen.has('--root')) return usageFail(`'--root' was given more than once`);
      seen.add('--root');
      const value = eq === -1 ? args[++i] : arg.slice(eq + 1);
      if (!value || value.startsWith('-')) return usageFail('--root needs a directory');
      root = value;
      continue;
    }
    if (arg === '--json') { seen.add('--json'); json = true; continue; }
    if (arg === '--write') { seen.add('--write'); write = true; continue; }
    return usageFail(`unknown option ${arg}`);
  }
  const observedAt = now().toISOString();
  let reading: ClaudeQuotaReadingV1;
  const command = findClaude();
  if (!command) reading = { v: 1, observedAt, reason: 'claude-not-found', fresh: false, windows: [] };
  else {
    try { reading = toClaudeQuotaReading(await probe({ command: [command], cwd: root, timeoutMs: 20_000 }), observedAt); }
    catch { reading = { v: 1, observedAt, reason: 'probe-failed', fresh: false, windows: [] }; }
  }
  if (write) {
    try { await writeClaudeQuotaReading(root, reading); }
    catch {
      // The --write publish failed: the same command envelope minus readOnly,
      // since this call did attempt the write — exit 1 as before.
      if (json) console.log(JSON.stringify({ schemaVersion: 1, command: 'claude-quota',
        error: { code: 'error', message: 'could not write the quota reading', fix: `Check that ${root}/metrics is writable, then retry.` } }));
      else console.error('fleet claude-quota: could not write reading');
      return 1;
    }
  }
  console.log(json ? JSON.stringify(reading) : formatClaudeQuota(reading));
  return 0;
}
