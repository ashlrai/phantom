/**
 * Who is talking to whom, about what, right now: agent-to-agent messages
 * grouped into threads by reply chain. `phm agents conversations`,
 * GET /api/verse/fleet/control/agent-conversations and the Map pane's thread
 * lines and Conversations panel all read this one projection.
 *
 * Not a second bus: it reads the durable bus inbox through the same scrubbed
 * projection as `phm messages` (agent-messages.ts), so every subject has
 * already passed the shared secret scrub. A sender or receiver no label proves
 * is kept and read "unknown agent"; a reply to a message that is not on the
 * bus starts its own thread. Names are routing labels, not proven identities.
 */
import { JOB_THREAD_PREFIX, agentName, projectAgentMessages } from './agent-messages.js';
import { groupAddressTopicOf } from './bus-group.js';
import { busBodyJobId, labelIdentityOf } from '../agents/bus-unified.js';
import { busBodyClaimKeys, busBodyKind, busBodyRepo, busBodyResultOutcome, claimKeyRepoMatch, claimKeysOverlap } from '../agents/bus-v2-schema.js';
import { busWorkFeedRepoKey } from '../agents/bus-work-feed-read.js';
import { agentLabels, agentRefAddressMatcher, readAgentRegistry, resolveAgent,
  type AgentIdentity, type AgentIdentityKeyFor, type AgentRegistry } from '../agents/bus-identity.js';
import { scanBusInbox, type BusInboxOptions, type BusInboxReceipt } from './bus-inbox.js';
import { agentToAgent } from './fleet-edges.js';
import { mapEdgeAgent } from './map-edges.js';
import { filterConversations, groupConversations, plainAge, UNKNOWN_AGENT, type AgentConversations, type Conversation, type ConversationMessage, type ConversationQuery } from './agent-conversation-model.js';

export * from './agent-conversation-model.js';

/** The map's own placing: a known agent is one the map or the bus can place. */
const mapPlace = (name: string, lane: string | null) => { const at = mapEdgeAgent({ name, lane }); return { known: at.role !== 'unknown', node: at.node }; };
/** Pure: messages in, threads out, placed by the map's rules. */
export const buildConversations = (messages: readonly ConversationMessage[], now: number): Conversation[] => groupConversations(messages, now, mapPlace);

const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const text = (value: unknown): string | null => typeof value === 'string' && value.trim() ? value.trim() : null;
/** The body's own `inReplyTo` citation verbatim — never the `replyTo` alias and never trimmed, so the conversations `inReplyTo` filter applies the same own-property exact match `busBodyInReplyToMatch` gives every other bus read. */
const ownInReplyTo = (body: Record<string, unknown> | null): string | undefined =>
  body !== null && Object.hasOwn(body, 'inReplyTo') && typeof body['inReplyTo'] === 'string' ? body['inReplyTo'] : undefined;

