/**
 * `phm fleet test-supply` — the reviewed gate for the DRIVER-3
 * regression-test supply seam (docs/TEST-SUPPLY.md).
 *
 * Reads caller-supplied JSON evidence — candidate {repo, file, title}
 * triples, the repository's existing cases, optional busy files — plans
 * RQ-TESTSUPPLY-<digest> P1 batches with drop/withhold diagnostics, and
 * only with `--apply` appends the minted lines to the queue under the
 * shared research-digest lock via restockTestQueue. Dry-run by default:
 * no writes, no network, no model calls; candidates are never invented.
 * Exit codes: 0 ok, 1 unreadable input or apply failure, 2 bad usage.
 */
import { resolve } from 'node:path';

import {
  defaultTestSupplyQueuePath,
  runTestSupply,
  type TestSupplyRunReport,
} from '../core/driver/test-supply-run.js';
import { sanitizeCommandLine } from '../core/verse/shell-integration.js';

const USAGE = `Usage: phm fleet test-supply --candidates <cases.json> --existing <cases.json>
       [--active <files.json>] [--queue <queue.md>] [--apply] [--json]

Dry-run prints the RQ-TESTSUPPLY plan; --apply appends the minted lines to
the queue (default: the runs dir's queue/router-queue.md) under the shared
research-digest lock. Inputs are JSON arrays of caller-supplied
{repo,file,title} evidence — never invented titles.`;

const display = (value: string): string => sanitizeCommandLine(value).replace(/\n+/g, ' ');

interface Flags {
  candidates?: string;
  existing?: string;
  active?: string;
  queue?: string;
  apply: boolean;
  json: boolean;
}

function parseArgs(args: string[]): Flags | 'help' | 'usage' {
  const flags: Flags = { apply: false, json: false };
  const valueFlags = new Set(['--candidates', '--existing', '--active', '--queue']);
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
      case '--existing': if (flags.existing !== undefined) return 'usage'; flags.existing = value; break;
      case '--active': if (flags.active !== undefined) return 'usage'; flags.active = value; break;
      case '--queue': if (flags.queue !== undefined) return 'usage'; flags.queue = value; break;
    }
  }
  return flags;
}

function printReport(report: TestSupplyRunReport): void {
  const { plan, counts } = report;
  console.log(`test-supply: ${plan.batches.length} batch(es), ${plan.dropped.length} drop(s), ${plan.withheld.length} withheld group(s)${report.applied ? ' (applied)' : ' (dry-run)'}`);
  console.log(`inputs: ${counts.candidates} candidate(s), ${counts.existing} existing case(s), ${counts.activeFiles} active file(s); queue ${display(report.queue)}`);
  for (const batch of plan.batches) {
    console.log(`${batch.id} ${batch.repo}/${batch.file} (${batch.cases} case(s))`);
    console.log(`  ${batch.line}`);
  }
  for (const drop of plan.dropped) {
    console.log(`drop ${drop.repo}/${drop.file} "${display(drop.title)}" reason=${drop.reason}`);
  }
  for (const group of plan.withheld) {
    console.log(`withheld ${group.repo}/${group.file} ${group.cases} case(s) reason=${group.reason}`);
  }
  if (report.applied) console.log(`queued: ${report.queued.length ? report.queued.join(', ') : 'none'}`);
}

export async function cmdFleetTestSupply(args: string[]): Promise<number> {
  const parsed = parseArgs(args);
  if (parsed === 'help') { console.log(USAGE); return 0; }
  if (parsed === 'usage' || !parsed.candidates || !parsed.existing) {
    console.error(USAGE);
    return 2;
  }
  const json = parsed.json;
  const fail = (message: string, code = 1): number => {
    if (json) console.log(JSON.stringify({ ok: false, error: message }));
    else console.error(`test-supply: ${display(message)}`);
    return code;
  };

  try {
    const report = await runTestSupply({
      candidatesPath: resolve(parsed.candidates),
      existingPath: resolve(parsed.existing),
      activePath: parsed.active === undefined ? undefined : resolve(parsed.active),
      queuePath: parsed.queue === undefined ? defaultTestSupplyQueuePath() : resolve(parsed.queue),
      apply: parsed.apply,
    });
    if (json) { console.log(JSON.stringify(report, null, 2)); return 0; }
    printReport(report);
    return 0;
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}
