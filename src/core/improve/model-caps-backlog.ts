/**
 * Model usage-cap ledger → self-improvement backlog items.
 *
 * <runs>/metrics/model-caps.json is the fleet's per-model usage-cap
 * ledger (MODEL_CAPS_SCHEMA 'model-caps.v1', src/core/fleet/model-caps.ts).
 * A worker log that reports a model-specific limit ("You've reached your
 * Fable limit") is classified by detectModelCap/capFromLog and recorded
 * through recordCapFromLog as one mark per lane × model —
 * {model, capped_at, source:'worker-log', lane, reset_at} — and
 * recordModelSuccess clears a mark on the first later success for that
 * model. A mark ends at its reset_at or at that success, whichever comes
 * first. The readers are readLiveCaps (phm pools and GET /api/app/pools
 * list cappedModels), the module's pickModel lane-chain selection over
 * LANE_MODEL_CHAINS (a capped model is skipped with its reason, and a
 * chain whose every model is capped yields no pick), and the routing
 * context's cappedModels set.
 *
 * readModelCaps reads the document leniently: JSON.parse, then
 * parsed?.caps must be an array, then each entry survives only when it
 * is an object whose model is a SAFE string, whose lane is any string,
 * and whose capped_at parses to a finite time — the schema field, the
 * source label and reset_at are never validated. A missing file reads
 * as the empty ledger (ENOENT → []), but every other failure —
 * unparseable JSON, a non-object document, a non-array caps section, a
 * read error — returns null, which readLiveCaps and the pools view
 * render as the same empty set: every recorded mark silently drops and
 * the router stops honoring caps (cap enforcement fails OPEN), while
 * recordCapFromLog refuses to overwrite the damaged file so the ledger
 * cannot heal itself. Entries that fail the per-entry filter are
 * dropped on every read with no count anywhere.
 *
 * Three degraded states never became backlog items:
 *
 *  - Off-contract state. The unreadable document above, plus entries
 *    the sanctioned reader silently discards — the same foreign-write
 *    or torn-write damage class the sibling state folds count.
 *  - Indefinite benches. A live mark with no parseable reset_at can
 *    only clear through a later success on that model — the very
 *    launches the cap exists to prevent once consumers honor it — so
 *    an indefinite mark older than the freshness bound is a seat the
 *    fleet may have benched permanently.
 *  - Exhausted lane chains. When every model in a LANE_MODEL_CHAINS
 *    lane × tier chain holds a live mark, pickModel has no model to
 *    return for that tier — the lane silently cannot serve it.
 *
 * modelCapsBacklogItems carries all three into discoverBacklog, so
 * `phm improve discover` and the scheduler's autoDiscover queue them
 * like the sibling fleet-evidence sources.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. One bounded file read (lstatSync + readFileSync capped
 *    at MODEL_CAPS_STATE_MAX_BYTES — the writer bounds nothing, so the
 *    bound is this fold's own and stated as such), no lock, no writes,
 *    no network, no git, no ledger access. A missing file (no producer
 *    has recorded a mark here) yields no items.
 *  - Liveness mirrors the reader's own rule. A mark counts as live
 *    exactly when activeCaps keeps it with an empty lastSuccess map —
 *    no usable reset_at or a reset still ahead — because the
 *    lastSuccess clearing the real readers apply is caller-supplied
 *    and never recorded in the file. The fold states that bound in
 *    every prompt rather than guessing at successes.
 *  - Fleet machinery only. The ledger describes this install's model
 *    seats and the fix — the mark producers, the lane chains, the
 *    routing context — lives in this repository, so items emit only
 *    when the backlog target's repository name is 'phantom', the same
 *    last-segment rule the sibling machinery feeds apply.
 *  - Dedup is downstream. The unreadable id is fixed and each evidence
 *    id hashes only the record's identity — lane|model for a mark,
 *    lane|tier for a chain — never counts, reasons or timestamps, so
 *    a refresh re-derives the same ids while the condition holds, a
 *    recovered seat simply stops re-adding, and a re-cap after
 *    recovery refreshes the same item's evidence stamp rather than
 *    spawning a twin.
 *  - Every emitted prompt keeps the evidence framing: recorded fields
 *    are quoted only as the writer stored them (re-scrubbed and
 *    capped here), the file's own bounds are stated, and the brief
 *    names the store, the writers, the readers and the usual
 *    no-change escape.
 */
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import {
  activeCaps,
  LANE_MODEL_CHAINS,
  modelCapsPath,
  type ModelCap,
} from '../fleet/model-caps.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; the cell space is bounded marks plus bounded chain cells plus one unreadable cell. */
export const MODEL_CAPS_BACKLOG_MAX_ITEMS = 8;
const MODEL_CAPS_ITEM_HARD_MAX = 25;
/**
 * Record-file read cap. The writer (writeModelCaps) bounds nothing —
 * the ledger's legitimate size is tens of ~150-byte marks, so 4 MiB is
 * far past any real document; a larger file is foreign or torn. The
 * bound is this fold's own, stated as such in the unreadable reason.
 */
