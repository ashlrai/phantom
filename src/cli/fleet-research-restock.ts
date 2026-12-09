/**
 * `phm fleet research-restock` — the TOPICS.md intake's queue writer.
 *
 * Plans the day's `RQ-RESEARCH-<yyyymmdd>-<topic>` P2 lines from a topics
 * file (`docs/research/TOPICS.md` format: `- ID | question` bullets) through
 * the DRIVER-3 restock seam. Dry-run by default: reads the queue, emits the
 * plan, writes nothing. `--apply` re-reads the queue under the shared
 * `<queue>.research-digest.lock` and appends only the minted lines, stamped
 * with `enq=`. It installs no timer and dispatches nothing — run it on a
 * cadence deliberately or leave it to the driver. Exit codes: 0 ok, 1
 * unreadable input or queue write failure, 2 bad usage.
 * See docs/RESEARCH-LOOP.md and docs/research/TOPICS.md.
 */
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { runResearchRestock } from '../core/research/restock.js';
import { sanitizeCommandLine } from '../core/verse/shell-integration.js';

const USAGE = `Usage: phm fleet research-restock --topics <topics.md> [--queue <queue.md>]
       [--hold <phrase>]... [--daily-target 2|3|4] [--apply] [--json]

Plans today's RQ-RESEARCH-<yyyymmdd>-<topic> lines from a TOPICS.md file.
Dry-run emits the plan; --apply appends under <queue>.research-digest.lock.
--queue defaults to <runsDir>/queue/router-queue.md ($ASHLR_RUNS_DIR or
~/.ashlr-runs). --hold is repeatable; each value is one excluded phrase.`;

const display = (value: string): string => sanitizeCommandLine(value).replace(/\n+/g, ' ');

interface Flags {
  topics?: string; queue?: string; holds: string[];
  dailyTarget?: number; apply: boolean; json: boolean;
}

function parseArgs(args: string[]): Flags | 'help' | 'usage' {
  const flags: Flags = { holds: [], apply: false, json: false };
  const valueFlags = new Set(['--topics', '--queue', '--hold', '--daily-target']);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--help' || arg === '-h') return 'help';
    if (arg === '--json' && !flags.json) { flags.json = true; continue; }
    if (arg === '--apply' && !flags.apply) { flags.apply = true; continue; }
    if (!valueFlags.has(arg)) return 'usage';
    const value = args[++i];
    if (value === undefined || value.startsWith('--')) return 'usage';
    switch (arg) {
      case '--topics': if (flags.topics !== undefined) return 'usage'; flags.topics = value; break;
      case '--queue': if (flags.queue !== undefined) return 'usage'; flags.queue = value; break;
      case '--hold': flags.holds.push(value); break;
      case '--daily-target':
        if (flags.dailyTarget !== undefined || !/^[2-4]$/.test(value)) return 'usage';
        flags.dailyTarget = Number(value); break;
    }
  }
  return flags;
}

function defaultQueuePath(): string {
  const runs = process.env.ASHLR_RUNS_DIR;
  const runsDir = runs && isAbsolute(runs) ? runs : join(homedir(), '.ashlr-runs');
  return join(runsDir, 'queue', 'router-queue.md');
}

export async function cmdFleetResearchRestock(args: string[], opts: { now?: () => Date } = {}): Promise<number> {
  const parsed = parseArgs(args);
  if (parsed === 'help') { console.log(USAGE); return 0; }
  if (parsed === 'usage' || !parsed.topics) { console.error(USAGE); return 2; }
  const json = parsed.json;
  const fail = (message: string, code = 1): number => {
    if (json) console.log(JSON.stringify({ ok: false, error: message }));
    else console.error(`research-restock: ${message}`);
    return code;
  };

  const topicsPath = resolve(parsed.topics);
  const queuePath = parsed.queue ? resolve(parsed.queue) : defaultQueuePath();
  const now = (opts.now ?? (() => new Date()))();

  let result;
  try {
    result = await runResearchRestock({
      topicsPath, queuePath, holdList: parsed.holds,
      now, dailyTarget: parsed.dailyTarget, apply: parsed.apply,
    });
  } catch { return fail('cannot read topics or queue, or the queue lock is held'); }

  const report = {
    ok: true, topics: topicsPath, queue: queuePath,
    applied: result.applied, generated: result.generated, added: result.added,
  };
  if (json) { console.log(JSON.stringify(report, null, 2)); return 0; }
  console.log(`research-restock: ${result.added.length} line(s) ${result.applied ? 'queued' : 'planned'} for ${result.generated.slice(0, 10)}`);
  for (const line of result.added) console.log(display(line));
  return 0;
}
