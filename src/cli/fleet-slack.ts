/** Read-only Slack bridge status, map and replies reads; offline evidence grants no send, dispatch, claim or merge authority. */
import { BUS_CLIS } from '../core/agents/bus-identity.js';
import { frameSlackStatus, getBusCliAdapter } from '../core/agents/bus-cli-adapters.js';
import type { SlackAudienceSnapshot } from '../core/agents/slack-audience.js';
import {
  buildSlackBridgeStatus,
  buildSlackMapReport,
  readSlackAudienceSnapshotFile,
  slackBridgeStatusLines,
  slackMapReportLines,
  type SlackBridgeStatus,
  type SlackMapReport,
} from '../core/agents/slack-status.js';
import { readCommsSlackReplies, type CommsSlackRepliesEvidence } from '../core/comms/slack-replies-mcp.js';
import { rejectUnknownOptions } from './args.js';

const usage = `Usage: ashlr fleet slack <status|map|replies> [--json] [--help]
       ashlr fleet slack status [--json] [--frame <cli>]
       ashlr fleet slack map [--topic <topic>] [--snapshot <file>] [--json]
       ashlr fleet slack replies [--json]

The fleet spellings of the offline Slack bridge reads — the same
projections, flags, JSON documents and human lines \`phm channels slack
status|map\` and the slack-status/slack-map/slack-replies MCP tools
(\`fleet_slack_status\`, \`fleet_slack_map\`, \`fleet_slack_replies\`,
\`ashlr_comms_slack_status\`, \`ashlr_comms_slack_map\`,
\`ashlr_comms_slack_replies\`) serve, so the surfaces can never disagree.
status reports the whole offline bridge report — config parse state,
bridge ids, phm_ credential reference names (never values), topic to
channel mappings, team identity counts, comms confirmation, journal
state with ignored-reason buckets and projection coverage, reply-binding
counters, receipt-backed work items, readiness, the always-unknown
transport triple and the next step; --frame <cli> (${BUS_CLIS.join(', ')})
prints the same lines as one bounded untrusted block under the SLACK
BRIDGE STATUS markers, --json carrying it as framed beside the report.
map is the dry-run: every topic <-> channel mapping with its thread-ref
example, --topic's route verdict (ok with the resolved channel or refused
unmapped-topic) and, with --snapshot <file> AND a resolvable --topic, the
evaluated audience gates and send-policy verdict — the same
{conversation, members} JSON object rule the channels spelling's file
read applies. replies is the reply-binding evidence document — which
ingested Slack requests have a same-thread sent receipt (answered) and
which do not (unanswered), oldest first, with the capped samples and the
journal/send-store coverage the counts rest on; the counters are not
disjoint totals and a sent receipt is recorded send evidence, never
delivery proof. agent-network.toml, comms.toml, the Slack journal, send
receipts and the work board stay server-owned — no caller root, path,
cwd or runs dir is accepted. \`phm channels slack probe|run\` stay on the
channels spelling: they authenticate and drive the live transport, which
is not a read. Offline only — no socket, no Web API call, no credential
read, no post; evidence only, it grants no send, dispatch, claim or
merge authority.`;

export interface FleetSlackMapInput {
  topic?: string;
  snapshot?: SlackAudienceSnapshot;
}

export interface FleetSlackDeps {
  /** The offline bridge-status read; defaults to `buildSlackBridgeStatus`. */
  status?: () => SlackBridgeStatus;
  /** The offline map dry-run; defaults to `buildSlackMapReport`. */
  map?: (input: FleetSlackMapInput) => SlackMapReport;
  /** The bounded replies evidence read; defaults to `readCommsSlackReplies`. */
  replies?: () => Promise<unknown>;
}

function usageError(): number {
  console.error(usage);
  return 2;
}

/**
 * The first bare operand that is not a value-flag's argument, if any — the
 * stray-operand refusal every fleet read applies (`phm channels slack
 * status` tolerates one; the fleet spelling does not).
 */
function strayOperand(args: string[], valueFlags: readonly string[]): string | undefined {
  const values = new Set(valueFlags);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (values.has(arg)) { i++; continue; }
    if (!arg.startsWith('-')) return arg;
  }
  return undefined;
}

async function fleetSlackStatus(args: string[], deps: FleetSlackDeps): Promise<number> {
  const bad = rejectUnknownOptions(args, { flags: ['--json'], values: ['--frame'] });
  if (bad || strayOperand(args, ['--frame']) !== undefined) return usageError();
  let frame: string | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--frame') frame = args[++i];
  }
  const adapter = frame === undefined ? undefined : getBusCliAdapter(frame);
  if (frame !== undefined && adapter === undefined) return usageError();
  const status = (deps.status ?? (() => buildSlackBridgeStatus()))();
  const lines = slackBridgeStatusLines(status);
  if (adapter !== undefined) {
    const framed = frameSlackStatus(adapter.cli, lines);
    if (args.includes('--json')) {
      console.log(JSON.stringify({ ...status, framed }));
    } else {
      console.log(framed);
    }
    return 0;
  }
  if (args.includes('--json')) {
    console.log(JSON.stringify(status, null, 2));
    return 0;
  }
  for (const line of lines) console.log(line);
  return 0;
}

