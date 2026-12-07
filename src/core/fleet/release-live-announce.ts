/**
 * Release-live announcement (RQ-PHX-RELEASELIVEANNOUNCE96).
 *
 * When a newer Phantom release is published AND its updater feed is live, post
 * exactly one message to the owner/Leader thread (the existing relays carry it
 * to the desktop, phone and chat channels); when the installed app later
 * reaches that version, post exactly one follow-up. State lives in
 * `<leaderRoot>/release-announce.json`.
 *
 * Reuse: release facts and feed liveness come from release-live-notice.ts
 * (`fetchLatestRelease`, `observeMilestones`, `readPublicReleaseFeed`: a
 * release with missing/empty desktop assets or an unreadable feed is never
 * live), the installed version from app-update-status.ts, the post from
 * vision/leader-thread.ts `postLeaderMessage`, and the lock from
 * local-store-lock.ts. No new network code and no new channel sender.
 *
 * Every pass also appends one bounded row to
 * `<stateDir>/release-announce.jsonl` (outcome, stage, the release
 * observation, installed version, post count — never message text). The
 * milestone journal below records why a release stayed dark; this pass
 * journal is the only durable trace of a throw, a lock refusal, or a read
 * that returned no release at all.
 */
import { appendFileSync, closeSync, constants, openSync } from 'node:fs';
import { join } from 'node:path';
import { scrubSecrets } from '../util/scrub.js';
import { fetchLatestRelease, observeMilestones, readPublicReleaseFeed, type MilestoneObservation, type MilestoneReader, type ReleaseRunner } from './release-live-notice.js';
import { acquireLocalStoreLockWithOutcome, releaseLocalStoreLock } from './local-store-lock.js';
import { ensurePrivateDirectory, readPrivateFileCapped, readPrivateFileTailCapped, writePrivateFileAtomic } from '../verse/preferences.js';

const REPO = 'ashlrai/phantom';
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const STATE_MAX_BYTES = 4 * 1024;

export interface ReleaseAnnounceState {
  /** Newest version announced as published + feed live. */
  announced: string | null;
  /** Version whose "installed" follow-up (or in-message equivalent) is done. */
  installedAnnounced: string | null;
}
export interface ObservedRelease { version: string; live: boolean }
export interface ReleaseAnnouncePlan { messages: string[]; state: ReleaseAnnounceState }

const EMPTY: ReleaseAnnounceState = { announced: null, installedAnnounced: null };

function newer(a: string, b: string): boolean {
  const x = SEMVER.exec(a), y = SEMVER.exec(b);
  if (!x || !y) return false;
  for (let i = 1; i <= 3; i++) { const d = Number(x[i]) - Number(y[i]); if (d !== 0) return d > 0; }
  return false;
}

/** Pure: which messages to post now, and the state to persist once they are posted. */
export function planReleaseAnnouncement(
  state: ReleaseAnnounceState, release: ObservedRelease | null, installed: string | null,
): ReleaseAnnouncePlan {
  const next = { ...state };
  const messages: string[] = [];
  const have = installed !== null && SEMVER.test(installed) ? installed : null;
  if (release && release.live && SEMVER.test(release.version)
    && (state.announced === null || newer(release.version, state.announced))) {
    if (state.announced === null && state.installedAnnounced === null && have === release.version) {
      // First run on an app that already has this release: nothing new to tell.
      next.announced = release.version;
      next.installedAnnounced = release.version;
    } else {
      messages.push(`Phantom v${release.version} is published and the update feed is live. Installed here: ${have ? `v${have}` : 'unknown'}.`);
      next.announced = release.version;
      if (have === release.version) next.installedAnnounced = release.version;
    }
  }
  if (next.announced !== null && have === next.announced && next.installedAnnounced !== next.announced) {
    messages.push(`Installed v${next.announced} on this Mac`);
    next.installedAnnounced = next.announced;
  }
  return { messages, state: next };
}

export function parseReleaseAnnounceState(text: string | null): ReleaseAnnounceState {
  if (text === null) return { ...EMPTY };
  try {
    const row: unknown = JSON.parse(text);
    if (!row || typeof row !== 'object' || Array.isArray(row)) return { ...EMPTY };
    const field = (key: string): string | null => {
      const value = (row as Record<string, unknown>)[key];
      return typeof value === 'string' && SEMVER.test(value) ? value : null;
    };
    return { announced: field('announced'), installedAnnounced: field('installedAnnounced') };
  } catch { return { ...EMPTY }; }
}

/** What one announce read observed: the announce-facing verdict plus the milestone detail behind it. */
export interface LiveReleaseObservation {
  /** Newest version and whether it is live; null when no valid newest release was read. */
  release: ObservedRelease | null;
  /** The milestone rows observeMilestones produced; empty when release is null. */
  milestones: MilestoneObservation[];
}

