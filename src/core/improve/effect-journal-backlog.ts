/**
 * Tool-effect journal → self-improvement backlog items.
 *
 * ~/.ashlr/effect-journal/ is the attested ledger every effectful tool
 * call in a `run` writes (src/core/util/effect-journal.ts): the agent
 * loop calls prepareToolEffect before the tool executes — an
 * HMAC-attested 'prepared' record — then commitToolEffect with the
 * outcome digest, or releasePreparedToolEffect when the executor
 * throws or the commit is refused, which keeps the prepared evidence
 * and fails the task with "outcome is uncertain; operator
 * reconciliation is required" (src/core/run/agent-loop.ts). A killed
 * process strands the record the same way. 'resolved' records come
 * only from `phm recovery attest|abandon` (src/cli/recovery.ts) — an
 * interactive exact-id disposition — and 'committed' records are the
 * clean terminal state.
 *
 * The gap this feed covers: the journal's consumers are all
 * point-in-time. hasUnresolvedToolEffects (src/core/run/orchestrator.ts)
 * answers one scope's finalization question, `phm recovery list`
 * enumerates unresolved records for an operator who already suspects
 * a problem, and prepareToolEffect itself refuses new effects when
 * its scope read comes back degraded — so a damaged or growing
 * journal silently degrades every one of them with no surface that
 * trends the evidence. A stranded 'prepared' record is a tool call
 * whose real-world outcome was never attested; recurring strands, a
 * rising count of operator dispositions and per-record attestation
 * failures are exactly the self-improvement signal the backlog exists
 * to carry.
 *
 * effectJournalBacklogItems folds one bounded readEffectJournal read
 * into up to four priority-3 cells:
 *
 *   - unresolved: 'prepared'-phase records older than the staleness
 *     bound. A prepared record inside the bound may be an in-flight
 *     tool call; past it, the run that owned it has ended and the
 *     record waits on an operator who may never come.
 *   - unattested: 'resolved' records whose resolution is 'abandoned'
 *     or 'attested-no-effect' — effects an operator dispositioned
 *     because the normal commit path could not settle them.
 *     'attested-committed' resolutions are verified completions and
 *     do not count.
 *   - invalid: records the read itself rejected — attestation or
 *     structure failures are proven damage, and any invalid record
 *     forces sourceState 'degraded', which makes
 *     hasUnresolvedToolEffects answer conservatively and
 *     `phm recovery inspect` refuse as non-authoritative.
 *   - over-bound: the journal holds more records than the read
 *     window, so every consumer — this fold, `phm recovery list`,
 *     scope scans — sees only a prefix and every count is a lower
 *     bound.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. One readEffectJournal call through its public bounded
 *    API; the fold writes nothing, takes the journal's own read lock
 *    only as that API does, and touches no process or network. A
 *    'missing' journal (the run machinery never used on this install)
 *    yields no items — unknown stays unknown, never a guessed tally.
 *  - Degraded-without-proof stays silent. A degraded sourceState with
 *    zero invalid records and no limit breach can be a transient
 *    lock wait or a missing attestation key — environmental, not
 *    proven damage — so it emits nothing rather than claiming
 *    journal harm it cannot show.
 *  - Staleness is proven, not assumed: a 'prepared' record counts
 *    only when preparedAt parses and its age exceeds the bound;
 *    unparseable timestamps are counted separately and reported, and
 *    future timestamps (clock skew) are not stale.
 *  - The read is oldest-first: records sort by preparedAt ascending
 *    and the API returns the first `limit`, so a journal larger than
 *    the window hides its newest records — the over-bound cell says
 *    so and every count it leans on is stated as a lower bound.
 *  - No field content is emitted: tool names are the engine's own
 *    tool vocabulary (bounded, not user data), digests and hashes
 *    are never quoted, and counts are the only numbers.
 *  - Dedup is downstream: item ids embed a stable hash of the cell
 *    identity (cell + repo — never counts or timestamps), so a
 *    refresh re-derives the same id and appendUserBacklogItems adds
 *    only what is new.
 *  - Every emitted prompt keeps the evidence framing and the usual
 *    no-change escape when the journal has rolled forward clean.
 */
