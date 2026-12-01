/**
 * Fleet backpressure state → self-improvement backlog items.
 *
 * Every resident fleet tick's backpressure phase
 * (evaluateBackpressure in src/core/fleet/backpressure.ts, driven from
 * src/core/fleet/tick-hooks-live.ts) folds the authority ledger's outcome
 * events — `merge:landed`/`gate:would-merge` successes against
 * `gate:result` refusals at the work-judging gates (G1b tamper, G2 scope,
 * G3 verify, G4 claims, G5 blast radius, G6 judge, G7 GitHub checks) and
 * `revert:landed` reverts — into three brakes on PRODUCTION (verification,
 * judging and landing always keep going):
 *
 *   1. A repo cooldown: 3 consecutive rejects or reverts on one repo set a
 *      6-hour `cooldown` hold through fleet/quarantine.ts.
 *   2. A route demotion: 3 consecutive rejects or reverts on one
 *      engine × repo × kind route demote that route for 6 hours — the
 *      dispatch router's activeDemotion then skips it at selection time.
 *   3. Per-tick holds (open-PR cap per repo, verification-queue depth)
 *      computed fresh each pass and never persisted.
 *
 * saveBackpressureState then rewrites ~/.ashlr/fleet/backpressure.json —
 * a BackpressureStateV1 document {v:1, demotions[], lastCooldownAt{},
 * lastDemotedAt{}, updatedAt} — atomically at mode 0600 under a 0700
 * directory. The file keeps the LIVE demotions (expired entries are
 * dropped on each evaluation) plus the lastCooldownAt/lastDemotedAt
 * watermarks recording when each repo cooldown and route demotion last
 * fired. A new brake needs 3 NEW failures after the previous watermark,
 * so an expired brake does not re-trigger on the same evidence.
 *
 * These records are the fleet's own recorded verdicts that a producer
 * route or repo keeps failing — outcome evidence for router weights,
 * prompts and lane assignment. Until now the file's only consumers were
 * point-in-time surfaces: loadBackpressureState inside the tick's own
 * evaluation (the lenient reader — a missing or mangled file reads as
 * the empty state), the dispatch router's demotion check at route
 * selection, and fleet-doctor's paused-repo line — current-state
 * renders, never work, and no trend. Three degraded states never became
 * backlog items:
 *
 *  - Live route demotions. A demotion whose `until` still stands is the
 *    fleet actively benching an engine × repo × kind route for
 *    repeated work-judging failures — recorded outcome evidence that
 *    until now never reached the improvement loop.
 *  - Recent brake watermarks. lastCooldownAt/lastDemotedAt keep the
 *    most recent trigger per repo and per routeKey after the brake
 *    itself expires; inside the freshness window they record that the
 *    fleet judged this producer failing within the last day even when
 *    no brake is live now.
 *  - Off-contract state. A file that fails the BackpressureStateV1
 *    contract — unparseable JSON, a non-object document, v !== 1, a
 *    symlink or non-regular file, an oversized record — reads as the
 *    empty state through loadBackpressureState: every live demotion is
 *    dropped (routes the router should skip start launching again —
 *    demotion fails OPEN) and every watermark is lost, so the next
 *    evaluation can re-fire brakes on ledger evidence that already
 *    triggered them. Malformed entries inside an otherwise valid
 *    document are dropped by the sanctioned reader the same way, and
 *    entries beyond the reader's own caps (500 demotions, 1000
 *    watermarks per map) are invisible to it — both are the same
 *    foreign-write or torn-write damage class.
 *
 * backpressureBacklogItems carries all three into discoverBacklog, so
 * `phm improve discover` and the scheduler's autoDiscover queue them
 * like the sibling fleet-evidence sources.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. One bounded file read (lstatSync + readFileSync capped
 *    at BACKPRESSURE_STATE_MAX_BYTES), no lock, no writes, no network,
 *    no git, no ledger access. A missing file (the fleet never ran a
 *    tick here, or the machinery was never enabled) yields no items.
 *  - Liveness is the router's own rule. A demotion counts as live when
 *    `until` parses after the fold's clock — exactly what
 *    activeDemotion checks — so the cell set is what the dispatch
 *    router would honor right now. Watermark marks count only inside
 *    BACKPRESSURE_MARK_FRESH_MS of the clock (minus the sibling
 *    one-minute future skew): older stamps are history the outcome
 *    ledgers already own. updatedAt is prompt context only — a stale
 *    document means the tick is not reaching the phase, which the
 *    daemon-liveness folds own, so it never emits a cell by itself.
 *  - Fleet machinery only. The document describes this install's
 *    production brakes and the fix — the evaluator, the store, the
 *    router's demotion check — lives in this repository, so items
 *    emit only when the backlog target's repository name is 'phantom',
 *    the same last-segment rule the sibling machinery feeds apply.
 *  - Dedup is downstream. The unreadable id is fixed and each evidence
 *    id hashes only the record's identity — engine|repo|kind for a
 *    demotion, the repo for a cooldown, the routeKey for a mark —
 *    never counts, reasons or timestamps, so a refresh re-derives the
 *    same ids while the condition holds, a recovered route simply
 *    stops re-adding, and a re-trip after recovery refreshes the same
 *    item's evidence stamp rather than spawning a twin.
 *  - Every emitted prompt keeps the evidence framing: recorded fields
 *    are quoted only as the writer stored them (already scrubbed;
 *    re-scrubbed and capped here), the freshness bound and file cap
 *    are stated, and the brief names the store, the writer, the
 *    consumers and the usual no-change escape.
 */
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { backpressureStatePath } from '../fleet/backpressure.js';
import { routeKey } from '../fleet/dispatch-router.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; the cell space is live demotions plus bounded mark cells plus one unreadable cell. */
export const BACKPRESSURE_BACKLOG_MAX_ITEMS = 8;
const BACKPRESSURE_ITEM_HARD_MAX = 25;
/**
 * Record-file read cap; the writer bounds the document at 256 KiB
 * (MAX_STATE_BYTES in backpressure.ts — readPrivateFileCapped truncates
 * past it and the sanctioned reader then sees the empty state), so a
 * larger file is already off-contract.
 */