/** Bus receipts → messages. Subjects come from the scrubbed `phm messages` projection; only ids and states are read from the body. */
function conversationMessages(rows: readonly BusInboxReceipt[]): ConversationMessage[] {
  const raw = new Map(rows.map(row => [row.envelope.id, record(row.envelope.body)]));
  // The `to` routing label verbatim — the `topic` member field parses it
  // through the shared `groupAddressTopicOf`, the same raw-label match
  // `phm messages --topic` and every other bus read's `--topic` apply, so
  // the projected `to` name's prefix stripping and scrub can never change
  // which topic a member message provably sits in.
  const addressed = new Map(rows.map(row => [row.envelope.id, row.envelope.to]));
  return projectAgentMessages(rows).map(m => {
    const body = raw.get(m.id) ?? null, status = (text(body?.status) ?? '').toLowerCase();
    const outcome = (text(body?.outcome) ?? '').toLowerCase();
    // The same job channels `phm messages --job` honors, carried to the thread
    // level: the canonical body citation (`jobId` on work bodies, `taskId` on
    // a worker-handoff), the message's reported job link, and the
    // `job:<id>` conversation bucket it sits in.
    const jobIds = new Set<string>();
    const cited = busBodyJobId(body);
    if (cited !== undefined) jobIds.add(cited);
    if (m.job !== null) jobIds.add(m.job);
    if (m.conversation.startsWith(JOB_THREAD_PREFIX) && m.conversation.length > JOB_THREAD_PREFIX.length)
      jobIds.add(m.conversation.slice(JOB_THREAD_PREFIX.length));
    // The topic component of the raw `to` label when it is a well-formed
    // `group:<room>:<topic>` address — the same `groupAddressTopicOf`
    // match every bus read's `--topic` applies — carried to the member
    // item so the thread-level filter can match it; an agent address, a
    // bare `group:<room>` or a malformed topic stays absent, never guessed.
    const topic = groupAddressTopicOf(addressed.get(m.id) ?? '');
    // The claim keys the body declares, verbatim — the same `busBodyClaimKeys`
    // read every bus read's `--key` filter applies, carried to the member item
    // so the thread-level `key` filter can match it; a body declaring no key
    // stays absent, never an empty list passed off as declared scope.
    const claimKeys = busBodyClaimKeys(body);
    // The repo slug a `work.post` body declares as its own `repo` field,
    // verbatim — the same `busBodyRepo` read every bus read's `--repo`
    // filter applies, carried to the member item beside the declared claim
    // keys so the thread-level `repo` filter can prove scope the same way
    // `busBodyRepoMatch` does; every other body kind stays absent, never
    // guessed.
    const repo = busBodyRepo(body);
    return {
      id: m.id, from: m.from.name, to: m.to.name, kind: m.kind, subject: m.summary, at: Date.parse(m.ts),
      replyTo: text(body?.replyTo) ?? text(body?.inReplyTo),
      priority: m.priority, inReplyTo: ownInReplyTo(body),
      // The same body-kind discriminator every bus read's body-kind filter
      // applies, carried to the member item so the thread-level filter can
      // match it; a body with no discriminator stays absent, never guessed.
      bodyKind: busBodyKind(body) ?? undefined,
      // The same work-result outcome read every bus read's --result filter
      // applies, carried to the member item so the thread-level filter can
      // match it; a body that is no work.result receipt or carries no
      // outcome stays absent, never guessed.
      result: busBodyResultOutcome(body) ?? undefined,
      ...(topic === null ? {} : { topic }),
      ...(claimKeys.length === 0 ? {} : { claimKeys }),
      ...(repo === null ? {} : { repo }),
      ...(jobIds.size === 0 ? {} : { jobIds: [...jobIds].sort() }),
      // The message projection's conversation key is the declared thread bucket —
      // a v2 `thread` label, `threadId`, `job:<id>` or origin — the same key
      // `phm agents messages` reports as `threadId`. Only the synthesized
      // per-pair fallback is no thread the agents named, so it stays
      // reply-chain rooted.
      thread: m.conversation.startsWith('pair:') ? null : m.conversation,
      state: ['blocked', 'failed'].includes(status) || outcome === 'failed' ? 'blocked'
        : ['done', 'complete', 'completed'].includes(status) || ['complete', 'completed'].includes(outcome) ? 'done' : null,
      lane: m.from.lane,
    };
  });
}

/**
 * The identity scope the conversation sections share, built once per read:
 * `isSelf` names the agent under any of its labels (with the literal-label
 * fallback when no identity resolves — matching never widens on unknown
 * state), `denotes` reports whether a routing name is the agent — its own
 * labels, a name resolving to its identity, or a `group:<channel>:<topic>`
 * address of a channel it belongs to — and `agentOf` resolves a projection
 * name to a registered handle or null. `work mine`'s threads/awaiting/blocked
 * sections and the `--waiting-on` filter both narrow the one conversations
 * projection through this scope, so every surface agrees on who a wait names.
 */
export interface ConversationScope {
  isSelf: (name: string) => boolean;
  denotes: (name: string) => boolean;
  agentOf: (name: string) => string | null;
}

