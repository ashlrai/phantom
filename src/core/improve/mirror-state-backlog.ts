/**
 * Fleet mirror state records → self-improvement backlog items.
 *
 * The autonomous lane works ONLY in the fleet's own clones under
 * ~/.ashlr/fleet/mirrors/<owner>__<name> — never in Mason's checkouts
 * (SPEC-310B §2, src/core/fleet/mirrors.ts). Every daemon tick's
 * mirror-prep phase (prepareMirrorsForTick, driven from
 * src/core/fleet/tick-hooks-live.ts) calls ensureMirror for each repo
 * the standing policy's current stage names: fetch origin/<base> and
 * hard-reset an existing valid mirror, clone or quarantine-and-reclone
 * an invalid one, then prepareMirrorDependencies installs the
 * lockfile's toolchain — all under the repo lease, bounded by
 * MIRROR_TICK_PREP_DEADLINE_MS and MIRROR_REPO_PREP_TIMEOUT_MS. An
 * attempt that reaches the sync stage ends in writeMirrorState, which
 * records the verdict to
 * ~/.ashlr/fleet/mirror-state/<owner>__<name>.json — a MirrorStateV1
 * document carrying base, originUrl, createdAt, lastSyncAt,
 * lastSyncOk (null = never synced), headSha (the last successful
 * sync's commit), lastError (scrubbed, bounded), lastAuth and the
 * deps verdict {status installed|none|failed, at, error} — written
 * atomically at mode 0600 under a 0700 directory, deliberately OUTSIDE
 * the clone so agent worktrees cannot reach it.
 *
 * While a mirror is not current the tick reports the repo for pausing
 * ("Its mirror is not current (<reason>)"), cloud-intake skips it
 * (ingestCloudPrs requires lastSyncOk === true and a base), sibling
 * pins refuse it (mirrorSiblingPins requires lastSyncOk === true and
 * the recorded headSha to match the clone's actual HEAD), and
 * maintainer-verify's ensureMirror call is the only other writer —
 * so a mirror stuck failing sync stalls every autonomous job on that
 * repo on stale or missing code. Until now the state directory's only
 * readers were point-in-time surfaces — listMirrors behind `phm
 * mirror` commands, readMirrorState inside ensureMirror and the pin
 * checks, cloud-intake's per-tick gate — a current-state render, never
 * work, and no trend: the record keeps only the LAST attempt's verdict,
 * so a repo failing every tick looks identical to one that failed
 * once. Two degraded states never became backlog items:
 *
 *  - Sync failing. lastSyncOk === false on a record whose lastSyncAt
 *    parses inside the freshness bound is the mirror's most recent
 *    prep attempt ending in failure — the repo is paused until a sync
 *    succeeds. deps.status 'failed' sharpens the class: the git sync
 *    itself succeeded and the dependency install is what failed (or a
 *    sibling pin moved mid-install), versus a fetch/clone/layout
 *    failure. lastAuth 'anonymous' on a repo that needs a token, a
 *    renamed or deleted upstream, a force-pushed base, a full disk or
 *    a poisoned clone are the usual owners; lastError is the writer's
 *    own scrubbed reason.
 *  - Unreadable records. A *.json file that fails the MirrorStateV1
 *    contract — unparseable JSON, v !== 1, a nameWithOwner that is not
 *    the canonical owner/name the writer stores, a basename that is
 *    not that identity's own mirrorSlug (statePath's invariant), or a
 *    file that is not a bounded regular file — reads as null through
 *    readMirrorState,
 *    so the mirror's recorded base, deps verdict and sibling-pin
 *    context silently vanish: ensureMirror treats the mirror as never
 *    prepared and re-resolves everything, and the cockpit's mirror
 *    list shows the repo with no state. The directory sits outside
 *    every clone precisely so only the daemon's own writes land here;
 *    an off-contract file is a torn write or a foreign writer.
 *
 * mirrorStateBacklogItems carries both into discoverBacklog, so
 * `phm improve discover` and the scheduler's autoDiscover queue them
 * like the sibling fleet-evidence sources.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. One bounded directory scan: readdirSync + per-file
 *    lstatSync/readFileSync capped at MIRROR_STATE_RECORD_MAX_BYTES,
 *    no lock, no writes, no network, no git. A missing directory
 *    (mirrors never used on this install) yields no items; an
 *    unlistable one emits the unreadable cell once.
 *  - Freshness is measured, never inferred. A failure record counts
 *    only when lastSyncAt parses and sits inside
 *    MIRROR_STATE_ATTEMPT_FRESH_MS of the fold's clock (minus the
 *    sibling one-minute future skew): the writer stamps the attempt's
 *    end, and a repo the prep reaches every tick rewrites the record
 *    each cycle, so a fresh failure verdict is a CURRENT failure. An
 *    older record means prep has not reached the mirror recently —
 *    the repo left the standing stage, prep is starving behind the
 *    tick deadline, or the daemon stopped — all measured absence
 *    owned by other folds, never this artifact's fault, so it stays
 *    silent the way the local-fleet fold treats 'stale'. lastSyncOk
 *    true or null carries no failure evidence and is skipped.
 *  - Fleet machinery only. The records describe this install's
 *    autonomous-lane clones and the fix — the sync path, the deps
 *    installer, the mirror layout — lives in this repository's
 *    src/core/fleet/mirrors.ts, so items emit only when the backlog
 *    target's repository name is 'phantom', the same last-segment rule
 *    the sibling machinery feeds apply.
 *  - Dedup is downstream. The unreadable id is fixed and the
 *    sync-failing id hashes only the mirror's canonical
 *    nameWithOwner — never counts, errors or timestamps — so a
 *    refresh re-derives the same ids while the condition holds, a
 *    recovered mirror simply stops re-adding, and a moved failure
 *    refreshes the same item's evidence stamp rather than spawning a
 *    twin.
 *  - Every emitted prompt keeps the evidence framing: the failure
 *    reason is quoted only as the writer recorded it (already
 *    scrubbed; re-scrubbed and capped here), the freshness bound and
 *    file cap are stated, and the brief names the store, the writer,
 *    the consumers and the usual no-change escape.
 */
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { mirrorSlug, mirrorStateRoot, parseNameWithOwner } from '../fleet/mirrors.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; the cell space is per-mirror sync failures plus one unreadable cell. */
export const MIRROR_STATE_BACKLOG_MAX_ITEMS = 8;
const MIRROR_STATE_ITEM_HARD_MAX = 25;
/**
 * Record files one scan reads, sorted by name. The fleet enrolls a
 * handful of repos; the cap exists so a foreign flood cannot turn one
 * discovery pass into unbounded I/O. A cut scan is stated, never
 * hidden — counts are a lower bound.
 */
