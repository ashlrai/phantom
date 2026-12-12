/** Thin argv adapter for the unified agent bus (src/core/agents/bus-unified.ts). Exit 0 ok, 1 refused, 2 usage. */
import { isAbsolute } from 'node:path';
import {
  agentChannelNameSchema, agentIdentityContainsMatch, agentIdentityRunsOnCli, agentIdentityRunsOnProvider, agentParticipantContainsMatch, BUS_CLIS, createAgentChannel, joinAgentChannel, leaveAgentChannel, readAgentRegistry, registerAgentIdentity,
  type BusCli, type BusProvider,
} from '../core/agents/bus-identity.js';
import {
  agentWakeClaimHolderSuffix, agentWakeMessageSuffix, announceWork, busBodyFallbackSummary, busBodySummary, busInboxJobMarker, busPageResumeCursor, busReadContains, listBusChannels, postChannelHeartbeat, postChannelMessage, postLabelMessage,
  readAgentBusHops, readAgentChannel, readAgentChannelPresence, readAgentInbox, readAgentWakes, readAllWakes, readBusEnvelopeById, sendDirectMessage, sendHandoff, sendWakeRequest,
  updateWorkStatus, AGENT_BUS_HOPS_MAX_LIMIT, INBOX_KINDS, WAKE_REFERENT_STATES, type AllWakesPage, type BusEnvelopeLookupJob, type InboxKind, type UnifiedBusOptions, type WakePage, type WakeReferentState, type WorkStatusInput,
} from '../core/agents/bus-unified.js';
import { PROVIDERS, providerSchema, WORK_RESULT_OUTCOMES, WORK_STATUSES, WORK_TIERS, parseClaimKey, type WorkDispatch, type WorkJob, type WorkResultOutcome } from '../core/agents/bus-v2-schema.js';
import { busWorkFeedExchangeMatcher, busWorkFeedHolderMatcher, busWorkFeedOwnerMatcher, busWorkFeedPendingToMatcher, busWorkFeedRepoKey, busWorkJobDispatch, busWorkJobResultSuffix, BUS_WORK_FEED_CONTAINS_MAX, BUS_WORK_FEED_LIMIT_MAX, formatBusWorkFeed, formatBusWorkFeedJob, projectBusWorkFeedView, readBusWorkFeed, sliceBusWorkFeedView } from '../core/agents/bus-work-feed-read.js';
import { attachBusCliSession, busAgentView, detectBusCli, frameBusChannelList, frameBusChannelPresence, frameBusChannelRead, frameBusClaims, frameBusDeadLetters, frameBusHops, frameBusIdentities, frameBusInbox, frameBusShow, frameBusStatus, frameBusThread, frameBusWakes, frameBusWorkClaims, frameBusWorkFeed, frameBusWorkJobClaim, frameBusWorkMine, frameBusWorkStatuses, frameCommsBusRead, listBusCliAdapters } from '../core/agents/bus-cli-adapters.js';
import { BUS_WORK_STATUSES_LIMIT_MAX, listBusWorkStatuses } from '../core/agents/bus-statuses.js';
import { BUS_WORK_CLAIM_STATES, BUS_WORK_CLAIMS_LIMIT_MAX, listBusWorkClaims } from '../core/agents/bus-work-claims-list.js';
import { BUS_CLAIMS_LIST_LIMIT_MAX, busClaimExitCode, claimBusWorkJob, claimNextBusWorkJob, executeBusClaimBody, listBusClaims, newBusClaimOpId,
  waitClaimNextBusWorkJob,
  type BusClaimResult, type BusClaimJobRef, type BusWorkJobClaimResult, type BusWorkJobClaimScope,
  type BusWorkJobNextWaitResult } from '../core/agents/bus-claims.js';
import { COORDINATION_ORIGINS, type CoordinationOrigin } from '../core/agents/claim-store.js';
import { formatBusWorkMine } from '../core/agents/bus-work-mine.js';
import { readBusWorkMineWithSeats } from '../core/agents/bus-work-mine-seats.js';
import { readUnifiedBusStatusWithChannelHealth } from '../core/agents/bus-status-channels.js';
import { BUS_DEAD_LETTER_REASONS, type BusDeadLetterReason } from '../core/agents/bus-dead-letter.js';
import { readBusDeadLetters } from '../core/agents/bus-dead-letters.js';
import { readAgentBusThread } from '../core/agents/bus-thread.js';
import { followAgentBus, type AgentBusFollowRecord, type AgentBusFollowRequest } from '../core/agents/bus-follow.js';
import { sanitizePublicJson } from '../core/util/public-json.js';
import { redactFields as redactFollowFields } from './fleet-bus-follow.js';
import { BUS_THREAD_READ_LIMIT_MAX, type BusThreadResult } from '../core/fleet/bus-thread-context.js';
import { claimNextBusWork, type BusNextResult } from '../core/fleet/bus-next-claim.js';
import { waitClaimBusWork } from '../core/fleet/bus-wait-claim.js';
import { BUS_SEND_PROVIDERS, sendBusProviderMessage } from '../core/agents/bus-provider-send.js';
import { wireAwaitCancel } from '../core/util/await-support.js';
import { mutateBusWorkClaim, type BusClaimRequest, type BusClaimResult as BusMessageClaimResult } from '../core/fleet/bus-work-claims.js';
import { scrubSecrets } from '../core/util/scrub.js';
import { BUS_PRIORITIES, type BusPriority } from '../core/fleet/bus-envelope.js';
import { parseSince } from '../core/fleet/agent-messages.js';
import { seatParticipants } from '../core/bots/seats.js';

export const AGENTS_BUS_UNIFIED_VERBS = new Set(['id', 'dm', 'post', 'channel', 'handoff', 'wake', 'send', 'inbox', 'follow', 'wakes', 'hops', 'show', 'thread', 'adapters', 'claim', 'work', 'status', 'dead-letters']);

