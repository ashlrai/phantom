/**
 * resource-live sidecar health → self-improvement backlog items.
 *
 * `phm usage resource-live` — run by hand or by the daemon's capacity
 * publisher every cycle — is the only writer of
 * state/resource-live.json under the runs directory (~/.ashlr-runs or
 * $ASHLR_RUNS_DIR): one resource-live.v1 document holding every
 * allowance's latest reading (a verified measurement, or a recorded
 * reason it has none), the per-allowance poll schedule, the last
 * verified samples and the burn-down/reset-rule projections. The same
 * pass rewrites state/resource-live-history.json (the 7-day,
 * 2016-point-per-allowance series planBurnDown's pace and exhaustion
 * math reads) and state/resource-evidence.json (custom-source
 * observations plus the codex reset-bank status).
 *
 * Every quota consumer reads these files through tolerant parsers:
 * parseResourceLiveSidecar drops anything off-contract to "no prior
 * state", readPrivateJson returns null for missing, oversized,
 * symlinked or malformed files, and lane-allowance treats a reading
 * older than RESOURCE_LIVE_STALE_MS as not current. The failure modes
 * that matter are exactly the ones no journal records:
 *
 *   - the refresh schedule the sidecar itself commits to
 *     (next_poll_at) passing unmet — the daemon publisher stopped,
 *     was refused (ASHLR_DAEMON_CAPACITY_PUBLISHER=0 is a deliberate
 *     hold), or every pass is erroring (logged once via deps.log);
 *   - the file outgrowing the 512 KiB reader cap, turning into
 *     invalid JSON, or drifting off the v1 contract — every reader
 *     then sees "no state" while the file looks present;
 *   - one allowance's verified evidence stopping while the loop
 *     stays fresh — a provider sign-in expiry, a dead probe, parser
 *     drift — recorded only as the sidecar's latest unverified
 *     reason plus the gap in its own history;
 *   - the 7-day history file losing samples the sidecar still
 *     carries — burn-down pace/exhaustion projections silently read
 *     a shorter window than exists;
 *   - the codex reset-bank status row reporting the bank unreadable
 *     inside the consumer's own 15-minute currency bound — the
 *     'use-reset-now' proposal can never fire;
 *   - resource-evidence.json itself going unreadable — every custom
 *     source and the reset-bank write path goes dark, and the next
 *     updateEvidence throws on the invalid existing file.
 *
 * Until now none of these files had a reader in the improvement
 * backlog: `phm usage resource-live`, `phm usage live`, `phm route`
 * posture and the world model's pace projections all consume the
 * sidecar, but a dark allowance, a stalled refresh or a drifted
 * contract never became work. resourceLiveBacklogItems folds the
 * recorded state into discoverBacklog so `phm improve discover` and
 * the scheduler's autoDiscover queue the investigation like the
 * sibling fleet-evidence feeds beside it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The three state files are read once each through
 *    readLedgerFile's bounded no-follow read; nothing is written and
 *    no provider, process or network is touched. A missing,
 *    unreadable or non-regular file yields no evidence — a fresh
 *    install whose first tick has not landed, or a feature never
 *    enabled, simply has nothing to say.
 *  - The writer's contract is enforced, never guessed.
 *    resourceLiveSidecarProblems names every deviation from the
 *    engine's own shape — resource-live.v1 schema, the writer
 *    literal, strict ISO generated_at/next_poll_at, a non-empty
 *    readings array whose rows this build's reader schema accepts,
 *    and the projection objects the type declares. Off-shape JSON
 *    that still parses (wrong schema, scalar, array) is foreign
 *    evidence at an owned path and is flagged; unparseable JSON is
 *    flagged only when the bounded read itself succeeded, because
 *    readLedgerFile cannot prove which of missing/oversized/
 *    unreadable produced a non-'read' state.
 *  - Freshness gates what "current" means. Per-allowance and
 *    history-file cells run only while generated_at is inside
 *    RESOURCE_LIVE_SIDECAR_FRESH_MS and not in the future — an older
 *    sidecar means the whole loop is dark and the schedule cell owns
 *    that story; per-allowance readings are then frozen artifacts,
 *    not live failures. Verified readings are never folded:
 *    observed_at staleness is the consumer's own stale_after check,
 *    and a daily-cadence official source can legitimately serve
 *    day-old observations.
 *  - Recurrence is corroborated, never assumed. An unverified
 *    reason alone is one poll's verdict; the item needs the
 *    allowance's own recorded verified history — the sidecar's
 *    last-12 samples plus the 7-day file's points — to show evidence
 *    stopped: past RESOURCE_LIVE_DARK_MS outright, or past
 *    RESOURCE_LIVE_RECENT_DARK_MS while the allowance is still being
 *    polled (last_polled_at inside RESOURCE_LIVE_POLL_FRESH_MS) and
 *    the recorded reason is not the designed 'window-reset'
 *    transient. Allowances whose sources never produced a verified
 *    sample in the window have no recorded regression and stay
 *    silent — unknown stays unknown.
 *  - Expired allowances are designed endings, not failures: catalog
 *    entries whose expires_at has passed (devin-flash after
 *    2026-12-01T05:00Z) are skipped entirely.
 *  - Dedup is downstream. Item ids hash constant cell keys — one
 *    per schedule, contract, history, reset-status and evidence
 *    verdict, one per allowance id — so a refresh re-derives the
 *    same ids while the condition persists and a recovered source
 *    simply stops re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerFile } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';
import { codexResetBankUpgradeHint } from '../usage/resource-live/banked-resets.js';
import { IDLE_POLL_MS } from '../usage/resource-live/cadence.js';
import { readCustomResources } from '../usage/resource-live/custom.js';
import { parseResourceHistory, parseResourceLiveSidecar } from '../usage/resource-live/store.js';
import {
  CODEX_RESET_BANK_UNKNOWN_REASONS, RESOURCE_LIVE_ALLOWANCES, RESOURCE_LIVE_SCHEMA, RESOURCE_LIVE_STALE_MS,
  type CodexResetBankUnknownReason, type ResourceHistoryFile, type ResourceLiveAllowance,
} from '../usage/resource-live/types.js';

/** The fleet's own repository label: sidecar evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Reader cap on state/resource-live.json — store.ts's MAX_SIDECAR_BYTES, mirrored so 'too-large' names the bound consumers hit. */
const SIDECAR_MAX_BYTES = 512 * 1024;
/** Reader cap on state/resource-live-history.json — store.ts's 8 MiB bound. */
const HISTORY_MAX_BYTES = 8 * 1024 * 1024;
/** Reader cap on state/resource-evidence.json — store.ts's MAX_EVIDENCE_BYTES. */
const EVIDENCE_MAX_BYTES = 16 * 1024;
/** The engine's writer literal for state/resource-live.json (engine.ts's sidecar object). */
const SIDECAR_WRITER = 'phm usage resource-live';
/** The evidence file's own schema literal (store.ts's fileSchema). */
const EVIDENCE_SCHEMA = 'resource-evidence.v1';
/** Journal path under the runs dir: state/resource-live.json, the engine's only output. */
export const RESOURCE_LIVE_SIDECAR_RELATIVE = join('state', 'resource-live.json');
/** Sibling path: state/resource-live-history.json, the 7-day verified series. */
export const RESOURCE_LIVE_HISTORY_RELATIVE = join('state', 'resource-live-history.json');
/** Sibling path: state/resource-evidence.json, custom-source observations and the reset-bank status. */
export const RESOURCE_LIVE_EVIDENCE_RELATIVE = join('state', 'resource-evidence.json');
/** next_poll_at this far past means ~3 missed idle poll cycles — the scheduled refresh is not landing. */
export const RESOURCE_LIVE_OVERDUE_MS = 3 * IDLE_POLL_MS;
/** next_poll_at may lead generated_at by about one idle interval plus tick slack; triple it as the anomaly bound. */
export const RESOURCE_LIVE_SCHEDULE_LEAD_MAX_MS = 3 * IDLE_POLL_MS;
/** generated_at bound for "the loop is alive": ~3 idle cycles covers scheduling slack and a slow tick. */
export const RESOURCE_LIVE_SIDECAR_FRESH_MS = 3 * IDLE_POLL_MS;
/** Verified-evidence gap that counts as dark outright. */
export const RESOURCE_LIVE_DARK_MS = 24 * 3_600_000;
/** Shorter gap that still counts while the allowance is being polled and failing now. */
export const RESOURCE_LIVE_RECENT_DARK_MS = 2 * 3_600_000;
/** last_polled_at bound for "still being polled" — covers the idle cadence plus tick slack. */
export const RESOURCE_LIVE_POLL_FRESH_MS = 45 * 60_000;
/** Allowance cells per call — the catalog is ~20 rows; four keeps one refresh from flooding the backlog. */
export const RESOURCE_LIVE_MAX_ALLOWANCE_ITEMS = 4;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Recorded schema strings are untrusted; flatten, scrub and cap before quoting. */
const MAX_SCHEMA_CHARS = 64;