export const MIRROR_STATE_MAX_RECORDS = 512;
/** Per-record read cap; writer records are ~1-2 KiB, so 64 KiB is generous. */
export const MIRROR_STATE_RECORD_MAX_BYTES = 64 * 1024;
/**
 * Freshness bound on lastSyncAt for a failure record to count as
 * current. The writer stamps the attempt's end; a repo the prep
 * reaches rewrites the record every tick — batch mode parks
 * intervalMs (5 min default) between ticks and the mirror-prep phase
 * itself is bounded by MIRROR_TICK_PREP_DEADLINE_MS (15 min) with a
 * per-repo MIRROR_REPO_PREP_TIMEOUT_MS (3 min) — so 30 minutes covers
 * a full slow cycle plus margin. Older records mean prep has not
 * reached the mirror recently enough to call the failure current.
 */
export const MIRROR_STATE_ATTEMPT_FRESH_MS = 30 * 60_000;
/**
 * Future-skew tolerance on lastSyncAt — the sibling feeds' one-minute
 * allowance for clock drift between the recording host and the fold.
 */
export const MIRROR_STATE_FUTURE_SKEW_MS = 60_000;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Offending filenames quoted inside the unreadable prompt. */
const MAX_UNREADABLE_FILES = 8;
/** Recorded error strings quoted inside prompts, after a defensive re-scrub. */
const MAX_ERROR_CHARS = 400;
/** The fleet's own repository label: mirror state is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** headSha shape — the same 40-or-64 lowercase hex the writer validates (SHA_RE in mirrors.ts). */
const HEAD_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

// ---------------------------------------------------------------------------
// Record contract (mirrors readMirrorState / parseDepsState in
// src/core/fleet/mirrors.ts — the writer's own reader semantics)
// ---------------------------------------------------------------------------

