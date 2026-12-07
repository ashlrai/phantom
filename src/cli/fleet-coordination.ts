/** Local-only advisory ledger commands. No worker/dispatch imports belong here. */
import {
  claimFleetWork, handoffFleetClaim, postFleetMessage, proposeFleetAssignment,
  readFleetBoard, releaseFleetClaim,
} from '../core/fleet/coordination.js';

import { returnFleetClaim } from '../core/fleet/coordination-return.js';
import { parseCoordinationBoardFilters, projectCoordinationBoard } from '../core/fleet/coordination-board-view.js';
import { parseCoordinationInboxFilters, projectCoordinationInbox } from '../core/fleet/coordination-inbox.js';
import { parseCoordinationClaimsFilters, projectCoordinationClaims } from '../core/fleet/coordination-claims-view.js';
import { type CoordinationInboxFilters } from '../core/fleet/coordination-inbox.js';

import { parseCoordinationReturnsFilters, projectCoordinationReturns } from '../core/fleet/coordination-returns-view.js';

import { claimNoticeDir, claimNoticePaths } from '../core/fleet/claim-notice-send.js';
import { appendClaimThreadBinding, validateClaimThreadKey } from '../core/fleet/claim-thread-binding-write.js';
import { COORDINATION_CLAIM_FLAGS, COORDINATION_CLAIMS_HELP, readFleetCoordinationClaimsCommand } from './fleet-coordination-claims.js';