export const AGENTS_BUS_UNIFIED_HELP = `ashlr agents bus id register [<handle>] [--cli <cli>] [--provider <p>] [--model <m>] [--alias <label>]... [--display <name>]
ashlr agents bus id list [--provider <p>] [--cli <cli>] [--contains <text>] [--frame <cli>]
ashlr agents bus id show [<ref>] [--frame <cli>]
ashlr agents bus dm --to <agent> --text <text> [--kind note|context] [--from <agent>] [--priority P0..P3] [--thread <t>] [--ref <ref>]... [--reply-to <id>] [--id <id>] [--ttl <ms>] [--wake|--no-wake]
ashlr agents bus post --to <label> --text <text> [--kind note|context] [--from <agent>] [--priority P0..P3] [--thread <t>] [--ref <ref>]... [--reply-to <id>] [--id <id>] [--ttl <ms>] [--wake|--no-wake]
ashlr agents bus channel create <name> [--from <agent>] [--member <agent>]...
ashlr agents bus channel join|leave <name> [--agent <agent>]
ashlr agents bus channel post <name> --text <text> [--kind note|context] [--from <agent>] [--topic <t>] [--thread <t>] [--ref <ref>]... [--reply-to <id>] [--priority ..] [--id <id>] [--ttl <ms>] [--wake|--no-wake]
ashlr agents bus channel list [--agent <agent>] [--contains <text>] [--frame <cli>]
ashlr agents bus channel read <name> [--topic <t>] [--from <agent>] [--exclude-from <agent>] [--with <agent>] [--thread <t>] [--priority P0..P3] [--job <id>] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--contains <text>] [--in-reply-to <id>] [--id <id>] [--body-kind <kind>] [--result <${WORK_RESULT_OUTCOMES.join('|')}>] [--key <claimKey>] [--repo <owner/name>] [--matched] [--after <cursor>] [--limit <1..100>] [--frame <cli>]
ashlr agents bus channel heartbeat <name> --state online|offline [--topic <t>] [--from <agent>] [--id <id>]
ashlr agents bus channel presence <name> [--topic <t>] [--member <agent>] [--frame <cli>]
ashlr agents bus handoff --to <agent> --task <job id> --prompt <text> [--from <agent>] [--priority ..] [--id <id>] [--ttl <ms>] [--wake|--no-wake]
ashlr agents bus wake --to <agent> --reason <text> [--job <id>] [--from <agent>] [--priority P0..P3] [--id <id>] [--ttl <ms>]
ashlr agents bus send --provider <codex|devin|grok|claude> --to <allowlisted-id> --text <text> [--thread <id> | --task <id> | --org <id> --session <id>]
ashlr agents bus inbox [<agent>] [--after <cursor>] [--limit <1..100>] [--thread <t>] [--from <agent>] [--exclude-from <agent>] [--with <agent>] [--priority P0..P3] [--kind dm|channel|handoff|legacy] [--job <id>] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--channel <name>] [--topic <topic>] [--contains <text>] [--in-reply-to <id>] [--id <id>] [--body-kind <kind>] [--result <${WORK_RESULT_OUTCOMES.join('|')}>] [--key <claimKey>] [--repo <owner/name>] [--matched] [--frame <cli>]
ashlr agents bus follow [<agent>] [--after <cursor>] --duration-ms <1..3600000> [--interval-ms <100..60000>] [--thread <t>] [--from <agent>] [--exclude-from <agent>] [--with <agent>] [--priority P0..P3] [--kind dm|channel|handoff|legacy] [--job <id>] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--channel <name>] [--topic <topic>] [--contains <text>] [--in-reply-to <id>] [--id <id>] [--body-kind <kind>] [--result <${WORK_RESULT_OUTCOMES.join('|')}>] [--key <claimKey>] [--repo <owner/name>] [--until-reply] [--frame <cli>] --json
ashlr agents bus wakes [<agent>] [--all] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--job <id>] [--from <agent>] [--exclude-from <agent>] [--to <ref>] [--with <agent>] [--priority P0..P3] [--channel <name>] [--topic <topic>] [--contains <text>] [--thread <t>] [--in-reply-to <id>] [--id <id>] [--body-kind <kind>] [--result <${WORK_RESULT_OUTCOMES.join('|')}>] [--key <claimKey>] [--repo <owner/name>] [--referent <resolved|unresolved>] [--frame <cli>]
ashlr agents bus hops [--from <agent>] [--to <agent>] [--exclude-from <agent>] [--with <agent>] [--id <id>] [--channel <name>] [--topic <topic>] [--limit <1-${AGENT_BUS_HOPS_MAX_LIMIT}>] [--frame <cli>]
ashlr agents bus dead-letters [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--contains <text>] [--priority P0..P3] [--id <id>] [--reason <${BUS_DEAD_LETTER_REASONS.join('|')}>] [--from <agent>] [--exclude-from <agent>] [--to <agent>] [--with <agent>] [--channel <name>] [--topic <topic>] [--body-kind <kind>] [--job <id>] [--key <claimKey>] [--thread <t>] [--in-reply-to <id>] [--result <${WORK_RESULT_OUTCOMES.join('|')}>] [--repo <owner/name>] [--limit <1-100>] [--frame <cli>]
ashlr agents bus show <id> [--frame <cli>]
ashlr agents bus thread <id> [--to <ref>] [--from <ref>] [--exclude-from <ref>] [--with <ref>] [--channel <name>] [--topic <topic>] [--job <id>] [--priority P0..P3] [--thread <t>] [--in-reply-to <id>] [--body-kind <kind>] [--result <${WORK_RESULT_OUTCOMES.join('|')}>] [--key <claimKey>] [--repo <owner/name>] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--contains <text>] [--limit <1-${BUS_THREAD_READ_LIMIT_MAX}>] [--frame <cli>]
ashlr agents bus adapters
ashlr agents bus claim acquire --key <claimKey> --lease-ms <1..3600000> [--owner <label>] [--id <opId>]
ashlr agents bus claim renew --key <claimKey> --token <64hex> --lease-ms <1..3600000>
ashlr agents bus claim release --key <claimKey> --token <64hex> --outcome released|completed
ashlr agents bus claim list [--key <claimKey>] [--owner <label>] [--exclude-owner <label>] [--origin <resource|message|team|board>] [--repo <owner/name>] [--contains <text>] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--job <id>] [--jobs] [--diverged] [--result <${WORK_RESULT_OUTCOMES.join('|')}>] [--provider <p>] [--status <${WORK_STATUSES.join('|')}>] [--tier <${WORK_TIERS.join('|')}>] [--announcer <agent>] [--exclude-announcer <agent>] [--to <label>] [--priority P0..P3] [--channel <name>] [--topic <topic>] [--id <envelope-id>] [--limit <1-${BUS_CLAIMS_LIST_LIMIT_MAX}>] [--frame <cli>]
ashlr agents bus claim message acquire --id <envelope-id> --lease-ms <1..3600000> [--owner <label>]
ashlr agents bus claim message renew|release|complete --id <envelope-id> --token <64hex>
ashlr agents bus work post --job <id> --title <text> --repo <owner/name> [--claim <key>]... [--to <label>]
    [--provider <p>] [--tier <fast|mid|work|frontier> --scope <text> --acceptance <text>]
    [--from <agent>] [--priority P0..P3] [--id <id>] [--ttl <ms>] [--wake|--no-wake]
ashlr agents bus work status --job <id> --status <${WORK_STATUSES.join('|')}> [--detail <text>] [--to <label>]
    [--from <agent>] [--priority P0..P3] [--id <id>] [--ttl <ms>] [--wake|--no-wake]
ashlr agents bus work feed [--status <${WORK_STATUSES.join('|')}>] [--job <id>] [--repo <owner/name>] [--provider <p>] [--priority P0..P3] [--tier <${WORK_TIERS.join('|')}>] [--to <label>] [--with <peer>] [--owner <agent>] [--exclude-owner <agent>] [--holder <agent>] [--channel <name>] [--topic <topic>] [--result <${WORK_RESULT_OUTCOMES.join('|')}>] [--diverged] [--id <envelope-id>] [--key <claimKey>] [--claims] [--open] [--claimable] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--contains <text>] [--limit <1-${BUS_WORK_FEED_LIMIT_MAX}>] [--frame <cli>]
ashlr agents bus work statuses [--job <id>] [--owner <agent>] [--exclude-owner <agent>] [--holder <agent>] [--status <${WORK_STATUSES.join('|')}>] [--provider <p>] [--repo <owner/name>] [--key <claimKey>] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--contains <text>] [--claims] [--open] [--claimable] [--to <agent>] [--with <peer>] [--priority P0..P3] [--tier <${WORK_TIERS.join('|')}>] [--channel <name>] [--topic <topic>] [--id <envelope-id>] [--result <${WORK_RESULT_OUTCOMES.join('|')}>] [--diverged] [--limit <1-${BUS_WORK_STATUSES_LIMIT_MAX}>] [--frame <cli>]
ashlr agents bus work claims [--state <${BUS_WORK_CLAIM_STATES.join('|')}>] [--id <envelope-id>] [--owner <agent>] [--exclude-owner <agent>] [--job <id>] [--key <claimKey>] [--body-kind <kind>] [--repo <owner/name>] [--from <agent>] [--exclude-from <agent>] [--to <agent>] [--with <agent>] [--channel <name>] [--topic <topic>] [--priority P0..P3] [--thread <t>] [--in-reply-to <id>] [--result <${WORK_RESULT_OUTCOMES.join('|')}>] [--diverged] [--provider <p>] [--status <${WORK_STATUSES.join('|')}>] [--tier <${WORK_TIERS.join('|')}>] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--contains <text>] [--limit <1-${BUS_WORK_CLAIMS_LIMIT_MAX}>] [--frame <cli>]
ashlr agents bus work claim --job <id> --lease-ms <1..3600000> [--key <claimKey>] [--owner <label>] [--id <opId>] [--frame <cli>]
ashlr agents bus work claim-next [<agent>] --lease-ms <1..3600000> [--owner <label>] [--job <id>] [--key <claimKey>] [--repo <owner/name>] [--provider <p>] [--priority P0..P3] [--tier <fast|mid|work|frontier>] [--announcer <agent>] [--exclude-announcer <agent>] [--with <peer>] [--channel <name>] [--topic <topic>] [--result <${WORK_RESULT_OUTCOMES.join('|')}>] [--diverged] [--id <envelope-id>] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--contains <text>] [--wait-ms <1..300000>] [--frame <cli>]
ashlr agents bus work mine [<agent>] [--job <id>] [--contains <text>] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--priority P0..P3] [--channel <name>] [--topic <name>] [--from <agent>] [--exclude-from <agent>] [--with <agent>] [--id <id>] [--in-reply-to <id>] [--body-kind <kind>] [--result <${WORK_RESULT_OUTCOMES.join('|')}>] [--thread <t>] [--key <claimKey>] [--repo <owner/name>] [--status <${WORK_STATUSES.join('|')}>] [--provider <p>] [--tier <${WORK_TIERS.join('|')}>] [--diverged] [--no-seats] [--frame <cli>]
ashlr agents bus work next [<agent>] --lease-ms <1..3600000> [--owner <label>] [--id <envelope-id>] [--in-reply-to <id>] [--body-kind <kind>] [--contains <text>] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--priority P0..P3] [--channel <name>] [--topic <topic>] [--from <agent>] [--exclude-from <agent>] [--with <agent>] [--wait-ms <1..300000>] [--frame <cli>]
ashlr agents bus status [--frame <cli>]
Common: [--root <abs>] [--json]. <agent> is a handle, agent:<handle>, agt_ id or alias;
--from, --agent and a missing <agent> default to PHM_AGENT_ID. Identities are routing
names, never authentication. Messages land in the one local bus store; P0 always
wakes, P1 and handoffs wake by default, and wake always records its hint.
post sends a v2 note (or context with --kind context) to any printable routing
label outside the reserved agent:/group:/dm:/handoff: prefixes and the
bus.dead-letter transport sink — the sink and topic mail dm, channel post and
the work verbs cannot carry, and the work verbs' --to refuses the same sink;
the sender is still a registered identity under the same scrub and wake rules. --kind on
dm, post and channel post picks the v2 conversational body kind — note by
default, context for reference material; the delivery-kind enum inbox reads
filter by is a different --kind.
--thread on dm, post, channel post, inbox, channel read and wakes is the v2
conversation label carried by note/context bodies; reads match that field
only — on wakes the verdict is the resolved referent's own thread, so a
claim-holder hint's work.status citation never matches. --from on
inbox and channel read narrows to one sender — a handle, agent:<handle>,
stable id or alias; an unresolvable ref keeps exact-label matching.
--reply-to on dm, post and channel post stamps the v2 inReplyTo citation —
the envelope id this message answers — which agents conversations threads on
and the pending-work sections credit when they drop an answered ask or
handoff; it cites a routing id, never proof the target existed.
--exclude-from on inbox and channel read drops mail sent under every
registered spelling of one identity — the same sender-exclusion rule
comms bus read|watch --exclude-from, fleet bus-follow --exclude-from and
fleet_bus_inbox apply — so a room's noisy member or a flooding sender
never reaches the page while every other sender still does; it composes
with --from (a sender both included and excluded matches nothing) and
every other filter. --with on inbox keeps only the two-way exchange the
addressed agent and one peer name — the same pairwise rule phm messages
--with, agents conversations --with, wakes --with and work mine --with
apply: the peer's labels on the
sender side against the agent's own labels on the addressed side, so
channel posts and channel-addressed handoffs — whose to is a room
address, never the peer — stay out while every dm, legacy and
label-addressed handoff the peer sent remains; "our private pending
thread" is one filtered read, distinct from --from which also keeps the
peer's room traffic, and the peer ref resolves through the registry
exactly like --from with an unresolvable ref keeping exact-label
matching. On wakes the same pairwise verdict decides on the hint's own
queue-row to/from — an agent-identity to and a peer from — so a hint
naming no provable exchange never lists, and wakes --all, which has no
addressed agent, reports an honest empty match under --with. On channel
read --with keeps the peer's side of an exchange in the room — the room
analog of the pairwise rule, since a transcript has no addressed agent
for to↔peer to bind: posts the peer authored under any registered label,
plus posts whose body cites through its own inReplyTo field any retained
envelope the peer authored, wherever that envelope was addressed. The
peer's authored-envelope ids collect across the retained scan ahead of
each row, so a reply resolves its citation even outside the shown slice
or another topic, while a citation to an expired or never-retained
envelope, a forward citation, a replyTo alias and a substring never
match, and an unresolvable ref keeps exact-label matching. --priority
on inbox and channel read keeps only one exact P0..P3 band — the same match
comms bus read --priority applies — so urgent mail is one filtered read, not
a page through the backlog. --kind on inbox keeps only one delivery kind —
dm, channel, handoff or legacy, the same kind each inbox row prints — so an
agent can read just its handoffs or just its direct mail in one filtered
read; it composes with every other inbox filter and --matched counts only
the rows it accepts. --job on inbox keeps only mail that names one job — a
work.post/work.status/work.result/wake body declaring that jobId, a
worker-handoff assigning that fleet job id through taskId, or a
note/context body carrying the job:<id> thread label — and the same flag
on channel read keeps only the channel's posts that name it, so an agent
on one job reads its pending mail and its room's job traffic without
paging the whole store. --job on wakes keeps only the hints that provably
name the job — the same rule applied to the message a hint refers to, or
the citing status's jobId on a claim-holder hint — so job-scoped triage
reads one filtered hint list; matched then counts the proven matches on
the resolved page, an unreadable bus store reports unavailable rather
than an empty page, and truncated still marks queue-tail or row-cap cuts.
--contains on wakes keeps only hints whose resolved referent text — a
bus.send hint's live message summary or a claim-holder hint's citing
work.status detail, the same scrubbed one-line text the row reports —
carries the needle as a case-insensitive substring, so "which wake was
about X" is one filtered read; a hint whose referent cannot be resolved
names no provable text and never matches, and matched counts the proven
matches on the resolved page. --priority on wakes keeps only hints in one
exact P0..P3 band — the same match inbox, channel read and work feed
--priority apply — decided on the resolved referent's own band: the live
message a bus.send hint points at or the citing work.status receipt
behind a claim-holder hint, with an unresolvable referent never matching
and matched counting the proven matches on the resolved page. --channel
on wakes keeps only hints addressed to group:<name>:* of one channel —
the same room prefix inbox --channel and phm messages --channel match —
decided on the hint's own to label, so it composes with the addressee
scope and every other filter and matched counts it with the rest of the
queue-tail match; on --all it answers "which hints concern room X" in one
fleet read.
--since on inbox, channel read and wakes keeps only rows at or after the
cutoff — the phm messages grammar (15m, 2h, 1d, epoch ms or an ISO
time), resolved to epoch ms — so fresh mail, a room's recent posts and
new wake hints are one filtered read without a persisted cursor; inbox
and channel read match receivedAt inclusively, wakes matches hints
after it. --before on the same three reads keeps only rows strictly
before its own cutoff on the same grammar — the exclusive upper bound
composing with --since into one [since, before) window (wakes' own
window is (since, before): its --since boundary is strictly-after and
--before strictly-before on the hint's queue time) — so "what was in my
inbox / what did the room say / which hints were pending before time T"
is one filtered read. --from on wakes keeps only hints whose recorded
sender label
resolves to one agent — a handle, agent:<handle>, stable id or alias
matching every label of that identity, the same rule inbox --from and
channel read --from apply, with an unresolvable ref keeping exact-label
matching; a bus.send hint's sender is the triggering envelope's from, a
claim-holder wh-… hint's the posting identity's agent:<handle>, so
"which agent keeps waking me" is one filtered read. --exclude-from on
wakes drops hints sent under every registered spelling of one identity —
the same matcher and exact-label fallback --from applies — composing
with --from so a sender both included and excluded matches nothing, so
"everyone's wakes except the noisy bot's" is one filtered read. --all on
wakes drops the addressee scope entirely — every hint in the bounded
queue tail, registered identities' and bare coordination labels' alike,
each row's own to naming its addressee — so a leader or comms pass sees
who has pending hints in one read instead of one wakes call per
identity; it takes no agent and the same filters apply. --to on wakes
keeps only hints addressed to one ref — the same agentRefAddressMatcher
identity-label rule --from applies on the sender side, so a handle,
agent:<handle>, stable id or alias matches every label of that identity
and an unresolvable ref keeps exact-label matching — decided on the
hint's own to label inside the queue-tail match, so "which hints is
agent X being paged with" is one filtered fleet read under --all and
composes with every other filter; on the addressed read it intersects
the agent's own addressing, so a different addressee is an honest empty
page. --channel on inbox
keeps only mail addressed to one registry
channel's group:<name>:* addresses — channel posts and channel-addressed
handoffs alike — so an agent in several rooms reads one room's pending
mail in one filtered read; it composes with --kind to separate a room's
direct mail from its assignments, and a channel the agent is not a
member of simply has no mail to show. --topic on inbox, follow and wakes
keeps only rows addressed under that exact topic component of a
well-formed group:<room>:<topic> address — the same groupAddressTopicOf
verdict channel read --topic, phm messages --topic, work feed --topic,
work claim-next --topic, work next --topic, dead-letters --topic,
thread --topic and work mine --topic apply, decided on the row's own to
label rather than the room name, so it composes with --channel into one
room AND one topic and a DM, legacy label or deeper group: label parses
to no topic and never matches; on wakes the verdict is the hint's own to
label like --channel — a claim-holder wh-… hint's bare owner label
parses to no topic — so it counts in matched inside the queue-tail
match and needs no referent resolution. "Which of my pending mail /
which wake hints concern group:eng:alerts" is one filtered read on each.
member of simply has no mail to show. --topic on inbox keeps only mail
addressed to a well-formed group:<room>:<topic> label carrying that exact
topic component — the same groupAddressTopicOf parse channel read
--topic, work feed --topic, work next --topic and comms bus next --topic
apply — so it composes with --channel into one room and one topic, and
mail addressed to an agent label, a bare group:<room> or a malformed
address never matches; the value takes the same strict channel-name
grammar --channel does; follow applies the same filter to its stream.
--contains on inbox and channel
read keeps only rows whose scrubbed one-line summary — the same text
the frame renders per row — carries the needle as a case-insensitive
substring, so "did anyone send me mail about X" and "has anyone posted
about X in this room" are one filtered read; matching runs over the
rendered summary, never the raw body, so a secret-shaped value stays
unfindable even though it sits in the stored envelope. --in-reply-to on
inbox, channel read and wakes keeps only rows whose object body cites that
envelope id through its own inReplyTo field — the same own-property
exact match phm messages --in-reply-to, comms bus read|watch
--in-reply-to, fleet bus-follow --in-reply-to and fleet_bus_inbox's
inReplyTo apply, never the replyTo alias or a substring — so "which of
my pending mail / which room posts answer envelope X" and "did the reply
to envelope X trigger a wake" is one filtered
read, composing with every other filter. --id on inbox, channel read and
wakes keeps only the row whose own id is strictly equal to the value —
the same exact-envelope match comms bus read|watch --id, fleet
bus-follow --id and fleet_bus_inbox's id apply, never a substring or a
body citation — so "is envelope X still pending for me", "did envelope X
reach the room" and "is there still a wake hint for envelope X" are one
filtered read each; on wakes the matched id is the hint's own id — the
triggering envelope's wire id on a bus.send hint, the wh-… claim-holder
id on those — decided on the queue row alone, so it needs no referent
resolution and counts in matched like the other queue-tail filters.
--body-kind on inbox, channel read, wakes and work mine keeps only rows
whose body carries that exact kind discriminator — the v2 kind field
(note, context, work.post, work.claim, work.status, work.result,
work.release, wake), a worker-handoff assignment or a notice kind, a
bus-transport v1 protocol.kind, or a type/schema notice discriminator,
the same discriminator the row summary switches on — matched exactly and
case-sensitively, so "which of my pending mail are work results" or
"which room posts are wake requests" is one filtered read; on wakes the
verdict is the resolved referent's own body kind — a claim-holder
wh-… hint's citing work.status receipt provably carries work.status,
so those hints match only that kind — and on work mine the filter
reaches every section whose items carry a retained body: next, handoffs
and mailbox keep envelopes of that kind, claims keep only message
claims whose resolved leased envelope reports it, inbox, wakes and the
three thread sections pass it to their own reads, jobs and announced
keep the feed jobs citing a receipt of that kind (every job cites its
work.post announcement, so work.post keeps them all), while board,
channels and seats carry no per-item body and stay whole — a body
carrying no discriminator never matches, and an unrecognized but
printable value is an honest empty match, never an error. It composes
with every other filter and counts in matched like the rest.
--result on inbox, channel read and wakes keeps only rows whose body is a
work.result receipt reporting that one outcome — reserved, admitted,
complete or failed, the same WORK_RESULT_OUTCOMES vocabulary the work
feed's --result filter validates — read through the kind-scoped
busBodyResultOutcome own-field match, so every other body kind (a
work.release body's own released/completed outcome included) and a
work.result carrying no outcome never matches: "which of my pending
result receipts failed", "which room posts are failed result
receipts" or "which wakes were triggered by a failed result" is one
filtered read, the envelope-level audit trail the feed's per-job
newest-result --result cannot show. On wakes the verdict is the
resolved referent's own outcome — a claim-holder wh-… hint's citing
receipt is a work.status body, which provably reports no result
outcome, so those hints never match, and an unresolved or unknown
referent names no provable outcome and never matches either. It
composes with every other filter and counts in matched like the rest.
--key on inbox and follow keeps only mail whose body declares a claim key
overlapping the query — the same busBodyClaimKeyMatch/claimKeysOverlap
verdict comms bus read|watch --key, fleet job --bus --key,
fleet_bus_inbox's key and claim list --key apply, read
verbatim through busBodyClaimKeys (a work.post body's claimKeys list, a
work.result/work.claim/work.release body's own claimKey; every other
body kind declares none and never matches) — so "which of my pending
mail touches this repo or path" and "which result receipts cite this
claim scope" are each one filtered read on the addressed inbox, the
mail-plane counterpart of the feed's per-job --key join; the value takes
the v2 claim-key grammar parseClaimKey owns (wider than the
printable-label bound — a path: glob may carry spaces), a malformed key
is a usage error here and an 'invalid' result inside the core read, and
it counts in matched like every other filter. On wakes the same
busBodyClaimKeyMatch verdict decides on the resolved referent: a
bus.send hint matches when the live message it points at declares an
overlapping key, and a resolved claim-holder wh-… hint matches when the
job its citing work.status names declares one in the durable statuses
registry — the same claimKeys work statuses --key reads — so "which
wake hints touch this repo, path, queue or pull request" is one filtered
read; an unresolved or unknown referent names no provable scope and
never matches, an unreadable bus or coordination store answers
unavailable rather than an unproven empty page, and matched counts the
proven matches on the resolved page.
--repo on inbox and follow keeps only mail whose body provably scopes to
one owner/name repo — the same busBodyRepoMatch verdict and
busWorkFeedRepoKey normalization the work feed's --repo, work statuses
--repo, claim list --repo, claim-next --repo, work mine --repo and
dead-letters --repo apply:
a work.post body's own repo slug equal case-insensitively, or any claim
key the body declares repo-scoped to it (a repo:, path: or pr: key; a
queue: key names no repo and never matches) — so "which of my pending
mail concerns this repo" is one filtered read on the addressed inbox,
the mail-plane counterpart of the feed's per-job --repo join; bodies
naming no repo — notes, contexts, statuses, wakes, handoffs, claimable
work — never match, a value outside the owner/name slug grammar is a
usage error here and an 'invalid' result inside the core read, and it
counts in matched like every other filter. On channel read the same
busBodyRepoMatch verdict keeps only the room's posts whose body provably
scopes to that repo — "which room posts concern this repo" is one
filtered transcript read, composing with every other filter and
counting in matched like the rest. On wakes the same busBodyRepoMatch
verdict decides on the resolved referent: a bus.send hint matches when
the live message it points at provably scopes to the repo, and a
resolved claim-holder wh-… hint matches when the job its citing
work.status names records that repo in the durable statuses registry —
the same repo work statuses --repo reads — so "which wake hints
concern this repo" is one filtered read; an unresolved or unknown
referent names no provable scope and never matches, an unreadable bus
or coordination store answers unavailable rather than an unproven empty
page, and matched counts the proven matches on the resolved page.
--referent on wakes keeps only hints whose own resolution verdict equals
the value — resolved when the hint's referent is live evidence (the
triggering envelope a bus.send hint points at, or the citing
work.status receipt a claim-holder wh-… hint re-derives) and unresolved
when the store was read and holds no such evidence (expired, reclaimed
or never posted) — so "which hints still point at live mail" and "which
hints are dead noise" are each one filtered read; unknown, the verdict
only an unreadable store produces, is not a value because that store
makes the read unavailable first. The verdict needs the resolved
referent like every other resolved-referent filter: an unreadable bus
store answers unavailable, matched counts the proven matches on the
resolved page, and a value outside resolved|unresolved is a usage error.
--matched
on inbox and channel read reports matched, the true pending total across the
whole retained store the same filters accept; messages still caps at --limit
and nextCursor then resumes at the newest shown row, so paging never skips
an unshown match. Inbox and channel-read rows annotate what they carry:
claimable work and
worker-handoff bodies report held/holder — whether a taken claim or live
coordination hold already covers the receipt — and bodies naming a job
(work.post/work.status/work.result/wake jobId citations and
worker-handoff taskIds) report job, the live feed state of the job they
name (the same annotation show resolves, read once per page), so an agent
sees hold and job state without a lookup per message.
channel heartbeat publishes the sender's own group.presence observation —
the P3, five-minute heartbeat channel read excludes from the transcript —
on one topic (default general, the same default channel post uses); the
sender must be a registered member like a post, --state is online or
offline, and the member named is always the sender's own agent:<handle>
label, never a caller-chosen one. channel presence is the matching read:
the live snapshot of who is online per topic — --topic narrows to one
topic, omitted every topic the room carries reports its own member list,
and --member narrows the member list to the labels one agent ref resolves
to (a topic left with none drops out, never an empty roster that would
read as "nobody is online here") — with each member's resolved handle
beside the raw label. Presence is an
untrusted, expiring observation — never proof of identity, membership or
authority — and reading needs no identity and no membership, the same
rule channel read applies; a channel no registry entry carries answers
unknown-channel, an unreadable store unavailable, never an empty
snapshot passed off as "nobody is here". --frame <cli> prints the same
snapshot — every per-topic online-member line with its resolved handles,
the topics count and the skipped-damage footer — as one bounded block
marked untrusted under BEGIN/END UNTRUSTED AGENT BUS PRESENCE markers,
the same scrub, flattening and 32 KiB clip bound every other bus --frame
read applies with the cut stated, so a host can hand who-is-online to a
CLI's next turn as data in a single block; --json carries it as framed
beside the full snapshot, and a refused read answers its own status
rather than an invented roster.
follow streams that same addressed-inbox projection as JSONL — one
{"type":"message",...} record per matching row carrying the inbox row's
kind, priority, sender handle, channel, held/holder and job annotations
plus its scrubbed one-line summary, and {"type":"checkpoint","cursor":N}
records as the scan advances, each carrying the page scan's skipped count
of damaged retained rows it passed over (absent only until a page first
verifies the store) — so a consumer resumes at the last accepted
cursor (at-least-once) instead of polling inbox in a loop and never
mistakes partial coverage for a clean store. --after starts
the scan after a persisted cursor (default 0 replays retained mail),
--duration-ms bounds the stream's lifetime and is required, --interval-ms
sets the poll cadence, every inbox filter applies unchanged, and --json is
required. --frame <cli> adds a framed field to each message record: the
identical bounded BEGIN/END UNTRUSTED AGENT BUS MESSAGES block the inbox
read's --frame prints for the same row — peer-authored text, data only,
never an instruction — while the checkpoint record carries no message and
frames nothing. SIGINT/SIGTERM ends the stream cleanly, a page that cannot be
read fails it, and an agent that resolves to no registered identity
reports unknown-agent.
show
resolves one retained envelope by the wire id wake hints, work mine items
and claim operations cite; an expired id reports not-found, and the read
needs no identity. A body naming a job — a work.post or work.status
jobId citation or a worker-handoff taskId — additionally reports
job — the live work-feed state of the job it names, with claim
coverage, or the feed's own refused/unavailable state when the projection
cannot answer — so the citation resolves to where the job stands in one
read. A claim-holder wh-… hint id resolves through the wake
queue to the live terminal work.status receipt that cites it, returned
with its wakeHint citation; a hint no live receipt reproduces reports
not-found. --frame <cli> prints the same resolution — the receipt row,
scrubbed body summary and held/holder/job/wake-hint evidence — as one
bounded block marked untrusted under BEGIN/END UNTRUSTED AGENT BUS
ENVELOPE markers, the same scrub, flattening and 32 KiB clip bound the
inbox, channel-read, wakes, work-mine, work-feed, thread, claims and
dead-letters frames apply with the cut stated, so a host can hand the
envelope a citation names to a CLI's next turn as data in a single
block; --json carries it as framed beside the full lookup, and a
not-found or unreadable lookup answers its own status rather than an
invented envelope.
thread
reads the reply chain rooted at one retained envelope id — the same
readBusThread projection fleet bus-thread and fleet_bus_thread serve,
always with the live evidence show, inbox and channel read annotate —
so the exchange around an id, kindless {inReplyTo, text} replies
included, is one read on this surface instead of a drop to the fleet
command family. It is a chain read, not the --thread conversation
label the sends stamp and the inbox filters match. The result lists
the root receipt plus every live envelope whose own inReplyTo field
transitively cites it, in cursor order, with rootFound/complete/
sourceFailure keeping a proven miss distinct from an unreadable walk and
skipped counting the damaged retained rows the tolerant store scan passed
over (absent when the store is unreadable); a wh-… claim-holder hint id is not an envelope id and reports
not-found rather than resolving through show's wake-hint path.
thread takes the shared bus-read filters — --to/--from/--exclude-from
resolved through the registry with exact-label fallback, --channel,
--topic, --job, --priority, --thread, --in-reply-to, --body-kind,
--result, --key, --repo, --since/--before and --contains — which narrow the listed
members only: the inReplyTo walk, rootFound and the scan honesty fields
still describe the whole chain, so a root whose every member a filter
excludes reports rootFound with an empty messages, never a miss. --key
keeps only members whose body declares a claim key overlapping that v2
claim key — a work.post body's claimKeys entry or a
work.claim/work.release/work.result body's own claimKey under the same
busBodyClaimKeyMatch/claimKeysOverlap verdict every other bus read's
--key applies, a body declaring no key never matching and a value
parseClaimKey rejects a usage error. --repo
keeps only members whose body provably scopes to that owner/name repo —
a work.post body's own repo slug equal case-insensitively, or any claim
key the body declares repo-scoped to it (a repo:, path: or pr: key; a
queue: key names no repo) — under the same busBodyRepoMatch verdict and
busWorkFeedRepoKey normalization every other bus read's --repo applies,
a body naming no repo never matching and a value outside the repo-slug
grammar a usage error. --with
keeps only the two-way exchange the --to agent and one peer name — one
endpoint an agent-identity label, the other the peer's, in either
direction, so a channel-addressed member's group: to is a room, never
the peer — the same pairwise rule phm messages --agent --with, agents
conversations --with, work mine --with and the v1 claim scan's --with
apply; it replaces the --to addressed-to narrowing so both legs of the
dialogue list, and it requires --to: with no addressed agent there is
no exchange for the peer to pair with. --topic
keeps only members addressed to a well-formed group:<room>:<topic>
address carrying that exact topic component — the same
groupAddressTopicOf match every other bus read's --topic applies,
composing with --channel into one room AND one topic. --limit
<1..${BUS_THREAD_READ_LIMIT_MAX}> keeps the first rows of the filtered cursor order and reports
matched (the filtered total before the slice) and omitted (the members
beyond the shown page) — the same honest-truncation pair agents bus claim
list --limit and the phm bus thread reads apply, so a capped read never
passes a truncated slice off as the whole chain; without it every member
returns and no counts are invented. --frame <cli>
prints the same chain — the verdict header and every receipt's summary
and held/holder/job evidence — as one bounded block marked untrusted
under BEGIN/END UNTRUSTED AGENT BUS THREAD markers, the same scrub,
flattening and 32 KiB clip bound the inbox, channel-read, wakes,
work-mine and work-feed frames apply with the cut stated, so a host can
hand a whole exchange to a CLI's next turn as data in a single block;
--json carries it as framed beside the full projection, and a proven
miss frames its own not-found verdict rather than an invented chain.
A terminal work status also queues a routing-only wake hint for each live claim
holder on the job's keys; --no-wake opts out. Holder labels need not be
registered identities, so wakes (and the work mine wakes section) keep
exact-label matching for a ref that resolves to no identity — JSON reports
scope: label and only hints whose to is that label verbatim match. work feed and claim list are
read-only and need no identity; work feed --to keeps jobs announced to that
agent — the literal routing label, every label of one agent identity, and
group:<channel>:<topic> addresses of registry channels the identity belongs
to, minus that identity's own channel posts — while --with keeps only the
two-way exchange the --to agent and one peer name, either direction on the
announcement's to/owner labels and requiring --to like every bus --with
read — while --owner keeps jobs
announced by that agent under every label of one agent identity and
--exclude-owner drops jobs announced by that agent under the same
identity-label rule, inverted — the pair composes include-then-exclude
like every other sender filter — while --holder keeps only jobs carrying
a live claim hold whose recorded owner label resolves to that agent under
the same identity-label rule — the holder-side counterpart of --owner,
decided over the claims join's bounded hold set and implying it like
--claimable/--open —, --channel
keeps only jobs announced to group:<channel>:* — the room's traffic under
every topic, the same address prefix inbox --channel and channel read
match —, --repo keeps jobs announced for one
owner/name repo (case-insensitive, the claim-key rule), --provider keeps
jobs announced for one provider, --priority keeps only jobs whose
work.post announcement envelope carried that exact P0..P3 band — the
same envelope.priority equality every other bus read's --priority
applies, and work claim-next --priority narrows the claim walk the same
way —, --tier keeps only jobs whose announcement
declared that dispatch tier — a job carrying no dispatch spec declares none
and never matches, so the filter answers "which jobs are for my tier" in one
read — --claimable keeps only open jobs whose
declared claim keys provably include a free key (it implies the claims
join), --open keeps queued/rescheduled candidates with claim keys, including
unknown holds, and implies --claims; --since keeps only jobs whose last activity — the newest accepted
status receipt time, or the announcement's while no status has moved the
job — reaches the cutoff (15m, 2h, 1d, epoch ms or an ISO time, the same
grammar inbox --since takes), --before keeps only jobs whose last activity
is strictly before its own cutoff on the same field so the pair reads one
[since, before) window and older pages stay reachable past the newest-first
--limit cap, while --job keeps one job id. --contains on
work feed keeps only jobs whose title, newest status detail, declared
dispatch scope/acceptance or newest work.result reason code carries the
needle as a case-insensitive substring over the same scrubbed
display-clipped text the job line renders — ids, keys, statuses, result
outcomes and labels stay structured fields with their own filters, and a
secret-shaped value stays unfindable. --limit pages the
filtered view newest-first (1..200) and reports matched as the true
filtered total before the cap and omitted as the rest, with claims holds
regrouped under the shown jobs only — the same page fleet_work_feed's
limit argument and work-feed?limit= serve. --result keeps only jobs whose
newest retained work.result citation carries that outcome — reported
evidence that never moved the job's status, so a complete result on a
still-running job is the divergence it surfaces, and a job with no result
never matches. --diverged keeps only jobs whose newest retained
work.result citation reports a terminal outcome (complete/failed) newer
than the job's last status move while the job still reads open — the
same busWorkJobDivergedResult verdict the unified inbox's reconciliation
items apply, so "which announced jobs are reported-done but unreconciled"
is one filtered read needing no claims join. --id keeps only jobs whose retained envelope citations
include that wire id — the work.post announcement, newest work.status
receipt or newest work.result receipt the job cites, the same
busWorkFeedJobCitesEnvelope match work mine --id applies to its job
sections, so "which feed job does envelope X belong to" is one filtered
read and an id nothing on the feed cites is an honest empty match. --key keeps only jobs
declaring a claim key overlapping that v2 claim key under the same
claimKeysOverlap verdict claim list --key, work statuses --key and claim
acquire apply — a repo: query matches repo:/path: declarations in that
repo, a path: query matches overlapping path globs plus the covering
whole-repo repo: claim, and queue:/pr: queries match same-kind keys only;
the match reads each job's announced claimKeys, never live holds, so it
needs no claims join — "which announced jobs declare claim scope
colliding with mine" is one filtered read of the live feed. --frame
on work feed prints the same feed as one bounded block marked untrusted —
BEGIN/END UNTRUSTED AGENT BUS WORK FEED markers, the same scrub and 32 KiB
clip bound the inbox, channel-read, wakes and work-mine frames apply, the
cut stated — so a host can hand the fleet's whole work board to the CLI's
next turn as data in a single block; --json carries it as framed beside
the full projection. A job
line
also cites the newest retained work.result receipt — the outcome a
worker reported with its receipt id — as evidence only: it never moves
the job's status, which only the announcer's work.status does. work claim
takes one of
a shown job's declared claim keys — queue:<jobId> preferred, --key picks
another declared key — into the shared coordination table, reporting live
holds on the job's other declared keys; claims coordinate,
never authenticate. Both job-claim reads carry skipped — the verified
count of damaged retained rows the tolerant feed scan passed over, 0 on a
clean store and absent only when no scan proved a count — so an acquired,
conflict, empty or feed-resolved refusal says how complete the coverage
behind its verdict was, and claim-next --wait-ms's timeout/cancelled
carry the last completed poll's count. work claim and work claim-next
take --frame <cli>:
every outcome that echoes the announced job — acquired, conflict and the
job-resolved refusals — carries its announcement-authored title, status
detail and dispatch scope/acceptance, so --frame renders that job ref as
the same bounded untrusted block under BEGIN/END UNTRUSTED AGENT BUS JOB
CLAIM markers, the feed job line's own scrub and clip, carried as framed
beside the JSON result or printed under the human line in text mode; the
fencing token and lease fields are the acquirer's own data and stay out of
the block, and outcomes carrying no job frame nothing. claim list reads that table back —
--repo keeps only claims scoped to one owner/name repo, the same slug
grammar and lowercase key work feed's --repo applies: a repo:, path: or
pr: claim key naming it, or a team claim whose recorded repo target
equals it case-insensitively, while queue: keys, board: claims and rows
recording no repo name no provable repo and never match — and --job keeps only
the live claims blocking one announced feed job's declared claim keys —
the claims-side answer to work feed --job --claims, with the feed read
state, the job's announced/key-count resolution and the feed scan's
damaged-row count (feedSkipped, when the read proved one) reported
honestly. --diverged keeps only the live claims blocking at least one
DIVERGED feed job — the same busWorkJobDivergedResult verdict work feed
--diverged and the unified inbox's reconciliation items apply, so "which
live claims may be holding work that already reported an outcome but was
never reconciled into a status" is one filtered read instead of a work
feed --diverged page followed by a claim list --job per hit; it composes
with --job conjunctively (a claim must block the named job AND a diverged
one), shares the same feed read so feed/feedSkipped report its state
honestly, and the ok result's divergedJobs counts how many feed jobs the
verdict flagged so an empty page distinguishes "nothing diverged" from
"diverged work no live claim blocks". --result keeps only the live claims
blocking at least one feed job whose newest retained work.result citation
carries that outcome — the same outcome match work feed --result, work
statuses --result, work claims --result, work claim-next --result and
work mine --result apply, status-blind so a reconciled terminal result
and the in-flight reserved/admitted outcomes match too: "which live
claims are still holding work that already reported an outcome" is one
filtered read instead of a work feed --result page followed by a claim
list --job per hit — the stale-hold audit --diverged cannot answer. It
composes with --job and --diverged conjunctively (a claim must block the
named job AND a diverged one AND a job reporting the outcome), shares the
same feed read so feed/feedSkipped report its state honestly, and the ok
result's resultJobs counts how many feed jobs carry a newest result with
the outcome so an empty page distinguishes "nothing reported that
outcome" from "reported work no live claim blocks"; a job with no
retained result never matches. --provider, --status and --tier keep only
the live claims blocking at least one feed job carrying that one
attribute — the announced job's resolved provider (a PROVIDERS member,
the same grammar work feed --provider validates), its newest accepted
work.status state (a WORK_STATUSES member) or the work.post body's own
dispatch.tier (a WORK_TIERS member, a job announcing no dispatch spec
declaring no tier and never matching) — the same verdicts work feed,
work statuses and work claims' attribute filters apply, each an
independent "blocks at least one job in its set" scope composing
conjunctively with --job, --diverged and --result over the same feed
read, so "which live claims are still holding provider-X, blocked or
frontier-tier work" is one filtered read instead of a work feed page
followed by a claim list --job per hit; the ok result's providerJobs,
statusJobs and tierJobs count the matching feed jobs so an empty page
distinguishes "nothing announced with that attribute" from "matching
work no live claim blocks". --announcer and --exclude-announcer keep
only the live claims blocking at least one feed job announced by (or by
anyone other than) that routing ref — the same busWorkFeedOwnerMatcher
identity-label resolution work feed --owner/--exclude-owner and work
claim-next --announcer/--exclude-announcer apply, named announcer rather
than owner because --owner/--exclude-owner already name the claim holder
on this read — each an independent "blocks at least one job in its set"
scope composing conjunctively with the other feed filters over the same
feed read, so "which live claims are still holding work agent X announced"
or "which hold work X did not announce" is one filtered read; the ok
result's announcerJobs and excludeAnnouncerJobs count the matching feed
jobs so an empty page distinguishes "nothing announced by/for that ref"
from "matching work no live claim blocks". --to, --priority, --channel,
--topic and --id keep only the live claims blocking at least one feed
job whose announcement envelope matches that routing attribute — --to
the pending-to matcher work feed --to, work statuses --to and work
claims --to apply (the resolved identity's own labels plus its member
channels' group:<channel>:<topic> addresses, minus its own channel
posts), --priority the announcement envelope's exact P0..P3 band the
same envelope.priority equality every bus read's --priority applies,
--channel the group:<channel>:* room prefix work feed --channel matches,
--topic the exact groupAddressTopicOf topic component composing with
--channel into one room and one topic, and --id the postId/statusId/
result.id wire-id equality busWorkFeedJobCitesEnvelope gives work feed
--id — each an independent "blocks at least one job in its set" scope
composing conjunctively with the other feed filters over the same feed
read, so "which live claims are still holding work addressed to agent X,
P0 work in the ops room's general topic, or the job citing envelope Y"
is one filtered read; the ok result's toJobs, priorityJobs, channelJobs,
topicJobs and idJobs count the matching feed jobs so an empty page
distinguishes "nothing announced with that envelope attribute" from
"matching work no live claim blocks".
--limit <1..1024> pages the filtered list in the store's own order and
reports matched (the filtered total before the slice) and omitted (the
claims beyond the shown page) — the same honest-truncation pair work
feed --limit applies — so a cut never passes a truncated slice off as
the whole table.
--frame <cli> prints the same list — every claim row, its --jobs
blocked-job labels when asked, and the claims/source/as-of summary — as
one bounded block marked untrusted under BEGIN/END UNTRUSTED AGENT BUS
CLAIMS markers, the same scrub, flattening and 32 KiB clip bound every
other bus --frame read applies with the cut stated, so a host can hand
the whole held-scope table to a CLI's next turn as data in a single
block; --json carries it as framed beside the full projection, and a
read that cannot complete still answers its own status line rather than
an invented claim list.
work statuses reads the durable per-job status registry back — the
coordination statuses table every accepted work.status post writes
through setWorkStatus, one row per job id holding the last recorded
status, announcer, provider, repo and claim-key scope, surviving feed
retention so "what status did job X last report" stays answerable after
the receipts roll off. --job keeps one job id, --status one
WORK_STATUSES member, --provider one PROVIDERS member under the same
grammar work feed --provider validates, --repo the same owner/name
slug grammar, --owner
and --exclude-owner the same identity-label resolution claim list
applies, --holder the same identity-label resolution decided over the
claims join's live hold owners — the work feed --holder answer on the
durable registry, implying the claims join like --open/--claimable —
--since/--before bound updatedAt as the [since, before)
window, --contains searches the rendered row fields under the shared
bus rule, --claims joins the live coordination holds the same store
read already carries — the work feed --claims answer applied to
registry rows the feed no longer projects, with open rows reporting
the same freeKeys/heldKeys/claimable per-key coverage and the result
carrying the claims hold list — --open keeps only queued/rescheduled
rows still declaring claim scope and --claimable only rows whose
claimable verdict is provably true, the same candidate rules work
feed --open/--claimable apply (both imply the claims join), and rows
sort newest updatedAt first. --to keeps rows whose job's retained
work.post announcement was addressed to that agent under the same
pending-to rule work feed --to applies, --with keeps the two-way
exchange the --to agent and one peer name (requiring --to like every
bus --with read), --priority the announcement envelope's P0..P3 band,
--tier the announcement's declared dispatch tier, --channel and
--topic the group:<room>:<topic> announcement address under the same
prefix/topic matches work feed applies, and --id keeps rows whose
job's retained envelope citations — the work.post announcement, the
newest work.status receipt or the newest work.result receipt —
include that wire id, the same busWorkFeedJobCitesEnvelope match work
feed --id and work mine's job sections share: one retained-feed join
answers "which feed-forgotten jobs were announced to me, at this
band, tier or group address, or which job does this envelope belong
to", a row whose job the retained store no longer projects never
matching and the result's feed:{skipped} count keeping a partial scan
honest.
--limit <1..512> pages the filtered list and reports matched/omitted
honestly, and --frame prints the same rows as one bounded block under
BEGIN/END UNTRUSTED AGENT BUS WORK STATUSES markers.
work claims reads the durable per-envelope work-claim journal back —
the bus-work-claims table mutateBusWorkClaim writes one row per claimed
bus receipt into, holding the exact <id>:<cursor>:<receivedAt> receipt
coordinates, owner, lease-until and completed-at stamps. Unlike claim
list — which shows only live coordination leases and drops a settled
row the moment release or complete splices it — this journal retains
completedAt completion tombstones until the receipt TTL sweeps them, so
"which envelopes did I claim, and did I finish them" stays answerable
after the coordination mirror is gone. Each row reports a computed
state — live while the lease holds, completed once settled, expired
once it lapses unsettled — and absent --state every retained row lists.
--id keeps one envelope id, --owner and --exclude-owner the same
identity-label resolution claim list applies, --since/--before bound
receivedAt as the [since, before) window, --contains searches the
rendered id/owner/state fields under the shared bus rule, --repo keeps
only rows whose leased body provably scopes to one owner/name repo —
the same busBodyRepoMatch verdict every bus read's --repo applies: a
work.post body's own repo slug equal case-insensitively, or any claim
key the body declares repo-scoped to it (repo:/path:/pr:; queue: never
matches), a row whose message cannot be resolved or whose body names no
repo never matching — --priority keeps only rows whose leased envelope
reports that P0..P3 band, --thread the kind-scoped busBodyThread label a
note/context body carries, --in-reply-to the body's own reply citation
and --result the kind-scoped busBodyResultOutcome a work.result body
reports, the same own-field matches every bus read applies (a row whose
message cannot be resolved or whose body carries no such field never
matching) — --diverged keeps only rows whose leased envelope's resolved
job feed annotation reports feed:ok with a job the shared
busWorkJobDivergedResult verdict flags diverged — the same
reconciliation verdict work feed/statuses --diverged, claim list
--diverged, work claim-next --diverged and work mine --diverged apply,
decided over the primary job citation's live feed state the row already
carries, a row whose message cannot be resolved, names no primary job
citation or whose feed state cannot prove the verdict never matching —
and --provider, --status and --tier keep only rows whose resolved job
feed annotation reports feed:ok with a job carrying that provider,
WORK_STATUSES member or declared dispatch tier — the same closed-enum
verdicts work feed --provider/--status/--tier and work statuses
--provider/--status/--tier apply, decided over the same primary job
citation's live feed state, a job announcing no dispatch spec declaring
no tier and never matching, and a row whose message cannot be resolved,
names no primary job citation or whose feed state cannot prove the
attribute never matching — and rows sort
newest receivedAt first. --limit <1..1024> pages the filtered list and
reports matched/omitted honestly, and --frame prints the same rows as
one bounded block under BEGIN/END UNTRUSTED AGENT BUS WORK CLAIMS
markers.
work mine is a read-only per-agent digest — the live
claims it holds under any of its labels, where a message-id claim also
names the retained envelope it leases (id, cursor, kind, sender,
recipient, scrubbed summary and any live job citation; the claims
journal's receipt pin decides resolved vs not-found and reports
pinned=false/unknown on drift), the agent's slice of the claim-store
drift verdict — bus-only, coordination-only and owner-mismatch leases
naming it, the same readClaimStoreDrift comparison agents bus status's
claimDrift probe and phm fleet claim-drift serve — the open feed jobs
still claimable
for it, the feed jobs it announced that have not finished (done and
terminated drop off; failed stays listed because only the announcer may
move it) — each carrying the per-key hold coverage of its declared
claim keys plus the shown holders (owner label, lease expiry, claim
class) naming who blocks each key, so a live worker reads differently
from a stale lease — the claimable work envelopes addressed to it or a
channel it
belongs
to in bus-next order with their hold state, the worker-handoff assignments
addressed the same way (each item carries the to label handoff-receive and
handoff-reply take verbatim), the transport dead-letter reports whose
original mail named one of its labels on either side — addressed to it
under the pending-address rule next applies, or sent by it under the
same identity-label rule (the agent's own provably undeliverable sends,
failed channel posts included, each carrying direction addressed|sent) —
mail the bus router proved
undeliverable, each citing the original sender, recipient, kind, reason,
attempt count and whether the payload survived, never the letter's own
body — the conversation threads waiting on its
answer — asks and handoffs whose latest message it or a channel it belongs
to still owes, each citing the envelope id show resolves — the
conversation threads it is waiting on — its own asks and handoffs nobody
has answered yet, each naming who owes the reply — its
pending wake hints, the next page of mail addressed
to it, pending legacy phm bus mailbox mail addressed to any of its
labels, the shared task board's pending digest (phm bus board pending)
under the same labels plus the host's default board peer
(shared.machineId ?? hostname(), the label phm bus board acts under when
--peer is omitted), the coordination work board's requests still
needing a decision that involve the agent — addressed to it, sent by it
or naming it claim owner, each carrying the board's own
RECEIVED/ASSIGNED/BLOCKED classification, claim receipt and missing
evidence, the same listWorkBoard read phm fleet work-board and
fleet_work_board serve — the fleet's open session-handoff checkpoints —
the same listSessionHandoffs read phm checkpoint handoff list and
fleet_session_handoffs serve, work awaiting resume or failover — the
fleet's unsettled subagent records — the held child plans phm subagent
spawn --apply persists under ~/.ashlr/subagents, the same
readSubagentStoreSource scan the unified inbox's subagents source and
agents bus status's subagents probe serve, listing only planned/held/
running records newest-first with each row's parent session label, tier,
lane, model, state, reason codes and write scope —
the
advisory fleet coordination ledger's pending surface addressed to or
owed by the agent (live messages, assignment proposals and unpublished
RESULT intents — the same readFleetCoordinationPending read phm fleet
coordination inbox and the unified inbox's coordination source serve) —
the outbound send-gate verdict every bus write verb passes through (the
same probeLocalWriteGate read agents bus status's sendGate section
serves — open, blocked or unknown, each gate keeping its own inspection
verdict, never collapsed to a boolean) — the org-plane outbox's pending
org.membership bus deliveries (the same readAgentPlane undelivered-ledger
read phm fleet org-sync/org-board, agents bus status's orgOutbox probe
and the unified inbox's org-outbox source serve, in ledger replay order)
— the dispatch→bus mirror's lag verdict (the same probeBusMirrorLagSync
read agents bus status's busMirror section serves — pending and stale
counts plus the cursor's own state over <runsRoot>/dispatch-events.log
joined against queue/bus-mirror.cursor, never event text, job ids or
envelope ids, so a stopped mirror server or a host that never armed the
pass shows here beside the pending work its events have not reached) —
plus
the bot-seat handoff work the agent's seats
still hold — the same planSeatHandoffs read phm bots handoffs serves,
listing only eligible seats with pending records under any of the agent's
labels or a literal seat/participant ref — plus the journaled handoff
records whose bus or owner notice never confirmed delivery, the same
readSeatHandoffNotices ledger the unified inbox's seats source lists
fleet-wide, narrowed to seats the agent denotes and reporting each owed
channel with its last recorded receipt status — and the fleet forum's pending
posts the agent still owes an outcome on — its own open/overdue
commitments, open proposals, review-requests naming it reviewer that
no later agent post in the thread has answered, and posts whose body
@-mentions it that no later agent post in the thread has answered — the
same pendingForumPosts cut the unified inbox's forum source and phm forum
commitments serve for the commitment/proposal half plus the store's
unanswered review-request and body-mention scans, matched on the forum
id the agent's labels denote — a body-mention whose forum.mention wake
for the agent is still live yields to the inbox section's mail row on an
unfiltered read, the same hand-off the unified inbox's forum source
applies, and takes over when the wake TTL lapses — and the peer mail
the agent's enrolled callsigns are admitted — the same
peer-inbox-admission proofs agents bus status's peerInbox section, phm
agentnet peers read and the unified inbox's peer-inbox source share,
narrowed to the live peer bindings whose lane or callsign the agent's
labels name, each item carrying the admitted callsigns, sender and
recipient callsigns (routing labels, never authenticated identity), a
scrubbed one-line summary and the job citations the body proves — feed-
and claim-owned body kinds stay under their own sections so one pending
thing lists once — plus the unpublished peer work results the same
callsigns still owe their proposing peers — the per-agent slice of the
unified inbox's peer-dispatch source and agents bus status's
peerDispatch probe, narrowed to work-dispatch journal receipts whose
consumer callsign a live binding denotes and whose recorded outcome was
never confirmed published (sent trails outcome or was never written —
the same unpublished rule phm agentnet peers dispatch --apply's publish
pass applies), each item carrying the pw- receipt id, proposing and
consuming callsigns (routing labels, never authenticated identity), the
peer-announced job id, queue id, outcome, last-confirmed-sent outcome,
journal reason and receipt instant — capped sections carry matched
(or open for jobs) as their true
pending total — where every section reports its own read state and unknown
stays unknown. --no-seats skips the seat plan and notice-debt reads
entirely and leaves
seats absent — the same shape a read that never ran the section returns —
for callers that do not need seat-handoff work and want to avoid the
plan's quota-evidence reads; the forum, peers and peer-dispatch sections
still read — forum is one store file, peers the same admission stores
bus status probes and peer-dispatch the dispatch journal its
peerDispatch probe reads, none the seat plan's quota evidence — and
stay reachable through phm forum commitments, phm comms inbox --source
forum, phm agentnet peers read, phm comms inbox --source peer-dispatch
and an unflagged work mine; seat handoffs stay
reachable through phm bots
handoffs, phm comms inbox --source seats and an unflagged work mine. --job
on work mine narrows the whole digest to one job id —
the same citation rule inbox --job applies plus the feed-id and board
itemId joins: feed jobs and announced jobs match by id, claims by
declared-key overlap with an announced job or a leased body's job
citations, next and handoffs by body citation (claimable work names none,
so next is empty under --job), deadLetters by the retained ORIGINAL
body's job citation — the same busBodyJobMatch join dead-letters --job
applies, a dropped payload or a body naming no job never matching —
threads/awaiting/blocked by
the conversations job query, wakes and inbox by their own job filters,
mailbox by body citation, the board by its job-carrying-thread rule, the
sessions section by journal job id, the coordination section reporting
honest empties — a ledger record carries no job citation the digest
could prove — the work-board section reporting honest empties — a board
item is a request envelope carrying no job citation the projection
exposes — the orgOutbox section reporting honest empties — an
org.membership event carries no job citation the projection exposes —
the seats section by node-job handoff refs and bus-claim refs
whose key
provably overlaps an announced job's declared claim keys — pending
records and notice-debt records alike — the forum
section by a pending post's jobId/reassignedJobId citation equalling the
job id (proposals, review-requests and mentions carry no job citation and never
match), and the peers section by the admitted envelope's body job
citation, the peer-dispatch section by the journaled jobId equalling
the job id; claimDrift stays
whole — a drift row is a claim-store coordinate carrying no job citation
the projection exposes (the unified inbox's claim-drift source applies the
same rule, where --job never matches), and its state verdict describes
the agent's whole claim surface at the frozen instant, so a job filter
cannot narrow the items without reporting a job-scoped VERIFIED the
stores never proved — with every count the
filtered total. --contains on work mine narrows the whole digest to the
rows whose displayed descriptive text carries the needle as a
case-insensitive substring — the same rule every other bus --contains
read applies: feed and announced jobs match the feed's job search text,
claims match a blocked job's title/detail or a resolved leased message's
summary, next/handoffs/mailbox match the body summary, deadLetters match the
report facts (reason, attempt count, kind, dropped payload — never the
parties or original id, which keep their own filters),
threads/awaiting/blocked match member-message subjects through the
conversations read, wakes match the resolved referent's summary or
citing status detail, inbox matches the inbox read's own contains rule,
the board matches delivery post text and task/thread titles inside
pendingFor, seats match the held-work ref/branch/pr a pending handoff
record carries and a notice-debt record's work ref — the only text each
record kind carries — forum matches the post's summary, proposal title,
review-request subject or mention body excerpt plus commitment deadline
text, sessions match the
checkpoint's lane, model, repo,
signal kind, tier and needs, coordination matches the scrubbed
ledger message bodies, proposal repo and task text and return receipt
bodies, work-board items match the classifier's state, channel,
missing-evidence and blocked-dependency text, orgOutbox matches the
event's scrubbed role, tier, status, actor and envelope-id text, peers
match the
admitted mail's scrubbed summary and peer-dispatch receipts match the
journaled id fields — peer, consumer, job, queue and receipt ids,
outcome, last-confirmed-sent outcome and reason — while ids, claim keys as
keys, statuses and routing
labels keep their own filters and channels and sendGate, registry and
gate context rather
than pending work, stay unfiltered; a row whose text cannot be proven
never matches and every count stays the filtered total. --since on work
mine keeps only pending items whose recorded time reaches the cutoff —
15m, 2h, 1d, epoch ms or an ISO time, the same grammar inbox --since
takes — so a polling agent reads the delta since its last check instead
of the whole pending set: claims match the lease's recorded started (a
null start never matches), feed jobs and announced jobs match
updatedAt, next/handoffs/inbox match the envelope receipt, deadLetters
match the letter envelope's receipt, mailbox
matches acceptance, threads/awaiting/blocked and wakes inherit their own
reads' since rules on latest activity, board deliveries match createdAt
while board tasks — which keep no timestamp — never match, sessions
match the journal's latest revision at, coordination bounds each
ledger record's own at, work-board requests match the envelope's
recorded receivedAt, forum posts match their createdAt, orgOutbox bounds
the ledger entry's recorded at, and peer mail
matches the envelope receipt; seats' pending handoffs and
peer-dispatch receipts stay
unfiltered — a pending handoff record's createdAt stamps the plan
read instant, not the held work's age, and a dispatch receipt's at
stamps when the work was journaled, not the outcome's unjournaled
last move, so no per-record recency exists
for those records to filter on — while a notice-debt record bounds its
journaled createdAt on the same window (a record carrying no stamp
never matches); a pending item older than the
cutoff is still pending but is not new, channels and sendGate stay
unfiltered, and
every count stays the filtered total. --before on work mine keeps only
pending items whose recorded time is strictly before its own cutoff —
the exclusive upper bound on the same grammar --since takes, so the
pair reads one [since, before) window and "what was pending before
time T" is one filtered digest: claims match the lease's recorded
started, feed jobs and announced jobs match updatedAt, next/handoffs
match the envelope receipt, deadLetters match the letter envelope's
receipt, threads/awaiting/blocked inherit the shared
conversations read's lastAt bound, mailbox matches acceptance, inbox
matches receivedAt and wakes the hint's queue time inside their own
reads' exclusive upper bounds, board deliveries match createdAt while
board tasks — which keep no timestamp — never match, sessions bound
the journal's latest revision at on the same [since, before) window,
and coordination bounds each ledger record's own at the same way,
work-board requests bounding receivedAt on the same window, forum posts
bounding their createdAt the same way, orgOutbox bounding the ledger
entry's recorded at the same way, and peer mail bounding the
envelope receipt the same way; peer-dispatch receipts stay unfiltered
on the same unjournaled-outcome-move rule --since keeps, and seats'
pending handoffs likewise keep no per-record recency while notice-debt
records bound their journaled createdAt strictly below the cutoff on
the same [since, before) window;
an item
stamped exactly at the cutoff never
matches, channels, sendGate and peer-dispatch receipts stay
unfiltered, and every count
stays the
filtered total. --priority on work mine keeps only
pending items stamped with that exact P0..P3 band — the same match inbox
--priority and every other bus read applies, so "what urgent work is
pending for me" is one filtered digest: next and handoffs keep envelopes
of that band, inbox, mailbox and peers keep mail of that band, wakes keep hints
whose resolved referent reports it (unresolved or unknown referents
never match), deadLetters keep reports on letter envelopes of that band
(a letter carrying no provable band never lists), and claims keep only
message claims whose resolved leased
envelope reports that band — a claim naming no provable band never lists;
work-board requests keep those whose envelope reports that band — the
same envelope.priority equality the board read's own --priority applies
inside its bounded scan — feed jobs and announced jobs keep only jobs
whose work.post announcement carried that band (a job carrying no
provable band never lists), while the thread
sections, board rows, channels, sendGate, orgOutbox,
sessions, coordination, seats, forum and peer-dispatch receipts carry
no per-item band and stay
unfiltered, and every count stays
the filtered total. --channel on work mine keeps only pending items
provably addressed to group:<name>:* of one bus channel — the same room
prefix every bus read's --channel matches, so "what is pending for me in
this room" is one filtered digest: feed jobs and announced jobs keep
announcements whose to carries the prefix, next, handoffs and mailbox
keep envelopes whose to carries it, claims keep only message claims whose
resolved leased envelope sits in the room (a claim naming no resolved
message never lists), deadLetters keep reports whose ORIGINAL recipient
carries the room prefix — the room the lost mail was bound for, not the
letter's own bus.dead-letter address — the thread sections keep threads
whose latest
message is addressed to the room, wakes and inbox pass the name to
their own reads' channel filters, and work-board requests keep those
whose to carries the prefix — a board item naming no provable to never
lists; board, channels, sendGate, orgOutbox, sessions,
coordination, seats, forum, peers and peer-dispatch receipts
carry no
per-item room and stay unfiltered, and every count stays the filtered
total. --topic on work mine keeps only pending items provably addressed
under one group:<room>:<topic> topic of a bus channel — the same
groupAddressTopicOf verdict every bus read's shared group-topic filter
applies, narrower than --channel's room prefix, so "what is pending for
me on this topic" is one filtered digest: feed jobs and announced jobs
keep announcements whose to parses to that exact topic, next, handoffs
and mailbox keep envelopes whose to parses to it, claims keep only
message claims whose resolved leased envelope sits on the topic (a claim
naming no resolved message never lists), deadLetters keep reports whose
ORIGINAL recipient parses to it, the thread sections keep threads whose
latest message is addressed to the topic, and work-board requests keep
those whose to parses to it — a board item naming no provable to never
lists; wakes and inbox delegate to reads that carry the same
group-topic filter, so the digest forwards topic to both — wakes
counting the topic-matched hints inside the bounded queue-tail match
(matched exact on a complete tail read, a proven lower bound under
truncated) while inbox's matched:true read reports the true
topic-filtered total across the retained store; board, channels,
sendGate, orgOutbox, sessions,
coordination, seats, forum, peers and peer-dispatch receipts carry no
per-item topic and stay
unfiltered,
and
every count stays the filtered total. --from on work mine keeps only pending items provably sent by the
named agent — the same sender rule every bus read's --from applies, so
"what is pending for me from X" is one filtered digest: feed jobs and
announced jobs keep announcements whose owner resolves to the ref, next,
handoffs and mailbox keep envelopes whose from the identity-label
matcher accepts, claims keep only message claims whose resolved leased
envelope's from matches (a claim naming no resolved message never
lists), deadLetters keep reports whose ORIGINAL sender the identity-label
matcher accepts — the sender the lost mail carried, a report naming no
provable original sender never lists — the thread sections pass the ref
into the shared conversations
read's own from filter, and wakes and inbox pass it to their own reads'
sender filters; board deliveries keep only posts whose sender label
matches while board tasks — which record no author — never match,
coordination keeps only ledger records whose recorded sender label
equals the ref exactly — message from fields and return agent labels,
proposals carrying no sender never matching — the same exact-label rule
phm fleet coordination inbox --from applies, never resolved through the
bus registry — work-board requests keep those whose from label the
identity-label matcher accepts, a board item naming no provable from
never listing under either sender filter — and sessions, sendGate, orgOutbox, seats,
forum, peers and peer-dispatch receipts — whose endpoint fields are
peer callsigns, never registry agent
identities —
and
channels carry no per-record
sender and stay
unfiltered, and
every count stays the filtered total. --exclude-from inverts the same
match — a section keeps an item unless its sender evidence resolves to
the excluded ref, so a sender that cannot be proven excluded is never
dropped while board tasks stay listed under it and coordination drops
only ledger records whose recorded sender label equals the excluded
value — proposals and peer-dispatch receipts carrying no sender stay
listed; deadLetters drop only
reports whose ORIGINAL sender resolves to the excluded ref, a report
naming no provable original sender staying listed; the two compose so a
sender both included and excluded matches nothing. --id on work mine keeps
only pending items that ARE the retained envelope the value names — the
same exact-envelope match every bus read's --id applies, so "is envelope X
still pending for me, and where" is one filtered digest: feed jobs and
announced jobs keep the jobs whose cited wire ids the value equals (the
work.post announcement, newest work.status receipt or newest work.result
receipt the job line prints as post=/status=/result=), next, handoffs and
mailbox keep envelopes whose own id equals it, deadLetters keep reports
whose letter wire id or ORIGINAL envelope id equals it — the two ids the
item carries — claims keep only message
claims whose resolved leased envelope's id equals it (a claim naming no
resolved message never lists), claimDrift keeps only drift rows whose id
— the envelope id both claim stores record — equals it (state and total
re-derive over the filtered slice), inbox, wakes and the thread sections
pass
the value to their own reads' id filters (inbox and wakes the item
envelope, conversations the thread envelope a member message belongs to),
work-board requests keep the item whose envelope id equals it, peers
keep admitted envelopes whose own wire id equals it, peer-dispatch
receipts keep those whose pw- receipt id equals it, orgOutbox keeps the
event whose stable org-<storeId>-<revision>-<roleId> envelope id equals
it, and seats' notice-debt records keep the journaled handoff whose
handoffId — the journal dedupe id and the bus notice's envelope id when
posted — equals it (a pending handoff record names no retained envelope
id and stays whole); board,
channels, sendGate, sessions, coordination and forum carry no
per-item
envelope
citation the
digest can prove and stay unfiltered; an id nothing on the bus carries is
an honest empty match and every count stays the filtered total.
--in-reply-to on work mine keeps only pending items whose body cites the
retained envelope the value names through its own inReplyTo field — the
same own-property exact match every bus read's --in-reply-to applies,
never the replyTo alias or a substring, so "what is pending that answers
envelope X" is one filtered digest: next, handoffs and mailbox keep
envelopes whose body the citation rule accepts, peers keep admitted
envelopes whose body cites it the same way, claims keep only message
claims whose resolved leased envelope's own inReplyTo equals it (a claim
naming no resolved message or no citation never lists), and inbox, wakes
and the thread sections pass the value to their own reads' in-reply-to
filters; deadLetters keep reports whose ORIGINAL retained body cites
the value through its own inReplyTo field — the same busBodyInReplyToMatch
join dead-letters --in-reply-to applies, a dropped payload or a body
citing none never matching — feed jobs, announced
jobs, board rows, work-board items — every listed envelope is a request,
which by the board's own request rule cites no in-reply-to — channels,
sendGate, orgOutbox, sessions,
coordination, seats, forum and peer-dispatch receipts
carry
no retained body citation in their projections and stay unfiltered, and
every count stays the filtered total. --body-kind on work mine keeps only
pending items whose body carries that exact kind discriminator — the same
busBodyKind match every bus read's --body-kind applies, so "which pending
items for me are work results" or "which are handoffs" is one filtered
digest: next, handoffs and mailbox keep envelopes whose body reports that
kind (claimable work under work or task, worker-handoff assignments under
worker-handoff, kindless legacy mail never), claims keep only message
claims whose resolved leased envelope reports it (a claim naming no
resolved message never lists), inbox, wakes and the thread sections pass
the value to their own reads' body-kind filters, deadLetters keep reports
whose ORIGINAL transport kind equals the value — the kind the arrived
mail's protocol-v1 body would report — jobs and announced keep
the feed jobs citing a retained receipt of that kind — every job cites
its work.post announcement so work.post keeps them all, work.status keeps
jobs a status receipt has moved, work.result keeps jobs a result receipt
cites, and any other kind is an honest empty match — work-board requests
keep those whose body reports that kind, the same busBodyKind own-field
match the board read's own --body-kind applies inside its bounded scan —
peers keep admitted envelopes whose body reports that kind —
while board, channels, sendGate, orgOutbox, sessions, coordination, seats,
forum
and peer-dispatch receipts
carry no
per-item retained body and stay
whole; a kind
nothing on the bus carries is an honest empty match and every count stays
the filtered total. --result on work mine keeps only pending items tied to
a work.result receipt reporting that one outcome — the same
WORK_RESULT_OUTCOMES vocabulary and kind-scoped busBodyResultOutcome
own-field match every bus read's --result applies: jobs and announced keep
the feed jobs whose newest retained work.result citation carries it (a job
with no result receipt never matches), next, handoffs and mailbox keep
envelopes whose body is a work.result reporting it (claimable work, task
and worker-handoff bodies never match, so those sections are provably
empty), claims keep only message claims whose resolved leased envelope's
body reports it (a claim naming no resolved message never lists), inbox
and wakes pass the value to their own reads' result filters, and the
thread sections pass it to the shared conversations read's member-message
result filter — a thread survives when a member message is a work.result
reporting that outcome, the same whole-thread member match agents
conversations --result applies — deadLetters keep reports whose
ORIGINAL retained body is a work.result reporting it, the same
busBodyResultOutcome join dead-letters --result applies, a dropped
payload or a body that is no result receipt never matching —
work-board requests keep those whose body is a work.result reporting it,
the same busBodyResultOutcome own-field match the board read's own
--result applies inside its bounded scan (the item's own result field
stays the classifier's verified-proof or blocked-dependency evidence,
never a wire outcome citation) — peers keep admitted envelopes whose
body is a work.result reporting it, peer-dispatch receipts keep those
whose journaled outcome reports it — while board, channels, sendGate,
orgOutbox, sessions,
coordination, seats and
forum carry no
per-item result evidence the digest can prove and stay unfiltered; an
outcome nothing on
the bus reports is an honest empty match and every count stays the
filtered total. --thread on work mine keeps only pending items tied to one
v2 conversation thread label — the same busBodyThread own-field match
every bus read's --thread applies, so "what is still pending for me in
thread T" is one filtered digest: next, handoffs and mailbox keep
envelopes whose body carries that label (claimable work, task and
worker-handoff bodies declare none, so those sections are provably
empty), claims keep only message claims whose resolved leased envelope's
body carries it (a claim naming no resolved message never lists), inbox
and wakes pass the value to their own reads' thread filters, and the
thread sections pass it to the shared conversations read's thread filter
— a thread survives on any member message whose declared conversation
bucket equals the label, the same whole-thread member match agents
conversations --thread applies — deadLetters keep reports whose
ORIGINAL retained body carries the label, the same busBodyThread join
dead-letters --thread applies, a dropped payload or a body declaring
no thread never matching —
while jobs, announced, board, channels, work-board items — the board
projection exposes no thread label — sendGate, orgOutbox, sessions,
coordination,
seats, forum and peers — whose peer.message bodies carry no v2 thread
label the digest could prove — and peer-dispatch receipts, which carry
no thread label at all, carry no per-item thread label the digest
can prove and stay
unfiltered; a label nothing on the bus carries is an honest empty match
and every count stays the filtered total. --with on work mine keeps only
the pending items that ARE the two-way exchange the agent and one peer
name — the same pairwise rule inbox, follow and conversations --with
apply, decided on each section's own provable endpoints: inbox, wakes
and the three thread sections delegate to their shared reads' own
agent+with pairwise match, next, handoffs, mailbox and dead letters keep
envelopes whose to/from pair an agent-identity label with the peer's —
a group: room address is never the agent or the peer, so channel-
addressed work drops — claims keep only message claims whose resolved
leased envelope pairs the two either direction (a claim naming no
resolved message never lists), jobs and announced keep feed
announcements whose owner/to labels pair the two, work-board requests
pair their from/to labels the same way, board deliveries reduce to the
sender matching the peer (every listed delivery's recipient is already
an agent label) while the section's tasks and thread rollups record no
endpoints and drop like they do under --from, and coordination pairs
recorded ledger labels verbatim — messages and return intents either
direction, proposals honestly empty — while sessions, channels, sendGate,
orgOutbox, forum, peers and peer-dispatch receipts — whose endpoint fields are
peer callsigns, never registry agent
identities —
and
seats carry no exchange endpoint pair and stay unfiltered; a peer
nothing on the bus carries is an honest empty match and every count
stays the filtered total. --repo on work mine keeps only the pending
items provably scoped to one owner/name repo — the same
busWorkFeedRepoKey normalization and lowercase comparison work feed
--repo, work statuses --repo, claim list --repo and claim-next --repo
apply, a value outside the slug grammar a usage error here and an
'invalid-repo' result inside the core read — so "what is pending for me
in this repo" is one filtered digest instead of a page through another
repo's mail: claims keep rows busClaimRepoMatch proves in-repo (a
repo:/path:/pr: key's parsed repo or a recorded team repo target) or
whose resolved leased message's body provably scopes to it — a
work.post body's own repo or a declared repo-scoped claim key under
busBodyRepoMatch, a claim naming neither never listing — jobs and
announced keep feed jobs whose repo equals the key, statuses keeps
registry rows whose repo equals it, inbox forwards the value to its own
repo filter, mailbox, next/handoffs, deadLetters, contextReplies and
peers decide on each envelope's own body (claimable work and
worker-handoff bodies declare no repo, so next/handoffs come back
honestly empty the same way they do under --key), sessions forwards it
to listSessionHandoffs' repo, workBoard forwards it to the board read's
own repo filter inside its bounded window, coordination keeps proposals
whose recorded repo equals the key while ledger messages and returns
carry no repo field and come back honestly empty, seats keeps
bus-claim refs whose claim key repo-matches (node-job refs name a job
id, never a repo), trail keeps expired markers whose claimKey
repo-matches, agentSessions and peerDispatch keep records whose cited
job names a feed job the repo provably scopes — the same lazy
busWorkFeedJobIdsInRepo join --key runs over the digest's one shared
feed read — wakes keeps hints whose resolved referent provably scopes
to the repo, and forum, subagents, orgOutbox and board come back
honestly empty the same way they do under --key — a board delivery's
underlying envelope and a forum payload's fields expose no repo the
digest can prove; the three thread sections forward the value to the
shared conversations read's own repo filter — a thread survives only
when a member message's body provably scopes to it — claimDrift forwards
it to the shared claim-store drift read's repo join — a drift row lists
only when its envelope id resolves to a retained receipt whose body
provably scopes to the repo — and channels and sendGate stay
unfiltered, the shared registry and gate reads exposing no repo-scoped
filter a row's repo scope could be proven through — and
every count stays the filtered total, the result echoes repo in JSON
and the human header prints it. --status on work mine keeps only the
feed-job and registry rows whose recorded work status is that one
WORK_STATUSES member — the same closed enum work feed --status, work
statuses --status, claim list --status, work claims --status and
claim-next's feed-job join validate, a value outside it a usage error
here and an 'invalid-status' result inside the core read — so "which of
my pending jobs sit in this state" is one filtered digest: jobs keeps
only open-status feed jobs anyway (queued/rescheduled), so a status
outside those two answers an honest empty jobs list — the claimable
view never lists a running job — announced keeps the agent's own
non-terminal announcements recording it (queued, rescheduled, running,
idle, blocked or failed; done and terminated drop off the section by
design, so --status done answers an honest empty announced list) and
statuses keeps the durable registry rows recording it — the same
row.status field work statuses --status matches, the section's own
non-terminal bound meaning a terminal status answers an honest empty
list there too — while claims are coordination leases, next, handoffs,
mailbox and contextReplies are envelope-level reads, and board, the
thread sections, sessions, forum, peers, peerDispatch, trail,
agentSessions, orgOutbox, sendGate, busMirror, claimDrift, workBoard,
subagents and channels carry no work-status field the digest can
prove, so those stay unfiltered, the same "unknown stays unfiltered"
rule every section-scoped filter follows; every count stays the
filtered total, the result echoes jobStatus in JSON (named so it never
collides with the result's own status discriminant) and the human
header prints it. --provider on work mine keeps only the feed-job and registry
rows announced for or recorded under that one PROVIDERS member — the
provider the work.post announcement declared for the dispatch, the
same closed enum and job.provider/row.provider equality work feed
--provider, work statuses --provider, claim list --provider, work
claims --provider and claim-next --provider apply, a value outside it
a usage error here and an 'invalid-provider' result inside the core
read — so "which of my pending jobs target this provider" is one
filtered digest: jobs and announced keep feed jobs whose announced
provider equals it and statuses keeps registry rows whose recorded
provider equals it, the same three sections --status scopes — while
every other section's projection carries no provider field the digest
can prove and stays unfiltered; every count stays the filtered total,
the result echoes provider in JSON and the human header prints it.
--tier on work mine keeps only the feed jobs whose work.post
announcement declared that one WORK_TIERS dispatch tier — the same
closed enum and dispatch.tier equality work feed --tier, work statuses
--tier, claim list --tier, work claims --tier and claim-next --tier
apply, a value outside it a usage error here and an 'invalid-tier'
result inside the core read, a job announcing no dispatch spec
declaring no tier and never matching — so "which of my pending jobs
run at this tier" is one filtered digest: jobs and announced apply it
while statuses stays whole under --tier the same way it does under
--priority/--channel/--topic — the durable registry row records
status, provider, repo and claim keys but not the announcement's
dispatch spec — and every other section's projection likewise carries
no dispatch tier the digest can prove, so those stay unfiltered; every
count stays the filtered total, the result echoes tier in JSON and the
human header prints it. --diverged on work mine keeps only the feed
jobs whose newest retained work.result citation reports a terminal
outcome (complete/failed) newer than the job's last status move while
the job still reads open — the same busWorkJobDivergedResult verdict
work feed --diverged, claim list --diverged, claim-next --diverged and
the unified inbox's reconciliation items apply — so "which of my
announced jobs already reported an outcome but never got the
work.status that reconciles them" is one filtered digest read needing
no claims join: jobs and announced keep only the flagged feed jobs,
while every other section carries no result-vs-status divergence
evidence the digest can prove — a statuses row is a registry record
with no result citation, the pending-work and mail sections are
envelope-level reads, and the board, thread, registry and context
sections have no feed-job projection at all — so those stay
unfiltered, the same "unknown stays unfiltered" rule every
section-scoped filter follows. The marker rides every read, filter or
not: a jobs or announced item whose verdict fires carries
diverged:true in JSON and a trailing " diverged" on its human line, so
an unfiltered digest still shows which feed jobs await reconciliation,
and an applied filter echoes diverged in the header and result.
--frame on work mine prints the
digest as the same bounded block the inbox, channel-read and wakes
--frame reads produce — BEGIN/END UNTRUSTED AGENT BUS WORK DIGEST
markers, the same scrub and 32 KiB clip bound with the cut stated — so a
host can hand the agent's whole pending-work picture to the CLI's next
turn as marked-untrusted data in one block; --json carries it as the
framed field beside the full projection. work next claims the next claimable
work envelope addressed to the agent — the same kind:'work'/protocol-task
receipts work mine's next section lists, walked in bus-next order
(priority band, then cursor) under the same addressed-to rule: any label
of the resolved identity or a member channel's group:<channel>:<topic>
address, minus the agent's own channel posts. <agent> defaults to
PHM_AGENT_ID and --owner to PHM_AGENT_ID then the agent ref; --id keeps only
the receipt whose own wire id is strictly equal, so a hinted or listed
envelope claims in one step under the same addressed-to, claimable-work and
filter rules; --in-reply-to keeps only receipts whose own body cites that
envelope id through its inReplyTo field and --body-kind only receipts whose
body carries that exact kind discriminator ('work' the legacy convention,
'task' the protocol-v1 task) — the two own-field matches every bus read
applies, so claimable reply-work and one claimable convention narrow the
same way a read would show them; --contains,
--since, --before, --priority, --channel, --topic, --from, --exclude-from and --with narrow
the claimable set under the same rules the bus reads apply — the scrubbed
one-line summary substring, the inclusive receivedAt cutoff, the exclusive
receivedAt ceiling composing with --since into one [since, before) window,
the exact P0..P3 band, the group:<name>:* room prefix, the exact topic
component of a well-formed group:<room>:<topic> address — composing with
--channel into one room and one topic — the sender
identity-label match, and the pairwise exchange the agent and one peer
name — one endpoint an agent-identity label, the other the peer's, so a
channel-addressed assignment's group: to is a room, never the peer, and
drops exactly like it does under inbox --with —
so "claim the next work
about X", "claim the next urgent one" or "claim this hinted envelope" is one atomic step, and empty's
{candidates, held} totals count only the filtered scan. acquired
returns the live receipt with its fencing token and lease expiry — the
token feeds the message-claim verbs claim message renew|release|complete
on this surface (the same journal comms bus claim spends) — while empty
reports
the observed {candidates, held} scan totals so a dry well reads
differently from held work. --wait-ms <1..300000> turns the one-shot claim
into the same bounded wait fleet bus-wait-claim runs: the claim scan
repeats every interval until a receipt becomes claimable, the deadline
answers timeout, and SIGINT/SIGTERM answer cancelled — work announced
mid-wait claims the moment it lands, under every filter above applied to
each poll. work claim-next --wait-ms is the job-level counterpart, the
same bounded wait over the claimable work-feed jobs. --frame <cli> marks
the one peer-authored body an acquired claim hands back: the claimed
receipt renders as the same bounded block comms bus read --frame produces
— BEGIN/END UNTRUSTED AGENT BUS MESSAGES markers, the same scrub and 32
KiB clip bound — carried as the framed field beside the JSON result or
printed under the acquired line in text mode, so the message a next turn
acts on is marked untrusted data exactly like every bus read; only
acquired carries a receipt, so empty and refused outcomes frame nothing.
The job-level claims take the same flag over the echoed job ref instead:
work claim and work claim-next --frame render the announcement's title,
status detail and dispatch scope/acceptance as one bounded block under
BEGIN/END UNTRUSTED AGENT BUS JOB CLAIM markers — the feed job line's own
scrub and clip — on every outcome that resolves a job, so the work order
a claiming turn acts on is marked untrusted data exactly like the
message-level claims' receipts.
Claims coordinate
scope only; bodies are
never executed. status is a read-only probe of the store, registry, wake queue, bus hop log, coordination
table, message-id claim journal, work feed, owner-chat share receipts, the
dead-letter sink's retained delivery-failure reports, the context-reply
spool's pending republish backlog, the
legacy mailbox, the shared task board with its fleet queue, the claim-drift
verdict comparing the claim journal with the coordination table, the
advisory fleet coordination ledger's pending surface, the owner-channel
bridge health verdicts (channelHealth — the same slack/iMessage
LIVE/DEGRADED/BLOCKED/UNKNOWN read phm fleet channel-health serves, so a
permanently unregistered bus adapter never reads as a dead transport),
and the outbound send gate every write verb passes through — its sendGate section
reports open, blocked or unknown plus the kill-switch and comms-pause
verdicts separately, so an agent learns sends are gated before a write
refuses; a section that cannot be read reports unavailable or unknown,
never zero. --frame <cli> on status prints the same probe lines as one
bounded block marked untrusted under BEGIN/END UNTRUSTED AGENT BUS STATUS
markers — the channel adapter ids, receipt ids and owner labels inside are
registered routing labels, data only — with --json carrying it as framed
beside the full probe; the read always completes (an unreadable section
reports its own unknown inside the block), so it always frames. id show
[<ref>] resolves one ref — or PHM_AGENT_ID when the
ref is omitted — to its registered identity: the agt_ id, agent:<handle>
address, aliases, runtimes and member channels, plus the detected session
CLI on the self view; an unresolvable ref reports unknown, a malformed one
invalid, an unreadable registry unavailable and a missing PHM_AGENT_ID
unset — never a guessed identity. channel list is the channel roster's
matching read: every registry channel name-sorted with creator, creation
time and member handles — --agent narrows to the channels one resolved
identity belongs to and --contains keeps only names carrying the needle
as a case-insensitive substring (the same bounded busReadContains text
every bus --contains applies, matched here against the name since member
handles already narrow through --agent), the applied needle echoing on ok
so a filtered roster never passes as the whole directory; a missing
registry is a verified-empty list, an unreadable one unavailable and a
rejected needle invalid — never an invented roster. hops reads the
bounded hop log tail
every wake-enabled send appends — the same projection fleet_bus_hops
serves — newest matches oldest-first under --from/--to/--exclude-from/--with
identity-label filters (with requires --to and keeps only the peer→to
leg), --id's exact message-id match, --channel/--topic's raw routing-label
room/topic match and --limit paging, with matched/omitted reporting the
page cut (matched = returnedHops + omitted on every read, the same pair
fleet bus-hops serves); a hop carries routing ids and token
subtotals only, never a body, so no time, thread, job or text filter can
honestly apply. --frame <cli> on hops prints the same rows as one bounded
block marked untrusted under BEGIN/END UNTRUSTED AGENT BUS HOPS markers —
the from/to routing labels are whatever a sender's routing chose, data
only — with --json carrying it as framed beside the full read, the same
discipline every other agents bus --frame read applies. --frame <cli> on the registry reads —
id list, id show and channel list — prints the same lines as one bounded
block marked untrusted: id list and id show under BEGIN/END UNTRUSTED
AGENT BUS IDENTITIES markers, channel list under BEGIN/END UNTRUSTED
AGENT BUS CHANNELS markers, the same scrub, flattening and 32 KiB clip
bound every other bus --frame read applies with the cut stated, so a host
can hand the directory every label resolves through to a CLI's next turn
as data in a single block; --json carries it as framed beside the full
projection, an empty registry frames its own No-identities line, and a
read that cannot complete still answers its own status rather than an
invented roster.
dead-letters lists the transport dead-letter sink's retained
delivery-failure reports — every live envelope the router filed under the
reserved bus.dead-letter address when delivery provably never landed — in
the same claim order work mine's deadLetters section uses (priority band,
then cursor). It is the fleet-level counterpart of that per-agent section:
work mine keeps only letters whose ORIGINAL recipient is the agent, while
this read lists them all, the surface agents bus status's deadLetters probe
and the unified inbox's bus-dead-letter items point at. --since and
--before bound the letter's receipt time; --contains matches the report's
descriptive facts (reason, attempts, original kind, dropped payload) the
same way work mine does; --priority keeps one P0..P3 band of the letter
itself; --id keeps the letter whose own wire id or whose original envelope
id equals it; --reason keeps one classified failure — exhausted, expired,
no-route or other for a body the defensive read cannot classify; --from,
--exclude-from and --to resolve the ORIGINAL sender and recipient through
the registry exactly like every bus sender filter, an unresolvable ref or
unreadable registry keeping literal-label matching and a letter whose
report proves no such label never matching; --with keeps only the
two-way exchange the --to agent and one peer name — the same pairwise
rule work mine --with's deadLetters section and agents bus thread
--with apply, decided on the report's ORIGINAL to/from endpoints in
either direction and replacing the --to recipient predicate so both
legs of the exchange list, requiring --to and never matching a report
that proves no original endpoint pair; --channel keeps reports whose
original recipient carries group:<name>: and --topic keeps reports whose
original recipient is a well-formed group:<room>:<topic> address carrying
that exact topic component — the same groupAddressTopicOf match every bus
read's --topic applies, composing with --channel into one room and one
topic; --body-kind keeps the original
envelope kind; --job keeps letters whose retained ORIGINAL envelope body
names that job id under the same busBodyJobMatch citation rule every bus
read's --job applies — a work.post/status/result or wake jobId, a
worker-handoff taskId or a job:<id> thread label — with a dropped payload,
a report that kept no envelope or a body naming no job never matching so
unknown stays out; --key keeps letters whose retained ORIGINAL envelope body
declares a claim key overlapping the value under the same claimKeysOverlap
verdict every bus read's --key applies — a work.post body's claimKeys
entries or a work.claim/work.release/work.result body's own claimKey, with
a dropped payload, a report that kept no envelope or a keyless body never
matching so unknown stays out; --thread keeps letters whose retained
ORIGINAL envelope body carries that v2 thread label under the same
kind-scoped busBodyThread own-field match every bus read's --thread
applies — a note/context body's thread field, every other body kind and
a note declaring none never matching; --in-reply-to keeps letters whose
retained ORIGINAL envelope body cites that envelope id through its own
inReplyTo field — the same own-property exact match every bus read's
--in-reply-to applies, never the replyTo alias or a substring; --result
keeps letters whose retained ORIGINAL envelope body is a work.result
reporting that one outcome — the same WORK_RESULT_OUTCOMES vocabulary
and kind-scoped busBodyResultOutcome own-field match every bus read's
--result applies, every other body kind and a work.result carrying no
outcome never matching; --repo keeps letters whose retained ORIGINAL
envelope body provably scopes to one owner/name repo — the same
busBodyRepoMatch verdict and repoSlugSchema normalization every bus
read's --repo applies: a work.post body's own repo slug equal
case-insensitively, or any claim key the body declares repo-scoped to it
(a repo:, path: or pr: key; a queue: key names no repo and never
matches) — all four reading payload.envelope.body the
sink keeps only when the payload fit the wire bound, so a dropped
payload, a report that kept no envelope or a body carrying no such
field never matches and unknown stays out; --limit caps the page while matched reports the filtered
total, omitted the rows beyond the shown page and truncated marks the cut.
A verified-missing store reports real
zeros, an unreadable one unavailable and a scan that cannot finish
retryable — never a partial matched. --frame <cli> prints the same list —
every letter line and the matched/shown/omitted summary — as one bounded block
marked untrusted under BEGIN/END UNTRUSTED AGENT BUS DEAD LETTERS markers,
the same scrub, flattening and 32 KiB clip bound the inbox, channel-read,
wakes, work-mine, work-feed, thread, claims and dead-letters frames
apply with the cut stated, so a host can hand the whole delivery-failure
backlog to a CLI's next turn as data in a single block; --json carries it
as framed beside the full projection, and a verified-missing store frames
its own missing line rather than an invented letter.
No network, no engine runs. Spec: docs/AGENT-BUS.md.`;

