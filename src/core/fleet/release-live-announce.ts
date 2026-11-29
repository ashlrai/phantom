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
 * <stateDir>/release-announce.jsonl (versions, live flags, the not-live
 * reason, post counts, outcome and stage — never message text): the pass
 * runs on every leader tick, and until the journal existed its observations
 * and failures left no durable evidence for the improvement backlog.
 */
import { appendFileSync, closeSync, constants, lstatSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fetchLatestRelease, observeMilestones, readPublicReleaseFeed, type MilestoneReader, type ReleaseRunner } from './release-live-notice.js';
import { acquireLocalStoreLockWithOutcome, releaseLocalStoreLock } from './local-store-lock.js';
import { ensurePrivateDirectory, readPrivateFileCapped, writePrivateFileAtomic } from '../verse/preferences.js';

const REPO = 'ashlrai/phantom';
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const STATE_MAX_BYTES = 4 * 1024;

export interface ReleaseAnnounceState {
  /** Newest version announced as published + feed live. */
  announced: string | null;
  /** Version whose "installed" follow-up (or in-message equivalent) is done. */
  installedAnnounced: string | null;
}
export interface ObservedRelease {
  version: string;
  live: boolean;
  /**
   * Why the release is not live, in the milestone observer's own bounded
   * vocabulary ('desktop asset evidence incomplete; retry; missing or
   * invalid: …', 'feed unavailable or unsupported', …); absent when live
   * or when no stage recorded a reason. Never message text or secrets.
   */
  detail?: string;
}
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

/**
 * Newest published (non-draft) release and whether it is live: the release has
 * every declared desktop asset uploaded AND the public updater feed serves
 * that version. Anything unreadable is not live, never an error.
 */
export async function readLiveRelease(
  run?: ReleaseRunner, feed: MilestoneReader = readPublicReleaseFeed, now: () => Date = () => new Date(),
): Promise<ObservedRelease | null> {
  const newest = await fetchLatestRelease(REPO, run);
  if (!newest || newest.draft || newest.prerelease) return null;
  const version = newest.tag.replace(/^v/, '');
  if (!SEMVER.test(version)) return null;
  const fact = await fetchLatestRelease(REPO, run, newest.tag);
  // Read the feed first: observeMilestones rejects evidence stamped after its `now`.
  let evidence: Awaited<ReturnType<MilestoneReader>> = null;
  try { evidence = await feed(REPO, newest.tag); } catch { evidence = null; }
  const [published, feedReady] = await observeMilestones(REPO, newest.tag, fact, now(), async () => evidence);
  const live = published?.status === 'observed' && feedReady?.status === 'observed';
  // The first unobserved stage's reason names what is missing; a live
  // release carries none. Reasons are the observer's fixed vocabulary.
  const detail = live ? undefined
    : published?.status !== 'observed' ? published?.reason ?? undefined
    : feedReady?.reason ?? undefined;
  return { version, live, ...(detail === undefined ? {} : { detail }) };
}

export interface ReleaseAnnounceDeps {
  stateDir: string;
  readRelease(): Promise<ObservedRelease | null>;
  readInstalled(): string | null;
  /** Synchronous so the locked read-plan-post-write section never yields. */
  post(text: string): void;
  /** Journal timestamp source (default: wall clock). */
  now?(): Date;
}
export interface ReleaseAnnounceResult { posted: string[]; skipped: 'locked' | null }

// ---------------------------------------------------------------------------
// Pass journal — one bounded row per runReleaseAnnouncement invocation under
// <stateDir>/release-announce.jsonl. Until this existed the pass's only
// durable trace was release-announce.json's announced/installedAnnounced
// successes: a release observed but never verified live, a post that kept
// throwing, or a state lock that kept refusing the pass left nothing but a
// console.error line, so the self-improvement fold had no evidence to carry.
// Rows hold versions, booleans, counts and timestamps only — never message
// text. Appends are best-effort: a journal failure can never fail or delay
// the announcement itself.
// ---------------------------------------------------------------------------

