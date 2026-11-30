/**
 * Arm-gate sweep journal recurring adverse verdicts and crashed sweeps →
 * self-improvement backlog items.
 *
 * `arm_gate.py` (RQ-ARM-CI-GATE-1, contrib/mac/arm_gate.py, fleet manifest
 * class managed) is the auto-merge arm gate for published bridge PRs:
 * publish.sh arms `gh pr merge --auto` only when `arm_gate.py check`
 * reports SAFE for the PR's actual head — the six Merge Gate
 * hard-required checks green and nothing relevant red or running.
 * PENDING or UNKNOWN waits up to ARM_GATE_WAIT seconds, then publish.sh
 * writes a deferred record into ~/.ashlr-runs/arm-deferred/<job>.json
 * ({repo, pr, sha, job, deadline}) instead of arming on a guess.
 *
 * Deferred records need a consumer: `arm_gate.py sweep --dir
 * ~/.ashlr-runs/arm-deferred --apply` re-checks each record once per
 * pass — gh pr view for liveness, evaluate()→classify() over the
 * head's check-runs — and prints exactly one untimestamped verdict
 * line per record to stdout, which the com.ashlr.arm-gate-sweep
 * LaunchAgent (contrib/mac/com.ashlr.arm-gate-sweep.plist.in,
 * StartInterval __INTERVAL__, README example 300s) appends through
 * StandardOutPath to <runs>/logs/arm-gate-sweep.out.log; stderr goes
 * to the sibling arm-gate-sweep.err.log. The verdict vocabulary is
 * closed:
 *
 *  - `ARMED <job>.json` — SAFE and `gh pr merge --auto
 *    --match-head-commit <sha>` succeeded; the record is consumed;
 *  - `WOULD_ARM <job>.json` — SAFE under a sweep WITHOUT --apply
 *    (the installed unit always passes --apply, so these lines are
 *    manual dry-runs or unit argv drift);
 *  - `KEEP <job>.json unreadable` — `gh pr view --json
 *    state,headRefOid,autoMergeRequest` output failed json.loads;
 *  - `KEEP <job>.json PENDING` / `KEEP <job>.json UNKNOWN` —
 *    evaluate() still waiting on checks / the check-runs read itself
 *    failed; the record stays until its deadline;
 *  - `KEEP <job>.json capped` — the pass already armed
 *    --max-arms (default 3) records; this one waits for the next;
 *  - `KEEP <job>.json arm-failed` — SAFE but `gh pr merge --auto`
 *    returned nonzero; the record stays and retries;
 *  - `DROP <job>.json malformed` — the record file failed json.loads
 *    or missed repo/pr/sha/deadline (defer writes atomically, so a
 *    malformed record is a foreign or corrupt write);
 *  - `DROP <job>.json expired (leader review)` — the record's
 *    deadline passed unresolved;
 *  - `DROP <job>.json state/head changed or already armed` — the PR
 *    closed, merged, moved head or was armed by another path; the
 *    record is consumed, designed lifecycle;
 *  - `DROP <job>.json red: <check names> (leader review)` — a
 *    relevant check completed failure/timed_out/cancelled/
 *    action_required/stale; the record is consumed for leader review.
 *
 * Until now neither file had a reader anywhere in src/: the only
 * consumer of arm-gate-sweep.out.log was launchd's own log file, the
 * deferred records' fates were visible only inside the journal
 * nobody tailed, and a sweep that kept crashing left stack-shaped
 * stderr nobody counted — while publish.sh's NOTE AUTO_MERGE lines
 * aged out of their per-job logs. Published PRs bouncing red at the
 * arm gate, deferrals expiring unresolved, gh reads or merge calls
 * failing sweep after sweep, and a dead sweep that stops emitting
 * verdicts entirely were all invisible to the improvement backlog.
 * armGateBacklogItems carries both journals into discoverBacklog like
 * the sibling ops-side feeds.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. Both logs are read once each through readLedgerTail's
 *    bounded no-follow tail; nothing is written and no process, gh
 *    call or network is touched. A missing, non-file or unreadable
 *    log is the writer's normal state — the launchd unit is an
 *    install sketch, and a quiet out.log with an empty arm-deferred
 *    dir is the designed idle — and yields no items rather than an
 *    error; a truncated tail folds the retained rows flagged as a
 *    lower bound.
 *  - Lines count only under the writer's contract: the closed
 *    verdict grammar above, one line per deferred record per pass.
 *    Telemetry (ARMED, WOULD_ARM, KEEP pending/capped, DROP moved)
 *    is the designed-healthy or lifecycle surface and never becomes
 *    evidence on its own; malformed lines, off-contract verdicts
 *    and unstamped stderr noise are counted as coverage, never
 *    guessed.
 *  - The journal carries NO timestamps — arm_gate.py prints bare
 *    verdicts — so the fold is anchored on record order, never
 *    invented times (the catalog-refresh-run convention): recurrence
 *    is measured in recorded verdicts and DISTINCT deferred records
 *    (the <job>.json subject) over the retained tail. One record's
 *    KEEP line repeats every pass while it waits, so line counts
 *    alone would count one stuck PR as many failures — cells key on
 *    distinct subjects, and keep-state cells key on each subject's
 *    NEWEST recorded verdict plus its per-kind verdict tally.
 *  - Adverse means recorded recurrence: drop cells emit at
 *    ARM_GATE_MIN_SUBJECTS distinct records carrying the verdict;
 *    keep-failure cells (arm-failed, unreadable, UNKNOWN — the
 *    gh-facing calls) emit when ARM_GATE_STUCK_SUBJECTS distinct
 *    records currently sit on that verdict as their newest, or one
 *    record has recorded ARM_GATE_PERSIST_VERDICTS verdicts of that
 *    kind; crashed sweeps emit at ARM_GATE_CRASH_MIN traceback
 *    blocks. PENDING/capped keeps and moved drops are context the
 *    prompts quote, never items.
 *  - Fleet machinery only: the journals describe this install's arm
 *    gate and carry no repository column, so items emit only when
 *    the backlog target's repository name is 'phantom', the same
 *    last-segment rule the sibling fleet-evidence sources apply.
 *  - Dedup is downstream. The item id hashes the cell key only, so a
 *    refresh re-derives the same id while the condition persists —
 *    the stored prompt re-asserts with the current counts — and a
 *    quiet tail simply stops re-adding.
 *  - Every emitted prompt keeps the evidence framing: counts are
 *    quoted only as recorded, coverage notes state truncation and
 *    off-contract lines, healthy-context verdicts are quoted beside
 *    the adverse ones, and the no-change escape names transient gh
 *    incidents, recovered bursts, deliberate config, owner-side
 *    causes and pinned ops machinery.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; the cell set is small and bounded. */