export interface ResourceLiveBacklogItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding state/resource-live*.json; $ASHLR_RUNS_DIR wins when non-empty, else ~/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir and the custom-resources file (default: os.homedir()). */
  homeDir?: string;
  /** Sidecar override (default: <runsDir>/state/resource-live.json). */
  sidecarPath?: string;
  /** History override (default: <runsDir>/state/resource-live-history.json). */
  historyPath?: string;
  /** Evidence override (default: <runsDir>/state/resource-evidence.json). */
  evidencePath?: string;
  /** Clock judging freshness and evidence ages (default: now). */
  now?: Date;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Strict ISO instant — the same round-trip rule store.ts's `instant` schema enforces. */
const strictInstantMs = (value: unknown): number | null => {
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value ? ms : null;
};

/** Journal/state strings are untrusted text; flatten runs of whitespace, scrub and cap before quoting. */
const quoted = (value: string, max = MAX_SCHEMA_CHARS): string =>
  scrubSecrets(value.replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim()).slice(0, max);

const iso = (ms: number): string => new Date(ms).toISOString();

/** Coarse human span for prompt text ('3 hours', '2 days'); exact instants ride alongside. */
function span(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 90) return `${Math.max(1, minutes)} minutes`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} hours`;
  return `${Math.round(hours / 24)} days`;
}

/**
 * Pure: every deviation of a parsed sidecar document from the engine's
 * own resource-live.v1 contract, as quotable problem strings. Empty
 * means the document carries the shape consumers were built against.
 * A non-v1 schema short-circuits: deeper checks are meaningless across
 * versions, and the schema value itself is the evidence.
 */
export function resourceLiveSidecarProblems(raw: unknown): string[] {
  if (!isRecord(raw)) return ['the file is not a JSON object'];
  const schema = raw['schema'];
  if (schema !== RESOURCE_LIVE_SCHEMA) {
    return [`schema is ${typeof schema === 'string' ? `'${quoted(schema)}'` : 'missing or not a string'}, not '${RESOURCE_LIVE_SCHEMA}'`];
  }
  const problems: string[] = [];
  if (raw['writer'] !== SIDECAR_WRITER) problems.push(`writer is ${typeof raw['writer'] === 'string' ? `'${quoted(raw['writer'], 80)}'` : 'missing or not a string'}, not '${SIDECAR_WRITER}'`);
  if (strictInstantMs(raw['generated_at']) === null) problems.push('generated_at is missing or not a strict ISO instant');
  if (strictInstantMs(raw['next_poll_at']) === null) problems.push('next_poll_at is missing or not a strict ISO instant');
  if (!Array.isArray(raw['readings']) || raw['readings'].length === 0) problems.push('readings is missing, not an array, or empty');
  for (const field of ['burn_down', 'reset_rule', 'poll', 'history'] as const) {
    if (!isRecord(raw[field])) problems.push(`${field} is missing or not an object`);
  }
  return problems;
}

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const cellId = (cell: string, key: string): string =>
  `resource-live-${cell}-${createHash('sha256').update(`${cell}:${key}`).digest('hex').slice(0, 16)}`;

/** Catalog expiry is a designed ending: an expires_at at or before now means the allowance is done, not dark. */
function allowanceExpired(allowance: ResourceLiveAllowance, nowMs: number): boolean {
  const at = allowance.expires_at;
  if (typeof at !== 'string') return false;
  const ms = Date.parse(at);
  return Number.isFinite(ms) && ms <= nowMs;
}

const isCustomAllowance = (allowance: ResourceLiveAllowance): boolean => allowance.custom !== undefined;

/** Newest verified-evidence instant across the sidecar's own samples and the 7-day file's points; null when neither exists. */
function lastEvidenceMs(
  samples: readonly { observed_at: string }[],
  points: readonly { observed_at: string }[],
): number | null {
  let best: number | null = null;
  for (const row of [samples.at(-1), points.at(-1)]) {
    if (row === undefined) continue;
    const ms = Date.parse(row.observed_at);
    if (Number.isFinite(ms) && (best === null || ms > best)) best = ms;
  }
  return best;
}

interface AllowanceCandidate {
  id: string;
  label: string;
  lane: string | null;
  custom: boolean;
  reason: string;
  darkMs: number;
  lastEvidence: number;
  sidecarSamples: number;
  filePoints: number;
  lastPollMs: number | null;
}

const REASON_GUIDANCE: Record<string, string> = {
  'needs-signin': 'the source is reporting an expired or missing session — re-authentication is an operator action; if it needs the owner, name it rather than working around it',
  'source-error': 'a provider probe threw — check the source\'s own diagnostics and whether the provider API changed',
  'source-timeout': 'a provider probe exceeded its deadline — check provider reachability and whether the deadline is now too tight',
  'invalid-reading': 'a source returned a shape this build\'s reader schema rejects — parser drift; compare the source payload against readingSchema',
  'identity_mismatch': 'the reading came from a different account identity than the lane expects — check which credential the source resolved',
  'non_gui_context': 'the antigravity source ran outside its GUI-resident context — check how the probe was launched',
  'no-supported-source': 'no source is configured for this catalog allowance — a config gap, not a probe failure',
  'source-returned-nothing': 'sources ran but produced nothing usable — check each configured source\'s own output',
};

function allowancePrompt(candidate: AllowanceCandidate, generatedAtMs: number, nowMs: number): string {
  const laneText = candidate.lane === null ? 'no fleet lane' : `lane '${candidate.lane}'`;
  const evidence = candidate.custom
    ? `${candidate.sidecarSamples} sidecar history samples (custom allowances keep no 7-day file series)`
    : `${candidate.sidecarSamples} sidecar samples and ${candidate.filePoints} seven-day history points`;
  const pollText = candidate.lastPollMs === null
    ? 'last_polled_at unrecorded'
    : `last_polled_at ${iso(candidate.lastPollMs)}${candidate.lastPollMs <= nowMs && nowMs - candidate.lastPollMs <= RESOURCE_LIVE_POLL_FRESH_MS ? ' (inside the poll-fresh bound)' : ''}`;
  const guidance = REASON_GUIDANCE[candidate.reason] ?? 'check which source class produced the recorded reason';
  return [
    `Phantom's resource-live sidecar reports ${candidate.label} (${candidate.id}) with no verified reading — recorded reason '${candidate.reason}' — and its verified evidence stopped ${span(candidate.darkMs)} ago.`,
    '',
    `The evidence is state/resource-live.json under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR), schema resource-live.v1, generated_at ${iso(generatedAtMs)} — fresh, so the refresh loop is running and this is a live failure, not a stalled writer. The reading carries verified=false reason='${candidate.reason}'; the newest verified observation it retains is ${iso(candidate.lastEvidence)} backed by ${evidence}; ${pollText}. ${candidate.custom ? 'Custom allowances have no resource-live-history.json series — the sidecar samples are the whole recorded window.' : ''}`,
    '',
    `The allowance feeds ${laneText}: lane-allowance, the usage sensor report, fleet resource posture and the world model's pace/burn-down projections all read this sidecar, so an unverified reading leaves that lane's quota unknown — dispatch and routing fall back to whatever they do with missing evidence.`,
    '',
    `Find which side owns the failure before changing anything: ${guidance}. ` +
    '`phm usage resource-live --json` runs one pass by hand and rewrites the sidecar — if it now shows a verified reading the failure was transient, report no-change and name the evidence. If the allowance\'s catalog expires_at has passed the ending is designed, report no-change. If the cause is a provider session only the operator can renew, or host state outside this repository, name it for the owner rather than editing around it.',
  ].join('\n');
}