/**
 * Newest published (non-draft) release, whether it is live, and the milestone
 * observations behind that verdict: the release has every declared desktop
 * asset uploaded AND the public updater feed serves that version. Anything
 * unreadable is not live, never an error.
 */
export async function readLiveReleaseObservation(
  run?: ReleaseRunner, feed: MilestoneReader = readPublicReleaseFeed, now: () => Date = () => new Date(),
): Promise<LiveReleaseObservation> {
  const newest = await fetchLatestRelease(REPO, run);
  if (!newest || newest.draft || newest.prerelease) return { release: null, milestones: [] };
  const version = newest.tag.replace(/^v/, '');
  if (!SEMVER.test(version)) return { release: null, milestones: [] };
  const fact = await fetchLatestRelease(REPO, run, newest.tag);
  // Read the feed first: observeMilestones rejects evidence stamped after its `now`.
  let evidence: Awaited<ReturnType<MilestoneReader>> = null;
  try { evidence = await feed(REPO, newest.tag); } catch { evidence = null; }
  const milestones = await observeMilestones(REPO, newest.tag, fact, now(), async () => evidence);
  const [published, feedReady] = milestones;
  return {
    release: { version, live: published?.status === 'observed' && feedReady?.status === 'observed' },
    milestones,
  };
}

export async function readLiveRelease(
  run?: ReleaseRunner, feed: MilestoneReader = readPublicReleaseFeed, now: () => Date = () => new Date(),
): Promise<ObservedRelease | null> {
  return (await readLiveReleaseObservation(run, feed, now)).release;
}

// ---------------------------------------------------------------------------
// Observation journal — durable record of release→feed liveness.
//
// The announce pass is the fleet's only scheduled reader of the release
// milestones (published assets uploaded, public updater feed serving the
// version). Its verdict drives one owner-thread post per live release, but
// the NOT-live case left no trace at all: a release whose feed never came
// up looked identical to a quiet week — no announcement, no error, nothing
// a fold could count. appendReleaseLiveObservation writes one bounded row
// per announce read to <stateDir>/release-live-observations.jsonl so
// src/core/improve/release-live-backlog.ts can fold a feed or publication
// that stays dark across days into work. A null release writes nothing
// here; pass throws and lock refusals are the separate pass journal.
//
// Rows carry ids, timestamps, closed status vocabularies and the
// milestones' own reason strings — never message text, tokens or feed
// payloads. Consecutive identical observations collapse to one row per
// OBSERVATION_HEARTBEAT_MS so a persistently dark (or persistently live)
// release cannot grow the file without bound; any status or reason change
// writes immediately. The file is append-only evidence — readers take a
// bounded tail, and a torn last line is skipped, never trusted.
// ---------------------------------------------------------------------------

export const RELEASE_LIVE_OBSERVATIONS_FILE = 'release-live-observations.jsonl';
/** Newest tail the dedup read needs; one row is a few hundred bytes. */
const OBSERVATIONS_DEDUP_TAIL_BYTES = 64 * 1024;
/** Identical observations re-journal at most this often, keeping duration evidence without unbounded growth. */
export const RELEASE_OBSERVATION_HEARTBEAT_MS = 30 * 60 * 1000;

/** The observation journal inside an announce state dir (the Leader root in production). */
export function releaseLiveObservationsPath(stateDir: string): string {
  return join(stateDir, RELEASE_LIVE_OBSERVATIONS_FILE);
}

interface ObservationJournalRow {
  v: 1;
  at: string;
  repo: string;
  version: string;
  live: boolean;
  milestones: MilestoneObservation[];
}

/** The dedup signature: everything a row asserts except its timestamp. */
function observationSignature(version: string, live: boolean, milestones: readonly MilestoneObservation[]): string {
  return JSON.stringify([version, live, milestones.map(m => [m.stage, m.status, m.reason])]);
}

function parseObservationRow(line: string): { atMs: number; signature: string } | null {
  let row: unknown;
  try { row = JSON.parse(line); } catch { return null; }
  if (row === null || typeof row !== 'object' || Array.isArray(row)) return null;
  const r = row as Record<string, unknown>;
  if (r['v'] !== 1 || typeof r['at'] !== 'string' || typeof r['version'] !== 'string' ||
      typeof r['live'] !== 'boolean' || !Array.isArray(r['milestones'])) return null;
  const atMs = Date.parse(r['at']);
  if (!Number.isFinite(atMs)) return null;
  const milestones = r['milestones'] as unknown[];
  if (!milestones.every(m => m !== null && typeof m === 'object' && !Array.isArray(m) &&
      typeof (m as Record<string, unknown>)['stage'] === 'string' &&
      typeof (m as Record<string, unknown>)['status'] === 'string')) return null;
  return { atMs, signature: observationSignature(r['version'], r['live'], milestones as MilestoneObservation[]) };
}

