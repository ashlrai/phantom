/** `ashlr fleet work-board` — list the recent work requests sitting in the
 * durable bus inbox, each classified RECEIVED / ASSIGNED / RUNNING / BLOCKED /
 * VERIFIED by the same evidence rule as `fleet work-trace`, so a Slack or
 * iMessage thread ref can be traced back to its hashed inbox id. Read-only:
 * no writes, no network; labels and tokens grant no authority. */
import { isAbsolute, join } from 'node:path';
import { ashlrHome } from '../core/cloud/store.js';
import { listWorkBoard, type WorkBoardItem } from '../core/comms/work-board.js';
import { scrubSecrets } from '../core/util/scrub.js';
import { WORK_ITEM_STATES, type WorkItemState } from '../core/comms/work-item-state.js';
import { parseSince } from '../core/fleet/agent-messages.js';
import { BUS_PRIORITIES, type BusPriority } from '../core/fleet/bus-envelope.js';
import { WORK_RESULT_OUTCOMES, parseClaimKey, type WorkResultOutcome } from '../core/agents/bus-v2-schema.js';
import { busReadContains } from '../core/agents/bus-unified.js';
import { busWorkFeedRepoKey } from '../core/agents/bus-work-feed-read.js';
import { agentChannelNameSchema } from '../core/agents/bus-identity.js';
import { frameFleetWorkBoard, getBusCliAdapter } from '../core/agents/bus-cli-adapters.js';

const usage = 'Usage: ashlr fleet work-board [--root <absolute>] [--thread <channel_ref>] [--state <RECEIVED|ASSIGNED|RUNNING|BLOCKED|VERIFIED>] [--since <15m|2h|1d|epoch-ms|ISO>] [--before <15m|2h|1d|epoch-ms|ISO>] [--channel <name>] [--topic <topic>] [--id <envelope-id>] [--to <ref>] [--with <ref>] [--from <ref>] [--exclude-from <ref>] [--priority P0..P3] [--job <id>] [--body-kind <kind>] [--result <reserved|admitted|complete|failed>] [--key <claimKey>] [--repo <owner/name>] [--contains <text>] [--limit <1..100>] [--frame <cli>] [--json]\n'
  + 'Prints one line per request: ID STATE as-of=... source=... owner-missing=... owner=... claim=... channel=... ref=...,\n'
  + 'BLOCKED and VERIFIED rows append their available dependency or proof fields.\n'
  + 'then a footer: items=N truncated=yes|no inbox=ok|unavailable as-of=<now>, plus claims=missing|unavailable\n'
  + 'when the claims table is absent or unreadable (a validated table, even an empty one, prints no claims token)\n'
  + 'and skipped=N when the settled inbox scan skipped N damaged retained rows — partial coverage, never a\n'
  + 'verified zero; an unreadable store reports inbox=unavailable with no skipped count.\n'
  + '--state keeps only items the shared classifier placed in that state; --since/--before keep only requests whose\n'
  + 'recorded receivedAt falls inside the [since, before) window — since inclusive, before exclusive, the same bound\n'
  + 'every bus read applies. --channel keeps only requests addressed to group:<name>:* — the room\'s whole traffic\n'
  + 'under every topic — and --topic keeps only requests addressed to a well-formed group:<room>:<topic> label\n'
  + 'carrying that exact topic component, composing into one room AND one topic; both decide on the request\'s own\n'
  + 'to label with no registry dependence, the same raw rules every other bus read\'s --channel/--topic applies.\n'
  + '--id keeps only the request whose own wire id is strictly equal, the same exact-envelope match every bus\n'
  + 'read\'s --id applies. --to keeps only requests addressed to that agent under the shared pending-address rule\n'
  + 'bus next claims by, --with keeps only the two-way exchange the --to agent and one peer name — either\n'
  + 'direction on the request\'s to/from labels, the same pairwise rule every bus --with read applies, and it\n'
  + 'requires --to — while --from/--exclude-from keep or drop one sender identity, --priority one P0..P3 band,\n'
  + '--job requests naming one job, --body-kind one exact body discriminator, --result one work.result outcome,\n'
  + '--key requests whose body declares a claim key overlapping that v2 claim key — the same claimKeysOverlap\n'
  + 'verdict every other bus read\'s key filter applies, a body declaring no key never matching — --repo\n'
  + 'requests whose body provably scopes to that owner/name repo — the same busBodyRepoMatch verdict every\n'
  + 'other bus read\'s repo filter applies, a body naming no repo never matching — and\n'
  + '--contains a case-insensitive substring of the scrubbed one-line summary — the same shared bus-read\n'
  + 'filters every other bus read applies, decided on each request envelope\'s own fields. The board lists\n'
  + 'requests only, so the reply-citation filter never applies — every listed request is by definition not a\n'
  + 'reply — and --thread here is the channel_ref scope, not the v2 body thread label the flag name carries\n'
  + 'on other bus reads. The footer then also prints state=<S> and matched=<n>,\n'
  + 'the true filtered total across the whole settled scan, so items may be a newest-first slice of it.\n'
  + '--frame <cli> (claude, codex, devin, cursor or grok) prints the same item rows and footer as one bounded\n'
  + 'block marked untrusted under BEGIN/END UNTRUSTED AGENT BUS WORK BOARD markers — every row is a request\n'
  + 'envelope\'s routing labels and claim coordinates, data only and never execution authority — with --json\n'
  + 'carrying it as framed beside the full projection and the cut stated when the 32 KiB bound clips the page.\n'
  + 'Read-only.';

