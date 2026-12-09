/** Mirrors the fleet's own dispatch-log events onto the durable local agent
 * bus, so an agent that follows the bus from its cursor sees launches,
 * publishes, lane holds, incidents and inbox arrivals next to Mason's
 * interjections and other agents' messages. The mirror is read-only on the
 * dispatch log and strictly best effort on the store: it reserves headroom
 * for agents and Mason, treats an identical re-post as success, persists a
 * {at, key} cursor under the runs dir, and never throws — a non-ok reason
 * carries the failure. */
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { readFleetBusFeed, readFleetBusFeedEventsSync, type BusFeedEvent, type BusFeedEventKind } from './bus-feed.js';
import { appendBusInbox, inspectBusInbox, type BusInboxInspection, type BusInboxOptions, type BusInboxPost } from './bus-inbox.js';
import { CHANNEL_BUS_TTL_MS } from './channel-bus-publish.js';
import type { BusEnvelope } from './bus-envelope.js';

export const BUS_MIRROR_INTERVAL_MS = 30_000;
export const BUS_MIRROR_HEADROOM_COUNT = 900;
export const BUS_MIRROR_HEADROOM_BYTES = 0.9;
export const BUS_MIRROR_EVENT_TEXT_MAX = 500;
/** The widest feed page the mirror asks for; matches `clampLimit`'s ceiling and `readFleetBusFeed`'s own bound. */
export const BUS_MIRROR_FEED_LIMIT_MAX = 500;
export const BUS_MIRROR_JOB_RE = /\bRQ-PHX-[A-Z0-9]+/;
/** Lane names the dispatch log has ever used: the dispatcher's lanes plus the
 * current fleet engine ids. A whitespace-delimited token must match exactly. */
export const BUS_MIRROR_KNOWN_LANES: ReadonlySet<string> = new Set([
  'codex-personal', 'claude', 'devin', 'claude-api', 'codex-local',
  'local', 'grok-cli', 'claude-cli', 'codex', 'devin-cli',
]);
export interface BusMirrorCursor { at: string; key: string }
export type BusMirrorReason = 'ok' | 'headroom' | 'full' | 'unavailable' | 'retryable';
export interface BusMirrorRunResult {
  scanned: number; posted: number; duplicate: number; skipped: number;
  reason: BusMirrorReason;
  /**
   * Dispatch events the feed parsed but did not return after the mirror's
   * widest read — the page was still limit-cut, so events inside the scanned
   * window went unmirrored. Null when the feed does not report coverage
   * (older readers) or the events source could not be read: unknown, never 0.
   */
  omitted: number | null;
  /**
   * The feed's events file exceeded its read window, so older events were
   * never observed and no page size recovers them — a possible permanent
   * gap behind the cursor. Null when the feed does not report coverage.
   */
  windowed: boolean | null;
}
/**
 * One feed page as the mirror consumes it. `FleetBusFeedV1` satisfies this
 * structurally; the coverage fields stay optional so injected readers that
 * predate them keep working — absent means unknown, never assumed 0/false.
 */
export interface BusMirrorFeedPage {
  events: BusFeedEvent[];
  eventsOmitted?: number | null;
  eventsWindowed?: boolean | null;
}
export interface MirrorDispatchDeps {
  read?: (opts: { limit: number }) => Promise<BusMirrorFeedPage>;
  append?: (envelope: BusEnvelope, options?: BusInboxOptions) => BusInboxPost;
  inspect?: (options?: BusInboxOptions) => BusInboxInspection;
  cursorFile?: string;
  now?: () => number;
  limit?: number;
}
export interface StartBusMirrorOptions extends MirrorDispatchDeps { intervalMs?: number }

function runsDir(): string { return process.env.ASHLR_RUNS_DIR ?? join(homedir(), '.ashlr-runs'); }
function defaultCursorFile(): string { return join(runsDir(), 'queue', 'bus-mirror.cursor'); }
function clampLimit(limit: number | undefined): number {
  const value = Number.isFinite(limit) ? Math.floor(limit!) : 50;
  return Math.min(BUS_MIRROR_FEED_LIMIT_MAX, Math.max(1, value));
}