export const ARM_GATE_MAX_ITEMS = 7;
const ARM_GATE_ITEM_HARD_MAX = 25;
/**
 * Bounded tail of arm-gate-sweep.out.log. Verdict lines run ~60-140
 * bytes and a pass emits one per deferred record — the directory is
 * normally near-empty, so even 1 MiB covers months of sweeps at the
 * install-sketch interval; prompts still state any truncation as a
 * lower bound.
 */
export const ARM_GATE_TAIL_BYTES = 1024 * 1024;
/** Bounded tail of arm-gate-sweep.err.log — tracebacks only arrive on crashes, so this is generous. */
export const ARM_GATE_ERR_TAIL_BYTES = 512 * 1024;
/** Distinct deferred records one drop cell needs before the verdict counts as recurring. */
export const ARM_GATE_MIN_SUBJECTS = 3;
/** Distinct records currently sitting on one keep-failure verdict before it counts as systemic. */
export const ARM_GATE_STUCK_SUBJECTS = 2;
/** Verdicts of one keep-failure kind a single record must record before persistence counts even alone. */
export const ARM_GATE_PERSIST_VERDICTS = 8;
/** Traceback blocks the err tail needs before crashed sweeps count as recurring. */
export const ARM_GATE_CRASH_MIN = 3;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Journal-recorded text is unbounded; flatten, scrub and cap before use. */
const FIELD_MAX = 160;
/** Distinct recorded detail strings quoted inside one prompt before the remainder is summarized. */
const PROMPT_DETAILS_MAX = 4;
/** Distinct subjects quoted inside one prompt before the remainder is summarized. */
const PROMPT_SUBJECTS_MAX = 4;
/** The journals' paths inside the fleet runs dir (the plist's __RUNS__/logs). */
const ARM_GATE_LOG_RELATIVE = join('logs', 'arm-gate-sweep.out.log');
const ARM_GATE_ERR_RELATIVE = join('logs', 'arm-gate-sweep.err.log');
/** The repository name the machinery serves; the gate matches on it. */
const FLEET_REPO_NAME = 'phantom';
/** The repository name the gate matches: the last path segment, lowercased. */
const fleetRepoName = (repo: string): string =>
  (repo.split('/').pop() ?? repo).trim().toLowerCase();
const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

// ---------------------------------------------------------------------------
// Parse — the writer's closed verdict grammar, one line per record per pass
// ---------------------------------------------------------------------------