const USAGE = 'Usage: ashlr fleet coordination <claim|release|return|returns|claims|handoff|board|post|inbox|assign> [options]';
const USAGE = 'Usage: ashlr fleet coordination <claim|claims|release|return|returns|handoff|board|post|inbox|assign> [options]';
const USAGE = 'Usage: ashlr fleet coordination <claim|release|return|claims|returns|handoff|board|post|inbox|assign> [options]';
export const FLEET_COORDINATION_HELP = [
  USAGE,
  '  claim --repo owner/repo --task "work" --agent name [--ttl-seconds 3600] [--thread <slack:T:C:ts | T/C/ts>] [--json] — binds the claim\'s ASSIGNED/RELEASED/BLOCKED/VERIFIED notices to that thread; local state, not authority.',
  '  claims [--id <claim-id>] [--agent name] [--repo owner/name] [--since <15m|2h|1d|ISO|epoch>] [--before <when>] [--contains text] [--json] — live coordination claims, newest first (at most 50, task capped at 200 characters); advisory, never authority. The filters narrow the live-claim set before the newest-50 page, so a filtered read reaches claims the unfiltered cap hides and matched/omitted keep the bounded page honest: --id keeps one exact claim id, --agent one exact coordination agent label (matched exactly, never resolved through the bus registry), --repo one repo (case-insensitive), --since/--before keep claims inside one [since, before) window on their claimedAt stamp, --contains keeps claims whose id, repo, task or agent carries the text (case-insensitive). expiredClaims still reports the board\'s expired total — the filters narrow live claims only.',
  '  release <claim-id> --agent name --lease <lease> [--json]',
  '  return <claim-id> --agent name --lease <lease> (--pr n --head sha | --tests text | --artifact text | --blocked dependency) [--ttl-seconds 86400] [--json] — evidence, not authority; does not merge, verify or close anything; agent labels do not authenticate senders (the lease fences only release).',
  '  handoff <claim-id> --agent name --lease <lease> --to name [--ttl-seconds 3600] [--json]',
  '  board [--id <id>] [--from <label>] [--exclude-from <label>] [--to <label>] [--agent <label>] [--repo owner/name] [--since <15m|2h|1d|ISO|epoch>] [--before <when>] [--contains text] [--json] — ids and labels match exactly, repo and text ignore case, and times use a [since, before) window. Positive filters require the field on the row. --agent matches claim owners, --to matches recipients, and --exclude-from removes messages by that sender. expiredClaims remains unfiltered.',
  '  board [--json]',
  '  claims [--claim <id>] [--repo owner/name] [--agent name] [--since <15m|2h|1d|ISO|epoch>] [--before <when>] [--contains text] [--json] — live claims, newest first; advisory ownership, not authority. The filters narrow the live set before the newest-50 page, so a filtered read reaches claims the unfiltered cap hides: --claim keeps one claim id, --repo one repo (case-insensitive), --agent one owner label, --since/--before keep claims inside one [since, before) window on their claimedAt stamp, --contains keeps claims whose repo, task or agent text carries the text (case-insensitive).',
  '  returns [--claim <id>] [--repo owner/name] [--result VERIFIED|BLOCKED] [--from name] [--since <15m|2h|1d|ISO|epoch>] [--before <when>] [--contains text] [--json] — RESULT receipts from coordination return, newest first; evidence, not authority. The filters narrow the parsed set before the newest-50 page, so a filtered read reaches receipts the unfiltered cap hides: --claim keeps one claim id\'s receipts, --repo one repo (case-insensitive), --result one verdict, --from one sender label, --since/--before keep receipts inside one [since, before) window on their at stamp, --contains keeps receipts whose repo, verdict, evidence kind or evidence text carries the text (case-insensitive).',
  COORDINATION_CLAIMS_HELP,
  '  claims [--agent name] [--exclude-agent name] [--repo owner/name] [--id id] [--since <15m|2h|1d|ISO|epoch>] [--before <when>] [--contains text] [--json] — live advisory claims, newest first; --agent keeps one owner label\'s holds and --exclude-agent drops them (exact coordination names, never resolved through the bus registry), --repo one repo (case-insensitive), --id one exact claim id, --since/--before keep claims inside one [since, before) window on their claimedAt stamp, --contains keeps claims whose id, repo, task or agent text carries the text (case-insensitive). The filters narrow the live set before the newest-50 page and matched/omitted report the filtered truncation — both stay null under an unknown ledger. Advisory only; grants no execution authority.',
  '  board [--json]',
  '  returns [--claim <id>] [--repo owner/name] [--result VERIFIED|BLOCKED] [--from name] [--exclude-from name] [--since <15m|2h|1d|ISO|epoch>] [--before <when>] [--contains text] [--json] — RESULT receipts from coordination return, newest first; evidence, not authority. The filters narrow the parsed set before the newest-50 page, so a filtered read reaches receipts the unfiltered cap hides: --claim keeps one claim id\'s receipts, --repo one repo (case-insensitive), --result one verdict, --from one sender label, --exclude-from drops every receipt that sender label posted (the same exact-label exclusion the sibling inbox read shares; a sender both included and excluded matches nothing), --since/--before keep receipts inside one [since, before) window on their at stamp, --contains keeps receipts whose repo, verdict, evidence kind or evidence text carries the text (case-insensitive).',
  '  post --from name --to name --message "text" [--id id] [--ttl-seconds 3600] [--json]',
  '  inbox --agent name [--from sender] [--exclude-from sender] [--id <id>] [--kind message|proposal] [--repo owner/name] [--since <15m|2h|1d|ISO|epoch>] [--before <when>] [--contains text] [--json] — filters narrow the addressed read: --from keeps posts one sender label wrote (proposals carry no sender and drop out), --exclude-from drops that sender\'s posts while proposals stay listed, --id keeps only the row whose own id strictly equals it, --kind keeps only messages or only proposals, --repo keeps only proposals on that owner/name repo compared case-insensitively (messages record no repo and drop out), --since/--before keep records inside one [since, before) window on their at stamp, --contains keeps messages whose body and proposals whose repo+task carry the text (case-insensitive). Each class returns the oldest 50 matches in ledger order. coverage.messages and coverage.proposals report matched and omitted counts, with nulls for an unknown ledger.',
  '  inbox --agent name [--from sender] [--exclude-from sender] [--since <15m|2h|1d|ISO|epoch>] [--before <when>] [--contains text] [--json] — filters narrow the addressed read: --from keeps posts one sender label wrote (proposals carry no sender and drop out), --exclude-from drops posts one sender label wrote under the same exact match (proposals carry no sender, so an exclusion read keeps them; naming one label in both matches no message), --since/--before keep records inside one [since, before) window on their at stamp, --contains keeps messages whose body and proposals whose repo+task carry the text (case-insensitive).',
  '  board [--json]',
  '  returns [--claim <id>] [--repo owner/name] [--result VERIFIED|BLOCKED] [--from name] [--exclude-from name] [--since <15m|2h|1d|ISO|epoch>] [--before <when>] [--contains text] [--json] — RESULT receipts from coordination return, newest first; evidence, not authority. The filters narrow the parsed set before the newest-50 page, so a filtered read reaches receipts the unfiltered cap hides: --claim keeps one claim id\'s receipts, --repo one repo (case-insensitive), --result one verdict, --from one sender label, --exclude-from drops receipts one sender label posted (the inverted twin of --from, composing after it), --since/--before keep receipts inside one [since, before) window on their at stamp, --contains keeps receipts whose repo, verdict, evidence kind or evidence text carries the text (case-insensitive).',
  '  claims [--id <claim-id>] [--repo owner/name] [--agent name] [--since <15m|2h|1d|ISO|epoch>] [--before <when>] [--contains text] [--json] — live advisory claims, newest first; the same filters narrow the live set before the newest-50 page, so a filtered read reaches claims the unfiltered cap hides: --id keeps one claim id, --repo one repo (case-insensitive), --agent claims one holder label (a coordination name, never resolved through the bus registry), --since/--before keep claims inside one [since, before) window on their claimedAt stamp, --contains keeps claims whose repo or displayed task text carries the text (case-insensitive).',
  '  post --from name --to name --message "text" [--id id] [--ttl-seconds 3600] [--json]',
  '  inbox --agent name [--from sender] [--exclude-from sender] [--since <15m|2h|1d|ISO|epoch>] [--before <when>] [--contains text] [--json] — filters narrow the addressed read: --from keeps posts one sender label wrote (proposals carry no sender and drop out), --exclude-from drops posts one sender label wrote while proposals stay listed (no sender is recorded to exclude — the inverted twin of --from), --since/--before keep records inside one [since, before) window on their at stamp, --contains keeps messages whose body and proposals whose repo+task carry the text (case-insensitive).',
  '  inbox --agent name [--from sender] [--since <15m|2h|1d|ISO|epoch>] [--before <when>] [--contains text] [--json] — filters narrow the addressed read: --from keeps posts one sender label wrote (proposals carry no sender and drop out), --since/--before keep records inside one [since, before) window on their at stamp, --contains keeps messages whose body and proposals whose repo+task carry the text (case-insensitive). Each class lists the first 50 pending rows oldest-first; coverage.messages/coverage.proposals report matched (the filtered total) and omitted (the rows the cap hid), null while the ledger state is unknown.',
  '  assign --repo owner/repo --task "work" --to name [--ttl-seconds 3600] [--json]',
  'Claims coordinate only. Assign proposes work and never spawns an agent.',
  'Keep the lease from claim/handoff private; it fences release and later handoffs.',
].join('\n');
const VALUES: Record<string, string[]> = {
  claim: ['--repo', '--task', '--agent', '--ttl-seconds', '--thread'], claims: ['--id', '--agent', '--repo', '--since', '--before', '--contains'],
  release: ['--agent', '--lease'],
  return: ['--agent', '--lease', '--pr', '--head', '--tests', '--artifact', '--blocked', '--ttl-seconds'],
  handoff: ['--agent', '--lease', '--to', '--ttl-seconds'],
  board: ['--id', '--from', '--exclude-from', '--to', '--agent', '--repo', '--since', '--before', '--contains'],
  handoff: ['--agent', '--lease', '--to', '--ttl-seconds'], board: [],
  claims: ['--claim', '--repo', '--agent', '--since', '--before', '--contains'],
  returns: ['--claim', '--repo', '--result', '--from', '--since', '--before', '--contains'],
  claims: COORDINATION_CLAIM_FLAGS,
  post: ['--from', '--to', '--message', '--id', '--ttl-seconds'], inbox: ['--agent', '--from', '--exclude-from', '--id', '--kind', '--repo', '--since', '--before', '--contains'],
  post: ['--from', '--to', '--message', '--id', '--ttl-seconds'], inbox: ['--agent', '--from', '--exclude-from', '--since', '--before', '--contains'],
  claims: ['--agent', '--exclude-agent', '--repo', '--id', '--since', '--before', '--contains'],
  handoff: ['--agent', '--lease', '--to', '--ttl-seconds'], board: [],
  returns: ['--claim', '--repo', '--result', '--from', '--exclude-from', '--since', '--before', '--contains'],
  claims: ['--id', '--repo', '--agent', '--since', '--before', '--contains'],
  post: ['--from', '--to', '--message', '--id', '--ttl-seconds'], inbox: ['--agent', '--from', '--since', '--before', '--contains'],
  handoff: ['--agent', '--lease', '--to', '--ttl-seconds'], board: [],
  returns: ['--claim', '--repo', '--result', '--from', '--exclude-from', '--since', '--before', '--contains'],
  post: ['--from', '--to', '--message', '--id', '--ttl-seconds'], inbox: ['--agent', '--from', '--exclude-from', '--since', '--before', '--contains'],
  assign: ['--repo', '--task', '--to', '--ttl-seconds'],
};
export async function cmdFleetCoordination(args: string[], deps: { runsRoot?: string; now?: () => number } = {}): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) { console.log(FLEET_COORDINATION_HELP); return 0; }
  const [sub, ...rest] = args;
  const allowed = sub === undefined ? undefined : VALUES[sub];
  const values: Record<string, string> = {};
  const positional: string[] = [];
  const json = rest.includes('--json');
  const invalid = (): number => { console.error('Invalid fleet coordination arguments.\n' + FLEET_COORDINATION_HELP); return 2; };
  if (!allowed) return invalid();
  let jsonSeen = false;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === '--json') { if (jsonSeen) return invalid(); jsonSeen = true; continue; }
    if (allowed.includes(arg)) {
      const value = rest[++i];
      if (values[arg] !== undefined || !value || value.startsWith('--')) return invalid();
      values[arg] = value;
    } else if (arg.startsWith('-')) return invalid();
    else positional.push(arg);
  }
  if (positional.length !== ((sub === 'release' || sub === 'handoff' || sub === 'return') ? 1 : 0)) return invalid();
  const ttl = values['--ttl-seconds'];
  if (ttl !== undefined && !/^[1-9]\d{0,5}$/.test(ttl)) return invalid();
  const ttlMs = ttl === undefined ? undefined : Number(ttl) * 1000;
  const value = (name: string): string => values[`--${name}`] ?? '';
  const output = (result: unknown): void => {
    // Structured local output makes explicit unknown/error states visible in both modes.
    console.log(JSON.stringify(result, null, json ? undefined : 2));
  };
  if (sub === 'claims') {
    const now = (deps.now ?? Date.now)();
    const parsed = parseCoordinationClaimsFilters({ claim: values['--claim'], repo: values['--repo'],
      agent: values['--agent'], since: values['--since'], before: values['--before'],
      contains: values['--contains'] }, now);
    if (!parsed.ok) return invalid();
    const result = projectCoordinationClaims(readFleetBoard({ reap: false, now }), now, parsed.filters);
    output(result);
    return result.state === 'known' ? 0 : 1;
  }
  if (sub === 'returns') {
    const now = (deps.now ?? Date.now)();
    const parsed = parseCoordinationReturnsFilters({ claim: values['--claim'], repo: values['--repo'],
      result: values['--result'], from: values['--from'], excludeFrom: values['--exclude-from'],
      since: values['--since'], before: values['--before'], contains: values['--contains'] }, now);
    if (!parsed.ok) return invalid();
    const result = projectCoordinationReturns(readFleetBoard({ reap: false, now }), now, parsed.filters);
    output(result);
    return result.state === 'known' ? 0 : 1;
  }
  if (sub === 'claims') {
    const result = readFleetCoordinationClaimsCommand(values, (deps.now ?? Date.now)());
    if (result === null) return invalid();
    output(result);
    return result.state === 'known' ? 0 : 1;
  }
  if (sub === 'board') {
    const now = (deps.now ?? Date.now)();
    const parsed = parseCoordinationClaimsFilters({ agent: values['--agent'], excludeAgent: values['--exclude-agent'],
      repo: values['--repo'], id: values['--id'], since: values['--since'],
      before: values['--before'], contains: values['--contains'] }, now);
    const now = (deps.now ?? Date.now)();
    const parsed = parseCoordinationClaimsFilters({ id: values['--id'], agent: values['--agent'],
      repo: values['--repo'], since: values['--since'], before: values['--before'],
      contains: values['--contains'] }, now);
    const now = (deps.now ?? Date.now)();
    const parsed = parseCoordinationClaimsFilters({ id: values['--id'], repo: values['--repo'],
      agent: values['--agent'], since: values['--since'],
      before: values['--before'], contains: values['--contains'] }, now);
    if (!parsed.ok) return invalid();
    const result = projectCoordinationClaims(readFleetBoard({ reap: false, now }), now, parsed.filters);
    output(result);
    return result.state === 'known' ? 0 : 1;
  }
  if (sub === 'board' || sub === 'inbox') {
    if (sub === 'inbox' && !value('agent')) return invalid();
    const now = (deps.now ?? Date.now)();
    const parsed = parseCoordinationBoardFilters({ id: values['--id'], from: values['--from'],
      excludeFrom: values['--exclude-from'], to: values['--to'], agent: values['--agent'],
      repo: values['--repo'], since: values['--since'], before: values['--before'],
      contains: values['--contains'] }, now);
    if (!parsed.ok) return invalid();
    const result = projectCoordinationBoard(readFleetBoard({ reap: false, now }), parsed.filters);
    output(result);
    return result.state === 'known' ? 0 : 1;
  }
  if (sub === 'inbox') {
    const agent = value('agent');
    if (!agent) return invalid();
    const now = (deps.now ?? Date.now)();
    const parsed = parseCoordinationInboxFilters({ from: values['--from'],
      excludeFrom: values['--exclude-from'], id: values['--id'], kind: values['--kind'], repo: values['--repo'],
      since: values['--since'], before: values['--before'], contains: values['--contains'] }, now);
    if (!parsed.ok) return invalid();
    const result = projectCoordinationInbox(readFleetBoard({ reap: false, now }), agent, parsed.filters);
    output(result);
    return result.state === 'known' ? 0 : 1;
    let filters: CoordinationInboxFilters | undefined;
    if (sub === 'inbox') {
      const parsed = parseCoordinationInboxFilters({ from: values['--from'], excludeFrom: values['--exclude-from'],
        since: values['--since'], before: values['--before'], contains: values['--contains'] }, now);
      if (!parsed.ok) return invalid();
      filters = parsed.filters;
    }
    const board = readFleetBoard({ reap: false, now });
    output(sub === 'board' ? board : projectCoordinationInbox(board, value('agent'), filters));
    return board.state === 'known' ? 0 : 1;
  }
  if (sub === 'return') {
    const result = returnFleetClaim({ id: positional[0]!, agent: value('agent'), lease: value('lease'),
      pr: values['--pr'], head: values['--head'], tests: values['--tests'], artifact: values['--artifact'], blocked: values['--blocked'], ttlMs });
    output(result);
    return result.ok ? 0 : result.outcome === 'invalid-input' ? 2 : 1;
  }
  const threadKey = values['--thread'];
  if (threadKey !== undefined && !validateClaimThreadKey(threadKey)) return invalid();
  if (sub === 'claim' && threadKey !== undefined) {
    const result = claimFleetWork({ repo: value('repo'), task: value('task'), agent: value('agent'), ttlMs });
    if (!result.ok) {
      output(result);
      return result.error === 'invalid-input' ? 2 : 1;
    }
    const { claim } = result.value;
    const binding = appendClaimThreadBinding(claimNoticePaths(claimNoticeDir(deps.runsRoot)).bindings,
      { claimId: claim.id, repo: claim.repo, threadKey }, (deps.now ?? Date.now)());
    output({ ...result, threadBinding: binding.ok
      ? { ok: true, status: binding.status } : { ok: false, reason: binding.reason } });
    return binding.ok ? 0 : 1;
  }
  const result = sub === 'claim' ? claimFleetWork({ repo: value('repo'), task: value('task'), agent: value('agent'), ttlMs })
    : sub === 'release' ? releaseFleetClaim({ id: positional[0]!, agent: value('agent'), lease: value('lease') })
      : sub === 'handoff' ? handoffFleetClaim({ id: positional[0]!, agent: value('agent'), lease: value('lease'), to: value('to'), ttlMs })
        : sub === 'post' ? postFleetMessage({ from: value('from'), to: value('to'), body: value('message'), id: values['--id'], ttlMs })
          : proposeFleetAssignment({ repo: value('repo'), task: value('task'), to: value('to'), ttlMs });
  output(result);
  return result.ok ? 0 : result.error === 'invalid-input' ? 2 : 1;
}
