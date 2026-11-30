/**
 * Compressor outcome journal recurring signals → self-improvement backlog items.
 *
 * The context-compression machinery appends one outcome row per compression
 * event to <ashlr home>/compressor-outcomes.jsonl — the Ashlr state home
 * ($ASHLR_HOME when absolute, else ~/.ashlr), outside the fleet runs
 * directory. Each row records the acting agent, the compression tier that
 * ran (tier1_autoCompact … tier4_treeCompact), when it triggered, the
 * tokens it saved, its estimated cost impact and the query latency it
 * added. Until now nothing folded the journal at all: the only reader is
 * the web visibility projection's lifetime tokenSaved sum
 * (src/core/web/visibility.ts), a display surface, so the fleet's own
 * compression spend, tier mix and attribution gaps never became work.
 * compressorOutcomesBacklogItems carries the same evidence into
 * discoverBacklog, so `phm improve discover` and the scheduler's
 * autoDiscover queue it exactly like the empty-tag, capacity-history and
 * sibling feeds beside it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read through readLedgerTail's bounded
 *    no-follow tail — append-only telemetry that only grows, so a
 *    whole-file read would go blind ('too-large') once it outgrows the
 *    bound while every sibling consumer folds the newest window; nothing
 *    is written and no network is touched.
 *  - Healthy-only evidence bar. A missing, unreadable or non-file journal
 *    yields no items — an absent ledger is a clean empty source, not a
 *    failure to report. Rows that fail JSON.parse or the recorded shape
 *    count as corrupt lines; they never guess fields.
 *  - The window is the row's own triggeredAt inside the last
 *    COMPRESSOR_OUTCOME_WINDOW_DAYS days anchored at `now`. A clipped
 *    tail keeps every retained row — counts become lower bounds and the
 *    prompt says so — but share denominators only ever cover the
 *    retained window.
 *  - Only recurring recorded signals emit. Below
 *    COMPRESSOR_OUTCOME_MIN_ROWS valid in-window rows the source stays
 *    quiet: a handful of compressions is normal operation, not a pattern.
 *    Three kinds can emit, each at its own bar:
 *      · role-dominant — one compression tier accounts for at least half
 *        the window's rows, the signature that sessions are living in
 *        one regime (context collapse dominating means contexts keep
 *        exhausting before cheaper tiers can help).
 *      · agent-unattributed — at least half the window's rows record
 *        agent 'unknown' (or no usable agent string): the outcome
 *        journal cannot attribute compression cost/savings to an
 *        agent or model, an evidence gap the outcome-metrics lane
 *        exists to close.
 *      · corrupt-lines — enough retained lines fail the recorded shape
 *        that the writer/reader contract may have drifted.
 *  - The journal lives in the shared Ashlr state home, which companion
 *    tools also write; it describes this install's compression
 *    machinery, which is this repository's self-improvement surface.
 *    Items therefore emit only when the backlog target's repository name
 *    is 'phantom', the same last-segment rule the sibling sources apply.
 *  - Dedup is downstream. Item ids name the closed bucket — the signal
 *    kind, plus the dominant role for role-dominant so a tier shift
 *    mints a fresh id instead of being swallowed by the old one's
 *    dedup — never the counts, so a refresh re-derives the same id and
 *    appendUserBacklogItems adds only what is new.
 *  - Every emitted prompt keeps the evidence framing: counts are quoted
 *    only as recorded, roles and agents are ledger-validated safe
 *    strings, and the brief names the journal path and the usual
 *    no-change escape when the window no longer reproduces.
 */
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';

/** Items one call may emit; the closed signal set is three kinds. */
export const COMPRESSOR_OUTCOME_MAX_ITEMS = 4;
const COMPRESSOR_OUTCOME_ITEM_HARD_MAX = 12;
/** Window both the fold and the prompts anchor on, in days. */
export const COMPRESSOR_OUTCOME_WINDOW_DAYS = 30;
const COMPRESSOR_OUTCOME_WINDOW_MS = COMPRESSOR_OUTCOME_WINDOW_DAYS * 24 * 3_600_000;
/**
 * Valid in-window rows before any share can count as recurring — the
 * fleet's RECURRING convention applied to a volume bar: below it the
 * journal is too sparse for a share to mean anything.
 */
export const COMPRESSOR_OUTCOME_MIN_ROWS = 20;
/** A role or the 'unknown' agent bucket must cover at least this share of the window's valid rows. */
export const COMPRESSOR_OUTCOME_DOMINANT_SHARE = 0.5;
/** Retained lines failing the recorded shape before the contract-drift item emits. */
export const COMPRESSOR_OUTCOME_CORRUPT_MIN = 10;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** The fleet's own repository label: compression evidence is this install's machinery, never another target's. */
const FLEET_REPO = 'ashlrai/phantom';
/** Bounded tail read; the live journal is ~1.3 MB and append-only. */
const COMPRESSOR_OUTCOME_TAIL_BYTES = 4 * 1024 * 1024;

