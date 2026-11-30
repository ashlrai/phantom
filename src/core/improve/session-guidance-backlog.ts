/**
 * Session-guidance queued-forever evidence → self-improvement backlog items.
 *
 * `phm fleet guidance append <job> <text>` (src/cli/fleet-guidance.ts),
 * the fleet-console route and the fleet-control API
 * (src/core/verse/fleet-control-api.ts) all land on one writer:
 * appendSessionGuidance (src/core/fleet/session-guidance-io.ts) appends a
 * scrubbed {v:1,type:'guidance',...} record to
 * <runsDir>/queue/guidance/<job>.jsonl — $ASHLR_RUNS_DIR when set, else
 * ~/.ashlr-runs — modes 0700/0600, 4 KiB per message. A message's state
 * starts 'queued' and moves to 'delivered' (with the agent turn it
 * landed on) or 'requeued' (stop at a safe point, prepend the text to
 * the job prompt, requeue same lane/tier) ONLY when a consumer appends
 * a valid {v:1,type:'ack'} line to the same file. The consumer is
 * dispatchd/launch.sh — a separate Security proposal that has not
 * landed — so on any install built from this repository every recorded
 * message stays 'queued' forever by construction: an operator
 * instruction meant for a running agent session waits in a file no
 * reader ever acts on, and the session it addressed may already be
 * gone.
 *
 * listSessionGuidance is the aggregate read (`phm fleet guidance
 * list`, the console pane, the control API) — a report an operator
 * had to open. Its per-session `pending` count and `latest` entry are
 * the only surfaces; nothing folded the queued set into work, so
 * guidance that keeps being sent and never delivered never became a
 * backlog item. sessionGuidanceBacklogItems carries the same files
 * into discoverBacklog: the list read enumerates the bounded session
 * set (newest 50 by mtime, files over the 1 MiB read cap skipped),
 * and each session still holding queued messages is deep-read through
 * readSessionGuidance for the per-entry ack state the list discards.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. Both readers are the store's own guarded IO (O_NOFOLLOW,
 *    owned single-link files, size caps, scrubbed output); this feed
 *    adds no write and no network. A missing guidance directory is a
 *    verified-absent store — a fresh install is clean, not degraded.
 *  - 'queued' is the only counted state: 'delivered' and 'requeued'
 *    are designed terminal outcomes and never count. Entries on the
 *    deep-read sessions that DID reach a terminal ack are tallied per
 *    strategy and quoted as context — they are the honest comparison
 *    set that separates "no consumer exists" from "a consumer exists
 *    but misses these messages".
 *  - Recurring means recorded across days at a rate that cannot be a
 *    one-off: a strategy cell emits only at
 *    SESSION_GUIDANCE_MIN_MESSAGES queued entries across
 *    SESSION_GUIDANCE_MIN_DAYS distinct UTC days — the fleet's
 *    three-across-two-days convention the sibling feeds apply. An
 *    unparseable `at` still counts the message but contributes no
 *    day and no seen bound (unknown stays unknown).
 *  - Cells key on the recorded delivery strategy
 *    (stream-json-inject / resume-followup / resume / requeue — the
 *    closed vocabulary parseGuidanceRecord resolves, defaulting
 *    unknown to 'requeue'), because each names a different consumer
 *    mechanism and therefore different remediation. Lane and source
 *    mixes are quoted, never keyed.
 *  - Degradation is stated, never hidden: sessions whose file the
 *    list could not fold (pending null) or the deep read could not
 *    resolve mark every cell a lower bound, and the list's own 50-
 *    session cap means older guidance files are never enumerated —
 *    both are quoted in the prompt. A 'degraded' list read (the
 *    directory itself unreadable) suppresses cells for a source-health
 *    item instead, since every session's state is then unverifiable.
 *  - Message text never enters a prompt — job ids, strategies, lanes,
 *    sources, counts and timestamps only; every emitted string is
 *    scrubbed, flattened and capped, example ids must pass the
 *    store's own job-id shape, and each prompt keeps the no-change
 *    escape.
 *  - Only the fleet's own repository inherits items: guidance files
 *    describe this install's operator-to-session channel and carry
 *    no repo column (the sibling fleet-evidence last-segment rule).
 *  - Dedup is downstream. The item id hashes the cell identity
 *    (strategy — never counts or timestamps), so a refresh re-derives
 *    the same id and appendUserBacklogItems adds only what is new;
 *    residue that outlives a merged fix keeps the id stable.
 */