export const BACKPRESSURE_STATE_MAX_BYTES = 256 * 1024;
/**
 * Freshness bound on a watermark mark (lastCooldownAt /
 * lastDemotedAt). The brake window is 6 hours; a mark inside 24 hours
 * means the fleet judged this producer failing within roughly four
 * brake cycles — recent recorded evidence. Older stamps are history
 * the outcome ledgers and router-weights fold already carry.
 */
export const BACKPRESSURE_MARK_FRESH_MS = 24 * 60 * 60_000;
/**
 * Future-skew tolerance on watermark stamps — the sibling feeds'
 * one-minute allowance for clock drift between the recording tick and
 * the fold.
 */
export const BACKPRESSURE_FUTURE_SKEW_MS = 60_000;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Recorded reason strings quoted inside prompts, after a defensive re-scrub. */
const MAX_REASON_CHARS = 400;
/** The fleet's own repository label: backpressure state is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
// Writer bounds mirrored from backpressure.ts so the fold parses exactly
// the document the sanctioned reader would accept.
const MAX_DEMOTIONS = 500;
const MAX_WATERMARKS = 1_000;
const MAX_WATERMARK_KEY_CHARS = 400;
const MAX_ENGINE_CHARS = 80;
const MAX_REPO_CHARS = 140;
const MAX_KIND_CHARS = 40;
const MAX_DEMOTION_REASON_CHARS = 300;

// ---------------------------------------------------------------------------
// Record contract (mirrors loadBackpressureState in
// src/core/fleet/backpressure.ts — the writer's own reader semantics,
// plus damage accounting the lenient reader discards)
// ---------------------------------------------------------------------------

/** One live-or-recorded route demotion, fields canonically parsed. */
export interface BackpressureDemotion {
  engine: string;
  repo: string;
  kind: string;
  since: string;
  until: string;
  reason: string;
}

/** The fields of a BackpressureStateV1 document this fold reads. */
export interface BackpressureStateDoc {
  demotions: BackpressureDemotion[];
  /** repo nameWithOwner → ISO instant the last repo cooldown fired. */
  lastCooldownAt: Record<string, string>;
  /** routeKey (engine|repo|kind) → ISO instant the last route demotion fired. */
  lastDemotedAt: Record<string, string>;
  /** ISO instant the document was last written; null when absent or off-contract. */
  updatedAt: string | null;
  /** Entries the sanctioned reader would silently drop (contract failures). */
  malformed: number;
  /** Valid entries beyond the reader's own caps (invisible to it). */
  capped: number;
}