export interface MirrorStateDepsVerdict {
  status: 'installed' | 'none' | 'failed';
  /** Scrubbed install error; null unless the writer recorded one. */
  error: string | null;
  /** ISO instant the deps verdict was recorded; null when absent. */
  at: string | null;
}

/** The fields of a MirrorStateV1 record this fold reads, canonically parsed. */
export interface MirrorStateRecord {
  /** Canonical owner/name — parseNameWithOwner's own output, never the raw field. */
  nameWithOwner: string;
  /** The base branch the mirror tracks; null until first resolved. */
  base: string | null;
  /** null when the field is absent or not a boolean — the sanctioned reader coerces the same way; the writer only ever records true/false. */
  lastSyncOk: boolean | null;
  /** ISO instant the last attempt ended; null when absent or not a string. */
  lastSyncAt: string | null;
  /** HEAD after the last successful sync; null = unknown. */
  headSha: string | null;
  /** Scrubbed failure reason from the last attempt; null after a success. */
  lastError: string | null;
  /** How the last fetch authenticated. */
  lastAuth: 'token' | 'anonymous' | null;
  /** The recorded dependency-install verdict; null when absent or off-contract. */
  deps: MirrorStateDepsVerdict | null;
}

/** One *.json file's read verdict inside the state directory. */
export interface MirrorStateFileEntry {
  /** Basename of the record file (the owner__name slug plus .json). */
  file: string;
  ok: boolean;
  record: MirrorStateRecord | null;
  /** Why the file failed the contract; null when ok. */
  reason: string | null;
}

export type MirrorStateDirRead =
  | { state: 'missing' }
  | { state: 'unreadable'; reason: string }
  | { state: 'read'; files: MirrorStateFileEntry[]; truncated: boolean };

function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/**
 * Parse one record the way readMirrorState accepts it: a JSON object
 * with v === 1 and a nameWithOwner that is already the canonical
 * owner/name (the writer stores identity.nameWithOwner verbatim — a
 * '.git' suffix, padding or casing drift is off-contract). Field-level
 * values coerce the same way the sanctioned reader coerces them;
 * deps contributes only its status vocabulary, matching
 * parseDepsState's leniency (an off-contract deps block reads as no
 * recorded verdict, never as record damage).
 */
export function parseMirrorStateRecord(value: unknown): MirrorStateRecord | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row['v'] !== 1) return null;
  const rawName = row['nameWithOwner'];
  if (typeof rawName !== 'string') return null;
  const identity = parseNameWithOwner(rawName);
  if (identity === null || identity.nameWithOwner !== rawName) return null;
  let deps: MirrorStateDepsVerdict | null = null;
  const d = row['deps'];
  if (typeof d === 'object' && d !== null && !Array.isArray(d)) {
    const dr = d as Record<string, unknown>;
    const status = dr['status'];
    if (status === 'installed' || status === 'none' || status === 'failed') {
      deps = { status, error: str(dr['error']), at: str(dr['at']) };
    }
  }
  const headSha = row['headSha'];
  return {
    nameWithOwner: identity.nameWithOwner,
    base: str(row['base']),
    lastSyncOk: typeof row['lastSyncOk'] === 'boolean' ? row['lastSyncOk'] : null,
    lastSyncAt: str(row['lastSyncAt']),
    headSha: typeof headSha === 'string' && HEAD_SHA_RE.test(headSha) ? headSha : null,
    lastError: str(row['lastError']),
    lastAuth: row['lastAuth'] === 'token' || row['lastAuth'] === 'anonymous' ? row['lastAuth'] : null,
    deps,
  };
}

function readRecordFile(path: string, file: string): MirrorStateFileEntry {
  let text: string;
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return { file, ok: false, record: null, reason: 'not a regular file' };
    }
    if (stat.size > MIRROR_STATE_RECORD_MAX_BYTES) {
      return { file, ok: false, record: null, reason: 'record exceeds the size bound' };
    }
    text = readFileSync(path, 'utf8');
  } catch (error) {
    return { file, ok: false, record: null, reason: `cannot read: ${(error as Error).message}`.slice(0, 200) };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { file, ok: false, record: null, reason: 'not valid JSON' };
  }
  const record = parseMirrorStateRecord(parsed);
  if (record === null) {
    return { file, ok: false, record: null, reason: 'fails the MirrorStateV1 contract' };
  }
  // The writer names the file mirrorSlug(nameWithOwner).json — statePath
  // in mirrors.ts — so a record whose basename does not round-trip to its
  // own canonical identity is one no sanctioned reader would ever open.
  if (file !== `${mirrorSlug(record.nameWithOwner)}.json`) {
    return { file, ok: false, record: null, reason: 'filename does not match the record identity' };
  }
  return { file, ok: true, record, reason: null };
}

