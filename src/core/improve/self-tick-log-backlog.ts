/**
 * Scheduled self-tick stdout/stderr journal recurring adverse evidence →
 * self-improvement backlog items.
 *
 * `ashlr fleet self-tick --json` is the fleet's scheduled maintenance
 * pass — the launchd agent / systemd user timer selfTickSchedule
 * (src/core/fleet/self-tick-schedule.ts) installs runs it every
 * SELF_TICK_DEFAULT_INTERVAL_SECONDS (900s, configurable 300–3600) —
 * and every real run appends its whole `--json` report, one single
 * line, to ~/.ashlr/logs/self-tick.jsonl under the user's home: the
 * same file serves as StandardOutPath and StandardErrorPath, so each
 * invocation's stdout report and any stderr it produced interleave in
 * append order. capSelfTickLog (src/core/fleet/self-tick-log-cap.ts)
 * bounds the file in place at the start of every run — over 2 MiB the
 * newest 512 KiB survives — which is why this feed reads a bounded
 * tail and states truncation as a lower bound.
 *
 * The run-record journal queue/self-tick.jsonl — the evidence
 * selfTickBacklogItems folds — only sees invocations that reach
 * runSelfTick: appendSelfTickLine runs inside it for 'ran' and 'busy'
 * outcomes alike. An invocation that dies BEFORE its report — an
 * uncaught throw or failed import (a bad deploy breaking a module the
 * CLI loads eagerly), a native abort or heap OOM, a module-resolution
 * failure — prints node's fatal stderr and exits without a report
 * line and without a queue record; an invocation refused at argv
 * parse prints the CLI's own `Invalid arguments.` line and exits 2,
 * again with no report and no record. launchdRunsBacklogItems can
 * flag the label when exit codes churn, but nothing folded the stderr
 * signatures themselves, and a host whose schedule drifted (the
 * installed unit's argv no longer parses) refused every tick in
 * silence. Until now the log's only reader was the capper itself.
 *
 * selfTickLogBacklogItems carries the journal into discoverBacklog, so
 * `phm improve discover` and the scheduler's autoDiscover queue it
 * exactly like the sibling eval-passk, ideation-tick and
 * model-radar-run scheduled-unit sources beside it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once through readLedgerTail's
 *    bounded no-follow tail; nothing is written and no process,
 *    launchctl or network is touched. A missing, non-file or
 *    unreadable journal yields no items — unknown stays unknown,
 *    never a guessed tally — while a truncated tail still folds the
 *    retained lines with the prompts stating the counts as lower
 *    bounds.
 *  - Run reports count only under the writer's contract. A line is a
 *    scheduled-run document only when it parses to the exact shape
 *    cmdFleetSelfTick's --json path prints — {v:1, at, mode, state,
 *    steps[], …, logCap:{state}} with mode inside {apply, dry-run},
 *    state inside {ran, busy} and logCap.state inside the cap
 *    result's four states. The logCap field is what separates a real
 *    tick report from the different single-line documents a manual
 *    `--last`/`--status` prints into the same sink; off-contract JSON
 *    lines count as invalidDocs, never guessed. A report stamped past
 *    the clock-skew tolerance still proves a completed run but cannot
 *    anchor the timespan — it counts as skewed coverage.
 *  - Adverse means an unambiguous fatal or refusal signature, never
 *    stack-shape guessing. A line is fatal evidence only when it is
 *    node's own death marker — the `Node.js v<semver>` footer every
 *    uncaught exception prints, a `FATAL ERROR:` native-abort header,
 *    or the heap-OOM text inside one — each counted once per line, so
 *    one death's multi-line trace counts once through its footer or
 *    header. A line is refusal evidence only when it is the CLI's own
 *    `Invalid arguments. Usage: ashlr fleet self-tick …` exit-2 line —
 *    the scheduled unit's argv is fixed at install, so a refused
 *    invocation means the installed arguments drifted from the
 *    parser (an upgrade renamed a flag the plist still passes) or a
 *    manual invocation fat-fingered; three refusals in the retained
 *    tail is a pattern, not a typo. Every other non-report line —
 *    node warnings, verb diagnostics the step error channel reprints,
 *    manual --help/--last text, torn writes — is coverage only:
 *    counted, never quoted, never evidence. A step verb's error()
 *    output can carry stack-shaped text without being a process
 *    death, which is exactly why only the runtime's own markers
 *    count; a spawned child's fatal output inherited into the shared
 *    sink is still adverse evidence for the pass, and the prompts say
 *    so honestly.
 *  - Recurring is a count inside the retained tail, not days. The
 *    cap keeps ~512 KiB of mostly-full reports — hours, never the
 *    week the sibling day-windowed feeds prove — so the emit bar is
 *    SELF_TICK_LOG_MIN_* recorded signatures, the same count-bar
 *    convention eval-passk-backlog applies to its own short-retention
 *    scheduled journal. Prompts state the retained run-report count
 *    and first-to-last report span so a burst inside one bad window
 *    reads as a burst, and a truncated tail is always a lower bound.
 *  - Pure silence stays silent. A tail with no fatal signatures, no
 *    refusals and no classified evidence emits nothing — host sleep,
 *    an uninstalled schedule and a quiet week are indistinguishable
 *    from healthy silence, the same unknown-stays-unknown bar the
 *    sibling feeds apply.
 *  - The journal describes this install's fleet machinery and carries
 *    no repository column, so items emit only when the backlog
 *    target's repository name is 'phantom' — the same last-segment
 *    rule the sibling fleet-evidence sources apply.
 *  - Dedup is downstream. The item ids are stable axis names, so a
 *    refresh re-derives the same ids and appendUserBacklogItems adds
 *    only what is new; shifted tallies do not spawn twin items and a
 *    tail that recovers simply stops re-adding.
 *  - Every emitted prompt keeps the evidence framing: counts are
 *    quoted only as recorded, the report span is the stated time
 *    bound, no stderr text reaches a prompt (signatures are
 *    classified, never quoted), and the brief names the journal, the
 *    schedule module, the tick CLI/core and the sibling self-tick
 *    feed — with the usual no-change escape when the window has
 *    rolled forward, the schedule was retuned or removed, or the
 *    cause is owner-side or pinned ops machinery.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';

/** Items one call may emit: at most one per evidence axis. */
export const SELF_TICK_LOG_MAX_ITEMS = 2;
const SELF_TICK_LOG_ITEM_HARD_MAX = 25;
/**
 * Bounded tail of the journal. The cap keeps the newest 512 KiB once
 * the file passes 2 MiB, and a single run's report line can itself be
 * tens of KiB — 1 MiB covers the kept tail plus the in-flight run's
 * own output on every host; a larger file still folds its newest
 * lines flagged as a lower bound.
 */
