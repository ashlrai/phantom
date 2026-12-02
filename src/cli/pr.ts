import { resolve } from 'node:path';
import { runPrConflictResolution, type ConflictRunOptions } from '../core/fleet/pr-conflict-run.js';
import { cmdFleetRecutCheck } from './fleet-recut-check.js';
import type { PrRecutCheckDeps } from '../core/fleet/pr-recut-check.js';
import { scrubSecrets } from '../core/util/scrub.js';

const RECUT_USAGE = 'Usage: phm pr recut-check <n> [--repo owner/name] [--json]';
const USAGE = 'Usage: phm pr resolve-conflicts [--repo owner/name] [--pr N] [--limit N] [--root dir] [--out dir] [--allowlist file] [--apply] [--json]\n' + RECUT_USAGE;

export async function cmdPr(args: string[], deps: {
  run?: (options: ConflictRunOptions) => Promise<unknown>; stdout?: (text: string) => void; recut?: PrRecutCheckDeps;
} = {}): Promise<number> {
  const out = deps.stdout ?? ((text: string) => { process.stdout.write(text); });
  if (args[0] === 'recut-check') {
    const emit = (text: string) => out(text + '\n');
    return cmdFleetRecutCheck(args.slice(1), deps.recut, { usage: RECUT_USAGE, out: emit, err: emit });
  }
  if (args.includes('--help') || args.includes('-h')) { out(USAGE + '\n'); return 0; }
  if (args[0] !== 'resolve-conflicts') { out(USAGE + '\n'); return 2; }
  const options: ConflictRunOptions = { apply: false, repo: 'ashlrai/phantom', limit: 500 };
  const seen = new Set<string>();
  for (let i = 1; i < args.length; i++) {
    const flag = args[i]!;
    if (seen.has(flag)) { out(USAGE + '\n'); return 2; }
    seen.add(flag);
    if (flag === '--json') continue;
    if (flag === '--apply') { options.apply = true; continue; }
    const value = args[++i];
    if (!value || value.startsWith('-')) { out(USAGE + '\n'); return 2; }
    if (flag === '--repo' && /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(value)) options.repo = value;
    else if (flag === '--root') options.root = resolve(value);
    else if (flag === '--out') options.outputDir = resolve(value);
    else if (flag === '--allowlist') options.allowlistFile = resolve(value);
    else if ((flag === '--pr' || flag === '--limit') && /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) && Number(value) > 0) {
      if (flag === '--pr') options.pr = Number(value);
      else if (Number(value) <= 1000) options.limit = Number(value);
      else { out(USAGE + '\n'); return 2; }
    } else { out(USAGE + '\n'); return 2; }
  }
  try { out(scrubSecrets(JSON.stringify(await (deps.run ?? runPrConflictResolution)(options))) + '\n'); return 0; }
  catch { out(JSON.stringify({ schema: 'pr.resolve-conflicts.v1', dryRun: !options.apply,
    error: 'PR, hold-list or configuration evidence unavailable; no further PRs processed', prs: [] }) + '\n'); return 1; }
}
