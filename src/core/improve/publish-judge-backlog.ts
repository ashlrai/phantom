/**
 * publish-judge-backlog.ts — the fresh-context publish judge's verdicts
 * become improvement-backlog items.
 *
 * Evidence (under the runs dir — $ASHLR_RUNS_DIR when absolute, else
 * ~/.ashlr-runs, the same resolution publish-drip-backlog applies):
 *
 *  - <job>.publish receipts. contrib/mac/publish.sh redirects its whole
 *    run into ~/.ashlr-runs/<job>.publish (`exec >"$OUT" 2>&1`), so the
 *    file is the publish attempt's own journal. When the host sets
 *    PUBLISH_JUDGE_CMD and the diff touches no sensitive or G1-pinned
 *    path, publish.sh runs contrib/mac/judge_gate.py — a fresh-context
 *    judge that sees ONLY the diff (200 KB cap), the job's done-contract
 *    and a tail of captured test evidence, never the producer's notes —
 *    and appends its verdict before the arm section:
 *
 *      JUDGE <pass|fail|leader-review> conf=<0..1> <reasons>
 *
 *    judge_gate.py exits 0 only for 'pass'; every other outcome exits 1,
 *    which flips publish.sh's JUDGE_OK and prints
 *    `NOTE AUTO_MERGE skipped judge (leader review)` — the PR stays
 *    unarmed and waits on a human leader review. The same NOTE prints
 *    when judge_gate.py itself dies before printing a verdict (python
 *    missing, unreadable packet file, argparse failure): that is the
 *    crash signature — NOTE present, no parseable JUDGE line.
 *
 *    dispatchd archives a kept worktree's earlier receipt as
 *    <job>.publish.prev-<epoch> before relaunch (os.replace keeps the
 *    original mtime — the earlier attempt's own verdict time), so both
 *    shapes fold; the job id strips the .prev suffix and the jobs set
 *    dedupes naturally.
 *
 *  - Until now the verdict line had no reader at all: job-state.ts and
 *    publish-drip-backlog.ts parse only the last RESULT line,
 *    devin/land.ts's parsePublishResult/autoMergeDecision read RESULT
 *    and NOTE AUTO_MERGE lines, and the arm-gate feed owns the
 *    arm-deferred/sweep journals — the judge's pass/fail/leader-review
 *    outcome itself reached nothing. A gate whose whole purpose is
 *    deciding what may auto-merge was invisible to the loop that should
 *    notice when it keeps rejecting work or keeps breaking.
 *
 * Verdict classes (per repo × kind cell):
 *
 *  - 'infra': a non-pass verdict whose confidence is 0 and whose reasons
 *    match judge_gate.py's own failure vocabulary — 'judge unavailable:',
 *    'judge exit <n>', 'unparseable judge output', 'invalid judge
 *    verdict', 'no PUBLISH_JUDGE_CMD', 'no done-contract available'.
 *    These are the gate's fail-closed infra paths, never the judge
 *    model's substantive reasons; every one withholds auto-merge and
 *    routes the PR to human review, so recurrence is a broken gate
 *    bottlenecking the fleet on people.
 *  - 'crash': the skipped-judge NOTE with no parseable JUDGE line —
 *    judge_gate.py exited nonzero before printing (interpreter, packet
 *    file or argument failure). Same human-review consequence, one
 *    layer lower.
 *  - 'rejected': JUDGE fail — under the default 0.8 threshold a 'fail'
 *    outcome requires the judge's own confident rejection, so these are
 *    substantive verdicts on produced diffs.
 *  - 'borderline': JUDGE leader-review that is not infra — the judge
 *    ran and stayed under threshold (or the done-contract was missing
 *    is infra, covered above). Every one waits on human review: the
 *    human-gate friction the open-fleet ARC wants surfaced.
 *
 *  'pass' verdicts are healthy context — counted in coverage, never
 *  cells. Files with no judge evidence at all (gate disabled, aborts
 *  before PR creation, sensitive/G1 paths where the gate is skipped by
 *  design) are not records.
 *
 * Honesty rules (the sibling feeds' own):
 *  - Read-only and bounded. readdir plus per-file lstat capped at
 *    PUBLISH_JUDGE_MAX_FILES, tail reads capped at
 *    PUBLISH_JUDGE_DETAIL_MAX newest in-window files at 64 KiB each —
 *    the same bound publish-drip-backlog applies to the same receipts.
 *    The verdict block sits at the file's tail (JUDGE precedes only the
 *    arm-section echoes and the last RESULT line), so the tail window
 *    covers it; nothing is written and no network is touched.
 *  - Unknown stays unknown: an unreadable runs dir or receipt degrades
 *    that slice — it never counts as a verdict and never becomes an
 *    item on its own. A file whose RESULT PR line cannot be parsed
 *    folds under the 'unknown' repo bucket, still counted.
 *  - Windowed on file mtime — publish.sh's last write (the scrub trap's
 *    rename) is the verdict's own completion stamp; rows outside the
 *    window or past the future-skew ceiling cannot prove they are
 *    inside it and are skipped.
 *  - Recurrence bars match the sibling fleet-evidence feeds: a cell
 *    emits only at PUBLISH_JUDGE_MIN_ROWS adverse records across
 *    PUBLISH_JUDGE_MIN_DAYS distinct UTC days inside the window, so a
 *    single bad night never becomes work.
 *  - Recorded reason text is scrubbed, flattened and capped before it
 *    reaches a prompt; job ids are validated against the fleet id shape.
 *  - Only the fleet's own repository inherits items — the receipts
 *    describe this install's publish machinery; per-repo cells still
 *    name which upstream repo's publishes keep failing.
 */

