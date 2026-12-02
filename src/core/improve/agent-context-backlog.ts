/**
 * Agent-action ledger recurring context-pressure and retrieval-degradation
 * evidence → self-improvement backlog items.
 *
 * The same <ashlr>/agent-actions/<UTC-date>.jsonl journal the sibling
 * agent-actions and selection-blockers feeds read carries a second
 * evidence family this feed folds: runEventSummary.contextSummary —
 * the writer's metadata-only summary of the context each dispatched
 * run actually saw. recordAgentAction sanitizes it through
 * runEventSummary (src/core/learning/causal.ts) before it reaches the
 * journal: prompt assembly ratios (promptBudgetRatio,
 * contextWindowRatio), the retrieval block's hit/injection counts and
 * demand fields, and the compression block's truncated flag, dropped
 * layer names and droppedChars — never prompt text, paths, diffs or
 * outputs. Today the only producer is the M264 elite-context
 * injection: summarizeLocalContextBundle (src/core/run/local-context.ts)
 * renders the genome/repo-tree/memory bundle capped at
 * MAX_BUNDLE_CHARS (~2,400 chars) for local engines, records
 * compression.truncated when the bundle overflows, genome hit counts
 * under retrieval, and the rendered/cap ratio under prompt — and
 * sandboxed-engine's per-run telemetry (src/core/run/sandboxed-engine.ts)
 * carries it onto the 'sandboxed-engine:run' rows. The schema admits
 * the wider vocabulary (genome/playbook/repo-map/localize retrieval
 * sources, prompt-budget/playbook/reflection compression sources,
 * drop-layer/synthesize strategies, contextWindowRatio, cacheHit,
 * candidateHitRate, topScore) for producers that land later, and this
 * fold reads every field the contract bounds.
 *
 * Until now the only reader of these fields was the manual
 * `ashlr eval attention` report (src/core/eval/attention.ts) — a
 * point-in-time descriptive roll-up someone had to run and read,
 * never a recurrence fold, and its schemaVersion-1 gate skips the
 * token-evidence rows the writer marks version 2. The outcome fold
 * (agentActionsBacklogItems) reads only failed/unknown outcomes, so a
 * run that succeeded while its context was truncated, pressed to the
 * cap or retrieved nothing looked exactly like a healthy run — the
 * degradation was recorded on every row and surfaced nowhere. Learned
 * context that never reaches runs and context budgets that silently
 * clip are self-improvement machinery failing at its own job, so the
 * recurring cells are the lane's most direct evidence.
 *
 * agentContextBacklogItems carries the same journal into
 * discoverBacklog, so `phm improve discover` and the scheduler's
 * autoDiscover queue it exactly like the sibling audit, daemon-tick,
 * agent-diagnostics, agent-actions, selection-blockers and custody
 * feeds beside it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. Only date-named partitions inside the evidence window
 *    are read, each once through readLedgerTail's bounded no-follow
 *    tail; nothing is written and no lock, process or network is
 *    touched. A missing directory or an unreadable partition yields
 *    no items while the rest still fold — unknown stays unknown,
 *    never a guessed tally — and a truncated tail folds the retained
 *    rows with the prompts stating the counts as lower bounds.
 *  - Rows count only under the writer's contract: schemaVersion 1 or
 *    2, a parseable `ts`, actor/kind/outcome inside the writer's
 *    closed vocabularies, an `action` code matching the writer's
 *    ACTION_CODE_RE shape, a `summary` string, and reason/backend/
 *    source/tier/repo/durationMs validated as the writer bounds them
 *    (reason is canonicalized to a closed code or cooldown slug at
 *    write time but legacy partitions carry freer text, so it is
 *    treated as bounded untrusted text, never a vocabulary). Malformed
 *    lines are counted, never guessed. The contextSummary block is
 *    read leniently on top: a missing or mistyped block simply carries
 *    no context evidence — it never invalidates the row and never
 *    guesses a field the journal did not record.
 *  - Only recorded adverse signals are evidence, and only when the
 *    record itself proves them: compression.truncated === true;
 *    a non-empty droppedLayers list; a prompt or context-window ratio
 *    at or above CONTEXT_NEAR_CAP_RATIO on a row whose compression
 *    block recorded no truncation or dropped layers (the
 *    still-fitting-but-pressed band — an overflowing row already
 *    evidences the stronger signal and is not double-counted); a
 *    retrieval block whose hitCount is a recorded 0 against a
 *    positive requestedLimit, candidateCount or corpusEntries; and a
 *    retrieval block whose hitCount is positive while injectedHitCount
 *    is a recorded 0 — hits found but none injected. Every other row —
 *    healthy ratios, absent context blocks, outcomes of any kind — is
 *    context, never evidence. 'skipped', 'blocked' and lifecycle rows
 *    can still carry run telemetry, so outcome is validated for
 *    contract but never gates the fold: a truncated 'ok' run degraded
 *    exactly as much as a truncated 'failed' one.
 *  - Recurring means recorded across days at a rate that cannot be a
 *    transient burst: a cell emits only when its in-window records
 *    reach AGENT_CONTEXT_MIN_UNITS across AGENT_CONTEXT_MIN_DAYS
 *    distinct UTC days — the same bars the sibling feeds apply to
 *    this journal. The 14-day window matches the sibling convention
 *    for this high-volume stream and is anchored on the clock with
 *    the same future-skew allowance; a partition tail that dropped
 *    older rows still folds with lower-bound counts.
 *  - The evidence is this install's action ledger: rows span every
 *    repo the daemon touches but describe Phantom's own machinery,
 *    so items emit only when the backlog target's repository name is
 *    'phantom', the same last-segment rule the sibling fleet-evidence
 *    sources apply. Recorded `repo` fields are quoted as bounded
 *    samples inside prompts, never as item attribution.
 *  - Dedup is downstream. Item ids key on the cell — actor, kind,
 *    action, backend, source, tier, signal and detail — never the
 *    counts or timestamps, so a refresh re-derives the same ids and
 *    appendUserBacklogItems adds only what is new; a run whose context
 *    recovers simply stops re-adding.
 *  - Every emitted prompt keeps the evidence framing: counts are
 *    quoted only as recorded, journal strings are scrubbed, flattened
 *    and capped before they reach a prompt, and the brief carries the
 *    usual no-change escape when the window no longer reproduces.
 */
