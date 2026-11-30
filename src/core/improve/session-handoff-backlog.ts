/**
 * session-handoff checkpoint journals → self-improvement backlog items.
 *
 * `phm checkpoint handoff save` (checkpointSession in
 * src/core/agents/session-handoff.ts) atomically rewrites
 * <runs>/handoffs/<job>.jsonl — one session-handoff.v1 record per
 * revision — whenever an agent checkpoints progress, hits a provider
 * rate limit (HTTP 429), exhausts a quota window or crosses its budget
 * threshold, and again with a 'completed' signal once the plan finishes.
 * Every record carries the job's lane, model, minTier, repo, needs and
 * repoState head, and its signal says why the checkpoint was taken:
 * handoffPressure() calls rate-limit, quota-exhausted and
 * budget-at-or-under-threshold the failover requests.
 *
 * Until now the journals' only readers were point-in-time surfaces:
 * `phm checkpoint handoff list|show`, the fleet_session_handoffs MCP
 * tool, unified-inbox's handoff pane, bus-status's awaitingFailover
 * tally and bus-work-mine's resume candidates — each answering "what
 * does this job's checkpoint say NOW", never "what keeps happening".
 * A lane whose sessions kept forcing failovers — quota windows that
 * never recover, rate limits that recur every dispatch, budget
 * thresholds crossed run after run — and jobs whose latest checkpoint
 * aged past planSessionResume's 24-hour expiry (a checkpoint that can
 * never resume and still lists 'open' forever) produced evidence only
 * inside per-job files nobody folded. sessionHandoffBacklogItems
 * carries the recorded revisions into discoverBacklog like the sibling
 * backlog feeds.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The handoffs directory is resolved exactly like
 *    listSessionHandoffs — realpath the runs root, require the
 *    handoffs dir, pass assurePrivateStoragePath, scan the same
 *    handoff-id filenames newest-mtime-first capped at the reader's
 *    own 256-journal bound — and each journal is read once through
 *    readStableRegularFile under the writer's HANDOFF_LOG_BYTES cap.
 *    Nothing is written and no process or network is touched. A
 *    missing runs dir, missing handoffs dir, unsafe directory or
 *    unreadable store emits nothing; journals that fail the same
 *    validation `show` applies are counted, never guessed.
 *  - Rows count only under the writer's contract. A journal parses
 *    only when every line is a parseHandoff-valid record whose job
 *    matches the filename, whose revisions run 1..N with one attempt
 *    and one repo, and with nothing recorded after a 'completed'
 *    signal — journal()'s own rules, so one corrupt file lands in the
 *    unreadable count instead of poisoning the fold.
 *  - Adverse means recorded failover pressure or a stranded
 *    checkpoint, judged by the fleet's own rules: handoffPressure()
 *    for the pressure cells and planSessionResume's 24-hour expiry
 *    for the stranded cells — never a re-guess. Plain 'checkpoint'
 *    revisions, over-threshold budgets and 'completed' signals count
 *    as window context only.
 *  - Recurring means recorded across days. A (lane, signal) cell
 *    emits only at SESSION_HANDOFF_MIN_ROWS pressure revisions across
 *    SESSION_HANDOFF_MIN_DAYS distinct UTC days inside the 7-day
 *    window — the fleet's RECURRING_FAILURES convention the sibling
 *    feeds apply — so one bad afternoon never queues a session.
 *  - Stranded is a state fold, not a row count: a job whose LATEST
 *    revision is still open and older than the resume expiry can
 *    never resume; a lane emits when SESSION_HANDOFF_STRANDED_MIN_JOBS
 *    distinct jobs sit in that state. Corrupt journals emit one item
 *    at SESSION_HANDOFF_UNREADABLE_MIN files since checkpoint state
 *    being lost silently is itself machinery evidence.
 *  - The journals describe this install's session machinery: the
 *    pressure lands on the lane and its provider regardless of which
 *    repo the job targeted, so cells key on lane+signal with repo and
 *    model diversity quoted as context, and items emit only when the
 *    backlog target's repository name is 'phantom' — the same
 *    last-segment rule the sibling fleet-evidence sources apply.
 *  - Dedup is downstream. The item id hashes the cell key only —
 *    never the tallies or timestamps — so a refresh re-derives the
 *    same id and appendUserBacklogItems adds only what is new; a lane
 *    that recovers simply stops re-adding.
 *  - Every emitted prompt keeps the evidence framing: counts are
 *    quoted only as recorded, lane and job ids are scrubbed,
 *    flattened and capped before they are quoted, and the brief names
 *    the journals, the writer, the fold and the usual no-change escape
 *    naming the pinned/owner-side causes (provider quota and rate
 *    limits, lane capacity and the runs store itself are ops-side;
 *    this repo owns the checkpoint contract, the pressure verdict and
 *    the resume planner).
 */
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { handoffId, handoffPressure, parseHandoff, HANDOFF_LOG_BYTES } from '../agents/session-handoff-schema.js';
import type { SessionHandoff } from '../agents/session-handoff-schema.js';
import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readStableRegularFile } from '../util/stable-file-read.js';
import { assurePrivateStoragePath } from '../util/private-storage.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; cells are bounded by distinct lane+signal pairs and lanes. */
export const SESSION_HANDOFF_BACKLOG_MAX_ITEMS = 8;
const SESSION_HANDOFF_ITEM_HARD_MAX = 25;
/** Evidence window: seven days, the same convention the sibling feeds anchor on. */
export const SESSION_HANDOFF_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Future-skew allowance on record timestamps, same convention the sibling folds tolerate. */
const SESSION_HANDOFF_FUTURE_SKEW_MS = 60_000;
/** Adverse revisions a (lane, signal) cell needs inside the window before it counts as recurring. */
export const SESSION_HANDOFF_MIN_ROWS = 3;
/** Distinct UTC days those revisions must span — recurring means recorded across days. */
export const SESSION_HANDOFF_MIN_DAYS = 2;
/**
 * planSessionResume's expiry, inlined there as `24 * 60 * 60 * 1000`:
 * a latest revision older than this can never resume, so an open
 * checkpoint past it is stranded state, not pending work.
 */
