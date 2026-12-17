/** Desktop read of the owner thread (iMessage, Telegram, Slack, email and desktop
 * lines in one ordered file) plus per-channel adapter state. Read-only: no
 * transports are passed, so this never sends, pulls or touches a channel. Owner
 * message bodies are private, so it answers only the local dispatch session.
 * Also exports the best-effort mirror of a desktop inbox post onto the thread. */
import { join } from 'node:path';
import { ashlrHome } from '../cloud/store.js';
import { MASON_THREAD_CHANNEL, MASON_THREAD_JOB, MASON_THREAD_SCHEMA, readMasonThread } from '../comms/mason-thread.js';
import { parseSince } from '../fleet/agent-messages.js';
import type { LeaderBriefV1 } from '../fleet/leader-job-brief.js';
import type { ApiModule } from './api-modules.js';
import { sendJson } from '../web/api-http-helpers.js';
import { fixedOwnerConfigDir, fixedOwnerRunsDir, loadOwnerThreadSettings, type OwnerThreadSettings } from '../comms/owner-channel.js';
import { OWNER_CHANNELS, isOwnerChannel, type OwnerChannel } from '../comms/leader-mailbox.js';
import { OWNER_THREAD_CONTAINS_MAX, acceptOwnerInbound, isOwnerThreadKey, readOwnerCommsStatus, readOwnerThread, type OwnerThreadMessage, type OwnerThreadOptions, type OwnerThreadResult } from '../comms/owner-thread.js';

export const VERSE_OWNER_THREAD_PATH = '/api/verse/comms/owner-thread';
/** Read-only "status now" brief for the Leader pane; same dispatch gate as the thread. */
export const VERSE_OWNER_STATUS_PATH = `${VERSE_OWNER_THREAD_PATH}/status`;
/** Read-only comms.toml confirmation for Settings. There is no write twin: the flag is Mason's alone. */
export const VERSE_OWNER_COMMS_LIMITS_PATH = `${VERSE_OWNER_THREAD_PATH}/comms-limits`;
/** Read-only one-timeline view for the Mason panel: same data as `phm mason thread --json`. */
export const VERSE_MASON_THREAD_PATH = '/api/verse/comms/mason-thread';
/** Read-only twin of `phm leader brief --json` for the Leader card: the typed brief, nothing reshaped. */
export const VERSE_LEADER_BRIEF_PATH = '/api/verse/comms/leader-brief';
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 200;

export interface OwnerThreadApiDeps {
  /** Default: the fixed owner runs dir (neither env nor the request picks it). */
  runsDir?: string;
  /** Default: the fixed owner config dir. */
  configDir?: string;
  /** Settings seam for tests; default loads them from configDir. */
  settings?: OwnerThreadSettings;
  /** Bus root and leader mailbox seams for tests; default is the thread's own. */
  busRoot?: string;
  mailbox?: OwnerThreadOptions['mailbox'];
  /** Status brief seam for tests; default is the Leader's instant brief. */
  statusBrief?: () => Promise<string>;
  /** Leader job brief seam for tests; default is the same read `phm leader brief` makes. */
  jobBrief?: () => Promise<LeaderBriefV1>;
  /** Clock seam for tests. */
  now?: () => number;
}

/** The fixed owner dirs, never `$HOME` or the request, unless a test injects them. */
function runtime(deps: OwnerThreadApiDeps): OwnerThreadOptions {
  return {
    runsDir: deps.runsDir ?? fixedOwnerRunsDir(),
    settings: deps.settings ?? loadOwnerThreadSettings(deps.configDir ?? fixedOwnerConfigDir()),
    ...(deps.busRoot ? { busRoot: deps.busRoot } : {}),
    ...(deps.mailbox ? { mailbox: deps.mailbox } : {}),
    ...(deps.now ? { now: deps.now } : {}),
  };
}

