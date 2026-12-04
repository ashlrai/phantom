/**
 * Agent-quality telemetry journal → self-improvement backlog items.
 *
 * recordEvent (src/core/metrics/telemetry.ts) appends one schema-v1 row per
 * telemetry event to $ASHLR_HOME/metrics/events.jsonl — the Phantom home's
 * metrics dir, resolved by ashlrHome() ($ASHLR_HOME when absolute, else
 * ~/.ashlr). The closed kind vocabulary covers session.started/ended,
 * usage, tool.called, decision and the PR lifecycle pr.opened/merged/
 * reverted/rated; every row carries agent attribution (agent required,
 * model/resource/strategy/process/taskType/repo/owner optional) and pr.*
 * rows carry the PrRef quality fields — ciPassedFirstTry, reviewFindings,
 * followUpFixes, coverageDelta, risk, deployedToProduction — that
 * scoring.ts's quality() turns into the 0..1 score rollup() averages into
 * per-agent stats.
 *
 * Until now the journal's only consumer was gatherProposals
 * (src/core/improve/loop.ts): its metrics-quality proposal fires for an
 * agent with >=3 shipped PRs averaging <0.5 quality — but proposals reach
 * the backlog only when someone runs `phm improve discover` by hand. The
 * scheduler's autoDiscover deliberately passes no proposals (the server's
 * import closure stays free of the team and steward stores), and no
 * backlog feed ever folded the journal — so an agent whose merged,
 * production-deployed PRs kept measuring poorly (reverts scoring 0,
 * follow-up fixes, failed first-try CI, low ratings) never became
 * scheduled self-improvement work. It looked like ordinary output until
 * someone ran the report.
 *
 * telemetryQualityBacklogItems carries the same recorded evidence into
 * discoverBacklog, so `phm improve discover` and the scheduler's
 * autoDiscover queue it exactly like the sibling feeds beside it — the
 * fold reuses scoring.ts's own quality() and the gatherProposals bar, so
 * the scheduled path now sees what the manual path already proposed.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once through readLedgerTail's bounded
 *    no-follow tail at TELEMETRY_JOURNAL_MAX_BYTES; nothing is written and
 *    no network is touched. A missing journal is the writer's normal
 *    first-run/unused state and yields no items; an unreadable or
 *    non-file path emits one journal-health item, never a guessed tally.
 *  - Rows count only under the writer's contract. A journal line parses
 *    only as a recordEvent row — schema v1, a bounded id, an ISO ts, the
 *    closed kind vocabulary, the attribution field set and the per-kind
 *    required fields validInput enforces (the same checks
 *    readTelemetry applies). Malformed lines are counted as invalid rows
 *    and skipped, never folded.
 *  - Windowed, deduped, replay-safe. Only events whose ts falls inside
 *    the 7-day window (plus the sibling skew tolerance) fold; event ids
 *    dedupe exactly as rollup() dedupes them, and a pr.merged counts once
 *    per owner/repo#number — the same shipped-set rule — so a replayed
 *    receipt cannot inflate an agent's counts. pr.rated/pr.reverted rows
 *    join their PR by the same lowercase repo#number key scoring.ts uses;
 *    evidence outside the window simply does not join, stated as a lower
 *    bound in the prompt.
 *  - Recurring means shipped-and-measured across days. An agent cell
 *    emits only at TELEMETRY_QUALITY_MIN_SHIPPED production-deployed
 *    merges in-window whose mean quality stays below
 *    TELEMETRY_QUALITY_MAX across at least TELEMETRY_QUALITY_MIN_DAYS
 *    distinct UTC days — gatherProposals' own >=3-shipped/<0.5 bar plus
 *    the fleet's across-days recurrence convention, so one bad batch on
 *    a single day never queues a session.
 *  - Fleet machinery only. The journal describes this install's agents,
 *    so items emit only for the fleet's own repository ('phantom'
 *    last-segment match, the same rule the sibling machinery feeds
 *    apply); self-improvement pointed at another repository inherits
 *    nothing.
 *  - Dedup is downstream. The item id embeds a hash of the agent key —
 *    never the tallies or timestamps — so a refresh re-derives the same
 *    id and appendUserBacklogItems adds only what is new; an agent whose
 *    quality recovers simply stops re-adding.
 *  - Every emitted prompt keeps the evidence framing: counts are quoted
 *    only as recorded, first/last-seen bounds are stated, a truncated
 *    tail read is named a lower bound, and the brief names the journal,
 *    the writer, the scoring functions and the usual no-change escape.
 */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { ashlrHome, ashlrHomePath, CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { quality } from '../metrics/scoring.js';
import type { PrRef, TelemetryEvent } from '../metrics/telemetry.js';
import { readLedgerTail, type LedgerTailRead } from '../router/outcomes.js';

/** Items one call may emit; agent cells are bounded by the limit and hard cap. */
export const TELEMETRY_QUALITY_BACKLOG_MAX_ITEMS = 8;
const TELEMETRY_QUALITY_ITEM_HARD_MAX = 25;
/** Bounded tail read of the telemetry journal; ~16 MiB matches the router outcome ledger bound. */
export const TELEMETRY_JOURNAL_MAX_BYTES = 16 * 1024 * 1024;
/** Evidence window: seven days, the same convention the sibling feeds anchor on. */
export const TELEMETRY_QUALITY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Future-skew allowance on journal timestamps, same convention the sibling folds tolerate. */
const TELEMETRY_QUALITY_FUTURE_SKEW_MS = 60_000;
/** Production-shipped merges an agent needs in-window before its mean quality means anything — gatherProposals' own bar. */
export const TELEMETRY_QUALITY_MIN_SHIPPED = 3;
/** Mean quality below this marks the cell adverse — the metrics-quality proposal's own threshold. */
export const TELEMETRY_QUALITY_MAX = 0.5;
/** Distinct UTC days the shipped merges must span — recurring means recorded across days. */
export const TELEMETRY_QUALITY_MIN_DAYS = 2;
/** Contract-failing journal lines inside the retained tail needed before corruption is itself work. */
export const TELEMETRY_QUALITY_CORRUPT_MIN_ROWS = 3;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** The fleet's own repository label: telemetry evidence is this install's machinery. */
const FLEET_REPO_NAME = 'phantom';

export interface TelemetryQualityItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Most items one call emits (default TELEMETRY_QUALITY_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Evidence window in ms (default TELEMETRY_QUALITY_WINDOW_MS). */
  windowMs?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
  /** Journal path override (default: join(ashlrHome(), 'metrics', 'events.jsonl'), metricsFile()'s resolution). */
  journalPath?: string;
  /**
   * Injected journal read (tests); skips the readLedgerTail call when set.
   * An explicit non-'read' state withholds the evidence — missing stays
   * quiet, unreadable/not-file emit the journal-health item.
   */
  journal?: LedgerTailRead;
}

// ---------------------------------------------------------------------------
// Row contract — one recordEvent row exactly as telemetry.ts writes it
// ---------------------------------------------------------------------------

const text = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= 500;
const nonnegative = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= Number.MAX_SAFE_INTEGER;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const attribution = ['sessionId', 'agent', 'model', 'resource', 'strategy', 'process', 'taskType', 'repo', 'owner'];
const fields: Record<string, string[]> = {
  'session.started': [], 'session.ended': ['outcome', 'wallMs'],
  usage: ['inputTokens', 'outputTokens', 'totalTokens', 'cachedTokens', 'costUsd', 'wallMs'],
  'tool.called': ['tool', 'ok', 'ms'],
  decision: ['choice', 'options', 'confidence', 'ms', 'attempts'],
  'pr.opened': ['pr'], 'pr.merged': ['pr'], 'pr.reverted': ['pr'],
  'pr.rated': ['pr', 'rater', 'rating', 'rubric'],
};

/**
 * The writer's validInput contract (src/core/metrics/telemetry.ts), applied
 * to a parsed row minus its v/id envelope — the same checks readTelemetry
 * runs before an event can reach rollup().
 */
function validTelemetryInput(v: Record<string, unknown>): boolean {
  if (!text(v['kind']) || !Object.hasOwn(fields, v['kind'] as string)) return false;
  const kind = v['kind'] as string;
  const allowed = new Set([...attribution, 'kind', 'ts', ...fields[kind]!]);
  if (Object.keys(v).some((k) => !allowed.has(k))) return false;
  if (attribution.some((k) => v[k] !== undefined && !text(v[k]))) return false;
  if (v['owner'] !== undefined && v['owner'] !== 'personal' && v['owner'] !== 'company' && !/^client:[a-z0-9._-]+$/i.test(String(v['owner']))) return false;
  if (v['ts'] !== undefined && (!text(v['ts']) || !/^\d{4}-\d{2}-\d{2}T/.test(v['ts'] as string) || !Number.isFinite(Date.parse(v['ts'] as string)))) return false;
  for (const k of ['inputTokens', 'outputTokens', 'totalTokens', 'cachedTokens', 'costUsd', 'wallMs', 'ms']) {
    if (v[k] !== undefined && !nonnegative(v[k])) return false;
  }
  if (kind === 'usage' && !((nonnegative(v['inputTokens']) && nonnegative(v['outputTokens'])) || nonnegative(v['totalTokens']))) return false;
  if (kind === 'session.ended' && (!['success', 'failure', 'abandoned'].includes(String(v['outcome'])) || !nonnegative(v['wallMs']))) return false;
  if (kind === 'tool.called' && (!text(v['tool']) || typeof v['ok'] !== 'boolean')) return false;
  if (kind === 'decision' && (!text(v['choice']) || ![v['options'], v['confidence'], v['ms'], v['attempts']].every(nonnegative) || (v['confidence'] as number) > 1)) return false;
  if (kind.startsWith('pr.')) {
    const p = v['pr'];
    if (!object(p) || !text(p['repo']) || !/^[a-z0-9-]+\/[a-z0-9._-]+$/i.test(p['repo']) || !nonnegative(p['number']) || !Number.isInteger(p['number']) || (p['number'] as number) < 1) return false;
    const counts = ['additions', 'deletions', 'files', 'diffLines', 'reviewFindings', 'followUpFixes'];
    const flags = ['userFacing', 'ciPassedFirstTry', 'deployedToProduction'];
    if (Object.keys(p).some((k) => !['repo', 'number', ...counts, ...flags, 'areas', 'risk', 'coverageDelta'].includes(k))) return false;
    if (counts.some((k) => p[k] !== undefined && (!nonnegative(p[k]) || !Number.isInteger(p[k])))) return false;
    if (flags.some((k) => p[k] !== undefined && typeof p[k] !== 'boolean')) return false;
    if (p['areas'] !== undefined && (!Array.isArray(p['areas']) || (p['areas'] as unknown[]).length > 50 || !(p['areas'] as unknown[]).every(text))) return false;
    if (p['risk'] !== undefined && !['low', 'medium', 'high'].includes(String(p['risk']))) return false;
    if (p['coverageDelta'] !== undefined && (typeof p['coverageDelta'] !== 'number' || !Number.isFinite(p['coverageDelta']) || Math.abs(p['coverageDelta'] as number) > 100)) return false;
  }
  if (kind === 'pr.rated' && (!['human', 'llm-judge'].includes(String(v['rater'])) || typeof v['rating'] !== 'number' || !Number.isFinite(v['rating']) || (v['rating'] as number) < 1 || (v['rating'] as number) > 5 || (v['rubric'] !== undefined && !text(v['rubric'])))) return false;
  // sessionId and agent are required attribution on every row.
  return text(v['sessionId']) && text(v['agent']);
}

export interface TelemetryQualityParse {
  /** Contract-valid events (v/id/ts restored), in journal order. */
  events: TelemetryEvent[];
  /** Journal lines skipped: unparseable JSON or off-contract rows. */
  invalidRows: number;
}

/**
 * Pure: parse one journal text into contract-valid events. A line counts
 * once — as an event or as invalid — never both.
 */
export function parseTelemetryQualityText(contents: string): TelemetryQualityParse {
  const events: TelemetryEvent[] = [];
  let invalidRows = 0;
  for (const line of contents.split('\n')) {
    if (line.trim() === '') continue;
    let raw: unknown;
    try { raw = JSON.parse(line); } catch { invalidRows += 1; continue; }
    if (!object(raw) || raw['v'] !== 1 || !text(raw['id']) || !text(raw['ts'])) { invalidRows += 1; continue; }
    const { v: _v, id, ...input } = raw;
    if (!validTelemetryInput(input)) { invalidRows += 1; continue; }
    events.push({ ...input, v: 1, id, ts: input['ts'] as string } as TelemetryEvent);
  }
  return { events, invalidRows };
}

// ---------------------------------------------------------------------------
// Fold — per-agent production-shipped PR quality inside the window
// ---------------------------------------------------------------------------

const prKey = (p: PrRef): string => `${p.repo.toLowerCase()}#${p.number}`;
const utcDayOf = (atMs: number): string => new Date(atMs).toISOString().slice(0, 10);
const clip = (value: string, max: number): string => (value.length <= max ? value : `${value.slice(0, max - 1)}…`);

export interface TelemetryQualityCell {
  agent: string;
  /** Production-deployed merges attributed to the agent inside the window (replays count once per PR). */
  shipped: number;
  /** Sum of scoring.ts quality() over those merges; mean = qualitySum / shipped. */
  qualitySum: number;
  /** Distinct UTC days the shipped merges fall on. */
  days: Set<string>;
  firstSeen: string;
  lastSeen: string;
  /** Shipped merges whose PR later recorded a revert. */
  reverted: number;
  /** Total followUpFixes across the shipped merges. */
  followUpFixes: number;
  /** Shipped merges whose PR did not pass CI on the first try. */
  ciNotFirstTry: number;
  /** Total Devin review-gate findings recorded on the shipped merges' reviewed heads. */
  reviewFindings: number;
  /** pr.rated ratings joined onto the shipped merges. */
  ratings: number;
  ratingSum: number;
}

export interface TelemetryQualityFold {
  /** Contract-valid in-window events folded. */
  events: number;
  /** Events skipped: outside the window or future-dated beyond skew. */
  skippedRows: number;
  /** Per-agent cells, strongest adverse evidence first. */
  cells: TelemetryQualityCell[];
}

/**
 * Pure: fold validated in-window events into per-agent shipped-PR quality
 * cells. Only pr.merged (deployedToProduction), pr.rated and pr.reverted
 * contribute — the same evidence quality() consumes in rollup(); every
 * other kind is contract-checked above and simply not quality evidence.
 */
export function foldTelemetryQualityEvents(
  events: readonly TelemetryEvent[],
  opts: { nowMs: number; windowMs?: number },
): TelemetryQualityFold {
  const windowMs = opts.windowMs ?? TELEMETRY_QUALITY_WINDOW_MS;
  const windowStart = opts.nowMs - windowMs;
  const ratings = new Map<string, number[]>();
  const reverted = new Set<string>();
  const byAgent = new Map<string, TelemetryQualityCell>();
  const fold: TelemetryQualityFold = { events: 0, skippedRows: 0, cells: [] };
  const seenPrs = new Set<string>();
  // rollup()'s two passes, applied identically: first the replay dedupe
  // (the Map keeps the last row per id), then ratings and reverts join
  // their PRs BEFORE any merge folds — a rating or revert lands in the
  // journal after the merge it observes, so a single pass would always
  // miss it. Only then do shipped merges accumulate per agent.
  const inWindow: TelemetryEvent[] = [];
  for (const e of [...new Map(events.map((ev) => [ev.id, ev])).values()]) {
    const atMs = Date.parse(e.ts);
    if (!Number.isFinite(atMs) || atMs < windowStart || atMs > opts.nowMs + TELEMETRY_QUALITY_FUTURE_SKEW_MS) {
      fold.skippedRows += 1;
      continue;
    }
    fold.events += 1;
    inWindow.push(e);
  }
  for (const e of inWindow) {
    if (e.kind === 'pr.rated') {
      const key = prKey(e.pr);
      ratings.set(key, [...(ratings.get(key) ?? []), e.rating]);
    } else if (e.kind === 'pr.reverted') {
      reverted.add(prKey(e.pr));
    }
  }
  for (const e of inWindow) {
    if (e.kind !== 'pr.merged' || e.pr.deployedToProduction !== true) continue;
    const key = prKey(e.pr);
    if (seenPrs.has(key)) continue;
    seenPrs.add(key);
    const atMs = Date.parse(e.ts);
    const iso = new Date(atMs).toISOString();
    const agent = e.agent;
    const cell = byAgent.get(agent) ?? {
      agent, shipped: 0, qualitySum: 0, days: new Set<string>(),
      firstSeen: iso, lastSeen: iso, reverted: 0, followUpFixes: 0,
      ciNotFirstTry: 0, reviewFindings: 0, ratings: 0, ratingSum: 0,
    };
    cell.shipped += 1;
    cell.qualitySum += quality(e.pr, ratings.get(key) ?? [], reverted.has(key));
    cell.days.add(utcDayOf(atMs));
    cell.firstSeen = iso < cell.firstSeen ? iso : cell.firstSeen;
    cell.lastSeen = iso > cell.lastSeen ? iso : cell.lastSeen;
    if (reverted.has(key)) cell.reverted += 1;
    cell.followUpFixes += e.pr.followUpFixes ?? 0;
    if (e.pr.ciPassedFirstTry === false) cell.ciNotFirstTry += 1;
    cell.reviewFindings += e.pr.reviewFindings ?? 0;
    const joined = ratings.get(key) ?? [];
    cell.ratings += joined.length;
    cell.ratingSum += joined.reduce((a, b) => a + b, 0);
    byAgent.set(agent, cell);
  }

  fold.cells = [...byAgent.values()].sort((a, b) =>
    a.qualitySum / a.shipped - b.qualitySum / b.shipped || b.shipped - a.shipped || a.agent.localeCompare(b.agent));
  return fold;
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

const NO_CHANGE = 'If the window has rolled forward, the agent\'s shipped output recovered on its own, the low scores trace to one bad batch or task family the fleet already absorbed, the quality signals are a measurement artifact (one rubric\'s ratings, followUpFixes counting normal iteration, PRs merged before their ratings landed), or the cause is owner-side state this repo does not own — report no-change and name the evidence.';

function seenText(firstSeen: string, lastSeen: string): string {
  return firstSeen === lastSeen
    ? ` First recorded ${firstSeen}.`
    : ` First recorded ${firstSeen}, last ${lastSeen}.`;
}

function coverageNote(fold: TelemetryQualityFold, invalidRows: number): string {
  const notes: string[] = [];
  if (fold.skippedRows > 0) notes.push(`${fold.skippedRows} journal row(s) fell outside the window and were not folded`);
  if (invalidRows > 0) notes.push(`${invalidRows} journal line(s) failed the recordEvent contract and were not folded`);
  return notes.length > 0 ? ` ${notes.join('; ')}.` : '';
}

function agentPrompt(cell: TelemetryQualityCell, fold: TelemetryQualityFold, journal: { truncated: boolean }, invalidRows: number, journalLabel: string, windowDays: number): string {
  const mean = Math.round((cell.qualitySum / cell.shipped) * 1000) / 1000;
  const daySpan = cell.days.size === 1 ? 'one UTC day' : `${cell.days.size} distinct UTC days`;
  const adverse: string[] = [];
  if (cell.reverted > 0) adverse.push(`${cell.reverted} of them later recorded a revert (quality 0)`);
  if (cell.followUpFixes > 0) adverse.push(`${cell.followUpFixes} follow-up fix(es) across the shipped PRs`);
  if (cell.ciNotFirstTry > 0) adverse.push(`${cell.ciNotFirstTry} without first-try CI green`);
  if (cell.reviewFindings > 0) adverse.push(`${cell.reviewFindings} recorded review finding(s) by the Devin review gate`);
  if (cell.ratings > 0) adverse.push(`${cell.ratings} rating(s) averaging ${(cell.ratingSum / cell.ratings).toFixed(2)} of 5`);
  const adverseText = adverse.length > 0 ? ` Recorded adverse detail: ${adverse.join('; ')}.` : ' No revert, follow-up-fix, CI-retry, review-finding or rating detail was recorded on the shipped PRs — the low mean comes from the base score and coverage terms alone.';
  return [
    `Phantom's agent-quality telemetry keeps recording '${clip(cell.agent, 80)}' shipping production-deployed PRs whose measured quality stays below the fleet's own bar — the self-improvement signal this backlog exists for.`,
    '',
    `${cell.shipped} production-shipped PR(s) attributed to '${clip(cell.agent, 80)}' landed inside the ${windowDays}-day window across ${daySpan}${seenText(cell.firstSeen, cell.lastSeen)} Mean measured quality ${mean} — under the 0.5 bar gatherProposals' metrics-quality proposal already uses for "improve PR quality" work.${adverseText}${journal.truncated ? ' The bounded journal tail read dropped older rows, so these counts are a lower bound.' : ''}${coverageNote(fold, invalidRows)}`,
    '',
    `The evidence is ${journalLabel} — the append-only telemetry journal recordEvent (src/core/metrics/telemetry.ts) writes one v1 row per session/usage/tool/decision/pr event under $ASHLR_HOME/metrics (ashlrHome()'s resolution: $ASHLR_HOME when absolute, else ~/.ashlr), attributed by agent/model/repo/owner; pr.merged rows count only when deployedToProduction is true, exactly as rollup() counts shipped work. Its only consumer until now was gatherProposals' metrics-quality proposal (src/core/improve/loop.ts), which reaches the backlog only on a manual 'phm improve discover' — the scheduler's autoDiscover never passes proposals — and no backlog feed folded the journal, so recurring low-quality agent output never became scheduled work. Quality is scoring.ts's quality(): a 0.75 base, +0.1 first-try CI green, −0.15 per follow-up fix, a bounded coverage bonus, blended with pr.rated ratings, and 0 for a reverted PR; this fold applies the same function to the same in-window rows.`,
    '',
    `Find why this agent's shipped PRs keep measuring poorly: compare its recent merged PRs' review findings, follow-up fixes, CI retries and ratings against the fleet's other agents ('phm metrics' reports and the journal itself carry the same attribution), check whether the agent's prompt, model tier or task mix changed recently, and whether the low scores are a measurement artifact rather than real quality loss. If the window has rolled forward, the agent's output recovered, the cause is pinned ops machinery or owner-side state this repo does not own — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function agentItem(cell: TelemetryQualityCell, fold: TelemetryQualityFold, journal: { truncated: boolean }, invalidRows: number, journalLabel: string, windowDays: number, repo: string): CloudBacklogItem {
  const mean = Math.round((cell.qualitySum / cell.shipped) * 1000) / 1000;
  const title = `Agent '${clip(cell.agent, 60)}' keeps shipping low-quality PRs (mean ${mean})`;
  return {
    id: `telemetry-quality-${sha(`agent-quality:${cell.agent}`)}`,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt: agentPrompt(cell, fold, journal, invalidRows, journalLabel, windowDays),
    area: 'agent-quality',
    priority: 2,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

function journalPrompt(state: string, journalLabel: string): string {
  return [
    `Phantom's agent-quality telemetry journal cannot be read — session, usage, decision and PR outcome evidence is unmeasurable until it recovers, and the metrics-quality signal this backlog folds stays blind.`,
    '',
    `The evidence is ${journalLabel}: the bounded tail read (readLedgerTail in src/core/router/outcomes.js — the same no-follow, symlink-refusing reader the sibling feeds use) reported '${state}'. 'unreadable' covers a symlink at the final path component, a failed open/stat or a size race; 'not-file' means something other than a regular file sits at the journal path. recordEvent (src/core/metrics/telemetry.ts) creates the file 0600 with O_APPEND|O_NOFOLLOW inside $ASHLR_HOME/metrics (ashlrHome(): $ASHLR_HOME when absolute, else ~/.ashlr; ensurePrivateDirectory makes the dirs 0700).`,
    '',
    `Find why the journal cannot be read: check the Phantom home resolution ($ASHLR_HOME absolute else ~/.ashlr), the metrics/ directory's existence and 0700 mode, file ownership (the writer refuses a file not owned by the current uid or with nlink != 1), disk space, and whether a foreign process replaced the file with a symlink or non-regular file. If telemetry recording is simply unused on this install the journal may legitimately never have been created — but 'missing' emits nothing, so this item means the path exists yet cannot be trusted; if the cause is pinned ops machinery, host state or owner-only — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function journalItem(state: string, journalLabel: string, repo: string): CloudBacklogItem {
  return {
    id: 'telemetry-quality-journal',
    title: `Agent-quality telemetry journal is ${state === 'not-file' ? 'not a regular file' : 'unreadable'}`,
    prompt: journalPrompt(state, journalLabel),
    area: 'agent-quality',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

function corruptPrompt(invalidRows: number, journalLabel: string, truncated: boolean): string {
  return [
    `Phantom's agent-quality telemetry journal keeps recording rows that fail the writer's own contract — ${invalidRows} line(s) inside the retained tail did not parse as recordEvent v1 events, so the quality fold is reading a partially corrupt journal.`,
    '',
    `The evidence is ${journalLabel}: the bounded tail read returned ${invalidRows} contract-failing line(s)${truncated ? ' (the tail is truncated, so older corruption may exist beyond it)' : ''}. The writer's contract is strict — schema v1, bounded id/ts, the closed kind vocabulary, the attribution field set and per-kind required fields (src/core/metrics/telemetry.ts validInput) — so a failing line is either a torn append, a foreign writer appending to the journal, or a schema drift between an older writer and the current reader.`,
    '',
    `Find what is writing malformed rows: check the journal's tail for the failing line shapes ('tail -c' the file or read the last lines), whether a second process appends to metrics/events.jsonl outside recordEvent (which opens O_APPEND|O_NOFOLLOW after validating the whole row), whether a schema-version bump landed without a reader update, and whether disk-full or crash-torn writes left partial lines. Corrupt rows are skipped, never folded — the agent-quality cells quote only contract-valid evidence — but a journal this damaged means the metrics-quality signal is quietly incomplete. If the corruption was a one-off already rotated past the tail, report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function corruptItem(invalidRows: number, journalLabel: string, truncated: boolean, repo: string): CloudBacklogItem {
  return {
    id: 'telemetry-quality-corrupt',
    title: `Agent-quality telemetry journal keeps recording contract-failing rows`,
    prompt: corruptPrompt(invalidRows, journalLabel, truncated),
    area: 'agent-quality',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

/**
 * Backlog items for agent-quality telemetry evidence that keeps measuring
 * low. Total: a withheld journal read other than missing, another
 * repository, or any unexpected failure yields the health item or no
 * items rather than throwing into discovery.
 */
export async function telemetryQualityBacklogItems(opts: TelemetryQualityItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const journalPath = opts.journalPath ?? join(ashlrHome(), 'metrics', 'events.jsonl');
    const journalLabel = opts.journalPath ?? ashlrHomePath('metrics', 'events.jsonl');
    const journal = opts.journal !== undefined
      ? opts.journal
      : await readLedgerTail(journalPath, TELEMETRY_JOURNAL_MAX_BYTES).catch((): LedgerTailRead => ({ state: 'unreadable' }));
    if (journal.state === 'missing') return [];
    if (journal.state !== 'read') return [journalItem(journal.state, journalLabel, repo)];

    const { events, invalidRows } = parseTelemetryQualityText(journal.text);
    const fold = foldTelemetryQualityEvents(events, {
      nowMs: (opts.now ?? new Date()).getTime(),
      windowMs: opts.windowMs,
    });

    const items: CloudBacklogItem[] = [];
    if (invalidRows >= TELEMETRY_QUALITY_CORRUPT_MIN_ROWS) {
      items.push(corruptItem(invalidRows, journalLabel, journal.truncated, repo));
    }
    const recurring = fold.cells.filter((cell) =>
      cell.shipped >= TELEMETRY_QUALITY_MIN_SHIPPED &&
      cell.days.size >= TELEMETRY_QUALITY_MIN_DAYS &&
      cell.qualitySum / cell.shipped < TELEMETRY_QUALITY_MAX);
    const limit = Math.max(1, Math.min(opts.limit ?? TELEMETRY_QUALITY_BACKLOG_MAX_ITEMS, TELEMETRY_QUALITY_ITEM_HARD_MAX));
    const windowDays = Math.round((opts.windowMs ?? TELEMETRY_QUALITY_WINDOW_MS) / 86_400_000);
    for (const cell of recurring.slice(0, Math.max(0, limit - items.length))) {
      items.push(agentItem(cell, fold, journal, invalidRows, journalLabel, windowDays, repo));
    }
    return items;
  } catch {
    return [];
  }
}
