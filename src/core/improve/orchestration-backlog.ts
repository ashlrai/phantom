/**
 * Orchestration journal stuck receipts → self-improvement backlog items.
 *
 * The leader orchestration cycle (orchestrateFleet in
 * src/core/fleet/orchestrate.ts, run by `phm fleet orchestrate --apply`
 * and the chief-of-staff peer-plan apply path) journals every advisory
 * assignment to queue/specialists/orchestration.json under the
 * specialists directory — ~/.ashlr-runs by default
 * (specialistRosterDirectory), or <runsDir>/queue/specialists when
 * ASHLR_RUNS_DIR or an explicit --directory redirects it. The file is
 * {version: 1, receipts: [...]} capped at 2000 receipts by the writer's
 * own journalSchema (src/core/fleet/orchestration-journal.ts), and the
 * only readers were the fleet-orchestration-read MCP tool and the
 * specialist-identity outcome projection — display surfaces, not work
 * queues. Three kinds of recorded evidence never became work:
 *
 *  - 'reserved' receipts that can never resolve. The apply loop
 *    persists a 'reserved' receipt BEFORE calling sendPeerMessage so a
 *    crash cannot duplicate a send — but no code path ever transitions
 *    'reserved' to 'admitted' or 'complete': the release loop only
 *    touches 'admitted' rows, and the (job, lane, queuedAt) key dedup
 *    means the same assignment is never retried. Every reserved
 *    receipt is therefore permanent evidence of a send that died
 *    mid-flight (a sendPeerMessage throw or a process crash inside the
 *    apply window), and it degrades twice over: the specialist stays
 *    in the non-complete busy set forever — and keeps roster
 *    .currentJob when the crash landed after the roster write — while
 *    every later apply run lists the receipt under 'unresolved',
 *    forcing attention verdicts and ok:false on each report.
 *  - 'admitted' receipts no finish observation ever released. An
 *    admitted receipt completes only when a later apply run sees a
 *    matching finish outcome (same job+lane, phase 'finish', at >
 *    assignedAt, at <= snapshot.at) inside the snapshot's bounded
 *    outcomes window; a job that died silently, was cancelled, or
 *    finished before any run observed it leaves the receipt admitted
 *    forever — the same permanent busy pin as a reserved receipt.
 *    Admitted receipts older than the module's own 168-hour outcome
 *    window (buildOutcomeMetrics' hours: 168) are stale beyond any
 *    legitimate job lifetime.
 *  - Journal capacity exhaustion. The apply loop pushes one receipt
 *    per advisory assignment and never prunes 'complete' rows — the
 *    only removal is the failed-send pop — so the journal grows
 *    monotonically toward journalSchema's .max(2000), at which point
 *    every apply run throws 'Orchestration receipt capacity reached'
 *    and the whole coordination cycle stops planning until the file
 *    is rebuilt by hand.
 *
 * A fourth cell covers the file itself: a candidate journal that
 * exists but is unreadable, oversized, malformed JSON or off-schema
 * makes orchestrateFleet's journalSchema.parse throw on every apply
 * — the same permanent stop, one step earlier. Missing files are not
 * evidence: orchestration simply never ran there.
 *
 * Until now all of this only ever surfaced inside the ephemeral apply
 * report's 'unresolved' list or the MCP read tool — reports an
 * operator had to run and read. orchestrationBacklogItems carries the
 * same journal into discoverBacklog, so `phm improve discover` and
 * the scheduler's autoDiscover queue the work exactly like the
 * fleet outcome-learning, ci-rerun, admission-ranking and
 * session-guidance sources beside it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. Candidate journals are read through readLedgerFile's
 *    bounded, symlink-refusing read; nothing is written and no
 *    network is touched.
 *  - Missing or unreadable evidence yields no items for that
 *    candidate. An absent journal reads as "orchestration never ran"
 *    — no receipts, no items — while a file that exists but fails
 *    the read or the writer's own schema emits the invalid cell,
 *    because that is exactly the state that makes every apply run
 *    throw.
 *  - Candidate precedence mirrors the writers. `phm fleet
 *    orchestrate` resolves its specialists directory from
 *    ASHLR_RUNS_DIR (default ~/.ashlr-runs) while
 *    specialistRosterDirectory() — the default used by the CoS
 *    peer-plan path and the MCP read — always resolves
 *    ~/.ashlr-runs/queue/specialists, so both locations are read when
 *    they differ and receipts merge by their sha256 key. Explicit
 *    journalPath/directory options replace the candidate set, the
 *    same override convention the sibling feeds apply.
 *  - Recurring means recorded. A reserved cell emits at
 *    ORCHESTRATION_RESERVED_MIN because every reserved receipt is
 *    permanent by construction — there is no recovery path to wait
 *    for — and a stale-admitted cell emits only at
 *    ORCHESTRATION_STALE_ADMITTED_MIN distinct stale receipts so one
 *    legitimately long-running job never queues a session. The
 *    capacity cell fires at ORCHESTRATION_CAPACITY_WARN, 80% of the
 *    writer's hard cap, early enough to act before the throw.
 *  - Unknown stays unknown. Receipt ages come only from the recorded
 *    assignedAt stamps; a journal that cannot be validated contributes
 *    nothing to the receipt cells, and merged multi-file counts are
 *    stated as recorded, never estimated.
 *  - Dedup is downstream. Item ids hash the cell kind only (the
 *    journal carries no repo column and items emit only for the
 *    fleet's own repository), so a refresh re-derives the same id
 *    and appendUserBacklogItems adds only what is new; a journal
 *    that recovers simply stops re-adding.
 *  - Every emitted prompt keeps the evidence framing: counts are
 *    quoted only as recorded, specialist/job/lane fields are
 *    scrubbed and flattened to one line, receipt lists are capped,
 *    and the brief names the journal, the `phm fleet orchestrate`
 *    command and the machinery modules with the usual no-change
 *    escape when the window no longer reproduces or the cause is
 *    owner-only.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { journalSchema, orchestrationJournalPath, type OrchestrationJournal } from '../fleet/orchestration-journal.js';
import { readLedgerFile } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Cells one call may emit: invalid journal, reserved, stale-admitted, capacity. */
export const ORCHESTRATION_MAX_ITEMS = 4;
const ORCHESTRATION_ITEM_HARD_MAX = 8;
/**
 * Reserved receipts needed before the cell emits. Every 'reserved'
 * row is permanent by construction — the apply loop has no transition
 * out of 'reserved' — so a single stuck send already pins its
 * specialist busy and forces attention verdicts; the bar stays at 1
 * to surface the first one rather than wait for a pattern that can
 * never grow worse than "forever".
 */