export const SELF_TICK_LOG_TAIL_BYTES = 1024 * 1024;
/** Fatal signatures the retained tail needs before pre-report deaths count as recurring. */
export const SELF_TICK_LOG_MIN_FATAL = 3;
/** Refusal lines the retained tail needs before argv drift counts as recurring. */
export const SELF_TICK_LOG_MIN_REFUSED = 3;
/** Future-skew allowance on report timestamps, the sibling feeds' one-minute tolerance for same-host clock drift. */
export const SELF_TICK_LOG_FUTURE_SKEW_MS = 60_000;
/** The fleet's own repository label: self-tick evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;

/** Node's uncaught-exception footer — printed once per process death, never by application code. */
const NODE_FATAL_FOOTER = /^Node\.js v\d+\.\d+\.\d+\s*$/;
/** Node's native-abort header (heap OOM, failed CHECK, abort()) — the process dies without a JS footer. */
const NODE_FATAL_ERROR = /^FATAL ERROR:/;
/** The heap-exhaustion text node prints inside its FATAL ERROR block. */
const NODE_HEAP_OOM = /JavaScript heap out of memory/;
/** cmdFleetSelfTick's own exit-2 line — `Invalid arguments. ${usage first line}` — emitted before any run report. */
const REFUSED_USAGE = /^Invalid arguments\. Usage: ashlr fleet self-tick\b/;

const RUN_MODES = new Set(['apply', 'dry-run']);
const RUN_STATES = new Set(['ran', 'busy']);
const LOG_CAP_STATES = new Set(['absent', 'under', 'capped', 'skipped']);