export function conversationScope(agent: string, registry: AgentRegistry | undefined,
  identity: AgentIdentity | undefined): ConversationScope {
  const selfNames = new Set(identity === undefined ? [] : agentLabels(identity).map(agentName));
  const channelNames = new Set(registry === undefined || identity === undefined ? [] :
    registry.channels.filter(channel => channel.members.includes(identity.handle)).map(channel => channel.name));
  return {
    isSelf: (name) => identity === undefined
      ? name === agentName(agent)
      : selfNames.has(name) || (registry !== undefined && resolveAgent(registry, name)?.id === identity.id),
    denotes: (name) => {
      if (identity === undefined) return name === agentName(agent);
      if (selfNames.has(name)) return true;
      if (name.startsWith('group:')) {
        const rest = name.slice('group:'.length), sep = rest.indexOf(':');
        return sep > 0 && channelNames.has(rest.slice(0, sep));
      }
      return registry !== undefined && resolveAgent(registry, name)?.id === identity.id;
    },
    agentOf: (name) => registry === undefined ? null : resolveAgent(registry, name)?.handle ?? null,
  };
}

/**
 * The `--waiting-on` match over one waiting thread: `waiting.on` must denote
 * the queried agent and the waiting request's sender must not be the agent's
 * own — the same rule `work mine threads` applies, so a fleet-wide read and
 * the per-agent digest never disagree about who owes a reply. An unreadable
 * or missing registry and an unresolvable ref reduce to the literal-label
 * scope, matching never widens on unknown state.
 */
function waitingOnScope(ref: string, registry: AgentRegistry | undefined): (on: string, from: string) => boolean {
  const identity = registry === undefined ? undefined : resolveAgent(registry, ref);
  const scope = conversationScope(ref, registry, identity);
  return (on, from) => scope.denotes(on) && !scope.isSelf(from);
}

/** Pure: a bus scan in, the typed JSON out. `identityOf` lets `--agent` match
 * every label of one registered identity while `refKeyFor` resolves the query
 * ref exactly; absent or unresolved, labels stay strict. */
function buildAgentConversations(scan: { source: AgentConversations['source']; rows: readonly BusInboxReceipt[]; skipped?: number },
  query: ConversationQuery, now: number, identityOf?: AgentIdentityKeyFor,
  waitingOnMatch?: (on: string, from: string) => boolean, refKeyFor?: AgentIdentityKeyFor,
  toMatch?: (value: string) => boolean, keyMatch?: (claimKeys: readonly string[]) => boolean,
  repoMatch?: (repo: string | undefined, claimKeys: readonly string[]) => boolean): AgentConversations {
  const head = { schema: 'agents.conversations.v1' as const, version: 1 as const, generatedAt: new Date(now).toISOString(), source: scan.source };
  const skipped = scan.skipped ?? 0;
  if (scan.source === 'unavailable') return { ...head, conversations: null, matched: null, omitted: null, waiting: null, skipped };
  const rows = scan.rows.filter(row => agentToAgent(row.envelope) && row.receivedAt <= now);
  const all = buildConversations(conversationMessages(rows), now);
  const matched = filterConversations(all, query, identityOf, waitingOnMatch, refKeyFor, toMatch, keyMatch, repoMatch);
  const shown = query.limit === undefined ? matched : matched.slice(0, query.limit);
  return { ...head, conversations: shown,
    matched: matched.length, omitted: matched.length - shown.length, waiting: all.filter(c => c.state === 'waiting').length, skipped };
}