/** ~2 weeks of 5-minute leader ticks; compaction keeps the newest whole rows inside half of it. */
const ANNOUNCE_JOURNAL_MAX_BYTES = 1024 * 1024;
const ANNOUNCE_JOURNAL_FILE = 'release-announce.jsonl';

type AnnounceJournalStage = 'read' | 'lock' | 'post' | 'write';
interface AnnounceJournalRow {
  v: 1;
  at: string;
  outcome: 'ok' | 'locked' | 'error';
  /** Coarse pass stage an 'error' row died in; 'ok' rows record 'write' (all stages passed). */
  stage: AnnounceJournalStage;
  /** The release observation; absent when readRelease never returned (error rows only). */
  release?: { version: string; live: boolean; detail: string | null } | null;
  /** Installed bundle version; absent until readInstalled ran. */
  installed?: string | null;
  /** Post-pass state, 'ok' rows only — null means the state file's own unknown. */
  announced?: string | null;
  installedAnnounced?: string | null;
  /** Messages actually posted this pass ('ok' rows only). */
  posted?: number;
}

/** Bounded, private, never-throwing append; whole-row tail compaction on overflow. */
function recordAnnounceJournal(stateDir: string, row: AnnounceJournalRow): void {
  try {
    ensurePrivateDirectory(stateDir);
    const path = join(stateDir, ANNOUNCE_JOURNAL_FILE);
    const line = `${JSON.stringify(row)}\n`;
    let size = 0;
    try { size = lstatSync(path).size; } catch { size = 0; }
    if (size + Buffer.byteLength(line) > ANNOUNCE_JOURNAL_MAX_BYTES) {
      const lines = readFileSync(path, 'utf8').split('\n').filter(l => l.trim() !== '');
      const kept: string[] = [];
      let bytes = 0;
      for (let i = lines.length - 1; i >= 0; i--) {
        const cost = Buffer.byteLength(lines[i]!) + 1;
        if (bytes + cost > ANNOUNCE_JOURNAL_MAX_BYTES / 2) break;
        kept.unshift(lines[i]!);
        bytes += cost;
      }
      writePrivateFileAtomic(path, kept.length === 0 ? '' : `${kept.join('\n')}\n`);
    }
    const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    try { appendFileSync(fd, line); } finally { closeSync(fd); }
  } catch { /* evidence is best-effort; the announcement never depends on it */ }
}

/** Shape one ObservedRelease for the journal: bounded fields, no message text. */
function announceReleaseFact(release: ObservedRelease): NonNullable<AnnounceJournalRow['release']> {
  return {
    version: typeof release.version === 'string' ? release.version.slice(0, 64) : '',
    live: release.live === true,
    detail: typeof release.detail === 'string' ? release.detail.slice(0, 300) : null,
  };
}

export async function runReleaseAnnouncement(deps: ReleaseAnnounceDeps): Promise<ReleaseAnnounceResult> {
  const now = deps.now ?? (() => new Date());
  const journal = (row: Omit<AnnounceJournalRow, 'v' | 'at'>): void => {
    try {
      recordAnnounceJournal(deps.stateDir, { v: 1, at: now().toISOString(), ...row });
    } catch { /* evidence is best-effort; even a bad clock cannot fail the pass */ }
  };
  let stage: AnnounceJournalStage = 'read';
  // undefined until the read returns: an error row must not confuse
  // "readRelease threw" with "readRelease observed nothing" (release: null).
  let release: ObservedRelease | null | undefined;
  let installed: string | null | undefined;
  const known = (): Pick<AnnounceJournalRow, 'release' | 'installed'> => ({
    ...(release === undefined ? {} : { release: release === null ? null : announceReleaseFact(release) }),
    ...(installed === undefined ? {} : { installed: typeof installed === 'string' ? installed.slice(0, 64) : null }),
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
      const plan = planReleaseAnnouncement(state, release ?? null, installed ?? null);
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
    readRelease: () => readLiveRelease(),
    readInstalled: update.readInstalledBundleVersion,
    post: text => { thread.postLeaderMessage({ channel: 'telegram', kind: 'update', text }); },
  });
}
