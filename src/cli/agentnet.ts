import { countPeerInboxMatches, readPeerInbox, sendPeerMessage, type PeerBusOptions } from '../core/agentnet/peer-bus.js';
import { peerInboxMessageMatches, parsePeerInboxFilters, type PeerInboxFilterInput } from '../core/agentnet/peer-inbox.js';
import { agentnetPaths, listPeers, proposeSlackAction, readPeerWhoami, type PeerSession } from '../core/agentnet/slack-identities.js';
import { consumePeerWork } from '../core/agentnet/work-dispatch.js';
import { readEnvironmentCredential } from '../core/integrations/secrets.js';
import { readPeerFleet } from '../core/agentnet/mesh-read.js';
import { parseBusWorkFeedQuery, type BusWorkFeedQueryInput } from '../core/agents/bus-work-feed-query.js';
import { BUS_WORK_FEED_LIMIT_MAX, formatBusWorkFeed } from '../core/agents/bus-work-feed-read.js';
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameAgentMesh, frameBusWorkFeed, framePeerMail } from '../core/agents/bus-cli-adapters.js';
import { formatAgentMeshLines } from '../core/agents/mesh.js';
import { PROVIDERS, WORK_RESULT_OUTCOMES, WORK_STATUSES, WORK_TIERS } from '../core/agents/bus-v2-schema.js';
export const AGENTNET_USAGE = `phm agentnet peers mesh [--frame <cli>] [--json]
phm agentnet peers work-feed [--claims] [--open] [--claimable] [--diverged] [--status <${WORK_STATUSES.join('|')}>] [--job <id>] [--repo <owner/name>] [--provider <${PROVIDERS.join('|')}>] [--priority P0..P3] [--tier <${WORK_TIERS.join('|')}>] [--to <label>] [--with <peer>] [--owner <agent>] [--exclude-owner <agent>] [--holder <agent>] [--channel <name>] [--topic <topic>] [--result <${WORK_RESULT_OUTCOMES.join('|')}>] [--id <envelope-id>] [--key <claimKey>] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--contains <text>] [--limit <1-${BUS_WORK_FEED_LIMIT_MAX}>] [--frame <cli>] [--json]
phm agentnet peers list [--json]
phm agentnet peers whoami [--json]
phm agentnet peers read [--after <cursor>] [--matched] [--from <callsign>] [--exclude-from <callsign>] [--to <label>] [--with <peer>] [--since <15m|2h|1d|ISO|epoch>] [--before <when>] [--contains <text>] [--id <id>] [--kind <kind>] [--body-kind <kind>] [--priority P0..P3] [--peer-kind <task|review|handoff|query|social>] [--thread <id>] [--reply-to <id>] [--job <id>] [--result <reserved|admitted|complete|failed>] [--repo <owner/name>] [--key <claimKey>] [--frame <cli>] [--json]
phm agentnet peers send <to|#channel-id> <task|review|handoff|query|social> <text> [--reply-to <id>] [--thread <id>] [--json]
phm agentnet peers post <to> <work-json> [--json]
phm agentnet peers dispatch [--after <cursor>] [--from <callsign>] [--exclude-from <callsign>] [--to <label>] [--since <15m|2h|1d|ISO|epoch>] [--before <when>] [--contains <text>] [--id <id>] [--priority P0..P3] [--job <id>] [--repo <owner/name>] [--key <claimKey>] [--apply] [--json]
phm agentnet channels propose <name> [--apply] [--json]
phm agentnet identity register <callsign> [--json]`;
/** The read-filter flags `peers read` accepts; every verb outside the read-filter vocabulary refuses them (`peers work-feed` shares the names its query maps). `--repo` joins the shared names: the work-feed query consumes it too. */
const READ_FILTER_FLAGS = new Set(['--from', '--exclude-from', '--to', '--with', '--since', '--before', '--contains', '--id', '--kind', '--body-kind', '--priority', '--peer-kind', '--job', '--result', '--repo']);
/** The value flags only `peers work-feed` accepts beyond the read-filter names it shares (`--to`, `--with`, `--since`, `--before`, `--contains`, `--id`, `--job`, `--result`, `--repo`); every other verb refuses them. */
const FEED_VALUE_FLAGS = new Set(['--status', '--provider', '--tier', '--owner', '--exclude-owner', '--holder', '--channel', '--topic', '--key', '--limit']);
/** The read-only filter names `peers work-feed` refuses — its query has no sender, kind or thread dimension. */
const FEED_READ_ONLY_FLAGS = ['--from', '--exclude-from', '--kind', '--body-kind', '--peer-kind'] as const;
/** The read-filter flags `peers dispatch` accepts — the subset that can match an admitted `work.post`
 * proposal; the kind/peer-kind/thread/result dimensions a work.post never carries stay refused.
 * `--key` and `--repo` join it because a work.post body declares claimKeys and a repo slug —
 * the same dims `peers read` applies through the shared filter pair. */