/** One state-file read verdict. */
export type BackpressureStateRead =
  | { state: 'missing' }
  | { state: 'unreadable'; reason: string }
  | { state: 'read'; doc: BackpressureStateDoc };

/** The writer's own timestamp check: short string, parseable date. */
function isIso(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Parse one BackpressureStateV1 document the way loadBackpressureState
 * accepts it — object with v === 1 — while counting the damage the
 * lenient reader discards: demotion entries failing the per-entry
 * contract, watermark entries failing key/value shape, present-but-
 * wrong-type sections, and valid entries beyond the reader's caps.
 * Returns null only when the top-level contract fails.
 */
export function parseBackpressureState(text: string): BackpressureStateDoc | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isPlainObject(raw) || raw['v'] !== 1) return null;

  let malformed = 0;
  let capped = 0;

  const demotions: BackpressureDemotion[] = [];
  const rawDemotions = raw['demotions'];
  if (rawDemotions === undefined || rawDemotions === null) {
    // Absent section: the reader's empty default, not damage.
  } else if (!Array.isArray(rawDemotions)) {
    malformed += 1;
  } else {
    // The reader slices to MAX_DEMOTIONS before validating; entries past
    // the slice are invisible to it — count them as capped, not parsed.
    if (rawDemotions.length > MAX_DEMOTIONS) capped += rawDemotions.length - MAX_DEMOTIONS;
    for (const d of rawDemotions.slice(0, MAX_DEMOTIONS)) {
      if (!isPlainObject(d)) {
        malformed += 1;
        continue;
      }
      const engine = d['engine'];
      const repo = d['repo'];
      const kind = d['kind'];
      const since = d['since'];
      const until = d['until'];
      const reason = d['reason'];
      if (typeof engine !== 'string' || typeof repo !== 'string' || typeof kind !== 'string' ||
          !isIso(since) || !isIso(until) || typeof reason !== 'string') {
        malformed += 1;
        continue;
      }
      demotions.push({
        engine: engine.slice(0, MAX_ENGINE_CHARS),
        repo: repo.slice(0, MAX_REPO_CHARS),
        kind: kind.slice(0, MAX_KIND_CHARS),
        since,
        until,
        reason: scrubSecrets(reason.slice(0, MAX_DEMOTION_REASON_CHARS)),
      });
    }
  }

  const watermarks = (value: unknown): { map: Record<string, string>; bad: number; over: number } => {
    if (value === undefined || value === null) return { map: {}, bad: 0, over: 0 };
    if (!isPlainObject(value)) return { map: {}, bad: 1, over: 0 };
    const map: Record<string, string> = {};
    let bad = 0;
    let over = 0;
    let kept = 0;
    for (const [key, stamp] of Object.entries(value)) {
      if (kept >= MAX_WATERMARKS) {
        over += 1;
        continue;
      }
      if (key.length > MAX_WATERMARK_KEY_CHARS || !isIso(stamp)) {
        bad += 1;
        continue;
      }
      map[key] = stamp;
      kept += 1;
    }
    return { map, bad, over };
  };
  const cooldowns = watermarks(raw['lastCooldownAt']);
  const demoted = watermarks(raw['lastDemotedAt']);
  malformed += cooldowns.bad + demoted.bad;
  capped += cooldowns.over + demoted.over;

  const updatedAt = raw['updatedAt'];
  return {
    demotions,
    lastCooldownAt: cooldowns.map,
    lastDemotedAt: demoted.map,
    updatedAt: isIso(updatedAt) ? updatedAt : null,
    malformed,
    capped,
  };
}

/**
 * Bounded read of the backpressure state file: lstat + size check +
 * readFileSync capped at BACKPRESSURE_STATE_MAX_BYTES. ENOENT and
 * ENOTDIR read as 'missing' (the fleet never ran a tick here);
 * symlinks, non-regular files, oversized records, read failures,
 * invalid JSON and off-contract documents read 'unreadable' — the same
 * states where loadBackpressureState silently falls back to the empty
 * state.
 */
