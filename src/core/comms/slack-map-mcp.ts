/**
 * Comms Slack-map MCP adapter: the offline mapping dry-run —
 * `buildSlackMapReport`, the same projection `phm channels slack map
 * --json` prints. Served twice off this one implementation:
 * `fleet_slack_map` on the isolated phantom-fleet server (through the
 * `src/mcp/fleet-slack-map.ts` shim) and `ashlr_comms_slack_map` on the
 * native `phm mcp` gateway (`handleCommsSlackMapTool`), so the two
 * surfaces can never disagree on an argument rule, a filter's meaning
 * or a degraded read's verdict.
 *
 * `ashlr_comms_slack_status` reports the whole bridge status — config
 * state, journal buckets, reply-binding counters, work items, the next
 * step — and `ashlr_comms_slack_evidence`/`ashlr_comms_slack_replies`
 * answer one thread's receipts and the reply counters; none answers
 * the dry-run questions "which Slack channel does this bus topic route
 * to, which topic↔channel mappings exist, and would the audience gates
 * plus send policy admit a post to the mapped channel" in one call, so
 * an MCP-connected agent on the native gateway had to shell out to
 * `phm channels slack map` or reach for the isolated fleet server.
 *
 * The report keeps the CLI contract verbatim: `v`/`dryRun`/`at`, the
 * config parse state and path (reduced to its basename, never an
 * absolute host path), the bridge id/teamId, every `topic <-> channel`
 * mapping with its thread-ref example, the ordered `audienceGates`
 * names, the `route` verdict when `topic` is given (`ok` with the
 * resolved channel, or refused `unmapped-topic`), the evaluated
 * `audience` result and `sendPolicy` verdict when a `snapshot` is
 * given AND `topic` resolves to a mapped channel — the same rule the
 * CLI applies, where `map --snapshot` without `--topic` (or with an
 * unmapped one) evaluates no audience — `comms.confirmedByMason`, the
 * `memberCap` and the fixed dry-run note. Offline only: no socket, no
 * Web API call, no credential read, no post — the report is evidence,
 * never send authority.
 *
 * Arguments map onto the CLI flags: `topic` is `--topic` under the same
 * rule — a non-blank string, anything else refused before the read —
 * and `snapshot` is the `--snapshot <file>` JSON object taken inline:
 * the same `{conversation, members}` shape (plus the optional
 * `complete` flag the live `observeSlackAudience` sets and the file
 * read does not carry) validated structurally exactly as the CLI's
 * `readSnapshot` validates the file — a non-object, an array, a
 * missing/non-object `conversation`, a non-array `members` or a
 * non-object member all refuse — and bounded to the same 1 MiB the
 * file read caps at. Every other key — caller roots, paths, working
 * directories, clocks, send/enqueue/claim/probe options — is refused
 * before any store read; agent-network.toml and comms.toml stay
 * server-owned at the same roots `phm channels slack map` resolves.
 * Unknown stays unknown: a missing or invalid config reports its own
 * state, an unresolvable topic reports `unmapped-topic`, an audience
 * the gates cannot prove reports refused/uncertain — never an invented
 * route, membership or send verdict. The read is bounded to five
 * seconds exactly as the status sibling has always run it: a throw or
 * timeout reports `{ status: "unknown", reason }` —
 * `slack-map-timeout`/`slack-map-unavailable` — with no counts and no
 * raw exception text. Read-only: the projection only joins existing
 * reads, writes nothing, sends nothing, enqueues nothing, claims
 * nothing, probes nothing and alters no comms configuration; snapshot
 * member ids are Slack metadata, never message text, and output strings
 * pass the server's uniform private-text scrub. The tool grants no
 * send, dispatch, claim or merge authority.
 */
import { basename } from 'node:path';
import { buildSlackMapReport, type SlackMapReport } from '../agents/slack-status.js';
import type { SlackAudienceSnapshot } from '../agents/slack-audience.js';

/** The parsed argument set — `topic`/`snapshot` only, everything else refused. */
export interface CommsSlackMapArgs {
  /** `--topic`: keep only the route verdict for this bus topic label. */
  topic?: string;
  /** `--snapshot`: the inline `{conversation, members}` audience snapshot the file flag carries. */
  snapshot?: SlackAudienceSnapshot;
}

/** Same bound the CLI's `--snapshot` file read applies (`SNAPSHOT_MAX_BYTES`). */
export const COMMS_SLACK_MAP_SNAPSHOT_MAX_BYTES = 1024 * 1024;