/**
 * Append one observation row unless the newest retained row asserts the same
 * verdict inside the heartbeat window. Best-effort by contract: callers wrap
 * it so a journal problem can never stall the announce pass. Returns true
 * when a row was appended.
 */
export function appendReleaseLiveObservation(
  stateDir: string,
  observation: LiveReleaseObservation,
  now: Date = new Date(),
): boolean {
  const release = observation.release;
  if (release === null || observation.milestones.length === 0) return false;
  const path = releaseLiveObservationsPath(stateDir);
  ensurePrivateDirectory(stateDir);
  const signature = observationSignature(release.version, release.live, observation.milestones);
  const tail = readPrivateFileTailCapped(path, OBSERVATIONS_DEDUP_TAIL_BYTES);
  let unterminated = false;
  if (tail !== null) {
    const lines = tail.text.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]!.trim();
      if (line === '') continue;
      const prior = parseObservationRow(line);
      // A torn or foreign last line never blocks evidence: append anyway.
      if (prior !== null && prior.signature === signature &&
          now.getTime() - prior.atMs < RELEASE_OBSERVATION_HEARTBEAT_MS) return false;
      break;
    }
    // A tail not ending in a newline means the last record is partial;
    // terminate it so the new row never glues onto torn bytes.
    unterminated = tail.text.length > 0 && !tail.text.endsWith('\n');
  }
  const row: ObservationJournalRow = {
    v: 1, at: now.toISOString(), repo: REPO, version: release.version, live: release.live,
    milestones: observation.milestones,
  };
  const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try { appendFileSync(fd, `${unterminated ? '\n' : ''}${JSON.stringify(row)}\n`); } finally { closeSync(fd); }
  return true;
}

export interface ReleaseAnnounceDeps {
  stateDir: string;
  readRelease(): Promise<ObservedRelease | null>;
  readInstalled(): string | null;
  /** Synchronous so the locked read-plan-post-write section never yields. */
  post(text: string): void;
}
export interface ReleaseAnnounceResult { posted: string[]; skipped: 'locked' | null }

// ---------------------------------------------------------------------------
// Pass journal — one bounded row per runReleaseAnnouncement invocation.
//
// release-live-observations.jsonl records milestone verdicts for a release
// that was actually read. It does not record a pass that threw, a state
// lock that refused the pass, or a read that returned no release (that
// writer returns false for a null release). This journal does. Rows hold
// versions, booleans, counts and timestamps only — never message text.
// Appends are best-effort: a journal failure never fails the announcement.
// ---------------------------------------------------------------------------

/** ~2 weeks of 5-minute leader ticks; compaction keeps the newest whole rows inside half of it. */
export const RELEASE_ANNOUNCE_JOURNAL_MAX_BYTES = 1024 * 1024;
export const RELEASE_ANNOUNCE_JOURNAL_FILE = 'release-announce.jsonl';

export type AnnounceJournalStage = 'read' | 'lock' | 'post' | 'write';
export interface AnnounceJournalRow {
  v: 1;
  at: string;
  outcome: 'ok' | 'locked' | 'error';
  /** Coarse pass stage an 'error' row died in; 'ok' rows record 'write' (the sync section finished). */
  stage: AnnounceJournalStage;
  /** The release observation; absent when readRelease never returned (error rows only). */
  release?: { version: string; live: boolean; detail: string | null } | null;
  /** Installed bundle version; absent until readInstalled ran. */
  installed?: string | null;
  /** Post-pass state, 'ok' rows only. */
  announced?: string | null;
  installedAnnounced?: string | null;
  /** Messages actually posted this pass ('ok' rows only). */
  posted?: number;
}

/** The pass journal inside an announce state dir (the Leader root in production). */
export function releaseAnnounceJournalPath(stateDir: string): string {
  return join(stateDir, RELEASE_ANNOUNCE_JOURNAL_FILE);
}

/** Journal strings are untrusted; flatten, scrub and cap before they are stored. */
function journalScalar(value: string | null, max: number): string | null {
  if (value === null) return null;
  const cleaned = scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
  return cleaned === '' ? null : cleaned;
}

/** Shape one ObservedRelease for the journal. Milestone reasons stay on the observation journal. */
function announceReleaseFact(release: ObservedRelease): NonNullable<AnnounceJournalRow['release']> {
  return {
    version: journalScalar(release.version, 64) ?? '',
    live: release.live === true,
    detail: null,
  };
}