export const ORCHESTRATION_RESERVED_MIN = 1;
/**
 * Stale 'admitted' receipts needed before the cell emits — distinct
 * assignments older than the staleness bound, so one legitimately
 * long-running job never queues a session.
 */
export const ORCHESTRATION_STALE_ADMITTED_MIN = 3;
/**
 * Age past which an 'admitted' receipt counts as stale: the
 * orchestration module's own outcome window (buildOutcomeMetrics is
 * called with hours: 168 in orchestrate.ts), far beyond any
 * legitimate job lifetime.
 */
export const ORCHESTRATION_STALE_ADMITTED_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Total receipts at which the capacity cell emits: 80% of
 * journalSchema's .max(2000), early enough to act before the apply
 * loop's 'Orchestration receipt capacity reached' throw.
 */
export const ORCHESTRATION_CAPACITY_WARN = 1600;
/** Read bound for one journal file; the schema's 2000-receipt cap keeps legitimate files well under it. */
const ORCHESTRATION_JOURNAL_MAX_BYTES = 4 * 1024 * 1024;
/** The fleet's own repository label: orchestration evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Receipts named inside one item prompt before the remainder is summarized. */
const PROMPT_RECEIPTS_MAX = 5;
/** Candidate labels named inside the invalid-journal prompt before the remainder is elided. */
const PROMPT_INVALID_MAX = 4;