/**
 * The verdict kinds the sweep can record. drop-* and armed/would-arm are
 * terminal or dry-run verdicts (the record is consumed or was never
 * armed); keep-* are waiting verdicts (the record survives to the next
 * pass); 'moved' drops are designed lifecycle, never adverse.
 */
export type ArmGateVerdictKind =
  | 'drop-red' | 'drop-expired' | 'drop-malformed' | 'drop-moved'
  | 'keep-unreadable' | 'keep-pending' | 'keep-unknown' | 'keep-capped' | 'keep-arm-failed'
  | 'would-arm' | 'armed';

/** Kinds that can become backlog cells, in emission order. */
export const ARM_GATE_ITEM_KINDS = [
  'sweep-crash', 'drop-red', 'drop-expired', 'keep-arm-failed', 'keep-unreadable', 'keep-unknown', 'drop-malformed',
] as const;
export type ArmGateItemKind = (typeof ARM_GATE_ITEM_KINDS)[number];

/** One validated verdict line: its kind, the deferred record it judged, and recorded detail. */
export interface ArmGateRecord {
  kind: ArmGateVerdictKind;
  /** The <job>.json record name — one deferred publish per subject. */
  subject: string;
  /** Recorded detail (the red check-name list on drop-red); null otherwise. */
  detail: string | null;
  /** Line index in the retained tail — the order anchor, never a timestamp. */
  seq: number;
}

export interface ArmGateLogParse {
  records: ArmGateRecord[];
  /** Lines that opened like a verdict but failed the closed grammar. */
  invalidRows: number;
  /** Non-empty lines outside the verdict grammar — stderr noise, counted never quoted. */
  strayLines: number;
}

const VERDICT_RE = /^(DROP|KEEP|WOULD_ARM|ARMED) (\S+?)(?: (.*))?$/;
const RED_RE = /^red: (.*) \(leader review\)$/;

/** Journal-recorded text is unbounded; flatten, scrub and cap before use. */
function fieldText(value: string, max = FIELD_MAX): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

/**
 * Pure: classify one verdict line's action+rest into the writer's closed
 * kind vocabulary, or null when off-contract. The rest strings are the
 * exact literals cmd_sweep prints; KEEP's trailing word is evaluate()'s
 * verdict (PENDING|UNKNOWN only — SAFE arms, RED drops) or the fixed
 * unreadable/capped/arm-failed literals.
 */
function classifyVerdict(action: string, rest: string | undefined): { kind: ArmGateVerdictKind; detail: string | null } | null {
  if (action === 'ARMED' || action === 'WOULD_ARM') {
    // Both print `<VERB> <name>` with nothing after the subject.
    if (rest !== undefined) return null;
    return { kind: action === 'ARMED' ? 'armed' : 'would-arm', detail: null };
  }
  if (rest === undefined) return null;
  if (action === 'DROP') {
    if (rest === 'malformed') return { kind: 'drop-malformed', detail: null };
    if (rest === 'expired (leader review)') return { kind: 'drop-expired', detail: null };
    if (rest === 'state/head changed or already armed') return { kind: 'drop-moved', detail: null };
    const red = RED_RE.exec(rest);
    if (red !== null) return { kind: 'drop-red', detail: red[1]! };
    return null;
  }
  // action === 'KEEP'
  switch (rest) {
    case 'unreadable': return { kind: 'keep-unreadable', detail: null };
    case 'PENDING': return { kind: 'keep-pending', detail: null };
    case 'UNKNOWN': return { kind: 'keep-unknown', detail: null };
    case 'capped': return { kind: 'keep-capped', detail: null };
    case 'arm-failed': return { kind: 'keep-arm-failed', detail: null };
    default: return null;
  }
}

const VERDICT_WORD = /^(?:DROP|KEEP|WOULD_ARM|ARMED) /;

/**
 * Pure: parse arm-gate-sweep.out.log text into validated verdict records
 * plus coverage counts. Only lines inside the writer's closed grammar
 * survive; everything else is stray noise counted for the prompts.
 */
export function parseArmGateLog(text: string): ArmGateLogParse {
  const records: ArmGateRecord[] = [];
  let invalidRows = 0;
  let strayLines = 0;
  let seq = 0;
  for (const raw of text.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line.trim() === '') continue;
    seq += 1;
    const m = VERDICT_RE.exec(line);
    if (m === null) {
      if (VERDICT_WORD.test(line)) invalidRows += 1;
      else strayLines += 1;
      continue;
    }
    const verdict = classifyVerdict(m[1]!, m[3]);
    if (verdict === null) {
      invalidRows += 1;
      continue;
    }
    const subject = fieldText(m[2]!);
    if (subject === '') { invalidRows += 1; continue; }
    records.push({
      kind: verdict.kind,
      subject,
      detail: verdict.detail !== null ? fieldText(verdict.detail) : null,
      seq,
    });
  }
  return { records, invalidRows, strayLines };
}