import { createHash } from 'node:crypto';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import {
  GUIDANCE_LIST_MAX_JOBS,
  guidanceKindInfo,
  isGuidanceJobId,
  type FleetGuidanceListV1,
  type FleetSessionGuidanceReadV1,
  type GuidanceDeliveryKind,
} from '../fleet/session-guidance.js';
import { listSessionGuidance, readSessionGuidance } from '../fleet/session-guidance-io.js';
import { scrubSecrets } from '../util/scrub.js';

/** Cell items one call may emit; strategy diversity bounds the count at four plus margin. */
export const SESSION_GUIDANCE_MAX_ITEMS = 8;
const SESSION_GUIDANCE_ITEM_HARD_MAX = 25;
/**
 * Queued entries one strategy cell needs before it counts as recurring —
 * the fleet's RECURRING_FAILURES convention the sibling feeds apply.
 */
export const SESSION_GUIDANCE_MIN_MESSAGES = 3;
/** Distinct UTC days those entries must span — one burst never queues a session. */
export const SESSION_GUIDANCE_MIN_DAYS = 2;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Strategy/lane/source strings are bounded vocabularies; flatten, scrub and cap anyway. */
const MAX_FIELD_CHARS = 80;
/** Example session ids quoted per cell inside one prompt. */
const MAX_EXAMPLES = 3;
/** Distinct tallies quoted inside one prompt. */
const MAX_PROMPT_TALLIES = 4;
/** Days quoted inside one prompt's seen span. */
const MAX_PROMPT_DAYS = 4;
/** The fleet's own repository label: guidance evidence is this install's comms, never another target's. */
const FLEET_REPO_NAME = 'phantom';

export interface SessionGuidanceItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding queue/guidance; default $ASHLR_RUNS_DIR, then ~/.ashlr-runs (the readers' own resolution). */
  runsDir?: string;
  /** Aggregate-read seam (default listSessionGuidance); tests inject a canned read. */
  listGuidance?: (opts?: { runsDir?: string; now?: () => number; limit?: number }) => Promise<FleetGuidanceListV1>;
  /** Per-session read seam (default readSessionGuidance); tests inject a canned read. */
  readGuidance?: (job: string, opts?: { runsDir?: string; now?: () => number }) => Promise<FleetSessionGuidanceReadV1>;
  /** Most cell items one call emits (default SESSION_GUIDANCE_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring ages and day bounds (default: now). */
  now?: Date;
}

export interface GuidanceTally {
  /** Sanitized recorded text (a lane, a source or a resolved-state count). */
  text: string;
  count: number;
}

/** One 'queued' guidance entry lifted off its session file, with the job it addressed. */
export interface QueuedGuidanceMessage {
  job: string;
  id: string;
  /** The entry's recorded `at` string, verbatim. */
  at: string;
  /** Parsed `at` in ms; null when unparseable (counts the message, never a day). */
  atMs: number | null;
  /** The recorded delivery strategy (the closed kind vocabulary). */
  strategy: string;
  /** The recorded lane at write time; null when the job's lane was unknown. */
  lane: string | null;
  /** The recorded sender label ('fleet-console' default or an operator-chosen bounded label). */
  source: string;
  /** True when the 4 KiB message cap truncated the text. */
  truncated: boolean;
}

