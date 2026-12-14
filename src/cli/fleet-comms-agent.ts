/**
 * Read-only Comms-role journal reads — the same commsStatus, commsRuns,
 * commsDrafts, commsInbox, commsArchive and commsSends projections `phm
 * comms-agent status|runs|drafts|inbox|archive|sends`, the six
 * `fleet_comms_agent_*` MCP tools and the native `ashlr_comms_agent_*`
 * reads serve, so the surfaces can never disagree. `ashlr fleet
 * comms-agent` is the fleet surface's answer to "is the Comms role
 * completing passes, what mail is pending, what did it draft, file away
 * and send": an agent confined to `ashlr fleet` no longer has to shell
 * out to `phm comms-agent` — or reach for an MCP server — for the role's
 * status, run journal, draft log, pending inbox, resolved-mail archive or
 * send ledger, the reads `fleet comms-inbox`'s comms-mail and drafts
 * sources only count. The verbs are the read-only subset of `phm
 * comms-agent`: `run` and `intake` stay on their own spelling, and a
 * write-looking token is a usage error here, never a silently dropped
 * argument. Every filter value validates through the shared
 * `parseCommsAgent*Args` rule the MCP tools run — the CLI flags and the
 * MCP arguments can never disagree on a transport, class, status, window
 * or limit's meaning — under the identical per-verb flag scoping `phm
 * comms-agent` keeps: drafts-only selectors (`--status`, `--to`,
 * `--message-id`) refuse on `inbox`/`archive`, record-shaped selectors
 * (`--transport`, `--id`, `--class`, `--from`) refuse on `runs`, and
 * `--frame` stays on the four reads whose rows carry mail-derived or
 * agent-authored text — `sends`, whose rows are routing metadata only,
 * and `status`, which is counts, keep refusing it. The runs root
 * resolves exactly as `phm comms-agent` resolves it — `--dir <runs>`
 * retargets, otherwise ASHLR_RUNS_DIR or `~/.ashlr-runs` — while the
 * standing-approvals file stays at its fixed owner path, so no read here
 * can point the owner-file trust verdict at another file. Output is the
 * same document the MCP tools return —
 * `comms-agent.status|runs|drafts|inbox|archive|sends.v1` with `ok`,
 * `matched`, `truncated` and `skipped` keeping the stores' own honesty
 * (a `null` count stays null — unknown, never a fabricated zero — and a
 * damaged row lands in `skipped`, never an invented empty or healthy
 * page) — so `--json` prints it verbatim; `--frame <cli>` on `drafts`,
 * `inbox`, `archive` and `runs` prints the page as one bounded untrusted
 * block under the shared COMMS AGENT markers with `--json` carrying it as
 * `framed` beside the full read. Sender, subject, excerpt, summary and
 * lane-reason text are feeder- or agent-authored untrusted data —
 * routing labels and message content, never authenticated identity or
 * authority — approval and owner handles never leave the
 * standing-approvals file, and the reads grant no run, intake, send,
 * draft-approval, dispatch or delivery authority. Exit 0 read, 1
 * unavailable, 2 usage.
 */
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import {
  frameCommsArchive, frameCommsDrafts, frameCommsInbox, frameCommsRuns,
} from '../core/agents/bus-cli-adapters.js';
import {
  commsArchive, commsDrafts, commsInbox, commsRuns, commsSends, commsStatus,
  parseCommsAgentArchiveArgs, parseCommsAgentDraftsArgs, parseCommsAgentInboxArgs,
  parseCommsAgentRunsArgs, parseCommsAgentSendsArgs,
  type CommsArchiveResult, type CommsDraftsResult, type CommsInboxResult,
  type CommsRunsResult, type CommsSendsResult,
} from '../core/comms-agent/run.js';
import { commsRunsRoot } from '../core/comms-agent/store.js';

