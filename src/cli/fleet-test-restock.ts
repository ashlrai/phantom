/**
 * `phm fleet test-restock` — the regression-test supply seam's queue writer.
 *
 * Plans `RQ-TESTSUPPLY-<digest>` P1 batches of missing test cases from a
 * declared corpus file (`docs/TEST-SUPPLY.md` format:
 * `- <repo> | <test-file> | <case title> | <evidence>` bullets) through the
 * DRIVER-3 restock seam (`restockTestQueue`/`generateTestSupply`). Existing
 * cases are scanned from `--repo-root` (default: the current directory)
 * for the candidate files whose repo matches the checkout's label, so
 * already-written tests are never re-queued. Dry-run by default: reads the
 * corpus and the queue, emits the plan, writes nothing. `--apply` re-reads
 * the queue under the shared `<queue>.research-digest.lock` and appends
 * only the minted `- READY` rows, stamped with `enq=`. It installs no
 * timer and dispatches nothing — run it on a cadence deliberately or
 * leave it to the driver. Exit codes: 0 ok, 1 unreadable input or queue
 * write failure, 2 bad usage. See docs/TEST-SUPPLY.md.
 */
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { runTestSupplyRestock } from '../core/driver/test-restock.js';
import { sanitizeCommandLine } from '../core/verse/shell-integration.js';

const USAGE = `Usage: phm fleet test-restock --candidates <file> [--repo-root <dir>]
       [--repo <name>] [--queue <queue.md>] [--apply] [--json]

Plans RQ-TESTSUPPLY-<digest> batches of missing test cases from a declared
corpus. Dry-run emits the plan; --apply appends under
<queue>.research-digest.lock. --queue defaults to
<runsDir>/queue/router-queue.md ($ASHLR_RUNS_DIR or ~/.ashlr-runs).
--repo-root defaults to the current directory; --repo overrides the repo
label scanned cases carry (default: <repo-root>/package.json name).`;

const display = (value: string): string => sanitizeCommandLine(value).replace(/\n+/g, ' ');

interface Flags {
  candidates?: string; repoRoot?: string; repo?: string; queue?: string;
  apply: boolean; json: boolean;
}

function parseArgs(args: string[]): Flags | 'help' | 'usage' {
  const flags: Flags = { apply: false, json: false };
  const valueFlags = new Set(['--candidates', '--repo-root', '--repo', '--queue']);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--help' || arg === '-h') return 'help';
    if (arg === '--json' && !flags.json) { flags.json = true; continue; }
    if (arg === '--apply' && !flags.apply) { flags.apply = true; continue; }
    if (!valueFlags.has(arg)) return 'usage';
    const value = args[++i];
    if (value === undefined || value.startsWith('--')) return 'usage';
    switch (arg) {
      case '--candidates': if (flags.candidates !== undefined) return 'usage'; flags.candidates = value; break;
      case '--repo-root': if (flags.repoRoot !== undefined) return 'usage'; flags.repoRoot = value; break;
      case '--repo': if (flags.repo !== undefined) return 'usage'; flags.repo = value; break;
      case '--queue': if (flags.queue !== undefined) return 'usage'; flags.queue = value; break;
    }
  }
  return flags;
}

function defaultQueuePath(): string {
  const runs = process.env.ASHLR_RUNS_DIR;
  const runsDir = runs && isAbsolute(runs) ? runs : join(homedir(), '.ashlr-runs');
  return join(runsDir, 'queue', 'router-queue.md');
}

export async function cmdFleetTestRestock(args: string[], opts: { now?: () => Date } = {}): Promise<number> {
  const parsed = parseArgs(args);
  if (parsed === 'help') { console.log(USAGE); return 0; }
  if (parsed === 'usage' || !parsed.candidates) { console.error(USAGE); return 2; }
  const json = parsed.json;
  const fail = (message: string, code = 1): number => {
    if (json) console.log(JSON.stringify({ ok: false, error: message }));
    else console.error(`test-restock: ${message}`);
    return code;
  };

  const candidatesPath = resolve(parsed.candidates);
  const repoRoot = resolve(parsed.repoRoot ?? process.cwd());
  const queuePath = parsed.queue ? resolve(parsed.queue) : defaultQueuePath();
  const now = (opts.now ?? (() => new Date()))();

  let result;
  try {
    result = await runTestSupplyRestock({
      candidatesPath, queuePath, repoRoot,
      ...(parsed.repo !== undefined ? { repo: parsed.repo } : {}),
      now, apply: parsed.apply,
    });
  } catch { return fail('cannot read candidates or queue, or the queue lock is held'); }

  const report = {
    ok: true, candidates: candidatesPath, repo_root: repoRoot, queue: queuePath,
    candidates_declared: result.candidates, malformed: result.malformed,
    existing_repo: result.existingRepo, existing_cases: result.existingCases,
    unreadable_files: result.unreadableFiles,
    applied: result.applied, added: result.added,
  };
  if (json) { console.log(JSON.stringify(report, null, 2)); return 0; }
  console.log(`test-restock: ${result.added.length} batch(es) ${result.applied ? 'queued' : 'planned'} from ${result.candidates} candidate(s)`);
  for (const line of result.added) console.log(display(line));
  return 0;
}