export interface CompressorOutcomeItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Journal path override (tests); default <ashlrHome>/compressor-outcomes.jsonl. */
  journalPath?: string;
  /** Home for the default journal path (default: os.homedir()); $ASHLR_HOME still wins when absolute. */
  homeDir?: string;
  /** Injected journal text (tests); skips the ledger read when set. */
  journalText?: string;
  /** Most items one call emits (default COMPRESSOR_OUTCOME_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/** One validated outcome row: when it triggered and the recorded agent, tier and measured fields. */
export interface CompressorOutcomeRow {
  agent: string;
  role: string;
  triggeredAtMs: number;
  tokensSaved: number;
  costImpactUsd: number;
  queryLatencyMs: number;
}

/** The window's fold: valid-row count, per-role and per-agent tallies, sums and the corrupt-line count. */
export interface CompressorOutcomeFold {
  /** Valid rows whose triggeredAt landed inside the window. */
  rows: number;
  /** Per-role counts over the valid rows (role string as recorded, 'unknown-role' never guessed). */
  roles: Map<string, number>;
  /** Per-agent counts over the valid rows ('unknown' and variants count under their recorded string). */
  agents: Map<string, number>;
  /** Window sums over valid rows — recorded figures only, never extrapolated. */
  tokensSaved: number;
  costImpactUsd: number;
  /** Retained lines that failed JSON.parse or the recorded row shape. */
  corrupt: number;
}

const isFiniteNonNeg = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

/**
 * Pure: parse one journal line into a validated row, or null when the
 * line is not JSON or fails the recorded shape. The writer's contract is
 * {agent, role, triggeredAt, tokensSaved, costImpactUsd, queryLatencyMs};
 * agent and role stay strings exactly as recorded — 'unknown' is a real
 * recorded value, never rewritten — and the three measures must be
 * finite non-negative numbers. triggeredAt must parse as a timestamp.
 */
export function parseCompressorOutcomeLine(line: string): CompressorOutcomeRow | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  const { agent, role, triggeredAt, tokensSaved, costImpactUsd, queryLatencyMs } = row;
  if (typeof agent !== 'string' || agent.trim() === '') return null;
  if (typeof role !== 'string' || role.trim() === '') return null;
  if (typeof triggeredAt !== 'string') return null;
  const triggeredAtMs = Date.parse(triggeredAt);
  if (!Number.isFinite(triggeredAtMs)) return null;
  if (!isFiniteNonNeg(tokensSaved) || !isFiniteNonNeg(costImpactUsd) || !isFiniteNonNeg(queryLatencyMs)) return null;
  return { agent: agent.trim(), role: role.trim(), triggeredAtMs, tokensSaved, costImpactUsd, queryLatencyMs };
}

/**
 * Pure: fold journal text into the window's tallies. Every non-blank
 * line is either a valid row (counted when its triggeredAt is inside the
 * window) or a corrupt line; rows older than the window are valid but
 * out of window and count toward neither bucket — the same treatment
 * sibling folds give stale receipts.
 */
export function foldCompressorOutcomes(text: string, nowMs: number): CompressorOutcomeFold {
  const windowStart = nowMs - COMPRESSOR_OUTCOME_WINDOW_MS;
  const fold: CompressorOutcomeFold = {
    rows: 0, roles: new Map(), agents: new Map(), tokensSaved: 0, costImpactUsd: 0, corrupt: 0,
  };
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    const row = parseCompressorOutcomeLine(line);
    if (row === null) { fold.corrupt++; continue; }
    if (row.triggeredAtMs < windowStart) continue;
    fold.rows++;
    fold.roles.set(row.role, (fold.roles.get(row.role) ?? 0) + 1);
    fold.agents.set(row.agent, (fold.agents.get(row.agent) ?? 0) + 1);
    fold.tokensSaved += row.tokensSaved;
    fold.costImpactUsd += row.costImpactUsd;
  }
  return fold;
}

/** The recorded agent bucket the attribution signal names; the writer stamps 'unknown' when it cannot attribute. */
const UNATTRIBUTED_AGENT = 'unknown';

/** The dominant recorded value of a tally map, or null when no value reaches the share bar. */
function dominantOf(tally: ReadonlyMap<string, number>, rows: number): string | null {
  let best: string | null = null;
  let bestCount = 0;
  for (const [key, count] of tally) {
    if (count > bestCount) { best = key; bestCount = count; }
  }
  return best !== null && bestCount >= rows * COMPRESSOR_OUTCOME_DOMINANT_SHARE ? best : null;
}