export function readBackpressureState(stateFile?: string): BackpressureStateRead {
  const path = stateFile ?? backpressureStatePath();
  let text: string;
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return { state: 'unreadable', reason: 'not a regular file' };
    }
    if (stat.size > BACKPRESSURE_STATE_MAX_BYTES) {
      return { state: 'unreadable', reason: 'record exceeds the size bound' };
    }
    text = readFileSync(path, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { state: 'missing' };
    return { state: 'unreadable', reason: `cannot read: ${(error as Error).message}`.slice(0, 200) };
  }
  const doc = parseBackpressureState(text);
  if (doc === null) {
    return { state: 'unreadable', reason: 'fails the BackpressureStateV1 contract (not valid JSON, not an object, or v !== 1)' };
  }
  return { state: 'read', doc };
}

// ---------------------------------------------------------------------------
// Fold (pure — the caller supplies the read and the clock)
// ---------------------------------------------------------------------------

export type BackpressureCell =
  | { kind: 'unreadable'; reason: string }
  | { kind: 'demoted'; demotion: BackpressureDemotion; liveCount: number }
  | { kind: 'cooldown'; repo: string; at: string; ageMs: number }
  | { kind: 'demotion-mark'; key: string; at: string; ageMs: number };

/**
 * Fold one state read into its degraded cells. 'missing' is measured
 * absence (the fleet never ran here) and yields nothing; 'unreadable'
 * is the file's own damage. A 'read' document emits one unreadable
 * cell when it holds entries the sanctioned reader would drop or can
 * never see, one demoted cell per route whose `until` still stands
 * (the router's own liveness rule), one cooldown cell per repo whose
 * lastCooldownAt stamp sits inside the freshness window, and one
 * demotion-mark cell per routeKey watermark inside the window whose
 * route holds no live demotion (a live route's evidence is the
 * demotion cell itself).
 */