export const MODEL_CAPS_STATE_MAX_BYTES = 4 * 1024 * 1024;
/**
 * Freshness bound on an indefinite mark (live cap with no parseable
 * reset_at). Usage windows reset within hours to days; a no-reset
 * mark older than 24 hours has already benched the seat through a
 * full daily cycle with no recorded expiry — recent recorded
 * evidence, matching the sibling feeds' one-day convention.
 */
export const MODEL_CAPS_INDEFINITE_STALE_MS = 24 * 60 * 60_000;
/**
 * A live mark whose reset_at parses more than this far out benches the
 * seat for days — beyond the hourly/daily windows ordinary caps
 * carry — so it earns the extended cell rather than staying silent.
 */
export const MODEL_CAPS_EXTENDED_RESET_MS = 72 * 60 * 60_000;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Recorded lane strings quoted inside prompts, after a defensive re-scrub (the reader never bounds lane length). */
const MAX_LANE_CHARS = 120;
/** The fleet's own repository label: cap state is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
// Writer-side shapes mirrored from model-caps.ts so the fold parses
// exactly the entries the sanctioned reader would keep.
const MODEL_SAFE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

// ---------------------------------------------------------------------------
// Record contract (mirrors readModelCaps in src/core/fleet/model-caps.ts —
// the sanctioned reader's acceptance, plus damage accounting it discards)
// ---------------------------------------------------------------------------

/** The fields of a model-caps.v1 document this fold reads. */
export interface ModelCapsDoc {
  caps: ModelCap[];
  /** Entries the sanctioned reader would silently drop (contract failures). */
  malformed: number;
}

/** One state-file read verdict. */
export type ModelCapsRead =
  | { state: 'missing' }
  | { state: 'unreadable'; reason: string }
  | { state: 'read'; doc: ModelCapsDoc };

/** The reader's own timestamp coercion: truthy values go through Date.parse, the rest are NaN. */
function stamp(value: unknown): number {
  return value ? Date.parse(value as string) : NaN;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Parse one model-caps.v1 document the way readModelCaps accepts it —
 * any JSON whose `caps` member is an array, keeping only entries that
 * are objects with a SAFE model string, any string lane and a finite
 * capped_at — while counting the damage the lenient reader discards:
 * every array entry that fails the per-entry filter. Returns null only
 * when the document-level contract fails (unparseable JSON or no caps
 * array), which is exactly where readModelCaps returns null.
 */
export function parseModelCaps(text: string): ModelCapsDoc | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  const list = isPlainObject(raw) ? raw['caps'] : undefined;
  if (!Array.isArray(list)) return null;
  const caps: ModelCap[] = [];
  let malformed = 0;
  for (const entry of list) {
    if (!isPlainObject(entry)) {
      malformed += 1;
      continue;
    }
    const model = entry['model'];
    const lane = entry['lane'];
    const cappedAt = entry['capped_at'];
    if (typeof model !== 'string' || !MODEL_SAFE.test(model) ||
        typeof lane !== 'string' || !Number.isFinite(stamp(cappedAt))) {
      malformed += 1;
      continue;
    }
    caps.push(entry as unknown as ModelCap);
  }
  return { caps, malformed };
}

/**
 * Bounded read of the model-caps ledger: lstat + size check +
 * readFileSync capped at MODEL_CAPS_STATE_MAX_BYTES. ENOENT and
 * ENOTDIR read as 'missing' (no producer has recorded a mark here);
 * symlinks, non-regular files, oversized records, read failures,
 * invalid JSON and off-contract documents read 'unreadable' — the
 * same states where readModelCaps returns null and every consumer
 * renders the empty ledger.
 */