import { createHash } from 'node:crypto';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import {
  readEffectJournal,
  type EffectJournalReadResult,
  type EffectSafety,
} from '../util/effect-journal.js';

/** Items one call may emit; the cell space is four journal-health signals. */
export const EFFECT_JOURNAL_MAX_ITEMS = 4;
const EFFECT_JOURNAL_ITEM_HARD_MAX = 25;
/**
 * Bounded read window. The journal API accepts up to its own
 * MAX_RECORDS (25,000); this fold reads a smaller window so a future
 * bound change degrades the API honestly instead of tripping the
 * over-bound cell on an oversized request.
 */
export const EFFECT_JOURNAL_READ_LIMIT = 10_000;
/** Stale 'prepared' records a journal needs before the unresolved cell fires. */
export const EFFECT_JOURNAL_MIN_UNRESOLVED = 3;
/** Non-committed resolutions a journal needs before the unattested cell fires. */
export const EFFECT_JOURNAL_MIN_UNATTESTED = 3;
/**
 * Age past which a 'prepared' record can no longer be an in-flight
 * tool call: prepare → execute → commit happens inside one agent-loop
 * iteration, and no sanctioned tool runs for an hour.
 */
export const EFFECT_JOURNAL_STALE_MS = 60 * 60 * 1000;
/** The fleet's own repository label: the journal describes this install's run machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Tool names quoted per cell — the engine's vocabulary, bounded for prompt size. */
const TOP_TOOLS_MAX = 3;

export interface EffectJournalItemsOptions {
  /** Backlog target in owner/name form; the journal describes the fleet install only. */
  repo: string;
  /** Journal read override (default: readEffectJournal(EFFECT_JOURNAL_READ_LIMIT)). */
  readJournal?: () => EffectJournalReadResult;
  /** Clock override for staleness math (default: Date.now()). */
  now?: () => number;
  /** Most items one call emits (default EFFECT_JOURNAL_MAX_ITEMS, hard-capped). */
  limit?: number;
}

// ---------------------------------------------------------------------------
// Fold (pure — no I/O)
// ---------------------------------------------------------------------------

export interface EffectJournalFold {
  /** The read's own source state, carried through for prompt honesty. */
  sourceState: 'missing' | 'healthy' | 'degraded';
  /** Effective records the bounded read returned (one per effect). */
  total: number;
  byPhase: Record<'prepared' | 'committed' | 'resolved', number>;
  /** 'prepared' records whose preparedAt is older than the staleness bound. */
  stalePrepared: number;
  /** 'prepared' records whose preparedAt does not parse — age unknown, never counted stale. */
  unknownAgePrepared: number;
  /** Stale prepared records by safety class. */
  staleBySafety: Record<EffectSafety, number>;
  /** Most frequent tool names among stale prepared records, bounded. */
  staleTools: Array<{ tool: string; count: number }>;
  /** Oldest stale preparedAt observed, ISO string; null when none. */
  oldestStaleAt: string | null;
  /** 'resolved' records dispositioned 'abandoned' by an operator. */
  abandoned: number;
  /** 'resolved' records dispositioned 'attested-no-effect' by an operator. */
  noEffect: number;
  /** 'resolved' records dispositioned 'attested-committed' — verified completions. */
  committedResolutions: number;
  /** Records the read rejected on attestation or structure. */
  invalidRecords: number;
  /** The journal holds more records than the read window returned. */
  limitExceeded: boolean;
}

/**
 * Fold one journal read into per-signal tallies. Pure — the caller
 * supplies the read and the clock. Phase and safety values are already
 * validated by the journal's own strictRecord gate, so the union keys
 * index directly.
 */