export function foldBackpressureCells(read: BackpressureStateRead, opts: { nowMs?: number } = {}): BackpressureCell[] {
  const nowMs = opts.nowMs ?? Date.now();
  if (read.state === 'unreadable') {
    return [{ kind: 'unreadable', reason: read.reason }];
  }
  if (read.state !== 'read') return [];
  const { doc } = read;
  const cells: BackpressureCell[] = [];
  if (doc.malformed > 0 || doc.capped > 0) {
    const parts: string[] = [];
    if (doc.malformed > 0) parts.push(`${doc.malformed} entr${doc.malformed === 1 ? 'y' : 'ies'} fail the BackpressureStateV1 contract`);
    if (doc.capped > 0) parts.push(`${doc.capped} valid entr${doc.capped === 1 ? 'y sits' : 'ies sit'} beyond the reader's own caps`);
    cells.push({ kind: 'unreadable', reason: parts.join('; ') });
  }
  const live = doc.demotions
    .filter((d) => Number.isFinite(Date.parse(d.until)) && Date.parse(d.until) > nowMs)
    .sort((a, b) => routeKey(a.engine, a.repo, a.kind).localeCompare(routeKey(b.engine, b.repo, b.kind)));
  for (const demotion of live) {
    cells.push({ kind: 'demoted', demotion, liveCount: live.length });
  }
  const liveKeys = new Set(live.map((d) => routeKey(d.engine, d.repo, d.kind)));
  const inWindow = (at: string): number | null => {
    const stamp = Date.parse(at);
    if (!Number.isFinite(stamp)) return null;
    const ageMs = nowMs - stamp;
    return ageMs >= -BACKPRESSURE_FUTURE_SKEW_MS && ageMs <= BACKPRESSURE_MARK_FRESH_MS ? ageMs : null;
  };
  const cooldowns: { repo: string; at: string; ageMs: number }[] = [];
  for (const [repo, at] of Object.entries(doc.lastCooldownAt)) {
    const ageMs = inWindow(at);
    if (ageMs !== null) cooldowns.push({ repo, at, ageMs });
  }
  cooldowns.sort((a, b) => a.repo.toLowerCase().localeCompare(b.repo.toLowerCase()));
  for (const mark of cooldowns) cells.push({ kind: 'cooldown', ...mark });
  const marks: { key: string; at: string; ageMs: number }[] = [];
  for (const [key, at] of Object.entries(doc.lastDemotedAt)) {
    if (liveKeys.has(key)) continue;
    const ageMs = inWindow(at);
    if (ageMs !== null) marks.push({ key, at, ageMs });
  }
  marks.sort((a, b) => a.key.localeCompare(b.key));
  for (const mark of marks) cells.push({ kind: 'demotion-mark', ...mark });
  return cells;
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is ~/.ashlr/fleet/backpressure.json under the OS home: one BackpressureStateV1 document — {v:1, demotions[{engine, repo, kind, since, until, reason}], lastCooldownAt{repo: iso}, lastDemotedAt{routeKey: iso}, updatedAt} — rewritten atomically (mode 0600 under a 0700 directory) by saveBackpressureState on every resident fleet tick after evaluateBackpressure (src/core/fleet/backpressure.ts, driven from src/core/fleet/tick-hooks-live.ts). The evaluator folds outcomeEventsFromLedger — the authority ledger\'s merge:landed/gate:would-merge successes against gate:result refusals at the work-judging gates (G1b tamper, G2 scope, G3 verify, G4 claims, G5 blast radius, G6 judge, G7 GitHub checks) and revert:landed reverts — into the brakes: a repo cooldown at 3 consecutive failures (a 6h hold through fleet/quarantine.ts, recorded only as the lastCooldownAt watermark here), a route demotion per engine×repo×kind at 3 consecutive failures (a 6h demotion the dispatch router\'s activeDemotion honors at selection time, recorded live in demotions[] and as the lastDemotedAt watermark), and the per-tick open-PR and verification-queue holds that are computed fresh and never persisted. loadBackpressureState reads the file leniently — missing or mangled reads as the empty state — and until this feed nothing in the improvement loop read it at all: fleet-doctor renders paused repos point-in-time and the router honors demotions at selection time, but the fleet\'s own recorded verdicts that a producer route or repo keeps failing never became work.';

const NO_CHANGE = 'If the state has rolled forward — every recorded demotion\'s until has passed, the watermarks aged out of the freshness window, the offending file was repaired or removed, the repo left the standing stage so the tick no longer evaluates it, or the daemon stopped ticking (the daemon-liveness folds own that) — the newest read holds none of the firing signals, report no-change and name the evidence.';

function ageText(ageMs: number): string {
  const minutes = Math.max(0, Math.round(ageMs / 60_000));
  if (minutes < 1) return 'under a minute';
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'}`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours} hour${hours === 1 ? '' : 's'}` : `${hours}h ${rest}m`;
}

function reasonText(value: string): string {
  const trimmed = value.trim();
  if (trimmed === '') return 'no reason recorded';
  return scrubSecrets(trimmed)
    .replace(/AUTHORIZATION:[^\n]*/gi, 'AUTHORIZATION: [redacted]')
    .slice(0, MAX_REASON_CHARS);
}

function untilText(until: string, nowMs: number): string {
  const at = Date.parse(until);
  if (!Number.isFinite(at)) return 'an unparseable until';
  const left = at - nowMs;
  return left <= 0 ? 'already expired' : `${ageText(left)} left`;
}

function stateAgeText(updatedAt: string | null, nowMs: number): string {
  if (updatedAt === null) return 'the document carries no parseable updatedAt';
  const at = Date.parse(updatedAt);
  if (!Number.isFinite(at)) return 'the document carries no parseable updatedAt';
  return `the document was last written ${ageText(nowMs - at)} ago`;
}

function unreadablePrompt(cell: Extract<BackpressureCell, { kind: 'unreadable' }>): string {
  return [
    'Phantom\'s fleet backpressure state cannot be read as a BackpressureStateV1 document, so the fleet\'s producer-quality brakes are running blind — the self-improvement work this backlog exists for.',
    '',
    `The backpressure state read under ~/.ashlr/fleet/backpressure.json failed: ${cell.reason}.`,
    '',
    'loadBackpressureState treats a missing or mangled file as the empty state, so every recorded route demotion is dropped — the dispatch router stops skipping those routes and demotion fails OPEN — and every lastCooldownAt/lastDemotedAt watermark is lost, letting the next evaluateBackpressure re-fire cooldowns and demotions on ledger evidence that already triggered them. The file is rewritten unconditionally on every fleet tick, so damage points at a torn write, a foreign writer, or post-hoc corruption. Find what wrote or truncated the file (a foreign process, a disk-level fault, a restore that clobbered ~/.ashlr/fleet), confirm the directory is still owner-owned 0700 and the file owner-owned 0600, and let the next fleet tick rewrite a clean document — saveBackpressureState rewrites it each pass. If the fleet backpressure machinery was deliberately retired, or the file is meant to stay absent — report no-change and name the evidence. ' + NO_CHANGE,
    '',
    EVIDENCE,
  ].join('\n');
}

function demotedPrompt(cell: Extract<BackpressureCell, { kind: 'demoted' }>, nowMs: number, updatedAt: string | null): string {
  const { demotion, liveCount } = cell;
  const key = routeKey(demotion.engine, demotion.repo, demotion.kind);
  return [
    `Phantom's fleet router is currently benching the ${demotion.engine} route on ${demotion.repo} for ${demotion.kind} work — the self-improvement work this backlog exists for.`,
    '',
    `The backpressure state records a live route demotion: engine '${demotion.engine}' on ${demotion.repo} for ${demotion.kind} work (${key}), demoted since ${demotion.since} until ${demotion.until} — ${untilText(demotion.until, nowMs)} — reason: ${reasonText(demotion.reason)}. The document holds ${liveCount} live demotion${liveCount === 1 ? '' : 's'} in total; this item covers this route. ${stateAgeText(updatedAt, nowMs)}.`,
    '',
    'Every fleet tick evaluateBackpressure folds the authority ledger\'s outcome events and, at 3 consecutive rejects or reverts on one engine×repo×kind route, demotes that route for 6 hours: the dispatch router\'s activeDemotion then skips it at selection time. A live demotion is the fleet\'s own recorded verdict that this producer route keeps failing — outcome evidence for router weights, prompts and lane assignment that until now never reached the improvement loop.',
    '',
    EVIDENCE,
    '',
    `Find why this route keeps failing: reproduce the fold read-only and join the route's outcome record — \`phm fleet router-weights --json\` folds metrics/jobs.jsonl outcomes per (work_class, lane), \`phm router outcomes --json\` prints the per-job verdicts, and the jobs ledger's finish rows carry the failure classifications and empty-tag causes. Check whether the failures concentrate on this engine (a model or prompt capability gap), this repo (a repo-state or spec problem), or this work kind (a task shape the route cannot do), and whether the same route re-trips the brake after each 6-hour demotion — the document's lastDemotedAt watermark shows when it last fired. Fix what lives in this repository — a routing hint, a prompt-template flag, a lane assignment, or a weight-proposal brief — and leave pinned ops machinery and owner-side state alone. ` + NO_CHANGE,
  ].join('\n');
}

function cooldownPrompt(cell: Extract<BackpressureCell, { kind: 'cooldown' }>, nowMs: number, updatedAt: string | null): string {
  return [
    `Phantom's fleet recently paused ${cell.repo} production after three consecutive rejects or reverts — the self-improvement work this backlog exists for.`,
    '',
    `The backpressure watermark records lastCooldownAt['${cell.repo}'] = ${cell.at} — the brake fired ${ageText(cell.ageMs)} ago. The cooldown itself is a 6-hour repo hold in the authority hold store (agent-unreadable); this watermark inside the fleet state document is the improvement-readable trace that it fired. ${stateAgeText(updatedAt, nowMs)}.`,
    '',
    'A repo cooldown fires when evaluateBackpressure counts 3 consecutive rejects or reverts on one repo — work-judging-gate refusals (G1b tamper, G2 scope, G3 verify, G4 claims, G5 blast radius, G6 judge, G7 GitHub checks) or reverts — inside the watermark window, and pauses all new production on that repo for 6 hours while verification, judging and landing keep going. The watermark keeps only the most recent trigger, so this cell means the brake fired inside the freshness window, not that failures continue — but a repo whose producers keep failing re-trips it every cycle.',
    '',
    EVIDENCE,
    '',
    `Find which outcomes drove the streak: \`phm router outcomes --json\` and \`phm fleet router-weights --json\` carry the repo's recorded job verdicts and per-(work_class, lane) held-merge tallies, and metrics/jobs.jsonl finish rows name the failure classifications. Check whether the failures concentrated on one route — the route-demotion items cover that case — or spread across producers and kinds (a repo-state, spec or queue problem), and whether the same repo re-trips the cooldown after each 6-hour hold. Fix what lives in this repository; if the streak was a one-off already resolved, the watermark ages out of the window on its own — ` + NO_CHANGE,
  ].join('\n');
}

function demotionMarkPrompt(cell: Extract<BackpressureCell, { kind: 'demotion-mark' }>, nowMs: number, updatedAt: string | null): string {
  const parts = cell.key.split('|');
  const label = parts.length === 3
    ? `engine '${parts[0]}' on ${parts[1]} for ${parts[2]} work`
    : `route '${cell.key}'`;
  return [
    `Phantom's fleet recently benched the ${cell.key} route after repeated rejects or reverts — the self-improvement work this backlog exists for.`,
    '',
    `The backpressure watermark records lastDemotedAt['${cell.key}'] = ${cell.at} — the route's failure brake fired ${ageText(cell.ageMs)} ago — and the route holds no live demotion now, so the 6-hour brake has served its time or the route has not been offered work since. The watermark key is the router's own routeKey form (engine|repo|kind): ${label}. ${stateAgeText(updatedAt, nowMs)}.`,
    '',
    'A route demotion fires when evaluateBackpressure counts 3 consecutive rejects or reverts on one engine×repo×kind route inside the watermark window; the demotion itself lasts 6 hours and only the watermark survives it. A fresh mark with no live demotion is recorded evidence that this producer route failed a streak recently — weaker than a live demotion but the same outcome class the router weights and skill learning consume.',
    '',
    EVIDENCE,
    '',
    `Check whether the route re-tripped the brake after this mark — a newer live demotion or watermark would supersede this item's evidence — or whether it recovered: \`phm fleet router-weights --json\` folds metrics/jobs.jsonl outcomes per (work_class, lane), \`phm router outcomes --json\` prints the per-job verdicts, and the jobs ledger's finish rows carry the failure classifications. If the route's recent record still shows the same failure class concentrating, fix what lives in this repository — a routing hint, a prompt-template flag, a lane assignment, or a weight-proposal brief; if it recovered, the mark ages out of the window on its own — ` + NO_CHANGE,
  ].join('\n');
}

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

function toItem(cell: BackpressureCell, repo: string, nowMs: number, updatedAt: string | null): CloudBacklogItem {
  const base: Pick<CloudBacklogItem, 'area' | 'priority' | 'repo'> = {
    area: 'backpressure',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
  if (cell.kind === 'unreadable') {
    return {
      ...base,
      id: 'backpressure-unreadable',
      title: 'Fleet backpressure state is unreadable or off-contract'.slice(0, MAX_TITLE_CHARS),
      prompt: unreadablePrompt(cell),
    };
  }
  if (cell.kind === 'demoted') {
    const { demotion } = cell;
    const key = routeKey(demotion.engine, demotion.repo, demotion.kind);
    return {
      ...base,
      id: `backpressure-demoted-${sha(`backpressure:demoted:${key}`)}`,
      title: `Fleet route ${key} is demoted after repeated failures`.slice(0, MAX_TITLE_CHARS),
      prompt: demotedPrompt(cell, nowMs, updatedAt),
    };
  }
  if (cell.kind === 'cooldown') {
    return {
      ...base,
      id: `backpressure-cooldown-${sha(`backpressure:cooldown:${cell.repo.toLowerCase()}`)}`,
      title: `Fleet repo ${cell.repo} tripped the failure cooldown`.slice(0, MAX_TITLE_CHARS),
      prompt: cooldownPrompt(cell, nowMs, updatedAt),
    };
  }
  return {
    ...base,
    id: `backpressure-demoted-mark-${sha(`backpressure:demoted-mark:${cell.key}`)}`,
    title: `Fleet route ${cell.key} recently tripped the failure brake`.slice(0, MAX_TITLE_CHARS),
    prompt: demotionMarkPrompt(cell, nowMs, updatedAt),
  };
}

/**
 * Backlog items for the fleet backpressure state's degraded records.
 * Total: another repository, a failed read or any internal error yields
 * no items rather than throwing into discovery.
 */
export async function backpressureBacklogItems(opts: {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** State file override (default: backpressureStatePath() under the OS home). */
  stateFile?: string;
  /** Clock anchoring liveness and the freshness bound (default: now). */
  now?: Date;
  /** Most items one call emits (default BACKPRESSURE_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
}): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const nowMs = (opts.now ?? new Date()).getTime();
    const read = readBackpressureState(opts.stateFile);
    const cells = foldBackpressureCells(read, { nowMs });
    const limit = Math.max(1, Math.min(opts.limit ?? BACKPRESSURE_BACKLOG_MAX_ITEMS, BACKPRESSURE_ITEM_HARD_MAX));
    const updatedAt = read.state === 'read' ? read.doc.updatedAt : null;
    return cells.slice(0, limit).map((cell) => toItem(cell, repo, nowMs, updatedAt));
  } catch {
    return [];
  }
}