/**
 * Bounded read of the mirror-state directory: every *.json record,
 * sorted by name for determinism, capped at MIRROR_STATE_MAX_RECORDS.
 * Dotfiles and non-.json entries are ignored — the writer's temp files
 * are dot-prefixed and anything else is not a state record. Missing,
 * ENOENT and ENOTDIR all read as 'missing' (mirrors never used here);
 * every other directory failure reads 'unreadable' with the OS reason.
 */
export function readMirrorStateDir(stateDir?: string): MirrorStateDirRead {
  let dir: string;
  try {
    dir = stateDir ?? mirrorStateRoot();
  } catch {
    return { state: 'unreadable', reason: 'the mirror-state directory path could not be resolved' };
  }
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { state: 'missing' };
    return { state: 'unreadable', reason: `cannot list the directory: ${(error as Error).message}`.slice(0, 200) };
  }
  const files = names.filter((name) => name.endsWith('.json') && !name.startsWith('.')).sort();
  const truncated = files.length > MIRROR_STATE_MAX_RECORDS;
  const entries: MirrorStateFileEntry[] = [];
  for (const file of files.slice(0, MIRROR_STATE_MAX_RECORDS)) {
    entries.push(readRecordFile(join(dir, file), file));
  }
  return { state: 'read', files: entries, truncated };
}

// ---------------------------------------------------------------------------
// Fold (pure — the caller supplies the read and the clock)
// ---------------------------------------------------------------------------

export type MirrorStateCell =
  | { kind: 'unreadable'; reason: string; files: string[] }
  | { kind: 'sync-failing'; record: MirrorStateRecord; ageMs: number };

/**
 * Fold one directory read into its degraded cells. 'missing' is
 * measured absence (mirrors never used on this install) and yields
 * nothing; 'unreadable' is the directory's own damage; a 'read' scan
 * emits one unreadable cell when any record file fails the contract
 * and one sync-failing cell per mirror whose lastSyncOk === false
 * record carries a lastSyncAt inside the freshness bound. Records
 * with lastSyncOk true/null, unparseable or stale lastSyncAt, and
 * future-dated stamps past the skew tolerance contribute nothing.
 */