/** A ledger-validated safe id fragment: the recorded token restricted to the job-id alphabet. */
const safeToken = (value: string): string => value.replace(/[^A-Za-z0-9_-]+/g, '-').slice(0, 60) || 'unknown';

const NO_CHANGE = 'If the pattern no longer reproduces — the window drained, the writer started attributing agents, or the tier mix rebalanced — report no-change and name the evidence.';

function roleDominantPrompt(role: string, fold: CompressorOutcomeFold, clipped: boolean): string {
  const share = fold.rows > 0 ? Math.round(((fold.roles.get(role) ?? 0) / fold.rows) * 100) : 0;
  const tally = [...fold.roles.entries()].sort((a, b) => b[1] - a[1])
    .map(([r, n]) => `${r}=${n}`).join(', ');
  return [
    `Phantom's compressor outcome journal shows compression tier '${role}' dominating the last ${COMPRESSOR_OUTCOME_WINDOW_DAYS} days of recorded events — the self-improvement work this backlog exists for.`,
    '',
    `${fold.rows} valid outcome row(s) in the window${clipped ? ' (the journal tail was clipped; these counts cover only the retained window)' : ''}: ${tally}. '${role}' accounts for ${share}% of them; ${Math.round(fold.tokensSaved)} tokens saved and $${fold.costImpactUsd.toFixed(4)} recorded cost impact across the window.`,
    '',
    `The journal is <ashlr home>/compressor-outcomes.jsonl ($ASHLR_HOME when absolute, else ~/.ashlr), appended by the context-compression machinery per event with {agent, role, triggeredAt, tokensSaved, costImpactUsd, queryLatencyMs}; roles are the recorded tier names (tier1_autoCompact, tier2_snipCompact, tier3_contextCollapse, tier4_treeCompact and any the writer adds). Until this feed its only reader was the web visibility lifetime tokenSaved sum (src/core/web/visibility.ts) — a display projection, never a trend fold.`,
    '',
    `Investigate what '${role}' dominating means for this repository's machinery: whether session prompts or context budgets let contexts reach the collapse tier instead of cheaper compaction, whether dispatch should prefer shorter-context lanes when the tier mix skews aggressive, or whether the tier labels themselves need review. The journal is written outside this repository, so the fix may belong to a companion surface — if so, report that honestly rather than inventing a phantom-side change. ${NO_CHANGE}`,
  ].join('\n');
}

function agentUnattributedPrompt(unknownCount: number, fold: CompressorOutcomeFold, clipped: boolean): string {
  const share = fold.rows > 0 ? Math.round((unknownCount / fold.rows) * 100) : 0;
  const agents = [...fold.agents.entries()].sort((a, b) => b[1] - a[1])
    .slice(0, 8).map(([a, n]) => `${a}=${n}`).join(', ');
  return [
    `Phantom's compressor outcome journal records ${unknownCount} of ${fold.rows} in-window outcome rows with agent 'unknown' — the outcome-metrics evidence gap this backlog exists for.`,
    '',
    `${fold.rows} valid outcome row(s) in the ${COMPRESSOR_OUTCOME_WINDOW_DAYS}-day window${clipped ? ' (the journal tail was clipped; these counts cover only the retained window)' : ''}; agent='${UNATTRIBUTED_AGENT}' covers ${share}% of them. Recorded agent values present: ${agents || 'none'}. ${Math.round(fold.tokensSaved)} tokens saved and $${fold.costImpactUsd.toFixed(4)} recorded cost impact across the window cannot be attributed to an agent or model.`,
    '',
    `The journal is <ashlr home>/compressor-outcomes.jsonl ($ASHLR_HOME when absolute, else ~/.ashlr), appended by the context-compression machinery per event; the writer stamps agent 'unknown' when it cannot attribute the event. Until this feed its only reader was the web visibility lifetime tokenSaved sum (src/core/web/visibility.ts).`,
    '',
    `Outcome metrics that cannot name their agent or model cannot feed router weights, seat evidence or per-agent skill learning — the self-improvement loop's attribution chain breaks at this journal. Determine where the attribution should come from (the calling session's run ref, seat or engine identity at compression time) and whether the writer or a phantom-side projection can carry it; if the writer is a companion surface outside this repository, name that boundary in the report. ${NO_CHANGE}`,
  ].join('\n');
}

