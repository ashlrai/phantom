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
 *
 * `append <repo> <file> <title> [...]` is the agent-producer half for
 * the evidence classes no scan can see: it records derived
 * {repo,file,title} triples as test-supply-candidate.v1 rows in the
 * candidates journal (docs/TEST-SUPPLY.md) through
 * appendTestSupplyCandidate. Every triple must pass the same admission
 * contract planTestSupply applies or the whole call is refused before
 * anything is written; preview is the default and `--apply` appends.
 * Exit codes: 0 ok, 1 unreadable input or apply failure, 2 bad usage.
 */
import { resolve } from 'node:path';

import {
  defaultTestSupplyQueuePath,
  runTestSupply,
  type TestSupplyRunReport,
} from '../core/driver/test-supply-run.js';
import {
  admitTestSupplyCase,
  type TestSupplyCaseField,
} from '../core/driver/test-supply.js';
import {
  appendTestSupplyCandidate,
  defaultTestSupplyCandidatesPath,
} from '../core/driver/test-supply-candidates.js';
import type { TestSupplyCasesEmitReport } from '../core/driver/test-case-inventory.js';
import { sanitizeCommandLine } from '../core/verse/shell-integration.js';

/** Triples one append call may carry — a sanity bound on journal writes per invocation. */
const APPEND_MAX_ROWS = 100;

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
~/Projects/ashlrai/phantom, default repo label 'phantom').

append records agent-derived candidates into the journal the probe and
--candidates-journal consume:
  phm fleet test-supply append <repo> <file> <title> [<repo> <file> <title> ...]
         [--source <label>] [--journal <path>] [--apply] [--json]`;

const APPEND_USAGE = `Usage: phm fleet test-supply append <repo> <file> <title> [<repo> <file> <title> ...]
       [--source <label>] [--journal <path>] [--apply] [--json]