function resultText(item: WorkBoardItem): string {
  const result = item.result;
  if (!result) return '';
  // eslint-disable-next-line no-control-regex
  const clean = (value: string) => scrubSecrets(value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim()).slice(0, 200);
  if (item.state === 'BLOCKED' && result.kind === 'blocked') return ` dependency=${clean(result.dependency)}`;
  if (item.state !== 'VERIFIED' || result.kind !== 'verified') return '';
  return [result.pr === null ? '' : ` pr=${result.pr}`,
    ...(['head', 'tests', 'artifact'] as const).map(key => result[key] === null ? '' : ` ${key}=${clean(result[key])}`)].join('');
}

/** The shared `15m|2h|1d|epoch-ms|ISO` grammar every bus read's time flag
 * takes, resolved to a non-negative safe epoch-ms bound or null. */
function timeBound(value: string): number | null {
  const ms = parseSince(value);
  return ms !== null && Number.isSafeInteger(ms) && ms >= 0 ? ms : null;
}

export async function cmdFleetWorkBoard(args: string[]): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) { console.log(usage); return 0; }
  // --json answers the standard read-only command envelope on stdout —
  // {schemaVersion, command, readOnly, error:{code,message,fix}} — the same
  // refusal shape the fleet-read verbs print, read off raw argv since the
  // failing token can precede the flag; stderr keeps the prose usage and
  // exit stays 2.
  const invalid = (): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schemaVersion: 1, command: 'work-board', readOnly: true,
      error: { code: 'usage', message: usage.split('\n')[0], fix: 'Run: phm fleet work-board --help' } }));
    console.error(usage); return 2;
  };
  let root: string | undefined, thread: string | undefined, limit: number | undefined, state: WorkItemState | undefined,
    since: number | undefined, before: number | undefined, channel: string | undefined, topic: string | undefined,
    id: string | undefined, to: string | undefined, withPeer: string | undefined, from: string | undefined, excludeFrom: string | undefined,
    priority: BusPriority | undefined, job: string | undefined, bodyKind: string | undefined,
    result: WorkResultOutcome | undefined, claimKey: string | undefined, repo: string | undefined, contains: string | undefined, frame: string | undefined, json = false;
  for (let i = 0; i < args.length; i++) {
    const key = args[i]!;
    if (key === '--json' && !json) { json = true; continue; }
    if (key !== '--root' && key !== '--thread' && key !== '--limit' && key !== '--state'
      && key !== '--since' && key !== '--before' && key !== '--channel' && key !== '--topic' && key !== '--id'
      && key !== '--to' && key !== '--with' && key !== '--from' && key !== '--exclude-from' && key !== '--priority'
      && key !== '--job' && key !== '--body-kind' && key !== '--result' && key !== '--key' && key !== '--repo' && key !== '--contains' && key !== '--frame') {
      return invalid();
    }
    const value = args[++i];
    if (!value || value.startsWith('--')) { return invalid(); }
    if (key === '--root' && root === undefined) root = value;
    else if (key === '--thread' && thread === undefined) thread = value;
    else if (key === '--channel' && channel === undefined && agentChannelNameSchema.safeParse(value).success) channel = value;
    else if (key === '--topic' && topic === undefined && agentChannelNameSchema.safeParse(value).success) topic = value;
    else if (key === '--id' && id === undefined && /^[\x21-\x7e]{1,128}$/.test(value)) id = value;
    else if (key === '--to' && to === undefined && /^[\x21-\x7e]{1,128}$/.test(value)) to = value;
    else if (key === '--with' && withPeer === undefined && /^[\x21-\x7e]{1,128}$/.test(value)) withPeer = value;
    else if (key === '--from' && from === undefined && /^[\x21-\x7e]{1,128}$/.test(value)) from = value;
    else if (key === '--exclude-from' && excludeFrom === undefined && /^[\x21-\x7e]{1,128}$/.test(value)) excludeFrom = value;
    else if (key === '--job' && job === undefined && /^[\x21-\x7e]{1,128}$/.test(value)) job = value;
    else if (key === '--body-kind' && bodyKind === undefined && /^[\x21-\x7e]{1,128}$/.test(value)) bodyKind = value;
    else if (key === '--priority' && priority === undefined && (BUS_PRIORITIES as readonly string[]).includes(value)) priority = value as BusPriority;
    else if (key === '--result' && result === undefined && (WORK_RESULT_OUTCOMES as readonly string[]).includes(value)) result = value as WorkResultOutcome;
    else if (key === '--key' && claimKey === undefined && parseClaimKey(value) !== undefined) claimKey = value;
    else if (key === '--repo' && repo === undefined && busWorkFeedRepoKey(value) !== undefined) repo = busWorkFeedRepoKey(value);
    else if (key === '--contains' && contains === undefined && busReadContains(value) !== null) contains = value;
    else if (key === '--frame' && frame === undefined) frame = value;
    else if (key === '--state' && state === undefined && (WORK_ITEM_STATES as readonly string[]).includes(value)) state = value as WorkItemState;
    else if (key === '--limit' && limit === undefined && /^\d+(?![\s\S])/.test(value)
      && Number(value) >= 1 && Number(value) <= 100) limit = Number(value);
    else if (key === '--since' && since === undefined) {
      const ms = timeBound(value);
      if (ms === null) { return invalid(); }
      since = ms;
    }
    else if (key === '--before' && before === undefined) {
      const ms = timeBound(value);
      if (ms === null) { return invalid(); }
      before = ms;
    }
    else { return invalid(); }
  }
  if (root !== undefined && (!isAbsolute(root) || root.includes('\0'))) { return invalid(); }
  // `with`+`to` is the exchange read: with no addressed agent there is no
  // exchange for the peer to pair with — the same rule every bus `--with`
  // surface enforces before any store read.
  if (withPeer !== undefined && to === undefined) { return invalid(); }
  const adapter = frame === undefined ? undefined : getBusCliAdapter(frame);
  if (frame !== undefined && adapter === undefined) { return invalid(); }
  const now = Date.now();
  const board = listWorkBoard({ root: root ?? join(ashlrHome(), 'fleet'), now, limit, channelRef: thread, state,
    ...(since === undefined ? {} : { since }), ...(before === undefined ? {} : { before }),
    ...(channel === undefined ? {} : { channel }), ...(topic === undefined ? {} : { topic }),
    ...(id === undefined ? {} : { id }), ...(to === undefined ? {} : { to }),
    ...(withPeer === undefined ? {} : { with: withPeer }),
    ...(from === undefined ? {} : { from }), ...(excludeFrom === undefined ? {} : { excludeFrom }),
    ...(priority === undefined ? {} : { priority }), ...(job === undefined ? {} : { job }),
    ...(bodyKind === undefined ? {} : { bodyKind }), ...(result === undefined ? {} : { result }),
    ...(claimKey === undefined ? {} : { key: claimKey }),
    ...(repo === undefined ? {} : { repo }),
    ...(contains === undefined ? {} : { contains }) });
  const asOf = new Date(now).toISOString();
  if (adapter !== undefined) {
    const framed = frameFleetWorkBoard(adapter.cli, boardLines(board, asOf, since, before));
    console.log(json ? JSON.stringify({ ...board, asOf, framed }) : framed);
    return 0;
  }
  if (json) { console.log(JSON.stringify({ ...board, asOf })); return 0; }
  for (const line of boardLines(board, asOf, since, before)) console.log(line);
  return 0;
}