/** Bounded, private, never-throwing append; whole-row tail compaction on overflow. */
function recordAnnounceJournal(stateDir: string, row: AnnounceJournalRow): void {
  try {
    ensurePrivateDirectory(stateDir);
    const path = releaseAnnounceJournalPath(stateDir);
    const line = `${JSON.stringify(row)}\n`;
    const lineBytes = Buffer.byteLength(line);
    const tail = readPrivateFileTailCapped(path, RELEASE_ANNOUNCE_JOURNAL_MAX_BYTES);
    const size = tail?.bytes ?? 0;
    if (tail !== null && size + lineBytes > RELEASE_ANNOUNCE_JOURNAL_MAX_BYTES) {
      const lines = tail.text.split('\n').filter(entry => entry.trim() !== '');
      // A tail cut mid-line is not a row. Drop it before keeping whole records.
      if (tail.truncated && lines.length > 0) lines.shift();
      const kept: string[] = [];
      let bytes = 0;
      const budget = Math.floor(RELEASE_ANNOUNCE_JOURNAL_MAX_BYTES / 2);
      for (let i = lines.length - 1; i >= 0; i--) {
        const cost = Buffer.byteLength(lines[i]!) + 1;
        if (bytes + cost > budget) break;
        kept.unshift(lines[i]!);
        bytes += cost;
      }
      writePrivateFileAtomic(path, kept.length === 0 ? '' : `${kept.join('\n')}\n`);
    }
    const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    try { appendFileSync(fd, line); } finally { closeSync(fd); }
  } catch { /* evidence is best-effort; the announcement never depends on it */ }
}

export async function runReleaseAnnouncement(deps: ReleaseAnnounceDeps): Promise<ReleaseAnnounceResult> {
  const journal = (row: Omit<AnnounceJournalRow, 'v' | 'at'>): void => {
    try {
      recordAnnounceJournal(deps.stateDir, { v: 1, at: new Date().toISOString(), ...row });
    } catch { /* evidence is best-effort; even a bad clock cannot fail the pass */ }
  };
  let stage: AnnounceJournalStage = 'read';
  // undefined until the read returns: an error row must not confuse
  // "readRelease threw" with "readRelease observed nothing" (release: null).
  let release: ObservedRelease | null | undefined;
  let installed: string | null | undefined;
  const known = (): Pick<AnnounceJournalRow, 'release' | 'installed'> => ({
    ...(release === undefined ? {} : { release: release === null ? null : announceReleaseFact(release) }),
    ...(installed === undefined ? {} : { installed: journalScalar(installed, 64) }),
  });
  try {
    // Network reads stay outside the lock; the lock only guards the sync section.
    release = await deps.readRelease();
    try { installed = deps.readInstalled(); } catch { installed = null; }
    ensurePrivateDirectory(deps.stateDir);
    const path = join(deps.stateDir, 'release-announce.json');
    stage = 'lock';
    const lock = acquireLocalStoreLockWithOutcome(`${path}.lock`);
    if (lock.state !== 'acquired') {
      journal({ outcome: 'locked', stage, ...known() });
      return { posted: [], skipped: 'locked' };
    }
    const posted: string[] = [];
    try {
      let state: ReleaseAnnounceState;
      try { state = parseReleaseAnnounceState(readPrivateFileCapped(path, STATE_MAX_BYTES)?.text ?? null); }
      catch { state = { ...EMPTY }; }
      stage = 'post';
      const plan = planReleaseAnnouncement(state, release, installed);
      // A failed post leaves the state unadvanced, so the next tick retries it.
      for (const message of plan.messages) { deps.post(message); posted.push(message); }
      stage = 'write';
      if (JSON.stringify(plan.state) !== JSON.stringify(state)) {
        writePrivateFileAtomic(path, `${JSON.stringify(plan.state)}\n`);
      }
      journal({
        outcome: 'ok', stage, ...known(),
        announced: plan.state.announced, installedAnnounced: plan.state.installedAnnounced,
        posted: posted.length,
      });
      return { posted, skipped: null };
    } finally { releaseLocalStoreLock(lock.lock); }
  } catch (error) {
    journal({ outcome: 'error', stage, ...known() });
    throw error;
  }
}

/** Production wiring: the owner thread post, the installed bundle, the Leader state dir. */
export async function runDefaultReleaseAnnouncement(): Promise<ReleaseAnnounceResult> {
  const [thread, update, memo] = await Promise.all([
    import('../vision/leader-thread.js'), import('../app-update-status.js'), import('../vision/leader-memo.js'),
  ]);
  return runReleaseAnnouncement({
    stateDir: memo.leaderRoot(),
    readRelease: async () => {
      const observation = await readLiveReleaseObservation();
      try { appendReleaseLiveObservation(memo.leaderRoot(), observation); } catch { /* evidence is best-effort */ }
      return observation.release;
    },
    readInstalled: update.readInstalledBundleVersion,
    post: text => { thread.postLeaderMessage({ channel: 'telegram', kind: 'update', text }); },
  });
}