/** fleet-<kind>-<16 hex of sha256(at + text)>: one id per distinct event, so a
 * re-scan of the same log rows dedupes in the store instead of double-posting. */
export function fleetBusEventId(kind: string, at: string, text: string): string {
  return `fleet-${kind}-${createHash('sha256').update(at + text, 'utf8').digest('hex').slice(0, 16)}`;
}

/** One fleet -> all P2 envelope per feed event; body carries the event kind,
 * the log timestamp, bounded text, and the first job token / known lane name. */
export function buildFleetBusEnvelope(event: BusFeedEvent): BusEnvelope {
  const text = event.text.slice(0, BUS_MIRROR_EVENT_TEXT_MAX);
  const job = BUS_MIRROR_JOB_RE.exec(text)?.[0];
  const lane = text.split(/\s+/).find((token) => BUS_MIRROR_KNOWN_LANES.has(token));
  return {
    id: fleetBusEventId(event.kind, event.at, text),
    from: 'fleet',
    to: 'all',
    priority: 'P2',
    ttl: CHANNEL_BUS_TTL_MS,
    body: {
      kind: 'fleet-event', event: event.kind, at: event.at, text,
      ...(job ? { job } : {}), ...(lane ? { lane } : {}),
    },
  };
}

function readCursor(file: string): BusMirrorCursor | null {
  try {
    const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const { at, key } = raw as Record<string, unknown>;
    return typeof at === 'string' && typeof key === 'string' ? { at, key } : null;
  } catch { return null; }
}

/** Temp + rename inside the cursor's own directory, like the other runs-dir
 * state writers (slots.json, lane-target-changes.log). */
function writeCursor(file: string, cursor: BusMirrorCursor): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = join(dirname(file), `.bus-mirror-${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, `${JSON.stringify(cursor)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    renameSync(temp, file);
  } catch (error) {
    try { unlinkSync(temp); } catch { /* temp may already be gone */ }
    throw error;
  }
}

/** Only an inspected store can be near-full; missing reads as empty. */
function headroomReached(inspection: BusInboxInspection): boolean {
  if (inspection.source !== 'available') return false;
  if (inspection.retainedCount !== null && inspection.retainedCount >= BUS_MIRROR_HEADROOM_COUNT) return true;
  return inspection.retainedBytes !== null &&
    inspection.retainedBytes >= BUS_MIRROR_HEADROOM_BYTES * inspection.maxBytes;
}

/** One bounded pass: read the newest dispatch events, drop the ones the cursor
 * already covered, and append the rest oldest first. The cursor only advances
 * over events the store accepted (posted, duplicate) or permanently refused
 * (invalid, conflict); a transient stop leaves it for the next run to retry. */