Appends agent-derived candidate rows (test-supply-candidate.v1) to the
candidates journal — default the runs dir's
metrics/test-supply-candidates.jsonl ($ASHLR_RUNS_DIR when absolute, else
~/.ashlr-runs) — the drop point docs/TEST-SUPPLY.md defines for evidence no
checkout scan can see (review findings, flake reports, coverage gaps an
agent names). Each group of three positionals is one {repo, file, title}
triple and must pass the same admission contract planTestSupply applies —
repo slug, repo-relative *.test.* file, title bounds — or the whole call is
refused before anything is written. A '--' separator ends flag parsing so
a title may start with a dash. Preview is the default and writes nothing; --apply
appends the rows (O_APPEND, mode 0600, one shared timestamp per call).
Repeated triples inside one call collapse to the first. --source is
optional bounded provenance ('review-signals', 'flake-journal', 'manual').
At most ${APPEND_MAX_ROWS} triples per call. Exit 0 ok, 1 journal write
failure, 2 bad usage or contract refusal.`;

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

// ---------------------------------------------------------------------------
// append — the agent-producer half of the candidates journal
// ---------------------------------------------------------------------------

interface AppendArgs {
  help: boolean;
  json: boolean;
  apply: boolean;
  source?: string;
  journal?: string;
  positionals: string[];
}

function parseAppendArgs(args: string[]): AppendArgs | 'usage' {
  const out: AppendArgs = { help: false, json: false, apply: false, positionals: [] };
  let flagsDone = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!flagsDone && arg === '--') { flagsDone = true; continue; }
    if (!flagsDone && (arg === '--help' || arg === '-h')) {
      return { help: true, json: false, apply: false, positionals: [] };
    }
    if (!flagsDone && arg === '--json') { if (out.json) return 'usage'; out.json = true; continue; }
    if (!flagsDone && arg === '--apply') { if (out.apply) return 'usage'; out.apply = true; continue; }
    if (!flagsDone && (arg === '--source' || arg === '--journal')) {
      const value = args[++i];
      if (value === undefined || value.startsWith('--')) return 'usage';
      if (arg === '--source') {
        if (out.source !== undefined || value.trim() === '') return 'usage';
        out.source = value;
      } else {
        if (out.journal !== undefined) return 'usage';
        out.journal = value;
      }
      continue;
    }
    if (!flagsDone && arg.startsWith('--')) return 'usage';
    out.positionals.push(arg);
  }
  return out;
}

const APPEND_FIELD_RULE: Record<TestSupplyCaseField, string> = {
  repo: 'repo must match [a-z0-9][a-z0-9-]*',
  file: 'file must be a repo-relative *.test.* path without "." or ".." segments',
  title: 'title must be 1-120 characters after trimming, with no control characters, line separators or "|"',
};

interface AppendRow { repo: string; file: string; title: string }

interface AppendPlan {
  rows: AppendRow[];
  duplicates: number;
  errors: { triple: number; field: TestSupplyCaseField }[];
}

/**
 * Group positionals into triples and admit each through the planner's own
 * contract. Every triple is checked before anything is written, so one bad
 * row refuses the whole call rather than leaving a partial batch behind.
 */
function planAppend(positionals: readonly string[]): AppendPlan {
  const rows: AppendRow[] = [];
  const errors: AppendPlan['errors'] = [];
  const seen = new Set<string>();
  let duplicates = 0;
  for (let t = 0; t * 3 < positionals.length; t++) {
    const repo = positionals[t * 3]!;
    const file = positionals[t * 3 + 1]!;
    const title = positionals[t * 3 + 2]!;
    const admission = admitTestSupplyCase({ repo, file, title });
    if (!admission.ok) {
      errors.push({ triple: t + 1, field: admission.field });
      continue;
    }
    const key = `${repo}\0${file}\0${admission.title.toLowerCase()}`;
    if (seen.has(key)) { duplicates++; continue; }
    seen.add(key);
    rows.push({ repo, file, title: admission.title });
  }
  return { rows, duplicates, errors };
}

async function cmdTestSupplyAppend(args: string[]): Promise<number> {
  const parsed = parseAppendArgs(args);
  if (parsed === 'usage') { console.error(APPEND_USAGE); return 2; }
  if (parsed.help) { console.log(APPEND_USAGE); return 0; }
  const journal = parsed.journal === undefined ? defaultTestSupplyCandidatesPath() : resolve(parsed.journal);
  if (parsed.positionals.length === 0 || parsed.positionals.length % 3 !== 0
    || parsed.positionals.length / 3 > APPEND_MAX_ROWS) {
    console.error(APPEND_USAGE);
    return 2;
  }
  const plan = planAppend(parsed.positionals);
  const candidates = parsed.positionals.length / 3;
  const base = {
    schema: 'fleet.test-supply-append.v1' as const,
    journal,
    candidates,
    rows: plan.rows.length,
    duplicates: plan.duplicates,
    source: parsed.source ?? null,
  };
  if (plan.errors.length > 0) {
    if (parsed.json) {
      console.log(JSON.stringify({ ...base, status: 'refused', appended: 0, errors: plan.errors }));
    } else {
      console.error(`test-supply append: refused — ${plan.errors.length} of ${candidates} triple(s) fail the planner contract:`);
      for (const e of plan.errors) console.error(`  triple ${e.triple}: ${APPEND_FIELD_RULE[e.field]}`);
    }
    return 2;
  }
  if (!parsed.apply) {
    if (parsed.json) {
      console.log(JSON.stringify({ ...base, status: 'preview', appended: 0, note: 'pass --apply to append these rows' }));
    } else {
      console.log(`test-supply append: ${plan.rows.length} row(s) -> ${display(journal)} (preview — pass --apply to append)`);
      for (const row of plan.rows) {
        console.log(`  ${display(row.repo)} ${display(row.file)} "${display(row.title)}"`);
      }
      if (plan.duplicates > 0) console.log(`  (${plan.duplicates} duplicate triple(s) collapsed)`);
    }
    return 0;
  }
  const now = new Date();
  let appended = 0;
  try {
    for (const row of plan.rows) {
      appendTestSupplyCandidate(
        { repo: row.repo, file: row.file, title: row.title, ...(parsed.source === undefined ? {} : { source: parsed.source }) },
        { path: journal, now },
      );
      appended++;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (parsed.json) {
      console.log(JSON.stringify({ ...base, status: 'failed', appended, error: message }));
    } else {
      console.error(`test-supply append: journal write failed after ${appended} row(s): ${display(message)}`);
    }
    return 1;
  }
  if (parsed.json) {
    console.log(JSON.stringify({ ...base, status: 'applied', appended }));
  } else {
    console.log(`test-supply append: appended ${appended} row(s) -> ${display(journal)}`);
  }
  return 0;
}

export async function cmdFleetTestSupply(args: string[]): Promise<number> {
  if (args[0] === 'append') return cmdTestSupplyAppend(args.slice(1));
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