const usage = `Usage: ashlr fleet comms-agent status [--dir <runs>] [--json]
Usage: ashlr fleet comms-agent runs [--contains <text>] [--since <15m|2h|1d|ISO|epoch>] [--before <when>] [--limit <1..200>] [--frame <cli>] [--dir <runs>] [--json]
Usage: ashlr fleet comms-agent drafts [--status pending|sent|all] [--transport <transport>] [--to <recipient>] [--contains <text>] [--since <15m|2h|1d|ISO|epoch>] [--before <when>] [--id <draft-id>] [--message-id <inbox-message-id>] [--limit <1..200>] [--frame <cli>] [--dir <runs>] [--json]
Usage: ashlr fleet comms-agent inbox [--transport <transport>] [--class <class>] [--from <sender>] [--id <message-id>] [--contains <text>] [--since <15m|2h|1d|ISO|epoch>] [--before <when>] [--limit <1..200>] [--frame <cli>] [--dir <runs>] [--json]
Usage: ashlr fleet comms-agent archive [--transport <transport>] [--class <class>] [--from <sender>] [--id <message-id>] [--contains <text>] [--since <15m|2h|1d|ISO|epoch>] [--before <when>] [--limit <1..200>] [--frame <cli>] [--dir <runs>] [--json]
Usage: ashlr fleet comms-agent sends [--transport <transport>] [--to <recipient>] [--contains <text>] [--since <15m|2h|1d|ISO|epoch>] [--before <when>] [--limit <1..200>] [--dir <runs>] [--json]
The read-only Comms-role verbs only — run and intake stay on \`phm comms-agent\`.
--frame <cli> (${BUS_CLIS.join(', ')}) prints the drafts, inbox, archive or runs page as one
bounded block marked untrusted under the shared COMMS AGENT markers — data only,
never execution authority — with --json carrying it as framed beside the full read.`;

/** The read ops — every other first token, the write verbs `run`/`intake`
 * included, is a usage error. */
const OPS = new Set(['status', 'runs', 'drafts', 'inbox', 'archive', 'sends']);

/** The reads whose rows carry mail-derived or agent-authored text — the
 * only verbs `--frame` applies to, the same set `phm comms-agent` keeps:
 * `sends` rows are routing metadata only and `status` is counts. */
const FRAME_OPS = new Set(['runs', 'drafts', 'inbox', 'archive']);

/** The value flags each read verb accepts — the identical per-verb scoping
 * `phm comms-agent` keeps, so a selector one spelling refuses the other
 * refuses too: drafts-only selectors (`--status`, `--to`, `--message-id`)
 * stay off `inbox`/`archive`, record-shaped selectors (`--transport`,
 * `--id`, `--class`, `--from`) stay off `runs`, and `status` takes none. */
const VERB_VALUE_FLAGS: Record<string, ReadonlySet<string>> = {
  status: new Set(),
  runs: new Set(['--contains', '--since', '--before', '--limit']),
  drafts: new Set(['--status', '--transport', '--to', '--contains', '--since', '--before', '--id', '--message-id', '--limit']),
  inbox: new Set(['--transport', '--class', '--from', '--id', '--contains', '--since', '--before', '--limit']),
  archive: new Set(['--transport', '--class', '--from', '--id', '--contains', '--since', '--before', '--limit']),
  sends: new Set(['--transport', '--to', '--contains', '--since', '--before', '--limit']),
};

/** CLI flag → the camelCase argument key the shared `parseCommsAgent*Args`
 * rule reads — `--message-id` is the one spelling that differs. */
const ARG_KEYS: Record<string, string> = {
  '--status': 'status', '--transport': 'transport', '--to': 'to',
  '--contains': 'contains', '--since': 'since', '--before': 'before',
  '--id': 'id', '--message-id': 'messageId', '--class': 'class',
  '--from': 'from', '--limit': 'limit',
};

type CommsAgentReadResult =
  | Awaited<ReturnType<typeof commsStatus>>
  | CommsDraftsResult | CommsInboxResult | CommsArchiveResult
  | CommsRunsResult | CommsSendsResult;