function schedulePrompt(direction: 'overdue' | 'lead', generatedAtMs: number, nextPollMs: number, nowMs: number, rawNextPoll: string): string {
  const detail = direction === 'overdue'
    ? `next_poll_at ${iso(nextPollMs)} passed ${span(nowMs - nextPollMs)} ago — the refresh the sidecar committed to did not land`
    : `next_poll_at ${iso(nextPollMs)} is ${span(nextPollMs - generatedAtMs)} after generated_at ${iso(generatedAtMs)} — every allowance's poll interval caps at ${span(IDLE_POLL_MS)}, so the writer committed an absurd wake`;
  return [
    `Phantom's resource-live sidecar records a refresh schedule that is not being kept — the live quota evidence routing reads has stopped updating.`,
    '',
    `The evidence is state/resource-live.json under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR), schema resource-live.v1, written by \`phm usage resource-live\` ticks driven by the daemon capacity publisher. generated_at ${iso(generatedAtMs)}; the file's own next_poll_at field is '${quoted(rawNextPoll, 80)}'. ${detail}.`,
    '',
    `Every reading in the sidecar goes stale at RESOURCE_LIVE_STALE_MS (15 minutes) — lane-allowance treats older readings as not current, and the world model's pace/burn-down projections freeze at the last tick. The refresh loop is the only thing keeping them alive.`,
    '',
    `Find which side owns the failure before changing anything: check whether the daemon capacity publisher is running at all (a dead daemon is a different failure the tick journals own — say so if the evidence points there); check daemonCapacityPublisherRefusal's gates — ASHLR_IN_DAEMON, VITEST/NODE_ENV=test, and the deliberate ASHLR_DAEMON_CAPACITY_PUBLISHER=0 hold — a deliberate env hold is a no-change naming it; refreshResourceLive errors are logged once via deps.log so check the daemon log for the recorded failure; ResourceLiveBusyError is excluded as transient. \`phm usage resource-live --json\` runs one pass by hand — if it refreshes generated_at the engine is fine and the daemon loop is the broken part. A sleeping host delays timers legitimately — if the gap matches a sleep window, report no-change naming it.`,
  ].join('\n');
}