const DISPATCH_FILTER_FLAGS = new Set(['--from', '--exclude-from', '--to', '--since', '--before', '--contains', '--id', '--priority', '--job', '--repo', '--key']);
/** Every flag name `peers work-feed` consumes; each maps to the same-named `parseBusWorkFeedQuery` key. */
const FEED_QUERY_KEYS = ['status', 'job', 'repo', 'provider', 'priority', 'tier', 'to', 'with', 'owner', 'excludeOwner', 'holder',
  'since', 'before', 'contains', 'channel', 'topic', 'result', 'id', 'key', 'limit'] as const;
/** The argv spelling of each feed query key that is not already `--<key>` — kebab-case flags for camelCase query keys. */
const FEED_FLAG_SPELLING: Partial<Record<(typeof FEED_QUERY_KEYS)[number], string>> = { excludeOwner: '--exclude-owner' };
/** The `--frame <cli>` vocabulary every bus read applies; anything outside it is a usage error. */
const frameCli = (value: string): BusCli | undefined =>
  (BUS_CLIS as readonly string[]).includes(value) ? value as BusCli : undefined;
/** Every usage refusal answers the same way — the usage text on stderr, exit
 * 2, and nothing on stdout, which stays reserved for real JSON results so a
 * refused argv never emits a fake page. The argument-parse loop and every
 * verb/flag guard route through it so no refusal exits silently. */