/** One strategy cell: the queued messages sharing a delivery mechanism. */
export interface SessionGuidanceCell {
  /** Sanitized recorded strategy kind. */
  strategy: string;
  /** 'queued' entries in the cell. */
  messages: number;
  /** Distinct session jobs carrying queued entries. */
  jobs: number;
  /** Sorted distinct UTC days (YYYY-MM-DD) the entries were recorded on; unparseable `at` contributes none. */
  days: string[];
  /** Terminal-state ('delivered'/'requeued') entries of the same strategy on the same deep-read sessions — the honest comparison set. */
  resolvedSameStrategy: number;
  /** Messages that hit the 4 KiB cap. */
  truncatedMessages: number;
  /** Lane mix, most frequent first (capped); 'unknown' for null lanes. */
  lanes: GuidanceTally[];
  /** Source mix, most frequent first (capped). */
  sources: GuidanceTally[];
  /** Up to MAX_EXAMPLES session job ids, newest record first; only isGuidanceJobId matches. */
  jobIds: string[];
  /** ISO bounds of the cell's record times; null when none carried a usable timestamp. */
  firstSeen: string | null;
  lastSeen: string | null;
  /** ms epoch of the newest parseable record time; null when none parsed. */
  lastMs: number | null;
  /** True when session coverage was partial: counts are a lower bound. */
  lowerBound: boolean;
}

/** The repository name the fleet-evidence vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

/** Recorded text is bounded vocabulary but untrusted on disk; scrub, flatten and cap. */
function fieldText(value: string, max: number): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