export function readModelCapsLedger(stateFile?: string, runsDir?: string): ModelCapsRead {
  const path = stateFile ?? modelCapsPath(runsDir ?? defaultRunsDir());
  let text: string;
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return { state: 'unreadable', reason: 'not a regular file' };
    }
    if (stat.size > MODEL_CAPS_STATE_MAX_BYTES) {
      return { state: 'unreadable', reason: `record exceeds the ${MODEL_CAPS_STATE_MAX_BYTES}-byte read bound` };
    }
    text = readFileSync(path, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { state: 'missing' };
    return { state: 'unreadable', reason: `cannot read: ${(error as Error).message}`.slice(0, 200) };
  }
  const doc = parseModelCaps(text);
  if (doc === null) {
    return { state: 'unreadable', reason: 'fails the model-caps.v1 contract (not valid JSON, or caps is not an array)' };
  }
  return { state: 'read', doc };
}

/** <home>/.ashlr-runs — the runsRoot() fallback, kept local so the default path needs no metrics import. */
function defaultRunsDir(home: string = homedir()): string {
  const envRuns = process.env['ASHLR_RUNS_DIR'];
  return envRuns !== undefined && envRuns.startsWith('/') ? envRuns : join(home, '.ashlr-runs');
}

// ---------------------------------------------------------------------------
// Fold (pure — the caller supplies the read and the clock)
// ---------------------------------------------------------------------------

export type ModelCapsCell =
  | { kind: 'unreadable'; reason: string }
  | { kind: 'chain-exhausted'; lane: string; tier: string; models: string[] }
  | { kind: 'indefinite'; cap: ModelCap; ageMs: number }
  | { kind: 'extended'; cap: ModelCap; resetInMs: number };

type ChainCell = Extract<ModelCapsCell, { kind: 'chain-exhausted' }>;
type MarkCell = Extract<ModelCapsCell, { kind: 'indefinite' | 'extended' }>;

/**
 * Fold one ledger read into its degraded cells. 'missing' is measured
 * absence (no producer has recorded a mark) and yields nothing;
 * 'unreadable' is the file's own damage — a failed document contract
 * or entries the sanctioned reader drops. A 'read' document emits one
 * unreadable cell when it holds dropped entries, one chain-exhausted
 * cell per LANE_MODEL_CHAINS lane × tier whose every model holds a
 * live mark, one indefinite cell per live mark with no parseable
 * reset_at older than the freshness bound, and one extended cell per
 * live mark whose reset sits beyond the extended bound.
 */
