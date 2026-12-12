/** Desktop surface for the Nov12 22:30 ET coordination work board: the same
 * bounded `listWorkBoard` read `ashlr fleet work-board --json` and the MCP
 * `fleet_work_board` tool serve — recent durable bus requests classified
 * RECEIVED / ASSIGNED / RUNNING / BLOCKED / VERIFIED with named claim owners,
 * newest first. Read-only: takes no writer lock, writes nothing, makes no
 * network calls and never returns message bodies. The fleet root is always
 * the server-owned <ashlrHome>/fleet — the request picks no root, path or
 * cwd. An unreadable inbox reports the board's own 'unavailable' shape,
 * never an invented empty "available" board.
 *
 * POST /api/verse/fleet/work-board/result is the desktop "record result"
 * action: it posts exactly the evidence-shaped bus reply `ashlr fleet
 * work-result` posts (shared workResultBody + postBusReply, same default
 * store). A result receipt is evidence, not authority: it does not complete
 * or release a claim, and routing labels do not authenticate the responder.
 * The V1 dispatch + mutation-token gate in verse-api.ts runs before this
 * module sees any non-GET request; no second token check lives here.
 *
 * `?state=` keeps only items the shared classifier placed in that state
 * (RECEIVED / ASSIGNED / RUNNING / BLOCKED / VERIFIED); the board then also
 * reports `state` and `matched`, the true filtered total across the whole
 * settled scan before the display cap — never a count of the shown window.
 * `?since=`/`?before=` keep only requests whose recorded receivedAt falls
 * inside the `[since, before)` window — since inclusive, before exclusive,
 * the same bound every bus read applies — resolved through the shared
 * `15m|2h|1d|epoch-ms|ISO` grammar against this server's clock; under a time
 * bound the board reports `matched` the same way `state` does.
 * `?channel=`/`?topic=`/`?id=` are the address filters every bus read
 * shares, decided on each request envelope's own `to`/`id` fields with no
 * registry dependence: `channel` keeps requests addressed to
 * `group:<channel>:*` — the room's whole traffic under every topic —
 * `topic` keeps requests addressed to a well-formed `group:<room>:<topic>`
 * label carrying that exact topic component through the shared
 * `groupAddressTopicOf` match, composing with `channel` into one room AND
 * one topic, and `id` keeps only the request whose own wire id is strictly
 * equal. `?to=`/`?with=`/`?from=`/`?excludeFrom=` are the shared
 * sender/recipient filters resolved through the bus registry beside the
 * store — `to` under the pending-address rule `bus next` claims by,
 * `with` keeping only the two-way exchange the `to` agent and one peer
 * name (either direction on the request's to/from labels, the same
 * pairwise rule every bus `--with` read applies, and requiring `to`),
 * `from`/`excludeFrom` under the sender-label rule, exact-label matching
 * kept on an unresolvable ref or unreadable registry so unknown identity
 * state never widens the read. `?priority=` keeps one exact P0..P3 band, `?job=` requests whose
 * body names that job through the shared `busBodyJobMatch` rule,
 * `?bodyKind=` requests whose body carries that exact kind discriminator
 * through the shared `busBodyKind` own-field match (case-sensitive),
 * `?result=` requests whose body is a `work.result` receipt reporting that
 * one outcome, `?key=` requests whose body declares a claim key overlapping
 * that v2 claim key under the shared `busBodyClaimKeyMatch`/`claimKeysOverlap`
 * verdict every bus read's key filter applies — a `work.post` body's
 * `claimKeys` entry or a `work.claim`/`work.release`/`work.result` body's
 * own `claimKey`, decided on each request envelope's own body with no feed
 * join and a body declaring no key never matching — `?repo=` requests
 * whose body provably scopes to that one `owner/name` repo under the
 * shared `busBodyRepoMatch` verdict every bus read's `--repo` applies —
 * a `work.post` body's own `repo` slug equal case-insensitively or any
 * claim key the body declares repo-scoped to it, a body naming no repo
 * never matching — and `?contains=`
 * requests whose scrubbed one-line summary
 * carries the needle as a case-insensitive substring — the same shared
 * bus-read filters `ashlr fleet work-board` and `fleet_work_board` apply.
 * The board lists requests only, so the reply-citation filter never
 * applies — every listed request is by definition not a reply — and
 * `thread` here is the channel_ref scope, not the v2 body thread label.
 * Under `state`, a time bound or one of the narrowing filters the board
 * reports `matched` the same way `state` does. */
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ApiModule } from './api-modules.js';
import { readBody, sendJson } from '../web/api.js';
import { ashlrHome } from '../cloud/store.js';
import {
  listWorkBoard,
  WORK_BOARD_DEFAULT_LIMIT,
  WORK_BOARD_MAX_LIMIT,
  type WorkBoardResult,
} from '../comms/work-board.js';
import { WORK_ITEM_STATES, type WorkItemState } from '../comms/work-item-state.js';
import { parseSince } from '../fleet/agent-messages.js';
import { BUS_PRIORITIES, type BusPriority } from '../fleet/bus-envelope.js';
import { parseClaimKey, WORK_RESULT_OUTCOMES, type WorkResultOutcome } from '../agents/bus-v2-schema.js';
import { busReadContains } from '../agents/bus-unified.js';
import { busWorkFeedRepoKey } from '../agents/bus-work-feed-read.js';
import { agentChannelNameSchema } from '../agents/bus-identity.js';
import { workResultBody, type WorkResultBody } from '../comms/work-result-body.js';
import { postBusReply, replyResult, type ReplyResult } from '../fleet/bus-reply-post.js';
import { sanitizePublicJson } from '../util/public-json.js';
import { VERSE_FLEET_ORDER_STATE_PATH, handleFleetOrderStateApi } from './fleet-order-state-api.js';
import { VERSE_FLEET_REVIEW_PICK_PATH, handleFleetReviewPickApi } from './fleet-review-pick-api.js';