function bump(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function tallyOf(map: Map<string, number>, max: number): GuidanceTally[] {
  return [...map.entries()]
    .map(([text, count]) => ({ text, count }))
    .sort((a, b) => b.count - a.count || a.text.localeCompare(b.text))
    .slice(0, max);
}

const isoOrNull = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

interface CellAcc {
  strategy: string;
  messages: number;
  jobs: Set<string>;
  days: Set<string>;
  truncatedMessages: number;
  lanes: Map<string, number>;
  sources: Map<string, number>;
  seen: { job: string; atMs: number | null }[];
  firstMs: number | null;
  lastMs: number | null;
}

/**
 * Pure: fold queued entries into per-strategy cells. Every tally, day and
 * example comes from the reader's own fields; an unparseable `at` still
 * counts the message but contributes no day and no seen bound (unknown
 * stays unknown). `resolvedSameStrategy` is supplied per strategy by the
 * caller's terminal-state tally on the same deep-read sessions. Sorted by
 * messages desc, then strategy, for a stable order.
 */
export function foldSessionGuidanceCells(
  queued: readonly QueuedGuidanceMessage[],
  resolvedByStrategy: ReadonlyMap<string, number> = new Map(),
  lowerBound = false,
): SessionGuidanceCell[] {
  const cells = new Map<string, CellAcc>();
  for (const message of queued) {
    const strategy = fieldText(message.strategy, MAX_FIELD_CHARS) || 'unknown';
    let cell = cells.get(strategy);
    if (cell === undefined) {
      cell = {
        strategy, messages: 0, jobs: new Set(), days: new Set(),
        truncatedMessages: 0,
        lanes: new Map(), sources: new Map(), seen: [], firstMs: null, lastMs: null,
      };
      cells.set(strategy, cell);
    }
    cell.messages += 1;
    if (isGuidanceJobId(message.job)) cell.jobs.add(message.job);
    if (message.atMs !== null) cell.days.add(new Date(message.atMs).toISOString().slice(0, 10));
    if (message.truncated) cell.truncatedMessages += 1;
    bump(cell.lanes, message.lane === null ? 'unknown' : fieldText(message.lane, MAX_FIELD_CHARS) || 'unknown');
    bump(cell.sources, fieldText(message.source, MAX_FIELD_CHARS) || 'unknown');
    if (isGuidanceJobId(message.job)) cell.seen.push({ job: message.job, atMs: message.atMs });
    if (message.atMs !== null) {
      cell.firstMs = cell.firstMs === null ? message.atMs : Math.min(cell.firstMs, message.atMs);
      cell.lastMs = cell.lastMs === null ? message.atMs : Math.max(cell.lastMs, message.atMs);
    }
  }
  return [...cells.values()]
    .map((cell) => ({
      strategy: cell.strategy,
      messages: cell.messages,
      jobs: cell.jobs.size,
      days: [...cell.days].sort(),
      resolvedSameStrategy: resolvedByStrategy.get(cell.strategy) ?? 0,
      truncatedMessages: cell.truncatedMessages,
      lanes: tallyOf(cell.lanes, MAX_PROMPT_TALLIES),
      sources: tallyOf(cell.sources, MAX_PROMPT_TALLIES),
      jobIds: [...new Set(
        cell.seen
          .sort((a, b) => (b.atMs ?? -Infinity) - (a.atMs ?? -Infinity) || a.job.localeCompare(b.job))
          .map((s) => s.job),
      )].slice(0, MAX_EXAMPLES),
      firstSeen: isoOrNull(cell.firstMs),
      lastSeen: isoOrNull(cell.lastMs),
      lastMs: cell.lastMs,
      lowerBound,
    }))
    .sort((a, b) => b.messages - a.messages || a.strategy.localeCompare(b.strategy));
}

const NO_CHANGE = 'If `phm fleet guidance list --json` shows the queued set draining — consumer acks landing and pending counts falling — the delivery path shipped since this evidence accrued, report no-change and name the evidence. If guidance intake was deliberately retired or the queued messages were intentionally superseded, report no-change the same way.';

/** The evidence pointers every cell prompt shares; the write-only-gap is named so the session can reproduce the fold. */
const EVIDENCE = 'The evidence is queue/guidance/<job>.jsonl under the runs dir ($ASHLR_RUNS_DIR when set, else ~/.ashlr-runs) — appendSessionGuidance in src/core/fleet/session-guidance-io.ts writes one scrubbed {v:1,type:\'guidance\',id,job,at,source,lane,tier,strategy,text,truncated} record per operator message at modes 0700/0600, and a message leaves \'queued\' only when a consumer appends a valid {v:1,type:\'ack\',state:\'delivered\'|\'requeued\'} line to the same file (the ack state machine is foldGuidanceLines in src/core/fleet/session-guidance.ts — delivered carries the agent turn, requeued carries the replacement job). The consumer is dispatchd/launch.sh — a separate Security proposal outside this repository\'s merge path — so on this install no ack writer exists and every recorded message stays queued. listSessionGuidance is the aggregate read behind `phm fleet guidance list` (src/cli/fleet-guidance.ts) and the GET /api/verse/fleet/control/guidance routes (src/core/verse/fleet-control-api.ts); readSessionGuidance is the per-session deep read. This feed is their recurring-cell fold: the list enumerates the newest 50 session files, each session still holding queued messages is deep-read for per-entry state, and only \'queued\' entries count. Until now the list read was the only surface — a report an operator had to open — so guidance that kept being sent and never delivered never became self-improvement work.';

function tallyText(tallies: readonly GuidanceTally[]): string {
  return tallies.map((t) => `'${t.text}' ×${t.count}`).join(', ');
}

function daysText(cell: SessionGuidanceCell): string {
  const shown = cell.days.slice(0, MAX_PROMPT_DAYS).join(', ');
  const rest = cell.days.length > MAX_PROMPT_DAYS ? ` (+${cell.days.length - MAX_PROMPT_DAYS} more)` : '';
  return ` Recorded on ${cell.days.length} distinct UTC day(s)${cell.days.length > 0 ? ` (${shown}${rest})` : ''}`;
}

function seenText(cell: SessionGuidanceCell): string {
  if (cell.firstSeen === null || cell.lastSeen === null) return '';
  return cell.firstSeen === cell.lastSeen
    ? ` First recorded ${cell.firstSeen}.`
    : ` Recorded ${cell.firstSeen} through ${cell.lastSeen}.`;
}

function newestText(cell: SessionGuidanceCell, nowMs: number): string {
  if (cell.lastMs === null) return '';
  const ageDays = Math.max(0, Math.floor((nowMs - cell.lastMs) / 86_400_000));
  return ` The newest queued message was recorded ${ageDays} day(s) ago — ${ageDays <= 7 ? 'the bleed may still be accruing' : 'check whether new guidance still queues before treating this as live'}.`;
}

function resolvedText(cell: SessionGuidanceCell): string {
  if (cell.resolvedSameStrategy === 0) {
    return ' No message on the deep-read sessions ever reached a terminal ack — consistent with no consumer having run at all.';
  }
  return ` ${cell.resolvedSameStrategy} '${cell.strategy}' message(s) on the deep-read sessions DID reach a terminal ack — a consumer path exists but is not covering these messages.`;
}

function boundText(cell: SessionGuidanceCell, listCapped: boolean): string {
  const parts: string[] = [];
  if (cell.lowerBound) parts.push('Some session files could not be folded on the deep read, so these counts are a lower bound.');
  if (listCapped) parts.push('The aggregate read returns at most 50 session files newest-first; guidance on older files is not counted.');
  return parts.length === 0 ? '' : ` ${parts.join(' ')}`;
}

function idsText(cell: SessionGuidanceCell): string {
  return cell.jobIds.length === 0 ? '' : ` Example session ids: ${cell.jobIds.join(', ')}.`;
}

function truncatedText(cell: SessionGuidanceCell): string {
  return cell.truncatedMessages === 0 ? '' : ` ${cell.truncatedMessages} message(s) hit the 4 KiB cap.`;
}

function cellPrompt(cell: SessionGuidanceCell, nowMs: number, listCapped: boolean): string {
  const kind = (['stream-json-inject', 'resume-followup', 'resume', 'requeue'] as const)
    .includes(cell.strategy as GuidanceDeliveryKind)
    ? guidanceKindInfo(cell.strategy as GuidanceDeliveryKind)
    : guidanceKindInfo('requeue');
  return [
    `Phantom's operator-guidance channel keeps queueing messages no agent session ever receives — ${cell.messages} guidance message(s) across ${cell.jobs} session file(s) on the '${cell.strategy}' delivery path sit 'queued' with no consumer ack.`,
    '',
    `Each is an operator instruction — \`phm fleet guidance append\`, the fleet console or the fleet-control API — addressed to a running job session.${daysText(cell)}${seenText(cell)} Lane mix: ${tallyText(cell.lanes)}. Source mix: ${tallyText(cell.sources)}.${resolvedText(cell)}${newestText(cell, nowMs)}${boundText(cell, listCapped)}${idsText(cell)}${truncatedText(cell)}`,
    '',
    `The '${cell.strategy}' strategy resolves to '${kind.label}': ${kind.mechanism}. That mechanism is the consumer contract the ack never satisfied.`,
    '',
    EVIDENCE,
    '',
    `What this repository owns: the file contract and ack state machine (src/core/fleet/session-guidance.ts), the guarded writer and readers (src/core/fleet/session-guidance-io.ts), the \`phm fleet guidance\` verb (src/cli/fleet-guidance.ts) and the control-API routes (src/core/verse/fleet-control-api.ts). The delivery consumer is dispatchd/launch.sh under contrib/mac and ~/.ashlr-runs/bin — Security-reviewed, re-pinned ops machinery agents preview but never install live — so the in-repo work is either landing that consumer through the sanctioned review path or making guidance intake honest about having no consumer (refuse at append, or document the queue as write-only). Check \`phm fleet guidance list --json\` for the live pending set and whether the addressed jobs are still running — guidance queued for finished sessions can never be delivered even once a consumer ships. ${NO_CHANGE}`,
  ].join('\n');
}

function cellTitle(cell: SessionGuidanceCell): string {
  return `Operator guidance keeps queueing undelivered (${cell.strategy})`.slice(0, MAX_TITLE_CHARS);
}

function cellId(cell: SessionGuidanceCell, repo: string): string {
  const identity = `session-guidance:${repo}:${cell.strategy}`;
  return `session-guidance-${createHash('sha256').update(identity).digest('hex').slice(0, 16)}`;
}

function cellItem(cell: SessionGuidanceCell, repo: string, nowMs: number, listCapped: boolean): CloudBacklogItem {
  return {
    id: cellId(cell, repo),
    title: cellTitle(cell),
    prompt: cellPrompt(cell, nowMs, listCapped),
    area: 'session-guidance',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

function sourceHealthItem(repo: string): CloudBacklogItem {
  const id = `session-guidance-source-${createHash('sha256').update(`session-guidance:${repo}:source`).digest('hex').slice(0, 16)}`;
  return {
    id,
    title: 'Session-guidance directory is unreadable — queued guidance state is unverifiable'.slice(0, MAX_TITLE_CHARS),
    prompt: [
      'The session-guidance store exists but its directory cannot be listed — listSessionGuidance reports \'degraded\' (a readdir failure that is not a verified-absent ENOENT), so every session\'s queued/acked state under queue/guidance/ is unverifiable and this feed emitted no cells. This is not an empty queue: `phm fleet guidance list` fails the same read, and any guidance an operator queued is invisible to both the console and this fold.',
      '',
      EVIDENCE,
      '',
      'Check the runs dir\'s queue/guidance path ($ASHLR_RUNS_DIR or ~/.ashlr-runs): permissions (directory 0700, files 0600, owned by this user), whether the directory was replaced by a non-directory or a symlink the readers refuse, and disk/IO errors on the runs volume. Repair ownership or permissions only — never hand-edit guidance files or fabricate ack lines. If the directory is legitimately absent, the next read reports \'missing\' and this item goes quiet — report no-change and name the evidence.',
    ].join('\n'),
    area: 'session-guidance',
    priority: 2,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the session-guidance store's recurring queued-forever
 * cells plus the source-health item when the directory itself is
 * unreadable. Total: any read or fold failure yields no items rather than
 * throwing into discovery.
 */
export async function sessionGuidanceBacklogItems(opts: SessionGuidanceItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const nowMs = (opts.now ?? new Date()).getTime();
    const nowFn = () => nowMs;
    const listFn = opts.listGuidance ?? listSessionGuidance;
    const readFn = opts.readGuidance ?? readSessionGuidance;
    const list = await listFn({ runsDir: opts.runsDir, now: nowFn });
    if (list.sourceState === 'missing') return [];
    if (list.sourceState === 'degraded') return [sourceHealthItem(repo)];

    // Deep-read only the sessions the list says still hold queued
    // messages: pending === 0 means every entry reached a terminal ack
    // (nothing to fold), pending === null means the list's own fold
    // failed and the deep read would hit the same wall — both are
    // degraded-coverage evidence, never silent zeros.
    const queued: QueuedGuidanceMessage[] = [];
    const resolvedByStrategy = new Map<string, number>();
    let unreadableFiles = 0;
    for (const session of list.sessions) {
      if (session.pending === null) {
        unreadableFiles += 1;
        continue;
      }
      if (session.pending === 0) continue;
      const read = await readFn(session.job, { runsDir: opts.runsDir, now: nowFn });
      if (read.sourceState !== 'healthy') {
        unreadableFiles += 1;
        continue;
      }
      for (const entry of read.entries) {
        const atMs = Date.parse(entry.at);
        const base = {
          job: session.job,
          id: entry.id,
          at: entry.at,
          atMs: Number.isFinite(atMs) ? atMs : null,
          strategy: entry.strategy,
          lane: entry.lane,
          source: entry.source,
          truncated: entry.truncated,
        };
        if (entry.state === 'queued') {
          queued.push(base);
        } else {
          const key = fieldText(entry.strategy, MAX_FIELD_CHARS) || 'unknown';
          resolvedByStrategy.set(key, (resolvedByStrategy.get(key) ?? 0) + 1);
        }
      }
    }

    const listCapped = list.sessions.length >= GUIDANCE_LIST_MAX_JOBS;
    const lowerBound = unreadableFiles > 0 || listCapped;
    const cells = foldSessionGuidanceCells(queued, resolvedByStrategy, lowerBound)
      .filter((cell) => cell.messages >= SESSION_GUIDANCE_MIN_MESSAGES && cell.days.length >= SESSION_GUIDANCE_MIN_DAYS);
    const limit = Math.max(1, Math.min(opts.limit ?? SESSION_GUIDANCE_MAX_ITEMS, SESSION_GUIDANCE_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => cellItem(cell, repo, nowMs, listCapped));
  } catch {
    return [];
  }
}