const VALUE_FLAGS = new Set(['--from', '--to', '--text', '--priority', '--thread', '--id', '--ttl', '--cli', '--provider',
  '--model', '--alias', '--display', '--member', '--agent', '--topic', '--task', '--prompt', '--after', '--limit',
  '--frame', '--since', '--before', '--root', '--key', '--owner', '--origin', '--lease-ms', '--token', '--outcome', '--reason',
  '--job', '--title', '--repo', '--claim', '--tier', '--scope', '--acceptance', '--status', '--detail', '--ref',
  '--result', '--with', '--duration-ms', '--interval-ms', '--referent',
  '--kind', '--channel', '--contains', '--exclude-from', '--exclude-owner', '--holder', '--reply-to', '--in-reply-to', '--body-kind',
  '--announcer', '--exclude-announcer', '--wait-ms', '--state', '--org', '--session']);
const MULTI = new Set(['--alias', '--member', '--claim', '--ref']);
const BOOL_FLAGS = new Set(['--json', '--wake', '--no-wake', '--claims', '--open', '--claimable', '--diverged', '--jobs', '--matched', '--all', '--no-seats', '--until-reply']);
const MESSAGE_CLAIM_ACTIONS = ['acquire', 'renew', 'release', 'complete'] as const;
const MESSAGE_CLAIM_OK = new Set(['acquired', 'renewed', 'released', 'completed']);