// ---------------------------------------------------------------------------
// err.log — crashed sweeps are the only place a dead sweep is visible
// ---------------------------------------------------------------------------

export interface ArmGateErrParse {
  /** `Traceback (most recent call last):` blocks — one per crashed sweep invocation. */
  tracebacks: number;
  /** Non-empty lines outside traceback blocks — gh/python warnings, counted never quoted. */
  strayLines: number;
}

const TRACEBACK_RE = /^Traceback \(most recent call last\):/;

/**
 * Pure: count crashed sweeps in arm-gate-sweep.err.log. An unhandled
 * Python exception prints one `Traceback (most recent call last):`
 * block — the marker line plus its `File "…", line N` frames and the
 * final exception line; the block runs to the next blank line or
 * marker, and each marker counts once. Everything outside blocks is
 * stray coverage.
 */
export function parseArmGateErr(text: string): ArmGateErrParse {
  let tracebacks = 0;
  let strayLines = 0;
  let inBlock = false;
  for (const raw of text.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line.trim() === '') {
      inBlock = false;
      continue;
    }
    if (TRACEBACK_RE.test(line)) {
      tracebacks += 1;
      inBlock = true;
      continue;
    }
    if (inBlock) continue;
    strayLines += 1;
  }
  return { tracebacks, strayLines };
}

// ---------------------------------------------------------------------------
// Fold — record order is the only anchor; counts are over the retained tail
// ---------------------------------------------------------------------------

/** Per-kind cell aggregates over the retained out.log tail. */
export interface ArmGateCell {
  kind: ArmGateVerdictKind;
  /** Verdict lines recorded for the kind. */
  verdicts: number;
  /** Distinct deferred records the kind judged. */
  subjects: Set<string>;
  /** Deduped bounded detail strings (the drop-red check lists), capped. */
  details: string[];
  /** True when more distinct details existed than were kept. */
  detailOverflow: boolean;
  firstSeq: number;
  lastSeq: number;
}

/** One deferred record's verdict history inside the retained tail. */
export interface ArmGateSubject {
  subject: string;
  /** Verdict count per kind this record carried. */
  counts: Map<ArmGateVerdictKind, number>;
  /** The record's newest recorded verdict kind — its current state. */
  lastKind: ArmGateVerdictKind;
  lastSeq: number;
}

/** Healthy/lifecycle context the prompts quote beside the adverse cells. */
export interface ArmGateContext {
  armed: number;
  wouldArm: number;
  moved: number;
  keepPending: number;
  keepCapped: number;
  /** Distinct records seen anywhere in the tail. */
  subjects: number;
}

export interface ArmGateFold {
  cells: Map<ArmGateVerdictKind, ArmGateCell>;
  subjects: Map<string, ArmGateSubject>;
  context: ArmGateContext;
  records: number;
}

const newCell = (kind: ArmGateVerdictKind): ArmGateCell => ({
  kind, verdicts: 0, subjects: new Set(), details: [], detailOverflow: false,
  firstSeq: Number.POSITIVE_INFINITY, lastSeq: Number.NEGATIVE_INFINITY,
});

/**
 * Pure: fold validated verdict records into per-kind cells plus
 * per-record histories. Order is the retained tail's line order — the
 * only honest anchor the untimestamped journal offers.
 */