/** The board's display lines: one row per request and the honest footer —
 * the same text the human read prints and `--frame` carries inside its
 * untrusted block. */
function boardLines(board: ReturnType<typeof listWorkBoard>, asOf: string,
  since: number | undefined, before: number | undefined): string[] {
  const lines: string[] = [];
  for (const item of board.items) {
    lines.push(`${item.id} ${item.state} as-of=${item.asOf} source=${item.source} `
      + `owner-missing=${item.missing.includes('named owner') ? 'yes' : 'no'} `
      + `owner=${item.owner ?? 'unknown'} claim=${item.claimReceipt ?? 'unknown'} `
      + `channel=${item.channel} ref=${item.channelRef ?? 'none'}` + resultText(item));
  }
  // The claims table state rides the footer only when it is not the nominal
  // readable state, so a missing or unreadable table can never pass as
  // verified absence of ownership; 'available' keeps the legacy footer.
  const claimsNote = board.claims !== undefined && board.claims !== 'available' ? ` claims=${board.claims}` : '';
  // `skipped` rides the footer only when the settled scan actually dropped
  // damaged rows, so a clean board keeps the legacy footer while partial
  // coverage can never pass as complete; 'unavailable' carries no count.
  const skippedNote = board.skipped !== undefined && board.skipped > 0 ? ` skipped=${board.skipped}` : '';
  const stateNote = board.state === undefined ? '' : ` state=${board.state}`;
  // `matched` rides any narrowing filter — state or a time window — so a
  // since/before read reports the true filtered total just like --state does.
  const matchedNote = board.matched === undefined ? '' : ` matched=${board.matched}`;
  const windowNote = `${since === undefined ? '' : ` since=${new Date(since).toISOString()}`}`
    + `${before === undefined ? '' : ` before=${new Date(before).toISOString()}`}`;
  lines.push(`items=${board.items.length}${stateNote}${matchedNote}${windowNote} truncated=${board.truncated ? 'yes' : 'no'} inbox=${board.inbox} as-of=${asOf}${claimsNote}${skippedNote}`);
  return lines;
}