export const SESSION_HANDOFF_RESUME_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** Distinct stranded jobs one lane needs before the state counts as recurring. */
export const SESSION_HANDOFF_STRANDED_MIN_JOBS = 2;
/** Corrupt journals needed before silent checkpoint loss counts as recurring machinery evidence. */
export const SESSION_HANDOFF_UNREADABLE_MIN = 2;
/** The reader's own scan bound: listSessionHandoffs' HANDOFF_LIST_MAX_JOURNALS. */
const SESSION_HANDOFF_MAX_JOURNALS = 256;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Ledger-recorded lane/job text is unbounded; flatten, scrub and cap before use. */
const FIELD_MAX = 160;
/** The fleet's own repository label: handoff evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Stranded job ids quoted per prompt; the count stays exact. */
const STRANDED_JOB_SAMPLE = 8;

export interface SessionHandoffItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding handoffs/<job>.jsonl; $ASHLR_RUNS_DIR wins when set. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Most items one call emits (default SESSION_HANDOFF_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Evidence window in ms (default SESSION_HANDOFF_WINDOW_MS). */
  windowMs?: number;
  /** Clock anchoring the window and the stranded age check (default: now). */
  now?: Date;
}

/** One journal-validated handoff journal: the filename-proven job and its ordered revisions. */
export interface SessionHandoffJournal {
  job: string;
  records: readonly SessionHandoff[];
}

/** One (lane, signal-kind) cell of in-window failover-pressure revisions. */
export interface SessionHandoffPressureCell {
  lane: string;
  /** The pressure signal kind — 'budget' cells are only the at-or-under-threshold revisions. */
  signal: 'rate-limit' | 'quota-exhausted' | 'budget';
  /** Valid in-window pressure revisions recorded for the cell. */
  rows: number;
  /** Distinct jobs the revisions belong to. */
  jobs: Set<string>;
  /** Distinct UTC days the revisions fall on. */
  days: Set<string>;
  /** Distinct recorded repos the pressured jobs targeted. */
  repos: Set<string>;
  /** Distinct recorded models the pressured revisions ran under. */
  models: Set<string>;
  /** ISO bounds of the cell's recorded revisions; null when none carried a usable timestamp. */
  firstSeen: string | null;
  lastSeen: string | null;
  /** True when the bounded journal scan cut older files: counts are a lower bound. */
  lowerBound: boolean;
}