function contractPrompt(problems: readonly string[], state: string): string {
  const listed = problems.slice(0, 8).map(problem => `- ${problem}`).join('\n');
  return [
    `Phantom's resource-live sidecar is not the resource-live.v1 document this build's readers expect — parseResourceLiveSidecar drops it whole, so every consumer sees "no prior state" and all allowances read unknown while the file looks present.`,
    '',
    `The evidence is state/resource-live.json under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR). Bounded read state: ${state}. Contract deviations recorded:`,
    listed,
    '',
    `The writer is \`phm usage resource-live\` (engine.ts's runResourceLiveTick); readers are parseResourceLiveSidecar in store.ts plus every consumer of the sidecar — lane-allowance, the sensor report, fleet resource posture, the world model's pace projections and \`phm usage live\`. A file that parses but fails this contract contributes nothing anywhere: quota evidence is silently dark.`,
    '',
    `Find which side owns the failure before changing anything: compare the file's actual contents against the ResourceLiveSidecar type and the engine's write path — a writer/reader version skew across a phm upgrade, a foreign file at an owned path, or a hand-edited/truncated document are the likely shapes. If the sidecar now validates — a transient mid-write or a since-upgraded build — report no-change naming the evidence. If the writer is ops-side or the skew needs a release decision, name it rather than patching the reader to guess.`,
  ].join('\n');
}