export function foldMirrorStateCells(read: MirrorStateDirRead, opts: { nowMs?: number } = {}): MirrorStateCell[] {
  const nowMs = opts.nowMs ?? Date.now();
  if (read.state === 'unreadable') {
    return [{ kind: 'unreadable', reason: read.reason, files: [] }];
  }
  if (read.state !== 'read') return [];
  const cells: MirrorStateCell[] = [];
  const bad = read.files.filter((entry) => !entry.ok);
  if (bad.length > 0) {
    cells.push({
      kind: 'unreadable',
      reason: `${bad.length} record file(s) fail the MirrorStateV1 contract`,
      files: bad.slice(0, MAX_UNREADABLE_FILES).map((entry) => entry.file),
    });
  }
  const failing: { record: MirrorStateRecord; ageMs: number }[] = [];
  const seen = new Set<string>();
  for (const entry of read.files) {
    if (!entry.ok || entry.record === null) continue;
    const record = entry.record;
    if (record.lastSyncOk !== false || seen.has(record.nameWithOwner)) continue;
    if (record.lastSyncAt === null) continue;
    const at = Date.parse(record.lastSyncAt);
    if (!Number.isFinite(at)) continue;
    const ageMs = nowMs - at;
    if (ageMs < -MIRROR_STATE_FUTURE_SKEW_MS || ageMs > MIRROR_STATE_ATTEMPT_FRESH_MS) continue;
    seen.add(record.nameWithOwner);
    failing.push({ record, ageMs });
  }
  failing.sort((a, b) => a.record.nameWithOwner.localeCompare(b.record.nameWithOwner));
  for (const cell of failing) cells.push({ kind: 'sync-failing', ...cell });
  return cells;
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is ~/.ashlr/fleet/mirror-state/<owner>__<name>.json under the OS home: one MirrorStateV1 document per fleet mirror, rewritten atomically (mode 0600 under a 0700 directory, deliberately outside the clone so agent worktrees cannot reach it) by writeMirrorState at the end of every ensureMirror attempt — v/nameWithOwner/base/originUrl/createdAt, lastSyncAt, lastSyncOk (null = never synced), headSha (last successful sync\'s commit), lastError (scrubbed and bounded by boundedScrub), lastAuth (token|anonymous) and deps {status installed|none|failed, at, error, key, nodeModulesIno/MtimeMs, siblings}. ensureMirror (src/core/fleet/mirrors.ts) runs under the repo lease from prepareMirrorsForTick every daemon tick — fetch origin/<base> + hard-reset a valid mirror, clone or quarantine-and-reclone an invalid one, then prepareMirrorDependencies installs the lockfile toolchain — bounded by MIRROR_TICK_PREP_DEADLINE_MS (15 min) and MIRROR_REPO_PREP_TIMEOUT_MS (3 min). While a mirror is not current the tick pauses the repo ("Its mirror is not current"), cloud-intake skips it, sibling pins refuse it, and `phm mirror` surfaces render the record; nothing in the improvement loop reads the directory.';

const NO_CHANGE = 'If the record has rolled forward — the newest attempt ended lastSyncOk:true, the repo left the standing stage so prep no longer reaches it, the daemon stopped ticking (daemon-liveness folds own that), the offending file was repaired or removed, or the failure was a one-off already fixed — the newest read holds none of the firing signals, report no-change and name the evidence.';

function ageText(ageMs: number): string {
  const minutes = Math.max(0, Math.round(ageMs / 60_000));
  if (minutes < 1) return 'under a minute';
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'}`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours} hour${hours === 1 ? '' : 's'}` : `${hours}h ${rest}m`;
}

function errorText(value: string | null): string {
  if (value === null || value.trim() === '') return 'no reason recorded';
  // The writer already ran boundedScrub; re-apply its shape defensively
  // (scrubSecrets + the AUTHORIZATION-line redaction) before quoting.
  return scrubSecrets(value)
    .replace(/AUTHORIZATION:[^\n]*/gi, 'AUTHORIZATION: [redacted]')
    .slice(0, MAX_ERROR_CHARS);
}

function unreadablePrompt(cell: Extract<MirrorStateCell, { kind: 'unreadable' }>): string {
  const files = cell.files.length === 0
    ? 'no individual files named (the directory itself could not be listed)'
    : cell.files.map((f) => `\`${f}\``).join(', ');
  return [
    'Phantom\'s fleet mirror-state directory cannot be read as MirrorStateV1 records, so every consumer of the fleet\'s mirror health renders blind — the self-improvement work this backlog exists for.',
    '',
    `The mirror-state scan under ~/.ashlr/fleet/mirror-state failed: ${cell.reason}. ${files}.`,
    '',
    EVIDENCE,
    '',
    'A record readMirrorState rejects reads as null there: ensureMirror then treats the mirror as never prepared — re-resolving base and deps from scratch — the `phm mirror` surfaces show the repo with no state, and the deps \'installed\'/\'failed\' verdict plus sibling-pin context the record carried is silently gone. The directory is 0700 owner-only and outside every clone precisely so only the daemon\'s own atomic writes land here, so damage points at a torn write, an off-contract writer, or post-hoc corruption. Find what wrote or truncated the file (a foreign process, a disk-level fault, a restore that clobbered ~/.ashlr/fleet), confirm the directory is still owner-owned 0700 and each record owner-owned 0600, and let the next mirror-prep attempt rewrite a clean document — ensureMirror rewrites the record on every sync-stage attempt, success or failure. If the fleet mirrors were deliberately torn down and the directory is meant to stay empty or gone — report no-change and name the evidence. ' + NO_CHANGE,
  ].join('\n');
}

function syncFailingPrompt(cell: Extract<MirrorStateCell, { kind: 'sync-failing' }>): string {
  const { record, ageMs } = cell;
  const deps = record.deps;
  const depsLine = deps === null
    ? 'the record carries no deps verdict'
    : deps.status === 'failed'
      ? `the recorded deps verdict is 'failed' (${errorText(deps.error)}${deps.at === null ? '' : ` at ${deps.at}`}) — the dependency install is the failing stage, not the fetch`
      : `the recorded deps verdict is '${deps.status}'`;
  const authLine = record.lastAuth === 'anonymous' ? ' and the last fetch authenticated anonymously' : '';
  const headLine = record.headSha === null
    ? 'no successful sync is on record'
    : `the mirror is stale at ${record.headSha.slice(0, 12)}`;
  return [
    `Phantom's fleet mirror for ${record.nameWithOwner} failed its most recent sync — the self-improvement work this backlog exists for.`,
    '',
    `The mirror-state record for ${record.nameWithOwner} shows lastSyncOk:false with lastSyncAt ${record.lastSyncAt ?? 'unrecorded'} — the prep attempt recorded ${ageText(ageMs)} ago — and lastError: ${errorText(record.lastError)}. ${headLine}${record.base === null ? '' : ` on base '${record.base}'`}${authLine}; ${depsLine}.`,
    '',
    'Every daemon tick\'s mirror-prep phase calls ensureMirror under the repo lease, and a mirror that is not current gets its repo paused for the tick ("Its mirror is not current"), skipped by cloud-intake, and refused by sibling pins — autonomous work on this repo is stalled on stale or missing code until a sync succeeds. The state record keeps only the last attempt\'s verdict, so this cell means the MOST RECENT attempt failed inside the freshness window, not that every attempt fails — but a persistent cause (auth, upstream, deps, disk) fails every tick the same way.',
    '',
    EVIDENCE,
    '',
    `Find why the last ensureMirror attempt for ${record.nameWithOwner} failed: the recorded lastError is the writer's own scrubbed reason — a fetch/clone failure (token availability, a renamed or deleted upstream, a force-pushed or renamed base, network), a mirror-layout quarantine (something non-mirror sat at the path), or, when the deps verdict is 'failed', the lockfile install inside prepareMirrorDependencies (a sibling pin that moved mid-install records key:null and retries next sync). Check the mirror's own state under ~/.ashlr/fleet/mirrors/${mirrorSlug(record.nameWithOwner)} — the writer rewrites .git/config from a fixed template each sync and runs git under an argv that pins the https transport — whether the repo still exists at origin under the recorded base, disk space under ~/.ashlr, and the daemon's mirror-prep phase notes. If the repo left the standing grant, the daemon stopped ticking, or the newest record shows lastSyncOk:true — ${NO_CHANGE}`,
  ].join('\n');
}

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

function toItem(cell: MirrorStateCell, repo: string, truncated: boolean): CloudBacklogItem {
  const coverage = truncated ? ' The record scan hit its file cap — the counts cover the sorted first slice only.' : '';
  if (cell.kind === 'unreadable') {
    return {
      id: 'mirrorstate-unreadable',
      title: 'Fleet mirror state records are unreadable'.slice(0, MAX_TITLE_CHARS),
      prompt: unreadablePrompt(cell) + coverage,
      area: 'mirror-state',
      priority: 3,
      ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
    };
  }
  const { record } = cell;
  return {
    id: `mirrorstate-sync-failing-${sha(`mirror-state:sync-failing:${record.nameWithOwner}`)}`,
    title: `Fleet mirror ${record.nameWithOwner} failed its last sync`.slice(0, MAX_TITLE_CHARS),
    prompt: syncFailingPrompt(cell) + coverage,
    area: 'mirror-state',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the fleet mirror-state directory's degraded
 * records. Total: another repository, a failed read or any internal
 * error yields no items rather than throwing into discovery.
 */
export async function mirrorStateBacklogItems(opts: {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** State directory override (default: mirrorStateRoot() under the OS home). */
  stateDir?: string;
  /** Clock anchoring the freshness bound (default: now). */
  now?: Date;
  /** Most items one call emits (default MIRROR_STATE_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
}): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const read = readMirrorStateDir(opts.stateDir);
    const cells = foldMirrorStateCells(read, { nowMs: (opts.now ?? new Date()).getTime() });
    const limit = Math.max(1, Math.min(opts.limit ?? MIRROR_STATE_BACKLOG_MAX_ITEMS, MIRROR_STATE_ITEM_HARD_MAX));
    const truncated = read.state === 'read' && read.truncated;
    return cells.slice(0, limit).map((cell) => toItem(cell, repo, truncated));
  } catch {
    return [];
  }
}