/** One lane's currently-stranded open checkpoints: latest revisions past the resume expiry. */
export interface SessionHandoffStrandedCell {
  lane: string;
  /** Distinct jobs whose latest revision is open and older than the resume expiry. */
  jobs: number;
  /** Sorted stranded job ids, capped at STRANDED_JOB_SAMPLE for quoting. */
  jobIds: string[];
  /** ISO timestamp of the oldest stranded checkpoint; null when none parsed. */
  oldestAt: string | null;
  /** ISO timestamp of the newest stranded checkpoint. */
  newestAt: string | null;
}

const utcDayOf = (atMs: number): string => new Date(atMs).toISOString().slice(0, 10);

/**
 * Pure: validate one handoffs/<job>.jsonl file's text under journal()'s own
 * rules — every line a parseHandoff-valid record for this job, revisions
 * running 1..N on one attempt and one repo, a trailing newline, and nothing
 * recorded after a 'completed' signal. Anything else is not a readable
 * journal: null, never a partial fold.
 */
export function parseSessionHandoffJournal(text: string, job: string): SessionHandoff[] | null {
  if (!text.endsWith('\n')) return null;
  try {
    const records = text.slice(0, -1).split('\n').map(line => parseHandoff(JSON.parse(line)));
    if (records.length === 0) return null;
    if (records.some((record, i) => record.job !== job || record.revision !== i + 1 ||
      record.attempt !== records[0]!.attempt || record.repo !== records[0]!.repo ||
      (i > 0 && records[i - 1]!.signal.kind === 'completed'))) return null;
    return records;
  } catch {
    return null;
  }
}

/**
 * Pure: fold validated journals into pressure cells and stranded cells.
 * Pressure rows count only inside the window; stranded is a state fold —
 * every scanned job whose LATEST revision is still open and older than the
 * resume expiry counts, whenever it was checkpointed, because it can never
 * resume. Cells keep every lane — the items layer applies the recurring
 * bars. `inWindowRows` returns the total in-window revision count for
 * prompt context.
 */
export function foldSessionHandoffCells(
  journals: readonly SessionHandoffJournal[],
  opts: { nowMs: number; windowMs?: number },
  lowerBound = false,
): { pressure: SessionHandoffPressureCell[]; stranded: SessionHandoffStrandedCell[]; inWindowRows: number } {
  const windowMs = opts.windowMs ?? SESSION_HANDOFF_WINDOW_MS;
  const windowStart = opts.nowMs - windowMs;
  const strandedBefore = opts.nowMs - SESSION_HANDOFF_RESUME_MAX_AGE_MS;
  const byCell = new Map<string, SessionHandoffPressureCell>();
  const strandedByLane = new Map<string, { jobs: Set<string>; oldestMs: number; newestMs: number }>();
  let inWindowRows = 0;

  for (const journal of journals) {
    const latest = journal.records.at(-1);
    if (latest !== undefined && latest.signal.kind !== 'completed') {
      const atMs = Date.parse(latest.at);
      if (Number.isFinite(atMs) && atMs < strandedBefore) {
        const entry = strandedByLane.get(latest.lane) ?? { jobs: new Set<string>(), oldestMs: Infinity, newestMs: -Infinity };
        entry.jobs.add(journal.job);
        entry.oldestMs = Math.min(entry.oldestMs, atMs);
        entry.newestMs = Math.max(entry.newestMs, atMs);
        strandedByLane.set(latest.lane, entry);
      }
    }
    for (const record of journal.records) {
      const atMs = Date.parse(record.at);
      if (!Number.isFinite(atMs) || atMs < windowStart || atMs > opts.nowMs + SESSION_HANDOFF_FUTURE_SKEW_MS) continue;
      inWindowRows += 1;
      if (!handoffPressure(record.signal)) continue;
      const signal = record.signal.kind as SessionHandoffPressureCell['signal'];
      const key = `${record.lane} ${signal}`;
      const cell = byCell.get(key) ?? {
        lane: record.lane, signal, rows: 0, jobs: new Set<string>(), days: new Set<string>(),
        repos: new Set<string>(), models: new Set<string>(), firstSeen: null, lastSeen: null, lowerBound,
      };
      cell.rows += 1;
      cell.jobs.add(journal.job);
      cell.days.add(utcDayOf(atMs));
      cell.repos.add(record.repo);
      cell.models.add(record.model);
      const iso = new Date(atMs).toISOString();
      cell.firstSeen = cell.firstSeen === null ? iso : (iso < cell.firstSeen ? iso : cell.firstSeen);
      cell.lastSeen = cell.lastSeen === null ? iso : (iso > cell.lastSeen ? iso : cell.lastSeen);
      byCell.set(key, cell);
    }
  }

  const pressure = [...byCell.values()].sort((a, b) =>
    b.rows - a.rows || b.days.size - a.days.size || a.lane.localeCompare(b.lane) || a.signal.localeCompare(b.signal));
  const stranded = [...strandedByLane.entries()].map(([lane, entry]) => ({
    lane,
    jobs: entry.jobs.size,
    jobIds: [...entry.jobs].sort().slice(0, STRANDED_JOB_SAMPLE),
    oldestAt: entry.oldestMs === Infinity ? null : new Date(entry.oldestMs).toISOString(),
    newestAt: entry.newestMs === -Infinity ? null : new Date(entry.newestMs).toISOString(),
  })).sort((a, b) => b.jobs - a.jobs || a.lane.localeCompare(b.lane));
  return { pressure, stranded, inWindowRows };
}