export function foldArmGateRecords(records: readonly ArmGateRecord[]): ArmGateFold {
  const cells = new Map<ArmGateVerdictKind, ArmGateCell>();
  const subjects = new Map<string, ArmGateSubject>();
  const context: ArmGateContext = { armed: 0, wouldArm: 0, moved: 0, keepPending: 0, keepCapped: 0, subjects: 0 };
  for (const record of records) {
    let cell = cells.get(record.kind);
    if (cell === undefined) {
      cell = newCell(record.kind);
      cells.set(record.kind, cell);
    }
    cell.verdicts += 1;
    cell.subjects.add(record.subject);
    cell.firstSeq = Math.min(cell.firstSeq, record.seq);
    cell.lastSeq = Math.max(cell.lastSeq, record.seq);
    if (record.detail !== null && record.detail !== '') {
      if (cell.details.length < PROMPT_DETAILS_MAX) {
        if (!cell.details.includes(record.detail)) cell.details.push(record.detail);
      } else if (!cell.details.includes(record.detail)) {
        cell.detailOverflow = true;
      }
    }
    let subject = subjects.get(record.subject);
    if (subject === undefined) {
      subject = { subject: record.subject, counts: new Map(), lastKind: record.kind, lastSeq: record.seq };
      subjects.set(record.subject, subject);
    }
    subject.counts.set(record.kind, (subject.counts.get(record.kind) ?? 0) + 1);
    if (record.seq >= subject.lastSeq) {
      subject.lastKind = record.kind;
      subject.lastSeq = record.seq;
    }
    switch (record.kind) {
      case 'armed': context.armed += 1; break;
      case 'would-arm': context.wouldArm += 1; break;
      case 'drop-moved': context.moved += 1; break;
      case 'keep-pending': context.keepPending += 1; break;
      case 'keep-capped': context.keepCapped += 1; break;
      default: break;
    }
  }
  context.subjects = subjects.size;
  return { cells, subjects, context, records: records.length };
}

/** One emitted cell's measured evidence, ready for its prompt. */
export interface ArmGateEmission {
  kind: ArmGateItemKind;
  /** The out.log cell, when the emission is verdict-driven (null for sweep-crash). */
  cell: ArmGateCell | null;
  /** Distinct records currently sitting on this keep verdict (keep cells only). */
  stuckSubjects: readonly string[];
  /** The largest per-record tally of this kind (keep cells only). */
  persistMax: number;
  /** Traceback blocks recorded in the err tail (sweep-crash only). */
  crashes: number;
  errStray: number;
}

/**
 * Pure: the emissions the fold's bars produce, in ARM_GATE_ITEM_KINDS
 * order — the deterministic order items are built in. 'sweep-crash' is
 * err.log evidence, not a verdict cell; the keep-failure kinds emit on
 * stuck-subject or persistence bars; the drop kinds on distinct-record
 * bars.
 */
export function armGateEmissions(fold: ArmGateFold, crashes: number, errStray: number): ArmGateEmission[] {
  const emissions: ArmGateEmission[] = [];
  for (const kind of ARM_GATE_ITEM_KINDS) {
    if (kind === 'sweep-crash') {
      if (crashes >= ARM_GATE_CRASH_MIN) {
        emissions.push({ kind, cell: null, stuckSubjects: [], persistMax: 0, crashes, errStray });
      }
      continue;
    }
    const cell = fold.cells.get(kind);
    if (cell === undefined) continue;
    if (kind === 'drop-red' || kind === 'drop-expired' || kind === 'drop-malformed') {
      if (cell.subjects.size >= ARM_GATE_MIN_SUBJECTS) {
        emissions.push({ kind, cell, stuckSubjects: [], persistMax: 0, crashes: 0, errStray: 0 });
      }
      continue;
    }
    // keep failure kinds: records whose NEWEST verdict is this kind are
    // currently stuck on it; per-record tallies expose persistence.
    const stuck = [...fold.subjects.values()]
      .filter((s) => s.lastKind === kind)
      .sort((a, b) => (b.counts.get(kind) ?? 0) - (a.counts.get(kind) ?? 0) || a.subject.localeCompare(b.subject));
    const persistMax = stuck.reduce((max, s) => Math.max(max, s.counts.get(kind) ?? 0), 0);
    if (stuck.length >= ARM_GATE_STUCK_SUBJECTS || persistMax >= ARM_GATE_PERSIST_VERDICTS) {
      emissions.push({
        kind, cell,
        stuckSubjects: stuck.slice(0, PROMPT_SUBJECTS_MAX).map((s) => s.subject),
        persistMax,
        crashes: 0,
        errStray: 0,
      });
    }
  }
  return emissions;
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is logs/arm-gate-sweep.out.log and logs/arm-gate-sweep.err.log under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR) — the launchd StandardOutPath/StandardErrorPath of com.ashlr.arm-gate-sweep (contrib/mac/com.ashlr.arm-gate-sweep.plist.in), which runs `arm_gate.py sweep --dir <runs>/arm-deferred --apply` on its install-time interval. publish.sh defers a published PR\'s auto-merge arm into ~/.ashlr-runs/arm-deferred/<job>.json when `arm_gate.py check` returns PENDING or UNKNOWN; each sweep re-checks every record once and prints exactly one untimestamped verdict line per record — ARMED, WOULD_ARM (a non-apply sweep), KEEP <record> <state> while it waits, or DROP <record> <reason> when the record is consumed. The journals carry no timestamps: recurrence is counted in recorded verdicts and distinct deferred records over the retained tail, never in days.';