export function foldModelCapsCells(read: ModelCapsRead, opts: { nowMs?: number } = {}): ModelCapsCell[] {
  const nowMs = opts.nowMs ?? Date.now();
  if (read.state === 'unreadable') {
    return [{ kind: 'unreadable', reason: read.reason }];
  }
  if (read.state !== 'read') return [];
  const { doc } = read;
  const cells: ModelCapsCell[] = [];
  if (doc.malformed > 0) {
    cells.push({
      kind: 'unreadable',
      reason: `${doc.malformed} entr${doc.malformed === 1 ? 'y' : 'ies'} fail the per-entry contract readModelCaps applies`,
    });
  }
  // Liveness is the reader's own rule minus the caller-supplied
  // lastSuccess map the file never records: a mark is live while no
  // usable reset_at has passed.
  const live = activeCaps(doc.caps, nowMs);
  const markKey = (cap: ModelCap): string => JSON.stringify([cap.lane, cap.model]);
  const liveKeys = new Set(live.map(markKey));
  const indefinite: MarkCell[] = [];
  const extended: MarkCell[] = [];
  for (const cap of live) {
    const resetMs = stamp(cap.reset_at);
    const cappedMs = stamp(cap.capped_at);
    if (!Number.isFinite(resetMs)) {
      const ageMs = nowMs - cappedMs;
      if (ageMs > MODEL_CAPS_INDEFINITE_STALE_MS) {
        indefinite.push({ kind: 'indefinite', cap, ageMs });
      }
      continue;
    }
    const resetInMs = resetMs - nowMs;
    if (resetInMs > MODEL_CAPS_EXTENDED_RESET_MS) {
      extended.push({ kind: 'extended', cap, resetInMs });
    }
  }
  const chains: ChainCell[] = [];
  for (const [lane, tiers] of Object.entries(LANE_MODEL_CHAINS)) {
    for (const [tier, models] of Object.entries(tiers)) {
      if (models.every((model) => liveKeys.has(JSON.stringify([lane, model])))) {
        chains.push({ kind: 'chain-exhausted', lane, tier, models: [...models] });
      }
    }
  }
  chains.sort((a, b) => `${a.lane}|${a.tier}`.localeCompare(`${b.lane}|${b.tier}`));
  const byMark = (a: MarkCell, b: MarkCell): number => markKey(a.cap).localeCompare(markKey(b.cap));
  indefinite.sort(byMark);
  extended.sort(byMark);
  cells.push(...chains, ...indefinite, ...extended);
  return cells;
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is <runs>/metrics/model-caps.json — $ASHLR_RUNS_DIR when absolute, else ~/.ashlr-runs — one model-caps.v1 document {schema, caps[{model, capped_at, source, lane, reset_at}]} rewritten atomically by writeModelCaps in src/core/fleet/model-caps.ts. The marks come from worker-log model-limit detections: detectModelCap/capFromLog classify a finished worker\'s log for a model-specific cap ("You\'ve reached your Fable limit") with an optional parsed reset time, recordCapFromLog adds or replaces the lane × model mark, and recordModelSuccess clears it on the first later success for that model. A mark ends at its reset_at or at that success, whichever comes first. The readers are readLiveCaps — which feeds `phm pools` and GET /api/app/pools as cappedModels — the module\'s pickModel lane-chain selection over LANE_MODEL_CHAINS (a capped model is skipped with its reason; a chain whose every model is capped yields no pick), and the routing context\'s cappedModels set. readModelCaps accepts any JSON whose caps member is an array and keeps only entries with a SAFE model string, any string lane and a finite capped_at — the schema, source and reset_at fields are never validated — while a missing file reads as the empty ledger and every other failure returns null, which every consumer renders as the same empty set: cap enforcement fails OPEN and recordCapFromLog refuses to overwrite the damaged file. Until this feed nothing in the improvement loop read the ledger at all: `phm pools` renders the marks point-in-time and the router honors them at selection time, but an unreadable ledger, an indefinite bench or an exhausted lane chain never became work.';

const NO_CHANGE = 'If the state has rolled forward — every recorded mark\'s reset_at has passed or a later success cleared it, the offending file was repaired or removed, the lane chains changed so no tier is fully capped, or no producer has recorded a mark (the file stays absent — measured absence, not damage) — the newest read holds none of the firing signals, report no-change and name the evidence.';

function ageText(ageMs: number): string {
  const minutes = Math.max(0, Math.round(ageMs / 60_000));
  if (minutes < 1) return 'under a minute';
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'}`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours < 48) return rest === 0 ? `${hours} hour${hours === 1 ? '' : 's'}` : `${hours}h ${rest}m`;
  const days = Math.floor(hours / 24);
  const hoursRest = hours % 24;
  return hoursRest === 0 ? `${days} day${days === 1 ? '' : 's'}` : `${days}d ${hoursRest}h`;
}

function fieldText(value: unknown, max = MAX_LANE_CHARS): string {
  if (typeof value !== 'string') return 'unrecorded';
  const trimmed = value.trim();
  if (trimmed === '') return 'unrecorded';
  return scrubSecrets(trimmed).slice(0, max);
}

function stampText(value: unknown): string {
  const at = stamp(value);
  return Number.isFinite(at) ? new Date(at).toISOString() : 'no parseable timestamp';
}

function unreadablePrompt(cell: Extract<ModelCapsCell, { kind: 'unreadable' }>): string {
  return [
    'Phantom\'s model usage-cap ledger cannot be read as a model-caps.v1 document, so the fleet\'s per-model cap marks are running blind — the self-improvement work this backlog exists for.',
    '',
    `The model-caps read under <runs>/metrics/model-caps.json failed: ${cell.reason}.`,
    '',
    'readModelCaps treats a missing file as the empty ledger but returns null for every other failure, and readLiveCaps renders null as the same empty set — so every recorded model cap silently drops and the router stops honoring them (cap enforcement fails OPEN), while recordCapFromLog refuses to overwrite the damaged file so the ledger cannot heal itself until a human repairs it. Entries the per-entry filter drops are discarded on every read with no count anywhere. The file is rewritten atomically on each recorded mark, so damage points at a torn write, a foreign writer, or post-hoc corruption. Find what wrote or truncated the file (a foreign process, a disk-level fault, a restore that clobbered the runs dir), confirm the directory and file modes, and let the next mark rewrite a clean document — or remove the file if the ledger was meant to stay absent. If the model-cap machinery was deliberately retired, report no-change and name the evidence. ' + NO_CHANGE,
    '',
    EVIDENCE,
  ].join('\n');
}

function chainPrompt(cell: Extract<ModelCapsCell, { kind: 'chain-exhausted' }>): string {
  const chain = cell.models.join(' → ');
  return [
    `Phantom's ${cell.lane} lane cannot serve ${cell.tier}-tier work — every model in its chain holds a live usage cap — the self-improvement work this backlog exists for.`,
    '',
    `The model-caps ledger records a live mark on every model of the ${cell.lane}/${cell.tier} chain (${chain}): pickModel walks the chain strongest to lightest and skips each capped model with its reason, so the tier has no model left to pick.`,
    '',
    'A chain-exhausted tier means dispatch either falls to another lane, stalls, or launches into a capped model depending on which consumer honors the marks — recorded evidence that this lane\'s provider posture has benched its whole seat chain for the tier. The marks are the fleet\'s own recorded verdicts from worker-log limit detections; whether they reflect real provider windows or stale marks that no success has cleared is exactly what the ledger cannot say on its own.',
    '',
    EVIDENCE,
    '',
    `Check whether the caps are real and current: \`phm pools --json\` lists cappedModels with their capped_at and reset_at, \`phm jobs empty --by-family\` and the jobs ledger's pool-cap rows carry the worker-log limit detections behind each mark, and metrics/jobs.jsonl finish rows name the lanes and models that kept failing. If the chain's models genuinely hit plan limits, the fix is a routing or capacity decision — a lane hint, a tier remap, or a weight-proposal brief — not a code change to the cap machinery; if the marks are stale (no reset recorded and no recent launches on those models), find why recordModelSuccess is not clearing them. ` + NO_CHANGE,
  ].join('\n');
}

function indefinitePrompt(cell: Extract<ModelCapsCell, { kind: 'indefinite' }>): string {
  const { cap, ageMs } = cell;
  const lane = fieldText(cap.lane);
  const model = fieldText(cap.model, 80);
  return [
    `Phantom's ${lane} lane has had ${model} capped for ${ageText(ageMs)} with no recorded reset — the self-improvement work this backlog exists for.`,
    '',
    `The model-caps ledger records a live mark on ${lane}/${model}: capped_at ${stampText(cap.capped_at)} (${ageText(ageMs)} ago), source '${fieldText(cap.source, 40)}', reset_at '${fieldText(cap.reset_at, 60)}' — no parseable reset, so the mark can only clear through a later success on that model.`,
    '',
    'An indefinite mark is bounded by nothing the file records: it ends at the first later success for the model, but the cap exists precisely to stop launching that model — once consumers honor the marks, the seat can stay benched indefinitely unless another path produces a success or a writer records a reset. A mark this old has already benched the seat through a full daily cycle; whether the provider limit genuinely has no reset time or the reset parser keeps missing it is the question the ledger cannot answer alone.',
    '',
    EVIDENCE,
    '',
    `Check the mark against the evidence that produced it: \`phm pools --json\` shows the capped model with its timestamp, \`phm jobs empty --by-family\` pool-cap rows and metrics/jobs.jsonl carry the worker-log detections (detectModelCap parses a reset only from explicit "resets|try again at <iso>" wording — a limit message without one lands here), and the lane's recent finishes show whether the model still launches and succeeds through paths the cap does not cover. If the seat is genuinely dead, the fix is a routing decision — rechain the lane, adjust the tier hints, or propose a weight change; if the reset parser or the success-clearing path has a gap, that lives in src/core/fleet/model-caps.ts and its producers. ` + NO_CHANGE,
  ].join('\n');
}

function extendedPrompt(cell: Extract<ModelCapsCell, { kind: 'extended' }>): string {
  const { cap, resetInMs } = cell;
  const lane = fieldText(cap.lane);
  const model = fieldText(cap.model, 80);
  return [
    `Phantom's ${lane} lane has ${model} capped for ${ageText(resetInMs)} more — the self-improvement work this backlog exists for.`,
    '',
    `The model-caps ledger records a live mark on ${lane}/${model}: capped_at ${stampText(cap.capped_at)}, reset_at ${stampText(cap.reset_at)} — ${ageText(resetInMs)} out, beyond the daily windows ordinary caps carry.`,
    '',
    'An extended mark is bounded — it clears at its reset_at or at a later success — but a bench measured in days is recorded evidence that this model seat is out for a long stretch: weekly or monthly plan windows, not the hourly limits the chain fallback was sized for. The fleet keeps routing around it; whether the window is real or the reset timestamp was misparsed is what the mark alone cannot say.',
    '',
    EVIDENCE,
    '',
    `Check the mark against the provider evidence: \`phm pools --json\` lists the capped model with capped_at and reset_at, \`phm jobs empty --by-family\` pool-cap rows carry the worker-log detections, and metrics/jobs.jsonl shows whether the lane kept producing through its fallback models. If the window is real, the fix is a capacity or routing decision — lane hints, tier remap, or a weight-proposal brief for the bench period; if the reset was misparsed (detectModelCap accepts only explicit ISO reset wording), that gap lives in src/core/fleet/model-caps.ts. ` + NO_CHANGE,
  ].join('\n');
}

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

function toItem(cell: ModelCapsCell, repo: string): CloudBacklogItem {
  const base: Pick<CloudBacklogItem, 'area' | 'priority' | 'repo'> = {
    area: 'model-caps',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
  if (cell.kind === 'unreadable') {
    return {
      ...base,
      id: 'model-caps-unreadable',
      title: 'Model usage-cap ledger is unreadable or off-contract'.slice(0, MAX_TITLE_CHARS),
      prompt: unreadablePrompt(cell),
    };
  }
  if (cell.kind === 'chain-exhausted') {
    return {
      ...base,
      id: `model-caps-chain-${sha(`model-caps:chain:${cell.lane}|${cell.tier}`)}`,
      title: `${cell.lane} ${cell.tier} chain is fully model-capped`.slice(0, MAX_TITLE_CHARS),
      prompt: chainPrompt(cell),
    };
  }
  const { cap } = cell;
  const lane = fieldText(cap.lane, 80);
  const model = fieldText(cap.model, 80);
  if (cell.kind === 'indefinite') {
    return {
      ...base,
      id: `model-caps-indefinite-${sha(`model-caps:indefinite:${cap.lane}|${cap.model}`)}`,
      title: `${lane} model ${model} capped with no reset`.slice(0, MAX_TITLE_CHARS),
      prompt: indefinitePrompt(cell),
    };
  }
  return {
    ...base,
    id: `model-caps-extended-${sha(`model-caps:extended:${cap.lane}|${cap.model}`)}`,
    title: `${lane} model ${model} capped for days`.slice(0, MAX_TITLE_CHARS),
    prompt: extendedPrompt(cell),
  };
}

/**
 * Backlog items for the model usage-cap ledger's degraded records.
 * Total: another repository, a failed read or any internal error yields
 * no items rather than throwing into discovery.
 */
export async function modelCapsBacklogItems(opts: {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** State file override (default: <runs>/metrics/model-caps.json). */
  stateFile?: string;
  /** Runs dir override for the default path (default: runsRoot() resolution). */
  runsDir?: string;
  /** Home for the default runs-dir fallback (default: os.homedir()). */
  homeDir?: string;
  /** Clock anchoring liveness, staleness and the extended bound (default: now). */
  now?: Date;
  /** Most items one call emits (default MODEL_CAPS_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
}): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const nowMs = (opts.now ?? new Date()).getTime();
    const runsDir = opts.runsDir ?? defaultRunsDir(opts.homeDir ?? homedir());
    const read = readModelCapsLedger(opts.stateFile, runsDir);
    const cells = foldModelCapsCells(read, { nowMs });
    const limit = Math.max(1, Math.min(opts.limit ?? MODEL_CAPS_BACKLOG_MAX_ITEMS, MODEL_CAPS_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => toItem(cell, repo));
  } catch {
    return [];
  }
}
