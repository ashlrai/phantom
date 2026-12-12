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
 *
 * `--emit-existing <cases.json>` and `--emit-candidates <cases.json>`
 * are the producer halves for the two inputs: they scan `--root`
 * (default the fleet checkout convention) for declared vitest case
 * titles and write the {repo,file,title} arrays the gate consumes —
 * `--emit-existing` the non-todo cases it dedups against,
 * `--emit-candidates` the todo-mode declarations that are the supply.
 * Emit mode takes no candidate/queue flags and writes only its output
 * file(s); both emit flags may be given together and then share one
 * checkout scan.
 * Exit codes: 0 ok, 1 unreadable input or apply failure, 2 bad usage.
 */
import { resolve } from 'node:path';

import {
  defaultTestSupplyQueuePath,
  runTestSupply,
  type TestSupplyRunReport,
} from '../core/driver/test-supply-run.js';
import type { TestSupplyCasesEmitReport } from '../core/driver/test-case-inventory.js';
import { sanitizeCommandLine } from '../core/verse/shell-integration.js';

const USAGE = `Usage: phm fleet test-supply --candidates <cases.json> --existing <cases.json>
       [--active <files.json>] [--candidates-journal <candidates.jsonl>]
       [--queue <queue.md>] [--apply] [--json]
       phm fleet test-supply --emit-existing <cases.json>
       [--emit-candidates <cases.json>]
       [--root <checkout>] [--repo <label>] [--json]

Dry-run prints the RQ-TESTSUPPLY plan; --apply appends the minted lines to
the queue (default: the runs dir's queue/router-queue.md) under the shared
research-digest lock. Inputs are JSON arrays of caller-supplied
{repo,file,title} evidence — never invented titles.

--candidates-journal merges the agent-derived candidates journal
(default location: the runs dir's metrics/test-supply-candidates.jsonl,
one test-supply-candidate.v1 row per line) into the plan after the
--candidates rows; a missing file is 'absent' and malformed lines are
counted ignored, never fatal.

--emit-existing scans the checkout's *.test.* files and writes the
{repo,file,title} array --existing consumes; --emit-candidates writes the
todo-mode declarations --candidates consumes (default root
~/Projects/ashlrai/phantom, default repo label 'phantom').`;

const display = (value: string): string => sanitizeCommandLine(value).replace(/\n+/g, ' ');

interface Flags {
  candidates?: string;
  existing?: string;
  active?: string;
  candidatesJournal?: string;
  queue?: string;
  emitExisting?: string;
  emitCandidates?: string;
  root?: string;
  repo?: string;
  apply: boolean;
  json: boolean;
}

function parseArgs(args: string[]): Flags | 'help' | 'usage' {
  const flags: Flags = { apply: false, json: false };
  const valueFlags = new Set(['--candidates', '--existing', '--active', '--candidates-journal', '--queue', '--emit-existing', '--emit-candidates', '--root', '--repo']);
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
      case '--candidates-journal': if (flags.candidatesJournal !== undefined) return 'usage'; flags.candidatesJournal = value; break;
      case '--queue': if (flags.queue !== undefined) return 'usage'; flags.queue = value; break;
      case '--emit-existing': if (flags.emitExisting !== undefined) return 'usage'; flags.emitExisting = value; break;
      case '--emit-candidates': if (flags.emitCandidates !== undefined) return 'usage'; flags.emitCandidates = value; break;
      case '--root': if (flags.root !== undefined) return 'usage'; flags.root = value; break;
      case '--repo': if (flags.repo !== undefined) return 'usage'; flags.repo = value; break;
    }
  }
  return flags;
}