export interface SelfTickLogItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Home the journal resolves under (default: os.homedir()); the unit writes <home>/.ashlr/logs/self-tick.jsonl. */
  homeDir?: string;
  /** Journal path override (default: <homeDir>/.ashlr/logs/self-tick.jsonl). */
  journalPath?: string;
  /** Most items one call emits (default SELF_TICK_LOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring report-skew and the prompt's span text (default: now). */
  now?: Date;
}

/** One validated scheduled-run document: the tick's own `at` plus the contract fields the fold trusts. */
export interface SelfTickLogRun {
  atMs: number;
  mode: string;
  state: string;
}

/** Journal coverage the prompts state: what the bounded read and line parse actually saw. */
export interface SelfTickLogCoverage {
  /** Lines that parsed as JSON but failed the run-document contract — manual --last/--status docs and foreign records. */
  invalidDocs: number;
  /** Non-report, non-signature lines — node warnings, verb diagnostics, manual text, torn writes. */
  strayLines: number;
  /** True when the bounded tail cut older bytes: counts are a lower bound. */
  truncated: boolean;
  /** The ledger read's own state when it was not 'read'. */
  sourceState: string;
}

/** The fold's measured evidence; every count is over the retained tail only. */
export interface SelfTickLogEvidence {
  /** Valid run documents in the retained tail (ran and busy invocations alike). */
  runDocs: number;
  /** Run documents stamped past the clock-skew tolerance — completed runs that cannot anchor the span. */
  skewedDocs: number;
  /** Earliest non-skewed report's ms anchor; null when none. */
  firstReportMs: number | null;
  /** Latest non-skewed report's ms anchor; null when none. */
  lastReportMs: number | null;
  /** Node fatal signatures in the whole retained tail — context, including episodes later reports proved recovered. */
  fatalEvents: number;
  /** Fatal signatures after the newest valid run report (the whole tail when none exists); only these are active evidence. */
  tailFatalEvents: number;
  /** The CLI's own `Invalid arguments.` exit-2 lines in the whole retained tail — context. */
  refusedEvents: number;
  /** Refusal lines after the newest valid run report (the whole tail when none exists); only these are active evidence. */
  tailRefusedEvents: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Pure: validate one parsed line against the shape cmdFleetSelfTick's
 * --json success path prints — the fleet.self-tick run report plus the
 * logCap stamp only that path adds. Steps stay an unvalidated array:
 * the fold counts invocations, never step contents. Anything else —
 * the --last/--status views, foreign JSON — is not a journaled run.
 */
export function parseSelfTickLogRunDoc(value: unknown): SelfTickLogRun | null {
  if (!isRecord(value)) return null;
  if (value['v'] !== 1) return null;
  const at = value['at'];
  const atMs = typeof at === 'string' ? Date.parse(at) : NaN;
  if (!Number.isFinite(atMs)) return null;
  const mode = value['mode'];
  const state = value['state'];
  if (typeof mode !== 'string' || !RUN_MODES.has(mode)) return null;
  if (typeof state !== 'string' || !RUN_STATES.has(state)) return null;
  if (!Array.isArray(value['steps'])) return null;
  const logCap = value['logCap'];
  if (!isRecord(logCap) || typeof logCap['state'] !== 'string' || !LOG_CAP_STATES.has(logCap['state'])) return null;
  return { atMs, mode, state };
}

/** A line carrying node's own process-death marker — counted once per line. */
function isFatalLine(line: string): boolean {
  return NODE_FATAL_FOOTER.test(line) || NODE_FATAL_ERROR.test(line) || NODE_HEAP_OOM.test(line);
}

/**
 * Pure: parse one self-tick.jsonl file's text into run documents and
 * classified stderr counts plus coverage. Every non-empty line is
 * either a run document (single-line JSON on the writer's contract),
 * an off-contract JSON record, a fatal signature, a refusal line or
 * unclassified noise — nothing is quoted and nothing is guessed.
 */
export function parseSelfTickLogJournal(text: string): {
  runs: SelfTickLogRun[];
  fatalEvents: number;
  refusedEvents: number;
  tailFatalEvents: number;
  tailRefusedEvents: number;
  strayLines: number;
  invalidDocs: number;
} {
  const runs: SelfTickLogRun[] = [];
  let fatalEvents = 0;
  let refusedEvents = 0;
  let tailFatalEvents = 0;
  let tailRefusedEvents = 0;
  let strayLines = 0;
  let invalidDocs = 0;
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    if (line.startsWith('{')) {
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        strayLines += 1;
        continue;
      }
      const run = parseSelfTickLogRunDoc(value);
      if (run !== null) {
        runs.push(run);
        // A completed invocation is proof the schedule recovered. Older
        // undated stderr is context only, so the active tail restarts here.
        tailFatalEvents = 0;
        tailRefusedEvents = 0;
      } else {
        invalidDocs += 1;
      }
      continue;
    }
    if (isFatalLine(line)) {
      fatalEvents += 1;
      tailFatalEvents += 1;
      continue;
    }
    if (REFUSED_USAGE.test(line)) {
      refusedEvents += 1;
      tailRefusedEvents += 1;
      continue;
    }
    strayLines += 1;
  }
  return { runs, fatalEvents, refusedEvents, tailFatalEvents, tailRefusedEvents, strayLines, invalidDocs };
}

