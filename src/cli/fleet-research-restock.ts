/**
 * `phm fleet research-restock` — the reviewed gate for the DRIVER-3
 * research restock seam (docs/RESEARCH-LOOP.md, docs/research/TOPICS.md).
 *
 * Reads the caller-supplied TOPICS.md (`- ID | question` bullets), plans
 * the RQ-RESEARCH-<yyyymmdd>-<topic> P2 lines restockQueue would append to
 * the queue for the current UTC day — up to --daily-target (default 3,
 * seam bound 2-4), rotating daily and honouring --hold phrases — and only
 * with `--apply` persists them under the shared research-digest lock via
 * restockQueue. Dry-run by default: no writes, no network, no model calls;
 * topics and holds are never invented.
 *
 * Exit codes: 0 ok, 1 unreadable input or apply failure, 2 bad usage.
 */
import { resolve } from 'node:path';

import {
  defaultResearchRestockQueuePath,
  runResearchRestock,
  type ResearchRestockRunReport,
} from '../core/driver/research-restock-run.js';
import { sanitizeCommandLine } from '../core/verse/shell-integration.js';

const USAGE = `Usage: phm fleet research-restock --topics <topics.md>
       [--queue <queue.md>] [--hold <text>]... [--daily-target <2-4>]
       [--apply] [--json]

Dry-run prints the RQ-RESEARCH lines restockQueue would append for the
current UTC day; --apply persists them to the queue (default: the runs
dir's queue/router-queue.md, $ASHLR_RUNS_DIR or ~/.ashlr-runs) under the
shared research-digest lock. --topics is the TOPICS.md file whose
'- ID | question' bullets the seam reads. --hold is a case-insensitive
literal phrase or topic/queue ID the seam must not schedule — repeat it,
omit it for the explicit empty hold list.`;

const display = (value: string): string => sanitizeCommandLine(value).replace(/\n+/g, ' ');

interface Flags {
  topics?: string;
  queue?: string;
  holds: string[];
  dailyTarget?: number;
  apply: boolean;
  json: boolean;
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
      case '--daily-target': {
        if (flags.dailyTarget !== undefined) return 'usage';
        const target = Number(value);
        if (!Number.isInteger(target) || target < 2 || target > 4) return 'usage';
        flags.dailyTarget = target;
        break;
      }
    }
  }
  return flags;
}

function printReport(report: ResearchRestockRunReport): void {
  const { counts } = report;
  console.log(`research-restock: ${report.added.length} line(s) minted for ${report.day} (target ${report.dailyTarget})${report.applied ? ' (applied)' : ' (dry-run)'}`);
  console.log(`inputs: ${counts.topicIds} topic id(s), ${counts.existingToday} existing RQ-RESEARCH-${report.day}- id(s), ${counts.holds} hold(s)`);
  console.log(`topics: ${display(report.topics)}`);
  console.log(`queue: ${display(report.queue)}`);
  for (const line of report.added) console.log(display(line));
  if (report.applied) console.log(`queued: ${report.added.length ? report.added.map(line => line.split(' ')[0]).join(', ') : 'none'}`);
}

export async function cmdFleetResearchRestock(args: string[]): Promise<number> {
  const parsed = parseArgs(args);
  if (parsed === 'help') { console.log(USAGE); return 0; }
  if (parsed === 'usage' || parsed.topics === undefined) {
    console.error(USAGE);
    return 2;
  }
  const json = parsed.json;
  const fail = (message: string, code = 1): number => {
    if (json) console.log(JSON.stringify({ ok: false, error: message }));
    else console.error(`research-restock: ${display(message)}`);
    return code;
  };

  try {
    const report = await runResearchRestock({
      topicsPath: resolve(parsed.topics),
      queuePath: parsed.queue === undefined ? defaultResearchRestockQueuePath() : resolve(parsed.queue),
      holdList: parsed.holds,
      ...(parsed.dailyTarget !== undefined ? { dailyTarget: parsed.dailyTarget } : {}),
      apply: parsed.apply,
    });
    if (json) { console.log(JSON.stringify(report, null, 2)); return 0; }
    printReport(report);
    return 0;
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}