import { createHash } from 'node:crypto';
import { lstat, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readSource } from '../fleet/runs-parked-queue.js';
import { scrubSecrets } from '../util/scrub.js';

/** Most items one discovery pass emits from this feed (hard cap below). */
export const PUBLISH_JUDGE_BACKLOG_MAX_ITEMS = 6;
export const PUBLISH_JUDGE_ITEM_HARD_MAX = 25;
/** Evidence window — the sibling fleet-evidence convention. */
export const PUBLISH_JUDGE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** .publish lstats one pass performs; beyond it the scan is a stated lower bound. */
export const PUBLISH_JUDGE_MAX_FILES = 2048;
/** Per-file tail reads per pass, newest in-window first. */
export const PUBLISH_JUDGE_DETAIL_MAX = 256;
/** Per-file byte bound — the publish-receipt tail publish-drip-backlog applies. */
export const PUBLISH_JUDGE_FILE_BYTES = 64 * 1024;
/** Recurring bars: adverse records and distinct UTC days inside the window. */
export const PUBLISH_JUDGE_MIN_ROWS = 3;
export const PUBLISH_JUDGE_MIN_DAYS = 2;
/** The fleet's own repository label: receipts are this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Fleet job-id shape for prompt quoting — the same bound publish-drip-backlog applies. */
const SAFE_JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Ledger-recorded text is unbounded; flatten, scrub and cap before use. */
const FIELD_MAX = 160;
/** Job ids quoted inside one prompt; the count stays exact. */
const SAMPLE_JOBS = 8;
/** Distinct UTC days quoted inside one prompt before the rest is summarized. */
const MAX_PROMPT_DAYS = 4;

const FUTURE_SKEW_MS = 60_000;

/**
 * The writer's receipt names: <job>.publish, plus the dispatcher's
 * relaunch archive <job>.publish.prev-<epoch>. Anything else in the runs
 * root (.publish.s scrub temps, .publish-lock dirs, foreign files) is
 * not a receipt.
 */
const RECEIPT_FILE = /^([A-Za-z0-9][A-Za-z0-9._-]*)\.publish(?:\.prev-[0-9]+)?$/;
/** `JUDGE <verdict> conf=<n> <reasons>` — judge_gate.py's one output line. */
const JUDGE_LINE = /^JUDGE (pass|fail|leader-review) conf=([0-9]+(?:\.[0-9]+)?)\s*(.*)$/;
/** The last RESULT PR line's github.com/<owner>/<repo>/pull/<n> url — the receipt's repo evidence. */
const RESULT_PR = /^RESULT PR \S*github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/[0-9]+/;
/** publish.sh's fail-closed echo for every non-pass judge outcome AND a judge_gate crash. */
const JUDGE_SKIPPED_NOTE = /^NOTE AUTO_MERGE skipped judge \(leader review\)/;
/**
 * judge_gate.py's own failure-reason vocabulary — fixed strings its
 * run_judge/parse_verdict/main paths emit with confidence exactly 0.
 * A substantive judge reason is free text and never matches; the conf=0
 * guard keeps a judge model's own "fail, 0.00" verdict out of this class.
 */