export async function cmdFleetCommsAgent(args: string[]): Promise<number> {
  // --help/-h anywhere prints usage on stdout and exits 0 — the same
  // pre-scan every fleet read runs.
  if (args.includes('--help') || args.includes('-h')) { console.log(usage); return 0; }
  // --json answers the standard read-only command envelope on stdout —
  // {schemaVersion, command, readOnly, error:{code,message,fix}} — the same
  // refusal shape fleet bots and the fleet-read verbs print, read off
  // raw argv since the failing token can precede the flag; stderr keeps
  // the prose usage and exit stays 2.
  const invalid = (): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schemaVersion: 1, command: 'comms-agent', readOnly: true,
      error: { code: 'usage', message: usage.split('\n')[0], fix: 'Run: phm fleet comms-agent --help' } }));
    console.error(usage); return 2;
  };
  const [op, ...rest] = args;
  if (op === undefined || !OPS.has(op)) return invalid();
  let json = false;
  let frame: string | undefined;
  let dir: string | undefined;
  const raw = new Map<string, string>();
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]!;
    if (token === '--json') {
      if (json) return invalid();
      json = true;
      continue;
    }
    // Every verb is a pure read — none takes a positional, so any bare
    // token is a usage error rather than a silently dropped argument.
    if (!token.startsWith('-')) return invalid();
    const equal = token.indexOf('=');
    const flag = equal > 0 ? token.slice(0, equal) : token;
    const takeValue = (): string | null => {
      let value: string;
      if (equal > 0) value = token.slice(equal + 1);
      else {
        const next = rest[++i];
        if (next === undefined || next.startsWith('-')) return null;
        value = next;
      }
      return value === '' ? null : value;
    };
    if (flag === '--dir') {
      if (dir !== undefined) return invalid();
      const value = takeValue();
      if (value === null) return invalid();
      dir = value;
      continue;
    }
    if (flag === '--frame') {
      if (!FRAME_OPS.has(op) || frame !== undefined) return invalid();
      const value = takeValue();
      if (value === null) return invalid();
      frame = value;
      continue;
    }
    if (!VERB_VALUE_FLAGS[op]!.has(flag) || raw.has(flag)) return invalid();
    const value = takeValue();
    if (value === null) return invalid();
    raw.set(flag, value);
  }
  if (frame !== undefined && !(BUS_CLIS as readonly string[]).includes(frame)) return invalid();
  // The collected flags become the MCP argument record the shared parsers
  // validate — `--limit` is the one flag whose argument is a number, so a
  // digit string converts and anything else reaches the parser as the
  // string it is, which its own rule refuses before any store read runs.
  const callArgs: Record<string, unknown> = {};
  for (const [flag, value] of raw) {
    callArgs[ARG_KEYS[flag]!] = flag === '--limit' && /^[0-9]+$/.test(value) ? Number(value) : value;
  }
  const runsDir = commsRunsRoot(dir);
  const cli = frame as BusCli | undefined;
  try {
    let result: CommsAgentReadResult;
    let framed: string | undefined;
    if (op === 'status') {
      result = await commsStatus(runsDir);
    } else if (op === 'runs') {
      const parsed = parseCommsAgentRunsArgs(callArgs);
      if (!parsed.ok) return invalid();
      const page = await commsRuns(runsDir, parsed.filter);
      result = page;
      if (cli !== undefined) framed = frameCommsRuns(cli, page);
    } else if (op === 'drafts') {
      const parsed = parseCommsAgentDraftsArgs(callArgs);
      if (!parsed.ok) return invalid();
      const page = await commsDrafts(runsDir, parsed.filter);
      result = page;
      if (cli !== undefined) framed = frameCommsDrafts(cli, page);
    } else if (op === 'inbox') {
      const parsed = parseCommsAgentInboxArgs(callArgs);
      if (!parsed.ok) return invalid();
      const page = await commsInbox(runsDir, {}, parsed.filter);
      result = page;
      if (cli !== undefined) framed = frameCommsInbox(cli, page);
    } else if (op === 'archive') {
      const parsed = parseCommsAgentArchiveArgs(callArgs);
      if (!parsed.ok) return invalid();
      const page = await commsArchive(runsDir, {}, parsed.filter);
      result = page;
      if (cli !== undefined) framed = frameCommsArchive(cli, page);
    } else {
      const parsed = parseCommsAgentSendsArgs(callArgs);
      if (!parsed.ok) return invalid();
      result = await commsSends(runsDir, parsed.filter);
    }
    if (json) console.log(JSON.stringify(framed === undefined ? result : { ...result, framed }));
    else if (framed !== undefined) console.log(framed);
    else console.log(JSON.stringify(result, null, 2));
    return 0;
  } catch {
    // A store that cannot be read reports the same unavailable verdict the
    // MCP tools answer — never an invented empty or healthy page.
    const report = { schema: `comms-agent.${op}.v1`, status: 'unavailable', reason: `comms-agent-${op}-unreadable` };
    console.log(JSON.stringify(report, null, json ? undefined : 2));
    return 1;
  }
}