/**
 * Pure: fold the parsed journal into the measured evidence. Run
 * documents stamped past the clock-skew tolerance still count as
 * completed runs but cannot anchor the span — their `at` is corrupt
 * evidence, the sibling feeds' rule. The span is the earliest-to-
 * latest non-skewed report, the stated time bound the prompts quote.
 */
export function foldSelfTickLogEvidence(
  parsed: {
    runs: readonly SelfTickLogRun[];
    fatalEvents: number;
    refusedEvents: number;
    tailFatalEvents: number;
    tailRefusedEvents: number;
  },
  opts: { nowMs: number; skewMs?: number },
): SelfTickLogEvidence {
  const skewMs = opts.skewMs ?? SELF_TICK_LOG_FUTURE_SKEW_MS;
  const futureCeil = opts.nowMs + skewMs;
  let skewedDocs = 0;
  let firstReportMs: number | null = null;
  let lastReportMs: number | null = null;
  for (const run of parsed.runs) {
    if (run.atMs > futureCeil) {
      skewedDocs += 1;
      continue;
    }
    if (firstReportMs === null || run.atMs < firstReportMs) firstReportMs = run.atMs;
    if (lastReportMs === null || run.atMs > lastReportMs) lastReportMs = run.atMs;
  }
  return {
    runDocs: parsed.runs.length,
    skewedDocs,
    firstReportMs,
    lastReportMs,
    fatalEvents: parsed.fatalEvents,
    tailFatalEvents: parsed.tailFatalEvents,
    refusedEvents: parsed.refusedEvents,
    tailRefusedEvents: parsed.tailRefusedEvents,
  };
}

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

function coverageNote(coverage: SelfTickLogCoverage, skewedDocs: number): string {
  const parts: string[] = [];
  if (coverage.invalidDocs > 0) parts.push(`${coverage.invalidDocs} JSON line(s) failed the run-document contract and were not counted as runs`);
  if (coverage.strayLines > 0) parts.push(`${coverage.strayLines} non-report stderr line(s) between records`);
  if (skewedDocs > 0) parts.push(`${skewedDocs} run report(s) stamped past the clock-skew tolerance and were not used for the span`);
  if (coverage.truncated) parts.push('the bounded tail cut older lines, so counts are a lower bound');
  if (coverage.sourceState !== 'read') parts.push(`the journal read state was '${coverage.sourceState}'`);
  return parts.length === 0 ? '' : ` Journal coverage: ${parts.join('; ')}.`;
}

const EVIDENCE = 'The evidence is ~/.ashlr/logs/self-tick.jsonl under the user\'s home — the stdout+stderr sink selfTickSchedule (src/core/fleet/self-tick-schedule.ts) gives the scheduled `ashlr fleet self-tick --json` unit (launchd ai.ashlr.phantom.self-tick / systemd phm-self-tick.{service,timer}), one single-line run report per invocation that reaches runSelfTick — {v:1, at, mode, state, steps[], …, logCap:{state}} — with node\'s fatal stderr and the CLI\'s own refusal line interleaved for invocations that die or are refused before a report exists. capSelfTickLog (src/core/fleet/self-tick-log-cap.ts) trims the file in place at every run\'s start: over 2 MiB the newest 512 KiB survives. The run-record journal queue/self-tick.jsonl that selfTickBacklogItems folds only sees invocations that reach runSelfTick — appendSelfTickLine runs inside it — so a pre-report death or argv refusal leaves no record there; launchdRunsBacklogItems folds launchd spawn samples and can flag the label on exit-code churn, but nothing folded this journal\'s stderr signatures. `phm fleet self-tick --last` and `--status` read queue/self-tick-last.json and the live status, never this log.';