export interface OrchestrationItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Journal file override (default: the resolved candidate specialists directories). */
  journalPath?: string;
  /** Specialists directory override — its orchestration.json becomes the only candidate. */
  directory?: string;
  /** Home for the default ~/.ashlr-runs candidate (default: os.homedir()). */
  homeDir?: string;
  /** Most items one call emits (default ORCHESTRATION_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock judging receipt ages (default: now). */
  now?: Date;
}

type Receipt = OrchestrationJournal['receipts'][number];

/** Journal-recorded fields are unbounded text; flatten, scrub and cap before use. */
function fieldText(value: string, max: number): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

/** The fleet's own repository label: the last owner/name segment both vocabularies record. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const ageText = (ageMs: number): string =>
  ageMs >= 48 * 3_600_000 ? `${Math.floor(ageMs / 86_400_000)}d` : `${Math.max(1, Math.round(ageMs / 3_600_000))}h`;

/** One prompt line per receipt: scrubbed fields, recorded status, recorded age — never estimated. */
function receiptLine(receipt: Receipt, nowMs: number): string {
  const assignedAt = Date.parse(receipt.assignedAt);
  const age = Number.isFinite(assignedAt) ? ageText(Math.max(0, nowMs - assignedAt)) : 'unknown-age';
  return `${fieldText(receipt.specialist, 64)}→${fieldText(receipt.job, 64)} lane=${fieldText(receipt.lane, 64)} ${receipt.status} ${age} ago`;
}

function receiptList(receipts: readonly Receipt[], nowMs: number): string {
  const shown = receipts.slice(0, PROMPT_RECEIPTS_MAX).map((r) => receiptLine(r, nowMs));
  const rest = receipts.length - shown.length;
  return shown.join('; ') + (rest > 0 ? `; and ${rest} more` : '');
}

const NO_CHANGE = 'If the receipts have since completed or the journal was rebuilt, the offending sends or jobs were owner-only (peer-bus credentials, host state, a protected gate or sandbox profile), or the cause no longer reproduces — report no-change and name the evidence.';

const EVIDENCE = 'The evidence is queue/specialists/orchestration.json under the specialists directory (~/.ashlr-runs by default, or <runsDir>/queue/specialists when ASHLR_RUNS_DIR or an explicit directory redirects it): the leader orchestration cycle\'s own assignment journal, appended by orchestrateFleet (src/core/fleet/orchestrate.ts) on every `phm fleet orchestrate --apply` and the chief-of-staff peer-plan apply path — one {key, job, lane, specialist, assignedAt, status, delivery?, slack?, peerMessages?} receipt per advisory assignment inside {version: 1, receipts: [...]}, capped at 2000 by the writer\'s journalSchema (src/core/fleet/orchestration-journal.ts). `phm fleet orchestrate --json` reruns the advisory cycle and reports the same receipts\' unresolved list; the fleet-orchestration-read MCP tool and the specialist-identity outcome projection (src/core/fleet/specialist-identity.ts) read the file for display.';

function invalidPrompt(labels: readonly string[]): string {
  const shown = labels.slice(0, PROMPT_INVALID_MAX).join(', ')
    + (labels.length > PROMPT_INVALID_MAX ? `, and ${labels.length - PROMPT_INVALID_MAX} more` : '');
  return [
    `Phantom's orchestration journal exists but cannot be read or fails the writer's own schema — every apply run that opens it throws before planning anything.`,
    '',
    `${labels.length} candidate journal location(s) failed: ${shown}. orchestrateFleet parses the file with journalSchema on every apply; a corrupt row, a wrong version, a receipts array past the 2000 cap, an oversized or unreadable file makes the whole coordination cycle fail — no new assignments, no release of admitted receipts, and roster currentJob pins stay untouched.`,
    '',
    EVIDENCE,
    '',
    `Inspect the file under the specialists directory (it is private-mode state): a truncated write, a hand edit, schema drift from a newer writer, or a receipts array grown past the cap. Restore the last good copy, or reset to {"version":1,"receipts":[]} only after confirming no admitted assignments would be lost — admitted receipts are the only record keeping specialists' currentJob honest. If every candidate journal is healthy now, report no-change. ${NO_CHANGE}`,
  ].join('\n');
}