const JUDGE_INFRA_REASON = /^(?:judge unavailable:|judge exit [0-9]+|unparseable judge output|invalid judge verdict|no PUBLISH_JUDGE_CMD|no done-contract available)(?:\s|$)/;

export type PublishJudgeVerdict = 'pass' | 'fail' | 'leader-review';
export type PublishJudgeKind = 'infra' | 'crash' | 'rejected' | 'borderline';

/** One publish receipt's folded judge evidence. */
export interface PublishJudgeRecord {
  /** Job id with any .prev-<epoch> archive suffix stripped. */
  job: string;
  /** Receipt mtime in ms — publish.sh's last write, the verdict's completion stamp. */
  atMs: number;
  /** 'owner/repo' lowercased from the last RESULT PR url; null when no PR line parsed. */
  repo: string | null;
  /** The last JUDGE line's verdict; null when the file carries none. */
  verdict: PublishJudgeVerdict | null;
  /** The verdict's recorded confidence; null without a verdict. */
  conf: number | null;
  /** The verdict line's reason text, raw — scrubbed/capped only at prompt time. */
  reasons: string;
  /** publish.sh printed the skipped-judge NOTE (non-pass outcome or judge_gate crash). */
  judgeSkipped: boolean;
}

/** One (repo, kind) cell's recurrence fold. */
export interface PublishJudgeCell {
  /** 'owner/repo' lowercase, or 'unknown' when no receipt named a PR. */
  repo: string;
  kind: PublishJudgeKind;
  rows: number;
  jobs: Set<string>;
  days: Set<string>;
  firstMs: number;
  lastMs: number;
}

/** What one discovery pass scanned — coverage quoted inside prompts. */
export interface PublishJudgeCoverage {
  /** Receipts folded into the pass (post detail-cap). */
  files: number;
  /** Receipts inside the window that were tail-read. */
  read: number;
  /** Receipts carrying a parseable JUDGE line. */
  judged: number;
  /** Raw verdict tallies — pass/fail/leader-review as judge_gate.py printed them. */
  pass: number;
  fail: number;
  leaderReview: number;
  /** Adverse-kind tallies — subsets of the raw verdicts plus pre-verdict crashes. */
  rejected: number;
  borderline: number;
  infra: number;
  crash: number;
  /** In-window receipts with no judge evidence — gate off, pre-PR aborts, sensitive/G1 skips. */
  noJudge: number;
  /** Receipts whose RESULT PR line named no parseable github PR — folded under 'unknown'. */
  repoUnknown: number;
  /** Receipts the detail cap or a failed read kept out — counts are lower bounds. */
  unread: number;
  /** True when the file scan or detail pass hit its cap. */
  lowerBound: boolean;
}

export interface PublishJudgeItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding <job>.publish receipts; absolute $ASHLR_RUNS_DIR wins, else ~/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Evidence window in ms (default PUBLISH_JUDGE_WINDOW_MS). */
  windowMs?: number;
  /** Most items one call emits (default PUBLISH_JUDGE_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window and day buckets (default: now). */
  now?: Date;
}

const utcDayOf = (atMs: number): string => new Date(atMs).toISOString().slice(0, 10);

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

/**
 * Pure: classify one receipt's judge evidence. Infra wins over the
 * verdict label — judge_gate.py's failure paths print 'fail' or
 * 'leader-review' with confidence exactly 0 and its own fixed reason
 * strings, so the conf=0-plus-vocabulary check catches them under
 * either label (a host may set PUBLISH_JUDGE_THRESHOLD=0 and turn an
 * infra 'fail' into a recorded 'fail' verdict). 'pass' is healthy
 * context; a skipped-judge NOTE with no verdict line is the crash
 * signature.
 */