const NO_CHANGE = 'If the retained tail has rolled past the signatures — the cap keeps only ~512 KiB — the schedule was retuned or uninstalled, the host was legitimately off or the bad deploy fixed and the window moved on, or the cause is owner-side or pinned ops machinery — report no-change and name the evidence.';

function spanText(ev: SelfTickLogEvidence): string {
  if (ev.firstReportMs === null || ev.lastReportMs === null) {
    return 'no completed run report appears in the retained tail';
  }
  const first = new Date(ev.firstReportMs).toISOString();
  const last = new Date(ev.lastReportMs).toISOString();
  return `the retained tail holds ${ev.runDocs} run report(s) spanning ${first} to ${last}`;
}

function fatalPrompt(ev: SelfTickLogEvidence, coverage: SelfTickLogCoverage, skewed: number): string {
  const refused = ev.tailRefusedEvents > 0 ? ` The active tail also recorded ${ev.tailRefusedEvents} argument refusal(s).` : '';
  const prior = ev.fatalEvents > ev.tailFatalEvents ? ` ${ev.fatalEvents - ev.tailFatalEvents} older fatal signature(s) sit before a later completed report and count as recovered context, not active evidence.` : '';
  return [
    `Phantom's scheduled self-tick keeps dying before its run report — ${ev.tailFatalEvents} fatal process signature(s) since the newest completed run report in the retained log tail, the self-improvement work this backlog exists for.`,
    '',
    `Each signature is one line of node's own death output — an uncaught-exception \`Node.js v…\` footer, a \`FATAL ERROR:\` native-abort header or the heap-OOM text — recorded in the shared stdout/stderr sink between run reports. A signature means an invocation died mid-run — an uncaught throw or failed import (a bad deploy breaking a module the CLI loads eagerly), a native abort or heap exhaustion — or a child the pass spawned crashed into the inherited sink; either way the run printed no report and appendSelfTickLine never ran, so queue/self-tick.jsonl shows nothing and selfTickBacklogItems sees a clean cadence. ${spanText(ev)}.${prior}${refused}${coverageNote(coverage, skewed)}`,
    '',
    EVIDENCE,
    '',
    `Find why the scheduled runs keep dying: read the stderr above each \`Node.js v…\` footer in ~/.ashlr/logs/self-tick.jsonl — the stack names the module that threw — and check whether a recent upgrade broke an import the tick loads eagerly (cmdFleetSelfTick in src/cli/fleet-self-tick.ts and the core modules its steps bind), whether the unit's environment or working directory differs from an interactive \`phm fleet self-tick --json\` (reproduce it once, dry-run by default), whether memory pressure on the host is aborting node, and whether the fatal lines cluster on one step's spawned child rather than the tick process itself. Check launchdRunsBacklogItems' launchd-runs evidence for the same label's exit-code churn. If the signatures belong to a bounded burst the later reports recovered from, the schedule was retuned or removed, or the cause is owner-side or pinned ops machinery — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function refusedPrompt(ev: SelfTickLogEvidence, coverage: SelfTickLogCoverage, skewed: number): string {
  const fatal = ev.tailFatalEvents > 0 ? ` The active tail also recorded ${ev.tailFatalEvents} fatal process signature(s).` : '';
  const prior = ev.refusedEvents > ev.tailRefusedEvents ? ` ${ev.refusedEvents - ev.tailRefusedEvents} older refusal line(s) sit before a later completed report and count as recovered context, not active evidence.` : '';
  return [
    `Phantom's scheduled self-tick invocations keep being refused before they run — ${ev.tailRefusedEvents} \`Invalid arguments.\` exit-2 lines since the newest completed run report in the retained log tail, the self-improvement work this backlog exists for.`,
    '',
    `Each line is cmdFleetSelfTick's own refusal (src/cli/fleet-self-tick.ts): the argv failed validation — an unknown or duplicated flag, a non-absolute --runs-dir, --apply beside --last/--status, or --last beside --status — so the invocation exited 2 before runSelfTick, printed no report and left no queue/self-tick.jsonl record. The scheduled unit's argv is fixed at install time by selfTickSchedule (src/core/fleet/self-tick-schedule.ts — node <ashlrPath> fleet self-tick --json [--apply] [--runs-dir <dir>]), so a refusal on the schedule's cadence means the installed arguments drifted from the parser — an upgrade renamed or removed a flag the plist or unit file still passes — while sporadic refusals are more likely manual fat-fingered invocations sharing the sink. ${spanText(ev)}.${prior}${fatal}${coverageNote(coverage, skewed)}`,
    '',
    EVIDENCE,
    '',
    `Find why the invocations are refused: compare the installed unit's arguments — the launchd plist's ProgramArguments or the systemd unit's ExecStart under the user's home — against cmdFleetSelfTick's parser in src/cli/fleet-self-tick.ts, and check whether a recent CLI change dropped, renamed or re-scoped a flag the schedule still passes (git log on src/cli/fleet-self-tick.ts and src/core/fleet/self-tick-schedule.ts). If the refusals cluster on the ~15-minute cadence the installed unit itself is broken and every tick is being refused; if they are sporadic they are manual invocations and likely not worth machinery work. Reproduce with \`phm fleet self-tick --json\` on the host — a clean parse proves the drift is in the installed argv, not the parser. If the schedule was intentionally retuned or removed, or the cause is owner-side — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function selfTickLogItem(id: string, title: string, prompt: string, repo: string): CloudBacklogItem {
  return {
    id,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt,
    area: 'fleet-self-tick',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the scheduled self-tick's own stdout/stderr journal:
 * fatal process signatures (pre-report deaths the run-record journal
 * cannot see) and argument refusals (argv drift or fat-fingered manual
 * invocations), each read off the bounded tail. Total: any read or fold
 * failure yields no items rather than throwing into discovery.
 */
export async function selfTickLogBacklogItems(opts: SelfTickLogItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    const journalPath = opts.journalPath ?? join(home, '.ashlr', 'logs', 'self-tick.jsonl');
    const read = await readLedgerTail(journalPath, SELF_TICK_LOG_TAIL_BYTES);
    // A missing, non-file or unreadable journal is the writer's normal
    // state — the schedule is opt-in --install — and contributes nothing.
    if (read.state !== 'read') return [];
    const parsed = parseSelfTickLogJournal(read.text);
    // A journal with no runs and no classified signatures is pure
    // noise — nothing to fold.
    if (parsed.runs.length === 0 && parsed.fatalEvents === 0 && parsed.refusedEvents === 0) return [];
    const nowMs = (opts.now ?? new Date()).getTime();
    const evidence = foldSelfTickLogEvidence(parsed, { nowMs });
    const coverage: SelfTickLogCoverage = {
      invalidDocs: parsed.invalidDocs,
      strayLines: parsed.strayLines,
      truncated: read.truncated,
      sourceState: read.state,
    };
    const items: CloudBacklogItem[] = [];
    if (evidence.tailFatalEvents >= SELF_TICK_LOG_MIN_FATAL) {
      items.push(selfTickLogItem(
        'self-tick-log-fatal',
        'Scheduled self-tick keeps dying before its run report',
        fatalPrompt(evidence, coverage, evidence.skewedDocs),
        repo,
      ));
    }
    if (evidence.tailRefusedEvents >= SELF_TICK_LOG_MIN_REFUSED) {
      items.push(selfTickLogItem(
        'self-tick-log-refused',
        'Scheduled self-tick invocations keep being refused before they run',
        refusedPrompt(evidence, coverage, evidence.skewedDocs),
        repo,
      ));
    }
    const limit = Math.max(1, Math.min(opts.limit ?? SELF_TICK_LOG_MAX_ITEMS, SELF_TICK_LOG_ITEM_HARD_MAX));
    return items.slice(0, limit);
  } catch {
    return [];
  }
}