export async function mirrorDispatchToBus(deps: MirrorDispatchDeps = {}): Promise<BusMirrorRunResult> {
  const result: BusMirrorRunResult = { scanned: 0, posted: 0, duplicate: 0, skipped: 0, reason: 'ok',
    omitted: null, windowed: null };
  try {
    const read = deps.read ?? ((opts: { limit: number }) => readFleetBusFeed(opts));
    const append = deps.append ?? appendBusInbox;
    const inspect = deps.inspect ?? inspectBusInbox;
    const clock = deps.now ?? Date.now;
    const cursorFile = deps.cursorFile ?? defaultCursorFile();
    const limit = clampLimit(deps.limit);
    let feed = await read({ limit });
    // A page that reports omitted events was limit-cut: one wider read
    // shrinks the gap before the mirror commits to the newest suffix it can
    // see. A still-omitted page — or a windowed file no page size recovers —
    // is reported on the result, never silently skipped.
    if (limit < BUS_MIRROR_FEED_LIMIT_MAX && (feed.eventsOmitted ?? 0) > 0) {
      feed = await read({ limit: BUS_MIRROR_FEED_LIMIT_MAX });
    }
    result.omitted = feed.eventsOmitted ?? null;
    result.windowed = feed.eventsWindowed ?? null;
    const events = [...(feed.events ?? [])]
      .map((event) => ({ event, envelope: buildFleetBusEnvelope(event) }))
      .sort((a, b) => (a.event.at < b.event.at ? -1 : a.event.at > b.event.at ? 1 : 0));
    result.scanned = events.length;
    const cursor = readCursor(cursorFile);
    let index = 0;
    if (cursor !== null) {
      while (index < events.length && events[index]!.event.at < cursor.at) { result.skipped++; index++; }
      const keyIndex = events.findIndex((row, i) => i >= index &&
        row.event.at === cursor.at && row.envelope.id === cursor.key);
      // Equal timestamps order by log position; the recorded key marks the last
      // mirrored one. A key that aged out of the window leaves the same-second
      // rows to the store's id dedupe rather than dropping real events.
      if (keyIndex >= 0) while (index <= keyIndex) { result.skipped++; index++; }
    }
    let advanced: BusMirrorCursor | null = null;
    for (; index < events.length; index++) {
      const { event, envelope } = events[index]!;
      let inspection: BusInboxInspection;
      try { inspection = inspect({ now: clock }); }
      catch { result.reason = 'unavailable'; break; }
      if (inspection.source === 'unavailable') { result.reason = 'unavailable'; break; }
      if (headroomReached(inspection)) { result.reason = 'headroom'; break; }
      let post: BusInboxPost;
      try { post = append(envelope, { now: clock }); }
      catch { result.reason = 'unavailable'; break; }
      if (post.status === 'posted') result.posted++;
      else if (post.status === 'duplicate') result.duplicate++;
      else if (post.status === 'full' || post.status === 'unavailable' || post.status === 'retryable') {
        result.reason = post.status; break;
      } else result.skipped++; // invalid or conflict: this event can never mirror; move past it.
      advanced = { at: event.at, key: envelope.id };
    }
    if (advanced !== null) {
      try { writeCursor(cursorFile, advanced); }
      catch { result.reason = 'unavailable'; }
    }
  } catch { result.reason = 'unavailable'; }
  return result;
}

// ---------------------------------------------------------------------------
// The durable lag read — what a mirror that is not running leaves behind.
// ---------------------------------------------------------------------------

/** Age bound past which a pending event counts as stalled: the mirror's own
 * 30s tick plus generous scheduling slack — anything older means passes are
 * not completing, not that one is mid-flight. */
export const BUS_MIRROR_LAG_STALE_MS = 5 * 60_000;
/** Job tokens a lag verdict cites stay bounded like every other detail list. */
const BUS_MIRROR_LAG_JOBS_MAX = 16;

export type BusMirrorCursorState = 'present' | 'missing' | 'unreadable';

export interface BusMirrorLagNewest {
  kind: BusFeedEventKind;
  /** ISO instant the event's timestamp proves; null when it does not parse. */
  at: string | null;
  text: string;
}

/**
 * One feed page as the lag read consumes it — `FleetBusFeedV1` satisfies
 * this structurally. Widened past `BusMirrorFeedPage` so the events source
 * state and coverage fields reach the verdict; a reader that omits them
 * simply cannot prove 'missing' or degraded coverage, and the read's own
 * fields stay null rather than inventing a clear bill.
 */
export interface BusMirrorLagFeed {
  events: BusFeedEvent[];
  sources?: { events?: 'healthy' | 'missing' | 'degraded' };
  eventsOmitted?: number | null;
  eventsWindowed?: boolean | null;
}

export interface BusMirrorLagOptions {
  /** Runs root the feed's events file and the cursor's `queue/` dir resolve
   *  under; default `ASHLR_RUNS_DIR` ?? `~/.ashlr-runs` — the same resolution
   *  the mirror's own `runsDir()` applies to its cursor file. */
  runsDir?: string;
  /** Cursor file override — the same seam `MirrorDispatchDeps.cursorFile`
   *  gives the pass. */
  cursorFile?: string;
  /** Feed override — receives `{runsDir, limit}`; the default is
   *  `readFleetBusFeed` at the mirror's widest page, the same page the pass
   *  ends on after its limit-cut re-read. */
  readFeed?: (opts: { runsDir: string; limit: number }) => Promise<BusMirrorLagFeed>;
  /** Stale-age bound in ms; default `BUS_MIRROR_LAG_STALE_MS`. */
  staleMs?: number;
  now?: () => number;
}