export function foldEffectJournal(read: EffectJournalReadResult, nowMs: number): EffectJournalFold {
  const fold: EffectJournalFold = {
    sourceState: read.sourceState,
    total: read.records.length,
    byPhase: { prepared: 0, committed: 0, resolved: 0 },
    stalePrepared: 0,
    unknownAgePrepared: 0,
    staleBySafety: { append: 0, proposal: 0, write: 0, exec: 0 },
    staleTools: [],
    oldestStaleAt: null,
    abandoned: 0,
    noEffect: 0,
    committedResolutions: 0,
    invalidRecords: read.invalidRecords,
    limitExceeded: read.limitExceeded,
  };
  const toolCounts = new Map<string, number>();
  for (const record of read.records) {
    fold.byPhase[record.phase] += 1;
    if (record.phase === 'resolved') {
      if (record.resolution === 'abandoned') fold.abandoned += 1;
      else if (record.resolution === 'attested-no-effect') fold.noEffect += 1;
      else fold.committedResolutions += 1;
      continue;
    }
    if (record.phase !== 'prepared') continue;
    const preparedMs = Date.parse(record.preparedAt);
    if (!Number.isFinite(preparedMs)) {
      fold.unknownAgePrepared += 1;
      continue;
    }
    // Negative ages (future timestamps, clock skew) are not stale — the
    // record cannot be proven old.
    if (nowMs - preparedMs <= EFFECT_JOURNAL_STALE_MS) continue;
    fold.stalePrepared += 1;
    fold.staleBySafety[record.safety] += 1;
    toolCounts.set(record.toolName, (toolCounts.get(record.toolName) ?? 0) + 1);
    if (fold.oldestStaleAt === null || record.preparedAt < fold.oldestStaleAt) {
      fold.oldestStaleAt = record.preparedAt;
    }
  }
  fold.staleTools = [...toolCounts.entries()]
    .map(([tool, count]) => ({ tool, count }))
    .sort((a, b) => b.count - a.count || a.tool.localeCompare(b.tool))
    .slice(0, TOP_TOOLS_MAX);
  return fold;
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const NO_CHANGE = 'If the journal has rolled forward — the stranded records were dispositioned through `phm recovery`, the ambiguous effects belonged to failure paths since fixed, or the damage was a one-off torn write — the newest read holds fewer than the emit bar of the firing signal, report no-change and name the evidence.';

function safetyText(fold: EffectJournalFold): string {
  const order: EffectSafety[] = ['exec', 'write', 'append', 'proposal'];
  const parts = order
    .filter((s) => fold.staleBySafety[s] > 0)
    .map((s) => `${fold.staleBySafety[s]} ${s}`);
  return parts.length > 0 ? parts.join(', ') : 'none';
}

function toolsText(fold: EffectJournalFold): string {
  if (fold.staleTools.length === 0) return 'no tool names recorded';
  return fold.staleTools.map((t) => `${t.tool} (${t.count})`).join(', ');
}

function windowText(fold: EffectJournalFold): string {
  return fold.limitExceeded
    ? ' The journal exceeds the bounded read window, so these counts cover only the oldest slice — lower bounds, not the whole journal.'
    : '';
}

function journalEvidence(): string {
  return 'The evidence is ~/.ashlr/effect-journal/ — the attested tool-effect ledger src/core/util/effect-journal.ts keeps under the state root. prepareToolEffect writes the HMAC-attested \'prepared\' record before an effectful tool call runs in the agent loop (src/core/run/agent-loop.ts), commitToolEffect writes \'committed\' with the outcome digest after it returns, and releasePreparedToolEffect keeps the prepared evidence when the executor throws or the commit is refused — both failure paths fail the task with "outcome is uncertain; operator reconciliation is required" and leave the record stranded by design. hasUnresolvedToolEffects (src/core/run/orchestrator.ts) treats every non-committed record in a scope as unresolved and forces abandonExecutionAuthority instead of a clean generation finish; prepareToolEffect itself refuses new effects when its scope read comes back degraded. `phm recovery list` (src/cli/recovery.ts) is the only surface that enumerates stranded records and the only writer of \'resolved\' records. This feed is the first reader to fold the journal into the improvement backlog.';
}

function cellId(cell: string, repo: string): string {
  return `effect-journal-${cell}-${createHash('sha256').update(`effect-journal:${repo.trim().toLowerCase()}:${cell}`).digest('hex').slice(0, 16)}`;
}

function cellItem(cell: string, title: string, prompt: string, repo: string): CloudBacklogItem {
  return {
    id: cellId(cell, repo),
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt,
    area: `effect-journal-${cell}`,
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

function unresolvedPrompt(fold: EffectJournalFold): string {
  const inFlight = fold.byPhase.prepared - fold.stalePrepared - fold.unknownAgePrepared;
  return [
    `Phantom's tool-effect journal holds ${fold.stalePrepared} effect record(s) still in 'prepared' phase past the one-hour staleness bound — tool calls prepared under a run's effect authority that never committed or resolved — the self-improvement work this backlog exists for.`,
    '',
    `Every stranded record is a tool call whose real-world outcome was never attested: when its run finished, hasUnresolvedToolEffects forced abandonExecutionAuthority instead of a clean generation finish, and the record stays 'prepared' until an operator dispositions it with \`phm recovery attest|abandon\` — there is no automatic sweep. The bounded read saw ${fold.byPhase.prepared} prepared record(s) in total, ${Math.max(0, inFlight)} inside the staleness bound and possibly still in flight${fold.unknownAgePrepared > 0 ? `, ${fold.unknownAgePrepared} with unparseable timestamps whose age stays unknown` : ''}. The stale records break down by safety class as ${safetyText(fold)}; an unresolved 'exec' record is a command that may have run with its outcome permanently unknown. The most frequent stranded tools were ${toolsText(fold)}; the oldest stranded record dates to ${fold.oldestStaleAt ?? 'unknown'}.`,
    '',
    journalEvidence(),
    '',
    'Find why effectful tool calls keep stranding: check whether executor errors (tool timeouts, engine failures) or commitToolEffect refusals (attestation-key, durability or lock problems) dominate the stranded set — the safety breakdown and tool names point at which; whether the agent loop\'s uncertain-outcome path has a bounded retry or auto-disposition it lacks; and whether fleet runs need a non-interactive `phm recovery` path since the mutation surface requires a TTY exact-id confirmation. The effect journal, agent loop and this feed are this repository\'s own. Run the affected suite.',
    '',
    `If the journal has rolled forward — the stranded records were dispositioned through \`phm recovery\` or belonged to failure paths since fixed — the newest read holds fewer than ${EFFECT_JOURNAL_MIN_UNRESOLVED} stale prepared records, report no-change and name the evidence. ${NO_CHANGE}`,
    '',
    `Reproduce the fold by calling readEffectJournal(EFFECT_JOURNAL_READ_LIMIT) from src/core/util/effect-journal.ts and counting records whose phase is 'prepared' with a parseable preparedAt older than one hour; the writer contract is prepareToolEffect/commitToolEffect/releasePreparedToolEffect in the same module, the producer is the effectful-tool path in src/core/run/agent-loop.ts, and the gate is hasUnresolvedToolEffects in src/core/run/orchestrator.ts.${windowText(fold)}`,
  ].join('\n');
}

function unattestedPrompt(fold: EffectJournalFold): string {
  const nonCommitted = fold.abandoned + fold.noEffect;
  return [
    `Phantom's tool-effect journal records ${nonCommitted} effect(s) an operator dispositioned through \`phm recovery\` as uncertain — ${fold.abandoned} 'abandoned' (given up with the real-world outcome still unknown) and ${fold.noEffect} 'attested-no-effect' (verified nothing happened) — tool calls the normal commit path could not settle, the self-improvement work this backlog exists for.`,
    '',
    `Each disposition is a tool call the prepare → commit protocol failed to close: the record sat 'prepared' until an operator read it and chose a terminal resolution. The bounded read saw ${fold.byPhase.resolved} resolved record(s) in total — ${fold.committedResolutions} 'attested-committed' verified completions are not counted here. Recurring dispositions mean effectful tool calls keep ending in uncertainty at a rate the interactive recovery surface is absorbing one exact-id confirmation at a time.`,
    '',
    journalEvidence(),
    '',
    'Find why effects keep needing operator disposition: check whether the stranded prepared records behind these resolutions cluster on executor errors or commitToolEffect refusals (the unresolved cell names the same tools when it fires), whether the agent loop should auto-disposition provably-dead effects after a bound instead of waiting for a human, and whether `phm recovery` needs a batched or non-interactive path for fleet runs that can never reach a TTY. The effect journal, recovery CLI and this feed are this repository\'s own. Run the affected suite.',
    '',
    `If the journal has rolled forward — new effects commit cleanly and dispositions stop accumulating — the newest read holds fewer than ${EFFECT_JOURNAL_MIN_UNATTESTED} non-committed resolutions, report no-change and name the evidence. ${NO_CHANGE}`,
    '',
    `Reproduce the fold by calling readEffectJournal(EFFECT_JOURNAL_READ_LIMIT) from src/core/util/effect-journal.ts and counting phase 'resolved' records whose resolution is 'abandoned' or 'attested-no-effect'; the only writer of resolved records is resolvePreparedEffect via \`phm recovery attest|abandon\` in src/cli/recovery.ts.${windowText(fold)}`,
  ].join('\n');
}

function invalidPrompt(fold: EffectJournalFold): string {
  return [
    `Phantom's bounded effect-journal read counted ${fold.invalidRecords} invalid record(s) — files under ~/.ashlr/effect-journal/ that failed the attestation or structure gates every consumer applies — the self-improvement work this backlog exists for.`,
    '',
    `Every journal reader verifies each record's HMAC attestation and strict shape before trusting it, so an invalid record is proven damage — a torn write that bypassed the journal lock, an off-contract writer, a corrupt pack, or post-hoc tampering. Any invalid record forces sourceState 'degraded', which makes hasUnresolvedToolEffects answer conservatively unresolved for every scope it scans, makes \`phm recovery inspect\` refuse as non-authoritative, and makes prepareToolEffect refuse new effects for a degraded scope — one damaged record degrades every consumer's confidence in the whole journal.`,
    '',
    journalEvidence(),
    '',
    'Find why records are failing verification: list ~/.ashlr/effect-journal/ for entries that do not match the .effect-v1-/.terminal-v1-/.terminal-pack-v1- naming contract or whose attestation does not verify under the current provenance key; check whether a writer bypassed acquireLocalStoreLock, whether compactEffectJournal packed records a later read rejects, and whether the key under ~/.ashlr/foundry/ rotated or was replaced (a missing key degrades the whole read with zero invalid records — a different, silent shape this cell cannot see). The effect journal and this feed are this repository\'s own. Run the affected suite.',
    '',
    `If the damage was a one-off torn write the writer has since recovered from — the newest read counts zero invalid records — report no-change and name the evidence. ${NO_CHANGE}`,
    '',
    `Reproduce the fold by calling readEffectJournal(EFFECT_JOURNAL_READ_LIMIT) from src/core/util/effect-journal.ts and reading result.invalidRecords and result.sourceState; the verification gates are strictRecord/strictTerminalPack/recordAttestation in the same module.${windowText(fold)}`,
  ].join('\n');
}

function overBoundPrompt(fold: EffectJournalFold): string {
  return [
    `Phantom's tool-effect journal holds more records than the ${EFFECT_JOURNAL_READ_LIMIT}-record bounded read returns — every consumer sees only the oldest slice — the self-improvement work this backlog exists for.`,
    '',
    `readEffectJournal sorts records by preparedAt ascending and returns the first \`limit\`; limitExceeded means the journal is larger than the window, so this fold's tallies, \`phm recovery list\`'s own bounded view and any scope scan are lower bounds — newer stranded or invalid records can sit beyond the window unseen. The journal compacts terminal records into packs of ${'200'} entries (compactEffectJournal, triggered when loose terminals reach the pack bound), so sustained growth past the read bound means either effect volume outruns compaction or packed records are not being reclaimed.`,
    '',
    journalEvidence(),
    '',
    'Find why the journal outgrew its read window: check the count and age spread of records in ~/.ashlr/effect-journal/, whether compaction is running (pack-commit records versus loose .terminal-v1 files), whether some run is writing effectful tool calls far faster than usual (a loop bug), and whether readEffectJournal\'s oldest-first window is the right shape for consumers that need the newest records — a tail read may be the actual fix. The effect journal and this feed are this repository\'s own. Run the affected suite.',
    '',
    `If the journal has been compacted or pruned back under the window — the newest read reports limitExceeded false — report no-change and name the evidence. ${NO_CHANGE}`,
    '',
    `Reproduce the fold by calling readEffectJournal(EFFECT_JOURNAL_READ_LIMIT) from src/core/util/effect-journal.ts and reading result.limitExceeded; the window and sort order are in readEffectJournalUnlocked in the same module.${windowText(fold)}`,
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/** The repository name the fleet-repo gate matches: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

/**
 * Backlog items for the tool-effect journal's stranded, dispositioned,
 * invalid and over-bound evidence. Total: a missing journal, a failed
 * read or a degraded-without-proof state yields no items rather than
 * throwing into discovery.
 */
export async function effectJournalBacklogItems(opts: EffectJournalItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || !CLOUD_REPO_PATTERN.test(repo)) return [];
    // The journal describes this install's run machinery and carries
    // no repository column — like the sibling fleet-evidence feeds,
    // only the fleet's own repository inherits it.
    if (fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const read = opts.readJournal ?? (() => readEffectJournal(EFFECT_JOURNAL_READ_LIMIT));
    const result = read();
    // 'missing' means the run machinery never journaled an effect on
    // this install; a degraded read with no invalid records and no
    // limit breach is environmental (lock wait, key) — neither is
    // proven evidence, so both stay silent.
    if (result.sourceState === 'missing') return [];
    const fold = foldEffectJournal(result, (opts.now ?? Date.now)());
    const items: CloudBacklogItem[] = [];
    if (fold.stalePrepared >= EFFECT_JOURNAL_MIN_UNRESOLVED) {
      items.push(cellItem('unresolved', 'Phantom\'s effect journal holds tool effects stuck unresolved', unresolvedPrompt(fold), repo));
    }
    if (fold.abandoned + fold.noEffect >= EFFECT_JOURNAL_MIN_UNATTESTED) {
      items.push(cellItem('unattested', 'Phantom\'s effect journal accumulates operator-dispositioned uncertain effects', unattestedPrompt(fold), repo));
    }
    if (fold.invalidRecords >= 1) {
      items.push(cellItem('invalid', 'Phantom\'s effect journal read reports invalid records', invalidPrompt(fold), repo));
    }
    if (fold.limitExceeded) {
      items.push(cellItem('over-bound', 'Phantom\'s effect journal exceeds the bounded read window', overBoundPrompt(fold), repo));
    }
    const limit = Math.max(1, Math.min(opts.limit ?? EFFECT_JOURNAL_MAX_ITEMS, EFFECT_JOURNAL_ITEM_HARD_MAX));
    return items.slice(0, limit).slice(0, EFFECT_JOURNAL_ITEM_HARD_MAX);
  } catch {
    return [];
  }
}