export function publishJudgeKindOf(record: Pick<PublishJudgeRecord, 'verdict' | 'conf' | 'reasons' | 'judgeSkipped'>): PublishJudgeKind | null {
  if (record.verdict === 'pass') return null;
  if (record.verdict !== null) {
    const infra = record.conf !== null && record.conf <= 0
      && record.reasons.split(';').some((reason) => JUDGE_INFRA_REASON.test(reason.trim()));
    if (infra) return 'infra';
    return record.verdict === 'fail' ? 'rejected' : 'borderline';
  }
  return record.judgeSkipped ? 'crash' : null;
}

/**
 * Pure: parse one receipt's tail text into its judge record fields.
 * The LAST JUDGE line and the LAST RESULT PR line decide — a receipt
 * holds at most one judge invocation, and RESULT is publish.sh's
 * terminal line. Lines are matched whole-shape only; anything else is
 * ignored rather than guessed at.
 */
export function parsePublishJudgeReceipt(text: string): { verdict: PublishJudgeVerdict | null; conf: number | null; reasons: string; repo: string | null; judgeSkipped: boolean } {
  let verdict: PublishJudgeVerdict | null = null;
  let conf: number | null = null;
  let reasons = '';
  let repo: string | null = null;
  let judgeSkipped = false;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    const judge = JUDGE_LINE.exec(line);
    if (judge !== null) {
      verdict = judge[1] as PublishJudgeVerdict;
      conf = Number(judge[2]);
      reasons = judge[3] ?? '';
      continue;
    }
    const result = RESULT_PR.exec(line);
    if (result !== null) repo = `${result[1]}/${result[2]}`.toLowerCase();
    if (JUDGE_SKIPPED_NOTE.test(line)) judgeSkipped = true;
  }
  return { verdict, conf, reasons, repo, judgeSkipped };
}

/**
 * Pure: fold records into per-(repo, kind) cells. Only adverse kinds
 * cell — pass verdicts and judge-less receipts are coverage, never
 * recurrence evidence.
 */
export function foldPublishJudgeCells(records: readonly PublishJudgeRecord[], nowMs: number, windowMs: number): { cells: PublishJudgeCell[]; coverage: PublishJudgeCoverage } {
  const windowStart = nowMs - windowMs;
  const skew = FUTURE_SKEW_MS;
  const coverage: PublishJudgeCoverage = {
    files: records.length, read: 0, judged: 0, pass: 0, fail: 0, leaderReview: 0,
    rejected: 0, borderline: 0, infra: 0, crash: 0, noJudge: 0, repoUnknown: 0, unread: 0, lowerBound: false,
  };
  const grouped = new Map<string, PublishJudgeCell>();
  for (const record of records) {
    if (!Number.isFinite(record.atMs) || record.atMs < windowStart || record.atMs > nowMs + skew) continue;
    coverage.read += 1;
    if (record.verdict === 'pass') { coverage.judged += 1; coverage.pass += 1; }
    else if (record.verdict === 'fail') { coverage.judged += 1; coverage.fail += 1; }
    else if (record.verdict === 'leader-review') { coverage.judged += 1; coverage.leaderReview += 1; }
    const kind = publishJudgeKindOf(record);
    if (kind === null) {
      if (record.verdict === null) coverage.noJudge += 1;
      continue;
    }
    if (record.repo === null) coverage.repoUnknown += 1;
    const repo = record.repo ?? 'unknown';
    const key = `${repo}${kind}`;
    let cell = grouped.get(key);
    if (cell === undefined) {
      cell = { repo, kind, rows: 0, jobs: new Set(), days: new Set(), firstMs: record.atMs, lastMs: record.atMs };
      grouped.set(key, cell);
    }
    cell.rows += 1;
    cell.jobs.add(record.job);
    cell.days.add(utcDayOf(record.atMs));
    cell.firstMs = Math.min(cell.firstMs, record.atMs);
    cell.lastMs = Math.max(cell.lastMs, record.atMs);
    if (kind === 'infra') coverage.infra += 1;
    else if (kind === 'crash') coverage.crash += 1;
    else if (kind === 'rejected') coverage.rejected += 1;
    else coverage.borderline += 1;
  }
  const cells = [...grouped.values()]
    .filter((cell) => cell.rows >= PUBLISH_JUDGE_MIN_ROWS && cell.days.size >= PUBLISH_JUDGE_MIN_DAYS)
    .sort((a, b) => a.repo.localeCompare(b.repo) || a.kind.localeCompare(b.kind));
  return { cells, coverage };
}