/**
 * The `--snapshot` file's structural rule applied to the inline object:
 * a `{conversation, members}` JSON object — `conversation` a non-array
 * object, `members` an array of non-array objects — with `complete` an
 * optional boolean when present. The serialized argument must fit the
 * same 1 MiB the file read caps at; anything else is not a snapshot.
 */
function parseSlackAudienceSnapshot(value: unknown): SlackAudienceSnapshot | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const conversation = record['conversation'];
  const members = record['members'];
  if (typeof conversation !== 'object' || conversation === null || Array.isArray(conversation)) return null;
  if (!Array.isArray(members) || members.some(member => typeof member !== 'object' || member === null || Array.isArray(member))) return null;
  const complete = record['complete'];
  if (complete !== undefined && typeof complete !== 'boolean') return null;
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    return null;
  }
  if (Buffer.byteLength(serialized) > COMMS_SLACK_MAP_SNAPSHOT_MAX_BYTES) return null;
  return {
    conversation: conversation as SlackAudienceSnapshot['conversation'],
    members: members as SlackAudienceSnapshot['members'],
    ...(complete === undefined ? {} : { complete }),
  };
}

/**
 * Validate MCP arguments into the shared map read. `topic` keeps the
 * CLI's `--topic` rule — a non-blank string — and `snapshot` the
 * `--snapshot` file's object rule inline; every other key, caller root,
 * path, cwd or option is refused (`null`) before any store read.
 */
export function parseCommsSlackMapArgs(args: Record<string, unknown>): CommsSlackMapArgs | null {
  if (Object.keys(args).some(key => key !== 'topic' && key !== 'snapshot')) return null;
  const parsed: CommsSlackMapArgs = {};
  if (args['topic'] !== undefined) {
    if (typeof args['topic'] !== 'string' || args['topic'].trim() === '') return null;
    parsed.topic = args['topic'];
  }
  if (args['snapshot'] !== undefined) {
    const snapshot = parseSlackAudienceSnapshot(args['snapshot']);
    if (snapshot === null) return null;
    parsed.snapshot = snapshot;
  }
  return parsed;
}

/** Same bound the status sibling has always applied to its offline read. */
export const COMMS_SLACK_MAP_TIMEOUT_MS = 5_000;

/**
 * The CLI report with the one host-path field reduced to its basename:
 * the MCP surfaces report which config file state was read, never where
 * the home directory lives. Every other field passes through verbatim.
 */
export function projectCommsSlackMapReport(report: SlackMapReport): SlackMapReport {
  return { ...report, config: { ...report.config, path: basename(report.config.path) } };
}

/** The default evidence read: the offline map report, path-projected. */
async function readSlackMapEvidence(input: CommsSlackMapArgs): Promise<unknown> {
  return projectCommsSlackMapReport(buildSlackMapReport({
    ...(input.topic === undefined ? {} : { topic: input.topic }),
    ...(input.snapshot === undefined ? {} : { snapshot: input.snapshot }),
  }));
}

export interface CommsSlackMapDeps {
  /**
   * The bounded evidence read; defaults to the offline
   * `buildSlackMapReport` projection `phm channels slack map --json`
   * runs over the parsed arguments. Tests inject a bound read or a spy
   * — its result is served verbatim inside the same five-second bound
   * and degradation, so an injected report can never smuggle an
   * unbounded wait or raw detail onto either surface.
   */
  map?: (input: CommsSlackMapArgs) => Promise<unknown>;
  /** Bound override for tests; the shipped read keeps the five-second bound. */
  timeoutMs?: number;
}

/**
 * Bounded read. A throw or timeout is reported as status `unknown` with
 * a short code — never an invented route, mapping, audience or send
 * verdict, and never raw exception or path text.
 */
export async function readCommsSlackMap(
  input: CommsSlackMapArgs,
  deps: CommsSlackMapDeps = {},
): Promise<unknown> {
  const read = deps.map ?? readSlackMapEvidence;
  const timeoutMs = deps.timeoutMs ?? COMMS_SLACK_MAP_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read(input),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), timeoutMs);
      }),
    ]);
  } catch (error) {
    return { status: 'unknown', reason: error instanceof Error && error.message === 'timeout' ? 'slack-map-timeout' : 'slack-map-unavailable' };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Execute one `ashlr_comms_slack_map` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * map report — a throwing or over-time read keeps its own `unknown`
 * status and reason rather than an invented route or verdict.
 */
export async function handleCommsSlackMapTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseCommsSlackMapArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readCommsSlackMap(parsed);
}