function printReport(report: TestSupplyRunReport): void {
  const { plan, counts } = report;
  console.log(`test-supply: ${plan.batches.length} batch(es), ${plan.dropped.length} drop(s), ${plan.withheld.length} withheld group(s)${report.applied ? ' (applied)' : ' (dry-run)'}`);
  console.log(`inputs: ${counts.candidates} candidate(s), ${counts.existing} existing case(s), ${counts.activeFiles} active file(s)${report.candidatesJournalState !== null ? `, journal ${report.candidatesJournalState} (${counts.candidatesJournal} row(s)${counts.candidatesJournalIgnored ? `, ${counts.candidatesJournalIgnored} ignored` : ''})` : ''}; queue ${display(report.queue)}`);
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

async function emitSnapshots(flags: Flags): Promise<TestSupplyCasesEmitReport[]> {
  const { emitTestSupplyCases, emitTestSupplySnapshots, defaultTestSupplyCasesRoot } =
    await import('../core/driver/test-case-inventory.js');
  const shared = {
    root: flags.root === undefined ? defaultTestSupplyCasesRoot() : resolve(flags.root),
    repo: flags.repo ?? 'phantom',
  };
  // Both emit flags share one checkout scan; a lone flag scans once for
  // its own partition.
  if (flags.emitExisting !== undefined && flags.emitCandidates !== undefined) {
    return emitTestSupplySnapshots({
      ...shared,
      existingOut: resolve(flags.emitExisting),
      candidatesOut: resolve(flags.emitCandidates),
    });
  }
  const kind = flags.emitCandidates !== undefined ? 'candidates' : 'existing';
  const outPath = resolve(flags.emitCandidates ?? flags.emitExisting!);
  return [emitTestSupplyCases({ ...shared, outPath, kind })];
}

function printEmitReport(report: TestSupplyCasesEmitReport): void {
  const truncated = report.truncated.files || report.truncated.totalBytes
    ? ' (TRUNCATED — inventory is partial)'
    : '';
  const noun = report.kind === 'candidates' ? 'todo case(s)' : 'case(s)';
  const label = report.kind === 'candidates' ? 'candidates' : 'cases';
  console.log(`test-supply ${label}: ${report.cases} ${noun} across ${report.filesScanned} file(s)` +
    `${report.filesSkipped ? `, ${report.filesSkipped} skipped` : ''}` +
    `${report.duplicateCases ? `, ${report.duplicateCases} duplicate(s)` : ''} -> ${display(report.out)} (${report.bytes} bytes)${truncated}`);
}

export async function cmdFleetTestSupply(args: string[]): Promise<number> {
  const parsed = parseArgs(args);
  if (parsed === 'help') { console.log(USAGE); return 0; }
  if (parsed === 'usage') {
    console.error(USAGE);
    return 2;
  }
  const json = parsed.json;
  const fail = (message: string, code = 1): number => {
    if (json) console.log(JSON.stringify({ ok: false, error: message }));
    else console.error(`test-supply: ${display(message)}`);
    return code;
  };

  if (parsed.emitExisting !== undefined || parsed.emitCandidates !== undefined) {
    // Emit mode produces the --existing/--candidates snapshots; every
    // consume-side flag is meaningless beside them and refusing them
    // keeps the contract clear. The two emit flags may combine — each
    // scans the checkout once for its own partition.
    if (parsed.candidates !== undefined || parsed.existing !== undefined || parsed.active !== undefined
      || parsed.candidatesJournal !== undefined || parsed.queue !== undefined || parsed.apply) {
      console.error(USAGE);
      return 2;
    }
    try {
      const reports = await emitSnapshots(parsed);
      if (parsed.json) {
        // One emit prints its report object; two emit flags print the
        // pair as an array so --json stays a single parseable document.
        console.log(JSON.stringify(reports.length === 1 ? reports[0] : reports, null, 2));
      } else {
        for (const report of reports) printEmitReport(report);
      }
      return 0;
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
  }

  if (!parsed.candidates || !parsed.existing) {
    console.error(USAGE);
    return 2;
  }
  // --root/--repo only mean something to the emit path.
  if (parsed.root !== undefined || parsed.repo !== undefined) {
    console.error(USAGE);
    return 2;
  }

  try {
    const report = await runTestSupply({
      candidatesPath: resolve(parsed.candidates),
      existingPath: resolve(parsed.existing),
      activePath: parsed.active === undefined ? undefined : resolve(parsed.active),
      candidatesJournalPath: parsed.candidatesJournal === undefined ? undefined : resolve(parsed.candidatesJournal),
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