/** Ledger-recorded text is unbounded; scrub secrets, flatten to one line and cap. */
function fieldText(value: string, max = FIELD_MAX): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

function sampleJobs(jobs: ReadonlySet<string>): string {
  const safe = [...jobs].filter((job) => SAFE_JOB_ID.test(job)).sort().slice(0, SAMPLE_JOBS);
  return safe.join(', ');
}

/** A receipt's repo label is URL-derived text; flatten, scrub and cap before it reaches a prompt. */
function repoText(repo: string): string {
  return fieldText(repo, 80) || 'unknown';
}

function daysText(days: ReadonlySet<string>): string {
  const sorted = [...days].sort();
  const shown = sorted.slice(0, MAX_PROMPT_DAYS).join(', ');
  return sorted.length > MAX_PROMPT_DAYS ? `${shown}, and ${sorted.length - MAX_PROMPT_DAYS} more` : shown;
}

function spanText(cell: PublishJudgeCell): string {
  const first = new Date(cell.firstMs).toISOString();
  const last = new Date(cell.lastMs).toISOString();
  return `first ${first}, last ${last}`;
}

/** The shared context line every prompt carries: what the pass scanned and how the verdicts split. */
function censusText(coverage: PublishJudgeCoverage, lowerBound: boolean): string {
  const parts = [
    `${coverage.read} in-window receipt(s) tail-read: ${coverage.judged} carried a JUDGE verdict — ${coverage.pass} pass, ${coverage.fail} fail, ${coverage.leaderReview} leader-review. Adverse kinds: ${coverage.rejected} confident rejections, ${coverage.borderline} borderline leader-reviews, ${coverage.infra} infra failures, ${coverage.crash} pre-verdict crashes; ${coverage.noJudge} receipt(s) carried no judge evidence (gate unset, pre-PR abort or a designed sensitive/G1 skip).`,
  ];
  if (coverage.repoUnknown > 0) parts.push(`${coverage.repoUnknown} adverse record(s) named no parseable RESULT PR repo and folded under 'unknown'.`);
  if (coverage.unread > 0 || lowerBound) parts.push('Receipt coverage is a lower bound: the scan or detail pass hit its cap.');
  return parts.join(' ');
}

const EVIDENCE = 'The evidence is the fleet runs directory (~/.ashlr-runs or absolute $ASHLR_RUNS_DIR): each <job>.publish receipt is publish.sh\'s own run journal (`exec >"$OUT" 2>&1`), and dispatchd archives a kept worktree\'s earlier attempt as <job>.publish.prev-<epoch> before relaunch. With PUBLISH_JUDGE_CMD set and no sensitive or G1-pinned path, publish.sh runs contrib/mac/judge_gate.py — a fresh-context judge shown ONLY the diff (200 KB cap), the job\'s done-contract and a tail of captured test evidence — which prints `JUDGE <pass|fail|leader-review> conf=<c> <reasons>` and exits 0 only for pass; every other outcome flips JUDGE_OK and prints `NOTE AUTO_MERGE skipped judge (leader review)`, leaving the PR unarmed for human review. judge_gate.py\'s fail-closed paths (judge unavailable, nonzero judge exit, unparseable or invalid judge output, missing done-contract) record confidence exactly 0 with fixed reason strings — the infra class here. Sibling readers own the rest of the receipt: job-state.ts and publish-drip-backlog.ts parse the last RESULT line, devin/land.ts reads RESULT and AUTO_MERGE notes, and arm-gate-backlog owns the deferred-arm journals — until now the verdict line itself reached nothing.';

const NO_CHANGE = 'If the window has rolled forward, the adverse verdicts were a bounded burst the later publishes recovered from (judge answers improved, the command was fixed or the threshold retuned), the failing records belonged to work that landed or was superseded through another path, PUBLISH_JUDGE_CMD was intentionally unset or retargeted, the cause is pinned ops machinery or owner-side state this repo does not own (the pinned judge_gate.py/publish.sh copies under ~/.ashlr-runs/bin, the judge command\'s endpoint and credentials, host python/env), or the cause is owner-only — report no-change and name the evidence.';