export type BusMirrorLagRead =
  | {
      status: 'ok';
      /** Feed events the cursor has not covered inside the scanned window —
       *  exactly the set the mirror's next pass would process, counted with
       *  the pass's own sort-and-skip rule. When `omitted` or `windowed`
       *  report hidden older rows this is a proven floor, never the total. */
      pending: number;
      /** Pending events whose timestamp proves them older than the stale
       *  bound — the debt a live mirror would already have cleared. Events
       *  whose timestamp does not parse cannot prove staleness and count
       *  toward `pending` only. */
      stale: number;
      /** The cursor file's state: a parsed `{at,key}` position, verified
       *  absent, or present-but-unreadable. 'missing' and 'unreadable' make
       *  the pass treat every event as uncovered — the pending count stays
       *  exact either way; only the "already mirrored" boundary is unproven. */
      cursor: BusMirrorCursorState;
      /** The cursor's raw `at` stamp when present — detail text, never
       *  trusted as a position on its own. */
      cursorAt: string | null;
      /** Feed coverage carried verbatim: parsed events beyond the shown page
       *  and whether the file exceeded its read window. Null when the feed
       *  did not observe them — unknown, never assumed clear. */
      omitted: number | null;
      windowed: boolean | null;
      /** ISO instant the oldest pending event proves — when the unmirrored
       *  debt began. Null when nothing pending carries a parseable time. */
      pendingSince: string | null;
      /** Distinct `RQ-PHX-*` tokens the pending events name, bounded — the
       *  job citations an inbox item can join on. */
      jobs: string[];
      /** The newest pending event for item detail; null when nothing pends. */
      newest: BusMirrorLagNewest | null;
    }
  /** Verified: the feed observed no complete dispatch events — nothing to mirror. */
  | { status: 'missing' }
  /** The feed or its coverage could not be proven — pending is unknown, never guessed. */
  | { status: 'unavailable' };

/** The cursor's three honest states, where the pass's own `readCursor`
 * collapses all of them to null: a missing file and an unreadable one both
 * leave the pass reprocessing everything, but only one of them is a proven
 * "never ran" versus a corrupt position worth degrading on. */
function readCursorState(file: string):
  | { state: 'present'; cursor: BusMirrorCursor }
  | { state: 'missing' }
  | { state: 'unreadable' } {
  let text: string;
  try { text = readFileSync(file, 'utf8'); }
  catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { state: 'missing' } : { state: 'unreadable' };
  }
  try {
    const raw: unknown = JSON.parse(text);
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { state: 'unreadable' };
    const { at, key } = raw as Record<string, unknown>;
    return typeof at === 'string' && typeof key === 'string'
      ? { state: 'present', cursor: { at, key } } : { state: 'unreadable' };
  } catch { return { state: 'unreadable' }; }
}

/** The event's provable instant: `atIso` carries the log writer's offset and
 * wins when present; the local `at` stamp parses as this host's wall time —
 * the same machine-local reading every other feed consumer applies. */
function busFeedEventMs(event: BusFeedEvent): number | null {
  if (event.atIso !== undefined) {
    const ms = Date.parse(event.atIso);
    if (Number.isFinite(ms)) return ms;
  }
  const ms = Date.parse(event.at.replace(' ', 'T'));
  return Number.isFinite(ms) ? ms : null;
}

/** The resolved inputs the lag verdict needs once a feed page exists —
 * the cursor's path, the stale-age bound and the read's frozen clock. */
export interface BusMirrorLagResolved {
  cursorFile: string;
  staleMs: number;
  nowMs: number;
}

/**
 * The lag verdict over one already-read feed page — the state checks, the
 * cursor join and the pending/stale computation `readBusMirrorLag` always
 * ran, factored out so the synchronous `readBusMirrorLagSync` applies the
 * identical rule to the identical feed fields and the two reads can never
 * disagree about which events are uncovered.
 */