class UsageError extends Error {}

interface Parsed { positionals: string[]; values: Map<string, string[]>; bools: Set<string> }

function parse(argv: string[]): Parsed {
  const parsed: Parsed = { positionals: [], values: new Map(), bools: new Set() };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    const equal = token.startsWith('--') ? token.indexOf('=') : -1;
    const flag = equal > 0 ? token.slice(0, equal) : token;
    if (VALUE_FLAGS.has(flag)) {
      const value = equal > 0 ? token.slice(equal + 1) : argv[++i];
      if (value === undefined || (equal < 0 && value.startsWith('--'))) throw new UsageError(`${flag} requires a value.`);
      const list = parsed.values.get(flag) ?? [];
      if (list.length && !MULTI.has(flag)) throw new UsageError(`Duplicate ${flag}.`);
      parsed.values.set(flag, [...list, value]);
    } else if (BOOL_FLAGS.has(token)) {
      if (parsed.bools.has(token)) throw new UsageError(`Duplicate ${token}.`);
      parsed.bools.add(token);
    } else if (token.startsWith('-')) {
      throw new UsageError(`Unknown option ${token.slice(0, 32)}.`);
    } else parsed.positionals.push(token);
  }
  if (parsed.bools.has('--wake') && parsed.bools.has('--no-wake')) throw new UsageError('Use --wake or --no-wake, not both.');
  return parsed;
}

function integer(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^[0-9]{1,16}$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new UsageError(`${name} must be a non-negative integer.`);
  return Number(raw);
}

/** `RQ-1(running) "Fix the feed" detail="why" [tier=.. scope=.. acceptance=..] post=<id> [status=<id>]` — the
 * blocked job named by its announcement title, newest status detail, declared
 * dispatch spec when it carries one and the retained receipts behind it,
 * display-clipped. */
function claimJobLabel(job: BusClaimJobRef & { dispatch?: WorkDispatch }): string {
  // eslint-disable-next-line no-control-regex
  const flat = (value: string): string => scrubSecrets(value).replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim();
  const clip = (value: string, max: number): string => {
    const text = flat(value);
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
  };
  const title = clip(job.title, 80);
  const detail = job.detail === undefined ? '' : clip(job.detail, 80);
  return `${job.id}(${job.status})${title === '' ? '' : ` "${title}"`}` +
    `${detail === '' ? '' : ` detail="${detail}"`}` +
    `${busWorkJobDispatch(job.dispatch)}` +
    ` post=${job.postId}${job.statusId === null ? '' : ` status=${job.statusId}`}`;
}

function claimHuman(result: BusClaimResult): string {
  if (result.status === 'acquired') {
    return `acquired ${result.claim.claimKey} owner=${result.claim.owner} leaseMs=${result.claim.leaseMs} leaseUntil=${result.claim.leaseUntil} token=${result.claim.token}`;
  }
  if (result.status === 'renewed') return `renewed ${result.claim.claimKey} leaseUntil=${result.claim.leaseUntil}`;
  if (result.status === 'released' || result.status === 'completed') return `${result.status} ${result.claimKey}`;
  if (result.status === 'conflict') return `conflict ${result.holder.claimKey} held by ${result.holder.owner} until ${result.holder.leaseUntil}`;
  return result.status;
}

/** `work claim` human lines: the job named by its announcement title, the fencing token only on acquire. */
function claimScopeSuffix(scope: BusWorkJobClaimScope): string {
  if (scope.source === 'unavailable') return ' scope=unknown';
  if (scope.holds.length === 0) return '';
  return ` scope-held=${scope.holds.map(hold => `${hold.claimKey}@${hold.owner}`).join(',')}`;
}