function reservedPrompt(reserved: readonly Receipt[], nowMs: number): string {
  return [
    `Phantom's orchestration journal holds ${reserved.length} send(s) stuck 'reserved' — each one permanently sidelines a specialist and forces every apply report into 'attention'.`,
    '',
    `orchestrateFleet persists a 'reserved' receipt BEFORE calling sendPeerMessage so a crash cannot duplicate a send, but no code path ever transitions 'reserved' to 'admitted' or 'complete': the release loop only touches admitted rows, and the (job, lane, queuedAt) key dedup means the same assignment is never retried. Every reserved receipt is a send that died mid-flight — a sendPeerMessage throw or a process crash inside the apply window — and it degrades twice over: the specialist stays in the non-complete busy set forever (keeping roster.currentJob when the crash landed after the roster write), and every later apply run lists it under 'unresolved', so attention verdicts and ok:false repeat indefinitely. Recorded: ${receiptList(reserved, nowMs)}.`,
    '',
    EVIDENCE,
    '',
    `Find why sends die mid-flight: peer-bus session/token availability on the apply host (PHM_AGENTNET_SESSION_TOKEN), sendPeerMessage failures in the leader or chief-of-staff logs, or a crash inside the apply window between the reserve persist and the delivery write. Check whether the named specialists are still pinned in roster.json's currentJob as well — a crash after the roster write leaves both pins. If the journal has since been rebuilt or the cause is owner-only, report no-change. ${NO_CHANGE}`,
  ].join('\n');
}

function stalePrompt(stale: readonly Receipt[], nowMs: number): string {
  return [
    `Phantom's orchestration journal holds ${stale.length} 'admitted' assignment(s) older than 7 days that no finish observation ever released.`,
    '',
    `An admitted receipt completes only when a later apply run sees a matching finish outcome — same job+lane, phase 'finish', at > assignedAt, at <= snapshot.at — inside the snapshot's bounded outcomes window. A job that died silently, was cancelled, or finished before any run observed it leaves the receipt admitted forever: the specialist stays busy, roster.currentJob stays set, and the assignable pool shrinks until later jobs report 'unassigned'. ${stale.length} admitted receipts are older than the module's own 168-hour outcome window — beyond any legitimate job lifetime. Recorded: ${receiptList(stale, nowMs)}.`,
    '',
    EVIDENCE,
    '',
    `For each recorded assignment, check whether the job ever produced a finish row in metrics/jobs.jsonl (a missing finish means the job died or was cancelled — the assignment should be released or the job investigated), whether orchestration runs have happened since the assignment (a stalled leader or chief-of-staff loop leaves every admitted receipt waiting), and whether finish rows are aging out of the snapshot's outcomes window before a run can observe them. If the jobs are legitimately still running or the receipts have since completed, report no-change. ${NO_CHANGE}`,
  ].join('\n');
}

function capacityPrompt(total: number): string {
  return [
    `Phantom's orchestration journal is at ${total} of the writer's 2000-receipt hard cap — every apply run will soon throw 'Orchestration receipt capacity reached' and stop planning.`,
    '',
    `orchestrateFleet pushes one receipt per advisory assignment and never prunes 'complete' rows — the only removal is the failed-send pop — so the journal grows monotonically toward journalSchema's .max(2000). The apply loop throws before pushing receipt 2001, after which every \`phm fleet orchestrate --apply\` and chief-of-staff peer-plan apply fails for good until the file is rebuilt by hand.`,
    '',
    EVIDENCE,
    '',
    `Check whether complete receipts can be safely compacted — the dedup keys only need to outlive their jobs' queuedAt uniqueness horizon, so a bounded retention would fix this permanently — and whether assignment volume is itself the problem (repeated re-queues or top > 1 cycles minting receipts faster than jobs retire). If the journal was already rotated or capacity restored, report no-change. ${NO_CHANGE}`,
  ].join('\n');
}