export function busMirrorLagFromFeed(feed: BusMirrorLagFeed, resolved: BusMirrorLagResolved): BusMirrorLagRead {
  const { cursorFile, staleMs, nowMs } = resolved;
  // A degraded events source that produced no observed coverage leaves the
  // pending set unprovable — the same all-or-nothing rule the feed applies
  // to its own omitted/windowed fields.
  if (feed.sources?.events === 'degraded' && feed.eventsOmitted == null) return { status: 'unavailable' };
  const events = feed.events ?? [];
  // Verified-empty is 'missing' — except a degraded-but-observed read whose
  // window held only a torn row: the file exists, so it flows through as a
  // proven-empty 'ok' rather than a false "not set up".
  if (events.length === 0 && feed.sources?.events !== 'degraded') return { status: 'missing' };
  const cursorRead = readCursorState(cursorFile);
  const cursor = cursorRead.state === 'present' ? cursorRead.cursor : null;
  const rows = events
    .map((event) => ({ event, envelope: buildFleetBusEnvelope(event) }))
    .sort((a, b) => (a.event.at < b.event.at ? -1 : a.event.at > b.event.at ? 1 : 0));
  let index = 0;
  if (cursor !== null) {
    while (index < rows.length && rows[index]!.event.at < cursor.at) index += 1;
    const keyIndex = rows.findIndex((row, i) => i >= index &&
      row.event.at === cursor.at && row.envelope.id === cursor.key);
    if (keyIndex >= 0) index = keyIndex + 1;
  }
  const pending = rows.slice(index);
  let stale = 0;
  let pendingSinceMs: number | null = null;
  const jobs = new Set<string>();
  for (const row of pending) {
    // The envelope's own `job` — the token `buildFleetBusEnvelope` already
    // extracted from the bounded text — so the citation is exactly what a
    // pass would post, and it applies even when the event's time cannot
    // prove staleness.
    const job = (row.envelope.body as { job?: unknown }).job;
    if (typeof job === 'string' && jobs.size < BUS_MIRROR_LAG_JOBS_MAX) jobs.add(job);
    const ms = busFeedEventMs(row.event);
    if (ms === null) continue;
    if (nowMs - ms > staleMs) stale += 1;
    if (pendingSinceMs === null || ms < pendingSinceMs) pendingSinceMs = ms;
  }
  const newestRow = pending[pending.length - 1];
  const newestMs = newestRow === undefined ? null : busFeedEventMs(newestRow.event);
  return {
    status: 'ok',
    pending: pending.length,
    stale,
    cursor: cursorRead.state,
    cursorAt: cursorRead.state === 'present' ? cursorRead.cursor.at : null,
    omitted: feed.eventsOmitted ?? null,
    windowed: feed.eventsWindowed ?? null,
    pendingSince: pendingSinceMs === null ? null : new Date(pendingSinceMs).toISOString(),
    jobs: [...jobs],
    newest: newestRow === undefined ? null : {
      kind: newestRow.event.kind,
      at: newestMs === null ? null : new Date(newestMs).toISOString(),
      text: newestRow.event.text,
    },
  };
}

function resolveLagInputs(options: { runsDir?: string; cursorFile?: string; staleMs?: number; now?: () => number }):
  { runsRoot: string; cursorFile: string; staleMs: number; nowMs: number } {
  const runsRoot = options.runsDir ?? runsDir();
  const cursorFile = options.cursorFile ?? join(runsRoot, 'queue', 'bus-mirror.cursor');
  const staleMs = options.staleMs !== undefined && Number.isFinite(options.staleMs) && options.staleMs >= 0
    ? options.staleMs : BUS_MIRROR_LAG_STALE_MS;
  const nowMs = (options.now ?? Date.now)();
  return { runsRoot, cursorFile, staleMs, nowMs };
}

/**
 * The durable read of mirror lag: join the feed's newest dispatch events
 * against the persisted `{at,key}` cursor exactly the way
 * `mirrorDispatchToBus` does, and report what a pass would still have to
 * post. This is the only place the lag is visible — the pass's own state
 * (`getBusMirrorState`) is in-process on the verse server, so an agent, a
 * CLI read or a restarted host cannot see a stalled mirror without it.
 *
 * States mirror the feed's honesty rules: a throwing feed read or a
 * degraded events source that produced no observed coverage is
 * 'unavailable' (pending unknown, never guessed); a feed with no complete
 * events is 'missing' (verified nothing to mirror — the cursor's own state
 * is irrelevant when there is nothing to cover). Everything else is 'ok'
 * with `pending`/`stale` computed over the same sorted rows and skip rule
 * the pass applies, so this read and a live pass can never disagree about
 * which events are uncovered.
 */