function infraPrompt(cell: PublishJudgeCell, coverage: PublishJudgeCoverage, lowerBound: boolean): string {
  const sample = sampleJobs(cell.jobs);
  return [
    `The fresh-context publish judge keeps failing on infrastructure before it can verdict ${repoText(cell.repo)} publishes — ${cell.rows} infra-failure record(s) across ${cell.days.size} UTC day(s) inside the window, the self-improvement work this backlog exists for.`,
    '',
    `Each counted receipt's last JUDGE line is a non-pass verdict at confidence 0 whose reasons match judge_gate.py's own failure vocabulary (judge unavailable, nonzero judge exit, unparseable or invalid judge output, missing done-contract) — the gate's fail-closed paths, never the judge model's substantive reasons. ${cell.jobs.size} distinct job(s) appear${sample !== '' ? ` (sample: ${sample})` : ''}, on UTC days ${daysText(cell.days)}. ${spanText(cell)}.${lowerBound ? ' Receipt coverage is a lower bound: the scan or detail pass hit its cap.' : ''}`,
    '',
    censusText(coverage, lowerBound),
    '',
    EVIDENCE,
    '',
    `Find why the publish judge keeps failing before verdict: the PUBLISH_JUDGE_CMD the host exports (endpoint, model, credentials custody), PUBLISH_JUDGE_TIMEOUT against the judge's real latency, the python interpreter and packet files publish.sh hands judge_gate.py, and whether done-contract capture (.prompt files) is itself failing upstream. Every infra failure prints the skipped-judge NOTE and leaves auto-merge unarmed — the fleet's publishes are silently routing to human leader review, the human gate the open-fleet direction wants removed. The judge command, pinned scripts and host env are ops-side — name the drift, do not edit it; the repo-side question is whether anything here (done-contract writers, evidence capture, docs) starves or breaks the judge's inputs. Fix what lives here; if the cause is ops-pinned machinery, host state or owner-only — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function crashPrompt(cell: PublishJudgeCell, coverage: PublishJudgeCoverage, lowerBound: boolean): string {
  const sample = sampleJobs(cell.jobs);
  return [
    `The publish judge gate keeps dying before it can print a verdict on ${repoText(cell.repo)} publishes — ${cell.rows} crash record(s) across ${cell.days.size} UTC day(s) inside the window, the self-improvement work this backlog exists for.`,
    '',
    `Each counted receipt carries publish.sh's \`NOTE AUTO_MERGE skipped judge (leader review)\` with no parseable JUDGE line — judge_gate.py exited nonzero before printing, so the interpreter, an unreadable packet file (--diff/--contract/--evidence) or argument handling failed. ${cell.jobs.size} distinct job(s) appear${sample !== '' ? ` (sample: ${sample})` : ''}, on UTC days ${daysText(cell.days)}. ${spanText(cell)}.${lowerBound ? ' Receipt coverage is a lower bound: the scan or detail pass hit its cap.' : ''}`,
    '',
    censusText(coverage, lowerBound),
    '',
    EVIDENCE,
    '',
    `Find why judge_gate.py keeps dying before its verdict line: the installed python3 under the publish environment, the packet files publish.sh writes ($J.judge.diff, $J.prompt as --contract, $J.judge.evidence), disk space and file permissions in the runs dir at publish time, and whether a judge_gate.py/publish.sh version drift broke the invocation contract. Each crash still prints the skipped-judge NOTE — auto-merge stays unarmed and the PR waits on human review. The scripts and host env are pinned ops machinery — name the drift, do not edit it; the repo-side question is only whether anything here changed the inputs (prompt/done-contract writers, evidence capture). Fix what lives here; if the cause is ops-pinned machinery, host state or owner-only — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function rejectedPrompt(cell: PublishJudgeCell, coverage: PublishJudgeCoverage, lowerBound: boolean): string {
  const sample = sampleJobs(cell.jobs);
  return [
    `Published ${repoText(cell.repo)} work keeps failing the fresh-context judge — ${cell.rows} confident rejection(s) across ${cell.days.size} UTC day(s) inside the window, the self-improvement work this backlog exists for.`,
    '',
    `Each counted receipt's last JUDGE line is 'fail' — under the default 0.8 threshold that is the judge's own confident rejection of the diff against its done-contract and captured test evidence, never an infra fallback. ${cell.jobs.size} distinct job(s) appear${sample !== '' ? ` (sample: ${sample})` : ''}, on UTC days ${daysText(cell.days)}. ${spanText(cell)}.${lowerBound ? ' Receipt coverage is a lower bound: the scan or detail pass hit its cap.' : ''}`,
    '',
    censusText(coverage, lowerBound),
    '',
    EVIDENCE,
    '',
    `Find why produced ${repoText(cell.repo)} diffs keep failing the fresh-context judge: read the recorded JUDGE reasons on the named receipts (<job>.publish), and check the inputs the judge actually sees — the done-contract ($J.prompt) producers are handed, whether diffs exceed the 200 KB judge cap so evidence truncates, whether captured test evidence ($J.test.log tail) is missing or stale, and whether the rejection pattern points at one producer lane, tier or work class. The judge itself is pinned host machinery; the contract writers, evidence capture and this improvement loop are this repo's. Fix what lives here; if the cause is ops-pinned machinery, host state or owner-only — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function borderlinePrompt(cell: PublishJudgeCell, coverage: PublishJudgeCoverage, lowerBound: boolean): string {
  const sample = sampleJobs(cell.jobs);
  return [
    `Published ${repoText(cell.repo)} work keeps landing in judge leader-review — ${cell.rows} borderline verdict(s) across ${cell.days.size} UTC day(s) inside the window, the self-improvement work this backlog exists for.`,
    '',
    `Each counted receipt's last JUDGE line is 'leader-review' at a nonzero confidence — the judge ran and stayed under the pass threshold, so publish.sh withheld auto-merge and the PR waits on human leader review. ${cell.jobs.size} distinct job(s) appear${sample !== '' ? ` (sample: ${sample})` : ''}, on UTC days ${daysText(cell.days)}. ${spanText(cell)}.${lowerBound ? ' Receipt coverage is a lower bound: the scan or detail pass hit its cap.' : ''}`,
    '',
    censusText(coverage, lowerBound),
    '',
    EVIDENCE,
    '',
    `Find why ${repoText(cell.repo)} publishes keep landing in leader-review instead of arming: whether PUBLISH_JUDGE_THRESHOLD (default 0.8) is miscalibrated against the judge's real confidence distribution, whether borderline verdicts cluster on one work class or diff shape the contract underspecifies, or whether the done-contract/evidence the judge sees is too thin to reach confidence. Every leader-review is a human gate the open-fleet direction wants removed — the question is whether the fix is better contracts and evidence here, a threshold retune ops-side, or genuinely borderline work that should stay human-reviewed. Fix what lives here; if the cause is ops-pinned machinery, host state or owner-only — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

/** Gate-health kinds emit before work-quality kinds: a broken judge bottlenecks every repo's publishes. */
const KIND_RANK: Record<PublishJudgeKind, number> = { infra: 0, crash: 1, rejected: 2, borderline: 3 };

const KIND_TITLE: Record<PublishJudgeKind, (cell: PublishJudgeCell) => string> = {
  infra: (cell) => `Publish judge keeps failing before verdict on ${repoText(cell.repo)} PRs (${cell.rows} records)`,
  crash: (cell) => `Publish judge gate keeps dying before verdict on ${repoText(cell.repo)} PRs (${cell.rows} records)`,
  rejected: (cell) => `Published ${repoText(cell.repo)} work keeps failing the fresh-context judge (${cell.rows} rejections)`,
  borderline: (cell) => `Published ${repoText(cell.repo)} work keeps landing in judge leader-review (${cell.rows} verdicts)`,
};

const KIND_PROMPT: Record<PublishJudgeKind, (cell: PublishJudgeCell, coverage: PublishJudgeCoverage, lowerBound: boolean) => string> = {
  infra: infraPrompt,
  crash: crashPrompt,
  rejected: rejectedPrompt,
  borderline: borderlinePrompt,
};

function itemId(kind: string, repo: string): string {
  return `publish-judge-${sha(`publish-judge:${kind}:${repo}`)}`;
}

function item(kind: PublishJudgeKind, cell: PublishJudgeCell, coverage: PublishJudgeCoverage, lowerBound: boolean, repo: string): CloudBacklogItem {
  return {
    id: itemId(kind, cell.repo),
    title: KIND_TITLE[kind](cell).slice(0, MAX_TITLE_CHARS),
    prompt: KIND_PROMPT[kind](cell, coverage, lowerBound),
    area: 'publish-judge',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the publish judge's recurring adverse verdicts:
 * infra failures, pre-verdict crashes, confident rejections and
 * borderline leader-reviews, per recorded repo. Total: any read or fold
 * failure yields no items rather than throwing into discovery.
 */
export async function publishJudgeBacklogItems(opts: PublishJudgeItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    // Same precedence publish-drip-backlog applies to this runs root:
    // explicit dir, then an absolute ASHLR_RUNS_DIR, then ~/.ashlr-runs —
    // a relative or empty env value is never the process cwd.
    const envRuns = process.env['ASHLR_RUNS_DIR'];
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns.startsWith('/') ? envRuns : join(home, '.ashlr-runs'));
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowMs = opts.windowMs ?? PUBLISH_JUDGE_WINDOW_MS;
    const windowStart = nowMs - windowMs;

    let names: string[];
    try {
      names = await readdir(runsDir);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      // A missing runs dir is a clean empty receipt set; any other read
      // failure means the verdict census cannot be counted, so the feed
      // stays silent rather than guessing.
      if (code === 'ENOENT' || code === 'ENOTDIR') return [];
      return [];
    }

    const candidates = names
      .map((name) => ({ name, match: RECEIPT_FILE.exec(name) }))
      .filter((entry): entry is { name: string; match: RegExpExecArray } => entry.match !== null)
      .map((entry) => ({ job: entry.match[1]!, name: entry.name }));
    const scanned = candidates.slice(0, PUBLISH_JUDGE_MAX_FILES);
    let lowerBound = candidates.length > scanned.length;

    // lstat every scanned candidate; the mtime is the verdict's own
    // completion stamp, so a receipt last written before the window
    // cannot hold an in-window verdict and is skipped without a read.
    const inWindow: { job: string; name: string; atMs: number }[] = [];
    let unreadable = 0;
    for (const { job, name } of scanned) {
      try {
        const info = await lstat(join(runsDir, name));
        if (!info.isFile()) continue;
        if (info.mtimeMs >= windowStart && info.mtimeMs <= nowMs + FUTURE_SKEW_MS) {
          inWindow.push({ job, name, atMs: info.mtimeMs });
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') unreadable += 1;
      }
    }
    inWindow.sort((a, b) => b.atMs - a.atMs || a.name.localeCompare(b.name));
    const detailed = inWindow.slice(0, PUBLISH_JUDGE_DETAIL_MAX);
    if (inWindow.length > detailed.length) lowerBound = true;

    const records: PublishJudgeRecord[] = [];
    let readFailures = 0;
    for (let i = 0; i < detailed.length; i += 16) {
      const chunk = detailed.slice(i, i + 16);
      const parsed = await Promise.all(chunk.map(async (entry): Promise<PublishJudgeRecord | null> => {
        const read = await readSource(join(runsDir, entry.name), PUBLISH_JUDGE_FILE_BYTES, true);
        if (read.state !== 'healthy') {
          if (read.state !== 'missing') readFailures += 1;
          return null;
        }
        const fields = parsePublishJudgeReceipt(read.text);
        return { job: entry.job, atMs: entry.atMs, ...fields };
      }));
      for (const record of parsed) if (record !== null) records.push(record);
    }

    const { cells, coverage } = foldPublishJudgeCells(records, nowMs, windowMs);
    coverage.unread = unreadable + readFailures + (inWindow.length - detailed.length);
    coverage.lowerBound = lowerBound;
    if (cells.length === 0) return [];

    cells.sort((a, b) => KIND_RANK[a.kind] - KIND_RANK[b.kind] || b.rows - a.rows || a.repo.localeCompare(b.repo));
    const limit = Math.max(1, Math.min(opts.limit ?? PUBLISH_JUDGE_BACKLOG_MAX_ITEMS, PUBLISH_JUDGE_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => item(cell.kind, cell, coverage, lowerBound, repo));
  } catch {
    return [];
  }
}