function historyPrompt(mismatched: readonly string[], state: string, parseFailed: boolean): string {
  const ids = mismatched.slice(0, 6).join(', ');
  const more = mismatched.length > 6 ? ` and ${mismatched.length - 6} more` : '';
  return [
    `Phantom's 7-day resource-live history file is missing recent samples the sidecar still records — burn-down pace and exhaustion projections are reading a shorter window than exists.`,
    '',
    `The evidence is state/resource-live-history.json under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR), schema resource-live.history.v1, rewritten by the same \`phm usage resource-live\` pass that writes the sidecar. Bounded read state: ${state}${parseFailed ? ' and the document is not valid JSON' : ''}. The sidecar's own history still carries recent verified samples for ${mismatched.length} built-in allowance(s) — ${ids}${more} — while the parsed file holds zero points for them inside the 7-day window.`,
    '',
    `planBurnDown needs at least two same-window samples for observed_rate_per_hour, projected_unused and exhaustAt; with the file dark those cells read pace 'unknown' and the spend order degrades to unmeasured — silently, because the sidecar itself still looks fresh.`,
    '',
    `Find which side owns the failure before changing anything: check the file's size against the 8 MiB readPrivateJson cap (an oversized file reads as null and the next append restarts from empty — a flap, not a fix); check whether appendResourceHistory's write is failing (disk, permissions, the state dir); check for schema drift against resource-live.history.v1. If the file now holds the samples — a transient write gap a later tick repaired — report no-change naming the evidence.`,
  ].join('\n');
}