/** The one read behind the CLI, the API and the map. */
export function readAgentConversations(query: ConversationQuery = {}, options: BusInboxOptions = {}): AgentConversations {
  // The registry backs `agent`, `waitingOn`, `with`, `to` and the
  // `from`/`excludeFrom` sender filters' identity matching; every other
  // filter — `channel`, `topic`, `priority`, `inReplyTo`, `thread`,
  // `bodyKind`, `result`, `kind` included — decides on member-message
  // fields alone and needs no read.
  const needsRegistry = query.agent !== undefined || query.waitingOn !== undefined ||
    query.from !== undefined || query.excludeFrom !== undefined || query.with !== undefined ||
    query.to !== undefined;
  const registryRead = needsRegistry ? readAgentRegistry({ root: options.root }) : undefined;
  const registry = registryRead?.status === 'ok' ? registryRead.registry : undefined;
  const needsIdentity = query.agent !== undefined || query.from !== undefined ||
    query.excludeFrom !== undefined || query.with !== undefined;
  const identityOf = !needsIdentity || registry === undefined ? undefined : labelIdentityOf(registry);
  const refKeyFor = !needsIdentity || registry === undefined ? undefined
    : (ref: string) => resolveAgent(registry, ref)?.id;
  const waitingOnMatch = query.waitingOn === undefined ? undefined : waitingOnScope(query.waitingOn, registry);
  // `to` resolves through the same `agentRefAddressMatcher` every other bus
  // read's addressed-to filter applies — the literal ref or any label of the
  // identity it resolves to — so a missing or unreadable registry degrades
  // to exact-label matching, never a widened one.
  const toMatch = query.to === undefined ? undefined : agentRefAddressMatcher(query.to, registry);
  // `key` keeps the threads where a member message's body declares a claim
  // key overlapping the query — the same `claimKeysOverlap` verdict every
  // bus read's `--key` filter applies, decided on each member's declared
  // `busBodyClaimKeys` list so a `repo:` query also matches declared
  // `path:` keys in that repo while other kinds never cross. The value is
  // validated by the callers' `parseClaimKey` grammar; an unparseable key
  // overlaps nothing, so it is an honest empty list, never a widened one.
  const keyMatch = query.key === undefined ? undefined
    : (claimKeys: readonly string[]) => claimKeys.some(declared => claimKeysOverlap(query.key!, declared));
  // `repo` keeps the threads where a member message's body provably scopes
  // to the repo — the same `busBodyRepoMatch` verdict every bus read's
  // `--repo` filter applies, decomposed over the member evidence the pure
  // model carries: the `work.post` body's own `repo` slug equal
  // case-insensitively, or any declared claim key repo-scoped to it under
  // `claimKeyRepoMatch` (a `repo:`/`path:`/`pr:` key; a `queue:` key names
  // no repo and never matches). The value normalizes through
  // `busWorkFeedRepoKey` like every sibling `--repo` read; a value it
  // rejects overlaps nothing, so it is an honest empty list, never a
  // widened one.
  const repoKey = query.repo === undefined ? undefined : busWorkFeedRepoKey(query.repo);
  const repoMatch = query.repo === undefined ? undefined
    : repoKey === undefined ? () => false
    : (repo: string | undefined, claimKeys: readonly string[]) =>
        (repo !== undefined && repo.toLowerCase() === repoKey) ||
        claimKeys.some(declared => claimKeyRepoMatch(declared, repoKey));
  return buildAgentConversations(scanBusInbox(options), query, (options.now ?? Date.now)(), identityOf, waitingOnMatch, refKeyFor, toMatch, keyMatch, repoMatch);
}

/** `phm agents conversations` for people: one line per thread. */
export function formatAgentConversationsText(result: AgentConversations): string {
  if (!result.conversations) return 'Agent conversations: unknown (the agent bus could not be read).';
  if (!result.conversations.length) return 'No agent conversations.';
  const line = (c: Conversation) => {
    const names = c.participants.map(p => p.label === UNKNOWN_AGENT ? `${UNKNOWN_AGENT} (${p.name})` : p.name).join(', ');
    const state = c.waiting ? `${c.stateText} from ${c.waiting.on} for ${plainAge(c.waiting.ms)}` : c.stateText;
    return `  ${state} · ${names} · "${c.subject}" · ${c.messageCount} message${c.messageCount === 1 ? '' : 's'}`;
  };
  const shown = result.conversations.length, total = result.matched ?? shown;
  const head = total > shown
    ? `${shown} of ${total} conversations, ${result.waiting} waiting for a reply.`
    : `${shown} conversation${shown === 1 ? '' : 's'}, ${result.waiting} waiting for a reply.`;
  return [head,
    ...result.conversations.map(line),
    ...(result.skipped > 0 ? [`Skipped ${result.skipped} damaged bus record${result.skipped === 1 ? '' : 's'}.`] : [])].join('\n');
}