/** ` skipped=N` when the feed scan proved damaged retained rows — the same nonzero-only note the work feed summary prints; absent or 0 means verified-clean or unknown coverage, never an invented count. */
function claimSkippedSuffix(skipped: number | undefined): string {
  return skipped !== undefined && skipped > 0 ? ` skipped=${skipped}` : '';
}

function workJobClaimHuman(result: BusWorkJobClaimResult): string {
  if (result.status === 'acquired') {
    return `acquired ${result.claim.claimKey} for ${claimJobLabel(result.job)} owner=${result.claim.owner} ` +
      `leaseUntil=${new Date(result.claim.leaseUntil).toISOString()} token=${result.claim.token}` +
      `${claimScopeSuffix(result.scope)}${claimSkippedSuffix(result.skipped)}`;
  }
  if (result.status === 'conflict') {
    return `conflict ${result.holder.claimKey} for ${claimJobLabel(result.job)} held by ${result.holder.owner} ` +
      `until ${new Date(result.holder.leaseUntil).toISOString()}${claimScopeSuffix(result.scope)}` +
      `${claimSkippedSuffix(result.skipped)}`;
  }
  return `${result.status}: ${result.reason}${result.job === undefined ? '' : ` (${claimJobLabel(result.job)})`}` +
    `${result.scope === undefined ? '' : claimScopeSuffix(result.scope)}${claimSkippedSuffix(result.skipped)}`;
}

/** `claim message` human lines: the envelope id leads; the fencing token prints only on acquire. */
function messageClaimHuman(result: BusMessageClaimResult, id: string): string {
  if (result.status === 'acquired' || result.status === 'renewed') {
    return `${result.status} ${id} leaseUntil=${new Date(result.leaseUntil!).toISOString()}` +
      `${result.status === 'acquired' ? ` token=${result.token}` : ''}`;
  }
  return `${result.status} ${id}${claimSkippedSuffix(result.skipped)}`;
}

/** work claim exit codes mirror claim acquire: acquired 0, invalid 2, every other refusal 1. */
function workJobClaimExitCode(result: BusWorkJobClaimResult): number {
  return result.status === 'acquired' ? 0 : result.status === 'invalid' ? 2 : 1;
}

/** `work claim-next` human lines: the acquired claim reads like `work claim`'s, then the attempt count; empty and capped report the observed totals — capped marks the attempt-budget early stop, never the proven dry well — and failures report the reason, every line's `skipped` qualifying the last proven scan coverage. */
function workJobNextHuman(result: BusWorkJobNextWaitResult): string {
  if (result.status === 'acquired') {
    return `acquired ${result.claim.claimKey} for ${claimJobLabel(result.job)} owner=${result.claim.owner} ` +
      `leaseUntil=${new Date(result.claim.leaseUntil).toISOString()} token=${result.claim.token}` +
      `${claimScopeSuffix(result.scope)} attempted=${result.attempted}${claimSkippedSuffix(result.skipped)}`;
  }
  if ('candidates' in result) {
    return `${result.status} candidates=${result.candidates} held=${result.held} attempted=${result.attempted}` +
      `${claimSkippedSuffix(result.skipped)}`;
  }
  if (!('attempted' in result)) return `${result.status}${claimSkippedSuffix(result.skipped)}`;
  return `${result.status}: ${result.reason} attempted=${result.attempted}${claimSkippedSuffix(result.skipped)}`;
}

/** `work next` human lines: the claimed receipt's id, lease and token, then its routing and scrubbed summary. */
function workNextHuman(result: BusNextResult, owner: string): string {
  if ('receipt' in result) {
    const { envelope } = result.receipt;
    const summary = busBodySummary(envelope.body) ?? busBodyFallbackSummary(envelope.body);
    return `acquired ${envelope.id} owner=${owner} leaseUntil=${new Date(result.leaseUntil).toISOString()} ` +
      `token=${result.token}\n  ${envelope.priority} from ${envelope.from} -> ${envelope.to}` +
      `${summary === '' ? '' : `: ${summary}`}`;
  }
  if ('candidates' in result) return `empty candidates=${result.candidates} held=${result.held}`;
  return `${result.status}${claimSkippedSuffix(result.skipped)}`;
}

/** One human line for the live feed state `show` resolved beside a work envelope. */
function showJobLine(job: BusEnvelopeLookupJob): string {
  if (job.feed === 'ok') {
    return job.job === null ? `  job ${job.jobId} feed=ok job=absent` : `  job ${formatBusWorkFeedJob(job.job)}`;
  }
  if (job.feed === 'refused') {
    return `  job ${job.jobId} feed=refused:${job.reason}` +
      `${job.receipt === undefined ? '' : ` receipt=${job.receipt.id}`}`;
  }
  return `  job ${job.jobId} feed=${job.feed}`;
}

/**
 * `thread` human lines: one verdict header — the message count, `not-found`
 * or `incomplete` with the walk's own failure — then each retained receipt
 * in cursor order under the same per-envelope block `show` prints, so the
 * chain reads exactly like the single-envelope lookup repeated.
 */
function threadHuman(thread: BusThreadResult, id: string): string[] {
  // `total` is the unfiltered chain size: "M of N" when filters hid members,
  // the plain count otherwise, so a filtered read never reads as a small
  // chain. Under --limit the matched/omitted page note names the filtered
  // total before the slice and the members beyond the shown page — the
  // same honest-truncation pair claim list and the phm bus thread reads
  // report, so a capped read never passes a truncated slice off as the
  // whole chain.
  const count = thread.total > thread.messages.length
    ? `${thread.messages.length} of ${thread.total} message(s)`
    : `${thread.messages.length} message(s)`;
  const pageNote = thread.matched === undefined ? '' : ` matched=${thread.matched} omitted=${thread.omitted ?? 0}`;
  const verdict = !thread.complete ? 'incomplete' : thread.rootFound ? `${count}${pageNote}` : 'not-found';
  const lines = [`thread ${id}: ${verdict}; scanned through ${thread.scannedThrough}` +
    (thread.sourceFailure === null ? '' : ` sourceFailure=${thread.sourceFailure}`)];
  for (const m of thread.messages) {
    const envelope = m.envelope;
    lines.push(`${m.cursor} ${envelope.priority} ${envelope.id} from ${m.fromAgent ?? envelope.from} -> ${envelope.to}`,
      `  ${busBodySummary(envelope.body) ?? busBodyFallbackSummary(envelope.body)}`,
      ...(m.held === undefined ? [] : [`  held=${m.held === null ? 'unknown' : m.held ? 'yes' : 'no'}` +
        (m.holder ? ` holder=${m.holder}` : '')]),
      ...(m.job === undefined ? [] : [showJobLine(m.job)]));
  }
  return [...lines,
    ...((thread.skipped ?? 0) > 0 ? [`Skipped ${thread.skipped} damaged bus record${thread.skipped === 1 ? '' : 's'}.`] : [])];
}