const NO_CHANGE = 'If the retained tail has rolled forward, the adverse verdicts were a bounded burst the later sweeps recovered from (records armed, expired records were stale heads since merged or closed), the red checks were a since-fixed CI incident, gh auth or the API outage has recovered, the sweep unit was intentionally retuned or uninstalled, the deferred records belonged to work that landed by another path, or the cause is owner-side or pinned ops machinery (the arm_gate.py/publish.sh copies under ~/.ashlr-runs/bin, host gh auth, the arm-deferred dir itself) — report no-change and name the evidence.';

/** The healthy/lifecycle verdicts quoted beside every adverse cell — context, never evidence. */
function contextText(fold: ArmGateFold): string {
  const c = fold.context;
  const parts = [
    `${c.armed} ARMED verdict(s)`,
    `${c.wouldArm} WOULD_ARM verdict(s)`,
    `${c.moved} DROP state/head-changed verdicts`,
    `${c.keepPending} KEEP PENDING verdict(s)`,
    `${c.keepCapped} KEEP capped verdict(s)`,
  ];
  return ` The same tail recorded ${parts.join(', ')} across ${c.subjects} distinct deferred record(s) — ${fold.records} verdict line(s) total.`;
}

function coverageNote(truncated: boolean, invalidRows: number, strayLines: number, errStray: number): string {
  const notes: string[] = [];
  if (truncated) notes.push('the bounded out.log tail dropped older verdicts, so every count is a lower bound');
  if (invalidRows > 0) notes.push(`${invalidRows} off-contract verdict line(s) dropped`);
  if (strayLines > 0) notes.push(`${strayLines} non-verdict out.log line(s) ignored`);
  if (errStray > 0) notes.push(`${errStray} non-traceback err.log line(s) ignored`);
  return notes.length === 0 ? '' : ` Coverage: ${notes.join('; ')}.`;
}

function cellCounts(cell: ArmGateCell): string {
  return `${cell.verdicts} recorded verdict(s) across ${cell.subjects.size} distinct deferred record(s)`;
}

function detailsText(cell: ArmGateCell): string {
  if (cell.details.length === 0) return '';
  const joined = cell.details.map((d) => `'${d}'`).join(', ');
  return ` Recorded detail(s): ${joined}${cell.detailOverflow ? ', and more' : ''}.`;
}

function subjectsText(subjects: readonly string[]): string {
  if (subjects.length === 0) return '';
  return ` Newest-verdict record(s): ${subjects.map((s) => `'${s}'`).join(', ')}.`;
}

interface KindSpec {
  title: string;
  lead: string;
  investigate: string;
}