function resetStatusPrompt(reason: CodexResetBankUnknownReason, observedAtMs: number, nowMs: number): string {
  const hint = codexResetBankUpgradeHint(reason);
  return [
    `Phantom's codex reset-bank probe keeps reporting the bank unreadable — banked-reset proposals cannot fire while this stands.`,
    '',
    `The evidence is state/resource-evidence.json under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR), key 'codex-personal-reset-status': observed_at ${iso(observedAtMs)} (${span(nowMs - observedAtMs)} ago — inside the consumer's own ${span(RESOURCE_LIVE_STALE_MS)} currency bound) with unknown_reason '${reason}'. readBankedResets honors the reason only while the row stays fresh, and planBankedReset's 'use-reset-now' proposal needs grants a successful bank read produces — so every burn_down.banked_resets cell reads unknown_reason and no reset is ever proposed.`,
    '',
    hint !== undefined ? `The recorded reason carries the writer's own remediation: ${hint}` : `The recorded reason is '${reason}' — the closed vocabulary is codex-cli-too-old, codex-cli-version-unknown and codex-reset-bank-unavailable.`,
    '',
    `Find which side owns the failure before changing anything: check the codex CLI version on this host against CODEX_RESET_BANK_MIN_VERSION for the too-old reason; check whether the codex app-server still returns the resetBank field the probe reads; check whether the probe path itself is erroring before it can publish. If the status row now reads unknown_reason=null — the bank is readable again — report no-change naming the evidence. If the fix is a CLI upgrade or host state outside this repository, name it.`,
  ].join('\n');
}

function evidencePrompt(problem: string, state: string): string {
  return [
    `Phantom's resource-evidence.json is not readable as resource-evidence.v1 — every custom resource source and the codex reset-bank write path goes dark, and the next updateEvidence throws on the invalid existing file.`,
    '',
    `The evidence is state/resource-evidence.json under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR). Bounded read state: ${state}; contract deviation: ${problem}. The file carries custom-source observations (customResourceSources reads it for every custom: allowance) and the codex-personal-resets / codex-personal-reset-status rows readBankedResets and the sidecar's burn_down.banked_resets depend on.`,
    '',
    `readResourceEvidenceFile returns null for this file, so every custom source returns nothing (custom readings go unverified) and publishCodexResetBank's updateEvidence hits 'Invalid existing resource-evidence.v1 file' on its next write — the evidence store is frozen until the file is repaired or removed.`,
    '',
    `Find which side owns the failure before changing anything: inspect the file's size against the 16 KiB cap and its contents against the {schema:'resource-evidence.v1', readings:{...}} shape — version skew, a foreign write or corruption are the likely causes. If the file now validates, report no-change naming the evidence. Repairing or deleting live state is an operator decision — name it rather than editing ~/.ashlr-runs from a session.`,
  ].join('\n');
}

/**
 * Backlog items for the resource-live sidecar's recorded health.
 * Total: any read or parse failure yields no items rather than
 * throwing into discovery.
 */