export async function readBusMirrorLag(options: BusMirrorLagOptions = {}): Promise<BusMirrorLagRead> {
  const { runsRoot, cursorFile, staleMs, nowMs } = resolveLagInputs(options);
  const readFeed = options.readFeed ?? ((opts: { runsDir: string; limit: number }) => readFleetBusFeed(opts));
  let feed: BusMirrorLagFeed;
  try { feed = await readFeed({ runsDir: runsRoot, limit: BUS_MIRROR_FEED_LIMIT_MAX }); }
  catch { return { status: 'unavailable' }; }
  return busMirrorLagFromFeed(feed, { cursorFile, staleMs, nowMs });
}

/** The synchronous twin of `readBusMirrorLag` — the same runs-root and
 * cursor resolution, the same stale bound and clock, and the same verdict —
 * for callers that cannot await (the `agents bus status` probe). Its feed
 * is `readFleetBusFeedEventsSync`, the synchronous events read that shares
 * `tailFinish`/`projectEvents` with `readFleetBusFeed`, so this read and
 * the async one observe identical events and coverage on the same files.
 * `readFeedSync` is the test seam `readFeed` gives the async read. */
export interface BusMirrorLagSyncOptions {
  runsDir?: string;
  cursorFile?: string;
  staleMs?: number;
  readFeedSync?: (opts: { runsDir: string; limit: number }) => BusMirrorLagFeed;
  now?: () => number;
}

export function readBusMirrorLagSync(options: BusMirrorLagSyncOptions = {}): BusMirrorLagRead {
  const { runsRoot, cursorFile, staleMs, nowMs } = resolveLagInputs(options);
  const readFeed = options.readFeedSync ?? ((opts: { runsDir: string; limit: number }): BusMirrorLagFeed => {
    const page = readFleetBusFeedEventsSync({ runsDir: opts.runsDir, limit: opts.limit });
    return { events: page.events, sources: { events: page.source },
      eventsOmitted: page.eventsOmitted, eventsWindowed: page.eventsWindowed };
  });
  let feed: BusMirrorLagFeed;
  try { feed = readFeed({ runsDir: runsRoot, limit: BUS_MIRROR_FEED_LIMIT_MAX }); }
  catch { return { status: 'unavailable' }; }
  return busMirrorLagFromFeed(feed, { cursorFile, staleMs, nowMs });
}

/**
 * The bus-health verdict `agents bus status`'s `busMirror` section and
 * `work mine`'s `busMirror` section both serve — the
 * `readBusMirrorLagSync` projection reduced to counts and the cursor's
 * own state, never event text, job ids, envelope ids or bodies, so the
 * two surfaces can never disagree about whether the dispatch→bus mirror
 * is behind. `state` mirrors the read's own honesty: 'missing' a
 * verified feed with no complete dispatch events (real zeros — nothing
 * to mirror, and the cursor was never evaluated), 'unavailable' a feed
 * or coverage that could not be proven (every count null, never a
 * guessed 0), 'ok' the pending set was counted.
 */
export interface BusMirrorLagProbe {
  /** 'missing' a verified feed with no complete dispatch events (nothing
   * to mirror), 'unavailable' the feed or its coverage could not be
   * proven, 'ok' the pending set was counted. */
  state: 'missing' | 'unavailable' | 'ok';
  /** Feed events the cursor has not covered inside the scanned window —
   * the same proven-floor count the inbox reports when coverage was
   * partial; 0 on a verified-missing feed (nothing to mirror), null when
   * the pending set could not be proven. */
  pending: number | null;
  /** Pending events whose timestamp proves them older than the stale
   * bound — the debt a live mirror would already have cleared; 0 on a
   * verified-missing feed, null when the pending set could not be
   * proven. */
  stale: number | null;
  /** The cursor file's state — 'present' a parsed position, 'missing' a
   * verified-absent file, 'unreadable' present-but-invalid; null unless
   * ok. */
  cursor: 'present' | 'missing' | 'unreadable' | null;
  /** ISO instant the oldest pending event proves — when the unmirrored
   * debt began; null when nothing pending carries a parseable time or
   * the read is not ok. */
  pendingSince: string | null;
  /** Parsed dispatch events beyond the shown page inside the scanned
   * tail — the same proven-in-window count the feed reports; null when
   * the file's coverage was not observed or the read is not ok. */
  omitted: number | null;
  /** The events file exceeded its read window, so older events were
   * never observed; null when unobserved or the read is not ok. */
  windowed: boolean | null;
}