export const VERSE_FLEET_WORK_BOARD_PATH = '/api/verse/fleet/work-board';
export const VERSE_FLEET_WORK_RESULT_PATH = `${VERSE_FLEET_WORK_BOARD_PATH}/result`;
/** Body cap for POST /result: the largest legal reply is a few KiB of ids and text. */
export const WORK_RESULT_MAX_BODY_BYTES = 16 * 1024;

const MAX_THREAD_CHARS = 200;
const MAX_ADDRESS_CHARS = 128;
const ADDRESS_LABEL = /^[\x21-\x7e]{1,128}$/;

export interface FleetWorkBoardApiDeps {
  /** Reader seam for tests. Default: listWorkBoard() at the server fleet root. */
  read?: (opts: { root: string; now: number; limit?: number; channelRef?: string; state?: WorkItemState;
    since?: number; before?: number; channel?: string; topic?: string; id?: string;
    to?: string; with?: string; from?: string; excludeFrom?: string; priority?: BusPriority;
    job?: string; bodyKind?: string; result?: WorkResultOutcome; key?: string; repo?: string; contains?: string }) => WorkBoardResult;
  /** Clock seam for tests; stamps asOf and feeds the classifier. */
  now?: () => Date;
  /** Poster seam for tests. Default: postBusReply() at the default fleet root, as the CLI. */
  postReply?: (requestId: string, replyId: string, body: WorkResultBody) => ReplyResult;
  /** Sub-path module for /work-board/orders. Default: handleFleetOrderStateApi. */
  orders?: ApiModule;
  /** Sub-path module for /work-board/review-pick. */
  reviewPick?: ApiModule;
}

const MAX_ID_CHARS = 200;
const RESULT_KEYS = new Set(['pr', 'head', 'tests', 'artifact', 'blocked']);
const TOP_KEYS = new Set(['requestId', 'replyId', 'result']);
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_CHARS && !CONTROL.test(value);
}

/** ReplyResult outcome → HTTP status. posted/duplicate are both success (a
 * retry with the same reply id is idempotent); invalid-input → 400;
 * request-not-found (missing or expired request) → 404; transport-refused
 * whose store answer was 'conflict' (the reply id already carries a
 * different body) → 409; every other transport refusal (store missing,
 * contended, full, unreadable) → 503, since a retry may succeed. */
function statusFor(result: ReplyResult): number {
  switch (result.outcome) {
    case 'posted': case 'duplicate': return 200;
    case 'invalid-input': return 400;
    case 'request-not-found': return 404;
    default: return result.transport === 'conflict' ? 409 : 503;
  }
}

async function handleResultPost(req: IncomingMessage, res: ServerResponse,
  post: NonNullable<FleetWorkBoardApiDeps['postReply']>): Promise<void> {
  let raw: string;
  try {
    raw = await readBody(req, WORK_RESULT_MAX_BODY_BYTES);
  } catch {
    sendJson(res, 413, { error: 'request body too large' });
    return;
  }
  let parsed: unknown;
  try { parsed = JSON.parse(raw) as unknown; } catch { parsed = undefined; }
  const invalid = (error: string): void => sendJson(res, 400, { outcome: 'invalid-input', error });
  if (!isRecord(parsed) || Object.keys(parsed).some(k => !TOP_KEYS.has(k))) {
    return invalid('body must be {requestId, replyId, result}.');
  }
  const { requestId, replyId, result } = parsed;
  if (!validId(requestId) || !validId(replyId)) {
    return invalid(`requestId and replyId must be non-empty strings of at most ${MAX_ID_CHARS} chars without control characters.`);
  }
  const body = isRecord(result) && Object.keys(result).every(k => RESULT_KEYS.has(k)) ? workResultBody(result) : null;
  if (!body) return invalid('result must be exactly one of {pr, head}, {tests}, {artifact} or {blocked}.');
  let reply: ReplyResult;
  try {
    reply = post(requestId, replyId, body);
  } catch {
    reply = replyResult('transport-refused');
  }
  sendJson(res, statusFor(reply), sanitizePublicJson(reply));
}