async function fleetSlackMap(args: string[], deps: FleetSlackDeps): Promise<number> {
  const bad = rejectUnknownOptions(args, { flags: ['--json'], values: ['--topic', '--snapshot'] });
  if (bad) return usageError();
  let topic: string | undefined;
  let snapshotPath: string | undefined;
  let json = false;
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--json') json = true;
    else if (arg === '--topic') topic = args[++i];
    else if (arg === '--snapshot') snapshotPath = args[++i];
    else if (!arg.startsWith('-')) positional.push(arg);
    else return usageError();
  }
  if (positional.length > 0) return usageError();
  if (topic !== undefined && topic.trim() === '') return usageError();

  let snapshot: SlackAudienceSnapshot | undefined;
  if (snapshotPath !== undefined) {
    const parsed = readSlackAudienceSnapshotFile(snapshotPath);
    if (parsed === null) {
      const error = { ok: false, error: `snapshot is not readable or not a {conversation, members} JSON object: ${snapshotPath}` };
      if (json) console.log(JSON.stringify(error, null, 2));
      else console.error(error.error);
      return 1;
    }
    snapshot = parsed;
  }

  const report = (deps.map ?? ((input: FleetSlackMapInput) => buildSlackMapReport(input)))({
    ...(topic !== undefined ? { topic } : {}),
    ...(snapshot !== undefined ? { snapshot } : {}),
  });
  if (json) {
    console.log(JSON.stringify(report, null, 2));
    return 0;
  }
  for (const line of slackMapReportLines(report)) console.log(line);
  return 0;
}

/** The `{status:'unknown', reason}` envelope a degraded bounded read reports. */
function isSlackRepliesUnknown(doc: unknown): doc is { status: 'unknown'; reason: string } {
  return typeof doc === 'object' && doc !== null &&
    (doc as { status?: unknown }).status === 'unknown' &&
    typeof (doc as { reason?: unknown }).reason === 'string';
}

/** The `slack replies` human read: the evidence counters, coverage flags and capped samples. */
function slackRepliesLines(doc: CommsSlackRepliesEvidence): string[] {
  const lines: string[] = [];
  lines.push(`as of ${doc.asOf}`);
  lines.push(`state: ${doc.state} answered=${doc.answered} unanswered=${doc.unanswered} oldest=${doc.oldestUnansweredAt ?? '-'} uncertainSends=${doc.uncertainSends} unverified=${doc.unverified} uncertainRequests=${doc.uncertainRequests} rejected=${doc.rejected} futureDated=${doc.futureDated} busFailed=${doc.busFailed}`);
  if (doc.journalProjectionOmitted === true) lines.push('journal: projectionOmitted=true (counts cover the retained window only)');
  if (doc.journalSkipped !== undefined) lines.push(`journal: skipped=${doc.journalSkipped} damaged rows (counts cover verified rows only)`);
  if (doc.sendsSkipped !== undefined) lines.push(`sends: skipped=${doc.sendsSkipped} damaged rows (counts cover verified receipts only)`);
  for (const row of doc.unansweredSample) lines.push(`  unanswered ${row.channelId}/${row.threadTs}/${row.messageTs} at ${row.at}`);
  for (const row of doc.busFailedSample) lines.push(`  bus-failed ${row.channelId}/${row.threadTs}/${row.messageTs} at ${row.at}`);
  return lines;
}

async function fleetSlackReplies(args: string[], deps: FleetSlackDeps): Promise<number> {
  const bad = rejectUnknownOptions(args, { flags: ['--json'], values: [] });
  if (bad || strayOperand(args, []) !== undefined) return usageError();
  const doc = await (deps.replies ?? (() => readCommsSlackReplies()))();
  const unknown = isSlackRepliesUnknown(doc);
  if (args.includes('--json')) {
    console.log(JSON.stringify(doc));
  } else if (unknown) {
    console.log(`slack replies: unknown (${doc.reason})`);
  } else {
    for (const line of slackRepliesLines(doc as CommsSlackRepliesEvidence)) console.log(line);
  }
  return unknown ? 1 : 0;
}

export async function cmdFleetSlack(args: string[], deps: FleetSlackDeps = {}): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(usage);
    return 0;
  }
  const [sub, ...rest] = args;
  if (sub === 'status') return fleetSlackStatus(rest, deps);
  if (sub === 'map') return fleetSlackMap(rest, deps);
  if (sub === 'replies') return fleetSlackReplies(rest, deps);
  return usageError();
}