const KINDS: Record<ArmGateItemKind, KindSpec> = {
  'sweep-crash': {
    title: 'arm-gate sweep keeps crashing before it can judge records',
    lead: 'the arm-gate sweep keeps dying on unhandled exceptions',
    investigate: 'Each traceback block in arm-gate-sweep.err.log is one sweep invocation that died on an unhandled Python exception — nonzero exit, no verdict lines for that pass, and the out.log goes quiet on the same clock while deferred records sit untouched. The out.log verdicts themselves age out silently: records then pass their deadlines with no DROP lines at all, so this err.log is the only place the death is visible. Start from the newest traceback\'s final exception line and frame: arm_gate.py or its stdlib imports breaking under the installed __PYTHON3__, a gh/python environment drift on the host, an unreadable arm-deferred dir mid-sweep, or launchd spawning with a different environment than the README\'s install sketch assumes. Reproduce with `python3 -I -B contrib/mac/arm_gate.py sweep --dir <scratch>/arm-deferred` (no --apply) against a scratch dir; the live arm_gate.py under ~/.ashlr-runs/bin is pinned ops machinery — name drift, do not edit it.',
  },
  'drop-red': {
    title: 'Published PRs keep going red before they can arm',
    lead: 'published bridge PRs keep being dropped red at the arm gate',
    investigate: 'Each DROP red record is one published bridge PR whose check-runs went red — a relevant check completed failure, timed_out, cancelled, action_required or stale — while its auto-merge arm sat deferred; arm_gate.py drops it for leader review rather than arm a red head, and the recorded detail names the red checks. Recurrence across distinct records means published work keeps reaching the arm gate with failing checks. The record subject is the deferred <job>.json name — the job id maps back to the publish run and its PR. Check whether the named checks are the same ones flaking (a robustness fix belongs in the test or workflow), genuine regressions the publish path let through, or a Merge Gate/Fast gate incident; the verdicts and gh reads are pinned host machinery, the repo-side question is which check keeps failing and why.',
  },
  'drop-expired': {
    title: 'Deferred auto-merge arms keep expiring unresolved',
    lead: 'deferred auto-merge records keep hitting their deadline unresolved',
    investigate: 'Each DROP expired record is one deferred arm that sat past its ARM_GATE_DEFER_S deadline (default 3600s) without ever reaching SAFE or RED — the check-runs never completed green or red inside the window, or every sweep\'s gh read failed for the whole deadline. Recurrence means the arm gate systematically cannot confirm a green head: checks that hang queued forever or get cancelled and never rerun, gh auth/API outages out lasting the deadline, a sweep interval so slow the deadline lapses between passes, or a sweep that was dead (see the sweep-crash cell) while records aged out. Check the deferred records\' deadlines against the plist interval, recent check-run completion times on published PR heads, and host gh auth — pinned/host causes are named, not edited.',
  },
  'keep-arm-failed': {
    title: 'arm_gate sweep keeps failing gh pr merge --auto',
    lead: 'deferred records keep evaluating SAFE but failing to arm',
    investigate: 'Each record counted here is a deferred arm whose NEWEST recorded sweep verdict is KEEP arm-failed — arm_gate.py evaluated SAFE but `gh pr merge --auto --match-head-commit <sha>` returned nonzero, so the record stays and retries next pass. Distinct records stuck together point at the merge call itself: gh auth scope for the fleet account, repo auto-merge settings, branch protection the token cannot satisfy, or API rate limiting — all host-side. A single record persisting across many recorded verdicts means one PR\'s merge keeps erroring (gh\'s stderr is captured by the sweep, not journaled — reproduce the call on the host to see it). The fix is ops-side; the repo-side question is only whether the PRs being armed are well-formed.',
  },
  'keep-unreadable': {
    title: 'arm_gate sweep keeps failing gh pr view reads',
    lead: 'deferred records keep failing the sweep\'s PR liveness read',
    investigate: 'KEEP unreadable is the sweep\'s `gh pr view --repo <repo> --json state,headRefOid,autoMergeRequest` output failing json.loads — gh errored (auth, network, API) or returned non-JSON, so the record never reaches the check-runs evaluation at all. Records whose newest verdict is this are stuck before every other gate. Recurrence across records means gh reads are systematically failing on the host — an expired or revoked token, gh version drift, or an API outage — while the arm gate quietly stalls every deferred PR; the records eventually DROP expired, so the expired cell catches the aftermath while this one names the live cause.',
  },
  'keep-unknown': {
    title: 'arm_gate sweep keeps unable to read check-runs',
    lead: 'deferred records keep hitting UNKNOWN check-runs reads',
    investigate: 'KEEP UNKNOWN is evaluate()→classify() returning UNKNOWN — the `gh api repos/<repo>/commits/<sha>/check-runs` read returned nonzero, so the gate cannot see the PR\'s checks and correctly refuses to arm on a guess. Same host-side causes as the unreadable cell (gh auth, API, network) at a different call. Records stuck here never arm and eventually DROP expired — the expired cell catches the aftermath; this cell names the live cause while it persists. Distinguish from keep-pending, which is checks genuinely still running — UNKNOWN is the read itself failing.',
  },
  'drop-malformed': {
    title: 'arm-deferred records keep failing to parse',
    lead: 'the arm-deferred directory keeps holding unparseable records',
    investigate: 'Each DROP malformed record is one ~/.ashlr-runs/arm-deferred/<job>.json file that failed json.loads or missed repo/pr/sha/deadline — arm_gate.py\'s own defer writes atomically via os.replace, so a malformed record means a foreign writer dropped a file into the directory, a partial write escaped the rename, or disk-level corruption. Recurrence means something else is writing into arm-deferred — find the writer before trusting any record there; the sweep correctly refuses to act on what it cannot parse, and every malformed drop is a published PR whose arm silently never happens.',
  },
};