/** Ledger-recorded text is unbounded; scrub secrets, flatten to one line and cap. */
function fieldText(value: string, max = FIELD_MAX): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

/** The evidence pointers every prompt shares; the write-only-checkpoint gap is named so the session can reproduce the fold. */
const EVIDENCE = 'The evidence is <runs>/handoffs/<job>.jsonl — the runs dir resolves as $ASHLR_RUNS_DIR, then ~/.ashlr-runs. checkpointSession (src/core/agents/session-handoff.ts) atomically rewrites each job\'s journal with its full session-handoff.v1 revision history on every `phm checkpoint handoff save`; handoffPressure (src/core/agents/session-handoff-schema.ts) marks rate-limit, quota-exhausted and budget-at-or-under-threshold signals as failover requests, and planSessionResume refuses checkpoints older than 24 hours. Until this feed the journals\' only readers were point-in-time surfaces — `phm checkpoint handoff list|show`, the fleet_session_handoffs MCP tool, unified-inbox, bus-status and bus-work-mine — each answering what one checkpoint says now, never what keeps happening.';

const NO_CHANGE = 'If the window has rolled forward, the pressure was a one-off burst an operator action or provider reset already absorbed, the stranded checkpoints belong to jobs that were superseded or retired through another path, the cause is pinned ops machinery or owner-side state this repo does not own (provider quota and rate-limit policy, lane capacity, the runs store on this host, Security GATES v3 files under contrib/mac), or the cause is owner-only — report no-change and name the evidence.';

function seenText(firstSeen: string | null, lastSeen: string | null): string {
  if (firstSeen === null || lastSeen === null) return '';
  return firstSeen === lastSeen
    ? ` Recorded ${firstSeen}.`
    : ` Recorded ${firstSeen} through ${lastSeen}.`;
}

function boundText(lowerBound: boolean): string {
  return lowerBound ? ' The bounded journal scan did not cover every file, so these counts are a lower bound.' : '';
}

function coverageNote(unreadable: number): string {
  return unreadable > 0 ? ` ${unreadable} journal(s) failed validation and were not folded.` : '';
}

const SIGNAL_TEXT: Record<SessionHandoffPressureCell['signal'], string> = {
  'rate-limit': 'provider rate limits (HTTP 429)',
  'quota-exhausted': 'quota exhaustion',
  'budget': 'budget thresholds at or under their recorded limit',
};