import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { ashlrHome, CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; the cell space is bounded by actions × signals × details. */
export const AGENT_CONTEXT_BACKLOG_MAX_ITEMS = 12;
const AGENT_CONTEXT_ITEM_HARD_MAX = 25;
/**
 * Evidence window: fourteen days — the same span the sibling
 * agent-action and selection-blockers feeds apply to this journal.
 */
export const AGENT_CONTEXT_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
/** Future-skew allowance on record timestamps, same convention the sibling folds tolerate. */
const AGENT_CONTEXT_FUTURE_SKEW_MS = 60_000;
/** In-window records a cell needs before its signal counts as recurring. */
export const AGENT_CONTEXT_MIN_UNITS = 3;
/** Distinct UTC days the records must span — recurring means recorded across days. */
export const AGENT_CONTEXT_MIN_DAYS = 2;
/**
 * Bounded tail per date partition — the same 4 MiB the sibling
 * agent-action feed reads; a larger partition folds its retained tail
 * as a stated lower bound.
 */
export const AGENT_CONTEXT_FILE_TAIL_BYTES = 4 * 1024 * 1024;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Journal-recorded strings are untrusted text; flatten, scrub and cap before use. */
const FIELD_MAX = 160;
/** Signal-detail qualifier cap (dropped-layer lists, compression sources). */
const DETAIL_MAX = 120;
/** Dropped-layer names quoted per cell detail, mirroring the writer's textList bound. */
const MAX_DETAIL_LAYERS = 8;
/** Distinct recorded repo samples quoted inside one prompt before the rest is summarized. */
const PROMPT_REPO_SAMPLES_MAX = 4;
/**
 * Prompt/context-window ratio at or above which a row whose compression
 * block recorded no loss counts as context-near-cap evidence: the
 * bundle or prompt assembly runs at ≥90% of its recorded cap every
 * time — the leading indicator of the truncation the stronger signal
 * catches after the fact. Ratios are recorded rounded to three
 * decimals in [0, 1].
 */
export const CONTEXT_NEAR_CAP_RATIO = 0.9;
/** The fleet's own repository label: context evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Date-partition file names the writer produces: one <UTC-day>.jsonl per day. */
const PARTITION_RE = /^\d{4}-\d{2}-\d{2}\.jsonl$/;
const DAY_MS = 24 * 60 * 60 * 1000;

// Local copies of the writer's closed vocabularies — the same precedent
// agent-actions-backlog and selection-blockers-backlog set. The sets are
// module-private in agent-action-ledger.ts, so they are mirrored here
// with their source; a writer-side addition makes in-window rows of the
// new value count as malformed (evidence under-counts, never invents).
const AGENT_ACTION_SCHEMA_VERSIONS = new Set([1, 2]);
const AGENT_ACTION_ACTORS = new Set([
  'daemon', 'agent', 'judge', 'verifier', 'merge', 'fleet', 'system',
]);
const AGENT_ACTION_KINDS = new Set([
  'tick', 'selection', 'route', 'dispatch', 'proposal', 'verification',
  'judge', 'merge', 'guard', 'maintenance', 'context-rollup', 'reflection',
]);
const AGENT_ACTION_OUTCOMES = new Set([
  'started', 'ok', 'skipped', 'blocked', 'failed', 'proposal-created',
  'no-proposal', 'verified', 'judged', 'merged', 'rejected', 'unknown',
]);
/** The writer's ENGINE_IDS (agent-action-ledger.ts): backends it will record. */
const AGENT_ACTION_BACKENDS = new Set([
  'builtin', 'local-coder', 'llama-server', 'ashlrcode', 'aw', 'claude',
  'codex', 'hermes', 'kimi', 'nim', 'opencode', 'meta-muse', 'grok',
]);
const AGENT_ACTION_TIERS = new Set(['local', 'mid', 'frontier']);
const AGENT_ACTION_SOURCES = new Set([
  'issue', 'todo', 'test', 'dep', 'doc', 'security', 'plugin', 'self',
  'lint', 'goal', 'hygiene', 'invent',
]);
/** The writer's ACTION_CODE_RE: lowercase machine codes, colon-namespaced. */
const ACTION_CODE_RE = /^[a-z0-9][a-z0-9:._-]{0,119}$/;
/** The writer's AgentActionOutcome vocabulary, mirrored for row typing. */
type AgentActionOutcome =
  | 'started' | 'ok' | 'skipped' | 'blocked' | 'failed' | 'proposal-created'
  | 'no-proposal' | 'verified' | 'judged' | 'merged' | 'rejected' | 'unknown';

/** The adverse context signals a row can evidence; each becomes its own cell family. */
export type AgentContextSignal =
  | 'context-truncated'
  | 'context-layers-dropped'
  | 'context-near-cap'
  | 'retrieval-empty'
  | 'retrieval-dropped';

export interface AgentContextItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Agent-actions directory override (default: <ashlrHome()>/agent-actions — agentActionsDir()'s own resolution); tests only. */
  agentActionsDirPath?: string;
  /** Most items one call emits (default AGENT_CONTEXT_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Evidence window in ms (default AGENT_CONTEXT_WINDOW_MS). */
  windowMs?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/**
 * The bounded slice of runEventSummary.contextSummary this fold consumes.
 * Every field is optional: the writer records only what the producer
 * measured, and an absent field stays absent — never a guessed zero.
 */
export interface AgentContextSummary {
  promptBudgetRatio?: number;
  contextWindowRatio?: number;
  truncated?: boolean;
  droppedLayers?: string[];
  droppedChars?: number;
  compressionSource?: string;
  retrievalSource?: string;
  hitCount?: number;
  injectedHitCount?: number;
  requestedLimit?: number;
  candidateCount?: number;
  corpusEntries?: number;
}

/** One validated agent-action row plus its parsed context summary (null when the row carried none usable). */
export interface AgentContextRow {
  atMs: number;
  utcDay: string;
  actor: string;
  kind: string;
  action: string;
  /** Validated for contract parity with the sibling feeds; never gates or keys a cell. */
  outcome: AgentActionOutcome;
  backend: string;
  source: string;
  tier: string;
  /** Recorded work-item repo when present; prompt sample context only, never cell identity. */
  repo: string;
  context: AgentContextSummary | null;
}

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const utcDayOf = (atMs: number): string => new Date(atMs).toISOString().slice(0, 10);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Journal-recorded strings are untrusted text; flatten runs of whitespace before use. */
function flatText(value: string): string {
  return value.replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim();
}

/** Bounded untrusted journal text: flatten, scrub, cap; empty becomes undefined. */
function boundedField(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = scrubSecrets(flatText(value)).slice(0, max);
  return text === '' ? undefined : text;
}

/** A recorded ratio: finite number clamped to the writer's [0, 1] contract. */
function boundedRatio(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return Math.max(0, Math.min(1, value));
}

/** A recorded count: finite non-negative number, else undefined — never a guessed zero. */
function boundedCount(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return value;
}

/**
 * Lenient contextSummary extraction: each sub-block is read only when it
 * is a record, and each field only when it carries the recorded type —
 * a mistyped field is absent evidence, never a malformed row and never
 * an invented value. Mirrors the bounds causal.ts's runContextSummary
 * applies at write time (ratios clamped to [0,1], counts non-negative,
 * strings scrubbed/flattened/capped, layer lists deduped and capped).
 */
function parseContextSummary(value: unknown): AgentContextSummary | null {
  if (!isRecord(value)) return null;
  const runEventSummary = value['runEventSummary'];
  if (!isRecord(runEventSummary)) return null;
  const contextSummary = runEventSummary['contextSummary'];
  if (!isRecord(contextSummary)) return null;

  const out: AgentContextSummary = {};

  const prompt = contextSummary['prompt'];
  if (isRecord(prompt)) {
    const promptBudgetRatio = boundedRatio(prompt['promptBudgetRatio']);
    if (promptBudgetRatio !== undefined) out.promptBudgetRatio = promptBudgetRatio;
    const contextWindowRatio = boundedRatio(prompt['contextWindowRatio']);
    if (contextWindowRatio !== undefined) out.contextWindowRatio = contextWindowRatio;
  }

  const compression = contextSummary['compression'];
  if (isRecord(compression)) {
    if (compression['truncated'] === true) out.truncated = true;
    else if (compression['truncated'] === false) out.truncated = false;
    const droppedChars = boundedCount(compression['droppedChars']);
    if (droppedChars !== undefined) out.droppedChars = droppedChars;
    const source = boundedField(compression['source'], 40);
    if (source !== undefined) out.compressionSource = source;
    const rawLayers = compression['droppedLayers'];
    if (Array.isArray(rawLayers)) {
      const layers: string[] = [];
      const seen = new Set<string>();
      for (const item of rawLayers) {
        const layer = boundedField(item, 40);
        if (layer === undefined || seen.has(layer)) continue;
        seen.add(layer);
        layers.push(layer);
        if (layers.length >= MAX_DETAIL_LAYERS) break;
      }
      if (layers.length > 0) out.droppedLayers = layers;
    }
  }

  const retrieval = contextSummary['retrieval'];
  if (isRecord(retrieval)) {
    const source = boundedField(retrieval['source'], 40);
    if (source !== undefined) out.retrievalSource = source;
    const hitCount = boundedCount(retrieval['hitCount']);
    if (hitCount !== undefined) out.hitCount = hitCount;
    const injectedHitCount = boundedCount(retrieval['injectedHitCount']);
    if (injectedHitCount !== undefined) out.injectedHitCount = injectedHitCount;
    const requestedLimit = boundedCount(retrieval['requestedLimit']);
    if (requestedLimit !== undefined) out.requestedLimit = requestedLimit;
    const candidateCount = boundedCount(retrieval['candidateCount']);
    if (candidateCount !== undefined) out.candidateCount = candidateCount;
    const corpusEntries = boundedCount(retrieval['corpusEntries']);
    if (corpusEntries !== undefined) out.corpusEntries = corpusEntries;
  }

  return out;
}

/**
 * Pure: validate one parsed journal line against the writer's event
 * contract — the fields this fold consumes plus the schema literal and
 * timestamp the window needs — then extract the bounded contextSummary
 * slice leniently. Anything off-contract — wrong schema, unparseable
 * ts, out-of-vocabulary actor/kind/outcome, a non-code action, a
 * non-string summary, or a mistyped optional field — is not an
 * agent-action row; a row whose contextSummary is absent or mistyped
 * is a valid row carrying no context evidence.
 */
export function parseAgentContextEntry(value: unknown): AgentContextRow | null {
  if (!isRecord(value)) return null;
  const schemaVersion = value['schemaVersion'];
  if (typeof schemaVersion !== 'number' || !AGENT_ACTION_SCHEMA_VERSIONS.has(schemaVersion)) return null;
  const ts = value['ts'];
  const atMs = typeof ts === 'string' ? Date.parse(ts) : NaN;
  if (!Number.isFinite(atMs)) return null;
  const actor = value['actor'];
  if (typeof actor !== 'string' || !AGENT_ACTION_ACTORS.has(actor)) return null;
  const kind = value['kind'];
  if (typeof kind !== 'string' || !AGENT_ACTION_KINDS.has(kind)) return null;
  const outcome = value['outcome'];
  if (typeof outcome !== 'string' || !AGENT_ACTION_OUTCOMES.has(outcome)) return null;
  const action = value['action'];
  if (typeof action !== 'string' || !ACTION_CODE_RE.test(action)) return null;
  const summary = value['summary'];
  if (typeof summary !== 'string') return null;

  // Optional consumed fields, each validated as the writer bounds it.
  const rawReason = value['reason'];
  if (rawReason !== undefined && rawReason !== null && typeof rawReason !== 'string') return null;
  let backend = '';
  const rawBackend = value['backend'];
  if (rawBackend !== undefined && rawBackend !== null) {
    if (typeof rawBackend !== 'string' || !AGENT_ACTION_BACKENDS.has(rawBackend)) return null;
    backend = rawBackend;
  }
  let source = '';
  const rawSource = value['source'];
  if (rawSource !== undefined && rawSource !== null) {
    if (typeof rawSource !== 'string' || !AGENT_ACTION_SOURCES.has(rawSource)) return null;
    source = rawSource;
  }
  let tier = '';
  const rawTier = value['tier'];
  if (rawTier !== undefined && rawTier !== null) {
    if (typeof rawTier !== 'string' || !AGENT_ACTION_TIERS.has(rawTier)) return null;
    tier = rawTier;
  }
  let repo = '';
  const rawRepo = value['repo'];
  if (rawRepo !== undefined && rawRepo !== null) {
    if (typeof rawRepo !== 'string') return null;
    repo = scrubSecrets(flatText(rawRepo)).slice(0, FIELD_MAX);
  }
  const rawDuration = value['durationMs'];
  if (rawDuration !== undefined && rawDuration !== null) {
    if (typeof rawDuration !== 'number' || !Number.isFinite(rawDuration) || rawDuration < 0) return null;
  }

  return {
    atMs,
    utcDay: utcDayOf(atMs),
    actor,
    kind,
    action,
    outcome: outcome as AgentActionOutcome,
    backend,
    source,
    tier,
    repo,
    context: parseContextSummary(value),
  };
}

/**
 * Pure: parse one partition's text into validated rows plus the count
 * of lines that were not on-contract entries — malformed JSON and
 * off-contract rows are counted, never guessed.
 */
export function parseAgentContextPartition(text: string): { rows: AgentContextRow[]; invalidRows: number } {
  const rows: AgentContextRow[] = [];
  let invalidRows = 0;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    let value: unknown;
    try {
      value = JSON.parse(trimmed);
    } catch {
      invalidRows += 1;
      continue;
    }
    const row = parseAgentContextEntry(value);
    if (row === null) { invalidRows += 1; continue; }
    rows.push(row);
  }
  return { rows, invalidRows };
}

/** One (signal, detail) evidence entry a row contributes; a row can evidence several signals at once. */
interface ContextEvidence {
  signal: AgentContextSignal;
  /** The signal's recorded qualifier (compression source, dropped layers, crossed ratios, retrieval source); '' when none was recorded. */
  detail: string;
}

/**
 * Pure: derive the adverse context signals one validated row records.
 * Each signal requires the journal's own proof — a boolean the writer
 * set, a non-empty recorded list, a ratio at the cap, a recorded zero
 * against recorded demand — and near-cap explicitly yields to the
 * stronger overflow signals so one overflowing row is not counted
 * twice across cells.
 */
export function contextEvidence(row: AgentContextRow): ContextEvidence[] {
  const context = row.context;
  if (context === null) return [];
  const out: ContextEvidence[] = [];

  const truncated = context.truncated === true;
  const layers = context.droppedLayers ?? [];
  const overflow = truncated || layers.length > 0;
  if (truncated) {
    out.push({ signal: 'context-truncated', detail: context.compressionSource ?? '' });
  }
  if (layers.length > 0) {
    const detail = layers.slice().sort().join(',').slice(0, DETAIL_MAX);
    out.push({ signal: 'context-layers-dropped', detail });
  }

  const budgetHit = context.promptBudgetRatio !== undefined && context.promptBudgetRatio >= CONTEXT_NEAR_CAP_RATIO;
  const windowHit = context.contextWindowRatio !== undefined && context.contextWindowRatio >= CONTEXT_NEAR_CAP_RATIO;
  if (!overflow && (budgetHit || windowHit)) {
    const fields = budgetHit && windowHit
      ? 'prompt-budget+context-window'
      : budgetHit ? 'prompt-budget' : 'context-window';
    out.push({ signal: 'context-near-cap', detail: fields });
  }

  const demand = (context.requestedLimit ?? 0) > 0 || (context.candidateCount ?? 0) > 0 || (context.corpusEntries ?? 0) > 0;
  if (context.hitCount === 0 && demand) {
    out.push({ signal: 'retrieval-empty', detail: context.retrievalSource ?? '' });
  }
  if (context.hitCount !== undefined && context.hitCount > 0 && context.injectedHitCount === 0) {
    out.push({ signal: 'retrieval-dropped', detail: context.retrievalSource ?? '' });
  }

  return out;
}

/** One evidence cell's recurring tally across the in-window rows. */
interface AgentContextCell {
  actor: string;
  kind: string;
  action: string;
  signal: AgentContextSignal;
  /** The signal's recorded qualifier, part of cell identity. */
  detail: string;
  backend: string;
  source: string;
  tier: string;
  /** Records carrying this cell inside the window. */
  units: number;
  /** Distinct UTC days those records fall on. */
  days: Set<string>;
  /** Distinct recorded work-item repos, capped at PROMPT_REPO_SAMPLES_MAX. */
  repos: string[];
  repoOverflow: boolean;
  /** context-near-cap: highest observed prompt/context-window ratio inside the cell. */
  maxRatio: number | null;
  /** context-truncated / context-layers-dropped: largest recorded droppedChars inside the cell. */
  maxDroppedChars: number | null;
  /** retrieval-* : largest recorded retrieval demand (corpus entries, candidates or requested limit) inside the cell. */
  maxRetrievalDemand: number | null;
  firstAtMs: number;
  lastAtMs: number;
}

/** Journal-recorded strings are untrusted text; flatten, scrub and cap before use. */
function fieldText(value: string, max = FIELD_MAX): string {
  return scrubSecrets(flatText(value)).slice(0, max);
}

function cellFor(cells: Map<string, AgentContextCell>, row: AgentContextRow, evidence: ContextEvidence): AgentContextCell {
  const key = JSON.stringify([row.actor, row.kind, row.action, row.backend, row.source, row.tier, evidence.signal, evidence.detail]);
  let cell = cells.get(key);
  if (cell === undefined) {
    cell = {
      actor: row.actor, kind: row.kind, action: row.action,
      signal: evidence.signal, detail: evidence.detail,
      backend: row.backend, source: row.source, tier: row.tier,
      units: 0, days: new Set(), repos: [], repoOverflow: false,
      maxRatio: null, maxDroppedChars: null, maxRetrievalDemand: null,
      firstAtMs: Infinity, lastAtMs: -Infinity,
    };
    cells.set(key, cell);
  }
  return cell;
}

function touch(cell: AgentContextCell, row: AgentContextRow): void {
  cell.units += 1;
  cell.days.add(row.utcDay);
  cell.firstAtMs = Math.min(cell.firstAtMs, row.atMs);
  cell.lastAtMs = Math.max(cell.lastAtMs, row.atMs);
  if (row.repo !== '' && !cell.repos.includes(row.repo)) {
    if (cell.repos.length >= PROMPT_REPO_SAMPLES_MAX) { cell.repoOverflow = true; }
    else { cell.repos.push(row.repo); }
  }
  const context = row.context;
  if (context === null) return;
  if (cell.signal === 'context-near-cap') {
    const ratios = [context.promptBudgetRatio, context.contextWindowRatio]
      .filter((r): r is number => r !== undefined);
    const peak = ratios.length > 0 ? Math.max(...ratios) : null;
    if (peak !== null && (cell.maxRatio === null || peak > cell.maxRatio)) cell.maxRatio = peak;
  } else if (cell.signal === 'context-truncated' || cell.signal === 'context-layers-dropped') {
    const dropped = context.droppedChars;
    if (dropped !== undefined && (cell.maxDroppedChars === null || dropped > cell.maxDroppedChars)) {
      cell.maxDroppedChars = dropped;
    }
  } else {
    const demand = Math.max(
      context.corpusEntries ?? 0,
      context.candidateCount ?? 0,
      context.requestedLimit ?? 0,
    );
    if (demand > 0 && (cell.maxRetrievalDemand === null || demand > cell.maxRetrievalDemand)) {
      cell.maxRetrievalDemand = demand;
    }
  }
}

/**
 * Pure: fold validated rows into per-cell tallies. Every in-window row
 * is counted as a record; only rows whose contextSummary records an
 * adverse signal contribute cells, and a row can feed several signal
 * cells at once — each is an independent degradation the run recorded.
 */
export function foldAgentContextEvidence(
  rows: readonly AgentContextRow[],
  opts: { nowMs: number; windowMs?: number },
): { cells: AgentContextCell[]; records: number; contextRows: number; outsideWindow: number } {
  const windowMs = opts.windowMs ?? AGENT_CONTEXT_WINDOW_MS;
  const windowStart = opts.nowMs - windowMs;
  const cells = new Map<string, AgentContextCell>();
  let inWindow = 0;
  let contextRows = 0;
  let outsideWindow = 0;
  for (const row of rows) {
    if (row.atMs < windowStart || row.atMs > opts.nowMs + AGENT_CONTEXT_FUTURE_SKEW_MS) {
      outsideWindow += 1;
      continue;
    }
    inWindow += 1;
    if (row.context !== null) contextRows += 1;
    for (const evidence of contextEvidence(row)) {
      touch(cellFor(cells, row, evidence), row);
    }
  }
  const recurring = [...cells.values()]
    .filter((cell) => cell.units >= AGENT_CONTEXT_MIN_UNITS && cell.days.size >= AGENT_CONTEXT_MIN_DAYS)
    .sort((a, b) => b.units - a.units || a.signal.localeCompare(b.signal) || a.action.localeCompare(b.action));
  return { cells: recurring, records: inWindow, contextRows, outsideWindow };
}

/** The evidence pointers every prompt shares; the journal, its writer, its producer and its existing readers are named so the session can reproduce the fold. */
const EVIDENCE = 'The evidence is <ashlr>/agent-actions/<UTC-date>.jsonl under the Phantom state directory ($ASHLR_HOME when absolute, else ~/.ashlr — agentActionsDir() in src/core/fleet/agent-action-ledger.ts) — one append-only partition per UTC day named for the row\'s own timestamp, never rotated or deleted. recordAgentAction appends one sanitized AgentActionEvent per fleet action; the rows this fold reads carry runEventSummary.contextSummary — the metadata-only prompt/retrieval/compression summary runEventSummary (src/core/learning/causal.ts) bounds before write — produced today by the M264 elite-context injection: summarizeLocalContextBundle and buildLocalContextBundle in src/core/run/local-context.ts render the genome/repo-tree/memory bundle capped at MAX_BUNDLE_CHARS for local engines, sandboxed-engine (src/core/run/sandboxed-engine.ts) carries the summary onto its \'sandboxed-engine:run\' rows, and the orchestrator (src/core/run/orchestrator.ts) propagates it through dispatch telemetry. Until this feed the fields\' only reader was the manual `ashlr eval attention` report (src/core/eval/attention.ts) — a point-in-time descriptive roll-up, never a recurrence fold.';

const NO_CHANGE = 'If the window has rolled forward, the records were a one-off burst the later rows recovered from, or the cause is owner-side or pinned ops machinery (credentials, billing, host resources, the installed schedules, the Security-reviewed files under contrib/mac and ~/.ashlr-runs/bin) — report no-change and name the evidence.';

function spanText(firstAtMs: number, lastAtMs: number): string {
  if (!Number.isFinite(firstAtMs) || !Number.isFinite(lastAtMs)) return '';
  const first = new Date(firstAtMs).toISOString();
  const last = new Date(lastAtMs).toISOString();
  return first === last ? ` Recorded ${first}.` : ` Recorded ${first} through ${last}.`;
}

function coverageNote(truncatedFiles: number, invalidRows: number, unreadableFiles: number, outsideWindow: number, contextRows: number, records: number): string {
  const notes: string[] = [];
  if (truncatedFiles > 0) notes.push(`${truncatedFiles} partition tail(s) dropped older rows, so every count is a lower bound`);
  if (unreadableFiles > 0) notes.push(`${unreadableFiles} partition(s) unreadable`);
  if (invalidRows > 0) notes.push(`${invalidRows} malformed or off-contract lines dropped`);
  if (outsideWindow > 0) notes.push(`${outsideWindow} rows outside the window not counted`);
  notes.push(`${contextRows} of ${records} in-window rows carried a context summary`);
  return notes.length === 0 ? '' : ` ${notes.join('; ')}.`;
}

function reposText(cell: AgentContextCell): string {
  if (cell.repos.length === 0) return 'no work-item repos were recorded on these rows';
  const joined = cell.repos.map((r) => `'${r}'`).join(', ');
  return cell.repoOverflow ? `recorded work-item repos include ${joined}, and more` : `recorded work-item repos: ${joined}`;
}

function cellCounts(cell: AgentContextCell): string {
  return `${cell.units} in-window records across ${cell.days.size} UTC days`;
}

function actionText(action: string): string {
  return fieldText(action, 80) || 'unknown';
}

/** The cell's recorded qualifiers, quoted exactly as the journal stored them. */
function qualifiersText(cell: AgentContextCell): string {
  const parts: string[] = [];
  if (cell.backend !== '') parts.push(`backend '${cell.backend}'`);
  if (cell.source !== '') parts.push(`source '${cell.source}'`);
  if (cell.tier !== '') parts.push(`tier '${cell.tier}'`);
  parts.push(`${cell.actor}:${cell.kind}`);
  return parts.join(', ');
}

function ratioText(value: number): string {
  return value.toFixed(3);
}

function droppedCharsText(cell: AgentContextCell): string {
  if (cell.maxDroppedChars === null) return '';
  return ` Largest recorded drop ${Math.round(cell.maxDroppedChars)} chars.`;
}

function ratioPeakText(cell: AgentContextCell): string {
  if (cell.maxRatio === null) return '';
  return ` Peak recorded ratio ${ratioText(cell.maxRatio)}.`;
}

function demandText(cell: AgentContextCell): string {
  if (cell.maxRetrievalDemand === null) return '';
  return ` Largest recorded retrieval demand ${Math.round(cell.maxRetrievalDemand)} (corpus entries, candidates or requested limit).`;
}

function truncatedPrompt(cell: AgentContextCell, truncatedFiles: number, invalidRows: number, unreadableFiles: number, outsideWindow: number, contextRows: number, records: number): string {
  const action = actionText(cell.action);
  const source = cell.detail === '' ? 'its recorded compression source' : `compression source '${fieldText(cell.detail, 40)}'`;
  return [
    `Phantom's agent-action ledger keeps recording '${action}' run-context truncation — ${cellCounts(cell)} inside the window (${qualifiersText(cell)}), the self-improvement work this backlog exists for.`,
    '',
    `runEventSummary.contextSummary.compression.truncated === true means the context bundle a dispatched run was given exceeded its recorded char cap and content was cut before the run saw it — recorded by ${source}. Today the producer is the M224/M264 elite-context injection: summarizeLocalContextBundle caps the genome/repo-tree/memory bundle at MAX_BUNDLE_CHARS (~2,400 chars) for local engines, so truncation means those sections systematically overflow and the tail — repo tree or memory, whichever renders last — is silently dropped on every affected run.${spanText(cell.firstAtMs, cell.lastAtMs)}${droppedCharsText(cell)} ${reposText(cell)}.${coverageNote(truncatedFiles, invalidRows, unreadableFiles, outsideWindow, contextRows, records)}`,
    '',
    EVIDENCE,
    '',
    `Find what the cap is cutting and why it keeps overflowing: read buildLocalContextBundle and summarizeLocalContextBundle in src/core/run/local-context.ts for section order and the MAX_BUNDLE_CHARS bound, check which sections the dropped tail belongs to (genome hits render first so a cut keeps them — the loss is repo-tree or memory context), and check whether the bundle inputs grew (more genome hits, a larger repo tree, longer memory) while the cap stayed fixed. If the fix is a bigger cap, slimmer sections or a different drop policy, implement it; if truncation is correct behavior for these runs — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function layersDroppedPrompt(cell: AgentContextCell, truncatedFiles: number, invalidRows: number, unreadableFiles: number, outsideWindow: number, contextRows: number, records: number): string {
  const action = actionText(cell.action);
  const layers = cell.detail === '' ? 'recorded layers' : `'${fieldText(cell.detail, DETAIL_MAX)}'`;
  return [
    `Phantom's agent-action ledger keeps recording '${action}' run-context layer drops — ${cellCounts(cell)} inside the window (${qualifiersText(cell)}), the self-improvement work this backlog exists for.`,
    '',
    `runEventSummary.contextSummary.compression.droppedLayers names the context layers a dispatched run's compression step dropped under budget pressure — recorded as ${layers}. Unlike truncation (a byte cap cutting the rendered tail), a dropped layer means a whole context section — base, tool, output, role or memory — was removed before the run saw it, so the agent ran without that layer's guidance entirely. Recurrence across days means the compression policy keeps sacrificing the same context.${spanText(cell.firstAtMs, cell.lastAtMs)}${droppedCharsText(cell)} ${reposText(cell)}.${coverageNote(truncatedFiles, invalidRows, unreadableFiles, outsideWindow, contextRows, records)}`,
    '',
    EVIDENCE,
    '',
    `Find which producer drops the layer and why it keeps firing: grep the compression source recorded on the rows (compression.source / compression.strategy in the contextSummary block — prompt-budget, playbook, local-context or reflection producers each own a policy) and read its drop-layer path; check whether the layer ordering starves a section the runs actually need, and whether the budget feeding it is mis-sized. If the drop policy or budget is wrong — fix it; if dropping that layer is correct for these runs — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function nearCapPrompt(cell: AgentContextCell, truncatedFiles: number, invalidRows: number, unreadableFiles: number, outsideWindow: number, contextRows: number, records: number): string {
  const action = actionText(cell.action);
  const fields = cell.detail === '' ? 'its recorded ratio' : `'${fieldText(cell.detail, DETAIL_MAX)}'`;
  return [
    `Phantom's agent-action ledger keeps recording '${action}' run context pressed against its cap — ${cellCounts(cell)} inside the window (${qualifiersText(cell)}), the self-improvement work this backlog exists for.`,
    '',
    `runEventSummary.contextSummary.prompt carries the assembled prompt's utilization ratios — promptBudgetRatio against the bundle's char cap and contextWindowRatio against the model's context window — and ${fields} sat at or above ${ratioText(CONTEXT_NEAR_CAP_RATIO)} on rows whose compression block recorded no truncation or dropped layers: the context fits, but only just, every time. That is the leading indicator of the truncation signal — the budget has no headroom, so any growth in genome hits, repo tree or memory tips the next runs into recorded loss.${spanText(cell.firstAtMs, cell.lastAtMs)}${ratioPeakText(cell)} ${reposText(cell)}.${coverageNote(truncatedFiles, invalidRows, unreadableFiles, outsideWindow, contextRows, records)}`,
    '',
    EVIDENCE,
    '',
    `Find what is consuming the headroom: for promptBudgetRatio read summarizeLocalContextBundle's renderedChars/MAX_BUNDLE_CHARS accounting in src/core/run/local-context.ts and which bundle sections dominate; for contextWindowRatio find the producer that records it (grep contextWindowRatio under src/) and check estimatedPromptTokens against the recorded window. If the pressure is legitimate growth the cap should absorb — raise the bound or slim the largest section; if a producer is double-counting context — fix the accounting. If the ratios are correct and the headroom is acceptable — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function retrievalEmptyPrompt(cell: AgentContextCell, truncatedFiles: number, invalidRows: number, unreadableFiles: number, outsideWindow: number, contextRows: number, records: number): string {
  const action = actionText(cell.action);
  const source = cell.detail === '' ? 'its recorded retrieval source' : `'${fieldText(cell.detail, 40)}'`;
  return [
    `Phantom's agent-action ledger keeps recording '${action}' retrieval misses — ${cellCounts(cell)} inside the window (${qualifiersText(cell)}), the self-improvement work this backlog exists for.`,
    '',
    `runEventSummary.contextSummary.retrieval.hitCount is a recorded 0 while the same block recorded a positive requestedLimit, candidateCount or corpusEntries — retrieval ran against a real request or corpus and found nothing, via ${source}. For the local-context producer that is genome recall (recall() in src/core/run/local-context.ts) returning zero hits for the run's goal: learned knowledge exists to be injected but the matcher keeps missing it, so runs dispatch without the genome context the self-improvement loop exists to supply. Recurrence across days means the retrieval path — corpus coverage, query construction or matching — systematically contributes nothing.${spanText(cell.firstAtMs, cell.lastAtMs)}${demandText(cell)} ${reposText(cell)}.${coverageNote(truncatedFiles, invalidRows, unreadableFiles, outsideWindow, contextRows, records)}`,
    '',
    EVIDENCE,
    '',
    `Find why retrieval keeps missing: identify the producer from the recorded retrieval.source (local-context → recall()/buildLocalContextBundle in src/core/run/local-context.ts; genome/playbook/repo-map/localize → their own retrieval paths under src/core/), check whether the corpus actually holds relevant entries for these goals (an empty or stale genome reads identically to a broken matcher — distinguish them), and check the query construction against what the corpus indexes. If the corpus is empty the fix is upstream (learned skills/genome not accumulating); if matching is broken — fix it; if zero hits is correct for these goals — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function retrievalDroppedPrompt(cell: AgentContextCell, truncatedFiles: number, invalidRows: number, unreadableFiles: number, outsideWindow: number, contextRows: number, records: number): string {
  const action = actionText(cell.action);
  const source = cell.detail === '' ? 'its recorded retrieval source' : `'${fieldText(cell.detail, 40)}'`;
  return [
    `Phantom's agent-action ledger keeps recording '${action}' retrieval hits dropped before injection — ${cellCounts(cell)} inside the window (${qualifiersText(cell)}), the self-improvement work this backlog exists for.`,
    '',
    `runEventSummary.contextSummary.retrieval recorded hitCount above zero while injectedHitCount is a recorded 0 — retrieval found candidates via ${source} but the injection step kept none of them, so the run saw no retrieved context despite hits existing. Recurrence across days means the injection budget or selection step systematically discards everything retrieval produces — the retrieval work is done and then thrown away.${spanText(cell.firstAtMs, cell.lastAtMs)}${demandText(cell)} ${reposText(cell)}.${coverageNote(truncatedFiles, invalidRows, unreadableFiles, outsideWindow, contextRows, records)}`,
    '',
    EVIDENCE,
    '',
    `Find where the hits die between retrieval and injection: read the producer named by the recorded retrieval.source and follow hitCount → injectedHitCount — the injection cap, score threshold or char budget that filters candidates before they reach the prompt. Check whether the threshold is mis-calibrated (dropping everything) or the budget is mis-sized (no room for any hit). If the filter is wrong — fix it; if dropping these hits is correct (irrelevant or over-budget) — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function cellPrompt(cell: AgentContextCell, truncatedFiles: number, invalidRows: number, unreadableFiles: number, outsideWindow: number, contextRows: number, records: number): string {
  switch (cell.signal) {
    case 'context-truncated': return truncatedPrompt(cell, truncatedFiles, invalidRows, unreadableFiles, outsideWindow, contextRows, records);
    case 'context-layers-dropped': return layersDroppedPrompt(cell, truncatedFiles, invalidRows, unreadableFiles, outsideWindow, contextRows, records);
    case 'context-near-cap': return nearCapPrompt(cell, truncatedFiles, invalidRows, unreadableFiles, outsideWindow, contextRows, records);
    case 'retrieval-empty': return retrievalEmptyPrompt(cell, truncatedFiles, invalidRows, unreadableFiles, outsideWindow, contextRows, records);
    case 'retrieval-dropped': return retrievalDroppedPrompt(cell, truncatedFiles, invalidRows, unreadableFiles, outsideWindow, contextRows, records);
  }
}

function cellTitle(cell: AgentContextCell): string {
  const action = actionText(cell.action);
  switch (cell.signal) {
    case 'context-truncated':
      return `Agent run context keeps truncating ('${action}')`;
    case 'context-layers-dropped': {
      const layers = cell.detail === '' ? 'context layers' : `'${fieldText(cell.detail, 60)}'`;
      return `Agent run context keeps dropping ${layers} ('${action}')`;
    }
    case 'context-near-cap':
      return `Agent run context keeps running near its recorded cap ('${action}')`;
    case 'retrieval-empty':
      return `Agent retrieval keeps recording zero hits ('${action}')`;
    case 'retrieval-dropped':
      return `Agent retrieval keeps dropping every hit before injection ('${action}')`;
  }
}

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

function agentContextItem(cell: AgentContextCell, repo: string, truncatedFiles: number, invalidRows: number, unreadableFiles: number, outsideWindow: number, contextRows: number, records: number): CloudBacklogItem {
  const key = JSON.stringify([cell.actor, cell.kind, cell.action, cell.backend, cell.source, cell.tier, cell.signal, cell.detail]);
  return {
    id: `agent-context-${sha(key)}`,
    title: cellTitle(cell).slice(0, MAX_TITLE_CHARS),
    prompt: cellPrompt(cell, truncatedFiles, invalidRows, unreadableFiles, outsideWindow, contextRows, records),
    area: 'agent-context',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the agent-action ledger's recurring context-pressure
 * and retrieval-degradation evidence. Total: any read or fold failure
 * yields no items rather than throwing into discovery.
 */
export async function agentContextBacklogItems(opts: AgentContextItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const dir = opts.agentActionsDirPath ?? join(ashlrHome(), 'agent-actions');
    if (typeof dir !== 'string' || dir === '') return [];
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowMs = opts.windowMs ?? AGENT_CONTEXT_WINDOW_MS;
    // Only partitions whose UTC-day name can hold in-window rows are
    // read: the window's first day minus one for the writer's
    // filename/row boundary skew, through tomorrow for the same.
    const earliestDay = utcDayOf(nowMs - windowMs - DAY_MS);
    const latestDay = utcDayOf(nowMs + DAY_MS);
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return [];
    }
    const files = names
      .filter((name) => PARTITION_RE.test(name))
      .map((name) => name.slice(0, 10))
      .filter((day) => day >= earliestDay && day <= latestDay)
      .sort()
      .reverse()
      .map((day) => join(dir, `${day}.jsonl`));
    if (files.length === 0) return [];

    const reads = await Promise.all(files.map((path) => readLedgerTail(path, AGENT_CONTEXT_FILE_TAIL_BYTES)));
    const rows: AgentContextRow[] = [];
    let invalidRows = 0;
    let truncatedFiles = 0;
    let unreadableFiles = 0;
    let readFiles = 0;
    for (const read of reads) {
      if (read.state !== 'read') {
        // A partition that vanished between readdir and open is a
        // non-event; anything else unreadable is stated, never guessed.
        if (read.state !== 'missing') unreadableFiles += 1;
        continue;
      }
      readFiles += 1;
      if (read.truncated) truncatedFiles += 1;
      const parsed = parseAgentContextPartition(read.text);
      rows.push(...parsed.rows);
      invalidRows += parsed.invalidRows;
    }
    if (readFiles === 0) return [];

    const folded = foldAgentContextEvidence(rows, { nowMs, windowMs });
    const items: CloudBacklogItem[] = [];
    for (const cell of folded.cells) {
      items.push(agentContextItem(cell, repo, truncatedFiles, invalidRows, unreadableFiles, folded.outsideWindow, folded.contextRows, folded.records));
    }
    const limit = Math.max(1, Math.min(opts.limit ?? AGENT_CONTEXT_BACKLOG_MAX_ITEMS, AGENT_CONTEXT_ITEM_HARD_MAX));
    return items.slice(0, limit);
  } catch {
    return [];
  }
}