function cellPrompt(emission: ArmGateEmission, fold: ArmGateFold, truncated: boolean, invalidRows: number, strayLines: number, errStray: number): string {
  const spec = KINDS[emission.kind];
  if (emission.cell === null) {
    return [
      `${spec.lead}.`,
      '',
      `The retained arm-gate-sweep.err.log tail recorded ${emission.crashes} traceback block(s) — one per crashed sweep invocation.${errStray > 0 ? ` ${errStray} non-traceback err line(s) were ignored.` : ''} The out.log's newest verdicts and the deferred records' current state are the context: ${contextText(fold)}${coverageNote(truncated, invalidRows, strayLines, errStray)}`,
      '',
      EVIDENCE,
      '',
      spec.investigate,
      '',
      `If the crashes were a bounded incident the later sweeps recovered from, the unit was intentionally retuned or uninstalled, or the cause is owner-side or pinned ops machinery — report no-change and name the evidence. ${NO_CHANGE}`,
    ].join('\n');
  }
  const cell = emission.cell;
  const stuck = emission.stuckSubjects.length > 0
    ? ` Records whose newest verdict is '${cell.kind}': ${emission.stuckSubjects.length}${emission.persistMax > 0 ? ` (deepest tally ${emission.persistMax} recorded verdict(s) on one record)` : ''} — ${subjectsText(emission.stuckSubjects)}`
    : '';
  return [
    `${spec.lead}.`,
    '',
    `In the retained arm-gate-sweep.out.log tail the ledger recorded ${cellCounts(cell)}.${stuck}${detailsText(cell)}${contextText(fold)}${coverageNote(truncated, invalidRows, strayLines, errStray)}`,
    '',
    EVIDENCE,
    '',
    spec.investigate,
    '',
    `If the retained tail has rolled forward, the verdicts were a bounded burst the later sweeps recovered from, the cause is pinned/host-side machinery an agent cannot change, or the evidence does not reproduce — report no-change and name it. ${NO_CHANGE}`,
  ].join('\n');
}

function cellItem(emission: ArmGateEmission, fold: ArmGateFold, repo: string, truncated: boolean, invalidRows: number, strayLines: number, errStray: number): CloudBacklogItem {
  const spec = KINDS[emission.kind];
  const hash = sha(`arm-gate:${emission.kind}:${repo.trim().toLowerCase()}`);
  return {
    id: `arm-gate-${emission.kind}-${hash}`,
    title: spec.title.slice(0, MAX_TITLE_CHARS),
    prompt: cellPrompt(emission, fold, truncated, invalidRows, strayLines, errStray),
    area: 'arm-gate',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

export interface ArmGateItemsOptions {
  /** Backlog target in owner/name form; the journals describe the fleet repo only. */
  repo: string;
  /** Out-log override (default: <runsDir>/logs/arm-gate-sweep.out.log). */
  logPath?: string;
  /** Err-log override (default: <runsDir>/logs/arm-gate-sweep.err.log). */
  errPath?: string;
  /** Runs dir for the log defaults; $ASHLR_RUNS_DIR wins when set. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Most items one call emits (default ARM_GATE_MAX_ITEMS, hard-capped). */
  limit?: number;
}

/**
 * Backlog items for the arm-gate sweep journals' recurring adverse
 * evidence — verdict cells off out.log plus crashed sweeps off
 * err.log. Total: any read or fold failure yields no items rather
 * than throwing into discovery.
 */
export async function armGateBacklogItems(opts: ArmGateItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    const runsDir = opts.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(home, '.ashlr-runs');
    const logPath = opts.logPath ?? join(runsDir, ARM_GATE_LOG_RELATIVE);
    const errPath = opts.errPath ?? join(runsDir, ARM_GATE_ERR_RELATIVE);
    const [outTail, errTail] = await Promise.all([
      readLedgerTail(logPath, ARM_GATE_TAIL_BYTES),
      readLedgerTail(errPath, ARM_GATE_ERR_TAIL_BYTES),
    ]);
    // A missing, non-file or unreadable journal is the writer's normal
    // state — the launchd unit is an install sketch — and contributes
    // nothing. An out.log that reads but holds no verdicts still lets
    // the err.log's crashed sweeps emit: a dead sweep leaves exactly
    // that shape.
    if (outTail.state !== 'read' && errTail.state !== 'read') return [];
    const outParsed = outTail.state === 'read' ? parseArmGateLog(outTail.text) : { records: [], invalidRows: 0, strayLines: 0 };
    const errParsed = errTail.state === 'read' ? parseArmGateErr(errTail.text) : { tracebacks: 0, strayLines: 0 };
    const fold = foldArmGateRecords(outParsed.records);
    const emissions = armGateEmissions(fold, errParsed.tracebacks, errParsed.strayLines);
    if (emissions.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? ARM_GATE_MAX_ITEMS, ARM_GATE_ITEM_HARD_MAX));
    return emissions.slice(0, limit).map((emission) =>
      cellItem(emission, fold, repo, outTail.state === 'read' ? outTail.truncated : false, outParsed.invalidRows, outParsed.strayLines, errParsed.strayLines));
  } catch {
    return [];
  }
}