function pressurePrompt(cell: SessionHandoffPressureCell, inWindowRows: number, unreadable: number): string {
  const lane = fieldText(cell.lane);
  return [
    `Phantom's session-handoff journals keep recording failover pressure on lane '${lane}' — ${cell.rows} ${SIGNAL_TEXT[cell.signal]} revision(s) across ${cell.jobs.size} job(s) and ${cell.days.size} UTC day(s) inside the window, the self-improvement work this backlog exists for.`,
    '',
    `Each counted revision is one \`phm checkpoint handoff save\` record whose signal asked for failover (${SIGNAL_TEXT[cell.signal]}); ${inWindowRows} revision(s) were recorded in the window overall. The pressured jobs targeted ${cell.repos.size} repo(s) and ran under ${cell.models.size} model(s).${seenText(cell.firstSeen, cell.lastSeen)}${boundText(cell.lowerBound)}${coverageNote(unreadable)}`,
    '',
    EVIDENCE,
    '',
    `Find why this lane keeps forcing session failovers: the checkpoint contract, the pressure verdict and the resume/failover planners this repo owns are src/core/agents/session-handoff.ts and session-handoff-schema.ts; provider quota windows, rate-limit policy, lane capacity and dispatchd's handoff_advice under contrib/mac are ops-side. Check whether the lane's provider windows keep exhausting between dispatches, whether one job family keeps checkpointing through the same wall, whether needs/minTier routing keeps landing work on a saturated lane, or whether recorded budget thresholds are miscalibrated. Fix what lives here; if the cause is ops-pinned machinery, host state or owner-only — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function strandedPrompt(cell: SessionHandoffStrandedCell, unreadable: number, truncated: boolean): string {
  const lane = fieldText(cell.lane);
  const sample = cell.jobIds.map(id => fieldText(id)).join(', ');
  return [
    `Phantom's session-handoff journals show ${cell.jobs} job(s) on lane '${lane}' whose latest checkpoint is still open but older than the 24-hour resume expiry — they can never resume and still list 'open', the self-improvement work this backlog exists for.`,
    '',
    `Stranded jobs: ${sample}${cell.jobs > cell.jobIds.length ? `, and ${cell.jobs - cell.jobIds.length} more` : ''}.${cell.oldestAt !== null && cell.newestAt !== null ? ` Oldest stranded checkpoint ${cell.oldestAt}, newest ${cell.newestAt}.` : ''}${boundText(truncated)}${coverageNote(unreadable)}`,
    '',
    EVIDENCE,
    '',
    `Find why open checkpoints keep stranding on this lane: the resume planner and the open-state projection this repo owns are planSessionResume and listSessionHandoffs in src/core/agents/session-handoff.ts; whether resumed agents ever write 'completed', whether a sweeper should retire dead checkpoints, and whether dispatch keeps assigning lanes whose failover path never runs are the questions. Check whether the same jobs strand repeatedly, whether 'completed' revisions are simply never written after resume, or whether stranded journals belong to retired work that needs a cleanup path. Fix what lives here; if the cause is ops-pinned machinery, host state or owner-only — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function unreadablePrompt(count: number, truncated: boolean): string {
  return [
    `Phantom's session-handoff store holds ${count} journal(s) that fail the same validation \`phm checkpoint handoff show\` applies — agents' checkpoint and resume state is being lost silently, the self-improvement work this backlog exists for.`,
    '',
    `Each unreadable file is one <runs>/handoffs/<job>.jsonl whose lines are not parseHandoff-valid session-handoff.v1 records, whose revisions break the 1..N sequence, whose attempt or repo changed mid-journal, or that carries records after a 'completed' signal.${truncated ? ' The bounded journal scan did not cover every file, so this count is a lower bound.' : ''}`,
    '',
    EVIDENCE,
    '',
    `Find why handoff journals keep failing validation: the record contract this repo owns is session-handoff-schema.ts and journal()'s checks in src/core/agents/session-handoff.ts — check for schema drift between the writer and parseHandoff, torn or hand-edited files under the runs store, or a checkpointSession path that writes records the reader then rejects. Fix what lives here; if the cause is ops-pinned machinery, host state or owner-only — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function pressureItem(cell: SessionHandoffPressureCell, repo: string, inWindowRows: number, unreadable: number): CloudBacklogItem {
  const id = `session-handoff-${createHash('sha256').update(`session-handoff:pressure:${cell.lane}:${cell.signal}`).digest('hex').slice(0, 16)}`;
  const lane = fieldText(cell.lane);
  const display = lane.length > 120 ? `${lane.slice(0, 119)}…` : lane;
  const title = `Session failovers on lane '${display}' keep recording ${SIGNAL_TEXT[cell.signal]}`;
  return {
    id,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt: pressurePrompt(cell, inWindowRows, unreadable),
    area: 'session-handoff',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

function strandedItem(cell: SessionHandoffStrandedCell, repo: string, unreadable: number, truncated: boolean): CloudBacklogItem {
  const id = `session-handoff-${createHash('sha256').update(`session-handoff:stranded:${cell.lane}`).digest('hex').slice(0, 16)}`;
  const lane = fieldText(cell.lane);
  const display = lane.length > 120 ? `${lane.slice(0, 119)}…` : lane;
  const title = `Lane '${display}' keeps stranding session checkpoints past the resume window`;
  return {
    id,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt: strandedPrompt(cell, unreadable, truncated),
    area: 'session-handoff',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

function unreadableItem(count: number, repo: string, truncated: boolean): CloudBacklogItem {
  const id = `session-handoff-${createHash('sha256').update('session-handoff:unreadable').digest('hex').slice(0, 16)}`;
  return {
    id,
    title: 'Session-handoff journals keep failing validation',
    prompt: unreadablePrompt(count, truncated),
    area: 'session-handoff',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

/**
 * Backlog items for the session-handoff journals' recurring failover
 * pressure, stranded open checkpoints and unreadable journals. Total:
 * any read or fold failure yields no items rather than throwing into
 * discovery.
 */
export async function sessionHandoffBacklogItems(opts: SessionHandoffItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    // Same precedence the writer's own readers apply: explicit dir, then
    // a non-empty ASHLR_RUNS_DIR, then ~/.ashlr-runs.
    const envRuns = process.env['ASHLR_RUNS_DIR']?.trim();
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns !== '' ? envRuns : join(home, '.ashlr-runs'));
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowMs = opts.windowMs ?? SESSION_HANDOFF_WINDOW_MS;

    // The store resolves exactly like listSessionHandoffs: realpath the
    // runs root, require the handoffs dir and its private-storage check.
    // Missing, unsafe or unreadable stores are the writer's normal states.
    let root: string;
    try { root = realpathSync(runsDir); } catch { return []; }
    const dir = join(root, 'handoffs'); // Wire spelling is intentional: runs/handoffs/<job>.jsonl.
    try { lstatSync(dir); } catch { return []; }
    if (!assurePrivateStoragePath(dir, 'directory', 'inspect-existing', { anchorPath: root }).ok) return [];
    let names: string[];
    try { names = readdirSync(dir); } catch { return []; }
    const candidates = names.filter(name => name.endsWith('.jsonl'))
      .map(name => name.slice(0, -'.jsonl'.length))
      .filter(job => handoffId.safeParse(job).success)
      .map(job => {
        let mtime = Number.NEGATIVE_INFINITY;
        try { mtime = lstatSync(join(dir, `${job}.jsonl`)).mtimeMs; } catch { /* the read below reports it unreadable */ }
        return { job, mtime };
      })
      .sort((a, b) => b.mtime - a.mtime || a.job.localeCompare(b.job));
    const scanned = candidates.slice(0, SESSION_HANDOFF_MAX_JOURNALS);
    const truncated = candidates.length > scanned.length;

    const journals: SessionHandoffJournal[] = [];
    const unreadable: string[] = [];
    for (const { job } of scanned) {
      const read = readStableRegularFile(join(dir, `${job}.jsonl`), {
        anchorPath: dir, maxFileBytes: HANDOFF_LOG_BYTES, remainingBytes: HANDOFF_LOG_BYTES,
      });
      if (!read.ok) { unreadable.push(job); continue; }
      const records = parseSessionHandoffJournal(read.text, job);
      if (records === null) { unreadable.push(job); continue; }
      journals.push({ job, records });
    }

    const folded = foldSessionHandoffCells(journals, { nowMs, windowMs }, truncated);
    const recurring = folded.pressure.filter(cell => cell.rows >= SESSION_HANDOFF_MIN_ROWS && cell.days.size >= SESSION_HANDOFF_MIN_DAYS);
    const stranded = folded.stranded.filter(cell => cell.jobs >= SESSION_HANDOFF_STRANDED_MIN_JOBS);
    const unreadableCount = unreadable.length;
    if (recurring.length === 0 && stranded.length === 0 && unreadableCount < SESSION_HANDOFF_UNREADABLE_MIN) return [];

    const limit = Math.max(1, Math.min(opts.limit ?? SESSION_HANDOFF_BACKLOG_MAX_ITEMS, SESSION_HANDOFF_ITEM_HARD_MAX));
    const items: CloudBacklogItem[] = [];
    for (const cell of recurring) {
      if (items.length >= limit) break;
      items.push(pressureItem(cell, repo, folded.inWindowRows, unreadableCount));
    }
    for (const cell of stranded) {
      if (items.length >= limit) break;
      items.push(strandedItem(cell, repo, unreadableCount, truncated));
    }
    if (items.length < limit && unreadableCount >= SESSION_HANDOFF_UNREADABLE_MIN) {
      items.push(unreadableItem(unreadableCount, repo, truncated));
    }
    return items;
  } catch {
    return [];
  }
}