const usageFail = (): number => { console.error(AGENTNET_USAGE); return 2; };
export async function cmdAgentnet(args: string[], options: PeerBusOptions = {}, session: PeerSession = {
  lane: process.env.PHM_AGENTNET_LANE ?? '', sessionId: process.env.PHM_AGENTNET_SESSION_ID ?? '', token: readEnvironmentCredential('PHM_AGENTNET_SESSION_TOKEN') ?? '',
}): Promise<number> {
  if (!args.length || args.includes('--help') || args.includes('-h')) { console.log(AGENTNET_USAGE); return 0; }
  const positional: string[] = []; let after: number | undefined; let apply = false, replyTo: string | undefined, threadId: string | undefined;
  let feedClaims = false, feedOpen = false, feedClaimable = false, feedDiverged = false,
    frame: string | undefined, readMatched = false;
  const readFilters: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--json') continue;
    if (arg === '--after' && after === undefined) { const value = args[++i]; after = Number(value); if (!value || !/^\d+$/.test(value) || !Number.isSafeInteger(after)) return usageFail(); continue; }
    if (arg === '--apply' && !apply) { apply = true; continue; }
    if (arg === '--claims' && !feedClaims) { feedClaims = true; continue; }
    if (arg === '--open' && !feedOpen) { feedOpen = true; continue; }
    if (arg === '--claimable' && !feedClaimable) { feedClaimable = true; continue; }
    if (arg === '--diverged' && !feedDiverged) { feedDiverged = true; continue; }
    if (arg === '--matched' && !readMatched) { readMatched = true; continue; }
    if ((arg === '--reply-to' && replyTo === undefined) || (arg === '--thread' && threadId === undefined)) {
      const value = args[++i];
      if (!value || value.startsWith('-')) return usageFail();
      if (arg === '--reply-to') replyTo = value; else threadId = value;
      continue;
    }
    if (arg === '--frame' && frame === undefined) {
      const value = args[++i];
      if (value === undefined || value.startsWith('-')) return usageFail();
      frame = value;
      continue;
    }
    if ((READ_FILTER_FLAGS.has(arg) || FEED_VALUE_FLAGS.has(arg)) && readFilters[arg] === undefined) {
      const value = args[++i];
      if (value === undefined || value.startsWith('-')) return usageFail();
      readFilters[arg] = value;
      continue;
    }
    if (arg.startsWith('-')) return usageFail();
    positional.push(arg);
  }
  const [group, verb, name, kind, text] = positional;
  const hasReadFilters = Object.keys(readFilters).length > 0;
  const hasFeedFlags = feedClaims || feedOpen || feedClaimable || feedDiverged ||
    [...FEED_VALUE_FLAGS].some(flag => readFilters[flag] !== undefined);
  // --key doubles as the shared claim-key filter on peers read and peers
  // dispatch — the same flag spelling peers work-feed maps to its query key —
  // so those two verbs excuse it from the feed-flag refusal; every other feed
  // flag and every feed bool stays refused there.
  const hasFeedFlagsWithoutKey = feedClaims || feedOpen || feedClaimable || feedDiverged ||
    [...FEED_VALUE_FLAGS].some(flag => flag !== '--key' && readFilters[flag] !== undefined);
  const hasFrame = frame !== undefined;
  try {
    let result: unknown;
    if (group === 'peers' && verb === 'read') {
      // --thread and --reply-to double as the read's thread and reply-citation
      // filters — the same flags send uses to stamp them on the wire.
      if (positional.length !== 2 || apply || hasFeedFlagsWithoutKey) { return usageFail(); }
      const cli = frame === undefined ? undefined : frameCli(frame);
      if (frame !== undefined && cli === undefined) { return usageFail(); }
      const query = parsePeerInboxFilters({
        from: readFilters['--from'], excludeFrom: readFilters['--exclude-from'], to: readFilters['--to'],
        with: readFilters['--with'],
        since: readFilters['--since'], before: readFilters['--before'], contains: readFilters['--contains'],
        id: readFilters['--id'], kind: readFilters['--kind'], bodyKind: readFilters['--body-kind'],
        priority: readFilters['--priority'],
        peerKind: readFilters['--peer-kind'],
        thread: threadId, replyTo, job: readFilters['--job'], result: readFilters['--result'],
        repo: readFilters['--repo'], key: readFilters['--key'],
      }, (options.now ?? Date.now)());
      if (!query.ok) return usageFail();
      const page = readPeerInbox(session, after ?? 0, options);
      // `admitted` reports the admitted page's own size — the peer-admitted
      // messages this bounded scan carried before the query filters narrow
      // `messages` — so a filtered read answers "N admitted, M shown" rather
      // than an empty-looking page indistinguishable from a dry one, and
      // never claims the whole-store total this paged read does not scan.
      const filtered = page.status === 'ok'
        ? { ...page, admitted: page.messages.length,
            messages: page.messages.filter(message => peerInboxMessageMatches(message, query.filters)) }
        : page;
      // Peer mail is remote-authored untrusted data — the admitted page's
      // envelopes carry the same BEGIN/END untrusted block every bus read
      // frames; a non-ok page carries no messages and never invents one.
      // --matched reports the session's true filtered total — every live
      // retained receipt after the page's cursor the admission proofs and
      // the same query filters keep — the count comms bus read --matched and
      // agents bus inbox --matched add, scoped to this session's admission.
      // Like theirs it is a pure addition: null when the count could not be
      // proven, never an invented 0, and it never alters the page.
      const counted = readMatched && filtered.status === 'ok'
        ? { ...filtered, matched: (() => {
            try {
              const count = countPeerInboxMatches(session, after ?? 0, query.filters, options);
              return count.status === 'ok' ? count.matched : null;
            } catch { return null; }
          })() }
        : filtered;
      result = cli !== undefined && counted.status === 'ok'
        ? { ...counted, framed: framePeerMail(cli, counted.messages.map(message => message.envelope)) }
        : counted;
    }
    else if (group === 'peers' && verb === 'work-feed') {
      // The same query phm fleet work-feed, phm agents bus work feed, the
      // work-feed HTTP route and fleet_work_feed validate — a peer's
      // filtered feed can never disagree with them about what a value means.
      if (positional.length !== 2 || apply || replyTo !== undefined || threadId !== undefined ||
          after !== undefined || readMatched || FEED_READ_ONLY_FLAGS.some(flag => readFilters[flag] !== undefined)) {
        return usageFail();
      }
      const cli = frame === undefined ? undefined : frameCli(frame);
      if (frame !== undefined && cli === undefined) { return usageFail(); }
      const input: BusWorkFeedQueryInput = {};
      for (const key of FEED_QUERY_KEYS) {
        const value = readFilters[FEED_FLAG_SPELLING[key] ?? `--${key}`];
        if (value !== undefined) input[key] = value;
      }
      if (feedClaims) input.claims = 'true';
      if (feedOpen) input.open = 'true';
      if (feedClaimable) input.claimable = 'true';
      if (feedDiverged) input.diverged = 'true';
      const parsed = parseBusWorkFeedQuery(input,
        { root: { ...agentnetPaths(), ...options }.busRoot, now: (options.now ?? Date.now)() });
      if (!parsed.ok) { console.error(`phm agentnet: ${parsed.error}`); return usageFail(); }
      const feed = readPeerFleet('work-feed', session, options, parsed);
      // The feed view frames exactly like phm fleet work-feed — the honest
      // state line stands in for rows on a refused or unreadable read. Only
      // the work-feed variant lacks `agents`; the mesh report always carries it.
      result = cli !== undefined && !('agents' in feed)
        ? { ...feed, framed: frameBusWorkFeed(cli, formatBusWorkFeed(feed)) }
        : feed;
    }
    else if (group === 'peers' && verb === 'dispatch') {
      // dispatch accepts only the work.post-matchable read-filter subset —
      // --key and --repo included, since a work.post body declares claimKeys
      // and a repo slug — while feed flags, --frame, --reply-to/--thread and
      // the kind/peer-kind/result read filters stay refused.
      if (positional.length !== 2 || replyTo !== undefined || threadId !== undefined ||
          hasFeedFlagsWithoutKey || hasFrame || readMatched || !Object.keys(readFilters).every(flag => DISPATCH_FILTER_FLAGS.has(flag))) {
        return usageFail();
      }
      const filters: PeerInboxFilterInput = {};
      for (const [flag, key] of [['--from', 'from'], ['--exclude-from', 'excludeFrom'], ['--to', 'to'],
        ['--since', 'since'], ['--before', 'before'], ['--contains', 'contains'],
        ['--id', 'id'], ['--priority', 'priority'], ['--job', 'job'], ['--repo', 'repo'], ['--key', 'key']] as const) {
        const value = readFilters[flag];
        if (value !== undefined) filters[key] = value;
      }
      result = await consumePeerWork(session,
        { apply, after, ...(Object.keys(filters).length ? { filters } : {}) }, options);
    }
    else if (group === 'peers' && verb === 'mesh') {
      // mesh stays filterless — the same agent-mesh.v1 read agents mesh
      // status serves — but --frame joins read/work-feed: a row's currentTask
      // is published observation text, so the peer page attaches the same
      // bounded AGENT BUS MESH block agents mesh status --frame produces as
      // framed. A read that cannot complete holds no observation fields to
      // mark and answers its own status, exactly like the local read.
      if (positional.length !== 2 || apply || replyTo !== undefined || threadId !== undefined ||
          after !== undefined || hasReadFilters || hasFeedFlags || readMatched) { return usageFail(); }
      const cli = frame === undefined ? undefined : frameCli(frame);
      if (frame !== undefined && cli === undefined) { return usageFail(); }
      const mesh = readPeerFleet('mesh', session, options);
      result = cli !== undefined && mesh.status === 'ok' && 'agents' in mesh
        ? { ...mesh, framed: frameAgentMesh(cli, formatAgentMeshLines(mesh)) }
        : mesh;
    }
    else if (hasReadFilters || hasFeedFlags || hasFrame || readMatched) return usageFail();
    else if (after !== undefined) return usageFail();
    else if (group === 'peers' && verb === 'post' && positional.length === 4 && !apply && !replyTo && !threadId) {
      if (kind!.length > 8000) return usageFail();
      // A work-json that does not parse is a usage refusal like every other
      // bad argv — left to the catch-all it would misreport as
      // agentnet-unavailable, an outage that never happened.
      let body: ReturnType<typeof JSON.parse>;
      try { body = JSON.parse(kind!); } catch { return usageFail(); }
      result = await sendPeerMessage({ toAgent: name, kind: 'task',
        text: body?.kind === 'work.status' ? 'Work status update' : 'Work feed proposal', work: body }, session, options);
    }
    else if (group === 'peers' && verb === 'send' && positional.length === 5 && !apply) {
      result = await sendPeerMessage({ ...(name!.startsWith('#') ? { channel: name!.slice(1) } : { toAgent: name }), kind, text,
        ...(replyTo ? { replyTo } : {}), ...(threadId ? { threadId } : {}) }, session, options);
    } else if (replyTo || threadId) return usageFail();
    else if (group === 'peers' && verb === 'list' && positional.length === 2 && !apply) result = listPeers(options.bindings);
    else if (group === 'peers' && verb === 'whoami' && positional.length === 2 && !apply) result = readPeerWhoami(session, options);
    else if (group === 'channels' && verb === 'propose' && positional.length === 3) result = proposeSlackAction('channel.create', name!, apply);
    else if (group === 'identity' && verb === 'register' && positional.length === 3 && !apply) result = proposeSlackAction('identity.register', name!, true);
    else { return usageFail(); }
    console.log(JSON.stringify(result));
    const report = result as { status?: string; slack?: string };
    return (report.status && !['posted', 'drafted', 'escalated', 'ok', 'not-enrolled'].includes(report.status)) || ['refused', 'uncertain'].includes(report.slack ?? '') ? 1 : 0;
  } catch { console.log(JSON.stringify({ status: 'refused', reason: 'agentnet-unavailable' })); return 1; }
}