export async function resourceLiveBacklogItems(opts: ResourceLiveBacklogItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    // Same precedence the sibling fleet-evidence feeds apply: explicit
    // dir, then a non-empty ASHLR_RUNS_DIR, then ~/.ashlr-runs.
    const envRuns = process.env['ASHLR_RUNS_DIR']?.trim();
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns !== '' ? envRuns : join(home, '.ashlr-runs'));
    const nowMs = (opts.now ?? new Date()).getTime();
    const sidecarPath = opts.sidecarPath ?? join(runsDir, RESOURCE_LIVE_SIDECAR_RELATIVE);
    const historyPath = opts.historyPath ?? join(runsDir, RESOURCE_LIVE_HISTORY_RELATIVE);
    const evidencePath = opts.evidencePath ?? join(runsDir, RESOURCE_LIVE_EVIDENCE_RELATIVE);

    const items: CloudBacklogItem[] = [];
    const repoField = CLOUD_REPO_PATTERN.test(repo) ? { repo } : {};
    const push = (cell: string, key: string, title: string, prompt: string): void => {
      items.push({ id: cellId(cell, key), title: title.slice(0, MAX_TITLE_CHARS), prompt, area: 'resource-live', priority: 3, ...repoField });
    };

    // --- state/resource-live.json: contract, then schedule, then (when fresh) per-allowance + history cells ---
    const sidecarRead = await readLedgerFile(sidecarPath, SIDECAR_MAX_BYTES);
    const JSON_FAILED = Symbol('json-parse-failed');
    let sidecarRaw: unknown = JSON_FAILED;
    let sidecarOk = false;
    if (sidecarRead.state === 'too-large') {
      push('contract', 'sidecar', 'state/resource-live.json exceeds the 512 KiB reader cap — every consumer reads it as absent',
        contractPrompt([`the bounded read reports 'too-large' — the file is over the ${SIDECAR_MAX_BYTES}-byte cap every reader applies`], `too-large (over ${SIDECAR_MAX_BYTES} bytes)`));
    } else if (sidecarRead.state === 'read') {
      try {
        sidecarRaw = JSON.parse(sidecarRead.text);
      } catch {
        // stays JSON_FAILED
      }
      if (sidecarRaw === JSON_FAILED) {
        push('contract', 'sidecar', 'state/resource-live.json is not valid JSON — every consumer reads it as absent',
          contractPrompt(['the bounded read succeeded but JSON.parse failed — the document is corrupt'], 'read but unparseable'));
      } else {
        const problems = resourceLiveSidecarProblems(sidecarRaw);
        if (problems.length > 0) {
          const first = problems[0]!;
          push('contract', 'sidecar', `state/resource-live.json fails the resource-live.v1 contract (${first})`, contractPrompt(problems, 'read'));
        } else {
          sidecarOk = true;
        }
      }
    }
    // 'missing' | 'unreadable' | 'not-file' — no evidence the file should exist.

    if (sidecarOk) {
      const custom = await readCustomResources().catch(() => [] as Awaited<ReturnType<typeof readCustomResources>>);
      const parsed = parseResourceLiveSidecar(sidecarRaw, custom);
      const generatedAtMs = strictInstantMs(parsed.generated_at);
      const nextPollMs = strictInstantMs((sidecarRaw as Record<string, unknown>)['next_poll_at']);

      // Schedule cell: the sidecar's own committed wake vs the clock.
      if (generatedAtMs !== null && nextPollMs !== null) {
        const overdueMs = nowMs - nextPollMs;
        const leadMs = nextPollMs - generatedAtMs;
        if (overdueMs > RESOURCE_LIVE_OVERDUE_MS || leadMs > RESOURCE_LIVE_SCHEDULE_LEAD_MAX_MS) {
          const direction = overdueMs > RESOURCE_LIVE_OVERDUE_MS ? 'overdue' : 'lead';
          push('schedule', 'wake', `Resource-live refresh schedule broken — next_poll_at ${direction === 'overdue' ? 'passed unmet' : 'leads generated_at absurdly'}`,
            schedulePrompt(direction, generatedAtMs, nextPollMs, nowMs, String((sidecarRaw as Record<string, unknown>)['next_poll_at'])));
        }
      }

      // Freshness gate: per-allowance and history cells describe live
      // failures only while the loop is demonstrably running.
      const fresh = generatedAtMs !== null && generatedAtMs <= nowMs && nowMs - generatedAtMs <= RESOURCE_LIVE_SIDECAR_FRESH_MS;
      if (fresh && generatedAtMs !== null) {
        const historyRead = await readLedgerFile(historyPath, HISTORY_MAX_BYTES);
        let historyRaw: unknown = null;
        let historyParseFailed = false;
        if (historyRead.state === 'read') {
          try { historyRaw = JSON.parse(historyRead.text); } catch { historyParseFailed = true; }
        }
        const historyFile: ResourceHistoryFile = parseResourceHistory(historyRaw, nowMs);
        const catalog = new Map<string, ResourceLiveAllowance>([
          ...RESOURCE_LIVE_ALLOWANCES.map(row => [row.id, row] as const),
          ...custom.map(row => [row.id, row] as const),
        ]);

        // Per-allowance cells: unverified readings whose recorded
        // verified history proves the evidence stopped.
        const candidates: AllowanceCandidate[] = [];
        for (const reading of parsed.readings) {
          if (reading.verified) continue;
          const allowance = catalog.get(reading.id);
          if (allowance === undefined || allowanceExpired(allowance, nowMs)) continue;
          const reason = reading.reason;
          if (reason === null || reason === 'window-reset') continue;
          const customRow = isCustomAllowance(allowance);
          const samples = parsed.history[reading.id] ?? [];
          const filePoints = customRow ? [] : (historyFile.allowances[reading.id] ?? []);
          const lastMs = lastEvidenceMs(samples, filePoints);
          if (lastMs === null || lastMs > nowMs) continue;
          const darkMs = nowMs - lastMs;
          const count = Math.max(samples.length, filePoints.length);
          const poll = parsed.poll[reading.id];
          const lastPollMs = poll === undefined ? null : strictInstantMs(poll.last_polled_at);
          const pollFresh = lastPollMs !== null && lastPollMs <= nowMs && nowMs - lastPollMs <= RESOURCE_LIVE_POLL_FRESH_MS;
          if (darkMs > RESOURCE_LIVE_DARK_MS || (count >= 3 && darkMs > RESOURCE_LIVE_RECENT_DARK_MS && pollFresh)) {
            candidates.push({
              id: reading.id, label: reading.label, lane: reading.lane, custom: customRow, reason,
              darkMs, lastEvidence: lastMs,
              sidecarSamples: samples.length, filePoints: filePoints.length, lastPollMs,
            });
          }
        }
        candidates.sort((a, b) => b.darkMs - a.darkMs || a.id.localeCompare(b.id));
        for (const candidate of candidates.slice(0, RESOURCE_LIVE_MAX_ALLOWANCE_ITEMS)) {
          push('allowance', candidate.id,
            `Resource-live ${candidate.id} dark — no verified reading for ${span(candidate.darkMs)}`,
            allowancePrompt(candidate, generatedAtMs, nowMs));
        }

        // History-file cell: the 7-day series lost samples the sidecar still carries.
        const DAY_MS = 24 * 3_600_000;
        const recentSidecarIds = Object.entries(parsed.history)
          .filter(([id, rows]) => {
            const entry = catalog.get(id);
            if (entry === undefined || isCustomAllowance(entry) || rows === undefined) return false;
            return rows.some(sample => {
              const ms = Date.parse(sample.observed_at);
              return Number.isFinite(ms) && ms <= nowMs && nowMs - ms <= 7 * DAY_MS;
            });
          })
          .map(([id]) => id);
        const mismatched = historyRead.state === 'read'
          ? recentSidecarIds.filter(id => (historyFile.allowances[id as keyof ResourceHistoryFile['allowances']] ?? []).length === 0)
          : recentSidecarIds;
        if (mismatched.length >= 3 || (historyRead.state !== 'read' && mismatched.length >= 1)) {
          const stateText = historyRead.state === 'read'
            ? `read${historyParseFailed ? ' but unparseable' : ''}`
            : historyRead.state;
          push('history', 'file', 'Resource-live 7-day history file lost recent samples the sidecar still carries',
            historyPrompt(mismatched, stateText, historyParseFailed));
        }
      }
    }

    // --- state/resource-evidence.json: health, then the reset-bank status row ---
    const evidenceRead = await readLedgerFile(evidencePath, EVIDENCE_MAX_BYTES);
    const EVIDENCE_FAILED = Symbol('evidence-parse-failed');
    let evidenceDoc: unknown = EVIDENCE_FAILED;
    let evidenceProblem: string | null = null;
    const evidenceState = evidenceRead.state;
    let evidenceReadings: Record<string, unknown> | null = null;
    if (evidenceRead.state === 'too-large') {
      evidenceProblem = `the bounded read reports 'too-large' — the file is over the ${EVIDENCE_MAX_BYTES}-byte cap every reader applies`;
    } else if (evidenceRead.state === 'read') {
      try {
        evidenceDoc = JSON.parse(evidenceRead.text);
      } catch {
        evidenceProblem = 'the bounded read succeeded but JSON.parse failed — the document is corrupt';
      }
      if (evidenceProblem === null && evidenceDoc !== EVIDENCE_FAILED) {
        if (!isRecord(evidenceDoc)) evidenceProblem = 'the file is not a JSON object';
        else if (evidenceDoc['schema'] !== EVIDENCE_SCHEMA) evidenceProblem = `schema is ${typeof evidenceDoc['schema'] === 'string' ? `'${quoted(evidenceDoc['schema'])}'` : 'missing or not a string'}, not '${EVIDENCE_SCHEMA}'`;
        else if (!isRecord(evidenceDoc['readings'])) evidenceProblem = 'readings is missing or not an object';
        else evidenceReadings = evidenceDoc['readings'];
      }
    }
    if (evidenceProblem !== null) {
      push('evidence', 'file', 'state/resource-evidence.json is not readable as resource-evidence.v1 — custom sources and the reset bank go dark',
        evidencePrompt(evidenceProblem, evidenceState));
    } else if (evidenceReadings !== null) {
      const statusRow = evidenceReadings['codex-personal-reset-status'];
      if (isRecord(statusRow)) {
        const observedAtMs = strictInstantMs(statusRow['observed_at']);
        const reason = statusRow['unknown_reason'];
        const reasonOk = reason === null
          || (typeof reason === 'string' && (CODEX_RESET_BANK_UNKNOWN_REASONS as readonly string[]).includes(reason));
        if (observedAtMs !== null && observedAtMs <= nowMs
          && nowMs - observedAtMs <= RESOURCE_LIVE_STALE_MS && reasonOk && reason !== null) {
          push('reset-status', 'codex', 'Codex reset bank unreadable — banked-reset proposals cannot fire',
            resetStatusPrompt(reason as CodexResetBankUnknownReason, observedAtMs, nowMs));
        }
      }
    }

    return items;
  } catch {
    return [];
  }
}