export async function runAgentsBusUnified(argv: string[], out: (text: string) => void, err: (text: string) => void,
  env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const json = argv.includes('--json');
  try {
    if (argv.some(arg => arg === '--help' || arg === '-h')) { out(AGENTS_BUS_UNIFIED_HELP); return 0; }
    const p = parse(argv);
    const one = (flag: string): string | undefined => p.values.get(flag)?.[0];
    const root = one('--root');
    if (root !== undefined && (!isAbsolute(root) || root.includes('\0'))) throw new UsageError('--root must be an absolute path.');
    const options: UnifiedBusOptions = root ? { root } : {};
    const self = env['PHM_AGENT_ID'] || undefined;
    const actor = (flag: string): string => {
      const value = one(flag) ?? self;
      if (!value) throw new UsageError(`${flag} is required when PHM_AGENT_ID is not set.`);
      return value;
    };
    const required = (flag: string): string => {
      const value = one(flag);
      if (value === undefined) throw new UsageError(`${flag} is required.`);
      return value;
    };
    const wake = p.bools.has('--wake') ? true : p.bools.has('--no-wake') ? false : undefined;
    const send = {
      priority: one('--priority') as BusPriority | undefined, ttl: integer(one('--ttl'), '--ttl'), id: one('--id'), wake,
    };
    // Read-side --priority is an enum like --frame/--status: a bad band is a
    // usage error here and an 'invalid' result inside the core read.
    const priorityArg = (): BusPriority | undefined => {
      const value = one('--priority');
      if (value !== undefined && !(BUS_PRIORITIES as readonly string[]).includes(value)) {
        throw new UsageError('--priority must be P0, P1, P2 or P3.');
      }
      return value as BusPriority | undefined;
    };
    // Read-side --kind on inbox is the delivery-kind enum: a bad value is a
    // usage error here and an 'invalid' result inside the core read.
    const kindArg = (): InboxKind | undefined => {
      const value = one('--kind');
      if (value !== undefined && !(INBOX_KINDS as readonly string[]).includes(value)) {
        throw new UsageError('--kind must be dm, channel, handoff or legacy.');
      }
      return value as InboxKind | undefined;
    };
    // Read-side --result is the work.result outcome enum the work feed's
    // --result filter validates: a bad value is a usage error here and an
    // 'invalid' result inside the core read.
    const resultArg = (): WorkResultOutcome | undefined => {
      const value = one('--result');
      if (value !== undefined && !(WORK_RESULT_OUTCOMES as readonly string[]).includes(value)) {
        throw new UsageError(`--result must be one of ${WORK_RESULT_OUTCOMES.join(', ')}.`);
      }
      return value as WorkResultOutcome | undefined;
    };
    // Read-side --key is the v2 claim-key grammar `parseClaimKey` owns —
    // wider than the printable-label bound a `path:` glob needs (it may run
    // to 256 chars and carry spaces): a bad value is a usage error here and
    // an 'invalid' result inside the core read.
    const keyArg = (): string | undefined => {
      const value = one('--key');
      if (value !== undefined && parseClaimKey(value) === undefined) {
        throw new UsageError('--key must be a v2 claim key (repo:, path:, queue: or pr:).');
      }
      return value;
    };
    // Send-side --kind on dm, post and channel post is the v2 body-kind enum:
    // a bad value is a usage error here and an 'invalid' result inside the
    // core send, the same split the read-side enum keeps.
    const bodyKindArg = (): 'note' | 'context' | undefined => {
      const value = one('--kind');
      if (value !== undefined && value !== 'note' && value !== 'context') {
        throw new UsageError('--kind must be note or context.');
      }
      return value as 'note' | 'context' | undefined;
    };
    // Read-side --origin on claim list is the claim-origin enum: a bad
    // value is a usage error here and an 'invalid' result inside the core read.
    const originArg = (): CoordinationOrigin | undefined => {
      const value = one('--origin');
      if (value !== undefined && !(COORDINATION_ORIGINS as readonly string[]).includes(value)) {
        throw new UsageError('--origin must be resource, message, team or board.');
      }
      return value as CoordinationOrigin | undefined;
    };
    // Read-side --reason on dead-letters is the classified failure enum the
    // status probe tallies: a bad value is a usage error here and an
    // 'invalid' result inside the core read.
    const reasonArg = (): BusDeadLetterReason | undefined => {
      const value = one('--reason');
      if (value !== undefined && !(BUS_DEAD_LETTER_REASONS as readonly string[]).includes(value)) {
        throw new UsageError(`--reason must be one of ${BUS_DEAD_LETTER_REASONS.join(', ')}.`);
      }
      return value as BusDeadLetterReason | undefined;
    };
    // Read-side --referent on wakes is the referent-resolution enum the core
    // read validates: a bad value is a usage error here and an 'invalid'
    // result inside the core read.
    const referentArg = (): WakeReferentState | undefined => {
      const value = one('--referent');
      if (value !== undefined && !(WAKE_REFERENT_STATES as readonly string[]).includes(value)) {
        throw new UsageError(`--referent must be one of ${WAKE_REFERENT_STATES.join(', ')}.`);
      }
      return value as WakeReferentState | undefined;
    };
    // Read-side --since takes the phm messages grammar — 15m, 2h, 1d, epoch
    // ms or an ISO time — resolved to epoch ms; anything else is a usage
    // error here and an 'invalid' result inside the core read.
    const sinceArg = (): number | undefined => {
      const raw = one('--since');
      if (raw === undefined) return undefined;
      const ms = parseSince(raw);
      if (ms === null) throw new UsageError('--since takes 15m, 2h, 1d, epoch ms or an ISO time.');
      return ms;
    };
    // --before is the exclusive upper bound on the same updatedAt field
    // --since bounds inclusively below — the feed's [since, before) window
    // and its older-page bound past the newest-first --limit cap.
    const beforeArg = (): number | undefined => {
      const raw = one('--before');
      if (raw === undefined) return undefined;
      const ms = parseSince(raw);
      if (ms === null) throw new UsageError('--before takes 15m, 2h, 1d, epoch ms or an ISO time.');
      return ms;
    };
    const [verb, sub, arg, ...extra] = p.positionals;
    const finish = (result: { status: string; reason?: string }, human: string): number => {
      const ok = !('reason' in result) || result.reason === undefined;
      out(json ? JSON.stringify(result) : ok ? human : `${result.status}: ${result.reason}`);
      return ok ? 0 : 1;
    };
    const noExtra = (count: number): void => {
      if (p.positionals.length > count) throw new UsageError('Unexpected operand.');
    };

    if (verb === 'status') {
      noExtra(1);
      const frame = one('--frame');
      if (frame !== undefined && !(BUS_CLIS as readonly string[]).includes(frame)) throw new UsageError(`--frame must be one of ${BUS_CLIS.join(', ')}.`);
      const result = await readUnifiedBusStatusWithChannelHealth(options);
      const unknown = 'unknown';
      const statusLines = [
        `store ${result.store.source} retained=${result.store.retainedCount ?? unknown}/${result.store.maxMessages} ` +
          `bytes=${result.store.retainedBytes ?? unknown}/${result.store.maxBytes} ` +
          `live=${result.store.liveCount ?? unknown} expired=${result.store.expiredCount ?? unknown} ` +
          `skipped=${result.store.skipped ?? unknown}`,
        `registry ${result.registry.source} identities=${result.registry.identities ?? unknown} channels=${result.registry.channels ?? unknown}`,
        `wakes ${result.wakes.state} hints=${result.wakes.hints ?? unknown} skipped=${result.wakes.skipped ?? unknown} truncated=${result.wakes.truncated ?? unknown}`,
        `hoplog ${result.hoplog.state} bytes=${result.hoplog.bytes ?? unknown} ` +
          `hops=${result.hoplog.hops ?? unknown} skipped=${result.hoplog.skippedRows ?? unknown} ` +
          `truncated=${result.hoplog.truncated ?? unknown}`,
        `coordination ${result.coordination.source} liveClaims=${result.coordination.liveClaims ?? unknown} statuses=${result.coordination.statuses ?? unknown}`,
        `workClaims ${result.workClaims.source} claims=${result.workClaims.claims ?? unknown} ` +
          `live=${result.workClaims.live ?? unknown} completed=${result.workClaims.completed ?? unknown} ` +
          `expired=${result.workClaims.expired ?? unknown}`,
        `claimDrift ${result.claimDrift.state} matched=${result.claimDrift.matched ?? unknown} ` +
          `busOnly=${result.claimDrift.busOnly ?? unknown} coordOnly=${result.claimDrift.coordOnly ?? unknown} ` +
          `ownerMismatch=${result.claimDrift.ownerMismatch ?? unknown}`,
        `feed ${result.feed.status}${result.feed.reason === undefined ? '' : `:${result.feed.reason}`} ` +
          `jobs=${result.feed.jobs ?? unknown} skipped=${result.feed.skipped ?? unknown}` +
          `${result.feed.receipt === undefined ? '' : ` receipt=${result.feed.receipt}`}`,
        `conversations ${result.conversations.source} threads=${result.conversations.threads ?? unknown} ` +
          `waiting=${result.conversations.waiting ?? unknown} blocked=${result.conversations.blocked ?? unknown} ` +
          `skipped=${result.conversations.skipped ?? unknown}`,
        `mailbox ${result.mailbox.source} pending=${result.mailbox.pending ?? unknown}`,
        `ownerChat ${result.ownerChat.source} receipts=${result.ownerChat.receipts ?? unknown}`,
        `board ${result.board.source} threads=${result.board.threads ?? unknown} ` +
          `tasks=${result.board.tasks ?? unknown} pending=${result.board.pendingDeliveries ?? unknown} ` +
          `claims=${result.board.claims ?? unknown}`,
        `seats ${result.seats.source} seats=${result.seats.seats ?? unknown} ` +
          `states=${result.seats.states ?? unknown} handoffs=${result.seats.handoffs ?? unknown} ` +
          `notices=${result.seats.notices ?? unknown}`,
        `peerDispatch ${result.peerDispatch.source} receipts=${result.peerDispatch.receipts ?? unknown} ` +
          `unpublished=${result.peerDispatch.unpublished ?? unknown}`,
        `peerLedger ${result.peerLedger.source} liveRows=${result.peerLedger.liveRows ?? unknown}`,
        `peerBindings ${result.peerBindings.source} peers=${result.peerBindings.peers ?? unknown} ` +
          `active=${result.peerBindings.active ?? unknown}`,
        `peerDispatchPolicy ${result.peerDispatchPolicy.source} peers=${result.peerDispatchPolicy.peers ?? unknown} ` +
          `repositories=${result.peerDispatchPolicy.repositories ?? unknown}`,
        `peerInbox ${result.peerInbox.source} pending=${result.peerInbox.pending ?? unknown} ` +
          `skipped=${result.peerInbox.skipped ?? unknown} ` +
          `truncated=${result.peerInbox.truncated ?? unknown}`,
        `deadLetters ${result.deadLetters.source} pending=${result.deadLetters.pending ?? unknown} ` +
          `exhausted=${result.deadLetters.reasons?.exhausted ?? unknown} ` +
          `expired=${result.deadLetters.reasons?.expired ?? unknown} ` +
          `noRoute=${result.deadLetters.reasons?.noRoute ?? unknown} ` +
          `other=${result.deadLetters.reasons?.other ?? unknown} ` +
          `skipped=${result.deadLetters.skipped ?? unknown} ` +
          `truncated=${result.deadLetters.truncated ?? unknown}`,
        `workerHandoffs ${result.workerHandoffs.source} pending=${result.workerHandoffs.pending ?? unknown} ` +
          `answered=${result.workerHandoffs.answered ?? unknown} ` +
          `skipped=${result.workerHandoffs.skipped ?? unknown} ` +
          `truncated=${result.workerHandoffs.truncated ?? unknown}`,
        `contextReplies ${result.contextReplies.source} pending=${result.contextReplies.pending ?? unknown} ` +
          `expired=${result.contextReplies.expired ?? unknown} ` +
          `corrupt=${result.contextReplies.corrupt ?? unknown} ` +
          `truncated=${result.contextReplies.truncated ?? unknown}`,
        `sessionHandoffs ${result.sessionHandoffs.source} journals=${result.sessionHandoffs.journals ?? unknown} ` +
          `open=${result.sessionHandoffs.open ?? unknown} ` +
          `awaitingFailover=${result.sessionHandoffs.awaitingFailover ?? unknown} ` +
          `unreadable=${result.sessionHandoffs.unreadable ?? unknown} ` +
          `truncated=${result.sessionHandoffs.truncated ?? unknown}`,
        `fleetCoordination ${result.fleetCoordination.source} messages=${result.fleetCoordination.messages ?? unknown} ` +
          `proposals=${result.fleetCoordination.proposals ?? unknown} returns=${result.fleetCoordination.returns ?? unknown}`,
        `orgOutbox ${result.orgOutbox.source} pending=${result.orgOutbox.pending ?? unknown}`,
        `forum ${result.forum.source} posts=${result.forum.posts ?? unknown} ` +
          `threads=${result.forum.threads ?? unknown} channels=${result.forum.channels ?? unknown} ` +
          `wakes=${result.forum.wakes ?? unknown}`,
        `subagents ${result.subagents.source} records=${result.subagents.records ?? unknown} ` +
          `unsettled=${result.subagents.unsettled ?? unknown} ` +
          `unreadable=${result.subagents.unreadable ?? unknown} ` +
          `truncated=${result.subagents.truncated ?? unknown}`,
        `trail ${result.trail.source} claims=${result.trail.claims ?? unknown} ` +
          `live=${result.trail.live ?? unknown} expired=${result.trail.expired ?? unknown} ` +
          `unreadable=${result.trail.unreadable ?? unknown} ` +
          `truncated=${result.trail.truncated ?? unknown}`,
        `busMirror ${result.busMirror.state} pending=${result.busMirror.pending ?? unknown} ` +
          `stale=${result.busMirror.stale ?? unknown} ` +
          `cursor=${result.busMirror.cursor ?? unknown}` +
          `${result.busMirror.pendingSince === null ? '' : ` since=${result.busMirror.pendingSince}`}` +
          `${result.busMirror.omitted === null ? '' : ` omitted=${result.busMirror.omitted}`}` +
          `${result.busMirror.windowed === null ? '' : ` windowed=${result.busMirror.windowed}`}`,
        `inboundMirror ownerThread=${result.inboundMirror.ownerThread.source} ` +
          `pending=${result.inboundMirror.ownerThread.pending ?? unknown} ` +
          `live=${result.inboundMirror.ownerThread.live ?? unknown} ` +
          `channelReceipts=${result.inboundMirror.channelReceipts.source} ` +
          `pending=${result.inboundMirror.channelReceipts.pending ?? unknown} ` +
          `retryable=${result.inboundMirror.channelReceipts.retryable ?? unknown}`,
        `channels ${result.channels.adapters === null ? 'unavailable' : result.channels.adapters.map(a =>
          `${a.id}=${a.adapterRegistered ? (a.healthy === 'unknown' ? 'unknown' : a.healthy ? 'ok' : 'down') : 'no-adapter'}`).join(' ')}`,
        // The async read always sets channelHealth and agentSessions;
        // the guards keep a hand-built probe result from printing an
        // invented verdict.
        ...(result.channelHealth === undefined ? [] : [
          `channelHealth ${result.channelHealth.channels === null ? 'unavailable' :
            result.channelHealth.channels.map(c => `${c.channel}=${c.state}`).join(' ')}`,
        ]),
        ...(result.agentSessions === undefined ? [] : [
          `agentSessions ${result.agentSessions.source === 'unavailable' ? 'unavailable' :
            `${result.agentSessions.source} sessions=${result.agentSessions.sessions ?? unknown} ` +
            `rescheduling=${result.agentSessions.rescheduling ?? unknown} ` +
            `degraded=${result.agentSessions.degraded ?? unknown}`}`,
        ]),
        // The async read always sets commsAgent; the guard keeps a
        // hand-built probe result from printing an invented verdict.
        ...(result.commsAgent === undefined ? [] : [
          `commsAgent ${result.commsAgent.source === 'unavailable' ? 'unavailable' :
            `${result.commsAgent.source} inbox=${result.commsAgent.inbox ?? unknown} ` +
            `drafts=${result.commsAgent.drafts ?? unknown} ` +
            `sends=${result.commsAgent.sendsLogged ?? unknown} ` +
            `notices=${result.commsAgent.ownerNotices ?? unknown} ` +
            `archived=${result.commsAgent.archived ?? unknown} ` +
            `lastRun=${result.commsAgent.lastRun.source}` +
            `${result.commsAgent.lastRun.run === null ? '' : ` at=${result.commsAgent.lastRun.run.at}`}` +
            ` approvals=${result.commsAgent.standingApprovals === null ? unknown :
              `${result.commsAgent.standingApprovals.accepted ? 'accepted' : 'refused'}:` +
              `${result.commsAgent.standingApprovals.reason}`}` +
            ` skippedDrafts=${result.commsAgent.skipped.drafts ?? unknown} ` +
            `skippedSends=${result.commsAgent.skipped.sendLog ?? unknown} ` +
            `skippedRuns=${result.commsAgent.skipped.runJournal ?? unknown} ` +
            `skippedNotices=${result.commsAgent.skipped.ownerNotices ?? unknown} ` +
            `skippedArchive=${result.commsAgent.skipped.archive ?? unknown}`}`,
        ]),
        `sendGate ${result.sendGate.state} kill=${result.sendGate.kill.state}:${result.sendGate.kill.reason} ` +
          `pause=${result.sendGate.pause.state}` +
          `${result.sendGate.pause.reason === null ? '' : `:${result.sendGate.pause.reason}`}` +
          `${result.sendGate.pause.since === null ? '' : ` since=${result.sendGate.pause.since}`}`,
        `as-of=${result.asOf}`,
      ];
      const framed = frame === undefined ? undefined : frameBusStatus(frame as BusCli, statusLines);
      out(json ? JSON.stringify(framed === undefined ? result : { ...result, framed })
        : framed ?? statusLines.join('\n'));
      return 0;
    }
    if (verb === 'adapters') {
      noExtra(1);
      const adapters = listBusCliAdapters();
      out(json ? JSON.stringify({ adapters }) : adapters.map(a =>
        `${a.cli.padEnd(7)} providers=${a.providers.join(',')} engine=${a.engine?.entry ?? 'session'}  ${a.note}`).join('\n'));
      return 0;
    }
    if (verb === 'id' && sub === 'list') {
      noExtra(2);
      const frame = one('--frame');
      if (frame !== undefined && !(BUS_CLIS as readonly string[]).includes(frame)) throw new UsageError(`--frame must be one of ${BUS_CLIS.join(', ')}.`);
      const providerArg = one('--provider');
      if (providerArg !== undefined && !providerSchema.safeParse(providerArg).success) {
        throw new UsageError(`--provider must be one of ${PROVIDERS.join(', ')}.`);
      }
      const provider = providerArg as BusProvider | undefined;
      const cliArg = one('--cli');
      if (cliArg !== undefined && !(BUS_CLIS as readonly string[]).includes(cliArg)) {
        throw new UsageError(`--cli must be one of ${BUS_CLIS.join(', ')}.`);
      }
      const cli = cliArg as BusCli | undefined;
      // --contains takes the same bounded busReadContains text every bus
      // read's --contains applies: a value it rejects answers invalid
      // before the registry is read, the normalized needle narrowing each
      // roster section by the names it carries.
      const contains = busReadContains(one('--contains'));
      if (contains === null) return finish({ status: 'invalid', reason: 'Invalid contains filter.' }, '');
      const read = readAgentRegistry(options);
      if (read.status !== 'ok') return finish(read, '');
      const roster = await seatParticipants();
      // --provider narrows identities and seat participants alike (both carry
      // a provider); --cli narrows only identities — a seat participant has
      // no cli to match, so it stays as unfiltered context like the channels
      // the roster always lists. Both compose conjunctively on identities.
      // --contains narrows every section by the names it carries — an
      // identity's labels and display name, a participant's participantId
      // and displayName, a channel's name — composing conjunctively with
      // the enum filters.
      const identities = read.registry.identities
        .filter(identity => (provider === undefined || agentIdentityRunsOnProvider(identity, provider)) &&
          (cli === undefined || agentIdentityRunsOnCli(identity, cli)) &&
          (contains === undefined || agentIdentityContainsMatch(identity, contains)));
      const participants = (provider === undefined ? roster
        : roster.filter(participant => participant.provider === provider))
        .filter(participant => contains === undefined || agentParticipantContainsMatch(participant, contains));
      const channels = contains === undefined ? read.registry.channels
        : read.registry.channels.filter(channel => channel.name.includes(contains));
      const lines = [
        ...identities.map(i => `${i.handle.padEnd(16)} ${i.id}  runtimes=${i.runtimes.map(r => `${r.cli}/${r.provider}${r.model ? `/${r.model}` : ''}`).join(',') || '-'}${i.aliases.length ? `  aliases=${i.aliases.join(',')}` : ''}`),
        ...participants.map(p => `${p.participantId.padEnd(16)} ${p.provider}  seat=${p.status}`),
      ];
      const payload = { status: 'ok', identities, channels, participants,
        ...(provider === undefined ? {} : { provider }), ...(cli === undefined ? {} : { cli }),
        ...(contains === undefined ? {} : { contains }) };
      const filters = [provider === undefined ? '' : ` provider ${provider}`, cli === undefined ? '' : ` cli ${cli}`,
        contains === undefined ? '' : ` contains ${contains}`].join('');
      const shown = lines.length ? lines : [filters === '' ? 'No identities registered.' : `No agents on${filters}.`];
      const framed = frame === undefined ? undefined : frameBusIdentities(frame as BusCli, shown);
      out(json ? JSON.stringify(framed === undefined ? payload : { ...payload, framed })
        : framed ?? shown.join('\n'));
      return 0;
    }
    if (verb === 'id' && sub === 'register') {
      noExtra(3);
      const cli = one('--cli');
      if (cli !== undefined && !(BUS_CLIS as readonly string[]).includes(cli)) throw new UsageError(`--cli must be one of ${BUS_CLIS.join(', ')}.`);
      const aliases = p.values.get('--alias') ?? [];
      const displayName = one('--display');
      const handle = arg ?? self;
      if (!handle) throw new UsageError('A handle or PHM_AGENT_ID is required.');
      const runtime = cli !== undefined || one('--model') !== undefined || one('--provider') !== undefined || detectBusCli(env) !== null;
      const result = runtime
        ? attachBusCliSession({ handle, cli: cli as BusCli | undefined, provider: one('--provider') as BusProvider | undefined,
          model: one('--model'), aliases, displayName }, env, options)
        : registerAgentIdentity({ handle, aliases, displayName }, options);
      return finish(result, 'identity' in result ? `${result.status}: ${result.identity.handle} ${result.identity.id}` : '');
    }
    if (verb === 'id' && sub === 'show') {
      noExtra(3);
      const frame = one('--frame');
      if (frame !== undefined && !(BUS_CLIS as readonly string[]).includes(frame)) throw new UsageError(`--frame must be one of ${BUS_CLIS.join(', ')}.`);
      const result = busAgentView(arg, env, options);
      if (result.status !== 'ok') return finish(result, '');
      const runtimes = result.identity.runtimes
        .map(r => `${r.cli}/${r.provider}${r.model ? `/${r.model}` : ''}`).join(',') || '-';
      // displayName is stored text: control characters flatten before it reaches a line.
      // eslint-disable-next-line no-control-regex
      const display = result.identity.displayName.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim();
      const lines = [
        `${result.identity.handle} ${result.identity.id} ${result.address}` +
          (result.self ? ` cli=${result.cli ?? '-'}` : ''),
        `  display=${display === '' ? '-' : display} created=${new Date(result.identity.createdAt).toISOString()}`,
        `  runtimes=${runtimes}`,
        ...(result.identity.aliases.length ? [`  aliases=${result.identity.aliases.join(',')}`] : []),
        `  channels=${result.channels.join(',') || '-'}`,
      ];
      const framed = frame === undefined ? undefined : frameBusIdentities(frame as BusCli, lines);
      out(json ? JSON.stringify(framed === undefined ? result : { ...result, framed })
        : framed ?? lines.join('\n'));
      return 0;
    }
    if (verb === 'dm') {
      noExtra(1);
      const result = await sendDirectMessage({ ...send, from: actor('--from'), to: required('--to'), text: required('--text'),
        kind: bodyKindArg(), thread: one('--thread'), refs: p.values.get('--ref'), replyTo: one('--reply-to') }, options);
      return finish(result, 'id' in result ? `${result.status}: ${result.id} -> ${result.to} (wake ${result.wake})` : '');
    }
    if (verb === 'post') {
      noExtra(1);
      const result = await postLabelMessage({ ...send, from: actor('--from'), to: required('--to'), text: required('--text'),
        kind: bodyKindArg(), thread: one('--thread'), refs: p.values.get('--ref'),
        replyTo: one('--reply-to') }, options);
      return finish(result, 'id' in result ? `${result.status}: ${result.id} -> ${result.to} (wake ${result.wake})` : '');
    }
    if (verb === 'channel' && sub === 'list') {
      noExtra(2);
      const frame = one('--frame');
      if (frame !== undefined && !(BUS_CLIS as readonly string[]).includes(frame)) throw new UsageError(`--frame must be one of ${BUS_CLIS.join(', ')}.`);
      const result = listBusChannels(one('--agent'), options, one('--contains'));
      if (result.status !== 'ok') return finish(result, '');
      const lines = [
        ...result.channels.map(c => `#${c.name}  members=${c.members.join(',') || '-'}  createdBy=${c.createdBy}  createdAt=${new Date(c.createdAt).toISOString()}`),
        `channels=${result.channels.length} source=${result.source}${result.agent === null ? '' : ` agent=${result.agent}`}${result.contains === undefined ? '' : ` contains=${result.contains}`}`,
      ];
      const framed = frame === undefined ? undefined : frameBusChannelList(frame as BusCli, lines);
      out(json ? JSON.stringify(framed === undefined ? result : { ...result, framed })
        : framed ?? lines.join('\n'));
      return 0;
    }
    if (verb === 'channel' && arg !== undefined && extra.length === 0) {
      if (sub === 'create') {
        const result = createAgentChannel({ name: arg, createdBy: actor('--from'), members: p.values.get('--member') ?? [] }, options);
        return finish(result, 'channel' in result ? `${result.status}: #${result.channel.name} ${result.channel.members.join(',')}` : '');
      }
      if (sub === 'join' || sub === 'leave') {
        const result = (sub === 'join' ? joinAgentChannel : leaveAgentChannel)(arg, actor('--agent'), options);
        return finish(result, 'channel' in result ? `${result.status}: #${result.channel.name} ${result.channel.members.join(',')}` : '');
      }
      if (sub === 'post') {
        const result = await postChannelMessage({ ...send, from: actor('--from'), channel: arg, topic: one('--topic'),
          text: required('--text'), kind: bodyKindArg(), thread: one('--thread'), refs: p.values.get('--ref'),
          replyTo: one('--reply-to') }, options);
        return finish(result, 'id' in result ? `${result.status}: ${result.id} -> ${result.to} (wake ${result.wake})` : '');
      }
      if (sub === 'read') {
        const frame = one('--frame');
        if (frame !== undefined && !(BUS_CLIS as readonly string[]).includes(frame)) throw new UsageError(`--frame must be one of ${BUS_CLIS.join(', ')}.`);
        const claimKey = one('--key');
        if (claimKey !== undefined && parseClaimKey(claimKey) === undefined) {
          throw new UsageError('--key must be a v2 claim key (repo:, path:, queue: or pr:).');
        }
        // --repo takes the same owner/name slug grammar inbox's --repo
        // applies: a bad slug is a usage error here and an 'invalid'
        // result inside the core read.
        const repoRaw = one('--repo');
        const repo = repoRaw === undefined ? undefined : busWorkFeedRepoKey(repoRaw);
        if (repoRaw !== undefined && repo === undefined) {
          throw new UsageError('--repo must be an owner/name repo slug.');
        }
        const result = readAgentChannel(arg, { topic: one('--topic'), from: one('--from'), excludeFrom: one('--exclude-from'),
          with: one('--with'),
          thread: one('--thread'), priority: priorityArg(), job: one('--job'), since: sinceArg(), before: beforeArg(),
          contains: one('--contains'), inReplyTo: one('--in-reply-to'), id: one('--id'), bodyKind: one('--body-kind'),
          result: resultArg(), key: claimKey, ...(repo === undefined ? {} : { repo }),
          matched: p.bools.has('--matched'),
          after: integer(one('--after'), '--after'), limit: integer(one('--limit'), '--limit') }, options);
        if (result.status !== 'ok') return finish(result, '');
        // --matched scans the whole store, so the core nextCursor is the store's
        // end — resuming there would skip unshown matches. The honest resume
        // point is the newest shown row's cursor (the same rule inbox applies).
        const nextCursor = busPageResumeCursor(result);
        const shown = { ...result, nextCursor };
        if (frame) { out(json ? JSON.stringify({ ...shown, framed: frameBusChannelRead(frame as BusCli, shown.channel, result.messages) }) : frameBusChannelRead(frame as BusCli, shown.channel, result.messages)); return 0; }
        out(json ? JSON.stringify(shown) : [
          ...shown.messages.map(m => `${m.cursor} ${m.priority} #${shown.channel}:${m.topic} ${m.envelope.id} from ${m.fromAgent ?? m.envelope.from}` +
            (m.held === undefined ? '' : ` held=${m.held === null ? 'unknown' : m.held ? 'yes' : 'no'}` +
              (m.holder ? ` holder=${m.holder}` : '')) +
            (m.job === undefined ? '' : ` ${busInboxJobMarker(m.job)}`)),
          ...(result.matched === undefined ? [] : [`matched ${result.matched} shown ${shown.messages.length} omitted ${result.omitted ?? 0}`]),
          ...((result.skipped ?? 0) > 0 ? [`Skipped ${result.skipped} damaged bus record${result.skipped === 1 ? '' : 's'}.`] : []),
          `nextCursor ${nextCursor}`,
        ].join('\n'));
        return 0;
      }
      if (sub === 'heartbeat') {
        const state = one('--state');
        if (state !== 'online' && state !== 'offline') {
          throw new UsageError('--state must be online or offline.');
        }
        const result = await postChannelHeartbeat({ from: actor('--from'), channel: arg, topic: one('--topic'),
          state, id: one('--id') }, options);
        return finish(result, 'id' in result ? `${result.status}: ${result.id} -> ${result.to} (wake ${result.wake})` : '');
      }
      if (sub === 'presence') {
        // --member is MULTI for `channel create`; a repeated flag here would
        // silently keep only the first ref, so the read refuses it outright.
        const members = p.values.get('--member');
        if (members !== undefined && members.length > 1) throw new UsageError('Duplicate --member.');
        const frame = one('--frame');
        if (frame !== undefined && !(BUS_CLIS as readonly string[]).includes(frame)) throw new UsageError(`--frame must be one of ${BUS_CLIS.join(', ')}.`);
        const result = readAgentChannelPresence(arg, { topic: one('--topic'), member: members?.[0] }, options);
        if (result.status !== 'ok') return finish(result, '');
        const lines = [
          ...result.topics.map(t => `#${result.channel}:${t.topic}  online=${t.members.map(m => `${m.member}${m.memberAgent === null ? '' : `(${m.memberAgent})`}`).join(',') || '-'}`),
          `topics=${result.topics.length}`,
          ...(result.skipped > 0 ? [`Skipped ${result.skipped} damaged bus record${result.skipped === 1 ? '' : 's'}.`] : []),
        ];
        if (frame) { out(json ? JSON.stringify({ ...result, framed: frameBusChannelPresence(frame as BusCli, lines) }) : frameBusChannelPresence(frame as BusCli, lines)); return 0; }
        out(json ? JSON.stringify(result) : lines.join('\n'));
        return 0;
      }
    }
    if (verb === 'handoff') {
      noExtra(1);
      const result = await sendHandoff({ ...send, from: actor('--from'), to: required('--to'), taskId: required('--task'),
        prompt: required('--prompt') }, options);
      return finish(result, 'id' in result ? `${result.status}: ${result.id} -> ${result.to} (wake ${result.wake})` : '');
    }
    if (verb === 'wake') {
      noExtra(1);
      if (p.bools.has('--wake') || p.bools.has('--no-wake')) {
        throw new UsageError('wake always records its hint; --wake and --no-wake do not apply.');
      }
      const result = await sendWakeRequest({ ...send, from: actor('--from'), to: required('--to'),
        reason: required('--reason'), jobId: one('--job') }, options);
      return finish(result, 'id' in result ? `${result.status}: ${result.id} -> ${result.to} (wake ${result.wake})` : '');
    }
    if (verb === 'send') {
      noExtra(1);
      const provider = one('--provider');
      if (provider === undefined || !(BUS_SEND_PROVIDERS as readonly string[]).includes(provider)) {
        throw new UsageError(`--provider must be one of ${BUS_SEND_PROVIDERS.join(', ')}.`);
      }
      const result = await sendBusProviderMessage({
        provider, to: required('--to'), text: required('--text'),
        thread: one('--thread'), task: one('--task'), org: one('--org'), session: one('--session'),
      });
      out(json ? JSON.stringify(result) : `${result.status}: ${result.reason}`);
      return result.status === 'sent' ? 0 : result.status === 'invalid' ? 2 : 1;
    }
    if (verb === 'inbox') {
      noExtra(2);
      const frame = one('--frame');
      if (frame !== undefined && !(BUS_CLIS as readonly string[]).includes(frame)) throw new UsageError(`--frame must be one of ${BUS_CLIS.join(', ')}.`);
      const agent = sub ?? self;
      if (!agent) throw new UsageError('An agent or PHM_AGENT_ID is required.');
      // --repo takes the same owner/name slug grammar work feed's --repo
      // applies: a bad slug is a usage error here and an 'invalid' result
      // inside the core read.
      const repoRaw = one('--repo');
      const repo = repoRaw === undefined ? undefined : busWorkFeedRepoKey(repoRaw);
      if (repoRaw !== undefined && repo === undefined) {
        throw new UsageError('--repo must be an owner/name repo slug.');
      }
      const page = readAgentInbox(agent, { after: integer(one('--after'), '--after'), limit: integer(one('--limit'), '--limit'),
        thread: one('--thread'), from: one('--from'), excludeFrom: one('--exclude-from'), with: one('--with'), priority: priorityArg(),
        kind: kindArg(), job: one('--job'), since: sinceArg(), before: beforeArg(), channel: one('--channel'),
        topic: one('--topic'),
        contains: one('--contains'), inReplyTo: one('--in-reply-to'), id: one('--id'), bodyKind: one('--body-kind'),
        result: resultArg(), key: keyArg(),
        ...(repo === undefined ? {} : { repo }),
        matched: p.bools.has('--matched') }, options);
      if (page.status !== 'ok') return finish(page, '');
      // --matched scans the whole store, so the core nextCursor is the store's
      // end — resuming there would skip unshown matches. The honest resume
      // point is the newest shown row's cursor: every unshown match sits
      // beyond it and every shown one at or before it (the same rule the
      // work mine inbox section applies).
      const nextCursor = busPageResumeCursor(page);
      const shown = { ...page, nextCursor };
      if (frame) { out(json ? JSON.stringify({ ...shown, framed: frameBusInbox(frame as BusCli, page.messages) }) : frameBusInbox(frame as BusCli, page.messages)); return 0; }
      out(json ? JSON.stringify(shown) : [
        ...shown.messages.map(m => `${m.cursor} ${m.priority} ${m.kind === 'channel' ? `#${m.channel}` : m.kind} ${m.envelope.id} from ${m.fromAgent ?? m.envelope.from}` +
          (m.held === undefined ? '' : ` held=${m.held === null ? 'unknown' : m.held ? 'yes' : 'no'}` +
            (m.holder ? ` holder=${m.holder}` : '')) +
          (m.job === undefined ? '' : ` ${busInboxJobMarker(m.job)}`)),
        ...(page.matched === undefined ? [] : [`matched ${page.matched} shown ${shown.messages.length} omitted ${page.omitted ?? 0}`]),
        ...((page.skipped ?? 0) > 0 ? [`Skipped ${page.skipped} damaged bus record${page.skipped === 1 ? '' : 's'}.`] : []),
        `nextCursor ${nextCursor}`,
      ].join('\n'));
      return 0;
    }
    if (verb === 'follow') {
      noExtra(2);
      if (!json) throw new UsageError('follow streams JSONL records; pass --json.');
      const agent = sub ?? self;
      if (!agent) throw new UsageError('An agent or PHM_AGENT_ID is required.');
      const durationMs = integer(one('--duration-ms'), '--duration-ms');
      if (durationMs === undefined) throw new UsageError('--duration-ms is required.');
      const untilReply = p.bools.has('--until-reply');
      const inReplyTo = one('--in-reply-to');
      if (untilReply && inReplyTo === undefined) {
        throw new UsageError('--until-reply requires --in-reply-to.');
      }
      // --repo takes the same owner/name slug grammar work feed's --repo
      // applies: a bad slug is a usage error here and an 'invalid' request
      // inside the follower.
      const repoRaw = one('--repo');
      const repo = repoRaw === undefined ? undefined : busWorkFeedRepoKey(repoRaw);
      if (repoRaw !== undefined && repo === undefined) {
        throw new UsageError('--repo must be an owner/name repo slug.');
      }
      const request: AgentBusFollowRequest = {
        agent, after: integer(one('--after'), '--after'), durationMs, intervalMs: integer(one('--interval-ms'), '--interval-ms'),
        thread: one('--thread'), from: one('--from'), excludeFrom: one('--exclude-from'), with: one('--with'),
        priority: priorityArg(), kind: kindArg(), job: one('--job'), since: sinceArg(), before: beforeArg(),
        channel: one('--channel'), topic: one('--topic'), contains: one('--contains'), inReplyTo, id: one('--id'),
        bodyKind: one('--body-kind'), result: resultArg(), key: keyArg(),
        ...(repo === undefined ? {} : { repo }),
        ...(untilReply ? { untilReply: true } : {}),
      };
      const frame = one('--frame');
      if (frame !== undefined && !(BUS_CLIS as readonly string[]).includes(frame)) {
        throw new UsageError(`--frame must be one of ${BUS_CLIS.join(', ')}.`);
      }
      const controller = new AbortController();
      const stop = (): void => controller.abort();
      process.on('SIGINT', stop); process.on('SIGTERM', stop);
      try {
        const emit = async (record: AgentBusFollowRecord): Promise<void> => {
          // --frame marks each message record's untrusted row under the
          // identical block the inbox read's --frame prints for it; the
          // checkpoint record carries no message and frames nothing.
          const marked = frame === undefined || record.type !== 'message' ? record
            : { ...record, framed: frameBusInbox(frame as BusCli, [record]) };
          out(JSON.stringify(sanitizePublicJson(redactFollowFields(marked))));
        };
        const result = await followAgentBus(request, options, { emit, signal: controller.signal });
        // --until-reply is the bounded wait-for-reply: 'replied' is the
        // awaited answer landing (exit 0), while 'expired' or 'cancelled'
        // closing the window without one is the wait failing (exit 1) —
        // the same exit split fleet bus-follow --until-reply and comms bus
        // watch --until-reply apply. An unflagged follow keeps its own
        // expired/cancelled exit 0.
        const clean = result.status === 'expired' || result.status === 'cancelled';
        return result.status === 'replied' || (clean && !untilReply) ? 0
          : result.status === 'invalid' ? 2 : 1;
      } finally {
        process.off('SIGINT', stop); process.off('SIGTERM', stop);
      }
    }
    if (verb === 'show') {
      noExtra(2);
      if (sub === undefined) throw new UsageError('A message id is required.');
      const frame = one('--frame');
      if (frame !== undefined && !(BUS_CLIS as readonly string[]).includes(frame)) throw new UsageError(`--frame must be one of ${BUS_CLIS.join(', ')}.`);
      const result = readBusEnvelopeById(sub, options);
      if (result.status !== 'ok') {
        if (result.status === 'not-found') {
          const skipped = (result.skipped ?? 0) > 0
            ? ` — skipped ${result.skipped} damaged bus record${result.skipped === 1 ? '' : 's'}` : '';
          out(json ? JSON.stringify(result) : `not-found: ${result.id}${skipped}`);
          return 1;
        }
        return finish(result, '');
      }
      const m = result.message;
      const lines = [
        `${m.cursor} ${m.envelope.priority} ${m.envelope.id} from ${m.fromAgent ?? m.envelope.from} -> ${m.envelope.to}`,
        `  ${busBodySummary(m.envelope.body) ?? busBodyFallbackSummary(m.envelope.body)}`,
        ...(result.held === undefined ? [] : [`  held=${result.held === null ? 'unknown' : result.held ? 'yes' : 'no'}` +
          (result.holder ? ` holder=${result.holder}` : '')]),
        ...(result.wakeHint === undefined ? [] : [`  via claim-holder wake hint ${result.id}` +
          ` to=${result.wakeHint.to} job=${result.wakeHint.jobId} status=${result.wakeHint.status}`]),
        ...(result.job === undefined ? [] : [showJobLine(result.job)]),
        ...(result.claimKeys === undefined ? [] : [`  keys=${result.claimKeys.join(',')}`]),
        ...((result.skipped ?? 0) > 0 ? [`  Skipped ${result.skipped} damaged bus record${result.skipped === 1 ? '' : 's'}.`] : []),
      ];
      const framed = frame === undefined ? undefined : frameBusShow(frame as BusCli, lines);
      out(json ? JSON.stringify(framed === undefined ? result : { ...result, framed })
        : framed ?? lines.join('\n'));
      return 0;
    }
    if (verb === 'thread') {
      noExtra(2);
      if (sub === undefined) throw new UsageError('A message id is required.');
      const frame = one('--frame');
      if (frame !== undefined && !(BUS_CLIS as readonly string[]).includes(frame)) throw new UsageError(`--frame must be one of ${BUS_CLIS.join(', ')}.`);
      const limitRaw = one('--limit');
      const limit = limitRaw === undefined ? undefined : integer(limitRaw, '--limit');
      if (limit !== undefined && (limit < 1 || limit > BUS_THREAD_READ_LIMIT_MAX)) {
        throw new UsageError(`--limit must be an integer from 1 to ${BUS_THREAD_READ_LIMIT_MAX}.`);
      }
      // --repo takes the same owner/name slug grammar work feed's --repo
      // applies: a bad slug is a usage error here and an 'invalid' result
      // inside the core read.
      const repoRaw = one('--repo');
      const repo = repoRaw === undefined ? undefined : busWorkFeedRepoKey(repoRaw);
      if (repoRaw !== undefined && repo === undefined) {
        throw new UsageError('--repo must be an owner/name repo slug.');
      }
      const result = readAgentBusThread(sub, options, {
        to: one('--to'), from: one('--from'), excludeFrom: one('--exclude-from'), with: one('--with'),
        channel: one('--channel'), topic: one('--topic'), job: one('--job'), thread: one('--thread'),
        inReplyTo: one('--in-reply-to'), bodyKind: one('--body-kind'), contains: one('--contains'),
        key: one('--key'), repo, priority: priorityArg(), since: sinceArg(), before: beforeArg(), result: resultArg(),
      }, limit);
      if (result.status !== 'ok') return finish(result, '');
      const thread = result.thread;
      const lines = threadHuman(thread, sub);
      const framed = frame === undefined ? undefined : frameBusThread(frame as BusCli, lines);
      out(json ? JSON.stringify(framed === undefined ? thread : { ...thread, framed })
        : framed ?? lines.join('\n'));
      return thread.complete && thread.rootFound ? 0 : 1;
    }
    if (verb === 'wakes') {
      noExtra(2);
      // --repo takes the same owner/name slug grammar work feed's --repo
      // applies: a bad slug is a usage error here and an 'invalid' result
      // inside the core read.
      const repoRaw = one('--repo');
      const repo = repoRaw === undefined ? undefined : busWorkFeedRepoKey(repoRaw);
      if (repoRaw !== undefined && repo === undefined) {
        throw new UsageError('--repo must be an owner/name repo slug.');
      }
      const filter = { job: one('--job'), from: one('--from'), excludeFrom: one('--exclude-from'), to: one('--to'), with: one('--with'),
        channel: one('--channel'), topic: one('--topic'), contains: one('--contains'), priority: priorityArg(), before: beforeArg(), id: one('--id'),
        thread: one('--thread'), inReplyTo: one('--in-reply-to'), bodyKind: one('--body-kind'), result: resultArg(), key: keyArg(),
        ...(repo === undefined ? {} : { repo }),
        referent: referentArg() };
      const since = sinceArg();
      let page: WakePage | AllWakesPage;
      if (p.bools.has('--all')) {
        if (sub !== undefined) throw new UsageError('wakes --all lists every wake hint and takes no agent.');
        page = readAllWakes(since, options, filter);
      } else {
        const agent = sub ?? self;
        if (!agent) throw new UsageError('An agent or PHM_AGENT_ID is required.');
        page = readAgentWakes(agent, since, options, filter);
      }
      if (page.status !== 'ok') return finish(page, '');
      const frame = one('--frame');
      if (frame !== undefined && !(BUS_CLIS as readonly string[]).includes(frame)) throw new UsageError(`--frame must be one of ${BUS_CLIS.join(', ')}.`);
      if (frame) {
        out(json ? JSON.stringify({ ...page, framed: frameBusWakes(frame as BusCli, page.wakes) })
          : frameBusWakes(frame as BusCli, page.wakes));
        return 0;
      }
      out(json ? JSON.stringify(page) : [
        ...(page.truncated ? [`${page.matched} wake hint(s) matched; the bounded queue tail is truncated — showing the newest ${page.wakes.length}`] : []),
        ...page.wakes.map(w => `${w.at} ${w.id} ${w.from} -> ${w.to}` + agentWakeClaimHolderSuffix(w) + agentWakeMessageSuffix(w)),
        ...((page.skipped ?? 0) > 0 ? [`Skipped ${page.skipped} damaged wake-queue row${page.skipped === 1 ? '' : 's'}.`] : []),
      ].join('\n') || 'No wakes.');
      return 0;
    }
    if (verb === 'hops') {
      noExtra(1);
      const frame = one('--frame');
      if (frame !== undefined && !(BUS_CLIS as readonly string[]).includes(frame)) throw new UsageError(`--frame must be one of ${BUS_CLIS.join(', ')}.`);
      const result = readAgentBusHops({ from: one('--from'), to: one('--to'),
        excludeFrom: one('--exclude-from'), with: one('--with'), id: one('--id'),
        channel: one('--channel'), topic: one('--topic'),
        limit: integer(one('--limit'), '--limit') }, options);
      if (result.status !== 'ok') {
        out(json ? JSON.stringify(result) : `${result.status}: ${result.reason}`);
        return result.status === 'invalid' ? 2 : 1;
      }
      const lines = [
        ...result.hops.map(h => `${h.id} ${h.from} -> ${h.to}` +
          (h.inputTokens === null && h.outputTokens === null ? '' :
            ` tokens=in:${h.inputTokens ?? 'unknown'} out:${h.outputTokens ?? 'unknown'}`)),
        ...(result.hops.length === 0 ? ['No hops recorded.'] : []),
        `hops=${result.returnedHops} matched=${result.matched} omitted=${result.omitted} source=${result.source} ` +
          `skipped=${result.skippedRows ?? 'unknown'} truncated=${result.truncated ?? 'unknown'} as-of=${result.asOf}`,
      ];
      const framed = frame === undefined ? undefined : frameBusHops(frame as BusCli, lines);
      out(json ? JSON.stringify(framed === undefined ? result : { ...result, framed })
        : framed ?? lines.join('\n'));
      return 0;
    }
    if (verb === 'dead-letters') {
      noExtra(1);
      const frame = one('--frame');
      if (frame !== undefined && !(BUS_CLIS as readonly string[]).includes(frame)) throw new UsageError(`--frame must be one of ${BUS_CLIS.join(', ')}.`);
      const result = readBusDeadLetters({ root: options.root,
        since: sinceArg(), before: beforeArg(), contains: one('--contains'),
        priority: priorityArg(), id: one('--id'), reason: reasonArg(),
        from: one('--from'), excludeFrom: one('--exclude-from'), to: one('--to'), with: one('--with'),
        channel: one('--channel'), topic: one('--topic'), bodyKind: one('--body-kind'),
        job: one('--job'), key: keyArg(), thread: one('--thread'), inReplyTo: one('--in-reply-to'),
        result: resultArg(), repo: one('--repo'), limit: integer(one('--limit'), '--limit') });
      if (result.status !== 'ok') {
        if (result.status === 'invalid') {
          out(json ? JSON.stringify(result) : `invalid: ${result.reason}`);
          return 2;
        }
        out(json ? JSON.stringify(result) : `${result.status}: ${result.reason}`);
        return 1;
      }
      const lines = [
        ...(result.source === 'missing' ? ['dead-letter store missing'] : []),
        ...result.letters.map(item =>
          `${item.ts} ${item.priority} ${item.id} ${item.summary}` +
          ` original=${item.originalId ?? 'unknown'} reason=${item.reasonKind}`),
        `matched=${result.matched} shown=${result.letters.length} omitted=${result.omitted}` +
          `${result.truncated ? ' truncated' : ''} source=${result.source} as-of=${result.asOf}`,
        ...(result.skipped > 0 ? [`Skipped ${result.skipped} damaged bus record${result.skipped === 1 ? '' : 's'}.`] : []),
      ];
      const framed = frame === undefined ? undefined : frameBusDeadLetters(frame as BusCli, lines);
      out(json ? JSON.stringify(framed === undefined ? result : { ...result, framed }) : framed ?? lines.join('\n'));
      return 0;
    }
    if (verb === 'work' && sub === 'feed') {
      noExtra(2);
      const status = one('--status');
      if (status !== undefined && !(WORK_STATUSES as readonly string[]).includes(status)) {
        throw new UsageError(`--status must be one of ${WORK_STATUSES.join(', ')}.`);
      }
      const labelArg = (flag: string): string | undefined => {
        const value = one(flag);
        if (value !== undefined && !/^[\x21-\x7e]{1,128}(?![\s\S])/.test(value)) {
          throw new UsageError(`${flag} must be a printable routing label of 1-128 characters.`);
        }
        return value;
      };
      const to = labelArg('--to'), withPeer = labelArg('--with'), owner = labelArg('--owner'), excludeOwner = labelArg('--exclude-owner'),
        holder = labelArg('--holder'), jobId = labelArg('--job'), envelopeId = labelArg('--id');
      // `with`+`to` is the exchange read: with no addressed agent there is
      // no exchange for the peer to pair with — the same rule every bus
      // `--with` surface enforces before any store read.
      if (withPeer !== undefined && to === undefined) throw new UsageError('--with requires --to.');
      const repoRaw = one('--repo');
      const repo = repoRaw === undefined ? undefined : busWorkFeedRepoKey(repoRaw);
      if (repoRaw !== undefined && repo === undefined) {
        throw new UsageError('--repo must be an owner/name repo slug.');
      }
      const providerRaw = one('--provider');
      if (providerRaw !== undefined && !providerSchema.safeParse(providerRaw).success) {
        throw new UsageError(`--provider must be one of ${PROVIDERS.join(', ')}.`);
      }
      const tierRaw = one('--tier');
      const tier = tierRaw === undefined ? undefined : WORK_TIERS.find(item => item === tierRaw);
      if (tierRaw !== undefined && tier === undefined) {
        throw new UsageError(`--tier must be one of ${WORK_TIERS.join(', ')}.`);
      }
      const channel = one('--channel');
      if (channel !== undefined && !agentChannelNameSchema.safeParse(channel).success) {
        throw new UsageError('--channel takes a bus channel name (a-z, 0-9, _ -; 1-32 chars).');
      }
      const topic = one('--topic');
      if (topic !== undefined && !agentChannelNameSchema.safeParse(topic).success) {
        throw new UsageError('--topic takes a bus channel topic (a-z, 0-9, _ -; 1-32 chars).');
      }
      const contains = one('--contains');
      if (contains !== undefined && (contains.trim() === '' || contains.length > BUS_WORK_FEED_CONTAINS_MAX)) {
        throw new UsageError(`--contains takes a non-empty search text of at most ${BUS_WORK_FEED_CONTAINS_MAX} characters.`);
      }
      const claimKey = one('--key');
      if (claimKey !== undefined && parseClaimKey(claimKey) === undefined) {
        throw new UsageError('--key must be a v2 claim key (repo:, path:, queue: or pr:).');
      }
      const resultOutcome = resultArg();
      const limitRaw = one('--limit');
      const limit = limitRaw === undefined ? undefined : integer(limitRaw, '--limit');
      if (limit !== undefined && (limit < 1 || limit > BUS_WORK_FEED_LIMIT_MAX)) {
        throw new UsageError(`--limit must be an integer from 1 to ${BUS_WORK_FEED_LIMIT_MAX}.`);
      }
      const claimable = p.bools.has('--claimable');
      const open = p.bools.has('--open');
      const diverged = p.bools.has('--diverged');
      const frame = one('--frame');
      if (frame !== undefined && !(BUS_CLIS as readonly string[]).includes(frame)) throw new UsageError(`--frame must be one of ${BUS_CLIS.join(', ')}.`);
      const result = projectBusWorkFeedView(
        readBusWorkFeed({ root: options.root, claims: p.bools.has('--claims') || claimable || open || holder !== undefined }),
        { status: status as WorkJob['status'] | undefined, jobId, repo,
          provider: providerRaw as WorkJob['provider'] | undefined, priority: priorityArg(), tier,
          open: open || undefined, claimable: claimable ? true : undefined, diverged: diverged || undefined,
          since: sinceArg(), before: beforeArg(), contains, channel, topic, result: resultOutcome, id: envelopeId, claimKey,
          toMatch: to === undefined ? undefined : busWorkFeedPendingToMatcher(to, { root: options.root }),
          withMatch: withPeer === undefined || to === undefined ? undefined : busWorkFeedExchangeMatcher(to, withPeer, { root: options.root }),
          ownerMatch: owner === undefined ? undefined : busWorkFeedOwnerMatcher(owner, { root: options.root }),
          excludeOwnerMatch: excludeOwner === undefined ? undefined : busWorkFeedOwnerMatcher(excludeOwner, { root: options.root }),
          holderMatch: holder === undefined ? undefined : busWorkFeedHolderMatcher(holder, { root: options.root }) });
      const paged = limit === undefined ? result : sliceBusWorkFeedView(result, limit);
      const lines = formatBusWorkFeed(paged);
      const framed = frame === undefined ? undefined : frameBusWorkFeed(frame as BusCli, lines);
      out(json ? JSON.stringify(framed === undefined ? paged : { ...paged, framed }) : framed ?? lines.join('\n'));
      return paged.status === 'ok' ? 0 : 1;
    }
    if (verb === 'work' && sub === 'claim') {
      noExtra(2);
      const owner = one('--owner') ?? self;
      if (!owner) throw new UsageError('--owner is required when PHM_AGENT_ID is not set.');
      const leaseMs = integer(one('--lease-ms'), '--lease-ms');
      if (leaseMs === undefined) throw new UsageError('--lease-ms is required.');
      const key = one('--key');
      if (key !== undefined && parseClaimKey(key) === undefined) {
        throw new UsageError('--key must be a v2 claim key (repo:, path:, queue: or pr:).');
      }
      const opId = one('--id');
      const frame = one('--frame');
      if (frame !== undefined && !(BUS_CLIS as readonly string[]).includes(frame)) throw new UsageError(`--frame must be one of ${BUS_CLIS.join(', ')}.`);
      const result = claimBusWorkJob({ job: required('--job'), owner, leaseMs, root: options.root,
        ...(key === undefined ? {} : { key }), ...(opId === undefined ? {} : { id: opId }) });
      // --frame marks the echoed job's announcement-authored fields — title,
      // status detail, dispatch scope/acceptance — as untrusted data, the
      // job-level counterpart of the receipt work next --frame marks. Every
      // outcome that resolved a job carries the ref, so acquired, conflict
      // and job-resolved refusals frame alike; outcomes without a job frame
      // nothing. The fencing token and lease fields stay out of the block.
      const framed = frame !== undefined && 'job' in result && result.job !== undefined
        ? frameBusWorkJobClaim(frame as BusCli, result.job) : undefined;
      out(json ? JSON.stringify(framed === undefined ? result : { ...result, framed })
        : framed === undefined ? workJobClaimHuman(result) : `${workJobClaimHuman(result)}\n${framed}`);
      return workJobClaimExitCode(result);
    }
    if (verb === 'work' && sub === 'claim-next') {
      noExtra(3);
      const agent = arg ?? self;
      if (!agent) throw new UsageError('An agent or PHM_AGENT_ID is required.');
      const owner = one('--owner') ?? self ?? agent;
      const leaseMs = integer(one('--lease-ms'), '--lease-ms');
      if (leaseMs === undefined) throw new UsageError('--lease-ms is required.');
      const labelArg = (flag: string): string | undefined => {
        const value = one(flag);
        if (value !== undefined && !/^[\x21-\x7e]{1,128}(?![\s\S])/.test(value)) {
          throw new UsageError(`${flag} must be a printable routing label of 1-128 characters.`);
        }
        return value;
      };
      const jobId = labelArg('--job'), announcer = labelArg('--announcer'),
        excludeAnnouncer = labelArg('--exclude-announcer'), withPeer = labelArg('--with'),
        envelopeId = labelArg('--id');
      const claimKey = one('--key');
      if (claimKey !== undefined && parseClaimKey(claimKey) === undefined) {
        throw new UsageError('--key must be a v2 claim key (repo:, path:, queue: or pr:).');
      }
      const repoRaw = one('--repo');
      const repo = repoRaw === undefined ? undefined : busWorkFeedRepoKey(repoRaw);
      if (repoRaw !== undefined && repo === undefined) {
        throw new UsageError('--repo must be an owner/name repo slug.');
      }
      const providerRaw = one('--provider');
      if (providerRaw !== undefined && !providerSchema.safeParse(providerRaw).success) {
        throw new UsageError(`--provider must be one of ${PROVIDERS.join(', ')}.`);
      }
      const tierRaw = one('--tier');
      const tier = tierRaw === undefined ? undefined : WORK_TIERS.find(item => item === tierRaw);
      if (tierRaw !== undefined && tier === undefined) {
        throw new UsageError(`--tier must be one of ${WORK_TIERS.join(', ')}.`);
      }
      const channel = one('--channel');
      if (channel !== undefined && !agentChannelNameSchema.safeParse(channel).success) {
        throw new UsageError('--channel takes a bus channel name (a-z, 0-9, _ -; 1-32 chars).');
      }
      const topic = one('--topic');
      if (topic !== undefined && !agentChannelNameSchema.safeParse(topic).success) {
        throw new UsageError('--topic takes a bus channel topic (a-z, 0-9, _ -; 1-32 chars).');
      }
      const resultOutcome = resultArg();
      const diverged = p.bools.has('--diverged');
      const contains = one('--contains');
      if (contains !== undefined && (contains.trim() === '' || contains.length > BUS_WORK_FEED_CONTAINS_MAX)) {
        throw new UsageError(`--contains takes a non-empty search text of at most ${BUS_WORK_FEED_CONTAINS_MAX} characters.`);
      }
      const waitMs = integer(one('--wait-ms'), '--wait-ms');
      const frame = one('--frame');
      if (frame !== undefined && !(BUS_CLIS as readonly string[]).includes(frame)) throw new UsageError(`--frame must be one of ${BUS_CLIS.join(', ')}.`);
      const claim = { owner, leaseMs, root: options.root,
        jobId, repo, provider: providerRaw as WorkJob['provider'] | undefined, priority: priorityArg(), tier,
        channel, topic, result: resultOutcome, diverged, id: envelopeId, contains,
        since: sinceArg(), before: beforeArg(), to: agent, announcer, excludeAnnouncer, with: withPeer,
        ...(claimKey === undefined ? {} : { claimKey }) };
      let result: BusWorkJobNextWaitResult;
      if (waitMs === undefined) {
        result = claimNextBusWorkJob(claim);
      } else {
        const controller = new AbortController();
        const detach = wireAwaitCancel(controller);
        try {
          result = await waitClaimNextBusWorkJob({ ...claim, waitMs }, controller.signal);
        } finally { detach(); }
      }
      // --frame marks the claimed job's announcement-authored fields — the
      // same untrusted block work claim --frame produces — carried as framed
      // beside the JSON result or printed under the acquired line in text
      // mode; only acquired carries a job, so empty, timeout, cancelled and
      // refused outcomes frame nothing.
      const framed = frame !== undefined && 'job' in result
        ? frameBusWorkJobClaim(frame as BusCli, result.job) : undefined;
      out(json ? JSON.stringify(framed === undefined ? result : { ...result, framed })
        : framed === undefined ? workJobNextHuman(result) : `${workJobNextHuman(result)}\n${framed}`);
      return result.status === 'acquired' || result.status === 'empty' ? 0 :
        result.status === 'invalid' ? 2 : 1;
    }
    if (verb === 'work' && sub === 'mine') {
      noExtra(3);
      const agent = arg ?? self;
      if (!agent) throw new UsageError('An agent or PHM_AGENT_ID is required.');
      const job = one('--job');
      const contains = one('--contains');
      const since = sinceArg();
      const before = beforeArg();
      const priority = priorityArg();
      const channel = one('--channel');
      if (channel !== undefined && !agentChannelNameSchema.safeParse(channel).success) {
        throw new UsageError('--channel takes a bus channel name (a-z, 0-9, _ -; 1-32 chars).');
      }
      const topic = one('--topic');
      if (topic !== undefined && !agentChannelNameSchema.safeParse(topic).success) {
        throw new UsageError('--topic takes a bus channel-name topic (a-z, 0-9, _ -; 1-32 chars).');
      }
      const senderArg = (flag: '--from' | '--exclude-from' | '--with'): string | undefined => {
        const value = one(flag);
        if (value !== undefined && !/^[\x21-\x7e]{1,128}(?![\s\S])/.test(value)) {
          throw new UsageError(`${flag} must be a printable routing label of 1-128 characters.`);
        }
        return value;
      };
      const from = senderArg('--from');
      const excludeFrom = senderArg('--exclude-from');
      const withPeer = senderArg('--with');
      const id = one('--id');
      const inReplyTo = one('--in-reply-to');
      const bodyKind = one('--body-kind');
      const resultOutcome = resultArg();
      const thread = one('--thread');
      const key = keyArg();
      // --repo takes the same owner/name slug grammar work feed's --repo
      // applies: a bad slug is a usage error here and an 'invalid-repo'
      // result inside the core read.
      const repoRaw = one('--repo');
      const repo = repoRaw === undefined ? undefined : busWorkFeedRepoKey(repoRaw);
      if (repoRaw !== undefined && repo === undefined) {
        throw new UsageError('--repo must be an owner/name repo slug.');
      }
      // --status/--provider/--tier take the same closed enums every
      // sibling work read's feed-job filters validate — a value outside
      // the enum is a usage error here and an invalid-* result inside
      // the core read.
      const status = one('--status');
      if (status !== undefined && !(WORK_STATUSES as readonly string[]).includes(status)) {
        throw new UsageError(`--status must be one of ${WORK_STATUSES.join(', ')}.`);
      }
      const providerRaw = one('--provider');
      if (providerRaw !== undefined && !providerSchema.safeParse(providerRaw).success) {
        throw new UsageError(`--provider must be one of ${PROVIDERS.join(', ')}.`);
      }
      const tierRaw = one('--tier');
      const tier = tierRaw === undefined ? undefined : WORK_TIERS.find(item => item === tierRaw);
      if (tierRaw !== undefined && tier === undefined) {
        throw new UsageError(`--tier must be one of ${WORK_TIERS.join(', ')}.`);
      }
      const frame = one('--frame');
      if (frame !== undefined && !(BUS_CLIS as readonly string[]).includes(frame)) throw new UsageError(`--frame must be one of ${BUS_CLIS.join(', ')}.`);
      const result = await readBusWorkMineWithSeats(agent,
        { ...options, ...(job === undefined ? {} : { job }),
          ...(contains === undefined ? {} : { contains }),
          ...(since === undefined ? {} : { since }),
          ...(before === undefined ? {} : { before }),
          ...(priority === undefined ? {} : { priority }),
          ...(channel === undefined ? {} : { channel }),
          ...(topic === undefined ? {} : { topic }),
          ...(from === undefined ? {} : { from }),
          ...(excludeFrom === undefined ? {} : { excludeFrom }),
          ...(withPeer === undefined ? {} : { with: withPeer }),
          ...(id === undefined ? {} : { id }),
          ...(inReplyTo === undefined ? {} : { inReplyTo }),
          ...(bodyKind === undefined ? {} : { bodyKind }),
          ...(resultOutcome === undefined ? {} : { result: resultOutcome }),
          ...(thread === undefined ? {} : { thread }),
          ...(key === undefined ? {} : { key }),
          ...(repo === undefined ? {} : { repo }),
          ...(status === undefined ? {} : { status: status as WorkJob['status'] }),
          ...(providerRaw === undefined ? {} : { provider: providerRaw as WorkJob['provider'] }),
          ...(tier === undefined ? {} : { tier }),
          ...(p.bools.has('--diverged') ? { diverged: true } : {}),
          ...(p.bools.has('--no-seats') ? { includeSeats: false } : {}) });
      if (result.status !== 'ok') {
        out(json ? JSON.stringify(result) : `${result.status}: ${result.reason}`);
        return 2;
      }
      const lines = formatBusWorkMine(result);
      const framed = frame === undefined ? undefined : frameBusWorkMine(frame as BusCli, lines);
      out(json ? JSON.stringify(framed === undefined ? result : { ...result, framed }) : framed ?? lines.join('\n'));
      return 0;
    }
    if (verb === 'work' && sub === 'next') {
      noExtra(3);
      const agent = arg ?? self;
      if (!agent) throw new UsageError('An agent or PHM_AGENT_ID is required.');
      const owner = one('--owner') ?? self ?? agent;
      const leaseMs = integer(one('--lease-ms'), '--lease-ms');
      if (leaseMs === undefined) throw new UsageError('--lease-ms is required.');
      const channel = one('--channel');
      if (channel !== undefined && !agentChannelNameSchema.safeParse(channel).success) {
        throw new UsageError('--channel takes a bus channel name (a-z, 0-9, _ -; 1-32 chars).');
      }
      const topic = one('--topic');
      if (topic !== undefined && !agentChannelNameSchema.safeParse(topic).success) {
        throw new UsageError('--topic takes a bus channel topic (a-z, 0-9, _ -; 1-32 chars).');
      }
      const senderArg = (flag: '--from' | '--exclude-from' | '--with'): string | undefined => {
        const value = one(flag);
        if (value !== undefined && !/^[\x21-\x7e]{1,128}(?![\s\S])/.test(value)) {
          throw new UsageError(`${flag} must be a printable routing label of 1-128 characters.`);
        }
        return value;
      };
      const envelopeId = one('--id');
      if (envelopeId !== undefined && !/^[\x21-\x7e]{1,128}(?![\s\S])/.test(envelopeId)) {
        throw new UsageError('--id must be a printable routing label of 1-128 characters.');
      }
      const waitMs = integer(one('--wait-ms'), '--wait-ms');
      const frame = one('--frame');
      if (frame !== undefined && !(BUS_CLIS as readonly string[]).includes(frame)) throw new UsageError(`--frame must be one of ${BUS_CLIS.join(', ')}.`);
      const claim = { to: agent, owner, leaseMs, root: options.root,
        contains: one('--contains'), since: sinceArg(), before: beforeArg(), priority: priorityArg(), id: envelopeId,
        inReplyTo: one('--in-reply-to'), bodyKind: one('--body-kind'),
        channel, topic, from: senderArg('--from'), excludeFrom: senderArg('--exclude-from'), with: senderArg('--with') };
      let result: BusNextResult;
      if (waitMs === undefined) {
        result = claimNextBusWork(claim);
      } else {
        const controller = new AbortController();
        const detach = wireAwaitCancel(controller);
        try {
          result = await waitClaimBusWork({ ...claim, waitMs }, controller.signal);
        } finally { detach(); }
      }
      // --frame marks the one peer-authored body an acquired claim hands
      // back: the same bounded untrusted block `comms bus read --frame`
      // renders over the v1 store's receipts, carried as framed beside the
      // JSON result or printed under the acquired line in text mode. Only
      // `acquired` carries a receipt — empty/refused outcomes frame nothing.
      const framed = frame !== undefined && 'receipt' in result
        ? frameCommsBusRead(frame as BusCli, [result.receipt]) : undefined;
      out(json ? JSON.stringify(framed === undefined ? result : { ...result, framed })
        : framed === undefined ? workNextHuman(result, owner) : `${workNextHuman(result, owner)}\n${framed}`);
      return result.status === 'acquired' || result.status === 'empty' ? 0 :
        result.status === 'invalid' ? 2 : 1;
    }
    if (verb === 'work' && sub === 'statuses') {
      noExtra(2);
      const status = one('--status');
      if (status !== undefined && !(WORK_STATUSES as readonly string[]).includes(status)) {
        throw new UsageError(`--status must be one of ${WORK_STATUSES.join(', ')}.`);
      }
      const providerRaw = one('--provider');
      if (providerRaw !== undefined && !providerSchema.safeParse(providerRaw).success) {
        throw new UsageError(`--provider must be one of ${PROVIDERS.join(', ')}.`);
      }
      // --repo takes the same owner/name slug grammar work feed's --repo
      // applies: a bad slug is a usage error here and an 'invalid' result
      // inside the core read.
      const repoRaw = one('--repo');
      const repo = repoRaw === undefined ? undefined : busWorkFeedRepoKey(repoRaw);
      if (repoRaw !== undefined && repo === undefined) {
        throw new UsageError('--repo must be an owner/name repo slug.');
      }
      // --key takes the same v2 claim-key grammar claim list --key and
      // claim acquire validate: a value parseClaimKey rejects is a usage
      // error here and an 'invalid' result inside the core read.
      const claimKey = one('--key');
      if (claimKey !== undefined && parseClaimKey(claimKey) === undefined) {
        throw new UsageError('--key must be a v2 claim key (repo:, path:, queue: or pr:).');
      }
      const limitRaw = one('--limit');
      const limit = limitRaw === undefined ? undefined : integer(limitRaw, '--limit');
      if (limit !== undefined && (limit < 1 || limit > BUS_WORK_STATUSES_LIMIT_MAX)) {
        throw new UsageError(`--limit must be an integer from 1 to ${BUS_WORK_STATUSES_LIMIT_MAX}.`);
      }
      // --result takes the same WORK_RESULT_OUTCOMES vocabulary work feed's
      // --result applies: a value outside the closed set is a usage error
      // here and an 'invalid' result inside the core read.
      const resultOutcome = one('--result');
      if (resultOutcome !== undefined && !(WORK_RESULT_OUTCOMES as readonly string[]).includes(resultOutcome)) {
        throw new UsageError(`--result must be one of ${WORK_RESULT_OUTCOMES.join(', ')}.`);
      }
      // The announcement-scoped filters take the same grammars work feed's
      // flags validate: --to/--with/--id the printable routing-label bound,
      // --with requiring --to like every bus --with read, --tier the
      // WORK_TIERS enum, --channel/--topic the strict bus channel-name
      // grammar, and --priority the shared P0..P3 band.
      const labelArg = (flag: string): string | undefined => {
        const value = one(flag);
        if (value !== undefined && !/^[\x21-\x7e]{1,128}(?![\s\S])/.test(value)) {
          throw new UsageError(`${flag} must be a printable routing label of 1-128 characters.`);
        }
        return value;
      };
      const to = labelArg('--to'), withPeer = labelArg('--with'), envelopeId = labelArg('--id');
      if (withPeer !== undefined && to === undefined) throw new UsageError('--with requires --to.');
      const tierRaw = one('--tier');
      const tier = tierRaw === undefined ? undefined : WORK_TIERS.find(item => item === tierRaw);
      if (tierRaw !== undefined && tier === undefined) {
        throw new UsageError(`--tier must be one of ${WORK_TIERS.join(', ')}.`);
      }
      const channel = one('--channel');
      if (channel !== undefined && !agentChannelNameSchema.safeParse(channel).success) {
        throw new UsageError('--channel takes a bus channel name (a-z, 0-9, _ -; 1-32 chars).');
      }
      const topic = one('--topic');
      if (topic !== undefined && !agentChannelNameSchema.safeParse(topic).success) {
        throw new UsageError('--topic takes a bus channel topic (a-z, 0-9, _ -; 1-32 chars).');
      }
      const frame = one('--frame');
      if (frame !== undefined && !(BUS_CLIS as readonly string[]).includes(frame)) throw new UsageError(`--frame must be one of ${BUS_CLIS.join(', ')}.`);
      const claimable = p.bools.has('--claimable');
      const open = p.bools.has('--open');
      const priority = priorityArg();
      const result = listBusWorkStatuses({ root: options.root, job: one('--job'), owner: one('--owner'),
        excludeOwner: one('--exclude-owner'), holder: one('--holder'), status, provider: providerRaw, repo, claimKey,
        since: sinceArg(), before: beforeArg(),
        contains: one('--contains'), claims: p.bools.has('--claims'),
        ...(open ? { open: true as const } : {}), ...(claimable ? { claimable: true as const } : {}),
        ...(to === undefined ? {} : { to }), ...(withPeer === undefined ? {} : { with: withPeer }),
        ...(priority === undefined ? {} : { priority }),
        ...(tier === undefined ? {} : { tier }),
        ...(channel === undefined ? {} : { channel }), ...(topic === undefined ? {} : { topic }),
        ...(envelopeId === undefined ? {} : { id: envelopeId }),
        ...(resultOutcome === undefined ? {} : { result: resultOutcome }),
        ...(p.bools.has('--diverged') ? { diverged: true as const } : {}),
        ...(limit === undefined ? {} : { limit }) });
      if (result.status === 'invalid') {
        out(json ? JSON.stringify(result) : `invalid: --job must be a printable routing label of 1-128 characters; --owner, --exclude-owner and --holder must be printable labels; --status must be a work status; --provider must be a PROVIDERS member; --repo must be an owner/name repo slug; --key must be a v2 claim key (repo:, path:, queue: or pr:); --contains must be non-empty text of at most 512 characters; --since and --before must resolve to non-negative epoch-ms cutoffs; --to, --with and --id must be printable routing labels of 1-128 characters with --with requiring --to; --priority must be a P0..P3 band; --tier must be a WORK_TIERS member; --channel and --topic must be bus channel names; --result must be a WORK_RESULT_OUTCOMES member; --limit must be an integer from 1 to ${BUS_WORK_STATUSES_LIMIT_MAX}`);
        return 2;
      }
      if (result.status !== 'ok') {
        out(json ? JSON.stringify(result) : `${result.status} statuses=unknown as-of=${result.asOf}`);
        return 1;
      }
      const ownerNote = result.owner === undefined ? '' :
        ` owner=${result.owner.ref} identity=${result.owner.identity ?? 'label'} registry=${result.owner.registry}`;
      const excludeNote = result.excludeOwner === undefined ? '' :
        ` excludeOwner=${result.excludeOwner.ref} identity=${result.excludeOwner.identity ?? 'label'} registry=${result.excludeOwner.registry}`;
      const holderNote = result.holder === undefined ? '' :
        ` holder=${result.holder.ref} identity=${result.holder.identity ?? 'label'} registry=${result.holder.registry}`;
      const pageNote = result.matched === undefined ? '' : ` matched=${result.matched} omitted=${result.omitted ?? 0}`;
      const claimsNote = result.claims === undefined ? '' :
        ` claims=${result.claims.source}${result.claims.truncated ? ':truncated' : ''}`;
      const resultsNote = result.results === undefined ? '' :
        ` results=${result.results.source}${result.results.skipped > 0 ? `:skipped=${result.results.skipped}` : ''}`;
      const feedNote = result.feed === undefined ? '' :
        ` feed=ok${result.feed.skipped > 0 ? `:skipped=${result.feed.skipped}` : ''}`;
      const lines = [
        ...result.statuses.map(row =>
          `${row.jobId} status=${row.status} owner=${row.owner} provider=${row.provider} repo=${row.repo}` +
          ` updated=${new Date(row.updatedAt).toISOString()} keys=${row.claimKeys.length === 0 ? 'none' : row.claimKeys.join(',')}` +
          (row.claimable === undefined ? '' :
            ` claimable=${row.claimable === null ? 'unknown' : row.claimable ? 'yes' : 'no'}`) +
          (row.result === undefined ? '' : busWorkJobResultSuffix({ result: row.result })) +
          (row.diverged === true ? ' diverged' : '')),
        ...(result.claims?.holds ?? []).map(hold =>
          `held ${hold.jobId} ${hold.claimKey} owner=${hold.owner} until=${new Date(hold.leaseUntil).toISOString()} origin=${hold.origin}`),
        `statuses=${result.statuses.length} source=${result.source}${claimsNote}${resultsNote}${feedNote}${ownerNote}${excludeNote}${holderNote}${pageNote} as-of=${result.asOf}`,
      ];
      const framed = frame === undefined ? undefined : frameBusWorkStatuses(frame as BusCli, lines);
      out(json ? JSON.stringify(framed === undefined ? result : { ...result, framed }) : framed ?? lines.join('\n'));
      return 0;
    }
    if (verb === 'work' && sub === 'claims') {
      noExtra(2);
      const state = one('--state');
      if (state !== undefined && !(BUS_WORK_CLAIM_STATES as readonly string[]).includes(state)) {
        throw new UsageError(`--state must be one of ${BUS_WORK_CLAIM_STATES.join(', ')}.`);
      }
      // --key takes the same v2 claim-key grammar claim list --key and
      // claim acquire validate: a value parseClaimKey rejects is a usage
      // error here and an 'invalid' result inside the core read.
      const claimKey = one('--key');
      if (claimKey !== undefined && parseClaimKey(claimKey) === undefined) {
        throw new UsageError('--key must be a v2 claim key (repo:, path:, queue: or pr:).');
      }
      const limitRaw = one('--limit');
      const limit = limitRaw === undefined ? undefined : integer(limitRaw, '--limit');
      if (limit !== undefined && (limit < 1 || limit > BUS_WORK_CLAIMS_LIMIT_MAX)) {
        throw new UsageError(`--limit must be an integer from 1 to ${BUS_WORK_CLAIMS_LIMIT_MAX}.`);
      }
      // --repo takes the same owner/name slug grammar work feed's --repo
      // applies: a bad slug is a usage error here and an 'invalid' result
      // inside the core read.
      const repoRaw = one('--repo');
      const repo = repoRaw === undefined ? undefined : busWorkFeedRepoKey(repoRaw);
      if (repoRaw !== undefined && repo === undefined) {
        throw new UsageError('--repo must be an owner/name repo slug.');
      }
      // --provider/--status/--tier filter on the cited feed job's own
      // attributes — the same closed enums work feed's and work statuses'
      // filters validate, decided over the resolved message's job
      // annotation inside the core read.
      const providerRaw = one('--provider');
      if (providerRaw !== undefined && !providerSchema.safeParse(providerRaw).success) {
        throw new UsageError(`--provider must be one of ${PROVIDERS.join(', ')}.`);
      }
      const jobStatus = one('--status');
      if (jobStatus !== undefined && !(WORK_STATUSES as readonly string[]).includes(jobStatus)) {
        throw new UsageError(`--status must be one of ${WORK_STATUSES.join(', ')}.`);
      }
      const tier = one('--tier');
      if (tier !== undefined && !(WORK_TIERS as readonly string[]).includes(tier)) {
        throw new UsageError(`--tier must be one of ${WORK_TIERS.join(', ')}.`);
      }
      const frame = one('--frame');
      if (frame !== undefined && !(BUS_CLIS as readonly string[]).includes(frame)) throw new UsageError(`--frame must be one of ${BUS_CLIS.join(', ')}.`);
      const result = listBusWorkClaims({ root: options.root, state, id: one('--id'), job: one('--job'), key: claimKey,
        bodyKind: one('--body-kind'), repo, owner: one('--owner'),
        excludeOwner: one('--exclude-owner'), from: one('--from'), excludeFrom: one('--exclude-from'),
        to: one('--to'), with: one('--with'), channel: one('--channel'), topic: one('--topic'),
        priority: priorityArg(), thread: one('--thread'), inReplyTo: one('--in-reply-to'), result: resultArg(),
        diverged: p.bools.has('--diverged'),
        ...(providerRaw === undefined ? {} : { provider: providerRaw as WorkJob['provider'] }),
        ...(jobStatus === undefined ? {} : { status: jobStatus as WorkJob['status'] }),
        ...(tier === undefined ? {} : { tier: tier as WorkDispatch['tier'] }),
        since: sinceArg(), before: beforeArg(),
        contains: one('--contains'), ...(limit === undefined ? {} : { limit }) });
      if (result.status === 'invalid') {
        out(json ? JSON.stringify(result) : `invalid: --id, --job, --body-kind, --from, --exclude-from, --to and --with must be printable routing labels of 1-128 characters; --with requires --to; --channel and --topic take a bus channel name (a-z, 0-9, _ -; 1-32 chars); --key must be a v2 claim key (repo:, path:, queue: or pr:); --repo must be an owner/name repo slug; --priority must be P0, P1, P2 or P3; --thread and --in-reply-to must be printable routing labels of 1-128 characters; --result must be one of ${WORK_RESULT_OUTCOMES.join(', ')}; --provider must be one of ${PROVIDERS.join(', ')}; --status must be one of ${WORK_STATUSES.join(', ')}; --tier must be one of ${WORK_TIERS.join(', ')}; --owner and --exclude-owner must be printable labels; --state must be a claim state; --contains must be non-empty text of at most 512 characters; --since and --before must resolve to non-negative epoch-ms cutoffs; --limit must be an integer from 1 to ${BUS_WORK_CLAIMS_LIMIT_MAX}`);
        return 2;
      }
      if (result.status !== 'ok') {
        out(json ? JSON.stringify(result) : `${result.status} claims=unknown as-of=${result.asOf}`);
        return 1;
      }
      const ownerNote = result.owner === undefined ? '' :
        ` owner=${result.owner.ref} identity=${result.owner.identity ?? 'label'} registry=${result.owner.registry}`;
      const excludeNote = result.excludeOwner === undefined ? '' :
        ` excludeOwner=${result.excludeOwner.ref} identity=${result.excludeOwner.identity ?? 'label'} registry=${result.excludeOwner.registry}`;
      const pageNote = result.matched === undefined ? '' : ` matched=${result.matched} omitted=${result.omitted ?? 0}`;
      const lines = [
        ...result.claims.map(row =>
          `${row.id} owner=${row.owner} state=${row.state} cursor=${row.cursor}` +
          ` received=${new Date(row.receivedAt).toISOString()} leaseUntil=${new Date(row.leaseUntil).toISOString()}` +
          `${row.completedAt === null ? '' : ` completed=${new Date(row.completedAt).toISOString()}`}`),
        `claims=${result.claims.length} source=${result.source}${ownerNote}${excludeNote}${pageNote} as-of=${result.asOf}`,
      ];
      const framed = frame === undefined ? undefined : frameBusWorkClaims(frame as BusCli, lines);
      out(json ? JSON.stringify(framed === undefined ? result : { ...result, framed }) : framed ?? lines.join('\n'));
      return 0;
    }
    if (verb === 'work' && (sub === 'post' || sub === 'status')) {
      noExtra(2);
      const from = actor('--from');
      const routed = { ...send, from, to: one('--to') };
      if (sub === 'post') {
        const tier = one('--tier'), scope = one('--scope'), acceptance = one('--acceptance');
        if ([tier, scope, acceptance].some(value => value !== undefined) &&
            [tier, scope, acceptance].some(value => value === undefined)) {
          throw new UsageError('--tier, --scope and --acceptance are required together.');
        }
        if (tier !== undefined && !(WORK_TIERS as readonly string[]).includes(tier)) {
          throw new UsageError(`--tier must be one of ${WORK_TIERS.join(', ')}.`);
        }
        const result = await announceWork({ ...routed, jobId: required('--job'), title: required('--title'),
          repo: required('--repo'), claimKeys: p.values.get('--claim') ?? [],
          provider: one('--provider') as BusProvider | undefined,
          dispatch: tier === undefined ? undefined : { tier: tier as WorkDispatch['tier'],
            scope: scope!, acceptance: acceptance! } }, options);
        return finish(result, 'id' in result ? `${result.status}: ${result.id} -> ${result.to} (wake ${result.wake})` : '');
      }
      const status = required('--status');
      if (!(WORK_STATUSES as readonly string[]).includes(status)) {
        throw new UsageError(`--status must be one of ${WORK_STATUSES.join(', ')}.`);
      }
      const result = await updateWorkStatus({ ...routed, jobId: required('--job'),
        status: status as WorkStatusInput['status'], detail: one('--detail') }, options);
      const holders = 'id' in result ? result.claimHoldersWoken : undefined;
      const holderTotal = 'id' in result ? result.claimHolders : undefined;
      // `claim-holders-total` appears only when the live holder set is larger
      // than the hints recorded — a bounded fan-out or an enqueue that could
      // not be written — so an equal or unknown pair prints no redundant count.
      const holderNote = holders === undefined ? '' :
        ` claim-holders=${holders === null ? 'unknown' : holders}` +
        (typeof holderTotal === 'number' && holderTotal !== holders ? ` claim-holders-total=${holderTotal}` : '');
      const recorded = 'id' in result ? result.statusRecorded : undefined;
      const recordedNote = recorded === undefined ? '' :
        ` status-recorded=${recorded === null ? 'unknown' : recorded ? 'yes' : 'no'}`;
      return finish(result, 'id' in result ?
        `${result.status}: ${result.id} -> ${result.to} (wake ${result.wake})${holderNote}${recordedNote}` : '');
    }
    if (verb === 'claim') {
      if (sub === 'message') {
        noExtra(3);
        const action = arg;
        if (action === undefined || !(MESSAGE_CLAIM_ACTIONS as readonly string[]).includes(action)) {
          throw new UsageError('claim message requires acquire, renew, release or complete.');
        }
        const id = required('--id');
        let request: BusClaimRequest;
        if (action === 'acquire') {
          const owner = one('--owner') ?? self;
          if (!owner) throw new UsageError('--owner is required when PHM_AGENT_ID is not set.');
          const leaseMs = integer(one('--lease-ms'), '--lease-ms');
          if (leaseMs === undefined) throw new UsageError('--lease-ms is required.');
          request = { action, id, owner, leaseMs, root: options.root };
        } else {
          request = { action: action as BusClaimRequest['action'], id, token: required('--token'), root: options.root };
        }
        const result = mutateBusWorkClaim(request);
        out(json ? JSON.stringify({ ...result, id }) : messageClaimHuman(result, id));
        return MESSAGE_CLAIM_OK.has(result.status) ? 0 : result.status === 'invalid' ? 2 : 1;
      }
      noExtra(2);
      if (sub === 'list') {
        const wantsJobs = p.bools.has('--jobs');
        const frame = one('--frame');
        if (frame !== undefined && !(BUS_CLIS as readonly string[]).includes(frame)) throw new UsageError(`--frame must be one of ${BUS_CLIS.join(', ')}.`);
        const limitRaw = one('--limit');
        const limit = limitRaw === undefined ? undefined : integer(limitRaw, '--limit');
        if (limit !== undefined && (limit < 1 || limit > BUS_CLAIMS_LIST_LIMIT_MAX)) {
          throw new UsageError(`--limit must be an integer from 1 to ${BUS_CLAIMS_LIST_LIMIT_MAX}.`);
        }
        // --repo takes the same owner/name slug grammar work feed's --repo
        // applies: a bad slug is a usage error here and an 'invalid' result
        // inside the core read.
        const repoRaw = one('--repo');
        const repo = repoRaw === undefined ? undefined : busWorkFeedRepoKey(repoRaw);
        if (repoRaw !== undefined && repo === undefined) {
          throw new UsageError('--repo must be an owner/name repo slug.');
        }
        // --provider/--status/--tier filter on the announced feed job's own
        // attributes — the same closed enums work feed's, work statuses'
        // and work claims' filters validate, decided over the feed jobs
        // the claim overlap scope joins inside the core read.
        const providerRaw = one('--provider');
        if (providerRaw !== undefined && !providerSchema.safeParse(providerRaw).success) {
          throw new UsageError(`--provider must be one of ${PROVIDERS.join(', ')}.`);
        }
        const jobStatus = one('--status');
        if (jobStatus !== undefined && !(WORK_STATUSES as readonly string[]).includes(jobStatus)) {
          throw new UsageError(`--status must be one of ${WORK_STATUSES.join(', ')}.`);
        }
        const tier = one('--tier');
        if (tier !== undefined && !(WORK_TIERS as readonly string[]).includes(tier)) {
          throw new UsageError(`--tier must be one of ${WORK_TIERS.join(', ')}.`);
        }
        // The announcement-envelope filters take the same grammars work
        // statuses' flags validate: --to/--id the printable routing-label
        // bound, --priority the shared P0..P3 band and --channel/--topic the
        // strict bus channel-name grammar.
        const labelArg = (flag: string): string | undefined => {
          const value = one(flag);
          if (value !== undefined && !/^[\x21-\x7e]{1,128}(?![\s\S])/.test(value)) {
            throw new UsageError(`${flag} must be a printable routing label of 1-128 characters.`);
          }
          return value;
        };
        const to = labelArg('--to'), envelopeId = labelArg('--id');
        const priority = priorityArg();
        const channel = one('--channel');
        if (channel !== undefined && !agentChannelNameSchema.safeParse(channel).success) {
          throw new UsageError('--channel takes a bus channel name (a-z, 0-9, _ -; 1-32 chars).');
        }
        const topic = one('--topic');
        if (topic !== undefined && !agentChannelNameSchema.safeParse(topic).success) {
          throw new UsageError('--topic takes a bus channel topic (a-z, 0-9, _ -; 1-32 chars).');
        }
        const result = listBusClaims({ root: options.root, key: one('--key'), owner: one('--owner'),
          excludeOwner: one('--exclude-owner'), contains: one('--contains'), origin: originArg(),
          repo, since: sinceArg(), before: beforeArg(), jobs: wantsJobs, job: one('--job'),
          diverged: p.bools.has('--diverged'), result: resultArg(),
          provider: providerRaw as WorkJob['provider'] | undefined,
          status: jobStatus as WorkJob['status'] | undefined,
          tier: tier as WorkDispatch['tier'] | undefined,
          announcer: one('--announcer'), excludeAnnouncer: one('--exclude-announcer'),
          ...(to === undefined ? {} : { to }), ...(priority === undefined ? {} : { priority }),
          ...(channel === undefined ? {} : { channel }), ...(topic === undefined ? {} : { topic }),
          ...(envelopeId === undefined ? {} : { id: envelopeId }),
          ...(limit === undefined ? {} : { limit }) });
        if (result.status === 'invalid') {
          out(json ? JSON.stringify(result) : 'invalid: --key must be a v2 claim key (repo:, path:, queue: or pr:); --owner, --exclude-owner, --announcer and --exclude-announcer must be printable labels; --origin must be resource, message, team or board; --repo must be an owner/name repo slug; --contains must be non-empty text of at most 512 characters; --job must be a printable routing label of 1-128 characters; --result must be one of reserved, admitted, complete, failed; --provider must be one of grokbot, openai-dot, codex-cmp, codex-personal, devin, cursor-cloud, claude, glm, stacksync, local; --status must be one of queued, running, idle, rescheduled, blocked, done, failed, terminated; --tier must be one of fast, mid, work, frontier; --since and --before must resolve to non-negative epoch-ms cutoffs; --limit must be an integer from 1 to 1024');
          return 2;
        }
        if (result.status !== 'ok') {
          const feedNote = result.feed === undefined ? '' : ` feed=${result.feed}`;
          const feedSkippedNote = result.feedSkipped === undefined || result.feedSkipped === 0 ? '' : ` feedSkipped=${result.feedSkipped}`;
          out(json ? JSON.stringify(result) : `${result.status} claims=unknown${feedNote}${feedSkippedNote} as-of=${result.asOf}`);
          return 1;
        }
        const ownerNote = result.owner === undefined ? '' :
          ` owner=${result.owner.ref} identity=${result.owner.identity ?? 'label'} registry=${result.owner.registry}`;
        const excludeNote = result.excludeOwner === undefined ? '' :
          ` excludeOwner=${result.excludeOwner.ref} identity=${result.excludeOwner.identity ?? 'label'} registry=${result.excludeOwner.registry}`;
        const feedNote = result.feed === undefined ? '' : ` feed=${result.feed}`;
        const feedSkippedNote = result.feedSkipped === undefined || result.feedSkipped === 0 ? '' : ` feedSkipped=${result.feedSkipped}`;
        const jobNote = result.job === undefined ? '' :
          ` job=${result.job.id} announced=${result.job.announced} keys=${result.job.claimKeys}`;
        const divergedNote = result.divergedJobs === undefined ? '' : ` divergedJobs=${result.divergedJobs}`;
        const resultNote = result.resultJobs === undefined ? '' : ` resultJobs=${result.resultJobs}`;
        const providerNote = result.providerJobs === undefined ? '' : ` providerJobs=${result.providerJobs}`;
        const statusNote = result.statusJobs === undefined ? '' : ` statusJobs=${result.statusJobs}`;
        const tierNote = result.tierJobs === undefined ? '' : ` tierJobs=${result.tierJobs}`;
        const announcerNote = result.announcerJobs === undefined ? '' : ` announcerJobs=${result.announcerJobs}`;
        const excludeAnnouncerNote = result.excludeAnnouncerJobs === undefined ? '' : ` excludeAnnouncerJobs=${result.excludeAnnouncerJobs}`;
        const toNote = result.toJobs === undefined ? '' : ` toJobs=${result.toJobs}`;
        const priorityNote = result.priorityJobs === undefined ? '' : ` priorityJobs=${result.priorityJobs}`;
        const channelNote = result.channelJobs === undefined ? '' : ` channelJobs=${result.channelJobs}`;
        const topicNote = result.topicJobs === undefined ? '' : ` topicJobs=${result.topicJobs}`;
        const idNote = result.idJobs === undefined ? '' : ` idJobs=${result.idJobs}`;
        // --limit pages the filtered list: matched is the true filtered total
        // before the slice and omitted the claims beyond the shown page — the
        // same honest-truncation pair work feed --limit reports, so a cut
        // never passes a truncated slice off as the whole table.
        const pageNote = result.matched === undefined ? '' : ` matched=${result.matched} omitted=${result.omitted ?? 0}`;
        const lines = [
          ...result.claims.map(row => {
            const base = `${row.key} owner=${row.owner} origin=${row.origin} until=${new Date(row.leaseUntil).toISOString()} source=${row.sourceId}`;
            if (!wantsJobs) return base;
            if (result.feed !== 'ok') return `${base} jobs=unknown`;
            const blocked = row.jobs ?? [];
            return `${base} jobs=${blocked.length === 0 ? 'none' : blocked.map(claimJobLabel).join(',')}`;
          }),
          `claims=${result.claims.length} source=${result.source}${ownerNote}${excludeNote}${feedNote}${feedSkippedNote}${jobNote}${divergedNote}${resultNote}${providerNote}${statusNote}${tierNote}${announcerNote}${excludeAnnouncerNote}${toNote}${priorityNote}${channelNote}${topicNote}${idNote}${pageNote} as-of=${result.asOf}`,
        ];
        const framed = frame === undefined ? undefined : frameBusClaims(frame as BusCli, lines);
        out(json ? JSON.stringify(framed === undefined ? result : { ...result, framed }) : framed ?? lines.join('\n'));
        return 0;
      }
      const claimKey = required('--key');
      const leaseMsRaw = one('--lease-ms');
      const leaseMs = leaseMsRaw === undefined ? undefined : integer(leaseMsRaw, '--lease-ms');
      let body: Record<string, unknown>;
      if (sub === 'acquire') {
        const owner = one('--owner') ?? self;
        if (!owner) throw new UsageError('--owner is required when PHM_AGENT_ID is not set.');
        if (leaseMs === undefined) throw new UsageError('--lease-ms is required.');
        body = { kind: 'work.claim', op: 'acquire', claimKey, owner, leaseMs };
      } else if (sub === 'renew') {
        if (leaseMs === undefined) throw new UsageError('--lease-ms is required.');
        body = { kind: 'work.claim', op: 'renew', claimKey, token: required('--token'), leaseMs };
      } else if (sub === 'release') {
        body = { kind: 'work.release', claimKey, token: required('--token'), outcome: required('--outcome') };
      } else {
        throw new UsageError('claim requires acquire, renew, release or list.');
      }
      const result: BusClaimResult = executeBusClaimBody(body, one('--id') ?? newBusClaimOpId(), { root: options.root })
        ?? { v: 2, status: 'invalid' };
      out(json ? JSON.stringify(result) : claimHuman(result));
      return busClaimExitCode(result);
    }
    throw new UsageError('Unknown agents bus command.');
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    err(json ? JSON.stringify({ error: 'invalid-argument', reason: error.message }) : `${error.message}\n${AGENTS_BUS_UNIFIED_HELP}`);
    return 2;
  }
}