function corruptLinesPrompt(fold: CompressorOutcomeFold, clipped: boolean): string {
  return [
    `Phantom's compressor outcome journal has ${fold.corrupt} retained line(s) that fail the recorded {agent, role, triggeredAt, tokensSaved, costImpactUsd, queryLatencyMs} shape — possible writer/reader contract drift.`,
    '',
    `${fold.corrupt} corrupt line(s) among the retained tail${clipped ? ' (the journal tail was clipped; older lines were not inspected)' : ''}; ${fold.rows} valid in-window row(s) still folded.`,
    '',
    `The journal is <ashlr home>/compressor-outcomes.jsonl ($ASHLR_HOME when absolute, else ~/.ashlr). parseCompressorOutcomeLine in src/core/improve/compressor-outcomes-backlog.ts records the shape this feed accepts; the writer lives outside this repository.`,
    '',
    `Check whether the writer's row shape changed (a renamed or added field, a non-numeric measure, a different timestamp spelling) and whether this feed's parser — not the data — needs updating. If the lines are torn writes or an older schema the fold already tolerates, report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function compressorItem(kind: string, subject: string, repo: string, title: string, prompt: string): CloudBacklogItem {
  const suffix = subject === '' ? '' : `-${safeToken(subject)}`;
  return {
    id: `fleet-compressor-outcome-${kind}${suffix}`,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt,
    area: 'fleet-compressor-outcomes',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

interface Candidate {
  kind: string;
  subject: string;
  weight: number;
  item: CloudBacklogItem;
}

/**
 * Backlog items for the compressor outcome journal's recurring signals.
 * Total: any read or fold failure yields no items rather than throwing
 * into discovery.
 */
export async function compressorOutcomesBacklogItems(
  opts: CompressorOutcomeItemsOptions,
): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    const repoKey = repo.toLowerCase();
    if (repoKey !== FLEET_REPO && repoKey !== 'phantom') return [];
    if (!CLOUD_REPO_PATTERN.test(repo)) return [];
    const nowMs = (opts.now ?? new Date()).getTime();
    // Same resolution as ashlrHome() in src/core/cloud/store.ts — $ASHLR_HOME
    // when absolute, else ~/.ashlr — but through opts.homeDir so a test home
    // relocates the default spelling too.
    const home = opts.homeDir ?? homedir();
    const configured = process.env['ASHLR_HOME'];
    const ashlrDir = typeof configured === 'string' && configured.trim() !== '' && isAbsolute(configured)
      ? configured
      : join(home, '.ashlr');
    const journalPath = opts.journalPath ?? join(ashlrDir, 'compressor-outcomes.jsonl');
    const tail = opts.journalText !== undefined
      ? { state: 'read' as const, text: opts.journalText, truncated: false }
      : await readLedgerTail(journalPath, COMPRESSOR_OUTCOME_TAIL_BYTES);
    if (tail.state !== 'read') return [];
    const fold = foldCompressorOutcomes(tail.text, nowMs);
    if (fold.rows < COMPRESSOR_OUTCOME_MIN_ROWS) {
      // Below the volume bar no share means anything; the contract-drift
      // signal still stands on its own count.
      if (fold.corrupt < COMPRESSOR_OUTCOME_CORRUPT_MIN) return [];
    }
    const candidates: Candidate[] = [];
    const dominantRole = fold.rows >= COMPRESSOR_OUTCOME_MIN_ROWS ? dominantOf(fold.roles, fold.rows) : null;
    if (dominantRole !== null) {
      candidates.push({
        kind: 'role-dominant', subject: dominantRole, weight: fold.roles.get(dominantRole) ?? 0,
        item: compressorItem('role-dominant', dominantRole, repo,
          `Compressor tier '${dominantRole}' dominates recorded outcomes`,
          roleDominantPrompt(dominantRole, fold, tail.truncated)),
      });
    }
    const unknownCount = fold.agents.get(UNATTRIBUTED_AGENT) ?? 0;
    if (fold.rows >= COMPRESSOR_OUTCOME_MIN_ROWS && unknownCount >= fold.rows * COMPRESSOR_OUTCOME_DOMINANT_SHARE) {
      candidates.push({
        kind: 'agent-unattributed', subject: '', weight: unknownCount,
        item: compressorItem('agent-unattributed', '', repo,
          `Compressor outcomes mostly cannot name their agent`,
          agentUnattributedPrompt(unknownCount, fold, tail.truncated)),
      });
    }
    if (fold.corrupt >= COMPRESSOR_OUTCOME_CORRUPT_MIN) {
      candidates.push({
        kind: 'corrupt-lines', subject: '', weight: fold.corrupt,
        item: compressorItem('corrupt-lines', '', repo,
          `Compressor outcome journal has recurring unreadable lines`,
          corruptLinesPrompt(fold, tail.truncated)),
      });
    }
    candidates.sort((a, b) => b.weight - a.weight);
    const limit = Math.max(1, Math.min(opts.limit ?? COMPRESSOR_OUTCOME_MAX_ITEMS, COMPRESSOR_OUTCOME_ITEM_HARD_MAX));
    return candidates.slice(0, limit).map((c) => c.item);
  } catch {
    return [];
  }
}