function cellItem(kind: string, title: string, prompt: string, repo: string): CloudBacklogItem {
  const id = `orchestration-${kind}-${createHash('sha256').update(`orchestration:${kind}`).digest('hex').slice(0, 16)}`;
  return {
    id,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt,
    area: 'orchestration',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

interface JournalCandidate {
  /** Writer-side location label, quoted in the invalid cell's prompt. */
  label: string;
  path: string;
}

/**
 * The journal locations the writers can use, in precedence order.
 * Explicit overrides replace the whole set (the sibling feeds'
 * convention); otherwise both writer resolutions apply — the CLI's
 * ASHLR_RUNS_DIR-aware runs dir and specialistRosterDirectory()'s
 * ~/.ashlr-runs default — because the CoS peer-plan path and the MCP
 * read always use the latter while `phm fleet orchestrate` honors the
 * former.
 */
function journalCandidates(opts: OrchestrationItemsOptions): JournalCandidate[] {
  if (opts.journalPath !== undefined) return [{ label: 'override', path: opts.journalPath }];
  if (opts.directory !== undefined) return [{ label: 'directory', path: orchestrationJournalPath(opts.directory) }];
  const candidates: JournalCandidate[] = [];
  const envRuns = process.env['ASHLR_RUNS_DIR']?.trim();
  if (envRuns !== undefined && envRuns !== '') {
    candidates.push({ label: 'runs-dir', path: join(envRuns, 'queue', 'specialists', 'orchestration.json') });
  }
  candidates.push({
    label: 'default',
    path: join(opts.homeDir ?? homedir(), '.ashlr-runs', 'queue', 'specialists', 'orchestration.json'),
  });
  return candidates;
}

/**
 * Backlog items for the orchestration journal's stuck reserved and
 * stale-admitted receipts, capacity exhaustion and invalid files.
 * Total: any read or fold failure yields no items rather than throwing
 * into discovery.
 */
export async function orchestrationBacklogItems(opts: OrchestrationItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const nowMs = (opts.now ?? new Date()).getTime();
    const limit = Math.max(1, Math.min(opts.limit ?? ORCHESTRATION_MAX_ITEMS, ORCHESTRATION_ITEM_HARD_MAX));

    const receipts = new Map<string, Receipt>();
    const invalidLabels: string[] = [];
    let sawFile = false;
    for (const candidate of journalCandidates(opts)) {
      const read = await readLedgerFile(candidate.path, ORCHESTRATION_JOURNAL_MAX_BYTES);
      if (read.state === 'missing') continue;
      sawFile = true;
      if (read.state !== 'read') { invalidLabels.push(candidate.label); continue; }
      let journal: OrchestrationJournal;
      try {
        journal = journalSchema.parse(JSON.parse(read.text));
      } catch {
        invalidLabels.push(candidate.label);
        continue;
      }
      for (const receipt of journal.receipts) {
        if (!receipts.has(receipt.key)) receipts.set(receipt.key, receipt);
      }
    }
    if (!sawFile) return [];

    const all = [...receipts.values()];
    const reserved = all.filter((r) => r.status === 'reserved');
    const staleAdmitted = all.filter((r) => r.status === 'admitted'
      && nowMs - Date.parse(r.assignedAt) > ORCHESTRATION_STALE_ADMITTED_MS);

    const items: CloudBacklogItem[] = [];
    const push = (item: CloudBacklogItem): void => {
      if (items.length < limit) items.push(item);
    };
    if (invalidLabels.length > 0) {
      push(cellItem('invalid', 'Orchestration journal unreadable or off-schema — apply runs throw', invalidPrompt(invalidLabels), repo));
    }
    if (reserved.length >= ORCHESTRATION_RESERVED_MIN) {
      push(cellItem('reserved', `Orchestration journal holds ${reserved.length} send(s) stuck 'reserved' forever`, reservedPrompt(reserved, nowMs), repo));
    }
    if (staleAdmitted.length >= ORCHESTRATION_STALE_ADMITTED_MIN) {
      push(cellItem('stale-admitted', `${staleAdmitted.length} admitted orchestration assignment(s) never observed complete`, stalePrompt(staleAdmitted, nowMs), repo));
    }
    if (all.length >= ORCHESTRATION_CAPACITY_WARN) {
      push(cellItem('capacity', `Orchestration journal at ${all.length}/${2000} receipts — apply runs nearing hard cap`, capacityPrompt(all.length), repo));
    }
    return items;
  } catch {
    return [];
  }
}