const UNAVAILABLE = { schema: 'comms.owner-thread.v1', threadId: 'owner', messages: [], receipts: {}, awaitingReply: null, undeliveredReplies: null, mirrorPending: null, unavailable: true, matched: null, omitted: null, receiptsCoverage: null } as const;

/** 1..200, or null for anything that is not a plain integer in range. */
function parseLimit(raw: string | null): number | null {
  if (raw === null) return DEFAULT_LIMIT;
  if (!/^\d{1,4}$/.test(raw)) return null;
  const value = Number(raw);
  return value >= 1 && value <= MAX_LIMIT ? value : null;
}

export function createOwnerThreadApi(deps: OwnerThreadApiDeps = {}): ApiModule {
  return async (ctx, req, res, path, method) => {
    if (path !== VERSE_OWNER_THREAD_PATH && path !== VERSE_OWNER_STATUS_PATH && path !== VERSE_OWNER_COMMS_LIMITS_PATH && path !== VERSE_MASON_THREAD_PATH && path !== VERSE_LEADER_BRIEF_PATH) return false;
    if (method !== 'GET') {
      sendJson(res, 405, { error: 'The owner thread is read only here.' });
      return true;
    }
    if (!ctx.allowDispatch) {
      sendJson(res, 404, { error: 'not found' });
      return true;
    }
    if (path === VERSE_MASON_THREAD_PATH) {
      const now = deps.now?.() ?? Date.now();
      const params = new URL(req.url ?? path, 'http://localhost').searchParams;
      let sinceMs: number | null = null;
      let beforeMs: number | undefined;
      let channel: string | undefined;
      let direction: 'inbound' | 'outbound' | undefined;
      let contains: string | undefined;
      let job: string | undefined;
      try {
        sinceMs = parseSince(params.get('since') ?? '1d', now);
        const beforeRaw = params.get('before');
        if (beforeRaw !== null) {
          const parsed = parseSince(beforeRaw, now);
          if (parsed === null) { sendJson(res, 400, { error: 'before takes 15m, 2h, 1d, epoch ms or an ISO time.' }); return true; }
          beforeMs = parsed;
        }
        const channelRaw = params.get('channel');
        if (channelRaw !== null) {
          if (!MASON_THREAD_CHANNEL.test(channelRaw)) { sendJson(res, 400, { error: 'channel takes a lowercase channel name (letters, digits, ".", "_" or "-").' }); return true; }
          channel = channelRaw;
        }
        const directionRaw = params.get('direction');
        if (directionRaw !== null) {
          if (directionRaw !== 'inbound' && directionRaw !== 'outbound') { sendJson(res, 400, { error: 'direction must be inbound or outbound.' }); return true; }
          direction = directionRaw;
        }
        const containsRaw = params.get('contains');
        if (containsRaw !== null) {
          if (containsRaw.trim() === '' || containsRaw.length > OWNER_THREAD_CONTAINS_MAX) {
            sendJson(res, 400, { error: `contains takes a non-empty search text of at most ${OWNER_THREAD_CONTAINS_MAX} characters.` });
            return true;
          }
          contains = containsRaw;
        }
        const jobRaw = params.get('job');
        if (jobRaw !== null) {
          if (!MASON_THREAD_JOB.test(jobRaw)) { sendJson(res, 400, { error: 'job takes a job id (1-128 printable characters, no spaces).' }); return true; }
          job = jobRaw;
        }
      } catch { /* 400 below */ }
      if (sinceMs === null) {
        sendJson(res, 400, { error: 'since takes 15m, 2h, 1d, epoch ms or an ISO time.' });
        return true;
      }
      try {
        const options = runtime(deps);
        sendJson(res, 200, await readMasonThread({ runsDir: options.runsDir, busRoot: deps.busRoot ?? join(ashlrHome(), 'fleet'), owner: options, sinceMs, now,
          ...(beforeMs === undefined ? {} : { beforeMs }),
          ...(channel === undefined ? {} : { channel }),
          ...(direction === undefined ? {} : { direction }),
          ...(contains === undefined ? {} : { contains }),
          ...(job === undefined ? {} : { job }) }));
      } catch {
        sendJson(res, 200, { schema: MASON_THREAD_SCHEMA, unavailable: true });
      }
      return true;
    }
    if (path === VERSE_LEADER_BRIEF_PATH) {
      try {
        // Loaded on first ask: it reads the queue, ledger and pools, which only this route needs.
        const brief = await (deps.jobBrief ? deps.jobBrief() : (await import('../fleet/leader-job-brief.js')).readJobBrief({ ...(deps.now ? { now: deps.now() } : {}) }));
        sendJson(res, 200, brief);
      } catch {
        sendJson(res, 200, { schema: 'leader.brief.v1', unavailable: true });
      }
      return true;
    }
    if (path === VERSE_OWNER_STATUS_PATH) {
      try {
        // Loaded on first ask: the brief composer is heavy and only this route needs it.
        const text = await (deps.statusBrief ? deps.statusBrief() : (await import('../comms/leader-line.js')).instantBrief(ctx.cfg));
        sendJson(res, 200, { schema: 'comms.owner-status.v1', text, at: new Date(deps.now?.() ?? Date.now()).toISOString() });
      } catch {
        sendJson(res, 200, { schema: 'comms.owner-status.v1', unavailable: true });
      }
      return true;
    }
    if (path === VERSE_OWNER_COMMS_LIMITS_PATH) {
      // Same parseCommsConfirmation read of the same fixed comms.toml the owner sends gate on.
      const configDir = deps.configDir ?? fixedOwnerConfigDir();
      try {
        const confirmedByMason = (deps.settings ?? loadOwnerThreadSettings(configDir)).confirmed;
        sendJson(res, 200, { schema: 'comms.limits.v1', confirmedByMason, path: join(configDir, 'comms.toml') });
      } catch {
        sendJson(res, 200, { schema: 'comms.limits.v1', unavailable: true });
      }
      return true;
    }
    let limit: number | null;
    let channel: OwnerChannel | undefined;
    let direction: OwnerThreadMessage['direction'] | undefined;
    let since: number | undefined;
    let beforeAt: number | undefined;
    let contains: string | undefined;
    let replyTo: string | undefined;
    let awaiting: boolean | undefined;
    let undelivered: boolean | undefined;
    let mirrorPending: boolean | undefined;
    try {
      const params = new URL(req.url ?? path, 'http://localhost').searchParams;
      limit = parseLimit(params.get('limit'));
      const channelRaw = params.get('channel');
      if (channelRaw !== null) {
        if (!isOwnerChannel(channelRaw)) {
          sendJson(res, 400, { error: `channel must be one of: ${OWNER_CHANNELS.join(', ')}.` });
          return true;
        }
        channel = channelRaw;
      }
      const directionRaw = params.get('direction');
      if (directionRaw !== null) {
        if (directionRaw !== 'inbound' && directionRaw !== 'outbound') {
          sendJson(res, 400, { error: 'direction must be inbound or outbound.' });
          return true;
        }
        direction = directionRaw;
      }
      const sinceRaw = params.get('since');
      if (sinceRaw !== null) {
        const parsed = parseSince(sinceRaw);
        if (parsed === null) {
          sendJson(res, 400, { error: 'since takes 15m, 2h, 1d, epoch ms or an ISO time.' });
          return true;
        }
        since = parsed;
      }
      const beforeAtRaw = params.get('beforeAt');
      if (beforeAtRaw !== null) {
        const parsed = parseSince(beforeAtRaw);
        if (parsed === null) {
          sendJson(res, 400, { error: 'beforeAt takes 15m, 2h, 1d, epoch ms or an ISO time.' });
          return true;
        }
        beforeAt = parsed;
      }
      const containsRaw = params.get('contains');
      if (containsRaw !== null) {
        if (containsRaw.trim() === '' || containsRaw.length > OWNER_THREAD_CONTAINS_MAX) {
          sendJson(res, 400, { error: `contains takes a non-empty search text of at most ${OWNER_THREAD_CONTAINS_MAX} characters.` });
          return true;
        }
        contains = containsRaw;
      }
      const replyToRaw = params.get('replyTo');
      if (replyToRaw !== null) {
        if (!isOwnerThreadKey(replyToRaw)) {
          sendJson(res, 400, { error: 'replyTo takes an owner-thread message key.' });
          return true;
        }
        replyTo = replyToRaw;
      }
      const awaitingRaw = params.get('awaiting');
      if (awaitingRaw !== null) {
        if (awaitingRaw !== 'true' && awaitingRaw !== 'false') {
          sendJson(res, 400, { error: 'awaiting takes true or false.' });
          return true;
        }
        awaiting = awaitingRaw === 'true';
      }
      const undeliveredRaw = params.get('undelivered');
      if (undeliveredRaw !== null) {
        if (undeliveredRaw !== 'true' && undeliveredRaw !== 'false') {
          sendJson(res, 400, { error: 'undelivered takes true or false.' });
          return true;
        }
        undelivered = undeliveredRaw === 'true';
      }
      const mirrorPendingRaw = params.get('mirrorPending');
      if (mirrorPendingRaw !== null) {
        if (mirrorPendingRaw !== 'true' && mirrorPendingRaw !== 'false') {
          sendJson(res, 400, { error: 'mirrorPending takes true or false.' });
          return true;
        }
        mirrorPending = mirrorPendingRaw === 'true';
      }
    } catch {
      limit = null;
    }
    if (limit === null) {
      sendJson(res, 400, { error: `limit must be an integer from 1 to ${MAX_LIMIT}.` });
      return true;
    }
    try {
      const options = runtime(deps);
      const filter = channel !== undefined || direction !== undefined || since !== undefined || beforeAt !== undefined || contains !== undefined || replyTo !== undefined || awaiting !== undefined || undelivered !== undefined || mirrorPending !== undefined
        ? { ...(channel !== undefined ? { channel } : {}), ...(direction !== undefined ? { direction } : {}), ...(since !== undefined ? { since } : {}), ...(beforeAt !== undefined ? { beforeAt } : {}), ...(contains !== undefined ? { contains } : {}), ...(replyTo !== undefined ? { replyTo } : {}), ...(awaiting !== undefined ? { awaiting } : {}), ...(undelivered !== undefined ? { undelivered } : {}), ...(mirrorPending !== undefined ? { mirrorPending } : {}) }
        : undefined;
      const thread = readOwnerThread(options, limit, filter);
      const { adapters, kill, paused } = readOwnerCommsStatus(options);
      sendJson(res, 200, {
        ...thread,
        status: {
          kill,
          paused,
          adapters: adapters.map(({ id, enabled, configured, halted, reason, nextStep }) => ({ id, enabled, configured, halted, reason, nextStep })),
        },
      });
    } catch {
      sendJson(res, 200, UNAVAILABLE);
    }
    return true;
  };
}

export const handleOwnerThreadApi: ApiModule = createOwnerThreadApi();

/**
 * Copy an accepted desktop inbox text onto the owner thread. Best-effort: it
 * never throws, and KILL, pause, an unconfirmed owner or a bad key come back
 * as a status the caller may ignore. The key derives from the inbox receipt's
 * stable dedupe key, so a repost is one thread message.
 */
export async function mirrorInboxToOwnerThread(text: string, dedupeKey: string, deps: OwnerThreadApiDeps = {}): Promise<{ status: OwnerThreadResult['status'] }> {
  try {
    const options = runtime(deps);
    const senderId = options.settings.owners.desktop;
    if (!senderId) return { status: 'unavailable' };
    const result = await acceptOwnerInbound({
      channel: 'desktop', senderId, text, idempotencyKey: `inbox:${dedupeKey.slice(0, 40)}`, at: (deps.now ?? Date.now)(),
    }, options);
    return { status: result.status };
  } catch { return { status: 'unavailable' }; }
}