/** Absent → the board default; a plain integer → clamped to 1..MAX; anything else → null (400). */
function parseLimit(raw: string | null): number | null {
  if (raw === null) return WORK_BOARD_DEFAULT_LIMIT;
  if (!/^-?\d+$/.test(raw)) return null;
  return Math.min(Math.max(Number(raw), 1), WORK_BOARD_MAX_LIMIT);
}

export function createFleetWorkBoardApi(deps: FleetWorkBoardApiDeps = {}): ApiModule {
  const read = deps.read ?? ((opts) => listWorkBoard(opts));
  const now = deps.now ?? (() => new Date());
  const post = deps.postReply ?? ((requestId, replyId, body) => postBusReply(requestId, replyId, body));
  const orders = deps.orders ?? handleFleetOrderStateApi;
  const reviewPick = deps.reviewPick ?? handleFleetReviewPickApi;
  return async (ctx, req, res, path, method) => {
    if (path === VERSE_FLEET_ORDER_STATE_PATH) return orders(ctx, req, res, path, method);
    if (path === VERSE_FLEET_REVIEW_PICK_PATH) return reviewPick(ctx, req, res, path, method);
    if (path === VERSE_FLEET_WORK_RESULT_PATH) {
      if (method !== 'POST') sendJson(res, 405, { error: 'method not allowed' });
      else await handleResultPost(req, res, post);
      return true;
    }
    if (path !== VERSE_FLEET_WORK_BOARD_PATH) return false;
    if (method !== 'GET') {
      sendJson(res, 405, { error: 'method not allowed' });
      return true;
    }
    let params: URLSearchParams;
    try {
      params = new URL(req.url ?? path, 'http://localhost').searchParams;
    } catch {
      params = new URLSearchParams();
    }
    const limit = parseLimit(params.get('limit'));
    if (limit === null) {
      sendJson(res, 400, { error: 'limit must be an integer.' });
      return true;
    }
    const thread = params.get('thread');
    if (thread !== null && thread.length > MAX_THREAD_CHARS) {
      sendJson(res, 400, { error: `thread must be a channel_ref of at most ${MAX_THREAD_CHARS} chars.` });
      return true;
    }
    const state = params.get('state');
    if (state !== null && !(WORK_ITEM_STATES as readonly string[]).includes(state)) {
      sendJson(res, 400, { error: `state must be one of ${WORK_ITEM_STATES.join(', ')}.` });
      return true;
    }
    const ms = now().getTime();
    const at = Number.isSafeInteger(ms) && ms >= 0 ? ms : 0;
    const asOf = new Date(at).toISOString();
    // The shared `15m|2h|1d|epoch-ms|ISO` grammar every bus read's time bound
    // takes, resolved against this server's clock — relative windows like
    // `15m` mean "15 minutes before this read", never a caller-supplied now.
    const sinceRaw = params.get('since');
    let since: number | undefined;
    if (sinceRaw !== null) {
      const resolved = parseSince(sinceRaw, at);
      if (resolved === null || !Number.isSafeInteger(resolved) || resolved < 0) {
        sendJson(res, 400, { error: 'since takes 15m, 2h, 1d, epoch ms or an ISO time.' });
        return true;
      }
      since = resolved;
    }
    const beforeRaw = params.get('before');
    let before: number | undefined;
    if (beforeRaw !== null) {
      const resolved = parseSince(beforeRaw, at);
      if (resolved === null || !Number.isSafeInteger(resolved) || resolved < 0) {
        sendJson(res, 400, { error: 'before takes 15m, 2h, 1d, epoch ms or an ISO time.' });
        return true;
      }
      before = resolved;
    }
    // The shared bus address filters, validated on the same strict
    // channel-name grammar every other bus read's --channel/--topic takes;
    // `id` takes the printable routing-label bound every bus --id read
    // validates. A malformed value is a 400, never a silently widened match.
    const channel = params.get('channel');
    if (channel !== null && !agentChannelNameSchema.safeParse(channel).success) {
      sendJson(res, 400, { error: 'channel takes a bus channel name (a-z, 0-9, _ -; 1-32 chars).' });
      return true;
    }
    const topic = params.get('topic');
    if (topic !== null && !agentChannelNameSchema.safeParse(topic).success) {
      sendJson(res, 400, { error: 'topic takes a bus channel name (a-z, 0-9, _ -; 1-32 chars).' });
      return true;
    }
    const id = params.get('id');
    if (id !== null && (id.length > MAX_ADDRESS_CHARS || !ADDRESS_LABEL.test(id))) {
      sendJson(res, 400, { error: `id takes a printable routing label of 1-${MAX_ADDRESS_CHARS} characters.` });
      return true;
    }
    // The shared bus-read sender/recipient and body filters, validated on
    // the same grammars every other bus read's flag and query applies: the
    // address refs and body-kind/job labels the printable routing-label
    // bound, `priority`/`result` their enums, `contains` the bounded
    // `busReadContains` needle. A malformed value is a 400, never a
    // silently widened match.
    const to = params.get('to'), withPeer = params.get('with'), from = params.get('from'), excludeFrom = params.get('excludeFrom'),
      job = params.get('job'), bodyKind = params.get('bodyKind');
    for (const [param, value] of [['to', to], ['with', withPeer], ['from', from], ['excludeFrom', excludeFrom],
      ['job', job], ['bodyKind', bodyKind]] as const) {
      if (value !== null && (value.length > MAX_ADDRESS_CHARS || !ADDRESS_LABEL.test(value))) {
        sendJson(res, 400, { error: `${param} takes a printable routing label of 1-${MAX_ADDRESS_CHARS} characters.` });
        return true;
      }
    }
    // `with`+`to` is the exchange read: with no addressed agent there is no
    // exchange for the peer to pair with — the same rule every bus `--with`
    // surface enforces before any store read.
    if (withPeer !== null && to === null) {
      sendJson(res, 400, { error: 'with takes a printable routing label and requires to.' });
      return true;
    }
    const priority = params.get('priority');
    if (priority !== null && !(BUS_PRIORITIES as readonly string[]).includes(priority)) {
      sendJson(res, 400, { error: 'priority must be one of P0, P1, P2, P3.' });
      return true;
    }
    const result = params.get('result');
    if (result !== null && !(WORK_RESULT_OUTCOMES as readonly string[]).includes(result)) {
      sendJson(res, 400, { error: 'result must be one of reserved, admitted, complete, failed.' });
      return true;
    }
    // `key` takes the wider v2 claim-key grammar `parseClaimKey` owns — the
    // same validation every other bus read's `key` filter and query param
    // applies, wider than the printable routing-label bound the address refs
    // share since a claim key may carry a `:`-qualified scope.
    const key = params.get('key');
    if (key !== null && parseClaimKey(key) === undefined) {
      sendJson(res, 400, { error: 'key takes a v2 claim key (repo:, path:, queue: or pr:).' });
      return true;
    }
    // `repo` takes the owner/name slug `busWorkFeedRepoKey` normalizes —
    // the same validation every other bus read's `--repo` applies, so a
    // malformed slug is a 400, never a silently widened match.
    const repoRaw = params.get('repo');
    const repo = repoRaw === null ? undefined : busWorkFeedRepoKey(repoRaw);
    if (repoRaw !== null && repo === undefined) {
      sendJson(res, 400, { error: 'repo takes an owner/name repo slug.' });
      return true;
    }
    const containsRaw = params.get('contains');
    const contains = containsRaw === null ? undefined : busReadContains(containsRaw);
    if (contains === null) {
      sendJson(res, 400, { error: 'contains takes bounded non-blank text.' });
      return true;
    }
    let board: WorkBoardResult;
    try {
      board = read({
        root: join(ashlrHome(), 'fleet'),
        now: at,
        limit,
        ...(thread !== null ? { channelRef: thread } : {}),
        ...(state !== null ? { state: state as WorkItemState } : {}),
        ...(since === undefined ? {} : { since }),
        ...(before === undefined ? {} : { before }),
        ...(channel === null ? {} : { channel }),
        ...(topic === null ? {} : { topic }),
        ...(id === null ? {} : { id }),
        ...(to === null ? {} : { to }),
        ...(withPeer === null ? {} : { with: withPeer }),
        ...(from === null ? {} : { from }),
        ...(excludeFrom === null ? {} : { excludeFrom }),
        ...(priority === null ? {} : { priority: priority as BusPriority }),
        ...(job === null ? {} : { job }),
        ...(bodyKind === null ? {} : { bodyKind }),
        ...(result === null ? {} : { result: result as WorkResultOutcome }),
        ...(key === null ? {} : { key }),
        ...(repo === undefined ? {} : { repo }),
        ...(contains === undefined ? {} : { contains }),
      });
    } catch {
      board = { items: [], inbox: 'unavailable', truncated: false, claims: 'unavailable' };
    }
    sendJson(res, 200, { ...board, asOf });
    return true;
  };
}

export const handleFleetWorkBoardApi: ApiModule = createFleetWorkBoardApi();