/**
 * The synchronous bus-health probe both bus surfaces share: the
 * `readBusMirrorLagSync` verdict projected to `BusMirrorLagProbe`, total
 * by contract — a throwing read or projection degrades to 'unavailable'
 * with every count null, never a guessed count and never a thrown digest
 * section.
 */
export function probeBusMirrorLagSync(options: BusMirrorLagSyncOptions = {}): BusMirrorLagProbe {
  const unavailable: BusMirrorLagProbe = { state: 'unavailable', pending: null, stale: null,
    cursor: null, pendingSince: null, omitted: null, windowed: null };
  try {
    const lag = readBusMirrorLagSync(options);
    if (lag.status === 'ok') {
      return { state: 'ok', pending: lag.pending, stale: lag.stale, cursor: lag.cursor,
        pendingSince: lag.pendingSince, omitted: lag.omitted, windowed: lag.windowed };
    }
    // A verified feed with no complete events proves nothing pends —
    // real zeros, the same verified-missing convention the sibling
    // sections keep; the cursor was never evaluated.
    if (lag.status === 'missing') {
      return { state: 'missing', pending: 0, stale: 0, cursor: null,
        pendingSince: null, omitted: null, windowed: null };
    }
    return unavailable;
  } catch {
    return unavailable;
  }
}

// ---------------------------------------------------------------------------
// The in-process loop — one unref'd interval per process, armed on first call.
// ---------------------------------------------------------------------------

export interface BusMirrorState {
  started: boolean; lastRunAt: string | null;
  posted: number; skipped: number; reason: BusMirrorReason | null;
  /** Last run's feed-coverage report: parsed events still hidden after the widest read, and whether the events file exceeded its read window. Null until a run reports them — unknown, never assumed clear. */
  omitted: number | null; windowed: boolean | null;
}
const mirrorState: BusMirrorState = { started: false, lastRunAt: null, posted: 0, skipped: 0, reason: null,
  omitted: null, windowed: null };
let timer: ReturnType<typeof setInterval> | null = null;
let tickInFlight: Promise<void> | null = null;

/** Idempotent: a second call while running is a no-op that returns the same
 * stop function. The first pass runs immediately; each tick is guarded so a
 * slow run never overlaps itself and a thrown mirror can never escape. */
export function startBusMirrorLoop(opts: StartBusMirrorOptions = {}): () => void {
  if (mirrorState.started) return stopBusMirrorLoop;
  mirrorState.started = true;
  const intervalMs = Number.isFinite(opts.intervalMs) && opts.intervalMs! > 0
    ? Math.floor(opts.intervalMs!) : BUS_MIRROR_INTERVAL_MS;
  const fire = (): void => {
    if (tickInFlight) return;
    tickInFlight = Promise.resolve()
      .then(() => mirrorDispatchToBus(opts))
      .then((run) => {
        mirrorState.lastRunAt = new Date((opts.now ?? Date.now)()).toISOString();
        mirrorState.posted += run.posted;
        mirrorState.skipped += run.skipped;
        mirrorState.reason = run.reason;
        mirrorState.omitted = run.omitted;
        mirrorState.windowed = run.windowed;
      })
      .catch(() => { mirrorState.reason = 'unavailable'; })
      .finally(() => { tickInFlight = null; });
  };
  timer = setInterval(fire, intervalMs);
  (timer as { unref?: () => void }).unref?.();
  fire();
  return stopBusMirrorLoop;
}

export function getBusMirrorState(): BusMirrorState { return { ...mirrorState }; }

export function stopBusMirrorLoop(): void {
  if (timer) { clearInterval(timer); timer = null; }
  mirrorState.started = false;
}
