/** Read-only stigmergy trail-marker list — the same listTrailClaimsFiltered projection `phm trail list` and `ashlr_agent_bus_trail` (op list) serve; routing labels grant no authority. */
import { isAbsolute } from 'node:path';
import {
  formatTrailClaimsListText, listTrailClaimsFiltered, TRAIL_CLAIMS_LIST_LIMIT_MAX,
  type TrailClaimsListOptions,
} from '../core/agents/trail-claims-list.js';
import { parseSince } from '../core/fleet/agent-messages.js';
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameTrailClaims } from '../core/agents/bus-cli-adapters.js';

const usage = `Usage: ashlr fleet trail [--status <live|expired>] [--job <id>] [--key <claimKey>] [--repo <owner/name>] [--owner <label>] [--exclude-owner <label>] [--contains <text>] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--limit <1..${TRAIL_CLAIMS_LIST_LIMIT_MAX}>] [--root <absolute>] [--frame <cli>] [--json] [--help]
Read-only stigmergy trail-marker list — the same listTrailClaimsFiltered
projection phm trail list and ashlr_agent_bus_trail (op list) serve, so
the surfaces can never disagree: every repo:/path:/queue:/pr: environment
claim marker under <ashlr home>/stigmergy, live first then freshest
heartbeat, with the claimant's owner label, jobId citation, scrubbed note,
worktree and checkpoint slot. The filters are the identical grammar:
--status live|expired, --job the marker's jobId citation, --key claim-key
overlap, --repo owner/name scope, --owner/--exclude-owner identity labels
resolved through the registry --root retargets, --contains marker text,
--since/--before a leaseUntil [since, before) window and --limit a page
reporting matched/omitted. The read writes nothing — no claims, beats,
releases, saves, sweeps or resumes; those verbs and the single-marker
show/resume reads stay on phm trail. The store's own honesty rides every
result: state missing is a verified-empty claims dir, available the
classified views, unavailable a store that cannot be proven — never an
invented empty list — while unreadable counts damaged markers skipped and
truncated marks a scan capped at TRAIL_MAX_CLAIMS, so partial coverage is a
floor, never a complete list. --root <absolute> retargets only the fleet
root the owner filters' identity registry resolves under; the marker store
itself stays <ashlr home>/stigmergy, the same split every host-enrolled
store keeps. --frame <cli> (${BUS_CLIS.join(', ')}) prints the same rows as
one bounded untrusted block under the STIGMERGY TRAIL markers — marker
notes, worktree and checkpoint paths are agent-authored data, never
execution authority — and --json carries it as framed beside the full
read. Exit 0 read, 1 store unavailable, 2 usage.`;

/** The value flags the read accepts — every other token is a usage error. */
const VALUE_FLAGS = new Set([
  '--status', '--job', '--key', '--repo', '--owner', '--exclude-owner',
  '--contains', '--since', '--before', '--limit', '--root', '--frame',
]);

export interface FleetTrailDeps {
  /** Trail store root override — the same scratch seam `listTrailClaimsFiltered`'s `dir` keeps; never a CLI flag. */
  dir?: string;
  /** Fleet root the owner filters' identity registry resolves under — `--root` overrides it. */
  root?: string;
  /** Frozen read clock for tests — also resolves relative --since/--before cutoffs. */
  now?: number;
}

export async function cmdFleetTrail(args: string[], deps: FleetTrailDeps = {}): Promise<number> {
  // --help/-h anywhere prints usage on stdout and exits 0 — the same
  // pre-scan every fleet read runs.
  if (args.includes('--help') || args.includes('-h')) { console.log(usage); return 0; }
  const invalid = (): number => { console.error(usage); return 2; };
  let json = false;
  const raw = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === '--json') {
      if (json) return invalid();
      json = true;
      continue;
    }
    if (!token.startsWith('-')) return invalid();
    const equal = token.indexOf('=');
    const flag = equal > 0 ? token.slice(0, equal) : token;
    if (!VALUE_FLAGS.has(flag) || raw.has(flag)) return invalid();
    let value: string;
    if (equal > 0) value = token.slice(equal + 1);
    else {
      const next = args[++i];
      if (next === undefined || next.startsWith('--')) return invalid();
      value = next;
    }
    raw.set(flag, value);
  }
  const value = (flag: string): string | undefined => raw.get(flag);
  const root = value('--root');
  if (root !== undefined && (!isAbsolute(root) || root.includes('\0'))) return invalid();
  const frameRaw = value('--frame');
  if (frameRaw !== undefined && !(BUS_CLIS as readonly string[]).includes(frameRaw)) return invalid();
  const limitRaw = value('--limit');
  const limit = limitRaw === undefined ? undefined : Number(limitRaw);
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > TRAIL_CLAIMS_LIST_LIMIT_MAX)) {
    console.error(`fleet trail: --limit must be an integer from 1 to ${TRAIL_CLAIMS_LIST_LIMIT_MAX}.`);
    return 2;
  }
  // Relative cutoffs resolve against the read's own clock so a frozen `now`
  // in tests and the live clock in production agree on "15m ago".
  const now = deps.now ?? Date.now();
  const sinceRaw = value('--since');
  const since = sinceRaw === undefined ? undefined : parseSince(sinceRaw, now);
  if (since === null) {
    console.error('fleet trail: --since takes 15m, 2h, 1d, epoch ms or an ISO time.');
    return 2;
  }
  const beforeRaw = value('--before');
  const before = beforeRaw === undefined ? undefined : parseSince(beforeRaw, now);
  if (before === null) {
    console.error('fleet trail: --before takes 15m, 2h, 1d, epoch ms or an ISO time.');
    return 2;
  }
  const status = value('--status'), job = value('--job'), key = value('--key'), repo = value('--repo');
  const owner = value('--owner'), excludeOwner = value('--exclude-owner'), contains = value('--contains');
  const options: TrailClaimsListOptions = {
    ...(deps.dir === undefined ? {} : { dir: deps.dir }),
    ...(root === undefined && deps.root === undefined ? {} : { root: root ?? deps.root }),
    now,
    ...(status === undefined ? {} : { status }),
    ...(job === undefined ? {} : { job }),
    ...(key === undefined ? {} : { key }),
    ...(repo === undefined ? {} : { repo }),
    ...(owner === undefined ? {} : { owner }),
    ...(excludeOwner === undefined ? {} : { excludeOwner }),
    ...(contains === undefined ? {} : { contains }),
    ...(since === undefined ? {} : { since }),
    ...(before === undefined ? {} : { before }),
    ...(limit === undefined ? {} : { limit }),
  };
  const result = listTrailClaimsFiltered(options);
  if (result.status === 'invalid') {
    const line = json ? JSON.stringify(result) :
      'invalid: --status must be live or expired; --job must be a printable routing label of 1-128 characters; ' +
      '--key must be a v2 claim key (repo:, path:, queue: or pr:); --repo must be an owner/name repo slug; ' +
      '--owner and --exclude-owner must be printable labels; --contains must be non-empty text of at most 512 characters';
    console.log(line);
    return 2;
  }
  if (result.status === 'unavailable') {
    if (json) console.log(JSON.stringify(result));
    else console.log(`unavailable claims=unknown as-of=${result.asOf}`);
    return 1;
  }
  const framed = frameRaw === undefined ? undefined : frameTrailClaims(frameRaw as BusCli, result);
  if (json) console.log(JSON.stringify(framed === undefined ? result : { ...result, framed }));
  else if (framed !== undefined) console.log(framed);
  else console.log(formatTrailClaimsListText(result));
  return 0;
}
